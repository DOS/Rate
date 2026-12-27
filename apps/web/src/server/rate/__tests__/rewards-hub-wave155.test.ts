import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_QUEST_CATALOG,
  DEFAULT_REWARD_EPOCH,
} from '@/lib/rewards-hub-shared';
import {
  extractPlainRows,
  getRewardsHubSummary,
  isMissingRelationError,
  normalizeRewardsQueryResponse,
  parseEnvelopeHttpStatus,
  safeReadOwnObjectProp,
  type RewardsQueryBuilder,
  type RewardsQueryResult,
  type RewardsSchemaReader,
} from '../rewards-hub';

const VALID_USER_UUID = '11111111-2222-4333-8444-555555555555';

function makeMockReader(
  handler: (table: string) => Promise<unknown> | unknown
): RewardsSchemaReader {
  return {
    from(table: string): RewardsQueryBuilder {
      const builder: RewardsQueryBuilder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => Promise.resolve(handler(table) as RewardsQueryResult),
      };
      return builder;
    },
  };
}

function makeHealthyPublicReader(): RewardsSchemaReader {
  return makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: [
          {
            id: 'ep-51',
            epoch_key: '2026-W51',
            cap_rate: 75000,
            distributed_rate: 12000,
            status: 'open',
            starts_at: '2026-12-07T00:00:00Z',
            ends_at: '2026-12-14T00:00:00Z',
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (table === 'quest_definitions') {
      return {
        data: [
          {
            code: 'weekly_verified_review',
            cadence: 'weekly',
            title_en: 'Publish 1 verified-purchase review',
            target_count: 1,
            xp_reward: 120,
            is_active: true,
          },
        ],
        error: null,
        status: 200,
      };
    }
    return { data: [], error: null, status: 200 };
  });
}

function withOwnProto(
  base: Record<string, unknown>,
  options?: { readonly enumerable?: boolean; readonly nullProto?: boolean }
): Record<string, unknown> {
  const target: Record<string, unknown> = options?.nullProto
    ? (Object.create(null) as Record<string, unknown>)
    : {};
  for (const [k, v] of Object.entries(base)) {
    target[k] = v;
  }
  Object.defineProperty(target, '__proto__', {
    value: { polluted: true },
    enumerable: options?.enumerable ?? true,
    configurable: true,
    writable: true,
  });
  return target;
}

function withWriteOnlyProp(
  base: Record<string, unknown>,
  prop: string
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base };
  delete copy[prop];
  Object.defineProperty(copy, prop, {
    set() {
      // Write-only accessor intentionally omits getter.
    },
    enumerable: true,
    configurable: true,
  });
  return copy;
}

function withThrowingGetter(
  base: Record<string, unknown>,
  prop: string
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base };
  delete copy[prop];
  Object.defineProperty(copy, prop, {
    get() {
      throw new Error(`getter exploded on ${prop}`);
    },
    enumerable: true,
    configurable: true,
  });
  return copy;
}

function makeOwnKeysThrowingProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('ownKeys trap exploded');
    },
  });
}

function makeRevokedProxy<T extends object = Record<string, unknown>>(
  target?: T
): T {
  const { proxy, revoke } = Proxy.revocable((target ?? {}) as T, {});
  revoke();
  return proxy;
}

class SubArray<T = unknown> extends Array<T> {}

