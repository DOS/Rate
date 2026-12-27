import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import {
  handleAdminReviewsGet,
  handleAdminReviewsPatch,
  type AdminCommunityReviewItem,
} from '../admin-reviews-handler';
import type { PlacePhotosAdminClient } from '../place-photos';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const REVIEW_ID_2 = '44444444-4444-4444-8444-444444444444';
const MASTER_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';

const AUTHORIZED_SECRET = () => ({ configured: true, authorized: true });

function makeValidRow(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: REVIEW_ID,
    product_id: PRODUCT_ID,
    item_id: null,
    author_name: 'Minh Anh',
    rating_star: 5,
    rating_exact: 4.5,
    comment: 'Solid build quality and reliable battery life.',
    verdict: 'Recommended',
    variation: '256GB',
    created_at: '2026-12-27T01:00:00Z',
    edited_at: null,
    helpfulness_weight: 1,
    products: { cluster_id: MASTER_ID, item_id: null },
    review_points: [],
    review_flags: {
      generation: 1,
      input_hash: 'cleanhash123',
      verdict: 'unanalyzed',
      flag_category: null,
      include_in_rating: false,
      reason: null,
      signals: {},
      detector: 'rate-community-guard',
      detector_version: 'v4-auto',
      analyzed_at: '2026-12-27T01:00:00Z',
    },
    ...overrides,
  };
}

function makeAdminClient(options: {
  reviewsData?: unknown;
  onLimit?: (limit: number) => void;
  onStatusEq?: (col: string, val: unknown) => void;
  rpcData?: unknown;
  throwOnSchemaCall?: number;
}): PlacePhotosAdminClient {
  let schemaCalls = 0;

  const rateSchema = {
    from(table: string) {
      if (table === 'reviews') {
        const result = Promise.resolve({
          status: 200,
          data: options.reviewsData ?? [],
          error: null,
        });
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            options.onStatusEq?.(col, val);
            return chain;
          },
          in: () => chain,
          order: () => chain,
          limit: (n: number) => {
            options.onLimit?.(n);
            return chain;
          },
          then: result.then.bind(result),
        };
        return chain;
      }
      if (table === 'master_products') {
        return {
          select() {
            return {
              in() {
                return Promise.resolve({
                  status: 200,
                  data: [
                    {
                      id: MASTER_ID,
                      name: 'Sony WH-1000XM5',
                      slug: 'sony-wh-1000xm5',
                    },
                  ],
                  error: null,
                });
              },
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      status: 200,
                      data: { slug: 'sony-wh-1000xm5', item_id: null },
                      error: null,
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
              return Promise.resolve({ status: 200, data: [], error: null });
            },
            eq() {
              return {
                async maybeSingle() {
                  return { status: 200, data: null, error: null };
                },
              };
            },
          };
        },
      };
    },
    async rpc() {
      return {
        status: 200,
        data: options.rpcData ?? [
          {
            applied: true,
            review_id: REVIEW_ID,
            master_product_id: MASTER_ID,
            item_id: null,
            verdict: 'authentic',
            flag_category: null,
            include_in_rating: true,
            reason: null,
            helpfulness_weight: 1,
          },
        ],
        error: null,
      };
    },
  };

  return {
    schema(name: string) {
      assert.equal(name, 'rate');
      schemaCalls += 1;
      if (
        options.throwOnSchemaCall !== undefined &&
        schemaCalls === options.throwOnSchemaCall
      ) {
        throw new Error('post-commit schema unavailable');
      }
      return rateSchema;
    },
  } as unknown as PlacePhotosAdminClient;
}

