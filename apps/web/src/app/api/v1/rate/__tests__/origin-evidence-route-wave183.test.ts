import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  buildOriginAttestationPayload,
  computeSha256Hex,
} from '@/lib/product-origin-attestation';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import * as originEvidenceRoute from '../origin-evidence/[uid]/route';

Object.assign(globalThis, { AsyncLocalStorage });

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25834';
const BASE_URL = `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`;

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111115834',
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222225834',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-5834/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 183',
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

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${183 + (octet3 % 50)}.${octet4}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function defineOwnProto<T extends object>(obj: T): T {
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeOriginEvidenceClient(
  resolveResult: (
    filters: Record<string, unknown>
  ) => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    from: () => {
      const filters: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return builder;
        },
        maybeSingle: () => {
          try {
            return Promise.resolve(resolveResult(filters));
          } catch (err) {
            return Promise.reject(err);
          }
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeValidContext(uid = `${SAMPLE_UID}.json`) {
  return { params: Promise.resolve({ uid }) };
}

function assertErrorInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods`
  );
}

interface EvidenceRouteStubs {
  rateApi?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedOriginEvidenceRoute(
  stubs: EvidenceRouteStubs,
  fn: (route: typeof originEvidenceRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../origin-evidence/[uid]/route');
  const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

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
  ): unknown {
    if (req === '@/lib/rate-api' && stubs.rateApi) {
      return { ...realRateApi, ...stubs.rateApi };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof originEvidenceRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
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

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('Wave 183: GET /api/v1/rate/origin-evidence/[uid] 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5834)', () => {
  it('preserves exact existing export surface (GET, OPTIONS, runtime = nodejs)', () => {
    assert.deepEqual(Object.keys(originEvidenceRoute).sort(), [
      'GET',
      'OPTIONS',
      'runtime',
    ]);
    assert.equal(originEvidenceRoute.runtime, 'nodejs');
    assert.equal(typeof originEvidenceRoute.GET, 'function');
    assert.equal(typeof originEvidenceRoute.OPTIONS, 'function');
  });

  describe('1. OPTIONS immutable-headers-safe nosniff and null-prototype envelopes across 400, 404, 429, 500, 503', () => {
    it('emits nosniff and X-Content-SHA256 expose header on OPTIONS 204 without Cache-Control and handles immutable headers', async () => {
      const res = await originEvidenceRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, OPTIONS'
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
      assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
      assert.ok(
        res.headers
          .get('access-control-expose-headers')
          ?.includes('X-Content-SHA256')
      );

      class ImmutableOptionsResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      await withStubbedOriginEvidenceRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits null-prototype envelopes and aligned RateLimit-Policy across 400, 404, 429 (Policy + Retry-After), 500, and 503', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withQuietConsole(async () => {
        await withStubbedOriginEvidenceRoute(
          {
            rateApi: {
              getRateClient: () =>
                makeOriginEvidenceClient(() => ({
                  data: VALID_ATTESTATION_ROW,
                  error: null,
                  status: 200,
                })),
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            // 200 immutable verbatim JCS bytes with aligned RateLimit-Policy
            const res200 = await route.GET(
              new NextRequest(BASE_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeValidContext()
            );
            assert.equal(res200.status, 200);
            assert.equal(
              res200.headers.get('cache-control'),
              'public, max-age=31536000, immutable'
            );
            assert.equal(
              res200.headers.get('x-content-type-options'),
              'nosniff'
            );
            assert.equal(res200.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(
              res200.headers.get('x-content-sha256'),
              SAMPLE_ATTESTATION.payload.certBundleHash
            );
            const raw200 = await res200.text();
            assert.equal(raw200, SAMPLE_ATTESTATION.canonicalJcsJson);
            assert.equal(HAS_LONE_SURROGATE_RE.test(raw200), false);

            // 400 INVALID_QUERY
            const res400Query = await route.GET(
              {
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                url: '//evil.example/api/v1/rate/origin-evidence/0x0',
              } as unknown as NextRequest,
              makeValidContext()
            );
            assertErrorInvariants(res400Query, 400, '400 INVALID_QUERY');
            assert.equal(
              res400Query.headers.get('ratelimit-policy'),
              '30;w=60'
            );
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.deepEqual(await res400Query.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });

            // 400 INVALID_ATTESTATION_UID
            const res400Uid = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/origin-evidence/not-a-uid',
                { headers: { 'x-forwarded-for': nextIp() } }
              ),
              makeValidContext('not-a-uid')
            );
            assertErrorInvariants(
              res400Uid,
              400,
              '400 INVALID_ATTESTATION_UID'
            );
            assert.equal(res400Uid.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(res400Uid.headers.get('ratelimit-limit'), '30');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(
              ((await res400Uid.json()) as { code: string }).code,
              'INVALID_ATTESTATION_UID'
            );

            // 400 INVALID_CHAIN_PARAM
            const res400Chain = await route.GET(
              new NextRequest(`${BASE_URL}?chain=invalid`, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeValidContext()
            );
            assertErrorInvariants(res400Chain, 400, '400 INVALID_CHAIN_PARAM');
            assert.equal(
              res400Chain.headers.get('ratelimit-policy'),
              '30;w=60'
            );
            assert.equal(res400Chain.headers.get('ratelimit-limit'), '30');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(
              ((await res400Chain.json()) as { code: string }).code,
              'INVALID_CHAIN_PARAM'
            );

            // 429 RATE_LIMIT_EXCEEDED: null-proto, emits RateLimit-Policy, exposes Retry-After, RateLimit-Policy, and X-Rate-Data-Freshness
            const origNow = Date.now;
            let currentNow = origNow();
            Date.now = () => currentNow;
            try {
              const burstIp = nextIp();
              let res429: Response | null = null;
              for (let i = 0; i < 31; i += 1) {
                const r = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: { 'x-forwarded-for': burstIp },
                  }),
                  makeValidContext()
                );
                if (r.status === 429) {
                  res429 = r;
                  break;
                }
              }
              assert.ok(res429, 'expected 429 after 30 inspect requests');
              assertErrorInvariants(res429, 429, '429 inspect limiter');
              assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
              assert.equal(res429.headers.get('ratelimit-limit'), '30');
              assert.equal(res429.headers.get('ratelimit-remaining'), '0');
              assert.equal(res429.headers.get('ratelimit-policy'), '30;w=60');
              assert.ok(
                Number(res429.headers.get('retry-after')) >= 1,
                'expected positive Retry-After header on 429'
              );
              const exposed429 = (
                res429.headers.get('access-control-expose-headers') ?? ''
              )
                .split(',')
                .map((token) => token.trim());
              assert.ok(
                exposed429.includes('Retry-After'),
                'expected Retry-After in Access-Control-Expose-Headers on 429'
              );
              assert.ok(
                exposed429.includes('RateLimit-Policy'),
                'expected RateLimit-Policy in Access-Control-Expose-Headers on 429'
              );
              assert.ok(
                exposed429.includes('X-Rate-Data-Freshness'),
                'expected X-Rate-Data-Freshness in Access-Control-Expose-Headers on 429'
              );
              assert.deepEqual(await res429.json(), {
                ok: false,
                code: 'RATE_LIMIT_EXCEEDED',
                error:
                  'Rate limit exceeded. Maximum 30 inspections per minute.',
              });

              // Mid-window check: Retry-After shrinks (< 60) while RateLimit-Policy stays 30;w=60
              currentNow += 25_000;
              const res429Mid = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': burstIp },
                }),
                makeValidContext()
              );
              assertErrorInvariants(res429Mid, 429, '429 inspect mid-window');
              assert.equal(res429Mid.headers.get('ratelimit-limit'), '30');
              assert.equal(res429Mid.headers.get('ratelimit-remaining'), '0');
              assert.equal(
                res429Mid.headers.get('ratelimit-policy'),
                '30;w=60'
              );
              const retryAfterMid = Number(
                res429Mid.headers.get('retry-after')
              );
              assert.ok(
                retryAfterMid >= 1 && retryAfterMid < 60,
                `expected mid-window Retry-After in [1, 59], got ${retryAfterMid}`
              );
              assert.equal(
                res429Mid.headers.get('ratelimit-reset'),
                String(retryAfterMid)
              );
            } finally {
              Date.now = origNow;
            }
          }
        );

        // 404 EVIDENCE_NOT_FOUND
        const notFoundBodies: unknown[] = [];
        class NotFoundCapture extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            notFoundBodies.push(body);
            return NextResponse.json(body, init);
          }
        }
        await withStubbedOriginEvidenceRoute(
          {
            rateApi: {
              getRateClient: () =>
                makeOriginEvidenceClient(() => ({
                  data: null,
                  error: null,
                  status: 200,
                })),
            },
            nextServer: { NextResponse: NotFoundCapture },
          },
          async (route) => {
            const res404 = await route.GET(
              new NextRequest(BASE_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeValidContext()
            );
            assert.equal(res404.status, 404);
            assert.equal(
              res404.headers.get('cache-control'),
              'public, s-maxage=60, stale-while-revalidate=120'
            );
            assert.equal(
              res404.headers.get('x-content-type-options'),
              'nosniff'
            );
            assert.equal(res404.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(Object.getPrototypeOf(notFoundBodies.at(-1)), null);
            assert.deepEqual(await res404.json(), {
              ok: false,
              code: 'EVIDENCE_NOT_FOUND',
              error: 'Attestation evidence not found.',
            });
          }
        );

        // 500 EVIDENCE_INTEGRITY_MISMATCH
        const mismatchBodies: unknown[] = [];
        class MismatchCapture extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            mismatchBodies.push(body);
            return NextResponse.json(body, init);
          }
        }
        await withStubbedOriginEvidenceRoute(
          {
            rateApi: {
              getRateClient: () =>
                makeOriginEvidenceClient(() => ({
                  data: {
                    ...VALID_ATTESTATION_ROW,
                    canonical_jcs_bytes:
                      SAMPLE_ATTESTATION.canonicalJcsJson.replace(
                        '"VN"',
                        '"US"'
                      ),
                  },
                  error: null,
                  status: 200,
                })),
            },
            nextServer: { NextResponse: MismatchCapture },
          },
          async (route) => {
            const res500Mismatch = await route.GET(
              new NextRequest(BASE_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeValidContext()
            );
            assertErrorInvariants(
              res500Mismatch,
              500,
              '500 EVIDENCE_INTEGRITY_MISMATCH'
            );
            assert.equal(
              res500Mismatch.headers.get('ratelimit-policy'),
              '30;w=60'
            );
            assert.equal(res500Mismatch.headers.get('ratelimit-limit'), '30');
            assert.equal(Object.getPrototypeOf(mismatchBodies.at(-1)), null);
            assert.deepEqual(await res500Mismatch.json(), {
              ok: false,
              code: 'EVIDENCE_INTEGRITY_MISMATCH',
              error:
                'Stored attestation evidence failed integrity verification.',
            });
          }
        );
      });
    });
  });

  describe('2. Guarded 503 SERVICE_UNAVAILABLE vs 500 error handling and Wave 118 preservation', () => {
    it('maps RateDataUnavailableError instances, cross-realm, null-proto, getRateClient throws, and envelope errors to 503 SERVICE_UNAVAILABLE with null-proto body', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('origin_evidence', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.product_attestations" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, outageErr] of outageErrors) {
          const capturedBodies: unknown[] = [];
          class CapturingNextResponse extends NextResponse {
            static override json<JsonBody>(
              body: JsonBody,
              init?: ResponseInit
            ): NextResponse<JsonBody> {
              capturedBodies.push(body);
              return NextResponse.json(body, init);
            }
          }

          // Rejected query promise
          await withStubbedOriginEvidenceRoute(
            {
              rateApi: {
                getRateClient: () =>
                  makeOriginEvidenceClient(() => Promise.reject(outageErr)),
              },
              nextServer: { NextResponse: CapturingNextResponse },
            },
            async (route) => {
              const res = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                }),
                makeValidContext()
              );
              assertErrorInvariants(res, 503, `rejected ${label}`);
              assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
              assert.equal(res.headers.get('ratelimit-limit'), '30');
              assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
              const body = (await res.json()) as {
                ok: boolean;
                code: string;
                error: string;
              };
              assert.deepEqual(body, {
                ok: false,
                code: 'SERVICE_UNAVAILABLE',
                error: 'Attestation evidence is temporarily unavailable',
              });
              assert.equal(
                /PGRST|relation|schema|timeout/i.test(body.error),
                false
              );
            }
          );

          // Sync throw from getRateClient()
          await withStubbedOriginEvidenceRoute(
            {
              rateApi: {
                getRateClient: () => {
                  throw outageErr;
                },
              },
              nextServer: { NextResponse: CapturingNextResponse },
            },
            async (route) => {
              const res = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                }),
                makeValidContext()
              );
              assertErrorInvariants(res, 503, `getRateClient throw ${label}`);
              assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
              assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
              assert.equal(
                ((await res.json()) as { code: string }).code,
                'SERVICE_UNAVAILABLE'
              );
            }
          );

          // Envelope error with status 503 or omitted status
          for (const envStatus of [503, undefined] as const) {
            await withStubbedOriginEvidenceRoute(
              {
                rateApi: {
                  getRateClient: () =>
                    makeOriginEvidenceClient(() =>
                      envStatus === undefined
                        ? { data: null, error: outageErr }
                        : { data: null, error: outageErr, status: envStatus }
                    ),
                },
                nextServer: { NextResponse: CapturingNextResponse },
              },
              async (route) => {
                const res = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: { 'x-forwarded-for': nextIp() },
                  }),
                  makeValidContext()
                );
                assertErrorInvariants(
                  res,
                  503,
                  `envelope status=${String(envStatus)} ${label}`
                );
                assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
                assert.equal(
                  Object.getPrototypeOf(capturedBodies.at(-1)),
                  null
                );
                assert.equal(
                  ((await res.json()) as { code: string }).code,
                  'SERVICE_UNAVAILABLE'
                );
              }
            );
          }
        }
      });
    });

    it('maps Wave 118 gateway 502/503 envelopes to 503 while keeping non-outage errors, status 205, hostile errors, and throwing outage guard at 500 with null-proto body', async () => {
      const throwingNameObj = Object.defineProperty({}, 'name', {
        enumerable: true,
        get() {
          throw new Error('hostile name getter');
        },
      });
      const revokedErr = makeRevokedProxy({
        name: 'RateDataUnavailableError',
      });

      const nonOutageThrows: Array<[string, unknown]> = [
        [
          'plain PGRST503 object without RateDataUnavailableError name',
          { code: 'PGRST503', status: 503, message: 'Upstream timeout' },
        ],
        ['generic Error', new Error('PGRST999 unexpected query failure')],
        ['throwing name getter object', throwingNameObj],
        ['revoked Proxy error', revokedErr],
      ];

      await withQuietConsole(async () => {
        for (const [label, err] of nonOutageThrows) {
          const capturedBodies: unknown[] = [];
          class CapturingNextResponse extends NextResponse {
            static override json<JsonBody>(
              body: JsonBody,
              init?: ResponseInit
            ): NextResponse<JsonBody> {
              capturedBodies.push(body);
              return NextResponse.json(body, init);
            }
          }

          await withStubbedOriginEvidenceRoute(
            {
              rateApi: {
                getRateClient: () =>
                  makeOriginEvidenceClient(() => Promise.reject(err)),
              },
              nextServer: { NextResponse: CapturingNextResponse },
            },
            async (route) => {
              const res = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                }),
                makeValidContext()
              );
              assertErrorInvariants(res, 500, label);
              assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
              assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
              assert.deepEqual(await res.json(), {
                ok: false,
                error: 'Failed to load attestation evidence',
              });
            }
          );
        }

        // Throwing isRateDataUnavailableError guard falls safely to 500
        const guardBodies: unknown[] = [];
        class GuardCapture extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            guardBodies.push(body);
            return NextResponse.json(body, init);
          }
        }
        await withStubbedOriginEvidenceRoute(
          {
            rateApi: {
              getRateClient: () =>
                makeOriginEvidenceClient(() =>
                  Promise.reject(
                    new RateDataUnavailableError('db', { message: 'down' })
                  )
                ),
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('outage guard exploded');
              },
            },
            nextServer: { NextResponse: GuardCapture },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(BASE_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeValidContext()
            );
            assertErrorInvariants(res, 500, 'throwing outage guard');
            assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(Object.getPrototypeOf(guardBodies.at(-1)), null);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to load attestation evidence',
            });
          }
        );

        // Wave 186 classifies real gateway 502/503 envelopes as 503 SERVICE_UNAVAILABLE
        // (never 404), while protocol status 205 with RateDataUnavailableError still
        // fails closed to 500 with null-proto body.
        const wave118Envelopes: Array<[string, unknown, 500 | 503]> = [
          ['error-less 503', { data: null, error: null, status: 503 }, 503],
          [
            'error-less string 502',
            { data: null, error: null, status: '502' },
            503,
          ],
          [
            'PGRST205 with status 503',
            { data: null, error: { code: 'PGRST205' }, status: 503 },
            503,
          ],
          [
            'PGRST205 with error.status 503',
            {
              data: null,
              error: { code: 'PGRST205', status: 503 },
              status: 503,
            },
            503,
          ],
          [
            'status 205 with RateDataUnavailableError fails closed to 500',
            {
              data: null,
              error: new RateDataUnavailableError('db', { message: 'odd' }),
              status: 205,
            },
            500,
          ],
        ];
        for (const [label, envelope, expectedStatus] of wave118Envelopes) {
          const envBodies: unknown[] = [];
          class EnvCapture extends NextResponse {
            static override json<JsonBody>(
              body: JsonBody,
              init?: ResponseInit
            ): NextResponse<JsonBody> {
              envBodies.push(body);
              return NextResponse.json(body, init);
            }
          }
          await withStubbedOriginEvidenceRoute(
            {
              rateApi: {
                getRateClient: () => makeOriginEvidenceClient(() => envelope),
              },
              nextServer: { NextResponse: EnvCapture },
            },
            async (route) => {
              const res = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                }),
                makeValidContext()
              );
              assertErrorInvariants(res, expectedStatus, label);
              assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
              assert.equal(Object.getPrototypeOf(envBodies.at(-1)), null);
              if (expectedStatus === 503) {
                assert.deepEqual(await res.json(), {
                  ok: false,
                  code: 'SERVICE_UNAVAILABLE',
                  error: 'Attestation evidence is temporarily unavailable',
                });
              } else {
                assert.deepEqual(await res.json(), {
                  ok: false,
                  error: 'Failed to load attestation evidence',
                });
              }
            }
          );
        }
      });
    });
  });

  describe('3. Hostile request/header failures (500) and hardened resolveUidParam (400)', () => {
    it('does not swallow throwing request.headers/nextUrl/url getters or revoked Proxy requests (returns null-proto 500)', async () => {
      const hostileCaptured: unknown[] = [];
      class HostileCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          hostileCaptured.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withQuietConsole(async () => {
        await withStubbedOriginEvidenceRoute(
          {
            rateApi: {
              getRateClient: () =>
                makeOriginEvidenceClient(() => ({
                  data: VALID_ATTESTATION_ROW,
                  error: null,
                  status: 200,
                })),
            },
            nextServer: { NextResponse: HostileCapture },
          },
          async (route) => {
            const hostileRequests: Array<[string, NextRequest]> = [
              [
                'revoked Proxy request',
                makeRevokedProxy(new NextRequest(BASE_URL)),
              ],
              [
                'throwing request.headers getter',
                {
                  get headers() {
                    throw new Error('hostile headers getter');
                  },
                  url: BASE_URL,
                } as unknown as NextRequest,
              ],
              [
                'revoked Proxy request.headers',
                {
                  headers: makeRevokedProxy(
                    new Headers({ 'x-forwarded-for': nextIp() })
                  ),
                  url: BASE_URL,
                } as unknown as NextRequest,
              ],
              [
                'throwing request.headers.get getter',
                {
                  headers: {
                    get get() {
                      throw new Error('hostile headers.get getter');
                    },
                  },
                  url: BASE_URL,
                } as unknown as NextRequest,
              ],
              [
                'throwing request.nextUrl getter',
                {
                  headers: new Headers({ 'x-forwarded-for': nextIp() }),
                  get nextUrl() {
                    throw new Error('hostile nextUrl getter');
                  },
                } as unknown as NextRequest,
              ],
              [
                'throwing request.url getter',
                {
                  headers: new Headers({ 'x-forwarded-for': nextIp() }),
                  nextUrl: {
                    searchParams: new URLSearchParams('chain=mainnet'),
                  },
                  get url() {
                    throw new Error('hostile request.url getter');
                  },
                } as unknown as NextRequest,
              ],
              ['null request', null as unknown as NextRequest],
              ['array request', [] as unknown as NextRequest],
            ];

            for (const [label, req] of hostileRequests) {
              const res = await route.GET(req, makeValidContext());
              assertErrorInvariants(res, 500, label);
              assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
              assert.equal(
                Object.getPrototypeOf(hostileCaptured.at(-1)),
                null,
                `${label}: expected null-prototype 500 body`
              );
              assert.deepEqual(await res.json(), {
                ok: false,
                error: 'Failed to load attestation evidence',
              });
            }
          }
        );
      });
    });

    it('hardens resolveUidParam against prototype keys, own __proto__, revoked Proxies, throwing getters, and control/surrogate chars', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const throwingParamsCtx = Object.defineProperty({}, 'params', {
        enumerable: true,
        get() {
          throw new Error('throwing context.params getter');
        },
      });
      const throwingUidResolved = Object.defineProperty({}, 'uid', {
        enumerable: true,
        get() {
          throw new Error('throwing resolved.uid getter');
        },
      });

      const badContexts: Array<[string, unknown]> = [
        ['null context', null],
        ['undefined context', undefined],
        ['array context', []],
        ['revoked Proxy context', makeRevokedProxy({})],
        [
          'context with own __proto__',
          defineOwnProto({ params: Promise.resolve({ uid: SAMPLE_UID }) }),
        ],
        ['throwing context.params getter', throwingParamsCtx],
        [
          'rejected params promise',
          { params: Promise.reject(new Error('params rejected')) },
        ],
        ['revoked Proxy params', { params: makeRevokedProxy({}) }],
        [
          'resolved params with own __proto__',
          { params: Promise.resolve(defineOwnProto({ uid: SAMPLE_UID })) },
        ],
        [
          'resolved params with inherited uid only',
          { params: Promise.resolve(Object.create({ uid: SAMPLE_UID })) },
        ],
        [
          'resolved params with throwing uid getter',
          { params: Promise.resolve(throwingUidResolved) },
        ],
        ['prototype key __proto__', makeValidContext('__proto__')],
        ['prototype key constructor', makeValidContext('constructor')],
        ['prototype key prototype', makeValidContext('prototype')],
        ['uid with NUL control char', makeValidContext(`${SAMPLE_UID}\u0000`)],
        [
          'uid with lone high surrogate',
          makeValidContext(`${SAMPLE_UID}\uD800`),
        ],
        [
          'overlong uid (>128 chars)',
          makeValidContext(`${SAMPLE_UID}${'a'.repeat(100)}`),
        ],
      ];

      await withStubbedOriginEvidenceRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          for (const [label, ctx] of badContexts) {
            const res = await route.GET(
              new NextRequest(BASE_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              ctx as Parameters<typeof route.GET>[1]
            );
            assertErrorInvariants(res, 400, label);
            assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            const body = (await res.json()) as { ok: boolean; code: string };
            assert.equal(body.ok, false, label);
            assert.equal(body.code, 'INVALID_ATTESTATION_UID', label);
          }
        }
      );
    });
  });

  describe('4. Bounded URL and query validation (400 INVALID_QUERY) before charging inspectRateLimiter', () => {
    it('accepts exact 64 params, 8192-char URL, standard Request, relative URL, percent-encoded %ED%A0%80, and nextUrl.searchParams override priority', async () => {
      const seenChainIds: unknown[] = [];
      await withStubbedOriginEvidenceRoute(
        {
          rateApi: {
            getRateClient: () =>
              makeOriginEvidenceClient((filters) => {
                seenChainIds.push(filters.chain_id);
                return {
                  data: VALID_ATTESTATION_ROW,
                  error: null,
                  status: 200,
                };
              }),
          },
        },
        async (route) => {
          // Exact 64 query params (including chain=testnet)
          const params64 = [
            'chain=testnet',
            ...Array.from({ length: 63 }, (_, i) => `k${i}=1`),
          ].join('&');
          const res64 = await route.GET(
            new NextRequest(`${BASE_URL}?${params64}`, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeValidContext()
          );
          assert.equal(res64.status, 200);
          assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(seenChainIds.at(-1), 3939);

          // Exact 8,192-char URL
          const prefix = `${BASE_URL}?chain=mainnet&p=`;
          const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
          assert.equal(exactUrl.length, 8_192);
          const res8192 = await route.GET(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              url: exactUrl,
            } as unknown as NextRequest,
            makeValidContext()
          );
          assert.equal(res8192.status, 200);
          assert.equal(seenChainIds.at(-1), 7979);

          // Standard Web Request fallback (no nextUrl)
          const stdReq = new Request(`${BASE_URL}?chain=3939`, {
            headers: { 'x-forwarded-for': nextIp() },
          });
          const resStd = await route.GET(stdReq, makeValidContext());
          assert.equal(resStd.status, 200);
          assert.equal(seenChainIds.at(-1), 3939);

          // Relative URL
          const resRelative = await route.GET(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              url: `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=testnet`,
            } as unknown as NextRequest,
            makeValidContext()
          );
          assert.equal(resRelative.status, 200);
          assert.equal(seenChainIds.at(-1), 3939);

          // Percent-encoded invalid UTF-8 (%ED%A0%80) returns clean 400 INVALID_CHAIN_PARAM
          const resPct = await route.GET(
            new NextRequest(`${BASE_URL}?chain=main%ED%A0%80net`, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeValidContext()
          );
          assertErrorInvariants(resPct, 400, '%ED%A0%80 chain param');
          assert.equal(
            ((await resPct.json()) as { code: string }).code,
            'INVALID_CHAIN_PARAM'
          );

          // Validated nextUrl.searchParams override priority
          const overrideRes = await route.GET(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {
                href: `${BASE_URL}?chain=mainnet`,
                searchParams: new URLSearchParams('chain=testnet'),
              },
              url: `${BASE_URL}?chain=mainnet`,
            } as unknown as NextRequest,
            makeValidContext()
          );
          assert.equal(overrideRes.status, 200);
          assert.equal(seenChainIds.at(-1), 3939);

          // Valid nextUrl.href without searchParams or request.url
          const hrefOnlyRes = await route.GET(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: { href: `${BASE_URL}?chain=3939` },
            } as unknown as NextRequest,
            makeValidContext()
          );
          assert.equal(hrefOnlyRes.status, 200);
          assert.equal(seenChainIds.at(-1), 3939);

          // Explicit undefined nextUrl.href stays valid
          const undefHrefRes = await route.GET(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {
                href: undefined,
                searchParams: new URLSearchParams('chain=testnet'),
              },
              url: `${BASE_URL}?chain=mainnet`,
            } as unknown as NextRequest,
            makeValidContext()
          );
          assert.equal(undefHrefRes.status, 200);
          assert.equal(seenChainIds.at(-1), 3939);
        }
      );
    });

    it('rejects >8192-char URLs, >64 params, non-string nextUrl.href, protocol-relative, backslash, non-http(s), control chars, and raw lone surrogates with 400 INVALID_QUERY WITHOUT charging inspectRateLimiter', async () => {
      let queryCalls = 0;
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const sharedIp = nextIp();
      const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });

      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const prefix = `${BASE_URL}?chain=mainnet&p=`;
      const overUrl = prefix + 'a'.repeat(8_193 - prefix.length);
      assert.equal(overUrl.length, 8_193);

      const invalidRequests: Array<[string, NextRequest]> = [
        [
          '65 params on NextRequest',
          new NextRequest(`${BASE_URL}?${params65}`, { headers: mkHeaders() }),
        ],
        [
          '65 params on request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.href with empty searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?${params65}`,
              searchParams: new URLSearchParams(),
            },
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.searchParams with valid url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams(params65),
            },
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          '8193-char NextRequest',
          new NextRequest(overUrl, { headers: mkHeaders() }),
        ],
        [
          '8193-char request.url',
          { headers: mkHeaders(), url: overUrl } as unknown as NextRequest,
        ],
        [
          '8193-char nextUrl.href with valid searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: `//evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (object)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: {},
              searchParams: new URLSearchParams('chain=mainnet'),
            },
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string request.url',
          { headers: mkHeaders(), url: 99999 } as unknown as NextRequest,
        ],
        [
          'null nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: null,
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: `//evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: `  //evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: `/\\evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: `\\evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          } as unknown as NextRequest,
        ],
        [
          'javascript scheme',
          {
            headers: mkHeaders(),
            url: 'javascript:alert(1)',
          } as unknown as NextRequest,
        ],
        [
          'file scheme',
          {
            headers: mkHeaders(),
            url: 'file:///etc/passwd',
          } as unknown as NextRequest,
        ],
        [
          'ftp scheme',
          {
            headers: mkHeaders(),
            url: 'ftp://example.com/origin-evidence',
          } as unknown as NextRequest,
        ],
        [
          'data scheme',
          {
            headers: mkHeaders(),
            url: 'data:text/plain,hello',
          } as unknown as NextRequest,
        ],
        [
          'CRLF control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?chain=mainnet\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?chain=mainnet\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'TAB control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?chain=mainnet\t1`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?chain=mainnet\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?chain=mainnet\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?chain=mainnet\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: BASE_URL,
              searchParams: {
                entries: () => [['chain', 'mainnet\uD800']],
              },
            },
            url: BASE_URL,
          } as unknown as NextRequest,
        ],
        [
          'empty URL',
          { headers: mkHeaders(), url: '' } as unknown as NextRequest,
        ],
        [
          'whitespace-only URL',
          { headers: mkHeaders(), url: '   ' } as unknown as NextRequest,
        ],
        [
          'missing url and nextUrl',
          { headers: mkHeaders() } as unknown as NextRequest,
        ],
      ];

      // > 30 invalid requests proves inspectRateLimiter (30/min) is not charged.
      assert.ok(invalidRequests.length > 30);

      await withStubbedOriginEvidenceRoute(
        {
          rateApi: {
            getRateClient: () =>
              makeOriginEvidenceClient(() => {
                queryCalls += 1;
                return {
                  data: VALID_ATTESTATION_ROW,
                  error: null,
                  status: 200,
                };
              }),
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          for (const [label, req] of invalidRequests) {
            const prevCount = capturedBodies.length;
            const res = await route.GET(req, makeValidContext());
            assertErrorInvariants(res, 400, label);
            assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
            assert.equal(capturedBodies.length, prevCount + 1);
            assert.equal(
              Object.getPrototypeOf(capturedBodies[capturedBodies.length - 1]),
              null,
              `${label}: expected null-prototype 400 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });
          }
          assert.equal(
            queryCalls,
            0,
            'rejected 400 INVALID_QUERY requests must never query Supabase'
          );

          // Same IP must still have full untouched inspect quota (not 429)
          const validAfterInvalid = await route.GET(
            new NextRequest(BASE_URL, { headers: mkHeaders() }),
            makeValidContext()
          );
          assert.equal(validAfterInvalid.status, 200);
          assert.equal(
            computeSha256Hex(
              new Uint8Array(await validAfterInvalid.arrayBuffer())
            ),
            SAMPLE_ATTESTATION.payload.certBundleHash
          );
          assert.equal(queryCalls, 1);
        }
      );
    });
  });

  describe('5. Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype properties on request, nextUrl, context, and DB rows', async () => {
      await withStubbedOriginEvidenceRoute(
        {
          rateApi: {
            getRateClient: () =>
              makeOriginEvidenceClient(() => ({
                data: VALID_ATTESTATION_ROW,
                error: null,
                status: 200,
              })),
          },
        },
        async (route) => {
          const plainParams = { uid: `${SAMPLE_UID}.json` };
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  href: '//evil.example/polluted',
                  searchParams: new URLSearchParams('chain=bad'),
                },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              url: {
                value: '//evil.example/polluted-url',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              href: {
                value: '//evil.example/polluted-href',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              searchParams: {
                value: new URLSearchParams('chain=bad'),
                writable: true,
                enumerable: true,
                configurable: true,
              },
              headers: {
                value: new Headers({ 'x-forwarded-for': '203.0.113.99' }),
                writable: true,
                enumerable: true,
                configurable: true,
              },
              params: {
                value: Promise.resolve({ uid: SAMPLE_UID }),
                writable: true,
                enumerable: true,
                configurable: true,
              },
              uid: {
                value: SAMPLE_UID,
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              // Valid request succeeds despite polluted Object.prototype
              const res = await route.GET(
                {
                  headers: new Headers({ 'x-forwarded-for': nextIp() }),
                  nextUrl: {},
                  url: `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
                } as unknown as NextRequest,
                makeValidContext()
              );
              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('cache-control'),
                'public, max-age=31536000, immutable'
              );
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              assert.equal(
                await res.text(),
                SAMPLE_ATTESTATION.canonicalJcsJson
              );

              // Non-Promise plain params object also resolves cleanly
              const plainParamsRes = await route.GET(
                {
                  headers: new Headers({ 'x-forwarded-for': nextIp() }),
                  url: `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
                } as unknown as NextRequest,
                {
                  params: plainParams,
                } as unknown as Parameters<typeof route.GET>[1]
              );
              assert.equal(plainParamsRes.status, 200);

              // Empty context does NOT inherit polluted Object.prototype.params
              const emptyCtxRes = await route.GET(
                {
                  headers: new Headers({ 'x-forwarded-for': nextIp() }),
                  url: `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
                } as unknown as NextRequest,
                {} as unknown as Parameters<typeof route.GET>[1]
              );
              assertErrorInvariants(
                emptyCtxRes,
                400,
                'empty context under Object.prototype.params pollution'
              );
              assert.equal(
                ((await emptyCtxRes.json()) as { code: string }).code,
                'INVALID_ATTESTATION_UID'
              );
            }
          );
        }
      );
    });
  });
});
