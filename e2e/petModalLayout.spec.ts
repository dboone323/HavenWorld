import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 320, height: 480 },
  { width: 700, height: 360 },
  { width: 1280, height: 800 },
]) {
  test(`pet modal and adoption fields fit at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    // Mount the real component and shared stylesheet without a game account or adoption request.
    await page.route('**/__pet_modal_layout_test__', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/src/style.css">',
      }),
    );
    await page.goto('/__pet_modal_layout_test__');
    await page.evaluate(async (path) => {
      const { PetManagementPanel } = await import(path);
      await PetManagementPanel.show();
    }, '/src/ui/PetManagementPanel.ts');

    const modal = page.locator('#pet-modal-overlay > div');
    const type = modal.locator('#pet-type-select');
    const name = modal.getByPlaceholder('Pet Name');
    const adopt = modal.getByRole('button', { name: 'Adopt Pet', exact: true });
    const close = modal.locator('#pet-panel-close');
    await expect(modal.getByRole('heading', { name: /Pet Companions/ })).toBeVisible();

    const bounds = await modal.evaluate((panel) => {
      const panelRect = panel.getBoundingClientRect();
      const panelStyle = getComputedStyle(panel);
      const innerLeft = panelRect.left + parseFloat(panelStyle.borderLeftWidth);
      const innerRight = panelRect.right - parseFloat(panelStyle.borderRightWidth);
      const controls = Array.from(panel.querySelectorAll('select, input, button'), (control) => {
        const rect = control.getBoundingClientRect();
        return { id: control.id, left: rect.left, right: rect.right };
      });
      return {
        left: panelRect.left,
        right: panelRect.right,
        innerLeft,
        innerRight,
        controls,
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        clientWidth: panel.clientWidth,
        scrollWidth: panel.scrollWidth,
      };
    });
    expect(bounds.left, 'modal left edge').toBeGreaterThanOrEqual(0);
    expect(bounds.right, 'modal right edge').toBeLessThanOrEqual(bounds.viewportWidth);
    expect(bounds.documentWidth, 'document must not scroll horizontally').toBeLessThanOrEqual(bounds.viewportWidth);
    expect(bounds.scrollWidth, 'modal must not scroll horizontally').toBeLessThanOrEqual(bounds.clientWidth);
    for (const control of bounds.controls) {
      expect(control.left, `${control.id} left edge`).toBeGreaterThanOrEqual(bounds.innerLeft);
      expect(control.right, `${control.id} right edge`).toBeLessThanOrEqual(bounds.innerRight);
    }

    for (const control of [type, name, adopt, close]) await expect(control).toBeInViewport();
    await type.selectOption('BABY_DRAGON');
    await expect(type).toHaveValue('BABY_DRAGON');
    await name.fill('Layout Tester');
    await expect(name).toHaveValue('Layout Tester');
    await expect(adopt).toBeEnabled();
    // Never click Adopt. Exercise the real Close button instead.
    await close.click();
    await expect(modal).toHaveCount(0);
  });
}
