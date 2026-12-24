import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { LeaderboardHubCategoryPreview } from '../../../lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '../../../lib/rate-domain-shell';
import CategoryPickerPopover, {
  type CategoryPickerOption,
  type CategoryPickerPopoverCopy,
} from '../CategoryPickerPopover';
import LeaderboardHubSsrFacade from '../LeaderboardHubSsrFacade';
import LeaderboardHubShell from '../LeaderboardHubShell';

const here = dirname(fileURLToPath(import.meta.url));
const leaderboardDir = join(here, '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS = {
  en: enMessages as unknown as Record<string, unknown>,
  vi: viMessages as unknown as Record<string, unknown>,
} as const;

const SAMPLE_HUB_PREVIEWS: readonly LeaderboardHubCategoryPreview[] = [
  {
    slug: 'smartphones' as CanonicalCategorySlug,
    totalCount: 12,
    viewCount: 1800,
    activityScore: 100,
    items: [
      {
        id: 'p1',
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        thumbnail: '',
        userScore5: 4.8,
        authenticCount: 32,
        expertScore10: 9.2,
        priceText: '29.990.000 ₫',
      },
      {
        id: 'p2',
        slug: 'galaxy-s25-ultra-256gb',
        name: 'Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        productHref: '/smartphones/galaxy-s25-ultra-256gb',
        thumbnail: '',
        userScore5: 4.7,
        authenticCount: 24,
        expertScore10: 9.0,
        priceText: '28.990.000 ₫',
      },
    ],
  },
];

function normalizePopoverIds(html: string): string {
  return html
    .replace(/\s+data-leaderboard-hub-facade="true"/g, '')
    .replace(/\baria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
    .replace(
      /\bid="[^"]*"(?=[^>]*data-testid="category-picker-popover")/g,
      'id="POPOVER_ID"'
    );
}

