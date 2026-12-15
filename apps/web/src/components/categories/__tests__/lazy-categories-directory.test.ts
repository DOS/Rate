import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  getCategoryMacroGroup,
} from '@/lib/leaderboard-hub';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import { formatRatingCount } from '@/lib/rating-display';
import type {
  CategoriesDirectoryCopy,
  CategoryDirectoryItem,
  CategoryMacroGroupMeta,
} from '../CategoriesDirectorySsrFacade';
import LazyCategoriesDirectoryClient, {
  CategoriesDirectoryErrorBoundary,
  createEmptyPendingCategoriesInteraction,
  detectCategoriesFacadeControl,
  hasCategoriesUrlParams,
  observeBeforePrintMount,
  observeCategoriesFacadeInteraction,
  observePopStateMount,
  replayPendingCategoriesInteraction,
} from '../LazyCategoriesDirectoryClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const facadePath = join(
  webSrcDir,
  'components/categories/CategoriesDirectorySsrFacade.tsx'
);
const lazyLoaderPath = join(
  webSrcDir,
  'components/categories/LazyCategoriesDirectoryClient.tsx'
);
const clientPath = join(
  webSrcDir,
  'components/categories/CategoriesDirectoryClient.tsx'
);
const cssModulePath = join(
  webSrcDir,
  'components/categories/CategoriesDirectory.module.css'
);
const categoriesPagePath = join(webSrcDir, 'app/[locale]/categories/page.tsx');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

interface LocaleMessages {
  readonly rate: { readonly nav: Record<string, string> };
  readonly categoriesPage: Record<string, string>;
}

const RAW_MESSAGES: Record<Locale, LocaleMessages> = {
  vi: JSON.parse(
    readFileSync(join(localesDir, 'vi.json'), 'utf8')
  ) as LocaleMessages,
  en: JSON.parse(
    readFileSync(join(localesDir, 'en.json'), 'utf8')
  ) as LocaleMessages,
  cs: JSON.parse(
    readFileSync(join(localesDir, 'cs.json'), 'utf8')
  ) as LocaleMessages,
};

const MACRO_GROUP_NAV_KEY = {
  tech: 'groupTech',
  appliances: 'groupAppliances',
  foodStays: 'groupFoodStays',
  financeTelecom: 'groupFinanceTelecom',
  healthEducation: 'groupHealthEducation',
  realEstateLifestyle: 'groupRealEstateLifestyle',
} as const;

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

function normalizeFacadeMarker(html: string): string {
  return html.replace(/\s+data-categories-directory-facade="true"/g, '');
}

function buildDirectoryFixture(locale: Locale): {
  readonly categories: readonly CategoryDirectoryItem[];
  readonly groups: readonly CategoryMacroGroupMeta[];
  readonly copy: CategoriesDirectoryCopy;
} {
  const msgs = RAW_MESSAGES[locale];
  const cp = msgs.categoriesPage;
  const nav = msgs.rate.nav;

  const categories: CategoryDirectoryItem[] = ALL_CANONICAL_CATEGORY_SLUGS.map(
    (slug: CanonicalCategorySlug, idx: number) => {
      const productCount = 120 - idx;
      const formatted = formatRatingCount(productCount, locale);
      return {
        slug,
        href: `/${slug}`,
        name: nav[slug] ?? slug,
        description: idx % 3 === 0 ? null : `Description for ${slug}`,
        productCount,
        itemCountLabel: (cp.itemCount ?? '{formatted}').replace(
          '{formatted}',
          formatted
        ),
        macroGroup: getCategoryMacroGroup(slug),
      };
    }
  );

  const groups: CategoryMacroGroupMeta[] = LEADERBOARD_MACRO_GROUP_ORDER.map(
    (id) => ({
      id,
      label: nav[MACRO_GROUP_NAV_KEY[id]] ?? id,
    })
  );

  const copy: CategoriesDirectoryCopy = {
    searchLabel: cp.searchLabel ?? 'Search categories',
    searchPlaceholder: cp.searchPlaceholder ?? 'Search...',
    clearSearchAria: cp.clearSearchAria ?? 'Clear search',
    filterAll: cp.filterAll ?? 'All',
    filterGroupAria: cp.filterGroupAria ?? 'Filter by group',
    groupCountOneTemplate: cp.groupCountOne ?? '{count} category',
    groupCountFewTemplate: cp.groupCountFew ?? '{count} categories',
    groupCountTemplate: cp.groupCount ?? '{count} categories',
    emptyTitle: cp.emptyTitle ?? 'No matches',
    emptyDesc: cp.emptyDesc ?? 'Try another filter.',
    resetFilters: cp.resetFilters ?? 'Reset filters',
    exploreCategory: cp.exploreCategory ?? 'Explore',
    showingSummaryTemplate: cp.showingSummary ?? '{shown}/{total}',
  };

  return { categories, groups, copy };
}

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

