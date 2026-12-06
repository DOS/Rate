import { expect, test } from '@playwright/test';

// Response security headers from next.config.mjs (DOS/Rate#424): pages and
// API routes alike, and no X-Powered-By. The static policy is a header on API
// routes and a <meta> tag on pages (DOS/Rate#1345).
const PATHS = ['/', '/smartphones/iphone-16-pro-max-256gb', '/api/health'];

for (const path of PATHS) {
  test(`security headers on ${path}`, async ({ request }) => {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    const headers = res.headers();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['strict-transport-security']).toContain('max-age=63072000');
    const directives = [
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ];
    // The enforced script policy rides in the page's <meta> tag (#1323).
    const pageDirectives = [
      ...directives,
      "script-src 'self' 'unsafe-inline'",
      "worker-src 'self' blob:",
    ];
    if (path.startsWith('/api/')) {
      const csp = headers['content-security-policy'] ?? '';
      for (const directive of ["frame-ancestors 'self'", ...directives]) {
        expect(csp).toContain(directive);
      }
    } else {
      // A page carries no enforcing policy header, which would hide the
      // report-only nonce from Next.js; the static policy is in a <meta> tag
      // and X-Frame-Options stops framing (DOS/Rate#1345).
      expect(headers['content-security-policy']).toBeUndefined();
      const html = await res.text();
      const meta = html.match(
        /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/
      );
      for (const directive of pageDirectives) {
        expect(meta?.[1]?.replace(/&#x27;/g, "'")).toContain(directive);
      }
    }
    expect(headers['x-powered-by']).toBeUndefined();
  });
}

// The report-only nonce reaches the render of a page rendered per request:
// every nonced script carries the nonce of its own response, and the next
// request gets another one (DOS/Rate#1345). Cached (ISR) pages have no nonce, so
// they get a policy without one (below, DOS/Rate#1348). The category page (force-dynamic, #491) is covered
// too (DOS/Rate#1427). The live cause of #1345 (Vercel copying config
// headers onto the request) does not exist under `next start`, so this
// checks the hand-off, not that cause.
for (const path of ['/inspect', '/smartphones', '/login']) {
  test(`csp nonce on ${path} matches its header`, async ({ request }) => {
    const seen = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const res = await request.get(path);
      expect(res.status()).toBe(200);
      const policy = res.headers()['content-security-policy-report-only'] ?? '';
      const nonce = policy.match(/script-src [^;]*'nonce-([^']+)'/)?.[1];
      expect(nonce).toBeTruthy();
      // The measured inline-script policy rides in the same header, after the
      // nonce one, so the nonce above is still the first script-src
      // (DOS/Rate#1323).
      expect(policy.split(', ')).toHaveLength(2);
      expect(res.headers()['reporting-endpoints']).toBe(
        'csp="/api/csp-report", csp-inline="/api/csp-report?policy=inline"'
      );
      expect(policy).toMatch(
        /, script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; report-uri \/api\/csp-report\?policy=inline; report-to csp-inline$/
      );
      const html = await res.text();
      const attrs = [...html.matchAll(/<script[^>]* nonce="([^"]+)"/g)].map(
        (m) => m[1]
      );
      expect(attrs.length).toBeGreaterThan(0);
      expect(new Set(attrs)).toEqual(new Set([nonce]));
      seen.add(nonce!);
    }
    expect(seen.size).toBe(2);
  });
}

// DOS/Rate#1348: a cached (ISR) page is rendered once, so its HTML has no nonce. Its
// report-only policy asks for none, and its scripts raise no report-only
// script-src violation either (they used to raise 56 to 79 per view).
for (const path of [
  '/',
  '/about-us',
  '/smartphones/iphone-16-pro-max-256gb',
  '/merchants/11111111-1111-4111-8111-111111111112',
]) {
  test(`cached ${path} has a policy its HTML satisfies`, async ({
    page,
    request,
  }) => {
    const res = await request.get(path);
    const policy = res.headers()['content-security-policy-report-only'] ?? '';
    expect(policy).toMatch(
      /^default-src 'self'; script-src 'self' 'unsafe-inline'; /
    );
    expect(policy).not.toMatch(/nonce-|strict-dynamic/);
    // Inline scripts are allowed, event-handler attributes are not.
    expect(policy).toContain(
      "script-src 'self' 'unsafe-inline'; script-src-attr 'none'; "
    );
    expect(await res.text()).not.toMatch(/<script[^>]* nonce="/);

    await page.addInitScript(() => {
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        if (!e.violatedDirective.startsWith('script-src')) return;
        (window as unknown as { __csp: string[] }).__csp.push(
          `${e.disposition} ${e.violatedDirective} ${e.blockedURI}`
        );
      });
    });
    expect((await page.goto(path))?.status()).toBe(200);
    await page.waitForLoadState('networkidle');
    const events = await page.evaluate(
      () => (window as unknown as { __csp: string[] }).__csp
    );
    expect(events).toEqual([]);
  });
}

// The enforced <meta> policy (script-src 'self' 'unsafe-inline') must not block
// anything the pages need: the home page (ISR), a product page (ISR) and a
// merchant page (ISR) run their scripts and hydrate with no violation, in the
// DOM event and in the console (DOS/Rate#1323).
const PAGES = [
  '/',
  '/smartphones/iphone-16-pro-max-256gb',
  '/merchants/11111111-1111-4111-8111-111111111112',
];
for (const path of PAGES) {
  test(`no csp violation on ${path}`, async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (m) => {
      // A report-only policy logs lines for a violation ("The policy is report-only, so the violation has been
      // logged"); only the enforced policy counts here.
      if (
        /content security policy/i.test(m.text()) &&
        !/report-only|\[Report Only\]/i.test(m.text())
      ) {
        consoleErrors.push(m.text());
      }
    });
    await page.addInitScript(() => {
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        if (e.disposition !== 'enforce') return;
        (window as unknown as { __csp: string[] }).__csp.push(
          `${e.violatedDirective} ${e.blockedURI}`
        );
      });
    });
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await page.waitForLoadState('networkidle');
    // The inline theme script ran (hydration itself is covered by other specs).
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', /.+/);
    const events = await page.evaluate(
      () => (window as unknown as { __csp: string[] }).__csp
    );
    expect(events).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
}

// Positive control: the meta policy is really enforced. A script from another
// host injected into the page raises an enforced violation and never runs;
// without this, a meta the browser ignored would pass the checks above.
test('the page meta csp blocks a script from another host', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(
    () =>
      new Promise<{ blocked: string; directive: string; ran: boolean }>(
        (resolve) => {
          const w = window as unknown as { __ran?: boolean };
          document.addEventListener('securitypolicyviolation', (e) => {
            if (e.disposition === 'enforce') {
              resolve({
                blocked: e.blockedURI,
                directive: e.effectiveDirective,
                ran: !!w.__ran,
              });
            }
          });
          const s = document.createElement('script');
          s.src = 'https://csp-control.invalid/x.js';
          document.body.appendChild(s);
        }
      )
  );
  expect(result.directive).toBe('script-src-elem');
  expect(result.blocked).toContain('csp-control.invalid');
  expect(result.ran).toBe(false);
});
