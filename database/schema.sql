/* ============================================================
   VISION HOUSE — DATABASE SCHEMA
   Fichier : database/schema.sql

   PostgreSQL 15+ / Neon / Vercel

   Compatible avec :
   - lib/store.js
   - lib/domain.js
   - api/gateway.js

   ARCHITECTURE :
   - Catalogue et stocks.
   - Gestion des lives.
   - Commandes et réservations.
   - Paiements Stripe.
   - Logistique.
   - Sessions administrateurs.
   - Journal des opérations.

   INSTALLATION :

   Exécuter avec le propriétaire de la base Vision House
   disposant du privilège CREATEROLE, sur une base dédiée.

   Ce script est transactionnel et réexécutable sur une
   installation compatible.

   Le rôle vh_app est un rôle de groupe sans connexion.
   Un rôle de connexion SQL non privilégié devra être créé
   séparément et recevoir vh_app avant d'être configuré
   dans DATABASE_URL sur Vercel.

   Aucune commande, aucun produit et aucun administrateur
   fictifs ne sont créés.

   Les coordonnées clients sont chiffrées par lib/store.js.

   Compatibilité des colonnes contrôlée.
   L'exécution sur une véritable instance PostgreSQL et
   les tests de charge restent à effectuer.

   Documentation :
   https://www.postgresql.org/docs/current/ddl-constraints.html
   https://www.postgresql.org/docs/current/ddl-priv.html
============================================================ */


BEGIN;

SET LOCAL search_path TO pg_catalog, public;

SET LOCAL TIME ZONE 'UTC';

SET LOCAL lock_timeout = '10s';


/* ============================================================
   01 — VERROUILLAGE DE L'INITIALISATION
============================================================ */

SELECT pg_advisory_xact_lock(
    hashtextextended(
        'vision-house-schema-v1',
        0
    )
);


/* ============================================================
   02 — GÉNÉRATION DES NUMÉROS DE COMMANDES

   Exemples :
   VH-2026-000001
   VH-2026-000002
   VH-2026-000003

   Ces numéros sont des références de commandes.
   Ils ne constituent pas une numérotation de factures.
============================================================ */

CREATE SEQUENCE IF NOT EXISTS public.vh_order_number_seq

    AS bigint

    INCREMENT BY 1

    MINVALUE 1

    NO MAXVALUE

    START WITH 1

    CACHE 1

    NO CYCLE;


/* ============================================================
   03 — MOTEUR DE VALIDATION DES ARTICLES

   Contrôle des données historiques d'une commande :

   - Maximum 25 références distinctes.
   - Maximum 25 exemplaires par référence.
   - Maximum 50 articles.
   - Aucun prix négatif.
   - Aucune quantité décimale.
   - Aucun doublon de référence.
   - Cohérence du sous-total.
============================================================ */

CREATE OR REPLACE FUNCTION public.vh_valid_order_lines(

    p_lines jsonb,

    p_subtotal integer

)

RETURNS boolean

LANGUAGE plpgsql

IMMUTABLE

STRICT

SET search_path TO pg_catalog

AS $function$

DECLARE

    item jsonb;

    item_ref text;

    seen_refs text[] := ARRAY[]::text[];

    unit_price numeric;

    item_qty numeric;

    total_qty integer := 0;

    computed_subtotal bigint := 0;

BEGIN

    IF jsonb_typeof(p_lines)
        IS DISTINCT FROM 'array'
    THEN

        RETURN false;

    END IF;


    IF jsonb_array_length(p_lines)
        NOT BETWEEN 1 AND 25
    THEN

        RETURN false;

    END IF;


    FOR item IN

        SELECT value
        FROM jsonb_array_elements(p_lines)

    LOOP

        IF jsonb_typeof(item)
            IS DISTINCT FROM 'object'
        THEN

            RETURN false;

        END IF;


        IF jsonb_typeof(item->'ref')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(item->'name')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(item->'variant')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(item->'price')
                IS DISTINCT FROM 'number'

            OR jsonb_typeof(item->'qty')
                IS DISTINCT FROM 'number'

        THEN

            RETURN false;

        END IF;


        item_ref := item->>'ref';


        IF item_ref COLLATE "C"
                !~ '^[A-Z0-9][A-Z0-9_-]{0,23}$'

            OR item_ref = ANY(seen_refs)

            OR char_length(
                btrim(item->>'name')
            ) NOT BETWEEN 1 AND 100

            OR char_length(item->>'name') > 100

            OR char_length(item->>'variant') > 120

        THEN

            RETURN false;

        END IF;


        seen_refs := array_append(
            seen_refs,
            item_ref
        );


        unit_price :=
            (item->>'price')::numeric;

        item_qty :=
            (item->>'qty')::numeric;


        IF unit_price NOT BETWEEN 1 AND 10000000

            OR unit_price <> trunc(unit_price)

            OR item_qty NOT BETWEEN 1 AND 25

            OR item_qty <> trunc(item_qty)

        THEN

            RETURN false;

        END IF;


        total_qty :=
            total_qty + item_qty::integer;


        computed_subtotal :=
            computed_subtotal +
            unit_price::bigint * item_qty::bigint;


        IF total_qty > 50

            OR computed_subtotal > 500000000

        THEN

            RETURN false;

        END IF;

    END LOOP;


    RETURN computed_subtotal = p_subtotal;