describe('Wave 157: writerCriterionPoints prototype collision hardening (DOS/Rate#5492)', () => {
  test('rejects __proto__, constructor, prototype, and Object.prototype keys without crashing', async () => {
    const forbiddenKeys = [
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
      '__proto__',
      'constructor',
      'prototype',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
      '__PROTO__',
      'Constructor',
      'ToString',
      '  toString  ',
      'battery\x00',
      'battery\n',
      'battery\uD800',
    ];

    const reviewPoints = [
      ...forbiddenKeys.map((criterionKey, idx) => ({
        criterion_key: criterionKey,
        kind: idx % 2 === 0 ? 'pro' : 'con',
        body: `Hostile point ${idx}`,
        method: 'writer',
      })),
      {
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Lasts two full days',
        method: 'writer',
      },
      {
        criterion_key: 'battery',
        kind: 'con',
        body: 'Slow wireless charging',
        method: 'writer',
      },
      {
        criterion_key: null,
        kind: 'pro',
        body: 'General positive note',
        method: 'writer',
      },
    ];

    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
    const res = await handleAdminReviewsGet(req, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({
        reviewsData: [makeValidRow({ review_points: reviewPoints })],
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { reviews: AdminCommunityReviewItem[] };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.reviews.length, 1);

    const review = body.data.reviews[0]!;
    assert.deepEqual(review.writer_pros, ['General positive note']);
    assert.deepEqual(review.writer_cons, []);
    assert.deepEqual(Object.keys(review.writer_criterion_points), ['battery']);
    assert.deepEqual(review.writer_criterion_points, {
      battery: {
        pros: ['Lasts two full days'],
        cons: ['Slow wireless charging'],
      },
    });
    assert.equal(
      Object.getPrototypeOf(review.writer_criterion_points),
      Object.prototype
    );
  });

  test('ignores runtime Object.prototype value and setter pollution when building writerCriterionPoints', async () => {
    const pollutedKey = 'wave157_battery_setter';
    const pollutedValueKey = 'wave157_screen_value';
    let setterTriggered = false;

    Object.defineProperty(Object.prototype, pollutedKey, {
      configurable: true,
      enumerable: false,
      get() {
        return 'hijacked';
      },
      set() {
        setterTriggered = true;
        throw new Error('inherited setter must never fire');
      },
    });
    Object.defineProperty(Object.prototype, pollutedValueKey, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: { pros: ['injected'], cons: ['injected'] },
    });

    try {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
      const res = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({
          reviewsData: [
            makeValidRow({
              review_points: [
                {
                  criterion_key: pollutedKey,
                  kind: 'pro',
                  body: 'Clean own property',
                  method: 'writer',
                },
                {
                  criterion_key: pollutedValueKey,
                  kind: 'con',
                  body: 'Clean con property',
                  method: 'writer',
                },
              ],
            }),
          ],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(setterTriggered, false);
      const body = (await res.json()) as {
        ok: boolean;
        data: { reviews: AdminCommunityReviewItem[] };
      };
      const pts = body.data.reviews[0]!.writer_criterion_points;
      assert.equal(Object.hasOwn(pts, pollutedKey), true);
      assert.equal(Object.hasOwn(pts, pollutedValueKey), true);
      assert.deepEqual(pts[pollutedKey], {
        pros: ['Clean own property'],
        cons: [],
      });
      assert.deepEqual(pts[pollutedValueKey], {
        pros: [],
        cons: ['Clean con property'],
      });
    } finally {
      delete (Object.prototype as Record<string, unknown>)[pollutedKey];
      delete (Object.prototype as Record<string, unknown>)[pollutedValueKey];
    }
  });
});

describe('Wave 157: hostile descriptors, sparse arrays, non-plain objects, and revoked proxies (DOS/Rate#5492)', () => {
  test('guards firstJoinedRecord and toAdminCommunityReviewItem against sparse arrays and Array.prototype[0] pollution', async () => {
    const sparseFlags = new Array(2);
    sparseFlags[1] = {
      generation: 1,
      input_hash: 'only-at-index-1',
      verdict: 'unanalyzed',
      include_in_rating: false,
    };

    const sparseProducts = new Array(2);
    sparseProducts[1] = { cluster_id: MASTER_ID, item_id: null };

    const sparsePoints = new Array(100_000);
    sparsePoints[50_000] = {
      criterion_key: 'sound',
      kind: 'pro',
      body: 'Crisp vocals',
      method: 'writer',
    };

    const denseRows: unknown[] = [
      makeValidRow({
        id: 'sparse-flags-row',
        review_flags: sparseFlags,
      }),
      makeValidRow({
        id: REVIEW_ID_2,
        products: sparseProducts,
        review_points: sparsePoints,
      }),
    ];

    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: {
        id: 'injected-from-array-proto',
        generation: 1,
        input_hash: 'injected-hash',
        cluster_id: '99999999-9999-4999-8999-999999999999',
        criterion_key: 'injected',
        kind: 'pro',
        body: 'Injected point',
        method: 'writer',
      },
    });

    try {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
      const res = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({ reviewsData: denseRows }),
      });

      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: { reviews: AdminCommunityReviewItem[] };
      };
      assert.equal(body.data.reviews.length, 1);
      const kept = body.data.reviews[0]!;
      assert.equal(kept.id, REVIEW_ID_2);
      assert.equal(kept.master_product_id, null);
      assert.deepEqual(kept.writer_criterion_points, {
        sound: { pros: ['Crisp vocals'], cons: [] },
      });

      const sparseOuterRows: unknown[] = new Array(3);
      sparseOuterRows[1] = makeValidRow({ id: REVIEW_ID });
      const sparseOuterRes = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({ reviewsData: sparseOuterRows }),
      });
      assert.equal(sparseOuterRes.status, 503);
      assert.equal(
        ((await sparseOuterRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  });

  test('skips rows with hostile descriptors, non-plain joins, own __proto__ joins, and revoked proxies', async () => {
    class CustomJoin {
      generation = 1;
      input_hash = 'class-hash';
    }
    class SubArray extends Array {}

    const writeOnlyRow = makeValidRow({ id: 'write-only-row' });
    Object.defineProperty(writeOnlyRow, 'comment', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const throwingRow = makeValidRow({ id: 'throwing-row' });
    Object.defineProperty(throwingRow, 'author_name', {
      get() {
        throw new Error('row getter boom');
      },
      enumerable: true,
      configurable: true,
    });

    const ownProtoFlag: Record<string, unknown> = {
      generation: 1,
      input_hash: 'own-proto-flag-hash',
    };
    Object.defineProperty(ownProtoFlag, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    const ownProtoFlagRow = makeValidRow({
      id: 'own-proto-flag-row',
      review_flags: ownProtoFlag,
    });

    const nonPlainFlagRow = makeValidRow({
      id: 'non-plain-flag-row',
      review_flags: new CustomJoin(),
    });

    const dateFlagRow = makeValidRow({
      id: 'date-flag-row',
      review_flags: new Date(),
    });

    const throwingFlag: Record<string, unknown> = {
      generation: 1,
      input_hash: 'h1',
    };
    Object.defineProperty(throwingFlag, 'verdict', {
      get() {
        throw new Error('flag getter boom');
      },
      enumerable: true,
      configurable: true,
    });
    const badFlagRow = makeValidRow({
      id: 'bad-flag-row',
      review_flags: throwingFlag,
    });

    const writeOnlyFlagArr: unknown[] = [];
    Object.defineProperty(writeOnlyFlagArr, '0', {
      set() {},
      enumerable: true,
      configurable: true,
    });
    const writeOnlyFlagArrRow = makeValidRow({
      id: 'write-only-flag-arr',
      review_flags: writeOnlyFlagArr,
    });

    const throwingFlagArr: unknown[] = [];
    Object.defineProperty(throwingFlagArr, '0', {
      get() {
        throw new Error('array index 0 boom');
      },
      enumerable: true,
      configurable: true,
    });
    const throwingFlagArrRow = makeValidRow({
      id: 'throwing-flag-arr',
      review_flags: throwingFlagArr,
    });

    const subArrayFlags = new SubArray();
    subArrayFlags.push({
      generation: 1,
      input_hash: 'subarray-hash',
    });
    const subArrayFlagRow = makeValidRow({
      id: 'subarray-flag-row',
      review_flags: subArrayFlags,
    });

    const revokedFlag = Proxy.revocable(
      { generation: 1, input_hash: 'revoked-flag' },
      {}
    );
    revokedFlag.revoke();
    const revokedFlagRow = makeValidRow({
      id: 'revoked-flag-row',
      review_flags: revokedFlag.proxy,
    });

    const throwingProduct: Record<string, unknown> = {};
    Object.defineProperty(throwingProduct, 'cluster_id', {
      get() {
        throw new Error('product getter boom');
      },
      enumerable: true,
      configurable: true,
    });
    const badProductRow = makeValidRow({
      id: 'bad-product-row',
      products: throwingProduct,
    });

    const hostileSignals: Record<string, unknown> = {
      safe_count: 2,
      neg_zero: -0,
    };
    Object.defineProperty(hostileSignals, 'exploding', {
      get() {
        throw new Error('signals getter boom');
      },
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(hostileSignals, 'write_only', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const hostilePoint = {
      method: 'writer',
      kind: 'pro',
      criterion_key: 'camera',
    };
    Object.defineProperty(hostilePoint, 'body', {
      get() {
        throw new Error('point body boom');
      },
      enumerable: true,
      configurable: true,
    });

    const ownProtoPoint: Record<string, unknown> = {
      method: 'writer',
      kind: 'pro',
      criterion_key: 'camera',
      body: 'Should be skipped',
    };
    Object.defineProperty(ownProtoPoint, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    const revokedPoint = Proxy.revocable(
      { method: 'writer', kind: 'pro', body: 'hidden' },
      {}
    );
    revokedPoint.revoke();

    const validRowWithHostilePointsAndSignals = makeValidRow({
      id: REVIEW_ID,
      review_flags: {
        generation: 2,
        input_hash: 'valid-hash-2',
        verdict: 'suspicious',
        flag_category: null,
        include_in_rating: false,
        reason: null,
        signals: hostileSignals,
        detector: 'rate-community-guard',
        detector_version: 'v4-auto',
        analyzed_at: '2026-12-27T01:00:00Z',
      },
      review_points: [
        hostilePoint,
        ownProtoPoint,
        revokedPoint.proxy,
        new Date(),
        {
          method: 'writer',
          kind: 'pro',
          criterion_key: 'camera',
          body: 'Sharp night shots',
        },
      ],
    });

    const rows: unknown[] = [
      writeOnlyRow,
      throwingRow,
      ownProtoFlagRow,
      nonPlainFlagRow,
      dateFlagRow,
      badFlagRow,
      writeOnlyFlagArrRow,
      throwingFlagArrRow,
      subArrayFlagRow,
      revokedFlagRow,
      badProductRow,
      validRowWithHostilePointsAndSignals,
    ];

    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
    const res = await handleAdminReviewsGet(req, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({ reviewsData: rows }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { reviews: AdminCommunityReviewItem[] };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.reviews.length, 1);
    const item = body.data.reviews[0]!;
    assert.equal(item.id, REVIEW_ID);
    assert.deepEqual(item.signals, { safe_count: 2, neg_zero: 0 });
    assert.deepEqual(item.writer_criterion_points, {
      camera: { pros: ['Sharp night shots'], cons: [] },
    });
  });

  test('fails closed with 503 when PostgREST data is a non-plain array, has own __proto__, or contains non-plain/revoked rows', async () => {
    class CustomRow {
      id = 'class-row';
    }
    class SubArray extends Array {}
    const subArr = new SubArray();
    subArr.push(makeValidRow());

    const protoArr: unknown[] = [makeValidRow()];
    Object.defineProperty(protoArr, '__proto__', {
      value: Array.prototype,
      enumerable: true,
      configurable: true,
    });

    const ownProtoRow = makeValidRow({ id: 'own-proto-row' });
    Object.defineProperty(ownProtoRow, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const revokedRow = Proxy.revocable(makeValidRow({ id: 'revoked-row' }), {});
    revokedRow.revoke();

    for (const badPayload of [
      subArr,
      protoArr,
      [new Date()],
      [new Map()],
      [new CustomRow()],
      [ownProtoRow],
      [revokedRow.proxy],
    ]) {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
      const res = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({ reviewsData: badPayload }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUERY_FAILED');
    }
  });

  test('fails closed on hostile deps and verifySecret return values in GET and PATCH', async () => {
    const revokedDeps = Proxy.revocable({}, {});
    revokedDeps.revoke();

    const throwingDeps = {};
    Object.defineProperty(throwingDeps, 'verifySecret', {
      get() {
        throw new Error('deps getter boom');
      },
      enumerable: true,
      configurable: true,
    });

    const writeOnlyDeps = {};
    Object.defineProperty(writeOnlyDeps, 'adminClient', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const ownProtoDeps: Record<string, unknown> = {
      verifySecret: AUTHORIZED_SECRET,
    };
    Object.defineProperty(ownProtoDeps, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    for (const badDeps of [
      revokedDeps.proxy,
      throwingDeps,
      writeOnlyDeps,
      ownProtoDeps,
      new Date(),
    ]) {
      const getRes = await handleAdminReviewsGet(
        new NextRequest('https://rate.vn/api/v1/rate/admin/reviews'),
        badDeps as never
      );
      assert.equal(getRes.status, 500);

      const patchRes = await handleAdminReviewsPatch(
        new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reviewId: REVIEW_ID,
            action: 'approve',
            generation: 1,
            inputHash: 'abc123',
          }),
        }),
        badDeps as never
      );
      assert.equal(patchRes.status, 500);
    }

    const throwingSecretResult = {};
    Object.defineProperty(throwingSecretResult, 'authorized', {
      get() {
        throw new Error('secret getter boom');
      },
      enumerable: true,
      configurable: true,
    });
    const secretRes = await handleAdminReviewsGet(
      new NextRequest('https://rate.vn/api/v1/rate/admin/reviews'),
      { verifySecret: () => throwingSecretResult as never }
    );
    assert.equal(secretRes.status, 500);
  });

  test('PATCH rejects JSON body with own __proto__ and ignores Object.prototype fallback fields', async () => {
    const rawProtoJson = `{"__proto__":{"polluted":true},"reviewId":"${REVIEW_ID}","action":"approve","generation":1,"inputHash":"abc123"}`;
    const protoReq = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: rawProtoJson,
      }
    );
    const protoRes = await handleAdminReviewsPatch(protoReq, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({}),
    });
    assert.equal(protoRes.status, 400);
    assert.equal(
      ((await protoRes.json()) as { code: string }).code,
      'INVALID_BODY'
    );

    Object.defineProperty(Object.prototype, 'action', {
      configurable: true,
      enumerable: false,
      value: 'approve',
    });
    try {
      const inheritedActionReq = new NextRequest(
        'https://rate.vn/api/v1/rate/admin/reviews',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reviewId: REVIEW_ID,
            generation: 1,
            inputHash: 'abc123',
          }),
        }
      );
      const inheritedRes = await handleAdminReviewsPatch(inheritedActionReq, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({}),
      });
      assert.equal(inheritedRes.status, 400);
      assert.equal(
        ((await inheritedRes.json()) as { code: string }).code,
        'INVALID_ACTION'
      );
    } finally {
      delete (Object.prototype as Record<string, unknown>).action;
    }
  });
});

