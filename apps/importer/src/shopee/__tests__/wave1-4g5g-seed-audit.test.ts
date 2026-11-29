/**
 * DOS/Rate#2029: 4G vs 5G `model_key` split and Wave 1 dual-variant smartphone seeds
 * (`flagship-seed-sourced-wave1-4g5g.ts`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE1_4G5G } from '../flagship-seed-sourced-wave1-4g5g.js';
import {
  DUAL_4G_5G_PHONE_ITEM_KEYS,
  ProductNormalizer,
  detectCategorySlug,
} from '../product-normalizer.js';
import {
  REQUIRED_10_SPEC_GROUPS,
  auditMasterSpecs,
  runMasterSpecsBackfillWith,
} from '../jobs/backfill-specs.js';
import { bluetoothVersionOnly } from '../spec-bluetooth.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 5_500_000,
    priceMax: 5_500_000,
    priceBeforeDiscount: 0,
    currency: 'VND',
    stock: 1,
    historicalSold: 1,
    ratingStar: 5,
    ratingCount: 1,
    images: [],
    models: [],
    attributes: [],
    shop: { shopId: '2' },
  } as unknown as ShopeeProduct);

const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

const EXPECTED_4G5G_KEYS = [
  'samsung:galaxy-a17:128gb',
  'samsung:galaxy-a17-5g:128gb',
  'samsung:galaxy-a07:128gb',
  'samsung:galaxy-a07-5g:128gb',
  'xiaomi:redmi-note-17:128gb',
  'xiaomi:redmi-note-17-5g:128gb',
  'xiaomi:redmi-note-15:128gb',
  'xiaomi:redmi-note-15-5g:128gb',
  'xiaomi:redmi-17:128gb',
  'xiaomi:redmi-17:256gb',
  'xiaomi:redmi-17-5g:128gb',
  'xiaomi:redmi-17-5g:256gb',
  'honor:x7d:128gb',
  'honor:x7d-5g:128gb',
];

test('DUAL_4G_5G_PHONE_ITEM_KEYS splits 4G and 5G variants into distinct model_keys', () => {
  for (const key of [
    'samsung:galaxy-a17',
    'samsung:galaxy-a07',
    'samsung:galaxy-a18',
    'xiaomi:redmi-note-17',
    'xiaomi:redmi-note-15',
    'xiaomi:redmi-17',
    'honor:x7d',
  ]) {
    assert.equal(DUAL_4G_5G_PHONE_ITEM_KEYS.has(key), true, `missing ${key}`);
  }

  for (const [title4g, title5g, key4g, key5g] of [
    [
      'Samsung Galaxy A17 8GB/128GB',
      'Samsung Galaxy A17 5G 8GB/128GB',
      'samsung:galaxy-a17:128gb',
      'samsung:galaxy-a17-5g:128gb',
    ],
    [
      'Điện thoại Samsung Galaxy A17 4G 128GB',
      'Samsung Galaxy A17 5G/8GB/128GB',
      'samsung:galaxy-a17:128gb',
      'samsung:galaxy-a17-5g:128gb',
    ],
    [
      'Samsung Galaxy A07 4GB/128GB',
      'Samsung Galaxy A07 5G 4GB/128GB',
      'samsung:galaxy-a07:128gb',
      'samsung:galaxy-a07-5g:128gb',
    ],
    [
      'Samsung Galaxy A18 6GB/128GB',
      'Samsung Galaxy A18 5G 6GB/128GB',
      'samsung:galaxy-a18:128gb',
      'samsung:galaxy-a18-5g:128gb',
    ],
    [
      'Xiaomi Redmi Note 17 4GB/128GB',
      'Xiaomi Redmi Note 17 5G 6GB/128GB',
      'xiaomi:redmi-note-17:128gb',
      'xiaomi:redmi-note-17-5g:128gb',
    ],
    [
      'Xiaomi Redmi Note 15 6GB/128GB',
      'Xiaomi Redmi Note 15 5G 6GB/128GB',
      'xiaomi:redmi-note-15:128gb',
      'xiaomi:redmi-note-15-5g:128gb',
    ],
    [
      'Xiaomi Redmi 17 4G 6GB/256GB',
      'Xiaomi Redmi 17 5G 4GB/256GB',
      'xiaomi:redmi-17:256gb',
      'xiaomi:redmi-17-5g:256gb',
    ],
    ['HONOR X7d 4G 8GB/128GB', 'HONOR X7d 5G 8GB/128GB', 'honor:x7d:128gb', 'honor:x7d-5g:128gb'],
  ] as const) {
    assert.equal(normalize(title4g).model_key, key4g, title4g);
    assert.equal(normalize(title5g).model_key, key5g, title5g);
    assert.notEqual(key4g, key5g);
  }
});

test('5G in a gift or promo bracket does not mark a 4G dual-variant title as 5G or set has_5g', () => {
  for (const title of [
    'Samsung Galaxy A17 128GB tặng sim 5G',
    'Samsung Galaxy A17 128GB tang sim 5G',
    'Samsung Galaxy A17 4G 128GB (Sim 5G)',
    'Samsung Galaxy A17 128GB [Sim 5G]',
    'Samsung Galaxy A17 128GB [Ưu đãi SIM 5G]',
    'Samsung Galaxy A17 4G 128GB + Sim 5G',
    '[Ưu đãi sim 5G] Điện thoại Samsung Galaxy A17 128GB',
    'Xiaomi Redmi Note 17 128GB kèm sim 5G',
  ]) {
    const out = normalize(title);
    assert.doesNotMatch(out.model_key, /-5g:/, title);
    assert.notEqual(out.has_5g, true, title);
  }
  const real5g = normalize('Samsung Galaxy A17 (5G) 128GB');
  assert.equal(real5g.model_key, 'samsung:galaxy-a17-5g:128gb');
  assert.equal(real5g.has_5g, true);
});

test('models sold only as 5G keep their existing model_key without -5g', () => {
  for (const [title, expectedKey] of [
    ['iPhone 16 Pro Max 5G 256GB', 'apple:iphone-16-pro-max:256gb'],
    ['iPhone 17 Pro 5G 256GB', 'apple:iphone-17-pro:256gb'],
    ['iPhone 18 Pro Max 5G 256GB', 'apple:iphone-18-pro-max:256gb'],
    ['Samsung Galaxy S25 Ultra 5G 256GB', 'samsung:galaxy-s25-ultra:256gb'],
    ['Samsung Galaxy S26 Ultra 5G 256GB', 'samsung:galaxy-s26-ultra:256gb'],
    ['Samsung Galaxy Z Fold8 5G 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy A57 5G 8GB/128GB', 'samsung:galaxy-a57:128gb'],
    ['OPPO Find X10 5G 12GB/256GB', 'oppo:find-x10:256gb'],
    ['OPPO Find X9s 5G 12GB/256GB', 'oppo:find-x9s:256gb'],
    ['Xiaomi 18 Pro 5G 12GB/512GB', 'xiaomi:18-pro:512gb'],
    ['Xiaomi Redmi Note 17 Pro Max 5G 8GB/512GB', 'xiaomi:redmi-note-17-pro-max:512gb'],
  ] as const) {
    assert.equal(normalize(title).model_key, expectedKey, title);
  }
});

test('all existing non-4G/5G-split smartphone seeds keep their exact model_key unchanged', () => {
  const splitKeys = new Set(SOURCED_SEEDS_WAVE1_4G5G.map(s => s.model_key));
  for (const seed of FLAGSHIP_DEVICES_TO_SEED) {
    if (seed.categorySlug !== 'smartphones' || splitKeys.has(seed.model_key)) continue;
    assert.equal(normalize(seed.name).model_key, seed.model_key, seed.name);
    if (seed.has_5g) {
      const with5g = seed.name.replace(/ (\d+(?:GB|TB))$/i, ' 5G $1');
      assert.equal(normalize(with5g).model_key, seed.model_key, with5g);
    }
  }
});

test('wave 1 4G/5G seed set matches expected keys and excludes unverified A18 SKUs', () => {
  const keys = SOURCED_SEEDS_WAVE1_4G5G.map(s => s.model_key);
  assert.deepEqual([...keys].sort(), [...EXPECTED_4G5G_KEYS].sort());
  assert.equal(keys.includes('samsung:galaxy-a18:128gb'), false);
  assert.equal(keys.includes('samsung:galaxy-a18-5g:128gb'), false);
});

test('every 4G/5G seed parses, fills all 10 groups, and cites each group with an https URL', () => {
  for (const seed of SOURCED_SEEDS_WAVE1_4G5G) {
    const where = seed.model_key;
    assert.equal(seed.categorySlug, 'smartphones', where);
    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message ?? ''}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown spec field`);
    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message ?? ''}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key spec`);
    for (const group of REQUIRED_10_SPEC_GROUPS) {
      assert.ok(seed.specifications[group], `${where}: missing group ${group}`);
    }
    const sources = seed.sources ?? {};
    for (const url of Object.values(sources)) assert.match(url, /^https:\/\/\S+$/, where);
    for (const group of Object.keys(seed.specifications)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    assert.deepEqual(unsourcedSpecGroups(seed), [], where);
    assert.equal(isFullySourcedSeed(seed), true, where);
    assert.equal(
      Object.keys(seed.specifications).filter(g => g !== 'category_slug').length,
      REQUIRED_10_SPEC_GROUPS.length,
      `${where}: unexpected group`
    );
  }
});

test('4G/5G seed columns, specs, key_specs, Bluetooth, and source paths are valid', () => {
  for (const seed of SOURCED_SEEDS_WAVE1_4G5G) {
    const where = seed.model_key;
    const s = seed.specifications;
    assert.equal(s.hardware?.storage_gb, seed.storage_gb, where);
    assert.equal(seed.key_specs.storage, `${seed.storage_gb}GB`, where);
    assert.equal(seed.variant_name, `${seed.storage_gb}GB`, where);
    assert.equal(s.hardware?.ram_gb, seed.ram_gb ?? undefined, where);
    if (seed.ram_gb === null) assert.equal(seed.key_specs.ram, undefined, where);
    else assert.equal(seed.key_specs.ram, `${seed.ram_gb}GB`, where);
    assert.equal(s.battery?.capacity_mah, seed.battery_mah ?? undefined, where);
    assert.equal(s.display?.size_inch, seed.screen_size_inch ?? undefined, where);
    assert.deepEqual(s.design?.colors, seed.colors, where);
    assert.equal(s.cellular?.has_5g, seed.has_5g, where);
    assert.deepEqual(seed.images, [], where);
    assert.equal(seed.retract_spec_fields, undefined, where);
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
    assert.equal(s.availability?.prices_msrp, undefined, where);
    assert.ok(seed.key_specs.screen && seed.key_specs.chip, where);
    assert.ok(seed.key_specs.camera && seed.key_specs.battery, where);

    const bluetooth = s.connectivity?.bluetooth;
    if (typeof bluetooth === 'string') {
      assert.equal(bluetoothVersionOnly(bluetooth), bluetooth, where);
      assert.match(bluetooth, /^\d+(?:\.\d+)?$/, where);
    }
    if (!seed.has_5g) {
      assert.equal(s.cellular?.bands_5g, undefined, where);
      assert.equal(s.cellular?.data_speed?.includes('5G') ?? false, false, where);
    }

    for (const path of Object.keys(seed.sources ?? {})) {
      const [group, field] = path.split('.') as [string, string | undefined];
      const groupValue = (seed.specifications as Record<string, Record<string, unknown>>)[group];
      assert.ok(groupValue, `${where}: source path ${path} names no spec group`);
      if (field) {
        assert.ok(
          Object.keys(groupValue).some(key => key === field || field.startsWith(`${key}.`)),
          `${where}: source path ${path} names a field the seed does not state`
        );
      }
    }
  }
});

test('4G/5G seed names and aliases key back to seed.model_key and are registered uniquely', () => {
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  const catalogKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  const sourcedKeys = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const seed of SOURCED_SEEDS_WAVE1_4G5G) {
    assert.ok(catalogKeys.has(seed.model_key), `${seed.model_key} not in FLAGSHIP_DEVICES_TO_SEED`);
    assert.ok(sourcedKeys.has(seed.model_key), `${seed.model_key} not in SOURCED_SEED_SETS`);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key} needs >= 2 aliases`);
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      assert.equal(normalize(title).model_key, seed.model_key, title);
      assert.equal(detectCategorySlug(title), 'smartphones', title);
    }
  }
});

test('scoped --insert-missing run inserts every 4G/5G seed as a draft passing audit', async () => {
  const keys = SOURCED_SEEDS_WAVE1_4G5G.map(s => s.model_key);
  const rows: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  const client = {
    from(table: string) {
      let insertPayload: Record<string, unknown> | undefined;
      let gtKey: [string, string] | null = null;
      let orderKey = 'id';
      const builder = {
        select: () => builder,
        eq: () => builder,
        gt(column: string, value: string) {
          gtKey = [column, value];
          return builder;
        },
        order(column: string) {
          orderKey = column;
          return builder;
        },
        limit(n: number) {
          let data = table === 'master_products' ? [...rows] : [];
          if (gtKey) {
            const [col, val] = gtKey;
            data = data.filter(r => String(r[col] ?? '') > val);
          }
          data.sort((a, b) => String(a[orderKey] ?? '').localeCompare(String(b[orderKey] ?? '')));
          return Promise.resolve({ data: structuredClone(data.slice(0, n)), error: null });
        },
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        update: () => builder,
        insert(next: Record<string, unknown>) {
          insertPayload = next;
          return builder;
        },
        then<T>(resolve: (value: { data: unknown; error: null }) => T) {
          if (insertPayload) {
            rows.push({ id: `new-${rows.length + 1}`, ...structuredClone(insertPayload) });
            inserts.push(insertPayload);
            return Promise.resolve({ data: null, error: null }).then(resolve);
          }
          const data = table === 'categories' ? [{ id: 'cat-1', slug: 'smartphones' }] : [];
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  const deps = {
    enricher: { isConfigured: () => false },
    matcher: {
      enrichMasterProductById: async (): Promise<boolean> => {
        throw new Error('no AI enrichment in a scoped run');
      },
    },
  };
  const result = await runMasterSpecsBackfillWith(client, deps, {
    apply: true,
    only: keys,
    expect: keys.length,
    insertMissing: true,
  });
  assert.equal(result.catalogInserted, keys.length);
  assert.equal(result.catalogUpdated, 0);
  assert.deepEqual(inserts.map(i => i.model_key).sort(), [...keys].sort());
  for (const row of inserts) assert.equal(row.status, 'draft');
  assert.equal(await auditMasterSpecs(client), keys.length);
});
