import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeProductRadarSignal } from '../../server/rate/deals';
import {
  bayesianTierKey,
  radarExplanation,
  resolveDisplayVariantName,
} from '../product-detail-copy';
import {
  localizeSpecValue,
  normalizeStorageExpansion,
  untranslatedViWords,
} from '../spec-localizer';
import { computeBayesianRatingSummary } from '../rate-api';
import { resolveShareAuditOgDownloadUrl } from '../../components/leaderboard/ProductShareAuditButton';

type Messages = Record<string, Record<string, string>>;

const readLocale = (locale: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../locales/${locale}.json`, import.meta.url),
      'utf8'
    )
  ) as Messages;

// Drops the <value> rich-text tags that mark marketplace text (DOS/Rate#720).
const fill = (template: string, values: Record<string, string>) =>
  template
    .replace(/<\/?value>/g, '')
    .replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '');

function main() {
  console.warn('🧪 Product detail copy suite');
  const vi = readLocale('vi').productDetail!;

  // Every tier, including both "few samples" labels, rebuilds the Vietnamese
  // label the server returns.
  const review = (weight: number) => ({
    rating_star: 5,
    helpfulness_weight: weight,
    include_in_rating: true,
  });
  const tierCases = [
    [],
    [review(1)],
    [review(2)],
    [review(2), review(3)],
    Array.from({ length: 6 }, () => review(2.5)),
  ];
  const seen = new Set<string>();
  for (const reviews of tierCases) {
    const summary = computeBayesianRatingSummary(reviews, 4);
    const key = bayesianTierKey(summary);
    seen.add(key);
    assert.equal(vi[key], summary.tierLabelVi, key);
  }
  assert.equal(seen.size, 5, 'every tier is covered');

  // One genuine deal and one inflated strikethrough on the same product.
  const master = {
    id: 'id-1',
    slug: 'phone-1',
    name: 'Phone 1',
    brand: 'Brand',
    category: 'smartphones',
    min_price: 9_000_000,
    max_price: 11_000_000,
  };
  const offer = (i: number, price: number, original: number | null) => ({
    id: 'o-' + i,
    platform: ['shopee', 'lazada', 'tiki'][i],
    url: 'https://example.test/' + i,
    price_current: price,
    price_original: original,
    merchant: {
      id: 'm-' + i,
      name: 'Shop ' + i,
      risk_score: 5,
      is_official: true,
    },
  });
  const signal = computeProductRadarSignal(
    master as never,
    [
      offer(0, 9_000_000, null),
      offer(1, 10_000_000, null),
      offer(2, 11_000_000, 20_000_000),
    ] as never
  );
  assert.equal(signal.verdict, 'genuine_deal');
  const genuine = radarExplanation(signal);
  assert.equal(genuine?.key, 'radarExplanationGenuineDeal');
  assert.equal(
    fill(vi[genuine!.key]!, genuine!.values),
    signal.genuineDeal?.explanationVi
  );

  assert.ok(signal.fakeSaleTrap);
  const trapSignal = { ...signal, verdict: 'fake_sale_trap' as const };
  const trap = radarExplanation(trapSignal);
  assert.equal(trap?.key, 'radarExplanationFakeSale');
  assert.equal(
    fill(vi[trap!.key]!, trap!.values),
    signal.fakeSaleTrap?.explanationVi
  );

  assert.equal(
    radarExplanation({ ...signal, verdict: 'none' }),
    null,
    'no note without a verdict'
  );
  assert.equal(
    radarExplanation({ ...signal, genuineDeal: null }),
    null,
    'no note without the deal it explains'
  );

  // The keys exist in every locale with the same placeholders.
  const keys = [
    'bayesianTierHigh',
    'bayesianTierMedium',
    'bayesianTierLow',
    'bayesianTierSmoothed',
    'bayesianTierPrior',
    'radarExplanationGenuineDeal',
    'radarExplanationFakeSale',
  ];
  const placeholders = (s: string) =>
    [...new Set([...s.matchAll(/\{(\w+)(?=[},])/g)].map((m) => m[1]))].sort();
  for (const locale of ['en']) {
    const messages = readLocale(locale).productDetail!;
    for (const key of keys) {
      assert.ok(messages[key], `${locale}.productDetail.${key} is missing`);
      assert.deepEqual(
        placeholders(messages[key]!),
        placeholders(vi[key]!),
        `${locale}.productDetail.${key} placeholders`
      );
    }
  }

  // Non-finite / negative radar values & control-char sanitization (#854)
  assert.equal(
    bayesianTierKey({
      confidenceTier: 'none' as never,
      effectiveWeightSum: Number.NaN,
    }),
    'bayesianTierPrior'
  );
  const sanitizedDealExp = radarExplanation({
    verdict: 'genuine_deal',
    genuineDeal: {
      ...signal.genuineDeal!,
      savingsVsMedianVnd: -500_000,
      savingsVsMedianPct: Number.NaN,
      merchantName: '  Official\u0000 Store  ',
      platform: ' shopee\u0007 ',
    },
    fakeSaleTrap: null,
  });
  assert.equal(sanitizedDealExp?.key, 'radarExplanationGenuineDeal');
  if (sanitizedDealExp?.key === 'radarExplanationGenuineDeal') {
    assert.equal(sanitizedDealExp.values.savings, '0');
    assert.equal(sanitizedDealExp.values.pct, '0');
    assert.equal(sanitizedDealExp.values.merchant, 'Official Store');
    assert.equal(sanitizedDealExp.values.platform, 'SHOPEE');
  }

  // The percent in the radar note takes the vi decimal comma (DOS/Rate#2376).
  const viDealExp = radarExplanation(
    {
      verdict: 'genuine_deal',
      genuineDeal: { ...signal.genuineDeal!, savingsVsMedianPct: 4.9 },
      fakeSaleTrap: null,
    },
    'vi'
  );
  if (viDealExp?.key === 'radarExplanationGenuineDeal') {
    assert.equal(viDealExp.values.pct, '4,9');
  }

  // spec-localizer control-char stripping & length cap (#854)
  assert.equal(localizeSpecValue('\u0000\u0007', 'vi'), '-');
  assert.equal(localizeSpecValue('Quad\u0000Camera', 'vi'), 'Cụm 4 camera');
  assert.equal(localizeSpecValue('x'.repeat(3_000), 'en').length, 2_000);

  // No half-translated value (DOS/Rate#1187): a value the phrase map covers
  // is translated whole, any other stays whole in English.
  for (const raw of [
    'Wireless fast charging (0-80% in 30 min)',
    'IP54 dust, sweat, and water resistant (both earbuds and MagSafe case)',
    'accelerometer, gyro, heart rate, barometer, always-on altimeter',
    'Glass front, ceramic/sapphire crystal back, aluminum or titanium frame',
  ]) {
    assert.equal(localizeSpecValue(raw, 'vi'), raw);
  }
  assert.equal(
    localizeSpecValue('Li-Ion 345 mAh, non-removable', 'vi'),
    'Li-Ion 345 mAh, liền máy'
  );
  assert.equal(
    localizeSpecValue('1320 x 2868 pixels, 19.5:9 ratio (~460 ppi)', 'vi'),
    '1320 x 2868 pixel, 19.5:9 tỷ lệ (~460 ppi)'
  );
  assert.equal(
    localizeSpecValue(
      'Hexa-core (2x4.05 GHz performance + 4x2.42 GHz efficiency)',
      'vi'
    ),
    '6 nhân (2x4.05 GHz hiệu năng + 4x2.42 GHz tiết kiệm điện)'
  );
  assert.equal(
    localizeSpecValue(
      '1080 x 2400 pixels, 20:9 ratio (~395 ppi density)',
      'vi'
    ),
    '1080 x 2400 pixel, 20:9 tỷ lệ (~395 ppi)'
  );
  assert.equal(
    localizeSpecValue('2000 nits (peak), 1000 cd/m² (typ)', 'vi'),
    '2000 nits (đỉnh), 1000 cd/m² (tiêu chuẩn)'
  );
  // The month is not translated inside a value that stays English.
  assert.equal(
    localizeSpecValue('Coming soon. Exp. release September 2024', 'vi'),
    'Coming soon. Exp. release September 2024'
  );
  assert.equal(
    localizeSpecValue('Released September 2024', 'vi'),
    'Released Tháng 09/2024'
  );
  // ĩ and ũ mark a value stored in Vietnamese.
  assert.equal(
    localizeSpecValue('Sạc tĩnh, wireless charger', 'vi'),
    'Sạc tĩnh, không dây charger'
  );
  // Capitalised names are not untranslated words.
  assert.equal(
    localizeSpecValue('Wireless (Qi2), MagSafe', 'vi'),
    'không dây (Qi2), MagSafe'
  );
  // A value stored partly in Vietnamese still gets its known phrases.
  assert.equal(
    localizeSpecValue('5 ATM water resistant (bơi hồ và bơi biển)', 'vi'),
    '5 ATM kháng nước (bơi hồ và bơi biển)'
  );
  // OIS is named once (DOS/Rate#1210).
  assert.equal(
    localizeSpecValue(
      '48 MP, f/1.6, (wide), dual pixel PDAF, sensor-shift OIS',
      'vi'
    ),
    '48 MP, f/1.6, (góc rộng), lấy nét Dual Pixel PDAF, chống rung dịch chuyển cảm biến (OIS)'
  );
  assert.equal(
    localizeSpecValue('12 MP, f/2.8, (telephoto), PDAF, OIS', 'vi'),
    '12 MP, f/2.8, (tele), PDAF, chống rung quang học OIS'
  );
  // The durability quick spec reads like the spec section (DOS/Rate#1219).
  assert.equal(
    localizeSpecValue('IP68 dust/water resistant (up to 6m for 30 min)', 'vi'),
    'IP68 kháng bụi và nước (ở độ sâu tới 6m trong 30 phút)'
  );
  // A bare "No" storage expansion means no card slot (DOS/Rate#1214).
  for (const [raw, vi] of [
    ['No', 'Không hỗ trợ thẻ nhớ'],
    ['No (NVMe)', 'Không hỗ trợ thẻ nhớ (NVMe)'],
    ['No card slot', 'Không hỗ trợ thẻ nhớ'],
    ['microSDXC (dedicated slot)', 'microSDXC (dedicated slot)'],
  ] as const) {
    assert.equal(localizeSpecValue(normalizeStorageExpansion(raw), 'vi'), vi);
  }
  assert.equal(normalizeStorageExpansion('Nope'), 'Nope');
  // Vietnamese words are whole words, not "th" + "ng".
  assert.deepEqual(untranslatedViWords('thông dụng'), []);
  // English pages are untouched.
  assert.equal(
    localizeSpecValue('Wireless fast charging (0-80% in 30 min)', 'en'),
    'Wireless fast charging (0-80% in 30 min)'
  );

  // DOS/Rate#1865: 1-click Truth Card PNG download copy & URL resolver across vi/en/cs
  for (const locale of ['vi', 'en'] as const) {
    const pd = readLocale(locale).productDetail!;
    for (const k of [
      'shareAuditDownloadPngBtn',
      'shareAuditDownloadPngTitle',
    ] as const) {
      const val = pd[k];
      assert.ok(val && val.trim().length > 0, `${locale}.productDetail.${k}`);
      assert.ok(
        !/[\u2013\u2014]/.test(val),
        `${locale}.productDetail.${k} must not contain en-dash or em-dash`
      );
    }
  }

  assert.equal(
    resolveShareAuditOgDownloadUrl({
      slug: 'apple-iphone-17-pro-256gb',
      locale: 'vi',
    }),
    '/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&locale=vi&format=social&download=1'
  );
  assert.equal(
    resolveShareAuditOgDownloadUrl({
      pathname: '/smartphones/samsung-galaxy-s26-ultra-256gb',
      locale: 'cs',
    }),
    '/api/v1/rate/og?type=product&slug=samsung-galaxy-s26-ultra-256gb&locale=vi&format=social&download=1'
  );
  assert.equal(
    resolveShareAuditOgDownloadUrl({
      pathname: '/en/laptops/macbook-pro-m4-14-inch',
      locale: 'en',
    }),
    '/api/v1/rate/og?type=product&slug=macbook-pro-m4-14-inch&locale=en&format=social&download=1'
  );
  assert.equal(
    resolveShareAuditOgDownloadUrl({
      pathname: '/smartphones/apple-iphone-17-pro',
      search: '?v=512gb',
      locale: 'vi',
    }),
    '/api/v1/rate/og?type=product&slug=apple-iphone-17-pro&variant=512gb&locale=vi&format=social&download=1'
  );
  assert.equal(
    resolveShareAuditOgDownloadUrl({
      slug: '../evil',
      pathname: '/deals',
      locale: 'vi',
    }),
    null
  );

  const shareBtnSrc = readFileSync(
    new URL(
      '../../components/leaderboard/ProductShareAuditButton.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.ok(
    shareBtnSrc.includes('data-testid="product-export-og-png-btn"') &&
      shareBtnSrc.includes("t('shareAuditDownloadPngBtn')"),
    'ProductShareAuditButton must render 1-click Truth Card PNG button inside ExportMenu'
  );
  assert.ok(
    !/[\u2013\u2014]/.test(shareBtnSrc),
    'ProductShareAuditButton must contain zero em-dashes or en-dashes'
  );

  // DOS/Rate#1945: Decluttered hero UX, aligned seller count, collapsed empty
  // scoreboard boxes, variant strip under price, and single trophy icon.
  for (const locale of ['vi', 'en'] as const) {
    const pd = readLocale(locale).productDetail!;
    for (const k of [
      'critEmpty',
      'readAndSubmitReviewsBtn',
      'writeOrReadReviewsBtn',
      'availableColors',
    ] as const) {
      const val = pd[k];
      assert.ok(val && val.trim().length > 0, `${locale}.productDetail.${k}`);
      assert.ok(
        !/[\u2013\u2014]/.test(val),
        `${locale}.productDetail.${k} must not contain en-dash or em-dash`
      );
    }
  }

  const pdvSrc = readFileSync(
    new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    pdvSrc.includes('data-testid="pdv-variant-strip"') &&
      pdvSrc.includes('data-testid="pdv-single-variant-chip"') &&
      pdvSrc.includes('rate-pdv-color-chip') &&
      pdvSrc.includes(
        'heroStats.sellerCount > 0 ? heroStats.sellerCount : offers.length'
      ) &&
      pdvSrc.includes('includeWatchlist={showHeroWatchlist}'),
    'ProductDetailView must render pdv-variant-strip, align jumpNavOffers count, and gate hero watchlist toggle by retail entity'
  );
  assert.equal(
    pdvSrc.includes('tenSpecGroupsBtn'),
    false,
    'ProductDetailView must remove duplicate tenSpecGroupsBtn from hero actions'
  );
  assert.equal(
    pdvSrc.includes('headToHeadCompareBtn'),
    false,
    'ProductDetailView must remove duplicate headToHeadCompareBtn from hero actions'
  );
  assert.equal(
    pdvSrc.includes('data-testid="pdv-sidebar-score"'),
    true,
    'ProductDetailView must render the compact sidebar scorebox'
  );
  assert.ok(
    !/[\u2013\u2014]/.test(pdvSrc),
    'smartphones/[slug]/page.tsx must contain zero em-dashes or en-dashes'
  );

  const badgesSrc = readFileSync(
    new URL(
      '../../components/leaderboard/ProductLeaderboardBadges.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(
    (badgesSrc.match(/<RouteUiIcon\b[^>]*\bname="trophyFill"/g) ?? []).length,
    1,
    'ProductLeaderboardBadges must render trophyFill only inside the #1 rank badge (no duplicate trophy in section label)'
  );

  const productScss = readFileSync(
    new URL('../../app/style/scss/_product.scss', import.meta.url),
    'utf8'
  );
  assert.ok(
    productScss.includes('.rate-pdv-variant-strip') &&
      productScss.includes('.rate-pdv-score-grid') &&
      productScss.includes('.rate-pdv-hero-score'),
    '_product.scss must define hero polish styles'
  );
  // DOS/Rate#4857: flat aligned sidebar score rows with muted unrated role ink
  // and zero nested colored/bordered boxes or purple tint on .rate-pdv-score-grid-row.
  const scoreGridRowStart = productScss.indexOf('.rate-pdv-score-grid-row {');
  const scoreRoleStart = productScss.indexOf('.rate-pdv-score-role {');
  assert.ok(
    scoreGridRowStart > -1 && scoreRoleStart > scoreGridRowStart,
    '_product.scss must define .rate-pdv-score-grid-row before .rate-pdv-score-role'
  );
  const scoreGridRowBlock = productScss.slice(
    scoreGridRowStart,
    scoreRoleStart
  );
  assert.doesNotMatch(
    scoreGridRowBlock,
    /background-color:|border-radius:|rgba\(99,\s*102,\s*241/,
    '.rate-pdv-score-grid-row must be flat with zero nested background box, border-radius, or purple tint'
  );
  assert.match(
    scoreGridRowBlock,
    /grid-template-columns:\s*subgrid/,
    '.rate-pdv-score-grid-row must align columns via CSS subgrid'
  );
  const scoreRoleBlock = productScss.slice(
    scoreRoleStart,
    scoreRoleStart + 360
  );
  assert.match(
    scoreRoleBlock,
    /&\.is-muted\s*\{\s*color:\s*var\(--rate-fg-muted\)/,
    '.rate-pdv-score-role must mute unrated role labels with var(--rate-fg-muted)'
  );
  assert.ok(
    !/[\u2013\u2014]/.test(productScss),
    '_product.scss must contain zero em-dashes or en-dashes'
  );

  // DOS/Rate#1986: suppress generic single-variant placeholders while keeping real variants,
  // and eliminate 999px pill radius on interactive controls in _product.scss.
  for (const generic of [
    '',
    '   ',
    null,
    undefined,
    'Standard',
    'standard',
    '  STANDARD ',
    'Default',
    'default',
    'Tiêu chuẩn',
    'tiêu chuẩn',
    'Tiêu   chuẩn',
    'Tiêu\tchuẩn',
    'Tiêu\nchuẩn',
    'Tiêu chuẩn'.normalize('NFD'),
    'Mặc định',
    'mặc định',
    'Mặc định'.normalize('NFD'),
  ]) {
    assert.equal(
      resolveDisplayVariantName(generic),
      null,
      `generic variant_name ${JSON.stringify(generic)} must be suppressed`
    );
  }
  for (const [raw, expected] of [
    ['49mm 64GB', '49mm 64GB'],
    ['49mm\t64GB', '49mm 64GB'],
    ['49mm\n64GB', '49mm 64GB'],
    ['  256GB  ', '256GB'],
    ['14-inch M4 Pro 24GB/1TB', '14-inch M4 Pro 24GB/1TB'],
    ['Standard Edition 512GB', 'Standard Edition 512GB'],
  ] as const) {
    assert.equal(
      resolveDisplayVariantName(raw),
      expected,
      `meaningful variant_name ${JSON.stringify(raw)} must be preserved`
    );
  }
  assert.equal(
    /border-radius\s*:\s*999px/.test(productScss),
    false,
    '_product.scss must contain zero border-radius: 999px rules'
  );

  console.warn('✅ Product detail copy suite passed');
}

main();
