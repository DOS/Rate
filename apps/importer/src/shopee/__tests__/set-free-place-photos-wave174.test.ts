/**
 * DOS/Rate#5716 (Wave 174): hardening tests for `set-free-place-photos.ts`.
 * Covers path traversal & snapshot filename containment, prototype-key guards,
 * `mapLimit` concurrency/sparse-array safety, snapshot parsing & sanitization,
 * fail-closed row IDs & metadata sanitization in Supabase store methods,
 * Wikimedia Commons coordinate/dimension/prototype hardening, and revert error context.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cityLabelForPlace,
  createNetworkPlacePhotoDeps,
  createPlacePhotoSnapshotWriter,
  createSupabasePlacePhotoStore,
  parseCommonsPages,
  parsePlacePhotoArgs,
  parsePlacePhotoSnapshot,
  planPlacePhotos,
  runPlacePhotoRevert,
  type PlaceMasterRow,
  type PlacePhotoSnapshot,
  type PlacePhotoStore,
  type PlacePhotoWrite,
} from '../jobs/set-free-place-photos.js';
import type { RateSupabaseClient } from '../types.js';

function makePlace(
  overrides: Partial<PlaceMasterRow> & { id: string; slug: string; name: string }
): PlaceMasterRow {
  return {
    model_key: `place:${overrides.slug}:standard`,
    category_id: 'cat-hotels',
    category_slug: 'hotels',
    item_id: null,
    images: [],
    thumbnail: null,
    metadata: {},
    updated_at: '2026-12-27T00:00:00.000Z',
    website: null,
    province_code: 'hcm',
    address: '141 Nguyen Hue, Ho Chi Minh City',
    geo_lat: 10.775,
    geo_lng: 106.701,
    ...overrides,
  };
}

function makeWrite(overrides: Partial<PlacePhotoWrite> = {}): PlacePhotoWrite {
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
      picked_at: '2026-12-27T00:00:00.000Z',
    },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-26T00:00:00.000Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PlacePhotoSnapshot> = {}): PlacePhotoSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T12:00:00.000Z',
    writes: [makeWrite()],
    ...overrides,
  };
}

interface RecordedCall {
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly single: boolean;
  readonly patch?: Record<string, unknown>;
}

function makeFakeClient(respond: (call: RecordedCall) => unknown) {
  const calls: RecordedCall[] = [];
  const client = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      let patch: Record<string, unknown> | undefined;
      const recordCall = (single: boolean): RecordedCall => {
        const call: RecordedCall = {
          table,
          op,
          single,
          ...(patch ? { patch } : {}),
        };
        calls.push(call);
        return call;
      };
      const chain: Record<string, unknown> = {};
      const passthrough = () => chain;
      for (const name of ['eq', 'is', 'in', 'order', 'range']) {
        chain[name] = passthrough;
      }
      chain.select = () => chain;
      chain.update = (nextPatch: Record<string, unknown>) => {
        op = 'update';
        patch = nextPatch;
        return chain;
      };
      chain.maybeSingle = () =>
        new Promise((resolve, reject) => {
          try {
            resolve(respond(recordCall(true)));
          } catch (err) {
            reject(err);
          }
        });
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          resolve(respond(recordCall(false)));
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

test('#5716 parsePlacePhotoArgs rejects traversal, empty/whitespace, control chars, and lone surrogates in path flags', () => {
  const badPaths = [
    '',
    '   ',
    '..',
    '../evil',
    '/tmp/../snap.json',
    'a/../b.json',
    'a/b/..',
    'a\\..\\b.json',
    'snap\x00.json',
    'snap\n.json',
    'snap\uD800.json',
    'snap\uDC00.json',
  ];

  for (const bad of badPaths) {
    assert.throws(
      () => parsePlacePhotoArgs(['--apply', '--expect', '1', '--snapshot-dir', bad]),
      /--snapshot-dir/,
      `--snapshot-dir should reject ${JSON.stringify(bad)}`
    );
    assert.throws(
      () => parsePlacePhotoArgs(['--revert', bad]),
      /--revert/,
      `--revert should reject ${JSON.stringify(bad)}`
    );
    assert.throws(
      () => parsePlacePhotoArgs(['--report-json', bad]),
      /--report-json/,
      `--report-json should reject ${JSON.stringify(bad)}`
    );
  }

  // Valid paths still accepted
  assert.equal(
    parsePlacePhotoArgs(['--apply', '--expect', '1', '--snapshot-dir', 'purge-backup']).snapshotDir,
    'purge-backup'
  );
  assert.equal(parsePlacePhotoArgs(['--revert', '/tmp/snap.json']).revert, '/tmp/snap.json');
  assert.equal(
    parsePlacePhotoArgs(['--report-json', 'reports/places.json']).reportJson,
    'reports/places.json'
  );
});

test('#5716 createPlacePhotoSnapshotWriter rejects unsafe dir and crafted createdAt before any filesystem I/O', async () => {
  for (const badDir of ['', '   ', '..', '../evil', '/tmp/../evil', 'dir\x00x', 'dir\uD800x']) {
    assert.throws(
      () => createPlacePhotoSnapshotWriter(badDir),
      /snapshotDir/,
      `writer constructor should reject ${JSON.stringify(badDir)}`
    );
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5716-snap-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createPlacePhotoSnapshotWriter(nestedDir);

    const badCreatedAtValues = [
      '',
      '   ',
      '../escape',
      '2026-12-27/evil',
      '2026-12-27\\evil',
      '2026..27',
      '2026-12-27\x00Z',
      '2026-12-27\uD800Z',
      '2026-12-27 12:00:00',
    ];
    for (const badCreatedAt of badCreatedAtValues) {
      await assert.rejects(
        () => writer(makeSnapshot({ createdAt: badCreatedAt })),
        /createdAt/,
        `writer should reject createdAt=${JSON.stringify(badCreatedAt)}`
      );
    }
    // No directory or file created on rejected calls
    assert.equal(existsSync(nestedDir), false);

    // Valid snapshot writes strictly inside resolvedDir
    const validSnap = makeSnapshot({ createdAt: '2026-12-27T12:34:56.789Z' });
    const writtenPath = await writer(validSnap);
    assert.equal(path.dirname(writtenPath), path.resolve(nestedDir));
    const parsedBack = parsePlacePhotoSnapshot(JSON.parse(await readFile(writtenPath, 'utf8')));
    assert.equal(parsedBack.createdAt, validSnap.createdAt);
    assert.equal(parsedBack.writes.length, 1);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5716 cityLabelForPlace guards PROVINCE_SEARCH_LABELS against prototype keys', () => {
  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const label = cityLabelForPlace(key, null);
    assert.equal(typeof label, 'string', `cityLabelForPlace(${key}) must return a string`);
    assert.notEqual(typeof label, 'function');
  }
  assert.equal(cityLabelForPlace('constructor', null), 'constructor');
  assert.equal(cityLabelForPlace('toString', null), 'toString');
  assert.equal(cityLabelForPlace('hcm', null), 'Ho Chi Minh City');
  assert.equal(cityLabelForPlace('hanoi', null), 'Hanoi');
  assert.equal(cityLabelForPlace('vn', null), null);
});

test('#5716 planPlacePhotos handles invalid concurrency values, clamps upper bound, and ignores sparse holes', async () => {
  const places = Array.from({ length: 12 }, (_, i) =>
    makePlace({ id: `m-${i}`, slug: `hotel-${i}`, name: `Hotel ${i}` })
  );

  const makeStore = (list: PlaceMasterRow[]): PlacePhotoStore => ({
    async listPlaces() {
      return list;
    },
    async listItems() {
      return new Map();
    },
    async writePhoto() {
      return { master: 0, item: 0 };
    },
    async restorePhoto() {
      return { master: 0, item: 0 };
    },
  });

  for (const badConcurrency of [
    0,
    -1,
    -2,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0.5,
  ]) {
    let active = 0;
    let peak = 0;
    const plan = await planPlacePhotos(makeStore(places), {
      concurrency: badConcurrency,
      resolvePhoto: async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise(resolve => setTimeout(resolve, 2));
        active -= 1;
        return { photo: null, rejected: [], candidates: 0 };
      },
    });
    assert.equal(plan.evaluatedCount, places.length);
    assert.equal(plan.noPhotoCount, places.length);
    assert.ok(
      peak >= 1 && peak <= 4,
      `concurrency=${String(badConcurrency)} should fall back to FETCH_CONCURRENCY (4), saw peak=${peak}`
    );
  }

  // Clamp high finite concurrency to <= 32
  const manyPlaces = Array.from({ length: 40 }, (_, i) =>
    makePlace({ id: `big-${i}`, slug: `big-hotel-${i}`, name: `Big Hotel ${i}` })
  );
  let activeHigh = 0;
  let peakHigh = 0;
  const highPlan = await planPlacePhotos(makeStore(manyPlaces), {
    concurrency: 100,
    resolvePhoto: async () => {
      activeHigh += 1;
      if (activeHigh > peakHigh) peakHigh = activeHigh;
      await new Promise(resolve => setTimeout(resolve, 5));
      activeHigh -= 1;
      return { photo: null, rejected: [], candidates: 0 };
    },
  });
  assert.equal(highPlan.evaluatedCount, 40);
  assert.ok(peakHigh <= 32, `concurrency=100 must clamp to <= 32, saw peak=${peakHigh}`);

  // Sparse array returned by store.listPlaces must not crash with undefined holes
  const sparse = new Array<PlaceMasterRow>(4);
  sparse[0] = places[0]!;
  sparse[3] = places[1]!;
  const sparsePlan = await planPlacePhotos(makeStore(sparse), {
    concurrency: 0,
    resolvePhoto: async () => ({ photo: null, rejected: [], candidates: 0 }),
  });
  assert.equal(sparsePlan.evaluatedCount, 2);
  assert.equal(sparsePlan.noPhotoCount, 2);
});

test('#5716 parsePlacePhotoSnapshot rejects sparse arrays, inherited props, bad createdAt, and strips unsafe prototype keys', () => {
  const baseWrite = makeWrite();

  // Sparse writes array
  const sparseWrites = new Array<PlacePhotoWrite>(2);
  sparseWrites[0] = baseWrite;
  assert.throws(
    () =>
      parsePlacePhotoSnapshot({
        version: 1,
        createdAt: '2026-12-27T12:00:00.000Z',
        writes: sparseWrites,
      }),
    /writes/
  );

  // Sparse previous.master.images
  const sparseMasterImages = new Array<string>(2);
  sparseMasterImages[0] = 'https://rex.vn/old.jpg';
  assert.throws(
    () =>
      parsePlacePhotoSnapshot({
        version: 1,
        createdAt: '2026-12-27T12:00:00.000Z',
        writes: [
          makeWrite({
            previous: {
              master: {
                images: sparseMasterImages,
                thumbnail: null,
                metadata: {},
                updated_at: '2026-12-26T00:00:00.000Z',
              },
              item: null,
            },
          }),
        ],
      }),
    /previous images/
  );

  // Sparse previous.item.images
  const sparseItemImages = new Array<string>(2);
  sparseItemImages[1] = 'https://rex.vn/item.jpg';
  assert.throws(
    () =>
      parsePlacePhotoSnapshot({
        version: 1,
        createdAt: '2026-12-27T12:00:00.000Z',
        writes: [
          makeWrite({
            previous: {
              master: {
                images: [],
                thumbnail: null,
                metadata: {},
                updated_at: '2026-12-26T00:00:00.000Z',
              },
              item: { images: sparseItemImages, thumbnail: null },
            },
          }),
        ],
      }),
    /previous item pictures/
  );

  // Crafted createdAt with path traversal
  assert.throws(
    () =>
      parsePlacePhotoSnapshot({
        version: 1,
        createdAt: '../evil',
        writes: [],
      }),
    /createdAt/
  );

  // Inherited prototype snapshot fails closed
  const inherited = Object.create({
    version: 1,
    createdAt: '2026-12-27T12:00:00.000Z',
    writes: [],
  }) as unknown;
  assert.throws(() => parsePlacePhotoSnapshot(inherited), /not an object/);

  // Strips __proto__, constructor, prototype from metadata & imageSource (including nested)
  const pollutedJson = `{
    "version": 1,
    "createdAt": "2026-12-27T12:00:00.000Z",
    "writes": [
      {
        "masterId": "m1",
        "itemId": "item-m1",
        "slug": "rex-hotel",
        "modelKey": "place:rex-hotel:standard",
        "name": "Rex Hotel Saigon",
        "categorySlug": "hotels",
        "photoUrl": "https://rex.vn/hero.jpg",
        "source": "official_og_image",
        "imageSource": {
          "kind": "free_place_photo",
          "url": "https://rex.vn/hero.jpg",
          "__proto__": { "polluted": true },
          "constructor": { "bad": true },
          "prototype": { "bad": true }
        },
        "previous": {
          "master": {
            "images": [],
            "thumbnail": null,
            "metadata": {
              "existing": true,
              "__proto__": { "polluted": true },
              "constructor": { "bad": true },
              "prototype": { "bad": true },
              "image_source": {
                "url": "https://rex.vn/old.jpg",
                "__proto__": { "nestedPolluted": true },
                "constructor": "bad",
                "prototype": "bad"
              }
            },
            "updated_at": "2026-12-26T00:00:00.000Z"
          },
          "item": { "images": [], "thumbnail": null }
        }
      }
    ]
  }`;
  const parsed = parsePlacePhotoSnapshot(JSON.parse(pollutedJson));
  assert.equal(parsed.writes.length, 1);
  const w = parsed.writes[0]!;
  for (const obj of [
    w.imageSource,
    w.previous.master.metadata,
    w.previous.master.metadata.image_source as Record<string, unknown>,
  ]) {
    assert.equal(Object.hasOwn(obj, '__proto__'), false);
    assert.equal(Object.hasOwn(obj, 'constructor'), false);
    assert.equal(Object.hasOwn(obj, 'prototype'), false);
  }
  assert.equal(w.previous.master.metadata.existing, true);
  assert.deepEqual(w.previous.master.metadata.image_source, { url: 'https://rex.vn/old.jpg' });
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
  assert.equal(Object.hasOwn(Object.prototype, 'nestedPolluted'), false);

  // Deeply nested metadata fails closed instead of silently truncating
  let deep: Record<string, unknown> = { leaf: 'ok' };
  for (let i = 0; i < 20; i += 1) {
    deep = { child: deep };
  }
  assert.throws(
    () =>
      parsePlacePhotoSnapshot({
        version: 1,
        createdAt: '2026-12-27T12:00:00.000Z',
        writes: [
          makeWrite({
            previous: {
              master: {
                images: [],
                thumbnail: null,
                metadata: deep,
                updated_at: '2026-12-26T00:00:00.000Z',
              },
              item: null,
            },
          }),
        ],
      }),
    /metadata/
  );
});

test('#5716 listPlaces and listItems fail closed on missing, null, blank, non-string, Symbol, or throwing row IDs', async () => {
  const badIds: ReadonlyArray<{
    label: string;
    makeRow: (field: string) => Record<string, unknown>;
  }> = [
    { label: 'missing', makeRow: () => ({ slug: 'hotels' }) },
    { label: 'undefined', makeRow: f => ({ [f]: undefined, slug: 'hotels' }) },
    { label: 'null', makeRow: f => ({ [f]: null, slug: 'hotels' }) },
    { label: 'empty string', makeRow: f => ({ [f]: '', slug: 'hotels' }) },
    { label: 'whitespace', makeRow: f => ({ [f]: '   ', slug: 'hotels' }) },
    { label: 'number', makeRow: f => ({ [f]: 42, slug: 'hotels' }) },
    { label: 'Symbol', makeRow: f => ({ [f]: Symbol('id'), slug: 'hotels' }) },
    {
      label: 'throwing getter',
      makeRow: f =>
        Object.defineProperty({ slug: 'hotels' }, f, {
          enumerable: true,
          get() {
            throw new Error('BOOM_ID');
          },
        }),
    },
  ];

  // categories.id
  for (const tc of badIds) {
    const { client } = makeFakeClient(() => ({
      data: [tc.makeRow('id')],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      /^Error: read categories: /,
      `categories should reject ${tc.label} id`
    );
  }

  // master_products.id
  for (const tc of badIds) {
    const { client } = makeFakeClient(call => {
      if (call.table === 'categories') {
        return { data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 };
      }
      return { data: [tc.makeRow('id')], error: null, status: 200 };
    });
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      /^Error: read master_products: /,
      `master_products should reject ${tc.label} id`
    );
  }

  // place_details.master_id
  for (const tc of badIds) {
    const { client } = makeFakeClient(call => {
      if (call.table === 'categories') {
        return { data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 };
      }
      if (call.table === 'master_products') {
        return {
          data: [
            {
              id: 'm1',
              slug: 'rex',
              model_key: 'place:rex:standard',
              name: 'Rex',
              category_id: 'cat-1',
              item_id: null,
              images: [],
              thumbnail: null,
              metadata: {},
              updated_at: '2026-12-27T00:00:00Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      return { data: [tc.makeRow('master_id')], error: null, status: 200 };
    });
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      /^Error: read place_details: /,
      `place_details should reject ${tc.label} master_id`
    );
  }

  // items.id in listItems
  for (const tc of badIds) {
    const { client } = makeFakeClient(() => ({
      data: [tc.makeRow('id')],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listItems(['i1']),
      /^Error: read items: /,
      `listItems should reject ${tc.label} id`
    );
  }
});

test('#5716 writePhoto and restorePhoto strip unsafe prototype keys and restorePhoto checks Object.hasOwn for image_source', async () => {
  const pollutedPrevMeta = JSON.parse(
    '{"existing":true,"__proto__":{"p":1},"constructor":{"c":1},"prototype":{"pr":1}}'
  ) as Record<string, unknown>;
  const pollutedImageSource = JSON.parse(
    '{"kind":"free_place_photo","url":"https://rex.vn/hero.jpg","__proto__":{"p":2},"constructor":1,"prototype":2}'
  ) as Record<string, unknown>;

  const write = makeWrite({
    itemId: null,
    photoUrl: 'https://rex.vn/hero.jpg',
    imageSource: pollutedImageSource,
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: pollutedPrevMeta,
        updated_at: '2026-12-26T00:00:00.000Z',
      },
      item: null,
    },
  });

  // 1. writePhoto strips unsafe keys before sending metadata patch
  {
    const { client, calls } = makeFakeClient(() => ({
      data: [{ id: 'm1' }],
      error: null,
      status: 200,
    }));
    const res = await createSupabasePlacePhotoStore(client).writePhoto(write);
    assert.deepEqual(res, { master: 1, item: 0 });
    const updateCall = calls.find(c => c.table === 'master_products' && c.op === 'update');
    assert.ok(updateCall?.patch);
    const metaPatch = updateCall.patch.metadata as Record<string, unknown>;
    assert.equal(Object.hasOwn(metaPatch, '__proto__'), false);
    assert.equal(Object.hasOwn(metaPatch, 'constructor'), false);
    assert.equal(Object.hasOwn(metaPatch, 'prototype'), false);
    const srcPatch = metaPatch.image_source as Record<string, unknown>;
    assert.equal(Object.hasOwn(srcPatch, '__proto__'), false);
    assert.equal(Object.hasOwn(srcPatch, 'constructor'), false);
    assert.equal(Object.hasOwn(srcPatch, 'prototype'), false);
    assert.equal(metaPatch.existing, true);
  }

  // 2. restorePhoto uses Object.hasOwn(prev.metadata, 'image_source') and strips unsafe keys from currentRow.metadata
  {
    const inheritedPrevMeta = Object.create({
      image_source: { kind: 'inherited', url: 'https://evil.example/inherited.jpg' },
    }) as Record<string, unknown>;
    const currentDbMeta = JSON.parse(
      '{"existing":true,"__proto__":{"p":3},"constructor":1,"prototype":2,"image_source":{"kind":"free_place_photo","url":"https://rex.vn/hero.jpg"}}'
    ) as Record<string, unknown>;

    const revertWrite = makeWrite({
      itemId: null,
      photoUrl: 'https://rex.vn/hero.jpg',
      previous: {
        master: {
          images: [],
          thumbnail: null,
          metadata: inheritedPrevMeta,
          updated_at: '2026-12-26T00:00:00.000Z',
        },
        item: null,
      },
    });

    const { client, calls } = makeFakeClient(call => {
      if (call.table === 'master_products' && call.op === 'select') {
        return {
          data: {
            thumbnail: 'https://rex.vn/hero.jpg',
            updated_at: '2026-12-27T00:00:00.000Z',
            item_id: null,
            metadata: currentDbMeta,
          },
          error: null,
          status: 200,
        };
      }
      return { data: [{ id: 'm1' }], error: null, status: 200 };
    });

    const res = await createSupabasePlacePhotoStore(client).restorePhoto(revertWrite);
    assert.deepEqual(res, { master: 1, item: 0 });
    const updateCall = calls.find(c => c.table === 'master_products' && c.op === 'update');
    assert.ok(updateCall?.patch);
    const metaPatch = updateCall.patch.metadata as Record<string, unknown>;
    assert.equal(Object.hasOwn(metaPatch, 'image_source'), false);
    assert.equal(Object.hasOwn(metaPatch, '__proto__'), false);
    assert.equal(Object.hasOwn(metaPatch, 'constructor'), false);
    assert.equal(Object.hasOwn(metaPatch, 'prototype'), false);
    assert.equal(metaPatch.existing, true);
  }
});

test('#5716 searchCommonsGeo rejects non-finite or out-of-range coordinates without network calls and falls back on non-finite radius', async () => {
  const fetchedUrls: string[] = [];
  const deps = createNetworkPlacePhotoDeps({
    fetchBodyImpl: async url => {
      fetchedUrls.push(url);
      const body = JSON.stringify({
        query: {
          geosearch: [
            { pageid: 101, title: 'File:Valid.jpg', dist: 45 },
            { pageid: Number.NaN, title: 'File:BadId.jpg', dist: 10 },
          ],
        },
      });
      return {
        url,
        status: 200,
        contentType: 'application/json',
        bytes: new TextEncoder().encode(body),
      };
    },
  });

  const badCoords: ReadonlyArray<readonly [number, number]> = [
    [Number.NaN, 106.7],
    [10.7, Number.NaN],
    [Number.POSITIVE_INFINITY, 106.7],
    [10.7, Number.NEGATIVE_INFINITY],
    [90.1, 106.7],
    [-90.1, 106.7],
    [10.7, 180.1],
    [10.7, -180.1],
  ];

  for (const [lat, lng] of badCoords) {
    const hits = await deps.searchCommonsGeo!(lat, lng, 200);
    assert.deepEqual(hits, []);
  }
  assert.equal(fetchedUrls.length, 0, 'invalid coordinates must not trigger network calls');

  // Non-finite radiusMeters falls back cleanly to 250
  for (const badRadius of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const hits = await deps.searchCommonsGeo!(10.775, 106.701, badRadius);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.pageId, 101);
    const lastUrl = new URL(fetchedUrls[fetchedUrls.length - 1]!);
    assert.equal(lastUrl.searchParams.get('gsradius'), '250');
  }
});

test('#5716 parseCommonsPages sanitizes non-finite/negative dimensions, sparse imageinfo, and prototype keys', () => {
  const sparseImageInfo = new Array<Record<string, unknown>>(1);
  const inheritedExt = Object.create({
    LicenseShortName: { value: 'CC0' },
    Artist: { value: 'Inherited Author' },
  }) as Record<string, unknown>;

  const rawPagesObj: Record<string, unknown> = {
    constructor: {
      pageid: 998,
      title: 'File:Ctor.jpg',
      imageinfo: [{ url: 'https://upload.wikimedia.org/ctor.jpg' }],
    },
    '1': {
      pageid: 1,
      index: Number.NaN,
      title: 'File:SparseInfo.jpg',
      imageinfo: sparseImageInfo,
    },
    '2': {
      pageid: 2,
      index: 1,
      title: 'File:Sanitized.jpg',
      imageinfo: [
        {
          url: 'https://upload.wikimedia.org/sanitized.jpg',
          width: Number.NaN,
          height: Number.POSITIVE_INFINITY,
          mime: 'image/jpeg',
          extmetadata: inheritedExt,
        },
      ],
    },
    '3': {
      pageid: 3,
      index: 2,
      title: 'File:NegativeFloat.jpg',
      imageinfo: [
        {
          url: 'https://upload.wikimedia.org/neg.jpg',
          width: -50,
          height: 123.45,
          mime: 'image/jpeg',
          extmetadata: {
            LicenseShortName: { value: 'CC BY 4.0' },
          },
        },
      ],
    },
    '4': {
      pageid: 4,
      index: 3,
      title: 'File:ValidDims.jpg',
      imageinfo: [
        {
          url: 'https://upload.wikimedia.org/ok.jpg',
          width: 1200,
          height: 800,
          mime: 'image/jpeg',
        },
      ],
    },
  };
  Object.defineProperty(rawPagesObj, '__proto__', {
    value: {
      pageid: 999,
      title: 'File:Proto.jpg',
      imageinfo: [{ url: 'https://upload.wikimedia.org/proto.jpg' }],
    },
    enumerable: true,
    configurable: true,
  });

  const pages = parseCommonsPages({
    query: {
      pages: rawPagesObj,
    },
  });

  assert.deepEqual(
    pages.map(p => p.title),
    ['File:Sanitized.jpg', 'File:NegativeFloat.jpg', 'File:ValidDims.jpg']
  );
  assert.equal(pages[0]!.width, 0);
  assert.equal(pages[0]!.height, 0);
  assert.equal(pages[0]!.licenseShortName, null);
  assert.equal(pages[0]!.artist, null);

  assert.equal(pages[1]!.width, 0);
  assert.equal(pages[1]!.height, 0);
  assert.equal(pages[1]!.licenseShortName, 'CC BY 4.0');

  assert.equal(pages[2]!.width, 1200);
  assert.equal(pages[2]!.height, 800);
});

test('#5716 runPlacePhotoRevert wraps restorePhoto failures with restored and itemOnlyRestored progress context', async () => {
  const w1 = makeWrite({ masterId: 'm1', slug: 'hotel-one', modelKey: 'place:hotel-one:standard' });
  const w2 = makeWrite({ masterId: 'm2', slug: 'hotel-two', modelKey: 'place:hotel-two:standard' });
  const w3 = makeWrite({
    masterId: 'm3',
    slug: 'hotel-three',
    modelKey: 'place:hotel-three:standard',
  });
  const snapshot = makeSnapshot({ writes: [w1, w2, w3] });

  const store: PlacePhotoStore = {
    async listPlaces() {
      return [];
    },
    async listItems() {
      return new Map();
    },
    async writePhoto() {
      return { master: 0, item: 0 };
    },
    async restorePhoto(w) {
      if (w.masterId === 'm1') return { master: 1, item: 1 };
      if (w.masterId === 'm2') return { master: 0, item: 1, itemOnlyRestore: true };
      throw new Error('database connection reset');
    },
  };

  await assert.rejects(
    () =>
      runPlacePhotoRevert(
        store,
        snapshot,
        parsePlacePhotoArgs(['--revert', '/tmp/snap.json', '--apply', '--expect', '3'])
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /revert failed at hotel-three: database connection reset/);
      assert.match(err.message, /restored so far: 1/);
      assert.match(err.message, /item-only restored so far: 1/);
      return true;
    }
  );
});
