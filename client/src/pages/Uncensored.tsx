"use client";

import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  Flame,
  Lock,
  Shield,
  CreditCard,
  Loader2,
  ArrowRight,
  Wallet,
  Zap,
  Film,
  Sparkles,
  Shirt,
  UserCheck,
  Wand2,
  Shuffle,
  Paintbrush,
  Grid2x2,
  Images,
} from "lucide-react";
import PageLayout from "@/components/PageLayout";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { getLoginUrl } from "@/const";
import { track } from "@/lib/analytics";
import { UNCENSORED_FAQ } from "@shared/uncensoredFaq";
import { UNCENSORED_SILO_LINKS } from "@shared/uncensoredLanding";
import { UNCENSORED_PLANS } from "@shared/uncensoredPlans";
import UncensoredStudio, { type UncensoredStudioTab } from "@/components/UncensoredStudio";
import {
  UNCENSORED_ASPECTS,
  UNCENSORED_SCENE_RECIPES,
  UNCENSORED_CHARACTER_ARCHETYPES,
  DEFAULT_UNCENSORED_ASPECT,
  enhanceUncensoredPrompt,
  pickRandomUncensoredSceneRecipe,
} from "@shared/uncensoredStudio";
import RenderWaitHint, { newRequestId } from "@/components/RenderWaitHint";
import {
  planFreePreviewResume,
  saveFreePreviewIntent,
  takeFreePreviewIntent,
  type IntentStorage,
} from "@shared/freePreviewIntent";

/** This browser's storage, or null where access throws (Safari with storage blocked). */
function browserStorage(): IntentStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const VALID_STUDIO_TABS: UncensoredStudioTab[] = [
  "create",
  "refine",
  "inpaint",
  "sheet",
  "outfit",
  "video",
  "library",
];

const STUDIO_SHOWCASE_TOOLS: {
  tab: UncensoredStudioTab;
  icon: typeof Sparkles;
  title: string;
  badge: string;
  previewImg: string;
  desc: string;
  upsellLabel: string;
}[] = [
  {
    tab: "create",
    icon: Sparkles,
    title: "Create & Face Lock",
    badge: "IP-Adapter Identity",
    previewImg: "/showcase/uncensored-char-valentina-glam.jpg",
    desc: "Save any generated character and lock her face across brand-new scenes, poses, cameras & lighting.",
    upsellLabel: "Create with IP-Adapter Face Lock & 60+ director chips",
  },
  {
    tab: "refine",
    icon: Wand2,
    title: "Refine & Relight",
    badge: "8 Presets + 4K",
    previewImg: "/showcase/tool-relight.jpg",
    desc: "1-click Fix Hands, 8K Face & Eyes, Dewy Skin, Penthouse/Beach backgrounds, Relight, Cutout & 4× Upscale.",
    upsellLabel: "Refine, relight & 4K upscale in the Uncensored Studio",
  },
  {
    tab: "inpaint",
    icon: Paintbrush,
    title: "Brush Inpaint",
    badge: "Feathered Mask",
    previewImg: "/showcase/tool-inpaint.jpg",
    desc: "Paint over any region to swap wardrobe, add tattoos/jewelry, or fix details with interactive split comparison.",
    upsellLabel: "Brush inpaint & edit regions in the Uncensored Studio",
  },
  {
    tab: "outfit",
    icon: Shirt,
    title: "Virtual Outfit Swap",
    badge: "10 Presets + Try-On",
    previewImg: "/showcase/tool-virtual-tryon.jpg",
    desc: "Swap into Silk Lace, Latex Catsuit, Velvet Gown, Cyberpunk Armor, or copy any reference garment photo.",
    upsellLabel: "Swap outfits & restyle wardrobe in 1 click",
  },
  {
    tab: "sheet",
    icon: Grid2x2,
    title: "4-View Character Sheet",
    badge: "Parallel 2×2 PNG",
    previewImg: "/showcase/tool-character-sheet.jpg",
    desc: "Render front, 3/4, profile & full-body turnaround views in parallel + download a stitched 2×2 master PNG.",
    upsellLabel: "Generate 4-view character turnaround sheets",
  },
  {
    tab: "video",
    icon: Film,
    title: "Uncensored Video (Wan 2.1)",
    badge: "5–10s Motion Clips",
    previewImg: "/showcase/tool-i2v.jpg",
    desc: "Animate any uncensored character or text prompt into smooth 5–10s video clips with 6 camera & 12 motion presets.",
    upsellLabel: "Animate characters into 5–10s uncensored video clips",
  },
  {
    tab: "library",
    icon: Images,
    title: "100% Private Vault & Darkroom",
    badge: "Zero Public Feed",
    previewImg: "/showcase/demo-upscale-after.jpg",
    desc: "Full-screen Darkroom Lightbox, multi-select bulk download, character filter & 1-click seed recreate.",
    upsellLabel: "Unlock your private Uncensored Studio vault",
  },
];

// Shared ladder (shared/uncensoredPlans.ts) — same IDs/prices the server bills.
const FALLBACK_PLANS = UNCENSORED_PLANS;

