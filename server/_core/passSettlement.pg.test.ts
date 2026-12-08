/**
 * A pass bought by card, settled against real PostgreSQL.
 *
 * Runs the real Stripe webhook handler, the real credit grant and the real
 * pass unlock, and asserts what the buyer ends up holding: the pass expiry on
 * their account and the credits in their wallet. A 200 from the webhook proves
 * nothing: on 2026-10-31 this product's first paying customer was charged and
 * granted nothing by a handler that returned success.
 *
 * Skipped without DREAMFORGE_BILLING_TEST_DATABASE_URL (CI provides it).
 */
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as any, receipts: new Map<string, any>() }));
vi.mock("stripe", () => ({
  default: class StripeFixture {
    checkout = {
      sessions: {
        retrieve: async (id: string) => {
          const receipt = state.receipts.get(id);
          if (!receipt) throw new Error(`No such checkout session: ${id}`);
          return receipt;
        },
      },
    };
  },
}));
vi.mock("../db", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getDb: async () => state.db,
}));
vi.mock("../routersPhase15", () => ({ createNotification: vi.fn(async () => {}) }));
vi.mock("./uncensoredEmail", () => ({ sendPassActivatedEmail: vi.fn(async () => true) }));

import { addCredits } from "../stripe";
import { processStripeEvent } from "../../app/api/webhooks/stripe/handler";
import { activatePurchasedPass, passUnlockReceiptKey } from "./passSettlement";
import { sendPassActivatedEmail } from "./uncensoredEmail";
import { CREDIT_PACKS, creditPackCheckoutMetadata, resolveOneTimePurchase } from "../../shared/creditCosts";
import { UNCENSORED_PLANS, getUncensoredPlanById, passSpareCredits, type UncensoredPlan } from "../../shared/uncensoredPlans";

const url = process.env.DREAMFORGE_BILLING_TEST_DATABASE_URL;
if (url) {
  const t = new URL(url);
  if (t.hostname !== "127.0.0.1" || t.port !== "55439" || t.pathname !== "/dreamforge_billing_qa" || t.username !== "dreamforge_qa") {
    throw new Error("Owned loopback fixture required.");
  }
}
const suite = url ? describe : describe.skip;

