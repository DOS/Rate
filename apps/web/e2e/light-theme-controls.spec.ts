import { expect, test } from '@playwright/test';
import { contrastOf, expectReadable, settled } from './contrast-helpers';

// On the light theme the obsidian surfaces turn light (DOS/Rate#1435). A
// control drawn with light ink for the dark ground then vanished: the versus
// custom-weights button and the compare tray's title, collapse and remove
// buttons were near-white on a near-white ground (DOS/Rate#1521). axe missed
// them, so measure each control's text against the ground it sits on, in
// both themes: 4.5:1 (WCAG 2.1 1.4.3).
const VERSUS =
  '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb';

const trayItems = [
  ['iphone-16-pro-max-256gb', 'iPhone 16 Pro Max 256GB', 28990000],
  ['samsung-galaxy-s25-ultra-256gb', 'Galaxy S25 Ultra 256GB', 26490000],
].map(([slug, name, min_price]) => ({
  slug,
  name,
  min_price,
  thumbnail: null,
  brand: '',
}));

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`${colorScheme} theme`, () => {
    test.use({ colorScheme, viewport: { width: 1280, height: 900 } });

    test('versus scoreboard and matchup controls are readable', async ({
      page,
    }) => {
      const res = await page.goto(VERSUS);
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await settled(page);

      // The custom-weights toggle is not offered while no seeded product
      // has a criterion score (DOS/Rate#1556); the other controls are.
      await expect(page.locator('.rate-scoreboard-dark').first()).toBeVisible();

      const controls = await contrastOf(
        page.locator(
          '.rate-scoreboard-dark :is(button, select), form:has(select) :is(select, button:not([disabled]))'
        )
      );
      expect(controls.length, 'controls measured').toBeGreaterThan(3);
      expectReadable(controls, 'versus controls');

      // The matchup selects follow the theme: no obsidian field on light.
      const selects = page.locator('form:has(select) select');
      await expect(selects).toHaveCount(2);
      for (const select of await selects.all()) {
        const ground = await select.evaluate(
          (el) => getComputedStyle(el).backgroundColor
        );
        const [r = 0, g = 0, b = 0] = (ground.match(/\d+/g) ?? []).map(Number);
        const light = (r + g + b) / 3 > 128;
        expect(light, `matchup select ground ${ground}`).toBe(
          colorScheme === 'light'
        );
      }
    });

    test('compare tray title and buttons are readable', async ({ page }) => {
      await page.addInitScript((value) => {
        window.localStorage.setItem('rate_compare_tray_v1', value);
      }, JSON.stringify(trayItems));
      await page.goto('/deals');
      const tray = page
        .locator(
          ':is(div.position-fixed.bottom-0, [data-testid="compare-tray-bar"]) :is([data-slot="card"], .card)'
        )
        .first();
      await expect(tray.locator('#rate-compare-tray-items')).toBeVisible();
      await settled(page);
      const measures = await contrastOf(
        tray.locator(':is(button, a, .fw-bold, .font-bold)')
      );
      // Title, collapse, clear, compare and one remove button per item.
      expect(measures.length).toBeGreaterThanOrEqual(5);
      expectReadable(measures, 'compare tray');
    });
  });
}
