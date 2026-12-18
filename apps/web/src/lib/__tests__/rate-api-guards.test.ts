import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MasterProduct } from '@repo/shared-data';
import {
  RateDataUnavailableError,
  baselineReviewRisk,
  computeDynamicReviewRisk,
  fetchAllRows,
  forEachWithConcurrency,
  getMerchantProfileBase,
  hasStoredReviewRisk,
  mapOfferRowToMerchantOffer,
  mapTrustViewRowToMerchantOffer,
  normalizeMasterProductRow,
  normalizeOfferOriginalPrice,
  persistedReviewRiskOf,
  resolveIncludeInRating,
  resolveMerchantReviewProductTitle,
  resolveRecentReviewProductTitle,
  selectOfferForUrlInspection,
  slugifyUrlKeyword,
  sortItemVariants,
  type MerchantOffer,
  type RateItemVariant,
  type RawOfferRow,
  type ReviewItem,
} from '../rate-api';
import { createHoleWatch } from './sparse-guard';

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomRecord {
  id = 'custom-id';
  slug = 'iphone-16-pro';
  platform = 'shopee';
  isOfficial = true;
  review_risk_score = 45;
  product_title = 'Custom Product';
  productTitle = 'Custom Product';
  variant_key = '256gb';
  sort_order = 1;
}

