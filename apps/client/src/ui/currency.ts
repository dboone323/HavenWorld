import { StreamerModeManager } from './StreamerModeManager';

/**
 * Monotonic revision for coin-balance writes. A balance read captures the
 * revision when its request starts and is ignored if a write lands in between,
 * so a stale /users/me response cannot clobber a newer balance (e.g. a daily
 * reward that was already committed).
 */
let balanceRevision = 0;

export function beginCoinBalanceRead(): number {
  return balanceRevision;
}

export function applyCoinBalanceIfCurrent(balance: number, startedRevision: number): boolean {
  if (startedRevision !== balanceRevision) return false;
  setCoinBalance(balance);
  return true;
}

/**
 * Updates the in-game coin balance display immediately and dispatches
 * a 'haven:coins-updated' window event.
 */
export function setCoinBalance(newBalance: number): void {
  balanceRevision += 1;
  const coinEl = document.getElementById('coin-amount');
  if (coinEl) {
    const val = Math.max(0, Math.floor(newBalance));
    coinEl.dataset.rawCoins = String(val);
    coinEl.textContent = StreamerModeManager.maskSensitiveText(val);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('haven:coins-updated', { detail: { balance: newBalance } })
    );
  }
}

/**
 * Adjusts the current coin balance in the HUD by delta (positive or negative).
 */
export function adjustCoinBalance(delta: number): void {
  if (!delta || !Number.isFinite(delta)) return;
  const coinEl = document.getElementById('coin-amount');
  let current = 0;
  if (coinEl) {
    const raw = coinEl.dataset.rawCoins || coinEl.textContent || '0';
    current = parseInt(raw, 10);
    if (Number.isNaN(current)) current = 0;
  }
  const next = Math.max(0, current + Math.floor(delta));
  setCoinBalance(next);
}
