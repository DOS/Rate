/**
 * DOS/Rate#5175 (Wave 133): `shopee-to-supabase.ts` and `place-identity-db.ts` must fail closed
 * on PostgREST HTTP failure statuses (`0`, `-0`, `204`/`205` on reads/selects, `<200`, `>=300`,
 * non-integers) and malformed/wrong-shape response envelopes, while preserving genuine empty
 * lookups, legitimate `204` writes, genuine `23505` conflict handling, and explicitly best-effort
 * warning paths.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ShopeeIngestionPipeline, upsertPlaceDetails } from '../shopee-to-supabase.js';
import {
  readPublishedPlaceIdentityRows,
  warnPlaceIdentityDuplicates,
} from '../place-identity-db.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

type Responder = (ctx: { op: string; attempt: number; range?: [number, number] }) => unknown;

function throwingGetter(key: string, rest: Record<string, unknown> = {}): unknown {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function unreadableProxy(): unknown {
  const refuse = () => {
    throw new TypeError('trap');
  };
  return new Proxy(
    {},
    { get: () => undefined, getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse }
  );
}

function throwingLengthArray(): unknown {
  return new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LENGTH_GETTER');
      return undefined;
    },
  });
}

async function loggedEvents(
  fn: () => Promise<unknown>
): Promise<Array<{ event: string; message?: string }>> {
  const lines: Array<{ event: string; message?: string }> = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const capture = (line: unknown) => {
    try {
      const parsed = JSON.parse(String(line)) as { event?: string; message?: string };
      if (typeof parsed.event === 'string') {
        lines.push({ event: parsed.event, message: parsed.message });
      }
    } catch {
      // Ignore non-JSON lines.
    }
  };
  Object.assign(console, { log: capture, warn: capture, error: capture });
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return lines;
}

const statusEnv =
  (status: unknown, data: unknown = null) =>
  () => ({
    data,
    error: null,
    status,
  });
const errorEnv =
  (error: unknown, status: unknown = 200) =>
  () => ({
    data: null,
    error,
    status,
  });

/** Envelopes no call (not even a bare write) may accept. */
const BAD_WRITE_ENVELOPES: ReadonlyArray<readonly [string, Responder]> = [
  ['null envelope', () => null],
  ['undefined envelope', () => undefined],
  ['string envelope', () => '503 Service Unavailable'],
  ['array envelope', () => []],
  ['Map envelope', () => new Map()],
  ['Date envelope', () => new Date(0)],
  ['unreadable Proxy envelope', unreadableProxy],
  ['empty envelope', () => ({})],
  ['status-only envelope', () => ({ status: 200 })],
  ...[
    0,
    -0,
    100,
    199,
    205,
    300,
    302,
    401,
    404,
    429,
    500,
    503,
    200.5,
    Number.NaN,
    999,
    '200',
    null,
  ].map(
    val =>
      [`status ${Object.is(val, -0) ? '-0' : JSON.stringify(val)}`, statusEnv(val, null)] as const
  ),
  ['204 with unexpected non-null data', () => ({ data: [], error: null, status: 204 })],
  ['empty string error', errorEnv('')],
  ['false error', errorEnv(false)],
  ['zero error', errorEnv(0)],
  ['string error', errorEnv('502 Bad Gateway')],
  ['array error', errorEnv([])],
  ['plain error without message', errorEnv({})],
  ['Error instance error', errorEnv(new Error('upstream down'))],
  ['throwing error getter', () => throwingGetter('error', { data: null, status: 200 })],
  ['throwing status getter', () => throwingGetter('status', { data: null, error: null })],
  ['throwing data getter', () => throwingGetter('data', { error: null, status: 200 })],
];

/** Envelopes no read/select may accept. */
const BAD_READ_ENVELOPES: ReadonlyArray<readonly [string, Responder]> = [
  ...BAD_WRITE_ENVELOPES,
  ['status 204 with null data', statusEnv(204, null)],
  ['status 204 with empty array', statusEnv(204, [])],
  ['status 205 with empty array', statusEnv(205, [])],
  ['missing data key', () => ({ error: null, status: 200 })],
];

const BAD_ARRAY_READS: ReadonlyArray<readonly [string, Responder]> = [
  ...BAD_READ_ENVELOPES,
  ['null data', statusEnv(200, null)],
  ['undefined data', statusEnv(200, undefined)],
  ['object data', statusEnv(200, {})],
  ['string data', statusEnv(200, '[]')],
  ['number data', statusEnv(200, 0)],
  ['boolean data', statusEnv(200, false)],
  ['throwing length array', () => ({ data: throwingLengthArray(), error: null, status: 200 })],
  ...[0, 204, 205, 302, 429, 503].map(
    s => [`status ${s} with array data`, statusEnv(s, [])] as const
  ),
];

