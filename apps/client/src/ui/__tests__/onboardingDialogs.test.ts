import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authService } from '../../services/auth';
import { DailyLoginModal } from '../DailyLoginModal';
import { TutorialOverlay } from '../TutorialOverlay';

describe('first-run tutorial and daily login arbitration (#114)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<span id="coin-amount">0</span>';
    vi.spyOn(authService, 'getToken').mockResolvedValue('test-session');
    // Only the status response is a fixture. Both real UI components mount and dismiss.
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ step: 0, completed: false, welcomeBadgeAt: null }), { status: 200 }),
    );
  });

  afterEach(() => {
    DailyLoginModal.dismiss();
    TutorialOverlay.dismiss();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for the daily reward to close before mounting the tutorial', async () => {
    await DailyLoginModal.show(1, 25);
    const open = TutorialOverlay.open();
    const reward = document.querySelector<HTMLButtonElement>('#daily-login-collect');
    expect(reward).not.toBeNull();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(document.getElementById('daily-login-modal')).not.toBeNull();
      expect(document.getElementById('tutorial-overlay')).toBeNull();
    } finally {
      reward?.click();
      await open;
    }
    expect(document.getElementById('daily-login-modal')).toBeNull();
    expect(document.getElementById('tutorial-overlay')).not.toBeNull();
    expect(document.getElementById('coin-amount')?.textContent).toBe('25');
  });

  it('does not cover the tutorial Close button when the daily claim arrives later', async () => {
    await TutorialOverlay.open();
    const close = document.querySelector<HTMLButtonElement>('#tutorial-overlay [data-action="close"]');
    expect(close).not.toBeNull();
    const reward = DailyLoginModal.show(1, 25);
    try {
      expect(document.getElementById('daily-login-modal')).toBeNull();
      expect(document.getElementById('coin-amount')?.textContent).toBe('25');
    } finally {
      close?.click();
      await reward;
    }
    expect(document.getElementById('tutorial-overlay')).toBeNull();
    expect(document.getElementById('daily-login-modal')).not.toBeNull();
  });
});
