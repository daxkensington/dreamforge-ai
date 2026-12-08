import { vi, describe, it, expect, beforeEach } from "vitest";

// ─── Mocks ──────────────────────────────────────────────────────────────────

// Stripe SDK — instances expose the hoisted fns the router calls.
const stripeMocks = vi.hoisted(() => ({
  checkoutSessionsCreate: vi.fn(),
  customersCreate: vi.fn(),
  productsCreate: vi.fn(),
  pricesList: vi.fn(),
  pricesCreate: vi.fn(),
  subscriptionsList: vi.fn(), subscriptionsCancel: vi.fn(),
  subscriptionsRetrieve: vi.fn(),
  subscriptionsUpdate: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class StripeMock {
    checkout = { sessions: { create: stripeMocks.checkoutSessionsCreate } };
    customers = { create: stripeMocks.customersCreate };
    products = { create: stripeMocks.productsCreate };
    prices = { list: stripeMocks.pricesList, create: stripeMocks.pricesCreate };
    subscriptions = {
      list: stripeMocks.subscriptionsList, cancel: stripeMocks.subscriptionsCancel,
      retrieve: stripeMocks.subscriptionsRetrieve,
      update: stripeMocks.subscriptionsUpdate,
    };
  },
}));

vi.mock("./db", () => ({
  getDb: vi.fn(),
}));

// Partial mock: keep the real addCredits / createCheckoutSession /
// sanitizeRedirectOrigin under test; only stub the balance lookup.
vi.mock("./stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stripe")>();
  return {
    ...actual,
    getOrCreateBalance: vi.fn(),
  };
});

import { getDb } from "./db";
import { addCredits, createCheckoutSession, getOrCreateBalance, sanitizeRedirectOrigin, CREDIT_PACKAGES, cancelStripeSubscriptionsForCustomer } from "./stripe";
import { pricingRouter, activateSubscription, handleMonthlyReset, handleSubscriptionUpdated, handleSubscriptionDeleted } from "./routers/pricing";
import { getEffectiveSubscriptionTier } from "../shared/subscriptionEntitlement";
import {
  SUBSCRIPTION_PLANS,
  CREDIT_PACKS,
  LEGACY_CREDIT_PACKAGES,
  creditPackCheckoutMetadata,
  getToolCostFromSlug,
} from "../shared/creditCosts";
import { UNCENSORED_PLANS } from "../shared/uncensoredPlans";

// ─── Fixtures / helpers ─────────────────────────────────────────────────────

const user = {
  id: 1,
  openId: "user-1",
  name: "Test User",
  email: "test@dreamforge.ai",
  role: "user" as const,
  createdAt: new Date(),
};

function makeCtx(origin = "http://localhost:3000") {
  return {
    user,
    session: null,
    ip: "127.0.0.1",
    req: { headers: { origin } },
  } as any;
}

const caller = pricingRouter.createCaller(makeCtx());

/** Chainable drizzle mock. Captures set/where/values; resolves queued rows. */
function makeDb(opts: { selectQueue?: any[][]; updateReturningQueue?: any[][] } = {}) {
  const captured = {
    sets: [] as any[],
    wheres: [] as any[],
    values: [] as any[],
    updateCount: 0,
    insertCount: 0,
  };
  const db: any = {
    execute: vi.fn().mockResolvedValue([{ id: 1 }]),
    batch: vi.fn().mockResolvedValue([[], [], []]),
    select: vi.fn(() => {
      const c: any = {};
      c.from = vi.fn(() => c);
      c.where = vi.fn(() => c);
      c.orderBy = vi.fn(() => c);
      c.offset = vi.fn(() => c);
      c.limit = vi.fn(() => Promise.resolve(opts.selectQueue?.shift() ?? []));
      return c;
    }),
    update: vi.fn(() => {
      captured.updateCount++;
      const c: any = {};
      c.set = vi.fn((s: any) => {
        captured.sets.push(s);
        return c;
      });
      c.where = vi.fn((w: any) => {
        captured.wheres.push(w);
        return c;
      });
      c.returning = vi.fn(() => Promise.resolve(opts.updateReturningQueue?.shift() ?? []));
      return c;
    }),
    insert: vi.fn(() => {
      captured.insertCount++;
      const c: any = {};
      c.values = vi.fn((v: any) => {
        captured.values.push(v);
        return c;
      });
      c.returning = vi.fn(() => Promise.resolve([{ id: 1 }]));
      c.onConflictDoUpdate = vi.fn(() => Promise.resolve());
      return c;
    }),
  };
  return { db, captured };
}

