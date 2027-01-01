import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';
import type { PlacePhotosAdminClient } from '../place-photos';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type IsrGuardsModule = typeof import('@/lib/isr-guards');
type PlacePhotosModule = typeof import('../place-photos');
type BusinessClaimModule = typeof import('../business-claim');

let rateApi!: RateApiModule;
let isrGuards!: IsrGuardsModule;
let placePhotos!: PlacePhotosModule;
let businessClaim!: BusinessClaimModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  isrGuards = await import('@/lib/isr-guards');
  placePhotos = await import('../place-photos');
  businessClaim = await import('../business-claim');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  placePhotos.resetPlacePhotosTestOverrides();
});

const MERCHANT_ID = '53615361-5361-4361-8361-536153615361';
const CLAIM_ID = '71487148-7148-4148-8148-714871487148';
const OTHER_CLAIM_ID = '99999999-9999-4999-8999-999999999999';

const REAL_BUSINESS_CLAIM_COLUMNS = new Set([
  'id',
  'item_id',
  'merchant_id',
  'claimant_user_id',
  'business_email',
  'verification_method',
  'verification_token_hash',
  'status',
  'verified_at',
  'revoked_at',
  'reviewed_by',
  'metadata',
  'created_at',
  'updated_at',
  'business_id',
]);

const FORBIDDEN_PII_CLAIM_COLUMNS = new Set([
  'business_email',
  'verification_token_hash',
  'claimant_user_id',
  'metadata',
  'reviewed_by',
]);

const REAL_BUSINESS_SUBSCRIPTION_COLUMNS = new Set([
  'id',
  'item_id',
  'claim_id',
  'tier',
  'status',
  'verified_badge',
  'current_period_start',
  'current_period_end',
  'updated_at',
]);

const ALLOWED_SUB_STATUS_FILTERS = new Set([
  'active',
  'past_due',
  'canceled',
  'expired',
]);

function assertSchemaCompliantQuery(
  table: string,
  op: string,
  colOrCols: string | string[],
  value?: unknown
): void {
  if (table === 'business_subscriptions') {
    if (op === 'select') {
      const cols = String(colOrCols)
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      for (const col of cols) {
        if (col === 'plan_tier') {
          throw new Error(
            'Schema violation: business_subscriptions has no plan_tier column'
          );
        }
        if (col === 'merchant_id') {
          throw new Error(
            'Schema violation: business_subscriptions has no merchant_id column'
          );
        }
        assert.ok(
          REAL_BUSINESS_SUBSCRIPTION_COLUMNS.has(col),
          `Schema violation: unknown business_subscriptions column "${col}"`
        );
      }
      return;
    }
    const col = String(colOrCols);
    if (col === 'merchant_id' || col === 'plan_tier') {
      throw new Error(
        `Schema violation: business_subscriptions has no "${col}" column`
      );
    }
    assert.ok(
      REAL_BUSINESS_SUBSCRIPTION_COLUMNS.has(col),
      `Schema violation: unknown business_subscriptions filter column "${col}"`
    );
    if (col === 'status') {
      const vals = Array.isArray(value) ? value : [value];
      for (const v of vals) {
        if (v === 'verified' || v === 'trialing') {
          throw new Error(
            `Schema violation: business_subscriptions.status cannot be "${String(v)}"`
          );
        }
        assert.ok(
          typeof v === 'string' && ALLOWED_SUB_STATUS_FILTERS.has(v),
          `Schema violation: invalid business_subscriptions.status "${String(v)}"`
        );
      }
    }
    return;
  }

  if (table === 'business_claims') {
    if (op === 'select') {
      const cols = String(colOrCols)
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      for (const col of cols) {
        assert.ok(
          REAL_BUSINESS_CLAIM_COLUMNS.has(col),
          `Schema violation: unknown business_claims column "${col}"`
        );
        assert.ok(
          !FORBIDDEN_PII_CLAIM_COLUMNS.has(col),
          `Privacy violation: business_claims query must not select PII column "${col}"`
        );
      }
      return;
    }
    const col = String(colOrCols);
    assert.ok(
      REAL_BUSINESS_CLAIM_COLUMNS.has(col),
      `Schema violation: unknown business_claims filter column "${col}"`
    );
    return;
  }

  throw new Error(`Unexpected table queried: "${table}"`);
}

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

