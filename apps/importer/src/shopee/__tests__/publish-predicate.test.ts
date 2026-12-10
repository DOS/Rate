/**
 * DOS/Rate#1996, rule changed by DOS/Rate#3487 (JOY 2026-12-09): a draft publishes on content,
 * when its seed is fully sourced AND it has at least 1 crawled listing. Stock state, price, offer
 * count and chain count never gate publishing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MIN_PUBLISH_LISTINGS,
  SOURCED_SEED_SETS,
  evaluateElectronicsDraftPublish,
  isDraftPublishable,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  qualifyingChains,
  unsourcedSpecGroups,
  type PublishListing,
  type SeedProvenance,
} from '../publish-predicate.js';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';

const SOURCED_KEY = 'apple:iphone-17e:256gb';
const FLOOR = 1_000_000;

const listing = (platform: string, overrides: Partial<PublishListing> = {}): PublishListing => ({
  platform,
  price_current: 15_000_000,
  currency: 'VND',
  availability: 'in_stock',
  origin: 'crawl',
  ...overrides,
});

const CATEGORY_ID = '11111111-1111-4111-8111-111111111111';
const IMAGE = 'https://cdn.example.com/p/iphone-17e.jpg';

/** A master that has a category and an image, so only the seed and the listings decide. */
const goodMaster = (modelKey = SOURCED_KEY) => ({
  model_key: modelKey,
  category_id: CATEGORY_ID,
  images: [IMAGE],
  thumbnail: IMAGE,
});

function decide(listings: PublishListing[], modelKey = SOURCED_KEY, floor = FLOOR) {
  return evaluateElectronicsDraftPublish({
    master: goodMaster(modelKey),
    listings,
    categoryPriceFloor: floor,
  });
}

test('0 crawled listings: not publishable', () => {
  const d = decide([]);
  assert.equal(d.publishable, false);
  assert.deepEqual(d.blockers, ['no_crawled_listing']);
  assert.deepEqual(d.chains, []);
  assert.equal(d.seedSourced, true);
  assert.match(d.reason, /0 of 1 required crawled listings/);
});

test('1 listing from 1 chain with a sourced seed: publishable (DOS/Rate#3487)', () => {
  const d = decide([listing('fptshop')]);
  assert.equal(d.publishable, true);
  assert.deepEqual(d.blockers, []);
  assert.deepEqual(d.chains, ['fptshop']);
  assert.equal(MIN_PUBLISH_LISTINGS, 1);
  assert.equal(isDraftPublishable({ master: goodMaster(), listings: [listing('a')] }), true);
});

test('stock state never gates: 0 in stock, discontinued-only and stock 0 all publish', () => {
  for (const availability of ['out_of_stock', 'discontinued', 'preorder', '', null, undefined]) {
    assert.equal(
      decide([listing('fptshop', { availability })]).publishable,
      true,
      String(availability)
    );
  }
  assert.equal(
    decide([listing('a', { availability: 'discontinued', stock: 0 })]).publishable,
    true
  );
  assert.equal(decide([listing('a', { stock: 'x' })]).publishable, true);
});

test('price never gates: unpriced, zero, below any floor or above the old cap still publish', () => {
  for (const price_current of [null, 0, -5, 'abc', '', Number.NaN, 1, 2_000_000_000, undefined]) {
    assert.equal(
      decide([listing('a', { price_current })]).publishable,
      true,
      String(price_current)
    );
  }
  // The category floor is ignored, valid or not.
  for (const floor of [Number.NaN, -1, Infinity, 20_000_000]) {
    assert.equal(decide([listing('a')], SOURCED_KEY, floor).publishable, true, String(floor));
  }
  assert.deepEqual(qualifyingChains([listing('a')], Number.NaN), ['a']);
});

test('chain keys compare trimmed and case-insensitive; two listings of one chain publish', () => {
  const d = decide([listing('FPTShop'), listing(' fptshop '), listing('cellphones')]);
  assert.deepEqual(d.chains, ['cellphones', 'fptshop']);
  assert.equal(d.publishable, true);
  const same = decide([listing('fptshop'), listing('fptshop', { price_current: 16_000_000 })]);
  assert.equal(same.publishable, true);
  assert.deepEqual(same.chains, ['fptshop']);
  assert.equal(same.qualifyingListingCount, 2);
});