END;

$function$;


/* ============================================================
   04 — VALIDATION DES INFORMATIONS DE LIVRAISON

   Compatible avec les structures réellement produites
   par lib/store.js.

   La disponibilité effective des modes de livraison et
   des points relais reste vérifiée par lib/shipping.js.
============================================================ */

CREATE OR REPLACE FUNCTION public.vh_valid_shipping(

    p_shipping jsonb,

    p_delivery_price integer

)

RETURNS boolean

LANGUAGE plpgsql

IMMUTABLE

STRICT

SET search_path TO pg_catalog

AS $function$

DECLARE

    point_data jsonb;

    shipping_price numeric;

BEGIN

    IF jsonb_typeof(p_shipping)
        IS DISTINCT FROM 'object'
    THEN

        RETURN false;

    END IF;


    IF jsonb_typeof(p_shipping->'id')
            IS DISTINCT FROM 'string'

        OR jsonb_typeof(p_shipping->'name')
            IS DISTINCT FROM 'string'

        OR jsonb_typeof(p_shipping->'detail')
            IS DISTINCT FROM 'string'

        OR jsonb_typeof(p_shipping->'price')
            IS DISTINCT FROM 'number'

        OR jsonb_typeof(p_shipping->'relay')
            IS DISTINCT FROM 'boolean'

    THEN

        RETURN false;

    END IF;


    IF (p_shipping->>'id')
            NOT IN ('mondial', 'chrono')

        OR char_length(
            btrim(p_shipping->>'name')
        ) NOT BETWEEN 1 AND 100

        OR char_length(
            p_shipping->>'name'
        ) > 100

        OR char_length(
            p_shipping->>'detail'
        ) > 150

    THEN

        RETURN false;

    END IF;


    shipping_price :=
        (p_shipping->>'price')::numeric;


    IF shipping_price NOT BETWEEN 0 AND 50000

        OR shipping_price <> trunc(shipping_price)

        OR shipping_price <> p_delivery_price

    THEN

        RETURN false;

    END IF;


    point_data := p_shipping->'point';


    IF p_shipping->'relay' = 'true'::jsonb THEN

        IF jsonb_typeof(point_data)
            IS DISTINCT FROM 'object'
        THEN

            RETURN false;

        END IF;


        IF jsonb_typeof(point_data->'id')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(point_data->'name')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(point_data->'address')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(point_data->'postal')
                IS DISTINCT FROM 'string'

            OR jsonb_typeof(point_data->'city')
                IS DISTINCT FROM 'string'

        THEN

            RETURN false;

        END IF;


        IF char_length(
                btrim(point_data->>'id')
            ) NOT BETWEEN 1 AND 60

            OR char_length(point_data->>'id') > 60

            OR char_length(
                btrim(point_data->>'name')
            ) NOT BETWEEN 1 AND 100

            OR char_length(point_data->>'name') > 100

            OR char_length(
                btrim(point_data->>'address')
            ) NOT BETWEEN 1 AND 160

            OR char_length(point_data->>'address') > 160

            OR (point_data->>'postal') COLLATE "C"
                !~ '^[0-9]{5}$'

            OR char_length(
                btrim(point_data->>'city')
            ) NOT BETWEEN 1 AND 80

            OR char_length(point_data->>'city') > 80

        THEN

            RETURN false;

        END IF;

    ELSE

        IF point_data IS DISTINCT FROM 'null'::jsonb THEN

            RETURN false;

        END IF;

    END IF;


    RETURN true;

END;

$function$;


