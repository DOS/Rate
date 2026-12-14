import { expect, test } from '@playwright/test';

// A merchant profile links only published products: a draft master has no
// product page, so a link to it answered 404 on rate.vn (DOS/Rate#769).
const PROFILE = '/merchants/ffffffff-ffff-4fff-8fff-ffffffff0769';
const FLAGSHIP_PROFILE = '/merchants/11111111-1111-4111-8111-111111111111';

test('a merchant profile links only products that have a page', async ({
  page,
  request,
}) => {
  const res = await page.goto(PROFILE);
  expect(res?.status()).toBe(200);

  // The published model is linked; the draft listing still shows, unclustered.
  await expect(
    page.locator('a[href="/earbuds/e2e-bud-001"]').first()
  ).toBeVisible();
  await expect(
    page.getByRole('table').getByText('E2E Draft Phone chính hãng')
  ).toBeVisible();
  await expect(
    page
      .getByText(/Chưa ghép với dòng máy nào|Not matched to a model yet/)
      .first()
  ).toBeVisible();
  await expect(page.locator('a[href*="e2e-draft-phone"]')).toHaveCount(0);
  await expect(page.getByText('E2E Draft Phone', { exact: true })).toHaveCount(
    0
  );

  // Every product link on the profile answers 200.
  const hrefs = await page.locator('a[href]').evaluateAll((links) =>
    links
      .map((a) => a.getAttribute('href') || '')
      .filter((h) =>
        /^\/(smartphones|laptops|tablets|earbuds|smartwatches)\/[^/?#]+/.test(h)
      )
      .map((h) => h.split('#')[0]!)
  );
  expect(hrefs.length).toBeGreaterThan(0);
  for (const href of new Set(hrefs)) {
    const linked = await request.get(href);
    expect(linked.status(), href).toBe(200);
  }
});

test('internal merchant profile links perform client-side SPA navigation while external links stay rel-hardened', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const res = await page.goto(FLAGSHIP_PROFILE);
  expect(res?.status()).toBe(200);
  await page.waitForLoadState('networkidle');

  // Inspect every link in <main>: internal links stay canonical without locale prefix,
  // and every external link (not starting with "/" or "#") stays target="_blank" with noopener noreferrer.
  const mainLinks = await page.locator('main a[href]').evaluateAll((links) =>
    links.map((a) => ({
      href: a.getAttribute('href') || '',
      target: a.getAttribute('target') || '',
      rel: a.getAttribute('rel') || '',
    }))
  );
  const internalLinks = mainLinks.filter((l) => l.href.startsWith('/'));
  const externalLinks = mainLinks.filter(
    (l) => !l.href.startsWith('/') && !l.href.startsWith('#')
  );
  expect(internalLinks.length).toBeGreaterThan(0);
  for (const link of internalLinks) {
    expect(link.href.startsWith('//')).toBe(false);
    expect(link.href).not.toMatch(/^\/(?:vi|en|cs)(?:\/|$)/);
  }
  expect(externalLinks.length).toBeGreaterThan(0);
  for (const link of externalLinks) {
    expect(link.href).toMatch(/^https?:\/\//);
    expect(link.target).toBe('_blank');
    const relTokens = link.rel.split(/\s+/).filter(Boolean);
    expect(relTokens).toContain('noopener');
    expect(relTokens).toContain('noreferrer');
  }

  // Plant a window sentinel before clicking an IntentLink to verify SPA transition (no document reload).
  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>).__rateSpaNavSentinel =
      'preserved';
  });

  const bizLink = page.getByTestId('merchant-verified-business-link');
  await expect(bizLink).toBeVisible();
  await bizLink.click();
  await expect(page).toHaveURL(/\/businesses\/e2e-verified-retail-vn$/);

  const afterBizNav = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__rateSpaNavSentinel
  );
  expect(afterBizNav).toBe('preserved');

  // Navigate back to the merchant profile and verify a second internal route (/deals) also soft-navigates.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${FLAGSHIP_PROFILE}$`));

  const dealsLink = page
    .getByTestId('merchant-profile-deal-radar')
    .locator('a[href="/deals"]');
  await expect(dealsLink).toBeVisible();
  await dealsLink.click();
  await expect(page).toHaveURL(/\/deals$/);

  const afterDealsNav = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__rateSpaNavSentinel
  );
  expect(afterDealsNav).toBe('preserved');
});
