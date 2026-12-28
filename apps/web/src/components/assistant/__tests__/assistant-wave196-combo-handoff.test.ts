import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { AssistantActionCard } from '../AssistantActionCard';
import {
  extractAssistantPageContext,
  getAssistantQuickPrompts,
  parseVersusSlugLabels,
} from '../assistant-context';
import AssistantSidebar, {
  resolveAssistantCitedComboCartHref,
  resolveAssistantCitedVersusHref,
  type AssistantCitedCatalogItem,
} from '../AssistantSidebar';

const WEB_ROOT = join(__dirname, '..', '..', '..', '..');
const MESSAGES = {
  vi: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/vi.json'), 'utf8')),
  en: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/en.json'), 'utf8')),
};
const FIXED_NOW_MS = Date.parse('2026-12-28T07:00:00.000Z');
const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?:\.0)?(?![\d/])|\bout of 10\b|\bthang 10\b/i;

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        messages: MESSAGES[locale],
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      node
    )
  );
}

const SAMPLE_CARD_DATA = {
  slug: 'apple-iphone-16',
  name: 'Apple iPhone 16',
  categorySlug: 'smartphones',
  href: '/smartphones/apple-iphone-16',
  canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-16',
  buyerRating5: 4.5,
  reviewCount: 120,
  expertScore10: 8.6,
  isAutomatedBenchmark: false,
  lowestPriceVnd: 20_990_000,
  currency: 'VND' as const,
  dealBadge: null,
  observedAtIso: '2026-12-28T06:00:00.000Z',
  inspectHref:
    '/inspect?q=https%3A%2F%2Frate.vn%2Fsmartphones%2Fapple-iphone-16',
};

function makeCitedItem(
  slug: string,
  categorySlug: AssistantCitedCatalogItem['categorySlug'],
  name = slug,
  variantKey?: string
): AssistantCitedCatalogItem {
  return {
    slug,
    name,
    categorySlug,
    categoryPath: `/${categorySlug}`,
    href: variantKey
      ? `/${categorySlug}/${slug}?v=${encodeURIComponent(variantKey)}`
      : `/${categorySlug}/${slug}`,
    ...(variantKey ? { variantKey } : {}),
  };
}

describe('Wave 196: resolveAssistantCitedVersusHref uses slugs= fallback', () => {
  it('emits slugs= (never ids=) for variant-pinned and -vs- fallback URLs', () => {
    const pinned = resolveAssistantCitedVersusHref([
      makeCitedItem('iphone-17-pro', 'smartphones', 'iPhone 17 Pro', '512gb'),
      makeCitedItem('galaxy-s25-ultra', 'smartphones', 'Galaxy S25 Ultra'),
    ]);
    assert.ok(pinned);
    assert.ok(pinned.href.includes('slugs='));
    assert.equal(pinned.href.includes('ids='), false);
    assert.equal(
      pinned.href,
      '/compare?cat=smartphones&slugs=iphone-17-pro%40512gb%2Cgalaxy-s25-ultra'
    );

    const dashVs = resolveAssistantCitedVersusHref([
      makeCitedItem('special-vs-edition', 'smartphones', 'Special Edition'),
      makeCitedItem('iphone-16-pro', 'smartphones', 'iPhone 16 Pro'),
    ]);
    assert.ok(dashVs);
    assert.ok(dashVs.href.includes('slugs='));
    assert.equal(dashVs.href.includes('ids='), false);
    assert.equal(
      dashVs.href,
      '/compare?cat=smartphones&slugs=special-vs-edition%2Ciphone-16-pro'
    );
  });
});