function buildFakeDirectoryTree(withFacadeMarker: boolean) {
  const container = new FakeElement('div', {
    'data-lazy-section': 'categories-directory',
  });
  const root = container.append(
    new FakeElement(
      'div',
      withFacadeMarker ? { 'data-categories-directory-facade': 'true' } : {}
    )
  );
  const searchInput = root.append(
    new FakeElement('input', {
      id: 'categories-search-input',
      type: 'search',
    })
  );
  const allBtn = root.append(
    new FakeElement('button', {
      type: 'button',
      'data-group-filter': 'all',
    })
  );
  const techBtn = root.append(
    new FakeElement('button', {
      type: 'button',
      'data-group-filter': 'tech',
    })
  );
  const techLabelSpan = techBtn.append(new FakeElement('span'));
  const resetBtn = root.append(
    new FakeElement('button', {
      type: 'button',
      'data-categories-reset': 'true',
    })
  );
  const categoryCardLink = root.append(
    new FakeElement('a', {
      href: '/smartphones',
      'data-category-slug': 'smartphones',
    })
  );
  const categoryCardTitle = categoryCardLink.append(new FakeElement('h3'));
  const passiveHeading = root.append(new FakeElement('h2'));

  return {
    container,
    root,
    searchInput,
    allBtn,
    techBtn,
    techLabelSpan,
    resetBtn,
    categoryCardLink,
    categoryCardTitle,
    passiveHeading,
  };
}