/** Best-effort flattening of drizzle SQL fragments (queryChunks-based build). */
function sqlText(x: any): string {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  if (Array.isArray(x)) return x.map(sqlText).join("");
  if (x.queryChunks) return x.queryChunks.map(sqlText).join("");
  if (typeof x.value === "string") return x.value; // StringChunk
  if (Array.isArray(x.value)) return x.value.join("");
  if (x.name) return String(x.name); // column ref
  return "";
}

function installDb(db: any) {
  (getDb as any).mockResolvedValue(db);
}

const planRow = (name: string) => {
  const shared = SUBSCRIPTION_PLANS.find((p) => p.name === name)!;
  return {
    id: 2,
    name: shared.name,
    displayName: shared.displayName,
    price: shared.price,
    monthlyCredits: shared.monthlyCredits,
    stripeProductId: `prod_${name}`,
    stripePriceId: `price_${name}_month`,
    isActive: true,
  };
};

const balanceRow = {
  id: 1,
  userId: 1,
  balance: 800,
  bonusCredits: 300,
  monthlyAllocation: 3000,
  lifetimeSpent: 0,
  stripeCustomerId: "cus_1",
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STRIPE_SECRET_KEY = "sk_test_123";
  process.env.APP_URL = "https://app.dreamforge.ai";
  stripeMocks.pricesList.mockResolvedValue({
    data: [
      { id: "price_creator_month", recurring: { interval: "month" }, unit_amount: 900, currency: "usd" },
      { id: "price_creator_year", recurring: { interval: "year" }, unit_amount: 8600, currency: "usd" },
    ],
  });
  vi.mocked(getOrCreateBalance).mockResolvedValue(balanceRow as any);
});

it.each([
  ["upscaler", 10],
  ["inpainting", 5],
  ["outpainting", 5],
  ["3d-generator", 15],
  ["color-palette", 0],
  ["image-to-prompt", 0],
  ["prompt-builder", 0],
  ["text-effects", 5],
  ["texture", 5],
  ["tshirt-designer", 10],
] as const)("shows the charged operation cost for the %s route", (slug, credits) => {
  expect(getToolCostFromSlug(slug)).toBe(credits);
});

describe("provider subscription state persistence", () => {
  const start = new Date(Date.now() - 86_400_000);
  const end = new Date(Date.now() + 86_400_000);

  it("records incomplete creation with null dates and no credit allocation", async () => {
    const { db, captured } = makeDb({ selectQueue: [[planRow("pro")], []] });
    installDb(db);
    await activateSubscription(1, 2, "sub_incomplete", null, null, "incomplete", false);
    expect(captured.values).toEqual([expect.objectContaining({
      userId: 1, status: "incomplete", currentPeriodStart: null, currentPeriodEnd: null,
    })]);
    expect(captured.updateCount).toBe(0);
    expect(captured.insertCount).toBe(1);
    expect(getEffectiveSubscriptionTier({ planName: "pro", ...captured.values[0] })).toBe("free");
  });

  it("persists active/trial state and scheduled cancellation without granting credits", async () => {
    const { db, captured } = makeDb({ selectQueue: [[planRow("pro")], []] });
    installDb(db);
    await activateSubscription(1, 2, "sub_trial", start, end, "trialing", true);
    expect(captured.values).toEqual([expect.objectContaining({ status: "trialing", cancelAtPeriodEnd: true })]);
    expect(captured.updateCount).toBe(0);
    expect(getEffectiveSubscriptionTier({ planName: "pro", ...captured.values[0] })).toBe("pro");
  });

  it("promotes a saved incomplete row after current provider confirmation while leaving allocation to paid invoices", async () => {
    const subscription = { id: 5, userId: 1, planId: 2, stripeSubscriptionId: "sub_incomplete", status: "incomplete" };
    const { db, captured } = makeDb({ selectQueue: [[subscription], [{ id: 2 }], [planRow("pro")]] });
    installDb(db);
    await handleSubscriptionUpdated("sub_incomplete", "pro", "active", start, end, true);
    expect(captured.sets).toEqual([expect.objectContaining({ status: "active", currentPeriodStart: start, currentPeriodEnd: end, cancelAtPeriodEnd: true })]);
    expect(captured.updateCount).toBe(1);
    expect(captured.insertCount).toBe(0);
    expect(getEffectiveSubscriptionTier({ planName: "pro", ...captured.sets[0] })).toBe("pro");
  });

  it("preserves wallet allocation when an old subscription is deleted after another eligible plan became current", async () => {
    const oldSubscription = { id: 5, userId: 1, planId: 2, stripeSubscriptionId: "sub_old", status: "active" };
    const currentSubscription = { id: 6, userId: 1, planId: 2, stripeSubscriptionId: "sub_current", status: "active", currentPeriodStart: start, currentPeriodEnd: end };
    const { db, captured } = makeDb({ selectQueue: [[oldSubscription], [currentSubscription], [planRow("pro")]] });
    installDb(db);
    await handleSubscriptionDeleted("sub_old");
    expect(captured.sets).toEqual([{ status: "canceled" }]);
    expect(captured.updateCount).toBe(1);
    expect(captured.insertCount).toBe(0);
  });
});

