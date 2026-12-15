import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '../../../lib/rate-domain-shell';
import type {
  PublicReviewerProfileSummary,
  ReviewRequestItem,
} from '../../../lib/review-requests-shared';
import ReviewRequestsClient from '../ReviewRequestsClient';
import LazyReviewRequestsClient, {
  createEmptyPendingRequestsInteraction,
  detectRequestsControlTestId,
  hasActiveRequestsSearchParams,
  observeBeforePrintMount,
  observePopStateMount,
  observeRequestsFacadeInteraction,
  replayPendingRequestsInteraction,
} from '../LazyReviewRequestsClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const require = createRequire(import.meta.url);
const lazyLoaderPath = join(
  webSrcDir,
  'components/requests/LazyReviewRequestsClient.tsx'
);
const clientPath = join(
  webSrcDir,
  'components/requests/ReviewRequestsClient.tsx'
);
const requestsPagePath = join(webSrcDir, 'app/[locale]/requests/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-lazy-review-requests',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function buildCategoryLabelsForLocale(
  locale: (typeof LOCALES)[number]
): Record<string, string> {
  const nav = messagesForLocale(locale).rate.nav as Record<string, string>;
  const labels: Record<string, string> = {};
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    const label = nav[slug];
    if (typeof label === 'string' && label.length > 0) {
      labels[slug] = label;
    }
  }
  return labels;
}

const SAMPLE_RESPONDENT: PublicReviewerProfileSummary = {
  id: 'prof-lazy-1',
  slug: 'minh-khoa',
  display_name: 'Minh Khoa N.',
  rank_tier: 'gold',
  level: 14,
  identity_level: 'phone',
};

function makeRequest(index: number): ReviewRequestItem {
  const num = index + 1;
  const isAnswered = index === 1;
  const categories = [
    'smartphones',
    'credit-cards',
    'air-conditioners',
    'bank-savings',
    'laptops',
    'earbuds',
  ] as const;
  return {
    id: `00000000-0000-4000-8000-00000000000${num}`,
    requester_profile_id: SAMPLE_RESPONDENT.id,
    item_id: null,
    requested_title: `Review Request Item ${num}`,
    source_url: index % 2 === 0 ? `https://shopee.vn/item-${num}` : null,
    source_hostname: index % 2 === 0 ? 'shopee.vn' : null,
    category_slug: categories[index % categories.length]!,
    question_note: `Question note for request item ${num}?`,
    bounty_rate: index === 0 ? 50 : 0,
    watcher_count: 40 - index * 4,
    status: isAnswered ? 'fulfilled' : 'open',
    fulfilled_review_id: isAnswered
      ? '99999999-8888-4777-8666-555555555555'
      : null,
    fulfilled_rating_5: isAnswered ? 4.6 : null,
    created_at: `2026-12-${String(12 - index).padStart(2, '0')}T10:00:00.000Z`,
    requester: SAMPLE_RESPONDENT,
  };
}

const SAMPLE_REQUESTS: readonly ReviewRequestItem[] = Array.from(
  { length: 6 },
  (_, idx) => makeRequest(idx)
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

function extractCardBlock(html: string, requestId: string): string {
  const marker = `data-testid="review-request-card-${requestId}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Expected card for ${requestId} in SSR HTML`);
  const tagStart = html.lastIndexOf('<article', start);
  assert.notEqual(
    tagStart,
    -1,
    `Expected opening <article for card ${requestId}`
  );
  const closeIdx = html.indexOf('</article>', start);
  assert.notEqual(
    closeIdx,
    -1,
    `Expected closing </article> for card ${requestId}`
  );
  return html.slice(tagStart, closeIdx + '</article>'.length);
}

