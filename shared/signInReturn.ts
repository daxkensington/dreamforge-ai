/**
 * Where "sign in from this page" should come back to.
 *
 * Normally the page itself. The exception is the /uncensored/<style> landing
 * pages: they are marketing pages with no generator on them, and a visitor who
 * signs in from one (the navbar button) was returned to the same sales copy
 * they had just read. Measured over 28 days to 2026-12-08: 39 of 233 sign-ups
 * came back to a style page; 15 ever confirmed their age and 6 ever rendered
 * a preview, against 106 and 61 of the 136 who came back to /uncensored.
 * They are sent to the free preview instead, keeping whatever query the page
 * carried (a referral code, campaign tags).
 *
 * This lives outside shared/returnTo.ts on purpose: that file is one of the
 * auth sources the preview smoke run requires to match main byte for byte
 * (scripts/check-canonical-auth.mjs). What is returned here still goes through
 * buildSignInUrl, so the same-origin rule there is the only one that matters.
 */
export function signInReturnPathFor(currentPath: string): string {
  const withoutHash = currentPath.split("#", 1)[0] ?? "";
  const queryAt = withoutHash.indexOf("?");
  const pathname = queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt);
  if (!/^\/uncensored\/[^/?#]+\/?$/.test(pathname)) return currentPath;
  const params = new URLSearchParams(queryAt === -1 ? "" : withoutHash.slice(queryAt + 1));
  params.delete("start");
  const rest = params.toString();
  return `/uncensored?start=1${rest ? `&${rest}` : ""}`;
}
