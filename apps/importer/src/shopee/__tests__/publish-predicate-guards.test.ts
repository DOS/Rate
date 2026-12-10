/**
 * Hardening tests for DOS/Rate#2897: prototype pollution, sparse arrays,
 * non-plain objects, throwing getters, unsafe keys, and numeric bounds
 * in the electronics draft publish predicate.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import {
  MIN_PUBLISH_LISTINGS,
  evaluateElectronicsDraftPublish,
  isDraftPublishable,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  qualifyingChains,
  unsourcedSpecGroups,
  type PublishListing,
  type PublishPredicateInput,
  type SeedProvenance,
} from '../publish-predicate.js';

const SOURCED_KEY = 'apple:iphone-17e:256gb';
const FLOOR = 1_000_000;
const SPEC_URL = 'https://example.com/spec';

const validListing = (
  platform: string,
  overrides: Partial<PublishListing> = {}
): PublishListing => ({
  platform,
  price_current: 15_000_000,
  currency: 'VND',
  availability: 'in_stock',
  origin: 'crawl',
  ...overrides,
});

const validSeed = (model_key = 'acme:phone:128gb'): SeedProvenance => ({
  model_key,
  specifications: { display: { size_inch: 6.1 } },
  sources: { display: SPEC_URL },
});

function withPollutedPrototype(
  proto: object,
  entries: Record<string, unknown>,
  run: () => void
): void {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) {
        Object.defineProperty(proto, key, descriptor);
      } else {
        delete (proto as Record<string, unknown>)[key];
      }
    }
  }
}

function throwingGetterObject(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom on ${key}`);
    },
  });
  return obj;
}

class CustomSeed {
  model_key = 'acme:phone:128gb';
  specifications = { display: { size_inch: 6.1 } };
  sources = { display: SPEC_URL };
}

class CustomListing {
  platform = 'fptshop';
  price_current = 15_000_000;
  currency = 'VND';
  availability = 'in_stock';
  origin = 'crawl';
}

test('unsourcedSpecGroups and isFullySourcedSeed reject non-plain objects and unsafe keys', () => {
  for (const bad of [
    null,
    undefined,
    42,
    'acme:phone:128gb',
    true,
    [],
    new Date(),
    new Map(),
    new CustomSeed(),
  ]) {
    assert.deepEqual(unsourcedSpecGroups(bad as unknown as SeedProvenance), []);
    assert.equal(isFullySourcedSeed(bad as unknown as SeedProvenance), false);
  }

  for (const badKey of [
    '',
    '   ',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    ' VALUEOF ',
  ]) {
    const seed = validSeed(badKey);
    assert.deepEqual(unsourcedSpecGroups(seed), [], badKey);
    assert.equal(isFullySourcedSeed(seed), false, badKey);
  }

  // Non-plain specifications or sources are rejected.
  assert.equal(
    isFullySourcedSeed({
      model_key: 'acme:phone:128gb',
      specifications: new Map([
        ['display', { size_inch: 6.1 }],
      ]) as unknown as SeedProvenance['specifications'],
      sources: { display: SPEC_URL },
    }),
    false
  );
  assert.equal(
    isFullySourcedSeed({
      model_key: 'acme:phone:128gb',
      specifications: { display: { size_inch: 6.1 } },
      sources: new Map([['display', SPEC_URL]]) as unknown as Record<string, string>,
    }),
    false
  );

  // Unsafe keys defined directly on specifications/sources are skipped.
  const specsWithProto = {};
  Object.defineProperty(specsWithProto, '__proto__', {
    value: { size_inch: 6.1 },
    enumerable: true,
  });
  Object.defineProperty(specsWithProto, 'constructor', {
    value: { size_inch: 6.1 },
    enumerable: true,
  });
  assert.equal(
    isFullySourcedSeed({
      model_key: 'acme:phone:128gb',
      specifications: specsWithProto as SeedProvenance['specifications'],
      sources: { ['__proto__']: SPEC_URL, constructor: SPEC_URL },
    }),
    false
  );

  // Null-prototype records remain valid.
  const nullProtoSeed = Object.assign(Object.create(null) as Record<string, unknown>, {
    model_key: 'acme:phone:128gb',
    specifications: Object.assign(Object.create(null) as Record<string, unknown>, {
      display: { size_inch: 6.1 },
    }),
    sources: Object.assign(Object.create(null) as Record<string, unknown>, {
      display: SPEC_URL,
    }),
  });
  assert.deepEqual(unsourcedSpecGroups(nullProtoSeed as unknown as SeedProvenance), []);
  assert.equal(isFullySourcedSeed(nullProtoSeed as unknown as SeedProvenance), true);
});

test('unsourcedSpecGroups and isFullySourcedSeed ignore Object.prototype pollution and throwing getters', () => {
  withPollutedPrototype(
    Object.prototype,
    {
      model_key: 'acme:polluted:128gb',
      specifications: { display: { size_inch: 6.1 } },
      sources: { display: SPEC_URL },
      display: SPEC_URL,
      camera: { main_mp: 48 },
    },
    () => {
      assert.equal(isFullySourcedSeed({} as unknown as SeedProvenance), false);
      assert.equal(
        isFullySourcedSeed({
          model_key: 'acme:phone:128gb',
          specifications: { display: { size_inch: 6.1 } },
          sources: {},
        }),
        false
      );
      assert.deepEqual(
        unsourcedSpecGroups({
          model_key: 'acme:phone:128gb',
          specifications: { display: { size_inch: 6.1 } },
          sources: {},
        }),
        ['display']
      );
      // Polluted extra spec group on Object.prototype does not taint a valid seed.
      assert.deepEqual(unsourcedSpecGroups(validSeed()), []);
      assert.equal(isFullySourcedSeed(validSeed()), true);
    }
  );

  const throwingModelKey = throwingGetterObject('model_key', {
    specifications: { display: { size_inch: 6.1 } },
    sources: { display: SPEC_URL },
  });
  assert.equal(isFullySourcedSeed(throwingModelKey as unknown as SeedProvenance), false);
  assert.deepEqual(unsourcedSpecGroups(throwingModelKey as unknown as SeedProvenance), []);

  const throwingSpecProp = {
    model_key: 'acme:phone:128gb',
    specifications: throwingGetterObject('display'),
    sources: { display: SPEC_URL },
  };
  assert.equal(isFullySourcedSeed(throwingSpecProp as unknown as SeedProvenance), false);

  // Mixed valid sourced group + throwing getter group must fail closed.
  const mixedThrowingSpecProp = {
    model_key: 'acme:phone:128gb',
    specifications: throwingGetterObject('display', { camera: { main_mp: 48 } }),
    sources: { camera: SPEC_URL },
  };
  assert.deepEqual(unsourcedSpecGroups(mixedThrowingSpecProp as unknown as SeedProvenance), []);
  assert.equal(isFullySourcedSeed(mixedThrowingSpecProp as unknown as SeedProvenance), false);

  const throwingSourceProp = {
    model_key: 'acme:phone:128gb',
    specifications: { display: { size_inch: 6.1 } },
    sources: throwingGetterObject('display'),
  };
  assert.deepEqual(unsourcedSpecGroups(throwingSourceProp as unknown as SeedProvenance), [
    'display',
  ]);
  assert.equal(isFullySourcedSeed(throwingSourceProp as unknown as SeedProvenance), false);

  const mixedThrowingSourceProp = {
    model_key: 'acme:phone:128gb',
    specifications: { camera: { main_mp: 48 } },
    sources: throwingGetterObject('display', { camera: SPEC_URL }),
  };
  assert.deepEqual(unsourcedSpecGroups(mixedThrowingSourceProp as unknown as SeedProvenance), [
    'camera',
  ]);
  assert.equal(isFullySourcedSeed(mixedThrowingSourceProp as unknown as SeedProvenance), false);

  // Proxy with throwing ownKeys trap on specifications or sources must fail closed.
  const throwingOwnKeysProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('ownKeys boom');
      },
    }
  );
  const proxySpecsSeed = {
    model_key: 'acme:phone:128gb',
    specifications: throwingOwnKeysProxy,
    sources: { camera: SPEC_URL },
  };
  assert.deepEqual(unsourcedSpecGroups(proxySpecsSeed as unknown as SeedProvenance), []);
  assert.equal(isFullySourcedSeed(proxySpecsSeed as unknown as SeedProvenance), false);

  const proxySourcesSeed = {
    model_key: 'acme:phone:128gb',
    specifications: { camera: { main_mp: 48 } },
    sources: throwingOwnKeysProxy,
  };
  assert.deepEqual(unsourcedSpecGroups(proxySourcesSeed as unknown as SeedProvenance), ['camera']);
  assert.equal(isFullySourcedSeed(proxySourcesSeed as unknown as SeedProvenance), false);
});

test('isSourcedSeedModelKey guards unsafe keys, non-arrays, sparse arrays, and prototype pollution', () => {
  for (const bad of [null, undefined, 123, {}, []]) {
    assert.equal(isSourcedSeedModelKey(bad as unknown as string), false);
  }
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype', 'toString', ' CONSTRUCTOR ']) {
    assert.equal(isSourcedSeedModelKey(unsafeKey, [validSeed(unsafeKey)]), false);
  }

  for (const badSeeds of [null, {}, 'not-an-array', new Set([validSeed()])]) {
    assert.equal(
      isSourcedSeedModelKey('acme:phone:128gb', badSeeds as unknown as SeedProvenance[]),
      false
    );
  }

  // Sparse arrays and Array.prototype hole pollution must be ignored.
  withPollutedPrototype(Array.prototype, { 0: validSeed('acme:hole:128gb') }, () => {
    const holey = new Array<SeedProvenance>(2);
    assert.equal(isSourcedSeedModelKey('acme:hole:128gb', holey), false);

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, validSeed('acme:own:128gb')] as unknown as SeedProvenance[];
    assert.equal(isSourcedSeedModelKey('acme:hole:128gb', sparse), false);
    assert.equal(isSourcedSeedModelKey('acme:own:128gb', sparse), true);
  });

  // Custom seed list containing non-plain objects and throwing getters never crashes.
  const mixedSeeds = [
    null,
    new Date(),
    new CustomSeed(),
    throwingGetterObject('model_key'),
    validSeed('acme:safe:128gb'),
  ] as unknown as SeedProvenance[];
  assert.equal(isSourcedSeedModelKey('acme:safe:128gb', mixedSeeds), true);
  assert.equal(isSourcedSeedModelKey('acme:phone:128gb', mixedSeeds), false);

  // Huge sparse array is bounded by the 20_000 element ceiling.
  const hugeSparse = new Array<SeedProvenance>(100_000);
  hugeSparse[25_000] = validSeed('acme:beyond-cap:128gb');
  assert.equal(isSourcedSeedModelKey('acme:beyond-cap:128gb', hugeSparse), false);
});

test('qualifyingChains guards non-arrays, sparse arrays, prototype pollution, non-plain listings, and invalid bounds', () => {
  for (const badListings of [null, undefined, {}, new Map(), 'fptshop']) {
    assert.deepEqual(qualifyingChains(badListings as unknown as PublishListing[], FLOOR), []);
  }

  withPollutedPrototype(Array.prototype, { 1: validListing('hoanghamobile') }, () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [validListing('fptshop'), ,] as unknown as PublishListing[];
    assert.deepEqual(qualifyingChains(sparse, FLOOR), ['fptshop']);
  });

  withPollutedPrototype(
    Object.prototype,
    {
      platform: 'fptshop',
      chain: 'hoanghamobile',
      availability: 'in_stock',
      price_current: 15_000_000,
      origin: 'extension',
      currency: 'USD',
      stock: 0,
    },
    () => {
      // Empty object cannot borrow polluted listing fields from Object.prototype.
      assert.deepEqual(qualifyingChains([{} as unknown as PublishListing], FLOOR), []);
      // Valid listing with own fields is not tainted by polluted origin/currency/stock.
      assert.deepEqual(qualifyingChains([validListing('cellphones')], FLOOR), ['cellphones']);
    }
  );

  // Non-plain listings, throwing getters, and unsafe chain/platform keys are excluded.
  const adversarial = [
    null,
    new Date(),
    new Map(),
    new CustomListing(),
    throwingGetterObject('price_current', { platform: 'a', availability: 'in_stock' }),
    throwingGetterObject('availability', { platform: 'b', price_current: 15_000_000 }),
    throwingGetterObject('platform', { price_current: 15_000_000, availability: 'in_stock' }),
    throwingGetterObject('chain', {
      platform: 'c',
      price_current: 15_000_000,
      availability: 'in_stock',
    }),
    throwingGetterObject('origin', {
      platform: 'd',
      price_current: 15_000_000,
      availability: 'in_stock',
    }),
    throwingGetterObject('currency', {
      platform: 'e',
      price_current: 15_000_000,
      availability: 'in_stock',
    }),
    throwingGetterObject('stock', {
      platform: 'f',
      price_current: 15_000_000,
      availability: 'in_stock',
    }),
    validListing('__proto__'),
    validListing('constructor'),
    validListing('fptshop', { chain: '__proto__' }),
    validListing('fptshop', { chain: 'toString' }),
    validListing('cellphones', { price_current: MAX_VALID_VND_PRICE + 1 }),
    validListing('cellphones', { price_current: true as unknown as number }),
    validListing('cellphones', {
      price_current: { valueOf: () => 15_000_000 } as unknown as number,
    }),
    validListing('hoanghamobile'),
  ] as unknown as PublishListing[];
  // Price, stock and availability are never read (DOS/Rate#3487), so getters on them cannot throw
  // and junk prices still count; chain, origin and currency getters still exclude the row.
  assert.deepEqual(qualifyingChains(adversarial, FLOOR), [
    'a',
    'b',
    'cellphones',
    'f',
    'hoanghamobile',
  ]);

  // The price floor argument is ignored, whatever its type.
  assert.deepEqual(qualifyingChains([validListing('fptshop')], '1000000' as unknown as number), [
    'fptshop',
  ]);
  assert.deepEqual(qualifyingChains([validListing('fptshop')], null as unknown as number), [
    'fptshop',
  ]);
});

const GOOD_IMAGE = 'https://cdn.example.com/p/a.jpg';
/** A master with a category and an image, so only the seed and the listings decide (#3573). */
const goodMaster = (modelKey: string) => ({
  model_key: modelKey,
  category_id: '11111111-1111-4111-8111-111111111111',
  images: [GOOD_IMAGE],
  thumbnail: GOOD_IMAGE,
});

