import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type {
  BankDirectoryClient,
  BankDirectoryQuery,
} from '@/lib/bank-directory';
import type {
  ChainBranchesClient,
  ChainBranchesQuery,
} from '@/lib/chain-branches';
import type { RateSchemaClient } from '@/lib/rate-api';
import type {
  ServiceProviderDirectoryClient,
  ServiceProviderDirectoryQuery,
} from '@/lib/service-provider-directory';
import { withQuietConsole } from './quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type BankDirectoryModule = typeof import('@/lib/bank-directory');
type ChainBranchesModule = typeof import('@/lib/chain-branches');
type ItemRelationsModule = typeof import('@/lib/item-relations');
type RateApiModule = typeof import('@/lib/rate-api');
type ServiceProviderDirectoryModule =
  typeof import('@/lib/service-provider-directory');

let bankDir!: BankDirectoryModule;
let chainDir!: ChainBranchesModule;
let itemRel!: ItemRelationsModule;
let rateApi!: RateApiModule;
let providerDir!: ServiceProviderDirectoryModule;

before(async () => {
  bankDir = await import('@/lib/bank-directory');
  chainDir = await import('@/lib/chain-branches');
  itemRel = await import('@/lib/item-relations');
  rateApi = await import('@/lib/rate-api');
  providerDir = await import('@/lib/service-provider-directory');
});

const UUID_BANK_CAT = '11111111-1111-4111-8111-111111115029';
const UUID_CARD_CAT = '22222222-2222-4222-8222-222222225029';
const UUID_BANK_ITEM = '33333333-3333-4333-8333-333333335029';
const UUID_CARD_ITEM = '44444444-4444-4444-8444-444444445029';
const UUID_CHAIN_CAT = '55555555-5555-4555-8555-555555555029';
const UUID_CHAIN_ITEM = '66666666-6666-4666-8666-666666665029';
const UUID_BRANCH_ITEM = '77777777-7777-4777-8777-777777775029';
const UUID_HOSTING_CAT = '88888888-8888-4888-8888-888888885029';
const UUID_VPS_CAT = '99999999-9999-4999-8999-999999995029';
const UUID_HOSTING_ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5029';
const UUID_VPS_ITEM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5029';
const UUID_REL_SOURCE = 'cccccccc-cccc-4ccc-8ccc-cccccccc5029';
const UUID_REL_TARGET = 'dddddddd-dddd-4ddd-8ddd-dddddddd5029';

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

function makeThrowingProtoProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`throwing proxy get(${String(prop)})`);
      },
      getPrototypeOf() {
        throw new Error('throwing proxy getPrototypeOf');
      },
    }
  );
}

function makeThrowingHasOwnProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return undefined;
      },
      getOwnPropertyDescriptor() {
        throw new Error('throwing proxy getOwnPropertyDescriptor');
      },
    }
  );
}

