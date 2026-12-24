# Vision House — Live Media Shopping

## Tunnel commercial actuellement affiché : demandes Formspree

L’accueil utilise désormais `live-order.js` + `live-order-model.js` + `live-order-config.js`, indépendamment de PostgreSQL, du catalogue, de Stripe et du gateway. Le client saisit la référence et le prix TTC annoncés, éventuellement la variante, et la quantité. Il peut constituer son panier, renseigner ses coordonnées et demander Mondial Relay ou Chronopost. Une demande acceptée par Formspree est affichée comme transmise, jamais payée. Les prix saisis par le client et la disponibilité doivent impérativement être vérifiés par Vision House avant de réclamer le paiement ; les demandes Formspree ne sont pas des commandes payées du centre de contrôle.

L’endpoint public `https://formspree.io/f/mrpkopwl` est celui fourni par le fondateur. Vérifier l’adresse de réception, le domaine autorisé (production et preview si nécessaire), le quota et la boîte de spam dans Formspree. Chaque demande comprend une référence unique, les lignes détaillées, les montants en centimes dans le JSON d’articles, les coordonnées, le mode de livraison et la préférence de relais. Aucune donnée bancaire n’est demandée ; les coordonnées ne sont pas enregistrées dans le stockage local. Les tentatives incertaines gardent la même référence de demande, mais Formspree ne garantit pas la déduplication : vérifier cette référence avant de traiter deux demandes. Aucun renvoi automatique. Le mode historique Stripe (`app.js` et les modules serveur) reste dans le dépôt mais n’est pas chargé par l’accueil ni publié dans `dist`.

### Livraison

Le tarif officiel public Mondial Relay au 15 juin 2026 débute à 4,15 € TTC jusqu’à 500 g. Voir https://www.mondialrelay.fr/envoi-de-colis/tarifs-expeditions/. Chronopost varie selon le colis, la destination et le service : https://www.chronopost.fr/fr/tarif-envoi-colis. Sans poids et contrat réels, le tunnel indique le prix de départ disponible et les frais à confirmer. Le client peut demander le relais disponible le plus proche ou transmettre son choix précis trouvé sur le site officiel. Aucun relais fictif n’est proposé. Pour un forfait TTC réellement décidé par Vision House, renseigner `fixedPriceCents` dans `live-order-config.js` ; ne pas assimiler un prix indicatif à un tarif contractuel. Publier également les CGV et la politique de confidentialité réelles, puis renseigner l’URL de confidentialité dans ce fichier.

### Validation

`npm test` (calcul panier, contenu Formspree, validation des coordonnées, tests PostgreSQL et Stripe historiques) ; `npx playwright install chromium` puis `npm run test:mobile` (cinq formats d’écran, API backend bloquée, requêtes Formspree interceptées). Les tests locaux ne transmettent aucune commande ni donnée réelle. Le formulaire peut être limité par le débit et les quotas du fournisseur. En cas d’erreur 429, le client attend au moins une minute. La réception effective doit être vérifiée dans le tableau de bord Formspree. Aucun taux de conversion n’est garanti.

---
## Infrastructure de paiement Stripe et administration préparées pour une future activation

Les instructions ci-dessous concernent cette architecture distincte, non utilisée pour la transmission actuelle des demandes Formspree. Le paiement commercial automatique nécessite toujours les validations mentionnées.

## Installation et validation

Node.js 24. `npm ci`, `npm test`, `npm run build`. Vercel : projet sans framework, racine du dépôt, répertoire généré `dist`. Seuls les fichiers frontend explicitement autorisés sont publiés. Le logo officiel fourni par Vision House est disponible dans `assets/logo.png` et inclus dans le build public. L'espace de gestion est accessible à `/admin.html`.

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

## Tunnel Stripe antérieur

Le commit `f7d3a63c5cefbdc51962b48f0cc8eb520c51aa18` contient le tunnel vérifié par le catalogue serveur. Il peut servir de référence pour une future réactivation après configuration réelle de Stripe et Neon ; ne pas activer un paiement à partir de prix déclarés librement par un client.
