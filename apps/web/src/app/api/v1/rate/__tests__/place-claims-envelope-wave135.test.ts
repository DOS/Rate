import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  isSchemaUnavailableEnvelopeFailure,
  isUniqueViolationError,
  postgrestFailureStatus,
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  validatePlaceClaimPostgrestEnvelope,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import { isSchemaUnavailableError } from '@/server/rate/place-photos';
import {
  GET as getAdminClaims,
  PATCH as patchAdminClaim,
} from '../admin/place-claims/route';
import {
  GET as getPlaceClaim,
  PATCH as patchPlaceClaim,
  POST as postPlaceClaim,
} from '../places/[id]/claim/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115203';
const ITEM_ID = '99999999-9999-4999-8999-999999995203';
const CLAIM_ID = '66666666-6666-4666-8666-666666665203';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5203';
const ADMIN_SECRET = 'test-place-claims-wave135-secret-5203';
const FIXED_ISO = '2026-12-26T15:00:00.000Z';
const DNS_TOKEN = 'wave135dnstoken0123456789abcdef';
const DNS_TOKEN_HASH = createHash('sha256').update(DNS_TOKEN).digest('hex');

class CustomEnvelopeClass {
  data: unknown;
  error: unknown;
  status: number;
  constructor(data: unknown, status = 200) {
    this.data = data;
    this.error = null;
    this.status = status;
  }
}

class CustomRowClass {
  id = CLAIM_ID;
  master_id = PLACE_ID;
  item_id = ITEM_ID;
  website = 'https://phohanoi.vn';
}

interface QueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update';
  readonly callIndex: number;
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
}

function makeMockClient(
  handler: (ctx: QueryContext) => unknown
): PlaceClaimsAdminClient {
  const counts = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' = 'select';
          const eqFilters = new Map<string, unknown>();

          const runHandler = (terminal: 'single' | 'maybeSingle' | 'then') => {
            const key = `${table}:${op}`;
            const callIndex = (counts.get(key) ?? 0) + 1;
            counts.set(key, callIndex);
            return handler({
              table,
              op,
              callIndex,
              eqFilters,
              terminal,
            });
          };

          const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
            try {
              return Promise.resolve(runHandler(terminal));
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            insert: () => {
              op = 'insert';
              return builder;
            },
            update: () => {
              op = 'update';
              return builder;
            },
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            neq: () => builder,
            in: () => builder,
            is: () => builder,
            order: () => builder,
            limit: () => builder,
            single: () => exec('single'),
            maybeSingle: () => exec('maybeSingle'),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => {
              try {
                const value = runHandler('then');
                return Promise.resolve().then(() =>
                  onFulfilled ? onFulfilled(value) : value
                );
              } catch (err) {
                return Promise.reject(err).then(onFulfilled, onRejected);
              }
            },
          };
          return builder;
        },
      };
    },
  } as unknown as PlaceClaimsAdminClient;
}

function makeUserRateClient(handler: (ctx: QueryContext) => unknown) {
  return makeMockClient(handler).schema('rate');
}

function makeAuthStub(userRateClient: unknown = {}) {
  return async () => ({
    ok: true as const,
    userId: USER_ID,
    email: 'owner@phohanoi.vn',
    user: { id: USER_ID, email: 'owner@phohanoi.vn' } as never,
    rateClient: userRateClient as never,
  });
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cc = res.headers.get('cache-control') ?? '';
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${cc}"`
  );
}

function makeHealthyClaimRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: CLAIM_ID,
    item_id: ITEM_ID,
    merchant_id: null,
    claimant_user_id: USER_ID,
    business_email: 'owner@phohanoi.vn',
    verification_method: 'dns_txt',
    verification_token_hash: DNS_TOKEN_HASH,
    status: 'pending',
    verified_at: null,
    revoked_at: null,
    reviewed_by: null,
    metadata: {
      place_id: PLACE_ID,
      website_host: 'phohanoi.vn',
      dns_txt_host: 'phohanoi.vn',
    },
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function makeThrowingElementArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('row element getter exploded');
    },
  });
  return arr;
}

function makeSparseArray(): unknown[] {
  const arr: unknown[] = [];
  arr.length = 1;
  return arr;
}

