import { expect, test } from '@playwright/test';

/**
 * Enforced Content-Security-Policy regression suite (DOS/Rate#3793).
 *
 * Verifies across all key public routes (both cached ISR pages and per-request
 * dynamic pages) that:
 * 1. The enforced `Content-Security-Policy` header is served (not Report-Only)
 *    with all expected security directives intact.
 * 2. Navigating and hydrating raises ZERO `securitypolicyviolation` events
 *    across every directive (`script-src`, `style-src`, `img-src`, `font-src`,
 *    `connect-src`, `frame-src`, `worker-src`, `manifest-src`, `base-uri`,
 *    `form-action`, `object-src`).
 * 3. Positive controls prove the browser actually enforces the header:
 *    - injected inline scripts without a nonce are blocked on dynamic pages,
 *    - injected inline event-handler attributes (`script-src-attr 'none'`) are
 *      blocked on cached pages (cross-origin script blocking is covered in
 *      `e2e/security-headers.spec.ts`),
 *    - client-side soft navigation between dynamic and cached routes raises
 *      zero violations.
 */

const CACHED_PUBLIC_ROUTES = [
  '/',
  '/categories',
  '/compare',
  '/deals',
  '/leaderboard',
  '/merchants',
] as const;

const DYNAMIC_PUBLIC_ROUTES = [
  '/smartphones',
  '/businesses',
  '/inspect',
] as const;

const ALL_PUBLIC_ROUTES: ReadonlyArray<{ path: string; cached: boolean }> = [
  ...CACHED_PUBLIC_ROUTES.map((path) => ({ path, cached: true })),
  ...DYNAMIC_PUBLIC_ROUTES.map((path) => ({ path, cached: false })),
];

const COMMON_REQUIRED_DIRECTIVES = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
] as const;

type CapturedViolation = {
  disposition: string;
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
  sourceFile: string;
};

for (const { path, cached } of ALL_PUBLIC_ROUTES) {
  test(`enforced CSP on ${path} (${cached ? 'cached' : 'dynamic'}) has zero violations`, async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) {
        consoleErrors.push(msg.text());
      }
    });

    await page.addInitScript(() => {
      (
        window as unknown as { __cspViolations: CapturedViolation[] }
      ).__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        (
          window as unknown as { __cspViolations: CapturedViolation[] }
        ).__cspViolations.push({
          disposition: e.disposition,
          violatedDirective: e.violatedDirective,
          effectiveDirective: e.effectiveDirective,
          blockedURI: e.blockedURI,
          sourceFile: e.sourceFile,
        });
      });
    });

    const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
    expect(res?.status(), `${path} HTTP status`).toBe(200);

    const headers = res?.headers() ?? {};
    const policy = headers['content-security-policy'] ?? '';
    expect(policy, `${path} enforces Content-Security-Policy`).toBeTruthy();
    expect(
      headers['content-security-policy-report-only'],
      `${path} does not serve report-only header in enforce mode`
    ).toBeUndefined();

    for (const directive of COMMON_REQUIRED_DIRECTIVES) {
      expect(policy, `${path} includes ${directive}`).toContain(directive);
    }
    expect(
      policy,
      `${path} never allows unsafe-eval in production`
    ).not.toContain("'unsafe-eval'");
    expect(policy, `${path} never uses wildcard script-src`).not.toMatch(
      /script-src [^;]*\*/
    );

    if (cached) {
      expect(policy, `${path} cached script-src`).toContain(
        "script-src 'self' 'unsafe-inline'; script-src-attr 'none';"
      );
      expect(policy, `${path} cached has no nonce`).not.toMatch(
        /nonce-|strict-dynamic/
      );
    } else {
      expect(policy, `${path} dynamic strict nonce script-src`).toMatch(
        /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+' 'strict-dynamic';/
      );
      expect(
        policy,
        `${path} dynamic never allows unsafe-inline scripts`
      ).not.toMatch(/script-src [^;]*'unsafe-inline'/);
    }

    await page.waitForLoadState('networkidle');
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', /.+/);

    const violations = await page.evaluate(
      () =>
        (window as unknown as { __cspViolations: CapturedViolation[] })
          .__cspViolations
    );
    expect(
      violations,
      `${path} raised CSP violations: ${JSON.stringify(violations)}`
    ).toEqual([]);
    expect(
      consoleErrors,
      `${path} logged CSP console errors: ${JSON.stringify(consoleErrors)}`
    ).toEqual([]);
  });
}