describe('/leaderboard WCAG 2.5.8 44px mobile touch targets (DOS/Rate#4765)', () => {
  it('enforces min-h-[44px] sm:min-h-9 on hub-open-* buttons with 100% SSR/client parity', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = pickClientMessages(CATALOGS[locale], 'leaderboard');
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubSsrFacade, {
            categoryCounts: { smartphones: 12 },
            hubPreviews: SAMPLE_HUB_PREVIEWS,
            locale,
          })
        )
      );
      const shellHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubShell, {
            categoryCounts: { smartphones: 12 },
            hubPreviews: SAMPLE_HUB_PREVIEWS,
            locale,
          })
        )
      );

      assert.equal(
        normalizePopoverIds(facadeHtml),
        normalizePopoverIds(shellHtml),
        `${locale}: LeaderboardHubSsrFacade must preserve 100% DOM parity with LeaderboardHubShell`
      );

      const hubOpenBtnMatch = facadeHtml.match(
        /<button[^>]*data-testid="hub-open-smartphones"[^>]*>/
      );
      assert.ok(
        hubOpenBtnMatch,
        `${locale}: hub-open-smartphones button must render`
      );
      assert.match(
        hubOpenBtnMatch[0],
        /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
        `${locale}: hub-open-* button must enforce min-h-[44px] sm:min-h-9`
      );
    }
  });

  it('enforces min-h-[44px] sm:min-h-9 on CategoryPickerPopover search input and hub button', () => {
    const options: readonly CategoryPickerOption[] = [
      {
        slug: 'smartphones',
        iconName: 'phone',
        label: 'Smartphones',
        count: 12,
        viewCount: 1800,
      },
      {
        slug: 'laptops',
        iconName: 'laptop',
        label: 'Laptops',
        count: 9,
        viewCount: 900,
      },
    ];
    const copy: CategoryPickerPopoverCopy = {
      ariaLabel: 'Categories',
      popoverRegionAria: 'Category picker',
      triggerLabel: 'More categories',
      allHubLabel: 'All leaderboards',
      categoriesCountLabel: '2 categories',
      searchPlaceholder: 'Search category',
      closeAria: 'Close picker',
      mostViewedTitle: 'Most viewed',
      allHubBtn: 'View all leaderboards',
      emptySearch: 'No match',
      rankHint: 'Ranked by views',
      formatViewsShort: (v) => `${v} views`,
      groupLabels: {
        tech: 'Tech',
        appliances: 'Appliances',
        foodStays: 'Food & Stays',
        financeTelecom: 'Finance & Telecom',
        healthEducation: 'Health & Education',
        realEstateLifestyle: 'Real Estate',
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(CategoryPickerPopover, {
        options,
        hotCategories: options,
        activeCategory: null,
        showHubToggle: true,
        locale: 'en',
        copy,
        onSelectCategory: () => {},
        onSelectHub: () => {},
        defaultOpen: true,
      })
    );

    const searchMatch = html.match(
      /<input[^>]*data-testid="category-picker-search"[^>]*>/
    );
    assert.ok(
      searchMatch,
      'category-picker-search input must render when open'
    );
    assert.match(
      searchMatch[0],
      /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
      'category-picker-search must enforce min-h-[44px] sm:min-h-9'
    );

    const hubBtnMatch = html.match(
      /<button[^>]*data-testid="category-picker-hub-btn"[^>]*>/
    );
    assert.ok(hubBtnMatch, 'category-picker-hub-btn must render when open');
    assert.match(
      hubBtnMatch[0],
      /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
      'category-picker-hub-btn must enforce min-h-[44px] sm:min-h-9'
    );
  });

  it('enforces min-h-[44px] sm:min-h-9 across LeaderboardExplorer hub-open, podium, showdowns header, 1v1 card, and ranked row CTAs', () => {
    const explorerSrc = readFileSync(
      join(leaderboardDir, 'LeaderboardExplorer.tsx'),
      'utf8'
    );

    const buttonBlocks =
      explorerSrc.match(/<Button\b[\s\S]*?<\/Button>/g) ?? [];

    const findButtonBlock = (marker: string, description: string): string => {
      const match = buttonBlocks.find((block) => block.includes(marker));
      assert.ok(match, `LeaderboardExplorer must contain ${description}`);
      return match;
    };

    const hubOpenBlock = findButtonBlock(
      'data-testid={`hub-open-${preview.slug}`}',
      'hub-open-* CTA'
    );
    assert.match(
      hubOpenBlock,
      /className="min-h-\[44px\] sm:min-h-9"/,
      'LeaderboardExplorer hub-open-* CTA must enforce min-h-[44px] sm:min-h-9'
    );

    const auditDetailBlocks = buttonBlocks.filter((block) =>
      block.includes('copy.viewAuditDetailBtn')
    );
    assert.equal(
      auditDetailBlocks.length,
      2,
      'LeaderboardExplorer must render Podium and ranked row viewAuditDetailBtn CTAs'
    );
    const podiumBlock = auditDetailBlocks.find((b) =>
      b.includes('variant="warning"')
    );
    const rankedRowBlock = auditDetailBlocks.find((b) =>
      b.includes('variant="primary"')
    );
    assert.ok(podiumBlock, 'LeaderboardExplorer Podium CTA must exist');
    assert.match(
      podiumBlock,
      /className="min-h-\[44px\] sm:min-h-9"/,
      'LeaderboardExplorer Podium CTA must enforce min-h-[44px] sm:min-h-9'
    );
    assert.ok(rankedRowBlock, 'LeaderboardExplorer ranked row CTA must exist');
    assert.match(
      rankedRowBlock,
      /className="min-h-\[44px\] sm:min-h-9"/,
      'LeaderboardExplorer ranked row CTA must enforce min-h-[44px] sm:min-h-9'
    );

    const showdownsHeaderBlock = findButtonBlock(
      "t('openCompareMatrixBtn')",
      'Showdowns header CTA'
    );
    assert.match(
      showdownsHeaderBlock,
      /className="min-h-\[44px\] sm:min-h-9"/,
      'LeaderboardExplorer Showdowns header CTA must enforce min-h-[44px] sm:min-h-9'
    );

    const showdownCardBlock = findButtonBlock(
      "t('view1v1DeepBtn')",
      '1v1 showdown card CTA'
    );
    assert.match(
      showdownCardBlock,
      /className="min-h-\[44px\] w-full sm:min-h-9"/,
      'LeaderboardExplorer 1v1 showdown card CTA must enforce min-h-[44px] w-full sm:min-h-9'
    );
    assert.doesNotMatch(explorerSrc, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
