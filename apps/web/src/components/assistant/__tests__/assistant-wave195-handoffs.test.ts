import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { buildAiDealHuntBridgeHref } from '@/lib/ai-deal-hunt-bridge';
import type { AssistantBuyOrWaitData } from '../assistant-action-cards';
import { AssistantActionCard } from '../AssistantActionCard';
import {
  extractAssistantPageContext,
  getAssistantQuickPrompts,
  parseVersusSlugLabels,
} from '../assistant-context';
import AssistantSidebar, {
  buildCompareWithTrayAction,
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

function makeBowData(
  overrides: Partial<AssistantBuyOrWaitData> = {}
): AssistantBuyOrWaitData {
  return {
    slug: 'apple-iphone-16',
    locale: 'en',
    currency: 'VND',
    verdict: 'wait_for_drop',
    insufficientData: false,
    confidence: 82,
    confidenceBand: 'high',
    suggestedTargetPriceVnd: 18_500_000,
    lowestInStockPriceVnd: 20_990_000,
    percentile90d: 78,
    reasons: ['Price sits above the 90-day median.'],
    observedAtIso: '2026-12-28T06:00:00.000Z',
    ...overrides,
  };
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

describe('Wave 195: parseVersusSlugLabels and pair-aware compare quick prompts', () => {
  it('parses valid bounded -vs- slugs into safe human-readable labels', () => {
    assert.deepEqual(
      parseVersusSlugLabels('apple-iphone-16-vs-samsung-galaxy-s25'),
      ['Apple iPhone 16', 'Samsung Galaxy S25']
    );
    assert.deepEqual(parseVersusSlugLabels('lg-oled-c4-vs-samsung-qled-s90d'), [
      'LG OLED C4',
      'Samsung QLED S90D',
    ]);
    assert.deepEqual(
      parseVersusSlugLabels('iphone-16-pro-256gb-vs-galaxy-s25-ultra-512gb'),
      ['iPhone 16 Pro 256GB', 'Galaxy S25 Ultra 512GB']
    );
  });

  it('bounds overly long side labels cleanly', () => {
    const longA = 'super-ultra-flagship-edition-pro-max-titanium-2026';
    const longB = 'galaxy-fold-ultra-edition-collector-series-2026';
    const pair = parseVersusSlugLabels(`${longA}-vs-${longB}`);
    assert.ok(pair);
    assert.ok(pair[0].length <= 36);
    assert.ok(pair[1].length <= 36);
    assert.ok(pair[0].endsWith('...'));
    assert.ok(pair[1].endsWith('...'));
  });

  it('rejects malformed, ambiguous, self-compared, and unsafe versus slugs', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      42,
      '',
      'apple-iphone-16',
      'a-vs-b-vs-c',
      '-vs-samsung-galaxy-s25',
      'apple-iphone-16-vs-',
      'iphone-16-vs-iphone-16',
      '../evil-vs-galaxy-s25',
      'a..b-vs-galaxy-s25',
      '__proto__-vs-galaxy-s25',
      'iphone-16-vs-constructor',
      'iphone 16-vs-galaxy-s25',
      'iphone-16\u0000-vs-galaxy-s25',
      'iphone-16\uD800-vs-galaxy-s25',
      '<script>-vs-galaxy-s25',
      `${'a'.repeat(110)}-vs-${'b'.repeat(110)}`,
    ];
    for (const candidate of invalid) {
      assert.equal(
        parseVersusSlugLabels(candidate),
        null,
        `expected null for ${String(candidate)}`
      );
    }
  });

  it('produces bounded pair-aware quick prompts in both vi and en on /compare/[versus]', () => {
    for (const locale of ['vi', 'en'] as const) {
      const ctx = extractAssistantPageContext({
        pathname: `/${locale}/compare/apple-iphone-16-vs-samsung-galaxy-s25`,
        locale,
      });
      assert.equal(ctx.pageType, 'compare');
      assert.equal(ctx.slug, 'apple-iphone-16-vs-samsung-galaxy-s25');
      const prompts = getAssistantQuickPrompts(ctx);
      assert.equal(prompts.length, 3);
      for (const prompt of prompts) {
        assert.ok(prompt.length > 0 && prompt.length <= 140);
        assert.ok(prompt.includes('Apple iPhone 16'));
        assert.ok(prompt.includes('Samsung Galaxy S25'));
        assert.equal(EM_OR_EN_DASH_RE.test(prompt), false);
        assert.equal(TEN_POINT_RE.test(prompt), false);
      }
      assert.ok(prompts[1].includes('5-star') || prompts[1].includes('5 sao'));
    }

    // Non-device categories also use /compare/[versus] (neutral Vietnamese phrasing).
    const nonDeviceVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/compare/card-alpha-vs-card-beta',
        locale: 'vi',
      })
    );
    assert.ok(nonDeviceVi[0].includes('lựa chọn nào đáng tiền hơn'));
    assert.equal(nonDeviceVi[0].includes('máy nào'), false);
  });

  it('falls back safely when compare slug is malformed or unsafe', () => {
    const genericVi = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'vi',
      pathname: '/compare',
    });
    const malformedVi = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'vi',
      pathname: '/compare/a-vs-b-vs-c',
      slug: 'a-vs-b-vs-c',
    });
    assert.deepEqual(malformedVi, genericVi);

    const unsafeEn = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare/bad',
      slug: '<script>-vs-galaxy-s25',
    });
    const genericEn = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
    });
    assert.deepEqual(unsafeEn, genericEn);
  });
});

