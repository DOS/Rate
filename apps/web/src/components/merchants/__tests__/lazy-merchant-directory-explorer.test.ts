import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { pickClientMessages } from '@/lib/client-messages';
import type { MerchantSummary } from '@/lib/rate-domain';
import LazyMerchantDirectoryExplorer, {
  createEmptyPendingMerchantDirectoryInteraction,
  detectMerchantDirectoryControl,
  hasActiveMerchantDirectorySearchParams,
  observeBeforePrintMount,
  observeMerchantDirectoryFacadeInteraction,
  observePopStateMount,
  replayPendingMerchantDirectoryInteraction,
} from '../LazyMerchantDirectoryExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const lazyLoaderPath = join(
  webSrcDir,
  'components/merchants/LazyMerchantDirectoryExplorer.tsx'
);
const explorerPath = join(
  webSrcDir,
  'components/merchants/MerchantDirectoryExplorer.tsx'
);
const merchantsPagePath = join(webSrcDir, 'app/[locale]/merchants/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-lazy-merchant-directory',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  cs: JSON.parse(readFileSync(join(localesDir, 'cs.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

function makeMerchantSummary(
  index: number,
  overrides: Partial<MerchantSummary> = {}
): MerchantSummary {
  const platforms = ['shopee', 'lazada', 'tiki'] as const;
  const platform = platforms[index % platforms.length]!;
  const id = `merchant-lazy-${String(index + 1).padStart(2, '0')}`;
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
    ...overrides,
  };
}

function createMockWindow(search = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    location: { search },
    addEventListener(type: string, listener: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return { mockWindow, listeners };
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

let activeMockMerchants: readonly MerchantSummary[] = [];

async function renderMerchantsPageFacade(
  merchants: readonly MerchantSummary[],
  locale: 'vi' | 'en' | 'cs'
): Promise<string> {
  activeMockMerchants = [...merchants];
  const moduleInternals = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    _cache: Record<string, unknown>;
  };
  const origLoad = moduleInternals._load;

  for (const key of Object.keys(moduleInternals._cache)) {
    if (
      key.endsWith('/merchants/page.tsx') ||
      key.endsWith('\\merchants\\page.tsx')
    ) {
      delete moduleInternals._cache[key];
    }
  }

  moduleInternals._load = function (
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('MerchantDirectoryExplorer.module.css')) {
      return {
        __esModule: true,
        default: { merchantCardDeferred: 'merchantCardDeferred' },
      };
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) {
      return { __esModule: true, default: {} };
    }
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getTranslations: async ({
          locale: reqLocale,
          namespace,
        }: {
          locale: string;
          namespace: string;
        }) => {
          const safeLocale: 'vi' | 'en' | 'cs' =
            reqLocale === 'en' || reqLocale === 'cs' ? reqLocale : 'vi';
          return createTranslator({
            locale: safeLocale,
            messages: RAW_MESSAGES[safeLocale],
            namespace: namespace as never,
          });
        },
      };
    }
    if (
      req === '../components/page-shell' ||
      req.endsWith('/components/page-shell')
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', null, children),
      };
    }
    if (req === '@/components/providers/ClientMessages') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(React.Fragment, null, children),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return { __esModule: true, default: () => null };
    }
    if (req === '@/components/elementary/IntentLink') {
      return {
        IntentLink: ({
          href,
          children,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMerchantsList: async () => [...activeMockMerchants],
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const pageMod = await import('../../../app/[locale]/merchants/page');
    const pageTree = await pageMod.default({
      params: Promise.resolve({ locale }),
    });
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(RAW_MESSAGES[locale], 'merchants'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          pageTree
        )
      )
    );
  } finally {
    moduleInternals._load = origLoad;
  }
}

describe('LazyMerchantDirectoryExplorer code-splitting and SSR facade (DOS/Rate#3985)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const explorerSrc = readFileSync(explorerPath, 'utf8');
  const merchantsPageSrc = readFileSync(merchantsPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static runtime MerchantDirectoryExplorer import from merchants/page.tsx and mounts LazyMerchantDirectoryExplorer with ISR preserved', () => {
    const runtimeExplorerImports = [
      ...merchantsPageSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]@\/components\/merchants\/MerchantDirectoryExplorer['"];/gm
      ),
    ];
    assert.deepEqual(
      runtimeExplorerImports,
      [],
      'merchants/page.tsx must not statically import MerchantDirectoryExplorer at runtime'
    );
    assert.doesNotMatch(
      merchantsPageSrc,
      /next\/dynamic[\s\S]*MerchantDirectoryExplorer/,
      'merchants/page.tsx must not wrap MerchantDirectoryExplorer in next/dynamic'
    );
    assert.match(
      merchantsPageSrc,
      /import\s+LazyMerchantDirectoryExplorer\s+from\s+['"]@\/components\/merchants\/LazyMerchantDirectoryExplorer['"];/,
      'merchants/page.tsx must import LazyMerchantDirectoryExplorer'
    );
    assert.match(
      merchantsPageSrc,
      /<LazyMerchantDirectoryExplorer\b/,
      'merchants/page.tsx must render <LazyMerchantDirectoryExplorer>'
    );
    assert.doesNotMatch(
      merchantsPageSrc,
      /<MerchantDirectoryExplorer\b/,
      'merchants/page.tsx must not render eager <MerchantDirectoryExplorer>'
    );
    assert.match(merchantsPageSrc, /export const revalidate\s*=\s*300\b/);
    assert.doesNotMatch(
      merchantsPageSrc,
      /\buseSearchParams\s*\(|\bheaders\s*\(|force-dynamic/
    );
    assert.match(
      merchantsPageSrc,
      /\{\.\.\.\(cardIndex\s*===\s*0\s*\?\s*\{\s*fetchPriority:\s*'high'\s+as\s+const\s*\}\s*:\s*\{\}\)\}/,
      'merchants/page.tsx SSR facade must pass fetchPriority="high" via conditional spread for cardIndex === 0 only'
    );
  });

  it('keeps LazyMerchantDirectoryExplorer ultra-thin with React-only runtime imports, React.lazy split, error boundary, and zero useSearchParams', () => {
    assert.match(
      lazyLoaderSrc,
      /^['"]use client['"];/,
      'LazyMerchantDirectoryExplorer.tsx must be a client component'
    );
    assert.match(
      lazyLoaderSrc,
      /import\(\s*['"]\.\/MerchantDirectoryExplorer['"]\s*\)/,
      'LazyMerchantDirectoryExplorer.tsx must dynamically import ./MerchantDirectoryExplorer'
    );
    assert.match(
      lazyLoaderSrc,
      /React\.lazy\(/,
      'LazyMerchantDirectoryExplorer.tsx must use React.lazy'
    );
    assert.match(
      lazyLoaderSrc,
      /class\s+ExplorerErrorBoundary\s+extends\s+Component/,
      'LazyMerchantDirectoryExplorer.tsx must include a local ErrorBoundary fallback'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyMerchantDirectoryExplorer.tsx must not import next/dynamic'
    );
    const lazyCodeOnly = lazyLoaderSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      lazyCodeOnly,
      /\buseSearchParams\b/,
      'LazyMerchantDirectoryExplorer.tsx must not call useSearchParams (preserves ISR)'
    );

    const runtimeImports = [
      ...lazyLoaderSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyMerchantDirectoryExplorer.tsx must only have react as a static runtime import'
    );

    // Ensure facade listeners are detached BEFORE replaying synthetic events.
    const commitEffectStart = lazyLoaderSrc.indexOf(
      'function ExplorerMountCommitEffect'
    );
    assert.notEqual(commitEffectStart, -1);
    const commitEffectSrc = lazyLoaderSrc.slice(commitEffectStart);
    const beforeReplayIdx = commitEffectSrc.indexOf('onBeforeReplay();');
    const replayCallIdx = commitEffectSrc.indexOf(
      'replayPendingMerchantDirectoryInteraction('
    );
    assert.ok(
      beforeReplayIdx !== -1 &&
        replayCallIdx !== -1 &&
        beforeReplayIdx < replayCallIdx,
      'ExplorerMountCommitEffect must detach facade listeners before replaying pending interactions'
    );

    // MerchantDirectoryExplorer keeps its core exports untouched.
    assert.match(
      explorerSrc,
      /export\s+function\s+selectCuratedMerchantHighlights\b/
    );
  });

  it('renders SSR facade children and default aria-busy placeholder cleanly during SSR', () => {
    const samplePage = { items: [], matched: 0, offset: 0 };
    const sampleSummary = {
      total: 0,
      official: 0,
      safe: 0,
      avgTrust: null,
      platformCounts: {},
    };
    const facade = React.createElement(
      'div',
      { 'data-testid': 'merchant-facade-sentinel' },
      React.createElement(
        'a',
        { href: '/merchants/shop-1' },
        'Official Store 1'
      )
    );
    const withFacade = renderToStaticMarkup(
      React.createElement(
        LazyMerchantDirectoryExplorer,
        {
          initialPage: samplePage,
          summary: sampleSummary,
          locale: 'en',
        },
        facade
      )
    );
    assert.equal(
      withFacade,
      '<div data-lazy-section="merchant-directory-explorer"><div data-testid="merchant-facade-sentinel"><a href="/merchants/shop-1">Official Store 1</a></div></div>'
    );

    const defaultFallbackStatic = renderToStaticMarkup(
      React.createElement(LazyMerchantDirectoryExplorer, {
        initialPage: samplePage,
        summary: sampleSummary,
        locale: 'en',
      })
    );
    assert.equal(
      defaultFallbackStatic,
      '<div data-lazy-section="merchant-directory-explorer"><div class="min-h-[360px]" data-testid="merchant-directory-explorer" aria-busy="true"></div></div>'
    );

    const defaultFallbackSsr = renderToString(
      React.createElement(LazyMerchantDirectoryExplorer, {
        initialPage: samplePage,
        summary: sampleSummary,
        locale: 'en',
      })
    );
    assert.match(
      defaultFallbackSsr,
      /^<div data-lazy-section="merchant-directory-explorer"><div class="min-h-\[360px\]" data-testid="merchant-directory-explorer" aria-busy="true"><\/div><\/div>$/
    );
  });

  it('renders full SSR curated-highlights facade parity across vi, en, and cs with LCP priority, deferred containment, 5-star ratings, and zero forbidden copy', async () => {
    const merchants: MerchantSummary[] = [
      ...Array.from({ length: 12 }, (_, idx) => makeMerchantSummary(idx)),
      // Include a 1P retail chain to prove it never leaks into the marketplace rail.
      makeMerchantSummary(12, {
        id: 'merchant-tgdd',
        platform: 'tgdd',
        name: 'The Gioi Di Dong',
      }),
    ];

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const html = await renderMerchantsPageFacade(merchants, locale);

      // Wrapper & curated highlights limit (<= 8 cards).
      assert.ok(
        html.includes('data-lazy-section="merchant-directory-explorer"'),
        `${locale}: expected lazy section wrapper`
      );
      const cards = extractMerchantCards(html);
      assert.equal(
        cards.length,
        8,
        `${locale}: SSR facade must render curated highlights (8 cards)`
      );

      // Searchbox, browse-all button, and platform filter rail parity.
      assert.match(
        html,
        /<input\b[^>]*type="search"/,
        `${locale}: SSR facade must render searchbox`
      );
      assert.ok(
        html.includes('data-testid="merchant-browse-all-btn"'),
        `${locale}: SSR facade must render Browse all button when matched > 8`
      );
      assert.ok(
        html.includes('data-testid="merchant-risk-watchlist-btn"'),
        `${locale}: SSR facade must render risk watchlist button`
      );
      assert.ok(
        html.includes('data-testid="merchant-verified-safe-filter"'),
        `${locale}: SSR facade must render verified safe filter button`
      );

      // Zero export toolbar buttons.
      assert.equal(html.includes('copy-merchants-md-btn'), false);
      assert.equal(html.includes('download-merchants-csv-btn'), false);
      assert.equal(html.includes('download-merchants-json-btn'), false);

      // Platform rail contains populated multi-seller marketplaces only (no 1P chains, no (0)).
      const platformAria = (
        RAW_MESSAGES[locale].merchants as Record<string, string>
      ).platformFilterAria!;
      const railMarker = `aria-label="${platformAria}"`;
      const railStart = html.indexOf(railMarker);
      assert.notEqual(
        railStart,
        -1,
        `${locale}: SSR facade must render platform rail with aria-label="${platformAria}"`
      );
      const railEnd = html.indexOf('</div>', railStart);
      const railHtml = html.slice(railStart, railEnd).toLowerCase();
      assert.ok(railHtml.includes('shopee'));
      assert.ok(railHtml.includes('lazada'));
      assert.ok(railHtml.includes('tiki'));
      assert.equal(
        railHtml.includes('tiktok'),
        false,
        `${locale}: 0-count TikTok must not appear in platform rail`
      );
      assert.equal(
        railHtml.includes('tgdd'),
        false,
        `${locale}: 1P retail chain TGDD must not appear in platform rail`
      );
      assert.equal(
        railHtml.includes('(0)'),
        false,
        `${locale}: platform rail must not render (0) counts`
      );

      // LCP avatar priority: strictly 2 eager avatars, strictly 1 fetchPriority="high" on card 0.
      const allImgTags = html.match(/<img\b[^>]*>/gi) ?? [];
      const eagerImgs = allImgTags.filter((tag) =>
        /\bloading="eager"/i.test(tag)
      );
      const fpImgs = allImgTags.filter((tag) => /\bfetchpriority=/i.test(tag));
      assert.equal(eagerImgs.length, 2, `${locale}: strictly 2 eager logos`);
      assert.equal(fpImgs.length, 1, `${locale}: strictly 1 fetchPriority`);

      // Deferred containment on cardIndex >= 6 only, and never on toolbar ancestors.
      const firstCardIdx = html.indexOf('data-merchant-id=');
      assert.ok(firstCardIdx > 0);
      const preambleHtml = html.slice(0, firstCardIdx);
      assert.equal(preambleHtml.includes('merchantCardDeferred'), false);
      assert.doesNotMatch(
        preambleHtml,
        /(?:content-visibility|\bcontain\s*:)/i
      );

      cards.forEach((card, cardIndex) => {
        // Required E2E selectors on every card.
        assert.match(
          card.html,
          /href="\/merchants\/[^"]+"/,
          `${locale} card ${cardIndex} must link to /merchants/:id`
        );
        assert.ok(
          card.html.includes('data-testid="merchant-directory-trust-badge"')
        );
        assert.ok(
          card.html.includes('data-testid="merchant-deal-radar-badge"')
        );
        assert.ok(
          card.html.includes('data-testid="merchant-directory-scam-badge"')
        );
        assert.ok(
          card.html.includes('data-testid="merchant-directory-review-badge"')
        );

        // Buyer 5-star rating before risk breakdown badges.
        const starIdx = card.html.indexOf('class="rate-stars ');
        const scamIdx = card.html.indexOf(
          'data-testid="merchant-directory-scam-badge"'
        );
        const reviewIdx = card.html.indexOf(
          'data-testid="merchant-directory-review-badge"'
        );
        assert.ok(
          starIdx > 0 && scamIdx > starIdx && reviewIdx > starIdx,
          `${locale} card ${cardIndex} must render 5-star rating before risk badges`
        );

        // Avatar LCP rules.
        const img = /<img\b[^>]*>/.exec(card.html)?.[0] ?? '';
        assert.ok(img, `${locale} card ${cardIndex} must render avatar img`);
        if (cardIndex < 2) {
          assert.match(img, /\bloading="eager"/);
        } else {
          assert.match(img, /\bloading="lazy"/);
        }
        if (cardIndex === 0) {
          assert.match(img, /\bfetchpriority="high"/i);
        } else {
          assert.doesNotMatch(img, /\bfetchpriority=/i);
        }

        // Containment rules.
        if (cardIndex < 6) {
          assert.equal(card.classTokens.has('merchantCardDeferred'), false);
        } else {
          assert.equal(card.classTokens.has('merchantCardDeferred'), true);
        }
      });

      // Strictly 5-star ratings (zero /10 or thang 10) and zero forbidden jargon.
      assert.doesNotMatch(html, /\d+(?:[.,]\d+)?\s?\/\s?10\b/);
      assert.doesNotMatch(html, /\bthang\s*10\b/i);
      // Extract visible text with a linear tag scanner (avoiding HTML-filtering regexes).
      const lowerHtml = html.toLowerCase();
      const textChunks: string[] = [];
      let cursor = 0;
      let inScript = false;
      while (cursor < html.length) {
        const lt = html.indexOf('<', cursor);
        if (lt === -1) {
          if (!inScript) textChunks.push(html.slice(cursor));
          break;
        }
        if (!inScript && lt > cursor) {
          textChunks.push(html.slice(cursor, lt));
        }
        const gt = html.indexOf('>', lt + 1);
        if (gt === -1) break;
        const tagSlice = lowerHtml.slice(lt + 1, gt).trim();
        if (
          tagSlice.startsWith('script') &&
          (tagSlice.length === 6 || /\s/.test(tagSlice[6]!))
        ) {
          inScript = true;
        } else if (tagSlice.startsWith('/script')) {
          inScript = false;
        }
        cursor = gt + 1;
      }
      const visibleText = textChunks.join(' ').toLowerCase();
      for (const term of [
        'dosafe threat risk',
        'ai review risk',
        'dual risk',
        'jreviews',
        'kiểm toán',
        'audit profile',
        'seeding',
        'dosafe.threat_intel',
      ]) {
        assert.equal(
          visibleText.includes(term),
          false,
          `${locale}: SSR facade must not contain forbidden jargon "${term}"`
        );
      }
    }

    // Empty directory state renders cleanly without Browse All or deferred containment.
    const emptyHtml = await renderMerchantsPageFacade([], 'vi');
    assert.equal(emptyHtml.includes('merchant-browse-all-btn'), false);
    assert.equal(emptyHtml.includes('merchantCardDeferred'), false);
    assert.ok(emptyHtml.includes('href="/inspect"'));
  });

  it('detects active merchant directory query params accurately while ignoring defaults, UTM params, and adversarial inputs', () => {
    for (const inactive of [
      null,
      undefined,
      '',
      '?',
      '?utm_source=google&ref=home',
      '?q=',
      '?q=%20%20',
      '?platform=all',
      '?official=false',
      '?official=0',
      '?verifiedSafe=false',
      '?risk=all',
      '?seeding=all',
      '?sort=trust_desc',
      '?page=1',
      '?page=0',
      '?page=abc',
      '?q=&platform=all&official=false&verifiedSafe=false&risk=all&seeding=all&sort=trust_desc&page=1&utm_campaign=launch',
      '?platform=all&platform=shopee',
      '?sort=trust_desc&sort=products_desc',
      new URLSearchParams('utm_medium=cpc&sort=trust_desc&page=1'),
      { utm_source: 'fb', platform: 'all', q: '   ', page: '1' },
      { q: [''] },
    ]) {
      assert.equal(
        hasActiveMerchantDirectorySearchParams(inactive),
        false,
        `Expected inactive for ${String(inactive)}`
      );
    }

    for (const active of [
      '?q=Last%20Ranked',
      '?%71=anker',
      '?platform=shopee',
      '?official=true',
      '?official=1',
      '?officialOnly=true',
      '?verifiedSafe=true',
      '?verified_safe=1',
      '?verifiedSafeOnly=true',
      '?risk=warning',
      '?risk=safe',
      '?seeding=low',
      '?seeding=elevated',
      '?sort=products_desc',
      '?sort=seeding_asc',
      '?sort=followers_desc',
      '?page=2',
      '?utm_source=google&q=Last%20Ranked',
      new URLSearchParams('platform=lazada'),
      { verifiedSafe: 'true' },
      { page: ['3', '1'] },
    ]) {
      assert.equal(
        hasActiveMerchantDirectorySearchParams(active),
        true,
        `Expected active for ${String(active)}`
      );
    }

    // Adversarial inputs fail closed without throwing.
    const huge = 'x'.repeat(25_000);
    assert.equal(
      hasActiveMerchantDirectorySearchParams(
        `?platform=${huge}&platform=shopee`
      ),
      false
    );
    assert.equal(hasActiveMerchantDirectorySearchParams(`?q=${huge}`), true);
    assert.equal(hasActiveMerchantDirectorySearchParams('?q=%ZZbad'), true);
    const hostileRecord = Object.defineProperty({}, 'q', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(hasActiveMerchantDirectorySearchParams(hostileRecord), false);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    assert.equal(
      hasActiveMerchantDirectorySearchParams(revocable.proxy),
      false
    );
  });

  it('detects only lookup controls and ignores merchant card links and non-control nodes', () => {
    const searchEl = {
      tagName: 'INPUT',
      type: 'search',
      getAttribute: (name: string) => (name === 'type' ? 'search' : null),
      closest: () => null,
    } as unknown as EventTarget;

    const browseAllEl = {
      tagName: 'BUTTON',
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'merchant-browse-all-btn' : null,
      closest: () => null,
    } as unknown as EventTarget;

    const platformBtn = {
      tagName: 'BUTTON',
      getAttribute: (name: string) => {
        if (name === 'data-merchant-control') return 'platform';
        if (name === 'data-merchant-control-index') return '1';
        return null;
      },
      closest: () => null,
    } as unknown as Element;

    const nestedSpanInsidePlatform = {
      tagName: 'SPAN',
      getAttribute: () => null,
      closest: (selector: string) =>
        selector === 'button' ? platformBtn : null,
    } as unknown as EventTarget;

    const merchantLink = {
      tagName: 'A',
      getAttribute: (name: string) =>
        name === 'href' ? '/merchants/official-store-1' : null,
      closest: () => null,
    } as unknown as EventTarget;

    assert.deepEqual(detectMerchantDirectoryControl(searchEl), {
      kind: 'search',
    });
    assert.deepEqual(detectMerchantDirectoryControl(browseAllEl), {
      kind: 'browse-all',
    });
    assert.deepEqual(detectMerchantDirectoryControl(nestedSpanInsidePlatform), {
      kind: 'platform',
      index: 1,
    });
    assert.equal(detectMerchantDirectoryControl(merchantLink), null);
    assert.equal(detectMerchantDirectoryControl(null), null);
  });

  it('observes facade interactions, protects pointerdown->click, captures typed/pasted queries and button clicks, and ignores merchant card links', async () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: windowListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const containerListeners = new Map<string, Set<EventListener>>();
    const controlsListeners = new Map<string, Set<EventListener>>();
    const externalNode = {} as Node;

    const controlsEl = {
      addEventListener(type: string, listener: EventListener) {
        let bucket = controlsListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          controlsListeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        controlsListeners.get(type)?.delete(listener);
      },
    };

    const fakeContainer = {
      addEventListener(type: string, listener: EventListener) {
        let bucket = containerListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          containerListeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        containerListeners.get(type)?.delete(listener);
      },
      querySelector(selector: string) {
        if (selector === '[data-merchant-directory-controls]') {
          return controlsEl;
        }
        return null;
      },
      contains(node: Node | null) {
        return node !== externalNode;
      },
    } as unknown as HTMLElement;

    const dispatch = (
      map: Map<string, Set<EventListener>>,
      type: string,
      event: unknown
    ) => {
      for (const listener of [...(map.get(type) ?? [])]) {
        listener(event as Event);
      }
    };

    const searchTarget = {
      tagName: 'INPUT',
      type: 'search',
      value: 'Last Ranked',
      selectionStart: 11,
      selectionEnd: 11,
      getAttribute: (name: string) => (name === 'type' ? 'search' : null),
      closest: () => null,
    } as unknown as EventTarget;

    const platformBtnTarget = {
      tagName: 'BUTTON',
      getAttribute: (name: string) => {
        if (name === 'data-merchant-control') return 'platform';
        if (name === 'data-merchant-control-index') return '1';
        return null;
      },
      closest: () => null,
    } as unknown as EventTarget;

    const browseAllTarget = {
      tagName: 'BUTTON',
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'merchant-browse-all-btn' : null,
      closest: () => null,
    } as unknown as EventTarget;

    const cardLinkTarget = {
      tagName: 'A',
      getAttribute: () => null,
      closest: () => null,
    } as unknown as EventTarget;

    try {
      const pending = createEmptyPendingMerchantDirectoryInteraction();
      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];

      const cleanup = observeMerchantDirectoryFacadeInteraction(fakeContainer, {
        pending,
        onPreload: () => {
          preloads += 1;
        },
        onMount: () => {
          mounts += 1;
        },
        onPointerDownChange: (active) => {
          pointerStates.push(active);
        },
      });

      // Clicking or focusing a merchant card link never preloads or mounts.
      dispatch(containerListeners, 'pointerdown', { target: cardLinkTarget });
      dispatch(containerListeners, 'focusin', { target: cardLinkTarget });
      dispatch(containerListeners, 'click', { target: cardLinkTarget });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);

      // Hovering controls preloads without mounting.
      dispatch(controlsListeners, 'pointerenter', {});
      assert.equal(preloads, 1);
      assert.equal(mounts, 0);

      // Pressing platform pill holds pointerDownActive so focusin does not swap DOM mid-click.
      dispatch(containerListeners, 'pointerdown', {
        target: platformBtnTarget,
      });
      dispatch(containerListeners, 'focusin', { target: platformBtnTarget });
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, [true]);

      // Releasing and clicking completes press, captures platform index, and triggers mount.
      dispatch(windowListeners, 'pointerup', {});
      dispatch(containerListeners, 'click', { target: platformBtnTarget });
      assert.equal(mounts, 1);
      assert.equal(pending.platformIndex, 1);
      assert.deepEqual(pointerStates, [true, false]);

      // Clicking Browse All captures browseAll = true and triggers mount.
      dispatch(containerListeners, 'click', { target: browseAllTarget });
      assert.equal(pending.browseAll, true);
      assert.equal(mounts, 2);

      // Typing in searchbox captures query and selection.
      dispatch(containerListeners, 'input', { target: searchTarget });
      assert.equal(pending.query, 'Last Ranked');
      assert.equal(pending.selectionStart, 11);
      assert.equal(pending.selectionEnd, 11);
      assert.deepEqual(pending.focusControl, { kind: 'search' });
      assert.equal(mounts, 3);

      // Pasting a Shopee URL captures the pasted URL immediately.
      const emptySearchTarget = {
        tagName: 'INPUT',
        type: 'search',
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        getAttribute: (name: string) => (name === 'type' ? 'search' : null),
        closest: () => null,
      } as unknown as EventTarget;
      dispatch(containerListeners, 'paste', {
        target: emptySearchTarget,
        clipboardData: {
          getData: () => 'https://shopee.vn/official-flagship-shop',
        },
      });
      assert.equal(pending.query, 'https://shopee.vn/official-flagship-shop');
      assert.equal(mounts, 4);

      // Clicking or pressing keys on a native <select> preloads without mounting
      // so the native OS dropdown stays open until a change event commits.
      const riskSelectTarget = {
        tagName: 'SELECT',
        value: 'safe',
        getAttribute: (name: string) =>
          name === 'data-merchant-control' ? 'risk-select' : null,
        closest: () => null,
      } as unknown as EventTarget;
      const preloadsBeforeSelect = preloads;
      dispatch(containerListeners, 'pointerdown', { target: riskSelectTarget });
      dispatch(containerListeners, 'focusin', { target: riskSelectTarget });
      dispatch(containerListeners, 'click', { target: riskSelectTarget });
      dispatch(containerListeners, 'keydown', { target: riskSelectTarget });
      assert.equal(mounts, 4);
      assert.ok(preloads > preloadsBeforeSelect);
      dispatch(containerListeners, 'change', { target: riskSelectTarget });
      assert.equal(pending.riskTier, 'safe');
      assert.equal(mounts, 5);

      // Leaving container clears pending focusControl.
      dispatch(containerListeners, 'focusout', { relatedTarget: externalNode });
      assert.equal(pending.focusControl, null);

      cleanup();
      assert.equal(containerListeners.get('click')?.size ?? 0, 0);
      assert.equal(controlsListeners.get('pointerenter')?.size ?? 0, 0);
      assert.equal(windowListeners.get('pointerup')?.size ?? 0, 0);
    } finally {
      (globalThis as unknown as { window?: unknown }).window = originalWindow;
    }
  });

  it('replays pending searchbox value (plain and Shopee URL), select changes, and button clicks cleanly onto the hydrated explorer', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const eventsLog: string[] = [];
    let inputVal = '';
    let riskVal = 'all';
    let sortVal = 'trust_desc';
    let focusedSearch = false;
    let selectionRange: [number, number] | null = null;

    const mockSearchInput = {
      get value() {
        return inputVal;
      },
      set value(v: string) {
        inputVal = v;
      },
      dispatchEvent(ev: Event) {
        eventsLog.push(`input:${ev.type}:${inputVal}`);
        return true;
      },
      focus() {
        focusedSearch = true;
      },
      setSelectionRange(start: number, end: number) {
        selectionRange = [start, end];
      },
    };

    const mockRiskSelect = {
      get value() {
        return riskVal;
      },
      set value(v: string) {
        riskVal = v;
      },
      querySelector: (s: string) => (s === 'option[value="safe"]' ? {} : null),
      dispatchEvent(ev: Event) {
        eventsLog.push(`risk:${ev.type}:${riskVal}`);
        return true;
      },
    };

    const mockSortSelect = {
      get value() {
        return sortVal;
      },
      set value(v: string) {
        sortVal = v;
      },
      querySelector: (s: string) =>
        s === 'option[value="trust_desc"]' ? {} : null,
      dispatchEvent(ev: Event) {
        eventsLog.push(`sort:${ev.type}:${sortVal}`);
        return true;
      },
    };

    const platformButtons = [0, 1, 2].map((idx) => ({
      click() {
        eventsLog.push(`platform:${idx}`);
      },
    }));

    const browseAllBtn = {
      click() {
        eventsLog.push('browse-all');
      },
    };

    const container = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === 'input[type="search"]') return mockSearchInput;
        if (selector === '[data-testid="merchant-browse-all-btn"]') {
          return browseAllBtn;
        }
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector === 'select') return [mockRiskSelect, mockSortSelect];
        if (selector === '[role="group"]') {
          return [{ querySelectorAll: () => platformButtons }];
        }
        return [];
      },
    } as unknown as HTMLElement;

    const originalDoc = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = {
      body: {},
      documentElement: {},
      activeElement: null,
    };

    try {
      const pending = createEmptyPendingMerchantDirectoryInteraction();
      pending.query = 'https://shopee.vn/official-flagship-shop';
      pending.selectionStart = 40;
      pending.selectionEnd = 40;
      pending.riskTier = 'warning';
      pending.sortBy = 'products_desc';
      pending.platformIndex = 1;
      pending.browseAll = true;
      pending.focusControl = { kind: 'search' };

      const cancel = replayPendingMerchantDirectoryInteraction(
        container,
        pending
      );

      // Pending record is drained synchronously.
      assert.equal(pending.query, null);
      assert.equal(pending.browseAll, false);
      assert.equal(pending.platformIndex, null);

      // Flush deferred sequential clicks deterministically.
      t.mock.timers.runAll();
      cancel();

      assert.deepEqual(eventsLog, [
        'input:input:https://shopee.vn/official-flagship-shop',
        'risk:change:warning',
        'sort:change:products_desc',
        'platform:1',
        'browse-all',
      ]);
      assert.equal(focusedSearch, true);
      assert.deepEqual(selectionRange, [40, 40]);
    } finally {
      (globalThis as unknown as { document?: unknown }).document = originalDoc;
    }
  });

  it('mounts on beforeprint and popstate to active URLs, ignoring clean popstate navigations', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('');
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      for (const fn of [...(listeners.get('beforeprint') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(printMounts, 1);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      stopPrint();

      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });
      // Clean URL does not mount.
      mockWindow.location.search = '?utm_source=google';
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(popMounts, 0);

      // Filtered URL mounts once and detaches.
      mockWindow.location.search = '?q=Last%20Ranked';
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(popMounts, 1);
      assert.equal(listeners.get('popstate')?.size ?? 0, 0);
      stopPop();
    } finally {
      (globalThis as unknown as { window?: unknown }).window = originalWindow;
    }
  });

  it('contains zero em-dashes or en-dashes and zero /10 score displays across touched files', () => {
    for (const [label, src] of [
      ['LazyMerchantDirectoryExplorer.tsx', lazyLoaderSrc],
      ['merchants/page.tsx', merchantsPageSrc],
      ['lazy-merchant-directory-explorer.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
    assert.doesNotMatch(
      merchantsPageSrc,
      /\d+(?:[.,]\d+)?\s?\/\s?10\b|\bthang\s*10\b/i,
      'merchants/page.tsx must not display /10 ratings'
    );
  });
});
