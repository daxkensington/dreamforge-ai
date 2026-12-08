/**
 * What a visitor asked for on /uncensored before we sent them to sign in.
 *
 * Measured over 28 days to 2026-12-08: of 233 sign-ups, 88 never ticked the
 * 18+ box after coming back and another 66 ticked it and never rendered
 * anything. The page asked for everything twice: the visitor chose a prompt,
 * was sent to sign in, and returned to the top of the page with an unticked
 * box, an "Unlock" button and an empty prompt field still ahead of them.
 *
 * This carries the first ask across the sign-in round-trip so the page can
 * finish it: the prompt, the style, and whether they had already ticked the
 * 18+ box. The attestation is only ever recorded as true when the visitor
 * ticked the box themselves, it lives in this browser's own storage (never in
 * a URL, which can be shared), and it expires quickly.
 */

export const FREE_PREVIEW_INTENT_KEY = "dfx_free_preview_intent";

/** Long enough for an OAuth or e-mail-link sign-in, short enough to be the same sitting. */
export const FREE_PREVIEW_INTENT_TTL_MS = 30 * 60_000;

const MAX_PROMPT = 1000;

export interface FreePreviewIntent {
  prompt: string;
  style: string | null;
  aspect: string | null;
  /** The visitor ticked "I am 18 or older" before signing in. */
  ageAttested: boolean;
  savedAt: number;
}

/** The slice of the Web Storage API this needs; lets tests pass a plain object. */
export interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const shortToken = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9_-]{1,32}$/i.test(value) ? value : null;

export function serializeFreePreviewIntent(
  input: { prompt?: string | null; style?: string | null; aspect?: string | null; ageAttested?: boolean },
  now: number = Date.now(),
): string {
  const intent: FreePreviewIntent = {
    prompt: (input.prompt ?? "").trim().slice(0, MAX_PROMPT),
    style: shortToken(input.style),
    aspect: shortToken(input.aspect),
    ageAttested: input.ageAttested === true,
    savedAt: now,
  };
  return JSON.stringify(intent);
}

/**
 * Read a stored intent back. Anything malformed, from the future, or older
 * than the TTL is treated as absent: a stale tick must never confirm an age.
 */
export function parseFreePreviewIntent(raw: string | null | undefined, now: number = Date.now()): FreePreviewIntent | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.savedAt !== "number" || !Number.isFinite(v.savedAt)) return null;
  const age = now - v.savedAt;
  if (age < 0 || age > FREE_PREVIEW_INTENT_TTL_MS) return null;
  if (typeof v.prompt !== "string") return null;
  return {
    prompt: v.prompt.trim().slice(0, MAX_PROMPT),
    style: shortToken(v.style),
    aspect: shortToken(v.aspect),
    // Strictly the literal true: "true", 1 or a missing field is not a tick.
    ageAttested: v.ageAttested === true,
    savedAt: v.savedAt,
  };
}

/** Never throws: Safari with storage blocked throws on access, and the page must still work. */
export function saveFreePreviewIntent(
  storage: IntentStorage | null | undefined,
  input: Parameters<typeof serializeFreePreviewIntent>[0],
  now: number = Date.now(),
): boolean {
  try {
    if (!storage) return false;
    storage.setItem(FREE_PREVIEW_INTENT_KEY, serializeFreePreviewIntent(input, now));
    return true;
  } catch {
    return false;
  }
}

/** Read the intent and remove it, so it is acted on at most once. */
export function takeFreePreviewIntent(storage: IntentStorage | null | undefined, now: number = Date.now()): FreePreviewIntent | null {
  try {
    if (!storage) return null;
    const raw = storage.getItem(FREE_PREVIEW_INTENT_KEY);
    if (raw === null) return null;
    storage.removeItem(FREE_PREVIEW_INTENT_KEY);
    return parseFreePreviewIntent(raw, now);
  } catch {
    return null;
  }
}

/**
 * What the page should do with a returned intent, given the account's state.
 *
 *  - "render": confirm the age if they attested and it is not recorded yet,
 *    then start the preview they asked for;
 *  - "confirm": they ticked the box but named no prompt: record the age and
 *    leave them on the prompt field;
 *  - "prefill": restore what they typed and let them press the button;
 *  - "none": nothing to resume.
 *
 * A pass holder or an account with no previews left never auto-renders.
 */
export type FreePreviewResume = "render" | "confirm" | "prefill" | "none";

export function planFreePreviewResume(
  intent: FreePreviewIntent | null,
  account: { passActive: boolean; ageConfirmed: boolean; freeRemaining: number },
): FreePreviewResume {
  if (!intent || account.passActive) return "none";
  const hasPrompt = intent.prompt.length >= 3;
  const ageOk = account.ageConfirmed || intent.ageAttested;
  if (account.freeRemaining <= 0) return hasPrompt ? "prefill" : "none";
  if (ageOk && hasPrompt) return "render";
  if (ageOk && !account.ageConfirmed) return "confirm";
  return hasPrompt ? "prefill" : "none";
}
