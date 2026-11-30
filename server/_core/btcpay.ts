/** Verify callbacks and reconcile invoices issued before checkout was paused. */
import crypto from "crypto";
import {
  UNCENSORED_PLAN,
  UNCENSORED_PLANS,
  getUncensoredPlanById,
  type UncensoredPlan,
} from "../../shared/uncensoredPlans";

export type { UncensoredPlan };
export { UNCENSORED_PLAN, UNCENSORED_PLANS, getUncensoredPlanById };

/**
 * Fail-closed server-side off-switch for BTCPay webhook settlement.
 * Defaults to `false` unless `CRYPTO_CHECKOUT_ENABLED` is explicitly `"true"`.
 */
export function isCryptoCheckoutEnabled(): boolean {
  return (process.env.CRYPTO_CHECKOUT_ENABLED ?? "").trim().toLowerCase() === "true";
}

/** Verify the BTCPay-Sig HMAC header against the raw request body. */
export function verifyBTCPayWebhook(body: string, signature: string): boolean {
  const secret = process.env.BTCPAY_WEBHOOK_SECRET;
  if (!secret) return false;

  const expectedSig = crypto
    .createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(body)
    .digest("hex");

  // BTCPay sends signature as "sha256=XXXX".
  const cleanSig = signature.startsWith("sha256=") ? signature.slice(7) : signature;
  // timingSafeEqual throws on length mismatch — a malformed header must be a
  // clean 401, not a 500.
  const expectedBuf = Buffer.from(expectedSig, "hex");
  const actualBuf = Buffer.from(cleanSig, "hex");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
