/* ============================================================
   VISION HOUSE — POSTGRESQL STORE
   Fichier : lib/store.js

   Node.js / Vercel / Neon / PostgreSQL

   Dépendance à déclarer dans package.json :
   pg

   Variables d'environnement :
   DATABASE_URL
   CUSTOMER_DATA_KEY
   DB_POOL_MAX (facultatif)

   CUSTOMER_DATA_KEY doit contenir 32 octets encodés en
   base64url. Cette clé doit être conservée durablement.

   Architecture :
   - Transactions atomiques.
   - Gestion des stocks réservés.
   - Idempotence des commandes.
   - Chiffrement des coordonnées clients.
   - Administration sécurisée.
   - Persistance des paiements et expéditions.

   Le futur fichier database/schema.sql est indispensable.

   Syntaxe JavaScript vérifiée.
   Les tests PostgreSQL et les tests de charge réels restent
   à effectuer avant la mise en production.

   Documentation :
   https://node-postgres.com/features/transactions
   https://neon.com/docs/connect/connection-pooling
============================================================ */

import pg from "pg";

import {
  randomUUID,
  randomBytes,
  createCipheriv,
  createDecipheriv
} from "node:crypto";

import {
  AppError,
  LIMITS,
  normalizeRef,
  normalizeCart,
  normalizeCustomer,
  normalizeProduct,
  normalizeLive,
  calculateOrderTotals,
  assertOrderTransition,
  assertShipmentTransition
} from "./domain.js";

const { Pool } = pg;

let pool;


/* ============================================================
   01 — CONTRAT DU FUTUR SCHÉMA POSTGRESQL

   vh_order_number_seq :
     Séquence bigint.

   vh_products :
     ref text PRIMARY KEY
     name text
     variant text
     size text
     color text
     price integer
     stock integer
     reserved_stock integer DEFAULT 0
     image text
     active boolean
     updated_at timestamptz

     Contraintes :
     stock >= 0
     reserved_stock >= 0
     stock + reserved_stock <= 100000

   vh_live :
     id integer PRIMARY KEY CHECK(id=1)
     active boolean
     title text
     featured text NULL REFERENCES vh_products(ref)
     updated_at timestamptz

   vh_orders :
     key uuid PRIMARY KEY
     id text UNIQUE
     fingerprint text
     status text DEFAULT 'pending'
     lines jsonb
     customer_encrypted text
     shipping jsonb
     subtotal integer
     delivery_price integer
     total integer
     legal_version text
     legal_url text
     accepted_at timestamptz
     checkout_origin text
     checkout_expires_at bigint
     created_at timestamptz DEFAULT now()
     updated_at timestamptz
     paid_at timestamptz NULL
     reservation_released_at timestamptz NULL
     stripe_id text UNIQUE NULL
     stripe_status text NULL
     stripe_url text NULL
     stripe_expires_at bigint NULL
     payment_creation_started_at timestamptz NULL
     payment_claim_token uuid NULL
     payment_claim_until timestamptz NULL
     last_payment_sync_at timestamptz NULL
     payment_conflict text NULL
     shipment_status text DEFAULT 'unshipped'
     shipment_token uuid NULL
     shipment_claim_until timestamptz NULL
     tracking text NULL
     label_url text NULL
     shipped_at timestamptz NULL

   vh_stripe_events :
     event_id text PRIMARY KEY
     order_key uuid REFERENCES vh_orders(key)
     created_at timestamptz DEFAULT now()

   vh_rate_limits :
     bucket text PRIMARY KEY
     hits integer
     expires_at timestamptz

   vh_admin_sessions :
     hash text PRIMARY KEY
     actor text
     expires_at timestamptz

   vh_audit_log :
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY
     actor text
     action text
     target text
     created_at timestamptz DEFAULT now()

   Le schéma devra définir les contraintes CHECK,
   les index, les valeurs par défaut et les relations.

   Aucune table ne doit être accessible au navigateur.
============================================================ */


/* ============================================================
   02 — UTILITAIRES DE VALIDATION
============================================================ */

function fail(message, status = 400) {
  throw new AppError(message, status);
}

function bounded(value, min, max, message) {
  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    fail(message);
  }

  return value;
}

function clean(value, max, required = true) {
  if (value == null && !required) {
    return "";
  }

  if (
    typeof value !== "string" ||
    /[\p{Cc}\p{Cs}<>]/u.test(value) ||
    value.length > max
  ) {
    fail("Donnée invalide.");
  }

  const result = value.trim();

  if (required && !result) {
    fail("Donnée obligatoire.");
  }

  return result;
}

function uuid(value) {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  ) {
    fail("Identifiant invalide.");
  }

  return value.toLowerCase();
}

function hash(value) {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{64}$/.test(value)
  ) {
    fail("Empreinte invalide.");
  }

  return value;
}

function actorName(actor) {
  if (!["thibaut", "colin"].includes(actor)) {
    fail(
      "Accès administrateur interdit.",
      403
    );
  }

  return actor;
}

function httpsUrl(value, optional = false) {
  if (!value && optional) {
    return "";
  }

  let url;

  try {
    url = new URL(clean(value, 2000));

  } catch {
    fail("URL invalide.");
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password
  ) {
    fail("URL HTTPS requise.");
  }

  return url.href;
}

function toISO(value) {
  return value == null
    ? null
    : new Date(value).toISOString();
}


/* ============================================================
   03 — CONFIGURATION SÉCURISÉE DE POSTGRESQL
============================================================ */

function encryptionKey() {
  const raw =
    process.env.CUSTOMER_DATA_KEY || "";

  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) {
    fail(
      "Clé de protection des données non configurée.",
      503
    );
  }

  const key = Buffer.from(
    raw,
    "base64url"
  );

  if (
    key.length !== 32 ||
    key.toString("base64url") !== raw
  ) {
    fail(
      "Clé de protection des données invalide.",
      503
    );
  }

  return key;
}

function databaseConfig() {
  let url;

  try {
    url = new URL(
      process.env.DATABASE_URL || ""
    );

  } catch {
    fail(
      "Base de données non configurée.",
      503
    );
  }

  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    url.pathname.length < 2
  ) {
    fail(
      "Configuration PostgreSQL invalide.",
      503
    );
  }

  const max = Number(
    process.env.DB_POOL_MAX || 2
  );

  if (
    !Number.isInteger(max) ||
    max < 1 ||
    max > 8
  ) {
    fail(
      "Configuration du pool PostgreSQL invalide.",
      503
    );
  }

  /*
    Connexion TLS avec vérification du certificat.

    Pour Vercel et Neon, privilégier l'URL de connexion
    utilisant le pooler PostgreSQL de Neon.
  */

  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),

    port: url.port
      ? Number(url.port)
      : 5432,

    user: decodeURIComponent(url.username),

    password: decodeURIComponent(url.password),

    database: decodeURIComponent(
      url.pathname.slice(1)
    ),

    ssl: {
      rejectUnauthorized: true
    },

    max,

    idleTimeoutMillis: 10000,

    connectionTimeoutMillis: 5000,

    query_timeout: 15000,

    allowExitOnIdle: true,

    application_name: "vision-house",
    options: "-c search_path=public,pg_catalog"
  };
}

