import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  computeRankProgress,
  type PublicReviewerProfile,
} from '../../../server/rate/reviewer-profiles';
import LazyReviewerProfileClient, {
  createEmptyPendingReviewerInteraction,
  detectReviewerControl,
  hasActiveReviewerProfileSearchParams,
  observeBeforePrintMount,
  observePopStateMount,
  observeReviewerFacadeInteraction,
  replayPendingReviewerInteraction,
} from '../LazyReviewerProfileClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const lazyLoaderPath = join(
  webSrcDir,
  'components/reviewers/LazyReviewerProfileClient.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/reviewers/[slug]/page.tsx');
const cssPath = join(
  webSrcDir,
  'components/reviewers/ReviewerProfile.module.css'
);
const selfPath = fileURLToPath(import.meta.url);

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

const MEMBER_PROFILE: PublicReviewerProfile = {
  id: 'prof-lazy-member',
  slug: 'minh-khoa',
  displayName: 'Minh Khoa N.',
  avatarUrl: 'https://cdn.rate.vn/u/minh-khoa.webp',
  bio: 'Cong nghe va gia dung tai TP.HCM.',
  profileKind: 'rate_member',
  identityLevel: 2,
  identityLevelKey: 'phone',
  trustXp: 4280,
  level: 14,
  rankTier: 'gold',
  rankProgress: computeRankProgress(4280),
  reviewWeightVerified: 3.0,
  reviewWeightStandard: 1.5,
  createdAt: '2026-10-01T00:00:00Z',
  memberStats: {
    realReviews: 38,
    verifiedOrders: 29,
    helpfulVotes: 412,
    extensionPrices: 146,
  },
  xpBreakdown: {
    verifiedReviews: 2050,
    extensionPrices: 1030,
    helpfulVotes: 770,
    spamReports: 430,
  },
  achievements: [
    {
      code: 'first_review',
      title: 'First review',
      icon: '★',
      xpBonus: 50,
      unlocked: true,
      unlockedAt: '2026-10-02T00:00:00Z',
      unlockHint: null,
    },
  ],
  recentReviews: [
    {
      id: 'rev-1',
      targetTitle: 'Apple iPhone 18 Pro Max',
      targetHref: '/smartphones/apple-iphone-18-pro-max',
      rating5: 4.8,
      body: 'Solid battery life and bright anti-glare screen.',
      pros: ['Bright screen'],
      cons: ['Heavy frame'],
      verifiedPurchase: true,
      verifiedLabel: 'Verified (Shopee)',
      weightMultiplier: 3.0,
      helpfulCount: 24,
      superUpvoteCount: 3,
      createdAt: '2026-11-10T00:00:00Z',
    },
    {
      id: 'rev-2',
      targetTitle: 'Sony WH-1000XM5',
      targetHref: '//evil.example/hijack',
      rating5: 4.2,
      body: 'Quiet ANC for long flights.',
      pros: [],
      cons: [],
      verifiedPurchase: false,
      verifiedLabel: null,
      weightMultiplier: 1.5,
      helpfulCount: 7,
      superUpvoteCount: 1,
      createdAt: '2026-11-02T00:00:00Z',
    },
  ],
  expertSource: null,
  recentExpertScores: [],
};

const EXPERT_PROFILE: PublicReviewerProfile = {
  id: 'src-rtings',
  slug: 'rtings',
  displayName: 'RTINGS.com',
  avatarUrl: null,
  bio: null,
  profileKind: 'external_expert',
  identityLevel: 0,
  identityLevelKey: 'unverified',
  trustXp: 0,
  level: 1,
  rankTier: 'bronze',
  rankProgress: computeRankProgress(0),
  reviewWeightVerified: 2.5,
  reviewWeightStandard: 1.0,
  createdAt: '2026-10-01T00:00:00Z',
  memberStats: {
    realReviews: 0,
    verifiedOrders: 0,
    helpfulVotes: 0,
    extensionPrices: 0,
  },
  xpBreakdown: {
    verifiedReviews: 0,
    extensionPrices: 0,
    helpfulVotes: 0,
    spamReports: 0,
  },
  achievements: [],
  recentReviews: [],
  expertSource: {
    id: 'src-rtings',
    slug: 'rtings',
    name: 'RTINGS.com',
    domain: 'rtings.com',
    sourceKind: 'lab_benchmark',
    citationCount: 142,
    labWeightMultiplier: 1.2,
    categoryCount: 6,
  },
  recentExpertScores: [
    {
      id: 'cit-1',
      targetTitle: 'Apple iPhone 18 Pro Max',
      targetHref: '/smartphones/apple-iphone-18-pro-max',
      sourceUrl: 'https://www.rtings.com/phone/reviews/apple/iphone-18-pro-max',
      sourceDomain: 'rtings.com',
      score10: 8.8,
      testedVariantNote: '256GB',
      publishedAt: '2026-11-01T00:00:00Z',
    },
    {
      id: 'cit-2',
      targetTitle: 'Hostile Link Item',
      targetHref: '/earbuds/test-bud',
      sourceUrl: 'javascript:alert(1)',
      sourceDomain: 'rtings.com',
      score10: 7.4,
      testedVariantNote: null,
      publishedAt: '2026-10-15T00:00:00Z',
    },
  ],
};

