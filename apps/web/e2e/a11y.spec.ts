import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { waitForRouteReady } from './leaderboard-ready';

// WCAG 2.2 A/AA checks with axe on every public page (seeded in
// apps/web/e2e/seed.sql), color-contrast included (DOS/Rate#362), at desktop
// and phone widths (DOS/Rate#421): every rule must pass.
const PAGES: { path: string; status?: number }[] = [
  { path: '/' },
  { path: '/categories' },
  { path: '/smartphones' },
  { path: '/laptops' },
  { path: '/tablets' },
  { path: '/smartwatches' },
  { path: '/earbuds' },
  { path: '/banks' },
  { path: '/smartphones/iphone-16-pro-max-256gb' },
  {
    path: '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb',
  },
  {
    path: '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
  },
  { path: '/merchants' },
  { path: '/merchants/11111111-1111-4111-8111-111111111111' },
  { path: '/businesses' },
  { path: '/businesses/e2e-verified-retail-vn' },
  { path: '/business' },
  { path: '/leaderboard' },
  { path: '/deals' },
  { path: '/inspect' },
  { path: '/watchlist' },
  { path: '/rewards' },
  { path: '/requests' },
  { path: '/developers' },
  { path: '/mcp' },
  { path: '/methodology' },
  { path: '/about-us' },
  { path: '/contact-us' },
  { path: '/faq' },
  { path: '/privacy-policy' },
  { path: '/terms' },
  { path: '/email/unsubscribed' },
  { path: '/email/preferences' },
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
        await waitForRouteReady(page, path);
        const pathname = new URL(path, 'http://localhost').pathname;
        if (
          pathname === '/developers' ||
          pathname === '/mcp' ||
          pathname === '/deals'
        ) {
          await page.evaluate(() => {
            for (const details of document.querySelectorAll('details')) {
              details.open = true;
            }
          });
          await expect(page.locator('details:not([open])')).toHaveCount(0);
        }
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

// DOS/Rate#3088: repeated generic CTA text across cards/rows made a screen reader's
// links list ambiguous (WCAG 2.4.4). Each remaining CTA carries an aria-label with
// the item name that still contains the visible text (WCAG 2.5.3).
const CTA_LABELS: [string, string][] = [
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
      await waitForRouteReady(page, path);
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
      if (path === '/merchants') expect(found.count).toBeGreaterThan(0);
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

// DOS/Rate#3113: the controls that only show with live deal data (size picker button, best
// deal link) name their item too. The live deals response is mocked so both render.
test('watchlist conditional controls name their item', async ({ page }) => {
  test.setTimeout(90_000);
  const slugs = ['iphone-16-pro-max-256gb', 'samsung-galaxy-s25-ultra-256gb'];
  const items = slugs.map((slug) => ({
    slug,
    name: slug,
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
  await page.route('**/api/v1/rate/watchlist?*', async (route) => {
    const deals = Object.fromEntries(
      slugs.map((slug, i) => [
        slug,
        {
          slug,
          current_min_price: 1000000,
          current_max_price: 1200000,
          merchant_count: 2,
          platform_count: 2,
          offer_platforms: ['shopee'],
          size_required: true,
          best_offer: {
            id: `offer-${i}`,
            title: slug,
            price: 1000000 + i,
            original_price: 1200000,
            url: `https://example.com/deal-${i}`,
            platform: 'shopee',
            merchant_name: `Shop ${i}`,
            is_official_mall: false,
          },
        },
      ])
    );
    await route.fulfill({ json: { ok: true, items: deals } });
  });
  await page.goto('/watchlist');
  await page.waitForLoadState('networkidle');
  const buttons = page
    .getByTestId('watchlist-size-required')
    .getByRole('button');
  await expect(buttons).toHaveCount(slugs.length);
  const sizeLabels = await buttons.evaluateAll((els) =>
    els.map((el) => el.getAttribute('aria-label') ?? '')
  );
  const dealLinks = page.locator(
    'a[target="_blank"][href^="https://example.com/deal-"]'
  );
  await expect(dealLinks).toHaveCount(slugs.length);
  const dealLabels = await dealLinks.evaluateAll((els) =>
    els.map((el) => [
      (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
      el.getAttribute('aria-label') ?? '',
    ])
  );
  for (const label of sizeLabels) {
    expect(label).toContain('Chọn dung lượng');
    expect(label.length).toBeGreaterThan('Chọn dung lượng'.length);
  }
  expect(new Set(sizeLabels).size).toBe(slugs.length);
  for (const [text = '', label = ''] of dealLabels) {
    expect(label.startsWith(text)).toBe(true);
    expect(label.length).toBeGreaterThan(text.length);
  }
  expect(new Set(dealLabels.map(([, label]) => label)).size).toBe(slugs.length);
});

// DOS/Rate#3712: Business Directory (/businesses) and profile (/businesses/[slug])
// card CTA links qualify their visible text with the business or listing name so
// screen-reader link lists distinguish cards (WCAG 2.4.4) while starting with the
// exact visible label for voice control (WCAG 2.5.3 Label in Name).
const BUSINESS_CTA_CASES: readonly {
  readonly path: string;
  readonly cardSelector: string;
  readonly headingSelector: string;
  readonly expectedName: string;
  readonly visibleByLocale: Record<'vi' | 'en', string>;
}[] = [
  {
    path: '/businesses',
    cardSelector: '[data-testid^="business-card-"]',
    headingSelector: 'h2',
    expectedName: 'E2E Verified Retail Vietnam',
    visibleByLocale: {
      vi: 'Xem hồ sơ & mục liên kết',
      en: 'View profile & related items',
    },
  },
  {
    path: '/businesses/e2e-verified-retail-vn',
    cardSelector: '[data-testid^="business-listing-card-"]',
    headingSelector: 'h3',
    expectedName: 'iPhone 16 Pro Max 256GB',
    visibleByLocale: {
      vi: 'Xem trang đánh giá trên Rate',
      en: 'View on Rate',
    },
  },
];

for (const lang of ['vi', 'en'] as const) {
  for (const {
    path,
    cardSelector,
    headingSelector,
    expectedName,
    visibleByLocale,
  } of BUSINESS_CTA_CASES) {
    test(`business card CTA links satisfy WCAG 2.4.4 and 2.5.3 on ${path} (${lang})`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(90_000);
      await page
        .context()
        .addCookies([{ name: 'NEXT_LOCALE', value: lang, url: baseURL! }]);
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const visibleText = visibleByLocale[lang];
      const matches = await page.evaluate(
        ({ target, cardSel, headingSel }) => {
          const out: {
            text: string;
            ariaLabel: string;
            cardName: string;
            href: string;
          }[] = [];
          for (const a of document.querySelectorAll('a[href]')) {
            const own = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (own !== target) continue;
            const card = a.closest(cardSel);
            const cardName = (
              card?.querySelector(headingSel)?.textContent ?? ''
            )
              .replace(/\s+/g, ' ')
              .trim();
            out.push({
              text: own,
              ariaLabel: a.getAttribute('aria-label') ?? '',
              cardName,
              href: a.getAttribute('href') ?? '',
            });
          }
          return out;
        },
        {
          target: visibleText,
          cardSel: cardSelector,
          headingSel: headingSelector,
        }
      );
      expect(matches.length).toBeGreaterThan(0);
      for (const { text, ariaLabel, cardName } of matches) {
        expect(ariaLabel.startsWith(text)).toBe(true);
        expect(ariaLabel.length).toBeGreaterThan(text.length);
        expect(cardName.length).toBeGreaterThan(0);
        expect(ariaLabel).toContain(cardName);
      }
      expect(
        matches.some(
          (m) =>
            m.cardName === expectedName && m.ariaLabel.includes(expectedName)
        )
      ).toBe(true);
      expect(new Set(matches.map((m) => m.ariaLabel)).size).toBe(
        matches.length
      );
    });
  }
}