function makeThrowingGetterEnvelope(
  throwingKey: 'data' | 'error' | 'status'
): Record<string, unknown> {
  const envelope: Record<string, unknown> = {
    data: [],
    error: null,
    status: 200,
  };
  Object.defineProperty(envelope, throwingKey, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing ${throwingKey} getter`);
    },
  });
  return envelope;
}

interface EnvelopeCase {
  readonly label: string;
  readonly envelope: unknown;
}

function buildPoisonEnvelopeCases(): readonly EnvelopeCase[] {
  return [
    // Non-record envelopes
    { label: 'null envelope', envelope: null },
    { label: 'undefined envelope', envelope: undefined },
    { label: 'string HTML 503', envelope: '<html>503</html>' },
    { label: 'number envelope', envelope: 503 },
    { label: 'array envelope', envelope: [] },
    {
      label: 'prototype-delegated envelope',
      envelope: Object.create({ data: [], error: null, status: 200 }),
    },
    {
      label: 'throwing getPrototypeOf proxy',
      envelope: makeThrowingProtoProxy(),
    },
    {
      label: 'throwing getOwnPropertyDescriptor proxy',
      envelope: makeThrowingHasOwnProxy(),
    },

    // Empty envelopes missing both own data and own error
    { label: 'empty plain object {}', envelope: {} },
    { label: 'empty null-proto object', envelope: Object.create(null) },
    { label: 'status-only envelope', envelope: { status: 200 } },
    {
      label: 'error:null without own data',
      envelope: { error: null, status: 200 },
    },

    // Throwing getters
    {
      label: 'throwing data getter',
      envelope: makeThrowingGetterEnvelope('data'),
    },
    {
      label: 'throwing error getter',
      envelope: makeThrowingGetterEnvelope('error'),
    },
    {
      label: 'throwing status getter',
      envelope: makeThrowingGetterEnvelope('status'),
    },

    // Invalid status values
    {
      label: 'status 0 (error-less)',
      envelope: { data: [], error: null, status: 0 },
    },
    {
      label: 'status 0 with 42P01 error',
      envelope: {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
        status: 0,
      },
    },
    {
      label: 'status 0 with transport error',
      envelope: {
        data: null,
        error: { message: 'TypeError: fetch failed' },
        status: 0,
      },
    },
    { label: 'status 99', envelope: { data: [], error: null, status: 99 } },
    { label: 'status 600', envelope: { data: [], error: null, status: 600 } },
    {
      label: 'status NaN',
      envelope: { data: [], error: null, status: Number.NaN },
    },
    {
      label: 'status Infinity',
      envelope: { data: [], error: null, status: Number.POSITIVE_INFINITY },
    },
    {
      label: 'status 200.5',
      envelope: { data: [], error: null, status: 200.5 },
    },
    {
      label: 'status "bad"',
      envelope: { data: [], error: null, status: 'bad' },
    },
    { label: 'status ""', envelope: { data: [], error: null, status: '' } },
    {
      label: 'status "099"',
      envelope: { data: [], error: null, status: '099' },
    },
    {
      label: 'status "600"',
      envelope: { data: [], error: null, status: '600' },
    },
    {
      label: 'status "200.5"',
      envelope: { data: [], error: null, status: '200.5' },
    },
    { label: 'status {}', envelope: { data: [], error: null, status: {} } },
    { label: 'status null', envelope: { data: [], error: null, status: null } },
    { label: 'status true', envelope: { data: [], error: null, status: true } },

    // Numeric and string 5xx (error-less AND with missing-schema codes)
    {
      label: 'error-less 500',
      envelope: { data: [], error: null, status: 500 },
    },
    {
      label: 'error-less 502',
      envelope: { data: null, error: null, status: 502 },
    },
    {
      label: 'error-less 503',
      envelope: { data: [], error: null, status: 503 },
    },
    {
      label: 'error-less string "503"',
      envelope: { data: [], error: null, status: '503' },
    },
    {
      label: 'error-less padded string " 504 "',
      envelope: { data: null, error: null, status: ' 504 ' },
    },
    {
      label: '503 with 42P01 missing-schema code',
      envelope: {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
        status: 503,
      },
    },
    {
      label: 'string "503" with PGRST205 missing-schema code',
      envelope: {
        data: null,
        error: { code: 'PGRST205', message: 'could not find the table' },
        status: '503',
      },
    },
    {
      label: 'string "502" with PGRST202 missing-schema code',
      envelope: {
        data: null,
        error: { code: 'PGRST202', message: 'could not find the function' },
        status: '502',
      },
    },
    {
      label: 'string "500" with 42501 permission denied code',
      envelope: {
        data: null,
        error: { code: '42501', message: 'permission denied' },
        status: '500',
      },
    },
    {
      label:
        'error.status string "503" with 42P01 code and omitted envelope status',
      envelope: {
        data: null,
        error: {
          code: '42P01',
          status: '503',
          message: 'relation does not exist',
        },
      },
    },

    // Error-less 4xx (numeric and string, specifically including 404 and 429)
    {
      label: 'error-less 400',
      envelope: { data: [], error: null, status: 400 },
    },
    {
      label: 'error-less 401',
      envelope: { data: [], error: null, status: 401 },
    },
    {
      label: 'error-less 403',
      envelope: { data: [], error: null, status: 403 },
    },
    {
      label: 'error-less 404',
      envelope: { data: [], error: null, status: 404 },
    },
    {
      label: 'error-less 429',
      envelope: { data: [], error: null, status: 429 },
    },
    {
      label: 'error-less string "400"',
      envelope: { data: null, error: null, status: '400' },
    },
    {
      label: 'error-less string "401"',
      envelope: { data: null, error: null, status: '401' },
    },
    {
      label: 'error-less string "403"',
      envelope: { data: null, error: null, status: '403' },
    },
    {
      label: 'error-less string "404"',
      envelope: { data: null, error: null, status: '404' },
    },
    {
      label: 'error-less string "429"',
      envelope: { data: null, error: null, status: '429' },
    },

    // postgrest-js empty-body HTTP 404 -> { data: null, error: null, status: 204 }
    {
      label: 'postgrest-js empty-body 404 mapped to 204',
      envelope: { data: null, error: null, status: 204 },
    },
    {
      label: 'string "204" empty response',
      envelope: { data: null, error: null, status: '204' },
    },

    // postgrest-js non-JSON gateway 404 -> { data: null, error: { message: html }, status: 404 }
    {
      label:
        'non-JSON gateway 404 error without code or missing-schema message',
      envelope: {
        data: null,
        error: { message: '<html>404 Not Found</html>' },
        status: 404,
      },
    },

    // Falsy non-nullish error values
    {
      label: 'empty string error',
      envelope: { data: [], error: '', status: 200 },
    },
    {
      label: 'boolean false error',
      envelope: { data: [], error: false, status: 200 },
    },
    { label: 'numeric 0 error', envelope: { data: [], error: 0, status: 200 } },
  ];
}

function makeUniformQuery(
  response: unknown
): ChainBranchesQuery & BankDirectoryQuery & ServiceProviderDirectoryQuery {
  const query: ChainBranchesQuery &
    BankDirectoryQuery &
    ServiceProviderDirectoryQuery = {
    select: () => query,
    eq: () => query,
    in: () => query,
    order: () => query,
    range: () => query,
    maybeSingle: () =>
      Promise.resolve(
        response as {
          data: unknown;
          error: { message: string; code?: string; status?: number } | null;
          status?: number | null;
        }
      ),
    then: ((
      resolve?: (value: {
        data: unknown[] | null;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      }) => unknown,
      reject?: (reason: unknown) => unknown
    ) =>
      Promise.resolve(
        response as {
          data: unknown[] | null;
          error: { message: string; code?: string; status?: number } | null;
          status?: number | null;
        }
      ).then(resolve, reject)) as ChainBranchesQuery['then'],
  };
  return query;
}

function makeUniformClient(
  response: unknown
): BankDirectoryClient & ChainBranchesClient & ServiceProviderDirectoryClient {
  return {
    rpc: async () =>
      response as {
        data: unknown;
        error: { message: string; code?: string; status?: number } | null;
        status?: number | null;
      },
    from: () => makeUniformQuery(response),
  };
}

describe('lib directory readers Data Cache envelope hardening (DOS/Rate#5029)', () => {
  const poisonCases = buildPoisonEnvelopeCases();

  describe('bank-directory.ts', () => {
    it('throws RateDataUnavailableError on every malformed, invalid-status, 5xx, and error-less 4xx envelope', async () => {
      await withQuietConsole(async () => {
        for (const { label, envelope } of poisonCases) {
          const client = makeUniformClient(envelope);
          await assert.rejects(
            () => bankDir.getBankTypeFacets({ client }),
            rateApi.RateDataUnavailableError,
            `getBankTypeFacets should reject on ${label}`
          );
          await assert.rejects(
            () => bankDir.getBankItemIdsByType('state_owned', { client }),
            rateApi.RateDataUnavailableError,
            `getBankItemIdsByType should reject on ${label}`
          );
          await assert.rejects(
            () =>
              bankDir.getBankProductCountsBatch(['vietcombank'], { client }),
            rateApi.RateDataUnavailableError,
            `getBankProductCountsBatch should reject on ${label}`
          );
        }
      });
    });

    it('rejects mid-pipeline error-less 429/404 and string "503" in getBankProductCountsBatch without returning partial empty maps', async () => {
      await withQuietConsole(async () => {
        for (const failStage of [
          'items-banks',
          'item_relations',
          'items-sources',
        ] as const) {
          for (const badEnv of [
            { data: [], error: null, status: 429 },
            { data: [], error: null, status: 404 },
            { data: null, error: null, status: '503' },
            {},
          ]) {
            let itemsCall = 0;
            const client: BankDirectoryClient = {
              rpc: async () => ({ data: [], error: null, status: 200 }),
              from: (table) => {
                if (table === 'categories') {
                  return makeUniformQuery({
                    data: [
                      { id: UUID_BANK_CAT, slug: 'banks' },
                      { id: UUID_CARD_CAT, slug: 'credit-cards' },
                    ],
                    error: null,
                    status: 200,
                  });
                }
                if (table === 'items') {
                  itemsCall += 1;
                  if (itemsCall === 1) {
                    if (failStage === 'items-banks')
                      return makeUniformQuery(badEnv);
                    return makeUniformQuery({
                      data: [{ id: UUID_BANK_ITEM, slug: 'vietcombank' }],
                      error: null,
                      status: '200',
                    });
                  }
                  if (failStage === 'items-sources')
                    return makeUniformQuery(badEnv);
                  return makeUniformQuery({
                    data: [{ id: UUID_CARD_ITEM, category_id: UUID_CARD_CAT }],
                    error: null,
                    status: 200,
                  });
                }
                if (failStage === 'item_relations')
                  return makeUniformQuery(badEnv);
                return makeUniformQuery({
                  data: [
                    {
                      target_item_id: UUID_BANK_ITEM,
                      source_item_id: UUID_CARD_ITEM,
                    },
                  ],
                  error: null,
                  status: 206,
                });
              },
            };

            await assert.rejects(
              () =>
                bankDir.getBankProductCountsBatch(['vietcombank'], { client }),
              rateApi.RateDataUnavailableError,
              `stage ${failStage} should reject`
            );
          }
        }
      });
    });

    it('preserves genuine 200 / "200" / undefined responses and < 500 missing-schema fallbacks', async () => {
      for (const status of [200, '200', ' 200 ', undefined] as const) {
        const client: BankDirectoryClient = {
          rpc: async (fn) => {
            if (fn === 'get_bank_type_facets') {
              return {
                data: [{ bank_type: 'state_owned', bank_count: 4 }],
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            return {
              data: [{ item_id: UUID_BANK_ITEM }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            } as { data: unknown; error: null; status?: number };
          },
          from: (table) => {
            if (table === 'categories') {
              return makeUniformQuery({
                data: [
                  { id: UUID_BANK_CAT, slug: 'banks' },
                  { id: UUID_CARD_CAT, slug: 'credit-cards' },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            if (table === 'item_relations') {
              return makeUniformQuery({
                data: [
                  {
                    target_item_id: UUID_BANK_ITEM,
                    source_item_id: UUID_CARD_ITEM,
                  },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            return makeUniformQuery({
              data: [
                {
                  id: UUID_BANK_ITEM,
                  slug: 'vietcombank',
                  category_id: UUID_CARD_CAT,
                },
                {
                  id: UUID_CARD_ITEM,
                  slug: 'vcb-visa',
                  category_id: UUID_CARD_CAT,
                },
              ],
              error: null,
              ...(status !== undefined ? { status } : {}),
            });
          },
        };

        assert.deepEqual(await bankDir.getBankTypeFacets({ client }), [
          { bank_type: 'state_owned', bank_count: 4 },
        ]);
        assert.deepEqual(
          await bankDir.getBankItemIdsByType('state_owned', { client }),
          [UUID_BANK_ITEM]
        );
        const counts = await bankDir.getBankProductCountsBatch(
          ['vietcombank'],
          {
            client,
          }
        );
        assert.equal(counts['vietcombank'], 1);
      }

      // Genuine < 500 missing-schema errors (42P01, PGRST205, PGRST202)
      for (const schemaError of [
        { code: '42P01', message: 'relation does not exist' },
        { code: 'PGRST205', message: 'Could not find the table' },
        { code: 'PGRST202', message: 'Could not find the function' },
      ]) {
        for (const status of [404, 400, '404', undefined] as const) {
          const client = makeUniformClient({
            data: null,
            error: schemaError,
            ...(status !== undefined ? { status } : {}),
          });
          assert.deepEqual(await bankDir.getBankTypeFacets({ client }), []);
          assert.deepEqual(
            await bankDir.getBankItemIdsByType('state_owned', { client }),
            []
          );
          assert.deepEqual(
            await bankDir.getBankProductCountsBatch(['vietcombank'], {
              client,
            }),
            Object.create(null)
          );
        }
      }
    });

    it('throws RateDataUnavailableError on postgrest-js empty-body HTTP 200 ({ data: null, error: null })', async () => {
      await withQuietConsole(async () => {
        for (const badEnv of [
          { data: null, error: null, status: 200 },
          { data: null, error: null, status: '200' },
          { data: null, error: null },
        ]) {
          const client = makeUniformClient(badEnv);
          await assert.rejects(
            () => bankDir.getBankTypeFacets({ client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => bankDir.getBankItemIdsByType('state_owned', { client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              bankDir.getBankProductCountsBatch(['vietcombank'], { client }),
            rateApi.RateDataUnavailableError
          );
        }
      });
    });

    it('never poisons 30m Next.js Data Cache on bad envelopes via cached wrappers', async () => {
      await withQuietConsole(async () => {
        await withStubIncrementalCache(async (trace) => {
          for (const badEnv of [
            {},
            { data: null, error: null, status: 200 },
            { data: null, error: null, status: 204 },
            { data: [], error: null, status: '503' },
            { data: [], error: null, status: 429 },
            { data: [], error: null, status: 404 },
            {
              data: null,
              error: { message: '<html>404 Not Found</html>' },
              status: 404,
            },
            { data: [], error: null, status: 200.5 },
            makeThrowingGetterEnvelope('status'),
          ]) {
            rateApi.setRateClientForTests(
              makeUniformClient(badEnv) as unknown as RateSchemaClient
            );
            await assert.rejects(
              () => bankDir.getCachedBankTypeFacets(),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => bankDir.getCachedBankProductCountsBatch(['vietcombank']),
              rateApi.RateDataUnavailableError
            );
          }
          assert.equal(trace.sets.length, 0);

          // Genuine 200 response populates Data Cache normally
          rateApi.setRateClientForTests(
            makeUniformClient({
              data: [{ bank_type: 'state_owned', bank_count: 4 }],
              error: null,
              status: 200,
            }) as unknown as RateSchemaClient
          );
          assert.deepEqual(await bankDir.getCachedBankTypeFacets(), [
            { bank_type: 'state_owned', bank_count: 4 },
          ]);
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });

  describe('chain-branches.ts', () => {
    it('throws RateDataUnavailableError on every malformed, invalid-status, 5xx, and error-less 4xx envelope', async () => {
      await withQuietConsole(async () => {
        for (const { label, envelope } of poisonCases) {
          const client = makeUniformClient(envelope);
          await assert.rejects(
            () =>
              chainDir.getChainBranches(UUID_CHAIN_ITEM, undefined, { client }),
            rateApi.RateDataUnavailableError,
            `getChainBranches should reject on ${label}`
          );
          await assert.rejects(
            () => chainDir.getPlaceLocationFacets('cafes', 'hcm', { client }),
            rateApi.RateDataUnavailableError,
            `getPlaceLocationFacets should reject on ${label}`
          );
          await assert.rejects(
            () =>
              chainDir.getPlaceItemIdsByLocation('cafes', 'hcm', 'quan-1', {
                client,
              }),
            rateApi.RateDataUnavailableError,
            `getPlaceItemIdsByLocation should reject on ${label}`
          );
          await assert.rejects(
            () => chainDir.getChainSectorFacets({ client }),
            rateApi.RateDataUnavailableError,
            `getChainSectorFacets should reject on ${label}`
          );
          await assert.rejects(
            () => chainDir.getChainItemIdsBySector('cafes', { client }),
            rateApi.RateDataUnavailableError,
            `getChainItemIdsBySector should reject on ${label}`
          );
          await assert.rejects(
            () =>
              chainDir.resolvePublishedChainItemBySlug('highlands', { client }),
            rateApi.RateDataUnavailableError,
            `resolvePublishedChainItemBySlug should reject on ${label}`
          );
          await assert.rejects(
            () => chainDir.getChainBranchCountsBatch(['highlands'], { client }),
            rateApi.RateDataUnavailableError,
            `getChainBranchCountsBatch should reject on ${label}`
          );
        }
      });
    });

    it('preserves genuine 200 / "200" / undefined responses and < 500 missing-schema fallbacks', async () => {
      for (const status of [200, '200', undefined] as const) {
        const client: ChainBranchesClient = {
          rpc: async (fn) => {
            if (fn === 'get_chain_branches') {
              return {
                data: {
                  total: 1,
                  filtered_total: 1,
                  limit: 24,
                  offset: 0,
                  provinces: [{ code: 'hcm', count: 1 }],
                  districts: [
                    { code: 'quan-1', province_code: 'hcm', count: 1 },
                  ],
                  branches: [
                    {
                      item_id: UUID_BRANCH_ITEM,
                      slug: 'highlands-q1',
                      name: 'Highlands Q1',
                    },
                  ],
                },
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            if (fn === 'get_place_location_facets') {
              return {
                data: {
                  provinces: [{ code: 'hcm', count: 2 }],
                  districts: [],
                },
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            if (fn === 'get_chain_sector_facets') {
              return {
                data: [
                  {
                    sector_slug: 'cafes',
                    sector_name: 'Cafes',
                    chain_count: 3,
                    branch_count: 15,
                  },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            return {
              data: [UUID_BRANCH_ITEM],
              error: null,
              ...(status !== undefined ? { status } : {}),
            } as { data: unknown; error: null; status?: number };
          },
          from: (table) => {
            if (table === 'categories') {
              return makeUniformQuery({
                data: { id: UUID_CHAIN_CAT, slug: 'chains' },
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            if (table === 'item_relations') {
              return makeUniformQuery({
                data: [
                  {
                    target_item_id: UUID_CHAIN_ITEM,
                    source_item_id: UUID_BRANCH_ITEM,
                  },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            return makeUniformQuery({
              data: [
                {
                  id: UUID_CHAIN_ITEM,
                  slug: 'highlands',
                  name: 'Highlands',
                  category_id: UUID_CHAIN_CAT,
                },
                {
                  id: UUID_BRANCH_ITEM,
                  slug: 'highlands-q1',
                  name: 'Highlands Q1',
                  category_id: UUID_CHAIN_CAT,
                },
              ],
              error: null,
              ...(status !== undefined ? { status } : {}),
            });
          },
        };

        const branches = await chainDir.getChainBranches(
          UUID_CHAIN_ITEM,
          undefined,
          { client }
        );
        assert.equal(branches.total, 1);
        const facets = await chainDir.getPlaceLocationFacets('cafes', 'hcm', {
          client,
        });
        assert.equal(facets.provinces.length, 1);
        assert.deepEqual(
          await chainDir.getPlaceItemIdsByLocation('cafes', 'hcm', null, {
            client,
          }),
          [UUID_BRANCH_ITEM]
        );
        const sectors = await chainDir.getChainSectorFacets({ client });
        assert.equal(sectors.length, 1);
        assert.deepEqual(
          await chainDir.getChainItemIdsBySector('cafes', { client }),
          [UUID_BRANCH_ITEM]
        );
        const counts = await chainDir.getChainBranchCountsBatch(['highlands'], {
          client,
        });
        assert.equal(counts['highlands'], 1);
      }

      // Genuine < 500 missing-schema fallbacks
      for (const schemaError of [
        { code: '42P01', message: 'relation does not exist' },
        { code: 'PGRST205', message: 'could not find table' },
      ]) {
        for (const status of [404, 400, '404', undefined] as const) {
          const client = makeUniformClient({
            data: null,
            error: schemaError,
            ...(status !== undefined ? { status } : {}),
          });
          assert.deepEqual(
            await chainDir.getChainBranches(UUID_CHAIN_ITEM, undefined, {
              client,
            }),
            chainDir.EMPTY_CHAIN_BRANCHES_PAYLOAD
          );
          assert.deepEqual(
            await chainDir.getPlaceLocationFacets('cafes', 'hcm', { client }),
            chainDir.EMPTY_PLACE_LOCATION_FACETS
          );
          assert.deepEqual(
            await chainDir.getPlaceItemIdsByLocation('cafes', 'hcm', null, {
              client,
            }),
            []
          );
          assert.deepEqual(await chainDir.getChainSectorFacets({ client }), []);
          assert.deepEqual(
            await chainDir.getChainItemIdsBySector('cafes', { client }),
            []
          );
          assert.equal(
            await chainDir.resolvePublishedChainItemBySlug('highlands', {
              client,
            }),
            null
          );
          assert.deepEqual(
            await chainDir.getChainBranchCountsBatch(['highlands'], { client }),
            Object.create(null)
          );
        }
      }
    });

    it('rejects postgrest-js empty-body HTTP 200 ({ data: null }) on RPC/list reads while allowing null on .maybeSingle() at 200 (but not 204)', async () => {
      await withQuietConsole(async () => {
        for (const badEnv of [
          { data: null, error: null, status: 200 },
          { data: null, error: null },
        ]) {
          const client = makeUniformClient(badEnv);
          await assert.rejects(
            () =>
              chainDir.getChainBranches(UUID_CHAIN_ITEM, undefined, { client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => chainDir.getPlaceLocationFacets('cafes', 'hcm', { client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              chainDir.getPlaceItemIdsByLocation('cafes', 'hcm', 'quan-1', {
                client,
              }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => chainDir.getChainSectorFacets({ client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => chainDir.getChainItemIdsBySector('cafes', { client }),
            rateApi.RateDataUnavailableError
          );
        }

        // Legitimate .maybeSingle() not-found at status 200 remains valid
        const notFoundMaybeSingleClient: ChainBranchesClient = {
          rpc: async () => ({ data: [], error: null, status: 200 }),
          from: (table) => {
            if (table === 'categories') {
              return makeUniformQuery({
                data: [{ id: UUID_CHAIN_CAT, slug: 'chains' }],
                error: null,
                status: 200,
              });
            }
            return makeUniformQuery({
              data: null,
              error: null,
              status: 200,
            });
          },
        };
        assert.equal(
          await chainDir.resolvePublishedChainItemBySlug('non-existent', {
            client: notFoundMaybeSingleClient,
          }),
          null
        );

        // .maybeSingle() with empty-body 404 mapped to 204 MUST fail closed
        const status204Client = makeUniformClient({
          data: null,
          error: null,
          status: 204,
        });
        await assert.rejects(
          () =>
            chainDir.resolvePublishedChainItemBySlug('highlands', {
              client: status204Client,
            }),
          rateApi.RateDataUnavailableError
        );
        await assert.rejects(
          () =>
            chainDir.getChainBranchCountsBatch(['highlands'], {
              client: status204Client,
            }),
          rateApi.RateDataUnavailableError
        );
      });
    });

    it('never poisons 30m Next.js Data Cache on bad envelopes via cached wrappers', async () => {
      await withQuietConsole(async () => {
        await withStubIncrementalCache(async (trace) => {
          const cachedBadEnvs: Array<{
            readonly envelope: unknown;
            readonly maybeSingleAllows?: boolean;
          }> = [
            { envelope: {} },
            {
              envelope: { data: null, error: null, status: 200 },
              maybeSingleAllows: true,
            },
            { envelope: { data: null, error: null, status: 204 } },
            { envelope: { data: [], error: null, status: '503' } },
            { envelope: { data: [], error: null, status: 429 } },
            { envelope: { data: [], error: null, status: 404 } },
            { envelope: { data: [], error: null, status: 'bad' } },
            { envelope: makeThrowingGetterEnvelope('data') },
          ];
          for (const { envelope, maybeSingleAllows } of cachedBadEnvs) {
            rateApi.setRateClientForTests(
              makeUniformClient(envelope) as unknown as RateSchemaClient
            );
            await assert.rejects(
              () => chainDir.getCachedChainBranches(UUID_CHAIN_ITEM),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => chainDir.getCachedPlaceLocationFacets('cafes', 'hcm'),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => chainDir.getCachedChainSectorFacets(),
              rateApi.RateDataUnavailableError
            );
            // getCachedChainBranchCountsBatch starts with .maybeSingle() on categories,
            // where { data: null, error: null, status: 200 } is a legitimate not-found;
            // all other bad envelopes (including 204, {}, 5xx, error-less 4xx) reject.
            if (!maybeSingleAllows) {
              await assert.rejects(
                () => chainDir.getCachedChainBranchCountsBatch(['highlands']),
                rateApi.RateDataUnavailableError
              );
            }
          }

          // Mid-pipeline empty-body HTTP 200 ({ data: null, error: null, status: 200 })
          // on items/item_relations in getCachedChainBranchCountsBatch must reject and never cache
          rateApi.setRateClientForTests({
            rpc: async () => ({ data: [], error: null, status: 200 }),
            from: (table: string) =>
              table === 'categories'
                ? makeUniformQuery({
                    data: { id: UUID_CHAIN_CAT, slug: 'chains' },
                    error: null,
                    status: 200,
                  })
                : makeUniformQuery({
                    data: null,
                    error: null,
                    status: 200,
                  }),
          } as unknown as RateSchemaClient);
          await assert.rejects(
            () => chainDir.getCachedChainBranchCountsBatch(['highlands']),
            rateApi.RateDataUnavailableError
          );

          assert.equal(trace.sets.length, 0);

          // Genuine 200 response populates Data Cache normally
          rateApi.setRateClientForTests(
            makeUniformClient({
              data: [
                {
                  sector_slug: 'cafes',
                  sector_name: 'Cafes',
                  chain_count: 3,
                  branch_count: 15,
                },
              ],
              error: null,
              status: '200',
            }) as unknown as RateSchemaClient
          );
          assert.equal((await chainDir.getCachedChainSectorFacets()).length, 1);
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });

  describe('item-relations.ts', () => {
    it('throws RateDataUnavailableError on every malformed, invalid-status, 5xx, and error-less 4xx envelope', async () => {
      await withQuietConsole(async () => {
        for (const { label, envelope } of poisonCases) {
          rateApi.setRateClientForTests(
            makeUniformClient(envelope) as unknown as RateSchemaClient
          );
          await assert.rejects(
            () => itemRel.getCachedItemRelations(UUID_REL_TARGET),
            rateApi.RateDataUnavailableError,
            `getCachedItemRelations should reject on ${label}`
          );
          await assert.rejects(
            () => itemRel.getCachedCategoryRelationFacets('smartphones'),
            rateApi.RateDataUnavailableError,
            `getCachedCategoryRelationFacets should reject on ${label}`
          );
          await assert.rejects(
            () =>
              itemRel.getItemIdsByRelationFilters({
                developed_by: [UUID_REL_TARGET],
              }),
            rateApi.RateDataUnavailableError,
            `getItemIdsByRelationFilters (uuid) should reject on ${label}`
          );
          await assert.rejects(
            () =>
              itemRel.getItemIdsByRelationFilters({
                developed_by: ['vinhomes'],
              }),
            rateApi.RateDataUnavailableError,
            `getItemIdsByRelationFilters (slug) should reject on ${label}`
          );
        }
      });
    });

    it('throws RateDataUnavailableError on postgrest-js empty-body HTTP 200 ({ data: null, error: null })', async () => {
      await withQuietConsole(async () => {
        for (const badEnv of [
          { data: null, error: null, status: 200 },
          { data: null, error: null, status: '200' },
          { data: null, error: null },
        ]) {
          rateApi.setRateClientForTests(
            makeUniformClient(badEnv) as unknown as RateSchemaClient
          );
          await assert.rejects(
            () => itemRel.getCachedItemRelations(UUID_REL_TARGET),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => itemRel.getCachedCategoryRelationFacets('smartphones'),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              itemRel.getItemIdsByRelationFilters({
                developed_by: [UUID_REL_TARGET],
              }),
            rateApi.RateDataUnavailableError
          );
        }
      });
    });

    it('rejects string 5xx statuses in isItemRelationsMissingSchemaError', () => {
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({ code: '42P01' }, '503'),
        false
      );
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({
          code: 'PGRST205',
          status: '503',
        }),
        false
      );
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({ code: '42P01' }, '404'),
        true
      );
      assert.equal(
        itemRel.isItemRelationsMissingSchemaError({ code: 'PGRST205' }, 404),
        true
      );
    });

    it('preserves genuine 200 / "200" / undefined responses and < 500 missing-schema fallbacks', async () => {
      for (const status of [200, '200', undefined] as const) {
        const client = {
          rpc: async (fn: string) => {
            if (fn === 'get_item_relations') {
              return {
                data: { forward: [], reverse: [], reverse_stats: [] },
                error: null,
                ...(status !== undefined ? { status } : {}),
              };
            }
            return {
              data: [],
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          },
          from: (table: string) => {
            if (table === 'items') {
              return makeUniformQuery({
                data: [{ id: UUID_REL_TARGET, slug: 'vinhomes' }],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            return makeUniformQuery({
              data: [{ source_item_id: UUID_REL_SOURCE }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            });
          },
        };
        rateApi.setRateClientForTests(client as unknown as RateSchemaClient);

        assert.deepEqual(
          await itemRel.getCachedItemRelations(UUID_REL_TARGET),
          itemRel.EMPTY_ITEM_RELATIONS
        );
        assert.deepEqual(
          await itemRel.getCachedCategoryRelationFacets('smartphones'),
          []
        );
        assert.deepEqual(
          await itemRel.getItemIdsByRelationFilters({
            developed_by: ['vinhomes'],
          }),
          [UUID_REL_SOURCE]
        );
      }

      // Genuine < 500 missing-schema fallbacks
      for (const schemaError of [
        { code: '42P01', message: 'relation does not exist' },
        { code: 'PGRST205', message: 'could not find table' },
      ]) {
        for (const status of [404, 400, '404', undefined] as const) {
          rateApi.setRateClientForTests(
            makeUniformClient({
              data: null,
              error: schemaError,
              ...(status !== undefined ? { status } : {}),
            }) as unknown as RateSchemaClient
          );
          assert.deepEqual(
            await itemRel.getCachedItemRelations(UUID_REL_TARGET),
            itemRel.EMPTY_ITEM_RELATIONS
          );
          assert.deepEqual(
            await itemRel.getCachedCategoryRelationFacets('smartphones'),
            []
          );
          assert.deepEqual(
            await itemRel.getItemIdsByRelationFilters({
              developed_by: [UUID_REL_TARGET],
            }),
            []
          );
        }
      }
    });

    it('never poisons 30m Next.js Data Cache on bad envelopes via cached wrappers', async () => {
      await withQuietConsole(async () => {
        await withStubIncrementalCache(async (trace) => {
          for (const badEnv of [
            {},
            { data: null, error: null, status: 200 },
            { data: null, error: null, status: 204 },
            { data: [], error: null, status: '503' },
            { data: [], error: null, status: 429 },
            { data: [], error: null, status: 404 },
            { data: [], error: null, status: 600 },
            makeThrowingGetterEnvelope('error'),
          ]) {
            rateApi.setRateClientForTests(
              makeUniformClient(badEnv) as unknown as RateSchemaClient
            );
            await assert.rejects(
              () => itemRel.getCachedItemRelations(UUID_REL_TARGET),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => itemRel.getCachedCategoryRelationFacets('smartphones'),
              rateApi.RateDataUnavailableError
            );
          }
          assert.equal(trace.sets.length, 0);

          // Genuine 200 response populates Data Cache normally
          rateApi.setRateClientForTests(
            makeUniformClient({
              data: { forward: [], reverse: [], reverse_stats: [] },
              error: null,
              status: 200,
            }) as unknown as RateSchemaClient
          );
          assert.deepEqual(
            await itemRel.getCachedItemRelations(UUID_REL_TARGET),
            itemRel.EMPTY_ITEM_RELATIONS
          );
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });

  describe('service-provider-directory.ts', () => {
    it('throws RateDataUnavailableError on every malformed, invalid-status, 5xx, and error-less 4xx envelope', async () => {
      await withQuietConsole(async () => {
        for (const { label, envelope } of poisonCases) {
          const client = makeUniformClient(envelope);
          await assert.rejects(
            () => providerDir.getHostingProviderTypeFacets({ client }),
            rateApi.RateDataUnavailableError,
            `getHostingProviderTypeFacets should reject on ${label}`
          );
          await assert.rejects(
            () => providerDir.getTelecomProviderTypeFacets({ client }),
            rateApi.RateDataUnavailableError,
            `getTelecomProviderTypeFacets should reject on ${label}`
          );
          await assert.rejects(
            () =>
              providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', {
                client,
              }),
            rateApi.RateDataUnavailableError,
            `getHostingProviderItemIdsByType should reject on ${label}`
          );
          await assert.rejects(
            () =>
              providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
                client,
              }),
            rateApi.RateDataUnavailableError,
            `getTelecomProviderItemIdsByType should reject on ${label}`
          );
          await assert.rejects(
            () =>
              providerDir.getProviderServiceCountsBatch(
                'hosting-providers',
                ['azdigi'],
                { client }
              ),
            rateApi.RateDataUnavailableError,
            `getProviderServiceCountsBatch should reject on ${label}`
          );
        }
      });
    });

    it('preserves genuine 200 / "200" / undefined responses and < 500 missing-schema fallbacks', async () => {
      for (const status of [200, '200', undefined] as const) {
        const client: ServiceProviderDirectoryClient = {
          rpc: async (fn) => {
            if (fn === 'get_hosting_provider_type_facets') {
              return {
                data: [{ provider_type: 'vn_hosting_vps', item_count: 5 }],
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            if (fn === 'get_telecom_provider_type_facets') {
              return {
                data: [{ provider_type: 'fixed_isp', item_count: 3 }],
                error: null,
                ...(status !== undefined ? { status } : {}),
              } as { data: unknown; error: null; status?: number };
            }
            return {
              data: [{ item_id: UUID_HOSTING_ITEM }],
              error: null,
              ...(status !== undefined ? { status } : {}),
            } as { data: unknown; error: null; status?: number };
          },
          from: (table) => {
            if (table === 'categories') {
              return makeUniformQuery({
                data: [
                  { id: UUID_HOSTING_CAT, slug: 'hosting-providers' },
                  { id: UUID_VPS_CAT, slug: 'vps-hosting' },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            if (table === 'item_relations') {
              return makeUniformQuery({
                data: [
                  {
                    target_item_id: UUID_HOSTING_ITEM,
                    source_item_id: UUID_VPS_ITEM,
                  },
                ],
                error: null,
                ...(status !== undefined ? { status } : {}),
              });
            }
            return makeUniformQuery({
              data: [
                {
                  id: UUID_HOSTING_ITEM,
                  slug: 'azdigi',
                  category_id: UUID_VPS_CAT,
                },
                {
                  id: UUID_VPS_ITEM,
                  slug: 'azdigi-vps',
                  category_id: UUID_VPS_CAT,
                },
              ],
              error: null,
              ...(status !== undefined ? { status } : {}),
            });
          },
        };

        assert.deepEqual(
          await providerDir.getHostingProviderTypeFacets({ client }),
          [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 5 }]
        );
        assert.deepEqual(
          await providerDir.getTelecomProviderTypeFacets({ client }),
          [{ telecom_provider_type: 'fixed_isp', provider_count: 3 }]
        );
        assert.deepEqual(
          await providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', {
            client,
          }),
          [UUID_HOSTING_ITEM]
        );
        assert.deepEqual(
          await providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
            client,
          }),
          [UUID_HOSTING_ITEM]
        );
        const counts = await providerDir.getProviderServiceCountsBatch(
          'hosting-providers',
          ['azdigi'],
          { client }
        );
        assert.equal(counts['azdigi'], 1);
      }

      // Genuine < 500 missing-schema fallbacks
      for (const schemaError of [
        { code: '42P01', message: 'relation does not exist' },
        { code: 'PGRST205', message: 'Could not find the table' },
        { code: 'PGRST202', message: 'Could not find the function' },
      ]) {
        for (const status of [404, 400, '404', undefined] as const) {
          const client = makeUniformClient({
            data: null,
            error: schemaError,
            ...(status !== undefined ? { status } : {}),
          });
          assert.deepEqual(
            await providerDir.getHostingProviderTypeFacets({ client }),
            []
          );
          assert.deepEqual(
            await providerDir.getTelecomProviderTypeFacets({ client }),
            []
          );
          assert.deepEqual(
            await providerDir.getHostingProviderItemIdsByType(
              'vn_hosting_vps',
              { client }
            ),
            []
          );
          assert.deepEqual(
            await providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
              client,
            }),
            []
          );
          assert.deepEqual(
            await providerDir.getProviderServiceCountsBatch(
              'hosting-providers',
              ['azdigi'],
              { client }
            ),
            Object.create(null)
          );
        }
      }
    });

    it('throws RateDataUnavailableError on postgrest-js empty-body HTTP 200 ({ data: null, error: null })', async () => {
      await withQuietConsole(async () => {
        for (const badEnv of [
          { data: null, error: null, status: 200 },
          { data: null, error: null, status: '200' },
          { data: null, error: null },
        ]) {
          const client = makeUniformClient(badEnv);
          await assert.rejects(
            () => providerDir.getHostingProviderTypeFacets({ client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () => providerDir.getTelecomProviderTypeFacets({ client }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              providerDir.getHostingProviderItemIdsByType('vn_hosting_vps', {
                client,
              }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              providerDir.getTelecomProviderItemIdsByType('fixed_isp', {
                client,
              }),
            rateApi.RateDataUnavailableError
          );
          await assert.rejects(
            () =>
              providerDir.getProviderServiceCountsBatch(
                'hosting-providers',
                ['azdigi'],
                { client }
              ),
            rateApi.RateDataUnavailableError
          );
        }
      });
    });

    it('never poisons 30m Next.js Data Cache on bad envelopes via cached wrappers', async () => {
      await withQuietConsole(async () => {
        await withStubIncrementalCache(async (trace) => {
          for (const badEnv of [
            {},
            { data: null, error: null, status: 200 },
            { data: null, error: null, status: 204 },
            { data: [], error: null, status: '503' },
            { data: [], error: null, status: 429 },
            { data: [], error: null, status: 404 },
            {
              data: null,
              error: { message: '<html>404 Not Found</html>' },
              status: 404,
            },
            { data: [], error: null, status: 99 },
            makeThrowingGetterEnvelope('status'),
          ]) {
            rateApi.setRateClientForTests(
              makeUniformClient(badEnv) as unknown as RateSchemaClient
            );
            await assert.rejects(
              () => providerDir.getCachedHostingProviderTypeFacets(),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => providerDir.getCachedTelecomProviderTypeFacets(),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () =>
                providerDir.getCachedProviderServiceCountsBatch(
                  'hosting-providers',
                  ['azdigi']
                ),
              rateApi.RateDataUnavailableError
            );
          }
          assert.equal(trace.sets.length, 0);

          // Genuine 200 response populates Data Cache normally
          rateApi.setRateClientForTests(
            makeUniformClient({
              data: [{ provider_type: 'vn_hosting_vps', item_count: 5 }],
              error: null,
              status: 200,
            }) as unknown as RateSchemaClient
          );
          assert.deepEqual(
            await providerDir.getCachedHostingProviderTypeFacets(),
            [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 5 }]
          );
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });
});