test('an explicit chain key wins over the platform', () => {
  const d = decide([
    listing('shopee', { chain: 'fptshop' }),
    listing('shopee', { chain: 'hoanghamobile' }),
  ]);
  assert.deepEqual(d.chains, ['fptshop', 'hoanghamobile']);
  assert.equal(d.publishable, true);
});

test('a listing that names no chain or platform is no evidence', () => {
  assert.equal(decide([listing('', { chain: null })]).publishable, false);
  assert.equal(decide([{} as PublishListing]).publishable, false);
});

test('only crawl listings in VND count: a foreign currency or a non-crawl origin does not', () => {
  assert.equal(decide([listing('b', { currency: 'USD' })]).publishable, false);
  assert.equal(decide([listing('b', { origin: 'extension' })]).publishable, false);
  assert.equal(decide([listing('b', { origin: null })]).publishable, true);
  assert.equal(decide([listing('b', { currency: null })]).publishable, true);
});

test('an unsourced seed or an unseeded model never publishes, even on 3 chains', () => {
  const listings = [listing('a'), listing('b'), listing('c')];
  const unseeded = decide(listings, 'khac:no-such-model:128gb');
  assert.equal(unseeded.publishable, false);
  assert.deepEqual(unseeded.blockers, ['seed_not_sourced']);
  assert.equal(unseeded.seedSourced, false);

  const unsourced: SeedProvenance = {
    model_key: 'acme:phone:128gb',
    specifications: { display: { size_inch: 6.1 }, battery: { capacity_mah: 4000 } },
    sources: { display: 'https://example.com/spec' },
  };
  const d = evaluateElectronicsDraftPublish({
    master: goodMaster('acme:phone:128gb'),
    listings,
    categoryPriceFloor: FLOOR,
    seeds: [unsourced],
  });
  assert.equal(d.publishable, false);
  assert.deepEqual(d.blockers, ['seed_not_sourced']);
  assert.deepEqual(unsourcedSpecGroups(unsourced), ['battery']);
});

test('both blockers are reported together', () => {
  const d = decide([], 'khac:no-such-model:128gb');
  assert.deepEqual(d.blockers, ['seed_not_sourced', 'no_crawled_listing']);
});

test('no category blocks: missing, blank, non-string or unsafe category_id (DOS/Rate#3573)', () => {
  const run = (category_id: unknown) =>
    evaluateElectronicsDraftPublish({
      master: { ...goodMaster(), category_id } as never,
      listings: [listing('fptshop')],
    });
  for (const bad of [
    undefined,
    null,
    '',
    '   ',
    7,
    {},
    [],
    '__proto__',
    'a\u0000b',
    'a'.repeat(300),
  ]) {
    const d = run(bad);
    assert.equal(d.publishable, false, JSON.stringify(bad));
    assert.deepEqual(d.blockers, ['no_category'], JSON.stringify(bad));
  }
  assert.equal(run(CATEGORY_ID).publishable, true);
  // a master without a category field at all
  const noField = evaluateElectronicsDraftPublish({
    master: { model_key: SOURCED_KEY, images: [IMAGE] },
    listings: [listing('fptshop')],
  });
  assert.deepEqual(noField.blockers, ['no_category']);
});

test('publishedCategoryIds: the category must be one of the published ones when given', () => {
  const run = (publishedCategoryIds?: readonly string[]) =>
    evaluateElectronicsDraftPublish({
      master: goodMaster(),
      listings: [listing('fptshop')],
      publishedCategoryIds,
    });
  assert.equal(run([CATEGORY_ID, 'other']).publishable, true);
  assert.equal(run([` ${CATEGORY_ID} `]).publishable, true);
  assert.deepEqual(run(['other']).blockers, ['no_category']);
  assert.deepEqual(run([]).blockers, ['no_category']);
  assert.deepEqual(run([7 as never, null as never]).blockers, ['no_category']);
  assert.equal(run(undefined).publishable, true);
  // A failed fetch of the published categories must not turn the check off.
  for (const bad of [null, 'cat', 7, {}]) {
    assert.deepEqual(run(bad as never).blockers, ['no_category'], JSON.stringify(bad));
  }
  const throwing = {
    master: goodMaster(),
    listings: [listing('fptshop')],
    get publishedCategoryIds(): readonly string[] {
      throw new Error('getter trap');
    },
  };
  assert.deepEqual(evaluateElectronicsDraftPublish(throwing).blockers, ['no_category']);
});