function extractCardClassTokens(cardBlock: string): string[] {
  const openTagMatch = cardBlock.match(/^<article\b[^>]*>/);
  assert.ok(
    openTagMatch,
    `Expected opening card <article> tag in: ${cardBlock}`
  );
  const classMatch = openTagMatch[0].match(/\bclass="([^"]+)"/);
  assert.ok(
    classMatch,
    `Expected class attribute on card <article>: ${openTagMatch[0]}`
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

describe('LazyReviewRequestsClient code-splitting, rate-domain-shell swap, and containment (DOS/Rate#3976)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const clientSrc = readFileSync(clientPath, 'utf8');
  const requestsPageSrc = readFileSync(requestsPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('drops rate-domain-core from ReviewRequestsClient and requests/page.tsx and wires LazyReviewRequestsClient with SSR facade', () => {
    // ReviewRequestsClient must import isCanonicalCategorySlug from rate-domain-shell, never rate-domain-core.
    assert.doesNotMatch(
      clientSrc,
      /from\s+['"]@\/lib\/rate-domain-core['"]/,
      'ReviewRequestsClient.tsx must not import @/lib/rate-domain-core'
    );
    assert.match(
      clientSrc,
      /import\s*\{\s*isCanonicalCategorySlug\s*\}\s*from\s*['"]@\/lib\/rate-domain-shell['"];/,
      'ReviewRequestsClient.tsx must import isCanonicalCategorySlug from @/lib/rate-domain-shell'
    );

    // requests/page.tsx must not statically import ReviewRequestsClient at runtime (type-only import allowed).
    const runtimeClientImports = [
      ...requestsPageSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]@\/components\/requests\/ReviewRequestsClient['"];/gm
      ),
    ];
    assert.deepEqual(
      runtimeClientImports,
      [],
      'requests/page.tsx must not statically import ReviewRequestsClient at runtime'
    );
    assert.doesNotMatch(
      requestsPageSrc,
      /from\s+['"]@\/lib\/rate-domain-core['"]/,
      'requests/page.tsx should import ALL_CANONICAL_CATEGORY_SLUGS from @/lib/rate-domain-shell'
    );
    assert.doesNotMatch(
      requestsPageSrc,
      /next\/dynamic[\s\S]*ReviewRequestsClient/,
      'requests/page.tsx must not wrap ReviewRequestsClient in next/dynamic'
    );
    assert.match(
      requestsPageSrc,
      /import\s+LazyReviewRequestsClient\s+from\s+['"]@\/components\/requests\/LazyReviewRequestsClient['"];/,
      'requests/page.tsx must import LazyReviewRequestsClient'
    );
    assert.match(
      requestsPageSrc,
      /<LazyReviewRequestsClient\b/,
      'requests/page.tsx must render <LazyReviewRequestsClient>'
    );
    assert.doesNotMatch(
      requestsPageSrc,
      /<ReviewRequestsClient\b/,
      'requests/page.tsx must not render eager <ReviewRequestsClient>'
    );

    // Preserves ISR revalidate = 60 and forbids searchParams / useSearchParams / headers() / force-dynamic.
    assert.match(requestsPageSrc, /export const revalidate\s*=\s*60\b/);
    assert.doesNotMatch(
      requestsPageSrc,
      /\bsearchParams\b|\buseSearchParams\s*\(|\bheaders\s*\(|force-dynamic/
    );

    // SSR facade inside requests/page.tsx preserves composer heading, sort/category pills,
    // @media screen containment, StarRating, IntentLink, and top respondents sidebar.
    const lazyStart = requestsPageSrc.indexOf('<LazyReviewRequestsClient');
    assert.notEqual(lazyStart, -1);
    const facadeSection = requestsPageSrc.slice(lazyStart);
    assert.ok(
      facadeSection.includes('id="requests-heading"'),
      'requests/page.tsx SSR facade must render composer heading'
    );
    assert.ok(
      facadeSection.includes('data-testid="review-requests-category-filters"'),
      'requests/page.tsx SSR facade must render category filter pills'
    );
    assert.ok(
      facadeSection.includes('data-testid="review-requests-feed"'),
      'requests/page.tsx SSR facade must render feed container'
    );
    assert.ok(
      facadeSection.includes('[@media_screen]:[contain:layout_style]'),
      'requests/page.tsx SSR facade must apply @media screen layout+style containment to cards 0..3'
    );
    assert.ok(
      facadeSection.includes(
        '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_180px]'
      ),
      'requests/page.tsx SSR facade must apply @media screen content-visibility containment to cards >= 4'
    );
    assert.match(
      facadeSection,
      /<StarRating\b/,
      'requests/page.tsx SSR facade must render StarRating for answered requests'
    );
    assert.match(
      facadeSection,
      /<IntentLink\b/,
      'requests/page.tsx SSR facade must keep crawlable <IntentLink> anchors'
    );
    assert.ok(
      facadeSection.includes("tr('topRespondentsTitle')"),
      'requests/page.tsx SSR facade must render top respondents sidebar'
    );

    // Next.js App Router page exports stay restricted to valid route exports only.
    const namedExports = [
      ...requestsPageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      namedExports.sort(),
      ['generateMetadata', 'revalidate'],
      'requests/page.tsx must only export valid Next.js route symbols'
    );
  });

  it('keeps LazyReviewRequestsClient ultra-thin with React-only runtime imports, React.lazy split, error boundary, and zero useSearchParams', () => {
    assert.match(
      lazyLoaderSrc,
      /^['"]use client['"];/,
      'LazyReviewRequestsClient.tsx must be a client component'
    );
    assert.match(
      lazyLoaderSrc,
      /import\(\s*['"]\.\/ReviewRequestsClient['"]\s*\)/,
      'LazyReviewRequestsClient.tsx must dynamically import ./ReviewRequestsClient'
    );
    assert.match(
      lazyLoaderSrc,
      /React\.lazy\(/,
      'LazyReviewRequestsClient.tsx must use React.lazy'
    );
    assert.match(
      lazyLoaderSrc,
      /class\s+RequestsErrorBoundary\s+extends\s+Component/,
      'LazyReviewRequestsClient.tsx must define a local error boundary fallback'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyReviewRequestsClient.tsx must not import next/dynamic'
    );

    const lazyCodeOnly = lazyLoaderSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      lazyCodeOnly,
      /\buseSearchParams\b/,
      'LazyReviewRequestsClient.tsx must not call useSearchParams (preserves ISR)'
    );

    const runtimeImports = [
      ...lazyLoaderSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyReviewRequestsClient.tsx must only have react as a static runtime import'
    );

    // Ensure facade listeners are detached BEFORE replaying synthetic events so replay cannot self-echo.
    const commitEffectStart = lazyLoaderSrc.indexOf(
      'function RequestsMountCommitEffect'
    );
    assert.notEqual(commitEffectStart, -1);
    const commitEffectSrc = lazyLoaderSrc.slice(commitEffectStart);
    const beforeReplayIdx = commitEffectSrc.indexOf('onBeforeReplay();');
    const replayCallIdx = commitEffectSrc.indexOf(
      'replayPendingRequestsInteraction('
    );
    assert.ok(
      beforeReplayIdx !== -1 &&
        replayCallIdx !== -1 &&
        beforeReplayIdx < replayCallIdx,
      'RequestsMountCommitEffect must detach facade listeners before replaying pending interactions'
    );
  });

  it('preserves all existing named exports on ReviewRequestsClient.tsx', () => {
    for (const exportName of [
      'CANONICAL_REQUESTS_PATH',
      'DEFAULT_REVIEW_REQUESTS_URL_STATE',
      'normalizeRequestCategorySlug',
      'isRequestsPathname',
      'parseReviewRequestsUrlState',
      'buildReviewRequestsHref',
      'syncReviewRequestsHistory',
      'resolveRequestCategoryLabel',
      'formatRequestDate',
      'deriveRequestCategoryOptions',
      'filterRequestsByCategory',
      'fetchReviewRequestsWithAbort',
      'fetchWatchedRequestIdsWithAbort',
    ]) {
      assert.match(
        clientSrc,
        new RegExp(
          `export\\s+(?:async\\s+)?(?:const|function)\\s+${exportName}\\b`
        ),
        `ReviewRequestsClient.tsx must preserve named export ${exportName}`
      );
    }
  });

  it('renders SSR-parity facade children and default aria-busy placeholder cleanly during SSR', () => {
    const facade = React.createElement(
      'div',
      { 'data-testid': 'review-requests-facade' },
      React.createElement('h1', { id: 'requests-heading' }, 'Review requests'),
      React.createElement('a', { href: '/rewards' }, 'Rewards')
    );

    const withFacade = renderToStaticMarkup(
      React.createElement(
        LazyReviewRequestsClient,
        {
          initialRequests: SAMPLE_REQUESTS,
          initialTotalOpenCount: 142,
          initialTopRespondents: [SAMPLE_RESPONDENT],
          initialSort: 'hot',
          schemaReady: true,
          writesEnabled: true,
          locale: 'en',
        },
        facade
      )
    );
    assert.equal(
      withFacade,
      '<div data-lazy-section="review-requests"><div data-testid="review-requests-facade"><h1 id="requests-heading">Review requests</h1><a href="/rewards">Rewards</a></div></div>'
    );

    const defaultFallbackStatic = renderToStaticMarkup(
      React.createElement(LazyReviewRequestsClient, {
        initialRequests: SAMPLE_REQUESTS,
        initialTotalOpenCount: 142,
        initialTopRespondents: [SAMPLE_RESPONDENT],
      })
    );
    assert.equal(
      defaultFallbackStatic,
      '<div data-lazy-section="review-requests"><div class="min-h-[360px]" data-testid="review-requests-feed" aria-busy="true"></div></div>'
    );

    const defaultFallbackSsr = renderToString(
      React.createElement(LazyReviewRequestsClient, {
        initialRequests: [],
        initialTotalOpenCount: 0,
        initialTopRespondents: [],
      })
    );
    assert.match(
      defaultFallbackSsr,
      /^<div data-lazy-section="review-requests"><div class="min-h-\[360px\]" data-testid="review-requests-feed" aria-busy="true"><\/div><\/div>$/
    );
  });

  it('applies @media screen-only CSS containment on ReviewRequestsClient feed cards and compiles cleanly with Tailwind', async () => {
    const collectedCardClasses = new Set<string>();

    for (const locale of LOCALES) {
      const fullMsgs = messagesForLocale(locale);
      const picked = pickClientMessages(
        fullMsgs as Record<string, unknown>,
        'requests'
      );
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: picked,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(ReviewRequestsClient, {
              initialRequests: SAMPLE_REQUESTS,
              initialTotalOpenCount: 142,
              initialTopRespondents: [SAMPLE_RESPONDENT],
              initialSort: 'hot',
              schemaReady: true,
              writesEnabled: true,
              locale,
              categoryLabels: buildCategoryLabelsForLocale(locale),
              allCategoryLabel: fullMsgs.categoriesPage.filterAll,
              categoryFilterAriaLabel: fullMsgs.rate.nav.categories,
            })
          )
        )
      );

      for (let i = 0; i < SAMPLE_REQUESTS.length; i += 1) {
        const req = SAMPLE_REQUESTS[i]!;
        const cardBlock = extractCardBlock(html, req.id);
        for (const token of extractCardClassTokens(cardBlock)) {
          collectedCardClasses.add(token);
        }

        if (i < 4) {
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
              '[@media_screen]:[contain-intrinsic-block-size:auto_180px]'
            ),
            `${locale} off-screen card ${i} must define @media screen contain-intrinsic-block-size:auto_180px`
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
    assert.match(css, /contain-intrinsic-block-size:\s*auto 180px;/);

    const withoutMediaScreen = stripAtRuleBlocks(css, '@media screen');
    assert.doesNotMatch(withoutMediaScreen, /content-visibility\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain-intrinsic-block-size\s*:/);
  });

  it('detects active review-requests query params accurately while ignoring defaults, UTM params, and adversarial inputs', () => {
    for (const inactive of [
      null,
      undefined,
      '',
      '?',
      '?utm_source=google&ref=home',
      '?sort=hot',
      '?sort=HOT',
      '?sort=invalid',
      '?category=all',
      '?category=ALL',
      '?category=',
      '?category=__proto__',
      '?category=constructor',
      '?category=../etc/passwd',
      '?sort=hot&category=all&utm_campaign=launch',
      '?sort=hot&sort=bounty',
      '?category=all&category=smartphones',
      new URLSearchParams('utm_medium=cpc&sort=hot&category=all'),
      { utm_source: 'fb', sort: 'hot', category: 'all' },
      { sort: ['hot', 'bounty'], category: ['all', 'laptops'] },
    ]) {
      assert.equal(
        hasActiveRequestsSearchParams(inactive),
        false,
        `Expected inactive for ${String(inactive)}`
      );
    }

    for (const active of [
      '?sort=bounty',
      '?sort=newest',
      '?sort=answered',
      '?%73ort=bounty',
      '?category=air-conditioners',
      '?category=Air-Conditioners',
      '?%63ategory=bank-savings',
      '?utm_source=google&sort=newest',
      '?sort=hot&category=credit-cards',
      new URLSearchParams('category=smartphones'),
      { sort: 'bounty' },
      { category: ['air-conditioners', 'all'] },
    ]) {
      assert.equal(
        hasActiveRequestsSearchParams(active),
        true,
        `Expected active for ${String(active)}`
      );
    }

    // Adversarial inputs fail closed without throwing or spinning.
    const huge = 'x'.repeat(25_000);
    assert.equal(
      hasActiveRequestsSearchParams(`?sort=${huge}&sort=bounty`),
      false
    );
    assert.equal(
      hasActiveRequestsSearchParams(`?category=${huge}&category=smartphones`),
      false
    );
    assert.equal(hasActiveRequestsSearchParams('?category=%ZZbad'), false);
    const hostileRecord = Object.defineProperty({}, 'sort', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(hasActiveRequestsSearchParams(hostileRecord), false);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    assert.equal(hasActiveRequestsSearchParams(revocable.proxy), false);
  });

  it('detects only valid review-requests control testIds and rejects cards, links, or unsafe selectors', () => {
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
            selector === '[data-testid^="review-requests-"]' &&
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
      detectRequestsControlTestId(makeEl('review-requests-url-input')),
      'review-requests-url-input'
    );
    assert.equal(
      detectRequestsControlTestId(
        makeEl(null, 'review-requests-mode-existing')
      ),
      'review-requests-mode-existing'
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-question-input')),
      'review-requests-question-input'
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-demo-url-btn')),
      'review-requests-demo-url-btn'
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-bounty-50')),
      'review-requests-bounty-50'
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-submit-btn')),
      'review-requests-submit-btn'
    );
    assert.equal(
      detectRequestsControlTestId(makeEl(null, 'review-requests-sort-bounty')),
      'review-requests-sort-bounty'
    );
    assert.equal(
      detectRequestsControlTestId(
        makeEl(null, 'review-requests-category-air-conditioners')
      ),
      'review-requests-category-air-conditioners'
    );
    assert.equal(
      detectRequestsControlTestId(
        makeEl('review-requests-watch-11111111-2222-3333-4444-555555555555')
      ),
      'review-requests-watch-11111111-2222-3333-4444-555555555555'
    );

    // Feed cards, containers, notices, links, and malformed/injection testIds must return null.
    assert.equal(
      detectRequestsControlTestId(makeEl('review-request-card-1')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-feed')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-category-filters')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-category---')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-writes-unavailable')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(makeEl('review-requests-watch-sync-error')),
      null
    );
    assert.equal(
      detectRequestsControlTestId(
        makeEl('review-requests-sort-bounty"][onclick="x')
      ),
      null
    );
    assert.equal(detectRequestsControlTestId(null), null);
  });

  it('observes hub controls only, prevents mid-press unmount, captures pending composer/filter state, and ignores navigation links', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: windowListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const containerListeners = new Map<string, Set<EventListener>>();
    const externalNode = {} as Node;
    const urlInputEl = { value: 'https://shopee.vn/demo-product' };
    const questionInputEl = { value: 'Does it last 2 years?' };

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
        if (selector === '[data-testid="review-requests-url-input"]') {
          return urlInputEl;
        }
        if (selector === '[data-testid="review-requests-question-input"]') {
          return questionInputEl;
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
            selector === '[data-testid="review-requests-composer-form"]' &&
            testId === 'review-requests-composer-form'
          ) {
            return {};
          }
          if (selector === '[data-testid^="review-requests-"]') {
            return {
              getAttribute: (name: string) =>
                name === 'data-testid' ? testId : null,
            };
          }
          return null;
        },
      }) as unknown as EventTarget;

    const navLinkTarget = {
      getAttribute: () => null,
      closest: () => null,
    } as unknown as EventTarget;

    try {
      const pending = createEmptyPendingRequestsInteraction();
      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];
      const watchRequests: string[] = [];
      let sortObservedOnPointerUp: string | null = null;

      const cleanup = observeRequestsFacadeInteraction(fakeContainer, {
        pending,
        onPreload: () => {
          preloads += 1;
        },
        onMount: () => {
          mounts += 1;
        },
        onPointerDownChange: (active) => {
          pointerStates.push(active);
          if (!active && pending.sortTestId) {
            sortObservedOnPointerUp = pending.sortTestId;
          }
        },
        onWatchRequest: (requestId) => {
          watchRequests.push(requestId);
        },
      });

      // Clicking / focusing / pressing navigation links outside controls does NOT hydrate.
      dispatch(containerListeners, 'pointerdown', { target: navLinkTarget });
      dispatch(containerListeners, 'focusin', { target: navLinkTarget });
      dispatch(containerListeners, 'click', { target: navLinkTarget });
      dispatch(containerListeners, 'keydown', {
        target: navLinkTarget,
        key: 'Enter',
      });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);

      // pointerdown -> focusin preloads only (no mid-press mount).
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('review-requests-sort-bounty'),
      });
      dispatch(containerListeners, 'focusin', {
        target: controlTarget('review-requests-sort-bounty'),
      });
      assert.equal(preloads, 2);
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, [true]);
      assert.equal(pending.focusTestId, 'review-requests-sort-bounty');

      // Click completes press, records sortTestId BEFORE clearing pointerdown, and mounts.
      dispatch(containerListeners, 'click', {
        target: controlTarget('review-requests-sort-bounty'),
      });
      assert.equal(pending.sortTestId, 'review-requests-sort-bounty');
      assert.equal(sortObservedOnPointerUp, 'review-requests-sort-bounty');
      assert.equal(mounts, 1);
      assert.deepEqual(pointerStates, [true, false]);

      // Category and mode clicks record their respective testIds.
      dispatch(containerListeners, 'click', {
        target: controlTarget('review-requests-category-air-conditioners'),
      });
      dispatch(containerListeners, 'click', {
        target: controlTarget('review-requests-mode-existing'),
      });
      assert.equal(
        pending.categoryTestId,
        'review-requests-category-air-conditioners'
      );
      assert.equal(pending.modeTestId, 'review-requests-mode-existing');
      assert.equal(mounts, 3);

      // Typing into URL input and question textarea captures values and caret.
      dispatch(containerListeners, 'input', {
        target: controlTarget('review-requests-url-input', {
          value: 'https://shopee.vn/demo-product',
          selectionStart: 12,
          selectionEnd: 12,
        }),
      });
      assert.equal(pending.urlValue, 'https://shopee.vn/demo-product');
      assert.equal(pending.selectionStart, 12);
      assert.equal(pending.selectionEnd, 12);
      assert.equal(pending.focusTestId, 'review-requests-url-input');

      dispatch(containerListeners, 'input', {
        target: controlTarget('review-requests-question-input', {
          value: 'Does it last 2 years?',
          selectionStart: 21,
          selectionEnd: 21,
        }),
      });
      assert.equal(pending.questionValue, 'Does it last 2 years?');
      assert.equal(pending.focusTestId, 'review-requests-question-input');

      // Form submit prevents native page reload and records submitComposer.
      let prevented = false;
      dispatch(containerListeners, 'submit', {
        target: controlTarget('review-requests-composer-form'),
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(pending.submitComposer, true);

      // Watch button click captures watchRequestId, invokes onWatchRequest, restores focus, and mounts.
      const prevMounts = mounts;
      dispatch(containerListeners, 'click', {
        target: controlTarget(
          'review-requests-watch-00000000-0000-4000-8000-000000000001'
        ),
      });
      assert.equal(mounts, prevMounts + 1);
      assert.equal(
        pending.watchRequestId,
        '00000000-0000-4000-8000-000000000001'
      );
      assert.deepEqual(watchRequests, ['00000000-0000-4000-8000-000000000001']);
      assert.equal(
        pending.focusTestId,
        'review-requests-watch-00000000-0000-4000-8000-000000000001'
      );

      // pointerup defers clearing pointerDownActive by one macrotask.
      pointerStates.length = 0;
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('review-requests-sort-newest'),
      });
      assert.deepEqual(pointerStates, [true]);
      dispatch(windowListeners, 'pointerup', {});
      assert.deepEqual(pointerStates, [true]);
      t.mock.timers.runAll();
      assert.deepEqual(pointerStates, [true, false]);

      // pointercancel clears pointerDownActive synchronously.
      pointerStates.length = 0;
      dispatch(containerListeners, 'pointerdown', {
        target: controlTarget('review-requests-sort-newest'),
      });
      dispatch(windowListeners, 'pointercancel', {});
      assert.deepEqual(pointerStates, [true, false]);

      // focusout outside container clears focusTestId.
      dispatch(containerListeners, 'focusout', { relatedTarget: externalNode });
      assert.equal(pending.focusTestId, null);

      // Cleanup detaches all container and window listeners idempotently.
      cleanup();
      cleanup();
      for (const bucket of containerListeners.values()) {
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

  it('replays pending composer fields, filter clicks, submit, and lost focus onto committed DOM', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const dispatchedEvents: string[] = [];
    const clickedButtons: string[] = [];
    const replayOrder: string[] = [];
    let urlVal = '';
    let titleVal = '';
    let questionVal = '';
    let urlFocused = false;
    let questionSelection: [number, number] | null = null;
    let selection: [number, number] | null = null;

    const fakeUrlInput = {
      get value() {
        return urlVal;
      },
      set value(next: string) {
        urlVal = next;
      },
      dispatchEvent(event: Event) {
        dispatchedEvents.push(`url:${event.type}`);
        return true;
      },
      focus() {
        urlFocused = true;
      },
      setSelectionRange(start: number, end: number) {
        selection = [start, end];
      },
    };

    const fakeTitleInput = {
      get value() {
        return titleVal;
      },
      set value(next: string) {
        titleVal = next;
        replayOrder.push(`title:${next}`);
      },
      dispatchEvent(event: Event) {
        dispatchedEvents.push(`title:${event.type}`);
        return true;
      },
      focus() {},
    };

    const fakeQuestionTextarea = {
      get value() {
        return questionVal;
      },
      set value(next: string) {
        questionVal = next;
      },
      dispatchEvent(event: Event) {
        dispatchedEvents.push(`question:${event.type}`);
        return true;
      },
      focus() {},
      setSelectionRange(start: number, end: number) {
        questionSelection = [start, end];
      },
    };

    const makeButton = (id: string) => ({
      focused: false,
      click() {
        clickedButtons.push(id);
        replayOrder.push(`click:${id}`);
      },
      focus() {
        this.focused = true;
      },
    });

    const modeExistingBtn = makeButton('review-requests-mode-existing');
    const sortBtn = makeButton('review-requests-sort-bounty');
    const catBtn = makeButton('review-requests-category-air-conditioners');
    const submitBtn = makeButton('review-requests-submit-btn');

    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="review-requests-mode-existing"]') {
          return modeExistingBtn;
        }
        if (selector === '[data-testid="review-requests-url-input"]') {
          return fakeUrlInput;
        }
        if (selector === '[data-testid="review-requests-title-input"]') {
          return fakeTitleInput;
        }
        if (selector === '[data-testid="review-requests-question-input"]') {
          return fakeQuestionTextarea;
        }
        if (selector === '[data-testid="review-requests-sort-bounty"]') {
          return sortBtn;
        }
        if (
          selector ===
          '[data-testid="review-requests-category-air-conditioners"]'
        ) {
          return catBtn;
        }
        if (selector === '[data-testid="review-requests-submit-btn"]') {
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
      // 1. Replays URL + textarea values + deferred submit + focus + caret selection.
      const pending = createEmptyPendingRequestsInteraction();
      pending.urlValue = 'https://shopee.vn/demo';
      pending.questionValue = 'Is battery life good?';
      pending.selectionFieldTestId = 'review-requests-url-input';
      pending.selectionStart = 22;
      pending.selectionEnd = 22;
      pending.submitComposer = true;
      pending.focusTestId = 'review-requests-url-input';

      const cancelDeferred = replayPendingRequestsInteraction(
        fakeContainer,
        pending
      );
      assert.deepEqual(pending, createEmptyPendingRequestsInteraction());
      assert.equal(urlVal, 'https://shopee.vn/demo');
      assert.equal(questionVal, 'Is battery life good?');
      assert.deepEqual(dispatchedEvents, ['url:input', 'question:input']);
      assert.equal(urlFocused, true);
      assert.deepEqual(selection, [22, 22]);
      assert.deepEqual(clickedButtons, []);

      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, ['review-requests-submit-btn']);
      cancelDeferred();

      // 1b. Selection from url-input must NOT leak onto question-input when focus moved.
      const crossFieldPending = createEmptyPendingRequestsInteraction();
      crossFieldPending.selectionFieldTestId = 'review-requests-url-input';
      crossFieldPending.selectionStart = 18;
      crossFieldPending.selectionEnd = 18;
      crossFieldPending.focusTestId = 'review-requests-question-input';
      replayPendingRequestsInteraction(fakeContainer, crossFieldPending);
      assert.equal(questionSelection, null);

      // 1c. Switching to existing mode chains titleValue strictly before submit click.
      replayOrder.length = 0;
      const existingPending = createEmptyPendingRequestsInteraction();
      existingPending.modeTestId = 'review-requests-mode-existing';
      existingPending.titleValue = 'Daikin Inverter 1HP';
      existingPending.submitComposer = true;
      const cancelExisting = replayPendingRequestsInteraction(
        fakeContainer,
        existingPending
      );
      t.mock.timers.runAll();
      assert.deepEqual(replayOrder, [
        'click:review-requests-mode-existing',
        'title:Daikin Inverter 1HP',
        'click:review-requests-submit-btn',
      ]);
      cancelExisting();

      // 2. Filter button clicks without field edits fire first click synchronously, second deferred.
      clickedButtons.length = 0;
      const filterPending = createEmptyPendingRequestsInteraction();
      filterPending.sortTestId = 'review-requests-sort-bounty';
      filterPending.categoryTestId =
        'review-requests-category-air-conditioners';
      const cancelMulti = replayPendingRequestsInteraction(
        fakeContainer,
        filterPending
      );
      assert.deepEqual(clickedButtons, ['review-requests-sort-bounty']);
      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, [
        'review-requests-sort-bounty',
        'review-requests-category-air-conditioners',
      ]);
      cancelMulti();

      // 3. Does not steal focus from another connected external control.
      const externalControl = { isConnected: true };
      (
        globalThis as unknown as {
          document: { activeElement: unknown };
        }
      ).document.activeElement = externalControl;
      urlFocused = false;
      const focusPending = createEmptyPendingRequestsInteraction();
      focusPending.focusTestId = 'review-requests-url-input';
      replayPendingRequestsInteraction(fakeContainer, focusPending);
      assert.equal(urlFocused, false);

      // 4. Restores focus when activeElement is a detached facade node.
      (
        globalThis as unknown as {
          document: { activeElement: unknown };
        }
      ).document.activeElement = { isConnected: false };
      const detachedActivePending = createEmptyPendingRequestsInteraction();
      detachedActivePending.focusTestId = 'review-requests-url-input';
      replayPendingRequestsInteraction(fakeContainer, detachedActivePending);
      assert.equal(urlFocused, true);

      // 5. Canceling deferred replay before macrotask prevents stale click.
      clickedButtons.length = 0;
      const cancelPending = createEmptyPendingRequestsInteraction();
      cancelPending.sortTestId = 'review-requests-sort-bounty';
      cancelPending.categoryTestId =
        'review-requests-category-air-conditioners';
      const cancelEarly = replayPendingRequestsInteraction(
        fakeContainer,
        cancelPending
      );
      cancelEarly();
      t.mock.timers.runAll();
      assert.deepEqual(clickedButtons, ['review-requests-sort-bounty']);

      // 6. Detached and null containers fail closed safely.
      clickedButtons.length = 0;
      const detachedContainer = {
        ...fakeContainer,
        isConnected: false,
      } as unknown as HTMLElement;
      const detachedPending = createEmptyPendingRequestsInteraction();
      detachedPending.sortTestId = 'review-requests-sort-bounty';
      replayPendingRequestsInteraction(detachedContainer, detachedPending);
      assert.deepEqual(clickedButtons, []);
      replayPendingRequestsInteraction(null, detachedPending);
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

      // Unrelated or default query does not trigger popstate mount.
      mockWindow.location.search = '?utm_source=email&sort=hot';
      for (const listener of [...(listeners.get('popstate') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(popMounts, 0);
      assert.equal(listeners.get('popstate')?.size, 1);

      // Active requests query triggers popstate mount once and detaches.
      mockWindow.location.search = '?category=air-conditioners';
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

  it('renders full SSR facade from requests/page.tsx across vi, en, and cs with containment, 5-star ratings, and crawlable links', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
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
            const safeLocale =
              locale === 'en' || locale === 'cs' ? locale : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: messagesForLocale(safeLocale) as unknown as Record<
                string,
                unknown
              >,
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
      if (req === '@/components/seo/StaticPageJsonLd') {
        return {
          __esModule: true,
          default: () => null,
        };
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
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/review-requests') {
        return {
          listReviewRequests: async () => ({
            requests: SAMPLE_REQUESTS,
            totalOpenCount: 142,
            topRespondents: [SAMPLE_RESPONDENT],
            sort: 'hot' as const,
            schemaReady: true,
          }),
          isReviewRequestsWriteAvailable: async () => true,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const pageMod = await import('../../../app/[locale]/requests/page');
      for (const locale of LOCALES) {
        const msgs = messagesForLocale(locale);
        const element = await pageMod.default({
          params: Promise.resolve({ locale }),
        });
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale,
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: msgs as unknown as Record<string, unknown>,
            },
            element
          )
        );

        assert.ok(html.includes('data-lazy-section="review-requests"'));
        assert.ok(html.includes('id="requests-heading"'));
        assert.ok(html.includes(msgs.requests.heading));
        assert.ok(
          html.includes('data-testid="review-requests-category-filters"')
        );
        assert.ok(html.includes('data-testid="review-requests-feed"'));
        assert.ok(html.includes('rate-stars'));
        assert.ok(html.includes('href="/reviewers/minh-khoa"'));
        assert.ok(html.includes('href="/rewards"'));
        assert.ok(html.includes('href="/inspect?q='));
        assert.ok(html.includes('Minh Khoa N.'));

        for (let i = 0; i < SAMPLE_REQUESTS.length; i += 1) {
          const cardBlock = extractCardBlock(html, SAMPLE_REQUESTS[i]!.id);
          if (i < 4) {
            assert.ok(
              cardBlock.includes('[@media_screen]:[contain:layout_style]')
            );
          } else {
            assert.ok(
              cardBlock.includes('[@media_screen]:[content-visibility:auto]')
            );
            assert.ok(
              cardBlock.includes(
                '[@media_screen]:[contain-intrinsic-block-size:auto_180px]'
              )
            );
          }
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('enforces zero em/en-dashes, 5-star ratings only, zero object-cover, and zero hardcoded hex colors across all touched files', () => {
    for (const [label, src, isSource] of [
      ['LazyReviewRequestsClient.tsx', lazyLoaderSrc, true],
      ['ReviewRequestsClient.tsx', clientSrc, true],
      ['requests/page.tsx', requestsPageSrc, true],
      ['lazy-review-requests-client.test.ts', selfSrc, false],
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
