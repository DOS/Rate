/**
 * DOS/Rate#5325 (Wave 144): `publish-masters.ts` must fail closed across PostgREST reads,
 * keyset pagination, compare-and-swap (CAS) updates, and `refresh_item_stats` RPCs on:
 * - non-plain envelopes, primitives, arrays, revoked proxies, empty `{}` envelopes
 * - throwing property getters (`error`, `data`, `status`, `then`, `error.message`/`status`/`code`)
 * - falsy/unexpected error shapes (`{ error: false }`, `0`, `""`, `[]`, `{}`) and `error.status`
 * - invalid/failure HTTP statuses (`0`, `-0`, `1xx`, `204` on SELECT/UPDATE, `205` everywhere,
 *   `3xx`, `4xx`, `429`, `5xx`, out-of-range/non-integer/string/null statuses)
 * - HTTP `204` allowed ONLY on `refreshItemRollupAfterPublish` (with null/omitted data), while
 *   bad statuses or malformed RPC envelopes log `publish.item_stats_rpc_warn` and return `false`
 * - `maybeSingle` non-null non-plain data errors in `publishSeedMastersWith`
 * - `categories` keyset pagination (> 1000 rows), stuck cursor / bad tail detection, and
 *   strict `Array.isArray(data)` list checks while preserving non-plain element skipping
 * - CAS update non-array / malformed row / `updatedRows[0].id !== targetId` rejection before
 *   incrementing `published` or calling `refreshItemRollupAfterPublish`
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { ProductSpecifications } from '@repo/shared-data';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  publishSeedMastersWith,
  refreshItemRollupAfterPublish,
  runCrawledPublish,
  type CrawledMasterRow,
} from '../jobs/publish-masters.js';
import type { RateSupabaseClient } from '../types.js';

const SAMPLE_IMG = 'https://cdn.rate.vn/devices/sample-phone.jpg';
const TV_IMG = 'https://cdn.rate.vn/tvs/lg-oled55c4.jpg';

class CustomEnvelopeClass {
  public readonly data: unknown;
  public readonly error: unknown;
  public readonly status: number;

  constructor(data: unknown = [], error: unknown = null, status = 200) {
    this.data = data;
    this.error = error;
    this.status = status;
  }
}

class CustomRowClass {
  public readonly id: string;
  public readonly item_id: string;

  constructor(id: string, itemId = 'item-1') {
    this.id = id;
    this.item_id = itemId;
  }
}

function makePhoneSpecs(): ProductSpecifications {
  return {
    category_slug: 'smartphones',
    availability: { status: 'Available' },
    design: { dimensions: '147 x 71 x 7.8 mm' },
    display: { size: '6.1 inches' },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3561 },
    camera: { main_camera: '48 MP', second_camera: '12 MP' },
    connectivity: { wifi: 'Wi-Fi 7' },
    cellular: { network_technology: 'GSM / LTE / 5G' },
    multimedia: { loudspeaker: 'Stereo' },
    regulatory: { certifications: 'CE' },
  } as ProductSpecifications;
}

function makeSeed(overrides: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return {
    name: 'Apple iPhone 17e 256GB',
    brand: 'Apple',
    model: 'iPhone 17e',
    categorySlug: 'smartphones',
    slug: 'apple-iphone-17e-256gb',
    model_key: 'apple:iphone-17e:256gb',
    variant_name: '256GB',
    description: 'Flagship phone',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.1,
    battery_mah: 4000,
    has_5g: true,
    colors: ['Black'],
    images: [SAMPLE_IMG],
    key_specs: { display: '6.1 inch' },
    specifications: makePhoneSpecs(),
    ...overrides,
  };
}

function makeSeedDraftRow(
  seed: FlagshipDeviceSeed,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'seed-master-1',
    model_key: seed.model_key,
    slug: seed.slug,
    status: 'draft',
    category_id: 'cat-smartphones',
    images: [...seed.images],
    thumbnail: seed.images[0],
    specifications: makePhoneSpecs(),
    item_id: 'item-seed-1',
    ...overrides,
  };
}

function makeCrawledMaster(
  overrides: Record<string, unknown> = {},
  categorySlug = 'tvs'
): CrawledMasterRow {
  return {
    id: 'master-tv-1',
    model_key: 'lg:oled55c4:unknown',
    slug: 'lg-oled55c4',
    name: 'LG OLED55C4',
    brand: 'LG',
    status: 'draft',
    category_id: `cat-${categorySlug}`,
    entity_type: 'product',
    images: [TV_IMG],
    thumbnail: TV_IMG,
    specifications: {
      category_slug: categorySlug,
      availability: { status: 'Available' },
    },
    ...overrides,
  };
}

function makeCrawledPlaceMaster(overrides: Record<string, unknown> = {}): CrawledMasterRow {
  return {
    id: 'master-cafe-1',
    model_key: 'highlands:dong-khoi:hcm',
    slug: 'highlands-dong-khoi-hcm',
    name: 'Highlands Coffee Dong Khoi',
    brand: 'Highlands Coffee',
    status: 'draft',
    category_id: 'cat-cafes',
    entity_type: 'place',
    images: [],
    thumbnail: null,
    specifications: {
      category_slug: 'cafes',
      availability: { status: 'Available' },
    },
    ...overrides,
  };
}

function makeTvListing(masterId = 'master-tv-1'): Record<string, unknown> {
  return {
    id: 'listing-tv-1',
    cluster_id: masterId,
    price_current: 24_990_000,
    currency: 'VND',
    availability: 'in_stock',
    origin: 'crawl',
  };
}

function makePlaceDetail(masterId = 'master-cafe-1'): Record<string, unknown> {
  return {
    master_id: masterId,
    place_key: 'highlands:hcm:dong-khoi',
    branch_group_key: 'highlands-coffee',
    province_code: 'hcm',
    address: '123 Dong Khoi, Quan 1, TP Ho Chi Minh',
  };
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function selfRevokingEnvelopeProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function throwingOwnDescProxy(): unknown {
  return new Proxy(
    {},
    {
      getPrototypeOf: () => Object.prototype,
      getOwnPropertyDescriptor: () => {
        throw new TypeError('SECRET_OWN_DESC_TRAP');
      },
    }
  );
}

function ownProtoEnvelope(data: unknown = []): unknown {
  const obj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  obj.data = data;
  obj.error = null;
  obj.status = 200;
  return obj;
}

function throwingLengthArray(): unknown {
  return new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LENGTH_GETTER');
      return undefined;
    },
  });
}

function fakeLengthArray(lengthValue: unknown): unknown {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return lengthValue;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function throwingIndexArray(): unknown {
  const arr: unknown[] = [{}];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

interface RecordedOp {
  readonly kind: 'select' | 'update' | 'rpc';
  readonly target: string;
  readonly columns?: string;
  readonly filters: ReadonlyArray<readonly [string, string, unknown]>;
  readonly orderCol?: string;
  readonly limitN?: number;
  readonly single?: boolean;
  readonly rpcArgs?: Record<string, unknown>;
}

function makeFlexClient(
  handler: (op: RecordedOp) => unknown,
  opts: { readonly rawReturn?: (op: RecordedOp) => boolean } = {}
) {
  const ops: RecordedOp[] = [];

  const finish = (op: RecordedOp): unknown => {
    ops.push(op);
    if (opts.rawReturn?.(op)) {
      return handler(op);
    }
    return {
      then(resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) {
        try {
          resolve(handler(op));
        } catch (err) {
          reject?.(err);
        }
      },
    };
  };

  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      return finish({
        kind: 'rpc',
        target: name,
        filters: [],
        rpcArgs: { ...args },
      });
    },
    from(table: string) {
      const filters: Array<readonly [string, string, unknown]> = [];
      let columns: string | undefined;
      let orderCol: string | undefined;
      let limitN: number | undefined;
      let isUpdate = false;

      const builder = {
        select(cols: string) {
          columns = cols;
          if (isUpdate) {
            return finish({
              kind: 'update',
              target: table,
              columns,
              filters: [...filters],
              orderCol,
              limitN,
            });
          }
          return builder;
        },
        update(_payload: Record<string, unknown>) {
          isUpdate = true;
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push(['eq', col, val]);
          return builder;
        },
        in(col: string, vals: unknown[]) {
          filters.push(['in', col, vals]);
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push(['gt', col, val]);
          return builder;
        },
        order(col: string) {
          orderCol = col;
          return builder;
        },
        limit(n: number) {
          limitN = n;
          return finish({
            kind: 'select',
            target: table,
            columns,
            filters: [...filters],
            orderCol,
            limitN,
          });
        },
        maybeSingle() {
          return finish({
            kind: 'select',
            target: table,
            columns,
            filters: [...filters],
            orderCol,
            single: true,
          });
        },
      };
      return builder;
    },
  };

  return { client: client as unknown as RateSupabaseClient, ops };
}

async function captureWarnEvents<T>(
  fn: () => Promise<T>
): Promise<{ readonly result: T; readonly warns: Array<Record<string, unknown>> }> {
  const warns: Array<Record<string, unknown>> = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string') {
      try {
        warns.push(JSON.parse(first) as Record<string, unknown>);
        return;
      } catch {
        // Fallback to raw entry.
      }
    }
    warns.push({ raw: args });
  };
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.warn = origWarn;
  }
}

const BAD_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['undefined', () => undefined],
  ['string primitive', () => 'ok'],
  ['number primitive', () => 200],
  ['boolean primitive', () => true],
  ['empty array', () => []],
  ['array of objects', () => [{ id: 'cat-1' }]],
  ['Date instance', () => new Date()],
  ['Map instance', () => new Map()],
  ['Set instance', () => new Set()],
  ['Error instance', () => new Error('boom')],
  ['custom class instance', () => new CustomEnvelopeClass([{ id: 'cat-1' }], null, 200)],
  ['empty object {}', () => ({})],
  ['status only without data or error', () => ({ status: 200 })],
  ['both data and error undefined', () => ({ data: undefined, error: undefined, status: 200 })],
  ['error: false', () => ({ data: [], error: false, status: 200 })],
  ['error: 0', () => ({ data: [], error: 0, status: 200 })],
  ['error: empty string', () => ({ data: [], error: '', status: 200 })],
  ['error: true', () => ({ data: [], error: true, status: 200 })],
  ['error: array', () => ({ data: [], error: ['bad'], status: 200 })],
  ['error: empty object', () => ({ data: [], error: {}, status: 200 })],
  ['error: Date', () => ({ data: [], error: new Date(), status: 200 })],
  ['error: revoked proxy', () => ({ data: [], error: revokedProxy(), status: 200 })],
  ['error.status 0', () => ({ data: null, error: { status: 0 } })],
  ['error.status 429', () => ({ data: null, error: { status: 429 } })],
  [
    'error.status 503 with empty message',
    () => ({ data: null, error: { message: '', status: 503 } }),
  ],
  ['error.status -0', () => ({ data: null, error: { status: -0 } })],
  ['error.status string', () => ({ data: null, error: { status: '502' } })],
  ['throwing error getter', () => throwingGetter('error', { data: [] })],
  ['throwing data getter', () => throwingGetter('data', { error: null, status: 200 })],
  ['throwing status getter', () => throwingGetter('status', { data: [], error: null })],
  ['throwing error.message getter', () => ({ data: null, error: throwingGetter('message') })],
  ['throwing error.status getter', () => ({ data: null, error: throwingGetter('status') })],
  ['throwing error.details getter', () => ({ data: null, error: throwingGetter('details') })],
  ['throwing error.hint getter', () => ({ data: null, error: throwingGetter('hint') })],
  ['throwing ownPropertyDescriptor proxy', () => throwingOwnDescProxy()],
  ['self-revoking envelope proxy', () => selfRevokingEnvelopeProxy()],
  ['own __proto__ envelope', () => ownProtoEnvelope([])],
];

const BAD_STATUSES: ReadonlyArray<readonly [string, unknown]> = [
  ['0', 0],
  ['-0', -0],
  ['-1', -1],
  ['100', 100],
  ['101', 101],
  ['199', 199],
  ['205', 205],
  ['300', 300],
  ['301', 301],
  ['302', 302],
  ['304', 304],
  ['399', 399],
  ['400', 400],
  ['401', 401],
  ['403', 403],
  ['404', 404],
  ['429', 429],
  ['499', 499],
  ['500', 500],
  ['502', 502],
  ['503', 503],
  ['504', 504],
  ['599', 599],
  ['600', 600],
  ['200.5', 200.5],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['string 200', '200'],
  ['null', null],
  ['boolean true', true],
  ['object', {}],
];

// ============================================================================
// 1. refreshItemRollupAfterPublish: HTTP 204 allowance vs failure/malformed
// ============================================================================

test('refreshItemRollupAfterPublish allows 200, 204 (null/omitted data), and omitted status, and rejects 204 with data', async () => {
  const validEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
    ['omitted status with data: null', { data: null, error: null }],
    ['omitted status and omitted data', { error: null }],
    ['status 200 with data: null', { data: null, error: null, status: 200 }],
    ['status 204 with data: null', { data: null, error: null, status: 204 }],
    ['status 204 with omitted data', { error: null, status: 204 }],
    ['status 204 with undefined data', { data: undefined, error: null, status: 204 }],
    [
      'null-prototype envelope with 204',
      Object.assign(Object.create(null) as Record<string, unknown>, {
        data: null,
        error: null,
        status: 204,
      }),
    ],
  ];

  for (const [label, envelope] of validEnvelopes) {
    const { client } = makeFlexClient(() => envelope);
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(client, 'item-1', 'apple:iphone-17e:256gb')
    );
    assert.equal(result, true, `expected ${label} to succeed`);
    assert.equal(warns.length, 0, `expected no warning for ${label}`);
  }

  // Real @supabase/supabase-js createClient returning HTTP 204 No Content.
  const real204 = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async () => new Response(null, { status: 204 }),
    },
  }).schema('rate');
  const { result: realRes, warns: realWarns } = await captureWarnEvents(() =>
    refreshItemRollupAfterPublish(
      real204 as unknown as RateSupabaseClient,
      'item-real-204',
      'apple:iphone-17e:256gb'
    )
  );
  assert.equal(realRes, true);
  assert.equal(realWarns.length, 0);

  // HTTP 204 with unexpected non-null data must fail closed and warn.
  for (const unexpectedData of [[], {}, 'unexpected', 0, false]) {
    const { client } = makeFlexClient(() => ({
      data: unexpectedData,
      error: null,
      status: 204,
    }));
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(client, 'item-1', 'apple:iphone-17e:256gb')
    );
    assert.equal(result, false);
    assert.equal(warns.length, 1);
    assert.equal(warns[0]!.event, 'publish.item_stats_rpc_warn');
    assert.match(String(warns[0]!.message), /204 with unexpected data/);
  }
});

test('refreshItemRollupAfterPublish logs publish.item_stats_rpc_warn and returns false on bad statuses and malformed envelopes', async () => {
  for (const [label, status] of BAD_STATUSES) {
    const { client } = makeFlexClient(() => ({ data: null, error: null, status }));
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(client, 'item-bad-status', 'apple:iphone-17e:256gb')
    );
    assert.equal(result, false, `expected RPC status ${label} to return false`);
    assert.equal(warns.length, 1, `expected warning for RPC status ${label}`);
    assert.equal(warns[0]!.event, 'publish.item_stats_rpc_warn');
  }

  for (const [label, buildEnvelope] of BAD_ENVELOPES) {
    const { client } = makeFlexClient(() => buildEnvelope());
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(client, 'item-bad-env', 'apple:iphone-17e:256gb')
    );
    assert.equal(result, false, `expected RPC envelope ${label} to return false`);
    assert.equal(warns.length, 1, `expected warning for RPC envelope ${label}`);
    assert.equal(warns[0]!.event, 'publish.item_stats_rpc_warn');
    assert.doesNotMatch(String(warns[0]!.message), /SECRET_/);
  }

  // Direct synchronous revoked proxy and throwing `then` getter returned by rpc().
  for (const [label, buildRaw] of [
    ['sync revoked proxy', () => revokedProxy()],
    ['sync throwing then getter', () => throwingGetter('then', { data: null, error: null })],
  ] as const) {
    const { client } = makeFlexClient(() => buildRaw(), { rawReturn: () => true });
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(client, 'item-raw', 'apple:iphone-17e:256gb')
    );
    assert.equal(result, false, `expected ${label} to return false`);
    assert.equal(warns.length, 1, `expected warning for ${label}`);
    assert.equal(warns[0]!.event, 'publish.item_stats_rpc_warn');
    assert.doesNotMatch(String(warns[0]!.message), /SECRET_/);
  }

  // Real createClient returning 503 / 429 / 205 logs warning and returns false.
  for (const status of [205, 429, 503]) {
    const body = status === 205 ? null : JSON.stringify({ message: `http ${status}` });
    const realBad = createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async () =>
          new Response(body, {
            status,
            headers: body ? { 'content-type': 'application/json' } : undefined,
          }),
      },
    }).schema('rate');
    const { result, warns } = await captureWarnEvents(() =>
      refreshItemRollupAfterPublish(
        realBad as unknown as RateSupabaseClient,
        'item-real-bad',
        'apple:iphone-17e:256gb'
      )
    );
    assert.equal(result, false, `expected real HTTP ${status} to return false`);
    assert.equal(warns.length, 1);
    assert.equal(warns[0]!.event, 'publish.item_stats_rpc_warn');
  }
});

// ============================================================================
// 2. publishSeedMastersWith: envelopes, HTTP 204/bad statuses, maybeSingle, CAS
// ============================================================================

test('publishSeedMastersWith rejects malformed envelopes, HTTP 204, and bad statuses on categories, master_products, and update', async () => {
  const seed = makeSeed();

  // Categories maybeSingle rejects HTTP 204, all bad statuses, missing data, and all bad envelopes.
  for (const [label, status] of [['204', 204] as const, ...BAD_STATUSES]) {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') {
        return { data: { id: 'cat-smartphones' }, error: null, status };
      }
      return { data: makeSeedDraftRow(seed), error: null, status: 200 };
    });
    await assert.rejects(
      () => publishSeedMastersWith(client, { seeds: [seed], only: [seed.model_key] }),
      /Failed to look up category smartphones/,
      `expected seed categories status ${label} to fail`
    );
  }

  for (const [label, buildEnvelope] of [
    ...BAD_ENVELOPES,
    ['missing data on SELECT', () => ({ error: null, status: 200 })],
  ] as ReadonlyArray<readonly [string, () => unknown]>) {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') return buildEnvelope();
      return { data: makeSeedDraftRow(seed), error: null, status: 200 };
    });
    await assert.rejects(
      () => publishSeedMastersWith(client, { seeds: [seed], only: [seed.model_key] }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to look up category smartphones/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `expected seed categories envelope ${label} to fail`
    );
  }

  // master_products maybeSingle rejects HTTP 204, bad statuses, and bad envelopes.
  for (const [label, status] of [['204', 204] as const, ...BAD_STATUSES]) {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      return { data: makeSeedDraftRow(seed), error: null, status };
    });
    await assert.rejects(
      () => publishSeedMastersWith(client, { seeds: [seed], only: [seed.model_key] }),
      /Failed to look up apple:iphone-17e:256gb/,
      `expected seed master_products status ${label} to fail`
    );
  }

  // Seed UPDATE rejects HTTP 204, bad statuses, and bad envelopes without calling RPC.
  for (const [label, status] of [['204', 204] as const, ...BAD_STATUSES]) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      if (op.kind === 'select') return { data: makeSeedDraftRow(seed), error: null, status: 200 };
      if (op.kind === 'update') {
        return { data: [{ id: 'seed-master-1', item_id: 'item-seed-1' }], error: null, status };
      }
      return { data: null, error: null, status: 204 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed],
          only: [seed.model_key],
          apply: true,
          expect: 1,
        }),
      /Failed to publish apple:iphone-17e:256gb/,
      `expected seed update status ${label} to fail`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false,
      `expected no RPC call on update status ${label}`
    );
  }
});

test('publishSeedMastersWith maybeSingle treats only null as not-found and throws malformed-data on non-null non-records', async () => {
  const seed1 = makeSeed();
  const seed2 = makeSeed({
    model_key: 'apple:iphone-17e:512gb',
    slug: 'apple-iphone-17e-512gb',
  });

  // Genuine not-found (data === null) for categories produces a blocker, not a malformed error.
  {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') return { data: null, error: null, status: 200 };
      return { data: makeSeedDraftRow(seed1), error: null, status: 200 };
    });
    await assert.rejects(
      () => publishSeedMastersWith(client, { seeds: [seed1], only: [seed1.model_key] }),
      /no category "smartphones" exists/
    );
  }

  // Non-null non-plain data on categories maybeSingle throws malformed-data immediately.
  const nonPlainValues: ReadonlyArray<readonly [string, () => unknown]> = [
    ['string', () => 'cat-smartphones'],
    ['number', () => 123],
    ['boolean', () => true],
    ['array', () => [{ id: 'cat-smartphones' }]],
    ['Date', () => new Date()],
    ['Map', () => new Map()],
    ['class instance', () => new CustomRowClass('cat-smartphones')],
    ['own __proto__ object', () => JSON.parse('{"__proto__":{"x":1},"id":"cat-smartphones"}')],
    ['throwing id getter', () => throwingGetter('id')],
  ];
  for (const [label, buildVal] of nonPlainValues) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories') return { data: buildVal(), error: null, status: 200 };
      return { data: makeSeedDraftRow(seed1), error: null, status: 200 };
    });
    await assert.rejects(
      () => publishSeedMastersWith(client, { seeds: [seed1], only: [seed1.model_key] }),
      /Failed to look up category smartphones: malformed category response data/,
      `expected categories maybeSingle ${label} to throw malformed error`
    );
    assert.equal(
      ops.some(o => o.target === 'master_products'),
      false,
      `should abort before querying master_products on malformed category (${label})`
    );
  }

  // Genuine not-found (data === null) for master_products collects failures across seeds.
  {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      return { data: null, error: null, status: 200 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed1, seed2],
          only: [seed1.model_key, seed2.model_key],
        }),
      /Cannot publish \(2\), nothing written/
    );
    assert.equal(
      ops.filter(o => o.target === 'master_products').length,
      2,
      'genuine null not-found should check all seeds before summarizing'
    );
  }

  // Non-null non-plain data on master_products maybeSingle throws immediately (does not continue).
  for (const [label, buildVal] of nonPlainValues.slice(0, -1)) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      return { data: buildVal(), error: null, status: 200 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed1, seed2],
          only: [seed1.model_key, seed2.model_key],
        }),
      /Failed to look up apple:iphone-17e:256gb: malformed master_products data/,
      `expected master_products maybeSingle ${label} to throw malformed error`
    );
    assert.equal(
      ops.filter(o => o.target === 'master_products').length,
      1,
      `malformed master_products (${label}) must abort immediately`
    );
  }
});

test('publishSeedMastersWith CAS write rejects non-array responses, malformed rows, and mismatched row IDs before RPC', async () => {
  const seed = makeSeed();

  const nonArrayPayloads: ReadonlyArray<readonly [string, () => unknown]> = [
    ['null', () => null],
    ['plain object', () => ({ id: 'seed-master-1', item_id: 'item-seed-1' })],
    ['string', () => 'ok'],
    ['number', () => 1],
    ['Date', () => new Date()],
  ];
  for (const [label, buildData] of nonArrayPayloads) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      if (op.kind === 'select') return { data: makeSeedDraftRow(seed), error: null, status: 200 };
      if (op.kind === 'update') return { data: buildData(), error: null, status: 200 };
      return { data: null, error: null, status: 204 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed],
          only: [seed.model_key],
          apply: true,
          expect: 1,
        }),
      /malformed non-array update response/,
      `expected seed update non-array (${label}) to throw malformed error`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  }

  // Sparse, unreadable, or non-plain update rows fail with malformed/sparse/unreadable errors.
  const badRowArrays: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    ['sparse array', () => new Array<unknown>(1), /sparse update response/],
    ['throwing length array', () => throwingLengthArray(), /unreadable update response/],
    ['negative zero length', () => fakeLengthArray(-0), /unreadable update response/],
    ['throwing index array', () => throwingIndexArray(), /unreadable update row/],
    ['non-plain Date row', () => [new Date()], /malformed update row/],
    ['null row', () => [null], /malformed update row/],
    ['class instance row', () => [new CustomRowClass('seed-master-1')], /malformed update row/],
  ];
  for (const [label, buildData, expectedRe] of badRowArrays) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      if (op.kind === 'select') return { data: makeSeedDraftRow(seed), error: null, status: 200 };
      if (op.kind === 'update') return { data: buildData(), error: null, status: 200 };
      return { data: null, error: null, status: 204 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed],
          only: [seed.model_key],
          apply: true,
          expect: 1,
        }),
      expectedRe,
      `expected seed update ${label} to fail`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  }

  // Mismatched or missing updatedRows[0].id fails before incrementing published or calling RPC.
  const mismatchedRows: ReadonlyArray<readonly [string, () => unknown]> = [
    ['different id', () => [{ id: 'wrong-master-id', item_id: 'item-seed-1' }]],
    ['missing id', () => [{ item_id: 'item-seed-1' }]],
    ['numeric id', () => [{ id: 123, item_id: 'item-seed-1' }]],
    ['throwing id getter', () => [throwingGetter('id', { item_id: 'item-seed-1' })]],
  ];
  for (const [label, buildData] of mismatchedRows) {
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      if (op.kind === 'select') return { data: makeSeedDraftRow(seed), error: null, status: 200 };
      if (op.kind === 'update') return { data: buildData(), error: null, status: 200 };
      return { data: null, error: null, status: 204 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed],
          only: [seed.model_key],
          apply: true,
          expect: 1,
        }),
      /mismatched row id/,
      `expected seed update ${label} to throw mismatched row id`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  }

  // Inherited Object.prototype.id must never satisfy updatedRows[0].id === targetId.
  const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'id');
  try {
    Object.defineProperty(Object.prototype, 'id', {
      value: 'seed-master-1',
      configurable: true,
      writable: true,
    });
    const { client, ops } = makeFlexClient(op => {
      if (op.target === 'categories')
        return { data: { id: 'cat-smartphones' }, error: null, status: 200 };
      if (op.kind === 'select') return { data: makeSeedDraftRow(seed), error: null, status: 200 };
      if (op.kind === 'update')
        return { data: [{ item_id: 'item-seed-1' }], error: null, status: 200 };
      return { data: null, error: null, status: 204 };
    });
    await assert.rejects(
      () =>
        publishSeedMastersWith(client, {
          seeds: [seed],
          only: [seed.model_key],
          apply: true,
          expect: 1,
        }),
      /mismatched row id/
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  } finally {
    if (prevDesc) Object.defineProperty(Object.prototype, 'id', prevDesc);
    else Reflect.deleteProperty(Object.prototype, 'id');
  }
});

// ============================================================================
// 3. runCrawledPublish: categories keyset pagination, envelopes, list checks, CAS
// ============================================================================

test('runCrawledPublish paginates categories beyond 1000 rows via keyset cursor and resolves page-2 category', async () => {
  const allCategories = Array.from({ length: 1200 }, (_, i) => {
    const id = `cat-${String(i + 1).padStart(4, '0')}`;
    return { id, slug: i === 1199 ? 'tvs' : `other-cat-${i + 1}` };
  });
  const tvMaster = makeCrawledMaster({ category_id: 'cat-1200' }, 'tvs');
  const tvListing = makeTvListing('master-tv-1');

  const { client, ops } = makeFlexClient(op => {
    if (op.target === 'categories') {
      const gt = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gt ? String(gt[2]) : '';
      const remaining = allCategories.filter(c => c.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null, status: 200 };
    }
    if (op.target === 'master_products' && op.kind === 'select') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return { data: hasGt ? [] : [tvMaster], error: null, status: 200 };
    }
    if (op.target === 'products') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return { data: hasGt ? [] : [tvListing], error: null, status: 200 };
    }
    if (op.target === 'master_products' && op.kind === 'update') {
      return { data: [{ id: 'master-tv-1', item_id: 'item-tv-1' }], error: null, status: 200 };
    }
    if (op.kind === 'rpc') {
      return { data: null, error: null, status: 204 };
    }
    return { data: [], error: null, status: 200 };
  });

  const res = await runCrawledPublish(client, {
    categories: ['tvs'],
    apply: true,
    expect: 1,
  });
  assert.equal(res.published, 1);
  assert.equal(res.eligible.length, 1);
  assert.equal(res.eligible[0]!.id, 'master-tv-1');

  const catOps = ops.filter(o => o.target === 'categories');
  assert.equal(catOps.length, 2, 'should read exactly 2 pages for 1200 categories');
  assert.equal(catOps[0]!.orderCol, 'id');
  assert.equal(catOps[0]!.limitN, 1000);
  assert.equal(
    catOps[0]!.filters.some(([k]) => k === 'gt'),
    false
  );
  assert.equal(catOps[1]!.orderCol, 'id');
  assert.equal(catOps[1]!.limitN, 1000);
  assert.deepEqual(
    catOps[1]!.filters.find(([k]) => k === 'gt'),
    ['gt', 'id', 'cat-1000']
  );
});

test('runCrawledPublish paginates master_products past a 500-row server cap without stopping on short pages', async () => {
  const allMasters = Array.from({ length: 1200 }, (_, i) => {
    const id = `master-${String(i + 1).padStart(4, '0')}`;
    return makeCrawledMaster(
      {
        id,
        model_key: `lg:tv-${String(i + 1).padStart(4, '0')}:unknown`,
        slug: `lg-tv-${String(i + 1).padStart(4, '0')}`,
        status: i === 1150 ? 'draft' : 'published',
      },
      'tvs'
    );
  });
  const targetListing = makeTvListing('master-1151');

  const { client, ops } = makeFlexClient(op => {
    if (op.target === 'categories') {
      return { data: [{ id: 'cat-tvs', slug: 'tvs' }], error: null, status: 200 };
    }
    if (op.target === 'master_products' && op.kind === 'select') {
      const gt = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gt ? String(gt[2]) : '';
      const remaining = allMasters.filter(m => String(m.id) > cursor);
      // Simulate PostgREST max-rows lowered to 500 (< requested limit 1000).
      return { data: remaining.slice(0, 500), error: null, status: 200 };
    }
    if (op.target === 'products') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return { data: hasGt ? [] : [targetListing], error: null, status: 200 };
    }
    if (op.target === 'master_products' && op.kind === 'update') {
      return { data: [{ id: 'master-1151', item_id: 'item-tv-1151' }], error: null, status: 200 };
    }
    if (op.kind === 'rpc') {
      return { data: null, error: null, status: 204 };
    }
    return { data: [], error: null, status: 200 };
  });

  const res = await runCrawledPublish(client, {
    categories: ['tvs'],
    apply: true,
    expect: 1,
  });
  assert.equal(res.scanned, 1200);
  assert.equal(res.alreadyPublished.length, 1199);
  assert.equal(res.published, 1);
  assert.deepEqual(
    res.eligible.map(e => e.id),
    ['master-1151']
  );

  const mpSelectOps = ops.filter(o => o.target === 'master_products' && o.kind === 'select');
  assert.equal(mpSelectOps.length, 4, 'expected 3 non-empty pages (500+500+200) + 1 empty page');
});

test('runCrawledPublish fails closed on stuck cursor, bad tail key, or page-2 failure during categories pagination', async () => {
  const fullPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `cat-${String(i + 1).padStart(4, '0')}`,
    slug: `cat-${i + 1}`,
  }));

  // Stuck cursor (server ignores .gt).
  {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') return { data: fullPage, error: null, status: 200 };
      return { data: [], error: null, status: 200 };
    });
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'] }),
      /keyset cursor "id" did not advance/
    );
  }

  // Full page whose tail row is missing its key.
  {
    const badTailPage = [...fullPage.slice(0, 999), { slug: 'tvs' }];
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') return { data: badTailPage, error: null, status: 200 };
      return { data: [], error: null, status: 200 };
    });
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'] }),
      /missing key "id" on page tail row/
    );
  }

  // Page 2 returns HTTP 503.
  {
    let catCalls = 0;
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') {
        catCalls += 1;
        if (catCalls === 1) return { data: fullPage, error: null, status: 200 };
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'] }),
      /Failed to fetch categories: PostgREST returned HTTP status 503/
    );
  }
});

test('runCrawledPublish rejects bad envelopes, HTTP 204/bad statuses, and non-array data across categories, master_products, products, and place_details', async () => {
  const tvMaster = makeCrawledMaster({}, 'tvs');
  const tvListing = makeTvListing('master-tv-1');
  const placeMaster = makeCrawledPlaceMaster();
  const placeDetail = makePlaceDetail('master-cafe-1');

  const tables: ReadonlyArray<{
    readonly target: 'categories' | 'master_products' | 'products' | 'place_details';
    readonly category: string;
    readonly errorRe: RegExp;
  }> = [
    { target: 'categories', category: 'tvs', errorRe: /Failed to fetch categories/ },
    { target: 'master_products', category: 'tvs', errorRe: /Failed to fetch master_products/ },
    { target: 'products', category: 'tvs', errorRe: /Failed to fetch products/ },
    { target: 'place_details', category: 'cafes', errorRe: /Failed to fetch place_details/ },
  ];

  const defaultDataFor = (op: RecordedOp, category: string) => {
    if (op.target === 'categories') {
      return {
        data: [
          { id: 'cat-tvs', slug: 'tvs' },
          { id: 'cat-cafes', slug: 'cafes' },
        ],
        error: null,
        status: 200,
      };
    }
    if (op.target === 'master_products' && op.kind === 'select') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return {
        data: hasGt ? [] : [category === 'cafes' ? placeMaster : tvMaster],
        error: null,
        status: 200,
      };
    }
    if (op.target === 'products') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return { data: hasGt ? [] : [tvListing], error: null, status: 200 };
    }
    if (op.target === 'place_details') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return { data: hasGt ? [] : [placeDetail], error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  };

  for (const { target, category, errorRe } of tables) {
    // HTTP 204 + sample failure statuses.
    for (const status of [0, 100, 204, 205, 302, 404, 429, 500, 503, '200', Number.NaN]) {
      const { client } = makeFlexClient(op => {
        if (op.target === target && op.kind === 'select') {
          return { data: [], error: null, status };
        }
        return defaultDataFor(op, category);
      });
      await assert.rejects(
        () => runCrawledPublish(client, { categories: [category] }),
        errorRe,
        `expected ${target} status ${String(status)} to fail`
      );
    }

    // Non-array data payloads (null, primitive, plain object, Date).
    for (const [label, badData] of [
      ['null', null],
      ['string', 'bad'],
      ['number', 42],
      ['plain object', { id: 'x' }],
      ['Date', new Date()],
    ] as const) {
      const { client } = makeFlexClient(op => {
        if (op.target === target && op.kind === 'select') {
          return { data: badData, error: null, status: 200 };
        }
        return defaultDataFor(op, category);
      });
      await assert.rejects(
        () => runCrawledPublish(client, { categories: [category] }),
        /non-array data/,
        `expected ${target} non-array data (${label}) to fail`
      );
    }

    // Unreadable arrays (throwing length / throwing index).
    for (const [label, buildArr] of [
      ['throwing length', () => throwingLengthArray()],
      ['throwing index', () => throwingIndexArray()],
    ] as const) {
      const { client } = makeFlexClient(op => {
        if (op.target === target && op.kind === 'select') {
          return { data: buildArr(), error: null, status: 200 };
        }
        return defaultDataFor(op, category);
      });
      await assert.rejects(
        () => runCrawledPublish(client, { categories: [category] }),
        /unreadable/,
        `expected ${target} ${label} to fail`
      );
    }
  }

  // Full matrix of BAD_ENVELOPES on categories read.
  for (const [label, buildEnvelope] of BAD_ENVELOPES) {
    const { client } = makeFlexClient(op => {
      if (op.target === 'categories') return buildEnvelope();
      return { data: [], error: null, status: 200 };
    });
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'] }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to fetch categories/);
        assert.doesNotMatch(err.message, /SECRET_/);
        return true;
      },
      `expected categories envelope ${label} to fail`
    );
  }
});

test('runCrawledPublish preserves filtering non-plain elements inside valid list arrays', async () => {
  const tvMaster = makeCrawledMaster({}, 'tvs');
  const tvListing = makeTvListing('master-tv-1');
  const { client } = makeFlexClient(op => {
    if (op.target === 'categories') {
      return {
        data: [{ id: 'cat-tvs', slug: 'tvs' }, new Date(), 'stray', null],
        error: null,
        status: 200,
      };
    }
    if (op.target === 'master_products' && op.kind === 'select') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return {
        data: hasGt ? [] : [new Date(), 42, tvMaster],
        error: null,
        status: 200,
      };
    }
    if (op.target === 'products') {
      const hasGt = op.filters.some(([kind]) => kind === 'gt');
      return {
        data: hasGt ? [] : [new Date(), tvListing],
        error: null,
        status: 200,
      };
    }
    return { data: [], error: null, status: 200 };
  });

  const res = await runCrawledPublish(client, { categories: ['tvs'] });
  assert.equal(res.eligible.length, 1);
  assert.equal(res.eligible[0]!.id, 'master-tv-1');
});

test('runCrawledPublish CAS write rejects HTTP 204, bad statuses, non-array data, malformed rows, and mismatched row IDs before RPC', async () => {
  const tvMaster = makeCrawledMaster({}, 'tvs');
  const tvListing = makeTvListing('master-tv-1');

  const makeUpdateClient = (updateEnvelope: () => unknown) =>
    makeFlexClient(op => {
      if (op.target === 'categories') {
        return { data: [{ id: 'cat-tvs', slug: 'tvs' }], error: null, status: 200 };
      }
      if (op.target === 'master_products' && op.kind === 'select') {
        const hasGt = op.filters.some(([kind]) => kind === 'gt');
        return { data: hasGt ? [] : [tvMaster], error: null, status: 200 };
      }
      if (op.target === 'products') {
        const hasGt = op.filters.some(([kind]) => kind === 'gt');
        return { data: hasGt ? [] : [tvListing], error: null, status: 200 };
      }
      if (op.target === 'master_products' && op.kind === 'update') {
        return updateEnvelope();
      }
      return { data: null, error: null, status: 204 };
    });

  // HTTP 204 and failure statuses on crawled UPDATE.
  for (const status of [0, 100, 204, 205, 302, 429, 500, 503]) {
    const { client, ops } = makeUpdateClient(() => ({
      data: [{ id: 'master-tv-1', item_id: 'item-tv-1' }],
      error: null,
      status,
    }));
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'], apply: true, expect: 1 }),
      /Failed to publish lg:oled55c4:unknown/,
      `expected crawled update status ${status} to fail`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  }

  // Non-array data throws malformed non-array error (not CAS mismatch).
  for (const [label, badData] of [
    ['null', null],
    ['object', { id: 'master-tv-1', item_id: 'item-tv-1' }],
    ['string', 'ok'],
    ['Date', new Date()],
  ] as const) {
    const { client, ops } = makeUpdateClient(() => ({
      data: badData,
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'], apply: true, expect: 1 }),
      /malformed non-array update response/,
      `expected crawled update non-array (${label}) to fail`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false
    );
  }

  // Malformed row / sparse array / mismatched ID fail before RPC.
  const cases: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    ['sparse array', () => new Array<unknown>(1), /sparse update response/],
    ['Date element', () => [new Date()], /malformed update row/],
    ['wrong row id', () => [{ id: 'master-other', item_id: 'item-tv-1' }], /mismatched row id/],
    ['missing row id', () => [{ item_id: 'item-tv-1' }], /mismatched row id/],
    [
      'throwing row id getter',
      () => [throwingGetter('id', { item_id: 'item-tv-1' })],
      /mismatched row id/,
    ],
    ['genuine CAS 0 rows', () => [], /touched 0 rows, not 1/],
    [
      'genuine CAS 2 rows',
      () => [
        { id: 'master-tv-1', item_id: 'item-tv-1' },
        { id: 'master-tv-2', item_id: 'item-tv-2' },
      ],
      /touched 2 rows, not 1/,
    ],
  ];

  for (const [label, buildData, expectedRe] of cases) {
    const { client, ops } = makeUpdateClient(() => ({
      data: buildData(),
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => runCrawledPublish(client, { categories: ['tvs'], apply: true, expect: 1 }),
      expectedRe,
      `expected crawled update ${label} to fail`
    );
    assert.equal(
      ops.some(o => o.kind === 'rpc'),
      false,
      `expected no RPC call on crawled update ${label}`
    );
  }
});

test('real @supabase/supabase-js client: crawled apply succeeds with 204 void RPC and fails on 204 SELECT/UPDATE', async () => {
  const tvMaster = makeCrawledMaster({}, 'tvs');
  const tvListing = makeTvListing('master-tv-1');

  const makeRealClient = (opts: {
    readonly categoriesStatus?: number;
    readonly updateStatus?: number;
    readonly rpcStatus?: number;
  }) =>
    createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async (input, init) => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsed = new URL(reqUrl);
          const method = (init?.method ?? 'GET').toUpperCase();

          if (parsed.pathname.endsWith('/rpc/refresh_item_stats')) {
            const st = opts.rpcStatus ?? 204;
            return new Response(st === 204 ? null : JSON.stringify(null), {
              status: st,
              headers: st === 204 ? undefined : { 'content-type': 'application/json' },
            });
          }
          if (parsed.pathname.endsWith('/categories')) {
            const st = opts.categoriesStatus ?? 200;
            if (st === 204) return new Response(null, { status: 204 });
            return new Response(JSON.stringify([{ id: 'cat-tvs', slug: 'tvs' }]), {
              status: st,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (parsed.pathname.endsWith('/master_products')) {
            if (method === 'PATCH') {
              const st = opts.updateStatus ?? 200;
              if (st === 204) return new Response(null, { status: 204 });
              return new Response(
                JSON.stringify([{ id: 'master-tv-1', item_id: 'item-tv-real' }]),
                { status: st, headers: { 'content-type': 'application/json' } }
              );
            }
            const idParams = parsed.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify([tvMaster]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (parsed.pathname.endsWith('/products')) {
            const idParams = parsed.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify([tvListing]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    }).schema('rate') as unknown as RateSupabaseClient;

  // Happy path: 200 SELECT/PATCH + 204 void RPC.
  const okRes = await runCrawledPublish(makeRealClient({ rpcStatus: 204 }), {
    categories: ['tvs'],
    apply: true,
    expect: 1,
  });
  assert.equal(okRes.published, 1);

  // 204 on categories SELECT fails closed.
  await assert.rejects(
    () =>
      runCrawledPublish(makeRealClient({ categoriesStatus: 204 }), {
        categories: ['tvs'],
      }),
    /PostgREST returned HTTP status 204/
  );

  // 204 on master_products PATCH fails closed.
  await assert.rejects(
    () =>
      runCrawledPublish(makeRealClient({ updateStatus: 204 }), {
        categories: ['tvs'],
        apply: true,
        expect: 1,
      }),
    /PostgREST returned HTTP status 204/
  );
});
