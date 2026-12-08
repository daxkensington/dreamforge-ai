import { readFileSync } from "node:fs";
import { UNCENSORED_MONTHLY_PLAN, UNCENSORED_SUBSCRIPTION_TIERS } from "./uncensoredAccess";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CREDIT_PACKS, SUBSCRIPTION_PLANS } from "./creditCosts";
import { FREE_UNCENSORED_PREVIEWS, UNCENSORED_PLANS } from "./uncensoredPlans";

/**
 * /llms.txt and /llms-full.txt are what ChatGPT and the other answer engines
 * read before they describe us. In Oct 2026 ChatGPT was the #3 referrer and its
 * visitors signed up at ~15x the site average — and both files quoted pass
 * bonuses, credit packs and subscription plans that matched nothing in the code.
 * This pins every number in them to the tables the app actually bills from.
 */
const read = (name: string) => readFileSync(path.resolve(__dirname, "..", "public", name), "utf8");
const files = { "llms.txt": read("llms.txt"), "llms-full.txt": read("llms-full.txt") };
const usd = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, "");

describe.each(Object.entries(files))("%s matches the billing tables", (_name, text) => {
  it("states the real number of free uncensored previews", () => {
    expect(text).toMatch(new RegExp(`${FREE_UNCENSORED_PREVIEWS} free[^.\\n]{0,40}previews`, "i"));
    for (const n of [1, 2, 4, 5]) expect(text).not.toMatch(new RegExp(`\\b${n} free (uncensored |watermarked )?previews`, "i"));
  });

  it("shows the credit unlock costs and packs without advertising crypto", () => {
    for (const plan of UNCENSORED_PLANS) {
      expect(text).toContain(plan.label);
      expect(text).toContain(`${plan.creditPrice.toLocaleString("en-US")} Credits`);
      expect(text).toContain("$" + plan.creditPackPriceUsd.toFixed(2));
    }
    expect(text).not.toMatch(/\b(?:bitcoin|btcpay|btc|crypto\w*|lightning (?:network|invoice|payment)|mempool)\b/i);
  });

  it("quotes only credit packs that exist, at their real prices", () => {
    for (const pack of CREDIT_PACKS) {
      expect(text).toContain(`${pack.credits.toLocaleString("en-US")} Credits`);
      expect(text).toContain(`$${usd(pack.price)}`);
    }
    // Any "<N> Credits ... $<X>" pairing on one line must be a real pack or a pass credit price.
    const realCredits = new Set<number>([...CREDIT_PACKS.map(p => p.credits), ...UNCENSORED_PLANS.map(p => p.creditPrice)]);
    for (const m of text.matchAll(/`?([\d,]{3,})`? Credits`?\s*(?:\(|for|pack for)\s*`?\$/g)) {
      const n = Number(m[1].replace(/,/g, ""));
      expect(realCredits.has(n), `"${m[0]}" names a credit amount that is not sold`).toBe(true);
    }
  });

  it("quotes each subscription plan at its real monthly and yearly price", () => {
    for (const plan of SUBSCRIPTION_PLANS) {
      if (plan.price === 0) continue;
      expect(text).toContain(`${plan.displayName}`);
      expect(text).toContain(`$${usd(plan.price)}/mo`);
      expect(text).toContain(`$${usd(plan.yearlyPrice).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}/yr`);
      expect(text).toContain(`${plan.monthlyCredits.toLocaleString("en-US")} monthly credits`.replace(" monthly credits", ""));
    }
    for (const stale of ["Starter", "$12/mo", "$29/mo", "$23/mo", "$63/mo", "15 daily login credits"]) {
      expect(text, `stale plan copy "${stale}" is back`).not.toContain(stale);
    }
  });

  it("links every core commercial and discovery surface", () => {
    for (const requiredUrl of [
      "https://dreamforgex.ai/marketplace",
      "https://dreamforgex.ai/explore",
      "https://dreamforgex.ai/pricing",
      "https://dreamforgex.ai/tools",
      "https://dreamforgex.ai/uncensored",
    ]) {
      expect(text).toContain(requiredUrl);
    }
  });

  it("says paid plans include the Uncensored Studio, and names the cheapest one at its real price", () => {
    const line = text.split(/\r?\n/).find((l) => /every paid plan/i.test(l) && /Uncensored 18\+ Studio/.test(l));
    expect(line, "no line says paid plans include the Uncensored Studio").toBeTruthy();
    expect(line).toContain(UNCENSORED_MONTHLY_PLAN.displayName);
    expect(line).toContain("`$" + usd(UNCENSORED_MONTHLY_PLAN.price) + "/mo`");
    expect(line).toMatch(/18\+ confirmation/);
    // The statement is only true while every paid plan is on the list.
    for (const plan of SUBSCRIPTION_PLANS) {
      if (plan.price > 0) expect(UNCENSORED_SUBSCRIPTION_TIERS).toContain(plan.name);
    }
  });
});
