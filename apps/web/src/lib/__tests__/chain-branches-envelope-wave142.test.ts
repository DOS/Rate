import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_CHAIN_BRANCHES_PAYLOAD,
  EMPTY_PLACE_LOCATION_FACETS,
  getChainBranchCountsBatch,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  normalizeChainBranchesPayload,
  resolvePublishedChainItemBySlug,
  type ChainBranchesClient,
  type ChainBranchesQuery,
} from '@/lib/chain-branches';
import { RateDataUnavailableError } from '@/lib/rate-api';

const CHAIN_UUID = '11111111-1111-4111-8111-111111115295';
const CHAINS_CAT_UUID = '22222222-2222-4222-8222-222222225295';
const BRANCH_UUID_1 = '33333333-3333-4333-8333-333333335295';

type AnyEnvelope = Record<string, unknown>;

function makeQuery(
  exec: (ctx: {
    table: string;
    filters: Record<string, unknown>;
    range: { from: number; to: number } | null;
  }) => Promise<unknown>,
  table: string
): ChainBranchesQuery {
  const filters: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  let range: { from: number; to: number } | null = null;
  const q: ChainBranchesQuery = {
    select: () => q,
    eq: (col, val) => {
      filters[col] = val;
      return q;
    },
    in: (col, vals) => {
      filters[col] = vals;
      return q;
    },
    order: () => q,
    range: (from, to) => {
      range = { from, to };
      return q;
    },
    maybeSingle: () =>
      exec({ table, filters, range }) as ReturnType<
        ChainBranchesQuery['maybeSingle']
      >,
    then: (onfulfilled, onrejected) =>
      exec({ table, filters, range }).then(
        onfulfilled as (v: unknown) => never,
        onrejected
      ),
  };
  return q;
}

function makeFixedEnvelopeClient(envelope: unknown): ChainBranchesClient {
  return {
    rpc: async () =>
      envelope as Awaited<ReturnType<ChainBranchesClient['rpc']>>,
    from: (table) => makeQuery(async () => envelope, table),
  };
}

function makeRelationsEnvelopeClient(
  relationsEnvelope: unknown
): ChainBranchesClient {
  return {
    rpc: async () =>
      relationsEnvelope as Awaited<ReturnType<ChainBranchesClient['rpc']>>,
    from: (table) =>
      makeQuery(async ({ filters }) => {
        if (table === 'categories') {
          return { data: { id: CHAINS_CAT_UUID }, error: null, status: 200 };
        }
        if (table === 'items') {
          if (Array.isArray(filters.id)) {
            return {
              data: [{ id: BRANCH_UUID_1 }],
              error: null,
              status: 200,
            };
          }
          return {
            data: [{ id: CHAIN_UUID, slug: 'highlands-coffee' }],
            error: null,
            status: 200,
          };
        }
        return relationsEnvelope;
      }, table),
  };
}

async function captureConsole<T>(
  fn: () => Promise<T>
): Promise<{ result: T; warns: string[]; errors: string[] }> {
  const origError = console.error;
  const origWarn = console.warn;
  const warns: string[] = [];
  const errors: string[] = [];
  const collect = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.includes('"level":"warn"')) {
      warns.push(line);
    } else if (line.includes('"level":"error"')) {
      errors.push(line);
    }
  };
  console.error = collect;
  console.warn = collect;
  try {
    const result = await fn();
    return { result, warns, errors };
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
}

