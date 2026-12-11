import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProductSpecifications } from '@repo/shared-data';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  MAX_KEY_SPEC_STRING_LENGTH,
  auditMasterSpecs,
  auditedSpecGroups,
  hasSingleRearCamera,
  isEmptySpecValue,
  mergeKeySpecs,
  parseBackfillSpecsArgs,
  requiredSpecGroups,
  sanitizeKeySpecKey,
  seedMasterSpecUpdate,
  specUpdateChanges,
  statesRearCamera,
  syncItemSeedSpecs,
  withoutEmptyOverwrites,
  withoutVariantKeySpecs,
  withoutVariantSpecs,
} from '../jobs/backfill-specs.js';
import {
  appendPreviousSlugs,
  createFileSnapshotWriter,
  describeDbError,
  formatRekeyPlan,
  itemKeyFromModelKey,
  parseRekeyArgs,
  parseRekeySnapshot,
  planPair,
  planRekey,
  slugStemFromKey,
  validateRekeyPairs,
  type ItemRow,
  type MasterRow,
  type RekeyPair,
  type RekeyPlan,
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';
import {
  buildInventoryReport,
  itemKeyOf,
  itemNameOf,
  itemSlugOf,
  loadInventory,
  normalizedKeyOf,
  parseItemInventoryArgs,
  variantKeyOf,
  type InventoryCategory,
  type InventoryListing,
  type InventoryMaster,
} from '../jobs/item-inventory-report.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeRevokedObjectProxy<T extends object>(target: T = {} as T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeRevokedArrayProxy<T = unknown>(): T[] {
  const { proxy, revoke } = Proxy.revocable([] as T[], {});
  revoke();
  return proxy;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

/**
 * Deterministic Proxy hole-watcher: records any numeric index probe (get, has,
 * getOwnPropertyDescriptor) against an index that is NOT in the populated set.
 */
function makeHoleWatchingSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const raw = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    raw[idx] = val;
    populated.add(String(idx));
  }
  const probedHoles: string[] = [];
  const numericKeyRe = /^(?:0|[1-9]\d*)$/;
  const recordIfHole = (prop: PropertyKey) => {
    if (typeof prop === 'string' && numericKeyRe.test(prop) && !populated.has(prop)) {
      probedHoles.push(prop);
    }
  };
  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      recordIfHole(prop);
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      recordIfHole(prop);
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      recordIfHole(prop);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
}

function makeMinimalRekeyStore(overrides: Partial<RekeyStore> = {}): RekeyStore {
  const base: RekeyStore = {
    findMasterByKey: async () => null,
    findItemById: async () => null,
    findItemByKey: async () => null,
    findItemBySlug: async () => null,
    findMasterBySlug: async () => null,
    findItemsWithPreviousSlug: async () => [],
    countListings: async () => 0,
    countManualListings: async () => 0,
    countItemListings: async () => 0,
    countAlerts: async () => 0,
    listListings: async () => [],
    listAlerts: async () => [],
    countAlertCollisions: async () => 0,
    countMastersOfItem: async () => 0,
    countReferences: async () => ({
      placeDetails: 0,
      itemReviews: 0,
      itemRelations: 0,
      productPoints: 0,
      reviewPoints: 0,
    }),
    findItemCategory: async () => null,
    listItemRelations: async () => [],
    listExpertCitations: async () => [],
    moveExpertCitations: async () => 0,
    moveItemRelations: async () => 0,
    archiveItemRelations: async () => 0,
    updateItem: async () => 1,
    updateMaster: async () => 1,
    moveListings: async () => 0,
    moveAlerts: async () => 0,
    refreshStats: async () => undefined,
  };
  return { ...base, ...overrides };
}

