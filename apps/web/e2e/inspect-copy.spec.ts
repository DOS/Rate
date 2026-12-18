import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

// The link checker, the navbar entry to it and seller risk badges speak
// plainly in every locale (DOS/Rate#637).
const JARGON = [
  'kiểm toán',
  'audit',
  'dual risk',
  'dosafe threat',
  'ai review risk',
  'seeding',
];

const inspectLabels = (lang: string) =>
  (
    JSON.parse(
      readFileSync(join(__dirname, `../locales/${lang}.json`), 'utf8')
    ) as { inspect: Record<string, string> }
  ).inspect;

for (const [prefix, lang] of [
  ['', 'vi'],
  ['/en', 'en'],
  ['/cs', 'cs'],
] as const) {
  test(`link checker and nav are plain on ${lang}`, async ({ page }) => {
    await page.goto(`${prefix}/inspect`);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    const hero = (
      await page.locator('.rate-scoreboard-dark').first().innerText()
    ).toLowerCase();
    const navLink = (
      await page
        .locator('#rate-nav-menu ul.nav-menu a[href$="/inspect"]')
        .first()
        .innerText()
    ).toLowerCase();
    const navIconLabel = (
      (await page
        .locator('.mobile_nav a[href$="/inspect"]')
        .first()
        .getAttribute('aria-label')) ?? ''
    ).toLowerCase();
    expect(navLink.trim().length).toBeGreaterThan(0);
    // The page runs a sample check on load; scan its result panel too.
    await expect(page.locator('main h2').first()).toBeVisible();
    const body = (await page.locator('main').first().innerText()).toLowerCase();
    for (const term of JARGON) {
      expect(hero).not.toContain(term);
      expect(navLink).not.toContain(term);
      expect(navIconLabel).not.toContain(term);
      expect(body).not.toContain(term);
    }
  });

  // The spec strip and the copied Markdown summary use translated labels, not
  // hardcoded English ones (DOS/Rate#702).
  test(`inspect summary labels are localized on ${lang}`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    // A seeded product, so the summary has product, score and price lines.
    await page.goto(
      `${prefix}/inspect?q=${encodeURIComponent('iPhone 16 Pro Max')}`
    );
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    // Scope to the main inspect workspace and wait until React 19 streaming
    // hydration commits so the temporary hidden SSR streaming container
    // (DIV#S:1[hidden] under <body>) has been swapped in and removed before
    // clicking strict-mode locators (DOS/Rate#4253).
    const workspace = page.locator(
      '#main-content [data-lazy-section="deep-inspect-workspace"]'
    );
    await expect(workspace).toHaveAttribute('data-inspect-hydrated', 'true');
    await expect(workspace.locator('.rate-stars').first()).toBeVisible();
    await workspace.locator('details.rate-export-menu > summary').click();
    await workspace.getByTestId('inspect-copy-md-btn').click();
    const labels = inspectLabels(lang);
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain(`**${labels.mdProduct}:**`);
    const md = await page.evaluate(() => navigator.clipboard.readText());
    for (const key of ['mdQuery', 'mdBuyerScore', 'mdPriceSignal', 'mdLink']) {
      expect(md).toContain(`**${labels[key]}:**`);
    }
    const body = await page.locator('main').first().innerText();
    expect(body).toContain(`${labels.specModelKey}:`);
    for (const english of [
      'Rate.vn Inspector',
      'Master Product',
      'JReviews Buyer Score',
      'Trust Score',
      'Price Spread',
      '**URL:**',
    ]) {
      expect(md).not.toContain(english);
    }
    for (const english of ['SoC:', 'Model Key:', 'Official Mall']) {
      expect(body).not.toContain(english);
    }
  });

  test(`seller profile risk badges are localized on ${lang}`, async ({
    page,
  }) => {
    await page.goto(`${prefix}/merchants/11111111-1111-4111-8111-111111111111`);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    const badges = (
      await page
        .locator(
          'main .badge, main [data-slot="badge"], .container .badge, .container [data-slot="badge"]'
        )
        .allInnerTexts()
    ).join('\n');
    expect(badges).toMatch(/\d+\/100/);
    expect(badges).not.toMatch(/(^|\n)(Risk|Review Risk): /);
  });
}

// Phase 3B (DOS/Rate#2008): unified 8px button radius and 320px reflow across
// /merchants, /merchants/[id], /inspect, and /watchlist (including ExportMenu
// and open PriceWatchButton popover).
for (const path of [
  '/merchants',
  '/merchants/11111111-1111-4111-8111-111111111111',
  '/inspect',
  '/watchlist',
] as const) {
  test(`${path} uses unified 8px shadcn buttons and fits 320px reflow (#2008)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await page.goto(path))?.status()).toBe(200);
    await page.waitForLoadState('networkidle');

    const buttonAudit = await page.evaluate(() => {
      const buttons = Array.from(
        document.querySelectorAll<HTMLElement>(
          'main [data-slot="button"], .container [data-slot="button"]'
        )
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      return {
        count: buttons.length,
        radii: [
          ...new Set(buttons.map((el) => getComputedStyle(el).borderRadius)),
        ],
      };
    });
    expect(buttonAudit.count, path).toBeGreaterThan(0);
    expect(buttonAudit.radii, path).toEqual(['8px']);

    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.fonts.ready);
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth
    );
    expect(scrollWidth, `${path} 320px scrollWidth`).toBeLessThanOrEqual(320);
  });
}

test('inspect ExportMenu uses shadcn button styling and PriceWatchButton popover stays inside 320px viewport (#2008)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  expect(
    (
      await page.goto(`/inspect?q=${encodeURIComponent('iPhone 16 Pro Max')}`)
    )?.status()
  ).toBe(200);
  const workspace = page.locator(
    '#main-content [data-lazy-section="deep-inspect-workspace"]'
  );
  await expect(workspace).toHaveAttribute('data-inspect-hydrated', 'true');
  await expect(workspace.locator('.rate-stars').first()).toBeVisible();

  const summary = workspace.locator(
    'details.rate-export-menu summary[data-slot="button"]'
  );
  await expect(summary).toBeVisible();
  const summaryRadius = await summary.evaluate(
    (el) => getComputedStyle(el).borderRadius
  );
  expect(summaryRadius).toBe('8px');

  // Open PriceWatchButton popover on 320px and verify buttons + viewport bounds fit.
  const watchTrigger = workspace
    .locator('[data-slot="button"][aria-controls$="-editor"]')
    .first();
  await expect(watchTrigger).toBeVisible();
  await watchTrigger.scrollIntoViewIfNeeded();
  await watchTrigger.click();
  const popover = workspace
    .locator('[id$="-editor"][data-slot="card"]')
    .first();
  await expect(popover).toBeVisible();
  const popoverMetrics = await popover.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const buttons = Array.from(
      el.querySelectorAll<HTMLElement>('[data-slot="button"]')
    );
    return {
      left: rect.left,
      right: rect.right,
      width: rect.width,
      radii: [...new Set(buttons.map((b) => getComputedStyle(b).borderRadius))],
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(popoverMetrics.left).toBeGreaterThanOrEqual(0);
  expect(popoverMetrics.right).toBeLessThanOrEqual(320);
  expect(popoverMetrics.width).toBeLessThanOrEqual(320);
  expect(popoverMetrics.radii).toEqual(['8px']);
  expect(popoverMetrics.scrollWidth).toBeLessThanOrEqual(320);
});