function isConfigured() {
  try {
    databaseConfig();
    encryptionKey();

    return true;

  } catch {
    return false;
  }
}

export function getPool() {
  if (!pool) {
    encryptionKey();

    pool = new Pool(
      databaseConfig()
    );

    pool.on("error", () => {
      /*
        Aucun secret, aucune chaîne de connexion
        ni donnée personnelle dans les journaux.
      */

      console.error(
        "Vision House: connexion PostgreSQL interrompue."
      );
    });
  }

  return pool;
}


/* ============================================================
   04 — GESTION DES ERREURS DE BASE DE DONNÉES
============================================================ */

function databaseError(error) {
  if (error instanceof AppError) {
    return error;
  }

  const code = String(
    error?.code || ""
  );

  if (
    code.startsWith("08") ||
    [
      "40001",
      "40P01",
      "55P03",
      "57014",
      "53300",
      "57P01",
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT"
    ].includes(code)
  ) {
    return new AppError(
      "Base de données momentanément indisponible.",
      503
    );
  }

  return new AppError(
    "Opération de stockage impossible.",
    500
  );
}


/* ============================================================
   05 — REQUÊTES SQL ET TRANSACTIONS ATOMIQUES
============================================================ */

async function query(sql, params = []) {
  try {
    return await getPool().query(
      sql,
      params
    );

  } catch (error) {
    throw databaseError(error);
  }
}

async function transaction(work) {
  let client;

  let discard = false;

  try {
    client = await getPool().connect();

    await client.query("BEGIN");

    await client.query(
      `SELECT
        set_config('statement_timeout',$1,true),
        set_config('lock_timeout',$2,true)`,
      ["10000", "5000"]
    );

    const value = await work(client);

    await client.query("COMMIT");

    return value;

  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");

      } catch {
        discard = true;
      }
    }

    /*
      Ne jamais relancer aveuglément une transaction
      dont le COMMIT a potentiellement abouti avant
      une interruption réseau.
    */

    throw databaseError(error);

  } finally {
    if (client) {
      client.release(discard);
    }
  }
}


/* ============================================================
   06 — CHIFFREMENT DES COORDONNÉES CLIENTS

   AES-256-GCM.

   Chaque chiffrement utilise un vecteur d'initialisation
   aléatoire et lie les données à la clé de la commande.
============================================================ */

export function encryptCustomer(customer, key) {
  const iv = randomBytes(12);

  const cipher = createCipheriv(
    "aes-256-gcm",
    encryptionKey(),
    iv
  );

  cipher.setAAD(
    Buffer.from("vh-customer-v1:" + key)
  );

  const content = Buffer.concat([
    cipher.update(
      JSON.stringify(customer),
      "utf8"
    ),
    cipher.final()
  ]);

  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    content.toString("base64url")
  ].join(".");
}

export function decryptCustomer(value, key) {
  try {
    const [
      version,
      iv,
      tag,
      content,
      extra
    ] = String(value).split(".");

    if (
      version !== "v1" ||
      !iv ||
      !tag ||
      !content ||
      extra !== undefined
    ) {
      throw new Error();
    }

    const decipher = createDecipheriv(
      "aes-256-gcm",
      encryptionKey(),
      Buffer.from(iv, "base64url")
    );

    decipher.setAAD(
      Buffer.from("vh-customer-v1:" + key)
    );

    decipher.setAuthTag(
      Buffer.from(tag, "base64url")
    );

    return JSON.parse(
      Buffer.concat([
        decipher.update(
          Buffer.from(content, "base64url")
        ),
        decipher.final()
      ]).toString("utf8")
    );

  } catch {
    fail(
      "Impossible de lire les coordonnées enregistrées.",
      500
    );
  }
}


/* ============================================================
   07 — CONVERSION DES DONNÉES POSTGRESQL
============================================================ */

function productRow(row) {
  return {
    ref: row.ref,
    name: row.name,
    variant: row.variant,
    size: row.size,
    color: row.color,
    price: row.price,
    stock: row.stock,
    reservedStock: row.reserved_stock,
    image: row.image,
    active: row.active
  };
}

function liveRow(row) {
  return row
    ? {
        active: row.active === true,
        title: row.title || "",
        featured: row.featured || ""
      }
    : {
        active: false,
        title: "",
        featured: ""
      };
}

function orderRow(row) {
  if (!row) {
    return null;
  }

  return {
    key: row.key,
    id: row.id,
    fingerprint: row.fingerprint,
    status: row.status,

    lines: row.lines,

    customer: decryptCustomer(
      row.customer_encrypted,
      row.key
    ),

    shipping: row.shipping,

    subtotal: row.subtotal,

    deliveryPrice: row.delivery_price,

    total: row.total,

    legalVersion: row.legal_version,

    legalUrl: row.legal_url,

    acceptedAt: toISO(
      row.accepted_at
    ),

    checkoutOrigin: row.checkout_origin,

    checkoutExpiresAt: Number(
      row.checkout_expires_at
    ),

    createdAt: toISO(
      row.created_at
    ),

    paidAt: toISO(
      row.paid_at
    ),

    stripeId: row.stripe_id,

    stripeStatus: row.stripe_status,

    stripeUrl: row.stripe_url,

    stripeExpiresAt:
      row.stripe_expires_at == null
        ? null
        : Number(row.stripe_expires_at),

    creationStartedAt: toISO(
      row.payment_creation_started_at
    ),

    reservationReleasedAt: toISO(
      row.reservation_released_at
    ),

    paymentConflict: row.payment_conflict,

    shipmentStatus: row.shipment_status,

    tracking: row.tracking || "",

    label: row.label_url || "",

    shippedAt: toISO(
      row.shipped_at
    )
  };
}

function adminOrder(row) {
  const {
    fingerprint,
    stripeUrl,
    ...visible
  } = orderRow(row);

  return visible;
}


/* ============================================================
   08 — JOURNAL DES OPÉRATIONS
============================================================ */

