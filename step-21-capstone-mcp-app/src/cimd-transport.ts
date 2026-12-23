// A Workers-safe fetch transport for Client ID Metadata Documents (CIMD).
//
// @better-auth/cimd requires an application-supplied transport because it
// cannot guarantee DNS-pinning, special-use-address rejection or redirect
// refusal on top of a generic `fetch()` — those are runtime-specific. This
// is our best effort on Cloudflare Workers: HTTPS only, manual redirect
// handling (so every 3xx is treated as a failure, 304 Not Modified passes
// through untouched), a request timeout, and a hostname check that rejects
// the obvious private/special-use address ranges.
//
// What this does NOT do (documented honestly, not hidden): Workers' fetch()
// does its own DNS resolution per request with no API to pin the resolved
// address for the lifetime of the connection, so this cannot stop a
// DNS-rebinding attack the way a raw-socket implementation could. The
// hostname check below only blocks a client_id that is obviously
// internal/local at the time we read it.
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const FETCH_TIMEOUT_MS = 5_000;

const PRIVATE_HOSTNAME_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^169\.254\./, // link-local, includes cloud metadata endpoints
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?fc[0-9a-f]{2}:/i, // unique local IPv6 (fc00::/7)
  /^\[?fd[0-9a-f]{2}:/i,
  /^\[?fe80:/i, // link-local IPv6
];

function isPrivateHostname(hostname: string): boolean {
  return PRIVATE_HOSTNAME_PATTERNS.some((pattern) => pattern.test(hostname));
}

export const fetchClientMetadataResourceWorkers: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new Error(`CIMD transport: refusing non-HTTPS URL "${url.href}"`);
  }
  if (isPrivateHostname(url.hostname)) {
    throw new Error(`CIMD transport: refusing private/special-use hostname "${url.hostname}"`);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      signal: controller.signal,
    });

    // On workerd, "manual" redirect mode returns the raw 3xx response
    // (with its Location header) rather than a browser-style opaque
    // redirect, so checking the status is enough. 304 Not Modified is not
    // a redirect and must pass through, since Better Auth's CIMD plugin
    // revalidates a cached document with If-None-Match and expects 304 to
    // reach it.
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
    if (isRedirect) {
      throw new Error(
        `CIMD transport: refusing redirect response (status ${response.status}) for "${url.href}"`,
      );
    }

    return response;
  } finally {
    clearTimeout(timeout);
  }
};
