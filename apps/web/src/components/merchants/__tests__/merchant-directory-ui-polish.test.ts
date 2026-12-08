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

function renderExplorer(locale: 'vi' | 'en' | 'cs' = 'vi'): string {
  const platformCounts: Record<string, number> = {
    shopee: 45,
    lazada: 25,
    tiki: 18,
    cellphones: 12,
    fptshop: 10,
  };
  const items = [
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
          initialPage: { items, matched: items.length, offset: 0 },
          summary: {
            total: 110,
            official: 40,
            safe: 75,
            avgTrust: 82,
            platformCounts,
          },
        })
      )
    )
  );
}

describe('MerchantDirectoryExplorer UI polish (#3409)', () => {
  test('renders platform filter as a single-row scrollable rail with brand-primary active All Platforms pill', () => {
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
    assert.ok(buttons.length >= 6, 'expected All + platform buttons in rail');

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

  test('renders symmetric dual risk panels, mt-auto aligned lower stacks, and preserves testids', () => {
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
      'copy-merchants-md-btn',
      'download-merchants-csv-btn',
      'download-merchants-json-btn',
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
  });
});