const BAD_MAYBE_SINGLE_READS: ReadonlyArray<readonly [string, Responder]> = [
  ...BAD_READ_ENVELOPES,
  ['array data', statusEnv(200, [])],
  ['string data', statusEnv(200, 'row')],
  ['number data', statusEnv(200, 1)],
  ['boolean data', statusEnv(200, true)],
  ['Date data', statusEnv(200, new Date(0))],
  ['Map data', statusEnv(200, new Map())],
  [
    'row with throwing getter',
    () => ({ data: throwingGetter('id', {}), error: null, status: 200 }),
  ],
  ...[0, 204, 205, 302, 429, 503].map(
    s => [`status ${s} with null data`, statusEnv(s, null)] as const
  ),
];

const BAD_ROW_IDS: ReadonlyArray<readonly [string, Responder]> = [
  ['missing id', statusEnv(200, {})],
  ['empty id', statusEnv(200, { id: '' })],
  ['whitespace id', statusEnv(200, { id: '   ' })],
  ['numeric id', statusEnv(200, { id: 123 })],
  ['sentinel __proto__ id', statusEnv(200, { id: '__proto__' })],
  ['control char id', statusEnv(200, { id: 'id-\u0000' })],
  ['throwing id getter', () => ({ data: throwingGetter('id'), error: null, status: 200 })],
];

const SPOOFED_23505_ENVELOPES: ReadonlyArray<readonly [string, Responder]> = [
  [
    'status 503 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: 503 }),
  ],
  [
    'status 500 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: 500 }),
  ],
  [
    'status 0 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: 0 }),
  ],
  [
    'status 429 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: 429 }),
  ],
  [
    'status 200 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: 200 }),
  ],
  [
    'status -0 with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: -0 }),
  ],
  [
    'string status with spoofed 23505',
    () => ({ data: null, error: { code: '23505', message: 'duplicate key' }, status: '409' }),
  ],
  [
    'throwing status getter with spoofed 23505',
    () =>
      throwingGetter('status', { data: null, error: { code: '23505', message: 'duplicate key' } }),
  ],
  [
    'string duplicate key error on 409',
    () => ({ data: null, error: 'duplicate key', status: 409 }),
  ],
  [
    'Map error with spoofed 23505 on 409',
    () => ({
      data: null,
      error: Object.assign(new Map(), { code: '23505', message: 'duplicate key' }),
      status: 409,
    }),
  ],
  [
    'throwing message getter with 23505 on 409',
    () => ({ data: null, error: throwingGetter('message', { code: '23505' }), status: 409 }),
  ],
];

function makeProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'item-5175',
    shopId: 'shop-5175',
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    description: 'Chip A18 Pro, Màn hình 6.9 inch, Pin 4685 mAh',
    priceMin: 28990000,
    priceMax: 28990000,
    priceBeforeDiscount: 31990000,
    currency: 'VND',
    stock: 15,
    historicalSold: 120,
    ratingStar: 4.9,
    ratingCount: 40,
    images: ['https://rate.vn/img/ip16pm.png'],
    models: [{ modelId: 'm-1', name: 'Titan - 256GB', price: 28990000, stock: 15 }],
    attributes: [],
    shop: {
      shopId: 'shop-5175',
      name: 'Apple Flagship Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 250000,
      location: 'TP. Hồ Chí Minh',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-5175/item-5175',
    ...overrides,
  };
}

/**
 * Deterministic pipeline mock keyed by `<table|rpc>.<kind>:<cols>` so tests can override any
 * single query/RPC and verify exact call ordering and side-effect prevention.
 */
