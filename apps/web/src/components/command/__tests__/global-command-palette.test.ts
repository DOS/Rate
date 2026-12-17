import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';

import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  getCategoryRouteHref,
  type CanonicalCategorySlug,
} from '../../../lib/rate-domain-shell';
import {
  PRODUCT_MEDIA_VT_SHARE_CLASS,
  buildProductMediaViewTransitionName,
} from '../../../lib/view-transition';
import { resolveOptimisticCompareOutcome } from '../../compare/CompareQuickToggle';
import { resolveOptimisticWatchlistOutcome } from '../../watchlist/WatchlistQuickToggle';
import {
  getAssistantOpenSnapshot,
  openAssistant,
  resetAssistantStoreForTests,
} from '../../assistant/LazyAssistantHost';
import CommandPaletteHost, {
  COMMAND_PALETTE_DIALOG_ID,
  CommandPaletteTrigger,
  closeCommandPalette,
  consumeCommandPaletteReturnFocus,
  getCommandPaletteInitialQuery,
  getCommandPaletteOpenSnapshot,
  getCommandPaletteServerSnapshot,
  isCommandPaletteShortcutEvent,
  openCommandPalette,
  resetCommandPaletteStoreForTests,
  sanitizeCommandPaletteInitialQuery,
  subscribeCommandPaletteOpen,
  toggleCommandPalette,
} from '../CommandPaletteHost';
import GlobalCommandPalette, {
  buildCommandPaletteOptions,
  detectCommandPaletteRetailUrl,
  filterCommandPaletteCategories,
  parseCommandPaletteProductsPayload,
  stepCommandPaletteActiveIndex,
  type CommandPaletteCategoryEntry,
  type CommandPaletteCopy,
} from '../GlobalCommandPalette';

const testDir = dirname(fileURLToPath(import.meta.url));
const commandDir = join(testDir, '..');
const webRoot = join(testDir, '..', '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-global-command-palette',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function renderWithIntl(
  locale: (typeof LOCALES)[number],
  element: React.ReactElement
): string {
  const messages = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    'shared'
  );
  const consoleErrors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          element
        )
      )
    );
  } finally {
    console.error = origError;
    assert.equal(
      consoleErrors.length,
      0,
      `Expected zero console.error / MISSING_MESSAGE calls for ${locale}`
    );
  }
}

function axeCurateTokens(value: string): string[] {
  const withoutParens = value.replace(/\([^()]*\)/g, '');
  const normalized = withoutParens
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ');
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const tokens: string[] = [];
  for (const part of segmenter.segment(normalized)) {
    const trimmed = part.segment.trim();
    if (trimmed) tokens.push(trimmed);
  }
  return tokens;
}

function isAxeLabelContainedInName(
  visibleText: string,
  accessibleName: string
): boolean {
  const needle = axeCurateTokens(visibleText);
  if (needle.length === 0) return true;
  const haystack = axeCurateTokens(accessibleName);
  if (haystack.length === 0) return false;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    if (needle.every((word, j) => word === haystack[i + j])) {
      return true;
    }
  }
  return false;
}

function buildLocalizedCategories(
  locale: (typeof LOCALES)[number]
): CommandPaletteCategoryEntry[] {
  const shared = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    'shared'
  );
  const tNav = createTranslator({
    locale,
    messages: shared as unknown as typeof viMessages,
    namespace: 'rate.nav',
  });
  return ALL_CANONICAL_CATEGORY_SLUGS.map((slug) => ({
    slug,
    label: tNav(slug),
    href: getCategoryRouteHref(slug),
  }));
}

function buildPaletteCopy(
  locale: (typeof LOCALES)[number]
): CommandPaletteCopy {
  const shared = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    'shared'
  );
  const tNav = createTranslator({
    locale,
    messages: shared as unknown as typeof viMessages,
    namespace: 'rate.nav',
  });
  return {
    inspectUrlTitle: (platform) => tNav('cmdInspectUrlTitle', { platform }),
    dealsLabel: tNav('cmdDealsLabel'),
    compareLabel: tNav('compare'),
    intentWatchLabel: tNav('cmdIntentWatch'),
    leaderboardLabel: tNav('leaderboard'),
    inspectLabel: tNav('inspect'),
    askAiLabel: tNav('cmdAskAi'),
    searchInspectQuery: (query) => tNav('cmdSearchInspectQuery', { query }),
  };
}

