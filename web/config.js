/*
 * Site configuration. Edit this file when deploying — no code changes needed.
 */
window.APP_CONFIG = {
  // Shown in the header, legal pages link to it.
  productName: "Taxtli",
  domain: "taxtli.ch",

  // ---- Paywall ------------------------------------------------------------
  // CHF 10.00 per statement, TWINT or credit card via Stripe.
  //
  // apiUrl: address of the payment endpoint (payment/worker.js). As soon as it
  // is set the paywall is HARD. Do not edit it here: set the GitHub repository
  // variable PAYMENT_API_URL and the deploy fills it in, together with the
  // Content-Security-Policy (scripts/configure_site.py).
  // Setup guide: docs/ZAHLUNG-UND-DOMAIN.md
  //
  // While apiUrl is empty, soft: true shows the dialog but lets users continue
  // for free. The price charged is defined in the worker (PRICE_RAPPEN);
  // priceChf is only what the page displays. Keep both equal.
  paywall: {
    apiUrl: "",
    soft: true,
    priceChf: "10.00",
    validDays: 30,
  },
};
