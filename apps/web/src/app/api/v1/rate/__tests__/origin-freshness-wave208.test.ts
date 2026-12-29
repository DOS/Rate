/**
 * Regression suite for DOS/Rate#6246 (Wave 208):
 * Verifies X-Rate-Data-Freshness header emission, 429 CORS exposure,
 * OpenAPI parity, and telemetry metric recording on the final 2 public agent
 * GET routes:
 * - GET /api/v1/rate/origin-lookup
 * - GET /api/v1/rate/origin-evidence/[uid]
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { buildOriginAttestationPayload } from '@/lib/product-origin-attestation';
import * as realOriginProfile from '@/lib/product-origin-profile';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as originEvidenceRoute from '../origin-evidence/[uid]/route';
import type * as OriginLookupRouteModule from '../origin-lookup/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const ORIGIN_LOOKUP_ENDPOINT = '/api/v1/rate/origin-lookup';
const ORIGIN_EVIDENCE_ENDPOINT = '/api/v1/rate/origin-evidence/[uid]';
const VALID_GTIN = '8934563138165';
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a26246';
const EVIDENCE_BASE_URL = `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`;
const LOOKUP_BASE_URL = 'https://rate.vn/api/v1/rate/origin-lookup';
const UA = 'ChatGPT-User/1.0 origin-freshness-wave208';

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111116246',
  gtin14: VALID_GTIN,
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222226246',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-6246/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 208',
      issuedAt: '2026-01-15',
      expiresAt: '2030-01-15',
      officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
      verificationStatus: 'authority_matched',
      provenance: 'regulatory_registry',
    },
  ],
});

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

let ipSeq = 1;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.208.${(ipSeq % 240) + 1}`;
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
  const matching = captured.filter((m) => m.attributes?.endpoint === endpoint);
  assert.equal(
    matching.length,
    2,
    `expected 2 metrics for ${endpoint}, got ${matching.length}`
  );
  assert.equal(matching[0]?.name, PUBLIC_API_CALLS_METRIC);
  assert.equal(matching[0]?.value, 1);
  assert.equal(matching[0]?.attributes?.outcome, outcome);
  assert.equal(matching[0]?.attributes?.client_group, 'chatgpt');
  assert.equal(matching[1]?.name, PUBLIC_API_DURATION_METRIC);
  assert.equal(typeof matching[1]?.value, 'number');
  assert.equal(matching[1]?.attributes?.outcome, outcome);
}

async function withStubbedOriginLookup(
  lookupImpl: (...args: unknown[]) => Promise<unknown>,
  fn: (route: typeof OriginLookupRouteModule) => Promise<void>
): Promise<void> {
  const internals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = internals._load;
  const routePath = require.resolve('../origin-lookup/route');
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];
  internals._load = function patchedLoad(req, parent, isMain) {
    if (req === '@/lib/product-origin-profile') {
      return { ...realOriginProfile, lookupMasterProductByGtin: lookupImpl };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    await withQuietConsole(() =>
      fn(require(routePath) as typeof OriginLookupRouteModule)
    );
  } finally {
    internals._load = origLoad;
    if (prevEntry) {
      require.cache[routePath] = prevEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

function makeMatchedResult(overrides?: {
  matchedIdentifierVerifiedAt?: string | null;
  displayOriginVerifiedAt?: string | null;
  originProfileVerifiedAt?: string | null;
  attestationRevokedAt?: string | null;
  certifications?: unknown[];
}): Record<string, unknown> {
  return {
    matched: true,
    schemaReady: true,
    gtin: VALID_GTIN,
    gtinKind: 'ean13',
    match: {
      masterProductId: '22222222-2222-4222-8222-222222226246',
      slug: 'apple-iphone-16-pro-wave208',
      name: 'Apple iPhone 16 Pro 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      href: '/smartphones/apple-iphone-16-pro-wave208',
      thumbnailUrl: 'https://cdn.rate.vn/products/iphone-16-pro.webp',
      userRating5: 4.8,
      expertRating5: 4.5,
      totalReviews: 12,
      minPriceVnd: 27_990_000,
      merchantCount: 4,
      matchedIdentifier: {
        id: '10000000-0000-4000-8000-000000006246',
        masterProductId: '22222222-2222-4222-8222-222222226246',
        itemId: null,
        identifierType: 'ean13',
        identifierValue: VALID_GTIN,
        normalizedValue: VALID_GTIN,
        marketCode: 'VN/A',
        gs1PrefixCountry: 'VN',
        countryOfOrigin: 'CN',
        authorizedDistributor: 'Apple Vietnam LLC',
        provenance: 'brand_official',
        sourceUrl: 'https://www.apple.com/vn/',
        verifiedAt:
          overrides && 'matchedIdentifierVerifiedAt' in overrides
            ? overrides.matchedIdentifierVerifiedAt
            : '2026-12-20T01:00:00Z',
      },
      certifications: overrides?.certifications ?? [],
      attestation:
        overrides && 'attestationRevokedAt' in overrides
          ? {
              attestationUid: SAMPLE_UID,
              chainId: 3939,
              schemaUid:
                '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2',
              evidenceBundleHash: SAMPLE_ATTESTATION.payload.certBundleHash,
              txHash: SAMPLE_UID,
              verifierTier: 1,
              activeCertCount: 1,
              status: 'regulatory_revoked',
              revokedAt: overrides.attestationRevokedAt,
              revocationReason: 'regulatory_revoked',
              supersededByUid: null,
              expiresAt: null,
            }
          : null,
      originProfile:
        overrides && 'originProfileVerifiedAt' in overrides
          ? {
              masterProductId: '22222222-2222-4222-8222-222222226246',
              countryOfOrigin: 'VN',
              originStatus: 'resolved',
              conflictingCountries: [],
              provenance: 'brand_official',
              sourceUrl: 'https://www.apple.com/vn/',
              sourceListingCount: 1,
              verifiedAt: overrides.originProfileVerifiedAt,
            }
          : null,
      displayOrigin:
        overrides && 'displayOriginVerifiedAt' in overrides
          ? {
              status: 'resolved',
              countryOfOrigin: 'VN',
              provenance: 'brand_official',
              source: 'identifier',
              sourceUrl: 'https://www.apple.com/vn/',
              sourceListingCount: null,
              verifiedAt: overrides.displayOriginVerifiedAt,
              conflictingCountries: [],
            }
          : null,
    },
  };
}

function makeEvidenceClient(
  row: Record<string, unknown> | null,
  onSelect?: (columns: string) => void
): RateSchemaClient {
  return {
    from: () => {
      const builder: Record<string, unknown> = {
        select: (columns: string) => {
          onSelect?.(columns);
          return builder;
        },
        eq: () => builder,
        maybeSingle: () =>
          Promise.resolve({ data: row, error: null, status: 200 }),
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeContext(uid = `${SAMPLE_UID}.json`) {
  return { params: Promise.resolve({ uid }) };
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
  resetRateClientForTests();
});

describe('Wave 208: X-Rate-Data-Freshness on origin-lookup and origin-evidence (DOS/Rate#6246)', () => {
  describe('GET /api/v1/rate/origin-lookup', () => {
    it('emits newest valid ISO-8601 UTC timestamp across matchedIdentifier, displayOrigin, and sparse certifications', async () => {
      const watch = createHoleWatch();
      const sparseCerts = new Array<unknown>(1_000);
      sparseCerts[50] = {
        id: 'cert-1',
        updatedAt: '2026-12-27T17:30:00+07:00', // 2026-12-27T10:30:00.000Z
      };
      sparseCerts[900] = {
        id: 'cert-2',
        updatedAt: 'not-a-timestamp',
      };

      const captured = installCaptureSink();
      await withStubbedOriginLookup(
        async () =>
          makeMatchedResult({
            matchedIdentifierVerifiedAt: '2026-12-20T01:00:00Z',
            displayOriginVerifiedAt: '2026-12-25T12:00:00Z',
            certifications: watch.track(sparseCerts),
          }),
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T10:30:00.000Z'
          );
          assert.ok(
            res.headers
              .get('access-control-expose-headers')
              ?.includes(DATA_FRESHNESS_HEADER)
          );
        }
      );
      watch.assertNoHoleScan();
      assertMetricPair(captured, ORIGIN_LOOKUP_ENDPOINT, 'success');
    });

    it('prefers displayOrigin.verifiedAt when newer than matchedIdentifier.verifiedAt', async () => {
      await withStubbedOriginLookup(
        async () =>
          makeMatchedResult({
            matchedIdentifierVerifiedAt: '2026-12-20T01:00:00Z',
            displayOriginVerifiedAt: '2026-12-28T05:15:30Z',
          }),
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-28T05:15:30.000Z'
          );
        }
      );
    });

    it('prefers originProfile.verifiedAt when newer than displayOrigin.verifiedAt and matchedIdentifier.verifiedAt', async () => {
      await withStubbedOriginLookup(
        async () =>
          makeMatchedResult({
            matchedIdentifierVerifiedAt: '2026-12-20T01:00:00Z',
            displayOriginVerifiedAt: '2026-12-25T12:00:00Z',
            originProfileVerifiedAt: '2026-12-28T06:45:00Z',
          }),
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-28T06:45:00.000Z'
          );
        }
      );
    });

    it('includes attestation.revokedAt when newer and ignores dead cert.verifiedAt (DOS/Rate#6272)', async () => {
      await withStubbedOriginLookup(
        async () =>
          makeMatchedResult({
            matchedIdentifierVerifiedAt: '2026-12-20T01:00:00Z',
            displayOriginVerifiedAt: '2026-12-25T12:00:00Z',
            attestationRevokedAt: '2026-12-28T16:00:00+07:00', // 2026-12-28T09:00:00.000Z
            certifications: [
              {
                id: 'cert-dead-field',
                verifiedAt: '2026-12-28T23:59:59Z',
                updatedAt: '2026-12-21T00:00:00Z',
              },
            ],
          }),
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-28T09:00:00.000Z'
          );
        }
      );
    });

    it('selects product_certifications.updated_at end-to-end via lookupMasterProductByGtin (DOS/Rate#6272)', async () => {
      realOriginProfile.resetOriginSchemaCacheForTests();
      let certSelectCols = '';
      const masterId = '22222222-2222-4222-8222-222222226272';
      setRateClientForTests({
        from: (table: string) => {
          const state = { cols: '' };
          const makeResult = () => {
            if (table === 'product_identifiers') {
              return {
                data: [
                  {
                    id: '10000000-0000-4000-8000-000000006272',
                    master_product_id: masterId,
                    item_id: null,
                    identifier_type: 'ean13',
                    identifier_value: VALID_GTIN,
                    normalized_value: VALID_GTIN,
                    market_code: 'VN/A',
                    gs1_prefix_country: 'VN',
                    country_of_origin: 'VN',
                    authorized_distributor: null,
                    provenance: 'brand_official',
                    source_url: 'https://example.com',
                    verified_at: '2026-12-20T01:00:00Z',
                    created_at: '2026-12-20T01:00:00Z',
                  },
                ],
                error: null,
                status: 200,
              };
            }
            if (table === 'master_products') {
              return {
                data: [
                  {
                    id: masterId,
                    slug: 'wave208-cert-updated-at',
                    name: 'Wave 208 Product',
                    brand: 'Rate',
                    model: 'W208',
                    category_id: null,
                    status: 'active',
                    thumbnail: null,
                    images: null,
                    rating_score: null,
                    user_rating_weighted: null,
                    average_rating: null,
                    expert_rating: null,
                    total_reviews: 0,
                    authentic_review_count: 0,
                    min_price: null,
                    merchant_count: 0,
                    metadata: null,
                    specifications: null,
                  },
                ],
                error: null,
                status: 200,
              };
            }
            if (table === 'product_certifications') {
              certSelectCols = state.cols;
              return {
                data: [
                  {
                    id: '30000000-0000-4000-8000-000000006272',
                    master_product_id: masterId,
                    item_id: null,
                    cert_type: 'vn_cr_ict',
                    cert_number: 'CR-6272',
                    issuing_authority: 'VNTA',
                    holder_name: 'Rate VN',
                    holder_business_id: null,
                    issued_at: '2026-01-01',
                    expires_at: '2030-01-01',
                    vietnamese_sub_label_required: true,
                    official_lookup_url: 'https://vnta.gov.vn',
                    verification_status: 'authority_matched',
                    provenance: 'regulatory_registry',
                    notes: null,
                    updated_at: '2026-12-28T11:22:33Z',
                  },
                ],
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          };
          const builder: Record<string, unknown> = {
            select: (cols: string) => {
              state.cols = cols;
              return builder;
            },
            eq: () => builder,
            in: () => builder,
            or: () => builder,
            order: () => builder,
            limit: () => Promise.resolve(makeResult()),
            maybeSingle: () => Promise.resolve(makeResult()),
          };
          return builder;
        },
      } as unknown as RateSchemaClient);

      const routePath = require.resolve('../origin-lookup/route');
      delete require.cache[routePath];
      const route = require(routePath) as typeof OriginLookupRouteModule;
      const res = await route.GET(
        new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(res.status, 200);
      assert.ok(certSelectCols.includes('updated_at'));
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        '2026-12-28T11:22:33.000Z'
      );
      const body = (await res.json()) as {
        data: { match: { certifications: Array<{ updatedAt?: string }> } };
      };
      assert.equal(
        body.data.match.certifications[0]?.updatedAt,
        '2026-12-28T11:22:33Z'
      );
    });

    it('emits unknown when unmatched, schemaReady is false, or matched row has no valid timestamps', async () => {
      const cases = [
        {
          matched: false,
          schemaReady: true,
          gtin: VALID_GTIN,
          gtinKind: 'ean13',
          match: null,
        },
        {
          matched: false,
          schemaReady: false,
          gtin: VALID_GTIN,
          gtinKind: 'ean13',
          match: null,
        },
        makeMatchedResult({
          matchedIdentifierVerifiedAt: null,
          displayOriginVerifiedAt: 'invalid-date',
        }),
      ];

      for (const payload of cases) {
        await withStubbedOriginLookup(
          async () => payload,
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
                headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
              })
            );
            assert.equal(res.status, 200);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
          }
        );
      }
    });

    it('emits unknown on 400, 429 (with CORS expose header and RateLimit-Policy), 500, and 503', async () => {
      await withStubbedOriginLookup(
        async () =>
          makeMatchedResult({
            matchedIdentifierVerifiedAt: '2026-12-28T00:00:00Z',
          }),
        async (route) => {
          // 400 INVALID_GTIN
          const res400 = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=BAD`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );

          // 429 on ?fresh=1 limiter (10/min)
          const captured429 = installCaptureSink();
          const freshIp = nextIp();
          let res429Fresh: Response | null = null;
          for (let i = 0; i < 11; i += 1) {
            const r = await route.GET(
              new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
                headers: { 'user-agent': UA, 'x-forwarded-for': freshIp },
              })
            );
            if (r.status === 429) {
              res429Fresh = r;
              break;
            }
          }
          assert.ok(res429Fresh, 'expected 429 on ?fresh=1 limiter');
          assert.equal(
            res429Fresh.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res429Fresh.headers.get('ratelimit-policy'), '10;w=60');
          const exposeFresh =
            res429Fresh.headers.get('access-control-expose-headers') ?? '';
          assert.ok(exposeFresh.includes('Retry-After'));
          assert.ok(exposeFresh.includes('RateLimit-Policy'));
          assert.ok(exposeFresh.includes(DATA_FRESHNESS_HEADER));
          assert.equal(
            captured429.filter(
              (m) =>
                m.name === PUBLIC_API_CALLS_METRIC &&
                m.attributes?.outcome === 'rate_limited'
            ).length,
            1
          );
        }
      );

      // 503 SERVICE_UNAVAILABLE
      await withStubbedOriginLookup(
        async () => {
          throw new RateDataUnavailableError('origin lookup', {
            message: 'db down',
          });
        },
        async (route) => {
          const res503 = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res503.status, 503);
          assert.equal(
            res503.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );

      // 500 internal error
      await withStubbedOriginLookup(
        async () => {
          throw new Error('boom');
        },
        async (route) => {
          const res500 = await route.GET(
            new NextRequest(`${LOOKUP_BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res500.status, 500);
          assert.equal(
            res500.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );
    });
  });

  describe('GET /api/v1/rate/origin-evidence/[uid]', () => {
    it('selects only created_at (not updated_at) and pins X-Rate-Data-Freshness to created_at on 200', async () => {
      let selectedColumns = '';
      setRateClientForTests(
        makeEvidenceClient(
          {
            attestation_uid: SAMPLE_UID,
            evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
            canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
            created_at: '2026-12-20T08:00:00+07:00', // 2026-12-20T01:00:00.000Z
            updated_at: '2026-12-28T14:00:00+07:00', // must be ignored
          },
          (cols) => {
            selectedColumns = cols;
          }
        )
      );

      const captured = installCaptureSink();
      const res = await originEvidenceRoute.GET(
        new NextRequest(EVIDENCE_BASE_URL, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext()
      );
      assert.equal(res.status, 200);
      assert.ok(selectedColumns.includes('created_at'));
      assert.ok(!selectedColumns.includes('updated_at'));
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        '2026-12-20T01:00:00.000Z'
      );
      assert.ok(
        res.headers
          .get('access-control-expose-headers')
          ?.includes(DATA_FRESHNESS_HEADER)
      );
      assert.equal(await res.text(), SAMPLE_ATTESTATION.canonicalJcsJson);
      assertMetricPair(captured, ORIGIN_EVIDENCE_ENDPOINT, 'success');
    });

    it('falls back to unknown when created_at is absent, invalid, or throws even if updated_at is present', async () => {
      // Throwing created_at getter should not break verified raw bytes or fall back to updated_at
      const throwingCreatedRow: Record<string, unknown> = {
        attestation_uid: SAMPLE_UID,
        evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
        canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
        updated_at: '2026-12-28T07:00:00Z',
      };
      Object.defineProperty(throwingCreatedRow, 'created_at', {
        enumerable: true,
        get() {
          throw new Error('bad created_at getter');
        },
      });
      setRateClientForTests(makeEvidenceClient(throwingCreatedRow));

      const resThrowing = await originEvidenceRoute.GET(
        new NextRequest(EVIDENCE_BASE_URL, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext()
      );
      assert.equal(resThrowing.status, 200);
      assert.equal(
        resThrowing.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(
        await resThrowing.text(),
        SAMPLE_ATTESTATION.canonicalJcsJson
      );

      // Missing created_at with newer updated_at -> unknown
      setRateClientForTests(
        makeEvidenceClient({
          attestation_uid: SAMPLE_UID,
          evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
          canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
          updated_at: '2026-12-28T07:00:00Z',
        })
      );
      const resMissing = await originEvidenceRoute.GET(
        new NextRequest(EVIDENCE_BASE_URL, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext()
      );
      assert.equal(resMissing.status, 200);
      assert.equal(
        resMissing.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );

      // Invalid created_at with newer updated_at -> unknown
      setRateClientForTests(
        makeEvidenceClient({
          attestation_uid: SAMPLE_UID,
          evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
          canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
          created_at: 'not-a-timestamp',
          updated_at: '2026-12-28T07:00:00Z',
        })
      );
      const resInvalid = await originEvidenceRoute.GET(
        new NextRequest(EVIDENCE_BASE_URL, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext()
      );
      assert.equal(resInvalid.status, 200);
      assert.equal(
        resInvalid.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
    });

    it('emits unknown on 400, 404, 429 (with CORS expose header and RateLimit-Policy), 500, and 503', async () => {
      setRateClientForTests(makeEvidenceClient(null));

      // 400 invalid UID
      const res400 = await originEvidenceRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/origin-evidence/bad', {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext('bad')
      );
      assert.equal(res400.status, 400);
      assert.equal(
        res400.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );

      // 404 not found
      const res404 = await originEvidenceRoute.GET(
        new NextRequest(EVIDENCE_BASE_URL, {
          headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
        }),
        makeContext()
      );
      assert.equal(res404.status, 404);
      assert.equal(
        res404.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );

      // 429 inspect limiter
      const rlIp = nextIp();
      const captured429 = installCaptureSink();
      let res429: Response | null = null;
      for (let i = 0; i < 31; i += 1) {
        const r = await originEvidenceRoute.GET(
          new NextRequest(EVIDENCE_BASE_URL, {
            headers: { 'user-agent': UA, 'x-forwarded-for': rlIp },
          }),
          makeContext()
        );
        if (r.status === 429) {
          res429 = r;
          break;
        }
      }
      assert.ok(res429, 'expected 429 on origin-evidence inspect limiter');
      assert.equal(
        res429.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res429.headers.get('ratelimit-policy'), '30;w=60');
      const expose429 = (
        res429.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((token) => token.trim());
      assert.ok(expose429.includes('Retry-After'));
      assert.ok(expose429.includes('RateLimit-Policy'));
      assert.ok(expose429.includes(DATA_FRESHNESS_HEADER));
      assert.equal(
        captured429.filter(
          (m) =>
            m.name === PUBLIC_API_CALLS_METRIC &&
            m.attributes?.outcome === 'rate_limited'
        ).length,
        1
      );

      // 500 integrity mismatch
      await withQuietConsole(async () => {
        setRateClientForTests(
          makeEvidenceClient({
            attestation_uid: SAMPLE_UID,
            evidence_bundle_hash: '0x' + '0'.repeat(64),
            canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
            created_at: '2026-12-28T07:00:00Z',
            updated_at: '2026-12-28T08:00:00Z',
          })
        );
        const res500 = await originEvidenceRoute.GET(
          new NextRequest(EVIDENCE_BASE_URL, {
            headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
          }),
          makeContext()
        );
        assert.equal(res500.status, 500);
        assert.equal(
          res500.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );

        // 503 unavailable
        setRateClientForTests({
          from: () => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.reject(
                      new RateDataUnavailableError('origin evidence', {
                        message: 'supabase down',
                      })
                    ),
                }),
              }),
            }),
          }),
        } as unknown as RateSchemaClient);
        const res503 = await originEvidenceRoute.GET(
          new NextRequest(EVIDENCE_BASE_URL, {
            headers: { 'user-agent': UA, 'x-forwarded-for': nextIp() },
          }),
          makeContext()
        );
        assert.equal(res503.status, 503);
        assert.equal(
          res503.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
      });
    });
  });
});
