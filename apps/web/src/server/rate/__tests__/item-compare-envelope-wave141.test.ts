import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveCompareTargetsResult,
  resolveVersusPlanResult,
  resolveWatchlistSlugResult,
  type ItemCompareClient,
} from '../item-compare';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

const ITEM_ID = '11111111-1111-4111-8111-111111115281';
const VARIANT_128_ID = '22222222-2222-4222-8222-222222225281';
const VARIANT_256_ID = '33333333-3333-4333-8333-333333335281';
const CATEGORY_ID = '44444444-4444-4444-8444-444444445281';

const SAMPLE_ITEM = {
  id: ITEM_ID,
  item_key: 'acme:wave141-phone',
  slug: 'wave141-phone',
  name: 'Wave 141 Phone',
  brand: 'Acme',
  model: 'Wave 141',
  category_id: CATEGORY_ID,
  default_variant_id: VARIANT_256_ID,
  min_price: 15_000_000,
  max_price: 18_000_000,
  price_variant_count: 2,
  merchant_count: 2,
  listing_count: 2,
  unknown_variant_listing_count: 0,
  updated_at: '2026-12-26T00:00:00Z',
  entity_type: 'product',
};

function makeVariantRow(
  id: string,
  slug: string,
  variantKey: string,
  storageGb: number,
  sortOrder: number
): Record<string, unknown> {
  return {
    id,
    item_id: ITEM_ID,
    slug,
    name: `Wave 141 Phone ${variantKey.toUpperCase()}`,
    variant_key: variantKey,
    variant_name: variantKey.toUpperCase(),
    sort_order: sortOrder,
    storage_gb: storageGb,
    min_price: 15_000_000,
    max_price: 18_000_000,
    merchant_count: 2,
    status: 'published',
  };
}

const VARIANT_128 = makeVariantRow(
  VARIANT_128_ID,
  'wave141-phone-128gb',
  '128gb',
  128,
  1
);
const VARIANT_256 = makeVariantRow(
  VARIANT_256_ID,
  'wave141-phone-256gb',
  '256gb',
  256,
  2
);

interface QueryState {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  rangeFrom: number;
  isMaybeSingle: boolean;
  isLimit: boolean;
}

function makeClient(
  handler: (state: QueryState) => Promise<unknown> | unknown
): ItemCompareClient {
  return {
    from(table: string) {
      const state: QueryState = {
        table,
        selectCols: '',
        eqs: new Map(),
        rangeFrom: 0,
        isMaybeSingle: false,
        isLimit: false,
      };
      const builder: Record<string, unknown> = {
        select(cols: string) {
          state.selectCols = cols;
          return builder;
        },
        eq(col: string, val: unknown) {
          state.eqs.set(col, val);
          return builder;
        },
        in() {
          return builder;
        },
        contains() {
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          state.isLimit = true;
          return Promise.resolve(handler(state));
        },
        range(from: number) {
          state.rangeFrom = from;
          return Promise.resolve(handler(state));
        },
        maybeSingle() {
          state.isMaybeSingle = true;
          return Promise.resolve(handler(state));
        },
      };
      return builder;
    },
  };
}

class CustomEnvelope {
  data: unknown = null;
  error: unknown = null;
  status = 200;
}

class CustomNonError {
  code = 'PGRST205';
  message = 'table missing';
}

class FakePostgrestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class SubArray extends Array<unknown> {}

function makeOwnProtoRecord(
  base: Record<string, unknown> = {}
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingOwnKeysProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeThrowingProtoProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    getPrototypeOf() {
      throw new Error('hostile getPrototypeOf trap');
    },
  });
}

