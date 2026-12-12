import { expect, test, type Locator, type Page } from '@playwright/test';
import type { PlacePhotoItem } from '../src/lib/place-photo-urls';

// DOS/Rate#3713: hermetic Playwright E2E coverage for the Place Photo Gallery,
// Photo Upload & Report Dialog, and Verified Owner Claim onboarding flows
// shipped in #3576, #3619, #3631, and #3646.

const SEEDED_PLACE_ID = '22222222-2222-4222-8222-222222222233';
const SEEDED_PLACE_PATH = '/real-estate-projects/e2e-long-website-project';
const SEEDED_RATED_PLACE_PATH = '/restaurants/e2e-rated-restaurant';
const SEEDED_PLACE_HOST = 'vinhomescentralparkofficialwebsite.vn';

const MOCK_PHOTO_PATH = '/__e2e-mock-place-photo.png';
// Spec-compliant CRC-verified 1x1 RGB PNG (#FF2E29) so gallery thumbnails
// load and decode hermetically without external network calls.
const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4r6cJAAOGAVdhftilAAAAAElFTkSuQmCC',
  'base64'
);

const MAX_UPLOAD_BYTES = 5_242_880;
const PHOTO_APPROVED_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3713';
const PHOTO_APPROVED_2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3714';
const PHOTO_PENDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3715';
const PHOTO_OWNER_NEW_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3716';
const CLAIM_DNS_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb3713';
const MOCK_DNS_TXT_RECORD = 'rate-verify=e2e-3713-hermetic-token';

// A score before "/10", not a date like 31/10/2026 (AGENTS.md 0.8).
const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point|thang 10/i;

interface MockClaimSummary {
  id: string;
  business_email: string | null;
  verification_method: 'domain_email' | 'dns_txt' | 'manual_docs';
  status: 'pending' | 'verified' | 'rejected' | 'revoked';
  created_at: string;
}

interface MockClaimState {
  place_id: string;
  has_verified_owner: boolean;
  is_verified_owner: boolean;
  website_host: string | null;
  my_claim: MockClaimSummary | null;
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

