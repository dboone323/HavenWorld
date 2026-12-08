import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 320, height: 480 },
  { width: 700, height: 360 },
  { width: 1280, height: 800 },
]) {
  test(`wardrobe shows the complete layered avatar at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    // Mount the real wardrobe through Vite without signing into a game account.
    await page.route('**/__wardrobe_layout_test__', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' }),
    );
    await page.goto('/__wardrobe_layout_test__');
    const modulePath = '/src/ui/AvatarCustomizer.ts';
    await page.evaluate(async (path) => {
      const { AvatarCustomizer } = await import(path);
      new AvatarCustomizer({ outfitHead: 'trapper-hat' }).open();
    }, modulePath);

    const wardrobe = page.getByTestId('avatar-customizer');
    const stage = wardrobe.locator('.wardrobe-preview-stage');
    const avatar = wardrobe.locator('#wardrobe-avatar');
    const base = avatar.locator('#wardrobe-preview-base');
    const hat = avatar.locator('#wardrobe-preview-hat');

    await expect(avatar).toBeInViewport({ ratio: 0.99 });
    const stageBox = (await stage.boundingBox())!;
    const avatarBox = (await avatar.boundingBox())!;
    expect(avatarBox.x).toBeGreaterThanOrEqual(stageBox.x);
    expect(avatarBox.y).toBeGreaterThanOrEqual(stageBox.y);
    expect(avatarBox.x + avatarBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width);
    expect(avatarBox.y + avatarBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height);
    expect(Math.abs(avatarBox.width - avatarBox.height)).toBeLessThan(2);
    await expect(base).toHaveCSS('background-image', /Character.*Base.*Sprite/);
    await expect(hat).toHaveCSS('background-image', /Trapper.*Hat/);

    const frontPosition = await base.evaluate((el) => getComputedStyle(el).backgroundPosition);
    await wardrobe.getByRole('button', { name: 'Back', exact: true }).click();
    const backPosition = await base.evaluate((el) => getComputedStyle(el).backgroundPosition);
    expect(backPosition).not.toBe(frontPosition);
    await expect(hat).toHaveCSS('background-position', backPosition);
    await wardrobe.getByRole('button', { name: 'Sit', exact: true }).click();
    const sitPosition = await base.evaluate((el) => getComputedStyle(el).backgroundPosition);
    expect([frontPosition, backPosition]).not.toContain(sitPosition);
    await expect(hat).toHaveCSS('background-position', sitPosition);
    const modal = wardrobe.locator('.catalog-modal');
    if (viewport.width <= 580) {
      await expect(modal).toHaveCSS('overflow-y', 'auto');
      const heading = wardrobe.getByText('Wardrobe & Style', { exact: true });
      await heading.scrollIntoViewIfNeeded();
      await expect(heading).toBeInViewport();
      await wardrobe.getByRole('button', { name: /Headwear/ }).click({ timeout: 5000 });
      const hatItem = wardrobe.getByRole('img', { name: 'Trapper Hat' });
      await hatItem.scrollIntoViewIfNeeded();
      await expect(hatItem).toBeInViewport();
      await expect(wardrobe.getByRole('img', { name: 'Pink Llama Sweater' })).toHaveCount(0);
    } else {
      await expect(modal).toHaveCSS('overflow-y', 'hidden');
    }

    await wardrobe.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(wardrobe).toHaveCount(0);
  });
}