test('evaluateElectronicsDraftPublish and isDraftPublishable block polluted and malformed inputs', () => {
  for (const badInput of [null, undefined, 123, 'input', [], new Date(), new Map()]) {
    const decision = evaluateElectronicsDraftPublish(badInput as unknown as PublishPredicateInput);
    assert.equal(decision.publishable, false);
    assert.deepEqual(decision.chains, []);
    assert.equal(decision.seedSourced, false);
    assert.equal(decision.qualifyingListingCount, 0);
    assert.equal(isDraftPublishable(badInput as unknown as PublishPredicateInput), false);
  }

  withPollutedPrototype(
    Object.prototype,
    {
      master: goodMaster(SOURCED_KEY),
      model_key: SOURCED_KEY,
      listings: [validListing('fptshop'), validListing('hoanghamobile')],
      categoryPriceFloor: FLOOR,
      seeds: [validSeed('acme:polluted:128gb')],
      platform: 'fptshop',
      chain: 'hoanghamobile',
      availability: 'in_stock',
      price_current: 15_000_000,
    },
    () => {
      const emptyInput = evaluateElectronicsDraftPublish({} as unknown as PublishPredicateInput);
      assert.equal(emptyInput.publishable, false);
      assert.deepEqual(emptyInput.blockers, [
        'seed_not_sourced',
        'no_crawled_listing',
        'no_category',
        'no_image',
      ]);
      assert.equal(isDraftPublishable({} as unknown as PublishPredicateInput), false);

      // Unseeded model cannot gain seedSourced=true from polluted Object.prototype.seeds.
      const pollutedSeeds = evaluateElectronicsDraftPublish({
        master: goodMaster('acme:polluted:128gb'),
        listings: [validListing('fptshop'), validListing('hoanghamobile')],
        categoryPriceFloor: FLOOR,
      });
      assert.equal(pollutedSeeds.seedSourced, false);
      assert.equal(pollutedSeeds.publishable, false);

      // Empty listings cannot pass via polluted Object.prototype fields.
      const pollutedListings = evaluateElectronicsDraftPublish({
        master: goodMaster(SOURCED_KEY),
        listings: [{} as unknown as PublishListing, {} as unknown as PublishListing],
        categoryPriceFloor: FLOOR,
      });
      assert.deepEqual(pollutedListings.chains, []);
      assert.equal(pollutedListings.publishable, false);
    }
  );

  // Sparse listings + Array.prototype pollution cannot supply a second listing.
  withPollutedPrototype(Array.prototype, { 1: validListing('hoanghamobile') }, () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [validListing('fptshop'), ,] as unknown as PublishListing[];
    const decision = evaluateElectronicsDraftPublish({
      master: goodMaster(SOURCED_KEY),
      listings: sparse,
      categoryPriceFloor: FLOOR,
    });
    assert.equal(decision.publishable, true);
    assert.deepEqual(decision.chains, ['fptshop']);
    assert.equal(decision.qualifyingListingCount, 1);
    assert.deepEqual(decision.blockers, []);
  });

  // Throwing getters on top-level input fields fail closed without throwing.
  for (const field of ['master', 'listings', 'seeds'] as const) {
    const input = throwingGetterObject(field, {
      master: goodMaster(SOURCED_KEY),
      listings: [validListing('fptshop'), validListing('hoanghamobile')],
      categoryPriceFloor: FLOOR,
    });
    const decision = evaluateElectronicsDraftPublish(input as unknown as PublishPredicateInput);
    assert.equal(decision.publishable, false, field);
  }

  // Throwing getter on master.model_key fails closed.
  const throwingMasterKey = evaluateElectronicsDraftPublish({
    master: throwingGetterObject('model_key') as unknown as { model_key: string },
    listings: [validListing('fptshop'), validListing('hoanghamobile')],
    categoryPriceFloor: FLOOR,
  });
  assert.equal(throwingMasterKey.seedSourced, false);
  assert.equal(throwingMasterKey.publishable, false);

  // The price floor is ignored: an invalid one neither blocks nor allows publishing.
  for (const badFloor of [Number.NaN, -1, Infinity, '1000000' as unknown as number]) {
    const decision = evaluateElectronicsDraftPublish({
      master: goodMaster(SOURCED_KEY),
      listings: [validListing('fptshop'), validListing('hoanghamobile')],
      categoryPriceFloor: badFloor,
    });
    assert.equal(decision.publishable, true);
    assert.deepEqual(decision.blockers, []);
  }
});

