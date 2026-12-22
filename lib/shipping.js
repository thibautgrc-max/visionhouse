
/*
 * ============================================================
 * VISION HOUSE — SHIPPING ENGINE
 * Fichier : lib/shipping.js
 *
 * Node.js / Vercel / ES Modules
 * Montants : centimes d'euro TTC.
 *
 * Contrat api/gateway.js :
 *   getShippingMethods()
 *   findRelayPoints({ postal, city })
 *   createShippingLabel(order, options)
 *
 * Documentation officielle Mondial Relay :
 * https://www.mondialrelay.fr/media/125379/web-service-solution-v514.pdf
 * https://www.mondialrelay.fr/WebService/WebService.asmx
 *
 * IMPORTANT :
 *
 * - Aucun tarif ni poids n'est inventé.
 * - Aucun identifiant confidentiel n'est exposé.
 * - Aucun bordereau fictif n'est généré.
 * - Aucune API Chronopost non vérifiée n'est appelée.
 * - L'activation exige les contrats et paramètres réels.
 *
 * Le module Mondial Relay prépare la recherche SOAP réelle.
 * La création de bordereaux reste désactivée tant que
 * l'intégration contractuelle n'est pas implémentée.
 *
 * Les verrous persistants de création sont gérés par store.js
 * et api/gateway.js, pas par la mémoire Vercel.
 *
 * ATTENTION :
 * Le gateway existant accepte un prix fixe par méthode.
 * La tarification dynamique selon le poids nécessiterait
 * une évolution coordonnée du gateway et du store.
 * Ce fichier n'invente pas cette compatibilité.
 * ============================================================
 */

import { createHash } from "node:crypto";
import { AppError } from "./domain.js";

/* ============================================================
 * 01 — CONSTANTES
 * ============================================================ */

const CURRENCY = "EUR";
const COUNTRY = "FR";

const MAX_DELIVERY_CENTS = 50000;
const MAX_RELAY_RESULTS = 50;

const NETWORK_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 512 * 1024;

const MONDIAL_ENDPOINT =
  "https://www.mondialrelay.fr/WebService/WebService.asmx";

const MONDIAL_NAMESPACE =
  "http://www.mondialrelay.fr/webservice/";

const MONDIAL_SEARCH_OPERATION =
  "WSI4_PointRelais_Recherche";

const SHIPPING_IDS = Object.freeze({
  MONDIAL: "mondial",
  CHRONO: "chrono"
});

/* ============================================================
 * 02 — ERREURS ET VALIDATION
 * ============================================================ */

function fail(message, status = 400) {
  throw new AppError(message, status);
}

function clean(value, max = 120) {
  if (
    typeof value !== "string" ||
    value.length > max ||
    /[\p{Cc}\p{Cs}<>]/u.test(value)
  ) {
    return "";
  }

  return value.trim();
}

