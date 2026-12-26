import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import {
  parseBusinessDirectoryEnvelope,
  requestBusinessDirectory,
  runBusinessDirectoryFetch,
  type BusinessDirectoryFetchControllerState,
} from '../BusinessDirectoryView';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'BusinessDirectoryView.tsx');
const routeSourcePath = join(
  here,
  '..',
  '..',
  '..',
  'app',
  'api',
  'v1',
  'rate',
  'businesses',
  'route.ts'
);
const openapiSourcePath = join(
  here,
  '..',
  '..',
  '..',
  'server',
  'rate',
  'openapi.ts'
);

const SAMPLE_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111115243',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: ['cellphones.vn'],
  logo_url: null,
  description: 'Authorized electronics retailer and warranty network.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  approved_listing_count: 14,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const SECOND_BUSINESS: PublicBusinessProfile = {
  ...SAMPLE_BUSINESS,
  id: '22222222-2222-4222-8222-222222225243',
  slug: 'vinfastauto-com',
  name: 'VinFast Auto',
  primary_type: 'manufacturer',
  business_roles: ['manufacturer', 'brand'],
  primary_domain: 'vinfastauto.com',
  website_url: 'https://vinfastauto.com',
};

function createJsonResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type'
          ? 'application/json; charset=utf-8'
          : null,
    },
    body: {
      cancel: () => Promise.resolve(),
    },
    json: async () => payload,
  } as unknown as Response;
}

describe('parseBusinessDirectoryEnvelope degraded validation (DOS/Rate#5243)', () => {
  it('parses own boolean degraded values and omits degraded when absent', () => {
    const healthy = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
        total: 1,
      },
    });
    assert.deepEqual(healthy, {
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });
    assert.equal(Object.hasOwn(healthy, 'degraded'), false);

    const explicitHealthy = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [],
        total: 0,
        degraded: false,
      },
    });
    assert.deepEqual(explicitHealthy, {
      businesses: [],
      total: 0,
      degraded: false,
    });

    const degradedEmpty = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [],
        total: 0,
        degraded: true,
      },
    });
    assert.deepEqual(degradedEmpty, {
      businesses: [],
      total: 0,
      degraded: true,
    });

    const degradedPartial = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
        total: 1,
        degraded: true,
      },
    });
    assert.deepEqual(degradedPartial, {
      businesses: [SAMPLE_BUSINESS],
      total: 1,
      degraded: true,
    });
  });

  it('fails closed on non-boolean own degraded values or throwing degraded getters', () => {
    const invalidDegradedValues: ReadonlyArray<[string, unknown]> = [
      ['string "true"', 'true'],
      ['string "false"', 'false'],
      ['number 1', 1],
      ['number 0', 0],
      ['null', null],
      ['explicit own undefined', undefined],
      ['object', {}],
      ['array', []],
    ];

    for (const [label, degraded] of invalidDegradedValues) {
      assert.equal(
        parseBusinessDirectoryEnvelope({
          ok: true,
          data: {
            businesses: [SAMPLE_BUSINESS],
            total: 1,
            degraded,
          },
        }),
        null,
        `non-boolean degraded (${label}) must fail closed`
      );
    }

    const throwingDegradedData: Record<string, unknown> = {
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    };
    Object.defineProperty(throwingDegradedData, 'degraded', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('degraded getter boom');
      },
    });

    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: throwingDegradedData,
      }),
      null,
      'throwing degraded getter must fail closed'
    );
  });

  it('ignores inherited Object.prototype.degraded across envelope parsing and request handling', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    const hadDegraded = Object.hasOwn(proto, 'degraded');
    const prevDescriptor = Object.getOwnPropertyDescriptor(proto, 'degraded');

    try {
      // 1. Inherited Object.prototype.degraded = true must never turn healthy empty response into outage
      Object.defineProperty(proto, 'degraded', {
        configurable: true,
        writable: true,
        value: true,
      });

      const parsedHealthyEmpty = parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: [], total: 0 },
      });
      assert.ok(parsedHealthyEmpty !== null);
      assert.equal(Object.hasOwn(parsedHealthyEmpty, 'degraded'), false);

      const requestResult = await requestBusinessDirectory(
        'no-match',
        'all',
        36,
        undefined,
        async () =>
          createJsonResponse({
            ok: true,
            data: { businesses: [], total: 0 },
          })
      );
      assert.deepEqual(requestResult, {
        ok: true,
        businesses: [],
        total: 0,
      });

      // 2. Inherited non-boolean Object.prototype.degraded must not reject valid responses
      Object.defineProperty(proto, 'degraded', {
        configurable: true,
        writable: true,
        value: 'polluted',
      });
      const parsedWithStringProto = parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: [SAMPLE_BUSINESS], total: 1 },
      });
      assert.ok(parsedWithStringProto !== null);
      assert.equal(Object.hasOwn(parsedWithStringProto, 'degraded'), false);

      // 3. Inherited throwing getter on Object.prototype.degraded must never be invoked
      Object.defineProperty(proto, 'degraded', {
        configurable: true,
        get() {
          throw new Error('inherited prototype degraded getter boom');
        },
      });
      const requestWithThrowingProto = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createJsonResponse({
            ok: true,
            data: { businesses: [], total: 0 },
          })
      );
      assert.deepEqual(requestWithThrowingProto, {
        ok: true,
        businesses: [],
        total: 0,
      });
    } finally {
      if (hadDegraded && prevDescriptor) {
        Object.defineProperty(proto, 'degraded', prevDescriptor);
      } else {
        delete proto.degraded;
      }
    }
  });
});

