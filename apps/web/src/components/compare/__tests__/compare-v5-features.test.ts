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
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import CompareStickyHeader, {
  type CompareStickyHeaderItem,
} from '../CompareStickyHeader';
import CompareWorkspace from '../CompareWorkspace';
import VersusMatchupSwitcher from '../VersusMatchupSwitcher';
import {
  computeSyncedScrollLeft,
  INITIAL_VISIBLE_SPEC_ROWS,
  isStickyHeaderInRange,
  sliceProgressiveSpecGroups,
} from '../compare-v5-helpers';

type Locale = 'vi' | 'en' | 'cs';

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-3723',
};

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesFor(locale: Locale) {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'compare'
  );
}

function makeRichPhone(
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
    authentic_review_count: 42,
    total_reviews: 48,
    min_price: minPrice,
    max_price: minPrice + 1_500_000,
    merchant_count: 6,
    thumbnail_url: null,
    metadata: { category_slug: 'smartphones' },
    key_specs: {
      ram_gb: 12,
      storage_gb: 256,
      battery_mah: batteryMah,
      display_size_inch: 6.8,
      chipset: `${brand} Flagship SoC`,
      has_5g: true,
      screen: '6.8 inch LTPO OLED 120Hz',
      camera: '200 MP + 50 MP + 12 MP',
    },
    specifications: {
      display: {
        type: 'LTPO OLED 120Hz',
        size_inch: 6.8,
        resolution: '3120 x 1440',
        ppi: 505,
        refresh_rate_hz: 120,
        protection: 'Ceramic Shield',
      },
      hardware: {
        chipset: `${brand} Flagship SoC`,
        cpu: '8-core',
        gpu: 'Adreno / Apple GPU',
        ram_gb: 12,
        storage_gb: 256,
        os: 'OS 19',
      },
      camera: {
        main_camera: '200 MP f/1.7 OIS',
        second_camera: '50 MP Telephoto 5x',
        third_camera: '12 MP Ultrawide',
        video_recording: '4K 60fps',
        front_camera: '12 MP',
      },
      battery: {
        capacity_mah: batteryMah,
        fast_charging_w: 45,
        charging: '45W wired, 25W wireless',
      },
      design: {
        dimensions: '162.8 x 77.6 x 8.2 mm',
        weight_g: 218,
        materials: 'Titanium frame',
        resistance: 'IP68',
      },
      cellular: {
        has_5g: true,
        sim_type: 'Dual eSIM + Nano-SIM',
      },
      connectivity: {
        wlan: 'Wi-Fi 7',
        bluetooth: '5.4',
        nfc: true,
        usb: 'USB-C 3.2',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers',
        headphone_jack_35mm: false,
      },
    },
  } as unknown as MasterProduct;
}