function integer(value, min, max) {
  return (
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function env(name) {
  return clean(process.env[name], 500);
}

function cents(name) {
  const raw = env(name);

  if (!/^(0|[1-9]\d{0,4})$/.test(raw)) {
    return null;
  }

  const value = Number(raw);

  return integer(
    value,
    0,
    MAX_DELIVERY_CENTS
  )
    ? value
    : null;
}

function validPostal(value) {
  return (
    typeof value === "string" &&
    /^[0-9]{5}$/.test(value)
  );
}

function validCity(value) {
  return (
    typeof value === "string" &&
    value.length >= 2 &&
    value.length <= 80 &&
    /^[\p{L}\p{M}0-9 .,'’()-]+$/u.test(value)
  );
}

function validHttpsUrl(value) {
  if (
    typeof value !== "string" ||
    value.length > 2000
  ) {
    return false;
  }

  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlValue(xml, tag) {
  const safeTag = tag.replace(
    /[^A-Za-z0-9_]/g,
    ""
  );

  const expression = new RegExp(
    "<(?:[A-Za-z0-9_]+:)?" +
      safeTag +
      "(?:\\s[^>]*)?>([\\s\\S]*?)" +
      "<\\/(?:[A-Za-z0-9_]+:)?" +
      safeTag +
      "\\s*>",
    "i"
  );

  const match = xml.match(expression);

  return match
    ? decodeXml(match[1]).trim()
    : "";
}

/* ============================================================
 * 03 — CONFIGURATION MONDIAL RELAY
 *
 * Variables nécessaires :
 *
 * MONDIAL_ENSEIGNE
 * MONDIAL_PRIVATE_KEY
 * MONDIAL_PRICE_CENTS
 * MONDIAL_CONTRACT_VERIFIED=1
 *
 * Le prix doit correspondre au contrat réel.
 *
 * La configuration des bordereaux est distincte :
 * elle n'est pas activée par la seule présence
 * des identifiants de recherche.
 * ============================================================ */

function mondialConfig() {
  const enseigne = env("MONDIAL_ENSEIGNE");
  const privateKey = env("MONDIAL_PRIVATE_KEY");
  const price = cents("MONDIAL_PRICE_CENTS");
  const action = env("MONDIAL_RELAY_ACTION");

  if (
    env("MONDIAL_CONTRACT_VERIFIED") !== "1" ||
    !/^[0-9A-Z ]{8}$/.test(enseigne) ||
    !/^[A-Z0-9]{2,8}$/.test(action) ||
    !privateKey ||
    privateKey.length > 100 ||
    price === null
  ) {
    return null;
  }

  return {
    enseigne,
    privateKey,
    action,
    price,
    currency: CURRENCY,
    country: COUNTRY
  };
}

/* ============================================================
 * 04 — CONFIGURATION CHRONOPOST
 *
 * Variables :
 *
 * CHRONO_ACCOUNT
 * CHRONO_PASSWORD
 * CHRONO_PRODUCT_CODE
 * CHRONO_PRICE_CENTS
 * CHRONO_CONTRACT_VERIFIED=1
 *
 * Le code produit et le contrat doivent être validés
 * auprès de Chronopost.
 *
 * Sans spécification contractuelle confirmée,
 * aucune requête d'expédition n'est effectuée.
 * ============================================================ */

function chronoConfig() {
  const account = env("CHRONO_ACCOUNT");
  const password = env("CHRONO_PASSWORD");
  const productCode = env("CHRONO_PRODUCT_CODE");
  const price = cents("CHRONO_PRICE_CENTS");

  if (
    env("CHRONO_CONTRACT_VERIFIED") !== "1" ||
    env("CHRONO_HOME_DELIVERY_VERIFIED") !== "1" ||
    !account ||
    !password ||
    !productCode ||
    price === null
  ) {
    return null;
  }

  return {
    account,
    password,
    productCode,
    price,
    currency: CURRENCY,
    country: COUNTRY
  };
}

/* ============================================================
 * 05 — MÉTHODES DE LIVRAISON
 *
 * Compatible avec availableShipping() du gateway.
 *
 * automaticLabel reste false tant que les opérations
 * d'étiquetage ne sont pas opérationnelles.
 * ============================================================ */

export async function getShippingMethods() {
  const methods = [];

  const mondial = mondialConfig();

  if (mondial) {
    methods.push({
      id: SHIPPING_IDS.MONDIAL,
      name: "Mondial Relay",
      detail: "Livraison en point relais",
      price: mondial.price,
      relay: true,
      automaticLabel: false
    });
  }

  const chrono = chronoConfig();

  if (chrono) {
    methods.push({
      id: SHIPPING_IDS.CHRONO,
      name: "Chronopost",
      detail: "Livraison selon le service contractuel",
      price: chrono.price,
      relay: false,
      automaticLabel: false
    });
  }

  return methods;
}

/* ============================================================
 * 06 — CLIENT HTTP SÉCURISÉ
 * ============================================================ */

async function requestXml(url, body, soapAction) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    NETWORK_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: `"${soapAction}"`,
        Accept: "text/xml"
      },
      body,
      signal: controller.signal,
      redirect: "error",
      cache: "no-store"
    });

    if (!response.ok) {
      fail(
        "Le service de livraison est momentanément indisponible.",
        503
      );
    }

    const type =
      response.headers.get("content-type") || "";

    if (!/xml/i.test(type)) {
      fail(
        "Réponse transporteur invalide.",
        502
      );
    }

    const declaredLength = Number(
      response.headers.get("content-length")
    );

    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_RESPONSE_BYTES
    ) {
      fail(
        "Réponse transporteur trop volumineuse.",
        502
      );
    }

    const reader = response.body?.getReader();

    if (!reader) {
      fail(
        "Réponse transporteur vide.",
        502
      );
    }

    const chunks = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        total += value.byteLength;

        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel();

          fail(
            "Réponse transporteur trop volumineuse.",
            502
          );
        }

        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks).toString("utf8");

  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    fail(
      "Le transporteur ne répond pas. Réessayez ultérieurement.",
      503
    );

  } finally {
    clearTimeout(timeout);
  }
}