async function withSupabaseEnvConfigured(
  fn: () => Promise<void>
): Promise<void> {
  if (isrGuards.isSupabaseEnvConfigured()) {
    await fn();
    return;
  }
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  try {
    await fn();
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
}

function captureConsoleWarnings(fn: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const capture = (...args: unknown[]) => {
    const line = args.map((a) => String(a)).join(' ');
    if (line.includes('"level":"warn"')) {
      warnings.push(line);
    }
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  return fn()
    .finally(() => {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    })
    .then(() => warnings);
}

interface QueryLog {
  table: string;
  selectCols: string;
  eqs: Array<[string, unknown]>;
  ins: Array<[string, unknown[]]>;
  isFilters: Array<[string, unknown]>;
  orders: Array<[string, { ascending?: boolean; nullsFirst?: boolean }?]>;
  limitValue: number | null;
}

function makeSchemaClient(
  resultFactory: (q: QueryLog) => unknown,
  onQuery?: (q: QueryLog) => void
): RateSchemaClient {
  return {
    from(table: string) {
      const q: QueryLog = {
        table,
        selectCols: '',
        eqs: [],
        ins: [],
        isFilters: [],
        orders: [],
        limitValue: null,
      };
      const chain = {
        select(cols: string) {
          assertSchemaCompliantQuery(table, 'select', cols);
          q.selectCols = cols;
          return chain;
        },
        eq(col: string, val: unknown) {
          assertSchemaCompliantQuery(table, 'eq', col, val);
          q.eqs.push([col, val]);
          return chain;
        },
        in(col: string, vals: unknown[]) {
          assertSchemaCompliantQuery(table, 'in', col, vals);
          q.ins.push([col, vals]);
          return chain;
        },
        is(col: string, val: unknown) {
          assertSchemaCompliantQuery(table, 'is', col, val);
          q.isFilters.push([col, val]);
          return chain;
        },
        order(
          col: string,
          opts?: { ascending?: boolean; nullsFirst?: boolean }
        ) {
          assertSchemaCompliantQuery(table, 'order', col);
          q.orders.push([col, opts]);
          return chain;
        },
        limit(n: number) {
          q.limitValue = n;
          onQuery?.(q);
          return Promise.resolve(resultFactory(q));
        },
      };
      return chain;
    },
  } as unknown as RateSchemaClient;
}

function makeRootAdminClient(
  rateSchemaClient: RateSchemaClient
): PlacePhotosAdminClient {
  return {
    schema(schemaName: string) {
      assert.equal(schemaName, 'rate');
      return rateSchemaClient;
    },
  } as unknown as PlacePhotosAdminClient;
}

function makeValidClaimRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CLAIM_ID,
    status: 'verified',
    verified_at: '2026-12-25T12:00:00Z',
    updated_at: '2026-12-26T00:00:00Z',
    ...overrides,
  };
}

function makeValidSubRow(overrides: Record<string, unknown> = {}) {
  return {
    claim_id: CLAIM_ID,
    tier: 'pro',
    status: 'active',
    verified_badge: true,
    updated_at: '2026-12-26T00:00:00Z',
    ...overrides,
  };
}

