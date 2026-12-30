import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

// DOS/Rate#1961: cursor bounds and the limits of the uncached review reads.
async function main() {
  const { encodeReviewCursor, parseReviewCursor, isReviewCursorInBounds } =
    await import('@/lib/review-cursor');
  const { parseReviewsQueryParams } = await import('@/server/rate/api-handler');
  const {
    checkReviewsReadLimit,
    reviewsRateLimitKey,
    REVIEWS_GET_LIMIT_PER_MINUTE,
    REVIEWS_CURSOR_LIMIT_PER_MINUTE,
    REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE,
    reviewsCursorGlobalRateLimiter,
  } = await import('@/server/rate/reviews-read-limits');

  const id = '44444444-4444-4444-8444-000000000001';
  const cursorAt = (createdAt: string) =>
    parseReviewCursor(encodeReviewCursor({ created_at: createdAt, id }));

  // Cursor bounds: a plausible review time passes, the far past and future do not.
  const now = Date.parse('2026-11-28T00:00:00Z');
  assert.ok(isReviewCursorInBounds(cursorAt('2026-11-27T10:00:00Z'), now));
  assert.ok(isReviewCursorInBounds(cursorAt('2026-11-30T00:00:00Z'), now));
  assert.ok(!isReviewCursorInBounds(cursorAt('2027-02-01T00:00:00Z'), now));
  assert.ok(!isReviewCursorInBounds(cursorAt('9999-12-31T23:59:59Z'), now));
  assert.ok(!isReviewCursorInBounds(cursorAt('1999-12-31T23:59:59Z'), now));
  assert.ok(!isReviewCursorInBounds(null, now));

  const query = (cursor: string) =>
    new URLSearchParams({
      masterProductId: '99999999-9999-4999-8999-999999990001',
      cursor,
    });
  const goodToken = encodeReviewCursor({
    created_at: '2026-11-01T00:00:00Z',
    id,
  })!;
  const futureToken = encodeReviewCursor({
    created_at: '9999-12-31T23:59:59Z',
    id,
  })!;
  assert.ok(parseReviewsQueryParams(query(goodToken))?.cursor);
  assert.equal(
    parseReviewsQueryParams(query(futureToken)),
    null,
    'an out-of-range cursor is a 400'
  );

  // `anon` callers are told apart instead of sharing one bucket.
  const noIp = (ua: string) => new Headers({ 'user-agent': ua });
  const keyA = reviewsRateLimitKey(noIp('client-a'));
  const keyB = reviewsRateLimitKey(noIp('client-b'));
  assert.match(keyA, /^anon:[0-9a-f]{16}$/);
  assert.notEqual(keyA, keyB);
  assert.equal(keyA, reviewsRateLimitKey(noIp('client-a')));
  assert.equal(
    reviewsRateLimitKey(new Headers({ 'x-forwarded-for': '203.0.113.7' })),
    '203.0.113.7'
  );

  // Cursor reads have a stricter per-client limit than first pages.
  for (let i = 0; i < REVIEWS_CURSOR_LIMIT_PER_MINUTE; i += 1) {
    assert.equal(checkReviewsReadLimit('ip-cursor', true).allowed, true);
  }
  const cursorBlocked = checkReviewsReadLimit('ip-cursor', true);
  assert.equal(cursorBlocked.allowed, false);
  assert.equal(cursorBlocked.limit, REVIEWS_CURSOR_LIMIT_PER_MINUTE);
  assert.match(cursorBlocked.message, /paginated review reads/);
  // The same client still gets cached first pages up to the general limit.
  const usedByGeneral = REVIEWS_CURSOR_LIMIT_PER_MINUTE + 1; // the blocked call counted too
  for (let i = usedByGeneral; i < REVIEWS_GET_LIMIT_PER_MINUTE; i += 1) {
    assert.equal(checkReviewsReadLimit('ip-cursor', false).allowed, true);
  }
  const generalBlocked = checkReviewsReadLimit('ip-cursor', false);
  assert.equal(generalBlocked.allowed, false);
  assert.equal(generalBlocked.limit, REVIEWS_GET_LIMIT_PER_MINUTE);

  // Rotating client keys cannot get past the instance-wide cursor ceiling.
  const startUsed = REVIEWS_CURSOR_LIMIT_PER_MINUTE;
  let allowedGlobal = startUsed;
  let blockedBy: string | null = null;
  let blockedLimit: number | null = null;
  for (let i = 0; i < REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE * 2; i += 1) {
    const verdict = checkReviewsReadLimit(`rotating-${i}`, true);
    if (verdict.allowed) {
      allowedGlobal += 1;
    } else {
      blockedBy = verdict.message;
      blockedLimit = verdict.limit;
      break;
    }
  }
  assert.equal(allowedGlobal, REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE);
  assert.equal(blockedLimit, REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE);
  assert.match(blockedBy ?? '', /busy/);
  assert.equal(reviewsCursorGlobalRateLimiter.size, 1);
  // First pages are not affected by the cursor ceiling.
  assert.equal(checkReviewsReadLimit('fresh-client', false).allowed, true);

  // DOS/Rate#2859: prototype pollution, throwing headers, huge headers, and runtime args.
  assert.equal(reviewsRateLimitKey(null), 'anon');
  assert.equal(reviewsRateLimitKey(undefined), 'anon');
  assert.equal(
    reviewsRateLimitKey('not-headers' as unknown as Headers),
    'anon'
  );

  let pollutedCalled = false;
  Object.defineProperty(Object.prototype, 'get', {
    value: () => {
      pollutedCalled = true;
      return '203.0.113.99';
    },
    configurable: true,
  });
  try {
    assert.equal(reviewsRateLimitKey({} as unknown as Headers), 'anon');
    assert.equal(pollutedCalled, false);
  } finally {
    delete (Object.prototype as Record<string, unknown>).get;
  }

  const throwingGetterHeaders = Object.defineProperty({}, 'get', {
    get() {
      throw new Error('getter exploded');
    },
    configurable: true,
  }) as unknown as Headers;
  assert.equal(reviewsRateLimitKey(throwingGetterHeaders), 'anon');

  const throwingMethodHeaders = {
    get() {
      throw new Error('method exploded');
    },
  } as unknown as Headers;
  const nonStringHeaders = {
    get() {
      return 12345 as unknown as string;
    },
  } as unknown as Headers;
  const emptyHeadersKey = reviewsRateLimitKey(new Headers());
  assert.match(emptyHeadersKey, /^anon:[0-9a-f]{16}$/);
  assert.equal(reviewsRateLimitKey(throwingMethodHeaders), emptyHeadersKey);
  assert.equal(reviewsRateLimitKey(nonStringHeaders), emptyHeadersKey);

  // Real Headers and Headers subclasses preserve inherited `get` bound to the instance.
  class CustomHeaders extends Headers {}
  const subA = new CustomHeaders({
    'user-agent': 'sub-agent-a',
    'accept-language': 'vi-VN',
  });
  const subB = new CustomHeaders({
    'user-agent': 'sub-agent-b',
    'accept-language': 'en-US',
  });
  const realA = new Headers({
    'user-agent': 'sub-agent-a',
    'accept-language': 'vi-VN',
  });
  const subKeyA = reviewsRateLimitKey(subA);
  const subKeyB = reviewsRateLimitKey(subB);
  assert.match(subKeyA, /^anon:[0-9a-f]{16}$/);
  assert.match(subKeyB, /^anon:[0-9a-f]{16}$/);
  assert.notEqual(subKeyA, subKeyB);
  assert.equal(subKeyA, reviewsRateLimitKey(realA));

  // Plain `{ get }` object works with IP headers and fingerprinting.
  const plainWithIp = {
    get(name: string) {
      return name.toLowerCase() === 'x-forwarded-for' ? '198.51.100.42' : null;
    },
  };
  assert.equal(reviewsRateLimitKey(plainWithIp), '198.51.100.42');

  // DOS/Rate#2986: Next.js 16 ReflectAdapter-style Proxy(Headers) keeps native
  // target binding via the Proxy `get` trap instead of throwing ERR_INVALID_THIS.
  const wrapHeaders = (targetHeaders: Headers): Headers =>
    new Proxy(targetHeaders, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  const proxiedWithIp = wrapHeaders(
    new Headers({
      'x-forwarded-for': '203.0.113.10',
      'user-agent': 'Bot/1.0',
      'accept-language': 'vi',
    })
  );
  assert.equal(reviewsRateLimitKey(proxiedWithIp), '203.0.113.10');

  const unproxiedAnonHeaders = new Headers({
    'user-agent': 'Bot/1.0',
    'accept-language': 'vi',
  });
  const proxiedAnonKey = reviewsRateLimitKey(wrapHeaders(unproxiedAnonHeaders));
  assert.match(proxiedAnonKey, /^anon:[0-9a-f]{16}$/);
  assert.equal(proxiedAnonKey, reviewsRateLimitKey(unproxiedAnonHeaders));
  assert.notEqual(proxiedAnonKey, 'anon');
  assert.notEqual(proxiedAnonKey, emptyHeadersKey);

  const throwingGetTrapProxy = new Proxy(new Headers(), {
    get() {
      throw new Error('proxy get trap exploded');
    },
  });
  assert.equal(reviewsRateLimitKey(throwingGetTrapProxy), 'anon');

  const nonFnGetTrapProxy = new Proxy(new Headers(), {
    get(_target, prop) {
      return prop === 'get' ? 'not-a-function' : undefined;
    },
  });
  assert.equal(reviewsRateLimitKey(nonFnGetTrapProxy), 'anon');

  // Huge headers (> 1024 chars) are capped at 1024 chars and control chars are stripped.
  const prefix1024 = 'x'.repeat(1024);
  const hugeA = new Headers({
    'user-agent': `${prefix1024}${'A'.repeat(50_000)}`,
    'accept-language': `${'y'.repeat(1024)}${'B'.repeat(50_000)}`,
  });
  const hugeB = new Headers({
    'user-agent': `${prefix1024}${'Z'.repeat(50_000)}`,
    'accept-language': `${'y'.repeat(1024)}${'W'.repeat(50_000)}`,
  });
  const exact1024 = new Headers({
    'user-agent': prefix1024,
    'accept-language': 'y'.repeat(1024),
  });
  assert.equal(reviewsRateLimitKey(hugeA), reviewsRateLimitKey(exact1024));
  assert.equal(reviewsRateLimitKey(hugeA), reviewsRateLimitKey(hugeB));

  const controlHeaders = {
    get(name: string) {
      if (name === 'user-agent') return 'ua\x00\x07-clean';
      if (name === 'accept-language') return 'en\u007f-US';
      return null;
    },
  };
  assert.equal(
    reviewsRateLimitKey(controlHeaders),
    reviewsRateLimitKey(
      new Headers({ 'user-agent': 'ua-clean', 'accept-language': 'en-US' })
    )
  );

  // Non-string clientKey and non-boolean cursor runtime values are handled safely.
  assert.equal(
    checkReviewsReadLimit(null as unknown as string, false).allowed,
    true
  );
  assert.equal(
    checkReviewsReadLimit(undefined as unknown as string, false).allowed,
    true
  );
  assert.equal(
    checkReviewsReadLimit(123 as unknown as string, 0 as unknown as boolean)
      .allowed,
    true
  );
  assert.equal(
    checkReviewsReadLimit({} as unknown as string, 'yes' as unknown as boolean)
      .allowed,
    false
  );

  console.warn('✅ Review read limits & cursor bounds suite passed (#1961)');
}

main();
