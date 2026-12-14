import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';

import {
  availableDealPersonas,
  filterValidRadarDeals,
  filterValidRadarSpreads,
  formatDealPersonaScore,
  formatDealRadarPriceVnd,
  rankProductsForDealFinder,
  resolveClaimedOriginalPriceVnd,
  sanitizeDealFinderBudgetVnd,
  sanitizeDealFinderCategorySlug,
  sanitizeDealFinderCount,
  sanitizeDealFinderCsvText,
  sanitizeDealFinderCurrency,
  sanitizeDealFinderExpertScore,
  sanitizeDealFinderExportFilename,
  sanitizeDealFinderExternalUrl,
  sanitizeDealFinderMarkdownCell,
  sanitizeDealFinderPath,
  sanitizeDealFinderPercent,
  sanitizeDealFinderScore5,
  sanitizeDealFinderSearchQuery,
  sanitizeDealFinderSlug,
  sanitizeDealRadarPayload,
  sanitizeDealRadarPriceVnd,
  sanitizeRadarDealItem,
  sanitizeRadarSpreadItem,
} from '../DealFinderWorkspace';
import {
  buildDealCsvRow,
  buildDealJsonItem,
  buildDealRadarCsvRows,
  buildDealRadarMarkdown,
  buildDealsMarkdown,
  copyDealFinderTextWithClipboard,
  triggerDealFinderDownload,
  type DealFinderDownloadAnchorLike,
} from '../deals-export';
import {
  EMPTY_RADAR_SIGNAL,
  type CrossPlatformDealRadarItem,
  type CrossPlatformPriceSpreadItem,
  type RadarIndex,
} from '@/lib/deal-radar';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`getter blew up on ${key}`);
      },
    });
  }
  return obj;
}

function makeValidProduct(
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: 'prod-1',
    slug: 'iphone-16-pro',
    name: 'iPhone 16 Pro',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    model_key: 'iphone-16-pro',
    category_id: 'cat-phones',
    category_slug: 'smartphones',
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    status: 'published',
    min_price: 25_000_000,
    max_price: 29_000_000,
    average_rating: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 9.0,
    total_reviews: 120,
    ...overrides,
  } as unknown as MasterProduct;
}

function makeValidRadarDeal(
  overrides: Partial<CrossPlatformDealRadarItem> = {}
): CrossPlatformDealRadarItem {
  return {
    id: 'deal-1',
    verdict: 'genuine_all_time_low',
    verdictBadgeVi: 'Gia thap nhat',
    productSlug: 'iphone-16-pro',
    productName: 'iPhone 16 Pro',
    brand: 'Apple',
    categorySlug: 'smartphones',
    productHref: '/smartphones/iphone-16-pro',
    imageUrl: 'https://cdn.rate.vn/phones/iphone-16-pro.webp',
    platform: 'shopee',
    merchantId: 'shop-apple-vn',
    merchantName: 'Apple Flagship Store',
    isOfficialMall: true,
    merchantRiskScore: 5,
    offerUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
    currency: 'VND',
    priceCurrent: 24_990_000,
    priceOriginal: 28_990_000,
    marketMedianPrice: 27_500_000,
    marketMinPrice: 24_990_000,
    marketMaxPrice: 29_990_000,
    savingsVsMedianVnd: 2_510_000,
    savingsVsMedianPct: 9.1,
    marketOfferCount: 8,
    claimedDiscountPct: 13.8,
    fakeMarkupPct: 0,
    jreviewsScore10: 9.2,
    explanationVi: 'Lowest verified price across stores.',
    ...overrides,
  };
}

