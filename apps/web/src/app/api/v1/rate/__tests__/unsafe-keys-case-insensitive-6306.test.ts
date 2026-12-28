import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as AdminBusinessesRouteModule from '../admin/businesses/route';
import type * as AdminPlaceClaimsRouteModule from '../admin/place-claims/route';
import type * as AdminPlacePhotosRouteModule from '../admin/place-photos/route';
import type * as SocialLinkRouteModule from '../products/[slug]/social-link/route';
import type * as GooglePhotosRouteModule from '../places/[id]/google-photos/route';
import type * as ReviewsItemRouteModule from '../reviews/[id]/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/admin/businesses/route.ts',
  'src/app/api/v1/rate/admin/place-claims/route.ts',
  'src/app/api/v1/rate/admin/place-photos/route.ts',
  'src/app/api/v1/rate/products/[slug]/social-link/route.ts',
  'src/app/api/v1/rate/places/[id]/google-photos/route.ts',
  'src/app/api/v1/rate/reviews/[id]/route.ts',
] as const;

const LOWER_UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const MIXED_UNSAFE_KEYS = ['__PROTO__', 'Constructor', 'Prototype'] as const;
const LONE_SURROGATE_UNSAFE_KEYS = [
  '__PRO\uD800TO__',
  'Con\uD800structor',
  'Proto\uDFFFtype',
  '__pro\uDC00to__',
  'cOn\uDBFFStRuCtOr',
] as const;

const ALL_UNSAFE_VARIANTS = [
  ...LOWER_UNSAFE_KEYS,
  ...MIXED_UNSAFE_KEYS,
  ...LONE_SURROGATE_UNSAFE_KEYS,
] as const;

const ADMIN_SECRET = 'test-secret-6306';
const SAMPLE_UUID = '11111111-1111-4111-8111-111111116306';
const SAMPLE_MASTER_ID = '22222222-2222-4222-8222-222222226306';
const SAMPLE_REVIEW_ID = '33333333-3333-4333-8333-333333336306';
const SAMPLE_USER_ID = '44444444-4444-4444-8444-444444446306';
const SAMPLE_ISO = '2026-12-28T00:00:00.000Z';

function escapeLoneSurrogatesForJson(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  });
}

function attachOwnKey<T extends object>(
  target: T,
  key: string,
  enumerable: boolean
): T {
  Object.defineProperty(target, key, {
    value: { polluted: true },
    enumerable,
    writable: true,
    configurable: true,
  });
  return target;
}

function makeThrowingOwnKeysProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('ownKeys trap exploded');
    },
  });
}

function makeHostileObjects<T extends object>(
  baseFactory: () => T
): Array<{
  readonly label: string;
  readonly value: T;
}> {
  const cases: Array<{ readonly label: string; readonly value: T }> = [];
  for (const key of ALL_UNSAFE_VARIANTS) {
    cases.push({
      label: `enumerable own "${escapeLoneSurrogatesForJson(key)}"`,
      value: attachOwnKey(baseFactory(), key, true),
    });
  }
  for (const key of ['__PROTO__', 'Constructor', '__PRO\uD800TO__'] as const) {
    cases.push({
      label: `non-enumerable own "${escapeLoneSurrogatesForJson(key)}"`,
      value: attachOwnKey(baseFactory(), key, false),
    });
  }
  cases.push({
    label: 'throwing Proxy ownKeys',
    value: makeThrowingOwnKeysProxy(baseFactory()),
  });
  return cases;
}

function withPatchedModules<T>(
  moduleId: string,
  mocks: Record<string, unknown>,
  fn: (mod: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const resolvedPath = require.resolve(moduleId);
  const prevEntry = require.cache[resolvedPath];
  delete require.cache[resolvedPath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(resolvedPath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[resolvedPath] = prevEntry;
      } else {
        delete require.cache[resolvedPath];
      }
    }
  })();
}

function rawJsonRequest(
  url: string,
  method: string,
  rawBody: string,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: rawBody,
  });
}

function assertObjectPrototypeClean(): void {
  assert.equal(
    Object.hasOwn(Object.prototype, 'polluted'),
    false,
    'Object.prototype must remain clean'
  );
}

