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
import type { LiveCouponItem } from '../../../lib/live-coupons';
import LiveCouponsSection from '../LiveCouponsSection';
import LiveCouponsSsrFacade from '../LiveCouponsSsrFacade';
import LazyLiveCouponsSection, {
  LiveCouponsErrorBoundary,
  createEmptyPendingLiveCouponsInteraction,
  observeLiveCouponsFacadeInteraction,
  replayPendingLiveCouponsInteraction,
} from '../LazyLiveCouponsSection';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const facadePath = join(webSrcDir, 'components/deals/LiveCouponsSsrFacade.tsx');
const lazyPath = join(webSrcDir, 'components/deals/LazyLiveCouponsSection.tsx');
const livePath = join(webSrcDir, 'components/deals/LiveCouponsSection.tsx');
const cssPath = join(
  webSrcDir,
  'components/deals/LiveCouponsSection.module.css'
);
const pagePath = join(webSrcDir, 'app/[locale]/deals/page.tsx');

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
    'deals'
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

function stripCssComments(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
}

function extractBalancedBlock(css: string, openBraceIndex: number): string {
  assert.equal(css[openBraceIndex], '{');
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex, i + 1);
    }
  }
  assert.fail(`Unbalanced '{' at index ${openBraceIndex}`);
}

