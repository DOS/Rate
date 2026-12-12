import { expect, test, type Locator, type Page } from '@playwright/test';
import type {
  OwnerBusinessListing,
  OwnerBusinessReviewItem,
  OwnerBusinessSummary,
  OwnerLegacyClaim,
  PublicBusinessProfile,
} from '../src/lib/business-directory';

// DOS/Rate#3692: hermetic E2E coverage for the Trustpilot-style Business
// Directory (/businesses, /businesses/[slug]) and Multi-Role Business Owner
// Dashboard (/business) shipped in #3683 (PR #3686).

// A score before "/10", not a date like 31/10/2026 (AGENTS.md 0.8).
const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point|thang 10/i;

const BIZ_CELLPHONES_ID = '11111111-1111-4111-8111-111111113692';
const BIZ_VINFAST_ID = '22222222-2222-4222-8222-222222223692';
const BIZ_CREATED_ID = '33333333-3333-4333-8333-333333333692';
const LISTING_APPROVED_ID = '44444444-4444-4444-8444-444444443691';
const LISTING_DRAFT_ID = '44444444-4444-4444-8444-444444443692';
const LISTING_VINFAST_ID = '44444444-4444-4444-8444-444444443693';
const LISTING_NEW_ID = '44444444-4444-4444-8444-444444443694';
const CLAIM_LEGACY_ID = '55555555-5555-4555-8555-555555553691';
const REVIEW_OWNER_ID = '66666666-6666-4666-8666-666666663691';

const PUBLIC_BUSINESSES: readonly PublicBusinessProfile[] = [
  {
    id: BIZ_CELLPHONES_ID,
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    legal_name: 'Dieu Phuc Trading and Technical Services Co., Ltd.',
    primary_type: 'seller',
    business_roles: ['seller', 'distributor', 'service_provider'],
    country_code: 'VN',
    website_url: 'https://cellphones.com.vn',
    primary_domain: 'cellphones.com.vn',
    additional_domains: [],
    logo_url: null,
    description:
      'Authorized technology retailer and official warranty network across Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: 14,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: BIZ_VINFAST_ID,
    slug: 'vinfastauto-com',
    name: 'VinFast Auto',
    legal_name: 'VinFast Trading and Production JSC',
    primary_type: 'manufacturer',
    business_roles: ['manufacturer', 'brand'],
    country_code: 'VN',
    website_url: 'https://vinfastauto.com',
    primary_domain: 'vinfastauto.com',
    additional_domains: [],
    logo_url: null,
    description:
      'Electric vehicle manufacturer and connected mobility brand headquartered in Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-02T00:00:00.000Z',
    verified_at: '2026-12-02T00:00:00.000Z',
    approved_listing_count: 6,
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-02T00:00:00.000Z',
  },
];

function createOwnerBusinesses(): OwnerBusinessSummary[] {
  return [
    {
      id: BIZ_CELLPHONES_ID,
      slug: 'cellphones-com-vn',
      name: 'CellphoneS Vietnam',
      legal_name: 'Dieu Phuc Trading and Technical Services Co., Ltd.',
      primary_type: 'seller',
      business_roles: ['seller', 'distributor', 'service_provider'],
      country_code: 'VN',
      website_url: 'https://cellphones.com.vn',
      primary_domain: 'cellphones.com.vn',
      additional_domains: [],
      contact_email: 'support@cellphones.com.vn',
      contact_phone: '18002097',
      tax_id: '0316172372',
      logo_url: null,
      description: 'Authorized retail chain and warranty provider.',
      verification_status: 'verified',
      domain_verified_at: '2026-12-01T00:00:00.000Z',
      verified_at: '2026-12-01T00:00:00.000Z',
      member_role: 'owner',
      listing_counts: {
        total: 2,
        draft: 1,
        pending_review: 0,
        approved: 1,
        rejected: 0,
        archived: 0,
      },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: BIZ_VINFAST_ID,
      slug: 'vinfastauto-com',
      name: 'VinFast Auto',
      legal_name: 'VinFast Trading and Production JSC',
      primary_type: 'manufacturer',
      business_roles: ['manufacturer', 'brand'],
      country_code: 'VN',
      website_url: 'https://vinfastauto.com',
      primary_domain: 'vinfastauto.com',
      additional_domains: [],
      contact_email: 'care@vinfastauto.com',
      contact_phone: '1900232389',
      tax_id: '0108926276',
      logo_url: null,
      description: 'Electric vehicle manufacturer.',
      verification_status: 'pending',
      domain_verified_at: null,
      verified_at: null,
      member_role: 'admin',
      listing_counts: {
        total: 1,
        draft: 0,
        pending_review: 1,
        approved: 0,
        rejected: 0,
        archived: 0,
      },
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z',
    },
  ];
}

