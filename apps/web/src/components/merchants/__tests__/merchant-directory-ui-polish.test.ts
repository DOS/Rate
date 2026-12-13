import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';

import { pickClientMessages } from '@/lib/client-messages';
import MerchantDirectoryExplorer, {
  CURATED_HIGHLIGHTS_LIMIT,
  extractInspectableShopUrl,
  selectCuratedMerchantHighlights,
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';

const testDir = dirname(fileURLToPath(import.meta.url));
const localesDir = join(testDir, '../../../../locales');

function readLocaleMessages(locale: 'vi' | 'en' | 'cs') {
  const raw = JSON.parse(
    readFileSync(join(localesDir, `${locale}.json`), 'utf8')
  ) as Record<string, unknown>;
  return pickClientMessages(raw, 'merchants');
}

function classTokens(attrs: string): Set<string> {
  const match = attrs.match(/\bclass="([^"]*)"/);
  assert.ok(match, `expected class attribute in: ${attrs}`);
  return new Set(match[1]!.split(/\s+/).filter(Boolean));
}

const mockRouter = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function makeMerchant(
  id: string,
  name: string,
  platform = 'shopee'
): MerchantDirectoryExplorerItem {
  return {
    id,
    platform,
    platform_shop_id: `shop-${id}`,
    name,
    slug: `slug-${id}`,
    url: `https://shopee.vn/${id}`,
    is_official: true,
    rating_star: 4.9,
    follower_count: 5000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 12,
    dosafe_risk_known: true,
    review_risk_score: 14,
    risk_score: 14,
    trust_score: 88,
    product_count: 25,
    min_price: 250_000,
    max_price: 1_500_000,
    review_risk_breakdown: {
      total_reviews: 40,
      authentic_count: 38,
      coin_spam_count: 1,
      seeding_fake_count: 1,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-10-01T00:00:00Z',
    activeFakeDiscountCount: 0,
  };
}

function renderExplorer(
  locale: 'vi' | 'en' | 'cs' = 'vi',
  options: {
    items?: MerchantDirectoryExplorerItem[];
    matched?: number;
    platformCounts?: Record<string, number>;
    initialQuery?: string;
    initialBrowseAll?: boolean;
  } = {}
): string {
  const platformCounts: Record<string, number> = options.platformCounts ?? {
    shopee: 45,
    lazada: 25,
    tiki: 18,
    tiktok: 0,
    tgdd: 1,
    cellphones: 12,
    fptshop: 10,
    hoangha: 1,
  };
  const items = options.items ?? [
    makeMerchant('m-short', 'Shop Alpha', 'shopee'),
    makeMerchant(
      'm-long',
      'Official Flagship Electronics Store With A Very Long Multi-Line Name',
      'lazada'
    ),
  ];

  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter as never },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: readLocaleMessages(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(MerchantDirectoryExplorer, {
          initialPage: {
            items,
            matched: options.matched ?? items.length,
            offset: 0,
          },
          summary: {
            total: 110,
            official: 40,
            safe: 75,
            avgTrust: 82,
            platformCounts,
          },
          initialQuery: options.initialQuery,
          initialBrowseAll: options.initialBrowseAll,
        })
      )
    )
  );
}