describe('Wave 195: AssistantActionCard AI Deal Hunt & Compare-with-Tray', () => {
  it('renders AI Deal Hunt IntentLink inside Buy-or-Wait card for wait_for_drop and avoid_inflated', () => {
    const href = buildAiDealHuntBridgeHref({
      productName: 'Apple iPhone 16',
      categorySlug: 'smartphones',
      currency: 'VND',
      maxPriceVnd: 18_500_000,
      locale: 'en',
    });
    for (const verdict of ['wait_for_drop', 'avoid_inflated'] as const) {
      for (const locale of ['vi', 'en'] as const) {
        const html = renderWithIntl(
          locale,
          React.createElement(AssistantActionCard, {
            data: SAMPLE_CARD_DATA,
            locale,
            nowMs: FIXED_NOW_MS,
            compareSelected: false,
            compareLimitAlert: false,
            compareAriaLabel: 'Compare',
            compareTitle: 'Compare',
            compareVisibleLabel: 'Compare',
            onCompareClick: () => {},
            canWatchPrice: true,
            watched: false,
            watchPending: false,
            watchAriaLabel: 'Watch',
            watchTitle: 'Watch',
            watchVisibleLabel: 'Watch',
            onWatchClick: () => {},
            buyOrWaitData: makeBowData({ verdict, locale }),
            dealHuntHref: href,
          })
        );
        assert.ok(html.includes('data-testid="assistant-bow-deal-hunt-link"'));
        assert.ok(html.includes('/watchlist?intent='));
        assert.ok(html.includes('edited=1'));
        assert.ok(html.includes('#shopping-intent'));
        assert.equal(EM_OR_EN_DASH_RE.test(html), false);
        assert.equal(TEN_POINT_RE.test(html), false);
      }
    }
  });

  it('hides AI Deal Hunt link for buy_now, good_price, insufficientData, or unsafe hrefs', () => {
    const validHref = buildAiDealHuntBridgeHref({
      productName: 'Apple iPhone 16',
      categorySlug: 'smartphones',
      currency: 'VND',
      maxPriceVnd: 18_500_000,
      locale: 'en',
    });

    const cases: Array<{
      readonly bow: AssistantBuyOrWaitData;
      readonly href: string | null;
    }> = [
      { bow: makeBowData({ verdict: 'buy_now' }), href: validHref },
      { bow: makeBowData({ verdict: 'good_price' }), href: validHref },
      {
        bow: makeBowData({ verdict: 'wait_for_drop', insufficientData: true }),
        href: validHref,
      },
      { bow: makeBowData({ verdict: 'wait_for_drop' }), href: null },
      {
        bow: makeBowData({ verdict: 'wait_for_drop' }),
        href: 'javascript:alert(1)',
      },
      {
        bow: makeBowData({ verdict: 'wait_for_drop' }),
        href: '//evil.example/watchlist?intent=x',
      },
      {
        bow: makeBowData({ verdict: 'avoid_inflated' }),
        href: '/watchlist#shopping-intent',
      },
    ];

    for (const c of cases) {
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
          buyOrWaitData: c.bow,
          dealHuntHref: c.href,
        })
      );
      assert.equal(
        html.includes('data-testid="assistant-bow-deal-hunt-link"'),
        false
      );
    }
  });

  it('renders safe Compare-with-Tray chip and rejects unsafe hrefs', () => {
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
        compareWithTrayHref: '/compare/apple-iphone-16-vs-samsung-galaxy-s25',
        compareWithTrayLabel: 'Compare with Tray (1)',
      })
    );
    assert.ok(
      html.includes('data-testid="assistant-citation-compare-tray-link"')
    );
    assert.ok(
      html.includes('href="/compare/apple-iphone-16-vs-samsung-galaxy-s25"')
    );
    assert.ok(html.includes('Compare with Tray (1)'));

    for (const badHref of [
      'javascript:alert(1)',
      '//evil.com/compare/a-vs-b',
      '/compare/../admin',
      '/other/path',
      '/compare/a\u0000-vs-b',
    ]) {
      const badHtml = renderWithIntl(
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
          compareWithTrayHref: badHref,
        })
      );
      assert.equal(
        badHtml.includes('data-testid="assistant-citation-compare-tray-link"'),
        false,
        `should reject ${badHref}`
      );
    }
  });
});

