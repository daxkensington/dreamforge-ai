import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";

// ─── Mocks ──────────────────────────────────────────────────────────────────
const dbState: { user: any; inserted: any[]; updated: any[]; creditBalance: number; failPassWrite: boolean } = {
  user: null,
  inserted: [],
  updated: [],
  creditBalance: 600,
  failPassWrite: false,
};

vi.mock("./db", () => ({
  getDb: vi.fn(async () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (dbState.user ? [dbState.user] : []) }) }) }),
    update: () => ({
      set: (s: any) => ({
        // Awaited directly by most callers; the pass unlock chains .returning().
        where: () => ({
          then: (resolve: any, reject: any) => { dbState.updated.push(s); return Promise.resolve().then(resolve, reject); },
          returning: async () => {
            if (dbState.failPassWrite) throw new Error("connection reset");
            dbState.updated.push(s);
            return [{ until: new Date(Date.now() + 864e5) }];
          },
        }),
      }),
    }),
    insert: () => ({ values: async (v: any) => { dbState.inserted.push(v); } }),
  })),
}));

vi.mock("./stripe", () => ({
  getOrCreateBalance: vi.fn(async () => ({ balance: dbState.creditBalance })),
  deductCredits: vi.fn(async (_userId: number, cost: number) => {
    if (dbState.creditBalance < cost) {
      return { success: false, balance: dbState.creditBalance, needed: cost };
    }
    dbState.creditBalance -= cost;
    return { success: true, balance: dbState.creditBalance, needed: cost };
  }),
  refundCredits: vi.fn(async (_userId: number, amount: number) => { dbState.creditBalance += amount; }),
}));

import { uncensoredRouter } from "./routers/uncensored";
import { refundCredits } from "./stripe";
import { verifyBTCPayWebhook, isCryptoCheckoutEnabled, UNCENSORED_PLAN } from "./_core/btcpay";
import { POST as btcpayWebhookPost } from "../app/api/webhooks/btcpay/route";
import { getDb } from "./db";

const ctx = (overrides?: any) => ({ user: { id: 7, email: "u@x.com" }, session: null, ...overrides });

describe("uncensored.status", () => {
  beforeEach(() => { dbState.user = null; dbState.inserted = []; dbState.updated = []; dbState.creditBalance = 600; vi.clearAllMocks(); });

  it("reports inactive when no entitlement", async () => {
    dbState.user = { uncensoredUntil: null, ageConfirmedAt: null };
    const res = await uncensoredRouter.createCaller(ctx()).status();
    expect(res.active).toBe(false);
    expect(res.ageConfirmed).toBe(false);
    expect(res.plan.id).toBe(UNCENSORED_PLAN.id);
    expect(res.available).toBe(false);
    expect(res.creditBalance).toBe(600);
  });

  it("reports active when entitlement is in the future", async () => {
    dbState.user = { uncensoredUntil: new Date(Date.now() + 864e5), ageConfirmedAt: new Date() };
    const res = await uncensoredRouter.createCaller(ctx()).status();
    expect(res.active).toBe(true);
    expect(res.ageConfirmed).toBe(true);
  });

  it("reports inactive when entitlement has expired", async () => {
    dbState.user = { uncensoredUntil: new Date(Date.now() - 1000), ageConfirmedAt: new Date() };
    const res = await uncensoredRouter.createCaller(ctx()).status();
    expect(res.active).toBe(false);
  });
});

describe("uncensored.createCheckout", () => {
  beforeEach(() => {
    dbState.inserted = [];
    vi.clearAllMocks();
  });

  it.each([undefined, { planId: "uncensored-day" }])("refuses new invoices from older clients", async (input) => {
    await expect(uncensoredRouter.createCaller(ctx()).createCheckout(input)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("unlock with credits"),
    });
    expect(getDb).not.toHaveBeenCalled();
    expect(dbState.inserted).toHaveLength(0);
  });
});

