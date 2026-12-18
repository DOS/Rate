import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { buildShoppingIntentSummary } from '../../../lib/shopping-intent-summary';
import type {
  ShoppingIntentCriteria,
  ShoppingIntentSummaryChip,
} from '../../../lib/shopping-intent-types';
import ShoppingIntentPanel, {
  resolveShoppingIntentHandoffAction,
} from '../../watchlist/ShoppingIntentPanel';
import {
  MAX_RAM_GB,
  MAX_STORAGE_GB,
  MIN_RAM_GB,
  MIN_STORAGE_GB,
  getSavedShoppingIntents,
  setShoppingIntentAlertsEnabled,
  SHOPPING_INTENT_STORAGE_KEY,
} from '../../watchlist/shopping-intent-store';
import AssistantSidebar, {
  type AssistantChatMessage,
} from '../AssistantSidebar';
import {
  ASSISTANT_INTENT_BUDGET_STEP_VND,
  ASSISTANT_INTENT_DEFAULT_BUDGET_VND,
  ASSISTANT_INTENT_MIN_BUDGET_VND,
  adjustAssistantIntentBudget,
  applyWatchlistIntentHandoffOverrides,
  buildActiveAssistantIntentHandoffHref,
  buildWatchlistIntentHandoffHref,
  extractLatestAssistantShoppingQuery,
  getAssistantIntentCopy,
  hasWatchlistIntentQueryParam,
  normalizeAssistantIntentLocale,
  parseAssistantShoppingIntent,
  parseWatchlistIntentHandoffParams,
  removeAssistantIntentChip,
  saveAssistantShoppingIntent,
  syncAssistantIntentPreviewChips,
} from '../assistant-intent-handoff';

const testDir = dirname(fileURLToPath(import.meta.url));
const assistantDir = join(testDir, '..');
const watchlistDir = join(assistantDir, '..', 'watchlist');

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-assistant-intent-handoff',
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
  scope: 'shared' | 'watchlist',
  element: React.ReactElement
): string {
  const messages = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    scope
  );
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
}

function makeSampleCriteria(
  overrides: Partial<ShoppingIntentCriteria> = {}
): ShoppingIntentCriteria {
  return {
    categorySlug: 'laptops',
    minPriceVnd: null,
    maxPriceVnd: 25_000_000,
    minRamGb: 32,
    minStorageGb: 512,
    brands: ['lenovo'],
    trustedMerchantsOnly: true,
    genuineDealsOnly: true,
    minStars5: 4.5,
    keywords: ['thinkpad'],
    ...overrides,
  };
}

function makeSampleChips(): ShoppingIntentSummaryChip[] {
  return [
    { key: 'category:laptops', kind: 'category', label: 'Laptop' },
    { key: 'budget', kind: 'budget', label: 'Dưới 25.000.000 ₫' },
    { key: 'ram:32', kind: 'ram', label: 'RAM >= 32GB' },
    { key: 'storage:512', kind: 'storage', label: 'SSD >= 512GB' },
    { key: 'brand:lenovo', kind: 'brand', label: 'Lenovo' },
    { key: 'trusted', kind: 'trusted', label: 'Chỉ gian hàng uy tín' },
    { key: 'deal', kind: 'deal', label: 'Chỉ giá giảm thật' },
    { key: 'rating:4.5', kind: 'rating', label: '>= 4.5 ★' },
    { key: 'keyword:thinkpad', kind: 'keyword', label: '"thinkpad"' },
  ];
}

