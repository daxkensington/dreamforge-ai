/**
 * Which saved subscription rows count as "a paid plan that includes the
 * Uncensored Studio". The row is read with the same ordering every other paid
 * feature uses; these pin what is then made of it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as any[], joined: 0 }));

vi.mock("./db", () => ({
  getDb: vi.fn(async () => {
    const chain: any = {};
    chain.select = () => chain;
    chain.from = () => chain;
    chain.innerJoin = () => {
      state.joined++;
      return chain;
    };
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = async () => state.rows;
    return chain;
  }),
}));

import { getSubscriptionForUncensored } from "./_core/uncensoredSubscriptionAccess";
import { SUBSCRIPTION_PLANS } from "../shared/creditCosts";

const DAY = 86_400_000;
const row = (over: Record<string, unknown> = {}) => ({
  planName: "creator",
  status: "active",
  currentPeriodStart: new Date(Date.now() - 5 * DAY),
  currentPeriodEnd: new Date(Date.now() + 25 * DAY),
  cancelAtPeriodEnd: false,
  ...over,
});

beforeEach(() => {
  state.rows = [];
  state.joined = 0;
});

describe("getSubscriptionForUncensored", () => {
  it.each(SUBSCRIPTION_PLANS.filter((p) => p.price > 0).map((p) => [p.name] as const))(
    "an active %s plan inside its paid period includes the Studio until the period ends",
    async (planName) => {
      const r = row({ planName });
      state.rows = [r];
      expect(await getSubscriptionForUncensored(7)).toEqual({
        tier: planName,
        expiresAt: r.currentPeriodEnd.getTime(),
        cancelAtPeriodEnd: false,
      });
      expect(state.joined).toBe(1);
    },
  );

  it("a trialing plan counts; a cancelled-at-period-end plan counts until that end and says so", async () => {
    state.rows = [row({ status: "trialing" })];
    expect((await getSubscriptionForUncensored(7))?.tier).toBe("creator");
    state.rows = [row({ cancelAtPeriodEnd: true })];
    expect(await getSubscriptionForUncensored(7)).toMatchObject({ tier: "creator", cancelAtPeriodEnd: true });
  });

  it.each([
    ["no subscription at all", []],
    ["a cancelled plan", [row({ status: "canceled" })]],
    ["a past-due plan", [row({ status: "past_due" })]],
    ["an incomplete checkout", [row({ status: "incomplete" })]],
    ["a period that has ended", [row({ currentPeriodEnd: new Date(Date.now() - DAY) })]],
    ["a period that has not started", [row({ currentPeriodStart: new Date(Date.now() + DAY) })]],
    ["a row with no saved period", [row({ currentPeriodStart: null, currentPeriodEnd: null })]],
    ["the free plan", [row({ planName: "free" })]],
    ["an unknown plan name", [row({ planName: "made-up-plan" })]],
  ] as const)("%s includes nothing", async (_label, rows) => {
    state.rows = [...rows];
    expect(await getSubscriptionForUncensored(7)).toBeNull();
  });
});
