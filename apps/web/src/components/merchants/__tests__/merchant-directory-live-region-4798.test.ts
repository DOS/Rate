import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  pickClientMessages,
  pickClientMessagesDelta,
} from '@/lib/client-messages';
import ClientMessagesDeltaProvider from '@/components/providers/ClientMessagesDeltaProvider';
import MerchantDirectoryExplorer, {
  getMerchantDirectoryStatusCounts,
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

type Locale = keyof typeof RAW_MESSAGES;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-live-region-4798',
};

function makeMerchantItem(
  index: number,
  options: { safe?: boolean } = {}
): MerchantDirectoryExplorerItem {
  const safe = options.safe !== false;
  return {
    id: `merchant-4798-${index + 1}`,
    platform: 'shopee',
    platform_shop_id: `shop-4798-${index + 1}`,
    name: `Merchant Store ${index + 1}`,
    url: `https://shopee.vn/store-${index + 1}`,
    is_official: safe,
    rating_star: safe ? 4.9 : 3.2,
    follower_count: 10_000 + index,
    dosafe_risk_score: safe ? 5 : 65,
    review_risk_score: safe ? 6 : 62,
    risk_score: safe ? 6 : 65,
    trust_score: safe ? 95 : 35,
    product_count: 25,
    offerCount: 10,
    activeFakeDiscountCount: safe ? 0 : 3,
    review_risk_breakdown: {
      total_reviews: 40,
      authentic_count: safe ? 39 : 15,
      coin_spam_count: safe ? 1 : 10,
      seeding_fake_count: safe ? 0 : 15,
    },
  };
}

function extractStatusLiveRegionText(html: string): string {
  const match = html.match(
    /<span\b([^>]*role="status"[^>]*)>([\s\S]*?)<\/span>/
  );
  assert.ok(match, 'expected role="status" live region span');
  const attrs = match[1]!;
  assert.match(attrs, /\baria-live="polite"/);
  assert.match(attrs, /\baria-atomic="true"/);
  return match[2]!
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderExplorer(
  locale: Locale,
  props: React.ComponentProps<typeof MerchantDirectoryExplorer>
): string {
  const catalog = RAW_MESSAGES[locale];
  const shared = pickClientMessages(catalog, 'shared');
  const delta = pickClientMessagesDelta(catalog, 'merchants');
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: shared,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          ClientMessagesDeltaProvider,
          { messages: delta },
          React.createElement(MerchantDirectoryExplorer, props)
        )
      )
    )
  );
}

