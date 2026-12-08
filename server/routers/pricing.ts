import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, publicProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  subscriptionPlans,
  userSubscriptions,
  creditBalances,
  creditTransactions,
  users,
} from "../../drizzle/schema";
import { eq, sql, desc, and } from "drizzle-orm";
import { getOrCreateBalance, sanitizeRedirectOrigin, requestOriginFromCtx } from "../stripe";
import { SUBSCRIPTION_PLANS, CREDIT_PACKS, creditPackCheckoutMetadata, resolveOneTimePurchase } from "../../shared/creditCosts";
import Stripe from "stripe";
import { createNonCryptoCheckoutSession } from "../_core/stripeCheckout";
import { currentSubscriptionOrder } from "../_core/subscriptionSelection";
import { getEffectiveSubscriptionTier } from "../../shared/subscriptionEntitlement";
import { refreshPaidSubscriptionAllowance } from "../_core/subscriptionBilling";

// ─── Stripe Client (lazy init to avoid crash if key is missing) ────────────
let _stripe: Stripe | null = null;
function getStripe(): Stripe {
  if (!_stripe) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Stripe is not configured" });
    _stripe = new Stripe(key, { apiVersion: "2025-02-24.acacia" as any });
  }
  return _stripe;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Ensure subscription plans exist in DB (seed on first call) */
async function ensurePlansSeeded() {
  const db = await getDb();
  if (!db) return;
  const existing = await db.select({ id: subscriptionPlans.id }).from(subscriptionPlans).limit(1);
  if (existing.length > 0) return;

  for (const plan of SUBSCRIPTION_PLANS) {
    await db.insert(subscriptionPlans).values({
      name: plan.name,
      displayName: plan.displayName,
      price: plan.price,
      monthlyCredits: plan.monthlyCredits,
      features: plan.features as any,
      isActive: true,
    });
  }
}

async function getPlanByName(name: string) {
  const db = await getDb();
  if (!db) return null;
  await ensurePlansSeeded();
  const rows = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.name, name))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Resolve the Stripe price id for a plan at the requested billing interval.
 * Creates the product/price on Stripe the first time a plan is bought and
 * reuses whatever already exists, so repeat checkouts don't pile up prices.
 */
async function resolveStripePriceId(
  plan: {
    id: number;
    name: string;
    displayName: string;
    price: number;
    monthlyCredits: number;
    stripeProductId: string | null;
    stripePriceId: string | null;
  },
  interval: "month" | "year"
): Promise<string> {
  const stripe = getStripe();
  const shared = SUBSCRIPTION_PLANS.find((p) => p.name === plan.name);
  const unitAmount = interval === "year" ? shared?.yearlyPrice ?? plan.price * 12 : plan.price;
  if (!unitAmount || unitAmount <= 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That plan is not purchasable" });
  }

  let productId = plan.stripeProductId;
  if (!productId) {
    const product = await stripe.products.create({
      name: `DreamForge ${plan.displayName} Plan`,
      description: `${plan.monthlyCredits.toLocaleString()} credits/month`,
      metadata: { planId: plan.id.toString(), planName: plan.name },
    });
    productId = product.id;
  }

  // Reuse an existing price for this interval/amount if Stripe already has one.
  const existing = await stripe.prices.list({ product: productId, active: true, limit: 100 });
  const match = existing.data.find(
    (p) => p.recurring?.interval === interval && p.unit_amount === unitAmount && p.currency === "usd"
  );
  const priceId =
    match?.id ??
    (
      await stripe.prices.create({
        product: productId,
        unit_amount: unitAmount,
        currency: "usd",
        recurring: { interval },
        metadata: { planId: plan.id.toString(), planName: plan.name },
      })
    ).id;

  // Persist the product id, and the monthly price as the plan's canonical one.
  const db = await getDb();
  if (db) {
    const set: Record<string, unknown> = { stripeProductId: productId };
    if (interval === "month") set.stripePriceId = priceId;
    await db.update(subscriptionPlans).set(set).where(eq(subscriptionPlans.id, plan.id));
  }

  return priceId;
}