describe('Wave 157: parseFiniteNumber -0 normalization and non-decimal rejection (DOS/Rate#5492)', () => {
  test('normalizes -0 and rejects 0x/0b/0o non-decimal strings across numeric review fields', async () => {
    const rowHexGen = makeValidRow({
      id: 'hex-generation-row',
      review_flags: {
        generation: '0x2',
        input_hash: 'hexgenhash',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
    });
    const rowNegZeroAndNonDecimal = makeValidRow({
      id: REVIEW_ID,
      rating_star: -0,
      rating_exact: '0x4',
      helpfulness_weight: '-0',
      review_flags: {
        generation: '2',
        input_hash: 'valid-dec-gen',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
    });
    const rowHexStar = makeValidRow({
      id: REVIEW_ID_2,
      rating_star: '0x5',
      rating_exact: -0,
      helpfulness_weight: '0b101',
      review_flags: {
        generation: 1,
        input_hash: 'valid-hex-star-row',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
    });

    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');
    const res = await handleAdminReviewsGet(req, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({
        reviewsData: [rowHexGen, rowNegZeroAndNonDecimal, rowHexStar],
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { reviews: AdminCommunityReviewItem[] };
    };
    assert.equal(body.data.reviews.length, 2);

    const first = body.data.reviews[0]!;
    assert.equal(first.id, REVIEW_ID);
    assert.equal(Object.is(first.rating_star, 0), true);
    assert.equal(first.rating_exact, null);
    assert.equal(Object.is(first.helpfulness_weight, 0), true);
    assert.equal(first.generation, 2);

    const second = body.data.reviews[1]!;
    assert.equal(second.id, REVIEW_ID_2);
    assert.equal(Object.is(second.rating_star, 0), true);
    assert.equal(second.rating_exact, null);
    assert.equal(Object.is(second.helpfulness_weight, 0), true);
  });
});

describe('Wave 157: post-commit revalidateSubmittedReview failure resilience (DOS/Rate#5492)', () => {
  test('logs warning and still returns 200 with committed review when revalidateSubmittedReview rejects', async () => {
    const loggedLines: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    try {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: 'abc123hash',
        }),
      });

      const res = await handleAdminReviewsPatch(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({}),
        revalidateSubmittedReview: async () => {
          throw new Error('cache backend timeout');
        },
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as {
        ok: boolean;
        data: { review: { review_id: string; applied: boolean } };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.review.review_id, REVIEW_ID);
      assert.equal(body.data.review.applied, true);
      assert.ok(
        loggedLines.some(
          (line) =>
            line.includes('"level":"warn"') &&
            line.includes('post-commit cache revalidation failed')
        ),
        'expected warn-level log on revalidation failure'
      );
    } finally {
      console.error = origError;
    }
  });

  test('logs warning and still returns 200 when adminClient.schema throws during post-commit revalidation', async () => {
    const loggedLines: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    try {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: 'abc123hash',
        }),
      });

      const res = await handleAdminReviewsPatch(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({ throwOnSchemaCall: 2 }),
      });

      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: { review: { review_id: string; applied: boolean } };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.review.review_id, REVIEW_ID);
      assert.equal(body.data.review.applied, true);
      assert.ok(
        loggedLines.some(
          (line) =>
            line.includes('"level":"warn"') &&
            line.includes('post-commit cache revalidation failed')
        ),
        'expected warn-level log when post-commit schema fails'
      );
    } finally {
      console.error = origError;
    }
  });
});

