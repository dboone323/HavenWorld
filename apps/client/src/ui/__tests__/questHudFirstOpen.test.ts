import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QuestHUD } from '../QuestHUD';
import { authService } from '../../services/authService';
import type { DailyQuestProgressData } from '@havenworld/shared';

const QUESTS: DailyQuestProgressData[] = [
  { id: 'q1', title: 'Ambiance Designer', description: 'Change your loft mood', progress: 0, goal: 1, rewardCoins: 20, rewardGems: 0, completed: false },
  { id: 'q2', title: 'Master of Dough', description: 'Assemble perfect pizzas', progress: 1, goal: 3, rewardCoins: 75, rewardGems: 0, completed: false },
  { id: 'q3', title: 'Artisan Tinkerer', description: 'Craft an item', progress: 2, goal: 5, rewardCoins: 120, rewardGems: 0, completed: false },
] as unknown as DailyQuestProgressData[];

function fakeToken(): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `header.${payload}.signature`;
}

describe('QuestHUD first-open rendering', () => {
  let hud: QuestHUD | null = null;
  let resolveFetch: ((value: { ok: boolean; json: () => Promise<unknown> }) => void) | null = null;

  beforeEach(() => {
    document.body.innerHTML = '';
    authService.setSession(null, null);
    resolveFetch = null;
    global.fetch = vi.fn((() => new Promise((resolve) => {
      resolveFetch = resolve;
    })) as unknown as typeof fetch);
  });

  afterEach(() => {
    hud?.dispose();
    hud = null;
    vi.restoreAllMocks();
    authService.setSession(null, null);
  });

  it('renders quests on the first open without a second toggle, even when the request is slow', async () => {
    hud = new QuestHUD();

    // Session restored/login establishes auth and fires the same event the
    // auth service dispatches after login/register/silent restore.
    authService.setSession(fakeToken(), { id: 'u1', username: 'tester', email: 'tester@example.com' });
    window.dispatchEvent(new CustomEvent('auth:login'));

    // First open: exactly one click on the header. The panel starts collapsed,
    // so this click is the only toggle the user performs.
    document.getElementById('quest-hud-header')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await vi.waitFor(() => expect(resolveFetch).toBeTruthy());
    expect(document.getElementById('quest-list')?.style.display).not.toBe('none');
    expect(document.getElementById('quest-list')?.textContent).toContain('Loading quests');

    // Resolve the slow /api/quests response.
    resolveFetch?.({ ok: true, json: async () => QUESTS });
    await vi.waitFor(() => {
      expect(document.getElementById('quest-list')?.textContent).toContain('Ambiance Designer');
    });

    // No second toggle: the same open now shows all three quests with progress.
    // Re-query: render() replaces the list node.
    const liveList = document.getElementById('quest-list') as HTMLElement;
    expect(liveList.style.display).toBe('block');
    expect(liveList.textContent).toContain('Master of Dough');
    expect(liveList.textContent).toContain('Artisan Tinkerer');
    expect(liveList.textContent).toContain('2 / 5');
    expect(liveList.children).toHaveLength(3);
  });
});