describe('LazyCategoriesDirectoryClient & CategoriesDirectorySsrFacade (DOS/Rate#4099)', () => {
  it('enforces React-only static imports, Server Component facade, screen-only CSS containment, chunk retry, and zero dashes', () => {
    const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const clientSrc = readFileSync(clientPath, 'utf8');
    const cssSrc = readFileSync(cssModulePath, 'utf8');
    const pageSrc = readFileSync(categoriesPagePath, 'utf8');
    const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    for (const [name, src] of [
      ['LazyCategoriesDirectoryClient.tsx', lazySrc],
      ['CategoriesDirectorySsrFacade.tsx', facadeSrc],
      ['CategoriesDirectoryClient.tsx', clientSrc],
      ['CategoriesDirectory.module.css', cssSrc],
      ['categories/page.tsx', pageSrc],
      ['lazy-categories-directory.test.ts', testSrc],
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
      'LazyCategoriesDirectoryClient.tsx must be a client boundary'
    );
    assert.doesNotMatch(
      facadeSrc,
      /^\s*['"]use client['"];/m,
      'CategoriesDirectorySsrFacade.tsx must remain a pure Server Component'
    );

    const staticRuntimeImports = extractStaticRuntimeSpecifiers(lazySrc);
    assert.deepEqual(
      staticRuntimeImports,
      ['react'],
      `LazyCategoriesDirectoryClient.tsx must statically import only 'react' at runtime (found: ${staticRuntimeImports.join(', ')})`
    );

    // Explicitly verify zero eager client imports of forbidden domain/icon/hub modules.
    for (const forbidden of [
      'leaderboard-hub',
      'CategoryIcon',
      'categories-url',
      'react-icons',
    ]) {
      assert.equal(
        lazySrc.includes(forbidden),
        false,
        `LazyCategoriesDirectoryClient.tsx must not reference ${forbidden}`
      );
    }

    assert.match(
      lazySrc,
      /import\s*\(\s*['"]\.\/CategoriesDirectoryClient['"]\s*\)/,
      'LazyCategoriesDirectoryClient.tsx must dynamically import ./CategoriesDirectoryClient'
    );
    assert.match(
      lazySrc,
      /React\.lazy\s*\(\s*loadCategoriesDirectoryClient\s*\)/,
      'LazyCategoriesDirectoryClient.tsx must use React.lazy(loadCategoriesDirectoryClient)'
    );
    assert.match(
      lazySrc,
      /directoryModulePromise\s*=\s*null/,
      'LazyCategoriesDirectoryClient.tsx must reset chunk promise on load failure for retry'
    );
    assert.match(
      lazySrc,
      /useIsomorphicLayoutEffect/,
      'LazyCategoriesDirectoryClient.tsx must use useIsomorphicLayoutEffect for commit replay'
    );
    assert.match(
      clientSrc,
      /hasUserSelectedGroupRef[\s\S]*?hasUserEditedQueryRef/,
      'CategoriesDirectoryClient.tsx must track group and query interaction refs independently so ?group= still hydrates when search replay fires first'
    );

    // categories/page.tsx must not statically runtime-import CategoriesDirectoryClient.
    const pageRuntimeImports = extractStaticRuntimeSpecifiers(pageSrc);
    assert.equal(
      pageRuntimeImports.some(
        (spec) =>
          spec.includes('CategoriesDirectoryClient') &&
          !spec.includes('LazyCategoriesDirectoryClient')
      ),
      false,
      'categories/page.tsx must not eagerly runtime-import CategoriesDirectoryClient'
    );
    assert.match(
      pageSrc,
      /export\s+const\s+revalidate\s*=\s*60\s*;/,
      'categories/page.tsx must preserve export const revalidate = 60 ISR'
    );
    assert.match(
      pageSrc,
      /<LazyCategoriesDirectoryClient[\s\S]*?ssrFallback=\{\s*<CategoriesDirectorySsrFacade/,
      'categories/page.tsx must wire LazyCategoriesDirectoryClient with CategoriesDirectorySsrFacade as ssrFallback'
    );

    // CategoriesDirectorySsrFacade must never import react-icons.
    assert.doesNotMatch(
      facadeSrc,
      /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/,
      'CategoriesDirectorySsrFacade.tsx must not import react-icons'
    );

    // Screen-only CSS containment in CategoriesDirectory.module.css (never applied to @media print).
    const cssNoComments = stripComments(cssSrc);
    const screenMatch = cssNoComments.match(/@media\s+screen\s*\{([\s\S]*)\}/);
    assert.ok(
      screenMatch?.[1],
      'CategoriesDirectory.module.css must wrap containment rules in @media screen'
    );
    const screenBody = screenMatch[1];
    assert.match(
      screenBody,
      /\.groupSectionDeferred\s*\{[^}]*contain:\s*layout\s+style;/,
      '.groupSectionDeferred must declare contain: layout style inside @media screen'
    );
    assert.match(
      screenBody,
      /\.groupSectionDeferred\s*\{[^}]*content-visibility:\s*auto;/,
      '.groupSectionDeferred must declare content-visibility: auto inside @media screen'
    );
    assert.match(
      screenBody,
      /\.groupSectionDeferred\s*\{[^}]*contain-intrinsic-block-size:\s*320px;/,
      '.groupSectionDeferred must declare contain-intrinsic-block-size: 320px inside @media screen'
    );
    const outsideScreen = cssNoComments.replace(
      /@media\s+screen\s*\{[\s\S]*\}/g,
      ''
    );
    assert.doesNotMatch(
      outsideScreen,
      /\b(?:contain|content-visibility|contain-intrinsic-block-size|overflow-clip-margin)\s*:/,
      'Containment rules must live strictly inside @media screen so @media print is unaffected'
    );
  });

  it('renders identical default SSR DOM between CategoriesDirectorySsrFacade and CategoriesDirectoryClient across vi/en/cs with screen-only containment on index >= 1', async () => {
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
        { default: CategoriesDirectorySsrFacade },
        { default: CategoriesDirectoryClient },
      ] = await Promise.all([
        import('../CategoriesDirectorySsrFacade'),
        import('../CategoriesDirectoryClient'),
      ]);

      for (const locale of LOCALES) {
        const fixture = buildDirectoryFixture(locale);

        const facadeHtml = renderWithZeroConsoleErrors(
          React.createElement(CategoriesDirectorySsrFacade, {
            categories: fixture.categories,
            groups: fixture.groups,
            locale,
            copy: fixture.copy,
          })
        );

        const clientHtml = renderWithZeroConsoleErrors(
          React.createElement(CategoriesDirectoryClient, {
            categories: fixture.categories,
            groups: fixture.groups,
            locale,
            copy: fixture.copy,
          })
        );

        assert.equal(
          normalizeFacadeMarker(facadeHtml),
          normalizeFacadeMarker(clientHtml),
          `${locale}: CategoriesDirectorySsrFacade SSR HTML must match CategoriesDirectoryClient 1:1 for 0.000 CLS`
        );

        // Verify above-the-fold section 0 (tech) has plain p-[0px]! while index >= 1 has groupSectionDeferred.
        assert.match(
          facadeHtml,
          /<section[^>]*data-testid="categories-group-tech"[^>]*class="p-\[0px\]!"/,
          `${locale}: first macro group (index 0) must not receive deferred containment class`
        );
        for (const deferredGroup of LEADERBOARD_MACRO_GROUP_ORDER.slice(1)) {
          assert.match(
            facadeHtml,
            new RegExp(
              `<section[^>]*data-testid="categories-group-${deferredGroup}"[^>]*class="p-\\[0px\\]! groupSectionDeferred"`
            ),
            `${locale}: below-the-fold macro group ${deferredGroup} (index >= 1) must receive groupSectionDeferred`
          );
        }

        // Verify all 38 category cards render in the SSR facade.
        for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
          assert.ok(
            facadeHtml.includes(`data-category-slug="${slug}"`),
            `${locale}: SSR facade must render card for ${slug}`
          );
        }

        // Wrapped LazyCategoriesDirectoryClient renders ssrFallback synchronously during SSR.
        const wrappedHtml = renderWithZeroConsoleErrors(
          React.createElement(LazyCategoriesDirectoryClient, {
            categories: fixture.categories,
            groups: fixture.groups,
            locale,
            copy: fixture.copy,
            ssrFallback: React.createElement(CategoriesDirectorySsrFacade, {
              categories: fixture.categories,
              groups: fixture.groups,
              locale,
              copy: fixture.copy,
            }),
          })
        );
        assert.ok(
          wrappedHtml.includes('data-lazy-section="categories-directory"') &&
            wrappedHtml.includes('data-categories-directory-facade="true"') &&
            wrappedHtml.includes('id="categories-search-input"') &&
            wrappedHtml.includes('data-group-filter="all"') &&
            wrappedHtml.includes('data-group-filter="tech"'),
          `${locale}: wrapped LazyCategoriesDirectoryClient SSR must include facade DOM hooks`
        );

        // Empty categories state also matches 1:1 between facade and client.
        const emptyFacadeHtml = renderWithZeroConsoleErrors(
          React.createElement(CategoriesDirectorySsrFacade, {
            categories: [],
            groups: fixture.groups,
            locale,
            copy: fixture.copy,
          })
        );
        const emptyClientHtml = renderWithZeroConsoleErrors(
          React.createElement(CategoriesDirectoryClient, {
            categories: [],
            groups: fixture.groups,
            locale,
            copy: fixture.copy,
          })
        );
        assert.equal(
          normalizeFacadeMarker(emptyFacadeHtml),
          normalizeFacadeMarker(emptyClientHtml),
          `${locale}: empty-state SSR HTML must match 1:1`
        );
        assert.ok(
          emptyFacadeHtml.includes('data-testid="categories-empty-state"')
        );
      }

      // ErrorBoundary falls back cleanly to SSR facade when child throws.
      const boundary = new CategoriesDirectoryErrorBoundary({
        fallback: React.createElement('div', { 'data-testid': 'ssr-fallback' }),
        children: React.createElement('div', { 'data-testid': 'live-client' }),
      });
      assert.equal(boundary.state.hasError, false);
      const nextState =
        CategoriesDirectoryErrorBoundary.getDerivedStateFromError();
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

  it('gates ?group= and ?q= URL params accurately and ignores clean/marketing URLs', () => {
    for (const clean of [
      null,
      undefined,
      '',
      '   ',
      '?',
      '?utm_source=google&utm_medium=cpc&ref=nav',
      new URLSearchParams('utm_campaign=tet&fbclid=abc'),
      {},
      { utm_source: 'nav' },
      { group: '', q: '   ' },
      Object.create({ group: 'tech', q: 'phone' }),
    ]) {
      assert.equal(
        hasCategoriesUrlParams(clean),
        false,
        `Expected ${String(clean)} to stay on SSR facade`
      );
    }

    for (const active of [
      '?group=tech',
      'group=foodStays',
      '?q=laptop',
      '?group=appliances&q=tivi',
      '?utm_source=nav&group=financeTelecom',
      '?group=',
      '?q=',
      new URLSearchParams('q=dien+thoai'),
      new URLSearchParams('group=healthEducation'),
      { group: 'tech' },
      { q: 'phone' },
      `?group=tech&pad=${'x'.repeat(20_000)}`,
    ]) {
      assert.equal(
        hasCategoriesUrlParams(active),
        true,
        `Expected ${String(active)} to trigger immediate client mount`
      );
    }
  });

  it('observes popstate, Navigation API currententrychange, same-route links, and beforeprint', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const winListeners = new Map<string, Set<EventListener>>();
    const navListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    const mockLoc = {
      pathname: '/categories',
      search: '',
      origin: 'https://rate.vn',
    };

    (globalThis as unknown as { window: unknown }).window = {
      location: mockLoc,
      navigation: {
        addEventListener(type: string, fn: EventListener) {
          let set = navListeners.get(type);
          if (!set) {
            set = new Set();
            navListeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) {
          navListeners.get(type)?.delete(fn);
        },
      },
      addEventListener(type: string, fn: EventListener) {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as unknown as { document: unknown }).document = {
      addEventListener(type: string, fn: EventListener) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        docListeners.get(type)?.delete(fn);
      },
    };

    try {
      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });

      // Clean popstate does not mount.
      for (const fn of winListeners.get('popstate') ?? []) {
        fn({ type: 'popstate' } as Event);
      }
      assert.equal(popMounts, 0);

      // Active ?group= popstate mounts.
      mockLoc.search = '?group=tech';
      for (const fn of winListeners.get('popstate') ?? []) {
        fn({ type: 'popstate' } as Event);
      }
      assert.equal(popMounts, 1);

      // Navigation API currententrychange with ?q= mounts.
      mockLoc.search = '?q=cafe';
      for (const fn of navListeners.get('currententrychange') ?? []) {
        fn({ type: 'currententrychange' } as Event);
      }
      assert.equal(popMounts, 2);

      // Off-route popstate and currententrychange with ?q= or ?group= must NOT mount.
      mockLoc.pathname = '/deals';
      mockLoc.search = '?q=iphone';
      for (const fn of winListeners.get('popstate') ?? []) {
        fn({ type: 'popstate' } as Event);
      }
      mockLoc.pathname = '/smartphones';
      mockLoc.search = '?group=tech';
      for (const fn of navListeners.get('currententrychange') ?? []) {
        fn({ type: 'currententrychange' } as Event);
      }
      assert.equal(
        popMounts,
        2,
        'Off-route popstate/currententrychange must not spuriously mount CategoriesDirectoryClient'
      );

      // Same-route /categories?group=foodStays anchor click mounts after location updates.
      mockLoc.pathname = '/categories';
      mockLoc.search = '';
      const navAnchor = new FakeElement('a', {
        href: '/categories?group=foodStays',
      });
      for (const fn of docListeners.get('click') ?? []) {
        fn({ target: navAnchor } as unknown as Event);
      }
      mockLoc.search = '?group=foodStays';
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(popMounts, 3);

      // Off-route anchor click does not schedule mount.
      mockLoc.search = '';
      const cardAnchor = new FakeElement('a', { href: '/smartphones' });
      for (const fn of docListeners.get('click') ?? []) {
        fn({ target: cardAnchor } as unknown as Event);
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(popMounts, 3);

      stopPop();
      assert.equal(winListeners.get('popstate')?.size ?? 0, 0);
      assert.equal(navListeners.get('currententrychange')?.size ?? 0, 0);
      assert.equal(docListeners.get('click')?.size ?? 0, 0);

      // beforeprint observer
      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      for (const fn of winListeners.get('beforeprint') ?? []) {
        fn({ type: 'beforeprint' } as Event);
      }
      assert.equal(printMounts, 1);
      stopPrint();
      assert.equal(winListeners.get('beforeprint')?.size ?? 0, 0);
    } finally {
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });

  it('detects interactive facade controls accurately and skips category links and hostile attributes', () => {
    const tree = buildFakeDirectoryTree(true);

    assert.deepEqual(
      detectCategoriesFacadeControl(tree.searchInput as unknown as EventTarget),
      {
        kind: 'search',
      }
    );
    assert.deepEqual(
      detectCategoriesFacadeControl(tree.allBtn as unknown as EventTarget),
      {
        kind: 'group-filter',
        group: 'all',
      }
    );
    assert.deepEqual(
      detectCategoriesFacadeControl(
        tree.techLabelSpan as unknown as EventTarget
      ),
      {
        kind: 'group-filter',
        group: 'tech',
      }
    );
    assert.deepEqual(
      detectCategoriesFacadeControl(tree.resetBtn as unknown as EventTarget),
      {
        kind: 'reset-filters',
      }
    );

    // Category card links and passive content must return null.
    assert.equal(
      detectCategoriesFacadeControl(
        tree.categoryCardLink as unknown as EventTarget
      ),
      null
    );
    assert.equal(
      detectCategoriesFacadeControl(
        tree.categoryCardTitle as unknown as EventTarget
      ),
      null
    );
    assert.equal(
      detectCategoriesFacadeControl(
        tree.passiveHeading as unknown as EventTarget
      ),
      null
    );

    // Hostile data-group-filter values must be rejected.
    for (const hostile of [
      '',
      '__proto__',
      'constructor',
      'prototype',
      'tech"][onclick]',
      'a'.repeat(41),
    ]) {
      const badBtn = new FakeElement('button', {
        'data-group-filter': hostile,
      });
      assert.equal(
        detectCategoriesFacadeControl(badBtn as unknown as EventTarget),
        null,
        `Hostile group filter "${hostile}" must be rejected`
      );
    }
  });

  it('captures search/paste/group-filter interactions, protects mid-tap activation, and replays onto live DOM', async () => {
    const tree = buildFakeDirectoryTree(true);
    const pending = createEmptyPendingCategoriesInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeCategoriesFacadeInteraction(
      tree.container as unknown as HTMLElement,
      {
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
      }
    );

    // Hovering or clicking a category card link never preloads or mounts.
    tree.container.dispatch('pointerover', tree.categoryCardTitle);
    tree.container.dispatch('pointerdown', tree.categoryCardTitle);
    tree.container.dispatch('click', tree.categoryCardTitle);
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);

    // Hovering a group filter pill preloads only (does not mount).
    tree.container.dispatch('pointerover', tree.techLabelSpan);
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);

    // Clicking a group filter pill guards pointerdown -> click and captures selectGroup.
    tree.container.dispatch('pointerdown', tree.techLabelSpan);
    assert.deepEqual(pointerStates, [true]);
    tree.container.dispatch('focusin', tree.techBtn);
    assert.equal(
      mounts,
      0,
      'focusin during active pointerdown must not unmount facade'
    );
    tree.container.dispatch('click', tree.techLabelSpan);
    assert.deepEqual(pointerStates, [true, false]);
    assert.equal(mounts, 1);
    assert.equal(pending.selectGroup, 'tech');
    assert.deepEqual(pending.focusControl, {
      kind: 'group-filter',
      group: 'tech',
    });

    // Typing into search captures query + caret without clobbering selectGroup.
    tree.searchInput.value = 'dien thoai';
    tree.searchInput.selectionStart = 4;
    tree.searchInput.selectionEnd = 10;
    tree.container.dispatch('input', tree.searchInput);
    assert.equal(pending.searchQuery, 'dien thoai');
    assert.equal(pending.selectionStart, 4);
    assert.equal(pending.selectionEnd, 10);
    assert.equal(pending.selectGroup, 'tech');
    assert.equal(mounts, 2);

    // Pasting into search computes spliced query + caret position.
    tree.searchInput.value = 'dien ';
    tree.searchInput.selectionStart = 5;
    tree.searchInput.selectionEnd = 5;
    tree.container.dispatch('paste', tree.searchInput, {
      clipboardData: {
        getData: (mime: string) => (mime === 'text' ? 'thoai' : ''),
      },
    });
    assert.equal(pending.searchQuery, 'dien thoai');
    assert.equal(pending.selectionStart, 10);
    assert.equal(pending.selectionEnd, 10);

    // Oversized paste at UTF-16 surrogate boundary clamps cleanly to maxLength (120).
    tree.searchInput.value = '';
    tree.searchInput.selectionStart = 0;
    tree.searchInput.selectionEnd = 0;
    const boundaryPayload = `${'a'.repeat(119)}😀overflow`;
    tree.container.dispatch('paste', tree.searchInput, {
      clipboardData: {
        getData: (mime: string) => (mime === 'text' ? boundaryPayload : ''),
      },
    });
    assert.equal(pending.searchQuery?.length, 119);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        pending.searchQuery ?? ''
      ),
      false,
      'Clamped paste query must not end with a lone UTF-16 surrogate'
    );
    assert.equal(pending.selectionStart, 119);
    assert.equal(pending.selectionEnd, 119);

    // Restore normal query before verifying replay onto live DOM.
    tree.searchInput.value = 'dien thoai';
    tree.searchInput.selectionStart = 10;
    tree.searchInput.selectionEnd = 10;
    tree.container.dispatch('input', tree.searchInput);

    stop();

    // Replay captured searchQuery + selectGroup onto freshly committed live DOM.
    const origDocument = globalThis.document;
    const liveTree = buildFakeDirectoryTree(false);
    (globalThis as unknown as { document: unknown }).document = {
      body: {},
      documentElement: {},
      activeElement: null,
    };
    try {
      const cancelReplay = replayPendingCategoriesInteraction(
        liveTree.container as unknown as HTMLElement,
        pending
      );

      // Pending state is cleared immediately on replay.
      assert.deepEqual(pending, createEmptyPendingCategoriesInteraction());
      // Search input value applied synchronously + input event dispatched + focus/caret restored.
      assert.equal(liveTree.searchInput.value, 'dien thoai');
      assert.equal(liveTree.searchInput.dispatchedEvents.length, 1);
      assert.equal(liveTree.searchInput.dispatchedEvents[0]?.type, 'input');
      assert.equal(liveTree.searchInput.focusCount, 1);
      assert.deepEqual(liveTree.searchInput.lastSelectionRange, [10, 10]);

      // Group filter pill click replays on deferred macrotask.
      assert.equal(liveTree.techBtn.clickCount, 0);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(liveTree.techBtn.clickCount, 1);
      cancelReplay();

      // Cancellation before macrotask prevents click replay.
      const pendingCancel = createEmptyPendingCategoriesInteraction();
      pendingCancel.selectGroup = 'tech';
      const cancelEarly = replayPendingCategoriesInteraction(
        liveTree.container as unknown as HTMLElement,
        pendingCancel
      );
      cancelEarly();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(liveTree.techBtn.clickCount, 1);
    } finally {
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });
});
