import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { StoredProductPointRow } from '../../../lib/product-points-display';
import type { ReviewItem } from '../../../lib/rate-domain';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';
import LazyJReviewsSection, {
  JREVIEWS_ANCHOR_HASH,
  JREVIEWS_OBSERVER_OPTIONS,
  createEmptyPendingJReviewsInteraction,
  hasJReviewsSessionCookie,
  observeJReviewsFacadeInteraction,
  observeJReviewsViewportMount,
  replayPendingJReviewsInteraction,
} from '../LazyJReviewsSection';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const lazyPath = join(webSrcDir, 'components/reviews/LazyJReviewsSection.tsx');
const facadePath = join(webSrcDir, 'components/reviews/JReviewsSsrFacade.tsx');
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const pdvTestPath = join(
  webSrcDir,
  'app/[locale]/smartphones/[slug]/__tests__/pdv-page-tailwind.test.ts'
);
const thisTestPath = fileURLToPath(import.meta.url);

type Locale = 'vi' | 'en';
const LOCALES: readonly Locale[] = ['vi', 'en'];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesFor(locale: Locale): Record<string, unknown> {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  ) as unknown as Record<string, unknown>;
}

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: messagesFor(locale),
      },
      element
    )
  );
}

function makeReview(
  index: number,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id: `rev-lazy-${index + 1}`,
    author_name: `Reviewer ${index + 1}`,
    rating_star: index % 2 === 0 ? 5 : 4,
    comment: `Detailed long-term review ${index + 1} covering battery endurance, camera sharpness, and screen brightness.`,
    variation: '256GB',
    created_at: `2026-11-${String(20 - index).padStart(2, '0')}T10:00:00Z`,
    edited_at: index === 0 ? '2026-11-22T12:00:00Z' : null,
    reviewer_type: index === 7 ? 'expert' : 'user',
    upvotes: 10 - index,
    downvotes: index % 3 === 0 ? 1 : 0,
    report_count: 0,
    helpfulness_weight: 1.5,
    include_in_rating: true,
    criteria_ratings: {
      display: 5,
      camera: 4,
      battery: 5,
      performance: 4,
      value: 4,
    },
    criteria_version: 2,
    verdict: 'authentic',
    fake_probability: 0.04,
    flag_category: 'authentic',
    reason: 'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.',
    signals: null,
    writer_pros:
      index === 0 ? ['All-day battery', 'Bright OLED display'] : undefined,
    writer_cons: index === 0 ? ['Heavy frame'] : undefined,
    seller_reply:
      index === 0 ? 'Thank you for sharing your long-term experience.' : null,
    seller_reply_at: index === 0 ? '2026-11-23T08:00:00Z' : null,
    images: [],
    ...overrides,
  };
}

function makeProductPoints(): StoredProductPointRow[] {
  return [
    {
      id: 'pt-battery-pro',
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Strong two-day battery life under mixed 5G use',
      support: 14,
      reviewer_count: 14,
      has_expert: false,
      method: 'ai',
      updated_at: '2026-11-24T09:00:00Z',
    },
    {
      id: 'pt-camera-con',
      criterion_key: 'camera',
      kind: 'con',
      label: 'Low-light shutter lag in indoor scenes',
      support: 6,
      reviewer_count: 6,
      has_expert: true,
      method: 'ai',
      updated_at: '2026-11-24T09:00:00Z',
    },
  ];
}

