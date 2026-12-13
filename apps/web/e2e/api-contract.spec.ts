import { expect, test } from '@playwright/test';

// /compare tells an unknown slug apart from a product the same-category lock
// dropped (DOS/Rate#1364).
test('compare API lists unknown slugs apart from cross-category ones', async ({
  request,
}) => {
  const slugs = [
    'iphone-16-pro-max-256gb',
    'apple-watch-e2e-cellular',
    'does-not-exist-e2e',
  ];
  const res = await request.get(
    `/api/v1/rate/compare?slugs=${slugs.join(',')}`
  );
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.requested_slugs).toEqual(slugs);
  expect(body.not_found_slugs).toEqual(['does-not-exist-e2e']);
  // The lock keeps the first product's category (request order); the watch,
  // published in another category, is the cross-category exclusion.
  expect(body.count).toBe(1);
  expect(body.data[0].slug).toBe('iphone-16-pro-max-256gb');
  expect(body.locked_category).toBe('smartphones');
  expect(body.excluded_cross_category_slugs).toEqual([
    'apple-watch-e2e-cellular',
  ]);
});

// Past 30 requests a minute from one client, /lookup and /inspect answer the
// shared 429 shape (DOS/Rate#1377). The routes may share one limiter
// instance, so each test and each attempt uses its own client address: no
// bucket is shared with the other route, other specs or a CI retry. The
// limit counts every request, so a request with no query (400) is enough.
const LIMITED_PATHS = ['/api/v1/rate/lookup', '/api/v1/rate/inspect'];
for (const [index, path] of LIMITED_PATHS.entries()) {
  test(`${path} answers the shared 429 past its limit`, async ({
    request,
  }, testInfo) => {
    // Fresh per run, so a rerun against a kept --serve stack starts clean.
    const id = 1 + Math.floor(Math.random() * 250);
    const client = `198.51.${100 + index * 10 + testInfo.retry}.${id}`;
    const headers = { 'x-forwarded-for': client };
    const startedAt = performance.now();
    for (let i = 0; i < 30; i++) {
      const res = await request.get(path, { headers });
      expect(res.status(), `request ${i + 1}`).toBe(400);
    }
    const limited = await request.get(path, { headers });
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    expect(limited.status()).toBe(429);

    // Retry-After and RateLimit-Reset report the remaining seconds in the 60s
    // window (`Math.ceil((windowResetAt - now) / 1000)`), so 31 sequential HTTP
    // requests under CI load can legitimately tick below 60s (DOS/Rate#3802).
    const retryAfterHeader = limited.headers()['retry-after'];
    expect(retryAfterHeader).toMatch(/^[1-9]\d*$/);
    const retryAfterSeconds = Number(retryAfterHeader);
    const minExpectedReset = Math.min(
      60,
      Math.max(1, 60 - Math.ceil(elapsedMs / 1000) - 1)
    );
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(minExpectedReset);
    expect(retryAfterSeconds).toBeLessThanOrEqual(60);

    expect(limited.headers()['ratelimit-limit']).toBe('30');
    expect(limited.headers()['ratelimit-remaining']).toBe('0');
    expect(limited.headers()['ratelimit-reset']).toBe(retryAfterHeader);
    expect(limited.headers()['cache-control']).toBe('no-store');
    const exposedHeaders = limited.headers()['access-control-expose-headers'];
    expect(exposedHeaders).toContain('Retry-After');
    expect(exposedHeaders).toContain('RateLimit-Reset');
    expect(await limited.json()).toEqual({
      ok: false,
      error: 'Rate limit exceeded. Maximum 30 inspections per minute.',
      code: 'RATE_LIMIT_EXCEEDED',
    });

    // Another client is not limited by this one.
    const other = await request.get(path, {
      headers: { 'x-forwarded-for': `203.0.${113 + index}.${id}` },
    });
    expect(other.status()).toBe(400);
  });
}