async function audit(
  client,
  actor,
  action,
  target
) {
  await client.query(
    `INSERT INTO vh_audit_log(
      actor,
      action,
      target
    ) VALUES($1,$2,$3)`,
    [
      actor,
      action,
      target
    ]
  );
}


/* ============================================================
   09 — CATALOGUE PUBLIC ET LIVE
============================================================ */

async function getCatalog() {
  const { rows } = await query(`
    SELECT
      COALESCE(
        (
          SELECT jsonb_agg(
            to_jsonb(p)
            ORDER BY p.ref COLLATE "C"
          )
          FROM vh_products p
          WHERE p.active
        ),
        '[]'::jsonb
      ) AS products,

      (
        SELECT to_jsonb(l)
        FROM vh_live l
        WHERE l.id = 1
      ) AS live
  `);

  return {
    products: rows[0].products.map(
      productRow
    ),

    live: liveRow(
      rows[0].live
    )
  };
}


/* ============================================================
   10 — CONSULTATION D'UNE COMMANDE
============================================================ */

async function getOrder(key) {
  const { rows } = await query(
    `SELECT *
     FROM vh_orders
     WHERE key = $1`,
    [uuid(key)]
  );

  return orderRow(
    rows[0]
  );
}


/* ============================================================
   11 — VALIDATION DES MODES DE LIVRAISON
============================================================ */

function validateShipping(input) {
  if (
    !input ||
    !["mondial", "chrono"].includes(input.id) ||
    typeof input.relay !== "boolean"
  ) {
    fail(
      "Mode de livraison invalide."
    );
  }

  let point = null;

  if (input.relay) {
    if (!input.point) {
      fail("Point relais obligatoire.");
    }

    point = {
      id: clean(input.point.id, 60),

      name: clean(
        input.point.name,
        100
      ),

      address: clean(
        input.point.address,
        160
      ),

      postal: clean(
        input.point.postal,
        5
      ),

      city: clean(
        input.point.city,
        80
      )
    };

    if (!/^\d{5}$/.test(point.postal)) {
      fail("Point relais invalide.");
    }

  } else if (input.point) {
    fail("Point relais incompatible.");
  }

  /*
    Les tarifs doivent provenir exclusivement
    du module shipping côté serveur.
  */

  return {
    id: input.id,

    name: clean(
      input.name,
      100
    ),

    detail: clean(
      input.detail,
      150,
      false
    ),

    price: bounded(
      input.price,
      0,
      LIMITS.MAX_DELIVERY_PRICE,
      "Tarif de livraison invalide."
    ),

    relay: input.relay,

    point
  };
}


/* ============================================================
   12 — CRÉATION ATOMIQUE D'UNE COMMANDE
============================================================ */

async function reserveOrder(input) {
  const key = uuid(input.key);

  const fingerprint = hash(
    input.fingerprint
  );

  const items = normalizeCart(
    input.items
  );

  const customer = normalizeCustomer(
    input.customer
  );

  const shipping = validateShipping(
    input.shipping
  );

  const expectedTotal = bounded(
    input.expectedTotal,
    1,
    LIMITS.MAX_ORDER_TOTAL,
    "Total invalide."
  );

  const legalVersion = clean(
    input.legalVersion,
    80
  );

  const legalUrl = httpsUrl(
    input.legalUrl
  );

  const checkoutOrigin = httpsUrl(
    input.checkoutOrigin
  );

  if (
    new URL(checkoutOrigin).origin + "/" !==
    checkoutOrigin
  ) {
    fail("Origine de paiement invalide.");
  }

  const acceptedAt = new Date(
    input.acceptedAt
  );

  if (!Number.isFinite(acceptedAt.getTime())) {
    fail(
      "Date d'acceptation invalide."
    );
  }

  const now = Math.floor(
    Date.now() / 1000
  );

  const expires = bounded(
    input.checkoutExpiresAt,
    now + 1800,
    now + 86400,
    "Expiration de réservation invalide."
  );

  return transaction(async client => {

    /*
      Verrouillage transactionnel de la clé d'idempotence.

      Même si deux clients envoient simultanément la même
      demande, cette clé ne peut créer qu'une commande.
    */

    await client.query(
      `SELECT pg_advisory_xact_lock(
        hashtextextended($1, 0)
      )`,
      [key]
    );

    const existing = await client.query(
      `SELECT *
       FROM vh_orders
       WHERE key = $1
       FOR UPDATE`,
      [key]
    );

    if (existing.rowCount) {
      if (
        existing.rows[0].fingerprint !== fingerprint
      ) {
        fail(
          "Cette clé est déjà associée à une autre commande.",
          409
        );
      }

      return orderRow(
        existing.rows[0]
      );
    }


    /* --------------------------------------------------------
       Verrouillage des références produits.

       Toutes les transactions de stock utilisent
       le même ordre de verrouillage.
    -------------------------------------------------------- */

    const refs = items.map(
      item => item.ref
    );

    const quantities = items.map(
      item => item.qty
    );

    const locked = await client.query(`
      SELECT *
      FROM vh_products
      WHERE ref = ANY($1::text[])
      ORDER BY ref COLLATE "C"
      FOR UPDATE
    `, [refs]);

    const products = new Map(
      locked.rows.map(
        product => [product.ref, product]
      )
    );


    /* --------------------------------------------------------
       Vérification des disponibilités et prix réels.
    -------------------------------------------------------- */

    const lines = items.map(item => {
      const row = products.get(
        item.ref
      );

      if (
        !row ||
        !row.active ||
        row.stock < item.qty
      ) {
        fail(
          "Stock indisponible pour la référence " +
          item.ref +
          ".",
          409
        );
      }

      const product = normalizeProduct(
        row
      );

      return {
        ref: product.ref,
        name: product.name,
        variant: product.variant,
        price: product.price,
        qty: item.qty
      };
    });

    const amounts = calculateOrderTotals(
      lines,
      shipping.price
    );

    if (amounts.total < 50 || amounts.total > 99999999) {
      fail("Montant en dehors des limites de paiement.", 422);
    }

    if (amounts.total !== expectedTotal) {
      fail(
        "Le prix ou les frais de livraison ont changé. Vérifiez votre panier.",
        409
      );
    }


    /* --------------------------------------------------------
       Réservation atomique des stocks.

       stock = quantité disponible.
       reserved_stock = quantité temporairement réservée.
    -------------------------------------------------------- */

    const change = await client.query(`
      UPDATE vh_products p

      SET
        stock = p.stock - i.qty,
        reserved_stock = p.reserved_stock + i.qty,
        updated_at = now()

      FROM unnest(
        $1::text[],
        $2::integer[]
      ) AS i(ref,qty)

      WHERE p.ref = i.ref
        AND p.active
        AND p.stock >= i.qty
    `, [
      refs,
      quantities
    ]);

    if (change.rowCount !== refs.length) {
      fail(
        "Stock modifié pendant la réservation.",
        409
      );
    }


    /* --------------------------------------------------------
       Numéro de commande professionnel.

       Exemple : VH-2026-000001
    -------------------------------------------------------- */

    const number = await client.query(
      `SELECT nextval(
        'vh_order_number_seq'
      )::text AS number`
    );

    const id =
      "VH-" +
      new Date().getUTCFullYear() +
      "-" +
      number.rows[0].number.padStart(6, "0");


    /* --------------------------------------------------------
       Enregistrement définitif de la réservation.

       Aucun appel Stripe n'est exécuté dans la transaction.
    -------------------------------------------------------- */

    const result = await client.query(`
      INSERT INTO vh_orders(
        key,
        id,
        fingerprint,
        status,
        lines,
        customer_encrypted,
        shipping,
        subtotal,
        delivery_price,
        total,
        accepted_at,
        legal_version,
        legal_url,
        checkout_origin,
        checkout_expires_at,
        shipment_status,
        updated_at
      )

      VALUES(
        $1,
        $2,
        $3,
        'pending',
        $4::jsonb,
        $5,
        $6::jsonb,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12,
        $13,
        $14,
        'unshipped',
        now()
      )

      RETURNING *
    `, [
      key,
      id,
      fingerprint,
      JSON.stringify(lines),
      encryptCustomer(customer, key),
      JSON.stringify(shipping),
      amounts.subtotal,
      amounts.deliveryPrice,
      amounts.total,
      acceptedAt.toISOString(),
      legalVersion,
      legalUrl,
      new URL(checkoutOrigin).origin,
      expires
    ]);

    return orderRow(
      result.rows[0]
    );
  });
}