test('backfill-specs: sparse [1e7] arrays never probe holes in isEmptySpecValue, mergeKeySpecs, seedMasterSpecUpdate, and CLI args', () => {
  // 1. isEmptySpecValue on [1e7] sparse array with one populated tail index.
  const sparseNonEmpty = makeHoleWatchingSparseArray<string>(1e7 + 1, [[1e7, 'OLED']]);
  assert.equal(isEmptySpecValue(sparseNonEmpty.array), false);
  assert.deepEqual(sparseNonEmpty.probedHoles, []);

  // 2. isEmptySpecValue on completely empty [1e7] sparse array.
  const sparseAllHoles = makeHoleWatchingSparseArray<string>(1e7 + 1, []);
  assert.equal(isEmptySpecValue(sparseAllHoles.array), true);
  assert.deepEqual(sparseAllHoles.probedHoles, []);

  // 3. mergeKeySpecs on [1e7] sparse array value.
  const sparseKeySpec = makeHoleWatchingSparseArray<string>(1e7 + 1, [[1e7, 'Wi-Fi 7']]);
  const merged = mergeKeySpecs({}, { connectivity: sparseKeySpec.array });
  assert.deepEqual(merged, { connectivity: ['Wi-Fi 7'] });
  assert.deepEqual(sparseKeySpec.probedHoles, []);

  // 4. seedMasterSpecUpdate with [1e7] sparse colors array.
  const sparseColors = makeHoleWatchingSparseArray<string>(1e7 + 1, [[1e7, 'Titanium']]);
  const fakeSeed = {
    model_key: 'apple:iphone-16:128gb',
    colors: sparseColors.array,
    specifications: {},
    key_specs: {},
  } as unknown as FlagshipDeviceSeed;
  const updated = seedMasterSpecUpdate({}, fakeSeed);
  assert.ok(updated.specifications);
  assert.deepEqual(sparseColors.probedHoles, []);

  // 5. parseBackfillSpecsArgs rejects sparse argv without probing holes.
  const sparseArgv = makeHoleWatchingSparseArray<string>(500, [[499, '--apply']]);
  assert.throws(() => parseBackfillSpecsArgs(sparseArgv.array), /sparse/);
  assert.deepEqual(sparseArgv.probedHoles, []);
});

