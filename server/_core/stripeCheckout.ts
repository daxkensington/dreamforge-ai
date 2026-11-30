import type Stripe from "stripe";

export function createNonCryptoCheckoutSession(stripe: Stripe, params: Stripe.Checkout.SessionCreateParams) {
  // The per-session exclusion was introduced in Clover. Other Stripe calls keep their current API version.
  return stripe.checkout.sessions.create(
    { ...params, excluded_payment_method_types: ["crypto"] },
    { apiVersion: "2025-09-30.clover" },
  );
}
