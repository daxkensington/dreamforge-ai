import { describe, expect, it } from "vitest";
import { SUBSCRIPTION_PLANS } from "./creditCosts";
import {
  UNCENSORED_MONTHLY_PLAN,
  UNCENSORED_SUBSCRIPTION_TIERS,
  getUncensoredMonthlyOffer,
  resolveUncensoredAccess,
  subscriptionIncludesUncensored,
} from "./uncensoredAccess";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY = 86_400_000;
const at = (offsetDays: number) => new Date(NOW + offsetDays * DAY);
const plan = (tier: string, endsInDays: number, cancelAtPeriodEnd = false) => ({
  tier,
  expiresAt: NOW + endsInDays * DAY,
  cancelAtPeriodEnd,
});

describe("which plans include the Uncensored Studio", () => {
  it("every paid plan does, the free plan does not", () => {
    for (const p of SUBSCRIPTION_PLANS) {
      expect(subscriptionIncludesUncensored(p.name), p.name).toBe(p.price > 0);
    }
    expect(subscriptionIncludesUncensored("free")).toBe(false);
    expect(subscriptionIncludesUncensored(null)).toBe(false);
    expect(subscriptionIncludesUncensored("")).toBe(false);
    expect(subscriptionIncludesUncensored("made-up-plan")).toBe(false);
    expect(UNCENSORED_SUBSCRIPTION_TIERS).not.toContain("free");
  });

  it("the monthly offer is the cheapest plan that includes it, at that plan's real price", () => {
    const creator = SUBSCRIPTION_PLANS.find((p) => p.name === "creator")!;
    expect(UNCENSORED_MONTHLY_PLAN.name).toBe("creator");
    expect(getUncensoredMonthlyOffer()).toEqual({
      planName: "creator",
      displayName: creator.displayName,
      priceUsd: creator.price / 100,
      monthlyCredits: creator.monthlyCredits,
    });
    expect(getUncensoredMonthlyOffer().priceUsd).toBe(9);
    for (const p of SUBSCRIPTION_PLANS) {
      if (subscriptionIncludesUncensored(p.name)) expect(p.price).toBeGreaterThanOrEqual(UNCENSORED_MONTHLY_PLAN.price);
    }
  });
});

describe("resolveUncensoredAccess", () => {
  it("nothing held: no access", () => {
    expect(resolveUncensoredAccess({ passUntil: null, ageConfirmed: true, subscription: null }, NOW)).toEqual({
      active: false, until: null, ageConfirmed: true, source: null, passUntil: null, subscription: null,
    });
  });

  it("a pass alone works exactly as before, and an expired pass grants nothing", () => {
    const live = resolveUncensoredAccess({ passUntil: at(3), ageConfirmed: true, subscription: null }, NOW);
    expect(live).toMatchObject({ active: true, source: "pass", until: at(3), passUntil: at(3) });
    const expired = resolveUncensoredAccess({ passUntil: at(-1), ageConfirmed: true, subscription: null }, NOW);
    // The stored expiry is still reported, as it always was; it just is not access.
    expect(expired).toMatchObject({ active: false, source: null, until: at(-1) });
  });

  it("a paid plan grants access until the end of its paid period", () => {
    const access = resolveUncensoredAccess({ passUntil: null, ageConfirmed: true, subscription: plan("creator", 20) }, NOW);
    expect(access).toMatchObject({ active: true, source: "subscription", until: at(20) });
    expect(access.subscription).toEqual({ tier: "creator", until: at(20), cancelAtPeriodEnd: false });
  });

  it("a plan grants nothing until the account has confirmed 18+, but is reported so the page can ask", () => {
    const access = resolveUncensoredAccess({ passUntil: null, ageConfirmed: false, subscription: plan("pro", 20) }, NOW);
    expect(access.active).toBe(false);
    expect(access.source).toBeNull();
    expect(access.until).toBeNull();
    expect(access.subscription).toEqual({ tier: "pro", until: at(20), cancelAtPeriodEnd: false });
  });

  it("a plan whose period has ended, or with no period, grants nothing", () => {
    for (const subscription of [plan("creator", 0), plan("creator", -5), { tier: "creator", expiresAt: null }, { tier: "creator", expiresAt: Number.NaN }]) {
      const access = resolveUncensoredAccess({ passUntil: null, ageConfirmed: true, subscription }, NOW);
      expect(access.active, JSON.stringify(subscription)).toBe(false);
      expect(access.subscription).toBeNull();
    }
  });

  it("the free plan and unknown plan names grant nothing", () => {
    for (const tier of ["free", "", "made-up-plan"]) {
      const access = resolveUncensoredAccess({ passUntil: null, ageConfirmed: true, subscription: plan(tier, 20) }, NOW);
      expect(access.active, tier).toBe(false);
      expect(access.subscription).toBeNull();
    }
  });

  it("with a pass and a plan, access lasts as long as the longer of the two", () => {
    const planLonger = resolveUncensoredAccess({ passUntil: at(2), ageConfirmed: true, subscription: plan("creator", 20) }, NOW);
    expect(planLonger).toMatchObject({ active: true, source: "subscription", until: at(20), passUntil: at(2) });
    const passLonger = resolveUncensoredAccess({ passUntil: at(25), ageConfirmed: true, subscription: plan("creator", 20) }, NOW);
    expect(passLonger).toMatchObject({ active: true, source: "pass", until: at(25) });
  });

  it("a cancelled plan still covers the period already paid for, and says it is ending", () => {
    const access = resolveUncensoredAccess({ passUntil: null, ageConfirmed: true, subscription: plan("creator", 6, true) }, NOW);
    expect(access.active).toBe(true);
    expect(access.subscription?.cancelAtPeriodEnd).toBe(true);
  });

  it("a pass held by an account that never confirmed its age is unchanged: active, with the age still required by every procedure", () => {
    // Procedures check ageConfirmed themselves; this only reports the two facts.
    const access = resolveUncensoredAccess({ passUntil: at(3), ageConfirmed: false, subscription: null }, NOW);
    expect(access).toMatchObject({ active: true, ageConfirmed: false, source: "pass" });
  });
});
