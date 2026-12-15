/**
 * Hardening tests for the 5 remaining authenticated/admin/dynamic rate routes
 * (DOS/Rate#4098):
 * - apps/web/src/app/api/v1/rate/merchants/[id]/bait-report/route.ts (OPTIONS, GET, POST)
 * - apps/web/src/app/api/v1/rate/admin/businesses/route.ts (OPTIONS, GET, PATCH)
 * - apps/web/src/app/api/v1/rate/admin/place-claims/route.ts (OPTIONS, GET, PATCH)
 * - apps/web/src/app/api/v1/rate/admin/place-photos/route.ts (OPTIONS, GET, PATCH)
 * - apps/web/src/app/api/v1/rate/requests/my-watches/route.ts (OPTIONS, POST)
 *
 * Verifies guarded `context.params` resolution (400 INVALID_MERCHANT_ID),
 * top-level try/catch guards returning a sanitized 500 INTERNAL_ERROR without
 * leaking the thrown message, `Cache-Control: private, no-store` on every
 * path, and OPTIONS origin enforcement on admin/place-photos.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as adminBusinessesRoute from '../admin/businesses/route';
import * as adminPlaceClaimsRoute from '../admin/place-claims/route';
import * as adminPlacePhotosRoute from '../admin/place-photos/route';
import * as baitReportRoute from '../merchants/[id]/bait-report/route';
import * as myWatchesRoute from '../requests/my-watches/route';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const SENTINEL = 'pg-internal.dos.local:5432 password=hunter2';
const DISALLOWED_ORIGIN = 'https://evil.example';

type Handler = (...args: never[]) => Promise<Response> | Response;

/** A request whose every header read throws, standing in for any unexpected
 *  throw inside a handler (header building, auth, body read, DB client). */
function throwingRequest(method: string): NextRequest {
  const thrower = () => {
    throw new Error(SENTINEL);
  };
  return {
    method,
    url: 'https://rate.vn/api/v1/rate/test',
    headers: { get: thrower, has: thrower, entries: thrower },
    nextUrl: new URL('https://rate.vn/api/v1/rate/test'),
    json: thrower,
    text: thrower,
    body: null,
  } as unknown as NextRequest;
}

function realRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest(`https://rate.vn${path}`, { method, headers });
}

async function assertSanitized500(response: Response, label: string) {
  assert.equal(response.status, 500, `${label} status`);
  assert.equal(
    response.headers.get('cache-control'),
    'private, no-store',
    `${label} cache-control`
  );
  const text = await response.text();
  assert.ok(!text.includes('hunter2'), `${label} leaked the thrown message`);
  assert.ok(!text.includes('pg-internal'), `${label} leaked the thrown host`);
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body.ok, false);
  assert.equal(body.code, 'INTERNAL_ERROR', `${label} code`);
  assert.equal(body.error, 'Internal server error');
}

