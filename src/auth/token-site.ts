import { builtInProfile, type ProfileConfig } from "../config/profiles";
import {
  isLoopbackHost,
  originOf,
  sameAuthSite,
} from "../http/same-site";
import type { StoredTokens } from "../keychain/store";

/**
 * Stored tokens only go to the site they were issued for. A refresh token is
 * worth 30 days of access, so this applies to the refresh request as well as to
 * product calls. Tokens that do not name a site are held to the built-in site
 * of their profile, or to this computer.
 */
export function tokensMayGoTo(
  tokens: Pick<StoredTokens, "audience" | "issuer">,
  profile: Pick<ProfileConfig, "name">,
  targetUrl: string
): boolean {
  const target = originOf(targetUrl);
  if (!target) return false;
  const issuedFor = originOf(tokens.audience) ?? originOf(tokens.issuer);
  if (issuedFor) return sameAuthSite(issuedFor, target);
  return (
    isLoopbackHost(new URL(target).hostname) ||
    sameAuthSite(originOf(builtInProfile(profile.name).apiBaseUrl), target)
  );
}

export function crossOriginTokenError(): Error {
  return Object.assign(
    new Error(
      "Refusing to send stored tokens to a different origin than token audience (fail-closed)."
    ),
    {
      status: 403,
      type: "authorization",
      subtype: "cross_origin_token",
    }
  );
}