function makePipelineClient(overrides: Record<string, Responder> = {}) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const upsertedProducts: Array<Record<string, unknown>> = [];

  const defaults: Record<string, Responder> = {
    'categories.select:id, slug': () => ({
      data: [
        { id: 'cat-smartphones', slug: 'smartphones' },
        { id: 'cat-mother-baby', slug: 'mother-baby' },
      ],
      error: null,
      status: 200,
    }),
    'categories.select:slug': () => ({ data: { slug: 'smartphones' }, error: null, status: 200 }),
    'merchants.upsert:id': () => ({ data: { id: 'merchant-1' }, error: null, status: 201 }),
    'products.select:metadata': () => ({ data: null, error: null, status: 200 }),
    'products.select:cluster_id, variant_source, item_id': () => ({
      data: null,
      error: null,
      status: 200,
    }),
    'products.select:cluster_id, variant_source, item_id, attributes': () => ({
      data: null,
      error: null,
      status: 200,
    }),
    'products.select:id, price_current, merchants(is_official)': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'products.upsert:id': () => ({ data: { id: 'product-1' }, error: null, status: 201 }),
    'master_products.select:id, specifications, storage_gb, status, item_id, variant_key, brand, model_key':
      () => ({
        data: {
          id: 'master-hint-1',
          specifications: { display: { size_inch: 6.9 } },
          storage_gb: 256,
          status: 'published',
          item_id: 'item-1',
          variant_key: '256gb',
          brand: 'Apple',
          model_key: 'apple:iphone-16-pro-max:256gb',
        },
        error: null,
        status: 200,
      }),
    'master_products.select:category_id, brand': () => ({
      data: { category_id: 'cat-smartphones', brand: 'Apple' },
      error: null,
      status: 200,
    }),
    'master_products.select:id, item_id': () => ({
      data: { id: 'master-1', item_id: 'item-1' },
      error: null,
      status: 200,
    }),
    'master_products.select:min_price': () => ({
      data: { min_price: 28990000 },
      error: null,
      status: 200,
    }),
    'master_products.select:id, name, model_key, brand': () => ({
      data: {
        id: 'master-1',
        name: 'Apple iPhone 16 Pro Max 256GB',
        model_key: 'apple:iphone-16-pro-max:256gb',
        brand: 'Apple',
      },
      error: null,
      status: 200,
    }),
    'master_products.select:id, variant_key, variant_name, sort_order, status': () => ({
      data: [
        {
          id: 'master-1',
          variant_key: '256gb',
          variant_name: '256GB',
          sort_order: 0,
          status: 'published',
        },
      ],
      error: null,
      status: 200,
    }),
    'items.select:id, item_key, category_id, brand': () => ({
      data: {
        id: 'item-1',
        item_key: 'apple:iphone-16-pro-max',
        category_id: 'cat-smartphones',
        brand: 'Apple',
      },
      error: null,
      status: 200,
    }),
    'items.select:brand, item_key': () => ({
      data: { brand: 'Apple', item_key: 'apple:iphone-16-pro-max' },
      error: null,
      status: 200,
    }),
    'price_history.select:observation_id, price, price_original, recorded_at': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'price_history.select:observation_id': () => ({ data: [], error: null, status: 200 }),
    'price_history.insert:': () => ({ data: null, error: null, status: 204 }),
    'reviews.select:platform_review_id, seller_reply, seller_reply_at': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'reviews.select:id, platform_review_id': () => ({ data: [], error: null, status: 200 }),
    'reviews.select:id, platform_review_id, author_name, rating_star, comment, variation, images, is_verified_buyer, reviewer_type, upvotes, downvotes, report_count, platform_created_at':
      () => ({ data: [], error: null, status: 200 }),
    'reviews.insert:': () => ({ data: null, error: null, status: 204 }),
    'reviews.update:': () => ({ data: null, error: null, status: 204 }),
    'review_author_keys.select:review_id, author_key': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'review_author_keys.upsert:': () => ({ data: null, error: null, status: 204 }),
    'review_flags.select:review_id, detector, verdict, flag_category, include_in_rating, fake_probability':
      () => ({ data: [], error: null, count: 0, status: 200 }),
    'review_flags.upsert:': () => ({ data: null, error: null, status: 204 }),
    'review_analysis.upsert:': () => ({ data: null, error: null, status: 204 }),
    'place_details.upsert:': () => ({ data: null, error: null, status: 204 }),
    'place_details.select:master_id, province_code, address, geohash7, geo_lat, geo_lng, source_ids':
      () => ({ data: [], error: null, status: 200 }),
    'master_products.select:id, model_key, slug, name, category_id, created_at': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'master_products.select:id, model_key, slug, name, category_id, created_at, status': () => ({
      data: [],
      error: null,
      status: 200,
    }),
    'rpc.refresh_master_market_stats': () => ({ data: null, error: null, status: 204 }),
    'rpc.refresh_item_stats': () => ({ data: null, error: null, status: 204 }),
    'rpc.record_price_observation': () => ({ data: 'inserted', error: null, status: 200 }),
    'rpc.refresh_master_product_rating': () => ({ data: null, error: null, status: 204 }),
    'rpc.match_item': () => ({ data: [], error: null, status: 200 }),
    'rpc.match_master_product': () => ({ data: [], error: null, status: 200 }),
  };

  const run = async (op: string, range?: [number, number]): Promise<unknown> => {
    const attempt = (counts.get(op) ?? 0) + 1;
    counts.set(op, attempt);
    calls.push(op);
    const fn = overrides[op] ?? defaults[op];
    assert.ok(fn, `unexpected Supabase operation: ${op}`);
    return fn({ op, attempt, range });
  };

  const client = {
    from(table: string) {
      const start = (kind: string, initialCols = '') => {
        let cols = initialCols;
        let range: [number, number] | undefined;
        const builder = {
          select(selected: string) {
            cols = selected;
            return builder;
          },
          eq: () => builder,
          in: () => builder,
          gt: () => builder,
          lte: () => builder,
          not: () => builder,
          order: () => builder,
          limit: () => builder,
          range(from: number, to: number) {
            range = [from, to];
            return builder;
          },
          single: () => builder,
          maybeSingle: () => builder,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            run(`${table}.${kind}:${cols}`, range).then(resolve, reject),
        };
        return builder;
      };
      return {
        select: (cols: string) => start('select', cols),
        upsert: (payload: Record<string, unknown>) => {
          if (table === 'products') upsertedProducts.push(payload);
          return start('upsert');
        },
        insert: () => start('insert'),
        update: () => start('update'),
      };
    },
    rpc: (name: string) => run(`rpc.${name}`),
  } as unknown as RateSupabaseClient;

  return { client, calls, upsertedProducts };
}

