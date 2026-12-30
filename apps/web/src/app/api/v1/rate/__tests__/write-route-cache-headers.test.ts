/**
 * Behavioral and static parity tests verifying Cache-Control: no-store
 * (and private where responses depend on caller auth/secret) across all
 * write, auth, mutation, and report routes (DOS/Rate#2559).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'anon-test-key';

const WEB_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..'
);

function assertCacheControl(
  response: Response,
  expected: { private: boolean },
  label: string
) {
  const header = response.headers.get('cache-control');
  assert.ok(header, `${label}: expected Cache-Control header`);
  const directives = header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  assert.ok(
    directives.includes('no-store'),
    `${label}: expected no-store in Cache-Control, got "${header}"`
  );
  if (expected.private) {
    assert.ok(
      directives.includes('private'),
      `${label}: expected private in Cache-Control, got "${header}"`
    );
  }
}

function assertNosniff(response: Response, label: string) {
  assert.equal(
    response.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

async function testRevalidateCacheHeaders() {
  const { OPTIONS, POST } = await import('../revalidate/route');
  const prevSecret = process.env.RATE_REVALIDATE_SECRET;
  const testSecret = 'test-revalidate-secret-token-2559';

  try {
    const optRes = await OPTIONS();
    assert.equal(optRes.status, 204);
    assertCacheControl(optRes, { private: true }, 'revalidate OPTIONS');
    assertNosniff(optRes, 'revalidate OPTIONS');

    delete process.env.RATE_REVALIDATE_SECRET;
    const unconfiguredRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: ['x'] }),
      })
    );
    assert.equal(unconfiguredRes.status, 503);
    assertCacheControl(unconfiguredRes, { private: true }, 'revalidate 503');
    assertNosniff(unconfiguredRes, 'revalidate 503');

    process.env.RATE_REVALIDATE_SECRET = testSecret;

    const unauthorizedRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'wrong-token',
        },
        body: JSON.stringify({ tags: ['x'] }),
      })
    );
    assert.equal(unauthorizedRes.status, 401);
    assertCacheControl(unauthorizedRes, { private: true }, 'revalidate 401');
    assertNosniff(unauthorizedRes, 'revalidate 401');

    const malformedJsonRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': testSecret,
        },
        body: '{not-valid-json',
      })
    );
    assert.equal(malformedJsonRes.status, 400);
    assertCacheControl(
      malformedJsonRes,
      { private: true },
      'revalidate 400 malformed JSON'
    );
    assertNosniff(malformedJsonRes, 'revalidate 400 malformed JSON');

    const invalidBodyRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testSecret}`,
        },
        body: JSON.stringify({}),
      })
    );
    assert.equal(invalidBodyRes.status, 400);
    assertCacheControl(
      invalidBodyRes,
      { private: true },
      'revalidate 400 empty targets'
    );
    assertNosniff(invalidBodyRes, 'revalidate 400 empty targets');

    const tooLargeRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': testSecret,
        },
        body: JSON.stringify({ tags: ['a'.repeat(70_000)] }),
      })
    );
    assert.equal(tooLargeRes.status, 413);
    assertCacheControl(tooLargeRes, { private: true }, 'revalidate 413');
    assertNosniff(tooLargeRes, 'revalidate 413');

    const okRes = await POST(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': testSecret,
        },
        body: JSON.stringify({ tags: ['rate:test:2559'] }),
      })
    );
    assert.equal(okRes.status, 200);
    assertCacheControl(okRes, { private: true }, 'revalidate 200');
    assertNosniff(okRes, 'revalidate 200');
  } finally {
    if (prevSecret === undefined) delete process.env.RATE_REVALIDATE_SECRET;
    else process.env.RATE_REVALIDATE_SECRET = prevSecret;
  }
}

async function testExtensionIngestCacheHeaders() {
  const { OPTIONS, POST } = await import('../extension/ingest/route');

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assertCacheControl(optRes, { private: false }, 'extension/ingest OPTIONS');

  const malformedJsonRes = await POST(
    new NextRequest('http://localhost/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '198.51.100.10',
      },
      body: '{invalid-json',
    })
  );
  assert.equal(malformedJsonRes.status, 400);
  assertCacheControl(
    malformedJsonRes,
    { private: false },
    'extension/ingest 400 malformed JSON'
  );

  const invalidPayloadRes = await POST(
    new NextRequest('http://localhost/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '198.51.100.11',
      },
      body: JSON.stringify({
        url: 'javascript:alert(1)',
        title: 'ab',
        price: -1,
        userConsentOptIn: true,
      }),
    })
  );
  assert.equal(invalidPayloadRes.status, 400);
  assertCacheControl(
    invalidPayloadRes,
    { private: false },
    'extension/ingest 400 invalid payload'
  );

  const unsupportedUrlRes = await POST(
    new NextRequest('http://localhost/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '198.51.100.12',
      },
      body: JSON.stringify({
        url: 'https://example.com/unknown-product',
        title: 'Example Product Name',
        price: 100000,
        userConsentOptIn: true,
      }),
    })
  );
  assert.equal(unsupportedUrlRes.status, 200);
  assertCacheControl(
    unsupportedUrlRes,
    { private: false },
    'extension/ingest 200 rejected_invalid_url'
  );

  const tooLargeRes = await POST(
    new NextRequest('http://localhost/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '198.51.100.13',
      },
      body: JSON.stringify({ title: 'x'.repeat(40_000) }),
    })
  );
  assert.equal(tooLargeRes.status, 413);
  assertCacheControl(tooLargeRes, { private: false }, 'extension/ingest 413');

  // Exhaust the per-IP sliding window (15/min) to verify 429 preserves no-store.
  let rateLimitedRes: Response | null = null;
  for (let i = 0; i < 16; i += 1) {
    const res = await POST(
      new NextRequest('http://localhost/api/v1/rate/extension/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '198.51.100.99',
        },
        body: '{invalid-json',
      })
    );
    if (res.status === 429) {
      rateLimitedRes = res;
      break;
    }
  }
  assert.ok(rateLimitedRes, 'expected 429 response after exceeding limit');
  assertCacheControl(
    rateLimitedRes,
    { private: false },
    'extension/ingest 429'
  );
}

async function testReviewVoteCacheHeaders() {
  const { OPTIONS, POST } = await import('../../../reviews/[id]/vote/route');
  const validReviewId = '11111111-2222-4333-8444-555555555555';

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assertCacheControl(optRes, { private: true }, 'reviews/[id]/vote OPTIONS');

  const invalidIdRes = await POST(
    new NextRequest('http://localhost/api/reviews/not-a-uuid/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voteType: 'up' }),
    }),
    { params: Promise.resolve({ id: 'not-a-uuid' }) }
  );
  assert.equal(invalidIdRes.status, 400);
  assertCacheControl(
    invalidIdRes,
    { private: true },
    'reviews/[id]/vote 400 invalid UUID'
  );

  const tooLargeRes = await POST(
    new NextRequest(`http://localhost/api/reviews/${validReviewId}/vote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(40_000) }),
    }),
    { params: Promise.resolve({ id: validReviewId }) }
  );
  assert.equal(tooLargeRes.status, 413);
  assertCacheControl(
    tooLargeRes,
    { private: true },
    'reviews/[id]/vote 413 payload too large'
  );

  const unauthRes = await POST(
    new NextRequest(`http://localhost/api/reviews/${validReviewId}/vote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voteType: 'up' }),
    }),
    { params: Promise.resolve({ id: validReviewId }) }
  );
  assert.equal(unauthRes.status, 401);
  assertCacheControl(
    unauthRes,
    { private: true },
    'reviews/[id]/vote 401 unauthenticated'
  );

  const crossSiteRes = await POST(
    new NextRequest(`http://localhost/api/reviews/${validReviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'sb-stub-auth-token=fake',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ voteType: 'up' }),
    }),
    { params: Promise.resolve({ id: validReviewId }) }
  );
  assert.equal(crossSiteRes.status, 403);
  assertCacheControl(
    crossSiteRes,
    { private: true },
    'reviews/[id]/vote 403 cross-site'
  );
}

async function testCspReportCacheHeaders() {
  const { POST } = await import('../../../csp-report/route');

  const wrongTypeRes = await POST(
    new Request('https://rate.vn/api/csp-report', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not a report',
    })
  );
  assert.equal(wrongTypeRes.status, 204);
  assertCacheControl(
    wrongTypeRes,
    { private: false },
    'csp-report 204 wrong content-type'
  );

  const emptyBodyRes = await POST(
    new Request('https://rate.vn/api/csp-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: '',
    })
  );
  assert.equal(emptyBodyRes.status, 204);
  assertCacheControl(
    emptyBodyRes,
    { private: false },
    'csp-report 204 empty body'
  );

  const malformedJsonRes = await POST(
    new Request('https://rate.vn/api/csp-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json',
    })
  );
  assert.equal(malformedJsonRes.status, 204);
  assertCacheControl(
    malformedJsonRes,
    { private: false },
    'csp-report 204 malformed JSON'
  );

  const validReportRes = await POST(
    new Request('https://rate.vn/api/csp-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: JSON.stringify({
        'csp-report': {
          'document-uri': 'https://rate.vn/smartphones',
          'violated-directive': 'script-src',
          'blocked-uri': 'https://evil.example/a.js',
        },
      }),
    })
  );
  assert.equal(validReportRes.status, 204);
  assertCacheControl(
    validReportRes,
    { private: false },
    'csp-report 204 valid report'
  );
}

/**
 * Extracts balanced call argument slices starting at the '(' following `fnName(`.
 */
