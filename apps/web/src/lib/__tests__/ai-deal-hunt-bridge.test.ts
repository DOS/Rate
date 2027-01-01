import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AI_DEAL_HUNT_WATCHLIST_HASH,
  MAX_AI_DEAL_HUNT_QUERY_LEN,
  buildAiDealHuntBridgeHref,
  buildAiDealHuntQuery,
  computeAiDealHuntMaxPriceVnd,
  getAiDealHuntCopy,
  isAiDealHuntCategorySupported,
  isAiDealHuntCurrencySupported,
  sanitizeAiDealHuntCategorySlug,
  sanitizeAiDealHuntQuery,
} from '../ai-deal-hunt-bridge';
import {
  extractAssistantPageContext,
  getAssistantQuickPrompts,
} from '@/components/assistant/assistant-context';
import { parseWatchlistIntentHandoffParams } from '@/components/assistant/assistant-intent-handoff';
import { HAS_CONTROL_CHAR_RE, HAS_LONE_SURROGATE_RE } from '../client-guards';

const here = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(here, '..', 'ai-deal-hunt-bridge.ts');

describe('ai-deal-hunt-bridge', () => {
  it('stays shell-safe with zero server/*, rate-domain-shell, or storage imports', () => {
    const src = readFileSync(bridgePath, 'utf8');
    assert.doesNotMatch(src, /from\s+['"](?:@\/)?server\//);
    assert.doesNotMatch(src, /from\s+['"]@\/lib\/rate-domain-shell['"]/);
    assert.doesNotMatch(
      src,
      /from\s+['"]@\/components\/watchlist\/shopping-intent-store['"]/
    );
    assert.doesNotMatch(src, /localStorage|sessionStorage/);
  });

  it('rounds suggested maxPrice cleanly ~5% below lowest verified VND price', () => {
    assert.equal(computeAiDealHuntMaxPriceVnd(29_990_000), 28_500_000);
    assert.equal(computeAiDealHuntMaxPriceVnd(15_000_000), 14_300_000);
    assert.equal(computeAiDealHuntMaxPriceVnd(5_000_000), 4_800_000);
    assert.equal(computeAiDealHuntMaxPriceVnd(500_000), 480_000);
    assert.equal(computeAiDealHuntMaxPriceVnd(50_000), 48_000);
    assert.equal(computeAiDealHuntMaxPriceVnd(1_000_000_000), 950_000_000);
    assert.equal(
      computeAiDealHuntMaxPriceVnd(20_000_000, { discountPct: 10 }),
      18_000_000
    );
    assert.equal(computeAiDealHuntMaxPriceVnd('12000000'), 11_400_000);
  });

  it('rejects 0, negative, null, PCT, non-VND, tiny, huge, and hostile price inputs', () => {
    const invalidPrices: unknown[] = [
      0,
      -5_000_000,
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1_000, // 5% below is 950 VND, below min 1,000 VND
      1_000_000_001,
      9e15,
      '',
      '0x10000',
      '100000\u0000',
      'abc',
      {},
    ];
    for (const value of invalidPrices) {
      assert.equal(
        computeAiDealHuntMaxPriceVnd(value),
        null,
        `expected null for price ${String(value)}`
      );
    }

    assert.equal(
      computeAiDealHuntMaxPriceVnd(20_000_000, { currency: 'PCT' }),
      null
    );
    assert.equal(
      computeAiDealHuntMaxPriceVnd(20_000_000, { currency: 'USD' }),
      null
    );
    assert.equal(isAiDealHuntCurrencySupported('VND'), true);
    assert.equal(isAiDealHuntCurrencySupported(undefined), true);
    assert.equal(isAiDealHuntCurrencySupported('PCT'), false);
    assert.equal(isAiDealHuntCurrencySupported('USD'), false);
  });

  it('validates category slugs and excludes non-retail places and organizations', () => {
    assert.equal(sanitizeAiDealHuntCategorySlug('smartphones'), 'smartphones');
    assert.equal(sanitizeAiDealHuntCategorySlug(' LAPTOPS '), 'laptops');
    assert.equal(sanitizeAiDealHuntCategorySlug('restaurants'), null);
    assert.equal(sanitizeAiDealHuntCategorySlug('banks'), null);
    assert.equal(sanitizeAiDealHuntCategorySlug('unknown-cat'), null);
    assert.equal(sanitizeAiDealHuntCategorySlug('__proto__'), null);

    assert.equal(isAiDealHuntCategorySupported('smartphones'), true);
    assert.equal(isAiDealHuntCategorySupported(undefined), true);
    assert.equal(isAiDealHuntCategorySupported('restaurants'), false);
    assert.equal(isAiDealHuntCategorySupported('banks'), false);
    assert.equal(isAiDealHuntCategorySupported('chains'), false);
  });

  it('strips control chars, lone surrogates, dashes, /10 ratings, and slices UTF-16 safely <= 300 chars', () => {
    const hostile =
      `Bad\u0000\u0007\nName\u2014Here\u2013Now 9/10 \uD800` +
      'a'.repeat(280) +
      '🔥'.repeat(20);
    const cleaned = sanitizeAiDealHuntQuery(hostile);
    assert.ok(cleaned.length <= MAX_AI_DEAL_HUNT_QUERY_LEN);
    assert.equal(HAS_CONTROL_CHAR_RE.test(cleaned), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleaned), false);
    assert.doesNotMatch(cleaned, /[\u2013\u2014]/);
    assert.doesNotMatch(cleaned, /\/\s?10(?![\d])/);

    const exactBoundary = 'a'.repeat(MAX_AI_DEAL_HUNT_QUERY_LEN - 1) + '🔥';
    const sliced = sanitizeAiDealHuntQuery(exactBoundary);
    assert.equal(sliced.length, MAX_AI_DEAL_HUNT_QUERY_LEN - 1);
    assert.equal(HAS_LONE_SURROGATE_RE.test(sliced), false);
  });

  it('round-trips single product and compare hrefs cleanly through parseWatchlistIntentHandoffParams', () => {
    for (const locale of ['vi', 'en'] as const) {
      const singleHref = buildAiDealHuntBridgeHref({
        productName: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple, Inc.',
        categorySlug: 'smartphones',
        lowestVerifiedPrice: 29_990_000,
        currency: 'VND',
        locale,
      });
      assert.ok(singleHref.startsWith('/watchlist?'));
      assert.ok(singleHref.endsWith(AI_DEAL_HUNT_WATCHLIST_HASH));

      const search = singleHref.slice(
        '/watchlist'.length,
        -AI_DEAL_HUNT_WATCHLIST_HASH.length
      );
      const parsed = parseWatchlistIntentHandoffParams(search);
      assert.ok(parsed);
      assert.equal(parsed.edited, true);
      assert.ok(parsed.query.includes('iPhone 16 Pro Max 256GB'));
      assert.ok(parsed.query.length <= MAX_AI_DEAL_HUNT_QUERY_LEN);
      assert.doesNotMatch(parsed.query, /[\u2013\u2014]/);
      assert.doesNotMatch(parsed.query, /\/\s?10(?![\d])/);
      assert.equal(parsed.criteria?.categorySlug, 'smartphones');
      assert.equal(parsed.criteria?.maxPriceVnd, 28_500_000);
      assert.equal(parsed.criteria?.trustedMerchantsOnly, true);
      assert.equal(parsed.criteria?.genuineDealsOnly, true);
      assert.deepEqual(parsed.criteria?.brands, ['Apple Inc.']);

      // Compare handoff without price omits maxPrice while preserving criteria.
      const compareHref = buildAiDealHuntBridgeHref({
        compareNames: [
          'MacBook Air M4',
          'ThinkPad X1 Carbon',
          'Zenbook 14 OLED',
        ],
        categorySlug: 'laptops',
        lowestVerifiedPrice: null,
        currency: 'VND',
        locale,
      });
      const compareSearch = compareHref.slice(
        '/watchlist'.length,
        -AI_DEAL_HUNT_WATCHLIST_HASH.length
      );
      const parsedCompare = parseWatchlistIntentHandoffParams(compareSearch);
      assert.ok(parsedCompare);
      assert.equal(parsedCompare.edited, true);
      assert.equal(parsedCompare.criteria?.categorySlug, 'laptops');
      assert.equal(parsedCompare.criteria?.maxPriceVnd, null);
      assert.equal(parsedCompare.criteria?.trustedMerchantsOnly, true);
      assert.equal(parsedCompare.criteria?.genuineDealsOnly, true);
      assert.match(parsedCompare.query, /MacBook Air M4/);
      assert.match(parsedCompare.query, /\(\+1\)/);
    }

    // Explicit invalid maxPrice or PCT currency omits maxPrice cleanly.
    const pctHref = buildAiDealHuntBridgeHref({
      productName: 'Savings Plan',
      categorySlug: 'bank-savings',
      lowestVerifiedPrice: 6.5,
      currency: 'PCT',
      locale: 'en',
    });
    assert.doesNotMatch(pctHref, /maxPrice=/);

    const copyVi = getAiDealHuntCopy('vi');
    const copyEn = getAiDealHuntCopy('en');
    assert.match(copyVi.buttonLabel, /AI săn deal/i);
    assert.match(copyEn.buttonLabel, /AI Hunt Similar Deals/i);
    assert.match(
      buildAiDealHuntQuery({ productName: '', locale: 'vi' }),
      /sản phẩm này/i
    );
  });

  it('interpolates sanitized entity title, category, and compare count in getAssistantQuickPrompts', () => {
    const pdvVi = extractAssistantPageContext({
      pathname: '/smartphones/iphone-16-pro-max',
      heading: 'iPhone 16 Pro Max',
      locale: 'vi',
    });
    const pdvViPrompts = getAssistantQuickPrompts(pdvVi);
    assert.equal(pdvViPrompts.length, 3);
    assert.match(pdvViPrompts[0], /giá/i);
    assert.match(pdvViPrompts[0], /iPhone 16 Pro Max/);
    assert.match(pdvViPrompts[1], /iPhone 16 Pro Max/);
    assert.match(pdvViPrompts[2], /iPhone 16 Pro Max/);

    const pdvEn = extractAssistantPageContext({
      pathname: '/en/smartphones/iphone-16-pro-max',
      heading: 'iPhone 16 Pro Max',
      locale: 'en',
    });
    const pdvEnPrompts = getAssistantQuickPrompts(pdvEn);
    assert.equal(pdvEnPrompts.length, 3);
    assert.match(pdvEnPrompts[0], /price/i);
    assert.match(pdvEnPrompts[0], /iPhone 16 Pro Max/);

    const compareEn = extractAssistantPageContext({
      pathname: '/en/compare',
      search: '?cat=laptops&ids=macbook-air-m4,thinkpad-x1,zenbook-14',
      locale: 'en',
    });
    const compareEnPrompts = getAssistantQuickPrompts(compareEn);
    assert.match(compareEnPrompts[0], /\b3\b/);
    assert.match(compareEnPrompts[2], /laptops/i);

    const compareVi = extractAssistantPageContext({
      pathname: '/compare',
      search: '?cat=smartphones',
      traySlugs: ['iphone-16-pro', 'galaxy-s25-ultra'],
      locale: 'vi',
    });
    const compareViPrompts = getAssistantQuickPrompts(compareVi);
    assert.match(compareViPrompts[0], /iPhone 16 Pro/);
    assert.match(compareViPrompts[0], /Galaxy S25 Ultra/);
    assert.match(compareViPrompts[2], /iPhone 16 Pro/);
    assert.match(compareViPrompts[2], /Galaxy S25 Ultra/);

    const compareViThree = extractAssistantPageContext({
      pathname: '/compare',
      search: '?cat=smartphones',
      traySlugs: ['iphone-16-pro', 'galaxy-s25-ultra', 'xiaomi-15-ultra'],
      locale: 'vi',
    });
    const compareViThreePrompts = getAssistantQuickPrompts(compareViThree);
    assert.match(compareViThreePrompts[0], /\b3\b/);
    assert.match(compareViThreePrompts[2], /điện thoại/i);

    const dealsVi = extractAssistantPageContext({
      pathname: '/deals',
      search: '?cat=laptops',
      locale: 'vi',
    });
    const dealsViPrompts = getAssistantQuickPrompts(dealsVi);
    assert.match(dealsViPrompts[0], /laptop/i);

    const dealsEn = extractAssistantPageContext({
      pathname: '/en/deals',
      search: '?cat=earbuds',
      locale: 'en',
    });
    const dealsEnPrompts = getAssistantQuickPrompts(dealsEn);
    assert.match(dealsEnPrompts[0], /earbuds/i);

    const merchantVi = extractAssistantPageContext({
      pathname: '/merchants/cellphones-official',
      heading: 'CellphoneS Official 9/10\u2014Top\u0000\uD800',
      locale: 'vi',
    });
    const merchantViPrompts = getAssistantQuickPrompts(merchantVi);
    assert.match(merchantViPrompts[0], /CellphoneS Official/);
    for (const p of merchantViPrompts) {
      assert.ok(p.length <= 140);
      assert.equal(HAS_CONTROL_CHAR_RE.test(p), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(p), false);
      assert.doesNotMatch(p, /[\u2013\u2014]/);
      assert.doesNotMatch(p, /\/\s?10(?![\d])/);
    }

    const merchantEn = extractAssistantPageContext({
      pathname: '/en/merchants/cellphones-official',
      heading: 'CellphoneS Official',
      locale: 'en',
    });
    assert.match(
      getAssistantQuickPrompts(merchantEn)[0],
      /CellphoneS Official/
    );
  });
});