function makeThrowingProp(
  prop: string,
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${prop}`);
    },
  });
  return obj;
}

async function captureConsoleErrors<T>(
  fn: () => Promise<T>
): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const result = await fn();
    return { result, errors };
  } finally {
    console.error = origError;
  }
}

const OUTAGE_NON_ACTIONABLE_STATUSES: ReadonlyArray<number | string> = [
  100,
  101,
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
  '100',
  ' 103 ',
  '204',
  '205',
  ' 205 ',
  '301',
  '302',
  '304',
  '308',
  '429',
  ' 429 ',
  '503',
];

const MALFORMED_STATUS_VALUES: ReadonlyArray<{
  readonly label: string;
  readonly value: unknown;
}> = [
  { label: 'negative zero -0', value: -0 },
  { label: 'LF trailing', value: '200\n' },
  { label: 'LF leading', value: '\n200' },
  { label: 'CR trailing', value: '200\r' },
  { label: 'CRLF', value: '200\r\n' },
  { label: 'TAB leading', value: '\t200' },
  { label: 'VTAB leading', value: '\v200' },
  { label: 'FF trailing', value: '200\f' },
  { label: 'NUL leading', value: '\x00200' },
  { label: 'NUL trailing', value: '200\x00' },
  { label: 'US control char', value: '200\x1f' },
  { label: 'DEL control char', value: '200\x7f' },
  { label: 'C1 NEL control char', value: '200\u0085' },
  { label: 'lone high surrogate trailing', value: '200\uD800' },
  { label: 'lone high surrogate leading', value: '\uD800200' },
  { label: 'lone low surrogate trailing', value: '200\uDC00' },
  { label: 'lone low surrogate leading', value: '\uDC00200' },
  { label: 'reversed surrogate pair', value: '200\uDC00\uD800' },
  { label: 'NBSP padding', value: '\u00A0200' },
  { label: 'BOM prefix', value: '\uFEFF200' },
  { label: 'line separator', value: '\u2028200' },
  { label: 'paragraph separator', value: '\u2029200' },
  {
    label: 'overlong ASCII-padded string (17 chars)',
    value: `${' '.repeat(14)}200`,
  },
  { label: 'string zero', value: '0' },
  { label: 'string negative zero', value: '-0' },
  { label: 'plus prefix', value: '+200' },
  { label: 'minus prefix', value: '-200' },
  { label: 'leading zero 4 digits', value: '0200' },
  { label: 'decimal string', value: '200.0' },
  { label: 'hex string', value: '0xC8' },
  { label: 'scientific notation', value: '2e2' },
  { label: 'below 100 string', value: '099' },
  { label: '600 string', value: '600' },
  { label: 'empty string', value: '' },
  { label: 'whitespace-only string', value: '   ' },
  { label: 'boxed Number', value: new Number(200) },
  { label: 'boxed String', value: new String('200') },
  { label: 'coercible valueOf object', value: { valueOf: () => 200 } },
  { label: 'boolean true', value: true },
  { label: 'Infinity', value: Number.POSITIVE_INFINITY },
  { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
];

describe('Wave 141: item-compare PostgREST envelope, status, and list hardening (DOS/Rate#5281)', () => {
  it('fails closed on errorless 1xx, 205, 3xx, and 429 across all 4 query paths instead of returning false null', async () => {
    const errorlessStatuses: ReadonlyArray<number | string> = [
      100,
      101,
      102,
      103,
      205,
      300,
      301,
      302,
      304,
      307,
      308,
      429,
      '100',
      ' 103 ',
      '205',
      ' 205 ',
      '301',
      '304',
      '429',
    ];

    for (const rawStatus of errorlessStatuses) {
      const expectedNum = Number(String(rawStatus).trim());
      const envelope = { data: null, error: null, status: rawStatus };

      // 1. readItemWithClient (items.maybeSingle)
      const itemClient = makeClient((state) => {
        if (state.table === 'items' && state.isMaybeSingle) return envelope;
        return { data: [], error: null, status: 200 };
      });
      const watchItem = await captureConsoleErrors(() =>
        resolveWatchlistSlugResult('wave141-phone', { client: itemClient })
      );
      assert.deepEqual(
        watchItem.result,
        { target: null, itemModelActive: true, degraded: true },
        `readItemWithClient must degrade on errorless status ${String(rawStatus)}`
      );
      assert.ok(
        watchItem.errors.some((line) => line.includes(`HTTP ${expectedNum}`)),
        `readItemWithClient must log HTTP ${expectedNum}`
      );

      await withQuietConsole(async () => {
        const cmpRes = await resolveCompareTargetsResult(['wave141-phone'], {
          client: itemClient,
        });
        assert.deepEqual(cmpRes, {
          targets: null,
          itemModelActive: true,
          degraded: true,
        });

        const versusRes = await resolveVersusPlanResult(
          'wave141-phone',
          'wave141-other',
          { client: itemClient }
        );
        assert.deepEqual(versusRes, {
          plan: null,
          itemModelActive: true,
          degraded: true,
        });

        // 2. getItemVariantsWithClient (master_products.range)
        const variantsClient = makeClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: SAMPLE_ITEM, error: null, status: 200 };
          }
          if (state.table === 'master_products' && !state.isMaybeSingle) {
            return { data: [], error: null, status: rawStatus };
          }
          return { data: [], error: null, status: 200 };
        });
        const watchVariants = await resolveWatchlistSlugResult(
          'wave141-phone',
          { client: variantsClient }
        );
        assert.deepEqual(
          watchVariants,
          { target: null, itemModelActive: true, degraded: true },
          `getItemVariantsWithClient must degrade on errorless status ${String(rawStatus)}`
        );

        // 3. resolveCatalogSlugWithClient variant lookup (master_products.maybeSingle)
        const singleVariantClient = makeClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: null, error: null, status: 200 };
          }
          if (state.table === 'master_products' && state.isMaybeSingle) {
            return envelope;
          }
          return { data: [], error: null, status: 200 };
        });
        const watchSingleVariant = await resolveWatchlistSlugResult(
          'wave141-phone-128gb',
          { client: singleVariantClient }
        );
        assert.deepEqual(
          watchSingleVariant,
          { target: null, itemModelActive: true, degraded: true },
          `variant maybeSingle must degrade on errorless status ${String(rawStatus)}`
        );

        // 4. getItemByPreviousSlugWithClient (items.limit)
        const prevSlugClient = makeClient((state) => {
          if (state.table === 'items' && state.isLimit) {
            return { data: [], error: null, status: rawStatus };
          }
          return { data: null, error: null, status: 200 };
        });
        const watchPrevSlug = await resolveWatchlistSlugResult(
          'old-wave141-phone',
          { client: prevSlugClient }
        );
        assert.deepEqual(
          watchPrevSlug,
          { target: null, itemModelActive: true, degraded: true },
          `getItemByPreviousSlugWithClient must degrade on errorless status ${String(rawStatus)}`
        );
      });
    }
  });

  it('classifies 42P01 and PGRST205 paired with 1xx, 204, 205, 3xx, 429, 5xx, 0, or -0 as RateDataUnavailableError, not ItemModelUnavailableError', async () => {
    await withQuietConsole(async () => {
      for (const code of ['42P01', 'PGRST205', '42703', 'PGRST204'] as const) {
        for (const rawStatus of [
          ...OUTAGE_NON_ACTIONABLE_STATUSES,
          0,
          -0,
        ] as const) {
          // Envelope-level status paired with missing-schema code
          const topClient = makeClient(() => ({
            data: null,
            error: { code, message: 'relation missing' },
            status: rawStatus,
          }));
          const topRes = await resolveWatchlistSlugResult('wave141-phone', {
            client: topClient,
          });
          assert.deepEqual(
            topRes,
            { target: null, itemModelActive: true, degraded: true },
            `${code} with envelope status=${String(rawStatus)} must degrade (RateDataUnavailableError)`
          );

          // error.status paired with missing-schema code (top-level 404)
          const nested404Client = makeClient(() => ({
            data: null,
            error: { code, message: 'relation missing', status: rawStatus },
            status: 404,
          }));
          const nested404Res = await resolveWatchlistSlugResult(
            'wave141-phone',
            { client: nested404Client }
          );
          assert.deepEqual(
            nested404Res,
            { target: null, itemModelActive: true, degraded: true },
            `${code} with error.status=${String(rawStatus)} and envelope 404 must degrade`
          );

          // error.status paired with missing-schema code (omitted top-level status)
          const nestedOmittedClient = makeClient(() => ({
            data: null,
            error: { code, message: 'relation missing', status: rawStatus },
          }));
          const nestedOmittedRes = await resolveCompareTargetsResult(
            ['wave141-phone'],
            { client: nestedOmittedClient }
          );
          assert.deepEqual(
            nestedOmittedRes,
            { targets: null, itemModelActive: true, degraded: true },
            `${code} with error.status=${String(rawStatus)} and omitted envelope status must degrade`
          );
        }
      }

      // Genuine 42P01 / PGRST205 with 400 / 404 / padded ' 404 ' / Error subclass still classifies as ItemModelUnavailableError
      for (const validMissingEnvelope of [
        {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 400,
        },
        {
          data: null,
          error: new FakePostgrestError('PGRST205', 'Could not find the table'),
          status: ' 404 ',
        },
        {
          data: null,
          error: Object.assign(Object.create(null), {
            code: 'PGRST205',
            message: 'missing table',
            status: 404,
          }),
          status: 404,
        },
      ]) {
        const missingClient = makeClient(() => validMissingEnvelope);
        const missingRes = await resolveWatchlistSlugResult('wave141-phone', {
          client: missingClient,
        });
        assert.deepEqual(missingRes, {
          target: null,
          itemModelActive: false,
          degraded: false,
        });
      }
    });
  });

  it('rejects -0 as Invalid database HTTP status while keeping +0 as HTTP 0 transport failure', async () => {
    const negZeroClient = makeClient(() => ({
      data: null,
      error: null,
      status: -0,
    }));
    const negZeroCapture = await captureConsoleErrors(() =>
      resolveWatchlistSlugResult('wave141-phone', { client: negZeroClient })
    );
    assert.deepEqual(negZeroCapture.result, {
      target: null,
      itemModelActive: true,
      degraded: true,
    });
    assert.ok(
      negZeroCapture.errors.some(
        (line) =>
          line.includes('Invalid database HTTP status') &&
          !line.includes('HTTP 0')
      ),
      '-0 must be rejected as Invalid database HTTP status, not HTTP 0'
    );

    const posZeroClient = makeClient(() => ({
      data: null,
      error: null,
      status: 0,
    }));
    const posZeroCapture = await captureConsoleErrors(() =>
      resolveWatchlistSlugResult('wave141-phone', { client: posZeroClient })
    );
    assert.deepEqual(posZeroCapture.result, {
      target: null,
      itemModelActive: true,
      degraded: true,
    });
    assert.ok(
      posZeroCapture.errors.some((line) => line.includes('HTTP 0')),
      '+0 must remain HTTP 0 transport failure'
    );
  });

  it('rejects control chars, lone UTF-16 surrogates, >16 char strings, non-ASCII whitespace, and malformed numeric statuses', async () => {
    await withQuietConsole(async () => {
      for (const tc of MALFORMED_STATUS_VALUES) {
        const topClient = makeClient(() => ({
          data: null,
          error: null,
          status: tc.value,
        }));
        const topRes = await resolveWatchlistSlugResult('wave141-phone', {
          client: topClient,
        });
        assert.deepEqual(
          topRes,
          { target: null, itemModelActive: true, degraded: true },
          `top-level status ${tc.label} must fail closed`
        );

        const errStatusClient = makeClient(() => ({
          data: null,
          error: {
            code: 'PGRST205',
            message: 'table missing',
            status: tc.value,
          },
          status: 404,
        }));
        const errRes = await resolveWatchlistSlugResult('wave141-phone', {
          client: errStatusClient,
        });
        assert.deepEqual(
          errRes,
          { target: null, itemModelActive: true, degraded: true },
          `error.status ${tc.label} with PGRST205 must fail closed`
        );
      }

      // Valid ASCII-space-padded and numeric 200 / 206 statuses remain accepted
      for (const okStatus of [
        200,
        206,
        '200',
        ' 200 ',
        '206',
        '  206  ',
      ] as const) {
        const okClient = makeClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: SAMPLE_ITEM, error: null, status: okStatus };
          }
          if (state.table === 'master_products' && !state.isMaybeSingle) {
            return {
              data: state.rangeFrom === 0 ? [VARIANT_128, VARIANT_256] : [],
              error: null,
              status: okStatus,
            };
          }
          return { data: [], error: null, status: okStatus };
        });
        const okRes = await resolveWatchlistSlugResult('wave141-phone', {
          client: okClient,
        });
        assert.equal(okRes.itemModelActive, true);
        assert.equal(okRes.degraded, false);
        assert.equal(okRes.target?.variantSlug, 'wave141-phone-256gb');
      }
    });
  });

  it('rejects own __proto__, throwing ownKeys envelopes, and non-plain or hostile rawError objects', async () => {
    const hostileEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      {
        label: 'own __proto__ envelope via defineProperty',
        value: makeOwnProtoRecord({
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'own __proto__ envelope via JSON.parse',
        value: JSON.parse(
          '{"__proto__":{"polluted":true},"data":null,"error":null,"status":200}'
        ),
      },
      {
        label: 'null-proto envelope with own __proto__',
        value: Object.defineProperty(
          Object.assign(Object.create(null), {
            data: null,
            error: null,
            status: 200,
          }),
          '__proto__',
          { value: {}, enumerable: true, configurable: true }
        ),
      },
      {
        label: 'throwing ownKeys proxy envelope',
        value: makeThrowingOwnKeysProxy({
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'throwing getPrototypeOf proxy envelope',
        value: makeThrowingProtoProxy({
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'revoked proxy envelope',
        value: makeRevokedProxy({
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Date envelope',
        value: Object.assign(new Date(), {
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Map envelope',
        value: Object.assign(new Map(), {
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Set envelope',
        value: Object.assign(new Set(), {
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'RegExp envelope',
        value: Object.assign(/rate/, {
          data: SAMPLE_ITEM,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'custom class envelope',
        value: new CustomEnvelope(),
      },
    ];

    const errorWithOwnProto = new FakePostgrestError(
      'PGRST205',
      'table missing'
    );
    Object.defineProperty(errorWithOwnProto, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const hostileErrors: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      {
        label: 'Date rawError with PGRST205',
        value: Object.assign(new Date(), {
          code: 'PGRST205',
          message: 'missing',
        }),
      },
      {
        label: 'RegExp rawError with PGRST205',
        value: Object.assign(/pgrst/, {
          code: 'PGRST205',
          message: 'missing',
        }),
      },
      {
        label: 'Map rawError with PGRST205',
        value: Object.assign(new Map(), {
          code: 'PGRST205',
          message: 'missing',
        }),
      },
      {
        label: 'Set rawError with PGRST205',
        value: Object.assign(new Set(), {
          code: 'PGRST205',
          message: 'missing',
        }),
      },
      {
        label: 'Array rawError with PGRST205',
        value: Object.assign([], { code: 'PGRST205', message: 'missing' }),
      },
      {
        label: 'custom non-Error class rawError',
        value: new CustomNonError(),
      },
      {
        label: 'prototype-delegated rawError',
        value: Object.create({ code: 'PGRST205', message: 'missing' }),
      },
      {
        label: 'plain own __proto__ rawError via defineProperty',
        value: makeOwnProtoRecord({ code: 'PGRST205', message: 'missing' }),
      },
      {
        label: 'plain own __proto__ rawError via JSON.parse',
        value: JSON.parse(
          '{"__proto__":{"polluted":true},"code":"42P01","message":"missing"}'
        ),
      },
      {
        label: 'Error subclass with own __proto__',
        value: errorWithOwnProto,
      },
      {
        label: 'revoked proxy rawError',
        value: makeRevokedProxy({ code: 'PGRST205', message: 'missing' }),
      },
      {
        label: 'throwing ownKeys proxy rawError',
        value: makeThrowingOwnKeysProxy({
          code: 'PGRST205',
          message: 'missing',
        }),
      },
      {
        label: 'throwing code getter rawError',
        value: makeThrowingProp('code', { message: 'missing' }),
      },
      {
        label: 'throwing message getter rawError',
        value: makeThrowingProp('message', { code: 'PGRST205' }),
      },
      {
        label: 'primitive string rawError',
        value: 'PGRST205',
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of hostileEnvelopes) {
        const client = makeClient(() => tc.value);
        const res = await resolveWatchlistSlugResult('wave141-phone', {
          client,
        });
        assert.deepEqual(
          res,
          { target: null, itemModelActive: true, degraded: true },
          `${tc.label} must fail closed`
        );
      }

      for (const tc of hostileErrors) {
        const client = makeClient(() => ({
          data: null,
          error: tc.value,
          status: 404,
        }));
        const res = await resolveWatchlistSlugResult('wave141-phone', {
          client,
        });
        assert.deepEqual(
          res,
          { target: null, itemModelActive: true, degraded: true },
          `${tc.label} must fail closed as RateDataUnavailableError`
        );
      }
    });
  });

  it('fails closed in getItemVariantsWithClient and getItemByPreviousSlugWithClient on non-plain, subclassed, own __proto__, or throwing list data', async () => {
    const subArray = new SubArray();
    subArray.push(VARIANT_128);

    const nullProtoArray: unknown[] = [VARIANT_128];
    Object.setPrototypeOf(nullProtoArray, null);

    const ownProtoArray: unknown[] = [VARIANT_128];
    Object.defineProperty(ownProtoArray, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const nonEnumOwnProtoArray: unknown[] = [VARIANT_128];
    Object.defineProperty(nonEnumOwnProtoArray, '__proto__', {
      value: { polluted: true },
      enumerable: false,
      configurable: true,
    });

    const throwingLengthArray = new Proxy([VARIANT_128], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('hostile length getter');
        return Reflect.get(target, prop, receiver);
      },
    });

    const makeBadLengthArray = (badLen: unknown) =>
      new Proxy([VARIANT_128], {
        get(target, prop, receiver) {
          if (prop === 'length') return badLen;
          return Reflect.get(target, prop, receiver);
        },
      });

    const throwingDescriptorArray = new Proxy([VARIANT_128], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') throw new Error('hostile descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });

    const throwingIndexArray: unknown[] = [];
    Object.defineProperty(throwingIndexArray, '0', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('hostile index getter');
      },
    });
    throwingIndexArray.length = 1;

    const badListPayloads: ReadonlyArray<{
      readonly label: string;
      readonly data: unknown;
    }> = [
      { label: 'null', data: null },
      { label: 'undefined', data: undefined },
      { label: 'plain object', data: { 0: VARIANT_128, length: 1 } },
      { label: 'string', data: '[]' },
      { label: 'number', data: 123 },
      { label: 'Array subclass', data: subArray },
      { label: 'null-prototype array', data: nullProtoArray },
      { label: 'array with enumerable own __proto__', data: ownProtoArray },
      {
        label: 'array with non-enumerable own __proto__',
        data: nonEnumOwnProtoArray,
      },
      { label: 'revoked proxy array', data: makeRevokedProxy([VARIANT_128]) },
      {
        label: 'throwing getPrototypeOf proxy array',
        data: makeThrowingProtoProxy([VARIANT_128]),
      },
      {
        label: 'throwing ownKeys (Object.keys) proxy array',
        data: makeThrowingOwnKeysProxy([VARIANT_128]),
      },
      {
        label: 'throwing getOwnPropertyDescriptor proxy array',
        data: throwingDescriptorArray,
      },
      { label: 'throwing .length proxy array', data: throwingLengthArray },
      { label: '-0 .length proxy array', data: makeBadLengthArray(-0) },
      {
        label: 'NaN .length proxy array',
        data: makeBadLengthArray(Number.NaN),
      },
      { label: '-1 .length proxy array', data: makeBadLengthArray(-1) },
      { label: '1.5 .length proxy array', data: makeBadLengthArray(1.5) },
      { label: 'string .length proxy array', data: makeBadLengthArray('1') },
      {
        label: 'overflow > 2^32-1 .length proxy array',
        data: makeBadLengthArray(0x1_0000_0000),
      },
      {
        label: 'lying length 0 proxy array with own index 0',
        data: makeBadLengthArray(0),
      },
      { label: 'throwing index 0 getter array', data: throwingIndexArray },
    ];

    const fullBatch1 = Array.from({ length: 1000 }, (_, i) =>
      makeVariantRow(
        `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
        `wave141-phone-${i}gb`,
        `${i}gb`,
        i + 1,
        i
      )
    );

    await withQuietConsole(async () => {
      for (const tc of badListPayloads) {
        // 1. getItemVariantsWithClient batch 0
        const batch0Client = makeClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: SAMPLE_ITEM, error: null, status: 200 };
          }
          if (state.table === 'master_products' && !state.isMaybeSingle) {
            return { data: tc.data, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });
        const batch0Res = await resolveWatchlistSlugResult('wave141-phone', {
          client: batch0Client,
        });
        assert.deepEqual(
          batch0Res,
          { target: null, itemModelActive: true, degraded: true },
          `getItemVariantsWithClient batch 0 must fail closed on ${tc.label}`
        );

        // 2. getItemVariantsWithClient batch 1 (must NOT silently truncate after batch 0)
        const batch1Client = makeClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: SAMPLE_ITEM, error: null, status: 200 };
          }
          if (state.table === 'master_products' && !state.isMaybeSingle) {
            return {
              data: state.rangeFrom === 0 ? fullBatch1 : tc.data,
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        });
        const batch1Res = await resolveCompareTargetsResult(['wave141-phone'], {
          client: batch1Client,
        });
        assert.deepEqual(
          batch1Res,
          { targets: null, itemModelActive: true, degraded: true },
          `getItemVariantsWithClient batch 1 must fail closed instead of truncating on ${tc.label}`
        );

        // 3. getItemByPreviousSlugWithClient
        const prevSlugClient = makeClient((state) => {
          if (state.table === 'items' && state.isLimit) {
            return { data: tc.data, error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        });
        const prevSlugRes = await resolveWatchlistSlugResult(
          'old-wave141-phone',
          { client: prevSlugClient }
        );
        assert.deepEqual(
          prevSlugRes,
          { target: null, itemModelActive: true, degraded: true },
          `getItemByPreviousSlugWithClient must fail closed on ${tc.label}`
        );
      }
    });

    // Healthy plain arrays (including sparse plain Array.prototype, multi-batch, and previous_slug) still succeed
    const sparseVariants: unknown[] = [];
    sparseVariants[2] = VARIANT_128;
    sparseVariants[5] = VARIANT_256;

    const healthyClient = makeClient((state) => {
      if (state.table === 'items' && state.isMaybeSingle) {
        if (state.eqs.get('slug') === 'wave141-phone') {
          return { data: SAMPLE_ITEM, error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      }
      if (state.table === 'items' && state.isLimit) {
        return { data: [SAMPLE_ITEM], error: null, status: 200 };
      }
      if (state.table === 'master_products' && !state.isMaybeSingle) {
        return {
          data: state.rangeFrom === 0 ? sparseVariants : [],
          error: null,
          status: 200,
        };
      }
      return { data: null, error: null, status: 200 };
    });

    const sparseRes = await resolveWatchlistSlugResult('wave141-phone', {
      client: healthyClient,
    });
    assert.equal(sparseRes.itemModelActive, true);
    assert.equal(sparseRes.degraded, false);
    assert.deepEqual(sparseRes.target, {
      variantSlug: 'wave141-phone-256gb',
      itemSlug: 'wave141-phone',
      itemCategoryId: CATEGORY_ID,
      sizeRequired: true,
    });

    const movedRes = await resolveWatchlistSlugResult('old-wave141-phone', {
      client: healthyClient,
    });
    assert.equal(movedRes.itemModelActive, true);
    assert.equal(movedRes.degraded, false);
    assert.equal(movedRes.target?.itemSlug, 'wave141-phone');
  });
});
