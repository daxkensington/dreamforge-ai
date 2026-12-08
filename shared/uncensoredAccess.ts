/**
 * Who may use the Uncensored Studio right now, and why.
 *
 * Two things grant it:
 *   - a pass (users.uncensoredUntil): one-time, bought with credits or by card;
 *   - a paid monthly plan, for as long as that plan is active.
 *
 * The second is the recurring option the product did not have. Every sale to
 * date is a one-time pass: six card payments of $4.99, and one buyer who came
 * back ten days later and paid $4.99 again. There was nothing to subscribe to.
 *
 * No new plan and no new Stripe product: the existing tiers simply include the
 * Studio. Access costs nothing to serve on its own, since every render inside
 * the Studio is paid for in credits, and a plan's monthly credits are the same
 * credits the rest of the site already lets a subscriber spend.
 */
import { SUBSCRIPTION_PLANS } from "./creditCosts";
import { resolveTierName, type TierName } from "./tiers";

/**
 * Plans that include the Uncensored Studio while they are active.
 * This list is the whole decision: remove "creator" to start it at Pro.
 */
export const UNCENSORED_SUBSCRIPTION_TIERS: readonly TierName[] = ["creator", "pro", "studio", "business", "agency"];

/** The plan /uncensored offers as "monthly": the cheapest one that includes the Studio. */
export const UNCENSORED_MONTHLY_PLAN = SUBSCRIPTION_PLANS.filter((p) =>
  (UNCENSORED_SUBSCRIPTION_TIERS as readonly string[]).includes(p.name),
).reduce((cheapest, p) => (p.price < cheapest.price ? p : cheapest));

export interface UncensoredMonthlyOffer {
  planName: string;
  displayName: string;
  /** Dollars per month, e.g. 9. */
  priceUsd: number;
  monthlyCredits: number;
}

export function getUncensoredMonthlyOffer(): UncensoredMonthlyOffer {
  return {
    planName: UNCENSORED_MONTHLY_PLAN.name,
    displayName: UNCENSORED_MONTHLY_PLAN.displayName,
    priceUsd: UNCENSORED_MONTHLY_PLAN.price / 100,
    monthlyCredits: UNCENSORED_MONTHLY_PLAN.monthlyCredits,
  };
}

export function subscriptionIncludesUncensored(tier: string | null | undefined): boolean {
  if (!tier) return false;
  return (UNCENSORED_SUBSCRIPTION_TIERS as readonly string[]).includes(resolveTierName(tier));
}

/** A currently valid paid plan, as shared/subscriptionEntitlement resolves it. */
export interface SubscriptionForAccess {
  tier: string;
  /** Exclusive end of the paid period, in milliseconds. */
  expiresAt: number | null;
  cancelAtPeriodEnd?: boolean;
}

export interface UncensoredAccess {
  /** May use the Studio now. Always false until the account has confirmed 18+ for plan access. */
  active: boolean;
  /** When the access in force ends (a plan renews past it unless cancelled). The stored pass expiry when nothing is active. */
  until: Date | null;
  ageConfirmed: boolean;
  /** What grants the access in force; with both, the one that lasts longer. */
  source: "pass" | "subscription" | null;
  passUntil: Date | null;
  /**
   * A paid plan that includes the Studio, whether or not the account has
   * confirmed 18+ yet. Present-but-not-active means: ask them to confirm.
   */
  subscription: { tier: TierName; until: Date; cancelAtPeriodEnd: boolean } | null;
}

export function resolveUncensoredAccess(
  input: { passUntil: Date | null; ageConfirmed: boolean; subscription: SubscriptionForAccess | null },
  now: number = Date.now(),
): UncensoredAccess {
  const passUntil = input.passUntil && Number.isFinite(input.passUntil.getTime()) ? input.passUntil : null;
  const passActive = !!passUntil && passUntil.getTime() > now;

  const sub = input.subscription;
  const subscription =
    sub && subscriptionIncludesUncensored(sub.tier) && typeof sub.expiresAt === "number" && Number.isFinite(sub.expiresAt) && sub.expiresAt > now
      ? { tier: resolveTierName(sub.tier), until: new Date(sub.expiresAt), cancelAtPeriodEnd: !!sub.cancelAtPeriodEnd }
      : null;
  // A plan can be bought on /pricing by someone who has never seen the 18+
  // question. It grants nothing here until they have answered it.
  const subscriptionActive = !!subscription && input.ageConfirmed;

  let source: UncensoredAccess["source"] = null;
  let until: Date | null = passUntil;
  if (passActive && subscriptionActive) {
    source = subscription!.until.getTime() >= passUntil!.getTime() ? "subscription" : "pass";
    until = source === "subscription" ? subscription!.until : passUntil;
  } else if (subscriptionActive) {
    source = "subscription";
    until = subscription!.until;
  } else if (passActive) {
    source = "pass";
  }

  return {
    active: passActive || subscriptionActive,
    until,
    ageConfirmed: input.ageConfirmed,
    source,
    passUntil,
    subscription,
  };
}