/* ============================================================
   05 — TABLE DES PRODUITS

   Chaque référence correspond à un article vendable.

   stock :
   Quantité immédiatement disponible.

   reserved_stock :
   Quantité réservée par des commandes en attente de paiement.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_products (

    ref text COLLATE "C" PRIMARY KEY,

    name text NOT NULL,

    variant text NOT NULL DEFAULT '',

    size text NOT NULL DEFAULT '',

    color text NOT NULL DEFAULT '',

    price integer NOT NULL,

    stock integer NOT NULL DEFAULT 0,

    reserved_stock integer NOT NULL DEFAULT 0,

    image text NOT NULL DEFAULT '',

    active boolean NOT NULL DEFAULT true,

    updated_at timestamptz NOT NULL DEFAULT now(),


    CONSTRAINT vh_products_ref_format

        CHECK (
            ref ~ '^[A-Z0-9][A-Z0-9_-]{0,23}$'
        ),


    CONSTRAINT vh_products_name_format

        CHECK (
            char_length(btrim(name)) >= 1
            AND char_length(name) <= 100
        ),


    CONSTRAINT vh_products_variant_length

        CHECK (
            char_length(variant) <= 120
        ),


    CONSTRAINT vh_products_size_length

        CHECK (
            char_length(size) <= 40
        ),


    CONSTRAINT vh_products_color_length

        CHECK (
            char_length(color) <= 40
        ),


    CONSTRAINT vh_products_price_range

        CHECK (
            price BETWEEN 1 AND 10000000
        ),


    CONSTRAINT vh_products_stock_range

        CHECK (
            stock BETWEEN 0 AND 100000
        ),


    CONSTRAINT vh_products_reserved_stock_range

        CHECK (
            reserved_stock BETWEEN 0 AND 100000
        ),


    CONSTRAINT vh_products_stock_capacity

        CHECK (
            stock::bigint +
            reserved_stock::bigint
            <= 100000
        ),


    CONSTRAINT vh_products_image_format

        CHECK (
            char_length(image) <= 2000

            AND (
                image = ''
                OR image LIKE 'https://%'
            )
        )

);


/* ============================================================
   06 — TABLE DE PILOTAGE DU LIVE

   Une seule session principale Vision House.

   Le statut public est piloté par les fondateurs ou
   un futur connecteur officiel de diffusion.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_live (

    id integer PRIMARY KEY DEFAULT 1,

    active boolean NOT NULL DEFAULT false,

    title text NOT NULL DEFAULT '',

    featured text COLLATE "C",

    updated_at timestamptz NOT NULL DEFAULT now(),


    CONSTRAINT vh_live_singleton

        CHECK (
            id = 1
        ),


    CONSTRAINT vh_live_title_length

        CHECK (
            char_length(title) <= 80
        ),


    CONSTRAINT vh_live_featured_fk

        FOREIGN KEY (featured)

        REFERENCES public.vh_products(ref)

        ON UPDATE RESTRICT

        ON DELETE RESTRICT,


    CONSTRAINT vh_live_inactive_consistency

        CHECK (
            active

            OR (
                title = ''
                AND featured IS NULL
            )
        )

);


/* ============================================================
   07 — TABLE CENTRALE DES COMMANDES

   Toutes les informations commerciales sont enregistrées
   au moment de la réservation.

   Une modification ultérieure du prix d'un produit
   ne modifie jamais une commande existante.

   fingerprint n'est pas UNIQUE :
   deux commandes légitimes peuvent avoir un panier identique.
   C'est la clé UUID de commande qui assure l'idempotence.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_orders (


    /* Identification */

    key uuid PRIMARY KEY,

    id text NOT NULL UNIQUE,

    fingerprint text NOT NULL,


    /* État commercial */

    status text NOT NULL DEFAULT 'pending',

    lines jsonb NOT NULL,

    customer_encrypted text NOT NULL,

    shipping jsonb NOT NULL,


    /* Montants TTC en centimes */

    subtotal integer NOT NULL,

    delivery_price integer NOT NULL,

    total integer NOT NULL,


    /* Informations légales */

    legal_version text NOT NULL,

    legal_url text NOT NULL,

    accepted_at timestamptz NOT NULL,


    /* Réservation */

    checkout_origin text NOT NULL,

    checkout_expires_at bigint NOT NULL,

    created_at timestamptz NOT NULL DEFAULT now(),

    updated_at timestamptz NOT NULL DEFAULT now(),

    paid_at timestamptz,

    reservation_released_at timestamptz,


    /* Intégration Stripe */

    stripe_id text UNIQUE,

    stripe_status text,

    stripe_url text,

    stripe_expires_at bigint,

    payment_creation_started_at timestamptz,

    payment_claim_token uuid,

    payment_claim_until timestamptz,

    last_payment_sync_at timestamptz,

    payment_conflict text,


    /* Logistique */

    shipment_status text NOT NULL DEFAULT 'unshipped',

    shipment_token uuid,

    shipment_claim_until timestamptz,

    tracking text,

    label_url text,

    shipped_at timestamptz,


    /* --------------------------------------------------------
       CONTRAINTES D'IDENTIFICATION
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_id_format

        CHECK (
            id COLLATE "C"
                ~ '^VH-[0-9]{4}-[0-9]{6,19}$'
        ),


    CONSTRAINT vh_orders_fingerprint_format

        CHECK (
            fingerprint COLLATE "C"
                ~ '^[a-f0-9]{64}$'
        ),


    /* --------------------------------------------------------
       PROTECTION DES COORDONNÉES CLIENTS

       Format AES-256-GCM produit par lib/store.js :
       version.iv.tag.contenu_chiffré
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_customer_encryption_format

        CHECK (

            char_length(customer_encrypted) <= 16384

            AND customer_encrypted COLLATE "C" ~

                '^v1[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{22}[.][A-Za-z0-9_-]+$'

        ),


    /* --------------------------------------------------------
       CONDITIONS GÉNÉRALES DE VENTE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_legal_version_format

        CHECK (
            char_length(btrim(legal_version)) >= 1
            AND char_length(legal_version) <= 80
        ),


    CONSTRAINT vh_orders_legal_url_format

        CHECK (
            char_length(legal_url) <= 2000
            AND legal_url LIKE 'https://%'
        ),


    CONSTRAINT vh_orders_origin_format

        CHECK (
            char_length(checkout_origin) <= 2000

            AND checkout_origin ~
                '^https://[^/@?#[:space:]]+$'
        ),


    /* --------------------------------------------------------
       COHÉRENCE FINANCIÈRE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_subtotal_range

        CHECK (
            subtotal BETWEEN 1 AND 500000000
        ),


    CONSTRAINT vh_orders_delivery_price_range

        CHECK (
            delivery_price BETWEEN 0 AND 50000
        ),


    CONSTRAINT vh_orders_total_range

        CHECK (
            total BETWEEN 1 AND 500000000
        ),


    CONSTRAINT vh_orders_total_consistency

        CHECK (
            total::bigint =

                subtotal::bigint +
                delivery_price::bigint
        ),


    CONSTRAINT vh_orders_lines_consistency

        CHECK (
            public.vh_valid_order_lines(
                lines,
                subtotal
            )
        ),


    CONSTRAINT vh_orders_shipping_consistency

        CHECK (
            public.vh_valid_shipping(
                shipping,
                delivery_price
            )
        ),


    /* --------------------------------------------------------
       STATUTS AUTORISÉS DES COMMANDES
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_status_allowed

        CHECK (
            status IN (
                'pending',
                'paid',
                'expired',
                'failed'
            )
        ),


    CONSTRAINT vh_orders_checkout_expiry_range

        CHECK (
            checkout_expires_at

            BETWEEN 1 AND 9007199254740991
        ),


    /* --------------------------------------------------------
       VALIDATION DES SESSIONS STRIPE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_stripe_session_format

        CHECK (
            stripe_id IS NULL

            OR (
                char_length(stripe_id) <= 255

                AND stripe_id COLLATE "C"
                    ~ '^cs_live_[A-Za-z0-9_]+$'
            )
        ),


    CONSTRAINT vh_orders_stripe_status_allowed

        CHECK (
            stripe_status IS NULL

            OR stripe_status IN (
                'open',
                'complete',
                'expired'
            )
        ),


    CONSTRAINT vh_orders_stripe_session_consistency

        CHECK (
            (stripe_id IS NULL)
            =
            (stripe_status IS NULL)
        ),


    CONSTRAINT vh_orders_stripe_url_format

        CHECK (
            stripe_url IS NULL

            OR (

                char_length(stripe_url) <= 2000

                AND stripe_url LIKE
                    'https://checkout.stripe.com/%'

                AND stripe_status
                    IS NOT DISTINCT FROM 'open'

                AND status = 'pending'

                AND payment_conflict IS NULL

            )
        ),


    CONSTRAINT vh_orders_stripe_expiry_range

        CHECK (
            stripe_expires_at IS NULL

            OR stripe_expires_at
                BETWEEN 1 AND 9007199254740991
        ),


    /* --------------------------------------------------------
       COHÉRENCE ENTRE PAIEMENT ET RÉSERVATION

       Les contraintes ne remplacent pas la vérification
       cryptographique des événements Stripe effectuée
       par le serveur.
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_payment_lifecycle

        CHECK (

            (
                status = 'pending'

                AND paid_at IS NULL

                AND reservation_released_at IS NULL
            )

            OR (

                status = 'paid'

                AND paid_at IS NOT NULL

                AND reservation_released_at IS NULL

                AND stripe_id IS NOT NULL

                AND stripe_status
                    IS NOT DISTINCT FROM 'complete'
            )

            OR (

                status = 'failed'

                AND paid_at IS NULL

                AND reservation_released_at IS NOT NULL

                AND stripe_id IS NOT NULL

                AND stripe_status
                    IS NOT DISTINCT FROM 'complete'
            )

            OR (

                status = 'expired'

                AND paid_at IS NULL

                AND reservation_released_at IS NOT NULL

                AND (

                    (
                        stripe_id IS NULL

                        AND payment_creation_started_at
                            IS NULL
                    )

                    OR (

                        stripe_id IS NOT NULL

                        AND stripe_status
                            IS NOT DISTINCT FROM 'expired'
                    )

                )
            )

        ),


    /* --------------------------------------------------------
       VERROUS PERSISTANTS DE CRÉATION STRIPE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_payment_claim_consistency

        CHECK (

            (
                payment_claim_token IS NULL

                AND payment_claim_until IS NULL
            )

            OR (

                payment_claim_token IS NOT NULL

                AND payment_claim_until IS NOT NULL

                AND payment_creation_started_at
                    IS NOT NULL

                AND stripe_id IS NULL

                AND status = 'pending'
            )

        ),


    CONSTRAINT vh_orders_payment_conflict_format

        CHECK (
            payment_conflict IS NULL

            OR (

                char_length(
                    btrim(payment_conflict)
                ) >= 1

                AND char_length(
                    payment_conflict
                ) <= 100

            )
        ),


    /* --------------------------------------------------------
       STATUTS LOGISTIQUES AUTORISÉS
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_shipment_status_allowed

        CHECK (
            shipment_status IN (

                'unshipped',

                'creating',

                'label_created',

                'unknown',

                'shipped',

                'delivered'

            )
        ),


    /* --------------------------------------------------------
       INTERDICTION D'EXPÉDIER UNE COMMANDE NON PAYÉE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_shipment_requires_payment

        CHECK (
            shipment_status = 'unshipped'

            OR status = 'paid'
        ),


    /* --------------------------------------------------------
       VALIDATION DES NUMÉROS DE SUIVI
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_tracking_format

        CHECK (
            tracking IS NULL

            OR (

                char_length(btrim(tracking)) >= 1

                AND char_length(tracking) <= 120

            )
        ),


    /* --------------------------------------------------------
       VALIDATION DES BORDEREAUX
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_label_format

        CHECK (
            label_url IS NULL

            OR (

                char_length(label_url) <= 2000

                AND label_url LIKE 'https://%'

                AND tracking IS NOT NULL

            )
        ),


    /* --------------------------------------------------------
       COHÉRENCE DES VERROUS LOGISTIQUES
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_shipment_claim_consistency

        CHECK (

            (
                shipment_status = 'creating'

                AND shipment_token IS NOT NULL

                AND shipment_claim_until IS NOT NULL
            )

            OR (

                shipment_status = 'unknown'

                AND shipment_token IS NOT NULL

                AND shipment_claim_until IS NULL
            )

            OR (

                shipment_status IN (
                    'unshipped',
                    'label_created',
                    'shipped',
                    'delivered'
                )

                AND shipment_token IS NULL

                AND shipment_claim_until IS NULL
            )

        ),


    /* --------------------------------------------------------
       COHÉRENCE ENTRE SUIVI ET STATUT LOGISTIQUE
    -------------------------------------------------------- */

    CONSTRAINT vh_orders_shipment_tracking_consistency

        CHECK (

            (
                shipment_status IN (
                    'unshipped',
                    'creating',
                    'unknown'
                )

                AND tracking IS NULL

                AND label_url IS NULL
            )

            OR (

                shipment_status IN (
                    'label_created',
                    'shipped',
                    'delivered'
                )

                AND tracking IS NOT NULL
            )

        ),


    CONSTRAINT vh_orders_shipped_at_consistency

        CHECK (

            (
                shipment_status IN (
                    'shipped',
                    'delivered'
                )

                AND shipped_at IS NOT NULL
            )

            OR (

                shipment_status NOT IN (
                    'shipped',
                    'delivered'
                )

                AND shipped_at IS NULL
            )

        )

);