test('backfill-specs: revoked Proxy, throwing getters, prototype setter pollution, lone surrogates, and oversized objects', async () => {
  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy<string>();

  // Revoked Proxy inputs do not crash pure helpers.
  assert.equal(requiredSpecGroups(revokedObj).length, 10);
  assert.equal(auditedSpecGroups(revokedObj).length, 10);
  assert.deepEqual(withoutVariantSpecs(revokedObj as unknown as ProductSpecifications), {});
  assert.deepEqual(withoutVariantKeySpecs(revokedObj as Record<string, unknown>), {});
  assert.equal(isEmptySpecValue(revokedObj), true);
  assert.equal(isEmptySpecValue(revokedArr), true);
  assert.deepEqual(
    withoutEmptyOverwrites(
      revokedObj as Record<string, unknown>,
      revokedObj as Record<string, unknown>
    ),
    {}
  );
  assert.deepEqual(
    specUpdateChanges(revokedObj as Record<string, unknown>, revokedObj as Record<string, unknown>),
    []
  );
  assert.deepEqual(seedMasterSpecUpdate(revokedObj, revokedObj as unknown as FlagshipDeviceSeed), {
    specifications: {},
    key_specs: {},
  });
  assert.equal(hasSingleRearCamera(revokedObj), false);
  assert.equal(statesRearCamera(revokedObj), false);
  assert.deepEqual(mergeKeySpecs(revokedObj, revokedObj as Record<string, unknown>), {});
  assert.throws(() => parseBackfillSpecsArgs(revokedArr), /array/);

  // auditMasterSpecs fails closed cleanly on revoked Proxy scope.
  await assert.rejects(
    () => auditMasterSpecs({} as RateSupabaseClient, { scope: revokedArr }),
    /iterable/
  );

  // syncItemSeedSpecs skips revoked Proxy options/seeds safely.
  const emptyRes = await syncItemSeedSpecs({} as RateSupabaseClient, {
    apply: false,
    seeds: revokedArr as unknown as never[],
  });
  assert.deepEqual(emptyRes, { updated: 0, missing: [] });

  // Prototype setter pollution must never be invoked when cloning/merging objects.
  let setterTriggered = false;
  Object.defineProperty(Object.prototype, 'screen_guard_test_prop', {
    configurable: true,
    set() {
      setterTriggered = true;
      throw new Error('Object.prototype setter should not be called');
    },
  });
  try {
    const merged = mergeKeySpecs({}, { screen_guard_test_prop: 'AMOLED' });
    assert.equal(merged.screen_guard_test_prop, 'AMOLED');
    const kept = withoutEmptyOverwrites({}, { screen_guard_test_prop: 'AMOLED' });
    assert.equal(kept.screen_guard_test_prop, 'AMOLED');
    const noVar = withoutVariantKeySpecs({ screen_guard_test_prop: 'AMOLED', ram: '8GB' });
    assert.equal(noVar.screen_guard_test_prop, 'AMOLED');
    assert.equal(setterTriggered, false);
  } finally {
    Reflect.deleteProperty(Object.prototype, 'screen_guard_test_prop');
  }

  // Lone surrogates and surrogate-pair boundary truncation.
  assert.equal(sanitizeKeySpecKey('cpu\uD800'), null);
  assert.equal(sanitizeKeySpecKey('\uDC00gpu'), null);
  assert.equal(isEmptySpecValue('\uD800\uDC00'), false);
  assert.equal(isEmptySpecValue('\uD800'), true);
  assert.equal(isEmptySpecValue('\uDC00'), true);
  assert.equal(hasSingleRearCamera({ rear_setup: 'Single\uD800' }), false);
  assert.equal(statesRearCamera({ main_camera: '\uD800' }), false);
  assert.equal(requiredSpecGroups('smartphones\uD800').length, 10);
  assert.equal(auditedSpecGroups('smartphones\uD800').length, 10);

  // Surrogate pair straddling MAX_KEY_SPEC_STRING_LENGTH (500): must not leave a lone high surrogate.
  const emojiBoundary = `${'a'.repeat(MAX_KEY_SPEC_STRING_LENGTH - 1)}\uD83D\uDE00tail`;
  const mergedUtf16 = mergeKeySpecs(
    {},
    {
      display: emojiBoundary,
      broken: 'ok\uD800text\uDC00',
      negZero: -0,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
    }
  );
  assert.equal(typeof mergedUtf16.display, 'string');
  assert.equal(hasLoneSurrogate(mergedUtf16.display as string), false);
  assert.equal((mergedUtf16.display as string).length, MAX_KEY_SPEC_STRING_LENGTH - 1);
  assert.equal(mergedUtf16.broken, 'oktext');
  assert.equal(Object.is(mergedUtf16.negZero, 0), true);
  assert.equal('nanVal' in mergedUtf16, false);
  assert.equal('infVal' in mergedUtf16, false);

  // Oversized spec object (> 1000 keys) is bounded safely in specUpdateChanges and mergeKeySpecs.
  const huge: Record<string, unknown> = {};
  for (let i = 0; i < 1500; i += 1) {
    huge[`k_${i}`] = i;
  }
  const changes = specUpdateChanges({}, huge);
  assert.ok(changes.length <= 1000);
  const mergedHuge = mergeKeySpecs({}, huge);
  assert.ok(Object.keys(mergedHuge).length <= 100);
});

