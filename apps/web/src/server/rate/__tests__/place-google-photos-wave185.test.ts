import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  GALLERY_PHOTO_COUNT,
  googleGalleryRateLimiter,
  handleGooglePhotosRequest,
  loadGalleryPlace,
  type GalleryDeps,
  type LoadGalleryPlaceClient,
} from '../place-google-photos-api';
import * as googlePhotosRoute from '../../../app/api/v1/rate/places/[id]/google-photos/route';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLACE_ID = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
const GOOGLE_PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const BASE_URL = `https://rate.vn/api/v1/rate/places/${PLACE_ID}/google-photos`;
const EXPECTED_CACHE_CONTROL = 'private, no-store, max-age=0';
const FALLBACK_MAPS_URI = `https://www.google.com/maps/place/?q=place_id:${GOOGLE_PID}`;

const SAMPLE_PHOTO_SET = {
  mapsUri: 'https://maps.google.com/?cid=1',
  photos: [
    {
      uri: 'https://lh3.googleusercontent.com/photo-1',
      width: 1200,
      height: 800,
      attributions: [
        {
          name: 'Reviewer One',
          url: 'https://maps.google.com/maps/contrib/1',
        },
      ],
    },
  ],
};

let ipCounter = 1;
function nextIp(): string {
  const idx = ipCounter;
  ipCounter += 1;
  return `198.51.100.${(idx % 250) + 1}-${idx}`;
}

function makeDeps(over: Partial<GalleryDeps> = {}): {
  deps: GalleryDeps;
  asked: { skip: number; count: number }[];
  loadCalls: number;
  allowCalls: number;
} {
  const state = { loadCalls: 0, allowCalls: 0 };
  const asked: { skip: number; count: number }[] = [];
  const deps: GalleryDeps = {
    loadPlace: async () => {
      state.loadCalls += 1;
      return {
        googlePlaceId: GOOGLE_PID,
        storedPhotoCount: 0,
        approvedPhotoCount: 0,
      };
    },
    fetchPhotos: async (_id, options) => {
      asked.push(options);
      return SAMPLE_PHOTO_SET;
    },
    allow: () => {
      state.allowCalls += 1;
      return true;
    },
    ...over,
  };
  return {
    deps,
    asked,
    get loadCalls() {
      return state.loadCalls;
    },
    get allowCalls() {
      return state.allowCalls;
    },
  };
}

function makeMasterClient(result: unknown): LoadGalleryPlaceClient {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => result as never,
            }),
          }),
        }),
      }),
    }),
  };
}

