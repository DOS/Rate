import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  buildCatalogMarkdown,
  formatCatalogMarkdownPriceHeader,
  type CatalogMarkdownKey,
} from '../CategoryCatalogToolbar';
import {
  buildPriceHistoryMarkdown,
  formatPriceHistoryPriceHeader,
} from '../../price-history/PriceHistorySection';
import type { ItemCatalogRow } from '../../../lib/item-directory';
import type {
  MasterProductPriceHistorySummary,
  OfferDiscountAnalysis,
} from '../../../lib/rate-domain';
import type { VerdictTranslator } from '../../../lib/discount-verdict-copy';
import { timeBest } from '../../../lib/__tests__/timing';

const MAX_ADVERSARIAL_MS = 50;

function measureMs<T>(fn: () => T): { result: T; elapsedMs: number } {
  const { result, ms } = timeBest(fn, MAX_ADVERSARIAL_MS);
  return { result, elapsedMs: ms };
}

function makeCatalogTranslator(
  overrides: Partial<Record<CatalogMarkdownKey, string>> = {}
) {
  const base: Record<CatalogMarkdownKey, string> = {
    'toolbar.mdTitle': '# {title} ({count})',
    'toolbar.mdColModel': 'Model',
    'toolbar.mdColBrand': 'Brand',
    'toolbar.mdColUserRating': 'User rating',
    'toolbar.mdColExpertScore': 'Expert score',
    'toolbar.mdColAuthenticReviews': 'Authentic reviews',
    'toolbar.mdColMinPrice': 'Min price (VND)',
    'toolbar.mdColPriceSignal': 'Price signal',
    'toolbar.unratedText': 'Unrated',
    ...overrides,
  };
  return (
    key: CatalogMarkdownKey,
    values?: Record<string, string | number>
  ): string => {
    let text = base[key];
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replace(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

function makeCatalogProduct(
  slug: string,
  overrides: Partial<ItemCatalogRow> = {}
): ItemCatalogRow {
  return {
    id: `id-${slug}`,
    slug,
    name: `Product ${slug}`,
    brand: 'TestBrand',
    min_price: 10_000_000,
    max_price: 12_000_000,
    rating_score: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 15,
    total_reviews: 20,
    merchant_count: 2,
    ...overrides,
  } as unknown as ItemCatalogRow;
}

function makePriceHistorySummary(): MasterProductPriceHistorySummary {
  const offerAnalysis: OfferDiscountAnalysis = {
    product_id: 'offer-1',
    merchant_name: 'Shop Alpha',
    platform: 'shopee',
    price_current: 10_000_000,
    price_original: 12_000_000,
    claimed_discount_pct: 17,
    real_discount_vs_median_pct: 5,
    historical_min_price: 9_800_000,
    historical_max_price: 12_000_000,
    historical_median_price: 10_500_000,
    observation_count: 10,
    verdict: 'genuine_deal',
    badge_label: 'Genuine deal',
    explanation: 'Lower than 90d median',
  };
  return {
    points: [],
    lowestEverPrice: 9_800_000,
    lowestEverDate: '2026-11-01T00:00:00Z',
    lowestEverMerchant: 'Shop Alpha',
    highestEverPrice: 12_000_000,
    currentMinPrice: 10_000_000,
    byOffer: { 'offer-1': offerAnalysis },
    fakeDiscountCount: 0,
    genuineDealCount: 1,
  };
}

const tVerdict: VerdictTranslator = (key) => key;

function runCatalogHeaderTests() {
  // Normal VND, PCT, and MIXED parity cases.
  assert.equal(
    formatCatalogMarkdownPriceHeader('Giá (VND)', 'VND'),
    'Giá (VND)'
  );
  assert.equal(
    formatCatalogMarkdownPriceHeader('Price (VNĐ)  ', 'VND'),
    'Price (VNĐ)  '
  );
  assert.equal(
    formatCatalogMarkdownPriceHeader('Giá (VND)', 'PCT'),
    'Giá (PCT)'
  );
  assert.equal(
    formatCatalogMarkdownPriceHeader('Price (VNĐ)  ', 'PCT'),
    'Price (PCT)'
  );
  assert.equal(
    formatCatalogMarkdownPriceHeader('Price (vnd)  ', 'PCT'),
    'Price (PCT)'
  );
  assert.equal(formatCatalogMarkdownPriceHeader('Price', 'PCT'), 'Price (PCT)');
  assert.equal(formatCatalogMarkdownPriceHeader('  ', 'PCT'), '   (PCT)');
  assert.equal(
    formatCatalogMarkdownPriceHeader(' (VND)', 'PCT'),
    ' (VND) (PCT)'
  );
  assert.equal(formatCatalogMarkdownPriceHeader('Giá (VND)', 'MIXED'), 'Giá');
  assert.equal(
    formatCatalogMarkdownPriceHeader('Price (VNĐ)  ', 'MIXED'),
    'Price'
  );
  assert.equal(formatCatalogMarkdownPriceHeader('Price', 'MIXED'), 'Price');
  assert.equal(formatCatalogMarkdownPriceHeader('  ', 'MIXED'), '  ');
  assert.equal(formatCatalogMarkdownPriceHeader(' (VND)', 'MIXED'), ' (VND)');

  // 50,000-char adversarial whitespace inputs must stay linear (< 50 ms).
  const spaces50k = ' '.repeat(50_000);
  const trailingSpaces50k = `Giá${spaces50k}`;
  const sandwichedSpaces50k = `a${spaces50k}x`;
  const paddedVnd50k = `Price${spaces50k}(VND)`;

  for (const [label, input, expectedPct] of [
    ['spaces50k', spaces50k, `${spaces50k} (PCT)`],
    ['trailingSpaces50k', trailingSpaces50k, 'Giá (PCT)'],
    [
      'sandwichedSpaces50k',
      sandwichedSpaces50k,
      `${sandwichedSpaces50k} (PCT)`,
    ],
    ['paddedVnd50k', paddedVnd50k, 'Price (PCT)'],
  ] as const) {
    const { result, elapsedMs } = measureMs(() =>
      formatCatalogMarkdownPriceHeader(input, 'PCT')
    );
    assert.equal(result, expectedPct, `Unexpected PCT result for ${label}`);
    assert.ok(
      elapsedMs < MAX_ADVERSARIAL_MS,
      `formatCatalogMarkdownPriceHeader(${label}) took ${elapsedMs.toFixed(2)} ms (>= ${MAX_ADVERSARIAL_MS} ms)`
    );
  }

  // buildCatalogMarkdown end-to-end checks for VND, PCT, MIXED, and adversarial inputs.
  const vndProduct = makeCatalogProduct('phone-1', {
    category_id: 'smartphones',
  });
  const pctProduct = makeCatalogProduct('bank-1', {
    category_id: 'savings-accounts',
    min_price: 5.5,
    max_price: 6.2,
    metadata: { currency: 'PCT' },
  });

  const mdVnd = buildCatalogMarkdown(
    [vndProduct],
    'Smartphones',
    () => null,
    'en',
    makeCatalogTranslator({ 'toolbar.mdColMinPrice': 'Min price (VND)' }),
    'smartphones'
  );
  assert.ok(
    mdVnd.includes('| Min price (VND) |'),
    'VND catalog markdown keeps (VND) header'
  );

  const mdPct = buildCatalogMarkdown(
    [pctProduct],
    'Savings accounts',
    () => null,
    'vi',
    makeCatalogTranslator({ 'toolbar.mdColMinPrice': 'Giá thấp nhất (VNĐ)' }),
    'savings-accounts'
  );
  assert.ok(
    mdPct.includes('| Giá thấp nhất (PCT) |'),
    'PCT catalog markdown converts (VNĐ) header to (PCT)'
  );

  const mdMixed = buildCatalogMarkdown(
    [vndProduct, pctProduct],
    'Mixed catalog',
    () => null,
    'en',
    makeCatalogTranslator({ 'toolbar.mdColMinPrice': 'Min price (VND)' })
  );
  assert.ok(
    mdMixed.includes('| Min price |'),
    'MIXED catalog markdown strips (VND) suffix'
  );

  for (const adversarialHeader of [spaces50k, trailingSpaces50k]) {
    const { result, elapsedMs } = measureMs(() =>
      buildCatalogMarkdown(
        [pctProduct],
        'Savings accounts',
        () => null,
        'vi',
        makeCatalogTranslator({ 'toolbar.mdColMinPrice': adversarialHeader }),
        'savings-accounts'
      )
    );
    assert.ok(
      result.includes('(PCT)'),
      'buildCatalogMarkdown renders PCT header on adversarial input'
    );
    assert.ok(
      elapsedMs < MAX_ADVERSARIAL_MS,
      `buildCatalogMarkdown adversarial took ${elapsedMs.toFixed(2)} ms (>= ${MAX_ADVERSARIAL_MS} ms)`
    );
  }
}

function runPriceHistoryHeaderTests() {
  // Normal VND and PCT parity cases.
  assert.equal(
    formatPriceHistoryPriceHeader('Price (VND)', 'VND'),
    'Price (VND)'
  );
  assert.equal(
    formatPriceHistoryPriceHeader('Price (VND)', 'PCT'),
    'Price (%)'
  );
  assert.equal(formatPriceHistoryPriceHeader('Price(VND)', 'PCT'), 'Price (%)');
  assert.equal(
    formatPriceHistoryPriceHeader('Price (vnd)', 'PCT'),
    'Price (%)'
  );
  assert.equal(formatPriceHistoryPriceHeader(' (VND)', 'PCT'), ' (%)');
  assert.equal(formatPriceHistoryPriceHeader('(VND)', 'PCT'), ' (%)');
  assert.equal(formatPriceHistoryPriceHeader('Price', 'PCT'), 'Price');

  // 50,000-char adversarial whitespace inputs must stay linear (< 50 ms).
  const spaces50k = ' '.repeat(50_000);
  const trailingSpaces50k = `Price${spaces50k}`;
  const sandwichedSpaces50k = `a${spaces50k}x`;
  const paddedVnd50k = `Price${spaces50k}(VND)`;

  for (const [label, input, expected] of [
    ['spaces50k', spaces50k, spaces50k],
    ['trailingSpaces50k', trailingSpaces50k, trailingSpaces50k],
    ['sandwichedSpaces50k', sandwichedSpaces50k, sandwichedSpaces50k],
    ['paddedVnd50k', paddedVnd50k, 'Price (%)'],
  ] as const) {
    const { result, elapsedMs } = measureMs(() =>
      formatPriceHistoryPriceHeader(input, 'PCT')
    );
    assert.equal(
      result,
      expected,
      `Unexpected price history header for ${label}`
    );
    assert.ok(
      elapsedMs < MAX_ADVERSARIAL_MS,
      `formatPriceHistoryPriceHeader(${label}) took ${elapsedMs.toFixed(2)} ms (>= ${MAX_ADVERSARIAL_MS} ms)`
    );
  }

  // buildPriceHistoryMarkdown end-to-end checks for VND, PCT, and adversarial inputs.
  const summary = makePriceHistorySummary();
  const offerAnalyses = Object.values(summary.byOffer);

  const vndMd = buildPriceHistoryMarkdown({
    productName: 'Sample Phone',
    currency: 'VND',
    categorySlug: 'smartphones',
    history: summary,
    offerAnalyses,
    tVerdict,
    locale: 'en',
  });
  assert.ok(
    vndMd.includes(
      '| Current price (VND) | Original price (VND) | 90d median (VND) | 90d low (VND) |'
    ),
    'VND price history markdown retains (VND) headers'
  );

  const pctMd = buildPriceHistoryMarkdown({
    productName: 'Sample Savings',
    currency: 'PCT',
    categorySlug: 'savings-accounts',
    history: summary,
    offerAnalyses,
    tVerdict,
    locale: 'en',
  });
  assert.ok(
    pctMd.includes(
      '| Current price (%) | Original price (%) | 90d median (%) | 90d low (%) |'
    ),
    'PCT price history markdown converts (VND) headers to (%)'
  );

  for (const adversarialLabel of [spaces50k, trailingSpaces50k]) {
    const { result, elapsedMs } = measureMs(() =>
      buildPriceHistoryMarkdown({
        productName: 'Adversarial Rate',
        currency: 'PCT',
        categorySlug: 'savings-accounts',
        history: summary,
        offerAnalyses,
        t: (key, values) => {
          if (key === 'priceHistoryMdHeading') {
            return `### ${values?.name ?? ''}`;
          }
          return key === 'priceHistoryMdColCurrentPrice'
            ? adversarialLabel
            : key;
        },
        tVerdict,
        locale: 'en',
      })
    );
    assert.ok(
      result.includes('Adversarial Rate'),
      'buildPriceHistoryMarkdown returns formatted markdown for adversarial input'
    );
    assert.ok(
      elapsedMs < MAX_ADVERSARIAL_MS,
      `buildPriceHistoryMarkdown adversarial took ${elapsedMs.toFixed(2)} ms (>= ${MAX_ADVERSARIAL_MS} ms)`
    );
  }
}

runCatalogHeaderTests();
runPriceHistoryHeaderTests();
console.warn('catalog-price-header-redos tests passed');
