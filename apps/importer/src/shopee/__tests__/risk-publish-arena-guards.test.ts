/**
 * Hardening tests for DOS/Rate#3248:
 * - merchant-review-risk.ts
 * - publish-predicate.ts
 * - arena-spec-syncer.ts
 *
 * Covers plain-object checks, own-property reads, prototype pollution & setter-trap isolation,
 * revoked Proxies, throwing getters, deterministic Proxy hole-watch sparse-array safety,
 * numeric safety (NaN / Infinity / -0 / hex / overflow), UTF-16 surrogate safety,
 * oversized HTML/string bounds, and HTTPS/SSRF URL enforcement.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import type {
  AiReviewAnalyzer,
  MerchantRiskEvaluation,
  MerchantRiskInput,
} from '../ai-review-analyzer.js';
import {
  loadAndScoreMerchant,
  mapStoredReview,
  normalizeSafeId,
  scoreMerchants,
  scoreSellerReviewRisk,
  strongestPriceAnomaly,
  toValidPrice,
  uniqueIds,
  type MerchantRow,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';
import {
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
import {
  ArenaSpecSyncer,
  MAX_ARENA_CATALOG_ITEMS,
  MAX_ARENA_HTML_LENGTH,
  biometricsFromSensors,
  countPopulatedFieldGroups,
  extractGsmArenaDataSpecs,
  extractPhoneArenaTableSpecs,
  parseArenaMemoryVariants,
  parseGsmArenaBrandCatalogHtml,
  parseGsmArenaHtmlToSpecs,
  parsePhoneArenaCatalogHtml,
  splitCameraModulesToPhoneArenaFormat,
  syncArenaSpecsToItem,
  type ArenaSyncedDeviceSpec,
} from '../arena-spec-syncer.js';
import type { RateSupabaseClient } from '../types.js';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeHoleWatchSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const backing = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    backing[idx] = val;
    populated.add(String(idx));
  }
  const probedHoles: string[] = [];
  const isIndexKey = (prop: PropertyKey): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);

  const proxy = new Proxy(backing, {
    get(target, prop, receiver) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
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

function withPollutedObjectPrototype<T>(
  descriptors: Record<string, PropertyDescriptor>,
  fn: () => T
): T {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(descriptors)) {
    prev.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    for (const [key, desc] of Object.entries(descriptors)) {
      Object.defineProperty(Object.prototype, key, desc);
    }
    return fn();
  } finally {
    for (const key of Object.keys(descriptors)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
    for (const [key, oldDesc] of prev.entries()) {
      if (oldDesc) {
        Object.defineProperty(Object.prototype, key, oldDesc);
      }
    }
  }
}

class CustomBox {
  public id = 'm-1';
  public model_key = 'acme:box:128gb';
}

// ---------------------------------------------------------------------------
// 1. merchant-review-risk.ts
// ---------------------------------------------------------------------------

test('merchant-review-risk: normalizeSafeId, uniqueIds, and toValidPrice reject hostile inputs and sparse holes', () => {
  assert.equal(normalizeSafeId('merchant-123'), 'merchant-123');
  assert.equal(normalizeSafeId('bad-\uD800-id'), null);
  assert.equal(normalizeSafeId('\uDC00-bad'), null);
  assert.equal(normalizeSafeId('a'.repeat(600)), null);
  assert.equal(normalizeSafeId('__proto__'), null);
  assert.equal(normalizeSafeId('constructor'), null);
  assert.equal(normalizeSafeId('prototype'), null);
  assert.equal(normalizeSafeId('toJSON'), null);
  assert.equal(normalizeSafeId(makeRevokedProxy({})), null);

  assert.deepEqual(uniqueIds(makeRevokedProxy([]) as unknown as string[]), []);
  assert.deepEqual(uniqueIds(new Set(['a', 'b']) as unknown as string[]), []);

  const sparseIds = makeHoleWatchSparseArray<string | null>(1_000_000, [
    [3, 'shop-b'],
    [120, 'shop-a'],
    [999_999, 'bad-\uD800'],
  ]);
  assert.deepEqual(uniqueIds(sparseIds.array), ['shop-a', 'shop-b']);
  assert.deepEqual(sparseIds.probedHoles, []);

  assert.equal(toValidPrice(Number.NaN), 0);
  assert.equal(toValidPrice(Number.POSITIVE_INFINITY), 0);
  assert.equal(toValidPrice(Number.NEGATIVE_INFINITY), 0);
  assert.equal(toValidPrice(-500), 0);
  assert.ok(Object.is(toValidPrice(-0), 0));
  assert.ok(Object.is(toValidPrice('-0'), 0));
  assert.equal(toValidPrice('0x10000'), 0);
  assert.equal(toValidPrice('100000\uD800'), 0);
  assert.equal(toValidPrice(MAX_VALID_VND_PRICE + 1), 0);
  assert.equal(toValidPrice('15000000'), 15_000_000);
});

test('merchant-review-risk: mapStoredReview rejects non-plain objects, survives throwing getters, heals surrogates, and ignores sparse holes', () => {
  for (const hostile of [
    null,
    undefined,
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomBox(),
    makeRevokedProxy({ id: 'r1' }),
  ]) {
    assert.equal(mapStoredReview(hostile as unknown as ReviewRow), null);
  }

  const nullProtoRow = Object.create(null) as Record<string, unknown>;
  nullProtoRow.id = 'rev-null-proto';
  nullProtoRow.product_id = 'p-1';
  nullProtoRow.rating_star = 4;
  nullProtoRow.comment = `${'a'.repeat(3999)}\uD83D\uDE00tail\uD800`;
  nullProtoRow.review_flags = Object.assign(Object.create(null) as Record<string, unknown>, {
    verdict: 'authentic',
    flag_category: 'authentic',
    include_in_rating: true,
  });

  const mappedNull = mapStoredReview(nullProtoRow as unknown as ReviewRow);
  assert.ok(mappedNull);
  assert.equal(mappedNull.result.review_id, 'rev-null-proto');
  assert.equal(mappedNull.raw.rating_star, 4);
  // 3999 'a' + emoji would exceed 4000 UTF-16 code units, so surrogate-safe clip stops at 3999.
  const comment = mappedNull.raw.comment ?? '';
  assert.equal(comment.length, 3999);
  assert.equal(comment.charCodeAt(comment.length - 1), 0x61);

  const loneComment = mapStoredReview({
    id: 'rev-lone',
    product_id: 'p-1',
    rating_star: 5,
    comment: 'good \uD800 product \uDC00!',
    review_flags: null,
  });
  assert.ok(loneComment);
  assert.equal(loneComment.raw.comment, 'good  product !');

  const sparseFlags = makeHoleWatchSparseArray<{
    verdict?: string;
    flag_category?: string;
    include_in_rating?: boolean;
  }>(50_000, [[4, { verdict: 'suspicious', flag_category: 'low_value_coin_spam' }]]);
  const mappedSparse = mapStoredReview({
    id: 'rev-sparse',
    product_id: 'p-1',
    rating_star: 3,
    comment: 'ok',
    review_flags: sparseFlags.array,
  });
  assert.ok(mappedSparse);
  assert.equal(mappedSparse.result.verdict, 'suspicious');
  assert.deepEqual(sparseFlags.probedHoles, []);

  const revokedFlags = mapStoredReview({
    id: 'rev-revoked-flags',
    product_id: 'p-1',
    rating_star: 5,
    comment: 'ok',
    review_flags: makeRevokedProxy([]) as unknown as ReviewRow['review_flags'],
  });
  assert.ok(revokedFlags);
  assert.equal(revokedFlags.result.verdict, 'authentic');

  const throwingRow = withThrowingGetter(
    withThrowingGetter(
      { id: 'rev-throw', product_id: 'p-1', rating_star: 5, comment: 'ok', review_flags: null },
      'comment'
    ),
    'rating_star'
  );
  const mappedThrow = mapStoredReview(throwingRow as unknown as ReviewRow);
  assert.ok(mappedThrow);
  assert.equal(mappedThrow.raw.rating_star, 5);
  assert.equal(mappedThrow.raw.comment, '');

  const mappedPolluted = withPollutedObjectPrototype(
    {
      verdict: { value: 'fake', configurable: true, enumerable: true, writable: true },
      flag_category: {
        value: 'seeding_fake',
        configurable: true,
        enumerable: true,
        writable: true,
      },
      0: {
        configurable: true,
        set() {
          throw new Error('Object.prototype[0] setter trap triggered');
        },
      },
    },
    () =>
      mapStoredReview({
        id: 'rev-polluted',
        product_id: 'p-1',
        rating_star: 5,
        comment: 'clean',
        review_flags: {},
      })
  );
  assert.ok(mappedPolluted);
  assert.equal(mappedPolluted.result.verdict, 'authentic');
});

test('merchant-review-risk: strongestPriceAnomaly and scoreMerchants guard sparse arrays, -0, surrogates, and prototype traps', () => {
  assert.equal(
    strongestPriceAnomaly(
      makeRevokedProxy({}) as unknown as MerchantRow,
      [],
      new Map(),
      new Map(),
      new Map()
    ),
    null
  );

  const sparseListings = makeHoleWatchSparseArray<ProductRow>(100_000, [
    [2, { id: 'p-1', merchant_id: 'm-1', cluster_id: 'c-1', price_current: 4_000_000 }],
  ]);
  const sparsePeers = makeHoleWatchSparseArray<ProductRow>(100_000, [
    [1, { id: 'p-1', merchant_id: 'm-1', cluster_id: 'c-1', price_current: 4_000_000 }],
    [5, { id: 'p-2', merchant_id: 'm-2', cluster_id: 'c-1', price_current: 10_000_000 }],
    [9, { id: 'p-3', merchant_id: 'm-3', cluster_id: 'c-1', price_current: 10_500_000 }],
  ]);
  const anomaly = strongestPriceAnomaly(
    { id: 'm-1', platform: 'shopee', is_official: false, follower_count: 10 },
    sparseListings.array,
    new Map([['c-1', sparsePeers.array]]),
    new Map([
      ['m-2', true],
      ['m-3', true],
    ]),
    new Map([['c-1', Number.NaN]])
  );
  assert.ok(anomaly);
  assert.equal(anomaly.listingPrice, 4_000_000);
  assert.deepEqual(sparseListings.probedHoles, []);
  assert.deepEqual(sparsePeers.probedHoles, []);

  const capturedInputs: MerchantRiskInput[] = [];
  const analyzer = {
    evaluateMerchantRisk(input: MerchantRiskInput): MerchantRiskEvaluation {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = input;
      desc.writable = true;
      desc.enumerable = true;
      desc.configurable = true;
      Object.defineProperty(capturedInputs, capturedInputs.length, desc);
      return {
        riskScore: 12,
        riskLevel: 'low',
        factors: [],
        analyzedReviewCount: input.reviewResults.length,
        fakeRatio: 0,
        suspiciousRatio: 0,
        priceAnomalyRatio: null,
      } as unknown as MerchantRiskEvaluation;
    },
  } as unknown as AiReviewAnalyzer;

  const sparseMerchants = makeHoleWatchSparseArray<MerchantRow>(50_000, [
    [
      1,
      {
        id: 'm-1',
        platform: 'shopee\uD800',
        is_official: false,
        follower_count: -0,
        review_risk_score: -0,
      },
    ],
  ]);
  const sparseProducts = makeHoleWatchSparseArray<ProductRow>(50_000, [
    [4, { id: 'p-1', merchant_id: 'm-1', cluster_id: 'c-1', price_current: 5_000_000 }],
  ]);
  const sparseReviews = makeHoleWatchSparseArray<ReviewRow>(50_000, [
    [
      7,
      {
        id: 'r-1',
        product_id: 'p-1',
        rating_star: 5,
        comment: 'nice',
        review_flags: { verdict: 'authentic', flag_category: 'authentic' },
      },
    ],
  ]);

  const scores = withPollutedObjectPrototype(
    {
      0: {
        configurable: true,
        set() {
          throw new Error('Object.prototype[0] setter trap triggered');
        },
      },
    },
    () =>
      scoreMerchants(
        analyzer,
        sparseMerchants.array,
        sparseProducts.array,
        sparseReviews.array,
        new Map()
      )
  );
  assert.equal(scores.length, 1);
  assert.ok(Object.is(scores[0]!.previousScore, 0));
  assert.equal(capturedInputs.length, 1);
  assert.ok(Object.is(capturedInputs[0]!.followerCount, 0));
  assert.equal(capturedInputs[0]!.platform, 'shopee');
  assert.deepEqual(sparseMerchants.probedHoles, []);
  assert.deepEqual(sparseProducts.probedHoles, []);
  assert.deepEqual(sparseReviews.probedHoles, []);
});

test('merchant-review-risk: loadAndScoreMerchant and scoreSellerReviewRisk reject hostile ids and sanitize Supabase errors', async () => {
  const dummyAnalyzer = { evaluateMerchantRisk: () => ({}) } as unknown as AiReviewAnalyzer;
  const dummyClient = {} as unknown as RateSupabaseClient;

  assert.equal(await loadAndScoreMerchant(dummyClient, dummyAnalyzer, 'bad-\uD800'), null);
  assert.equal(
    await scoreSellerReviewRisk(
      dummyClient,
      dummyAnalyzer,
      makeRevokedProxy({}) as unknown as string
    ),
    null
  );

  const errorClient = {
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  return { data: null, error: { message: 'boom\uD800\u0007db' } };
                },
              };
            },
          };
        },
      };
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    () => loadAndScoreMerchant(errorClient, dummyAnalyzer, 'm-1'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'merchants: boom db');
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// 2. publish-predicate.ts
// ---------------------------------------------------------------------------

function makeValidSeed(modelKey = 'acme:phone-x:256gb'): SeedProvenance {
  return {
    model_key: modelKey,
    specifications: {
      display: { size_inch: 6.7 },
      hardware: { ram_gb: 12 },
    },
    sources: {
      display: 'https://example.com/specs/display',
      'hardware.ram_gb': 'https://example.com/specs/hardware',
    },
  } as unknown as SeedProvenance;
}

function makeListing(chain: string, overrides: Partial<PublishListing> = {}): PublishListing {
  return {
    chain,
    platform: chain,
    price_current: 15_000_000,
    currency: 'VND',
    availability: 'in_stock',
    stock: 5,
    origin: 'crawl',
    ...overrides,
  };
}

test('publish-predicate: unsourcedSpecGroups and isFullySourcedSeed reject non-plain objects, throwing getters, surrogates, and prototype pollution', () => {
  for (const hostile of [
    null,
    undefined,
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomBox(),
    makeRevokedProxy(makeValidSeed()),
  ]) {
    assert.deepEqual(unsourcedSpecGroups(hostile as unknown as SeedProvenance), []);
    assert.equal(isFullySourcedSeed(hostile as unknown as SeedProvenance), false);
  }

  const nullProtoSeed = Object.create(null) as Record<string, unknown>;
  nullProtoSeed.model_key = 'acme:null-proto:128gb';
  nullProtoSeed.specifications = Object.assign(Object.create(null) as Record<string, unknown>, {
    display: { size_inch: 6.5 },
  });
  nullProtoSeed.sources = Object.assign(Object.create(null) as Record<string, unknown>, {
    display: 'https://example.com/specs',
  });
  assert.equal(isFullySourcedSeed(nullProtoSeed as unknown as SeedProvenance), true);

  const loneKeySeed = makeValidSeed('acme:bad-\uD800:128gb');
  assert.equal(isFullySourcedSeed(loneKeySeed), false);

  const loneSourceSeed: SeedProvenance = {
    model_key: 'acme:lone-url:128gb',
    specifications: { display: { size_inch: 6.5 } },
    sources: { display: 'https://example.com/specs/\uD800' },
  } as unknown as SeedProvenance;
  assert.deepEqual(unsourcedSpecGroups(loneSourceSeed), ['display']);
  assert.equal(isFullySourcedSeed(loneSourceSeed), false);

  const throwingSources = withThrowingGetter(
    {
      model_key: 'acme:throw:128gb',
      specifications: { display: { size_inch: 6.5 } },
    },
    'sources'
  );
  assert.deepEqual(unsourcedSpecGroups(throwingSources as unknown as SeedProvenance), ['display']);
  assert.equal(isFullySourcedSeed(throwingSources as unknown as SeedProvenance), false);

  const pollutedRes = withPollutedObjectPrototype(
    {
      battery: {
        value: { capacity_mah: 5000 },
        configurable: true,
        enumerable: true,
        writable: true,
      },
      display: {
        value: 'https://polluted.example/display',
        configurable: true,
        enumerable: true,
        writable: true,
      },
    },
    () => {
      const unsourced: SeedProvenance = {
        model_key: 'acme:polluted-check:128gb',
        specifications: { display: { size_inch: 6.5 } },
        sources: {},
      } as unknown as SeedProvenance;
      return {
        groups: unsourcedSpecGroups(unsourced),
        fully: isFullySourcedSeed(unsourced),
      };
    }
  );
  assert.deepEqual(pollutedRes.groups, ['display']);
  assert.equal(pollutedRes.fully, false);
});

const PUBLISH_IMAGE = 'https://cdn.example.com/p/a.jpg';

test('publish-predicate: isSourcedSeedModelKey, qualifyingChains, evaluateElectronicsDraftPublish guard sparse arrays, -0, hex, and prototype traps', () => {
  const seed = makeValidSeed('acme:phone-z:256gb');
  const sparseSeeds = makeHoleWatchSparseArray<SeedProvenance>(200_000, [[9, seed]]);
  assert.equal(isSourcedSeedModelKey('acme:phone-z:256gb', sparseSeeds.array), true);
  assert.deepEqual(sparseSeeds.probedHoles, []);

  assert.equal(isSourcedSeedModelKey('acme:phone-z:\uD800', [seed]), false);
  assert.equal(isSourcedSeedModelKey('a'.repeat(600), [seed]), false);
  assert.equal(
    isSourcedSeedModelKey(
      'acme:phone-z:256gb',
      makeRevokedProxy([]) as unknown as SeedProvenance[]
    ),
    false
  );

  const sparseListings = makeHoleWatchSparseArray<PublishListing>(200_000, [
    [2, makeListing('fptshop')],
    [15, makeListing('hoanghamobile')],
    [40, makeListing('cellphones', { price_current: '0x1000000' })],
    [41, makeListing('tgdd', { price_current: '15000000\uD800' })],
    [42, makeListing('viettel\uD800')],
  ]);
  // Junk prices still count (price never gates); a lone-surrogate chain adds no chain key.
  assert.deepEqual(qualifyingChains(sparseListings.array, -0), [
    'cellphones',
    'fptshop',
    'hoanghamobile',
    'tgdd',
  ]);
  assert.deepEqual(sparseListings.probedHoles, []);

  const decisionOk = evaluateElectronicsDraftPublish({
    master: { model_key: 'acme:phone-z:256gb', category_id: 'cat-1', images: [PUBLISH_IMAGE] },
    listings: sparseListings.array,
    categoryPriceFloor: -0,
    seeds: [seed],
  });
  assert.equal(decisionOk.publishable, true);
  assert.equal(
    isDraftPublishable({
      master: { model_key: 'acme:phone-z:256gb', category_id: 'cat-1', images: [PUBLISH_IMAGE] },
      listings: [makeListing('fptshop'), makeListing('hoanghamobile')],
      categoryPriceFloor: 5_000_000,
      seeds: [seed],
    }),
    true
  );

  const revokedDecision = evaluateElectronicsDraftPublish(
    makeRevokedProxy({}) as unknown as PublishPredicateInput
  );
  assert.equal(revokedDecision.publishable, false);
  assert.ok(revokedDecision.blockers.includes('seed_not_sourced'));
  assert.ok(revokedDecision.blockers.includes('no_crawled_listing'));

  const blocked = withPollutedObjectPrototype(
    {
      0: {
        configurable: true,
        set() {
          throw new Error('Object.prototype[0] setter trap triggered');
        },
      },
    },
    () =>
      evaluateElectronicsDraftPublish({
        master: { model_key: 'unknown:device:128gb' },
        listings: [],
        categoryPriceFloor: Number.NaN,
        seeds: [seed],
      })
  );
  assert.equal(blocked.publishable, false);
  assert.deepEqual(blocked.blockers, [
    'seed_not_sourced',
    'no_crawled_listing',
    'no_category',
    'no_image',
  ]);
});

// ---------------------------------------------------------------------------
// 3. arena-spec-syncer.ts
// ---------------------------------------------------------------------------

test('arena-spec-syncer: parseArenaMemoryVariants, biometricsFromSensors, and splitCameraModulesToPhoneArenaFormat guard hostile inputs and surrogates', () => {
  assert.deepEqual(parseArenaMemoryVariants(null as unknown as string), []);
  assert.deepEqual(parseArenaMemoryVariants(makeRevokedProxy({}) as unknown as string), []);
  assert.deepEqual(parseArenaMemoryVariants('256GB 12GB RAM\uD800, 512GB 16GB RAM'), [
    { storageGb: 256, ramGb: 12 },
    { storageGb: 512, ramGb: 16 },
  ]);

  assert.equal(biometricsFromSensors(undefined), undefined);
  assert.equal(biometricsFromSensors(makeRevokedProxy({}) as unknown as string), undefined);
  assert.equal(
    biometricsFromSensors('Fingerprint (under display, ultrasonic)\uD800, accelerometer'),
    'Fingerprint (under display, ultrasonic)'
  );

  const hugeModules = `${'50 MP wide\n'.repeat(2000)}12 MP ultrawide`;
  const splitHuge = splitCameraModulesToPhoneArenaFormat(hugeModules);
  assert.equal(splitHuge.main_camera, '50 MP wide');
  const splitSurrogate = splitCameraModulesToPhoneArenaFormat(
    `${'a'.repeat(499)}\uD83D\uDE00tail\uD800\n12 MP\uDC00 ultrawide`
  );
  assert.equal(splitSurrogate.main_camera?.length, 499);
  assert.equal(splitSurrogate.second_camera, '12 MP ultrawide');
});

test('arena-spec-syncer: HTML extractors enforce bounds, strip forbidden keys, heal surrogates, and resist prototype pollution', () => {
  const { gsmSpecs, paSpecs, oversizedSpecs } = withPollutedObjectPrototype(
    {
      get: { value: () => 'polluted', configurable: true, enumerable: true, writable: true },
      0: {
        configurable: true,
        set() {
          throw new Error('Object.prototype[0] setter trap triggered');
        },
      },
    },
    () => {
      const gsmHtml = [
        '<h1 data-spec="modelname">Acme\uD800 Phone 1</h1>',
        '<td data-spec="__proto__">polluted</td>',
        '<td data-spec="constructor">polluted</td>',
        '<td data-spec="prototype">polluted</td>',
        '<td data-spec="toJSON">polluted</td>',
        '<td data-spec="chipset">Snapdragon 8\uDC00</td>',
      ].join('');
      const paHtml = [
        '<table>',
        '<tr><th>__proto__</th><td>bad</td></tr>',
        '<tr><th>toJSON</th><td>bad</td></tr>',
        '<tr><th>System chip</th><td>Apple\uD800 A19</td></tr>',
        '</table>',
      ].join('');
      const oversizedHtml = `${'x'.repeat(MAX_ARENA_HTML_LENGTH + 50)}<td data-spec="chipset">Late</td>`;
      return {
        gsmSpecs: extractGsmArenaDataSpecs(gsmHtml),
        paSpecs: extractPhoneArenaTableSpecs(paHtml),
        oversizedSpecs: extractGsmArenaDataSpecs(oversizedHtml),
      };
    }
  );
  assert.equal(gsmSpecs.modelname, 'Acme Phone 1');
  assert.equal(gsmSpecs.chipset, 'Snapdragon 8');
  assert.equal(Object.hasOwn(gsmSpecs, '__proto__'), false);
  assert.equal(Object.hasOwn(gsmSpecs, 'constructor'), false);
  assert.equal(Object.hasOwn(gsmSpecs, 'prototype'), false);
  assert.equal(Object.hasOwn(gsmSpecs, 'toJSON'), false);

  assert.equal(paSpecs['system chip'], 'Apple A19');
  assert.equal(Object.hasOwn(paSpecs, '__proto__'), false);
  assert.equal(Object.hasOwn(paSpecs, 'tojson'), false);

  assert.deepEqual(oversizedSpecs, {});
});

test('arena-spec-syncer: parseGsmArenaHtmlToSpecs enforces HTTPS allowlist, blocks SSRF/HTTP, and avoids Math.max spread overflow', () => {
  // Repeated memory tokens should never trigger stack overflow on Math.max.
  const manyRams = '128GB 8GB RAM, '.repeat(200) + '512GB 16GB RAM';
  const html = [
    '<h1 data-spec="modelname">Acme Flagship\uD800 Pro</h1>',
    `<td data-spec="internalmemory">${manyRams}</td>`,
    '<td data-spec="displaysize">6.8 inches</td>',
    '<td data-spec="batdescription1">5000 mAh</td>',
    '<td data-spec="colors">Black\uD800, Silver</td>',
  ].join('');

  const parsedHttps = parseGsmArenaHtmlToSpecs(html, {
    gsmarenaUrl: 'https://www.gsmarena.com/acme_flagship_pro-12345.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Acme-Flagship-Pro_id9999',
  });
  assert.equal(parsedHttps.modelName, 'Acme Flagship Pro');
  assert.equal(parsedHttps.ramGb, 16);
  assert.equal(parsedHttps.storageGb, 512);
  assert.deepEqual(parsedHttps.specifications.design?.colors, ['Black', 'Silver']);
  assert.ok(parsedHttps.gsmarenaUrl);
  const gsmUrl = new URL(parsedHttps.gsmarenaUrl);
  assert.equal(gsmUrl.protocol, 'https:');
  assert.equal(gsmUrl.hostname, 'www.gsmarena.com');

  assert.ok(parsedHttps.phonearenaUrl);
  const paUrl = new URL(parsedHttps.phonearenaUrl);
  assert.equal(paUrl.protocol, 'https:');
  assert.equal(paUrl.hostname, 'www.phonearena.com');

  // Block HTTP, private hosts, IP literals, credentials, non-443 ports, and off-domain URLs.
  const unsafeUrls = [
    'http://www.gsmarena.com/acme-1.php',
    'https://localhost/acme-1.php',
    'https://127.0.0.1/acme-1.php',
    'https://169.254.169.254/latest/meta-data',
    'https://user:pass@www.gsmarena.com/acme-1.php',
    'https://www.gsmarena.com:8443/acme-1.php',
    'https://evil.example/www.gsmarena.com/acme-1.php',
    'https://www.gsmarena.com/acme-\uD800.php',
  ];
  for (const badUrl of unsafeUrls) {
    const res = parseGsmArenaHtmlToSpecs(html, {
      gsmarenaUrl: badUrl,
      phonearenaUrl: badUrl,
    });
    assert.equal(res.gsmarenaUrl, undefined, `expected gsmarenaUrl rejected for ${badUrl}`);
    assert.equal(res.phonearenaUrl, undefined, `expected phonearenaUrl rejected for ${badUrl}`);
  }

  // Hostile meta (revoked Proxy / throwing getters) never throws.
  const parsedRevokedMeta = parseGsmArenaHtmlToSpecs(
    html,
    makeRevokedProxy({}) as unknown as { gsmarenaUrl?: string }
  );
  assert.equal(parsedRevokedMeta.gsmarenaUrl, undefined);

  const throwingMeta = withThrowingGetter({}, 'gsmarenaUrl');
  const parsedThrowingMeta = parseGsmArenaHtmlToSpecs(html, throwingMeta);
  assert.equal(parsedThrowingMeta.gsmarenaUrl, undefined);
});

test('arena-spec-syncer: catalog parsers enforce HTTPS allowlist and MAX_ARENA_CATALOG_ITEMS cap', () => {
  const gsmItems = Array.from({ length: MAX_ARENA_CATALOG_ITEMS + 20 }, (_, i) => {
    return `<li><a href="acme_phone_${i}-${1000 + i}.php"><span>Phone ${i}\uD800</span></a></li>`;
  }).join('');
  const gsmCatalog = parseGsmArenaBrandCatalogHtml(
    `${gsmItems}<li><a href="http://www.gsmarena.com/insecure-1.php"><span>Insecure</span></a></li>`,
    'Acme\uD800'
  );
  assert.equal(gsmCatalog.length, MAX_ARENA_CATALOG_ITEMS);
  assert.equal(gsmCatalog[0]!.name, 'Acme Phone 0');
  const firstGsmUrl = new URL(gsmCatalog[0]!.url);
  assert.equal(firstGsmUrl.protocol, 'https:');
  assert.equal(firstGsmUrl.hostname, 'www.gsmarena.com');

  const paCatalog = parsePhoneArenaCatalogHtml(
    [
      '<a href="http://www.phonearena.com/phones/Insecure-Phone_id1">Insecure Phone</a>',
      '<a href="https://127.0.0.1/phones/Local-Phone_id2">Local Phone</a>',
      '<a href="/phones/Valid-Phone_id3">Valid\uD800 Phone</a>',
    ].join('')
  );
  assert.equal(paCatalog.length, 1);
  assert.equal(paCatalog[0]!.name, 'Valid Phone');
  const firstPaUrl = new URL(paCatalog[0]!.url);
  assert.equal(firstPaUrl.protocol, 'https:');
  assert.equal(firstPaUrl.hostname, 'www.phonearena.com');
  assert.equal(firstPaUrl.pathname, '/phones/Valid-Phone_id3');
});

test('arena-spec-syncer: countPopulatedFieldGroups guards non-plain objects, throwing getters, lone surrogates, and sparse arrays', () => {
  for (const hostile of [
    null,
    undefined,
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomBox(),
    makeRevokedProxy({}),
  ]) {
    assert.equal(countPopulatedFieldGroups(hostile as unknown as Record<string, unknown>), 0);
  }

  const sparseColors = makeHoleWatchSparseArray<string>(50_000, [[3, 'Titanium']]);
  const specs = {
    display: withThrowingGetter({ size_inch: Number.NaN, type: '\uD800' }, 'resolution'),
    design: { colors: sparseColors.array },
  };
  assert.equal(countPopulatedFieldGroups(specs), 1);
  assert.deepEqual(sparseColors.probedHoles, []);
});

test('arena-spec-syncer: ArenaSpecSyncer.auditCatalogAgainstArenaRegistry and syncArenaSpecsToItem guard sparse rows, revoked proxies, and prototype traps', async () => {
  const syncer = new ArenaSpecSyncer();
  const sparseMasters = makeHoleWatchSparseArray<Record<string, unknown>>(50_000, [
    [
      2,
      {
        id: 'mp-1',
        name: 'Xiaomi 18\uD800 Pro Max',
        slug: 'xiaomi-18-pro-max-512gb',
        model_key: 'xiaomi:18-pro-max:512gb',
        specifications: { display: { size_inch: 6.9 } },
      },
    ],
  ]);
  const sparseItems = makeHoleWatchSparseArray<Record<string, unknown>>(50_000, [
    [
      4,
      {
        id: 'item-1',
        name: 'Xiaomi 18 Pro Max\uDC00',
        slug: 'xiaomi-18-pro-max',
        item_key: 'xiaomi:18-pro-max',
        specifications: { display: { size_inch: 6.9 } },
      },
    ],
  ]);

  let masterCalls = 0;
  let itemCalls = 0;
  const auditSupabase = {
    from(table: string) {
      return {
        select() {
          return {
            order() {
              return {
                async range() {
                  if (table === 'master_products') {
                    masterCalls += 1;
                    return { data: masterCalls === 1 ? sparseMasters.array : [], error: null };
                  }
                  itemCalls += 1;
                  return { data: itemCalls === 1 ? sparseItems.array : [], error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const report = await syncer.auditCatalogAgainstArenaRegistry(
    auditSupabase as unknown as Parameters<ArenaSpecSyncer['auditCatalogAgainstArenaRegistry']>[0],
    100_000
  );
  assert.equal(report.incompleteSpecMasters.length, 1);
  assert.equal(report.incompleteSpecMasters[0]!.name, 'Xiaomi 18 Pro Max');
  assert.equal(report.incompleteSpecItems?.length, 1);
  assert.equal(report.incompleteSpecItems?.[0]!.name, 'Xiaomi 18 Pro Max');
  assert.deepEqual(sparseMasters.probedHoles, []);
  assert.deepEqual(sparseItems.probedHoles, []);

  // syncArenaSpecsToItem guards revoked proxies and lone-surrogate keys.
  const skippedRevoked = await syncArenaSpecsToItem(
    {} as unknown as RateSupabaseClient,
    makeRevokedProxy({}) as unknown as ArenaSyncedDeviceSpec,
    { key: 'apple:iphone-16' }
  );
  assert.equal(skippedRevoked.status, 'skipped');

  const skippedSurrogateKey = await syncArenaSpecsToItem(
    {} as unknown as RateSupabaseClient,
    { modelName: 'Apple iPhone 16' } as unknown as ArenaSyncedDeviceSpec,
    { key: 'apple:iphone-\uD800' }
  );
  assert.equal(skippedSurrogateKey.status, 'skipped');
});
