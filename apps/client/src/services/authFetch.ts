import { authService } from './authService';

/**
 * Authenticated fetch with silent refresh before sending and one retry after a
 * 401.
 *
 * The access token is short-lived. Call sites used to read authService.token
 * directly, which is still populated after expiry, so the server returned 401
 * while the UI still showed the user as signed in. This wrapper refreshes
 * before sending when the bearer token is stale and retries once after a 401.
 * AuthService.refresh() is single-flight, so concurrent 401s share one
 * rotation instead of racing the one-time refresh token and tripping reuse
 * detection.
 *
 * Install once at boot with installAuthFetchInterceptor(). Only requests that
 * carry a Bearer token to /api are touched; public calls and the auth
 * endpoints (login/register/refresh/logout/recovery) pass through untouched.
 */

const SESSION_EXPIRED_REASON = 'Your session expired. Please sign in again.';

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function isApiUrl(url: string): boolean {
  try {
    return new URL(url, window.location.href).pathname.startsWith('/api/');
  } catch {
    return url.includes('/api/');
  }
}

/** Auth endpoints manage their own cookies/refresh; never intercept them. */
function isAuthEndpoint(url: string): boolean {
  try {
    return new URL(url, window.location.href).pathname.startsWith('/api/auth/');
  } catch {
    return url.includes('/api/auth/');
  }
}

function buildHeaders(init: RequestInit | undefined, token: string): Headers {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
}

function sessionExpiredResponse(): Response {
  return Response.json(
    { error: 'SESSION_EXPIRED', message: SESSION_EXPIRED_REASON },
    { status: 401 }
  );
}

/**
 * Authenticated fetch. Uses the supplied fetch implementation (the original
 * one when installed as an interceptor, so the refresh call cannot recurse
 * through the wrapper) and refreshes once before sending when needed, then
 * retries once after a 401.
 */
export async function authedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  options: { attachToken?: boolean } = {}
): Promise<Response> {
  const url = urlOf(input);
  if (!isApiUrl(url) || isAuthEndpoint(url)) {
    return fetchImpl(input, init);
  }

  const headers = new Headers(init.headers);
  const authHeader = headers.get('Authorization');
  let token: string;

  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else if (authHeader === null && options.attachToken !== false) {
    // Standalone helper: use the current session token for API data calls.
    // The interceptor passes { attachToken: false } and only wraps requests
    // that already carry a bearer token, so public requests stay untouched.
    token = authService.token ?? '';
    if (!token) return fetchImpl(input, init);
    headers.set('Authorization', `Bearer ${token}`);
  } else {
    // Not an authenticated request (or a non-Bearer auth scheme): leave it.
    return fetchImpl(input, init);
  }

  if (authService.isTokenStale(token)) {
    const fresh = await authService.getToken();
    if (!fresh) {
      // refresh() already cleared the session and announced the reason when a
      // session was established.
      return sessionExpiredResponse();
    }
    token = fresh;
  }

  const send = (tokenValue: string) =>
    fetchImpl(input, {
      ...init,
      credentials: init.credentials ?? 'include',
      headers: buildHeaders(init, tokenValue),
    });

  let response = await send(token);
  if (response.status === 401) {
    // One refresh + one retry. AuthService.refresh is single-flight, so
    // parallel requests share the rotation instead of each one consuming the
    // one-time refresh token.
    const refreshed = await authService.refresh();
    const tokenAfterRefresh = refreshed ? authService.token : null;
    if (!tokenAfterRefresh) return sessionExpiredResponse();

    response = await send(tokenAfterRefresh);
    if (response.status === 401) {
      // The refreshed token was also rejected: clean sign-out with a reason.
      authService.clearSession(SESSION_EXPIRED_REASON);
      return sessionExpiredResponse();
    }
  }
  return response;
}

let installed = false;
let originalFetch: typeof fetch | null = null;

/**
 * Install the wrapper on window.fetch. Idempotent. Call once at app boot,
 * before the first authenticated request.
 */
export function installAuthFetchInterceptor(): void {
  if (typeof window === 'undefined' || installed) return;
  originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.get('Authorization')?.startsWith('Bearer ')) {
      return authedFetch(input, init, originalFetch!, { attachToken: false });
    }
    return originalFetch!(input, init);
  }) as typeof fetch;
  installed = true;
}