/* ============================================================
   13 — VERROU DE CRÉATION STRIPE
============================================================ */

async function claimPaymentCreation(
  key,
  options = {}
) {
  const seconds = bounded(
    options.leaseSeconds,
    1,
    120,
    "Durée de verrou invalide."
  );

  const maxAge = bounded(
    options.maxAgeSeconds,
    1,
    82800,
    "Fenêtre Stripe invalide."
  );

  const token = randomUUID();

  /*
    La première création doit disposer de suffisamment
    de temps avant l'expiration de la réservation.

    Une tentative précédente reste identifiable même
    si la fonction Vercel est interrompue.
  */

  const result = await query(`
    UPDATE vh_orders

    SET
      payment_creation_started_at = COALESCE(
        payment_creation_started_at,
        now()
      ),

      payment_claim_token = $2,

      payment_claim_until =
        now() + $3::integer * interval '1 second',

      updated_at = now()

    WHERE key = $1
      AND status = 'pending'
      AND stripe_id IS NULL
      AND payment_conflict IS NULL

      AND created_at >
        now() - $4::integer * interval '1 second'

      AND (
        payment_claim_until IS NULL
        OR payment_claim_until <= now()
      )

      AND (
        payment_creation_started_at IS NOT NULL
        OR checkout_expires_at >
          extract(epoch FROM now()) + 1860
      )

    RETURNING key
  `, [
    uuid(key),
    token,
    seconds,
    maxAge
  ]);

  return result.rowCount
    ? token
    : null;
}


/* ============================================================
   14 — LIBÉRATION DU VERROU STRIPE
============================================================ */

async function releasePaymentCreation(
  key,
  token
) {
  await query(`
    UPDATE vh_orders

    SET
      payment_claim_token = NULL,
      payment_claim_until = NULL

    WHERE key = $1
      AND payment_claim_token = $2
  `, [
    uuid(key),
    uuid(token)
  ]);
}


/* ============================================================
   15 — CONTRÔLE DES SYNCHRONISATIONS STRIPE
============================================================ */

async function claimPaymentSync(
  key,
  options = {}
) {
  const seconds = bounded(
    options.minIntervalSeconds,
    1,
    300,
    "Intervalle invalide."
  );

  const result = await query(`
    UPDATE vh_orders

    SET last_payment_sync_at = now()

    WHERE key = $1
      AND status = 'pending'
      AND payment_conflict IS NULL

      AND (
        last_payment_sync_at IS NULL
        OR last_payment_sync_at <=
          now() - $2::integer * interval '1 second'
      )

    RETURNING key
  `, [
    uuid(key),
    seconds
  ]);

  return result.rowCount === 1;
}


/* ============================================================
   16 — FINALISATION OU LIBÉRATION DES STOCKS

   Paiement confirmé :
   Le stock réservé devient définitivement vendu.

   Paiement échoué ou expiré :
   Le stock réservé redevient disponible.

   Cette fonction est exécutée dans une transaction
   avec la commande déjà verrouillée.
============================================================ */

async function settleStock(
  client,
  row,
  release
) {
  if (
    row.reservation_released_at ||
    row.status !== "pending"
  ) {
    fail(
      "Réservation déjà traitée.",
      409
    );
  }

  const lines = row.lines;

  calculateOrderTotals(
    lines,
    row.delivery_price
  );

  const refs = lines.map(
    line => normalizeRef(line.ref)
  );

  const quantities = lines.map(
    line => line.qty
  );

  const locked = await client.query(`
    SELECT ref

    FROM vh_products

    WHERE ref = ANY($1::text[])

    ORDER BY ref COLLATE "C"

    FOR UPDATE
  `, [refs]);

  if (locked.rowCount !== refs.length) {
    fail(
      "Réconciliation des stocks requise.",
      500
    );
  }

  const result = await client.query(`
    UPDATE vh_products p

    SET
      stock = p.stock + CASE
        WHEN $3::boolean THEN i.qty
        ELSE 0
      END,

      reserved_stock =
        p.reserved_stock - i.qty,

      updated_at = now()

    FROM unnest(
      $1::text[],
      $2::integer[]
    ) AS i(ref,qty)

    WHERE p.ref = i.ref
      AND p.reserved_stock >= i.qty
  `, [
    refs,
    quantities,
    release
  ]);

  if (result.rowCount !== refs.length) {
    fail(
      "Réconciliation des stocks requise.",
      500
    );
  }
}


/* ============================================================
   17 — DÉTECTION DES CONFLITS DE PAIEMENT
============================================================ */

async function markPaymentConflict(
  client,
  row,
  reason
) {
  const result = await client.query(`
    UPDATE vh_orders

    SET
      payment_conflict = $2,
      stripe_url = NULL,
      updated_at = now()

    WHERE key = $1

    RETURNING *
  `, [
    row.key,
    reason
  ]);

  if (row.payment_conflict !== reason) {
    await audit(
      client,
      "stripe",
      "payment_conflict",
      row.id
    );
  }

  return orderRow(
    result.rows[0]
  );
}


