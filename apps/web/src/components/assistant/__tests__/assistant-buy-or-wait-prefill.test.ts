import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  ASSISTANT_BUY_OR_WAIT_CACHE_MAX_ENTRIES,
  ASSISTANT_BUY_OR_WAIT_CACHE_TTL_MS,
  buildBuyOrWaitCacheKey,
  clearBuyOrWaitCacheForTests,
  extractAssistantActionCardData,
  extractRateRetailSlug,
  extractRateRetailSlugFromCard,
  extractRateRetailSlugsFromText,
  getAssistantActionCardCopy,
  getCachedBuyOrWait,
  isRetailBuyOrWaitCategorySlug,
  parseBuyOrWaitEnvelope,
  resolveBuyOrWaitConfidenceBandLabel,
  resolveBuyOrWaitVerdictPresentation,
  setCachedBuyOrWait,
  type AssistantBuyOrWaitData,
} from '../assistant-action-cards';
import { AssistantActionCard } from '../AssistantActionCard';
import {
  extractAssistantPageContext,
  getAssistantContextLabel,
  getAssistantQuickPrompts,
  toAssistantRequestPageContext,
} from '../assistant-context';
import AssistantSidebar, {
  applyBuyOrWaitWatchTarget,
  isBuyOrWaitTargetWatched,
  resolveBuyOrWaitMasterSlug,
} from '../AssistantSidebar';
import {
  getWatchlist,
  removeWatchlistItem,
  upsertWatchlistItem,
} from '../../watchlist/watchlist-store';
import LazyAssistantHost, {
  MAX_ASSISTANT_PREFILL_PROMPT_LEN,
  consumeAssistantPendingPrompt,
  getAssistantOpenSnapshot,
  openAssistant,
  openAssistantWithPrompt,
  peekAssistantPendingPrompt,
  resetAssistantStoreForTests,
  sanitizeAssistantPrefillPrompt,
  subscribeAssistantOpen,
  subscribeAssistantPrompt,
} from '../LazyAssistantHost';
import {
  AssistantPageContextSchema,
  sanitizePageContext,
} from '@/server/rate/assistant-dosclaw';

const WEB_ROOT = join(__dirname, '..', '..', '..', '..');
const MESSAGES = {
  vi: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/vi.json'), 'utf8')),
  en: JSON.parse(readFileSync(join(WEB_ROOT, 'locales/en.json'), 'utf8')),
};
const FIXED_NOW_MS = Date.parse('2026-12-28T05:00:00.000Z');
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

function withAssistantEnv(value: string | undefined, fn: () => void): void {
  const prev = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  if (value === undefined) {
    delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  } else {
    process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = value;
  }
  try {
    fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prev;
    }
  }
}

describe('LazyAssistantHost openAssistantWithPrompt queue/drain/sanitization', () => {
  it('sanitizes control chars, lone surrogates, and bounds length safely', () => {
    assert.equal(sanitizeAssistantPrefillPrompt(null), null);
    assert.equal(sanitizeAssistantPrefillPrompt(42), null);
    assert.equal(sanitizeAssistantPrefillPrompt('   \u0000\u0007  '), null);

    const cleaned = sanitizeAssistantPrefillPrompt(
      '  Check\u0000\u0007 price\r\nfor iPhone\uD800 16 Pro\uDFFF  '
    );
    assert.equal(cleaned, 'Check price\nfor iPhone 16 Pro');

    const withTrailingHighSurrogate = `${'a'.repeat(MAX_ASSISTANT_PREFILL_PROMPT_LEN - 1)}\uD83D\uDE00tail`;
    const bounded = sanitizeAssistantPrefillPrompt(withTrailingHighSurrogate);
    assert.ok(bounded);
    assert.equal(bounded.length, MAX_ASSISTANT_PREFILL_PROMPT_LEN - 1);
    assert.equal(/[\uD800-\uDBFF]$/.test(bounded), false);
  });

  it('queues/drains prompts without opening when disabled and preserves openAssistant()', () => {
    resetAssistantStoreForTests();
    withAssistantEnv('false', () => {
      assert.equal(openAssistantWithPrompt('Hello DOS Claw'), false);
      assert.equal(getAssistantOpenSnapshot(), false);
      assert.equal(peekAssistantPendingPrompt(), null);
      assert.equal(
        renderWithIntl('vi', React.createElement(LazyAssistantHost)),
        ''
      );
    });

    resetAssistantStoreForTests();
    withAssistantEnv('true', () => {
      assert.equal(
        renderWithIntl('en', React.createElement(LazyAssistantHost)),
        ''
      );

      let openEvents = 0;
      let promptEvents = 0;
      const unsubOpen = subscribeAssistantOpen(() => {
        openEvents += 1;
      });
      const unsubPromptBad = subscribeAssistantPrompt(() => {
        throw new Error('subscriber fault');
      });
      const unsubPrompt = subscribeAssistantPrompt(() => {
        promptEvents += 1;
      });

      openAssistant();
      assert.equal(getAssistantOpenSnapshot(), true);
      assert.equal(openEvents, 1);
      assert.equal(peekAssistantPendingPrompt(), null);

      assert.equal(
        openAssistantWithPrompt('Should I buy iPhone 16 Pro now?'),
        true
      );
      assert.equal(getAssistantOpenSnapshot(), true);
      assert.equal(openEvents, 1);
      assert.equal(promptEvents, 1);
      assert.equal(
        peekAssistantPendingPrompt(),
        'Should I buy iPhone 16 Pro now?'
      );
      assert.equal(
        consumeAssistantPendingPrompt(),
        'Should I buy iPhone 16 Pro now?'
      );
      assert.equal(consumeAssistantPendingPrompt(), null);

      // Opening with whitespace/control chars opens sidebar without queuing empty prompt.
      resetAssistantStoreForTests();
      assert.equal(openAssistantWithPrompt('  \u0000  '), false);
      assert.equal(getAssistantOpenSnapshot(), true);
      assert.equal(peekAssistantPendingPrompt(), null);

      unsubOpen();
      unsubPromptBad();
      unsubPrompt();
    });
    resetAssistantStoreForTests();
  });
});

