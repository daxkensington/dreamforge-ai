import { describe, it, expect, vi, beforeEach } from "vitest";
import { getTableName } from "drizzle-orm";
const subscriptionsRetrieve = vi.hoisted(() => vi.fn());
const defaultCheckoutReceipt = vi.hoisted(() => async(id:string)=>({id,mode:"payment",status:"complete",payment_status:"paid",currency:"usd",amount_subtotal:499,amount_total:499,total_details:{amount_discount:0},payment_intent:"pi_new",metadata:{user_id:"7",package_id:"starter",credits:"100"},line_items:{has_more:false,data:[{quantity:1,price:{unit_amount:499,currency:"usd"}}]}}));
const checkoutRetrieve = vi.hoisted(() => vi.fn(defaultCheckoutReceipt));
vi.mock("stripe", () => ({ default: class StripeMock { subscriptions = { retrieve: subscriptionsRetrieve }; checkout = {sessions:{retrieve:checkoutRetrieve}}; } }));
vi.mock("./_core/subscriptionBilling", () => ({
  allocatePaidSubscriptionInvoice: vi.fn(async () => "allocated"),
  hasPaidSubscriptionInvoiceAllocation: vi.fn(async () => false),
}));

// The webhook handler receives a drizzle db instance from the route; these
// mocks stand in for the server modules it imports (same convention as
// phase15/phase18 tests).

vi.mock("./db", () => ({
  getDb: vi.fn(),
}));

vi.mock("./stripe", () => ({
  addCredits: vi.fn().mockResolvedValue("granted"),
  CREDIT_PACKAGES: [{id:"starter",credits:100,price:499}],
}));

vi.mock("./routersPhase15", () => ({
  createNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./dbMarketplace", () => ({
  hasPurchased: vi.fn(),
  recordPurchase: vi.fn(),
}));

vi.mock("./routers/pricing", () => ({
  activateSubscription: vi.fn(),
  handleSubscriptionUpdated: vi.fn(),
  handleSubscriptionDeleted: vi.fn(),
  handleMonthlyReset: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
}));

// The pass unlock itself (wallet debit + entitlement + receipt in one
// statement) is exercised against real PostgreSQL in
// _core/passSettlement.pg.test.ts; here it is the seam the handler calls.
vi.mock("./_core/passSettlement", () => ({
  activatePurchasedPass: vi.fn(),
}));
vi.mock("./_core/uncensoredEmail", () => ({
  sendPassActivatedEmail: vi.fn(async () => true),
}));

import * as Sentry from "@sentry/nextjs";
import { processStripeEvent } from "../app/api/webhooks/stripe/handler";
import { addCredits } from "./stripe";
import { CREDIT_PACKS, ONE_TIME_PURCHASES, creditPackCheckoutMetadata, type OneTimePurchase } from "../shared/creditCosts";
import { UNCENSORED_PLANS, getPlanForPassBundle } from "../shared/uncensoredPlans";
import { activatePurchasedPass } from "./_core/passSettlement";
import { sendPassActivatedEmail } from "./_core/uncensoredEmail";
import { createNotification } from "./routersPhase15";
import { activateSubscription, handleSubscriptionUpdated, handleMonthlyReset } from "./routers/pricing";
import { allocatePaidSubscriptionInvoice, hasPaidSubscriptionInvoiceAllocation } from "./_core/subscriptionBilling";

// ─── Fluent drizzle mock ──────────────────────────────────────────────────
// Chains every drizzle call the webhook handler makes and records the values
// passed to .values() / .set() so tests can assert on them. Table names are
// resolved with the real getTableName so behavior can be keyed per table.

interface DbBehavior {
  // rows returned by the claim insert's .returning() (webhookEvents)
  claimRows?: any[];
  // rows returned by successive .limit()/.then() selects per table
  selectRows?: (table: string, callIndex: number) => any[];
  // rows returned by successive .returning() calls per table (default: [{id:1}])
  updateReturningRows?: (table: string, callIndex: number) => any[];
}