test('rekey-previous-slugs: hostile CLI args, path traversal, sparse [1e7] arrays, revoked Proxy, and lone surrogates', () => {
  // Path traversal in --snapshot-dir and --revert and createFileSnapshotWriter.
  for (const badDir of [
    '../escape',
    'purge-backup/../../etc',
    '..',
    'a\\..\\b',
    'bad\u0000dir',
    'bad\uD800dir',
  ]) {
    assert.throws(
      () => parseRekeyArgs(['--apply', '--expect', '1', '--snapshot-dir', badDir]),
      /path traversal|invalid characters/
    );
    assert.throws(() => createFileSnapshotWriter(badDir), /path traversal|invalid characters/);
  }
  for (const badRevert of [
    '../snap.json',
    'dir/../../snap.json',
    '..',
    'snap\u0000.json',
    'snap\uD800.json',
  ]) {
    assert.throws(
      () => parseRekeyArgs(['--revert', badRevert]),
      /path traversal|invalid characters/
    );
  }

  // --revert with --place-duplicates must also fail closed.
  assert.throws(
    () => parseRekeyArgs(['--revert', 'purge-backup/snap.json', '--place-duplicates']),
    /takes no other flag/
  );

  // Sparse CLI argv rejected without probing holes.
  const sparseArgv = makeHoleWatchingSparseArray<string>(500, [[499, '--apply']]);
  assert.throws(() => parseRekeyArgs(sparseArgv.array), /sparse/);
  assert.deepEqual(sparseArgv.probedHoles, []);

  // Revoked Proxy CLI argv & validateRekeyPairs & appendPreviousSlugs & formatRekeyPlan.
  const revokedArr = makeRevokedArrayProxy<string>();
  const revokedObj = makeRevokedObjectProxy();
  assert.throws(() => parseRekeyArgs(revokedArr), /array/);
  assert.throws(() => validateRekeyPairs(revokedArr as unknown as RekeyPair[]), /no re-key pairs/);
  assert.throws(() => validateRekeyPairs([revokedObj as unknown as RekeyPair]), /not a model_key/);
  assert.throws(
    () =>
      validateRekeyPairs([
        withThrowingGetter({ newKey: 'a:b:c' }, 'oldKey') as unknown as RekeyPair,
      ]),
    /not a model_key/
  );
  assert.throws(
    () => validateRekeyPairs([{ oldKey: 'a:b:c\uD800', newKey: 'a:b:d' }]),
    /not a model_key/
  );
  assert.throws(() => formatRekeyPlan(revokedObj as unknown as RekeyPlan), /plain plan object/);

  // Sparse [1e7] arrays in validateRekeyPairs, appendPreviousSlugs, and formatRekeyPlan never probe holes.
  const sparsePairs = makeHoleWatchingSparseArray<RekeyPair>(1e7 + 1, [
    [1e7, { oldKey: 'apple:old:128gb', newKey: 'apple:new:128gb' }],
  ]);
  assert.deepEqual(validateRekeyPairs(sparsePairs.array), [
    { oldKey: 'apple:old:128gb', newKey: 'apple:new:128gb' },
  ]);
  assert.deepEqual(sparsePairs.probedHoles, []);

  const sparseExisting = makeHoleWatchingSparseArray<string>(1e7 + 1, [[1e7, 'old-slug']]);
  const sparseAdd = makeHoleWatchingSparseArray<string>(1e7 + 1, [[1e7, 'added-slug']]);
  assert.deepEqual(appendPreviousSlugs(sparseExisting.array, sparseAdd.array, 'live-slug'), [
    'old-slug',
    'added-slug',
  ]);
  assert.deepEqual(sparseExisting.probedHoles, []);
  assert.deepEqual(sparseAdd.probedHoles, []);

  // Lone surrogates and non-strings in key/slug helpers.
  assert.equal(slugStemFromKey(null as unknown as string), '');
  assert.equal(slugStemFromKey('apple:iphone\uD800:128gb'), '');
  assert.equal(itemKeyFromModelKey(null as unknown as string), ':');
  assert.equal(itemKeyFromModelKey('apple:iphone\uD800:128gb'), ':');
  assert.deepEqual(appendPreviousSlugs(['good', 'bad\uD800'], ['ok', 'bad\uDC00'], 'live'), [
    'good',
    'ok',
  ]);

  // formatRekeyPlan normalizes -0 and handles sparse pairs/steps without probing holes.
  const sparsePlanPairs = makeHoleWatchingSparseArray(1e7 + 1, [
    [
      1e7,
      {
        pair: { oldKey: 'apple:old:128gb', newKey: 'apple:new:128gb' },
        status: 'noop' as const,
        listings: -0,
        steps: [],
      },
    ],
  ]);
  const formatted = formatRekeyPlan({
    pairs: sparsePlanPairs.array,
    rows: -0,
    blocked: [],
  });
  assert.match(formatted, /listings on the old master: 0/);
  assert.match(formatted, /planned row writes: 0/);
  assert.deepEqual(sparsePlanPairs.probedHoles, []);

  // parseRekeySnapshot and describeDbError resist revoked Proxy and throwing getters.
  assert.throws(() => parseRekeySnapshot(revokedObj), /not a re-key snapshot/);
  assert.equal(describeDbError(revokedObj), 'no error detail returned by the API');
  assert.equal(
    describeDbError(withThrowingGetter({}, 'message')),
    'no error detail returned by the API'
  );
});

