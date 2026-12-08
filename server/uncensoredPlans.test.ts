import { describe, it, expect } from "vitest";
import { UNCENSORED_PLANS, UNCENSORED_PLAN, getUncensoredPlanById } from "./_core/btcpay";
import {
  UNCENSORED_PLANS as SharedPlans,
  UNCENSORED_PLAN as SharedPlan,
  PASS_BUNDLES,
  formatPassPrice,
  getPlanForPassBundle,
  passSpareCredits,
} from "../shared/uncensoredPlans";
import { CREDIT_PACKS, ONE_TIME_PURCHASES, resolveOneTimePurchase } from "../shared/creditCosts";

describe("each pass is sold at its own price", () => {
  it("the card checkout charges the price of the pass: Day $4.99, Week $12, 30-Day $19", () => {
    for (const plan of SharedPlans) expect(plan.creditPackPriceUsd).toBe(plan.priceUsd);
    expect(SharedPlans.map(formatPassPrice)).toEqual(["$4.99", "$12", "$19"]);
    expect(PASS_BUNDLES.map((b) => b.price)).toEqual([499, 1200, 1900]);
  });

  it("a longer pass never costs the same or less than a shorter one", () => {
    const byLength = [...SharedPlans].sort((a, b) => a.durationDays - b.durationDays);
    for (let i = 1; i < byLength.length; i++) {
      expect(byLength[i].priceUsd).toBeGreaterThan(byLength[i - 1].priceUsd);
      // ...and is cheaper per day, or nobody would buy it.
      expect(byLength[i].priceUsd / byLength[i].durationDays).toBeLessThan(
        byLength[i - 1].priceUsd / byLength[i - 1].durationDays,
      );
    }
  });

  it("every bundle covers its pass and leaves at least the credits the plan promises", () => {
    for (const plan of SharedPlans) {
      expect(plan.creditPackTotalCredits).toBeGreaterThanOrEqual(plan.creditPrice);
      expect(passSpareCredits(plan)).toBeGreaterThanOrEqual(plan.bonusCredits);
    }
    expect(SharedPlans.map(passSpareCredits)).toEqual([100, 250, 500]);
  });

  it("there is exactly one bundle per pass, and it resolves back to that pass", () => {
    expect(PASS_BUNDLES).toHaveLength(SharedPlans.length);
    for (const plan of SharedPlans) {
      const bundle = PASS_BUNDLES.find((b) => b.id === plan.creditPackId)!;
      expect(bundle).toMatchObject({ credits: plan.creditPackTotalCredits, planId: plan.id });
      expect(getPlanForPassBundle(bundle.id)).toBe(plan);
      expect(resolveOneTimePurchase(bundle.id)).toMatchObject({
        credits: plan.creditPackTotalCredits,
        price: Math.round(plan.priceUsd * 100),
        passPlanId: plan.id,
      });
    }
    expect(getPlanForPassBundle("pack-500")).toBeUndefined();
    expect(getPlanForPassBundle(null)).toBeUndefined();
  });

  it("no purchasable id means two things: packs and bundles never share an id", () => {
    const ids = ONE_TIME_PURCHASES.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(CREDIT_PACKS.length + PASS_BUNDLES.length);
    for (const pack of CREDIT_PACKS) expect(resolveOneTimePurchase(pack.id)).toMatchObject({ passPlanId: null, price: pack.price, credits: pack.credits });
    expect(resolveOneTimePurchase("starter")).toBeUndefined();
  });

  it("a credit pack is never a cheaper way to the same pass than the pass itself", () => {
    // Someone can still buy a generic pack and unlock with credits. It must not undercut the bundle.
    for (const plan of SharedPlans) {
      const cheapestCoveringPack = CREDIT_PACKS.filter((p) => p.credits >= plan.creditPrice).sort((a, b) => a.price - b.price)[0];
      expect(cheapestCoveringPack.price).toBeGreaterThanOrEqual(Math.round(plan.priceUsd * 100));
    }
  });
});

describe("uncensored pricing ladder", () => {
  it("server re-export matches shared source of truth", () => {
    expect(UNCENSORED_PLANS).toEqual(SharedPlans);
    expect(UNCENSORED_PLAN).toEqual(SharedPlan);
  });

  it("exposes the 3 expected SKUs + prices in order", () => {
    expect(UNCENSORED_PLANS.map((p) => p.id)).toEqual([
      "uncensored-day",
      "uncensored-week",
      "uncensored-30d",
    ]);
    expect(UNCENSORED_PLANS.map((p) => p.priceUsd)).toEqual([4.99, 12, 19]);
  });

  it("default/back-compat plan is the 30-day anchor", () => {
    expect(UNCENSORED_PLAN.id).toBe("uncensored-30d");
    expect(UNCENSORED_PLAN.durationDays).toBe(30);
    expect(UNCENSORED_PLAN.bonusCredits).toBe(500);
  });

  it("getUncensoredPlanById resolves real ids and falls back to the anchor", () => {
    expect(getUncensoredPlanById("uncensored-day").priceUsd).toBe(4.99);
    expect(getUncensoredPlanById("uncensored-day").durationDays).toBe(1);
    expect(getUncensoredPlanById("uncensored-week").durationDays).toBe(7);
    expect(getUncensoredPlanById("bogus-plan").id).toBe("uncensored-30d");
    expect(getUncensoredPlanById(null).id).toBe("uncensored-30d");
    expect(getUncensoredPlanById(undefined).id).toBe("uncensored-30d");
  });

  it("every plan has a positive price, duration, and non-negative credits", () => {
    for (const p of UNCENSORED_PLANS) {
      expect(p.priceUsd).toBeGreaterThan(0);
      expect(p.durationDays).toBeGreaterThan(0);
      expect(p.bonusCredits).toBeGreaterThanOrEqual(0);
    }
  });
});