export default function Uncensored() {
  const [ageChecked, setAgeChecked] = useState(false);
  // Default to the cheapest way in. 7/7 card checkouts in Oct 2026 expired
  // unpaid; most were accounts under a minute old sent to a $19.99 page. The
  // 30-day card still carries the "Best value" badge for people who want it.
  const [selectedPlanId, setSelectedPlanId] = useState("uncensored-day");

  // Intent carried back through sign-in (see shared/returnTo.ts). Visitors used
  // to authenticate from this page and land in the SFW studio, losing the thing
  // they came for; now they return here, to the exact card they clicked.
  const conversionCardRef = useRef<HTMLDivElement | null>(null);
  const checkoutCardRef = useRef<HTMLDivElement | null>(null);
  const freePromptRef = useRef<HTMLTextAreaElement | null>(null);
  // Where a render shows its progress and where its result lands. Starting a
  // preview from a card elsewhere on the page scrolls here: people who clicked
  // a character card saw nothing change, clicked again (which then opened the
  // pass offer) or went to /gallery to look for the image.
  const freeProgressRef = useRef<HTMLDivElement | null>(null);
  const previewImageRef = useRef<HTMLImageElement | null>(null);
  const resumedIntent = useRef(false);
  const finishedFreeIds = useRef(new Set<number>());
  // The 18+ confirmation succeeded in this page view. The status query takes a
  // round-trip to say so; the card must not wait for it to show the render.
  const [ageJustConfirmed, setAgeJustConfirmed] = useState(false);
  const [returnIntent, setReturnIntent] = useState<"free" | "buy" | null>(null);
  const restoredIntent = useRef(false);
  const [autoUnlockPlanId, setAutoUnlockPlanId] = useState<string | null>(null);
  const autoUnlockedRef = useRef(false);
  const [studioIntent, setStudioIntent] = useState<{
    tab: UncensoredStudioTab;
    focusId: number | null;
    label: string;
  } | null>(null);
  const [selectedPreviewId, setSelectedPreviewId] = useState<number | null>(null);

  const { data: me, isLoading: meLoading } = trpc.auth.me.useQuery();
  const isAuthed = !!me;

  const { data: status, refetch } = trpc.uncensored.status.useQuery(undefined, {
    enabled: isAuthed,
    refetchInterval: (q) => (q.state.data?.active ? false : autoUnlockPlanId ? 2500 : 8000),
  });

  const myImages = trpc.uncensored.myUncensoredImages.useQuery(undefined, {
    enabled: isAuthed && !!status?.ageConfirmed && !status?.active,
  });

  const myReferral = trpc.referral.getMyReferral.useQuery(undefined, {
    enabled: isAuthed,
  });

  const confirmAge = trpc.uncensored.confirmAge.useMutation({
    onSuccess: () => {
      setAgeJustConfirmed(true);
      refetch();
      toast.success("Unlocked — your 3 free previews are ready.");
    },
    onError: (e) => toast.error(e.message),
  });

  const unlockWithCredits = trpc.uncensored.unlockWithCredits.useMutation({
    onSuccess: () => {
      track("checkout_started", { kind: "uncensored_credits", plan: selectedPlanId });
      setAutoUnlockPlanId(null);
      refetch();
      toast.success("Uncensored Pass unlocked! Entering the Studio…");
    },
    onError: (e) => toast.error(e.message),
  });

  const purchaseCredits = trpc.pricing.purchaseCredits.useMutation({
    onSuccess: (res) => {
      if (res.url) {
        track("checkout_redirected", { kind: "credit_pack", surface: "uncensored", plan: selectedPlanId });
        window.location.href = res.url;
      } else {
        toast.error("Couldn't open checkout. Please try again.");
      }
    },
    onError: (e) => toast.error(e.message),
  });

  const [freePrompt, setFreePrompt] = useState("");
  const [freeStyle, setFreeStyle] = useState("realistic");
  const [freeAspect, setFreeAspect] = useState(DEFAULT_UNCENSORED_ASPECT);
  const [freeResultUrl, setFreeResultUrl] = useState<string | null>(null);
  // The preview renders on our own GPU as a background job: the click returns
  // a generationId in ~1s and we poll freeStatus until it lands. Holding one
  // request open for the whole render (up to minutes) got silently re-sent
  // by the browser and ran the same prompt twice — costing the visitor two of
  // their three free previews for one click.
  const [pendingFreeId, setPendingFreeId] = useState<number | null>(null);
  const [freeStartedAt, setFreeStartedAt] = useState<number | null>(null);
  const revealPreview = () => {
    window.setTimeout(() => previewImageRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
  };
  const freeGen = trpc.uncensored.freeGenerate.useMutation({
    onSuccess: (data) => {
      if (data.status === "completed" && data.url) {
        finishedFreeIds.current.add(data.generationId);
        setFreeResultUrl(data.url);
        setSelectedPreviewId(data.generationId);
        setFreeStartedAt(null);
        refetch();
        myImages.refetch();
        track("generation_completed", { kind: "uncensored_free" });
        toast.success("Done — that's a free preview.");
        revealPreview();
        return;
      }
      if (data.status === "failed") {
        setFreeStartedAt(null);
        toast.error("Generation failed — please try again.");
        return;
      }
      setPendingFreeId(data.generationId);
    },
    onError: (e) => {
      setFreeStartedAt(null);
      toast.error(e.message);
    },
  });
  const freeStatus = trpc.uncensored.freeStatus.useQuery(
    { generationId: pendingFreeId ?? 0 },
    {
      enabled: pendingFreeId != null,
      refetchInterval: (q) => (q.state.data && q.state.data.status !== "processing" ? false : 3000),
    },
  );
  useEffect(() => {
    const d = freeStatus.data;
    if (!d || pendingFreeId == null || d.status === "processing") return;
    const finishedId = pendingFreeId;
    // The status query still names this id until its refetch lands; remember it
    // is done so the resume effect below does not start polling it again.
    finishedFreeIds.current.add(finishedId);
    setPendingFreeId(null);
    setFreeStartedAt(null);
    refetch();
    myImages.refetch();
    if (d.status === "completed" && d.url) {
      setFreeResultUrl(d.url);
      setSelectedPreviewId(finishedId);
      track("generation_completed", { kind: "uncensored_free" });
      toast.success("Done — that's a free preview.");
      revealPreview();
    } else {
      toast.error("Generation failed — that preview wasn't counted. Please try again.");
    }
  }, [freeStatus.data, pendingFreeId, refetch, myImages]);
  const freeBusy = freeGen.isPending || pendingFreeId != null;

  // Show the render where the visitor is looking, whichever card started it.
  useEffect(() => {
    if (!freeBusy) return;
    freeProgressRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [freeBusy]);

  // A preview that was still rendering when the page was reloaded or left
  // (people go to /gallery looking for it) picks its spinner back up here.
  const serverPendingFreeId = status?.pendingFreeGenerationId ?? null;
  useEffect(() => {
    if (serverPendingFreeId == null || pendingFreeId != null || freeGen.isPending) return;
    if (finishedFreeIds.current.has(serverPendingFreeId)) return;
    setPendingFreeId(serverPendingFreeId);
    setFreeStartedAt((t) => t ?? Date.now());
  }, [serverPendingFreeId, pendingFreeId, freeGen.isPending]);

  const plans = status?.plans ?? FALLBACK_PLANS;
  const selectedPlan = plans.find((p) => p.id === selectedPlanId) ?? plans[plans.length - 1];
  const active = !!status?.active;
  const ageConfirmed = !!status?.ageConfirmed || ageJustConfirmed;
  const freeLimit = status?.freeLimit ?? 3;
  const freeRemaining = status ? status.freeRemaining : freeLimit;
  const previewHistory = myImages.data ?? [];
  const activePreviewItem =
    previewHistory.find((img) => img.id === selectedPreviewId) ?? previewHistory[0] ?? null;
  const displayPreviewUrl = activePreviewItem?.imageUrl ?? freeResultUrl;
  const displayPreviewId = activePreviewItem?.id ?? selectedPreviewId;

  // Ask for money only after they have seen the product. Until this visitor
  // has rendered a free preview the pass card stays secondary (plans visible,
  // buy buttons folded away) and the real offer sits under the finished image.
  // Anyone who arrived specifically to buy (plan= link, Stripe/BTC round-trip,
  // a Studio tool upsell) still gets the full card at once.
  const hasPreviewed = active || !!freeResultUrl || previewHistory.length > 0 || freeRemaining < freeLimit;
  const [showOfferEarly, setShowOfferEarly] = useState(false);
  const offerPrimary =
    hasPreviewed || showOfferEarly || returnIntent === "buy" || !!autoUnlockPlanId || !!studioIntent;
  const entryPlan = plans.reduce((cheapest, p) => (p.creditPackPriceUsd < cheapest.creditPackPriceUsd ? p : cheapest), plans[0]);
  const postPreviewOfferTracked = useRef(false);
  useEffect(() => {
    if (!displayPreviewUrl || active || postPreviewOfferTracked.current) return;
    postPreviewOfferTracked.current = true;
    track("paywall_viewed", { surface: "uncensored", placement: "post-preview" });
  }, [displayPreviewUrl, active]);

  const triggerStudioUpsell = (tab: UncensoredStudioTab, label: string) => {
    setStudioIntent({ tab, focusId: displayPreviewId ?? null, label });
    track("paywall_viewed", { surface: "uncensored", upsellTab: tab });
    checkoutCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  // Warm the GPU worker the moment we know this visitor can render (pass
  // holder, or a free preview left), so the ~1-2 minute weight load happens
  // while they type instead of after they click. Once per page load; the
  // server rate-limits it globally and never errors back.
  const warm = trpc.uncensored.warm.useMutation();
  const warmedRef = useRef(false);
  useEffect(() => {
    if (warmedRef.current || !isAuthed || !status) return;
    if (!ageConfirmed) return;
    if (!active && freeRemaining <= 0) return;
    warmedRef.current = true;
    warm.mutate(undefined, { onError: () => {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthed, status, ageConfirmed, active, freeRemaining]);

  // Read the intent the sign-in or Stripe round-trip carried back.
  useEffect(() => {
    track("paywall_viewed", { surface: "uncensored" });
    const params = new URLSearchParams(window.location.search);
    const plan = params.get("plan") ?? params.get("pass");
    if (plan && UNCENSORED_PLANS.some((p) => p.id === plan)) setSelectedPlanId(plan);
    const tabParam = params.get("tab") as UncensoredStudioTab | null;
    const focusParam = params.get("focus");
    if (tabParam && VALID_STUDIO_TABS.includes(tabParam)) {
      const toolLabel = STUDIO_SHOWCASE_TOOLS.find((t) => t.tab === tabParam)?.title ?? "Uncensored Studio";
      const parsedFocus = focusParam ? Number(focusParam) : null;
      setStudioIntent({
        tab: tabParam,
        focusId: parsedFocus && Number.isFinite(parsedFocus) ? parsedFocus : null,
        label: `Open ${toolLabel} in Uncensored Studio`,
      });
    }
    const autoUnlock = params.get("auto_unlock");
    if (autoUnlock && UNCENSORED_PLANS.some((p) => p.id === autoUnlock)) {
      setSelectedPlanId(autoUnlock);
      setAutoUnlockPlanId(autoUnlock);
      setReturnIntent("buy");
      if (params.get("credit_success") === "true") {
        track("checkout_completed", { kind: "credit_pack", surface: "uncensored" });
        toast.success("Credits added! Unlocking your Uncensored Pass…");
      } else if (params.get("canceled") === "true") {
        // Stripe's cancel_url: the buyer reached the hosted page and backed out.
        track("checkout_canceled", { kind: "credit_pack", surface: "uncensored", plan: autoUnlock });
      }
    }
    if (params.has("auto_unlock") || params.has("credit_success")) {
      params.delete("auto_unlock");
      params.delete("credit_success");
      const search = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`,
      );
    }
    // A prompt handed over from the Workspace or demo (see shared/adultRouting)
    // — carry it in so they don't retype what they already wrote.
    const carried = params.get("prompt");
    if (carried) setFreePrompt(carried.slice(0, 1000));
    if (params.get("start") === "1") setReturnIntent("free");
    else if (plan || tabParam) setReturnIntent("buy");
  }, []);

  // Automatically unlock or extend the pass once Stripe webhook settles the credit pack.
  useEffect(() => {
    if (!autoUnlockPlanId || !isAuthed || !status) return;
    if (status.active) {
      setAutoUnlockPlanId(null);
      return;
    }
    if (autoUnlockedRef.current) return;
    if (!status.ageConfirmed) return;
    const targetPlan = plans.find((p) => p.id === autoUnlockPlanId);
    if (!targetPlan) return;
    if ((status.creditBalance ?? 0) >= targetPlan.creditPrice && !unlockWithCredits.isPending) {
      autoUnlockedRef.current = true;
      unlockWithCredits.mutate({ planId: autoUnlockPlanId });
    }
  }, [autoUnlockPlanId, isAuthed, status, plans, unlockWithCredits]);

  // Once entitlement has loaded, put the visitor ON the free preview — that is
  // the leak: 21 age-confirmed accounts never generated because the hero sat
  // above the fold and the prompt never got focus. Skip only if they came
  // back specifically to buy (plan= in the URL).
  //
  // This used to wait for the 18+ box to be confirmed, which is exactly the
  // step people were not finding: they signed in, came back to the hero at the
  // top of the page, and the box they had to tick was two screens down. Of 136
  // sign-ups that returned here in the 28 days to 2026-12-08, 30 never ticked
  // it. Now anyone with previews left is put on the card, confirmed or not,
  // and so is a signed-out visitor who asked for the free preview (start=1).
  useEffect(() => {
    if (restoredIntent.current) return;
    if (returnIntent === "buy" || meLoading) return;
    if (isAuthed) {
      if (!status || active || freeRemaining <= 0) return;
    } else if (returnIntent !== "free") {
      return;
    }
    restoredIntent.current = true;
    conversionCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    // Only raise the keyboard when there is something left to type.
    window.setTimeout(() => {
      if (!freePromptRef.current?.value) freePromptRef.current?.focus();
    }, 400);
  }, [returnIntent, meLoading, isAuthed, status, active, freeRemaining]);

  /**
   * Sign-in URL that comes back to THIS page with everything intact.
   *
   * Keeps whatever is already in the query — above all a `prompt` handed over
   * from the Workspace or demo — so a visitor who has to authenticate first
   * doesn't lose what they typed on the way in.
   */
  const loginUrlKeepingIntent = (extra?: Record<string, string>) => {
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(extra ?? {})) params.set(k, v);
    return getLoginUrl(`/uncensored?${params.toString()}`);
  };

  /**
   * The one button on the not-yet-confirmed card: take the visitor from
   * wherever they are to a rendering preview in as few steps as the law allows.
   *
   *  - signed out: remember the prompt and whether they ticked 18+, sign in,
   *    and finish the job when they come back (see the resume effect below);
   *  - signed in: record the tick and, if they named a prompt, render it now.
   *
   * Before this the same click only confirmed the age; the visitor then had to
   * find the prompt field and press a second button.
   */
  const handleStartFree = async () => {
    const p = freePrompt.trim();
    if (!isAuthed) {
      saveFreePreviewIntent(browserStorage(), {
        prompt: p,
        style: freeStyle,
        aspect: freeAspect,
        ageAttested: ageChecked,
      });
      window.location.href = loginUrlKeepingIntent({ start: "1" });
      return;
    }
    if (!ageConfirmed) {
      if (!ageChecked) {
        toast.error("Please confirm you are 18 or older.");
        return;
      }
      try {
        await confirmAge.mutateAsync({ confirmed: true });
      } catch {
        return; // confirmAge's onError already told them
      }
    }
    if (p.length >= 3 && freeRemaining > 0 && !freeBusy) handleFreeGenerate(p);
  };

  const handleFreeGenerate = (promptOverride?: string, styleOverride?: string, aspectOverride?: string) => {
    const p = (promptOverride ?? freePrompt).trim();
    if (p.length < 3) {
      toast.error("Describe what you want to create.");
      return;
    }
    const chosenStyle = styleOverride ?? freeStyle;
    const chosenAspect = aspectOverride ?? freeAspect;
    if (promptOverride) setFreePrompt(promptOverride);
    if (styleOverride) setFreeStyle(styleOverride);
    if (aspectOverride) setFreeAspect(aspectOverride);
    setFreeResultUrl(null);
    setFreeStartedAt(Date.now());
    track("generation_started", { kind: "uncensored_free" });
    freeGen.mutate({ prompt: p, style: chosenStyle, aspect: chosenAspect, requestId: newRequestId() });
  };

  // Back from sign-in: finish what they asked for before we sent them away.
  // Runs once per page load, as soon as the account's state is known, and the
  // stored intent is removed as it is read so a reload cannot replay it.
  useEffect(() => {
    if (resumedIntent.current || !isAuthed || !status) return;
    resumedIntent.current = true;
    const intent = takeFreePreviewIntent(browserStorage());
    const plan = planFreePreviewResume(intent, {
      passActive: !!status.active,
      ageConfirmed: !!status.ageConfirmed,
      freeRemaining: status.freeRemaining,
    });
    if (!intent || plan === "none") return;
    if (intent.prompt) setFreePrompt(intent.prompt);
    if (intent.style) setFreeStyle(intent.style);
    if (intent.aspect) setFreeAspect(intent.aspect);
    if (intent.ageAttested) setAgeChecked(true);
    // Came back to buy, or a preview of theirs is already rendering: restore
    // the fields, start nothing.
    if (plan === "prefill" || returnIntent === "buy" || autoUnlockPlanId || status.pendingFreeGenerationId) return;
    void (async () => {
      if (!status.ageConfirmed) {
        try {
          await confirmAge.mutateAsync({ confirmed: true });
        } catch {
          return;
        }
      }
      if (plan === "render") {
        handleFreeGenerate(intent.prompt, intent.style ?? undefined, intent.aspect ?? undefined);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthed, status]);

  const creditBalance = status?.creditBalance ?? 0;
  const requiredCredits = selectedPlan?.creditPrice ?? 2000;
  const hasEnoughCredits = creditBalance >= requiredCredits;

  const handleUnlockWithCredits = async () => {
    if (!isAuthed) {
      const extra: Record<string, string> = { plan: selectedPlanId };
      if (studioIntent?.tab) extra.tab = studioIntent.tab;
      if (studioIntent?.focusId) extra.focus = String(studioIntent.focusId);
      window.location.href = loginUrlKeepingIntent(extra);
      return;
    }
    if (!ageConfirmed) {
      if (!ageChecked) {
        toast.error("Please confirm you are 18 or older.");
        return;
      }
      await confirmAge.mutateAsync({ confirmed: true });
    }
    if (!hasEnoughCredits) {
      const packId = selectedPlan?.creditPackId ?? "pack-2500";
      track("checkout_started", { kind: "credit_pack", pack: packId, surface: "uncensored", plan: selectedPlanId });
      const returnParams = new URLSearchParams({ auto_unlock: selectedPlanId });
      if (studioIntent?.tab) returnParams.set("tab", studioIntent.tab);
      if (studioIntent?.focusId) returnParams.set("focus", String(studioIntent.focusId));
      purchaseCredits.mutate({
        packId,
        origin: window.location.origin,
        returnPath: `/uncensored?${returnParams.toString()}`,
      });
      return;
    }
    unlockWithCredits.mutate({ planId: selectedPlanId });
  };

  const renderUnlockButton = (compact = false) => (
    <div className={compact ? "mt-3" : "mt-5"}>
      <Button
        onClick={handleUnlockWithCredits}
        disabled={unlockWithCredits.isPending || purchaseCredits.isPending || confirmAge.isPending || meLoading}
        size={compact ? "default" : "lg"}
        className="w-full bg-gradient-to-r from-rose-500 to-orange-500 text-sm font-semibold hover:opacity-90"
      >
        {unlockWithCredits.isPending || confirmAge.isPending ? (
          <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Unlocking…</>
        ) : purchaseCredits.isPending ? (
          <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Opening checkout…</>
        ) : !isAuthed ? (
          <><Lock className="mr-2 h-4 w-4" /> Sign in to unlock</>
        ) : hasEnoughCredits ? (
          <><Sparkles className="mr-2 h-4 w-4" /> Unlock with {requiredCredits} Credits (You have {creditBalance})</>
        ) : (
          <><Sparkles className="mr-2 h-4 w-4" /> Unlock w/ Card / Apple Pay · ${selectedPlan?.creditPackPriceUsd ?? 19.99}</>
        )}
      </Button>
    </div>
  );

  return (
    <PageLayout>
      <div className={`mx-auto px-4 py-12 sm:py-16 ${active ? "max-w-6xl" : "max-w-5xl"}`}>
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="relative overflow-hidden rounded-3xl border border-rose-500/35 bg-black/60 px-6 py-10 sm:px-10 sm:py-14 text-center shadow-[0_0_60px_-15px_rgba(244,63,94,0.3)]"
        >
          {/* Ambient looping video + radial rose/amber spotlight */}
          <video
            autoPlay
            muted
            loop
            playsInline
            preload="auto"
            poster="/showcase/uncensored-char-aria-nordic.jpg"
            className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-35"
          >
            <source src="/video/hero-bg.mp4?v=1080p" type="video/mp4" />
          </video>
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/70 via-black/55 to-black/90" />
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(244,63,94,0.28),transparent_65%)]" />
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_bottom_right,rgba(249,115,22,0.18),transparent_60%)]" />

          <div className="relative z-10">
            <div className="mx-auto mb-5 flex flex-wrap items-center justify-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-xs font-semibold text-rose-200 backdrop-blur-md">
                <Flame className="h-3.5 w-3.5 text-rose-400" />
                18+ · Zero Content Filter
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-200 backdrop-blur-md">
                <Zap className="h-3.5 w-3.5 text-emerald-400" />
                Card / Apple Pay via Credits
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-xs font-semibold text-white/90 backdrop-blur-md">
                <Shield className="h-3.5 w-3.5 text-cyan-300" />
                100% Private Vault
              </span>
            </div>
            <h1
              className="text-4xl font-extrabold tracking-tight text-white sm:text-5xl md:text-6xl"
              style={{ textShadow: "0 4px 30px rgba(0,0,0,0.85)" }}
            >
              Uncensored AI{" "}
              <span className="bg-gradient-to-r from-rose-400 via-orange-300 to-amber-200 bg-clip-text text-transparent">
                Image &amp; Video Studio
              </span>
            </h1>
            <p className="mx-auto mt-4 max-w-2xl text-base text-white/80 sm:text-lg">
              No content filter. 7 unfiltered open-source tools — Image Studio, 5–10s Video,
              Character Sheet, Outfit Swap, Brush Inpaint, Refine &amp; 4K Upscale — private by
              default. Unlock with credits purchased by card or Apple Pay.
            </p>
          </div>
        </motion.div>

        {active ? (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <UncensoredStudio
              until={status?.until ?? null}
              initialTab={studioIntent?.tab}
              initialFocusId={studioIntent?.focusId ?? displayPreviewId}
            />
          </motion.div>
        ) : (
          <>
            {/* ── Hero 4-Style Interactive Visual Showcase Strip ── */}
            <div className="mt-10 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                {
                  title: "Photoreal Boudoir",
                  badge: "85mm f/1.4 · Realistic",
                  img: "/showcase/uncensored-char-aria-nordic.jpg",
                  style: "realistic",
                  prompt: UNCENSORED_SCENE_RECIPES[0]!.prompt,
                },
                {
                  title: "Neon Cyber Siren",
                  badge: "Anamorphic · Cinematic",
                  img: "/showcase/uncensored-char-sora-cyber.jpg",
                  style: "cinematic",
                  prompt: UNCENSORED_SCENE_RECIPES[1]!.prompt,
                },
                {
                  title: "Dark Fantasy Empress",
                  badge: "Arcane Light · Fantasy",
                  img: "/showcase/uncensored-char-nyx-fantasy.jpg",
                  style: "fantasy",
                  prompt: UNCENSORED_SCENE_RECIPES[5]!.prompt,
                },
                {
                  title: "Uncensored Anime",
                  badge: "Cel-Shaded · Anime",
                  img: "/showcase/uncensored-char-kaia-anime.jpg",
                  style: "anime",
                  prompt: UNCENSORED_SCENE_RECIPES[6]!.prompt,
                },
              ].map((card) => (
                <button
                  key={card.title}
                  type="button"
                  onClick={() => {
                    if (freeBusy) {
                      // A render is already running: show it, do not swap its prompt.
                      freeProgressRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                      toast.info("Your preview is rendering — it appears here in a moment.");
                      return;
                    }
                    setFreePrompt(card.prompt);
                    setFreeStyle(card.style);
                    if (ageConfirmed && freeRemaining > 0) {
                      handleFreeGenerate(card.prompt, card.style, "portrait");
                    } else {
                      conversionCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                      toast.info(`Loaded "${card.title}" style — unlock free previews below to render.`);
                    }
                  }}
                  className="group relative aspect-[3/4] overflow-hidden rounded-2xl border border-rose-500/30 bg-black text-left shadow-lg transition-all hover:-translate-y-0.5 hover:border-rose-500 hover:shadow-rose-500/20"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={card.img}
                    alt={card.title}
                    className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/25 to-transparent" />
                  <span className="absolute top-2.5 left-2.5 rounded-full border border-rose-500/40 bg-black/70 px-2.5 py-0.5 text-[10px] font-semibold text-rose-200 backdrop-blur-sm">
                    {card.badge}
                  </span>
                  <div className="absolute inset-x-0 bottom-0 p-3.5">
                    <div className="text-sm font-bold text-white">{card.title}</div>
                    <div className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-rose-300">
                      <Sparkles className="h-3 w-3" /> Try this look free →
                    </div>
                  </div>
                </button>
              ))}
            </div>

            {/* ── Free taste — the conversion hook ──────────────────────────── */}
            <div className="mt-8" ref={conversionCardRef}>
              {!ageConfirmed ? (
                <div className="rounded-2xl border border-rose-500/30 bg-card/40 p-6 text-center">
                  <h2 className="text-lg font-semibold">Try it free — {freeLimit} uncensored previews</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Free account · no card · watermarked &amp; private. Confirm you&apos;re 18+ to unlock.
                  </p>
                  {/* The prompt is asked for here, before sign-in and before the
                      18+ tick, so one click can carry all three through: what
                      they type (or the prompt a landing page handed over) is
                      rendered as soon as they are signed in and confirmed. */}
                  <Textarea
                    ref={freePromptRef}
                    value={freePrompt}
                    onChange={(e) => setFreePrompt(e.target.value)}
                    placeholder="Describe what you want to create…"
                    rows={3}
                    maxLength={1000}
                    disabled={confirmAge.isPending}
                    className="mx-auto mt-4 max-w-xl resize-none text-left"
                  />
                  <label className="mt-4 flex items-center justify-center gap-2 text-sm">
                    <Checkbox checked={ageChecked} onCheckedChange={(v) => setAgeChecked(!!v)} />
                    I confirm I am 18 years of age or older.
                  </label>
                  <Button
                    onClick={handleStartFree}
                    disabled={confirmAge.isPending || meLoading}
                    className="mt-4 bg-gradient-to-r from-rose-500 to-orange-500 font-semibold hover:opacity-90"
                  >
                    {confirmAge.isPending ? (
                      <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Unlocking…</>
                    ) : isAuthed ? (
                      freePrompt.trim().length >= 3 ? (
                        <><Flame className="mr-2 h-4 w-4" /> Generate (free)</>
                      ) : (
                        "Unlock free previews"
                      )
                    ) : (
                      <><Lock className="mr-2 h-4 w-4" /> Sign in to start free</>
                    )}
                  </Button>
                </div>
              ) : (
                <div className="rounded-2xl border border-rose-500/30 bg-card/40 p-6">
                  {freeRemaining > 0 ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-lg font-semibold">Free uncensored preview</h2>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={freeBusy}
                            onClick={() => {
                              const recipe = pickRandomUncensoredSceneRecipe();
                              setFreePrompt(recipe.prompt);
                              setFreeStyle(recipe.style);
                              setFreeAspect(recipe.aspect);
                              toast.success(`Loaded "${recipe.label}" scene recipe`);
                            }}
                            className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/60 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-rose-500/40 hover:text-foreground disabled:opacity-40"
                          >
                            <Shuffle className="h-3 w-3 text-rose-400" /> Surprise me
                          </button>
                          <button
                            type="button"
                            disabled={freeBusy || freePrompt.trim().length < 3}
                            onClick={() => {
                              setFreePrompt(enhanceUncensoredPrompt(freePrompt, freeStyle));
                              toast.success("Prompt enhanced with studio lighting & lens direction.");
                            }}
                            className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/10 px-2.5 py-0.5 text-[11px] font-medium text-rose-200 transition-colors hover:bg-rose-500/20 disabled:opacity-40"
                          >
                            <Wand2 className="h-3 w-3 text-rose-400" /> Enhance prompt
                          </button>
                          <span className="text-xs text-muted-foreground">{freeRemaining} of {freeLimit} left</span>
                        </div>
                      </div>
                      <Textarea
                        ref={freePromptRef}
                        value={freePrompt}
                        onChange={(e) => setFreePrompt(e.target.value)}
                        placeholder="Describe what you want to create…"
                        rows={3}
                        maxLength={1000}
                        disabled={freeBusy}
                        className="mt-3 resize-none"
                      />
                      <div className="mt-3">
                        <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                          1-Click Scene Recipes (sets prompt, style &amp; aspect + renders free):
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {UNCENSORED_SCENE_RECIPES.map((recipe) => (
                            <button
                              key={recipe.id}
                              type="button"
                              disabled={freeBusy}
                              onClick={() => handleFreeGenerate(recipe.prompt, recipe.style, recipe.aspect)}
                              className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-background/40 py-1 pr-3 pl-1 text-left text-xs text-muted-foreground transition-colors hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200 disabled:opacity-50"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={recipe.imageUrl}
                                alt={recipe.label}
                                className="h-5 w-5 shrink-0 rounded-full object-cover ring-1 ring-rose-500/40"
                              />
                              <span className="font-medium text-foreground/90">{recipe.label}</span>
                              <span className="hidden text-[10px] opacity-70 sm:inline">· {recipe.style}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <span className="text-xs text-muted-foreground">Aspect:</span>
                        {UNCENSORED_ASPECTS.map((a) => (
                          <button
                            key={a.id}
                            type="button"
                            onClick={() => setFreeAspect(a.id)}
                            disabled={freeBusy}
                            className={`rounded-full border px-3 py-1 text-xs transition-colors ${freeAspect === a.id ? "border-rose-500 bg-rose-500/10 text-rose-300" : "border-border/60 text-muted-foreground hover:border-rose-500/40"}`}
                          >
                            {a.label}
                          </button>
                        ))}
                      </div>
                      {(status?.styles?.length ?? 0) > 0 && (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted-foreground">Style:</span>
                          {status!.styles.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => setFreeStyle(s.id)}
                              disabled={freeBusy}
                              className={`rounded-full border px-3 py-1 text-xs transition-colors ${freeStyle === s.id ? "border-rose-500 bg-rose-500/10 text-rose-300" : "border-border/60 text-muted-foreground hover:border-rose-500/40"}`}
                            >
                              {s.label}
                            </button>
                          ))}
                        </div>
                      )}
                      <div ref={freeProgressRef}>
                        <Button
                          onClick={() => handleFreeGenerate()}
                          disabled={freeBusy || freePrompt.trim().length < 3}
                          className="mt-3 w-full bg-gradient-to-r from-rose-500 to-orange-500 font-semibold hover:opacity-90"
                        >
                          {freeBusy ? (
                            <><Loader2 className="mr-2 h-5 w-5 animate-spin" /> Generating…</>
                          ) : (
                            <><Flame className="mr-2 h-5 w-5" /> Generate (free)</>
                          )}
                        </Button>
                        {freeBusy && <RenderWaitHint startedAt={freeStartedAt} />}
                      </div>
                    </>
                  ) : (
                    <div className="text-center">
                      <Flame className="mx-auto h-8 w-8 text-rose-500" />
                      <h2 className="mt-2 text-lg font-semibold">You&apos;ve used your {freeLimit} free previews</h2>
                      <p className="mt-1 text-sm text-muted-foreground">
                        Grab a pass below to unlock unlimited full-resolution renders, 5s video animation, face lock, and outfit swap on your creations.
                      </p>
                    </div>
                  )}

                  {displayPreviewUrl && (
                    <div className="mt-5 rounded-xl border border-rose-500/30 bg-black/25 p-4">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        ref={previewImageRef}
                        src={displayPreviewUrl}
                        alt="Your uncensored preview"
                        className="mx-auto max-h-[420px] rounded-xl border border-border/60"
                      />
                      {previewHistory.length > 1 && (
                        <div className="mt-3 flex items-center justify-center gap-2">
                          {previewHistory.slice(0, 6).map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => {
                                setSelectedPreviewId(item.id);
                                if (item.imageUrl) setFreeResultUrl(item.imageUrl);
                              }}
                              className={`overflow-hidden rounded-lg border transition-all ${
                                displayPreviewId === item.id
                                  ? "border-rose-500 ring-2 ring-rose-500/40"
                                  : "border-border/60 opacity-70 hover:opacity-100"
                              }`}
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={item.imageUrl ?? ""} alt="" className="h-12 w-12 object-cover" />
                            </button>
                          ))}
                        </div>
                      )}
                      {!active && (
                        <div className="mt-4 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-sm font-semibold text-rose-100">
                              Like it? Unlock the full Studio — unwatermarked, unlimited renders, 5s video.
                            </p>
                            <span className="text-xs text-rose-200/80">
                              {freeRemaining} free preview{freeRemaining === 1 ? "" : "s"} left
                            </span>
                          </div>
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {plans.map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => setSelectedPlanId(p.id)}
                                className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                                  p.id === selectedPlanId
                                    ? "border-rose-400 bg-rose-500/25 text-white"
                                    : "border-rose-500/40 text-rose-200 hover:bg-rose-500/15"
                                }`}
                              >
                                {p.label} · from ${p.creditPackPriceUsd.toFixed(2)}
                              </button>
                            ))}
                          </div>
                          {renderUnlockButton(true)}
                          <p className="mt-2 text-center text-[11px] text-muted-foreground">
                            One-time pass, no auto-renew. Card / Apple Pay bills a DreamForgeX credit pack and unlocks the pass when you return.
                          </p>
                        </div>
                      )}
                      <div className="mt-4">
                        <p className="text-center text-xs font-medium text-rose-300">
                          Continue with this creation in the Uncensored Pro Studio (select a tool to unlock):
                        </p>
                        <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("video", "Animate this image into a 5s video")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "video"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Film className="h-4 w-4 text-rose-400" />
                              Animate 5s Video
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("create", "Lock this character's face for new scenes")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "create"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <UserCheck className="h-4 w-4 text-rose-400" />
                              Lock Character Face
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("sheet", "Generate a 4-view turnaround sheet")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "sheet"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Grid2x2 className="h-4 w-4 text-rose-400" />
                              4-View Character Sheet
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("outfit", "Change outfit or restyle wardrobe")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "outfit"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Shirt className="h-4 w-4 text-rose-400" />
                              Virtual Outfit Swap
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("inpaint", "Brush inpaint & edit specific regions")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "inpaint"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Paintbrush className="h-4 w-4 text-rose-400" />
                              Brush Inpaint / Edit
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerStudioUpsell("refine", "Render unwatermarked full-HD & 4K refine")}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              studioIntent?.tab === "refine"
                                ? "border-rose-400 bg-rose-500/25 text-white ring-1 ring-rose-400/50"
                                : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <Sparkles className="h-4 w-4 text-rose-400" />
                              Remove Watermark &amp; 4K
                            </span>
                            <Lock className="h-3.5 w-3.5 text-rose-300/80" />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  <p className="mt-3 text-center text-xs text-muted-foreground">
                    No filter · private · watermarked. A pass unlocks unlimited, full-resolution, no-watermark generation.
                  </p>
                </div>
              )}
            </div>

            {/* 8 Signature Character Archetypes Visual Roster */}
            <div className="mt-12 rounded-2xl border border-rose-500/25 bg-card/30 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-rose-300">
                    <UserCheck className="h-3 w-3 text-rose-400" /> 8 Signature Studio Characters
                  </span>
                  <h2 className="mt-2 text-lg font-bold">
                    Spawn any character in 1 click — then lock her face across new scenes &amp; videos
                  </h2>
                </div>
                <span className="text-xs text-muted-foreground">
                  Click any portrait to try free or unlock Face Lock →
                </span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {UNCENSORED_CHARACTER_ARCHETYPES.map((arch) => (
                  <button
                    key={arch.id}
                    type="button"
                    onClick={() => {
                      if (freeBusy) {
                        // A second click on a portrait while the first one was
                        // rendering used to open the pass offer: 8 of the 78
                        // people who started a preview in the 28 days to
                        // 2026-12-08 were sent there within 5 seconds of it.
                        freeProgressRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                        toast.info("Your preview is rendering — it appears here in a moment.");
                        return;
                      }
                      setFreePrompt(arch.prompt);
                      setFreeStyle(arch.style);
                      if (ageConfirmed && freeRemaining > 0) {
                        handleFreeGenerate(arch.prompt, arch.style, "portrait");
                      } else {
                        triggerStudioUpsell("create", `Spawn ${arch.name} (${arch.tagline}) with Face Lock`);
                      }
                    }}
                    className="group relative aspect-[3/4] overflow-hidden rounded-xl border border-border/60 bg-black text-left transition-all hover:-translate-y-0.5 hover:border-rose-500 hover:shadow-lg hover:shadow-rose-500/15"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={arch.imageUrl}
                      alt={arch.name}
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/25 to-transparent" />
                    <span className="absolute top-2 left-2 rounded-full border border-rose-500/40 bg-black/70 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-rose-200">
                      {arch.style}
                    </span>
                    <div className="absolute inset-x-0 bottom-0 p-3">
                      <div className="text-sm font-bold text-white">{arch.name}</div>
                      <div className="text-[11px] text-zinc-300">{arch.tagline}</div>
                      <div className="mt-1 flex items-center gap-1 text-[10px] font-semibold text-rose-300">
                        <Sparkles className="h-3 w-3" />
                        {ageConfirmed && freeRemaining > 0 ? "Render free →" : "Unlock Face Lock →"}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Interactive 7-Tool Studio Showcase */}
            <div className="mt-12 rounded-2xl border border-rose-500/25 bg-card/30 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-rose-300">
                    <Sparkles className="h-3 w-3 text-rose-400" /> 7-Tool Uncensored Pro Suite
                  </span>
                  <h2 className="mt-2 text-lg font-bold">
                    Everything unlocked with any Uncensored Pass
                  </h2>
                </div>
                <span className="text-xs text-muted-foreground">
                  Click any tool to unlock &amp; open directly →
                </span>
              </div>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {STUDIO_SHOWCASE_TOOLS.map((tool) => {
                  const Icon = tool.icon;
                  const isSelected = studioIntent?.tab === tool.tab;
                  return (
                    <button
                      key={tool.tab}
                      type="button"
                      onClick={() => triggerStudioUpsell(tool.tab, `Open ${tool.title} in Uncensored Studio`)}
                      className={`group flex flex-col justify-between overflow-hidden rounded-xl border text-left transition-all ${
                        isSelected
                          ? "border-rose-500 bg-rose-500/15 ring-1 ring-rose-500/40"
                          : "border-border/60 bg-background/40 hover:border-rose-500/50 hover:bg-rose-500/10"
                      }`}
                    >
                      <div className="relative h-36 w-full overflow-hidden bg-black">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={tool.previewImg}
                          alt={tool.title}
                          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 to-transparent" />
                        <span className="absolute top-2.5 right-2.5 rounded-full border border-rose-500/40 bg-black/75 px-2.5 py-0.5 text-[10px] font-semibold text-rose-200 backdrop-blur-sm">
                          {tool.badge}
                        </span>
                        <div className="absolute bottom-2.5 left-3 flex items-center gap-2 text-sm font-bold text-white">
                          <Icon className="h-4 w-4 text-rose-400" />
                          {tool.title}
                        </div>
                      </div>
                      <div className="flex flex-1 flex-col justify-between p-4">
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {tool.desc}
                        </p>
                        <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-rose-300">
                          Unlock &amp; launch {tool.title} →
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Feature row */}
            <div className="mt-8 grid gap-4 sm:grid-cols-3">
              {[
                { icon: Flame, title: "Zero content filter", body: "Unfiltered open-source Flux, Wan 2.1 video & PuLID models — prompts standard tools reject just work." },
                { icon: Shield, title: "Private by default", body: "Uncensored creations never enter the public gallery, feeds, or share links." },
                { icon: CreditCard, title: "Unlock with Credits", body: "Use your existing credits or buy a pack with a card or Apple Pay from $4.99." },
              ].map((f) => (
                <div key={f.title} className="rounded-xl border border-border/60 bg-card/40 p-5">
                  <f.icon className="h-6 w-6 text-rose-500" />
                  <h3 className="mt-3 font-semibold">{f.title}</h3>
                  <p className="mt-1 text-sm text-muted-foreground">{f.body}</p>
                </div>
              ))}
            </div>

            {/* Pricing ladder and credit unlock */}
            <div
              ref={checkoutCardRef}
              className="mt-10 rounded-2xl border border-rose-500/30 bg-gradient-to-b from-rose-500/10 to-transparent p-6 sm:p-8"
            >
              {studioIntent && (
                <div className="mb-5 flex items-center justify-between rounded-xl border border-rose-500/40 bg-rose-500/15 px-4 py-3 text-sm text-rose-200">
                  <span className="flex items-center gap-2 font-medium">
                    <Sparkles className="h-4 w-4 shrink-0 text-rose-400" />
                    Unlocking pass to: {studioIntent.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => setStudioIntent(null)}
                    className="text-xs text-rose-300/80 hover:text-white"
                  >
                    Clear
                  </button>
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-3">
                {plans.map((p) => {
                  const isSelected = p.id === selectedPlanId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setSelectedPlanId(p.id)}
                      className={`relative rounded-xl border p-4 text-left transition-colors ${
                        isSelected
                          ? "border-rose-500 bg-rose-500/10 ring-1 ring-rose-500/40"
                          : "border-border/60 bg-card/40 hover:border-rose-500/40"
                      }`}
                    >
                      {p.highlight && (
                        <span className="absolute -top-2 right-3 rounded-full bg-gradient-to-r from-rose-500 to-orange-500 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                          Best value
                        </span>
                      )}
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-2xl font-bold">${p.creditPackPriceUsd}</span>
                        <span className="text-xs font-medium text-rose-300">or {p.creditPrice.toLocaleString()} cr</span>
                      </div>
                      <div className="text-[11px] text-muted-foreground">Credit pack price</div>
                      <div className="mt-1 text-sm font-medium">{p.label}</div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {p.durationDays} day{p.durationDays > 1 ? "s" : ""}
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground/80">{p.tagline}</div>
                    </button>
                  );
                })}
              </div>
              <p className="mt-4 text-center text-xs text-muted-foreground">
                One-time pass, no auto-renew.{" "}
                {selectedPlan && hasEnoughCredits ? (
                  <>
                    You have {creditBalance.toLocaleString()} credits; the {selectedPlan.label} uses{" "}
                    {selectedPlan.creditPrice.toLocaleString()} of them.
                  </>
                ) : selectedPlan ? (
                  <>
                    Card / Apple Pay: ${selectedPlan.creditPackPriceUsd} buys a{" "}
                    {selectedPlan.creditPackTotalCredits.toLocaleString()}-credit pack. The {selectedPlan.label} uses{" "}
                    {selectedPlan.creditPrice.toLocaleString()} and the other{" "}
                    {(selectedPlan.creditPackTotalCredits - selectedPlan.creditPrice).toLocaleString()} stay in your
                    balance for generations.
                  </>
                ) : (
                  <>Card / Apple Pay buys a DreamForgeX credit pack; the pass is unlocked from it.</>
                )}
              </p>

              {offerPrimary ? (
                <>
                  {!active && !ageConfirmed && (
                    <label className="mt-5 flex items-center justify-center gap-2 text-sm">
                      <Checkbox checked={ageChecked} onCheckedChange={(v) => setAgeChecked(!!v)} />
                      I confirm I am 18 years of age or older.
                    </label>
                  )}
                  {renderUnlockButton()}
                  <p className="mt-3 text-center text-xs text-muted-foreground">
                    Credits unlock the Studio immediately.
                  </p>
                </>
              ) : (
                <div className="mt-5 text-center">
                  <p className="text-sm text-muted-foreground">
                    Passes from ${entryPlan.creditPackPriceUsd.toFixed(2)}. Your {freeLimit} free previews come first — the unlock offer
                    appears under your first render.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-3">
                    <Button
                      onClick={() => {
                        if (!isAuthed) {
                          window.location.href = loginUrlKeepingIntent({ start: "1" });
                          return;
                        }
                        conversionCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                        window.setTimeout(() => freePromptRef.current?.focus(), 400);
                      }}
                      disabled={meLoading}
                      className="bg-gradient-to-r from-rose-500 to-orange-500 font-semibold hover:opacity-90"
                    >
                      <Flame className="mr-2 h-4 w-4" />
                      {isAuthed ? "Render a free preview first" : `Start with ${freeLimit} free previews`}
                    </Button>
                    <button
                      type="button"
                      onClick={() => setShowOfferEarly(true)}
                      className="text-xs text-rose-200/80 underline-offset-2 hover:text-white hover:underline"
                    >
                      I&apos;ve decided — show the unlock options
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Share-to-Earn Free Uncensored Pass Referral Banner */}
            <div className="mt-6 rounded-2xl border border-emerald-500/30 bg-gradient-to-r from-emerald-950/40 via-black/60 to-cyan-950/30 p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 border border-emerald-500/40 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                    <Sparkles className="h-3 w-3 text-emerald-400" />
                    Share &amp; Earn Free Pass
                  </span>
                  <span className="text-xs font-semibold text-white/85">
                    Give +50 Credits · Get +100 Credits per Friend
                  </span>
                </div>
                <p className="text-xs sm:text-sm text-muted-foreground">
                  Invite 4 friends with your personal link to earn <strong className="text-emerald-300">400 credits</strong> — enough to unlock a <strong className="text-white">24-Hour Uncensored Day Pass for free</strong>.
                </p>
              </div>
              {isAuthed ? (
                <Button
                  type="button"
                  size="sm"
                  className="shrink-0 bg-gradient-to-r from-emerald-500 to-teal-500 text-white font-semibold hover:opacity-90"
                  onClick={async () => {
                    const code = myReferral.data?.code;
                    const link = code
                      ? `${window.location.origin}/uncensored?ref=${encodeURIComponent(code)}`
                      : `${window.location.origin}/uncensored`;
                    try {
                      await navigator.clipboard.writeText(link);
                      toast.success("Referral link copied! You earn +100 credits for every friend who signs up.");
                    } catch {
                      toast.error("Couldn't copy referral link.");
                    }
                  }}
                >
                  <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                  {myReferral.data?.code
                    ? `Copy Link (?ref=${myReferral.data.code})`
                    : "Copy Referral Link (+100 Cr)"}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="shrink-0 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/15"
                  onClick={() => (window.location.href = loginUrlKeepingIntent({ start: "1" }))}
                >
                  Sign In to Get Your Link →
                </Button>
              )}
            </div>

            <div className="mx-auto mt-14 max-w-2xl text-center">
              <h2 className="text-xl font-semibold">How credit unlocks work</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                Use credits you already have, or buy a credit pack with a card or Apple Pay. The pass unlocks on return from checkout and leftover credits stay in your balance.
              </p>
            </div>

            {/* FAQ — same content is emitted as FAQPage JSON-LD from app/uncensored/page.tsx */}
            <div className="mt-14">
              <h2 className="text-center text-xl font-semibold">Frequently asked questions</h2>
              <div className="mx-auto mt-6 max-w-2xl space-y-3">
                {UNCENSORED_FAQ.map((f) => (
                  <details key={f.q} className="group rounded-xl border border-border/60 bg-card/40 p-4">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 font-medium">
                      {f.q}
                      <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                    </summary>
                    <p className="mt-2 text-sm text-muted-foreground">{f.a}</p>
                  </details>
                ))}
              </div>
            </div>

            {/* SEO silo internal links — give the /uncensored/* landers crawl
                equity from this indexed page (descriptive anchor text). */}
            <div className="mt-14">
              <h2 className="text-center text-xl font-semibold">Explore uncensored generators</h2>
              <div className="mx-auto mt-5 flex max-w-3xl flex-wrap justify-center gap-2">
                {UNCENSORED_SILO_LINKS.map((l) => (
                  <a
                    key={l.slug}
                    href={`/uncensored/${l.slug}`}
                    className="rounded-full border border-border/60 bg-card/40 px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-rose-500/40 hover:text-rose-300"
                  >
                    {l.label}
                  </a>
                ))}
              </div>
            </div>

            <p className="mt-12 text-center text-xs text-muted-foreground">
              All content is AI-generated and fictional. No real individuals are depicted.
              You are responsible for complying with the laws of your jurisdiction.{" "}
              <a href="/takedown" className="underline underline-offset-2 hover:text-foreground">
                Report content
              </a>
              .
            </p>
          </>
        )}
      </div>
    </PageLayout>
  );
}
