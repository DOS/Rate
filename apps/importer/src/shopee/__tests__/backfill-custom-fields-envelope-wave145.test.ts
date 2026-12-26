/**
 * DOS/Rate#5338 (Wave 145): harden PostgREST envelopes, HTTP status handling, keyset
 * pagination, and CAS write verification in `backfill-custom-fields.ts` while preserving
 * all legacy guard invariants.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  applyPlanned,
  runBackfillCustomFieldsWith,
  updateMasterIfUnchanged,
  type MasterWriter,
  type PlannedMaster,
} from '../jobs/backfill-custom-fields.js';
import type { RateSupabaseClient } from '../types.js';

interface RecordedOp {
  readonly op: 'select' | 'update';
  readonly table: string;
  readonly filters: ReadonlyArray<readonly [string, string, unknown]>;
}

function makeClient(
  handler: (op: RecordedOp) => unknown,
  opts: { rawSync?: boolean } = {}
): RateSupabaseClient & { readonly ops: RecordedOp[] } {
  const ops: RecordedOp[] = [];
  const makeBuilder = (
    op: 'select' | 'update',
    table: string,
    filters: Array<readonly [string, string, unknown]> = []
  ): Record<string, unknown> => {
    const dispatch = (): unknown => {
      const rec: RecordedOp = { op, table, filters: [...filters] };
      ops.push(rec);
      const result = handler(rec);
      if (opts.rawSync) {
        return result;
      }
      return {
        then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return Promise.resolve(result).then(onFulfilled, onRejected);
        },
      };
    };

    const builder: Record<string, unknown> = {
      select() {
        if (op === 'update') {
          return dispatch();
        }
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push(['eq', col, val]);
        return builder;
      },
      in(col: string, val: unknown) {
        filters.push(['in', col, val]);
        if (opts.rawSync && table === 'categories') {
          return dispatch();
        }
        return builder;
      },
      is(col: string, val: unknown) {
        filters.push(['is', col, val]);
        return builder;
      },
      gt(col: string, val: unknown) {
        filters.push(['gt', col, val]);
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return dispatch();
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        const out = dispatch();
        if (opts.rawSync) {
          return Promise.resolve(out).then(onFulfilled, onRejected);
        }
        return (out as PromiseLike<unknown>).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    ops,
    from(table: string) {
      return {
        select() {
          return makeBuilder('select', table);
        },
        update() {
          return makeBuilder('update', table);
        },
      };
    },
  } as unknown as RateSupabaseClient & { readonly ops: RecordedOp[] };
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`getter ${key} exploded`);
  };
  Object.defineProperty(target, key, desc);
  return target;
}

const SAMPLE_ROW = {
  id: 'm1',
  modelKey: 'acnes-gel',
  updatedAt: '2026-12-05T10:00:00Z',
  specifications: { custom_fields: { product_form: 'cleanser' } },
};

const VALID_CATEGORY = { id: 'cat-1', slug: 'cosmetics' };
const VALID_MASTER_1 = {
  id: 'm-0001',
  model_key: 'acnes-1',
  name: 'Acnes Gel 100g',
  category_id: 'cat-1',
  specifications: { custom_fields: { product_form: 'cleanser' } },
  metadata: {},
  updated_at: '2026-12-05T10:00:00Z',
};
const VALID_LISTING_1 = {
  id: 'p-0001',
  cluster_id: 'm-0001',
  title: 'Acnes Gel 100g',
  metadata: {},
  attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
};

describe('Wave 145: malformed, non-plain, empty, and hostile envelopes fail closed', () => {
  class CustomEnvelope {
    data = [{ id: 'm1' }];
    error = null;
  }

  const malformedCases = (): ReadonlyArray<readonly [string, () => unknown]> => [
    ['null', () => null],
    ['undefined', () => undefined],
    ['string primitive', () => 'ok'],
    ['number primitive', () => 200],
    ['boolean primitive', () => true],
    ['symbol primitive', () => Symbol('env')],
    ['array', () => [{ id: 'm1' }]],
    ['Date instance', () => new Date()],
    ['Map instance', () => new Map([['data', [{ id: 'm1' }]]])],
    ['class instance', () => new CustomEnvelope()],
    ['empty object {}', () => ({})],
    ['status-only envelope { status: 200 }', () => ({ status: 200 })],
    ['error-null without data { error: null }', () => ({ error: null })],
    ['data undefined { data: undefined, error: null }', () => ({ data: undefined, error: null })],
    [
      'own __proto__ property',
      () =>
        Object.defineProperty({ data: [{ id: 'm1' }], error: null }, '__proto__', {
          value: {},
          enumerable: true,
        }),
    ],
    [
      'hostile Proxy with throwing ownKeys',
      () =>
        new Proxy(
          { data: [{ id: 'm1' }], error: null },
          {
            ownKeys() {
              throw new Error('ownKeys exploded');
            },
          }
        ),
    ],
    [
      'hostile Proxy with throwing getPrototypeOf',
      () =>
        new Proxy(
          { data: [{ id: 'm1' }], error: null },
          {
            getPrototypeOf() {
              throw new Error('getPrototypeOf exploded');
            },
          }
        ),
    ],
    [
      'hostile Proxy with throwing getOwnPropertyDescriptor',
      () =>
        new Proxy(
          { data: [{ id: 'm1' }], error: null },
          {
            getOwnPropertyDescriptor() {
              throw new Error('gopd exploded');
            },
          }
        ),
    ],
    [
      'revoked Proxy',
      () => {
        const revocable = Proxy.revocable({ data: [{ id: 'm1' }], error: null }, {});
        revocable.revoke();
        return revocable.proxy;
      },
    ],
    [
      'throwing data getter (OWN_PROP_THREW)',
      () => withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
    ],
    [
      'throwing status getter',
      () =>
        withThrowingGetter(
          { data: [{ id: 'm1' }], error: null } as Record<string, unknown>,
          'status'
        ),
    ],
    [
      'throwing then getter on raw sync return',
      () =>
        withThrowingGetter(
          { data: [{ id: 'm1' }], error: null } as Record<string, unknown>,
          'then'
        ),
    ],
  ];

  it('rejects every malformed envelope in updateMasterIfUnchanged instead of returning changed', async () => {
    for (const [label, makeEnv] of malformedCases()) {
      const client = makeClient(() => makeEnv(), { rawSync: true });
      await assert.rejects(
        async () => updateMasterIfUnchanged(client as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel:/,
        `expected updateMasterIfUnchanged to reject on ${label}`
      );
    }
  });

  it('rejects every malformed envelope in categories read (readMasters)', async () => {
    for (const [label, makeEnv] of malformedCases()) {
      const client = makeClient(
        op => {
          if (op.table === 'categories') return makeEnv();
          return { data: [], error: null };
        },
        { rawSync: true }
      );
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(client, { apply: false }),
        /Failed to read categories:/,
        `expected categories read to reject on ${label}`
      );
    }
  });

  it('rejects malformed envelopes on master_products and products pages in fetchCatalogByKey', async () => {
    for (const [label, makeEnv] of malformedCases()) {
      const masterClient = makeClient(
        op => {
          if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null };
          if (op.table === 'master_products') return makeEnv();
          return { data: [], error: null };
        },
        { rawSync: true }
      );
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(masterClient, { apply: false }),
        /Failed to read master_products:/,
        `expected master_products read to reject on ${label}`
      );

      const productClient = makeClient(
        op => {
          if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null };
          if (op.table === 'master_products') {
            const hasGt = op.filters.some(([k]) => k === 'gt');
            return { data: hasGt ? [] : [VALID_MASTER_1], error: null };
          }
          if (op.table === 'products') return makeEnv();
          return { data: [], error: null };
        },
        { rawSync: true }
      );
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(productClient, { apply: false }),
        /Failed to read products:/,
        `expected products read to reject on ${label}`
      );
    }
  });
});

describe('Wave 145: falsy non-null/non-undefined error values fail closed', () => {
  const falsyErrors: ReadonlyArray<readonly [string, unknown]> = [
    ['false', false],
    ['0', 0],
    ['-0', -0],
    ['empty string ""', ''],
    ['whitespace/control string', '  \u0000\r\n  '],
    ['NaN', Number.NaN],
    ['0n BigInt', 0n],
    ['empty array []', []],
  ];

  it('rejects falsy error values in updateMasterIfUnchanged', async () => {
    for (const [label, errVal] of falsyErrors) {
      const client = makeClient(() => ({ data: [{ id: 'm1' }], error: errVal }));
      await assert.rejects(
        async () => updateMasterIfUnchanged(client as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel:/,
        `expected updateMasterIfUnchanged to reject on error=${label}`
      );
    }
  });

  it('rejects falsy error values in categories and master_products reads', async () => {
    for (const [label, errVal] of falsyErrors) {
      const catClient = makeClient(() => ({ data: [VALID_CATEGORY], error: errVal }));
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(catClient, { apply: false }),
        /Failed to read categories:/,
        `expected categories read to reject on error=${label}`
      );

      const masterClient = makeClient(op => {
        if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null };
        return { data: [VALID_MASTER_1], error: errVal };
      });
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(masterClient, { apply: false }),
        /Failed to read master_products:/,
        `expected master_products read to reject on error=${label}`
      );
    }
  });
});

describe('Wave 145: invalid and failure HTTP statuses fail closed', () => {
  const invalidStatuses: ReadonlyArray<readonly [string, unknown]> = [
    ['0', 0],
    ['-0', -0],
    ['100 (1xx)', 100],
    ['101 (1xx)', 101],
    ['199 (1xx)', 199],
    ['204 No Content', 204],
    ['205 Reset Content', 205],
    ['300 (3xx)', 300],
    ['301 (3xx)', 301],
    ['302 (3xx)', 302],
    ['304 (3xx)', 304],
    ['400 (4xx)', 400],
    ['401 (4xx)', 401],
    ['403 (4xx)', 403],
    ['404 (4xx)', 404],
    ['429 Too Many Requests', 429],
    ['500 (5xx)', 500],
    ['502 (5xx)', 502],
    ['503 (5xx)', 503],
    ['504 (5xx)', 504],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['non-integer 200.5', 200.5],
    ['negative integer -200', -200],
    ['string "200"', '200'],
    ['control-char string "200\\u0000"', '200\u0000'],
    ['control-char string "500\\r\\n"', '500\r\n'],
    ['empty string ""', ''],
    ['null', null],
    ['boolean false', false],
    ['object {}', {}],
    ['array [200]', [200]],
  ];

  it('rejects every invalid/failure HTTP status in updateMasterIfUnchanged', async () => {
    for (const [label, status] of invalidStatuses) {
      const client = makeClient(() => ({ data: [{ id: 'm1' }], error: null, status }));
      await assert.rejects(
        async () => updateMasterIfUnchanged(client as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel: PostgREST returned (?:invalid )?HTTP status/,
        `expected updateMasterIfUnchanged to reject on status=${label}`
      );
    }
  });

  it('rejects invalid/failure HTTP statuses on categories, master_products, and products', async () => {
    for (const [label, status] of invalidStatuses) {
      const catClient = makeClient(() => ({ data: [VALID_CATEGORY], error: null, status }));
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(catClient, { apply: false }),
        /Failed to read categories: PostgREST returned (?:invalid )?HTTP status/,
        `expected categories to reject on status=${label}`
      );

      const pageClient = makeClient(op => {
        if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null, status: 200 };
        if (op.table === 'master_products') {
          return { data: [VALID_MASTER_1], error: null, status };
        }
        return { data: [], error: null, status: 200 };
      });
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(pageClient, { apply: false }),
        /Failed to read master_products: PostgREST returned (?:invalid )?HTTP status/,
        `expected master_products to reject on status=${label}`
      );

      const productClient = makeClient(op => {
        if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null, status: 200 };
        if (op.table === 'master_products') {
          const hasGt = op.filters.some(([k]) => k === 'gt');
          return { data: hasGt ? [] : [VALID_MASTER_1], error: null, status: 200 };
        }
        if (op.table === 'products') {
          return { data: [VALID_LISTING_1], error: null, status };
        }
        return { data: [], error: null, status: 200 };
      });
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(productClient, { apply: false }),
        /Failed to read products: PostgREST returned (?:invalid )?HTTP status/,
        `expected products to reject on status=${label}`
      );
    }
  });

  it('accepts valid 2xx statuses (200, 201, 206) and omitted status', async () => {
    for (const status of [200, 201, 206, undefined]) {
      const env =
        status === undefined
          ? { data: [{ id: 'm1' }], error: null }
          : { data: [{ id: 'm1' }], error: null, status };
      const client = makeClient(() => env);
      assert.equal(
        await updateMasterIfUnchanged(client as unknown as MasterWriter, SAMPLE_ROW),
        'updated'
      );
    }
  });

  it('fails closed when real @supabase/supabase-js receives HTTP 204 or 503', async () => {
    for (const status of [204, 503]) {
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () => new Response(null, { status }),
        },
      }).schema('rate');
      await assert.rejects(
        async () => updateMasterIfUnchanged(realClient as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel:/,
        `expected real supabase-js client to fail closed on HTTP ${status}`
      );
    }
  });
});

describe('Wave 145: non-array data and throwing array length fail closed everywhere', () => {
  const nonArrayDataCases = (): ReadonlyArray<readonly [string, () => unknown]> => [
    ['null', () => null],
    ['plain object {}', () => ({ id: 'm1' })],
    ['string', () => '[]'],
    ['number', () => 1],
    ['boolean', () => true],
    ['Date', () => new Date()],
    [
      'Proxy array with throwing length',
      () =>
        new Proxy([], {
          get(target, prop, receiver) {
            if (prop === 'length') throw new Error('length exploded');
            return Reflect.get(target, prop, receiver);
          },
        }),
    ],
  ];

  it('throws on non-array categories data instead of silently returning []', async () => {
    for (const [label, makeData] of nonArrayDataCases()) {
      const client = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(client, { apply: false }),
        /Failed to read categories:/,
        `expected categories read to reject on data=${label}`
      );
    }
  });

  it('throws on non-array page 1 or page 2 in fetchCatalogByKey instead of truncating pagination', async () => {
    for (const [label, makeData] of nonArrayDataCases()) {
      // Non-array on page 2 of master_products must fail closed rather than silently ending pagination.
      const masterPage2Client = makeClient(op => {
        if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null };
        if (op.table === 'master_products') {
          const hasGt = op.filters.some(([k]) => k === 'gt');
          if (!hasGt) return { data: [VALID_MASTER_1], error: null };
          return { data: makeData(), error: null };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(masterPage2Client, { apply: false }),
        /Failed to read master_products:/,
        `expected master_products page 2 to reject on data=${label}`
      );

      // Non-array on page 2 of products listings must fail closed too.
      const productPage2Client = makeClient(op => {
        if (op.table === 'categories') return { data: [VALID_CATEGORY], error: null };
        if (op.table === 'master_products') {
          const hasGt = op.filters.some(([k]) => k === 'gt');
          return { data: hasGt ? [] : [VALID_MASTER_1], error: null };
        }
        if (op.table === 'products') {
          const hasGt = op.filters.some(([k]) => k === 'gt');
          if (!hasGt) return { data: [VALID_LISTING_1], error: null };
          return { data: makeData(), error: null };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        async () => runBackfillCustomFieldsWith(productPage2Client, { apply: false }),
        /Failed to read products:/,
        `expected products page 2 to reject on data=${label}`
      );
    }
  });

  it('throws on non-array data in updateMasterIfUnchanged instead of returning changed', async () => {
    for (const [label, makeData] of nonArrayDataCases()) {
      const client = makeClient(() => ({ data: makeData(), error: null, status: 200 }));
      await assert.rejects(
        async () => updateMasterIfUnchanged(client as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel:/,
        `expected updateMasterIfUnchanged to reject on data=${label}`
      );
    }
  });
});

describe('Wave 145: CAS write row count verification and legacy invariants', () => {
  it('fails closed when PostgREST returns > 1 plain rows for a single-ID CAS update', async () => {
    const multiRowWriter = makeClient(() => ({
      data: [{ id: 'm1' }, { id: 'm2' }],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      async () => updateMasterIfUnchanged(multiRowWriter as unknown as MasterWriter, SAMPLE_ROW),
      /Failed to update specs of acnes-gel: expected at most 1 updated row, got 2/
    );

    const mixedMultiRowWriter = makeClient(() => ({
      data: [new Date(), nullProto({ id: 'm1' }), nullProto({ id: 'm2' })],
      error: null,
    }));
    await assert.rejects(
      async () =>
        updateMasterIfUnchanged(mixedMultiRowWriter as unknown as MasterWriter, SAMPLE_ROW),
      /Failed to update specs of acnes-gel: expected at most 1 updated row, got 2/
    );
  });

  it('fails closed on outage with empty data array instead of reporting changed', async () => {
    const outageWriter = makeClient(() => ({
      data: [],
      error: null,
      status: 503,
    }));
    await assert.rejects(
      async () => updateMasterIfUnchanged(outageWriter as unknown as MasterWriter, SAMPLE_ROW),
      /Failed to update specs of acnes-gel: PostgREST returned HTTP status 503/
    );

    const planned: PlannedMaster[] = [
      {
        id: 'm1',
        modelKey: 'acnes-gel',
        name: 'Acnes Gel',
        categorySlug: 'cosmetics',
        rowsBefore: 1,
        rowsAfter: 3,
        updatedAt: '2026-12-05T10:00:00Z',
        plan: { add: {}, sources: {} },
        keptUnsanitized: [],
        specifications: { custom_fields: { product_form: 'cleanser' } },
      },
    ];
    await assert.rejects(
      async () => applyPlanned(outageWriter as unknown as MasterWriter, planned),
      /Failed to update specs of acnes-gel: PostgREST returned HTTP status 503/
    );
  });

  it('preserves omitted error/status with sparse non-plain array returning changed and single plain row returning updated', async () => {
    const sparseWriter = makeClient(() => {
      const arr = new Array<unknown>(3);
      arr[1] = new Date();
      return { data: arr };
    });
    assert.equal(
      await updateMasterIfUnchanged(sparseWriter as unknown as MasterWriter, SAMPLE_ROW),
      'changed'
    );

    const singlePlainWriter = makeClient(() => ({
      data: [new Date(), nullProto({ id: 'm-other' })],
    }));
    assert.equal(
      await updateMasterIfUnchanged(singlePlainWriter as unknown as MasterWriter, SAMPLE_ROW),
      'updated'
    );
  });

  it('ignores polluted Object.prototype.status, data, and error on envelopes', async () => {
    const prevStatus = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
    const prevData = Object.getOwnPropertyDescriptor(Object.prototype, 'data');
    const prevError = Object.getOwnPropertyDescriptor(Object.prototype, 'error');
    try {
      Object.defineProperty(Object.prototype, 'status', {
        value: 500,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'data', {
        value: [{ id: 'polluted' }],
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'error', {
        value: { message: 'polluted error' },
        configurable: true,
        writable: true,
      });

      // Valid minimal envelope without own status/error ignores polluted prototype status/error.
      const okWriter = makeClient(() => ({ data: [{ id: 'm1' }] }));
      assert.equal(
        await updateMasterIfUnchanged(okWriter as unknown as MasterWriter, SAMPLE_ROW),
        'updated'
      );

      // Empty {} envelope still fails closed even when Object.prototype.data is an array.
      const emptyWriter = makeClient(() => ({}));
      await assert.rejects(
        async () => updateMasterIfUnchanged(emptyWriter as unknown as MasterWriter, SAMPLE_ROW),
        /Failed to update specs of acnes-gel: PostgREST returned an empty response envelope/
      );
    } finally {
      if (prevStatus) Object.defineProperty(Object.prototype, 'status', prevStatus);
      else Reflect.deleteProperty(Object.prototype, 'status');
      if (prevData) Object.defineProperty(Object.prototype, 'data', prevData);
      else Reflect.deleteProperty(Object.prototype, 'data');
      if (prevError) Object.defineProperty(Object.prototype, 'error', prevError);
      else Reflect.deleteProperty(Object.prototype, 'error');
    }
  });
});