/* ============================================================
   08 — PROTECTION DES STATUTS TERMINAUX

   Une commande payée ne peut jamais redevenir impayée
   par une mise à jour ordinaire.

   Une commande expirée ou échouée ne peut pas récupérer
   automatiquement des stocks déjà libérés.

   Toute exception nécessite une véritable procédure
   administrative de réconciliation.
============================================================ */

CREATE OR REPLACE FUNCTION
    public.vh_guard_order_lifecycle()

RETURNS trigger

LANGUAGE plpgsql

SET search_path TO pg_catalog

AS $function$

BEGIN

    IF OLD.status IN (
        'paid',
        'expired',
        'failed'
    )

    AND (

        NEW.status
            IS DISTINCT FROM OLD.status

        OR NEW.paid_at
            IS DISTINCT FROM OLD.paid_at

        OR NEW.reservation_released_at
            IS DISTINCT FROM OLD.reservation_released_at

    )

    THEN

        RAISE EXCEPTION

            'Vision House : transition terminale interdite.'

            USING ERRCODE = '23514';

    END IF;


    RETURN NEW;

END;

$function$;


CREATE OR REPLACE TRIGGER vh_orders_terminal_guard

    BEFORE UPDATE OF
        status,
        paid_at,
        reservation_released_at

    ON public.vh_orders

    FOR EACH ROW

    EXECUTE FUNCTION
        public.vh_guard_order_lifecycle();


