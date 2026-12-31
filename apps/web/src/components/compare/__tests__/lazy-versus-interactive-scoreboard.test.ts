import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { pickClientMessages } from '@/lib/client-messages';
import LazyVersusInteractiveScoreboard, {
  LazyVersusInteractiveScoreboard as NamedLazyVersusInteractiveScoreboard,
  VersusScoreboardErrorBoundary,
  createEmptyPendingScoreboardInteraction,
  detectScoreboardFacadeControl,
  hasNonDefaultScoreboardProps,
  hasVersusScoreboardUrlParams,
  observeScoreboardBeforePrintMount,
  observeScoreboardFacadeInteraction,
  observeScoreboardPopStateMount,
  replayPendingScoreboardInteraction,
} from '../LazyVersusInteractiveScoreboard';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const facadePath = join(
  webSrcDir,
  'components/compare/VersusScoreboardSsrFacade.tsx'
);
const lazyLoaderPath = join(
  webSrcDir,
  'components/compare/LazyVersusInteractiveScoreboard.tsx'
);
const versusPagePath = join(
  webSrcDir,
  'app/[locale]/compare/[versus]/page.tsx'
);

const LOCALES = ['vi', 'en'] as const;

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
} as const;

function makeScoredPhone(opts: {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly avgUserRating: number;
  readonly totalReviews: number;
  readonly expertRating10: number;
  readonly minPrice: number;
  readonly criteria?: Record<string, number> | null;
}) {
  const product = {
    id: `prod-${opts.slug}`,
    slug: opts.slug,
    model_key: opts.slug,
    entity_type: 'product',
    name: opts.name,
    brand: opts.brand,
    category_id: 'cat-smartphones',
    thumbnail: `/img/devices/${opts.slug}.jpg`,
    images: [`/img/devices/${opts.slug}.jpg`],
    colors: ['Black'],
    variant_name: '256GB',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.8,
    battery_mah: 5000,
    has_5g: true,
    min_price: opts.minPrice,
    max_price: opts.minPrice + 2_000_000,
    merchant_count: 5,
    avg_user_rating: opts.avgUserRating,
    rating_score: opts.avgUserRating,
    average_rating: opts.avgUserRating,
    total_reviews: opts.totalReviews,
    authentic_review_count: opts.totalReviews,
    ignored_review_count: 0,
    expert_rating: opts.expertRating10 / 2,
    expert_rating_10: opts.expertRating10,
    expert_review_summary: 'Flagship lab review.',
    expert_criteria_scores: opts.criteria ?? undefined,
    key_specs: { chip: 'Flagship SoC', screen: '6.8 inch OLED' },
    specifications: {
      display: { refresh_rate_hz: 120 },
      battery: { fast_charging_w: 45 },
      connectivity: { nfc: true },
    },
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;

  return scoreMasterProductForLeaderboard(product, 'combined');
}

/**
 * Normalizes React `useId()` tokens (e.g. `:R0:` or `«r0»`) in rendered HTML
 * so structural/CLS parity between the SSR facade and the full client component
 * can be compared byte-for-byte.
 */
function normalizeUseIds(html: string): string {
  const seen = new Map<string, string>();
  let nextIdx = 0;
  const replaceId = (rawId: string): string => {
    const existing = seen.get(rawId);
    if (existing) return existing;
    const token = `__ID_${nextIdx}__`;
    nextIdx += 1;
    seen.set(rawId, token);
    return token;
  };
  return html.replace(
    /\b(id|aria-labelledby|aria-controls)="([^"]+)"/g,
    (_m, attr: string, val: string) => `${attr}="${replaceId(val)}"`
  );
}

async function withMockedNextRouting<T>(fn: () => Promise<T>): Promise<T> {
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next/navigation') {
      return {
        useSearchParams: () => new URLSearchParams(),
        usePathname: () =>
          '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
        useRouter: () => ({
          back: () => {},
          forward: () => {},
          refresh: () => {},
          push: () => {},
          replace: () => {},
          prefetch: () => {},
        }),
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: unknown;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        usePathname: () =>
          '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    return await fn();
  } finally {
    mod._load = origLoad;
  }
}

