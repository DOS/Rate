import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  PRODUCT_UI_ICON_NAMES,
  ProductUiIcon,
  type ProductUiIconName,
} from '../ProductUiIcon';
import ProductHeroGallery from '../ProductHeroGallery';
import PhoneCollapsible from '../PhoneCollapsible';
import { ReportReasonDialog } from '@/components/reviews/ReviewReportDialog';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
const MESSAGES_BY_LOCALE = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const TARGET_PRODUCT_FILES = [
  'components/product/ProductUiIcon.tsx',
  'components/price-history/PriceHistorySection.tsx',
  'components/reviews/JReviewsSection.tsx',
  'components/reviews/ReviewFormV2.tsx',
  'components/reviews/ReviewReportDialog.tsx',
  'components/product/ProductHeroGallery.tsx',
  'components/product/PhoneCollapsible.tsx',
  'components/product/PlaceDetailsSection.tsx',
  'components/product/item/ItemLazySizePanel.tsx',
  'components/product/ProductVariantLinks.tsx',
  'components/leaderboard/ProductOffersExplorer.tsx',
  'components/watchlist/PriceWatchButton.tsx',
] as const;

const INTENT_LINK_TARGET_FILES = [
  'components/product/PlaceDetailsSection.tsx',
  'components/product/ProductVariantLinks.tsx',
  'components/leaderboard/ProductOffersExplorer.tsx',
  'components/watchlist/PriceWatchButton.tsx',
] as const;

const REACT_ICONS_IMPORT_RE =
  /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
