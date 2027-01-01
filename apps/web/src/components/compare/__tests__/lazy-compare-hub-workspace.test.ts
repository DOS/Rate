import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import { pickClientMessages } from '@/lib/client-messages';
import CompareHubSsrFacade, {
  safeCompareInternalHref,
  safeCompareMediaUrl,
} from '../CompareHubSsrFacade';
import LazyCompareHubWorkspace, {
  type CompareHubFacadeControlDescriptor,
  type CompareHubUrlMountRefs,
  CompareHubErrorBoundary,
  canRestoreCompareHubTray,
  claimCompareHubUrlMount,
  clearPendingCompareHubInteraction,
  commitCompareHubPendingInteraction,
  createEmptyPendingCompareHubInteraction,
  detectCompareHubFacadeControl,
  hasCompareHubExplicitSelectionParams,
  hasCompareHubUrlParams,
  hasNonDefaultCompareHubProps,
  hasSavedCompareTray,
  normalizeCompareUrlSearchKey,
  observeCompareBeforePrintMount,
  observeCompareHubFacadeInteraction,
  observeComparePopStateMount,
  observeCompareScrollStickyMount,
  releaseFailedCompareHubUrlMount,
  replayPendingCompareHubInteraction,
} from '../LazyCompareHubWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const facadePath = join(
  webSrcDir,
  'components/compare/CompareHubSsrFacade.tsx'
);
const lazyLoaderPath = join(
  webSrcDir,
  'components/compare/LazyCompareHubWorkspace.tsx'
);
const comparePagePath = join(webSrcDir, 'app/[locale]/compare/page.tsx');
const selfPath = fileURLToPath(import.meta.url);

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

function makePhone(
  slug: string,
  name: string,
  brand: string,
  price: number,
  userRating: number,
  expertScore10: number,
  overrides: Partial<Record<string, unknown>> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    min_price: price,
    max_price: price + 2_000_000,
    merchant_count: 5,
    offer_count: 5,
    user_rating_weighted: userRating,
    average_rating: userRating,
    total_reviews: 48,
    authentic_review_count: 40,
    expert_rating: expertScore10,
    image_url: `https://cdn.rate.vn/products/${slug}.webp`,
    key_specs: {
      screen: '6.8 inch OLED 120Hz',
      chip: 'Flagship SoC',
      ram: '12 GB',
      storage: '256 GB',
      battery: '5000 mAh',
      camera: '200 MP',
    },
    metadata: {
      category_slug: 'smartphones',
      expert_score_10: expertScore10,
    },
    specifications: {
      display: { size: '6.8 inch', type: 'LTPO OLED' },
      hardware: { chipset: 'Flagship SoC', ram: '12 GB', storage: '256 GB' },
      camera: { main_camera: '200 MP OIS', front_camera: '12 MP' },
      battery: { capacity: '5000 mAh', wired_charging: '45W' },
    },
    ...overrides,
  } as unknown as MasterProduct;
}

const SAMPLE_PRODUCTS: MasterProduct[] = [
  makePhone(
    'iphone-16-pro-max',
    'iPhone 16 Pro Max',
    'Apple',
    32_990_000,
    4.8,
    9.2
  ),
  makePhone(
    'samsung-galaxy-s25-ultra',
    'Samsung Galaxy S25 Ultra',
    'Samsung',
    29_990_000,
    4.6,
    8.8,
    {
      key_specs: {
        screen: '6.9 inch AMOLED',
        chip: 'Snapdragon 8 Elite',
        ram: '16 GB',
        storage: '512 GB',
        battery: '5500 mAh',
      },
      specifications: {
        display: { size: '6.9 inch', type: 'AMOLED' },
        hardware: {
          chipset: 'Snapdragon 8 Elite',
          ram: '16 GB',
          storage: '512 GB',
        },
        battery: { capacity: '5500 mAh' },
      },
    }
  ),
];

const SAMPLE_CANDIDATES: MasterProduct[] = [
  ...SAMPLE_PRODUCTS,
  makePhone(
    'xiaomi-15-ultra',
    'Xiaomi 15 Ultra',
    'Xiaomi',
    26_990_000,
    4.5,
    8.4
  ),
  makePhone(
    'oppo-find-x8-pro',
    'OPPO Find X8 Pro',
    'OPPO',
    24_990_000,
    4.4,
    8.2
  ),
];

interface MockElement {
  tagName: string;
  attrs: Record<string, string>;
  textContent: string;
  parentElement: MockElement | null;
  children: MockElement[];
  value: string;
  checked: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  isConnected: boolean;
  clicked: number;
  focused: number;
  lastFocusOptions: unknown;
  rectBottom: number;
  dispatchedEvents: string[];
  listeners: Map<string, Set<EventListener>>;
  getAttribute: (name: string) => string | null;
  getBoundingClientRect: () => { bottom: number };
  closest: (selector: string) => MockElement | null;
  contains: (node: unknown) => boolean;
  querySelector: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
  addEventListener: (type: string, fn: EventListener) => void;
  removeEventListener: (type: string, fn: EventListener) => void;
  dispatch: (type: string, extra?: Record<string, unknown>) => void;
  dispatchEvent: (event: Event) => boolean;
  click: () => void;
  focus: (options?: unknown) => void;
  setSelectionRange: (start: number, end: number) => void;
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const s = selector.trim();
  if (s === 'a[href]') {
    return el.tagName === 'A' && typeof el.attrs.href === 'string';
  }
  if (s === 'button') return el.tagName === 'BUTTON';
  if (s === 'div') return el.tagName === 'DIV';
  if (s === 'table thead') {
    return el.tagName === 'THEAD' && el.parentElement?.tagName === 'TABLE';
  }
  if (s === '[role="group"]') return el.attrs.role === 'group';
  if (s === '[data-compare-hub-facade="true"]') {
    return el.attrs['data-compare-hub-facade'] === 'true';
  }
  const attrOnlyMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(s);
  if (attrOnlyMatch) {
    const [, attr, val] = attrOnlyMatch;
    return el.attrs[attr!] === val;
  }
  if (s === 'input#compare-autocomplete-input') {
    return (
      el.tagName === 'INPUT' && el.attrs.id === 'compare-autocomplete-input'
    );
  }
  if (s === 'input#toggle-diff-only') {
    return el.tagName === 'INPUT' && el.attrs.id === 'toggle-diff-only';
  }
  if (s === 'label[for="toggle-diff-only"]') {
    return el.tagName === 'LABEL' && el.attrs.for === 'toggle-diff-only';
  }
  if (s === 'input#toggle-highlight-winners') {
    return el.tagName === 'INPUT' && el.attrs.id === 'toggle-highlight-winners';
  }
  if (s === 'label[for="toggle-highlight-winners"]') {
    return (
      el.tagName === 'LABEL' && el.attrs.for === 'toggle-highlight-winners'
    );
  }
  const tagAttrMatch = /^([a-z]+)\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(s);
  if (tagAttrMatch) {
    const [, tag, attr, val] = tagAttrMatch;
    return el.tagName === tag!.toUpperCase() && el.attrs[attr!] === val;
  }
  return false;
}