describe('route export surface (#4098)', () => {
  it('only exports Next.js HTTP handlers', () => {
    assert.deepEqual(Object.keys(baitReportRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
    for (const mod of [
      adminBusinessesRoute,
      adminPlaceClaimsRoute,
      adminPlacePhotosRoute,
    ]) {
      assert.deepEqual(Object.keys(mod).sort(), ['GET', 'OPTIONS', 'PATCH']);
    }
    assert.deepEqual(Object.keys(myWatchesRoute).sort(), ['OPTIONS', 'POST']);
  });
});

describe('merchants/[id]/bait-report params guard (#4098)', () => {
  const badContexts: Array<[string, unknown]> = [
    ['rejected params', { params: Promise.reject(new Error(SENTINEL)) }],
    ['undefined context', undefined],
    ['null params', { params: Promise.resolve(null) }],
    ['array params', { params: Promise.resolve([MERCHANT_ID]) }],
    ['non-string id', { params: Promise.resolve({ id: 42 }) }],
    ['malformed id', { params: Promise.resolve({ id: 'not-a-uuid' }) }],
    [
      'throwing getter',
      {
        params: Promise.resolve(
          Object.defineProperty({}, 'id', {
            enumerable: true,
            get() {
              throw new Error(SENTINEL);
            },
          })
        ),
      },
    ],
  ];

  for (const method of ['GET', 'POST'] as const) {
    for (const [label, context] of badContexts) {
      it(`${method} returns 400 INVALID_MERCHANT_ID on ${label}`, async () => {
        const handler = baitReportRoute[method] as unknown as Handler;
        const response = await (
          handler as (r: NextRequest, c: unknown) => Promise<Response>
        )(realRequest(method, `/api/v1/rate/merchants/x/bait-report`), context);
        assert.equal(response.status, 400);
        assert.equal(
          response.headers.get('cache-control'),
          'private, no-store'
        );
        const text = await response.text();
        assert.ok(!text.includes('hunter2'));
        const body = JSON.parse(text) as Record<string, unknown>;
        assert.equal(body.code, 'INVALID_MERCHANT_ID');
      });
    }
  }

  it('rejects a disallowed OPTIONS origin with private no-store', async () => {
    const response = await baitReportRoute.OPTIONS(
      realRequest('OPTIONS', '/api/v1/rate/merchants/x/bait-report', {
        origin: DISALLOWED_ORIGIN,
      })
    );
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });

  it('returns a sanitized 500 when a handler throws unexpectedly', async () => {
    const context = { params: Promise.resolve({ id: MERCHANT_ID }) };
    await assertSanitized500(
      await baitReportRoute.OPTIONS(throwingRequest('OPTIONS')),
      'bait-report OPTIONS'
    );
    await assertSanitized500(
      await baitReportRoute.GET(throwingRequest('GET'), context),
      'bait-report GET'
    );
    await assertSanitized500(
      await baitReportRoute.POST(throwingRequest('POST'), context),
      'bait-report POST'
    );
  });
});

describe('admin routes top-level guards (#4098)', () => {
  const routes = [
    ['admin/businesses', adminBusinessesRoute],
    ['admin/place-claims', adminPlaceClaimsRoute],
    ['admin/place-photos', adminPlacePhotosRoute],
  ] as const;

  for (const [name, mod] of routes) {
    for (const method of ['OPTIONS', 'GET', 'PATCH'] as const) {
      it(`${name} ${method} returns a sanitized 500 on an unexpected throw`, async () => {
        const handler = mod[method] as (r: NextRequest) => Promise<Response>;
        await assertSanitized500(
          await handler(throwingRequest(method)),
          `${name} ${method}`
        );
      });
    }

    it(`${name} OPTIONS rejects a disallowed origin with 403 private no-store`, async () => {
      const response = await mod.OPTIONS(
        realRequest('OPTIONS', `/api/v1/rate/${name}`, {
          origin: DISALLOWED_ORIGIN,
        })
      );
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.code, 'ORIGIN_NOT_ALLOWED');
    });

    it(`${name} OPTIONS allows a same-origin preflight with private no-store`, async () => {
      const response = await mod.OPTIONS(
        realRequest('OPTIONS', `/api/v1/rate/${name}`, {
          origin: 'https://rate.vn',
        })
      );
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    });
  }
});

describe('requests/my-watches guards (#4098)', () => {
  it('OPTIONS answers 204 with private no-store', async () => {
    const response = await myWatchesRoute.OPTIONS();
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });

  it('POST never leaks an unexpected throw and stays private no-store', async () => {
    const response = await myWatchesRoute.POST(throwingRequest('POST'));
    assert.ok(response.status >= 400, `status ${response.status}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const text = await response.text();
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('pg-internal'));
  });

  it('POST without a bearer token stays private no-store', async () => {
    const response = await myWatchesRoute.POST(
      realRequest('POST', '/api/v1/rate/requests/my-watches', {
        'content-type': 'application/json',
      })
    );
    assert.ok(response.status >= 400);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });
});
