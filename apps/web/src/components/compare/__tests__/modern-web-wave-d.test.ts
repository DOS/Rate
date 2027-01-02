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
import { DEALS_MAX_BUDGET_VND } from '../../../lib/deals-url';
import { countSidebarActiveFilters } from '../../../app/[locale]/components/list-sidebar-one';
import { countDealsActiveFilters } from '../../deals/deals-scoring';
import {
  createEmptyPendingDealsInteraction,
  observeDealsFacadeInteraction,
  replayPendingDealsInteraction,
} from '../../deals/LazyDealFinderWorkspace';
import CompareStickyHeader, {
  type CompareStickyHeaderItem,
} from '../CompareStickyHeader';
import {
  computeCompareStickyState,
  computeStickyDockTopOffset,
  DEFAULT_STICKY_ELEVATION_THRESHOLD_PX,
} from '../compare-v5-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en';

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function compareMessagesFor(locale: Locale): Record<string, unknown> {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'compare'
  ) as unknown as Record<string, unknown>;
}

const SAMPLE_STICKY_ITEMS: readonly CompareStickyHeaderItem[] = [
  {
    id: 'p1',
    slug: 'iphone-16-pro',
    name: 'iPhone 16 Pro',
    href: '/smartphones/iphone-16-pro',
    reviewsHref: '/smartphones/iphone-16-pro#reviews',
    reviewsTitle: 'Reviews',
    thumbUrl: null,
    categorySlug: 'smartphones',
    priceFormatted: '28.990.000 ₫',
    userRating: 4.8,
    reviewCount: 42,
    expertRating10: 9.0,
    isAutomatedBenchmark: false,
  },
  {
    id: 'p2',
    slug: 'galaxy-s25-ultra',
    name: 'Galaxy S25 Ultra',
    href: '/smartphones/galaxy-s25-ultra',
    reviewsHref: '/smartphones/galaxy-s25-ultra#reviews',
    reviewsTitle: 'Reviews',
    thumbUrl: null,
    categorySlug: 'smartphones',
    priceFormatted: '31.990.000 ₫',
    userRating: 4.7,
    reviewCount: 38,
    expertRating10: 8.8,
    isAutomatedBenchmark: false,
  },
];

