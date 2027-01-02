import { newRequestId } from "../envelope";
import type { ProfileConfig } from "../config/profiles";
import { CLI_VERSION } from "../version";
import {
  accessTokenNeedsRefresh,
  refreshStoredTokens,
} from "../auth/refresh";
import { crossOriginTokenError, tokensMayGoTo } from "../auth/token-site";
import { loadTokens } from "../keychain/store";
import { fetchFollowingSameSiteRedirects } from "./same-site";
import { sendRequest } from "./send";
import {
  isFacadeAllowlistedPath,
  isInternalDisallowedPath,
  normalizeApiPath,
} from "../catalog/allowlist";

export interface ApiRequestOptions {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly profile: ProfileConfig;
  readonly requestId?: string;
  readonly skipAuth?: boolean;
  readonly idempotencyKey?: string;
  /** The caller repeats failed reads itself. */
  readonly ownRetries?: boolean;
  /** Internal: already attempted one silent refresh+retry for this call. */
  readonly _refreshRetried?: boolean;
}

export interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
  readonly requestId: string;
  readonly json: unknown;
}

export async function apiRequest(
  options: ApiRequestOptions,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<ApiResponse> {
  // Keep query string for endpoints like /traders/performance?ids=...
  const { path, query } = splitPathAndQuery(options.path);
  if (isInternalDisallowedPath(path)) {
    throw Object.assign(new Error(`Path is internal and not allowed: ${path}`), {
      status: 403,
      type: "authorization",
      subtype: "internal_path_forbidden",
    });
  }
  // Product raw API: /api/v1 only. Auth AS paths under /api/auth/oauth are allowed.
  const isOAuthAsPath = path.startsWith("/api/auth/oauth");
  if (!isOAuthAsPath && path.startsWith("/api/")) {
    // Unknown /api/v1/* is denied (finite facility/catalog allowlist).
    if (!isFacadeAllowlistedPath(path)) {
      throw Object.assign(
        new Error(`Path is outside Public API facade: ${path}`),
        {
          status: 403,
          type: "authorization",
          subtype: "facade_only",
        }
      );
    }
  }

  const requestId = options.requestId ?? newRequestId();
  const base = options.profile.apiBaseUrl.replace(/\/$/, "");
  // path may be full /api/v1/... while base already ends with /api/v1
  let url: string;
  if (path.startsWith("/api/v1")) {
    const origin = base.replace(/\/api\/v1$/, "");
    url = `${origin}${path}${query}`;
  } else if (path.startsWith("/api/auth")) {
    const origin = base.replace(/\/api\/v1$/, "");
    url = `${origin}${path}${query}`;
  } else {
    url = `${base}${path.startsWith("/") ? path : `/${path}`}${query}`;
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Request-Id": requestId,
    "X-Alphafox-Client": "alphafox-cli",
    "X-Alphafox-Client-Version": env.ALPHAFOX_CLI_VERSION ?? CLI_VERSION,
    ...(options.headers ?? {}),
  };

  if (!options.skipAuth) {
    let tokens = loadTokens(options.profile.name, env);
    // Before anything else: a refresh would already send the refresh token.
    if (tokens && !tokensMayGoTo(tokens, options.profile, url)) {
      throw crossOriginTokenError();
    }
    // Proactive refresh before the access token expires (or once already expired).
    if (tokens && accessTokenNeedsRefresh(tokens)) {
      const outcome = await refreshStoredTokens(
        options.profile,
        env,
        fetchImpl,
        { force: true }
      );
      if (outcome.status === "refreshed" || outcome.status === "unchanged") {
        tokens = outcome.tokens;
      }
      // On failed refresh keep prior tokens only for the request; do not treat
      // failure as a successful renewal.
    }
    if (tokens) {
      headers.Authorization = `Bearer ${tokens.accessToken}`;
    }
  }

  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  const init: RequestInit = {
    method: options.method.toUpperCase(),
    headers,
    // Follow redirects ourselves so Authorization is re-attached after apex→www.
    // fetch()'s automatic redirect drops Authorization on cross-origin hops.
    redirect: "manual",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }

  const read = init.method === "GET" || init.method === "HEAD";
  const { bodyText, ...response } = await sendRequest(
    async (signal) => {
      const answer = await fetchFollowingSameSiteRedirects(fetchImpl, url, {
        ...init,
        signal,
      });
      return {
        status: answer.status,
        headers: answer.headers,
        bodyText: await answer.text(),
      };
    },
    { url, read, repeat: read && !options.ownRetries }
  );
  let json: unknown = null;
  try {
    json = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    json = { raw: bodyText };
  }
  const responseRequestId =
    response.headers.get("x-request-id") ??
    response.headers.get("X-Request-Id") ??
    requestId;

  // Reactive: one silent refresh+retry on 401 for authenticated product calls.
  if (
    response.status === 401 &&
    !options.skipAuth &&
    !options._refreshRetried &&
    !isOAuthAsPath
  ) {
    const tokens = loadTokens(options.profile.name, env);
    if (tokens?.refreshToken?.trim()) {
      const outcome = await refreshStoredTokens(
        options.profile,
        env,
        fetchImpl,
        { force: true }
      );
      if (outcome.status === "refreshed") {
        return apiRequest(
          { ...options, requestId, _refreshRetried: true },
          env,
          fetchImpl
        );
      }
    }
  }

  return {
    status: response.status,
    headers: response.headers,
    bodyText,
    requestId: responseRequestId,
    json,
  };
}

/** Split raw path so allowlist uses path-only while fetch keeps query. */
function splitPathAndQuery(raw: string): {
  readonly path: string;
  readonly query: string;
} {
  const trimmed = raw.trim();
  const q = trimmed.indexOf("?");
  if (q < 0) {
    return { path: normalizeApiPath(trimmed), query: "" };
  }
  return {
    path: normalizeApiPath(trimmed.slice(0, q)),
    query: trimmed.slice(q),
  };
}