async function getPlanById(planId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.id, planId))
    .limit(1);
  return rows[0] ?? null;
}

async function getUserSubscription(userId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select()
    .from(userSubscriptions)
    .where(eq(userSubscriptions.userId, userId))
    .orderBy(...currentSubscriptionOrder())
    .limit(1);
  return rows[0] ?? null;
}

async function getStripeCustomerId(userId: number, email: string, name: string): Promise<string> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const balance = await getOrCreateBalance(userId);
  if (balance.stripeCustomerId) return balance.stripeCustomerId;

  const customer = await getStripe().customers.create({
    email,
    name,
    metadata: { userId: userId.toString() },
  });

  await db
    .update(creditBalances)
    .set({ stripeCustomerId: customer.id })
    .where(eq(creditBalances.userId, userId));

  return customer.id;
}

// ─── Pricing Router ────────────────────────────────────────────────────────

export const pricingRouter = router({
  /** Get all active subscription plans */
  getPlans: publicProcedure.query(async () => {
    const db = await getDb();
    if (!db) return SUBSCRIPTION_PLANS;
    await ensurePlansSeeded();
    const plans = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.isActive, true));
    return plans;
  }),

  /** Get current user's subscription + credit balance */
  getCurrentSubscription: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database not available" });

    const balance = await getOrCreateBalance(ctx.user.id);
    const sub = await getUserSubscription(ctx.user.id);

    let plan = null;
    if (sub) {
      plan = await getPlanById(sub.planId);
    }

    return {
      subscription: sub,
      plan,
      credits: {
        balance: balance.balance,
        monthlyAllocation: balance.monthlyAllocation,
        bonusCredits: balance.bonusCredits,
        lifetimeSpent: balance.lifetimeSpent,
        lastResetAt: balance.lastResetAt,
      },
    };
  }),

  /** Create a Stripe Checkout session for a subscription plan */
  subscribe: protectedProcedure
    .input(
      z.object({
        planName: z.enum(["creator", "pro", "studio", "business", "agency"]),
        billingInterval: z.enum(["month", "year"]).default("month"),
        origin: z.string().url(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const plan = await getPlanByName(input.planName);
      if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "Plan not found" });
      const priceId = await resolveStripePriceId(plan, input.billingInterval);

      const customerId = await getStripeCustomerId(
        ctx.user.id,
        ctx.user.email || "",
        ctx.user.name || "User"
      );

      // Check if user already has an active subscription
      const existingSub = await getUserSubscription(ctx.user.id);
      if (existingSub && existingSub.status === "active" && existingSub.stripeSubscriptionId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You already have an active subscription. Use changePlan to switch plans.",
        });
      }

      // Client-supplied origin is allowlisted server-side (open redirect +
      // session-id leak); a bad origin falls back to APP_URL, never rejects.
      const safeOrigin = sanitizeRedirectOrigin(input.origin, requestOriginFromCtx(ctx));

      // Meta Pixel Purchase attribution: success_url carries the price/credits
      // actually being purchased so the client can fire a valued conversion.
      const sharedPlan = SUBSCRIPTION_PLANS.find((p) => p.name === plan.name);
      const amountCents =
        input.billingInterval === "year"
          ? sharedPlan?.yearlyPrice ?? plan.price * 12
          : plan.price;
      const purchaseValue = (amountCents / 100).toFixed(2);

      const session = await createNonCryptoCheckoutSession(getStripe(), {
        customer: customerId,
        client_reference_id: ctx.user.id.toString(),
        mode: "subscription",
        allow_promotion_codes: true,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata: {
          user_id: ctx.user.id.toString(),
          plan_id: plan.id.toString(),
          plan_name: plan.name,
          billing_interval: input.billingInterval,
        },
        subscription_data: {
          metadata: {
            user_id: ctx.user.id.toString(),
            plan_id: plan.id.toString(),
            plan_name: plan.name,
            billing_interval: input.billingInterval,
          },
        },
        success_url: `${safeOrigin}/pricing?success=true&session_id={CHECKOUT_SESSION_ID}&value=${purchaseValue}&currency=usd&credits=${plan.monthlyCredits}`,
        cancel_url: `${safeOrigin}/pricing?canceled=true`,
      });

      return { url: session.url };
    }),

  /** Cancel subscription at period end */
  cancelSubscription: protectedProcedure.mutation(async ({ ctx }) => {
    const sub = await getUserSubscription(ctx.user.id);
    if (!sub || !sub.stripeSubscriptionId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "No active subscription found" });
    }

    await getStripe().subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: true,
    });

    const db = await getDb();
    if (db) {
      await db
        .update(userSubscriptions)
        .set({ cancelAtPeriodEnd: true })
        .where(eq(userSubscriptions.id, sub.id));
    }

    return { success: true, cancelAt: sub.currentPeriodEnd };
  }),

  /** Change plan (upgrade/downgrade with Stripe proration) */
  changePlan: protectedProcedure
    .input(
      z.object({
        newPlanName: z.enum(["free", "creator", "pro", "studio", "business", "agency"]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const sub = await getUserSubscription(ctx.user.id);
      if (!sub || !sub.stripeSubscriptionId) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No active subscription to change. Use subscribe to start a new plan.",
        });
      }

      const newPlan = await getPlanByName(input.newPlanName);
      if (!newPlan) throw new TRPCError({ code: "NOT_FOUND", message: "Plan not found" });

      // Downgrade to free = cancel
      if (input.newPlanName === "free") {
        await getStripe().subscriptions.update(sub.stripeSubscriptionId, {
          cancel_at_period_end: true,
        });
        const db = await getDb();
        if (db) {
          await db
            .update(userSubscriptions)
            .set({ cancelAtPeriodEnd: true })
            .where(eq(userSubscriptions.id, sub.id));
        }
        return { success: true, action: "downgrade_to_free" as const };
      }

      // Get current Stripe subscription to find the item ID
      const stripeSub = await getStripe().subscriptions.retrieve(sub.stripeSubscriptionId);
      const item = stripeSub.items.data[0];
      const itemId = item?.id;
      if (!itemId) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not find subscription item" });
      }

      // A tier change preserves the existing billing cadence and annual discount.
      const interval = item?.price?.recurring?.interval ?? stripeSub.metadata?.billing_interval ?? "month";
      if (interval !== "month" && interval !== "year") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This subscription's billing interval requires support to change plans." });
      }
      const priceId = interval === "month" && newPlan.stripePriceId
        ? newPlan.stripePriceId
        : await resolveStripePriceId(newPlan, interval);

      // Update with proration. Merge metadata instead of replacing it:
      // customer.subscription.deleted reads user_id from it, and replacing
      // the map with only plan keys would orphan cancellations.
      await getStripe().subscriptions.update(sub.stripeSubscriptionId, {
        items: [{ id: itemId, price: priceId }],
        cancel_at_period_end: false,
        proration_behavior: "create_prorations",
        metadata: {
          ...(stripeSub.metadata ?? {}),
          plan_id: newPlan.id.toString(),
          plan_name: newPlan.name,
          billing_interval: interval,
        },
      });

      const db = await getDb();
      if (db) {
        await db
          .update(userSubscriptions)
          .set({
            planId: newPlan.id,
            cancelAtPeriodEnd: false,
          })
          .where(eq(userSubscriptions.id, sub.id));

        // Update monthly allocation
        await db
          .update(creditBalances)
          .set({ monthlyAllocation: newPlan.monthlyCredits })
          .where(eq(creditBalances.userId, ctx.user.id));
      }

      return { success: true, action: "plan_changed" as const, newPlan: newPlan.name };
    }),

  /** Get current credit balance */
  getCreditBalance: protectedProcedure.query(async ({ ctx }) => {
    const balance = await getOrCreateBalance(ctx.user.id);
    return {
      balance: balance.balance,
      monthlyAllocation: balance.monthlyAllocation,
      bonusCredits: balance.bonusCredits,
      lifetimeSpent: balance.lifetimeSpent,
      lastResetAt: balance.lastResetAt,
    };
  }),

  /** Get paginated credit transaction history */
  getCreditHistory: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().min(0).default(0),
      }).optional()
    )
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) return { transactions: [], total: 0 };

      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      const [transactions, countResult] = await Promise.all([
        db
          .select()
          .from(creditTransactions)
          .where(eq(creditTransactions.userId, ctx.user.id))
          .orderBy(desc(creditTransactions.createdAt))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`COUNT(*)` })
          .from(creditTransactions)
          .where(eq(creditTransactions.userId, ctx.user.id)),
      ]);

      return {
        transactions,
        total: Number(countResult[0]?.total ?? 0),
      };
    }),

  /** Purchase a one-time credit pack via Stripe */
  purchaseCredits: protectedProcedure
    .input(
      z.object({
        packId: z.string(),
        origin: z.string().url(),
        returnPath: z.string().max(200).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // A credit pack, or a pass bundle: the pass price, charged once, settled
      // by the webhook as that bundle's credits with the pass unlocked from them.
      const pack = resolveOneTimePurchase(input.packId);
      if (!pack) throw new TRPCError({ code: "NOT_FOUND", message: "Credit pack not found" });
      if (pack.passPlanId) {
        // The webhook unlocks the pass without the buyer present, so the 18+
        // attestation every other route to a pass requires is checked here,
        // before any money moves.
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
        const [account] = await db
          .select({ ageConfirmedAt: users.ageConfirmedAt })
          .from(users)
          .where(eq(users.id, ctx.user.id))
          .limit(1);
        if (!account?.ageConfirmedAt) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Age confirmation required first." });
        }
      }

      const customerId = await getStripeCustomerId(
        ctx.user.id,
        ctx.user.email || "",
        ctx.user.name || "User"
      );

      const safeOrigin = sanitizeRedirectOrigin(input.origin, requestOriginFromCtx(ctx));
      const packValue = (pack.price / 100).toFixed(2);
      const rawReturn =
        input.returnPath && /^\/[A-Za-z0-9/_?&=-]*$/.test(input.returnPath) && !input.returnPath.startsWith("//")
          ? input.returnPath
          : "/pricing";
      const [returnPathname, returnSearch = ""] = rawReturn.split("?");
      const extraQuery = returnSearch ? `&${returnSearch}` : "";

      const session = await createNonCryptoCheckoutSession(getStripe(), {
        customer: customerId,
        client_reference_id: ctx.user.id.toString(),
        mode: "payment",
        allow_promotion_codes: true,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `DreamForge ${pack.name}`,
                description: `${pack.credits.toLocaleString("en-US")} generation credits`,
              },
              unit_amount: pack.price,
            },
            quantity: 1,
          },
        ],
        metadata: creditPackCheckoutMetadata(ctx.user.id, pack),
        success_url: `${safeOrigin}${returnPathname}?credit_success=true&session_id={CHECKOUT_SESSION_ID}&value=${packValue}&currency=usd&credits=${pack.credits}${extraQuery}`,
        cancel_url: `${safeOrigin}${returnPathname}?canceled=true${extraQuery}`,
      });

      return { url: session.url };
    }),

  /** Get available credit packs for one-time purchase */
  getCreditPacks: publicProcedure.query(() => {
    return CREDIT_PACKS;
  }),
});