function stripAtRuleBlocks(css: string, atRulePrefix: string): string {
  let result = '';
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(atRulePrefix, idx);
    if (start === -1) {
      result += css.slice(idx);
      break;
    }
    const openBrace = css.indexOf('{', start + atRulePrefix.length);
    if (openBrace === -1) {
      result += css.slice(idx);
      break;
    }
    result += css.slice(idx, start);
    let depth = 0;
    let cursor = openBrace;
    while (cursor < css.length) {
      const ch = css[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    idx = cursor;
  }
  return result;
}

function extractAtRuleBlocks(css: string, atRulePrefix: string): string[] {
  const blocks: string[] = [];
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(atRulePrefix, idx);
    if (start === -1) break;
    const openBrace = css.indexOf('{', start + atRulePrefix.length);
    if (openBrace === -1) break;
    let depth = 0;
    let cursor = openBrace;
    while (cursor < css.length) {
      const ch = css[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    blocks.push(css.slice(start, cursor));
    idx = cursor;
  }
  return blocks;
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

describe('LazyReviewerProfileClient code-splitting, SSR facade, and containment (DOS/Rate#3977)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const cssSrc = readFileSync(cssPath, 'utf8');
  const selfSrc = readFileSync(selfPath, 'utf8');

  it('removes static runtime ReviewerProfileClient import from page.tsx and keeps LazyReviewerProfileClient React-only with ISR', () => {
    const runtimeClientImports = [
      ...pageSrc.matchAll(
        /^\s*import\s+(?!type\b)[^;\n]*['"]@\/components\/reviewers\/ReviewerProfileClient['"]/gm
      ),
    ];
    assert.equal(
      runtimeClientImports.length,
      0,
      'page.tsx must not statically import ReviewerProfileClient at runtime'
    );
    assert.ok(
      pageSrc.includes(
        "import LazyReviewerProfileClient from '@/components/reviewers/LazyReviewerProfileClient';"
      ),
      'page.tsx must import LazyReviewerProfileClient'
    );
    assert.ok(
      pageSrc.includes('<LazyReviewerProfileClient'),
      'page.tsx must render LazyReviewerProfileClient'
    );
    assert.ok(
      pageSrc.includes('export const revalidate = 120;'),
      'page.tsx must preserve ISR revalidate = 120'
    );
    assert.equal(
      /\bsearchParams\b|\buseSearchParams\b/.test(pageSrc),
      false,
      'page.tsx must not read searchParams or call useSearchParams'
    );

    assert.ok(
      lazyLoaderSrc.startsWith("'use client';"),
      'LazyReviewerProfileClient.tsx must be a Client Component'
    );
    assert.ok(
      lazyLoaderSrc.includes("import('./ReviewerProfileClient')"),
      'LazyReviewerProfileClient.tsx must dynamically import ReviewerProfileClient'
    );
    assert.ok(
      lazyLoaderSrc.includes('React.lazy('),
      'LazyReviewerProfileClient.tsx must use React.lazy'
    );
    assert.ok(
      lazyLoaderSrc.includes('getDerivedStateFromError'),
      'LazyReviewerProfileClient.tsx must include a local ErrorBoundary'
    );
    const lazyCodeOnly = lazyLoaderSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(
      /\buseSearchParams\b/.test(lazyCodeOnly),
      false,
      'LazyReviewerProfileClient.tsx must never call useSearchParams'
    );

    const runtimeImports = [
      ...lazyLoaderSrc.matchAll(
        /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyReviewerProfileClient.tsx must keep React-only static runtime imports'
    );
  });

  it('scopes CSS containment strictly inside @media screen without touching sticky .sidebar or @media print', () => {
    const outsideScreen = stripAtRuleBlocks(cssSrc, '@media screen');
    assert.equal(
      /\b(?:contain|content-visibility|contain-intrinsic-block-size|overflow-clip-margin)\s*:/.test(
        outsideScreen
      ),
      false,
      'All containment declarations must live strictly inside @media screen'
    );

    const screenBlocks = extractAtRuleBlocks(cssSrc, '@media screen');
    assert.ok(
      screenBlocks.length >= 1,
      'ReviewerProfile.module.css must declare an @media screen block'
    );
    const screenCss = screenBlocks.join('\n');
    assert.match(screenCss, /\.card[\s\S]*?contain:\s*layout style;/);
    assert.match(screenCss, /\.reviewItem[\s\S]*?contain:\s*layout style;/);
    assert.match(screenCss, /\.expertScoreRow[\s\S]*?contain:\s*layout style;/);
    assert.match(
      screenCss,
      /\.reviewItem:nth-child\(n \+ 5\)[\s\S]*?content-visibility:\s*auto;/
    );
    assert.match(
      screenCss,
      /\.expertScoreRow:nth-child\(n \+ 5\)[\s\S]*?content-visibility:\s*auto;/
    );
    assert.match(screenCss, /contain-intrinsic-block-size:\s*180px;/);
    assert.match(screenCss, /contain-intrinsic-block-size:\s*auto 180px;/);
    assert.match(screenCss, /overflow-clip-margin:\s*6px;/);
    const screenCssCodeOnly = screenCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(
      /\.sidebar\b/.test(screenCssCodeOnly),
      false,
      '@media screen containment must never target sticky .sidebar'
    );
  });

  it('renders SSR facade cleanly inside LazyReviewerProfileClient before client hydration', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        LazyReviewerProfileClient,
        { profile: MEMBER_PROFILE, claimEnabled: false },
        React.createElement(
          'div',
          { 'data-testid': 'ssr-facade-marker' },
          'SSR Facade Content'
        )
      )
    );
    assert.ok(html.includes('data-lazy-section="reviewer-profile"'));
    assert.ok(html.includes('data-testid="ssr-facade-marker"'));
    assert.ok(html.includes('SSR Facade Content'));

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(LazyReviewerProfileClient, {
        profile: EXPERT_PROFILE,
      })
    );
    assert.ok(fallbackHtml.includes('data-testid="reviewer-profile-loading"'));
  });

  it('renders full SSR facade parity via page.tsx for rate_member, external_expert, and verified_expert across vi/en/cs using 5-star ratings only', async () => {
    let mockProfile: PublicReviewerProfile | null = null;
    let mockClaimEnabled = false;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) {
        const cssProxy = new Proxy(
          {},
          {
            get: (_target, prop) =>
              typeof prop === 'string' ? `css_${prop}` : undefined,
          }
        );
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            throw new Error('NEXT_NOT_FOUND');
          },
        };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            const safeLocale: Locale =
              locale === 'en' || locale === 'cs' ? locale : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
              namespace: namespace as never,
            });
          },
        };
      }
      if (
        req === '../../components/page-shell' ||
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
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/reviewer-profiles') {
        return {
          getPublicReviewerProfile: async () => mockProfile,
          isExpertClaimEnabled: async () => mockClaimEnabled,
          isValidReviewerSlug: (slug: string) =>
            typeof slug === 'string' &&
            /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const pageMod =
        await import('../../../app/[locale]/reviewers/[slug]/page');

      // 1. rate_member across vi/en/cs
      mockProfile = MEMBER_PROFILE;
      mockClaimEnabled = false;
      for (const locale of LOCALES) {
        const html = renderToStaticMarkup(
          await pageMod.default({
            params: Promise.resolve({ locale, slug: 'minh-khoa' }),
          })
        );
        assert.ok(html.includes('data-lazy-section="reviewer-profile"'));
        assert.ok(html.includes('data-testid="reviewer-profile-member"'));
        assert.ok(html.includes('data-testid="reviewer-rank-badge"'));
        assert.ok(html.includes('data-rank-emblem="gold"'));
        assert.ok(html.includes('role="progressbar"'));
        assert.ok(html.includes('data-testid="reviewer-reviews-toolbar"'));
        assert.ok(html.includes('id="reviewer-member-search"'));
        assert.ok(html.includes('id="reviewer-member-sort"'));
        assert.ok(html.includes('aria-pressed="true"'));
        assert.ok(html.includes('aria-pressed="false"'));
        assert.ok(html.includes('href="/smartphones/apple-iphone-18-pro-max"'));
        assert.equal(
          html.includes('href="//evil.example/hijack"'),
          false,
          `${locale}: hostile targetHref must not be emitted as an anchor`
        );
        assert.ok(html.includes('href="/rewards"'));
        assert.ok(html.includes('href="/requests"'));
        assert.ok(html.includes('rate-stars-fill'));
        assert.ok(html.includes('application/ld+json'));
        assert.equal(
          /\/\s?10(?![\d])/.test(html),
          false,
          `${locale}: member SSR HTML must never contain /10`
        );
      }

      // 2. external_expert with claimEnabled = false vs true
      mockProfile = EXPERT_PROFILE;
      mockClaimEnabled = false;
      for (const locale of LOCALES) {
        const html = renderToStaticMarkup(
          await pageMod.default({
            params: Promise.resolve({ locale, slug: 'rtings' }),
          })
        );
        assert.ok(html.includes('data-testid="reviewer-profile-expert"'));
        assert.ok(html.includes('data-testid="expert-claim-card"'));
        assert.ok(html.includes('data-testid="expert-claim-rollout-notice"'));
        assert.equal(html.includes('<form'), false);
        assert.ok(html.includes('data-testid="reviewer-reviews-toolbar"'));
        assert.ok(html.includes('id="reviewer-expert-search"'));
        assert.ok(html.includes('id="reviewer-expert-sort"'));
        assert.ok(html.includes('rate-expert-stars'));
        assert.ok(html.includes('rate-stars-fill'));
        assert.equal(
          html.includes('javascript:alert(1)'),
          false,
          `${locale}: hostile sourceUrl must not render as an anchor`
        );
        const visibleHtml = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
        assert.equal(
          visibleHtml.includes('8.8') || visibleHtml.includes('8,8'),
          false,
          `${locale}: expert SSR HTML must convert 8.8 to 4.4 stars, never print 8.8`
        );
        assert.equal(
          /\/\s?10(?![\d])/.test(visibleHtml),
          false,
          `${locale}: expert SSR HTML must never contain /10`
        );
      }

      mockClaimEnabled = true;
      const claimFormHtml = renderToStaticMarkup(
        await pageMod.default({
          params: Promise.resolve({ locale: 'en', slug: 'rtings' }),
        })
      );
      assert.equal(
        claimFormHtml.includes('data-testid="expert-claim-rollout-notice"'),
        false
      );
      assert.ok(claimFormHtml.includes('<form'));
      assert.ok(claimFormHtml.includes('id="expert-claim-email"'));
      assert.ok(claimFormHtml.includes('type="submit"'));

      // 3. verified_expert with unsafe avatar URL
      mockProfile = {
        ...EXPERT_PROFILE,
        profileKind: 'verified_expert',
        avatarUrl: 'javascript:alert(1)',
      };
      const verifiedHtml = renderToStaticMarkup(
        await pageMod.default({
          params: Promise.resolve({ locale: 'en', slug: 'rtings' }),
        })
      );
      assert.ok(verifiedHtml.includes('data-testid="expert-verified-card"'));
      assert.equal(
        verifiedHtml.includes('data-testid="expert-claim-card"'),
        false
      );
      assert.equal(verifiedHtml.includes('<img'), false);
      assert.ok(verifiedHtml.includes('>RT<'));
    } finally {
      mod._load = origLoad;
    }
  });

  it('detects active reviewer query params with first-value-wins and mode coercion', () => {
    // Clean / unrelated / default params never trigger hydration.
    assert.equal(hasActiveReviewerProfileSearchParams(''), false);
    assert.equal(hasActiveReviewerProfileSearchParams(null), false);
    assert.equal(hasActiveReviewerProfileSearchParams(undefined), false);
    assert.equal(
      hasActiveReviewerProfileSearchParams('?utm_source=fb&ref=card'),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?filter=all&sort=newest&q=%20%20'),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        '?filter=invalid&sort=oldest&q=\u200B'
      ),
      false
    );

    // Member mode accepts verified filter, rating_desc/helpful sort, non-empty q.
    assert.equal(
      hasActiveReviewerProfileSearchParams('?filter=verified', 'member'),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?sort=helpful', 'member'),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?sort=rating_desc', 'member'),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?q=iPhone+18', 'member'),
      true
    );

    // Expert mode ignores member-only verified filter and helpful sort.
    assert.equal(
      hasActiveReviewerProfileSearchParams('?filter=verified', 'expert'),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?sort=helpful', 'expert'),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?sort=rating_desc', 'expert'),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams('?q=oled', 'expert'),
      true
    );

    // First-value-wins semantics.
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        '?filter=all&filter=verified',
        'member'
      ),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        '?filter=verified&filter=all',
        'member'
      ),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        '?sort=invalid&sort=helpful',
        'member'
      ),
      false
    );

    // URLSearchParams and plain records.
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        new URLSearchParams('sort=helpful'),
        'member'
      ),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        { filter: ['verified', 'all'] },
        'member'
      ),
      true
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        { filter: ['all', 'verified'] },
        'member'
      ),
      false
    );

    // Hostile / malformed inputs fail closed safely.
    assert.equal(
      hasActiveReviewerProfileSearchParams('?filter=ver\uD800ified', 'member'),
      false
    );
    assert.equal(
      hasActiveReviewerProfileSearchParams(
        `?sort=${'a'.repeat(13_000)}&sort=helpful`,
        'member'
      ),
      false
    );
    const hostileRecord = {};
    Object.defineProperty(hostileRecord, 'q', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(
      hasActiveReviewerProfileSearchParams(hostileRecord, 'member'),
      false
    );
  });

  it('detects interactive controls while ignoring navigation links, and tracks pointerdown/input/submit safely', () => {
    const linkEl = {
      getAttribute: () => null,
      closest: (sel: string) => (sel === 'a[href]' ? {} : null),
    };
    assert.equal(detectReviewerControl(linkEl as unknown as EventTarget), null);

    const searchInputEl = {
      value: 'iphone',
      selectionStart: 6,
      selectionEnd: 6,
      getAttribute: (name: string) =>
        name === 'id' ? 'reviewer-member-search' : null,
      closest: () => null,
    };
    assert.deepEqual(
      detectReviewerControl(searchInputEl as unknown as EventTarget),
      { kind: 'search', id: 'reviewer-member-search' }
    );

    const sortSelectEl = {
      value: 'helpful',
      getAttribute: (name: string) =>
        name === 'id' ? 'reviewer-member-sort' : null,
      closest: () => null,
    };
    assert.deepEqual(
      detectReviewerControl(sortSelectEl as unknown as EventTarget),
      { kind: 'sort', id: 'reviewer-member-sort' }
    );

    const filterBtn0 = {
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'button') return filterBtn0;
        if (sel === '[data-testid="reviewer-reviews-toolbar"] [role="group"]') {
          return filterGroup;
        }
        return null;
      },
    };
    const filterBtn1 = {
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'button') return filterBtn1;
        if (sel === '[data-testid="reviewer-reviews-toolbar"] [role="group"]') {
          return filterGroup;
        }
        return null;
      },
    };
    const filterGroup = {
      querySelectorAll: () => [filterBtn0, filterBtn1],
    };
    assert.deepEqual(
      detectReviewerControl(filterBtn1 as unknown as EventTarget),
      { kind: 'filter', index: 1 }
    );

    // Observe facade events on a fake container.
    const containerHandlers = new Map<string, EventListener>();
    const toolbarHandlers = new Map<string, EventListener>();
    const fakeToolbar = {
      addEventListener(type: string, fn: EventListener) {
        toolbarHandlers.set(type, fn);
      },
      removeEventListener(type: string) {
        toolbarHandlers.delete(type);
      },
    };
    const fakeContainer = {
      addEventListener(type: string, fn: EventListener) {
        containerHandlers.set(type, fn);
      },
      removeEventListener(type: string) {
        containerHandlers.delete(type);
      },
      querySelector(sel: string) {
        if (sel === '[data-testid="reviewer-reviews-toolbar"]') {
          return fakeToolbar;
        }
        return null;
      },
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingReviewerInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeReviewerFacadeInteraction(fakeContainer, {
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

    // Link click does NOT preload or mount.
    containerHandlers.get('click')?.({ target: linkEl } as unknown as Event);
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);

    // Touch pointerenter preloads only, does not mount.
    toolbarHandlers.get('pointerenter')?.({
      pointerType: 'touch',
    } as unknown as Event);
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);

    // Mouse pointerenter on toolbar triggers mount.
    toolbarHandlers.get('pointerenter')?.({
      pointerType: 'mouse',
    } as unknown as Event);
    assert.equal(mounts, 1);

    // pointerdown + focusin holds swap until click completes.
    containerHandlers.get('pointerdown')?.({
      target: filterBtn1,
    } as unknown as Event);
    assert.deepEqual(pointerStates, [true]);
    containerHandlers.get('focusin')?.({
      target: filterBtn1,
    } as unknown as Event);
    assert.equal(mounts, 1);

    // Click clears pointerDown, captures filterIndex, and requests mount.
    containerHandlers.get('click')?.({
      target: filterBtn1,
    } as unknown as Event);
    assert.deepEqual(pointerStates, [true, false]);
    assert.equal(pending.filterIndex, 1);
    assert.equal(mounts, 2);

    // Input and change capture query and sort value.
    containerHandlers.get('input')?.({
      target: searchInputEl,
    } as unknown as Event);
    assert.equal(pending.query, 'iphone');
    assert.equal(pending.searchInputId, 'reviewer-member-search');
    assert.equal(pending.selectionStart, 6);

    containerHandlers.get('change')?.({
      target: sortSelectEl,
    } as unknown as Event);
    assert.equal(pending.sortValue, 'helpful');
    assert.equal(pending.sortSelectId, 'reviewer-member-sort');

    // Idempotent cleanup removes all listeners.
    stop();
    stop();
    assert.equal(containerHandlers.size, 0);
    assert.equal(toolbarHandlers.size, 0);
  });

  it('replays pending search, sort, filter, review actions, claim form, and focus safely on commit', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    let searchVal = '';
    let sortVal = 'newest';
    let emailVal = '';
    let searchFocused = false;
    let selection: [number, number] | null = null;
    const events: string[] = [];

    const fakeSearch = {
      get value() {
        return searchVal;
      },
      set value(v: string) {
        searchVal = v;
      },
      dispatchEvent(ev: Event) {
        events.push(`search:${ev.type}`);
        return true;
      },
      focus() {
        searchFocused = true;
      },
      setSelectionRange(start: number, end: number) {
        selection = [start, end];
      },
    };
    const fakeSort = {
      get value() {
        return sortVal;
      },
      set value(v: string) {
        sortVal = v;
      },
      dispatchEvent(ev: Event) {
        events.push(`sort:${ev.type}`);
        return true;
      },
    };
    const fakeEmail = {
      get value() {
        return emailVal;
      },
      set value(v: string) {
        emailVal = v;
      },
      dispatchEvent(ev: Event) {
        events.push(`email:${ev.type}`);
        return true;
      },
    };

    const makeBtn = (label: string) => ({
      click() {
        events.push(`click:${label}`);
      },
      focus() {
        events.push(`focus:${label}`);
      },
    });

    const filterButtons = [makeBtn('filter-all'), makeBtn('filter-verified')];
    const articleButtons = [makeBtn('helpful-0'), makeBtn('super-0')];
    const fakeArticles = [
      {
        querySelectorAll: (sel: string) =>
          sel === 'button' ? articleButtons : [],
      },
    ];
    const claimTabs = [makeBtn('tab-email'), makeBtn('tab-dns')];
    const claimSubmit = makeBtn('claim-submit');

    const fakeContainer = {
      isConnected: true,
      querySelector(sel: string) {
        if (sel === '#reviewer-member-search') return fakeSearch;
        if (sel === '#reviewer-member-sort') return fakeSort;
        if (sel === '#expert-claim-email') return fakeEmail;
        if (
          sel === '[data-testid="expert-claim-card"] form button[type="submit"]'
        ) {
          return claimSubmit;
        }
        return null;
      },
      querySelectorAll(sel: string) {
        if (
          sel ===
          '[data-testid="reviewer-reviews-toolbar"] [role="group"] button'
        ) {
          return filterButtons;
        }
        if (sel === 'article') return fakeArticles;
        if (
          sel ===
          '[data-testid="expert-claim-card"] [role="tablist"] [role="tab"]'
        ) {
          return claimTabs;
        }
        return [];
      },
    } as unknown as HTMLElement;

    const originalDocument = globalThis.document;
    const fakeBody = {};
    (
      globalThis as unknown as {
        document: {
          activeElement: unknown;
          body: unknown;
          documentElement: unknown;
        };
      }
    ).document = {
      activeElement: fakeBody,
      body: fakeBody,
      documentElement: {},
    };

    try {
      // 1. Replays review action, filter, sort, search, and restores focus + caret.
      const pending = createEmptyPendingReviewerInteraction();
      pending.reviewActions.push({ articleIndex: 0, action: 'helpful' });
      pending.filterIndex = 1;
      pending.sortSelectId = 'reviewer-member-sort';
      pending.sortValue = 'helpful';
      pending.searchInputId = 'reviewer-member-search';
      pending.query = 'battery';
      pending.selectionStart = 7;
      pending.selectionEnd = 7;
      pending.focusControl = { kind: 'search', id: 'reviewer-member-search' };

      const cleanup1 = replayPendingReviewerInteraction(fakeContainer, pending);
      assert.deepEqual(pending, createEmptyPendingReviewerInteraction());
      assert.equal(searchVal, 'battery');
      assert.equal(sortVal, 'helpful');
      assert.equal(searchFocused, true);
      assert.deepEqual(selection, [7, 7]);
      assert.deepEqual(events, [
        'click:helpful-0',
        'click:filter-verified',
        'sort:change',
        'search:input',
      ]);
      cleanup1();

      // 2. Replays claim email + deferred submit after macrotask.
      events.length = 0;
      const claimPending = createEmptyPendingReviewerInteraction();
      claimPending.claimEmail = 'editor@rtings.com';
      claimPending.submitClaim = true;
      const cleanup2 = replayPendingReviewerInteraction(
        fakeContainer,
        claimPending
      );
      assert.equal(emailVal, 'editor@rtings.com');
      assert.deepEqual(events, ['email:input']);
      t.mock.timers.runAll();
      assert.deepEqual(events, ['email:input', 'click:claim-submit']);
      cleanup2();

      // 3. Does not steal focus from another connected element.
      searchFocused = false;
      (
        globalThis as unknown as { document: { activeElement: unknown } }
      ).document.activeElement = { isConnected: true };
      const focusPending = createEmptyPendingReviewerInteraction();
      focusPending.focusControl = {
        kind: 'search',
        id: 'reviewer-member-search',
      };
      replayPendingReviewerInteraction(fakeContainer, focusPending);
      assert.equal(searchFocused, false);

      // 4. Null and disconnected containers fail closed safely.
      events.length = 0;
      const disconnectedPending = createEmptyPendingReviewerInteraction();
      disconnectedPending.filterIndex = 1;
      replayPendingReviewerInteraction(
        { ...fakeContainer, isConnected: false } as unknown as HTMLElement,
        disconnectedPending
      );
      replayPendingReviewerInteraction(null, disconnectedPending);
      assert.deepEqual(events, []);
    } finally {
      (
        globalThis as unknown as { document: typeof originalDocument }
      ).document = originalDocument;
    }
  });

  it('mounts once on beforeprint and active popstate, detaching listeners idempotently', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('');
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);
      for (const fn of [...(listeners.get('beforeprint') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(printMounts, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      stopPrint();

      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      }, 'expert');
      assert.equal(listeners.get('popstate')?.size, 1);

      // Expert mode ignores member-only ?filter=verified on popstate.
      mockWindow.location.search = '?filter=verified';
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(popMounts, 0);
      assert.equal(listeners.get('popstate')?.size, 1);

      // Active expert query mounts once and detaches.
      mockWindow.location.search = '?sort=rating_desc';
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(popMounts, 1);
      assert.equal(listeners.get('popstate')?.size, 0);
      stopPop();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('enforces zero em/en-dashes and 5-star-only ratings across all 4 touched files', () => {
    for (const [label, src, checkScale] of [
      ['LazyReviewerProfileClient.tsx', lazyLoaderSrc, true],
      ['reviewers/[slug]/page.tsx', pageSrc, true],
      ['ReviewerProfile.module.css', cssSrc, true],
      ['lazy-reviewer-profile-client.test.ts', selfSrc, false],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      if (checkScale) {
        assert.doesNotMatch(
          src,
          /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
          `${label} must keep 5-star ratings only`
        );
      }
    }
  });
});
