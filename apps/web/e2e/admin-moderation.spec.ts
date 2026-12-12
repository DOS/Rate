import { expect, test, type Locator, type Page } from '@playwright/test';
import type {
  AdminBusinessListingRow,
  AdminBusinessRow,
} from '../src/lib/business-directory';

// DOS/Rate#3692: hermetic E2E coverage for the Admin Moderation Console
// (/admin/moderation) shipped in #3654 and extended in #3683 (PR #3686).

const MOCK_ADMIN_SECRET = 'e2e-test-moderation-secret';
const MOCK_PHOTO_PATH = '/__e2e-mock-place-photo.png';
// Spec-compliant CRC-verified 1x1 RGB PNG (#FF2E29) so thumbnail and preview
// <img> tags load and decode hermetically.
const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4r6cJAAOGAVdhftilAAAAAElFTkSuQmCC',
  'base64'
);

const PHOTO_PENDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3691';
const CLAIM_PENDING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb3691';
const CLAIM_VERIFIED_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb3692';
const ADMIN_BIZ_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccc3691';
const ADMIN_LISTING_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddd3691';

interface MockPhoto {
  id: string;
  place_id: string;
  uploader_display_name: string;
  source: 'owner' | 'review';
  review_id: string | null;
  url: string;
  thumb_url: string;
  width: number;
  height: number;
  status: 'pending' | 'approved' | 'rejected';
  is_primary: boolean;
  moderation_reason: string | null;
  report_count: number;
  created_at: string;
}

