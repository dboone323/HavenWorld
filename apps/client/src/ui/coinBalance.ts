import { API_URL } from '../config';
import { applyCoinBalanceIfCurrent, beginCoinBalanceRead } from './currency';

/**
 * Fetch the authoritative coin balance and apply it only if no balance write
 * has landed since the request started. Returns false when the response was
 * superseded by a newer write (e.g. a daily reward) or the request failed.
 */
export async function syncCoinBalanceFromMe(token: string): Promise<boolean> {
  const startedRevision = beginCoinBalanceRead();
  try {
    const res = await fetch(`${API_URL}/users/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return false;
    const me = (await res.json()) as { coinBalance?: unknown };
    if (typeof me.coinBalance !== 'number') return false;
    return applyCoinBalanceIfCurrent(me.coinBalance, startedRevision);
  } catch {
    return false;
  }
}