describe("uncensored.unlockWithCredits", () => {
  beforeEach(() => { dbState.user = null; dbState.inserted = []; dbState.updated = []; dbState.creditBalance = 600; dbState.failPassWrite = false; vi.clearAllMocks(); });

  it("blocks credit unlock until age is confirmed", async () => {
    dbState.user = { uncensoredUntil: null, ageConfirmedAt: null };
    await expect(uncensoredRouter.createCaller(ctx()).unlockWithCredits({ planId: "uncensored-day" })).rejects.toThrow(/age/i);
    expect(dbState.updated).toHaveLength(0);
  });

  it("unlocks Day Pass for 400 credits and extends uncensoredUntil", async () => {
    dbState.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    const res = await uncensoredRouter.createCaller(ctx()).unlockWithCredits({ planId: "uncensored-day" });
    expect(res.ok).toBe(true);
    expect(res.creditsSpent).toBe(400);
    expect(res.creditsRemaining).toBe(200);
    expect(res.until).toBeInstanceOf(Date);
    // The extension is written as SQL on the stored value, not a JS date
    // computed from an earlier read.
    expect(dbState.updated).toHaveLength(1);
    expect(dbState.updated[0].uncensoredUntil).toBeDefined();
    expect(dbState.updated[0].uncensoredUntil).not.toBeInstanceOf(Date);
    expect(refundCredits).not.toHaveBeenCalled();
  });

  it("returns the credits when the pass cannot be written", async () => {
    dbState.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    dbState.failPassWrite = true;
    await expect(uncensoredRouter.createCaller(ctx()).unlockWithCredits({ planId: "uncensored-day" }))
      .rejects.toThrow(/credits were returned/i);
    expect(refundCredits).toHaveBeenCalledTimes(1);
    expect(vi.mocked(refundCredits).mock.calls[0].slice(0, 2)).toEqual([7, 400]);
    expect(dbState.creditBalance).toBe(600);
    expect(dbState.updated).toHaveLength(0);
  });

  it("rejects when user has insufficient credits", async () => {
    dbState.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    dbState.creditBalance = 40;
    await expect(uncensoredRouter.createCaller(ctx()).unlockWithCredits({ planId: "uncensored-day" })).rejects.toThrow(/Not enough credits/i);
    expect(dbState.updated).toHaveLength(0);
  });
});

describe("uncensored.enhancePrompt", () => {
  it("enriches a short prompt with studio camera and lighting cues", async () => {
    const res = await uncensoredRouter.createCaller(ctx()).enhancePrompt({
      prompt: "woman in crimson silk dress on hotel balcony",
      style: "realistic",
    });
    expect(res.prompt).toContain("woman in crimson silk dress on hotel balcony");
    expect(res.prompt).toContain("85mm");
  });
});

describe("verifyBTCPayWebhook", () => {
  const secret = "test-webhook-secret";
  beforeEach(() => { process.env.BTCPAY_WEBHOOK_SECRET = secret; });

  const sign = (body: string) => "sha256=" + crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(body).digest("hex");

  it("accepts a correctly signed body", () => {
    const body = JSON.stringify({ type: "InvoiceSettled", invoiceId: "inv_123" });
    expect(verifyBTCPayWebhook(body, sign(body))).toBe(true);
  });

  it("rejects a tampered body", () => {
    const body = JSON.stringify({ type: "InvoiceSettled", invoiceId: "inv_123" });
    const sig = sign(body);
    expect(verifyBTCPayWebhook(JSON.stringify({ type: "InvoiceSettled", invoiceId: "inv_OTHER" }), sig)).toBe(false);
  });

  it("rejects a malformed signature header without throwing", () => {
    const body = "{}";
    expect(verifyBTCPayWebhook(body, "sha256=zzz")).toBe(false);
    expect(verifyBTCPayWebhook(body, "garbage")).toBe(false);
  });

  it("rejects when no secret is configured", () => {
    delete process.env.BTCPAY_WEBHOOK_SECRET;
    expect(verifyBTCPayWebhook("{}", "sha256=abc")).toBe(false);
  });
});

describe("CRYPTO_CHECKOUT_ENABLED fail-closed off-switch", () => {
  const prevFlag = process.env.CRYPTO_CHECKOUT_ENABLED;
  beforeEach(() => {
    delete process.env.CRYPTO_CHECKOUT_ENABLED;
  });
  afterEach(() => {
    if (prevFlag === undefined) delete process.env.CRYPTO_CHECKOUT_ENABLED;
    else process.env.CRYPTO_CHECKOUT_ENABLED = prevFlag;
  });

  it("defaults to disabled (fail-closed) unless explicitly 'true'", () => {
    expect(isCryptoCheckoutEnabled()).toBe(false);
    process.env.CRYPTO_CHECKOUT_ENABLED = "false";
    expect(isCryptoCheckoutEnabled()).toBe(false);
    process.env.CRYPTO_CHECKOUT_ENABLED = "1";
    expect(isCryptoCheckoutEnabled()).toBe(false);
    process.env.CRYPTO_CHECKOUT_ENABLED = "true";
    expect(isCryptoCheckoutEnabled()).toBe(true);
    process.env.CRYPTO_CHECKOUT_ENABLED = " TRUE ";
    expect(isCryptoCheckoutEnabled()).toBe(true);
  });

  it("fails closed with HTTP 503 on POST /api/webhooks/btcpay when disabled", async () => {
    delete process.env.CRYPTO_CHECKOUT_ENABLED;
    const req = new Request("https://dreamforgex.ai/api/webhooks/btcpay", {
      method: "POST",
      headers: { "btcpay-sig": "sha256=deadbeef" },
      body: JSON.stringify({ type: "InvoiceSettled", invoiceId: "inv_123" }),
    });
    const res = await btcpayWebhookPost(req as any);
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toMatch(/disabled/i);
  });
});