describe('Wave 196: resolveAssistantCitedComboCartHref', () => {
  it('returns /watchlist?items=... for 2 to 5 distinct eligible retail items across categories', () => {
    const twoItems = resolveAssistantCitedComboCartHref([
      makeCitedItem('apple-iphone-16', 'smartphones'),
      makeCitedItem('macbook-air-m4', 'laptops'),
    ]);
    assert.equal(twoItems, '/watchlist?items=apple-iphone-16,macbook-air-m4');

    const fiveItems = resolveAssistantCitedComboCartHref([
      makeCitedItem('p1', 'smartphones'),
      makeCitedItem('p2', 'laptops'),
      makeCitedItem('p3', 'earbuds'),
      makeCitedItem('p4', 'tablets'),
      makeCitedItem('p5', 'smartwatches'),
      makeCitedItem('p6', 'monitors'),
    ]);
    assert.equal(fiveItems, '/watchlist?items=p1,p2,p3,p4,p5');
  });

  it('excludes place/org, bank-savings, and credit-cards categories and deduplicates variants', () => {
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('pizza-4ps', 'restaurants'),
        makeCitedItem('vietcombank', 'banks'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('vcb-saving-12m', 'bank-savings'),
        makeCitedItem('bidv-saving-6m', 'bank-savings'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16', 'smartphones'),
        makeCitedItem('vcb-saving-12m', 'bank-savings'),
        makeCitedItem('visa-platinum', 'credit-cards'),
        makeCitedItem('airpods-pro-2', 'earbuds'),
      ]),
      '/watchlist?items=iphone-16,airpods-pro-2'
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16', 'smartphones'),
        makeCitedItem('pizza-4ps', 'restaurants'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16', 'smartphones', 'iPhone 16 128GB', '128gb'),
        makeCitedItem('iphone-16', 'smartphones', 'iPhone 16 256GB', '256gb'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16@512gb', 'smartphones'),
        makeCitedItem('iphone-16', 'smartphones'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16', 'smartphones', 'iPhone 16 128GB', '128gb'),
        makeCitedItem('iphone-16', 'smartphones', 'iPhone 16 256GB', '256gb'),
        makeCitedItem('pizza-4ps', 'restaurants'),
        makeCitedItem('airpods-pro-2', 'earbuds'),
      ]),
      '/watchlist?items=iphone-16,airpods-pro-2'
    );
  });

  it('skips invalid combo tokens before enforcing the 5-item cap', () => {
    const overlongSlug = `a${'b'.repeat(130)}`;
    const result = resolveAssistantCitedComboCartHref([
      makeCitedItem(overlongSlug, 'smartphones'),
      makeCitedItem('p1', 'smartphones'),
      makeCitedItem('p2', 'laptops'),
      makeCitedItem('p3', 'earbuds'),
      makeCitedItem('p4', 'tablets'),
      makeCitedItem('p5', 'smartwatches'),
    ]);
    assert.equal(result, '/watchlist?items=p1,p2,p3,p4,p5');
  });

  it('returns null for fewer than 2 items or malformed inputs', () => {
    assert.equal(resolveAssistantCitedComboCartHref([]), null);
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('iphone-16', 'smartphones'),
      ]),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref(
        'not-an-array' as unknown as AssistantCitedCatalogItem[]
      ),
      null
    );
    assert.equal(
      resolveAssistantCitedComboCartHref([
        makeCitedItem('../evil', 'smartphones'),
        makeCitedItem('__proto__', 'smartphones'),
      ]),
      null
    );
  });
});

