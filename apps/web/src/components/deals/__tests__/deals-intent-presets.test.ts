import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { parseShoppingIntent } from '../../../server/rate/shopping-intent';
import { parseWatchlistIntentHandoffParams } from '../../assistant/assistant-intent-handoff';
import {
  DEALS_SHOPPING_INTENT_ANCHOR,
  DEALS_SHOPPING_INTENT_ANCHOR_HREF,
  MAX_DEALS_INTENT_QUERY_LEN,
  buildDealsShoppingIntentHref,
  buildDealsShoppingIntentPresets,
  normalizeDealsIntentLocale,
  sanitizeDealsIntentQuery,
} from '../deals-intent-presets';
import DealFinderSsrFacade from '../DealFinderSsrFacade';
import DealFinderWorkspace from '../DealFinderWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesFor(locale: Locale): Record<string, unknown> {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'deals'
  ) as unknown as Record<string, unknown>;
}

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: messagesFor(locale),
      },
      element
    )
  );
}

const SAMPLE_PRODUCTS: MasterProduct[] = [
  {
    id: 'p-1',
    slug: 'thinkpad-t14-gen-5',
    model_key: 'lenovo:thinkpad-t14-gen-5',
    name: 'Lenovo ThinkPad T14 Gen 5',
    brand: 'Lenovo',
    thumbnail: 'https://cdn.rate.vn/img/thinkpad-t14.webp',
    min_price: 23_500_000,
    max_price: 26_900_000,
    merchant_count: 6,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 9.0,
    total_reviews: 84,
    authentic_review_count: 79,
    metadata: { category_slug: 'laptops' },
  } as unknown as MasterProduct,
];

