import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTranslator } from 'next-intl';
import { analyzerCopy } from '../analyzer-copy';

// Count phrases on product, category and comparison pages agree with the
// number in English (1, other) and Vietnamese (DOS/Rate#1370).

const read = (locale: string) =>
  JSON.parse(
    fs.readFileSync(
      path.join(__dirname, `../../../locales/${locale}.json`),
      'utf8'
    )
  );

function main() {
  const en = createTranslator({ locale: 'en', messages: read('en') });
  const vi = createTranslator({ locale: 'vi', messages: read('vi') });

  const enCases: Array<[string, Record<string, number | string>, string]> = [
    [
      'productDetail.priceHistoryFakeAlertBadge',
      { count: 1 },
      'Detected 1 listing with inflated original price / fake sale',
    ],
    [
      'productDetail.priceHistoryGenuineDealBadge',
      { count: 1 },
      '1 listing currently in genuine deal zone',
    ],
    [
      'productDetail.priceHistoryGenuineDealBadge',
      { count: 2 },
      '2 listings currently in genuine deal zone',
    ],
    ['catalog.page.radarAnalyzedSub', { count: 1 }, 'Checked 1 store listing'],
    [
      'catalog.meta.laptops.titleCount',
      { count: 1 },
      'Laptop price comparison (1 model) | Rate.vn',
    ],
    [
      'compare.matrixHeaderSubtitle',
      { count: 2, unit: 'smartphone models' },
      'Review scores and specs (2 models)',
    ],
  ];
  for (const [key, values, expected] of enCases) {
    assert.equal(
      en(key as never, values as never),
      expected,
      `en ${key} ${JSON.stringify(values)}`
    );
  }

  assert.equal(
    en('reviews.expertReviewsCountNote' as never, { count: 1 } as never),
    '1 expert evaluation'
  );
  assert.equal(
    en('compare.valSourcesCount' as never, { count: 1 } as never),
    '1 source'
  );

  // A stored Vietnamese summary, parsed and shown on the English page, picks
  // the forms of its own numbers.
  const parsed = analyzerCopy(
    'Lần phân tích gần nhất (một nơi bán) đã xét 2 đánh giá: giữ lại 1 đánh giá thực chất và loại bỏ 1 đánh giá rác, nhận xu, ảo hoặc bom hàng.'
  );
  assert.ok('key' in parsed && parsed.key === 'summaryDefault');
  assert.ok(
    en(`analyzerCopy.${parsed.key}` as never, parsed.values as never).includes(
      '2'
    )
  );

  // A count of a thousand or more is grouped the locale's way.
  assert.equal(
    en('catalog.page.radarAnalyzedSub' as never, { count: 1234 } as never),
    'Checked 1,234 store listings'
  );

  const restEn: Array<[string, Record<string, number | string>, string]> = [
    [
      'watchlist.compareSameCatBtn',
      { count: 1 },
      'Compare 1 same-category device',
    ],
    [
      'merchants.historicalLowObs',
      { price: '1.000', count: 1 },
      'All-time low: 1.000 ₫ (1 point)',
    ],
    [
      'deals.showingCount',
      { visible: 1, count: 1 },
      'Showing 1 of 1 product within your budget',
    ],
    [
      'deals.showingCount',
      { visible: 2, count: 5 },
      'Showing 2 of 5 products within your budget',
    ],
    [
      'deals.dealsMdHeader',
      { count: 1 },
      '### 💎 Top checked deals (1 product) - Rate.vn',
    ],
    [
      'deals.spreadLeadersHeader',
      { count: 3 },
      'Largest price gaps between stores (3 products)',
    ],
    [
      'homePage.radarHomeAnalyzed',
      { offers: 1, merchants: 2, clusters: 1 },
      'Automatically cross-checking 1 listing from 2 merchants across 1 product cluster',
    ],
    [
      'heroSearch.aiReviewAuthValue',
      { pct: 80, total: 1 },
      '✓ 80% authentic (across 1 review)',
    ],
  ];
  for (const [key, values, expected] of restEn) {
    assert.equal(
      en(key as never, values as never),
      expected,
      `en ${key} ${JSON.stringify(values)}`
    );
  }

  assert.equal(
    en('homePage.filteredSeedingStatBadge' as never, { count: 1 } as never),
    '1 coin-farming or fake review filtered'
  );
  assert.equal(
    en(
      'merchants.profileMetaDesc' as never,
      { name: 'X', dosafe: 1, seeding: 2, count: 1 } as never
    ).includes('across 1 product on'),
    true
  );
  assert.equal(
    vi('homePage.followersCountText' as never, { count: 1500 } as never),
    '1.500 người theo dõi'
  );

  // Every plural has its one and other forms.
  const pluralArgs = (text: string) => [
    ...text.matchAll(/\{(\w+), plural,([^]*?)\}\}/g),
  ];
  const walk = (node: unknown, out: string[] = []): string[] => {
    if (typeof node === 'string') out.push(node);
    else if (node && typeof node === 'object')
      for (const v of Object.values(node)) walk(v, out);
    return out;
  };
  // A count that is never 1 may name its exact value (=2) instead.
  const hasOneAndOther = (forms: string) =>
    (forms.includes('one {') || /=\d+ \{/.test(forms)) &&
    forms.includes('other {');
  for (const text of walk(read('en'))) {
    for (const m of pluralArgs(text)) {
      assert.ok(hasOneAndOther(m[2]!), `en plural: ${text}`);
    }
  }

  // Vietnamese has one form and keeps its plain placeholders.
  const viMessages = read('vi');
  for (const key of ['priceHistoryGenuineDealBadge']) {
    assert.doesNotMatch(viMessages.productDetail[key], /plural/, `vi ${key}`);
  }
  assert.doesNotMatch(
    viMessages.merchants.dirMdHeading,
    /plural/,
    'vi merchants.dirMdHeading'
  );
  assert.equal(
    vi('merchants.dirMdHeading' as never, { count: 2 } as never),
    '### 🛡️ Danh bạ độ tin cậy gian hàng Rate.vn (2 gian hàng)'
  );
  assert.equal(
    en('merchants.dirMdHeading' as never, { count: 1 } as never),
    '### 🛡️ Rate.vn merchant trust directory (1 merchant)'
  );
  assert.equal(
    en('merchants.dirMdHeading' as never, { count: 1250 } as never),
    '### 🛡️ Rate.vn merchant trust directory (1,250 merchants)'
  );
  assert.ok(
    vi(
      'inspect.verifiedReviewsCount' as never,
      { count: 1 } as never
    ).startsWith('(1 ')
  );

  // Key parity and legacy-copy regression guards across vi/en (DOS/Rate#2077)
  const enMessages = read('en');
  const guardedPaths: ReadonlyArray<readonly [string, string]> = [
    ['compare', 'compareMetaDefaultTitle'],
    ['compare', 'pageEyebrow'],
    ['compare', 'pageSubtitle'],
    ['compare', 'swapDevicesTitle'],
    ['compare', 'mdLeadingDevice'],
    ['compare', 'selectDeviceAAria'],
    ['compare', 'selectDeviceBAria'],
    ['compare', 'categoryLockLabel'],
    ['compare', 'maxDevicesPlaceholder'],
    ['compare', 'quickToggleLimitTitle'],
    ['compare', 'quickToggleLimitBtn'],
    ['compare', 'trayTitle'],
    ['compare', 'trayCompareNow'],
    ['leaderboard', 'metaTitle'],
    ['leaderboard', 'kicker'],
    ['leaderboard', 'title'],
    ['leaderboard', 'compareCta'],
    ['leaderboard', 'statProducts'],
    ['leaderboard', 'searchPlaceholder'],
    ['leaderboard', 'quick1v1PickerLabel'],
    ['leaderboard', 'selectDeviceAAria'],
    ['leaderboard', 'selectDeviceBAria'],
    ['leaderboard', 'showdownsHeading'],
    ['deals', 'catAll'],
    ['deals', 'metaTitle'],
    ['deals', 'metaDescription'],
    ['deals', 'pageSubtitle'],
    ['deals', 'radarMdGenuineTableHead'],
    ['deals', 'radarMdFakeTableHead'],
    ['deals', 'radarMdSpreadTableHead'],
    ['deals', 'dealsMdHeader'],
    ['deals', 'dealsMdTableHead'],
    ['deals', 'showingCount'],
    ['deals', 'spreadLeadersHeader'],
    ['deals', 'emptyBudgetText'],
    ['deals', 'searchPlaceholder'],
    ['deals', 'campaignAll'],
    ['deals', 'campaignEmptyGenuine'],
    ['deals', 'campaignResetBtn'],
    ['inspect', 'subtitle'],
    ['inspect', 'inputPlaceholder'],
    ['inspect', 'inputAria'],
    ['inspect', 'offersTableTitle'],
    ['inspect', 'notFoundDesc'],
    ['inspect', 'omnibusScopeProduct'],
    ['merchants', 'mdProductsLine'],
    ['productDetail', 'shareAuditMdTitle'],
    ['watchlist', 'metaDescription'],
    ['compare', 'replaceDeviceBtn'],
  ];

  const legacyRe =
    /5 ngành hàng|5 categories|5 tech categories|All 5 Categories|Všech 5 kategorií|chip xử lý|thiết bị|\bdevice\b|\bdevices\b|zařízení|Đổi máy|[\u2014\u2013]/i;
  const extractPlaceholders = (text: string): string[] =>
    [...text.matchAll(/\{(\w+)[,}]/g)].map((m) => m[1]!).sort();

  assert.equal(viMessages.deals.catAll, 'Tất cả ngành hàng');
  assert.equal(enMessages.deals.catAll, 'All categories');

  for (const [ns, key] of guardedPaths) {
    const viVal = viMessages[ns]?.[key];
    const enVal = enMessages[ns]?.[key];
    assert.equal(typeof viVal, 'string', `missing vi.${ns}.${key}`);
    assert.equal(typeof enVal, 'string', `missing en.${ns}.${key}`);
    assert.ok(viVal.trim().length > 0, `empty vi.${ns}.${key}`);
    assert.ok(enVal.trim().length > 0, `empty en.${ns}.${key}`);

    assert.doesNotMatch(viVal, legacyRe, `vi.${ns}.${key} regressed: ${viVal}`);
    assert.doesNotMatch(enVal, legacyRe, `en.${ns}.${key} regressed: ${enVal}`);

    assert.deepEqual(
      extractPlaceholders(viVal),
      extractPlaceholders(enVal),
      `placeholder parity vi vs en for ${ns}.${key}`
    );
  }

  for (const [locale, msg] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    for (const [ns, key, maxLen] of [
      ['compare', 'compareMetaDefaultTitle', 65],
      ['compare', 'compareMetaDefaultDesc', 160],
      ['leaderboard', 'metaTitle', 65],
      ['leaderboard', 'metaDescription', 160],
      ['deals', 'metaTitle', 65],
      ['deals', 'metaDescription', 160],
      ['inspect', 'metaTitle', 65],
      ['inspect', 'metaDescription', 160],
      ['watchlist', 'metaDescription', 160],
    ] as const) {
      const val = msg[ns][key];
      assert.ok(
        val.length > 0 && val.length <= maxLen,
        `${locale}.${ns}.${key} length ${val.length} must be <= ${maxLen}`
      );
    }
  }

  // PDP sidebar seller count badge pluralization across en and vi (DOS/Rate#4271)
  assert.equal(
    en('productDetail.sidebarAllSellersLink' as never, { count: 1 } as never),
    '1 seller'
  );
  assert.equal(
    en('productDetail.sidebarAllSellersLink' as never, { count: 2 } as never),
    '2 sellers'
  );
  assert.equal(
    en('productDetail.sidebarAllSellersLink' as never, { count: 12 } as never),
    '12 sellers'
  );
  assert.equal(
    vi('productDetail.sidebarAllSellersLink' as never, { count: 1 } as never),
    '1 nơi bán'
  );
  assert.equal(
    vi('productDetail.sidebarAllSellersLink' as never, { count: 5 } as never),
    '5 nơi bán'
  );
  assert.doesNotMatch(
    viMessages.productDetail.sidebarAllSellersLink,
    /plural/,
    'vi productDetail.sidebarAllSellersLink'
  );

  console.warn('  ✅ Count phrases agree with the number in en and vi (#1370)');
}

main();
