import { test, expect, type Page } from '@playwright/test';
import { LoginPage } from './pages/LoginPage';
import { RoomPage } from './pages/RoomPage';

// The app registers a service worker that serves cached assets and bypasses
// page.route; blocking it keeps the thumbnail loading-state test deterministic.
test.use({ serviceWorkers: 'block' });

const PASSWORD = 'Password123!';
const CHAIR_ID = 'furniture-chair';

function makeUser(tag: string) {
  const ts = Date.now().toString().slice(-6);
  return {
    username: `d88_${tag}_${ts}`,
    email: `d88_${tag}_${ts}@havenworld.test`,
    password: PASSWORD,
  };
}

async function setupRoom(page: Page, user: { email: string; password: string }): Promise<RoomPage> {
  const loginPage = new LoginPage(page);
  const roomPage = new RoomPage(page);
  await loginPage.goto();
  await loginPage.register(user);
  await loginPage.verifyEmailViaTestRoute(user.email);
  await loginPage.login(user.email, user.password);
  await roomPage.waitForRoomReady();
  return roomPage;
}

async function enterDecorate(page: Page, roomPage: RoomPage): Promise<void> {
  await roomPage.btnDecorate.click();
  await expect(roomPage.roomEditorInventory).toBeVisible({ timeout: 10000 });
}

async function chairTray(page: Page) {
  return page.locator(`.editor-inventory-item-btn[data-item-id="${CHAIR_ID}"]`);
}

async function placeChair(page: Page, roomPage: RoomPage, x = 700, y = 450): Promise<void> {
  const chair = await chairTray(page);
  await expect(chair).toBeVisible();
  await chair.click();
  await roomPage.clickCanvas(x, y);
  await expect(chair).toContainText('×0');
  await expect(chair).toBeDisabled();
}

async function countPlaced(page: Page, itemId: string): Promise<number> {
  return page.evaluate((id) => {
    const editor = (window as any).__havenRoomEditor;
    let n = 0;
    editor?.furnitureManager?.allPlaced?.forEach?.((f: any) => {
      if (f.itemId === id) n++;
    });
    return n;
  }, itemId);
}

async function selectPlacedChair(page: Page, roomPage: RoomPage): Promise<void> {
  // The chair sits where it was placed; the editor's pointer pick is the real
  // selection path. Try the placement point and a few nearby screen positions
  // because the mesh/floor projection can shift by a few pixels after reload.
  const candidates = [
    [700, 450],
    [720, 470],
    [680, 430],
    [740, 490],
    [700, 480],
  ];
  for (const [x, y] of candidates) {
    await page.mouse.click(x, y);
    if (await page.locator('#furniture-selected-toolbar').isVisible().catch(() => false)) {
      return;
    }
  }
  throw new Error('Could not select the placed chair on the canvas');
}

test.describe('Issue #88 — decorator draft bugs', () => {
  test('x1 item: tray decrements live and a second placement is blocked', async ({ page }) => {
    const user = makeUser('x1');
    const roomPage = await setupRoom(page, user);
    await enterDecorate(page, roomPage);

    const chair = await chairTray(page);
    await expect(chair).toContainText('×1');

    await placeChair(page, roomPage);
    await expect(chair).toContainText('×0');
    await expect(chair).toBeDisabled();

    // Forced click on the disabled tray button must not place a second copy.
    await chair.click({ force: true }).catch(() => {});
    await expect(chair).toContainText('×0');
    await expect(chair).toBeDisabled();

    // Save the one legitimate placement.
    await page.click('#btn-save-layout');
    await expect(roomPage.roomEditorInventory).not.toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(1500);

    // Re-enter: one chair in the room, none in inventory; no duplicate row.
    await roomPage.btnDecorate.click();
    await expect(roomPage.roomEditorInventory).toBeVisible({ timeout: 15000 });
    // After a successful save the x1 row is spent: the chair is in the room and
    // no longer offered for placement (button absent, or disabled at ×0).
    const chairLocator = page.locator('.editor-inventory-item-btn[data-item-id="furniture-chair"]');
    if ((await chairLocator.evaluateAll((els) => els.length)) > 0) {
      await expect(chairLocator.first()).toBeDisabled();
      await expect(chairLocator.first()).toContainText('×0');
    }
    expect(await countPlaced(page, CHAIR_ID)).toBe(1);

    await roomPage.btnCloseEditor.click();
  });

  test('Put Away commits immediately, updates the tray live, and survives Cancel', async ({ page }) => {
    const user = makeUser('putaway');
    const roomPage = await setupRoom(page, user);
    await enterDecorate(page, roomPage);

    // Place one chair and save, so the room starts with a committed chair and
    // the inventory is empty (x1).
    await placeChair(page, roomPage);
    await page.click('#btn-save-layout');
    await expect(roomPage.roomEditorInventory).not.toBeVisible({ timeout: 10000 });

    // Re-enter: the chair is in the room, the tray is out of stock.
    await roomPage.btnDecorate.click();
    await expect(roomPage.roomEditorInventory).toBeVisible({ timeout: 10000 });
    // The chair is a committed room item and the x1 inventory row is spent, so
    // it is either absent from the tray or shown disabled at ×0.
    const chairLocator = page.locator('.editor-inventory-item-btn[data-item-id="furniture-chair"]');
    if ((await chairLocator.evaluateAll((els) => els.length)) > 0) {
      await expect(chairLocator.first()).toBeDisabled();
      await expect(chairLocator.first()).toContainText('×0');
    }
    expect(await countPlaced(page, CHAIR_ID)).toBe(1);

    await selectPlacedChair(page, roomPage);
    await expect(page.locator('#furniture-selected-toolbar')).toBeVisible({ timeout: 10000 });

    // Put Away via the real toolbar button.
    await page.locator('#btn-furniture-remove').click();

    // Tray updates live: the returned chair is placeable again (×1).
    await expect(await chairTray(page)).toContainText('×1');

    // Close with no pending changes (the removal was already committed): the
    // editor exits, and the room stays empty with the chair back in inventory.
    await roomPage.btnCloseEditor.click();
    await roomPage.btnDecorate.click();
    await expect(roomPage.roomEditorInventory).toBeVisible({ timeout: 10000 });
    expect(await countPlaced(page, CHAIR_ID)).toBe(0);
    await expect(await chairTray(page)).toContainText('×1');

    await roomPage.btnCloseEditor.click();
  });

  test('furniture thumbnails show a loading state instead of dark/empty boxes', async ({ page }) => {
    const user = makeUser('thumb');
    const roomPage = await setupRoom(page, user);

    // Delay the asset stream so the skeleton is observable before the image
    // finishes loading; a fresh browser context has no warm image cache.
    await page.route((url) => url.pathname.includes('/assets/'), async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await route.continue();
    });

    await enterDecorate(page, roomPage);
    const chair = await chairTray(page);
    await expect(chair).toBeVisible();

    const skeleton = chair.locator('.editor-icon-skeleton');
    await expect(skeleton).toBeVisible({ timeout: 2000 });
    await expect(chair.locator('img')).toHaveCSS('opacity', '0');

    // Once the thumbnail arrives, the skeleton is replaced by the loaded image.
    await expect(skeleton).toBeHidden({ timeout: 10000 });
    await expect(chair.locator('img')).toHaveCSS('opacity', '1');

    await roomPage.btnCloseEditor.click();
  });
});