function createOwnerListings(): Record<string, OwnerBusinessListing[]> {
  return {
    [BIZ_CELLPHONES_ID]: [
      {
        id: LISTING_APPROVED_ID,
        business_id: BIZ_CELLPHONES_ID,
        item_id: '22222222-2222-4222-8222-222222222221',
        master_product_id: '22222222-2222-4222-8222-222222222221',
        merchant_id: null,
        claim_id: null,
        listing_kind: 'product',
        relationship_role: 'authorized_seller',
        title: 'iPhone 16 Pro Max 256GB Official VN/A',
        category_slug: 'smartphones',
        summary: 'Official Vietnamese warranty with nationwide trade-in.',
        website_url: 'https://cellphones.com.vn/iphone-16-pro-max',
        address: null,
        province: 'Ho Chi Minh City',
        price_vnd: 28990000,
        status: 'approved',
        item_slug: 'iphone-16-pro-max-256gb',
        item_name: 'iPhone 16 Pro Max 256GB',
        item_entity_type: 'product',
        item_category_slug: 'smartphones',
        item_thumbnail: null,
        average_rating: 4.5,
        user_rating_weighted: 4.5,
        authentic_review_count: 128,
        total_reviews: 128,
        min_price: 28990000,
        public_href: '/smartphones/iphone-16-pro-max-256gb',
        moderation_note: null,
        reviewed_at: '2026-12-03T08:00:00.000Z',
        created_at: '2026-12-02T08:00:00.000Z',
        updated_at: '2026-12-03T08:00:00.000Z',
      },
      {
        id: LISTING_DRAFT_ID,
        business_id: BIZ_CELLPHONES_ID,
        item_id: null,
        master_product_id: null,
        merchant_id: null,
        claim_id: null,
        listing_kind: 'service',
        relationship_role: 'service_provider',
        title: 'Express Screen Care Program',
        category_slug: 'repair-services',
        summary: 'Same-day genuine display replacement.',
        website_url: 'https://cellphones.com.vn/care',
        address: null,
        province: 'Hanoi',
        price_vnd: 1490000,
        status: 'draft',
        item_slug: null,
        item_name: null,
        item_entity_type: null,
        item_category_slug: null,
        item_thumbnail: null,
        average_rating: null,
        user_rating_weighted: null,
        authentic_review_count: 0,
        total_reviews: 0,
        min_price: null,
        public_href: null,
        moderation_note: null,
        reviewed_at: null,
        created_at: '2026-12-04T09:00:00.000Z',
        updated_at: '2026-12-04T09:00:00.000Z',
      },
    ],
    [BIZ_VINFAST_ID]: [
      {
        id: LISTING_VINFAST_ID,
        business_id: BIZ_VINFAST_ID,
        item_id: null,
        master_product_id: null,
        merchant_id: null,
        claim_id: null,
        listing_kind: 'product',
        relationship_role: 'manufacturer',
        title: 'VinFast VF 7 Plus',
        category_slug: 'electric-cars',
        summary: 'C-segment electric SUV manufactured in Hai Phong.',
        website_url: 'https://vinfastauto.com/vf7',
        address: null,
        province: 'Hai Phong',
        price_vnd: 999000000,
        status: 'pending_review',
        item_slug: null,
        item_name: null,
        item_entity_type: null,
        item_category_slug: null,
        item_thumbnail: null,
        average_rating: null,
        user_rating_weighted: null,
        authentic_review_count: 0,
        total_reviews: 0,
        min_price: null,
        public_href: null,
        moderation_note: null,
        reviewed_at: null,
        created_at: '2026-12-05T10:00:00.000Z',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ],
  };
}

const OWNER_LEGACY_CLAIMS: readonly OwnerLegacyClaim[] = [
  {
    id: CLAIM_LEGACY_ID,
    item_id: '77777777-7777-4777-8777-777777773691',
    merchant_id: null,
    business_id: null,
    business_email: 'ops@cellphones.com.vn',
    verification_method: 'dns_txt',
    status: 'verified',
    verified_at: '2026-11-28T09:00:00.000Z',
    created_at: '2026-11-27T09:00:00.000Z',
    item_slug: 'iphone-16-pro-max-256gb',
    item_name: 'CellphoneS Flagship District 1',
    item_category_slug: 'smartphones',
    public_href: '/smartphones/iphone-16-pro-max-256gb',
  },
];

function createOwnerReviews(): OwnerBusinessReviewItem[] {
  return [
    {
      id: REVIEW_OWNER_ID,
      business_id: BIZ_CELLPHONES_ID,
      listing_id: LISTING_APPROVED_ID,
      item_id: '22222222-2222-4222-8222-222222222221',
      item_name: 'iPhone 16 Pro Max 256GB',
      public_href: '/smartphones/iphone-16-pro-max-256gb',
      author_name: 'Minh Khang',
      rating_star: 4,
      comment: 'Fast pickup and sealed box, staff explained warranty clearly.',
      seller_reply: null,
      seller_reply_at: null,
      created_at: '2026-12-08T10:30:00.000Z',
    },
  ];
}

function attachErrorCollectors(
  page: Page,
  options?: { allowed404UrlPatterns?: readonly RegExp[] }
) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const unexpectedHttpErrors: string[] = [];
  let allowed404Count = 0;
  const allowed404Patterns = options?.allowed404UrlPatterns ?? [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    const url = res.url();
    if (
      status === 404 &&
      allowed404Patterns.some((pattern) => pattern.test(url))
    ) {
      allowed404Count += 1;
      return;
    }
    unexpectedHttpErrors.push(`${status} ${url}`);
  });

  function assertNoUnexpectedErrors() {
    expect(pageErrors).toEqual([]);
    expect(unexpectedHttpErrors).toEqual([]);
    let remainingAllowed404Logs = allowed404Count;
    const unexpectedConsoleErrors = consoleErrors.filter((msg) => {
      if (/status of 404\b/i.test(msg) && remainingAllowed404Logs > 0) {
        remainingAllowed404Logs -= 1;
        return false;
      }
      return true;
    });
    expect(unexpectedConsoleErrors).toEqual([]);
  }

  return {
    pageErrors,
    consoleErrors,
    unexpectedHttpErrors,
    assertNoUnexpectedErrors,
  };
}

