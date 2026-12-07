import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CustomFieldValue } from '@repo/shared-data/rules';
import {
  buildCustomFieldDisplayRows,
  buildCustomFieldExportRows,
  formatCustomFieldEntry,
  humanizeCustomFieldKey,
  orderCustomFieldKeys,
} from '../custom-fields-display';
import {
  addReviewStarCounts,
  computeBayesianRatingSummary,
  computeReviewStarCounts,
  evaluateReviewTrustAssessment,
  extractPersistedBreakdown,
  extractProductKeywordFromUrl,
  filterAndSortMerchants,
  getCategoryRouteHref,
  isAllowedReviewImageHost,
  parseEcommerceUrlOrQuery,
  resolveListingPriceCurrency,
  sanitizeReviewImages,
  sizedStoreImageUrl,
  storeImageSrcSet,
  usableImageUrls,
  type MerchantSummary,
  type ReviewItem,
} from '../rate-domain-core';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

function makeMerchant(
  overrides: Partial<MerchantSummary> = {}
): MerchantSummary {
  return {
    id: 'm-1',
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    name: 'Official Store',
    slug: 'official-store',
    url: 'https://shopee.vn/shop/123',
    is_official: true,
    rating_star: 4.8,
    follower_count: 1000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 90,
    product_count: 25,
    min_price: 1_000_000,
    max_price: 20_000_000,
    review_risk_breakdown: {
      total_reviews: 40,
      authentic_count: 38,
      coin_spam_count: 1,
      seeding_fake_count: 1,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('domain-core and custom-fields-display hardening guards (DOS/Rate#3265)', () => {
  it('enforces zero unbounded spreads, zero non-ASCII dashes, and client safety in both modules', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const relPath of [
      '../rate-domain-core.ts',
      '../custom-fields-display.ts',
    ]) {
      const src = readFileSync(path.resolve(dir, relPath), 'utf8');
      assert.doesNotMatch(src, /['"]node:/);
      assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;/);
      assert.doesNotMatch(src, /Math\.(?:min|max)\(\s*\.\.\./);
      assert.doesNotMatch(src, /\.push\(\s*\.\.\./);
    }
  });

  it('truncates UTF-16 surrogate pairs safely at every length boundary without throwing', () => {
    const emoji = '\uD83D\uDCF1';

    // Boundary 128 in getCategoryRouteHref: 127 ASCII chars + emoji spans [127, 128]
    const boundarySlug = `${'a'.repeat(127)}${emoji}z`;
    const href = getCategoryRouteHref(boundarySlug);
    assert.ok(href.startsWith('/smartphones?category='));
    assert.equal(LONE_SURROGATE_RE.test(href), false);

    // Boundary 200 in filterAndSortMerchants search query
    const boundaryQ = `${'x'.repeat(199)}${emoji}y`;
    const matched = filterAndSortMerchants(
      [makeMerchant({ name: `${'x'.repeat(199)}${emoji}y` })],
      { q: boundaryQ }
    );
    assert.equal(matched.length, 1);

    // Boundary 2048 in parseEcommerceUrlOrQuery
    const boundaryUrl = `https://rate.vn/smartphones/${'a'.repeat(2019)}${emoji}z`;
    const parsed = parseEcommerceUrlOrQuery(boundaryUrl);
    assert.equal(parsed.isUrl, true);
    assert.equal(LONE_SURROGATE_RE.test(parsed.internalSlug ?? ''), false);

    // Boundary 256 + astral-plane leading code point in humanizeCustomFieldKey
    const astralLead = humanizeCustomFieldKey(
      `${emoji}_field_${'a'.repeat(250)}${emoji}`
    );
    assert.equal(LONE_SURROGATE_RE.test(astralLead), false);
    assert.ok(astralLead.startsWith(emoji));

    // Boundary 500 in formatCustomFieldEntry (detectRawStringLang / normalizeLookupToken)
    const longCustom = `${'a'.repeat(499)}${emoji}tail`;
    const entry = formatCustomFieldEntry('custom_notes', longCustom, 'en');
    assert.ok(entry);
    assert.equal(LONE_SURROGATE_RE.test(entry.value), false);
    assert.equal(entry.value, longCustom);
  });

  it('hardens host allowlists, CDN URL rewriting, and keyword extraction against hostile URLs', () => {
    // Reject leading dot, double dot, whitespace, control chars, and overlong hosts
    assert.equal(isAllowedReviewImageHost('.susercontent.com'), false);
    assert.equal(isAllowedReviewImageHost('a..susercontent.com'), false);
    assert.equal(isAllowedReviewImageHost('bad host.susercontent.com'), false);
    assert.equal(isAllowedReviewImageHost('bad\n.susercontent.com'), false);
    assert.equal(
      isAllowedReviewImageHost(`${'a'.repeat(250)}.susercontent.com`),
      false
    );
    assert.equal(
      isAllowedReviewImageHost('down-vn.img.susercontent.com'),
      true
    );

    // Reject credentials and non-standard ports in CDN image resizing and srcSet
    const credUrl =
      'https://user:pass@cdn2.cellphones.com.vn/x/media/catalog/product/a.jpg';
    const portUrl =
      'https://cdn2.cellphones.com.vn:8443/x/media/catalog/product/a.jpg';
    assert.equal(sizedStoreImageUrl(credUrl, 200), credUrl);
    assert.equal(sizedStoreImageUrl(portUrl, 200), portUrl);
    assert.equal(storeImageSrcSet(credUrl), null);
    assert.equal(storeImageSrcSet(portUrl), null);

    // Reject credentials and non-standard ports in extractProductKeywordFromUrl
    assert.equal(
      extractProductKeywordFromUrl(
        'https://user:pass@cellphones.com.vn/iphone-16-pro.html'
      ),
      ''
    );
    assert.equal(
      extractProductKeywordFromUrl(
        'https://cellphones.com.vn:8443/iphone-16-pro.html'
      ),
      ''
    );
  });

  it('guards numeric overflow, negative zero, and out-of-range ratios in both modules', () => {
    // addReviewStarCounts overflow and negative delta safety
    const summed = addReviewStarCounts(
      {
        1: Number.MAX_VALUE,
        2: 5,
        3: -0,
        4: Number.NaN,
        5: Number.POSITIVE_INFINITY,
        total: Number.MAX_VALUE,
      },
      {
        1: Number.MAX_VALUE,
        2: -2,
        3: -0,
        4: 1,
        5: 3,
        total: Number.MAX_VALUE,
      }
    );
    assert.equal(Number.isFinite(summed[1]), true);
    assert.equal(summed[2], 3);
    assert.equal(Object.is(summed[3], 0), true);
    assert.equal(summed[4], 1);
    assert.equal(summed[5], 3);
    assert.equal(Number.isFinite(summed.total), true);

    // extractPersistedBreakdown overflow and >100% clamp
    const breakdown = extractPersistedBreakdown({
      review_risk_breakdown: {
        total_reviews: Number.MAX_VALUE,
        seeding_ratio: 10,
        coin_spam_count: Number.MAX_VALUE,
        sabotage_or_bombing_count: Number.MAX_VALUE,
      } as never,
    });
    assert.ok(breakdown);
    assert.equal(Number.isFinite(breakdown.total_reviews), true);
    assert.equal(Number.isFinite(breakdown.seeding_fake_count), true);
    assert.equal(Number.isFinite(breakdown.coin_spam_count), true);
    assert.equal(Number.isFinite(breakdown.sabotage_or_bombing_count), true);
    assert.equal(Number.isFinite(breakdown.suspicious_ratio_pct), true);
    assert.ok(
      breakdown.suspicious_ratio_pct >= 0 &&
        breakdown.suspicious_ratio_pct <= 100
    );

    const overFlagged = extractPersistedBreakdown({
      review_risk_breakdown: {
        total_reviews: 10,
        seeding_fake_count: 25,
        coin_spam_count: 5,
        sabotage_or_bombing_count: 0,
        authentic_count: 0,
        suspicious_ratio_pct: Number.NaN,
      },
    });
    assert.ok(overFlagged);
    assert.equal(overFlagged.suspicious_ratio_pct, 100);

    // custom-fields-display overflow numbers (> 1e15) are rejected
    for (const huge of [1e16, -1e16, Number.MAX_VALUE]) {
      assert.equal(formatCustomFieldEntry('annual_fee_vnd', huge, 'en'), null);
      assert.equal(formatCustomFieldEntry('size_inch', huge, 'en'), null);
      assert.equal(formatCustomFieldEntry('energy_rating', huge, 'en'), null);
      assert.equal(formatCustomFieldEntry('custom_metric', huge, 'en'), null);
    }
    assert.equal(
      formatCustomFieldEntry('annual_fee_vnd', '99999999999999999', 'en')
        ?.numericValue,
      undefined
    );
    assert.equal(
      formatCustomFieldEntry(
        'age_range_months',
        '99999999999999999 tháng',
        'en'
      )?.value,
      '99999999999999999 tháng'
    );
    assert.equal(
      formatCustomFieldEntry('tenor_label', '99999999999999999 tháng', 'en')
        ?.value,
      '99999999999999999 tháng'
    );
  });

  it('bounds hostile infinite iterables, huge arrays, and non-string review verdicts', () => {
    // Infinite generator iterable must terminate cleanly in orderCustomFieldKeys
    let yielded = 0;
    function* infiniteKeys(): Generator<string> {
      while (true) {
        yielded += 1;
        yield `key_${yielded}`;
      }
    }
    const ordered = orderCustomFieldKeys(infiniteKeys(), 'monitors');
    assert.equal(ordered.length, 1024);
    assert.ok(yielded <= 1025);

    // Huge CSV string and huge array in formatCustomFieldEntry are bounded
    const hugeCsv = Array.from({ length: 1000 }, () => 'wifi').join(',');
    const csvRow = formatCustomFieldEntry('amenities', hugeCsv, 'en');
    assert.ok(csvRow);
    assert.equal(csvRow.value.split(', ').length <= 256, true);

    const hugeArr = Array.from({ length: 1000 }, (_, i) => `item_${i}`);
    const arrRow = formatCustomFieldEntry('filter_grades', hugeArr, 'en');
    assert.ok(arrRow);
    assert.equal(arrRow.value.split(', ').length, 256);

    // Hostile non-string reviewText.verdict (revoked Proxy) and huge points array
    const revVerdict = Proxy.revocable({}, {});
    revVerdict.revoke();
    const hugePoints = Array.from({ length: 1000 }, (_, i) => `point ${i}`);
    const trust = evaluateReviewTrustAssessment(
      {
        rating_star: 5,
        comment: 'Pin trau va man hinh rat dep sau 2 thang su dung',
        reviewer_type: 'user',
        upvotes: 2,
        downvotes: 0,
        report_count: 0,
        flag_category: 'authentic',
        verdict: 'authentic',
        include_in_rating: true,
        signals: null,
      },
      {
        verdict: revVerdict.proxy,
        points: hugePoints,
      }
    );
    assert.equal(trust.breakdown.gate, 1);
    assert.equal(Number.isFinite(trust.breakdown.weight), true);
  });

  it('never scans holes in sparse arrays across both modules (deterministic Proxy watch)', () => {
    const watch = createHoleWatch();

    const sparseReviews = new Array<Pick<ReviewItem, 'rating_star'>>(
      10_000_000
    );
    sparseReviews[1] = { rating_star: 5 };
    assert.equal(computeReviewStarCounts(watch.track(sparseReviews)).total, 1);

    const sparseBayes = new Array<{
      rating_star: number;
      helpfulness_weight: number;
      include_in_rating: boolean;
    }>(10_000_000);
    sparseBayes[2] = {
      rating_star: 4,
      helpfulness_weight: 1.5,
      include_in_rating: true,
    };
    assert.equal(
      computeBayesianRatingSummary(watch.track(sparseBayes)).effectiveWeightSum,
      1.5
    );

    const sparseImages = new Array<unknown>(10_000_000);
    sparseImages[3] = 'https://down-vn.img.susercontent.com/file/img.jpg';
    const trackedImages = watch.track(sparseImages);
    assert.equal(usableImageUrls(trackedImages).length, 1);
    assert.equal(sanitizeReviewImages(trackedImages).length, 1);

    const sparseOffers = new Array<{ currency?: string | null }>(10_000_000);
    sparseOffers[4] = { currency: 'PCT' };
    assert.equal(
      resolveListingPriceCurrency({ offers: watch.track(sparseOffers) }),
      'PCT'
    );

    const sparseMerchants = new Array<MerchantSummary>(10_000_000);
    sparseMerchants[5] = makeMerchant({ id: 'm-5' });
    assert.equal(
      filterAndSortMerchants(watch.track(sparseMerchants)).length,
      1
    );

    const sparseCustomKeys = new Array<string>(10_000_000);
    sparseCustomKeys[6] = 'size_inch';
    assert.deepEqual(
      orderCustomFieldKeys(watch.track(sparseCustomKeys), 'monitors'),
      ['size_inch']
    );

    const sparseAmenities = new Array<string>(10_000_000);
    sparseAmenities[7] = 'wifi';
    const trackedAmenities = watch.track(sparseAmenities);
    assert.equal(
      formatCustomFieldEntry('amenities', trackedAmenities, 'en')?.value,
      'Wi-Fi'
    );
    const displayRows = buildCustomFieldDisplayRows(
      { amenities: trackedAmenities },
      'cafes',
      'en'
    );
    assert.equal(displayRows.length, 1);
    assert.equal(displayRows[0]?.value, 'Wi-Fi');

    watch.assertNoHoleScan();
  });

  it('survives throwing getters, revoked Proxies, and polluted Object.prototype together', () => {
    const rev = Proxy.revocable<Record<string, unknown>>({ size_inch: 27 }, {});
    rev.revoke();

    const pollutedKeys = ['__proto__', 'get', 'set', '0', '1', 'size_inch'];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      if (key === '__proto__') continue;
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted.${key}`);
        },
        set() {
          throw new Error(`polluted.${key}`);
        },
      });
    }

    try {
      assert.deepEqual(
        buildCustomFieldExportRows(rev.proxy as never, 'monitors', 'en'),
        []
      );
      const hostileJson = JSON.parse(
        '{"__proto__":{"polluted":1},"constructor":"x","prototype":"y","size_inch":27}'
      ) as Record<string, unknown>;
      const rows = buildCustomFieldDisplayRows(hostileJson, 'monitors', 'en');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.key, 'size_inch');
      assert.equal(
        formatCustomFieldEntry(
          'amenities',
          rev.proxy as unknown as CustomFieldValue,
          'en'
        ),
        null
      );
    } finally {
      for (const [key, prev] of saved.entries()) {
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });
});
