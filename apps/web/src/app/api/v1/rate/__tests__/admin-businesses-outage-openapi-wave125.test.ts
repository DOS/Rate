/**
 * Regression suite for DOS/Rate#5063 (Wave 125):
 * - Ensures GET /api/v1/rate/admin/businesses only fails open to 200 empty lists
 *   when `code === 'schema_unavailable'` (or unconfigured admin client), while
 *   real PostgREST/gateway upstream outages (0/204/429/502/503/504) propagate
 *   HTTP 503 with `Cache-Control: private, no-store` and
 *   `ADMIN_BUSINESSES_QUERY_FAILED` / `ADMIN_LISTINGS_QUERY_FAILED`.
 * - Verifies OpenAPI 3.1 parity across direct spec builder, /api/v1/rate/openapi,
 *   and /api/v1/rate/openapi.json for /api/v1/rate/business (GET/POST/PATCH) and
 *   /api/v1/rate/admin/businesses (GET), plus live route behavior for logo_url,
 *   403 ORIGIN_NOT_ALLOWED, 413 PAYLOAD_TOO_LARGE, 429 RATE_LIMIT_EXCEEDED, and 503.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  isModerationNotConfiguredResponse,
  parseAdminBusinessesQueueResponse,
} from '@/components/admin/PlaceModerationConsole';
import {
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type {
  AuthenticatedRateRequest,
  RejectedRateRequest,
} from '@/server/rate/request-auth';
import * as adminBusinessesRoute from '../admin/businesses/route';
import * as businessRoute from '../business/route';
import * as openapiRoute from '../openapi/route';
import * as openapiJsonRoute from '../openapi.json/route';

const ADMIN_SECRET = 'wave125-admin-businesses-secret-5063';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5063';
const BIZ_ID = '11111111-1111-4111-8111-111111115063';
const LISTING_ID = '22222222-2222-4222-8222-222222225063';
const FIXED_ISO = '2026-12-26T08:00:00.000Z';
const EM_EN_DASH_RE = /[\u2013\u2014]/;

interface QueryInvocation {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly callIndex: number;
  readonly isSingle: boolean;
  readonly isMaybeSingle: boolean;
}

function makeMockClient(
  handler: (ctx: QueryInvocation) => unknown
): BusinessesClient {
  const callCounts = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' | 'delete' = 'select';

          const exec = (isSingle: boolean, isMaybeSingle: boolean) => {
            const key = `${table}:${op}`;
            const callIndex = (callCounts.get(key) ?? 0) + 1;
            callCounts.set(key, callIndex);
            try {
              return Promise.resolve(
                handler({ table, op, callIndex, isSingle, isMaybeSingle })
              );
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            insert: () => {
              op = 'insert';
              return builder;
            },
            update: () => {
              op = 'update';
              return builder;
            },
            delete: () => {
              op = 'delete';
              return builder;
            },
            eq: () => builder,
            neq: () => builder,
            in: () => builder,
            gt: () => builder,
            or: () => builder,
            order: () => builder,
            limit: () => builder,
            range: () => exec(false, false),
            single: () => exec(true, false),
            maybeSingle: () => exec(false, true),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => exec(false, false).then(onFulfilled, onRejected),
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

function mockAuthAs(userId: string | null) {
  return async (
    _request: Request,
    _action: string,
    headers?: Record<string, string>
  ): Promise<AuthenticatedRateRequest | RejectedRateRequest> => {
    if (!userId) {
      return {
        ok: false,
        response: NextResponse.json(
          { ok: false, error: 'Authentication required', code: 'UNAUTHORIZED' },
          { status: 401, headers }
        ),
      };
    }
    return {
      ok: true,
      userId,
      email: null,
      user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
      rateClient: null as unknown as AuthenticatedRateRequest['rateClient'],
    };
  };
}

function adminGetRequest(query = ''): NextRequest {
  const url = query
    ? `https://rate.vn/api/v1/rate/admin/businesses?${query}`
    : 'https://rate.vn/api/v1/rate/admin/businesses';
  return new NextRequest(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${ADMIN_SECRET}`,
    },
  });
}

const SAMPLE_LISTING_ROW: Record<string, unknown> = {
  id: LISTING_ID,
  business_id: BIZ_ID,
  item_id: null,
  master_product_id: null,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'product',
  relationship_role: 'authorized_seller',
  title: 'Wave 125 Flagship Phone',
  category_slug: 'smartphones',
  summary: 'Official retail listing',
  website_url: 'https://wave125-biz.vn/phone',
  address: null,
  province: null,
  price_vnd: 24_990_000,
  status: 'pending_review',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_BUSINESS_ROW: Record<string, unknown> = {
  id: BIZ_ID,
  slug: 'wave125-biz-vn',
  name: 'Wave 125 Store',
  legal_name: 'Wave 125 Store JSC',
  primary_type: 'seller',
  business_roles: ['seller'],
  country_code: 'VN',
  website_url: 'https://wave125-biz.vn',
  primary_domain: 'wave125-biz.vn',
  additional_domains: [],
  contact_email: 'ops@wave125-biz.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: 'https://cdn.rate.vn/logos/wave125.png',
  description: 'Verified store.',
  verification_status: 'pending',
  domain_verified_at: null,
  verified_at: null,
  verified_by: null,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

describe('Wave 125 admin businesses 503 outage propagation & OpenAPI sync (DOS/Rate#5063)', () => {
  const prevSecret = process.env.RATE_MODERATION_ADMIN_SECRET;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
  });

  afterEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
    if (prevSecret === undefined) {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    } else {
      process.env.RATE_MODERATION_ADMIN_SECRET = prevSecret;
    }
  });

  describe('1. GET /api/v1/rate/admin/businesses outage vs schema_unavailable handling', () => {
    const transientCases: ReadonlyArray<{
      readonly label: string;
      readonly envelope: Record<string, unknown>;
    }> = [
      {
        label: 'HTTP 502 Bad Gateway',
        envelope: {
          data: null,
          error: { message: 'Bad Gateway' },
          status: 502,
        },
      },
      {
        label: 'HTTP 503 Service Unavailable',
        envelope: {
          data: null,
          error: { message: 'Service Unavailable' },
          status: 503,
        },
      },
      {
        label: 'HTTP 504 Gateway Timeout',
        envelope: {
          data: null,
          error: { message: 'Gateway Timeout' },
          status: 504,
        },
      },
      {
        label: 'HTTP 429 Upstream Rate Limited',
        envelope: {
          data: null,
          error: { message: 'Too Many Requests' },
          status: 429,
        },
      },
      {
        label: 'HTTP 204 No Content read anomaly',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'HTTP 204 paired with PGRST205 error',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 204,
        },
      },
      {
        label: 'HTTP 0 transport failure',
        envelope: {
          data: null,
          error: { message: 'fetch failed' },
          status: 0,
        },
      },
      {
        label: 'string status "0" transport failure',
        envelope: {
          data: null,
          error: { message: 'network reset' },
          status: '0',
        },
      },
    ];

    it('propagates HTTP 503 with Cache-Control: private, no-store on transient upstream outages for entity=businesses', async () => {
      for (const tc of transientCases) {
        setBusinessesTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });

        const res = await adminBusinessesRoute.GET(
          adminGetRequest('entity=businesses')
        );
        assert.equal(res.status, 503, `${tc.label} must return HTTP 503`);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store',
          `${tc.label} must emit Cache-Control: private, no-store`
        );
        const body = (await res.json()) as {
          ok?: boolean;
          code?: string;
          error?: string;
        };
        assert.equal(body.ok, false, tc.label);
        assert.equal(body.code, 'ADMIN_BUSINESSES_QUERY_FAILED', tc.label);
        assert.equal(typeof body.error, 'string', tc.label);
      }
    });

    it('propagates HTTP 503 with Cache-Control: private, no-store on transient upstream outages for entity=listings (primary and business metadata lookup)', async () => {
      for (const tc of transientCases) {
        // Primary business_listings query fails with transient outage
        setBusinessesTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });
        const primaryRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=listings')
        );
        assert.equal(
          primaryRes.status,
          503,
          `listings primary ${tc.label} must return HTTP 503`
        );
        assert.equal(
          primaryRes.headers.get('cache-control'),
          'private, no-store',
          `listings primary ${tc.label} must emit private, no-store`
        );
        const primaryBody = (await primaryRes.json()) as {
          ok?: boolean;
          code?: string;
        };
        assert.equal(primaryBody.ok, false, `listings primary ${tc.label}`);
        assert.equal(
          primaryBody.code,
          'ADMIN_LISTINGS_QUERY_FAILED',
          `listings primary ${tc.label}`
        );

        // Secondary businesses metadata lookup fails after listings query succeeds
        setBusinessesTestOverrides({
          adminClient: makeMockClient(({ table }) => {
            if (table === 'business_listings') {
              return { data: [SAMPLE_LISTING_ROW], error: null, status: 200 };
            }
            if (table === 'businesses') {
              return tc.envelope;
            }
            return { data: [], error: null, status: 200 };
          }),
        });
        const metaRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=listings')
        );
        assert.equal(
          metaRes.status,
          503,
          `listings metadata ${tc.label} must return HTTP 503`
        );
        assert.equal(
          metaRes.headers.get('cache-control'),
          'private, no-store',
          `listings metadata ${tc.label} must emit private, no-store`
        );
        const metaBody = (await metaRes.json()) as {
          ok?: boolean;
          code?: string;
        };
        assert.equal(metaBody.ok, false, `listings metadata ${tc.label}`);
        assert.equal(
          metaBody.code,
          'ADMIN_LISTINGS_QUERY_FAILED',
          `listings metadata ${tc.label}`
        );
      }
    });

    it('keeps failing open to 200 empty lists ONLY on genuine schema_unavailable (42P01 / PGRST205) or unconfigured admin client', async () => {
      const schemaErrors = [
        {
          label: '42P01 missing relation',
          envelope: {
            data: null,
            error: {
              code: '42P01',
              message: 'relation "rate.businesses" does not exist',
            },
            status: 404,
          },
        },
        {
          label: 'PGRST205 schema cache miss',
          envelope: {
            data: null,
            error: {
              code: 'PGRST205',
              message: "Could not find the table 'rate.business_listings'",
            },
            status: 404,
          },
        },
      ];

      for (const tc of schemaErrors) {
        setBusinessesTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });

        const bizRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=businesses')
        );
        assert.equal(bizRes.status, 200, `businesses ${tc.label}`);
        assert.equal(bizRes.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await bizRes.json(), {
          ok: true,
          data: { businesses: [] },
        });

        const listRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=listings')
        );
        assert.equal(listRes.status, 200, `listings ${tc.label}`);
        assert.equal(listRes.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await listRes.json(), {
          ok: true,
          data: { listings: [] },
        });
      }

      // Secondary businesses table missing while business_listings exists also fails open cleanly
      setBusinessesTestOverrides({
        adminClient: makeMockClient(({ table }) => {
          if (table === 'business_listings') {
            return { data: [SAMPLE_LISTING_ROW], error: null, status: 200 };
          }
          return {
            data: null,
            error: {
              code: '42P01',
              message: 'relation "rate.businesses" does not exist',
            },
            status: 404,
          };
        }),
      });
      const metaMissingRes = await adminBusinessesRoute.GET(
        adminGetRequest('entity=listings')
      );
      assert.equal(metaMissingRes.status, 200);
      assert.equal(
        metaMissingRes.headers.get('cache-control'),
        'private, no-store'
      );
      assert.deepEqual(await metaMissingRes.json(), {
        ok: true,
        data: { listings: [] },
      });

      // Unconfigured admin client still returns 200 empty lists
      setBusinessesTestOverrides({ adminClient: null });
      const noClientBiz = await adminBusinessesRoute.GET(
        adminGetRequest('entity=businesses')
      );
      assert.equal(noClientBiz.status, 200);
      assert.deepEqual(await noClientBiz.json(), {
        ok: true,
        data: { businesses: [] },
      });
    });

    it('preserves HTTP 500 for non-transient query errors and HTTP 503 MODERATION_NOT_CONFIGURED when secret is unset', async () => {
      setBusinessesTestOverrides({
        adminClient: makeMockClient(() => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 500,
        })),
      });

      const biz500 = await adminBusinessesRoute.GET(
        adminGetRequest('entity=businesses')
      );
      assert.equal(biz500.status, 500);
      assert.equal(biz500.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        ((await biz500.json()) as { code?: string }).code,
        'ADMIN_BUSINESSES_QUERY_FAILED'
      );

      const list500 = await adminBusinessesRoute.GET(
        adminGetRequest('entity=listings')
      );
      assert.equal(list500.status, 500);
      assert.equal(list500.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        ((await list500.json()) as { code?: string }).code,
        'ADMIN_LISTINGS_QUERY_FAILED'
      );

      const prevRevalidate = process.env.RATE_REVALIDATE_SECRET;
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;
      try {
        const unconfiguredRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=businesses')
        );
        assert.equal(unconfiguredRes.status, 503);
        assert.equal(
          unconfiguredRes.headers.get('cache-control'),
          'private, no-store'
        );
        assert.equal(
          ((await unconfiguredRes.json()) as { code?: string }).code,
          'MODERATION_NOT_CONFIGURED'
        );
      } finally {
        if (prevRevalidate !== undefined) {
          process.env.RATE_REVALIDATE_SECRET = prevRevalidate;
        }
      }
    });
  });

  describe('2. Live route parity for /api/v1/rate/business (logo_url, 403, 413, 429, 503)', () => {
    it('enforces 403 ORIGIN_NOT_ALLOWED, 413 PAYLOAD_TOO_LARGE, 429 RATE_LIMIT_EXCEEDED, logo_url, and 503 outage on POST and PATCH', async () => {
      const okClient = makeMockClient(
        ({ table, op, isSingle, isMaybeSingle }) => {
          if (table === 'businesses' && op === 'select') {
            return {
              data: isSingle || isMaybeSingle ? SAMPLE_BUSINESS_ROW : [],
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses' && op === 'insert') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
          }
          if (table === 'businesses' && op === 'update') {
            return {
              data: { ...SAMPLE_BUSINESS_ROW, logo_url: null },
              error: null,
              status: 200,
            };
          }
          if (table === 'business_members' && op === 'insert') {
            return { data: null, error: null, status: 201 };
          }
          if (table === 'business_members' && op === 'select') {
            return {
              data: { business_id: BIZ_ID, role: 'owner', status: 'active' },
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }
      );

      setBusinessesTestOverrides({
        adminClient: okClient,
        authenticate: mockAuthAs(USER_ID),
      });

      // POST 403 ORIGIN_NOT_ALLOWED
      const post403 = await businessRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://evil.example',
          },
          body: JSON.stringify({
            name: 'Wave 125 Store',
            primary_type: 'seller',
            website_url: 'https://wave125-biz.vn',
          }),
        })
      );
      assert.equal(post403.status, 403);
      assert.equal(
        ((await post403.json()) as { code?: string }).code,
        'ORIGIN_NOT_ALLOWED'
      );

      // POST 413 PAYLOAD_TOO_LARGE (> 16,384 bytes)
      const hugeBody = JSON.stringify({
        name: 'Wave 125 Store',
        primary_type: 'seller',
        website_url: 'https://wave125-biz.vn',
        description: 'x'.repeat(17_000),
      });
      const post413 = await businessRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: hugeBody,
        })
      );
      assert.equal(post413.status, 413);
      assert.equal(
        ((await post413.json()) as { code?: string }).code,
        'PAYLOAD_TOO_LARGE'
      );

      // POST 201 accepts logo_url
      const post201 = await businessRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: JSON.stringify({
            name: 'Wave 125 Store',
            primary_type: 'seller',
            website_url: 'https://wave125-biz.vn',
            logo_url: 'https://cdn.rate.vn/logos/wave125.png',
          }),
        })
      );
      assert.equal(post201.status, 201);
      const post201Json = (await post201.json()) as {
        data: { business: { logo_url: string | null } };
      };
      assert.equal(
        post201Json.data.business.logo_url,
        'https://cdn.rate.vn/logos/wave125.png'
      );

      // PATCH 413 PAYLOAD_TOO_LARGE (> 16,384 bytes)
      const patch413 = await businessRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: JSON.stringify({
            business_id: BIZ_ID,
            description: 'y'.repeat(17_000),
          }),
        })
      );
      assert.equal(patch413.status, 413);
      assert.equal(
        ((await patch413.json()) as { code?: string }).code,
        'PAYLOAD_TOO_LARGE'
      );

      // PATCH 200 clears logo_url
      const patch200 = await businessRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: JSON.stringify({
            business_id: BIZ_ID,
            logo_url: null,
          }),
        })
      );
      assert.equal(patch200.status, 200);
      assert.equal(
        (
          (await patch200.json()) as {
            data: { business: { logo_url: string | null } };
          }
        ).data.business.logo_url,
        null
      );

      // PATCH 429 RATE_LIMIT_EXCEEDED after exhausting the 15-request window
      resetBusinessesRateLimitersForTests();
      let lastPatchRes: Response | null = null;
      for (let i = 0; i < 16; i += 1) {
        lastPatchRes = await businessRoute.PATCH(
          new NextRequest('https://rate.vn/api/v1/rate/business', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://rate.vn',
            },
            body: JSON.stringify({ business_id: BIZ_ID, logo_url: null }),
          })
        );
      }
      assert.ok(lastPatchRes);
      assert.equal(lastPatchRes.status, 429);
      assert.equal(
        lastPatchRes.headers.get('cache-control'),
        'private, no-store'
      );
      assert.ok(lastPatchRes.headers.get('retry-after'));
      assert.equal(
        ((await lastPatchRes.json()) as { code?: string }).code,
        'RATE_LIMIT_EXCEEDED'
      );

      // GET/POST/PATCH 503 on transient upstream outage
      resetBusinessesRateLimitersForTests();
      setBusinessesTestOverrides({
        adminClient: makeMockClient(() => ({
          data: null,
          error: { message: 'Service Unavailable' },
          status: 503,
        })),
        authenticate: mockAuthAs(USER_ID),
      });

      const get503 = await businessRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/business')
      );
      assert.equal(get503.status, 503);

      const post503 = await businessRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: JSON.stringify({
            name: 'Wave 125 Store',
            primary_type: 'seller',
            website_url: 'https://wave125-biz.vn',
          }),
        })
      );
      assert.equal(post503.status, 503);

      const patch503 = await businessRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
          },
          body: JSON.stringify({
            business_id: BIZ_ID,
            name: 'Wave 125 Updated',
          }),
        })
      );
      assert.equal(patch503.status, 503);
    });
  });

  describe('3. OpenAPI 3.1 parity for /api/v1/rate/business and /api/v1/rate/admin/businesses', () => {
    it('documents logo_url, 403, 413, 429, and 503 outage propagation consistently across direct spec and route handlers', async () => {
      const directSpec = buildRateOpenApiSpec('https://rate.vn');
      const [resOpenapi, resOpenapiJson] = await Promise.all([
        openapiRoute.GET(
          new NextRequest('https://rate.vn/api/v1/rate/openapi')
        ),
        openapiJsonRoute.GET(
          new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
        ),
      ]);
      assert.equal(resOpenapi.status, 200);
      assert.equal(resOpenapiJson.status, 200);
      const routeSpec = (await resOpenapi.json()) as typeof directSpec;
      const routeJsonSpec = (await resOpenapiJson.json()) as typeof directSpec;
      assert.deepEqual(routeSpec, routeJsonSpec);

      for (const spec of [directSpec, routeSpec]) {
        // 1. GET /api/v1/rate/business 503
        const bizGet503 =
          spec.paths['/api/v1/rate/business']?.get?.responses['503'];
        assert.ok(bizGet503, 'GET /api/v1/rate/business must document 503');
        assert.match(bizGet503.description, /schema unavailable/i);
        assert.match(bizGet503.description, /cap/i);
        assert.match(bizGet503.description, /PostgREST\/gateway/i);
        assert.match(bizGet503.description, /0\/204\/429\/502\/503\/504/);
        assert.equal(EM_EN_DASH_RE.test(bizGet503.description), false);

        // 2. POST /api/v1/rate/business
        const bizPost = spec.paths['/api/v1/rate/business']?.post;
        assert.ok(bizPost, 'POST /api/v1/rate/business must exist');
        const postProps = (
          bizPost.requestBody?.content['application/json']?.schema as {
            properties?: Record<
              string,
              { type?: unknown; maxLength?: unknown; description?: string }
            >;
          }
        )?.properties;
        assert.ok(
          postProps?.logo_url,
          'POST /api/v1/rate/business must document logo_url'
        );
        assert.deepEqual(postProps.logo_url.type, ['string', 'null']);
        assert.equal(postProps.logo_url.maxLength, 500);
        assert.equal(
          EM_EN_DASH_RE.test(postProps.logo_url.description ?? ''),
          false
        );

        const post403 = bizPost.responses['403'];
        assert.ok(post403, 'POST /api/v1/rate/business must document 403');
        assert.match(post403.description, /ORIGIN_NOT_ALLOWED/);
        assert.equal(EM_EN_DASH_RE.test(post403.description), false);

        const post413 = bizPost.responses['413'];
        assert.ok(post413, 'POST /api/v1/rate/business must document 413');
        assert.match(post413.description, /PAYLOAD_TOO_LARGE/);
        assert.match(post413.description, /16,384/);
        assert.equal(EM_EN_DASH_RE.test(post413.description), false);

        const post429 = bizPost.responses['429'];
        assert.ok(post429, 'POST /api/v1/rate/business must document 429');
        assert.match(post429.description, /RATE_LIMIT_EXCEEDED/);
        assert.ok(post429.headers?.['Retry-After']);
        assert.equal(EM_EN_DASH_RE.test(post429.description), false);

        const post503 = bizPost.responses['503'];
        assert.ok(post503, 'POST /api/v1/rate/business must document 503');
        assert.match(post503.description, /PostgREST\/gateway/i);
        assert.match(post503.description, /0\/204\/429\/502\/503\/504/);
        assert.equal(EM_EN_DASH_RE.test(post503.description), false);

        // 3. PATCH /api/v1/rate/business
        const bizPatch = spec.paths['/api/v1/rate/business']?.patch;
        assert.ok(bizPatch, 'PATCH /api/v1/rate/business must exist');
        const patchProps = (
          bizPatch.requestBody?.content['application/json']?.schema as {
            properties?: Record<
              string,
              { type?: unknown; maxLength?: unknown; description?: string }
            >;
          }
        )?.properties;
        assert.ok(
          patchProps?.logo_url,
          'PATCH /api/v1/rate/business must document logo_url'
        );
        assert.deepEqual(patchProps.logo_url.type, ['string', 'null']);
        assert.equal(patchProps.logo_url.maxLength, 500);
        assert.equal(
          EM_EN_DASH_RE.test(patchProps.logo_url.description ?? ''),
          false
        );

        const patch403 = bizPatch.responses['403'];
        assert.ok(patch403, 'PATCH /api/v1/rate/business must document 403');
        assert.match(patch403.description, /BUSINESS_FORBIDDEN/);
        assert.match(patch403.description, /ORIGIN_NOT_ALLOWED/);
        assert.equal(EM_EN_DASH_RE.test(patch403.description), false);

        const patch413 = bizPatch.responses['413'];
        assert.ok(patch413, 'PATCH /api/v1/rate/business must document 413');
        assert.match(patch413.description, /PAYLOAD_TOO_LARGE/);
        assert.match(patch413.description, /16,384/);
        assert.equal(EM_EN_DASH_RE.test(patch413.description), false);

        const patch429 = bizPatch.responses['429'];
        assert.ok(patch429, 'PATCH /api/v1/rate/business must document 429');
        assert.match(patch429.description, /RATE_LIMIT_EXCEEDED/);
        assert.ok(patch429.headers?.['Retry-After']);
        assert.equal(EM_EN_DASH_RE.test(patch429.description), false);

        const patch503 = bizPatch.responses['503'];
        assert.ok(patch503, 'PATCH /api/v1/rate/business must document 503');
        assert.match(patch503.description, /PostgREST\/gateway/i);
        assert.match(patch503.description, /0\/204\/429\/502\/503\/504/);
        assert.equal(EM_EN_DASH_RE.test(patch503.description), false);

        // 4. GET /api/v1/rate/admin/businesses 503
        const adminGet503 =
          spec.paths['/api/v1/rate/admin/businesses']?.get?.responses['503'];
        assert.ok(
          adminGet503,
          'GET /api/v1/rate/admin/businesses must document 503'
        );
        assert.match(adminGet503.description, /MODERATION_NOT_CONFIGURED/);
        assert.match(adminGet503.description, /ADMIN_BUSINESSES_QUERY_FAILED/);
        assert.match(adminGet503.description, /ADMIN_LISTINGS_QUERY_FAILED/);
        assert.match(adminGet503.description, /0\/204\/429\/502\/503\/504/);
        assert.equal(EM_EN_DASH_RE.test(adminGet503.description), false);
      }
    });
  });

  describe('4. PlaceModerationConsole 503 handling keeps session unlocked on transient outages', () => {
    const messages = {
      unauthorizedError: 'Unauthorized moderation token.',
      notConfiguredError: 'Moderation secret is not configured.',
      genericError: 'Could not load queue.',
    };

    it('classifies live 503 ADMIN_BUSINESSES_QUERY_FAILED and ADMIN_LISTINGS_QUERY_FAILED as queue_error instead of auth_locked', async () => {
      setBusinessesTestOverrides({
        adminClient: makeMockClient(() => ({
          data: null,
          error: { message: 'Service Unavailable' },
          status: 503,
        })),
      });

      const bizRes = await adminBusinessesRoute.GET(
        adminGetRequest('entity=businesses')
      );
      const bizOutcome = await parseAdminBusinessesQueueResponse(
        bizRes,
        'businesses',
        messages
      );
      assert.equal(bizOutcome.kind, 'queue_error');
      assert.equal(bizOutcome.error, 'Failed to list businesses.');

      const listRes = await adminBusinessesRoute.GET(
        adminGetRequest('entity=listings')
      );
      const listOutcome = await parseAdminBusinessesQueueResponse(
        listRes,
        'listings',
        messages
      );
      assert.equal(listOutcome.kind, 'queue_error');
      assert.equal(listOutcome.error, 'Failed to list business listings.');

      // Non-JSON proxy 503 also falls back to queue_error without locking the session
      const proxy503 = new Response('<html>503 Service Unavailable</html>', {
        status: 503,
        headers: { 'Content-Type': 'text/html' },
      });
      const proxyOutcome = await parseAdminBusinessesQueueResponse(
        proxy503,
        'businesses',
        messages
      );
      assert.equal(proxyOutcome.kind, 'queue_error');
      assert.equal(proxyOutcome.error, messages.genericError);

      // Genuine 200 schema_unavailable empty list parses as ok
      setBusinessesTestOverrides({
        adminClient: makeMockClient(() => ({
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 404,
        })),
      });
      const schemaMissingRes = await adminBusinessesRoute.GET(
        adminGetRequest('entity=businesses')
      );
      const schemaMissingOutcome = await parseAdminBusinessesQueueResponse(
        schemaMissingRes,
        'businesses',
        messages
      );
      assert.deepEqual(schemaMissingOutcome, { kind: 'ok', items: [] });
    });

    it('still locks the console on 503 MODERATION_NOT_CONFIGURED and 401 UNAUTHORIZED', async () => {
      const prevRevalidate = process.env.RATE_REVALIDATE_SECRET;
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;
      try {
        const unconfiguredRes = await adminBusinessesRoute.GET(
          adminGetRequest('entity=businesses')
        );
        const unconfiguredOutcome = await parseAdminBusinessesQueueResponse(
          unconfiguredRes,
          'businesses',
          messages
        );
        assert.deepEqual(unconfiguredOutcome, {
          kind: 'auth_locked',
          error: messages.notConfiguredError,
        });
      } finally {
        if (prevRevalidate !== undefined) {
          process.env.RATE_REVALIDATE_SECRET = prevRevalidate;
        }
      }

      process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
      const badTokenRes = await adminBusinessesRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/admin/businesses?entity=businesses',
          {
            method: 'GET',
            headers: { Authorization: 'Bearer wrong-token' },
          }
        )
      );
      const badTokenOutcome = await parseAdminBusinessesQueueResponse(
        badTokenRes,
        'businesses',
        messages
      );
      assert.deepEqual(badTokenOutcome, {
        kind: 'auth_locked',
        error: messages.unauthorizedError,
      });

      assert.equal(
        isModerationNotConfiguredResponse(503, 'MODERATION_NOT_CONFIGURED'),
        true
      );
      assert.equal(
        isModerationNotConfiguredResponse(503, 'ADMIN_BUSINESSES_QUERY_FAILED'),
        false
      );
      assert.equal(
        isModerationNotConfiguredResponse(503, 'ADMIN_LISTINGS_QUERY_FAILED'),
        false
      );
      assert.equal(
        isModerationNotConfiguredResponse(503, 'schema_unavailable'),
        false
      );
      assert.equal(isModerationNotConfiguredResponse(503, undefined), false);
      assert.equal(
        isModerationNotConfiguredResponse(200, 'MODERATION_NOT_CONFIGURED'),
        false
      );

      // Verify PlaceModerationConsole delegates both GET fetchers and both PATCH handlers
      // through the MODERATION_NOT_CONFIGURED-aware guards.
      const consolePath = fileURLToPath(
        new URL(
          '../../../../../components/admin/PlaceModerationConsole.tsx',
          import.meta.url
        )
      );
      const consoleSrc = readFileSync(consolePath, 'utf8');
      assert.ok(
        consoleSrc.includes(
          'parseAdminBusinessesQueueResponse<AdminBusinessRow>'
        ),
        'fetchBusinessesQueue must use parseAdminBusinessesQueueResponse'
      );
      assert.ok(
        consoleSrc.includes(
          'parseAdminBusinessesQueueResponse<AdminBusinessListingRow>'
        ),
        'fetchBusinessListingsQueue must use parseAdminBusinessesQueueResponse'
      );
      const guardMatches = consoleSrc.match(
        /isModerationNotConfiguredResponse\(meta\.status,\s*rawCode\)/g
      );
      assert.ok(
        guardMatches && guardMatches.length >= 2,
        'PlaceModerationConsole must guard 503 auth locking on MODERATION_NOT_CONFIGURED across shared GET and mutation parsers'
      );
      const extractSection = (
        startMarker: string,
        endMarker: string
      ): string => {
        const start = consoleSrc.indexOf(startMarker);
        const end = consoleSrc.indexOf(endMarker, start + startMarker.length);
        assert.ok(
          start >= 0 && end > start,
          `Expected section starting with ${startMarker}`
        );
        return consoleSrc.slice(start, end);
      };
      assert.ok(
        extractSection(
          'async function settleAdminModerationPatchFetch(',
          'export async function executeAdminBusinessModerationPatch('
        ).includes('parseAdminModerationMutationResponse('),
        'settleAdminModerationPatchFetch must delegate through parseAdminModerationMutationResponse'
      );
      assert.ok(
        extractSection(
          'export async function executeAdminBusinessModerationPatch(',
          'export async function executeAdminBusinessListingModerationPatch('
        ).includes('return settleAdminModerationPatchFetch('),
        'executeAdminBusinessModerationPatch must delegate through settleAdminModerationPatchFetch'
      );
      assert.ok(
        extractSection(
          'export async function executeAdminBusinessListingModerationPatch(',
          'export async function executeAdminPhotoModerationPatch('
        ).includes('return settleAdminModerationPatchFetch('),
        'executeAdminBusinessListingModerationPatch must delegate through settleAdminModerationPatchFetch'
      );
      assert.ok(
        extractSection(
          'const executeBusinessModerationRequest = (',
          'const executeBusinessListingModerationRequest = ('
        ).includes('executeAdminBusinessModerationPatch('),
        'executeBusinessModerationRequest must delegate to executeAdminBusinessModerationPatch'
      );
      assert.ok(
        extractSection(
          'const executeBusinessListingModerationRequest = (',
          'const executePhotoModerationRequest = ('
        ).includes('executeAdminBusinessListingModerationPatch('),
        'executeBusinessListingModerationRequest must delegate to executeAdminBusinessListingModerationPatch'
      );
    });
  });
});