describe('watchlist and mcp context extraction + Buy-or-Wait quick prompts', () => {
  it('recognizes /watchlist and /mcp with BFF schema parity', () => {
    const watchlistCtx = extractAssistantPageContext({
      pathname: '/vi/watchlist',
      search: '?cat=smartphones',
      locale: 'vi',
    });
    assert.equal(watchlistCtx.pageType, 'watchlist');
    assert.equal(watchlistCtx.category, 'smartphones');
    assert.equal(watchlistCtx.pathname, '/watchlist');
    assert.equal(getAssistantContextLabel(watchlistCtx), 'smartphones');

    const mcpCtx = extractAssistantPageContext({
      pathname: '/en/mcp',
      locale: 'en',
    });
    assert.equal(mcpCtx.pageType, 'mcp');
    assert.equal(mcpCtx.pathname, '/mcp');
    assert.equal(getAssistantContextLabel(mcpCtx), 'MCP & AI Agent');

    for (const ctx of [watchlistCtx, mcpCtx]) {
      const parsed = AssistantPageContextSchema.safeParse(ctx);
      assert.equal(
        parsed.success,
        true,
        `AssistantPageContextSchema must accept ${ctx.pageType}`
      );
      if (parsed.success) {
        assert.equal(sanitizePageContext(parsed.data).pageType, ctx.pageType);
      }
    }
  });

  it('trims oversized brands filters cleanly via toAssistantRequestPageContext to satisfy AssistantPageContextSchema', () => {
    const manyBrands = [
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Google Pixel',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Sony Xperia',
      'Oppo',
      'Vivo',
      'Asus ROG',
      'Lenovo',
      'Nokia',
      'Meizu',
      'Nubia',
      'Sharp',
      'BlackBerry',
      'Tecno',
      'Infinix',
    ].join(',');
    assert.ok(manyBrands.length > 120);

    const rawCtx = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: `?brands=${encodeURIComponent(manyBrands)}`,
      locale: 'en',
    });
    assert.ok((rawCtx.filters?.brands?.length ?? 0) > 120);
    assert.equal(AssistantPageContextSchema.safeParse(rawCtx).success, false);

    const requestCtx = toAssistantRequestPageContext(rawCtx);
    const parsed = AssistantPageContextSchema.safeParse(requestCtx);
    assert.equal(parsed.success, true);
    assert.ok((requestCtx.filters?.brands?.length ?? 0) <= 120);
  });

  it('preserves 81-120 char brands filters in sanitizePageContext without mid-brand truncation', () => {
    const brandsList = [
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Google Pixel',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Sony Xperia',
      'Oppo',
      'Vivo',
      'Asus ROG',
    ].join(',');
    assert.ok(
      brandsList.length >= 81 && brandsList.length <= 120,
      `len=${brandsList.length}`
    );

    const parsed = AssistantPageContextSchema.safeParse({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      filters: {
        brands: brandsList,
        q: 'a'.repeat(100),
      },
    });
    assert.equal(parsed.success, true);
    if (!parsed.success) return;

    const sanitized = sanitizePageContext(parsed.data);
    assert.equal(sanitized.filters?.brands, brandsList);
    assert.equal((sanitized.filters?.q as string | undefined)?.length, 80);

    // Direct call with >120-char brands trims cleanly on a comma boundary.
    const over120 = `${brandsList},Lenovo,Nokia,Meizu,Nubia`;
    assert.ok(over120.length > 120);
    const trimmed = sanitizePageContext({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      filters: { brands: over120 },
    });
    const keptBrands = String(trimmed.filters?.brands ?? '');
    assert.ok(keptBrands.length > 80 && keptBrands.length <= 120);
    const allowedSet = new Set(over120.split(','));
    for (const token of keptBrands.split(',')) {
      assert.ok(allowedSet.has(token), `unexpected truncated brand: ${token}`);
    }
  });

  it('preserves 81-120 char ids and slugs filters and trims overflow at comma boundaries', () => {
    const idsList = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ].join(',');
    assert.ok(
      idsList.length >= 81 && idsList.length <= 120,
      `idsLen=${idsList.length}`
    );

    const twoSlugs = [
      'samsung-galaxy-s25-ultra-512gb-titanium-black',
      'apple-iphone-16-pro-max-512gb-desert-titanium',
    ].join(',');
    assert.ok(
      twoSlugs.length >= 81 && twoSlugs.length <= 120,
      `slugsLen=${twoSlugs.length}`
    );

    const parsed = AssistantPageContextSchema.safeParse({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      filters: {
        ids: idsList,
        slugs: twoSlugs,
        q: 'q'.repeat(100),
        sort: 's'.repeat(100),
      },
    });
    assert.equal(parsed.success, true);
    if (!parsed.success) return;

    const sanitized = sanitizePageContext(parsed.data);
    assert.equal(sanitized.filters?.ids, idsList);
    assert.equal(sanitized.filters?.slugs, twoSlugs);
    assert.equal((sanitized.filters?.q as string | undefined)?.length, 80);
    assert.equal((sanitized.filters?.sort as string | undefined)?.length, 80);

    // Direct call with >120-char (<=320-char) slugs drops the overflowing third slug cleanly.
    const threeSlugs = `${twoSlugs},google-pixel-9-pro-xl-256gb-obsidian-unlocked`;
    assert.ok(threeSlugs.length > 120 && threeSlugs.length <= 320);

    const fourIds = `${idsList},44444444-4444-4444-8444-444444444444`;
    assert.ok(fourIds.length > 120 && fourIds.length <= 320);

    const trimmed = sanitizePageContext({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      filters: {
        ids: fourIds,
        slugs: threeSlugs,
      },
    });
    assert.equal(trimmed.filters?.ids, idsList);
    assert.equal(trimmed.filters?.slugs, twoSlugs);

    // Mixed-case keys route through the same comma-safe 120-char cap.
    const mixedCase = sanitizePageContext({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      filters: {
        IDs: fourIds,
        Slugs: threeSlugs,
        q: 'q'.repeat(100),
        sort: 's'.repeat(100),
      },
    });
    assert.equal(mixedCase.filters?.IDs, idsList);
    assert.equal(mixedCase.filters?.Slugs, twoSlugs);
    assert.equal((mixedCase.filters?.q as string | undefined)?.length, 80);
    assert.equal((mixedCase.filters?.sort as string | undefined)?.length, 80);
  });

  it('preserves 81-120 char items filters and drops overflow at comma boundaries', () => {
    const twoItems = [
      'midea-kj300gvn-air-purifier-white-edition',
      'electrolux-eum0930ad-vn-mini-fridge-silver',
    ].join(',');
    assert.ok(
      twoItems.length >= 81 && twoItems.length <= 120,
      `itemsLen=${twoItems.length}`
    );

    const parsed = AssistantPageContextSchema.safeParse({
      pageType: 'watchlist',
      locale: 'en',
      pathname: '/watchlist',
      filters: {
        items: twoItems,
        q: 'q'.repeat(100),
      },
    });
    assert.equal(parsed.success, true);
    if (!parsed.success) return;

    const sanitized = sanitizePageContext(parsed.data);
    assert.equal(sanitized.filters?.items, twoItems);
    assert.equal((sanitized.filters?.q as string | undefined)?.length, 80);

    const threeItems = `${twoItems},samsung-galaxy-s25-ultra-512gb-titanium`;
    assert.ok(threeItems.length > 120 && threeItems.length <= 320);

    const trimmed = sanitizePageContext({
      pageType: 'watchlist',
      locale: 'en',
      pathname: '/watchlist',
      filters: { items: threeItems },
    });
    assert.equal(trimmed.filters?.items, twoItems);

    const mixedCase = sanitizePageContext({
      pageType: 'watchlist',
      locale: 'en',
      pathname: '/watchlist',
      filters: { Items: threeItems },
    });
    assert.equal(mixedCase.filters?.Items, twoItems);
  });

  it('provides Buy-or-Wait timing quick prompts for pdv, deals, compare, and watchlist', () => {
    const pageTypes = ['pdv', 'deals', 'compare', 'watchlist', 'mcp'] as const;
    for (const locale of ['vi', 'en'] as const) {
      for (const pageType of pageTypes) {
        const prompts = getAssistantQuickPrompts({
          pageType,
          locale,
          pathname: `/${pageType}`,
          ...(pageType === 'pdv' ? { title: 'iPhone 16 Pro' } : {}),
          ...(pageType === 'deals' ? { category: 'laptops' } : {}),
          ...(pageType === 'compare'
            ? {
                traySlugs: ['iphone-16', 'galaxy-s25'],
                category: 'smartphones',
              }
            : {}),
        });
        assert.equal(prompts.length, 3);
        const joined = prompts.join(' ');
        if (pageType !== 'mcp') {
          assert.match(
            joined,
            locale === 'vi' ? /mua.*chờ|chờ giảm/i : /buy.*wait|wait for/i,
            `Expected Buy-or-Wait prompt for ${pageType}/${locale}: ${joined}`
          );
        }
        for (const p of prompts) {
          if (pageType === 'watchlist') {
            assert.doesNotMatch(
              p,
              locale === 'vi'
                ? /trong danh sách theo dõi|danh sách của tôi/i
                : /\bwatched items\b|\bmy list\b/i,
              `Watchlist prompt must not assume watched slugs are attached: ${p}`
            );
          }
          assert.equal(EM_OR_EN_DASH_RE.test(p), false, `dash in: ${p}`);
          assert.equal(TEN_POINT_RE.test(p), false, `/10 in: ${p}`);
          assert.equal(p.includes('Rate.vn'), false, `Rate.vn in: ${p}`);
        }
      }
    }
  });
});