// ─── Exported Helpers for Webhook Use ──────────────────────────────────────

/** Persist provider state. Verified paid invoices alone allocate subscription credits. */
export async function activateSubscription(
  userId: number,
  planId: number,
  stripeSubscriptionId: string,
  periodStart: Date | null,
  periodEnd: Date | null,
  providerStatus: string = "active",
  cancelAtPeriodEnd: boolean = false,
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const plan = await getPlanById(planId);
  if (!plan) throw new Error(`Plan ${planId} not found`);

  const statusMap: Record<string, "active" | "canceled" | "past_due" | "trialing" | "incomplete"> = {
    active: "active", canceled: "canceled", past_due: "past_due", trialing: "trialing", incomplete: "incomplete",
  };
  const status = statusMap[providerStatus] ?? "canceled";
  const existingRows = await db.select().from(userSubscriptions)
    .where(eq(userSubscriptions.stripeSubscriptionId, stripeSubscriptionId)).limit(1);
  const existing = existingRows[0];
  if (existing && existing.userId !== userId) throw new Error("Subscription user mapping does not match the saved account.");
  if (existing) {
    await db
      .update(userSubscriptions)
      .set({
        planId,
        stripeSubscriptionId,
        status,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd,
      })
      .where(eq(userSubscriptions.id, existing.id));
  } else {
    await db.insert(userSubscriptions).values({
      userId,
      planId,
      stripeSubscriptionId,
      status,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd,
    });
  }

}

