/**
 * DOS/Rate#2609: the four seeds that the DOS-Me M0 re-key moved follow the Production keys, so a
 * seed run fills the existing master and never creates a second one under the old key. The
 * eight listings that state no storage stay their own draft masters: no seed maps to them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { UPSTREAM_2026_ARENA_REFERENCE_URLS } from '../arena-spec-syncer.js';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { runMasterSpecsBackfillWith, type BackfillSpecsDeps } from '../jobs/backfill-specs.js';
import type { RateSupabaseClient } from '../types.js';

/** The Production (M0) keys and slugs of the four, as DOS/Rate#2607 found them. */
const M0_KEYS: ReadonlyArray<{ oldKey: string; key: string; slug: string; itemKey: string }> = [
  {
    oldKey: 'apple:airpods-pro-2-usbc:64gb',
    key: 'apple:airpods-pro-2:unknown',
    slug: 'apple-airpods-pro-2-usb-c',
    itemKey: 'apple:airpods-pro-2',
  },
  {
    oldKey: 'sony:wf-1000xm5:64gb',
    key: 'sony:wf-1000xm5:unknown',
    slug: 'sony-wf-1000xm5',
    itemKey: 'sony:wf-1000xm5',
  },
  {
    oldKey: 'sony:wf-1000xm6:standard',
    key: 'sony:wf-1000xm6:unknown',
    slug: 'sony-wf-1000xm6',
    itemKey: 'sony:wf-1000xm6',
  },
  {
    oldKey: 'apple:watch-ultra-3-49mm:64gb',
    key: 'apple:watch-ultra-3:64gb',
    slug: 'apple-watch-ultra-3-49mm-64gb',
    itemKey: 'apple:watch-ultra-3',
  },
];

/** The eight storage-less masters: stay separate, never a seed variant. */
const UNKNOWN_STORAGE_KEYS = [
  'apple:iphone-duo:unknown',
  'apple:ipad-air-m4-11:unknown',
  'apple:ipad-air-m4-13:unknown',
  'samsung:galaxy-tab-a11:unknown',
  'apple:macbook-air-m5-13:unknown',
  'apple:macbook-pro-m5-max-14:unknown',
  'apple:macbook-pro-m5-max-16:unknown',
  'oppo:a7-pro:unknown',
];

interface Op {
  table: string;
  op: 'select' | 'update' | 'insert';
  filters: Array<[string, unknown]>;
  payload?: Record<string, unknown>;
}

/** A rate-scoped client with the given masters (by model_key and slug); records every write. */
function mockClient(masters: Record<string, { id: string; slug: string }>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const op: Op = { table, op: 'select', filters: [] };
      ops.push(op);
      const builder = {
        select() {
          return builder;
        },
        eq(column: string, value: unknown) {
          op.filters.push([column, value]);
          return builder;
        },
        gt() {
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return Promise.resolve({ data: [], error: null });
        },
        maybeSingle() {
          const key = op.filters.find(([c]) => c === 'model_key')?.[1];
          const slug = op.filters.find(([c]) => c === 'slug')?.[1];
          const row =
            table !== 'master_products'
              ? undefined
              : typeof key === 'string'
                ? masters[key]
                : Object.values(masters).find(m => m.slug === slug);
          return Promise.resolve({
            data: row ? { ...row, specifications: {}, key_specs: {} } : null,
            error: null,
          });
        },
        update(payload: Record<string, unknown>) {
          op.op = 'update';
          op.payload = payload;
          return builder;
        },
        insert(payload: Record<string, unknown>) {
          op.op = 'insert';
          op.payload = payload;
          return builder;
        },
        then<T>(resolve: (value: { data: unknown; error: null }) => T) {
          const data =
            op.op === 'select' && table === 'categories'
              ? [
                  { id: 'cat-earbuds', slug: 'earbuds' },
                  { id: 'cat-watch', slug: 'smartwatches' },
                ]
              : null;
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return builder;
    },
  };
  return {
    client: client as unknown as RateSupabaseClient,
    writes: () => ops.filter(o => o.op !== 'select'),
  };
}

const deps: BackfillSpecsDeps = {
  enricher: { isConfigured: () => false },
  matcher: { enrichMasterProductById: async () => true },
};

const productionMasters = () =>
  Object.fromEntries(M0_KEYS.map((k, i) => [k.key, { id: `master-${i}`, slug: k.slug }]));

test('the four seeds carry the Production (M0) keys and slugs', () => {
  for (const { oldKey, key, slug } of M0_KEYS) {
    const seed = FLAGSHIP_DEVICES_TO_SEED.find(s => s.model_key === key);
    assert.ok(seed, `${key} has a seed`);
    assert.equal(seed.slug, slug, `${key}: the slug stays`);
    assert.equal(
      FLAGSHIP_DEVICES_TO_SEED.some(s => s.model_key === oldKey),
      false,
      `${oldKey} is no seed key any more`
    );
    assert.equal(
      UPSTREAM_2026_ARENA_REFERENCE_URLS.some(r => r.model_key === oldKey),
      false,
      `${oldKey} is no arena reference key any more`
    );
  }
});

test('each of the four seeds is the variant of the Production Item', () => {
  const items = new Map(flagshipSeedsByItem().map(i => [i.itemKey, i]));
  for (const { key, itemKey } of M0_KEYS) {
    const item = items.get(itemKey);
    assert.ok(item, `${itemKey} is a seed Item`);
    assert.deepEqual(
      item.variants.map(v => v.model_key),
      [key],
      `${itemKey}: one variant, the M0 key`
    );
  }
});

test('a seed run creates no second master for the four: it updates the Production masters', async () => {
  const only = M0_KEYS.map(k => k.key);
  // Unscoped, as a routine seed run: the four masters exist, so each is a plain update.
  const plain = mockClient(productionMasters());
  const result = await runMasterSpecsBackfillWith(plain.client, deps, { apply: true });
  assert.equal(result.catalogInserted, 0);
  assert.equal(plain.writes().filter(w => w.op === 'insert').length, 0);
  const updatedIds = new Set(
    plain
      .writes()
      .filter(w => w.op === 'update')
      .map(w => w.filters.find(([c]) => c === 'id')?.[1])
  );
  for (let i = 0; i < M0_KEYS.length; i++) {
    assert.ok(updatedIds.has(`master-${i}`), `${M0_KEYS[i]!.key}: its master is updated`);
  }

  // Scoped to the four with --insert-missing: still no insert, four updates.
  const named = mockClient(productionMasters());
  const scoped = await runMasterSpecsBackfillWith(named.client, deps, {
    apply: true,
    only,
    insertMissing: true,
    expect: 4,
    expectInserts: 0,
  });
  assert.equal(scoped.catalogInserted, 0);
  assert.equal(scoped.catalogUpdated, 4);
  assert.deepEqual(
    named.writes().map(w => w.op),
    ['update', 'update', 'update', 'update']
  );
});

test('the storage-less masters stay separate: no seed carries their keys', () => {
  const seedKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const key of UNKNOWN_STORAGE_KEYS) {
    assert.equal(seedKeys.has(key), false, `${key} is not a seed key`);
  }
});
