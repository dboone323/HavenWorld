import { test, expect } from '@playwright/test';
import { LoginPage } from './pages/LoginPage';
import { LobbyPage } from './pages/LobbyPage';
import { RoomPage } from './pages/RoomPage';

test.describe('Daily login reward display (#123)', () => {
  test('fresh account: modal award matches the credited balance; repeat does not re-credit', async ({ page }) => {
    const timestamp = Date.now().toString(36);
    const username = `e2e_${timestamp}`;
    const email = `e2e_daily_${timestamp}@havenworld.test`;
    const password = 'SecurePassword123!';

    const loginPage = new LoginPage(page);
    const lobbyPage = new LobbyPage(page);
    const roomPage = new RoomPage(page);

    await loginPage.goto();
    await loginPage.register({ username, email, password });
    await loginPage.verifyEmailViaTestRoute(email);
    await loginPage.login(email, password);

    // Land in the lobby or straight into a room; either way, end up in a room
    // so RoomScene runs the daily claim (and shows the modal).
    const lobbyVisible = await lobbyPage.lobbyPanel.isVisible().catch(() => false);
    if (lobbyVisible) {
      await lobbyPage.selectPublicTab();
      await lobbyPage.enterRoom('Haven Park');
    } else {
      await roomPage.waitForRoomReady(20_000);
    }

    const modal = page.locator('#daily-login-modal');
    await expect(modal).toBeVisible({ timeout: 20_000 });
    await expect(modal).toContainText('Day 1 streak!');
    await expect(modal).toContainText('+20 Coins');

    // Fresh accounts start at 100 coins; the first award is 20, so the HUD
    // must show 120 once the receipt is committed.
    const hudAfterFirst = await page.locator('#coin-amount').textContent();
    expect(Number(hudAfterFirst?.replace(/\D/g, ''))).toBe(120);

    // Repeat through the same client entry point: no reward modal, no credit.
    await page.locator('[data-testid="btn-daily-gift"]').click();
    await page.waitForTimeout(2_000);
    await expect(page.locator('#daily-login-modal')).toHaveCount(0);
    const hudAfterRepeat = await page.locator('#coin-amount').textContent();
    expect(Number(hudAfterRepeat?.replace(/\D/g, ''))).toBe(120);
  });
});