/** Handle subscription update (plan change) */
export async function handleSubscriptionUpdated(
  stripeSubscriptionId: string,
  planName: string,
  status: string,
  periodStart: Date | null,
  periodEnd: Date | null,
  cancelAtPeriodEnd?: boolean,
) {
  const db = await getDb();
  if (!db) return;

  // Find the subscription in our DB
  const subs = await db
    .select()
    .from(userSubscriptions)
    .where(eq(userSubscriptions.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1);

  if (!subs[0]) return;
  const sub = subs[0];

  const plan = await getPlanByName(planName);
  const statusMap: Record<string, "active" | "canceled" | "past_due" | "trialing" | "incomplete"> = {
    active: "active",
    canceled: "canceled",
    past_due: "past_due",
    trialing: "trialing",
    incomplete: "incomplete",
  };

  const updateData: Record<string, any> = {
    // Unknown Stripe statuses (unpaid, paused, incomplete_expired, anything
    // future) must not map to "active" — default to "canceled" so a broken
    // or lapsed subscription never keeps granting entitlements.
    status: statusMap[status] || "canceled",
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
  };
  if (cancelAtPeriodEnd !== undefined) updateData.cancelAtPeriodEnd = cancelAtPeriodEnd;
  if (plan) updateData.planId = plan.id;

  await db
    .update(userSubscriptions)
    .set(updateData)
    .where(eq(userSubscriptions.id, sub.id));

}

/** Handle subscription cancellation */
export async function handleSubscriptionDeleted(stripeSubscriptionId: string) {
  const db = await getDb();
  if (!db) return;

  const subs = await db
    .select()
    .from(userSubscriptions)
    .where(eq(userSubscriptions.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1);

  if (!subs[0]) return;
  const sub = subs[0];

  await db
    .update(userSubscriptions)
    .set({ status: "canceled" })
    .where(eq(userSubscriptions.id, sub.id));

  // Deleting an old subscription must not downgrade another current paid plan.
  const current = await getUserSubscription(sub.userId);
  if (current && current.id !== sub.id) {
    const currentPlan = await getPlanById(current.planId);
    if (getEffectiveSubscriptionTier({ ...current, planName: currentPlan?.name }) !== "free") return;
  }

  // Reset monthly allocation to free tier
  const freePlan = await getPlanByName("free");
  const freeCredits = freePlan?.monthlyCredits ?? 1500;

  await db
    .update(creditBalances)
    .set({ monthlyAllocation: freeCredits })
    .where(eq(creditBalances.userId, sub.userId));
}

/** Monthly credit reset on invoice payment */
export async function handleMonthlyReset(stripeSubscriptionId: string) {
  const db = await getDb();
  if (!db) return;

  const subs = await db
    .select()
    .from(userSubscriptions)
    .where(eq(userSubscriptions.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1);

  if (!subs[0]) return;
  const sub = subs[0];

  // Never infer paid service from a subscription row alone. The verified
  // invoice period and monthly receipt are the sole allowance authority.
  await refreshPaidSubscriptionAllowance(sub.userId);
}
