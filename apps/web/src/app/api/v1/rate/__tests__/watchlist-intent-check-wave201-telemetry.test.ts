import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as realApiHandler from '@/server/rate/api-handler';
import * as realShoppingIntent from '@/server/rate/shopping-intent';
import type * as IntentCheckRouteModule from '../watchlist/intent-check/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const ENDPOINT = '/api/v1/rate/watchlist/intent-check';
const VALID_FRESHNESS = '2026-12-28T05:15:00.000Z';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';
const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.99 token=secret_wave201';

const SAMPLE_CRITERIA = {
  categorySlug: 'smartphones',
  minPriceVnd: null,
  maxPriceVnd: 20_000_000,
  minRamGb: null,
  minStorageGb: null,
  brands: ['apple'],
  trustedMerchantsOnly: false,
  genuineDealsOnly: false,
  minStars5: null,
  keywords: [],
};

const VALID_PAYLOAD = JSON.stringify({
  intents: [{ id: 'intent-1', criteria: SAMPLE_CRITERIA }],
  locale: 'en',
  limit: 5,
});

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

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
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function installCaptureSink(): CapturedMetric[] {
  const captured: CapturedMetric[] = [];
  setTelemetryMetricSinkForTests((name, value, attributes) => {
    captured.push({ name, value, attributes });
  });
  return captured;
}

function assertBoundedTwoMetrics(
  captured: CapturedMetric[],
  expected: { endpoint: string; client_group: string; outcome: string }
): void {
  assert.equal(captured.length, 2, 'must emit exactly 2 metrics per request');
  assert.equal(captured[0]!.name, PUBLIC_API_CALLS_METRIC);
  assert.equal(captured[0]!.value, 1);
  assert.deepEqual(captured[0]!.attributes, expected);
  assert.equal(captured[1]!.name, PUBLIC_API_DURATION_METRIC);
  assert.equal(Object.is(captured[1]!.value, -0), false);
  assert.ok(
    Number.isFinite(captured[1]!.value) && captured[1]!.value >= 0,
    'duration metric must be finite and non-negative'
  );
  assert.deepEqual(captured[1]!.attributes, expected);

  const serialized = JSON.stringify(captured);
  for (const forbidden of [
    'joy@rate.vn',
    '203.0.113.99',
    'secret_wave201',
    'ChatGPT-User',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `metric payload leaked forbidden token: ${forbidden}`
    );
  }
}

