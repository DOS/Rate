import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import viMessages from '../../../../locales/vi.json';
import LeaderboardExplorer, {
  buildLeaderboardAssistantPrompt,
  buildLeaderboardDealHuntQuery,
  getLeaderboardAssistantCopy,
  resolveLeaderboardAiDealHuntState,
} from '../LeaderboardExplorer';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import type { ItemCatalogRow } from '@/lib/item-directory';

const here = dirname(fileURLToPath(import.meta.url));
const explorerPath = join(here, '..', 'LeaderboardExplorer.tsx');

function withAssistantFlag<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  if (value === undefined) {
    delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  } else {
    process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = value;
  }
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prev;
    }
  }
}

function makeProduct(overrides: Partial<ItemCatalogRow>): ItemCatalogRow {
  return {
    id: 'prod-1',
    slug: 'iphone-16-pro',
    name: 'iPhone 16 Pro',
    brand: 'Apple',
    category_slug: 'smartphones',
    min_price: 28_990_000,
    max_price: 30_990_000,
    merchant_count: 4,
    review_count: 20,
    rating: 4.7,
    expert_rating: 8.8,
    metadata: {},
    ...overrides,
  } as ItemCatalogRow;
}

describe('LeaderboardExplorer Wave 194 AI entry points (DOS/Rate#6022)', () => {
  it('imports only lightweight LazyAssistantHost helpers (never AssistantSidebar) and preserves source hygiene', () => {
    const src = readFileSync(explorerPath, 'utf8');
    assert.match(
      src,
      /import\s*\{[\s\S]*isRateAssistantEnabled[\s\S]*openAssistantWithPrompt[\s\S]*\}\s*from\s*['"]@\/components\/assistant\/LazyAssistantHost['"]/
    );
    assert.doesNotMatch(src, /AssistantSidebar/);
    assert.doesNotMatch(src, /handleCopyLeaderboardMarkdown/);
    assert.doesNotMatch(src, /handleDownloadLeaderboardCsv/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'LeaderboardExplorer.tsx must not contain Unicode em/en-dashes or dash entities'
    );
    assert.equal(
      src.includes('data-testid="leaderboard-hub-ask-assistant-btn"'),
      true
    );
    assert.equal(
      src.includes('data-testid="leaderboard-ask-assistant-btn"'),
      true
    );
    assert.equal(src.includes('testId="leaderboard-ai-deal-hunt-btn"'), true);
    assert.match(
      src,
      /data-testid="leaderboard-ask-assistant-btn"[\s\S]{0,400}min-h-\[44px\]/
    );
    assert.match(
      src,
      /data-testid="leaderboard-hub-ask-assistant-btn"[\s\S]{0,400}min-h-\[44px\]/
    );
  });

  it('keeps bilingual copy on the 5-star scale with full Vietnamese diacritics and Brand = Rate', () => {
    const vi = getLeaderboardAssistantCopy('vi');
    const en = getLeaderboardAssistantCopy('en');
    assert.equal(vi.detailLabel, 'Hỏi DOS Claw');
    assert.equal(en.detailLabel, 'Ask DOS Claw');
    assert.ok(vi.hubAriaLabel.includes('bảng xếp hạng'));
    assert.ok(vi.hubAriaLabel.includes('Rate'));
    assert.ok(en.hubAriaLabel.includes('Rate'));
    assert.doesNotMatch(JSON.stringify({ vi, en }), /\/\s*10|thang\s*10/i);
    assert.doesNotMatch(JSON.stringify({ vi, en }), /[\u2013\u2014]/);
  });

  it('scopes DOS Claw prompts to hub search or active category/sort/brand/segment/leaders and sanitizes hostile fragments', () => {
    const hubVi = buildLeaderboardAssistantPrompt({
      locale: 'vi',
      viewMode: 'hub',
      hubQuery: 'tai nghe\u2014chống ồn 9/10',
    });
    assert.ok(hubVi.includes('Rate'));
    assert.ok(hubVi.includes('thang 5 sao'));
    assert.doesNotMatch(hubVi, /[\u2013\u2014]|\/\s*10|thang\s*10/i);

    const detailEn = buildLeaderboardAssistantPrompt({
      locale: 'en',
      viewMode: 'category',
      categoryLabel: 'Smartphones',
      activeScoreLabel: 'Camera',
      selectedBrand: 'Apple',
      priceSegmentLabel: 'Over 25M',
      topProductNames: ['iPhone 16 Pro', 'Galaxy S25 Ultra'],
    });
    assert.ok(detailEn.includes('Smartphones'));
    assert.ok(detailEn.includes('sorted by Camera'));
    assert.ok(detailEn.includes('brand Apple'));
    assert.ok(detailEn.includes('price Over 25M'));
    assert.ok(detailEn.includes('iPhone 16 Pro, Galaxy S25 Ultra'));
    assert.ok(detailEn.includes('5-star'));
    assert.doesNotMatch(detailEn, /\/\s*10|[\u2013\u2014]/i);

    const dealQueryVi = buildLeaderboardDealHuntQuery({
      locale: 'vi',
      categoryLabel: 'Điện thoại',
      selectedBrand: 'Apple',
    });
    assert.ok(dealQueryVi.includes('Điện thoại Apple'));
    assert.ok(dealQueryVi.includes('gian hàng uy tín'));
  });

  it('enables AiDealHuntButton only for supported VND retail categories and blocks PCT banking, places, and organizations', () => {
    const retailState = resolveLeaderboardAiDealHuntState({
      categorySlug: 'smartphones',
      entries: [
        {
          product: makeProduct({ min_price: 25_000_000 }),
          categorySlug: 'smartphones',
        },
        {
          product: makeProduct({ id: 'prod-2', min_price: 19_500_000 }),
          categorySlug: 'smartphones',
        },
      ],
    });
    assert.deepEqual(retailState, {
      supported: true,
      currency: 'VND',
      lowestVerifiedPrice: 19_500_000,
    });

    const bankSavings = resolveLeaderboardAiDealHuntState({
      categorySlug: 'bank-savings',
      entries: [],
    });
    assert.equal(bankSavings.supported, false);
    assert.equal(bankSavings.currency, 'PCT');

    const pctMetadata = resolveLeaderboardAiDealHuntState({
      categorySlug: 'smartphones',
      entries: [
        {
          product: makeProduct({
            metadata: { currency: 'PCT' },
            min_price: 6.5,
          }),
          categorySlug: 'smartphones',
        },
      ],
    });
    assert.equal(pctMetadata.supported, false);
    assert.equal(pctMetadata.currency, 'PCT');

    for (const nonRetailSlug of [
      'restaurants',
      'hotels',
      'banks',
      'real-estate-developers',
    ] as const satisfies readonly CanonicalCategorySlug[]) {
      const state = resolveLeaderboardAiDealHuntState({
        categorySlug: nonRetailSlug,
        entries: [
          {
            product: makeProduct({
              min_price: 100_000,
            }),
            categorySlug: nonRetailSlug,
          },
        ],
      });
      assert.equal(
        state.supported,
        false,
        `${nonRetailSlug} must not render AiDealHuntButton`
      );
    }
  });

  it('renders DOS Claw button conditionally via NEXT_PUBLIC_RATE_ASSISTANT_ENABLED', () => {
    const Provider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      timeZone?: string;
      messages: Record<string, unknown>;
      children?: React.ReactNode;
    }>;
    const renderLeaderboard = (element: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          Provider,
          {
            locale: 'vi',
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: viMessages as unknown as Record<string, unknown>,
          },
          element
        )
      );

    const retailProducts = [
      makeProduct({ slug: 'iphone-16-pro', name: 'iPhone 16 Pro' }),
      makeProduct({
        id: 'prod-2',
        slug: 'galaxy-s25',
        name: 'Galaxy S25',
        brand: 'Samsung',
      }),
    ];
    const disabledHtml = withAssistantFlag(undefined, () =>
      renderLeaderboard(
        React.createElement(LeaderboardExplorer, {
          initialCategory: 'smartphones',
          products: retailProducts,
          locale: 'vi',
        })
      )
    );
    assert.equal(
      disabledHtml.includes('data-testid="leaderboard-ask-assistant-btn"'),
      false
    );
    assert.equal(
      disabledHtml.includes('data-testid="leaderboard-ai-deal-hunt-btn"'),
      true
    );

    const enabledHtml = withAssistantFlag('true', () =>
      renderLeaderboard(
        React.createElement(LeaderboardExplorer, {
          initialCategory: 'smartphones',
          products: retailProducts,
          locale: 'vi',
        })
      )
    );
    assert.equal(
      enabledHtml.includes('data-testid="leaderboard-ask-assistant-btn"'),
      true
    );
    assert.equal(
      enabledHtml.includes('data-testid="leaderboard-ai-deal-hunt-btn"'),
      true
    );
    assert.ok(enabledHtml.includes('Hỏi DOS Claw'));

    const bankHtml = withAssistantFlag('true', () =>
      renderLeaderboard(
        React.createElement(LeaderboardExplorer, {
          initialCategory: 'bank-savings',
          products: [],
          locale: 'vi',
        })
      )
    );
    assert.equal(
      bankHtml.includes('data-testid="leaderboard-ask-assistant-btn"'),
      true
    );
    assert.equal(
      bankHtml.includes('data-testid="leaderboard-ai-deal-hunt-btn"'),
      false,
      'bank-savings PCT category must never render AiDealHuntButton'
    );
  });
});