// ─── P0.2 — pack-credit carryover ───────────────────────────────────────────

describe("wallet grant delegation", () => {
  it("purchased and ordinary grants use the atomic wallet operation", async () => {
    const { db } = makeDb({ selectQueue: [[balanceRow], [balanceRow]] });
    installDb(db);
    await addCredits(1,100,"pack","cs_pack","pi_pack");
    expect(db.execute).toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe("checkout success_url attribution (P0.6a)", () => {
  it("pricing.subscribe (month) embeds value/currency/credits and the session placeholder", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await caller.subscribe({
      planName: "creator",
      billingInterval: "month",
      origin: "http://localhost:3000",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.excluded_payment_method_types).toEqual(["crypto"]);
    expect(stripeMocks.checkoutSessionsCreate.mock.calls[0][1]).toEqual({ apiVersion: "2025-09-30.clover" });
    const shared = SUBSCRIPTION_PLANS.find((p) => p.name === "creator")!;
    const expectedValue = (shared.price / 100).toFixed(2);
    expect(params.success_url).toContain("session_id={CHECKOUT_SESSION_ID}");
    expect(params.success_url).toContain(`value=${expectedValue}`);
    expect(params.success_url).toContain("currency=usd");
    expect(params.success_url).toContain(`credits=${shared.monthlyCredits}`);
    expect(params.success_url).toContain("/pricing?success=true");
    // cancel_url carries no attribution params.
    expect(params.cancel_url).toBe("http://localhost:3000/pricing?canceled=true");
  });

  it("pricing.subscribe (year) uses the yearly price for value", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await caller.subscribe({
      planName: "creator",
      billingInterval: "year",
      origin: "http://localhost:3000",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    const shared = SUBSCRIPTION_PLANS.find((p) => p.name === "creator")!;
    expect(params.success_url).toContain(`value=${(shared.yearlyPrice / 100).toFixed(2)}`);
    expect(params.success_url).toContain(`credits=${shared.monthlyCredits}`);
  });

  it("pricing.purchaseCredits embeds pack value/credits against the real CREDIT_PACKS", async () => {
    const { db } = makeDb();
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    const pack = CREDIT_PACKS[0];
    await caller.purchaseCredits({ packId: pack.id, origin: "http://localhost:3000" });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toContain("session_id={CHECKOUT_SESSION_ID}");
    expect(params.success_url).toContain(`value=${(pack.price / 100).toFixed(2)}`);
    expect(params.success_url).toContain("currency=usd");
    expect(params.success_url).toContain(`credits=${pack.credits}`);
    expect(params.excluded_payment_method_types).toEqual(["crypto"]);
    expect(stripeMocks.checkoutSessionsCreate.mock.calls[0][1]).toEqual({ apiVersion: "2025-09-30.clover" });
    expect(params.success_url).toContain("/pricing?credit_success=true");
  });

  // A pass is sold at its own price, in one checkout. Until 2026-12 the Week
  // and 30-Day passes both opened the $19.99 pack, so the 7-day pass cost the
  // same as the 30-day one.
  it.each(UNCENSORED_PLANS.map((p) => [p.label, p] as const))(
    "pricing.purchaseCredits opens the %s checkout at the pass price, for its bundle",
    async (_label, plan) => {
      const { db } = makeDb({ selectQueue: [[{ ageConfirmedAt: new Date() }]] });
      installDb(db);
      stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

      const res = await caller.purchaseCredits({
        packId: plan.creditPackId,
        origin: "http://localhost:3000",
        returnPath: `/uncensored?pass_purchase=${plan.id}`,
      });
      expect(res.url).toBe("https://checkout.stripe.com/s");

      const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
      expect(params.mode).toBe("payment");
      expect(params.line_items).toHaveLength(1);
      const [line] = params.line_items;
      expect(line.quantity).toBe(1);
      expect(line.price_data.currency).toBe("usd");
      // The amount charged is the price printed on the pass.
      expect(line.price_data.unit_amount).toBe(Math.round(plan.priceUsd * 100));
      expect(line.price_data.product_data.name).toBe(
        `DreamForge ${plan.creditPackTotalCredits.toLocaleString("en-US")} Credits`,
      );
      // The webhook settles from exactly this metadata.
      expect(params.metadata).toEqual({
        user_id: String(user.id),
        pack_id: plan.creditPackId,
        credits: String(plan.creditPackTotalCredits),
        type: "credit_pack",
      });
      expect(params.success_url).toContain("/uncensored?credit_success=true");
      expect(params.success_url).toContain(`value=${plan.priceUsd.toFixed(2)}`);
      expect(params.success_url).toContain(`pass_purchase=${plan.id}`);
      expect(params.cancel_url).toContain(`/uncensored?canceled=true&pass_purchase=${plan.id}`);
    },
  );

  it("pricing.purchaseCredits refuses a pass checkout before the 18+ confirmation, and charges nothing", async () => {
    const { db } = makeDb({ selectQueue: [[{ ageConfirmedAt: null }]] });
    installDb(db);
    await expect(
      caller.purchaseCredits({ packId: UNCENSORED_PLANS[0].creditPackId, origin: "http://localhost:3000" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(stripeMocks.checkoutSessionsCreate).not.toHaveBeenCalled();
  });

  it("pricing.purchaseCredits refuses an id that is neither a pack nor a pass bundle", async () => {
    const { db } = makeDb();
    installDb(db);
    await expect(
      caller.purchaseCredits({ packId: "pass-year", origin: "http://localhost:3000" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(stripeMocks.checkoutSessionsCreate).not.toHaveBeenCalled();
  });

  // /credits used to sell its own table: the same four prices as CREDIT_PACKS
  // for a fifth of the credits, while /pricing and llms.txt advertised
  // CREDIT_PACKS. One table now; these pin it.
  it("the /credits packages are CREDIT_PACKS: same ids, credits and prices", () => {
    expect(CREDIT_PACKAGES.map((p) => ({ id: p.id, credits: p.credits, price: p.price })))
      .toEqual(CREDIT_PACKS.map((p) => ({ id: p.id, credits: p.credits, price: p.price })));
    for (const pkg of CREDIT_PACKAGES) {
      expect(pkg.priceDisplay).toBe("$" + (pkg.price / 100).toFixed(2));
      expect(pkg.name).toBeTruthy();
      expect(pkg.description).toBeTruthy();
    }
    expect(CREDIT_PACKAGES.filter((p) => p.popular)).toHaveLength(1);
  });

  it.each(CREDIT_PACKS.map((p) => [p.id, p] as const))(
    "credits.createCheckoutSession sells %s exactly as /pricing does",
    async (_id, pack) => {
      const { db } = makeDb({ selectQueue: [[balanceRow], [balanceRow]] });
      installDb(db);
      stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

      await createCheckoutSession(1, "test@dreamforge.ai", "Test User", pack.id, "http://localhost:3000");

      const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
      expect(params.excluded_payment_method_types).toEqual(["crypto"]);
      expect(stripeMocks.checkoutSessionsCreate.mock.calls[0][1]).toEqual({ apiVersion: "2025-09-30.clover" });
      expect(params.line_items).toHaveLength(1);
      expect(params.line_items[0].quantity).toBe(1);
      expect(params.line_items[0].price_data.unit_amount).toBe(pack.price);
      expect(params.line_items[0].price_data.currency).toBe("usd");
      // The webhook grants from this metadata; it must be the shared format.
      expect(params.metadata).toEqual(creditPackCheckoutMetadata(1, pack));
      expect(params.success_url).toContain("/credits?success=true");
      expect(params.success_url).toContain("session_id={CHECKOUT_SESSION_ID}");
      expect(params.success_url).toContain(`value=${(pack.price / 100).toFixed(2)}`);
      expect(params.success_url).toContain("currency=usd");
      expect(params.success_url).toContain(`credits=${pack.credits}`);
    },
  );

  it.each(LEGACY_CREDIT_PACKAGES.map((p) => [p.id, p] as const))(
    "a stale /credits tab's \"%s\" button sells the current pack at the price it showed",
    async (_id, legacy) => {
      const { db } = makeDb({ selectQueue: [[balanceRow], [balanceRow]] });
      installDb(db);
      stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

      await createCheckoutSession(1, "test@dreamforge.ai", "Test User", legacy.id, "http://localhost:3000");

      const pack = CREDIT_PACKS.find((p) => p.id === legacy.packId)!;
      // Same money as the card they clicked, never fewer credits.
      expect(pack.price).toBe(legacy.price);
      expect(pack.credits).toBeGreaterThan(legacy.credits);
      const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
      expect(params.line_items[0].price_data.unit_amount).toBe(legacy.price);
      expect(params.metadata).toEqual(creditPackCheckoutMetadata(1, pack));
      expect(params.metadata).not.toHaveProperty("package_id");
    },
  );

  it("credits.createCheckoutSession refuses an id that is not a pack", async () => {
    const { db } = makeDb({ selectQueue: [[balanceRow], [balanceRow]] });
    installDb(db);
    await expect(createCheckoutSession(1, "test@dreamforge.ai", "Test User", "pack-999999", "http://localhost:3000"))
      .rejects.toThrow("Invalid package");
    expect(stripeMocks.checkoutSessionsCreate).not.toHaveBeenCalled();
  });
});

// ─── P1.9 — open redirect + session-id leak ─────────────────────────────────

describe("origin sanitization (P1.9)", () => {
  it("falls back to APP_URL when the client origin is not allowlisted", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await caller.subscribe({
      planName: "creator",
      billingInterval: "month",
      origin: "https://evil.example",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    // Purchase is not rejected — the redirect target is sanitized instead.
    expect(params.success_url).toMatch(/^https:\/\/app\.dreamforge\.ai\/pricing\?success=true/);
    expect(params.success_url).toContain("session_id={CHECKOUT_SESSION_ID}");
    expect(params.cancel_url).toMatch(/^https:\/\/app\.dreamforge\.ai\/pricing\?canceled=true/);
  });

  it("falls back to the canonical production origin when APP_URL is unset", async () => {
    delete process.env.APP_URL;
    const { db } = makeDb({ selectQueue: [[balanceRow], [balanceRow]] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await createCheckoutSession(1, "test@dreamforge.ai", "Test User", "creator", "https://evil.example");

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toMatch(/^https:\/\/dreamforgex\.ai\/credits\?success=true/);
    expect(params.cancel_url).toMatch(/^https:\/\/dreamforgex\.ai\/credits\?canceled=true/);
  });

  it("allows the APP_URL host itself", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await caller.subscribe({
      planName: "creator",
      billingInterval: "month",
      origin: "https://app.dreamforge.ai",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toMatch(/^https:\/\/app\.dreamforge\.ai\/pricing\?success=true/);
  });

  it("allows the request's own origin from ctx", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    const ctxCaller = pricingRouter.createCaller(makeCtx("https://preview.dreamforge.ai"));
    await ctxCaller.subscribe({
      planName: "creator",
      billingInterval: "month",
      origin: "https://preview.dreamforge.ai",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toMatch(/^https:\/\/preview\.dreamforge\.ai\/pricing\?success=true/);
  });

  it("allows localhost:3000 outside production", async () => {
    const plan = planRow("creator");
    const { db } = makeDb({ selectQueue: [[{ id: 1 }], [plan], []] });
    installDb(db);
    stripeMocks.checkoutSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s" });

    await caller.subscribe({
      planName: "creator",
      billingInterval: "month",
      origin: "http://localhost:3000",
    });

    const params = stripeMocks.checkoutSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toMatch(/^http:\/\/localhost:3000\/pricing\?success=true/);
  });

  it("rejects localhost in production (NODE_ENV=production)", () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(sanitizeRedirectOrigin("http://localhost:3000")).toBe("https://app.dreamforge.ai");
      expect(sanitizeRedirectOrigin("https://app.dreamforge.ai")).toBe("https://app.dreamforge.ai");
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

// ─── P1.9 follow-ups — status default + metadata merge ──────────────────────

describe("handleSubscriptionUpdated status mapping", () => {
  it("maps unknown Stripe statuses to canceled, not active", async () => {
    const { db, captured } = makeDb({
      selectQueue: [
        [{ id: 9, userId: 1, planId: 2, stripeSubscriptionId: "sub_1" }],
        [{ id: 1 }],
        [planRow("pro")],
      ],
    });
    installDb(db);

    await handleSubscriptionUpdated("sub_1", "pro", "unpaid", new Date(), new Date());

    expect(captured.sets[0].status).toBe("canceled");
  });

  it("still maps known statuses correctly", async () => {
    const { db, captured } = makeDb({
      selectQueue: [
        [{ id: 9, userId: 1, planId: 2, stripeSubscriptionId: "sub_1" }],
        [{ id: 1 }],
        [planRow("pro")],
      ],
    });
    installDb(db);

    await handleSubscriptionUpdated("sub_1", "pro", "past_due", new Date(), new Date());

    expect(captured.sets[0].status).toBe("past_due");
  });
});

describe("changePlan metadata", () => {
  it("merges metadata, preserving user_id that subscription.deleted depends on", async () => {
    const studio = { ...planRow("studio"), id: 3, stripePriceId: "price_studio_month" };
    const { db } = makeDb({
      selectQueue: [
        [{ id: 9, userId: 1, planId: 2, stripeSubscriptionId: "sub_1" }],
        [{ id: 1 }],
        [studio],
      ],
    });
    installDb(db);
    stripeMocks.subscriptionsRetrieve.mockResolvedValue({
      items: { data: [{ id: "si_1" }] },
      metadata: {
        user_id: "1",
        plan_id: "2",
        plan_name: "creator",
        billing_interval: "month",
      },
    });
    stripeMocks.subscriptionsUpdate.mockResolvedValue({});

    const result = await caller.changePlan({ newPlanName: "studio" });

    expect(result).toEqual({ success: true, action: "plan_changed", newPlan: "studio" });
    const updateArgs = stripeMocks.subscriptionsUpdate.mock.calls[0][1];
    expect(updateArgs.metadata).toEqual({
      user_id: "1", // preserved — customer.subscription.deleted reads this
      plan_id: "3", // updated
      plan_name: "studio", // updated
      billing_interval: "month", // preserved
    });
  });
});

describe("plan changes preserve cadence and resume billing consistently", () => {
  it("uses an annual target price and explicitly clears scheduled cancellation", async () => {
    const sub = { id:1,userId:1,planId:2,stripeSubscriptionId:"sub_year",status:"active",cancelAtPeriodEnd:true };
    const { db,captured } = makeDb({selectQueue:[[sub],[{id:1}],[planRow("creator")]]});
    installDb(db);
    stripeMocks.subscriptionsRetrieve.mockResolvedValue({metadata:{user_id:"1",billing_interval:"year"},cancel_at_period_end:true,items:{data:[{id:"si_year",price:{recurring:{interval:"year"}}}]}});
    await caller.changePlan({newPlanName:"creator"});
    expect(stripeMocks.subscriptionsUpdate).toHaveBeenCalledWith("sub_year",expect.objectContaining({items:[{id:"si_year",price:"price_creator_year"}],cancel_at_period_end:false,metadata:expect.objectContaining({billing_interval:"year"})}));
    expect(captured.sets).toEqual(expect.arrayContaining([expect.objectContaining({cancelAtPeriodEnd:false})]));
  });
});

describe("account cancellation billing completeness",()=>{
  it("requires billing credentials for an account with a saved customer",async()=>{
    delete process.env.STRIPE_SECRET_KEY;
    await expect(cancelStripeSubscriptionsForCustomer("cus_existing")).rejects.toThrow("cancellation is unavailable");
    expect(stripeMocks.subscriptionsList).not.toHaveBeenCalled();
  });
  it("cancels every page of billable subscriptions and skips terminal rows",async()=>{
    stripeMocks.subscriptionsList.mockResolvedValueOnce({data:[{id:"sub_active",status:"active"},{id:"sub_old",status:"canceled"}],has_more:true})
      .mockResolvedValueOnce({data:[{id:"sub_trial",status:"trialing"}],has_more:false});
    stripeMocks.subscriptionsCancel.mockResolvedValue({});
    await cancelStripeSubscriptionsForCustomer("cus_existing");
    expect(stripeMocks.subscriptionsList).toHaveBeenLastCalledWith(expect.objectContaining({starting_after:"sub_old"}));
    expect(stripeMocks.subscriptionsCancel.mock.calls.map(c=>c[0])).toEqual(["sub_active","sub_trial"]);
  });
});