function makeValidRadarSpread(
  overrides: Partial<CrossPlatformPriceSpreadItem> = {}
): CrossPlatformPriceSpreadItem {
  return {
    id: 'spread-1',
    productSlug: 'galaxy-s25-ultra',
    productName: 'Galaxy S25 Ultra',
    brand: 'Samsung',
    categorySlug: 'smartphones',
    productHref: '/smartphones/galaxy-s25-ultra',
    imageUrl: 'https://cdn.rate.vn/phones/s25-ultra.webp',
    currency: 'VND',
    platformCount: 4,
    offerCount: 12,
    minPrice: 26_000_000,
    maxPrice: 31_000_000,
    medianPrice: 28_500_000,
    spreadVnd: 5_000_000,
    spreadPct: 16.1,
    cheapestPlatform: 'lazada',
    cheapestMerchantName: 'Samsung Official',
    cheapestOfferUrl: 'https://lazada.vn/s25-ultra',
    priciestPlatform: 'cellphones',
    priciestMerchantName: 'Retail Store A',
    explanationVi: 'Wide price gap across platforms.',
    ...overrides,
  };
}

describe('DealFinderWorkspace runtime guards (#3383)', () => {
  test('sanitizeDealFinderSlug rejects hostile identifiers and prototype keys', () => {
    const badSlugs: unknown[] = [
      '',
      '   ',
      '.',
      '..',
      'a/b',
      'a\\b',
      'slug?x=1',
      'slug#hash',
      'has space',
      '__proto__',
      'constructor',
      'prototype',
      'PROTOTYPE',
      'CONSTRUCTOR',
      'bad\u0000slug',
      'bad\nslug',
      'bad\uD800slug',
      '\uD800\u0000\uDC00',
      'a'.repeat(161),
      null,
      undefined,
      123,
      true,
      Symbol('slug'),
      {},
      [],
    ];
    for (const bad of badSlugs) {
      assert.equal(sanitizeDealFinderSlug(bad), null);
    }

    assert.equal(
      sanitizeDealFinderSlug('  iphone-16_pro.max  '),
      'iphone-16_pro.max'
    );
  });

  test('sanitizeDealFinderCategorySlug accepts retail canonical slugs and rejects non-retail or hostile values', () => {
    assert.equal(sanitizeDealFinderCategorySlug('smartphones'), 'smartphones');
    assert.equal(sanitizeDealFinderCategorySlug('laptops'), 'laptops');
    assert.equal(sanitizeDealFinderCategorySlug('vps-hosting'), 'vps-hosting');

    const badCategories: unknown[] = [
      '',
      'all',
      'unknown-category',
      'restaurants',
      'cafes',
      'hospitals',
      '__proto__',
      'smartphones\u0000',
      'smartphones\uD800',
      null,
      undefined,
      42,
      Symbol('cat'),
    ];
    for (const bad of badCategories) {
      assert.equal(sanitizeDealFinderCategorySlug(bad), null);
    }
  });

  test('sanitizeDealFinderPath enforces safe root-relative paths', () => {
    assert.equal(
      sanitizeDealFinderPath('  /smartphones/iphone-16-pro?v=256gb  '),
      '/smartphones/iphone-16-pro?v=256gb'
    );

    const badPaths: unknown[] = [
      '',
      '   ',
      'smartphones/iphone-16-pro',
      '//evil.example/phish',
      '/smartphones/../admin',
      '/smartphones/./secret',
      '/smartphones\\evil',
      '/smartphones/\u0000bad',
      '/smartphones/\uD800bad',
      'javascript:alert(1)',
      `/${'a'.repeat(513)}`,
      null,
      undefined,
      Symbol('path'),
    ];
    for (const bad of badPaths) {
      assert.equal(sanitizeDealFinderPath(bad), null);
    }
  });

  test('sanitizeDealFinderExternalUrl enforces http/https without credentials', () => {
    assert.equal(
      sanitizeDealFinderExternalUrl('  https://shopee.vn/item?id=1  '),
      'https://shopee.vn/item?id=1'
    );
    assert.equal(
      sanitizeDealFinderExternalUrl('http://tiki.vn/product/123'),
      'http://tiki.vn/product/123'
    );

    const badUrls: unknown[] = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'https://user:pass@shopee.vn/item',
      'https://user@shopee.vn/item',
      'https://shopee.vn/item\u0000evil',
      'https://shopee.vn/item\uD800',
      '/relative/path',
      '//protocol-relative.example/item',
      `https://shopee.vn/${'a'.repeat(2050)}`,
      null,
      undefined,
      123,
      Symbol('url'),
      {},
    ];
    for (const bad of badUrls) {
      assert.equal(sanitizeDealFinderExternalUrl(bad), null);
    }
  });

  test('numeric sanitizers reject Symbols, booleans, objects, radix strings, -0, NaN, and Infinity', () => {
    const hostileNumbers: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -100,
      '0x10',
      '0XFF',
      '0b1010',
      '0o77',
      '-0x10',
      '100\u0000',
      '100\uD800',
      '',
      '   ',
      true,
      false,
      null,
      undefined,
      Symbol('num'),
      {},
      [100],
      BigInt(100),
    ];

    for (const bad of hostileNumbers) {
      assert.equal(sanitizeDealRadarPriceVnd(bad), null);
      assert.equal(sanitizeDealFinderBudgetVnd(bad), MAX_VALID_VND_PRICE);
      assert.equal(sanitizeDealFinderCount(bad), 0);
      assert.equal(sanitizeDealFinderPercent(bad), 0);
      assert.equal(sanitizeDealFinderScore5(bad), 0);
      assert.equal(sanitizeDealFinderExpertScore(bad), null);
    }

    assert.equal(sanitizeDealRadarPriceVnd(MAX_VALID_VND_PRICE + 1), null);
    assert.equal(
      sanitizeDealFinderBudgetVnd(MAX_VALID_VND_PRICE + 1),
      MAX_VALID_VND_PRICE
    );
    assert.equal(
      sanitizeDealFinderCount(MAX_VALID_VND_PRICE + 1),
      MAX_VALID_VND_PRICE
    );

    assert.equal(Object.is(sanitizeDealFinderCount(-0), 0), true);
    assert.equal(Object.is(sanitizeDealFinderPercent(-0), 0), true);
    assert.equal(Object.is(sanitizeDealFinderScore5(-0), 0), true);
    assert.equal(sanitizeDealRadarPriceVnd('25000000'), 25_000_000);
    assert.equal(sanitizeDealFinderBudgetVnd('30000000.4'), 30_000_000);
    assert.equal(sanitizeDealFinderCount('42.6'), 43);
    assert.equal(sanitizeDealFinderPercent('12.5'), 12.5);
    assert.equal(sanitizeDealFinderPercent(5000), 1000);
    assert.equal(sanitizeDealFinderScore5(4.85), 4.85);
    assert.equal(sanitizeDealFinderScore5(7.2), 5);
    assert.equal(sanitizeDealFinderExpertScore(9.2), 9.2);
    assert.equal(sanitizeDealFinderExpertScore(10.1), null);
    assert.equal(sanitizeDealFinderCurrency('VND'), 'VND');
    assert.equal(sanitizeDealFinderCurrency('PCT'), 'PCT');
    assert.equal(sanitizeDealFinderCurrency('USD'), undefined);
    assert.equal(formatDealRadarPriceVnd(Symbol('p'), 'en'), '-');
    assert.equal(resolveClaimedOriginalPriceVnd('0x100000', 100_000), null);
    assert.equal(formatDealPersonaScore(Number.NaN, 'default'), null);
  });

  test('text sanitizers prevent lone-surrogate fusion, preserve valid emoji pairs, and strip control chars', () => {
    // Must not fuse \uD800 + \u0000 + \uDC00 into a surrogate pair.
    const fusionAttempt = '\uD800\u0000\uDC00';
    assert.equal(sanitizeDealFinderSearchQuery(fusionAttempt), '');
    assert.equal(sanitizeDealFinderMarkdownCell(fusionAttempt), '-');
    assert.equal(sanitizeDealFinderCsvText(fusionAttempt), '');

    // Valid emoji pairs survive and are never split at slice boundaries.
    const emojiInput = `iPhone 📱🔥 ${'📱'.repeat(90)}`;
    const cleanSearch = sanitizeDealFinderSearchQuery(emojiInput);
    const cleanMd = sanitizeDealFinderMarkdownCell(emojiInput);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleanSearch), false);
    assert.equal(HAS_CONTROL_CHAR_RE.test(cleanSearch), false);
    assert.equal(cleanSearch.includes('📱🔥'), true);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleanMd), false);
    assert.equal(HAS_CONTROL_CHAR_RE.test(cleanMd), false);

    // Back-to-back control chars and pipe injection.
    const backToBack = '  Apple\u0000\u0001\u0007\r\n\t| Store\u001F  ';
    const mdCell = sanitizeDealFinderMarkdownCell(backToBack);
    assert.equal(HAS_CONTROL_CHAR_RE.test(mdCell), false);
    assert.equal(mdCell.includes('|'), false);
    assert.equal(mdCell, 'Apple - Store');

    // Export filename sanitizer.
    assert.equal(
      sanitizeDealFinderExportFilename('  ../Smartphones\u0000/../../evil  '),
      'smartphones-evil'
    );
    assert.equal(
      sanitizeDealFinderExportFilename('\uD800\u0000\uDC00', 'all'),
      'all'
    );
  });

  test('availableDealPersonas and rankProductsForDealFinder survive revoked Proxies, sparse arrays, and throwing getters', () => {
    const validPhone = makeValidProduct({
      specifications: {
        category_slug: 'smartphones',
        camera_score: 9.0,
        battery_mah: 5000,
      },
    });
    const throwingProduct = makeThrowingGetterObject([
      'id',
      'slug',
      'name',
      'brand',
      'entity_type',
      'category_slug',
      'specifications',
      'metadata',
      'min_price',
      'max_price',
    ]);
    const revokedProduct = makeRevokedProxy({ slug: 'revoked' });

    const sparseProducts = new Array<MasterProduct>(25);
    sparseProducts[2] = validPhone;
    sparseProducts[5] = throwingProduct as unknown as MasterProduct;
    sparseProducts[9] = revokedProduct as unknown as MasterProduct;
    sparseProducts[12] = null as unknown as MasterProduct;
    sparseProducts[15] = makeValidProduct({
      id: 'place-1',
      slug: 'cafe-1',
      entity_type: 'place',
    } as Partial<MasterProduct>);

    const personas = availableDealPersonas(sparseProducts, 'all');
    assert.equal(personas.includes('default'), true);

    const ranked = rankProductsForDealFinder(sparseProducts, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 50_000_000,
      searchQuery: 'iphone',
    });
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0]?.slug, 'iphone-16-pro');
    assert.equal(ranked[0]?.spreadSavingsVnd, 4_000_000);

    // Revoked proxy for products array or options object returns cleanly.
    const revokedArray = makeRevokedProxy<MasterProduct[]>([]);
    assert.deepEqual(availableDealPersonas(revokedArray, 'all'), ['default']);
    assert.deepEqual(
      rankProductsForDealFinder(revokedArray, {
        categoryFilter: 'all',
        persona: 'default',
        maxBudgetVnd: 50_000_000,
        searchQuery: '',
      }),
      []
    );
    assert.deepEqual(
      rankProductsForDealFinder(
        [validPhone],
        makeRevokedProxy({
          categoryFilter: 'all' as const,
          persona: 'default' as const,
          maxBudgetVnd: 50_000_000,
          searchQuery: '',
        })
      ),
      []
    );
  });

  test('filterValidRadarDeals, filterValidRadarSpreads, and sanitizeDealRadarPayload guard hostile records', () => {
    const validDeal = makeValidRadarDeal({
      offerUrl: 'javascript:alert(1)',
      productHref: '/smartphones/../../etc/passwd',
      productName: 'iPhone\uD800\u0000\uDC00 16 Pro 📱',
    });
    const throwingDeal = makeThrowingGetterObject([
      'id',
      'categorySlug',
      'priceCurrent',
      'currency',
    ]);
    const revokedDeal = makeRevokedProxy({ categorySlug: 'smartphones' });

    const sparseDeals = new Array<CrossPlatformDealRadarItem>(10);
    sparseDeals[1] = validDeal;
    sparseDeals[3] = throwingDeal as unknown as CrossPlatformDealRadarItem;
    sparseDeals[6] = revokedDeal as unknown as CrossPlatformDealRadarItem;

    const cleanedDeals = filterValidRadarDeals(sparseDeals, 'all');
    assert.equal(cleanedDeals.length, 1);
    assert.equal(cleanedDeals[0]?.offerUrl, '');
    assert.equal(cleanedDeals[0]?.productHref, '');
    assert.equal(cleanedDeals[0]?.productName, 'iPhone 16 Pro 📱');
    assert.equal(
      HAS_LONE_SURROGATE_RE.test(cleanedDeals[0]?.productName ?? ''),
      false
    );

    const validSpread = makeValidRadarSpread({
      cheapestOfferUrl: 'https://user:pass@evil.example/deal',
    });
    const sparseSpreads = new Array<CrossPlatformPriceSpreadItem>(8);
    sparseSpreads[2] = validSpread;
    sparseSpreads[4] = makeRevokedProxy({}) as CrossPlatformPriceSpreadItem;
    const cleanedSpreads = filterValidRadarSpreads(sparseSpreads, 'all');
    assert.equal(cleanedSpreads.length, 1);
    assert.equal(cleanedSpreads[0]?.cheapestOfferUrl, '');

    assert.equal(sanitizeRadarDealItem(makeRevokedProxy({})), null);
    assert.equal(sanitizeRadarSpreadItem(makeRevokedProxy({})), null);
    assert.equal(sanitizeDealRadarPayload(makeRevokedProxy({})), null);
    assert.equal(sanitizeDealRadarPayload(null), null);

    const payload = sanitizeDealRadarPayload({
      totalClustersAnalyzed: -5,
      totalOffersAnalyzed: '0x100',
      genuineDeals: sparseDeals,
      fakeSaleTraps: makeRevokedProxy([]),
      priceSpreadLeaders: sparseSpreads,
    });
    assert.ok(payload);
    assert.equal(payload.totalClustersAnalyzed, 0);
    assert.equal(payload.totalOffersAnalyzed, 0);
    assert.equal(payload.genuineDeals.length, 1);
    assert.equal(payload.fakeSaleTraps.length, 0);
    assert.equal(payload.priceSpreadLeaders.length, 1);
  });

  test('CSV, JSON, and Markdown exports preserve formula neutralization, sanitize URLs, and keep strict 5-star display', () => {
    const formulaProduct = makeValidProduct({
      name: '=CMD|calc\u0000\uD800',
      brand: '+Apple\u0007',
      slug: 'iphone-16-pro',
    });
    const ranked = rankProductsForDealFinder([formulaProduct], {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 50_000_000,
      searchQuery: '',
    });
    assert.equal(ranked.length, 1);

    const row = buildDealCsvRow(
      ranked[0]!,
      'default',
      'javascript:alert(1)',
      EMPTY_RADAR_SIGNAL
    );
    // Origin was hostile, so only safe relative productHref remains.
    assert.equal(typeof row[10], 'string');
    assert.equal(String(row[10]).startsWith('/'), true);
    // CSV formula neutralization via escapeCsvCell still prefixes dangerous leading chars.
    assert.equal(
      escapeCsvCell(row[1]).startsWith("'") ||
        escapeCsvCell(row[1]).startsWith('"\''),
      true
    );
    assert.equal(
      escapeCsvCell(row[2]).startsWith("'") ||
        escapeCsvCell(row[2]).startsWith('"\''),
      true
    );
    // Expert score exported on 5-star scale (9.0 -> 4.5).
    assert.equal(row[6], '4.5');

    const jsonItem = buildDealJsonItem(ranked[0]!, EMPTY_RADAR_SIGNAL);
    assert.equal(HAS_CONTROL_CHAR_RE.test(jsonItem.name), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(jsonItem.name), false);

    const emptyIndex: RadarIndex = new Map();
    const md = buildDealsMarkdown({
      t: (k, values) => `${k}:${values ? JSON.stringify(values) : ''}`,
      locale: 'en',
      persona: 'default',
      personaLabel: 'Best\u0000 | Pick',
      maxBudgetVnd: Number.NaN,
      url: 'javascript:alert(1)',
      rankedDeals: ranked,
      radarIndex: emptyIndex,
    });
    assert.equal(md.includes('javascript:'), false);
    assert.equal(md.includes('Best - Pick'), true);

    const radarRows = buildDealRadarCsvRows(
      [makeValidRadarDeal({ productName: '=1+1', jreviewsScore10: 9.0 })],
      [],
      [makeValidRadarSpread()],
      'en'
    );
    assert.equal(radarRows.length, 2);
    assert.equal(radarRows[0]?.[12], '4.5');
    assert.equal(escapeCsvCell(radarRows[0]?.[1]).startsWith("'="), true);

    const radarMd = buildDealRadarMarkdown({
      t: (k, values) => `${k}:${values ? JSON.stringify(values) : ''}`,
      locale: 'en',
      categoryLabel: 'Phones\u0000 | Top',
      totalClustersAnalyzed: Number.POSITIVE_INFINITY,
      totalOffersAnalyzed: -42,
      genuineDeals: [makeValidRadarDeal({ jreviewsScore10: 9.0 })],
      fakeSaleTraps: [],
      priceSpreadLeaders: [makeValidRadarSpread()],
    });
    assert.equal(radarMd.includes('Phones - Top'), true);
    assert.equal(radarMd.includes('★ 4.5'), true);
  });

  test('copyDealFinderTextWithClipboard handles success, errors, and lone surrogates safely', async () => {
    let written = '';
    const ok = await copyDealFinderTextWithClipboard('hello\uD800world📱', {
      async writeText(value: string) {
        written = value;
      },
    });
    assert.equal(ok, true);
    assert.equal(written, 'helloworld📱');

    const failed = await copyDealFinderTextWithClipboard('hello', {
      async writeText() {
        throw new Error('clipboard denied');
      },
    });
    assert.equal(failed, false);
    assert.equal(await copyDealFinderTextWithClipboard('hello', null), false);
    assert.equal(
      await copyDealFinderTextWithClipboard(123 as unknown as string, {
        async writeText() {},
      }),
      false
    );
  });

  test('triggerDealFinderDownload wraps Blob/DOM/URL errors and always runs finally cleanup', () => {
    let clicked = false;
    let removed = false;
    let revokedUrl = '';
    const anchor: DealFinderDownloadAnchorLike = {
      href: '',
      download: '',
      style: {},
      parentNode: {
        removeChild() {
          removed = true;
        },
      },
      click() {
        clicked = true;
      },
    };

    const ok = triggerDealFinderDownload(
      'col1,col2\n1,2',
      'text/csv;charset=utf-8;',
      'rate-deals.csv',
      {
        createBlob: (parts, options) => new Blob(parts, options),
        createObjectURL: () => 'blob:rate-test-1',
        revokeObjectURL: (u) => {
          revokedUrl = u;
        },
        createAnchor: () => anchor,
        appendAnchor: () => {},
      }
    );
    assert.equal(ok, true);
    assert.equal(clicked, true);
    assert.equal(removed, true);
    assert.equal(revokedUrl, 'blob:rate-test-1');

    // Even when anchor.click() throws AND removeChild() throws, revokeObjectURL still runs.
    let revokedAfterThrow = '';
    const throwingAnchor: DealFinderDownloadAnchorLike = {
      href: '',
      download: '',
      style: {},
      parentNode: {
        removeChild() {
          throw new Error('removeChild failed');
        },
      },
      click() {
        throw new Error('click failed');
      },
    };
    const failed = triggerDealFinderDownload(
      '{}',
      'application/json',
      'rate.json',
      {
        createBlob: (parts, options) => new Blob(parts, options),
        createObjectURL: () => 'blob:rate-test-2',
        revokeObjectURL: (u) => {
          revokedAfterThrow = u;
        },
        createAnchor: () => throwingAnchor,
        appendAnchor: () => {},
      }
    );
    assert.equal(failed, false);
    assert.equal(revokedAfterThrow, 'blob:rate-test-2');

    // Non-string content fails safely.
    assert.equal(
      triggerDealFinderDownload(
        null as unknown as string,
        'text/plain',
        'a.txt'
      ),
      false
    );
  });
});