function makeMerchantOffer(
  id: string,
  priceCurrent: number,
  merchantId = 'merchant-1'
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: `Offer ${id}`,
    price_current: priceCurrent,
    price_original: null,
    currency: 'VND',
    stock: 10,
    rating_star: 4.8,
    rating_count: 50,
    url: `https://shopee.vn/item-${id}`,
    availability: 'in_stock',
    observed_at: new Date().toISOString(),
    merchant: {
      id: merchantId,
      name: `Shop ${merchantId}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 60_000,
      location: 'HCM',
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: null,
    },
  };
}

function makeReviewItem(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id: 'rev-1',
    author_name: 'Buyer',
    rating_star: 5,
    comment: 'Solid build and battery life',
    variation: null,
    created_at: '2026-11-01T00:00:00Z',
    reviewer_type: 'user',
    upvotes: 1,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
    include_in_rating: true,
    criteria_ratings: {},
    verdict: 'authentic',
    fake_probability: 0.05,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    ...overrides,
  };
}

function makeVariant(
  id: string,
  overrides: Partial<RateItemVariant> = {}
): RateItemVariant {
  return {
    id,
    item_id: 'item-1',
    slug: `variant-${id}`,
    name: `Variant ${id}`,
    variant_key: `key-${id}`,
    variant_name: '256GB',
    sort_order: 1,
    storage_gb: 256,
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 3,
    ...overrides,
  };
}

describe('rate-api guards', () => {
  it('guards normalizeOfferOriginalPrice, resolveIncludeInRating, and slugifyUrlKeyword', () => {
    assert.equal(normalizeOfferOriginalPrice(10_000_000, Number.NaN), null);
    assert.equal(
      normalizeOfferOriginalPrice(10_000_000, Number.POSITIVE_INFINITY),
      null
    );
    assert.equal(normalizeOfferOriginalPrice(10_000_000, -0), null);
    assert.equal(normalizeOfferOriginalPrice(10_000_000, 9_000_000), null);
    assert.equal(normalizeOfferOriginalPrice(10_000_000, 2_000_000_000), null);
    assert.equal(normalizeOfferOriginalPrice(10_000_000, ''), null);
    assert.equal(
      normalizeOfferOriginalPrice(10_000_000, '9'.repeat(100)),
      null
    );
    assert.equal(
      normalizeOfferOriginalPrice(-0, '12000000', 'VND\uD800'),
      12_000_000
    );

    assert.equal(resolveIncludeInRating(true, 'seeding_fake', 'fake'), true);
    assert.equal(
      resolveIncludeInRating(false, 'authentic', 'authentic'),
      false
    );
    assert.equal(resolveIncludeInRating(1, 'seeding_fake', 'fake'), true);
    assert.equal(resolveIncludeInRating(0, 'authentic', 'authentic'), false);
    assert.equal(
      resolveIncludeInRating(Number.NaN, 'authentic', 'authentic'),
      false
    );
    assert.equal(
      resolveIncludeInRating(' true\uD800\u0007 ', 'seeding_fake', 'fake'),
      true
    );
    assert.equal(
      resolveIncludeInRating('FALSE\uDC00', 'authentic', 'authentic'),
      false
    );
    assert.equal(resolveIncludeInRating(null, 'authentic', 'authentic'), true);

    assert.equal(slugifyUrlKeyword(null as unknown as string), '');
    assert.equal(slugifyUrlKeyword(123 as unknown as string), '');
    assert.equal(
      slugifyUrlKeyword('---Điện\uD800 thoại\u0007 iPhone 16 Pro\uDC00---'),
      'dien-thoai-iphone-16-pro'
    );
    const overlongSlug = slugifyUrlKeyword('iphone-16-pro-'.repeat(100));
    assert.ok(overlongSlug.length > 0 && overlongSlug.length <= 200);
    assert.ok(!overlongSlug.startsWith('-') && !overlongSlug.endsWith('-'));
  });

  it('guards RateDataUnavailableError against throwing getters and revoked proxies', () => {
    const revokedCause = Proxy.revocable<{ message?: string }>(
      { message: 'hidden' },
      {}
    );
    revokedCause.revoke();
    const err1 = new RateDataUnavailableError(
      'products\uD800',
      revokedCause.proxy
    );
    assert.equal(err1.name, 'RateDataUnavailableError');
    assert.match(err1.message, /products: unknown error/);

    const throwingCause: Record<string, unknown> = {};
    defineRaw(throwingCause, 'message', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    const err2 = new RateDataUnavailableError(
      123 as unknown as string,
      throwingCause as { message?: string }
    );
    assert.match(err2.message, /data: unknown error/);
  });

  it('isolates non-plain records, revoked proxies, throwing getters, and UNSAFE_KEYS in row normalizers', () => {
    const revokedRow = Proxy.revocable<MasterProduct>(
      { id: 'm1', slug: 'iphone-16' } as MasterProduct,
      {}
    );
    revokedRow.revoke();
    assert.equal(normalizeMasterProductRow(revokedRow.proxy), revokedRow.proxy);

    const revokedMap = Proxy.revocable<Map<string, string>>(new Map(), {});
    revokedMap.revoke();

    const unsafeMeta: Record<string, unknown> = {
      source: 'crawl',
      constructor: { polluted: true },
      prototype: { polluted: true },
    };
    defineRaw(unsafeMeta, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const dirtyMaster: Record<string, unknown> = {
      id: 'm-clean',
      slug: '  samsung-s25\uD800\u0007  ',
      category_id: 'cat-1',
      metadata: unsafeMeta,
    };
    defineRaw(dirtyMaster, 'specifications', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('specs boom');
      },
    });
    const normalized = normalizeMasterProductRow(
      dirtyMaster as unknown as MasterProduct,
      'smartphones',
      revokedMap.proxy
    );
    assert.equal(normalized.slug, 'samsung-s25');
    assert.equal(
      (normalized.metadata as Record<string, unknown>)?.category_slug,
      'smartphones'
    );
    assert.equal(
      Object.hasOwn(normalized.metadata as object, '__proto__'),
      false
    );
    assert.equal(
      Object.hasOwn(normalized.metadata as object, 'constructor'),
      false
    );
    assert.equal(
      Object.hasOwn(normalized.metadata as object, 'prototype'),
      false
    );

    const customInst = new CustomRecord();
    assert.equal(
      normalizeMasterProductRow(customInst as unknown as MasterProduct),
      customInst
    );
  });

  it('guards mapTrustViewRowToMerchantOffer and mapOfferRowToMerchantOffer against hostile inputs', () => {
    const revokedTrust = Proxy.revocable<Record<string, unknown>>({}, {});
    revokedTrust.revoke();
    const fromRevokedTrust = mapTrustViewRowToMerchantOffer(
      revokedTrust.proxy as unknown as Parameters<
        typeof mapTrustViewRowToMerchantOffer
      >[0]
    );
    assert.equal(fromRevokedTrust.id, '');
    assert.equal(fromRevokedTrust.price_current, 0);
    assert.equal(fromRevokedTrust.merchant.name, 'Gian hàng');

    const throwingTrust: Record<string, unknown> = {};
    for (const key of [
      'id',
      'merchant_id',
      'platform',
      'title',
      'price_current',
      'price_original',
      'currency',
      'stock',
      'rating_star',
      'rating_count',
      'url',
      'merchant_name',
      'merchant_is_official',
      'merchant_location',
      'threat_risk_score',
      'dosafe_risk_score',
      'review_risk_score',
      'review_risk_breakdown',
    ]) {
      defineRaw(throwingTrust, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    const fromThrowingTrust = mapTrustViewRowToMerchantOffer(
      throwingTrust as unknown as Parameters<
        typeof mapTrustViewRowToMerchantOffer
      >[0],
      Number.NaN,
      Number.POSITIVE_INFINITY
    );
    assert.equal(fromThrowingTrust.price_current, 0);
    assert.equal(fromThrowingTrust.rating_star, 0);
    assert.equal(fromThrowingTrust.merchant.dosafe_risk_score, null);

    const dirtyBreakdown: Record<string, unknown> = {
      total_reviews: 12,
      constructor: { bad: true },
    };
    defineRaw(dirtyBreakdown, '__proto__', {
      value: { bad: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const cleanTrustOffer = mapTrustViewRowToMerchantOffer({
      id: 'off-1\uD800\u0007',
      merchant_id: 'm-1',
      platform: 'Shopee\uDC00',
      title: 'Phone\uD800 Pro',
      price_current: 15_000_000,
      price_original: 18_000_000,
      stock: -0,
      rating_star: 6.5,
      rating_count: -5,
      url: 'javascript:alert(1)',
      merchant_name: 'Official\uD800 Store',
      merchant_is_official: true,
      review_risk_score: 20,
      review_risk_breakdown: dirtyBreakdown,
    });
    assert.equal(cleanTrustOffer.id, 'off-1');
    assert.equal(cleanTrustOffer.platform, 'shopee');
    assert.equal(cleanTrustOffer.title, 'Phone Pro');
    assert.equal(cleanTrustOffer.url, '');
    assert.equal(cleanTrustOffer.rating_star, 5);
    assert.equal(Object.is(cleanTrustOffer.stock, -0), false);
    assert.equal(
      Object.hasOwn(
        cleanTrustOffer.merchant.review_risk_breakdown as object,
        '__proto__'
      ),
      false
    );
    assert.equal(
      Object.hasOwn(
        cleanTrustOffer.merchant.review_risk_breakdown as object,
        'constructor'
      ),
      false
    );

    const revokedOffer = Proxy.revocable<RawOfferRow>({} as RawOfferRow, {});
    revokedOffer.revoke();
    const fromRevokedOffer = mapOfferRowToMerchantOffer(revokedOffer.proxy);
    assert.equal(fromRevokedOffer.id, '');
    assert.equal(fromRevokedOffer.price_current, 0);
  });

  it('guards merchant risk, title resolvers, offer selection, and variant sorting', () => {
    assert.equal(
      baselineReviewRisk(
        new CustomRecord() as unknown as Parameters<
          typeof baselineReviewRisk
        >[0]
      ),
      15
    );
    assert.equal(persistedReviewRiskOf(new CustomRecord()), 0);
    assert.equal(hasStoredReviewRisk(new CustomRecord()), false);

    const revokedMerchant = Proxy.revocable<Record<string, unknown>>({}, {});
    revokedMerchant.revoke();
    assert.equal(baselineReviewRisk(revokedMerchant.proxy), 15);
    assert.equal(persistedReviewRiskOf(revokedMerchant.proxy), 0);
    assert.equal(hasStoredReviewRisk(revokedMerchant.proxy), false);

    assert.equal(
      resolveMerchantReviewProductTitle(new CustomRecord(), 'en'),
      ''
    );
    assert.equal(resolveRecentReviewProductTitle(new CustomRecord(), 'en'), '');
    assert.equal(
      resolveMerchantReviewProductTitle(
        {
          product_title: 'Fallback\uD800 Title',
          product_display_names: { en: 'English\uDC00 Name', vi: 'Ten VI' },
        },
        'en\uD800'
      ),
      'English Name'
    );
    assert.equal(
      resolveRecentReviewProductTitle(
        {
          productTitle: 'Recent\uD800 Title',
          productDisplayNames: null,
        },
        'vi'
      ),
      'Recent Title'
    );

    // Slicing across a UTF-16 surrogate pair at the maxLen boundary (512) must
    // drop the split high surrogate instead of leaving an invalid trailing code unit.
    const emojiBoundaryTitle = `${'a'.repeat(511)}🚀`;
    const boundedTitle = resolveMerchantReviewProductTitle(
      { product_title: emojiBoundaryTitle },
      'en'
    );
    assert.equal(boundedTitle.length, 511);
    assert.equal(boundedTitle, 'a'.repeat(511));
    assert.equal(
      /[\uD800-\uDFFF]/.test(boundedTitle),
      false,
      'must not leave a lone surrogate after slicing'
    );

    const throwingOffer: Record<string, unknown> = { id: 'bad-offer' };
    defineRaw(throwingOffer, 'merchant', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('merchant boom');
      },
    });
    const validOffer = makeMerchantOffer('good-1', 20_000_000, 'shop-1');
    const picked = selectOfferForUrlInspection(
      [
        null as unknown as MerchantOffer,
        new CustomRecord() as unknown as MerchantOffer,
        throwingOffer as unknown as MerchantOffer,
        validOffer,
      ],
      { id: 'shop-1', platform_shop_id: 'shop-1' }
    );
    assert.equal(picked?.id, 'good-1');

    const throwingVariant: Record<string, unknown> = { id: 'bad-v' };
    defineRaw(throwingVariant, 'sort_order', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('sort_order boom');
      },
    });
    const v1 = makeVariant('v1', {
      sort_order: 2,
      storage_gb: 256,
      variant_key: 'b',
    });
    const v2 = makeVariant('v2', {
      sort_order: 1,
      storage_gb: 128,
      variant_key: 'a',
    });
    const sorted = sortItemVariants([
      v1,
      null as unknown as RateItemVariant,
      new CustomRecord() as unknown as RateItemVariant,
      throwingVariant as unknown as RateItemVariant,
      v2,
    ]);
    assert.equal(sorted[0]?.id, 'v2');
    assert.equal(sorted[1]?.id, 'v1');
  });

  it('strictly rejects control characters, overlong strings, and unsafe keys in merchant lookup identifiers', async () => {
    for (const invalid of [
      'anker\tvn',
      'anker\nvn',
      'anker\u0000vn',
      'a'.repeat(121),
      'a'.repeat(300),
      '__proto__',
      'constructor',
      'prototype',
      'anker..vn',
      'anker.',
    ]) {
      assert.equal(
        await getMerchantProfileBase(invalid),
        null,
        `expected null for invalid merchant identifier: ${JSON.stringify(invalid)}`
      );
    }
  });

  it('avoids scanning holes in huge sparse arrays (deterministic HoleWatch)', async () => {
    const watch = createHoleWatch();

    const sparseReviews = new Array<ReviewItem>(10_000_000);
    sparseReviews[9_999_999] = makeReviewItem({
      flag_category: 'seeding_fake',
      verdict: 'fake',
      include_in_rating: false,
    });
    const riskResult = computeDynamicReviewRisk(watch.track(sparseReviews));
    assert.equal(riskResult.breakdown.total_reviews, 1);
    assert.equal(riskResult.breakdown.seeding_fake_count, 1);

    const sparseOffers = new Array<MerchantOffer>(10_000_000);
    sparseOffers[9_999_999] = makeMerchantOffer(
      'sparse-1',
      15_000_000,
      'shop-s'
    );
    const selectedOffer = selectOfferForUrlInspection(
      watch.track(sparseOffers),
      { id: 'shop-s', platform_shop_id: 'shop-s' }
    );
    assert.equal(selectedOffer?.id, 'sparse-1');

    const sparseVariants = new Array<RateItemVariant>(10_000_000);
    sparseVariants[5_000_000] = makeVariant('s2', { sort_order: 2 });
    sparseVariants[9_999_999] = makeVariant('s1', { sort_order: 1 });
    const sortedVariants = sortItemVariants(watch.track(sparseVariants));
    assert.deepEqual(
      sortedVariants.map((v) => v.id),
      ['s1', 's2']
    );

    const sparseItems = new Array<number>(10_000_000);
    sparseItems[100] = 7;
    sparseItems[9_999_999] = 9;
    const seen: number[] = [];
    await forEachWithConcurrency(watch.track(sparseItems), 2, async (n) => {
      seen.push(n);
    });
    assert.deepEqual(seen, [7, 9]);

    const sparsePage = new Array<{ id: number }>(10_000_000);
    sparsePage[9_999_999] = { id: 42 };
    const trackedPage = watch.track(sparsePage);
    let pageCalls = 0;
    const fetched = await fetchAllRows('sparse-test', async () => {
      pageCalls += 1;
      return pageCalls === 1
        ? { data: trackedPage, error: null, count: 1 }
        : { data: [], error: null, count: 1 };
    });
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0]?.id, 42);

    watch.assertNoHoleScan();
  });

  it('pages past 1,000 rows without capping at 500 in fetchAllRows and forEachWithConcurrency', async () => {
    const totalRows = 2_500;
    let calls = 0;
    const rows = await fetchAllRows<{ id: number }>(
      'large-catalog',
      async (from, to) => {
        calls += 1;
        const end = Math.min(to, totalRows - 1);
        const page: Array<{ id: number }> = [];
        for (let i = from; i <= end; i += 1) {
          page.push({ id: i });
        }
        return { data: page, error: null, count: totalRows };
      },
      1000
    );
    assert.equal(rows.length, totalRows);
    assert.equal(calls, 3);

    let processed = 0;
    await forEachWithConcurrency(rows, 10, async () => {
      processed += 1;
    });
    assert.equal(processed, totalRows);
  });

  it('stays isolated under Object.prototype pollution (get, set, 0, domain keys)', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    const pollutedKeys = [
      'get',
      'set',
      '0',
      'category_slug',
      'review_risk_score',
      'merchant_is_official',
      'product_title',
      'productTitle',
      'id',
    ];
    for (const key of pollutedKeys) {
      defineRaw(proto, key, {
        value:
          key === 'get' || key === 'set'
            ? () => {
                throw new Error(`polluted ${key}`);
              }
            : key === '0'
              ? {
                  id: 'polluted-merchant',
                  name: 'Polluted Shop',
                  is_official: true,
                }
              : 'polluted',
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }

    try {
      const normalized = normalizeMasterProductRow(
        {
          id: 'p-1',
          slug: 'iphone-16-pro',
          metadata: { foo: 'bar' },
        } as unknown as MasterProduct,
        'smartphones'
      );
      assert.equal(
        (normalized.metadata as Record<string, unknown>)?.category_slug,
        'smartphones'
      );

      const sparseMerchantArray = new Array(1);
      const offerFromSparse = mapOfferRowToMerchantOffer({
        id: 'o-1',
        platform: 'shopee',
        title: 'Clean Item',
        price_current: 10_000_000,
        price_original: null,
        stock: 5,
        rating_star: 4.5,
        rating_count: 10,
        url: 'https://shopee.vn/item-1',
        merchants: sparseMerchantArray,
      } as unknown as RawOfferRow);
      assert.equal(offerFromSparse.merchant.id, '');
      assert.equal(offerFromSparse.merchant.name, 'Gian hàng');
      assert.equal(offerFromSparse.merchant.is_official, false);

      const trustOffer = mapTrustViewRowToMerchantOffer({
        id: 't-1',
        merchant_id: 'm-1',
        platform: 'shopee',
        title: 'Trust Item',
        price_current: 10_000_000,
        price_original: null,
        stock: 5,
        rating_star: 4.5,
        rating_count: 10,
        url: 'https://shopee.vn/item-2',
      });
      assert.equal(trustOffer.merchant.is_official, false);

      assert.equal(persistedReviewRiskOf({}), 0);
      assert.equal(hasStoredReviewRisk({}), false);
      assert.equal(
        resolveMerchantReviewProductTitle({ product_title: '' }, 'en'),
        ''
      );
      assert.equal(
        resolveRecentReviewProductTitle({ productTitle: '' }, 'en'),
        ''
      );

      const dynamicRisk = computeDynamicReviewRisk([makeReviewItem()]);
      assert.equal(dynamicRisk.breakdown.total_reviews, 1);

      const selected = selectOfferForUrlInspection(
        [makeMerchantOffer('ok-1', 12_000_000, 'm-ok')],
        null
      );
      assert.equal(selected?.id, 'ok-1');

      const sorted = sortItemVariants([makeVariant('v-ok')]);
      assert.equal(sorted.length, 1);

      const fetched = await fetchAllRows('polluted-read', async () => ({
        data: [{ id: 'row-1' }],
        error: null,
        count: 1,
      }));
      assert.equal(fetched.length, 1);
    } finally {
      for (const key of pollutedKeys) {
        delete proto[key];
      }
    }
  });
});
