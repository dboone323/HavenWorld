import type { AvatarData } from '@havenworld/shared';
import { API_URL } from '../config';

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface RegisterResponse {
  accessToken?: string;
  user?: AuthUser | null;
  message?: string;
  emailVerificationRequired?: boolean;
}

export interface AuthUser {
  id: string;
  username: string;
  email: string;
  role?: string;
  avatar?: AvatarData;
  personalRoom?: { id: string; name: string };
}

function parseJwtExp(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(atob(parts[1]));
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

export class AuthService {
  private _accessToken: string | null = null;
  private _user: AuthUser | null = null;
  private _apiUrl: string;
  private _refreshPromise: Promise<boolean> | null = null;
  /**
   * Monotonic session generation. Every sign-in intent, sign-out, or session
   * invalidation bumps it. Async refresh/login/profile responses capture the
   * generation they started under and drop themselves if it is stale, so a
   * response that lands after sign-out or an account switch can never
   * resurrect the previous identity (or overwrite the new one).
   */
  private _sessionEpoch = 0;
  /** After an explicit sign-out, never silently refresh from the stale cookie. */
  private _suppressRefresh = false;
  private _logoutInFlight: Promise<void> | null = null;
  /**
   * Whether a session has been established in this page (login/register or a
   * successful restore). Used to decide whether a failed refresh should sign
   * the user out with a reason or merely leave the login screen.
   */
  private _sessionEstablished = false;

  constructor(apiUrl?: string) {
    this._apiUrl = apiUrl || API_URL;
    // Tokens are kept strictly in-memory; clean up any legacy token in localStorage
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('haven_token');
      localStorage.removeItem('accessToken');
    }
  }

  get token(): string | null {
    return this._accessToken;
  }

  get user(): AuthUser | null {
    return this._user;
  }

  get isLoggedIn(): boolean {
    return this.isAuthenticated();
  }

  getUser(): AuthUser | null {
    return this._user;
  }

  setSession(accessToken: string | null, user: AuthUser | null = null): void {
    // A externally supplied session is a new session intent; invalidate any
    // response that was already in flight for the previous one.
    this._sessionEpoch++;
    this._suppressRefresh = false;
    this._accessToken = accessToken;
    this._user = user;
    if (accessToken) this._sessionEstablished = true;
  }

  async me(): Promise<AuthUser | null> {
    const epoch = this._sessionEpoch;
    // If not authenticated, try silent refresh once
    if (!this._accessToken) {
      const refreshed = await this.refresh();
      if (!refreshed || epoch !== this._sessionEpoch) return null;
    }

    const token = await this.getToken();
    if (!token) return null;

    try {
      const res = await fetch(`${this._apiUrl}/users/me`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
      });
      if (!res.ok) return null;
      const data = await res.json();
      // A sign-out or account switch may have landed while the profile was in
      // flight; drop the stale response instead of overwriting the current UI.
      if (epoch !== this._sessionEpoch) return null;
      this._user = data;
      return this._user;
    } catch {
      return null;
    }
  }

  isAuthenticated(): boolean {
    if (!this._accessToken) return false;
    const exp = parseJwtExp(this._accessToken);
    if (!exp) return false;
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Expiry safety window: treat token as expired if within 60s of expiry
    return exp - nowSeconds > 60;
  }

  /**
   * True when a token is missing, unparseable, expired, or within the 60s
   * safety window. The authenticated fetch wrapper uses this to refresh
   * before sending instead of discovering expiry with a 401.
   */
  isTokenStale(token: string | null | undefined, skewMs = 60_000): boolean {
    if (!token) return true;
    const exp = parseJwtExp(token);
    if (exp === null) return true;
    return exp * 1000 - Date.now() <= skewMs;
  }

  getCsrfToken(): string | null {
    if (typeof document === 'undefined') return null;
    const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  async getToken(): Promise<string | null> {
    const epoch = this._sessionEpoch;
    let token = this._accessToken;
    if (!token) {
      const refreshed = await this.refresh();
      if (!refreshed || epoch !== this._sessionEpoch) return null;
      token = this._accessToken;
      if (!token) return null;
    }

    let exp = parseJwtExp(token);
    let nowSeconds = Math.floor(Date.now() / 1000);

    // If expired or within 60s, silently refresh
    if (!exp || exp - nowSeconds <= 60) {
      const refreshed = await this.refresh();
      if (!refreshed || epoch !== this._sessionEpoch) return null;
      token = this._accessToken;
      if (!token) return null;
      exp = parseJwtExp(token);
      nowSeconds = Math.floor(Date.now() / 1000);
    }

    if (epoch !== this._sessionEpoch) return null;
    return token;
  }

  async register(
    username: string,
    email: string,
    password: string,
    inviteCode?: string,
    ageConfirmed: boolean = true
  ): Promise<RegisterResponse> {
    const res = await fetch(`${this._apiUrl}/auth/register`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email, password, inviteCode, ageConfirmed }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: 'Registration failed' }));
      throw new AuthError(err.error || err.message || 'Registration failed');
    }
    const data = await res.json();
    const epoch = this._sessionEpoch;
    if (data.accessToken) {
      if (epoch !== this._sessionEpoch) {
        // A newer sign-in superseded this registration; don't apply it.
        return data;
      }
      this._accessToken = data.accessToken;
      this._user = data.user ?? null;
      this._sessionEstablished = true;
      this._suppressRefresh = false;
      // New session intent: invalidate any refresh that was already in flight.
      this._sessionEpoch++;
      // Session established via register (auto-verified accounts get an
      // access token) — UI that depends on auth should reload its user data.
      this.emitLoginEvent();
    }
    return data;
  }

  async login(identifier: string, password: string): Promise<AuthUser | null> {
    const isEmail = identifier.includes('@');
    const payload = isEmail
      ? { email: identifier.trim().toLowerCase(), password }
      : { username: identifier.trim(), password };

    // A new sign-in is the latest session intent. Bumping the generation here
    // means a login response for a previous account (or a refresh that was
    // already in flight) is dropped when it lands, so it cannot overwrite the
    // account the user just signed in as.
    const epoch = ++this._sessionEpoch;
    this._suppressRefresh = false;

    const res = await fetch(`${this._apiUrl}/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      // Only the newest login attempt may clear the current session; a stale
      // attempt failing after a newer login succeeded must not erase it.
      if (epoch === this._sessionEpoch) {
        this._accessToken = null;
        this._user = null;
        this._sessionEstablished = false;
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem('haven_token');
        }
      }
      const err = await res.json().catch(() => ({ message: 'Login failed' }));
      throw new AuthError(err.error || err.message || 'Login failed');
    }

    const data = await res.json();
    if (data.accessToken) {
      if (epoch !== this._sessionEpoch) {
        // Superseded by a newer login or a sign-out while in flight.
        return this._user;
      }
      this._accessToken = data.accessToken;
      this._user = data.user ?? null;
      this._sessionEstablished = true;
      // Session established via login — UI that depends on auth (QuestHUD,
      // etc.) should reload its user data now.
      this.emitLoginEvent();
    }
    return this._user!;
  }

  /** Single-flight refresh: concurrent callers (parallel getToken / me /
   *  socket boot) share ONE in-flight /auth/refresh request. Refresh tokens
   *  are one-time-use — racing requests would rotate twice and trip the
   *  server's token-reuse detection, killing the session's token family. */
  async refresh(): Promise<boolean> {
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = this._performRefresh().finally(() => {
      this._refreshPromise = null;
    });
    return this._refreshPromise;
  }

  /**
   * Notify the app that an authenticated session is now established — after
   * login, after register, or after a silent session restore (refresh).
   * The event detail carries only non-sensitive identity info (never tokens
   * or credentials), so listeners like QuestHUD know to (re)load user data.
   */
  private emitLoginEvent(): void {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('auth:login', {
          detail: { userId: this._user?.id ?? null, username: this._user?.username ?? null },
        })
      );
    }
  }

  private async _performRefresh(): Promise<boolean> {
    if (this._suppressRefresh) return false;
    const epoch = this._sessionEpoch;
    try {
      const res = await fetch(`${this._apiUrl}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        this.handleRefreshFailure(epoch);
        return false;
      }
      const data = await res.json();
      if (data.accessToken) {
        // Sign-out or a newer login may have landed while this refresh was in
        // flight; drop the stale token instead of resurrecting the old session.
        if (epoch !== this._sessionEpoch) return false;
        this._accessToken = data.accessToken;
        if (data.user) this._user = data.user;
        this._sessionEstablished = true;
        this._suppressRefresh = false;
        // Let services/socket.ts re-attach the new token to the handshake.
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('auth:token-refreshed'));
          // A successful refresh (re-)establishes the session — this is the
          // silent session-restore path on page load. UI that depends on
          // auth (QuestHUD, etc.) should (re)load its user data now.
          this.emitLoginEvent();
        }
        return true;
      }
      this.handleRefreshFailure(epoch);
      return false;
    } catch {
      this.handleRefreshFailure(epoch);
      return false;
    }
  }

  /**
   * A refresh failed. If this refresh was still current and the page had a
   * session, clear it and announce a signed-out state with a visible reason;
   * a superseded refresh must never clear the new session. On a cold page
   * load with no session there is nothing to sign out, so stay silent.
   */
  private handleRefreshFailure(epoch: number): void {
    if (epoch !== this._sessionEpoch) return;
    if (!this._sessionEstablished) return;
    this.clearSession('Your session expired. Please sign in again.');
  }

  /**
   * Clear the in-memory session, invalidate any in-flight refresh/login, and
   * announce auth:logout (with an optional reason for UI feedback).
   */
  clearSession(reason?: string): void {
    this._sessionEpoch++;
    this._suppressRefresh = true;
    this._accessToken = null;
    this._user = null;
    this._sessionEstablished = false;
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('haven_token');
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('auth:logout', reason ? { detail: { reason } } : undefined)
      );
    }
  }

  /**
   * Sign out locally immediately and unconditionally, then ask the server to
   * revoke the refresh cookie. Local state and the socket must not wait for
   * the server: if the request is offline or fails, the user is still signed
   * out here, with a clear unconfirmed-sign-out signal.
   */
  async logout(): Promise<void> {
    if (this._logoutInFlight) return this._logoutInFlight;
    this._logoutInFlight = this._performLogout().finally(() => {
      this._logoutInFlight = null;
    });
    return this._logoutInFlight;
  }

  private async _performLogout(): Promise<void> {
    // Local sign-out generation: every subsequent login/logout bumps it, so
    // a stale confirmation from a previous sign-out cannot be emitted.
    this._sessionEpoch++;
    const localEpoch = this._sessionEpoch;

    // 1. Local sign-out is immediate: bump the generation, drop credentials,
    //    and notify UI/socket before touching the network.
    this._suppressRefresh = true;
    this._accessToken = null;
    this._user = null;
    this._sessionEstablished = false;
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('haven_token');
    }
    if (typeof window !== 'undefined') {
      // socket.ts disconnects on this event; main.ts switches to the login
      // scene. This happens before the logout request is even sent.
      window.dispatchEvent(new CustomEvent('auth:logout'));
    }

    // 2. Best-effort server revocation. Do not block local sign-out on it.
    let confirmed = false;
    try {
      // Logout clears an httpOnly cookie, so the server requires the
      // double-submit CSRF header (cookie + X-CSRF-Token must match).
      const csrf = this.getCsrfToken();
      const res = await fetch(`${this._apiUrl}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: csrf ? { 'X-CSRF-Token': csrf } : undefined,
      });
      confirmed = res.ok;
    } catch {
      // Offline or network failure: the local session is still signed out.
      confirmed = false;
    }

    // 3. If a new login/switch landed while the logout was in flight, the new
    //    session is authoritative; don't emit a stale confirmation over it.
    if (this._sessionEpoch !== localEpoch) return;

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('auth:signout-result', {
          detail: {
            confirmed,
            reason: confirmed
              ? undefined
              : 'Signed out on this device, but the server could not confirm sign-out. Your session may still be active elsewhere.',
          },
        })
      );
    }
  }

  async deleteAccount(password: string): Promise<void> {
    const token = await this.getToken();
    if (!token) throw new AuthError('Not authenticated');

    const res = await fetch(`${this._apiUrl}/users/me`, {
      method: 'DELETE',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ password }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new AuthError(err.error || 'Failed to delete account');
    }

    // Server revoked the account; mirror it locally and invalidate any
    // in-flight refresh so this device cannot come back on a stale cookie.
    this.clearSession();
  }

  async resendVerification(email: string): Promise<void> {
    const res = await fetch(`${this._apiUrl}/auth/resend-verification`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) {
      const err = await res
        .json()
        .catch(() => ({ message: 'Could not resend verification email' }));
      throw new AuthError(err.error || err.message || 'Could not resend verification email');
    }
  }

  async forgotPassword(email: string): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${this._apiUrl}/auth/forgot-password`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: 'Request failed' }));
      throw new AuthError(err.error || err.message || 'Request failed');
    }
    return res.json();
  }

  async resetPassword(
    token: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${this._apiUrl}/auth/reset-password`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, newPassword }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: 'Password reset failed' }));
      throw new AuthError(err.error || err.message || 'Password reset failed');
    }
    return res.json();
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const token = await this.getToken();
    const res = await fetch(`${this._apiUrl}/auth/change-password`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: 'Password change failed' }));
      throw new AuthError(err.error || err.message || 'Password change failed');
    }
    // The server revoked every refresh session — mirror that locally so this
    // device doesn't sit on a dead session until the access token expires.
    await this.logout();
  }

  updateAvatar(avatar: AvatarData): void {
    if (this._user) {
      this._user = { ...this._user, avatar };
    }
  }
}

export const authService = new AuthService();