async function assertAllEntrypointsReject(
  client: ChainBranchesClient,
  label: string
): Promise<void> {
  await assert.rejects(
    () => getChainBranches(CHAIN_UUID, undefined, { client }),
    RateDataUnavailableError,
    `getChainBranches must fail closed on ${label}`
  );
  await assert.rejects(
    () => getPlaceLocationFacets('cafes', 'ho-chi-minh', { client }),
    RateDataUnavailableError,
    `getPlaceLocationFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () =>
      getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', 'quan-1', { client }),
    RateDataUnavailableError,
    `getPlaceItemIdsByLocation must fail closed on ${label}`
  );
  await assert.rejects(
    () => getChainSectorFacets({ client }),
    RateDataUnavailableError,
    `getChainSectorFacets must fail closed on ${label}`
  );
  await assert.rejects(
    () => getChainItemIdsBySector('cafes', { client }),
    RateDataUnavailableError,
    `getChainItemIdsBySector must fail closed on ${label}`
  );
  await assert.rejects(
    () => resolvePublishedChainItemBySlug('highlands-coffee', { client }),
    RateDataUnavailableError,
    `resolvePublishedChainItemBySlug must fail closed on ${label}`
  );
  await assert.rejects(
    () => getChainBranchCountsBatch(['highlands-coffee'], { client }),
    RateDataUnavailableError,
    `getChainBranchCountsBatch must fail closed on ${label}`
  );
}

function makeUuidForIndex(index: number): string {
  const hex = (index + 1).toString(16).padStart(12, '0');
  return `33333333-3333-4333-8333-${hex}`;
}

describe('chain-branches PostgREST envelope, status, outage, and paging guards (DOS/Rate#5295)', () => {
  it('fails closed on errorless 1xx, 204, 205, 3xx, 4xx, 429, 5xx, 0/-0, and invalid statuses', async () => {
    const rejectedStatuses: ReadonlyArray<readonly [string, unknown]> = [
      ['100', 100],
      ['101', 101],
      ['102', 102],
      ['103', 103],
      ['204', 204],
      ['205', 205],
      ['300', 300],
      ['301', 301],
      ['302', 302],
      ['303', 303],
      ['304', 304],
      ['307', 307],
      ['308', 308],
      ['400', 400],
      ['401', 401],
      ['403', 403],
      ['404', 404],
      ['429', 429],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['504', 504],
      ['0', 0],
      ['-0', -0],
      ['99', 99],
      ['600', 600],
      ['200.5', 200.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['null', null],
      ['"100"', '100'],
      ['"103"', '103'],
      ['"204"', '204'],
      ['"205"', '205'],
      ['" 205 "', ' 205 '],
      ['"302"', '302'],
      ['"304"', '304'],
      ['"429"', '429'],
      ['"503"', '503'],
      ['"0"', '0'],
      ['"-0"', '-0'],
      ['"099"', '099'],
      ['"600"', '600'],
      ['"200\\n"', '200\n'],
      ['"\\t200"', '\t200'],
      ['"200\\uD800"', '200\uD800'],
      ['oversized string', '200'.padStart(20, ' ')],
      ['empty string', ''],
      ['non-numeric string', 'ok'],
      ['boolean', true],
      ['object', {}],
      ['array', [200]],
    ];

    await captureConsole(async () => {
      for (const [label, status] of rejectedStatuses) {
        const client = makeFixedEnvelopeClient({
          data: [],
          error: null,
          status,
        });
        await assertAllEntrypointsReject(client, `errorless status=${label}`);
      }

      // Specifically verify allowNullData (.maybeSingle) never returns false null on 1xx/204/205/3xx/429
      for (const status of [100, 102, 204, 205, 301, 302, 304, 307, 429, 503]) {
        const maybeNullClient: ChainBranchesClient = {
          rpc: async () => ({ data: null, error: null, status }),
          from: (table) =>
            makeQuery(async () => {
              if (table === 'categories') {
                return {
                  data: [{ id: CHAINS_CAT_UUID, slug: 'chains' }],
                  error: null,
                  status: 200,
                };
              }
              return { data: null, error: null, status };
            }, table),
        };
        await assert.rejects(
          () =>
            resolvePublishedChainItemBySlug('highlands-coffee', {
              client: maybeNullClient,
            }),
          RateDataUnavailableError,
          `resolvePublishedChainItemBySlug must not return null on HTTP ${status}`
        );
      }
    });
  });

  it('accepts healthy 200, 201, 206, trimmed numeric strings, and omitted statuses', async () => {
    for (const status of [undefined, 200, 201, 206, '200', ' 206 ']) {
      const client: ChainBranchesClient = {
        rpc: async (fn) => {
          if (fn === 'get_chain_branches') {
            return {
              data: {
                total: 0,
                filtered_total: 0,
                limit: 24,
                offset: 0,
                provinces: [],
                districts: [],
                branches: [],
              },
              error: null,
              ...(status !== undefined
                ? { status: status as unknown as number }
                : {}),
            };
          }
          if (fn === 'get_place_location_facets') {
            return {
              data: { provinces: [], districts: [] },
              error: null,
              ...(status !== undefined
                ? { status: status as unknown as number }
                : {}),
            };
          }
          return {
            data: [],
            error: null,
            ...(status !== undefined
              ? { status: status as unknown as number }
              : {}),
          };
        },
        from: (table) =>
          makeQuery(async () => {
            if (table === 'categories') {
              return {
                data: [{ id: CHAINS_CAT_UUID, slug: 'chains' }],
                error: null,
                ...(status !== undefined ? { status } : {}),
              };
            }
            return {
              data: null,
              error: null,
              ...(status !== undefined ? { status } : {}),
            };
          }, table),
      };

      assert.deepEqual(
        await getChainBranches(CHAIN_UUID, undefined, { client }),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(
        await getPlaceLocationFacets('cafes', 'ho-chi-minh', { client }),
        EMPTY_PLACE_LOCATION_FACETS
      );
      assert.deepEqual(
        await getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', null, {
          client,
        }),
        []
      );
      assert.deepEqual(await getChainSectorFacets({ client }), []);
      assert.deepEqual(await getChainItemIdsBySector('cafes', { client }), []);
      // Legitimate HTTP 200/206 maybeSingle null row resolves to null
      assert.equal(
        await resolvePublishedChainItemBySlug('missing-chain', { client }),
        null
      );
    }
  });

  it('fails closed when envelope status is 0/-0/1xx/204/205/3xx/429/5xx/invalid even with 42501 or 42P01/42883', async () => {
    const outageStatuses: ReadonlyArray<readonly [string, unknown]> = [
      ['0', 0],
      ['-0', -0],
      ['100', 100],
      ['102', 102],
      ['103', 103],
      ['204', 204],
      ['205', 205],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['307', 307],
      ['429', 429],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['504', 504],
      ['"0"', '0'],
      ['"-0"', '-0'],
      ['"103"', '103'],
      ['"204"', '204'],
      ['"205"', '205'],
      ['"302"', '302'],
      ['"429"', '429'],
      ['"503"', '503'],
      ['"bad"', 'bad'],
      ['null', null],
      ['NaN', Number.NaN],
    ];

    const { warns } = await captureConsole(async () => {
      for (const code of ['42501', '42P01', '42883', 'PGRST202']) {
        for (const [label, status] of outageStatuses) {
          const envelope: AnyEnvelope = {
            data: null,
            error: { code, message: `${code} under status ${label}` },
            status,
          };
          await assertAllEntrypointsReject(
            makeFixedEnvelopeClient(envelope),
            `envelope status=${label} with code=${code}`
          );
          // Also verify optional item_relations stage in getChainBranchCountsBatch fails closed
          await assert.rejects(
            () =>
              getChainBranchCountsBatch(['highlands-coffee'], {
                client: makeRelationsEnvelopeClient(envelope),
              }),
            RateDataUnavailableError,
            `item_relations must fail closed on envelope status=${label} with code=${code}`
          );
        }
      }
    });

    assert.equal(
      warns.filter((line) => line.includes('42501')).length,
      0,
      'outage envelope statuses must never trigger fail-open 42501 warnings'
    );
  });

  it('fails closed when error.status carries 0/-0/1xx/204/205/3xx/429/5xx/invalid even under healthy or 403/404 envelope status', async () => {
    const badErrorStatuses: ReadonlyArray<readonly [string, unknown]> = [
      ['0', 0],
      ['-0', -0],
      ['100', 100],
      ['102', 102],
      ['103', 103],
      ['204', 204],
      ['205', 205],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['307', 307],
      ['429', 429],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['504', 504],
      ['99', 99],
      ['600', 600],
      ['403.5', 403.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['null', null],
      ['"0"', '0'],
      ['"-0"', '-0'],
      ['"102"', '102'],
      ['"204"', '204'],
      ['"205"', '205'],
      ['"302"', '302'],
      ['"429"', '429'],
      ['"503"', '503'],
      ['"bad"', 'bad'],
      ['"403\\n"', '403\n'],
      ['"403\\uD800"', '403\uD800'],
      ['{}', {}],
    ];

    const { warns } = await captureConsole(async () => {
      for (const envStatus of [undefined, 403, 404]) {
        for (const code of ['42501', '42P01', '42883']) {
          for (const [label, errStatus] of badErrorStatuses) {
            const envelope: AnyEnvelope = {
              data: null,
              error: {
                code,
                status: errStatus,
                message: `${code} with error.status=${label}`,
              },
              ...(envStatus !== undefined ? { status: envStatus } : {}),
            };
            await assertAllEntrypointsReject(
              makeFixedEnvelopeClient(envelope),
              `env=${String(envStatus)} error.status=${label} code=${code}`
            );
            await assert.rejects(
              () =>
                getChainBranchCountsBatch(['highlands-coffee'], {
                  client: makeRelationsEnvelopeClient(envelope),
                }),
              RateDataUnavailableError,
              `item_relations must fail closed on env=${String(envStatus)} error.status=${label} code=${code}`
            );
          }
        }
      }
    });

    assert.equal(
      warns.filter((line) => line.includes('42501')).length,
      0,
      'outage error.status values must never trigger fail-open 42501 warnings'
    );
  });

  it('never misclassifies Error instances (with own or prototype outage status) as optional 42501 or missing schema', async () => {
    class OutageSubclassError extends Error {
      code = '42501';
      get status(): number {
        return 429;
      }
    }
    class MissingSchemaSubclassError extends Error {
      code = '42P01';
      get status(): number {
        return 503;
      }
    }
    class ThrowingStatusError extends Error {
      code = '42501';
      get status(): number {
        throw new Error('boom:error-subclass-status');
      }
    }
    class ThrowingCodeError extends Error {
      get code(): string {
        throw new Error('boom:error-subclass-code');
      }
    }

    const errorInstances: ReadonlyArray<readonly [string, Error]> = [
      [
        'Error with own 42501 + status 429',
        Object.assign(new Error('rate limited'), {
          code: '42501',
          status: 429,
        }),
      ],
      [
        'Error with own 42501 + status 503',
        Object.assign(new Error('upstream unavailable'), {
          code: '42501',
          status: 503,
        }),
      ],
      [
        'Error with own 42501 + status 0',
        Object.assign(new Error('network reset'), {
          code: '42501',
          status: 0,
        }),
      ],
      [
        'Error with own 42501 + status 205',
        Object.assign(new Error('reset content'), {
          code: '42501',
          status: 205,
        }),
      ],
      [
        'Error with own 42501 + status 403',
        Object.assign(new Error('permission denied'), {
          code: '42501',
          status: 403,
        }),
      ],
      ['OutageSubclassError (getter 429)', new OutageSubclassError('limited')],
      [
        'MissingSchemaSubclassError (getter 503)',
        new MissingSchemaSubclassError('unavailable'),
      ],
      ['ThrowingStatusError', new ThrowingStatusError('boom')],
      ['ThrowingCodeError', new ThrowingCodeError('boom')],
    ];

    const { warns } = await captureConsole(async () => {
      for (const [label, errObj] of errorInstances) {
        const envelope = { data: null, error: errObj, status: 403 };
        await assertAllEntrypointsReject(
          makeFixedEnvelopeClient(envelope),
          label
        );
        await assert.rejects(
          () =>
            getChainBranchCountsBatch(['highlands-coffee'], {
              client: makeRelationsEnvelopeClient(envelope),
            }),
          RateDataUnavailableError,
          `item_relations must fail closed on ${label}`
        );
      }
    });

    assert.equal(
      warns.filter((line) => line.includes('42501')).length,
      0,
      'Error instances must never trigger fail-open 42501 warnings'
    );
  });

  it('guards throwing getters on envelope/error fields, own __proto__, control chars in code, and non-plain envelopes', async () => {
    const makeThrowingStatusErr = (code: string) => {
      const err: Record<string, unknown> = { code, message: 'denied' };
      Object.defineProperty(err, 'status', {
        enumerable: true,
        get() {
          throw new Error('boom:error.status');
        },
      });
      return err;
    };

    const makeThrowingCodeErr = () => {
      const err: Record<string, unknown> = { status: 403, message: 'denied' };
      Object.defineProperty(err, 'code', {
        enumerable: true,
        get() {
          throw new Error('boom:error.code');
        },
      });
      return err;
    };

    const makeThrowingMessageErr = (code: string) => {
      const err: Record<string, unknown> = { code, status: 403 };
      Object.defineProperty(err, 'message', {
        enumerable: true,
        get() {
          throw new Error('boom:error.message');
        },
      });
      return err;
    };

    const ownProtoEnvelope: Record<string, unknown> = {
      data: [],
      error: null,
      status: 200,
    };
    Object.defineProperty(ownProtoEnvelope, '__proto__', {
      value: { polluted: true },
      enumerable: true,
    });

    const ownProtoError: Record<string, unknown> = {
      code: '42501',
      message: 'denied',
    };
    Object.defineProperty(ownProtoError, '__proto__', {
      value: { polluted: true },
      enumerable: true,
    });

    const throwingStatusEnvelope: Record<string, unknown> = {
      data: [],
      error: null,
    };
    Object.defineProperty(throwingStatusEnvelope, 'status', {
      enumerable: true,
      get() {
        throw new Error('boom:envelope.status');
      },
    });

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const hostileProxyEnvelope = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          throw new Error(`boom:proxy.get.${String(prop)}`);
        },
        getPrototypeOf() {
          throw new Error('boom:proxy.getPrototypeOf');
        },
        ownKeys() {
          throw new Error('boom:proxy.ownKeys');
        },
      }
    );

    class NonPlainEnvelope {
      data = [];
      error = null;
      status = 200;
    }

    const hostileEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
      [
        'throwing error.status with 42501',
        { data: null, error: makeThrowingStatusErr('42501'), status: 403 },
      ],
      [
        'throwing error.status with 42P01',
        { data: null, error: makeThrowingStatusErr('42P01'), status: 404 },
      ],
      [
        'throwing error.code',
        { data: null, error: makeThrowingCodeErr(), status: 403 },
      ],
      [
        'throwing error.message with 42501',
        { data: null, error: makeThrowingMessageErr('42501'), status: 403 },
      ],
      ['throwing envelope.status', throwingStatusEnvelope],
      ['own __proto__ on envelope', ownProtoEnvelope],
      [
        'own __proto__ on 42501 error',
        { data: null, error: ownProtoError, status: 403 },
      ],
      [
        'revoked Proxy error payload',
        { data: null, error: revoked.proxy, status: 403 },
      ],
      [
        'control char in 42501 code',
        {
          data: null,
          error: { code: '42501\n', message: 'denied' },
          status: 403,
        },
      ],
      [
        'control char in 42P01 code',
        {
          data: null,
          error: { code: '42P01\r', message: 'missing' },
          status: 404,
        },
      ],
      [
        'lone surrogate in 42501 code',
        {
          data: null,
          error: { code: '42501\uD800', message: 'denied' },
          status: 403,
        },
      ],
      ['NonPlainEnvelope class instance', new NonPlainEnvelope()],
      ['Date envelope', Object.assign(new Date(), { data: [], error: null })],
      ['hostile throwing Proxy envelope', hostileProxyEnvelope],
      ['empty envelope', {}],
      ['missing data without error', { status: 200 }],
    ];

    const { warns } = await captureConsole(async () => {
      for (const [label, envelope] of hostileEnvelopes) {
        await assertAllEntrypointsReject(
          makeFixedEnvelopeClient(envelope),
          label
        );
        await assert.rejects(
          () =>
            getChainBranchCountsBatch(['highlands-coffee'], {
              client: makeRelationsEnvelopeClient(envelope),
            }),
          RateDataUnavailableError,
          `item_relations must fail closed on ${label}`
        );
      }
    });

    assert.equal(
      warns.filter((line) => line.includes('42501')).length,
      0,
      'hostile error envelopes must never trigger fail-open 42501 warnings'
    );
  });

  it('preserves fail-open on legitimate actionable 42501 (optional RPCs/relations) and 42P01/42883, ignoring Object.prototype.status', async () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const prevStatus = Object.getOwnPropertyDescriptor(objProto, 'status');
    const prevCode = Object.getOwnPropertyDescriptor(objProto, 'code');

    try {
      Object.defineProperty(objProto, 'status', {
        value: 503,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'code', {
        value: '42501',
        writable: true,
        configurable: true,
      });

      const valid42501Client = makeRelationsEnvelopeClient({
        data: null,
        error: {
          code: ' 42501 ',
          status: '403',
          message: 'permission denied',
        },
        status: 403,
      });

      const { warns } = await captureConsole(async () => {
        assert.deepEqual(
          await getChainBranches(CHAIN_UUID, undefined, {
            client: valid42501Client,
          }),
          EMPTY_CHAIN_BRANCHES_PAYLOAD
        );
        assert.deepEqual(
          await getPlaceLocationFacets('cafes', null, {
            client: valid42501Client,
          }),
          EMPTY_PLACE_LOCATION_FACETS
        );
        assert.deepEqual(
          await getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', null, {
            client: valid42501Client,
          }),
          []
        );
        assert.deepEqual(
          await getChainSectorFacets({ client: valid42501Client }),
          []
        );
        assert.deepEqual(
          await getChainItemIdsBySector('cafes', { client: valid42501Client }),
          []
        );
        const counts = await getChainBranchCountsBatch(['highlands-coffee'], {
          client: valid42501Client,
        });
        assert.equal(Object.getPrototypeOf(counts), null);
        assert.deepEqual(Object.keys(counts), []);
      });

      assert.equal(
        warns.filter((line) => line.includes('42501')).length,
        6,
        'all 6 optional 42501 readers should emit a warning when degrading'
      );

      // Legitimate missing-schema 42883 / 42P01 still degrades cleanly even with polluted Object.prototype.status=503
      const missingSchemaClient = makeFixedEnvelopeClient({
        data: null,
        error: {
          code: '42P01',
          status: 404,
          message: 'relation does not exist',
        },
        status: 404,
      });
      assert.deepEqual(
        await getChainBranches(CHAIN_UUID, undefined, {
          client: missingSchemaClient,
        }),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.equal(
        await resolvePublishedChainItemBySlug('highlands-coffee', {
          client: missingSchemaClient,
        }),
        null
      );

      // Core table 42501 still fails closed
      const core42501Client = makeFixedEnvelopeClient({
        data: null,
        error: { code: '42501', status: 403, message: 'permission denied' },
        status: 403,
      });
      await assert.rejects(
        () =>
          resolvePublishedChainItemBySlug('highlands-coffee', {
            client: core42501Client,
          }),
        RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          getChainBranchCountsBatch(['highlands-coffee'], {
            client: core42501Client,
          }),
        RateDataUnavailableError
      );
    } finally {
      if (prevStatus) {
        Object.defineProperty(objProto, 'status', prevStatus);
      } else {
        delete objProto.status;
      }
      if (prevCode) {
        Object.defineProperty(objProto, 'code', prevCode);
      } else {
        delete objProto.code;
      }
    }
  });

  it('fails closed in getChainBranchCountsBatch when pagination hits BRANCH_REL_MAX_PAGES (20) with a full final page', async () => {
    let relationPagesFetched = 0;
    let sourceVerifyCalled = false;

    const makeCappedClient = (
      pagesToFill: number,
      finalPageLength: number
    ): ChainBranchesClient => ({
      rpc: async () => ({ data: null, error: null }),
      from: (table) =>
        makeQuery(async ({ filters, range }) => {
          if (table === 'categories') {
            return { data: { id: CHAINS_CAT_UUID }, error: null, status: 200 };
          }
          if (table === 'items') {
            if (Array.isArray(filters.id)) {
              sourceVerifyCalled = true;
              return {
                data: (filters.id as string[]).map((id) => ({ id })),
                error: null,
                status: 200,
              };
            }
            return {
              data: [{ id: CHAIN_UUID, slug: 'highlands-coffee' }],
              error: null,
              status: 200,
            };
          }
          relationPagesFetched += 1;
          const from = range?.from ?? 0;
          const pageIndex = Math.floor(from / 1000);
          const count = pageIndex < pagesToFill - 1 ? 1000 : finalPageLength;
          const rows = Array.from({ length: count }, (_, idx) => ({
            target_item_id: CHAIN_UUID,
            source_item_id: makeUuidForIndex(from + idx),
          }));
          return { data: rows, error: null, status: 206 };
        }, table),
    });

    // 1. 20 full pages of 1000 rows (hits BRANCH_REL_MAX_PAGES without a short final page) -> fail closed!
    await captureConsole(async () => {
      relationPagesFetched = 0;
      sourceVerifyCalled = false;
      await assert.rejects(
        () =>
          getChainBranchCountsBatch(['highlands-coffee'], {
            client: makeCappedClient(20, 1000),
          }),
        RateDataUnavailableError
      );
      assert.equal(relationPagesFetched, 20);
      assert.equal(
        sourceVerifyCalled,
        false,
        'must abort before source verification when relation pagination overflows'
      );

      // 2. Oversized final page (>1000 rows on page 20) -> fail closed!
      relationPagesFetched = 0;
      await assert.rejects(
        () =>
          getChainBranchCountsBatch(['highlands-coffee'], {
            client: makeCappedClient(20, 1005),
          }),
        RateDataUnavailableError
      );
      assert.equal(relationPagesFetched, 20);

      // 3. Outage status (205/429) on page 2 -> fail closed!
      let pageCalls = 0;
      const page2OutageClient: ChainBranchesClient = {
        rpc: async () => ({ data: null, error: null }),
        from: (table) =>
          makeQuery(async () => {
            if (table === 'categories') {
              return {
                data: { id: CHAINS_CAT_UUID },
                error: null,
                status: 200,
              };
            }
            if (table === 'items') {
              return {
                data: [{ id: CHAIN_UUID, slug: 'highlands-coffee' }],
                error: null,
                status: 200,
              };
            }
            pageCalls += 1;
            if (pageCalls === 1) {
              return {
                data: Array.from({ length: 1000 }, (_, idx) => ({
                  target_item_id: CHAIN_UUID,
                  source_item_id: makeUuidForIndex(idx),
                })),
                error: null,
                status: 206,
              };
            }
            return { data: [], error: null, status: 205 };
          }, table),
      };
      await assert.rejects(
        () =>
          getChainBranchCountsBatch(['highlands-coffee'], {
            client: page2OutageClient,
          }),
        RateDataUnavailableError
      );
      assert.equal(pageCalls, 2);
    });

    // 4. Boundary success: 19 full pages + 999 rows on page 20 (19,999 total) succeeds!
    relationPagesFetched = 0;
    sourceVerifyCalled = false;
    const nearCapCounts = await getChainBranchCountsBatch(
      ['highlands-coffee'],
      { client: makeCappedClient(20, 999) }
    );
    assert.equal(relationPagesFetched, 20);
    assert.equal(sourceVerifyCalled, true);
    assert.equal(nearCapCounts['highlands-coffee'], 19_999);

    // 5. Boundary success: 1 full page of 1000 rows + empty page 2 (exact 1000 total) succeeds!
    relationPagesFetched = 0;
    const exact1000Counts = await getChainBranchCountsBatch(
      ['highlands-coffee'],
      { client: makeCappedClient(2, 0) }
    );
    assert.equal(relationPagesFetched, 2);
    assert.equal(exact1000Counts['highlands-coffee'], 1000);
  });

  it('fails closed when a later chunk in multi-chunk getChainBranchCountsBatch hits the page cap', async () => {
    const slugs = Array.from({ length: 22 }, (_, idx) => `chain-${idx + 1}`);
    const chainIdBySlug = new Map(
      slugs.map((slug, idx) => [slug, makeUuidForIndex(100_000 + idx)])
    );
    const chunk2TargetId = chainIdBySlug.get('chain-21')!;

    const multiChunkClient: ChainBranchesClient = {
      rpc: async () => ({ data: null, error: null }),
      from: (table) =>
        makeQuery(async ({ filters, range }) => {
          if (table === 'categories') {
            return { data: { id: CHAINS_CAT_UUID }, error: null, status: 200 };
          }
          if (table === 'items') {
            const requestedSlugs = (filters.slug as string[]) ?? [];
            return {
              data: requestedSlugs.map((slug) => ({
                id: chainIdBySlug.get(slug),
                slug,
              })),
              error: null,
              status: 200,
            };
          }
          const targets = (filters.target_item_id as string[]) ?? [];
          if (!targets.includes(chunk2TargetId)) {
            return {
              data: [
                {
                  target_item_id: targets[0],
                  source_item_id: BRANCH_UUID_1,
                },
              ],
              error: null,
              status: 206,
            };
          }
          const from = range?.from ?? 0;
          return {
            data: Array.from({ length: 1000 }, (_, idx) => ({
              target_item_id: chunk2TargetId,
              source_item_id: makeUuidForIndex(from + idx),
            })),
            error: null,
            status: 206,
          };
        }, table),
    };

    await captureConsole(async () => {
      await assert.rejects(
        () => getChainBranchCountsBatch(slugs, { client: multiChunkClient }),
        RateDataUnavailableError
      );
    });
  });

  it('preserves clean normalization of non-plain row objects inside valid HTTP 200 envelopes', async () => {
    class NonPlainRow {
      id = CHAIN_UUID;
      slug = 'highlands-coffee';
      name = 'Highlands Coffee';
      category_id = CHAINS_CAT_UUID;
      total = 5;
      branches = [];
    }
    const rowInstance = new NonPlainRow();

    assert.deepEqual(
      normalizeChainBranchesPayload(rowInstance),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );

    const resolveClient: ChainBranchesClient = {
      rpc: async () => ({ data: rowInstance, error: null, status: 200 }),
      from: (table) =>
        makeQuery(
          async () =>
            table === 'categories'
              ? { data: [rowInstance], error: null, status: 200 }
              : { data: rowInstance, error: null, status: 200 },
          table
        ),
    };
    assert.deepEqual(
      await getChainBranches(CHAIN_UUID, undefined, { client: resolveClient }),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );
    assert.equal(
      await resolvePublishedChainItemBySlug('highlands-coffee', {
        client: resolveClient,
      }),
      null
    );

    const countsClient: ChainBranchesClient = {
      rpc: async () => ({ data: null, error: null, status: 200 }),
      from: (table) =>
        makeQuery(
          async () =>
            table === 'categories'
              ? { data: rowInstance, error: null, status: 200 }
              : { data: [rowInstance], error: null, status: 200 },
          table
        ),
    };
    const counts = await getChainBranchCountsBatch(['highlands-coffee'], {
      client: countsClient,
    });
    assert.equal(Object.getPrototypeOf(counts), null);
    assert.equal(Object.keys(counts).length, 0);
  });
});
