"use client";

import { useEffect, useRef, useState } from "react";
import { CalendarClock, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { getLoginUrl } from "@/const";
import { track } from "@/lib/analytics";
import { getUncensoredMonthlyOffer, type UncensoredMonthlyOffer as MonthlyOffer } from "@shared/uncensoredAccess";

/** Where the plan checkout and the sign-in round-trip return to. */
const RETURN_PATH = "/uncensored?monthly=1";
/** How long to wait for the plan to show as active before saying it is slow. */
const SLOW_AFTER_MS = 60_000;

interface Props {
  isAuthed: boolean;
  meLoading: boolean;
  /** The slice of uncensored.status this needs; undefined while signed out or loading. */
  status:
    | {
        active: boolean;
        ageConfirmed: boolean;
        monthlyOffer?: MonthlyOffer;
        subscription?: { tier: string } | null;
      }
    | undefined;
}

/**
 * The recurring way into the Studio, on the pay card above the one-time passes.
 *
 * Every paid plan includes the Studio while it is active (shared/uncensoredAccess),
 * so "monthly" is the cheapest of them. Three states:
 *
 *  - a plan holder who has not confirmed 18+ yet: one tick, and they are in;
 *  - back from a plan checkout: wait for the plan to start;
 *  - everyone else: the offer.
 */
export default function UncensoredMonthlyOffer({ isAuthed, meLoading, status }: Props) {
  const utils = trpc.useUtils();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [ageChecked, setAgeChecked] = useState(false);
  const [awaitingSince, setAwaitingSince] = useState<number | null>(null);
  const [slow, setSlow] = useState(false);

  const offer = status?.monthlyOffer ?? getUncensoredMonthlyOffer();
  const planLabel = status?.subscription?.tier
    ? status.subscription.tier.charAt(0).toUpperCase() + status.subscription.tier.slice(1)
    : offer.displayName;

  const confirmAge = trpc.uncensored.confirmAge.useMutation({
    onError: (e) => toast.error(e.message),
  });
  const subscribe = trpc.pricing.subscribe.useMutation({
    onSuccess: (res) => {
      if (res.url) {
        track("checkout_redirected", { kind: "subscription", surface: "uncensored", plan: offer.planName });
        window.location.href = res.url;
      } else {
        toast.error("Couldn't open checkout. Please try again.");
      }
    },
    onError: (e) => toast.error(e.message),
  });

  // Read what the sign-in or Stripe round-trip carried back, once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("monthly") !== "1") return;
    if (params.get("success") === "true") {
      track("checkout_completed", { kind: "subscription", surface: "uncensored", plan: offer.planName });
      setAwaitingSince(Date.now());
    } else if (params.get("canceled") === "true") {
      track("checkout_canceled", { kind: "subscription", surface: "uncensored", plan: offer.planName });
    }
    window.setTimeout(() => cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 300);
    params.delete("monthly");
    params.delete("success");
    params.delete("canceled");
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back from checkout: the plan starts when Stripe's webhook lands. Ask until it has.
  useEffect(() => {
    if (awaitingSince == null) return;
    if (status?.active) {
      setAwaitingSince(null);
      setSlow(false);
      toast.success("Your plan is active. The Studio is open.");
      return;
    }
    const poll = window.setInterval(() => {
      void utils.uncensored.status.invalidate();
      if (Date.now() - awaitingSince > SLOW_AFTER_MS) setSlow(true);
    }, 2500);
    return () => window.clearInterval(poll);
  }, [awaitingSince, status?.active, utils]);

  if (status?.active) return null;

  const needsAge = isAuthed && !status?.ageConfirmed;
  const holdsPlan = !!status?.subscription;
  const busy = confirmAge.isPending || subscribe.isPending;

  const confirm = async (): Promise<boolean> => {
    if (!needsAge) return true;
    if (!ageChecked) {
      toast.error("Please confirm you are 18 or older.");
      return false;
    }
    try {
      await confirmAge.mutateAsync({ confirmed: true });
      await utils.uncensored.status.invalidate();
      return true;
    } catch {
      return false;
    }
  };

  const handleEnter = async () => {
    if (await confirm()) toast.success("Confirmed. The Studio is open.");
  };

  const handleSubscribe = async () => {
    if (!isAuthed) {
      window.location.href = getLoginUrl(RETURN_PATH);
      return;
    }
    if (!(await confirm())) return;
    track("checkout_started", { kind: "subscription", plan: offer.planName, interval: "month", surface: "uncensored" });
    subscribe.mutate({
      planName: offer.planName as "creator" | "pro" | "studio" | "business" | "agency",
      billingInterval: "month",
      origin: window.location.origin,
      returnPath: RETURN_PATH,
    });
  };

  const ageBox = needsAge && (
    <label className="mt-3 flex items-center gap-2 text-xs sm:text-sm">
      <Checkbox checked={ageChecked} onCheckedChange={(v) => setAgeChecked(!!v)} />
      I confirm I am 18 years of age or older.
    </label>
  );

  return (
    <div
      ref={cardRef}
      className="mb-5 rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 text-left sm:flex sm:items-center sm:justify-between sm:gap-6"
    >
      {holdsPlan ? (
        <>
          <div>
            <p className="flex items-center gap-2 text-sm font-semibold text-emerald-100">
              <CalendarClock className="h-4 w-4 text-emerald-400" />
              Your {planLabel} plan includes the Uncensored Studio
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Nothing more to buy. Confirm your age once and it opens; renders use your plan&apos;s monthly credits.
            </p>
            {ageBox}
          </div>
          <Button
            onClick={handleEnter}
            disabled={busy || meLoading}
            className="mt-3 w-full shrink-0 bg-emerald-600 font-semibold text-white hover:bg-emerald-500 sm:mt-0 sm:w-auto"
          >
            {confirmAge.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Enter the Studio
          </Button>
        </>
      ) : awaitingSince != null ? (
        <p role="status" className="flex items-center gap-2 text-sm text-emerald-100">
          {slow ? (
            <>
              Your payment went through. Starting the plan is taking longer than usual: it will open on its own, you do
              not need to pay again. If it has not in a few minutes, write to support@dreamforgex.ai.
            </>
          ) : (
            <>
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> Payment received — starting your plan…
            </>
          )}
        </p>
      ) : (
        <>
          <div>
            <p className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-emerald-100">
              <CalendarClock className="h-4 w-4 self-center text-emerald-400" />
              Monthly
              <span className="text-xl font-bold text-white">${offer.priceUsd}</span>
              <span className="text-xs font-medium text-emerald-200/90">per month · cancel anytime</span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              The Studio stays open for as long as you subscribe, with {offer.monthlyCredits.toLocaleString()} credits
              every month for renders ({offer.displayName} plan). Renews monthly until you cancel; cancelling keeps
              access to the end of the month you paid for.
            </p>
            {ageBox}
          </div>
          <Button
            onClick={handleSubscribe}
            disabled={busy || meLoading}
            className="mt-3 w-full shrink-0 bg-emerald-600 font-semibold text-white hover:bg-emerald-500 sm:mt-0 sm:w-auto"
          >
            {busy ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : !isAuthed ? (
              <Lock className="mr-2 h-4 w-4" />
            ) : null}
            {isAuthed ? `Subscribe · $${offer.priceUsd}/mo` : "Sign in to subscribe"}
          </Button>
        </>
      )}
    </div>
  );
}
