import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import * as adminBusinessesRoute from '../admin/businesses/route';

const { GET, OPTIONS, PATCH } = adminBusinessesRoute;

const ADMIN_SECRET = 'test-admin-businesses-wave160-secret-5531';
const BIZ_ID = '11111111-1111-4111-8111-111111115531';
const LISTING_ID = '22222222-2222-4222-8222-222222225531';
const ITEM_ID = '33333333-3333-4333-8333-333333335531';
const USER_ID = '44444444-4444-4444-8444-444444445531';
const FIXED_ISO = '2026-12-27T04:15:00.000Z';
const DISALLOWED_ORIGIN = 'https://evil.example';
const ALLOWED_ORIGIN = 'https://rate.vn';

interface CapturedQuery {
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly limitValue: number | null;
  readonly updatePayload: Record<string, unknown> | null;
}

function makeHealthyBusinessRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: BIZ_ID,
    slug: 'wave160-store-vn',
    name: 'Wave 160 Store',
    legal_name: 'Wave 160 Store JSC',
    primary_type: 'seller',
    business_roles: ['seller'],
    country_code: 'VN',
    website_url: 'https://wave160-store.vn',
    primary_domain: 'wave160-store.vn',
    contact_email: 'ops@wave160-store.vn',
    contact_phone: null,
    tax_id: null,
    description: 'Official storefront.',
    verification_status: 'pending',
    domain_verified_at: null,
    verified_at: null,
    verified_by: null,
    created_by: USER_ID,
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function makeHealthyListingRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: LISTING_ID,
    business_id: BIZ_ID,
    item_id: null,
    master_product_id: null,
    merchant_id: null,
    claim_id: null,
    listing_kind: 'product',
    relationship_role: 'authorized_seller',
    title: 'Wave 160 Flagship',
    category_slug: 'smartphones',
    summary: 'Verified product listing.',
    website_url: 'https://wave160-store.vn/flagship',
    address: null,
    province: null,
    price_vnd: 19_990_000,
    status: 'pending_review',
    moderation_note: null,
    reviewed_by: null,
    reviewed_at: null,
    created_by: USER_ID,
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function createCapturingAdminClient(
  handler: (query: CapturedQuery) => unknown | Promise<unknown>,
  captured: CapturedQuery[] = []
): BusinessesClient {
  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'update' = 'select';
          const eqFilters = new Map<string, unknown>();
          let limitValue: number | null = null;
          let updatePayload: Record<string, unknown> | null = null;

          const run = () => {
            const snapshot: CapturedQuery = {
              table,
              op,
              eqFilters: new Map(eqFilters),
              limitValue,
              updatePayload,
            };
            captured.push(snapshot);
            try {
              return Promise.resolve(handler(snapshot));
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            update: (payload: Record<string, unknown>) => {
              op = 'update';
              updatePayload = payload;
              return builder;
            },
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            neq: () => builder,
            in: () => builder,
            is: () => builder,
            order: () => builder,
            limit: (n: number) => {
              limitValue = n;
              return builder;
            },
            single: () => run(),
            maybeSingle: () => run(),
            then: (
              onFulfilled?: (val: unknown) => unknown,
              onRejected?: (err: unknown) => unknown
            ) => run().then(onFulfilled, onRejected),
          };

          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

function assertSecurityHeaders(res: Response, label: string): void {
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

function makeAuthorizedGet(
  url = 'https://rate.vn/api/v1/rate/admin/businesses',
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest(url, {
    method: 'GET',
    headers: {
      'X-Rate-Moderation-Secret': ADMIN_SECRET,
      ...extraHeaders,
    },
  });
}

function makeAuthorizedPatch(
  body: unknown,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
    method: 'PATCH',
    headers: {
      'X-Rate-Moderation-Secret': ADMIN_SECRET,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

interface BusinessesServiceStubs {
  listAdminBusinesses?: (...args: unknown[]) => unknown;
  listAdminBusinessListings?: (...args: unknown[]) => unknown;
  moderateAdminBusiness?: (...args: unknown[]) => unknown;
  moderateAdminBusinessListing?: (...args: unknown[]) => unknown;
}

async function withStubbedBusinessesService(
  stubs: BusinessesServiceStubs,
  fn: (route: typeof adminBusinessesRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../admin/businesses/route');
  const realBusinesses = require('@/server/rate/businesses') as Record<
    string,
    unknown
  >;
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/server/rate/businesses') {
      return {
        ...realBusinesses,
        ...stubs,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../admin/businesses/route') as typeof adminBusinessesRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

describe('Wave 160: admin/businesses route hardening (DOS/Rate#5531)', () => {
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevSecret = process.env.RATE_REVALIDATE_SECRET;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
  });

  afterEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
    if (prevModSecret === undefined) {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    } else {
      process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
    }
    if (prevRevSecret === undefined) {
      delete process.env.RATE_REVALIDATE_SECRET;
    } else {
      process.env.RATE_REVALIDATE_SECRET = prevRevSecret;
    }
  });

  it('exports strictly GET, OPTIONS, and PATCH', () => {
    assert.deepEqual(Object.keys(adminBusinessesRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
    ]);
  });

  describe('1. CORS Origin enforcement and security headers', () => {
    it('rejects disallowed Origin on OPTIONS, GET, and PATCH with 403 ORIGIN_NOT_ALLOWED before auth checks', async () => {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;

      const disallowedOrigins = [
        DISALLOWED_ORIGIN,
        'https://rate.vn.evil.example',
        'null',
      ];

      for (const badOrigin of disallowedOrigins) {
        const optRes = await OPTIONS(
          new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
            method: 'OPTIONS',
            headers: { Origin: badOrigin },
          })
        );
        assert.equal(optRes.status, 403);
        assertSecurityHeaders(optRes, `OPTIONS bad origin ${badOrigin}`);
        assert.equal(optRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await optRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );

        const getRes = await GET(
          new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
            method: 'GET',
            headers: {
              Origin: badOrigin,
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
            },
          })
        );
        assert.equal(getRes.status, 403);
        assertSecurityHeaders(getRes, `GET bad origin ${badOrigin}`);
        assert.equal(getRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await getRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );

        const patchRes = await PATCH(
          new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
            method: 'PATCH',
            headers: {
              Origin: badOrigin,
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              entity: 'business',
              business_id: BIZ_ID,
              status: 'verified',
            }),
          })
        );
        assert.equal(patchRes.status, 403);
        assertSecurityHeaders(patchRes, `PATCH bad origin ${badOrigin}`);
        assert.equal(patchRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await patchRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );
      }
    });

    it('allows permitted Origin with CORS + private no-store + nosniff on OPTIONS, GET, and PATCH', async () => {
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'businesses' && q.op === 'select') {
            return {
              data: [makeHealthyBusinessRow()],
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const optRes = await OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
          method: 'OPTIONS',
          headers: { Origin: ALLOWED_ORIGIN },
        })
      );
      assert.equal(optRes.status, 204);
      assertSecurityHeaders(optRes, 'OPTIONS allowed origin');
      assert.equal(
        optRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );

      const getRes = await GET(
        makeAuthorizedGet('https://rate.vn/api/v1/rate/admin/businesses', {
          Origin: ALLOWED_ORIGIN,
        })
      );
      assert.equal(getRes.status, 200);
      assertSecurityHeaders(getRes, 'GET allowed origin');
      assert.equal(
        getRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );

      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'businesses' && q.op === 'select') {
            return { data: makeHealthyBusinessRow(), error: null, status: 200 };
          }
          if (q.table === 'businesses' && q.op === 'update') {
            return {
              data: makeHealthyBusinessRow({
                verification_status: 'verified',
                verified_by: 'ops',
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const patchRes = await PATCH(
        makeAuthorizedPatch(
          {
            entity: 'business',
            business_id: BIZ_ID,
            status: 'verified',
            reviewed_by: 'ops',
          },
          { Origin: ALLOWED_ORIGIN }
        )
      );
      assert.equal(patchRes.status, 200);
      assertSecurityHeaders(patchRes, 'PATCH allowed origin');
      assert.equal(
        patchRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
    });

    it('includes nosniff on fallback 500 and handles immutable response headers in ensurePrivateNoStore', async () => {
      const throwingReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/businesses',
        headers: {
          get() {
            throw new Error('sensitive-db-secret-5531');
          },
        },
      } as unknown as NextRequest;

      const errRes = await GET(throwingReq);
      assert.equal(errRes.status, 500);
      assertSecurityHeaders(errRes, 'GET fallback 500');
      assert.equal(errRes.headers.get('vary'), 'Origin');
      const errText = await errRes.text();
      assert.ok(!errText.includes('sensitive-db-secret-5531'));

      const origSet = Headers.prototype.set;
      let threwOnce = false;
      Headers.prototype.set = function patchedSet(name: string, value: string) {
        if (!threwOnce && name.toLowerCase() === 'cache-control') {
          threwOnce = true;
          throw new TypeError('Headers are immutable');
        }
        return origSet.call(this, name, value);
      };
      try {
        const res = await OPTIONS(
          new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
            method: 'OPTIONS',
            headers: { Origin: ALLOWED_ORIGIN },
          })
        );
        assert.equal(threwOnce, true);
        assert.equal(res.status, 204);
        assertSecurityHeaders(res, 'OPTIONS immutable headers clone');
      } finally {
        Headers.prototype.set = origSet;
      }
    });
  });

  describe('2. Safe URL/query resolution and strict GET parameter validation', () => {
    it('supports standard Fetch Request lacking nextUrl for both businesses and listings', async () => {
      const captured: CapturedQuery[] = [];
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          captured
        ),
      });

      const stdBizReq = new Request(
        'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses&status=verified&limit=17',
        {
          method: 'GET',
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      );
      assert.equal('nextUrl' in stdBizReq, false);

      const bizRes = await GET(stdBizReq as unknown as NextRequest);
      assert.equal(bizRes.status, 200);
      assertSecurityHeaders(bizRes, 'GET standard Request businesses');
      assert.equal(captured[0]!.table, 'businesses');
      assert.equal(
        captured[0]!.eqFilters.get('verification_status'),
        'verified'
      );
      assert.equal(captured[0]!.limitValue, 17);

      const stdListReq = new Request(
        'https://rate.vn/api/v1/rate/admin/businesses?entity=listings&status=pending_review&limit=23',
        {
          method: 'GET',
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      );
      const listRes = await GET(stdListReq as unknown as NextRequest);
      assert.equal(listRes.status, 200);
      assertSecurityHeaders(listRes, 'GET standard Request listings');
      assert.equal(captured[1]!.table, 'business_listings');
      assert.equal(captured[1]!.eqFilters.get('status'), 'pending_review');
      assert.equal(captured[1]!.limitValue, 23);
    });

    it('falls back to request.url when nextUrl throws or lacks searchParams, and rejects broken/overlong URLs with 400 INVALID_QUERY', async () => {
      const captured: CapturedQuery[] = [];
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          captured
        ),
      });

      const throwingNextUrlReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/businesses?entity=listings&status=approved&limit=9',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        get nextUrl() {
          throw new Error('nextUrl exploded');
        },
      } as unknown as NextRequest;

      const fallbackRes = await GET(throwingNextUrlReq);
      assert.equal(fallbackRes.status, 200);
      assertSecurityHeaders(fallbackRes, 'GET throwing nextUrl fallback');
      assert.equal(captured[0]!.table, 'business_listings');
      assert.equal(captured[0]!.eqFilters.get('status'), 'approved');
      assert.equal(captured[0]!.limitValue, 9);

      const emptyNextUrlReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/businesses?status=pending&limit=11',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        nextUrl: {},
      } as unknown as NextRequest;
      const emptyNextRes = await GET(emptyNextUrlReq);
      assert.equal(emptyNextRes.status, 200);
      assert.equal(
        captured[1]!.eqFilters.get('verification_status'),
        'pending'
      );
      assert.equal(captured[1]!.limitValue, 11);

      const hostileQueryReqs: ReadonlyArray<readonly [string, NextRequest]> = [
        [
          'both url and nextUrl throw',
          {
            method: 'GET',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
            get url() {
              throw new Error('url exploded');
            },
            get nextUrl() {
              throw new Error('nextUrl exploded');
            },
          } as unknown as NextRequest,
        ],
        [
          'malformed URL',
          {
            method: 'GET',
            url: 'http://[::1',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          } as unknown as NextRequest,
        ],
        [
          'overlong URL (> 2048 chars)',
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/businesses?pad=${'a'.repeat(2_050)}`
          ),
        ],
        [
          'excessive query parameters (> 32)',
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/businesses?${Array.from({ length: 35 }, (_, i) => `k${i}=v`).join('&')}`
          ),
        ],
      ];

      for (const [label, req] of hostileQueryReqs) {
        const res = await GET(req);
        assert.equal(res.status, 400, `${label} must return 400`);
        assertSecurityHeaders(res, `GET ${label}`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_QUERY',
          label
        );
      }
    });

    it('strictly parses integer limit before clamping [1, 100] and rejects trailing garbage like 50abc cleanly', async () => {
      const cases: ReadonlyArray<readonly [string, number]> = [
        ['1', 1],
        ['17', 17],
        ['100', 100],
        ['0', 1],
        ['-5', 1],
        ['250', 100],
        ['%2042%20', 42],
        ['50abc', 50],
        ['25abc', 50],
        ['10xyz', 50],
        ['12.5', 50],
        ['1e2', 50],
        ['0x10', 50],
        ['%2B20', 50],
        ['NaN', 50],
        ['Infinity', 50],
        ['', 50],
        ['%20%20%20', 50],
        ['10%0A', 50],
        ['10%00', 50],
        ['9'.repeat(20), 50],
      ];

      for (const [rawLimit, expected] of cases) {
        const captured: CapturedQuery[] = [];
        setBusinessesTestOverrides({
          adminClient: createCapturingAdminClient(
            () => ({ data: [], error: null, status: 200 }),
            captured
          ),
        });

        const res = await GET(
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/businesses?limit=${rawLimit}`
          )
        );
        assert.equal(res.status, 200, `limit=${rawLimit} must return 200`);
        assertSecurityHeaders(res, `GET limit=${rawLimit}`);
        assert.equal(
          captured[0]!.limitValue,
          expected,
          `limit=${rawLimit}: expected ${expected}, got ${captured[0]!.limitValue}`
        );
      }

      const capturedSurrogate: CapturedQuery[] = [];
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          capturedSurrogate
        ),
      });
      const surrogateLimitReq = {
        method: 'GET',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        nextUrl: {
          searchParams: {
            entries: () => [['limit', '15\uD800']][Symbol.iterator](),
          },
        },
      } as unknown as NextRequest;
      const surrogateRes = await GET(surrogateLimitReq);
      assert.equal(surrogateRes.status, 200);
      assert.equal(capturedSurrogate[0]!.limitValue, 50);
    });

    it('rejects control chars and lone surrogates in GET entity and status query params', async () => {
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const badEntities = [
        'businesses\n',
        'businesses\u0000',
        'listings\u0007',
        'businesses\uD800',
        '\uDC00listings',
        'a'.repeat(40),
      ];

      for (const badEntity of badEntities) {
        const req = {
          method: 'GET',
          headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          nextUrl: {
            searchParams: {
              entries: () => [['entity', badEntity]][Symbol.iterator](),
            },
          },
        } as unknown as NextRequest;

        const res = await GET(req);
        assert.equal(res.status, 400, `entity=${JSON.stringify(badEntity)}`);
        assertSecurityHeaders(res, 'GET bad entity');
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_ENTITY'
        );
      }

      const badStatuses = [
        'pending\n',
        'pending\u0000',
        'verified\u001b',
        'pending\uD800',
        '\uDC00',
        's'.repeat(70),
      ];

      for (const entity of ['businesses', 'listings'] as const) {
        for (const badStatus of badStatuses) {
          const req = {
            method: 'GET',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
            nextUrl: {
              searchParams: {
                entries: () =>
                  [
                    ['entity', entity],
                    ['status', badStatus],
                  ][Symbol.iterator](),
              },
            },
          } as unknown as NextRequest;

          const res = await GET(req);
          assert.equal(
            res.status,
            400,
            `${entity} status=${JSON.stringify(badStatus)}`
          );
          assertSecurityHeaders(res, `GET bad status ${entity}`);
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'INVALID_STATUS'
          );
        }
      }
    });
  });

  describe('3. PATCH prototype-safe body guards and strict field type validation', () => {
    it('rejects prototype-polluted JSON, non-plain objects, throwing getters, and write-only accessors with 400 INVALID_BODY', async () => {
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: makeHealthyBusinessRow(),
          error: null,
          status: 200,
        })),
      });

      const pollutedBodies = [
        `{"__proto__":{"polluted":true},"entity":"business","business_id":"${BIZ_ID}","status":"verified"}`,
        `{"constructor":{"prototype":{"polluted":true}},"entity":"business","business_id":"${BIZ_ID}","status":"verified"}`,
        `{"prototype":{"polluted":true},"entity":"business","business_id":"${BIZ_ID}","status":"verified"}`,
      ];

      for (const rawJson of pollutedBodies) {
        const res = await PATCH(makeAuthorizedPatch(rawJson));
        assert.equal(res.status, 400);
        assertSecurityHeaders(res, 'PATCH polluted JSON');
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const origJsonParse = JSON.parse;
      const runWithParsedValue = async (value: unknown): Promise<Response> => {
        JSON.parse = (() => value) as typeof JSON.parse;
        try {
          return await PATCH(makeAuthorizedPatch('{}'));
        } finally {
          JSON.parse = origJsonParse;
        }
      };

      class CustomPayload {
        entity = 'business';
        business_id = BIZ_ID;
        status = 'verified';
      }
      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { entity: 'business', business_id: BIZ_ID, status: 'verified' },
        {}
      );
      revoke();

      for (const nonPlain of [
        null,
        'string',
        42,
        [],
        new Date(),
        new Map(),
        new CustomPayload(),
        Object.create({
          entity: 'business',
          business_id: BIZ_ID,
          status: 'verified',
        }),
        revokedProxy,
      ]) {
        const res = await runWithParsedValue(nonPlain);
        assert.equal(res.status, 400);
        assertSecurityHeaders(res, 'PATCH non-plain body');
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const businessThrowingFields = [
        'entity',
        'reviewed_by',
        'status',
        'business_id',
        'verify_domain',
      ] as const;

      for (const field of businessThrowingFields) {
        const hostile: Record<string, unknown> = {
          entity: 'business',
          business_id: BIZ_ID,
          status: 'verified',
        };
        Object.defineProperty(hostile, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`secret-getter-explosion-${field}`);
          },
        });
        const res = await runWithParsedValue(hostile);
        assert.equal(res.status, 400, `throwing ${field} getter must be 400`);
        assertSecurityHeaders(res, `PATCH throwing ${field}`);
        const text = await res.text();
        assert.ok(!text.includes('secret-getter-explosion'));
        assert.equal(
          (JSON.parse(text) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const listingThrowingFields = [
        'status',
        'listing_id',
        'moderation_note',
        'item_id',
      ] as const;

      for (const field of listingThrowingFields) {
        const hostile: Record<string, unknown> = {
          entity: 'listing',
          listing_id: LISTING_ID,
          status: 'approved',
        };
        Object.defineProperty(hostile, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`secret-listing-getter-${field}`);
          },
        });
        const res = await runWithParsedValue(hostile);
        assert.equal(
          res.status,
          400,
          `throwing listing ${field} getter must be 400`
        );
        assertSecurityHeaders(res, `PATCH throwing listing ${field}`);
        const text = await res.text();
        assert.ok(!text.includes('secret-listing-getter'));
        assert.equal(
          (JSON.parse(text) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const writeOnlyObj: Record<string, unknown> = {
        entity: 'business',
        business_id: BIZ_ID,
        status: 'verified',
      };
      Object.defineProperty(writeOnlyObj, 'verify_domain', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only accessor
        },
      });
      const writeOnlyRes = await runWithParsedValue(writeOnlyObj);
      assert.equal(writeOnlyRes.status, 400);
      assert.equal(
        ((await writeOnlyRes.json()) as { code: string }).code,
        'INVALID_BODY'
      );
    });

    it('ignores inherited properties on Object.prototype during PATCH moderation', async () => {
      const captured: CapturedQuery[] = [];
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'businesses' && q.op === 'select') {
            return { data: makeHealthyBusinessRow(), error: null, status: 200 };
          }
          if (q.table === 'businesses' && q.op === 'update') {
            return {
              data: makeHealthyBusinessRow({
                verification_status: 'verified',
                verified_by: 'admin',
              }),
              error: null,
              status: 200,
            };
          }
          if (q.table === 'business_listings' && q.op === 'select') {
            return { data: makeHealthyListingRow(), error: null, status: 200 };
          }
          if (q.table === 'business_listings' && q.op === 'update') {
            return {
              data: makeHealthyListingRow({
                status: 'approved',
                reviewed_by: 'admin',
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }, captured),
      });

      const proto = Object.prototype as Record<string, unknown>;
      proto.verify_domain = true;
      proto.reviewed_by = 'spoofed-proto-reviewer';
      proto.moderation_note = 'spoofed-proto-note';
      proto.item_id = ITEM_ID;
      try {
        const bizRes = await PATCH(
          makeAuthorizedPatch({
            entity: 'business',
            business_id: BIZ_ID,
            status: 'verified',
          })
        );
        assert.equal(bizRes.status, 200);
        const bizUpdate = captured.find(
          (q) => q.table === 'businesses' && q.op === 'update'
        );
        assert.ok(bizUpdate);
        assert.equal(
          Object.hasOwn(bizUpdate.updatePayload ?? {}, 'domain_verified_at'),
          false
        );
        assert.equal(bizUpdate.updatePayload?.verified_by, 'admin');

        const listRes = await PATCH(
          makeAuthorizedPatch({
            entity: 'listing',
            listing_id: LISTING_ID,
            status: 'approved',
          })
        );
        assert.equal(listRes.status, 200);
        const listUpdate = captured.find(
          (q) => q.table === 'business_listings' && q.op === 'update'
        );
        assert.ok(listUpdate);
        assert.equal(listUpdate.updatePayload?.reviewed_by, 'admin');
        assert.equal(
          Object.hasOwn(listUpdate.updatePayload ?? {}, 'moderation_note'),
          false
        );
        assert.equal(
          Object.hasOwn(listUpdate.updatePayload ?? {}, 'item_id'),
          false
        );
      } finally {
        delete proto.verify_domain;
        delete proto.reviewed_by;
        delete proto.moderation_note;
        delete proto.item_id;
      }
    });

    it('enforces strict types on verify_domain, reviewed_by, moderation_note, and item_id, and normalizes control-char-only reviewed_by to null', async () => {
      const captured: CapturedQuery[] = [];
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'businesses' && q.op === 'select') {
            return { data: makeHealthyBusinessRow(), error: null, status: 200 };
          }
          if (q.table === 'businesses' && q.op === 'update') {
            return {
              data: makeHealthyBusinessRow({
                verification_status: 'verified',
                verified_by: q.updatePayload?.verified_by ?? 'admin',
              }),
              error: null,
              status: 200,
            };
          }
          if (q.table === 'business_listings' && q.op === 'select') {
            return { data: makeHealthyListingRow(), error: null, status: 200 };
          }
          if (q.table === 'business_listings' && q.op === 'update') {
            return {
              data: makeHealthyListingRow({
                status: 'approved',
                reviewed_by: q.updatePayload?.reviewed_by ?? 'admin',
                moderation_note: q.updatePayload?.moderation_note ?? null,
                item_id: q.updatePayload?.item_id ?? null,
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }, captured),
      });

      // Invalid verify_domain types -> 400 INVALID_BODY
      for (const badVerifyDomain of ['true', 'false', 1, 0, null, {}, []]) {
        const res = await PATCH(
          makeAuthorizedPatch({
            entity: 'business',
            business_id: BIZ_ID,
            status: 'verified',
            verify_domain: badVerifyDomain,
          })
        );
        assert.equal(
          res.status,
          400,
          `verify_domain=${JSON.stringify(badVerifyDomain)} must be 400`
        );
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      // Invalid reviewed_by types -> 400 INVALID_BODY
      for (const badReviewedBy of [123, true, {}, []]) {
        const res = await PATCH(
          makeAuthorizedPatch({
            entity: 'business',
            business_id: BIZ_ID,
            status: 'verified',
            reviewed_by: badReviewedBy,
          })
        );
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      // Invalid moderation_note and item_id types -> 400 INVALID_BODY
      for (const badNote of [123, false, {}, []]) {
        const res = await PATCH(
          makeAuthorizedPatch({
            entity: 'listing',
            listing_id: LISTING_ID,
            status: 'approved',
            moderation_note: badNote,
          })
        );
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      for (const badItemId of [123, true, {}, []]) {
        const res = await PATCH(
          makeAuthorizedPatch({
            entity: 'listing',
            listing_id: LISTING_ID,
            status: 'approved',
            item_id: badItemId,
          })
        );
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      // Control-char-only and lone-surrogate-only reviewed_by normalize to null -> DB gets 'admin'
      for (const emptyLike of [
        '\u0000\u0007\u001b\t\n',
        '\uD800',
        '   ',
        null,
      ]) {
        captured.length = 0;
        const res = await PATCH(
          makeAuthorizedPatch({
            entity: 'business',
            business_id: BIZ_ID,
            status: 'verified',
            verify_domain: false,
            reviewed_by: emptyLike,
          })
        );
        assert.equal(res.status, 200);
        const update = captured.find((q) => q.op === 'update');
        assert.ok(update);
        assert.equal(
          update.updatePayload?.verified_by,
          'admin',
          `reviewed_by=${JSON.stringify(emptyLike)} must normalize to null -> admin`
        );
      }

      // Explicit null moderation_note and null item_id are accepted for listings
      captured.length = 0;
      const clearNoteRes = await PATCH(
        makeAuthorizedPatch({
          entity: 'listing',
          listing_id: LISTING_ID,
          status: 'approved',
          moderation_note: null,
          item_id: null,
          reviewed_by: null,
        })
      );
      assert.equal(clearNoteRes.status, 200);
      const clearUpdate = captured.find((q) => q.op === 'update');
      assert.ok(clearUpdate);
      assert.equal(clearUpdate.updatePayload?.moderation_note, null);
      assert.equal(clearUpdate.updatePayload?.reviewed_by, 'admin');

      // Valid item_id + moderation_note string accepted
      captured.length = 0;
      const validListingRes = await PATCH(
        makeAuthorizedPatch({
          entity: 'listing',
          listing_id: LISTING_ID,
          status: 'approved',
          moderation_note: 'Verified invoice\u0007OK',
          item_id: ITEM_ID,
          reviewed_by: 'ops-lead',
        })
      );
      assert.equal(validListingRes.status, 200);
      const validUpdate = captured.find((q) => q.op === 'update');
      assert.ok(validUpdate);
      assert.equal(validUpdate.updatePayload?.item_id, ITEM_ID);
      assert.equal(
        validUpdate.updatePayload?.moderation_note,
        'Verified invoice OK'
      );
      assert.equal(validUpdate.updatePayload?.reviewed_by, 'ops-lead');

      // Invalid item_id string -> 400 INVALID_ITEM_ID
      const badItemStrRes = await PATCH(
        makeAuthorizedPatch({
          entity: 'listing',
          listing_id: LISTING_ID,
          status: 'approved',
          item_id: `${ITEM_ID}\u0000`,
        })
      );
      assert.equal(badItemStrRes.status, 400);
      assert.equal(
        ((await badItemStrRes.json()) as { code: string }).code,
        'INVALID_ITEM_ID'
      );

      // Control chars in PATCH entity / status -> 400
      const badPatchEntity = await PATCH(
        makeAuthorizedPatch({
          entity: 'business\u0000',
          business_id: BIZ_ID,
          status: 'verified',
        })
      );
      assert.equal(badPatchEntity.status, 400);
      assert.equal(
        ((await badPatchEntity.json()) as { code: string }).code,
        'INVALID_ENTITY'
      );

      const badPatchStatus = await PATCH(
        makeAuthorizedPatch({
          entity: 'business',
          business_id: BIZ_ID,
          status: 'verified\n',
        })
      );
      assert.equal(badPatchStatus.status, 400);
      assert.equal(
        ((await badPatchStatus.json()) as { code: string }).code,
        'INVALID_STATUS'
      );

      // Oversized PATCH body -> 413 PAYLOAD_TOO_LARGE
      const oversizedRes = await PATCH(
        makeAuthorizedPatch(
          JSON.stringify({
            entity: 'listing',
            listing_id: LISTING_ID,
            status: 'rejected',
            moderation_note: 'x'.repeat(9_000),
          })
        )
      );
      assert.equal(oversizedRes.status, 413);
      assertSecurityHeaders(oversizedRes, 'PATCH 413');
      assert.equal(
        ((await oversizedRes.json()) as { code: string }).code,
        'PAYLOAD_TOO_LARGE'
      );
    });
  });

  describe('4. Service result envelope validation across all 4 service functions', () => {
    it('validates listAdminBusinesses envelopes and only fails open to 200 on exact 503 + schema_unavailable', async () => {
      const dummyClient = createCapturingAdminClient(() => ({
        data: [],
        error: null,
        status: 200,
      }));
      setBusinessesTestOverrides({ adminClient: dummyClient });

      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { ok: true, businesses: [] },
        {}
      );
      revoke();

      const throwingProtoProxy = new Proxy(
        { ok: true, businesses: [] },
        {
          get(target, prop, receiver) {
            if (prop === 'then') return undefined;
            return Reflect.get(target, prop, receiver);
          },
          getPrototypeOf() {
            throw new Error('getPrototypeOf trap blew up');
          },
        }
      );

      const throwingOk = Object.defineProperty({}, 'ok', {
        enumerable: true,
        get() {
          throw new Error('ok getter blew up');
        },
      });

      const malformedResults: ReadonlyArray<readonly [string, unknown]> = [
        ['null result', null],
        ['primitive string', 'bad'],
        ['array result', []],
        ['Date instance', new Date()],
        ['throwing getPrototypeOf proxy', throwingProtoProxy],
        ['missing ok', { businesses: [] }],
        ['non-boolean ok', { ok: 'true', businesses: [] }],
        ['throwing ok getter', throwingOk],
        ['ok:true with non-array businesses', { ok: true, businesses: 'bad' }],
        [
          'ok:true with non-plain row in businesses',
          { ok: true, businesses: [new Date()] },
        ],
        [
          'ok:true with revoked proxy row in businesses',
          { ok: true, businesses: [revokedProxy] },
        ],
        [
          'ok:true with sparse array businesses',
          { ok: true, businesses: new Array(2) },
        ],
        [
          'ok:false with non-error status 200 + schema_unavailable (must NOT fail open)',
          {
            ok: false,
            status: 200,
            code: 'schema_unavailable',
            error: 'spoofed',
          },
        ],
        [
          'ok:false with string status "503" + schema_unavailable (must NOT fail open)',
          {
            ok: false,
            status: '503',
            code: 'schema_unavailable',
            error: 'spoofed',
          },
        ],
        [
          'ok:false with out-of-range status 999',
          { ok: false, status: 999, code: 'UPSTREAM_ERR', error: 'bad' },
        ],
        [
          'ok:false with float status 503.5',
          { ok: false, status: 503.5, code: 'UPSTREAM_ERR', error: 'bad' },
        ],
        [
          'ok:false with NaN status',
          { ok: false, status: Number.NaN, code: 'UPSTREAM_ERR', error: 'bad' },
        ],
        [
          'ok:false with status 0',
          { ok: false, status: 0, code: 'UPSTREAM_ERR', error: 'bad' },
        ],
      ];

      for (const [label, fakeResult] of malformedResults) {
        await withStubbedBusinessesService(
          { listAdminBusinesses: async () => fakeResult },
          async (route) => {
            const res = await route.GET(
              makeAuthorizedGet(
                'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses'
              )
            );
            assert.equal(res.status, 503, `${label}: expected HTTP 503`);
            assertSecurityHeaders(res, `listAdminBusinesses ${label}`);
            const body = (await res.json()) as { ok: boolean; code: string };
            assert.equal(body.ok, false, label);
          }
        );
      }

      // Exact status === 503 && code === 'schema_unavailable' -> 200 empty list
      await withStubbedBusinessesService(
        {
          listAdminBusinesses: async () => ({
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Schema not ready',
          }),
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses'
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(
            res,
            'listAdminBusinesses exact schema_unavailable'
          );
          assert.deepEqual(await res.json(), {
            ok: true,
            data: { businesses: [] },
          });
        }
      );

      // Whitespace-padded ' schema_unavailable ' with status 503 does NOT fail open
      await withStubbedBusinessesService(
        {
          listAdminBusinesses: async () => ({
            ok: false,
            status: 503,
            code: ' schema_unavailable ',
            error: 'Spoofed whitespace code',
          }),
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses'
            )
          );
          assert.equal(res.status, 503);
          assertSecurityHeaders(
            res,
            'listAdminBusinesses padded schema_unavailable'
          );
          assert.equal(((await res.json()) as { ok: boolean }).ok, false);
        }
      );

      // Rejected promise -> sanitized 500 with CORS headers preserved
      await withStubbedBusinessesService(
        {
          listAdminBusinesses: async () => {
            throw new Error('pg-secret-dsn-5531');
          },
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses',
              { Origin: ALLOWED_ORIGIN }
            )
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'listAdminBusinesses rejection');
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );
          const text = await res.text();
          assert.ok(!text.includes('pg-secret-dsn-5531'));
          assert.equal(
            (JSON.parse(text) as { code: string }).code,
            'INTERNAL_ERROR'
          );
        }
      );
    });

    it('validates listAdminBusinessListings envelopes and only fails open to 200 on exact 503 + schema_unavailable', async () => {
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const malformedCases: ReadonlyArray<readonly [string, unknown]> = [
        ['null result', null],
        ['missing ok', { listings: [] }],
        ['ok:true with null listings', { ok: true, listings: null }],
        [
          'ok:true with non-plain listing entry',
          { ok: true, listings: [new Map()] },
        ],
        [
          'ok:false status 200 + schema_unavailable',
          {
            ok: false,
            status: 200,
            code: 'schema_unavailable',
            error: 'spoofed',
          },
        ],
        [
          'ok:false status 700 + hostile error/code',
          {
            ok: false,
            status: 700,
            code: 'bad code\r\nX-Inject: 1',
            error: `err\u0000\uD800${'z'.repeat(300)}`,
          },
        ],
      ];

      for (const [label, fakeResult] of malformedCases) {
        await withStubbedBusinessesService(
          { listAdminBusinessListings: async () => fakeResult },
          async (route) => {
            const res = await route.GET(
              makeAuthorizedGet(
                'https://rate.vn/api/v1/rate/admin/businesses?entity=listings'
              )
            );
            assert.equal(res.status, 503, `${label}: expected 503`);
            assertSecurityHeaders(res, `listAdminBusinessListings ${label}`);
            const body = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(body.ok, false, label);
            assert.ok(body.error.length <= 240);
            assert.equal(/[\p{Cc}]/u.test(body.error), false);
            assert.match(body.code, /^[A-Za-z0-9_]{1,64}$/);
          }
        );
      }

      // Exact status === 503 && code === 'schema_unavailable' -> 200 empty listings
      await withStubbedBusinessesService(
        {
          listAdminBusinessListings: async () => ({
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Schema not ready',
          }),
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/businesses?entity=listings'
            )
          );
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), {
            ok: true,
            data: { listings: [] },
          });
        }
      );
    });

    it('validates moderateAdminBusiness and moderateAdminBusinessListing result envelopes and error status clamping', async () => {
      setBusinessesTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const malformedBusinessCases: ReadonlyArray<readonly [string, unknown]> =
        [
          ['null result', null],
          ['non-boolean ok', { ok: 1, business: makeHealthyBusinessRow() }],
          ['ok:true missing business', { ok: true }],
          ['ok:true non-plain business', { ok: true, business: new Date() }],
          [
            'ok:false out-of-range status 101',
            { ok: false, status: 101, code: 'WEIRD', error: 'bad' },
          ],
          [
            'ok:false status 650',
            { ok: false, status: 650, code: 'WEIRD', error: 'bad' },
          ],
          [
            'ok:false throwing status getter',
            Object.defineProperty(
              { ok: false, code: 'ERR', error: 'bad' },
              'status',
              {
                enumerable: true,
                get() {
                  throw new Error('status getter boom');
                },
              }
            ),
          ],
        ];

      for (const [label, fakeResult] of malformedBusinessCases) {
        await withStubbedBusinessesService(
          { moderateAdminBusiness: async () => fakeResult },
          async (route) => {
            const res = await route.PATCH(
              makeAuthorizedPatch({
                entity: 'business',
                business_id: BIZ_ID,
                status: 'verified',
              })
            );
            assert.equal(res.status, 503, `moderateAdminBusiness ${label}`);
            assertSecurityHeaders(res, `moderateAdminBusiness ${label}`);
            assert.equal(((await res.json()) as { ok: boolean }).ok, false);
          }
        );
      }

      // Valid 409 error with hostile message is sanitized and preserves 409
      await withStubbedBusinessesService(
        {
          moderateAdminBusiness: async () => ({
            ok: false,
            status: 409,
            code: 'DOMAIN_ALREADY_VERIFIED',
            error: `conflict\r\nHeader: evil\u0000\uD800${'a'.repeat(300)}`,
          }),
        },
        async (route) => {
          const res = await route.PATCH(
            makeAuthorizedPatch({
              entity: 'business',
              business_id: BIZ_ID,
              status: 'verified',
            })
          );
          assert.equal(res.status, 409);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'DOMAIN_ALREADY_VERIFIED');
          assert.ok(body.error.length <= 240);
          assert.equal(/[\p{Cc}]/u.test(body.error), false);
        }
      );

      // Listing moderation malformed envelopes -> 503
      const malformedListingCases: ReadonlyArray<readonly [string, unknown]> = [
        ['null result', null],
        ['ok:true missing listing', { ok: true }],
        ['ok:true array listing', { ok: true, listing: [] }],
        [
          'ok:false status 200',
          { ok: false, status: 200, code: 'BAD', error: 'bad' },
        ],
        [
          'ok:false status 503 schema_unavailable (PATCH never fails open to 200)',
          {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Schema not ready',
          },
        ],
      ];

      for (const [label, fakeResult] of malformedListingCases) {
        await withStubbedBusinessesService(
          { moderateAdminBusinessListing: async () => fakeResult },
          async (route) => {
            const res = await route.PATCH(
              makeAuthorizedPatch({
                entity: 'listing',
                listing_id: LISTING_ID,
                status: 'approved',
              })
            );
            assert.equal(
              res.status,
              503,
              `moderateAdminBusinessListing ${label}`
            );
            assertSecurityHeaders(res, `moderateAdminBusinessListing ${label}`);
            assert.equal(((await res.json()) as { ok: boolean }).ok, false);
          }
        );
      }

      // Listing moderation rejected promise -> sanitized 500
      await withStubbedBusinessesService(
        {
          moderateAdminBusinessListing: async () => {
            throw new Error('listing-secret-crash-5531');
          },
        },
        async (route) => {
          const res = await route.PATCH(
            makeAuthorizedPatch(
              {
                entity: 'listing',
                listing_id: LISTING_ID,
                status: 'rejected',
              },
              { Origin: ALLOWED_ORIGIN }
            )
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'moderateAdminBusinessListing rejection');
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );
          const text = await res.text();
          assert.ok(!text.includes('listing-secret-crash-5531'));
          assert.equal(
            (JSON.parse(text) as { code: string }).code,
            'INTERNAL_ERROR'
          );
        }
      );
    });
  });
});
