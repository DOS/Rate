import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMerchantsDirectoryCsv,
  buildMerchantsDirectoryJsonPayload,
  buildMerchantsDirectoryMarkdown,
  copyMerchantsMarkdownWithClipboard,
  evaluateMerchantDirectoryTrustBadge,
  filterVerifiedSafeDirectoryMerchants,
  formatMerchantDirectoryPriceRange,
  merchantDirectoryDosafeDisplay,
  merchantDirectoryReviewRiskDisplay,
  merchantDirectoryTrustDisplay,
  resolveDirectoryMerchantFakeDiscountCount,
  sanitizeMerchantDirectoryBreakdown,
  sanitizeMerchantDirectoryCount,
  sanitizeMerchantDirectoryExternalUrl,
  sanitizeMerchantDirectoryId,
  sanitizeMerchantDirectoryItem,
  sanitizeMerchantDirectoryItems,
  sanitizeMerchantDirectoryMarkdownCell,
  sanitizeMerchantDirectoryPage,
  sanitizeMerchantDirectoryPlatform,
  sanitizeMerchantDirectoryPriceVnd,
  sanitizeMerchantDirectoryRatingStar,
  sanitizeMerchantDirectoryScore100,
  sanitizeMerchantDirectorySearchQuery,
  sanitizeMerchantDirectorySlug,
  sanitizeMerchantDirectorySummary,
  triggerMerchantDirectoryDownload,
  updateOpenSafeDetailsIds,
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import { selectMerchantRadar } from '@/lib/deal-radar';
import { normalizeOfferId } from '@repo/shared-data/rules';
import {
  normalizeMerchantRadarId,
  selectMerchantDirectoryRadar,
  type CrossPlatformDealRadarResponse,
} from '../merchant-directory-radar';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

function makeValidMerchant(
  overrides: Partial<MerchantDirectoryExplorerItem> = {}
): MerchantDirectoryExplorerItem {
  return {
    id: 'merchant-1',
    platform: 'shopee',
    platform_shop_id: 'shop-100',
    name: 'Official Flagship Store',
    slug: 'official-flagship-store',
    url: 'https://shopee.vn/official-flagship',
    is_official: true,
    rating_star: 4.8,
    follower_count: 12500,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 8,
    dosafe_risk_known: true,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 92,
    product_count: 42,
    min_price: 500_000,
    max_price: 2_500_000,
    review_risk_breakdown: {
      total_reviews: 120,
      authentic_count: 110,
      coin_spam_count: 6,
      seeding_fake_count: 4,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 8,
    },
    updated_at: '2026-10-01T00:00:00Z',
    activeFakeDiscountCount: 0,
    ...overrides,
  };
}

