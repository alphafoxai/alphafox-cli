/**
 * Which site a request goes to. Stored credentials only ever go to the site
 * that issued them; redirects are followed on that same site only.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** Apex and www hosts of the same site share auth tokens. */
export function sameAuthSite(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== ub.protocol) return false;
    const ha = ua.hostname.replace(/^www\./i, "").toLowerCase();
    const hb = ub.hostname.replace(/^www\./i, "").toLowerCase();
    return ha === hb && ua.port === ub.port;
  } catch {
    return false;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}

/** Credentials and trading requests need TLS, except on this computer. */
export function isSecureEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && isLoopbackHost(url.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * Re-issue a request on same-site redirects and keep its headers and body.
 * alphafox.app → www.alphafox.app is a cross-origin hop for fetch, which would
 * drop Authorization.
 */
export async function fetchFollowingSameSiteRedirects(
  fetchImpl: typeof fetch,
  startUrl: string,
  init: RequestInit,
  maxHops = 5
): Promise<Response> {
  let url = startUrl;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  let response = await fetchImpl(url, {
    ...init,
    method,
    body,
    redirect: "manual",
  });

  for (
    let hop = 0;
    hop < maxHops && REDIRECT_STATUSES.has(response.status);
    hop++
  ) {
    const location = response.headers.get("location");
    if (!location) break;
    const nextUrl = new URL(location, url).toString();
    if (!sameAuthSite(originOf(url), originOf(nextUrl))) break;
    // 303 is the only redirect that switches to GET. Apex→www is Cloudflare 301;
    // converting POST to GET drops the OAuth body and the AS returns 405.
    if (response.status === 303) {
      method = "GET";
      body = undefined;
    }
    url = nextUrl;
    response = await fetchImpl(url, {
      ...init,
      method,
      body,
      redirect: "manual",
    });
  }
  return response;
}
