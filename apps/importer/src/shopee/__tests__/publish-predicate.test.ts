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

function decide(listings: PublishListing[], modelKey = SOURCED_KEY, floor = FLOOR) {
  return evaluateElectronicsDraftPublish({
    master: { model_key: modelKey },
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
  assert.equal(
    isDraftPublishable({ master: { model_key: SOURCED_KEY }, listings: [listing('a')] }),
    true
  );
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
    master: { model_key: 'acme:phone:128gb' },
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
