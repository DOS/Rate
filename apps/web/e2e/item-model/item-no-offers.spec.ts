import { expect, test } from '@playwright/test';

// DOS/Rate#3475: a published product with no listing is still a page. Rate is a review and
// directory site, not a shop, so "0 offers" never means "not found": the page renders with
// its empty offers section, and its structured data names no offer and no rating.
// RATE_ITEM_MODEL=nullable_variant (seed.sql in this folder): one published size, no listing.
const ITEM = '/smartphones/e2e-item-no-offers';

test('a published Item with no offer renders and is its own canonical', async ({
  request,
}) => {
  const res = await request.get(ITEM);
  expect(res.status()).toBe(200);
  const html = await res.text();
  expect(html).toMatch(
    /<link rel="canonical" href="https:\/\/rate\.vn\/smartphones\/e2e-item-no-offers"/
  );
});

test('its variant URL 308s to the Item URL and does not 404', async ({
  request,
}) => {
  const res = await request.get('/smartphones/e2e-item-no-offers-128gb', {
    maxRedirects: 0,
  });
  expect(res.status()).toBe(308);
  expect(res.headers().location).toMatch(
    /\/smartphones\/e2e-item-no-offers\?v=128gb$/
  );
});

test('its structured data has no offers and no aggregateRating', async ({
  page,
}) => {
  expect((await page.goto(ITEM))?.status()).toBe(200);
  const blocks = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents();
  expect(blocks.length).toBeGreaterThan(0);
  const json = blocks.join('\n');
  expect(json).toContain('"@type":"Product');
  expect(json).not.toContain('"offers"');
  expect(json).not.toContain('"aggregateRating"');
});