function createMockElement(
  tagName: string,
  attrs: Record<string, string> = {},
  textContent = ''
): MockElement {
  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    attrs: { ...attrs },
    textContent,
    parentElement: null,
    children: [],
    value: '',
    checked: false,
    selectionStart: null,
    selectionEnd: null,
    isConnected: true,
    clicked: 0,
    focused: 0,
    lastFocusOptions: undefined,
    rectBottom: 500,
    dispatchedEvents: [],
    listeners: new Map(),
    getAttribute(name: string) {
      return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
    },
    getBoundingClientRect() {
      return { bottom: el.rectBottom };
    },
    closest(selector: string) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(node: unknown) {
      let cur = node as MockElement | null;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const out: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    addEventListener(type: string, fn: EventListener) {
      let set = el.listeners.get(type);
      if (!set) {
        set = new Set();
        el.listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      el.listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, extra: Record<string, unknown> = {}) {
      const evt = { target: el, ...extra } as unknown as Event;
      let cur: MockElement | null = el;
      while (cur) {
        const set = cur.listeners.get(type);
        if (set) {
          for (const fn of [...set]) {
            fn(evt);
          }
        }
        cur = cur.parentElement;
      }
    },
    dispatchEvent(event: Event) {
      el.dispatchedEvents.push(event.type);
      return true;
    },
    click() {
      el.clicked += 1;
      if (el.tagName === 'INPUT' && el.attrs.type === 'checkbox') {
        el.checked = !el.checked;
      }
    },
    focus(options?: unknown) {
      el.focused += 1;
      el.lastFocusOptions = options;
    },
    setSelectionRange(start: number, end: number) {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
  };
  return el;
}

function appendChild(parent: MockElement, child: MockElement): MockElement {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function withMockWindow<T>(
  initialSearch: string,
  fn: (ctx: {
    setSearch: (s: string) => void;
    setScrollY: (y: number) => void;
    dispatchWindow: (type: string, extra?: Record<string, unknown>) => void;
    windowListenerCount: (type: string) => number;
    setActiveElement: (el: unknown) => void;
  }) => T
): T {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  let search = initialSearch;
  let scrollY = 0;
  const listeners = new Map<string, Set<EventListener>>();
  const mockBody = createMockElement('body');
  const mockDoc = {
    activeElement: mockBody as unknown,
    body: mockBody,
    documentElement: createMockElement('html'),
  };

  g.window = {
    location: {
      get search() {
        return search;
      },
    },
    get scrollY() {
      return scrollY;
    },
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  g.document = mockDoc;

  try {
    return fn({
      setSearch: (s: string) => {
        search = s;
      },
      setScrollY: (y: number) => {
        scrollY = y;
      },
      dispatchWindow: (type: string, extra: Record<string, unknown> = {}) => {
        const set = listeners.get(type);
        if (!set) return;
        for (const listener of [...set]) {
          listener(extra as unknown as Event);
        }
      },
      windowListenerCount: (type: string) => listeners.get(type)?.size ?? 0,
      setActiveElement: (el: unknown) => {
        mockDoc.activeElement = el;
      },
    });
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
  }
}

describe('LazyCompareHubWorkspace & CompareHubSsrFacade (DOS/Rate#4072)', () => {
  it('enforces strict static isolation, zero monolith imports, and zero em/en-dashes', () => {
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
    const comparePageSrc = readFileSync(comparePagePath, 'utf8');
    const selfSrc = readFileSync(selfPath, 'utf8');

    for (const [label, src] of [
      ['CompareHubSsrFacade.tsx', facadeSrc],
      ['LazyCompareHubWorkspace.tsx', lazySrc],
      ['compare/page.tsx', comparePageSrc],
      ['lazy-compare-hub-workspace.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }

    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyCompareHubWorkspace.tsx must be a client boundary'
    );
    assert.doesNotMatch(
      facadeSrc,
      /^['"]use client['"];/m,
      'CompareHubSsrFacade.tsx must remain a pure Server Component'
    );

    const lazyRuntimeImports = extractStaticRuntimeSpecifiers(lazySrc);
    assert.deepEqual(
      lazyRuntimeImports,
      ['react', 'next/navigation'],
      `LazyCompareHubWorkspace.tsx must statically import only 'react' and 'next/navigation' at runtime (found: ${lazyRuntimeImports.join(', ')})`
    );

    const facadeRuntimeImports = extractStaticRuntimeSpecifiers(facadeSrc);
    for (const banned of [
      './CompareWorkspace',
      '@/components/compare/CompareWorkspace',
      '@/lib/rate-domain',
      '@/lib/rate-domain-core',
      '@/lib/deal-radar',
      'zod',
      'lucide-react',
      'react-icons',
    ]) {
      assert.ok(
        !facadeRuntimeImports.some(
          (spec) => spec === banned || spec.startsWith(`${banned}/`)
        ),
        `CompareHubSsrFacade.tsx must not statically import ${banned}`
      );
    }

    assert.match(
      facadeSrc,
      /import\s*\{[^}]*\bsafeExternalHttpUrl\b[^}]*\}\s*from\s*['"]@\/lib\/seo['"]/,
      'CompareHubSsrFacade.tsx must use safeExternalHttpUrl for external media safety'
    );

    assert.match(
      lazySrc,
      /import\(['"]\.\/CompareWorkspace['"]\)/,
      'LazyCompareHubWorkspace.tsx must dynamically import ./CompareWorkspace'
    );
    assert.match(
      lazySrc,
      /React\.lazy\(loadCompareWorkspace\)/,
      'LazyCompareHubWorkspace.tsx must use React.lazy(loadCompareWorkspace)'
    );
    assert.match(
      lazySrc,
      /compareWorkspaceModulePromise\s*=\s*null;/,
      'LazyCompareHubWorkspace.tsx must reset chunk promise on load failure for retry'
    );
    assert.match(
      lazySrc,
      /useIsomorphicLayoutEffect/,
      'LazyCompareHubWorkspace.tsx must use useIsomorphicLayoutEffect for commit replay'
    );

    assert.doesNotMatch(
      comparePageSrc,
      /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/CompareWorkspace['"]/,
      'compare/page.tsx must not statically import CompareWorkspace'
    );
    assert.match(
      comparePageSrc,
      /<LazyCompareHubWorkspace[\s\S]*?ssrFallback=\{\s*<CompareHubSsrFacade/,
      'compare/page.tsx must render LazyCompareHubWorkspace with CompareHubSsrFacade as ssrFallback'
    );
  });

  it('renders full SSR parity with 5-star User-before-Expert ratings and zero /10 strings across vi/en/cs', () => {
    for (const locale of LOCALES) {
      const messages = pickClientMessages(RAW_MESSAGES[locale], 'compare');
      const facadeHtml = renderWithZeroConsoleErrors(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareHubSsrFacade, {
            initialProducts: SAMPLE_PRODUCTS,
            catalogCandidates: SAMPLE_CANDIDATES,
            initialCategory: 'smartphones',
            hasExplicitSlugs: false,
            hasExplicitEmpty: false,
            locale,
          })
        )
      );

      assert.ok(
        facadeHtml.includes('data-compare-hub-facade="true"'),
        `${locale}: facade root marker missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="compare-category-picker-btn"'),
        `${locale}: category picker button missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="compare-add-product-btn"'),
        `${locale}: add product button missing`
      );
      assert.ok(
        facadeHtml.includes('id="compare-autocomplete-input"'),
        `${locale}: autocomplete input missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="popular-battle-1v1-link"'),
        `${locale}: popular 1v1 versus links missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="compare-phone-cards"'),
        `${locale}: mobile product cards missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="compare-radar-row"'),
        `${locale}: radar row missing`
      );
      assert.ok(
        facadeHtml.includes('data-testid="compare-spec-collapse-btn"'),
        `${locale}: spec collapse trigger missing`
      );
      assert.ok(
        facadeHtml.includes('iPhone 16 Pro Max') &&
          facadeHtml.includes('Samsung Galaxy S25 Ultra'),
        `${locale}: selected product names missing`
      );

      // Owner Rule 8: zero /10, thang 10, out of 10, or raw 10-point score text.
      assert.doesNotMatch(
        facadeHtml,
        /\/\s*10\b|thang\s+(?:điểm\s+)?10|out of 10|10-point|10bod/i,
        `${locale}: SSR facade must never emit /10 or 10-point strings`
      );
      const visibleText = facadeHtml.replace(/<[^>]+>/g, ' ');
      const accessibleLabels = Array.from(
        facadeHtml.matchAll(/(?:aria-label|title)="([^"]*)"/g),
        (m) => m[1] ?? ''
      ).join(' ');
      const userFacingText = `${visibleText} ${accessibleLabels}`;
      assert.ok(
        !userFacingText.includes('9.2') &&
          !userFacingText.includes('9,2') &&
          !userFacingText.includes('8.8') &&
          !userFacingText.includes('8,8'),
        `${locale}: SSR facade must convert 10-point expert ratings (9.2 -> 4.6, 8.8 -> 4.4) to 5-star scale`
      );
      assert.ok(
        (visibleText.includes('4.6') || visibleText.includes('4,6')) &&
          (visibleText.includes('4.4') || visibleText.includes('4,4')),
        `${locale}: SSR facade must display converted 5-star expert ratings (4.6 and 4.4)`
      );

      // Mobile cards match CompareWorkspace (5-star User rating), and User
      // rating MUST appear strictly before Expert rating in desktop headers
      // and matrix table rows.
      const cardsStart = facadeHtml.indexOf('data-testid="compare-phone-card"');
      const cardsEnd = facadeHtml.indexOf('</table>');
      assert.ok(cardsStart > -1 && cardsEnd > cardsStart);

      const firstCardHtml = facadeHtml.slice(
        cardsStart,
        facadeHtml.indexOf('</li>', cardsStart)
      );
      const cardUserIdx =
        firstCardHtml.indexOf('4.8') !== -1
          ? firstCardHtml.indexOf('4.8')
          : firstCardHtml.indexOf('4,8');
      assert.ok(
        cardUserIdx > -1,
        `${locale}: mobile card must render User 5-star rating (4.8)`
      );
      const cardExpertIdx =
        firstCardHtml.indexOf('4.6') !== -1
          ? firstCardHtml.indexOf('4.6')
          : firstCardHtml.indexOf('4,6');
      assert.ok(
        cardUserIdx > -1 && cardExpertIdx > -1 && cardUserIdx < cardExpertIdx,
        `${locale}: mobile card matches CompareWorkspace with User 5-star rating before Expert 5-star rating`
      );

      const theadStart = facadeHtml.indexOf('<thead');
      const theadEnd = facadeHtml.indexOf('</thead>');
      const theadHtml = facadeHtml.slice(theadStart, theadEnd);
      const headUserIdx =
        theadHtml.indexOf('4.8') !== -1
          ? theadHtml.indexOf('4.8')
          : theadHtml.indexOf('4,8');
      const headExpertIdx =
        theadHtml.indexOf('4.6') !== -1
          ? theadHtml.indexOf('4.6')
          : theadHtml.indexOf('4,6');
      assert.ok(
        headUserIdx > -1 && headExpertIdx > -1 && headUserIdx < headExpertIdx,
        `${locale}: desktop table header must render User rating before Expert rating`
      );

      const tbodyStart = facadeHtml.indexOf('<tbody');
      const tbodyEnd = facadeHtml.indexOf('</tbody>');
      const tbodyHtml = facadeHtml.slice(tbodyStart, tbodyEnd);
      const localeCompare = RAW_MESSAGES[locale].compare as Record<
        string,
        string
      >;
      for (const dupKey of [
        'rowRatingWeighted',
        'rowExpertRating',
        'rowMinPrice',
      ] as const) {
        assert.ok(
          !tbodyHtml.includes(localeCompare[dupKey]!),
          `${locale}: matrix body must omit duplicated header row ${dupKey} (DOS/Rate#7033)`
        );
      }

      // Wrapped LazyCompareHubWorkspace SSR includes full facade markup.
      const wrappedHtml = renderWithZeroConsoleErrors(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LazyCompareHubWorkspace, {
            initialProducts: SAMPLE_PRODUCTS,
            catalogCandidates: SAMPLE_CANDIDATES,
            initialCategory: 'smartphones',
            hasExplicitSlugs: false,
            hasExplicitEmpty: false,
            locale,
            ssrFallback: React.createElement(CompareHubSsrFacade, {
              initialProducts: SAMPLE_PRODUCTS,
              catalogCandidates: SAMPLE_CANDIDATES,
              initialCategory: 'smartphones',
              hasExplicitSlugs: false,
              hasExplicitEmpty: false,
              locale,
            }),
          })
        )
      );
      assert.ok(
        wrappedHtml.includes('data-lazy-section="compare-hub"') &&
          wrappedHtml.includes('data-compare-hub-hydrated="false"') &&
          wrappedHtml.includes('data-compare-hub-facade="true"'),
        `${locale}: wrapped LazyCompareHubWorkspace SSR must render compare-hub container and SSR facade`
      );

      // Deep-link SSR (`hasExplicitSlugs: true`) must still render only the
      // SSR facade without mounting `React.lazy` inside SSR `<Suspense>`, so
      // `compare-radar-row` is never duplicated during streaming/hydration.
      const deepLinkSsrHtml = renderWithZeroConsoleErrors(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LazyCompareHubWorkspace, {
            initialProducts: SAMPLE_PRODUCTS,
            catalogCandidates: SAMPLE_CANDIDATES,
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            hasExplicitEmpty: false,
            locale,
            ssrFallback: React.createElement(CompareHubSsrFacade, {
              initialProducts: SAMPLE_PRODUCTS,
              catalogCandidates: SAMPLE_CANDIDATES,
              initialCategory: 'smartphones',
              hasExplicitSlugs: true,
              hasExplicitEmpty: false,
              locale,
            }),
          })
        )
      );
      const radarMatches = deepLinkSsrHtml.match(
        /data-testid="compare-radar-row"/g
      );
      assert.equal(
        radarMatches?.length ?? 0,
        1,
        `${locale}: deep-link SSR must render exactly one compare-radar-row`
      );
    }
  });

  it('renders empty state cleanly and sanitizes external/internal URLs', () => {
    const messages = pickClientMessages(RAW_MESSAGES.en, 'compare');
    const emptyHtml = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(CompareHubSsrFacade, {
          initialProducts: [],
          catalogCandidates: SAMPLE_CANDIDATES,
          initialCategory: 'smartphones',
          hasExplicitSlugs: false,
          hasExplicitEmpty: true,
          locale: 'en',
        })
      )
    );
    assert.ok(
      emptyHtml.includes('data-testid="compare-empty-seed-top3-btn"'),
      'empty state must render seed-top-3 CTA button'
    );

    assert.equal(
      safeCompareMediaUrl('https://cdn.rate.vn/img/phone.webp'),
      'https://cdn.rate.vn/img/phone.webp'
    );
    assert.equal(safeCompareMediaUrl('/img/phone.webp'), '/img/phone.webp');
    assert.equal(safeCompareMediaUrl('javascript:alert(1)'), '');
    assert.equal(safeCompareMediaUrl('data:image/svg+xml,<svg/>'), '');
    assert.equal(safeCompareMediaUrl('http://localhost/secret.png'), '');
    assert.equal(safeCompareMediaUrl('http://169.254.169.254/latest'), '');
    assert.equal(
      safeCompareMediaUrl('https://user:pass@cdn.rate.vn/a.png'),
      ''
    );
    assert.equal(safeCompareMediaUrl('//evil.example/a.png'), '');
    assert.equal(safeCompareMediaUrl('/../etc/passwd'), '');
    assert.equal(safeCompareMediaUrl('https://cdn.rate.vn/\uD800.png'), '');

    assert.equal(safeCompareInternalHref('/compare/a-vs-b'), '/compare/a-vs-b');
    assert.equal(safeCompareInternalHref('//evil.com', '/compare'), '/compare');
    assert.equal(
      safeCompareInternalHref('javascript:alert(1)', '/compare'),
      '/compare'
    );
    assert.equal(
      safeCompareInternalHref('/compare/../admin', '/compare'),
      '/compare'
    );

    // ErrorBoundary fallback parity
    assert.deepEqual(CompareHubErrorBoundary.getDerivedStateFromError(), {
      hasError: true,
    });

    // Sparse products (total rows <= INITIAL_VISIBLE_SPEC_ROWS = 8) omit the
    // spec-collapse button to match CompareWorkspace's sliceProgressiveSpecGroups.
    const sparseProducts = [
      makePhone('sparse-a', 'Sparse A', 'BrandA', 10_000_000, 4.5, 8.0, {
        specifications: { display: { size: '6.1 inch' } },
        key_specs: { screen: '6.1 inch' },
      }),
      makePhone('sparse-b', 'Sparse B', 'BrandB', 11_000_000, 4.4, 7.8, {
        specifications: { display: { size: '6.2 inch' } },
        key_specs: { screen: '6.2 inch' },
      }),
    ];
    const sparseHtml = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: pickClientMessages(RAW_MESSAGES.en, 'compare'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(CompareHubSsrFacade, {
          initialProducts: sparseProducts,
          catalogCandidates: sparseProducts,
          initialCategory: 'smartphones',
          locale: 'en',
        })
      )
    );
    assert.ok(
      !sparseHtml.includes('data-testid="compare-spec-collapse-btn"'),
      'Sparse products (<= 8 total rows) must not emit compare-spec-collapse-btn'
    );

    // SSR parity (DOS/Rate#7033): 2-product matrix shows quick-add column, drops
    // duplicate header rows from <tbody>, keeps extended metrics, and aligns colSpan.
    const enCompare = RAW_MESSAGES.en.compare as Record<string, string>;
    const sparseThead = sparseHtml.match(/<thead[\s\S]*?<\/thead>/)?.[0] ?? '';
    const sparseTbody = sparseHtml.match(/<tbody[\s\S]*?<\/tbody>/)?.[0] ?? '';
    assert.ok(
      sparseThead.includes('data-testid="compare-quick-add-col"') &&
        sparseThead.includes('data-compare-slot-trigger="add"'),
      'SSR facade with 2 products must render quick-add column'
    );
    assert.equal(
      (sparseThead.match(/<th\b/g) ?? []).length,
      4,
      'SSR facade with 2 products must render 4 <th> cells'
    );
    for (const dupKey of [
      'rowRatingWeighted',
      'rowExpertRating',
      'rowMinPrice',
    ] as const) {
      assert.ok(
        !sparseTbody.includes(enCompare[dupKey]!),
        `SSR facade <tbody> must omit duplicated header row ${dupKey}`
      );
    }
    assert.ok(
      sparseTbody.includes(enCompare.rowPriceRange!) &&
        sparseTbody.includes(enCompare.rowMerchantCount!) &&
        sparseTbody.includes(enCompare.rowValuePerPoint!),
      'SSR facade <tbody> must retain extended market_trust metrics'
    );
    assert.ok(
      sparseTbody.includes('colSpan="4"') ||
        sparseTbody.includes('colspan="4"'),
      'SSR facade group divider colSpan must match 4 columns'
    );

    // 4-product matrix omits the quick-add column and aligns colSpan to 5.
    const fourProducts = [
      ...sparseProducts,
      makePhone('sparse-c', 'Sparse C', 'BrandC', 12_000_000, 4.3, 7.6),
      makePhone('sparse-d', 'Sparse D', 'BrandD', 13_000_000, 4.2, 7.4),
    ];
    const fourHtml = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: pickClientMessages(RAW_MESSAGES.en, 'compare'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(CompareHubSsrFacade, {
          initialProducts: fourProducts,
          catalogCandidates: fourProducts,
          initialCategory: 'smartphones',
          locale: 'en',
        })
      )
    );
    const fourThead = fourHtml.match(/<thead[\s\S]*?<\/thead>/)?.[0] ?? '';
    const fourTbody = fourHtml.match(/<tbody[\s\S]*?<\/tbody>/)?.[0] ?? '';
    assert.ok(
      !fourThead.includes('data-testid="compare-quick-add-col"'),
      'SSR facade with 4 products must omit quick-add column'
    );
    assert.equal(
      (fourThead.match(/<th\b/g) ?? []).length,
      5,
      'SSR facade with 4 products must render 5 <th> cells'
    );
    assert.ok(
      fourTbody.includes('colSpan="5"') || fourTbody.includes('colspan="5"'),
      'SSR facade 4-product group divider colSpan must match 5 columns'
    );
  });

  it('detects compare URL query params and non-default props for eager activation', () => {
    assert.equal(hasCompareHubUrlParams(''), false);
    assert.equal(hasCompareHubUrlParams('?'), false);
    assert.equal(hasCompareHubUrlParams(null), false);
    assert.equal(hasCompareHubUrlParams(undefined), false);
    assert.equal(hasCompareHubUrlParams('?utm_source=google&ref=home'), false);
    assert.equal(hasCompareHubUrlParams('?empty=0'), false);
    assert.equal(hasCompareHubUrlParams('?empty=false'), false);
    assert.equal(hasCompareHubUrlParams({ __proto__: 'smartphones' }), false);

    assert.equal(hasCompareHubUrlParams('?slugs=iphone-16,galaxy-s25'), true);
    assert.equal(hasCompareHubUrlParams('?cat=laptops'), true);
    assert.equal(hasCompareHubUrlParams('?category=earbuds'), true);
    assert.equal(hasCompareHubUrlParams('?empty=1'), true);
    assert.equal(hasCompareHubUrlParams('?empty=true'), true);
    assert.equal(hasCompareHubUrlParams('?preset=camera'), true);
    assert.equal(hasCompareHubUrlParams('?weights=camera:5'), true);
    assert.equal(
      hasCompareHubUrlParams(new URLSearchParams('cat=tablets')),
      true
    );
    assert.equal(
      hasCompareHubUrlParams({ slugs: 'iphone-16,xiaomi-15' }),
      true
    );
    assert.equal(hasCompareHubUrlParams({ slugs: '\u0000bad' }), false);
    assert.equal(hasCompareHubUrlParams({ cat: 'a\uD800b' }), false);

    assert.equal(
      hasNonDefaultCompareHubProps({
        hasExplicitSlugs: false,
        hasExplicitEmpty: false,
        layout: 'compare',
        initialWeightMode: 'default',
        initialShowWeightSliders: false,
      }),
      false
    );
    assert.equal(
      hasNonDefaultCompareHubProps({ hasExplicitSlugs: true }),
      true
    );
    assert.equal(
      hasNonDefaultCompareHubProps({ hasExplicitEmpty: true }),
      true
    );
    assert.equal(hasNonDefaultCompareHubProps({ layout: 'versus' }), true);
    assert.equal(
      hasNonDefaultCompareHubProps({ initialWeightMode: 'camera' }),
      true
    );
    assert.equal(
      hasNonDefaultCompareHubProps({ initialShowWeightSliders: true }),
      true
    );
  });

  it('exempts navigation links and detects interactive controls accurately', () => {
    const link = createMockElement('a', {
      href: '/compare/iphone-16-vs-galaxy-s25',
      'data-testid': 'popular-battle-1v1-link',
    });
    const linkSpan = appendChild(link, createMockElement('span', {}, '1v1'));
    assert.equal(detectCompareHubFacadeControl(link), null);
    assert.equal(detectCompareHubFacadeControl(linkSpan), null);

    const searchInput = createMockElement('input', {
      id: 'compare-autocomplete-input',
    });
    assert.deepEqual(detectCompareHubFacadeControl(searchInput), {
      kind: 'search',
    });

    const pickerBtn = createMockElement('button', {
      'data-testid': 'compare-category-picker-btn',
    });
    assert.deepEqual(detectCompareHubFacadeControl(pickerBtn), {
      kind: 'category-picker',
    });

    const quickCatBtn = createMockElement('button', {
      'data-compare-quick-cat': 'laptops',
      'data-compare-quick-cat-index': '2',
    });
    assert.deepEqual(detectCompareHubFacadeControl(quickCatBtn), {
      kind: 'quick-category',
      slug: 'laptops',
      index: 2,
    });

    const diffLabel = createMockElement('label', { for: 'toggle-diff-only' });
    assert.deepEqual(detectCompareHubFacadeControl(diffLabel), {
      kind: 'toggle-diff',
    });

    const presetBtn = createMockElement('button', {
      'data-testid': 'compare-weights-preset-camera',
    });
    assert.deepEqual(detectCompareHubFacadeControl(presetBtn), {
      kind: 'weight-preset',
      presetId: 'camera',
    });

    const csvBtn = createMockElement('button', {
      'data-testid': 'compare-export-csv-btn',
    });
    assert.equal(detectCompareHubFacadeControl(csvBtn), null);

    const jsonBtn = createMockElement('button', {
      'data-testid': 'compare-export-json-btn',
    });
    assert.equal(detectCompareHubFacadeControl(jsonBtn), null);

    const copyMdBtn = createMockElement('button', {
      'data-compare-action': 'copy-markdown',
    });
    assert.equal(detectCompareHubFacadeControl(copyMdBtn), null);

    const copyLinkBtn = createMockElement('button', {
      'data-compare-action': 'copy-link',
    });
    assert.deepEqual(detectCompareHubFacadeControl(copyLinkBtn), {
      kind: 'toolbar-action',
      action: 'copy-link',
      labelText: '',
    });
  });

  it('guards pointerdown/Space activation, handles focusout, replays interactions with fake timers, and cleans up on unmount', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    withMockWindow('', (win) => {
      const container = createMockElement('div', {
        'data-lazy-section': 'compare-hub',
      });
      const facadeRoot = appendChild(
        container,
        createMockElement('div', { 'data-compare-hub-facade': 'true' })
      );
      const searchInput = appendChild(
        facadeRoot,
        createMockElement('input', { id: 'compare-autocomplete-input' })
      );
      const pickerBtn = appendChild(
        facadeRoot,
        createMockElement('button', {
          'data-testid': 'compare-category-picker-btn',
        })
      );
      const diffCheckbox = appendChild(
        facadeRoot,
        createMockElement('input', { id: 'toggle-diff-only', type: 'checkbox' })
      );
      const versusLink = appendChild(
        facadeRoot,
        createMockElement('a', {
          href: '/compare/a-vs-b',
          'data-testid': 'popular-battle-1v1-link',
        })
      );

      const pending = createEmptyPendingCompareHubInteraction();
      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];

      const stop = observeCompareHubFacadeInteraction(
        container as unknown as HTMLElement,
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

      // Link hover/click never triggers preload or mount.
      versusLink.dispatch('pointerover');
      versusLink.dispatch('click');
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);

      // Hover on interactive control preloads without mounting.
      pickerBtn.dispatch('pointerover');
      assert.equal(preloads, 1);
      assert.equal(mounts, 0);

      // pointerdown activates guard; focusin during pointerdown defers mount.
      pickerBtn.dispatch('pointerdown');
      assert.deepEqual(pointerStates, [true]);
      pickerBtn.dispatch('focusin');
      assert.equal(mounts, 0);

      // pointerup keeps guard active until next tick so click fires safely.
      win.dispatchWindow('pointerup');
      assert.deepEqual(pointerStates, [true]);
      pickerBtn.dispatch('click');
      assert.equal(mounts, 1);
      assert.deepEqual(pointerStates, [true, false]);
      assert.deepEqual(pending.clickedControl, { kind: 'category-picker' });

      // Space keydown guard on button defers mount; keyup clears after tick(0).
      const prevMounts = mounts;
      pickerBtn.dispatch('keydown', { key: ' ' });
      assert.equal(mounts, prevMounts);
      assert.equal(pointerStates[pointerStates.length - 1], true);
      win.dispatchWindow('keyup', { key: ' ' });
      assert.equal(pointerStates[pointerStates.length - 1], true);
      t.mock.timers.tick(0);
      assert.equal(pointerStates[pointerStates.length - 1], false);

      // Non-activating keys (Tab, Escape) do not trigger mount.
      pickerBtn.dispatch('keydown', { key: 'Tab' });
      pickerBtn.dispatch('keydown', { key: 'Escape' });
      assert.equal(mounts, prevMounts);

      // Enter key on button captures clickedControl and mounts.
      pickerBtn.dispatch('keydown', { key: 'Enter' });
      assert.equal(mounts, prevMounts + 1);
      assert.deepEqual(pending.clickedControl, { kind: 'category-picker' });

      // focusout to link clears pending.focusControl.
      pickerBtn.dispatch('focusout', { relatedTarget: versusLink });
      assert.equal(pending.focusControl, null);

      // Typing & checkbox toggle capture state for replay.
      searchInput.value = 'galaxy s25';
      searchInput.selectionStart = 4;
      searchInput.selectionEnd = 10;
      searchInput.dispatch('input');
      assert.equal(pending.searchQuery, 'galaxy s25');
      assert.equal(pending.selectionStart, 4);
      assert.equal(pending.selectionEnd, 10);

      diffCheckbox.checked = true;
      diffCheckbox.dispatch('change');
      assert.equal(pending.diffOnlyChecked, true);

      // Unmount cleanup removes all listeners cleanly (idempotent).
      stop();
      stop();
      assert.equal(win.windowListenerCount('pointerup'), 0);
      assert.equal(win.windowListenerCount('pointercancel'), 0);
      assert.equal(win.windowListenerCount('keyup'), 0);
      assert.equal(win.windowListenerCount('blur'), 0);
      for (const set of container.listeners.values()) {
        assert.equal(set.size, 0);
      }

      // Replay pending interactions onto freshly committed live CompareWorkspace DOM.
      const liveContainer = createMockElement('div');
      const liveSearch = appendChild(
        liveContainer,
        createMockElement('input', { id: 'compare-autocomplete-input' })
      );
      const liveDiff = appendChild(
        liveContainer,
        createMockElement('input', { id: 'toggle-diff-only', type: 'checkbox' })
      );
      const livePicker = appendChild(
        liveContainer,
        createMockElement('button', {
          'data-testid': 'compare-category-picker-btn',
        })
      );

      pending.clickedControl = { kind: 'category-picker' };
      pending.focusControl = { kind: 'search' };
      const cancelReplay = replayPendingCompareHubInteraction(
        liveContainer as unknown as HTMLElement,
        pending
      );

      assert.equal(liveSearch.value, 'galaxy s25');
      assert.equal(liveSearch.focused, 1);
      assert.equal(liveSearch.selectionStart, 4);
      assert.equal(liveSearch.selectionEnd, 10);
      assert.equal(liveDiff.checked, false);
      assert.equal(livePicker.clicked, 0);

      // Deterministic fake-timer tick drains queued replay clicks in order.
      t.mock.timers.tick(0);
      assert.equal(liveDiff.checked, true);
      assert.equal(liveDiff.clicked, 1);
      t.mock.timers.tick(0);
      assert.equal(livePicker.clicked, 1);
      cancelReplay();

      // Verify cancelling replay prevents queued actions from firing on unmount.
      const pendingCancel = createEmptyPendingCompareHubInteraction();
      pendingCancel.clickedControl = { kind: 'category-picker' };
      const cancelEarly = replayPendingCompareHubInteraction(
        liveContainer as unknown as HTMLElement,
        pendingCancel
      );
      cancelEarly();
      t.mock.timers.tick(0);
      assert.equal(livePicker.clicked, 1);
    });
  });

  it('activates on popstate with compare params and on beforeprint, cleaning up listeners cleanly', () => {
    withMockWindow('', (win) => {
      let popMounts = 0;
      const popSearchKeys: string[] = [];
      let printMounts = 0;

      const stopPop = observeComparePopStateMount((searchKey) => {
        popMounts += 1;
        popSearchKeys.push(searchKey);
      });
      const stopPrint = observeCompareBeforePrintMount(() => {
        printMounts += 1;
      });

      assert.equal(win.windowListenerCount('popstate'), 1);
      assert.equal(win.windowListenerCount('beforeprint'), 1);

      // popstate without compare params stays idle.
      win.setSearch('?utm_campaign=test');
      win.dispatchWindow('popstate');
      assert.equal(popMounts, 0);

      // popstate with slugs activates immediately and forwards searchKey.
      win.setSearch('?slugs=iphone-16,galaxy-s25');
      win.dispatchWindow('popstate');
      assert.equal(popMounts, 1);
      assert.deepEqual(popSearchKeys, ['?slugs=iphone-16,galaxy-s25']);

      // beforeprint activates immediately.
      win.dispatchWindow('beforeprint');
      assert.equal(printMounts, 1);

      stopPop();
      stopPrint();
      assert.equal(win.windowListenerCount('popstate'), 0);
      assert.equal(win.windowListenerCount('beforeprint'), 0);
    });
  });

  it('detects saved compare tray safely, scopes mobile/desktop focus restoration, and handles Enter + pre-hydration toggles', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    // Saved Compare Tray localStorage guard (P1 regression coverage).
    const makeStore = (value: string | null) => ({
      getItem: () => value,
    });
    assert.equal(hasSavedCompareTray(null), false);
    assert.equal(hasSavedCompareTray(makeStore(null)), false);
    assert.equal(hasSavedCompareTray(makeStore('')), false);
    assert.equal(hasSavedCompareTray(makeStore('[]')), false);
    assert.equal(hasSavedCompareTray(makeStore('{bad json')), false);
    assert.equal(hasSavedCompareTray(makeStore('{"slug":"not-array"}')), false);
    assert.equal(
      hasSavedCompareTray(makeStore(JSON.stringify([{ slug: '' }, {}]))),
      false
    );
    assert.equal(hasSavedCompareTray(makeStore('x'.repeat(70_000))), false);
    assert.equal(
      hasSavedCompareTray({
        getItem: () => {
          throw new Error('storage blocked');
        },
      }),
      false
    );
    assert.equal(
      hasSavedCompareTray(
        makeStore(JSON.stringify([{ slug: 'macbook-pro-14', name: 'MBP 14' }]))
      ),
      true
    );

    // Desktop vs mobile replace-slot / remove-product surface detection & scoped focus.
    const liveRoot = createMockElement('div');
    const mobileList = appendChild(
      liveRoot,
      createMockElement('ul', { 'data-testid': 'compare-phone-cards' })
    );
    const mobileReplace = appendChild(
      mobileList,
      createMockElement('button', {
        'data-compare-slot-trigger': 'replace',
        'data-compare-replace-index': '0',
        'aria-label': 'Replace: iPhone 16 Pro Max',
      })
    );
    const mobileRemove = appendChild(
      mobileList,
      createMockElement('button', {
        'data-compare-remove-slug': 'iphone-16-pro-max',
        'aria-label': 'Remove iPhone 16 Pro Max',
      })
    );
    const table = appendChild(liveRoot, createMockElement('table'));
    const thead = appendChild(table, createMockElement('thead'));
    const desktopReplace = appendChild(
      thead,
      createMockElement('button', {
        'data-compare-slot-trigger': 'replace',
        'data-compare-replace-index': '0',
        'aria-label': 'Replace: iPhone 16 Pro Max',
      })
    );
    const desktopRemove = appendChild(
      thead,
      createMockElement('button', {
        'data-compare-remove-slug': 'iphone-16-pro-max',
        'aria-label': 'Remove iPhone 16 Pro Max',
      })
    );

    assert.deepEqual(detectCompareHubFacadeControl(mobileReplace), {
      kind: 'replace-slot',
      index: 0,
      ariaLabel: 'Replace: iPhone 16 Pro Max',
      surface: 'mobile',
    });
    assert.deepEqual(detectCompareHubFacadeControl(desktopReplace), {
      kind: 'replace-slot',
      index: 0,
      ariaLabel: 'Replace: iPhone 16 Pro Max',
      surface: 'desktop',
    });
    assert.deepEqual(detectCompareHubFacadeControl(desktopRemove), {
      kind: 'remove-product',
      ariaLabel: 'Remove iPhone 16 Pro Max',
      surface: 'desktop',
    });

    withMockWindow('', () => {
      // Desktop focusin replay focuses desktop thead button, NOT hidden mobile card button.
      const desktopFocusPending = createEmptyPendingCompareHubInteraction();
      desktopFocusPending.focusControl = {
        kind: 'remove-product',
        ariaLabel: 'Remove iPhone 16 Pro Max',
        surface: 'desktop',
      };
      const stopReplay1 = replayPendingCompareHubInteraction(
        liveRoot as unknown as HTMLElement,
        desktopFocusPending
      );
      assert.equal(desktopRemove.focused, 1);
      assert.deepEqual(desktopRemove.lastFocusOptions, { preventScroll: true });
      assert.equal(mobileRemove.focused, 0);
      stopReplay1();

      // Mobile focusin replay focuses mobile card button.
      const mobileFocusPending = createEmptyPendingCompareHubInteraction();
      mobileFocusPending.focusControl = {
        kind: 'replace-slot',
        index: 0,
        ariaLabel: 'Replace: iPhone 16 Pro Max',
        surface: 'mobile',
      };
      const stopReplay2 = replayPendingCompareHubInteraction(
        liveRoot as unknown as HTMLElement,
        mobileFocusPending
      );
      assert.equal(mobileReplace.focused, 1);
      assert.equal(desktopReplace.focused, 0);
      stopReplay2();

      // Enter key on category-picker leaves focusControl === null (matching handleClick).
      const facadeContainer = createMockElement('div');
      const facadeNode = appendChild(
        facadeContainer,
        createMockElement('div', { 'data-compare-hub-facade': 'true' })
      );
      const pickerBtn = appendChild(
        facadeNode,
        createMockElement('button', {
          'data-testid': 'compare-category-picker-btn',
        })
      );
      const preDiff = appendChild(
        facadeNode,
        createMockElement('input', { id: 'toggle-diff-only', type: 'checkbox' })
      );
      preDiff.checked = true;
      const preWinners = appendChild(
        facadeNode,
        createMockElement('input', {
          id: 'toggle-highlight-winners',
          type: 'checkbox',
        })
      );
      preWinners.checked = false;

      const enterPending = createEmptyPendingCompareHubInteraction();
      let mountCount = 0;
      const stopObserver = observeCompareHubFacadeInteraction(
        facadeContainer as unknown as HTMLElement,
        {
          pending: enterPending,
          onPreload: () => {},
          onMount: () => {
            mountCount += 1;
          },
          onPointerDownChange: () => {},
        }
      );

      // Pre-hydration catch-up captured both flipped checkboxes immediately.
      assert.equal(enterPending.diffOnlyChecked, true);
      assert.equal(enterPending.highlightWinnersChecked, false);
      assert.equal(mountCount, 1);

      facadeContainer.dispatch('keydown', { target: pickerBtn, key: 'Enter' });
      assert.deepEqual(enterPending.clickedControl, {
        kind: 'category-picker',
      });
      assert.equal(enterPending.focusControl, null);
      assert.equal(mountCount, 2);

      // Clicking compare-spec-collapse-btn does not force scroll-hijacking focus.
      const specCollapseBtn = appendChild(
        facadeNode,
        createMockElement('button', {
          'data-testid': 'compare-spec-collapse-btn',
        })
      );
      facadeContainer.dispatch('click', { target: specCollapseBtn });
      assert.deepEqual(enterPending.clickedControl, { kind: 'spec-collapse' });
      assert.equal(enterPending.focusControl, null);

      stopObserver();
    });

    // Scroll sticky mount upgrades only after scrolling past table thead.
    withMockWindow('', (win) => {
      const container = createMockElement('div');
      const tbl = appendChild(container, createMockElement('table'));
      const th = appendChild(tbl, createMockElement('thead'));
      th.rectBottom = 420;
      let stickyMounts = 0;

      const stopScroll = observeCompareScrollStickyMount(
        container as unknown as HTMLElement,
        () => {
          stickyMounts += 1;
        }
      );

      assert.equal(win.windowListenerCount('scroll'), 1);
      assert.equal(stickyMounts, 0);

      // Scrolling while thead is still well below the sticky threshold stays idle.
      win.setScrollY(80);
      th.rectBottom = 340;
      win.dispatchWindow('scroll');
      assert.equal(stickyMounts, 0);

      // Scrolling past thead triggers mount once.
      win.setScrollY(500);
      th.rectBottom = -80;
      win.dispatchWindow('scroll');
      win.dispatchWindow('scroll');
      assert.equal(stickyMounts, 1);

      stopScroll();
      assert.equal(win.windowListenerCount('scroll'), 0);
    });
  });

  it('gates tray restore on URL ?slugs=/?empty=1 in ISR mode and clears stale facade clicks on URL mounts (DOS/Rate#7090)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    // Explicit selection URL param helper
    assert.equal(hasCompareHubExplicitSelectionParams(''), false);
    assert.equal(hasCompareHubExplicitSelectionParams('?cat=laptops'), false);
    assert.equal(
      hasCompareHubExplicitSelectionParams('?category=tablets&preset=camera'),
      false
    );
    assert.equal(hasCompareHubExplicitSelectionParams('?empty=0'), false);
    assert.equal(hasCompareHubExplicitSelectionParams('?empty=false'), false);
    assert.equal(
      hasCompareHubExplicitSelectionParams('?slugs=\u0000bad'),
      false
    );
    assert.equal(hasCompareHubExplicitSelectionParams('?slugs=   '), false);
    assert.equal(
      hasCompareHubExplicitSelectionParams('?slugs=iphone-16,galaxy-s25'),
      true
    );
    assert.equal(hasCompareHubExplicitSelectionParams('?empty=1'), true);
    assert.equal(hasCompareHubExplicitSelectionParams('?empty=true'), true);
    assert.equal(
      hasCompareHubExplicitSelectionParams(new URLSearchParams('empty=1')),
      true
    );
    assert.equal(
      hasCompareHubExplicitSelectionParams({ slugs: 'iphone-16' }),
      true
    );

    // canRestoreCompareHubTray checks both SSR props and client URL params (ISR mode)
    assert.equal(canRestoreCompareHubTray({}, ''), true);
    assert.equal(canRestoreCompareHubTray({}, '?cat=laptops'), true);
    assert.equal(
      canRestoreCompareHubTray(
        { hasExplicitSlugs: false, hasExplicitEmpty: false },
        '?slugs=iphone-16,galaxy-s25'
      ),
      false
    );
    assert.equal(
      canRestoreCompareHubTray(
        { hasExplicitSlugs: false, hasExplicitEmpty: false },
        '?empty=1'
      ),
      false
    );
    assert.equal(
      canRestoreCompareHubTray(
        { hasExplicitSlugs: false, hasExplicitEmpty: false },
        '?empty=true'
      ),
      false
    );
    assert.equal(
      canRestoreCompareHubTray({ hasExplicitSlugs: true }, ''),
      false
    );
    assert.equal(
      canRestoreCompareHubTray({ hasExplicitEmpty: true }, ''),
      false
    );

    // Stale pending facade interactions are cleared (never replayed) on URL-driven mount
    const liveContainer = createMockElement('div');
    const liveSearch = appendChild(
      liveContainer,
      createMockElement('input', { id: 'compare-autocomplete-input' })
    );
    const livePicker = appendChild(
      liveContainer,
      createMockElement('button', {
        'data-testid': 'compare-category-picker-btn',
      })
    );
    const liveDiff = appendChild(
      liveContainer,
      createMockElement('input', { id: 'toggle-diff-only', type: 'checkbox' })
    );

    const stalePending = createEmptyPendingCompareHubInteraction();
    stalePending.searchQuery = 'stale query';
    stalePending.selectionStart = 2;
    stalePending.selectionEnd = 5;
    stalePending.diffOnlyChecked = true;
    stalePending.clickedControl = { kind: 'category-picker' };
    stalePending.focusControl = { kind: 'search' };

    const cancelUrl = commitCompareHubPendingInteraction(
      liveContainer as unknown as HTMLElement,
      stalePending,
      { suppressReplay: true }
    );
    t.mock.timers.tick(0);
    t.mock.timers.tick(0);
    cancelUrl();

    assert.deepEqual(stalePending, createEmptyPendingCompareHubInteraction());
    assert.equal(liveSearch.value, '');
    assert.equal(liveSearch.focused, 0);
    assert.equal(livePicker.clicked, 0);
    assert.equal(liveDiff.clicked, 0);

    // Direct helper resets pending object in place
    const toClear = createEmptyPendingCompareHubInteraction();
    toClear.clickedControl = { kind: 'clear-all' };
    clearPendingCompareHubInteraction(toClear);
    assert.deepEqual(toClear, createEmptyPendingCompareHubInteraction());

    // Normal interaction-driven mount still replays pending clicks and focus
    const interactionPending = createEmptyPendingCompareHubInteraction();
    interactionPending.searchQuery = 'pixel 9';
    interactionPending.clickedControl = { kind: 'category-picker' };
    const cancelInteraction = commitCompareHubPendingInteraction(
      liveContainer as unknown as HTMLElement,
      interactionPending,
      { suppressReplay: false }
    );
    assert.equal(liveSearch.value, 'pixel 9');
    t.mock.timers.tick(0);
    assert.equal(livePicker.clicked, 1);
    cancelInteraction();

    // Source wiring guards: URL mount triggers pass through requestUrlMount
    const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
    assert.match(
      lazySrc,
      /<CompareHubUrlParamsObserver onParamsDetected=\{requestUrlMount\} \/>/
    );
    assert.match(lazySrc, /observeComparePopStateMount\(requestUrlMount\)/);
    assert.match(
      lazySrc,
      /if \(hasNonDefaultInitial \|\| hasCompareHubUrlParams\(search\)\) \{\s*requestUrlMount\(search\);/
    );
    assert.match(lazySrc, /lastHandledUrlSearchKeyRef/);
    assert.match(
      lazySrc,
      /canRestoreCompareHubTray\(\s*\{ hasExplicitSlugs, hasExplicitEmpty \},\s*search\s*\)/
    );
    assert.match(lazySrc, /suppressReplayRef/);
    assert.match(lazySrc, /preservePostUrlInputs:\s*true/);
  });

  it('URL mount preserves post-request typing/toggles/search focus while dropping product-bound clicks (DOS/Rate#7101)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const liveContainer = createMockElement('div');
    const liveSearch = appendChild(
      liveContainer,
      createMockElement('input', {
        id: 'compare-autocomplete-input',
        type: 'text',
      })
    );
    const liveDiff = appendChild(
      liveContainer,
      createMockElement('input', { id: 'toggle-diff-only', type: 'checkbox' })
    );
    const liveWinners = appendChild(
      liveContainer,
      createMockElement('input', {
        id: 'toggle-highlight-winners',
        type: 'checkbox',
      })
    );
    liveWinners.checked = true;

    const liveThead = appendChild(
      appendChild(liveContainer, createMockElement('table')),
      createMockElement('thead')
    );
    const liveRemoveBtn = appendChild(
      liveThead,
      createMockElement('button', { 'aria-label': 'Remove iPhone 16' })
    );
    const liveReplaceBtn = appendChild(
      liveThead,
      createMockElement('button', {
        'data-compare-slot-trigger': 'replace',
        'aria-label': 'Replace slot 1',
      })
    );
    const liveQuickAddBtn = appendChild(
      liveContainer,
      createMockElement('button', {}, 'Quick Add Pixel 9')
    );
    const liveClearAllBtn = appendChild(
      liveContainer,
      createMockElement('button', { 'data-testid': 'compare-clear-all-btn' })
    );
    const liveWatchAllBtn = appendChild(
      liveContainer,
      createMockElement('button', {}, 'Watch all (3)')
    );
    const battleCard = appendChild(liveContainer, createMockElement('div'));
    appendChild(
      battleCard,
      createMockElement('a', { 'data-testid': 'popular-battle-1v1-link' })
    );
    const liveBattleBtn = appendChild(battleCard, createMockElement('button'));

    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      body: createMockElement('body'),
      documentElement: createMockElement('html'),
    };
    try {
      // Simulate URL mount request clearing pre-mount state, then user typing
      // and flipping toggles before the lazy chunk commits.
      const postUrlTyping = createEmptyPendingCompareHubInteraction();
      postUrlTyping.searchQuery = 'stale pre-url';
      postUrlTyping.clickedControl = {
        kind: 'remove-product',
        ariaLabel: 'Remove iPhone 16',
        surface: 'desktop',
      };
      clearPendingCompareHubInteraction(postUrlTyping);

      postUrlTyping.searchQuery = 'galaxy s25';
      postUrlTyping.selectionStart = 4;
      postUrlTyping.selectionEnd = 10;
      postUrlTyping.diffOnlyChecked = true;
      postUrlTyping.highlightWinnersChecked = false;
      postUrlTyping.focusControl = { kind: 'search' };

      const cancelTyping = commitCompareHubPendingInteraction(
        liveContainer as unknown as HTMLElement,
        postUrlTyping,
        { suppressReplay: true, preservePostUrlInputs: true }
      );
      t.mock.timers.tick(0);
      t.mock.timers.tick(0);
      cancelTyping();

      assert.equal(liveSearch.value, 'galaxy s25');
      assert.equal(liveSearch.focused, 1);
      assert.equal(liveSearch.selectionStart, 4);
      assert.equal(liveSearch.selectionEnd, 10);
      assert.equal(liveDiff.clicked, 1);
      assert.equal(liveWinners.clicked, 1);

      // Reset DOM counters and verify all 4 index/product-bound facade click
      // kinds are dropped on URL-triggered mounts while safe search input stays.
      liveSearch.value = '';
      liveSearch.focused = 0;
      liveDiff.clicked = 0;
      liveWinners.clicked = 0;

      const suppressedClicks: CompareHubFacadeControlDescriptor[] = [
        {
          kind: 'remove-product',
          ariaLabel: 'Remove iPhone 16',
          surface: 'desktop',
        },
        {
          kind: 'replace-slot',
          index: 0,
          ariaLabel: 'Replace slot 1',
          surface: 'desktop',
        },
        {
          kind: 'quick-add',
          labelText: 'Quick Add Pixel 9',
        },
        {
          kind: 'load-battle',
          index: 0,
        },
        {
          kind: 'clear-all',
        },
        {
          kind: 'toolbar-action',
          action: 'watch-all',
          labelText: 'Watch all (3)',
        },
      ];

      for (const blockedClick of suppressedClicks) {
        const pending = createEmptyPendingCompareHubInteraction();
        pending.searchQuery = 'pixel 9';
        pending.clickedControl = blockedClick;
        pending.focusControl = blockedClick;

        const cancel = commitCompareHubPendingInteraction(
          liveContainer as unknown as HTMLElement,
          pending,
          { suppressReplay: true, preservePostUrlInputs: true }
        );
        t.mock.timers.tick(0);
        t.mock.timers.tick(0);
        cancel();

        assert.equal(liveSearch.value, 'pixel 9');
        assert.equal(liveSearch.focused, 0);
        assert.equal(liveRemoveBtn.clicked, 0);
        assert.equal(liveReplaceBtn.clicked, 0);
        assert.equal(liveQuickAddBtn.clicked, 0);
        assert.equal(liveClearAllBtn.clicked, 0);
        assert.equal(liveWatchAllBtn.clicked, 0);
        assert.equal(liveBattleBtn.clicked, 0);
        assert.equal(liveRemoveBtn.focused, 0);
        assert.equal(liveReplaceBtn.focused, 0);
        assert.equal(liveQuickAddBtn.focused, 0);
        assert.equal(liveClearAllBtn.focused, 0);
        assert.equal(liveWatchAllBtn.focused, 0);
        assert.equal(liveBattleBtn.focused, 0);
        liveSearch.value = '';
      }
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    }
  });

  it('defers post-URL replay via MutationObserver while CompareWorkspace shows URL loading skeleton (DOS/Rate#7101)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const skeletonContainer = createMockElement('div');
    const loadingCard = appendChild(
      skeletonContainer,
      createMockElement('div', {
        'data-testid': 'compare-url-selection-loading',
      })
    );

    const observerCallbacks: Array<() => void> = [];
    let disconnectedCount = 0;
    const prevMutationObserver = (globalThis as Record<string, unknown>)
      .MutationObserver;
    const prevDocument = (globalThis as Record<string, unknown>).document;

    class MockMutationObserver {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        observerCallbacks.push(cb);
      }
      observe() {
        // No-op for unit test mock.
      }
      disconnect() {
        disconnectedCount += 1;
      }
    }

    (globalThis as Record<string, unknown>).MutationObserver =
      MockMutationObserver;
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      body: createMockElement('body'),
      documentElement: createMockElement('html'),
    };

    try {
      const pending = createEmptyPendingCompareHubInteraction();
      pending.searchQuery = 'pixel 9 pro';
      pending.selectionStart = 2;
      pending.selectionEnd = 7;
      pending.diffOnlyChecked = true;
      pending.highlightWinnersChecked = false;
      pending.clickedControl = { kind: 'clear-all' };
      pending.focusControl = { kind: 'search' };

      const cancel = commitCompareHubPendingInteraction(
        skeletonContainer as unknown as HTMLElement,
        pending,
        { suppressReplay: true, preservePostUrlInputs: true }
      );

      // Pending ref is cleared synchronously while snapshot awaits controls.
      assert.deepEqual(pending, createEmptyPendingCompareHubInteraction());
      assert.equal(observerCallbacks.length, 1);
      assert.equal(disconnectedCount, 0);

      // Still loading: mutation fires with no search input yet.
      observerCallbacks[0]!();
      assert.equal(disconnectedCount, 0);

      // Controls mount after URL selection fetch finishes.
      skeletonContainer.children = skeletonContainer.children.filter(
        (c) => c !== loadingCard
      );
      const liveSearch = appendChild(
        skeletonContainer,
        createMockElement('input', {
          id: 'compare-autocomplete-input',
          type: 'text',
        })
      );
      const liveDiff = appendChild(
        skeletonContainer,
        createMockElement('input', {
          id: 'toggle-diff-only',
          type: 'checkbox',
        })
      );
      const liveWinners = appendChild(
        skeletonContainer,
        createMockElement('input', {
          id: 'toggle-highlight-winners',
          type: 'checkbox',
        })
      );
      liveWinners.checked = true;
      const liveClearAll = appendChild(
        skeletonContainer,
        createMockElement('button', { 'data-testid': 'compare-clear-all-btn' })
      );

      observerCallbacks[0]!();
      t.mock.timers.tick(0);
      t.mock.timers.tick(0);

      assert.equal(disconnectedCount, 1);
      assert.equal(liveSearch.value, 'pixel 9 pro');
      assert.equal(liveSearch.focused, 1);
      assert.equal(liveSearch.selectionStart, 2);
      assert.equal(liveSearch.selectionEnd, 7);
      assert.equal(liveDiff.clicked, 1);
      assert.equal(liveWinners.clicked, 1);
      assert.equal(liveClearAll.clicked, 0);
      cancel();

      // Error banner disconnects observer cleanly without replaying.
      const errorContainer = createMockElement('div');
      const errorPending = createEmptyPendingCompareHubInteraction();
      errorPending.searchQuery = 'iphone 16';
      const cancelErr = commitCompareHubPendingInteraction(
        errorContainer as unknown as HTMLElement,
        errorPending,
        { suppressReplay: true, preservePostUrlInputs: true }
      );
      assert.equal(observerCallbacks.length, 2);
      appendChild(
        errorContainer,
        createMockElement('div', {
          'data-testid': 'compare-url-selection-error',
        })
      );
      observerCallbacks[1]!();
      assert.equal(disconnectedCount, 2);
      cancelErr();
    } finally {
      if (prevMutationObserver === undefined) {
        delete (globalThis as Record<string, unknown>).MutationObserver;
      } else {
        (globalThis as Record<string, unknown>).MutationObserver =
          prevMutationObserver;
      }
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    }
  });

  it('deduplicates same-URL requestUrlMount, clears on genuine URL changes, and resets on chunk error (DOS/Rate#7115)', () => {
    // Normalization aligns window.location.search with useSearchParams().toString().
    assert.equal(normalizeCompareUrlSearchKey(''), '');
    assert.equal(normalizeCompareUrlSearchKey('?'), '');
    assert.equal(normalizeCompareUrlSearchKey(undefined), '');
    assert.equal(
      normalizeCompareUrlSearchKey('?slugs=iphone-16,galaxy-s25'),
      'slugs=iphone-16%2Cgalaxy-s25'
    );
    assert.equal(
      normalizeCompareUrlSearchKey('slugs=iphone-16%2Cgalaxy-s25'),
      'slugs=iphone-16%2Cgalaxy-s25'
    );

    const refs: CompareHubUrlMountRefs = {
      lastHandledUrlSearchKeyRef: { current: null },
      urlMountGenRef: { current: 0 },
      suppressReplayRef: { current: false },
    };
    const pending = createEmptyPendingCompareHubInteraction();
    pending.searchQuery = 'pre-url stale';
    pending.clickedControl = {
      kind: 'remove-product',
      ariaLabel: 'Remove iPhone 16',
      surface: 'desktop',
    };

    // Initial deep-link mount effect claims the key and clears pre-URL state.
    const gen1 = claimCompareHubUrlMount(
      refs,
      pending,
      '?slugs=iphone-16,galaxy-s25'
    );
    assert.equal(gen1, 1);
    assert.equal(
      refs.lastHandledUrlSearchKeyRef.current,
      'slugs=iphone-16%2Cgalaxy-s25'
    );
    assert.equal(refs.urlMountGenRef.current, 1);
    assert.equal(refs.suppressReplayRef.current, true);
    assert.deepEqual(pending, createEmptyPendingCompareHubInteraction());

    // User types and toggles before CompareHubUrlParamsObserver fires.
    pending.searchQuery = 'pixel 9 pro';
    pending.selectionStart = 2;
    pending.selectionEnd = 5;
    pending.diffOnlyChecked = true;
    pending.focusControl = { kind: 'search' };

    // Duplicate same-URL call from CompareHubUrlParamsObserver must be a no-op
    // and preserve all typing/toggles captured after the first URL mount request.
    const dupGen = claimCompareHubUrlMount(
      refs,
      pending,
      'slugs=iphone-16%2Cgalaxy-s25'
    );
    assert.equal(dupGen, null);
    assert.equal(refs.urlMountGenRef.current, 1);
    assert.equal(refs.suppressReplayRef.current, true);
    assert.equal(pending.searchQuery, 'pixel 9 pro');
    assert.equal(pending.selectionStart, 2);
    assert.equal(pending.selectionEnd, 5);
    assert.equal(pending.diffOnlyChecked, true);
    assert.deepEqual(pending.focusControl, { kind: 'search' });

    // Genuine URL change clears stale pending facade state and advances generation.
    pending.clickedControl = {
      kind: 'replace-slot',
      index: 0,
      ariaLabel: 'Replace slot 1',
      surface: 'desktop',
    };
    const gen2 = claimCompareHubUrlMount(
      refs,
      pending,
      '?slugs=xiaomi-15,oppo-find-x8'
    );
    assert.equal(gen2, 2);
    assert.equal(
      refs.lastHandledUrlSearchKeyRef.current,
      'slugs=xiaomi-15%2Coppo-find-x8'
    );
    assert.equal(refs.urlMountGenRef.current, 2);
    assert.equal(refs.suppressReplayRef.current, true);
    assert.deepEqual(pending, createEmptyPendingCompareHubInteraction());

    // Stale error from gen1 must not reset gen2's dedupe key or suppression flag.
    releaseFailedCompareHubUrlMount(refs, gen1!, false);
    assert.equal(
      refs.lastHandledUrlSearchKeyRef.current,
      'slugs=xiaomi-15%2Coppo-find-x8'
    );
    assert.equal(refs.suppressReplayRef.current, true);

    // Chunk-load error on the active uncommitted generation resets both so retry works.
    releaseFailedCompareHubUrlMount(refs, gen2!, false);
    assert.equal(refs.lastHandledUrlSearchKeyRef.current, null);
    assert.equal(refs.suppressReplayRef.current, false);

    // Retry for the same URL succeeds cleanly.
    const gen3 = claimCompareHubUrlMount(
      refs,
      pending,
      '?slugs=xiaomi-15,oppo-find-x8'
    );
    assert.equal(gen3, 3);
    assert.equal(refs.suppressReplayRef.current, true);
    assert.equal(
      refs.lastHandledUrlSearchKeyRef.current,
      'slugs=xiaomi-15%2Coppo-find-x8'
    );

    // Error after commit must not clear committed state.
    releaseFailedCompareHubUrlMount(refs, gen3!, true);
    assert.equal(
      refs.lastHandledUrlSearchKeyRef.current,
      'slugs=xiaomi-15%2Coppo-find-x8'
    );
    assert.equal(refs.suppressReplayRef.current, true);
  });
});
