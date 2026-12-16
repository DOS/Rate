import assert from 'node:assert/strict';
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
import { assertLinearTime } from '../../../lib/__tests__/timing';

// DOS/Rate#3117: adversarial inputs are judged by growth (n/4 vs n repeats), never by a budget.
const ADVERSARIAL_N = 50_000;

function makeCatalogTranslator(
  overrides: Partial<Record<CatalogMarkdownKey, string>> = {}
) {
  const base: Record<CatalogMarkdownKey, string> = {
    'toolbar.mdTitle': '# {title} ({count})',
    'toolbar.mdColModel': 'Model',
    'toolbar.mdColBrand': 'Brand',
    'toolbar.mdColUserRating': 'User rating',
    'toolbar.mdColExpertScore': 'Expert score',
    'toolbar.mdColAutomatedBenchmarkScore': 'Automated benchmark score',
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

  // Adversarial whitespace inputs must stay linear in their length.
  const spaces = (count: number) => ' '.repeat(count);
  const trailingSpaces = (count: number) => `Giá${spaces(count)}`;
  const sandwichedSpaces = (count: number) => `a${spaces(count)}x`;
  const paddedVnd = (count: number) => `Price${spaces(count)}(VND)`;

  for (const [label, build, expectedPct] of [
    ['spaces', spaces, (count: number) => `${spaces(count)} (PCT)`],
    ['trailingSpaces', trailingSpaces, () => 'Giá (PCT)'],
    [
      'sandwichedSpaces',
      sandwichedSpaces,
      (count: number) => `${sandwichedSpaces(count)} (PCT)`,
    ],
    ['paddedVnd', paddedVnd, () => 'Price (PCT)'],
  ] as const) {
    assert.equal(
      formatCatalogMarkdownPriceHeader(build(ADVERSARIAL_N), 'PCT'),
      expectedPct(ADVERSARIAL_N),
      `Unexpected PCT result for ${label}`
    );
    assertLinearTime(
      `formatCatalogMarkdownPriceHeader(${label})`,
      (count) => {
        const input = build(count);
        return () => formatCatalogMarkdownPriceHeader(input, 'PCT');
      },
      ADVERSARIAL_N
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

  const buildAdversarialCatalog = (header: string) => () =>
    buildCatalogMarkdown(
      [pctProduct],
      'Savings accounts',
      () => null,
      'vi',
      makeCatalogTranslator({ 'toolbar.mdColMinPrice': header }),
      'savings-accounts'
    );
  for (const [label, build] of [
    ['spaces', spaces],
    ['trailingSpaces', trailingSpaces],
  ] as const) {
    assert.ok(
      buildAdversarialCatalog(build(ADVERSARIAL_N))().includes('(PCT)'),
      'buildCatalogMarkdown renders PCT header on adversarial input'
    );
    assertLinearTime(
      `buildCatalogMarkdown(${label})`,
      (count) => buildAdversarialCatalog(build(count)),
      ADVERSARIAL_N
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

  // Adversarial whitespace inputs must stay linear in their length.
  const spaces = (count: number) => ' '.repeat(count);
  const trailingSpaces = (count: number) => `Price${spaces(count)}`;
  const sandwichedSpaces = (count: number) => `a${spaces(count)}x`;
  const paddedVnd = (count: number) => `Price${spaces(count)}(VND)`;

  for (const [label, build, expected] of [
    ['spaces', spaces, (input: string) => input],
    ['trailingSpaces', trailingSpaces, (input: string) => input],
    ['sandwichedSpaces', sandwichedSpaces, (input: string) => input],
    ['paddedVnd', paddedVnd, () => 'Price (%)'],
  ] as const) {
    const fullInput = build(ADVERSARIAL_N);
    assert.equal(
      formatPriceHistoryPriceHeader(fullInput, 'PCT'),
      expected(fullInput),
      `Unexpected price history header for ${label}`
    );
    assertLinearTime(
      `formatPriceHistoryPriceHeader(${label})`,
      (count) => {
        const input = build(count);
        return () => formatPriceHistoryPriceHeader(input, 'PCT');
      },
      ADVERSARIAL_N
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

  const buildAdversarialHistory = (label: string) => () =>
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
        return key === 'priceHistoryMdColCurrentPrice' ? label : key;
      },
      tVerdict,
      locale: 'en',
    });
  for (const [label, build] of [
    ['spaces', spaces],
    ['trailingSpaces', trailingSpaces],
  ] as const) {
    assert.ok(
      buildAdversarialHistory(build(ADVERSARIAL_N))().includes(
        'Adversarial Rate'
      ),
      'buildPriceHistoryMarkdown returns formatted markdown for adversarial input'
    );
    assertLinearTime(
      `buildPriceHistoryMarkdown(${label})`,
      (count) => buildAdversarialHistory(build(count)),
      ADVERSARIAL_N
    );
  }
}

runCatalogHeaderTests();
runPriceHistoryHeaderTests();
console.warn('catalog-price-header-redos tests passed');