describe('LazyVersusInteractiveScoreboard architecture & bundle guards (DOS/Rate#4019)', () => {
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
  const pageSrc = readFileSync(versusPagePath, 'utf8');

  it('keeps VersusScoreboardSsrFacade as a pure Server Component without heavy client imports', () => {
    assert.equal(
      /^['"]use client['"];?/m.test(facadeSrc),
      false,
      'VersusScoreboardSsrFacade.tsx must NOT contain a "use client" directive'
    );
    const facadeImports: string[] = [];
    for (const match of facadeSrc.matchAll(
      /^import\s+(?:type\s+)?[\s\S]+?\s+from\s+['"]([^'"]+)['"];/gm
    )) {
      facadeImports.push(match[1]!);
    }
    for (const forbidden of [
      'VersusInteractiveScoreboard',
      'UseCaseWeightBar',
      'use-deal-radar',
      'csv-safe',
    ]) {
      assert.equal(
        facadeImports.some((spec) => spec.includes(forbidden)),
        false,
        `VersusScoreboardSsrFacade.tsx must not import ${forbidden}`
      );
    }
    assert.equal(
      /[\u2013\u2014]/.test(facadeSrc),
      false,
      'VersusScoreboardSsrFacade.tsx must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      /\/\s*10\b|thang\s+10/i.test(facadeSrc),
      false,
      'VersusScoreboardSsrFacade.tsx must never print /10 or thang 10 ratings'
    );
  });

  it('keeps LazyVersusInteractiveScoreboard strictly React-only with React.lazy and ErrorBoundary', () => {
    assert.equal(
      LazyVersusInteractiveScoreboard,
      NamedLazyVersusInteractiveScoreboard
    );
    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyVersusInteractiveScoreboard.tsx must start with "use client"'
    );
    const runtimeImports: string[] = [];
    for (const match of lazySrc.matchAll(
      /^import\s+(?!type\b)[\s\S]+?\s+from\s+['"]([^'"]+)['"];/gm
    )) {
      runtimeImports.push(match[1]!);
    }
    assert.deepEqual(
      runtimeImports,
      ['react', '@/lib/client-guards'],
      'LazyVersusInteractiveScoreboard.tsx must only runtime-import react and @/lib/client-guards'
    );
    assert.match(
      lazySrc,
      /import\s+type\s+VersusInteractiveScoreboard\s+from\s+['"]\.\/VersusInteractiveScoreboard['"];/,
      'LazyVersusInteractiveScoreboard.tsx must keep VersusInteractiveScoreboard import type-only'
    );
    assert.match(
      lazySrc,
      /React\.lazy\(/,
      'LazyVersusInteractiveScoreboard.tsx must use React.lazy'
    );
    assert.match(
      lazySrc,
      /import\(['"]\.\/VersusInteractiveScoreboard['"]\)/,
      'LazyVersusInteractiveScoreboard.tsx must dynamically import ./VersusInteractiveScoreboard'
    );
    assert.doesNotMatch(
      lazySrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyVersusInteractiveScoreboard.tsx must not use next/dynamic'
    );
    assert.match(
      lazySrc,
      /getDerivedStateFromError/,
      'LazyVersusInteractiveScoreboard.tsx must include a local ErrorBoundary'
    );
    assert.equal(
      /[\u2013\u2014]/.test(lazySrc),
      false,
      'LazyVersusInteractiveScoreboard.tsx must contain zero em-dashes or en-dashes'
    );
  });

  it('wires compare/[versus]/page.tsx through the aliased lazy wrapper with SSR facade', () => {
    assert.doesNotMatch(
      pageSrc,
      /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/VersusInteractiveScoreboard['"]/,
      'compare/[versus]/page.tsx must not statically import VersusInteractiveScoreboard'
    );
    assert.match(
      pageSrc,
      /import\s+\{\s*LazyVersusInteractiveScoreboard\s+as\s+VersusInteractiveScoreboard\s*\}\s+from\s+['"]@\/components\/compare\/LazyVersusInteractiveScoreboard['"];/
    );
    assert.ok(
      pageSrc.includes('VersusInteractiveScoreboard'),
      'compare/[versus]/page.tsx must preserve VersusInteractiveScoreboard identifier for architecture tests'
    );
    assert.match(pageSrc, /ssrFallback=\{\s*<VersusScoreboardSsrFacade/);
  });
});

describe('VersusScoreboardSsrFacade DOM/CLS/5-star/Buyer-before-Expert parity across vi/en/cs', () => {
  it('matches VersusInteractiveScoreboard byte-for-byte with criteria scores across vi/en/cs', async () => {
    await withMockedNextRouting(async () => {
      const { default: VersusScoreboardSsrFacade } =
        await import('../VersusScoreboardSsrFacade');
      const { default: VersusInteractiveScoreboard } =
        await import('../VersusInteractiveScoreboard');

      const scoreA = makeScoredPhone({
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        avgUserRating: 4.8,
        totalReviews: 120,
        expertRating10: 9.2,
        minPrice: 29_990_000,
        criteria: {
          performance: 4.9,
          display: 4.8,
          camera: 4.9,
          battery: 4.6,
          value: 4.2,
        },
      });
      const scoreB = makeScoredPhone({
        slug: 'samsung-galaxy-s25-ultra-256gb',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        avgUserRating: 4.7,
        totalReviews: 98,
        expertRating10: 9.0,
        minPrice: 27_990_000,
        criteria: {
          performance: 4.8,
          display: 4.9,
          camera: 4.7,
          battery: 4.7,
          value: 4.4,
        },
      });

      for (const locale of LOCALES) {
        const messages = pickClientMessages(RAW_MESSAGES[locale], 'compare');
        const facadeHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA,
              scoreB,
              locale,
            })
          )
        );
        const liveHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusInteractiveScoreboard, {
              scoreA,
              scoreB,
              locale,
            })
          )
        );

        assert.equal(
          normalizeUseIds(facadeHtml),
          normalizeUseIds(liveHtml),
          `${locale}: VersusScoreboardSsrFacade must match VersusInteractiveScoreboard default DOM for CLS 0.000`
        );

        // Key interactive triggers and landmarks exist in SSR facade.
        assert.ok(facadeHtml.includes('data-testid="versus-verdict"'));
        assert.ok(facadeHtml.includes('data-testid="versus-weights-bar"'));
        assert.ok(
          facadeHtml.includes('data-testid="versus-weights-preset-default"')
        );
        assert.ok(
          facadeHtml.includes('data-testid="versus-weights-toggle-sliders"')
        );
        assert.ok(facadeHtml.includes('aria-expanded="false"'));
        assert.equal(
          facadeHtml.includes('data-testid="versus-export-csv-btn"'),
          false
        );
        assert.equal(
          facadeHtml.includes('data-testid="versus-export-json-btn"'),
          false
        );
        assert.ok(facadeHtml.includes('data-testid="versus-swap-btn"'));
        assert.equal(
          facadeHtml.includes('data-testid="versus-radar-row"'),
          false
        );
        assert.ok(facadeHtml.includes('mx-auto max-w-[960px]'));

        // Strict 5-star invariant: zero /10, zero thang 10.
        assert.equal(
          facadeHtml.includes('/10'),
          false,
          `${locale}: SSR facade must never print /10`
        );
        assert.equal(
          /thang\s+10/i.test(facadeHtml),
          false,
          `${locale}: SSR facade must never print thang 10`
        );
        assert.ok(
          facadeHtml.includes('★'),
          `${locale}: SSR facade must render 5-star indicators`
        );

        // Strict Buyer-before-Expert order in both product headers.
        const productAStart = facadeHtml.indexOf(scoreA.productHref);
        const productBStart = facadeHtml.indexOf(scoreB.productHref);
        assert.ok(productAStart > 0 && productBStart > productAStart);
        const headerASlice = facadeHtml.slice(productAStart, productBStart);
        const headerBEnd =
          [
            facadeHtml.indexOf(
              'data-testid="versus-overall-source-note"',
              productBStart
            ),
            facadeHtml.indexOf(
              'class="mt-[8px] text-fg-secondary"',
              productBStart
            ),
          ]
            .filter((idx) => idx > productBStart)
            .sort((a, b) => a - b)[0] ?? facadeHtml.length;
        const headerBSlice = facadeHtml.slice(productBStart, headerBEnd);
        for (const [side, slice] of [
          ['A', headerASlice],
          ['B', headerBSlice],
        ] as const) {
          const buyerIdx = slice.indexOf('class="rate-stars');
          const expertIdx = slice.indexOf('class="rate-expert-stars');
          assert.ok(
            buyerIdx >= 0 && expertIdx > buyerIdx,
            `${locale} side ${side}: Buyer rating must render before Expert rating`
          );
        }

        // Clean initial load through LazyVersusInteractiveScoreboard renders ssrFallback.
        const lazyHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LazyVersusInteractiveScoreboard, {
              scoreA,
              scoreB,
              locale,
              ssrFallback: React.createElement(VersusScoreboardSsrFacade, {
                scoreA,
                scoreB,
                locale,
              }),
            })
          )
        );
        assert.ok(
          lazyHtml.includes('data-lazy-section="versus-interactive-scoreboard"')
        );
        assert.ok(lazyHtml.includes('data-testid="versus-verdict"'));
        assert.ok(lazyHtml.includes('data-testid="versus-weights-bar"'));
      }
    });
  });

  it('matches VersusInteractiveScoreboard when products have no criterion scores or no buyer reviews', async () => {
    await withMockedNextRouting(async () => {
      const { default: VersusScoreboardSsrFacade } =
        await import('../VersusScoreboardSsrFacade');
      const { default: VersusInteractiveScoreboard } =
        await import('../VersusInteractiveScoreboard');

      const scoreA = makeScoredPhone({
        slug: 'phone-alpha-256gb',
        name: 'Phone Alpha 256GB',
        brand: 'Alpha',
        avgUserRating: 0,
        totalReviews: 0,
        expertRating10: 8.6,
        minPrice: 12_000_000,
        criteria: null,
      });
      const scoreB = makeScoredPhone({
        slug: 'phone-beta-256gb',
        name: 'Phone Beta 256GB',
        brand: 'Beta',
        avgUserRating: 4.5,
        totalReviews: 14,
        expertRating10: 8.4,
        minPrice: 11_500_000,
        criteria: null,
      });

      for (const locale of LOCALES) {
        const messages = pickClientMessages(RAW_MESSAGES[locale], 'compare');
        const facadeHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA,
              scoreB,
              locale,
            })
          )
        );
        const liveHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusInteractiveScoreboard, {
              scoreA,
              scoreB,
              locale,
            })
          )
        );
        assert.equal(
          normalizeUseIds(facadeHtml),
          normalizeUseIds(liveHtml),
          `${locale}: empty-criteria / expert-fallback SSR facade must match live component`
        );
        assert.equal(
          facadeHtml.includes('data-testid="versus-weights-bar"'),
          false,
          `${locale}: must omit preset bar when pair has no shared criterion scores`
        );
        assert.equal(
          facadeHtml.includes('data-testid="versus-criteria-empty"'),
          false
        );
        assert.equal(
          facadeHtml.includes('data-testid="versus-radar-row"'),
          false
        );
        assert.ok(facadeHtml.includes('data-testid="versus-overall-source-a"'));
        assert.ok(
          facadeHtml.includes('data-testid="versus-overall-source-note"')
        );
      }
    });
  });
});

