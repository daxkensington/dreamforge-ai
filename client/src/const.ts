export { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";

import { buildSignInUrl } from "@shared/returnTo";
import { signInReturnPathFor } from "@shared/signInReturn";

/**
 * Sign-in URL, carrying where the user was headed so auth returns them there.
 *
 * Called with no argument it defaults to the page the user is standing on —
 * so every existing call site (navbar, tool pages, /uncensored) starts
 * preserving intent instead of dumping everyone in the generic studio. The one
 * redirect is the /uncensored/<style> landing pages, which come back to the
 * free preview rather than to the page with no generator on it.
 */
export const getLoginUrl = (returnTo?: string) => {
  if (returnTo !== undefined) return buildSignInUrl(returnTo);
  if (typeof window === "undefined") return buildSignInUrl(null);
  return buildSignInUrl(signInReturnPathFor(window.location.pathname + window.location.search));
};