/* ============================================================
   18 — TRAITEMENT ATOMIQUE DES ÉVÉNEMENTS STRIPE

   Cette méthode est appelée exclusivement après
   vérification du webhook ou de la session Stripe
   dans api/gateway.js.
============================================================ */

async function applyStripeUpdate(input) {
  const key = uuid(
    input.key
  );

  const stripeId = clean(
    input.stripeId,
    255
  );

  if (
    !/^cs_live_[A-Za-z0-9_]+$/.test(stripeId) ||
    input.currency !== "eur" ||
    ![
      "open",
      "complete",
      "expired"
    ].includes(input.stripeStatus) ||
    ![
      null,
      "paid",
      "expired",
      "failed"
    ].includes(input.transition)
  ) {
    fail(
      "Mise à jour Stripe invalide.",
      502
    );
  }

  const amount = bounded(
    input.amount,
    1,
    LIMITS.MAX_ORDER_TOTAL,
    "Montant Stripe invalide."
  );

  const transition = input.transition;

  if (
    (
      transition === "paid" &&
      input.stripeStatus !== "complete"
    ) ||
    (
      transition === "failed" &&
      input.stripeStatus !== "complete"
    ) ||
    (
      transition === "expired" &&
      input.stripeStatus !== "expired"
    )
  ) {
    fail(
      "État Stripe incohérent.",
      502
    );
  }

  let stripeURL = "";

  if (
    input.stripeStatus === "open" &&
    input.stripeUrl
  ) {
    stripeURL = httpsUrl(
      input.stripeUrl
    );

    const url = new URL(
      stripeURL
    );

    if (
      url.hostname !== "checkout.stripe.com" ||
      url.port
    ) {
      fail(
        "URL Stripe invalide.",
        502
      );
    }
  }

  const expires =
    input.stripeExpiresAt == null
      ? null
      : bounded(
          input.stripeExpiresAt,
          1,
          Number.MAX_SAFE_INTEGER,
          "Expiration Stripe invalide."
        );

  const eventId =
    input.eventId == null
      ? null
      : clean(input.eventId, 255);

  if (
    eventId &&
    !/^evt_[A-Za-z0-9_]+$/.test(eventId)
  ) {
    fail(
      "Événement Stripe invalide.",
      502
    );
  }

  return transaction(async client => {

    const locked = await client.query(
      `SELECT *
       FROM vh_orders
       WHERE key = $1
       FOR UPDATE`,
      [key]
    );

    if (!locked.rowCount) {
      fail(
        "Commande introuvable.",
        404
      );
    }

    const row = locked.rows[0];


    /* --------------------------------------------------------
       Déduplication des événements Stripe.
    -------------------------------------------------------- */

    if (eventId) {
      const event = await client.query(`
        INSERT INTO vh_stripe_events(
          event_id,
          order_key
        )

        VALUES($1,$2)

        ON CONFLICT(event_id)
        DO NOTHING

        RETURNING event_id
      `, [
        eventId,
        key
      ]);

      if (!event.rowCount) {
        const previous = await client.query(
          `SELECT order_key
           FROM vh_stripe_events
           WHERE event_id = $1`,
          [eventId]
        );

        if (
          previous.rows[0]?.order_key !== key
        ) {
          return markPaymentConflict(
            client,
            row,
            "event_order_mismatch"
          );
        }

        return orderRow(row);
      }
    }


    /* --------------------------------------------------------
       Vérification du montant et de la session Stripe.
    -------------------------------------------------------- */

    if (
      row.total !== amount ||
      (
        row.stripe_id &&
        row.stripe_id !== stripeId
      )
    ) {
      return markPaymentConflict(
        client,
        row,
        "stripe_amount_or_session_mismatch"
      );
    }


    /* --------------------------------------------------------
       Protection des commandes ayant un statut terminal.
    -------------------------------------------------------- */

    if (row.status !== "pending") {
      if (
        transition &&
        transition !== row.status
      ) {
        return markPaymentConflict(
          client,
          row,
          "conflicting_terminal_payment"
        );
      }

      return orderRow(row);
    }

    if (row.payment_conflict) {
      return orderRow(row);
    }


    /* --------------------------------------------------------
       Protection contre les événements reçus en retard.
    -------------------------------------------------------- */

    if (
      row.stripe_status === "complete" &&
      input.stripeStatus === "open"
    ) {
      return orderRow(row);
    }


    /* --------------------------------------------------------
       Validation de la transition métier.
    -------------------------------------------------------- */

    const status = transition
      ? assertOrderTransition(
          row.status,
          transition,
          {
            stripeVerified: true
          }
        )
      : row.status;


    /* --------------------------------------------------------
       Finalisation ou libération du stock.
    -------------------------------------------------------- */

    if (status !== "pending") {
      await settleStock(
        client,
        row,
        status !== "paid"
      );
    }


    /* --------------------------------------------------------
       Enregistrement atomique de l'état du paiement.
    -------------------------------------------------------- */

    const result = await client.query(`
      UPDATE vh_orders

      SET
        stripe_id = $2,

        stripe_status = $3,

        stripe_url = $4,

        stripe_expires_at = COALESCE(
          $5,
          stripe_expires_at
        ),

        status = $6,

        paid_at = CASE
          WHEN $6 = 'paid'
          THEN now()
          ELSE paid_at
        END,

        reservation_released_at = CASE
          WHEN $6 IN ('expired','failed')
          THEN now()
          ELSE reservation_released_at
        END,

        payment_claim_token = NULL,

        payment_claim_until = NULL,

        updated_at = now()

      WHERE key = $1

      RETURNING *
    `, [
      key,
      stripeId,
      input.stripeStatus,
      stripeURL || null,
      expires,
      status
    ]);

    return orderRow(
      result.rows[0]
    );
  });
}


/* ============================================================
   19 — EXPIRATION DES RÉSERVATIONS NON UTILISÉES

   Une expiration temporelle seule ne permet jamais
   de libérer un stock lorsqu'une création Stripe
   a déjà été tentée.
============================================================ */

