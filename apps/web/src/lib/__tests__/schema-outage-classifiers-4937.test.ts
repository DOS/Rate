import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  type BankDirectoryClient,
  type BankDirectoryQuery,
} from '@/lib/bank-directory';
import {
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
  type ServiceProviderDirectoryClient,
  type ServiceProviderDirectoryQuery,
} from '@/lib/service-provider-directory';
import {
  EMPTY_ITEM_RELATIONS,
  getCachedCategoryRelationFacets,
  getCachedItemRelations,
  getItemIdsByRelationFilters,
  isItemRelationsMissingSchemaError,
} from '@/lib/item-relations';
import {
  EMPTY_CHAIN_BRANCHES_PAYLOAD,
  EMPTY_PLACE_LOCATION_FACETS,
  getChainBranchCountsBatch,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  resolvePublishedChainItemBySlug,
  type ChainBranchesClient,
  type ChainBranchesQuery,
} from '@/lib/chain-branches';
import {
  fetchMerchantBaitReportSummaries,
  RateDataUnavailableError,
} from '@/lib/rate-api';

const UUID_A = '11111111-1111-4111-8111-111111114937';
const UUID_B = '22222222-2222-4222-8222-222222224937';
const UUID_C = '33333333-3333-4333-8333-333333334937';
const UUID_D = '44444444-4444-4444-8444-444444444937';

const OUTAGE_CASES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: {
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number;
  };
}> = [
  {
    label: 'PGRST002 503 schema-cache retry',
    envelope: {
      data: null,
      error: {
        code: 'PGRST002',
        message: 'Could not query the database for the schema cache. Retrying.',
      },
      status: 503,
    },
  },
  {
    label: 'PGRST002 lowercase without status',
    envelope: {
      data: null,
      error: {
        code: ' pgrst002 ',
        message: 'Could not query the database for the schema cache. Retrying.',
      },
    },
  },
  {
    label: 'PgBouncer 26000 prepared statement does not exist',
    envelope: {
      data: null,
      error: {
        code: '26000',
        message: 'prepared statement "lrupsc_1_0" does not exist',
      },
      status: 500,
    },
  },
  {
    label: 'PgBouncer 26000 without status',
    envelope: {
      data: null,
      error: {
        code: '26000',
        message: 'prepared statement "lrupsc_1_0" does not exist',
      },
    },
  },
  {
    label: '57014 statement timeout',
    envelope: {
      data: null,
      error: {
        code: '57014',
        message: 'canceling statement due to statement timeout',
      },
    },
  },
  {
    label: '53300 too many connections',
    envelope: {
      data: null,
      error: {
        code: '53300',
        message: 'too many connections for role "anon"',
      },
    },
  },
  {
    label: 'envelope 502 with code-less schema cache message',
    envelope: {
      data: null,
      error: {
        message: 'Could not find the function in the schema cache',
      },
      status: 502,
    },
  },
  {
    label: 'envelope 503 with null error',
    envelope: {
      data: null,
      error: null,
      status: 503,
    },
  },
  {
    label: 'envelope 504 with PGRST202 code',
    envelope: {
      data: null,
      error: {
        code: 'PGRST202',
        message: 'Could not find the function',
      },
      status: 504,
    },
  },
  {
    label: 'envelope 503 shadowed by error.status=0 and PGRST202',
    envelope: {
      data: null,
      error: {
        code: 'PGRST202',
        status: 0,
        message: 'Could not find the function',
      },
      status: 503,
    },
  },
  {
    label: 'envelope 502 shadowed by error.status=404',
    envelope: {
      data: null,
      error: {
        status: 404,
        message: 'Could not find the function',
      },
      status: 502,
    },
  },
];

function makeBankQuery(
  exec: () => Promise<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
    status?: number;
  }>
): BankDirectoryQuery {
  const q: BankDirectoryQuery = {
    select: () => q,
    eq: () => q,
    in: () => q,
    order: () => q,
    range: () => q,
    then: (onfulfilled, onrejected) => exec().then(onfulfilled, onrejected),
  };
  return q;
}

function makeProviderQuery(
  exec: () => Promise<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
    status?: number;
  }>
): ServiceProviderDirectoryQuery {
  const q: ServiceProviderDirectoryQuery = {
    select: () => q,
    eq: () => q,
    in: () => q,
    order: () => q,
    range: () => q,
    then: (onfulfilled, onrejected) => exec().then(onfulfilled, onrejected),
  };
  return q;
}

