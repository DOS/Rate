import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { RadarSignal } from '../../../lib/deal-radar-client';
import CompareHubSsrFacade from '../CompareHubSsrFacade';
import CompareStickyHeader, {
  type CompareStickyHeaderItem,
} from '../CompareStickyHeader';
import { computeTrayBackToTopOffsetPx } from '../CompareTrayBarContent';
import CompareWorkspace, {
  resolveCompareInlineDiscountDelta,
} from '../CompareWorkspace';
import {
  createEmptyPendingCompareHubInteraction,
  detectCompareHubFacadeControl,
  replayPendingCompareHubInteraction,
} from '../LazyCompareHubWorkspace';

type Locale = 'vi' | 'en';

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-4308',
};

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesFor(locale: Locale) {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'compare'
  );
}

function makeTranslator(locale: Locale) {
  const dict = (locale === 'en' ? enMessages : viMessages).compare as Record<
    string,
    string
  >;
  return ((key: string, values?: Record<string, string | number>) => {
    let tpl = dict[key] ?? key;
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        tpl = tpl.replaceAll(`{${k}}`, String(v));
      }
    }
    return tpl;
  }) as unknown as Parameters<typeof resolveCompareInlineDiscountDelta>[2];
}

function makePhone(
  slug: string,
  name: string,
  brand: string,
  ratingScore: number,
  expertRating10: number,
  minPrice: number,
  batteryMah: number
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    rating_score: ratingScore,
    user_rating_weighted: ratingScore,
    expert_rating: expertRating10,
    authentic_review_count: 35,
    total_reviews: 40,
    min_price: minPrice,
    max_price: minPrice + 1_200_000,
    merchant_count: 5,
    thumbnail_url: null,
    metadata: { category_slug: 'smartphones' },
    key_specs: {
      ram_gb: 12,
      storage_gb: 256,
      battery_mah: batteryMah,
      display_size_inch: 6.7,
      chipset: `${brand} Flagship SoC`,
      has_5g: true,
    },
    specifications: {
      hardware: {
        chipset: `${brand} Flagship SoC`,
        ram: '12 GB',
        storage: '256 GB',
      },
      battery: {
        capacity_mah: batteryMah,
      },
    },
  } as unknown as MasterProduct;
}

const phoneA = makePhone(
  'iphone-16-pro-max-256gb',
  'iPhone 16 Pro Max 256GB',
  'Apple',
  4.8,
  9.0,
  28_990_000,
  4685
);

const phoneB = makePhone(
  'samsung-galaxy-s25-ultra-256gb',
  'Samsung Galaxy S25 Ultra 256GB',
  'Samsung',
  4.6,
  8.6,
  26_490_000,
  5000
);

function renderWithIntl(locale: Locale, node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: stubRouter },
      React.createElement(
        Provider,
        {
          locale,
          messages: messagesFor(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        node
      )
    )
  );
}

