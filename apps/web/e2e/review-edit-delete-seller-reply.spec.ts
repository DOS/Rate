import { expect, test } from '@playwright/test';

const PRODUCT = '/smartphones/e2e-review-reply-phone';
const OWNED_REVIEW_ID = '44444444-4444-4444-8444-444444441941';
const CRAWLED_REVIEW_ID = '44444444-4444-4444-8444-444444441942';

const LOCALE_LABELS = {
  vi: {
    edited: 'Đã chỉnh sửa',
    sellerReplyHeading: 'Phản hồi từ người bán',
  },
  en: {
    edited: 'Edited',
    sellerReplyHeading: 'Seller reply',
  },
  cs: {
    edited: 'Upraveno',
    sellerReplyHeading: 'Odpověď prodejce',
  },
} as const;

for (const [locale, labels] of Object.entries(LOCALE_LABELS)) {
  test(`renders edited badge and seller reply in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    expect((await page.goto(PRODUCT))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);

    await expect(page.getByTestId('review-edited-badge')).toHaveText(
      labels.edited
    );
    const replyBlock = page.getByTestId('review-seller-reply');
    await expect(replyBlock).toBeVisible();
    await expect(replyBlock).toContainText(labels.sellerReplyHeading);
    await expect(replyBlock).toContainText(
      'Cảm ơn anh đã tin tưởng ủng hộ shop ạ! Chúc anh trải nghiệm tốt.'
    );
    await expect(page.getByTestId('review-seller-reply-date')).toBeVisible();

    // Signed-out visitors never see edit or delete buttons.
    await expect(page.getByTestId('review-edit-btn')).toHaveCount(0);
    await expect(page.getByTestId('review-delete-btn')).toHaveCount(0);

    if (locale !== 'vi') {
      const text = await page.locator('#jreviews-section').innerText();
      expect(text).not.toContain(LOCALE_LABELS.vi.edited);
      expect(text).not.toContain(LOCALE_LABELS.vi.sellerReplyHeading);
    }
  });
}

test('signed-in author can inline edit and delete own community review', async ({
  page,
  baseURL,
}) => {
  const b64url = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = [
    b64url({ alg: 'HS256', typ: 'JWT' }),
    b64url({
      sub: '11111111-2222-4333-8444-555555555555',
      role: 'authenticated',
      email: 'author@rate.test',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    'e2e-sig',
  ].join('.');
  const sessionCookie = JSON.stringify({
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'e2e-refresh',
    user: {
      id: '11111111-2222-4333-8444-555555555555',
      email: 'author@rate.test',
      aud: 'authenticated',
      role: 'authenticated',
    },
  });

  // Derive the sb-<ref>-auth-token cookie name from the built Supabase host.
  await page.route('**/api/v1/rate/reviews/my-values', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, values: [] }),
    });
  });

  const myIdsPayloads: string[][] = [];
  await page.route('**/api/v1/rate/reviews/my-ids', async (route) => {
    const reqBody = route.request().postDataJSON() as { ids?: string[] };
    const ids = Array.isArray(reqBody?.ids) ? reqBody.ids : [];
    myIdsPayloads.push(ids);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        ids: ids.includes(OWNED_REVIEW_ID) ? [OWNED_REVIEW_ID] : [],
      }),
    });
  });

  let patchPayload: Record<string, unknown> | null = null;
  await page.route(
    `**/api/v1/rate/reviews/${OWNED_REVIEW_ID}`,
    async (route) => {
      const method = route.request().method();
      if (method === 'PATCH') {
        patchPayload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            mode: 'supabase_rpc',
            review: {
              id: OWNED_REVIEW_ID,
              author_name: 'Hải Đăng',
              rating_star: 5,
              rating_exact: 4.5,
              comment:
                patchPayload.comment ||
                patchPayload.verdict ||
                'Updated comment',
              variation: patchPayload.variation || null,
              created_at: '2026-11-19T08:00:00Z',
              edited_at: '2026-11-29T09:00:00Z',
              origin: 'community',
              reviewer_type: 'user',
              upvotes: 0,
              downvotes: 0,
              report_count: 0,
              helpfulness_weight: 0,
              include_in_rating: false,
              criteria_ratings: patchPayload.criteriaRatings ?? {},
              criteria_version: 1,
              verdict: 'unanalyzed',
              fake_probability: null,
              flag_category: 'authentic',
              reason: 'Pending moderation',
              signals: { source: 'rate_community_jreviews' },
              images: [],
              writer_verdict: String(patchPayload.verdict ?? ''),
              writer_pros: Array.isArray(patchPayload.pros)
                ? patchPayload.pros
                : [],
              writer_cons: Array.isArray(patchPayload.cons)
                ? patchPayload.cons
                : [],
            },
          }),
        });
        return;
      }
      if (method === 'DELETE') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            mode: 'supabase_rpc',
            id: OWNED_REVIEW_ID,
            masterProductId: '22222222-2222-4222-8222-222222221941',
          }),
        });
        return;
      }
      await route.continue();
    }
  );

  await page.context().addCookies([
    { name: 'NEXT_LOCALE', value: 'en', url: baseURL ?? '' },
    {
      name: 'sb-127-auth-token',
      value: sessionCookie,
      url: baseURL ?? '',
    },
  ]);

  await page.goto(PRODUCT);
  await expect(page.getByTestId('review-edit-btn')).toHaveCount(1);
  await expect(page.getByTestId('review-delete-btn')).toHaveCount(1);
  expect(myIdsPayloads.length).toBeGreaterThanOrEqual(1);
  expect(myIdsPayloads[0]).toContain(OWNED_REVIEW_ID);
  expect(myIdsPayloads[0]).toContain(CRAWLED_REVIEW_ID);

  // Open inline v2 edit form and update verdict.
  await page.getByTestId('review-edit-btn').click();
  const editForm = page.getByTestId('review-edit-form-v2');
  await expect(editForm).toBeVisible();
  const verdictInput = editForm.locator('textarea').first();
  await verdictInput.fill(
    'Updated verdict: battery lasts all day and screen is super bright.'
  );
  await page.getByTestId('review-edit-submit-btn').click();

  await expect(page.getByTestId('review-mutation-success')).toContainText(
    'Review updated.'
  );
  await expect(page.locator('#jreviews-section')).toContainText(
    'Updated verdict: battery lasts all day and screen is super bright.'
  );
  expect(patchPayload).not.toBeNull();

  // Delete flow: cancel preserves the review; confirm removes it.
  await page.getByTestId('review-delete-btn').click();
  await expect(page.getByTestId('review-delete-confirm-box')).toBeVisible();
  await page.getByTestId('review-delete-cancel-btn').click();
  await expect(page.getByTestId('review-delete-confirm-box')).toHaveCount(0);
  await expect(page.getByTestId('review-edit-btn')).toHaveCount(1);

  await page.getByTestId('review-delete-btn').click();
  await page.getByTestId('review-delete-confirm-btn').click();
  await expect(page.getByTestId('review-mutation-success')).toContainText(
    'Your review has been deleted.'
  );
  await expect(page.getByTestId('review-edit-btn')).toHaveCount(0);
  await expect(page.getByTestId('review-delete-btn')).toHaveCount(0);
});