async function expireUnstartedReservations() {
  const candidates = await query(`
    SELECT key

    FROM vh_orders

    WHERE status = 'pending'
      AND stripe_id IS NULL
      AND payment_creation_started_at IS NULL
      AND checkout_expires_at <= extract(epoch FROM now())

    ORDER BY checkout_expires_at

    LIMIT 24
  `);

  let released = 0;

  /*
    Une transaction par commande évite de verrouiller
    plusieurs ensembles de références dans un ordre
    incompatible avec d'autres réservations.
  */

  for (const candidate of candidates.rows) {
    released += await transaction(
      async client => {

        const found = await client.query(`
          SELECT *

          FROM vh_orders

          WHERE key = $1
            AND status = 'pending'
            AND stripe_id IS NULL
            AND payment_creation_started_at IS NULL
            AND checkout_expires_at <=
              extract(epoch FROM now())

          FOR UPDATE SKIP LOCKED
        `, [candidate.key]);

        if (!found.rowCount) {
          return 0;
        }

        const row = found.rows[0];

        assertOrderTransition(
          row.status,
          "expired",
          {
            unstartedReservationExpired: true
          }
        );

        await settleStock(
          client,
          row,
          true
        );

        await client.query(`
          UPDATE vh_orders

          SET
            status = 'expired',
            reservation_released_at = now(),
            updated_at = now()

          WHERE key = $1
        `, [row.key]);

        return 1;
      }
    );
  }


  /* ----------------------------------------------------------
     Nettoyage borné des sessions expirées.
  ---------------------------------------------------------- */

  await query(`
    DELETE FROM vh_admin_sessions

    WHERE expires_at <= now()

      AND hash IN (
        SELECT hash
        FROM vh_admin_sessions
        WHERE expires_at <= now()
        LIMIT 500
      )
  `);


  /* ----------------------------------------------------------
     Nettoyage des limitations de requêtes expirées.
  ---------------------------------------------------------- */

  await query(`
    DELETE FROM vh_rate_limits

    WHERE expires_at <= now()

      AND bucket IN (
        SELECT bucket
        FROM vh_rate_limits
        WHERE expires_at <= now()
        LIMIT 1000
      )
  `);


  /* ----------------------------------------------------------
     Traitement des créations logistiques interrompues.

     Une création incertaine ne doit jamais déclencher
     automatiquement un nouveau bordereau.
  ---------------------------------------------------------- */

  await query(`
    UPDATE vh_orders

    SET
      shipment_status = 'unknown',
      shipment_claim_until = NULL,
      updated_at = now()

    WHERE key IN (
      SELECT key

      FROM vh_orders

      WHERE shipment_status = 'creating'
        AND shipment_claim_until <= now()

      LIMIT 24

      FOR UPDATE SKIP LOCKED
    )
  `);

  return released;
}


/* ============================================================
   20 — COMMANDES À RÉCONCILIER AVEC STRIPE
============================================================ */

async function listPendingOrders(limit = 12) {
  bounded(
    limit,
    1,
    50,
    "Limite invalide."
  );

  const { rows } = await query(`
    SELECT *

    FROM vh_orders

    WHERE status = 'pending'
      AND payment_conflict IS NULL

      AND (
        stripe_id IS NOT NULL
        OR payment_creation_started_at IS NOT NULL
      )

    ORDER BY
      last_payment_sync_at NULLS FIRST,
      created_at,
      key

    LIMIT $1
  `, [limit]);

  return rows.map(orderRow);
}


/* ============================================================
   21 — LIMITATION PERSISTANTE DES REQUÊTES

   Fenêtre fixe atomique enregistrée dans PostgreSQL.

   Compatible avec plusieurs instances Vercel simultanées.
============================================================ */

async function takeRateLimit(
  bucket,
  limit,
  windowSeconds
) {
  hash(bucket);

  bounded(
    limit,
    1,
    10000,
    "Limite invalide."
  );

  bounded(
    windowSeconds,
    1,
    86400,
    "Fenêtre invalide."
  );

  const { rows } = await query(`
    INSERT INTO vh_rate_limits(
      bucket,
      hits,
      expires_at
    )

    VALUES(
      $1,
      1,
      now() + $3::integer * interval '1 second'
    )

    ON CONFLICT(bucket)

    DO UPDATE SET

      hits = CASE
        WHEN vh_rate_limits.expires_at <= now()
        THEN 1

        ELSE LEAST(
          vh_rate_limits.hits + 1,
          $2::integer + 1
        )
      END,

      expires_at = CASE
        WHEN vh_rate_limits.expires_at <= now()
        THEN EXCLUDED.expires_at

        ELSE vh_rate_limits.expires_at
      END

    RETURNING hits
  `, [
    bucket,
    limit,
    windowSeconds
  ]);

  return rows[0].hits <= limit;
}


/* ============================================================
   22 — CRÉATION DES SESSIONS ADMINISTRATEURS
============================================================ */

async function createAdminSession(input) {
  const actor = actorName(
    input.actor
  );

  const expiry = new Date(
    input.expiresAt
  );

  if (
    !Number.isFinite(expiry.getTime()) ||
    expiry <= new Date() ||
    expiry.getTime() >
      Date.now() + 8 * 3600000 + 5000
  ) {
    fail(
      "Expiration de session invalide."
    );
  }

  await query(`
    INSERT INTO vh_admin_sessions(
      hash,
      actor,
      expires_at
    )

    VALUES($1,$2,$3)
  `, [
    hash(input.hash),
    actor,
    expiry.toISOString()
  ]);
}


/* ============================================================
   23 — CONSULTATION DES SESSIONS ADMINISTRATEURS
============================================================ */

async function getAdminSession(value) {
  const { rows } = await query(`
    SELECT
      actor,
      expires_at

    FROM vh_admin_sessions

    WHERE hash = $1
      AND expires_at > now()
  `, [hash(value)]);

  return rows[0]
    ? {
        actor: rows[0].actor,

        expiresAt: toISO(
          rows[0].expires_at
        )
      }
    : null;
}


/* ============================================================
   24 — DÉCONNEXION ADMINISTRATEUR
============================================================ */

async function revokeAdminSession(value) {
  await query(
    `DELETE FROM vh_admin_sessions
     WHERE hash = $1`,
    [hash(value)]
  );
}


/* ============================================================
   25 — CENTRE DE CONTRÔLE VISION HOUSE

   Données réservées aux fondateurs après authentification
   et contrôle de session dans api/gateway.js.

   Pagination des commandes par curseur.
============================================================ */