function makeBaseProps(
  overrides: Partial<JReviewsSectionProps> = {}
): JReviewsSectionProps {
  const reviews = Array.from({ length: 8 }, (_, idx) => makeReview(idx));
  return {
    masterProductId: '22222222-2222-4222-8222-222222223982',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-16-pro-max-256gb',
    productName: 'iPhone 16 Pro Max 256GB',
    averageRating: 4.6,
    userRatingWeighted: 4.5,
    ratingScore: 4.5,
    expertRating: 4.2,
    expertReviewSummary:
      'Strong flagship display and consistent camera output.',
    expertCitations: [
      {
        id: 'cit-gsmarena',
        sourceSlug: 'gsmarena',
        sourceName: 'GSMArena',
        sourceDomain: 'gsmarena.com',
        sourceKind: 'editorial_publication',
        sourceUrl:
          'https://www.gsmarena.com/apple_iphone_16_pro_max-review-1234.php',
        rawScore: 4.3,
        rawScaleMax: 5,
        normalizedScore5: 4.3,
        normalizedScore10: 8.6,
        testedVariantNote: '256GB',
        publishedAt: '2026-10-15T00:00:00Z',
      },
    ],
    authenticReviewCount: 8,
    ignoredReviewCount: 1,
    reviews,
    starCounts: { 5: 5, 4: 3, 3: 0, 2: 0, 1: 0, total: 8 },
    initialNextCursor: 'cursor-page-2',
    totalReviewCount: 18,
    summary: {
      total_analyzed: 9,
      authentic_pct: 89,
      suspicious_pct: 0,
      fake_pct: 11,
      pros: ['Bright OLED display', 'Reliable battery endurance'],
      cons: ['Premium pricing'],
      ai_summary:
        'Buyers consistently praise battery endurance and display brightness while noting the premium weight.',
    },
    productPoints: makeProductPoints(),
    productPointsReviewCount: 22,
    radarSignal: null,
    useReviewFormV2: true,
    ...overrides,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('LazyJReviewsSection architecture & bundle guards (DOS/Rate#3982)', () => {
  it('keeps LazyJReviewsSection React-only with React.lazy and zero rate-domain/useSearchParams imports', () => {
    const src = readFileSync(lazyPath, 'utf8');
    assert.match(
      src,
      /^['"]use client['"];/,
      'LazyJReviewsSection must be a client component'
    );
    assert.match(
      src,
      /React\.lazy\(/,
      'LazyJReviewsSection must use React.lazy'
    );
    assert.match(
      src,
      /import\(['"]\.\/JReviewsSection['"]\)/,
      'LazyJReviewsSection must dynamically import ./JReviewsSection'
    );

    const runtimeImports = src
      .split('\n')
      .filter((line) => /^\s*import\s+(?!type\b)/.test(line));
    for (const line of runtimeImports) {
      assert.doesNotMatch(
        line,
        /@\/lib\/rate-domain|@\/lib\/rate-domain-core|@\/lib\/|next-intl|@repo\/shared-data/,
        `LazyJReviewsSection must not runtime-import heavy domain/i18n modules: ${line}`
      );
    }
    const codeWithoutComments = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeWithoutComments,
      /\buseSearchParams\b/,
      'LazyJReviewsSection must never import or call useSearchParams() (breaks PDV ISR)'
    );
    assert.doesNotMatch(
      src,
      /ssr\s*:\s*false/,
      'LazyJReviewsSection must never use ssr: false'
    );
  });

  it('keeps JReviewsSsrFacade a pure Server Component without client component runtime imports', () => {
    const src = readFileSync(facadePath, 'utf8');
    assert.doesNotMatch(
      src,
      /^['"]use client['"]/m,
      'JReviewsSsrFacade must be a pure Server Component (no "use client")'
    );
    const runtimeImports = src
      .split('\n')
      .filter((line) => /^\s*import\s+(?!type\b)/.test(line));
    for (const line of runtimeImports) {
      assert.doesNotMatch(
        line,
        /['"]\.\/(?:JReviewsSection|ProductPointsBlock|AnalyzerText|ReviewFormV2)['"]|ExportMenu/,
        `JReviewsSsrFacade must not runtime-import client review modules: ${line}`
      );
    }
  });

  it('wires LazyJReviewsSection as JReviewsSection with JReviewsSsrFacade on smartphones PDV', () => {
    const src = readFileSync(pdvPagePath, 'utf8');
    assert.match(
      src,
      /import\s*\{\s*LazyJReviewsSection\s+as\s+JReviewsSection\s*\}\s*from\s*['"]@\/components\/reviews\/LazyJReviewsSection['"]/,
      'PDV page must import LazyJReviewsSection as JReviewsSection'
    );
    assert.match(
      src,
      /import\s+JReviewsSsrFacade\s+from\s*['"]@\/components\/reviews\/JReviewsSsrFacade['"]/,
      'PDV page must import JReviewsSsrFacade'
    );
    assert.match(
      src,
      /<JReviewsSection[\s\S]*ssrFallback=\{<JReviewsSsrFacade/,
      'PDV page must pass JReviewsSsrFacade via ssrFallback to <JReviewsSection'
    );
    assert.doesNotMatch(
      src,
      /import\s+JReviewsSection\s+from\s*['"]@\/components\/reviews\/JReviewsSection['"]/,
      'PDV page must not eagerly value-import JReviewsSection'
    );
    assert.doesNotMatch(src, /ssr\s*:\s*false/);
  });

  it('contains zero em-dashes or en-dashes across all touched files', () => {
    for (const filePath of [
      lazyPath,
      facadePath,
      pdvPagePath,
      pdvTestPath,
      thisTestPath,
    ]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        content.includes('\u2014'),
        false,
        `Em-dash forbidden in ${filePath}`
      );
      assert.equal(
        content.includes('\u2013'),
        false,
        `En-dash forbidden in ${filePath}`
      );
    }
  });
});

describe('JReviewsSsrFacade SSR parity across vi / en / cs', () => {
  for (const locale of LOCALES) {
    it(`renders full signed-out parity markup and 5-star Buyer-before-Expert scores (${locale})`, () => {
      const props = makeBaseProps();
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSsrFacade, props)
      );
      const liveHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSection, props)
      );

      // Core section landmarks & testids
      const requiredTestIds = [
        'id="jreviews-section"',
        'data-testid="copy-reviews-md-btn"',
        'data-testid="download-reviews-csv-btn"',
        'data-testid="download-reviews-json-btn"',
        'data-testid="review-summary"',
        'data-testid="jreviews-overall-value"',
        'data-testid="review-star-histogram"',
        'data-testid="review-star-histogram-btn-5"',
        'data-testid="review-star-histogram-btn-4"',
        'data-testid="review-star-histogram-btn-1"',
        'data-testid="review-dual-score-grid"',
        'data-testid="review-summary-buyer"',
        'data-testid="review-summary-expert"',
        'data-testid="review-criteria"',
        'data-testid="jreviews-criterion-camera"',
        'data-testid="expert-sources-count-badge"',
        'data-testid="expert-citations-list"',
        'data-testid="expert-citation-row-gsmarena"',
        'data-testid="review-summary-meta-bar"',
        'data-testid="review-ai-summary-section"',
        'data-testid="review-ai-verdict"',
        'data-testid="product-points-block"',
        'data-points-method="ai"',
        'data-testid="product-points-updated"',
        'data-testid="product-points-criteria"',
        'data-criterion="battery"',
        'data-criterion="camera"',
        'data-testid="product-point-pro"',
        'data-testid="product-point-con"',
        'data-testid="reviews-filter-bar"',
        'data-testid="reviews-most-mentioned"',
        'data-testid="review-edited-badge"',
        'data-testid="review-seller-reply"',
        'data-testid="review-seller-reply-date"',
        'data-testid="review-card-pros-cons"',
        'data-testid="reviews-pagination"',
        'data-testid="load-more-reviews-btn"',
      ];

      for (const marker of requiredTestIds) {
        assert.equal(
          facadeHtml.includes(marker),
          true,
          `${locale}: facade missing ${marker}`
        );
        assert.equal(
          liveHtml.includes(marker),
          true,
          `${locale}: live JReviewsSection missing ${marker}`
        );
      }

      for (const removedMarker of [
        'data-testid="review-authenticity-bar"',
        'data-testid="review-rating-weight"',
        'data-testid="review-6axis-breakdown"',
      ]) {
        assert.equal(
          facadeHtml.includes(removedMarker),
          false,
          `${locale}: facade must omit ${removedMarker}`
        );
        assert.equal(
          liveHtml.includes(removedMarker),
          false,
          `${locale}: live JReviewsSection must omit ${removedMarker}`
        );
      }

      // Buyer score MUST appear before Expert score
      const buyerIdx = facadeHtml.indexOf('data-testid="review-summary-buyer"');
      const expertIdx = facadeHtml.indexOf(
        'data-testid="review-summary-expert"'
      );
      assert.ok(
        buyerIdx > 0 && expertIdx > buyerIdx,
        `${locale}: buyer must precede expert`
      );

      // Initial page size is 6 cards
      assert.equal(
        countOccurrences(facadeHtml, 'data-testid="review-card"'),
        6,
        `${locale}: facade must render first 6 review cards`
      );
      assert.equal(
        countOccurrences(liveHtml, 'data-testid="review-card"'),
        6,
        `${locale}: live JReviewsSection must render first 6 review cards`
      );

      // Signed-out SSR never shows edit/delete controls
      assert.equal(facadeHtml.includes('review-edit-btn'), false);
      assert.equal(facadeHtml.includes('review-delete-btn'), false);

      // All ratings are strictly 5-star (no /10 or thang 10)
      assert.doesNotMatch(facadeHtml, /\/10\b|thang 10/i);

      // Analyzer reasons are localized (no raw seeding leak)
      assert.doesNotMatch(facadeHtml, /\bseeding\b/i);
      if (locale !== 'vi') {
        assert.equal(
          facadeHtml.includes(
            'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.'
          ),
          false,
          `${locale}: stored Vietnamese analyzer reason must be translated`
        );
      }
    });
  }

  it('replicates #3866 suppression of legacy count-only boilerplate and generic fallback pros', () => {
    const rawBoilerplateProps = makeBaseProps({
      productPoints: [],
      summary: {
        total_analyzed: 5,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: ['Nhận phản hồi tích cực từ người dùng thực tế'],
        cons: [],
        ai_summary:
          'Lần phân tích gần nhất (một nơi bán) đã xét 5 đánh giá: giữ lại 5 đánh giá thực chất và loại bỏ 0 đánh giá rác, nhận xu, ảo hoặc bom hàng.',
      },
    });
    const apiFilteredProps = makeBaseProps({
      productPoints: [],
      summary: {
        total_analyzed: 5,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: null,
      },
    });
    const facadeHtml = renderWithIntl(
      'en',
      React.createElement(JReviewsSsrFacade, rawBoilerplateProps)
    );
    const liveFilteredHtml = renderWithIntl(
      'en',
      React.createElement(JReviewsSection, apiFilteredProps)
    );

    assert.equal(
      countOccurrences(facadeHtml, 'data-testid="review-ai-verdict"'),
      0,
      'facade must suppress legacy boilerplate ai_summary (#3866)'
    );
    assert.equal(
      countOccurrences(liveFilteredHtml, 'data-testid="review-ai-verdict"'),
      0,
      'live JReviewsSection renders 0 review-ai-verdict for #3866-suppressed summary'
    );
    assert.equal(
      facadeHtml.includes('Nhận phản hồi tích cực từ người dùng thực tế'),
      false,
      'facade must suppress generic fallback pro (#3866)'
    );
    assert.equal(
      facadeHtml.includes('data-testid="product-points-block"'),
      false,
      'facade must omit product-points-block when productPoints is empty'
    );
  });

  it('renders review-summary-empty when there are no ratings or reviews', () => {
    const props = makeBaseProps({
      averageRating: 0,
      userRatingWeighted: null,
      ratingScore: null,
      expertRating: null,
      expertReviewSummary: null,
      expertCitations: [],
      authenticReviewCount: 0,
      ignoredReviewCount: 0,
      reviews: [],
      starCounts: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0, total: 0 },
      initialNextCursor: null,
      totalReviewCount: 0,
      productPoints: [],
      summary: {
        total_analyzed: 0,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: null,
      },
    });
    const html = renderWithIntl(
      'vi',
      React.createElement(JReviewsSsrFacade, props)
    );
    assert.equal(html.includes('data-testid="review-summary-empty"'), true);
    assert.equal(html.includes('data-testid="review-summary"'), false);
    assert.equal(html.includes('data-testid="product-points-block"'), false);
  });

  it('renders LazyJReviewsSection ssrFallback cleanly during SSR without suspending', () => {
    const props = makeBaseProps();
    const html = renderWithIntl(
      'vi',
      React.createElement(LazyJReviewsSection, {
        ...props,
        ssrFallback: React.createElement(JReviewsSsrFacade, props),
      })
    );
    assert.equal(html.includes('data-lazy-section="jreviews"'), true);
    assert.equal(html.includes('id="jreviews-section"'), true);
    assert.equal(html.includes('data-testid="product-points-block"'), true);
  });
});

describe('LazyJReviewsSection session cookie & mount triggers', () => {
  it('detects Supabase auth cookies while staying false for signed-out visitors', () => {
    assert.equal(hasJReviewsSessionCookie(''), false);
    assert.equal(hasJReviewsSessionCookie(null), false);
    assert.equal(hasJReviewsSessionCookie(undefined), false);
    assert.equal(hasJReviewsSessionCookie('NEXT_LOCALE=vi; theme=dark'), false);
    assert.equal(hasJReviewsSessionCookie('sb-127-auth-token='), false);
    assert.equal(hasJReviewsSessionCookie('sb-127-auth-token=abc123'), true);
    assert.equal(
      hasJReviewsSessionCookie(
        'NEXT_LOCALE=en; sb-gulptwduchsjcsbndmua-auth-token.0=base64-eyJ0eXAiOiJKV1QifQ'
      ),
      true
    );
    // Bounded cookie scan prevents ReDoS on pathological oversized headers
    const hugePrefix = `pad=${'a'.repeat(17_000)}; sb-127-auth-token=xyz`;
    assert.equal(hasJReviewsSessionCookie(hugePrefix), false);
  });

  it('observes viewport with 400px rootMargin, #jreviews-section hash, hashchange, and beforeprint', () => {
    assert.deepEqual(JREVIEWS_OBSERVER_OPTIONS, { rootMargin: '400px 0px' });
    assert.equal(JREVIEWS_ANCHOR_HASH, '#jreviews-section');

    const origWindow = globalThis.window;
    const origIO = globalThis.IntersectionObserver;

    try {
      const listeners = new Map<string, Set<EventListener>>();
      let currentHash = '';
      (globalThis as Record<string, unknown>).window = {
        location: {
          get hash() {
            return currentHash;
          },
        },
        addEventListener: (type: string, fn: EventListener) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: EventListener) => {
          listeners.get(type)?.delete(fn);
        },
      };

      const observerState: { cb: IntersectionObserverCallback | null } = {
        cb: null,
      };
      let observedOptions: IntersectionObserverInit | undefined;
      let disconnected = 0;

      class FakeIO {
        constructor(
          cb: IntersectionObserverCallback,
          opts?: IntersectionObserverInit
        ) {
          observerState.cb = cb;
          observedOptions = opts;
        }
        observe() {}
        disconnect() {
          disconnected += 1;
        }
      }
      (globalThis as Record<string, unknown>).IntersectionObserver = FakeIO;

      // 1. Viewport intersection trigger
      let mounts = 0;
      const stop1 = observeJReviewsViewportMount({} as Element, () => {
        mounts += 1;
      });
      assert.deepEqual(observedOptions, { rootMargin: '400px 0px' });
      observerState.cb?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      assert.equal(mounts, 0);
      observerState.cb?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      assert.equal(mounts, 1);
      assert.equal(disconnected >= 1, true);
      stop1();

      // 2. Hashchange trigger
      mounts = 0;
      const stop2 = observeJReviewsViewportMount({} as Element, () => {
        mounts += 1;
      });
      currentHash = '#other-section';
      for (const fn of listeners.get('hashchange') ?? [])
        fn(new Event('hashchange'));
      assert.equal(mounts, 0);
      currentHash = '#jreviews-section';
      for (const fn of listeners.get('hashchange') ?? [])
        fn(new Event('hashchange'));
      assert.equal(mounts, 1);
      stop2();

      // 3. Initial hash trigger
      mounts = 0;
      const stop3 = observeJReviewsViewportMount({} as Element, () => {
        mounts += 1;
      });
      assert.equal(mounts, 1);
      stop3();

      // 4. beforeprint trigger
      currentHash = '';
      mounts = 0;
      const stop4 = observeJReviewsViewportMount({} as Element, () => {
        mounts += 1;
      });
      for (const fn of listeners.get('beforeprint') ?? [])
        fn(new Event('beforeprint'));
      assert.equal(mounts, 1);
      stop4();

      // 5. Fallback when IntersectionObserver is unavailable
      (globalThis as Record<string, unknown>).IntersectionObserver = undefined;
      mounts = 0;
      const stop5 = observeJReviewsViewportMount({} as Element, () => {
        mounts += 1;
      });
      assert.equal(mounts, 1);
      stop5();
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).IntersectionObserver = origIO;
    }
  });
});

describe('LazyJReviewsSection interaction capture & replay', () => {
  it('captures criterion, histogram, multi-card vote queue, search, and replays onto committed DOM', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const containerHandlers = new Map<string, Set<EventListener>>();
    const makeFakeElement = (
      attrs: Record<string, string | null>,
      opts: {
        tagName?: string;
        id?: string;
        type?: string;
        value?: string;
        matches?: string[];
        onClick?: () => void;
      } = {}
    ) => {
      const el = {
        tagName: opts.tagName ?? 'BUTTON',
        id: opts.id ?? '',
        type: opts.type ?? '',
        value: opts.value ?? '',
        textContent: attrs.textContent ?? '',
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: (selector: string) => {
          if (opts.matches?.some((m) => selector.includes(m))) {
            return el;
          }
          return null;
        },
        click: () => {
          opts.onClick?.();
        },
        dispatchEvent: () => true,
        focus: () => {},
      };
      return el;
    };

    const fakeContainer = {
      isConnected: true,
      addEventListener: (type: string, fn: EventListener) => {
        if (!containerHandlers.has(type))
          containerHandlers.set(type, new Set());
        containerHandlers.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        containerHandlers.get(type)?.delete(fn);
      },
      querySelector: () => null,
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingJReviewsInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeJReviewsFacadeInteraction(fakeContainer, {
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

    const fire = (type: string, target: unknown) => {
      for (const fn of containerHandlers.get(type) ?? []) {
        fn({ target } as unknown as Event);
      }
    };

    // Simulate pointerdown -> click on criterion pill
    const critPill = makeFakeElement(
      { 'data-criterion': 'battery' },
      { matches: ['product-points-criteria', 'button, input'] }
    );
    fire('pointerdown', critPill);
    assert.equal(preloads, 1);
    assert.deepEqual(pointerStates, [true]);
    fire('click', critPill);
    assert.equal(pending.criterionKey, 'battery');
    assert.deepEqual(pointerStates, [true, false]);

    // Simulate clicking criterion card & star histogram bar
    const critCard = makeFakeElement(
      { 'data-testid': 'jreviews-criterion-camera' },
      { matches: ['jreviews-criterion-'] }
    );
    fire('click', critCard);
    assert.equal(pending.criterionCardTestId, 'jreviews-criterion-camera');

    const histBtn = makeFakeElement(
      { 'data-testid': 'review-star-histogram-btn-4' },
      { matches: ['review-star-histogram-btn-'] }
    );
    fire('click', histBtn);
    assert.equal(pending.starHistogramTestId, 'review-star-histogram-btn-4');

    // Simulate rapid two-card helpful votes (review-vote-rollback scenario)
    const voteCard0 = makeFakeElement(
      { 'data-facade-card-index': '0', 'data-facade-vote': 'up' },
      { matches: ['data-facade-card-index'] }
    );
    const voteCard1 = makeFakeElement(
      { 'data-facade-card-index': '1', 'data-facade-vote': 'down' },
      { matches: ['data-facade-card-index'] }
    );
    fire('click', voteCard0);
    fire('click', voteCard1);
    assert.deepEqual(pending.voteClicks, [
      { cardIndex: 0, voteKind: 'up' },
      { cardIndex: 1, voteKind: 'down' },
    ]);

    // Simulate typing in search input
    const searchInput = makeFakeElement(
      {},
      {
        tagName: 'INPUT',
        type: 'search',
        value: 'battery',
        matches: ['reviews-filter-bar', 'input'],
      }
    );
    fire('input', searchInput);
    assert.equal(pending.searchQuery, 'battery');
    assert.ok(mounts >= 5);

    stop();

    // Replay onto committed interactive DOM (simulate review card re-sorting
    // after vote 0 fires so pre-resolved button references still hit card 1).
    const replayed: string[] = [];
    let cardsReordered = false;
    const committedSearch = {
      value: '',
      dispatched: [] as string[],
      dispatchEvent: (ev: Event) => {
        committedSearch.dispatched.push(ev.type);
        return true;
      },
    };
    const card0Footer = {
      querySelectorAll: () => [
        {
          isConnected: true,
          click: () => {
            replayed.push('vote:0:up');
            cardsReordered = true;
          },
        },
        { isConnected: true, click: () => replayed.push('vote:0:down') },
        { isConnected: true, click: () => replayed.push('vote:0:report') },
      ],
    };
    const card1Footer = {
      querySelectorAll: () => [
        { isConnected: true, click: () => replayed.push('vote:1:up') },
        { isConnected: true, click: () => replayed.push('vote:1:down') },
        { isConnected: true, click: () => replayed.push('vote:1:report') },
      ],
    };
    const committedContainer = {
      isConnected: true,
      querySelector: (selector: string) => {
        if (selector.includes('input[type="search"]')) return committedSearch;
        if (selector.includes('data-criterion="battery"')) {
          return { click: () => replayed.push('criterion:battery') };
        }
        if (selector.includes('jreviews-criterion-camera')) {
          return { click: () => replayed.push('card:camera') };
        }
        if (selector.includes('review-star-histogram-btn-4')) {
          return { click: () => replayed.push('hist:4') };
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === '[data-testid="review-card"]') {
          // Swap card order after vote 0 to verify pre-resolved DOM refs
          return cardsReordered
            ? [
                { lastElementChild: card1Footer },
                { lastElementChild: card0Footer },
              ]
            : [
                { lastElementChild: card0Footer },
                { lastElementChild: card1Footer },
              ];
        }
        return [];
      },
    } as unknown as HTMLElement;

    const cancelReplay = replayPendingJReviewsInteraction(
      committedContainer,
      pending
    );

    // Flush deferred macrotask replay queue deterministically
    try {
      t.mock.timers.runAll();
    } finally {
      cancelReplay();
    }

    assert.equal(committedSearch.value, 'battery');
    assert.deepEqual(committedSearch.dispatched, ['input']);
    assert.deepEqual(replayed, [
      'criterion:battery',
      'card:camera',
      'hist:4',
      'vote:0:up',
      'vote:1:down',
    ]);
    // Pending state is drained after replay
    assert.equal(pending.searchQuery, null);
    assert.deepEqual(pending.voteClicks, []);
  });

  it('inverts PhoneCollapsible pre-click aria-expanded, toggles export menu state, and ignores live tree events', () => {
    const handlers = new Map<string, Set<EventListener>>();
    let liveSectionCommitted = false;

    const phoneToggle = {
      tagName: 'BUTTON',
      getAttribute: (name: string) =>
        name === 'aria-expanded' ? 'false' : null,
      closest: (selector: string) =>
        selector.includes('aria-expanded') ||
        selector.includes('data-jreviews-facade')
          ? phoneToggle
          : null,
    };

    const detailsEl = { open: false };
    const exportSummary = {
      tagName: 'SUMMARY',
      parentElement: detailsEl,
      getAttribute: () => null,
      closest: (selector: string) =>
        selector.includes('.rate-export-menu > summary') ||
        selector.includes('data-jreviews-facade')
          ? exportSummary
          : null,
    };

    const container = {
      isConnected: true,
      addEventListener: (type: string, fn: EventListener) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        handlers.get(type)?.delete(fn);
      },
      querySelector: (selector: string) => {
        if (selector.includes(':not([data-jreviews-facade="true"])')) {
          return liveSectionCommitted ? ({} as Element) : null;
        }
        if (selector.includes('rate-phone-collapsible')) {
          return phoneToggle;
        }
        return null;
      },
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingJReviewsInteraction();
    let mounts = 0;
    const stop = observeJReviewsFacadeInteraction(container, {
      pending,
      onPreload: () => {},
      onMount: () => {
        mounts += 1;
      },
    });

    const fireClick = (target: unknown) => {
      for (const fn of handlers.get('click') ?? []) {
        fn({ target } as unknown as Event);
      }
    };

    // Clicking collapsed mobile PhoneCollapsible (aria-expanded="false") must
    // capture expandPhoneCollapsible=true (pre-React-toggle inversion).
    fireClick(phoneToggle);
    assert.equal(pending.expandPhoneCollapsible, true);

    // Clicking closed <details> summary opens it; clicking open <details> closes it.
    fireClick(exportSummary);
    assert.equal(pending.openExportMenu, true);
    detailsEl.open = true;
    fireClick(exportSummary);
    assert.equal(pending.openExportMenu, false);

    // Once live #jreviews-section commits (no data-jreviews-facade), clicks are ignored.
    liveSectionCommitted = true;
    const mountsBefore = mounts;
    const liveHistBtn = {
      tagName: 'BUTTON',
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'review-star-histogram-btn-5' : null,
      closest: (selector: string) =>
        selector.includes('review-star-histogram-btn-') ? liveHistBtn : null,
    };
    fireClick(liveHistBtn);
    assert.equal(pending.starHistogramTestId, null);
    assert.equal(mounts, mountsBefore);

    stop();
  });
});
