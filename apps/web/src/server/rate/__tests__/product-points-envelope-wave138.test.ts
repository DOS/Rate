import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';
import type { ProductPointsDeps } from '../product-points';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type ProductPointsModule = typeof import('../product-points');

let rateApi!: RateApiModule;
let productPoints!: ProductPointsModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  productPoints = await import('../product-points');
});

const MASTER_ID = '11111111-1111-4111-8111-111111115246';
const ITEM_ID = '22222222-2222-4222-8222-222222225246';

const SAMPLE_POINT_ROW = {
  id: 'pt-5246-1',
  master_id: MASTER_ID,
  criterion_key: 'battery',
  kind: 'pro',
  label: 'Reliable two-day battery life',
  support: 3.5,
  reviewer_count: 5,
  has_expert: true,
  first_seen: '2026-12-01T00:00:00Z',
  last_seen: '2026-12-20T00:00:00Z',
  method: 'ai',
  updated_at: '2026-12-20T00:00:00Z',
};

const SAMPLE_REVIEW_ROW = {
  id: 'rev-5246-1',
  reviewer_type: 'user',
  helpfulness_weight: 1,
  created_at: '2026-12-10T00:00:00Z',
  platform_created_at: '2026-12-10T00:00:00Z',
  criteria_version: 7,
  review_points: [
    {
      id: 'rp-5246-1',
      kind: 'pro',
      criterion_key: 'battery',
      body: 'Reliable two-day battery life',
      method: 'writer',
      created_at: '2026-12-10T00:00:00Z',
    },
  ],
  review_flags: { include_in_rating: true, verdict: 'authentic' },
};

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

interface QueryState {
  table: string;
  isNulls: string[];
  rangeFrom: number;
  isMaybeSingle: boolean;
}

function makeQueryClient(
  exec: (state: QueryState) => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    from(table: string) {
      const state: QueryState = {
        table,
        isNulls: [],
        rangeFrom: 0,
        isMaybeSingle: false,
      };
      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq() {
          return builder;
        },
        in() {
          return builder;
        },
        is(col: string) {
          state.isNulls.push(col);
          return builder;
        },
        filter() {
          return builder;
        },
        lte() {
          return builder;
        },
        order() {
          return builder;
        },
        range(from: number) {
          state.rangeFrom = from;
          return Promise.resolve(exec(state));
        },
        maybeSingle() {
          state.isMaybeSingle = true;
          return Promise.resolve(exec(state));
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingLengthArray(): unknown[] {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length getter exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeBadLengthArray(badLength: unknown): unknown[] {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        return badLength;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [SAMPLE_POINT_ROW];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('index 0 getter exploded');
    },
  });
  return arr;
}

function makeClientForQueryPath(
  path: 'product_points' | 'product_reviews' | 'master_lookup' | 'item_direct',
  targetEnvelope: unknown
): NonNullable<ProductPointsDeps['client']> {
  return makeQueryClient((state) => {
    if (path === 'product_points') {
      if (state.table === 'product_points') return targetEnvelope;
      return { data: [], error: null, status: 200, count: 0 };
    }
    if (path === 'product_reviews') {
      if (state.table === 'product_points') {
        return {
          data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
          error: null,
          status: 200,
          count: 1,
        };
      }
      if (state.table === 'reviews' && !state.isNulls.includes('product_id')) {
        return targetEnvelope;
      }
      return { data: [], error: null, status: 200, count: 0 };
    }
    if (path === 'master_lookup') {
      if (state.table === 'product_points') {
        return {
          data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
          error: null,
          status: 200,
          count: 1,
        };
      }
      if (state.table === 'reviews') {
        return { data: [], error: null, status: 200, count: 0 };
      }
      if (state.table === 'master_products') {
        return targetEnvelope;
      }
      return { data: [], error: null, status: 200, count: 0 };
    }
    // item_direct
    if (state.table === 'product_points') {
      return {
        data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
        error: null,
        status: 200,
        count: 1,
      };
    }
    if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
      return targetEnvelope;
    }
    return { data: [], error: null, status: 200, count: 0 };
  }) as unknown as NonNullable<ProductPointsDeps['client']>;
}

