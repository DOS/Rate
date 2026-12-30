import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { LeaderboardHubCategoryPreview } from '@/lib/leaderboard-hub';
import { pickClientMessages } from '@/lib/client-messages';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import LazyLeaderboardHubShell, {
  LeaderboardHubErrorBoundary,
  createEmptyPendingLeaderboardHubInteraction,
  detectLeaderboardHubFacadeControl,
  hasLeaderboardUrlParams,
  hasNonDefaultLeaderboardHubProps,
  observeBeforePrintMount,
  observeLeaderboardHubFacadeInteraction,
  observePopStateMount,
  replayPendingLeaderboardHubInteraction,
} from '../LazyLeaderboardHubShell';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const facadePath = join(
  webSrcDir,
  'components/leaderboard/LeaderboardHubSsrFacade.tsx'
);
const lazyLoaderPath = join(
  webSrcDir,
  'components/leaderboard/LazyLeaderboardHubShell.tsx'
);
const leaderboardPagePath = join(
  webSrcDir,
  'app/[locale]/leaderboard/page.tsx'
);

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const RAW_MESSAGES: Record<Locale, Record<string, unknown>> = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
};

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error warnings during SSR render (got ${errors.length})`
    );
  }
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function extractStaticRuntimeSpecifiers(src: string): string[] {
  const code = stripComments(src);
  const out: string[] = [];
  const importRe =
    /(?:^|[;\n])[ \t]*import[ \t]+(?!type\b)([^;'"`]+)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
  for (const m of code.matchAll(importRe)) {
    const clause = m[1]?.trim() ?? '';
    const spec = m[2]!;
    if (clause.startsWith('{') && clause.endsWith('}')) {
      const inner = clause.slice(1, -1).trim();
      const items = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
        continue;
      }
    }
    out.push(spec);
  }
  const sideEffectRe = /(?:^|[;\n])[ \t]*import[ \t]+['"]([^'"\n]+)['"]/g;
  for (const m of code.matchAll(sideEffectRe)) {
    out.push(m[1]!);
  }
  const exportRe =
    /(?:^|[;\n])[ \t]*export[ \t]+(?!type\b)(\*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?|\{[^;{}]*\})[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
  for (const m of code.matchAll(exportRe)) {
    const clause = m[1]?.trim() ?? '';
    const spec = m[2]!;
    if (clause.startsWith('{') && clause.endsWith('}')) {
      const inner = clause.slice(1, -1).trim();
      const items = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
        continue;
      }
    }
    out.push(spec);
  }
  return out;
}

function normalizeDynamicIdsAndMarkers(html: string): string {
  return html
    .replace(/\s+data-leaderboard-hub-facade="true"/g, '')
    .replace(/\baria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
    .replace(
      /\bid="[^"]*"(?=[^>]*data-testid="category-picker-popover")/g,
      'id="POPOVER_ID"'
    );
}

const SAMPLE_HUB_PREVIEWS: readonly LeaderboardHubCategoryPreview[] = [
  {
    slug: 'smartphones' as CanonicalCategorySlug,
    totalCount: 18,
    viewCount: 2450,
    activityScore: 140,
    items: [
      {
        id: 'p1',
        slug: 'iphone-16-pro-max-256gb',
        itemSlug: 'iphone-16-pro-max',
        variantKey: '256gb',
        variantCount: 3,
        defaultVariantId: 'p1',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
        userScore5: 4.8,
        authenticCount: 38,
        expertScore10: 9.2,
        priceText: '29.990.000 ₫',
      },
      {
        id: 'p2',
        slug: 'galaxy-s25-ultra-512gb',
        itemSlug: 'galaxy-s25-ultra',
        variantKey: '512gb',
        variantCount: 2,
        defaultVariantId: 'p2-default',
        name: 'Galaxy S25 Ultra 512GB',
        brand: 'Samsung',
        productHref: '/smartphones/galaxy-s25-ultra-512gb',
        thumbnail: '/img/devices/samsung-galaxy-s25-ultra-512gb.jpg',
        userScore5: 4.7,
        authenticCount: 25,
        expertScore10: 9.0,
        priceText: '31.490.000 ₫',
      },
      {
        id: 'p3',
        slug: 'pixel-9-pro-256gb',
        name: 'Google Pixel 9 Pro 256GB',
        brand: 'Google',
        productHref: '/smartphones/pixel-9-pro-256gb',
        thumbnail: '',
        userScore5: 0,
        authenticCount: 0,
        expertScore10: 8.6,
        priceText: '24.990.000 ₫',
      },
    ],
  },
  {
    slug: 'laptops' as CanonicalCategorySlug,
    totalCount: 11,
    viewCount: 0,
    activityScore: 95,
    items: [
      {
        id: 'l1',
        slug: 'macbook-pro-14-m4',
        name: 'MacBook Pro 14 M4',
        brand: 'Apple',
        productHref: '/laptops/macbook-pro-14-m4',
        thumbnail: '',
        userScore5: 4.9,
        authenticCount: 19,
        expertScore10: null,
        priceText: '39.990.000 ₫',
      },
      {
        id: 'l2',
        slug: 'thinkpad-x1-carbon-g12',
        name: 'ThinkPad X1 Carbon Gen 12',
        brand: 'Lenovo',
        productHref: '/laptops/thinkpad-x1-carbon-g12',
        thumbnail: '',
        userScore5: 0,
        authenticCount: 0,
        expertScore10: null,
        priceText: null,
      },
    ],
  },
];