describe('Wave 157: searchParams guard, strict limit parsing, and inputHash validation (DOS/Rate#5492)', () => {
  test('rejects non-integer limit tokens (e.g. 50abc, 25.5, 0x10, 1e2) by falling back to 50', async () => {
    const malformedLimits = [
      '50abc',
      '10abc',
      '25.5',
      '0x10',
      '1e2',
      '1_0',
      '-0',
      'NaN',
      'Infinity',
      '99999999999999999999',
      '',
      '   ',
      '10%00',
    ];

    for (const rawLimit of malformedLimits) {
      let capturedLimit: number | null = null;
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/admin/reviews?limit=${rawLimit}`
      );
      const res = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({
          onLimit(n) {
            capturedLimit = n;
          },
        }),
      });
      assert.equal(res.status, 200, `limit=${rawLimit} should return 200`);
      assert.equal(
        capturedLimit,
        50,
        `limit=${rawLimit} should fall back cleanly to 50`
      );
    }

    const validCases: Array<[string, number]> = [
      ['1', 1],
      ['25', 25],
      ['100', 100],
      ['250', 100],
      ['0', 1],
      ['-5', 1],
    ];
    for (const [rawLimit, expected] of validCases) {
      let capturedLimit: number | null = null;
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/admin/reviews?limit=${rawLimit}`
      );
      const res = await handleAdminReviewsGet(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({
          onLimit(n) {
            capturedLimit = n;
          },
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(capturedLimit, expected);
    }
  });

  test('guards against missing or throwing request.nextUrl / searchParams', async () => {
    let capturedLimit: number | null = null;

    // 1. Throwing nextUrl getter, valid request.url fallback
    const reqWithUrlFallback = {
      url: 'https://rate.vn/api/v1/rate/admin/reviews?status=approved&limit=15',
      headers: new Headers(),
      get nextUrl() {
        throw new Error('nextUrl getter boom');
      },
    } as unknown as NextRequest;

    const fallbackRes = await handleAdminReviewsGet(reqWithUrlFallback, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({
        onLimit(n) {
          capturedLimit = n;
        },
      }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(capturedLimit, 15);

    // 2. Throwing searchParams.get() falls back cleanly to default limit 50
    capturedLimit = null;
    const reqWithThrowingGet = {
      url: 'not-a-valid-url',
      headers: new Headers(),
      nextUrl: {
        searchParams: {
          get() {
            throw new Error('searchParams.get boom');
          },
        },
      },
    } as unknown as NextRequest;

    const throwingGetRes = await handleAdminReviewsGet(reqWithThrowingGet, {
      verifySecret: AUTHORIZED_SECRET,
      adminClient: makeAdminClient({
        onLimit(n) {
          capturedLimit = n;
        },
      }),
    });
    assert.equal(throwingGetRes.status, 200);
    assert.equal(capturedLimit, 50);
  });

  test('PATCH rejects ASCII control chars and lone surrogates in inputHash', async () => {
    const badHashes = [
      'abc\x00def',
      'abc\x07def',
      'abc\x1fdef',
      'abc\x7fdef',
      'abc\x85def',
      'abc123\n',
      '\rabc123',
      '\tabc123',
      'abc\uD800def',
      'abc\uDC00def',
      'abc\uDC00\uD800def',
    ];

    for (const badHash of badHashes) {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: badHash,
        }),
      });
      const res = await handleAdminReviewsPatch(req, {
        verifySecret: AUTHORIZED_SECRET,
        adminClient: makeAdminClient({}),
      });
      assert.equal(
        res.status,
        400,
        `expected 400 for bad inputHash ${JSON.stringify(badHash)}`
      );
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_INPUT_HASH');
    }
  });
});