test('no image blocks: no usable http(s) URL on the master or its crawled listings (DOS/Rate#3573)', () => {
  const run = (master: Record<string, unknown>, listings: PublishListing[] = [listing('a')]) =>
    evaluateElectronicsDraftPublish({
      master: { model_key: SOURCED_KEY, category_id: CATEGORY_ID, ...master } as never,
      listings,
    });
  const noImage = ['no_image'];
  assert.deepEqual(run({}).blockers, noImage);
  assert.deepEqual(run({ images: [], thumbnail: null }).blockers, noImage);
  assert.deepEqual(run({ images: ['', '  ', null], thumbnail: '' }).blockers, noImage);
  for (const bad of [
    'ftp://cdn.example.com/a.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '/relative/a.jpg',
    'https://user:pw@cdn.example.com/a.jpg',
    'https://',
    'https://cdn.example.com/a\u0000.jpg',
    `https://cdn.example.com/${'a'.repeat(2100)}`,
  ]) {
    assert.deepEqual(run({ images: [bad], thumbnail: bad }).blockers, noImage, bad);
  }
  assert.deepEqual(run({ images: 'https://cdn.example.com/a.jpg' }).blockers, noImage);
  assert.equal(run({ images: [IMAGE] }).publishable, true);
  assert.equal(run({ thumbnail: IMAGE }).publishable, true);
  assert.equal(run({ images: [null, IMAGE] }).publishable, true);
});

test('an image on a crawled listing counts; one on a foreign or non-crawl listing does not', () => {
  const run = (listings: PublishListing[]) =>
    evaluateElectronicsDraftPublish({
      master: { model_key: SOURCED_KEY, category_id: CATEGORY_ID, images: [], thumbnail: null },
      listings,
    });
  assert.equal(run([listing('fptshop', { images: [IMAGE] })]).publishable, true);
  assert.deepEqual(run([listing('fptshop'), listing('b', { images: [IMAGE] })]).blockers, []);
  assert.deepEqual(run([listing('fptshop', { origin: 'seed', images: [IMAGE] })]).blockers, [
    'no_crawled_listing',
    'no_image',
  ]);
  assert.deepEqual(run([listing('fptshop', { currency: 'USD', images: [IMAGE] })]).blockers, [
    'no_crawled_listing',
    'no_image',
  ]);
  assert.deepEqual(run([listing('fptshop', { images: ['ftp://x/a.jpg', ''] })]).blockers, [
    'no_image',
  ]);
});

test('all four blockers are reported together, and a fully good draft has none', () => {
  const d = evaluateElectronicsDraftPublish({
    master: { model_key: 'khac:no-such-model:128gb' },
    listings: [],
  });
  assert.deepEqual(d.blockers, [
    'seed_not_sourced',
    'no_crawled_listing',
    'no_category',
    'no_image',
  ]);
  assert.match(d.reason, /category_id is missing/);
  assert.match(d.reason, /no usable http\(s\) image/);
  const ok = decide([listing('fptshop')]);
  assert.match(ok.reason, /sourced seed, category, image and 1 crawled listing/);
});

test('price and stock still never block a draft that has its category and image', () => {
  const d = decide([listing('fptshop', { price_current: null, availability: 'out_of_stock' })]);
  assert.equal(d.publishable, true);
});

