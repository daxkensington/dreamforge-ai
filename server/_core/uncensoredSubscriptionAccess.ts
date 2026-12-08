/**
 * The caller's paid plan, as far as Uncensored Studio access is concerned.
 *
 * Same saved-period entitlement and the same subscription ordering every other
 * paid feature uses (generation tiers, marketplace buying): a plan counts only
 * while its status is active or trialing AND its saved billing period covers
 * now. A cancelled plan keeps access to the end of the period it paid for;
 * a past-due one has none.
 */
import { eq } from "drizzle-orm";
import { subscriptionPlans, userSubscriptions } from "../../drizzle/schema";
import { getSubscriptionEntitlement } from "../../shared/subscriptionEntitlement";
import { subscriptionIncludesUncensored, type SubscriptionForAccess } from "../../shared/uncensoredAccess";
import { getDb } from "../db";
import { currentSubscriptionOrder } from "./subscriptionSelection";

export async function getSubscriptionForUncensored(userId: number): Promise<SubscriptionForAccess | null> {
  const db = await getDb();
  if (!db) return null;
  const [row] = await db
    .select({
      planName: subscriptionPlans.name,
      status: userSubscriptions.status,
      currentPeriodStart: userSubscriptions.currentPeriodStart,
      currentPeriodEnd: userSubscriptions.currentPeriodEnd,
      cancelAtPeriodEnd: userSubscriptions.cancelAtPeriodEnd,
    })
    .from(userSubscriptions)
    .innerJoin(subscriptionPlans, eq(subscriptionPlans.id, userSubscriptions.planId))
    .where(eq(userSubscriptions.userId, userId))
    .orderBy(...currentSubscriptionOrder())
    .limit(1);
  if (!row) return null;
  const entitlement = getSubscriptionEntitlement(row);
  if (entitlement.tier === "free" || !subscriptionIncludesUncensored(entitlement.tier)) return null;
  return { tier: entitlement.tier, expiresAt: entitlement.expiresAt, cancelAtPeriodEnd: !!row.cancelAtPeriodEnd };
}