test('dynamic page enforced CSP blocks injected inline script without nonce', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (
      window as unknown as {
        __injectedViolations: CapturedViolation[];
        __inlineInjectedRan?: boolean;
      }
    ).__injectedViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      (
        window as unknown as { __injectedViolations: CapturedViolation[] }
      ).__injectedViolations.push({
        disposition: e.disposition,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        blockedURI: e.blockedURI,
        sourceFile: e.sourceFile,
      });
    });
  });

  // Intercept the real server response (preserving the real enforced CSP header
  // and per-request nonce) and inject an unnonced inline <script> into the HTML
  // body to simulate a real XSS payload.
  await page.route('**/inspect', async (route) => {
    if (route.request().resourceType() !== 'document') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const html = await response.text();
    const injectedHtml = html.replace(
      '</body>',
      '<script>window.__inlineInjectedRan = true;</script></body>'
    );
    expect(injectedHtml).not.toBe(html);
    await route.fulfill({ response, body: injectedHtml });
  });

  const res = await page.goto('/inspect', { waitUntil: 'networkidle' });
  expect(res?.status()).toBe(200);

  const outcome = await page.evaluate(() => ({
    ran: Boolean(
      (window as unknown as { __inlineInjectedRan?: boolean })
        .__inlineInjectedRan
    ),
    violations: (
      window as unknown as { __injectedViolations: CapturedViolation[] }
    ).__injectedViolations,
  }));

  expect(outcome.ran).toBe(false);
  expect(
    outcome.violations.some(
      (v) =>
        v.disposition === 'enforce' &&
        v.effectiveDirective === 'script-src-elem' &&
        v.blockedURI === 'inline'
    ),
    `expected enforced inline script block, got: ${JSON.stringify(outcome.violations)}`
  ).toBe(true);
});

test('cached page enforced CSP blocks inline event-handler attribute via script-src-attr none', async ({
  page,
}) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const result = await page.evaluate(
    () =>
      new Promise<{
        disposition: string;
        directive: string;
        ran: boolean;
      }>((resolve) => {
        const w = window as unknown as { __attrInjectedRan?: boolean };
        w.__attrInjectedRan = false;
        let settled = false;
        const finish = (outcome: {
          disposition: string;
          directive: string;
          ran: boolean;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };
        // CSP3 queues `securitypolicyviolation` asynchronously; fail fast after
        // 2s instead of hanging until Playwright's full test timeout on regression.
        const timer = setTimeout(() => {
          finish({
            disposition: 'none',
            directive: 'none',
            ran: Boolean(w.__attrInjectedRan),
          });
        }, 2000);
        document.addEventListener(
          'securitypolicyviolation',
          (e) => {
            finish({
              disposition: e.disposition,
              directive: e.effectiveDirective,
              ran: Boolean(w.__attrInjectedRan),
            });
          },
          { once: true }
        );
        const btn = document.createElement('button');
        btn.setAttribute('onclick', 'window.__attrInjectedRan = true');
        document.body.appendChild(btn);
        btn.click();
      })
  );
  expect(result.disposition).toBe('enforce');
  expect(result.directive).toBe('script-src-attr');
  expect(result.ran).toBe(false);
});

test('enforced CSP allows client-side navigation across dynamic and cached routes with zero violations', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (/content security policy/i.test(msg.text())) {
      consoleErrors.push(msg.text());
    }
  });

  await page.addInitScript(() => {
    (
      window as unknown as { __cspViolations: CapturedViolation[] }
    ).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      (
        window as unknown as { __cspViolations: CapturedViolation[] }
      ).__cspViolations.push({
        disposition: e.disposition,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        blockedURI: e.blockedURI,
        sourceFile: e.sourceFile,
      });
    });
  });

  const res = await page.goto('/smartphones', {
    waitUntil: 'domcontentloaded',
  });
  expect(res?.status()).toBe(200);
  await page.waitForLoadState('networkidle');

  // Set a window sentinel so a fallback hard reload would fail the assertion
  // instead of silently clearing __cspViolations.
  await page.evaluate(() => {
    (window as unknown as { __cspNavMarker?: string }).__cspNavMarker = 'kept';
  });

  const homeLink = page.locator('header a[href="/"]').first();
  await expect(homeLink).toBeVisible();
  await homeLink.click();
  await page.waitForURL((url) => url.pathname === '/');
  await page.waitForLoadState('networkidle');

  const navState = await page.evaluate(() => ({
    marker: (window as unknown as { __cspNavMarker?: string }).__cspNavMarker,
    violations: (window as unknown as { __cspViolations: CapturedViolation[] })
      .__cspViolations,
  }));
  expect(navState.marker).toBe('kept');
  expect(navState.violations).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