async function listAdminData({
  limit = 50,
  cursor = null,
  status = null
} = {}) {
  bounded(
    limit,
    1,
    100,
    "Limite invalide."
  );

  if (
    status !== null &&
    ![
      "pending",
      "paid",
      "expired",
      "failed"
    ].includes(status)
  ) {
    fail("Statut invalide.");
  }

  const after = cursor
    ? uuid(cursor)
    : null;

  const [
    products,
    live,
    orders,
    stats,
    history
  ] = await Promise.all([

    query(`
      SELECT *
      FROM vh_products
      ORDER BY ref COLLATE "C"
    `),

    query(`
      SELECT *
      FROM vh_live
      WHERE id = 1
    `),

    query(`
      SELECT *

      FROM vh_orders

      WHERE(
        $1::text IS NULL
        OR status = $1
      )

      AND(
        $2::uuid IS NULL

        OR (created_at,key) < (
          SELECT created_at,key
          FROM vh_orders
          WHERE key = $2
        )
      )

      ORDER BY
        created_at DESC,
        key DESC

      LIMIT $3
    `, [
      status,
      after,
      limit + 1
    ]),

    query(`
      SELECT

        count(*) FILTER(
          WHERE status = 'paid'
        )::text AS paid_count,

        count(*) FILTER(
          WHERE status = 'pending'
        )::text AS pending_count,

        COALESCE(
          sum(total) FILTER(
            WHERE status = 'paid'
          ),
          0
        )::text AS gross_paid,

        count(*) FILTER(
          WHERE payment_conflict IS NOT NULL
        )::text AS conflicts

      FROM vh_orders
    `),

    query(`
      SELECT
        actor,
        action,
        target,
        created_at

      FROM vh_audit_log

      ORDER BY id DESC

      LIMIT 25
    `)
  ]);

  const page = orders.rows.slice(
    0,
    limit
  );

  const s = stats.rows[0];

  return {
    products: products.rows.map(
      productRow
    ),

    live: liveRow(
      live.rows[0]
    ),

    orders: page.map(
      adminOrder
    ),

    nextCursor:
      orders.rows.length > limit
        ? page.at(-1).key
        : null,

    stats: {
      paidOrders: Number(
        s.paid_count
      ),

      pendingOrders: Number(
        s.pending_count
      ),

      paymentConflicts: Number(
        s.conflicts
      ),

      /*
        Montant brut des commandes effectivement payées,
        en centimes et sous forme décimale exacte.

        Ce montant ne représente pas le solde Stripe
        ni le chiffre d'affaires net des remboursements.
      */

      grossPaidCents: s.gross_paid
    },

    history: history.rows.map(
      row => ({
        actor: row.actor,
        action: row.action,
        target: row.target,

        createdAt: toISO(
          row.created_at
        )
      })
    )
  };
}


/* ============================================================
   26 — CRÉATION ET MODIFICATION DES PRODUITS

   expectedStock = null :
   création d'une nouvelle référence.

   expectedStock = nombre entier :
   modification d'un produit existant après vérification
   du stock connu par l'administrateur.
============================================================ */

async function saveProduct(input) {
  const actor = actorName(
    input.actor
  );

  const p = normalizeProduct(
    input.product
  );

  const expected = input.expectedStock;

  if (expected !== null) {
    bounded(
      expected,
      0,
      LIMITS.MAX_STOCK,
      "Stock de référence requis."
    );
  }

  return transaction(async client => {

    const values = [
      p.ref,
      p.name,
      p.variant,
      p.size,
      p.color,
      p.price,
      p.stock,
      p.image,
      p.active
    ];

    if (expected === null) {

      const created = await client.query(`
        INSERT INTO vh_products(
          ref,
          name,
          variant,
          size,
          color,
          price,
          stock,
          image,
          active,
          reserved_stock,
          updated_at
        )

        VALUES(
          $1,$2,$3,$4,$5,$6,$7,$8,$9,
          0,
          now()
        )

        ON CONFLICT(ref)

        DO NOTHING

        RETURNING ref
      `, values);

      if (!created.rowCount) {
        fail(
          "Cette référence existe déjà.",
          409
        );
      }

    } else {

      const updated = await client.query(`
        UPDATE vh_products

        SET
          name = $2,
          variant = $3,
          size = $4,
          color = $5,
          price = $6,
          stock = $7,
          image = $8,
          active = $9,
          updated_at = now()

        WHERE ref = $1
          AND stock = $10

          AND $7::integer + reserved_stock <= $11

        RETURNING ref
      `, [
        ...values,
        expected,
        LIMITS.MAX_STOCK
      ]);

      if (!updated.rowCount) {
        fail(
          "Stock modifié ou produit indisponible. Actualisez.",
          409
        );
      }
    }


    /*
      Si un produit est désactivé pendant un live,
      il est automatiquement retiré de la mise en avant.
    */

    if (!p.active) {
      await client.query(`
        UPDATE vh_live

        SET
          featured = NULL,
          updated_at = now()

        WHERE id = 1
          AND featured = $1
      `, [p.ref]);
    }

    await audit(
      client,
      actor,

      expected === null
        ? "product_created"
        : "product_updated",

      p.ref
    );

    return {
      ok: true
    };
  });
}


/* ============================================================
   27 — PILOTAGE DU LIVE SHOPPING
============================================================ */

async function setLive(input) {
  const actor = actorName(
    input.actor
  );

  const live = normalizeLive(
    input.live
  );

  return transaction(async client => {

    if (live.featured) {
      const product = await client.query(
        `SELECT ref

         FROM vh_products

         WHERE ref = $1
           AND active

         FOR UPDATE`,
        [live.featured]
      );

      if (!product.rowCount) {
        fail(
          "Référence présentée indisponible.",
          409
        );
      }
    }

    await client.query(`
      INSERT INTO vh_live(
        id,
        active,
        title,
        featured,
        updated_at
      )

      VALUES(
        1,
        $1,
        $2,
        $3,
        now()
      )

      ON CONFLICT(id)

      DO UPDATE SET
        active = EXCLUDED.active,
        title = EXCLUDED.title,
        featured = EXCLUDED.featured,
        updated_at = now()
    `, [
      live.active,
      live.title,
      live.featured || null
    ]);

    await audit(
      client,
      actor,

      live.active
        ? "live_updated"
        : "live_ended",

      live.featured || "live"
    );

    return {
      ok: true
    };
  });
}


/* ============================================================
   28 — GESTION DES NUMÉROS DE SUIVI
============================================================ */

function trackingCode(value) {
  return clean(value, 120);
}