  return { assertNoUnexpectedErrors };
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

async function mockPlacePhotoImageRoute(page: Page) {
  await page.route(`**${MOCK_PHOTO_PATH}*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: ONE_BY_ONE_PNG,
    });
  });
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

function extractMultipartField(
  rawBody: string,
  fieldName: string
): string | null {
  const pattern = new RegExp(`name="${fieldName}"\\r?\\n\\r?\\n([^\\r\\n]+)`);
  const match = pattern.exec(rawBody);
  return match?.[1]?.trim() ?? null;
}

async function assertOpaqueAccessibleDialog(
  dialog: Locator,
  expectedTheme: 'light' | 'dark'
) {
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

  const readMetrics = () =>
    dialog.evaluate((el) => {
      function sampleRgba(cssColor: string) {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (!ctx) return { r: 0, g: 0, b: 0, a: 0 };
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = cssColor;
        ctx.fillRect(0, 0, 1, 1);
        const data = ctx.getImageData(0, 0, 1, 1).data;
        return {
          r: data[0] ?? 0,
          g: data[1] ?? 0,
          b: data[2] ?? 0,
          a: data[3] ?? 0,
        };
      }

      function relativeLuminance(rgb: { r: number; g: number; b: number }) {
        const toLinear = (c: number) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return (
          0.2126 * toLinear(rgb.r) +
          0.7152 * toLinear(rgb.g) +
          0.0722 * toLinear(rgb.b)
        );
      }

      const style = getComputedStyle(el);
      const backdropStyle = getComputedStyle(el, '::backdrop');
      const bg = sampleRgba(style.backgroundColor);
      const fg = sampleRgba(style.color);
      const backdrop = sampleRgba(backdropStyle.backgroundColor);
      const lBg = relativeLuminance(bg);
      const lFg = relativeLuminance(fg);
      const contrastRatio =
        (Math.max(lBg, lFg) + 0.05) / (Math.min(lBg, lFg) + 0.05);

      return {
        opacity: Number.parseFloat(style.opacity),
        bgAlpha: bg.a,
        backdropAlpha: backdrop.a,
        bgLuminance: lBg,
        contrastRatio,
      };
    });

  let settledMetrics: Awaited<ReturnType<typeof readMetrics>> | null = null;
  await expect
    .poll(async () => {
      const current = await readMetrics();
      settledMetrics = current;
      return {
        opacity: current.opacity,
        bgAlpha: current.bgAlpha,
        backdropReady: current.backdropAlpha > 100,
      };
    })
    .toEqual({
      opacity: 1,
      bgAlpha: 255,
      backdropReady: true,
    });

  expect(settledMetrics).not.toBeNull();
  expect(settledMetrics!.backdropAlpha).toBeGreaterThan(100);
  expect(settledMetrics!.contrastRatio).toBeGreaterThanOrEqual(4.5);
  if (expectedTheme === 'dark') {
    expect(settledMetrics!.bgLuminance).toBeLessThan(0.2);
  } else {
    expect(settledMetrics!.bgLuminance).toBeGreaterThan(0.7);
  }
}

function createInitialApprovedPhotos(): PlacePhotoItem[] {
  return [
    {
      id: PHOTO_APPROVED_1_ID,
      place_id: SEEDED_PLACE_ID,
      uploader_display_name: 'Minh Quan',
      source: 'owner',
      review_id: null,
      url: MOCK_PHOTO_PATH,
      thumb_url: MOCK_PHOTO_PATH,
      width: 1200,
      height: 900,
      status: 'approved',
      is_primary: true,
      created_at: '2026-12-09T10:00:00.000Z',
      is_own: false,
    },
    {
      id: PHOTO_APPROVED_2_ID,
      place_id: SEEDED_PLACE_ID,
      uploader_display_name: 'Thu Ha',
      source: 'review',
      review_id: null,
      url: MOCK_PHOTO_PATH,
      thumb_url: MOCK_PHOTO_PATH,
      width: 1200,
      height: 900,
      status: 'approved',
      is_primary: false,
      created_at: '2026-12-10T10:00:00.000Z',
      is_own: false,
    },
  ];
}

test.describe('Place Photo Gallery & Owner Claim Onboarding', () => {
  test('renders seeded place photo gallery via SSR + least-privilege GET reads in en and vi with 5-star-only compliance', async ({
    page,
    request,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    // Verify unmocked GET endpoints against the throwaway E2E Postgres DB (#3646).
    const photosApiRes = await request.get(
      `/api/v1/rate/places/${SEEDED_PLACE_ID}/photos`
    );
    expect(photosApiRes.status()).toBe(200);
    const photosApiJson = (await photosApiRes.json()) as {
      ok?: boolean;
      data?: {
        photos?: unknown[];
        own_photo_count?: number;
        my_photos?: unknown[];
      };
    };
    expect(photosApiJson.ok).toBe(true);
    expect(Array.isArray(photosApiJson.data?.photos)).toBe(true);
    expect(photosApiJson.data?.own_photo_count).toBe(0);

    const claimApiRes = await request.get(
      `/api/v1/rate/places/${SEEDED_PLACE_ID}/claim`
    );
    // Seeded master_products row 22222222-...-2233 has entity_type='place' but
    // no companion rate.place_details row, so unmocked GET /claim fails closed
    // with 404 PLACE_NOT_FOUND rather than 500.
    expect(claimApiRes.status()).toBe(404);
    const claimApiJson = (await claimApiRes.json()) as {
      ok?: boolean;
      code?: string;
    };
    expect(claimApiJson.ok).toBe(false);
    expect(claimApiJson.code).toBe('PLACE_NOT_FOUND');

    // Mock GET /claim for browser navigation so the page renders claim trigger cleanly.
    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/claim`,
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              place_id: SEEDED_PLACE_ID,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: SEEDED_PLACE_HOST,
              my_claim: null,
            },
          }),
        });
      }
    );

    // Render the seeded place page in both locales and verify empty gallery + claim trigger.
    for (const locale of ['en', 'vi'] as const) {
      await setLocaleCookie(page, baseURL, locale);
      const photosRefreshPromise = page.waitForResponse(
        (response) =>
          response
            .url()
            .endsWith(`/api/v1/rate/places/${SEEDED_PLACE_ID}/photos`) &&
          response.request().method() === 'GET' &&
          response.status() === 200
      );
      const res = await page.goto(SEEDED_PLACE_PATH);
      expect(res?.status(), `${SEEDED_PLACE_PATH} (${locale})`).toBe(200);
      await photosRefreshPromise;
      await expect(page.locator('html')).toHaveAttribute('lang', locale);

      const section = page.getByTestId('place-photos-section');
      await expect(section).toBeVisible();
      await expect(section).toHaveAttribute('data-own-photo-count', '0');
      await expect(section).toContainText(
        locale === 'en'
          ? 'Photos for this place'
          : 'Ảnh từ người dùng và chủ địa điểm'
      );
      await expect(section).toContainText(
        locale === 'en'
          ? 'No approved photos yet for this place.'
          : 'Chưa có ảnh nào được duyệt cho địa điểm này.'
      );
      await expect(page.getByTestId('place-claim-trigger')).toBeVisible();
      await assertFiveStarOnlyRatings(page, `${SEEDED_PLACE_PATH} (${locale})`);
    }

    // Also verify the seeded rated restaurant place page strictly adheres to 5-star-only display.
    for (const locale of ['en', 'vi'] as const) {
      await setLocaleCookie(page, baseURL, locale);
      const res = await page.goto(SEEDED_RATED_PLACE_PATH);
      expect(res?.status(), `${SEEDED_RATED_PLACE_PATH} (${locale})`).toBe(200);
      await assertFiveStarOnlyRatings(
        page,
        `${SEEDED_RATED_PLACE_PATH} (${locale})`
      );
      const bodyText = await page.locator('body').innerText();
      // Stored expert_rating=3.1 maps to 6.2/10 in API; UI must never expose 6.2.
      expect(bodyText).not.toMatch(/(?<![\d.,])6[.,]2(?![\d%])/);
    }

    errors.assertNoUnexpectedErrors();
  });

  test('validates photo uploads client-side, submits mocked uploads/deletes, and exercises the opaque photo report dialog', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 401,
          urlPattern: new RegExp(
            `/api/v1/rate/places/${SEEDED_PLACE_ID}/photos$`
          ),
        },
        {
          status: 409,
          urlPattern: new RegExp(
            `/api/v1/rate/places/${SEEDED_PLACE_ID}/photos/${PHOTO_APPROVED_1_ID}/report$`
          ),
        },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await setLocaleCookie(page, baseURL, 'en');
    await mockPlacePhotoImageRoute(page);

    const approvedPhotos = createInitialApprovedPhotos();
    let myPhotos: PlacePhotoItem[] = [];
    let uploadCallCount = 0;
    const uploadedMultipartBodies: string[] = [];
    let reportCallCount = 0;
    const submittedReports: Array<{ reason?: string; note?: string }> = [];

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/claim`,
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              place_id: SEEDED_PLACE_ID,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: SEEDED_PLACE_HOST,
              my_claim: null,
            },
          }),
        });
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos`,
      async (route) => {
        const method = route.request().method();
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                photos: approvedPhotos,
                own_photo_count: approvedPhotos.length,
                my_photos: myPhotos,
              },
            }),
          });
          return;
        }

        if (method === 'POST') {
          uploadCallCount += 1;
          const rawBody =
            route.request().postDataBuffer()?.toString('utf8') ?? '';
          uploadedMultipartBodies.push(rawBody);

          if (uploadCallCount === 1) {
            await route.fulfill({
              status: 401,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                error: 'Authentication required',
                code: 'AUTH_REQUIRED',
              }),
            });
            return;
          }

          const created: PlacePhotoItem = {
            id: PHOTO_PENDING_ID,
            place_id: SEEDED_PLACE_ID,
            uploader_display_name: 'E2E Reviewer',
            source: 'review',
            review_id: null,
            url: MOCK_PHOTO_PATH,
            thumb_url: MOCK_PHOTO_PATH,
            width: 800,
            height: 600,
            status: 'pending',
            is_primary: false,
            created_at: '2026-12-12T07:00:00.000Z',
            is_own: true,
            moderation_reason: null,
          };
          myPhotos = [created];
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: { photo: created },
            }),
          });
          return;
        }

        await route.continue();
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos/${PHOTO_PENDING_ID}`,
      async (route) => {
        if (route.request().method() === 'DELETE') {
          myPhotos = myPhotos.filter((p) => p.id !== PHOTO_PENDING_ID);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: { deleted: true } }),
          });
          return;
        }
        await route.continue();
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos/${PHOTO_APPROVED_1_ID}/report`,
      async (route) => {
        if (route.request().method() === 'POST') {
          reportCallCount += 1;
          const payload = route.request().postDataJSON() as {
            reason?: string;
            note?: string;
          };
          submittedReports.push(payload);
          if (reportCallCount === 1) {
            await route.fulfill({
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                error: 'Already reported',
                code: 'ALREADY_REPORTED',
              }),
            });
            return;
          }
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: { reported: true } }),
          });
          return;
        }
        await route.continue();
      }
    );

    const res = await page.goto(SEEDED_PLACE_PATH);
    expect(res?.status()).toBe(200);

    const section = page.getByTestId('place-photos-section');
    await expect(section).toBeVisible();
    await expect(section).toHaveAttribute('data-own-photo-count', '2');
    await expect(section).toContainText('2 photos');
    await expect(section).toContainText('Photo by Minh Quan');
    await expect(section).toContainText('Primary');
    await expect(section).toContainText('Verified owner');
    await expect(section).toContainText('Photo by Thu Ha');

    const firstImg = section.locator('figure img').first();
    await firstImg.scrollIntoViewIfNeeded();
    await expect(firstImg).toBeVisible();
    await expect
      .poll(() =>
        firstImg.evaluate(
          (img: HTMLImageElement) => img.complete && img.naturalWidth > 0
        )
      )
      .toBe(true);

    // 1. Client-side file validation: unsupported MIME type, 0-byte, >5 MB, >6 files.
    const uploadForm = section.locator('form').first();
    const uploadStatus = uploadForm.getByRole('status');
    const fileInput = section.getByLabel('Choose photos (JPEG, PNG, WebP)');
    const rightsCheckbox = section.getByLabel(
      'I confirm that I hold the rights to these photos and grant Rate permission to display them publicly.'
    );
    const uploadSubmit = section.getByRole('button', { name: 'Upload photos' });
    await expect(uploadSubmit).toBeDisabled();

    const resetWithValidFile = async () => {
      await fileInput.setInputFiles({
        name: 'valid-reset.png',
        mimeType: 'image/png',
        buffer: ONE_BY_ONE_PNG,
      });
      await expect(uploadStatus).toHaveCount(0);
    };

    await fileInput.setInputFiles({
      name: 'brochure.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 fake'),
    });
    await expect(uploadStatus).toContainText(
      'Only JPEG, PNG, or WebP images up to 5 MB each are accepted.'
    );
    await expect(uploadSubmit).toBeDisabled();

    await resetWithValidFile();
    await fileInput.setInputFiles({
      name: 'empty.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(0),
    });
    await expect(uploadStatus).toContainText(
      'Only JPEG, PNG, or WebP images up to 5 MB each are accepted.'
    );
    await expect(uploadSubmit).toBeDisabled();

    await resetWithValidFile();
    await fileInput.setInputFiles({
      name: 'oversized.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(MAX_UPLOAD_BYTES + 1, 1),
    });
    await expect(uploadStatus).toContainText(
      'Only JPEG, PNG, or WebP images up to 5 MB each are accepted.'
    );
    await expect(uploadSubmit).toBeDisabled();

    await fileInput.setInputFiles(
      Array.from({ length: 7 }, (_, i) => ({
        name: `photo-${i + 1}.png`,
        mimeType: 'image/png',
        buffer: ONE_BY_ONE_PNG,
      }))
    );
    await expect(uploadStatus).toContainText(
      'You can upload at most 6 photos at a time.'
    );
    await expect(section).toContainText('6 files selected');

    // Zero POST requests should have been sent for client-side rejections.
    expect(uploadCallCount).toBe(0);

    // 2. Valid file requires rights confirmation checkbox before enabling submit.
    await fileInput.setInputFiles({
      name: 'exterior.png',
      mimeType: 'image/png',
      buffer: ONE_BY_ONE_PNG,
    });
    await expect(section).toContainText('1 file selected');
    await expect(uploadSubmit).toBeDisabled();

    await rightsCheckbox.check();
    await expect(uploadSubmit).toBeEnabled();

    // First submit returns 401 -> renders sign-in prompt cleanly.
    await uploadSubmit.click();
    await expect(uploadStatus).toContainText(
      'Please sign in to upload or report place photos.'
    );
    const uploadSignInLink = uploadStatus.getByRole('link', {
      name: 'Sign in',
    });
    await expect(uploadSignInLink).toBeVisible();
    await expect(uploadSignInLink).toHaveAttribute('href', '/login');

    // Second submit succeeds (201) -> resets form and renders pending own upload.
    await uploadSubmit.click();
    await expect(uploadStatus).toContainText(
      'Uploaded 1 photo. Reviewer uploads will appear publicly after moderation.'
    );
    await expect(rightsCheckbox).not.toBeChecked();
    await expect(uploadSubmit).toBeDisabled();
    const lastReviewUpload = uploadedMultipartBodies.at(-1) ?? '';
    expect(extractMultipartField(lastReviewUpload, 'rights_granted')).toBe(
      'true'
    );
    expect(extractMultipartField(lastReviewUpload, 'source')).toBe('review');

    await expect(section).toContainText('Your pending or rejected uploads');
    await expect(section).toContainText('Pending review');

    // Delete own pending photo removes it after mocked refresh.
    await section.getByRole('button', { name: 'Delete' }).click();
    await expect(section).not.toContainText('Your pending or rejected uploads');

    // 3. Native opaque <dialog:modal> Photo Report modal: open, Escape close,
    //    header X close, footer Close button, note maxLength cap, 409 & 201 submit.
    const reportDialog = page.getByTestId('place-photo-report-modal');
    const firstReportButton = section
      .locator('figure')
      .first()
      .getByRole('button', { name: 'Report' });

    await firstReportButton.click();
    await assertOpaqueAccessibleDialog(reportDialog, 'light');

    // Close via Escape key.
    await page.keyboard.press('Escape');
    await expect(reportDialog).not.toBeVisible();
    expect(
      await reportDialog.evaluate((el) => el.matches('dialog:modal'))
    ).toBe(false);

    // Reopen and close via header X DialogClose button.
    await firstReportButton.click();
    await assertOpaqueAccessibleDialog(reportDialog, 'light');
    await reportDialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(reportDialog).not.toBeVisible();

    // Reopen and close via footer Close button.
    await firstReportButton.click();
    await assertOpaqueAccessibleDialog(reportDialog, 'light');
    await reportDialog.getByRole('button', { name: 'Close' }).last().click();
    await expect(reportDialog).not.toBeVisible();

    // Reopen, select reason, verify 280-char cap on note, test 409 then 201.
    await firstReportButton.click();
    await assertOpaqueAccessibleDialog(reportDialog, 'light');
    await reportDialog.getByLabel('Copyright infringement').check();
    const noteField = reportDialog.getByLabel(
      'Additional note (optional, max 280 characters)'
    );
    await noteField.fill('x'.repeat(320));
    expect((await noteField.inputValue()).length).toBe(280);
    await noteField.fill(
      'Photo appears copied from another real estate portal.'
    );

    await reportDialog.getByRole('button', { name: 'Submit report' }).click();
    await expect(reportDialog.getByRole('status')).toContainText(
      'You have already reported this photo.'
    );

    await reportDialog.getByRole('button', { name: 'Submit report' }).click();
    await expect(reportDialog.getByRole('status')).toContainText(
      'Report submitted. Thank you for helping keep Rate accurate.'
    );
    expect(submittedReports.at(-1)).toEqual({
      reason: 'copyright',
      note: 'Photo appears copied from another real estate portal.',
    });

    await page.keyboard.press('Escape');
    await expect(reportDialog).not.toBeVisible();

    await assertFiveStarOnlyRatings(page, 'photo upload and report flow');
    errors.assertNoUnexpectedErrors();
  });

  test('runs Verified Owner Claim onboarding wizard, validation, DNS TXT verification, and owner photo controls', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 400,
          urlPattern: new RegExp(
            `/api/v1/rate/places/${SEEDED_PLACE_ID}/claim$`
          ),
        },
        {
          status: 422,
          urlPattern: new RegExp(
            `/api/v1/rate/places/${SEEDED_PLACE_ID}/claim$`
          ),
        },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await setLocaleCookie(page, baseURL, 'en');
    await mockPlacePhotoImageRoute(page);

    const claimState: MockClaimState = {
      place_id: SEEDED_PLACE_ID,
      has_verified_owner: false,
      is_verified_owner: false,
      website_host: SEEDED_PLACE_HOST,
      my_claim: null,
    };
    const approvedPhotos = createInitialApprovedPhotos();
    const claimSubmissions: Array<{
      verification_method?: string;
      business_email?: string;
      evidence_note?: string;
    }> = [];
    let dnsVerifyAttempts = 0;
    const ownerUploadBodies: string[] = [];
    const setPrimaryCalls: Array<{ photoId: string; is_primary?: boolean }> =
      [];

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/claim`,
      async (route) => {
        const method = route.request().method();
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: claimState }),
          });
          return;
        }

        if (method === 'POST') {
          const payload = route.request().postDataJSON() as {
            verification_method?: 'domain_email' | 'dns_txt' | 'manual_docs';
            business_email?: string;
            evidence_note?: string;
          };
          claimSubmissions.push(payload);

          if (
            payload.verification_method === 'domain_email' &&
            !payload.business_email?.endsWith(`@${SEEDED_PLACE_HOST}`)
          ) {
            await route.fulfill({
              status: 400,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'EMAIL_DOMAIN_MISMATCH',
                error: `Business email domain must match ${SEEDED_PLACE_HOST}.`,
              }),
            });
            return;
          }

          const createdClaim: MockClaimSummary = {
            id: CLAIM_DNS_ID,
            business_email: payload.business_email ?? null,
            verification_method: payload.verification_method ?? 'dns_txt',
            status: 'pending',
            created_at: '2026-12-12T07:10:00.000Z',
          };
          claimState.my_claim = createdClaim;
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                claim: createdClaim,
                ...(createdClaim.verification_method === 'dns_txt'
                  ? { dns_txt_record: MOCK_DNS_TXT_RECORD }
                  : {}),
              },
            }),
          });
          return;
        }

        if (method === 'PATCH') {
          dnsVerifyAttempts += 1;
          if (dnsVerifyAttempts === 1) {
            await route.fulfill({
              status: 422,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'DNS_TXT_NOT_VERIFIED',
                error: 'DNS TXT record not found yet',
              }),
            });
            return;
          }

          claimState.has_verified_owner = true;
          claimState.is_verified_owner = true;
          if (claimState.my_claim) {
            claimState.my_claim.status = 'verified';
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: { claim: claimState.my_claim },
            }),
          });
          return;
        }

        await route.continue();
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos`,
      async (route) => {
        const method = route.request().method();
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                photos: approvedPhotos,
                own_photo_count: approvedPhotos.length,
                my_photos: [],
              },
            }),
          });
          return;
        }

        if (method === 'POST') {
          const rawBody =
            route.request().postDataBuffer()?.toString('utf8') ?? '';
          ownerUploadBodies.push(rawBody);
          const sourceField = extractMultipartField(rawBody, 'source');
          const rightsField = extractMultipartField(rawBody, 'rights_granted');
          if (sourceField !== 'owner' || rightsField !== 'true') {
            await route.fulfill({
              status: 400,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'INVALID_UPLOAD_FIELDS',
                error: `Expected source=owner and rights_granted=true, got source=${String(sourceField)} rights_granted=${String(rightsField)}`,
              }),
            });
            return;
          }
          const ownerPhoto: PlacePhotoItem = {
            id: PHOTO_OWNER_NEW_ID,
            place_id: SEEDED_PLACE_ID,
            uploader_display_name: 'Verified Owner',
            source: 'owner',
            review_id: null,
            url: MOCK_PHOTO_PATH,
            thumb_url: MOCK_PHOTO_PATH,
            width: 1200,
            height: 900,
            status: 'approved',
            is_primary: false,
            created_at: '2026-12-12T07:20:00.000Z',
            is_own: true,
          };
          approvedPhotos.push(ownerPhoto);
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: { photo: ownerPhoto } }),
          });
          return;
        }

        await route.continue();
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos/*`,
      async (route) => {
        if (route.request().method() === 'PATCH') {
          const url = new URL(route.request().url());
          const photoId = url.pathname.split('/').pop() ?? '';
          const payload = route.request().postDataJSON() as {
            is_primary?: boolean;
          };
          setPrimaryCalls.push({ photoId, is_primary: payload.is_primary });
          for (let i = 0; i < approvedPhotos.length; i += 1) {
            const p = approvedPhotos[i]!;
            approvedPhotos[i] = { ...p, is_primary: p.id === photoId };
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                photo: approvedPhotos.find((p) => p.id === photoId),
              },
            }),
          });
          return;
        }
        await route.continue();
      }
    );

    const res = await page.goto(SEEDED_PLACE_PATH);
    expect(res?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');

    const section = page.getByTestId('place-photos-section');
    await expect(section).toBeVisible();
    const claimTrigger = page.getByTestId('place-claim-trigger');
    await expect(claimTrigger).toBeVisible();

    // 1. Open Owner Claim modal and verify opaque dark-mode native <dialog:modal>.
    await claimTrigger.click();
    const claimDialog = page.getByTestId('place-claim-modal');
    await assertOpaqueAccessibleDialog(claimDialog, 'dark');

    // Verify Escape and close buttons dismiss the modal cleanly.
    await page.keyboard.press('Escape');
    await expect(claimDialog).not.toBeVisible();

    await claimTrigger.click();
    await assertOpaqueAccessibleDialog(claimDialog, 'dark');
    await claimDialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(claimDialog).not.toBeVisible();

    await claimTrigger.click();
    await assertOpaqueAccessibleDialog(claimDialog, 'dark');

    // 2. Method selection & input validation.
    const domainEmailRadio = claimDialog.getByLabel('Domain email');
    const dnsTxtRadio = claimDialog.getByLabel('DNS TXT record');
    const manualDocsRadio = claimDialog.getByLabel('Manual documents');
    await expect(domainEmailRadio).toBeChecked();
    await expect(claimDialog).toContainText(
      `Use an email address on ${SEEDED_PLACE_HOST}.`
    );

    const emailInput = claimDialog.getByLabel('Business email');
    const noteInput = claimDialog.getByLabel(
      'Evidence note (optional, max 500 characters)'
    );
    const submitButton = page.getByTestId('place-claim-submit');

    // Empty or whitespace-only email keeps submit disabled.
    await expect(submitButton).toBeDisabled();
    await emailInput.fill('   ');
    await expect(submitButton).toBeDisabled();

    // Malformed email is blocked by native email constraint validation (zero POST sent).
    await emailInput.fill('invalid-email-format');
    await expect(submitButton).toBeEnabled();
    await submitButton.click();
    expect(
      await emailInput.evaluate(
        (el: HTMLInputElement) => el.validity.typeMismatch
      )
    ).toBe(true);
    expect(claimSubmissions.length).toBe(0);

    // Mismatched domain under domain_email triggers mocked 400 validation error.
    await emailInput.fill('owner@gmail.com');
    await submitButton.click();
    await expect(claimDialog.getByRole('status')).toContainText(
      `Business email domain must match ${SEEDED_PLACE_HOST}.`
    );
    expect(claimSubmissions.at(-1)).toEqual({
      verification_method: 'domain_email',
      business_email: 'owner@gmail.com',
    });

    // Switch to manual_docs then dns_txt and verify hint updates + 500-char cap.
    await manualDocsRadio.check();
    await expect(manualDocsRadio).toBeChecked();
    await dnsTxtRadio.check();
    await expect(dnsTxtRadio).toBeChecked();
    await expect(claimDialog).toContainText(
      `Add the generated TXT record to DNS for ${SEEDED_PLACE_HOST}.`
    );

    await noteInput.fill('n'.repeat(560));
    expect((await noteInput.inputValue()).length).toBe(500);

    // 3. Mocked successful DNS TXT claim creation (201) shows one-time TXT token.
    await emailInput.fill(`owner@${SEEDED_PLACE_HOST}`);
    await noteInput.fill('Official property management team contact.');
    await submitButton.click();

    const dnsRecordBox = page.getByTestId('place-claim-dns-record');
    await expect(dnsRecordBox).toBeVisible();
    await expect(dnsRecordBox).toContainText(MOCK_DNS_TXT_RECORD);
    await expect(claimDialog.getByRole('status')).toContainText(
      'Ownership claim submitted. Your request is now pending review.'
    );
    expect(claimSubmissions.at(-1)).toEqual({
      verification_method: 'dns_txt',
      business_email: `owner@${SEEDED_PLACE_HOST}`,
      evidence_note: 'Official property management team contact.',
    });

    // Close modal via footer Close button -> header now shows pending pill + verify DNS CTA.
    await claimDialog.getByRole('button', { name: 'Close' }).last().click();
    await expect(claimDialog).not.toBeVisible();
    await expect(page.getByTestId('place-claim-trigger')).toHaveCount(0);
    await expect(page.getByTestId('place-claim-pending-pill')).toBeVisible();

    const verifyDnsButton = page.getByTestId('place-claim-verify-dns');
    await expect(verifyDnsButton).toBeVisible();

    // 4. First DNS TXT verification returns 422 (not published yet), second returns 200.
    await verifyDnsButton.click();
    await expect(page.getByTestId('place-claim-dns-feedback')).toContainText(
      'Matching DNS TXT record was not found yet.'
    );

    await verifyDnsButton.click();
    await expect(page.getByTestId('place-claim-dns-feedback')).toContainText(
      'DNS TXT record verified! You are now the verified owner of this place.'
    );
    await expect(page.getByTestId('place-claim-verified-pill')).toBeVisible();
    await expect(page.getByTestId('place-claim-verify-dns')).toHaveCount(0);

    // 5. Verified owner unlocks immediate owner upload source and Set as primary action.
    const ownerSourceRadio = section.getByLabel(
      'Verified owner (published immediately)'
    );
    await expect(ownerSourceRadio).toBeChecked();

    await section.getByLabel('Choose photos (JPEG, PNG, WebP)').setInputFiles({
      name: 'official-cover.png',
      mimeType: 'image/png',
      buffer: ONE_BY_ONE_PNG,
    });
    await section
      .getByLabel(
        'I confirm that I hold the rights to these photos and grant Rate permission to display them publicly.'
      )
      .check();
    await section.getByRole('button', { name: 'Upload photos' }).click();

    await expect(
      section.locator('form').first().getByRole('status')
    ).toContainText('Uploaded 1 owner photo and published immediately.');
    const lastOwnerUpload = ownerUploadBodies.at(-1) ?? '';
    expect(extractMultipartField(lastOwnerUpload, 'rights_granted')).toBe(
      'true'
    );
    expect(extractMultipartField(lastOwnerUpload, 'source')).toBe('owner');
    await expect(section).toHaveAttribute('data-own-photo-count', '3');
    await expect(section).toContainText('Photo by Verified Owner');

    // Promote the newly uploaded owner photo as primary.
    const ownerFigure = section
      .locator('figure')
      .filter({ hasText: 'Photo by Verified Owner' });
    await ownerFigure.getByTestId('place-photo-set-primary').click();
    await expect(ownerFigure).toContainText('Primary');
    expect(setPrimaryCalls).toEqual([
      { photoId: PHOTO_OWNER_NEW_ID, is_primary: true },
    ]);

    await assertFiveStarOnlyRatings(page, 'dark mode owner claim flow');
    errors.assertNoUnexpectedErrors();
  });

  test('renders opaque dialogs in both dark and light modes at mobile width without overflow, and handles expired claim sessions', async ({
    page,
    baseURL,
  }) => {
    const errors = attachErrorCollectors(page, {
      allowedStatusRules: [
        {
          status: 401,
          urlPattern: new RegExp(
            `/api/v1/rate/places/${SEEDED_PLACE_ID}/claim$`
          ),
        },
      ],
    });
    await page.setViewportSize({ width: 375, height: 812 });
    await setLocaleCookie(page, baseURL, 'en');
    await mockPlacePhotoImageRoute(page);

    let expireClaimAuth = false;
    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/photos`,
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              photos: createInitialApprovedPhotos(),
              own_photo_count: 2,
              my_photos: [],
            },
          }),
        });
      }
    );

    await page.route(
      `**/api/v1/rate/places/${SEEDED_PLACE_ID}/claim`,
      async (route) => {
        if (expireClaimAuth) {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: 'Session expired',
              code: 'AUTH_REQUIRED',
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              place_id: SEEDED_PLACE_ID,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: SEEDED_PLACE_HOST,
              my_claim: null,
            },
          }),
        });
      }
    );

    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      const res = await page.goto(SEEDED_PLACE_PATH);
      expect(res?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );

      const section = page.getByTestId('place-photos-section');
      await expect(section).toBeVisible();

      // Verify Owner Claim modal surface opacity, contrast, and viewport fit.
      await page.getByTestId('place-claim-trigger').click();
      const claimDialog = page.getByTestId('place-claim-modal');
      await assertOpaqueAccessibleDialog(claimDialog, colorScheme);
      const claimBox = await claimDialog.boundingBox();
      expect(claimBox).not.toBeNull();
      expect(claimBox!.x).toBeGreaterThanOrEqual(0);
      expect(claimBox!.x + claimBox!.width).toBeLessThanOrEqual(375);
      await page.keyboard.press('Escape');
      await expect(claimDialog).not.toBeVisible();

      // Verify Photo Report modal surface opacity, contrast, and viewport fit.
      await section
        .locator('figure')
        .first()
        .getByRole('button', { name: 'Report' })
        .click();
      const reportDialog = page.getByTestId('place-photo-report-modal');
      await assertOpaqueAccessibleDialog(reportDialog, colorScheme);
      const reportBox = await reportDialog.boundingBox();
      expect(reportBox).not.toBeNull();
      expect(reportBox!.x).toBeGreaterThanOrEqual(0);
      expect(reportBox!.x + reportBox!.width).toBeLessThanOrEqual(375);
      await page.keyboard.press('Escape');
      await expect(reportDialog).not.toBeVisible();

      await assertFiveStarOnlyRatings(
        page,
        `mobile ${colorScheme} place dialogs`
      );
    }

    // Expired auth session (GET /claim -> 401) shows sign-in notice and hides claim trigger.
    expireClaimAuth = true;
    await page.emulateMedia({ colorScheme: 'dark' });
    expect((await page.goto(SEEDED_PLACE_PATH))?.status()).toBe(200);
    const expiredBanner = page.getByTestId('place-claim-auth-expired');
    await expect(expiredBanner).toBeVisible();
    const expiredSignInLink = expiredBanner.getByRole('link', {
      name: 'Sign in',
    });
    await expect(expiredSignInLink).toBeVisible();
    await expect(expiredSignInLink).toHaveAttribute('href', '/login');
    await expect(page.getByTestId('place-claim-trigger')).toHaveCount(0);

    errors.assertNoUnexpectedErrors();
  });
});