describe('retail slug extraction, Buy-or-Wait envelope parser, and cache', () => {
  it('extracts canonical Rate retail slugs and rejects non-retail or unsafe inputs', () => {
    assert.equal(
      extractRateRetailSlug('/smartphones/iphone-16-pro'),
      'iphone-16-pro'
    );
    assert.equal(
      extractRateRetailSlug('/en/laptops/macbook-air-m3?v=256gb'),
      'macbook-air-m3'
    );
    assert.equal(
      extractRateRetailSlug('https://rate.vn/vi/earbuds/airpods-pro-2'),
      'airpods-pro-2'
    );
    assert.equal(
      extractRateRetailSlug('https://www.rate.vn/smartphones/nokia-8.1'),
      'nokia-8.1'
    );

    const rejected: unknown[] = [
      null,
      undefined,
      '',
      'javascript:alert(1)',
      'http://rate.vn/smartphones/iphone-16-pro',
      'https://evil.example/smartphones/iphone-16-pro',
      'https://user:pass@rate.vn/smartphones/iphone-16-pro',
      'https://rate.vn:8443/smartphones/iphone-16-pro',
      '//rate.vn/smartphones/iphone-16-pro',
      '/smartphones/../secret',
      '/smartphones/iphone-16-pro\u0000',
      '/smartphones/iphone-16-pro\uD800',
      '/smartphones/%E0%A4%A',
      '/bank-savings/vcb-12m',
      '/credit-cards/hsbc-cashback',
      '/restaurants/pho-thin',
      '/banks/vietcombank',
      '/smartphones',
      '/smartphones/a/b',
    ];
    for (const bad of rejected) {
      assert.equal(
        extractRateRetailSlug(bad),
        null,
        `Should reject: ${String(bad)}`
      );
    }

    assert.equal(isRetailBuyOrWaitCategorySlug('smartphones'), true);
    assert.equal(isRetailBuyOrWaitCategorySlug('bank-savings'), false);
    assert.equal(isRetailBuyOrWaitCategorySlug('restaurants'), false);

    const vndCard = extractAssistantActionCardData({
      slug: 'galaxy-s25',
      categorySlug: 'smartphones',
      currency: 'VND',
    });
    assert.equal(extractRateRetailSlugFromCard(vndCard), 'galaxy-s25');

    const pctCard = extractAssistantActionCardData({
      slug: 'vcb-12m',
      categorySlug: 'bank-savings',
      currency: 'PCT',
    });
    assert.equal(extractRateRetailSlugFromCard(pctCard), null);

    const slugs = extractRateRetailSlugsFromText(
      'Check https://rate.vn/smartphones/iphone-16-pro, /laptops/thinkpad-x1, and /bank-savings/vcb-12m or https://rate.vn/smartphones/iphone-16-pro.'
    );
    assert.deepEqual(slugs, ['iphone-16-pro', 'thinkpad-x1']);
  });

  it('validates Buy-or-Wait envelopes strictly and normalizes dashes', () => {
    const valid = parseBuyOrWaitEnvelope(
      {
        ok: true,
        data: {
          slug: 'iphone-16-pro',
          locale: 'en',
          currency: 'VND',
          verdict: 'wait_for_drop',
          dataStatus: 'ok',
          insufficientData: false,
          confidence: 78.4,
          confidenceBand: 'high',
          suggestedTargetPriceVnd: 23_990_000,
          reasons: ['Price sits 12% above 30-day floor \u2014 wait for sale.'],
          signals: {
            lowestInStockPriceVnd: 26_490_000,
            percentile90d: 82.2,
          },
          observedAt: '2026-12-28T04:00:00Z',
        },
      },
      'iphone-16-pro',
      'en'
    );
    assert.ok(valid);
    assert.equal(valid.slug, 'iphone-16-pro');
    assert.equal(valid.verdict, 'wait_for_drop');
    assert.equal(valid.confidence, 78);
    assert.equal(valid.confidenceBand, 'high');
    assert.equal(valid.suggestedTargetPriceVnd, 23_990_000);
    assert.equal(valid.lowestInStockPriceVnd, 26_490_000);
    assert.equal(valid.percentile90d, 82);
    assert.equal(EM_OR_EN_DASH_RE.test(valid.reasons[0]!), false);
    assert.equal(valid.observedAtIso, '2026-12-28T04:00:00.000Z');

    // Rejects mismatched slug, bad ok, invalid verdict/confidence/band
    assert.equal(
      parseBuyOrWaitEnvelope({ ok: false, data: {} }, 'iphone-16-pro'),
      null
    );
    assert.equal(
      parseBuyOrWaitEnvelope(
        {
          ok: true,
          data: {
            slug: 'other-phone',
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 80,
            confidenceBand: 'high',
          },
        },
        'iphone-16-pro'
      ),
      null
    );
    assert.equal(
      parseBuyOrWaitEnvelope({
        ok: true,
        data: {
          slug: 'iphone-16-pro',
          currency: 'VND',
          verdict: 'buy_tomorrow',
          confidence: 80,
          confidenceBand: 'high',
        },
      }),
      null
    );
    assert.equal(
      parseBuyOrWaitEnvelope({
        ok: true,
        data: {
          slug: 'iphone-16-pro',
          currency: 'VND',
          verdict: 'buy_now',
          confidence: 140,
          confidenceBand: 'high',
        },
      }),
      null
    );
    assert.equal(
      parseBuyOrWaitEnvelope({
        ok: true,
        data: {
          slug: '__proto__',
          currency: 'VND',
          verdict: 'buy_now',
          confidence: 50,
          confidenceBand: 'medium',
        },
      }),
      null
    );

    // Rejects non-VND currencies such as PCT
    assert.equal(
      parseBuyOrWaitEnvelope({
        ok: true,
        data: {
          slug: 'vcb-12m',
          currency: 'PCT',
          verdict: 'buy_now',
          confidence: 70,
          confidenceBand: 'medium',
        },
      }),
      null
    );

    // Nulls suggestedTargetPriceVnd when insufficientData is true (flag or dataStatus)
    for (const extra of [
      { insufficientData: true, dataStatus: 'ok' },
      { insufficientData: false, dataStatus: 'insufficient_data' },
    ] as const) {
      const insufficient = parseBuyOrWaitEnvelope(
        {
          ok: true,
          data: {
            slug: 'iphone-16-pro',
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 35,
            confidenceBand: 'low',
            suggestedTargetPriceVnd: 23_990_000,
            ...extra,
          },
        },
        'iphone-16-pro',
        'en'
      );
      assert.ok(insufficient);
      assert.equal(insufficient.insufficientData, true);
      assert.equal(insufficient.suggestedTargetPriceVnd, null);
    }
  });

  it('caches Buy-or-Wait entries keyed by slug:locale with TTL and LRU cap', () => {
    clearBuyOrWaitCacheForTests();
    assert.equal(
      buildBuyOrWaitCacheKey('iPhone-16-Pro', 'vi'),
      'iphone-16-pro:vi'
    );
    const makeSample = (
      slug: string,
      locale: 'vi' | 'en'
    ): AssistantBuyOrWaitData => ({
      slug,
      locale,
      currency: 'VND',
      verdict: 'buy_now',
      insufficientData: false,
      confidence: 85,
      confidenceBand: 'high',
      suggestedTargetPriceVnd: 20_000_000,
      lowestInStockPriceVnd: 20_500_000,
      percentile90d: 10,
      reasons: [],
      observedAtIso: null,
    });

    const viData = makeSample('iphone-16-pro', 'vi');
    const enData = makeSample('iphone-16-pro', 'en');
    setCachedBuyOrWait('iphone-16-pro', 'vi', viData, FIXED_NOW_MS);
    setCachedBuyOrWait('iphone-16-pro', 'en', enData, FIXED_NOW_MS);
    assert.equal(
      getCachedBuyOrWait('iphone-16-pro', 'vi', FIXED_NOW_MS + 1000)?.locale,
      'vi'
    );
    assert.equal(
      getCachedBuyOrWait('iphone-16-pro', 'en', FIXED_NOW_MS + 1000)?.locale,
      'en'
    );
    assert.equal(
      getCachedBuyOrWait(
        'iphone-16-pro',
        'vi',
        FIXED_NOW_MS + ASSISTANT_BUY_OR_WAIT_CACHE_TTL_MS
      ),
      null
    );

    clearBuyOrWaitCacheForTests();
    for (let i = 0; i < ASSISTANT_BUY_OR_WAIT_CACHE_MAX_ENTRIES + 5; i += 1) {
      setCachedBuyOrWait(
        `item-${i}`,
        'vi',
        makeSample(`item-${i}`, 'vi'),
        FIXED_NOW_MS
      );
    }
    assert.equal(getCachedBuyOrWait('item-0', 'vi', FIXED_NOW_MS), null);
    assert.ok(
      getCachedBuyOrWait(
        `item-${ASSISTANT_BUY_OR_WAIT_CACHE_MAX_ENTRIES + 4}`,
        'vi',
        FIXED_NOW_MS
      )
    );
    clearBuyOrWaitCacheForTests();
  });
});