function makeDb(behavior: DbBehavior = {}) {
  const calls = {
    inserts: [] as { table: string; values: any }[],
    updates: [] as { table: string; set: any }[],
    selects: [] as { table: string }[],
  };
  const selectCounts: Record<string, number> = {};
  const updateReturningCounts: Record<string, number> = {};

  const db: any = { execute: vi.fn(async()=>[{delta:100,amount:100}]) };

  db.select = vi.fn((..._cols: any[]) => ({
    from: vi.fn((table: any) => {
      const name = getTableName(table);
      calls.selects.push({ table: name });
      const chain: any = {};
      chain.where = vi.fn().mockReturnValue(chain);
      chain.orderBy = vi.fn().mockReturnValue(chain);
      chain.limit = vi.fn().mockImplementation(() => {
        const idx = (selectCounts[name] = (selectCounts[name] ?? 0) + 1) - 1;
        return Promise.resolve(behavior.selectRows?.(name, idx) ?? []);
      });
      // awaited without .limit()
      chain.then = (resolve: any) => {
        const idx = (selectCounts[name] = (selectCounts[name] ?? 0) + 1) - 1;
        resolve(behavior.selectRows?.(name, idx) ?? []);
      };
      return chain;
    }),
  }));

  db.insert = vi.fn((table: any) => {
    const name = getTableName(table);
    const chain: any = {};
    chain.values = vi.fn((values: any) => {
      calls.inserts.push({ table: name, values });
      return chain;
    });
    chain.onConflictDoNothing = vi.fn().mockReturnValue(chain);
    chain.returning = vi.fn().mockResolvedValue(behavior.claimRows ?? [{ id: 1 }]);
    chain.then = (resolve: any) => resolve({ inserted: name });
    return chain;
  });

  db.update = vi.fn((table: any) => {
    const name = getTableName(table);
    const chain: any = {};
    chain.set = vi.fn((set: any) => {
      calls.updates.push({ table: name, set });
      return chain;
    });
    chain.where = vi.fn().mockReturnValue(chain);
    chain.returning = vi.fn().mockImplementation(() => {
      const idx = (updateReturningCounts[name] = (updateReturningCounts[name] ?? 0) + 1) - 1;
      return Promise.resolve(behavior.updateReturningRows?.(name, idx) ?? [{ id: 1 }]);
    });
    chain.then = (resolve: any) => resolve({ updated: name });
    return chain;
  });

  return { db, calls };
}

const makeEvent = (id: string, type: string, object: any): any => ({
  id,
  type,
  data: { object },
});

const PURCHASE = {
  id: 7,
  userId: 42,
  amount: 100,
  type: "purchase",
  clawedBackCredits: 0,
  stripePaymentIntentId: "pi_1",
};

const checkoutEvent = (id: string, sessionId: string) =>
  makeEvent(id, "checkout.session.completed", {
    id: sessionId,
    payment_intent: "pi_new", mode:"payment", payment_status:"paid",currency:"usd",amount_total:499,
    metadata: { user_id: "7", credits: "100", package_id: "starter" },
  });

const refundEvent = (id: string, amountRefunded: number) =>
  makeEvent(id, "charge.refunded", {
    id: "ch_1",
    amount: 10000,
    amount_refunded: amountRefunded,
    payment_intent: "pi_1",
  });

const balanceDeltaOf = (calls: ReturnType<typeof makeDb>["calls"]) => {
  const balanceUpdate = calls.updates.find((u) => u.table === "creditBalances");
  expect(balanceUpdate).toBeDefined();
  // drizzle sql`` wrapper: bound values live as primitives in queryChunks
  const nums = (balanceUpdate!.set.balance as any).queryChunks.filter(
    (c: any) => typeof c === "number"
  );
  expect(nums.length).toBeGreaterThan(0);
  return nums[0] as number;
};

