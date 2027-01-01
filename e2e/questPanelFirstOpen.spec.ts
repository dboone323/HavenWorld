import { test, expect } from '@playwright/test';

const API_BASE = process.env.E2E_API_URL || 'http://localhost:3000';

test.describe('Daily Quests HUD (#87)', () => {
  test('renders quests on first open without a second toggle and never overlaps the chat log', async ({ page }) => {
    const ts = Date.now().toString().slice(-8);
    const user = {
      username: `quest87e2e_${ts}`,
      email: `quest87e2e_${ts}@havenworld.test`,
      password: 'Password123!',
    };

    // Slow the first /api/quests response so the loading state is visible;
    // the quests must still appear after the single first-open click.
    await page.route('**/api/quests', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });

    await page.goto('/');
    await page.waitForSelector('[data-testid="login-panel"]', { timeout: 20000 });

    await page.click('[data-testid="tab-register"]');
    await page.fill('[data-testid="reg-username"]', user.username);
    await page.fill('[data-testid="reg-email"]', user.email);
    await page.fill('[data-testid="reg-password"]', user.password);
    await page.fill('[data-testid="reg-confirm"]', user.password);
    const age = page.getByTestId('reg-age-confirm');
    if ((await age.count()) > 0) await age.check();

    const regResponse = page.waitForResponse(
      (res) => res.url().includes('/api/auth/register') && res.request().method() === 'POST',
      { timeout: 20000 }
    );
    await page.click('[data-testid="reg-submit"]');
    const regBody = (await (await regResponse).json().catch(() => ({}))) as { emailVerificationRequired?: boolean };
    if (regBody.emailVerificationRequired) {
      const verified = await page.request.post(`${API_BASE}/api/test/verify-email`, { data: { email: user.email } });
      expect(verified.ok()).toBe(true);
    }

    await page.waitForSelector('[data-testid="game-container"]:not(.hidden)', { timeout: 30000 });
    await page.waitForTimeout(2000);

    // First open: exactly one click. No second toggle is performed.
    await page.waitForSelector('#quest-hud:not(.hidden)', { timeout: 15000 });
    await page.click('#quest-hud-header');
    const list = page.locator('#quest-list');
    await expect(list).toBeVisible();

    const questCount = () =>
      list.evaluate((el) => ((el.textContent || '').match(/\d+\s*\/\s*\d+/g) || []).length);

    // The single open must converge on the three quests; a second toggle would
    // be required if the first open rendered blank/stale.
    await expect.poll(questCount, { timeout: 15000 }).toBe(3);
    expect((await list.textContent()) || '').toMatch(/\d+\s*\/\s*\d+/);

    // Toggle close/open still works and keeps the quests mounted.
    await page.click('#quest-hud-header');
    await expect(list).toBeHidden();
    await page.click('#quest-hud-header');
    await expect(list).toBeVisible();
    await expect.poll(questCount).toBe(3);

    // Layout contract: the HUD must never overlap the chat panel, including
    // short viewports where the two panels would otherwise intersect.
    for (const [width, height] of [[1280, 800], [1366, 768], [1280, 500]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(400);
      const geometry = await page.evaluate(() => {
        const hud = document.getElementById('quest-hud')!.getBoundingClientRect();
        const chat = document.getElementById('chat-panel')!.getBoundingClientRect();
        const x = Math.max(0, Math.min(hud.right, chat.right) - Math.max(hud.x, chat.x));
        const y = Math.max(0, Math.min(hud.bottom, chat.bottom) - Math.max(hud.y, chat.y));
        return { area: x * y, hudBottom: hud.bottom, chatTop: chat.top };
      });
      expect(geometry.area, `HUD/chat overlap at ${width}x${height}`).toBe(0);
      expect(geometry.hudBottom).toBeLessThanOrEqual(geometry.chatTop);
    }
  });
});