function collectMediaBlocks(css: string, mediaPattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(mediaPattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

function normalizeCssWhitespace(css: string): string {
  return stripCssComments(css)
    .replace(/\s+/g, ' ')
    .replace(/\s*([{:;,>])\s*/g, '$1')
    .trim();
}

function stripFacadeMarkers(html: string): string {
  return html
    .replace(' data-coupons-facade="true"', '')
    .replace(/\s+data-coupons-facade-copied-label="[^"]*"/g, '');
}

function makeSampleCoupons(count = 10): LiveCouponItem[] {
  const stores = [
    { domain: 'shopee.vn', storeName: 'Shopee' },
    { domain: 'tiki.vn', storeName: 'Tiki' },
    { domain: 'lazada.vn', storeName: 'Lazada' },
  ] as const;

  return Array.from({ length: count }, (_, i) => {
    const store = stores[i % stores.length]!;
    return {
      id: `coupon-${i + 1}`,
      domain: store.domain,
      storeName: store.storeName,
      code: `SAVE${(i + 1) * 10}K`,
      description: `Save ${(i + 1) * 10}K VND on verified ${store.storeName} orders`,
      outboundUrl: `https://${store.domain}/voucher-${i + 1}`,
      expiresDateLabel: i % 2 === 0 ? '31/12/2026' : null,
    };
  });
}

describe('LiveCouponsSsrFacade & LazyLiveCouponsSection static source guards (DOS/Rate#4097)', () => {
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const liveSrc = readFileSync(livePath, 'utf8');
  const cssSrc = readFileSync(cssPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');

  it('keeps LiveCouponsSsrFacade a pure Server Component with contrast and safe-link guards', () => {
    assert.equal(
      /^\s*['"]use client['"]/m.test(facadeSrc),
      false,
      'LiveCouponsSsrFacade must be a pure Server Component without use client'
    );
    assert.equal(
      /\b(?:useState|useEffect|useRef|useCallback|useLayoutEffect)\b/.test(
        facadeSrc
      ),
      false,
      'LiveCouponsSsrFacade must not call client-only React hooks'
    );
    assert.equal(
      facadeSrc.includes("from '@/lib/client-guards'") &&
        facadeSrc.includes('safeExternalHttpUrl'),
      true,
      'LiveCouponsSsrFacade must sanitize outboundUrl via safeExternalHttpUrl'
    );
    assert.equal(
      facadeSrc.includes('rel="noopener noreferrer nofollow sponsored"'),
      true,
      'LiveCouponsSsrFacade must enforce rel="noopener noreferrer nofollow sponsored"'
    );
    assert.equal(
      facadeSrc.includes('text-fg-muted'),
      false,
      'LiveCouponsSsrFacade must not use low-contrast text-fg-muted'
    );
    assert.equal(
      facadeSrc.includes('text-[12px] text-fg-secondary'),
      true,
      'LiveCouponsSsrFacade must keep text-fg-secondary contrast on expiry labels'
    );
    assert.equal(
      /[\u2014\u2013]|&[mn]dash;/i.test(facadeSrc),
      false,
      'LiveCouponsSsrFacade must contain zero em-dashes or en-dashes'
    );
  });

  it('keeps LazyLiveCouponsSection React-only with zero eager StoreBadge or store-brands imports', () => {
    assert.equal(
      /^\s*['"]use client['"];/m.test(lazySrc),
      true,
      'LazyLiveCouponsSection must be a Client Component'
    );
    assert.equal(
      lazySrc.includes('React.lazy'),
      true,
      'LazyLiveCouponsSection must code-split via React.lazy'
    );
    assert.equal(
      lazySrc.includes("import('./LiveCouponsSection')"),
      true,
      'LazyLiveCouponsSection must dynamically import ./LiveCouponsSection'
    );
    assert.equal(
      lazySrc.includes('LiveCouponsErrorBoundary'),
      true,
      'LazyLiveCouponsSection must wrap lazy chunk in LiveCouponsErrorBoundary'
    );
    assert.equal(
      lazySrc.includes('IntersectionObserver'),
      false,
      'LazyLiveCouponsSection must not auto-mount via IntersectionObserver'
    );
    assert.equal(
      /\bfrom\s+['"][^'"]*(?:StoreBadge|store-brands)['"]/.test(lazySrc),
      false,
      'LazyLiveCouponsSection must not import StoreBadge or store-brands'
    );

    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[^;]+?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyLiveCouponsSection must have React-only runtime imports'
    );
    assert.equal(
      /[\u2014\u2013]|&[mn]dash;/i.test(lazySrc),
      false,
      'LazyLiveCouponsSection must contain zero em-dashes or en-dashes'
    );
    assert.match(
      lazySrc,
      /onStatusMessageChange=\{handleStatusMessageChange\}/,
      'LazyLiveCouponsSection must wire onStatusMessageChange into InnerLiveCouponsSection'
    );
    assert.match(
      lazySrc,
      /role="status"[\s\S]*?aria-live="polite"[\s\S]*?data-testid="live-coupons-status"/,
      'LazyLiveCouponsSection must own the persistent polite status live region outside the lazy swap'
    );
  });

  it('wires deals/page.tsx behind LazyLiveCouponsSection only when liveCoupons.length > 0', () => {
    assert.equal(
      pageSrc.includes(
        "import LazyLiveCouponsSection from '@/components/deals/LazyLiveCouponsSection';"
      ),
      true,
      'deals/page.tsx must import LazyLiveCouponsSection'
    );
    assert.equal(
      pageSrc.includes(
        "import LiveCouponsSsrFacade from '@/components/deals/LiveCouponsSsrFacade';"
      ),
      true,
      'deals/page.tsx must import LiveCouponsSsrFacade'
    );
    assert.equal(
      pageSrc.includes(
        "import LiveCouponsSection from '@/components/deals/LiveCouponsSection';"
      ),
      false,
      'deals/page.tsx must not eagerly import LiveCouponsSection'
    );
    assert.equal(
      /\bfrom\s+['"][^'"]*(?:StoreBadge|store-brands)['"]/.test(pageSrc),
      false,
      'deals/page.tsx must not eagerly import StoreBadge or store-brands'
    );
    assert.match(
      pageSrc,
      /\{liveCoupons\.length > 0 && \(\s*<LazyLiveCouponsSection[\s\S]*?ssrFallback=\{<LiveCouponsSsrFacade coupons=\{liveCoupons\} \/>\}[\s\S]*?\/>\s*\)\}/,
      'deals/page.tsx must guard LazyLiveCouponsSection + LiveCouponsSsrFacade behind liveCoupons.length > 0'
    );
    assert.equal(
      /[\u2014\u2013]|&[mn]dash;/i.test(liveSrc),
      false,
      'LiveCouponsSection.tsx must contain zero em-dashes or en-dashes'
    );
  });

  it('scopes all #live-coupons CSS containment strictly inside @media screen', () => {
    const uncommented = stripCssComments(cssSrc);
    assert.match(
      uncommented,
      /@layer\s+components\s*\{/,
      'LiveCouponsSection.module.css must wrap containment rules in @layer components'
    );

    const baseBlocks = collectMediaBlocks(uncommented, /@media\s+screen\s*\{/);
    const smBlocks = collectMediaBlocks(
      uncommented,
      /@media\s+screen\s+and\s+\(min-width:\s*640px\)\s*\{/
    );
    const lgBlocks = collectMediaBlocks(
      uncommented,
      /@media\s+screen\s+and\s+\(min-width:\s*1024px\)\s*\{/
    );
    assert.ok(baseBlocks.length >= 1, 'must declare base @media screen block');
    assert.ok(smBlocks.length >= 1, 'must declare 640px @media screen block');
    assert.ok(lgBlocks.length >= 1, 'must declare 1024px @media screen block');

    let nonScreenCss = uncommented;
    for (const block of [...baseBlocks, ...smBlocks, ...lgBlocks]) {
      nonScreenCss = nonScreenCss.replace(block, '');
    }
    assert.doesNotMatch(
      nonScreenCss,
      /\b(?:contain|content-visibility|contain-intrinsic-block-size|overflow-clip-margin)\s*:/,
      'No containment declaration may leak outside @media screen (keeps @media print intact)'
    );

    const normalizedBase = normalizeCssWhitespace(baseBlocks.join('\n'));
    assert.ok(
      normalizedBase.includes('contain:layout style;'),
      'base @media screen must apply contain: layout style'
    );
    assert.ok(
      normalizedBase.includes('content-visibility:auto;'),
      'base @media screen .section must apply content-visibility: auto'
    );
    assert.ok(
      normalizedBase.includes('contain-intrinsic-block-size:900px;') &&
        normalizedBase.includes('contain-intrinsic-block-size:auto 900px;'),
      'base @media screen .section must declare fallback and auto contain-intrinsic-block-size'
    );
    assert.ok(
      normalizedBase.includes('overflow-clip-margin:8px;'),
      'base @media screen .section must preserve focus rings via overflow-clip-margin'
    );
    assert.ok(
      normalizedBase.includes('.grid,.card{contain:layout style;}'),
      'base @media screen must isolate .grid and .card layout/style'
    );
    assert.equal(
      /[\u2014\u2013]|&[mn]dash;/i.test(cssSrc),
      false,
      'LiveCouponsSection.module.css must contain zero em-dashes or en-dashes'
    );
  });
});

describe('LiveCouponsSsrFacade DOM parity across vi, en, cs', () => {
  const tenCoupons = makeSampleCoupons(10);
  const singleStoreCoupons = makeSampleCoupons(3).map((c, idx) => ({
    ...c,
    id: `single-${idx + 1}`,
    domain: 'shopee.vn',
    storeName: 'Shopee',
  }));

  for (const locale of LOCALES) {
    it(`matches LiveCouponsSection initial DOM byte-for-byte with 10 coupons (${locale})`, () => {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSsrFacade, { coupons: tenCoupons })
      );
      const liveHostedHtml = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSection, {
          coupons: tenCoupons,
          onStatusMessageChange: () => {},
        })
      );
      const lazyHtml = renderWithIntl(
        locale,
        React.createElement(LazyLiveCouponsSection, {
          coupons: tenCoupons,
          ssrFallback: React.createElement(LiveCouponsSsrFacade, {
            coupons: tenCoupons,
          }),
        })
      );

      assert.equal(facadeHtml.includes('id="live-coupons"'), true);
      assert.equal(facadeHtml.includes('data-coupons-facade="true"'), true);
      assert.equal(
        liveHostedHtml.includes('data-coupons-facade="true"'),
        false
      );

      // Stripping only facade marker attributes must yield identical SSR markup (0.000 CLS)
      assert.equal(
        stripFacadeMarkers(facadeHtml),
        liveHostedHtml,
        `${locale}: LiveCouponsSsrFacade must render identical initial DOM to hosted LiveCouponsSection`
      );

      // Lazy wrapper must emit the exact SSR facade plus exactly one persistent polite live region outside the swap
      assert.equal(lazyHtml.includes('data-lazy-section="live-coupons"'), true);
      assert.equal(lazyHtml.includes(facadeHtml), true);
      assert.equal(
        (lazyHtml.match(/data-testid="live-coupons-status"/g) ?? []).length,
        1,
        `${locale}: LazyLiveCouponsSection must emit strictly one persistent live region`
      );
      assert.equal(
        facadeHtml.includes('data-testid="live-coupons-status"'),
        false,
        `${locale}: LiveCouponsSsrFacade must omit duplicate live region`
      );
      assert.equal(
        liveHostedHtml.includes('data-testid="live-coupons-status"'),
        false,
        `${locale}: hosted LiveCouponsSection must suppress internal live region`
      );

      // Exactly 6 visible cards initially, plus store filters and Show More
      const cardCount = (facadeHtml.match(/data-coupon-card="/g) ?? []).length;
      assert.equal(cardCount, 6, `${locale}: must render 6 initial cards`);
      assert.equal(facadeHtml.includes('data-coupon-store="all"'), true);
      assert.equal(facadeHtml.includes('data-coupon-store="shopee.vn"'), true);
      assert.equal(facadeHtml.includes('data-coupon-store="tiki.vn"'), true);
      assert.equal(facadeHtml.includes('data-coupon-store="lazada.vn"'), true);
      assert.equal(facadeHtml.includes('data-coupon-show-more="true"'), true);
      assert.equal(facadeHtml.includes('text-[12px] text-fg-secondary'), true);
      assert.equal(facadeHtml.includes('text-fg-muted'), false);
      assert.equal(
        facadeHtml.includes('rel="noopener noreferrer nofollow sponsored"'),
        true
      );
      assert.equal(/[\u2014\u2013]|&[mn]dash;/i.test(facadeHtml), false);
      assert.equal(/\/10\b/.test(facadeHtml), false);
    });

    it(`matches LiveCouponsSection for single-store and empty states (${locale})`, () => {
      const facadeSingle = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSsrFacade, {
          coupons: singleStoreCoupons,
        })
      );
      const liveSingle = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSection, {
          coupons: singleStoreCoupons,
          onStatusMessageChange: () => {},
        })
      );

      assert.equal(
        stripFacadeMarkers(facadeSingle),
        liveSingle,
        `${locale}: single-store facade must match hosted LiveCouponsSection`
      );
      assert.equal(facadeSingle.includes('data-coupon-store="all"'), false);
      assert.equal(
        facadeSingle.includes('data-coupon-show-more="true"'),
        false
      );

      assert.equal(
        renderWithIntl(
          locale,
          React.createElement(LiveCouponsSsrFacade, { coupons: [] })
        ),
        ''
      );
      assert.equal(
        renderWithIntl(
          locale,
          React.createElement(LazyLiveCouponsSection, { coupons: [] })
        ),
        ''
      );
    });
  }

  it('omits Apply CTA for hostile outboundUrl values in LiveCouponsSsrFacade while keeping safe links', () => {
    const mixed: LiveCouponItem[] = [
      {
        id: 'safe-1',
        domain: 'shopee.vn',
        storeName: 'Shopee',
        code: 'SAFE10',
        description: 'Safe coupon',
        outboundUrl:
          'https://go.isclix.com/deep_link/12345?url=https%3A%2F%2Fshopee.vn',
        expiresDateLabel: '31/12/2026',
      },
      {
        id: 'bad-js',
        domain: 'tiki.vn',
        storeName: 'Tiki',
        code: 'BADJS',
        description: 'Hostile js URL',
        outboundUrl: 'javascript:alert(1)',
        expiresDateLabel: null,
      },
      {
        id: 'bad-local',
        domain: 'lazada.vn',
        storeName: 'Lazada',
        code: 'BADLOCAL',
        description: 'Hostile localhost URL',
        outboundUrl: 'http://127.0.0.1/coupon',
        expiresDateLabel: null,
      },
    ];

    const html = renderWithIntl(
      'en',
      React.createElement(LiveCouponsSsrFacade, { coupons: mixed })
    );
    const anchors = html.match(/<a\b[^>]*>/g) ?? [];
    assert.equal(anchors.length, 1);
    assert.equal(
      anchors[0]!.includes('rel="noopener noreferrer nofollow sponsored"'),
      true
    );
    assert.equal(html.includes('javascript:'), false);
    assert.equal(html.includes('127.0.0.1'), false);
    assert.equal(
      html.includes('SAFE10') &&
        html.includes('BADJS') &&
        html.includes('BADLOCAL'),
      true
    );
  });
});

interface MockElement {
  tagName: string;
  isConnected: boolean;
  textContent: string;
  attrs: Record<string, string>;
  clicks: number;
  focused: boolean;
  parentElement: MockElement | null;
  children: MockElement[];
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => MockElement | null;
  querySelector: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
  click: () => void;
  focus: () => void;
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const parts = selector.split(',').map((s) => s.trim());
  for (const part of parts) {
    if (part === 'a[href]') {
      if (el.tagName === 'A' && 'href' in el.attrs) return true;
    } else if (part === 'button') {
      if (el.tagName === 'BUTTON') return true;
    } else if (part === 'code') {
      if (el.tagName === 'CODE') return true;
    } else if (part === '[role="button"]') {
      if (el.attrs.role === 'button') return true;
    } else if (part === '[data-coupons-facade="true"]') {
      if (el.attrs['data-coupons-facade'] === 'true') return true;
    } else if (part === '[data-testid="live-coupons-section"]') {
      if (el.attrs['data-testid'] === 'live-coupons-section') return true;
    } else if (part === '[data-coupon-card]') {
      if ('data-coupon-card' in el.attrs) return true;
    } else if (part === 'button[data-coupon-store]') {
      if (el.tagName === 'BUTTON' && 'data-coupon-store' in el.attrs)
        return true;
    } else if (part === 'button[data-coupon-copy-id]') {
      if (el.tagName === 'BUTTON' && 'data-coupon-copy-id' in el.attrs)
        return true;
    } else if (part === 'button[data-coupon-show-more="true"]') {
      if (
        el.tagName === 'BUTTON' &&
        el.attrs['data-coupon-show-more'] === 'true'
      )
        return true;
    }
  }
  return false;
}

function makeMockElement(
  tagName: string,
  opts: {
    attrs?: Record<string, string>;
    textContent?: string;
    parentElement?: MockElement | null;
  } = {}
): MockElement {
  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    isConnected: true,
    textContent: opts.textContent ?? '',
    attrs: { ...(opts.attrs ?? {}) },
    clicks: 0,
    focused: false,
    parentElement: opts.parentElement ?? null,
    children: [],
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name)
        ? this.attrs[name]!
        : null;
    },
    closest(selector: string) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      const all = this.querySelectorAll(selector);
      return all[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const out: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    click() {
      this.clicks += 1;
    },
    focus() {
      this.focused = true;
    },
  };
  if (opts.parentElement) {
    opts.parentElement.children.push(el);
  }
  return el;
}

interface MockContainer extends MockElement {
  listeners: Map<string, Set<EventListener>>;
  addEventListener: (type: string, handler: EventListener) => void;
  removeEventListener: (type: string, handler: EventListener) => void;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  contains: (node: unknown) => boolean;
}

function makeMockContainer(withFacadeMarker = true): {
  container: MockContainer;
  storeAllBtn: MockElement;
  storeTikiBtn: MockElement;
  storeSpecialBtn: MockElement;
  copyBtn1: MockElement;
  applyLink: MockElement;
  showMoreBtn: MockElement;
} {
  const listeners = new Map<string, Set<EventListener>>();
  const base = makeMockElement('div', {
    attrs: { 'data-lazy-section': 'live-coupons' },
  });
  const section = makeMockElement('div', {
    parentElement: base,
    attrs: {
      id: 'live-coupons',
      'data-testid': 'live-coupons-section',
      ...(withFacadeMarker ? { 'data-coupons-facade': 'true' } : {}),
    },
  });
  const storeAllBtn = makeMockElement('button', {
    parentElement: section,
    attrs: { 'data-coupon-store': 'all' },
  });
  const storeTikiBtn = makeMockElement('button', {
    parentElement: section,
    attrs: { 'data-coupon-store': 'tiki.vn' },
  });
  const storeSpecialBtn = makeMockElement('button', {
    parentElement: section,
    attrs: { 'data-coupon-store': 'shop"quote.vn' },
  });
  const card1 = makeMockElement('div', {
    parentElement: section,
    attrs: { 'data-coupon-card': 'coupon-1' },
  });
  makeMockElement('code', {
    parentElement: card1,
    textContent: 'SAVE10K',
  });
  const copyBtn1 = makeMockElement('button', {
    parentElement: card1,
    attrs: {
      'data-coupon-copy-id': 'coupon-1',
      'data-coupons-facade-copied-label': 'Copied code SAVE10K for Shopee',
    },
  });
  const applyLink = makeMockElement('a', {
    parentElement: card1,
    attrs: { href: 'https://shopee.vn/voucher-1' },
  });
  const showMoreBtn = makeMockElement('button', {
    parentElement: section,
    attrs: { 'data-coupon-show-more': 'true' },
  });

  const container: MockContainer = {
    ...base,
    listeners,
    addEventListener(type: string, handler: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(handler);
    },
    removeEventListener(type: string, handler: EventListener) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type: string, event: Record<string, unknown>) {
      for (const handler of [...(listeners.get(type) ?? [])]) {
        handler(event as unknown as Event);
      }
    },
    contains(node: unknown) {
      let cur = node as MockElement | null;
      while (cur) {
        if (cur === container || cur === base) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    },
  };
  section.parentElement = container;

  return {
    container,
    storeAllBtn,
    storeTikiBtn,
    storeSpecialBtn,
    copyBtn1,
    applyLink,
    showMoreBtn,
  };
}

describe('observeLiveCouponsFacadeInteraction & replayPendingLiveCouponsInteraction', () => {
  it('preloads on pointerover, pointerdown, and focusin without mounting, and ignores Apply links', () => {
    const { container, storeTikiBtn, copyBtn1, applyLink, showMoreBtn } =
      makeMockContainer(true);
    const pending = createEmptyPendingLiveCouponsInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeLiveCouponsFacadeInteraction(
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

    // Apply <a href> link must never preload or mount
    container.dispatch('pointerover', { target: applyLink });
    container.dispatch('pointerdown', { target: applyLink });
    container.dispatch('focusin', { target: applyLink });
    container.dispatch('click', { target: applyLink });
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);

    // pointerover & focusin preload only without mounting
    container.dispatch('pointerover', { target: copyBtn1 });
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);

    container.dispatch('focusin', { target: storeTikiBtn });
    assert.equal(preloads, 2);
    assert.equal(mounts, 0);
    assert.equal(pending.focusKind, 'store');
    assert.equal(pending.focusKey, 'tiki.vn');

    // focusout outside container clears focus tracking
    const outside = makeMockElement('button');
    container.dispatch('focusout', {
      target: storeTikiBtn,
      relatedTarget: outside,
    });
    assert.equal(pending.focusKind, null);
    assert.equal(pending.focusKey, null);

    // pointerdown preloads and guards pointerDownActive without mounting
    container.dispatch('pointerdown', { target: showMoreBtn });
    assert.equal(preloads, 3);
    assert.equal(mounts, 0);
    assert.deepEqual(pointerStates, [true]);

    // click captures showMore, clears pointerDownActive, and triggers mount
    container.dispatch('click', { target: showMoreBtn });
    assert.equal(mounts, 1);
    assert.equal(pending.showMore, true);
    assert.equal(pending.focusKind, 'show-more');
    assert.deepEqual(pointerStates, [true, false]);

    // Cleanup is idempotent and detaches all listeners
    stop();
    stop();
    for (const set of container.listeners.values()) {
      assert.equal(set.size, 0);
    }
  });

  it('captures copy clicks once in trusted gesture without double clipboard write on replay, and preserves Copied state via initialCopiedId', async () => {
    const { container, storeSpecialBtn, copyBtn1, showMoreBtn } =
      makeMockContainer(true);
    const pending = createEmptyPendingLiveCouponsInteraction();
    let mounts = 0;

    const copiedTexts: string[] = [];
    const facadeCopyResults: Array<
      readonly [string | null, string | null | undefined]
    > = [];
    const prevNavDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator'
    );
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      const stop = observeLiveCouponsFacadeInteraction(
        container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {
            mounts += 1;
          },
          onFacadeCopyResult: (id, announcement) => {
            facadeCopyResults.push([id, announcement]);
          },
        }
      );

      // Clicking showMore then store filter resets showMore to match LiveCouponsSection semantics
      container.dispatch('click', { target: showMoreBtn });
      assert.equal(pending.showMore, true);
      container.dispatch('click', { target: storeSpecialBtn });
      assert.equal(pending.storeDomain, 'shop"quote.vn');
      assert.equal(pending.showMore, false);

      // Clicking showMore again and copy queues store + showMore, while clipboard write runs once in gesture
      container.dispatch('click', { target: showMoreBtn });
      container.dispatch('click', { target: copyBtn1 });
      assert.equal(pending.storeDomain, 'shop"quote.vn');
      assert.equal(pending.showMore, true);
      assert.equal(pending.copyCouponId, 'coupon-1');
      assert.equal(pending.copyHandledByFacade, true);
      assert.equal(pending.focusKind, 'copy');
      assert.equal(pending.focusKey, 'coupon-1');
      assert.deepEqual(copiedTexts, ['SAVE10K']);
      assert.equal(mounts, 4);

      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(facadeCopyResults, [
        ['coupon-1', 'Copied code SAVE10K for Shopee'],
      ]);
      stop();
    } finally {
      if (prevNavDescriptor) {
        Object.defineProperty(globalThis, 'navigator', prevNavDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }

    // Replay onto freshly mounted live container (no facade marker): must NOT double-click Copy
    const live = makeMockContainer(false);
    const order: string[] = [];
    live.storeSpecialBtn.click = () => {
      live.storeSpecialBtn.clicks += 1;
      order.push('store');
    };
    live.showMoreBtn.click = () => {
      live.showMoreBtn.clicks += 1;
      order.push('show-more');
    };
    live.copyBtn1.click = () => {
      live.copyBtn1.clicks += 1;
      order.push('copy');
    };

    const prevDocDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'document'
    );
    const fakeBody = makeMockElement('body');
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: fakeBody,
        documentElement: makeMockElement('html'),
        activeElement: fakeBody,
      },
    });

    try {
      const cancel = replayPendingLiveCouponsInteraction(
        live.container as unknown as HTMLElement,
        pending
      );

      // Pending object was cleared immediately upon snapshot
      assert.deepEqual(pending, createEmptyPendingLiveCouponsInteraction());
      // Focus was restored to the matching live Copy button
      assert.equal(live.copyBtn1.focused, true);

      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(order, ['store', 'show-more']);
      assert.equal(live.storeSpecialBtn.clicks, 1);
      assert.equal(live.showMoreBtn.clicks, 1);
      assert.equal(
        live.copyBtn1.clicks,
        0,
        'must not invoke a second clipboard write outside the user gesture when facade handled copy'
      );
      cancel();
    } finally {
      if (prevDocDescriptor) {
        Object.defineProperty(globalThis, 'document', prevDocDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
    }

    // LiveCouponsSection renders Copied label immediately via initialCopiedId even if clipboard rejects post-mount
    const coupons = makeSampleCoupons(3);
    for (const locale of LOCALES) {
      const dealsMsgs = (messagesFor(locale).deals ?? {}) as Record<
        string,
        string
      >;
      const html = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSection, {
          coupons,
          initialCopiedId: 'coupon-1',
        })
      );
      assert.equal(
        html.includes(`>${dealsMsgs.couponsCopiedBtn}<`),
        true,
        `${locale}: LiveCouponsSection must render copied state from initialCopiedId`
      );
    }
  });

  it('falls back to live copy click when clipboard is unavailable, and suppresses false Copied state on rejection', async () => {
    const prevNavDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator'
    );

    // 1. Unavailable clipboard: copyHandledByFacade=false -> replay clicks live copy button
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {},
    });
    try {
      const { container, copyBtn1 } = makeMockContainer(true);
      const pending = createEmptyPendingLiveCouponsInteraction();
      const stop = observeLiveCouponsFacadeInteraction(
        container as unknown as HTMLElement,
        { pending, onPreload: () => {}, onMount: () => {} }
      );
      container.dispatch('click', { target: copyBtn1 });
      assert.equal(pending.copyCouponId, 'coupon-1');
      assert.equal(pending.copyHandledByFacade, false);
      stop();

      const live = makeMockContainer(false);
      const cancel = replayPendingLiveCouponsInteraction(
        live.container as unknown as HTMLElement,
        pending
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(live.copyBtn1.clicks, 1);
      cancel();
    } finally {
      if (prevNavDescriptor) {
        Object.defineProperty(globalThis, 'navigator', prevNavDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }

    // 2. Rejected clipboard write: reports null (no false Copied label) and does not double-attempt
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('NotAllowedError');
          },
        },
      },
    });
    try {
      const { container, copyBtn1 } = makeMockContainer(true);
      const pending = createEmptyPendingLiveCouponsInteraction();
      const results: Array<
        readonly [string | null, string | null | undefined]
      > = [];
      const stop = observeLiveCouponsFacadeInteraction(
        container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {},
          onFacadeCopyResult: (id, announcement) =>
            results.push([id, announcement]),
        }
      );
      container.dispatch('click', { target: copyBtn1 });
      assert.equal(pending.copyHandledByFacade, true);
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(results, [[null, null]]);
      stop();
    } finally {
      if (prevNavDescriptor) {
        Object.defineProperty(globalThis, 'navigator', prevNavDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('handles window pointerup deferred clear, pointercancel immediate clear, and ErrorBoundary fallback', async () => {
    const winListeners = new Map<string, Set<EventListener>>();
    const prevWinDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener(type: string, handler: EventListener) {
          let set = winListeners.get(type);
          if (!set) {
            set = new Set();
            winListeners.set(type, set);
          }
          set.add(handler);
        },
        removeEventListener(type: string, handler: EventListener) {
          winListeners.get(type)?.delete(handler);
        },
      },
    });

    try {
      const { container, copyBtn1 } = makeMockContainer(true);
      const pending = createEmptyPendingLiveCouponsInteraction();
      const pointerStates: boolean[] = [];

      const stop = observeLiveCouponsFacadeInteraction(
        container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {},
          onPointerDownChange: (active) => pointerStates.push(active),
        }
      );

      // pointerdown -> pointerup keeps active true until setTimeout(0)
      container.dispatch('pointerdown', { target: copyBtn1 });
      assert.deepEqual(pointerStates, [true]);
      for (const h of [...(winListeners.get('pointerup') ?? [])]) {
        h({} as Event);
      }
      assert.deepEqual(pointerStates, [true]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(pointerStates, [true, false]);

      // pointerdown -> pointercancel clears synchronously
      container.dispatch('pointerdown', { target: copyBtn1 });
      assert.deepEqual(pointerStates, [true, false, true]);
      for (const h of [...(winListeners.get('pointercancel') ?? [])]) {
        h({} as Event);
      }
      assert.deepEqual(pointerStates, [true, false, true, false]);

      stop();
      for (const set of winListeners.values()) {
        assert.equal(set.size, 0);
      }
    } finally {
      if (prevWinDescriptor) {
        Object.defineProperty(globalThis, 'window', prevWinDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
    }

    // LiveCouponsErrorBoundary keeps the SSR facade visible on chunk/render failure
    const fallbackEl = React.createElement(
      'div',
      { 'data-coupons-facade': 'true' },
      'SSR Facade'
    );
    const childEl = React.createElement('div', null, 'Live Section');
    const boundary = new LiveCouponsErrorBoundary({
      fallback: fallbackEl,
      children: childEl,
    });
    assert.equal(boundary.render(), childEl);
    const nextState = LiveCouponsErrorBoundary.getDerivedStateFromError();
    assert.deepEqual(nextState, { hasError: true });
    boundary.state = nextState;
    assert.equal(boundary.render(), fallbackEl);
  });

  it('ignores events once live LiveCouponsSection has replaced the facade and supports replay cancellation', async () => {
    const live = makeMockContainer(false);
    const pending = createEmptyPendingLiveCouponsInteraction();
    let mounts = 0;

    const stop = observeLiveCouponsFacadeInteraction(
      live.container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {},
        onMount: () => {
          mounts += 1;
        },
      }
    );

    live.container.dispatch('click', { target: live.copyBtn1 });
    assert.equal(mounts, 0);
    assert.equal(pending.copyCouponId, null);
    stop();

    // Cancellation prevents deferred replay clicks from firing after unmount
    pending.storeDomain = 'tiki.vn';
    const cancel = replayPendingLiveCouponsInteraction(
      live.container as unknown as HTMLElement,
      pending
    );
    cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(live.storeTikiBtn.clicks, 0);
  });
});