class FakeElement {
  tagName: string;
  attrs = new Map<string, string>();
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  listeners = new Map<string, Set<EventListener>>();
  isConnected = true;
  value = '';
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  focusCount = 0;
  clickCount = 0;
  dispatchedEvents: Event[] = [];
  lastSelectionRange: readonly [number, number] | null = null;

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
    }
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  matches(selector: string): boolean {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.some((sel) => this.matchesSimple(sel));
  }

  private matchesSimple(token: string): boolean {
    let rest = token;
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const attrMatch = rest.match(
          /^\[([a-zA-Z0-9_-]+)(?:(\^)?="([^"]*)")?\]/
        );
        if (!attrMatch) return false;
        const attrName = attrMatch[1]!;
        const isPrefix = attrMatch[2] === '^';
        const expected = attrMatch[3];
        if (!this.attrs.has(attrName)) return false;
        const actual = this.attrs.get(attrName) ?? '';
        if (expected !== undefined) {
          if (isPrefix) {
            if (!actual.startsWith(expected)) return false;
          } else if (actual !== expected) {
            return false;
          }
        }
        rest = rest.slice(attrMatch[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    return this.parentElement ? this.parentElement.closest(selector) : null;
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    for (const child of this.children) {
      if (child.contains(node)) return true;
    }
    return false;
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  addEventListener(type: string, handler: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type: string, handler: EventListener): void {
    this.listeners.get(type)?.delete(handler);
  }

  dispatch(
    type: string,
    target: FakeElement,
    extra: Record<string, unknown> = {}
  ): void {
    const evt = {
      type,
      target,
      preventDefault: () => {},
      ...extra,
    } as unknown as Event;
    for (const handler of this.listeners.get(type) ?? []) {
      handler(evt);
    }
  }

  dispatchEvent(event: Event): boolean {
    this.dispatchedEvents.push(event);
    return true;
  }

  focus(): void {
    this.focusCount += 1;
  }

  click(): void {
    this.clickCount += 1;
  }

  setSelectionRange(start: number, end: number): void {
    this.lastSelectionRange = [start, end];
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

function buildFakeHubTree(withFacadeMarker: boolean) {
  const container = new FakeElement('div', {
    'data-lazy-section': 'leaderboard-hub',
  });
  const root = container.append(
    new FakeElement(
      'div',
      withFacadeMarker ? { 'data-leaderboard-hub-facade': 'true' } : {}
    )
  );
  const view = root.append(
    new FakeElement('div', { 'data-testid': 'leaderboard-hub-view' })
  );
  const inlineHubBtn = view.append(
    new FakeElement('button', {
      type: 'button',
      'data-testid': 'category-picker-inline-hub',
    })
  );
  const quickSmartphonesBtn = view.append(
    new FakeElement('button', {
      type: 'button',
      'data-testid': 'category-quick-smartphones',
    })
  );
  const pickerTriggerBtn = view.append(
    new FakeElement('button', {
      type: 'button',
      'data-testid': 'category-picker-trigger',
    })
  );
  const searchInput = view.append(
    new FakeElement('input', {
      type: 'search',
      'data-testid': 'leaderboard-hub-search',
    })
  );
  const compareCtaLink = view.append(
    new FakeElement('a', {
      href: '/compare?cat=smartphones&slugs=a,b',
      'data-testid': 'leaderboard-hub-compare-top-cta',
    })
  );
  const compareCtaSpan = compareCtaLink.append(new FakeElement('span'));
  const productLink = view.append(
    new FakeElement('a', { href: '/smartphones/iphone-16-pro-max-256gb' })
  );
  const cardHeading = view.append(new FakeElement('h3'));
  const hubOpenLaptopsBtn = view.append(
    new FakeElement('button', {
      type: 'button',
      'data-testid': 'hub-open-laptops',
    })
  );
  const hubOpenLaptopsSpan = hubOpenLaptopsBtn.append(new FakeElement('span'));
  const showAllBtn = view.append(
    new FakeElement('button', {
      type: 'button',
      'data-testid': 'leaderboard-hub-show-all-btn',
    })
  );

  return {
    container,
    root,
    view,
    inlineHubBtn,
    quickSmartphonesBtn,
    pickerTriggerBtn,
    searchInput,
    compareCtaLink,
    compareCtaSpan,
    productLink,
    cardHeading,
    hubOpenLaptopsBtn,
    hubOpenLaptopsSpan,
    showAllBtn,
  };
}

describe('LazyLeaderboardHubShell & LeaderboardHubSsrFacade (DOS/Rate#4054)', () => {
  it('enforces React-only static imports, Server Component facade, chunk retry, and zero dashes', () => {
    const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const pageSrc = readFileSync(leaderboardPagePath, 'utf8');
    const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    for (const [name, src] of [
      ['LazyLeaderboardHubShell.tsx', lazySrc],
      ['LeaderboardHubSsrFacade.tsx', facadeSrc],
      ['leaderboard/page.tsx', pageSrc],
      ['lazy-leaderboard-hub-shell.test.ts', testSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${name} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    assert.match(
      lazySrc,
      /^\s*['"]use client['"];/,
      'LazyLeaderboardHubShell.tsx must be a client boundary'
    );
    assert.doesNotMatch(
      facadeSrc,
      /^\s*['"]use client['"];/m,
      'LeaderboardHubSsrFacade.tsx must remain a pure Server Component'
    );

    const staticRuntimeImports = extractStaticRuntimeSpecifiers(lazySrc);
    assert.deepEqual(
      staticRuntimeImports,
      ['react'],
      `LazyLeaderboardHubShell.tsx must statically import only 'react' at runtime (found: ${staticRuntimeImports.join(', ')})`
    );

    assert.match(
      lazySrc,
      /import\s*\(\s*['"]\.\/LeaderboardHubShell['"]\s*\)/,
      'LazyLeaderboardHubShell.tsx must dynamically import ./LeaderboardHubShell'
    );
    assert.match(
      lazySrc,
      /React\.lazy\s*\(\s*loadLeaderboardHubShell\s*\)/,
      'LazyLeaderboardHubShell.tsx must use React.lazy(loadLeaderboardHubShell)'
    );
    assert.match(
      lazySrc,
      /hubShellModulePromise\s*=\s*null/,
      'LazyLeaderboardHubShell.tsx must reset chunk promise on load failure for retry'
    );
    assert.match(
      lazySrc,
      /useIsomorphicLayoutEffect/,
      'LazyLeaderboardHubShell.tsx must use useIsomorphicLayoutEffect for commit replay'
    );
    assert.match(
      pageSrc,
      /<LazyLeaderboardHubShell[\s\S]*?ssrFallback=\{\s*<LeaderboardHubSsrFacade/,
      'leaderboard/page.tsx must wire LazyLeaderboardHubShell with LeaderboardHubSsrFacade as ssrFallback'
    );
  });

  it('renders identical SSR DOM between LeaderboardHubSsrFacade and LeaderboardHubShell across vi/en/cs with 5-star ratings and User-before-Expert order', async () => {
    const mod = Module as unknown as {
      _extensions?: Record<string, (m: { exports: unknown }) => void>;
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const cssProxy = new Proxy(
      {},
      { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
    );
    const origLoad = mod._load;
    const origCssExt = mod._extensions?.['.css'];
    if (mod._extensions && !mod._extensions['.css']) {
      mod._extensions['.css'] = (m) => {
        m.exports = cssProxy;
      };
    }

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) {
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next/navigation') {
        return {
          useSearchParams: () => new URLSearchParams(),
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
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [
        { default: LeaderboardHubSsrFacade },
        { default: LeaderboardHubShell },
      ] = await Promise.all([
        import('../LeaderboardHubSsrFacade'),
        import('../LeaderboardHubShell'),
      ]);

      const categoryCounts = { smartphones: 18, laptops: 11 };

      for (const locale of LOCALES) {
        const messages = pickClientMessages(
          RAW_MESSAGES[locale],
          'leaderboard'
        );

        const facadeHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubSsrFacade, {
              categoryCounts,
              hubPreviews: SAMPLE_HUB_PREVIEWS,
              initialView: 'hub',
              locale,
            })
          )
        );

        const shellHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubShell, {
              categoryCounts,
              hubPreviews: SAMPLE_HUB_PREVIEWS,
              initialView: 'hub',
              locale,
            })
          )
        );

        assert.equal(
          normalizeDynamicIdsAndMarkers(facadeHtml),
          normalizeDynamicIdsAndMarkers(shellHtml),
          `${locale}: LeaderboardHubSsrFacade SSR HTML must match LeaderboardHubShell 1:1 for 0.000 CLS`
        );

        // Wrapper renders ssrFallback synchronously during SSR without mounting lazy chunk.
        const wrappedHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LazyLeaderboardHubShell, {
              categoryCounts,
              hubPreviews: SAMPLE_HUB_PREVIEWS,
              initialView: 'hub',
              locale,
              ssrFallback: React.createElement(LeaderboardHubSsrFacade, {
                categoryCounts,
                hubPreviews: SAMPLE_HUB_PREVIEWS,
                initialView: 'hub',
                locale,
              }),
            })
          )
        );
        assert.ok(
          wrappedHtml.includes('data-lazy-section="leaderboard-hub"') &&
            wrappedHtml.includes('data-leaderboard-hub-facade="true"') &&
            wrappedHtml.includes('data-testid="leaderboard-hub-view"') &&
            wrappedHtml.includes('data-testid="leaderboard-hub-search"') &&
            wrappedHtml.includes('data-testid="leaderboard-hub-grid"') &&
            wrappedHtml.includes(
              'data-testid="leaderboard-hub-compare-top-cta"'
            ) &&
            wrappedHtml.includes('data-testid="category-picker-trigger"') &&
            wrappedHtml.includes('data-testid="category-picker-popover"') &&
            wrappedHtml.includes('data-testid="hub-open-smartphones"'),
          `${locale}: wrapped LazyLeaderboardHubShell SSR must include all Hub DOM hooks`
        );
        assert.equal(
          wrappedHtml.includes('data-testid="category-picker-grid"'),
          false,
          `${locale}: closed SSR facade must not emit category-picker-grid`
        );

        // 5-star scale invariant (zero 10-point denominators).
        assert.doesNotMatch(
          facadeHtml,
          /\/\s*10\b|thang 10/i,
          `${locale}: facade SSR must use strict 5-star ratings only`
        );

        // User rating strictly before Expert rating on dual-rated item.
        const itemStart = facadeHtml.indexOf('iPhone 16 Pro Max 256GB');
        const itemEnd = facadeHtml.indexOf('Galaxy S25 Ultra 512GB');
        assert.ok(itemStart > 0 && itemEnd > itemStart);
        const itemSlice = facadeHtml.slice(itemStart, itemEnd);
        const userToken = locale === 'en' ? '4.8' : '4,8';
        const expertToken = locale === 'en' ? '4.6' : '4,6';
        const userIdx = itemSlice.indexOf(userToken);
        const expertIdx = itemSlice.indexOf(expertToken);
        assert.ok(
          userIdx > 0 && expertIdx > 0 && userIdx < expertIdx,
          `${locale}: User rating (${userToken}) must render strictly BEFORE Expert rating (${expertToken})`
        );

        // Empty hubPreviews falls back cleanly to detail loading status card.
        const emptyHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubSsrFacade, {
              categoryCounts: {},
              hubPreviews: [],
              initialView: 'hub',
              locale,
            })
          )
        );
        assert.ok(
          emptyHtml.includes('data-testid="leaderboard-detail-loading"'),
          `${locale}: empty hubPreviews facade must render leaderboard-detail-loading`
        );

        // initialView="category" matches LeaderboardHubShell detail-loading fallback.
        const detailFacadeHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubSsrFacade, {
              categoryCounts,
              hubPreviews: SAMPLE_HUB_PREVIEWS,
              initialView: 'category',
              locale,
            })
          )
        );
        const detailShellHtml = renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubShell, {
              categoryCounts,
              hubPreviews: SAMPLE_HUB_PREVIEWS,
              initialView: 'category',
              locale,
            })
          )
        );
        assert.equal(
          normalizeDynamicIdsAndMarkers(detailFacadeHtml),
          normalizeDynamicIdsAndMarkers(detailShellHtml),
          `${locale}: initialView="category" facade must match LeaderboardHubShell`
        );
      }

      // Edge-case SSR parity: zero viewCount (activity rank hint) & authenticCount > 0 with userScore5: 0 (unratedShort).
      const edgePreviews: LeaderboardHubCategoryPreview[] = [
        {
          slug: 'smartphones',
          totalCount: 12,
          viewCount: 0,
          activityScore: 10,
          items: [
            {
              id: 'p-unrated',
              slug: 'test-unrated-phone',
              name: 'Test Unrated Phone',
              brand: 'TestBrand',
              productHref: '/smartphones/test-unrated-phone',
              thumbnail: '',
              userScore5: 0,
              authenticCount: 5,
              expertScore10: 8.4,
              priceText: '8.990.000₫',
            },
          ],
        },
      ];
      const enMessages = pickClientMessages(RAW_MESSAGES.en, 'leaderboard');
      const edgeFacadeHtml = renderWithZeroConsoleErrors(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages: enMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubSsrFacade, {
            categoryCounts: { smartphones: 12 },
            hubPreviews: edgePreviews,
            initialView: 'hub',
            locale: 'en',
          })
        )
      );
      const edgeShellHtml = renderWithZeroConsoleErrors(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages: enMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubShell, {
            categoryCounts: { smartphones: 12 },
            hubPreviews: edgePreviews,
            initialView: 'hub',
            locale: 'en',
          })
        )
      );
      assert.equal(
        normalizeDynamicIdsAndMarkers(edgeFacadeHtml),
        normalizeDynamicIdsAndMarkers(edgeShellHtml),
        'Edge-case facade (viewCount=0 & userScore5=0 with authenticCount>0) must match LeaderboardHubShell 1:1'
      );

      // ErrorBoundary falls back cleanly to SSR facade when child throws.
      const boundary = new LeaderboardHubErrorBoundary({
        fallback: React.createElement('div', { 'data-testid': 'ssr-fallback' }),
        children: React.createElement('div', { 'data-testid': 'live-shell' }),
      });
      assert.equal(boundary.state.hasError, false);
      const nextState = LeaderboardHubErrorBoundary.getDerivedStateFromError();
      assert.deepEqual(nextState, { hasError: true });
      boundary.state = nextState;
      const fallbackEl = boundary.render() as React.ReactElement<{
        'data-testid'?: string;
      }>;
      assert.equal(fallbackEl.props['data-testid'], 'ssr-fallback');
    } finally {
      mod._load = origLoad;
      if (mod._extensions && !origCssExt) {
        delete mod._extensions['.css'];
      }
    }
  });

  it('gates URL query parameters accurately across all 8 deep-link params and ignores clean/marketing URLs', () => {
    // Clean canonical & marketing URLs stay on SSR facade.
    for (const clean of [
      null,
      undefined,
      '',
      '?',
      '   ',
      '?utm_source=google&utm_medium=cpc&ref=nav',
      '?fbclid=abc123',
      '?cat=&category=&criterion=&preset=&persona=&weights=&segment=all&brand=all',
      '?segment=invalid',
      '?brand=__proto__',
      '?brand=constructor',
      '?brand=%3Cscript%3E',
      new URLSearchParams('utm_source=x&segment=all&brand=all'),
      { cat: '', segment: 'all', brand: 'all' },
    ]) {
      assert.equal(
        hasLeaderboardUrlParams(clean),
        false,
        `Expected false for clean input ${String(clean)}`
      );
    }

    // All 8 leaderboard deep-link query params trigger immediate hydration.
    for (const active of [
      '?cat=smartphones',
      'cat=laptops',
      '?category=earbuds',
      '?criterion=camera',
      '?preset=gaming',
      '?persona=photography',
      '?weights=camera:50,battery:50',
      '?segment=budget',
      '?segment=mid',
      '?segment=flagship',
      '?segment=over25m',
      '?brand=apple',
      '?brand=tp-link',
      new URLSearchParams('cat=tvs'),
      new URLSearchParams('brand=samsung'),
      { criterion: 'battery' },
      { segment: 'flagship' },
      { brand: 'sony' },
    ]) {
      assert.equal(
        hasLeaderboardUrlParams(active),
        true,
        `Expected true for active deep-link input ${String(active)}`
      );
    }

    // Hostile/throwing inputs fail closed to false.
    const throwingObj = {
      get cat() {
        throw new Error('boom');
      },
    };
    assert.equal(hasLeaderboardUrlParams(throwingObj), false);
    assert.equal(hasLeaderboardUrlParams(`?${'x'.repeat(20_000)}`), false);
    assert.equal(hasLeaderboardUrlParams('?brand=apple\u0000'), false);
    assert.equal(hasLeaderboardUrlParams('?segment=mid\uD800'), false);

    // Non-default props detection.
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
      }),
      false
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'category',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: [],
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
        initialWeightMode: 'preset',
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
        initialShowWeightSliders: true,
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
        initialPriceSegment: 'over25m',
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
        initialBrand: 'Apple',
      }),
      true
    );
    assert.equal(
      hasNonDefaultLeaderboardHubProps({
        initialView: 'hub',
        hubPreviews: SAMPLE_HUB_PREVIEWS,
        initialCustomWeights: { camera: 60, battery: 40 },
      }),
      true
    );
  });

  it('triggers mount on popstate with deep-link params and on beforeprint', () => {
    const origWindow = globalThis.window;
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      location: { search: '' },
      addEventListener: (type: string, fn: EventListener) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });

    try {
      let popMounts = 0;
      let printMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });

      const emit = (type: string) => {
        for (const fn of listeners.get(type) ?? []) {
          fn({ type } as Event);
        }
      };

      // Clean URL popstate must not mount.
      mockWindow.location.search = '?utm_source=back';
      emit('popstate');
      assert.equal(popMounts, 0);

      // Deep-linked URL popstate must mount.
      mockWindow.location.search = '?cat=laptops&segment=flagship';
      emit('popstate');
      assert.equal(popMounts, 1);

      // beforeprint must mount.
      emit('beforeprint');
      assert.equal(printMounts, 1);

      // Cleanup detaches both listeners.
      stopPop();
      stopPrint();
      emit('popstate');
      emit('beforeprint');
      assert.equal(popMounts, 1);
      assert.equal(printMounts, 1);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: origWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('preloads on hover/pointerdown, skips navigation links, captures interactions, and replays cleanly after commit', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const facadeTree = buildFakeHubTree(true);

    // Control detection skips links and passive text, resolves all 5 interactive control kinds.
    assert.equal(
      detectLeaderboardHubFacadeControl(
        facadeTree.compareCtaSpan as unknown as EventTarget
      ),
      null
    );
    assert.equal(
      detectLeaderboardHubFacadeControl(
        facadeTree.productLink as unknown as EventTarget
      ),
      null
    );
    assert.equal(
      detectLeaderboardHubFacadeControl(
        facadeTree.cardHeading as unknown as EventTarget
      ),
      null
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.searchInput as unknown as EventTarget
      ),
      { kind: 'search' }
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.pickerTriggerBtn as unknown as EventTarget
      ),
      { kind: 'picker-trigger' }
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.inlineHubBtn as unknown as EventTarget
      ),
      { kind: 'inline-hub' }
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.showAllBtn as unknown as EventTarget
      ),
      { kind: 'show-all' }
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.quickSmartphonesBtn as unknown as EventTarget
      ),
      { kind: 'category-quick', slug: 'smartphones' }
    );
    assert.deepEqual(
      detectLeaderboardHubFacadeControl(
        facadeTree.hubOpenLaptopsSpan as unknown as EventTarget
      ),
      { kind: 'hub-open', slug: 'laptops' }
    );

    // Observe interactions on facade.
    const pending = createEmptyPendingLeaderboardHubInteraction();
    let preloadCount = 0;
    let mountCount = 0;
    const pointerStates: boolean[] = [];

    const stop = observeLeaderboardHubFacadeInteraction(
      facadeTree.container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {
          preloadCount += 1;
        },
        onMount: () => {
          mountCount += 1;
        },
        onPointerDownChange: (active) => {
          pointerStates.push(active);
        },
      }
    );

    // Hovering or clicking product / compare links or passive headings does nothing.
    facadeTree.container.dispatch('pointerover', facadeTree.compareCtaSpan);
    facadeTree.container.dispatch('click', facadeTree.compareCtaSpan);
    facadeTree.container.dispatch('click', facadeTree.productLink);
    facadeTree.container.dispatch('pointerover', facadeTree.cardHeading);
    facadeTree.container.dispatch('click', facadeTree.cardHeading);
    assert.equal(preloadCount, 0);
    assert.equal(mountCount, 0);

    // Hovering an interactive button preloads ONLY (no premature mount).
    facadeTree.container.dispatch('pointerover', facadeTree.pickerTriggerBtn);
    assert.equal(preloadCount, 1);
    assert.equal(mountCount, 0);

    // pointerdown -> focusin -> click protects mid-tap window and captures openPicker.
    facadeTree.container.dispatch('pointerdown', facadeTree.pickerTriggerBtn);
    facadeTree.container.dispatch('focusin', facadeTree.pickerTriggerBtn);
    assert.equal(
      mountCount,
      0,
      'focusin during pointerdown must not unmount facade before click'
    );
    facadeTree.container.dispatch('click', facadeTree.pickerTriggerBtn);
    assert.equal(mountCount, 1);
    assert.equal(pending.openPicker, true);
    assert.deepEqual(pointerStates, [true, false]);

    // Replay openPicker onto live DOM clicks category-picker-trigger in macrotask.
    const liveTree1 = buildFakeHubTree(false);
    const cancel1 = replayPendingLeaderboardHubInteraction(
      liveTree1.container as unknown as HTMLElement,
      pending
    );
    t.mock.timers.runAll();
    assert.equal(liveTree1.pickerTriggerBtn.clickCount, 1);
    assert.equal(
      liveTree1.pickerTriggerBtn.focusCount,
      0,
      'picker replay must not override CategoryPickerPopover search focus'
    );
    cancel1();

    // Typing + pasting in search input captures query & caret and replays value + focus + selection.
    facadeTree.searchInput.value = 'iphone';
    facadeTree.searchInput.selectionStart = 6;
    facadeTree.searchInput.selectionEnd = 6;
    facadeTree.container.dispatch('input', facadeTree.searchInput);
    assert.equal(pending.searchQuery, 'iphone');
    assert.equal(pending.selectionStart, 6);
    assert.equal(pending.selectionEnd, 6);

    const origDocument = globalThis.document;
    const fakeBody = new FakeElement('body');
    Object.defineProperty(globalThis, 'document', {
      value: {
        body: fakeBody,
        documentElement: new FakeElement('html'),
        activeElement: fakeBody,
      },
      configurable: true,
      writable: true,
    });

    try {
      const liveTree2 = buildFakeHubTree(false);
      const cancel2 = replayPendingLeaderboardHubInteraction(
        liveTree2.container as unknown as HTMLElement,
        pending
      );
      assert.equal(liveTree2.searchInput.value, 'iphone');
      assert.equal(liveTree2.searchInput.dispatchedEvents.length, 1);
      assert.equal(liveTree2.searchInput.dispatchedEvents[0]?.type, 'input');
      assert.equal(liveTree2.searchInput.focusCount, 1);
      assert.deepEqual(liveTree2.searchInput.lastSelectionRange, [6, 6]);
      cancel2();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: origDocument,
        configurable: true,
        writable: true,
      });
    }

    // Clicking hub-open-laptops after typing search skips filtering and replays card CTA click.
    facadeTree.searchInput.value = 'samsung';
    facadeTree.container.dispatch('input', facadeTree.searchInput);
    facadeTree.container.dispatch('click', facadeTree.hubOpenLaptopsSpan);
    assert.equal(pending.selectCategorySlug, 'laptops');
    assert.equal(pending.selectCategorySource, 'card');

    const liveTree3 = buildFakeHubTree(false);
    const cancel3 = replayPendingLeaderboardHubInteraction(
      liveTree3.container as unknown as HTMLElement,
      pending
    );
    t.mock.timers.runAll();
    assert.equal(
      liveTree3.searchInput.value,
      '',
      'category drill-down replay must not apply pending search filter that could hide target card'
    );
    assert.equal(liveTree3.hubOpenLaptopsBtn.clickCount, 1);
    cancel3();

    // Clicking category-quick-smartphones replays quick pill click.
    facadeTree.container.dispatch('click', facadeTree.quickSmartphonesBtn);
    assert.equal(pending.selectCategorySlug, 'smartphones');
    assert.equal(pending.selectCategorySource, 'quick');
    const liveTree4 = buildFakeHubTree(false);
    const cancel4 = replayPendingLeaderboardHubInteraction(
      liveTree4.container as unknown as HTMLElement,
      pending
    );
    t.mock.timers.runAll();
    assert.equal(liveTree4.quickSmartphonesBtn.clickCount, 1);
    cancel4();

    // Cleanup detaches listeners cleanly.
    stop();
    const mountsBefore = mountCount;
    facadeTree.container.dispatch('click', facadeTree.pickerTriggerBtn);
    assert.equal(mountCount, mountsBefore);
  });

  it('catches pre-hydrated typing in facade search input on observer attach', () => {
    const facadeTree = buildFakeHubTree(true);
    facadeTree.searchInput.value = 'galaxy';
    facadeTree.searchInput.selectionStart = 6;
    facadeTree.searchInput.selectionEnd = 6;

    const pending = createEmptyPendingLeaderboardHubInteraction();
    let mountCount = 0;

    const stop = observeLeaderboardHubFacadeInteraction(
      facadeTree.container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {},
        onMount: () => {
          mountCount += 1;
        },
      }
    );

    assert.equal(mountCount, 1);
    assert.equal(pending.searchQuery, 'galaxy');
    assert.deepEqual(pending.focusControl, { kind: 'search' });
    stop();
  });

  it('clears stale category/picker intents when user switches to search, supports paste & inline-hub, and guards Space/focusout/hostile slugs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const windowListeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      addEventListener: (type: string, fn: EventListener) => {
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        windowListeners.get(type)?.delete(fn);
      },
    };
    const emitWindow = (type: string, extra: Record<string, unknown> = {}) => {
      for (const fn of windowListeners.get(type) ?? []) {
        fn({ type, ...extra } as unknown as Event);
      }
    };
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });

    const fakeBody = new FakeElement('body');
    const mockDocument = {
      body: fakeBody,
      documentElement: new FakeElement('html'),
      activeElement: fakeBody as unknown,
    };
    Object.defineProperty(globalThis, 'document', {
      value: mockDocument,
      configurable: true,
      writable: true,
    });

    try {
      const facadeTree = buildFakeHubTree(true);
      const pending = createEmptyPendingLeaderboardHubInteraction();
      let mountCount = 0;
      const activationStates: boolean[] = [];

      // Hostile data-testid slugs are rejected by control detection & replay.
      const hostileProtoBtn = new FakeElement('button', {
        'data-testid': 'hub-open-__proto__',
      });
      const hostileCssBtn = new FakeElement('button', {
        'data-testid': 'category-quick-a"b]c',
      });
      assert.equal(
        detectLeaderboardHubFacadeControl(
          hostileProtoBtn as unknown as EventTarget
        ),
        null
      );
      assert.equal(
        detectLeaderboardHubFacadeControl(
          hostileCssBtn as unknown as EventTarget
        ),
        null
      );

      const stop = observeLeaderboardHubFacadeInteraction(
        facadeTree.container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {
            mountCount += 1;
          },
          onPointerDownChange: (active) => {
            activationStates.push(active);
          },
        }
      );

      // P2 #1: Clicking a category or picker then typing/pasting/clicking search supersedes stale intents.
      facadeTree.container.dispatch('click', facadeTree.hubOpenLaptopsSpan);
      assert.equal(pending.selectCategorySlug, 'laptops');
      facadeTree.searchInput.value = 'oled';
      facadeTree.searchInput.selectionStart = 4;
      facadeTree.searchInput.selectionEnd = 4;
      facadeTree.container.dispatch('input', facadeTree.searchInput);
      assert.equal(pending.selectCategorySlug, null);
      assert.equal(pending.selectCategorySource, null);
      assert.equal(pending.openPicker, false);
      assert.equal(pending.searchQuery, 'oled');

      // Paste into search supersedes an earlier picker click and computes caret.
      facadeTree.container.dispatch('click', facadeTree.pickerTriggerBtn);
      assert.equal(pending.openPicker, true);
      facadeTree.searchInput.value = 'pro ';
      facadeTree.searchInput.selectionStart = 4;
      facadeTree.searchInput.selectionEnd = 4;
      facadeTree.container.dispatch('paste', facadeTree.searchInput, {
        clipboardData: {
          getData: (mime: string) => (mime === 'text' ? 'max' : ''),
        },
      });
      assert.equal(pending.openPicker, false);
      assert.equal(pending.selectCategorySlug, null);
      assert.equal(pending.searchQuery, 'pro max');
      assert.equal(pending.selectionStart, 7);
      assert.equal(pending.selectionEnd, 7);

      // Clicking empty search also clears stale picker/category intents.
      facadeTree.container.dispatch('click', facadeTree.pickerTriggerBtn);
      assert.equal(pending.openPicker, true);
      facadeTree.searchInput.value = '';
      facadeTree.container.dispatch('click', facadeTree.searchInput);
      assert.equal(pending.openPicker, false);
      assert.equal(pending.selectCategorySlug, null);

      // Clicking inline-hub clears prior searchQuery and replays selectHub.
      facadeTree.searchInput.value = 'headphones';
      facadeTree.container.dispatch('input', facadeTree.searchInput);
      facadeTree.container.dispatch('click', facadeTree.inlineHubBtn);
      assert.equal(pending.selectHub, true);
      assert.equal(pending.searchQuery, null);
      const liveInlineHub = buildFakeHubTree(false);
      const cancelInline = replayPendingLeaderboardHubInteraction(
        liveInlineHub.container as unknown as HTMLElement,
        pending
      );
      t.mock.timers.runAll();
      assert.equal(liveInlineHub.inlineHubBtn.clickCount, 1);
      cancelInline();

      // Clicking show-all clears prior conflicting intents and replays expand click.
      facadeTree.searchInput.value = 'tv';
      facadeTree.container.dispatch('input', facadeTree.searchInput);
      facadeTree.container.dispatch('click', facadeTree.pickerTriggerBtn);
      assert.equal(pending.openPicker, true);
      facadeTree.container.dispatch('click', facadeTree.showAllBtn);
      assert.equal(pending.showAll, true);
      assert.equal(pending.openPicker, false);
      assert.equal(pending.selectHub, false);
      assert.equal(pending.selectCategorySlug, null);
      assert.equal(pending.searchQuery, null);
      assert.deepEqual(pending.focusControl, { kind: 'show-all' });
      const liveShowAll = buildFakeHubTree(false);
      const cancelShowAll = replayPendingLeaderboardHubInteraction(
        liveShowAll.container as unknown as HTMLElement,
        pending
      );
      t.mock.timers.runAll();
      assert.equal(liveShowAll.showAllBtn.clickCount, 1);
      cancelShowAll();

      // P2 #2: focusout blur (relatedTarget: null while connected) clears focusControl;
      // tabbing onto an <a href> inside container clears focusControl; Tab keydown is ignored.
      facadeTree.container.dispatch('focusin', facadeTree.searchInput);
      assert.deepEqual(pending.focusControl, { kind: 'search' });
      const mountsBeforeTab = mountCount;
      facadeTree.container.dispatch('keydown', facadeTree.searchInput, {
        key: 'Tab',
      });
      assert.equal(
        mountCount,
        mountsBeforeTab,
        'Tab keydown must not re-pin focusControl or trigger mount'
      );
      facadeTree.container.dispatch('focusout', facadeTree.searchInput, {
        relatedTarget: facadeTree.compareCtaLink,
      });
      assert.equal(
        pending.focusControl,
        null,
        'Tabbing onto an <a href> link inside container must clear focusControl'
      );

      facadeTree.container.dispatch('focusin', facadeTree.searchInput);
      assert.deepEqual(pending.focusControl, { kind: 'search' });
      facadeTree.container.dispatch('focusout', facadeTree.searchInput, {
        relatedTarget: null,
      });
      assert.equal(
        pending.focusControl,
        null,
        'Intentional click-away blur (relatedTarget: null, connected) must clear focusControl'
      );

      // DOM-removal blur (isConnected === false) preserves focusControl for swap replay.
      facadeTree.container.dispatch('focusin', facadeTree.searchInput);
      (
        facadeTree.searchInput as unknown as { isConnected: boolean }
      ).isConnected = false;
      facadeTree.container.dispatch('focusout', facadeTree.searchInput, {
        relatedTarget: null,
      });
      assert.deepEqual(pending.focusControl, { kind: 'search' });
      (
        facadeTree.searchInput as unknown as { isConnected: boolean }
      ).isConnected = true;

      // P2 #3: Space keydown -> keyup -> click on facade <button> holds activation guard.
      activationStates.length = 0;
      facadeTree.container.dispatch('keydown', facadeTree.pickerTriggerBtn, {
        key: ' ',
      });
      assert.deepEqual(activationStates, [true]);
      emitWindow('keyup', { key: ' ' });
      // Guard stays active synchronously until click or next macrotask.
      assert.deepEqual(activationStates, [true]);
      t.mock.timers.runAll();
      assert.deepEqual(activationStates, [true, false]);

      // pointerdown -> pointercancel and pointerup-without-click release activation guard cleanly.
      activationStates.length = 0;
      facadeTree.container.dispatch('pointerdown', facadeTree.pickerTriggerBtn);
      emitWindow('pointercancel');
      assert.deepEqual(activationStates, [true, false]);

      activationStates.length = 0;
      facadeTree.container.dispatch('pointerdown', facadeTree.pickerTriggerBtn);
      emitWindow('pointerup');
      assert.deepEqual(activationStates, [true]);
      t.mock.timers.runAll();
      assert.deepEqual(activationStates, [true, false]);

      stop();

      // Pre-hydrated document.activeElement catch-up with empty search input.
      const preFocusedTree = buildFakeHubTree(true);
      const preFocusedPending = createEmptyPendingLeaderboardHubInteraction();
      let preFocusMounts = 0;
      mockDocument.activeElement = preFocusedTree.pickerTriggerBtn;
      const stopPreFocus = observeLeaderboardHubFacadeInteraction(
        preFocusedTree.container as unknown as HTMLElement,
        {
          pending: preFocusedPending,
          onPreload: () => {},
          onMount: () => {
            preFocusMounts += 1;
          },
        }
      );
      assert.equal(preFocusMounts, 1);
      assert.deepEqual(preFocusedPending.focusControl, {
        kind: 'picker-trigger',
      });
      stopPreFocus();

      // Hostile slug injected directly into pending is rejected by replay.
      const hostilePending = createEmptyPendingLeaderboardHubInteraction();
      hostilePending.selectCategorySlug = '__proto__';
      const liveHostile = buildFakeHubTree(false);
      const cancelHostile = replayPendingLeaderboardHubInteraction(
        liveHostile.container as unknown as HTMLElement,
        hostilePending
      );
      t.mock.timers.runAll();
      assert.equal(liveHostile.hubOpenLaptopsBtn.clickCount, 0);
      assert.equal(liveHostile.quickSmartphonesBtn.clickCount, 0);
      cancelHostile();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: origWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: origDocument,
        configurable: true,
        writable: true,
      });
    }
  });
});