describe('GlobalCommandPalette & Modern Web Wave B (DOS/Rate#4213)', () => {
  it('keeps CommandPaletteHost closed on SSR (0 modal bytes, 0.000 CLS) and lazy-loads GlobalCommandPalette', () => {
    resetCommandPaletteStoreForTests();
    assert.equal(getCommandPaletteServerSnapshot(), false);
    assert.equal(getCommandPaletteOpenSnapshot(), false);

    for (const locale of LOCALES) {
      const hostSsrHtml = renderWithIntl(
        locale,
        React.createElement(CommandPaletteHost)
      );
      assert.equal(
        hostSsrHtml,
        '',
        `${locale}: CommandPaletteHost must emit 0 SSR HTML bytes when closed`
      );
    }

    const hostSrc = readFileSync(
      join(commandDir, 'CommandPaletteHost.tsx'),
      'utf8'
    );
    assert.match(
      hostSrc,
      /lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/GlobalCommandPalette['"]\)\s*\)/
    );
    assert.doesNotMatch(
      hostSrc,
      /import\s+[^;]*from\s+['"]\.\/GlobalCommandPalette['"]/
    );
    assert.doesNotMatch(hostSrc, /GlobalCommandPalette\.module\.css/);
  });

  it('renders CommandPaletteTrigger across vi/en/cs with WCAG 2.5.3 Label in Name and without aria-expanded collision', () => {
    for (const locale of LOCALES) {
      const catalog = messagesForLocale(locale);
      const standardHtml = renderWithIntl(
        locale,
        React.createElement(CommandPaletteTrigger)
      );
      assert.match(standardHtml, /data-testid="cmd-palette-trigger"/);
      assert.doesNotMatch(
        standardHtml,
        /aria-label=/,
        `${locale}: standard trigger must compute accessible name directly from visible label + ⌘K to avoid axe label-content-name-mismatch`
      );
      assert.doesNotMatch(
        standardHtml,
        /text-fg-muted/,
        `${locale}: trigger <kbd> must use high-contrast text-fg-primary instead of text-fg-muted`
      );
      assert.doesNotMatch(
        standardHtml,
        /aria-haspopup=/,
        `${locale}: trigger must omit aria-haspopup to preserve navbar W3C APG disclosure guards`
      );
      assert.doesNotMatch(
        standardHtml,
        /aria-expanded=/,
        `${locale}: trigger must omit aria-expanded so header button[aria-expanded] matches LocaleSwitcher uniquely`
      );
      assert.equal(
        isAxeLabelContainedInName(
          catalog.rate.nav.cmdTriggerBtn,
          catalog.rate.nav.cmdTriggerAria
        ),
        true,
        `${locale}: cmdTriggerAria "${catalog.rate.nav.cmdTriggerAria}" must contain visible "${catalog.rate.nav.cmdTriggerBtn}"`
      );

      const compactHtml = renderWithIntl(
        locale,
        React.createElement(CommandPaletteTrigger, { compact: true })
      );
      assert.match(compactHtml, /data-testid="cmd-palette-trigger-compact"/);
      assert.match(compactHtml, /aria-label=/);
      assert.doesNotMatch(compactHtml, /aria-haspopup=/);
      assert.doesNotMatch(compactHtml, /aria-expanded=/);
    }
  });

  it('manages external store lifecycle, subscriber error isolation, and Cmd+K / Ctrl+K shortcut filtering', () => {
    resetCommandPaletteStoreForTests();
    let notifications = 0;
    const unsubThrowing = subscribeCommandPaletteOpen(() => {
      throw new Error('simulated subscriber failure');
    });
    const unsubHealthy = subscribeCommandPaletteOpen(() => {
      notifications += 1;
    });

    openCommandPalette('  iPhone\u0000 16\uD800 Pro  ');
    assert.equal(getCommandPaletteOpenSnapshot(), true);
    assert.equal(getCommandPaletteInitialQuery(), 'iPhone 16 Pro');
    assert.equal(notifications, 1);

    // Idempotent re-open with identical query does not spam subscribers.
    openCommandPalette('iPhone 16 Pro');
    assert.equal(notifications, 1);

    toggleCommandPalette();
    assert.equal(getCommandPaletteOpenSnapshot(), false);
    assert.equal(getCommandPaletteInitialQuery(), '');
    assert.equal(notifications, 2);

    closeCommandPalette();
    assert.equal(notifications, 2);

    unsubThrowing();
    unsubHealthy();
    assert.equal(consumeCommandPaletteReturnFocus(), null);
    assert.equal(sanitizeCommandPaletteInitialQuery(null), '');
    assert.equal(sanitizeCommandPaletteInitialQuery(42), '');
    assert.equal(
      sanitizeCommandPaletteInitialQuery('x'.repeat(800)).length,
      500
    );
    resetCommandPaletteStoreForTests();

    assert.equal(
      isCommandPaletteShortcutEvent({
        key: 'k',
        metaKey: true,
        ctrlKey: false,
      }),
      true
    );
    assert.equal(
      isCommandPaletteShortcutEvent({
        key: 'K',
        metaKey: false,
        ctrlKey: true,
      }),
      true
    );
    for (const rejected of [
      null,
      undefined,
      'k',
      { key: 'k', metaKey: false, ctrlKey: false },
      { key: 'j', metaKey: true, ctrlKey: false },
      { key: 'k', metaKey: true, altKey: true },
      { key: 'k', metaKey: true, shiftKey: true },
      { key: 'k', ctrlKey: true, repeat: true },
      { key: 'k', metaKey: true, isComposing: true },
      { key: 'k', metaKey: true, defaultPrevented: true },
      new Proxy(
        {},
        {
          get() {
            throw new Error('hostile event getter');
          },
        }
      ),
    ]) {
      assert.equal(isCommandPaletteShortcutEvent(rejected), false);
    }
  });

  it('detects pasted retail product URLs (Flow 2) and blocks unsafe, internal, or loopback URLs', () => {
    const shopee = detectCommandPaletteRetailUrl(
      'https://shopee.vn/Apple-iPhone-16-Pro-256GB-i.88201679.25912345678?sp_atk=abc'
    );
    assert.ok(shopee);
    assert.equal(shopee.platform, 'Shopee');
    assert.equal(shopee.isPureUrl, true);
    assert.equal(
      shopee.inspectHref,
      `/inspect?url=${encodeURIComponent('https://shopee.vn/Apple-iPhone-16-Pro-256GB-i.88201679.25912345678?sp_atk=abc')}`
    );

    const retailMatrix: ReadonlyArray<readonly [string, string, boolean]> = [
      ['https://www.lazada.vn/products/macbook-i123.html', 'Lazada', true],
      ['https://tiki.vn/tai-nghe-airpods-pro-2-p271928.html', 'Tiki', true],
      ['https://shop.tiktok.com/view/product/1729384756', 'TikTok Shop', true],
      [
        'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
        'TheGioiDiDong',
        true,
      ],
      ['https://cellphones.com.vn/iphone-16-pro-max.html', 'CellphoneS', true],
      ['https://fptshop.com.vn/dien-thoai/iphone-16', 'FPT Shop', true],
      ['https://www.dienmayxanh.com/tivi/lg-oled-c4', 'DienMayXanh', true],
      ['shopee.vn/tai-nghe-sony-wf-1000xm5-i.11.22', 'Shopee', true],
      ['Check this deal on Shopee: https://shp.ee/abc123xyz!', 'Shopee', false],
      [
        'https://store.sony.com.vn/products/wh-1000xm5',
        'store.sony.com.vn',
        true,
      ],
    ];

    for (const [input, expectedPlatform, expectedPure] of retailMatrix) {
      const detected = detectCommandPaletteRetailUrl(input);
      assert.ok(detected, `Expected retail URL detection for: ${input}`);
      assert.equal(detected.platform, expectedPlatform);
      assert.equal(detected.isPureUrl, expectedPure);
      assert.ok(detected.inspectHref.startsWith('/inspect?url='));
      assert.equal(detected.url.endsWith('!'), false);
    }

    const blockedInputs: readonly unknown[] = [
      '',
      '   ',
      null,
      undefined,
      123,
      'iphone 16 pro max',
      'shopee.vn/',
      'unknown.domain/path',
      'https://rate.vn/smartphones/iphone-16-pro',
      'https://www.rate.vn/deals',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'http://localhost:3000/product/1',
      'http://127.0.0.1:8080/item',
      'http://192.168.1.10/item',
      'http://10.0.0.5/item',
      'https://admin:secret@shopee.vn/item-1',
    ];
    for (const bad of blockedInputs) {
      assert.equal(
        detectCommandPaletteRetailUrl(bad),
        null,
        `Expected null for non-external or unsafe input: ${String(bad)}`
      );
    }
  });

  it('filters localized categories instantaneously with accent-insensitive matching and parses 5-star catalog payloads (Flow 1)', () => {
    const viCategories = buildLocalizedCategories('vi');
    const csCategories = buildLocalizedCategories('cs');

    const emptyDefaults = filterCommandPaletteCategories('', viCategories);
    assert.equal(emptyDefaults.length, 6);
    assert.equal(emptyDefaults[0]?.slug, 'smartphones');

    // Vietnamese diacritic-insensitive search ("dien thoai" matches "Điện thoại").
    const viPhoneMatches = filterCommandPaletteCategories(
      'dien thoai',
      viCategories
    );
    assert.equal(viPhoneMatches[0]?.slug, 'smartphones');

    const viBankMatches = filterCommandPaletteCategories(
      'ngan hang',
      viCategories
    );
    assert.ok(viBankMatches.some((c) => c.slug === 'banks'));

    const csWatchMatches = filterCommandPaletteCategories(
      'hodinky',
      csCategories
    );
    assert.equal(csWatchMatches[0]?.slug, 'smartwatches');

    // Hostile entries are ignored cleanly, and protocol-relative hrefs fall back to canonical category hrefs.
    const hostileFiltered = filterCommandPaletteCategories('laptops', [
      null as unknown as CommandPaletteCategoryEntry,
      Object.create({ slug: 'laptops', label: 'Inherited' }),
      {
        slug: 'not-canonical' as CanonicalCategorySlug,
        label: 'Invalid',
        href: '/invalid',
      },
      {
        slug: 'laptops',
        label: 'Laptop Protocol Relative',
        href: '//evil.example/phish',
      },
      ...viCategories,
    ]);
    assert.equal(hostileFiltered[0]?.slug, 'laptops');
    assert.equal(hostileFiltered[0]?.href, '/laptops');

    const backslashHrefFiltered = filterCommandPaletteCategories(
      'smartphones',
      [
        {
          slug: 'smartphones',
          label: 'Backslash Relative',
          href: '/\\evil.example/phish',
        },
      ]
    );
    assert.equal(backslashHrefFiltered[0]?.href, '/smartphones');

    const tabHrefFiltered = filterCommandPaletteCategories('laptops', [
      {
        slug: 'laptops',
        label: 'Laptop Tab Protocol Relative',
        href: '/\t/evil.example/phish',
      },
    ]);
    assert.equal(tabHrefFiltered[0]?.href, '/laptops');

    const newlineHrefFiltered = filterCommandPaletteCategories('tablets', [
      {
        slug: 'tablets',
        label: 'Tablet Newline Protocol Relative',
        href: '/\n/evil.example/phish',
      },
    ]);
    assert.equal(newlineHrefFiltered[0]?.href, '/tablets');

    // Catalog payload parser: deduplicates canonical Item hrefs, preserves 5-star expert_rating
    // without halving while converting 10-point expert_rating/expert_score_10/expert_score cleanly,
    // formats VND & PCT prices, omits org prices, and blocks prototype keys / out-of-range prices.
    const parsedVi = parseCommandPaletteProductsPayload(
      {
        data: [
          {
            slug: 'apple-iphone-16-pro-256gb',
            item_slug: 'apple-iphone-16-pro',
            display_name: 'iPhone 16 Pro',
            brand: 'Apple',
            min_price: 25_990_000,
            currency: 'VND',
            rating_score_5: 4.76,
            expert_rating: 8.8,
            metadata: { category_slug: 'smartphones' },
          },
          {
            // Duplicate variant of the same canonical Item -> deduplicated
            slug: 'apple-iphone-16-pro-512gb',
            item_slug: 'apple-iphone-16-pro',
            display_name: 'iPhone 16 Pro 512GB',
            brand: 'Apple',
            min_price: 31_990_000,
            currency: 'VND',
            rating_score_5: 4.76,
            metadata: { category_slug: 'smartphones' },
          },
          {
            // Expert-only product (10-point DB column 8.6 -> ★ 4.3 on 5-star scale)
            slug: 'sony-wh-1000xm5',
            name: 'Sony WH-1000XM5',
            brand: 'Sony',
            min_price: 6_490_000,
            currency: 'VND',
            rating_score_5: 0,
            expert_rating: 8.6,
            metadata: { category_slug: 'earbuds' },
          },
          {
            // Expert-only product already stored on 5-star scale (4.3 -> MUST stay ★ 4.3, never halved to 2.2)
            slug: 'apple-airpods-pro-2',
            name: 'Apple AirPods Pro 2',
            brand: 'Apple',
            min_price: 5_490_000,
            currency: 'VND',
            rating_score_5: 0,
            expert_rating: 4.3,
            metadata: { category_slug: 'earbuds' },
          },
          {
            // Explicit 10-point field `expert_score_10` <= 5 (4.6/10 -> ★ 2.3 on 5-star scale)
            slug: 'budget-test-buds',
            name: 'Budget Test Buds',
            brand: 'TestBrand',
            min_price: 490_000,
            currency: 'VND',
            rating_score_5: 0,
            expert_score_10: 4.6,
            metadata: { category_slug: 'earbuds' },
          },
          {
            // Organization category -> no price label
            slug: 'vietcombank',
            name: 'Vietcombank',
            brand: 'VCB',
            min_price: 100_000,
            rating_score_5: 4.1,
            metadata: { category_slug: 'banks' },
          },
          {
            slug: '__proto__',
            name: 'Hostile Prototype Key',
            metadata: { category_slug: 'smartphones' },
          },
        ],
      },
      'vi',
      6,
      'Chuyên gia'
    );

    assert.equal(parsedVi.length, 5);
    assert.equal(parsedVi[0]?.href, '/smartphones/apple-iphone-16-pro');
    assert.equal(parsedVi[0]?.stars5, 4.8);
    assert.equal(parsedVi[0]?.ratingSource, 'buyer');
    assert.equal(parsedVi[0]?.starsText, '★ 4,8');
    assert.match(parsedVi[0]?.priceLabel ?? '', /25\.990\.000/);

    assert.equal(parsedVi[1]?.href, '/earbuds/sony-wh-1000xm5');
    assert.equal(parsedVi[1]?.stars5, 4.3);
    assert.equal(parsedVi[1]?.ratingSource, 'expert');
    assert.equal(parsedVi[1]?.starsText, 'Chuyên gia ★ 4,3');
    assert.doesNotMatch(parsedVi[1]?.starsText ?? '', /\/10/);

    assert.equal(parsedVi[2]?.href, '/earbuds/apple-airpods-pro-2');
    assert.equal(parsedVi[2]?.stars5, 4.3);
    assert.equal(parsedVi[2]?.ratingSource, 'expert');
    assert.equal(parsedVi[2]?.starsText, 'Chuyên gia ★ 4,3');

    assert.equal(parsedVi[3]?.href, '/earbuds/budget-test-buds');
    assert.equal(parsedVi[3]?.stars5, 2.3);
    assert.equal(parsedVi[3]?.ratingSource, 'expert');
    assert.equal(parsedVi[3]?.starsText, 'Chuyên gia ★ 2,3');

    assert.equal(parsedVi[4]?.categorySlug, 'banks');
    assert.equal(parsedVi[4]?.priceLabel, null);

    assert.deepEqual(parseCommandPaletteProductsPayload(null, 'en'), []);
    assert.deepEqual(
      parseCommandPaletteProductsPayload(Object.create({ data: [] }), 'en'),
      []
    );
  });

  it('composes all 4 high-intent flows, cycles keyboard navigation, and renders WCAG combobox/listbox <dialog>', () => {
    assert.equal(stepCommandPaletteActiveIndex(-1, 0, 'ArrowDown'), -1);
    assert.equal(stepCommandPaletteActiveIndex(0, 4, 'ArrowDown'), 1);
    assert.equal(stepCommandPaletteActiveIndex(3, 4, 'ArrowDown'), 0);
    assert.equal(stepCommandPaletteActiveIndex(0, 4, 'ArrowUp'), 3);
    assert.equal(stepCommandPaletteActiveIndex(2, 4, 'Home'), 0);
    assert.equal(stepCommandPaletteActiveIndex(1, 4, 'End'), 3);

    const enCategories = buildLocalizedCategories('en');
    const enCopy = buildPaletteCopy('en');
    const labelsMap = new Map<CanonicalCategorySlug, string>(
      enCategories.map((c) => [c.slug, c.label])
    );

    // Empty query: popular categories + Deals, Compare, Shopping Intent Watch, Leaderboard, Deep Inspect, Ask Rate AI
    const idleOptions = buildCommandPaletteOptions({
      query: '',
      detectedUrl: null,
      products: [],
      categories: filterCommandPaletteCategories('', enCategories),
      categoryLabelsBySlug: labelsMap,
      assistantEnabled: true,
      copy: enCopy,
    });
    const idleHrefs = new Set(idleOptions.map((o) => o.href).filter(Boolean));
    assert.ok(idleHrefs.has('/deals'));
    assert.ok(idleHrefs.has('/compare'));
    assert.ok(idleHrefs.has('/watchlist'));
    assert.ok(idleHrefs.has('/leaderboard'));
    assert.ok(idleHrefs.has('/inspect'));
    assert.ok(idleOptions.some((o) => o.kind === 'ask-ai'));

    // With a typed query and assistantEnabled=true, Ask Rate AI keeps an honest label
    // (never promising an unconsumed query prefill) and openAssistant() opens the host store.
    const typedWithAiOptions = buildCommandPaletteOptions({
      query: 'macbook air m4',
      detectedUrl: null,
      products: [],
      categories: [],
      categoryLabelsBySlug: labelsMap,
      assistantEnabled: true,
      copy: enCopy,
    });
    const askAiOpt = typedWithAiOptions.find((o) => o.kind === 'ask-ai');
    assert.ok(askAiOpt);
    assert.equal(askAiOpt.title, enCopy.askAiLabel);

    const prevFlag = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
    try {
      resetAssistantStoreForTests();
      assert.equal(getAssistantOpenSnapshot(), false);
      openAssistant();
      assert.equal(getAssistantOpenSnapshot(), true);
    } finally {
      if (prevFlag === undefined) {
        delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      } else {
        process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevFlag;
      }
      resetAssistantStoreForTests();
    }

    // Feature flag disabled: Ask Rate AI option is cleanly omitted
    const noAiOptions = buildCommandPaletteOptions({
      query: 'iphone',
      detectedUrl: null,
      products: [],
      categories: [],
      categoryLabelsBySlug: labelsMap,
      assistantEnabled: false,
      copy: enCopy,
    });
    assert.equal(
      noAiOptions.some((o) => o.kind === 'ask-ai'),
      false
    );
    assert.ok(
      noAiOptions.some((o) => o.href === '/inspect?q=iphone'),
      'Free-text query offers 1-keystroke /inspect?q=... deep lookup'
    );

    // Retail URL query: 1-Enter jump to /inspect?url=... sits at index 0
    const urlQuery = 'https://shopee.vn/iphone-16-pro-i.10.20';
    const detected = detectCommandPaletteRetailUrl(urlQuery);
    const urlOptions = buildCommandPaletteOptions({
      query: urlQuery,
      detectedUrl: detected,
      products: [],
      categories: [],
      categoryLabelsBySlug: labelsMap,
      assistantEnabled: true,
      copy: enCopy,
    });
    assert.equal(urlOptions[0]?.id, 'url-inspect-jump');
    assert.equal(urlOptions[0]?.isUrlHighlight, true);
    assert.equal(
      urlOptions[0]?.href,
      `/inspect?url=${encodeURIComponent(urlQuery)}`
    );

    // SSR markup check across all 3 locales
    for (const locale of LOCALES) {
      const dialogHtml = renderWithIntl(
        locale,
        React.createElement(GlobalCommandPalette, {
          initialQuery: urlQuery,
          onClose: () => {},
        })
      );
      assert.match(
        dialogHtml,
        new RegExp(`<dialog[^>]*id="${COMMAND_PALETTE_DIALOG_ID}"`)
      );
      assert.match(dialogHtml, /closedby="any"/);
      assert.match(dialogHtml, /role="combobox"/);
      assert.match(dialogHtml, /role="listbox"/);
      assert.match(
        dialogHtml,
        /data-testid="cmd-option-url-inspect-jump"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-testid="cmd-option-url-inspect-jump"/
      );
      assert.doesNotMatch(dialogHtml, /[\u2013\u2014]/);
      assert.doesNotMatch(dialogHtml, /\/\s?10(?![\d])/);
    }
  });

  it('normalizes ViewTransition names, gates CSS View Transitions behind prefers-reduced-motion, and resolves optimistic toggle outcomes', () => {
    assert.equal(PRODUCT_MEDIA_VT_SHARE_CLASS, 'rate-vt-morph');
    assert.equal(
      buildProductMediaViewTransitionName('  Apple-iPhone_16 Pro! '),
      'rate-item-media-apple-iphone-16-pro'
    );
    assert.equal(
      buildProductMediaViewTransitionName('a'.repeat(180)),
      `rate-item-media-${'a'.repeat(96)}`
    );
    for (const invalid of [
      '',
      '   ',
      '---',
      null,
      undefined,
      99,
      '__proto__',
      'constructor',
      'prototype',
      'none',
      'auto',
      'inherit',
      'initial',
      'unset',
      'revert',
      'revert-layer',
      'default',
      'bad\u0000slug',
      'bad\uD800slug',
      'x'.repeat(300),
    ]) {
      assert.equal(buildProductMediaViewTransitionName(invalid), undefined);
    }

    // Optimistic Compare outcome resolution & rollback
    assert.deepEqual(
      resolveOptimisticCompareOutcome(false, {
        added: true,
        limitReached: false,
      }),
      { nextSelected: true, limitReached: false, rolledBack: false }
    );
    assert.deepEqual(
      resolveOptimisticCompareOutcome(true, {
        added: false,
        limitReached: false,
      }),
      { nextSelected: false, limitReached: false, rolledBack: false }
    );
    assert.deepEqual(
      resolveOptimisticCompareOutcome(false, {
        added: false,
        limitReached: true,
      }),
      { nextSelected: false, limitReached: true, rolledBack: true }
    );
    assert.deepEqual(resolveOptimisticCompareOutcome(true, null), {
      nextSelected: true,
      limitReached: false,
      rolledBack: true,
    });

    // Optimistic Watchlist outcome resolution & rollback
    assert.deepEqual(resolveOptimisticWatchlistOutcome(false, true, true), {
      nextWatched: true,
      rolledBack: false,
    });
    assert.deepEqual(resolveOptimisticWatchlistOutcome(true, false, false), {
      nextWatched: false,
      rolledBack: false,
    });
    assert.deepEqual(resolveOptimisticWatchlistOutcome(false, true, false), {
      nextWatched: false,
      rolledBack: true,
    });
    assert.deepEqual(resolveOptimisticWatchlistOutcome(true, false, null), {
      nextWatched: true,
      rolledBack: true,
    });

    // Source guards for ViewTransition + useOptimistic wiring
    const tailwindCss = readFileSync(
      join(webRoot, 'src/app/style/tailwind.css'),
      'utf8'
    );
    const tailwindCssNoComments = tailwindCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(
      tailwindCssNoComments,
      /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\.rate-pdv-hero-vt\s*\{[\s\S]*?view-transition-name:\s*var\(--rate-vt-media,\s*none\);/
    );
    assert.doesNotMatch(
      tailwindCssNoComments,
      /@view-transition\b/,
      'cross-document MPA @view-transition opt-in must stay disabled so 404 navigations never emit InvalidStateError page errors'
    );
    assert.match(
      tailwindCssNoComments,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?view-transition-name:\s*none\s*!important;[\s\S]*?::view-transition-group\(\*\)/
    );

    const productCardSrc = readFileSync(
      join(webRoot, 'src/components/product/ProductCard.tsx'),
      'utf8'
    );
    const pdpSrc = readFileSync(
      join(webRoot, 'src/app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    // ProductCard stamps --rate-vt-media (activated on :hover/:focus-within/:active in CSS)
    // without unconditional <ViewTransition name=...> so multi-carousel duplicate slugs never collide.
    assert.match(productCardSrc, /'--rate-vt-media':\s*mediaTransitionName/);
    assert.doesNotMatch(productCardSrc, /<ViewTransition\b/);
    assert.match(pdpSrc, /<ViewTransition\b/);

    for (const relPath of [
      'src/components/compare/CompareQuickToggle.tsx',
      'src/components/watchlist/WatchlistQuickToggle.tsx',
      'src/components/reviews/JReviewsSection.tsx',
    ]) {
      const src = readFileSync(join(webRoot, relPath), 'utf8');
      assert.match(
        src,
        /\buseOptimistic\b/,
        `${relPath} must wire useOptimistic`
      );
      assert.match(
        src,
        /\buseTransition\b/,
        `${relPath} must wire useTransition`
      );
    }

    const reviewsSrc = readFileSync(
      join(webRoot, 'src/components/reviews/JReviewsSection.tsx'),
      'utf8'
    );
    assert.match(reviewsSrc, /inFlightVoteIdsRef/);
    assert.match(reviewsSrc, /aria-busy=\{isPending \|\| undefined\}/);

    const paletteSrc = readFileSync(
      join(commandDir, 'GlobalCommandPalette.tsx'),
      'utf8'
    );
    assert.match(
      paletteSrc,
      /const consumed = consumeCommandPaletteReturnFocus\(\);\s*if \(consumed\) \{\s*returnFocusRef\.current = consumed;\s*\}/,
      'Strict Mode double-mount must not overwrite returnFocusRef with null'
    );
    assert.match(
      paletteSrc,
      /dialog\.showModal\(\);\s*\} catch \{\s*onCloseRef\.current\(\);/,
      'Connected dialog.showModal() failures must close the store state cleanly'
    );
    assert.match(
      paletteSrc,
      /const handleNativeClose = \(\) => \{\s*if \(dialog && !dialog\.open\) \{\s*onCloseRef\.current\(\);\s*\}\s*\};/,
      'Native dialog close listener must guard !dialog.open against Strict Mode stale close replay'
    );
  });

  it('enforces CSS module, token, bundle, and zero-dash hygiene across Wave B files', () => {
    const cssSrc = readFileSync(
      join(commandDir, 'GlobalCommandPalette.module.css'),
      'utf8'
    );
    const cssWithoutComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(cssWithoutComments, /@starting-style\b/);
    assert.match(cssWithoutComments, /transition-behavior:\s*allow-discrete/);
    assert.match(
      cssWithoutComments,
      /@media\s*\(prefers-reduced-motion:\s*no-preference\)/
    );
    assert.match(
      cssWithoutComments,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)/
    );
    assert.match(cssWithoutComments, /color-mix\(\s*in\s+oklab,/);
    assert.doesNotMatch(cssWithoutComments, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(cssWithoutComments, /100vw/);
    assert.doesNotMatch(cssWithoutComments, /color-mix\(\s*in\s+oklch/i);
    assert.doesNotMatch(cssWithoutComments, /--rate-input-bg/);

    for (const relPath of [
      'src/lib/view-transition.ts',
      'src/components/command/CommandPaletteHost.tsx',
      'src/components/command/GlobalCommandPalette.tsx',
      'src/components/command/GlobalCommandPalette.module.css',
    ]) {
      const src = readFileSync(join(webRoot, relPath), 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${relPath} must contain zero em/en-dashes`
      );
      assert.doesNotMatch(
        src,
        /react-icons/,
        `${relPath} must not import react-icons`
      );
      assert.doesNotMatch(
        src,
        /@repo\/shared-data\/rules/,
        `${relPath} must not import @repo/shared-data/rules`
      );
      assert.doesNotMatch(
        src,
        /\bw-screen\b|100vw/,
        `${relPath} must not use 100vw or w-screen`
      );
    }
  });
});
