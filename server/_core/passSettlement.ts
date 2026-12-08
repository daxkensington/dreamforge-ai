/**
 * Unlock the pass a card checkout was opened for, on the server, when the
 * payment settles.
 *
 * Before this the checkout sold a generic credit pack and the BUYER'S BROWSER
 * had to finish the job: come back from Stripe with the tab still open, wait
 * for the webhook to add the credits, then call unlockWithCredits. A buyer who
 * closed the tab, paid on their phone, or returned before the webhook landed
 * had paid for a pass and held credits instead.
 *
 * The pass bundle's credits are granted first by the ordinary credit-pack
 * grant (its own receipt, `credit-pack:<session>`). This is the second half:
 * spend `plan.creditPrice` of them and extend the entitlement, in ONE
 * statement, under its own receipt (`pass-unlock:<session>`):
 *
 *   wallet debit + pass extension + ledger row + receipt commit together or
 *   not at all, so a retried webhook can neither charge the credits twice nor
 *   leave them spent with no pass behind them.
 *
 * The ledger row is the same shape unlockWithCredits writes (a `usage` row
 * with txMetadata.uncensoredPass), so every report that counts pass unlocks
 * keeps counting these.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import type { UncensoredPlan } from "../../shared/uncensoredPlans";
import { assertCreditAmount, walletRows } from "./walletAccounting";

export type PassSettlement =
  /** This call unlocked the pass. */
  | { status: "activated"; until: Date; balance: number; email: string | null }
  /** An earlier delivery of the same checkout already unlocked it. */
  | { status: "duplicate" }
  /**
   * The wallet could not cover the pass (it was below zero before the grant,
   * e.g. after a chargeback). The purchased credits stay in the balance.
   */
  | { status: "insufficient" };

export function passUnlockReceiptKey(sessionId: string): string {
  return `pass-unlock:${sessionId}`;
}

export async function activatePurchasedPass(input: {
  userId: number;
  sessionId: string;
  plan: UncensoredPlan;
}): Promise<PassSettlement> {
  const { userId, sessionId, plan } = input;
  assertCreditAmount(plan.creditPrice);
  if (!Number.isSafeInteger(plan.durationDays) || plan.durationDays <= 0) throw new Error("Invalid pass duration.");
  if (!sessionId) throw new Error("A pass unlock needs the checkout session it was paid by.");
  const db = await getDb();
  if (!db) throw new Error("Database unavailable for pass unlock.");
  const key = passUnlockReceiptKey(sessionId);
  const cost = plan.creditPrice;
  const metadata = JSON.stringify({
    uncensoredPass: true,
    planId: plan.id,
    durationDays: plan.durationDays,
    stripeSessionId: sessionId,
    via: "checkout",
  });
  const already = async () =>
    walletRows(await db.execute(sql`SELECT 1 FROM "webhookEvents" WHERE "eventId" = ${key} LIMIT 1`)).length > 0;

  let rows: any[];
  try {
    rows = walletRows(await db.execute(sql`
      WITH locked AS (SELECT * FROM "creditBalances" WHERE "userId" = ${userId} FOR UPDATE),
      wallet AS (
        UPDATE "creditBalances" cb SET balance = l.balance - ${cost},
          "bonusCredits" = CASE WHEN l."walletAccountingVersion" = 1 THEN LEAST(l."bonusCredits", GREATEST(l.balance - ${cost}, 0)) ELSE l."bonusCredits" END,
          "lifetimeSpent" = l."lifetimeSpent" + ${cost}, "updatedAt" = now()
        FROM locked l WHERE cb.id = l.id AND l.balance >= ${cost}
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = cb."userId" AND COALESCE(u."loginMethod", '') <> 'deleted')
          AND NOT EXISTS (SELECT 1 FROM "webhookEvents" WHERE "eventId" = ${key})
        RETURNING cb.balance, CASE WHEN l."walletAccountingVersion" = 1 THEN l."bonusCredits" - cb."bonusCredits" ELSE 0 END AS "purchasedCreditsDebited"
      ), entitlement AS (
        UPDATE users u SET "uncensoredUntil" = GREATEST(COALESCE(u."uncensoredUntil", now()), now()) + make_interval(days => ${plan.durationDays})
        WHERE u.id = ${userId} AND EXISTS (SELECT 1 FROM wallet)
        RETURNING u."uncensoredUntil" AS until, u.email
      ), ledger AS (
        INSERT INTO "creditTransactions" ("userId", amount, "txType", description, "txMetadata")
        SELECT ${userId}, -(${cost}::integer), 'usage', ${`Uncensored ${plan.label} (${plan.durationDays}d pass)`},
          ${metadata}::jsonb || jsonb_build_object('operationKey', ${key}::text, 'purchasedCreditsDebited', w."purchasedCreditsDebited")
        FROM wallet w CROSS JOIN entitlement e RETURNING id
      ), receipt AS (
        INSERT INTO "webhookEvents" ("eventId", "eventType", "webhookStatus", summary)
        SELECT ${key}, 'internal.pass_unlock', 'processed', 'Pass unlocked atomically with its credit debit' FROM ledger RETURNING id
      ) SELECT e.until, e.email, w.balance FROM entitlement e CROSS JOIN wallet w CROSS JOIN receipt r`));
  } catch (error) {
    // Two deliveries racing on the same receipt key: the loser's whole
    // statement rolls back (wallet, pass and ledger with it).
    if (await already()) return { status: "duplicate" };
    throw error;
  }
  const row = rows[0];
  if (row?.until) {
    return {
      status: "activated",
      until: new Date(row.until),
      balance: Number(row.balance),
      email: typeof row.email === "string" && row.email ? row.email : null,
    };
  }
  if (await already()) return { status: "duplicate" };
  return { status: "insufficient" };
}