function installMockLocalStorage(options?: { readonly throwOnSet?: boolean }) {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem(key: string): string | null {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      if (options?.throwOnSet) {
        throw new Error('QuotaExceededError');
      }
      store.set(key, String(value));
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    clear(): void {
      store.clear();
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: mockStorage,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return {
    store,
    restore: () => {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

describe('assistant-intent-handoff pure helpers', () => {
  it('extracts the latest meaningful shopping query and skips greetings/assistant replies', () => {
    const msgs: AssistantChatMessage[] = [
      { id: 'u1', role: 'user', content: 'Xin chào!' },
      { id: 'a1', role: 'assistant', content: 'Chào bạn, tôi giúp gì được?' },
      {
        id: 'u2',
        role: 'user',
        content: 'Tìm laptop dưới 25 triệu RAM 32GB gian hàng uy tín',
      },
      { id: 'a2', role: 'assistant', content: 'Dưới đây là vài mẫu phù hợp.' },
      { id: 'u3', role: 'user', content: 'Cảm ơn bạn!' },
    ];
    assert.equal(
      extractLatestAssistantShoppingQuery(msgs),
      'Tìm laptop dưới 25 triệu RAM 32GB gian hàng uy tín'
    );

    // Greetings-only chat returns null
    assert.equal(
      extractLatestAssistantShoppingQuery([
        { id: 'u1', role: 'user', content: 'Hello' },
        { id: 'u2', role: 'user', content: 'Ahoj!' },
        { id: 'u3', role: 'user', content: 'ok' },
      ]),
      null
    );

    // Picks latest user shopping query when user refines query
    assert.equal(
      extractLatestAssistantShoppingQuery([
        { id: 'u1', role: 'user', content: 'Laptop dưới 25 triệu' },
        { id: 'u2', role: 'user', content: 'Điện thoại 256GB dưới 15 triệu' },
      ]),
      'Điện thoại 256GB dưới 15 triệu'
    );

    // Hostile/non-array inputs never throw
    assert.equal(extractLatestAssistantShoppingQuery(null), null);
    assert.equal(extractLatestAssistantShoppingQuery({}), null);
    assert.equal(
      extractLatestAssistantShoppingQuery([
        null,
        { role: 'user', content: '  \u0000\u0007  ' },
        { role: 'user', content: 'Tai nghe dưới 3 triệu\uD800' },
      ] as unknown as AssistantChatMessage[]),
      'Tai nghe dưới 3 triệu'
    );
  });

  it('builds and parses /watchlist?intent= handoff URLs safely with bounded overrides', () => {
    const query = 'Laptop dưới 25 triệu, RAM 32GB';
    const plainHref = buildWatchlistIntentHandoffHref({
      query,
      criteria: makeSampleCriteria(),
      criteriaEdited: false,
    });
    assert.equal(
      plainHref,
      `/watchlist?intent=${encodeURIComponent(query).replace(/%20/g, '+')}`
    );
    assert.equal(hasWatchlistIntentQueryParam(plainHref.split('?')[1]), true);

    const parsedPlain = parseWatchlistIntentHandoffParams(
      plainHref.split('?')[1]
    );
    assert.deepEqual(parsedPlain, { query });

    // When inline criteria are edited, full sanitized criteria travel safely via edited=1
    const editedCriteria = makeSampleCriteria({
      maxPriceVnd: 20_000_000,
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
    });
    const editedHref = buildWatchlistIntentHandoffHref({
      query,
      criteria: editedCriteria,
      criteriaEdited: true,
    });
    const parsedEdited = parseWatchlistIntentHandoffParams(
      editedHref.slice(editedHref.indexOf('?'))
    );
    assert.deepEqual(parsedEdited, {
      query,
      edited: true,
      criteria: editedCriteria,
    });

    // Regression: removing chips (budget, RAM, brand, keyword) and turning off
    // trusted/genuine toggles survives URL round-trip and overrides server parse
    const originalParsed = makeSampleCriteria();
    let stripped = removeAssistantIntentChip(originalParsed, {
      key: 'budget',
      kind: 'budget',
      label: 'Dưới 25.000.000 ₫',
    });
    stripped = removeAssistantIntentChip(stripped, {
      key: 'ram:32',
      kind: 'ram',
      label: 'RAM >= 32GB',
    });
    stripped = removeAssistantIntentChip(stripped, {
      key: 'brand:lenovo',
      kind: 'brand',
      label: 'Lenovo',
    });
    stripped = {
      ...stripped,
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
    };
    const strippedHref = buildWatchlistIntentHandoffHref({
      query,
      criteria: stripped,
      criteriaEdited: true,
    });
    const parsedStripped = parseWatchlistIntentHandoffParams(
      strippedHref.slice(strippedHref.indexOf('?'))
    );
    assert.ok(parsedStripped?.criteria);
    const applied = applyWatchlistIntentHandoffOverrides(
      originalParsed,
      parsedStripped
    );
    assert.equal(applied.modified, true);
    assert.equal(applied.criteria.maxPriceVnd, null);
    assert.equal(applied.criteria.minRamGb, null);
    assert.deepEqual(applied.criteria.brands, []);
    assert.equal(applied.criteria.trustedMerchantsOnly, false);
    assert.equal(applied.criteria.genuineDealsOnly, false);
    assert.equal(applied.criteria.categorySlug, 'laptops');

    // Empty query falls back to /watchlist
    assert.equal(
      buildWatchlistIntentHandoffHref({ query: '   ' }),
      '/watchlist'
    );
    assert.equal(parseWatchlistIntentHandoffParams('?intent=%20%20'), null);
    assert.equal(parseWatchlistIntentHandoffParams('?items=a,b'), null);
    assert.equal(hasWatchlistIntentQueryParam('?items=a,b'), false);

    // Hostile maxPrice values are stripped while preserving valid intent query
    const hostile = parseWatchlistIntentHandoffParams(
      '?intent=Laptop+20M&maxPrice=99999999999999&trusted=0&genuine=1'
    );
    assert.deepEqual(hostile, {
      query: 'Laptop 20M',
      trustedMerchantsOnly: false,
      genuineDealsOnly: true,
    });
  });

  it('aligns ram and storage handoff bounds with shopping-intent-store (1..2048 RAM, 1..65536 storage)', () => {
    assert.equal(MIN_RAM_GB, 1);
    assert.equal(MAX_RAM_GB, 2048);
    assert.equal(MIN_STORAGE_GB, 1);
    assert.equal(MAX_STORAGE_GB, 65536);

    // High-capacity workstation RAM (1024GB, 2048GB) and 64TB storage (65536GB) survive round-trip
    const workstation1024 = makeSampleCriteria({
      minRamGb: 1024,
      minStorageGb: 65536,
    });
    const href1024 = buildWatchlistIntentHandoffHref({
      query: 'Workstation 1024GB RAM 64TB SSD',
      criteria: workstation1024,
      criteriaEdited: true,
    });
    const parsed1024 = parseWatchlistIntentHandoffParams(
      href1024.slice(href1024.indexOf('?'))
    );
    assert.equal(parsed1024?.edited, true);
    assert.equal(parsed1024?.criteria?.minRamGb, 1024);
    assert.equal(parsed1024?.criteria?.minStorageGb, 65536);

    const parsedMax = parseWatchlistIntentHandoffParams(
      '?intent=Workstation+max&edited=1&ram=2048&storage=65536'
    );
    assert.equal(parsedMax?.edited, true);
    assert.equal(parsedMax?.criteria?.minRamGb, 2048);
    assert.equal(parsedMax?.criteria?.minStorageGb, 65536);

    // Lower bounds (1GB RAM, 1GB and 8GB storage) match store sanitization
    const parsedMin = parseWatchlistIntentHandoffParams(
      '?intent=Compact+device&edited=1&ram=1&storage=1'
    );
    assert.equal(parsedMin?.edited, true);
    assert.equal(parsedMin?.criteria?.minRamGb, 1);
    assert.equal(parsedMin?.criteria?.minStorageGb, 1);

    const parsedSmallStorage = parseWatchlistIntentHandoffParams(
      '?intent=Mini+device&edited=1&storage=8'
    );
    assert.equal(parsedSmallStorage?.edited, true);
    assert.equal(parsedSmallStorage?.criteria?.minStorageGb, 8);

    // Out-of-range values (> 2048 RAM, > 65536 storage, or 0) are rejected
    const parsedOverMax = parseWatchlistIntentHandoffParams(
      '?intent=Workstation+overflow&edited=1&cat=laptops&ram=2049&storage=65537'
    );
    assert.equal(parsedOverMax?.edited, true);
    assert.equal(parsedOverMax?.criteria?.categorySlug, 'laptops');
    assert.equal(parsedOverMax?.criteria?.minRamGb, null);
    assert.equal(parsedOverMax?.criteria?.minStorageGb, null);

    // Out-of-range-only params do not produce empty active criteria
    const parsedOnlyOverRam = parseWatchlistIntentHandoffParams(
      '?intent=Server+overflow&edited=1&ram=2049'
    );
    assert.deepEqual(parsedOnlyOverRam, { query: 'Server overflow' });

    const parsedOnlyOverStorage = parseWatchlistIntentHandoffParams(
      '?intent=NAS+overflow&edited=1&storage=65537'
    );
    assert.deepEqual(parsedOnlyOverStorage, { query: 'NAS overflow' });

    const parsedZeros = parseWatchlistIntentHandoffParams(
      '?intent=Zero+specs&edited=1&cat=laptops&ram=0&storage=0'
    );
    assert.equal(parsedZeros?.criteria?.minRamGb, null);
    assert.equal(parsedZeros?.criteria?.minStorageGb, null);
  });

  it('omits stale criteria and edited=1 in Open Watchlist href when draft query diverges from parsedQuery', () => {
    const parsedQuery = 'Laptop under 25M VND 32GB RAM';
    const editedCriteria = makeSampleCriteria({
      maxPriceVnd: 20_000_000,
      trustedMerchantsOnly: true,
    });

    // Matching draft preserves edited criteria and edited=1
    const matchingHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: parsedQuery,
      parsedQuery,
      criteria: editedCriteria,
      criteriaEdited: true,
    });
    assert.match(matchingHref, /edited=1/);
    assert.match(matchingHref, /cat=laptops/);
    assert.match(matchingHref, /maxPrice=20000000/);

    // Whitespace-only draft differences normalize to matching parsedQuery
    const trimmedMatchHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: `  ${parsedQuery}  `,
      parsedQuery,
      criteria: editedCriteria,
      criteriaEdited: true,
    });
    assert.equal(trimmedMatchHref, matchingHref);

    // Matching draft without inline edits links cleanly without edited=1
    const matchingUneditedHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: parsedQuery,
      parsedQuery,
      criteria: editedCriteria,
      criteriaEdited: false,
    });
    assert.equal(
      matchingUneditedHref,
      `/watchlist?intent=${encodeURIComponent(parsedQuery).replace(/%20/g, '+')}`
    );

    // Diverged draft drops stale criteria and edited=1 so /watchlist parses the new query cleanly
    const divergedDraft = 'iPhone 16 Pro 256GB under 30M';
    const divergedHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: divergedDraft,
      parsedQuery,
      criteria: editedCriteria,
      criteriaEdited: true,
    });
    assert.equal(
      divergedHref,
      `/watchlist?intent=${encodeURIComponent(divergedDraft).replace(/%20/g, '+')}`
    );
    assert.doesNotMatch(divergedHref, /edited=1/);
    assert.doesNotMatch(divergedHref, /cat=/);
    assert.doesNotMatch(divergedHref, /maxPrice=/);

    const parsedDiverged = parseWatchlistIntentHandoffParams(
      divergedHref.slice(divergedHref.indexOf('?'))
    );
    assert.deepEqual(parsedDiverged, { query: divergedDraft });
    const divergedAction = resolveShoppingIntentHandoffAction(
      parsedDiverged!,
      'en'
    );
    assert.equal(divergedAction.mode, 'parse');
    assert.equal(divergedAction.query, divergedDraft);

    // Null criteria or empty parsedQuery also omit edited=1
    const nullCriteriaHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: parsedQuery,
      parsedQuery,
      criteria: null,
      criteriaEdited: true,
    });
    assert.equal(nullCriteriaHref, matchingUneditedHref);

    const unparsedHref = buildActiveAssistantIntentHandoffHref({
      activeQuery: divergedDraft,
      parsedQuery: '',
      criteria: editedCriteria,
      criteriaEdited: true,
    });
    assert.equal(unparsedHref, divergedHref);

    // Empty active query falls back to /watchlist
    assert.equal(
      buildActiveAssistantIntentHandoffHref({
        activeQuery: '   ',
        parsedQuery,
        criteria: editedCriteria,
        criteriaEdited: true,
      }),
      '/watchlist'
    );
  });

  it('applies bounded handoff overrides onto server-parsed criteria cleanly', () => {
    const base = makeSampleCriteria({
      minPriceVnd: 22_000_000,
      maxPriceVnd: 28_000_000,
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
    });
    const unchanged = applyWatchlistIntentHandoffOverrides(base, {
      query: 'Laptop',
    });
    assert.equal(unchanged.modified, false);
    assert.equal(unchanged.criteria, base);

    const overridden = applyWatchlistIntentHandoffOverrides(base, {
      query: 'Laptop',
      maxPriceVnd: 20_000_000,
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
    });
    assert.equal(overridden.modified, true);
    assert.equal(overridden.criteria.maxPriceVnd, 20_000_000);
    // Conflicting minPriceVnd > new maxPriceVnd is cleared
    assert.equal(overridden.criteria.minPriceVnd, null);
    assert.equal(overridden.criteria.trustedMerchantsOnly, true);
    assert.equal(overridden.criteria.genuineDealsOnly, true);
  });

  it('adjusts budget, removes chips, and synchronizes localized preview chips', () => {
    const noBudget = makeSampleCriteria({
      minPriceVnd: 25_000_000,
      maxPriceVnd: null,
    });
    const defaulted = adjustAssistantIntentBudget(noBudget, 0);
    assert.equal(defaulted.maxPriceVnd, ASSISTANT_INTENT_DEFAULT_BUDGET_VND);
    assert.equal(defaulted.minPriceVnd, null);

    const steppedDown = adjustAssistantIntentBudget(
      makeSampleCriteria({ maxPriceVnd: 6_000_000 }),
      -ASSISTANT_INTENT_BUDGET_STEP_VND
    );
    assert.equal(steppedDown.maxPriceVnd, ASSISTANT_INTENT_MIN_BUDGET_VND);

    const steppedUp = adjustAssistantIntentBudget(
      makeSampleCriteria({ maxPriceVnd: 20_000_000 }),
      ASSISTANT_INTENT_BUDGET_STEP_VND
    );
    assert.equal(steppedUp.maxPriceVnd, 25_000_000);

    const chips = makeSampleChips();
    let crit = makeSampleCriteria();
    for (const chip of chips) {
      crit = removeAssistantIntentChip(crit, chip);
    }
    assert.equal(crit.categorySlug, null);
    assert.equal(crit.maxPriceVnd, null);
    assert.equal(crit.minRamGb, null);
    assert.equal(crit.minStorageGb, null);
    assert.deepEqual(crit.brands, []);
    assert.equal(crit.trustedMerchantsOnly, false);
    assert.equal(crit.genuineDealsOnly, false);
    assert.equal(crit.minStars5, null);
    assert.deepEqual(crit.keywords, []);

    const syncedEn = syncAssistantIntentPreviewChips(
      makeSampleCriteria({
        maxPriceVnd: 20_000_000,
        trustedMerchantsOnly: true,
        genuineDealsOnly: false,
      }),
      [{ key: 'category:laptops', kind: 'category', label: 'Laptops' }],
      'en'
    );
    assert.equal(
      syncedEn.some((c) => c.kind === 'budget'),
      true
    );
    assert.equal(
      syncedEn.some((c) => c.kind === 'trusted'),
      true
    );
    assert.equal(
      syncedEn.some((c) => c.kind === 'deal'),
      false
    );
  });
});