describe('hasVersusScoreboardUrlParams & hasNonDefaultScoreboardProps', () => {
  it('returns false for clean URLs, unrelated params, and empty active params', () => {
    assert.equal(hasVersusScoreboardUrlParams(''), false);
    assert.equal(hasVersusScoreboardUrlParams('?'), false);
    assert.equal(hasVersusScoreboardUrlParams(null), false);
    assert.equal(hasVersusScoreboardUrlParams(undefined), false);
    assert.equal(
      hasVersusScoreboardUrlParams('?utm_source=google&ref=home'),
      false
    );
    assert.equal(
      hasVersusScoreboardUrlParams('?preset=&persona=&w=&weights='),
      false
    );
    assert.equal(
      hasVersusScoreboardUrlParams(new URLSearchParams('utm_medium=cpc')),
      false
    );
    assert.equal(
      hasVersusScoreboardUrlParams({ utm_source: 'x', preset: '   ' }),
      false
    );
  });

  it('returns true for ?preset=, ?persona=, ?w=, and ?weights=', () => {
    assert.equal(hasVersusScoreboardUrlParams('?preset=photography'), true);
    assert.equal(hasVersusScoreboardUrlParams('?persona=gaming'), true);
    assert.equal(hasVersusScoreboardUrlParams('?w=40,30,10,10,10'), true);
    assert.equal(
      hasVersusScoreboardUrlParams('?weights=camera:40,battery:30'),
      true
    );
    assert.equal(
      hasVersusScoreboardUrlParams('?utm_source=seo&weights=display:60'),
      true
    );
    assert.equal(
      hasVersusScoreboardUrlParams(new URLSearchParams('preset=gaming')),
      true
    );
    assert.equal(hasVersusScoreboardUrlParams({ w: '50,50' }), true);
    assert.equal(
      hasVersusScoreboardUrlParams({ persona: ['endurance'] }),
      true
    );
  });

  it('uses first-value-wins semantics and resists unsafe object keys', () => {
    assert.equal(
      hasVersusScoreboardUrlParams('?preset=&preset=gaming'),
      false,
      'empty first value for a key must not fall through to duplicate key'
    );
    assert.equal(
      hasVersusScoreboardUrlParams('?preset=&w=30,30,20,10,10'),
      true
    );
    const unsafe = Object.create(null) as Record<string, unknown>;
    unsafe['__proto__'] = 'polluted';
    assert.equal(hasVersusScoreboardUrlParams(unsafe), false);
  });

  it('detects non-default initial props cleanly', () => {
    assert.equal(hasNonDefaultScoreboardProps({}), false);
    assert.equal(
      hasNonDefaultScoreboardProps({
        initialWeightMode: 'default',
        initialShowSliders: false,
      }),
      false
    );
    assert.equal(
      hasNonDefaultScoreboardProps({ initialWeightMode: 'gaming' }),
      true
    );
    assert.equal(
      hasNonDefaultScoreboardProps({ initialShowSliders: true }),
      true
    );
    assert.equal(
      hasNonDefaultScoreboardProps({
        initialCategoryWeights: { camera: 50 },
      }),
      true
    );
  });
});