describe('MerchantDirectoryExplorer UI polish (#3409, #3783)', () => {
  test('renders platform filter rail with ONLY populated real marketplaces and brand-primary active All pill', () => {
    const html = renderExplorer('vi');

    const groupMatch = html.match(
      /<div\b([^>]*\brole="group"[^>]*aria-label="Lọc theo sàn"[^>]*)>([\s\S]*?)<\/div>/
    );
    assert.ok(groupMatch, 'expected platform filter group in rendered HTML');
    const [, groupAttrs, groupInner] = groupMatch;
    const groupClasses = classTokens(groupAttrs!);

    assert.equal(groupClasses.has('w-full'), true);
    assert.equal(groupClasses.has('flex-nowrap'), true);
    assert.equal(groupClasses.has('overflow-x-auto'), true);
    assert.equal(groupClasses.has('[scrollbar-width:thin]'), true);
    assert.equal(groupClasses.has('flex-wrap'), false);

    const buttons = Array.from(
      groupInner!.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)
    );
    // All + Shopee + Lazada + Tiki = 4 pills. Zero-count TikTok and 1P chains
    // (tgdd, cellphones, fptshop, hoangha) must be excluded.
    assert.equal(buttons.length, 4);

    const railText = groupInner!.toLowerCase();
    assert.ok(railText.includes('shopee (45)'));
    assert.ok(railText.includes('lazada (25)'));
    assert.ok(railText.includes('tiki (18)'));
    assert.equal(railText.includes('tiktok'), false);
    assert.equal(railText.includes('tgdd'), false);
    assert.equal(railText.includes('cellphones'), false);
    assert.equal(railText.includes('fptshop'), false);
    assert.equal(railText.includes('hoangha'), false);

    // Active "All platforms" pill must use primary brand styling, not white secondary styling.
    const allPillAttrs = buttons[0]![1]!;
    const allPillClasses = classTokens(allPillAttrs);
    assert.match(allPillAttrs, /\baria-pressed="true"/);
    assert.equal(allPillClasses.has('bg-brand'), true);
    assert.equal(allPillClasses.has('bg-fg-primary'), false);

    for (const [, attrs] of buttons) {
      const classes = classTokens(attrs!);
      assert.equal(classes.has('shrink-0'), true);
      assert.equal(classes.has('whitespace-nowrap'), true);
      assert.equal(classes.has('min-h-[44px]'), true);
      assert.equal(classes.has('sm:min-h-9'), true);
      assert.equal(classes.has('whitespace-normal'), false);
    }
  });

  test('renders TikTok pill only when tiktok count > 0', () => {
    const html = renderExplorer('en', {
      platformCounts: {
        shopee: 10,
        tiktok: 4,
        tgdd: 1,
      },
    });
    const groupMatch = html.match(
      /<div\b([^>]*\brole="group"[^>]*aria-label="Filter by marketplace"[^>]*)>([\s\S]*?)<\/div>/
    );
    assert.ok(groupMatch, 'expected English platform filter group');
    const railText = groupMatch[2]!.toLowerCase();
    assert.ok(railText.includes('shopee (10)'));
    assert.ok(railText.includes('tiktok (4)'));
    assert.equal(railText.includes('lazada'), false);
    assert.equal(railText.includes('tiki'), false);
    assert.equal(railText.includes('tgdd'), false);
  });

  test('renders balanced 6/3/3 desktop toolbar columns and borderless seamless selects', () => {
    const html = renderExplorer('en');

    assert.match(html, /class="[^"]*\bmd:col-span-2\b[^"]*\blg:col-span-6\b/);
    const colSpan3Matches = html.match(/\blg:col-span-3\b/g) ?? [];
    assert.equal(colSpan3Matches.length, 2);
    assert.doesNotMatch(html, /\blg:col-span-5\b/);
    assert.doesNotMatch(html, /\blg:col-span-4\b/);

    const selects = Array.from(html.matchAll(/<select\b([^>]*)>/g));
    assert.equal(selects.length, 2);
    for (const [, attrs] of selects) {
      const classes = classTokens(attrs!);
      assert.equal(classes.has('border-0'), true);
      assert.equal(classes.has('min-h-[44px]'), true);
      assert.equal(classes.has('sm:min-h-9'), true);
    }
  });

  test('renders symmetric dual risk panels, mt-auto aligned lower stacks, and omits export buttons', () => {
    const html = renderExplorer('vi');

    assert.match(
      html,
      /class="[^"]*\bgrid\b[^"]*\bgrid-cols-1\b[^"]*\bdivide-y\b[^"]*\bdivide-border-subtle\b[^"]*\bsm:grid-cols-2\b[^"]*\bsm:divide-x\b[^"]*\bsm:divide-y-0\b/
    );
    assert.doesNotMatch(html, /sm:border-r-\[1px\]/);

    const riskCellMatches = Array.from(
      html.matchAll(/<div\b([^>]*\bpy-\[8px\][^>]*)>/g)
    );
    assert.equal(riskCellMatches.length, 4);
    for (const [, attrs] of riskCellMatches) {
      const classes = classTokens(attrs!);
      assert.equal(classes.has('py-[8px]'), true);
      assert.equal(classes.has('first:pt-0'), true);
      assert.equal(classes.has('last:pb-0'), true);
      assert.equal(classes.has('sm:px-[12px]'), true);
      assert.equal(classes.has('sm:py-0'), true);
      assert.equal(classes.has('first:sm:pl-0'), true);
      assert.equal(classes.has('last:sm:pr-0'), true);
    }

    // Lower stack aligns evenly across sibling cards inside flex h-full flex-col cards.
    assert.match(
      html,
      /class="[^"]*\brate-card\b[^"]*\bflex\b[^"]*\bh-full\b[^"]*\bflex-col\b/
    );
    assert.match(html, /class="mt-auto flex flex-col"/);

    const requiredTestIds = [
      'merchant-verified-safe-filter',
      'merchant-directory-trust-badge',
      'merchant-directory-scam-badge',
      'merchant-directory-review-badge',
    ];
    for (const testId of requiredTestIds) {
      assert.ok(
        html.includes(`data-testid="${testId}"`),
        `expected data-testid="${testId}" in rendered HTML`
      );
    }

    // Noisy export toolbar buttons must not be rendered in the Shop Lookup UI (#3783).
    const removedTestIds = [
      'copy-merchants-md-btn',
      'download-merchants-csv-btn',
      'download-merchants-json-btn',
    ];
    for (const testId of removedTestIds) {
      assert.equal(
        html.includes(`data-testid="${testId}"`),
        false,
        `expected removed export button data-testid="${testId}" to be absent`
      );
    }
  });

  test('renders curated highlights preview by default and full results when browsing all or searching', () => {
    const manyItems = Array.from({ length: 12 }, (_, idx) =>
      makeMerchant(`m-${idx + 1}`, `Shop Highlight ${idx + 1}`, 'shopee')
    );

    const previewHtml = renderExplorer('vi', {
      items: manyItems,
      matched: 143,
    });
    const previewCardCount = (
      previewHtml.match(/data-testid="merchant-directory-trust-badge"/g) ?? []
    ).length;
    assert.equal(previewCardCount, CURATED_HIGHLIGHTS_LIMIT);
    assert.ok(previewHtml.includes('data-testid="merchant-browse-all-btn"'));
    assert.ok(
      previewHtml.includes('data-testid="merchant-risk-watchlist-btn"')
    );
    assert.ok(previewHtml.includes('<h2 '));

    const browseAllHtml = renderExplorer('vi', {
      items: manyItems,
      matched: 143,
      initialBrowseAll: true,
    });
    const browseAllCardCount = (
      browseAllHtml.match(/data-testid="merchant-directory-trust-badge"/g) ?? []
    ).length;
    assert.equal(browseAllCardCount, 12);
    assert.equal(
      browseAllHtml.includes('data-testid="merchant-browse-all-btn"'),
      false
    );

    const searchHtml = renderExplorer('en', {
      items: manyItems,
      matched: 12,
      initialQuery: 'Shop Highlight',
    });
    const searchCardCount = (
      searchHtml.match(/data-testid="merchant-directory-trust-badge"/g) ?? []
    ).length;
    assert.equal(searchCardCount, 12);
    assert.equal(
      searchHtml.includes('data-testid="merchant-browse-all-btn"'),
      false
    );
  });

  test('surfaces inline /inspect CTA only for valid http(s) URLs pasted in lookup input', () => {
    assert.equal(
      extractInspectableShopUrl('https://shopee.vn/official-shop'),
      'https://shopee.vn/official-shop'
    );
    assert.equal(extractInspectableShopUrl('javascript:alert(1)'), null);
    assert.equal(extractInspectableShopUrl('Anker Official'), null);

    const urlHtml = renderExplorer('en', {
      initialQuery: 'https://shopee.vn/shop/123',
    });
    assert.ok(urlHtml.includes('data-testid="merchant-lookup-url-banner"'));
    assert.ok(
      urlHtml.includes(
        'href="/inspect?url=https%3A%2F%2Fshopee.vn%2Fshop%2F123"'
      )
    );

    // Long real-world Vietnamese Shopee URLs (>200 chars) must NOT be truncated.
    const longShopeeUrl = `https://shopee.vn/Dien-thoai-thong-minh-chinh-hang-ban-quoc-te-${'a'.repeat(180)}-i.123456.789012345?sp_atk=abcdef123456`;
    assert.ok(longShopeeUrl.length > 240);
    const longUrlHtml = renderExplorer('vi', {
      initialQuery: longShopeeUrl,
    });
    assert.ok(longUrlHtml.includes('data-testid="merchant-lookup-url-banner"'));
    assert.ok(
      longUrlHtml.includes(
        `href="/inspect?url=${encodeURIComponent(longShopeeUrl)}"`
      )
    );

    const unsafeHtml = renderExplorer('en', {
      initialQuery: 'javascript:alert(1)',
    });
    assert.equal(
      unsafeHtml.includes('data-testid="merchant-lookup-url-banner"'),
      false
    );
  });

  test('selectCuratedMerchantHighlights caps items cleanly, skips invalid slots, and guards fractional maxItems', () => {
    const items = Array.from({ length: 12 }, (_, idx) =>
      makeMerchant(`h-${idx}`, `Shop ${idx}`, 'tiki')
    );
    const selected = selectCuratedMerchantHighlights(items, 8);
    assert.equal(selected.length, 8);
    assert.equal(selected[0]!.id, 'h-0');
    assert.equal(selected[7]!.id, 'h-7');
    assert.deepEqual(selectCuratedMerchantHighlights([], 8), []);

    // Fractional maxItems in (0, 1) falls back to CURATED_HIGHLIGHTS_LIMIT instead of returning [].
    assert.equal(
      selectCuratedMerchantHighlights(items, 0.5).length,
      CURATED_HIGHLIGHTS_LIMIT
    );

    // Leading non-record entries must not starve valid highlights.
    const leadingInvalid = [
      ...Array.from({ length: 10 }, () => null),
      makeMerchant('valid-after-nulls', 'Valid Shop', 'shopee'),
    ] as unknown as MerchantDirectoryExplorerItem[];
    assert.deepEqual(
      selectCuratedMerchantHighlights(leadingInvalid, 8).map((m) => m.id),
      ['valid-after-nulls']
    );
  });

  test('risk watchlist button stays mounted with aria-pressed across preview and browse-all states', () => {
    const htmlPreview = renderExplorer('vi');
    assert.match(
      htmlPreview,
      /aria-pressed="false"[^>]*data-testid="merchant-risk-watchlist-btn"|data-testid="merchant-risk-watchlist-btn"[^>]*aria-pressed="false"/
    );
    const htmlBrowseAll = renderExplorer('vi', { initialBrowseAll: true });
    assert.ok(
      htmlBrowseAll.includes('data-testid="merchant-risk-watchlist-btn"')
    );
  });

  test('new Shop Lookup locale keys have full vi/en/cs parity with no em-dashes or /10 ratings', () => {
    const newKeys = [
      'dirHeroTitle',
      'dirHeroSubtitle',
      'searchPlaceholder',
      'lookupOfficialStatLabel',
      'lookupSafeStatLabel',
      'lookupHighlightsTitle',
      'lookupHighlightsSubtitle',
      'lookupResultsTitle',
      'lookupRiskWatchlistBtn',
      'lookupBrowseAllBtn',
      'lookupCollapsePreviewBtn',
      'lookupUrlDetectedHint',
      'lookupInspectPastedUrlCta',
    ] as const;

    const locales = (['vi', 'en', 'cs'] as const).map((locale) => {
      const raw = JSON.parse(
        readFileSync(join(localesDir, `${locale}.json`), 'utf8')
      ) as { merchants: Record<string, string> };
      return { locale, merchants: raw.merchants };
    });

    for (const key of newKeys) {
      for (const { locale, merchants } of locales) {
        const val = merchants[key];
        assert.equal(
          typeof val,
          'string',
          `expected string for ${locale}.merchants.${key}`
        );
        const text = val ?? '';
        assert.ok(
          text.trim().length > 0,
          `expected non-empty string for ${locale}.merchants.${key}`
        );
        assert.equal(
          /[\u2013\u2014]/.test(text),
          false,
          `no en/em-dash allowed in ${locale}.merchants.${key}: ${text}`
        );
        assert.equal(
          /\/10\b|thang 10/i.test(text),
          false,
          `no /10 rating copy allowed in ${locale}.merchants.${key}: ${text}`
        );
      }
      // Verify cs never leaks identical English text.
      const enVal = locales[1]!.merchants[key];
      const csVal = locales[2]!.merchants[key];
      assert.notEqual(
        csVal,
        enVal,
        `expected Czech translation to differ from English for merchants.${key}`
      );
    }
  });
});