function makeThrowingPropObj(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} threw`);
    },
  });
  return obj;
}

function makeOwnProtoRecord(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

describe('Wave 147 / DOS/Rate#7148: business-claim real-schema lookup, privacy, and envelope hardening', () => {
  describe('1. Real Production schema lookup and claim states', () => {
    it('resolves verified merchant claim + active subscription using real columns and zero PII', async () => {
      const queries: QueryLog[] = [];
      const adminClient = makeSchemaClient(
        () => ({ data: [makeValidClaimRow()], error: null, status: 200 }),
        (q) => queries.push(q)
      );
      const client = makeSchemaClient(
        () => ({ data: [makeValidSubRow()], error: null, status: 200 }),
        (q) => queries.push(q)
      );

      const res = await businessClaim.readMerchantBusinessClaimUncached(
        MERCHANT_ID,
        { adminClient, client }
      );
      assert.deepEqual(res, {
        claimed: true,
        tier: 'pro',
        updatedAt: '2026-12-26T00:00:00Z',
      });
      assert.equal(queries.length, 2);
      assert.equal(queries[0]!.table, 'business_claims');
      assert.equal(
        queries[0]!.selectCols,
        'id, status, verified_at, updated_at'
      );
      assert.deepEqual(queries[0]!.eqs, [
        ['merchant_id', MERCHANT_ID],
        ['status', 'verified'],
      ]);
      assert.deepEqual(queries[0]!.isFilters, [['revoked_at', null]]);
      assert.deepEqual(queries[0]!.orders, [
        ['verified_at', { ascending: false, nullsFirst: false }],
        ['updated_at', { ascending: false, nullsFirst: false }],
        ['id', { ascending: true }],
      ]);
      assert.equal(queries[0]!.limitValue, 20);

      assert.equal(queries[1]!.table, 'business_subscriptions');
      assert.equal(
        queries[1]!.selectCols,
        'claim_id, tier, status, verified_badge, updated_at'
      );
      assert.deepEqual(queries[1]!.ins, [['claim_id', [CLAIM_ID]]]);
      assert.deepEqual(queries[1]!.eqs, [['status', 'active']]);
      assert.equal(queries[1]!.limitValue, 100);
    });

    it('deterministically picks the highest active tier across multiple verified claims (enterprise > pro > free > null)', async () => {
      const THIRD_CLAIM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const claimQueries: QueryLog[] = [];
      const subQueries: QueryLog[] = [];

      // Case 1: newest claim has no subscription, older sibling has pro -> pro wins
      const adminTwoClaims = makeSchemaClient(
        () => ({
          data: [
            makeValidClaimRow({
              id: CLAIM_ID,
              verified_at: '2026-12-28T00:00:00Z',
            }),
            makeValidClaimRow({
              id: OTHER_CLAIM_ID,
              verified_at: '2026-12-20T00:00:00Z',
            }),
          ],
          error: null,
          status: 200,
        }),
        (q) => claimQueries.push(q)
      );
      const clientProSibling = makeSchemaClient(
        () => ({
          data: [
            makeValidSubRow({
              claim_id: OTHER_CLAIM_ID,
              tier: 'pro',
              updated_at: '2026-12-21T00:00:00Z',
            }),
          ],
          error: null,
          status: 200,
        }),
        (q) => subQueries.push(q)
      );
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient: adminTwoClaims,
          client: clientProSibling,
        }),
        {
          claimed: true,
          tier: 'pro',
          updatedAt: '2026-12-21T00:00:00Z',
        }
      );
      assert.deepEqual(subQueries[0]!.ins, [
        ['claim_id', [CLAIM_ID, OTHER_CLAIM_ID]],
      ]);

      // Case 2: pro sibling loses to enterprise sibling even when pro is newer
      const adminThreeClaims = makeSchemaClient(() => ({
        data: [
          makeValidClaimRow({ id: CLAIM_ID }),
          makeValidClaimRow({ id: OTHER_CLAIM_ID }),
          makeValidClaimRow({ id: THIRD_CLAIM_ID }),
        ],
        error: null,
        status: 200,
      }));
      const clientMixedTiers = makeSchemaClient(() => ({
        data: [
          makeValidSubRow({
            claim_id: CLAIM_ID,
            tier: null,
            updated_at: '2026-12-30T00:00:00Z',
          }),
          makeValidSubRow({
            claim_id: OTHER_CLAIM_ID,
            tier: 'free',
            updated_at: '2026-12-29T00:00:00Z',
          }),
          makeValidSubRow({
            claim_id: THIRD_CLAIM_ID,
            tier: 'enterprise',
            updated_at: '2026-12-15T00:00:00Z',
          }),
          makeValidSubRow({
            claim_id: CLAIM_ID,
            tier: 'pro',
            updated_at: '2026-12-28T00:00:00Z',
          }),
        ],
        error: null,
        status: 200,
      }));
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient: adminThreeClaims,
          client: clientMixedTiers,
        }),
        {
          claimed: true,
          tier: 'enterprise',
          updatedAt: '2026-12-15T00:00:00Z',
        }
      );

      // Case 3: tie on tier breaks deterministically on latest updated_at, then claim_id asc
      const clientTieUpdatedAt = makeSchemaClient(() => ({
        data: [
          makeValidSubRow({
            claim_id: CLAIM_ID,
            tier: 'pro',
            updated_at: '2026-12-24T00:00:00Z',
          }),
          makeValidSubRow({
            claim_id: OTHER_CLAIM_ID,
            tier: 'pro',
            updated_at: '2026-12-27T00:00:00Z',
          }),
        ],
        error: null,
        status: 200,
      }));
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient: adminTwoClaims,
          client: clientTieUpdatedAt,
        }),
        {
          claimed: true,
          tier: 'pro',
          updatedAt: '2026-12-27T00:00:00Z',
        }
      );

      // Case 4: full tie on tier and updated_at selects lowest claim_id asc (fallback updatedAt verified)
      const adminEqualClaimTimes = makeSchemaClient(() => ({
        data: [
          makeValidClaimRow({
            id: OTHER_CLAIM_ID,
            verified_at: '2026-12-25T00:00:00Z',
          }),
          makeValidClaimRow({
            id: CLAIM_ID,
            verified_at: '2026-12-25T00:00:00Z',
          }),
        ],
        error: null,
        status: 200,
      }));
      const clientEqualSubs = makeSchemaClient(() => ({
        data: [
          makeValidSubRow({
            claim_id: OTHER_CLAIM_ID,
            tier: 'pro',
            updated_at: null,
          }),
          makeValidSubRow({
            claim_id: CLAIM_ID,
            tier: 'pro',
            updated_at: null,
          }),
        ],
        error: null,
        status: 200,
      }));
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient: adminEqualClaimTimes,
          client: clientEqualSubs,
        }),
        {
          claimed: true,
          tier: 'pro',
          updatedAt: '2026-12-25T00:00:00Z',
        }
      );

      // Case 5: duplicate claim rows returned by business_claims are deduped in .in('claim_id', ...)
      const dupSubQueries: QueryLog[] = [];
      const adminDupClaims = makeSchemaClient(() => ({
        data: [
          makeValidClaimRow({ id: CLAIM_ID }),
          makeValidClaimRow({ id: CLAIM_ID.toUpperCase() }),
        ],
        error: null,
        status: 200,
      }));
      await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
        adminClient: adminDupClaims,
        client: makeSchemaClient(
          () => ({ data: [], error: null, status: 200 }),
          (q) => dupSubQueries.push(q)
        ),
      });
      assert.deepEqual(dupSubQueries[0]!.ins, [['claim_id', [CLAIM_ID]]]);
      assert.equal(claimQueries[0]!.limitValue, 20);
    });

    it('returns null without querying business_subscriptions when merchant has no verified non-revoked claim', async () => {
      let subQueried = false;
      const adminClient = makeSchemaClient((q) => {
        // Simulate DB filtering out pending/rejected/revoked rows
        const rows = [
          {
            id: CLAIM_ID,
            merchant_id: MERCHANT_ID,
            status: 'pending',
            revoked_at: null,
          },
          {
            id: OTHER_CLAIM_ID,
            merchant_id: MERCHANT_ID,
            status: 'verified',
            revoked_at: '2026-12-27T00:00:00Z',
          },
        ].filter((row) => {
          const matchesEq = q.eqs.every(
            ([col, val]) => (row as Record<string, unknown>)[col] === val
          );
          const matchesIs = q.isFilters.every(
            ([col, val]) => (row as Record<string, unknown>)[col] === val
          );
          return matchesEq && matchesIs;
        });
        return { data: rows, error: null, status: 200 };
      });
      const client = makeSchemaClient(() => {
        subQueried = true;
        return { data: [makeValidSubRow()], error: null, status: 200 };
      });

      assert.equal(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient,
          client,
        }),
        null
      );
      assert.equal(subQueried, false);
    });

    it('returns verified claim with tier: null when no active subscription row exists yet', async () => {
      const adminClient = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));
      const client = makeSchemaClient(() => ({
        data: [],
        error: null,
        status: 200,
      }));

      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient,
          client,
        }),
        {
          claimed: true,
          tier: null,
          updatedAt: '2026-12-25T12:00:00Z',
        }
      );
    });
  });

  describe('2. parseEnvelopeHttpStatus', () => {
    it('classifies absent, transport_zero, valid HTTP codes, and rejects -0, control chars, surrogates, and overlong strings', () => {
      assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(undefined), {
        kind: 'absent',
        status: null,
      });

      for (const zero of [0, '0', ' 0 ', '   0   ']) {
        assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(zero), {
          kind: 'transport_zero',
          status: 0,
        });
      }

      for (const [input, expected] of [
        [100, 100],
        [200, 200],
        [206, 206],
        [304, 304],
        [429, 429],
        [503, 503],
        ['200', 200],
        [' 206 ', 206],
        [' 302 ', 302],
        ['599', 599],
      ] as const) {
        assert.deepEqual(businessClaim.parseEnvelopeHttpStatus(input), {
          kind: 'http',
          status: expected,
        });
      }

      const invalidInputs: unknown[] = [
        -0,
        '-0',
        null,
        true,
        false,
        {},
        [],
        Symbol('200'),
        200n,
        99,
        600,
        999,
        -200,
        200.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '',
        '   ',
        '+200',
        '0200',
        '000',
        '0xC8',
        '200.0',
        '200\n',
        '200\r',
        '200\t',
        '200\u0000',
        '\u001f200',
        '200\u007f',
        '\u00a0200',
        '200\u3000',
        '\ufeff200',
        '200\uD800',
        '\uDC00200',
        `${' '.repeat(17)}200`,
      ];
      for (const bad of invalidInputs) {
        assert.deepEqual(
          businessClaim.parseEnvelopeHttpStatus(bad),
          { kind: 'invalid', status: null },
          `expected invalid status for ${String(bad)}`
        );
      }
    });
  });

  describe('3. Strict HTTP status allowlist (200, 206, or omitted only)', () => {
    it('accepts only 200, 206, or omitted/undefined status and rejects 1xx, 201-205, 207+, 3xx, 4xx, 5xx, 0, -0, and invalid statuses', async () => {
      const validAdmin = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));

      for (const okStatus of [
        undefined,
        200,
        '200',
        ' 200 ',
        206,
        '206',
        ' 206 ',
      ]) {
        const emptyEnvelope =
          okStatus === undefined
            ? { data: [], error: null }
            : { data: [], error: null, status: okStatus };
        assert.equal(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: makeSchemaClient(() => emptyEnvelope),
            client: makeSchemaClient(() => emptyEnvelope),
          }),
          null
        );

        const rowEnvelope =
          okStatus === undefined
            ? { data: [makeValidSubRow()], error: null }
            : { data: [makeValidSubRow()], error: null, status: okStatus };
        assert.deepEqual(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: validAdmin,
            client: makeSchemaClient(() => rowEnvelope),
          }),
          {
            claimed: true,
            tier: 'pro',
            updatedAt: '2026-12-26T00:00:00Z',
          }
        );
      }

      const disallowedStatuses: unknown[] = [
        100,
        103,
        201,
        204,
        205,
        207,
        302,
        304,
        400,
        401,
        403,
        404,
        429,
        500,
        502,
        503,
        504,
        599,
        0,
        '0',
        -0,
        null,
        99,
        600,
        Number.NaN,
        200.5,
        '',
        '200\n',
        '200\uD800',
      ];

      for (const badStatus of disallowedStatuses) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: makeSchemaClient(() => ({
                data: [],
                error: null,
                status: badStatus,
              })),
              client: makeSchemaClient(() => ({
                data: [],
                error: null,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject business_claims status=${String(badStatus)}`
        );

        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client: makeSchemaClient(() => ({
                data: [makeValidSubRow()],
                error: null,
                status: badStatus,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject business_subscriptions status=${String(badStatus)}`
        );
      }
    });

    it('rejects own __proto__ envelopes and safely wraps hostile error objects into RateDataUnavailableError', async () => {
      const validAdmin = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));
      await assert.rejects(
        () =>
          businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: validAdmin,
            client: makeSchemaClient(() =>
              makeOwnProtoRecord({ data: [], error: null, status: 200 })
            ),
          }),
        rateApi.RateDataUnavailableError
      );

      const throwingErrorInstance = new Error('base');
      Object.defineProperty(throwingErrorInstance, 'message', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing Error.message');
        },
      });
      const hostileErrors: unknown[] = [
        'plain string failure',
        makeThrowingPropObj('message', { code: '57014' }),
        makeRevokedProxy(),
        makeOwnProtoRecord({ message: 'proto error' }),
        throwingErrorInstance,
        42,
        Symbol('err'),
      ];

      for (const hostileError of hostileErrors) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client: makeSchemaClient(() => ({
                data: null,
                error: hostileError,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError
        );
      }

      const nullProtoClaimEnv = Object.assign(Object.create(null), {
        data: [Object.assign(Object.create(null), makeValidClaimRow())],
        error: null,
        status: 200,
      });
      const nullProtoSubEnv = Object.assign(Object.create(null), {
        data: [Object.assign(Object.create(null), makeValidSubRow())],
        error: null,
        status: 200,
      });
      assert.deepEqual(
        await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
          adminClient: makeSchemaClient(() => nullProtoClaimEnv),
          client: makeSchemaClient(() => nullProtoSubEnv),
        }),
        {
          claimed: true,
          tier: 'pro',
          updatedAt: '2026-12-26T00:00:00Z',
        }
      );
    });
  });

  describe('4. Array shape and row field validation for real schema', () => {
    it('rejects sparse arrays, non-enumerable holes, extra rows, subclasses, own __proto__, and hostile array proxies', async () => {
      const validAdmin = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));
      class SubArray extends Array {}
      const subArr = new SubArray();
      subArr.push(makeValidSubRow());

      const nonEnumArr: unknown[] = [];
      Object.defineProperty(nonEnumArr, '0', {
        value: makeValidSubRow(),
        enumerable: false,
        configurable: true,
        writable: true,
      });

      const protoArr: unknown[] = [makeValidSubRow()];
      Object.defineProperty(protoArr, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const throwingRowGetterArr = new Proxy([makeValidSubRow()], {
        get(target, prop, receiver) {
          if (prop === '0') {
            throw new Error('row[0] getter threw');
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const badArrays: Array<[string, unknown]> = [
        ['sparse new Array(1)', new Array(1)],
        [
          'extra subscription rows (>100)',
          Array.from({ length: 101 }, () => makeValidSubRow()),
        ],
        ['array subclass', subArr],
        ['non-enumerable index 0', nonEnumArr],
        ['array with own __proto__', protoArr],
        ['throwing row[0] getter', throwingRowGetterArr],
        ['[undefined]', [undefined]],
        ['[null]', [null]],
        ['inherited prototype row', [Object.create(makeValidSubRow())]],
        ['row with own __proto__', [makeOwnProtoRecord(makeValidSubRow())]],
      ];

      for (const [label, badData] of badArrays) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client: makeSchemaClient(() => ({
                data: badData,
                error: null,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject ${label}`
        );
      }

      // Also reject >20 verified business_claims rows
      await assert.rejects(
        () =>
          businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: makeSchemaClient(() => ({
              data: Array.from({ length: 21 }, () => makeValidClaimRow()),
              error: null,
              status: 200,
            })),
            client: makeSchemaClient(() => ({
              data: [],
              error: null,
              status: 200,
            })),
          }),
        rateApi.RateDataUnavailableError,
        'must reject >20 business_claims rows'
      );
    });

    it('rejects unverified business_claims rows and invalid business_subscriptions statuses, tiers, claim_ids, and verified_badge values', async () => {
      const validClient = makeSchemaClient(() => ({
        data: [makeValidSubRow()],
        error: null,
        status: 200,
      }));
      const badClaimRows: Array<[string, unknown]> = [
        ['pending claim', makeValidClaimRow({ status: 'pending' })],
        ['rejected claim', makeValidClaimRow({ status: 'rejected' })],
        ['revoked claim', makeValidClaimRow({ status: 'revoked' })],
        ['missing id', { status: 'verified' }],
        ['non-uuid id', makeValidClaimRow({ id: 'not-a-uuid' })],
        [
          'throwing status getter',
          makeThrowingPropObj('status', makeValidClaimRow()),
        ],
      ];

      for (const [label, badRow] of badClaimRows) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: makeSchemaClient(() => ({
                data: [badRow],
                error: null,
                status: 200,
              })),
              client: validClient,
            }),
          rateApi.RateDataUnavailableError,
          `must reject claim row: ${label}`
        );
      }

      const validAdmin = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));
      const badSubRows: Array<[string, unknown]> = [
        ['empty row {}', {}],
        ['mismatched claim_id', makeValidSubRow({ claim_id: OTHER_CLAIM_ID })],
        ['non-uuid claim_id', makeValidSubRow({ claim_id: 'bad' })],
        [
          'verified status (not in CHECK)',
          makeValidSubRow({ status: 'verified' }),
        ],
        [
          'trialing status (not in CHECK)',
          makeValidSubRow({ status: 'trialing' }),
        ],
        ['canceled status', makeValidSubRow({ status: 'canceled' })],
        ['expired status', makeValidSubRow({ status: 'expired' })],
        ['past_due status', makeValidSubRow({ status: 'past_due' })],
        ['invalid tier starter', makeValidSubRow({ tier: 'starter' })],
        ['numeric tier', makeValidSubRow({ tier: 123 })],
        ['empty string tier', makeValidSubRow({ tier: '' })],
        ['control char tier', makeValidSubRow({ tier: 'pro\u0000' })],
        ['unsafe key tier __proto__', makeValidSubRow({ tier: '__proto__' })],
        [
          'throwing tier getter',
          makeThrowingPropObj('tier', makeValidSubRow()),
        ],
        ['string verified_badge', makeValidSubRow({ verified_badge: 'true' })],
        ['numeric updated_at', makeValidSubRow({ updated_at: 1700000000 })],
        [
          'lone surrogate updated_at',
          makeValidSubRow({ updated_at: '2026-12-26\uD800' }),
        ],
      ];

      for (const [label, badRow] of badSubRows) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client: makeSchemaClient(() => ({
                data: [badRow],
                error: null,
                status: 200,
              })),
            }),
          rateApi.RateDataUnavailableError,
          `must reject subscription row: ${label}`
        );
      }

      for (const tier of ['free', 'pro', 'enterprise'] as const) {
        assert.deepEqual(
          await businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: validAdmin,
            client: makeSchemaClient(() => ({
              data: [makeValidSubRow({ tier, verified_badge: true })],
              error: null,
              status: 206,
            })),
          }),
          {
            claimed: true,
            tier,
            updatedAt: '2026-12-26T00:00:00Z',
          }
        );
      }
    });
  });

  describe('5. Client callability and sync/async chain error wrapping', () => {
    it('wraps missing/non-callable methods and sync/async failures into RateDataUnavailableError', async () => {
      for (const badDeps of [
        null,
        [],
        makeRevokedProxy(),
        makeThrowingPropObj('client'),
        makeThrowingPropObj('adminClient'),
        makeOwnProtoRecord({}),
      ]) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(
              MERCHANT_ID,
              badDeps as never
            ),
          rateApi.RateDataUnavailableError
        );
      }

      const validAdmin = makeSchemaClient(() => ({
        data: [makeValidClaimRow()],
        error: null,
        status: 200,
      }));
      const hostileClients: Array<[string, unknown]> = [
        ['client: null', null],
        ['client: empty object', {}],
        ['client.from not callable', { from: 'not-a-function' }],
        [
          'sync throw in .from()',
          {
            from() {
              throw new TypeError('sync from');
            },
          },
        ],
        [
          'rejected promise from .limit()',
          {
            from() {
              return {
                select() {
                  return {
                    eq() {
                      return {
                        eq() {
                          return {
                            limit() {
                              return Promise.reject(new Error('network reset'));
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          },
        ],
      ];

      for (const [label, client] of hostileClients) {
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client,
            }),
          rateApi.RateDataUnavailableError,
          `must wrap ${label} into RateDataUnavailableError`
        );
      }
    });
  });

  describe('6. Data Cache anti-poisoning and structured warning logs (1800s revalidate)', () => {
    it('fails open with structured warn and without poisoning Data Cache on missing admin client, DB errors, or invalid envelopes, then recovers on 200', async () => {
      await withSupabaseEnvConfigured(async () => {
        await withStubIncrementalCache(async (trace) => {
          // 1. Missing privileged client fails open with warning, without caching
          placePhotos.setPlacePhotosTestOverrides({ adminClient: null });
          rateApi.setRateClientForTests(
            makeSchemaClient(() => ({
              data: [makeValidSubRow()],
              error: null,
              status: 200,
            }))
          );
          const missingAdminWarnings = await captureConsoleWarnings(
            async () => {
              const res =
                await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
              assert.equal(res, null);
            }
          );
          assert.equal(trace.sets.length, 0);
          assert.ok(missingAdminWarnings.length >= 1);
          assert.ok(
            missingAdminWarnings.some(
              (w) =>
                w.includes('server.business-claim') && w.includes(MERCHANT_ID)
            )
          );

          // 2. DB errors on business_claims or business_subscriptions fail open with warning, without caching
          placePhotos.setPlacePhotosTestOverrides({
            adminClient: makeRootAdminClient(
              makeSchemaClient(() => ({
                data: null,
                error: {
                  message: 'permission denied for table business_claims',
                },
                status: 403,
              }))
            ),
          });
          const claimErrWarnings = await captureConsoleWarnings(async () => {
            const res =
              await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
            assert.equal(res, null);
          });
          assert.equal(trace.sets.length, 0);
          assert.ok(
            claimErrWarnings.some(
              (w) =>
                w.includes('server.business-claim') && w.includes(MERCHANT_ID)
            )
          );

          // 3. Subscription poisoning errors fail open with warning, without caching
          placePhotos.setPlacePhotosTestOverrides({
            adminClient: makeRootAdminClient(
              makeSchemaClient(() => ({
                data: [makeValidClaimRow()],
                error: null,
                status: 200,
              }))
            ),
          });
          const poisoningSubClients: Array<[string, RateSchemaClient]> = [
            [
              'HTTP 100',
              makeSchemaClient(() => ({ data: [], error: null, status: 100 })),
            ],
            [
              'HTTP 204',
              makeSchemaClient(() => ({ data: [], error: null, status: 204 })),
            ],
            [
              'HTTP 304',
              makeSchemaClient(() => ({ data: [], error: null, status: 304 })),
            ],
            [
              'corrupted tier',
              makeSchemaClient(() => ({
                data: [makeValidSubRow({ tier: 'starter' })],
                error: null,
                status: 200,
              })),
            ],
            [
              'throwing tier getter',
              makeSchemaClient(() => ({
                data: [makeThrowingPropObj('tier', makeValidSubRow())],
                error: null,
                status: 200,
              })),
            ],
          ];
          for (const [label, client] of poisoningSubClients) {
            rateApi.setRateClientForTests(client);
            const subWarnings = await captureConsoleWarnings(async () => {
              const result =
                await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
              assert.equal(result, null, `${label} must fail open as null`);
            });
            assert.equal(
              trace.sets.length,
              0,
              `${label} must never populate rate-merchant-business-claim Data Cache`
            );
            assert.ok(
              subWarnings.some((w) => w.includes('server.business-claim')),
              `${label} must log a structured warning`
            );
          }

          // 4. Healthy 200 recovers cleanly and caches exactly once
          rateApi.setRateClientForTests(
            makeSchemaClient(() => ({
              data: [makeValidSubRow({ tier: 'enterprise' })],
              error: null,
              status: 200,
            }))
          );
          const recovered =
            await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
          assert.deepEqual(recovered, {
            claimed: true,
            tier: 'enterprise',
            updatedAt: '2026-12-26T00:00:00Z',
          });
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });
});
