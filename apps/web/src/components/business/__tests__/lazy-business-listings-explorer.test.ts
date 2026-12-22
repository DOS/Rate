import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import BusinessListingsExplorer, {
  type PublicBusinessListingWithMeta,
} from '../BusinessListingsExplorer';
import LazyBusinessListingsExplorer, {
  createEmptyPendingExplorerInteraction,
  detectExplorerControlTestId,
  hasActiveExplorerSearchParams,
  observeBeforePrintMount,
  observeExplorerFacadeInteraction,
  observePopStateMount,
  replayPendingExplorerInteraction,
} from '../LazyBusinessListingsExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const require = createRequire(import.meta.url);
const lazyLoaderPath = join(
  webSrcDir,
  'components/business/LazyBusinessListingsExplorer.tsx'
);
const explorerPath = join(
  webSrcDir,
  'components/business/BusinessListingsExplorer.tsx'
);
const profilePagePath = join(
  webSrcDir,
  'app/[locale]/businesses/[slug]/page.tsx'
);
const testFilePath = fileURLToPath(import.meta.url);

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    expertLabel: 'Expert',
    aria: '{value} out of 5 stars',
    ariaWithCount: '{value} out of 5 stars, {countText} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, timeZone: 'UTC', messages: STAR_RATING_MESSAGES },
      element
    )
  );
}

function makeListing(index: number): PublicBusinessListingWithMeta {
  const num = index + 1;
  return {
    id: `listing-lazy-${num}`,
    business_id: 'biz-lazy-1',
    item_id: `item-lazy-${num}`,
    master_product_id: null,
    merchant_id: null,
    listing_kind: index % 2 === 0 ? 'product' : 'service',
    relationship_role:
      index % 2 === 0 ? 'authorized_seller' : 'service_provider',
    title: `Listing Item ${num}`,
    category_slug: index % 2 === 0 ? 'smartphones' : 'air-conditioners',
    summary: `Summary for listing item ${num}`,
    website_url: `https://example.vn/item-${num}`,
    address: `${num} Nguyen Hue`,
    province: 'TP.HCM',
    price_vnd: 10_000_000 + num * 1_000_000,
    status: 'approved',
    item_slug: `listing-item-${num}`,
    item_name: `Listing Item ${num} Pro`,
    item_entity_type: index % 2 === 0 ? 'product' : 'service',
    item_category_slug: index % 2 === 0 ? 'smartphones' : 'air-conditioners',
    item_thumbnail: `https://cdn.rate.vn/listings/item-${num}.webp`,
    average_rating: 4.5,
    user_rating_weighted: 4.6,
    authentic_review_count: 50 + num,
    total_reviews: 60 + num,
    min_price: 9_500_000 + num * 1_000_000,
    public_href: `/smartphones/listing-item-${num}`,
    expert_score_10: 8.6,
    created_at: `2026-12-${String(15 - index).padStart(2, '0')}T10:00:00.000Z`,
    updated_at: `2026-12-${String(15 - index).padStart(2, '0')}T10:00:00.000Z`,
  };
}

const SAMPLE_LISTINGS: readonly PublicBusinessListingWithMeta[] = Array.from(
  { length: 4 },
  (_, idx) => makeListing(idx)
);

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

function extractCardBlock(html: string, listingId: string): string {
  const marker = `data-testid="business-listing-card-${listingId}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Expected card for ${listingId} in SSR HTML`);
  const tagStart = html.lastIndexOf('<div', start);
  assert.notEqual(tagStart, -1, `Expected opening <div for card ${listingId}`);
  const nextCard = html.indexOf(
    'data-testid="business-listing-card-',
    start + 1
  );
  if (nextCard === -1) {
    return html.slice(tagStart);
  }
  const nextTagStart = html.lastIndexOf('<div', nextCard);
  return html.slice(tagStart, nextTagStart);
}

function extractCardClassTokens(cardBlock: string): string[] {
  const openTagMatch = cardBlock.match(/^<div\b[^>]*>/);
  assert.ok(openTagMatch, `Expected opening card <div> tag in: ${cardBlock}`);
  const classMatch = openTagMatch[0].match(/\bclass="([^"]+)"/);
  assert.ok(
    classMatch,
    `Expected class attribute on card <div>: ${openTagMatch[0]}`
  );
  return classMatch[1]!.split(/\s+/).filter(Boolean);
}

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