/* ============================================================
   09 — TABLE DES ÉVÉNEMENTS STRIPE

   Chaque événement Stripe vérifié ne peut être enregistré
   qu'une seule fois.

   La déduplication et la modification des stocks sont
   réalisées dans la même transaction par lib/store.js.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_stripe_events (

    event_id text PRIMARY KEY,

    order_key uuid NOT NULL,

    created_at timestamptz NOT NULL DEFAULT now(),


    CONSTRAINT vh_stripe_events_id_format

        CHECK (

            char_length(event_id) <= 255

            AND event_id COLLATE "C"
                ~ '^evt_[A-Za-z0-9_]+$'

        ),


    CONSTRAINT vh_stripe_events_order_fk

        FOREIGN KEY (order_key)

        REFERENCES public.vh_orders(key)

        ON UPDATE RESTRICT

        ON DELETE RESTRICT

);


/* ============================================================
   10 — TABLE DE LIMITATION DES REQUÊTES

   Protection contre les tentatives répétées :

   - Connexions administrateurs.
   - Créations de commandes.
   - Consultations de commandes.
   - Recherches de points relais.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_rate_limits (

    bucket text PRIMARY KEY,

    hits integer NOT NULL DEFAULT 1,

    expires_at timestamptz NOT NULL,


    CONSTRAINT vh_rate_limits_bucket_format

        CHECK (
            bucket COLLATE "C"
                ~ '^[a-f0-9]{64}$'
        ),


    CONSTRAINT vh_rate_limits_hits_range

        CHECK (
            hits BETWEEN 1 AND 10001
        )

);


/* ============================================================
   11 — TABLE DES SESSIONS ADMINISTRATEURS

   Aucun mot de passe n'est enregistré dans cette table.

   Seules les empreintes des jetons de connexion
   et leur date d'expiration sont conservées.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_admin_sessions (

    hash text PRIMARY KEY,

    actor text NOT NULL,

    expires_at timestamptz NOT NULL,


    CONSTRAINT vh_admin_sessions_hash_format

        CHECK (
            hash COLLATE "C"
                ~ '^[a-f0-9]{64}$'
        ),


    CONSTRAINT vh_admin_sessions_actor_allowed

        CHECK (
            actor IN (
                'thibaut',
                'colin'
            )
        )

);


/* ============================================================
   12 — JOURNAL DES OPÉRATIONS

   Historique des opérations stratégiques :

   - Création des produits.
   - Modification des stocks.
   - Pilotage des lives.
   - Création des bordereaux.
   - Mise à jour des expéditions.
   - Conflits de paiement.

   Le rôle applicatif ne pourra ni modifier ni supprimer
   les événements de ce journal.
============================================================ */

