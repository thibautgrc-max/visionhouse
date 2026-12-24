// Configuration publique du tunnel de demandes. Cet identifiant Formspree
// est conçu pour être visible dans le navigateur ; aucune clé privée ici.
// Le formulaire mrpkopwl a été communiqué par le fondateur.
export const ORDER_CONFIG = Object.freeze({
  endpoint: "https://formspree.io/f/mrpkopwl",
  shipping: Object.freeze({
    mondial: Object.freeze({
      name: "Mondial Relay",
      detail: "En Point Relais® ou Locker",
      fixedPriceCents: null,
      fromCents: 415,
      estimateNote: "Tarif public TTC dès 4,15 € jusqu’à 500 g, selon poids et disponibilité.",
      ratesUrl: "https://www.mondialrelay.fr/envoi-de-colis/tarifs-expeditions/",
      logo: "./assets/mondial.svg"
    }),
    chrono: Object.freeze({
      name: "Chronopost",
      detail: "À votre domicile",
      fixedPriceCents: null,
      fromCents: null,
      estimateNote: "Tarif à confirmer selon le poids, la destination et le service.",
      ratesUrl: "https://www.chronopost.fr/fr/tarif-envoi-colis",
      logo: "./assets/chrono.svg"
    })
  }),
  relayFinder: "https://www.mondialrelay.fr/trouver-le-point-relais-le-plus-proche-de-chez-moi/",
  // Renseigner une URL HTTPS réelle si la politique de confidentialité est publiée.
  privacyUrl: ""
});
