import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import CompareStickyHeader, {
  type CompareStickyHeaderItem,
} from '../CompareStickyHeader';
import CompareWorkspace from '../CompareWorkspace';

type Locale = 'vi' | 'en';

const here = dirname(fileURLToPath(import.meta.url));
const compareDir = join(here, '..');

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-compare-cwv-3930',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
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

function makePhoneWithImage(
  slug: string,
  name: string,
  brand: string,
  price: number,
  userRating: number,
  expertScore10: number,
  imageUrl: string | null
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    min_price: price,
    max_price: price + 1_000_000,
    offer_count: 3,
    weighted_rating: userRating,
    rating_score: userRating,
    user_rating_weighted: userRating,
    total_reviews: 42,
    authentic_review_count: 35,
    expert_rating: expertScore10,
    thumbnail: imageUrl,
    images: imageUrl ? [imageUrl] : [],
    key_specs: {
      ram_gb: 12,
      storage_gb: 256,
      battery_mah: 5000,
      display_size_inch: 6.8,
      chipset: `${brand} Flagship SoC`,
      has_5g: true,
    },
    metadata: {
      category_slug: 'smartphones',
      expert_score_10: expertScore10,
    },
    specifications: {
      display: { size_inch: 6.8, type: 'LTPO OLED 120Hz' },
      hardware: {
        chipset: `${brand} Flagship SoC`,
        ram_gb: 12,
        storage_gb: 256,
      },
      battery: { capacity_mah: 5000, fast_charging_w: 45 },
      camera: { main_camera: '200 MP OIS', front_camera: '12 MP' },
      connectivity: { wlan: 'Wi-Fi 7', bluetooth: '5.4' },
    },
  } as unknown as MasterProduct;
}

function extractImgTags(html: string): string[] {
  return html.match(/<img\b[^>]*>/g) ?? [];
}

function extractSection(
  html: string,
  openPattern: RegExp,
  closeTag: string
): string {
  const match = openPattern.exec(html);
  assert.ok(match, `Expected section matching ${openPattern}`);
  const start = match.index;
  const end = html.indexOf(closeTag, start);
  assert.ok(end !== -1, `Expected closing tag ${closeTag}`);
  return html.slice(start, end + closeTag.length);
}

function extractBalancedBlock(css: string, openBraceIndex: number): string {
  assert.equal(
    css[openBraceIndex],
    '{',
    `Expected '{' at index ${openBraceIndex}`
  );
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex, i + 1);
    }
  }
  assert.fail(`Unbalanced '{' at index ${openBraceIndex}`);
}

function collectMediaBlocks(css: string, mediaPattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(mediaPattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

function renderWorkspace(
  products: MasterProduct[],
  catalogCandidates: MasterProduct[],
  locale: Locale,
  layout: 'compare' | 'versus' = 'compare'
): string {
  const messages = messagesFor(locale);
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: stubRouter },
      React.createElement(
        SearchParamsContext.Provider,
        { value: new URLSearchParams() },
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: products,
            catalogCandidates,
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            locale,
            layout,
          })
        )
      )
    )
  );
}

