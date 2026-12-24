import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { pickClientMessages } from '@/lib/client-messages';
import MerchantDirectoryExplorer, {
  CURATED_HIGHLIGHTS_LIMIT,
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';
import { toPublicMerchantDirectoryPage } from '@/app/[locale]/merchants/page';
import type { MerchantSummary } from '@/lib/rate-domain';
import { MERCHANT_INITIAL_SSR_SIZE } from '@/lib/merchant-directory';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(testDir, '../../..');
const localesDir = join(testDir, '../../../../locales');
const explorerPath = join(
  webSrcDir,
  'components/merchants/MerchantDirectoryExplorer.tsx'
);
const explorerCssPath = join(
  webSrcDir,
  'components/merchants/MerchantDirectoryExplorer.module.css'
);
const merchantsPagePath = join(webSrcDir, 'app/[locale]/merchants/page.tsx');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-directory-cwv',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function readLocaleMessages(locale: 'vi' | 'en') {
  const raw = JSON.parse(
    readFileSync(join(localesDir, `${locale}.json`), 'utf8')
  ) as Record<string, unknown>;
  return pickClientMessages(raw, 'merchants');
}

function makeMerchant(
  index: number,
  overrides: Partial<MerchantDirectoryExplorerItem> = {}
): MerchantDirectoryExplorerItem {
  const platforms = ['shopee', 'lazada', 'tiki', 'tiktok'] as const;
  const platform = platforms[index % platforms.length]!;
  const id = `merchant-${String(index + 1).padStart(2, '0')}`;
  return {
    id,
    platform,
    platform_shop_id: `shop-${index + 1}`,
    name: `Official Store ${index + 1}`,
    slug: `official-store-${index + 1}`,
    url: `https://shopee.vn/official-store-${index + 1}`,
    logo_url: `https://cdn.rate.vn/logos/store-${index + 1}.webp`,
    is_official: true,
    rating_star: 4.8,
    follower_count: 25_000 - index * 500,
    location: 'Ho Chi Minh City',
    dosafe_risk_score: 8,
    dosafe_risk_known: true,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 96 - index,
    product_count: 120 - index * 2,
    min_price: 250_000,
    max_price: 2_500_000,
    review_risk_breakdown: {
      total_reviews: 80,
      authentic_count: 76,
      coin_spam_count: 2,
      seeding_fake_count: 2,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-12-01T00:00:00Z',
    activeFakeDiscountCount: 0,
    ...overrides,
  };
}

function renderDirectory(
  items: MerchantDirectoryExplorerItem[],
  options: {
    locale?: 'vi' | 'en';
    initialBrowseAll?: boolean;
    matched?: number;
  } = {}
): string {
  const locale = options.locale ?? 'vi';
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: readLocaleMessages(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(MerchantDirectoryExplorer, {
          initialPage: {
            items,
            matched: options.matched ?? items.length,
            offset: 0,
          },
          summary: {
            total: Math.max(items.length, 100),
            official: 60,
            safe: 80,
            avgTrust: 88,
            platformCounts: {
              shopee: 40,
              lazada: 30,
              tiki: 20,
              tiktok: 10,
            },
          },
          initialBrowseAll: options.initialBrowseAll,
        })
      )
    )
  );
}

interface ParsedMerchantCard {
  readonly id: string;
  readonly openTag: string;
  readonly classTokens: Set<string>;
  readonly html: string;
}

