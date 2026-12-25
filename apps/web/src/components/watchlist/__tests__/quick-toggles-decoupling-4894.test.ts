import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import { createRetryableModuleLoader } from '../../../lib/client-guards';
import {
  CANONICAL_CURRENCY_CATEGORY_SLUGS,
  listingCurrencyForCategory,
  resolveListingPriceCurrency,
} from '../../../lib/listing-price-currency';
import * as rateDomainShell from '../../../lib/rate-domain-shell';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
} from '../../../lib/rate-domain-shell';
import {
  CANONICAL_TRAY_CATEGORIES,
  COMPARE_TRAY_EVENT_NAME,
  COMPARE_TRAY_STORAGE_KEY,
  hasCompareTraySlug,
  isCanonicalTrayCategory,
  parseCompareTrayPresenceEntries,
} from '../../compare/compare-tray-presence';
import {
  normalizeCompareTrayItems,
  type CompareTrayItem,
} from '../../compare/compare-tray';
import {
  executeCompareQuickToggle,
  readPersistedCompareSelected,
} from '../../compare/CompareQuickToggle';
import {
  MAX_WATCHLIST_ITEMS as STORE_MAX_WATCHLIST_ITEMS,
  sanitizeWatchlistSlug,
} from '../watchlist-store';
import {
  MAX_WATCHLIST_ITEMS,
  MAX_WATCHLIST_JSON_DEPTH,
  MAX_WATCHLIST_STORAGE_BYTES,
  WATCHLIST_EVENT_NAME,
  WATCHLIST_STORAGE_KEY,
  hasWatchlistSlug,
  parseWatchlistHasSlug,
  parseWatchlistPresenceEntries,
  readWatchlistPresenceEntries,
  sanitizeWatchlistPresenceName,
  sanitizeWatchlistPresenceSlug,
  subscribeWatchlistPresence,
} from '../watchlist-presence';
import {
  executeWatchlistQuickToggle,
  normalizeQuickWatchlistSlug,
  readPersistedWatchlistWatched,
} from '../WatchlistQuickToggle';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..', '..');

interface CollectedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectRuntimeImports(relPath: string): CollectedImport[] {
  const source = readFileSync(join(webSrcDir, relPath), 'utf8');
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: relPath.endsWith('x'),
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
          specs.some(
            (s) =>
              isAstNode(s) &&
              (s.type !== 'ImportSpecifier' || s.isTypeOnly !== true)
          );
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function withMockWindow(
  seed: Record<string, string>,
  fn: (ctx: {
    store: Map<string, string>;
    activeListeners: Map<string, Set<EventListener>>;
    dispatch: (event: Event) => void;
  }) => void | Promise<void>
): Promise<void> {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const store = new Map<string, string>(Object.entries(seed));
  const activeListeners = new Map<string, Set<EventListener>>();

  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        return store.has(key) ? (store.get(key) ?? null) : null;
      },
      setItem(key: string, value: string) {
        store.set(key, String(value));
      },
      removeItem(key: string) {
        store.delete(key);
      },
    },
    addEventListener(type: string, listener: EventListener) {
      let set = activeListeners.get(type);
      if (!set) {
        set = new Set();
        activeListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      activeListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      const listeners = Array.from(activeListeners.get(event.type) ?? []);
      for (const listener of listeners) {
        listener(event);
      }
      return true;
    },
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  return Promise.resolve()
    .then(() =>
      fn({
        store,
        activeListeners,
        dispatch: (event) => mockWindow.dispatchEvent(event),
      })
    )
    .finally(() => {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    });
}