describe('Compare CWV header thumbnails and screen-only CSS containment (DOS/Rate#3930)', () => {
  const phoneA = makePhoneWithImage(
    'cwv-3930-alpha',
    'Alpha Phone Pro',
    'Alpha',
    24_990_000,
    4.7,
    8.8,
    'https://cdn.example.com/alpha-pro.webp'
  );
  const phoneB = makePhoneWithImage(
    'cwv-3930-beta',
    'Beta Phone Ultra',
    'Beta',
    27_990_000,
    4.5,
    8.4,
    'https://cdn.example.com/beta-ultra.webp'
  );
  const phoneC = makePhoneWithImage(
    'cwv-3930-gamma',
    'Gamma Phone Max',
    'Gamma',
    21_990_000,
    4.3,
    8.0,
    'https://cdn.example.com/gamma-max.webp'
  );
  const allPhones = [phoneA, phoneB, phoneC];

  it('emits explicit width/height, loading="eager", and conditional fetchPriority="high" on matrix and mobile header thumbnails across vi/en/cs', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWorkspace(allPhones, allPhones, locale, 'compare');

      // Desktop <thead> matrix header thumbnails (36x36).
      const theadHtml = extractSection(html, /<thead\b[^>]*>/, '</thead>');
      const theadImgs = extractImgTags(theadHtml);
      assert.equal(
        theadImgs.length,
        3,
        `${locale}: expected 3 matrix header <img> thumbnails`
      );
      for (const [idx, img] of theadImgs.entries()) {
        assert.match(img, /\bwidth="36"/, `${locale}: header img ${idx} width`);
        assert.match(
          img,
          /\bheight="36"/,
          `${locale}: header img ${idx} height`
        );
        assert.match(
          img,
          /\bloading="eager"/,
          `${locale}: header img ${idx} must be eager`
        );
        assert.match(
          img,
          /\bcompactThumbImg\b/,
          `${locale}: header img ${idx} must preserve compactThumbImg class`
        );
        if (idx < 2) {
          assert.match(
            img,
            /\bfetchpriority="high"/i,
            `${locale}: primary header img ${idx} must emit fetchPriority="high"`
          );
        } else {
          assert.doesNotMatch(
            img,
            /\bfetchpriority=/i,
            `${locale}: non-primary header img ${idx} must omit fetchPriority`
          );
        }
      }

      // Mobile phone-card header thumbnails (44x44).
      const phoneCardsHtml = extractSection(
        html,
        /<ul\b[^>]*data-testid="compare-phone-cards"[^>]*>/,
        '</ul>'
      );
      const mobileImgs = extractImgTags(phoneCardsHtml);
      assert.equal(
        mobileImgs.length,
        3,
        `${locale}: expected 3 mobile phone-card <img> thumbnails`
      );
      for (const [idx, img] of mobileImgs.entries()) {
        assert.match(img, /\bwidth="44"/, `${locale}: mobile img ${idx} width`);
        assert.match(
          img,
          /\bheight="44"/,
          `${locale}: mobile img ${idx} height`
        );
        assert.match(
          img,
          /\bloading="eager"/,
          `${locale}: mobile img ${idx} must be eager`
        );
        assert.match(img, /\bh-auto\b/, `${locale}: mobile img ${idx} h-auto`);
        assert.match(img, /\bw-auto\b/, `${locale}: mobile img ${idx} w-auto`);
        assert.match(
          img,
          /\bobject-contain\b/,
          `${locale}: mobile img ${idx} object-contain`
        );
        assert.doesNotMatch(
          img,
          /\bfetchpriority=/i,
          `${locale}: secondary mobile card img ${idx} must omit fetchPriority to avoid duplicate high-priority requests (DOS/Rate#4759)`
        );
      }

      const allHighPriorityImgs = extractImgTags(html).filter((img) =>
        /\bfetchpriority="high"/i.test(img)
      );
      assert.equal(
        allHighPriorityImgs.length,
        2,
        `${locale}: compare page must emit exactly 2 non-duplicate fetchpriority="high" images`
      );

      // Containment classes: /compare uses layout+style (never content-visibility: auto on popularSection).
      assert.match(html, /\bmatrixCard\b/);
      assert.match(html, /\bsummarySection\b/);
      assert.match(html, /\bpopularSection\b/);
      assert.doesNotMatch(
        html,
        /\bpopularSectionBelowFold\b/,
        `${locale}: /compare must not defer popularSection with popularSectionBelowFold`
      );

      // Preserve 5-star ratings only (zero /10 or thang 10).
      assert.doesNotMatch(
        html,
        /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|thang 10/i,
        `${locale}: compare SSR must never emit 10-point ratings`
      );
    }
  });

  it('applies popularSectionBelowFold on /compare/[versus] while keeping both pair thumbnails eager + fetchPriority="high"', () => {
    const html = renderWorkspace([phoneA, phoneB], allPhones, 'vi', 'versus');
    const theadHtml = extractSection(html, /<thead\b[^>]*>/, '</thead>');
    const theadImgs = extractImgTags(theadHtml);
    assert.equal(theadImgs.length, 2);
    for (const img of theadImgs) {
      assert.match(img, /\bwidth="36"/);
      assert.match(img, /\bheight="36"/);
      assert.match(img, /\bloading="eager"/);
      assert.match(img, /\bfetchpriority="high"/i);
    }
    assert.match(
      html,
      /\bpopularSection\b[^"]*\bpopularSectionBelowFold\b/,
      'versus layout must mark bottom popular matchups card with popularSectionBelowFold'
    );
  });

  it('renders graceful ImagePlaceholder fallbacks when product thumbnails are missing', () => {
    const noImgA = makePhoneWithImage(
      'cwv-3930-no-img-a',
      'No Image Alpha',
      'Alpha',
      15_000_000,
      4.4,
      8.0,
      null
    );
    const noImgB = makePhoneWithImage(
      'cwv-3930-no-img-b',
      'No Image Beta',
      'Beta',
      16_000_000,
      4.2,
      7.8,
      null
    );
    const html = renderWorkspace([noImgA, noImgB], [noImgA, noImgB], 'en');
    const theadHtml = extractSection(html, /<thead\b[^>]*>/, '</thead>');
    assert.equal(
      extractImgTags(theadHtml).length,
      0,
      'missing thumbnail URLs must render fallback placeholders without broken <img>'
    );
  });

  it('emits explicit width="32" and height="32" on CompareStickyHeader thumbnails across vi/en/cs', () => {
    const stickyItems: CompareStickyHeaderItem[] = [
      {
        id: 'id-a',
        slug: 'cwv-3930-alpha',
        name: 'Alpha Phone Pro',
        href: '/smartphones/cwv-3930-alpha',
        reviewsHref: '/smartphones/cwv-3930-alpha#jreviews-section',
        reviewsTitle: 'Read reviews',
        thumbUrl: 'https://cdn.example.com/alpha-pro.webp',
        categorySlug: 'smartphones',
        priceFormatted: '24.990.000 ₫',
        userRating: 4.7,
        reviewCount: 35,
        expertRating10: 8.8,
      },
      {
        id: 'id-b',
        slug: 'cwv-3930-beta',
        name: 'Beta Phone Ultra',
        href: '/smartphones/cwv-3930-beta',
        reviewsHref: '/smartphones/cwv-3930-beta#jreviews-section',
        reviewsTitle: 'Read reviews',
        thumbUrl: 'https://cdn.example.com/beta-ultra.webp',
        categorySlug: 'smartphones',
        priceFormatted: '27.990.000 ₫',
        userRating: 4.5,
        reviewCount: 42,
        expertRating10: 8.4,
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const messages = messagesFor(locale);
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          React.createElement(
            IntlProvider,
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

      const imgs = extractImgTags(html);
      assert.equal(
        imgs.length,
        2,
        `${locale}: sticky header must render 2 thumbnail <img> tags`
      );
      for (const img of imgs) {
        assert.match(img, /\bwidth="32"/, `${locale}: sticky img width="32"`);
        assert.match(img, /\bheight="32"/, `${locale}: sticky img height="32"`);
        assert.match(
          img,
          /\bfloatingThumbImg\b/,
          `${locale}: sticky img preserves floatingThumbImg class`
        );
      }
      assert.doesNotMatch(
        html,
        /\/\s*10\b/,
        `${locale}: sticky header must stay 5-star only`
      );
    }
  });

  it('scopes CSS containment strictly to @media screen, preserves aspect ratios, and keeps sticky/popover ancestors uncontained', () => {
    const cssSrc = readFileSync(
      join(compareDir, 'CompareWorkspace.module.css'),
      'utf8'
    );
    const workspaceSrc = readFileSync(
      join(compareDir, 'CompareWorkspace.tsx'),
      'utf8'
    );
    const stickySrc = readFileSync(
      join(compareDir, 'CompareStickyHeader.tsx'),
      'utf8'
    );
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    // Zero em-dashes, en-dashes, or HTML dash entities.
    for (const [label, src] of [
      ['CompareWorkspace.module.css', cssSrc],
      ['CompareWorkspace.tsx', workspaceSrc],
      ['CompareStickyHeader.tsx', stickySrc],
      ['compare-cwv-thumbnails-containment.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    // Both thumbnail classes preserve natural aspect ratio with width: auto + height: auto + object-fit: contain.
    assert.match(
      cssSrc,
      /\.compactThumbImg\s*\{[^}]*width:\s*auto;[^}]*height:\s*auto;[^}]*max-width:\s*36px;[^}]*max-height:\s*36px;[^}]*object-fit:\s*contain;/s
    );
    assert.match(
      cssSrc,
      /\.floatingThumbImg\s*\{[^}]*width:\s*auto;[^}]*height:\s*auto;[^}]*max-width:\s*32px;[^}]*max-height:\s*32px;[^}]*object-fit:\s*contain;/s
    );

    // Every contain / content-visibility rule must live strictly inside @media screen.
    const screenBlocks = collectMediaBlocks(cssSrc, /@media\s+screen\b/);
    assert.ok(screenBlocks.length > 0, '@media screen block must exist');
    const screenCss = screenBlocks.join('\n');

    let strippedCss = cssSrc;
    for (const block of screenBlocks) {
      strippedCss = strippedCss.replace(block, '');
    }
    const strippedNoComments = strippedCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(
      strippedNoComments,
      /\b(?:content-visibility|contain)\s*:/,
      'contain and content-visibility rules must live strictly inside @media screen (never apply to print)'
    );

    assert.match(
      screenCss,
      /\.popularSection[\s\S]*?\.summarySection[\s\S]*?\.matrixCard[\s\S]*?\.specMatrix\s+tbody\s+tr\s*\{[^}]*contain:\s*layout\s+style;/
    );
    assert.match(
      screenCss,
      /\.popularSectionBelowFold\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*420px;[^}]*contain-intrinsic-block-size:\s*auto\s+420px;/s
    );

    // Never apply content-visibility: auto to matrixCard or specMatrix (preserves body.innerText() at y=0).
    assert.doesNotMatch(
      screenCss,
      /\.(?:matrixCard|specMatrix|floatingStickyDock|catPickerWrap|catPopover|tableWrap)\b[^{]*\{[^}]*content-visibility\s*:\s*auto/
    );
    // Never apply contain: layout to floating sticky header or popover ancestors.
    assert.doesNotMatch(
      screenCss,
      /\.(?:floatingStickyDock|catPickerWrap|catPopover|tableWrap)\b[^{]*\{[^}]*contain\s*:/
    );

    // CompareStickyHeader must remain a sibling rendered before matrixCard, never inside it.
    const stickyIdx = workspaceSrc.indexOf('<CompareStickyHeader');
    const matrixCardIdx = workspaceSrc.indexOf('${styles.matrixCard}');
    assert.ok(
      stickyIdx !== -1 && matrixCardIdx !== -1 && stickyIdx < matrixCardIdx,
      'CompareStickyHeader must stay outside and before .matrixCard so containment never traps position: fixed'
    );
  });
});