async function setLocaleCookie(
  page: Page,
  baseURL: string | undefined,
  locale: 'en' | 'vi'
) {
  await page.context().addCookies([
    {
      name: 'NEXT_LOCALE',
      value: locale,
      url: baseURL ?? 'http://localhost:3100',
    },
  ]);
}

async function assertFiveStarOnlyRatings(page: Page, label: string) {
  const text = await page.locator('body').innerText();
  expect(text, `${label}: body contains 10-point score text`).not.toMatch(
    TEN_POINT_TEXT
  );
  expect(text, `${label}: body contains MISSING_MESSAGE`).not.toContain(
    'MISSING_MESSAGE'
  );

  const ariaLabels = await page
    .locator('[aria-label]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
  for (const aria of ariaLabels) {
    expect(aria, `${label}: aria-label contains 10-point text`).not.toMatch(
      TEN_POINT_TEXT
    );
  }

  const printedRatings = await page
    .locator('.rate-stars-value')
    .evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''));
  for (const raw of printedRatings) {
    const parsed = Number(raw.replace(',', '.'));
    expect(parsed, `${label}: star rating value ${raw}`).toBeGreaterThan(0);
    expect(parsed, `${label}: star rating value ${raw}`).toBeLessThanOrEqual(5);
  }
}