async function setTracking(input) {
  const actor = actorName(
    input.actor
  );

  const key = uuid(
    input.key
  );

  const tracking = trackingCode(
    input.tracking
  );

  const label = httpsUrl(
    input.label,
    true
  );

  return transaction(async client => {

    const { rows } = await client.query(
      `SELECT *

       FROM vh_orders

       WHERE key = $1

       FOR UPDATE`,
      [key]
    );

    const row = rows[0];

    if (!row) {
      fail(
        "Commande introuvable.",
        404
      );
    }

    if (
      row.status !== "paid" ||
      row.payment_conflict
    ) {
      fail(
        "Cette commande ne peut pas être expédiée.",
        409
      );
    }

    if (row.shipment_status === "creating") {
      fail(
        "Vérifiez d'abord la création de bordereau en cours.",
        409
      );
    }

    if (
      row.tracking &&
      row.tracking !== tracking
    ) {
      fail(
        "Un autre suivi est déjà enregistré. Réconciliation requise.",
        409
      );
    }

    if (
      row.label_url &&
      label &&
      row.label_url !== label
    ) {
      fail(
        "Un autre bordereau est déjà enregistré.",
        409
      );
    }

    const next = [
      "shipped",
      "delivered"
    ].includes(row.shipment_status)

      ? row.shipment_status

      : input.shipped === true
        ? "shipped"
        : "label_created";

    /*
      L'administrateur saisit une référence logistique
      réellement obtenue auprès du transporteur.

      La saisie manuelle n'est pas une confirmation
      automatique fournie par le transporteur.
    */

    assertShipmentTransition(
      row.shipment_status,
      next,
      row.status,
      {
        reconciled: true
      }
    );

    await client.query(`
      UPDATE vh_orders

      SET
        tracking = $2,

        label_url = COALESCE(
          $3,
          label_url
        ),

        shipment_status = $4,

        shipment_token = NULL,

        shipment_claim_until = NULL,

        shipped_at = CASE
          WHEN $4 = 'shipped'
          THEN COALESCE(shipped_at,now())
          ELSE shipped_at
        END,

        updated_at = now()

      WHERE key = $1
    `, [
      key,
      tracking,
      label || null,
      next
    ]);

    await audit(
      client,
      actor,
      "tracking_updated",
      row.id
    );

    return {
      ok: true
    };
  });
}


/* ============================================================
   29 — RÉSERVATION DE LA CRÉATION D'UN BORDEREAU

   Empêche les créations concurrentes ou multiples.

   Aucun appel transporteur n'est réalisé ici.
============================================================ */

async function claimShipment(input) {
  const actor = actorName(
    input.actor
  );

  const key = uuid(
    input.key
  );

  const seconds = bounded(
    input.leaseSeconds,
    10,
    180,
    "Durée de verrou invalide."
  );

  const allowed = input.allowedShippingIds;

  if (
    !Array.isArray(allowed) ||
    !allowed.length ||
    allowed.some(id =>
      !["mondial", "chrono"].includes(id)
    )
  ) {
    fail(
      "Transporteur non disponible.",
      503
    );
  }

  return transaction(async client => {

    const token = randomUUID();

    const result = await client.query(`
      UPDATE vh_orders

      SET
        shipment_status = 'creating',

        shipment_token = $2,

        shipment_claim_until =
          now() + $3::integer * interval '1 second',

        updated_at = now()

      WHERE key = $1
        AND status = 'paid'
        AND payment_conflict IS NULL
        AND shipment_status = 'unshipped'
        AND tracking IS NULL
        AND label_url IS NULL

        AND shipping->>'id' = ANY($4::text[])

      RETURNING *
    `, [
      key,
      token,
      seconds,
      allowed
    ]);

    if (!result.rowCount) {
      return null;
    }

    await audit(
      client,
      actor,
      "shipment_creation_started",
      result.rows[0].id
    );

    return {
      order: orderRow(
        result.rows[0]
      ),

      token
    };
  });
}


/* ============================================================
   30 — ENREGISTREMENT DU BORDEREAU RÉEL

   Cette méthode doit recevoir exclusivement les données
   retournées par le véritable service transporteur,
   via api/gateway.js.
============================================================ */

async function completeShipment(input) {
  const actor = actorName(
    input.actor
  );

  const key = uuid(
    input.key
  );

  const token = uuid(
    input.token
  );

  const tracking = trackingCode(
    input.tracking
  );

  const label = httpsUrl(
    input.label
  );

  return transaction(async client => {

    const result = await client.query(`
      UPDATE vh_orders

      SET
        tracking = $3,

        label_url = $4,

        shipment_status = 'label_created',

        shipment_token = NULL,

        shipment_claim_until = NULL,

        updated_at = now()

      WHERE key = $1
        AND shipment_token = $2
        AND status = 'paid'
        AND payment_conflict IS NULL

        AND shipment_status IN(
          'creating',
          'unknown'
        )

        AND tracking IS NULL
        AND label_url IS NULL

      RETURNING id
    `, [
      key,
      token,
      tracking,
      label
    ]);

    if (!result.rowCount) {
      fail(
        "Réconciliation logistique requise.",
        409
      );
    }

    await audit(
      client,
      actor,
      "shipment_label_created",
      result.rows[0].id
    );

    return {
      ok: true
    };
  });
}


/* ============================================================
   31 — GESTION DES EXPÉDITIONS INCERTAINES

   Une erreur réseau peut masquer la création réelle
   d'un bordereau.

   Dans ce cas, la commande reste bloquée dans un état
   nécessitant une vérification auprès du transporteur.
============================================================ */

async function markShipmentUnknown(input) {
  const actor = actorName(
    input.actor
  );

  const key = uuid(
    input.key
  );

  const token = uuid(
    input.token
  );

  return transaction(async client => {

    const result = await client.query(`
      UPDATE vh_orders

      SET
        shipment_status = 'unknown',

        shipment_claim_until = NULL,

        updated_at = now()

      WHERE key = $1
        AND shipment_token = $2
        AND shipment_status = 'creating'

      RETURNING id
    `, [
      key,
      token
    ]);

    if (result.rowCount) {
      await audit(
        client,
        actor,
        "shipment_unknown",
        result.rows[0].id
      );
    }

    return {
      ok: true
    };
  });
}


/* ============================================================
   32 — EXPORT DU MOTEUR DE STOCKAGE VISION HOUSE

   Contrat utilisé par api/gateway.js.
============================================================ */

export const store = Object.freeze({

  // Configuration et catalogue
  isConfigured,
  getCatalog,
  getOrder,

  // Commandes et réservations
  reserveOrder,

  // Paiements Stripe
  claimPaymentCreation,
  releasePaymentCreation,
  claimPaymentSync,
  applyStripeUpdate,
  expireUnstartedReservations,
  listPendingOrders,

  // Cybersécurité
  takeRateLimit,

  // Authentification
  createAdminSession,
  getAdminSession,
  revokeAdminSession,

  // Administration
  listAdminData,
  saveProduct,
  setLive,

  // Logistique
  setTracking,
  claimShipment,
  completeShipment,
  markShipmentUnknown

});


/* ============================================================

   VISION HOUSE
   LIVE MEDIA SHOPPING

   DATABASE & TRANSACTION ENGINE

   END OF FILE

============================================================ */
