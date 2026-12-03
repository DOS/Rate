import { expect, test } from '@playwright/test';

// Titles fit a search result (at most 65 characters) and no page declares
// hreflang alternates that all share one URL: every locale is served from the
// same address, chosen by cookie (DOS/Rate#765).
const ROUTES = [
  '/',
  '/smartphones/iphone-16-pro-max-256gb',
  '/merchants/11111111-1111-4111-8111-111111111112',
  '/compare',
  // Titles built from two product names (DOS/Rate#777).
  '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
  '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb',
  // Long store and product names (DOS/Rate#782).
  '/merchants/ffffffff-ffff-4fff-8fff-ffffffff0782',
  '/smartphones/e2e-long-name-phone',
  '/merchants/ffffffff-ffff-4fff-8fff-ffffffff0783',
  '/smartphones/e2e-medium-name-phone',
  '/deals',
  // Category descriptions (DOS/Rate#793).
  '/smartphones',
  '/laptops',
  '/tablets',
  '/earbuds',
  '/smartwatches',
  '/about-us',
  '/faq',
  '/contact-us',
  '/privacy-policy',
];

for (const locale of ['vi', 'en', 'cs']) {
  for (const route of ROUTES) {
    test(`${route} title and alternates in ${locale}`, async ({
      page,
      baseURL,
    }) => {
      await page
        .context()
        .addCookies([
          { name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' },
        ]);
      expect((await page.goto(route))?.status()).toBe(200);
      const title = await page.title();
      expect(title.length, title).toBeLessThanOrEqual(65);
      // Descriptions fit a search result too (DOS/Rate#793).
      const description =
        (await page
          .locator('meta[name="description"]')
          .getAttribute('content')) ?? '';
      expect(description.length, description).toBeGreaterThan(0);
      expect(description.length, description).toBeLessThanOrEqual(160);
      // Long names lead their titles (DOS/Rate#782).
      if (route.endsWith('ffffffff0782')) {
        expect(title.startsWith('Cửa Hàng Ủy Quyền Chính Hãng'), title).toBe(
          true
        );
      }
      if (route.endsWith('e2e-long-name-phone')) {
        expect(title.startsWith('E2E Galaxy Z Fold7'), title).toBe(true);
      }
      // A medium name keeps the score or the price (the short forms).
      if (route.endsWith('ffffffff0783')) {
        expect(title.startsWith('Cửa Hàng Điện Thoại Chính Hãng'), title).toBe(
          true
        );
        expect(title).toContain('/100');
      }
      if (route.endsWith('e2e-medium-name-phone')) {
        expect(title.startsWith('E2E Galaxy Z Flip7'), title).toBe(true);
        // Czech groups with a no-break space (#1369); en with commas (#2441).
        expect(title).toMatch(
          locale === 'cs'
            ? /29\s990\s000/
            : locale === 'en'
              ? /29,990,000/
              : /29\.990\.000/
        );
      }
      // Compare titles keep both product names (DOS/Rate#777).
      if (route.startsWith('/compare/') || route.includes('slugs=')) {
        expect(title).toContain('iPhone 16 Pro Max 256GB');
        expect(title).toContain('Galaxy S25 Ultra 256GB');
      }
      const hrefs = await page
        .locator('link[rel="alternate"][hreflang]')
        .evaluateAll((links) => links.map((l) => l.getAttribute('href')));
      expect(new Set(hrefs).size, hrefs.join(' ')).toBe(hrefs.length);
    });
  }
}
