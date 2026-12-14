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

const SEEDED_VERIFIED_SLUG = 'e2e-verified-retail-vn';
const SEEDED_PENDING_SLUG = 'e2e-pending-business-vn';
const SEEDED_APPROVED_LISTING_ID = '44444444-4444-4444-8444-444444443701';
const SEEDED_DRAFT_LISTING_ID = '44444444-4444-4444-8444-444444443702';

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

interface AllowedStatusRule {
  readonly status: number;
  readonly urlPattern: RegExp;
}

function attachErrorCollectors(
  page: Page,
  options?: { allowedStatusRules?: readonly AllowedStatusRule[] }
) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const unexpectedHttpErrors: string[] = [];
  const allowedStatusCounts = new Map<number, number>();
  const allowedRules = options?.allowedStatusRules ?? [];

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
      allowedRules.some(
        (rule) => rule.status === status && rule.urlPattern.test(url)
      )
    ) {
      allowedStatusCounts.set(
        status,
        (allowedStatusCounts.get(status) ?? 0) + 1
      );
      return;
    }
    unexpectedHttpErrors.push(`${status} ${url}`);
  });

  function assertNoUnexpectedErrors() {
    expect(pageErrors).toEqual([]);
    expect(unexpectedHttpErrors).toEqual([]);
    const remaining = new Map(allowedStatusCounts);
    const unexpectedConsoleErrors = consoleErrors.filter((msg) => {
      const match = /status of (\d{3})\b/i.exec(msg);
      if (match) {
        const code = Number(match[1]);
        const budget = remaining.get(code) ?? 0;
        if (budget > 0) {
          remaining.set(code, budget - 1);
          return false;
        }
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
  expect(await dialog.evaluate((el) => el.matches('dialog:modal'))).toBe(true);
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
    const errors = attachErrorCollectors(page);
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

    errors.assertNoUnexpectedErrors();
  });

  test('supports domain search, clear search, role filter pills, and card navigation to /businesses/[slug]', async ({
    page,
    baseURL,
  }) => {
    // Next.js prefetches <Link href="/businesses/<slug>"> cards on viewport entry;
    // cellphones-com-vn and vinfastauto-com are mocked-only slugs absent from
    // the throwaway DB, so 404s on those two profile routes are expected here.
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 404,
          urlPattern: /\/businesses\/(?:cellphones-com-vn|vinfastauto-com)\b/,
        },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    const requests: Array<{ q: string | null; role: string | null }> = [];
    await page.route('**/api/v1/rate/businesses*', async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.endsWith('/api/v1/rate/businesses')) {
        await route.continue();
        return;
      }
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

    // Trigger mocked directory load via All role pill (retry in case SSR button
    // is clicked before React hydration completes; wait on a mocked-only card
    // since SSR already renders the seeded business grid).
    await expect(async () => {
      await page.getByTestId('business-role-filter-all').click();
      await expect(
        page.getByTestId('business-card-cellphones-com-vn')
      ).toBeVisible({
        timeout: 1_500,
      });
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId('business-directory-grid')).toBeVisible();
    await expect(
      page.getByTestId('business-card-vinfastauto-com')
    ).toBeVisible();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toContainText('cellphones.com.vn');
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toContainText('14 related listings');

    // Filter by single-role Service Providers pill and assert exact API param.
    const servicePill = page.getByTestId(
      'business-role-filter-service_provider'
    );
    await servicePill.click();
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toBeVisible();
    await expect(page.getByTestId('business-card-vinfastauto-com')).toHaveCount(
      0
    );
    expect(requests.at(-1)).toEqual({ q: null, role: 'service_provider' });

    // Filter by Manufacturers & Brands role pill and assert visible result set.
    const mfgPill = page.getByTestId('business-role-filter-manufacturer_brand');
    await mfgPill.click();
    await expect(mfgPill).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.getByTestId('business-card-vinfastauto-com')
    ).toBeVisible();
    await expect(
      page.getByTestId('business-card-cellphones-com-vn')
    ).toHaveCount(0);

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
    // Note: cellphones-com-vn is a mocked-only slug not seeded in rate.businesses,
    // so navigating to it verifies fail-open Next.js notFound() behavior; real SSR
    // rendering of a seeded verified business is covered in the dedicated test below.
    await page.getByRole('button', { name: 'Clear search query' }).click();
    const profileLink = page
      .getByTestId('business-card-cellphones-com-vn')
      .locator('a[href*="/businesses/cellphones-com-vn"]')
      .first();
    await expect(profileLink).toBeVisible();
    await profileLink.click();
    await page.waitForURL(/\/businesses\/cellphones-com-vn$/);

    await expect(page.locator('main')).toBeVisible();
    await assertFiveStarOnlyRatings(page, '/businesses/cellphones-com-vn');
    errors.assertNoUnexpectedErrors();
  });

  test('hydrates /businesses?q= and ?role= from SSR, syncs URL state cleanly, and survives reload and back/forward (DOS/Rate#3816)', async ({
    page,
    request,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    // 1. Verify raw SSR HTML filtering before any client JS executes.
    const ssrQueryMatchRes = await request.get('/businesses?q=e2e-retail', {
      headers: { Cookie: 'NEXT_LOCALE=en' },
    });
    expect(ssrQueryMatchRes.status()).toBe(200);
    const ssrQueryMatchHtml = await ssrQueryMatchRes.text();
    expect(ssrQueryMatchHtml).toContain(`business-card-${SEEDED_VERIFIED_SLUG}`);
    expect(ssrQueryMatchHtml).toContain('value="e2e-retail"');

    const ssrQueryMissRes = await request.get(
      '/businesses?q=no-such-domain-3816',
      {
        headers: { Cookie: 'NEXT_LOCALE=en' },
      }
    );
    expect(ssrQueryMissRes.status()).toBe(200);
    const ssrQueryMissHtml = await ssrQueryMissRes.text();
    expect(ssrQueryMissHtml).toContain('business-directory-empty');
    expect(ssrQueryMissHtml).not.toContain(
      `business-card-${SEEDED_VERIFIED_SLUG}`
    );

    const ssrRoleMatchRes = await request.get(
      '/businesses?role=seller_distributor',
      {
        headers: { Cookie: 'NEXT_LOCALE=en' },
      }
    );
    expect(ssrRoleMatchRes.status()).toBe(200);
    expect(await ssrRoleMatchRes.text()).toContain(
      `business-card-${SEEDED_VERIFIED_SLUG}`
    );

    const ssrRoleMissRes = await request.get(
      '/businesses?role=manufacturer_brand',
      {
        headers: { Cookie: 'NEXT_LOCALE=en' },
      }
    );
    expect(ssrRoleMissRes.status()).toBe(200);
    const ssrRoleMissHtml = await ssrRoleMissRes.text();
    expect(ssrRoleMissHtml).toContain('business-directory-empty');
    expect(ssrRoleMissHtml).not.toContain(
      `business-card-${SEEDED_VERIFIED_SLUG}`
    );

    // 2. Navigate directly to filtered URL, verify hydrated controls & reload survival.
    const initialRes = await page.goto(
      '/businesses?q=e2e-retail&role=service_provider&utm_source=e2e3816'
    );
    expect(initialRes?.status()).toBe(200);

    const searchInput = page.getByTestId('business-directory-search-input');
    const servicePill = page.getByTestId(
      'business-role-filter-service_provider'
    );
    const mfgPill = page.getByTestId('business-role-filter-manufacturer_brand');
    const allPill = page.getByTestId('business-role-filter-all');
    const seededCard = page.getByTestId(`business-card-${SEEDED_VERIFIED_SLUG}`);

    await expect(searchInput).toHaveValue('e2e-retail');
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();

    await page.reload();
    await expect(searchInput).toHaveValue('e2e-retail');
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();

    // 3. Interactive filter toggles update URL cleanly and clear empty defaults.
    await expect(async () => {
      await mfgPill.click();
      await expect(mfgPill).toHaveAttribute('aria-pressed', 'true', {
        timeout: 1_500,
      });
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId('business-directory-empty')).toBeVisible();
    await expect
      .poll(() => new URL(page.url()).searchParams.get('role'))
      .toBe('manufacturer_brand');
    expect(new URL(page.url()).searchParams.get('q')).toBe('e2e-retail');
    expect(new URL(page.url()).searchParams.get('utm_source')).toBe('e2e3816');

    await page.getByRole('button', { name: 'Clear search query' }).click();
    await expect(searchInput).toHaveValue('');
    await expect
      .poll(() => new URL(page.url()).searchParams.has('q'))
      .toBe(false);
    expect(new URL(page.url()).searchParams.get('role')).toBe(
      'manufacturer_brand'
    );

    await allPill.click();
    await expect(allPill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();
    await expect
      .poll(() => new URL(page.url()).searchParams.has('role'))
      .toBe(false);
    expect(new URL(page.url()).searchParams.get('utm_source')).toBe('e2e3816');

    // 4. Raw BusinessType alias canonicalizes on mount and Back restores previous entry.
    expect((await page.goto('/businesses?role=brand'))?.status()).toBe(200);
    await expect(mfgPill).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('business-directory-empty')).toBeVisible();
    await expect
      .poll(() => new URL(page.url()).searchParams.get('role'))
      .toBe('manufacturer_brand');

    await page.goBack();
    await expect(allPill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();
    expect(new URL(page.url()).searchParams.get('utm_source')).toBe('e2e3816');

    // 5. Invalid/empty params fail closed and clean up to canonical /businesses.
    expect((await page.goto('/businesses?role=invalid_role&q='))?.status()).toBe(
      200
    );
    await expect(allPill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();
    await expect.poll(() => new URL(page.url()).search).toBe('');
    expect(new URL(page.url()).pathname).toBe('/businesses');

    // 6. Soft <Link> navigation after replaceState filtering preserves filters
    //    on Browser Back and restores the detail page on Browser Forward.
    await servicePill.click();
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();
    await expect
      .poll(() => new URL(page.url()).searchParams.get('role'))
      .toBe('service_provider');

    await seededCard
      .locator(`a[href="/businesses/${SEEDED_VERIFIED_SLUG}"]`)
      .first()
      .click();
    await expect
      .poll(() => new URL(page.url()).pathname)
      .toBe(`/businesses/${SEEDED_VERIFIED_SLUG}`);

    await page.goBack();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/businesses');
    await expect
      .poll(() => new URL(page.url()).searchParams.get('role'))
      .toBe('service_provider');
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');
    await expect(seededCard).toBeVisible();

    await page.goForward();
    await expect
      .poll(() => new URL(page.url()).pathname)
      .toBe(`/businesses/${SEEDED_VERIFIED_SLUG}`);

    await page.goBack();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/businesses');
    await expect(servicePill).toHaveAttribute('aria-pressed', 'true');

    await assertFiveStarOnlyRatings(page, '/businesses SSR URL state');
    errors.assertNoUnexpectedErrors();
  });

  test('renders seeded verified business profile SSR on /businesses/[slug] with domain, badges, linked rated listing, and 5-star ratings', async ({
    page,
    request,
    baseURL,
  }) => {
    // Real unmocked SSR + API check against the throwaway E2E Postgres DB
    // seeded by apps/web/e2e/seed.sql (DOS/Rate#3701).
    const errors = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    // 1. Public list & detail APIs expose the verified business + approved listing
    //    and hide both the pending business and draft listing via RLS.
    const listRes = await request.get('/api/v1/rate/businesses');
    expect(listRes.status()).toBe(200);
    const listJson = (await listRes.json()) as {
      ok?: boolean;
      data?: { businesses?: PublicBusinessProfile[] };
    };
    expect(listJson.ok).toBe(true);
    const listedSlugs = (listJson.data?.businesses ?? []).map((b) => b.slug);
    expect(listedSlugs).toContain(SEEDED_VERIFIED_SLUG);
    expect(listedSlugs).not.toContain(SEEDED_PENDING_SLUG);

    const detailRes = await request.get(
      `/api/v1/rate/businesses/${SEEDED_VERIFIED_SLUG}`
    );
    expect(detailRes.status()).toBe(200);
    const detailJson = (await detailRes.json()) as {
      ok?: boolean;
      data?: {
        business?: PublicBusinessProfile;
        listings?: Array<{ id: string; status: string }>;
      };
    };
    expect(detailJson.ok).toBe(true);
    expect(detailJson.data?.business?.primary_domain).toBe('e2e-retail.vn');
    expect(detailJson.data?.listings?.map((l) => l.id)).toEqual([
      SEEDED_APPROVED_LISTING_ID,
    ]);

    const pendingApiRes = await request.get(
      `/api/v1/rate/businesses/${SEEDED_PENDING_SLUG}`
    );
    expect(pendingApiRes.status()).toBe(404);

    // 2. Navigate from unmocked /businesses SSR directory into /businesses/[slug].
    await setLocaleCookie(page, baseURL, 'en');
    const dirRes = await page.goto('/businesses');
    expect(dirRes?.status()).toBe(200);

    const seededCard = page.getByTestId(
      `business-card-${SEEDED_VERIFIED_SLUG}`
    );
    await expect(seededCard).toBeVisible();
    await expect(seededCard).toContainText('E2E Verified Retail Vietnam');
    await expect(seededCard).toContainText('e2e-retail.vn');
    await expect(seededCard).toContainText('1 related listing');
    await expect(
      page.getByTestId(`business-card-${SEEDED_PENDING_SLUG}`)
    ).toHaveCount(0);

    await seededCard
      .locator(`a[href*="/businesses/${SEEDED_VERIFIED_SLUG}"]`)
      .first()
      .click();
    await page.waitForURL(new RegExp(`/businesses/${SEEDED_VERIFIED_SLUG}$`));
    await expect(page.getByTestId('business-profile-page')).toBeVisible();

    // 3. Assert real SSR profile page in both English and Vietnamese.
    for (const locale of ['en', 'vi'] as const) {
      await setLocaleCookie(page, baseURL, locale);
      const profileRes = await page.goto(`/businesses/${SEEDED_VERIFIED_SLUG}`);
      expect(
        profileRes?.status(),
        `/businesses/${SEEDED_VERIFIED_SLUG} (${locale})`
      ).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);

      const profilePage = page.getByTestId('business-profile-page');
      await expect(profilePage).toBeVisible();
      await expect(profilePage.locator('h1')).toHaveText(
        'E2E Verified Retail Vietnam'
      );
      await expect(profilePage).toContainText(
        'E2E Verified Retail Trading JSC'
      );
      await expect(profilePage).toContainText(
        locale === 'en' ? 'Verified Business' : 'Doanh nghiệp đã xác minh'
      );
      await expect(profilePage).toContainText(
        locale === 'en' ? 'Domain Verified' : 'Tên miền đã xác thực'
      );

      const domainLink = page.getByTestId('business-primary-domain-link');
      await expect(domainLink).toBeVisible();
      await expect(domainLink).toContainText('e2e-retail.vn');
      await expect(domainLink).toHaveAttribute('href', 'https://e2e-retail.vn');

      // Approved linked listing renders with real catalog link and 5-star rating;
      // draft listing stays hidden.
      await expect(
        page.getByTestId('business-related-listings-grid')
      ).toBeVisible();
      const listingCard = page.getByTestId(
        `business-listing-card-${SEEDED_APPROVED_LISTING_ID}`
      );
      await expect(listingCard).toBeVisible();
      await expect(listingCard).toContainText('iPhone 16 Pro Max 256GB');
      await expect(
        listingCard
          .locator('a[href*="/smartphones/iphone-16-pro-max-256gb"]')
          .first()
      ).toBeVisible();
      await expect(listingCard.locator('.rate-stars-value')).toHaveText(
        locale === 'vi' ? '4,5' : '4.5'
      );
      await expect(
        listingCard.locator('.rate-stars svg').first()
      ).toBeVisible();
      await expect(
        page.getByTestId(`business-listing-card-${SEEDED_DRAFT_LISTING_ID}`)
      ).toHaveCount(0);

      await assertFiveStarOnlyRatings(
        page,
        `/businesses/${SEEDED_VERIFIED_SLUG} (${locale})`
      );
    }

    errors.assertNoUnexpectedErrors();
  });

  test('/businesses/[slug] fails open cleanly with noindex 404 when slug is absent or unverified', async ({
    page,
    request,
    baseURL,
  }) => {
    const hiddenSlugs = [
      'nonexistent-e2e-business-3692',
      SEEDED_PENDING_SLUG,
    ] as const;
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: hiddenSlugs.map((slug) => ({
        status: 404,
        urlPattern: new RegExp(`/businesses/${slug}\\b`),
      })),
    });
    await setLocaleCookie(page, baseURL, 'en');

    for (const slug of hiddenSlugs) {
      const apiRes = await request.get(`/api/v1/rate/businesses/${slug}`);
      expect(apiRes.status(), `/api/v1/rate/businesses/${slug}`).toBe(404);
      const apiJson = (await apiRes.json()) as { ok?: boolean; code?: string };
      expect(apiJson.ok).toBe(false);
      expect(apiJson.code).toBe('BUSINESS_NOT_FOUND');

      const pageRes = await page.goto(`/businesses/${slug}`);
      expect(pageRes?.status(), `/businesses/${slug}`).toBe(404);
      const robotsMetaContents = await page
        .locator('meta[name="robots"]')
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute('content') ?? '')
        );
      expect(robotsMetaContents.length).toBeGreaterThan(0);
      for (const content of robotsMetaContents) {
        expect(content).toMatch(/noindex/i);
      }
      await assertFiveStarOnlyRatings(page, `/businesses/${slug}`);
    }
    errors.assertNoUnexpectedErrors();
  });
});