function makeChainQuery(
  exec: () => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
    status?: number;
  }>
): ChainBranchesQuery {
  const q: ChainBranchesQuery = {
    select: () => q,
    eq: () => q,
    in: () => q,
    order: () => q,
    range: () => q,
    maybeSingle: () => exec(),
    then: (onfulfilled, onrejected) =>
      exec().then(
        onfulfilled as (v: {
          data: unknown;
          error: { message: string; code?: string; status?: number } | null;
          status?: number;
        }) => never,
        onrejected
      ),
  };
  return q;
}

async function captureWarnLogs<T>(
  fn: () => Promise<T>
): Promise<{ result: T; warns: string[] }> {
  const origError = console.error;
  const warns: string[] = [];
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.includes('"level":"warn"')) {
      warns.push(line);
    }
  };
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.error = origError;
  }
}

describe('bank-directory outage & permission classifiers (DOS/Rate#4937)', () => {
  it('rejects PGRST002, 26000, 57014, 42703, 53300, envelope 5xx, and malformed envelopes', async () => {
    const bankOutages = [
      ...OUTAGE_CASES,
      {
        label: '42703 column drift',
        envelope: {
          data: null,
          error: {
            code: '42703',
            message: 'column items.bank_type does not exist',
          },
          status: 400,
        },
      },
      {
        label: 'code-less prepared statement does not exist',
        envelope: {
          data: null,
          error: {
            message: 'prepared statement "p1" does not exist',
          },
        },
      },
    ];

    for (const tc of bankOutages) {
      const client: BankDirectoryClient = {
        rpc: async () => tc.envelope,
        from: () =>
          makeBankQuery(async () => ({
            data: null,
            error: tc.envelope.error,
            status: tc.envelope.status,
          })),
      };

      await assert.rejects(
        () => getBankTypeFacets({ client }),
        RateDataUnavailableError,
        `getBankTypeFacets must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getBankItemIdsByType('state_owned', { client }),
        RateDataUnavailableError,
        `getBankItemIdsByType must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getBankProductCountsBatch(['vietcombank'], { client }),
        RateDataUnavailableError,
        `getBankProductCountsBatch must throw on ${tc.label}`
      );
    }

    // Malformed non-record envelope throws RateDataUnavailableError
    for (const bad of [null, undefined, 'bad', 123, []]) {
      const badClient: BankDirectoryClient = {
        rpc: async () => bad as unknown as { data: unknown; error: null },
        from: () =>
          makeBankQuery(
            async () => bad as unknown as { data: null; error: null }
          ),
      };
      await assert.rejects(
        () => getBankTypeFacets({ client: badClient }),
        RateDataUnavailableError
      );
      await assert.rejects(
        () => getBankProductCountsBatch(['vietcombank'], { client: badClient }),
        RateDataUnavailableError
      );
    }
  });

  it('fails open with warning on 42501 for optional RPCs and item_relations, but fails closed on core tables or 5xx', async () => {
    const rpc42501Client: BankDirectoryClient = {
      rpc: async () => ({
        data: null,
        error: { code: ' 42501 ', message: 'permission denied for function' },
        status: 403,
      }),
      from: () => {
        throw new Error('unused');
      },
    };
    const { result: facets, warns: facetWarns } = await captureWarnLogs(() =>
      getBankTypeFacets({ client: rpc42501Client })
    );
    assert.deepEqual(facets, []);
    assert.ok(facetWarns.some((w) => w.includes('42501')));

    const { result: ids, warns: idWarns } = await captureWarnLogs(() =>
      getBankItemIdsByType('state_owned', { client: rpc42501Client })
    );
    assert.deepEqual(ids, []);
    assert.ok(idWarns.some((w) => w.includes('42501')));

    // 42501 with HTTP 503 still fails closed
    const rpc42501Status503: BankDirectoryClient = {
      rpc: async () => ({
        data: null,
        error: { code: '42501', message: 'permission denied' },
        status: 503,
      }),
      from: () => {
        throw new Error('unused');
      },
    };
    await assert.rejects(
      () => getBankTypeFacets({ client: rpc42501Status503 }),
      RateDataUnavailableError
    );

    // 42501 on optional item_relations degrades cleanly
    const rel42501Client: BankDirectoryClient = {
      rpc: async () => ({ data: [], error: null }),
      from: (table) =>
        makeBankQuery(async () => {
          if (table === 'categories') {
            return {
              data: [
                { id: UUID_A, slug: 'banks' },
                { id: UUID_B, slug: 'credit-cards' },
              ],
              error: null,
            };
          }
          if (table === 'items') {
            return {
              data: [{ id: UUID_C, slug: 'vietcombank' }],
              error: null,
            };
          }
          return {
            data: null,
            error: { code: '42501', message: 'permission denied' },
            status: 403,
          };
        }),
    };
    const { result: relCounts, warns: relWarns } = await captureWarnLogs(() =>
      getBankProductCountsBatch(['vietcombank'], { client: rel42501Client })
    );
    assert.deepEqual(Object.keys(relCounts), []);
    assert.ok(relWarns.some((w) => w.includes('42501')));

    // 42501 on core categories table fails closed
    const core42501Client: BankDirectoryClient = {
      rpc: async () => ({ data: [], error: null }),
      from: () =>
        makeBankQuery(async () => ({
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 403,
        })),
    };
    await assert.rejects(
      () =>
        getBankProductCountsBatch(['vietcombank'], { client: core42501Client }),
      RateDataUnavailableError
    );
  });
});