CREATE TABLE IF NOT EXISTS public.vh_audit_log (

    id bigint GENERATED ALWAYS AS IDENTITY (

        SEQUENCE NAME public.vh_audit_log_id_seq

    ) PRIMARY KEY,

    actor text NOT NULL,

    action text NOT NULL,

    target text NOT NULL,

    created_at timestamptz NOT NULL DEFAULT now(),


    CONSTRAINT vh_audit_log_actor_allowed

        CHECK (
            actor IN (
                'thibaut',
                'colin',
                'stripe'
            )
        ),


    CONSTRAINT vh_audit_log_action_format

        CHECK (
            action COLLATE "C"
                ~ '^[a-z][a-z0-9_]{0,79}$'
        ),


    CONSTRAINT vh_audit_log_target_format

        CHECK (
            char_length(btrim(target)) >= 1

            AND char_length(target) <= 120
        )

);


/* ============================================================
   13 — OPTIMISATION DU CATALOGUE

   Les clés primaires et contraintes UNIQUE disposent déjà
   d'index PostgreSQL.

   Ne pas créer d'index redondants.
============================================================ */

CREATE INDEX IF NOT EXISTS vh_products_active_ref_idx

    ON public.vh_products (
        ref
    )

    WHERE active;


/* ============================================================
   14 — OPTIMISATION DES COMMANDES ET DE LA PAGINATION
============================================================ */

CREATE INDEX IF NOT EXISTS vh_orders_created_key_idx

    ON public.vh_orders (

        created_at DESC,

        key DESC

    );


CREATE INDEX IF NOT EXISTS vh_orders_status_created_key_idx

    ON public.vh_orders (

        status,

        created_at DESC,

        key DESC

    );


/* ============================================================
   15 — OPTIMISATION DES RÉSERVATIONS EXPIRÉES
============================================================ */

CREATE INDEX IF NOT EXISTS vh_orders_unstarted_expiry_idx

    ON public.vh_orders (

        checkout_expires_at

    )

    WHERE status = 'pending'

        AND stripe_id IS NULL

        AND payment_creation_started_at IS NULL;


/* ============================================================
   16 — OPTIMISATION DE LA RÉCONCILIATION STRIPE
============================================================ */

CREATE INDEX IF NOT EXISTS vh_orders_pending_sync_idx

    ON public.vh_orders (

        last_payment_sync_at ASC NULLS FIRST,

        created_at,

        key

    )

    WHERE status = 'pending'

        AND payment_conflict IS NULL

        AND (

            stripe_id IS NOT NULL

            OR payment_creation_started_at IS NOT NULL

        );


CREATE INDEX IF NOT EXISTS vh_stripe_events_order_key_idx

    ON public.vh_stripe_events (

        order_key

    );


/* ============================================================
   17 — OPTIMISATION LOGISTIQUE
============================================================ */

CREATE INDEX IF NOT EXISTS vh_orders_shipment_expiry_idx

    ON public.vh_orders (

        shipment_claim_until

    )

    WHERE shipment_status = 'creating';


/* ============================================================
   18 — OPTIMISATION DE LA MAINTENANCE
============================================================ */

CREATE INDEX IF NOT EXISTS vh_rate_limits_expiry_idx

    ON public.vh_rate_limits (

        expires_at

    );


CREATE INDEX IF NOT EXISTS vh_admin_sessions_expiry_idx

    ON public.vh_admin_sessions (

        expires_at

    );


CREATE INDEX IF NOT EXISTS vh_audit_log_created_idx

    ON public.vh_audit_log (

        created_at DESC

    );


