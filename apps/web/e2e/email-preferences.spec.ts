import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const PREFERENCES_API = '**/api/v1/rate/email/preferences';

test.describe('Email preferences page and navigation entry points (DOS/Rate#4463)', () => {
  test('renders signed-out 401 state with sign-in CTA and DOS.ID separation note', async ({
    page,
  }) => {
    await page.route(PREFERENCES_API, async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized' }),
      });
    });

    const response = await page.goto('/en/email/preferences');
    expect(response?.status()).toBe(200);

    await expect(
      page.getByRole('heading', { name: 'Sign in to manage email preferences' })
    ).toBeVisible();
    const signInLink = page.getByRole('link', { name: 'Sign in to Rate.vn' });
    await expect(signInLink).toBeVisible();
    await expect(signInLink).toHaveAttribute(
      'href',
      /\/login\?callbackUrl=(?:\/email\/preferences|%2Femail%2Fpreferences)/
    );
    await expect(
      page.getByTestId('email-preferences-dosid-note')
    ).toContainText('no-reply@dos.me');
  });

  test('toggles marketing preference via mocked GET and PATCH and handles 429 and 503 feedback', async ({
    page,
  }) => {
    let marketingOptIn = true;
    let patchCount = 0;

    await page.route(PREFERENCES_API, async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            schemaReady: true,
            preferences: {
              marketingOptIn,
              marketingUnsubscribedAt: marketingOptIn
                ? null
                : '2026-12-19T10:00:00.000Z',
              updatedAt: '2026-12-19T10:00:00.000Z',
            },
            onboardingEmail: {
              status: 'sent',
              locale: 'en',
              sentAt: '2026-12-18T09:30:00.000Z',
              updatedAt: '2026-12-18T09:30:05.000Z',
            },
            activePriceAlerts: 2,
          }),
        });
        return;
      }

      if (method === 'PATCH') {
        patchCount += 1;
        const body = route.request().postDataJSON() as {
          marketingOptIn?: boolean;
        };
        if (patchCount === 1) {
          expect(body).toEqual({ marketingOptIn: false });
          marketingOptIn = false;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              schemaReady: true,
              persistedVia: 'rpc',
              preferences: {
                marketingOptIn: false,
                marketingUnsubscribedAt: '2026-12-19T12:00:00.000Z',
                updatedAt: '2026-12-19T12:00:00.000Z',
              },
            }),
          });
          return;
        }
        if (patchCount === 2) {
          expect(body).toEqual({ marketingOptIn: true });
          await route.fulfill({
            status: 429,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Rate limit exceeded' }),
          });
          return;
        }
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            code: 'SCHEMA_NOT_READY',
            schemaReady: false,
            error: 'Email preference updates are temporarily unavailable.',
          }),
        });
        return;
      }

      await route.continue();
    });

    await page.goto('/en/email/preferences');

    const toggle = page.getByRole('switch');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.getByTestId('email-preferences-onboarding')
    ).toContainText('Sent');
    await expect(page.getByTestId('email-preferences-watchlist')).toContainText(
      '2 active price alerts'
    );
    await expect(
      page.getByTestId('email-preferences-dosid-note')
    ).toContainText('no-reply@dos.me');

    // 1. Successful opt-out PATCH.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('email-preferences-feedback')).toContainText(
      'unsubscribed'
    );

    // 2. Rate-limited (429) PATCH keeps toggle state and displays warning.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('email-preferences-feedback')).toContainText(
      'Too many updates'
    );

    // 3. Rollout unavailable (503 SCHEMA_NOT_READY) keeps toggle state and shows rollout notice.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(
      page.getByTestId('email-preferences-rollout-banner')
    ).toBeVisible();
    await expect(page.getByTestId('email-preferences-feedback')).toContainText(
      'temporarily unavailable'
    );
  });

  test('renders calm rollout unavailable state with one-way opt-out when schemaReady is false and marketingOptIn is null', async ({
    page,
  }) => {
    let patchBody: unknown = null;

    await page.route(PREFERENCES_API, async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            schemaReady: false,
            preferences: {
              marketingOptIn: null,
              marketingUnsubscribedAt: null,
              updatedAt: null,
            },
            onboardingEmail: null,
            activePriceAlerts: 0,
          }),
        });
        return;
      }

      if (method === 'PATCH') {
        patchBody = route.request().postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            schemaReady: false,
            persistedVia: 'webhook',
            preferences: {
              marketingOptIn: false,
              marketingUnsubscribedAt: '2026-12-20T01:45:00.000Z',
              updatedAt: '2026-12-20T01:45:00.000Z',
            },
          }),
        });
        return;
      }

      await route.continue();
    });

    await page.goto('/email/preferences');
    await expect(
      page.getByTestId('email-preferences-rollout-banner')
    ).toBeVisible();
    await expect(
      page.getByTestId('email-preferences-marketing-status')
    ).toContainText('Chưa rõ trạng thái');
    await expect(
      page.getByTestId('email-preferences-marketing-unknown-note')
    ).toBeVisible();
    await expect(page.getByRole('switch')).toHaveCount(0);

    const optOutBtn = page.getByTestId('email-preferences-opt-out-button');
    await expect(optOutBtn).toBeVisible();
    await expect(optOutBtn).toContainText('Hủy nhận email');

    await expect(page.getByTestId('email-preferences-watchlist')).toContainText(
      'Chưa có cảnh báo giá nào đang bật'
    );

    // Clicking the explicit one-way opt-out button sends PATCH { marketingOptIn: false }
    // and transitions cleanly to the unsubscribed state.
    await optOutBtn.click();
    expect(patchBody).toEqual({ marketingOptIn: false });
    await expect(
      page.getByTestId('email-preferences-marketing-status')
    ).toContainText('Đã tắt');
    await expect(page.getByRole('switch')).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(page.getByTestId('email-preferences-feedback')).toContainText(
      'Đã lưu'
    );
  });

  test('wires navigation entry points from /email/unsubscribed and /watchlist', async ({
    page,
  }) => {
    await page.route(PREFERENCES_API, async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized' }),
      });
    });

    await page.goto('/en/email/unsubscribed?status=confirmed');
    const unsubPrefsLink = page.getByRole('link', {
      name: 'Manage email preferences',
    });
    await expect(unsubPrefsLink).toBeVisible();
    await unsubPrefsLink.click();
    await expect(page).toHaveURL(/\/email\/preferences$/);
    await expect(
      page.getByRole('heading', { name: 'Sign in to manage email preferences' })
    ).toBeVisible();

    await page.goto('/email/unsubscribed?status=confirmed&lang=cs');
    await expect(
      page.getByRole('link', { name: 'Spravovat nastavení e-mailů' })
    ).toBeVisible();

    await page.goto('/en/watchlist');
    const watchlistPrefsLink = page.getByRole('link', {
      name: 'Email settings',
    });
    await expect(watchlistPrefsLink).toBeVisible();
    await watchlistPrefsLink.click();
    await expect(page).toHaveURL(/\/email\/preferences$/);
    await expect(
      page.getByRole('heading', { name: 'Sign in to manage email preferences' })
    ).toBeVisible();
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`meets WCAG 2.1 AA contrast and 390px zero horizontal overflow in ${colorScheme} mode`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme });

      await page.route(PREFERENCES_API, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            schemaReady: false,
            preferences: {
              marketingOptIn: null,
              marketingUnsubscribedAt: null,
              updatedAt: null,
            },
            onboardingEmail: {
              status: 'sent',
              locale: 'vi',
              sentAt: '2026-12-18T08:00:00.000Z',
              updatedAt: '2026-12-18T08:00:05.000Z',
            },
            activePriceAlerts: 3,
          }),
        });
      });

      const response = await page.goto('/email/preferences');
      expect(response?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      await expect(
        page.getByTestId('email-preferences-opt-out-button')
      ).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      const scrollWidth = await page.evaluate(
        () => document.documentElement.scrollWidth
      );
      expect(scrollWidth).toBeLessThanOrEqual(390);

      const { violations } = await new AxeBuilder({ page })
        .include('main')
        .withRules(['color-contrast'])
        .analyze();
      expect(
        violations.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => ({
            html: n.html,
            summary: n.failureSummary,
          })),
        }))
      ).toEqual([]);
    });
  }
});
