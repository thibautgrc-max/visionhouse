# Vision House — Live Media Shopping

## Installation et validation

Node.js 24. `npm ci`, `npm test`, `npm run build`. Vercel : projet sans framework, racine du dépôt, répertoire généré `dist`. Seuls les fichiers frontend explicitement autorisés sont publiés. Le logo `assets/logo.png` référencé précédemment est absent du dépôt : le mot-symbole typographique est un remplacement provisoire, pas un nouveau logo. L'espace de gestion est accessible à `/admin.html`.

## Déploiement progressif (aucune migration automatique)

1. Créer une base Neon **isolée** pour la recette, distincte de la production. Sur base vierge, exécuter `database/schema.sql` avec le propriétaire de la base, puis `database/migrations/001_notifications.sql`. Sur base existante compatible, sauvegarder et examiner le schéma puis appliquer uniquement la migration. Ne pas supprimer de table.
2. Créer un rôle de connexion dédié non privilégié membre de `vh_app`, comme décrit dans le schéma. Ne pas utiliser le propriétaire dans l'application. Vérifier les permissions, le schéma et la connexion TLS sur Neon.
3. Configurer les variables de `.env.example` dans Vercel (jamais dans Git). Ne pas changer une clé de chiffrement existante sans migration contrôlée ; conserver la sauvegarde de la clé. Avec Node, générer localement 32 octets aléatoires encodés en base64url pour CUSTOMER_DATA_KEY, et un secret aléatoire distinct pour APP_SECRET et CRON_SECRET. Les hashes administrateurs suivent le format scrypt indiqué dans gateway.js. Utiliser des mots de passe distincts et robustes.
4. Les previews sont bloquées par défaut côté API ; activer ALLOW_NONPRODUCTION_DATABASE uniquement sur une base de recette dédiée. Les paiements réels sont interdits en preview. Le code Stripe actuel ne permet pas de lancer un checkout en mode test : les tests Stripe sandbox bout en bout restent à implémenter avant ouverture commerciale. Garder CHECKOUT_ENABLED=0 jusqu'à validation.
5. Configurer Stripe : URL webhook `https://<domaine>/api/gateway?action=webhook`, événements checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, checkout.session.expired. Vérifier les signatures, les métadonnées, les montants, la devise et le compte Stripe réel en recette adaptée. Les stocks sont réservés avant création de session ; ne jamais libérer une session incertaine sans réconciliation.
6. Mondial Relay : configurer l'enseigne, la clé privée, le tarif en centimes et le code d'action réellement autorisé dans le contrat. La recherche SOAP WSI4_PointRelais_Recherche est préparée mais doit être essayée avec les identifiants réels. Chronopost : vérifier le code produit, le tarif et la livraison à domicile ; le code ne choisit pas de relais Chronopost. Les deux modes peuvent être proposés à tarif fixe après validation contractuelle. Les poids, volumes, tarifs variables et limites du colis restent à renseigner avant ouverture. Aucun bordereau automatique n'est déclaré disponible ; saisie manuelle d'un numéro réellement obtenu auprès du transporteur seulement.
7. Resend : domaine expéditeur vérifié et adresse expéditeur valide, clé API et adresses administrateurs. Les événements de paiement/livraison sont enregistrés durablement par trigger transactionnel ; les notifications sont dédupliquées et chiffrées en base. Les erreurs incertaines nécessitent un contrôle auprès du fournisseur. Aucune réémission automatique après un résultat ambigu, aucune notification de livraison sans preuve transporteur. Les vendeurs peuvent confirmer manuellement la remise au transporteur après constat.
8. Configurer un planificateur authentifié (en-tête Authorization: Bearer CRON_SECRET) en production pour GET `/api/gateway?action=cron` (réconciliation/expiration) et GET `/api/gateway?action=notifications` (file d'attente et envoi). Fréquence recommandée 1–5 min selon volume et plan. Aucun planning n'est ajouté automatiquement car les capacités/facturation Vercel ne sont pas connues. Une exécution quotidienne ne suffit pas pour un live. Les notifications ne partiront pas tant que le worker n'est pas planifié et configuré.
9. Vérifier en recette le rendu mobile, les deux comptes administrateurs, les limites de colis, le webhook, la migration sur une copie de la base, la concurrence réelle à plusieurs connexions, la récupération après interruption, les droits et la conservation des données. Confirmer les CGV, les politiques de retour et de confidentialité avec les fondateurs. Déployer en production seulement après validation.

## Tests locaux

Les tests utilisent PostgreSQL embarqué PGlite sur une base jetable, avec un adaptateur local du pool pg. Ils exécutent les SQL réels du store et des migrations sous vh_app, vérifient la réservation, le prix serveur, la protection des paiements/expéditions, l'idempotence et la création d'outbox. Les références et identifiants des tests sont des fixtures internes, aucun paiement, bordereau ou email externe n'est effectué. Cela ne remplace pas un test Neon multi-connexion ni les tests d'intégration réels de Stripe, Vercel, transporteurs ou Resend.

## Documentation officielle

- https://vercel.com/docs/functions/runtimes/node-js
- https://vercel.com/docs/cron-jobs
- https://docs.stripe.com/checkout/fulfillment
- https://docs.stripe.com/webhooks/signature
- https://www.mondialrelay.fr/WebService/WebService.asmx?op=WSI4_PointRelais_Recherche
- https://resend.com/docs
