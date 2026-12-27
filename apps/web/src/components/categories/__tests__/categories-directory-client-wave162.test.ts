import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CANONICAL_CATEGORIES_PATH,
  MAX_CATEGORIES_QUERY_LENGTH,
  type CategoriesHistoryLike,
  type CategoriesLocationLike,
  type CategoryGroupFilter,
} from '@/lib/categories-url';
import type { LeaderboardMacroGroupId } from '@/lib/leaderboard-hub';
import type {
  CategoriesDirectoryCopy,
  CategoriesWindowLike,
  CategoryDirectoryItem,
  CategoryMacroGroupMeta,
} from '../CategoriesDirectoryClient';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'CategoriesDirectoryClient.tsx');

type ClientModule = typeof import('../CategoriesDirectoryClient');

let cachedClientModule: ClientModule | null = null;

async function loadClientModule(): Promise<ClientModule> {
  if (cachedClientModule) return cachedClientModule;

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
    cachedClientModule = await import('../CategoriesDirectoryClient');
    return cachedClientModule;
  } finally {
    mod._load = origLoad;
    if (mod._extensions && !origCssExt) {
      delete mod._extensions['.css'];
    }
  }
}

const VALID_COPY: CategoriesDirectoryCopy = {
  searchLabel: 'Search categories',
  searchPlaceholder: 'Search...',
  clearSearchAria: 'Clear search',
  filterAll: 'All',
  filterGroupAria: 'Filter by group',
  groupCountOneTemplate: '{count} category',
  groupCountFewTemplate: '{count} categories',
  groupCountTemplate: '{count} categories',
  emptyTitle: 'No matches',
  emptyDesc: 'Try another filter.',
  resetFilters: 'Reset filters',
  exploreCategory: 'Explore',
  showingSummaryTemplate: 'Showing {shown} of {total} categories',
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

describe('CategoriesDirectoryClient Wave 162 hardening (DOS/Rate#5559)', () => {
  describe('1. formatTemplate & formatGroupCount hardening', () => {
    it("substitutes $&, $$, $`, and $' literally across all occurrences without second-order injection", async () => {
      const { formatTemplate } = await loadClientModule();

      assert.equal(
        formatTemplate('Showing {shown} of {total}', {
          shown: '12',
          total: '38',
        }),
        'Showing 12 of 38'
      );

      // Special String.prototype.replace replacement patterns must stay literal
      // across multiple occurrences of the same token.
      assert.equal(
        formatTemplate('A={v} B={v} C={other}', {
          v: "$& $$ $` $' $1",
          other: '$$100',
        }),
        "A=$& $$ $` $' $1 B=$& $$ $` $' $1 C=$$100"
      );

      // Single-pass substitution prevents value-to-token second-order injection.
      assert.equal(
        formatTemplate('{first} / {second}', {
          first: '{second}',
          second: 'INJECTED',
        }),
        '{second} / INJECTED'
      );

      // Empty string replacement still clears token.
      assert.equal(formatTemplate('[{a}]', { a: '' }), '[]');

      // Finite numbers (including -0) are formatted safely.
      assert.equal(formatTemplate('{n} items', { n: -0 }), '0 items');
      assert.equal(formatTemplate('{n} items', { n: 42 }), '42 items');
    });

    it('never crashes on non-string templates, malformed value objects, throwing getters, or unsafe keys', async () => {
      const { formatTemplate } = await loadClientModule();
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();

      for (const badTemplate of [
        null,
        undefined,
        0,
        42,
        {},
        [],
        revoked,
        Symbol('tpl'),
      ]) {
        assert.equal(
          formatTemplate(badTemplate, { count: '5' }),
          '',
          'Non-string template must return empty string'
        );
      }

      for (const badValues of [
        null,
        undefined,
        'str',
        123,
        ['a'],
        new Date(),
        revoked,
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('ownKeys boom');
            },
          }
        ),
      ]) {
        assert.equal(
          formatTemplate('Count: {count}', badValues as never),
          'Count: {count}'
        );
      }

      // Throwing getter on one key must not block sibling keys.
      const partialHostile: Record<string, unknown> = { ok: 'yes' };
      Object.defineProperty(partialHostile, 'boom', {
        enumerable: true,
        get() {
          throw new Error('getter boom');
        },
      });
      assert.equal(formatTemplate('{boom}-{ok}', partialHostile), '{boom}-yes');

      // Prototype-inherited keys and UNSAFE_OBJECT_KEYS are ignored.
      const inherited = Object.create({ count: 'spoofed' }) as Record<
        string,
        unknown
      >;
      assert.equal(formatTemplate('{count}', inherited), '{count}');

      const unsafeNullProto = Object.create(null) as Record<string, unknown>;
      unsafeNullProto['__proto__'] = 'evil';
      unsafeNullProto['constructor'] = 'evil';
      unsafeNullProto['prototype'] = 'evil';
      unsafeNullProto['safe'] = 'ok';
      assert.equal(
        formatTemplate(
          '{__proto__}:{constructor}:{prototype}:{safe}',
          unsafeNullProto
        ),
        '{__proto__}:{constructor}:{prototype}:ok'
      );

      // Throwing toString object and Symbol values are safely ignored.
      assert.equal(
        formatTemplate('{a} {b}', {
          a: {
            toString() {
              throw new Error('toString boom');
            },
          },
          b: Symbol('sym'),
        }),
        '{a} {b}'
      );
    });

    it('hardens formatGroupCount against non-finite/negative counts and missing/throwing copy fields', async () => {
      const { formatGroupCount, normalizeCategoriesDirectoryCopy } =
        await loadClientModule();

      assert.equal(formatGroupCount(1, 'en', VALID_COPY), '1 category');
      assert.equal(formatGroupCount(5, 'en', VALID_COPY), '5 categories');
      assert.equal(
        formatGroupCount(1200, 'en', VALID_COPY),
        '1,200 categories'
      );
      assert.equal(
        formatGroupCount(1200, 'vi', VALID_COPY),
        '1.200 categories'
      );

      // Non-finite, negative, -0, and non-number counts clamp cleanly to 0.
      for (const badCount of [
        0,
        -0,
        -1,
        -999,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        null,
        undefined,
        '5',
        {},
      ]) {
        assert.equal(
          formatGroupCount(badCount, 'en', VALID_COPY),
          '0 categories',
          `count=${String(badCount)} must clamp to 0`
        );
      }

      // Missing copy or missing template fields fall back gracefully without crashing.
      assert.equal(formatGroupCount(3, 'en', null), '3');
      assert.equal(formatGroupCount(1, 'en', undefined), '1');
      assert.equal(formatGroupCount(2, 'en', {}), '2');
      assert.equal(
        formatGroupCount(1, 'en', { groupCountTemplate: '{count} items' }),
        '1 items'
      );
      assert.equal(
        formatGroupCount(4, 'en', { groupCountOneTemplate: '{count} item' }),
        '4 item'
      );

      // Throwing getter on groupCountOneTemplate falls back to groupCountTemplate.
      const throwingCopy: Record<string, unknown> = {
        groupCountTemplate: '{count} fallback',
      };
      Object.defineProperty(throwingCopy, 'groupCountOneTemplate', {
        enumerable: true,
        get() {
          throw new Error('copy getter boom');
        },
      });
      assert.equal(formatGroupCount(1, 'en', throwingCopy), '1 fallback');

      // normalizeCategoriesDirectoryCopy handles null/throwing copy cleanly.
      const emptyCopy = normalizeCategoriesDirectoryCopy(null);
      assert.equal(emptyCopy.filterAll, '');
      assert.equal(emptyCopy.showingSummaryTemplate, '');
    });
  });

  describe('2. groups and categories prop normalization and duplicate key guards', () => {
    it('guards normalizeCategoryGroups against non-arrays, sparse holes, non-plain records, throwing getters, and duplicate IDs', async () => {
      const { normalizeCategoryGroups } = await loadClientModule();
      const { proxy: revoked, revoke } = Proxy.revocable([], {});
      revoke();

      for (const badInput of [null, undefined, 'tech', 123, {}, revoked]) {
        assert.deepEqual(normalizeCategoryGroups(badInput), []);
      }

      class CustomGroup {
        id = 'tech';
        label = 'Custom';
      }

      const sparse: unknown[] = [];
      sparse[1] = null;
      sparse[2] = new Date();
      sparse[3] = new CustomGroup();
      sparse[4] = { id: 'unknownGroup', label: 'Unknown' };
      sparse[5] = { id: '__proto__', label: 'Proto' };
      sparse[6] = { id: 'tech', label: 'Tech & Electronics' };
      // Duplicate ID must be skipped (first wins).
      sparse[7] = { id: 'tech', label: 'Duplicate Tech' };
      // Throwing id getter skipped.
      const throwingId: Record<string, unknown> = { label: 'Bad' };
      Object.defineProperty(throwingId, 'id', {
        enumerable: true,
        get() {
          throw new Error('id getter boom');
        },
      });
      sparse[8] = throwingId;
      // Throwing label getter falls back to group id.
      const throwingLabel: Record<string, unknown> = { id: 'appliances' };
      Object.defineProperty(throwingLabel, 'label', {
        enumerable: true,
        get() {
          throw new Error('label getter boom');
        },
      });
      sparse[9] = throwingLabel;
      // Throwing array index getter skipped cleanly.
      Object.defineProperty(sparse, 10, {
        enumerable: true,
        get() {
          throw new Error('array element boom');
        },
      });
      sparse[11] = { id: 'foodStays', label: 'Food\u0007 & Stays\uD800' };

      const normalized = normalizeCategoryGroups(sparse);
      assert.deepEqual(normalized, [
        { id: 'tech', label: 'Tech & Electronics' },
        { id: 'appliances', label: 'appliances' },
        { id: 'foodStays', label: 'Food & Stays' },
      ]);
    });

    it('guards normalizeCategoryItems against malformed records, throwing getters, non-string slugs, non-finite counts, and duplicates', async () => {
      const { normalizeCategoryItems } = await loadClientModule();
      const { proxy: revoked, revoke } = Proxy.revocable([], {});
      revoke();

      for (const badInput of [null, undefined, 42, {}, revoked]) {
        assert.deepEqual(normalizeCategoryItems(badInput), []);
      }

      class ClassItem {
        slug = 'smartphones';
        href = '/smartphones';
        name = 'Class Phone';
        description = null;
        productCount = 5;
        itemCountLabel = '5';
        macroGroup = 'tech';
      }

      const sparse: unknown[] = [];
      sparse[0] = null;
      sparse[2] = new ClassItem();
      sparse[3] = { slug: 123, macroGroup: 'tech', href: '/123', name: 'Num' };
      sparse[4] = {
        slug: '__proto__',
        macroGroup: 'tech',
        href: '/proto',
        name: 'Proto',
      };
      sparse[5] = {
        slug: '../admin',
        macroGroup: 'tech',
        href: '/admin',
        name: 'Traversal',
      };
      sparse[6] = {
        slug: 'smartphones',
        macroGroup: 'invalidGroup',
        href: '/smartphones',
        name: 'Bad Group',
      };
      // Valid item with hostile href and non-finite productCount
      sparse[7] = {
        slug: 'smartphones',
        macroGroup: 'tech',
        href: 'javascript:alert(1)',
        name: 'Smartphones',
        description: 'Top phones',
        productCount: Number.NaN,
        itemCountLabel: '0 items',
      };
      // Duplicate slug (exact and case-variant) must be dropped
      sparse[8] = {
        slug: 'smartphones',
        macroGroup: 'tech',
        href: '/smartphones-dup',
        name: 'Dup 1',
        description: null,
        productCount: 99,
        itemCountLabel: '99',
      };
      sparse[9] = {
        slug: 'Smartphones',
        macroGroup: 'tech',
        href: '/smartphones-dup2',
        name: 'Dup 2',
        description: null,
        productCount: 99,
        itemCountLabel: '99',
      };
      // Throwing optional getter (description) must not drop valid item
      const throwingDescItem: Record<string, unknown> = {
        slug: 'laptops',
        macroGroup: 'tech',
        href: '/laptops',
        name: 'Laptops',
        productCount: -42,
        itemCountLabel: '0 items',
      };
      Object.defineProperty(throwingDescItem, 'description', {
        enumerable: true,
        get() {
          throw new Error('desc boom');
        },
      });
      sparse[10] = throwingDescItem;
      // Throwing slug getter must be dropped
      const throwingSlugItem: Record<string, unknown> = {
        macroGroup: 'tech',
        href: '/tablets',
        name: 'Tablets',
      };
      Object.defineProperty(throwingSlugItem, 'slug', {
        enumerable: true,
        get() {
          throw new Error('slug boom');
        },
      });
      sparse[11] = throwingSlugItem;
      // Infinity productCount clamps to 0
      sparse[12] = {
        slug: 'cafes',
        macroGroup: 'foodStays',
        href: '/cafes',
        name: 'Cafes',
        description: 12345,
        productCount: Number.POSITIVE_INFINITY,
        itemCountLabel: '0',
      };

      const normalized = normalizeCategoryItems(sparse);
      assert.deepEqual(normalized, [
        {
          slug: 'smartphones',
          href: '/smartphones',
          name: 'Smartphones',
          description: 'Top phones',
          productCount: 0,
          itemCountLabel: '0 items',
          macroGroup: 'tech',
        },
        {
          slug: 'laptops',
          href: '/laptops',
          name: 'Laptops',
          description: null,
          productCount: 0,
          itemCountLabel: '0 items',
          macroGroup: 'tech',
        },
        {
          slug: 'cafes',
          href: '/cafes',
          name: 'Cafes',
          description: null,
          productCount: 0,
          itemCountLabel: '0',
          macroGroup: 'foodStays',
        },
      ]);
    });

    it('renders CategoriesDirectoryClient with zero React key errors on duplicate/hostile props and sanitizes <IntentLink> hrefs', async () => {
      const { default: CategoriesDirectoryClient } = await loadClientModule();

      const hostileGroups = [
        { id: 'tech', label: 'Tech' },
        { id: 'tech', label: 'Tech Duplicate' },
        null,
      ] as unknown as readonly CategoryMacroGroupMeta[];

      const hostileCategories = [
        {
          slug: 'smartphones',
          href: 'javascript:alert(1)',
          name: 'Smartphones',
          description: 'Phones',
          productCount: Number.NaN,
          itemCountLabel: '0 items',
          macroGroup: 'tech',
        },
        {
          slug: 'smartphones',
          href: 'data:text/html,<script>1</script>',
          name: 'Duplicate Smartphone',
          description: null,
          productCount: 10,
          itemCountLabel: '10 items',
          macroGroup: 'tech',
        },
        {
          slug: 'laptops',
          href: '//evil.example/phish',
          name: 'Laptops',
          description: null,
          productCount: 5,
          itemCountLabel: '5 items',
          macroGroup: 'tech',
        },
        {
          slug: 'tablets',
          href: '/tablets/../admin',
          name: 'Tablets',
          description: null,
          productCount: 3,
          itemCountLabel: '3 items',
          macroGroup: 'tech',
        },
      ] as unknown as readonly CategoryDirectoryItem[];

      const html = renderWithZeroConsoleErrors(
        React.createElement(CategoriesDirectoryClient, {
          categories: hostileCategories,
          groups: hostileGroups,
          locale: 'en',
          copy: VALID_COPY,
        })
      );

      assert.equal(html.includes('javascript:'), false);
      assert.equal(html.includes('data:text/html'), false);
      assert.equal(html.includes('evil.example'), false);
      assert.equal(html.includes('../admin'), false);
      assert.ok(html.includes('href="/smartphones"'));
      assert.ok(html.includes('href="/laptops"'));
      assert.ok(html.includes('href="/tablets"'));
      // Duplicate smartphone was dropped (only 1 card rendered for smartphones)
      assert.equal(
        (html.match(/data-category-slug="smartphones"/g) ?? []).length,
        1
      );
      // NaN productCount normalized to 0 -> renders is-empty badge class
      assert.ok(html.includes('rate-category-card-count is-empty'));

      // Non-array props & null copy render empty state cleanly without crashing.
      const emptyHtml = renderWithZeroConsoleErrors(
        React.createElement(CategoriesDirectoryClient, {
          categories: null as never,
          groups: undefined as never,
          locale: null as never,
          copy: null as never,
        })
      );
      assert.ok(emptyHtml.includes('data-testid="categories-empty-state"'));
    });
  });

  describe('3. cat.href sanitization before <IntentLink>', () => {
    it('accepts safe internal paths and rejects dangerous schemes, protocol-relative, control chars, lone surrogates, and .. traversal', async () => {
      const { isSafeCategoryHref, sanitizeCategoryHref } =
        await loadClientModule();

      for (const safe of [
        '/smartphones',
        '/air-conditioners',
        '/en/smartphones',
        '/vi/real-estate-projects',
        '/smartphones?sort=top',
        '/smartphones#top',
        '/smartphones/',
      ]) {
        assert.equal(
          isSafeCategoryHref(safe),
          true,
          `Expected safe href "${safe}" to be accepted`
        );
        assert.equal(sanitizeCategoryHref(safe, 'smartphones'), safe);
      }

      const unsafeInputs: unknown[] = [
        null,
        undefined,
        123,
        {},
        '',
        '   ',
        'smartphones',
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        '  javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'https://rate.vn/smartphones',
        'http://evil.com/smartphones',
        '//evil.com/smartphones',
        '///evil.com/smartphones',
        '/\\evil.com/smartphones',
        '\\\\evil.com',
        '/smartphones\u0000',
        '/smartphones\r\n',
        '/smartphones\t',
        '/smartphones\u202E',
        '/smartphones\u200B',
        '/smartphones\uD800',
        '/smartphones\uDC00',
        '/smartphones with space',
        '../admin',
        '/../admin',
        '/smartphones/../admin',
        '/smartphones/..',
        '/smartphones/.',
        '/smartphones/./test',
        '/smartphones//admin',
        '/smartphones/%2e%2e/admin',
        '/smartphones/%2E%2E/admin',
        '/smartphones/%252e%252e/admin',
        '/smartphones/%2f..%2fadmin',
        '/smartphones/%5cadmin',
        '/smartphones/%E0%A4%A',
        `/${'a'.repeat(2_050)}`,
      ];

      for (const unsafe of unsafeInputs) {
        assert.equal(
          isSafeCategoryHref(unsafe),
          false,
          `Expected unsafe href ${JSON.stringify(unsafe)} to be rejected`
        );
        assert.equal(
          sanitizeCategoryHref(unsafe, 'smartphones'),
          '/smartphones',
          `Unsafe href ${JSON.stringify(unsafe)} must fall back to /smartphones`
        );
        assert.equal(
          sanitizeCategoryHref(unsafe, '../evil'),
          CANONICAL_CATEGORIES_PATH,
          `Unsafe href + unsafe fallbackSlug must fall back to ${CANONICAL_CATEGORIES_PATH}`
        );
      }
    });
  });

  describe('4. History API, Location, PopState, Timers, Focus, Query, and selectGroup guards', () => {
    it('wraps window.location, window.history, readCategoriesUrlStateFromLocation, syncCategoriesHistory, and subscribeCategoriesPopState in try/catch', async () => {
      const {
        safeReadCategoriesUrlState,
        safeSubscribeCategoriesPopState,
        safeSyncCategoriesUrl,
      } = await loadClientModule();

      const allowed = new Set<LeaderboardMacroGroupId>(['tech', 'foodStays']);

      // Throwing window.location getter
      const throwingLocationWin = {
        get location() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        get history() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        addEventListener() {
          throw new Error('addEventListener boom');
        },
        removeEventListener() {
          throw new Error('removeEventListener boom');
        },
      } as unknown as CategoriesWindowLike;

      assert.equal(
        safeReadCategoriesUrlState(allowed, throwingLocationWin),
        null
      );
      assert.equal(
        safeSyncCategoriesUrl(
          { group: 'tech', q: 'phone' },
          { allowedGroups: allowed, win: throwingLocationWin }
        ),
        false
      );

      // Throwing replaceState
      const throwingHistoryWin: CategoriesWindowLike = {
        location: {
          pathname: '/categories',
          search: '',
          hash: '',
        },
        history: {
          state: null,
          replaceState() {
            throw new DOMException('Quota exceeded', 'SecurityError');
          },
        },
        addEventListener() {},
        removeEventListener() {},
      };
      assert.equal(
        safeSyncCategoriesUrl(
          { group: 'tech', q: 'phone' },
          { allowedGroups: allowed, win: throwingHistoryWin }
        ),
        false
      );

      // Valid window read + sync
      const calls: Array<{ state: unknown; url: string }> = [];
      const historyToken = { keep: true };
      const validLoc: CategoriesLocationLike = {
        pathname: '/categories',
        search: '?group=tech&q=iphone',
        hash: '',
      };
      const validHist: CategoriesHistoryLike = {
        state: historyToken,
        replaceState(data, _unused, url) {
          calls.push({ state: data, url: String(url) });
        },
      };
      const validWin: CategoriesWindowLike = {
        location: validLoc,
        history: validHist,
        addEventListener() {},
        removeEventListener() {},
      };

      assert.deepEqual(safeReadCategoriesUrlState(allowed, validWin), {
        group: 'tech',
        q: 'iphone',
      });

      const lastKeyRef: { current: string | null } = { current: null };
      assert.equal(
        safeSyncCategoriesUrl(
          { group: 'foodStays', q: '  cafe\u0007  ' },
          {
            allowedGroups: allowed,
            lastLocationKeyRef: lastKeyRef,
            win: validWin,
          }
        ),
        true
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.state, historyToken);
      assert.equal(calls[0]?.url, '/categories?group=foodStays&q=cafe');

      // safeSubscribeCategoriesPopState catches throwing add/removeEventListener
      const unsubThrowing = safeSubscribeCategoriesPopState({
        win: throwingLocationWin,
        allowedGroups: allowed,
        onStateChange: () => {},
      });
      assert.doesNotThrow(() => unsubThrowing());

      // Throwing removeEventListener during cleanup is swallowed cleanly
      const throwingRemoveWin: CategoriesWindowLike = {
        location: validLoc,
        addEventListener() {},
        removeEventListener() {
          throw new Error('remove boom');
        },
      };
      const unsubThrowingCleanup = safeSubscribeCategoriesPopState({
        win: throwingRemoveWin,
        allowedGroups: allowed,
        onStateChange: () => {},
      });
      assert.doesNotThrow(() => unsubThrowingCleanup());
    });

    it('guards clearTimeout, setTimeout, mountedRef on debounced query sync, and searchInputRef.focus()', async () => {
      const { safeClearTimer, safeFocusElement, scheduleDebouncedQuerySync } =
        await loadClientModule();

      // safeClearTimer clears ref even when clearTimeout throws
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: 123 as unknown as ReturnType<typeof setTimeout>,
      };
      assert.doesNotThrow(() =>
        safeClearTimer(timerRef, () => {
          throw new Error('clearTimeout boom');
        })
      );
      assert.equal(timerRef.current, null);

      // scheduleDebouncedQuerySync respects mountedRef when unmounted BEFORE timer fires
      const scheduledCallbacks: Array<() => void> = [];
      let clearedCount = 0;
      const fakeTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const mountedRef = { current: true };
      const activeGroupRef: { current: CategoryGroupFilter } = {
        current: 'tech',
      };
      const synced: Array<{ group: CategoryGroupFilter; q: string }> = [];

      const ok1 = scheduleDebouncedQuerySync({
        timerRef: fakeTimerRef,
        mountedRef,
        activeGroupRef,
        nextQuery: '  first\uD800\u0000\uDC00  ',
        syncUrl: (group, q) => synced.push({ group, q }),
        setTimerFn: (cb) => {
          scheduledCallbacks.push(cb);
          return scheduledCallbacks.length as unknown as ReturnType<
            typeof setTimeout
          >;
        },
        clearTimerFn: () => {
          clearedCount += 1;
        },
      });
      assert.equal(ok1, true);
      assert.equal(scheduledCallbacks.length, 1);

      // Scheduling a second timer cancels the first
      const ok2 = scheduleDebouncedQuerySync({
        timerRef: fakeTimerRef,
        mountedRef,
        activeGroupRef,
        nextQuery: 'second',
        syncUrl: (group, q) => synced.push({ group, q }),
        setTimerFn: (cb) => {
          scheduledCallbacks.push(cb);
          return scheduledCallbacks.length as unknown as ReturnType<
            typeof setTimeout
          >;
        },
        clearTimerFn: () => {
          clearedCount += 1;
        },
      });
      assert.equal(ok2, true);
      assert.equal(clearedCount, 1);

      // Unmount BEFORE timer callback executes -> syncUrl must NOT run
      mountedRef.current = false;
      scheduledCallbacks[1]!();
      assert.equal(synced.length, 0);
      assert.equal(fakeTimerRef.current, null);

      // Scheduling while unmounted is a no-op
      assert.equal(
        scheduleDebouncedQuerySync({
          timerRef: fakeTimerRef,
          mountedRef,
          activeGroupRef,
          nextQuery: 'ignored',
          syncUrl: (group, q) => synced.push({ group, q }),
        }),
        false
      );

      // When mounted, timer executes and catches throwing syncUrl safely
      mountedRef.current = true;
      const throwingCallbacks: Array<() => void> = [];
      assert.equal(
        scheduleDebouncedQuerySync({
          timerRef: fakeTimerRef,
          mountedRef,
          activeGroupRef,
          nextQuery: 'phone',
          syncUrl: () => {
            throw new Error('sync boom');
          },
          setTimerFn: (cb) => {
            throwingCallbacks.push(cb);
            return 99 as unknown as ReturnType<typeof setTimeout>;
          },
        }),
        true
      );
      assert.doesNotThrow(() => throwingCallbacks[0]!());

      // Throwing setTimeout returns false without crashing
      assert.equal(
        scheduleDebouncedQuerySync({
          timerRef: fakeTimerRef,
          mountedRef,
          activeGroupRef,
          nextQuery: 'phone',
          syncUrl: () => {},
          setTimerFn: () => {
            throw new Error('setTimeout boom');
          },
        }),
        false
      );
      assert.equal(fakeTimerRef.current, null);

      // safeFocusElement guards null, missing focus, and throwing focus
      let focused = 0;
      assert.equal(
        safeFocusElement({
          focus() {
            focused += 1;
          },
        }),
        true
      );
      assert.equal(focused, 1);
      assert.equal(safeFocusElement(null), false);
      assert.equal(safeFocusElement(undefined), false);
      assert.equal(safeFocusElement({}), false);
      assert.equal(
        safeFocusElement({
          focus() {
            throw new Error('focus boom');
          },
        }),
        false
      );
    });

    it('clamps/sanitizes input queries and validates selectGroup against "all" or populated group IDs', async () => {
      const {
        resolveSelectableCategoryGroup,
        safeNormalizeCategorySearchText,
        sanitizeCategoriesInputQuery,
      } = await loadClientModule();

      // Preserves normal trailing space while typing multi-word queries
      assert.equal(sanitizeCategoriesInputQuery('dien '), 'dien ');
      // Strips lone surrogates BEFORE control/bidi chars so they cannot coalesce
      assert.equal(
        sanitizeCategoriesInputQuery('ok\uD800\u0000\uDC00\u202Eend'),
        'okend'
      );
      // UTF-16 safe clamping at MAX_CATEGORIES_QUERY_LENGTH
      const boundaryEmoji = `${'a'.repeat(MAX_CATEGORIES_QUERY_LENGTH - 1)}😀tail`;
      const clamped = sanitizeCategoriesInputQuery(boundaryEmoji);
      assert.equal(clamped.length, MAX_CATEGORIES_QUERY_LENGTH - 1);
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          clamped
        ),
        false
      );
      assert.equal(sanitizeCategoriesInputQuery(null), '');
      assert.equal(sanitizeCategoriesInputQuery(123), '');

      // safeNormalizeCategorySearchText
      assert.equal(safeNormalizeCategorySearchText('Điện thoại'), 'dien thoai');
      assert.equal(safeNormalizeCategorySearchText(null), '');

      // resolveSelectableCategoryGroup
      const populated = new Set<LeaderboardMacroGroupId>(['tech', 'foodStays']);
      assert.equal(resolveSelectableCategoryGroup('all', populated), 'all');
      assert.equal(resolveSelectableCategoryGroup('tech', populated), 'tech');
      assert.equal(
        resolveSelectableCategoryGroup('foodStays', populated),
        'foodStays'
      );
      // Unpopulated valid group falls back to 'all'
      assert.equal(
        resolveSelectableCategoryGroup('appliances', populated),
        'all'
      );
      // Invalid / hostile inputs fall back to 'all'
      for (const badGroup of [
        null,
        undefined,
        123,
        '',
        'unknown',
        '__proto__',
        'constructor',
        'prototype',
        'TECH',
      ]) {
        assert.equal(
          resolveSelectableCategoryGroup(badGroup, populated),
          'all',
          `group=${String(badGroup)} must resolve to "all"`
        );
      }
      // Throwing Set.has proxy falls back to 'all'
      const throwingSet = {
        has() {
          throw new Error('has boom');
        },
      } as unknown as ReadonlySet<LeaderboardMacroGroupId>;
      assert.equal(resolveSelectableCategoryGroup('tech', throwingSet), 'all');
    });
  });

  describe('5. Preservation invariants', () => {
    it('preserves zero next/navigation/Suspense/react-icons imports, categories-url helpers, data-* hooks, and source hygiene', () => {
      const clientSrc = readFileSync(clientPath, 'utf8');
      const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

      for (const [label, src] of [
        ['CategoriesDirectoryClient.tsx', clientSrc],
        ['categories-directory-client-wave162.test.ts', testSrc],
      ] as const) {
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          new RegExp(`/${'\\s*'}10\\b`, 'i').test(src),
          false,
          `${label} must contain zero ten-point rating strings`
        );
      }

      assert.equal(
        /\b(useSearchParams|useRouter|usePathname|router\.replace|Suspense)\b/.test(
          clientSrc
        ),
        false,
        'CategoriesDirectoryClient must not import next/navigation hooks or Suspense'
      );
      assert.equal(
        /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/.test(clientSrc),
        false,
        'CategoriesDirectoryClient must not import react-icons'
      );
      assert.match(
        clientSrc,
        /from\s+['"]@\/lib\/categories-url['"]/,
        'CategoriesDirectoryClient must keep importing URL helpers from @/lib/categories-url'
      );
      for (const marker of [
        'data-group-filter',
        'data-category-slug',
        'data-testid',
        'data-categories-reset',
        '<IntentLink',
        'hasUserSelectedGroupRef',
        'hasUserEditedQueryRef',
        'mountedRef',
      ]) {
        assert.ok(
          clientSrc.includes(marker),
          `CategoriesDirectoryClient must preserve ${marker}`
        );
      }
    });
  });
});