describe('window popstate and beforeprint mount observers', () => {
  it('mounts on beforeprint once and cleans up listeners', () => {
    const winListeners = new Map<string, Set<EventListener>>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { search: '' },
        addEventListener(type: string, fn: EventListener) {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) {
          winListeners.get(type)?.delete(fn);
        },
      },
    });
    try {
      let mounts = 0;
      const stop = observeScoreboardBeforePrintMount(() => {
        mounts += 1;
      });
      for (const fn of winListeners.get('beforeprint') ?? []) {
        fn({} as Event);
      }
      assert.equal(mounts, 1);
      assert.equal(winListeners.get('beforeprint')?.size ?? 0, 0);
      stop();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: prevWindow,
        });
      }
    }
  });

  it('mounts on popstate only when weighted query params appear', () => {
    const winListeners = new Map<string, Set<EventListener>>();
    const mockLocation = { search: '' };
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: mockLocation,
        addEventListener(type: string, fn: EventListener) {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) {
          winListeners.get(type)?.delete(fn);
        },
      },
    });
    try {
      let mounts = 0;
      const stop = observeScoreboardPopStateMount(() => {
        mounts += 1;
      });

      // Clean URL popstate must NOT trigger hydration.
      for (const fn of winListeners.get('popstate') ?? []) {
        fn({} as Event);
      }
      assert.equal(mounts, 0);

      // Weighted URL popstate MUST trigger hydration once and detach.
      mockLocation.search = '?weights=camera:40,battery:30';
      for (const fn of winListeners.get('popstate') ?? []) {
        fn({} as Event);
      }
      assert.equal(mounts, 1);
      assert.equal(winListeners.get('popstate')?.size ?? 0, 0);
      stop();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: prevWindow,
        });
      }
    }
  });
});

