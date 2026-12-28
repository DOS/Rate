import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { buildOriginAttestationPayload } from '@/lib/product-origin-attestation';
import * as realOriginProfile from '@/lib/product-origin-profile';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import * as realAgentTelemetry from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as realApiHandler from '@/server/rate/api-handler';
import type * as OriginEvidenceRouteModule from '../origin-evidence/[uid]/route';
import type * as OriginLookupRouteModule from '../origin-lookup/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const LOOKUP_ENDPOINT = '/api/v1/rate/origin-lookup';
const EVIDENCE_ENDPOINT = '/api/v1/rate/origin-evidence/[uid]';
const VALID_GTIN = '8934563138165';
const SAMPLE_IMEI = '356938035643809';
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25834';
const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.99 token=secret_wave202';

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111116156',
  gtin14: VALID_GTIN,
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222226156',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-6156/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 202',
      issuedAt: '2026-01-15',
      expiresAt: '2030-01-15',
      officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
      verificationStatus: 'authority_matched',
      provenance: 'regulatory_registry',
    },
  ],
});

const VALID_ATTESTATION_ROW = {
  attestation_uid: SAMPLE_UID,
  evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
  canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
};

function makeMatchedLookupResult(): Record<string, unknown> {
  return {
    matched: true,
    schemaReady: true,
    gtin: VALID_GTIN,
    gtinKind: 'ean13',
    match: {
      masterProductId: '22222222-2222-4222-8222-222222226156',
      slug: 'sample-origin-product-wave202',
      name: 'Sample Origin Product',
      brand: 'RateLab',
      categorySlug: 'smartphones',
      href: '/smartphones/sample-origin-product-wave202',
      thumbnailUrl: null,
      minPriceVnd: 10_000_000,
      merchantCount: 2,
      userRating5: 4.7,
      expertRating5: 4.5,
      matchedIdentifier: null,
      certifications: [],
      attestation: null,
      originProfile: null,
      displayOrigin: null,
    },
  };
}

function makeOriginEvidenceClient(
  resolveResult: () => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    from: () => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: () => {
          try {
            return Promise.resolve(resolveResult());
          } catch (err) {
            return Promise.reject(err);
          }
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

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
    VALID_GTIN,
    SAMPLE_IMEI,
    SAMPLE_UID,
    'joy@rate.vn',
    '203.0.113.99',
    'secret_wave202',
    'ChatGPT-User',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `metric payload leaked forbidden value: ${forbidden}`
    );
  }
}

function makeLookupRequest(
  query: string,
  userAgent: string = PII_UA_CHATGPT
): NextRequest {
  return new NextRequest(`https://rate.vn${LOOKUP_ENDPOINT}?${query}`, {
    headers: {
      'User-Agent': userAgent,
      'x-forwarded-for': '198.51.100.202',
    },
  });
}

function makeEvidenceRequest(
  uidWithSuffix = `${SAMPLE_UID}.json`,
  query = '',
  userAgent: string = PII_UA_CHATGPT
): NextRequest {
  const qs = query ? `?${query}` : '';
  return new NextRequest(
    `https://rate.vn/api/v1/rate/origin-evidence/${uidWithSuffix}${qs}`,
    {
      headers: {
        'User-Agent': userAgent,
        'x-forwarded-for': '198.51.100.203',
      },
    }
  );
}

function makeContext(uid = `${SAMPLE_UID}.json`) {
  return { params: Promise.resolve({ uid }) };
}