test('init fails closed on silent PostgREST outage statuses, malformed envelopes, and non-array data', async () => {
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client } = makePipelineClient({ 'categories.select:id, slug': respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(() => pipeline.init(), /Failed to initialize categories: \S/, label);
  }
});

test('withStoredFormulaPack fails closed instead of flipping a packless formula title', async () => {
  const formulaProduct = makeProduct({
    title: 'Sữa bột Abbott Similac Total Protection số 1',
    category_slug: 'mother-baby',
    priceMin: 520000,
    priceMax: 520000,
    priceBeforeDiscount: undefined,
    models: [],
  });
  for (const [label, respond] of BAD_MAYBE_SINGLE_READS) {
    const { client, calls } = makePipelineClient({ 'products.select:metadata': respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(formulaProduct, undefined, { skipReviewAnalysis: true }),
      /Failed to read the stored formula pack: \S/,
      label
    );
    assert.ok(!calls.includes('merchants.upsert:id'), `${label}: must abort before DB writes`);
  }
});

test('merchants and products .single() upserts reject bad envelopes, 204, and invalid/missing ids', async () => {
  const badSingleWrites = [
    ...BAD_MAYBE_SINGLE_READS,
    ['null data', statusEnv(200, null)] as const,
    ...BAD_ROW_IDS,
  ];

  for (const [label, respond] of badSingleWrites) {
    const { client, calls } = makePipelineClient({ 'merchants.upsert:id': respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to upsert merchant/,
      `merchants: ${label}`
    );
    assert.ok(
      !calls.includes('products.upsert:id'),
      `merchants ${label}: must stop before product upsert`
    );
  }

  for (const [label, respond] of badSingleWrites) {
    const { client, calls } = makePipelineClient({ 'products.upsert:id': respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to upsert product listing/,
      `products: ${label}`
    );
    assert.ok(
      !calls.includes('rpc.record_price_observation'),
      `products ${label}: must stop before price write`
    );
  }
});

test('masterIdHint fails closed on bad envelopes and id-less rows while genuine data:null falls back', async () => {
  const hintOp =
    'master_products.select:id, specifications, storage_gb, status, item_id, variant_key, brand, model_key';

  for (const [label, respond] of [...BAD_MAYBE_SINGLE_READS, ...BAD_ROW_IDS]) {
    const { client, calls } = makePipelineClient({ [hintOp]: respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () =>
        pipeline.ingestProduct(makeProduct(), undefined, {
          masterIdHint: 'master-hint-1',
          skipReviewAnalysis: true,
        }),
      /Failed to verify masterIdHint \(master-hint-1\): \S/,
      label
    );
    assert.ok(!calls.includes('products.upsert:id'), `${label}: must not fall through to upsert`);
  }

  // Genuine empty lookup (`data: null` with 200 or omitted status) still logs warning & matches normally.
  for (const env of [
    { data: null, error: null, status: 200 },
    { data: null, error: null },
  ]) {
    const { client } = makePipelineClient({ [hintOp]: () => env });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(async () => {
      const res = await pipeline.ingestProduct(makeProduct(), undefined, {
        masterIdHint: 'master-hint-1',
        skipReviewAnalysis: true,
      });
      assert.equal(res.masterId, 'master-1');
    });
    assert.ok(events.some(e => e.event === 'ingest.master_hint_missing'));
  }
});

test('stored listing lookup fails closed so manual pins and pricesOnly attributes are never dropped/wiped', async () => {
  // 1. Standard crawl: bad stored lookup must fail BEFORE EntityMatcher or products upsert.
  for (const [label, respond] of BAD_MAYBE_SINGLE_READS) {
    const { client, calls } = makePipelineClient({
      'products.select:cluster_id, variant_source, item_id': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () =>
        pipeline.ingestProduct(
          makeProduct({ attributes: [{ name: 'RAM', value: '8GB' }] }),
          undefined,
          {
            skipReviewAnalysis: true,
          }
        ),
      /Failed to read the stored listing variant: \S/,
      `manual-pin guard: ${label}`
    );
    assert.ok(
      !calls.includes('items.select:id, item_key, category_id, brand'),
      `${label}: must fail before EntityMatcher`
    );
    assert.ok(!calls.includes('products.upsert:id'), `${label}: must fail before products upsert`);
  }

  // 2. pricesOnly crawl: bad stored lookup must abort so rich PDP attributes are never wiped.
  for (const [label, respond] of [
    ['503 with null data', statusEnv(503, null)],
    ['204 with null data', statusEnv(204, null)],
    ['status 0 with null data', statusEnv(0, null)],
    ['array data', statusEnv(200, [])],
    [
      'throwing attributes getter',
      () => ({
        data: throwingGetter('attributes', { cluster_id: 'master-1' }),
        error: null,
        status: 200,
      }),
    ],
  ] as const) {
    const { client, upsertedProducts } = makePipelineClient({
      'products.select:cluster_id, variant_source, item_id, attributes': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { pricesOnly: true }),
      /Failed to read the stored listing variant: \S/,
      `pricesOnly guard: ${label}`
    );
    assert.equal(upsertedProducts.length, 0, `${label}: must never overwrite listing attributes`);
  }
});

test('readMasterCategoryAndBrand, keptVariant, and itemMeta fail closed so brand checks and kept Items are never bypassed', async () => {
  // 1. readMasterCategoryAndBrand (called on linked existing master -> guards brand mismatch)
  for (const [label, respond] of BAD_MAYBE_SINGLE_READS) {
    const { client, calls } = makePipelineClient({
      'master_products.select:category_id, brand': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to read the category of master master-1: \S/,
      `readMasterCategoryAndBrand: ${label}`
    );
    assert.ok(!calls.includes('products.upsert:id'), label);
  }

  // 2. keptVariant (called when stored listing has a manual pin)
  for (const [label, respond] of BAD_MAYBE_SINGLE_READS) {
    const { client, calls } = makePipelineClient({
      'products.select:cluster_id, variant_source, item_id, attributes': () => ({
        data: {
          cluster_id: 'master-pinned',
          variant_source: 'manual',
          item_id: 'item-1',
          attributes: [],
        },
        error: null,
        status: 200,
      }),
      'master_products.select:id, item_id': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to read the kept variant's Item: \S/,
      `keptVariant: ${label}`
    );
    assert.ok(!calls.includes('products.upsert:id'), label);
  }

  // 3. itemMeta (defense-in-depth brand check in nullable_variant mode when masterId is null)
  const sizelessIphone = makeProduct({
    title: 'Điện thoại Apple iPhone 16 Pro Max Chính hãng VN/A',
  });
  for (const [label, respond] of BAD_MAYBE_SINGLE_READS) {
    const { client, calls } = makePipelineClient({
      'master_products.select:id, variant_key, variant_name, sort_order, status': () => ({
        data: [
          {
            id: 'v-256',
            variant_key: '256gb',
            variant_name: '256GB',
            sort_order: 0,
            status: 'published',
          },
          {
            id: 'v-512',
            variant_key: '512gb',
            variant_name: '512GB',
            sort_order: 1,
            status: 'published',
          },
        ],
        error: null,
        status: 200,
      }),
      'items.select:brand, item_key': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({
      supabaseClient: client,
      itemModel: 'nullable_variant',
    });
    await assert.rejects(
      () => pipeline.ingestProduct(sizelessIphone, undefined, { skipReviewAnalysis: true }),
      /Failed to read the brand of Item item-1: \S/,
      `itemMeta: ${label}`
    );
    assert.ok(!calls.includes('products.upsert:id'), label);
  }
});

test('refresh_master_market_stats and refresh_item_stats accept 204 silently and warn (non-fatal) on bad envelopes', async () => {
  for (const [rpcOp, warnEvent] of [
    ['rpc.refresh_master_market_stats', 'ingest.market_stats_rpc_warn'],
    ['rpc.refresh_item_stats', 'ingest.item_stats_rpc_warn'],
  ] as const) {
    // 204 with null data and omitted status succeed with no warning.
    for (const okEnv of [
      () => ({ data: null, error: null, status: 204 }),
      () => ({ error: null, status: 204 }),
      () => ({ data: null, error: null }),
    ]) {
      const { client } = makePipelineClient({ [rpcOp]: okEnv });
      const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
      const events = await loggedEvents(() =>
        pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true })
      );
      assert.equal(
        events.some(e => e.event === warnEvent),
        false,
        `${rpcOp}: valid response must not warn`
      );
    }

    // Outage / malformed envelopes warn without failing ingestion.
    for (const [label, respond] of BAD_WRITE_ENVELOPES) {
      const { client } = makePipelineClient({ [rpcOp]: respond });
      const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
      const events = await loggedEvents(async () => {
        const res = await pipeline.ingestProduct(makeProduct(), undefined, {
          skipReviewAnalysis: true,
        });
        assert.equal(res.productId, 'product-1');
      });
      assert.equal(
        events.some(e => e.event === warnEvent),
        true,
        `${rpcOp} (${label}): expected ${warnEvent}`
      );
    }
  }
});

test('record_price_observation validates status/envelope, rejects 204/non-string, and falls back to client delta check', async () => {
  // Valid non-204 2xx with string status handles price without falling back to price_history.
  for (const env of [
    { data: 'inserted', error: null, status: 200 },
    { data: 'unchanged_delta', error: null },
    { data: 'deduped_conflict', error: null, status: 201 },
  ]) {
    const { client, calls } = makePipelineClient({ 'rpc.record_price_observation': () => env });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(() =>
      pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true })
    );
    assert.ok(!calls.includes('price_history.insert:'));
    assert.equal(
      events.some(e => e.event === 'ingest.price_rpc_fallback'),
      false
    );
  }

  // Genuine PGRST202 falls back silently without warning.
  {
    const { client, calls } = makePipelineClient({
      'rpc.record_price_observation': () => ({
        data: null,
        error: { code: 'PGRST202', message: 'function record_price_observation does not exist' },
        status: 404,
      }),
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(() =>
      pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true })
    );
    assert.ok(calls.includes('price_history.insert:'));
    assert.equal(
      events.some(e => e.event === 'ingest.price_rpc_fallback'),
      false
    );
  }

  // Outage statuses (503, 0, 204, 205), malformed envelopes, non-string data, and spoofed PGRST202 on 503
  // must warn and fall back to client-side delta check.
  const badRpcCases: ReadonlyArray<readonly [string, Responder]> = [
    ['503 with string data', statusEnv(503, 'unchanged_delta')],
    ['0 with string data', statusEnv(0, 'inserted')],
    ['204 with null data', statusEnv(204, null)],
    ['205 with string data', statusEnv(205, 'inserted')],
    ['non-string data on 200', statusEnv(200, null)],
    ['empty string data on 200', statusEnv(200, '   ')],
    ['numeric data on 200', statusEnv(200, 123)],
    ['null envelope', () => null],
    ['throwing status getter', () => throwingGetter('status', { data: 'inserted', error: null })],
    [
      'spoofed PGRST202 on 503',
      () => ({
        data: null,
        error: { code: 'PGRST202', message: 'function record_price_observation does not exist' },
        status: 503,
      }),
    ],
  ];
  for (const [label, respond] of badRpcCases) {
    const { client, calls } = makePipelineClient({ 'rpc.record_price_observation': respond });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(() =>
      pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true })
    );
    assert.ok(calls.includes('price_history.insert:'), `${label}: must fall back to client path`);
    assert.equal(
      events.some(e => e.event === 'ingest.price_rpc_fallback'),
      true,
      `${label}: must log ingest.price_rpc_fallback`
    );
  }
});

test('price_history reads/inserts fail closed and reject spoofed 23505 on protocol/outage envelopes', async () => {
  const rpcFallback = {
    'rpc.record_price_observation': () => ({
      data: null,
      error: { code: 'PGRST202', message: 'does not exist' },
    }),
  };

  // Latest observation read fails closed.
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client, calls } = makePipelineClient({
      ...rpcFallback,
      'price_history.select:observation_id, price, price_original, recorded_at': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to read the latest price observation/,
      `latest obs: ${label}`
    );
    assert.ok(!calls.includes('price_history.insert:'), label);
  }

  // Existing observation lookup fails closed.
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client, calls } = makePipelineClient({
      ...rpcFallback,
      'price_history.select:observation_id': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to check existing price observation: \S/,
      `existing obs: ${label}`
    );
    assert.ok(!calls.includes('price_history.insert:'), label);
  }

  // Price insert fails closed on bad envelopes AND on spoofed 23505 with outage/malformed status.
  for (const [label, respond] of [...BAD_WRITE_ENVELOPES, ...SPOOFED_23505_ENVELOPES]) {
    const { client } = makePipelineClient({
      ...rpcFallback,
      'price_history.insert:': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true }),
      /Failed to record price history/,
      `price insert: ${label}`
    );
  }

  // Genuine 23505 (status 409 or omitted) is treated as dedupe.
  for (const env of [
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 },
    { data: null, error: { code: '23505', message: 'duplicate key' } },
  ]) {
    const { client } = makePipelineClient({
      ...rpcFallback,
      'price_history.insert:': () => env,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(() =>
      pipeline.ingestProduct(makeProduct(), undefined, { skipReviewAnalysis: true })
    );
    assert.ok(events.some(e => e.event === 'ingest.price_race_deduped'));
  }
});

test('findExistingReviews and reviews insert fail closed and never retry spoofed 23505 outages', async () => {
  const productWithReview = makeProduct({
    reviews: [
      {
        reviewId: 'rev-5175-1',
        author: 'Buyer A',
        ratingStar: 5,
        comment: 'Pin trâu, màn hình đẹp.',
        variation: '256GB',
        images: [],
        createdAt: '2026-12-01T10:00:00Z',
        reviewer: { verifiedPurchase: true },
        sellerReply: 'Cảm ơn quý khách!',
        sellerReplyAt: '2026-12-02T10:00:00Z',
        authorKey: 'hmac-key-1',
      },
    ],
  });

  // findExistingReviews fails closed.
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client, calls } = makePipelineClient({
      'reviews.select:platform_review_id, seller_reply, seller_reply_at': respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(productWithReview, undefined, { skipReviewAnalysis: true }),
      /Failed to fetch existing reviews: \S/,
      `findExistingReviews: ${label}`
    );
    assert.ok(!calls.includes('reviews.insert:'), label);
  }

  // reviews.insert fails closed on bad envelopes AND rejects spoofed 23505 without retrying.
  for (const [label, respond] of [...BAD_WRITE_ENVELOPES, ...SPOOFED_23505_ENVELOPES]) {
    let insertCalls = 0;
    const { client } = makePipelineClient({
      'reviews.insert:': ctx => {
        insertCalls += 1;
        return respond(ctx);
      },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    await assert.rejects(
      () => pipeline.ingestProduct(productWithReview, undefined, { skipReviewAnalysis: true }),
      /Failed to insert reviews/,
      `reviews.insert: ${label}`
    );
    assert.equal(insertCalls, 1, `${label}: spoofed/bad response must never trigger race retry`);
  }

  // Genuine 23505 (status 409) retries once and succeeds on pass 2 (204).
  {
    let insertCalls = 0;
    const { client } = makePipelineClient({
      'reviews.insert:': () =>
        ++insertCalls === 1
          ? { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 }
          : { data: null, error: null, status: 204 },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(() =>
      pipeline.ingestProduct(productWithReview, undefined, { skipReviewAnalysis: true })
    );
    assert.equal(insertCalls, 2);
    assert.ok(events.some(e => e.event === 'ingest.reviews_race_retry'));
  }
});

test('best-effort review refreshes, author keys, and step 6 analysis context warn on outages without failing ingest', async () => {
  const review = {
    reviewId: 'rev-existing-1',
    author: 'Buyer A',
    ratingStar: 5,
    comment: 'Máy dùng rất mượt, pin khỏe, giao hàng nhanh.',
    variation: '256GB',
    images: [],
    createdAt: '2026-12-01T10:00:00Z',
    reviewer: { verifiedPurchase: true },
    sellerReply: 'Cảm ơn bạn đã ủng hộ!',
    sellerReplyAt: '2026-12-02T10:00:00Z',
    authorKey: 'hmac-key-existing',
  };
  const product = makeProduct({ reviews: [review] });
  const existingRow = {
    platform_review_id: 'rev-existing-1',
    seller_reply: null,
    seller_reply_at: null,
  };
  const storedReviewRow = {
    id: '00000000-0000-4000-8000-000000000001',
    platform_review_id: 'rev-existing-1',
    author_name: 'Buyer A',
    rating_star: 5,
    comment: review.comment,
    variation: '256GB',
    images: [],
    is_verified_buyer: true,
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    platform_created_at: review.createdAt,
  };

  // 1. Outages on storeAuthorKeys, is_verified_buyer, seller_reply, loadAuthorKeys, masterRow, peerRows all warn & succeed.
  {
    const { client } = makePipelineClient({
      'reviews.select:platform_review_id, seller_reply, seller_reply_at': () => ({
        data: [existingRow],
        error: null,
        status: 200,
      }),
      'reviews.select:id, platform_review_id': statusEnv(503, []),
      'reviews.update:': statusEnv(503, null),
      'reviews.select:id, platform_review_id, author_name, rating_star, comment, variation, images, is_verified_buyer, reviewer_type, upvotes, downvotes, report_count, platform_created_at':
        () => ({ data: [storedReviewRow], error: null, status: 200 }),
      'review_author_keys.select:review_id, author_key': statusEnv(503, []),
      'master_products.select:min_price': statusEnv(503, null),
      'products.select:id, price_current, merchants(is_official)': statusEnv(204, null),
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(async () => {
      const res = await pipeline.ingestProduct(product);
      assert.equal(res.productId, 'product-1');
    });
    const names = new Set(events.map(e => e.event));
    assert.ok(names.has('ingest.author_keys_store_warn'));
    assert.ok(names.has('ingest.reviews_verified_refresh_warn'));
    assert.ok(names.has('ingest.reviews_seller_reply_refresh_warn'));
    assert.ok(names.has('ingest.author_keys_load_warn'));
    assert.equal(
      events.filter(e => e.event === 'ingest.review_price_context_failed').length,
      2,
      'both master min_price and peer prices outages must warn'
    );
  }

  // 2. Step 6 reviews fetch returning 503/204/non-array logs review_analysis_skipped and does not call loadAuthorKeys.
  for (const [label, respond] of [
    ['status 503', statusEnv(503, [])],
    ['status 204', statusEnv(204, null)],
    ['status 0', statusEnv(0, [])],
    ['non-array data', statusEnv(200, null)],
    ['null envelope', () => null],
  ] as const) {
    const { client, calls } = makePipelineClient({
      'reviews.select:id, platform_review_id, author_name, rating_star, comment, variation, images, is_verified_buyer, reviewer_type, upvotes, downvotes, report_count, platform_created_at':
        respond,
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: client });
    const events = await loggedEvents(async () => {
      const res = await pipeline.ingestProduct(makeProduct());
      assert.equal(res.productId, 'product-1');
    });
    assert.ok(
      events.some(e => e.event === 'ingest.review_analysis_skipped'),
      `${label}: expected review_analysis_skipped`
    );
    assert.ok(
      !calls.includes('review_author_keys.select:review_id, author_key'),
      `${label}: must not call loadAuthorKeys when reviews fetch failed`
    );
  }
});

test('upsertPlaceDetails fails closed on bad envelopes/non-2xx and accepts 204 or omitted status', async () => {
  const validPlace = {
    masterId: '11111111-1111-4111-8111-111111111111',
    placeKey: 'place:test-cafe:hcm-1',
    branchGroupKey: 'test-cafe',
    provinceCode: 'hcm',
    address: '15 Đồng Khởi, Quận 1, Hồ Chí Minh',
    sourceIds: {},
  };

  for (const [label, respond] of BAD_WRITE_ENVELOPES) {
    const { client, calls } = makePipelineClient({ 'place_details.upsert:': respond });
    await assert.rejects(
      () => upsertPlaceDetails(client, validPlace),
      /Failed to upsert place_details/,
      label
    );
    assert.ok(
      !calls.includes(
        'place_details.select:master_id, province_code, address, geohash7, geo_lat, geo_lng, source_ids'
      ),
      `${label}: must not run duplicate warning lookup after failed upsert`
    );
  }

  for (const okEnv of [
    { data: null, error: null, status: 204 },
    { error: null, status: 204 },
    { data: null, error: null, status: 201 },
    { error: null },
  ]) {
    const { client } = makePipelineClient({ 'place_details.upsert:': () => okEnv });
    const out = await upsertPlaceDetails(client, validPlace);
    assert.deepEqual(out, { masterId: validPlace.masterId, placeKey: validPlace.placeKey });
  }
});

test('readPublishedPlaceIdentityRows fails closed and warnPlaceIdentityDuplicates stays best-effort on outages/malformed envelopes', async () => {
  const addr = '15 Đồng Khởi, Bến Nghé, Quận 1, Thành phố Hồ Chí Minh';
  const mastersOp = 'master_products.select:id, model_key, slug, name, category_id, created_at';
  const detailsOp =
    'place_details.select:master_id, province_code, address, geohash7, geo_lat, geo_lng, source_ids';
  const warnMastersOp =
    'master_products.select:id, model_key, slug, name, category_id, created_at, status';

  // 1. readPublishedPlaceIdentityRows fails closed on any bad response (masters or details).
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client } = makePipelineClient({ [mastersOp]: respond });
    await assert.rejects(
      () => readPublishedPlaceIdentityRows(client),
      /Failed to read place masters: \S/,
      `masters: ${label}`
    );

    const { client: detailsClient } = makePipelineClient({ [detailsOp]: respond });
    await assert.rejects(
      () => readPublishedPlaceIdentityRows(detailsClient),
      /Failed to read place_details: \S/,
      `details: ${label}`
    );
  }

  // 2. Outage on page 2 of readAll must fail closed instead of silently truncating rows.
  {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `m-${i}`,
      model_key: `place:hotel:hcm-${i}`,
      slug: `hotel-hcm-${i}`,
      name: `Hotel ${i}`,
      category_id: 'cat-hotels',
      created_at: '2026-11-01T00:00:00Z',
    }));
    const { client } = makePipelineClient({
      [mastersOp]: ({ range }) =>
        range && range[0] === 0
          ? { data: page1, error: null, status: 200 }
          : { data: null, error: null, status: 503 },
    });
    await assert.rejects(
      () => readPublishedPlaceIdentityRows(client),
      /Failed to read place masters: PostgREST returned HTTP status 503/
    );
  }

  // 3. Genuine empty/valid responses (with 200, 206, or omitted status) succeed cleanly.
  for (const extra of [{}, { status: 200 }, { status: 206 }]) {
    const { client } = makePipelineClient({
      [mastersOp]: () => ({
        data: [
          {
            id: 'p1',
            model_key: 'place:cafe:hcm-1',
            slug: 'cafe-hcm-1',
            name: 'Cafe One',
            category_id: 'cat-cafes',
            created_at: '2026-11-01T00:00:00Z',
          },
        ],
        error: null,
        ...extra,
      }),
      [detailsOp]: () => ({
        data: [
          {
            master_id: 'p1',
            province_code: 'hcm',
            address: addr,
            geohash7: null,
          },
        ],
        error: null,
        ...extra,
      }),
    });
    const rows = await readPublishedPlaceIdentityRows(client);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, 'p1');
  }

  // 4. warnPlaceIdentityDuplicates stays best-effort (logs place.duplicate_check_failed & returns [])
  // on every outage/malformed envelope across both place_details and master_products queries.
  for (const [label, respond] of BAD_ARRAY_READS) {
    const { client: detailBad } = makePipelineClient({ [detailsOp]: respond });
    const detailEvents = await loggedEvents(async () => {
      const slugs = await warnPlaceIdentityDuplicates(detailBad, 'p1', addr);
      assert.deepEqual(slugs, []);
    });
    assert.ok(
      detailEvents.some(e => e.event === 'place.duplicate_check_failed'),
      `warn details (${label}): must log place.duplicate_check_failed`
    );

    const { client: masterBad } = makePipelineClient({
      [detailsOp]: () => ({
        data: [
          { master_id: 'p1', province_code: 'vn', address: addr, geohash7: null },
          { master_id: 'p2', province_code: 'hcm', address: addr, geohash7: null },
        ],
        error: null,
        status: 200,
      }),
      [warnMastersOp]: respond,
    });
    const masterEvents = await loggedEvents(async () => {
      const slugs = await warnPlaceIdentityDuplicates(masterBad, 'p1', addr);
      assert.deepEqual(slugs, []);
    });
    assert.ok(
      masterEvents.some(e => e.event === 'place.duplicate_check_failed'),
      `warn masters (${label}): must log place.duplicate_check_failed`
    );
  }
});