describe('Wave 195: buildCompareWithTrayAction', () => {
  it('returns null when tray has 0, only self, wrong category, unsafe slugs, or 4 other items', () => {
    assert.equal(
      buildCompareWithTrayAction({
        cardSlug: 'apple-iphone-16',
        categorySlug: 'smartphones',
        trayItems: [],
        locale: 'en',
      }),
      null
    );
    assert.equal(
      buildCompareWithTrayAction({
        cardSlug: 'apple-iphone-16',
        categorySlug: 'smartphones',
        trayItems: [{ slug: 'apple-iphone-16', categorySlug: 'smartphones' }],
        locale: 'en',
      }),
      null
    );
    assert.equal(
      buildCompareWithTrayAction({
        cardSlug: 'apple-iphone-16',
        categorySlug: 'smartphones',
        trayItems: [{ slug: 'macbook-air-m4', categorySlug: 'laptops' }],
        locale: 'en',
      }),
      null
    );
    assert.equal(
      buildCompareWithTrayAction({
        cardSlug: 'apple-iphone-16',
        categorySlug: 'smartphones',
        trayItems: [
          { slug: '../bad', categorySlug: 'smartphones' },
          { slug: 'javascript:alert(1)', categorySlug: 'smartphones' },
        ],
        locale: 'en',
      }),
      null
    );
    assert.equal(
      buildCompareWithTrayAction({
        cardSlug: 'apple-iphone-16',
        categorySlug: 'smartphones',
        trayItems: [
          { slug: 'p1', categorySlug: 'smartphones' },
          { slug: 'p2', categorySlug: 'smartphones' },
          { slug: 'p3', categorySlug: 'smartphones' },
          { slug: 'p4', categorySlug: 'smartphones' },
        ],
        locale: 'en',
      }),
      null
    );
  });

  it('generates canonical versus href for 1 other same-category item and multi-slug query for 2-3', () => {
    const oneOther = buildCompareWithTrayAction({
      cardSlug: 'samsung-galaxy-s25',
      categorySlug: 'smartphones',
      trayItems: [
        { slug: 'samsung-galaxy-s25', categorySlug: 'smartphones' },
        { slug: 'apple-iphone-16', categorySlug: 'smartphones' },
        { slug: 'apple-iphone-16', categorySlug: 'smartphones' },
        { slug: 'macbook-air-m4', categorySlug: 'laptops' },
      ],
      locale: 'en',
    });
    assert.ok(oneOther);
    assert.equal(oneOther.count, 1);
    assert.equal(
      oneOther.href,
      '/compare/apple-iphone-16-vs-samsung-galaxy-s25'
    );
    assert.equal(oneOther.label, 'Compare with Tray (1)');

    const threeOthersFromFullTrayWithSelf = buildCompareWithTrayAction({
      cardSlug: 'apple-iphone-16',
      categorySlug: 'smartphones',
      trayItems: [
        { slug: 'apple-iphone-16', categorySlug: 'smartphones' },
        { slug: 'samsung-galaxy-s25', categorySlug: 'smartphones' },
        { slug: 'xiaomi-15', categoryPath: '/smartphones' },
        { slug: 'pixel-9', categorySlug: 'smartphones' },
      ],
      locale: 'vi',
    });
    assert.ok(threeOthersFromFullTrayWithSelf);
    assert.equal(threeOthersFromFullTrayWithSelf.count, 3);
    assert.equal(
      threeOthersFromFullTrayWithSelf.href,
      '/compare?cat=smartphones&slugs=apple-iphone-16,samsung-galaxy-s25,xiaomi-15,pixel-9'
    );
    assert.equal(threeOthersFromFullTrayWithSelf.label, 'So sánh với khay (3)');

    const pinned = buildCompareWithTrayAction({
      cardSlug: 'apple-iphone-16@256gb',
      categorySlug: 'smartphones',
      trayItems: [
        { slug: 'apple-iphone-16', categorySlug: 'smartphones' },
        { slug: 'samsung-galaxy-s25', categorySlug: 'smartphones' },
      ],
      locale: 'en',
    });
    assert.ok(pinned);
    assert.equal(
      pinned.href,
      '/compare?cat=smartphones&slugs=apple-iphone-16%40256gb,samsung-galaxy-s25'
    );
  });
});