/* ============================================================
   19 — INITIALISATION DE VISION HOUSE

   Le site est initialement hors live.

   ON CONFLICT DO NOTHING permet de réexécuter le script
   sans interrompre une session de live existante.
============================================================ */

INSERT INTO public.vh_live (

    id,

    active,

    title,

    featured

)

VALUES (

    1,

    false,

    '',

    NULL

)

ON CONFLICT (id)

DO NOTHING;


/* ============================================================
   20 — CRÉATION DU RÔLE APPLICATIF

   Le rôle vh_app :

   - Ne possède aucun mot de passe.
   - Ne peut pas se connecter directement.
   - Ne peut pas créer de base de données.
   - Ne peut pas créer d'utilisateurs.
   - Ne dispose d'aucun privilège de superutilisateur.

   Il devra être attribué à un rôle de connexion dédié
   à Vision House, créé séparément.
============================================================ */

DO $role$

BEGIN

    IF NOT EXISTS (

        SELECT 1

        FROM pg_roles

        WHERE rolname = 'vh_app'

    )

    THEN

        CREATE ROLE vh_app

            NOLOGIN

            NOSUPERUSER

            NOCREATEDB

            NOCREATEROLE

            NOREPLICATION

            NOBYPASSRLS;

    END IF;


    /*
      Ne pas réutiliser silencieusement un rôle existant
      qui disposerait de privilèges incompatibles.
    */

    IF EXISTS (

        SELECT 1

        FROM pg_roles

        WHERE rolname = 'vh_app'

            AND (

                rolcanlogin

                OR rolsuper

                OR rolcreatedb

                OR rolcreaterole

                OR rolreplication

                OR rolbypassrls

            )

    )

    OR EXISTS (

        SELECT 1

        FROM pg_auth_members m

        JOIN pg_roles r
            ON r.oid = m.member

        WHERE r.rolname = 'vh_app'

    )

    THEN

        RAISE EXCEPTION

            'Vision House : le rôle vh_app existant est incompatible.';

    END IF;

END;

$role$;


/* ============================================================
   21 — PROTECTION DU SCHÉMA PUBLIC

   La base doit être dédiée à Vision House.

   Aucun accès direct aux tables depuis le navigateur.
   Toute communication passe par api/gateway.js.
============================================================ */

REVOKE CREATE

    ON SCHEMA public

    FROM PUBLIC;


REVOKE CREATE

    ON SCHEMA public

    FROM vh_app;


GRANT USAGE

    ON SCHEMA public

    TO vh_app;


/* ============================================================
   22 — SUPPRESSION DES AUTORISATIONS PUBLIQUES
============================================================ */

REVOKE ALL PRIVILEGES

    ON TABLE

        public.vh_products,

        public.vh_live,

        public.vh_orders,

        public.vh_stripe_events,

        public.vh_rate_limits,

        public.vh_admin_sessions,

        public.vh_audit_log

    FROM PUBLIC, vh_app;


REVOKE ALL PRIVILEGES

    ON SEQUENCE

        public.vh_order_number_seq,

        public.vh_audit_log_id_seq

    FROM PUBLIC, vh_app;


REVOKE ALL PRIVILEGES

    ON FUNCTION

        public.vh_valid_order_lines(
            jsonb,
            integer
        ),

        public.vh_valid_shipping(
            jsonb,
            integer
        ),

        public.vh_guard_order_lifecycle()

    FROM PUBLIC, vh_app;


/* ============================================================
   23 — AUTORISATIONS DES FONCTIONS DE VALIDATION
============================================================ */

GRANT EXECUTE

    ON FUNCTION

        public.vh_valid_order_lines(
            jsonb,
            integer
        ),

        public.vh_valid_shipping(
            jsonb,
            integer
        ),

        public.vh_guard_order_lifecycle()

    TO vh_app;


/* ============================================================
   24 — AUTORISATIONS DU CATALOGUE

   Le rôle applicatif peut créer et modifier les produits.

   Il ne peut pas supprimer les références existantes.

   Les produits retirés de la vente doivent être désactivés.
============================================================ */

GRANT SELECT, INSERT

    ON public.vh_products

    TO vh_app;


GRANT UPDATE (

    name,

    variant,

    size,

    color,

    price,

    stock,

    reserved_stock,

    image,

    active,

    updated_at

)

ON public.vh_products

TO vh_app;


/* ============================================================
   25 — AUTORISATIONS DU LIVE
============================================================ */

GRANT SELECT, INSERT

    ON public.vh_live

    TO vh_app;


GRANT UPDATE (

    active,

    title,

    featured,

    updated_at

)

ON public.vh_live

TO vh_app;


/* ============================================================
   26 — AUTORISATIONS DES COMMANDES

   Le rôle applicatif peut créer une commande en attente
   et consulter les commandes existantes.

   Seules les colonnes utilisées par store.reserveOrder
   sont autorisées à l'insertion.
============================================================ */

GRANT SELECT

    ON public.vh_orders

    TO vh_app;