describe('parseAssistantShoppingIntent API contract', () => {
  it('calls POST /api/v1/rate/watchlist/intent-parse with same-origin + redirect:error', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            criteria: makeSampleCriteria(),
            summaryChips: makeSampleChips(),
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }
      );
    };

    const res = await parseAssistantShoppingIntent({
      query: '  Laptop dưới 25 triệu RAM 32GB  ',
      locale: 'vi',
      fetchImpl: mockFetch,
    });
    assert.equal(seenUrl, '/api/v1/rate/watchlist/intent-parse');
    assert.equal(seenInit?.method, 'POST');
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.equal(seenInit?.redirect, 'error');
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.criteria.categorySlug, 'laptops');
      assert.equal(res.criteria.maxPriceVnd, 25_000_000);
      assert.ok(res.summaryChips.length >= 3);
    }
  });

  it('classifies 429, 400, non-JSON, empty criteria, and abort errors cleanly', async () => {
    const rateLimited = await parseAssistantShoppingIntent({
      query: 'Laptop 20M',
      locale: 'en',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.deepEqual(rateLimited, { ok: false, errorKind: 'rate_limit' });

    const invalidStatus = await parseAssistantShoppingIntent({
      query: 'Laptop 20M',
      locale: 'en',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.deepEqual(invalidStatus, { ok: false, errorKind: 'invalid' });

    const nonJson = await parseAssistantShoppingIntent({
      query: 'Laptop 20M',
      locale: 'en',
      fetchImpl: async () =>
        new Response('<html>502</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
    });
    assert.deepEqual(nonJson, { ok: false, errorKind: 'generic' });

    const emptyCriteria = await parseAssistantShoppingIntent({
      query: 'something vague',
      locale: 'en',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              criteria: {
                categorySlug: null,
                minPriceVnd: null,
                maxPriceVnd: null,
                minRamGb: null,
                minStorageGb: null,
                brands: [],
                trustedMerchantsOnly: false,
                genuineDealsOnly: false,
                minStars5: null,
                keywords: [],
              },
              summaryChips: [],
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        ),
    });
    assert.deepEqual(emptyCriteria, { ok: false, errorKind: 'invalid' });

    const controller = new AbortController();
    controller.abort();
    const aborted = await parseAssistantShoppingIntent({
      query: 'Laptop 20M',
      locale: 'en',
      signal: controller.signal,
      fetchImpl: async () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    assert.deepEqual(aborted, {
      ok: false,
      aborted: true,
      errorKind: 'generic',
    });
  });
});

describe('saveAssistantShoppingIntent persistence & idempotency', () => {
  it('saves cleanly, detects idempotent duplicates, and falls back gracefully when storage is blocked', () => {
    const env = installMockLocalStorage();
    try {
      const criteria = makeSampleCriteria();
      const first = saveAssistantShoppingIntent({
        query: 'Laptop dưới 25 triệu RAM 32GB',
        criteria,
        summaryChips: makeSampleChips(),
      });
      assert.equal(first.ok, true);
      if (first.ok) {
        assert.equal(first.duplicate, false);
        assert.equal(first.saved.alertsEnabled, true);
        assert.match(first.handoffHref, /^\/watchlist\?intent=/);
      }
      assert.equal(getSavedShoppingIntents().length, 1);

      // Pause alerts on the saved intent, then re-save with mixed-case keyword:
      // must detect duplicate via shared store signature AND preserve alertsEnabled: false
      const savedId = first.ok ? first.saved.id : '';
      assert.ok(savedId);
      setShoppingIntentAlertsEnabled(savedId, false);

      const second = saveAssistantShoppingIntent({
        query: 'Laptop dưới 25 triệu RAM 32GB',
        criteria: makeSampleCriteria({ keywords: ['ThinkPad'] }),
        summaryChips: makeSampleChips(),
      });
      assert.equal(second.ok, true);
      if (second.ok) {
        assert.equal(second.duplicate, true);
        assert.equal(second.saved.alertsEnabled, false);
      }
      assert.equal(getSavedShoppingIntents().length, 1);

      // Edited criteria carry preferredQuery + edited=1 full criteria in handoffHref
      const edited = saveAssistantShoppingIntent({
        query: 'Laptop dưới 25 triệu RAM 32GB',
        criteria: makeSampleCriteria({
          maxPriceVnd: 20_000_000,
          trustedMerchantsOnly: false,
        }),
        criteriaEdited: true,
        summaryChips: [
          { key: 'category:laptops', kind: 'category', label: 'Laptop' },
          { key: 'budget', kind: 'budget', label: 'Dưới 20.000.000 ₫' },
        ],
      });
      assert.equal(edited.ok, true);
      if (edited.ok) {
        assert.match(edited.handoffHref, /edited=1/);
        assert.match(edited.handoffHref, /maxPrice=20000000/);
        assert.match(edited.handoffHref, /trusted=0/);
        assert.equal(edited.saved.query, 'Laptop, Dưới 20.000.000 ₫');
        const roundTripped = parseWatchlistIntentHandoffParams(
          edited.handoffHref.slice(edited.handoffHref.indexOf('?'))
        );
        assert.equal(roundTripped?.query, edited.saved.query);
        assert.equal(roundTripped?.criteria?.maxPriceVnd, 20_000_000);
        assert.equal(roundTripped?.criteria?.trustedMerchantsOnly, false);
      }

      // Invalid empty criteria rejected without corrupting storage
      const invalid = saveAssistantShoppingIntent({
        query: 'Laptop',
        criteria: makeSampleCriteria({
          categorySlug: null,
          minPriceVnd: null,
          maxPriceVnd: null,
          minRamGb: null,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        }),
      });
      assert.equal(invalid.ok, false);
      if (!invalid.ok) {
        assert.equal(invalid.reason, 'invalid');
      }
    } finally {
      env.restore();
    }

    // Storage blocked fallback preserves safe /watchlist?intent= URL
    const blockedEnv = installMockLocalStorage({ throwOnSet: true });
    try {
      const blocked = saveAssistantShoppingIntent({
        query: 'Laptop dưới 25 triệu',
        criteria: makeSampleCriteria(),
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.reason, 'storage_unavailable');
        assert.match(blocked.handoffHref, /^\/watchlist\?intent=/);
      }
      assert.equal(blockedEnv.store.has(SHOPPING_INTENT_STORAGE_KEY), false);
    } finally {
      blockedEnv.restore();
    }
  });
});

describe('AssistantSidebar & ShoppingIntentPanel SSR integration', () => {
  it('hides save trigger on empty or greeting-only chat and shows it for shopping queries', () => {
    const emptyHtml = renderWithIntl(
      'vi',
      'shared',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialMessages: [],
      })
    );
    assert.doesNotMatch(
      emptyHtml,
      /data-testid="assistant-intent-trigger-btn"/
    );

    const greetingHtml = renderWithIntl(
      'vi',
      'shared',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialMessages: [{ id: 'u1', role: 'user', content: 'Xin chào' }],
      })
    );
    assert.doesNotMatch(
      greetingHtml,
      /data-testid="assistant-intent-trigger-btn"/
    );

    for (const locale of LOCALES) {
      const copy = getAssistantIntentCopy(locale);
      const html = renderWithIntl(
        locale,
        'shared',
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialMessages: [
            {
              id: 'u1',
              role: 'user',
              content: 'Laptop under 25M VND 32GB RAM verified stores',
            },
          ],
        })
      );
      assert.match(html, /data-testid="assistant-intent-trigger-btn"/);
      assert.ok(html.includes(copy.triggerBtn));
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }
  });

  it('renders inline editable preview and saved confirmation for signed-in users', () => {
    const html = renderWithIntl(
      'vi',
      'shared',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialCallerTier: 'user',
        initialMessages: [
          {
            id: 'u1',
            role: 'user',
            content: 'Tìm laptop dưới 25 triệu RAM 32GB gian hàng uy tín',
          },
        ],
        initialIntentPreviewOpen: true,
        initialIntentPreview: {
          query: 'Tìm laptop dưới 25 triệu RAM 32GB gian hàng uy tín',
          criteria: makeSampleCriteria(),
          summaryChips: makeSampleChips(),
        },
        initialIntentSaved: {
          handoffHref:
            '/watchlist?intent=Laptop+d%C6%B0%E1%BB%9Bi+25+tri%E1%BB%87u',
          duplicate: false,
        },
      })
    );
    assert.match(html, /data-testid="assistant-intent-preview"/);
    assert.match(html, /data-testid="assistant-intent-query-input"/);
    assert.match(html, /data-testid="assistant-intent-chips"/);
    assert.match(html, /data-testid="assistant-intent-budget-down"/);
    assert.match(html, /data-testid="assistant-intent-budget-up"/);
    assert.match(html, /data-testid="assistant-intent-trusted-toggle"/);
    assert.match(html, /data-testid="assistant-intent-genuine-toggle"/);
    assert.match(html, /data-testid="assistant-intent-save-btn"/);
    assert.match(html, /data-testid="assistant-intent-saved-banner"/);
    assert.match(html, /data-testid="assistant-intent-saved-link"/);
    assert.doesNotMatch(html, /data-testid="assistant-intent-guest-hint"/);
    assert.doesNotMatch(html, /[\u2013\u2014]/);
  });

  it('renders zero-401 guest handoff flow with /watchlist?intent= CTA and edited criteria', () => {
    const html = renderWithIntl(
      'en',
      'shared',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialCallerTier: 'guest',
        initialMessages: [
          {
            id: 'u1',
            role: 'user',
            content: 'Laptop under 25M VND verified stores',
          },
        ],
        initialIntentPreviewOpen: true,
        initialIntentPreview: {
          query: 'Laptop under 25M VND verified stores',
          criteria: makeSampleCriteria(),
          summaryChips: makeSampleChips(),
          criteriaEdited: true,
        },
      })
    );
    assert.match(html, /data-testid="assistant-intent-guest-hint"/);
    assert.match(html, /data-testid="assistant-intent-watchlist-cta"/);
    assert.match(html, /data-testid="assistant-intent-save-btn"/);
    assert.match(html, /href="\/watchlist\?intent=/);
    assert.match(html, /edited=1/);
    assert.doesNotMatch(html, /[\u2013\u2014]/);
  });

  it('drops stale edited criteria from Open Watchlist CTA when sidebar draft query diverges', () => {
    const newDraft = 'Sony WH-1000XM5 under 7M';
    const html = renderWithIntl(
      'en',
      'shared',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialCallerTier: 'guest',
        initialMessages: [
          {
            id: 'u1',
            role: 'user',
            content: 'Laptop under 25M VND verified stores',
          },
        ],
        initialIntentPreviewOpen: true,
        initialIntentPreview: {
          query: 'Laptop under 25M VND verified stores',
          draftQuery: newDraft,
          criteria: makeSampleCriteria(),
          summaryChips: makeSampleChips(),
          criteriaEdited: true,
        },
      })
    );
    const expectedHref = `/watchlist?intent=${encodeURIComponent(newDraft).replace(/%20/g, '+')}`;
    assert.ok(
      html.includes(`href="${expectedHref}"`),
      `Expected clean diverged href="${expectedHref}" in AssistantSidebar markup`
    );
    assert.doesNotMatch(html, /edited=1/);
    assert.doesNotMatch(html, /cat=laptops/);
    assert.doesNotMatch(html, /[\u2013\u2014]/);
  });

  it('pre-populates ShoppingIntentPanel input and handoff notice from handoffIntent prop', () => {
    for (const locale of LOCALES) {
      const msgs = messagesForLocale(locale);
      const noticeText = msgs.watchlist.intentFromAssistantNotice;
      const html = renderWithIntl(
        locale,
        'watchlist',
        React.createElement(ShoppingIntentPanel, {
          locale,
          handoffIntent: {
            query: 'Laptop 32GB under 25M',
            maxPriceVnd: 20_000_000,
            trustedMerchantsOnly: true,
          },
        })
      );
      assert.match(html, /data-testid="shopping-intent-handoff-notice"/);
      assert.ok(html.includes(noticeText));
      assert.match(html, /value="Laptop 32GB under 25M"/);
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }
  });

  it('populates summaryChips and marks criteriaModifiedFromQuery on edited=1 full-criteria handoff', () => {
    const parsed = parseWatchlistIntentHandoffParams(
      '?intent=Laptop+duoi+25+trieu&edited=1&cat=laptops&maxPrice=20000000&trusted=1'
    );
    assert.ok(parsed?.criteria);
    assert.equal(parsed.edited, true);
    assert.equal(parsed.criteria.categorySlug, 'laptops');
    assert.equal(parsed.criteria.maxPriceVnd, 20_000_000);
    assert.equal(parsed.criteria.trustedMerchantsOnly, true);

    for (const locale of LOCALES) {
      const expectedChips = buildShoppingIntentSummary(parsed.criteria, locale);
      assert.ok(expectedChips.some((chip) => chip.kind === 'category'));
      assert.ok(expectedChips.some((chip) => chip.kind === 'budget'));
      assert.ok(expectedChips.some((chip) => chip.kind === 'trusted'));

      const action = resolveShoppingIntentHandoffAction(parsed, locale);
      assert.equal(action.mode, 'criteria');
      assert.equal(action.criteriaModifiedFromQuery, true);
      assert.deepEqual(action.summaryChips, expectedChips);

      const uneditedAction = resolveShoppingIntentHandoffAction(
        {
          query: parsed.query,
          edited: false,
          criteria: parsed.criteria,
        },
        locale
      );
      assert.equal(uneditedAction.mode, 'criteria');
      assert.equal(uneditedAction.criteriaModifiedFromQuery, false);
      assert.deepEqual(uneditedAction.summaryChips, expectedChips);

      const parseOnlyAction = resolveShoppingIntentHandoffAction(
        { query: parsed.query },
        locale
      );
      assert.equal(parseOnlyAction.mode, 'parse');

      // Initial render of ShoppingIntentPanel with edited=1 handoff shows
      // criteria bar and all localized summary chips immediately (never empty)
      const html = renderWithIntl(
        locale,
        'watchlist',
        React.createElement(ShoppingIntentPanel, {
          locale,
          handoffIntent: parsed,
        })
      );
      assert.match(html, /data-testid="shopping-intent-handoff-notice"/);
      assert.match(html, /data-testid="shopping-intent-criteria-bar"/);
      assert.match(html, /data-testid="shopping-intent-chips"/);
      for (const chip of expectedChips) {
        assert.ok(
          html.includes(chip.label),
          `Expected chip "${chip.label}" in rendered HTML for locale=${locale}`
        );
      }
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }
  });
});