/* ============================================================
 * 07 — SIGNATURE MONDIAL RELAY
 *
 * Signature MD5 prévue par le protocole SOAP historique.
 * Elle ne remplace pas HTTPS.
 *
 * L'ordre exact des champs est obligatoire.
 * ============================================================ */

function mondialSecurity(fields, privateKey) {
  const content =
    fields.map(field => String(field)).join("") +
    privateKey;

  return createHash("md5")
    .update(content, "utf8")
    .digest("hex")
    .toUpperCase();
}

/* ============================================================
 * 08 — RECHERCHE MONDIAL RELAY
 *
 * Méthode officielle :
 * WSI4_PointRelais_Recherche
 *
 * Aucun point relais n'est fabriqué localement.
 * ============================================================ */

function mondialSearchBody(config, postal) {
  const params = [
    ["Enseigne", config.enseigne],
    ["Pays", COUNTRY],
    ["NumPointRelais", ""],
    ["Ville", ""],
    ["CP", postal],
    ["Latitude", ""],
    ["Longitude", ""],
    ["Taille", ""],
    ["Poids", ""],
    ["Action", config.action],
    ["DelaiEnvoi", "0"],
    ["RayonRecherche", "20"],
    ["TypeActivite", ""],
    ["NACE", ""],
    ["NombreResultats", "20"]
  ];

  const security = mondialSecurity(
    params.map(([, value]) => value),
    config.privateKey
  );

  const fields = [
    ...params,
    ["Security", security]
  ];

  const elements = fields
    .map(
      ([key, value]) =>
        `<${key}>${escapeXml(value)}</${key}>`
    )
    .join("");

  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap:Envelope ' +
    'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
    "<soap:Body>" +
    `<${MONDIAL_SEARCH_OPERATION} xmlns="${MONDIAL_NAMESPACE}">` +
    elements +
    `</${MONDIAL_SEARCH_OPERATION}>` +
    "</soap:Body>" +
    "</soap:Envelope>"
  );
}

/* ============================================================
 * 09 — EXTRACTION DES POINTS RELAIS
 *
 * Le parseur ci-dessous est limité aux champs simples
 * de la réponse SOAP officielle.
 *
 * Une réponse ambiguë est refusée.
 * ============================================================ */