async function run() {
  // 1. Floating CompareTray back-to-top collision avoidance geometry.
  {
    // Hidden / sr-only back-to-top button never lifts tray.
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 0, right: 390, width: 390, height: 60 },
        { left: 0, right: 0, width: 0, height: 0 }
      ),
      0
    );
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 0, right: 390, width: 390, height: 60 },
        { left: 336, right: 337, width: 1, height: 1 }
      ),
      0
    );
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 0, right: 390, width: 390, height: 60 },
        { left: 336, right: 355, width: 19, height: 19 }
      ),
      0
    );

    // Desktop 1440px: centered 960px tray (240..1200) is horizontally clear of .ft-top (1386..1430).
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 240, right: 1200, width: 960, height: 112 },
        { left: 1386, right: 1430, width: 44, height: 44 }
      ),
      0
    );

    // Mobile 390px: full-width tray (0..390) overlaps .ft-top (336..380) -> lifts by 44 + 12 = 56px.
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 0, right: 390, width: 390, height: 60 },
        { left: 336, right: 380, width: 44, height: 44 }
      ),
      56
    );

    // Narrow desktop / tablet 1024px: tray (32..992) overlaps .ft-top (970..1014) -> lifts by 56px.
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 32, right: 992, width: 960, height: 112 },
        { left: 970, right: 1014, width: 44, height: 44 }
      ),
      56
    );

    // Within 8px horizontal clearance margin still lifts cleanly.
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 10, right: 965, width: 955, height: 100 },
        { left: 970, right: 1014, width: 44, height: 44 }
      ),
      56
    );

    // Invalid / null / NaN inputs fail safely to 0.
    assert.equal(computeTrayBackToTopOffsetPx(null, null), 0);
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: Number.NaN, right: 390, width: 390, height: 60 },
        { left: 336, right: 380, width: 44, height: 44 }
      ),
      0
    );
    assert.equal(
      computeTrayBackToTopOffsetPx(
        { left: 0, right: 390, width: 390, height: 60 },
        { left: 336, right: 380, width: 44, height: Number.POSITIVE_INFINITY }
      ),
      0
    );
  }

  // 2. Inline discount delta formatter (vi + en, genuine deal + fake markup + empty).
  {
    const tVi = makeTranslator('vi');
    const tEn = makeTranslator('en');

    const floorSignal: RadarSignal = {
      verdict: 'genuine_deal',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      spreadPct: 14.5,
      genuineDeal: {
        masterProductId: 'id-1',
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        platform: 'shopee',
        currentPrice: 25_000_000,
        medianPrice: 29_240_000,
        savingsPct: 14.5,
        platformCount: 3,
        verdict: 'genuine_all_time_low',
      } as unknown as NonNullable<RadarSignal['genuineDeal']>,
      fakeSaleTrap: null,
      priceSpread: null,
    };

    const floorVi = resolveCompareInlineDiscountDelta(floorSignal, 'vi', tVi);
    assert.deepEqual(floorVi?.variant, 'success');
    assert.equal(floorVi?.label, '-14,5%');
    assert.match(floorVi?.ariaLabel ?? '', /14,5%/);
    assert.match(floorVi?.ariaLabel ?? '', /SHOPEE/);
    assert.doesNotMatch(floorVi?.ariaLabel ?? '', /\/10|[\u2014\u2013]/);

    const floorEn = resolveCompareInlineDiscountDelta(floorSignal, 'en', tEn);
    assert.equal(floorEn?.variant, 'success');
    assert.equal(floorEn?.label, '-14.5%');
    assert.match(floorEn?.ariaLabel ?? '', /Cross-platform price floor/);

    const singlePlatformSignal: RadarSignal = {
      ...floorSignal,
      savingsPct: 9.2,
      genuineDeal: {
        ...floorSignal.genuineDeal!,
        platform: 'lazada',
        platformCount: 1,
        verdict: 'below_median',
      } as unknown as NonNullable<RadarSignal['genuineDeal']>,
    };
    const singleEn = resolveCompareInlineDiscountDelta(
      singlePlatformSignal,
      'en',
      tEn
    );
    assert.equal(singleEn?.variant, 'success');
    assert.equal(singleEn?.label, '-9.2%');
    assert.match(singleEn?.ariaLabel ?? '', /Below median/);
    assert.match(singleEn?.ariaLabel ?? '', /LAZADA/);

    const fakeSignal: RadarSignal = {
      verdict: 'fake_sale_trap',
      savingsPct: 0,
      fakeMarkupPct: 22.4,
      spreadPct: 0,
      genuineDeal: null,
      fakeSaleTrap: null,
      priceSpread: null,
    };
    const fakeVi = resolveCompareInlineDiscountDelta(fakeSignal, 'vi', tVi);
    assert.equal(fakeVi?.variant, 'danger');
    assert.equal(fakeVi?.label, '+22,4%');
    assert.match(fakeVi?.ariaLabel ?? '', /22,4%/);

    const noneSignal: RadarSignal = {
      verdict: 'none',
      savingsPct: 0,
      fakeMarkupPct: 0,
      spreadPct: 0,
      genuineDeal: null,
      fakeSaleTrap: null,
      priceSpread: null,
    };
    assert.equal(
      resolveCompareInlineDiscountDelta(noneSignal, 'vi', tVi),
      null
    );
    assert.equal(resolveCompareInlineDiscountDelta(null, 'en', tEn), null);
    assert.equal(
      resolveCompareInlineDiscountDelta(
        { ...floorSignal, savingsPct: 0 },
        'en',
        tEn
      ),
      null
    );
    assert.equal(
      resolveCompareInlineDiscountDelta(
        { ...fakeSignal, fakeMarkupPct: Number.NaN },
        'en',
        tEn
      ),
      null
    );
  }

  // 3. CompareStickyHeader renders inline discount delta badge & 5-star ratings only.
  {
    const items: CompareStickyHeaderItem[] = [
      {
        id: phoneA.id,
        slug: phoneA.slug,
        name: phoneA.name,
        href: `/smartphones/${phoneA.slug}`,
        reviewsHref: `/smartphones/${phoneA.slug}#jreviews-section`,
        reviewsTitle: 'Read reviews',
        thumbUrl: null,
        categorySlug: 'smartphones',
        priceFormatted: '28,990,000 ₫',
        discountDelta: {
          label: '-14.5%',
          ariaLabel: 'Cross-platform price floor (-14.5% vs median • SHOPEE)',
          variant: 'success',
        },
        userRating: 4.8,
        reviewCount: 35,
        expertRating10: 9.0,
        isAutomatedBenchmark: false,
      },
    ];

    const html = renderWithIntl(
      'en',
      React.createElement(CompareStickyHeader, {
        visible: true,
        elevated: true,
        topOffsetPx: 73,
        categoryLabel: 'Smartphones',
        comparingCountLabel: 'Comparing 1 phone',
        stickyHintLabel: 'Scroll horizontally to compare',
        ariaLabel: 'Sticky comparison header',
        unratedLabel: 'No ratings',
        removeTitle: 'Remove',
        removeAriaLabel: (name) => `Remove ${name}`,
        items,
        onRemove: () => {},
        scrollRef: { current: null },
      })
    );

    assert.match(html, /data-testid="compare-sticky-discount-delta"/);
    assert.match(html, /-14\.5%/);
    assert.match(html, /role="img"/);
    assert.doesNotMatch(html, /\/10/);
    assert.doesNotMatch(html, /[\u2014\u2013]/);
  }

  // 4. CompareWorkspace & CompareHubSsrFacade parity: Clear All, mobile cards, data-label, winner highlight, 5-star only.
  for (const locale of ['vi', 'en'] as const) {
    const workspaceHtml = renderWithIntl(
      locale,
      React.createElement(CompareWorkspace, {
        initialProducts: [phoneA, phoneB],
        catalogCandidates: [phoneA, phoneB],
        initialCategory: 'smartphones',
        hasExplicitSlugs: true,
        locale,
      })
    );

    const facadeHtml = renderWithIntl(
      locale,
      React.createElement(CompareHubSsrFacade, {
        initialProducts: [phoneA, phoneB],
        catalogCandidates: [phoneA, phoneB],
        initialCategory: 'smartphones',
        hasExplicitSlugs: true,
        locale,
      })
    );

    for (const [label, html] of [
      [`CompareWorkspace(${locale})`, workspaceHtml],
      [`CompareHubSsrFacade(${locale})`, facadeHtml],
    ] as const) {
      assert.match(
        html,
        /data-testid="compare-clear-all-btn"/,
        `${label}: renders Clear All button`
      );
      assert.match(
        html,
        /data-compare-action="clear-all"/,
        `${label}: Clear All carries data-compare-action`
      );
      assert.match(
        html,
        /data-testid="compare-phone-price"/,
        `${label}: mobile card renders floor price`
      );
      assert.match(
        html,
        /data-label="iPhone 16 Pro Max 256GB"/,
        `${label}: tbody cells carry data-label for mobile stacked table`
      );
      assert.match(
        html,
        /data-label="Samsung Galaxy S25 Ultra 256GB"/,
        `${label}: second product tbody cells carry data-label`
      );
      assert.match(
        html,
        /data-compare-winner="true"/,
        `${label}: winner cells carry data-compare-winner marker`
      );
      assert.match(
        html,
        /border-status-good-fg\/40/,
        `${label}: winner badge includes high-contrast border`
      );
      assert.doesNotMatch(
        html,
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/,
        `${label}: strict 5-star UI only (zero /10)`
      );
      assert.doesNotMatch(
        html,
        /[\u2014\u2013]/,
        `${label}: zero em-dashes or en-dashes`
      );
    }

    // Empty state omits Clear All button in both Workspace and Facade.
    const emptyWorkspaceHtml = renderWithIntl(
      locale,
      React.createElement(CompareWorkspace, {
        initialProducts: [],
        catalogCandidates: [phoneA, phoneB],
        initialCategory: 'smartphones',
        hasExplicitEmpty: true,
        locale,
      })
    );
    const emptyFacadeHtml = renderWithIntl(
      locale,
      React.createElement(CompareHubSsrFacade, {
        initialProducts: [],
        catalogCandidates: [phoneA, phoneB],
        initialCategory: 'smartphones',
        hasExplicitEmpty: true,
        locale,
      })
    );
    assert.doesNotMatch(
      emptyWorkspaceHtml,
      /data-testid="compare-clear-all-btn"/
    );
    assert.doesNotMatch(emptyFacadeHtml, /data-testid="compare-clear-all-btn"/);
  }

  // 5. LazyCompareHubWorkspace detects and replays clear-all facade button.
  {
    const fakeBtn = {
      tagName: 'BUTTON',
      getAttribute(name: string) {
        if (name === 'data-testid') return 'compare-clear-all-btn';
        if (name === 'data-compare-action') return 'clear-all';
        return null;
      },
      closest() {
        return null;
      },
    };
    assert.deepEqual(
      detectCompareHubFacadeControl(fakeBtn as unknown as EventTarget),
      { kind: 'clear-all' }
    );

    const actionOnlyBtn = {
      tagName: 'BUTTON',
      getAttribute(name: string) {
        if (name === 'data-compare-action') return 'clear-all';
        return null;
      },
      closest() {
        return null;
      },
    };
    assert.deepEqual(
      detectCompareHubFacadeControl(actionOnlyBtn as unknown as EventTarget),
      { kind: 'clear-all' }
    );

    let clicked = false;
    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === 'button[data-testid="compare-clear-all-btn"]') {
          return {
            click() {
              clicked = true;
            },
          };
        }
        return null;
      },
    };
    const pending = createEmptyPendingCompareHubInteraction();
    pending.clickedControl = { kind: 'clear-all' };
    const cleanup = replayPendingCompareHubInteraction(
      fakeContainer as unknown as HTMLElement,
      pending
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    cleanup();
    assert.equal(clicked, true);
  }

  // 6. CompareWorkspace.module.css uses semantic --rate-* tokens on removeDot and
  //    styles mobile stacked td[data-label] headers for WCAG AA readability.
  {
    const cssPath = join(__dirname, '../CompareWorkspace.module.css');
    const css = readFileSync(cssPath, 'utf8');
    const removeDotMatch = css.match(/\.removeDot\s*\{[\s\S]*?\}/);
    assert.ok(removeDotMatch, 'CompareWorkspace.module.css defines .removeDot');
    assert.match(removeDotMatch[0], /var\(--rate-border-strong\)/);
    assert.match(removeDotMatch[0], /var\(--rate-bg-surface\)/);
    assert.match(removeDotMatch[0], /var\(--rate-fg-secondary\)/);
    assert.doesNotMatch(
      removeDotMatch[0],
      /#[0-9a-fA-F]{3,8}/,
      '.removeDot uses semantic tokens instead of hardcoded hex'
    );
    assert.match(css, /\.specMatrix tbody td\[data-label\]/);
    assert.match(css, /content:\s*attr\(data-label\)/);
    assert.match(css, /\[data-compare-winner='true'\]::before/);

    // 7. Mobile 390px horizontal overflow containment (DOS/Rate#4321):
    //    page wrapper uses overflow-x-clip (preserving sticky/fixed), matrix &
    //    sticky dock clip horizontal bleed, and tableWrap / floatingStickyScroll
    //    contain wide tables strictly inside overflow-x: auto scroll boxes.
    const matrixCardBlock = css.match(/\.matrixCard\s*\{[^}]*\}/);
    assert.ok(
      matrixCardBlock,
      'CompareWorkspace.module.css defines .matrixCard'
    );
    assert.match(matrixCardBlock[0], /min-width:\s*0;/);
    assert.match(matrixCardBlock[0], /max-width:\s*100%;/);
    assert.match(matrixCardBlock[0], /overflow-x:\s*clip;/);

    const tableWrapBlock = css.match(/\.tableWrap\s*\{[^}]*\}/);
    assert.ok(tableWrapBlock, 'CompareWorkspace.module.css defines .tableWrap');
    assert.match(tableWrapBlock[0], /min-width:\s*0;/);
    assert.match(tableWrapBlock[0], /max-width:\s*100%;/);
    assert.match(tableWrapBlock[0], /overflow-x:\s*auto;/);

    const stickyDockBlock = css.match(/\.floatingStickyDock\s*\{[^}]*\}/);
    assert.ok(
      stickyDockBlock,
      'CompareWorkspace.module.css defines .floatingStickyDock'
    );
    assert.match(stickyDockBlock[0], /max-width:\s*100%;/);
    assert.match(stickyDockBlock[0], /overflow-x:\s*clip;/);

    const stickyScrollBlock = css.match(/\.floatingStickyScroll\s*\{[^}]*\}/);
    assert.ok(
      stickyScrollBlock,
      'CompareWorkspace.module.css defines .floatingStickyScroll'
    );
    assert.match(stickyScrollBlock[0], /min-width:\s*0;/);
    assert.match(stickyScrollBlock[0], /max-width:\s*100%;/);
    assert.match(stickyScrollBlock[0], /overflow-x:\s*auto;/);

    assert.match(
      css,
      /\.specMatrix tbody td\s*\{[^}]*overflow-wrap:\s*anywhere;/
    );
    assert.match(
      css,
      /\.specMatrix tbody td\[data-label\] > \*\s*\{[^}]*min-width:\s*0;/
    );

    const comparePagePath = join(
      __dirname,
      '../../../app/[locale]/compare/page.tsx'
    );
    const comparePageSrc = readFileSync(comparePagePath, 'utf8');
    assert.match(
      comparePageSrc,
      /min-w-0 max-w-full overflow-x-clip/,
      '/compare page wrapper must contain horizontal overflow via overflow-x-clip'
    );
  }

  console.log('✅ compare-flow-craft suite passed');
}

void run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
