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
  '/terms',
];

const TRUST_ROUTES = new Set([
  '/about-us',
  '/faq',
  '/contact-us',
  '/privacy-policy',
  '/terms',
]);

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
      if (TRUST_ROUTES.has(route)) {
        const expectedCanonical = `https://rate.vn${route}`;
        const expectedOgLocale =
          locale === 'en' ? 'en_US' : locale === 'cs' ? 'cs_CZ' : 'vi_VN';
        expect(hrefs).toEqual([]);
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
          'href',
          expectedCanonical
        );
        await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
          'content',
          title
        );
        await expect(
          page.locator('meta[property="og:description"]')
        ).toHaveAttribute('content', description);
        await expect(page.locator('meta[property="og:url"]')).toHaveAttribute(
          'content',
          expectedCanonical
        );
        await expect(
          page.locator('meta[property="og:locale"]')
        ).toHaveAttribute('content', expectedOgLocale);
        await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
          'content',
          'https://rate.vn/img/rate-og.png'
        );
        await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
          'content',
          'summary_large_image'
        );
        await expect(page.locator('meta[name="twitter:site"]')).toHaveAttribute(
          'content',
          '@rate_vn'
        );
        await expect(
          page.locator('meta[name="twitter:title"]')
        ).toHaveAttribute('content', title);
        await expect(
          page.locator('meta[name="twitter:description"]')
        ).toHaveAttribute('content', description);
        await expect(
          page.locator('meta[name="twitter:image"]')
        ).toHaveAttribute('content', 'https://rate.vn/img/rate-og.png');
        const robotsContent =
          (await page.locator('meta[name="robots"]').getAttribute('content')) ??
          '';
        expect(robotsContent).toMatch(/\bindex\b/i);
        expect(robotsContent).toMatch(/\bfollow\b/i);
        expect(robotsContent).not.toMatch(/noindex/i);
        expect(robotsContent).toMatch(/max-snippet:-1/i);
        expect(robotsContent).toMatch(/max-image-preview:large/i);
        expect(robotsContent).toMatch(/max-video-preview:-1/i);
      }
    });
  }
}