test('valid publish and block parity remains identical after hardening', () => {
  assert.equal(MIN_PUBLISH_LISTINGS, 1);

  const publishable = evaluateElectronicsDraftPublish({
    master: goodMaster(SOURCED_KEY),
    listings: [
      validListing('fptshop'),
      validListing('fptshop', { price_current: 16_000_000 }),
      validListing('hoanghamobile'),
    ],
    categoryPriceFloor: FLOOR,
  });
  assert.equal(publishable.publishable, true);
  assert.deepEqual(publishable.blockers, []);
  assert.deepEqual(publishable.chains, ['fptshop', 'hoanghamobile']);
  assert.equal(publishable.seedSourced, true);
  assert.equal(publishable.qualifyingListingCount, 3);

  const blockedNoListing = evaluateElectronicsDraftPublish({
    master: goodMaster(SOURCED_KEY),
    listings: [],
    categoryPriceFloor: FLOOR,
  });
  assert.equal(blockedNoListing.publishable, false);
  assert.deepEqual(blockedNoListing.blockers, ['no_crawled_listing']);

  const blockedUnseeded = evaluateElectronicsDraftPublish({
    master: goodMaster('unknown:model:128gb'),
    listings: [validListing('fptshop'), validListing('hoanghamobile')],
    categoryPriceFloor: FLOOR,
  });
  assert.equal(blockedUnseeded.publishable, false);
  assert.deepEqual(blockedUnseeded.blockers, ['seed_not_sourced']);
});