test('rekey-previous-slugs: planPair and planRekey reject throwing stores, malformed rows, and non-finite counts', async () => {
  const pair: RekeyPair = { oldKey: 'apple:old:128gb', newKey: 'apple:new:128gb' };
  const validMaster: MasterRow = {
    id: 'm1',
    model_key: 'apple:old:128gb',
    slug: 'apple-old',
    status: 'published',
    item_id: 'i1',
    metadata: null,
  };
  const validItem: ItemRow = {
    id: 'i1',
    item_key: 'apple:old',
    slug: 'apple-old',
    status: 'published',
    metadata: null,
  };

  // Missing store methods fail closed.
  await assert.rejects(() => planPair({} as RekeyStore, pair), /findMasterByKey is not available/);

  // Store returning a revoked Proxy or throwing getter row fails closed.
  const revokedStore = makeMinimalRekeyStore({
    findMasterByKey: async () => makeRevokedObjectProxy() as unknown as MasterRow,
  });
  await assert.rejects(() => planPair(revokedStore, pair), /revoked|malformed master row/);

  const throwingRowStore = makeMinimalRekeyStore({
    findMasterByKey: async () => withThrowingGetter({ ...validMaster }, 'slug'),
  });
  await assert.rejects(() => planPair(throwingRowStore, pair), /malformed master row/);

  // Store returning NaN / Infinity / negative count fails closed.
  for (const badCount of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    1.5,
  ]) {
    const badCountStore = makeMinimalRekeyStore({
      findMasterByKey: async k => (k === pair.oldKey ? validMaster : null),
      findItemById: async () => validItem,
      countListings: async () => badCount,
    });
    await assert.rejects(() => planRekey(badCountStore, [pair]), /invalid count/);
  }
});