test('fully sourced: a group is covered by itself, a field path or nothing else', () => {
  const base = {
    model_key: 'acme:phone:128gb',
    specifications: { display: { size_inch: 6.1 }, battery: { capacity_mah: 4000 } },
  };
  const url = 'https://example.com/spec';
  assert.equal(isFullySourcedSeed({ ...base, sources: { display: url, battery: url } }), true);
  assert.equal(
    isFullySourcedSeed({
      ...base,
      sources: { 'display.size_inch': url, 'battery.capacity_mah': url },
    }),
    true
  );
  // A sibling group with a similar prefix is not a source.
  assert.equal(
    isFullySourcedSeed({ ...base, sources: { display: url, battery_extra: url } }),
    false
  );
  assert.equal(isFullySourcedSeed({ ...base, sources: undefined }), false);
  // Only https URLs count.
  assert.equal(
    isFullySourcedSeed({ ...base, sources: { display: url, battery: 'http://example.com/a' } }),
    false
  );
  assert.equal(
    isFullySourcedSeed({ ...base, sources: { display: url, battery: 'not a url' } }),
    false
  );
  // A seed with no spec group is not "fully sourced".
  assert.equal(
    isFullySourcedSeed({ model_key: 'a:b:1gb', specifications: {}, sources: {} }),
    false
  );
  // Metadata keys and unset groups need no source.
  assert.equal(
    isFullySourcedSeed({
      model_key: 'a:b:1gb',
      specifications: {
        category_slug: 'smartphones',
        display: { size_inch: 6 },
        battery: undefined,
      },
      sources: { display: url },
    }),
    true
  );
});

test('isSourcedSeedModelKey: every registered sourced seed is recognised', () => {
  const seeds = SOURCED_SEED_SETS.flat();
  assert.ok(seeds.length >= 6);
  for (const seed of seeds) {
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
    assert.equal(isSourcedSeedModelKey(` ${seed.model_key.toUpperCase()} `), true, seed.model_key);
  }
  assert.equal(isSourcedSeedModelKey(''), false);
  assert.equal(isSourcedSeedModelKey('unknown:model:1gb'), false);
});

test('a flagship seed outside the sourced seed files is not treated as sourced', () => {
  const sourced = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  const hand = FLAGSHIP_DEVICES_TO_SEED.filter(s => !sourced.has(s.model_key));
  assert.ok(hand.length > 0);
  for (const seed of hand)
    assert.equal(isSourcedSeedModelKey(seed.model_key), false, seed.model_key);
});

test('SOURCED_SEED_SETS registers every flagship-seed-sourced-* file', async () => {
  const dir = fileURLToPath(new URL('..', import.meta.url));
  const files = fs.readdirSync(dir).filter(f => /^flagship-seed-sourced-.*\.ts$/.test(f));
  assert.ok(files.length >= 3);
  const registered = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const file of files) {
    const mod = (await import(`../${file.replace(/\.ts$/, '.js')}`)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      if (!Array.isArray(value)) continue;
      for (const seed of value as SeedProvenance[]) {
        assert.ok(registered.has(seed.model_key), `${file}: ${seed.model_key} is not registered`);
        assert.equal(
          isFullySourcedSeed(seed),
          true,
          `${file}: ${seed.model_key} is not fully sourced`
        );
      }
    }
  }
});

test('dual-variant tablet seeds (has_5g: null) remain fully sourced and publishable (#2027)', () => {
  const dualKey = 'apple:ipad-air-m4-11:128gb';
  const laptopKey = 'apple:macbook-air-m5-13:512gb';
  const dualSeed = SOURCED_SEED_SETS.flat().find(s => s.model_key === dualKey);
  const laptopSeed = SOURCED_SEED_SETS.flat().find(s => s.model_key === laptopKey);
  const phoneSeed = SOURCED_SEED_SETS.flat().find(s => s.model_key === SOURCED_KEY);
  assert.equal(dualSeed?.has_5g, null);
  assert.equal(laptopSeed?.has_5g, false);
  assert.equal(phoneSeed?.has_5g, true);

  for (const key of [dualKey, laptopKey, SOURCED_KEY]) {
    assert.equal(isSourcedSeedModelKey(key), true, key);
    const d = decide([listing('fptshop'), listing('hoanghamobile')], key);
    assert.equal(d.publishable, true, key);
  }
});