function findCallArgs(source: string, fnName: string): string[] {
  const results: string[] = [];
  const pattern = new RegExp(`\\b${fnName.replace('.', '\\.')}\\s*\\(`, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    let idx = match.index + match[0].length;
    let depth = 1;
    let inString: string | null = null;
    let escaped = false;
    const start = idx;
    while (idx < source.length && depth > 0) {
      const ch = source[idx]!;
      if (escaped) {
        escaped = false;
      } else if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === inString) inString = null;
      } else if (ch === "'" || ch === '"' || ch === '`') {
        inString = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      idx += 1;
    }
    results.push(source.slice(start, idx - 1));
  }
  return results;
}

function testStaticRouteCacheHeaderParity() {
  const localHeaderRoutes: Array<{
    file: string;
    headerConst: string;
    requirePrivate: boolean;
    requireNosniff?: boolean;
    helperWrapped?: string[];
  }> = [
    {
      file: 'src/app/api/v1/rate/extension/ingest/route.ts',
      headerConst: 'CORS_HEADERS',
      requirePrivate: false,
    },
    {
      file: 'src/app/api/v1/rate/revalidate/route.ts',
      headerConst: 'REVALIDATE_CORS_HEADERS',
      requirePrivate: true,
      requireNosniff: true,
    },
    {
      file: 'src/app/api/v1/rate/reviews/[id]/route.ts',
      headerConst: 'REVIEW_ITEM_CORS_HEADERS',
      requirePrivate: true,
    },
    {
      file: 'src/app/api/v1/rate/reviews/my-ids/route.ts',
      headerConst: 'MY_IDS_HEADERS',
      requirePrivate: true,
      helperWrapped: ['fail'],
    },
    {
      file: 'src/app/api/v1/rate/reviews/my-values/route.ts',
      headerConst: 'MY_VALUES_HEADERS',
      requirePrivate: true,
      helperWrapped: ['fail'],
    },
    {
      file: 'src/app/api/reviews/[id]/vote/route.ts',
      headerConst: 'REVIEW_VOTE_CORS_HEADERS',
      requirePrivate: true,
    },
    {
      file: 'src/app/api/v1/rate/watchlist/unsubscribe/route.ts',
      headerConst: 'NO_STORE_HEADERS',
      requirePrivate: false,
      helperWrapped: ['jsonNoStore'],
    },
    {
      file: 'src/app/api/csp-report/route.ts',
      headerConst: 'NO_STORE_HEADERS',
      requirePrivate: false,
      helperWrapped: ['noContentResponse'],
    },
  ];

  for (const route of localHeaderRoutes) {
    const src = readFileSync(join(WEB_ROOT, route.file), 'utf8');
    const expectedHeaderValue = route.requirePrivate
      ? 'private, no-store'
      : 'no-store';
    const headerDefRe = new RegExp(
      `const\\s+${route.headerConst}\\b[\\s\\S]*?'Cache-Control':\\s*'${expectedHeaderValue}'`
    );
    assert.match(
      src,
      headerDefRe,
      `${route.file}: ${route.headerConst} must declare 'Cache-Control': '${expectedHeaderValue}'`
    );

    if (route.requireNosniff) {
      const nosniffDefRe = new RegExp(
        `const\\s+${route.headerConst}\\b[\\s\\S]*?'X-Content-Type-Options':\\s*'nosniff'`
      );
      assert.match(
        src,
        nosniffDefRe,
        `${route.file}: ${route.headerConst} must declare 'X-Content-Type-Options': 'nosniff'`
      );
    }

    const usesHeaderConst = (args: string) => args.includes(route.headerConst);

    for (const args of findCallArgs(src, 'NextResponse.json')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: NextResponse.json call must include ${route.headerConst}: ${args}`
      );
    }
    for (const args of findCallArgs(src, 'new NextResponse')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: new NextResponse call must include ${route.headerConst}: ${args}`
      );
    }
    for (const args of findCallArgs(src, 'jsonApiError')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: jsonApiError call must pass ${route.headerConst}: ${args}`
      );
    }
    for (const args of findCallArgs(src, 'payloadTooLargeResponse')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: payloadTooLargeResponse must pass ${route.headerConst}: ${args}`
      );
    }
    for (const args of findCallArgs(src, 'rateLimitExceededResponse')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: rateLimitExceededResponse must pass ${route.headerConst}: ${args}`
      );
    }
    for (const args of findCallArgs(src, 'authenticateRateRequest')) {
      assert.ok(
        usesHeaderConst(args),
        `${route.file}: authenticateRateRequest must pass ${route.headerConst}: ${args}`
      );
    }
    assert.equal(
      findCallArgs(src, 'new Response').length,
      0,
      `${route.file}: must not construct bare Response objects without ${route.headerConst}`
    );
    for (const helper of route.helperWrapped ?? []) {
      assert.ok(
        src.includes(`function ${helper}(`),
        `${route.file}: expected helper ${helper}`
      );
    }
  }

  const observationHelperSrc = readFileSync(
    join(WEB_ROOT, 'src/server/rate/extension-observations.ts'),
    'utf8'
  );
  assert.match(
    observationHelperSrc,
    /const BASE_HEADERS\b[\s\S]*?'Cache-Control':\s*'no-store'/,
    'extension-observations.ts must declare Cache-Control: no-store in BASE_HEADERS'
  );

  for (const obsRoute of [
    'src/app/api/v1/rate/extension/observation/route.ts',
    'src/app/api/v1/rate/extension/submitter/route.ts',
  ]) {
    const src = readFileSync(join(WEB_ROOT, obsRoute), 'utf8');
    assert.equal(
      findCallArgs(src, 'NextResponse.json').length,
      0,
      `${obsRoute}: must respond via observationResponse helper`
    );
    assert.equal(
      findCallArgs(src, 'new NextResponse').length,
      0,
      `${obsRoute}: must respond via observationOptions helper`
    );
    assert.equal(
      findCallArgs(src, 'new Response').length,
      0,
      `${obsRoute}: must not construct bare Response objects`
    );
    for (const args of findCallArgs(src, 'payloadTooLargeResponse')) {
      assert.ok(
        args.includes('observationHeaders('),
        `${obsRoute}: payloadTooLargeResponse must pass observationHeaders(request)`
      );
    }
    for (const args of findCallArgs(src, 'rateLimitExceededResponse')) {
      assert.ok(
        args.includes('observationHeaders('),
        `${obsRoute}: rateLimitExceededResponse must pass observationHeaders(request)`
      );
    }
  }
}

async function main() {
  await testRevalidateCacheHeaders();
  await testExtensionIngestCacheHeaders();
  await testReviewVoteCacheHeaders();
  await testCspReportCacheHeaders();
  testStaticRouteCacheHeaderParity();
  console.warn('All write route Cache-Control no-store tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