const NAV_LINK_IMPORT_RE = /\bfrom\s+['"]@\/lib\/navigation['"]/;
const EAGER_LINK_TAG_RE = /<Link[\s>]/;

describe('Product page icons and IntentLink payload guards (DOS/Rate#3895)', () => {
  test('zero react-icons imports and zero em/en-dashes across all targeted product components', () => {
    for (const relPath of TARGET_PRODUCT_FILES) {
      const source = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.equal(
        REACT_ICONS_IMPORT_RE.test(source),
        false,
        `${relPath} must not import react-icons (DOS/Rate#3895)`
      );
      assert.equal(
        /[\u2013\u2014]/.test(source),
        false,
        `${relPath} must not contain em-dashes or en-dashes`
      );
    }
  });

  test('PlaceDetailsSection, ProductVariantLinks, ProductOffersExplorer, and PriceWatchButton use IntentLink instead of eager Link', () => {
    for (const relPath of INTENT_LINK_TARGET_FILES) {
      const source = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.equal(
        NAV_LINK_IMPORT_RE.test(source),
        false,
        `${relPath} must not import eager Link from @/lib/navigation`
      );
      assert.equal(
        EAGER_LINK_TAG_RE.test(source),
        false,
        `${relPath} must not render eager <Link> tags`
      );
      assert.ok(
        source.includes("from '@/components/elementary/IntentLink'"),
        `${relPath} must import IntentLink`
      );
      assert.ok(
        /<IntentLink[\s>]/.test(source),
        `${relPath} must render <IntentLink>`
      );
    }
  });

  test('ProductUiIcon is server-safe and uses fail-closed Object.hasOwn lookup', () => {
    const iconSource = readFileSync(
      join(webSrcDir, 'components/product/ProductUiIcon.tsx'),
      'utf8'
    );
    assert.equal(
      /^\s*['"]use client['"]/.test(iconSource),
      false,
      'ProductUiIcon.tsx must remain server-safe (no "use client" directive)'
    );
    assert.ok(
      iconSource.includes('Object.hasOwn('),
      'ProductUiIcon.tsx must use Object.hasOwn() for fail-closed lookup'
    );

    const dangerousNames = [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'nonExistentGlyph',
    ];
    for (const bad of dangerousNames) {
      const html = renderToStaticMarkup(
        React.createElement(ProductUiIcon, {
          name: bad as ProductUiIconName,
        })
      );
      assert.equal(
        html,
        '',
        `ProductUiIcon must fail closed to null for unsafe/unknown name "${bad}"`
      );
    }

    const hostileNonStrings: unknown[] = [
      null,
      undefined,
      42,
      Symbol('hostile'),
      {
        toString() {
          throw new Error('hostile toString');
        },
      },
    ];
    for (const bad of hostileNonStrings) {
      const html = renderToStaticMarkup(
        React.createElement(ProductUiIcon, {
          name: bad as ProductUiIconName,
        })
      );
      assert.equal(
        html,
        '',
        'ProductUiIcon must fail closed to null for non-string hostile inputs'
      );
    }
  });

  test('every ProductUiIcon glyph renders valid SVG via cached sprites or inline 16x16 paths', () => {
    assert.equal(
      PRODUCT_UI_ICON_NAMES.length,
      31,
      'PRODUCT_UI_ICON_NAMES must cover all 31 product UI icons'
    );
    assert.equal(
      new Set(PRODUCT_UI_ICON_NAMES).size,
      PRODUCT_UI_ICON_NAMES.length,
      'PRODUCT_UI_ICON_NAMES must contain zero duplicate names'
    );

    const sharedSprites = new Set<ProductUiIconName>([
      'chevronDown',
      'shieldCheck',
    ]);
    const homeSprites = new Set<ProductUiIconName>([
      'building',
      'exclamationTriangle',
      'search',
      'starFill',
    ]);

    for (const name of PRODUCT_UI_ICON_NAMES) {
      const html = renderToStaticMarkup(
        React.createElement(ProductUiIcon, { name })
      );
      assert.ok(
        html.startsWith('<svg ') && html.endsWith('</svg>'),
        `ProductUiIcon("${name}") must render an <svg> element`
      );
      assert.ok(
        html.includes('viewBox="0 0 16 16"'),
        `ProductUiIcon("${name}") must preserve 16x16 viewBox`
      );
      assert.ok(
        html.includes('aria-hidden="true"'),
        `ProductUiIcon("${name}") must default to aria-hidden="true"`
      );

      if (sharedSprites.has(name)) {
        assert.ok(
          html.includes('/img/icons.svg') &&
            html.includes(`#rate-icon-${name}`),
          `ProductUiIcon("${name}") must reuse cached /img/icons.svg sprite`
        );
      } else if (homeSprites.has(name)) {
        assert.ok(
          html.includes('/img/home-icons.svg') &&
            html.includes(`#home-icon-${name}`),
          `ProductUiIcon("${name}") must reuse cached /img/home-icons.svg sprite`
        );
      } else {
        assert.ok(
          html.includes('<path '),
          `ProductUiIcon("${name}") must render compact inline <path> geometry`
        );
      }
    }
  });

  test('ProductUiIcon preserves explicit ARIA labels, roles, aria-hidden, and sizing props', () => {
    const labeledHtml = renderToStaticMarkup(
      React.createElement(ProductUiIcon, {
        name: 'zoomIn',
        size: 13,
        'aria-label': 'Zoom photo',
      })
    );
    assert.ok(labeledHtml.includes('aria-label="Zoom photo"'));
    assert.equal(labeledHtml.includes('aria-hidden='), false);
    assert.ok(labeledHtml.includes('width="13"'));
    assert.ok(labeledHtml.includes('height="13"'));

    const roleImgHtml = renderToStaticMarkup(
      React.createElement(ProductUiIcon, {
        name: 'starFill',
        role: 'img',
        'aria-labelledby': 'star-title',
      })
    );
    assert.ok(roleImgHtml.includes('role="img"'));
    assert.ok(roleImgHtml.includes('aria-labelledby="star-title"'));
    assert.equal(roleImgHtml.includes('aria-hidden='), false);

    const explicitVisibleHtml = renderToStaticMarkup(
      React.createElement(ProductUiIcon, {
        name: 'chevronDown',
        'aria-hidden': false,
        width: 24,
        height: 20,
        size: 16,
      })
    );
    assert.ok(explicitVisibleHtml.includes('aria-hidden="false"'));
    assert.ok(explicitVisibleHtml.includes('width="24"'));
    assert.ok(explicitVisibleHtml.includes('height="20"'));
  });

  test('migrated product components render clean SSR SVG markup across vi, en, and cs', () => {
    const galleryHtml = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: ['https://cdn.example.com/phone-1.webp'],
        alt: 'Sample smartphone',
        fallback: null,
        zoomLabel: 'Zoom image',
        closeLabel: 'Close',
        thumbLabelPrefix: 'Photo',
      })
    );
    assert.ok(galleryHtml.includes('<svg '));
    assert.ok(galleryHtml.includes('width="13"'));
    assert.ok(galleryHtml.includes('aria-label="Zoom image"'));

    const collapsibleHtml = renderToStaticMarkup(
      React.createElement(
        PhoneCollapsible,
        {
          mode: 'fade',
          showMoreLabel: 'Show more',
          showLessLabel: 'Show less',
          collapsible: true,
        },
        React.createElement('div', null, 'Specs list')
      )
    );
    assert.ok(
      collapsibleHtml.includes('/img/icons.svg?v=3#rate-icon-chevronDown')
    );

    for (const locale of LOCALES) {
      const dialogHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: MESSAGES_BY_LOCALE[locale] as Record<string, unknown>,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(ReportReasonDialog, {
            dialogId: `report-dialog-${locale}`,
            reviewId: 'review-1',
            onClose: () => {},
            onSubmit: () => {},
          })
        )
      );
      assert.ok(
        dialogHtml.includes('<svg ') && dialogHtml.includes('width="20"'),
        `${locale}: ReportReasonDialog must render ProductUiIcon close glyph at size 20`
      );
      assert.equal(
        dialogHtml.includes('/10'),
        false,
        `${locale}: ReportReasonDialog must not contain /10 score strings`
      );
    }
  });
});
