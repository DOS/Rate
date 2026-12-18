import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTranslator } from 'next-intl';
import { analyzerCopy } from '../analyzer-copy';

// Count phrases on product, category and comparison pages agree with the
// number in Czech (1, 2-4, 5+) and English (1, other) (DOS/Rate#1370).

const read = (locale: string) =>
  JSON.parse(
    fs.readFileSync(
      path.join(__dirname, `../../../locales/${locale}.json`),
      'utf8'
    )
  );

function main() {
  const cs = createTranslator({ locale: 'cs', messages: read('cs') });
  const en = createTranslator({ locale: 'en', messages: read('en') });
  const vi = createTranslator({ locale: 'vi', messages: read('vi') });

  const csCases: Array<[string, Record<string, number | string>, string]> = [
    [
      'productDetail.priceHistoryGenuineDealBadge',
      { count: 1 },
      '1 nabídka je aktuálně v pásmu skutečné slevy',
    ],
    [
      'productDetail.priceHistoryGenuineDealBadge',
      { count: 3 },
      '3 nabídky jsou aktuálně v pásmu skutečné slevy',
    ],
    [
      'productDetail.priceHistoryGenuineDealBadge',
      { count: 7 },
      '7 nabídek je aktuálně v pásmu skutečné slevy',
    ],
    [
      'productDetail.priceHistoryFakeAlertBadge',
      { count: 1 },
      'Odhalena 1 nabídka s uměle navýšenou původní cenou',
    ],
    [
      'productDetail.authenticReviewsBadge',
      { count: 2 },
      '2 autentické recenze',
    ],
    ['catalog.page.radarAnalyzedSub', { count: 2 }, 'Zkontrolovány 2 nabídky'],
    [
      'catalog.page.radarAnalyzedSub',
      { count: 42 },
      'Zkontrolováno 42 nabídek',
    ],
    [
      'catalog.meta.laptops.titleCount',
      { count: 2 },
      'Srovnání cen notebooků (2 modely) | Rate.vn',
    ],
    [
      'catalog.meta.smartphones.titleCount',
      { count: 8 },
      'Srovnání cen chytrých telefonů (8 modelů) | Rate.vn',
    ],
    [
      'compare.matrixHeaderSubtitle',
      { count: 2, unit: 'modelů telefonů' },
      'Hodnocení a parametry (2 modely)',
    ],
    [
      'compare.valAuthenticReviews',
      { rating: '5,0', count: 1 },
      '★ 5,0 / 5,0 (1 ověřená recenze)',
    ],
    ['inspect.verifiedReviewsCount', { count: 3 }, '(3 ověřené recenze)'],
    [
      'reviews.basedOnAuthenticReviews',
      { count: 1, avgScore: '4.75' },
      'Vypočteno z 1 skutečné recenze (vážený průměr: 4.75).',
    ],
    [
      'analyzerCopy.summaryDefault',
      { total: 4, kept: 4, removed: 0 },
      'Poslední analýza (jeden obchod) prověřila 4 recenze: ponechány 4 skutečné recenze a vyřazeno 0 spamových, odměnových, falešných nebo bombardujících recenzí.',
    ],
  ];
  for (const [key, values, expected] of csCases) {
    assert.equal(
      cs(key as never, values as never),
      expected,
      `cs ${key} ${JSON.stringify(values)}`
    );
  }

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

  // The remaining count phrases on the same pages, every Czech form.
  const more: Array<[string, Record<string, number | string>, string]> = [
    [
      'analyzerCopy.summaryDefault',
      { total: 1, kept: 1, removed: 1 },
      'Poslední analýza (jeden obchod) prověřila 1 recenzi: ponechána 1 skutečná recenze a vyřazena 1 spamová, odměnová, falešná nebo bombardující recenze.',
    ],
    [
      'analyzerCopy.summaryDefault',
      { total: 12, kept: 3, removed: 9 },
      'Poslední analýza (jeden obchod) prověřila 12 recenzí: ponechány 3 skutečné recenze a vyřazeno 9 spamových, odměnových, falešných nebo bombardujících recenzí.',
    ],
    [
      'analyzerCopy.summaryNoAuthentic',
      { removed: 1 },
      'Poslední analýza (jeden obchod) po odfiltrování 1 spamového nebo odměnového komentáře nenašla žádné skutečné recenze.',
    ],
    [
      'productDetail.priceHistoryFakeAlertBadge',
      { count: 3 },
      'Odhaleny 3 nabídky s uměle navýšenou původní cenou',
    ],
    [
      'productDetail.priceHistoryFakeAlertBadge',
      { count: 9 },
      'Odhaleno 9 nabídek s uměle navýšenou původní cenou',
    ],
    [
      'productDetail.priceHistoryKpiCurrentMinSub',
      { count: 1 },
      'Agregováno z 1 obchodu',
    ],
    [
      'productDetail.priceReferenceLabel',
      { count: 2 },
      'Referenční tržní rozpětí (2 sledované zdroje):',
    ],
    [
      'productDetail.unknownSizeTitle',
      { count: 5 },
      'Neuvedené úložiště (5 zdrojů)',
    ],
    ['reviews.expertReviewsCountNote', { count: 2 }, '2 expertní hodnocení'],
    ['reviews.expertReviewsCountNote', { count: 6 }, '6 expertních hodnocení'],
    ['catalog.page.foundSuffix', { total: 3 }, '/ 3 normalizované produkty'],
    [
      'compare.switcherPeerCount',
      { count: 1 },
      '1 standardizovaný model v kategorii',
    ],
    ['compare.valSourcesCount', { count: 4 }, '4 zdroje'],
  ];
  for (const [key, values, expected] of more) {
    assert.equal(
      cs(key as never, values as never),
      expected,
      `cs ${key} ${JSON.stringify(values)}`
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

  // A stored Vietnamese summary, parsed and shown on the Czech page, picks
  // the forms of its own numbers.
  const parsed = analyzerCopy(
    'Lần phân tích gần nhất (một nơi bán) đã xét 2 đánh giá: giữ lại 1 đánh giá thực chất và loại bỏ 1 đánh giá rác, nhận xu, ảo hoặc bom hàng.'
  );
  assert.ok('key' in parsed && parsed.key === 'summaryDefault');
  assert.equal(
    cs(`analyzerCopy.${parsed.key}` as never, parsed.values as never),
    'Poslední analýza (jeden obchod) prověřila 2 recenze: ponechána 1 skutečná recenze a vyřazena 1 spamová, odměnová, falešná nebo bombardující recenze.'
  );

  // A count of a thousand or more is grouped the locale's way.
  assert.equal(
    cs('catalog.page.radarAnalyzedSub' as never, { count: 1234 } as never),
    'Zkontrolováno 1 234 nabídek'
  );
  assert.equal(
    en('catalog.page.radarAnalyzedSub' as never, { count: 1234 } as never),
    'Checked 1,234 store listings'
  );

  // Watchlist, merchants, deals, home and the developers playground
  // (DOS/Rate#1398).
  const rest: Array<[string, Record<string, number | string>, string]> = [
    ['watchlist.statWatchingValue', { count: 1 }, '1 model'],
    ['watchlist.statReachedValue', { count: 3 }, '3 modely na cíli'],
    ['watchlist.sellersCountSub', { count: 2 }, '2 prodejci'],
    [
      'watchlist.cloudSavedAll',
      { saved: 1 },
      'Uloženo 1 cenové upozornění do Rate Cloud. Notifikace budou zaslány na váš e-mail.',
    ],
    [
      'watchlist.cloudSavedAll',
      { saved: 3 },
      'Uložena 3 cenová upozornění do Rate Cloud. Notifikace budou zaslány na váš e-mail.',
    ],
    [
      'merchants.profileRadarGenuineCount',
      { count: 4 },
      '4 nabídky pod mediánem',
    ],
    ['merchants.showMoreMerchants', { count: 1 }, 'Zobrazit další (1 obchod)'],
    ['merchants.modelsCountUnit', { count: 6 }, '6 modelů'],
    [
      'deals.radarScannedSummary',
      { offers: 1, clusters: 1 },
      'Prohledána 1 nabídka napříč 1 produktovým klastrem',
    ],
    [
      'deals.radarScannedSummary',
      { offers: 72, clusters: 13 },
      'Prohledáno 72 nabídek napříč 13 produktovými klastry',
    ],
    [
      'homePage.radarHomeAnalyzed',
      { offers: 1, merchants: 1, clusters: 2 },
      'Automatické porovnání 1 nabídky od 1 prodejce napříč 2 produktovými klastry',
    ],
    [
      'homePage.authenticReviewsStatBadge',
      { count: 2, pct: 90 },
      '2 autentické recenze (90 %)',
    ],
    ['heroSearch.trackingProductsCount', { count: 3 }, 'Sledovány 3 produkty'],
    [
      'heroSearch.aiReviewAuthValue',
      { pct: 80, total: 1 },
      '✓ 80 % autentických (z 1 recenze)',
    ],
    [
      'developers.pgSelectPresetLabel',
      { count: 13 },
      'Vyberte vzorový požadavek (13 vzorů):',
    ],
    [
      'developers.pgMdTitle',
      { count: 2 },
      '### 🔌 Rate.vn REST API v1 (2 vzorové požadavky)',
    ],
  ];
  for (const [key, values, expected] of rest) {
    assert.equal(
      cs(key as never, values as never),
      expected,
      `cs ${key} ${JSON.stringify(values)}`
    );
  }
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

  const more1398: Array<[string, Record<string, number | string>, string]> = [
    [
      'merchants.profileRadarAnalyzed',
      { count: 1 },
      'Automaticky porovnáno napříč 1 nabídkou',
    ],
    [
      'merchants.mdRadarLine',
      { genuine: 1, traps: 0 },
      '- **Cenové signály:** 🟢 1 nabídka pod mediánem | 🚨 0 falešných slev',
    ],
    [
      'merchants.mdAuthenticLine',
      { pct: 90, auth: 9, total: 10, flagged: 1 },
      '- **Podíl skutečných recenzí:** 90 % (9/10 skutečných, odfiltrována 1 falešná/spamová)',
    ],
    [
      'watchlist.bestOfferPrefix',
      { count: 1 },
      'Nejnižší cena napříč 1 platformou/prodejcem:',
    ],
    ['homePage.followersCountText', { count: 2 }, '2 sledující'],
    ['homePage.followersCountText', { count: 1500 }, '1 500 sledujících'],
    [
      'watchlist.cloudSavedAll',
      { saved: 7 },
      'Uloženo 7 cenových upozornění do Rate Cloud. Notifikace budou zaslány na váš e-mail.',
    ],
  ];
  for (const [key, values, expected] of more1398) {
    assert.equal(
      cs(key as never, values as never),
      expected,
      `cs ${key} ${JSON.stringify(values)}`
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
  for (const text of walk(read('cs'))) {
    for (const m of pluralArgs(text)) {
      // "few" may be left out where it reads as "other", as after "z".
      assert.ok(hasOneAndOther(m[2]!), `cs plural: ${text}`);
    }
  }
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
  assert.equal(
    cs('merchants.dirMdHeading' as never, { count: 1 } as never),
    '### 🛡️ Adresář důvěryhodnosti obchodů Rate.vn (1 obchod)'
  );
  assert.equal(
    cs('merchants.dirMdHeading' as never, { count: 3 } as never),
    '### 🛡️ Adresář důvěryhodnosti obchodů Rate.vn (3 obchody)'
  );
  assert.equal(
    cs('merchants.dirMdHeading' as never, { count: 1250 } as never),
    '### 🛡️ Adresář důvěryhodnosti obchodů Rate.vn (1\u00a0250 obchodů)'
  );
  assert.ok(
    vi(
      'inspect.verifiedReviewsCount' as never,
      { count: 1 } as never
    ).startsWith('(1 ')
  );

  // Czech ICU plurals for generalized deals keys (DOS/Rate#2077)
  const dealsCsCases: Array<[string, Record<string, number | string>, string]> =
    [
      [
        'deals.showingCount',
        { visible: 1, count: 1 },
        'Zobrazeno 1 z 1 produktu v rámci rozpočtu',
      ],
      [
        'deals.showingCount',
        { visible: 2, count: 4 },
        'Zobrazeno 2 z 4 produktů v rámci rozpočtu',
      ],
      [
        'deals.dealsMdHeader',
        { count: 1 },
        '### 💎 Nejlepší ověřené nabídky (1 produkt) - Rate.vn',
      ],
      [
        'deals.dealsMdHeader',
        { count: 3 },
        '### 💎 Nejlepší ověřené nabídky (3 produkty) - Rate.vn',
      ],
      [
        'deals.dealsMdHeader',
        { count: 5 },
        '### 💎 Nejlepší ověřené nabídky (5 produktů) - Rate.vn',
      ],
      [
        'deals.spreadLeadersHeader',
        { count: 2 },
        'Největší cenové rozdíly mezi obchody (2 produkty)',
      ],
      [
        'deals.spreadLeadersHeader',
        { count: 6 },
        'Největší cenové rozdíly mezi obchody (6 produktů)',
      ],
    ];
  for (const [key, values, expected] of dealsCsCases) {
    assert.equal(
      cs(key as never, values as never),
      expected,
      `cs ${key} ${JSON.stringify(values)}`
    );
  }

  // Key parity and legacy-copy regression guards across vi/en/cs (DOS/Rate#2077)
  const enMessages = read('en');
  const csMessages = read('cs');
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
  assert.equal(csMessages.deals.catAll, 'Všechny kategorie');

  for (const [ns, key] of guardedPaths) {
    const viVal = viMessages[ns]?.[key];
    const enVal = enMessages[ns]?.[key];
    const csVal = csMessages[ns]?.[key];
    assert.equal(typeof viVal, 'string', `missing vi.${ns}.${key}`);
    assert.equal(typeof enVal, 'string', `missing en.${ns}.${key}`);
    assert.equal(typeof csVal, 'string', `missing cs.${ns}.${key}`);
    assert.ok(viVal.trim().length > 0, `empty vi.${ns}.${key}`);
    assert.ok(enVal.trim().length > 0, `empty en.${ns}.${key}`);
    assert.ok(csVal.trim().length > 0, `empty cs.${ns}.${key}`);

    assert.doesNotMatch(viVal, legacyRe, `vi.${ns}.${key} regressed: ${viVal}`);
    assert.doesNotMatch(enVal, legacyRe, `en.${ns}.${key} regressed: ${enVal}`);
    assert.doesNotMatch(csVal, legacyRe, `cs.${ns}.${key} regressed: ${csVal}`);

    assert.deepEqual(
      extractPlaceholders(viVal),
      extractPlaceholders(enVal),
      `placeholder parity vi vs en for ${ns}.${key}`
    );
    assert.deepEqual(
      extractPlaceholders(csVal),
      extractPlaceholders(enVal),
      `placeholder parity cs vs en for ${ns}.${key}`
    );
  }

  for (const [locale, msg] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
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

  // PDP sidebar seller count badge pluralization across en, cs, and vi (DOS/Rate#4271)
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
    cs('productDetail.sidebarAllSellersLink' as never, { count: 1 } as never),
    '1 prodejce'
  );
  assert.equal(
    cs('productDetail.sidebarAllSellersLink' as never, { count: 2 } as never),
    '2 prodejci'
  );
  assert.equal(
    cs('productDetail.sidebarAllSellersLink' as never, { count: 4 } as never),
    '4 prodejci'
  );
  assert.equal(
    cs('productDetail.sidebarAllSellersLink' as never, { count: 5 } as never),
    '5 prodejců'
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

  console.warn('  ✅ Count phrases agree with the number in cs and en (#1370)');
}

main();
