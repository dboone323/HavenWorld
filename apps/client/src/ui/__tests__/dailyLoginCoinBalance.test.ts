import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authService } from '../../services/auth';
import { DailyLoginModal } from '../DailyLoginModal';
import { syncCoinBalanceFromMe } from '../coinBalance';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('daily login coin balance arbitration (#127)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<span id="coin-amount">80</span>';
    vi.spyOn(authService, 'getToken').mockResolvedValue('test-token');
  });

  afterEach(() => {
    DailyLoginModal.dismiss();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the committed balance when a stale /users/me read lands after the claim', async () => {
    const staleMe = deferred<Response>();
    const claim = deferred<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/users/me')) return staleMe.promise;
        if (url.endsWith('/daily-claim')) return claim.promise;
        return Promise.resolve(
          jsonResponse({ step: 0, completed: false, welcomeBadgeAt: null }),
        );
      }),
    );

    // RoomScene's authoritative /users/me read starts first but stays pending.
    const meRead = syncCoinBalanceFromMe('test-token');

    // The daily claim commits a new balance; the response carries it.
    const claimPromise = DailyLoginModal.tryShow();
    claim.resolve(
      jsonResponse({
        alreadyClaimed: false,
        streak: 2,
        coinsAwarded: 50,
        coinBalance: 150,
      }),
    );

    await claimPromise;
    expect(document.getElementById('coin-amount')?.textContent).toBe('150');

    // The older /users/me response lands after the reward and must not win.
    staleMe.resolve(jsonResponse({ coinBalance: 80 }));
    await meRead;

    expect(document.getElementById('coin-amount')?.textContent).toBe('150');
  });

  it('uses the committed balance for an already-claimed day', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/daily-claim')) {
          return jsonResponse({
            alreadyClaimed: true,
            streak: 3,
            coinsAwarded: 0,
            coinBalance: 100,
          });
        }
        return jsonResponse({ step: 0, completed: false, welcomeBadgeAt: null });
      }),
    );

    await DailyLoginModal.tryShow();

    expect(document.getElementById('coin-amount')?.textContent).toBe('100');
    expect(document.getElementById('daily-login-modal')).toBeNull();
  });

  it('uses the committed balance for a fresh claim', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/daily-claim')) {
          return jsonResponse({
            alreadyClaimed: false,
            streak: 1,
            coinsAwarded: 20,
            coinBalance: 120,
          });
        }
        return jsonResponse({ step: 0, completed: false, welcomeBadgeAt: null });
      }),
    );

    await DailyLoginModal.tryShow();

    expect(document.getElementById('coin-amount')?.textContent).toBe('120');
    expect(document.getElementById('daily-login-modal')).not.toBeNull();
  });
});