test.describe('Business Owner Dashboard (/business)', () => {
  test('renders unauthenticated state cleanly with login, register, and directory CTAs', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        { status: 401, urlPattern: /\/api\/v1\/rate\/business(?:\?|$)/ },
      ],
    });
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
    errors.assertNoUnexpectedErrors();
  });

  test('renders empty authenticated workspace and creates a business profile via opaque dialog', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        { status: 404, urlPattern: /\/businesses\/acme-tech-vn\b/ },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setLocaleCookie(page, baseURL, 'en');

    let businesses: OwnerBusinessSummary[] = [];
    const createdPayloads: Array<Record<string, unknown>> = [];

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
        const createdPayload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        createdPayloads.push(createdPayload);
        const postedRoles = Array.isArray(createdPayload.business_roles)
          ? (createdPayload.business_roles as OwnerBusinessSummary['business_roles'])
          : [];
        const created: OwnerBusinessSummary = {
          id: BIZ_CREATED_ID,
          slug: 'acme-tech-vn',
          name: String(createdPayload.name ?? 'Acme Tech Vietnam'),
          legal_name:
            typeof createdPayload.legal_name === 'string'
              ? createdPayload.legal_name
              : null,
          primary_type:
            (createdPayload.primary_type as OwnerBusinessSummary['primary_type']) ??
            'manufacturer',
          business_roles: postedRoles,
          country_code: 'VN',
          website_url: String(createdPayload.website_url ?? ''),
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
    // Toggle an initially unchecked secondary role (Distributor) so the
    // multi-role checkbox state transition is genuinely exercised.
    const distributorCheckbox = dialog.getByRole('checkbox', {
      name: 'Distributor',
      exact: true,
    });
    await expect(distributorCheckbox).not.toBeChecked();
    await distributorCheckbox.check();
    await expect(distributorCheckbox).toBeChecked();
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
    await expect(page.getByTestId('business-summary-card')).toContainText(
      'Distributor'
    );
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      name: 'Acme Tech Vietnam',
      primary_type: 'manufacturer',
      website_url: 'https://www.acme-tech.vn/about',
    });
    expect(createdPayloads[0]?.business_roles).toEqual(
      expect.arrayContaining(['manufacturer', 'seller', 'distributor'])
    );

    await assertFiveStarOnlyRatings(page, '/business create flow');
    errors.assertNoUnexpectedErrors();
  });

  test('supports business switcher, listing filters, create/link dialogs, claims, and 5-star review replies', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 404,
          urlPattern: /\/businesses\/(?:cellphones-com-vn|vinfastauto-com)\b/,
        },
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
        const isLinkedItem =
          typeof payload.item_id === 'string' ||
          typeof payload.item_slug === 'string';
        // Mirror createOwnerBusinessListing required-field validation so broken
        // client payloads fail loudly instead of silently getting defaults.
        if (
          typeof payload.relationship_role !== 'string' ||
          payload.relationship_role.trim() === '' ||
          (!isLinkedItem &&
            (typeof payload.listing_kind !== 'string' ||
              payload.listing_kind.trim() === ''))
        ) {
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: 'Missing required listing_kind or relationship_role',
              code: 'VALIDATION_ERROR',
            }),
          });
          return;
        }
        listingPosts.push(payload);
        const bizId = String(payload.business_id ?? BIZ_CELLPHONES_ID);
        const created: OwnerBusinessListing = {
          id: `${LISTING_NEW_ID}-${listingPosts.length}`,
          business_id: bizId,
          item_id: typeof payload.item_id === 'string' ? payload.item_id : null,
          master_product_id: null,
          merchant_id: null,
          claim_id: null,
          listing_kind: isLinkedItem
            ? ((payload.listing_kind as OwnerBusinessListing['listing_kind']) ??
              'product')
            : (payload.listing_kind as OwnerBusinessListing['listing_kind']),
          relationship_role:
            payload.relationship_role as OwnerBusinessListing['relationship_role'],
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
        if (route.request().method() !== 'POST') {
          await route.fulfill({
            status: 405,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: 'Method not allowed',
              code: 'METHOD_NOT_ALLOWED',
            }),
          });
          return;
        }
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

    // Approved listing rating must render visible stars on the 5-star scale only
    // while the Listings tab is active.
    const listingRow = page.getByTestId(
      `business-listing-row-${LISTING_APPROVED_ID}`
    );
    await expect(listingRow.locator('.rate-stars-value')).toHaveText('4.5');
    await expect(listingRow.locator('.rate-stars svg').first()).toBeVisible();
    await assertFiveStarOnlyRatings(page, '/business listings tab');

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
    await statusFilters
      .getByRole('button', { name: 'Draft', exact: true })
      .click();
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_DRAFT_ID}`)
    ).toBeVisible();
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_APPROVED_ID}`)
    ).toHaveCount(0);
    await statusFilters
      .getByRole('button', { name: 'All', exact: true })
      .click();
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
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_NEW_ID}-1`)
    ).toContainText('Official 24h Warranty Service');
    expect(listingPosts[0]).toMatchObject({
      business_id: BIZ_CELLPHONES_ID,
      title: 'Official 24h Warranty Service',
      listing_kind: expect.any(String),
      relationship_role: expect.any(String),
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
    await expect(
      page.getByTestId(`business-listing-row-${LISTING_NEW_ID}-2`)
    ).toContainText('samsung-galaxy-s25-ultra-256gb');
    expect(listingPosts[1]).toMatchObject({
      business_id: BIZ_CELLPHONES_ID,
      item_slug: 'samsung-galaxy-s25-ultra-256gb',
      relationship_role: expect.any(String),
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
    await expect(reviewRow.locator('.rate-stars svg').first()).toBeVisible();

    const replyText = 'Thank you for choosing CellphoneS Vietnam!';
    await reviewRow.getByLabel('Official business reply').fill(replyText);
    await reviewRow.getByRole('button', { name: 'Post Reply' }).click();
    await expect(page.getByTestId('business-status-notice')).toContainText(
      'Official business reply saved.'
    );
    // Scope assertion to the published read-only <p> block (distinct from the
    // controlled <textarea> draft) so it proves the refreshed reply rendered.
    await expect(reviewRow.locator('p', { hasText: replyText })).toBeVisible();
    expect(replyPosts[0]).toEqual({
      business_id: BIZ_CELLPHONES_ID,
      seller_reply: replyText,
    });

    await assertFiveStarOnlyRatings(page, '/business reviews tab');
    errors.assertNoUnexpectedErrors();
  });
});