describe('Case-insensitive and lone-surrogate unsafe-key hardening across 6 web/admin routes (DOS/Rate#6306)', () => {
  it('source guard: uses isUnsafeKey with surrogate stripping and inspects all Reflect.ownKeys string entries', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');

      // Direct UNSAFE_OBJECT_KEYS.has(...) is only allowed inside isUnsafeKey.
      const directCalls = [...source.matchAll(/UNSAFE_OBJECT_KEYS\.has\(/g)];
      assert.equal(
        directCalls.length,
        2,
        `${relPath}: expected exactly 2 UNSAFE_OBJECT_KEYS.has(...) calls inside isUnsafeKey, found ${directCalls.length}`
      );
      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{[\s\S]*?UNSAFE_OBJECT_KEYS\.has\(key\.toLowerCase\(\)\)[\s\S]*?sanitizeLoneSurrogates\(key\)[\s\S]*?UNSAFE_OBJECT_KEYS\.has\(cleaned\.toLowerCase\(\)\)/,
        `${relPath}: missing canonical case-insensitive + surrogate-cleaned isUnsafeKey helper`
      );
      assert.doesNotMatch(
        source,
        /===\s*'__proto__'/,
        `${relPath}: must not compare Reflect.ownKeys entries only against '__proto__'`
      );
      assert.doesNotMatch(
        source,
        /^\s*Reflect\.ownKeys\([^)]+\);\s*$/m,
        `${relPath}: must not discard the result of Reflect.ownKeys(...)`
      );
    }
  });

  it('1. admin/businesses rejects mixed-case and lone-surrogate unsafe keys on PATCH body, GET list, and response headers', async () => {
    const realBusinesses = require('@/server/rate/businesses') as Record<
      string,
      unknown
    >;
    let nextHeadersResult: unknown = {
      origin: 'https://rate.vn',
      originAllowed: true,
      headers: { Vary: 'Origin' },
    };
    let nextListResult: unknown = { ok: true, businesses: [] };

    await withPatchedModules<typeof AdminBusinessesRouteModule>(
      '../admin/businesses/route',
      {
        '@/server/rate/businesses': {
          ...realBusinesses,
          buildBusinessApiResponseHeaders: () => nextHeadersResult,
          verifyBusinessAdminSecret: () => ({
            configured: true,
            authorized: true,
          }),
          getBusinessesAdminClient: () => ({}),
          listAdminBusinesses: async () => nextListResult,
        },
      },
      async (route) => {
        for (const variant of ALL_UNSAFE_VARIANTS) {
          const rawKey = escapeLoneSurrogatesForJson(variant);
          const body = `{"${rawKey}":{"polluted":true},"entity":"business","business_id":"${SAMPLE_UUID}","status":"verified"}`;
          const res = await route.PATCH(
            rawJsonRequest(
              'https://rate.vn/api/v1/rate/admin/businesses',
              'PATCH',
              body,
              { authorization: `Bearer ${ADMIN_SECRET}` }
            )
          );
          assert.equal(
            res.status,
            400,
            `businesses PATCH body key "${rawKey}" must return 400`
          );
          assert.equal(res.headers.get('cache-control'), 'private, no-store');
        }

        for (const c of makeHostileObjects(() => ({
          ok: true,
          businesses: [],
        }))) {
          nextListResult = c.value;
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `businesses GET result ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => [] as unknown[])) {
          nextListResult = { ok: true, businesses: c.value };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `businesses GET array ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => ({
          Vary: 'Origin',
          'X-Test-Header': 'ok',
        }))) {
          nextListResult = { ok: true, businesses: [] };
          nextHeadersResult = {
            origin: 'https://rate.vn',
            originAllowed: true,
            headers: c.value,
          };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('x-test-header'),
            null,
            `businesses hostile headers ${c.label} must be dropped`
          );
          assert.equal(res.headers.get('cache-control'), 'private, no-store');
        }
      }
    );

    assertObjectPrototypeClean();
  });

  it('2. admin/place-claims rejects mixed-case and lone-surrogate unsafe keys on PATCH body, GET list, and response headers', async () => {
    const realPlaceClaims = require('@/server/rate/place-claims') as Record<
      string,
      unknown
    >;
    let nextHeadersResult: unknown = {
      origin: 'https://rate.vn',
      originAllowed: true,
      headers: { Vary: 'Origin' },
    };
    let nextListResult: unknown = { ok: true, claims: [] };

    await withPatchedModules<typeof AdminPlaceClaimsRouteModule>(
      '../admin/place-claims/route',
      {
        '@/server/rate/place-claims': {
          ...realPlaceClaims,
          buildPlaceClaimsResponseHeaders: () => nextHeadersResult,
          verifyPlaceClaimAdminSecret: () => ({
            configured: true,
            authorized: true,
          }),
          getPlaceClaimsAdminClient: () => ({}),
          listAdminPlaceClaims: async () => nextListResult,
        },
      },
      async (route) => {
        for (const variant of ALL_UNSAFE_VARIANTS) {
          const rawKey = escapeLoneSurrogatesForJson(variant);
          const body = `{"${rawKey}":{"polluted":true},"claim_id":"${SAMPLE_UUID}","status":"verified"}`;
          const res = await route.PATCH(
            rawJsonRequest(
              'https://rate.vn/api/v1/rate/admin/place-claims',
              'PATCH',
              body,
              { authorization: `Bearer ${ADMIN_SECRET}` }
            )
          );
          assert.equal(
            res.status,
            400,
            `place-claims PATCH body key "${rawKey}" must return 400`
          );
          assert.equal(res.headers.get('cache-control'), 'private, no-store');
        }

        for (const c of makeHostileObjects(() => ({
          ok: true,
          claims: [],
        }))) {
          nextListResult = c.value;
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `place-claims GET result ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => [] as unknown[])) {
          nextListResult = { ok: true, claims: c.value };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `place-claims GET array ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => ({
          Vary: 'Origin',
          'X-Test-Header': 'ok',
        }))) {
          nextListResult = { ok: true, claims: [] };
          nextHeadersResult = {
            origin: 'https://rate.vn',
            originAllowed: true,
            headers: c.value,
          };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('x-test-header'),
            null,
            `place-claims hostile headers ${c.label} must be dropped`
          );
        }
      }
    );

    assertObjectPrototypeClean();
  });

  it('3. admin/place-photos rejects mixed-case and lone-surrogate unsafe keys on PATCH body, GET rows, and response headers', async () => {
    const realPlacePhotos = require('@/server/rate/place-photos') as Record<
      string,
      unknown
    >;
    let nextHeadersResult: unknown = {
      origin: 'https://rate.vn',
      originAllowed: true,
      headers: { Vary: 'Origin' },
    };
    let nextEnvelopeResult: unknown = { ok: true, data: [], status: 200 };

    const makeAdminClient = () => ({
      schema() {
        return {
          from() {
            const chain = {
              select: () => chain,
              order: () => chain,
              limit: () => chain,
              eq: () => chain,
              gt: () => chain,
              or: async () => ({ data: [], error: null, status: 200 }),
            };
            return chain;
          },
        };
      },
    });

    await withPatchedModules<typeof AdminPlacePhotosRouteModule>(
      '../admin/place-photos/route',
      {
        '@/server/rate/place-photos': {
          ...realPlacePhotos,
          buildPlacePhotosResponseHeaders: () => nextHeadersResult,
          verifyPlacePhotoAdminSecret: () => ({
            configured: true,
            authorized: true,
          }),
          getPlacePhotosAdminClient: () => makeAdminClient(),
          validatePlacePhotoPostgrestEnvelope: () => nextEnvelopeResult,
          batchLookupPlaceSummaries: async () => new Map(),
        },
      },
      async (route) => {
        for (const variant of ALL_UNSAFE_VARIANTS) {
          const rawKey = escapeLoneSurrogatesForJson(variant);
          const body = `{"${rawKey}":{"polluted":true},"photo_id":"${SAMPLE_UUID}","action":"approve"}`;
          const res = await route.PATCH(
            rawJsonRequest(
              'https://rate.vn/api/v1/rate/admin/place-photos',
              'PATCH',
              body,
              { authorization: `Bearer ${ADMIN_SECRET}` }
            )
          );
          assert.equal(
            res.status,
            400,
            `place-photos PATCH body key "${rawKey}" must return 400`
          );
          assert.equal(res.headers.get('cache-control'), 'private, no-store');
        }

        for (const c of makeHostileObjects(() => [] as unknown[])) {
          nextEnvelopeResult = { ok: true, data: c.value, status: 200 };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `place-photos GET array ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => ({ id: SAMPLE_UUID }))) {
          nextEnvelopeResult = { ok: true, data: [c.value], status: 200 };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(
            res.status,
            503,
            `place-photos GET row ${c.label} must return 503`
          );
        }

        for (const c of makeHostileObjects(() => ({
          Vary: 'Origin',
          'X-Test-Header': 'ok',
        }))) {
          nextEnvelopeResult = { ok: true, data: [], status: 200 };
          nextHeadersResult = {
            origin: 'https://rate.vn',
            originAllowed: true,
            headers: c.value,
          };
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
              headers: { authorization: `Bearer ${ADMIN_SECRET}` },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('x-test-header'),
            null,
            `place-photos hostile headers ${c.label} must be dropped`
          );
        }
      }
    );

    assertObjectPrototypeClean();
  });

  it('4. products/[slug]/social-link inspects all Reflect.ownKeys entries for mixed-case and lone-surrogate unsafe keys', async () => {
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    let nextQueryResult: unknown = { status: 200, error: null, data: [] };

    const mockRateClient = {
      from() {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          insert: () => chain,
          single: async () => nextQueryResult,
          limit: async () => nextQueryResult,
        };
        return chain;
      },
    };

    await withPatchedModules<typeof SocialLinkRouteModule>(
      '../products/[slug]/social-link/route',
      {
        '@/server/rate/request-auth': {
          ...realAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            userId: SAMPLE_USER_ID,
            user: {
              id: SAMPLE_USER_ID,
              is_anonymous: false,
              email_confirmed_at: '2025-01-01T00:00:00.000Z',
              created_at: '2025-01-01T00:00:00.000Z',
            },
            rateClient: mockRateClient,
          }),
        },
      },
      async (route) => {
        const validRow = {
          id: SAMPLE_UUID,
          source_platform: 'youtube',
          canonical_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          status: 'pending',
          created_at: SAMPLE_ISO,
        };

        // Clean GET succeeds
        nextQueryResult = { status: 200, error: null, data: [validRow] };
        const cleanRes = await route.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`
          ),
          { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
        );
        assert.equal(cleanRes.status, 200);

        // Hostile params rejected
        for (const c of makeHostileObjects(() => ({
          slug: SAMPLE_MASTER_ID,
        }))) {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`
            ),
            {
              params: Promise.resolve(c.value as unknown as { slug: string }),
            }
          );
          assert.equal(
            res.status,
            400,
            `social-link GET params ${c.label} must return 400`
          );
        }

        // Hostile envelope rejected (isSafePlainRecord)
        for (const c of makeHostileObjects(() => ({
          status: 200,
          error: null,
          data: [validRow],
        }))) {
          nextQueryResult = c.value;
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`
            ),
            { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `social-link GET envelope ${c.label} must return 503`
          );
        }

        // Hostile data array rejected (extractDensePlainRecordArray)
        for (const c of makeHostileObjects(() => [validRow] as unknown[])) {
          nextQueryResult = { status: 200, error: null, data: c.value };
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`
            ),
            { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `social-link GET array ${c.label} must return 503`
          );
        }

        // Hostile row inside data array rejected
        for (const c of makeHostileObjects(() => ({ ...validRow }))) {
          nextQueryResult = { status: 200, error: null, data: [c.value] };
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`
            ),
            { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `social-link GET row ${c.label} must return 503`
          );
        }

        // Hostile POST body rejected
        for (const variant of ALL_UNSAFE_VARIANTS) {
          const rawKey = escapeLoneSurrogatesForJson(variant);
          const body = `{"${rawKey}":{"polluted":true},"action":"submit","url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}`;
          const res = await route.POST(
            rawJsonRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`,
              'POST',
              body
            ),
            { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
          );
          assert.equal(
            res.status,
            400,
            `social-link POST body key "${rawKey}" must return 400`
          );
        }

        // Hostile error object with SQLSTATE 54000 on POST must fail closed as 503 (not 429)
        for (const c of makeHostileObjects(() => ({
          code: '54000',
          message: 'limit exceeded',
        }))) {
          nextQueryResult = { status: 500, error: c.value, data: null };
          const res = await route.POST(
            rawJsonRequest(
              `https://rate.vn/api/v1/rate/products/${SAMPLE_MASTER_ID}/social-link`,
              'POST',
              JSON.stringify({
                action: 'submit',
                url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              })
            ),
            { params: Promise.resolve({ slug: SAMPLE_MASTER_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `social-link hostile POST error ${c.label} must fail closed as 503`
          );
        }
      }
    );

    assertObjectPrototypeClean();
  });

  it('5. places/[id]/google-photos rejects mixed-case and lone-surrogate unsafe own keys on context and params', async () => {
    let handlerCalls = 0;

    await withPatchedModules<typeof GooglePhotosRouteModule>(
      '../places/[id]/google-photos/route',
      {
        '@/server/rate/place-google-photos-api': {
          handleGooglePhotosRequest: async () => {
            handlerCalls += 1;
            return new Response(JSON.stringify({ photos: [], mapsUri: null }), {
              status: 200,
            });
          },
        },
      },
      async (route) => {
        const cleanRes = await route.GET(
          new Request(
            `https://rate.vn/api/v1/rate/places/${SAMPLE_UUID}/google-photos`
          ),
          { params: Promise.resolve({ id: SAMPLE_UUID }) }
        );
        assert.equal(cleanRes.status, 200);
        assert.equal(handlerCalls, 1);

        for (const c of makeHostileObjects(() => ({
          params: Promise.resolve({ id: SAMPLE_UUID }),
        }))) {
          const res = await route.GET(
            new Request(
              `https://rate.vn/api/v1/rate/places/${SAMPLE_UUID}/google-photos`
            ),
            c.value as unknown as { params: Promise<{ id: string }> }
          );
          assert.equal(
            res.status,
            404,
            `google-photos context ${c.label} must return 404`
          );
          assert.equal(handlerCalls, 1);
        }

        for (const c of makeHostileObjects(() => ({ id: SAMPLE_UUID }))) {
          const res = await route.GET(
            new Request(
              `https://rate.vn/api/v1/rate/places/${SAMPLE_UUID}/google-photos`
            ),
            {
              params: Promise.resolve(c.value as unknown as { id: string }),
            }
          );
          assert.equal(
            res.status,
            404,
            `google-photos params ${c.label} must return 404`
          );
          assert.equal(handlerCalls, 1);
        }
      }
    );

    assertObjectPrototypeClean();
  });

  it('6. reviews/[id] rejects mixed-case and lone-surrogate unsafe own keys on params, category lookup, body sanitization, and thrown errors', async () => {
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realReviewV2 = require('@/server/rate/review-v2') as Record<
      string,
      unknown
    >;
    let userSeq = 0;
    let nextCategoryResult: unknown = { published: true, category: null };
    let capturedRpcArgs: Record<string, unknown> | null = null;
    let nextRpcBehavior: () => Promise<unknown> = async () => ({
      ok: true,
      data: {
        id: SAMPLE_REVIEW_ID,
        master_product_id: SAMPLE_MASTER_ID,
        rating_star: 5,
      },
    });

    await withPatchedModules<typeof ReviewsItemRouteModule>(
      '../reviews/[id]/route',
      {
        '@/server/rate/request-auth': {
          ...realAuth,
          authenticateRateRequest: async () => {
            userSeq += 1;
            return {
              ok: true,
              userId: `63060000-0000-4000-8000-${String(userSeq).padStart(12, '0')}`,
              rateClient: { rpc: async () => ({ data: null, error: null }) },
            };
          },
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedPublishedMasterProductCategory: async () =>
            nextCategoryResult,
        },
        '@/server/rate/review-v2': {
          ...realReviewV2,
          buildEditCommunityReviewRpcArgs: (
            id: string,
            input: Record<string, unknown>
          ) => {
            capturedRpcArgs = input;
            return { p_review_id: id };
          },
          executePostgrestRpcEnvelope: async () => nextRpcBehavior(),
        },
      },
      async (route) => {
        // Hostile route params rejected
        for (const c of makeHostileObjects(() => ({ id: SAMPLE_REVIEW_ID }))) {
          const res = await route.PATCH(
            rawJsonRequest(
              `https://rate.vn/api/v1/rate/reviews/${SAMPLE_REVIEW_ID}`,
              'PATCH',
              JSON.stringify({ ratingStar: 5 })
            ),
            {
              params: Promise.resolve(c.value as unknown as { id: string }),
            }
          );
          assert.equal(
            res.status,
            400,
            `reviews/[id] PATCH params ${c.label} must return 400`
          );
        }

        // Mixed-case and lone-surrogate unsafe keys stripped from nested criteriaRatings (v1)
        const unsafeCriteriaEntries = [
          ...ALL_UNSAFE_VARIANTS.map(
            (v) => `"${escapeLoneSurrogatesForJson(v)}":5`
          ),
          '"\\uD800":5',
          '"screen":4',
        ].join(',');
        const sanitizeBody = `{"ratingStar":5,"comment":"Detailed community review with enough characters.","criteriaRatings":{${unsafeCriteriaEntries}}}`;
        capturedRpcArgs = null;
        const cleanRes = await route.PATCH(
          rawJsonRequest(
            `https://rate.vn/api/v1/rate/reviews/${SAMPLE_REVIEW_ID}`,
            'PATCH',
            sanitizeBody
          ),
          { params: Promise.resolve({ id: SAMPLE_REVIEW_ID }) }
        );
        assert.notEqual(
          cleanRes.status,
          400,
          `reviews/[id] clean sanitized PATCH should pass body parsing (got ${cleanRes.status})`
        );
        assert.ok(capturedRpcArgs !== null, 'expected rpc args to be captured');
        const criteria = (
          capturedRpcArgs as { criteriaRatings?: Record<string, unknown> }
        ).criteriaRatings;
        assert.ok(criteria && typeof criteria === 'object');
        assert.equal(Object.hasOwn(criteria, 'screen'), true);
        assert.equal(Object.hasOwn(criteria, ''), false);
        for (const v of ALL_UNSAFE_VARIANTS) {
          assert.equal(
            Object.hasOwn(criteria, v),
            false,
            `criteriaRatings must not keep unsafe key ${escapeLoneSurrogatesForJson(v)}`
          );
        }

        // Mixed-case and lone-surrogate unsafe keys stripped from nested criteriaRatings (v2)
        const v2UnsafeBody = `{"formVersion":2,"criteriaRatings":{${unsafeCriteriaEntries}},"verdict":"Good product overall","pros":["Fast"],"cons":["Pricey"]}`;
        capturedRpcArgs = null;
        const v2CleanRes = await route.PATCH(
          rawJsonRequest(
            `https://rate.vn/api/v1/rate/reviews/${SAMPLE_REVIEW_ID}`,
            'PATCH',
            v2UnsafeBody
          ),
          { params: Promise.resolve({ id: SAMPLE_REVIEW_ID }) }
        );
        assert.notEqual(
          v2CleanRes.status,
          400,
          `reviews/[id] clean sanitized v2 PATCH should pass body parsing (got ${v2CleanRes.status})`
        );
        assert.ok(
          capturedRpcArgs !== null,
          'expected v2 rpc args to be captured'
        );
        const v2Criteria = (
          capturedRpcArgs as { criteriaRatings?: Record<string, unknown> }
        ).criteriaRatings;
        assert.ok(v2Criteria && typeof v2Criteria === 'object');
        assert.equal(Object.hasOwn(v2Criteria, 'screen'), true);
        assert.equal(Object.hasOwn(v2Criteria, ''), false);
        for (const v of ALL_UNSAFE_VARIANTS) {
          assert.equal(
            Object.hasOwn(v2Criteria, v),
            false,
            `v2 criteriaRatings must not keep unsafe key ${escapeLoneSurrogatesForJson(v)}`
          );
        }

        // Hostile category lookup result rejected (safeIsAccessiblePlainRecord)
        for (const c of makeHostileObjects(() => ({
          published: true,
          category: null,
        }))) {
          nextCategoryResult = c.value;
          const v2Body = JSON.stringify({
            formVersion: 2,
            masterProductId: SAMPLE_MASTER_ID,
            criteriaRatings: { quality: 4 },
            verdict: 'Good product overall',
            pros: ['Fast'],
            cons: ['Pricey'],
          });
          const res = await route.PATCH(
            rawJsonRequest(
              `https://rate.vn/api/v1/rate/reviews/${SAMPLE_REVIEW_ID}`,
              'PATCH',
              v2Body
            ),
            { params: Promise.resolve({ id: SAMPLE_REVIEW_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `reviews/[id] hostile categoryLookup ${c.label} must return 503`
          );
        }

        // Hostile thrown error with transient code must fail closed (500, NOT 503)
        for (const c of makeHostileObjects(() => {
          const err = new Error('transient timeout') as Error & {
            code?: string;
          };
          err.code = '57014';
          return err;
        })) {
          nextRpcBehavior = async () => {
            throw c.value;
          };
          const res = await route.PATCH(
            rawJsonRequest(
              `https://rate.vn/api/v1/rate/reviews/${SAMPLE_REVIEW_ID}`,
              'PATCH',
              JSON.stringify({ ratingStar: 5 })
            ),
            { params: Promise.resolve({ id: SAMPLE_REVIEW_ID }) }
          );
          assert.equal(
            res.status,
            500,
            `reviews/[id] hostile thrown error ${c.label} must fail closed as 500`
          );
        }
      }
    );

    assertObjectPrototypeClean();
  });
});