describe('DOS/Rate#4894: CompareQuickToggle & WatchlistQuickToggle decoupling', () => {
  it('keeps watchlist-presence.ts, listing-price-currency.ts, and quick toggles free of eager domain/store imports', () => {
    const watchlistPresenceImports = collectRuntimeImports(
      'components/watchlist/watchlist-presence.ts'
    );
    assert.deepEqual(
      watchlistPresenceImports,
      [{ specifier: '@/lib/client-guards', isDynamic: false }],
      'watchlist-presence.ts must import only dependency-free @/lib/client-guards'
    );

    const listingCurrencyImports = collectRuntimeImports(
      'lib/listing-price-currency.ts'
    );
    assert.deepEqual(
      listingCurrencyImports,
      [{ specifier: './client-guards', isDynamic: false }],
      'listing-price-currency.ts must import only dependency-free ./client-guards'
    );

    const compareQuickImports = collectRuntimeImports(
      'components/compare/CompareQuickToggle.tsx'
    );
    assert.ok(
      compareQuickImports.some(
        (i) => i.specifier === './compare-tray-presence' && !i.isDynamic
      ),
      'CompareQuickToggle.tsx must statically import ./compare-tray-presence'
    );
    assert.ok(
      compareQuickImports.some(
        (i) => i.specifier === './compare-tray' && i.isDynamic
      ),
      'CompareQuickToggle.tsx must dynamically import ./compare-tray'
    );
    assert.equal(
      compareQuickImports.some(
        (i) =>
          !i.isDynamic &&
          (i.specifier === './compare-tray' ||
            i.specifier.includes('rate-domain-shell'))
      ),
      false,
      'CompareQuickToggle.tsx must not statically import compare-tray or rate-domain-shell'
    );

    const watchlistQuickImports = collectRuntimeImports(
      'components/watchlist/WatchlistQuickToggle.tsx'
    );
    assert.ok(
      watchlistQuickImports.some(
        (i) => i.specifier === './watchlist-presence' && !i.isDynamic
      ),
      'WatchlistQuickToggle.tsx must statically import ./watchlist-presence'
    );
    assert.ok(
      watchlistQuickImports.some(
        (i) => i.specifier === '@/lib/listing-price-currency' && !i.isDynamic
      ),
      'WatchlistQuickToggle.tsx must statically import @/lib/listing-price-currency'
    );
    assert.ok(
      watchlistQuickImports.some(
        (i) => i.specifier === './watchlist-store' && i.isDynamic
      ),
      'WatchlistQuickToggle.tsx must dynamically import ./watchlist-store'
    );
    assert.equal(
      watchlistQuickImports.some(
        (i) =>
          !i.isDynamic &&
          (i.specifier === './watchlist-store' ||
            i.specifier.includes('rate-domain-shell'))
      ),
      false,
      'WatchlistQuickToggle.tsx must not statically import watchlist-store or rate-domain-shell'
    );

    // watchlist-store.ts must import shared constants from watchlist-presence.ts
    const watchlistStoreSrc = readFileSync(
      join(webSrcDir, 'components/watchlist/watchlist-store.ts'),
      'utf8'
    );
    assert.match(watchlistStoreSrc, /from '\.\/watchlist-presence'/);
    assert.match(watchlistStoreSrc, /WATCHLIST_STORAGE_KEY/);
    assert.match(watchlistStoreSrc, /WATCHLIST_EVENT_NAME/);
    assert.equal(WATCHLIST_STORAGE_KEY, 'rate_price_watchlist_v1');
    assert.equal(WATCHLIST_EVENT_NAME, 'rate:watchlist:change');
    assert.equal(MAX_WATCHLIST_ITEMS, STORE_MAX_WATCHLIST_ITEMS);

    // CompareTrayBar.tsx and compare-tray.ts must not duplicate CANONICAL_TRAY_CATEGORIES set literals.
    const trayBarSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareTrayBar.tsx'),
      'utf8'
    );
    const trayStoreSrc = readFileSync(
      join(webSrcDir, 'components/compare/compare-tray.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      trayBarSrc,
      /const CANONICAL_TRAY_CATEGORIES\b/,
      'CompareTrayBar.tsx must reuse shared CANONICAL_TRAY_CATEGORIES from compare-tray-presence.ts'
    );
    assert.doesNotMatch(
      trayStoreSrc,
      /const CANONICAL_TRAY_CATEGORIES\b/,
      'compare-tray.ts must reuse shared CANONICAL_TRAY_CATEGORIES from compare-tray-presence.ts'
    );

    // Per-slug busy guard and post-await transition reconciliation on both quick toggles
    const compareToggleSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareQuickToggle.tsx'),
      'utf8'
    );
    const watchlistToggleSrc = readFileSync(
      join(webSrcDir, 'components/watchlist/WatchlistQuickToggle.tsx'),
      'utf8'
    );
    assert.match(
      compareToggleSrc,
      /inFlightSlugsRef\s*=\s*useRef<Set<string>>\(new Set\(\)\)/
    );
    assert.match(
      watchlistToggleSrc,
      /inFlightSlugsRef\s*=\s*useRef<Set<string>>\(new Set\(\)\)/
    );
    assert.match(
      compareToggleSrc,
      /optimisticEntry\.slug === safeSlug \? optimisticEntry\.value : selected/
    );
    assert.match(
      watchlistToggleSrc,
      /optimisticEntry\.slug === safeSlug \? optimisticEntry\.value : watched/
    );
    assert.match(
      compareToggleSrc,
      /const reconciledSelected = readPersistedCompareSelected\(targetSlug\);\s*startToggleTransition\(\(\) => \{\s*setSelected\(reconciledSelected\);/
    );
    assert.match(
      watchlistToggleSrc,
      /const reconciledWatched = readPersistedWatchlistWatched\(targetSlug\);\s*startWatchTransition\(\(\) => \{\s*setWatched\(reconciledWatched\);/
    );
  });

  it('keeps CANONICAL_TRAY_CATEGORIES and CANONICAL_CURRENCY_CATEGORY_SLUGS in exact parity with ALL_CANONICAL_CATEGORY_SLUGS', () => {
    assert.equal(
      CANONICAL_TRAY_CATEGORIES.size,
      ALL_CANONICAL_CATEGORY_SLUGS.length
    );
    assert.deepEqual(
      Array.from(CANONICAL_TRAY_CATEGORIES).sort(),
      Array.from(ALL_CANONICAL_CATEGORY_SLUGS).sort()
    );
    assert.deepEqual(
      Array.from(CANONICAL_CURRENCY_CATEGORY_SLUGS).sort(),
      Array.from(ALL_CANONICAL_CATEGORY_SLUGS).sort()
    );
    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      assert.equal(isCanonicalTrayCategory(slug), true);
    }
    assert.equal(isCanonicalTrayCategory('unknown-category'), false);
    assert.equal(isCanonicalTrayCategory('__proto__'), false);
    assert.equal(isCanonicalTrayCategory(null), false);
  });

  it('preserves resolveListingPriceCurrency parity, precedence, and adversarial safety', () => {
    assert.equal(
      rateDomainShell.resolveListingPriceCurrency,
      resolveListingPriceCurrency
    );
    assert.equal(listingCurrencyForCategory('bank-savings'), 'PCT');
    assert.equal(listingCurrencyForCategory('smartphones'), 'VND');
    assert.equal(listingCurrencyForCategory(null), 'VND');

    // Explicit currency > offers > metadata.currency > master.metadata.currency > categorySlug > master
    assert.equal(
      resolveListingPriceCurrency({
        currency: 'pct',
        categorySlug: 'smartphones',
      }),
      'PCT'
    );
    assert.equal(
      resolveListingPriceCurrency({
        currency: 'VND',
        categorySlug: 'bank-savings',
      }),
      'VND'
    );
    assert.equal(
      resolveListingPriceCurrency({
        offers: [null, { currency: '  ' }, { currency: 'PCT' }],
        categorySlug: 'smartphones',
      }),
      'PCT'
    );
    assert.equal(
      resolveListingPriceCurrency({
        metadata: { currency: 'PCT' },
        categorySlug: 'smartphones',
      }),
      'PCT'
    );
    assert.equal(
      resolveListingPriceCurrency({
        master: { metadata: { currency: 'PCT' } },
        categorySlug: 'smartphones',
      }),
      'PCT'
    );
    assert.equal(
      resolveListingPriceCurrency({ categorySlug: 'bank-savings' }),
      'PCT'
    );

    // Master inference parity with getMasterProductCategorySlug across bank-savings,
    // credit-cards (including ACB/Vietcombank cards), and every canonical slug.
    const masterSamples = [
      {
        slug: 'vietcombank-savings-12m',
        name: 'Gửi tiết kiệm Vietcombank 12 tháng',
      },
      {
        slug: 'acb-term-deposit',
        name: 'Tiết kiệm trực tuyến ACB',
      },
      {
        slug: 'acb-visa-platinum',
        name: 'Thẻ tín dụng ACB Visa Platinum',
      },
      {
        slug: 'vietcombank-credit-card',
        name: 'Mở thẻ tín dụng Vietcombank Visa',
      },
      {
        slug: 'acb-bank',
        name: 'ACB',
        metadata: { category_slug: 'banks' },
      },
      {
        slug: 'acb-branch-hcm',
        name: 'ACB Chi nhánh Quận 1',
        specifications: { category_slug: 'bank-branches' },
      },
      {
        slug: 'custom-savings',
        name: 'Product X',
        specifications: { category_slug: 'bank-savings' },
      },
      {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
      },
    ] as const;

    for (const master of masterSamples) {
      const expected = listingCurrencyForCategory(
        getMasterProductCategorySlug(master)
      );
      assert.equal(
        resolveListingPriceCurrency({ master }),
        expected,
        `master parity failed for ${master.slug}`
      );
    }

    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      const expected = slug === 'bank-savings' ? 'PCT' : 'VND';
      assert.equal(
        resolveListingPriceCurrency({
          master: {
            slug: `acb-${slug}`,
            name: `ACB ${slug}`,
            metadata: { category_slug: slug },
          },
        }),
        expected,
        `canonical metadata.category_slug=${slug} must override ACB savings heuristic`
      );
    }

    // Adversarial inputs: revoked proxy, throwing getter, sparse offers array, lone surrogates
    assert.equal(
      resolveListingPriceCurrency(makeRevokedProxy({ currency: 'PCT' })),
      'VND'
    );
    assert.equal(
      resolveListingPriceCurrency({
        get currency(): string {
          throw new Error('boom');
        },
      }),
      'VND'
    );
    const sparseOffers = new Array<{ currency?: string }>(10_000_000);
    sparseOffers[9_999_999] = { currency: 'PCT' };
    assert.equal(resolveListingPriceCurrency({ offers: sparseOffers }), 'PCT');
    assert.equal(resolveListingPriceCurrency({ currency: 'P\uD800CT' }), 'PCT');
  });

  it('handles watchlist-presence parsing, slug parity, caching, and events fail-closed', async () => {
    // Slug sanitization parity with watchlist-store.ts
    for (const sample of [
      '  iphone-16-pro  ',
      '  Galaxy-S25\u0000\uD800\uDC00\uDC00  ',
      '__proto__',
      'constructor',
      'prototype',
      'Object.prototype',
      '',
      null,
      undefined,
      42,
    ]) {
      assert.equal(
        sanitizeWatchlistPresenceSlug(sample),
        sanitizeWatchlistSlug(sample)
      );
      assert.equal(
        normalizeQuickWatchlistSlug(sample),
        sanitizeWatchlistSlug(sample)
      );
    }

    assert.equal(
      sanitizeWatchlistPresenceName('  iPhone\u0000 16 \uD83D\uDCF1 '),
      'iPhone 16 \uD83D\uDCF1'
    );

    // Fail-closed edge cases
    assert.equal(parseWatchlistHasSlug(null, 'iphone-16'), false);
    assert.equal(parseWatchlistHasSlug('', 'iphone-16'), false);
    assert.equal(parseWatchlistHasSlug('{broken', 'iphone-16'), false);
    assert.equal(parseWatchlistHasSlug('{}', 'iphone-16'), false);
    assert.equal(
      parseWatchlistHasSlug(
        JSON.stringify([{ slug: 'iphone-16' }]),
        'iphone-16'
      ),
      false
    );
    assert.equal(
      parseWatchlistHasSlug(
        JSON.stringify([{ slug: '__proto__', name: 'Evil' }]),
        '__proto__'
      ),
      false
    );
    const tooDeep =
      '['.repeat(MAX_WATCHLIST_JSON_DEPTH + 2) +
      ']'.repeat(MAX_WATCHLIST_JSON_DEPTH + 2);
    assert.deepEqual(parseWatchlistPresenceEntries(tooDeep), []);
    const oversized = JSON.stringify([
      { slug: 'a', name: 'x'.repeat(MAX_WATCHLIST_STORAGE_BYTES) },
    ]);
    assert.deepEqual(parseWatchlistPresenceEntries(oversized), []);

    assert.deepEqual(
      parseWatchlistPresenceEntries(
        JSON.stringify([
          null,
          { slug: '__proto__', name: 'Bad' },
          { slug: 'iphone-16', name: 'iPhone 16' },
          { slug: 'iphone-16', name: 'Duplicate' },
          { slug: 'galaxy-s25', name: 'Galaxy S25' },
        ])
      ),
      [
        { slug: 'iphone-16', name: 'iPhone 16' },
        { slug: 'galaxy-s25', name: 'Galaxy S25' },
      ]
    );

    // SSR / no window returns false and no-op unsubscribe
    assert.equal(hasWatchlistSlug('iphone-16'), false);
    assert.deepEqual(readWatchlistPresenceEntries(), []);
    const ssrUnsub = subscribeWatchlistPresence(() => {});
    ssrUnsub();

    // Custom storage injection including throwing storage
    assert.equal(
      hasWatchlistSlug('pixel-9', {
        getItem: () => JSON.stringify([{ slug: 'pixel-9', name: 'Pixel 9' }]),
      }),
      true
    );
    assert.equal(
      hasWatchlistSlug('pixel-9', {
        getItem: () => {
          throw new Error('SecurityError');
        },
      }),
      false
    );

    await withMockWindow({}, ({ store, activeListeners, dispatch }) => {
      assert.equal(hasWatchlistSlug('iphone-16'), false);
      assert.equal(readPersistedWatchlistWatched('iphone-16'), false);

      let notifications = 0;
      const unsubThrowing = subscribeWatchlistPresence(() => {
        throw new Error('isolated subscriber failure');
      });
      const unsub = subscribeWatchlistPresence(() => {
        notifications += 1;
      });

      assert.equal(activeListeners.get(WATCHLIST_EVENT_NAME)?.size ?? 0, 1);
      assert.equal(activeListeners.get('storage')?.size ?? 0, 1);

      store.set(
        WATCHLIST_STORAGE_KEY,
        JSON.stringify([{ slug: 'iphone-16', name: 'iPhone 16' }])
      );
      dispatch(new CustomEvent(WATCHLIST_EVENT_NAME));
      assert.equal(notifications, 1);
      assert.equal(hasWatchlistSlug('iphone-16'), true);
      assert.equal(readPersistedWatchlistWatched('iphone-16'), true);
      assert.deepEqual(readWatchlistPresenceEntries(), [
        { slug: 'iphone-16', name: 'iPhone 16' },
      ]);

      // Unrelated storage key must not notify
      const unrelatedEvent = new Event('storage') as Event & { key?: string };
      unrelatedEvent.key = 'other_key';
      dispatch(unrelatedEvent);
      assert.equal(notifications, 1);

      // Matching storage event invalidates cache and notifies
      store.set(WATCHLIST_STORAGE_KEY, '[]');
      const matchingEvent = new Event('storage') as Event & { key?: string };
      matchingEvent.key = WATCHLIST_STORAGE_KEY;
      dispatch(matchingEvent);
      assert.equal(notifications, 2);
      assert.equal(hasWatchlistSlug('iphone-16'), false);

      // Clean unsubscribe detaches shared window listeners
      unsubThrowing();
      unsub();
      unsub();
      assert.equal(activeListeners.get(WATCHLIST_EVENT_NAME)?.size ?? 0, 0);
      assert.equal(activeListeners.get('storage')?.size ?? 0, 0);
    });
  });

  it('supports retryable click-to-toggle loading and error rollback for CompareQuickToggle and WatchlistQuickToggle', async () => {
    await withMockWindow({}, async ({ store }) => {
      // 1. CompareQuickToggle: first click hits chunk load error -> rolls back;
      //    second click retries, loads compare-tray, and adds the item.
      let compareAttempts = 0;
      const retryableCompareLoader = createRetryableModuleLoader(async () => {
        compareAttempts += 1;
        if (compareAttempts === 1) {
          throw new Error('ChunkLoadError: compare-tray offline');
        }
        return import('../../compare/compare-tray');
      });

      const sampleCompareItem = {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        brand: 'Apple',
        thumbnail: null,
        min_price: 28_990_000,
        categoryPath: '/smartphones',
      };

      const firstCompareOutcome = await executeCompareQuickToggle({
        item: sampleCompareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        loadCompareTray: retryableCompareLoader,
      });
      assert.deepEqual(firstCompareOutcome, {
        nextSelected: false,
        limitReached: false,
        rolledBack: true,
      });
      assert.equal(readPersistedCompareSelected('iphone-16-pro'), false);
      assert.equal(hasCompareTraySlug('iphone-16-pro'), false);

      const secondCompareOutcome = await executeCompareQuickToggle({
        item: sampleCompareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        loadCompareTray: retryableCompareLoader,
      });
      assert.deepEqual(secondCompareOutcome, {
        nextSelected: true,
        limitReached: false,
        rolledBack: false,
      });
      assert.equal(compareAttempts, 2);
      assert.equal(readPersistedCompareSelected('iphone-16-pro'), true);
      assert.ok(store.has(COMPARE_TRAY_STORAGE_KEY));

      // Third click reuses cached module (attempts stays 2) and removes item
      const thirdCompareOutcome = await executeCompareQuickToggle({
        item: sampleCompareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: true,
        loadCompareTray: retryableCompareLoader,
      });
      assert.deepEqual(thirdCompareOutcome, {
        nextSelected: false,
        limitReached: false,
        rolledBack: false,
      });
      assert.equal(compareAttempts, 2);
      assert.equal(readPersistedCompareSelected('iphone-16-pro'), false);

      // 2. WatchlistQuickToggle: first click hits chunk load error -> rolls back;
      //    second click retries, loads watchlist-store, and adds the item (with PCT support);
      //    third click removes the item using cached module.
      let watchlistAttempts = 0;
      const retryableWatchlistLoader = createRetryableModuleLoader(async () => {
        watchlistAttempts += 1;
        if (watchlistAttempts === 1) {
          throw new Error('ChunkLoadError: watchlist-store offline');
        }
        return import('../watchlist-store');
      });

      const sampleSavingsItem = {
        slug: 'vcb-savings-12m',
        name: 'Vietcombank 12M',
        brand: 'Vietcombank',
        thumbnail: null,
        min_price: 5.5,
        categoryPath: '/bank-savings',
      };

      const firstWatchOutcome = await executeWatchlistQuickToggle({
        item: sampleSavingsItem,
        safeSlug: 'vcb-savings-12m',
        safeName: 'Vietcombank 12M',
        baseWatched: false,
        currentlyWatched: false,
        desiredWatched: true,
        loadStore: retryableWatchlistLoader,
      });
      assert.deepEqual(firstWatchOutcome, {
        nextWatched: false,
        rolledBack: true,
      });
      assert.equal(readPersistedWatchlistWatched('vcb-savings-12m'), false);

      const secondWatchOutcome = await executeWatchlistQuickToggle({
        item: sampleSavingsItem,
        safeSlug: 'vcb-savings-12m',
        safeName: 'Vietcombank 12M',
        baseWatched: false,
        currentlyWatched: false,
        desiredWatched: true,
        loadStore: retryableWatchlistLoader,
      });
      assert.deepEqual(secondWatchOutcome, {
        nextWatched: true,
        rolledBack: false,
      });
      assert.equal(watchlistAttempts, 2);
      assert.equal(readPersistedWatchlistWatched('vcb-savings-12m'), true);
      const rawStoredWatchlist = store.get(WATCHLIST_STORAGE_KEY) ?? '[]';
      const parsedStored = JSON.parse(rawStoredWatchlist) as Array<{
        slug: string;
        currency?: string;
      }>;
      assert.equal(parsedStored[0]?.slug, 'vcb-savings-12m');
      assert.equal(parsedStored[0]?.currency, 'PCT');

      const thirdWatchOutcome = await executeWatchlistQuickToggle({
        item: sampleSavingsItem,
        safeSlug: 'vcb-savings-12m',
        safeName: 'Vietcombank 12M',
        baseWatched: true,
        currentlyWatched: true,
        desiredWatched: false,
        loadStore: retryableWatchlistLoader,
      });
      assert.deepEqual(thirdWatchOutcome, {
        nextWatched: false,
        rolledBack: false,
      });
      assert.equal(watchlistAttempts, 2);
      assert.equal(readPersistedWatchlistWatched('vcb-savings-12m'), false);

      // Chunk load error reconciles against live localStorage instead of stale baseWatched
      store.set(
        WATCHLIST_STORAGE_KEY,
        JSON.stringify([{ slug: 'vcb-savings-12m', name: 'Vietcombank 12M' }])
      );
      const liveReconciledOnError = await executeWatchlistQuickToggle({
        item: sampleSavingsItem,
        safeSlug: 'vcb-savings-12m',
        safeName: 'Vietcombank 12M',
        baseWatched: false,
        currentlyWatched: false,
        desiredWatched: true,
        loadStore: () => Promise.reject(new Error('ChunkLoadError: offline')),
      });
      assert.deepEqual(liveReconciledOnError, {
        nextWatched: true,
        rolledBack: true,
      });
    });
  });

  it('hardens Wave 113 quick-toggle concurrency and single-category tray invariants (DOS/Rate#4907)', async () => {
    // 1. compare-tray-presence enforces single-category normalization invariant
    //    matching normalizeCompareTrayItems() before building slug index and applying 4-item cap.
    const mixedTrayRaw = JSON.stringify([
      { slug: '', name: 'Broken First', categorySlug: 'laptops' },
      { slug: 'airpods-pro-2', name: 'AirPods Pro 2', categorySlug: 'earbuds' },
      { slug: 'iphone-16', name: 'iPhone 16', categorySlug: 'smartphones' },
      { slug: 'galaxy-s25', name: 'Galaxy S25', categoryPath: '/smartphones' },
      { slug: 'pixel-9', name: 'Pixel 9' }, // omitted category defaults to smartphones
      {
        slug: 'sony-wf-1000xm5',
        name: 'Sony WF-1000XM5',
        categoryPath: '/vi/earbuds/sony-wf-1000xm5',
      },
      {
        slug: 'bose-qc-ultra',
        name: 'Bose QC Ultra',
        categorySlug: 'invalid-cat',
        categoryPath: '/en/earbuds?sort=score',
      },
      {
        slug: 'galaxy-buds3-pro',
        name: 'Galaxy Buds3 Pro',
        categorySlug: 'earbuds',
      },
      {
        slug: 'marshall-minor-iv',
        name: 'Marshall Minor IV',
        categorySlug: 'earbuds',
      },
    ]);

    const presenceEntries = parseCompareTrayPresenceEntries(mixedTrayRaw);
    const fullNormalized = normalizeCompareTrayItems(
      JSON.parse(mixedTrayRaw) as CompareTrayItem[]
    );
    assert.deepEqual(
      presenceEntries.map((e) => e.slug),
      ['airpods-pro-2', 'sony-wf-1000xm5', 'bose-qc-ultra', 'galaxy-buds3-pro']
    );
    assert.deepEqual(
      presenceEntries.map((e) => e.slug),
      fullNormalized.map((e) => e.slug)
    );

    const mockMixedStorage = {
      getItem: (key: string) =>
        key === COMPARE_TRAY_STORAGE_KEY ? mixedTrayRaw : null,
    };
    assert.equal(hasCompareTraySlug('iphone-16', mockMixedStorage), false);
    assert.equal(hasCompareTraySlug('galaxy-s25', mockMixedStorage), false);
    assert.equal(hasCompareTraySlug('pixel-9', mockMixedStorage), false);
    assert.equal(
      hasCompareTraySlug('galaxy-buds3-pro', mockMixedStorage),
      true
    );
    assert.equal(
      hasCompareTraySlug('marshall-minor-iv', mockMixedStorage),
      false
    );

    // 2. CompareQuickToggle: cross-tab update during chunk load stays idempotent
    //    instead of flipping desiredSelected.
    await withMockWindow({}, async ({ store }) => {
      const compareItem = {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        brand: 'Apple',
        thumbnail: null,
        min_price: 28_990_000,
        categorySlug: 'smartphones' as const,
        categoryPath: '/smartphones',
      };

      let toggleCalls = 0;
      const realTray = await import('../../compare/compare-tray');
      const addWhileChunkLoadsOutcome = await executeCompareQuickToggle({
        item: compareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        desiredSelected: true,
        loadCompareTray: async () => {
          // Simulate another tab adding the exact item while chunk is loading.
          store.set(
            COMPARE_TRAY_STORAGE_KEY,
            JSON.stringify([
              {
                slug: 'iphone-16-pro',
                name: 'iPhone 16 Pro',
                categorySlug: 'smartphones',
              },
            ])
          );
          return {
            getCompareTray: realTray.getCompareTray,
            toggleCompareTrayItem: (it) => {
              toggleCalls += 1;
              return realTray.toggleCompareTrayItem(it);
            },
          };
        },
      });
      assert.equal(
        toggleCalls,
        0,
        'executeCompareQuickToggle must not flip an item already added by another tab'
      );
      assert.deepEqual(addWhileChunkLoadsOutcome, {
        nextSelected: true,
        limitReached: false,
        rolledBack: false,
      });
      assert.equal(readPersistedCompareSelected('iphone-16-pro'), true);

      // Symmetric case: user intends to remove while another tab already removed it.
      const removeWhileChunkLoadsOutcome = await executeCompareQuickToggle({
        item: compareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: true,
        desiredSelected: false,
        loadCompareTray: async () => {
          store.set(COMPARE_TRAY_STORAGE_KEY, '[]');
          return {
            getCompareTray: realTray.getCompareTray,
            toggleCompareTrayItem: (it) => {
              toggleCalls += 1;
              return realTray.toggleCompareTrayItem(it);
            },
          };
        },
      });
      assert.equal(
        toggleCalls,
        0,
        'executeCompareQuickToggle must not re-add an item already removed by another tab'
      );
      assert.deepEqual(removeWhileChunkLoadsOutcome, {
        nextSelected: false,
        limitReached: false,
        rolledBack: false,
      });
      assert.equal(readPersistedCompareSelected('iphone-16-pro'), false);

      // 3. CompareQuickToggle: concurrent tray mutation during toggle reconciles
      //    against latest persisted storage instead of stale outcome.added.
      const concurrentClearOutcome = await executeCompareQuickToggle({
        item: compareItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        desiredSelected: true,
        loadCompareTray: async () => ({
          getCompareTray: () => [],
          toggleCompareTrayItem: () => {
            // Simulate a concurrent clear/switch leaving storage empty even though
            // toggleCompareTrayItem returned added: true.
            store.set(COMPARE_TRAY_STORAGE_KEY, '[]');
            return {
              items: [compareItem],
              added: true,
              limitReached: false,
              persisted: true,
            };
          },
        }),
      });
      assert.deepEqual(concurrentClearOutcome, {
        nextSelected: false,
        limitReached: false,
        rolledBack: true,
      });

      // 4. WatchlistQuickToggle: skips upsertWatchlistItem when another tab already
      //    saved the slug during chunk load, preserving custom targetPrice.
      const realWatchlist = await import('../watchlist-store');
      let upsertCalls = 0;
      let removeCalls = 0;
      const customTargetPrice = 21_500_000;

      const preserveCustomTargetOutcome = await executeWatchlistQuickToggle({
        item: compareItem,
        safeSlug: 'iphone-16-pro',
        safeName: 'iPhone 16 Pro',
        baseWatched: false,
        currentlyWatched: false,
        desiredWatched: true,
        loadStore: async () => {
          // Simulate another tab saving a custom target price during chunk load.
          store.set(
            WATCHLIST_STORAGE_KEY,
            JSON.stringify([
              {
                slug: 'iphone-16-pro',
                name: 'iPhone 16 Pro',
                brand: 'Apple',
                categoryPath: '/smartphones',
                thumbnail: null,
                priceWhenAdded: 28_990_000,
                targetPrice: customTargetPrice,
                currency: 'VND',
                addedAt: '2026-12-25T00:00:00.000Z',
              },
            ])
          );
          return {
            computeWatchlistTargetPrice:
              realWatchlist.computeWatchlistTargetPrice,
            getWatchlist: realWatchlist.getWatchlist,
            removeWatchlistItem: (slug) => {
              removeCalls += 1;
              return realWatchlist.removeWatchlistItem(slug);
            },
            sanitizeWatchlistPrice: realWatchlist.sanitizeWatchlistPrice,
            upsertWatchlistItem: (entry) => {
              upsertCalls += 1;
              return realWatchlist.upsertWatchlistItem(entry);
            },
          };
        },
      });
      assert.equal(
        upsertCalls,
        0,
        'executeWatchlistQuickToggle must skip upsertWatchlistItem when slug already exists'
      );
      assert.deepEqual(preserveCustomTargetOutcome, {
        nextWatched: true,
        rolledBack: false,
      });
      const storedAfterConcurrentAdd = JSON.parse(
        store.get(WATCHLIST_STORAGE_KEY) ?? '[]'
      ) as Array<{ slug: string; targetPrice: number }>;
      assert.equal(
        storedAfterConcurrentAdd[0]?.targetPrice,
        customTargetPrice,
        'custom targetPrice saved in another tab must remain intact'
      );

      // Symmetric unwatch case: another tab already removed item during chunk load.
      const redundantUnwatchOutcome = await executeWatchlistQuickToggle({
        item: compareItem,
        safeSlug: 'iphone-16-pro',
        safeName: 'iPhone 16 Pro',
        baseWatched: true,
        currentlyWatched: true,
        desiredWatched: false,
        loadStore: async () => {
          store.set(WATCHLIST_STORAGE_KEY, '[]');
          return {
            computeWatchlistTargetPrice:
              realWatchlist.computeWatchlistTargetPrice,
            getWatchlist: realWatchlist.getWatchlist,
            removeWatchlistItem: (slug) => {
              removeCalls += 1;
              return realWatchlist.removeWatchlistItem(slug);
            },
            sanitizeWatchlistPrice: realWatchlist.sanitizeWatchlistPrice,
            upsertWatchlistItem: (entry) => {
              upsertCalls += 1;
              return realWatchlist.upsertWatchlistItem(entry);
            },
          };
        },
      });
      assert.equal(removeCalls, 0);
      assert.deepEqual(redundantUnwatchOutcome, {
        nextWatched: false,
        rolledBack: false,
      });
    });
  });

  it('enforces hygiene rules across all modified files (zero em/en-dashes, zero legacy brand)', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const files = [
      'lib/client-guards.ts',
      'lib/listing-price-currency.ts',
      'components/compare/compare-tray-presence.ts',
      'components/compare/CompareTrayBar.tsx',
      'components/compare/compare-tray.ts',
      'components/compare/CompareQuickToggle.tsx',
      'components/watchlist/watchlist-presence.ts',
      'components/watchlist/watchlist-store.ts',
      'components/watchlist/WatchlistQuickToggle.tsx',
      'components/watchlist/__tests__/quick-toggles-decoupling-4894.test.ts',
      'lib/__tests__/public-routes-domain-shell-decoupling-4881.test.ts',
    ] as const;
    for (const rel of files) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        forbiddenBrandRe.test(src),
        false,
        `${rel} must not contain legacy brand name`
      );
    }
    assert.equal(COMPARE_TRAY_EVENT_NAME, 'rate:compare-tray-change');
  });
});
