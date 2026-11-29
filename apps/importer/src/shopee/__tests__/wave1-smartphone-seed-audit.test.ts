/**
 * DOS/Rate#1993: Wave 1 sourced smartphone seeds (`flagship-seed-sourced-wave1-*.ts`).
 * Fails on a spec group without an https source, a duplicate `model_key` or slug, a seed
 * that is not registered in `SOURCED_SEED_SETS`, a value the normalized forms of the other
 * seeds reject (Bluetooth profiles after the version, cellular text on a seed that says it
 * has no 5G, template CE/FCC lists), and an alias that the normalizer does not key back to
 * the seed's `model_key`. `WAVE1_ONLY=<file name>` limits the run to one seed file (research
 * checks); the registration and uniqueness tests always cover the whole catalog.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const dir = fileURLToPath(new URL('..', import.meta.url));
const only = process.env.WAVE1_ONLY?.trim();
const files = fs
  .readdirSync(dir)
  .filter(f =>
    /^flagship-seed-sourced-wave1-(apple|samsung-a|samsung-flagship|xiaomi|oppo)\.ts$/.test(f)
  )
  .filter(f => !only || f === only)
  .sort();

async function wave1Seeds(): Promise<FlagshipDeviceSeed[]> {
  const seeds: FlagshipDeviceSeed[] = [];
  for (const file of files) {
    const mod = (await import(`../${file.replace(/\.ts$/, '.js')}`)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      if (Array.isArray(value)) seeds.push(...(value as FlagshipDeviceSeed[]));
    }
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

test('the wave 1 seed files exist and export seeds', async () => {
  assert.ok(files.length > 0, 'no flagship-seed-sourced-wave1-*.ts file');
  const seeds = await wave1Seeds();
  assert.ok(seeds.length > 0);
});

const EXPECTED_KEYS = [
  'apple:iphone-17-pro-max:256gb',
  'apple:iphone-17-pro-max:512gb',
  'apple:iphone-17-pro:256gb',
  'apple:iphone-17:256gb',
  'apple:iphone-air:256gb',
  'apple:iphone-duo:256gb',
  'apple:iphone-duo:512gb',
  'samsung:galaxy-a57:128gb',
  'samsung:galaxy-a37:128gb',
  'samsung:galaxy-a27:128gb',
  'samsung:galaxy-a08:64gb',
  'samsung:galaxy-s25-ultra:256gb',
  'samsung:galaxy-s26:256gb',
  'samsung:galaxy-z-fold8-ultra:256gb',
  'samsung:galaxy-z-fold8:256gb',
  'xiaomi:18-pro:512gb',
  'xiaomi:redmi-note-17-pro-max:512gb',
  'oppo:find-x10-pro-max:512gb',
  'oppo:find-x10:256gb',
  'oppo:find-x9s:256gb',
];

// Census keys that span a 4G and a 5G phone (or whose chipset no Vietnamese page states) are
// not seeded: one seed would be wrong for part of their listings.
const NOT_SEEDED_KEYS = [
  'samsung:galaxy-a17:128gb',
  'samsung:galaxy-a07:128gb',
  'samsung:galaxy-a18:128gb',
  'xiaomi:redmi-note-17:128gb',
  'xiaomi:redmi-note-15:128gb',
  'xiaomi:redmi-17:128gb',
  'xiaomi:redmi-17:256gb',
  'honor:x7d:128gb',
];

test('the wave 1 seed set is exactly the expected keys, and no ambiguous key is seeded', async () => {
  if (only) return;
  const keys = (await wave1Seeds()).map(s => s.model_key);
  assert.deepEqual([...keys].sort(), [...EXPECTED_KEYS].sort());
  for (const key of NOT_SEEDED_KEYS) assert.ok(!keys.includes(key), key);
});

test('every wave 1 seed parses, fills all 10 groups and cites each group with an https URL', async () => {
  for (const seed of await wave1Seeds()) {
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
  for (const seed of await wave1Seeds()) {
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
  for (const seed of await wave1Seeds()) {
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
  for (const seed of await wave1Seeds()) {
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
  for (const seed of await wave1Seeds()) {
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs at least 2 aliases`);
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      assert.equal(normalize(title).model_key, seed.model_key, title);
      assert.equal(detectCategorySlug(title), 'smartphones', title);
    }
  }
});

test('model_key and slug are unique across the whole seed list; seeds are registered', async () => {
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  const catalogKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  const sourcedKeys = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const seed of await wave1Seeds()) {
    assert.ok(
      catalogKeys.has(seed.model_key),
      `${seed.model_key}: not in FLAGSHIP_DEVICES_TO_SEED`
    );
    assert.ok(sourcedKeys.has(seed.model_key), `${seed.model_key}: not in SOURCED_SEED_SETS`);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
  }
});

test('a scoped --insert-missing run inserts every wave 1 seed as a draft that passes the audit', async () => {
  const seeds = await wave1Seeds();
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