function main() {
  console.warn('Compare V5 features unit suite (DOS/Rate#3723)');

  // 1. Progressive spec-group slicer keeps DOM bounded and computes accurate hidden counts.
  const groups = [
    { id: 'g1', rows: ['r1', 'r2', 'r3'] },
    { id: 'g2', rows: ['r4', 'r5', 'r6', 'r7', 'r8', 'r9'] },
    { id: 'g3', rows: ['r10', 'r11', 'r12'] },
  ];

  const collapsed = sliceProgressiveSpecGroups(groups, false, 8);
  assert.equal(collapsed.isCollapsible, true);
  assert.equal(collapsed.totalRows, 12);
  assert.equal(collapsed.shownRows, 8);
  assert.equal(collapsed.hiddenRows, 4);
  assert.deepEqual(
    collapsed.groups.map((g) => ({ id: g.id, count: g.rows.length })),
    [
      { id: 'g1', count: 3 },
      { id: 'g2', count: 5 },
    ]
  );

  const expanded = sliceProgressiveSpecGroups(groups, true, 8);
  assert.equal(expanded.isCollapsible, true);
  assert.equal(expanded.totalRows, 12);
  assert.equal(expanded.shownRows, 12);
  assert.equal(expanded.hiddenRows, 0);
  assert.equal(expanded.groups.length, 3);

  const shortGroups = [
    { id: 'g1', rows: ['r1', 'r2'] },
    { id: 'g2', rows: ['r3', 'r4'] },
  ];
  const nonCollapsible = sliceProgressiveSpecGroups(shortGroups, false, 8);
  assert.equal(nonCollapsible.isCollapsible, false);
  assert.equal(nonCollapsible.hiddenRows, 0);
  assert.equal(nonCollapsible.shownRows, 4);

  const emptySlice = sliceProgressiveSpecGroups([], false);
  assert.equal(emptySlice.isCollapsible, false);
  assert.equal(emptySlice.totalRows, 0);
  assert.equal(INITIAL_VISIBLE_SPEC_ROWS, 8);

  // 2. Floating sticky header visibility bounds (IntersectionObserver + scroll math).
  assert.equal(
    isStickyHeaderInRange({
      headerSentinelBottom: 90,
      matrixBottom: 900,
      navbarHeight: 73,
    }),
    false,
    'hidden while table header is still visible below navbar'
  );
  assert.equal(
    isStickyHeaderInRange({
      headerSentinelBottom: 72,
      matrixBottom: 500,
      navbarHeight: 73,
    }),
    true,
    'visible once table header scrolls behind navbar while matrix remains on screen'
  );
  assert.equal(
    isStickyHeaderInRange({
      headerSentinelBottom: -400,
      matrixBottom: 150,
      navbarHeight: 73,
      minVisibleMatrixPx: 120,
    }),
    false,
    'hides cleanly before scrolling completely past the matrix bottom'
  );
  assert.equal(
    isStickyHeaderInRange({
      headerSentinelBottom: Number.NaN,
      matrixBottom: 500,
      navbarHeight: 73,
    }),
    false
  );

  // 3. Synchronized horizontal scroll calculation for narrow viewports.
  assert.equal(computeSyncedScrollLeft(120, 400, 400), 120);
  assert.equal(computeSyncedScrollLeft(200, 400, 800), 400);
  assert.equal(computeSyncedScrollLeft(-50, 400, 400), 0);
  assert.equal(computeSyncedScrollLeft(999, 400, 400), 400);
  assert.equal(computeSyncedScrollLeft(100, 0, 400), 0);
  assert.equal(computeSyncedScrollLeft(Number.NaN, 400, 400), 0);

  // 4. CompareStickyHeader SSR rendering: null when hidden, 5-star-only & accessible when visible.
  const stickyItems: CompareStickyHeaderItem[] = [
    {
      id: 'id-a',
      slug: 'phone-a',
      name: 'Alpha Phone Pro',
      href: '/smartphones/phone-a',
      reviewsHref: '/smartphones/phone-a#jreviews-section',
      reviewsTitle: 'Read reviews',
      thumbUrl: null,
      categorySlug: 'smartphones',
      priceFormatted: '29.990.000 ₫',
      userRating: 4.7,
      reviewCount: 128,
      expertRating10: 8.8,
    },
    {
      id: 'id-b',
      slug: 'phone-b',
      name: 'Beta Phone Ultra',
      href: '/smartphones/phone-b',
      reviewsHref: '/smartphones/phone-b#jreviews-section',
      reviewsTitle: 'Read reviews',
      thumbUrl: null,
      categorySlug: 'smartphones',
      priceFormatted: '26.490.000 ₫',
      userRating: 4.5,
      reviewCount: 94,
      expertRating10: 8.2,
    },
  ];

  const hiddenStickyHtml = renderToStaticMarkup(
    React.createElement(CompareStickyHeader, {
      visible: false,
      topOffsetPx: 73,
      categoryLabel: 'Smartphones',
      comparingCountLabel: 'Comparing 2 smartphones',
      stickyHintLabel: 'Pinned while scrolling',
      ariaLabel: 'Sticky comparison header',
      unratedLabel: 'Unrated',
      removeTitle: 'Remove',
      removeAriaLabel: (name) => `Remove ${name}`,
      items: stickyItems,
      onRemove: () => {},
      scrollRef: { current: null },
    })
  );
  assert.equal(
    hiddenStickyHtml,
    '',
    'hidden sticky header must render nothing (zero duplicate controls)'
  );

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = messagesFor(locale);
    const visibleStickyHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareStickyHeader, {
            visible: true,
            topOffsetPx: 73,
            categoryLabel: 'Smartphones',
            comparingCountLabel: 'Comparing 2 smartphones',
            stickyHintLabel: 'Pinned while scrolling',
            ariaLabel: 'Sticky comparison header',
            unratedLabel: 'Unrated',
            removeTitle: 'Remove',
            removeAriaLabel: (name) => `Remove ${name}`,
            items: stickyItems,
            onRemove: () => {},
            scrollRef: { current: null },
          })
        )
      )
    );
    assert.ok(
      visibleStickyHtml.includes('data-testid="compare-sticky-header"')
    );
    assert.ok(
      visibleStickyHtml.includes('data-testid="compare-sticky-scroll"')
    );
    assert.ok(visibleStickyHtml.includes('role="region"'));
    assert.ok(visibleStickyHtml.includes('Alpha Phone Pro'));
    assert.ok(visibleStickyHtml.includes('Beta Phone Ultra'));
    assert.ok(
      visibleStickyHtml.includes('aria-label="Remove Alpha Phone Pro"')
    );
    // 5-star conversion: 8.8/10 -> 4.4 stars, 8.2/10 -> 4.1 stars; zero /10 strings.
    const expected44 = locale === 'cs' ? '4,4' : '4.4';
    const expected41 = locale === 'cs' ? '4,1' : '4.1';
    assert.ok(
      visibleStickyHtml.includes(`data-rating="${expected44}"`),
      `${locale}: sticky header must render 8.8/10 as ${expected44} stars`
    );
    assert.ok(
      visibleStickyHtml.includes(`data-rating="${expected41}"`),
      `${locale}: sticky header must render 8.2/10 as ${expected41} stars`
    );
    assert.doesNotMatch(
      visibleStickyHtml,
      /\/\s*10\b|8[.,]8|8[.,]2/,
      `${locale}: sticky header must never leak /10 or raw 10-point values`
    );
    // Expert rating uses borderless graduation-cap role icon + sr-only label +
    // hover tooltip with zero legacy pill box (DOS/Rate#3838).
    const expectedExpertLabel =
      locale === 'vi' ? 'Chuyên gia' : locale === 'cs' ? 'Experti' : 'Expert';
    assert.equal(
      visibleStickyHtml.includes('rate-score-badge-expert'),
      false,
      `${locale}: sticky header must omit legacy .rate-score-badge-expert pill box`
    );
    assert.ok(
      visibleStickyHtml.includes('class="rate-role-ico is-expert"'),
      `${locale}: sticky header must render expert role icon`
    );
    assert.ok(
      visibleStickyHtml.includes(`title="${expectedExpertLabel}"`),
      `${locale}: sticky header must expose "${expectedExpertLabel}" hover tooltip`
    );
    assert.ok(
      visibleStickyHtml.includes(
        `<span class="sr-only">${expectedExpertLabel}</span>`
      ),
      `${locale}: sticky header must preserve "${expectedExpertLabel}" label in sr-only`
    );
  }

  // 5. CompareWorkspace progressive spec collapse SSR + empty-state top-3 CTA across vi/en/cs.
  const phoneA = makeRichPhone(
    'v5-phone-a',
    'V5 Phone Alpha',
    'Apple',
    4.7,
    8.6,
    29_990_000,
    4700
  );
  const phoneB = makeRichPhone(
    'v5-phone-b',
    'V5 Phone Beta',
    'Samsung',
    4.6,
    8.4,
    27_990_000,
    5000
  );
  const phoneC = makeRichPhone(
    'v5-phone-c',
    'V5 Phone Gamma',
    'OPPO',
    4.5,
    8.2,
    24_990_000,
    5600
  );

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = messagesFor(locale);
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: [phoneA, phoneB, phoneC],
            catalogCandidates: [phoneA, phoneB, phoneC],
            initialCategory: 'smartphones',
            hasExplicitSlugs: false,
            locale,
          })
        )
      )
    );
    assert.ok(
      html.includes('data-spec-collapsed="true"'),
      `${locale}: long spec matrix must start progressively collapsed`
    );
    assert.ok(
      html.includes('data-testid="compare-spec-collapse-btn"'),
      `${locale}: progressive spec collapse toggle button must render`
    );
    assert.ok(
      html.includes('aria-expanded="false"'),
      `${locale}: collapse toggle button must declare aria-expanded="false"`
    );
    assert.ok(
      !html.includes('data-testid="compare-sticky-header"'),
      `${locale}: floating sticky header must stay unmounted on initial SSR render`
    );

    // Explicit empty state preserves empty view and offers 1-click Top-3 re-seed button.
    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: [],
            catalogCandidates: [phoneA, phoneB, phoneC],
            initialCategory: 'smartphones',
            hasExplicitSlugs: false,
            hasExplicitEmpty: true,
            locale,
          })
        )
      )
    );
    assert.ok(
      emptyHtml.includes('data-testid="compare-empty-seed-top3-btn"'),
      `${locale}: explicit empty state must include quick top-3 re-seed CTA`
    );

    // VersusMatchupSwitcher exposes transition attributes cleanly.
    const switcherHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(VersusMatchupSwitcher, {
            currentSlugA: phoneA.slug,
            currentSlugB: phoneB.slug,
            categorySlug: 'smartphones',
            catalogCandidates: [phoneA, phoneB, phoneC],
            locale,
          })
        )
      )
    );
    assert.ok(
      switcherHtml.includes('data-testid="versus-matchup-switcher"'),
      `${locale}: VersusMatchupSwitcher must render data-testid`
    );
    assert.ok(
      switcherHtml.includes('data-switching="false"'),
      `${locale}: VersusMatchupSwitcher must expose data-switching state`
    );
  }

  // 6. Zero em-dashes / en-dashes in new V5 files and compare locales.
  const compareDir = join(__dirname, '..');
  for (const file of [
    'compare-v5-helpers.ts',
    'CompareStickyHeader.tsx',
    'CompareWorkspace.module.css',
    'VersusMatchupSwitcher.tsx',
  ]) {
    const src = readFileSync(join(compareDir, file), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${file} must contain zero em-dashes or en-dashes`
    );
  }

  console.warn('✅ Compare V5 features unit suite passed');
}

main();