describe('AssistantActionCard inline Buy-or-Wait rendering and hygiene', () => {
  it('renders trigger, verdicts, confidence, target price, and watch CTA in vi/en', () => {
    const cardData = extractAssistantActionCardData({
      slug: 'iphone-16-pro',
      name: 'iPhone 16 Pro',
      categorySlug: 'smartphones',
      href: '/smartphones/iphone-16-pro',
      buyerRating: 4.8,
      reviewCount: 240,
      expertScore10: 9.2,
      lowestPrice: 26_490_000,
    })!;

    for (const locale of ['vi', 'en'] as const) {
      const triggerHtml = renderWithIntl(
        locale,
        React.createElement(AssistantActionCard, {
          data: cardData,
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
          canCheckBuyOrWait: true,
          onCheckBuyOrWait: () => {},
        })
      );
      assert.match(triggerHtml, /data-testid="assistant-bow-trigger-btn"/);

      const bowData: AssistantBuyOrWaitData = {
        slug: 'iphone-16-pro',
        locale,
        currency: 'VND',
        verdict: 'buy_now',
        insufficientData: false,
        confidence: 88,
        confidenceBand: 'high',
        suggestedTargetPriceVnd: 25_000_000,
        lowestInStockPriceVnd: 26_490_000,
        percentile90d: 8,
        reasons: ['Near 90-day low with verified stores.'],
        observedAtIso: '2026-12-28T04:30:00.000Z',
      };
      const bowHtml = renderWithIntl(
        locale,
        React.createElement(AssistantActionCard, {
          data: cardData,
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
          canCheckBuyOrWait: true,
          buyOrWaitData: bowData,
          buyOrWaitWatched: false,
          buyOrWaitWatchError: false,
          onCheckBuyOrWait: () => {},
          onDismissBuyOrWait: () => {},
          onBuyOrWaitWatch: () => {},
        })
      );
      assert.match(bowHtml, /data-testid="assistant-bow-card"/);
      assert.match(bowHtml, /data-verdict="buy_now"/);
      assert.match(bowHtml, /data-testid="assistant-bow-verdict"/);
      assert.match(bowHtml, /data-testid="assistant-bow-confidence"/);
      assert.match(bowHtml, /88%/);
      assert.match(bowHtml, /data-testid="assistant-bow-target-price"/);
      assert.match(bowHtml, /data-testid="assistant-bow-watch-btn"/);
      assert.equal(TEN_POINT_RE.test(bowHtml), false);
      assert.equal(EM_OR_EN_DASH_RE.test(bowHtml), false);

      assert.ok(
        resolveBuyOrWaitVerdictPresentation(bowData, locale).tone === 'good'
      );
      assert.ok(resolveBuyOrWaitConfidenceBandLabel('high', locale).length > 0);

      // Insufficient-data cards hide target price, watch CTA, and raw actionable data-verdict.
      const insufficientBowData: AssistantBuyOrWaitData = {
        ...bowData,
        verdict: 'buy_now',
        insufficientData: true,
        confidence: 30,
        confidenceBand: 'low',
        suggestedTargetPriceVnd: 25_000_000,
      };
      const insufficientHtml = renderWithIntl(
        locale,
        React.createElement(AssistantActionCard, {
          data: cardData,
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
          canCheckBuyOrWait: true,
          buyOrWaitData: insufficientBowData,
          buyOrWaitWatched: false,
          buyOrWaitWatchError: false,
          onCheckBuyOrWait: () => {},
          onDismissBuyOrWait: () => {},
          onBuyOrWaitWatch: () => {},
        })
      );
      assert.match(insufficientHtml, /data-verdict="insufficient_data"/);
      assert.doesNotMatch(insufficientHtml, /data-verdict="buy_now"/);
      assert.doesNotMatch(
        insufficientHtml,
        /data-testid="assistant-bow-target-price"/
      );
      assert.doesNotMatch(
        insufficientHtml,
        /data-testid="assistant-bow-watch-btn"/
      );
    }
  });

  it('integrates inline Buy-or-Wait card inside AssistantSidebar', () => {
    const bowData: AssistantBuyOrWaitData = {
      slug: 'galaxy-s25-ultra',
      locale: 'en',
      currency: 'VND',
      verdict: 'wait_for_drop',
      insufficientData: false,
      confidence: 71,
      confidenceBand: 'medium',
      suggestedTargetPriceVnd: 24_990_000,
      lowestInStockPriceVnd: 27_490_000,
      percentile90d: 76,
      reasons: ['Wait for the next genuine discount cycle.'],
      observedAtIso: '2026-12-28T04:15:00.000Z',
    };
    const html = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        nowMs: FIXED_NOW_MS,
        initialContext: {
          pageType: 'watchlist',
          pathname: '/watchlist',
          locale: 'en',
        },
        initialMessages: [
          {
            id: 'a-bow-1',
            role: 'assistant',
            content:
              'Check [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra)',
          },
        ],
        initialBuyOrWaitBySlug: {
          'galaxy-s25-ultra': bowData,
        },
      })
    );
    assert.match(html, /data-testid="assistant-bow-card"/);
    assert.match(html, /data-verdict="wait_for_drop"/);
    assert.match(html, /data-testid="assistant-bow-watch-btn"/);
    assert.equal(TEN_POINT_RE.test(html), false);
    assert.equal(EM_OR_EN_DASH_RE.test(html), false);
  });

  it('keeps vi/en Buy-or-Wait copy parity free of dashes, /10, and Rate.vn', () => {
    for (const locale of ['vi', 'en'] as const) {
      const copy = getAssistantActionCardCopy(locale);
      for (const [k, v] of Object.entries(copy)) {
        assert.equal(EM_OR_EN_DASH_RE.test(v), false, `${locale}.${k}: ${v}`);
        assert.equal(TEN_POINT_RE.test(v), false, `${locale}.${k}: ${v}`);
        assert.equal(v.includes('Rate.vn'), false, `${locale}.${k}: ${v}`);
      }
    }
  });

  it('preserves existing watchlist metadata and matches saved targetPrice exactly', () => {
    const bowData: AssistantBuyOrWaitData = {
      slug: 'galaxy-s25-ultra',
      locale: 'en',
      currency: 'VND',
      verdict: 'wait_for_drop',
      insufficientData: false,
      confidence: 75,
      confidenceBand: 'medium',
      suggestedTargetPriceVnd: 24_990_000,
      lowestInStockPriceVnd: 27_490_000,
      percentile90d: 76,
      reasons: [],
      observedAtIso: null,
    };

    assert.equal(
      isBuyOrWaitTargetWatched(
        bowData,
        new Map([['galaxy-s25-ultra', 22_000_000]])
      ),
      false
    );
    assert.equal(
      isBuyOrWaitTargetWatched(
        bowData,
        new Map([['galaxy-s25-ultra', 24_990_000]])
      ),
      true
    );

    const prevWindow = (globalThis as { window?: unknown }).window;
    const storage = new Map<string, string>();
    const mockWindow = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    (globalThis as { window?: unknown }).window = mockWindow;
    try {
      const originalAddedAt = '2026-11-01T00:00:00.000Z';
      upsertWatchlistItem({
        slug: 'galaxy-s25-ultra',
        name: 'Samsung Galaxy S25 Ultra',
        brand: 'Samsung',
        categoryPath: '/smartphones',
        thumbnail: 'https://rate.vn/images/s25.webp',
        priceWhenAdded: 29_990_000,
        targetPrice: 26_000_000,
        currency: 'VND',
        addedAt: originalAddedAt,
      });

      const res = applyBuyOrWaitWatchTarget(
        {
          name: 'Fallback Name',
          categorySlug: 'smartphones',
          lowestPriceVnd: 27_490_000,
          buyerRating5: 4.8,
          reviewCount: 210,
          expertScore10: 9.0,
          isAutomatedBenchmark: false,
        },
        bowData
      );
      assert.equal(res.ok, true);
      assert.equal(res.targetPrice, 24_990_000);

      const saved = getWatchlist().find(
        (entry) => entry.slug === 'galaxy-s25-ultra'
      );
      assert.ok(saved);
      assert.equal(saved.targetPrice, 24_990_000);
      assert.equal(saved.brand, 'Samsung');
      assert.equal(saved.thumbnail, 'https://rate.vn/images/s25.webp');
      assert.equal(saved.priceWhenAdded, 29_990_000);
      assert.equal(saved.addedAt, originalAddedAt);
      assert.equal(saved.name, 'Samsung Galaxy S25 Ultra');

      removeWatchlistItem('galaxy-s25-ultra');

      // Insufficient-data entries cannot match watched status or write a target.
      const insufficientBow: AssistantBuyOrWaitData = {
        ...bowData,
        insufficientData: true,
      };
      assert.equal(
        isBuyOrWaitTargetWatched(
          insufficientBow,
          new Map([['galaxy-s25-ultra', 24_990_000]])
        ),
        false
      );
      const blocked = applyBuyOrWaitWatchTarget(
        {
          name: 'Fallback Name',
          categorySlug: 'smartphones',
          lowestPriceVnd: 27_490_000,
          buyerRating5: 4.8,
          reviewCount: 210,
          expertScore10: 9.0,
          isAutomatedBenchmark: false,
        },
        insufficientBow
      );
      assert.deepEqual(blocked, { ok: false, targetPrice: null });
      assert.equal(
        getWatchlist().some((entry) => entry.slug === 'galaxy-s25-ultra'),
        false
      );
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it('resolves cited Item variant slugs strictly before fetching Buy-or-Wait advice', async () => {
    // Already-resolved slugs reuse the cached master slug with zero network calls.
    const cached = await resolveBuyOrWaitMasterSlug({
      slug: 'iphone-17-pro',
      categorySlug: 'smartphones',
      locale: 'en',
      knownResolvedSlug: 'iphone-17-pro-256gb',
      fetchImpl: async () => {
        throw new Error('should not fetch when knownResolvedSlug is present');
      },
    });
    assert.equal(cached, 'iphone-17-pro-256gb');

    // Unpinned Item slugs resolve their default variant master via /api/v1/rate/products/<slug>.
    let unpinnedUrl = '';
    const unpinned = await resolveBuyOrWaitMasterSlug({
      slug: 'iphone-17-pro',
      categorySlug: 'smartphones',
      locale: 'en',
      fetchImpl: async (input) => {
        unpinnedUrl = String(input);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              product: {
                slug: 'iphone-17-pro-256gb',
                entity_type: 'product',
              },
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      },
    });
    assert.equal(unpinnedUrl, '/api/v1/rate/products/iphone-17-pro?locale=en');
    assert.equal(unpinned, 'iphone-17-pro-256gb');

    // Variant citations resolve the exact master slug from /api/v1/rate/products/<slug>?v=<variant>.
    let seenUrl = '';
    const resolved = await resolveBuyOrWaitMasterSlug({
      slug: 'iphone-17-pro',
      categorySlug: 'smartphones',
      variantKey: '512gb',
      locale: 'vi',
      fetchImpl: async (input) => {
        seenUrl = String(input);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              selected_variant: '512gb',
              product: {
                slug: 'iphone-17-pro-512gb',
                entity_type: 'product',
              },
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      },
    });
    assert.equal(
      seenUrl,
      '/api/v1/rate/products/iphone-17-pro?locale=vi&v=512gb'
    );
    assert.equal(resolved, 'iphone-17-pro-512gb');

    // Mismatched variant response fails closed (never falls back to base slug).
    const mismatch = await resolveBuyOrWaitMasterSlug({
      slug: 'iphone-17-pro',
      categorySlug: 'smartphones',
      variantKey: '512gb',
      locale: 'en',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              selected_variant: '256gb',
              product: { slug: 'iphone-17-pro-256gb' },
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        ),
    });
    assert.equal(mismatch, null);
  });
});