describe('i18n parity, budgets, and static safety guards', () => {
  it('enforces full vi/en/cs copy parity, genuine Czech localization, zero /10, and zero dashes', () => {
    assert.equal(normalizeAssistantIntentLocale('en-US'), 'en');
    assert.equal(normalizeAssistantIntentLocale('cs-CZ'), 'cs');
    assert.equal(normalizeAssistantIntentLocale('vi-VN'), 'vi');
    assert.equal(normalizeAssistantIntentLocale('unknown'), 'vi');

    const viCopy = getAssistantIntentCopy('vi');
    const enCopy = getAssistantIntentCopy('en');
    const csCopy = getAssistantIntentCopy('cs');

    const viKeys = Object.keys(viCopy).sort();
    assert.deepEqual(Object.keys(enCopy).sort(), viKeys);
    assert.deepEqual(Object.keys(csCopy).sort(), viKeys);

    for (const key of viKeys) {
      const k = key as keyof typeof viCopy;
      for (const [loc, val] of [
        ['vi', viCopy[k]],
        ['en', enCopy[k]],
        ['cs', csCopy[k]],
      ] as const) {
        assert.ok(val.trim().length > 0, `${loc}.${k} must be non-empty`);
        assert.doesNotMatch(val, /[\u2013\u2014]/, `${loc}.${k} has dash`);
        assert.doesNotMatch(val, /\/\s?10(?![\d])/, `${loc}.${k} has /10`);
        assert.doesNotMatch(
          val,
          /thang\s+(?:điểm\s+)?10/i,
          `${loc}.${k} has thang 10`
        );
      }
      assert.notEqual(
        csCopy[k],
        enCopy[k],
        `Czech copy key ${k} must be translated, not copied from English`
      );
    }

    assert.match(csCopy.budgetDownBtn, /mil\. ₫/);
    assert.match(csCopy.budgetUpBtn, /mil\. ₫/);
    assert.doesNotMatch(csCopy.queryPlaceholder, /M VND/);

    // Watchlist handoff notice exists in all 3 locales and stays translated
    const viNotice = viMessages.watchlist.intentFromAssistantNotice;
    const enNotice = enMessages.watchlist.intentFromAssistantNotice;
    const csNotice = csMessages.watchlist.intentFromAssistantNotice;
    assert.ok(viNotice && enNotice && csNotice);
    assert.notEqual(csNotice, enNotice);
    for (const notice of [viNotice, enNotice, csNotice]) {
      assert.doesNotMatch(notice, /[\u2013\u2014]/);
      assert.doesNotMatch(notice, /\/\s?10(?![\d])/);
    }

    // rate.assistant raw-byte budget untouched (< 1200 B per locale)
    for (const locale of LOCALES) {
      const bytes = Buffer.byteLength(
        JSON.stringify(messagesForLocale(locale).rate.assistant),
        'utf8'
      );
      assert.ok(
        bytes < 1200,
        `rate.assistant (${locale}) must remain under 1200 bytes, got ${bytes}`
      );
    }
  });

  it('keeps 0 new CSS modules, zero server-only imports, and lazy-load boundary intact', () => {
    const cssModules = readdirSync(assistantDir).filter((f) =>
      f.endsWith('.module.css')
    );
    assert.deepEqual(cssModules, ['AssistantSidebar.module.css']);

    const handoffSrc = readFileSync(
      join(assistantDir, 'assistant-intent-handoff.ts'),
      'utf8'
    );
    assert.doesNotMatch(handoffSrc, /dangerouslySetInnerHTML/);
    assert.doesNotMatch(handoffSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(handoffSrc, /['"]server-only['"]/);
    assert.doesNotMatch(handoffSrc, /server\/rate\/shopping-intent/);

    const lazyHostSrc = readFileSync(
      join(assistantDir, 'LazyAssistantHost.tsx'),
      'utf8'
    );
    assert.match(lazyHostSrc, /React\.lazy|lazy\(/);
    assert.doesNotMatch(lazyHostSrc, /assistant-intent-handoff/);

    const workspaceSrc = readFileSync(
      join(watchlistDir, 'WatchlistWorkspace.tsx'),
      'utf8'
    );
    assert.match(workspaceSrc, /WatchlistIntentUrlWatcher/);
    assert.match(workspaceSrc, /parseWatchlistIntentHandoffParams/);
    assert.match(workspaceSrc, /handoffIntent=\{pendingIntentHandoff\}/);

    const panelSrc = readFileSync(
      join(watchlistDir, 'ShoppingIntentPanel.tsx'),
      'utf8'
    );
    assert.match(panelSrc, /buildShoppingIntentSummary/);
    assert.match(panelSrc, /resolveShoppingIntentHandoffAction/);
    assert.match(panelSrc, /setSummaryChips\(action\.summaryChips\)/);
    assert.match(
      panelSrc,
      /setCriteriaModifiedFromQuery\(action\.criteriaModifiedFromQuery\)/
    );
  });
});