describe('Wave 138 product-points fail-closed status and payload envelopes (DOS/Rate#5246)', () => {
  it('fails closed on 1xx, 204, 205, 3xx, 429, and 5xx (error-less and spoofed missing-schema codes) across all 4 query paths', async () => {
    const nonActionableStatuses: ReadonlyArray<number | string> = [
      100,
      '102',
      204,
      '204',
      205,
      '205',
      301,
      302,
      '304',
      307,
      429,
      '429',
      500,
      502,
      '503',
    ];

    const envelopes: Array<{
      label: string;
      envelope: unknown;
      expectedMsg?: RegExp;
    }> = [];
    for (const status of nonActionableStatuses) {
      envelopes.push({
        label: `error-less status ${String(status)}`,
        envelope: { data: [], error: null, status },
        expectedMsg: new RegExp(`HTTP ${String(status)}`),
      });
      envelopes.push({
        label: `status ${String(status)} with spoofed 42703`,
        envelope: {
          data: null,
          error: { code: '42703', message: 'spoofed missing column' },
          status,
        },
      });
      envelopes.push({
        label: `status ${String(status)} with spoofed 42P01`,
        envelope: {
          data: null,
          error: { code: '42P01', message: 'spoofed missing table' },
          status,
        },
      });
      envelopes.push({
        label: `omitted top-level status with error.status ${String(status)} and spoofed 42703`,
        envelope: {
          data: null,
          error: {
            code: '42703',
            status,
            message: 'spoofed missing column via error.status',
          },
        },
      });
      envelopes.push({
        label: `status 400 with error.status ${String(status)} and spoofed 42P01`,
        envelope: {
          data: null,
          error: {
            code: '42P01',
            status,
            message: 'spoofed missing table via error.status',
          },
          status: 400,
        },
      });
    }

    // Also cover status 0 and invalid error.status with spoofed missing-schema codes.
    envelopes.push(
      {
        label: 'top-level status 0 with spoofed 42703',
        envelope: {
          data: null,
          error: { code: '42703', message: 'network failure' },
          status: 0,
        },
      },
      {
        label: 'error.status 0 with spoofed 42703',
        envelope: {
          data: null,
          error: { code: '42703', status: 0, message: 'network failure' },
        },
      },
      {
        label: 'error.status "bad" with spoofed 42703',
        envelope: {
          data: null,
          error: { code: '42703', status: 'bad', message: 'corrupt status' },
        },
      },
      {
        label: 'error.status 99 with spoofed 42P01',
        envelope: {
          data: null,
          error: { code: '42P01', status: 99, message: 'out of range status' },
          status: 400,
        },
      }
    );

    const paths: ReadonlyArray<
      'product_points' | 'product_reviews' | 'master_lookup' | 'item_direct'
    > = ['product_points', 'product_reviews', 'master_lookup', 'item_direct'];

    for (const path of paths) {
      const argItemId = path === 'item_direct' ? ITEM_ID : null;
      for (const tc of envelopes) {
        const client = makeClientForQueryPath(path, tc.envelope);
        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              argItemId,
              { client }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            if (tc.expectedMsg) {
              assert.match(err.message, tc.expectedMsg);
            }
            return true;
          },
          `${path} must fail closed for ${tc.label}`
        );
      }
    }
  });

  it('never allows spoofed PGRST103 on 0/1xx/204/205/3xx/429/5xx/invalid status on page 2+ to short-circuit pagination', async () => {
    const page1Points = Array.from({ length: 1000 }, (_, i) => ({
      ...SAMPLE_POINT_ROW,
      id: `pt-page1-${i}`,
    }));
    const page1Reviews = Array.from({ length: 1000 }, (_, i) => ({
      ...SAMPLE_REVIEW_ROW,
      id: `rev-page1-${i}`,
    }));

    const spoofedPage2Envelopes: ReadonlyArray<{
      label: string;
      envelope: unknown;
    }> = [
      {
        label: 'top-level 0 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'network drop' },
          status: 0,
        },
      },
      {
        label: 'top-level 100 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'informational' },
          status: 100,
        },
      },
      {
        label: 'top-level 204 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'no content' },
          status: 204,
        },
      },
      {
        label: 'top-level "205" + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'reset content' },
          status: '205',
        },
      },
      {
        label: 'top-level 302 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'redirect' },
          status: 302,
        },
      },
      {
        label: 'top-level 429 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'rate limited' },
          status: 429,
        },
      },
      {
        label: 'top-level "503" + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', message: 'service unavailable' },
          status: '503',
        },
      },
      {
        label: 'error.status 429 + PGRST103 (top-level 416)',
        envelope: {
          data: null,
          error: { code: 'PGRST103', status: 429, message: 'rate limited' },
          status: 416,
        },
      },
      {
        label: 'error.status "307" + PGRST103 (omitted top-level status)',
        envelope: {
          data: null,
          error: { code: 'PGRST103', status: '307', message: 'redirect' },
        },
      },
      {
        label: 'error.status 204 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', status: 204, message: 'no content' },
        },
      },
      {
        label: 'error.status 0 + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', status: 0, message: 'aborted' },
        },
      },
      {
        label: 'error.status "invalid" + PGRST103',
        envelope: {
          data: null,
          error: { code: 'PGRST103', status: 'invalid', message: 'corrupt' },
          status: 416,
        },
      },
    ];

    for (const tc of spoofedPage2Envelopes) {
      // 1. product_points page 2
      const pointsClient = makeQueryClient((state) => {
        if (state.table === 'product_points') {
          if (state.rangeFrom === 0) {
            return { data: page1Points, error: null, status: 200 };
          }
          return tc.envelope;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          productPoints.getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            ITEM_ID,
            { client: pointsClient }
          ),
        rateApi.RateDataUnavailableError,
        `product_points page 2 must throw for ${tc.label}`
      );

      // 2. product reviews page 2
      const reviewsClient = makeQueryClient((state) => {
        if (state.table === 'product_points') {
          return {
            data: [SAMPLE_POINT_ROW],
            error: null,
            status: 200,
            count: 1,
          };
        }
        if (
          state.table === 'reviews' &&
          !state.isNulls.includes('product_id')
        ) {
          if (state.rangeFrom === 0) {
            return { data: page1Reviews, error: null, status: 200 };
          }
          return tc.envelope;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          productPoints.getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            ITEM_ID,
            { client: reviewsClient }
          ),
        rateApi.RateDataUnavailableError,
        `product reviews page 2 must throw for ${tc.label}`
      );

      // 3. item-direct reviews page 2
      const itemDirectClient = makeQueryClient((state) => {
        if (state.table === 'product_points') {
          return {
            data: [SAMPLE_POINT_ROW],
            error: null,
            status: 200,
            count: 1,
          };
        }
        if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
          if (state.rangeFrom === 0) {
            return { data: page1Reviews, error: null, status: 200 };
          }
          return tc.envelope;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          productPoints.getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            ITEM_ID,
            { client: itemDirectClient }
          ),
        rateApi.RateDataUnavailableError,
        `item-direct reviews page 2 must throw for ${tc.label}`
      );
    }

    // Genuine 416 PGRST103 on page 2 still ends pagination cleanly.
    const genuine416Client = makeQueryClient((state) => {
      if (state.table === 'product_points') {
        if (state.rangeFrom === 0) {
          return { data: [SAMPLE_POINT_ROW], error: null, status: 206 };
        }
        return {
          data: null,
          error: {
            code: 'PGRST103',
            message: 'Requested range not satisfiable',
          },
          status: 416,
        };
      }
      return { data: [], error: null, status: 200, count: 0 };
    }) as unknown as NonNullable<ProductPointsDeps['client']>;

    const okResult = await productPoints.getMasterProductPoints(
      MASTER_ID,
      'smartphones',
      ITEM_ID,
      { client: genuine416Client }
    );
    assert.equal(okResult.rows.length, 1);
  });

  it('rejects sparse arrays, throwing/invalid length, throwing index getters, and non-plain row items on all 3 paged query paths', async () => {
    const sparseHole: unknown[] = [];
    sparseHole[1] = SAMPLE_POINT_ROW;

    const trailingHole: unknown[] = [SAMPLE_POINT_ROW];
    trailingHole.length = 2;

    class CustomRow {
      id = 'custom-row';
    }

    const badPayloads: ReadonlyArray<{ label: string; data: unknown }> = [
      { label: 'leading sparse hole [ , row ]', data: sparseHole },
      { label: 'trailing sparse hole [ row,  ]', data: trailingHole },
      { label: 'throwing .length proxy', data: makeThrowingLengthArray() },
      { label: 'NaN .length proxy', data: makeBadLengthArray(Number.NaN) },
      { label: 'negative .length proxy', data: makeBadLengthArray(-1) },
      { label: 'float .length proxy', data: makeBadLengthArray(1.5) },
      {
        label: 'unsafe integer .length proxy',
        data: makeBadLengthArray(Number.MAX_SAFE_INTEGER + 1),
      },
      { label: 'string .length proxy', data: makeBadLengthArray('1') },
      { label: 'throwing index 0 getter', data: makeThrowingIndexArray() },
      { label: 'null row item', data: [null] },
      { label: 'undefined row item', data: [undefined] },
      { label: 'string row item', data: ['not-a-row'] },
      { label: 'number row item', data: [42] },
      { label: 'boolean row item', data: [true] },
      { label: 'Date row item', data: [new Date('2026-12-20T00:00:00Z')] },
      { label: 'Map row item', data: [new Map()] },
      { label: 'nested array row item', data: [[]] },
      { label: 'class instance row item', data: [new CustomRow()] },
      { label: 'revoked proxy row item', data: [makeRevokedProxy()] },
      {
        label: 'mixed valid + null row',
        data: [SAMPLE_POINT_ROW, null],
      },
    ];

    const pagedPaths: ReadonlyArray<
      'product_points' | 'product_reviews' | 'item_direct'
    > = ['product_points', 'product_reviews', 'item_direct'];

    for (const path of pagedPaths) {
      const argItemId = path === 'item_direct' ? ITEM_ID : null;
      for (const tc of badPayloads) {
        const client = makeClientForQueryPath(path, {
          data: tc.data,
          error: null,
          status: 200,
          count: 1,
        });
        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              argItemId,
              { client }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /Malformed database response data/);
            return true;
          },
          `${path} must reject ${tc.label}`
        );
      }
    }
  });

  it('rejects non-null non-plain data from master_products.maybeSingle() while accepting null and plain records', async () => {
    class MasterStub {
      item_id = ITEM_ID;
    }

    const badMasterDataValues: ReadonlyArray<{
      label: string;
      data: unknown;
    }> = [
      { label: 'empty array []', data: [] },
      {
        label: 'array with item_id property',
        data: Object.assign([], { item_id: ITEM_ID }),
      },
      { label: 'string', data: ITEM_ID },
      { label: 'number', data: 123 },
      { label: 'boolean', data: true },
      { label: 'undefined', data: undefined },
      { label: 'Date', data: new Date('2026-12-20T00:00:00Z') },
      { label: 'Map', data: new Map([['item_id', ITEM_ID]]) },
      { label: 'class instance', data: new MasterStub() },
      {
        label: 'prototype-delegated object',
        data: Object.create({ item_id: ITEM_ID }),
      },
      { label: 'revoked Proxy', data: makeRevokedProxy() },
    ];

    for (const tc of badMasterDataValues) {
      let itemDirectCalled = false;
      const client = makeQueryClient((state) => {
        if (state.table === 'product_points') {
          return {
            data: [SAMPLE_POINT_ROW],
            error: null,
            status: 200,
            count: 1,
          };
        }
        if (state.table === 'master_products') {
          return { data: tc.data, error: null, status: 200 };
        }
        if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
          itemDirectCalled = true;
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      await assert.rejects(
        () =>
          productPoints.getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client,
          }),
        (err: unknown) => {
          assert.ok(err instanceof rateApi.RateDataUnavailableError);
          assert.match(err.message, /Malformed database response data/);
          return true;
        },
        `master_products.maybeSingle() must reject ${tc.label}`
      );
      assert.equal(itemDirectCalled, false);
    }

    // Accepts data: null cleanly (master row not found)
    const nullMasterClient = makeClientForQueryPath('master_lookup', {
      data: null,
      error: null,
      status: 200,
    });
    const nullMasterRes = await productPoints.getMasterProductPoints(
      MASTER_ID,
      'smartphones',
      null,
      { client: nullMasterClient }
    );
    assert.equal(nullMasterRes.rows.length, 1);

    // Accepts plain record (both Object.prototype and null-prototype)
    const nullProtoRecord = Object.assign(Object.create(null), {
      item_id: ITEM_ID,
    });
    for (const validData of [{ item_id: ITEM_ID }, nullProtoRecord]) {
      let itemDirectCalled = false;
      const validClient = makeQueryClient((state) => {
        if (state.table === 'product_points') {
          return {
            data: [SAMPLE_POINT_ROW],
            error: null,
            status: 200,
            count: 1,
          };
        }
        if (state.table === 'master_products') {
          return { data: validData, error: null, status: 200 };
        }
        if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
          itemDirectCalled = true;
          return {
            data: [SAMPLE_REVIEW_ROW],
            error: null,
            status: 200,
            count: 1,
          };
        }
        return { data: [], error: null, status: 200, count: 0 };
      }) as unknown as NonNullable<ProductPointsDeps['client']>;

      const validRes = await productPoints.getMasterProductPoints(
        MASTER_ID,
        'smartphones',
        null,
        { client: validClient }
      );
      assert.equal(itemDirectCalled, true);
      assert.equal(validRes.reviewCount, 1);
    }
  });

  it('never poisons Next.js Data Cache on 1xx/205/3xx/429, sparse rows, or non-plain master lookup', async () => {
    const sparse: unknown[] = [];
    sparse[1] = SAMPLE_POINT_ROW;

    const poisoningClients: ReadonlyArray<{
      label: string;
      slug: string;
      client: RateSchemaClient;
    }> = [
      {
        label: 'HTTP 205 on product_points',
        slug: 'wave138-205',
        client: makeClientForQueryPath('product_points', {
          data: [],
          error: null,
          status: 205,
        }) as unknown as RateSchemaClient,
      },
      {
        label: 'HTTP 302 with spoofed 42703 on master_products',
        slug: 'wave138-302',
        client: makeClientForQueryPath('master_lookup', {
          data: null,
          error: { code: '42703', message: 'redirected' },
          status: 302,
        }) as unknown as RateSchemaClient,
      },
      {
        label: 'HTTP 429 with spoofed 42P01 on product_points',
        slug: 'wave138-429',
        client: makeClientForQueryPath('product_points', {
          data: null,
          error: { code: '42P01', message: 'rate limited' },
          status: 429,
        }) as unknown as RateSchemaClient,
      },
      {
        label: 'sparse product_points array',
        slug: 'wave138-sparse',
        client: makeClientForQueryPath('product_points', {
          data: sparse,
          error: null,
          status: 200,
          count: 2,
        }) as unknown as RateSchemaClient,
      },
      {
        label: 'non-plain array from master_products.maybeSingle()',
        slug: 'wave138-nonplain-master',
        client: makeClientForQueryPath('master_lookup', {
          data: [],
          error: null,
          status: 200,
        }) as unknown as RateSchemaClient,
      },
    ];

    for (const tc of poisoningClients) {
      await withStubIncrementalCache(async (trace) => {
        rateApi.setRateClientForTests(tc.client);
        await assert.rejects(
          () =>
            productPoints.getCachedMasterProductPoints(
              MASTER_ID,
              tc.slug,
              'smartphones'
            ),
          rateApi.RateDataUnavailableError,
          `${tc.label} must throw RateDataUnavailableError`
        );
        assert.equal(
          trace.sets.length,
          0,
          `${tc.label} must not write into Next.js Data Cache`
        );
      });
    }
  });
});