function makeThrowingUserAgentRequest(base: NextRequest): NextRequest {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'headers') {
        const realHeaders = Reflect.get(target, 'headers', target) as Headers;
        return new Proxy(realHeaders, {
          get(hTarget, hProp) {
            if (hProp === 'get') {
              return (name: string) => {
                if (name.toLowerCase() === 'user-agent') {
                  throw new Error('throwing User-Agent getter');
                }
                return hTarget.get(name);
              };
            }
            const hVal = Reflect.get(hTarget, hProp, hTarget);
            return typeof hVal === 'function' ? hVal.bind(hTarget) : hVal;
          },
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
  resetRateClientForTests();
});

describe('Wave 202 origin-lookup & origin-evidence telemetry (DOS/Rate#6156)', () => {
  it('registers both origin endpoints in PUBLIC_API_ENDPOINTS', () => {
    assert.ok(PUBLIC_API_ENDPOINTS.includes(LOOKUP_ENDPOINT));
    assert.ok(PUBLIC_API_ENDPOINTS.includes(EVIDENCE_ENDPOINT));
  });

  it('origin-lookup emits bounded zero-PII metrics for 200, 400 IMEI_NOT_ALLOWED, 429, 500, and 503 while preserving headers and envelopes', async () => {
    let rateAllowed = true;
    let lookupImpl: () => Promise<unknown> = async () =>
      makeMatchedLookupResult();

    const mockLimiter = {
      check: () => ({
        allowed: rateAllowed,
        limit: 30,
        remaining: rateAllowed ? 29 : 0,
        resetSeconds: 60,
      }),
      peek: () => ({
        allowed: rateAllowed,
        limit: 30,
        remaining: rateAllowed ? 29 : 0,
        resetSeconds: 60,
      }),
    };

    await withPatchedModules<typeof OriginLookupRouteModule>(
      '../origin-lookup/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          inspectRateLimiter: mockLimiter,
        },
        '@/lib/product-origin-profile': {
          ...realOriginProfile,
          lookupMasterProductByGtin: () => lookupImpl(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK (matched)
        const res200 = await route.GET(
          makeLookupRequest(`code=${VALID_GTIN}`, PII_UA_CHATGPT)
        );
        assert.equal(res200.status, 200);
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          res200.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        assert.equal(res200.headers.get('ratelimit-policy'), '30;w=60');
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 IMEI_NOT_ALLOWED
        captured.length = 0;
        const res400 = await route.GET(
          makeLookupRequest(`code=${SAMPLE_IMEI}`, 'ClaudeBot/1.0')
        );
        assert.equal(res400.status, 400);
        assert.equal(res400.headers.get('cache-control'), 'no-store');
        assert.equal(res400.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res400.headers.get('ratelimit-limit'), '30');
        const body400 = (await res400.json()) as { ok: boolean; code: string };
        assert.equal(body400.ok, false);
        assert.equal(body400.code, 'IMEI_NOT_ALLOWED');
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 429 RATE_LIMIT_EXCEEDED
        captured.length = 0;
        rateAllowed = false;
        const res429 = await route.GET(
          makeLookupRequest(`code=${VALID_GTIN}`, 'PerplexityBot/1.0')
        );
        assert.equal(res429.status, 429);
        assert.equal(res429.headers.get('cache-control'), 'no-store');
        assert.equal(res429.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res429.headers.get('ratelimit-remaining'), '0');
        assert.equal(res429.headers.get('retry-after'), '60');
        const body429 = (await res429.json()) as { ok: boolean; code: string };
        assert.equal(body429.ok, false);
        assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'perplexity',
          outcome: 'rate_limited',
        });

        // 500 unexpected lookup error
        captured.length = 0;
        rateAllowed = true;
        lookupImpl = async () => {
          throw new Error('origin lookup boom');
        };
        const res500 = await route.GET(
          makeLookupRequest(`code=${VALID_GTIN}`, 'Cursor/0.49.6')
        );
        assert.equal(res500.status, 500);
        assert.equal(res500.headers.get('cache-control'), 'no-store');
        assert.equal(res500.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res500.headers.get('ratelimit-limit'), '30');
        const body500 = (await res500.json()) as { ok: boolean };
        assert.equal(body500.ok, false);
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // 503 SERVICE_UNAVAILABLE outage
        captured.length = 0;
        lookupImpl = async () => {
          throw new RateDataUnavailableError('catalog outage', null);
        };
        const res503 = await route.GET(
          makeLookupRequest(`code=${VALID_GTIN}`, 'Google-Extended/1.0')
        );
        assert.equal(res503.status, 503);
        assert.equal(res503.headers.get('cache-control'), 'no-store');
        assert.equal(res503.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res503.headers.get('ratelimit-limit'), '30');
        const body503 = (await res503.json()) as { ok: boolean; code: string };
        assert.equal(body503.ok, false);
        assert.equal(body503.code, 'SERVICE_UNAVAILABLE');
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // Throwing metric sink never breaks response
        lookupImpl = async () => makeMatchedLookupResult();
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resSink = await route.GET(
          makeLookupRequest(`code=${VALID_GTIN}`, 'curl/8.7.1')
        );
        assert.equal(resSink.status, 200);
        assert.equal(resSink.headers.get('x-content-type-options'), 'nosniff');

        // Throwing User-Agent getter falls back to client_group: 'other'
        setTelemetryMetricSinkForTests((name, value, attributes) => {
          captured.push({ name, value, attributes });
        });
        captured.length = 0;
        const resUaThrow = await route.GET(
          makeThrowingUserAgentRequest(makeLookupRequest(`code=${VALID_GTIN}`))
        );
        assert.equal(resUaThrow.status, 200);
        assertBoundedTwoMetrics(captured, {
          endpoint: LOOKUP_ENDPOINT,
          client_group: 'other',
          outcome: 'success',
        });
      }
    );
  });

  it('origin-evidence emits bounded zero-PII metrics for 200, 400 INVALID_CHAIN_PARAM, 404, 429, 500, and 503 while preserving headers and envelopes', async () => {
    let rateAllowed = true;
    let queryResult: () => Promise<unknown> | unknown = () => ({
      data: VALID_ATTESTATION_ROW,
      error: null,
      status: 200,
    });

    const mockLimiter = {
      check: () => ({
        allowed: rateAllowed,
        limit: 30,
        remaining: rateAllowed ? 29 : 0,
        resetSeconds: 60,
      }),
    };

    await withQuietConsole(async () => {
      await withPatchedModules<typeof OriginEvidenceRouteModule>(
        '../origin-evidence/[uid]/route',
        {
          '@/server/rate/api-handler': {
            ...realApiHandler,
            inspectRateLimiter: mockLimiter,
          },
        },
        async (route) => {
          setRateClientForTests(makeOriginEvidenceClient(() => queryResult()));
          const captured = installCaptureSink();

          // 200 OK (immutable JCS bytes)
          const res200 = await route.GET(
            makeEvidenceRequest(`${SAMPLE_UID}.json`, '', PII_UA_CHATGPT),
            makeContext()
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res200.headers.get('cache-control'),
            'public, max-age=31536000, immutable'
          );
          assert.equal(
            res200.headers.get('x-content-sha256'),
            SAMPLE_ATTESTATION.payload.certBundleHash
          );
          assert.equal(res200.headers.get('ratelimit-policy'), '30;w=60');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 400 INVALID_CHAIN_PARAM
          captured.length = 0;
          const res400 = await route.GET(
            makeEvidenceRequest(
              `${SAMPLE_UID}.json`,
              'chain=unknown_chain',
              'Claude-User/1.0'
            ),
            makeContext()
          );
          assert.equal(res400.status, 400);
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assert.equal(res400.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res400.headers.get('ratelimit-limit'), '30');
          const body400 = (await res400.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body400.ok, false);
          assert.equal(body400.code, 'INVALID_CHAIN_PARAM');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'claude',
            outcome: 'client_error',
          });

          // 404 EVIDENCE_NOT_FOUND
          captured.length = 0;
          queryResult = () => ({ data: null, error: null, status: 200 });
          const res404 = await route.GET(
            makeEvidenceRequest(`${SAMPLE_UID}.json`, '', 'curl/8.7.1'),
            makeContext()
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=120'
          );
          assert.equal(res404.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res404.headers.get('ratelimit-policy'), '30;w=60');
          const body404 = (await res404.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body404.ok, false);
          assert.equal(body404.code, 'EVIDENCE_NOT_FOUND');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 429 RATE_LIMIT_EXCEEDED
          captured.length = 0;
          rateAllowed = false;
          const res429 = await route.GET(
            makeEvidenceRequest(
              `${SAMPLE_UID}.json`,
              '',
              'Perplexity-User/1.0'
            ),
            makeContext()
          );
          assert.equal(res429.status, 429);
          assert.equal(res429.headers.get('cache-control'), 'no-store');
          assert.equal(res429.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res429.headers.get('ratelimit-remaining'), '0');
          assert.equal(res429.headers.get('retry-after'), '60');
          const body429 = (await res429.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body429.ok, false);
          assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'perplexity',
            outcome: 'rate_limited',
          });

          // 500 integrity mismatch / unexpected error
          captured.length = 0;
          rateAllowed = true;
          queryResult = () => ({
            data: {
              ...VALID_ATTESTATION_ROW,
              canonical_jcs_bytes: '{"tampered":true}',
            },
            error: null,
            status: 200,
          });
          const res500 = await route.GET(
            makeEvidenceRequest(`${SAMPLE_UID}.json`, '', 'DOSClaw/2.4.0'),
            makeContext()
          );
          assert.equal(res500.status, 500);
          assert.equal(res500.headers.get('cache-control'), 'no-store');
          assert.equal(res500.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res500.headers.get('ratelimit-limit'), '30');
          const body500 = (await res500.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body500.ok, false);
          assert.equal(body500.code, 'EVIDENCE_INTEGRITY_MISMATCH');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'error',
          });

          // 503 SERVICE_UNAVAILABLE outage
          captured.length = 0;
          queryResult = () => ({
            data: null,
            error: { code: 'PGRST002', message: 'schema cache unavailable' },
            status: 503,
          });
          const res503 = await route.GET(
            makeEvidenceRequest(
              `${SAMPLE_UID}.json`,
              '',
              'Gemini-Deep-Research/1.0'
            ),
            makeContext()
          );
          assert.equal(res503.status, 503);
          assert.equal(res503.headers.get('cache-control'), 'no-store');
          assert.equal(res503.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res503.headers.get('ratelimit-limit'), '30');
          const body503 = (await res503.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body503.ok, false);
          assert.equal(body503.code, 'SERVICE_UNAVAILABLE');
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'gemini',
            outcome: 'error',
          });

          // Throwing metric sink never breaks response
          queryResult = () => ({
            data: VALID_ATTESTATION_ROW,
            error: null,
            status: 200,
          });
          setTelemetryMetricSinkForTests(() => {
            throw new Error('sink offline');
          });
          const resSink = await route.GET(
            makeEvidenceRequest(`${SAMPLE_UID}.json`, '', 'curl/8.7.1'),
            makeContext()
          );
          assert.equal(resSink.status, 200);
          assert.equal(
            resSink.headers.get('x-content-sha256'),
            SAMPLE_ATTESTATION.payload.certBundleHash
          );

          // Throwing User-Agent getter falls back to client_group: 'other'
          setTelemetryMetricSinkForTests((name, value, attributes) => {
            captured.push({ name, value, attributes });
          });
          captured.length = 0;
          const resUaThrow = await route.GET(
            makeThrowingUserAgentRequest(makeEvidenceRequest()),
            makeContext()
          );
          assert.equal(resUaThrow.status, 200);
          assertBoundedTwoMetrics(captured, {
            endpoint: EVIDENCE_ENDPOINT,
            client_group: 'other',
            outcome: 'success',
          });
        }
      );
    });
  });

  it('survives throwing extractRequestUserAgent, classifyHttpOutcome, and recordPublicApiCallMetric stubs on both routes', async () => {
    const throwingTelemetry = {
      ...realAgentTelemetry,
      extractRequestUserAgent: () => {
        throw new Error('extractRequestUserAgent boom');
      },
      classifyHttpOutcome: () => {
        throw new Error('classifyHttpOutcome boom');
      },
      recordPublicApiCallMetric: () => {
        throw new Error('recordPublicApiCallMetric boom');
      },
    };

    const mockLimiter = {
      check: () => ({
        allowed: true,
        limit: 30,
        remaining: 29,
        resetSeconds: 60,
      }),
      peek: () => ({
        allowed: true,
        limit: 30,
        remaining: 29,
        resetSeconds: 60,
      }),
    };

    await withPatchedModules<typeof OriginLookupRouteModule>(
      '../origin-lookup/route',
      {
        '@/server/rate/agent-telemetry': throwingTelemetry,
        '@/server/rate/api-handler': {
          ...realApiHandler,
          inspectRateLimiter: mockLimiter,
        },
        '@/lib/product-origin-profile': {
          ...realOriginProfile,
          lookupMasterProductByGtin: async () => makeMatchedLookupResult(),
        },
      },
      async (route) => {
        const res = await route.GET(makeLookupRequest(`code=${VALID_GTIN}`));
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as { ok: boolean };
        assert.equal(body.ok, true);
      }
    );

    await withPatchedModules<typeof OriginEvidenceRouteModule>(
      '../origin-evidence/[uid]/route',
      {
        '@/server/rate/agent-telemetry': throwingTelemetry,
        '@/server/rate/api-handler': {
          ...realApiHandler,
          inspectRateLimiter: mockLimiter,
        },
      },
      async (route) => {
        setRateClientForTests(
          makeOriginEvidenceClient(() => ({
            data: VALID_ATTESTATION_ROW,
            error: null,
            status: 200,
          }))
        );
        const res = await route.GET(makeEvidenceRequest(), makeContext());
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          res.headers.get('x-content-sha256'),
          SAMPLE_ATTESTATION.payload.certBundleHash
        );
      }
    );
  });
});
