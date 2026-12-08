/**
 * Uncensored Studio access through a paid plan, at the router: the same
 * procedures a pass holder calls, reached with a plan and no pass.
 *
 * The mocks below are the ones uncensoredFreePreview.test.ts uses.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state: {
  user: any;
  generation: any;
  byRequest: any[];
  created: any[];
  updated: { id: number; data: any }[];
  submitted: any[];
  collect: any;
  debited: number;
  claims: { set: any; where: any }[];
} = { user: null, generation: null, byRequest: [], created: [], updated: [], submitted: [], collect: null, debited: 0, claims: [] };

function rowsFor(table: any) {
  if (table && ("uncensoredUntil" in table || "ageConfirmedAt" in table)) return state.user ? [state.user] : [];
  return [];
}

function query(rows: any[]) {
  const q: any = {
    where: () => q,
    orderBy: () => q,
    limit: async () => rows,
    then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
  };
  return q;
}

vi.mock("./db", () => ({
  getDb: vi.fn(async () => ({
    select: () => ({ from: (table: any) => query(rowsFor(table)) }),
    update: () => ({
      set: (set: any) => ({
        where: (where: any) => {
          state.claims.push({ set, where });
          const p: any = Promise.resolve(undefined);
          p.returning = async () => [{ id: 1 }];
          return p;
        },
      }),
    }),
    insert: () => ({ values: () => ({ returning: async () => [{ id: 1 }] }) }),
  })),
  getGenerationById: vi.fn(async () => state.generation),
  findGenerationsByRequestId: vi.fn(async () => state.byRequest),
  createGeneration: vi.fn(async (row: any) => {
    state.created.push(row);
    return 500 + state.created.length;
  }),
  updateGeneration: vi.fn(async (id: number, data: any) => {
    state.updated.push({ id, data });
  }),
}));

vi.mock("./_core/generationBatchBilling", () => ({
  claimGenerationBatch: vi.fn(async (input:any) => { state.debited += input.credits; return {kind:"owned",id:1,token:"11111111-1111-4111-8111-111111111111",balance:500,purchasedCreditsDebited:0}; }),
  beginGenerationBatch: vi.fn(async()=>true), completeGenerationBatch: vi.fn(async()=>true),
}));
vi.mock("./_core/walletAccounting", () => ({ failLegacyJobAndRefund: vi.fn(async(input:any)=>{
  await refundCredits(input.userId,input.amount,input.reason);
  state.updated.push({id:input.id,data:{status:"failed"}});
  return true;
}) }));
vi.mock("./stripe", () => ({
  deductCredits: vi.fn(async (_u: number, amount: number) => {
    state.debited += amount;
    return { success: true, balance: 500, needed: amount };
  }),
  refundCredits: vi.fn(async () => undefined),
  getOrCreateBalance: vi.fn(async () => ({ balance: 321 })),
}));

vi.mock("./_core/imageGenerationUncensored", () => ({
  canSubmitUnfilteredImageJob: vi.fn(() => true),
  submitUnfilteredImageJob: vi.fn(async (p: any) => {
    state.submitted.push(p);
    return { jobId: `job-${state.submitted.length}` };
  }),
  collectUnfilteredImageJob: vi.fn(async () => state.collect),
}));

vi.mock("./_core/imageGeneration", () => ({
  generateImage: vi.fn(async () => {
    throw new Error("sync path must not run when the async GPU path is available");
  }),
  refineUnfiltered: vi.fn(),
}));

vi.mock("./_core/videoGenerationUncensored", () => ({
  submitUncensoredVideoJob: vi.fn(),
  collectUncensoredVideoJob: vi.fn(),
  fetchAsBase64: vi.fn(async () => "ZmFrZQ=="),
}));

vi.mock("./_core/runpod", () => ({
  isRunPodAvailable: vi.fn(() => true),
  runpodUpscale: vi.fn(),
  runpodRemoveBackground: vi.fn(),
  runpodTryOn: vi.fn(),
}));

vi.mock("./storage", () => ({
  storagePut: vi.fn(async () => ({ url: "https://dreamforgex.ai/img/generations/x.png" })),
  generateStorageKey: vi.fn(() => "generations/x.png"),
}));

vi.mock("./_core/toolStatus", () => ({
  requireToolActive: vi.fn(async () => undefined),
  logToolFailure: vi.fn(async () => undefined),
  getToolStatus: vi.fn(async () => ({ status: "active" })),
}));

vi.mock("./rate-limit", () => ({ enforceRateLimit: vi.fn(async () => undefined) }));

import { uncensoredRouter } from "./routers/uncensored";
import { submitUnfilteredImageJob, collectUnfilteredImageJob } from "./_core/imageGenerationUncensored";
import { generateImage } from "./_core/imageGeneration";
import { logToolFailure } from "./_core/toolStatus";
import { deductCredits, refundCredits } from "./stripe";

const OWNER = 7;
const ctx = (id = OWNER) => ({ user: { id, email: "u@x.com" }, session: null }) as any;
const REQ = "click-abcdef0123456789";

// The plan lookup has its own suite (uncensoredSubscriptionAccess.test.ts);
// here it is the seam the router calls.
const planLookup = vi.hoisted(() => ({ fn: null as any }));
vi.mock("./_core/uncensoredSubscriptionAccess", () => ({
  getSubscriptionForUncensored: (...args: unknown[]) => planLookup.fn(...args),
}));

import { getUncensoredEntitlement } from "./routers/uncensored";

const DAY = 86_400_000;
const PERIOD_END = new Date(Date.now() + 20 * DAY);
const creatorPlan = { tier: "creator", expiresAt: PERIOD_END.getTime(), cancelAtPeriodEnd: false };
const PROMPT = "a woman on a beach at sunset";

describe("a paid plan includes the Uncensored Studio", () => {
  beforeEach(() => {
    state.user = null;
    state.generation = null;
    state.byRequest = [];
    state.created = [];
    state.updated = [];
    state.submitted = [];
    state.collect = null;
    state.debited = 0;
    state.claims = [];
    planLookup.fn = vi.fn(async () => null);
    vi.mocked(deductCredits).mockClear();
    vi.mocked(submitUnfilteredImageJob).mockClear();
  });

  it("subscriber, 18+ confirmed, no pass: the Studio is open and a render is accepted and charged in credits", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    planLookup.fn = vi.fn(async () => creatorPlan);
    const caller = uncensoredRouter.createCaller(ctx());

    const status = await caller.status();
    expect(status.active).toBe(true);
    expect(status.source).toBe("subscription");
    expect(new Date(status.until!).getTime()).toBe(PERIOD_END.getTime());
    expect(status.subscription).toMatchObject({ tier: "creator", cancelAtPeriodEnd: false });
    expect(planLookup.fn).toHaveBeenCalledWith(OWNER);

    const res = await caller.generate({ prompt: PROMPT, count: 1, requestId: REQ });
    expect(res.status).toBe("processing");
    expect(state.submitted).toHaveLength(1);
    // Access is included; the render is still paid for.
    expect(state.debited).toBe(5);
  });

  it("subscriber who has not confirmed 18+: nothing opens, and the page is told why", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: null };
    planLookup.fn = vi.fn(async () => creatorPlan);
    const caller = uncensoredRouter.createCaller(ctx());

    const status = await caller.status();
    expect(status.active).toBe(false);
    expect(status.ageConfirmed).toBe(false);
    expect(status.subscription).toMatchObject({ tier: "creator" });

    await expect(caller.generate({ prompt: PROMPT, count: 1, requestId: REQ })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(state.submitted).toHaveLength(0);
    expect(state.debited).toBe(0);
  });

  it("no plan and no pass: refused exactly as before", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    const caller = uncensoredRouter.createCaller(ctx());
    expect((await caller.status()).active).toBe(false);
    await expect(caller.generate({ prompt: PROMPT, count: 1, requestId: REQ })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(state.submitted).toHaveLength(0);
  });

  it("a plan that ended yesterday opens nothing", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    planLookup.fn = vi.fn(async () => ({ tier: "creator", expiresAt: Date.now() - DAY }));
    const caller = uncensoredRouter.createCaller(ctx());
    expect((await caller.status()).active).toBe(false);
    await expect(caller.generate({ prompt: PROMPT, count: 1, requestId: REQ })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a pass holder with no plan is untouched", async () => {
    const passUntil = new Date(Date.now() + 3 * DAY);
    state.user = { uncensoredUntil: passUntil, ageConfirmedAt: new Date() };
    const ent = await getUncensoredEntitlement(OWNER);
    expect(ent).toMatchObject({ active: true, source: "pass", until: passUntil, subscription: null });
  });

  it("a failed plan lookup neither locks a pass holder out nor lets anyone in", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    planLookup.fn = vi.fn(async () => {
      throw new Error("connection reset");
    });
    state.user = { uncensoredUntil: new Date(Date.now() + 3 * DAY), ageConfirmedAt: new Date() };
    expect((await getUncensoredEntitlement(OWNER)).active).toBe(true);
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    expect((await getUncensoredEntitlement(OWNER)).active).toBe(false);
    quiet.mockRestore();
  });

  it("a subscriber is not offered the free previews meant for people without access", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    planLookup.fn = vi.fn(async () => creatorPlan);
    const caller = uncensoredRouter.createCaller(ctx());
    await expect(caller.freeGenerate({ prompt: PROMPT, requestId: REQ })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(state.submitted).toHaveLength(0);
  });

  it("the status names the monthly offer at the plan's real price", async () => {
    state.user = { uncensoredUntil: null, ageConfirmedAt: new Date() };
    const status = await uncensoredRouter.createCaller(ctx()).status();
    expect(status.monthlyOffer).toEqual({ planName: "creator", displayName: "Creator", priceUsd: 9, monthlyCredits: 3000 });
  });
});