describe('service-provider-directory outage & permission classifiers (DOS/Rate#4937)', () => {
  it('rejects PGRST002, 26000, 57014, 42703, 53300, envelope 5xx, and malformed envelopes', async () => {
    const providerOutages = [
      ...OUTAGE_CASES,
      {
        label: '42703 column drift',
        envelope: {
          data: null,
          error: {
            code: '42703',
            message: 'column items.provider_type does not exist',
          },
          status: 400,
        },
      },
    ];

    for (const tc of providerOutages) {
      const client: ServiceProviderDirectoryClient = {
        rpc: async () => tc.envelope,
        from: () =>
          makeProviderQuery(async () => ({
            data: null,
            error: tc.envelope.error,
            status: tc.envelope.status,
          })),
      };

      await assert.rejects(
        () => getHostingProviderTypeFacets({ client }),
        RateDataUnavailableError,
        `getHostingProviderTypeFacets must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getTelecomProviderTypeFacets({ client }),
        RateDataUnavailableError,
        `getTelecomProviderTypeFacets must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getHostingProviderItemIdsByType('vn_hosting_vps', { client }),
        RateDataUnavailableError,
        `getHostingProviderItemIdsByType must throw on ${tc.label}`
      );
      await assert.rejects(
        () =>
          getTelecomProviderItemIdsByType('full_service_carrier', { client }),
        RateDataUnavailableError,
        `getTelecomProviderItemIdsByType must throw on ${tc.label}`
      );
      await assert.rejects(
        () =>
          getProviderServiceCountsBatch('hosting-providers', ['vinahost'], {
            client,
          }),
        RateDataUnavailableError,
        `getProviderServiceCountsBatch must throw on ${tc.label}`
      );
    }
  });

  it('fails open with warning on 42501 for optional RPCs and item_relations, and fails closed on core tables', async () => {
    const rpc42501Client: ServiceProviderDirectoryClient = {
      rpc: async () => ({
        data: null,
        error: { code: '42501', message: 'permission denied' },
        status: 403,
      }),
      from: () => {
        throw new Error('unused');
      },
    };
    const { result: facets, warns } = await captureWarnLogs(() =>
      getHostingProviderTypeFacets({ client: rpc42501Client })
    );
    assert.deepEqual(facets, []);
    assert.ok(warns.some((w) => w.includes('42501')));

    const rel42501Client: ServiceProviderDirectoryClient = {
      rpc: async () => ({ data: [], error: null }),
      from: (table) =>
        makeProviderQuery(async () => {
          if (table === 'categories') {
            return {
              data: [
                { id: UUID_A, slug: 'hosting-providers' },
                { id: UUID_B, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items') {
            return {
              data: [{ id: UUID_C, slug: 'vinahost' }],
              error: null,
            };
          }
          return {
            data: null,
            error: { code: '42501', message: 'permission denied' },
            status: 403,
          };
        }),
    };
    const { result: counts, warns: relWarns } = await captureWarnLogs(() =>
      getProviderServiceCountsBatch('hosting-providers', ['vinahost'], {
        client: rel42501Client,
      })
    );
    assert.deepEqual(Object.keys(counts), []);
    assert.ok(relWarns.some((w) => w.includes('42501')));
  });
});

describe('item-relations and chain-branches outage & permission classifiers (DOS/Rate#4937)', () => {
  it('normalizes code casing/whitespace and rejects PGRST002, 26000, and 5xx in isItemRelationsMissingSchemaError', () => {
    assert.equal(
      isItemRelationsMissingSchemaError({ code: ' pgrst202 ' }),
      true
    );
    assert.equal(isItemRelationsMissingSchemaError({ code: '42p01' }), true);
    assert.equal(
      isItemRelationsMissingSchemaError({ code: 'PGRST202' }, 503),
      false
    );
    assert.equal(
      isItemRelationsMissingSchemaError({ code: 'PGRST202', status: 500 }),
      false
    );
    assert.equal(
      isItemRelationsMissingSchemaError({ code: 'PGRST202', status: 0 }, 503),
      false
    );
    assert.equal(
      isItemRelationsMissingSchemaError({ code: 'PGRST202', status: 404 }, 502),
      false
    );
    assert.equal(
      isItemRelationsMissingSchemaError({ code: 'PGRST002' }),
      false
    );
    assert.equal(isItemRelationsMissingSchemaError({ code: '26000' }), false);
    assert.equal(isItemRelationsMissingSchemaError({ code: '42501' }), false);
  });

  it('rejects PGRST002, 26000, and envelope 5xx in chain-branches while allowing 42501 on optional RPCs/item_relations', async () => {
    for (const tc of OUTAGE_CASES) {
      const client: ChainBranchesClient = {
        rpc: async () => tc.envelope,
        from: () => makeChainQuery(async () => tc.envelope),
      };
      await assert.rejects(
        () => getChainBranches(UUID_A, undefined, { client }),
        RateDataUnavailableError,
        `getChainBranches must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getPlaceLocationFacets('cafes', 'ho-chi-minh', { client }),
        RateDataUnavailableError,
        `getPlaceLocationFacets must throw on ${tc.label}`
      );
      await assert.rejects(
        () =>
          getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', 'quan-1', {
            client,
          }),
        RateDataUnavailableError,
        `getPlaceItemIdsByLocation must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getChainSectorFacets({ client }),
        RateDataUnavailableError,
        `getChainSectorFacets must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getChainItemIdsBySector('cafes', { client }),
        RateDataUnavailableError,
        `getChainItemIdsBySector must throw on ${tc.label}`
      );
      await assert.rejects(
        () => resolvePublishedChainItemBySlug('highlands', { client }),
        RateDataUnavailableError,
        `resolvePublishedChainItemBySlug must throw on ${tc.label}`
      );
      await assert.rejects(
        () => getChainBranchCountsBatch(['highlands'], { client }),
        RateDataUnavailableError,
        `getChainBranchCountsBatch must throw on ${tc.label}`
      );
    }

    // 42501 on optional RPCs and item_relations fails open cleanly with warning
    const optional42501Client: ChainBranchesClient = {
      rpc: async () => ({
        data: null,
        error: { code: ' 42501 ', message: 'permission denied' },
        status: 403,
      }),
      from: (table) =>
        makeChainQuery(async () => {
          if (table === 'categories') {
            return { data: { id: UUID_A }, error: null };
          }
          if (table === 'items') {
            return {
              data: [{ id: UUID_B, slug: 'highlands' }],
              error: null,
            };
          }
          return {
            data: null,
            error: { code: '42501', message: 'permission denied' },
            status: 403,
          };
        }),
    };
    const { result: branchRes, warns: branchWarns } = await captureWarnLogs(
      () => getChainBranches(UUID_A, undefined, { client: optional42501Client })
    );
    assert.deepEqual(branchRes, EMPTY_CHAIN_BRANCHES_PAYLOAD);
    assert.ok(branchWarns.some((w) => w.includes('42501')));

    assert.deepEqual(
      await getPlaceLocationFacets('cafes', null, {
        client: optional42501Client,
      }),
      EMPTY_PLACE_LOCATION_FACETS
    );
    assert.deepEqual(
      await getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', null, {
        client: optional42501Client,
      }),
      []
    );
    assert.deepEqual(
      await getChainSectorFacets({ client: optional42501Client }),
      []
    );
    assert.deepEqual(
      await getChainItemIdsBySector('cafes', { client: optional42501Client }),
      []
    );
    const { result: countsRes, warns: countsWarns } = await captureWarnLogs(
      () =>
        getChainBranchCountsBatch(['highlands'], {
          client: optional42501Client,
        })
    );
    assert.deepEqual(Object.keys(countsRes), []);
    assert.ok(countsWarns.some((w) => w.includes('42501')));
  });

  it('handles PGRST002, 26000, 5xx, and 42501 over live Supabase fetch path in item-relations', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-4937.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-4937-key';

    try {
      // PGRST002 503 and 26000 500 must throw RateDataUnavailableError
      for (const body of [
        {
          status: 503,
          payload: {
            code: 'PGRST002',
            message:
              'Could not query the database for the schema cache. Retrying.',
          },
        },
        {
          status: 500,
          payload: {
            code: '26000',
            message: 'prepared statement "p_rel" does not exist',
          },
        },
      ]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(body.payload), {
            status: body.status,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch;

        await assert.rejects(
          () => getCachedItemRelations(UUID_A),
          RateDataUnavailableError
        );
        await assert.rejects(
          () => getCachedCategoryRelationFacets('smartphones'),
          RateDataUnavailableError
        );
      }

      // 42501 (HTTP 403) on optional RPCs and item_relations fails open cleanly with warning
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes('/rest/v1/items')) {
          return new Response(
            JSON.stringify([{ id: UUID_D, slug: 'vinhomes' }]),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        return new Response(
          JSON.stringify({
            code: '42501',
            message: 'permission denied for relation item_relations',
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const { result: rels, warns: relWarns } = await captureWarnLogs(() =>
        getCachedItemRelations(UUID_B)
      );
      assert.deepEqual(rels, EMPTY_ITEM_RELATIONS);
      assert.ok(relWarns.some((w) => w.includes('42501')));

      const { result: facets, warns: facetWarns } = await captureWarnLogs(() =>
        getCachedCategoryRelationFacets('laptops')
      );
      assert.deepEqual(facets, []);
      assert.ok(facetWarns.some((w) => w.includes('42501')));

      const { result: filterIds, warns: filterWarns } = await captureWarnLogs(
        () => getItemIdsByRelationFilters({ developed_by: ['vinhomes'] })
      );
      assert.deepEqual(filterIds, []);
      assert.ok(filterWarns.some((w) => w.includes('42501')));
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
    }
  });
});

describe('rate-api fetchMerchantBaitReportSummaries outage & permission classifiers (DOS/Rate#4937)', () => {
  it('normalizes errCode, allows 42501 with warning, rejects PGRST002/26000/5xx, and throws on non-array data under failClosed', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-bait.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-bait-key';

    try {
      // 1. PGRST002 (503), 26000 (500), and code-less 502 fail closed
      for (const tc of [
        {
          label: 'PGRST002',
          status: 503,
          body: JSON.stringify({
            code: 'PGRST002',
            message:
              'Could not query the database for the schema cache. Retrying.',
          }),
        },
        {
          label: '26000',
          status: 500,
          body: JSON.stringify({
            code: '26000',
            message: 'prepared statement "p1" does not exist',
          }),
        },
        {
          label: '502 codeless',
          status: 502,
          body: JSON.stringify({
            message: 'Could not find the function in the schema cache',
          }),
        },
      ]) {
        globalThis.fetch = (async () =>
          new Response(tc.body, {
            status: tc.status,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch;

        await assert.rejects(
          () =>
            fetchMerchantBaitReportSummaries([UUID_A], { failClosed: true }),
          RateDataUnavailableError,
          `failClosed must throw on ${tc.label}`
        );
      }

      // 2. Lowercase/padded missing-RPC code (' pgrst202 ') degrades cleanly
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            code: ' pgrst202 ',
            message: 'Could not find the function',
          }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        )) as typeof fetch;
      assert.equal(
        (
          await fetchMerchantBaitReportSummaries([UUID_A], {
            failClosed: true,
          })
        ).size,
        0
      );

      // 3. 42501 permission denied logs warning, returns empty map, and short-circuits multi-chunk calls
      const manyIds = Array.from(
        { length: 250 },
        (_, i) => `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`
      );
      let calls42501 = 0;
      globalThis.fetch = (async () => {
        calls42501 += 1;
        return new Response(
          JSON.stringify({
            code: ' 42501 ',
            message: 'permission denied for function',
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;
      const { result: map42501, warns: warns42501 } = await captureWarnLogs(
        () => fetchMerchantBaitReportSummaries(manyIds, { failClosed: true })
      );
      assert.equal(map42501.size, 0);
      assert.equal(calls42501, 1);
      assert.ok(warns42501.some((w) => w.includes('42501')));

      // 4. Non-array RPC data payload throws under failClosed, but skips under default fail-soft
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      await assert.rejects(
        () => fetchMerchantBaitReportSummaries([UUID_A], { failClosed: true }),
        RateDataUnavailableError
      );
      assert.equal((await fetchMerchantBaitReportSummaries([UUID_A])).size, 0);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
    }
  });
});