describe('Wave 196: AssistantActionCard optimizeComboHref guard', () => {
  it('renders optimize combo chip for valid /watchlist?items=... hrefs with localized default and custom labels', () => {
    const enDefault = renderWithIntl(
      'en',
      React.createElement(AssistantActionCard, {
        data: SAMPLE_CARD_DATA,
        locale: 'en',
        nowMs: FIXED_NOW_MS,
        compareSelected: false,
        compareLimitAlert: false,
        compareAriaLabel: 'Compare',
        compareTitle: 'Compare',
        compareVisibleLabel: 'Compare',
        onCompareClick: () => {},
        canWatchPrice: false,
        watched: false,
        watchPending: false,
        watchAriaLabel: 'Watch',
        watchTitle: 'Watch',
        watchVisibleLabel: 'Watch',
        onWatchClick: () => {},
        optimizeComboHref: '/watchlist?items=apple-iphone-16,airpods-pro-2',
      })
    );
    assert.ok(
      enDefault.includes('data-testid="assistant-citation-optimize-combo-link"')
    );
    assert.ok(
      enDefault.includes(
        'href="/watchlist?items=apple-iphone-16,airpods-pro-2"'
      )
    );
    assert.ok(enDefault.includes('Optimize Combo Cart'));

    const viCustom = renderWithIntl(
      'vi',
      React.createElement(AssistantActionCard, {
        data: SAMPLE_CARD_DATA,
        locale: 'vi',
        nowMs: FIXED_NOW_MS,
        compareSelected: false,
        compareLimitAlert: false,
        compareAriaLabel: 'So sánh',
        compareTitle: 'So sánh',
        compareVisibleLabel: 'So sánh',
        onCompareClick: () => {},
        canWatchPrice: false,
        watched: false,
        watchPending: false,
        watchAriaLabel: 'Theo dõi',
        watchTitle: 'Theo dõi',
        watchVisibleLabel: 'Theo dõi',
        onWatchClick: () => {},
        optimizeComboHref: '/watchlist?items=a,b,c',
        optimizeComboLabel: 'Tối ưu giỏ combo (3 món)',
      })
    );
    assert.ok(viCustom.includes('Tối ưu giỏ combo (3 món)'));
    assert.equal(EM_OR_EN_DASH_RE.test(viCustom), false);
    assert.equal(TEN_POINT_RE.test(viCustom), false);
  });

  it('rejects external, malformed, single-item, duplicate, oversized, and param-injected combo hrefs', () => {
    const badHrefs = [
      'https://evil.example/watchlist?items=a,b',
      'https://rate.vn/watchlist?items=a,b',
      '//evil.example/watchlist?items=a,b',
      'javascript:alert(1)',
      '/watchlist?intent=phone',
      '/watchlist?items=',
      '/watchlist?items=only-one',
      '/watchlist?items=dup,dup',
      '/watchlist?items=a,b,c,d,e,f',
      '/watchlist?items=../admin,phone',
      '/watchlist?items=a,b&extra=1',
      '/watchlist?items=a,b&items=c,d',
      '/watchlist?items=a,b#frag',
      '/watchlist?items=a\\b,c',
      '/watchlist?items=a\u0000,b',
      '/compare?cat=smartphones&slugs=a,b',
    ];
    for (const badHref of badHrefs) {
      const html = renderWithIntl(
        'en',
        React.createElement(AssistantActionCard, {
          data: SAMPLE_CARD_DATA,
          locale: 'en',
          nowMs: FIXED_NOW_MS,
          compareSelected: false,
          compareLimitAlert: false,
          compareAriaLabel: 'Compare',
          compareTitle: 'Compare',
          compareVisibleLabel: 'Compare',
          onCompareClick: () => {},
          canWatchPrice: false,
          watched: false,
          watchPending: false,
          watchAriaLabel: 'Watch',
          watchTitle: 'Watch',
          watchVisibleLabel: 'Watch',
          onWatchClick: () => {},
          optimizeComboHref: badHref,
        })
      );
      assert.equal(
        html.includes('data-testid="assistant-citation-optimize-combo-link"'),
        false,
        `expected rejection for ${badHref}`
      );
    }
  });
});

describe('Wave 196: AssistantSidebar combo cart CTA SSR integration', () => {
  it('renders assistant-citation-combo-cart-link for 2+ eligible cited retail items in vi and en', () => {
    const content =
      'Pair [Apple iPhone 16](/smartphones/apple-iphone-16) with [AirPods Pro 2](/earbuds/airpods-pro-2) and [MacBook Air M4](/laptops/macbook-air-m4).';
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialContext: { pageType: 'home', locale, pathname: '/' },
          initialMessages: [{ id: 'm1', role: 'assistant', content }],
          nowMs: FIXED_NOW_MS,
        })
      );
      assert.ok(
        html.includes('data-testid="assistant-citation-combo-cart-link"')
      );
      assert.ok(
        html.includes(
          'href="/watchlist?items=apple-iphone-16,airpods-pro-2,macbook-air-m4"'
        )
      );
      assert.ok(
        locale === 'en'
          ? html.includes('Optimize Combo Cart (3)')
          : html.includes('Tối ưu giỏ combo (3)')
      );
      assert.equal(EM_OR_EN_DASH_RE.test(html), false);
      assert.equal(TEN_POINT_RE.test(html), false);
    }
  });

  it('hides assistant-citation-combo-cart-link for single item, variants of 1 item, or non-retail citations', () => {
    const single = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: { pageType: 'home', locale: 'en', pathname: '/' },
        initialMessages: [
          {
            id: 'm1',
            role: 'assistant',
            content: 'Check [Apple iPhone 16](/smartphones/apple-iphone-16).',
          },
        ],
        nowMs: FIXED_NOW_MS,
      })
    );
    assert.equal(
      single.includes('data-testid="assistant-citation-combo-cart-link"'),
      false
    );

    const sameBaseVariants = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: { pageType: 'home', locale: 'en', pathname: '/' },
        initialMessages: [
          {
            id: 'm2',
            role: 'assistant',
            content:
              'Pick [iPhone 16 128GB](/smartphones/apple-iphone-16?v=128gb) or [iPhone 16 256GB](/smartphones/apple-iphone-16?v=256gb).',
          },
        ],
        nowMs: FIXED_NOW_MS,
      })
    );
    assert.equal(
      sameBaseVariants.includes(
        'data-testid="assistant-citation-combo-cart-link"'
      ),
      false
    );
  });
});

