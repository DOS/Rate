import { expect, test } from '@playwright/test';

// DOS/Rate#7113: deterministic E2E coverage for the AI Assistant ("Hỏi Rate AI")
// sidebar composer flow: focus management on open, transient failure recovery
// with Retry preserving the user prompt, and SSE streamed answer rendering with
// zero external LLM calls.

const PROMPT_TEXT = 'Compare iPhone 16 Pro Max battery life';
const STREAM_PART_1 = 'iPhone 16 Pro Max ';
const STREAM_PART_2 = 'holds ★ 4.5 on Rate with strong all-day battery life.';
const EXPECTED_REPLY = `${STREAM_PART_1}${STREAM_PART_2}`;

// Score on a 10-point scale (not a date like 31/10/2026).
const TEN_POINT_TEXT =
  /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point|thang 10/i;

function buildSsePayload(): string {
  return [
    'event: session.status_running',
    `data: ${JSON.stringify({ type: 'session.status_running', runId: 'run-e2e-7113' })}`,
    '',
    'event: agent.message_delta',
    `data: ${JSON.stringify({ type: 'agent.message_delta', delta: STREAM_PART_1 })}`,
    '',
    'event: agent.message_delta',
    `data: ${JSON.stringify({ type: 'agent.message_delta', delta: STREAM_PART_2 })}`,
    '',
    'event: session.status_idle',
    `data: ${JSON.stringify({ type: 'session.status_idle' })}`,
    '',
    '',
  ].join('\n');
}

function isExpectedMocked500ConsoleError(text: string, url: string): boolean {
  if (!text.includes('Failed to load resource') || !text.includes('500')) {
    return false;
  }
  try {
    return new URL(url).pathname === '/api/v1/rate/assistant/messages';
  } catch {
    return false;
  }
}

test('AI Assistant drawer focuses composer, recovers via Retry preserving prompt, and streams reply', async ({
  page,
  baseURL,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let expectedMocked500Count = 0;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (isExpectedMocked500ConsoleError(text, msg.location().url)) {
        expectedMocked500Count += 1;
        if (expectedMocked500Count <= 1) {
          return;
        }
      }
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  let sessionCalls = 0;
  let messageCalls = 0;

  await page.route('**/api/v1/rate/assistant/sessions*', async (route) => {
    if (route.request().method() === 'POST') {
      sessionCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          sessionId: 'sess-e2e-7113',
          tier: 'guest',
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, events: [] }),
    });
  });

  await page.route('**/api/v1/rate/assistant/interrupt', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.route('**/api/v1/rate/assistant/messages', async (route) => {
    messageCalls += 1;
    const body = route.request().postDataJSON() as {
      sessionId?: string;
      message?: string;
    };
    expect(body.sessionId).toBe('sess-e2e-7113');
    expect(body.message).toBe(PROMPT_TEXT);

    if (messageCalls === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Simulated transient assistant failure',
          },
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream; charset=utf-8',
      headers: {
        'Cache-Control': 'no-cache',
      },
      body: buildSsePayload(),
    });
  });

  await page.context().addCookies([
    {
      name: 'NEXT_LOCALE',
      value: 'vi',
      url: baseURL ?? 'http://localhost:3100',
    },
  ]);

  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.goto('/'))?.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute(
    'data-nav-progress-ready',
    '1'
  );

  // Open the "Hỏi Rate AI" sidebar (retry click until React hydrates).
  const trigger = page
    .locator('[data-testid="assistant-trigger-btn"]:visible')
    .first();
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText('Hỏi Rate AI');

  const sidebar = page.getByTestId('assistant-sidebar');
  await expect(async () => {
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(sidebar).toBeVisible();

  const composer = sidebar.locator('textarea');
  await expect(composer).toBeVisible();
  await expect(composer).toBeEditable();
  await expect(composer).toBeFocused();

  // First submit hits a transient 500 -> error banner and Retry button appear,
  // and the user's prompt text is preserved in the composer.
  await composer.fill(PROMPT_TEXT);
  const sendBtn = page.getByTestId('assistant-send-btn');
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();

  const errorBanner = page.getByTestId('assistant-error');
  const retryBtn = page.getByTestId('assistant-retry-btn');
  await expect(errorBanner).toBeVisible();
  await expect(retryBtn).toBeVisible();
  await expect(composer).toHaveValue(PROMPT_TEXT);
  expect(sessionCalls).toBe(1);
  expect(messageCalls).toBe(1);

  // Retry succeeds with a streamed SSE response.
  await retryBtn.click();

  const messageLog = sidebar.locator('[role="log"]');
  await expect(messageLog).toContainText(PROMPT_TEXT);
  await expect(messageLog).toContainText(EXPECTED_REPLY);
  await expect(errorBanner).toHaveCount(0);
  await expect(retryBtn).toHaveCount(0);
  expect(sessionCalls).toBe(1);
  expect(messageCalls).toBe(2);

  // Ratings (if any) stay strictly on the 5-star scale (zero /10 text).
  const sidebarText = await sidebar.innerText();
  expect(sidebarText).not.toMatch(TEN_POINT_TEXT);

  // Composer is re-enabled and refocused after streaming completes.
  await expect(composer).toBeEditable();
  await expect(composer).not.toHaveAttribute('aria-disabled', 'true');
  await expect(composer).toBeFocused();
  await expect(page.getByTestId('assistant-stop-btn')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
