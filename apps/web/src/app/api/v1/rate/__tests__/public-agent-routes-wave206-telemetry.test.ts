import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as realServerRate from '@/server/rate';
import * as realReviewRequests from '@/server/rate/review-requests';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  safeExtractCreatedRecordsFreshness,
  setTelemetryMetricSinkForTests,
  withPublicApiTelemetry,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import { sanitizeOpenApiValue } from '@/server/rate/openapi-route';
import * as openApiRoute from '../openapi/route';
import * as openApiJsonRoute from '../openapi.json/route';
import type * as RequestsRouteModule from '../requests/route';
import type * as ReviewsRouteModule from '../reviews/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const REQUESTS_ENDPOINT = '/api/v1/rate/requests';
const REVIEWS_ENDPOINT = '/api/v1/rate/reviews';
const OPENAPI_ENDPOINT = '/api/v1/rate/openapi';
const MASTER_ID = '33333333-3333-4333-8333-333333336214';
const UA = 'ChatGPT-User/1.0 user=buyer@example.com token=secret_wave206';
const OLDER_ISO = '2026-12-26T08:00:00.000Z';
const NEWER_ISO = '2026-12-28T06:30:00.000Z';

let ipCounter = 1;
function makeRequest(pathAndQuery: string, ip?: string): NextRequest {
  ipCounter += 1;
  return new NextRequest(`https://rate.vn${pathAndQuery}`, {
    headers: {
      'user-agent': UA,
      'x-forwarded-for': ip ?? `198.51.206.${(ipCounter % 240) + 1}`,
    },
  });
}

async function withPatchedRoute<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const internals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = internals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];
  internals._load = function patchedLoad(req, parent, isMain) {
    return Object.hasOwn(mocks, req)
      ? mocks[req]
      : origLoad.call(this, req, parent, isMain);
  };
  try {
    await withQuietConsole(() => fn(require(routePath) as T));
  } finally {
    internals._load = origLoad;
    if (prevEntry) {
      require.cache[routePath] = prevEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

function installCaptureSink(): CapturedMetric[] {
  const captured: CapturedMetric[] = [];
  setTelemetryMetricSinkForTests((name, value, attributes) => {
    captured.push({ name, value, attributes });
  });
  return captured;
}

function assertMetricPair(
  captured: CapturedMetric[],
  endpoint: string,
  outcome: string
): void {
  assert.deepEqual(
    captured.map((m) => m.name),
    [PUBLIC_API_CALLS_METRIC, PUBLIC_API_DURATION_METRIC]
  );
  const expected = { endpoint, client_group: 'chatgpt', outcome };
  assert.deepEqual(captured[0]!.attributes, expected);
  assert.deepEqual(captured[1]!.attributes, expected);
  assert.equal(captured[0]!.value, 1);
  assert.ok(Number.isFinite(captured[1]!.value) && captured[1]!.value >= 0);
  assert.doesNotMatch(
    JSON.stringify(captured),
    /buyer@example\.com|secret_wave206|ChatGPT-User/
  );
  captured.length = 0;
}

function assertError(res: Response, status: number): void {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), DATA_FRESHNESS_UNKNOWN);
}

function listResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    sort: 'hot',
    schemaReady: true,
    degraded: false,
    primaryReadFailed: false,
    totalOpenCount: 2,
    requests: [
      { id: 'req-1', created_at: NEWER_ISO },
      { id: 'req-2', created_at: OLDER_ISO },
    ],
    topRespondents: [],
    ...overrides,
  };
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 206 public agent routes telemetry (DOS/Rate#6214)', () => {
  it('registers the 3 endpoints (28 in total)', () => {
    assert.equal(PUBLIC_API_ENDPOINTS.length, 28);
    for (const endpoint of [
      REQUESTS_ENDPOINT,
      REVIEWS_ENDPOINT,
      OPENAPI_ENDPOINT,
    ] as const) {
      assert.ok(PUBLIC_API_ENDPOINTS.includes(endpoint));
    }
  });

  it('requests GET emits metrics and the newest created_at, and keeps its cache and error headers', async () => {
    let load: () => Promise<unknown> = async () => listResult();
    await withPatchedRoute<typeof RequestsRouteModule>(
      '../requests/route',
      {
        '@/server/rate/review-requests': {
          ...realReviewRequests,
          listReviewRequests: () => load(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        const ok = await route.GET(makeRequest(REQUESTS_ENDPOINT));
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
        assert.equal(
          ok.headers.get('cache-control'),
          'public, s-maxage=30, stale-while-revalidate=60'
        );
        assert.equal((await ok.json()).requests.length, 2);
        assertMetricPair(captured, REQUESTS_ENDPOINT, 'success');

        load = async () => listResult({ degraded: true, requests: [] });
        const degraded = await route.GET(makeRequest(REQUESTS_ENDPOINT));
        assert.equal(degraded.status, 200);
        assert.equal(degraded.headers.get('cache-control'), 'no-store');
        assert.equal(
          degraded.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertMetricPair(captured, REQUESTS_ENDPOINT, 'success');

        load = async () => {
          throw new Error('loader failed');
        };
        assertError(await route.GET(makeRequest(REQUESTS_ENDPOINT)), 500);
        assertMetricPair(captured, REQUESTS_ENDPOINT, 'error');

        load = async () => ({ ok: true });
        assertError(await route.GET(makeRequest(REQUESTS_ENDPOINT)), 500);
        assertMetricPair(captured, REQUESTS_ENDPOINT, 'error');

        route.OPTIONS();
        assert.equal(captured.length, 0, 'OPTIONS must not emit metrics');
      }
    );
  });

  it('reviews GET emits metrics and the newest review timestamp for every outcome', async () => {
    let loadPage: () => Promise<unknown> = async () => ({
      reviews: [
        { id: 'rev-1', created_at: OLDER_ISO, edited_at: NEWER_ISO },
        { id: 'rev-2', created_at: OLDER_ISO },
      ],
      totalCount: 2,
      nextCursor: null,
      hasMore: false,
    });
    await withPatchedRoute<typeof ReviewsRouteModule>(
      '../reviews/route',
      {
        '@/server/rate': {
          ...realServerRate,
          isCachedPublishedMasterProduct: async (id: string) =>
            id === MASTER_ID,
          getCachedMasterProductReviewsPage: () => loadPage(),
          getCachedMasterProductReviewSummary: async () => null,
        },
      },
      async (route) => {
        const captured = installCaptureSink();
        const url = `${REVIEWS_ENDPOINT}?masterProductId=${MASTER_ID}`;

        const ok = await route.GET(makeRequest(url));
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
        assert.equal(
          ok.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=300'
        );
        assert.equal((await ok.json()).data.length, 2);
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'success');

        assertError(await route.GET(makeRequest(REVIEWS_ENDPOINT)), 400);
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'client_error');

        const missing = MASTER_ID.replace('6214', '0000');
        assertError(
          await route.GET(
            makeRequest(`${REVIEWS_ENDPOINT}?masterProductId=${missing}`)
          ),
          404
        );
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'client_error');

        loadPage = async () => {
          throw new RateDataUnavailableError('outage', null);
        };
        assertError(await route.GET(makeRequest(url)), 503);
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'error');

        loadPage = async () => null;
        assertError(await route.GET(makeRequest(url)), 500);
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'error');

        let limited: Response | null = null;
        for (let i = 0; i < 500 && !limited; i += 1) {
          captured.length = 0;
          const res = await route.GET(
            makeRequest(REVIEWS_ENDPOINT, '198.51.100.206')
          );
          if (res.status === 429) limited = res;
        }
        assert.ok(limited, 'the read limit must be reached');
        assertError(limited, 429);
        assert.ok(limited.headers.get('retry-after'));
        assertMetricPair(captured, REVIEWS_ENDPOINT, 'rate_limited');
      }
    );
  });

  it('openapi and openapi.json share one endpoint tag and report unknown freshness', async () => {
    const captured = installCaptureSink();
    for (const [route, path] of [
      [openApiRoute, OPENAPI_ENDPOINT],
      [openApiJsonRoute, `${OPENAPI_ENDPOINT}.json`],
    ] as const) {
      const res = await route.GET(makeRequest(path));
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=3600, stale-while-revalidate=86400'
      );
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.ok((await res.json()).paths);
      assertMetricPair(captured, OPENAPI_ENDPOINT, 'success');
    }

    const broken = {
      headers: new Headers({ 'user-agent': UA }),
      url: 'ftp://rate.vn/openapi',
    } as unknown as Request;
    await withQuietConsole(async () => {
      assertError(await openApiRoute.GET(broken), 500);
    });
    assertMetricPair(captured, OPENAPI_ENDPOINT, 'error');
  });

  it('openapi sanitizer drops unsafe keys in any letter case', () => {
    const input = JSON.parse(
      '{"safe":1,"__PROTO__":{"x":1},"Constructor":2,"nested":{"pRoToTyPe":3,"__proto__":4,"ok":5}}'
    ) as unknown;
    assert.deepEqual(sanitizeOpenApiValue(input), {
      safe: 1,
      nested: { ok: 5 },
    });
  });

  it('created-record freshness ignores invalid, hostile and missing timestamps', () => {
    const throwing = Object.defineProperty({}, 'created_at', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(
      safeExtractCreatedRecordsFreshness([
        { created_at: 'not-a-date' },
        throwing,
        null,
        { created_at: OLDER_ISO, updated_at: NEWER_ISO },
      ]),
      NEWER_ISO
    );
    for (const empty of [[], null, 'x', [{ created_at: 5 }]]) {
      assert.equal(
        safeExtractCreatedRecordsFreshness(empty),
        DATA_FRESHNESS_UNKNOWN
      );
    }
  });

  it('withPublicApiTelemetry survives a failing sink and records a rejecting handler as error', async () => {
    setTelemetryMetricSinkForTests(() => {
      throw new Error('sink down');
    });
    const res = await withPublicApiTelemetry(OPENAPI_ENDPOINT, null, async () =>
      Response.json({ ok: true })
    );
    assert.equal(res.status, 200);

    const captured = installCaptureSink();
    await assert.rejects(
      withPublicApiTelemetry(
        OPENAPI_ENDPOINT,
        makeRequest(OPENAPI_ENDPOINT),
        async () => {
          throw new Error('handler failed');
        }
      ),
      /handler failed/
    );
    assertMetricPair(captured, OPENAPI_ENDPOINT, 'error');
  });
});
