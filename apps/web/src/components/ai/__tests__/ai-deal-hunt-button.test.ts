import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AiDealHuntButton from '../AiDealHuntButton';
import { parseWatchlistIntentHandoffParams } from '@/components/assistant/assistant-intent-handoff';
import { AI_DEAL_HUNT_WATCHLIST_HASH } from '@/lib/ai-deal-hunt-bridge';

function extractHrefFromHtml(html: string): string {
  const match = html.match(/href="([^"]+)"/);
  assert.ok(match && match[1], 'expected anchor href in rendered HTML');
  return match[1].replace(/&amp;/g, '&');
}

describe('AiDealHuntButton', () => {
  it('renders accessible vi and en SSR links with min-h-[44px] touch target and round-trip href', () => {
    const viHtml = renderToStaticMarkup(
      React.createElement(AiDealHuntButton, {
        productName: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        lowestVerifiedPrice: 29_990_000,
        currency: 'VND',
        locale: 'vi',
        testId: 'pdv-ai-deal-hunt-btn',
      })
    );
    assert.match(viHtml, /data-testid="pdv-ai-deal-hunt-btn"/);
    assert.match(viHtml, /min-h-\[44px\]/);
    assert.match(viHtml, /Nhờ AI săn deal tương tự/);
    assert.match(
      viHtml,
      /aria-label="Nhờ AI săn deal tương tự: iPhone 16 Pro Max 256GB"/
    );
    assert.ok(
      viHtml.includes('href="/img/icons.svg?v=4#rate-icon-starFill"'),
      'AiDealHuntButton (vi) must use unboxed starFill sprite symbol'
    );
    assert.equal(
      viHtml.includes('#rate-icon-star"'),
      false,
      'AiDealHuntButton (vi) must not use boxed rate-icon-star tile'
    );
    assert.doesNotMatch(viHtml, /[\u2013\u2014]/);
    assert.doesNotMatch(viHtml, /\/\s?10(?![\d])/);

    const viHref = extractHrefFromHtml(viHtml);
    assert.ok(viHref.endsWith(AI_DEAL_HUNT_WATCHLIST_HASH));
    const parsedVi = parseWatchlistIntentHandoffParams(
      viHref.slice('/watchlist'.length, -AI_DEAL_HUNT_WATCHLIST_HASH.length)
    );
    assert.ok(parsedVi);
    assert.equal(parsedVi.edited, true);
    assert.equal(parsedVi.criteria?.categorySlug, 'smartphones');
    assert.equal(parsedVi.criteria?.maxPriceVnd, 28_500_000);
    assert.equal(parsedVi.criteria?.trustedMerchantsOnly, true);
    assert.equal(parsedVi.criteria?.genuineDealsOnly, true);

    const enHtml = renderToStaticMarkup(
      React.createElement(AiDealHuntButton, {
        compareNames: ['MacBook Air M4', 'ThinkPad X1 Carbon'],
        categorySlug: 'laptops',
        lowestVerifiedPrice: 26_000_000,
        currency: 'VND',
        locale: 'en',
        compact: true,
        testId: 'compare-ai-deal-hunt-btn',
      })
    );
    assert.match(enHtml, /data-testid="compare-ai-deal-hunt-btn"/);
    assert.match(enHtml, /min-h-\[44px\]/);
    assert.match(enHtml, /AI Deal Hunt/);
    assert.match(
      enHtml,
      /aria-label="AI Hunt Similar Deals: MacBook Air M4, ThinkPad X1 Carbon"/
    );
    assert.ok(
      enHtml.includes('href="/img/icons.svg?v=4#rate-icon-starFill"'),
      'AiDealHuntButton (en) must use unboxed starFill sprite symbol'
    );
    assert.equal(
      enHtml.includes('#rate-icon-star"'),
      false,
      'AiDealHuntButton (en) must not use boxed rate-icon-star tile'
    );
    assert.doesNotMatch(enHtml, /[\u2013\u2014]/);
    assert.doesNotMatch(enHtml, /\/\s?10(?![\d])/);

    const enHref = extractHrefFromHtml(enHtml);
    const parsedEn = parseWatchlistIntentHandoffParams(
      enHref.slice('/watchlist'.length, -AI_DEAL_HUNT_WATCHLIST_HASH.length)
    );
    assert.ok(parsedEn);
    assert.equal(parsedEn.criteria?.categorySlug, 'laptops');
    assert.equal(parsedEn.criteria?.maxPriceVnd, 24_700_000);
  });

  it('omits maxPrice when no valid price exists and returns empty for PCT or non-retail categories', () => {
    const noPriceHtml = renderToStaticMarkup(
      React.createElement(AiDealHuntButton, {
        productName: 'Sony WH-1000XM5',
        categorySlug: 'earbuds',
        lowestVerifiedPrice: 0,
        currency: 'VND',
        locale: 'en',
      })
    );
    const href = extractHrefFromHtml(noPriceHtml);
    assert.doesNotMatch(href, /maxPrice=/);
    assert.ok(href.endsWith(AI_DEAL_HUNT_WATCHLIST_HASH));

    assert.equal(
      renderToStaticMarkup(
        React.createElement(AiDealHuntButton, {
          productName: 'Bank Savings',
          categorySlug: 'bank-savings',
          lowestVerifiedPrice: 6.2,
          currency: 'PCT',
          locale: 'vi',
        })
      ),
      ''
    );

    assert.equal(
      renderToStaticMarkup(
        React.createElement(AiDealHuntButton, {
          productName: 'Pho Thin',
          categorySlug: 'restaurants',
          lowestVerifiedPrice: 80_000,
          currency: 'VND',
          locale: 'vi',
        })
      ),
      ''
    );
  });
});