describe('Wave 196: combo quick prompts & colliding versus label guard', () => {
  it('adds bounded bilingual multi-store combo prompts for /watchlist and /deals', () => {
    for (const locale of ['vi', 'en'] as const) {
      for (const path of [
        `/${locale}/watchlist`,
        `/${locale}/deals`,
        `/${locale}/deals?cat=smartphones`,
      ]) {
        const [pathname, search] = path.split('?');
        const ctx = extractAssistantPageContext({
          pathname,
          search: search ? `?${search}` : '',
          locale,
        });
        const prompts = getAssistantQuickPrompts(ctx);
        assert.equal(prompts.length, 3);
        const hasCombo = prompts.some((p) => /combo/i.test(p));
        assert.equal(hasCombo, true, `expected combo prompt for ${path}`);
        for (const prompt of prompts) {
          assert.ok(prompt.length > 0 && prompt.length <= 140);
          assert.equal(EM_OR_EN_DASH_RE.test(prompt), false);
          assert.equal(TEN_POINT_RE.test(prompt), false);
        }
      }
    }
  });

  it('preserves distinguishing suffixes when 36-char truncation would collide', () => {
    const yearPair = parseVersusSlugLabels(
      'asus-rog-strix-scar-18-gaming-laptop-2025-vs-asus-rog-strix-scar-18-gaming-laptop-2026'
    );
    assert.ok(yearPair);
    assert.notEqual(yearPair[0].toLowerCase(), yearPair[1].toLowerCase());
    assert.ok(yearPair[0].length <= 36);
    assert.ok(yearPair[1].length <= 36);
    assert.ok(yearPair[0].includes('2025'));
    assert.ok(yearPair[1].includes('2026'));

    const midPair = parseVersusSlugLabels(
      'samsung-galaxy-tab-s10-ultra-wifi-256gb-graphite-vs-samsung-galaxy-tab-s10-ultra-5g-256gb-graphite'
    );
    assert.ok(midPair);
    assert.notEqual(midPair[0].toLowerCase(), midPair[1].toLowerCase());
    assert.ok(midPair[0].length <= 36);
    assert.ok(midPair[1].length <= 36);
    assert.ok(midPair[0].includes('WiFi'));
    assert.ok(midPair[1].includes('5G'));

    for (const locale of ['vi', 'en'] as const) {
      const prompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/compare/asus-rog-strix-scar-18-gaming-laptop-2025-vs-asus-rog-strix-scar-18-gaming-laptop-2026`,
          locale,
        })
      );
      assert.ok(prompts[0].includes('2025') && prompts[0].includes('2026'));
      assert.ok(prompts[0].length <= 140);
      assert.equal(EM_OR_EN_DASH_RE.test(prompts[0]), false);
      assert.equal(TEN_POINT_RE.test(prompts[0]), false);
    }
  });

  it('falls back to generic comparison prompts when colliding slugs cannot be disambiguated', () => {
    assert.equal(parseVersusSlugLabels('iphone-16-vs-iphone_16'), null);
    assert.equal(
      parseVersusSlugLabels(
        'asus-rog-strix-scar-18-gaming-laptop-edition-alpha-beta-gamma-delta-epsilon-vs-asus-rog-strix-scar-18-gaming-laptop-edition-one-two-three-four-five-six'
      ),
      null
    );

    const genericEn = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
    });
    const fallbackEn = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare/iphone-16-vs-iphone_16',
      slug: 'iphone-16-vs-iphone_16',
    });
    assert.deepEqual(fallbackEn, genericEn);
  });
});