function makePostRequest(
  opts: {
    origin?: string;
    userAgent?: string;
    ip?: string;
    body?: string;
  } = {}
): NextRequest {
  return new NextRequest(`https://rate.vn${ENDPOINT}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: opts.origin ?? ALLOWED_ORIGIN,
      'User-Agent': opts.userAgent ?? PII_UA_CHATGPT,
      'x-forwarded-for': opts.ip ?? '198.51.100.201',
    },
    body: opts.body ?? VALID_PAYLOAD,
  });
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 201 watchlist/intent-check telemetry instrumentation (DOS/Rate#6144)', () => {
  it('registers /api/v1/rate/watchlist/intent-check in PUBLIC_API_ENDPOINTS', () => {
    assert.ok(PUBLIC_API_ENDPOINTS.includes(ENDPOINT));
  });

  it('emits bounded non-PII metrics for 200, 400, 403, 429, 500, 503 and isolates throwing sink', async () => {
    let ingressAllowed = true;
    let quotaBehavior = async () => ({
      allowed: true,
      limit: 20,
      remaining: 19,
      resetSeconds: 60,
      quotaStoreUnavailable: false,
    });
    let checkBehavior = async () => ({
      locale: 'en',
      count: 1,
      checkedAt: VALID_FRESHNESS,
      results: [],
      freshness: VALID_FRESHNESS,
    });

    class MockIngressRateLimiter
      extends realApiHandler.BoundedSlidingWindowRateLimiter
    {
      public override check() {
        return {
          allowed: ingressAllowed,
          limit: 60,
          remaining: ingressAllowed ? 59 : 0,
          resetSeconds: 60,
        };
      }
    }

    await withPatchedModules<typeof IntentCheckRouteModule>(
      '../watchlist/intent-check/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          BoundedSlidingWindowRateLimiter: MockIngressRateLimiter,
        },
        '@/server/rate/shopping-intent': {
          ...realShoppingIntent,
          checkIntentMatchDeploymentQuota: () => quotaBehavior(),
          checkShoppingIntents: () => checkBehavior(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK with valid freshness header
        const res200 = await route.POST(
          makePostRequest({ userAgent: PII_UA_CHATGPT })
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          VALID_FRESHNESS
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 200 OK with missing/invalid freshness falls back to unknown
        captured.length = 0;
        checkBehavior = async () => ({
          locale: 'en',
          count: 1,
          checkedAt: VALID_FRESHNESS,
          results: [],
          freshness: 'bad\r\nheader',
        });
        const res200Unknown = await route.POST(
          makePostRequest({ userAgent: 'Claude-User/1.0' })
        );
        assert.equal(res200Unknown.status, 200);
        assert.equal(
          res200Unknown.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'claude',
          outcome: 'success',
        });

        // 400 invalid JSON
        captured.length = 0;
        const res400 = await route.POST(
          makePostRequest({ userAgent: 'ClaudeBot/1.0', body: '{invalid' })
        );
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 403 disallowed origin
        captured.length = 0;
        const res403 = await route.POST(
          makePostRequest({
            origin: DISALLOWED_ORIGIN,
            userAgent: 'PerplexityBot/1.0',
          })
        );
        assert.equal(res403.status, 403);
        assert.equal(
          res403.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'perplexity',
          outcome: 'client_error',
        });

        // 429 ingress rate limited
        captured.length = 0;
        ingressAllowed = false;
        const res429Ingress = await route.POST(
          makePostRequest({ userAgent: 'curl/8.7.1' })
        );
        assert.equal(res429Ingress.status, 429);
        assert.equal(
          res429Ingress.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // 429 shared quota rate limited
        captured.length = 0;
        ingressAllowed = true;
        quotaBehavior = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 45,
          quotaStoreUnavailable: false,
        });
        const res429Quota = await route.POST(
          makePostRequest({ userAgent: 'python-requests/2.32.3' })
        );
        assert.equal(res429Quota.status, 429);
        assert.equal(
          res429Quota.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // 503 quota store unavailable
        captured.length = 0;
        quotaBehavior = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 10,
          quotaStoreUnavailable: true,
        });
        const res503Quota = await route.POST(
          makePostRequest({ userAgent: 'Google-Extended/1.0' })
        );
        assert.equal(res503Quota.status, 503);
        assert.equal(
          res503Quota.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // 503 catalog data unavailable
        captured.length = 0;
        quotaBehavior = async () => ({
          allowed: true,
          limit: 20,
          remaining: 18,
          resetSeconds: 60,
          quotaStoreUnavailable: false,
        });
        checkBehavior = async () => {
          throw new RateDataUnavailableError('catalog outage', null);
        };
        const res503Data = await route.POST(
          makePostRequest({ userAgent: 'Gemini-Deep-Research/1.0' })
        );
        assert.equal(res503Data.status, 503);
        assert.equal(
          res503Data.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // 500 unexpected batch check error
        captured.length = 0;
        checkBehavior = async () => {
          throw new Error('batch checker boom');
        };
        const res500 = await route.POST(
          makePostRequest({ userAgent: 'DOSClaw/2.4.0' })
        );
        assert.equal(res500.status, 500);
        assert.equal(
          res500.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // Throwing metric sink never fails HTTP response
        checkBehavior = async () => ({
          locale: 'en',
          count: 1,
          checkedAt: VALID_FRESHNESS,
          results: [],
          freshness: VALID_FRESHNESS,
        });
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resIsolated = await route.POST(
          makePostRequest({ userAgent: 'Cursor/0.49.6' })
        );
        assert.equal(resIsolated.status, 200);
        assert.equal(
          resIsolated.headers.get(DATA_FRESHNESS_HEADER),
          VALID_FRESHNESS
        );
      }
    );
  });

  it('survives throwing request headers getter and still emits fallback client_group other', async () => {
    await withPatchedModules<typeof IntentCheckRouteModule>(
      '../watchlist/intent-check/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntent,
          resolveShoppingIntentOriginHeaders: () => ({
            headers: { 'Cache-Control': 'no-store', Vary: 'Origin' },
            origin: null,
            originAllowed: true,
          }),
          checkIntentMatchDeploymentQuota: async () => ({
            allowed: true,
            limit: 20,
            remaining: 19,
            resetSeconds: 60,
            quotaStoreUnavailable: false,
          }),
          checkShoppingIntents: async () => ({
            locale: 'en',
            count: 1,
            checkedAt: VALID_FRESHNESS,
            results: [],
            freshness: VALID_FRESHNESS,
          }),
        },
      },
      async (route) => {
        const captured = installCaptureSink();
        const revokedReq = new Proxy(makePostRequest(), {
          get(target, prop) {
            if (prop === 'headers') {
              throw new Error('revoked headers');
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const res = await route.POST(revokedReq);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), VALID_FRESHNESS);
        assertBoundedTwoMetrics(captured, {
          endpoint: ENDPOINT,
          client_group: 'other',
          outcome: 'success',
        });
      }
    );
  });
});
