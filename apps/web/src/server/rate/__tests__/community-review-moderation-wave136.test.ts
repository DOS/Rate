import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import type { ReviewItem } from '@/lib/rate-domain-core';
import {
  handleAdminReviewsGet,
  handleAdminReviewsPatch,
} from '../admin-reviews-handler';
import {
  autoModerateCommunityReview,
  communityModerationPostgrestFailureStatus,
  extractCommitVerdictRow,
  isSchemaUnavailableModerationEnvelopeFailure,
  validateCommunityModerationPostgrestEnvelope,
} from '../community-review-moderation';
import {
  isSchemaUnavailableError,
  type PlacePhotosAdminClient,
} from '../place-photos';
import { isMissingRpcError } from '../request-auth';

const REVIEW_ID = '11111111-1111-4111-8111-111111115216';
const MASTER_ID = '22222222-2222-4222-8222-222222225216';
const USER_ID = '33333333-3333-4333-8333-333333335216';

class CustomEnvelope {
  data: unknown;
  error: unknown;
  status: number;
  constructor(data: unknown, status = 200) {
    this.data = data;
    this.error = null;
    this.status = status;
  }
}

class CustomRow {
  id = REVIEW_ID;
  applied = true;
  review_id = REVIEW_ID;
  master_product_id = MASTER_ID;
  item_id = null;
  verdict = 'authentic';
  flag_category = null;
  include_in_rating = true;
  reason = null;
  helpfulness_weight = 1;
}

function makeCleanReview(overrides?: Partial<ReviewItem>): ReviewItem {
  return {
    id: REVIEW_ID,
    author_name: 'Minh Quan',
    rating_star: 5,
    rating_exact: 4.8,
    comment:
      'Dung duoc 3 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
    variation: '256GB Black',
    created_at: '2026-12-26T00:00:00.000Z',
    is_verified_buyer: false,
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 0,
    criteria_ratings: { battery: 5, screen: 4.5 },
    verdict: 'unanalyzed',
    flag_category: 'authentic',
    include_in_rating: false,
    reason: null,
    signals: null,
    fake_probability: 0,
    ...overrides,
  };
}

function makeHealthyVerdictRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    applied: true,
    review_id: REVIEW_ID,
    master_product_id: MASTER_ID,
    item_id: null,
    verdict: 'authentic',
    flag_category: null,
    include_in_rating: true,
    reason: null,
    helpfulness_weight: 1,
    ...overrides,
  };
}

function makeSparseArray(): unknown[] {
  const arr: unknown[] = [];
  arr.length = 1;
  return arr;
}

function makeTrailingHoleArray(first: unknown): unknown[] {
  const arr: unknown[] = [first];
  arr.length = 2;
  return arr;
}

function makeThrowingElementArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('element getter exploded');
    },
  });
  return arr;
}

