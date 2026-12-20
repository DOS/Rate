/**
 * Regression tests for DOS/Rate#4531:
 * 1. Verified official mi.com/global image URL for xiaomi:pad-6s-pro:256gb.
 * 2. Tier 2 EntityMatcher Action Cam combo, Camera Body-vs-Kit, and short camera body code + Mark
 *    generation guards (variant-attributes.ts & model-code-conflict.ts).
 * 3. Pinned --include-403 opt-in (fail-closed without --only) in repair-dead-images & image-probe.
 * 4. Per-request pacing (<= 500 QPM) and bounded 429 exponential backoff in resolve-google-place-ids.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import { SOURCED_SEEDS_WAVE6B_XIAOMI } from '../flagship-seed-sourced-wave6b-xiaomi.js';
import { probeImageUrlDetailed, type ImageProbe } from '../image-probe.js';
import {
  parseDeadImageArgs,
  repairDeadImagesWith,
  type DeadImageRepairArgs,
} from '../jobs/repair-dead-images.js';
import {
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_RETRY_429_DELAYS_MS,
  GoogleStopError,
  createGoogleSearch,
  type PlaceRow,
} from '../jobs/resolve-google-place-ids.js';
import { detectFuzzyIdentityConflict, extractCameraModelIdentity } from '../model-code-conflict.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';
import {
  conflictingVariantAttributes,
  isActionCamName,
  readActionCamCombo,
  readCameraKitVariant,
} from '../variant-attributes.js';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';

const normalizer = new ProductNormalizer();
const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

function createCameraListing(title: string): ShopeeProduct {
  return {
    itemId: 'item-453101',
    shopId: 'shop-4531',
    title,
    priceMin: 15_990_000,
    priceMax: 15_990_000,
    priceBeforeDiscount: 15_990_000,
    currency: 'VND',
    historicalSold: 5,
    stock: 2,
    ratingStar: 4.9,
    ratingCount: 5,
    images: ['https://rate.vn/img/camera-test.jpg'],
    models: [{ modelId: 'm-1', name: 'Standard', price: 15_990_000, stock: 2 }],
    attributes: [],
    shop: {
      shopId: 'shop-4531',
      name: 'Official Camera Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 1000,
      location: 'Ho Chi Minh',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-4531/item-453101',
    categorySlug: 'cameras',
  };
}

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null };

function createFakeMatcherDb(opts: { matchItem?: Row[]; matchMaster?: Row[] }) {
  const seededId = 'seeded-master-4531';
  const seededItemId = 'seeded-item-4531';

  const run = (table: string, op: string, cols = ''): Result => {
    if (table === 'match_item' && op === 'rpc') return { data: opts.matchItem ?? [], error: null };
    if (table === 'match_master_product' && op === 'rpc') {
      return { data: opts.matchMaster ?? [], error: null };
    }
    if (table === 'items' && op === 'select') return { data: null, error: null };
    if (table === 'master_products' && op === 'select') {
      if (cols.includes('variant_key')) return { data: [], error: null };
      if (cols.includes('item_id')) return { data: { item_id: seededItemId }, error: null };
      return { data: null, error: null };
    }
    if (table === 'master_products' && op === 'upsert') {
      return { data: [{ id: seededId }], error: null };
    }
    return { data: [], error: null };
  };

  const makeBuilder = (table: string, op: string, initialCols = '') => {
    let cols = initialCols;
    const b: Record<string, unknown> = {};
    for (const m of ['eq', 'neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
      b[m] = () => b;
    }
    b.select = (c: string) => {
      cols = c;
      return b;
    };
    b.maybeSingle = () => Promise.resolve(run(table, op, cols));
    b.single = () => Promise.resolve(run(table, op, cols));
    b.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run(table, op, cols)).then(resolve, reject);
    return b;
  };

  return {
    from(table: string) {
      return {
        select: (cols: string) => makeBuilder(table, 'select', cols),
        upsert: () => makeBuilder(table, 'upsert'),
        insert: () => makeBuilder(table, 'insert'),
        update: () => makeBuilder(table, 'update'),
      };
    },
    rpc(fn: string) {
      return Promise.resolve(run(fn, 'rpc'));
    },
  } as unknown as RateSupabaseClient;
}

function createFakeRepairDb(masters: Row[], listings: Row[]) {
  const updates: Array<{ id: unknown; values: Row }> = [];
  const client = {
    from(table: string) {
      const eq: Array<[string, unknown]> = [];
      let values: Row | undefined;
      const builder = {
        select: () => builder,
        update(v: Row) {
          values = v;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          if (values && eq.length === 2) {
            const id = eq.find(([k]) => k === 'id')?.[1];
            updates.push({ id, values });
            return Promise.resolve({ error: null });
          }
          return builder;
        },
        in: () => Promise.resolve({ data: [], error: null }),
        order: () => builder,
        range(from: number, to: number) {
          const source = table === 'master_products' ? masters : listings;
          const rows = source.filter(r => eq.every(([c, v]) => r[c] === v)).slice(from, to + 1);
          return Promise.resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, updates };
}

test('DOS/Rate#4531 item 1: xiaomi:pad-6s-pro:256gb uses verified official mi.com/global image URL', () => {
  const seed = SOURCED_SEEDS_WAVE6B_XIAOMI.find(s => s.model_key === 'xiaomi:pad-6s-pro:256gb');
  assert.ok(seed);
  assert.deepEqual(seed.images, [
    'https://i02.appmifile.com/726_operatorx_operatorx_opx/18/11/2024/472ce7ec2c5869976e27c72ee78a52e0.png',
  ]);
  assert.ok(
    !seed.images.includes(
      'https://i02.appmifile.com/693_operator_sg/22/02/2024/e26b49788b7960986d6d28e97f0f9d49.png'
    )
  );
});

test('DOS/Rate#4531 item 2a: conflictingVariantAttributes rejects Action Cam combo mismatches', () => {
  assert.equal(isActionCamName('DJI Osmo Action 4 Standard Combo'), true);
  assert.equal(isActionCamName('Canon EOS R6 Mark II Body'), false);

  assert.equal(readActionCamCombo('DJI Osmo Action 4'), 'standard');
  assert.equal(readActionCamCombo('DJI Osmo Action 4 Standard Combo'), 'standard');
  assert.equal(readActionCamCombo('DJI Osmo Action 4 Adventure Combo'), 'adventure');
  assert.equal(readActionCamCombo('DJI Osmo Action 4 Combo'), 'combo');
  assert.equal(readActionCamCombo('DJI Osmo Pocket 3 Creator Combo'), 'creator');
  assert.equal(readActionCamCombo('Insta360 X4 Essential Combo'), 'essential');
  assert.equal(readActionCamCombo('DJI Osmo Pocket 4P Vlog Combo'), 'vlog');
  assert.equal(readActionCamCombo('Insta360 X4 Travel Combo'), 'travel');
  assert.equal(readActionCamCombo('Insta360 X4 Diving Combo'), 'diving');

  const cam = (a: string, b: string) => conflictingVariantAttributes(a, b, 'cameras');

  // Conflicting Action Cam combo tiers
  for (const [a, b] of [
    ['DJI Osmo Action 4 Standard Combo', 'DJI Osmo Action 4 Adventure Combo'],
    ['DJI Osmo Action 4', 'DJI Osmo Action 4 Adventure Combo'],
    ['DJI Osmo Action 4 Standard Combo', 'DJI Osmo Action 4 Combo'],
    ['DJI Osmo Action 4', 'DJI Osmo Action 4 Combo'],
    ['DJI Osmo Action 4 Adventure Combo', 'DJI Osmo Action 4 Creator Combo'],
    ['DJI Osmo Pocket 4P Standard Combo', 'DJI Osmo Pocket 4P Vlog Combo'],
    ['DJI Osmo Pocket 3', 'DJI Osmo Pocket 3 Creator Combo'],
    ['Insta360 X4', 'Insta360 X4 Essential Combo'],
    ['Insta360 X4', 'Insta360 X4 Travel Combo'],
    ['Insta360 X4', 'Insta360 X4 Diving Combo'],
    ['GoPro Hero 13 Black', 'GoPro Hero 13 Black Creator Edition'],
    ['DJI Action 2', 'DJI Action 2 Power Combo'],
    ['Insta360 Go 3S', 'Insta360 Go 3S Retro Bundle'],
    ['DJI Osmo Action 4 Standard / Adventure Combo', 'DJI Osmo Action 4 Standard Combo'],
  ]) {
    assert.deepEqual(cam(a, b), ['combo'], `Expected combo conflict: "${a}" vs "${b}"`);
    assert.deepEqual(cam(b, a), ['combo'], `Expected symmetric combo conflict: "${b}" vs "${a}"`);
  }

  // Compatible Action Cam combo tiers
  for (const [a, b] of [
    ['DJI Osmo Action 4', 'DJI Osmo Action 4 Standard Combo'],
    ['DJI Osmo Action 4 Standard', 'DJI Osmo Action 4 Standard Combo'],
    ['DJI Osmo Action 4 Adventure Combo', 'Camera DJI Osmo Action 4 Adventure Combo'],
    ['DJI Osmo Pocket 3 Combo', 'Camera DJI Osmo Pocket 3 Combo'],
    ['DJI Osmo Action 5 Pro', 'DJI Osmo Action 5 Pro Standard Combo'],
    ['Máy quay vlog DJI Osmo Pocket 3', 'DJI Osmo Pocket 3'],
    ['DJI Osmo Action 4 tặng combo phụ kiện', 'DJI Osmo Action 4 Standard Combo'],
  ]) {
    assert.deepEqual(cam(a, b), [], `Did not expect combo conflict: "${a}" vs "${b}"`);
  }
});

test('DOS/Rate#4531 item 2a: conflictingVariantAttributes rejects Camera Body vs Kit and lens mismatches', () => {
  assert.deepEqual(readCameraKitVariant('Canon EOS R8 Body'), { kind: 'body', focal: null });
  assert.deepEqual(readCameraKitVariant('Canon EOS R8 Body (Không kèm ống kính)'), {
    kind: 'body',
    focal: null,
  });
  assert.deepEqual(readCameraKitVariant('Canon EOS R8 Kit 24-50mm'), {
    kind: 'kit',
    focal: '24-50mm',
  });
  assert.deepEqual(readCameraKitVariant('Canon EOS R8 kèm ống kính RF 24-105mm F4L'), {
    kind: 'kit',
    focal: '24-105mm',
  });

  const cam = (a: string, b: string) => conflictingVariantAttributes(a, b, 'cameras');

  // Body vs Kit / lens focal length conflicts
  for (const [a, b] of [
    ['Canon EOS R8 Body', 'Canon EOS R8 Kit 24-50mm'],
    ['Canon EOS R8', 'Canon EOS R8 Kit 24-50mm'],
    ['Canon EOS R8 Body', 'Canon EOS R8 kèm ống kính 24-50mm'],
    ['Canon EOS R8', 'Canon EOS R8 RF 24-50mm'],
    ['Canon EOS R6 Mark II Body', 'Canon EOS R6 Mark II Kit 24-105mm'],
    ['Canon EOS R50 Body', 'Canon EOS R50 Kit 18-45mm'],
    ['Sony Alpha A6400 Body', 'Sony Alpha A6400 Kit 16-50mm'],
    ['Sony ZV-E10 Body', 'Sony ZV-E10 Kit'],
    ['Canon EOS R50 Body', 'Canon EOS R50 + Lens RF 50mm'],
    ['Canon EOS R8 Kit 24-50mm', 'Canon EOS R8 Kit 24-105mm'],
    ['Canon EOS R50 Kit 18-45mm', 'Canon EOS R50 Kit 18-45mm + 55-210mm'],
    ['Sony ZV-1', 'Sony ZV-1 Vlog Kit'],
  ]) {
    assert.deepEqual(cam(a, b), ['kit'], `Expected kit conflict: "${a}" vs "${b}"`);
    assert.deepEqual(cam(b, a), ['kit'], `Expected symmetric kit conflict: "${b}" vs "${a}"`);
  }

  // Compatible Body / Kit pairs
  for (const [a, b] of [
    ['Canon EOS R8 Body', 'Canon EOS R8'],
    ['Canon EOS R8 Body', 'Thân máy ảnh Canon EOS R8'],
    ['Canon EOS R8 Body (Không kèm ống kính)', 'Canon EOS R8 Body'],
    ['Canon EOS R8 Body ngàm ống kính RF', 'Canon EOS R8 Body'],
    ['Canon EOS R8 Kit 24-50mm', 'Canon EOS R8 kèm ống kính RF 24-50mm F4.5-6.3 IS STM'],
    ['Sony ZV-E10 Kit 16-50mm', 'Sony ZV-E10 Kit'],
    ['Sony ZV-1', 'Sony ZV-1 24-70mm'],
    ['Sony ZV-1M2', 'Sony ZV-1M2 18-50mm'],
    ['Sony RX100M7', 'Sony RX100M7 24-200mm'],
    ['Fujifilm X100VI', 'Fujifilm X100VI ống kính 23mm f/2'],
  ]) {
    assert.deepEqual(cam(a, b), [], `Did not expect kit conflict: "${a}" vs "${b}"`);
  }

  // Non-camera categories stay untouched
  assert.deepEqual(
    conflictingVariantAttributes('Laptop Dell Kit 24-50mm', 'Laptop Dell Body', 'laptops'),
    []
  );
  assert.deepEqual(
    conflictingVariantAttributes('DJI Mini 4 Pro Standard', 'DJI Mini 4 Pro Adventure', 'other'),
    []
  );
});

test('DOS/Rate#4531 item 2b: detectFuzzyIdentityConflict captures short camera codes and Mark generations without non-camera false positives', () => {
  assert.equal(extractCameraModelIdentity('Canon EOS R6 Mark II'), 'r6-mk2');
  assert.equal(extractCameraModelIdentity('Canon EOS R6 II'), 'r6-mk2');
  assert.equal(extractCameraModelIdentity('Canon EOS R6 Mk II'), 'r6-mk2');
  assert.equal(extractCameraModelIdentity('Canon EOS R6 Mk2'), 'r6-mk2');
  assert.equal(extractCameraModelIdentity('Canon EOS R8'), 'r8');
  assert.equal(extractCameraModelIdentity('Sony Alpha A7 IV (ILCE-7M4)'), 'a7-mk4');
  assert.equal(extractCameraModelIdentity('Sony Alpha 7 IV'), 'a7-mk4');
  assert.equal(extractCameraModelIdentity('Nikon Z6 III'), 'z6-mk3');
  assert.equal(extractCameraModelIdentity('Nikon Z8 + Nikkor Z 50mm f/1.8'), 'z8');
  assert.equal(extractCameraModelIdentity('Nikon Z6 II + Lens Z f/4'), 'z6-mk2');
  assert.equal(extractCameraModelIdentity('Insta360 X4'), 'x4');
  assert.equal(extractCameraModelIdentity('Insta360 X5'), 'x5');
  assert.equal(extractCameraModelIdentity('Pin sạc cho Canon EOS R5 / R6 / R7'), null);

  const conflictPairs: ReadonlyArray<readonly [string, string]> = [
    ['Canon EOS R6 Mark II', 'Canon EOS R8'],
    ['Canon EOS R6 Mark II', 'Canon EOS R6'],
    ['Canon EOS R6 Mark II', 'Canon EOS R6 Mark III'],
    ['Canon EOS R5', 'Canon EOS R6'],
    ['Canon EOS R5', 'Canon EOS R5 Mark II'],
    ['Canon EOS R5', 'Canon EOS R5 C'],
    ['Canon EOS R7', 'Canon EOS R8'],
    ['Canon EOS R', 'Canon EOS RP'],
    ['Canon EOS R50', 'Canon EOS R100'],
    ['Sony Alpha A7 III', 'Sony Alpha A7 IV'],
    ['Sony A7C', 'Sony A7C II'],
    ['Sony A7C II', 'Sony A7CR'],
    ['Sony A7R IV', 'Sony A7R V'],
    ['Sony ZV-1', 'Sony ZV-1 II'],
    ['Sony ZV-1', 'Sony ZV-1F'],
    ['Sony ZV-E10', 'Sony ZV-E10 II'],
    ['Nikon Z6', 'Nikon Z6 II'],
    ['Nikon Z6 II', 'Nikon Z6 III'],
    ['Nikon Z6 II', 'Nikon Z8'],
    ['Fujifilm X-T4', 'Fujifilm X-T5'],
    ['Fujifilm X-T5', 'Fujifilm X-T50'],
    ['Insta360 X4', 'Insta360 X5'],
    ['DJI Osmo Action 4', 'DJI Osmo Action 5 Pro'],
    ['DJI Osmo Pocket 3', 'DJI Osmo Pocket 4'],
    ['DJI Osmo Pocket 4', 'DJI Osmo Pocket 4P'],
    ['GoPro Hero 12 Black', 'GoPro Hero 13 Black'],
  ];

  for (const [titleA, titleB] of conflictPairs) {
    const c1 = detectFuzzyIdentityConflict(
      { title: titleA, categorySlug: 'cameras' },
      { name: titleB }
    );
    assert.equal(c1?.kind, 'model_code', `Expected conflict: "${titleA}" vs "${titleB}"`);
    const c2 = detectFuzzyIdentityConflict(
      { title: titleB, categorySlug: 'cameras' },
      { name: titleA }
    );
    assert.equal(c2?.kind, 'model_code', `Expected symmetric conflict: "${titleB}" vs "${titleA}"`);
  }

  // Also detects without categorySlug when title names a camera context
  assert.equal(
    detectFuzzyIdentityConflict({ title: 'Canon EOS R6 Mark II' }, { name: 'Canon EOS R8' })?.kind,
    'model_code'
  );
  // Key fallback when match.name omits the model code
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Canon EOS R6 Mark II', categorySlug: 'cameras' },
      { name: 'Canon Mirrorless', key: 'canon:eos-r8:unknown' }
    )?.kind,
    'model_code'
  );

  // Compatible camera titles must NOT conflict
  for (const [titleA, titleB] of [
    ['Canon EOS R6 Mark II', 'Canon EOS R6 II'],
    ['Canon EOS R6 Mark II', 'Máy ảnh Canon EOS R6 Mk2 Chính hãng'],
    ['Sony Alpha A7 IV', 'Sony A7M4'],
    ['Sony Alpha 7 IV', 'Sony ILCE-7M4'],
    ['Sony ZV-1 II', 'Sony ZV-1M2'],
    ['Nikon Z8 Body', 'Nikon Z8 + Nikkor Z 50mm f/1.8'],
    ['Canon EOS R8', 'Máy ảnh Canon EOS R8 tặng x2 pin'],
    ['Insta360 X4', 'Camera 360 Insta360 X4 Standard'],
  ]) {
    assert.equal(
      detectFuzzyIdentityConflict({ title: titleA, categorySlug: 'cameras' }, { name: titleB }),
      null,
      `Did not expect conflict: "${titleA}" vs "${titleB}"`
    );
  }

  // Non-camera categories must NOT trigger camera body code conflicts
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Oppo Find X4', categorySlug: 'smartphones' },
      { name: 'Oppo Find X5' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Samsung Galaxy A7', categorySlug: 'smartphones' },
      { name: 'Samsung Galaxy A9' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Tablet R6', categorySlug: 'tablets' },
      { name: 'Tablet R8' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict({ title: 'Oppo Find X4' }, { name: 'Oppo Find X5' }),
    null
  );

  assertLinearTime(
    'extractCameraModelIdentity on adversarial input',
    count => {
      const text = `Canon EOS ${'r6-'.repeat(Math.floor(count / 3))}Mark II`;
      return () => {
        extractCameraModelIdentity(text);
      };
    },
    20_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('DOS/Rate#4531 item 2: EntityMatcher rejects Tier 2 fuzzy merges across camera models, combos, and body-vs-kit', async () => {
  // 1. Canon EOS R6 Mark II must never fuzzy-merge onto Canon EOS R8
  const r6Title = 'Máy ảnh Canon EOS R6 Mark II Body';
  const r6Cand = normalizer.normalize(createCameraListing(r6Title));
  const r6Db = createFakeMatcherDb({
    matchItem: [
      {
        item_id: 'item-canon-r8',
        item_key: 'canon:eos-r8',
        name: 'Canon EOS R8',
        brand: 'Canon',
        similarity: 0.85,
      },
    ],
  });
  const r6Res = await new EntityMatcher(r6Db, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(r6Cand, undefined, r6Title);
  assert.equal(r6Res.isNew, true);
  assert.notEqual(r6Res.itemId, 'item-canon-r8');

  // 2. DJI Osmo Action 4 Adventure Combo must never fuzzy-merge onto Standard Combo
  const advTitle = 'Camera hành trình DJI Osmo Action 4 Adventure Combo';
  const advCand = normalizer.normalize(createCameraListing(advTitle));
  const advDb = createFakeMatcherDb({
    matchItem: [
      {
        item_id: 'item-action4-std',
        item_key: 'dji:osmo-action-4-standard-combo',
        name: 'DJI Osmo Action 4 Standard Combo',
        brand: 'DJI',
        similarity: 0.88,
      },
    ],
  });
  const advRes = await new EntityMatcher(advDb, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(advCand, undefined, advTitle);
  assert.equal(advRes.isNew, true);
  assert.notEqual(advRes.itemId, 'item-action4-std');

  // 3. Canon EOS R8 Kit 24-50mm must never fuzzy-merge onto Canon EOS R8 Body
  const kitTitle = 'Máy ảnh Canon EOS R8 Kit 24-50mm';
  const kitCand = normalizer.normalize(createCameraListing(kitTitle));
  const kitDb = createFakeMatcherDb({
    matchItem: [
      {
        item_id: 'item-canon-r8-body',
        item_key: 'canon:eos-r8',
        name: 'Canon EOS R8 Body',
        brand: 'Canon',
        similarity: 0.87,
      },
    ],
  });
  const kitRes = await new EntityMatcher(kitDb, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(kitCand, undefined, kitTitle);
  assert.equal(kitRes.isNew, true);
  assert.notEqual(kitRes.itemId, 'item-canon-r8-body');
});

test('DOS/Rate#4531 item 3: probeImageUrlDetailed treat403AsDead opt-in and repair-dead-images --include-403 fail-closed guard', async () => {
  const publicLookup = async () => ['93.184.216.34'];
  const statusFetch = (status: number) =>
    (async () => new Response(null, { status })) as unknown as typeof fetch;

  // Default stays conservative (HTTP 403 -> unknown), even under prototype pollution
  const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'treat403AsDead');
  try {
    Object.defineProperty(Object.prototype, 'treat403AsDead', {
      value: true,
      configurable: true,
      writable: true,
    });
    const default403 = await probeImageUrlDetailed('https://www.sony.com.vn/image.png', {
      lookup: publicLookup,
      fetchImpl: statusFetch(403),
    });
    assert.deepEqual(default403, { verdict: 'unknown', reason: 'http 403' });
  } finally {
    if (prevDesc) Object.defineProperty(Object.prototype, 'treat403AsDead', prevDesc);
    else Reflect.deleteProperty(Object.prototype, 'treat403AsDead');
  }

  // Explicit opt-in marks HTTP 403 as dead while keeping 429/503 as unknown
  assert.deepEqual(
    await probeImageUrlDetailed('https://www.sony.com.vn/image.png', {
      lookup: publicLookup,
      fetchImpl: statusFetch(403),
      treat403AsDead: true,
    }),
    { verdict: 'dead', reason: 'http 403' }
  );
  assert.deepEqual(
    await probeImageUrlDetailed('https://www.sony.com.vn/image.png', {
      lookup: publicLookup,
      fetchImpl: statusFetch(429),
      treat403AsDead: true,
    }),
    { verdict: 'unknown', reason: 'http 429' }
  );
  assert.deepEqual(
    await probeImageUrlDetailed('https://www.sony.com.vn/image.png', {
      lookup: publicLookup,
      fetchImpl: statusFetch(503),
      treat403AsDead: true,
    }),
    { verdict: 'unknown', reason: 'http 503' }
  );

  // CLI parser: fail closed without --only
  assert.throws(() => parseDeadImageArgs(['--include-403']), /--include-403 requires --only/);
  assert.throws(
    () => parseDeadImageArgs(['--include-403', '--apply', '--expect', '1']),
    /--include-403 requires --only/
  );
  assert.throws(
    () => parseDeadImageArgs(['--include-403', '--include-403', '--only', 'sony:wf-1000xm5']),
    /--include-403 is repeated/
  );
  assert.throws(() => parseDeadImageArgs(['--include-403=true']), /Unknown argument/);
  assert.deepEqual(parseDeadImageArgs(['--include-403', '--only', 'sony:wf-1000xm5']), {
    apply: false,
    only: ['sony:wf-1000xm5'],
    include403: true,
  });

  // Programmatic API: fail closed without only, and replace pinned 403 master with healthy listing CDN
  const sony403Url = 'https://www.sony.com.vn/wf-1000xm5.png';
  const cdnOkUrl = 'https://cdn2.cellphones.com.vn/wf-1000xm5.png';
  const masters: Row[] = [
    {
      id: 'm-sony',
      model_key: 'sony:wf-1000xm5',
      slug: 'sony-wf-1000xm5',
      status: 'published',
      entity_type: 'product',
      images: [sony403Url],
      thumbnail: sony403Url,
    },
  ];
  const listings: Row[] = [{ cluster_id: 'm-sony', images: [cdnOkUrl] }];
  const probe403: ImageProbe = async url =>
    url === sony403Url ? { verdict: 'unknown', reason: 'http 403' } : { verdict: 'ok' };

  await assert.rejects(
    repairDeadImagesWith(
      createFakeRepairDb(masters, listings).client,
      { apply: false, include403: true },
      probe403
    ),
    /--include-403 requires --only/
  );
  await assert.rejects(
    repairDeadImagesWith(
      createFakeRepairDb(masters, listings).client,
      { apply: false, only: ['sony:wf-1000xm5'], include403: 'yes' as unknown as boolean },
      probe403
    ),
    /args\.include403 to be a boolean/
  );

  // Without include403, HTTP 403 stays unknown -> master is kept unchanged
  const conservative = await repairDeadImagesWith(
    createFakeRepairDb(masters, listings).client,
    { apply: false, only: ['sony:wf-1000xm5'] },
    probe403
  );
  assert.equal(conservative.replace.length, 0);

  // Polluted Object.prototype.include403 must NOT activate include403
  const prevInc = Object.getOwnPropertyDescriptor(Object.prototype, 'include403');
  try {
    Object.defineProperty(Object.prototype, 'include403', {
      value: true,
      configurable: true,
      writable: true,
    });
    const pollutedRes = await repairDeadImagesWith(
      createFakeRepairDb(masters, listings).client,
      { apply: false, only: ['sony:wf-1000xm5'] } as DeadImageRepairArgs,
      probe403
    );
    assert.equal(pollutedRes.replace.length, 0);
  } finally {
    if (prevInc) Object.defineProperty(Object.prototype, 'include403', prevInc);
    else Reflect.deleteProperty(Object.prototype, 'include403');
  }

  // With --include-403 + --only, master falls back cleanly to healthy listing CDN image
  const pinnedDb = createFakeRepairDb(masters, listings);
  const repaired = await repairDeadImagesWith(
    pinnedDb.client,
    { apply: true, expect: 1, only: ['sony:wf-1000xm5'], include403: true },
    probe403
  );
  assert.equal(repaired.written, 1);
  assert.equal(repaired.replace[0]!.plan.fromListing, true);
  assert.deepEqual(pinnedDb.updates, [
    {
      id: 'm-sony',
      values: { images: [cdnOkUrl], thumbnail: cdnOkUrl },
    },
  ]);
});

test('DOS/Rate#4531 item 4: resolve-google-place-ids paces requests (<= 500 QPM) and applies bounded 429 exponential backoff', async () => {
  assert.ok(DEFAULT_MIN_REQUEST_INTERVAL_MS >= 115, 'spacing must keep burst <= 500 QPM');
  assert.deepEqual(DEFAULT_RETRY_429_DELAYS_MS, [2000, 5000]);

  const samplePlace: PlaceRow = {
    masterId: 'id-1',
    modelKey: 'cafe:test',
    name: 'Highlands Coffee',
    address: '1 Nguyen Hue',
    lat: 10.7769,
    lng: 106.7009,
  };
  const okBody = () =>
    Response.json({
      places: [
        {
          id: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
          displayName: { text: 'Highlands Coffee' },
          location: { latitude: 10.7769, longitude: 106.7009 },
        },
      ],
    });

  // 1. Concurrent callers are paced at minIntervalMs intervals
  {
    const sleeps: number[] = [];
    const search = createGoogleSearch('k', (async () => okBody()) as unknown as typeof fetch, {
      minIntervalMs: 120,
      now: () => 1000,
      sleep: async ms => {
        sleeps.push(ms);
      },
    });
    await Promise.all([
      search(samplePlace),
      search(samplePlace),
      search(samplePlace),
      search(samplePlace),
    ]);
    assert.deepEqual(sleeps, [120, 240, 360]);
  }

  // 2. Transient 429 (2 times then 200) retries with [2000, 5000] and succeeds
  {
    let clock = 1000;
    const sleeps: number[] = [];
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      if (attempts <= 2) return new Response('{}', { status: 429 });
      return okBody();
    }) as unknown as typeof fetch;
    const search = createGoogleSearch('k', fetchImpl, {
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const out = await search(samplePlace);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [2000, 5000]);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.id, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
  }

  // 3. Persistent 429 stops early with GoogleStopError after bounded retries
  {
    let clock = 1000;
    const sleeps: number[] = [];
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      return new Response('{}', { status: 429 });
    }) as unknown as typeof fetch;
    const search = createGoogleSearch('k', fetchImpl, {
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await assert.rejects(search(samplePlace), err => {
      assert.ok(err instanceof GoogleStopError);
      assert.match(err.message, /Google answered 429/);
      return true;
    });
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [2000, 5000]);
  }

  // 4. 401 and 403 never retry
  for (const status of [401, 403]) {
    const sleeps: number[] = [];
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      return new Response('{}', { status });
    }) as unknown as typeof fetch;
    const search = createGoogleSearch('k', fetchImpl, {
      now: () => 1000,
      sleep: async ms => {
        sleeps.push(ms);
      },
    });
    await assert.rejects(search(samplePlace), GoogleStopError);
    assert.equal(attempts, 1, `HTTP ${status} must not retry`);
    assert.deepEqual(sleeps, []);
  }
});
