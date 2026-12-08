import { describe, it, expect } from "vitest";
import { buildSignInUrl, resolvePostLogin, sanitizeReturnTo } from "./returnTo";
import { signInReturnPathFor } from "./signInReturn";

describe("signInReturnPathFor", () => {
  it("sends a sign-in from an /uncensored/<style> landing page to the free preview", () => {
    expect(signInReturnPathFor("/uncensored/anime")).toBe("/uncensored?start=1");
    expect(signInReturnPathFor("/uncensored/nsfw-ai-image-generator/")).toBe("/uncensored?start=1");
    expect(signInReturnPathFor("/uncensored/realistic#faq")).toBe("/uncensored?start=1");
  });

  it("keeps the query the landing page carried (referral code, campaign tags)", () => {
    expect(signInReturnPathFor("/uncensored/anime?ref=abc123&utm_source=chatgpt.com")).toBe(
      "/uncensored?start=1&ref=abc123&utm_source=chatgpt.com",
    );
    expect(signInReturnPathFor("/uncensored/anime?start=0&ref=x")).toBe("/uncensored?start=1&ref=x");
  });

  it("leaves every other page, including /uncensored itself, alone", () => {
    for (const path of [
      "/uncensored",
      "/uncensored?plan=uncensored-day&tab=video",
      "/pricing",
      "/tools/upscaler?x=1",
      "/",
      "/uncensored/anime/extra",
    ]) {
      expect(signInReturnPathFor(path)).toBe(path);
    }
  });

  it("produces a path the sign-in page accepts", () => {
    const target = signInReturnPathFor("/uncensored/anime?ref=abc");
    expect(sanitizeReturnTo(target)).toBe(target);
    const next = new URLSearchParams(buildSignInUrl(target).split("?")[1]).get("next");
    expect(resolvePostLogin(next)).toBe("/uncensored?start=1&ref=abc");
  });
});