describe('Wave 195: AssistantSidebar SSR integration', () => {
  it('renders pair-aware quick prompts on /compare/[versus] context', () => {
    const ctx = extractAssistantPageContext({
      pathname: '/en/compare/apple-iphone-16-vs-samsung-galaxy-s25',
      locale: 'en',
    });
    const html = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: ctx,
        initialMessages: [],
        nowMs: FIXED_NOW_MS,
      })
    );
    assert.ok(html.includes('data-testid="assistant-quick-prompts"'));
    assert.ok(html.includes('Apple iPhone 16'));
    assert.ok(html.includes('Samsung Galaxy S25'));
    assert.equal(EM_OR_EN_DASH_RE.test(html), false);
    assert.equal(TEN_POINT_RE.test(html), false);
  });

  it('wires buildAiDealHuntBridgeHref into Buy-or-Wait cards inside AssistantSidebar', () => {
    const waitHtml = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: {
          pageType: 'home',
          locale: 'en',
          pathname: '/',
        },
        initialMessages: [
          {
            id: 'm1',
            role: 'assistant',
            content:
              'Check [Apple iPhone 16](/smartphones/apple-iphone-16) right now.',
          },
        ],
        initialBuyOrWaitBySlug: {
          'apple-iphone-16': makeBowData({
            slug: 'apple-iphone-16',
            locale: 'en',
            verdict: 'wait_for_drop',
            suggestedTargetPriceVnd: 18_500_000,
          }),
        },
        nowMs: FIXED_NOW_MS,
      })
    );
    assert.ok(waitHtml.includes('data-testid="assistant-bow-deal-hunt-link"'));
    assert.ok(waitHtml.includes('/watchlist?intent='));
    assert.ok(waitHtml.includes('cat=smartphones'));
    assert.ok(waitHtml.includes('maxPrice=18500000'));
    assert.ok(waitHtml.includes('#shopping-intent'));

    const buyNowHtml = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: {
          pageType: 'home',
          locale: 'en',
          pathname: '/',
        },
        initialMessages: [
          {
            id: 'm1',
            role: 'assistant',
            content:
              'Check [Apple iPhone 16](/smartphones/apple-iphone-16) right now.',
          },
        ],
        initialBuyOrWaitBySlug: {
          'apple-iphone-16': makeBowData({
            slug: 'apple-iphone-16',
            locale: 'en',
            verdict: 'buy_now',
            suggestedTargetPriceVnd: 18_500_000,
          }),
        },
        nowMs: FIXED_NOW_MS,
      })
    );
    assert.equal(
      buyNowHtml.includes('data-testid="assistant-bow-deal-hunt-link"'),
      false
    );
  });
});
