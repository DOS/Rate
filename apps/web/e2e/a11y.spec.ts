import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// WCAG 2.2 A/AA checks with axe on every public page (seeded in
// apps/web/e2e/seed.sql), color-contrast included (DOS/Rate#362), at desktop
// and phone widths (DOS/Rate#421): every rule must pass.
const PAGES: { path: string; status?: number }[] = [
  { path: '/' },
  { path: '/smartphones' },
  { path: '/laptops' },
  { path: '/tablets' },
  { path: '/smartwatches' },
  { path: '/earbuds' },
  { path: '/smartphones/iphone-16-pro-max-256gb' },
  {
    path: '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb',
  },
  {
    path: '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
  },
  { path: '/merchants' },
  { path: '/merchants/11111111-1111-4111-8111-111111111111' },
  { path: '/leaderboard' },
  { path: '/deals' },
  { path: '/inspect' },
  { path: '/watchlist' },
  { path: '/developers' },
  { path: '/about-us' },
  { path: '/contact-us' },
  { path: '/faq' },
  { path: '/privacy-policy' },
  { path: '/login' },
  { path: '/register' },
  { path: '/forgot-password' },
  { path: '/two-factor-auth' },
  { path: '/a11y-unknown-page', status: 404 },
];

// The phone width renders the mobile nav, the sticky filter bar and wrapped
// badges, which the desktop layout hides.
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
];

// Both themes, picked through the system setting the theme script follows
// (DOS/Rate#1435).
const THEMES = ['light', 'dark'] as const;

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    for (const { path, status = 200 } of PAGES) {
      test(`no accessibility violations on ${path} (${viewport.name}, ${theme})`, async ({
        page,
      }) => {
        // color-contrast checks every text node; the home page and the merchant
        // directory render thousands, which takes longer than the 30s default.
        test.setTimeout(120_000);
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        });
        const res = await page.goto(path);
        expect(res?.status()).toBe(status);
        // Scan the hydrated page: effects add DOM after load.
        await page.waitForLoadState('networkidle');
        const { violations } = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze();
        const summary = violations.map(
          (v) =>
            `${v.impact} ${v.id}: ${v.nodes
              .slice(0, 3)
              .map((n) => n.target.join(' '))
              .join(' | ')}`
        );
        expect(summary).toEqual([]);
      });
    }
  }
}

// DOS/Rate#3088: the same card CTA text for every product made a screen reader's links
// list read "Xem chi tiet" 37 times (WCAG 2.4.4). Each CTA now carries an aria-label with
// the item name that still contains the visible text (WCAG 2.5.3).
const CTA_LABELS: [string, string][] = [
  ['productCard', 'viewDetails'],
  ['productCard', 'priceHistory'],
  ['rate.home', 'viewMerchantAuditBtn'],
  ['leaderboard', 'viewAuditDetailBtn'],
  ['leaderboard', 'view1v1DeepBtn'],
  ['deals', 'audit10PlatformsLink'],
  ['merchants', 'viewTrustProfileCta'],
  ['merchants', 'openStorefrontCta'],
];
const CTA_PAGES = ['/', '/smartphones', '/leaderboard', '/deals', '/merchants'];

for (const lang of ['vi', 'en'] as const) {
  const messages = JSON.parse(
    readFileSync(join(__dirname, `../locales/${lang}.json`), 'utf8')
  ) as Record<string, unknown>;
  const visibleTexts = CTA_LABELS.map(([ns, key]) => {
    const value = [...ns.split('.'), key].reduce<unknown>(
      (o, k) => (o as Record<string, unknown>)[k],
      messages
    );
    return String(value)
      .replace(/\s*[\u2192\u2197]+\s*$/u, '')
      .trim();
  });

  for (const path of CTA_PAGES) {
    test(`card CTA links name their item on ${path} (${lang})`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(90_000);
      await page
        .context()
        .addCookies([{ name: 'NEXT_LOCALE', value: lang, url: baseURL! }]);
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const found = await page.evaluate((texts) => {
        const bad: string[] = [];
        let count = 0;
        for (const a of document.querySelectorAll('a[href]')) {
          const own = (a.textContent ?? '')
            .replace(/\s*[\u2192\u2197]+\s*$/u, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!texts.includes(own)) continue;
          count += 1;
          const name = a.getAttribute('aria-label') ?? '';
          if (name.length <= own.length || !name.includes(own)) {
            bad.push(`${own} -> "${name}" (${a.getAttribute('href')})`);
          }
        }
        return { count, bad: bad.slice(0, 5) };
      }, visibleTexts);
      expect(found.bad).toEqual([]);
      if (path === '/smartphones') expect(found.count).toBeGreaterThan(0);
    });
  }
}

// DOS/Rate#3094: the watchlist repeats three controls for every item, so each carries the
// item name in its accessible name, and two items never share a name.
test('watchlist item controls name their item', async ({ page }) => {
  test.setTimeout(90_000);
  const messages = JSON.parse(
    readFileSync(join(__dirname, '../locales/vi.json'), 'utf8')
  ) as { watchlist: Record<string, string> };
  const word = (key: string) => messages.watchlist[key] ?? '';
  const visible: string[] = [
    word('priceChartLink'),
    word('viewBestSellersLink').replace(/\s*[\u2192]+\s*$/u, ''),
    word('removeFromWatchlistBtn'),
  ];
  const items = [
    ['iphone-16-pro-max-256gb', 'iPhone 16 Pro Max 256GB'],
    ['samsung-galaxy-s25-ultra-256gb', 'Samsung Galaxy S25 Ultra 256GB'],
  ].map(([slug, name]) => ({
    slug,
    name,
    brand: 'E2E',
    categoryPath: '/smartphones',
    thumbnail: null,
    priceWhenAdded: 1000000,
    targetPrice: 900000,
    currency: 'VND',
    addedAt: new Date().toISOString(),
  }));
  await page.addInitScript((value) => {
    window.localStorage.setItem('rate_price_watchlist_v1', value);
  }, JSON.stringify(items));
  await page.goto('/watchlist');
  await page.waitForLoadState('networkidle');
  // The cards render after hydration reads localStorage.
  await expect(
    page.getByRole('button', { name: word('removeFromWatchlistBtn') })
  ).toHaveCount(items.length);
  const names = await page.evaluate((texts) => {
    const out: Record<string, string[]> = {};
    for (const el of document.querySelectorAll('a[href], button')) {
      const own = (el.textContent ?? '')
        .replace(/\s*[\u2192]+\s*$/u, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!texts.includes(own)) continue;
      (out[own] ??= []).push(el.getAttribute('aria-label') ?? '');
    }
    return out;
  }, visible);
  for (const text of visible) {
    const labels = names[text] ?? [];
    expect(
      labels.length,
      `controls with text "${text}"`
    ).toBeGreaterThanOrEqual(items.length);
    for (const label of labels) {
      expect(label.length).toBeGreaterThan(text.length);
      expect(label).toContain(text);
    }
    expect(new Set(labels).size).toBe(labels.length);
  }
});
