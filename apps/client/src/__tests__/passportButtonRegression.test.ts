import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { authService } from '../services/authService';
import { PassportModal } from '../passport/PassportModal';
import type { PassportData } from '@havenworld/shared';

function createTestJwt(payload: Record<string, unknown>): string {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode(header)}.${encode(payload)}.realsignaturebytes`;
}

function passportFixture(overrides: Partial<PassportData> = {}): PassportData {
  const base = {
    userId: 'user-1',
    username: 'Tester',
    joinDate: '2026-01-02T03:04:05.000Z',
    isVIP: false,
    frameId: 'default',
    featuredBadge: 'Friendly Spirit',
    milestone: {
      tier: 'GOLD',
      badge: 'Haven Luminary',
      completionPercentage: 45,
      nextMilestoneCount: 12,
    },
    stamps: [
      { stamp: 'First Step', earnedAt: '2026-01-02T03:04:05.000Z' },
      { stamp: 'World Traveler', earnedAt: '2026-02-02T03:04:05.000Z' },
    ],
    fishCount: 7,
    totalTips: 120,
    completedTrades: 3,
  } as PassportData;

  return { ...base, ...overrides };
}

describe('Citizen Passport button (#83)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const token = createTestJwt({ id: 'user-1', username: 'Tester', exp: Math.floor(Date.now() / 1000) + 3600 });
    authService.setSession(token, { id: 'user-1', username: 'Tester', email: 'tester@example.com' });

    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => passportFixture(),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function mountButton(modal: PassportModal): HTMLButtonElement {
    const button = document.createElement('button');
    button.id = 'btn-passport';
    document.body.appendChild(button);
    button.addEventListener('click', () => {
      void modal.open();
    });
    return button;
  }

  it('opens once when the button is double-clicked while the request is in flight', async () => {
    const modal = new PassportModal();
    const button = mountButton(modal);

    button.click();
    button.click(); // second click of the double-click, before the request resolves

    await vi.waitFor(() => {
      expect(document.getElementById('passport-modal-overlay')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the modal open when the second click of a double-click lands on the overlay', async () => {
    const modal = new PassportModal();
    await modal.open();

    const overlay = document.getElementById('passport-modal-overlay');
    expect(overlay).toBeTruthy();

    overlay!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));

    expect(document.getElementById('passport-modal-overlay')).toBeTruthy();
  });

  it('still closes on a single overlay click', async () => {
    const modal = new PassportModal();
    await modal.open();

    const overlay = document.getElementById('passport-modal-overlay');
    expect(overlay).toBeTruthy();

    overlay!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));

    expect(document.getElementById('passport-modal-overlay')).toBeNull();
  });

  it('renders profile, level/XP and stats in the passport panel', async () => {
    const modal = new PassportModal();
    await modal.open();

    const panel = document.getElementById('passport-modal-overlay');
    expect(panel).toBeTruthy();
    expect(panel!.textContent).toContain('Tester');
    expect(panel!.textContent).toContain('GOLD');
    expect(panel!.textContent).toContain('45%');
    expect(panel!.textContent).toContain('Fish Caught');
    expect(panel!.textContent).toContain('Loft Tips Received');
    expect(panel!.textContent).toContain('Trades Completed');
  });
});