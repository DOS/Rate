import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  QuarantineFormErrorBoundary,
  buildQuarantineFacadeInspectHref,
  createEmptyPendingQuarantineInteraction,
  detectQuarantineFacadeField,
  handleQuarantineLoadFailure,
  observeQuarantineFacadeInteraction,
  replayPendingQuarantineInteraction,
  snapshotQuarantineFacadeValues,
  syncQuarantineFacadeInspectLink,
} from '@/components/contact/LazyCommunityQuarantineSubmitForm';
import {
  RewardsHubErrorBoundary,
  captureRewardsFocusedLink,
  observeBeforePrintMount,
  observeRewardsPointerGuard,
  restoreRewardsFocusedLink,
} from '@/components/rewards/LazyRewardsHubClient';
import CommunityQuarantineSubmitForm from '@/components/contact/CommunityQuarantineSubmitForm';
import RewardsHubClient from '@/components/rewards/RewardsHubClient';
import { pickClientMessages } from '@/lib/client-messages';
import {
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type RewardsHubSummary,
} from '@/server/rate/rewards-hub';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-contact-rewards-lazy-islands',
};

interface CollectedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectRuntimeImports(source: string): CollectedImport[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: true,
    decorators: false,
    dynamicImport: true,
  });
  const found: CollectedImport[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    if (node.type === 'ImportDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      if (node.declaration) visit(node.declaration);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        found.push({ specifier, isDynamic: false });
      }
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamic = isAstNode(callee) && callee.type === 'Import';
      const isRequire =
        isAstNode(callee) &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      if ((isDynamic || isRequire) && args.length > 0 && isAstNode(args[0])) {
        const expr = isAstNode(args[0].expression)
          ? args[0].expression
          : args[0];
        if (expr.type === 'StringLiteral' && typeof expr.value === 'string') {
          found.push({ specifier: expr.value, isDynamic });
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue;
      visit(node[key]);
    }
  };

  visit(ast.body);
  return found;
}

function makeRewardsSummary(authenticated: boolean): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: authenticated,
    authenticated,
    account: authenticated
      ? {
          rankTier: 'gold',
          level: 14,
          trustXp: 4280,
          nextLevelXp: 5000,
          energyCurrent: 14,
          energyMax: 20,
          energyResetsAtUtc: '00:00',
          rateAvailable: 320,
          rateLocked: 20,
          rateTotal: 340,
        }
      : null,
    epoch: {
      epochNumber: 49,
      poolRate: 50000,
      status: 'open',
      startsAt: null,
      endsAt: null,
      fixedCap: true,
    },
    quests: getDefaultQuestCatalog(),
    ledger: authenticated
      ? [
          {
            id: 'led-4813-1',
            createdAt: '2026-12-10T02:15:00.000Z',
            description: 'Super Upvote from @minh.khoa',
            entryType: 'super_upvote',
            deltaRate: 4.75,
            balanceAfter: 340,
          },
        ]
      : [],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

