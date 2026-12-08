/**
 * Uncensored pricing ladder — single source of truth for server checkout,
 * client UI fallbacks, and SEO JSON-LD (AggregateOffer).
 *
 * Each pass is sold by card at its own price, in one checkout, as a credit
 * bundle: the buyer pays `priceUsd`, receives `creditPackTotalCredits`
 * credits, and the pass is unlocked for them from those credits
 * (`creditPrice`) the moment the payment settles. What is left over
 * (`creditPackTotalCredits - creditPrice`) stays in their balance for renders.
 *
 * Until 2026-12 the Week Pass and the 30-Day Pass were both sold through the
 * generic 2,500-credit pack, so a 7-day pass cost the same $19.99 as a 30-day
 * one and nobody bought either: all six card purchases on record were the
 * $4.99 Day Pass.
 */
export interface UncensoredPlan {
  id: string;
  label: string;
  /** The price of the pass. The card checkout charges exactly this. */
  priceUsd: number;
  /** Credits the pass costs. Also what a holder of spare credits pays to unlock it. */
  creditPrice: number;
  /** The one-time bundle the card checkout sells for this pass (see PASS_BUNDLES). */
  creditPackId: string;
  /** What the card checkout charges. Always equal to priceUsd. */
  creditPackPriceUsd: number;
  /** Credits the card checkout delivers: creditPrice for the pass, the rest to spend. */
  creditPackTotalCredits: number;
  /** Bonus credits the retired Bitcoin checkout added. Historical settlement only. */
  bonusCredits: number;
  durationDays: number;
  tagline: string;
  highlight?: boolean;
}

export const UNCENSORED_PLANS: UncensoredPlan[] = [
  {
    id: "uncensored-day",
    label: "Day Pass",
    priceUsd: 4.99,
    creditPrice: 400,
    creditPackId: "pass-day",
    creditPackPriceUsd: 4.99,
    creditPackTotalCredits: 500,
    bonusCredits: 60,
    durationDays: 1,
    tagline: "Dip in for 24 hours",
  },
  {
    id: "uncensored-week",
    label: "Week Pass",
    priceUsd: 12,
    creditPrice: 1200,
    creditPackId: "pass-week",
    creditPackPriceUsd: 12,
    creditPackTotalCredits: 1450,
    bonusCredits: 250,
    durationDays: 7,
    tagline: "A week, no commitment",
  },
  {
    id: "uncensored-30d",
    label: "30-Day Pass",
    priceUsd: 19,
    creditPrice: 2000,
    creditPackId: "pass-30d",
    creditPackPriceUsd: 19,
    creditPackTotalCredits: 2500,
    bonusCredits: 500,
    durationDays: 30,
    tagline: "Best value",
    highlight: true,
  },
];

/**
 * A pass as the card checkout sells it: a one-time credit bundle, the same
 * shape as a CREDIT_PACKS row (price in cents), plus the pass it unlocks.
 *
 * The checkout line item is named for its credits (`name`), the same
 * convention every credit pack already uses. What the line item says is the
 * owner's decision; it is set here and nowhere else.
 */
export interface PassBundle {
  id: string;
  /** Line-item name, e.g. "1,450 Credits". */
  name: string;
  credits: number;
  /** Cents. */
  price: number;
  planId: string;
}

export const PASS_BUNDLES: PassBundle[] = UNCENSORED_PLANS.map((plan) => ({
  id: plan.creditPackId,
  name: `${plan.creditPackTotalCredits.toLocaleString("en-US")} Credits`,
  credits: plan.creditPackTotalCredits,
  price: Math.round(plan.creditPackPriceUsd * 100),
  planId: plan.id,
}));

export function getPassBundleById(id: string | null | undefined): PassBundle | undefined {
  return PASS_BUNDLES.find((b) => b.id === id);
}

/** The pass a bundle unlocks. Undefined for anything that is not a pass bundle. */
export function getPlanForPassBundle(bundleId: string | null | undefined): UncensoredPlan | undefined {
  const bundle = getPassBundleById(bundleId);
  return bundle ? UNCENSORED_PLANS.find((p) => p.id === bundle.planId) : undefined;
}

/** Credits left in the buyer's balance after a card purchase unlocks the pass. */
export function passSpareCredits(plan: UncensoredPlan): number {
  return plan.creditPackTotalCredits - plan.creditPrice;
}

/** "$4.99", "$12", "$19": the pass price as every surface prints it. */
export function formatPassPrice(plan: UncensoredPlan): string {
  return `$${Number.isInteger(plan.priceUsd) ? plan.priceUsd : plan.priceUsd.toFixed(2)}`;
}

/**
 * Free uncensored previews per account, lifetime — the taste before the pass.
 *
 * Shared because the marketing pages advertise this number and the router
 * enforces it; two copies would drift, and the one users see is the one that
 * would be wrong.
 */
export const FREE_UNCENSORED_PREVIEWS = 3;

/** The cheapest way in — what the landing pages should lead with. */
export const UNCENSORED_ENTRY_PLAN: UncensoredPlan = UNCENSORED_PLANS.reduce(
  (cheapest, p) => (p.creditPackPriceUsd < cheapest.creditPackPriceUsd ? p : cheapest),
  UNCENSORED_PLANS[0],
);

/** Default / back-compat plan = the 30-day anchor. */
export const UNCENSORED_PLAN: UncensoredPlan =
  UNCENSORED_PLANS.find((p) => p.id === "uncensored-30d")!;

export function getUncensoredPlanById(id: string | null | undefined): UncensoredPlan {
  return UNCENSORED_PLANS.find((p) => p.id === id) ?? UNCENSORED_PLAN;
}