function makeThrowingLengthArrayProxy(): unknown {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length getter exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeRevokedProxy(): unknown {
  const revocable = Proxy.revocable(
    { data: [], error: null, status: 200, applied: true, review_id: REVIEW_ID },
    {}
  );
  revocable.revoke();
  return revocable.proxy;
}

function makeRawEnvelopeAdminClient(options: {
  reviewsResponse?: () => Promise<unknown>;
  rpcResponse?: () => Promise<unknown>;
  reviewFlagsResponse?: () => Promise<unknown>;
  storedReviewResponse?: () => Promise<unknown>;
  reviewPointsResponse?: () => Promise<unknown>;
  masterProductsResponse?: () => Promise<unknown>;
  rejectionsResponse?: (attempt: number) => Promise<unknown>;
  deletedSubmissionsResponse?: () => Promise<unknown>;
  onRpc?: () => void;
}): PlacePhotosAdminClient {
  let rejectionCalls = 0;
  const rateSchema = {
    from(table: string) {
      if (table === 'reviews') {
        const makeResult = () =>
          options.reviewsResponse
            ? options.reviewsResponse()
            : Promise.resolve({ data: [], error: null, status: 200 });
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: () =>
            options.storedReviewResponse
              ? options.storedReviewResponse()
              : Promise.resolve({
                  data: {
                    author_name: 'Minh Quan',
                    rating_star: 5,
                    rating_exact: 4.8,
                    comment:
                      'Dung duoc 3 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
                    verdict: null,
                    variation: '256GB Black',
                  },
                  error: null,
                  status: 200,
                }),
          then(
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) {
            return makeResult().then(onFulfilled, onRejected);
          },
        };
        return chain;
      }
      if (table === 'review_flags') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    return options.reviewFlagsResponse
                      ? options.reviewFlagsResponse()
                      : Promise.resolve({
                          data: {
                            generation: 1,
                            input_hash: 'hash-1',
                            verdict: 'unanalyzed',
                            flag_category: null,
                            include_in_rating: false,
                            reason: null,
                          },
                          error: null,
                          status: 200,
                        });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_points') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return options.reviewPointsResponse
                      ? options.reviewPointsResponse()
                      : Promise.resolve({ data: [], error: null, status: 200 });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'master_products') {
        return {
          select() {
            return {
              in() {
                return Promise.resolve({ data: [], error: null, status: 200 });
              },
              eq() {
                return {
                  maybeSingle() {
                    return options.masterProductsResponse
                      ? options.masterProductsResponse()
                      : Promise.resolve({
                          data: { item_id: null },
                          error: null,
                          status: 200,
                        });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_moderation_rejections') {
        return {
          select() {
            return {
              in() {
                return {
                  is() {
                    return {
                      or() {
                        return {
                          limit() {
                            rejectionCalls += 1;
                            return options.rejectionsResponse
                              ? options.rejectionsResponse(rejectionCalls)
                              : Promise.resolve({
                                  data: [],
                                  error: null,
                                  status: 200,
                                });
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_deleted_submissions') {
        return {
          select() {
            return {
              eq() {
                return {
                  gt() {
                    return {
                      limit() {
                        return options.deletedSubmissionsResponse
                          ? options.deletedSubmissionsResponse()
                          : Promise.resolve({
                              data: [],
                              error: null,
                              status: 200,
                            });
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            in() {
              return Promise.resolve({ data: [], error: null, status: 200 });
            },
            eq() {
              return {
                maybeSingle() {
                  return Promise.resolve({
                    data: null,
                    error: null,
                    status: 200,
                  });
                },
              };
            },
          };
        },
      };
    },
    rpc() {
      options.onRpc?.();
      return options.rpcResponse
        ? options.rpcResponse()
        : Promise.resolve({
            data: [makeHealthyVerdictRow()],
            error: null,
            status: 200,
          });
    },
  };

  return {
    schema(name: string) {
      assert.equal(name, 'rate');
      return rateSchema;
    },
  } as unknown as PlacePhotosAdminClient;
}

const OUTAGE_HTTP_STATUSES: ReadonlyArray<number | string> = [
  0,
  100,
  102,
  103,
  204,
  205,
  300,
  301,
  302,
  304,
  307,
  308,
  429,
  500,
  502,
  503,
  504,
  '0',
  '100',
  '102',
  '204',
  '205',
  '301',
  '302',
  '304',
  '307',
  '429',
  '500',
  '503',
];

const SPOOFED_SCHEMA_ERRORS: ReadonlyArray<Record<string, unknown>> = [
  { code: 'PGRST205', message: "Could not find the table 'rate.review_flags'" },
  {
    code: 'PGRST202',
    message: 'Could not find the function rate.commit_community_review_verdict',
  },
  {
    code: '42883',
    message: 'function rate.commit_community_review_verdict does not exist',
  },
  { code: '42P01', message: 'relation "rate.review_flags" does not exist' },
  { status: 404, message: 'Not Found' },
];

describe('Wave 136: community-review-moderation PostgREST envelope & RPC row hardening (DOS/Rate#5216)', () => {
  describe('validateCommunityModerationPostgrestEnvelope', () => {
    test('rejects non-plain envelopes (Date, Map, Set, RegExp, class instance, custom proto, revoked proxy, own __proto__)', () => {
      const modes = [true, false, 'rpc_row'] as const;
      const makeInvalidEnvelopes = (
        mode: (typeof modes)[number]
      ): ReadonlyArray<{ readonly label: string; readonly value: unknown }> => {
        const sampleData =
          mode === true
            ? []
            : mode === 'rpc_row'
              ? [makeHealthyVerdictRow()]
              : null;
        const ownProtoDefined = { data: sampleData, error: null, status: 200 };
        Object.defineProperty(ownProtoDefined, '__proto__', {
          value: { polluted: true },
          enumerable: true,
          configurable: true,
        });
        const throwingStatus = { data: sampleData, error: null };
        Object.defineProperty(throwingStatus, 'status', {
          enumerable: true,
          get() {
            throw new Error('status getter exploded');
          },
        });
        const throwingError = { data: sampleData, status: 200 };
        Object.defineProperty(throwingError, 'error', {
          enumerable: true,
          get() {
            throw new Error('error getter exploded');
          },
        });
        const nullProtoWithOwnProto = Object.create(null) as Record<
          string,
          unknown
        >;
        nullProtoWithOwnProto.data = sampleData;
        nullProtoWithOwnProto.error = null;
        nullProtoWithOwnProto.status = 200;
        nullProtoWithOwnProto['__proto__'] = { polluted: true };

        return [
          {
            label: 'Date with own data/error/status',
            value: Object.assign(new Date(), {
              data: sampleData,
              error: null,
              status: 200,
            }),
          },
          {
            label: 'Map with own data/error/status',
            value: Object.assign(new Map(), {
              data: sampleData,
              error: null,
              status: 200,
            }),
          },
          {
            label: 'Set with own data/error/status',
            value: Object.assign(new Set(), {
              data: sampleData,
              error: null,
              status: 200,
            }),
          },
          {
            label: 'RegExp with own data/error/status',
            value: Object.assign(/mod/, {
              data: sampleData,
              error: null,
              status: 200,
            }),
          },
          {
            label: 'custom class instance',
            value: new CustomEnvelope(sampleData, 200),
          },
          {
            label: 'custom prototype object',
            value: Object.setPrototypeOf(
              { data: sampleData, error: null, status: 200 },
              { inherited: true }
            ),
          },
          {
            label: 'JSON.parse own __proto__ envelope',
            value: JSON.parse(
              `{"__proto__":{"polluted":true},"data":${JSON.stringify(sampleData)},"error":null,"status":200}`
            ),
          },
          {
            label: 'defineProperty own __proto__ envelope',
            value: ownProtoDefined,
          },
          {
            label: 'null-prototype envelope with own __proto__',
            value: nullProtoWithOwnProto,
          },
          {
            label: 'revoked proxy envelope',
            value: makeRevokedProxy(),
          },
          {
            label: 'throwing status getter',
            value: throwingStatus,
          },
          {
            label: 'throwing error getter',
            value: throwingError,
          },
        ];
      };

      for (const mode of modes) {
        for (const { label, value } of makeInvalidEnvelopes(mode)) {
          const res = validateCommunityModerationPostgrestEnvelope(value, {
            expectArray: mode,
          } as { expectArray: true });
          assert.equal(
            res.ok,
            false,
            `${label} (mode=${String(mode)}) must be rejected`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true, `${label}: malformed`);
            assert.equal(
              res.errorLessNon2xx,
              false,
              `${label}: errorLessNon2xx`
            );
            assert.equal(
              isSchemaUnavailableModerationEnvelopeFailure(res, {
                includeMissingRpc: true,
              }),
              false,
              `${label}: must not be schema_unavailable`
            );
            assert.equal(
              communityModerationPostgrestFailureStatus(res),
              503,
              `${label}: must map to 503`
            );
          }
        }
      }
    });

    test('accepts clean null-prototype plain envelopes and null-prototype rows', () => {
      const row = Object.assign(Object.create(null), makeHealthyVerdictRow());
      const listEnv = Object.assign(Object.create(null), {
        data: [row],
        error: null,
        status: 200,
      });
      const listRes = validateCommunityModerationPostgrestEnvelope(listEnv, {
        expectArray: true,
      });
      assert.equal(listRes.ok, true);
      if (listRes.ok) {
        assert.equal(listRes.data.length, 1);
      }

      const singleEnv = Object.assign(Object.create(null), {
        data: row,
        error: null,
        status: 200,
      });
      const singleRes = validateCommunityModerationPostgrestEnvelope(
        singleEnv,
        { expectArray: false }
      );
      assert.equal(singleRes.ok, true);

      const rpcEnv = Object.assign(Object.create(null), {
        data: row,
        error: null,
        status: 200,
      });
      const rpcRes = validateCommunityModerationPostgrestEnvelope(rpcEnv, {
        expectArray: 'rpc_row',
      });
      assert.equal(rpcRes.ok, true);
    });

    test('fails closed on 0, 1xx, 204, 205, 3xx, 429, and 5xx across all 3 modes and masks spoofed PGRST205/PGRST202/42883', () => {
      const modes = [true, false, 'rpc_row'] as const;

      for (const rawStatus of OUTAGE_HTTP_STATUSES) {
        const expectedStatus = Number(rawStatus);
        for (const mode of modes) {
          // 1. Error-less outage status
          const errorLess = validateCommunityModerationPostgrestEnvelope(
            {
              status: rawStatus,
              data:
                mode === true
                  ? []
                  : mode === 'rpc_row'
                    ? [makeHealthyVerdictRow()]
                    : null,
              error: null,
            },
            { expectArray: mode } as { expectArray: true }
          );
          assert.equal(
            errorLess.ok,
            false,
            `error-less status ${String(rawStatus)} (mode=${String(mode)}) must fail`
          );
          if (!errorLess.ok) {
            assert.equal(errorLess.status, expectedStatus);
            assert.equal(errorLess.malformed, false);
            assert.equal(errorLess.errorLessNon2xx, true);
            assert.equal(isSchemaUnavailableError(errorLess.error), false);
            assert.equal(
              isMissingRpcError(errorLess.error as { code?: string }),
              false
            );
            assert.equal(
              isSchemaUnavailableModerationEnvelopeFailure(errorLess, {
                includeMissingRpc: true,
              }),
              false
            );
            assert.equal(
              communityModerationPostgrestFailureStatus(errorLess),
              503
            );
          }

          // 2. Spoofed missing-schema / missing-RPC codes on outage status
          for (const spoofedError of SPOOFED_SCHEMA_ERRORS) {
            const masked = validateCommunityModerationPostgrestEnvelope(
              {
                status: rawStatus,
                data: null,
                error: spoofedError,
              },
              { expectArray: mode } as { expectArray: true }
            );
            assert.equal(
              masked.ok,
              false,
              `status ${String(rawStatus)} with ${String(spoofedError.code ?? spoofedError.status)} must fail`
            );
            if (!masked.ok) {
              assert.equal(masked.status, expectedStatus);
              assert.equal(masked.malformed, false);
              assert.equal(masked.errorLessNon2xx, false);
              assert.equal(isSchemaUnavailableError(masked.error), false);
              assert.equal(
                isMissingRpcError(masked.error as { code?: string }),
                false
              );
              assert.notEqual(masked.error, spoofedError);
              assert.equal(
                isSchemaUnavailableModerationEnvelopeFailure(masked, {
                  includeMissingRpc: true,
                }),
                false
              );
              assert.equal(
                communityModerationPostgrestFailureStatus(masked),
                503
              );
            }
          }

          // 3. Genuine non-schema upstream error is preserved while still failing closed as 503
          const genericErr = { code: '57014', message: 'statement timeout' };
          const withGeneric = validateCommunityModerationPostgrestEnvelope(
            {
              status: rawStatus,
              data: null,
              error: genericErr,
            },
            { expectArray: mode } as { expectArray: true }
          );
          assert.equal(withGeneric.ok, false);
          if (!withGeneric.ok) {
            assert.equal(withGeneric.status, expectedStatus);
            assert.equal(withGeneric.malformed, false);
            assert.equal(withGeneric.errorLessNon2xx, false);
            assert.equal(withGeneric.error, genericErr);
            assert.equal(
              isSchemaUnavailableModerationEnvelopeFailure(withGeneric, {
                includeMissingRpc: true,
              }),
              false
            );
            assert.equal(
              communityModerationPostgrestFailureStatus(withGeneric),
              503
            );
          }
        }
      }
    });

    test('fails closed as 503 with errorLessNon2xx=true on error-less 4xx (400/401/403/404) while preserving genuine 4xx errors', () => {
      for (const status of [400, 401, 403, 404, 409]) {
        for (const mode of [true, false, 'rpc_row'] as const) {
          const res = validateCommunityModerationPostgrestEnvelope(
            {
              status,
              data: mode === true ? [] : null,
              error: null,
            },
            { expectArray: mode } as { expectArray: true }
          );
          assert.equal(res.ok, false);
          if (!res.ok) {
            assert.equal(res.status, status);
            assert.equal(res.malformed, false);
            assert.equal(res.errorLessNon2xx, true);
            assert.equal(
              isSchemaUnavailableModerationEnvelopeFailure(res, {
                includeMissingRpc: true,
              }),
              false
            );
            assert.equal(communityModerationPostgrestFailureStatus(res), 503);
          }
        }
      }

      // Genuine 404 with PGRST205 remains schema_unavailable
      const genuineMissingTable = validateCommunityModerationPostgrestEnvelope(
        {
          status: 404,
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
        },
        { expectArray: true }
      );
      assert.equal(genuineMissingTable.ok, false);
      if (!genuineMissingTable.ok) {
        assert.equal(genuineMissingTable.errorLessNon2xx, false);
        assert.equal(
          isSchemaUnavailableModerationEnvelopeFailure(genuineMissingTable),
          true
        );
      }

      // Genuine 404 with PGRST202 remains missing RPC when includeMissingRpc=true
      const genuineMissingRpc = validateCommunityModerationPostgrestEnvelope(
        {
          status: 404,
          data: null,
          error: { code: 'PGRST202', message: 'function missing' },
        },
        { expectArray: 'rpc_row' }
      );
      assert.equal(genuineMissingRpc.ok, false);
      if (!genuineMissingRpc.ok) {
        assert.equal(genuineMissingRpc.errorLessNon2xx, false);
        assert.equal(
          isSchemaUnavailableModerationEnvelopeFailure(genuineMissingRpc, {
            includeMissingRpc: true,
          }),
          true
        );
      }

      // Genuine 400 non-schema DB error maps to 500 (not 503)
      const genuineDbError = validateCommunityModerationPostgrestEnvelope(
        {
          status: 400,
          data: null,
          error: { code: '22P02', message: 'invalid input syntax' },
        },
        { expectArray: true }
      );
      assert.equal(genuineDbError.ok, false);
      if (!genuineDbError.ok) {
        assert.equal(genuineDbError.errorLessNon2xx, false);
        assert.equal(
          isSchemaUnavailableModerationEnvelopeFailure(genuineDbError),
          false
        );
        assert.equal(
          communityModerationPostgrestFailureStatus(genuineDbError),
          500
        );
      }
    });

    test('strictly rejects non-plain objects, own __proto__, sparse arrays, non-plain elements, and throwing getters in data for all 3 modes', () => {
      const badRowObjects: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'Date', value: new Date() },
        { label: 'Map', value: new Map() },
        { label: 'Set', value: new Set() },
        { label: 'RegExp', value: /row/ },
        { label: 'CustomRow instance', value: new CustomRow() },
        {
          label: 'custom prototype row',
          value: Object.setPrototypeOf(makeHealthyVerdictRow(), { extra: 1 }),
        },
        {
          label: 'own __proto__ JSON row',
          value: JSON.parse(
            `{"__proto__":{"polluted":true},"applied":true,"review_id":"${REVIEW_ID}"}`
          ),
        },
        { label: 'revoked proxy row', value: makeRevokedProxy() },
      ];

      // expectArray: true
      const badArrayData: ReadonlyArray<{
        readonly label: string;
        readonly data: unknown;
      }> = [
        { label: 'sparse array (hole at 0)', data: makeSparseArray() },
        {
          label: 'sparse array (hole at 1)',
          data: makeTrailingHoleArray({ id: REVIEW_ID }),
        },
        {
          label: 'throwing element getter array',
          data: makeThrowingElementArray(),
        },
        {
          label: 'throwing length getter proxy',
          data: makeThrowingLengthArrayProxy(),
        },
        { label: 'array containing null', data: [null] },
        { label: 'array containing primitive', data: ['row'] },
        { label: 'array containing nested array', data: [[]] },
        ...badRowObjects.map(({ label, value }) => ({
          label: `array containing ${label}`,
          data: [value],
        })),
      ];

      for (const { label, data } of badArrayData) {
        const listRes = validateCommunityModerationPostgrestEnvelope(
          { status: 200, data, error: null },
          { expectArray: true }
        );
        assert.equal(
          listRes.ok,
          false,
          `expectArray:true must reject ${label}`
        );
        if (!listRes.ok) {
          assert.equal(listRes.malformed, true);
          assert.equal(listRes.errorLessNon2xx, false);
          assert.equal(communityModerationPostgrestFailureStatus(listRes), 503);
        }

        const rpcArrRes = validateCommunityModerationPostgrestEnvelope(
          { status: 200, data, error: null },
          { expectArray: 'rpc_row' }
        );
        assert.equal(
          rpcArrRes.ok,
          false,
          `expectArray:'rpc_row' must reject ${label}`
        );
        if (!rpcArrRes.ok) {
          assert.equal(rpcArrRes.malformed, true);
          assert.equal(rpcArrRes.errorLessNon2xx, false);
          assert.equal(
            communityModerationPostgrestFailureStatus(rpcArrRes),
            503
          );
        }
      }

      // expectArray: false and expectArray: 'rpc_row' with non-plain single object
      for (const { label, value } of badRowObjects) {
        const singleRes = validateCommunityModerationPostgrestEnvelope(
          { status: 200, data: value, error: null },
          { expectArray: false }
        );
        assert.equal(
          singleRes.ok,
          false,
          `expectArray:false must reject ${label}`
        );
        if (!singleRes.ok) {
          assert.equal(singleRes.malformed, true);
          assert.equal(
            communityModerationPostgrestFailureStatus(singleRes),
            503
          );
        }

        const rpcObjRes = validateCommunityModerationPostgrestEnvelope(
          { status: 200, data: value, error: null },
          { expectArray: 'rpc_row' }
        );
        assert.equal(
          rpcObjRes.ok,
          false,
          `expectArray:'rpc_row' must reject single ${label}`
        );
        if (!rpcObjRes.ok) {
          assert.equal(rpcObjRes.malformed, true);
          assert.equal(
            communityModerationPostgrestFailureStatus(rpcObjRes),
            503
          );
        }
      }
    });
  });

  describe('isSchemaUnavailableModerationEnvelopeFailure & communityModerationPostgrestFailureStatus', () => {
    test('returns false / 503 for malformed, errorLessNon2xx, 0, 1xx, 204, 205, 3xx, 429, >= 500, and transient codes', () => {
      const schemaErr = { code: 'PGRST205', message: 'table missing' };
      const rpcErr = { code: 'PGRST202', message: 'function missing' };

      const outageFixtures = [
        // Mock without errorLessNon2xx verifies type compatibility
        { ok: false as const, error: schemaErr, status: 100, malformed: false },
        { ok: false as const, error: rpcErr, status: 102, malformed: false },
        { ok: false as const, error: schemaErr, status: 205, malformed: false },
        { ok: false as const, error: rpcErr, status: 301, malformed: false },
        { ok: false as const, error: schemaErr, status: 302, malformed: false },
        { ok: false as const, error: schemaErr, status: 304, malformed: false },
        { ok: false as const, error: rpcErr, status: 307, malformed: false },
        { ok: false as const, error: schemaErr, status: 0, malformed: false },
        { ok: false as const, error: schemaErr, status: 204, malformed: false },
        { ok: false as const, error: rpcErr, status: 429, malformed: false },
        { ok: false as const, error: schemaErr, status: 500, malformed: false },
        { ok: false as const, error: rpcErr, status: 503, malformed: false },
        { ok: false as const, error: schemaErr, status: 404, malformed: true },
        {
          ok: false as const,
          error: schemaErr,
          status: 404,
          malformed: false,
          errorLessNon2xx: true,
        },
        {
          ok: false as const,
          error: { code: 'PGRST002', message: 'schema cache retry' },
          status: 404,
          malformed: false,
          errorLessNon2xx: false,
        },
        {
          ok: false as const,
          error: {
            code: 'PGRST003',
            message: 'timed out acquiring connection',
          },
          status: null,
          malformed: false,
          errorLessNon2xx: false,
        },
        {
          ok: false as const,
          error: schemaErr,
          status: Number.NaN,
          malformed: false,
        },
      ];

      for (const fixture of outageFixtures) {
        assert.equal(
          isSchemaUnavailableModerationEnvelopeFailure(fixture, {
            includeMissingRpc: true,
          }),
          false,
          `expected false for status=${String(fixture.status)} malformed=${String(fixture.malformed)}`
        );
        assert.equal(
          communityModerationPostgrestFailureStatus(fixture),
          503,
          `expected 503 for status=${String(fixture.status)} malformed=${String(fixture.malformed)}`
        );
      }

      // Revoked proxy error does not throw
      const revokedFailure = {
        ok: false as const,
        error: makeRevokedProxy(),
        status: 404,
        malformed: false,
        errorLessNon2xx: false,
      };
      assert.equal(
        isSchemaUnavailableModerationEnvelopeFailure(revokedFailure, {
          includeMissingRpc: true,
        }),
        false
      );
    });
  });

  describe('extractCommitVerdictRow', () => {
    test('extracts valid plain object, null-prototype object, and dense 1-element array', () => {
      const row = makeHealthyVerdictRow({ helpfulness_weight: '0.75' });
      const fromObj = extractCommitVerdictRow(row);
      assert.ok(fromObj);
      assert.equal(fromObj.applied, true);
      assert.equal(fromObj.review_id, REVIEW_ID);
      assert.equal(fromObj.helpfulness_weight, 0.75);

      const fromArr = extractCommitVerdictRow([
        makeHealthyVerdictRow({ helpfulness_weight: '   ' }),
      ]);
      assert.ok(fromArr);
      assert.equal(fromArr.applied, true);
      assert.equal(fromArr.helpfulness_weight, null);

      const nullProto = Object.assign(
        Object.create(null),
        makeHealthyVerdictRow({ applied: false })
      );
      const fromNullProto = extractCommitVerdictRow(nullProto);
      assert.ok(fromNullProto);
      assert.equal(fromNullProto.applied, false);
    });

    test('returns null cleanly for non-plain objects, prototype-inherited applied: true, own __proto__, sparse arrays, revoked proxies, and throwing getters', () => {
      const inheritedApplied = Object.create({
        applied: true,
        review_id: REVIEW_ID,
      });

      const inheritedAppliedWithOwnId = Object.assign(
        Object.create({ applied: true }),
        { review_id: REVIEW_ID }
      );

      const customProtoApplied = Object.setPrototypeOf(
        { review_id: REVIEW_ID },
        { applied: true }
      );

      const ownProtoRow = JSON.parse(
        `{"__proto__":{"polluted":true},"applied":true,"review_id":"${REVIEW_ID}"}`
      );

      const throwingFields = [
        'applied',
        'review_id',
        'master_product_id',
        'item_id',
        'verdict',
        'flag_category',
        'include_in_rating',
        'reason',
        'helpfulness_weight',
      ] as const;

      const throwingRowCases = throwingFields.map((field) => {
        const obj = makeHealthyVerdictRow();
        Object.defineProperty(obj, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`getter exploded on ${field}`);
          },
        });
        return { label: `throwing getter on ${field}`, value: obj };
      });

      const invalidCases: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'empty array', value: [] },
        {
          label: 'Date with own fields',
          value: Object.assign(new Date(), makeHealthyVerdictRow()),
        },
        {
          label: 'Map with own fields',
          value: Object.assign(new Map(), makeHealthyVerdictRow()),
        },
        { label: 'CustomRow class instance', value: new CustomRow() },
        { label: 'array with CustomRow instance', value: [new CustomRow()] },
        {
          label: 'prototype-inherited applied & review_id',
          value: inheritedApplied,
        },
        {
          label: 'prototype-inherited applied with own review_id',
          value: inheritedAppliedWithOwnId,
        },
        {
          label: 'setPrototypeOf inherited applied',
          value: customProtoApplied,
        },
        { label: 'own __proto__ key', value: ownProtoRow },
        { label: 'sparse array (hole at 0)', value: makeSparseArray() },
        {
          label: 'sparse array (hole at 1)',
          value: makeTrailingHoleArray(makeHealthyVerdictRow()),
        },
        {
          label: 'array with throwing element 0',
          value: makeThrowingElementArray(),
        },
        {
          label: 'array proxy with throwing length',
          value: makeThrowingLengthArrayProxy(),
        },
        { label: 'revoked proxy', value: makeRevokedProxy() },
        {
          label: 'array containing revoked proxy',
          value: [makeRevokedProxy()],
        },
        ...throwingRowCases,
        ...throwingRowCases.map(({ label, value }) => ({
          label: `array containing ${label}`,
          value: [value],
        })),
      ];

      for (const { label, value } of invalidCases) {
        assert.equal(
          extractCommitVerdictRow(value),
          null,
          `extractCommitVerdictRow must return null for ${label}`
        );
      }
    });
  });

  describe('end-to-end autoModerateCommunityReview outage behavior', () => {
    test('fails safe as skipped without calling RPC on 1xx/205/3xx/error-less 4xx/non-plain review_flags or snapshot envelopes', async () => {
      const badFlagResponses: readonly unknown[] = [
        { status: 100, data: null, error: null },
        {
          status: 102,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 205, data: null, error: null },
        {
          status: 302,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 304, data: null, error: null },
        { status: 403, data: null, error: null },
        { status: 404, data: null, error: null },
        new CustomEnvelope(
          { generation: 1, input_hash: 'h', verdict: 'unanalyzed' },
          200
        ),
        { status: 200, data: new Date(), error: null },
        makeRevokedProxy(),
      ];

      for (const payload of badFlagResponses) {
        let rpcCalled = false;
        const result = await autoModerateCommunityReview(
          {
            reviewId: REVIEW_ID,
            review: makeCleanReview(),
            userId: USER_ID,
            masterProductId: MASTER_ID,
          },
          {
            adminClient: makeRawEnvelopeAdminClient({
              reviewFlagsResponse: async () => payload,
              onRpc: () => {
                rpcCalled = true;
              },
            }),
            retryDelayMs: 0,
          }
        );
        assert.equal(result.decision, 'skipped');
        assert.equal(result.applied, false);
        assert.equal(result.revalidated, false);
        assert.equal(rpcCalled, false);
      }

      // Sparse / throwing / 304 review_points snapshot also fails safe as skipped
      for (const pointsPayload of [
        { status: 205, data: [], error: null },
        { status: 304, data: [], error: null },
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: makeThrowingElementArray(), error: null },
        { status: 200, data: [new Date()], error: null },
      ]) {
        let rpcCalled = false;
        const result = await autoModerateCommunityReview(
          {
            reviewId: REVIEW_ID,
            review: makeCleanReview(),
            userId: USER_ID,
            masterProductId: MASTER_ID,
          },
          {
            adminClient: makeRawEnvelopeAdminClient({
              reviewPointsResponse: async () => pointsPayload,
              onRpc: () => {
                rpcCalled = true;
              },
            }),
            retryDelayMs: 0,
          }
        );
        assert.equal(result.decision, 'skipped');
        assert.equal(result.applied, false);
        assert.equal(rpcCalled, false);
      }
    });

    test('retries once and fails closed (queue, no RPC) when moderation_rejections returns 1xx/205/3xx/429+spoofed/error-less 4xx/sparse/non-plain', async () => {
      const outagePayloads: readonly unknown[] = [
        { status: 100, data: [], error: null },
        { status: 205, data: [], error: null },
        { status: 301, data: [], error: null },
        {
          status: 302,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        {
          status: 307,
          data: null,
          error: { code: '42883', message: 'spoofed' },
        },
        {
          status: 429,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 403, data: [], error: null },
        { status: 404, data: [], error: null },
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: [new CustomRow()], error: null },
        new CustomEnvelope([], 200),
      ];

      for (const payload of outagePayloads) {
        let attempts = 0;
        let rpcCalled = false;
        const result = await autoModerateCommunityReview(
          {
            reviewId: REVIEW_ID,
            review: makeCleanReview(),
            userId: USER_ID,
            masterProductId: MASTER_ID,
          },
          {
            adminClient: makeRawEnvelopeAdminClient({
              rejectionsResponse: async (attempt) => {
                attempts = attempt;
                return payload;
              },
              onRpc: () => {
                rpcCalled = true;
              },
            }),
            retryDelayMs: 0,
          }
        );
        assert.equal(
          attempts,
          2,
          'outage should be treated as transient and retried once'
        );
        assert.equal(result.decision, 'queue');
        assert.equal(result.applied, false);
        assert.equal(rpcCalled, false);
      }
    });

    test('fails closed (queue, no RPC) when deleted_submissions returns 205/3xx/error-less 4xx/sparse/non-plain', async () => {
      for (const payload of [
        { status: 205, data: [], error: null },
        { status: 302, data: [], error: null },
        { status: 403, data: [], error: null },
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: [new Map()], error: null },
      ]) {
        let rpcCalled = false;
        const result = await autoModerateCommunityReview(
          {
            reviewId: REVIEW_ID,
            review: makeCleanReview(),
            userId: USER_ID,
            masterProductId: MASTER_ID,
          },
          {
            adminClient: makeRawEnvelopeAdminClient({
              deletedSubmissionsResponse: async () => payload,
              onRpc: () => {
                rpcCalled = true;
              },
            }),
            retryDelayMs: 0,
          }
        );
        assert.equal(result.decision, 'queue');
        assert.equal(result.applied, false);
        assert.equal(rpcCalled, false);
      }
    });

    test('treats 1xx/205/3xx/429+spoofed/error-less 4xx/non-plain/prototype-inherited RPC envelopes as skipped without revalidating', async () => {
      const inheritedApplied = Object.assign(Object.create({ applied: true }), {
        review_id: REVIEW_ID,
      });
      const throwingApplied = makeHealthyVerdictRow();
      Object.defineProperty(throwingApplied, 'applied', {
        enumerable: true,
        get() {
          throw new Error('applied getter exploded');
        },
      });

      const badRpcPayloads: readonly unknown[] = [
        { status: 100, data: [makeHealthyVerdictRow()], error: null },
        {
          status: 102,
          data: null,
          error: { code: 'PGRST202', message: 'spoofed' },
        },
        { status: 205, data: [makeHealthyVerdictRow()], error: null },
        { status: 301, data: [makeHealthyVerdictRow()], error: null },
        { status: 304, data: [makeHealthyVerdictRow()], error: null },
        {
          status: 429,
          data: null,
          error: { code: '42883', message: 'spoofed' },
        },
        { status: 403, data: null, error: null },
        { status: 404, data: null, error: null },
        new CustomEnvelope([makeHealthyVerdictRow()], 200),
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: [new CustomRow()], error: null },
        { status: 200, data: [inheritedApplied], error: null },
        { status: 200, data: [throwingApplied], error: null },
        { status: 200, data: makeRevokedProxy(), error: null },
      ];

      for (const payload of badRpcPayloads) {
        let revalidated = false;
        const result = await autoModerateCommunityReview(
          {
            reviewId: REVIEW_ID,
            review: makeCleanReview(),
            userId: USER_ID,
            masterProductId: MASTER_ID,
          },
          {
            adminClient: makeRawEnvelopeAdminClient({
              rpcResponse: async () => payload,
            }),
            revalidate: () => {
              revalidated = true;
            },
            retryDelayMs: 0,
          }
        );
        assert.equal(result.decision, 'skipped');
        assert.equal(result.applied, false);
        assert.equal(result.revalidated, false);
        assert.equal(revalidated, false);
      }
    });
  });

  describe('admin/reviews GET and PATCH handlers fail closed as 503 on Wave 136 envelopes', () => {
    const authorizedSecret = () => ({ configured: true, authorized: true });

    test('GET returns 503 QUERY_FAILED on 1xx, 205, 3xx, 429 with spoofed codes, error-less 403/404, non-plain envelopes, sparse arrays, and throwing getters', async () => {
      const payloads: readonly unknown[] = [
        { status: 100, data: [], error: null },
        {
          status: 102,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 205, data: [], error: null },
        { status: 301, data: [], error: null },
        {
          status: 302,
          data: null,
          error: { code: '42883', message: 'spoofed' },
        },
        { status: 304, data: [], error: null },
        { status: 307, data: [], error: null },
        {
          status: 429,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 403, data: [], error: null },
        { status: 404, data: [], error: null },
        new CustomEnvelope([], 200),
        Object.assign(new Map(), { data: [], error: null, status: 200 }),
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: makeThrowingElementArray(), error: null },
        { status: 200, data: [new CustomRow()], error: null },
      ];

      for (const payload of payloads) {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/admin/reviews?status=pending'
        );
        const res = await handleAdminReviewsGet(req, {
          verifySecret: authorizedSecret,
          adminClient: makeRawEnvelopeAdminClient({
            reviewsResponse: async () => payload,
          }),
        });
        assert.equal(res.status, 503);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    });

    test('PATCH returns 503 UPDATE_FAILED on 1xx, 205, 3xx, 429 with spoofed codes, error-less 403/404, non-plain rows, sparse arrays, prototype-inherited applied, and throwing getters', async () => {
      const inheritedApplied = Object.assign(Object.create({ applied: true }), {
        review_id: REVIEW_ID,
      });
      const throwingApplied = makeHealthyVerdictRow();
      Object.defineProperty(throwingApplied, 'applied', {
        enumerable: true,
        get() {
          throw new Error('applied getter exploded');
        },
      });

      const payloads: readonly unknown[] = [
        { status: 100, data: [makeHealthyVerdictRow()], error: null },
        {
          status: 102,
          data: null,
          error: { code: 'PGRST202', message: 'spoofed' },
        },
        { status: 205, data: [makeHealthyVerdictRow()], error: null },
        { status: 301, data: [makeHealthyVerdictRow()], error: null },
        {
          status: 302,
          data: null,
          error: { code: '42883', message: 'spoofed' },
        },
        { status: 304, data: [makeHealthyVerdictRow()], error: null },
        { status: 307, data: [makeHealthyVerdictRow()], error: null },
        {
          status: 429,
          data: null,
          error: { code: 'PGRST205', message: 'spoofed' },
        },
        { status: 403, data: null, error: null },
        { status: 404, data: null, error: null },
        new CustomEnvelope([makeHealthyVerdictRow()], 200),
        { status: 200, data: makeSparseArray(), error: null },
        { status: 200, data: makeThrowingElementArray(), error: null },
        { status: 200, data: [new CustomRow()], error: null },
        { status: 200, data: [inheritedApplied], error: null },
        { status: 200, data: [throwingApplied], error: null },
      ];

      for (const payload of payloads) {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/admin/reviews',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reviewId: REVIEW_ID,
              action: 'approve',
              generation: 1,
              inputHash: 'abc123',
            }),
          }
        );
        const res = await handleAdminReviewsPatch(req, {
          verifySecret: authorizedSecret,
          adminClient: makeRawEnvelopeAdminClient({
            rpcResponse: async () => payload,
          }),
        });
        assert.equal(res.status, 503);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'UPDATE_FAILED');
      }
    });
  });
});