describe("Stripe webhook — processStripeEvent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = "sk_test_mocked_webhook_only";
    subscriptionsRetrieve.mockReset();
    // Also drops any queued once-receipt a test never consumed.
    checkoutRetrieve.mockReset();
    checkoutRetrieve.mockImplementation(defaultCheckoutReceipt);
    vi.mocked(hasPaidSubscriptionInvoiceAllocation).mockReset().mockResolvedValue(false);
  });

  describe("verified subscription invoice allocation", () => {
    const start = Math.floor(Date.now() / 1000) - 86_400;
    const end = start + 30 * 86_400;
    const activeSubscription = {
      id: "sub_ordered", status: "active", cancel_at_period_end: true,
      metadata: { user_id: "7", plan_id: "2", plan_name: "pro" },
      items: { data: [{ id: "si_ordered", price: { id: "price_pro" }, current_period_start: start, current_period_end: end }] },
    };
    const paidInvoice = {
      id: "in_ordered", status: "paid", amount_paid: 0, billing_reason: "subscription_create",
      parent: { subscription_details: { subscription: "sub_ordered" } },
      lines: { has_more: false, data: [{
        parent: { type: "subscription_item_details", subscription_item_details: { subscription: "sub_ordered", subscription_item: "si_ordered", proration: false } },
        pricing: { price_details: { price: "price_pro" } }, period: { start, end },
      }] },
    };

    it("persists incomplete creation without granting credits or inventing a period", async () => {
      subscriptionsRetrieve.mockResolvedValue({ ...activeSubscription, status: "incomplete", items: { data: [] } });
      const { db } = makeDb();
      await processStripeEvent(makeEvent("evt_incomplete_creation", "customer.subscription.created", { id: "sub_ordered" }), db);
      expect(activateSubscription).toHaveBeenCalledExactlyOnceWith(7, 2, "sub_ordered", null, null, "incomplete", true);
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
      expect(handleMonthlyReset).not.toHaveBeenCalled();
      expect(addCredits).not.toHaveBeenCalled();
    });

    it("updates verified active state but waits for a paid invoice before allocating", async () => {
      subscriptionsRetrieve.mockResolvedValue(activeSubscription);
      const { db } = makeDb();
      await processStripeEvent(makeEvent("evt_active_update", "customer.subscription.updated", { id: "sub_ordered", status: "incomplete" }), db);
      expect(handleSubscriptionUpdated).toHaveBeenCalledWith("sub_ordered", "pro", "active", expect.any(Date), expect.any(Date), true);
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it.each(["invoice.paid", "invoice.payment_succeeded"])("allocates a paid zero-value initial invoice through %s using current exact subscription mapping", async type => {
      subscriptionsRetrieve.mockResolvedValue(activeSubscription);
      const { db } = makeDb();
      await processStripeEvent(makeEvent(`evt_${type}`, type, paidInvoice), db);
      expect(subscriptionsRetrieve).toHaveBeenCalledExactlyOnceWith("sub_ordered");
      expect(activateSubscription).toHaveBeenCalledWith(7, 2, "sub_ordered", expect.any(Date), expect.any(Date), "active", true);
      expect(allocatePaidSubscriptionInvoice).toHaveBeenCalledExactlyOnceWith({ invoiceId: "in_ordered", subscriptionId: "sub_ordered", subscriptionItemId: "si_ordered", priceId: "price_pro", periodStart: new Date(start * 1000), periodEnd: new Date(end * 1000) });
      expect(handleMonthlyReset).not.toHaveBeenCalled();
    });

    it("handles a paid cycle invoice before creation and reconciles delayed creation to freshest provider state", async () => {
      subscriptionsRetrieve.mockResolvedValue(activeSubscription);
      const { db } = makeDb();
      await processStripeEvent(makeEvent("evt_paid_first", "invoice.paid", { ...paidInvoice, billing_reason: "subscription_cycle" }), db);
      await processStripeEvent(makeEvent("evt_created_late", "customer.subscription.created", { ...activeSubscription, status: "incomplete" }), db);
      expect(activateSubscription).toHaveBeenCalledTimes(2);
      expect(vi.mocked(activateSubscription).mock.calls.every(call => call[5] === "active")).toBe(true);
      expect(allocatePaidSubscriptionInvoice).toHaveBeenCalledTimes(1);
    });

    it("uses real legacy trial bounds without extending them to a billing period", async () => {
      subscriptionsRetrieve.mockResolvedValue({ ...activeSubscription, status: "trialing", trial_start: 1_790_208_000, trial_end: 1_790_812_800 });
      const { db } = makeDb();
      await processStripeEvent(makeEvent("evt_trial", "customer.subscription.created", { id: "sub_ordered" }), db);
      expect(activateSubscription).toHaveBeenCalledWith(7, 2, "sub_ordered", new Date(1_790_208_000_000), new Date(1_790_812_800_000), "trialing", true);
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it("fails for reconciliation rather than granting thirty guessed days when an active period is absent", async () => {
      subscriptionsRetrieve.mockResolvedValue({ ...activeSubscription, items: { data: [] } });
      const { db, calls } = makeDb();
      await expect(processStripeEvent(makeEvent("evt_no_period", "customer.subscription.created", { id: "sub_ordered" }), db)).rejects.toThrow(/reconcile Stripe period data/i);
      expect(activateSubscription).not.toHaveBeenCalled();
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
      expect(calls.updates).toEqual(expect.arrayContaining([expect.objectContaining({ table: "webhookEvents", set: expect.objectContaining({ status: "failed" }) })]));
    });

    it("never allocates an unpaid or unrelated invoice", async () => {
      const { db } = makeDb();
      await processStripeEvent(makeEvent("evt_open_invoice", "invoice.paid", { ...paidInvoice, status: "open" }), db);
      await processStripeEvent(makeEvent("evt_proration_invoice", "invoice.paid", { ...paidInvoice, billing_reason: "subscription_update" }), db);
      expect(subscriptionsRetrieve).not.toHaveBeenCalled();
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it("rejects retrieval with a different subscription identity", async () => {
      subscriptionsRetrieve.mockResolvedValue({ ...activeSubscription, id: "sub_other" });
      const { db } = makeDb();
      await expect(processStripeEvent(makeEvent("evt_wrong_sub", "invoice.paid", paidInvoice), db)).rejects.toThrow(/different subscription/i);
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it.each(["missing", "ambiguous", "old"])("holds %s invoice service periods without touching credits", async kind => {
      subscriptionsRetrieve.mockResolvedValue(activeSubscription);
      const invoice = kind === "missing" ? { ...paidInvoice, lines: { data: [] } }
        : kind === "ambiguous" ? { ...paidInvoice, lines: { ...paidInvoice.lines, has_more: true } }
        : { ...paidInvoice, lines: { data: [{ ...paidInvoice.lines.data[0], period: { start: start - 86_400, end: end - 86_400 } }] } };
      await expect(processStripeEvent(makeEvent(`evt_${kind}_period`, "invoice.paid", invoice), makeDb().db)).rejects.toThrow(/reconcile/i);
      expect(activateSubscription).not.toHaveBeenCalled();
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it("replays an already allocated invoice without renewed provider or period checks", async () => {
      vi.mocked(hasPaidSubscriptionInvoiceAllocation).mockResolvedValueOnce(true);
      await processStripeEvent(makeEvent("evt_paid_duplicate", "invoice.paid", paidInvoice), makeDb().db);
      expect(subscriptionsRetrieve).not.toHaveBeenCalled();
      expect(allocatePaidSubscriptionInvoice).not.toHaveBeenCalled();
    });

    it("allows an atomic paid-invoice failure to reclaim its failed event while keeping successful/pending duplicates blocked", async () => {
      subscriptionsRetrieve.mockResolvedValue(activeSubscription);
      const { db, calls } = makeDb({ claimRows: [] });
      await processStripeEvent(makeEvent("evt_retry_paid", "invoice.paid", paidInvoice), db);
      expect(calls.updates[0].set).toMatchObject({ status: "pending" });
      expect(allocatePaidSubscriptionInvoice).toHaveBeenCalledTimes(1);
      vi.clearAllMocks();
      const duplicateDb = makeDb({ claimRows: [], updateReturningRows: () => [] }).db;
      await expect(processStripeEvent(makeEvent("evt_processed_paid", "invoice.paid", paidInvoice), duplicateDb)).resolves.toBe("duplicate");
      expect(subscriptionsRetrieve).not.toHaveBeenCalled();
    });
  });

  // ─── 1. Atomic idempotency claim ──────────────────────────────────────
  describe("atomic idempotency claim", () => {
    it("retries a credit-pack event claim because the session grant has its own atomic receipt", async () => {
      const {db} = makeDb({claimRows:[]});
      expect(await processStripeEvent(checkoutEvent("evt_dup","cs_dup"),db)).toBe("processed");
      expect(addCredits).toHaveBeenCalledTimes(1);
    });

    it("grants credits on first delivery of checkout.session.completed", async () => {
      const { db, calls } = makeDb({
        // guard lookup finds no existing purchase for this session
        selectRows: () => [],
      });

      const result = await processStripeEvent(
        checkoutEvent("evt_co_1", "cs_new"),
        db
      );

      expect(result).toBe("processed");
      expect(addCredits).toHaveBeenCalledTimes(1);
      expect(addCredits).toHaveBeenCalledWith(
        7,
        100,
        "Purchased starter pack (100 credits)",
        "cs_new",
        "pi_new"
      );
      expect(createNotification).toHaveBeenCalledWith(
        7,
        "payment",
        "Payment Successful",
        expect.any(String),
        expect.objectContaining({ credits: 100, sessionId: "cs_new" })
      );
      const logUpdate = calls.updates.filter((u) => u.table === "webhookEvents").pop()!;
      expect(logUpdate.set.status).toBe("processed");
    });

    it("blocks re-grant when a creditTransactions row already exists for the stripeSessionId", async () => {
      const { db, calls } = makeDb({
        // guard lookup finds an earlier purchase transaction for this session
        selectRows: () => [{ id: 55 }],
      });

      const result = await processStripeEvent(
        checkoutEvent("evt_co_2", "cs_existing"),
        db
      );

      expect(result).toBe("processed");
      expect(addCredits).not.toHaveBeenCalled();
      expect(createNotification).not.toHaveBeenCalled();
      const logUpdate = calls.updates.filter((u) => u.table === "webhookEvents").pop()!;
      expect(logUpdate.set.summary).toContain("already granted");
    });
  });

  // ─── 1b. Pricing-page credit packs (metadata.pack_id) ─────────────────
  // pricing.purchaseCredits is what the /pricing, /uncensored and Studio buy
  // buttons call. On 2026-10-31 its first paying customer was charged $4.99
  // and granted nothing because this handler only understood package_id.
  describe("pricing-page credit packs (metadata.pack_id)", () => {
    // `charged` is what Stripe's own receipt says the line cost; it defaults to
    // the pack's real price.
    const packEvent = (id: string, sessionId: string, pack: (typeof CREDIT_PACKS)[number], charged: number = pack.price) => {
      const userId = 742;
      const metadata = creditPackCheckoutMetadata(userId, pack);
      checkoutRetrieve.mockResolvedValueOnce({
        id: sessionId, mode: "payment", status: "complete", payment_status: "paid", currency: "usd",
        amount_subtotal: charged, amount_total: charged, total_details: { amount_discount: 0 },
        payment_intent: "pi_pack", metadata,
        line_items: { has_more: false, data: [{ quantity: 1, price: { unit_amount: charged, currency: "usd" } }] },
      });
      return makeEvent(id, "checkout.session.completed", {
        id: sessionId, payment_intent: "pi_pack", mode: "payment", payment_status: "paid",
        currency: "usd", amount_total: pack.price, metadata,
      });
    };

    it.each(CREDIT_PACKS.map((p) => [p.id, p] as const))(
      "grants %s exactly as the checkout creator tagged it",
      async (_id, pack) => {
        const { db, calls } = makeDb({ selectRows: () => [] });
        expect(await processStripeEvent(packEvent(`evt_${pack.id}`, `cs_${pack.id}`, pack), db)).toBe("processed");
        expect(addCredits).toHaveBeenCalledTimes(1);
        expect(addCredits).toHaveBeenCalledWith(
          742, pack.credits, `Purchased ${pack.id} pack (${pack.credits} credits)`, `cs_${pack.id}`, "pi_pack",
        );
        expect(calls.updates.filter((u) => u.table === "webhookEvents").pop()!.set.status).toBe("processed");
      },
    );

    it("re-drives an event whose first delivery failed (claim row already exists)", async () => {
      const { db } = makeDb({ claimRows: [], selectRows: () => [] });
      expect(await processStripeEvent(packEvent("evt_retry", "cs_retry", CREDIT_PACKS[0]), db)).toBe("processed");
      expect(addCredits).toHaveBeenCalledTimes(1);
    });

    it("does not re-grant a pack session that already has a purchase row", async () => {
      const { db } = makeDb({ claimRows: [], selectRows: () => [{ id: 55 }] });
      expect(await processStripeEvent(packEvent("evt_again", "cs_again", CREDIT_PACKS[0]), db)).toBe("processed");
      expect(addCredits).not.toHaveBeenCalled();
    });

    it("refuses a pack_id session whose credits do not match the pack", async () => {
      const { db } = makeDb();
      const event = packEvent("evt_inflated", "cs_inflated", CREDIT_PACKS[0]);
      event.data.object.metadata = { ...event.data.object.metadata, credits: "25000" };
      await expect(processStripeEvent(event, db)).rejects.toThrow("valid USD package checkout");
      expect(addCredits).not.toHaveBeenCalled();
    });

    it("refuses a pack_id session charged less than the pack price without a Stripe discount", async () => {
      const { db } = makeDb();
      const pack = CREDIT_PACKS[1];
      const event = packEvent("evt_cheap", "cs_cheap", pack, 499);
      event.data.object.amount_total = 499;
      await expect(processStripeEvent(event, db)).rejects.toThrow("does not match");
      expect(addCredits).not.toHaveBeenCalled();
    });

    it("refuses an unknown pack id", async () => {
      const { db } = makeDb();
      const event = makeEvent("evt_unknown", "checkout.session.completed", {
        id: "cs_unknown", payment_intent: "pi_x", mode: "payment", payment_status: "paid", currency: "usd",
        amount_total: 499, metadata: { user_id: "742", pack_id: "pack-9999999", credits: "9999999", type: "credit_pack" },
      });
      await expect(processStripeEvent(event, db)).rejects.toThrow("valid USD package checkout");
      expect(addCredits).not.toHaveBeenCalled();
    });
  });

  // Everything a one-time checkout can sell, pushed through the handler: the
  // four credit packs and the three pass bundles. Asserts the ENTITLEMENT the
  // buyer was sold (credits granted; for a pass, that pass unlocked for that
  // buyer from that checkout), not just that the event was accepted.
  describe("every purchasable one-time item is granted exactly as sold", () => {
    const BUYER = 742;
    const UNTIL = new Date("2027-01-07T12:00:00.000Z");
    const purchaseEvent = (
      id: string,
      sessionId: string,
      item: OneTimePurchase,
      over: { charged?: number; discount?: number } = {},
    ) => {
      const charged = over.charged ?? item.price;
      const discount = over.discount ?? 0;
      const metadata = creditPackCheckoutMetadata(BUYER, item);
      checkoutRetrieve.mockResolvedValueOnce({
        id: sessionId, mode: "payment", status: "complete", payment_status: "paid", currency: "usd",
        amount_subtotal: charged, amount_total: charged - discount, total_details: { amount_discount: discount },
        payment_intent: `pi_${item.id}`, metadata,
        line_items: { has_more: false, data: [{ quantity: 1, price: { unit_amount: charged, currency: "usd" } }] },
      });
      return makeEvent(id, "checkout.session.completed", {
        id: sessionId, payment_intent: `pi_${item.id}`, mode: "payment", payment_status: "paid",
        currency: "usd", amount_total: charged - discount, metadata,
      });
    };
    const bundleFor = (planId: string) => ONE_TIME_PURCHASES.find((p) => p.passPlanId === planId)!;

    beforeEach(() => {
      vi.mocked(activatePurchasedPass).mockResolvedValue({
        status: "activated", until: UNTIL, balance: 100, email: "buyer@example.com",
      });
    });

    it("covers the four packs and the three passes", () => {
      expect(ONE_TIME_PURCHASES.map((p) => p.id)).toEqual([
        "pack-500", "pack-2500", "pack-7500", "pack-25000", "pass-day", "pass-week", "pass-30d",
      ]);
    });

    it.each(ONE_TIME_PURCHASES.map((p) => [p.id, p] as const))(
      "%s: grants its credits once, and unlocks its pass if it is one",
      async (_id, item) => {
        const { db, calls } = makeDb({ selectRows: () => [] });
        const sessionId = `cs_${item.id}`;
        expect(await processStripeEvent(purchaseEvent(`evt_${item.id}`, sessionId, item), db)).toBe("processed");

        expect(addCredits).toHaveBeenCalledTimes(1);
        expect(addCredits).toHaveBeenCalledWith(
          BUYER, item.credits, `Purchased ${item.id} pack (${item.credits} credits)`, sessionId, `pi_${item.id}`,
        );

        const plan = getPlanForPassBundle(item.id);
        if (item.passPlanId) {
          expect(plan).toBeDefined();
          expect(activatePurchasedPass).toHaveBeenCalledTimes(1);
          expect(activatePurchasedPass).toHaveBeenCalledWith({ userId: BUYER, sessionId, plan });
          // The pass that was unlocked is the one whose price was charged.
          expect(Math.round(plan!.priceUsd * 100)).toBe(item.price);
          expect(plan!.creditPrice).toBeLessThanOrEqual(item.credits);
          expect(sendPassActivatedEmail).toHaveBeenCalledWith(
            expect.objectContaining({ to: "buyer@example.com", plan, until: UNTIL }),
          );
          expect(vi.mocked(sendPassActivatedEmail).mock.calls[0][0].creditsNote).toContain(
            `${(item.credits - plan!.creditPrice).toLocaleString("en-US")} credits`,
          );
        } else {
          expect(plan).toBeUndefined();
          expect(activatePurchasedPass).not.toHaveBeenCalled();
          expect(sendPassActivatedEmail).not.toHaveBeenCalled();
        }
        const logged = calls.updates.filter((u) => u.table === "webhookEvents").pop()!.set;
        expect(logged.status).toBe("processed");
        if (item.passPlanId) expect(logged.summary).toContain(`${plan!.label} unlocked until ${UNTIL.toISOString()}`);
      },
    );

    it.each(UNCENSORED_PLANS.map((p) => [p.label, p] as const))(
      "%s: a redelivery after the credits were granted still unlocks the pass, and grants nothing twice",
      async (_label, plan) => {
        // First delivery granted the bundle, then died before the unlock.
        const { db } = makeDb({ claimRows: [], selectRows: () => [{ id: 55 }] });
        const item = bundleFor(plan.id);
        expect(await processStripeEvent(purchaseEvent("evt_redo", "cs_redo", item), db)).toBe("processed");
        expect(addCredits).not.toHaveBeenCalled();
        expect(activatePurchasedPass).toHaveBeenCalledWith({ userId: BUYER, sessionId: "cs_redo", plan });
      },
    );

    it("a pass already unlocked for the checkout is not unlocked or e-mailed again", async () => {
      vi.mocked(activatePurchasedPass).mockResolvedValue({ status: "duplicate" });
      const { db, calls } = makeDb({ claimRows: [], selectRows: () => [{ id: 55 }] });
      expect(await processStripeEvent(purchaseEvent("evt_dup", "cs_dup", bundleFor("uncensored-week")), db)).toBe("processed");
      expect(sendPassActivatedEmail).not.toHaveBeenCalled();
      expect(calls.updates.filter((u) => u.table === "webhookEvents").pop()!.set.summary).toContain("already unlocked");
    });

    it("an unlock that fails makes the event fail, so Stripe redelivers it", async () => {
      vi.mocked(activatePurchasedPass).mockRejectedValue(new Error("connection reset"));
      const { db, calls } = makeDb({ selectRows: () => [] });
      await expect(
        processStripeEvent(purchaseEvent("evt_boom", "cs_boom", bundleFor("uncensored-30d")), db),
      ).rejects.toThrow("connection reset");
      expect(calls.updates.filter((u) => u.table === "webhookEvents").pop()!.set.status).toBe("failed");
    });

    it("a wallet that cannot cover the pass keeps the purchased credits and raises an alert", async () => {
      vi.mocked(activatePurchasedPass).mockResolvedValue({ status: "insufficient" });
      const { db, calls } = makeDb({ selectRows: () => [] });
      const item = bundleFor("uncensored-day");
      expect(await processStripeEvent(purchaseEvent("evt_low", "cs_low", item), db)).toBe("processed");
      expect(addCredits).toHaveBeenCalledTimes(1);
      expect(sendPassActivatedEmail).not.toHaveBeenCalled();
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(calls.updates.filter((u) => u.table === "webhookEvents").pop()!.set.summary).toContain("NOT unlocked");
    });

    it.each(UNCENSORED_PLANS.map((p) => [p.label, p] as const))(
      "%s: a checkout charged anything but the pass price grants nothing and unlocks nothing",
      async (_label, plan) => {
        const { db } = makeDb();
        const item = bundleFor(plan.id);
        // Stripe's own receipt says the line cost a dollar less than the pass.
        const event = purchaseEvent("evt_under", "cs_under", item, { charged: item.price - 100 });
        await expect(processStripeEvent(event, db)).rejects.toThrow("does not match");
        expect(addCredits).not.toHaveBeenCalled();
        expect(activatePurchasedPass).not.toHaveBeenCalled();
      },
    );

    it("a Week Pass price cannot buy the 30-Day bundle", async () => {
      const { db } = makeDb();
      const week = bundleFor("uncensored-week");
      const month = bundleFor("uncensored-30d");
      // Metadata claims the 30-day bundle; the money that moved is the week price.
      const event = purchaseEvent("evt_swap", "cs_swap", month, { charged: week.price });
      await expect(processStripeEvent(event, db)).rejects.toThrow("does not match");
      expect(addCredits).not.toHaveBeenCalled();
      expect(activatePurchasedPass).not.toHaveBeenCalled();
    });

    it("a Stripe promotion code on a pass still unlocks the pass", async () => {
      const { db } = makeDb({ selectRows: () => [] });
      const item = bundleFor("uncensored-week");
      const event = purchaseEvent("evt_promo", "cs_promo", item, { discount: 300 });
      expect(await processStripeEvent(event, db)).toBe("processed");
      expect(addCredits).toHaveBeenCalledWith(BUYER, item.credits, expect.any(String), "cs_promo", `pi_${item.id}`);
      expect(activatePurchasedPass).toHaveBeenCalledTimes(1);
    });
  });

  // ─── 2. Refund clawback deltas ────────────────────────────────────────
  describe("authoritative package checkout validation",()=>{
    it("honors a Stripe-applied promotion against the original package price",async()=>{
      const {db}=makeDb();
      const receipt=await checkoutRetrieve("cs_discount");
      checkoutRetrieve.mockResolvedValueOnce({...receipt,amount_total:399,total_details:{amount_discount:100}});
      const event=checkoutEvent("evt_discount","cs_discount");event.data.object.amount_total=399;
      expect(await processStripeEvent(event,db)).toBe("processed");
      expect(addCredits).toHaveBeenCalledWith(7,100,expect.any(String),"cs_discount","pi_new");
    });
    it("refuses a mismatched original line price even when the session metadata claims a valid pack",async()=>{
      const {db}=makeDb();const receipt=await checkoutRetrieve("cs_bad_price");
      checkoutRetrieve.mockResolvedValueOnce({...receipt,line_items:{has_more:false,data:[{quantity:1,price:{unit_amount:99,currency:"usd"}}]}});
      await expect(processStripeEvent(checkoutEvent("evt_bad_price","cs_bad_price"),db)).rejects.toThrow("does not match");
      expect(addCredits).not.toHaveBeenCalled();
    });
  });

  describe("charge.refunded atomic settlement", () => {
    it("settles the counter, purchased bucket and immutable refund ledger in one statement", async () => {
      const {db,calls} = makeDb({selectRows:()=>[PURCHASE]});
      db.execute.mockResolvedValue([{delta:50}]);
      expect(await processStripeEvent(refundEvent("evt_atomic",5000),db)).toBe("processed");
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(calls.updates.every(u=>u.table==="webhookEvents")).toBe(true);
      expect(createNotification).toHaveBeenCalledWith(42,"payment","Refund Processed",expect.any(String),expect.objectContaining({creditsRemoved:50}));
    });
    it("propagates a ledger failure and retains a failed event for reconciliation", async()=>{
      const {db,calls} = makeDb({selectRows:()=>[PURCHASE]});
      db.execute.mockRejectedValue(new Error("ledger fault"));
      await expect(processStripeEvent(refundEvent("evt_fault",5000),db)).rejects.toThrow("ledger fault");
      expect(calls.updates.at(-1)?.set.status).toBe("failed");
    });
  });

  describe("charge.dispute", () => {
    const disputeCreatedEvent = () =>
      makeEvent("evt_dp_1", "charge.dispute.created", {
        id: "dp_1",
        amount: 10000,
        reason: "fraudulent",
        payment_intent: "pi_1",
        charge: { id: "ch_1", amount: 10000 },
      });

    it("charge.dispute.created claws the disputed amount and notifies the user", async () => {
      const { db, calls } = makeDb({ selectRows: () => [PURCHASE] });

      const result = await processStripeEvent(disputeCreatedEvent(), db);

      expect(result).toBe("processed");
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(calls.updates.every(u=>u.table==="webhookEvents")).toBe(true);
      expect(createNotification).toHaveBeenCalledWith(
        42,
        "payment",
        "Payment Disputed",
        expect.any(String),
        expect.objectContaining({ disputeId: "dp_1", creditsRemoved: 100 })
      );
    });

    it("charge.dispute.closed restores exactly what the dispute clawed when won", async () => {
      const { db, calls } = makeDb({
        selectRows: (table, idx) => {
          if (table !== "creditTransactions") return [];
          // 0: purchase lookup, 1: this dispute's clawback rows, 2: counter read
          if (idx === 0) return [PURCHASE];
          if (idx === 1) return [{ amount: -100 }];
          return [{ clawedBackCredits: 100 }];
        },
      });

      const result = await processStripeEvent(
        makeEvent("evt_dp_closed_won", "charge.dispute.closed", {
          id: "dp_1",
          status: "won",
          payment_intent: "pi_1",
          charge: { id: "ch_1" },
        }),
        db
      );

      expect(result).toBe("processed");
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(calls.updates.every(u=>u.table==="webhookEvents")).toBe(true);
      expect(createNotification).toHaveBeenCalledWith(
        42,
        "payment",
        "Dispute Resolved in Your Favor",
        expect.any(String),
        expect.objectContaining({ disputeId: "dp_1", creditsRestored: 100 })
      );
    });

    it("charge.dispute.closed is a no-op when won but the dispute never clawed anything", async () => {
      const { db, calls } = makeDb({
        selectRows: (table, idx) => {
          if (table !== "creditTransactions") return [];
          if (idx === 0) return [PURCHASE];
          return []; // no clawback ledger rows for this dispute
        },
      });

      const result = await processStripeEvent(
        makeEvent("evt_dp_closed_nowon", "charge.dispute.closed", {
          id: "dp_1",
          status: "won",
          payment_intent: "pi_1",
          charge: { id: "ch_1" },
        }),
        db
      );

      expect(result).toBe("ignored");
      expect(calls.updates.some((u) => u.table === "creditBalances")).toBe(false);
      expect(
        calls.inserts.some((i) => i.table === "creditTransactions")
      ).toBe(false);
      expect(createNotification).not.toHaveBeenCalled();
    });

    it("charge.dispute.closed is a no-op when the dispute is lost", async () => {
      const { db, calls } = makeDb({
        selectRows: (table, idx) => {
          if (table !== "creditTransactions") return [];
          if (idx === 0) return [PURCHASE];
          return [{ amount: -100 }];
        },
      });

      const result = await processStripeEvent(
        makeEvent("evt_dp_closed_lost", "charge.dispute.closed", {
          id: "dp_1",
          status: "lost",
          payment_intent: "pi_1",
          charge: { id: "ch_1" },
        }),
        db
      );

      expect(result).toBe("ignored");
      expect(calls.updates.every((u) => u.table === "webhookEvents")).toBe(true);
      expect(
        calls.inserts.every((i) => i.table === "webhookEvents")
      ).toBe(true);
      expect(createNotification).not.toHaveBeenCalled();
    });
  });
});
