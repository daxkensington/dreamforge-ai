import { describe, expect, it } from "vitest";
import {
  FREE_PREVIEW_INTENT_KEY,
  FREE_PREVIEW_INTENT_TTL_MS,
  parseFreePreviewIntent,
  planFreePreviewResume,
  saveFreePreviewIntent,
  serializeFreePreviewIntent,
  takeFreePreviewIntent,
  type IntentStorage,
} from "./freePreviewIntent";

function memoryStorage(): IntentStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const NOW = 1_800_000_000_000;

describe("free preview intent round-trip", () => {
  it("carries the prompt, style, aspect and the 18+ tick across sign-in", () => {
    const storage = memoryStorage();
    expect(
      saveFreePreviewIntent(storage, { prompt: "  a knight in the rain  ", style: "cinematic", aspect: "portrait", ageAttested: true }, NOW),
    ).toBe(true);
    const intent = takeFreePreviewIntent(storage, NOW + 90_000);
    expect(intent).toEqual({ prompt: "a knight in the rain", style: "cinematic", aspect: "portrait", ageAttested: true, savedAt: NOW });
  });

  it("is consumed once: a reload cannot replay it", () => {
    const storage = memoryStorage();
    saveFreePreviewIntent(storage, { prompt: "a castle", ageAttested: true }, NOW);
    expect(takeFreePreviewIntent(storage, NOW + 1)).not.toBeNull();
    expect(storage.data.has(FREE_PREVIEW_INTENT_KEY)).toBe(false);
    expect(takeFreePreviewIntent(storage, NOW + 2)).toBeNull();
  });

  it("expires, and removes the stale entry", () => {
    const storage = memoryStorage();
    saveFreePreviewIntent(storage, { prompt: "a castle", ageAttested: true }, NOW);
    expect(takeFreePreviewIntent(storage, NOW + FREE_PREVIEW_INTENT_TTL_MS + 1)).toBeNull();
    expect(storage.data.has(FREE_PREVIEW_INTENT_KEY)).toBe(false);
  });

  it("only treats a literal true as an 18+ tick", () => {
    const base = { prompt: "a castle", style: null, aspect: null, savedAt: NOW };
    for (const ageAttested of ["true", 1, "yes", null, undefined, {}]) {
      const parsed = parseFreePreviewIntent(JSON.stringify({ ...base, ageAttested }), NOW);
      expect(parsed?.ageAttested, `ageAttested=${JSON.stringify(ageAttested)}`).toBe(false);
    }
    expect(parseFreePreviewIntent(JSON.stringify({ ...base, ageAttested: true }), NOW)?.ageAttested).toBe(true);
    // Not ticking the box is stored as not ticked.
    expect(parseFreePreviewIntent(serializeFreePreviewIntent({ prompt: "a castle" }, NOW), NOW)?.ageAttested).toBe(false);
  });

  it("rejects malformed, future-dated and oversized values", () => {
    expect(parseFreePreviewIntent(null, NOW)).toBeNull();
    expect(parseFreePreviewIntent("", NOW)).toBeNull();
    expect(parseFreePreviewIntent("not json", NOW)).toBeNull();
    expect(parseFreePreviewIntent("[]", NOW)).toBeNull();
    expect(parseFreePreviewIntent(JSON.stringify({ prompt: "x", ageAttested: true }), NOW)).toBeNull();
    expect(parseFreePreviewIntent(JSON.stringify({ prompt: 5, ageAttested: true, savedAt: NOW }), NOW)).toBeNull();
    expect(parseFreePreviewIntent(JSON.stringify({ prompt: "x", ageAttested: true, savedAt: NOW + 60_000 }), NOW)).toBeNull();
    expect(parseFreePreviewIntent("x".repeat(5000), NOW)).toBeNull();
  });

  it("bounds the prompt and drops style or aspect values that are not short tokens", () => {
    const parsed = parseFreePreviewIntent(
      serializeFreePreviewIntent({ prompt: "p".repeat(3000), style: "<script>", aspect: "portrait", ageAttested: true }, NOW),
      NOW,
    );
    expect(parsed?.prompt).toHaveLength(1000);
    expect(parsed?.style).toBeNull();
    expect(parsed?.aspect).toBe("portrait");
  });

  it("never throws when storage is missing or blocked", () => {
    const blocked: IntentStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(saveFreePreviewIntent(blocked, { prompt: "a castle" }, NOW)).toBe(false);
    expect(takeFreePreviewIntent(blocked, NOW)).toBeNull();
    expect(saveFreePreviewIntent(null, { prompt: "a castle" }, NOW)).toBe(false);
    expect(takeFreePreviewIntent(undefined, NOW)).toBeNull();
  });
});

describe("planFreePreviewResume", () => {
  const intent = (over: Partial<{ prompt: string; ageAttested: boolean }> = {}) => ({
    prompt: "a knight in the rain",
    style: "cinematic",
    aspect: "portrait",
    ageAttested: true,
    savedAt: NOW,
    ...over,
  });
  const fresh = { passActive: false, ageConfirmed: false, freeRemaining: 3 };

  it("renders straight away when they ticked 18+ and named a prompt before signing in", () => {
    expect(planFreePreviewResume(intent(), fresh)).toBe("render");
  });

  it("renders for an account that already confirmed its age, tick or no tick", () => {
    expect(planFreePreviewResume(intent({ ageAttested: false }), { ...fresh, ageConfirmed: true })).toBe("render");
  });

  it("never confirms an age the visitor did not attest", () => {
    expect(planFreePreviewResume(intent({ ageAttested: false }), fresh)).toBe("prefill");
    expect(planFreePreviewResume(intent({ ageAttested: false, prompt: "" }), fresh)).toBe("none");
  });

  it("records the tick but renders nothing when there is no prompt", () => {
    expect(planFreePreviewResume(intent({ prompt: "" }), fresh)).toBe("confirm");
    expect(planFreePreviewResume(intent({ prompt: "ab" }), fresh)).toBe("confirm");
    // Already confirmed and no prompt: nothing left to do.
    expect(planFreePreviewResume(intent({ prompt: "" }), { ...fresh, ageConfirmed: true })).toBe("none");
  });

  it("never spends a preview for a pass holder or an account with none left", () => {
    expect(planFreePreviewResume(intent(), { ...fresh, passActive: true })).toBe("none");
    expect(planFreePreviewResume(intent(), { ...fresh, freeRemaining: 0 })).toBe("prefill");
    expect(planFreePreviewResume(intent({ prompt: "" }), { ...fresh, freeRemaining: 0 })).toBe("none");
  });

  it("does nothing without an intent", () => {
    expect(planFreePreviewResume(null, fresh)).toBe("none");
  });
});