describe('Wave 155: rewards-hub 429, 2xx+error, accessor, own-__proto__, and dense array hardening (#5464)', () => {
  describe('1. safeReadOwnObjectProp descriptor and accessor fail-closed guards', () => {
    it('fails closed on write-only accessors, throwing getters, unsafe keys, non-objects, and trapped proxies', () => {
      const writeOnlyObj = withWriteOnlyProp({ ok: true }, 'status');
      assert.deepEqual(safeReadOwnObjectProp(writeOnlyObj, 'status'), {
        ok: false,
      });

      const throwingObj = withThrowingGetter({ ok: true }, 'status');
      assert.deepEqual(safeReadOwnObjectProp(throwingObj, 'status'), {
        ok: false,
      });

      const descTrapProxy = new Proxy(
        { status: 200 },
        {
          getOwnPropertyDescriptor() {
            throw new Error('descriptor trap exploded');
          },
        }
      );
      assert.deepEqual(safeReadOwnObjectProp(descTrapProxy, 'status'), {
        ok: false,
      });

      assert.deepEqual(safeReadOwnObjectProp(makeRevokedProxy(), 'status'), {
        ok: false,
      });

      for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
        assert.deepEqual(safeReadOwnObjectProp({ status: 200 }, unsafeKey), {
          ok: false,
        });
      }

      for (const nonObj of [null, undefined, 42, 'str', true, []]) {
        assert.deepEqual(safeReadOwnObjectProp(nonObj, 'status'), {
          ok: false,
        });
      }
    });

    it('reads own data and readable getter properties without leaking inherited prototype properties', () => {
      const obj = { count: 0, missingVal: undefined, flag: false };
      Object.defineProperty(obj, 'computed', {
        get() {
          return 'ok-getter';
        },
        enumerable: true,
        configurable: true,
      });

      assert.deepEqual(safeReadOwnObjectProp(obj, 'count'), {
        ok: true,
        present: true,
        value: 0,
      });
      assert.deepEqual(safeReadOwnObjectProp(obj, 'missingVal'), {
        ok: true,
        present: true,
        value: undefined,
      });
      assert.deepEqual(safeReadOwnObjectProp(obj, 'flag'), {
        ok: true,
        present: true,
        value: false,
      });
      assert.deepEqual(safeReadOwnObjectProp(obj, 'computed'), {
        ok: true,
        present: true,
        value: 'ok-getter',
      });
      assert.deepEqual(safeReadOwnObjectProp(obj, 'toString'), {
        ok: true,
        present: false,
        value: undefined,
      });
    });

    it('fails closed in normalizeRewardsQueryResponse, isMissingRelationError, and getRewardsHubSummary on write-only accessors', async () => {
      for (const key of ['status', 'error', 'data'] as const) {
        const env = withWriteOnlyProp(
          { data: [], error: null, status: 200 },
          key
        );
        const norm = normalizeRewardsQueryResponse(env);
        assert.equal(norm.hasError, true, `write-only ${key} must fail`);
        assert.equal(norm.isServerStatusFailure, true);
        assert.equal(norm.data, null);
      }

      for (const errKey of ['name', 'status', 'code', 'message'] as const) {
        const errObj = withWriteOnlyProp(
          { code: 'PGRST205', message: 'Could not find the table' },
          errKey
        );
        assert.equal(
          isMissingRelationError(errObj, 404),
          false,
          `write-only error.${errKey} must not classify as missing relation`
        );
      }

      const nestedWriteOnlyStatus = normalizeRewardsQueryResponse({
        data: null,
        error: withWriteOnlyProp({ code: 'PGRST205' }, 'status'),
        status: 404,
      });
      assert.equal(nestedWriteOnlyStatus.hasError, true);
      assert.equal(nestedWriteOnlyStatus.isServerStatusFailure, true);

      // Row write-only accessor degrades reward_epochs, quest_definitions, bindings, profiles, accounts, profile_quests, ledger
      const epochWriteOnlyReader = makeMockReader((table) => {
        if (table === 'reward_epochs') {
          return {
            data: [withWriteOnlyProp({ cap_rate: 75000 }, 'epoch_key')],
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      });
      const epochSummary = await getRewardsHubSummary({
        publicClient: epochWriteOnlyReader,
        userId: null,
      });
      assert.equal(epochSummary.degraded, true);
      assert.equal(epochSummary.epochDegraded, true);
      assert.deepEqual(epochSummary.epoch, DEFAULT_REWARD_EPOCH);

      const ledgerMetaWriteOnlyReader = makeMockReader((table) => {
        if (table === 'reviewer_profile_bindings') {
          return {
            data: [{ profile_id: 'prof-wo' }],
            error: null,
            status: 200,
          };
        }
        if (table === 'reward_ledger') {
          return {
            data: [
              {
                id: 'led-wo',
                created_at: '2026-12-10T00:00:00Z',
                entry_type: 'quest',
                delta_rate: 10,
                metadata: withWriteOnlyProp({}, 'description'),
              },
            ],
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      });
      const ledgerSummary = await getRewardsHubSummary({
        publicClient: makeHealthyPublicReader(),
        rateClient: ledgerMetaWriteOnlyReader,
        userId: VALID_USER_UUID,
      });
      assert.equal(ledgerSummary.degraded, true);
      assert.equal(ledgerSummary.ledger.length, 0);
    });
  });

  describe('2. parseEnvelopeHttpStatus hardening (-0, lone surrogates, control chars, >16 chars, 0/"0" parity)', () => {
    it('parses both numeric 0 and string "0" consistently as transport outage status 0', () => {
      assert.deepEqual(parseEnvelopeHttpStatus(0), { ok: true, status: 0 });
      assert.deepEqual(parseEnvelopeHttpStatus('0'), { ok: true, status: 0 });
      assert.deepEqual(parseEnvelopeHttpStatus(' 0 '), { ok: true, status: 0 });

      for (const rawStatus of [0, '0', ' 0 ']) {
        const norm = normalizeRewardsQueryResponse({
          data: [],
          error: null,
          status: rawStatus,
        });
        assert.equal(norm.hasError, true);
        assert.equal(norm.isServerStatusFailure, true);
        assert.equal(norm.status, 0);
        assert.deepEqual(norm.error, {
          status: 0,
          message: 'PostgREST transport failure (HTTP 0).',
        });

        assert.equal(
          isMissingRelationError({ code: 'PGRST205' }, rawStatus),
          false
        );
        assert.equal(
          isMissingRelationError({ code: 'PGRST205', status: rawStatus }),
          false
        );
      }
    });

    it('rejects -0, lone surrogates, control characters, strings > 16 chars, and malformed numbers/strings', () => {
      const invalidStatuses: ReadonlyArray<unknown> = [
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        99,
        600,
        200.5,
        -200,
        null,
        true,
        false,
        {},
        [],
        '',
        '   ',
        '-0',
        '00',
        '000',
        '+200',
        '0200',
        '200.0',
        '99',
        '600',
        '200\uD800',
        '\uDC00200',
        '\uD800',
        '\uDC00',
        '200\u0000',
        '200\n',
        '\r200',
        '\t200',
        '200\u001f',
        '200\u007f',
        '       200       ', // length 17 (> 16)
        '0'.padStart(17, ' '), // length 17 (> 16)
      ];

      for (const bad of invalidStatuses) {
        assert.deepEqual(
          parseEnvelopeHttpStatus(bad),
          { ok: false, status: undefined },
          `expected parseEnvelopeHttpStatus(${String(bad)}) to reject`
        );

        const norm = normalizeRewardsQueryResponse({
          data: [],
          error: null,
          status: bad,
        });
        assert.equal(norm.hasError, true);
        assert.equal(norm.isServerStatusFailure, true);
        assert.equal(norm.status, undefined);
        assert.deepEqual(norm.error, {
          message: 'Invalid database HTTP status',
        });

        assert.equal(
          isMissingRelationError({ code: 'PGRST205' }, bad),
          false,
          `responseStatus=${String(bad)} must return false`
        );
        assert.equal(
          isMissingRelationError({ code: 'PGRST205', status: bad }),
          false,
          `error.status=${String(bad)} must return false`
        );
      }
    });

    it('accepts omitted status and valid 100..599 numbers and bounded strings', () => {
      assert.deepEqual(parseEnvelopeHttpStatus(undefined), {
        ok: true,
        status: undefined,
      });
      assert.deepEqual(parseEnvelopeHttpStatus(200), { ok: true, status: 200 });
      assert.deepEqual(parseEnvelopeHttpStatus('200'), {
        ok: true,
        status: 200,
      });
      assert.deepEqual(parseEnvelopeHttpStatus('      200       '), {
        ok: true,
        status: 200,
      }); // exact length 16
      assert.deepEqual(parseEnvelopeHttpStatus('404'), {
        ok: true,
        status: 404,
      });
      assert.deepEqual(parseEnvelopeHttpStatus(429), { ok: true, status: 429 });
      assert.deepEqual(parseEnvelopeHttpStatus('599'), {
        ok: true,
        status: 599,
      });
    });
  });

  describe('3. 429 and contradictory 2xx + error fail closed as non-actionable outages', () => {
    it('treats status 429 and "429" (top-level or nested error.status) as outage failures, never missing schema', async () => {
      for (const rateLimitStatus of [429, '429']) {
        // Error-less 429
        const errorlessNorm = normalizeRewardsQueryResponse({
          data: [],
          error: null,
          status: rateLimitStatus,
        });
        assert.equal(errorlessNorm.hasError, true);
        assert.equal(errorlessNorm.isServerStatusFailure, true);
        assert.equal(errorlessNorm.status, 429);

        // Top-level 429 + PGRST205 / 42P01
        for (const errPayload of [
          { code: 'PGRST205', message: 'Could not find the table' },
          {
            code: '42P01',
            message: 'relation "rate.reward_epochs" does not exist',
          },
          {
            message:
              'Could not find the table rate.reward_epochs in the schema cache',
          },
        ]) {
          const topNorm = normalizeRewardsQueryResponse({
            data: null,
            error: errPayload,
            status: rateLimitStatus,
          });
          assert.equal(topNorm.hasError, true);
          assert.equal(topNorm.isServerStatusFailure, true);
          assert.equal(
            isMissingRelationError(errPayload, rateLimitStatus),
            false
          );

          // Nested error.status 429 with omitted or 404 top-level status
          const nestedErr = { ...errPayload, status: rateLimitStatus };
          const nestedNorm = normalizeRewardsQueryResponse({
            data: null,
            error: nestedErr,
            status: 404,
          });
          assert.equal(nestedNorm.hasError, true);
          assert.equal(nestedNorm.isServerStatusFailure, true);
          assert.equal(isMissingRelationError(nestedErr), false);
          assert.equal(isMissingRelationError(nestedErr, 404), false);
        }

        // End-to-end getRewardsHubSummary marks degraded, never pre-rollout missing schema
        const summary = await getRewardsHubSummary({
          publicClient: makeMockReader(() => ({
            data: null,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: rateLimitStatus,
          })),
          userId: null,
        });
        assert.equal(summary.ok, true);
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.degraded, true);
        assert.equal(summary.epochDegraded, true);
        assert.equal(summary.questsDegraded, true);
      }
    });

    it('treats contradictory 2xx (200..299) paired with non-null error as outage failures while preserving genuine 404/400 missing-schema detection', async () => {
      const contradictory2xx: ReadonlyArray<number | string> = [
        200,
        201,
        202,
        203,
        204,
        205,
        206,
        299,
        '200',
        '201',
        '206',
        '299',
      ];

      for (const status2xx of contradictory2xx) {
        const missingTableErr = {
          code: 'PGRST205',
          message:
            'Could not find the table rate.reward_epochs in schema cache',
        };
        const topNorm = normalizeRewardsQueryResponse({
          data: null,
          error: missingTableErr,
          status: status2xx,
        });
        assert.equal(topNorm.hasError, true);
        assert.equal(
          topNorm.isServerStatusFailure,
          true,
          `top-level ${String(status2xx)} + error must set isServerStatusFailure: true`
        );
        assert.equal(
          isMissingRelationError(missingTableErr, status2xx),
          false,
          `isMissingRelationError(err, ${String(status2xx)}) must be false`
        );

        const nested2xxErr = {
          code: '42P01',
          status: status2xx,
          message: 'relation "rate.reward_epochs" does not exist',
        };
        const nestedNormOmitted = normalizeRewardsQueryResponse({
          data: null,
          error: nested2xxErr,
        });
        assert.equal(nestedNormOmitted.hasError, true);
        assert.equal(nestedNormOmitted.isServerStatusFailure, true);

        const nestedNormWith404 = normalizeRewardsQueryResponse({
          data: null,
          error: nested2xxErr,
          status: 404,
        });
        assert.equal(nestedNormWith404.hasError, true);
        assert.equal(nestedNormWith404.isServerStatusFailure, true);

        assert.equal(isMissingRelationError(nested2xxErr), false);
        assert.equal(isMissingRelationError(nested2xxErr, 404), false);

        const summary = await getRewardsHubSummary({
          publicClient: makeMockReader(() => ({
            data: null,
            error: missingTableErr,
            status: status2xx,
          })),
          userId: null,
        });
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.degraded, true);
        assert.equal(summary.epochDegraded, true);
        assert.equal(summary.questsDegraded, true);
      }

      // Genuine 404 / 400 missing-relation errors are preserved
      for (const [err, resStatus] of [
        [{ code: 'PGRST205', message: 'table missing' }, 404],
        [{ code: 'PGRST205', message: 'table missing' }, '404'],
        [{ code: '42P01', message: 'relation does not exist' }, 400],
        [{ code: '42P01', message: 'relation does not exist' }, '400'],
        [{ code: 'PGRST205', status: 404 }, undefined],
        [{ code: '42P01', status: '400' }, undefined],
        [{ status: 404 }, undefined],
      ] as const) {
        const norm = normalizeRewardsQueryResponse({
          data: null,
          error: err,
          ...(resStatus !== undefined ? { status: resStatus } : {}),
        });
        assert.equal(norm.hasError, true);
        assert.equal(norm.isServerStatusFailure, false);
        assert.equal(isMissingRelationError(err, resStatus), true);
      }

      const genuineMissingSummary = await getRewardsHubSummary({
        publicClient: makeMockReader(() => ({
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 404,
        })),
        userId: null,
      });
      assert.equal(genuineMissingSummary.ok, true);
      assert.equal(genuineMissingSummary.liveSchema, false);
      assert.equal(genuineMissingSummary.degraded, false);
      assert.equal(genuineMissingSummary.epochDegraded, false);
      assert.equal(genuineMissingSummary.questsDegraded, false);
    });
  });

  describe('4. Strict plain-record helper rejecting own __proto__ and Proxy Reflect.ownKeys traps', () => {
    it('rejects own __proto__ (enumerable and non-enumerable) and ownKeys-throwing Proxies in normalizeRewardsQueryResponse and isMissingRelationError', async () => {
      const poisonedEnvelopes: ReadonlyArray<unknown> = [
        withOwnProto(
          { data: [], error: null, status: 200 },
          { enumerable: true }
        ),
        withOwnProto(
          { data: [], error: null, status: 200 },
          { enumerable: false }
        ),
        withOwnProto(
          { data: [], error: null, status: 200 },
          { enumerable: true, nullProto: true }
        ),
        makeOwnKeysThrowingProxy({ data: [], error: null, status: 200 }),
        makeRevokedProxy(),
      ];

      for (const env of poisonedEnvelopes) {
        const norm = normalizeRewardsQueryResponse(env);
        assert.equal(norm.hasError, true);
        assert.equal(norm.isServerStatusFailure, true);
        assert.equal(norm.data, null);

        const summary = await getRewardsHubSummary({
          publicClient: makeMockReader(() => env),
          userId: null,
        });
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.degraded, true);
      }

      const poisonedErrors: ReadonlyArray<unknown> = [
        withOwnProto(
          { code: 'PGRST205', message: 'table missing' },
          { enumerable: true }
        ),
        withOwnProto(
          { code: '42P01', message: 'relation does not exist' },
          { enumerable: false }
        ),
        withOwnProto(
          { code: 'PGRST205', status: 404 },
          { enumerable: false, nullProto: true }
        ),
        makeOwnKeysThrowingProxy({ code: 'PGRST205', status: 404 }),
        makeRevokedProxy(),
        Object.create({ code: 'PGRST205', status: 404 }),
        new Error('relation "rate.reward_epochs" does not exist'),
      ];

      for (const err of poisonedErrors) {
        assert.equal(isMissingRelationError(err, 404), false);

        const norm = normalizeRewardsQueryResponse({
          data: null,
          error: err,
          status: 404,
        });
        assert.equal(norm.hasError, true);
        assert.equal(norm.isServerStatusFailure, true);

        const summary = await getRewardsHubSummary({
          publicClient: makeMockReader(() => ({
            data: null,
            error: err,
            status: 404,
          })),
          userId: null,
        });
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.degraded, true);
      }
    });

    it('rejects own __proto__ and ownKeys-throwing Proxies in row objects and ledger metadata', async () => {
      const epochRowProto = withOwnProto(
        { epoch_key: '2026-W51', cap_rate: 75000, status: 'open' },
        { enumerable: false }
      );
      const epochSummary = await getRewardsHubSummary({
        publicClient: makeMockReader((table) =>
          table === 'reward_epochs'
            ? { data: [epochRowProto], error: null, status: 200 }
            : { data: [], error: null, status: 200 }
        ),
        userId: null,
      });
      assert.equal(epochSummary.degraded, true);
      assert.equal(epochSummary.epochDegraded, true);
      assert.deepEqual(epochSummary.epoch, DEFAULT_REWARD_EPOCH);

      // Ledger metadata with own __proto__ or ownKeys trap does not crash or leak description
      for (const poisonedMeta of [
        withOwnProto({ description: 'Injected desc' }, { enumerable: true }),
        makeOwnKeysThrowingProxy({ description: 'Proxy desc' }),
      ]) {
        const ledgerSummary = await getRewardsHubSummary({
          publicClient: makeHealthyPublicReader(),
          rateClient: makeMockReader((table) => {
            if (table === 'reviewer_profile_bindings') {
              return {
                data: [{ profile_id: 'prof-meta' }],
                error: null,
                status: 200,
              };
            }
            if (table === 'reward_ledger') {
              return {
                data: [
                  {
                    id: 'led-meta-1',
                    created_at: '2026-12-10T00:00:00Z',
                    entry_type: 'quest',
                    delta_rate: 10,
                    metadata: poisonedMeta,
                  },
                ],
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          }),
          userId: VALID_USER_UUID,
        });
        assert.equal(ledgerSummary.ok, true);
        assert.equal(ledgerSummary.ledger.length, 1);
        assert.equal(ledgerSummary.ledger[0]?.description, 'Quest reward');
      }
    });
  });

  describe('5. extractPlainRows strict dense plain-array validation', () => {
    it('rejects non-plain arrays (SubArray, null-proto array, own-__proto__ array, ownKeys-throwing Proxy)', () => {
      const subEmpty = new SubArray();
      assert.deepEqual(extractPlainRows(subEmpty), {
        ok: false,
        rawCount: 0,
        rows: [],
      });

      const subNonEmpty = new SubArray({ id: '1' }, { id: '2' });
      assert.deepEqual(extractPlainRows(subNonEmpty), {
        ok: false,
        rawCount: 2,
        rows: [],
      });

      const nullProtoArr = [{ id: '1' }];
      Object.setPrototypeOf(nullProtoArr, null);
      assert.deepEqual(extractPlainRows(nullProtoArr), {
        ok: false,
        rawCount: 1,
        rows: [],
      });

      const protoKeyArr: unknown[] = [{ id: '1' }];
      Object.defineProperty(protoKeyArr, '__proto__', {
        value: { polluted: true },
        enumerable: false,
        configurable: true,
        writable: true,
      });
      assert.deepEqual(extractPlainRows(protoKeyArr), {
        ok: false,
        rawCount: 1,
        rows: [],
      });

      const trappedArr = makeOwnKeysThrowingProxy([{ id: '1' }]);
      assert.deepEqual(extractPlainRows(trappedArr), {
        ok: false,
        rawCount: 1,
        rows: [],
      });

      assert.deepEqual(extractPlainRows(makeRevokedProxy([])), {
        ok: false,
        rawCount: 0,
        rows: [],
      });
    });

    it('rejects oversized (> 200), sparse, write-only-index, throwing-index, and non-plain/own-__proto__ element arrays', () => {
      // Exact cap boundary 200 passes; 201 fails closed with rawCount: 201
      const atLimit = Array.from({ length: 200 }, (_, i) => ({ idx: i }));
      const atLimitResult = extractPlainRows(atLimit);
      assert.equal(atLimitResult.ok, true);
      assert.equal(atLimitResult.rawCount, 200);
      assert.equal(atLimitResult.rows.length, 200);

      const oversized = Array.from({ length: 201 }, (_, i) => ({ idx: i }));
      assert.deepEqual(extractPlainRows(oversized), {
        ok: false,
        rawCount: 201,
        rows: [],
      });

      // Sparse arrays (including mixed dense + hole, even when Array.prototype has an element)
      const sparseMixed: unknown[] = [{ id: '0' }];
      sparseMixed.length = 3;
      sparseMixed[2] = { id: '2' };
      assert.deepEqual(extractPlainRows(sparseMixed), {
        ok: false,
        rawCount: 3,
        rows: [],
      });

      const arrayProto = Array.prototype as unknown as Record<string, unknown>;
      Object.defineProperty(arrayProto, '1', {
        value: { id: 'polluted-hole' },
        configurable: true,
        writable: true,
      });
      try {
        assert.deepEqual(extractPlainRows(sparseMixed), {
          ok: false,
          rawCount: 3,
          rows: [],
        });
      } finally {
        delete arrayProto['1'];
      }

      // Write-only index
      const writeOnlyIdx: unknown[] = [{ id: '0' }, { id: '1' }];
      Object.defineProperty(writeOnlyIdx, '1', {
        set() {
          // Write-only index omits getter.
        },
        enumerable: true,
        configurable: true,
      });
      assert.deepEqual(extractPlainRows(writeOnlyIdx), {
        ok: false,
        rawCount: 2,
        rows: [],
      });

      // Throwing index getter
      const throwingIdx: unknown[] = [{ id: '0' }, { id: '1' }];
      Object.defineProperty(throwingIdx, '1', {
        get() {
          throw new Error('index 1 boom');
        },
        enumerable: true,
        configurable: true,
      });
      assert.deepEqual(extractPlainRows(throwingIdx), {
        ok: false,
        rawCount: 2,
        rows: [],
      });

      // Non-plain and own-__proto__ elements mixed with valid rows
      const badElementArrays: ReadonlyArray<unknown[]> = [
        [{ id: '0' }, null],
        [{ id: '0' }, undefined],
        [{ id: '0' }, new Date()],
        [{ id: '0' }, []],
        [{ id: '0' }, Object.create({ id: '1' })],
        [{ id: '0' }, withOwnProto({ id: '1' }, { enumerable: true })],
        [{ id: '0' }, withOwnProto({ id: '1' }, { enumerable: false })],
        [{ id: '0' }, makeOwnKeysThrowingProxy({ id: '1' })],
        [{ id: '0' }, makeRevokedProxy()],
      ];
      for (const badArr of badElementArrays) {
        assert.deepEqual(extractPlainRows(badArr), {
          ok: false,
          rawCount: badArr.length,
          rows: [],
        });
      }
    });

    it('accepts empty and dense plain arrays (including null-prototype records and readable getters) and fails closed end-to-end on bad arrays', async () => {
      assert.deepEqual(extractPlainRows([]), {
        ok: true,
        rawCount: 0,
        rows: [],
      });

      const nullProtoRow = Object.create(null) as Record<string, unknown>;
      nullProtoRow.id = 'null-proto-row';
      const getterArr: unknown[] = [{ id: 'first' }];
      Object.defineProperty(getterArr, '1', {
        get() {
          return nullProtoRow;
        },
        enumerable: true,
        configurable: true,
      });
      const validExtracted = extractPlainRows(getterArr);
      assert.equal(validExtracted.ok, true);
      assert.equal(validExtracted.rawCount, 2);
      assert.equal(validExtracted.rows.length, 2);
      assert.equal(validExtracted.rows[1]?.id, 'null-proto-row');

      // End-to-end getRewardsHubSummary rejects oversized quest_definitions and SubArray reward_epochs
      const oversizedQuests = Array.from({ length: 201 }, (_, i) => ({
        code: `q_${i}`,
        cadence: 'weekly',
        title_en: `Quest ${i}`,
        target_count: 1,
        xp_reward: 10,
      }));
      const subEpoch = new SubArray({
        epoch_key: '2026-W51',
        cap_rate: 75000,
        status: 'open',
      });

      const summary = await getRewardsHubSummary({
        publicClient: makeMockReader((table) => {
          if (table === 'reward_epochs') {
            return { data: subEpoch, error: null, status: 200 };
          }
          if (table === 'quest_definitions') {
            return { data: oversizedQuests, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        }),
        userId: null,
      });
      assert.equal(summary.ok, true);
      assert.equal(summary.liveSchema, false);
      assert.equal(summary.degraded, true);
      assert.equal(summary.epochDegraded, true);
      assert.equal(summary.questsDegraded, true);
      assert.deepEqual(summary.epoch, DEFAULT_REWARD_EPOCH);
      assert.equal(summary.quests.length, DEFAULT_QUEST_CATALOG.length);
    });
  });
});