const WAVE135_REJECTED_STATUSES: ReadonlyArray<number | string> = [
  100,
  103,
  205,
  301,
  302,
  307,
  500,
  501,
  505,
  '100',
  '103',
  '205',
  '301',
  '302',
  '307',
  '500',
  '501',
  '505',
];

const NON_PLAIN_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: (expectArray: boolean) => unknown;
}> = [
  {
    label: 'Date envelope with own data/error/status',
    make: (arr) =>
      Object.assign(new Date(), {
        data: arr ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'Map envelope with own data/error/status',
    make: (arr) =>
      Object.assign(new Map(), {
        data: arr ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'RegExp envelope with own data/error/status',
    make: (arr) =>
      Object.assign(/claim/, {
        data: arr ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'custom class instance envelope',
    make: (arr) => new CustomEnvelopeClass(arr ? [] : null, 200),
  },
  {
    label: 'custom-prototype envelope',
    make: (arr) =>
      Object.setPrototypeOf(
        { data: arr ? [] : null, error: null, status: 200 },
        { custom: true }
      ),
  },
  {
    label: 'prototype-polluted JSON envelope',
    make: (arr) =>
      JSON.parse(
        `{"__proto__":{"polluted":true},"data":${arr ? '[]' : 'null'},"error":null,"status":200}`
      ),
  },
];

const NON_PLAIN_DATA_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: (expectArray: boolean) => Record<string, unknown>;
}> = [
  {
    label: 'Date payload',
    make: (arr) => ({
      data: arr ? [new Date()] : new Date(),
      error: null,
      status: 200,
    }),
  },
  {
    label: 'Map payload',
    make: (arr) => ({
      data: arr ? [new Map()] : new Map(),
      error: null,
      status: 200,
    }),
  },
  {
    label: 'RegExp payload',
    make: (arr) => ({
      data: arr ? [/row/] : /row/,
      error: null,
      status: 200,
    }),
  },
  {
    label: 'custom class instance payload',
    make: (arr) => ({
      data: arr ? [new CustomRowClass()] : new CustomRowClass(),
      error: null,
      status: 200,
    }),
  },
  {
    label: 'custom-prototype payload',
    make: (arr) => {
      const row = Object.setPrototypeOf({ id: CLAIM_ID }, { extra: true });
      return {
        data: arr ? [row] : row,
        error: null,
        status: 200,
      };
    },
  },
  {
    label: 'prototype-polluted JSON payload',
    make: (arr) => {
      const row = JSON.parse(
        `{"__proto__":{"polluted":true},"id":"${CLAIM_ID}"}`
      );
      return {
        data: arr ? [row] : row,
        error: null,
        status: 200,
      };
    },
  },
];

describe('Wave 135: place-claims PostgREST envelope and status hardening (DOS/Rate#5203)', () => {
  describe('validatePlaceClaimPostgrestEnvelope, isSchemaUnavailableEnvelopeFailure, and postgrestFailureStatus', () => {
    it('rejects 1xx, 205, 3xx, and all 5xx statuses on all query modes (both error-less and paired with schema/generic errors)', () => {
      const modes = [true, false, null] as const;

      for (const rawStatus of WAVE135_REJECTED_STATUSES) {
        const expectedStatus = Number(rawStatus);
        for (const expectArray of modes) {
          const errorLess = validatePlaceClaimPostgrestEnvelope(
            {
              data: expectArray === true ? [] : null,
              error: null,
              status: rawStatus,
            },
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            errorLess.ok,
            false,
            `error-less status ${String(rawStatus)} (expectArray=${String(expectArray)}) must fail`
          );
          if (!errorLess.ok) {
            assert.equal(errorLess.status, expectedStatus);
            assert.equal(errorLess.malformed, false);
            assert.equal(errorLess.errorLessNon2xx, true);
            assert.equal(isSchemaUnavailableError(errorLess.error), false);
            assert.equal(isSchemaUnavailableEnvelopeFailure(errorLess), false);
            assert.equal(postgrestFailureStatus(errorLess), 503);
          }

          const withSchemaErr = validatePlaceClaimPostgrestEnvelope(
            {
              data: null,
              error: {
                code: 'PGRST205',
                message: "Could not find the table 'rate.business_claims'",
              },
              status: rawStatus,
            },
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            withSchemaErr.ok,
            false,
            `status ${String(rawStatus)} paired with PGRST205 (expectArray=${String(expectArray)}) must fail`
          );
          if (!withSchemaErr.ok) {
            assert.equal(withSchemaErr.status, expectedStatus);
            assert.equal(withSchemaErr.malformed, false);
            assert.equal(withSchemaErr.errorLessNon2xx, false);
            assert.equal(isSchemaUnavailableError(withSchemaErr.error), false);
            assert.equal(
              isSchemaUnavailableEnvelopeFailure(withSchemaErr),
              false
            );
            assert.equal(postgrestFailureStatus(withSchemaErr), 503);
          }

          const genericErr = { code: '57014', message: 'upstream error' };
          const withGenericErr = validatePlaceClaimPostgrestEnvelope(
            {
              data: null,
              error: genericErr,
              status: rawStatus,
            },
            { expectArray } as { expectArray: true }
          );
          assert.equal(withGenericErr.ok, false);
          if (!withGenericErr.ok) {
            assert.equal(withGenericErr.status, expectedStatus);
            assert.equal(withGenericErr.malformed, false);
            assert.equal(withGenericErr.errorLessNon2xx, false);
            assert.strictEqual(withGenericErr.error, genericErr);
            assert.equal(
              isSchemaUnavailableEnvelopeFailure(withGenericErr),
              false
            );
            assert.equal(postgrestFailureStatus(withGenericErr), 503);
          }
        }
      }
    });

    it('keeps HTTP 204 valid only for error-less void writes and rejects 204 on reads or when paired with an error', () => {
      const voidOk = validatePlaceClaimPostgrestEnvelope(
        { data: null, error: null, status: 204 },
        { expectArray: null }
      );
      assert.equal(voidOk.ok, true);
      if (voidOk.ok) {
        assert.equal(voidOk.data, null);
        assert.equal(voidOk.status, 204);
      }

      const voidWithErr = validatePlaceClaimPostgrestEnvelope(
        {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 204,
        },
        { expectArray: null }
      );
      assert.equal(voidWithErr.ok, false);
      if (!voidWithErr.ok) {
        assert.equal(voidWithErr.status, 204);
        assert.equal(isSchemaUnavailableError(voidWithErr.error), false);
        assert.equal(isSchemaUnavailableEnvelopeFailure(voidWithErr), false);
        assert.equal(postgrestFailureStatus(voidWithErr), 503);
      }

      for (const expectArray of [true, false] as const) {
        const read204 = validatePlaceClaimPostgrestEnvelope(
          { data: expectArray ? [] : null, error: null, status: 204 },
          { expectArray } as { expectArray: true }
        );
        assert.equal(read204.ok, false);
        if (!read204.ok) {
          assert.equal(read204.status, 204);
          assert.equal(read204.errorLessNon2xx, true);
          assert.equal(isSchemaUnavailableEnvelopeFailure(read204), false);
          assert.equal(postgrestFailureStatus(read204), 503);
        }
      }
    });

    it('marks error-less 4xx responses as errorLessNon2xx and fails closed with 503 while preserving genuine 4xx schema_unavailable and 500 DB errors', () => {
      for (const status of [400, 401, 403, 404]) {
        const errorLess4xx = validatePlaceClaimPostgrestEnvelope(
          { data: null, error: null, status },
          { expectArray: false }
        );
        assert.equal(errorLess4xx.ok, false);
        if (!errorLess4xx.ok) {
          assert.equal(errorLess4xx.status, status);
          assert.equal(errorLess4xx.malformed, false);
          assert.equal(errorLess4xx.errorLessNon2xx, true);
          assert.equal(isSchemaUnavailableEnvelopeFailure(errorLess4xx), false);
          assert.equal(postgrestFailureStatus(errorLess4xx), 503);
        }
      }

      const genuineSchema404 = validatePlaceClaimPostgrestEnvelope(
        {
          data: null,
          error: {
            code: 'PGRST205',
            message: "Could not find the table 'rate.business_claims'",
          },
          status: 404,
        },
        { expectArray: false }
      );
      assert.equal(genuineSchema404.ok, false);
      if (!genuineSchema404.ok) {
        assert.equal(genuineSchema404.errorLessNon2xx, false);
        assert.equal(
          isSchemaUnavailableEnvelopeFailure(genuineSchema404),
          true
        );
        assert.equal(postgrestFailureStatus(genuineSchema404), 500);
      }

      const genuineDb400 = validatePlaceClaimPostgrestEnvelope(
        {
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 403,
        },
        { expectArray: false }
      );
      assert.equal(genuineDb400.ok, false);
      if (!genuineDb400.ok) {
        assert.equal(genuineDb400.errorLessNon2xx, false);
        assert.equal(isSchemaUnavailableEnvelopeFailure(genuineDb400), false);
        assert.equal(postgrestFailureStatus(genuineDb400), 500);
      }
    });

    it('rejects non-plain envelopes and non-plain single, object, and array payloads as malformed with 503', () => {
      const modes = [true, false, null] as const;

      for (const tc of NON_PLAIN_ENVELOPES) {
        for (const expectArray of modes) {
          const res = validatePlaceClaimPostgrestEnvelope(
            tc.make(expectArray === true),
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            res.ok,
            false,
            `${tc.label} (expectArray=${String(expectArray)}) must fail`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true, `${tc.label} must be malformed`);
            assert.equal(isSchemaUnavailableEnvelopeFailure(res), false);
            assert.equal(postgrestFailureStatus(res), 503);
          }
        }
      }

      for (const tc of NON_PLAIN_DATA_ENVELOPES) {
        for (const expectArray of modes) {
          const res = validatePlaceClaimPostgrestEnvelope(
            tc.make(expectArray === true),
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            res.ok,
            false,
            `${tc.label} (expectArray=${String(expectArray)}) must fail`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true, `${tc.label} must be malformed`);
            assert.equal(isSchemaUnavailableEnvelopeFailure(res), false);
            assert.equal(postgrestFailureStatus(res), 503);
          }
        }
      }

      // Void write mode (`expectArray: null`) with an array containing non-plain entries
      const voidBadArray = validatePlaceClaimPostgrestEnvelope(
        { data: [new Date()], error: null, status: 200 },
        { expectArray: null }
      );
      assert.equal(voidBadArray.ok, false);
      if (!voidBadArray.ok) {
        assert.equal(voidBadArray.malformed, true);
        assert.equal(postgrestFailureStatus(voidBadArray), 503);
      }

      // Sparse arrays and throwing element getters must also fail closed as malformed
      for (const badArr of [
        makeSparseArray(),
        makeThrowingElementArray(),
        [null],
        ['string-row'],
      ]) {
        const res = validatePlaceClaimPostgrestEnvelope(
          { data: badArr, error: null, status: 200 },
          { expectArray: true }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.malformed, true);
          assert.equal(postgrestFailureStatus(res), 503);
        }
      }

      // Null-prototype plain envelopes and rows remain valid
      const nullProtoRow = Object.assign(Object.create(null), { id: CLAIM_ID });
      const nullProtoEnvelope = Object.assign(Object.create(null), {
        data: nullProtoRow,
        error: null,
        status: 200,
      });
      const validNullProto = validatePlaceClaimPostgrestEnvelope(
        nullProtoEnvelope,
        { expectArray: false }
      );
      assert.equal(validNullProto.ok, true);
    });
  });

  describe('isUniqueViolationError own-property hardening', () => {
    it('detects genuine own-property unique violations and ignores inherited, array, throwing, or revoked objects', () => {
      assert.equal(isUniqueViolationError({ code: '23505' }), true);
      assert.equal(isUniqueViolationError({ code: ' 23505 ' }), true);
      assert.equal(
        isUniqueViolationError({
          message: 'duplicate key value violates unique constraint',
        }),
        true
      );
      assert.equal(
        isUniqueViolationError(
          new Error('duplicate key value violates unique constraint')
        ),
        true
      );
      assert.equal(
        isUniqueViolationError(
          Object.assign(new Error('conflict'), { code: '23505' })
        ),
        true
      );

      // Prototype-inherited code / message must be ignored
      assert.equal(
        isUniqueViolationError(Object.create({ code: '23505' })),
        false
      );
      assert.equal(
        isUniqueViolationError(
          Object.create({
            message: 'duplicate key value violates unique constraint',
          })
        ),
        false
      );

      class ProtoUniqueError {
        get code() {
          return '23505';
        }
        get message() {
          return 'duplicate key';
        }
      }
      assert.equal(isUniqueViolationError(new ProtoUniqueError()), false);

      // Arrays, primitives, throwing getters, and revoked proxies must fail safely to false
      assert.equal(
        isUniqueViolationError(Object.assign([], { code: '23505' })),
        false
      );
      assert.equal(isUniqueViolationError(null), false);
      assert.equal(isUniqueViolationError('23505'), false);

      const throwingCode = {};
      Object.defineProperty(throwingCode, 'code', {
        get() {
          throw new Error('code getter exploded');
        },
      });
      assert.equal(isUniqueViolationError(throwingCode), false);

      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { code: '23505' },
        {}
      );
      revoke();
      assert.equal(isUniqueViolationError(revokedProxy), false);
    });
  });

  describe('Route-level fail-closed regressions (503 + Cache-Control: private, no-store)', () => {
    const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;

    beforeEach(() => {
      process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
      resetPlaceClaimsTestOverrides();
      resetPlaceClaimsRateLimitersForTests();
    });

    afterEach(() => {
      resetPlaceClaimsTestOverrides();
      resetPlaceClaimsRateLimitersForTests();
      if (prevModSecret === undefined) {
        delete process.env.RATE_MODERATION_ADMIN_SECRET;
      } else {
        process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
      }
    });

    const ROUTE_FAILURE_CASES: ReadonlyArray<{
      readonly label: string;
      readonly makeEnvelope: (expectArray: boolean) => unknown;
    }> = [
      ...WAVE135_REJECTED_STATUSES.filter((s) => typeof s === 'number').map(
        (status) => ({
          label: `error-less HTTP ${status}`,
          makeEnvelope: (arr: boolean) => ({
            data: arr ? [] : null,
            error: null,
            status,
          }),
        })
      ),
      ...([100, 103, 205, 301, 302, 307, 500, 501, 505] as const).map(
        (status) => ({
          label: `HTTP ${status} paired with PGRST205`,
          makeEnvelope: () => ({
            data: null,
            error: {
              code: 'PGRST205',
              message: "Could not find the table 'rate.business_claims'",
            },
            status,
          }),
        })
      ),
      ...NON_PLAIN_ENVELOPES.map((tc) => ({
        label: tc.label,
        makeEnvelope: tc.make,
      })),
      ...NON_PLAIN_DATA_ENVELOPES.map((tc) => ({
        label: tc.label,
        makeEnvelope: tc.make,
      })),
    ];

    it('fails closed with 503 on GET /api/v1/rate/places/[id]/claim across all read stages', async () => {
      const stages = [
        'place_details',
        'master_products',
        'business_subscriptions',
        'user_business_claims',
        'admin_fallback_my_claim',
        'admin_verified_claims',
      ] as const;

      for (const stage of stages) {
        const expectArray =
          stage === 'user_business_claims' ||
          stage === 'admin_fallback_my_claim' ||
          stage === 'admin_verified_claims';

        for (const tc of ROUTE_FAILURE_CASES) {
          const readClient = makeMockClient(({ table }) => {
            if (table === 'place_details') {
              if (stage === 'place_details') {
                return tc.makeEnvelope(expectArray);
              }
              return {
                data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
                error: null,
                status: 200,
              };
            }
            if (table === 'master_products') {
              if (stage === 'master_products') {
                return tc.makeEnvelope(expectArray);
              }
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (table === 'business_subscriptions') {
              if (stage === 'business_subscriptions') {
                return tc.makeEnvelope(expectArray);
              }
              return { data: null, error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          });

          const adminClient = makeMockClient(({ table, callIndex }) => {
            if (table === 'business_claims') {
              if (stage === 'admin_fallback_my_claim' && callIndex === 1) {
                return tc.makeEnvelope(true);
              }
              if (stage === 'admin_verified_claims') {
                return tc.makeEnvelope(true);
              }
            }
            return { data: [], error: null, status: 200 };
          });

          const userRateClient =
            stage === 'user_business_claims'
              ? makeUserRateClient(() => tc.makeEnvelope(true))
              : stage === 'admin_fallback_my_claim'
                ? {}
                : makeUserRateClient(() => ({
                    data: [],
                    error: null,
                    status: 200,
                  }));

          const needsAuth =
            stage === 'user_business_claims' ||
            stage === 'admin_fallback_my_claim';

          setPlaceClaimsTestOverrides({
            readClient,
            adminClient,
            authenticate: makeAuthStub(userRateClient),
          });

          const res = await getPlaceClaim(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
              needsAuth
                ? { headers: { Authorization: 'Bearer valid-user-token' } }
                : undefined
            ),
            { params: Promise.resolve({ id: PLACE_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `GET /places/[id]/claim stage=${stage} (${tc.label}): expected 503`
          );
          assertPrivateNoStore(
            res,
            `GET /places/[id]/claim stage=${stage} (${tc.label})`
          );
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'QUERY_FAILED');
        }
      }
    });

    it('fails closed with 503 on POST /api/v1/rate/places/[id]/claim across all stages and never turns 5xx/3xx/205/1xx 23505 into 409', async () => {
      const stages = [
        'place_details',
        'master_products',
        'verified_check',
        'pending_check',
        'insert',
      ] as const;

      const cases: ReadonlyArray<{
        readonly label: string;
        readonly makeEnvelope: (expectArray: boolean) => unknown;
      }> = [
        ...ROUTE_FAILURE_CASES,
        {
          label: 'HTTP 500 paired with 23505',
          makeEnvelope: () => ({
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 500,
          }),
        },
        {
          label: 'HTTP 302 paired with 23505',
          makeEnvelope: () => ({
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 302,
          }),
        },
        {
          label: 'HTTP 205 paired with 23505',
          makeEnvelope: () => ({
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 205,
          }),
        },
      ];

      for (const stage of stages) {
        for (const tc of cases) {
          resetPlaceClaimsRateLimitersForTests();
          setPlaceClaimsTestOverrides({
            adminClient: makeMockClient(({ table, op, callIndex }) => {
              if (table === 'place_details') {
                if (stage === 'place_details') return tc.makeEnvelope(false);
                return {
                  data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
                  error: null,
                  status: 200,
                };
              }
              if (table === 'master_products') {
                if (stage === 'master_products') return tc.makeEnvelope(false);
                return { data: { item_id: ITEM_ID }, error: null, status: 200 };
              }
              if (table === 'business_claims' && op === 'select') {
                if (stage === 'verified_check' && callIndex === 1) {
                  return tc.makeEnvelope(true);
                }
                if (stage === 'pending_check' && callIndex === 2) {
                  return tc.makeEnvelope(true);
                }
                return { data: [], error: null, status: 200 };
              }
              if (table === 'business_claims' && op === 'insert') {
                return tc.makeEnvelope(false);
              }
              return { data: null, error: null, status: 200 };
            }),
            authenticate: makeAuthStub(),
          });

          const res = await postPlaceClaim(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
              {
                method: 'POST',
                headers: {
                  Authorization: 'Bearer valid-user-token',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  verification_method: 'manual_docs',
                  business_email: 'owner@phohanoi.vn',
                }),
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `POST /places/[id]/claim stage=${stage} (${tc.label}): expected 503`
          );
          assertPrivateNoStore(
            res,
            `POST /places/[id]/claim stage=${stage} (${tc.label})`
          );
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'QUERY_FAILED');
        }
      }
    });

    it('fails closed with 503 on PATCH /api/v1/rate/places/[id]/claim across all stages', async () => {
      const stages = ['pending_fetch', 'verified_check', 'update'] as const;

      for (const stage of stages) {
        for (const tc of ROUTE_FAILURE_CASES) {
          let updateCalled = false;
          resetPlaceClaimsRateLimitersForTests();
          setPlaceClaimsTestOverrides({
            adminClient: makeMockClient(({ table, op, callIndex }) => {
              if (table === 'place_details') {
                return {
                  data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
                  error: null,
                  status: 200,
                };
              }
              if (table === 'master_products') {
                return { data: { item_id: ITEM_ID }, error: null, status: 200 };
              }
              if (table === 'business_claims' && op === 'select') {
                if (callIndex === 1) {
                  if (stage === 'pending_fetch') return tc.makeEnvelope(true);
                  return {
                    data: [makeHealthyClaimRow()],
                    error: null,
                    status: 200,
                  };
                }
                if (stage === 'verified_check') return tc.makeEnvelope(true);
                return { data: [], error: null, status: 200 };
              }
              if (table === 'merchants' && op === 'select') {
                return { data: [], error: null, status: 200 };
              }
              if (table === 'business_claims' && op === 'update') {
                updateCalled = true;
                return tc.makeEnvelope(false);
              }
              return { data: null, error: null, status: 200 };
            }),
            authenticate: makeAuthStub(),
            resolveTxt: async () => [[`rate-verify=${DNS_TOKEN}`]],
          });

          const res = await patchPlaceClaim(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
              {
                method: 'PATCH',
                headers: { Authorization: 'Bearer valid-user-token' },
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `PATCH /places/[id]/claim stage=${stage} (${tc.label}): expected 503`
          );
          if (stage === 'update') {
            assert.equal(
              updateCalled,
              true,
              `PATCH /places/[id]/claim stage=update (${tc.label}) must reach update`
            );
          }
          assertPrivateNoStore(
            res,
            `PATCH /places/[id]/claim stage=${stage} (${tc.label})`
          );
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'QUERY_FAILED');
        }
      }
    });

    it('fails closed with 503 on GET /api/v1/rate/admin/place-claims (never 200 empty list)', async () => {
      for (const tc of ROUTE_FAILURE_CASES) {
        setPlaceClaimsTestOverrides({
          adminClient: makeMockClient(() => tc.makeEnvelope(true)),
        });

        const res = await getAdminClaims(
          new NextRequest(
            'http://localhost/api/v1/rate/admin/place-claims?status=pending',
            { headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET } }
          )
        );
        assert.equal(
          res.status,
          503,
          `GET /admin/place-claims (${tc.label}): expected 503`
        );
        assertPrivateNoStore(res, `GET /admin/place-claims (${tc.label})`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    });

    it('fails closed with 503 on PATCH /api/v1/rate/admin/place-claims across all stages', async () => {
      const stages = [
        'fetch',
        'conflict_check',
        'place_details_dns_fallback',
        'update',
      ] as const;

      for (const stage of stages) {
        for (const tc of ROUTE_FAILURE_CASES) {
          let updateCalled = false;
          setPlaceClaimsTestOverrides({
            adminClient: makeMockClient(({ table, op, callIndex }) => {
              if (table === 'business_claims' && op === 'select') {
                if (callIndex === 1) {
                  if (stage === 'fetch') return tc.makeEnvelope(false);
                  return {
                    data: makeHealthyClaimRow({
                      metadata: { place_id: PLACE_ID },
                    }),
                    error: null,
                    status: 200,
                  };
                }
                if (stage === 'conflict_check') return tc.makeEnvelope(true);
                return { data: [], error: null, status: 200 };
              }
              if (table === 'place_details') {
                if (stage === 'place_details_dns_fallback') {
                  return tc.makeEnvelope(false);
                }
                return {
                  data: { website: 'https://phohanoi.vn' },
                  error: null,
                  status: 200,
                };
              }
              if (table === 'merchants' && op === 'select') {
                return { data: [], error: null, status: 200 };
              }
              if (table === 'business_claims' && op === 'update') {
                updateCalled = true;
                return tc.makeEnvelope(false);
              }
              return { data: null, error: null, status: 200 };
            }),
            resolveTxt: async () => [[`rate-verify=${DNS_TOKEN}`]],
          });

          const res = await patchAdminClaim(
            new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
              method: 'PATCH',
              headers: {
                'X-Rate-Moderation-Secret': ADMIN_SECRET,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                claim_id: CLAIM_ID,
                status: 'verified',
                reviewed_by: 'ops-wave135',
              }),
            })
          );
          assert.equal(
            res.status,
            503,
            `PATCH /admin/place-claims stage=${stage} (${tc.label}): expected 503`
          );
          if (stage === 'update') {
            assert.equal(
              updateCalled,
              true,
              `PATCH /admin/place-claims stage=update (${tc.label}) must reach update`
            );
          }
          assertPrivateNoStore(
            res,
            `PATCH /admin/place-claims stage=${stage} (${tc.label})`
          );
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'QUERY_FAILED');
        }
      }
    });
  });
});