describe('MerchantDirectoryExplorer runtime guards (#3374)', () => {
  test('sanitizeMerchantDirectoryId and Slug reject hostile identifiers', () => {
    const badIds: unknown[] = [
      '',
      '   ',
      '.',
      '..',
      'a/b',
      'a\\b',
      'id?x=1',
      'id#frag',
      'has space',
      '__proto__',
      'constructor',
      'prototype',
      'CONSTRUCTOR',
      'bad\u0000id',
      'bad\nid',
      'bad\uD800id',
      '\uD800\u0000\uDC00',
      'a'.repeat(161),
      null,
      undefined,
      123,
      true,
      Symbol('id'),
      {},
      [],
    ];
    for (const bad of badIds) {
      assert.equal(sanitizeMerchantDirectoryId(bad), null);
      assert.equal(sanitizeMerchantDirectorySlug(bad), null);
    }

    assert.equal(
      sanitizeMerchantDirectoryId('  m-shop_123.vn  '),
      'm-shop_123.vn'
    );
    assert.equal(
      sanitizeMerchantDirectorySlug('official-store-1'),
      'official-store-1'
    );
  });

  test('sanitizeMerchantDirectoryExternalUrl enforces http/https without credentials', () => {
    const badUrls: unknown[] = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/shop',
      'https://user:pass@shopee.vn/shop',
      'https://user@shopee.vn/shop',
      'https://shopee.vn/shop\u0000evil',
      'https://shopee.vn/shop\uD800',
      '/relative/path',
      '//protocol-relative.example/shop',
      `https://shopee.vn/${'a'.repeat(2100)}`,
      null,
      undefined,
      123,
      Symbol('url'),
    ];
    for (const bad of badUrls) {
      assert.equal(sanitizeMerchantDirectoryExternalUrl(bad), null);
    }

    assert.equal(
      sanitizeMerchantDirectoryExternalUrl(
        '  https://shopee.vn/shop/123?tab=1  '
      ),
      'https://shopee.vn/shop/123?tab=1'
    );
    assert.equal(
      sanitizeMerchantDirectoryExternalUrl('http://lazada.vn/shop'),
      'http://lazada.vn/shop'
    );
  });

  test('numeric score, count, rating, and price sanitizers reject hostile values and normalize -0', () => {
    const hostileNumbers: unknown[] = [
      NaN,
      Infinity,
      -Infinity,
      Symbol('n'),
      true,
      false,
      {},
      [],
      '0x10',
      '0b101',
      '0o77',
      '-0x1',
      'NaN',
      'Infinity',
      '12\u00003',
      '12\uD8003',
      '   ',
      null,
      undefined,
    ];

    for (const bad of hostileNumbers) {
      assert.equal(sanitizeMerchantDirectoryScore100(bad), null);
      assert.equal(sanitizeMerchantDirectoryCount(bad), 0);
      assert.equal(sanitizeMerchantDirectoryRatingStar(bad), null);
      assert.equal(sanitizeMerchantDirectoryPriceVnd(bad), null);
      assert.equal(merchantDirectoryTrustDisplay(bad), null);
    }

    // -0 normalization
    assert.equal(Object.is(sanitizeMerchantDirectoryScore100(-0), 0), true);
    assert.equal(Object.is(sanitizeMerchantDirectoryScore100('-0'), 0), true);
    assert.equal(Object.is(sanitizeMerchantDirectoryCount(-0), 0), true);
    assert.equal(Object.is(merchantDirectoryTrustDisplay(-0)?.score, 0), true);

    // Clamping & bounds
    assert.equal(sanitizeMerchantDirectoryScore100(150), 100);
    assert.equal(sanitizeMerchantDirectoryScore100(-25), 0);
    assert.equal(sanitizeMerchantDirectoryCount(-5), 0);
    assert.equal(sanitizeMerchantDirectoryCount(99_999_999), 10_000_000);
    assert.equal(sanitizeMerchantDirectoryRatingStar(0), null);
    assert.equal(sanitizeMerchantDirectoryRatingStar(-1), null);
    assert.equal(sanitizeMerchantDirectoryRatingStar(7.5), 5);
    assert.equal(sanitizeMerchantDirectoryRatingStar('4.6'), 4.6);
    assert.equal(sanitizeMerchantDirectoryPriceVnd(0), null);
    assert.equal(
      sanitizeMerchantDirectoryPriceVnd(MAX_VALID_VND_PRICE + 1),
      null
    );
    assert.equal(sanitizeMerchantDirectoryPriceVnd('1250000'), 1_250_000);
  });

  test('lone-surrogate coalescing, valid emoji pairs, and back-to-back control chars', () => {
    // Must not coalesce \uD800\u0000\uDC00 into a surrogate pair.
    const coalescing = 'Shop \uD800\u0000\uDC00 Name';
    const cleanedQuery = sanitizeMerchantDirectorySearchQuery(coalescing);
    assert.equal(LONE_SURROGATE_RE.test(cleanedQuery), false);
    assert.equal(cleanedQuery, 'Shop Name');

    const cleanedCell = sanitizeMerchantDirectoryMarkdownCell(coalescing);
    assert.equal(LONE_SURROGATE_RE.test(cleanedCell), false);
    assert.equal(cleanedCell, 'Shop Name');

    // Valid emoji pairs survive and are never split on UTF-16 slice boundaries.
    const withEmoji = 'Official 🔥🛡️ Store';
    assert.equal(sanitizeMerchantDirectorySearchQuery(withEmoji), withEmoji);
    assert.equal(sanitizeMerchantDirectoryMarkdownCell(withEmoji), withEmoji);
    // Max length cutting right in the middle of the surrogate pair at index 10.
    const slicedCell = sanitizeMerchantDirectoryMarkdownCell(
      '012345678🔥end',
      '-',
      'en',
      10
    );
    assert.equal(LONE_SURROGATE_RE.test(slicedCell), false);
    assert.equal(slicedCell, '012345678');

    // Back-to-back control-char strings collapse cleanly.
    const ctrlOnly = '\u0000\u0001\u0007\u001f\r\n\t';
    assert.equal(sanitizeMerchantDirectorySearchQuery(ctrlOnly), '');
    assert.equal(
      sanitizeMerchantDirectoryMarkdownCell(ctrlOnly, 'Fallback'),
      'Fallback'
    );
    assert.equal(
      sanitizeMerchantDirectoryMarkdownCell('A\u0000\u0001\u0002|B\n\tC'),
      'A -B C'
    );
  });

  test('display helpers survive revoked Proxies, throwing getters, and non-plain objects', () => {
    const revoked = makeRevokedProxy({
      dosafe_risk_score: 10,
      dosafe_risk_known: true,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 20 },
      min_price: 100_000,
      max_price: 200_000,
    });
    assert.equal(merchantDirectoryDosafeDisplay(revoked), null);
    assert.equal(merchantDirectoryReviewRiskDisplay(revoked), null);
    assert.equal(formatMerchantDirectoryPriceRange(revoked, 'vi'), null);

    const throwing = makeThrowingGetterObject([
      'dosafe_risk_score',
      'dosafe_risk_known',
      'review_risk_score',
      'review_risk_breakdown',
      'min_price',
      'max_price',
      'currency',
    ]);
    assert.equal(merchantDirectoryDosafeDisplay(throwing), null);
    assert.equal(merchantDirectoryReviewRiskDisplay(throwing), null);
    assert.equal(formatMerchantDirectoryPriceRange(throwing, 'vi'), null);

    // Revoked Proxy nested inside review_risk_breakdown
    const revokedBreakdown = makeRevokedProxy({ total_reviews: 50 });
    assert.equal(
      merchantDirectoryReviewRiskDisplay({
        review_risk_score: 15,
        review_risk_breakdown: revokedBreakdown,
      }),
      null
    );
    assert.deepEqual(sanitizeMerchantDirectoryBreakdown(revokedBreakdown), {
      total_reviews: 0,
      authentic_count: 0,
      coin_spam_count: 0,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 0,
    });
  });

  test('sanitizeMerchantDirectoryItems and Page guard sparse arrays, revoked Proxies, throwing getters, and duplicates', () => {
    const revokedArray = makeRevokedProxy([makeValidMerchant()]);
    assert.deepEqual(sanitizeMerchantDirectoryItems(revokedArray), []);

    // Huge sparse array with only two valid slots and one hostile slot
    const sparse = new Array<unknown>(100_000);
    sparse[5] = makeValidMerchant({
      id: 'm-1',
      name: 'First \uD800\u0000\uDC00 🔥',
    });
    sparse[10] = makeValidMerchant({ id: 'm-1', name: 'Duplicate ID' });
    sparse[15] = makeValidMerchant({ id: '../evil', name: 'Traversal' });
    sparse[20] = makeRevokedProxy(makeValidMerchant({ id: 'm-revoked' }));
    sparse[25] = makeThrowingGetterObject(['id', 'name', 'platform']);
    sparse[30] = makeValidMerchant({
      id: 'm-2',
      url: 'javascript:alert(1)',
      platform: '__proto__',
      follower_count: -0,
    });

    // Throwing getter directly on an array slot
    Object.defineProperty(sparse, 40, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('slot getter exploded');
      },
    });

    const items = sanitizeMerchantDirectoryItems(sparse);
    assert.equal(items.length, 2);
    assert.equal(items[0]!.id, 'm-1');
    assert.equal(items[0]!.name, 'First 🔥');
    assert.equal(items[1]!.id, 'm-2');
    assert.equal(items[1]!.url, null);
    assert.equal(items[1]!.platform, 'shopee');
    assert.equal(Object.is(items[1]!.follower_count, 0), true);

    assert.equal(sanitizeMerchantDirectoryItem(null), null);
    assert.equal(sanitizeMerchantDirectoryItem(makeRevokedProxy({})), null);

    const page = sanitizeMerchantDirectoryPage({
      items: sparse,
      matched: -10,
      offset: '0x20',
    });
    assert.equal(page.items.length, 2);
    assert.equal(page.matched, 2);
    assert.equal(page.offset, 0);

    assert.deepEqual(sanitizeMerchantDirectoryPage(makeRevokedProxy({})), {
      items: [],
      matched: 0,
      offset: 0,
    });
  });

  test('sanitizeMerchantDirectorySummary rejects prototype keys, revoked Proxies, and hostile counts', () => {
    assert.deepEqual(sanitizeMerchantDirectorySummary(makeRevokedProxy({})), {
      total: 0,
      official: 0,
      safe: 0,
      avgTrust: null,
      platformCounts: Object.create(null),
    });

    const hostileCounts = JSON.parse(
      '{"shopee": 12, "__proto__": 99, "constructor": 50, "prototype": 10, "tiki": "0x10", "lazada": -0}'
    ) as Record<string, unknown>;
    const summary = sanitizeMerchantDirectorySummary({
      total: '42',
      official: -5,
      safe: '0x10',
      avgTrust: 87.6,
      platformCounts: hostileCounts,
    });
    assert.equal(summary.total, 42);
    assert.equal(summary.official, 0);
    assert.equal(summary.safe, 0);
    assert.equal(summary.avgTrust, 88);
    assert.equal(summary.platformCounts['shopee'], 12);
    assert.equal(summary.platformCounts['tiki'], 0);
    assert.equal(Object.is(summary.platformCounts['lazada'], 0), true);
    assert.equal(Object.hasOwn(summary.platformCounts, '__proto__'), false);
    assert.equal(Object.hasOwn(summary.platformCounts, 'constructor'), false);
    assert.equal(Object.hasOwn(summary.platformCounts, 'prototype'), false);

    assert.equal(sanitizeMerchantDirectoryPlatform('__proto__'), 'shopee');
    assert.equal(sanitizeMerchantDirectoryPlatform('bad/plat'), 'shopee');
    assert.equal(sanitizeMerchantDirectoryPlatform('  Tiki  '), 'tiki');
  });

  test('trust badge, fake discount resolution, and verified safe filtering survive hostile rows', () => {
    const revoked = makeRevokedProxy(makeValidMerchant());
    assert.equal(
      resolveDirectoryMerchantFakeDiscountCount(revoked, null),
      null
    );
    assert.equal(
      evaluateMerchantDirectoryTrustBadge(revoked, null).verifiedSafe,
      false
    );

    const throwing = makeThrowingGetterObject([
      'id',
      'name',
      'dosafe_risk_score',
      'review_risk_score',
      'activeFakeDiscountCount',
    ]) as unknown as MerchantDirectoryExplorerItem;
    assert.equal(
      evaluateMerchantDirectoryTrustBadge(throwing, null).verifiedSafe,
      false
    );

    const sparse = new Array<MerchantDirectoryExplorerItem>(500);
    sparse[1] = makeValidMerchant({ id: 'safe-1' });
    sparse[2] = revoked;
    sparse[3] = throwing;
    const verified = filterVerifiedSafeDirectoryMerchants(sparse, null);
    assert.equal(verified.length, 1);
    assert.equal(verified[0]!.id, 'safe-1');
  });

  test('CSV, JSON, and Markdown exports sanitize hostile rows and preserve CSV formula protection', () => {
    const sparse = new Array<MerchantDirectoryExplorerItem>(20);
    sparse[0] = makeValidMerchant({
      id: 'm-formula',
      name: '=CMD("calc") \uD800\u0000\uDC00 🔥',
      platform_shop_id: '@SUM(A1)',
      url: 'javascript:alert(1)',
    });
    sparse[1] = makeRevokedProxy(makeValidMerchant({ id: 'm-revoked' }));
    sparse[2] = makeValidMerchant({ id: '../bad-id', name: 'Dropped' });

    const csv = buildMerchantsDirectoryCsv({ merchants: sparse });
    assert.ok(csv.startsWith('\uFEFF'));
    assert.equal(LONE_SURROGATE_RE.test(csv), false);
    // Formula cells must be neutralized by escapeCsvCell (prefixed with ').
    assert.ok(csv.includes("'=CMD"));
    assert.ok(csv.includes("'@SUM(A1)"));
    assert.ok(csv.includes('🔥'));

    const json = buildMerchantsDirectoryJsonPayload({
      merchants: sparse,
      exportedAt: '2026-10-01T00:00:00Z',
    });
    assert.equal(json.merchantCount, 1);
    assert.equal(json.merchants[0]!['id'], 'm-formula');
    assert.equal(json.merchants[0]!['url'], null);
    assert.equal('dosafe_risk_known' in json.merchants[0]!, false);

    const md = buildMerchantsDirectoryMarkdown({
      merchants: sparse,
      t: (key, values) =>
        key === 'dirMdHeading' ? `Directory (${values?.count ?? 0})` : key,
      locale: 'en',
    });
    assert.equal(LONE_SURROGATE_RE.test(md), false);
    assert.ok(md.startsWith('Directory (2)'));
    assert.ok(md.includes('🔥'));
  });

  test('updateOpenSafeDetailsIds rejects unsafe IDs and non-Set inputs', () => {
    const start = new Set<string>(['m-1']);
    assert.equal(updateOpenSafeDetailsIds(start, '../evil', true), start);
    assert.equal(updateOpenSafeDetailsIds(start, '__proto__', true), start);
    const opened = updateOpenSafeDetailsIds(start, 'm-2', true);
    assert.equal(opened.has('m-2'), true);
    const closed = updateOpenSafeDetailsIds(opened, 'm-2', false);
    assert.equal(closed.has('m-2'), false);
    const fromBadPrev = updateOpenSafeDetailsIds(
      null as unknown as Set<string>,
      'm-3',
      true
    );
    assert.equal(fromBadPrev.has('m-3'), true);
  });

  test('copyMerchantsMarkdownWithClipboard and triggerMerchantDirectoryDownload fail closed with cleanup', async () => {
    assert.equal(
      await copyMerchantsMarkdownWithClipboard({
        matchedCount: -0,
        fetchAllMatching: async () => [makeValidMerchant()],
        buildMarkdown: () => 'md',
        clipboard: { writeText: async () => {} },
      }),
      false
    );
    assert.equal(
      await copyMerchantsMarkdownWithClipboard({
        matchedCount: Number.NaN,
        fetchAllMatching: async () => [makeValidMerchant()],
        buildMarkdown: () => 'md',
        clipboard: { writeText: async () => {} },
      }),
      false
    );

    let writtenText = '';
    assert.equal(
      await copyMerchantsMarkdownWithClipboard({
        matchedCount: 1,
        fetchAllMatching: async () => [makeValidMerchant()],
        buildMarkdown: () => '# Merchants',
        clipboard: {
          writeText: async (text) => {
            writtenText = text;
          },
        },
      }),
      true
    );
    assert.equal(writtenText, '# Merchants');

    // Without document, download returns false cleanly.
    assert.equal(
      triggerMerchantDirectoryDownload('a,b', 'text/csv', 'test.csv'),
      false
    );

    // Simulate DOM anchor click throwing and verify finally cleanup runs.
    let removed = false;
    let revoked = false;
    const fakeAnchor = {
      href: '',
      download: '',
      parentNode: null as { removeChild: (el: unknown) => void } | null,
      click() {
        throw new Error('click blocked');
      },
    };
    const fakeBody = {
      appendChild(el: typeof fakeAnchor) {
        el.parentNode = fakeBody;
      },
      removeChild() {
        removed = true;
      },
    };
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          body: fakeBody,
          createElement: () => fakeAnchor,
        },
      });
      URL.createObjectURL = () => 'blob:mock-url';
      URL.revokeObjectURL = () => {
        revoked = true;
      };
      const ok = triggerMerchantDirectoryDownload(
        'csv-content',
        'text/csv',
        'report.csv'
      );
      assert.equal(ok, false);
      assert.equal(removed, true);
      assert.equal(revoked, true);
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: origDocument,
      });
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  test('merchant-directory-radar normalizes IDs and selects merchant radar without pulling rules (#3857)', () => {
    assert.equal(normalizeMerchantRadarId('  bait-1\u0000  '), 'bait-1');
    assert.equal(
      normalizeMerchantRadarId('shopee:12345.678'),
      'shopee:12345.678'
    );
    const badIds: unknown[] = [
      '',
      '   ',
      '000',
      'null',
      'undefined',
      'NaN',
      '__proto__',
      'constructor',
      'prototype',
      '..bad..',
      '.lead',
      'trail.',
      ':bad',
      'bad:',
      'a::b',
      '---',
      'bad\uD800id',
      'a'.repeat(513),
      null,
      undefined,
      123,
      { toString: () => 'valid-id' },
    ];
    for (const bad of badIds) {
      assert.equal(normalizeMerchantRadarId(bad), '');
    }

    const payload = {
      genuineDeals: [
        {
          productSlug: 'iphone-16',
          merchantId: ' shopee:100 ',
          merchantName: 'Alpha Store',
          savingsVsMedianPct: 12.5,
        },
        {
          productSlug: 'galaxy-s25',
          merchantId: 'other-id',
          merchantName: '  ALPHA STORE  ',
          savingsVsMedianPct: 24.4,
        },
        {
          productSlug: 'unrelated',
          merchantId: 'shopee:999',
          merchantName: 'Other Shop',
          savingsVsMedianPct: 40,
        },
      ],
      fakeSaleTraps: [
        {
          productSlug: 'trap-1',
          merchantId: 'shopee:100',
          merchantName: 'Alpha Store',
          fakeMarkupPct: 35,
        },
      ],
    } as unknown as CrossPlatformDealRadarResponse;

    const selected = selectMerchantDirectoryRadar(payload, {
      id: 'shopee:100',
      name: 'Alpha Store',
    });
    assert.equal(selected.genuineDealCount, 2);
    assert.equal(selected.fakeTrapCount, 1);
    assert.equal(selected.bestSavingsPct, 24.4);

    // Also supports API `{ data }` envelope and partial trap-only payloads.
    const enveloped = selectMerchantDirectoryRadar(
      { data: payload } as unknown as CrossPlatformDealRadarResponse,
      { id: 'shopee:100', name: '' }
    );
    assert.equal(enveloped.genuineDealCount, 1);
    assert.equal(enveloped.fakeTrapCount, 1);
    assert.equal(enveloped.bestSavingsPct, 12.5);

    const trapsOnly = selectMerchantDirectoryRadar(
      {
        fakeSaleTraps: [
          {
            productSlug: 'trap-only',
            merchantId: 'm-trap',
            merchantName: 'Trap Shop',
            fakeMarkupPct: 50,
          },
        ],
      } as unknown as CrossPlatformDealRadarResponse,
      { id: 'm-trap', name: 'Trap Shop' }
    );
    assert.equal(trapsOnly.genuineDealCount, 0);
    assert.equal(trapsOnly.fakeTrapCount, 1);
    assert.equal(Object.is(trapsOnly.bestSavingsPct, 0), true);

    const envelopedTrapsOnly = selectMerchantDirectoryRadar(
      {
        data: {
          fakeSaleTraps: [
            {
              productSlug: 'enveloped-trap-only',
              merchantId: 'm-trap',
              merchantName: 'Trap Shop',
              fakeMarkupPct: 45,
            },
          ],
        },
      } as unknown as CrossPlatformDealRadarResponse,
      { id: 'm-trap', name: 'Trap Shop' }
    );
    assert.equal(envelopedTrapsOnly.genuineDealCount, 0);
    assert.equal(envelopedTrapsOnly.fakeTrapCount, 1);
    assert.equal(Object.is(envelopedTrapsOnly.bestSavingsPct, 0), true);

    // Differential parity against canonical normalizeOfferId & selectMerchantRadar.
    const parityIds: unknown[] = [
      '  bait-1\u0000  ',
      'shopee:12345.678',
      'a_b-c.d:e',
      '',
      '   ',
      '000',
      'null',
      'undefined',
      'NaN',
      '__proto__',
      'constructor',
      'prototype',
      '..bad..',
      '.lead',
      'trail.',
      ':bad',
      'bad:',
      'a::b',
      '---',
      'bad\uD800id',
      'a'.repeat(513),
      null,
      undefined,
      123,
    ];
    for (const candidate of parityIds) {
      assert.equal(
        normalizeMerchantRadarId(candidate),
        normalizeOfferId(candidate),
        `normalizeMerchantRadarId must match normalizeOfferId for ${String(candidate)}`
      );
    }

    for (const merchant of [
      { id: 'shopee:100', name: 'Alpha Store' },
      { id: 'shopee:100', name: '' },
      { id: '', name: 'Alpha Store' },
      { id: 'null', name: 'undefined' },
      { id: 'shopee:999', name: 'Other Shop' },
    ]) {
      assert.deepEqual(
        selectMerchantDirectoryRadar(payload, merchant),
        selectMerchantRadar(payload, merchant),
        `selectMerchantDirectoryRadar must match selectMerchantRadar for ${JSON.stringify(merchant)}`
      );
    }

    // Null-prototype payloads and merchants work cleanly.
    const nullPayload = Object.assign(Object.create(null), {
      genuineDeals: [
        Object.assign(Object.create(null), {
          productSlug: 'p-1',
          merchantId: 'm-null',
          merchantName: 'Null Shop',
          savingsVsMedianPct: 19.5,
        }),
      ],
      fakeSaleTraps: [
        Object.assign(Object.create(null), {
          productSlug: 'p-2',
          merchantId: 'm-null',
          merchantName: 'Null Shop',
        }),
      ],
    }) as unknown as CrossPlatformDealRadarResponse;
    const nullMerchant = Object.assign(Object.create(null), {
      id: 'm-null',
      name: 'Null Shop',
    }) as { id: string; name: string };
    const nullRes = selectMerchantDirectoryRadar(nullPayload, nullMerchant);
    assert.equal(nullRes.genuineDealCount, 1);
    assert.equal(nullRes.fakeTrapCount, 1);
    assert.equal(nullRes.bestSavingsPct, 19.5);

    // Hostile payloads (revoked Proxy, throwing getters, sparse arrays) fail closed.
    const revokedPayload = makeRevokedProxy(
      payload as unknown as Record<string, unknown>
    ) as unknown as CrossPlatformDealRadarResponse;
    assert.deepEqual(
      selectMerchantDirectoryRadar(revokedPayload, {
        id: 'shopee:100',
        name: 'Alpha Store',
      }),
      {
        genuineDeals: [],
        fakeSaleTraps: [],
        genuineDealCount: 0,
        fakeTrapCount: 0,
        bestSavingsPct: 0,
      }
    );

    const sparseDeals = new Array<unknown>(50_000);
    sparseDeals[3] = makeRevokedProxy({ merchantId: 'shopee:100' });
    sparseDeals[4] = makeThrowingGetterObject(['merchantId', 'merchantName']);
    sparseDeals[5] = {
      productSlug: 'sparse-hit',
      merchantId: 'shopee:100',
      merchantName: 'Alpha Store',
      savingsVsMedianPct: 15,
    };
    const sparseRes = selectMerchantDirectoryRadar(
      {
        genuineDeals: sparseDeals,
        fakeSaleTraps: [],
      } as unknown as CrossPlatformDealRadarResponse,
      { id: 'shopee:100', name: 'Alpha Store' }
    );
    assert.equal(sparseRes.genuineDealCount, 1);
    assert.equal(sparseRes.bestSavingsPct, 15);
  });
});