class FakeElement {
  tagName: string;
  attributes = new Map<string, string>();
  value = '';
  textContent = '';
  checked = false;
  disabled = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selectionDirection: 'forward' | 'backward' | 'none' | null = null;
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  isConnected = true;
  focused = false;
  clicks = 0;
  submitted = 0;
  dispatchedEvents: string[] = [];
  listeners = new Map<string, Set<EventListener>>();

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attributes.set(k, v);
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const child of this.children) {
      if (child.contains(other)) return true;
    }
    return false;
  }

  matchesSelector(selector: string): boolean {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      const tokens = part.split(/\s+/).filter(Boolean);
      const last = tokens[tokens.length - 1]!;
      if (!this.matchesSimple(last)) continue;
      if (tokens.length === 1) return true;
      let ancestor = this.parentElement;
      let idx = tokens.length - 2;
      while (ancestor && idx >= 0) {
        if (ancestor.matchesSimple(tokens[idx]!)) {
          idx -= 1;
        }
        ancestor = ancestor.parentElement;
      }
      if (idx < 0) return true;
    }
    return false;
  }

  private matchesSimple(sel: string): boolean {
    if (sel.startsWith('#')) {
      return this.attributes.get('id') === sel.slice(1);
    }
    let remaining = sel;
    const tagMatch = remaining.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1]!.toUpperCase()) return false;
      remaining = remaining.slice(tagMatch[0].length);
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:([$^]?)=["']([^"']*)["'])?\]/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(remaining)) !== null) {
      const attrName = m[1]!;
      const op = m[2];
      const expected = m[3];
      const actual = this.attributes.get(attrName);
      if (actual === undefined) return false;
      if (expected !== undefined) {
        if (op === '$') {
          if (!actual.endsWith(expected)) return false;
        } else if (op === '^') {
          if (!actual.startsWith(expected)) return false;
        } else if (actual !== expected) {
          return false;
        }
      }
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    if (this.matchesSelector(selector)) return this;
    let cur: FakeElement | null = this.parentElement;
    while (cur) {
      if (cur.matchesSelector(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.matchesSelector(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: {
    type: string;
    target?: unknown;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    button?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    relatedTarget?: unknown;
    clipboardData?: { getData: (t: string) => string };
  }): boolean {
    this.dispatchedEvents.push(event.type);
    const set = this.listeners.get(event.type);
    if (set) {
      for (const fn of [...set]) {
        fn(event as unknown as Event);
      }
    }
    return true;
  }

  click(): void {
    this.clicks += 1;
    if (this.attributes.get('type') === 'checkbox') {
      this.checked = !this.checked;
    }
  }

  requestSubmit(): void {
    this.submitted += 1;
  }

  focus(): void {
    this.focused = true;
  }

  setSelectionRange(
    start: number,
    end: number,
    direction?: 'forward' | 'backward' | 'none'
  ): void {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = direction ?? null;
  }
}

describe('Wave 107: Lazy client islands on /contact-us and /rewards with SSR parity (DOS/Rate#4813)', () => {
  it('enforces zero static imports of HeroSearchInspector, CommunityQuarantineSubmitForm, and RewardsHubClient plus React-only wrappers and ASCII hygiene', () => {
    const contactSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/contact-us/page.tsx'),
      'utf8'
    );
    const rewardsSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/rewards/page.tsx'),
      'utf8'
    );
    const lazyQuarantineSrc = readFileSync(
      join(
        webSrcDir,
        'components/contact/LazyCommunityQuarantineSubmitForm.tsx'
      ),
      'utf8'
    );
    const lazyRewardsSrc = readFileSync(
      join(webSrcDir, 'components/rewards/LazyRewardsHubClient.tsx'),
      'utf8'
    );

    const contactStatic = collectRuntimeImports(contactSrc)
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);
    assert.equal(
      contactStatic.includes('@/components/home/HeroSearchInspector'),
      false,
      'contact-us/page.tsx must not statically import HeroSearchInspector'
    );
    assert.equal(
      contactStatic.includes(
        '@/components/contact/CommunityQuarantineSubmitForm'
      ),
      false,
      'contact-us/page.tsx must not statically import CommunityQuarantineSubmitForm'
    );
    assert.ok(
      contactStatic.includes('@/components/home/LazyHeroSearchInspector'),
      'contact-us/page.tsx must import LazyHeroSearchInspector'
    );
    assert.ok(
      contactStatic.includes('@/components/home/HeroSearchSsrFacade'),
      'contact-us/page.tsx must import HeroSearchSsrFacade'
    );
    assert.ok(
      contactStatic.includes(
        '@/components/contact/LazyCommunityQuarantineSubmitForm'
      ),
      'contact-us/page.tsx must import LazyCommunityQuarantineSubmitForm'
    );

    const rewardsStatic = collectRuntimeImports(rewardsSrc)
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);
    assert.equal(
      rewardsStatic.includes('@/components/rewards/RewardsHubClient'),
      false,
      'rewards/page.tsx must not statically import RewardsHubClient'
    );
    assert.ok(
      rewardsStatic.includes('@/components/rewards/LazyRewardsHubClient'),
      'rewards/page.tsx must import LazyRewardsHubClient'
    );

    const lazyQuarantineImports = collectRuntimeImports(lazyQuarantineSrc);
    assert.deepEqual(
      lazyQuarantineImports.filter((i) => !i.isDynamic).map((i) => i.specifier),
      ['react'],
      'LazyCommunityQuarantineSubmitForm.tsx must have React-only static runtime imports'
    );
    assert.deepEqual(
      lazyQuarantineImports.filter((i) => i.isDynamic).map((i) => i.specifier),
      ['./CommunityQuarantineSubmitForm'],
      'LazyCommunityQuarantineSubmitForm.tsx must dynamically import CommunityQuarantineSubmitForm'
    );

    const lazyRewardsImports = collectRuntimeImports(lazyRewardsSrc);
    assert.deepEqual(
      lazyRewardsImports.filter((i) => !i.isDynamic).map((i) => i.specifier),
      ['react'],
      'LazyRewardsHubClient.tsx must have React-only static runtime imports'
    );
    assert.deepEqual(
      lazyRewardsImports.filter((i) => i.isDynamic).map((i) => i.specifier),
      ['./RewardsHubClient'],
      'LazyRewardsHubClient.tsx must dynamically import RewardsHubClient'
    );

    const selfSrc = readFileSync(testFilePath, 'utf8');
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    for (const [label, src] of [
      ['contact-us/page.tsx', contactSrc],
      ['rewards/page.tsx', rewardsSrc],
      ['LazyCommunityQuarantineSubmitForm.tsx', lazyQuarantineSrc],
      ['LazyRewardsHubClient.tsx', lazyRewardsSrc],
      ['contact-rewards-lazy-islands.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        /\d\/10\b/.test(src),
        false,
        `${label} must not contain /10 ratings`
      );
      assert.equal(
        forbiddenBrandRe.test(src),
        false,
        `${label} must not reference legacy developer brand name`
      );
    }
  });

  it('preserves 100% SSR facade parity on /contact-us and /rewards across vi and en (anonymous and authenticated ledger)', async () => {
    let activeLocale: Locale = 'vi';
    let mockRewardsSummary: RewardsHubSummary = makeRewardsSummary(false);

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
              typeof prop === 'string' ? prop : undefined,
          }
        );
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: (loc: string) => {
            activeLocale = loc === 'en' ? 'en' : 'vi';
          },
          getTranslations: async (opts?: {
            locale?: string;
            namespace?: string;
          }) => {
            const safeLocale: Locale =
              (opts?.locale ?? activeLocale) === 'en' ? 'en' : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
              namespace: opts?.namespace as never,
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
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement(
              IntlProvider,
              {
                locale: activeLocale,
                timeZone: 'Asia/Ho_Chi_Minh',
                messages: MESSAGES_BY_LOCALE[activeLocale],
              },
              children
            ),
        };
      }
      if (req === '@/components/seo/StaticPageJsonLd') {
        return { __esModule: true, default: () => null };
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
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => [],
          getCachedMerchantsList: async () => [],
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/rewards-hub') {
        return {
          getRewardsHubSummary: async () => mockRewardsSummary,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const loadPageModule = (specifier: string) =>
        import(`${specifier}?test4813=1`) as Promise<{
          default: (p: {
            params: Promise<{ locale: string }>;
          }) => Promise<React.ReactElement>;
        }>;
      const [contactMod, rewardsMod] = await Promise.all([
        loadPageModule('../contact-us/page'),
        loadPageModule('../rewards/page'),
      ]);

      for (const locale of LOCALES) {
        activeLocale = locale;
        const navHome = (
          MESSAGES_BY_LOCALE[locale].rate as { nav: { home: string } }
        ).nav.home;
        const expectedBreadcrumbAria =
          locale === 'vi' ? 'Đường dẫn' : 'Breadcrumb';

        // 1. /contact-us SSR facades match live components
        const contactHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            await contactMod.default({ params: Promise.resolve({ locale }) })
          )
        );
        assert.ok(
          contactHtml.includes('data-lazy-section="hero-search-inspector"'),
          `[${locale}] /contact-us must wrap hero search in LazyHeroSearchInspector`
        );
        assert.ok(
          contactHtml.includes('data-hero-search-ssr-facade="true"'),
          `[${locale}] /contact-us must render HeroSearchSsrFacade on SSR`
        );
        assert.ok(
          contactHtml.includes(
            'data-lazy-section="community-quarantine-submit-form"'
          ),
          `[${locale}] /contact-us must wrap quarantine form in LazyCommunityQuarantineSubmitForm`
        );
        assert.ok(
          contactHtml.includes('data-quarantine-facade-form="true"'),
          `[${locale}] /contact-us must render quarantine SSR facade form`
        );

        const liveQuarantineHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                timeZone: 'Asia/Ho_Chi_Minh',
                messages: pickClientMessages(
                  MESSAGES_BY_LOCALE[locale],
                  'contact'
                ),
              },
              React.createElement(CommunityQuarantineSubmitForm)
            )
          )
        );

        const staticMsgs = MESSAGES_BY_LOCALE[locale].staticPages as Record<
          string,
          string
        >;
        for (const requiredText of [
          staticMsgs.quarantineBadge!,
          staticMsgs.quarantineTitle!,
          staticMsgs.quarantineSubtitle!,
          staticMsgs.quarantineOpenInspectBtn!,
          staticMsgs.quarantineUrlLabel!,
          staticMsgs.quarantineTitleLabel!,
          staticMsgs.quarantineCurrentPriceLabel!,
          staticMsgs.quarantineOriginalPriceLabel!,
          staticMsgs.quarantineSkuLabel!,
          staticMsgs.quarantineConsentStrong!,
          staticMsgs.quarantineSubmitBtn!,
        ]) {
          const escaped = requiredText.replace(/&/g, '&amp;');
          assert.ok(
            contactHtml.includes(escaped) &&
              liveQuarantineHtml.includes(escaped),
            `[${locale}] /contact-us SSR facade and live form must both render "${requiredText}"`
          );
        }
        assert.ok(
          contactHtml.includes('id="community-quarantine-consent"'),
          `[${locale}] /contact-us SSR facade must preserve #community-quarantine-consent`
        );
        assert.ok(
          contactHtml.includes('role="status"'),
          `[${locale}] /contact-us SSR facade must preserve role="status"`
        );
        assert.ok(
          contactHtml.includes('href="/inspect?q="'),
          `[${locale}] /contact-us SSR facade must preserve /inspect?q= CTA`
        );
        const submitBtnMatch = contactHtml.match(
          /<button\b[^>]*data-quarantine-submit="true"[^>]*>/
        );
        assert.ok(
          submitBtnMatch &&
            submitBtnMatch[0].includes('min-h-[44px]') &&
            submitBtnMatch[0].includes('sm:min-h-10'),
          `[${locale}] /contact-us SSR facade submit button must keep 44px mobile touch target`
        );

        // 2. /rewards SSR facade parity across anonymous and authenticated ledger states
        for (const authenticated of [false, true] as const) {
          mockRewardsSummary = makeRewardsSummary(authenticated);
          const rewardsSsrHtml = renderToStaticMarkup(
            await rewardsMod.default({ params: Promise.resolve({ locale }) })
          );
          const rewardsLiveHtml = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              React.createElement(
                IntlProvider,
                {
                  locale,
                  timeZone: 'Asia/Ho_Chi_Minh',
                  messages: pickClientMessages(
                    MESSAGES_BY_LOCALE[locale],
                    'rewards'
                  ),
                },
                React.createElement(RewardsHubClient, {
                  initialSummary: mockRewardsSummary,
                  locale,
                  homeLabel: navHome,
                })
              )
            )
          );

          assert.ok(
            rewardsSsrHtml.includes('data-lazy-section="rewards-hub"'),
            `[${locale} auth=${authenticated}] /rewards must wrap content in LazyRewardsHubClient`
          );

          for (const [label, html] of [
            ['SSR facade', rewardsSsrHtml],
            ['Live client', rewardsLiveHtml],
          ] as const) {
            const navMatch = html.match(
              /<nav\b[^>]*data-testid="breadcrumb"[^>]*>[\s\S]*?<\/nav>/
            );
            assert.ok(
              navMatch,
              `[${locale} auth=${authenticated}] ${label} must render <nav data-testid="breadcrumb">`
            );
            assert.ok(
              navMatch[0].includes(`aria-label="${expectedBreadcrumbAria}"`),
              `[${locale} auth=${authenticated}] ${label} breadcrumb aria-label mismatch`
            );
            assert.ok(
              navMatch[0].includes('href="/"') &&
                navMatch[0].includes(`>${navHome}<`) &&
                navMatch[0].includes('aria-current="page"'),
              `[${locale} auth=${authenticated}] ${label} breadcrumb links mismatch`
            );
            assert.match(
              html,
              /<h1\b[^>]*class="[^"]*\bpageTitle\b[^"]*"[^>]*>/,
              `[${locale} auth=${authenticated}] ${label} must render <h1>`
            );
            assert.ok(
              html.includes('data-speakable="rewards-subtitle"'),
              `[${locale} auth=${authenticated}] ${label} must render [data-speakable="rewards-subtitle"]`
            );
            assert.ok(
              html.includes('role="progressbar"'),
              `[${locale} auth=${authenticated}] ${label} must render quest progressbars`
            );

            if (authenticated) {
              assert.match(
                html,
                /<caption[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>[\s\S]*?<\/caption>/,
                `[${locale}] ${label} authenticated ledger must render sr-only <caption>`
              );
              const thScopes = [
                ...html.matchAll(/<th\b[^>]*\bscope="col"[^>]*>/g),
              ];
              assert.equal(
                thScopes.length,
                4,
                `[${locale}] ${label} authenticated ledger must render 4 scope="col" headers`
              );
              assert.ok(
                html.includes('Super Upvote from @minh.khoa'),
                `[${locale}] ${label} authenticated ledger must render entries`
              );
            } else {
              assert.ok(
                html.includes('href="/login"'),
                `[${locale}] ${label} anonymous state must render /login CTA`
              );
            }
          }
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('captures quarantine facade interactions, skips navigation links, and replays entered fields, consent, submit, and focus', async () => {
    const container = new FakeElement('div', {
      'data-lazy-section': 'community-quarantine-submit-form',
    });
    const inspectLink = container.appendChild(
      new FakeElement('a', {
        href: '/inspect?q=',
        'data-quarantine-inspect-link': 'true',
      })
    );
    const form = container.appendChild(
      new FakeElement('form', { 'data-quarantine-facade-form': 'true' })
    );
    const urlInput = form.appendChild(
      new FakeElement('input', {
        id: 'community-quarantine-url',
        type: 'url',
        'data-quarantine-field': 'url',
      })
    );
    const titleInput = form.appendChild(
      new FakeElement('input', {
        id: 'community-quarantine-title',
        type: 'text',
        'data-quarantine-field': 'title',
      })
    );
    const priceInput = form.appendChild(
      new FakeElement('input', {
        id: 'community-quarantine-current-price',
        type: 'number',
        'data-quarantine-field': 'currentPrice',
      })
    );
    const consentInput = form.appendChild(
      new FakeElement('input', {
        id: 'community-quarantine-consent',
        type: 'checkbox',
        'data-quarantine-field': 'consent',
      })
    );
    const consentLabel = form.appendChild(
      new FakeElement('label', { for: 'community-quarantine-consent' })
    );
    const consentStrong = consentLabel.appendChild(new FakeElement('strong'));
    const submitBtn = form.appendChild(
      new FakeElement('button', {
        type: 'submit',
        'data-quarantine-submit': 'true',
      })
    );
    const statusRegion = form.appendChild(
      new FakeElement('div', { role: 'status' })
    );

    assert.equal(
      detectQuarantineFacadeField(inspectLink as unknown as EventTarget),
      null,
      'Navigation links must never trigger quarantine form hydration'
    );
    assert.equal(
      detectQuarantineFacadeField(urlInput as unknown as EventTarget),
      'url'
    );
    assert.equal(
      detectQuarantineFacadeField(consentInput as unknown as EventTarget),
      'consent'
    );
    assert.equal(
      detectQuarantineFacadeField(submitBtn as unknown as EventTarget),
      'submit'
    );

    const pending = createEmptyPendingQuarantineInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];
    const composingStates: boolean[] = [];

    const stop = observeQuarantineFacadeInteraction(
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
        onComposingChange: (active) => {
          composingStates.push(active);
        },
      }
    );

    // Clicking /inspect?q= link when URL is empty must not preload, mount, or stopPropagation,
    // while pointerdown still guards the link tap against an in-flight chunk swap.
    let emptyLinkStopped = false;
    container.dispatchEvent({ type: 'pointerover', target: inspectLink });
    container.dispatchEvent({
      type: 'pointerdown',
      target: inspectLink,
      button: 0,
    });
    assert.deepEqual(pointerStates, [true]);
    container.dispatchEvent({
      type: 'click',
      target: inspectLink,
      button: 0,
      stopPropagation: () => {
        emptyLinkStopped = true;
      },
    });
    assert.deepEqual(pointerStates, [true, false]);
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);
    assert.equal(emptyLinkStopped, false);
    assert.equal(inspectLink.getAttribute('href'), '/inspect?q=');

    // Pasting into a focused empty input (selectionStart === 0) must survive an
    // immediate pre-mutation snapshot (both text and paste caret) AND sync the
    // price-history link href immediately.
    urlInput.selectionStart = 0;
    urlInput.selectionEnd = 0;
    container.dispatchEvent({
      type: 'paste',
      target: urlInput,
      clipboardData: {
        getData: () => 'https://shopee.vn/product/1/2',
      },
    });
    assert.equal(pending.url, 'https://shopee.vn/product/1/2');
    assert.equal(pending.selectionStart, 29);
    assert.equal(pending.selectionEnd, 29);
    assert.equal(
      inspectLink.getAttribute('href'),
      buildQuarantineFacadeInspectHref('https://shopee.vn/product/1/2')
    );
    let populatedLinkStopped = false;
    container.dispatchEvent({
      type: 'click',
      target: inspectLink,
      button: 0,
      stopPropagation: () => {
        populatedLinkStopped = true;
      },
    });
    assert.equal(
      populatedLinkStopped,
      true,
      'Primary click on synced /inspect?q=... link must stop propagation so stale IntentLink href does not hijack navigation'
    );
    let modifiedLinkStopped = false;
    container.dispatchEvent({
      type: 'click',
      target: inspectLink,
      button: 0,
      metaKey: true,
      stopPropagation: () => {
        modifiedLinkStopped = true;
      },
    });
    assert.equal(
      modifiedLinkStopped,
      false,
      'Modified (Cmd/Ctrl) click on synced link must not stopPropagation'
    );
    snapshotQuarantineFacadeValues(
      container as unknown as HTMLElement,
      pending,
      urlInput as unknown as Element
    );
    assert.equal(
      pending.url,
      'https://shopee.vn/product/1/2',
      'Snapshot while input.value is still empty must not clobber pasted text'
    );
    assert.equal(
      pending.selectionStart,
      29,
      'Snapshot while input.value is still empty must not clobber paste caret'
    );
    assert.equal(pending.selectionEnd, 29);

    // Clearing the URL input back to empty resets inspectLink href to /inspect?q=.
    urlInput.value = '';
    container.dispatchEvent({ type: 'input', target: urlInput });
    assert.equal(inspectLink.getAttribute('href'), '/inspect?q=');

    // Clicking submit button while form is incomplete must NOT preventDefault or
    // queue pending.submitForm; native constraint validation must run first.
    let unvalidatedClickPrevented = false;
    container.dispatchEvent({
      type: 'click',
      target: submitBtn,
      preventDefault: () => {
        unvalidatedClickPrevented = true;
      },
    });
    assert.equal(
      unvalidatedClickPrevented,
      false,
      'Submit button click must not preventDefault before native HTML5 constraint validation'
    );
    assert.equal(
      pending.submitForm,
      false,
      'Incomplete submit button click must not queue pending.submitForm'
    );

    // Direct submit event on an invalid form also keeps pending.submitForm false.
    let invalidSubmitPrevented = false;
    container.dispatchEvent({
      type: 'submit',
      target: form,
      preventDefault: () => {
        invalidSubmitPrevented = true;
      },
    });
    assert.equal(invalidSubmitPrevented, true);
    assert.equal(
      pending.submitForm,
      false,
      'Invalid form submit must not queue automatic submission'
    );

    // IME composition (Vietnamese Telex/VNI) defers facade swap until compositionend.
    container.dispatchEvent({ type: 'compositionstart', target: titleInput });
    assert.deepEqual(composingStates, [true]);
    titleInput.value = 'Điện thoại iPhone 16';
    container.dispatchEvent({ type: 'compositionend', target: titleInput });
    assert.equal(pending.title, 'Điện thoại iPhone 16');
    assert.deepEqual(
      composingStates,
      [true],
      'Composing state stays active through compositionend tick so trailing input commits first'
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(composingStates, [true, false]);

    // Clicking the consent <label> must defer mount until the input toggles.
    const mountsBeforeLabelClick = mounts;
    container.dispatchEvent({ type: 'pointerdown', target: consentStrong });
    container.dispatchEvent({ type: 'click', target: consentStrong });
    assert.equal(
      mounts,
      mountsBeforeLabelClick,
      'Consent label click must wait for the synthetic checkbox click/change'
    );
    consentInput.checked = true;
    container.dispatchEvent({ type: 'click', target: consentInput });
    assert.equal(pending.consentGranted, true);
    assert.ok(mounts > mountsBeforeLabelClick);

    // Chromium unmount focusout (relatedTarget=null) must NOT clear focusField
    // synchronously; real background blur clears after a macrotask tick.
    pending.focusField = 'url';
    container.dispatchEvent({
      type: 'focusout',
      target: urlInput,
      relatedTarget: null,
    });
    assert.equal(
      pending.focusField,
      'url',
      'Null-relatedTarget focusout must not synchronously wipe focusField during swap'
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      pending.focusField,
      null,
      'Real background blur must clear focusField after macrotask'
    );

    // Explicit focusout to an element outside the container clears immediately.
    const outsideEl = new FakeElement('button');
    pending.focusField = 'url';
    container.dispatchEvent({
      type: 'focusout',
      target: urlInput,
      relatedTarget: outsideEl,
    });
    assert.equal(pending.focusField, null);

    // Typing, checking consent, and submitting captures all values cleanly.
    const pointerStatesBeforeInput = pointerStates.length;
    container.dispatchEvent({ type: 'pointerdown', target: urlInput });
    assert.equal(pointerStates[pointerStatesBeforeInput], true);
    assert.ok(preloads >= 1);

    urlInput.value = 'https://cellphones.com.vn/iphone-16.html';
    urlInput.selectionStart = 12;
    urlInput.selectionEnd = 12;
    container.dispatchEvent({ type: 'input', target: urlInput });
    assert.equal(
      inspectLink.getAttribute('href'),
      '/inspect?q=https%3A%2F%2Fcellphones.com.vn%2Fiphone-16.html'
    );

    // Sanitized sync helper strips control characters and lone surrogates.
    assert.equal(
      syncQuarantineFacadeInspectLink(
        container as unknown as HTMLElement,
        '  https://shopee.vn/item\u0007  '
      ),
      '/inspect?q=https%3A%2F%2Fshopee.vn%2Fitem'
    );

    titleInput.value = 'Apple iPhone 16 Pro 256GB';
    container.dispatchEvent({ type: 'input', target: titleInput });

    priceInput.value = '28990000';
    container.dispatchEvent({ type: 'input', target: priceInput });

    consentInput.checked = true;
    container.dispatchEvent({ type: 'change', target: consentInput });

    let prevented = false;
    container.dispatchEvent({
      type: 'submit',
      target: form,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(pending.url, 'https://cellphones.com.vn/iphone-16.html');
    assert.equal(pending.title, 'Apple iPhone 16 Pro 256GB');
    assert.equal(pending.currentPrice, '28990000');
    assert.equal(pending.consentGranted, true);
    assert.equal(pending.submitForm, true);
    assert.ok(mounts >= 1);

    // Any field edit after queueing submitForm must invalidate pending.submitForm.
    titleInput.value = 'Apple iPhone 16 Pro 512GB';
    container.dispatchEvent({ type: 'input', target: titleInput });
    assert.equal(
      pending.submitForm,
      false,
      'Editing a field after submit must invalidate queued submitForm'
    );

    // Restore title and re-submit validly for downstream replay assertions.
    titleInput.value = 'Apple iPhone 16 Pro 256GB';
    container.dispatchEvent({ type: 'input', target: titleInput });
    container.dispatchEvent({
      type: 'submit',
      target: form,
      preventDefault: () => {},
    });
    assert.equal(pending.submitForm, true);

    // Simulate Chromium unmount focusout(null) right before observer cleanup:
    // stop() must cancel the deferred clear so focusField survives the swap!
    pending.focusField = 'url';
    container.dispatchEvent({
      type: 'focusout',
      target: urlInput,
      relatedTarget: null,
    });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      pending.focusField,
      'url',
      'Observer cleanup must preserve focusField across Chromium unmount focusout(null)'
    );

    // Chunk load failure after submit must clear submitForm and announce retry.
    const failedPending = createEmptyPendingQuarantineInteraction();
    failedPending.submitForm = true;
    handleQuarantineLoadFailure(
      container as unknown as HTMLElement,
      failedPending,
      'Could not send right now. Please try again later.'
    );
    assert.equal(failedPending.submitForm, false);
    assert.equal(
      statusRegion.textContent,
      'Could not send right now. Please try again later.'
    );

    // Snapshot directly from facade DOM catches untouched-event autofill edits
    // AND live caret/selection moves (e.g. ArrowLeft / Home / mouse drag).
    titleInput.selectionStart = 2;
    titleInput.selectionEnd = 9;
    titleInput.selectionDirection = 'backward';
    const snapshotTarget = createEmptyPendingQuarantineInteraction();
    assert.equal(
      snapshotQuarantineFacadeValues(
        container as unknown as HTMLElement,
        snapshotTarget,
        titleInput as unknown as Element
      ),
      true
    );
    assert.equal(snapshotTarget.title, 'Apple iPhone 16 Pro 256GB');
    assert.equal(snapshotTarget.consentGranted, true);
    assert.equal(snapshotTarget.selectionField, 'title');
    assert.equal(snapshotTarget.selectionStart, 2);
    assert.equal(snapshotTarget.selectionEnd, 9);
    assert.equal(snapshotTarget.selectionDirection, 'backward');

    // Replay onto newly committed live CommunityQuarantineSubmitForm DOM.
    const liveContainer = new FakeElement('div');
    const liveForm = liveContainer.appendChild(new FakeElement('form'));
    const liveUrl = liveForm.appendChild(
      new FakeElement('input', { id: ':r1:-url', type: 'url' })
    );
    const liveTitle = liveForm.appendChild(
      new FakeElement('input', { id: ':r1:-title', type: 'text' })
    );
    const livePrice = liveForm.appendChild(
      new FakeElement('input', { id: ':r1:-current-price', type: 'number' })
    );
    const liveConsent = liveForm.appendChild(
      new FakeElement('input', {
        id: 'community-quarantine-consent',
        type: 'checkbox',
      })
    );
    const liveSubmit = liveForm.appendChild(
      new FakeElement('button', { type: 'submit' })
    );

    const cancelReplay = replayPendingQuarantineInteraction(
      liveContainer as unknown as HTMLElement,
      pending
    );
    assert.equal(liveUrl.value, 'https://cellphones.com.vn/iphone-16.html');
    assert.equal(liveTitle.value, 'Apple iPhone 16 Pro 256GB');
    assert.equal(livePrice.value, '28990000');
    assert.equal(liveConsent.checked, true);
    assert.equal(liveConsent.clicks, 1);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(liveSubmit.clicks, 1);
    cancelReplay();
  });

  it('protects rewards pointer taps, restores focused links, mounts on beforeprint, and preserves SSR fallback inside error boundaries', () => {
    const container = new FakeElement('div');
    const facadeHomeLink = container.appendChild(
      new FakeElement('a', { href: '/' })
    );
    const facadeReqLink1 = container.appendChild(
      new FakeElement('a', { href: '/requests' })
    );
    const facadeReqLink2 = container.appendChild(
      new FakeElement('a', { href: '/requests' })
    );
    assert.ok(facadeHomeLink && facadeReqLink1);

    // Capture keyboard focus on the second /requests link before swap and
    // restore it to the matching live link when focus falls back to null/body.
    const focusSnap = captureRewardsFocusedLink(
      container as unknown as HTMLElement,
      facadeReqLink2 as unknown as Element
    );
    assert.deepEqual(focusSnap, { href: '/requests', index: 1 });

    const liveRewardsContainer = new FakeElement('div');
    liveRewardsContainer.appendChild(new FakeElement('a', { href: '/' }));
    const liveReqLink1 = liveRewardsContainer.appendChild(
      new FakeElement('a', { href: '/requests' })
    );
    const liveReqLink2 = liveRewardsContainer.appendChild(
      new FakeElement('a', { href: '/requests' })
    );
    // If keyboard focus moved to an external connected header/footer control
    // before the rewards chunk committed, do NOT steal focus back into the hub.
    const externalHeaderLink = new FakeElement('a', { href: '/deals' });
    assert.equal(
      restoreRewardsFocusedLink(
        liveRewardsContainer as unknown as HTMLElement,
        focusSnap,
        externalHeaderLink as unknown as Element
      ),
      false,
      'Must not steal focus from a connected external header/footer control'
    );
    assert.equal(liveReqLink2.focused, false);

    // Restore focus when activeElement fell back to null (or disconnected node).
    assert.equal(
      restoreRewardsFocusedLink(
        liveRewardsContainer as unknown as HTMLElement,
        focusSnap,
        null
      ),
      true
    );
    assert.equal(liveReqLink1.focused, false);
    assert.equal(liveReqLink2.focused, true);

    const disconnectedEl = new FakeElement('a', { href: '/requests' });
    disconnectedEl.isConnected = false;
    liveReqLink2.focused = false;
    assert.equal(
      restoreRewardsFocusedLink(
        liveRewardsContainer as unknown as HTMLElement,
        focusSnap,
        disconnectedEl as unknown as Element
      ),
      true,
      'Must restore focus when activeElement is disconnected'
    );
    assert.equal(liveReqLink2.focused, true);

    // 1. Rewards pointer guard ignores secondary/context-menu buttons and
    // clears active pointer lock on window blur and document visibilitychange.
    const windowListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    const fakeWindow = {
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
      dispatch: (type: string) => {
        for (const fn of [...(windowListeners.get(type) ?? [])]) {
          fn({ type } as Event);
        }
      },
    };
    const fakeDocument = {
      visibilityState: 'visible' as 'visible' | 'hidden',
      hidden: false,
      addEventListener: (type: string, fn: EventListener) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        docListeners.get(type)?.delete(fn);
      },
      dispatch: (type: string) => {
        for (const fn of [...(docListeners.get(type) ?? [])]) {
          fn({ type } as Event);
        }
      },
    };
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = fakeWindow;
    (globalThis as { document?: unknown }).document = fakeDocument;
    try {
      const states: boolean[] = [];
      const stopGuard = observeRewardsPointerGuard(
        container as unknown as HTMLElement,
        (active) => states.push(active)
      );

      // Right-click (button 2) and auxiliary buttons (button 3) must be ignored.
      container.dispatchEvent({
        type: 'pointerdown',
        target: container,
        button: 2,
      });
      container.dispatchEvent({
        type: 'pointerdown',
        target: container,
        button: 3,
      });
      assert.deepEqual(
        states,
        [],
        'Secondary/context-menu pointer buttons must not defer mount'
      );

      // Primary button (0) activates guard; window blur immediately releases it.
      container.dispatchEvent({
        type: 'pointerdown',
        target: container,
        button: 0,
      });
      assert.deepEqual(states, [true]);
      fakeWindow.dispatch('blur');
      assert.deepEqual(
        states,
        [true, false],
        'window blur must release pointerDownActive so mount is never stuck'
      );

      // Middle button (1) activates guard; visible visibilitychange keeps it,
      // while hidden visibilitychange releases it.
      container.dispatchEvent({
        type: 'pointerdown',
        target: container,
        button: 1,
      });
      assert.deepEqual(states, [true, false, true]);
      fakeDocument.visibilityState = 'visible';
      fakeDocument.hidden = false;
      fakeDocument.dispatch('visibilitychange');
      assert.deepEqual(states, [true, false, true]);
      fakeDocument.visibilityState = 'hidden';
      fakeDocument.hidden = true;
      fakeDocument.dispatch('visibilitychange');
      assert.deepEqual(
        states,
        [true, false, true, false],
        'document visibilitychange (hidden) must release pointerDownActive'
      );

      // Undefined button (synthetic touch/fallback) still activates and cleans up.
      container.dispatchEvent({ type: 'pointerdown', target: container });
      assert.deepEqual(states, [true, false, true, false, true]);
      stopGuard();
      assert.deepEqual(states, [true, false, true, false, true, false]);
      assert.equal(windowListeners.get('blur')?.size ?? 0, 0);
      assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }

    // observeBeforePrintMount returns a clean no-op when window is undefined.
    const stopPrint = observeBeforePrintMount(() => {});
    assert.equal(typeof stopPrint, 'function');
    stopPrint();

    // Error boundaries fall back to the SSR facade cleanly.
    const qBoundary = new QuarantineFormErrorBoundary({
      fallback: React.createElement('div', { 'data-fallback': 'quarantine' }),
      children: React.createElement('div', { 'data-live': 'quarantine' }),
    });
    qBoundary.state = QuarantineFormErrorBoundary.getDerivedStateFromError();
    assert.equal(
      renderToStaticMarkup(qBoundary.render() as React.ReactElement),
      '<div data-fallback="quarantine"></div>'
    );

    const rBoundary = new RewardsHubErrorBoundary({
      fallback: React.createElement('div', { 'data-fallback': 'rewards' }),
      children: React.createElement('div', { 'data-live': 'rewards' }),
    });
    rBoundary.state = RewardsHubErrorBoundary.getDerivedStateFromError();
    assert.equal(
      renderToStaticMarkup(rBoundary.render() as React.ReactElement),
      '<div data-fallback="rewards"></div>'
    );
  });

  it('restores quarantine caret/selection after React 19 controlled input commit and preserves Shift+Tab focus on the inspection link (DOS/Rate#4826)', async () => {
    const fakeBody = new FakeElement('body');
    const fakeHtml = new FakeElement('html');
    const fakeDoc: {
      activeElement: unknown;
      body: FakeElement;
      documentElement: FakeElement;
    } = {
      activeElement: fakeBody,
      body: fakeBody,
      documentElement: fakeHtml,
    };
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = fakeDoc;

    try {
      // A. Post-commit caret/selection restoration against a simulated React 19
      // controlled input whose value commits asynchronously after the input event.
      const liveContainer = new FakeElement('div');
      const liveForm = liveContainer.appendChild(new FakeElement('form'));
      const liveTitle = liveForm.appendChild(
        new FakeElement('input', { id: ':r2:-title', type: 'text' })
      );
      const selectionCalls: Array<{
        valueAtCall: string;
        start: number;
        end: number;
        dir: string | undefined;
      }> = [];
      const origSetSelectionRange = liveTitle.setSelectionRange.bind(liveTitle);
      liveTitle.setSelectionRange = (start, end, dir) => {
        selectionCalls.push({
          valueAtCall: liveTitle.value,
          start,
          end,
          dir,
        });
        origSetSelectionRange(start, end, dir);
      };
      const origFocus = liveTitle.focus.bind(liveTitle);
      liveTitle.focus = () => {
        origFocus();
        fakeDoc.activeElement = liveTitle;
      };
      // Model React 19 controlled input: pre-commit value stays empty until the
      // microtask state commit writes the controlled value and moves caret to end.
      liveTitle.addEventListener('input', () => {
        const nextVal = liveTitle.value;
        liveTitle.value = '';
        queueMicrotask(() => {
          liveTitle.value = nextVal;
          liveTitle.selectionStart = nextVal.length;
          liveTitle.selectionEnd = nextVal.length;
          liveTitle.selectionDirection = 'forward';
        });
      });

      const pendingCaret = createEmptyPendingQuarantineInteraction();
      pendingCaret.title = 'Apple iPhone 16 Pro';
      pendingCaret.focusField = 'title';
      pendingCaret.selectionField = 'title';
      pendingCaret.selectionStart = 2;
      pendingCaret.selectionEnd = 9;
      pendingCaret.selectionDirection = 'backward';

      const cancelCaret = replayPendingQuarantineInteraction(
        liveContainer as unknown as HTMLElement,
        pendingCaret
      );
      assert.equal(liveTitle.focused, true);
      assert.equal(
        selectionCalls.length,
        0,
        'Selection must not run synchronously against an empty pre-commit controlled input'
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveTitle.value, 'Apple iPhone 16 Pro');
      assert.equal(selectionCalls.length, 1);
      assert.deepEqual(selectionCalls[0], {
        valueAtCall: 'Apple iPhone 16 Pro',
        start: 2,
        end: 9,
        dir: 'backward',
      });
      assert.equal(liveTitle.selectionStart, 2);
      assert.equal(liveTitle.selectionEnd, 9);
      assert.equal(liveTitle.selectionDirection, 'backward');
      cancelCaret();

      // If the user already typed after focus before the post-commit timer fires,
      // selection restoration must not clobber the user's new caret position.
      fakeDoc.activeElement = fakeBody;
      const liveContainerEdited = new FakeElement('div');
      const liveFormEdited = liveContainerEdited.appendChild(
        new FakeElement('form')
      );
      const liveTitleEdited = liveFormEdited.appendChild(
        new FakeElement('input', { id: ':r3:-title', type: 'text' })
      );
      liveTitleEdited.focus = () => {
        liveTitleEdited.focused = true;
        fakeDoc.activeElement = liveTitleEdited;
      };
      const pendingEdited = createEmptyPendingQuarantineInteraction();
      pendingEdited.title = 'Apple';
      pendingEdited.focusField = 'title';
      pendingEdited.selectionField = 'title';
      pendingEdited.selectionStart = 1;
      pendingEdited.selectionEnd = 3;
      pendingEdited.selectionDirection = 'forward';
      const cancelEdited = replayPendingQuarantineInteraction(
        liveContainerEdited as unknown as HTMLElement,
        pendingEdited
      );
      liveTitleEdited.value = 'Apple X';
      liveTitleEdited.selectionStart = 7;
      liveTitleEdited.selectionEnd = 7;
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveTitleEdited.selectionStart, 7);
      assert.equal(liveTitleEdited.selectionEnd, 7);
      cancelEdited();

      // Blur/tab-away before the post-commit timer fires must also skip
      // selection restoration so focus/selection is never touched after blur.
      fakeDoc.activeElement = fakeBody;
      const liveContainerBlurred = new FakeElement('div');
      const liveFormBlurred = liveContainerBlurred.appendChild(
        new FakeElement('form')
      );
      const liveTitleBlurred = liveFormBlurred.appendChild(
        new FakeElement('input', { id: ':r3b:-title', type: 'text' })
      );
      liveTitleBlurred.focus = () => {
        liveTitleBlurred.focused = true;
        fakeDoc.activeElement = liveTitleBlurred;
      };
      const pendingBlurred = createEmptyPendingQuarantineInteraction();
      pendingBlurred.title = 'Pixel 9 Pro';
      pendingBlurred.focusField = 'title';
      pendingBlurred.selectionField = 'title';
      pendingBlurred.selectionStart = 1;
      pendingBlurred.selectionEnd = 5;
      const cancelBlurred = replayPendingQuarantineInteraction(
        liveContainerBlurred as unknown as HTMLElement,
        pendingBlurred
      );
      fakeDoc.activeElement = fakeBody;
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveTitleBlurred.selectionStart, null);
      cancelBlurred();

      // Early unmount cleanup cancels the deferred selection restoration timer.
      fakeDoc.activeElement = fakeBody;
      const liveContainerCancelled = new FakeElement('div');
      const liveFormCancelled = liveContainerCancelled.appendChild(
        new FakeElement('form')
      );
      const liveTitleCancelled = liveFormCancelled.appendChild(
        new FakeElement('input', { id: ':r4:-title', type: 'text' })
      );
      const pendingCancelled = createEmptyPendingQuarantineInteraction();
      pendingCancelled.title = 'MacBook Pro';
      pendingCancelled.focusField = 'title';
      pendingCancelled.selectionField = 'title';
      pendingCancelled.selectionStart = 0;
      pendingCancelled.selectionEnd = 3;
      const cancelEarly = replayPendingQuarantineInteraction(
        liveContainerCancelled as unknown as HTMLElement,
        pendingCancelled
      );
      cancelEarly();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveTitleCancelled.selectionStart, null);

      // B. Shift+Tab focus preservation on [data-quarantine-inspect-link="true"]
      // without triggering hydration when focused directly (including pre-hydration catch-up).
      fakeDoc.activeElement = fakeBody;
      const facadeContainer = new FakeElement('div', {
        'data-lazy-section': 'community-quarantine-submit-form',
      });
      const facadeInspectLink = facadeContainer.appendChild(
        new FakeElement('a', {
          href: '/inspect?q=',
          'data-quarantine-inspect-link': 'true',
        })
      );
      const facadeForm = facadeContainer.appendChild(
        new FakeElement('form', { 'data-quarantine-facade-form': 'true' })
      );
      const facadeUrlInput = facadeForm.appendChild(
        new FakeElement('input', {
          id: 'community-quarantine-url',
          type: 'url',
          'data-quarantine-field': 'url',
        })
      );

      // Pre-hydration catch-up when document.activeElement is already the
      // inspection link records focusField='inspectLink' with zero hydration.
      fakeDoc.activeElement = facadeInspectLink;
      const pendingCatchUp = createEmptyPendingQuarantineInteraction();
      let catchUpMounts = 0;
      const stopCatchUp = observeQuarantineFacadeInteraction(
        facadeContainer as unknown as HTMLElement,
        {
          pending: pendingCatchUp,
          onPreload: () => {},
          onMount: () => {
            catchUpMounts += 1;
          },
        }
      );
      assert.equal(pendingCatchUp.focusField, 'inspectLink');
      assert.equal(catchUpMounts, 0);
      stopCatchUp();
      fakeDoc.activeElement = fakeBody;

      const pendingShiftTab = createEmptyPendingQuarantineInteraction();
      let preloads = 0;
      let mounts = 0;
      const stopFacade = observeQuarantineFacadeInteraction(
        facadeContainer as unknown as HTMLElement,
        {
          pending: pendingShiftTab,
          onPreload: () => {
            preloads += 1;
          },
          onMount: () => {
            mounts += 1;
          },
        }
      );

      // Direct focus on the inspection link tracks focusField without loading chunk.
      facadeContainer.dispatchEvent({
        type: 'focusin',
        target: facadeInspectLink,
      });
      assert.equal(pendingShiftTab.focusField, 'inspectLink');
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);

      // Tabbing out of the container clears focusField cleanly.
      const externalButton = new FakeElement('button');
      facadeContainer.dispatchEvent({
        type: 'focusout',
        target: facadeInspectLink,
        relatedTarget: externalButton,
      });
      assert.equal(pendingShiftTab.focusField, null);

      // Focus URL input (triggers hydration), type a URL, then Shift+Tab to the
      // inspection link before chunk resolution.
      facadeContainer.dispatchEvent({
        type: 'focusin',
        target: facadeUrlInput,
      });
      assert.equal(pendingShiftTab.focusField, 'url');
      assert.equal(mounts, 1);

      facadeUrlInput.value = 'https://shopee.vn/item-123';
      facadeContainer.dispatchEvent({
        type: 'input',
        target: facadeUrlInput,
      });
      const mountsBeforeShiftTab = mounts;

      facadeContainer.dispatchEvent({
        type: 'focusout',
        target: facadeUrlInput,
        relatedTarget: facadeInspectLink,
      });
      facadeContainer.dispatchEvent({
        type: 'focusin',
        target: facadeInspectLink,
      });
      assert.equal(pendingShiftTab.focusField, 'inspectLink');
      assert.equal(
        mounts,
        mountsBeforeShiftTab,
        'Focusing the inspection link must not trigger extra hydration calls'
      );
      assert.equal(
        facadeInspectLink.getAttribute('href'),
        buildQuarantineFacadeInspectHref('https://shopee.vn/item-123')
      );

      // Chromium unmount focusout(null) right before observer cleanup keeps
      // inspectLink as the replayable focus target.
      facadeContainer.dispatchEvent({
        type: 'focusout',
        target: facadeInspectLink,
        relatedTarget: null,
      });
      stopFacade();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(pendingShiftTab.focusField, 'inspectLink');

      // Replay onto live CommunityQuarantineSubmitForm DOM restores focus to
      // the live /inspect?q= link instead of jumping back to the URL input.
      const liveShiftTabContainer = new FakeElement('div');
      const liveInspectLink = liveShiftTabContainer.appendChild(
        new FakeElement('a', { href: '/inspect?q=' })
      );
      const liveShiftTabForm = liveShiftTabContainer.appendChild(
        new FakeElement('form')
      );
      const liveUrlInput = liveShiftTabForm.appendChild(
        new FakeElement('input', { id: ':r5:-url', type: 'url' })
      );

      fakeDoc.activeElement = fakeBody;
      const cancelShiftTab = replayPendingQuarantineInteraction(
        liveShiftTabContainer as unknown as HTMLElement,
        pendingShiftTab
      );
      assert.equal(liveUrlInput.value, 'https://shopee.vn/item-123');
      assert.equal(
        liveInspectLink.focused,
        true,
        'Replay must preserve keyboard focus on the live inspection link'
      );
      assert.equal(
        liveUrlInput.focused,
        false,
        'Replay must not jump focus back to the URL input after Shift+Tab'
      );
      cancelShiftTab();
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});
