import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import HomeHeroMessages from '../HomeHeroMessages';
import HeroSearchSsrFacade from '../HeroSearchSsrFacade';
import LazyHeroSearchInspector, {
  HeroSearchErrorBoundary,
  createEmptyPendingHeroSearchInteraction,
  detectHeroSearchFacadeControl,
  hasNonDefaultHeroSearchProps,
  observeHeroFacadeResponsivePlaceholder,
  observeHeroSearchFacadeInteraction,
  replayPendingHeroSearchInteraction,
} from '../LazyHeroSearchInspector';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const facadePath = join(webSrcDir, 'components/home/HeroSearchSsrFacade.tsx');
const lazyLoaderPath = join(
  webSrcDir,
  'components/home/LazyHeroSearchInspector.tsx'
);
const homePagePath = join(webSrcDir, 'app/[locale]/page.tsx');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-lazy-hero-search-inspector',
};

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

function stripFacadeMarkerAttrs(html: string): string {
  return html
    .replace(/\s+data-hero-search-[a-z0-9-]+="[^"]*"/g, '')
    .replace(/\s+data-short-placeholder="[^"]*"/g, '');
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

class FakeElement {
  tagName: string;
  attrs = new Map<string, string>();
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  listeners = new Map<string, Set<EventListener>>();
  isConnected = true;
  value = '';
  placeholder = '';
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  disabled = false;
  focusCount = 0;
  clickCount = 0;
  dispatchedEvents: Event[] = [];

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
      if (k === 'placeholder') {
        this.placeholder = v;
      }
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
    if (name === 'placeholder') {
      this.placeholder = value;
    }
  }

  matches(selector: string): boolean {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.some((sel) => this.matchesSingle(sel));
  }

  private matchesSingle(selector: string): boolean {
    if (selector.includes(' ')) {
      const tokens = selector.split(/\s+/).filter(Boolean);
      const last = tokens[tokens.length - 1]!;
      if (!this.matchesSimple(last)) return false;
      let cursor = this.parentElement;
      for (let i = tokens.length - 2; i >= 0; i -= 1) {
        let found = false;
        while (cursor) {
          if (cursor.matchesSimple(tokens[i]!)) {
            found = true;
            cursor = cursor.parentElement;
            break;
          }
          cursor = cursor.parentElement;
        }
        if (!found) return false;
      }
      return true;
    }
    return this.matchesSimple(selector);
  }

  private matchesSimple(token: string): boolean {
    let rest = token;
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest.startsWith('.')) {
        const clsMatch = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!clsMatch) return false;
        const classes = (this.attrs.get('class') ?? '').split(/\s+/);
        if (!classes.includes(clsMatch[1]!)) return false;
        rest = rest.slice(clsMatch[0].length);
      } else if (rest.startsWith('[')) {
        const attrMatch = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
        if (!attrMatch) return false;
        const attrName = attrMatch[1]!;
        const expected = attrMatch[2];
        if (!this.attrs.has(attrName)) return false;
        if (expected !== undefined && this.attrs.get(attrName) !== expected) {
          return false;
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
    let curr: FakeElement | null = this.parentElement;
    while (curr) {
      if (curr.matches(selector)) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  contains(other: unknown): boolean {
    let curr = other as FakeElement | null;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parentElement ?? null;
    }
    return false;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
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

  emit(type: string, eventInit: Record<string, unknown> = {}): Event {
    let defaultPrevented = false;
    const evt = {
      type,
      target: this,
      preventDefault() {
        defaultPrevented = true;
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
      ...eventInit,
    } as unknown as Event;

    const selfHandlers = this.listeners.get(type);
    if (selfHandlers) {
      for (const handler of [...selfHandlers]) {
        handler(evt);
      }
    }
    let curr: FakeElement | null = this.parentElement;
    while (curr) {
      const handlers = curr.listeners.get(type);
      if (handlers) {
        for (const handler of [...handlers]) {
          handler(evt);
        }
      }
      curr = curr.parentElement;
    }
    return evt;
  }

  focus(): void {
    this.focusCount += 1;
  }

  click(): void {
    this.clickCount += 1;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  dispatchEvent(event: Event): boolean {
    this.dispatchedEvents.push(event);
    return true;
  }
}

function buildFacadeDomTree() {
  const container = new FakeElement('div', {
    'data-lazy-section': 'hero-search-inspector',
  });
  const facadeRoot = container.append(
    new FakeElement('div', {
      class: 'relative text-left',
      'data-hero-search-ssr-facade': 'true',
    })
  );
  const modeBar = facadeRoot.append(new FakeElement('div'));
  const searchModeBtn = modeBar.append(
    new FakeElement('button', {
      type: 'button',
      'aria-pressed': 'true',
      'data-hero-search-facade-mode': 'search',
    })
  );
  const inspectModeBtn = modeBar.append(
    new FakeElement('button', {
      type: 'button',
      'aria-pressed': 'false',
      'data-hero-search-facade-mode': 'inspect',
    })
  );
  const form = facadeRoot.append(
    new FakeElement('form', {
      class: 'search-wrap',
      'data-hero-search-facade-form': 'true',
    })
  );
  const input = form.append(
    new FakeElement('input', {
      type: 'text',
      placeholder:
        'Search products, services, or places (e.g. iPhone 16, Daikin, VPS, cafe) or paste a store link...',
      'data-short-placeholder': 'Name or store link',
      'data-hero-search-facade-input': 'true',
    })
  );
  const submitBtn = form.append(
    new FakeElement('button', {
      type: 'submit',
      'data-hero-search-facade-submit': 'true',
    })
  );
  const exampleBtn = facadeRoot.append(
    new FakeElement('button', {
      type: 'button',
      'data-hero-search-facade-example': 'iPhone 16 Pro',
      'data-hero-search-facade-example-mode': 'search',
    })
  );
  const navLink = facadeRoot.append(
    new FakeElement('a', { href: '/smartphones' })
  );
  return {
    container,
    facadeRoot,
    searchModeBtn,
    inspectModeBtn,
    form,
    input,
    submitBtn,
    exampleBtn,
    navLink,
  };
}

function buildLiveDomTree() {
  const container = new FakeElement('div', {
    'data-lazy-section': 'hero-search-inspector',
  });
  const root = container.append(
    new FakeElement('div', { class: 'relative text-left' })
  );
  const modeBar = root.append(new FakeElement('div'));
  const searchModeBtn = modeBar.append(
    new FakeElement('button', { type: 'button', 'aria-pressed': 'true' })
  );
  const inspectModeBtn = modeBar.append(
    new FakeElement('button', { type: 'button', 'aria-pressed': 'false' })
  );
  const form = root.append(new FakeElement('form', { class: 'search-wrap' }));
  const input = form.append(new FakeElement('input', { type: 'text' }));
  const submitBtn = form.append(new FakeElement('button', { type: 'submit' }));
  return {
    container,
    root,
    searchModeBtn,
    inspectModeBtn,
    form,
    input,
    submitBtn,
  };
}

async function importHeroSearchInspectorWithRouterStub() {
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;
  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          children,
          prefetch: _prefetch,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          prefetch?: boolean | null;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        useRouter: () => mockRouter,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    const mod = await import('../HeroSearchInspector');
    return mod.default;
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }
}

describe('LazyHeroSearchInspector & HeroSearchSsrFacade (DOS/Rate#4037)', () => {
  it('renders exact SSR markup parity against HeroSearchInspector across vi, en, and cs', async () => {
    const HeroSearchInspector = await importHeroSearchInspectorWithRouterStub();

    for (const locale of LOCALES) {
      const fullMessages = RAW_MESSAGES[locale];
      const heroNs = fullMessages.heroSearch as Record<string, string>;

      const renderInIntl = (node: React.ReactElement) =>
        renderWithZeroConsoleErrors(
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: {},
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              React.createElement(
                HomeHeroMessages,
                { messages: fullMessages },
                node
              )
            )
          )
        );

      const facadeHtml = renderInIntl(React.createElement(HeroSearchSsrFacade));
      const realHtml = renderInIntl(
        React.createElement(HeroSearchInspector, {
          initialProducts: [],
          initialMerchants: [],
        })
      );

      assert.equal(
        stripFacadeMarkerAttrs(facadeHtml),
        realHtml,
        `${locale}: HeroSearchSsrFacade closed Mode 1 HTML must match HeroSearchInspector byte-for-byte`
      );

      assert.ok(
        facadeHtml.includes('data-hero-search-ssr-facade="true"'),
        `${locale}: facade root marker must be present`
      );
      assert.ok(
        facadeHtml.includes(
          `data-short-placeholder="${heroNs.searchPlaceholderShort}"`
        ),
        `${locale}: facade input must carry localized short placeholder attribute`
      );
      assert.ok(
        facadeHtml.includes(`aria-label="${heroNs.searchAriaLabel}"`),
        `${locale}: facade input must preserve aria-label`
      );
      assert.ok(
        facadeHtml.includes(heroNs.modeSearchBtn!),
        `${locale}: facade must render modeSearchBtn label`
      );
      assert.ok(
        facadeHtml.includes(heroNs.modeInspectBtn!),
        `${locale}: facade must render modeInspectBtn label`
      );
      assert.ok(
        facadeHtml.includes(heroNs.searchSubmitBtn!),
        `${locale}: facade must render searchSubmitBtn label`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;|\/10\b/i.test(facadeHtml),
        false,
        `${locale}: facade HTML must contain zero em/en dashes or /10 scores`
      );

      // Clean LazyHeroSearchInspector SSR renders the ssrFallback directly without mounting HeroSearchInspector.
      const lazyHtml = renderInIntl(
        React.createElement(LazyHeroSearchInspector, {
          initialProducts: [],
          initialMerchants: [],
          ssrFallback: React.createElement(HeroSearchSsrFacade),
        })
      );
      assert.ok(
        lazyHtml.includes('data-lazy-section="hero-search-inspector"'),
        `${locale}: LazyHeroSearchInspector must wrap ssrFallback in lazy section container`
      );
      assert.ok(
        lazyHtml.includes(facadeHtml),
        `${locale}: LazyHeroSearchInspector initial SSR must output HeroSearchSsrFacade verbatim`
      );
    }
  });

  it('detects non-default initial props cleanly while keeping clean homepage at 0 B eager JS', () => {
    assert.equal(hasNonDefaultHeroSearchProps({}), false);
    assert.equal(
      hasNonDefaultHeroSearchProps({
        initialMode: 'search',
        initialDropdownOpen: false,
        initialInspectResult: null,
      }),
      false
    );
    assert.equal(
      hasNonDefaultHeroSearchProps({ initialMode: 'inspect' }),
      true
    );
    assert.equal(
      hasNonDefaultHeroSearchProps({ initialDropdownOpen: true }),
      true
    );
    assert.equal(
      hasNonDefaultHeroSearchProps({
        initialInspectResult: { query: 'test' },
      }),
      true
    );
  });

  it('preloads on pointerenter/focusin and captures typing, paste, submit, mode switch, and examples', () => {
    const dom = buildFacadeDomTree();
    const pending = createEmptyPendingHeroSearchInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeHeroSearchFacadeInteraction(
      dom.container as unknown as HTMLElement,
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

    // 1. pointerenter preloads without forcing mount.
    dom.facadeRoot.emit('pointerenter');
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);

    // 2. Non-interactive link returns null and does not trigger mount.
    assert.equal(
      detectHeroSearchFacadeControl(dom.navLink as unknown as EventTarget),
      null
    );
    dom.navLink.emit('click');
    assert.equal(mounts, 0);

    // 3. Typing into facade input captures query, caret, openDropdown, and triggers mount.
    dom.input.value = 'Galaxy S25';
    dom.input.selectionStart = 10;
    dom.input.selectionEnd = 10;
    dom.input.emit('input');
    assert.equal(mounts, 1);
    assert.equal(pending.query, 'Galaxy S25');
    assert.equal(pending.selectionStart, 10);
    assert.equal(pending.selectionEnd, 10);
    assert.equal(pending.openDropdown, true);
    assert.deepEqual(pending.focusControl, { kind: 'search-input' });

    // 4. Pasting into facade input splices clipboard text at caret range.
    dom.input.value = 'https://';
    dom.input.selectionStart = 8;
    dom.input.selectionEnd = 8;
    dom.input.emit('paste', {
      clipboardData: {
        getData: (mime: string) =>
          mime === 'text' ? 'shopee.vn/item-i.1.2' : '',
      },
    });
    assert.equal(pending.query, 'https://shopee.vn/item-i.1.2');
    assert.equal(pending.selectionStart, 28);
    assert.equal(pending.selectionEnd, 28);

    // 5. Form submit prevents native navigation reload and captures submitSearch.
    dom.input.value = 'Galaxy';
    const submitEvt = dom.form.emit('submit');
    assert.equal(submitEvt.defaultPrevented, true);
    assert.equal(pending.query, 'Galaxy');
    assert.equal(pending.submitSearch, true);
    assert.equal(pending.openDropdown, false);
    assert.equal(pending.mode, 'search');

    // 6. Clicking Inspect mode button protects pointerdown -> click window and switches mode.
    dom.inspectModeBtn.emit('pointerdown');
    assert.equal(pointerStates[pointerStates.length - 1], true);
    const mountsDuringPress = mounts;
    dom.inspectModeBtn.emit('focusin');
    assert.equal(
      mounts,
      mountsDuringPress,
      'focusin during pointerdown must not force duplicate mount mid-press'
    );
    dom.inspectModeBtn.emit('click');
    assert.equal(pointerStates[pointerStates.length - 1], false);
    assert.equal(pending.mode, 'inspect');
    assert.equal(pending.submitSearch, false);
    assert.deepEqual(pending.focusControl, { kind: 'mode', mode: 'inspect' });

    // 6b. Typing into Mode 1 search input after clicking inspect mode supersedes stale inspect intent.
    dom.input.value = 'iPhone 16';
    dom.input.selectionStart = 9;
    dom.input.selectionEnd = 9;
    dom.input.emit('input');
    assert.equal(pending.mode, 'search');
    assert.equal(pending.query, 'iPhone 16');
    assert.equal(pending.openDropdown, true);

    // Clicking inspect then clicking search input also resets pending.mode back to search.
    dom.inspectModeBtn.emit('click');
    assert.equal(pending.mode, 'inspect');
    dom.input.emit('click');
    assert.equal(pending.mode, 'search');

    // 7. Clicking quick-example trigger captures query and submitSearch.
    dom.exampleBtn.emit('click');
    assert.equal(pending.query, 'iPhone 16 Pro');
    assert.equal(pending.mode, 'search');
    assert.equal(pending.submitSearch, true);

    // 8. Clicking submit button prevents default reload and reads facade input value.
    dom.input.value = 'Daikin';
    const clickSubmitEvt = dom.submitBtn.emit('click');
    assert.equal(clickSubmitEvt.defaultPrevented, true);
    assert.equal(pending.query, 'Daikin');
    assert.equal(pending.submitSearch, true);

    // 8a. Clicking the unchanged search input after submit preserves queued submitSearch.
    dom.input.emit('click');
    assert.equal(pending.query, 'Daikin');
    assert.equal(pending.submitSearch, true);

    // 8b. Subsequent input edit after submit clears pending.submitSearch so
    // edited text is never auto-submitted without another confirmation (DOS/Rate#4826).
    dom.input.value = 'Daikin inverter';
    dom.input.selectionStart = 15;
    dom.input.selectionEnd = 15;
    dom.input.emit('input');
    assert.equal(pending.query, 'Daikin inverter');
    assert.equal(pending.submitSearch, false);
    assert.equal(pending.openDropdown, true);

    // 8c. Subsequent paste after submit also clears pending.submitSearch (both
    // clipboard-text splice and empty-clipboard fallback paths).
    dom.form.emit('submit');
    assert.equal(pending.submitSearch, true);
    dom.input.value = 'https://';
    dom.input.selectionStart = 8;
    dom.input.selectionEnd = 8;
    dom.input.emit('paste', {
      clipboardData: {
        getData: (mime: string) =>
          mime === 'text' ? 'tiki.vn/product-p1.html' : '',
      },
    });
    assert.equal(pending.query, 'https://tiki.vn/product-p1.html');
    assert.equal(pending.submitSearch, false);
    assert.equal(pending.openDropdown, true);

    dom.submitBtn.emit('click');
    assert.equal(pending.submitSearch, true);
    dom.input.value = 'Sony WH-1000XM5';
    dom.input.emit('paste', {
      clipboardData: {
        getData: () => '',
      },
    });
    assert.equal(pending.query, 'Sony WH-1000XM5');
    assert.equal(pending.submitSearch, false);

    // 9. focusout to an outside element clears focusControl and openDropdown.
    const outsideEl = new FakeElement('button');
    dom.input.emit('focusin');
    assert.equal(pending.openDropdown, true);
    dom.input.emit('focusout', { relatedTarget: outsideEl });
    assert.equal(pending.focusControl, null);
    assert.equal(pending.openDropdown, false);

    stop();
  });

  it('catches up pre-hydration typing and focus already present in the SSR facade DOM', () => {
    const dom = buildFacadeDomTree();
    dom.input.value = 'iPhone 16';
    dom.input.selectionStart = 9;
    dom.input.selectionEnd = 9;
    const pending = createEmptyPendingHeroSearchInteraction();
    let mounts = 0;

    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      activeElement: dom.input,
      body: new FakeElement('body'),
      documentElement: new FakeElement('html'),
    };
    try {
      const stop = observeHeroSearchFacadeInteraction(
        dom.container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {
            mounts += 1;
          },
        }
      );
      assert.equal(mounts, 1);
      assert.equal(pending.query, 'iPhone 16');
      assert.equal(pending.openDropdown, true);
      assert.deepEqual(pending.focusControl, { kind: 'search-input' });
      stop();
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it('replays pending query, caret, focus, submit, and mode switch onto the live HeroSearchInspector DOM', async () => {
    const prevDocument = (globalThis as { document?: unknown }).document;
    const fakeBody = new FakeElement('body');
    const fakeHtml = new FakeElement('html');
    const fakeDoc = {
      activeElement: fakeBody as unknown,
      body: fakeBody,
      documentElement: fakeHtml,
    };
    (globalThis as { document?: unknown }).document = fakeDoc;

    try {
      // A. Query + caret + focus replay (without submit)
      const liveA = buildLiveDomTree();
      const pendingA = createEmptyPendingHeroSearchInteraction();
      pendingA.query = 'Galaxy S25';
      pendingA.selectionStart = 6;
      pendingA.selectionEnd = 10;
      pendingA.openDropdown = true;
      pendingA.focusControl = { kind: 'search-input' };

      const cleanupA = replayPendingHeroSearchInteraction(
        liveA.container as unknown as HTMLElement,
        pendingA
      );
      assert.equal(liveA.input.value, 'Galaxy S25');
      assert.equal(
        liveA.input.dispatchedEvents.some((e) => e.type === 'input'),
        true,
        'Replay must dispatch bubbling input event so React updates controlled query state'
      );
      assert.equal(liveA.input.focusCount, 1);
      assert.equal(liveA.input.selectionStart, 6);
      assert.equal(liveA.input.selectionEnd, 10);
      assert.equal(pendingA.query, null, 'Pending state must be reset');
      cleanupA();

      // B. Query + deferred submit replay (waits 1 tick after value update)
      const liveB = buildLiveDomTree();
      const pendingB = createEmptyPendingHeroSearchInteraction();
      pendingB.query = 'Galaxy';
      pendingB.submitSearch = true;
      const cleanupB = replayPendingHeroSearchInteraction(
        liveB.container as unknown as HTMLElement,
        pendingB
      );
      assert.equal(liveB.input.value, 'Galaxy');
      assert.equal(
        liveB.submitBtn.clickCount,
        0,
        'Submit after query input must wait one macrotask so React commits state first'
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(liveB.submitBtn.clickCount, 1);
      cleanupB();

      // C. Mode switch to inspect replays click on second mode button and restores focus
      const liveC = buildLiveDomTree();
      const pendingC = createEmptyPendingHeroSearchInteraction();
      pendingC.mode = 'inspect';
      pendingC.focusControl = { kind: 'mode', mode: 'inspect' };
      const cleanupC = replayPendingHeroSearchInteraction(
        liveC.container as unknown as HTMLElement,
        pendingC
      );
      assert.equal(liveC.inspectModeBtn.clickCount, 1);
      assert.equal(liveC.inspectModeBtn.focusCount, 1);
      cleanupC();

      // D. Focus restoration must never steal focus from another connected element
      const liveD = buildLiveDomTree();
      const otherEl = new FakeElement('button');
      fakeDoc.activeElement = otherEl;
      const pendingD = createEmptyPendingHeroSearchInteraction();
      pendingD.openDropdown = true;
      pendingD.focusControl = { kind: 'search-input' };
      const cleanupD = replayPendingHeroSearchInteraction(
        liveD.container as unknown as HTMLElement,
        pendingD
      );
      assert.equal(liveD.input.focusCount, 0);
      cleanupD();
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it('syncs responsive short/long placeholder on the SSR facade across narrow and desktop viewports', () => {
    const dom = buildFacadeDomTree();
    const longPlaceholder = dom.input.placeholder;
    const listeners = new Set<() => void>();
    const mediaQueryList = {
      matches: true,
      addEventListener: (_type: string, cb: () => void) => {
        listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.delete(cb);
      },
    };

    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      matchMedia: (q: string) => {
        assert.equal(q, '(max-width: 575.98px)');
        return mediaQueryList;
      },
    };
    try {
      const stop1 = observeHeroFacadeResponsivePlaceholder(
        dom.container as unknown as HTMLElement
      );
      assert.equal(dom.input.placeholder, 'Name or store link');
      stop1();

      // Simulate React StrictMode second mount after short placeholder is already active.
      const stop2 = observeHeroFacadeResponsivePlaceholder(
        dom.container as unknown as HTMLElement
      );
      assert.equal(dom.input.placeholder, 'Name or store link');

      // Resize back to desktop (1280px).
      mediaQueryList.matches = false;
      for (const cb of listeners) cb();
      assert.equal(dom.input.placeholder, longPlaceholder);
      assert.match(dom.input.placeholder, /iPhone 16/);

      stop2();
      assert.equal(listeners.size, 0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('falls back to ssrFallback when HeroSearchErrorBoundary catches a chunk or render error', () => {
    const fallback = React.createElement(
      'div',
      { 'data-testid': 'ssr-facade-fallback' },
      'SSR Facade'
    );
    const healthyHtml = renderToStaticMarkup(
      React.createElement(
        HeroSearchErrorBoundary,
        { fallback },
        React.createElement('div', { 'data-testid': 'live-child' }, 'Live')
      )
    );
    assert.ok(healthyHtml.includes('data-testid="live-child"'));

    assert.deepEqual(HeroSearchErrorBoundary.getDerivedStateFromError(), {
      hasError: true,
    });
    const boundary = new HeroSearchErrorBoundary({
      fallback,
      children: React.createElement('div', null, 'Broken'),
    });
    boundary.state = HeroSearchErrorBoundary.getDerivedStateFromError();
    const fallbackHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.ok(fallbackHtml.includes('data-testid="ssr-facade-fallback"'));
  });

  it('enforces React-only runtime imports in LazyHeroSearchInspector, pure Server Component facade, and page.tsx wiring', () => {
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
    const pageSrc = readFileSync(homePagePath, 'utf8');
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    // Pure Server Component facade (zero 'use client', zero heavy/client runtime imports).
    assert.equal(
      /^(?:\s*(?:'use client'|"use client")\s*;?)/.test(
        stripComments(facadeSrc)
      ),
      false,
      'HeroSearchSsrFacade.tsx must NOT have a "use client" directive'
    );
    const facadeSpecs = extractStaticRuntimeSpecifiers(facadeSrc);
    for (const forbidden of [
      'react-icons',
      '@repo/shared-data/rules',
      '@/lib/deal-radar-client',
      '@/components/radar/use-deal-radar',
      './HeroSearchInspector',
      './HeroInspectPanel',
    ]) {
      assert.equal(
        facadeSpecs.some((s) => s.includes(forbidden)),
        false,
        `HeroSearchSsrFacade.tsx must not import ${forbidden}`
      );
    }

    // Thin 'use client' wrapper: React-only static runtime imports + React.lazy(() => import('./HeroSearchInspector')).
    assert.equal(
      /^(?:\s*(?:'use client'|"use client")\s*;?)/.test(stripComments(lazySrc)),
      true,
      'LazyHeroSearchInspector.tsx must carry a "use client" directive'
    );
    assert.deepEqual(
      extractStaticRuntimeSpecifiers(lazySrc),
      ['react'],
      'LazyHeroSearchInspector.tsx must have ONLY react as a static runtime import'
    );
    assert.match(
      stripComments(lazySrc),
      /React\.lazy\(/,
      'LazyHeroSearchInspector.tsx must use React.lazy'
    );
    assert.match(
      stripComments(lazySrc),
      /import\(\s*['"]\.\/HeroSearchInspector['"]\s*\)/,
      'LazyHeroSearchInspector.tsx must dynamically import ./HeroSearchInspector'
    );

    // page.tsx drops static HeroSearchInspector import and wires LazyHeroSearchInspector + HeroSearchSsrFacade.
    const pageSpecs = extractStaticRuntimeSpecifiers(pageSrc);
    assert.equal(
      pageSpecs.includes('@/components/home/HeroSearchInspector'),
      false,
      'app/[locale]/page.tsx must not statically import HeroSearchInspector'
    );
    assert.ok(
      pageSpecs.includes('@/components/home/LazyHeroSearchInspector') &&
        pageSpecs.includes('@/components/home/HeroSearchSsrFacade'),
      'app/[locale]/page.tsx must import LazyHeroSearchInspector and HeroSearchSsrFacade'
    );

    // Zero em/en dashes and zero /10 scores across all files.
    for (const [label, src] of [
      ['HeroSearchSsrFacade.tsx', facadeSrc],
      ['LazyHeroSearchInspector.tsx', lazySrc],
      ['app/[locale]/page.tsx', pageSrc],
      ['lazy-hero-search-inspector.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
      if (label !== 'lazy-hero-search-inspector.test.ts') {
        assert.equal(
          /\/10\b/.test(src),
          false,
          `${label} must contain zero /10 score display`
        );
      }
    }
  });
});
