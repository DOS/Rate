/**
 * DOS/Rate#2044: Wave 2 sourced smartphone seeds (`flagship-seed-sourced-wave2-phones.ts`).
 * Fails on a spec group without an https source, a duplicate `model_key` or slug, a seed
 * that is not registered in `FLAGSHIP_DEVICES_TO_SEED` and `SOURCED_SEED_SETS`, a value the
 * normalized forms of the other seeds reject (Bluetooth profiles after the version, cellular
 * text on a seed that says it has no 5G, template CE/FCC lists), and an alias that the
 * normalizer does not key back to the seed's `model_key`. `WAVE2_PHONES_FILE=<abs path>`
 * audits one draft file instead of the registered one (research checks); the registration
 * and whole-catalog uniqueness tests are skipped in that mode.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  REQUIRED_10_SPEC_GROUPS,
  auditMasterSpecs,
  hasSingleRearCamera,
  runMasterSpecsBackfillWith,
  statesRearCamera,
} from '../jobs/backfill-specs.js';
import { bluetoothVersionOnly } from '../spec-bluetooth.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

const draftFile = process.env.WAVE2_PHONES_FILE?.trim();

async function wave2Seeds(): Promise<FlagshipDeviceSeed[]> {
  const mod = (await import(draftFile ?? '../flagship-seed-sourced-wave2-phones.js')) as Record<
    string,
    unknown
  >;
  const seeds: FlagshipDeviceSeed[] = [];
  for (const value of Object.values(mod)) {
    if (Array.isArray(value)) seeds.push(...(value as FlagshipDeviceSeed[]));
  }
  return seeds;
}

const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 9_000_000,
    priceMax: 9_000_000,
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

test('the wave 2 seed file exists and exports seeds', async () => {
  assert.ok((await wave2Seeds()).length > 0);
});

const EXPECTED_KEYS = [
  'apple:iphone-17-pro-max:1024gb',
  'apple:iphone-17-pro-max:2048gb',
  'apple:iphone-17-pro:1024gb',
  'apple:iphone-17-pro:512gb',
  'apple:iphone-17:512gb',
  'apple:iphone-air:512gb',
  'honor:600:256gb',
  'honor:600s:128gb',
  'honor:x8d:128gb',
  'honor:x9d:256gb',
  'oppo:a7-pro:256gb',
  'oppo:reno16-f:256gb',
  'samsung:galaxy-a07s:64gb',
  'samsung:galaxy-s25-fe:128gb',
  'samsung:galaxy-s26-fe:128gb',
  'samsung:galaxy-s26-plus:256gb',
  'samsung:galaxy-z-flip8:256gb',
  'samsung:galaxy-z-fold7:256gb',
  'xiaomi:redmi-a7:64gb',
  'xiaomi:redmi-note-17-pro:256gb',
];

// Census keys on 2+ chains that this wave does not seed, with the reason. They stay candidates
// for a later wave; the test pins that none of them slipped in without a source.
const NOT_SEEDED_KEYS = [
  'samsung:galaxy-a18:128gb', // 4G and 5G A18 share the key; the Vietnamese SM-A185G chipset is not stated by any page
  'oppo:a6c:unknown', // census key has no storage (the listing title writes 4GB+128GB), so the key cannot be matched to one variant
  'khac:nubia-v80-max:128gb', // unknown brand in the census key (khac), no master brand to seed under
];

test('the wave 2 seed set is exactly the expected keys, and no left-over key is seeded', async () => {
  if (draftFile) return;
  const keys = (await wave2Seeds()).map(s => s.model_key);
  assert.deepEqual([...keys].sort(), [...EXPECTED_KEYS].sort());
  assert.ok(keys.length <= 20, 'DOS/Rate#2044 caps a wave at 20 models');
  for (const key of NOT_SEEDED_KEYS) assert.ok(!keys.includes(key), key);
});

test('every wave 2 seed parses, fills all 10 groups and cites each group with an https URL', async () => {
  for (const seed of await wave2Seeds()) {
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

test('columns, specs and key specs agree; no synthetic, price or image data', async () => {
  for (const seed of await wave2Seeds()) {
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
    assert.deepEqual(seed.images, [], `${where}: no licensed picture yet`);
    assert.equal(seed.retract_spec_fields, undefined, where);
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
    assert.equal(s.availability?.prices_msrp, undefined, `${where}: a price is not a spec`);
    assert.ok(statesRearCamera(s.camera), `${where}: no rear camera stated`);
    assert.equal(s.camera?.front_camera !== undefined, true, `${where}: no front camera`);
    assert.ok(seed.key_specs.screen && seed.key_specs.chip, where);
    assert.ok(seed.key_specs.camera && seed.key_specs.battery, where);
    if (/^\s*single\b/i.test(s.camera?.rear_setup ?? '')) {
      assert.equal(hasSingleRearCamera(s.camera), true, where);
    }
  }
});

test('field-path sources point at a value the seed states', async () => {
  for (const seed of await wave2Seeds()) {
    for (const path of Object.keys(seed.sources ?? {})) {
      const [group, field] = path.split('.') as [string, string | undefined];
      const groupValue = (seed.specifications as Record<string, Record<string, unknown>>)[group];
      assert.ok(groupValue, `${seed.model_key}: source path ${path} names no spec group`);
      if (field) {
        assert.ok(
          Object.keys(groupValue).some(key => key === field || field.startsWith(`${key}.`)),
          `${seed.model_key}: source path ${path} names a field the seed does not state`
        );
      }
    }
  }
});

test('Bluetooth is a version only, and no value is a known template', async () => {
  for (const seed of await wave2Seeds()) {
    const bluetooth = seed.specifications.connectivity?.bluetooth;
    if (typeof bluetooth === 'string') {
      assert.equal(bluetoothVersionOnly(bluetooth), bluetooth, seed.model_key);
      assert.match(bluetooth, /^\d+(?:\.\d+)?$/, seed.model_key);
    }
    const cert = seed.specifications.regulatory?.certifications;
    if (typeof cert === 'string') {
      assert.doesNotMatch(cert, /^CE, FCC, RoHS/, seed.model_key);
    }
    const text = JSON.stringify(seed.specifications);
    for (const template of ['Dual SIM (Nano-SIM + eSIM)', '2 Nano-SIM + eSIM', '5G, LTE-A']) {
      assert.ok(!text.includes(template), `${seed.model_key}: template ${template}`);
    }
    if (!seed.has_5g) {
      assert.equal(seed.specifications.cellular?.bands_5g, undefined, seed.model_key);
      assert.equal(seed.specifications.cellular?.data_speed?.includes('5G') ?? false, false);
    }
  }
});

test('names and aliases key exactly to the seed model_key as smartphones', async () => {
  for (const seed of await wave2Seeds()) {
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs at least 2 aliases`);
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      assert.equal(normalize(title).model_key, seed.model_key, title);
      assert.equal(detectCategorySlug(title), 'smartphones', title);
    }
  }
});

test('model_key and slug are unique across the whole seed list; seeds are registered', async () => {
  if (draftFile) return;
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  const catalogKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  const sourcedKeys = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const seed of await wave2Seeds()) {
    assert.ok(
      catalogKeys.has(seed.model_key),
      `${seed.model_key}: not in FLAGSHIP_DEVICES_TO_SEED`
    );
    assert.ok(sourcedKeys.has(seed.model_key), `${seed.model_key}: not in SOURCED_SEED_SETS`);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
  }
});

test('a scoped --insert-missing run inserts every wave 2 seed as a draft that passes the audit', async () => {
  if (draftFile) return;
  const seeds = await wave2Seeds();
  const keys = seeds.map(s => s.model_key);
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