describe('Modern Web Wave D - filter sheets & sticky compare header (DOS/Rate#4233)', () => {
  it('counts active category sidebar filters accurately and defensively', () => {
    assert.equal(countSidebarActiveFilters(new URLSearchParams()), 0);
    assert.equal(
      countSidebarActiveFilters(new URLSearchParams('sort=price_asc&page=3')),
      0
    );

    const rich = new URLSearchParams(
      'q=oled&brands=Apple,Samsung&minPrice=5000000&maxPrice=25000000&rating=4&ram=8,12&storage=256&province=ha-noi&district=ba-dinh&has5g=1&hasNfc=1&rel_part_of_chain=highlands-coffee,phuc-long'
    );
    // On place catalogs (restaurants): q(1) + brands(2) + price range(1) + rating(1) + ram(2) + storage(1) + province(1) + district(1) + has5g(1) + hasNfc(1) + rel_part_of_chain(2) = 14
    assert.equal(countSidebarActiveFilters(rich, 'restaurants'), 14);
    // On non-place catalogs (smartphones): province & district are excluded -> 12
    assert.equal(countSidebarActiveFilters(rich, 'smartphones'), 12);

    // Caps oversized brand lists at sidebar brand cap (25) and total active count at 99.
    const manyBrands = Array.from({ length: 120 }, (_, i) => `Brand${i}`).join(
      ','
    );
    assert.equal(
      countSidebarActiveFilters(new URLSearchParams(`brands=${manyBrands}`)),
      25
    );
    const hugeRelParams = new URLSearchParams(`brands=${manyBrands}`);
    for (const relType of [
      'developed_by',
      'built_by',
      'managed_by',
      'issued_by',
      'part_of_chain',
      'made_by',
      'provided_by',
    ]) {
      const vals = Array.from(
        { length: 20 },
        (_, j) => `slug-${relType}-${j}`
      ).join(',');
      hugeRelParams.set(`rel_${relType}`, vals);
    }
    assert.equal(countSidebarActiveFilters(hugeRelParams, 'smartphones'), 99);

    // Survives hostile/throwing searchParams wrappers.
    const hostile = {
      get() {
        throw new Error('boom');
      },
      forEach() {
        throw new Error('boom');
      },
    } as unknown as URLSearchParams;
    assert.equal(countSidebarActiveFilters(hostile), 0);
  });

  it('counts active deals filters cleanly across canonical defaults and overrides', () => {
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'all',
        persona: 'value_hunter',
        availablePersonas: ['default', 'value_hunter', 'gaming'],
        campaignFilter: 'all',
        maxBudgetVnd: DEALS_MAX_BUDGET_VND,
        sortBy: 'best_value',
      }),
      0
    );

    // Single-persona category never counts persona as an active filter.
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'all',
        persona: 'default',
        availablePersonas: ['default'],
        campaignFilter: 'all',
        maxBudgetVnd: DEALS_MAX_BUDGET_VND,
        sortBy: 'best_value',
      }),
      0
    );

    // Multi-persona category without value_hunter treats default as baseline.
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'all',
        persona: 'default',
        availablePersonas: ['default', 'gaming'],
        campaignFilter: 'all',
        maxBudgetVnd: DEALS_MAX_BUDGET_VND,
        sortBy: 'best_value',
      }),
      0
    );
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'all',
        persona: 'gaming',
        availablePersonas: ['default', 'gaming'],
        campaignFilter: 'all',
        maxBudgetVnd: DEALS_MAX_BUDGET_VND,
        sortBy: 'best_value',
      }),
      1
    );

    // All 5 filter dimensions active.
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'smartphones',
        persona: 'photography',
        availablePersonas: ['default', 'value_hunter', 'photography'],
        campaignFilter: 'genuine_sale_drops',
        maxBudgetVnd: 20_000_000,
        sortBy: 'price_asc',
      }),
      5
    );

    // Non-finite budget fails safe.
    assert.equal(
      countDealsActiveFilters({
        categoryFilter: 'all',
        persona: 'value_hunter',
        availablePersonas: ['default', 'value_hunter'],
        campaignFilter: 'all',
        maxBudgetVnd: Number.NaN,
        sortBy: 'best_value',
      }),
      0
    );
  });

  it('computes compare sticky visibility, scroll-state elevation, and reading progress', () => {
    // Above sticky range
    assert.deepEqual(
      computeCompareStickyState({
        headerSentinelBottom: 120,
        matrixBottom: 1200,
        navbarHeight: 73,
      }),
      { visible: false, elevated: false, progressPercent: 0 }
    );

    // Past matrix bottom
    assert.deepEqual(
      computeCompareStickyState({
        headerSentinelBottom: -900,
        matrixBottom: 150,
        navbarHeight: 73,
      }),
      { visible: false, elevated: false, progressPercent: 0 }
    );

    // Just entered sticky range: visible but not yet elevated
    const atEntry = computeCompareStickyState({
      headerSentinelBottom: 73,
      matrixBottom: 1193,
      navbarHeight: 73,
    });
    assert.equal(atEntry.visible, true);
    assert.equal(atEntry.elevated, false);
    assert.equal(atEntry.progressPercent, 0);

    // Past elevation threshold: elevated + monotonic progress
    const elevated = computeCompareStickyState({
      headerSentinelBottom: 73 - DEFAULT_STICKY_ELEVATION_THRESHOLD_PX,
      matrixBottom: 1193 - DEFAULT_STICKY_ELEVATION_THRESHOLD_PX,
      navbarHeight: 73,
    });
    assert.equal(elevated.visible, true);
    assert.equal(elevated.elevated, true);
    assert.ok(elevated.progressPercent > 0 && elevated.progressPercent < 100);

    // Halfway through 1000px effective span
    const midpoint = computeCompareStickyState({
      headerSentinelBottom: -427,
      matrixBottom: 693,
      navbarHeight: 73,
    });
    assert.equal(midpoint.visible, true);
    assert.equal(midpoint.elevated, true);
    assert.equal(midpoint.progressPercent, 50);

    // Non-finite values fail safe
    assert.deepEqual(
      computeCompareStickyState({
        headerSentinelBottom: Number.NaN,
        matrixBottom: 900,
        navbarHeight: 73,
      }),
      { visible: false, elevated: false, progressPercent: 0 }
    );
  });

  it('aligns floating sticky dock flush to floored navbar bottom edge across mobile and desktop (DOS/Rate#7238)', () => {
    // Mobile 375x812 with `.header-fixed` (`top: -1px !important`): height is 68px, bottom is 67px.
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: -1, bottom: 67, height: 68 },
        viewportWidth: 375,
      }),
      67
    );

    // Fractional DPR / subpixel height floors downward to prevent a peeking row seam.
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: -1, bottom: 66.8, height: 67.8 },
        viewportWidth: 375,
      }),
      66
    );

    // Mobile at scrollY=0 before `.header-fixed` is applied.
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: 0, bottom: 68, height: 68 },
        viewportWidth: 375,
      }),
      68
    );

    // Desktop 1440x900 with `.header-fixed` (`top: -1px !important`): height is 73px, bottom is 72px.
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: -1, bottom: 72, height: 73 },
        viewportWidth: 1440,
      }),
      72
    );

    // Unpinned desktop header scrolled halfway off-screen falls back to floored height.
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: -24, bottom: 49, height: 73.6 },
        viewportWidth: 1440,
      }),
      73
    );

    // Missing or non-finite rect falls back by viewport breakpoint.
    assert.equal(
      computeStickyDockTopOffset({ navRect: null, viewportWidth: 375 }),
      64
    );
    assert.equal(
      computeStickyDockTopOffset({ navRect: null, viewportWidth: 1440 }),
      73
    );
    assert.equal(
      computeStickyDockTopOffset({
        navRect: { top: Number.NaN, bottom: Number.NaN, height: Number.NaN },
        viewportWidth: 375,
      }),
      64
    );

    // CompareStickyHeader floors fractional topOffsetPx instead of rounding upward.
    const fractionalHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: compareMessagesFor('en'),
        },
        React.createElement(CompareStickyHeader, {
          visible: true,
          elevated: true,
          progressPercent: 25,
          topOffsetPx: 66.8,
          categoryLabel: 'Smartphones',
          comparingCountLabel: 'Comparing 2 devices',
          stickyHintLabel: 'Scroll to inspect specs',
          ariaLabel: 'Sticky comparison header',
          unratedLabel: 'Unrated',
          removeTitle: 'Remove',
          removeAriaLabel: (name) => `Remove ${name}`,
          items: SAMPLE_STICKY_ITEMS,
          onRemove: () => {},
          scrollRef: { current: null },
        })
      )
    );
    assert.match(fractionalHtml, /style="top:66px"/);

    // CompareWorkspace must measure live navRect.bottom via computeStickyDockTopOffset
    // (no cachedNavbarHeight freeze across `.header-fixed` toggles) and observe class changes.
    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.tsx'),
      'utf8'
    );
    assert.match(workspaceSrc, /computeStickyDockTopOffset\(/);
    assert.doesNotMatch(workspaceSrc, /cachedNavbarHeight/);
    assert.match(workspaceSrc, /new MutationObserver\(scheduleEvaluate\)/);
    assert.match(workspaceSrc, /attributeFilter:\s*\['class',\s*'style'\]/);
  });

  it('renders CompareStickyHeader with elevation attr, mobile meta, progress hairline, and 5-star-only ratings', () => {
    const hiddenHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: compareMessagesFor('en'),
        },
        React.createElement(CompareStickyHeader, {
          visible: false,
          elevated: true,
          progressPercent: 50,
          topOffsetPx: 73,
          categoryLabel: 'Smartphones',
          comparingCountLabel: 'Comparing 2 devices',
          stickyHintLabel: 'Scroll to inspect specs',
          ariaLabel: 'Sticky comparison header',
          unratedLabel: 'Unrated',
          removeTitle: 'Remove',
          removeAriaLabel: (name) => `Remove ${name}`,
          items: SAMPLE_STICKY_ITEMS,
          onRemove: () => {},
          scrollRef: { current: null },
        })
      )
    );
    assert.equal(hiddenHtml, '');

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: compareMessagesFor(locale),
          },
          React.createElement(CompareStickyHeader, {
            visible: true,
            elevated: true,
            progressPercent: 50,
            topOffsetPx: 73,
            categoryLabel: 'Smartphones',
            comparingCountLabel: 'Comparing 2 devices',
            stickyHintLabel: 'Scroll to inspect specs',
            ariaLabel: 'Sticky comparison header',
            unratedLabel: 'Unrated',
            removeTitle: 'Remove',
            removeAriaLabel: (name) => `Remove ${name}`,
            items: SAMPLE_STICKY_ITEMS,
            onRemove: () => {},
            scrollRef: { current: null },
          })
        )
      );
      assert.match(html, /data-testid="compare-sticky-header"/);
      assert.match(html, /data-elevated="true"/);
      assert.match(html, /data-testid="compare-sticky-mobile-meta"/);
      assert.match(html, /data-testid="compare-sticky-progress"/);
      assert.match(html, /aria-hidden="true"/);
      assert.match(html, /scaleX\(0\.5\)/);
      assert.doesNotMatch(
        html,
        /\/10\b/,
        `5-star rule violated in CompareStickyHeader (${locale})`
      );
    }
  });

  it('captures and replays Deals filter sheet trigger clicks from SSR facade to live workspace', async () => {
    const pending = createEmptyPendingDealsInteraction();
    let mounted = false;
    const listeners = new Map<string, Array<(evt: unknown) => void>>();

    const facadeRoot = {
      nodeType: 1,
      tagName: 'DIV',
      getAttribute(attr: string) {
        return attr === 'data-deals-facade' ? 'true' : null;
      },
      closest(selector: string) {
        return selector === '[data-deals-facade="true"]' ? facadeRoot : null;
      },
    };

    const triggerButton = {
      nodeType: 1,
      tagName: 'BUTTON',
      getAttribute(attr: string) {
        if (attr === 'data-testid') return 'deals-filter-sheet-trigger';
        return null;
      },
      closest(selector: string) {
        if (selector === '[data-deals-facade="true"]') return facadeRoot;
        if (selector === '[data-testid="deals-filter-sheet-trigger"]') {
          return triggerButton;
        }
        return null;
      },
    };

    const facadeContainer = {
      addEventListener(type: string, fn: (evt: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (evt: unknown) => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(
          type,
          list.filter((entry) => entry !== fn)
        );
      },
      querySelector(selector: string) {
        if (selector === '[data-deals-facade="true"]') return facadeRoot;
        return null;
      },
    };

    const cleanup = observeDealsFacadeInteraction(
      facadeContainer as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {},
        onMount: () => {
          mounted = true;
        },
      }
    );

    for (const handler of listeners.get('click') ?? []) {
      handler({
        target: triggerButton,
        preventDefault() {},
      });
    }
    cleanup();

    assert.equal(mounted, true);
    assert.equal(pending.openFilterSheet, true);
    assert.equal(pending.focusKind, 'filter-sheet');

    let clickedLive = 0;
    const liveContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="deals-filter-sheet-trigger"]') {
          return {
            click() {
              clickedLive += 1;
            },
          };
        }
        return null;
      },
    };

    const cancelReplay = replayPendingDealsInteraction(
      liveContainer as unknown as HTMLElement,
      pending
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancelReplay();
    assert.equal(clickedLive, 1);
    assert.equal(pending.openFilterSheet, false);
  });

  it('enforces i18n parity, reduced-motion, safe-area inset, opaque sticky surface, and zero dashes', () => {
    const vi = viMessages as Record<string, Record<string, unknown>>;
    const en = enMessages as Record<string, Record<string, unknown>>;

    const viSidebar = vi.catalog?.sidebar as Record<string, string>;
    const enSidebar = en.catalog?.sidebar as Record<string, string>;
    assert.match(viSidebar.activeFiltersBadge ?? '', /\{count[,}]/);
    assert.match(enSidebar.activeFiltersBadge ?? '', /\{count[,}]/);

    const dealsKeys = [
      'filterSheetOpenBtn',
      'filterSheetTitle',
      'filterSheetCloseAria',
      'filterSheetActiveBadge',
      'filterSheetResetBtn',
      'filterSheetApplyBtn',
    ] as const;

    for (const key of dealsKeys) {
      const viVal = String(vi.deals?.[key] ?? '');
      const enVal = String(en.deals?.[key] ?? '');
      assert.ok(viVal.length > 0, `Missing vi.deals.${key}`);
      assert.ok(enVal.length > 0, `Missing en.deals.${key}`);
      for (const val of [viVal, enVal]) {
        assert.doesNotMatch(val, /[—–]/, `Dash violation in deals.${key}`);
        assert.doesNotMatch(val, /\/10\b/, `5-star violation in deals.${key}`);
      }
    }

    const sheetSrc = readFileSync(
      join(webSrcDir, 'components/ui/sheet.tsx'),
      'utf8'
    );
    assert.match(sheetSrc, /overscroll-contain/);
    assert.match(sheetSrc, /env\(safe-area-inset-bottom,0px\)/);

    const sidebarSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/components/list-sidebar-one.tsx'),
      'utf8'
    );
    assert.match(sidebarSrc, /data-testid="filter-sheet-active-count"/);
    assert.match(sidebarSrc, /data-testid="filter-drawer-footer"/);
    assert.match(sidebarSrc, /data-testid="filter-drawer-reset"/);
    assert.match(sidebarSrc, /data-testid="filter-drawer-apply"/);
    assert.match(sidebarSrc, /form="filterSliderForm"/);
    assert.match(sidebarSrc, /env\(safe-area-inset-bottom,0px\)/);

    const sidebarCss = readFileSync(
      join(webSrcDir, 'app/[locale]/components/list-sidebar-one.module.css'),
      'utf8'
    );
    assert.match(sidebarCss, /env\(safe-area-inset-bottom, 0px\)/);
    assert.match(sidebarCss, /@media \(prefers-reduced-motion: reduce\)/);

    const compareCss = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.module.css'),
      'utf8'
    );
    assert.match(compareCss, /\.floatingStickyDock\[data-elevated='true'\]/);
    assert.match(compareCss, /background: var\(--rate-bg-surface\);/);
    assert.match(compareCss, /\.floatingStickyProgressFill/);
    assert.match(compareCss, /\.floatingMobileMeta/);
    assert.match(
      compareCss,
      /\.floatingMobileMeta\s*\{[^}]*min-height:\s*18px;[^}]*line-height:\s*18px;/s
    );
    const revealMatch = compareCss.match(
      /@keyframes\s+compareStickyReveal\s*\{\s*from\s*\{[^}]*\}\s*to\s*\{[^}]*\}\s*\}/
    );
    assert.ok(revealMatch, 'compareStickyReveal keyframes must exist');
    assert.doesNotMatch(
      revealMatch[0],
      /transform|translate/,
      'compareStickyReveal must stay opacity-only to prevent float32 subpixel height drift (DOS/Rate#4241)'
    );
    assert.match(compareCss, /scroll-snap-type: x proximity;/);
    assert.match(compareCss, /@media \(prefers-reduced-motion: reduce\)/);

    const dockBlockMatch = compareCss.match(/\.floatingStickyDock\s*\{[^}]*\}/);
    assert.ok(dockBlockMatch, 'floatingStickyDock block must exist');
    assert.doesNotMatch(
      dockBlockMatch[0],
      /animation:\s*compareStickyReveal/,
      'floatingStickyDock must stay immediately opaque without reveal animation (DOS/Rate#7225)'
    );
    assert.match(
      dockBlockMatch[0],
      /isolation:\s*isolate;/,
      'floatingStickyDock must isolate its stacking context (DOS/Rate#7225)'
    );
    assert.match(
      dockBlockMatch[0],
      /background:\s*var\(--rate-bg-surface\);/,
      'floatingStickyDock must keep its opaque surface background (DOS/Rate#7225)'
    );

    const innerBlockMatch = compareCss.match(
      /\.floatingStickyInner\s*\{[^}]*\}/
    );
    assert.ok(innerBlockMatch, 'floatingStickyInner block must exist');
    assert.match(
      innerBlockMatch[0],
      /animation:\s*compareStickyReveal\s+120ms\s+ease-out;/,
      'floatingStickyInner must own the opacity-only reveal animation (DOS/Rate#7225)'
    );

    const reducedMotionMatch = compareCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n {2}\}/
    );
    const reducedMotionBody = reducedMotionMatch?.[1];
    assert.ok(reducedMotionBody, 'reduced-motion media block must exist');
    assert.match(
      reducedMotionBody,
      /\.floatingStickyInner\s*\{[^}]*animation:\s*none;/s,
      'floatingStickyInner must disable reveal animation under prefers-reduced-motion (DOS/Rate#7225)'
    );

    const touchedPaths = [
      'components/ui/sheet.tsx',
      'app/[locale]/components/list-sidebar-one.tsx',
      'app/[locale]/components/list-sidebar-one.module.css',
      'components/deals/deals-scoring.ts',
      'components/deals/DealFinderSsrFacade.tsx',
      'components/deals/LazyDealFinderWorkspace.tsx',
      'components/deals/DealFinderWorkspace.tsx',
      'components/compare/compare-v5-helpers.ts',
      'components/compare/CompareStickyHeader.tsx',
      'components/compare/CompareWorkspace.tsx',
      'components/compare/CompareWorkspace.module.css',
    ];
    for (const relPath of touchedPaths) {
      const content = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /[—–]|&mdash;|&ndash;/,
        `Em/en-dash found in ${relPath}`
      );
    }
  });
});
