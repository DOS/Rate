/**
 * DOS/Rate#4676: deterministic unit tests for the guarded set-free-place-photos job.
 * Covers CLI arg validation, dry-run default, --category / --only / --limit filtering,
 * --expect mismatch abort, snapshot verification, and --revert restoration.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPlacePhotoSnapshot,
  createNetworkPlacePhotoDeps,
  createSupabasePlacePhotoStore,
  formatPlacePhotoPlan,
  parseCommonsPages,
  parsePlacePhotoArgs,
  parsePlacePhotoSnapshot,
  placePhotoPinHint,
  runPlacePhotoRevert,
  runPlacePhotos,
  type PlaceItemRow,
  type PlaceMasterRow,
  type PlacePhotoSnapshot,
  type PlacePhotoStore,
  type PlacePhotoWrite,
} from '../jobs/set-free-place-photos.js';
import { MAX_PHOTO_BYTES, judgePlacePhoto } from '../place-photo-picker.js';
import type { RateSupabaseClient } from '../types.js';

function makePlace(
  overrides: Partial<PlaceMasterRow> & { id: string; slug: string; name: string }
): PlaceMasterRow {
  return {
    model_key: `place:${overrides.slug}:standard`,
    category_id: 'cat-hotels',
    category_slug: 'hotels',
    item_id: `item-${overrides.id}`,
    images: [],
    thumbnail: null,
    metadata: {},
    updated_at: '2026-12-23T00:00:00.000Z',
    website: null,
    province_code: 'hcm',
    address: '141 Nguyen Hue, Ho Chi Minh City',
    geo_lat: 10.775,
    geo_lng: 106.701,
    ...overrides,
  };
}

interface MemoryStoreState {
  places: Map<string, PlaceMasterRow>;
  items: Map<string, PlaceItemRow>;
  writeCalls: number;
  restoreCalls: number;
}

function createMemoryStore(
  initialPlaces: readonly PlaceMasterRow[],
  initialItems: readonly PlaceItemRow[] = []
): { store: PlacePhotoStore; state: MemoryStoreState } {
  const state: MemoryStoreState = {
    places: new Map(
      initialPlaces.map(p => [p.id, { ...p, images: [...p.images], metadata: { ...p.metadata } }])
    ),
    items: new Map(initialItems.map(i => [i.id, { ...i, images: [...i.images] }])),
    writeCalls: 0,
    restoreCalls: 0,
  };
  const store: PlacePhotoStore = {
    async listPlaces(categorySlug?: string) {
      const all = [...state.places.values()];
      if (categorySlug === undefined) return all;
      const filtered = all.filter(p => p.category_slug === categorySlug);
      if (filtered.length === 0 && !all.some(p => p.category_slug === categorySlug)) {
        throw new Error(`--category names no category: ${categorySlug}`);
      }
      return filtered;
    },
    async listItems(ids) {
      const out = new Map<string, PlaceItemRow>();
      for (const id of ids) {
        const row = state.items.get(id);
        if (row) out.set(id, { ...row, images: [...row.images] });
      }
      return out;
    },
    async writePhoto(w: PlacePhotoWrite) {
      state.writeCalls += 1;
      const cur = state.places.get(w.masterId);
      if (!cur || cur.updated_at !== w.previous.master.updated_at || cur.thumbnail !== null) {
        return { master: 0, item: 0 };
      }
      state.places.set(w.masterId, {
        ...cur,
        images: [w.photoUrl],
        thumbnail: w.photoUrl,
        metadata: { ...cur.metadata, image_source: w.imageSource },
        updated_at: '2026-12-23T01:00:00.000Z',
      });
      let itemChanged = 0;
      if (w.itemId) {
        const curItem = state.items.get(w.itemId);
        if (curItem && !curItem.thumbnail && curItem.images.every(x => x.trim() === '')) {
          state.items.set(w.itemId, { ...curItem, images: [w.photoUrl], thumbnail: w.photoUrl });
          itemChanged = 1;
        }
      }
      return { master: 1, item: itemChanged };
    },
    async restorePhoto(w: PlacePhotoWrite) {
      state.restoreCalls += 1;
      const cur = state.places.get(w.masterId);
      const src = cur?.metadata.image_source as Record<string, unknown> | undefined;
      if (
        !cur ||
        cur.thumbnail !== w.photoUrl ||
        src?.kind !== 'free_place_photo' ||
        src?.url !== w.photoUrl
      ) {
        return { master: 0, item: 0 };
      }
      const nextMeta = { ...cur.metadata };
      if ('image_source' in w.previous.master.metadata) {
        nextMeta.image_source = w.previous.master.metadata.image_source;
      } else {
        delete nextMeta.image_source;
      }
      state.places.set(w.masterId, {
        ...cur,
        images: [...w.previous.master.images],
        thumbnail: w.previous.master.thumbnail,
        metadata: nextMeta,
        updated_at: '2026-12-23T02:00:00.000Z',
      });
      let itemChanged = 0;
      if (w.itemId && w.previous.item) {
        const curItem = state.items.get(w.itemId);
        if (curItem && curItem.thumbnail === w.photoUrl) {
          state.items.set(w.itemId, {
            ...curItem,
            images: [...w.previous.item.images],
            thumbnail: w.previous.item.thumbnail,
          });
          itemChanged = 1;
        }
      }
      return { master: 1, item: itemChanged };
    },
  };
  return { store, state };
}

test('#4676 parsePlacePhotoArgs: validates dry-run, --apply/--expect, --category, --limit, --only, and --revert', () => {
  assert.deepEqual(parsePlacePhotoArgs([]), { apply: false });
  assert.deepEqual(parsePlacePhotoArgs(['--category', 'hotels', '--limit', '25']), {
    apply: false,
    category: 'hotels',
    limit: 25,
  });
  assert.deepEqual(
    parsePlacePhotoArgs(['--apply', '--expect', '3', '--only', 'rex-hotel,majestic-hotel']),
    { apply: true, expect: 3, only: ['rex-hotel', 'majestic-hotel'] }
  );
  assert.deepEqual(parsePlacePhotoArgs(['--revert', '/tmp/snap.json']), {
    apply: false,
    revert: '/tmp/snap.json',
  });

  assert.throws(() => parsePlacePhotoArgs(['--apply']), /--apply needs --expect/);
  assert.throws(() => parsePlacePhotoArgs(['--expect', '2']), /--expect only goes with --apply/);
  assert.throws(() => parsePlacePhotoArgs(['--limit', '0']), /positive integer/);
  assert.throws(() => parsePlacePhotoArgs(['--category', 'bad slug!']), /valid category slug/);
  assert.throws(
    () => parsePlacePhotoArgs(['--revert', 'a.json', '--category', 'hotels']),
    /no --category/
  );
  assert.throws(() => parsePlacePhotoArgs(['--revert', 'a.json', '--only', 'a']), /no --only/);
  assert.throws(
    () => parsePlacePhotoArgs(['--apply', '--expect', '1', '--report-json', 'out.json']),
    /dry run/
  );
  assert.throws(() => parsePlacePhotoArgs(['--unknown']), /unknown or malformed/);
});

test('#4676 dry-run default: plans photos, leaves existing pictures untouched, and writes nothing', async () => {
  const p1 = makePlace({
    id: 'm1',
    slug: 'rex-hotel',
    name: 'Rex Hotel Saigon',
    website: 'https://rexhotelsaigon.com',
  });
  const p2 = makePlace({
    id: 'm2',
    slug: 'already-has-photo',
    name: 'Existing Photo Hotel',
    thumbnail: 'https://existing.vn/photo.jpg',
    images: ['https://existing.vn/photo.jpg'],
  });
  const p3 = makePlace({ id: 'm3', slug: 'no-match-hotel', name: 'No Match Hotel' });
  const { store, state } = createMemoryStore(
    [p1, p2, p3],
    [
      { id: 'item-m1', images: [], thumbnail: null },
      {
        id: 'item-m2',
        images: ['https://existing.vn/photo.jpg'],
        thumbnail: 'https://existing.vn/photo.jpg',
      },
    ]
  );

  let snapshotCalled = false;
  const result = await runPlacePhotos(store, parsePlacePhotoArgs(['--category', 'hotels']), {
    resolvePhoto: async place => {
      if (place.slug === 'rex-hotel') {
        return {
          photo: {
            url: 'https://rexhotelsaigon.com/media/facade.jpg',
            source: 'official_og_image',
            format: 'jpeg',
            width: 1200,
            height: 800,
            sameSite: true,
            pageUrl: 'https://rexhotelsaigon.com/',
          },
          rejected: [],
          candidates: 1,
        };
      }
      return { photo: null, rejected: [], candidates: 0 };
    },
    writeSnapshot: async () => {
      snapshotCalled = true;
      return '/tmp/unused.json';
    },
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.written, 0);
  assert.equal(result.plan.writes.length, 1);
  assert.equal(result.plan.hasImageCount, 1);
  assert.equal(result.plan.noPhotoCount, 1);
  assert.equal(state.writeCalls, 0);
  assert.equal(snapshotCalled, false);
  assert.equal(placePhotoPinHint(result.plan), '--only rex-hotel');
  assert.match(formatPlacePhotoPlan(result.plan), /masters to change: 1/);
});

test('#4676 --expect mismatch aborts before snapshot or any write', async () => {
  const p1 = makePlace({ id: 'm1', slug: 'rex-hotel', name: 'Rex Hotel Saigon' });
  const { store, state } = createMemoryStore([p1]);
  let snapshotCalled = false;

  await assert.rejects(
    () =>
      runPlacePhotos(store, parsePlacePhotoArgs(['--apply', '--expect', '2']), {
        resolvePhoto: async () => ({
          photo: {
            url: 'https://rexhotelsaigon.com/media/facade.jpg',
            source: 'official_og_image',
            format: 'jpeg',
            width: 1200,
            height: 800,
            sameSite: true,
          },
          rejected: [],
          candidates: 1,
        }),
        writeSnapshot: async () => {
          snapshotCalled = true;
          return '/tmp/snap.json';
        },
      }),
    /--expect 2 does not match the plan \(1 master\(s\)\): nothing written/
  );

  assert.equal(snapshotCalled, false);
  assert.equal(state.writeCalls, 0);
});

test('#4676 --apply writes snapshot first, updates master + item, and --revert restores them cleanly', async () => {
  const p1 = makePlace({ id: 'm1', slug: 'majestic-saigon', name: 'Hotel Majestic Saigon' });
  const p2 = makePlace({ id: 'm2', slug: 'caravelle-saigon', name: 'Caravelle Saigon' });
  const { store, state } = createMemoryStore(
    [p1, p2],
    [
      { id: 'item-m1', images: [], thumbnail: null },
      { id: 'item-m2', images: [], thumbnail: null },
    ]
  );

  let savedSnapshot: PlacePhotoSnapshot | null = null;
  const applyResult = await runPlacePhotos(
    store,
    parsePlacePhotoArgs(['--apply', '--expect', '2']),
    {
      resolvePhoto: async place => {
        if (place.slug === 'majestic-saigon') {
          return {
            photo: {
              url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Majestic.jpg/1200px-Majestic.jpg',
              source: 'wikimedia_commons_geosearch',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: false,
              commons: {
                fileTitle: 'File:Majestic.jpg',
                pageUrl: 'https://commons.wikimedia.org/wiki/File:Majestic.jpg',
                license: 'CC BY-SA 4.0',
                licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0',
                author: 'Minh Nguyen',
                credit: 'Own work',
                distanceMeters: 80,
              },
            },
            rejected: [],
            candidates: 1,
          };
        }
        return {
          photo: {
            url: 'https://caravellehotel.com/hero.jpg',
            source: 'official_og_image',
            format: 'jpeg',
            width: 1200,
            height: 630,
            sameSite: true,
            pageUrl: 'https://caravellehotel.com/',
          },
          rejected: [],
          candidates: 1,
        };
      },
      writeSnapshot: async snap => {
        savedSnapshot = parsePlacePhotoSnapshot(JSON.parse(JSON.stringify(snap)));
        return '/tmp/set-free-place-photos-test.json';
      },
    }
  );

  assert.equal(applyResult.dryRun, false);
  assert.equal(applyResult.written, 2);
  assert.equal(applyResult.snapshotPath, '/tmp/set-free-place-photos-test.json');
  assert.ok(savedSnapshot);

  const m1After = state.places.get('m1')!;
  assert.equal(
    m1After.thumbnail,
    'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Majestic.jpg/1200px-Majestic.jpg'
  );
  assert.equal((m1After.metadata.image_source as Record<string, unknown>).kind, 'free_place_photo');
  assert.equal((m1After.metadata.image_source as Record<string, unknown>).license, 'CC BY-SA 4.0');
  assert.equal(state.items.get('item-m1')?.thumbnail, m1After.thumbnail);

  // Revert dry-run writes nothing
  const dryRevert = await runPlacePhotoRevert(
    store,
    savedSnapshot!,
    parsePlacePhotoArgs(['--revert', '/tmp/set-free-place-photos-test.json'])
  );
  assert.equal(dryRevert.dryRun, true);
  assert.equal(dryRevert.restored, 0);
  assert.equal(state.restoreCalls, 0);

  // Simulate m2 being edited externally before revert: revert must skip m2 and restore m1
  const m2Current = state.places.get('m2')!;
  state.places.set('m2', { ...m2Current, thumbnail: 'https://manual-override.vn/custom.jpg' });

  const applyRevert = await runPlacePhotoRevert(
    store,
    savedSnapshot!,
    parsePlacePhotoArgs([
      '--revert',
      '/tmp/set-free-place-photos-test.json',
      '--apply',
      '--expect',
      '2',
    ])
  );
  assert.equal(applyRevert.dryRun, false);
  assert.equal(applyRevert.restored, 1);
  assert.equal(applyRevert.skipped.length, 1);
  assert.equal(state.places.get('m1')?.thumbnail, null);
  assert.deepEqual(state.places.get('m1')?.images, []);
  assert.equal('image_source' in state.places.get('m1')!.metadata, false);
  assert.equal(state.items.get('item-m1')?.thumbnail, null);
  assert.equal(state.places.get('m2')?.thumbnail, 'https://manual-override.vn/custom.jpg');
});

test('#4676 parsePlacePhotoSnapshot: rejects doctored non-https URLs', () => {
  const validPlan = {
    writes: [
      {
        masterId: 'm1',
        itemId: null,
        slug: 'rex',
        modelKey: 'place:rex:standard',
        name: 'Rex',
        categorySlug: 'hotels',
        photoUrl: 'https://rex.vn/hero.jpg',
        source: 'official_og_image' as const,
        imageSource: { kind: 'free_place_photo', url: 'https://rex.vn/hero.jpg' },
        previous: {
          master: { images: [], thumbnail: null, metadata: {}, updated_at: '2026-12-23T00:00:00Z' },
          item: null,
        },
      },
    ],
    reports: [],
    totalPlaces: 1,
    hasImageCount: 0,
    evaluatedCount: 1,
    noPhotoCount: 0,
    bySource: {
      official_og_image: 1,
      official_twitter_image: 0,
      official_jsonld: 0,
      wikimedia_commons_geosearch: 0,
      wikimedia_commons_search: 0,
    },
  };
  const snap = buildPlacePhotoSnapshot(validPlan);
  assert.equal(parsePlacePhotoSnapshot(snap).writes.length, 1);

  const doctored = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
  (
    (doctored.writes as Array<Record<string, unknown>>)[0]!.previous as {
      master: Record<string, unknown>;
    }
  ).master.thumbnail = 'javascript:alert(1)';
  assert.throws(() => parsePlacePhotoSnapshot(doctored), /must be an https URL/);
});

test('#4676 createNetworkPlacePhotoDeps honors MAX_PHOTO_BYTES cap and parseCommonsPages preserves search relevance order', async () => {
  let seenMaxBytes = 0;
  const oversized = new Uint8Array(MAX_PHOTO_BYTES);
  oversized.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 3, 32, 4, 176, 3, 1, 0x22, 0]);
  const deps = createNetworkPlacePhotoDeps({
    fetchBodyImpl: async (url, options) => {
      seenMaxBytes = options.maxBytes;
      return { url, status: 200, contentType: 'image/jpeg', bytes: oversized };
    },
  });
  const fetched = await deps.fetchImage('https://hotel.vn/huge-photo.jpg');
  assert.equal(seenMaxBytes, MAX_PHOTO_BYTES);
  assert.ok(fetched);
  assert.deepEqual(judgePlacePhoto(fetched), { ok: false, reason: 'too-large' });

  const pages = parseCommonsPages({
    query: {
      pages: {
        '10': {
          pageid: 10,
          index: 3,
          title: 'File:Third_Match.jpg',
          imageinfo: [
            {
              url: 'https://upload.wikimedia.org/3.jpg',
              width: 800,
              height: 600,
              mime: 'image/jpeg',
            },
          ],
        },
        '500': {
          pageid: 500,
          index: 1,
          title: 'File:Best_Match.jpg',
          imageinfo: [
            {
              url: 'https://upload.wikimedia.org/1.jpg',
              width: 800,
              height: 600,
              mime: 'image/jpeg',
            },
          ],
        },
        '200': {
          pageid: 200,
          index: 2,
          title: 'File:Second_Match.jpg',
          imageinfo: [
            {
              url: 'https://upload.wikimedia.org/2.jpg',
              width: 800,
              height: 600,
              mime: 'image/jpeg',
            },
          ],
        },
      },
    },
  });
  assert.deepEqual(
    pages.map(p => p.title),
    ['File:Best_Match.jpg', 'File:Second_Match.jpg', 'File:Third_Match.jpg']
  );
});

interface FakeTableRow {
  id: string;
  [key: string]: unknown;
}

interface FakeSupabaseHooks {
  readonly onBeforeUpdate?: (
    table: string,
    attempt: number,
    patch: Record<string, unknown>
  ) => void;
  readonly selectError?: (table: string, attempt: number) => { message: string } | null | undefined;
  readonly updateError?: (
    table: string,
    attempt: number
  ) => { message: string; commitFirst?: boolean } | null | undefined;
}

function createFakeSupabaseClient(
  tables: {
    master_products: FakeTableRow[];
    items: FakeTableRow[];
  },
  hooks: FakeSupabaseHooks = {}
): { supabase: RateSupabaseClient; ops: string[] } {
  const ops: string[] = [];
  const selectCounts = new Map<string, number>();
  const updateCounts = new Map<string, number>();

  const matchesFilters = (
    row: FakeTableRow,
    filters: Array<{ op: 'eq' | 'is'; col: string; val: unknown }>
  ): boolean => filters.every(f => (f.op === 'is' ? row[f.col] === f.val : row[f.col] === f.val));

  const supabase = {
    from(table: 'master_products' | 'items') {
      const rows = tables[table];
      return {
        select(_cols: string) {
          const filters: Array<{ op: 'eq' | 'is'; col: string; val: unknown }> = [];
          const chain = {
            eq(col: string, val: unknown) {
              filters.push({ op: 'eq', col, val });
              return chain;
            },
            is(col: string, val: unknown) {
              filters.push({ op: 'is', col, val });
              return chain;
            },
            async maybeSingle() {
              const attempt = (selectCounts.get(table) ?? 0) + 1;
              selectCounts.set(table, attempt);
              ops.push(`${table}.select`);
              const err = hooks.selectError?.(table, attempt);
              if (err) return { data: null, error: err };
              const found = rows.find(r => matchesFilters(r, filters));
              return { data: found ? structuredClone(found) : null, error: null };
            },
          };
          return chain;
        },
        update(patch: Record<string, unknown>) {
          const filters: Array<{ op: 'eq' | 'is'; col: string; val: unknown }> = [];
          const chain = {
            eq(col: string, val: unknown) {
              filters.push({ op: 'eq', col, val });
              return chain;
            },
            is(col: string, val: unknown) {
              filters.push({ op: 'is', col, val });
              return chain;
            },
            async select(_cols: string) {
              const attempt = (updateCounts.get(table) ?? 0) + 1;
              updateCounts.set(table, attempt);
              ops.push(`${table}.update#${attempt}`);
              hooks.onBeforeUpdate?.(table, attempt, patch);
              const err = hooks.updateError?.(table, attempt);
              if (err && !err.commitFirst) return { data: null, error: { message: err.message } };
              const matched: Array<{ id: string }> = [];
              for (const row of rows) {
                if (matchesFilters(row, filters)) {
                  Object.assign(row, structuredClone(patch));
                  matched.push({ id: row.id });
                }
              }
              if (err?.commitFirst) return { data: null, error: { message: err.message } };
              return { data: matched, error: null };
            },
          };
          return chain;
        },
      };
    },
  };

  return { supabase: supabase as unknown as RateSupabaseClient, ops };
}

function makeSampleWrite(overrides: Partial<PlacePhotoWrite> = {}): PlacePhotoWrite {
  const photoUrl = overrides.photoUrl ?? 'https://rexhotelsaigon.com/media/facade.jpg';
  return {
    masterId: 'm1',
    itemId: 'item-m1',
    slug: 'rex-hotel',
    modelKey: 'place:rex-hotel:standard',
    name: 'Rex Hotel Saigon',
    categorySlug: 'hotels',
    photoUrl,
    source: 'official_og_image',
    imageSource: {
      kind: 'free_place_photo',
      url: photoUrl,
      via: 'official_og_image',
      picked_at: '2026-12-23T01:00:00.000Z',
    },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

test('#4684 writePhoto updates linked item before master and succeeds cleanly', async () => {
  const write = makeSampleWrite();
  const tables = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables);
  const store = createSupabasePlacePhotoStore(supabase);

  const res = await store.writePhoto(write);
  assert.deepEqual(res, { master: 1, item: 1 });
  assert.deepEqual(ops, ['items.select', 'items.update#1', 'master_products.update#1']);
  assert.equal(tables.items[0]!.thumbnail, write.photoUrl);
  assert.equal(tables.master_products[0]!.thumbnail, write.photoUrl);
});

test('#4684 writePhoto rolls back item thumbnail when master CAS matches 0 rows', async () => {
  const write = makeSampleWrite();
  const tables = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:05:00.000Z', // changed since plan -> CAS miss
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables);
  const store = createSupabasePlacePhotoStore(supabase);

  const res = await store.writePhoto(write);
  assert.deepEqual(res, { master: 0, item: 0 });
  assert.deepEqual(ops, [
    'items.select',
    'items.update#1',
    'master_products.update#1',
    'items.update#2',
  ]);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.deepEqual(tables.items[0]!.images, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
});

test('#4684 writePhoto rolls back item thumbnail when master update errors', async () => {
  const write = makeSampleWrite();
  const tables = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables, {
    updateError: table => (table === 'master_products' ? { message: 'deadlock detected' } : null),
  });
  const store = createSupabasePlacePhotoStore(supabase);

  await assert.rejects(() => store.writePhoto(write), /write master_products: deadlock detected/);
  assert.deepEqual(ops, [
    'items.select',
    'items.update#1',
    'master_products.update#1',
    'master_products.select',
    'items.update#2',
  ]);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.deepEqual(tables.items[0]!.images, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
});

test('#4684 writePhoto keeps item in place when ambiguous master error actually committed', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables, {
    updateError: table =>
      table === 'master_products' ? { message: 'socket hang up', commitFirst: true } : null,
  });
  const store = createSupabasePlacePhotoStore(supabase);

  await assert.rejects(
    () => store.writePhoto(write),
    /post-error check shows master holds the job photo; item left in place/
  );
  assert.deepEqual(ops, [
    'items.select',
    'items.update#1',
    'master_products.update#1',
    'master_products.select',
  ]);
  assert.equal(tables.items[0]!.thumbnail, write.photoUrl);
  assert.equal(tables.master_products[0]!.thumbnail, write.photoUrl);
});

test('#4684 writePhoto leaves item in place when master error post-check read also fails', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables, {
    updateError: table => (table === 'master_products' ? { message: 'timeout' } : null),
    selectError: table => (table === 'master_products' ? { message: 'db unreachable' } : null),
  });
  const store = createSupabasePlacePhotoStore(supabase);

  await assert.rejects(
    () => store.writePhoto(write),
    /master state unknown because post-error read failed: db unreachable; item left in place/
  );
  assert.deepEqual(ops, [
    'items.select',
    'items.update#1',
    'master_products.update#1',
    'master_products.select',
  ]);
  assert.equal(tables.items[0]!.thumbnail, write.photoUrl);
});

test('#4684 writePhoto leaves master untouched when item update errors', async () => {
  const write = makeSampleWrite();
  const tables = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables, {
    updateError: table => (table === 'items' ? { message: 'connection reset' } : null),
  });
  const store = createSupabasePlacePhotoStore(supabase);

  await assert.rejects(() => store.writePhoto(write), /write items: connection reset/);
  assert.deepEqual(ops, ['items.select', 'items.update#1']);
  assert.equal(tables.master_products[0]!.thumbnail, null);
});

test('#4684 restorePhoto retries master CAS cleanly after a concurrent updated_at bump', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [write.photoUrl],
        thumbnail: write.photoUrl,
        metadata: { existing: true, image_source: write.imageSource },
        updated_at: '2026-12-23T01:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [write.photoUrl], thumbnail: write.photoUrl }],
  };
  const { supabase, ops } = createFakeSupabaseClient(tables, {
    onBeforeUpdate: (table, attempt) => {
      if (table === 'master_products' && attempt === 1) {
        // Concurrent unrelated edit bumps updated_at while preserving the job photo
        tables.master_products[0]!.updated_at = '2026-12-23T01:00:05.000Z';
        tables.master_products[0]!.metadata = {
          ...(tables.master_products[0]!.metadata as Record<string, unknown>),
          concurrent_edit: true,
        };
      }
    },
  });
  const store = createSupabasePlacePhotoStore(supabase);
  const snapshot: PlacePhotoSnapshot = {
    version: 1,
    createdAt: '2026-12-23T01:00:00.000Z',
    writes: [write],
  };

  const result = await runPlacePhotoRevert(
    store,
    snapshot,
    parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '1'])
  );
  assert.equal(result.restored, 1);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(ops, [
    'master_products.select',
    'items.update#1',
    'master_products.update#1',
    'master_products.select',
    'master_products.update#2',
  ]);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.equal(tables.master_products[0]!.thumbnail, null);
  assert.deepEqual(tables.master_products[0]!.metadata, {
    existing: true,
    concurrent_edit: true,
  });
});

test('#4684 restorePhoto reports explicit partial-revert warning when concurrent updated_at bumps exhaust retries', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [write.photoUrl],
        thumbnail: write.photoUrl,
        metadata: { existing: true, image_source: write.imageSource },
        updated_at: '2026-12-23T01:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [write.photoUrl], thumbnail: write.photoUrl }],
  };
  const { supabase } = createFakeSupabaseClient(tables, {
    onBeforeUpdate: (table, attempt) => {
      if (table === 'master_products') {
        tables.master_products[0]!.updated_at = `2026-12-23T01:00:0${attempt}.000Z`;
      }
    },
  });
  const store = createSupabasePlacePhotoStore(supabase);
  const snapshot: PlacePhotoSnapshot = {
    version: 1,
    createdAt: '2026-12-23T01:00:00.000Z',
    writes: [write],
  };

  const result = await runPlacePhotoRevert(
    store,
    snapshot,
    parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '1'])
  );
  assert.equal(result.restored, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0]!, /partial revert: linked item was restored/);
  assert.match(result.warnings[0]!, /master still holds the job photo/);
  assert.doesNotMatch(result.skipped[0]!, /no longer holds the photo this job wrote/);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.equal(tables.master_products[0]!.thumbnail, write.photoUrl);
});

test('#4684 restorePhoto reports partial-revert warning when master photo is replaced after item restore', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [write.photoUrl],
        thumbnail: write.photoUrl,
        metadata: { existing: true, image_source: write.imageSource },
        updated_at: '2026-12-23T01:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [write.photoUrl], thumbnail: write.photoUrl }],
  };
  const { supabase } = createFakeSupabaseClient(tables, {
    onBeforeUpdate: (table, attempt) => {
      if (table === 'master_products' && attempt === 1) {
        tables.master_products[0]!.thumbnail = 'https://manual-override.vn/new.jpg';
        tables.master_products[0]!.updated_at = '2026-12-23T01:00:09.000Z';
      }
    },
  });
  const store = createSupabasePlacePhotoStore(supabase);
  const snapshot: PlacePhotoSnapshot = {
    version: 1,
    createdAt: '2026-12-23T01:00:00.000Z',
    writes: [write],
  };

  const result = await runPlacePhotoRevert(
    store,
    snapshot,
    parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '1'])
  );
  assert.equal(result.restored, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(
    result.warnings[0]!,
    /partial revert: linked item was restored, but master no longer holds the photo this job wrote/
  );
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.equal(tables.master_products[0]!.thumbnail, 'https://manual-override.vn/new.jpg');
});

test('#4684 --revert recovers orphaned item cleanly after a failed item rollback', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:05:00.000Z', // CAS miss on writePhoto
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase: failingSupabase } = createFakeSupabaseClient(tables, {
    updateError: (table, attempt) =>
      table === 'items' && attempt === 2 ? { message: 'rollback failed' } : null,
  });
  const failingStore = createSupabasePlacePhotoStore(failingSupabase);

  await assert.rejects(
    () => failingStore.writePhoto(write),
    /rollback items after master CAS miss: rollback failed/
  );
  assert.equal(tables.items[0]!.thumbnail, write.photoUrl);
  assert.equal(tables.master_products[0]!.thumbnail, null);

  const { supabase: healthySupabase } = createFakeSupabaseClient(tables);
  const healthyStore = createSupabasePlacePhotoStore(healthySupabase);
  const snapshot: PlacePhotoSnapshot = {
    version: 1,
    createdAt: '2026-12-23T01:00:00.000Z',
    writes: [write],
  };

  const result = await runPlacePhotoRevert(
    healthyStore,
    snapshot,
    parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '1'])
  );
  assert.equal(result.restored, 0);
  assert.equal(result.itemOnlyRestored, 1);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.deepEqual(tables.items[0]!.images, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
});

test('#4684 --revert recovers orphaned item cleanly when item update commits but returns error', async () => {
  const write = makeSampleWrite();
  const tables: { master_products: FakeTableRow[]; items: FakeTableRow[] } = {
    master_products: [
      {
        id: 'm1',
        item_id: 'item-m1',
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-23T00:00:00.000Z',
      },
    ],
    items: [{ id: 'item-m1', images: [], thumbnail: null }],
  };
  const { supabase: failingSupabase } = createFakeSupabaseClient(tables, {
    updateError: table =>
      table === 'items' ? { message: 'connection reset after commit', commitFirst: true } : null,
  });
  const failingStore = createSupabasePlacePhotoStore(failingSupabase);

  await assert.rejects(
    () => failingStore.writePhoto(write),
    /write items: connection reset after commit/
  );
  assert.equal(tables.items[0]!.thumbnail, write.photoUrl);
  assert.equal(tables.master_products[0]!.thumbnail, null);

  const { supabase: healthySupabase } = createFakeSupabaseClient(tables);
  const healthyStore = createSupabasePlacePhotoStore(healthySupabase);
  const snapshot: PlacePhotoSnapshot = {
    version: 1,
    createdAt: '2026-12-23T01:00:00.000Z',
    writes: [write],
  };

  const result = await runPlacePhotoRevert(
    healthyStore,
    snapshot,
    parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '1'])
  );
  assert.equal(result.restored, 0);
  assert.equal(result.itemOnlyRestored, 1);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.deepEqual(tables.items[0]!.images, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
});