describe('LazyBusinessListingsExplorer code-splitting and containment (DOS/Rate#3967)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const explorerSrc = readFileSync(explorerPath, 'utf8');
  const profilePageSrc = readFileSync(profilePagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static runtime BusinessListingsExplorer import from businesses/[slug]/page.tsx and mounts LazyBusinessListingsExplorer with SSR facade', () => {
    // Allow type-only imports, forbid any static runtime import of BusinessListingsExplorer.
    const runtimeExplorerImports = [
      ...profilePageSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]@\/components\/business\/BusinessListingsExplorer['"];/gm
      ),
    ];
    assert.deepEqual(
      runtimeExplorerImports,
      [],
      'businesses/[slug]/page.tsx must not statically import BusinessListingsExplorer at runtime'
    );
    assert.doesNotMatch(
      profilePageSrc,
      /next\/dynamic[\s\S]*BusinessListingsExplorer/,
      'businesses/[slug]/page.tsx must not wrap BusinessListingsExplorer in next/dynamic'
    );
    assert.match(
      profilePageSrc,
      /import\s+LazyBusinessListingsExplorer\s+from\s+['"]@\/components\/business\/LazyBusinessListingsExplorer['"];/,
      'businesses/[slug]/page.tsx must import LazyBusinessListingsExplorer'
    );
    assert.match(
      profilePageSrc,
      /<LazyBusinessListingsExplorer\b/,
      'businesses/[slug]/page.tsx must render <LazyBusinessListingsExplorer>'
    );
    assert.doesNotMatch(
      profilePageSrc,
      /<BusinessListingsExplorer\b/,
      'businesses/[slug]/page.tsx must not render eager <BusinessListingsExplorer>'
    );
    // Preserves ISR (no useSearchParams, headers(), or force-dynamic).
    assert.match(profilePageSrc, /export const revalidate\s*=\s*1800\b/);
    assert.doesNotMatch(
      profilePageSrc,
      /\buseSearchParams\s*\(|\bheaders\s*\(|force-dynamic/
    );

    // SSR facade in page.tsx renders buyer StarRating before ExpertStarRating,
    // explicit 56x56 thumbnails, and @media screen-only CSS containment.
    const explorerStart = profilePageSrc.indexOf(
      '<LazyBusinessListingsExplorer'
    );
    assert.notEqual(explorerStart, -1);
    const facadeSection = profilePageSrc.slice(explorerStart);
    const starIdx = facadeSection.indexOf('<StarRating');
    const expertIdx = facadeSection.indexOf('<ExpertStarRating');
    assert.ok(
      starIdx !== -1 && expertIdx !== -1 && starIdx < expertIdx,
      'businesses/[slug]/page.tsx SSR facade must render StarRating before ExpertStarRating'
    );
    assert.match(
      facadeSection,
      /<ProductImage\b[\s\S]*?\bwidth=\{56\}[\s\S]*?\bheight=\{56\}/,
      'businesses/[slug]/page.tsx SSR facade must pass explicit width={56} height={56} to ProductImage'
    );
    assert.ok(
      facadeSection.includes('[@media_screen]:[contain:layout_style]'),
      'businesses/[slug]/page.tsx SSR facade must apply @media screen layout+style containment to cards 0..1'
    );
    assert.ok(
      facadeSection.includes(
        '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_220px]'
      ),
      'businesses/[slug]/page.tsx SSR facade must apply @media screen content-visibility containment to cards >= 2'
    );
    assert.match(
      facadeSection,
      /<IntentLink\b/,
      'businesses/[slug]/page.tsx SSR facade must keep crawlable <IntentLink> anchors'
    );
    assert.match(
      facadeSection,
      /<BusinessListingCtaLink\b/,
      'businesses/[slug]/page.tsx SSR facade must render <BusinessListingCtaLink>'
    );

    // Verify Next.js page exports stay restricted to valid route exports only.
    const namedExports = [
      ...profilePageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      namedExports.sort(),
      ['generateMetadata', 'generateStaticParams', 'revalidate'],
      'businesses/[slug]/page.tsx must only export valid Next.js route symbols'
    );
  });

  it('keeps LazyBusinessListingsExplorer ultra-thin with React-only runtime imports, React.lazy split, and zero useSearchParams', () => {
    assert.match(
      lazyLoaderSrc,
      /^['"]use client['"];/,
      'LazyBusinessListingsExplorer.tsx must be a client component'
    );
    assert.match(
      lazyLoaderSrc,
      /import\(\s*['"]\.\/BusinessListingsExplorer['"]\s*\)/,
      'LazyBusinessListingsExplorer.tsx must dynamically import ./BusinessListingsExplorer'
    );
    assert.match(
      lazyLoaderSrc,
      /React\.lazy\(/,
      'LazyBusinessListingsExplorer.tsx must use React.lazy'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyBusinessListingsExplorer.tsx must not import next/dynamic'
    );
    const lazyCodeOnly = lazyLoaderSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      lazyCodeOnly,
      /\buseSearchParams\b/,
      'LazyBusinessListingsExplorer.tsx must not call useSearchParams (preserves ISR)'
    );

    const runtimeImports = [
      ...lazyLoaderSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react', '@/lib/client-guards'],
      'LazyBusinessListingsExplorer.tsx must only runtime-import react and @/lib/client-guards'
    );

    // Ensure facade listeners are detached BEFORE replaying synthetic events so replay cannot self-echo.
    const commitEffectStart = lazyLoaderSrc.indexOf(
      'function ExplorerMountCommitEffect'
    );
    assert.notEqual(commitEffectStart, -1);
    const commitEffectSrc = lazyLoaderSrc.slice(commitEffectStart);
    const beforeReplayIdx = commitEffectSrc.indexOf('onBeforeReplay();');
    const replayCallIdx = commitEffectSrc.indexOf(
      'replayPendingExplorerInteraction('
    );
    assert.ok(
      beforeReplayIdx !== -1 &&
        replayCallIdx !== -1 &&
        beforeReplayIdx < replayCallIdx,
      'ExplorerMountCommitEffect must detach facade listeners before replaying pending interactions'
    );
  });

  it('preserves all existing named exports on BusinessListingsExplorer.tsx', () => {
    for (const exportName of [
      'MAX_BUSINESS_LISTINGS_QUERY_LENGTH',
      'BUSINESS_LISTINGS_SORT_KEYS',
      'DEFAULT_BUSINESS_LISTINGS_URL_STATE',
      'sanitizeBusinessListingsQuery',
      'sanitizeBusinessListingRoleFilter',
      'sanitizeBusinessListingKindFilter',
      'sanitizeBusinessListingsSort',
      'normalizeBusinessListingsUrlState',
      'isDefaultBusinessListingsUrlState',
      'hasBusinessListingsUrlParams',
      'parseBusinessListingsUrlState',
      'mergeBusinessListingsSearchParams',
      'isBusinessProfilePathname',
      'buildBusinessListingsHref',
      'syncBusinessListingsHistory',
      'resolveListingDisplayName',
      'resolveListingCategorySlug',
      'resolveListingEffectiveRating',
      'resolveListingEffectiveReviewCount',
      'resolveBusinessListingPriceInfo',
      'formatBusinessListingPrice',
      'buildBusinessListingFacets',
      'filterAndSortBusinessListings',
    ]) {
      assert.match(
        explorerSrc,
        new RegExp(`export\\s+(?:const|function)\\s+${exportName}\\b`),
        `BusinessListingsExplorer.tsx must preserve named export ${exportName}`
      );
    }
  });

  it('renders SSR-parity facade children and default aria-busy placeholder cleanly during SSR', () => {
    const facade = React.createElement(
      'div',
      {
        'data-testid': 'business-listings-explorer',
        'data-business-slug': 'acme-vn',
      },
      React.createElement(
        'a',
        { href: '/smartphones/listing-item-1' },
        'Listing Item 1 Pro'
      )
    );
    const withFacade = renderToStaticMarkup(
      React.createElement(
        LazyBusinessListingsExplorer,
        {
          locale: 'en',
          businessSlug: 'acme-vn',
          listings: SAMPLE_LISTINGS,
        },
        facade
      )
    );
    assert.equal(
      withFacade,
      '<div data-lazy-section="business-listings-explorer"><div data-testid="business-listings-explorer" data-business-slug="acme-vn"><a href="/smartphones/listing-item-1">Listing Item 1 Pro</a></div></div>'
    );

    const defaultFallbackStatic = renderToStaticMarkup(
      React.createElement(LazyBusinessListingsExplorer, {
        locale: 'en',
        businessSlug: 'acme-vn',
        listings: SAMPLE_LISTINGS,
      })
    );
    assert.equal(
      defaultFallbackStatic,
      '<div data-lazy-section="business-listings-explorer"><div class="flex min-h-[240px] flex-col gap-[14px]" data-testid="business-listings-explorer" aria-busy="true"></div></div>'
    );

    const defaultFallbackSsr = renderToString(
      React.createElement(LazyBusinessListingsExplorer, {
        locale: 'en',
        businessSlug: 'acme-vn',
        listings: SAMPLE_LISTINGS,
      })
    );
    assert.match(
      defaultFallbackSsr,
      /^<div data-lazy-section="business-listings-explorer"><div class="flex min-h-\[240px\] flex-col gap-\[14px\]" data-testid="business-listings-explorer" aria-busy="true"><\/div><\/div>$/
    );

    // Empty listings keeps static facade children when provided, or null otherwise.
    const emptyWithFacade = renderToStaticMarkup(
      React.createElement(
        LazyBusinessListingsExplorer,
        {
          locale: 'en',
          businessSlug: 'acme-vn',
          listings: [],
        },
        React.createElement('div', { 'data-testid': 'empty-card' }, 'Empty')
      )
    );
    assert.equal(
      emptyWithFacade,
      '<div data-lazy-section="business-listings-explorer"><div data-testid="empty-card">Empty</div></div>'
    );

    const emptyWithoutFacade = renderToStaticMarkup(
      React.createElement(LazyBusinessListingsExplorer, {
        locale: 'en',
        businessSlug: 'acme-vn',
        listings: [],
      })
    );
    assert.equal(emptyWithoutFacade, '');
  });

  it('applies @media screen-only CSS containment and explicit 56x56 thumbnails in BusinessListingsExplorer and compiles cleanly with Tailwind', async () => {
    const collectedCardClasses = new Set<string>();

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const html = renderWithIntl(
        locale,
        React.createElement(BusinessListingsExplorer, {
          locale,
          businessSlug: 'acme-vn',
          listings: SAMPLE_LISTINGS,
        })
      );

      for (let i = 0; i < SAMPLE_LISTINGS.length; i += 1) {
        const listing = SAMPLE_LISTINGS[i]!;
        const cardBlock = extractCardBlock(html, listing.id);
        for (const token of extractCardClassTokens(cardBlock)) {
          collectedCardClasses.add(token);
        }

        const imgMatch = cardBlock.match(/<img\b[^>]*>/);
        assert.ok(imgMatch, `${locale} card ${i} must render thumbnail <img>`);
        assert.match(imgMatch[0], /\bwidth="56"/);
        assert.match(imgMatch[0], /\bheight="56"/);
        assert.match(imgMatch[0], /\bloading="lazy"/);
        assert.match(imgMatch[0], /\bdecoding="async"/);
        assert.match(imgMatch[0], /\bobject-contain\b/);
        assert.doesNotMatch(imgMatch[0], /\bobject-cover\b/);

        const userStarsIdx = cardBlock.indexOf('rate-stars');
        const expertStarsIdx = cardBlock.indexOf('rate-expert-stars');
        assert.ok(
          userStarsIdx !== -1 &&
            expertStarsIdx !== -1 &&
            userStarsIdx < expertStarsIdx,
          `${locale} card ${i} must render buyer StarRating before ExpertStarRating`
        );

        if (i < 2) {
          assert.ok(
            cardBlock.includes('[@media_screen]:[contain:layout_style]'),
            `${locale} card ${i} must use @media screen layout+style containment`
          );
          assert.equal(
            cardBlock.includes('content-visibility:auto'),
            false,
            `${locale} card ${i} must not use content-visibility:auto`
          );
        } else {
          assert.ok(
            cardBlock.includes('[@media_screen]:[content-visibility:auto]'),
            `${locale} off-screen card ${i} must use @media screen content-visibility:auto`
          );
          assert.ok(
            cardBlock.includes(
              '[@media_screen]:[contain-intrinsic-block-size:auto_220px]'
            ),
            `${locale} off-screen card ${i} must define @media screen contain-intrinsic-block-size:auto_220px`
          );
          assert.equal(
            cardBlock.includes('[@media_screen]:[contain:layout_style]'),
            false,
            `${locale} off-screen card ${i} should not redundantly emit contain:layout_style`
          );
        }
      }
    }

    const tw = require('tailwindcss') as {
      compile: (
        css: string,
        opts: {
          loadStylesheet: (
            id: string,
            base: string
          ) => Promise<{ path: string; base: string; content: string }>;
        }
      ) => Promise<{ build: (candidates: string[]) => string }>;
    };

    const compiler = await tw.compile('@import "tailwindcss/utilities.css";', {
      loadStylesheet: async (id, base) => {
        const resolved = require.resolve(id, { paths: [base || webSrcDir] });
        return {
          path: resolved,
          base: dirname(resolved),
          content: readFileSync(resolved, 'utf8'),
        };
      },
    });

    const css = compiler.build([...collectedCardClasses]);
    assert.match(css, /@media screen\s*\{/);
    assert.match(css, /contain:\s*layout style;/);
    assert.match(css, /content-visibility:\s*auto;/);
    assert.match(css, /contain-intrinsic-block-size:\s*auto 220px;/);

    const withoutMediaScreen = stripAtRuleBlocks(css, '@media screen');
    assert.doesNotMatch(withoutMediaScreen, /content-visibility\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain-intrinsic-block-size\s*:/);
  });

  it('detects active explorer query params accurately while ignoring defaults, UTM params, and adversarial inputs', () => {
    // Clean / default / unrelated URLs stay false (zero eager hydration).
    for (const inactive of [
      null,
      undefined,
      '',
      '?',
      '?utm_source=google&ref=home',
      '?q=',
      '?q=%20%20',
      '?role=all',
      '?kind=all',
      '?sort=newest',
      '?sort=default',
      '?sort=latest',
      '?q=&role=all&kind=all&sort=newest&utm_campaign=launch',
      '?role=all&role=seller',
      '?sort=newest&sort=rating',
      new URLSearchParams('utm_medium=cpc&sort=newest'),
      { utm_source: 'fb', role: 'all', q: '   ' },
      { q: [''] },
    ]) {
      assert.equal(
        hasActiveExplorerSearchParams(inactive),
        false,
        `Expected inactive for ${String(inactive)}`
      );
    }

    // Active filter/sort URLs return true so lazy chunk mounts immediately.
    for (const active of [
      '?q=iphone',
      '?%71=daikin',
      '?role=authorized_seller',
      '?kind=smartphones',
      '?kind=service',
      '?sort=rating',
      '?sort=price_asc',
      '?utm_source=google&sort=reviews',
      new URLSearchParams('kind=product'),
      { q: 'daikin' },
      { sort: ['rating', 'newest'] },
    ]) {
      assert.equal(
        hasActiveExplorerSearchParams(active),
        true,
        `Expected active for ${String(active)}`
      );
    }

    // Adversarial inputs fail closed without throwing or spinning.
    const huge = 'x'.repeat(25_000);
    assert.equal(
      hasActiveExplorerSearchParams(`?role=${huge}&role=seller`),
      false
    );
    assert.equal(hasActiveExplorerSearchParams(`?q=${huge}`), true);
    assert.equal(hasActiveExplorerSearchParams('?q=%ZZbad'), true);
    const hostileRecord = Object.defineProperty({}, 'q', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(hasActiveExplorerSearchParams(hostileRecord), false);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    assert.equal(hasActiveExplorerSearchParams(revocable.proxy), false);
  });

  it('detects only valid explorer control testIds and rejects listing links or unsafe selectors', () => {
    const makeEl = (
      testId: string | null,
      parentTestId: string | null = null
    ) =>
      ({
        getAttribute(name: string) {
          return name === 'data-testid' ? testId : null;
        },
        closest(selector: string) {
          if (
            selector === '[data-testid^="business-listings-"]' &&
            parentTestId
          ) {
            return {
              getAttribute(name: string) {
                return name === 'data-testid' ? parentTestId : null;
              },
            };
          }
          return null;
        },
      }) as unknown as EventTarget;

    assert.equal(
      detectExplorerControlTestId(makeEl('business-listings-search-input')),
      'business-listings-search-input'
    );
    assert.equal(
      detectExplorerControlTestId(
        makeEl(null, 'business-listings-role-authorized_seller')
      ),
      'business-listings-role-authorized_seller'
    );
    assert.equal(
      detectExplorerControlTestId(
        makeEl(null, 'business-listings-kind-air-conditioners')
      ),
      'business-listings-kind-air-conditioners'
    );
    assert.equal(
      detectExplorerControlTestId(makeEl('business-listings-sort-price_asc')),
      'business-listings-sort-price_asc'
    );
    // Listing cards, results summary, and malformed/injection testIds must return null.
    assert.equal(
      detectExplorerControlTestId(makeEl('business-listing-card-1')),
      null
    );
    assert.equal(
      detectExplorerControlTestId(makeEl('business-listings-results-summary')),
      null
    );
    assert.equal(
      detectExplorerControlTestId(
        makeEl('business-listings-role-seller"][onclick="x')
      ),
      null
    );
    assert.equal(detectExplorerControlTestId(null), null);
  });

  it('observes explorer controls only, prevents mid-press unmount, captures pending state, and ignores listing card links', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: windowListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const containerListeners = new Map<string, Set<EventListener>>();
    const controlsListeners = new Map<string, Set<EventListener>>();
    const externalNode = {} as Node;
    const searchInputEl = { value: 'daikin' };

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
      contains(node: Node | null) {
        return node !== externalNode;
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
        if (
          selector === '[data-testid="business-listings-explorer-controls"]'
        ) {
          return controlsEl;
        }
        if (selector === '[data-testid="business-listings-search-input"]') {
          return searchInputEl;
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

    const controlTarget = (
      testId: string,
      extra: Record<string, unknown> = {}
    ) =>
      ({
        ...extra,
        getAttribute: (name: string) =>
          name === 'data-testid' ? testId : null,
        closest: (selector: string) => {
          if (
            selector === '[data-testid="business-listings-explorer-controls"]'
          ) {
            return controlsEl;
          }
          if (selector === '[data-testid^="business-listings-"]') {
            return {
              getAttribute: (name: string) =>
                name === 'data-testid' ? testId : null,
            };
          }
          return null;
        },
      }) as unknown as EventTarget;

    const listingLinkTarget = {
      getAttribute: () => null,
      closest: () => null,
    } as unknown as EventTarget;

    try {
      const pending = createEmptyPendingExplorerInteraction();
      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];

      const cleanup = observeExplorerFacadeInteraction(fakeContainer, {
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

      // Clicking / focusing / pressing a listing link outside controls does NOT hydrate.
      dispatch(containerListeners, 'pointerdown', {
        target: listingLinkTarget,
      });
      dispatch(containerListeners, 'focusin', { target: listingLinkTarget });
      dispatch(containerListeners, 'click', { target: listingLinkTarget });
      dispatch(containerListeners, 'keydown', {
        target: listingLinkTarget,
        key: 'Enter',
      });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);

      // Touch pointerenter -> pointerdown -> focusin preloads only (no mid-press mount).
      dispatch(controlsListeners, 'pointerenter', { pointerType: 'touch' });
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('business-listings-role-authorized_seller'),
      });
      dispatch(containerListeners, 'focusin', {
        target: controlTarget('business-listings-role-authorized_seller'),
      });
      assert.equal(preloads, 3);
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, [true]);
      assert.equal(
        pending.focusTestId,
        'business-listings-role-authorized_seller'
      );

      // Click completes press, records roleTestId, clears pointerdown, and mounts.
      dispatch(containerListeners, 'click', {
        target: controlTarget('business-listings-role-authorized_seller'),
      });
      assert.equal(
        pending.roleTestId,
        'business-listings-role-authorized_seller'
      );
      assert.equal(mounts, 1);
      assert.deepEqual(pointerStates, [true, false]);

      // Kind and sort clicks record their respective testIds.
      dispatch(containerListeners, 'click', {
        target: controlTarget('business-listings-kind-smartphones'),
      });
      dispatch(containerListeners, 'click', {
        target: controlTarget('business-listings-sort-rating'),
      });
      assert.equal(pending.kindTestId, 'business-listings-kind-smartphones');
      assert.equal(pending.sortTestId, 'business-listings-sort-rating');
      assert.equal(mounts, 3);

      // Typing into search input records query and caret positions.
      dispatch(containerListeners, 'input', {
        target: controlTarget('business-listings-search-input', {
          value: 'daikin',
          selectionStart: 6,
          selectionEnd: 6,
        }),
      });
      assert.equal(pending.query, 'daikin');
      assert.equal(pending.selectionStart, 6);
      assert.equal(pending.selectionEnd, 6);
      assert.equal(pending.focusTestId, 'business-listings-search-input');

      // Form submit on <form data-testid="business-listings-search-form"> prevents full-page reload and marks submitSearch.
      let prevented = false;
      dispatch(containerListeners, 'submit', {
        target: controlTarget('business-listings-search-form'),
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(pending.submitSearch, true);

      // pointerup keeps pointerDownActive true until next macrotask (protecting pointerup -> click window).
      pointerStates.length = 0;
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('business-listings-sort-rating'),
      });
      assert.deepEqual(pointerStates, [true]);
      dispatch(windowListeners, 'pointerup', {});
      assert.deepEqual(
        pointerStates,
        [true],
        'pointerup must keep pointerDownActive true until macrotask yields after click'
      );
      t.mock.timers.runAll();
      assert.deepEqual(pointerStates, [true, false]);

      // pointercancel clears pointerDownActive synchronously.
      pointerStates.length = 0;
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('business-listings-sort-rating'),
      });
      dispatch(windowListeners, 'pointercancel', {});
      assert.deepEqual(pointerStates, [true, false]);

      // Mouse pointerenter on controls mounts eagerly.
      const prevMounts = mounts;
      dispatch(controlsListeners, 'pointerenter', { pointerType: 'mouse' });
      assert.equal(mounts, prevMounts + 1);

      // Focusout outside controls clears focusTestId.
      dispatch(containerListeners, 'focusout', { relatedTarget: externalNode });
      assert.equal(pending.focusTestId, null);

      // Cleanup detaches all container, controls, and window listeners idempotently.
      cleanup();
      cleanup();
      for (const bucket of containerListeners.values()) {
        assert.equal(bucket.size, 0);
      }
      for (const bucket of controlsListeners.values()) {
        assert.equal(bucket.size, 0);
      }
      for (const bucket of windowListeners.values()) {
        assert.equal(bucket.size, 0);
      }
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('replays pending query, filter clicks, submit, and lost focus onto committed DOM', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const dispatchedInputEvents: string[] = [];
    const clickedButtons: string[] = [];
    let inputVal = '';
    let inputFocused = false;
    let selection: [number, number] | null = null;

    const fakeInput = {
      get value() {
        return inputVal;
      },
      set value(next: string) {
        inputVal = next;
      },
      dispatchEvent(event: Event) {
        dispatchedInputEvents.push(event.type);
        return true;
      },
      focus() {
        inputFocused = true;
      },
      setSelectionRange(start: number, end: number) {
        selection = [start, end];
      },
    };

    const makeButton = (id: string) => ({
      focused: false,
      click() {
        clickedButtons.push(id);
      },
      focus() {
        this.focused = true;
      },
    });

    const roleBtn = makeButton('business-listings-role-seller');
    const sortBtn = makeButton('business-listings-sort-rating');
    const submitBtn = makeButton('business-listings-search-submit');

    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="business-listings-search-input"]') {
          return fakeInput;
        }
        if (selector === '[data-testid="business-listings-role-seller"]') {
          return roleBtn;
        }
        if (selector === '[data-testid="business-listings-sort-rating"]') {
          return sortBtn;
        }
        if (selector === '[data-testid="business-listings-search-submit"]') {
          return submitBtn;
        }
        return null;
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
      // 1. Replays query + deferred submit + focus + caret selection.
      const pending = createEmptyPendingExplorerInteraction();
      pending.query = 'daikin';
      pending.selectionStart = 6;
      pending.selectionEnd = 6;
      pending.submitSearch = true;
      pending.focusTestId = 'business-listings-search-input';

      const cancelDeferred = replayPendingExplorerInteraction(
        fakeContainer,
        pending
      );
      assert.deepEqual(pending, createEmptyPendingExplorerInteraction());
      assert.equal(inputVal, 'daikin');
      assert.deepEqual(dispatchedInputEvents, ['input']);
      assert.equal(inputFocused, true);
      assert.deepEqual(selection, [6, 6]);
      assert.deepEqual(clickedButtons, []);

      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, ['business-listings-search-submit']);
      cancelDeferred();

      // 2. Single button click without query fires synchronously.
      clickedButtons.length = 0;
      const singleClickPending = createEmptyPendingExplorerInteraction();
      singleClickPending.roleTestId = 'business-listings-role-seller';
      singleClickPending.sortTestId = 'business-listings-sort-rating';
      const cancelMulti = replayPendingExplorerInteraction(
        fakeContainer,
        singleClickPending
      );
      assert.deepEqual(clickedButtons, ['business-listings-role-seller']);
      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, [
        'business-listings-role-seller',
        'business-listings-sort-rating',
      ]);
      cancelMulti();

      // 3. Does not steal focus from another connected external control.
      const externalControl = { isConnected: true };
      (
        globalThis as unknown as {
          document: { activeElement: unknown };
        }
      ).document.activeElement = externalControl;
      inputFocused = false;
      const focusPending = createEmptyPendingExplorerInteraction();
      focusPending.focusTestId = 'business-listings-search-input';
      replayPendingExplorerInteraction(fakeContainer, focusPending);
      assert.equal(inputFocused, false);

      // 4. Restores focus when activeElement is a detached facade node.
      (
        globalThis as unknown as {
          document: { activeElement: unknown };
        }
      ).document.activeElement = { isConnected: false };
      const detachedActivePending = createEmptyPendingExplorerInteraction();
      detachedActivePending.focusTestId = 'business-listings-search-input';
      replayPendingExplorerInteraction(fakeContainer, detachedActivePending);
      assert.equal(inputFocused, true);

      // 5. Canceling deferred replay before macrotask prevents stale click.
      clickedButtons.length = 0;
      const cancelPending = createEmptyPendingExplorerInteraction();
      cancelPending.roleTestId = 'business-listings-role-seller';
      cancelPending.sortTestId = 'business-listings-sort-rating';
      const cancelEarly = replayPendingExplorerInteraction(
        fakeContainer,
        cancelPending
      );
      cancelEarly();
      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, ['business-listings-role-seller']);

      // 6. Detached container and null container fail closed safely.
      clickedButtons.length = 0;
      const detachedContainer = {
        ...fakeContainer,
        isConnected: false,
      } as unknown as HTMLElement;
      const detachedPending = createEmptyPendingExplorerInteraction();
      detachedPending.roleTestId = 'business-listings-role-seller';
      replayPendingExplorerInteraction(detachedContainer, detachedPending);
      assert.deepEqual(clickedButtons, []);
      replayPendingExplorerInteraction(null, detachedPending);
    } finally {
      (
        globalThis as unknown as { document: typeof originalDocument }
      ).document = originalDocument;
    }
  });

  it('mounts once on beforeprint and active popstate, cleaning up listeners idempotently', () => {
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
      for (const listener of [...(listeners.get('beforeprint') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(printMounts, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      stopPrint();

      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });
      assert.equal(listeners.get('popstate')?.size, 1);

      // Unrelated query does not trigger popstate mount.
      mockWindow.location.search = '?utm_source=email';
      for (const listener of [...(listeners.get('popstate') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(popMounts, 0);
      assert.equal(listeners.get('popstate')?.size, 1);

      // Active explorer query triggers popstate mount once and detaches.
      mockWindow.location.search = '?sort=rating';
      for (const listener of [...(listeners.get('popstate') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(popMounts, 1);
      assert.equal(listeners.get('popstate')?.size, 0);
      stopPop();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('enforces zero em/en-dashes, 5-star ratings only, zero object-cover, and zero hardcoded hex colors across all touched files', () => {
    for (const [label, src, isSource] of [
      ['LazyBusinessListingsExplorer.tsx', lazyLoaderSrc, true],
      ['BusinessListingsExplorer.tsx', explorerSrc, true],
      ['businesses/[slug]/page.tsx', profilePageSrc, true],
      ['lazy-business-listings-explorer.test.ts', selfSrc, false],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      if (isSource) {
        assert.doesNotMatch(
          src,
          /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
          `${label} must keep 5-star ratings only`
        );
        const codeOnly = src
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        assert.doesNotMatch(
          codeOnly,
          /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
          `${label} must contain zero hardcoded hex colors`
        );
        assert.doesNotMatch(
          src,
          /object-cover/,
          `${label} must not use object-cover`
        );
      }
    }
  });
});