describe('deals Shopping Intent quick-launch presets helper (DOS/Rate#4272)', () => {
  it('normalizes locales and sanitizes hostile queries safely', () => {
    assert.equal(normalizeDealsIntentLocale('vi-VN'), 'vi');
    assert.equal(normalizeDealsIntentLocale('en-US'), 'en');
    assert.equal(normalizeDealsIntentLocale('cs_CZ'), 'cs');
    assert.equal(normalizeDealsIntentLocale('fr'), 'vi');
    assert.equal(normalizeDealsIntentLocale(null), 'vi');

    assert.equal(sanitizeDealsIntentQuery(null), '');
    assert.equal(sanitizeDealsIntentQuery(123), '');
    assert.equal(sanitizeDealsIntentQuery('   \u0000\u0007  '), '');
    assert.equal(sanitizeDealsIntentQuery('\uD800\u0000\uDC00'), '');
    assert.equal(
      sanitizeDealsIntentQuery('  Laptop\u0000  32GB \n RAM  '),
      'Laptop 32GB RAM'
    );
    assert.equal(
      sanitizeDealsIntentQuery('a'.repeat(450)).length,
      MAX_DEALS_INTENT_QUERY_LEN
    );

    assert.equal(
      buildDealsShoppingIntentHref(''),
      DEALS_SHOPPING_INTENT_ANCHOR_HREF
    );
    assert.equal(
      buildDealsShoppingIntentHref(undefined),
      '/watchlist#shopping-intent'
    );
  });

  it('builds 3 localized presets per locale that round-trip through /watchlist handoff AND server intent parser', () => {
    for (const locale of LOCALES) {
      const presets = buildDealsShoppingIntentPresets(locale);
      assert.equal(presets.length, 3, `${locale} must expose 3 presets`);

      for (const preset of presets) {
        assert.ok(preset.label.length >= 6);
        assert.ok(preset.query.length >= 10);
        assert.ok(
          preset.href.startsWith('/watchlist?intent='),
          `${locale}/${preset.key} href must target /watchlist?intent=`
        );
        assert.ok(
          preset.href.endsWith(DEALS_SHOPPING_INTENT_ANCHOR),
          `${locale}/${preset.key} href must include ${DEALS_SHOPPING_INTENT_ANCHOR}`
        );
        assert.equal(/[\u2013\u2014]/.test(preset.label), false);
        assert.equal(/[\u2013\u2014]/.test(preset.query), false);
        assert.equal(/\/10\b|thang 10/i.test(preset.label), false);
        assert.equal(/\/10\b|thang 10/i.test(preset.query), false);

        // Round-trip through Watchlist handoff query parser
        const parsedUrl = new URL(preset.href, 'https://rate.vn');
        const handoff = parseWatchlistIntentHandoffParams(parsedUrl.search);
        assert.ok(
          handoff,
          `${locale}/${preset.key} must parse cleanly in Watchlist`
        );
        assert.equal(handoff.query, preset.query);

        // Verify server Shopping Intent parser extracts structured criteria
        const parsedIntent = parseShoppingIntent(preset.query, locale);
        assert.ok(
          parsedIntent.criteria.categorySlug !== null,
          `${locale}/${preset.key} must extract a canonical categorySlug`
        );
        assert.ok(
          parsedIntent.criteria.maxPriceVnd !== null &&
            parsedIntent.criteria.maxPriceVnd > 0,
          `${locale}/${preset.key} must extract maxPriceVnd`
        );
        assert.equal(
          parsedIntent.criteria.trustedMerchantsOnly,
          true,
          `${locale}/${preset.key} must set trustedMerchantsOnly`
        );
        assert.equal(
          parsedIntent.criteria.genuineDealsOnly,
          true,
          `${locale}/${preset.key} must set genuineDealsOnly`
        );
      }

      // Spot-check expected category mapping for all 3 presets
      assert.equal(
        parseShoppingIntent(presets[0]!.query, locale).criteria.categorySlug,
        'laptops'
      );
      assert.equal(
        parseShoppingIntent(presets[0]!.query, locale).criteria.minRamGb,
        32
      );
      assert.equal(
        parseShoppingIntent(presets[1]!.query, locale).criteria.categorySlug,
        'smartphones'
      );
      assert.equal(
        parseShoppingIntent(presets[1]!.query, locale).criteria.minStorageGb,
        256
      );
      assert.equal(
        parseShoppingIntent(presets[2]!.query, locale).criteria.categorySlug,
        'air-purifiers'
      );
    }
  });

  it('renders identical quick-launch strip on DealFinderSsrFacade and DealFinderWorkspace across vi, en, cs', () => {
    for (const locale of LOCALES) {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(DealFinderSsrFacade, {
          products: SAMPLE_PRODUCTS,
        })
      );
      const liveHtml = renderWithIntl(
        locale,
        React.createElement(DealFinderWorkspace, {
          products: SAMPLE_PRODUCTS,
        })
      );

      for (const [label, html] of [
        ['facade', facadeHtml],
        ['workspace', liveHtml],
      ] as const) {
        assert.ok(
          html.includes('data-testid="deals-shopping-intent-strip"'),
          `${locale} ${label} must render quick-launch strip`
        );
        assert.ok(
          html.includes('data-testid="deals-shopping-intent-custom-cta"'),
          `${locale} ${label} must render custom CTA`
        );
        assert.ok(
          html.includes('href="/watchlist#shopping-intent"'),
          `${locale} ${label} custom CTA must point to /watchlist#shopping-intent`
        );
        for (const key of [
          'laptop_32gb',
          'flagship_phone',
          'quiet_air_purifier',
        ] as const) {
          assert.ok(
            html.includes(`data-testid="deals-shopping-intent-preset-${key}"`),
            `${locale} ${label} must render preset ${key}`
          );
        }
        assert.equal(/[\u2013\u2014]/.test(html), false);
      }
    }
  });

  it('keeps deals-intent-presets pure Server-Component safe with zero client imports or CSS modules', () => {
    const helperSrc = readFileSync(
      join(webSrcDir, 'components/deals/deals-intent-presets.ts'),
      'utf8'
    );
    assert.equal(/^\s*['"]use client['"]/m.test(helperSrc), false);
    assert.equal(/\.module\.css/.test(helperSrc), false);
    assert.equal(/shopping-intent-store/.test(helperSrc), false);
    assert.equal(/[\u2013\u2014]/.test(helperSrc), false);
  });
});