test('category and image cannot be borrowed from a polluted prototype or a throwing getter (#3573)', () => {
  const listings = [validListing('fptshop')];
  withPollutedPrototype(
    Object.prototype,
    {
      category_id: '11111111-1111-4111-8111-111111111111',
      images: [GOOD_IMAGE],
      thumbnail: GOOD_IMAGE,
      publishedCategoryIds: [],
    },
    () => {
      const decision = evaluateElectronicsDraftPublish({
        master: { model_key: SOURCED_KEY },
        listings,
      });
      assert.deepEqual(decision.blockers, ['no_category', 'no_image']);
      // A polluted publishedCategoryIds must not hide or add a category either.
      const withCategory = evaluateElectronicsDraftPublish({
        master: goodMaster(SOURCED_KEY),
        listings,
      });
      assert.deepEqual(withCategory.blockers, []);
    }
  );

  withPollutedPrototype(Array.prototype, { 0: GOOD_IMAGE }, () => {
    const decision = evaluateElectronicsDraftPublish({
      master: {
        model_key: SOURCED_KEY,
        category_id: '11111111-1111-4111-8111-111111111111',
        // eslint-disable-next-line no-sparse-arrays
        images: [,] as unknown as string[],
      },
      listings,
    });
    assert.deepEqual(decision.blockers, ['no_image']);
  });

  for (const field of ['category_id', 'images', 'thumbnail'] as const) {
    const master = throwingGetterObject(field, goodMaster(SOURCED_KEY));
    const decision = evaluateElectronicsDraftPublish({
      master: master as unknown as PublishPredicateInput['master'],
      listings,
    });
    // images and thumbnail back each other up; a category has no substitute.
    assert.equal(decision.publishable, field !== 'category_id', field);
  }

  const throwingListingImages = throwingGetterObject('images', {
    ...validListing('fptshop'),
  });
  const viaListing = evaluateElectronicsDraftPublish({
    master: {
      model_key: SOURCED_KEY,
      category_id: '11111111-1111-4111-8111-111111111111',
    },
    listings: [throwingListingImages as unknown as PublishListing],
  });
  assert.deepEqual(viaListing.blockers, ['no_image']);
});