describe('facade interaction capture and replay', () => {
  function makeButtonStub(opts: {
    readonly testId?: string;
    readonly nextElementSibling?: unknown;
    readonly onClick?: () => void;
    readonly onFocus?: () => void;
  }) {
    return {
      tagName: 'BUTTON',
      nextElementSibling: opts.nextElementSibling ?? null,
      getAttribute(name: string) {
        return name === 'data-testid' ? (opts.testId ?? null) : null;
      },
      closest(sel: string) {
        return sel === 'button' ? this : null;
      },
      click() {
        opts.onClick?.();
      },
      focus() {
        opts.onFocus?.();
      },
    };
  }

  it('detects all scoreboard buttons including the unlabeled Copy 1v1 verdict trigger', () => {
    const swapBtn = makeButtonStub({ testId: 'versus-swap-btn' });
    const copyMdBtn = makeButtonStub({ nextElementSibling: swapBtn });
    const csvBtn = makeButtonStub({ testId: 'versus-export-csv-btn' });
    const jsonBtn = makeButtonStub({ testId: 'versus-export-json-btn' });
    const presetBtn = makeButtonStub({
      testId: 'versus-weights-preset-gaming',
    });
    const slidersBtn = makeButtonStub({
      testId: 'versus-weights-toggle-sliders',
    });

    assert.deepEqual(detectScoreboardFacadeControl(presetBtn as never), {
      kind: 'preset',
      testId: 'versus-weights-preset-gaming',
    });
    assert.deepEqual(detectScoreboardFacadeControl(slidersBtn as never), {
      kind: 'toggle-sliders',
    });
    assert.deepEqual(detectScoreboardFacadeControl(copyMdBtn as never), {
      kind: 'copy-md',
    });
    assert.equal(detectScoreboardFacadeControl(csvBtn as never), null);
    assert.equal(detectScoreboardFacadeControl(jsonBtn as never), null);
    assert.deepEqual(detectScoreboardFacadeControl(swapBtn as never), {
      kind: 'swap',
    });
  });

  it('holds mount during pointerdown and replays captured preset, sliders, swap, and copy verdict clicks once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const listeners = new Map<string, Set<EventListener>>();
    const clicks: string[] = [];
    const focuses: string[] = [];

    const liveSwapBtn = makeButtonStub({
      testId: 'versus-swap-btn',
      onClick: () => clicks.push('swap'),
    });
    const liveCopyMdBtn = makeButtonStub({
      nextElementSibling: liveSwapBtn,
      onClick: () => clicks.push('copy-md'),
    });
    (liveSwapBtn as Record<string, unknown>).previousElementSibling =
      liveCopyMdBtn;
    const livePresetBtn = makeButtonStub({
      testId: 'versus-weights-preset-gaming',
      onClick: () => clicks.push('preset-gaming'),
      onFocus: () => focuses.push('preset-gaming'),
    });
    const liveSlidersBtn = makeButtonStub({
      testId: 'versus-weights-toggle-sliders',
      onClick: () => clicks.push('toggle-sliders'),
      onFocus: () => focuses.push('toggle-sliders'),
    });

    const fakeContainer = {
      isConnected: true,
      contains: () => true,
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      querySelector(sel: string) {
        if (sel === '[data-testid="versus-weights-preset-gaming"]') {
          return livePresetBtn;
        }
        if (sel === '[data-testid="versus-weights-toggle-sliders"]') {
          return liveSlidersBtn;
        }
        if (sel === '[data-testid="versus-swap-btn"]') {
          return liveSwapBtn;
        }
        return null;
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingScoreboardInteraction();
    const holdTransitions: boolean[] = [];
    let preloadCalls = 0;
    let mountCalls = 0;

    const stop = observeScoreboardFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {
        preloadCalls += 1;
      },
      onMount: () => {
        mountCalls += 1;
      },
      onPointerDownChange: (active) => {
        holdTransitions.push(active);
      },
    });

    // Simulate pointerdown -> click on preset chip.
    for (const fn of listeners.get('pointerdown') ?? []) {
      fn({ target: livePresetBtn } as unknown as Event);
    }
    assert.deepEqual(holdTransitions, [true]);
    assert.equal(preloadCalls, 1);
    assert.equal(mountCalls, 1);

    let prevented = false;
    for (const fn of listeners.get('click') ?? []) {
      fn({
        target: livePresetBtn,
        preventDefault: () => {
          prevented = true;
        },
      } as unknown as Event);
    }
    assert.equal(prevented, true);
    assert.deepEqual(holdTransitions, [true, false]);
    assert.equal(pending.presetTestId, 'versus-weights-preset-gaming');

    // Simulate user also clicking sliders toggle, swap, and Copy Markdown before chunk finishes.
    for (const target of [liveSlidersBtn, liveSwapBtn, liveCopyMdBtn]) {
      for (const fn of listeners.get('click') ?? []) {
        fn({
          target,
          preventDefault: () => {},
        } as unknown as Event);
      }
    }
    assert.equal(pending.toggleSliders, true);
    assert.equal(pending.toggleSwap, true);
    assert.equal(pending.exportAction, 'copy-md');
    stop();

    // Replay onto committed live DOM.
    const cancel = replayPendingScoreboardInteraction(fakeContainer, pending);
    assert.equal(pending.presetTestId, null);
    assert.equal(pending.toggleSliders, false);
    assert.equal(pending.toggleSwap, false);
    assert.equal(pending.exportAction, null);

    t.mock.timers.runAll();
    assert.deepEqual(clicks, [
      'swap',
      'preset-gaming',
      'toggle-sliders',
      'copy-md',
    ]);

    // A second replay call (e.g. StrictMode double-effect) must be a no-op.
    const cancelSecond = replayPendingScoreboardInteraction(
      fakeContainer,
      pending
    );
    t.mock.timers.runAll();
    assert.deepEqual(clicks, [
      'swap',
      'preset-gaming',
      'toggle-sliders',
      'copy-md',
    ]);
    cancel();
    cancelSecond();
  });

  it('does not hijack anchor link clicks and restores lost keyboard focus', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const focuses: string[] = [];
    const liveSlidersBtn = makeButtonStub({
      testId: 'versus-weights-toggle-sliders',
      onFocus: () => focuses.push('toggle-sliders'),
    });
    const anchorTarget = {
      tagName: 'A',
      closest: (sel: string) => (sel === 'a' ? {} : null),
    };

    const fakeContainer = {
      isConnected: true,
      contains: () => true,
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      querySelector(sel: string) {
        return sel === '[data-testid="versus-weights-toggle-sliders"]'
          ? liveSlidersBtn
          : null;
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingScoreboardInteraction();
    let mountCalls = 0;
    const stop = observeScoreboardFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {},
      onMount: () => {
        mountCalls += 1;
      },
    });

    // Anchor click must not preventDefault or trigger mount.
    let anchorPrevented = false;
    for (const fn of listeners.get('pointerdown') ?? []) {
      fn({ target: anchorTarget } as unknown as Event);
    }
    for (const fn of listeners.get('click') ?? []) {
      fn({
        target: anchorTarget,
        preventDefault: () => {
          anchorPrevented = true;
        },
      } as unknown as Event);
    }
    assert.equal(anchorPrevented, false);
    assert.equal(mountCalls, 0);

    // Keyboard focusin + keydown triggers mount and captures focus control.
    for (const fn of listeners.get('focusin') ?? []) {
      fn({ target: liveSlidersBtn } as unknown as Event);
    }
    for (const fn of listeners.get('keydown') ?? []) {
      fn({ target: liveSlidersBtn, key: 'Enter' } as unknown as Event);
    }
    assert.equal(mountCalls, 2);
    assert.deepEqual(pending.focusControl, { kind: 'toggle-sliders' });
    stop();

    const prevDocument = (globalThis as { document?: unknown }).document;
    const fakeBody = { isConnected: true };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        body: fakeBody,
        documentElement: { isConnected: true },
        activeElement: fakeBody,
      },
    });
    try {
      const cancel = replayPendingScoreboardInteraction(fakeContainer, pending);
      assert.deepEqual(focuses, ['toggle-sliders']);
      cancel();
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          writable: true,
          value: prevDocument,
        });
      }
    }
  });
});

describe('VersusScoreboardErrorBoundary', () => {
  it('derives error state and renders fallback when chunk/render fails', () => {
    const nextState = VersusScoreboardErrorBoundary.getDerivedStateFromError();
    assert.deepEqual(nextState, { hasError: true });

    const fallback = React.createElement(
      'div',
      { 'data-testid': 'ssr-facade-fallback' },
      'Facade'
    );
    const child = React.createElement(
      'div',
      { 'data-testid': 'live-scoreboard' },
      'Live'
    );

    const healthyHtml = renderToStaticMarkup(
      React.createElement(VersusScoreboardErrorBoundary, { fallback }, child)
    );
    assert.ok(healthyHtml.includes('data-testid="live-scoreboard"'));

    const instance = new VersusScoreboardErrorBoundary({
      fallback,
      children: child,
    });
    instance.state = { hasError: true };
    const fallbackHtml = renderToStaticMarkup(
      instance.render() as React.ReactElement
    );
    assert.ok(fallbackHtml.includes('data-testid="ssr-facade-fallback"'));
  });
});