async function assertOpaqueAccessibleDialog(dialog: Locator) {
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('open', '');
  await expect(dialog).not.toHaveAttribute('role', 'dialog');
  await expect(dialog).not.toHaveAttribute('aria-modal', 'true');

  const labelInfo = await dialog.evaluate((el) => {
    const labelledBy = el.getAttribute('aria-labelledby');
    const titleEl = labelledBy ? document.getElementById(labelledBy) : null;
    return {
      labelledBy,
      titleText: titleEl?.textContent?.trim() ?? '',
    };
  });
  expect(labelInfo.labelledBy).toBeTruthy();
  expect(labelInfo.titleText.length).toBeGreaterThan(0);

  await expect
    .poll(async () => {
      return dialog.evaluate((el) => {
        const style = getComputedStyle(el);
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (!ctx) return { opacity: 0, alpha: 0 };
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        return {
          opacity: Number.parseFloat(style.opacity),
          alpha: pixel[3] ?? 0,
        };
      });
    })
    .toEqual({ opacity: 1, alpha: 255 });
}

test.describe('Business Directory (/businesses & /businesses/[slug])', () => {
  test('renders /businesses cleanly in en and vi with zero console/page errors and 5-star compliance', async ({
    page,
    baseURL,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    for (const locale of ['en', 'vi'] as const) {
      await setLocaleCookie(page, baseURL, locale);
      const res = await page.goto('/businesses');
      expect(res?.status(), `/businesses (${locale})`).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.getByTestId('business-directory-view')).toBeVisible();
      await expect(
        page.getByTestId('business-directory-search-form')
      ).toBeVisible();
      await expect(
        page.getByTestId('business-directory-role-filters')
      ).toBeVisible();
      await expect(page.getByTestId('business-owner-cta-card')).toBeVisible();

      const ownerCtaLink = page
        .getByTestId('business-owner-cta-card')
        .locator('a[href*="/business"]');
      await expect(ownerCtaLink).toHaveCount(1);

      await assertFiveStarOnlyRatings(page, `/businesses (${locale})`);
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('supports domain search, clear search, role filter pills, and card navigation to /businesses/[slug]', async ({
    page,
    baseURL,
  }) => {
    // Next.js prefetches <Link href="/businesses/<slug>"> cards on viewport entry;
    // because the throwaway DB does not yet include rate.businesses, only 404s on
    // our mocked business profile slugs are expected here.
    const errors = attachErrorCollectors(page, {
      allowed404UrlPatterns: [
        /\/businesses\/(?:cellphones-com-vn|vinfastauto-com)\b/,
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    const requests: Array<{ q: string | null; role: string | null }> = [];
    await page.route('**/api/v1/rate/businesses?*', async (route) => {
      const url = new URL(route.request().url());
      const q = url.searchParams.get('q');
      const role = url.searchParams.get('role');
      requests.push({ q, role });

      let filtered = [...PUBLIC_BUSINESSES];
      if (role) {
        filtered = filtered.filter((biz) =>
          biz.business_roles.includes(
            role as PublicBusinessProfile['primary_type']
          )
        );
      }
      if (q) {
        const needle = q.trim().toLowerCase();
        filtered = filtered.filter(
          (biz) =>
            biz.name.toLowerCase().includes(needle) ||
            (biz.primary_domain ?? '').toLowerCase().includes(needle) ||
            biz.slug.toLowerCase().includes(needle)
        );
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            businesses: filtered,
            total: filtered.length,
            limit: 36,
            offset: 0,
          },
        }),
      });
    });

    expect((await page.goto('/businesses'))?.status()).toBe(200);

    // Trigger mocked directory load via All role pill.
    await page.getByTestId('business-role-filter-all').click();
    await expect(page.getByTestId('business-directory-grid')).toBeVisible();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toBeVisible();
    await expect(
      page.getByTestId('business-card-vinfastauto-com')
    ).toBeVisible();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toContainText('cellphones.com.vn');
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toContainText('14 related listings');

    // Filter by Manufacturers & Brands role pill.
    const mfgPill = page.getByTestId('business-role-filter-manufacturer_brand');
    await mfgPill.click();
    await expect(mfgPill).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.getByTestId('business-card-vinfastauto-com')
    ).toBeVisible();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toHaveCount(0);
    expect(requests.at(-1)).toEqual({ q: null, role: 'manufacturer' });

    // Reset filter to All, then search by website domain.
    await page.getByTestId('business-role-filter-all').click();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toBeVisible();

    const searchInput = page.getByTestId('business-directory-search-input');
    await searchInput.fill('cellphones.com.vn');
    await page.getByTestId('business-directory-search-submit').click();

    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toBeVisible();
    await expect(page.getByTestId('business-card-vinfastauto-com')).toHaveCount(
      0
    );
    expect(requests.at(-1)).toEqual({ q: 'cellphones.com.vn', role: null });

    // Clear search button resets query and reloads full list.
    await page.getByRole('button', { name: 'Clear search query' }).click();
    await expect(searchInput).toHaveValue('');
    await expect(
      page.getByTestId('business-card-vinfastauto-com')
    ).toBeVisible();

    // Non-matching search displays clean empty state.
    await searchInput.fill('no-such-domain-3692.vn');
    await page.getByTestId('business-directory-search-submit').click();
    await expect(page.getByTestId('business-directory-empty')).toBeVisible();

    await assertFiveStarOnlyRatings(page, '/businesses filtered');
    errors.assertNoUnexpectedErrors();

    // Restore list and verify card profile link navigates cleanly to /businesses/[slug].
    await page.getByRole('button', { name: 'Clear search query' }).click();
    const profileLink = page
      .getByTestId('business-card-cellphones-com-vn')
      .locator('a[href*="/businesses/cellphones-com-vn"]')
      .first();
    await expect(profileLink).toBeVisible();
    await profileLink.click();
    await page.waitForURL(/\/businesses\/cellphones-com-vn$/);

    // Wait for page settle and verify zero uncaught errors and 5-star compliance.
    await page.waitForLoadState('networkidle');
    await assertFiveStarOnlyRatings(page, '/businesses/cellphones-com-vn');
    errors.assertNoUnexpectedErrors();
  });

  test('/businesses/[slug] fails open cleanly with noindex 404 when slug is absent', async ({
    page,
    request,
    baseURL,
  }) => {
    const slug = 'nonexistent-e2e-business-3692';
    const errors = attachErrorCollectors(page, {
      allowed404UrlPatterns: [new RegExp(`/businesses/${slug}\\b`)],
    });
    await setLocaleCookie(page, baseURL, 'en');

    const apiRes = await request.get(`/api/v1/rate/businesses/${slug}`);
    expect(apiRes.status()).toBe(404);
    const apiJson = (await apiRes.json()) as { ok?: boolean; code?: string };
    expect(apiJson.ok).toBe(false);
    expect(apiJson.code).toBe('BUSINESS_NOT_FOUND');

    const pageRes = await page.goto(`/businesses/${slug}`);
    expect(pageRes?.status()).toBe(404);
    const robotsMetaContents = await page
      .locator('meta[name="robots"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('content') ?? ''));
    expect(robotsMetaContents.length).toBeGreaterThan(0);
    for (const content of robotsMetaContents) {
      expect(content).toMatch(/noindex/i);
    }
    await assertFiveStarOnlyRatings(page, `/businesses/${slug}`);
    errors.assertNoUnexpectedErrors();
  });
});

test.describe('Business Owner Dashboard (/business)', () => {
  test('renders unauthenticated state cleanly with login, register, and directory CTAs', async ({
    page,
    baseURL,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    await page.route('**/api/v1/rate/business', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            error: 'Authentication required',
            code: 'UNAUTHORIZED',
          }),
        });
        return;
      }
      await route.continue();
    });

    const res = await page.goto('/business');
    expect(res?.status()).toBe(200);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      'content',
      /noindex/i
    );

    const unauth = page.getByTestId('business-unauthenticated-state');
    await expect(unauth).toBeVisible();
    await expect(unauth.locator('a[href*="/login"]')).toBeVisible();
    await expect(unauth.locator('a[href*="/register"]')).toBeVisible();
    await expect(unauth.locator('a[href*="/businesses"]')).toBeVisible();

    await assertFiveStarOnlyRatings(page, '/business unauthenticated');
    expect(pageErrors).toEqual([]);
    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !/status of 401\b/i.test(msg)
    );
    expect(unexpectedConsoleErrors).toEqual([]);
  });

  test('renders empty authenticated workspace and creates a business profile via opaque dialog', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowed404UrlPatterns: [/\/businesses\/acme-tech-vn\b/],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    let businesses: OwnerBusinessSummary[] = [];
    let createdPayload: Record<string, unknown> | null = null;

    await page.route('**/api/v1/rate/business', async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              businesses,
              legacy_claims: [],
              reviews: [],
            },
          }),
        });
        return;
      }
      if (method === 'POST') {
        createdPayload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        const created: OwnerBusinessSummary = {
          id: BIZ_CREATED_ID,
          slug: 'acme-tech-vn',
          name: String(createdPayload.name ?? 'Acme Tech Vietnam'),
          legal_name:
            typeof createdPayload.legal_name === 'string'
              ? createdPayload.legal_name
              : null,
          primary_type: 'manufacturer',
          business_roles: ['manufacturer', 'seller'],
          country_code: 'VN',
          website_url: 'https://www.acme-tech.vn/about',
          primary_domain: 'acme-tech.vn',
          additional_domains: [],
          contact_email: null,
          contact_phone: null,
          tax_id: null,
          logo_url: null,
          description: null,
          verification_status: 'pending',
          domain_verified_at: null,
          verified_at: null,
          member_role: 'owner',
          listing_counts: {
            total: 0,
            draft: 0,
            pending_review: 0,
            approved: 0,
            rejected: 0,
            archived: 0,
          },
          created_at: '2026-12-12T00:00:00.000Z',
          updated_at: '2026-12-12T00:00:00.000Z',
        };
        businesses = [created];
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { business: created },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/v1/rate/business/listings*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { listings: [] } }),
      });
    });

    expect((await page.goto('/business'))?.status()).toBe(200);
    await expect(page.getByTestId('business-empty-workspace')).toBeVisible();

    await page.getByTestId('business-create-btn').click();
    const dialog = page.getByTestId('business-profile-dialog');
    await assertOpaqueAccessibleDialog(dialog);

    // Invalid localhost domain disables submit and warns user.
    const websiteInput = page.getByTestId('business-website-input');
    await websiteInput.fill('http://localhost:3000');
    await expect(page.getByTestId('business-domain-preview')).toContainText(
      'valid public domain'
    );
    await expect(
      dialog.getByRole('button', { name: 'Save Business Profile' })
    ).toBeDisabled();

    // Valid public URL normalizes domain preview and enables submit.
    await websiteInput.fill('https://www.acme-tech.vn/about');
    await expect(page.getByTestId('business-domain-preview')).toContainText(
      'Normalized domain: acme-tech.vn'
    );
    await dialog
      .getByLabel(/Business \/ Brand Name/i)
      .fill('Acme Tech Vietnam');
    await dialog
      .getByRole('button', { name: 'Manufacturer', exact: true })
      .click();
    await dialog
      .getByRole('checkbox', { name: 'Retail Seller', exact: true })
      .check();
    await dialog.getByRole('button', { name: 'Save Business Profile' }).click();

    await expect(dialog).not.toBeVisible();
    await expect(page.getByTestId('business-status-notice')).toContainText(
      'Pending Review'
    );
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'Acme Tech Vietnam'
    );
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'acme-tech.vn'
    );
    expect(createdPayload).toMatchObject({
      name: 'Acme Tech Vietnam',
      primary_type: 'manufacturer',
      website_url: 'https://www.acme-tech.vn/about',
    });

    await assertFiveStarOnlyRatings(page, '/business create flow');
    errors.assertNoUnexpectedErrors();
  });

  test('supports business switcher, listing filters, create/link dialogs, claims, and 5-star review replies', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowed404UrlPatterns: [
        /\/businesses\/(?:cellphones-com-vn|vinfastauto-com)\b/,
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    const ownerBusinesses = createOwnerBusinesses();
    const listingsByBiz = createOwnerListings();
    const ownerReviews = createOwnerReviews();
    const listingPosts: Array<Record<string, unknown>> = [];
    const replyPosts: Array<Record<string, unknown>> = [];

    await page.route('**/api/v1/rate/business', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              businesses: ownerBusinesses,
              legacy_claims: OWNER_LEGACY_CLAIMS,
              reviews: ownerReviews,
            },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/v1/rate/business/listings*', async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        const url = new URL(route.request().url());
        const bizId = url.searchParams.get('business_id') ?? BIZ_CELLPHONES_ID;
        const status = url.searchParams.get('status');
        let rows = listingsByBiz[bizId] ?? [];
        if (status) {
          rows = rows.filter((item) => item.status === status);
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { listings: rows } }),
        });
        return;
      }

      if (method === 'POST') {
        const payload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        listingPosts.push(payload);
        const bizId = String(payload.business_id ?? BIZ_CELLPHONES_ID);
        const created: OwnerBusinessListing = {
          id: `${LISTING_NEW_ID}-${listingPosts.length}`,
          business_id: bizId,
          item_id: typeof payload.item_id === 'string' ? payload.item_id : null,
          master_product_id: null,
          merchant_id: null,
          claim_id: null,
          listing_kind:
            (payload.listing_kind as OwnerBusinessListing['listing_kind']) ??
            'service',
          relationship_role:
            (payload.relationship_role as OwnerBusinessListing['relationship_role']) ??
            'service_provider',
          title: String(payload.title ?? payload.item_slug ?? 'New Listing'),
          category_slug:
            typeof payload.category_slug === 'string'
              ? payload.category_slug
              : null,
          summary: typeof payload.summary === 'string' ? payload.summary : null,
          website_url: null,
          address: null,
          province: null,
          price_vnd: null,
          status: payload.submit_for_review ? 'pending_review' : 'draft',
          item_slug:
            typeof payload.item_slug === 'string' ? payload.item_slug : null,
          item_name: null,
          item_entity_type: null,
          item_category_slug: null,
          item_thumbnail: null,
          average_rating: null,
          user_rating_weighted: null,
          authentic_review_count: 0,
          total_reviews: 0,
          min_price: null,
          public_href: null,
          moderation_note: null,
          reviewed_at: null,
          created_at: '2026-12-12T01:00:00.000Z',
          updated_at: '2026-12-12T01:00:00.000Z',
        };
        listingsByBiz[bizId] = [created, ...(listingsByBiz[bizId] ?? [])];
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { listing: created } }),
        });
        return;
      }

      await route.continue();
    });

    await page.route(
      `**/api/v1/rate/business/reviews/${REVIEW_OWNER_ID}/reply`,
      async (route) => {
        const payload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        replyPosts.push(payload);
        const currentReview = ownerReviews[0];
        if (currentReview) {
          ownerReviews[0] = {
            ...currentReview,
            seller_reply: String(payload.seller_reply ?? ''),
            seller_reply_at: '2026-12-12T02:00:00.000Z',
          };
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { review: ownerReviews[0] },
          }),
        });
      }
    );

    expect((await page.goto('/business'))?.status()).toBe(200);

    // Multi-business switcher & initial summary card.
    const switcher = page.getByTestId('business-switcher');
    await expect(switcher).toBeVisible();
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'CellphoneS Vietnam'
    );
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_APPROVED_ID}`)
    ).toBeVisible();

    // Approved listing rating must render on the 5-star scale only.
    const listingRow = page.getByTestId(
      `business-listing-row-${LISTING_APPROVED_ID}`
    );
    await expect(listingRow.locator('.rate-stars-value')).toHaveText('4.5');

    // Switch to second business and back.
    await switcher.getByRole('button', { name: 'vinfastauto.com' }).click();
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'VinFast Auto'
    );
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_VINFAST_ID}`)
    ).toBeVisible();
    await switcher.getByRole('button', { name: 'cellphones.com.vn' }).click();
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'CellphoneS Vietnam'
    );

    // Filter listings by Draft status and back to All.
    const statusFilters = page.getByTestId('business-listing-status-filters');
    await statusFilters.getByRole('button', { name: 'Draft' }).click();
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_DRAFT_ID}`)
    ).toBeVisible();
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_APPROVED_ID}`)
    ).toHaveCount(0);
    await statusFilters.getByRole('button', { name: 'All' }).click();
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_APPROVED_ID}`)
    ).toBeVisible();

    // Create New Listing modal flow.
    await page.getByTestId('business-create-listing-btn').click();
    const listingDialog = page.getByTestId('business-listing-dialog');
    await assertOpaqueAccessibleDialog(listingDialog);
    await listingDialog
      .getByLabel(/Listing Title/i)
      .fill('Official 24h Warranty Service');
    await listingDialog.getByRole('button', { name: 'Save Draft' }).click();
    await expect(listingDialog).not.toBeVisible();
    await expect(page.getByTestId('business-status-notice')).toContainText(
      'Business listing created.'
    );
    expect(listingPosts[0]).toMatchObject({
      business_id: BIZ_CELLPHONES_ID,
      title: 'Official 24h Warranty Service',
      submit_for_review: false,
    });

    // Link Existing Catalog Item modal flow.
    await page.getByTestId('business-link-item-btn').click();
    const linkDialog = page.getByTestId('business-link-item-dialog');
    await assertOpaqueAccessibleDialog(linkDialog);
    await linkDialog
      .getByLabel(/Item Slug or UUID/i)
      .fill('samsung-galaxy-s25-ultra-256gb');
    await linkDialog.getByRole('button', { name: 'Link Item' }).click();
    await expect(linkDialog).not.toBeVisible();
    expect(listingPosts[1]).toMatchObject({
      business_id: BIZ_CELLPHONES_ID,
      item_slug: 'samsung-galaxy-s25-ultra-256gb',
      submit_for_review: true,
    });

    // Legacy Claims tab renders verified claim with link button.
    await page.getByTestId('business-tab-claims').click();
    await expect(
      page.getByTestId(`legacy-claim-${CLAIM_LEGACY_ID}`)
    ).toContainText('CellphoneS Flagship District 1');

    // Customer Review Replies tab renders 5-star rating and submits official reply.
    await page.getByTestId('business-tab-reviews').click();
    const reviewRow = page.getByTestId(
      `business-review-row-${REVIEW_OWNER_ID}`
    );
    await expect(reviewRow).toBeVisible();
    await expect(reviewRow.locator('.rate-stars-value')).toHaveText('4.0');

    await reviewRow
      .getByLabel('Official business reply')
      .fill('Thank you for choosing CellphoneS Vietnam!');
    await reviewRow.getByRole('button', { name: 'Post Reply' }).click();
    await expect(page.getByTestId('business-status-notice')).toContainText(
      'Official business reply saved.'
    );
    await expect(reviewRow).toContainText(
      'Thank you for choosing CellphoneS Vietnam!'
    );
    expect(replyPosts[0]).toEqual({
      business_id: BIZ_CELLPHONES_ID,
      seller_reply: 'Thank you for choosing CellphoneS Vietnam!',
    });

    await assertFiveStarOnlyRatings(page, '/business authenticated workspace');
    errors.assertNoUnexpectedErrors();
  });
});