interface MockClaim {
  id: string;
  item_id: string;
  merchant_id: string | null;
  claimant_user_id: string;
  business_email: string | null;
  verification_method:
    'domain_email' | 'dns_txt' | 'manual_docs' | 'platform_oauth';
  status: 'pending' | 'verified' | 'rejected' | 'revoked';
  verified_at: string | null;
  revoked_at: string | null;
  reviewed_by: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

function createFixtures() {
  const photos: MockPhoto[] = [
    {
      id: PHOTO_PENDING_ID,
      place_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeee0001',
      uploader_display_name: 'Lan Anh',
      source: 'review',
      review_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeee0002',
      url: MOCK_PHOTO_PATH,
      thumb_url: MOCK_PHOTO_PATH,
      width: 1200,
      height: 800,
      status: 'pending',
      is_primary: false,
      moderation_reason: null,
      report_count: 1,
      created_at: '2026-12-10T09:00:00.000Z',
    },
  ];

  const claims: MockClaim[] = [
    {
      id: CLAIM_PENDING_ID,
      item_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeee0010',
      merchant_id: null,
      claimant_user_id: 'ffffffff-ffff-4fff-8fff-ffffffff0010',
      business_email: 'owner@saigonroasters.vn',
      verification_method: 'dns_txt',
      status: 'pending',
      verified_at: null,
      revoked_at: null,
      reviewed_by: null,
      metadata: {
        dns_txt_host: 'saigonroasters.vn',
        dns_txt_verified_at: '2026-12-10T08:00:00.000Z',
        evidence_note: 'Published TXT record on apex domain.',
      },
      created_at: '2026-12-10T07:00:00.000Z',
      updated_at: '2026-12-10T08:00:00.000Z',
    },
    {
      id: CLAIM_VERIFIED_ID,
      item_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeee0011',
      merchant_id: null,
      claimant_user_id: 'ffffffff-ffff-4fff-8fff-ffffffff0011',
      business_email: 'admin@hanoibrew.vn',
      verification_method: 'domain_email',
      status: 'verified',
      verified_at: '2026-12-09T10:00:00.000Z',
      revoked_at: null,
      reviewed_by: 'moderator@rate.vn',
      metadata: {
        review_note: 'Verified corporate email domain.',
      },
      created_at: '2026-12-08T10:00:00.000Z',
      updated_at: '2026-12-09T10:00:00.000Z',
    },
  ];

  const businesses: AdminBusinessRow[] = [
    {
      id: ADMIN_BIZ_ID,
      slug: 'saigonroasters-vn',
      name: 'Saigon Roasters',
      legal_name: 'Saigon Roasters Coffee Co., Ltd.',
      primary_type: 'place_operator',
      business_roles: ['place_operator', 'brand'],
      country_code: 'VN',
      website_url: 'https://saigonroasters.vn',
      primary_domain: 'saigonroasters.vn',
      contact_email: 'hello@saigonroasters.vn',
      contact_phone: '02838221234',
      tax_id: '0319001122',
      description: 'Specialty coffee roastery and cafe chain in HCMC.',
      verification_status: 'pending',
      domain_verified_at: null,
      verified_at: null,
      verified_by: null,
      created_by: 'ffffffff-ffff-4fff-8fff-ffffffff0010',
      created_at: '2026-12-11T08:00:00.000Z',
      updated_at: '2026-12-11T08:00:00.000Z',
    },
  ];

  const listings: AdminBusinessListingRow[] = [
    {
      id: ADMIN_LISTING_ID,
      business_id: ADMIN_BIZ_ID,
      business_name: 'Saigon Roasters',
      business_domain: 'saigonroasters.vn',
      item_id: null,
      master_product_id: null,
      merchant_id: null,
      claim_id: null,
      listing_kind: 'place',
      relationship_role: 'operator',
      title: 'Saigon Roasters Flagship Cafe',
      category_slug: 'cafes',
      summary: 'Flagship pour-over bar in District 1.',
      website_url: 'https://saigonroasters.vn/district-1',
      address: '42 Nguyen Hue, District 1',
      province: 'Ho Chi Minh City',
      price_vnd: 85000,
      status: 'pending_review',
      moderation_note: null,
      reviewed_by: null,
      reviewed_at: null,
      created_by: 'ffffffff-ffff-4fff-8fff-ffffffff0010',
      created_at: '2026-12-11T09:00:00.000Z',
      updated_at: '2026-12-11T09:00:00.000Z',
    },
  ];

  return { photos, claims, businesses, listings };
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

async function assertSecretAbsentFromStorageAndUrls(
  page: Page,
  secret: string,
  requestUrls: readonly string[]
) {
  expect(page.url()).not.toContain(secret);
  for (const url of requestUrls) {
    expect(url).not.toContain(secret);
  }
  const storageDump = await page.evaluate(() => ({
    local: JSON.stringify(localStorage),
    session: JSON.stringify(sessionStorage),
  }));
  expect(storageDump.local).not.toContain(secret);
  expect(storageDump.session).not.toContain(secret);
}

// Guard against clicking the SSR-rendered unlock form before React hydrates
// (a pre-hydration submit triggers native GET form navigation).
async function unlockConsoleWithSecret(page: Page, secret: string) {
  await expect(async () => {
    const input = page.getByTestId('moderation-secret-input');
    if (await input.isVisible()) {
      await input.fill(secret);
      await page.getByTestId('moderation-unlock-submit').click();
    }
    await expect(page.getByTestId('moderation-tabs')).toBeVisible({
      timeout: 2_000,
    });
  }).toPass({ timeout: 15_000 });
}

async function setEnglishLocale(page: Page, baseURL: string | undefined) {
  await page.context().addCookies([
    {
      name: 'NEXT_LOCALE',
      value: 'en',
      url: baseURL ?? 'http://localhost:3100',
    },
  ]);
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

  // Confirm the unlayered modal surface guard paints an opaque background (alpha = 255).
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

async function mockAdminModerationApi(page: Page) {
  const fixtures = createFixtures();
  const seenSecretHeaders: string[] = [];
  const seenRequestUrls: string[] = [];
  const patchPayloads: Array<{ path: string; body: Record<string, unknown> }> =
    [];

  await page.route(`**${MOCK_PHOTO_PATH}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: ONE_BY_ONE_PNG,
    });
  });

  const requireSecret = async (
    route: Parameters<Parameters<Page['route']>[1]>[0]
  ) => {
    seenRequestUrls.push(route.request().url());
    const secret = route.request().headers()['x-rate-moderation-secret'] ?? '';
    seenSecretHeaders.push(secret);
    if (secret !== MOCK_ADMIN_SECRET) {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'Unauthorized moderation token',
          code: 'UNAUTHORIZED',
        }),
      });
      return false;
    }
    return true;
  };

  await page.route('**/api/v1/rate/admin/place-photos*', async (route) => {
    if (!(await requireSecret(route))) return;
    const method = route.request().method();
    if (method === 'GET') {
      const url = new URL(route.request().url());
      const filter = url.searchParams.get('filter') ?? 'queue';
      const rows = fixtures.photos.filter((photo) => {
        if (filter === 'queue') {
          return photo.status === 'pending' || photo.report_count > 0;
        }
        if (filter === 'reported') return photo.report_count > 0;
        return photo.status === filter;
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { photos: rows } }),
      });
      return;
    }
    if (method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patchPayloads.push({ path: 'place-photos', body });
      const idx = fixtures.photos.findIndex((p) => p.id === body.photo_id);
      const currentPhoto = idx >= 0 ? fixtures.photos[idx] : undefined;
      let updatedPhoto: MockPhoto | null = null;
      if (currentPhoto) {
        if (body.action === 'delete') {
          fixtures.photos.splice(idx, 1);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: { id: body.photo_id, deleted: true },
            }),
          });
          return;
        }
        if (body.action === 'approve') {
          // Real place-photos PATCH updates status while preserving report_count.
          updatedPhoto = {
            ...currentPhoto,
            status: 'approved',
            moderation_reason: null,
          };
          fixtures.photos[idx] = updatedPhoto;
        } else if (body.action === 'reject') {
          updatedPhoto = {
            ...currentPhoto,
            status: 'rejected',
            is_primary: false,
            moderation_reason:
              typeof body.moderation_reason === 'string'
                ? body.moderation_reason
                : 'Rejected by moderator',
          };
          fixtures.photos[idx] = updatedPhoto;
        }
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { photo: updatedPhoto } }),
      });
      return;
    }
    await route.continue();
  });

  await page.route('**/api/v1/rate/admin/place-claims*', async (route) => {
    if (!(await requireSecret(route))) return;
    const method = route.request().method();
    if (method === 'GET') {
      const url = new URL(route.request().url());
      const status = url.searchParams.get('status') ?? 'pending';
      const rows = fixtures.claims.filter((claim) => claim.status === status);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { claims: rows } }),
      });
      return;
    }
    if (method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patchPayloads.push({ path: 'place-claims', body });
      const idx = fixtures.claims.findIndex((c) => c.id === body.claim_id);
      const currentClaim = idx >= 0 ? fixtures.claims[idx] : undefined;
      let updatedClaim: MockClaim | null = null;
      if (currentClaim) {
        const nextStatus = body.status as MockClaim['status'];
        updatedClaim = {
          ...currentClaim,
          status: nextStatus,
          revoked_at:
            nextStatus === 'revoked' ? '2026-12-12T03:00:00.000Z' : null,
        };
        fixtures.claims[idx] = updatedClaim;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { claim: updatedClaim } }),
      });
      return;
    }
    await route.continue();
  });

  await page.route('**/api/v1/rate/admin/businesses*', async (route) => {
    if (!(await requireSecret(route))) return;
    const method = route.request().method();
    if (method === 'GET') {
      const url = new URL(route.request().url());
      const entity = url.searchParams.get('entity') ?? 'businesses';
      const status = url.searchParams.get('status');
      if (entity === 'listings') {
        const rows = status
          ? fixtures.listings.filter((item) => item.status === status)
          : fixtures.listings;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { listings: rows } }),
        });
        return;
      }
      const rows = status
        ? fixtures.businesses.filter(
            (biz) => biz.verification_status === status
          )
        : fixtures.businesses;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { businesses: rows } }),
      });
      return;
    }
    if (method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patchPayloads.push({ path: 'businesses', body });
      if (body.entity === 'business') {
        const idx = fixtures.businesses.findIndex(
          (b) => b.id === body.business_id
        );
        const currentBusiness = idx >= 0 ? fixtures.businesses[idx] : undefined;
        let updatedBusiness: AdminBusinessRow | null = null;
        if (currentBusiness) {
          updatedBusiness = {
            ...currentBusiness,
            verification_status:
              body.status as AdminBusinessRow['verification_status'],
            domain_verified_at:
              body.verify_domain === true ? '2026-12-12T03:00:00.000Z' : null,
          };
          fixtures.businesses[idx] = updatedBusiness;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { business: updatedBusiness },
          }),
        });
        return;
      }
      if (body.entity === 'listing') {
        const idx = fixtures.listings.findIndex(
          (l) => l.id === body.listing_id
        );
        const currentListing = idx >= 0 ? fixtures.listings[idx] : undefined;
        let updatedListing: AdminBusinessListingRow | null = null;
        if (currentListing) {
          updatedListing = {
            ...currentListing,
            status: body.status as AdminBusinessListingRow['status'],
          };
          fixtures.listings[idx] = updatedListing;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { listing: updatedListing } }),
        });
        return;
      }
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'Unknown moderation entity',
          code: 'INVALID_ENTITY',
        }),
      });
      return;
    }
    await route.continue();
  });

  return { fixtures, seenSecretHeaders, seenRequestUrls, patchPayloads };
}

test.describe('Admin Moderation Console (/admin/moderation)', () => {
  test('enforces unlock gate validation, rejects invalid secrets, and never stores secret in browser storage', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 401,
          urlPattern:
            /\/api\/v1\/rate\/admin\/(?:place-photos|place-claims|businesses)\b/,
        },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setEnglishLocale(page, baseURL);

    const { seenSecretHeaders, seenRequestUrls } =
      await mockAdminModerationApi(page);

    const res = await page.goto('/admin/moderation');
    expect(res?.status()).toBe(200);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      'content',
      /noindex/i
    );

    await expect(page.getByTestId('moderation-unlock-card')).toBeVisible();
    await expect(page.getByTestId('moderation-tabs')).toHaveCount(0);

    const secretInput = page.getByTestId('moderation-secret-input');
    await expect(secretInput).toHaveAttribute('type', 'password');
    await expect(secretInput).toHaveAttribute('autocomplete', 'off');
    await expect(page.getByTestId('moderation-memory-hint')).toContainText(
      'never written to browser storage'
    );

    // Submitting blank secret triggers client-side error without calling API.
    // Retry click in case the SSR form had not yet hydrated on first click.
    await expect(async () => {
      await page.getByTestId('moderation-unlock-submit').click();
      await expect(page.getByTestId('moderation-auth-error')).toContainText(
        'Please enter the moderation secret.',
        { timeout: 1_500 }
      );
    }).toPass({ timeout: 15_000 });
    expect(seenSecretHeaders).toEqual([]);

    // Submitting an invalid secret receives 401 and keeps console locked.
    await secretInput.fill('wrong-secret');
    await page.getByTestId('moderation-unlock-submit').click();
    await expect(page.getByTestId('moderation-auth-error')).toContainText(
      '401'
    );
    await expect(page.getByTestId('moderation-tabs')).toHaveCount(0);
    expect(seenSecretHeaders.length).toBeGreaterThanOrEqual(1);
    expect(seenSecretHeaders.every((val) => val === 'wrong-secret')).toBe(true);

    // Secret must never appear in page URL, request URLs, or browser storage.
    await assertSecretAbsentFromStorageAndUrls(
      page,
      'wrong-secret',
      seenRequestUrls
    );
    errors.assertNoUnexpectedErrors();
  });

  test('unlocks with mocked secret, switches across Photos, Claims, and Businesses tabs, and verifies opaque dialogs', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await setEnglishLocale(page, baseURL);

    const { seenSecretHeaders, seenRequestUrls, patchPayloads } =
      await mockAdminModerationApi(page);

    expect((await page.goto('/admin/moderation'))?.status()).toBe(200);
    await unlockConsoleWithSecret(page, MOCK_ADMIN_SECRET);

    // Unlocked workspace shows all three tabs and session controls.
    await expect(page.getByTestId('moderation-unlock-card')).toHaveCount(0);
    await expect(page.getByTestId('moderation-refresh-btn')).toBeVisible();
    await expect(page.getByTestId('moderation-lock-btn')).toBeVisible();
    expect(seenSecretHeaders.length).toBe(4);
    expect(seenSecretHeaders.every((val) => val === MOCK_ADMIN_SECRET)).toBe(
      true
    );

    // Secret must never be persisted to storage or URLs even WHILE unlocked.
    await assertSecretAbsentFromStorageAndUrls(
      page,
      MOCK_ADMIN_SECRET,
      seenRequestUrls
    );

    // Tab 1: Place Photos active by default, verify preview & delete dialogs.
    const photosTab = page.getByTestId('moderation-tab-photos');
    await expect(photosTab).toHaveAttribute('aria-selected', 'true');
    const photoRow = page.getByTestId(`photo-row-${PHOTO_PENDING_ID}`);
    await expect(photoRow).toBeVisible();
    await expect(photoRow).toContainText('Lan Anh');
    await expect(photoRow).toContainText('Pending');

    // Open full-size photo preview modal and verify opaque dialog + decoded image.
    await photoRow
      .getByRole('button', { name: 'Open full-size photo preview' })
      .click();
    const previewDialog = page.getByTestId('moderation-photo-preview-dialog');
    await assertOpaqueAccessibleDialog(previewDialog);
    const previewImg = previewDialog.locator('img').first();
    await expect(previewImg).toBeVisible();
    await expect
      .poll(() =>
        previewImg.evaluate((img) => ({
          complete: (img as HTMLImageElement).complete,
          naturalWidth: (img as HTMLImageElement).naturalWidth,
          naturalHeight: (img as HTMLImageElement).naturalHeight,
        }))
      )
      .toEqual({ complete: true, naturalWidth: 1, naturalHeight: 1 });
    await previewDialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(previewDialog).not.toBeVisible();

    // Open permanent delete confirmation modal and cancel safely.
    await photoRow.getByRole('button', { name: 'Delete', exact: true }).click();
    const deleteDialog = page.getByTestId('moderation-delete-photo-dialog');
    await assertOpaqueAccessibleDialog(deleteDialog);
    await deleteDialog
      .getByRole('button', { name: 'Cancel', exact: true })
      .click();
    await expect(deleteDialog).not.toBeVisible();

    // Approve pending photo and confirm PATCH payload + refreshed queue state
    // (real backend preserves report_count > 0 so row remains visible as Approved).
    await photoRow
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect(page.getByTestId('moderation-status-notice')).toContainText(
      'Photo approved and published.'
    );
    await expect(photoRow).toContainText('Approved');
    await expect(photoRow).toContainText('1 report');
    expect(patchPayloads.at(-1)).toEqual({
      path: 'place-photos',
      body: { photo_id: PHOTO_PENDING_ID, action: 'approve' },
    });

    // Tab 2: Owner Claims (test keyboard ArrowRight navigation from Photos tab).
    await photosTab.focus();
    await page.keyboard.press('ArrowRight');
    const claimsTab = page.getByTestId('moderation-tab-claims');
    await expect(claimsTab).toHaveAttribute('aria-selected', 'true');
    await expect(
      page.getByTestId(`claim-row-${CLAIM_PENDING_ID}`)
    ).toContainText('owner@saigonroasters.vn');

    // Switch claim filter to Verified and test opaque Revoke confirmation dialog.
    await page.getByTestId('claim-filter-verified').click();
    const verifiedClaimRow = page.getByTestId(`claim-row-${CLAIM_VERIFIED_ID}`);
    await expect(verifiedClaimRow).toBeVisible();
    await verifiedClaimRow
      .getByRole('button', { name: 'Revoke', exact: true })
      .click();
    const revokeDialog = page.getByTestId('moderation-revoke-claim-dialog');
    await assertOpaqueAccessibleDialog(revokeDialog);
    await revokeDialog
      .getByLabel(/Revocation note/i)
      .fill('Ownership transferred to new operator');
    await revokeDialog.getByRole('button', { name: 'Revoke claim' }).click();
    await expect(revokeDialog).not.toBeVisible();
    await expect(page.getByTestId('moderation-status-notice')).toContainText(
      'Owner claim revoked.'
    );
    await expect(verifiedClaimRow).toHaveCount(0);
    expect(patchPayloads.at(-1)).toEqual({
      path: 'place-claims',
      body: {
        claim_id: CLAIM_VERIFIED_ID,
        status: 'revoked',
        note: 'Ownership transferred to new operator',
      },
    });

    // Tab 3: Businesses & Listings.
    const businessesTab = page.getByTestId('moderation-tab-businesses');
    await businessesTab.click();
    await expect(businessesTab).toHaveAttribute('aria-selected', 'true');
    await expect(
      page.getByTestId('moderation-subtab-businesses')
    ).toHaveAttribute('aria-pressed', 'true');

    const bizRow = page.getByTestId(`admin-business-row-${ADMIN_BIZ_ID}`);
    await expect(bizRow).toContainText('Saigon Roasters');
    await expect(bizRow).toContainText('saigonroasters.vn');
    await bizRow.getByRole('button', { name: 'Verify + Domain' }).click();
    await expect(page.getByTestId('moderation-status-notice')).toContainText(
      'Business verification status updated.'
    );
    await expect(bizRow).toHaveCount(0);
    expect(patchPayloads.at(-1)).toEqual({
      path: 'businesses',
      body: {
        entity: 'business',
        business_id: ADMIN_BIZ_ID,
        status: 'verified',
        verify_domain: true,
      },
    });

    // Switch to Business Listings sub-tab and approve pending listing.
    await page.getByTestId('moderation-subtab-listings').click();
    await expect(
      page.getByTestId('moderation-subtab-listings')
    ).toHaveAttribute('aria-pressed', 'true');
    const listingRow = page.getByTestId(
      `admin-listing-row-${ADMIN_LISTING_ID}`
    );
    await expect(listingRow).toContainText('Saigon Roasters Flagship Cafe');
    await listingRow.getByRole('button', { name: 'Approve Listing' }).click();
    await expect(page.getByTestId('moderation-status-notice')).toContainText(
      'Business listing status updated.'
    );
    await expect(listingRow).toHaveCount(0);
    expect(patchPayloads.at(-1)).toEqual({
      path: 'businesses',
      body: {
        entity: 'listing',
        listing_id: ADMIN_LISTING_ID,
        status: 'approved',
      },
    });

    // Lock Session clears unlocked workspace and restores unlock gate.
    await page.getByTestId('moderation-lock-btn').click();
    await expect(page.getByTestId('moderation-unlock-card')).toBeVisible();
    await expect(page.getByTestId('moderation-tabs')).toHaveCount(0);
    await expect(page.getByTestId('moderation-status-notice')).toContainText(
      'Session locked'
    );

    await assertSecretAbsentFromStorageAndUrls(
      page,
      MOCK_ADMIN_SECRET,
      seenRequestUrls
    );
    errors.assertNoUnexpectedErrors();
  });

  test('keeps moderation dialogs opaque and keyboard-dismissible in dark mode, and re-locks on reload', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setEnglishLocale(page, baseURL);

    const { seenRequestUrls } = await mockAdminModerationApi(page);

    expect((await page.goto('/admin/moderation'))?.status()).toBe(200);
    await unlockConsoleWithSecret(page, MOCK_ADMIN_SECRET);

    const photoRow = page.getByTestId(`photo-row-${PHOTO_PENDING_ID}`);
    await expect(photoRow).toBeVisible();
    await photoRow.getByRole('button', { name: 'Delete', exact: true }).click();

    const deleteDialog = page.getByTestId('moderation-delete-photo-dialog');
    await assertOpaqueAccessibleDialog(deleteDialog);

    // Native <dialog> supports Escape dismissal cleanly.
    await page.keyboard.press('Escape');
    await expect(deleteDialog).not.toBeVisible();

    // Reloading without clicking Lock Session must return to the unlock gate
    // because the secret stays strictly in React memory.
    await assertSecretAbsentFromStorageAndUrls(
      page,
      MOCK_ADMIN_SECRET,
      seenRequestUrls
    );
    expect((await page.reload())?.status()).toBe(200);
    await expect(page.getByTestId('moderation-unlock-card')).toBeVisible();
    await expect(page.getByTestId('moderation-tabs')).toHaveCount(0);

    errors.assertNoUnexpectedErrors();
  });
});