suite("a pass bought by card is unlocked by the webhook (isolated PostgreSQL)", () => {
  const schema = "pass_settlement_qa";
  const BUYER = 1;
  const admin = postgres(url!, { max: 1, prepare: false, onnotice: () => {} });
  const pg = postgres(url!, { max: 12, prepare: false, connection: { options: `-c search_path=${schema}` }, onnotice: () => {} });
  const dialect = new PgDialect();
  const execute = async (query: SQL) => {
    const q = dialect.sqlToQuery(query);
    return pg.unsafe(q.sql, q.params.map((p) => (p instanceof Date ? p.toISOString() : p)) as any[]);
  };
  const realExecute = (query: SQL) => ({ query, then: (resolve: any, reject: any) => execute(query).then(resolve, reject) });

  beforeAll(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_mocked_fixture_only";
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    for (const migration of ["0000_old_stardust", "0003_naive_jack_flag", "0007_uncensored_tier", "0011_webhook_idempotency_clawback", "0014_generation_requests", "0015_wallet_periods_batch_requests"]) {
      const body = (await readFile(new URL(`../../drizzle/${migration}.sql`, import.meta.url), "utf8")).replaceAll('"public".', `"${schema}".`);
      for (const query of body.split("--> statement-breakpoint")) if (query.trim()) await pg.unsafe(query).simple();
    }
    const orm = drizzle(pg);
    state.db = {
      select: orm.select.bind(orm),
      update: orm.update.bind(orm),
      insert: orm.insert.bind(orm),
      delete: orm.delete.bind(orm),
      execute: realExecute,
    };
  }, 30000);

  beforeEach(async () => {
    vi.clearAllMocks();
    state.receipts.clear();
    state.db.execute = realExecute;
    await pg.unsafe(`TRUNCATE "creditTransactions", "webhookEvents", "creditBalances", users RESTART IDENTITY CASCADE`).simple();
    // A new account: signed up, confirmed 18+, never held a pass, empty wallet.
    await pg`INSERT INTO users (id, "openId", email, "ageConfirmedAt") VALUES (${BUYER}, 'qa-buyer', 'buyer@example.invalid', now())`;
    await pg`INSERT INTO "creditBalances" ("userId", balance, "bonusCredits", "walletAccountingVersion", "lastResetAt") VALUES (${BUYER}, 0, 0, 1, now())`;
  });

  afterAll(async () => {
    await pg.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  /** A paid checkout for `packId`, exactly as pricing.purchaseCredits tags it and Stripe reports it. */
  function paidCheckout(eventId: string, sessionId: string, packId: string, type = "checkout.session.completed") {
    const item = resolveOneTimePurchase(packId)!;
    const metadata = creditPackCheckoutMetadata(BUYER, item);
    const paymentIntent = `pi_${sessionId}`;
    state.receipts.set(sessionId, {
      id: sessionId, mode: "payment", status: "complete", payment_status: "paid", currency: "usd",
      amount_subtotal: item.price, amount_total: item.price, total_details: { amount_discount: 0 },
      payment_intent: paymentIntent, metadata,
      line_items: { has_more: false, data: [{ quantity: 1, price: { unit_amount: item.price, currency: "usd" } }] },
    });
    return {
      id: eventId, type,
      data: { object: { id: sessionId, mode: "payment", payment_status: "paid", currency: "usd", amount_total: item.price, payment_intent: paymentIntent, metadata } },
    } as any;
  }
  const buyPass = (eventId: string, sessionId: string, plan: UncensoredPlan, type?: string) =>
    paidCheckout(eventId, sessionId, plan.creditPackId, type);

  async function wallet() {
    const [row] = await pg`SELECT balance, "bonusCredits", "lifetimeSpent" FROM "creditBalances" WHERE "userId" = ${BUYER}`;
    return { balance: Number(row.balance), bonusCredits: Number(row.bonusCredits), lifetimeSpent: Number(row.lifetimeSpent) };
  }
  /** Days of pass the buyer holds from now, or null when they hold none. */
  async function passDays(): Promise<number | null> {
    const [row] = await pg`SELECT EXTRACT(EPOCH FROM ("uncensoredUntil" - now())) AS secs FROM users WHERE id = ${BUYER}`;
    return row.secs === null ? null : Number(row.secs) / 86400;
  }
  async function ledger() {
    const rows = await pg`SELECT amount, "txType" AS type, "stripeSessionId" AS session, "txMetadata" AS meta FROM "creditTransactions" WHERE "userId" = ${BUYER} ORDER BY id`;
    return rows.map((r) => ({ amount: Number(r.amount), type: r.type as string, session: r.session as string | null, meta: (r.meta ?? {}) as Record<string, unknown> }));
  }
  const receipts = async (key: string) => Number((await pg`SELECT count(*) AS n FROM "webhookEvents" WHERE "eventId" = ${key}`)[0].n);
  const TWO_HOURS = 2 / 24;

  it.each(UNCENSORED_PLANS.map((p) => [p.label, p] as const))(
    "%s: one payment leaves the buyer holding that pass and the spare credits",
    async (_label, plan) => {
      expect(await passDays()).toBeNull();
      const sessionId = `cs_${plan.id}`;
      expect(await processStripeEvent(buyPass(`evt_${plan.id}`, sessionId, plan), state.db)).toBe("processed");

      // The entitlement: a pass for exactly the days that were sold.
      const days = await passDays();
      expect(days).not.toBeNull();
      expect(Math.abs(days! - plan.durationDays)).toBeLessThan(TWO_HOURS);

      // The wallet: the bundle arrived, the pass was paid from it, the rest is theirs.
      expect(await wallet()).toEqual({
        balance: passSpareCredits(plan),
        bonusCredits: passSpareCredits(plan),
        lifetimeSpent: plan.creditPrice,
      });

      // The ledger tells the same story: one purchase, one pass unlock.
      const rows = await ledger();
      expect(rows.map((r) => [r.type, r.amount])).toEqual([
        ["purchase", plan.creditPackTotalCredits],
        ["usage", -plan.creditPrice],
      ]);
      expect(rows[0].session).toBe(sessionId);
      expect(rows[1].meta).toMatchObject({
        uncensoredPass: true, planId: plan.id, durationDays: plan.durationDays, stripeSessionId: sessionId,
        purchasedCreditsDebited: plan.creditPrice,
      });
      expect(await receipts(`credit-pack:${sessionId}`)).toBe(1);
      expect(await receipts(passUnlockReceiptKey(sessionId))).toBe(1);
      expect(sendPassActivatedEmail).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendPassActivatedEmail).mock.calls[0][0]).toMatchObject({ to: "buyer@example.invalid", plan });
    },
  );

  it.each(CREDIT_PACKS.map((p) => [p.id, p] as const))(
    "%s: a plain credit pack grants its credits and no pass",
    async (_id, pack) => {
      expect(await processStripeEvent(paidCheckout(`evt_${pack.id}`, `cs_${pack.id}`, pack.id), state.db)).toBe("processed");
      expect(await wallet()).toEqual({ balance: pack.credits, bonusCredits: pack.credits, lifetimeSpent: 0 });
      expect(await passDays()).toBeNull();
      expect((await ledger()).map((r) => [r.type, r.amount])).toEqual([["purchase", pack.credits]]);
      expect(sendPassActivatedEmail).not.toHaveBeenCalled();
    },
  );

  it("redelivered and duplicated events neither grant twice nor unlock twice", async () => {
    const plan = getUncensoredPlanById("uncensored-week");
    const first = buyPass("evt_first", "cs_once", plan);
    await processStripeEvent(first, state.db);
    await processStripeEvent(first, state.db);
    // Stripe can report the same session through a second event type.
    await processStripeEvent(buyPass("evt_async", "cs_once", plan, "checkout.session.async_payment_succeeded"), state.db);
    await Promise.all([processStripeEvent(first, state.db), processStripeEvent(first, state.db)]);

    expect(await wallet()).toEqual({ balance: 250, bonusCredits: 250, lifetimeSpent: 1200 });
    expect(Math.abs((await passDays())! - 7)).toBeLessThan(TWO_HOURS);
    expect((await ledger()).map((r) => [r.type, r.amount])).toEqual([["purchase", 1450], ["usage", -1200]]);
    expect(sendPassActivatedEmail).toHaveBeenCalledTimes(1);
  });

  it("an unlock that fails after the credits were granted is finished by the redelivery", async () => {
    const plan = getUncensoredPlanById("uncensored-30d");
    const event = buyPass("evt_flaky", "cs_flaky", plan);
    // The database drops the unlock statement once, after the grant committed.
    let failed = false;
    state.db.execute = (query: SQL) => {
      const text = dialect.sqlToQuery(query).sql;
      if (!failed && text.includes("internal.pass_unlock")) {
        failed = true;
        return { query, then: (_resolve: any, reject: any) => reject(new Error("connection reset by peer")) };
      }
      return realExecute(query);
    };

    await expect(processStripeEvent(event, state.db)).rejects.toThrow("connection reset by peer");
    // Paid, credits in the wallet, no pass yet, and the event is on record as failed so Stripe retries it.
    expect(await wallet()).toEqual({ balance: 2500, bonusCredits: 2500, lifetimeSpent: 0 });
    expect(await passDays()).toBeNull();
    expect((await pg`SELECT "webhookStatus" AS status FROM "webhookEvents" WHERE "eventId" = 'evt_flaky'`)[0].status).toBe("failed");

    expect(await processStripeEvent(event, state.db)).toBe("processed");
    expect(await wallet()).toEqual({ balance: 500, bonusCredits: 500, lifetimeSpent: 2000 });
    expect(Math.abs((await passDays())! - 30)).toBeLessThan(TWO_HOURS);
    expect((await ledger()).map((r) => [r.type, r.amount])).toEqual([["purchase", 2500], ["usage", -2000]]);
  });

  it("concurrent unlocks for one checkout spend the credits once and add the days once", async () => {
    const plan = getUncensoredPlanById("uncensored-day");
    // Enough credits that a double unlock would succeed if nothing stopped it.
    await addCredits(BUYER, 5000, "fixture", "cs_race", "pi_race");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => activatePurchasedPass({ userId: BUYER, sessionId: "cs_race", plan })),
    );
    expect(results.filter((r) => r.status === "activated")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(7);
    expect(await wallet()).toEqual({ balance: 4600, bonusCredits: 4600, lifetimeSpent: 400 });
    expect(Math.abs((await passDays())! - 1)).toBeLessThan(TWO_HOURS);
    expect(await receipts(passUnlockReceiptKey("cs_race"))).toBe(1);
  });

  it("buying again extends the pass the buyer already holds", async () => {
    await pg`UPDATE users SET "uncensoredUntil" = now() + interval '3 days' WHERE id = ${BUYER}`;
    await processStripeEvent(buyPass("evt_more", "cs_more", getUncensoredPlanById("uncensored-week")), state.db);
    expect(Math.abs((await passDays())! - 10)).toBeLessThan(TWO_HOURS);
    await processStripeEvent(buyPass("evt_day", "cs_day", getUncensoredPlanById("uncensored-day")), state.db);
    expect(Math.abs((await passDays())! - 11)).toBeLessThan(TWO_HOURS);
    // Spare credits from both purchases accumulate.
    expect(await wallet()).toEqual({ balance: 350, bonusCredits: 350, lifetimeSpent: 1600 });
  });

  it("an expired pass restarts from now, not from the old expiry", async () => {
    await pg`UPDATE users SET "uncensoredUntil" = now() - interval '40 days' WHERE id = ${BUYER}`;
    await processStripeEvent(buyPass("evt_back", "cs_back", getUncensoredPlanById("uncensored-day")), state.db);
    expect(Math.abs((await passDays())! - 1)).toBeLessThan(TWO_HOURS);
  });

  it("a wallet in debt keeps the purchased credits and gets no pass it could not pay for", async () => {
    // Below zero before the purchase (e.g. after a chargeback clawed credits back).
    await pg`UPDATE "creditBalances" SET balance = -300 WHERE "userId" = ${BUYER}`;
    const plan = getUncensoredPlanById("uncensored-day");
    expect(await processStripeEvent(buyPass("evt_debt", "cs_debt", plan), state.db)).toBe("processed");
    expect((await wallet()).balance).toBe(200);
    expect(await passDays()).toBeNull();
    expect((await ledger()).map((r) => [r.type, r.amount])).toEqual([["purchase", 500]]);
    expect(await receipts(passUnlockReceiptKey("cs_debt"))).toBe(0);
    expect(sendPassActivatedEmail).not.toHaveBeenCalled();
    expect((await pg`SELECT summary FROM "webhookEvents" WHERE "eventId" = 'evt_debt'`)[0].summary).toContain("NOT unlocked");
  });

  it("a deleted account is not handed a pass", async () => {
    await pg`UPDATE "creditBalances" SET balance = 5000 WHERE "userId" = ${BUYER}`;
    await pg`UPDATE users SET "loginMethod" = 'deleted' WHERE id = ${BUYER}`;
    const result = await activatePurchasedPass({ userId: BUYER, sessionId: "cs_gone", plan: getUncensoredPlanById("uncensored-day") });
    expect(result.status).toBe("insufficient");
    expect((await wallet()).balance).toBe(5000);
    expect(await passDays()).toBeNull();
  });
});
