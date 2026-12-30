import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import {
  waitForLeaderboardReady,
  waitForRouteReady,
} from './leaderboard-ready';

// Every page puts its content in one <main id="main-content">, opens with a
// skip link to it, keeps the rest in landmarks and steps its headings down
// one level at a time (DOS/Rate#764). a11y.spec.ts runs the WCAG tags; these
// axe rules are best practices, so they are named here.
const SKIP_LINK_PAGES = [
  '/',
  '/smartphones',
  '/smartphones/iphone-16-pro-max-256gb',
  '/compare',
  '/merchants',
  '/inspect',
  '/faq',
  '/watchlist',
  '/leaderboard',
  '/deals',
];

const LANDMARK_PAGES: { path: string; status?: number }[] = [
  ...SKIP_LINK_PAGES.map((path) => ({ path })),
  { path: '/laptops' },
  {
    path: '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
  },
  { path: '/merchants/11111111-1111-4111-8111-111111111111' },
  { path: '/developers' },
  { path: '/about-us' },
  { path: '/contact-us' },
  { path: '/privacy-policy' },
  { path: '/login' },
  { path: '/a11y-unknown-page', status: 404 },
];

const RULES = [
  'landmark-one-main',
  'landmark-no-duplicate-main',
  'landmark-main-is-top-level',
  'landmark-banner-is-top-level',
  'landmark-no-duplicate-banner',
  'region',
  'heading-order',
];

// Headings hidden at one width (the catalog filter panel's title on desktop)
// change the order axe sees, so both layouts are checked.
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
];

for (const viewport of VIEWPORTS) {
  for (const { path, status = 200 } of LANDMARK_PAGES) {
    test(`one main landmark and ordered headings on ${path} (${viewport.name})`, async ({
      page,
    }) => {
      // The home page and the merchant directory render thousands of nodes.
      test.setTimeout(90_000);
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      const res = await page.goto(path);
      expect(res?.status()).toBe(status);
      // Scan the hydrated page: effects add DOM after load.
      await waitForRouteReady(page, path);
      await expect(page.locator('main')).toHaveCount(1);
      await expect(page.locator('main#main-content')).toHaveCount(1);

      const { violations } = await new AxeBuilder({ page })
        .withRules(RULES)
        .analyze();
      const summary = violations.map(
        (v) =>
          `${v.id}: ${v.nodes
            .slice(0, 5)
            .map((n) => n.target.join(' '))
            .join(' | ')}`
      );
      expect(summary).toEqual([]);
    });
  }
}

for (const path of SKIP_LINK_PAGES) {
  test(`the skip link is the first stop and focuses main on ${path}`, async ({
    page,
  }) => {
    await page.goto(path);
    await waitForRouteReady(page, path);
    const skip = page.locator('a.rate-skip-link');
    await expect(skip).toHaveAttribute('href', '#main-content');
    await expect(skip).toHaveText('Chuyển đến nội dung chính');
    // Hidden (clipped to 1px) until it has focus.
    expect((await skip.boundingBox())?.width ?? 0).toBeLessThanOrEqual(1);

    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();

    await page.keyboard.press('Enter');
    await expect(page.locator('main#main-content')).toBeFocused();
    // The jump lands the start of the content below the navbar, not under it.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const header = document.querySelector('header.header');
          const first = document.querySelector(
            'main#main-content :is(h1, h2, nav, p)'
          );
          if (!header || !first) return 'missing';
          return first.getBoundingClientRect().top >=
            header.getBoundingClientRect().bottom - 1
            ? 'below'
            : 'covered';
        })
      )
      .toBe('below');
    // The next stop is a control inside the content, not the navbar.
    await page.keyboard.press('Tab');
    await expect
      .poll(() =>
        page.evaluate(
          () => document.activeElement?.closest('main')?.id ?? 'outside main'
        )
      )
      .toBe('main-content');
  });
}

test('the skip link speaks the page language', async ({ page }) => {
  await page.goto('/en/faq');
  await expect(page.locator('a.rate-skip-link')).toHaveText(
    'Skip to main content'
  );
  await page.goto('/vi/faq');
  await expect(page.locator('a.rate-skip-link')).toHaveText(
    'Chuyển đến nội dung chính'
  );
});

// DOS/Rate#3090: the navbar is the page's banner landmark (it was a div), exactly one per
// page, and a name only sits on an element that exposes it.
for (const path of SKIP_LINK_PAGES) {
  test(`the navbar is the only banner landmark on ${path}`, async ({
    page,
  }) => {
    await page.goto(path);
    await waitForRouteReady(page, path);
    await expect(page.getByRole('banner')).toHaveCount(1);
    await expect(page.locator('header.header')).toHaveCount(1);
  });
}

test('names sit on elements that expose them (filter drawer, colour list)', async ({
  page,
}) => {
  await page.goto('/smartphones');
  await page.waitForLoadState('networkidle');
  // The closed drawer has no role, so it carries no aria-labelledby either.
  await expect(page.locator('#filterSlider')).toHaveCount(1);
  await expect(
    page.locator('#filterSlider:not([role])[aria-labelledby]')
  ).toHaveCount(0);
  // The seeded watch is the product with colours.
  await page.goto('/smartwatches/e2e-hero-watch-49mm-64gb');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.rate-pdv-colors')).toHaveCount(1);
  await expect(
    page.locator('.rate-pdv-colors[role="group"][aria-label]')
  ).toHaveCount(1);
});

// DOS/Rate#3089, #4081: a product's image next to its title link must never create a second
// tab stop or duplicate accessible link (Hub thumbnails use decorative aria-hidden spans;
// Detail thumbnails keep aria-hidden anchors).
test('the leaderboard has no image-only link that repeats a title link', async ({
  page,
}) => {
  await page.goto('/leaderboard');
  await waitForLeaderboardReady(page, '/leaderboard');
  const repeated = await page.evaluate(() => {
    // Rows rendered: Hub thumbnails use [aria-hidden="true"] span wrappers and Detail keeps hidden anchors (containing an <img> or <ImagePlaceholder> <svg>).
    if (
      document.querySelectorAll(
        'main [data-testid="hub-item-row"] [aria-hidden="true"] :is(img, svg), main a[aria-hidden="true"] :is(img, svg)'
      ).length === 0
    ) {
      return ['no leaderboard image thumbnails rendered'];
    }
    const links = [
      ...document.querySelectorAll<HTMLAnchorElement>('a[href]'),
    ].filter(
      (a) => a.getAttribute('aria-hidden') !== 'true' && a.tabIndex >= 0
    );
    const textHrefs = new Set(
      links
        .filter((a) => (a.textContent ?? '').trim() !== '')
        .map((a) => a.getAttribute('href'))
    );
    return links
      .filter(
        (a) =>
          (a.textContent ?? '').trim() === '' &&
          a.querySelector('img') !== null &&
          textHrefs.has(a.getAttribute('href'))
      )
      .map((a) => a.getAttribute('href'))
      .slice(0, 5);
  });
  expect(repeated).toEqual([]);
});