describe('requestBusinessDirectory & runBusinessDirectoryFetch degraded outage handling (DOS/Rate#5243)', () => {
  it('fails closed on degraded empty payload while keeping partial non-empty degraded and healthy empty responses working', async () => {
    const degradedEmptyResult = await requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      undefined,
      async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [],
            total: 0,
            limit: 36,
            offset: 0,
            degraded: true,
          },
        })
    );
    assert.deepEqual(degradedEmptyResult, { ok: false });

    const degradedEmptyPositiveTotalResult = await requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      undefined,
      async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [],
            total: 5,
            limit: 36,
            offset: 0,
            degraded: true,
          },
        })
    );
    assert.deepEqual(degradedEmptyPositiveTotalResult, { ok: false });

    const partialDegradedResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [SAMPLE_BUSINESS],
            total: 1,
            limit: 36,
            offset: 0,
            degraded: true,
          },
        })
    );
    assert.deepEqual(partialDegradedResult, {
      ok: true,
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });

    const healthyEmptyResult = await requestBusinessDirectory(
      'does-not-exist',
      'all',
      36,
      undefined,
      async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [],
            total: 0,
            limit: 36,
            offset: 0,
          },
        })
    );
    assert.deepEqual(healthyEmptyResult, {
      ok: true,
      businesses: [],
      total: 0,
    });

    const invalidDegradedResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [SAMPLE_BUSINESS],
            total: 1,
            degraded: 'yes',
          },
        })
    );
    assert.deepEqual(invalidDegradedResult, { ok: false });
  });

  it('preserves previously loaded businesses and total and sets errorLabel on degraded empty outage', async () => {
    let currentBusinesses: readonly PublicBusinessProfile[] = [SAMPLE_BUSINESS];
    let currentTotal = 1;
    let setBusinessesCalls = 0;
    let setTotalCalls = 0;
    const loadingHistory: boolean[] = [];
    const errorHistory: Array<string | null> = [];
    const state: BusinessDirectoryFetchControllerState = {
      requestSeq: 0,
      abortController: null,
      pendingLiveSync: true,
    };

    await runBusinessDirectoryFetch({
      query: 'vinfast',
      group: 'manufacturer_brand',
      errorLabel: 'Could not load businesses right now. Please try again.',
      state,
      setLoading: (v) => loadingHistory.push(v),
      setErrorMessage: (v) => errorHistory.push(v),
      setBusinesses: (v) => {
        setBusinessesCalls += 1;
        currentBusinesses = v;
      },
      setTotal: (v) => {
        setTotalCalls += 1;
        currentTotal = v;
      },
      fetchImpl: async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [],
            total: 0,
            limit: 36,
            offset: 0,
            degraded: true,
          },
        }),
    });

    assert.equal(setBusinessesCalls, 0);
    assert.equal(setTotalCalls, 0);
    assert.deepEqual(currentBusinesses, [SAMPLE_BUSINESS]);
    assert.equal(currentTotal, 1);
    assert.deepEqual(loadingHistory, [true, false]);
    assert.deepEqual(errorHistory, [
      null,
      'Could not load businesses right now. Please try again.',
    ]);
    assert.equal(state.pendingLiveSync, false);
    assert.equal(state.abortController, null);

    // Subsequent partial degraded response with businesses updates list cleanly and clears error banner.
    await runBusinessDirectoryFetch({
      query: 'vinfast',
      group: 'manufacturer_brand',
      errorLabel: 'Could not load businesses right now. Please try again.',
      state,
      setLoading: (v) => loadingHistory.push(v),
      setErrorMessage: (v) => errorHistory.push(v),
      setBusinesses: (v) => {
        setBusinessesCalls += 1;
        currentBusinesses = v;
      },
      setTotal: (v) => {
        setTotalCalls += 1;
        currentTotal = v;
      },
      fetchImpl: async () =>
        createJsonResponse({
          ok: true,
          data: {
            businesses: [SECOND_BUSINESS],
            total: 1,
            limit: 36,
            offset: 0,
            degraded: true,
          },
        }),
    });

    assert.equal(setBusinessesCalls, 1);
    assert.equal(setTotalCalls, 1);
    assert.deepEqual(currentBusinesses, [SECOND_BUSINESS]);
    assert.equal(currentTotal, 1);
    assert.deepEqual(loadingHistory, [true, false, true, false]);
    assert.deepEqual(errorHistory, [
      null,
      'Could not load businesses right now. Please try again.',
      null,
    ]);
  });

  it('documents optional boolean degraded in OpenAPI and keeps all touched files free of em/en-dashes', () => {
    const spec = buildRateOpenApiSpec() as {
      paths: Record<
        string,
        {
          get?: {
            responses?: Record<
              string,
              {
                content?: {
                  'application/json'?: {
                    schema?: {
                      properties?: {
                        data?: {
                          required?: string[];
                          properties?: Record<
                            string,
                            { type?: string; description?: string }
                          >;
                        };
                      };
                    };
                  };
                };
              }
            >;
          };
        }
      >;
    };

    const dataSchema =
      spec.paths['/api/v1/rate/businesses']?.get?.responses?.['200']?.content?.[
        'application/json'
      ]?.schema?.properties?.data;

    assert.ok(
      dataSchema,
      'GET /api/v1/rate/businesses 200 data schema missing'
    );
    assert.equal(dataSchema.properties?.degraded?.type, 'boolean');
    assert.equal(dataSchema.required?.includes('degraded'), false);

    for (const filePath of [
      componentSourcePath,
      routeSourcePath,
      openapiSourcePath,
    ]) {
      const src = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${filePath} must not contain Unicode em/en-dashes`
      );
    }
  });
});