async function withPollutedObjectPrototype(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

async function withCapturedNextJson(
  fn: (captured: {
    bodies: unknown[];
    inits: Array<ResponseInit | undefined>;
  }) => Promise<void>
): Promise<void> {
  const origJson = NextResponse.json;
  const bodies: unknown[] = [];
  const inits: Array<ResponseInit | undefined> = [];
  NextResponse.json = function capturedJson<JsonBody>(
    body: JsonBody,
    init?: ResponseInit
  ): NextResponse<JsonBody> {
    bodies.push(body);
    inits.push(init);
    return origJson.call(NextResponse, body, init) as NextResponse<JsonBody>;
  };
  try {
    await fn({ bodies, inits });
  } finally {
    NextResponse.json = origJson;
  }
}

function assertBaseSecurityHeaders(res: Response, label: string): void {
  assert.equal(
    res.headers.get('cache-control'),
    EXPECTED_CACHE_CONTROL,
    `${label}: expected Cache-Control ${EXPECTED_CACHE_CONTROL}`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

describe('Wave 185: /api/v1/rate/places/[id]/google-photos URL, 429, nosniff, and null-proto hardening (DOS/Rate#5860)', () => {
  it('preserves exact export surface and source hygiene on route.ts and place-google-photos-api.ts', () => {
    assert.deepEqual(Object.keys(googlePhotosRoute).sort(), ['GET', 'dynamic']);
    assert.equal(googlePhotosRoute.dynamic, 'force-dynamic');

    const routeSrc = readFileSync(
      path.resolve(
        TEST_DIR,
        '../../../app/api/v1/rate/places/[id]/google-photos/route.ts'
      ),
      'utf8'
    );
    const apiSrc = readFileSync(
      path.resolve(TEST_DIR, '../place-google-photos-api.ts'),
      'utf8'
    );

    for (const [label, src] of [
      ['route.ts', routeSrc],
      ['place-google-photos-api.ts', apiSrc],
    ] as const) {
      assert.equal(
        src.includes('\u2014') || src.includes('\u2013'),
        false,
        `${label} must not contain Unicode em-dashes or en-dashes`
      );
      assert.equal(
        src.includes('SUPABASE_SECRET_KEY'),
        false,
        `${label} must not reference SUPABASE_SECRET_KEY`
      );
      assert.equal(
        src.includes('@repo/shared-data/server'),
        false,
        `${label} must not import @repo/shared-data/server`
      );
    }
  });

  describe('1. nosniff and null-prototype JSON bodies, headers, and ResponseInit across 200, 400, 404, 429', () => {
    it('emits nosniff, private no-store, and null-prototype bodies/headers/inits on every status code', async () => {
      await withCapturedNextJson(async ({ bodies, inits }) => {
        const assertLastNullProto = (label: string) => {
          const body = bodies.at(-1);
          const init = inits.at(-1);
          assert.ok(body && typeof body === 'object', `${label}: missing body`);
          assert.equal(
            Object.getPrototypeOf(body),
            null,
            `${label}: body must have null prototype`
          );
          assert.ok(init && typeof init === 'object', `${label}: missing init`);
          assert.equal(
            Object.getPrototypeOf(init),
            null,
            `${label}: ResponseInit must have null prototype`
          );
          assert.ok(
            init.headers && typeof init.headers === 'object',
            `${label}: missing init.headers`
          );
          assert.equal(
            Object.getPrototypeOf(init.headers),
            null,
            `${label}: init.headers must have null prototype`
          );
          return body as Record<string, unknown>;
        };

        // 200 happy path with photos (including null-proto photo and attribution records)
        const happy = makeDeps();
        const res200 = await handleGooglePhotosRequest(
          new Request(`${BASE_URL}?skip=1`),
          PLACE_ID,
          happy.deps
        );
        assert.equal(res200.status, 200);
        assertBaseSecurityHeaders(res200, '200 happy');
        const body200 = assertLastNullProto('200 happy');
        const photos200 = body200.photos as unknown[];
        assert.equal(photos200.length, 1);
        assert.equal(Object.getPrototypeOf(photos200[0]), null);
        const attrs200 = (photos200[0] as { attributions: unknown[] })
          .attributions;
        assert.equal(attrs200.length, 1);
        assert.equal(Object.getPrototypeOf(attrs200[0]), null);
        assert.deepEqual(await res200.json(), SAMPLE_PHOTO_SET);

        // 200 fail-open on loadPlace outage
        const outage = makeDeps({
          loadPlace: async () => {
            throw new Error('upstream PostgREST timeout');
          },
        });
        const res200Outage = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          outage.deps
        );
        assert.equal(res200Outage.status, 200);
        assertBaseSecurityHeaders(res200Outage, '200 fail-open');
        assertLastNullProto('200 fail-open');
        assert.deepEqual(await res200Outage.json(), {
          photos: [],
          mapsUri: null,
        });

        // 400 INVALID_QUERY
        const res400 = await handleGooglePhotosRequest(
          {
            url: '//evil.example/api/v1/rate/places/x/google-photos',
            headers: new Headers(),
          } as unknown as Request,
          PLACE_ID,
          makeDeps().deps
        );
        assert.equal(res400.status, 400);
        assertBaseSecurityHeaders(res400, '400 invalid query');
        assertLastNullProto('400 invalid query');
        assert.deepEqual(await res400.json(), {
          ok: false,
          code: 'INVALID_QUERY',
          error: 'Invalid request URL',
        });

        // 404 bad UUID
        const res404Uuid = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          'not-a-uuid',
          makeDeps().deps
        );
        assert.equal(res404Uuid.status, 404);
        assertBaseSecurityHeaders(res404Uuid, '404 bad uuid');
        assertLastNullProto('404 bad uuid');
        assert.deepEqual(await res404Uuid.json(), { error: 'Not found' });

        // 404 missing place
        const res404Missing = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          makeDeps({ loadPlace: async () => null }).deps
        );
        assert.equal(res404Missing.status, 404);
        assertBaseSecurityHeaders(res404Missing, '404 missing place');
        assertLastNullProto('404 missing place');
        assert.deepEqual(await res404Missing.json(), { error: 'Not found' });

        // 404 route.ts rejected params
        const res404Route = await googlePhotosRoute.GET(new Request(BASE_URL), {
          params: Promise.reject(new Error('params rejected')),
        });
        assert.equal(res404Route.status, 404);
        assertBaseSecurityHeaders(res404Route, '404 route params');
        assertLastNullProto('404 route params');
        assert.deepEqual(await res404Route.json(), { error: 'Not found' });

        // 429 rate limited via custom allow
        const res429Allow = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          makeDeps({ allow: () => false }).deps
        );
        assert.equal(res429Allow.status, 429);
        assertBaseSecurityHeaders(res429Allow, '429 allow');
        assertLastNullProto('429 allow');
        assert.equal(res429Allow.headers.get('ratelimit-limit'), '12');
        assert.equal(res429Allow.headers.get('ratelimit-remaining'), '0');
        assert.equal(res429Allow.headers.get('ratelimit-reset'), '60');
        assert.equal(res429Allow.headers.get('retry-after'), '60');
        assert.equal(res429Allow.headers.get('ratelimit-policy'), '12;w=60');
        assert.deepEqual(await res429Allow.json(), {
          ok: false,
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Rate limit exceeded. Maximum 12 gallery opens per minute.',
        });
      });
    });
  });

  describe('2. Accurate 429 RateLimit-Limit: 12 via .check() and backward compatibility with GalleryDeps.allow', () => {
    it('enforces 12/min on the default googleGalleryRateLimiter with accurate RateLimit-Limit, RateLimit-Reset, Retry-After, and nosniff', async () => {
      const origNow = Date.now;
      const baseNow = origNow() + 10_000_000;
      let currentNow = baseNow;
      Date.now = () => currentNow;
      try {
        const ip = nextIp();
        for (let i = 0; i < 12; i += 1) {
          const res = await handleGooglePhotosRequest(
            new Request(BASE_URL, { headers: { 'x-forwarded-for': ip } }),
            'not-a-uuid'
          );
          assert.equal(
            res.status,
            404,
            `request ${i + 1}/12 should not be 429`
          );
          assertBaseSecurityHeaders(res, `default limiter request ${i + 1}`);
        }

        // Advance 25 seconds within the 60s window so resetSeconds should be 35.
        currentNow = baseNow + 25_000;
        const limitedRes = await handleGooglePhotosRequest(
          new Request(BASE_URL, { headers: { 'x-forwarded-for': ip } }),
          PLACE_ID
        );
        assert.equal(limitedRes.status, 429);
        assertBaseSecurityHeaders(limitedRes, 'default limiter 429');
        assert.equal(limitedRes.headers.get('ratelimit-limit'), '12');
        assert.equal(limitedRes.headers.get('ratelimit-remaining'), '0');
        assert.equal(limitedRes.headers.get('ratelimit-reset'), '35');
        assert.equal(limitedRes.headers.get('retry-after'), '35');
        assert.equal(limitedRes.headers.get('ratelimit-policy'), '12;w=60');
        assert.match(
          limitedRes.headers.get('access-control-expose-headers') ?? '',
          /Retry-After.*RateLimit-Limit.*RateLimit-Remaining.*RateLimit-Reset.*RateLimit-Policy/
        );
        assert.deepEqual(await limitedRes.json(), {
          ok: false,
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Rate limit exceeded. Maximum 12 gallery opens per minute.',
        });
      } finally {
        Date.now = origNow;
      }
    });

    it('supports custom GalleryDeps.checkRateLimit and preserves GalleryDeps.allow fallback', async () => {
      let allowCalled = false;
      const checkDeps = makeDeps({
        allow: () => {
          allowCalled = true;
          return true;
        },
        checkRateLimit: () => ({
          allowed: false,
          limit: 12,
          remaining: 0,
          resetSeconds: 19,
        }),
      });
      const resCheck = await handleGooglePhotosRequest(
        new Request(BASE_URL),
        PLACE_ID,
        checkDeps.deps
      );
      assert.equal(resCheck.status, 429);
      assertBaseSecurityHeaders(resCheck, 'custom checkRateLimit 429');
      assert.equal(resCheck.headers.get('ratelimit-limit'), '12');
      assert.equal(resCheck.headers.get('ratelimit-reset'), '19');
      assert.equal(resCheck.headers.get('ratelimit-policy'), '12;w=60');
      assert.equal(resCheck.headers.get('retry-after'), '19');
      assert.equal(allowCalled, false);
      assert.equal(checkDeps.loadCalls, 0);
      assert.equal(checkDeps.asked.length, 0);

      // Malformed or throwing checkRateLimit / allow fails open to 200 empty gallery with 0 Google calls
      for (const [label, over] of [
        [
          'malformed checkRateLimit result',
          { checkRateLimit: () => null as never },
        ],
        [
          'non-boolean checkRateLimit.allowed',
          {
            checkRateLimit: () =>
              ({
                allowed: 'yes',
                limit: 12,
                remaining: 11,
                resetSeconds: 60,
              }) as never,
          },
        ],
        [
          'throwing checkRateLimit',
          {
            checkRateLimit: () => {
              throw new Error('limiter crashed');
            },
          },
        ],
        [
          'non-boolean allow result',
          { allow: () => 'yes' as unknown as boolean },
        ],
        [
          'throwing allow',
          {
            allow: () => {
              throw new Error('allow crashed');
            },
          },
        ],
      ] as Array<[string, Partial<GalleryDeps>]>) {
        const harness = makeDeps(over);
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label}: expected fail-open 200`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.loadCalls, 0);
        assert.equal(harness.asked.length, 0);
      }

      // Ensure googleGalleryRateLimiter remains exported and functional
      assert.equal(typeof googleGalleryRateLimiter.check, 'function');
      assert.equal(typeof googleGalleryRateLimiter.allow, 'function');
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY) BEFORE calling the rate limiter', () => {
    it('accepts valid standard Request, NextRequest, relative URL, exact 8192-char URL, exact 64 params, nextUrl.href-only, and nextUrl.searchParams override', async () => {
      // Standard Request
      const std = makeDeps();
      const stdRes = await handleGooglePhotosRequest(
        new Request(`${BASE_URL}?skip=1`),
        PLACE_ID,
        std.deps
      );
      assert.equal(stdRes.status, 200);
      assertBaseSecurityHeaders(stdRes, 'standard Request');
      assert.deepEqual(std.asked, [{ skip: 1, count: GALLERY_PHOTO_COUNT }]);

      // NextRequest
      const nextReqHarness = makeDeps();
      const nextReqRes = await handleGooglePhotosRequest(
        new NextRequest(`${BASE_URL}?skip=1`),
        PLACE_ID,
        nextReqHarness.deps
      );
      assert.equal(nextReqRes.status, 200);
      assertBaseSecurityHeaders(nextReqRes, 'NextRequest');
      assert.deepEqual(nextReqHarness.asked, [
        { skip: 1, count: GALLERY_PHOTO_COUNT },
      ]);

      // Relative URL
      const rel = makeDeps();
      const relRes = await handleGooglePhotosRequest(
        {
          url: `/api/v1/rate/places/${PLACE_ID}/google-photos?skip=1`,
          headers: new Headers(),
        } as unknown as Request,
        PLACE_ID,
        rel.deps
      );
      assert.equal(relRes.status, 200);
      assertBaseSecurityHeaders(relRes, 'relative URL');
      assert.deepEqual(rel.asked, [{ skip: 1, count: GALLERY_PHOTO_COUNT }]);

      // Exact 8,192-char URL
      const prefix = `${BASE_URL}?skip=1&pad=`;
      const exact8192 = `${prefix}${'a'.repeat(8_192 - prefix.length)}`;
      assert.equal(exact8192.length, 8_192);
      const h8192 = makeDeps();
      const res8192 = await handleGooglePhotosRequest(
        { url: exact8192, headers: new Headers() } as unknown as Request,
        PLACE_ID,
        h8192.deps
      );
      assert.equal(res8192.status, 200);
      assertBaseSecurityHeaders(res8192, 'exact 8192 URL');
      assert.deepEqual(h8192.asked, [{ skip: 1, count: GALLERY_PHOTO_COUNT }]);

      // Exact 64 query params
      const exact64Qs = Array.from({ length: 64 }, (_, i) =>
        i === 0 ? 'skip=1' : `p${i}=1`
      ).join('&');
      const h64 = makeDeps();
      const res64 = await handleGooglePhotosRequest(
        new Request(`${BASE_URL}?${exact64Qs}`),
        PLACE_ID,
        h64.deps
      );
      assert.equal(res64.status, 200);
      assertBaseSecurityHeaders(res64, 'exact 64 params');
      assert.deepEqual(h64.asked, [{ skip: 1, count: GALLERY_PHOTO_COUNT }]);

      // nextUrl.href only (no request.url)
      const hrefOnly = makeDeps();
      const hrefOnlyRes = await handleGooglePhotosRequest(
        {
          nextUrl: { href: `${BASE_URL}?skip=1` },
          headers: new Headers(),
        } as unknown as Request,
        PLACE_ID,
        hrefOnly.deps
      );
      assert.equal(hrefOnlyRes.status, 200);
      assertBaseSecurityHeaders(hrefOnlyRes, 'nextUrl.href only');
      assert.deepEqual(hrefOnly.asked, [
        { skip: 1, count: GALLERY_PHOTO_COUNT },
      ]);

      // nextUrl.searchParams override priority
      const override = makeDeps();
      const overrideRes = await handleGooglePhotosRequest(
        {
          url: `${BASE_URL}?skip=0`,
          nextUrl: {
            href: `${BASE_URL}?skip=0`,
            searchParams: new URLSearchParams('skip=1'),
          },
          headers: new Headers(),
        } as unknown as Request,
        PLACE_ID,
        override.deps
      );
      assert.equal(overrideRes.status, 200);
      assertBaseSecurityHeaders(overrideRes, 'nextUrl.searchParams override');
      assert.deepEqual(override.asked, [
        { skip: 1, count: GALLERY_PHOTO_COUNT },
      ]);
    });

    it('rejects >8192-char URLs, >64 params, protocol-relative, backslash, non-http(s), control chars, lone surrogates, and hostile nextUrl with 400 INVALID_QUERY WITHOUT charging rate limiter', async () => {
      const { proxy: revokedReq, revoke: revokeReq } = Proxy.revocable({}, {});
      revokeReq();

      const over8192Prefix = `${BASE_URL}?pad=`;
      const over8192 = `${over8192Prefix}${'a'.repeat(8_193 - over8192Prefix.length)}`;
      assert.equal(over8192.length, 8_193);

      const over64Qs = Array.from({ length: 65 }, (_, i) => `p${i}=1`).join(
        '&'
      );

      const hostileRequests: Array<[string, unknown]> = [
        ['>8192-char request.url', { url: over8192, headers: new Headers() }],
        [
          '>64 query params in request.url',
          { url: `${BASE_URL}?${over64Qs}`, headers: new Headers() },
        ],
        [
          'protocol-relative //',
          {
            url: '//evil.example/api/v1/rate/places/x/google-photos',
            headers: new Headers(),
          },
        ],
        [
          'trimmed protocol-relative //',
          { url: '  //evil.example/path', headers: new Headers() },
        ],
        [
          'backslash /\\',
          { url: '/\\evil.example/path', headers: new Headers() },
        ],
        [
          'leading backslash \\',
          { url: '\\evil.example/path', headers: new Headers() },
        ],
        [
          'javascript: scheme',
          { url: 'javascript:alert(1)', headers: new Headers() },
        ],
        [
          'data: scheme',
          { url: 'data:text/plain,hello', headers: new Headers() },
        ],
        ['file: scheme', { url: 'file:///etc/passwd', headers: new Headers() }],
        [
          'ftp: scheme',
          { url: 'ftp://rate.vn/google-photos', headers: new Headers() },
        ],
        [
          'NUL control char in URL',
          { url: `${BASE_URL}?skip=1\u0000`, headers: new Headers() },
        ],
        [
          'CRLF control char in URL',
          { url: `${BASE_URL}?skip=1\r\n`, headers: new Headers() },
        ],
        [
          'percent-encoded control char in query value',
          { url: `${BASE_URL}?skip=%00`, headers: new Headers() },
        ],
        [
          'raw high lone surrogate in URL',
          { url: `${BASE_URL}?a=\uD800`, headers: new Headers() },
        ],
        [
          'raw low lone surrogate in URL',
          { url: `${BASE_URL}?a=\uDC00`, headers: new Headers() },
        ],
        ['empty string URL', { url: '', headers: new Headers() }],
        ['whitespace URL', { url: '   ', headers: new Headers() }],
        ['non-string request.url', { url: 12345, headers: new Headers() }],
        ['missing url and nextUrl', { headers: new Headers() }],
        ['null request', null],
        ['undefined request', undefined],
        ['primitive request', 'https://rate.vn'],
        ['array request', []],
        ['revoked Proxy request', revokedReq],
        [
          'throwing request.nextUrl getter',
          {
            headers: new Headers(),
            get nextUrl() {
              throw new Error('nextUrl getter exploded');
            },
          },
        ],
        [
          'throwing request.url getter even with valid nextUrl',
          {
            headers: new Headers(),
            nextUrl: { searchParams: new URLSearchParams('skip=1') },
            get url() {
              throw new Error('url getter exploded');
            },
          },
        ],
        [
          'nextUrl null',
          { url: BASE_URL, nextUrl: null, headers: new Headers() },
        ],
        [
          'nextUrl.href non-string with valid request.url',
          { url: BASE_URL, nextUrl: { href: 42 }, headers: new Headers() },
        ],
        [
          'nextUrl.href >8192 with valid request.url',
          {
            url: BASE_URL,
            nextUrl: { href: over8192 },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.href protocol-relative with valid request.url',
          {
            url: BASE_URL,
            nextUrl: { href: '//evil.example/google-photos' },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.href javascript: with valid request.url',
          {
            url: BASE_URL,
            nextUrl: { href: 'javascript:alert(1)' },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.href lone surrogate with valid request.url',
          {
            url: BASE_URL,
            nextUrl: { href: `${BASE_URL}?a=\uD800` },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.searchParams >64 params with valid request.url',
          {
            url: BASE_URL,
            nextUrl: { searchParams: new URLSearchParams(over64Qs) },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.searchParams >8192 total chars with valid request.url',
          {
            url: BASE_URL,
            nextUrl: {
              searchParams: new URLSearchParams([['pad', 'x'.repeat(8_200)]]),
            },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.searchParams control char value with valid request.url',
          {
            url: BASE_URL,
            nextUrl: {
              searchParams: {
                entries: () => [['skip', '1\n']],
              },
            },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.searchParams lone surrogate value with valid request.url',
          {
            url: BASE_URL,
            nextUrl: {
              searchParams: {
                entries: () => [['skip', '\uD800']],
              },
            },
            headers: new Headers(),
          },
        ],
        [
          'nextUrl.searchParams non-string entry with valid request.url',
          {
            url: BASE_URL,
            nextUrl: {
              searchParams: {
                entries: () => [['skip', 1]],
              },
            },
            headers: new Headers(),
          },
        ],
        [
          'invalid request.url with valid nextUrl.searchParams',
          {
            url: '//evil.example/bad',
            nextUrl: { searchParams: new URLSearchParams('skip=1') },
            headers: new Headers(),
          },
        ],
      ];

      for (const [label, badReq] of hostileRequests) {
        const harness = makeDeps();
        const res = await handleGooglePhotosRequest(
          badReq as Request,
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 400, `${label}: expected 400`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'INVALID_QUERY',
          error: 'Invalid request URL',
        });
        assert.equal(
          harness.allowCalls,
          0,
          `${label}: must NOT charge rate limiter`
        );
        assert.equal(harness.loadCalls, 0, `${label}: must NOT call loadPlace`);
        assert.equal(
          harness.asked.length,
          0,
          `${label}: must NOT call fetchPhotos`
        );
      }

      // Verify real googleGalleryRateLimiter bucket is NOT charged by 20 bad URLs
      const ip = nextIp();
      for (let i = 0; i < 20; i += 1) {
        const badRes = await handleGooglePhotosRequest(
          {
            url: '//evil.example/attack',
            headers: new Headers({ 'x-forwarded-for': ip }),
          } as unknown as Request,
          PLACE_ID
        );
        assert.equal(badRes.status, 400);
      }
      const afterBadRes = await handleGooglePhotosRequest(
        new Request(BASE_URL, { headers: { 'x-forwarded-for': ip } }),
        'not-a-uuid'
      );
      assert.equal(
        afterBadRes.status,
        404,
        'valid request after 20 invalid URLs must not be rate limited'
      );
    });
  });

  describe('4. Hostile context?.params, resolved?.id, deps, options, place, set, headers, and prototype pollution guards', () => {
    it('guards route.ts context?.params and resolved?.id against hostile shapes, throwing getters, revoked proxies, and prototype pollution', async () => {
      const { proxy: revokedCtx, revoke: revokeCtx } = Proxy.revocable({}, {});
      revokeCtx();
      const { proxy: revokedResolved, revoke: revokeResolved } =
        Proxy.revocable({}, {});
      revokeResolved();

      const ownProtoCtx = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(ownProtoCtx, '__proto__', {
        value: { params: Promise.resolve({ id: PLACE_ID }) },
        enumerable: true,
        configurable: true,
      });

      const ownProtoResolved = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(ownProtoResolved, '__proto__', {
        value: { id: PLACE_ID },
        enumerable: true,
        configurable: true,
      });

      const throwingParamsCtx = Object.defineProperty({}, 'params', {
        get() {
          throw new Error('params getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingThenParams = Object.defineProperty({}, 'then', {
        get() {
          throw new Error('then getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const hostileContexts: Array<[string, unknown]> = [
        ['null context', null],
        ['undefined context', undefined],
        ['primitive context', 'bad'],
        ['array context', []],
        ['revoked Proxy context', revokedCtx],
        ['own __proto__ context', ownProtoCtx],
        ['throwing context.params getter', throwingParamsCtx],
        [
          'delegated context',
          Object.create({ params: Promise.resolve({ id: PLACE_ID }) }),
        ],
        ['null params', { params: null }],
        ['undefined params', { params: undefined }],
        ['throwing params.then getter', { params: throwingThenParams }],
        ['resolved null', { params: Promise.resolve(null) }],
        ['resolved primitive', { params: Promise.resolve(PLACE_ID) }],
        ['resolved array', { params: Promise.resolve([PLACE_ID]) }],
        [
          'resolved revoked Proxy',
          { params: Promise.resolve(revokedResolved) },
        ],
        [
          'resolved own __proto__',
          { params: Promise.resolve(ownProtoResolved) },
        ],
        [
          'resolved delegated id',
          { params: Promise.resolve(Object.create({ id: PLACE_ID })) },
        ],
        ['resolved non-string id', { params: Promise.resolve({ id: 123 }) }],
      ];

      for (const [label, ctx] of hostileContexts) {
        const res = await googlePhotosRoute.GET(
          new Request(BASE_URL),
          ctx as { params: Promise<{ id: string }> }
        );
        assert.equal(res.status, 404, `${label}: expected 404`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { error: 'Not found' });
      }

      // Prototype-polluted Object.prototype.params / id must be ignored
      await withPollutedObjectPrototype(
        {
          params: {
            value: Promise.resolve({ id: PLACE_ID }),
            configurable: true,
            writable: true,
          },
          id: {
            value: PLACE_ID,
            configurable: true,
            writable: true,
          },
        },
        async () => {
          const emptyCtxRes = await googlePhotosRoute.GET(
            new Request(BASE_URL),
            {} as { params: Promise<{ id: string }> }
          );
          assert.equal(emptyCtxRes.status, 404);
          assertBaseSecurityHeaders(emptyCtxRes, 'polluted params');

          const emptyResolvedRes = await googlePhotosRoute.GET(
            new Request(BASE_URL),
            { params: Promise.resolve({} as { id: string }) }
          );
          assert.equal(emptyResolvedRes.status, 404);
          assertBaseSecurityHeaders(emptyResolvedRes, 'polluted id');

          // Plain non-Promise params object is still accepted cleanly
          const syncBadUrlRes = await googlePhotosRoute.GET(
            {
              url: '//evil.example/x',
              headers: new Headers(),
            } as unknown as Request,
            { params: { id: PLACE_ID } as unknown as Promise<{ id: string }> }
          );
          assert.equal(syncBadUrlRes.status, 400);
          assertBaseSecurityHeaders(syncBadUrlRes, 'sync params');
        }
      );
    });

    it('guards deps and request.headers against hostile shapes, throwing getters, revoked proxies, and prototype pollution', async () => {
      const { proxy: revokedDeps, revoke: revokeDeps } = Proxy.revocable(
        {},
        {}
      );
      revokeDeps();

      const ownProtoDeps = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(ownProtoDeps, '__proto__', {
        value: makeDeps().deps,
        enumerable: true,
        configurable: true,
      });

      const throwingAllowDeps = Object.defineProperty(
        {
          loadPlace: async () => null,
          fetchPhotos: async () => null,
        },
        'allow',
        {
          get() {
            throw new Error('allow getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingLoadDeps = Object.defineProperty(
        {
          allow: () => true,
          fetchPhotos: async () => null,
        },
        'loadPlace',
        {
          get() {
            throw new Error('loadPlace getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingFetchDeps = Object.defineProperty(
        {
          allow: () => true,
          loadPlace: async () => null,
        },
        'fetchPhotos',
        {
          get() {
            throw new Error('fetchPhotos getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingCheckDeps = Object.defineProperty(
        {
          allow: () => true,
          loadPlace: async () => null,
          fetchPhotos: async () => null,
        },
        'checkRateLimit',
        {
          get() {
            throw new Error('checkRateLimit getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const hostileDepsCases: Array<[string, unknown]> = [
        ['null deps', null],
        ['primitive deps', 'bad'],
        ['array deps', []],
        ['revoked Proxy deps', revokedDeps],
        ['own __proto__ deps', ownProtoDeps],
        ['delegated deps', Object.create(makeDeps().deps)],
        ['empty deps {}', {}],
        ['throwing deps.allow getter', throwingAllowDeps],
        ['throwing deps.loadPlace getter', throwingLoadDeps],
        ['throwing deps.fetchPhotos getter', throwingFetchDeps],
        ['throwing deps.checkRateLimit getter', throwingCheckDeps],
        [
          'non-function deps.allow',
          {
            allow: 'yes',
            loadPlace: async () => null,
            fetchPhotos: async () => null,
          },
        ],
        [
          'non-function deps.checkRateLimit',
          {
            allow: () => true,
            checkRateLimit: 123,
            loadPlace: async () => null,
            fetchPhotos: async () => null,
          },
        ],
      ];

      for (const [label, badDeps] of hostileDepsCases) {
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          badDeps as GalleryDeps
        );
        assert.equal(res.status, 200, `${label}: expected fail-open 200`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
      }

      // Throwing request.headers or headers.get getter fails open with 0 DB/Google calls
      for (const [label, hostileReq] of [
        [
          'throwing request.headers getter',
          {
            url: BASE_URL,
            get headers() {
              throw new Error('headers getter exploded');
            },
          },
        ],
        [
          'throwing headers.get getter',
          {
            url: BASE_URL,
            headers: {
              get get() {
                throw new Error('headers.get getter exploded');
              },
            },
          },
        ],
      ] as const) {
        const harness = makeDeps();
        const res = await handleGooglePhotosRequest(
          hostileReq as unknown as Request,
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label}: expected fail-open 200`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.loadCalls, 0);
        assert.equal(harness.asked.length, 0);
      }

      // Prototype-polluted Object.prototype.checkRateLimit / url / nextUrl / headers must be ignored
      await withPollutedObjectPrototype(
        {
          checkRateLimit: {
            value: () => ({
              allowed: false,
              limit: 999,
              remaining: 0,
              resetSeconds: 999,
            }),
            configurable: true,
            writable: true,
          },
          url: {
            value: BASE_URL,
            configurable: true,
            writable: true,
          },
          nextUrl: {
            value: { href: `${BASE_URL}?skip=1` },
            configurable: true,
            writable: true,
          },
          headers: {
            value: new Headers({ 'x-forwarded-for': '192.0.2.99' }),
            configurable: true,
            writable: true,
          },
        },
        async () => {
          const harness = makeDeps();
          const res = await handleGooglePhotosRequest(
            new Request(BASE_URL),
            PLACE_ID,
            harness.deps
          );
          assert.equal(
            res.status,
            200,
            'polluted Object.prototype.checkRateLimit must not override custom deps.allow'
          );
          assert.equal(harness.allowCalls, 1);

          // Request missing own url/nextUrl must NOT read polluted Object.prototype.url/nextUrl
          const emptyReqRes = await handleGooglePhotosRequest(
            {} as Request,
            PLACE_ID,
            makeDeps().deps
          );
          assert.equal(emptyReqRes.status, 400);
          assertBaseSecurityHeaders(
            emptyReqRes,
            'polluted url/nextUrl ignored'
          );
        }
      );
    });

    it('guards loadGalleryPlace options against hostile shapes, throwing getters, revoked proxies, and prototype pollution', async () => {
      const { proxy: revokedOpts, revoke: revokeOpts } = Proxy.revocable(
        {},
        {}
      );
      revokeOpts();

      const ownProtoOpts = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(ownProtoOpts, '__proto__', {
        value: {
          client: makeMasterClient({ data: null, error: null, status: 200 }),
        },
        enumerable: true,
        configurable: true,
      });

      const throwingClientOpts = Object.defineProperty({}, 'client', {
        get() {
          throw new Error('client getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingSummaryOpts = Object.defineProperty(
        { client: makeMasterClient({ data: null, error: null, status: 200 }) },
        'getPlacePhotosSummaryResult',
        {
          get() {
            throw new Error('summary option getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingGoogleIdOpts = Object.defineProperty(
        { client: makeMasterClient({ data: null, error: null, status: 200 }) },
        'getPlaceGooglePlaceId',
        {
          get() {
            throw new Error('googleId option getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const badOptions: Array<[string, unknown]> = [
        ['null options', null],
        ['primitive options', 'bad'],
        ['array options', []],
        ['revoked Proxy options', revokedOpts],
        ['own __proto__ options', ownProtoOpts],
        [
          'delegated options',
          Object.create({
            client: makeMasterClient({ data: null, error: null, status: 200 }),
          }),
        ],
        ['throwing client getter', throwingClientOpts],
        ['throwing getPlacePhotosSummaryResult getter', throwingSummaryOpts],
        ['throwing getPlaceGooglePlaceId getter', throwingGoogleIdOpts],
        ['primitive client', { client: 'bad' }],
        ['array client', { client: [] }],
        ['non-function summary option', { getPlacePhotosSummaryResult: 123 }],
        ['non-function googleId option', { getPlaceGooglePlaceId: 'bad' }],
      ];

      for (const [label, opts] of badOptions) {
        await assert.rejects(
          () => loadGalleryPlace(PLACE_ID, opts as never),
          `${label}: loadGalleryPlace must reject`
        );
        const harness = makeDeps({
          loadPlace: (id) => loadGalleryPlace(id, opts as never),
        });
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          harness.deps
        );
        assert.equal(
          res.status,
          200,
          `${label}: route must fail open with 200`
        );
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.asked.length, 0);
      }

      // Polluted Object.prototype.from must not validate an empty `{}` client object
      await withPollutedObjectPrototype(
        {
          from: {
            value: () => {
              throw new Error('polluted Object.prototype.from called');
            },
            configurable: true,
            writable: true,
          },
          getPlaceGooglePlaceId: {
            value: async () => 'ChIJpolluted0000000000',
            configurable: true,
            writable: true,
          },
        },
        async () => {
          await assert.rejects(() =>
            loadGalleryPlace(PLACE_ID, { client: {} as never })
          );
        }
      );
    });

    it('guards place and set reads against throwing getters, revoked proxies, own __proto__, malformed fields, and prototype pollution', async () => {
      const { proxy: revokedPlace, revoke: revokePlace } = Proxy.revocable(
        {},
        {}
      );
      revokePlace();
      const { proxy: revokedSet, revoke: revokeSet } = Proxy.revocable({}, {});
      revokeSet();

      const throwingPlace = Object.defineProperty(
        { storedPhotoCount: 0, approvedPhotoCount: 0 },
        'googlePlaceId',
        {
          get() {
            throw new Error('googlePlaceId getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const badPlaces: Array<[string, unknown]> = [
        ['undefined place', undefined],
        ['primitive place', 'bad'],
        ['array place', []],
        ['revoked Proxy place', revokedPlace],
        [
          'delegated place',
          Object.create({
            googlePlaceId: GOOGLE_PID,
            storedPhotoCount: 0,
            approvedPhotoCount: 0,
          }),
        ],
        ['throwing googlePlaceId getter', throwingPlace],
        [
          'negative storedPhotoCount',
          {
            googlePlaceId: GOOGLE_PID,
            storedPhotoCount: -1,
            approvedPhotoCount: 0,
          },
        ],
        [
          'negative zero approvedPhotoCount',
          {
            googlePlaceId: GOOGLE_PID,
            storedPhotoCount: 0,
            approvedPhotoCount: -0,
          },
        ],
        [
          'non-string googlePlaceId',
          { googlePlaceId: 123, storedPhotoCount: 0, approvedPhotoCount: 0 },
        ],
        [
          'control char googlePlaceId',
          {
            googlePlaceId: `${GOOGLE_PID}\n`,
            storedPhotoCount: 0,
            approvedPhotoCount: 0,
          },
        ],
      ];

      for (const [label, badPlace] of badPlaces) {
        const harness = makeDeps({
          loadPlace: async () => badPlace as never,
        });
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label}: expected fail-open 200`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.asked.length, 0);
      }

      // Hostile `set` returned by fetchPhotos must fail open to 200 with fallback mapsUri and nosniff
      const ownProtoSet = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(ownProtoSet, '__proto__', {
        value: SAMPLE_PHOTO_SET,
        enumerable: true,
        configurable: true,
      });

      const throwingPhotosSet = Object.defineProperty(
        { mapsUri: 'https://maps.google.com/?cid=1' },
        'photos',
        {
          get() {
            throw new Error('photos getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingMapsUriSet = Object.defineProperty(
        { photos: SAMPLE_PHOTO_SET.photos },
        'mapsUri',
        {
          get() {
            throw new Error('mapsUri getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingPhotoElement: unknown[] = [];
      Object.defineProperty(throwingPhotoElement, '0', {
        get() {
          throw new Error('photos[0] getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingPhotoUri = Object.defineProperty(
        { width: 100, height: 100, attributions: [] },
        'uri',
        {
          get() {
            throw new Error('photo.uri getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const badSets: Array<[string, unknown]> = [
        ['revoked Proxy set', revokedSet],
        ['own __proto__ set', ownProtoSet],
        ['primitive set', 'bad'],
        ['array set', []],
        ['delegated set', Object.create(SAMPLE_PHOTO_SET)],
        ['throwing set.photos getter', throwingPhotosSet],
        ['throwing set.mapsUri getter', throwingMapsUriSet],
        ['non-array set.photos', { photos: 'evil', mapsUri: null }],
        [
          'throwing photos[0] getter',
          { photos: throwingPhotoElement, mapsUri: null },
        ],
        [
          'throwing photo.uri getter',
          { photos: [throwingPhotoUri], mapsUri: null },
        ],
        [
          'control char mapsUri',
          { photos: [], mapsUri: 'https://maps.google.com/\r\n' },
        ],
      ];

      for (const [label, badSet] of badSets) {
        const harness = makeDeps({
          fetchPhotos: async () => badSet as never,
        });
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label}: expected fail-open 200`);
        assertBaseSecurityHeaders(res, label);
        assert.deepEqual(await res.json(), {
          photos: [],
          mapsUri: FALLBACK_MAPS_URI,
        });
      }

      // Prototype-polluted Object.prototype.photos / mapsUri must be ignored on empty plain `{}` set
      await withPollutedObjectPrototype(
        {
          photos: {
            value: SAMPLE_PHOTO_SET.photos,
            configurable: true,
            writable: true,
          },
          mapsUri: {
            value: 'https://evil.example/polluted',
            configurable: true,
            writable: true,
          },
        },
        async () => {
          const harness = makeDeps({
            fetchPhotos: async () => ({}) as never,
          });
          const res = await handleGooglePhotosRequest(
            new Request(BASE_URL),
            PLACE_ID,
            harness.deps
          );
          assert.equal(res.status, 200);
          assertBaseSecurityHeaders(res, 'polluted set ignored');
          assert.deepEqual(await res.json(), {
            photos: [],
            mapsUri: FALLBACK_MAPS_URI,
          });
        }
      );
    });
  });
});