GRANT INSERT (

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

ON public.vh_orders

TO vh_app;


/* ============================================================
   27 — PROTECTION DES INFORMATIONS HISTORIQUES

   Le rôle applicatif ne peut pas modifier après insertion :

   - Le numéro de commande.
   - La clé de commande.
   - Les références et les quantités.
   - Les prix et montants.
   - Les coordonnées clientes.
   - Le mode de livraison initial.
   - Les conditions légales acceptées.
   - La date de création.

   La rotation des clés de chiffrement et les opérations
   de rétention des données nécessitent une procédure
   propriétaire distincte.
============================================================ */

GRANT UPDATE (

    status,

    updated_at,

    paid_at,

    reservation_released_at,

    stripe_id,

    stripe_status,

    stripe_url,

    stripe_expires_at,

    payment_creation_started_at,

    payment_claim_token,

    payment_claim_until,

    last_payment_sync_at,

    payment_conflict,

    shipment_status,

    shipment_token,

    shipment_claim_until,

    tracking,

    label_url,

    shipped_at

)

ON public.vh_orders

TO vh_app;


GRANT USAGE

    ON SEQUENCE public.vh_order_number_seq

    TO vh_app;


/* ============================================================
   28 — AUTORISATIONS DES ÉVÉNEMENTS STRIPE

   Lecture et insertion uniquement.

   Aucune modification ni suppression des événements
   déjà enregistrés.
============================================================ */

GRANT SELECT

    ON public.vh_stripe_events

    TO vh_app;


GRANT INSERT (

    event_id,

    order_key

)

ON public.vh_stripe_events

TO vh_app;


/* ============================================================
   29 — AUTORISATIONS DES LIMITATIONS DE REQUÊTES
============================================================ */

GRANT SELECT, INSERT, UPDATE, DELETE

    ON public.vh_rate_limits

    TO vh_app;


/* ============================================================
   30 — AUTORISATIONS DES SESSIONS ADMINISTRATEURS
============================================================ */

GRANT SELECT, INSERT, DELETE

    ON public.vh_admin_sessions

    TO vh_app;


/* ============================================================
   31 — AUTORISATIONS DU JOURNAL ADMINISTRATIF

   Le rôle applicatif peut ajouter de nouveaux événements.

   Il ne peut pas effacer l'historique.
============================================================ */

GRANT SELECT

    ON public.vh_audit_log

    TO vh_app;


GRANT INSERT (

    actor,

    action,

    target

)

ON public.vh_audit_log

TO vh_app;


GRANT USAGE

    ON SEQUENCE public.vh_audit_log_id_seq

    TO vh_app;


/* ============================================================
   32 — DOCUMENTATION INTERNE DE POSTGRESQL
============================================================ */

COMMENT ON TABLE public.vh_products IS

    'Catalogue Vision House : stock disponible et stock réservé.';


COMMENT ON COLUMN public.vh_products.price IS

    'Prix unitaire TTC, en centimes.';


COMMENT ON COLUMN public.vh_products.stock IS

    'Quantité disponible à la vente, hors stocks réservés.';


COMMENT ON COLUMN public.vh_products.reserved_stock IS

    'Quantité immobilisée par les commandes en attente de paiement.';


COMMENT ON TABLE public.vh_live IS

    'Session de live shopping unique, pilotée par le serveur.';


COMMENT ON TABLE public.vh_orders IS

    'Commandes historiques, états de paiement et suivi logistique.';


COMMENT ON COLUMN public.vh_orders.key IS

    'Clé UUID d idempotence et secret d accès public à la commande.';


COMMENT ON COLUMN public.vh_orders.customer_encrypted IS

    'Coordonnées JSON chiffrées en AES-256-GCM par lib/store.js.';


COMMENT ON COLUMN public.vh_orders.lines IS

    'Snapshot des références, quantités et prix TTC lors de la réservation.';


COMMENT ON COLUMN public.vh_orders.total IS

    'Montant TTC de la commande, en centimes, livraison comprise.';


COMMENT ON COLUMN
    public.vh_orders.payment_creation_started_at IS

    'Marque persistante d une tentative Stripe. Interdit une expiration aveugle.';


COMMENT ON COLUMN public.vh_orders.payment_conflict IS

    'Conflit nécessitant une réconciliation administrative avant expédition.';


COMMENT ON TABLE public.vh_stripe_events IS

    'Déduplication transactionnelle des événements Stripe vérifiés.';


COMMENT ON TABLE public.vh_rate_limits IS

    'Fenêtres persistantes de limitation des requêtes.';


COMMENT ON TABLE public.vh_admin_sessions IS

    'Empreintes des jetons administratifs et dates d expiration.';


COMMENT ON TABLE public.vh_audit_log IS

    'Journal append-only pour le rôle applicatif.';


/* ============================================================
   33 — VALIDATION DÉFINITIVE DE L'INITIALISATION

   Si une opération précédente échoue, PostgreSQL
   annule la transaction d'initialisation.
============================================================ */

COMMIT;


/* ============================================================

   VISION HOUSE
   LIVE MEDIA SHOPPING

   DATABASE SCHEMA

   END OF FILE

============================================================ */