function extractMerchantCards(html: string): ParsedMerchantCard[] {
  const cardMatches: Array<{ index: number; id: string; openTag: string }> = [];
  for (const match of html.matchAll(/<div\b[^>]*>/g)) {
    const openTag = match[0];
    if (!openTag.includes('data-slot="card"')) continue;
    const idMatch = /\bdata-merchant-id="([^"]+)"/.exec(openTag);
    if (!idMatch?.[1]) continue;
    cardMatches.push({
      index: match.index ?? 0,
      id: idMatch[1],
      openTag,
    });
  }

  return cardMatches.map((entry, idx) => {
    const nextStart =
      idx + 1 < cardMatches.length ? cardMatches[idx + 1]!.index : html.length;
    const classMatch = /\bclass="([^"]*)"/.exec(entry.openTag);
    const tokens = new Set(
      (classMatch?.[1] ?? '').split(/\s+/).filter(Boolean)
    );
    return {
      id: entry.id,
      openTag: entry.openTag,
      classTokens: tokens,
      html: html.slice(entry.index, nextStart),
    };
  });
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

function collectAtRuleBlocks(css: string, pattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(pattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

function normalizeCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{:;,>])\s*/g, '$1')
    .trim();
}

describe('/merchants MerchantDirectoryExplorer CWV LCP priority and screen containment (DOS/Rate#3958)', () => {
  it('scopes MerchantDirectoryExplorer.module.css containment strictly inside @layer components and @media screen', () => {
    const rawCss = readFileSync(explorerCssPath, 'utf8');
    const uncommentedCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

    const layerBlocks = collectAtRuleBlocks(
      uncommentedCss,
      /@layer\s+components\s*\{/
    );
    assert.equal(
      layerBlocks.length,
      1,
      'MerchantDirectoryExplorer.module.css must wrap rules inside @layer components'
    );

    const screenBlocks = collectAtRuleBlocks(
      layerBlocks[0]!,
      /@media\s+screen\s*\{/
    );
    assert.ok(
      screenBlocks.length > 0,
      'MerchantDirectoryExplorer.module.css must declare @media screen containment inside @layer components'
    );

    // Stripping @media screen blocks must leave zero containment declarations
    // so @media print output is completely unaffected.
    let outsideScreenCss = uncommentedCss;
    for (const block of screenBlocks) {
      outsideScreenCss = outsideScreenCss.replace(block, '');
    }
    assert.doesNotMatch(
      outsideScreenCss,
      /\b(?:content-visibility|contain|contain-intrinsic-block-size|overflow-clip-margin)\s*:/,
      'Containment rules must live strictly inside @media screen (never apply to @media print)'
    );

    const normalizedScreen = normalizeCss(screenBlocks.join('\n'));
    const selectorMarker = '.merchantCardDeferred{';
    const selectorIdx = normalizedScreen.indexOf(selectorMarker);
    assert.ok(
      selectorIdx >= 0,
      '.merchantCardDeferred rule must be declared inside @media screen'
    );
    const deferredBody = extractBalancedBlock(
      normalizedScreen,
      selectorIdx + selectorMarker.length - 1
    );
    assert.ok(
      deferredBody.includes('content-visibility:auto;'),
      '.merchantCardDeferred must declare content-visibility: auto'
    );
    const fallbackIdx = deferredBody.indexOf(
      'contain-intrinsic-block-size:360px;'
    );
    const autoIdx = deferredBody.indexOf(
      'contain-intrinsic-block-size:auto 360px;'
    );
    assert.ok(
      fallbackIdx >= 0 && autoIdx > fallbackIdx,
      '.merchantCardDeferred must declare 360px fallback before auto 360px contain-intrinsic-block-size'
    );
    assert.ok(
      deferredBody.includes('overflow-clip-margin:6px'),
      '.merchantCardDeferred must declare overflow-clip-margin: 6px for focus rings'
    );

    // Must never target toolbar, dropdown, popover, or export menu selectors.
    assert.doesNotMatch(
      uncommentedCss,
      /(?:toolbar|filter|select|dropdown|popover|export|menu)/i,
      'MerchantDirectoryExplorer.module.css must never apply containment to filter toolbars, dropdowns, popovers, or export menus'
    );
  });

  it('wires loading="eager" for first 2 cards, single fetchPriority="high" for card 0, and lazy for the rest', () => {
    const items = Array.from({ length: 12 }, (_, idx) => makeMerchant(idx));

    for (const locale of ['vi', 'en'] as const) {
      for (const initialBrowseAll of [false, true] as const) {
        const html = renderDirectory(items, { locale, initialBrowseAll });
        const cards = extractMerchantCards(html);
        const expectedCardCount = initialBrowseAll
          ? items.length
          : CURATED_HIGHLIGHTS_LIMIT;
        assert.equal(
          cards.length,
          expectedCardCount,
          `${locale} (browseAll=${String(initialBrowseAll)}) expected ${expectedCardCount} merchant cards`
        );

        const allImgTags = html.match(/<img\b[^>]*>/gi) ?? [];
        const allFetchPriorityImgs = allImgTags.filter((tag) =>
          /\bfetchpriority=/i.test(tag)
        );
        assert.equal(
          allFetchPriorityImgs.length,
          1,
          `${locale} (browseAll=${String(initialBrowseAll)}) must emit strictly 1 <img> with fetchPriority across the entire directory`
        );

        // React 19 may also hoist a matching <link rel="preload" as="image" fetchPriority="high">
        // for card 0; ensure no other element emits fetchPriority.
        const nonPreloadFetchPriorities = html
          .replace(/<link\b[^>]*>/gi, (tag) =>
            /\brel="preload"/i.test(tag) ? '' : tag
          )
          .match(/\bfetchpriority=/gi);
        assert.equal(
          nonPreloadFetchPriorities?.length ?? 0,
          1,
          `${locale} (browseAll=${String(initialBrowseAll)}) must emit strictly 1 non-preload fetchPriority attribute`
        );

        const allEagerImgs = allImgTags.filter((tag) =>
          /\bloading="eager"/i.test(tag)
        );
        assert.equal(
          allEagerImgs.length,
          2,
          `${locale} (browseAll=${String(initialBrowseAll)}) must emit strictly 2 eager avatar images (never > 2)`
        );

        cards.forEach((card, cardIndex) => {
          const imgMatch = /<img\b[^>]*>/.exec(card.html);
          assert.ok(
            imgMatch,
            `${locale} card ${cardIndex} (${card.id}) must render MerchantAvatar <img>`
          );
          const img = imgMatch[0];

          assert.match(img, /\bwidth="56"/);
          assert.match(img, /\bheight="56"/);

          if (cardIndex < 2) {
            assert.match(
              img,
              /\bloading="eager"/,
              `${locale} card ${cardIndex} must render loading="eager"`
            );
          } else {
            assert.match(
              img,
              /\bloading="lazy"/,
              `${locale} card ${cardIndex} must render loading="lazy"`
            );
          }

          if (cardIndex === 0) {
            assert.match(
              img,
              /\bfetchpriority="high"/i,
              `${locale} card 0 must render fetchPriority="high"`
            );
            const loadingIdx = img.indexOf('loading="eager"');
            const fpIdx = img.search(/\bfetchpriority="high"/i);
            const srcIdx = img.indexOf(' src="');
            assert.ok(
              loadingIdx >= 0 &&
                fpIdx >= 0 &&
                srcIdx > loadingIdx &&
                srcIdx > fpIdx,
              `${locale} card 0 must place loading and fetchPriority before src: ${img}`
            );
          } else {
            assert.doesNotMatch(
              img,
              /\bfetchpriority=/i,
              `${locale} card ${cardIndex} must not emit fetchPriority`
            );
          }
        });
      }
    }

    // Source-level guard: conditional spread so React Flight never serializes undefined.
    const explorerSrc = readFileSync(explorerPath, 'utf8');
    assert.match(
      explorerSrc,
      /\{\.\.\.\(cardIndex\s*===\s*0\s*\?\s*\{\s*fetchPriority:\s*'high'\s+as\s+const\s*\}\s*:\s*\{\}\)\}/,
      'MerchantDirectoryExplorer must pass fetchPriority="high" via conditional spread for cardIndex === 0 only'
    );
    assert.doesNotMatch(
      explorerSrc,
      /fetchPriority\s*=\s*\{/,
      'MerchantDirectoryExplorer must not pass a direct fetchPriority={...} prop that can serialize undefined'
    );
  });

  it('handles missing logoUrl on card 0 cleanly without leaking fetchPriority to later cards', () => {
    const items = [
      makeMerchant(0, { logo_url: null }),
      makeMerchant(1),
      makeMerchant(2),
    ];
    const html = renderDirectory(items, { initialBrowseAll: true });
    const cards = extractMerchantCards(html);
    assert.equal(cards.length, 3);

    // Card 0 falls back to StoreLogoIcon with zero <img> and zero fetchPriority.
    assert.equal(cards[0]!.html.includes('<img'), false);
    assert.doesNotMatch(html, /\bfetchpriority=/i);

    // Card 1 stays loading="eager" (no fetchPriority); card 2 stays loading="lazy".
    const img1 = /<img\b[^>]*>/.exec(cards[1]!.html)?.[0] ?? '';
    const img2 = /<img\b[^>]*>/.exec(cards[2]!.html)?.[0] ?? '';
    assert.match(img1, /\bloading="eager"/);
    assert.doesNotMatch(img1, /\bfetchpriority=/i);
    assert.match(img2, /\bloading="lazy"/);
    assert.doesNotMatch(img2, /\bfetchpriority=/i);
  });

  it('applies merchantCardDeferred strictly to cardIndex >= 6 and never to cards 0..5 or toolbar/dropdown ancestors', () => {
    const items = Array.from({ length: 12 }, (_, idx) => makeMerchant(idx));

    for (const initialBrowseAll of [false, true] as const) {
      const html = renderDirectory(items, { initialBrowseAll });
      const cards = extractMerchantCards(html);
      assert.ok(
        cards.length >= 8,
        `Expected at least 8 cards to exercise both 0..5 and >= 6 bands, got ${cards.length}`
      );

      cards.forEach((card, cardIndex) => {
        if (cardIndex < 6) {
          assert.equal(
            card.classTokens.has('merchantCardDeferred'),
            false,
            `Card ${cardIndex} (0..5) must stay un-contained so above-the-fold cards paint immediately and E2E heights stay real`
          );
        } else {
          assert.equal(
            card.classTokens.has('merchantCardDeferred'),
            true,
            `Card ${cardIndex} (>= 6) must carry merchantCardDeferred for screen-only containment`
          );
        }
      });

      // Everything before the first merchant card (root container, filter toolbar Card,
      // search input, Select dropdowns, platform filter rail, section header, grid wrapper)
      // must NEVER carry merchantCardDeferred or inline containment styles.
      const firstCardIdx = html.indexOf('data-merchant-id=');
      assert.ok(firstCardIdx > 0, 'Expected merchant cards in directory HTML');
      const preambleHtml = html.slice(0, firstCardIdx);
      assert.equal(
        preambleHtml.includes('merchantCardDeferred'),
        false,
        'Filter toolbar, dropdowns, and grid wrapper ancestors must never carry merchantCardDeferred'
      );
      assert.doesNotMatch(
        preambleHtml,
        /(?:content-visibility|\bcontain\s*:)/i,
        'Filter toolbar and popover/dropdown ancestors must never receive inline CSS containment'
      );
    }

    // Empty state card also stays free of merchantCardDeferred.
    const emptyHtml = renderDirectory([], { matched: 0 });
    assert.equal(emptyHtml.includes('merchantCardDeferred'), false);
  });

  it('preserves 5-star ratings only, buyer-before-expert ordering, and SSR ItemList JSON-LD', () => {
    const items = Array.from({ length: 8 }, (_, idx) => makeMerchant(idx));

    for (const locale of ['vi', 'en'] as const) {
      const html = renderDirectory(items, { locale });

      // Strictly 5-star ratings only: never display 10-point scores.
      assert.doesNotMatch(
        html,
        /\d+(?:[.,]\d+)?\s?\/\s?10\b/,
        `${locale} /merchants HTML must never render /10 rating scores`
      );
      assert.doesNotMatch(
        html,
        /\bthang\s*10\b/i,
        `${locale} /merchants HTML must never mention 10-point scale`
      );

      // Every rendered card keeps buyer 5-star rating before risk/trust breakdown signals.
      const cards = extractMerchantCards(html);
      for (const card of cards) {
        const starIdx = card.html.indexOf('class="rate-stars ');
        const starRoleIdx = card.html.indexOf(
          'role="img"',
          Math.max(0, starIdx)
        );
        const scamBadgeIdx = card.html.indexOf(
          'data-testid="merchant-directory-scam-badge"'
        );
        const reviewBadgeIdx = card.html.indexOf(
          'data-testid="merchant-directory-review-badge"'
        );
        assert.ok(
          starIdx > 0 &&
            starRoleIdx > starIdx &&
            scamBadgeIdx > starIdx &&
            reviewBadgeIdx > starIdx,
          `${locale} card ${card.id} must render buyer 5-star rating before risk breakdown badges`
        );
      }
    }

    // /merchants page keeps SSR ItemList JSON-LD and never opts out of SSR.
    const pageSrc = readFileSync(merchantsPagePath, 'utf8');
    assert.match(pageSrc, /\bbuildSummaryItemListNode\b/);
    assert.match(pageSrc, /<JsonLd\b/);
    assert.doesNotMatch(pageSrc, /\bssr\s*:\s*false\b/);
  });

  it('projects toPublicMerchantDirectoryPage with strict allowlist, measurable Flight byte reduction, and exact SSR parity (DOS/Rate#4751)', () => {
    const rawItems = Array.from(
      { length: MERCHANT_INITIAL_SSR_SIZE },
      (_, idx) => {
        const base = makeMerchant(idx, {
          review_risk_breakdown:
            idx % 3 === 0
              ? {
                  total_reviews: 0,
                  authentic_count: 0,
                  coin_spam_count: 0,
                  seeding_fake_count: 0,
                  sabotage_or_bombing_count: 0,
                  suspicious_ratio_pct: 0,
                }
              : {
                  total_reviews: 120 + idx,
                  authentic_count: 100 + idx,
                  coin_spam_count: 12,
                  seeding_fake_count: 8,
                  sabotage_or_bombing_count: 2,
                  suspicious_ratio_pct: 17,
                },
          dosafe_risk_known: idx % 4 !== 0,
          dosafe_risk_score: idx % 4 === 0 ? 0 : 8 + idx,
          review_risk_score: idx % 3 === 0 ? 4 : 10 + idx,
        });
        return {
          ...base,
          created_at: '2025-01-15T10:20:30.000Z',
          updated_at: '2026-12-20T08:00:00.000Z',
          external_id: `ext-platform-merchant-${idx + 1}`,
          metadata: {
            crawler_source: 'shopee-v4-shop-api',
            raw_html_hash: `sha256:${'a'.repeat(64)}`,
            internal_notes: 'Internal crawler telemetry blob never shown in UI',
          },
          internal_audit_blob: 'x'.repeat(240),
        } as unknown as MerchantSummary;
      }
    );

    const rawPage = {
      items: rawItems,
      matched: 250,
      offset: 0,
      extra_page_debug: 'should-be-stripped',
    };
    const publicPage = toPublicMerchantDirectoryPage(rawPage);

    assert.deepEqual(
      Object.keys(publicPage).sort(),
      ['items', 'matched', 'offset'],
      'toPublicMerchantDirectoryPage must project strictly { items, matched, offset }'
    );
    assert.equal(publicPage.matched, 250);
    assert.equal(publicPage.offset, 0);
    assert.equal(publicPage.items.length, MERCHANT_INITIAL_SSR_SIZE);

    const rawBytes = Buffer.byteLength(JSON.stringify(rawPage), 'utf8');
    const projectedBytes = Buffer.byteLength(
      JSON.stringify(publicPage),
      'utf8'
    );
    const reductionPct = ((rawBytes - projectedBytes) / rawBytes) * 100;
    assert.ok(
      reductionPct >= 45,
      `Expected >=45% RSC Flight byte reduction on 15 merchant rows, got ${reductionPct.toFixed(1)}% (${rawBytes}B -> ${projectedBytes}B)`
    );

    const forbiddenKeys = [
      'created_at',
      'updated_at',
      'metadata',
      'external_id',
      'location',
      'slug',
      'dosafe_risk_known',
      'internal_audit_blob',
    ] as const;

    publicPage.items.forEach((item, idx) => {
      const rec = item as unknown as Record<string, unknown>;
      for (const forbidden of forbiddenKeys) {
        assert.equal(
          Object.hasOwn(rec, forbidden),
          false,
          `Projected merchant[${idx}] must strip "${forbidden}"`
        );
      }

      if (idx % 4 === 0) {
        assert.equal(item.dosafe_risk_score, null);
      } else {
        assert.equal(item.dosafe_risk_score, 8 + idx);
      }

      if (idx % 3 === 0) {
        assert.equal(item.review_risk_score, null);
        assert.equal(
          Object.hasOwn(rec, 'review_risk_breakdown'),
          false,
          `Unreviewed merchant[${idx}] must omit review_risk_breakdown`
        );
      } else {
        assert.equal(item.review_risk_score, 10 + idx);
        assert.deepEqual(item.review_risk_breakdown, {
          total_reviews: 120 + idx,
          authentic_count: 100 + idx,
          coin_spam_count: 12,
          seeding_fake_count: 8,
        });
      }
    });

    // Exact SSR HTML parity in MerchantDirectoryExplorer across vi and en.
    for (const locale of ['vi', 'en'] as const) {
      const rawHtml = renderDirectory(
        rawItems.map((m) => ({
          ...(m as unknown as MerchantDirectoryExplorerItem),
          dosafe_risk_score:
            m.dosafe_risk_known === false ? null : m.dosafe_risk_score,
          review_risk_score:
            m.review_risk_breakdown.total_reviews > 0
              ? m.review_risk_score
              : null,
        })),
        { locale, matched: 250 }
      );
      const projectedHtml = renderDirectory(publicPage.items, {
        locale,
        matched: publicPage.matched,
      });
      assert.equal(
        projectedHtml,
        rawHtml,
        `${locale}: MerchantDirectoryExplorer SSR HTML must match byte-for-byte after allowlist projection`
      );
    }

    // Source guard: toPublicMerchantDirectoryPage must not spread ...pub or ...page.
    const pageSrc = readFileSync(merchantsPagePath, 'utf8');
    const fnStart = pageSrc.indexOf(
      'export function toPublicMerchantDirectoryPage('
    );
    const fnEnd = pageSrc.indexOf(
      'export default async function MerchantsDirectoryPage(',
      fnStart
    );
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnBody = pageSrc.slice(fnStart, fnEnd);
    assert.equal(
      fnBody.includes('...pub'),
      false,
      'toPublicMerchantDirectoryPage must not spread ...pub'
    );
    assert.equal(
      fnBody.includes('...page'),
      false,
      'toPublicMerchantDirectoryPage must not spread ...page'
    );
  });

  it('contains zero em-dashes or en-dashes across all touched files', () => {
    for (const filePath of [
      explorerPath,
      explorerCssPath,
      fileURLToPath(import.meta.url),
    ]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(content),
        false,
        `${filePath} must not contain em-dashes or en-dashes`
      );
    }
  });
});