test('item-inventory-report: sparse arrays never probe holes, revoked Proxy, lone surrogates, and non-finite/negative prices', async () => {
  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy<string>();
  const normalizer = new ProductNormalizer();

  // Revoked Proxy & lone-surrogate safety in pure helpers.
  assert.equal(itemKeyOf(revokedObj as unknown as string), ':');
  assert.equal(variantKeyOf(revokedObj as unknown as string), '');
  assert.equal(itemSlugOf(revokedObj as unknown as string), '');
  assert.equal(itemNameOf(revokedObj as unknown as string), '');
  assert.equal(itemKeyOf('apple:iphone\uD800:128gb'), 'apple:iphone');
  assert.equal(variantKeyOf('apple:iphone:128gb\uDC00'), '128gb');
  assert.equal(itemSlugOf('apple-iphone\uD800-128gb'), 'apple-iphone');
  assert.equal(itemNameOf('Apple iPhone\uDC00 128GB'), 'Apple iPhone');
  assert.equal(
    hasLoneSurrogate(normalizedKeyOf(normalizer, 'Apple iPhone 16 \uD800 128GB')),
    false
  );
  assert.throws(
    () => normalizedKeyOf(revokedObj as unknown as ProductNormalizer, 'iPhone 16'),
    /normalize is not available/
  );
  assert.throws(() => parseItemInventoryArgs(revokedArr), /array/);
  assert.throws(() => parseItemInventoryArgs(['--flag\uD800']), /invalid characters/);

  // Sparse CLI argv rejected without probing holes.
  const sparseArgv = makeHoleWatchingSparseArray<string>(500, [[499, '--unknown']]);
  assert.throws(() => parseItemInventoryArgs(sparseArgv.array), /sparse/);
  assert.deepEqual(sparseArgv.probedHoles, []);

  // Revoked Proxy input to buildInventoryReport fails closed.
  assert.throws(
    () => buildInventoryReport(revokedObj as unknown as Parameters<typeof buildInventoryReport>[0]),
    /plain input object/
  );

  // Sparse catalog arrays (1_000_000 length, 1 populated item) never probe holes.
  const sparseCats = makeHoleWatchingSparseArray<InventoryCategory>(1_000_000, [
    [999_999, { id: 'cat-1', slug: 'smartphones' }],
  ]);
  const sparseMasters = makeHoleWatchingSparseArray<InventoryMaster>(1_000_000, [
    [
      999_999,
      {
        id: 'm-1',
        model_key: 'apple:iphone-16:128gb',
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        status: 'published',
        category_id: 'cat-1',
        storage_gb: -0,
      },
    ],
  ]);
  // Listing title with surrogate pair straddling index 120 must not produce a lone surrogate.
  const emojiTitle = `${'Apple iPhone 15 '.padEnd(119, 'x')}\uD83D\uDE00suffix`;
  const sparseListings = makeHoleWatchingSparseArray<InventoryListing>(1_000_000, [
    [
      999_999,
      {
        id: 'l-1',
        cluster_id: 'm-1',
        title: emojiTitle,
        platform: 'shopee',
        platform_item_id: 'p-1',
        price_min: -100,
        price_max: Number.POSITIVE_INFINITY,
      },
    ],
    [
      999_998,
      {
        id: 'l-2',
        cluster_id: 'm-1',
        title: 'Apple iPhone 16 128GB',
        platform: 'shopee',
        platform_item_id: 'p-2',
        price_min: -0,
        price_max: 100,
      },
    ],
  ]);
  const report = buildInventoryReport({
    categories: sparseCats.array,
    masters: sparseMasters.array,
    listings: sparseListings.array,
    seeds: [],
    normalizer,
  });
  assert.deepEqual(sparseCats.probedHoles, []);
  assert.deepEqual(sparseMasters.probedHoles, []);
  assert.deepEqual(sparseListings.probedHoles, []);
  assert.equal(report.counts.total, 1);
  assert.equal(report.counts.listings, 2);
  // Negative and Infinity prices are rejected, so only l-2 (-0 normalized to 0 vs 100) is multi-SKU.
  assert.equal(report.multi_sku_listings.length, 1);
  assert.equal(Object.is(report.multi_sku_listings[0]!.price_min, 0), true);
  assert.equal(report.multi_sku_listings[0]!.price_max, 100);
  // Listing drift title truncation is surrogate-pair safe.
  assert.equal(report.listing_drift.length, 1);
  assert.equal(hasLoneSurrogate(report.listing_drift[0]!.title), false);
  assert.equal(report.listing_drift[0]!.title.length, 119);

  // loadInventory handles revoked Proxy client safely.
  await assert.rejects(
    () => loadInventory(revokedObj as unknown as RateSupabaseClient),
    /from.*not available/
  );
});