describe('MerchantDirectoryExplorer live-region count accuracy (DOS/Rate#4798)', () => {
  it('computes rendered vs total counts accurately across curated preview, browse-all, filtered, and edge states', () => {
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: true,
        renderedCount: 8,
        matchedCount: 120,
        directoryTotal: 120,
      }),
      { renderedCount: 8, totalCount: 120 }
    );

    // Outside curated preview: page 1 -> page 2 updates renderedCount while preserving matched total
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: false,
        renderedCount: 24,
        matchedCount: 45,
        directoryTotal: 120,
      }),
      { renderedCount: 24, totalCount: 45 }
    );
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: false,
        renderedCount: 45,
        matchedCount: 45,
        directoryTotal: 120,
      }),
      { renderedCount: 45, totalCount: 45 }
    );

    // Zero matches outside curated preview
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: false,
        renderedCount: 0,
        matchedCount: 0,
        directoryTotal: 120,
      }),
      { renderedCount: 0, totalCount: 0 }
    );

    // Defensive bounds: never report rendered > total or negative/NaN counts
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: false,
        renderedCount: 12,
        matchedCount: 5,
        directoryTotal: 120,
      }),
      { renderedCount: 12, totalCount: 12 }
    );
    assert.deepEqual(
      getMerchantDirectoryStatusCounts({
        isCuratedPreview: false,
        renderedCount: -3,
        matchedCount: Number.NaN,
        directoryTotal: -10,
      }),
      { renderedCount: 0, totalCount: 0 }
    );
  });

  it('updates live-region announcement from rendered cards when loading pages in browse-all and filtered modes while preserving SSR preview parity', () => {
    const page1Items = Array.from({ length: 12 }, (_, idx) =>
      makeMerchantItem(idx)
    );
    const page2Items = Array.from({ length: 24 }, (_, idx) =>
      makeMerchantItem(idx)
    );
    const summary = {
      total: 120,
      official: 50,
      safe: 80,
      avgTrust: 88,
      platformCounts: { shopee: 120 },
    };

    for (const locale of ['en', 'vi'] as const) {
      const mMsgs = RAW_MESSAGES[locale].merchants as Record<string, string>;
      const formatExpected = (shown: number, total: number) =>
        `${mMsgs.showingCount} ${shown} ${mMsgs.ofCount} ${total} ${mMsgs.merchantsUnit}`;

      // 1. Curated preview keeps exact SSR facade parity (8 curated highlights of 120 total)
      const curatedHtml = renderExplorer(locale, {
        initialPage: { items: page1Items, matched: 120, offset: 0 },
        summary,
      });
      assert.equal(
        extractStatusLiveRegionText(curatedHtml),
        formatExpected(8, 120)
      );

      // 2. Browse-all page 1 vs page 2 updates live-region text from 12 -> 24 of 120
      const browsePage1Html = renderExplorer(locale, {
        initialPage: { items: page1Items, matched: 120, offset: 0 },
        summary,
        initialBrowseAll: true,
      });
      const browsePage2Html = renderExplorer(locale, {
        initialPage: { items: page2Items, matched: 120, offset: 0 },
        summary,
        initialBrowseAll: true,
      });
      const browseText1 = extractStatusLiveRegionText(browsePage1Html);
      const browseText2 = extractStatusLiveRegionText(browsePage2Html);
      assert.equal(browseText1, formatExpected(12, 120));
      assert.equal(browseText2, formatExpected(24, 120));
      assert.notEqual(
        browseText1,
        browseText2,
        `${locale}: loading another page must update the polite live-region summary`
      );

      // 3. Filtered search distinguishes rendered cards (12 -> 24) vs total matching count (30), not directory total (120)
      const filteredPage1Html = renderExplorer(locale, {
        initialPage: { items: page1Items, matched: 30, offset: 0 },
        summary,
        initialQuery: 'Merchant',
      });
      const filteredPage2Html = renderExplorer(locale, {
        initialPage: { items: page2Items, matched: 30, offset: 0 },
        summary,
        initialQuery: 'Merchant',
      });
      const filteredText1 = extractStatusLiveRegionText(filteredPage1Html);
      const filteredText2 = extractStatusLiveRegionText(filteredPage2Html);
      assert.equal(filteredText1, formatExpected(12, 30));
      assert.equal(filteredText2, formatExpected(24, 30));
      assert.notEqual(filteredText1, filteredText2);

      // 4. Filtered empty results announce 0 of 0
      const emptyHtml = renderExplorer(locale, {
        initialPage: { items: [], matched: 0, offset: 0 },
        summary,
        initialQuery: 'no-such-merchant',
      });
      assert.equal(
        extractStatusLiveRegionText(emptyHtml),
        formatExpected(0, 0)
      );

      // 5. Verified-safe filter reports actually rendered safe cards vs total matching pool
      const mixedPage1 = [
        makeMerchantItem(0, { safe: true }),
        makeMerchantItem(1, { safe: false }),
        makeMerchantItem(2, { safe: true }),
        makeMerchantItem(3, { safe: false }),
      ];
      const mixedPage2 = [
        ...mixedPage1,
        makeMerchantItem(4, { safe: true }),
        makeMerchantItem(5, { safe: false }),
      ];
      const safePage1Html = renderExplorer(locale, {
        initialPage: { items: mixedPage1, matched: 30, offset: 0 },
        summary,
        initialVerifiedSafeOnly: true,
      });
      const safePage2Html = renderExplorer(locale, {
        initialPage: { items: mixedPage2, matched: 30, offset: 0 },
        summary,
        initialVerifiedSafeOnly: true,
      });
      assert.equal(
        extractStatusLiveRegionText(safePage1Html),
        formatExpected(2, 30)
      );
      assert.equal(
        extractStatusLiveRegionText(safePage2Html),
        formatExpected(3, 30)
      );
    }
  });

  it('keeps strict ASCII hyphens in MerchantDirectoryExplorer and this test file', () => {
    const files = [
      join(webSrcDir, 'components/merchants/MerchantDirectoryExplorer.tsx'),
      fileURLToPath(import.meta.url),
    ];
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${filePath} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