function parseMondialPoints(xml) {
  if (
    typeof xml !== "string" ||
    !xml.includes(
      "WSI4_PointRelais_RechercheResponse"
    )
  ) {
    fail(
      "Réponse Mondial Relay non reconnue.",
      502
    );
  }

  if (/<(?:\w+:)?Fault(?:\s|>)/i.test(xml)) {
    fail(
      "Mondial Relay a refusé la recherche.",
      502
    );
  }

  const result = xml.match(
    /<(?:\w+:)?WSI4_PointRelais_RechercheResult(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?WSI4_PointRelais_RechercheResult\s*>/i
  );

  if (!result) {
    fail(
      "Résultat Mondial Relay manquant.",
      502
    );
  }

  const resultXml = result[1];
  const status = xmlValue(resultXml.replace(/<(?:\w+:)?PointsRelais(?:\s[^>]*)?>[\s\S]*?<\/(?:\w+:)?PointsRelais\s*>/gi, ""), "STAT");

  if (status && status !== "0") {
    fail(
      "La recherche Mondial Relay est indisponible.",
      503
    );
  }

  if (!/<(?:\w+:)?PointsRelais(?:\s|>|\/)/i.test(resultXml)) {
    fail("Réponse Mondial Relay sans liste de points relais.", 502);
  }

  const blocks = [
    ...resultXml.matchAll(
      /<(?:\w+:)?PointRelais_Details(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?PointRelais_Details\s*>/gi
    )
  ];

  const points = [];
  const seen = new Set();

  for (const match of blocks) {
    const block = match[1];

    const id = clean(
      xmlValue(block, "Num"),
      60
    );

    const name = clean(
      xmlValue(block, "LgAdr1"),
      100
    );

    const address = clean(
      [
        xmlValue(block, "LgAdr2"),
        xmlValue(block, "LgAdr3")
      ]
        .filter(Boolean)
        .join(" "),
      160
    );

    const postal = clean(
      xmlValue(block, "CP"),
      5
    );

    const city = clean(
      xmlValue(block, "Ville"),
      80
    );

    const country = clean(
      xmlValue(block, "Pays"),
      2
    ).toUpperCase();

    const pointStatus = xmlValue(
      block,
      "STAT"
    );

    if (
      !/^[0-9]{6}$/.test(id) ||
      !name ||
      !address ||
      !validPostal(postal) ||
      !validCity(city) ||
      country !== COUNTRY ||
      (pointStatus && pointStatus !== "0") ||
      seen.has(id)
    ) {
      continue;
    }

    seen.add(id);

    points.push({
      id,
      name,
      address,
      postal,
      city
    });

    if (points.length >= MAX_RELAY_RESULTS) {
      break;
    }
  }

  if (
    blocks.length > 0 &&
    points.length === 0
  ) {
    fail(
      "Les points relais retournés sont invalides.",
      502
    );
  }

  return points;
}

/* ============================================================
 * 10 — RECHERCHE PUBLIQUE DE POINTS RELAIS
 *
 * Signature exigée par api/gateway.js :
 * findRelayPoints({ postal, city })
 * ============================================================ */

export async function findRelayPoints({
  postal,
  city
} = {}) {
  if (!validPostal(postal)) {
    fail(
      "Code postal français invalide.",
      400
    );
  }

  if (!validCity(city)) {
    fail(
      "Ville invalide.",
      400
    );
  }

  const config = mondialConfig();

  if (!config) {
    fail(
      "La recherche Mondial Relay n'est pas configurée.",
      503
    );
  }

  const body = mondialSearchBody(
    config,
    postal
  );

  const xml = await requestXml(
    MONDIAL_ENDPOINT,
    body,
    MONDIAL_NAMESPACE +
      MONDIAL_SEARCH_OPERATION
  );

  return parseMondialPoints(xml);
}

/* ============================================================
 * 11 — VALIDATION DES COLIS
 *
 * Les poids et dimensions doivent provenir de données
 * réelles, pas d'estimations automatiques.
 *
 * Les limites exactes dépendent du service contractuel.
 * ============================================================ */

function validateParcel(parcel) {
  if (
    !parcel ||
    typeof parcel !== "object" ||
    Array.isArray(parcel)
  ) {
    fail(
      "Dimensions et poids du colis manquants.",
      422
    );
  }

  const {
    weightGrams,
    lengthMm,
    widthMm,
    heightMm
  } = parcel;

  if (
    !integer(weightGrams, 1, 1000000) ||
    !integer(lengthMm, 1, 10000) ||
    !integer(widthMm, 1, 10000) ||
    !integer(heightMm, 1, 10000)
  ) {
    fail(
      "Poids ou dimensions du colis invalides.",
      422
    );
  }

  return {
    weightGrams,
    lengthMm,
    widthMm,
    heightMm
  };
}

/* ============================================================
 * 12 — VALIDATION DES COMMANDES
 * ============================================================ */

function validateOrder(order) {
  if (
    !order ||
    typeof order !== "object" ||
    Array.isArray(order)
  ) {
    fail(
      "Commande invalide.",
      400
    );
  }

  if (order.status !== "paid") {
    fail(
      "Seule une commande payée peut être expédiée.",
      409
    );
  }

  if (
    !order.id ||
    !order.key ||
    !Array.isArray(order.lines) ||
    order.lines.length === 0
  ) {
    fail(
      "Informations de commande incomplètes.",
      422
    );
  }

  if (
    !order.customer ||
    typeof order.customer !== "object"
  ) {
    fail(
      "Coordonnées du destinataire manquantes.",
      422
    );
  }

  if (
    !order.shipping ||
    ![
      SHIPPING_IDS.MONDIAL,
      SHIPPING_IDS.CHRONO
    ].includes(order.shipping.id)
  ) {
    fail(
      "Transporteur de la commande invalide.",
      422
    );
  }

  if (
    order.shipment?.tracking ||
    order.shipment?.label ||
    order.shipmentStatus === "label_created" ||
    order.shipmentStatus === "creating" ||
    order.shipmentStatus === "unknown" ||
    order.shipmentStatus === "shipped" ||
    order.shipmentStatus === "delivered"
  ) {
    fail(
      "Cette commande possède déjà une opération d'expédition.",
      409
    );
  }

  return order;
}

/* ============================================================
 * 13 — VALIDATION DU POINT RELAIS
 *
 * Avant toute création d'étiquette, le point choisi doit
 * être confirmé par une interrogation transporteur.
 * ============================================================ */

async function validateSelectedRelay(point) {
  if (
    !point ||
    typeof point !== "object" ||
    !/^[0-9]{6}$/.test(
      String(point.id || "")
    ) ||
    !validPostal(point.postal) ||
    !validCity(point.city)
  ) {
    fail(
      "Point relais sélectionné invalide.",
      422
    );
  }

  const available = await findRelayPoints({
    postal: point.postal,
    city: point.city
  });

  const selected = available.find(
    candidate =>
      candidate.id === point.id &&
      candidate.postal === point.postal
  );

  if (!selected) {
    fail(
      "Le point relais sélectionné n'est plus disponible.",
      409
    );
  }

  return selected;
}

/* ============================================================
 * 14 — CRÉATION DES BORDEREAUX
 *
 * Signature exigée :
 * createShippingLabel(order, options)
 *
 * IMPORTANT :
 *
 * La documentation générique d'un transporteur ne suffit
 * pas à connaître les services autorisés par un contrat.
 *
 * L'intégration d'étiquetage doit impérativement garantir :
 *
 * 1. Le produit contractuel autorisé.
 * 2. La validation des données expéditeur/destinataire.
 * 3. Le poids et les dimensions réels.
 * 4. La gestion des erreurs métier.
 * 5. La récupération du PDF officiel.
 * 6. Le numéro de suivi officiel.
 * 7. La réconciliation après réponse ambiguë.
 * 8. L'absence de double création.
 *
 * Le gateway actuel exige une URL HTTPS de bordereau.
 * Un PDF brut ne peut pas lui être transmis directement.
 *
 * Tant qu'aucun stockage privé de PDF et qu'aucune
 * stratégie contractuelle d'idempotence ne sont validés,
 * cette fonction refuse toute création.
 *
 * Ce refus est volontaire : aucune expédition fictive
 * ou double facturation transporteur n'est permise.
 * ============================================================ */

export async function createShippingLabel(
  order,
  options = {}
) {
  validateOrder(order);

  if (
    !options ||
    typeof options !== "object" ||
    typeof options.idempotencyKey !== "string" ||
    options.idempotencyKey !==
      "vh-label-" + order.id
  ) {
    fail(
      "Clé d'idempotence logistique invalide.",
      422
    );
  }

  const method = order.shipping.id;

  if (method === SHIPPING_IDS.MONDIAL) {
    if (!mondialConfig()) {
      fail(
        "Contrat Mondial Relay non configuré.",
        503
      );
    }
  } else if (method === SHIPPING_IDS.CHRONO) {
    if (!chronoConfig()) {
      fail(
        "Contrat Chronopost non configuré.",
        503
      );
    }
  }

  /*
   * Aucun appel de création n'est effectué ici.
   *
   * L'activation nécessite la validation des opérations
   * contractuelles réelles et la compatibilité avec
   * le mécanisme de verrouillage PostgreSQL existant.
   *
   * api/gateway.js marque actuellement toute erreur de
   * création comme "unknown", ce qui empêche une
   * nouvelle tentative automatique non contrôlée.
   */

  fail(
    "La génération automatique de bordereaux n'est pas encore activée pour ce transporteur.",
    503
  );
}

/* ============================================================
 * VISION HOUSE
 * LIVE MEDIA SHOPPING
 *
 * SHIPPING ENGINE — FIN DU FICHIER
 *
 * État :
 * - Contrats : configuration préparée.
 * - Tarifs fixes : configuration préparée.
 * - Recherche Mondial Relay : SOAP préparé, non testé.
 * - Chronopost : configuration préparée.
 * - Bordereaux : désactivés.
 * - Suivi réel : en attente d'intégration contractuelle.
 * - Aucun transporteur simulé.
 *
 * Mise en production conditionnée aux tests d'intégration,
 * à la validation des contrats et à la sécurisation
 * du stockage des étiquettes.
 * ============================================================
 */
