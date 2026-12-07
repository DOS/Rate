import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  MAX_COMPARE_ITEMS,
  clearCompareTray,
  getCompareTray,
  normalizeCompareTrayItems,
  normalizeTrayItem,
  parseTrayCategorySlugFromPath,
  sanitizeTrayPriceVnd,
  sanitizeTraySlug,
  sanitizeTrayText,
  setCompareTray,
  subscribeCompareTray,
  toggleCompareTrayItem,
  type CompareTrayItem,
} from '../compare/compare-tray';
import {
  buildCompareCategoryChips,
  type CompareCategoryTab,
} from '../compare/category-chips';
import { useDetailsDismiss } from '../elementary/use-details-dismiss';
import {
  selectVariant,
  useSelectedVariant,
} from '../product/item/selected-variant';
import {
  fetchDealRadar,
  useDealRadarIndex,
  useDealRadarPayload,
} from '../radar/use-deal-radar';
import {
  computeWatchlistTargetPrice,
  formatWatchlistPrice,
  getWatchlist,
  normalizeWatchlistItem,
  removeWatchlistItem,
  resolveWatchlistItemCurrentPrices,
  sanitizeWatchlistPrice,
  sanitizeWatchlistSlug,
  sanitizeWatchlistTargetPrice,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from '../watchlist/watchlist-store';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeSparseHoleWatcher(
  length: number,
  entries: Array<[number, unknown]>
): { proxy: unknown[]; holeReads: string[] } {
  const sparse = new Array<unknown>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    sparse[idx] = val;
    populated.add(String(idx));
  }
  const holeReads: string[] = [];
  const proxy = new Proxy(sparse, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^\d+$/.test(prop) &&
        !populated.has(prop)
      ) {
        holeReads.push(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, holeReads };
}

function withMockWindow(
  mockWindow: Record<string, unknown> | undefined,
  fn: () => void
): void {
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  if (mockWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
  }
  try {
    fn();
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

async function withMockFetch(
  mockFetch: unknown,
  fn: () => Promise<void>
): Promise<void> {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  if (mockFetch === undefined) {
    delete (globalThis as { fetch?: unknown }).fetch;
  } else {
    Object.defineProperty(globalThis, 'fetch', {
      value: mockFetch,
      configurable: true,
      writable: true,
    });
  }
  try {
    await fn();
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, 'fetch', originalDesc);
    } else {
      delete (globalThis as { fetch?: unknown }).fetch;
    }
  }
}

function createMemoryWindow(initialStorage: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initialStorage));
  const target = new EventTarget();
  const mockWindow = Object.assign(target, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  });
  return { mockWindow, store };
}

// ============================================================================
// 1. compare-tray.ts guards
// ============================================================================
{
  // UTF-16 surrogate-pair-safe truncation and lone-surrogate healing
  const emoji = '\u{1F4F1}'; // 2 UTF-16 code units
  const truncatedText = sanitizeTrayText(`A${emoji}B`, 2);
  assert.equal(LONE_SURROGATE_RE.test(truncatedText), false);
  assert.equal(truncatedText, 'A');

  const healedText = sanitizeTrayText('Phone \uD800 Pro \uDC00 Max', 100);
  assert.equal(LONE_SURROGATE_RE.test(healedText), false);
  assert.equal(healedText, 'Phone Pro Max');
  assert.equal(sanitizeTrayText('Hello', 0), '');
  assert.equal(sanitizeTrayText('Hello', Number.NaN), '');
  assert.equal(sanitizeTrayText('Hello', -5), '');

  const truncatedSlug = sanitizeTraySlug(`a${emoji}b`, 2);
  assert.equal(LONE_SURROGATE_RE.test(truncatedSlug), false);
  assert.equal(truncatedSlug, 'a');

  // Reserved prototype keys including Object.prototype
  for (const key of [
    '__proto__',
    'constructor',
    'prototype',
    'Object.prototype',
    '  object.prototype  ',
  ]) {
    assert.equal(sanitizeTraySlug(key), '');
  }

  // Numeric safety in sanitizeTrayPriceVnd
  assert.equal(Object.is(sanitizeTrayPriceVnd(-0), 0), true);
  assert.equal(sanitizeTrayPriceVnd(Number.NaN), 0);
  assert.equal(sanitizeTrayPriceVnd(Number.POSITIVE_INFINITY), 0);
  assert.equal(sanitizeTrayPriceVnd(Number.NEGATIVE_INFINITY), 0);
  assert.equal(sanitizeTrayPriceVnd(-1000), 0);
  assert.equal(sanitizeTrayPriceVnd(10_000_000_000_000), 0);
  assert.equal(sanitizeTrayPriceVnd('0x10'), 0);
  assert.equal(sanitizeTrayPriceVnd('+0x10'), 0);
  assert.equal(sanitizeTrayPriceVnd('0b1010'), 0);
  assert.equal(sanitizeTrayPriceVnd('0o77'), 0);
  assert.equal(sanitizeTrayPriceVnd('1000\uD800'), 0);
  assert.equal(sanitizeTrayPriceVnd(Symbol('price')), 0);
  assert.equal(sanitizeTrayPriceVnd(1_500_000), 1_500_000);
  assert.equal(sanitizeTrayPriceVnd('5.25', 'PCT'), 5.25);

  // parseTrayCategorySlugFromPath rejects lone surrogates and oversized paths
  assert.equal(parseTrayCategorySlugFromPath('/smartphones\uD800'), undefined);
  assert.equal(parseTrayCategorySlugFromPath(`/${'a'.repeat(600)}`), undefined);
  assert.equal(parseTrayCategorySlugFromPath('/vi/smartphones'), 'smartphones');

  // Revoked Proxy and throwing getters on normalizeTrayItem
  const revoked = makeRevokedProxy({ slug: 'iphone-16', name: 'iPhone 16' });
  const fromRevoked = normalizeTrayItem(revoked as unknown as CompareTrayItem);
  assert.equal(fromRevoked.slug, '');
  assert.equal(fromRevoked.name, '');

  const throwingItem: Record<string, unknown> = {};
  Object.defineProperty(throwingItem, 'slug', {
    enumerable: true,
    get() {
      throw new Error('boom slug');
    },
  });
  Object.defineProperty(throwingItem, 'min_price', {
    enumerable: true,
    get() {
      throw new Error('boom price');
    },
  });
  const fromThrowing = normalizeTrayItem(
    throwingItem as unknown as CompareTrayItem
  );
  assert.equal(fromThrowing.slug, '');
  assert.equal(fromThrowing.min_price, 0);

  // Sparse array safety with deterministic Proxy hole watcher
  const validItem: CompareTrayItem = {
    slug: 'iphone-16',
    name: 'iPhone 16',
    brand: 'Apple',
    thumbnail: null,
    min_price: 20_000_000,
    categorySlug: 'smartphones',
  };
  const { proxy: sparseTray, holeReads } = makeSparseHoleWatcher(10_000_000, [
    [42, validItem],
    [9_999_999, { ...validItem, slug: 'galaxy-s25', name: 'Galaxy S25' }],
  ]);
  const normalizedSparse = normalizeCompareTrayItems(
    sparseTray as unknown as CompareTrayItem[]
  );
  assert.equal(holeReads.length, 0, 'must never probe holes in sparse array');
  assert.equal(normalizedSparse.length, 2);
  assert.equal(normalizedSparse[0]!.slug, 'iphone-16');
  assert.equal(normalizedSparse[1]!.slug, 'galaxy-s25');
  assert.equal(
    normalizeCompareTrayItems(
      makeRevokedProxy([]) as unknown as CompareTrayItem[]
    ).length,
    0
  );

  // Safe localStorage: QuotaExceededError, SecurityError, corrupted & deeply nested JSON
  withMockWindow(
    {
      localStorage: {
        getItem() {
          throw new DOMException('SecurityError');
        },
        setItem() {
          throw new DOMException('QuotaExceededError');
        },
      },
      dispatchEvent() {
        throw new Error('dispatch blocked');
      },
      addEventListener() {
        throw new Error('listener blocked');
      },
    },
    () => {
      assert.deepEqual(getCompareTray(), []);
      const res = setCompareTray([validItem]);
      assert.equal(res.length, 1);
      clearCompareTray();
      const unsub = subscribeCompareTray(() => {});
      assert.equal(typeof unsub, 'function');
      unsub();
      const unsubInvalid = subscribeCompareTray(null as unknown as () => void);
      unsubInvalid();
    }
  );

  // Deeply nested JSON and oversized JSON rejected safely
  const deepJson = '['.repeat(200) + ']'.repeat(200);
  const { mockWindow: deepWin } = createMemoryWindow({
    rate_compare_tray_v1: deepJson,
  });
  withMockWindow(deepWin as unknown as Record<string, unknown>, () => {
    assert.deepEqual(getCompareTray(), []);
  });

  const oversizedJson = JSON.stringify([
    { ...validItem, name: 'x'.repeat(70_000) },
  ]);
  const { mockWindow: bigWin } = createMemoryWindow({
    rate_compare_tray_v1: oversizedJson,
  });
  withMockWindow(bigWin as unknown as Record<string, unknown>, () => {
    assert.deepEqual(getCompareTray(), []);
  });

  // Valid toggle flow up to MAX_COMPARE_ITEMS
  const { mockWindow: okWin } = createMemoryWindow();
  withMockWindow(okWin as unknown as Record<string, unknown>, () => {
    for (let i = 1; i <= MAX_COMPARE_ITEMS; i += 1) {
      const r = toggleCompareTrayItem({
        ...validItem,
        slug: `phone-${i}`,
        name: `Phone ${i}`,
      });
      assert.equal(r.added, true);
      assert.equal(r.limitReached, false);
    }
    const over = toggleCompareTrayItem({
      ...validItem,
      slug: 'phone-overflow',
      name: 'Phone Overflow',
    });
    assert.equal(over.added, false);
    assert.equal(over.limitReached, true);
  });
}

// ============================================================================
// 2. watchlist-store.ts guards
// ============================================================================
{
  // Numeric safety: Symbol, throwing valueOf, revoked Proxy, NaN, Infinity, -0, hex
  const throwingNum = {
    valueOf() {
      throw new Error('boom valueOf');
    },
  };
  const revokedNum = makeRevokedProxy({});

  for (const bad of [
    Symbol('x'),
    throwingNum,
    revokedNum,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -500,
    10_000_000_000_000,
    '0x20',
    '+0x20',
    '0b11',
    '0o77',
    '1000\uD800',
    true,
  ]) {
    assert.equal(sanitizeWatchlistPrice(bad), 0);
  }
  assert.equal(Object.is(sanitizeWatchlistPrice(-0), 0), true);
  assert.equal(sanitizeWatchlistPrice('20000000'), 20_000_000);
  assert.equal(sanitizeWatchlistPrice(5.45, 'PCT'), 5.45);

  assert.equal(
    computeWatchlistTargetPrice(20_000_000, Symbol('pct') as unknown as number),
    19_000_000
  );
  assert.equal(
    sanitizeWatchlistTargetPrice(Symbol('target'), 20_000_000, 'VND'),
    19_000_000
  );
  assert.equal(
    typeof formatWatchlistPrice(20_000_000, 'VND', 'vi\uD800', 'smartphones'),
    'string'
  );

  // Reserved keys rejected by sanitizeWatchlistSlug
  for (const badSlug of [
    '__proto__',
    'constructor',
    'prototype',
    'Object.prototype',
  ]) {
    assert.equal(sanitizeWatchlistSlug(badSlug), '');
  }

  // resolveWatchlistItemCurrentPrices with revoked Proxy and throwing getters
  const revokedItem = makeRevokedProxy({ priceWhenAdded: 1_000_000 });
  const resolvedRevoked = resolveWatchlistItemCurrentPrices(
    revokedItem as unknown as WatchlistItem,
    makeRevokedProxy({ current_min_price: 900_000 }),
    makeRevokedProxy({ min_price: 800_000 })
  );
  assert.deepEqual(resolvedRevoked, { currentMin: 0, currentMax: 0 });

  const throwingWatchItem: Record<string, unknown> = {};
  Object.defineProperty(throwingWatchItem, 'priceWhenAdded', {
    enumerable: true,
    get() {
      throw new Error('boom price');
    },
  });
  const resolvedThrowing = resolveWatchlistItemCurrentPrices(
    throwingWatchItem as unknown as WatchlistItem
  );
  assert.deepEqual(resolvedThrowing, { currentMin: 0, currentMax: 0 });

  // normalizeWatchlistItem with lone surrogates, emoji truncation, revoked Proxy
  const emoji = '\u{1F4F1}';
  const normEmoji = normalizeWatchlistItem({
    slug: 'iphone-16\uD800',
    name: `${'a'.repeat(299)}${emoji}`,
    brand: 'Apple\uDC00',
    categoryPath: '/smartphones',
    thumbnail: 'https://cdn2.cellphones.com.vn/test.jpg\uD800',
    priceWhenAdded: 20_000_000,
    targetPrice: 18_000_000,
    addedAt: 'not-a-date\uD800',
  });
  assert.equal(normEmoji.slug, 'iphone-16');
  assert.equal(LONE_SURROGATE_RE.test(normEmoji.name), false);
  assert.equal(normEmoji.name.length, 299);
  assert.equal(normEmoji.brand, 'Apple');
  assert.equal(LONE_SURROGATE_RE.test(normEmoji.addedAt), false);

  const normRevoked = normalizeWatchlistItem(
    makeRevokedProxy({}) as unknown as WatchlistItem
  );
  assert.equal(normRevoked.slug, '');
  assert.equal(normRevoked.priceWhenAdded, 0);

  // Safe localStorage on quota/security errors and deeply nested JSON
  withMockWindow(
    {
      localStorage: {
        getItem() {
          throw new DOMException('SecurityError');
        },
        setItem() {
          throw new DOMException('QuotaExceededError');
        },
      },
      dispatchEvent() {
        throw new Error('dispatch blocked');
      },
      addEventListener() {
        throw new Error('listener blocked');
      },
    },
    () => {
      assert.deepEqual(getWatchlist(), []);
      const upserted = upsertWatchlistItem({
        slug: 'iphone-16',
        name: 'iPhone 16',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: null,
        priceWhenAdded: 20_000_000,
        targetPrice: 18_000_000,
        addedAt: '2026-12-01T00:00:00.000Z',
      });
      assert.equal(upserted.length, 1);
      assert.deepEqual(removeWatchlistItem('iphone-16'), []);
      const unsub = subscribeWatchlist(() => {});
      unsub();
      subscribeWatchlist(null as unknown as () => void)();
    }
  );

  const { mockWindow: deepWatchWin } = createMemoryWindow({
    rate_price_watchlist_v1: '['.repeat(200) + ']'.repeat(200),
  });
  withMockWindow(deepWatchWin as unknown as Record<string, unknown>, () => {
    assert.deepEqual(getWatchlist(), []);
  });
}

// ============================================================================
// 3. category-chips.ts guards
// ============================================================================
{
  const validTabs: CompareCategoryTab[] = [
    { slug: 'smartphones', label: 'Smartphones' },
    { slug: 'tablets', label: 'Tablets' },
  ];

  // Sparse arrays for both tabs and basket with deterministic Proxy hole watcher
  const { proxy: sparseTabs, holeReads: tabHoles } = makeSparseHoleWatcher(
    10_000_000,
    [
      [1, validTabs[0]],
      [9_999_999, validTabs[1]],
    ]
  );
  const { proxy: sparseBasket, holeReads: basketHoles } = makeSparseHoleWatcher(
    10_000_000,
    [
      [5, { cat: 'smartphones' }],
      [5_000_000, { cat: 'smartphones' }],
      [9_999_998, { cat: 'tablets' }],
    ]
  );

  const chips = buildCompareCategoryChips(
    sparseTabs as unknown as CompareCategoryTab[],
    sparseBasket as unknown as Array<{ cat: string }>,
    (item) => item.cat,
    'smartphones'
  );
  assert.equal(tabHoles.length, 0, 'must never probe holes in sparse tabs');
  assert.equal(
    basketHoles.length,
    0,
    'must never probe holes in sparse basket'
  );
  assert.deepEqual(chips, [
    { slug: 'smartphones', label: 'Smartphones', count: 2, isActive: true },
    { slug: 'tablets', label: 'Tablets', count: 1, isActive: false },
  ]);

  // Revoked Proxy, throwing getters, throwing categoryOf, prototype keys, lone surrogates
  const throwingTab: Record<string, unknown> = {};
  Object.defineProperty(throwingTab, 'slug', {
    enumerable: true,
    get() {
      throw new Error('boom tab slug');
    },
  });
  const emoji = '\u{1F4F1}';
  const mixedTabs = [
    makeRevokedProxy({ slug: 'smartphones', label: 'Phones' }),
    throwingTab,
    { slug: '__proto__', label: 'Bad1' },
    { slug: 'constructor', label: 'Bad2' },
    { slug: 'prototype', label: 'Bad3' },
    { slug: 'Object.prototype', label: 'Bad4' },
    { slug: 'bad\uD800slug', label: 'Bad5' },
    { slug: 'laptops', label: `${'L'.repeat(199)}${emoji}\uDC00` },
  ];

  const guardedChips = buildCompareCategoryChips(
    mixedTabs as unknown as CompareCategoryTab[],
    [{ cat: 'laptops' }, makeRevokedProxy({ cat: 'laptops' })],
    (item) => (item as { cat: string }).cat,
    '__proto__'
  );
  assert.equal(guardedChips.length, 1);
  assert.equal(guardedChips[0]!.slug, 'laptops');
  assert.equal(guardedChips[0]!.count, 1);
  assert.equal(guardedChips[0]!.isActive, false);
  assert.equal(LONE_SURROGATE_RE.test(guardedChips[0]!.label), false);
  assert.equal(guardedChips[0]!.label.length, 199);

  // Non-array inputs and non-function categoryOf
  assert.deepEqual(
    buildCompareCategoryChips(
      makeRevokedProxy([]) as unknown as CompareCategoryTab[],
      makeRevokedProxy([]),
      null as unknown as (item: unknown) => string,
      null
    ),
    []
  );
}

// ============================================================================
// 4. selected-variant.ts guards
// ============================================================================
{
  // SSR / missing window safety
  withMockWindow(undefined, () => {
    selectVariant('256gb'); // must not throw
  });

  // Sparse array & revoked Proxy in useSelectedVariant during SSR render
  const { proxy: sparseKeys, holeReads: keyHoles } = makeSparseHoleWatcher(
    10_000_000,
    [[100, '256gb']]
  );
  function VariantHarness({
    keys,
    defaultKey,
  }: {
    keys: readonly string[];
    defaultKey: string;
  }) {
    const val = useSelectedVariant(keys, defaultKey);
    return React.createElement('span', null, val);
  }
  const html1 = renderToStaticMarkup(
    React.createElement(VariantHarness, {
      keys: sparseKeys as unknown as string[],
      defaultKey: '128gb',
    })
  );
  assert.equal(keyHoles.length, 0);
  assert.equal(html1, '<span>128gb</span>');

  const html2 = renderToStaticMarkup(
    React.createElement(VariantHarness, {
      keys: makeRevokedProxy(['128gb']) as unknown as string[],
      defaultKey: null as unknown as string,
    })
  );
  assert.equal(html2, '<span></span>');

  // selectVariant rejects invalid/reserved keys and survives SecurityError
  const replacedUrls: string[] = [];
  let dispatchedCount = 0;
  withMockWindow(
    {
      location: { href: 'https://rate.vn/smartphones/iphone-16', search: '' },
      history: {
        state: null,
        replaceState(_state: unknown, _title: string, url: URL) {
          replacedUrls.push(url.toString());
        },
      },
      dispatchEvent() {
        dispatchedCount += 1;
        return true;
      },
    },
    () => {
      selectVariant('__proto__');
      selectVariant('bad\u0000key');
      selectVariant(null as unknown as string);
      assert.equal(replacedUrls.length, 0);
      assert.equal(dispatchedCount, 0);

      selectVariant(' 256GB ');
      assert.equal(replacedUrls.length, 1);
      assert.equal(
        replacedUrls[0],
        'https://rate.vn/smartphones/iphone-16?v=256gb'
      );
      assert.equal(dispatchedCount, 1);
    }
  );

  withMockWindow(
    {
      location: { href: 'https://rate.vn/smartphones/iphone-16', search: '' },
      history: {
        state: null,
        replaceState() {
          throw new DOMException('SecurityError');
        },
      },
      dispatchEvent() {
        throw new Error('dispatch blocked');
      },
    },
    () => {
      selectVariant('512gb'); // must not throw
    }
  );
}

// ============================================================================
// 5. use-details-dismiss.ts guards (SSR safety)
// ============================================================================
{
  function DismissHarness() {
    const { ref, close } = useDetailsDismiss();
    close(); // safe when ref.current is null
    return React.createElement('details', { ref }, 'Menu');
  }
  const html = renderToStaticMarkup(React.createElement(DismissHarness));
  assert.equal(html, '<details>Menu</details>');
}

// ============================================================================
// 6. use-deal-radar.ts guards
// ============================================================================
async function testDealRadar() {
  // Missing fetch
  await withMockFetch(undefined, async () => {
    const res = await fetchDealRadar();
    assert.equal(res, null);
  });

  // Synchronous throw from fetch
  await withMockFetch(
    () => {
      throw new Error('sync fetch failure');
    },
    async () => {
      const res = await fetchDealRadar();
      assert.equal(res, null);
    }
  );

  // Non-ok response with throwing body.cancel
  await withMockFetch(
    async () => ({
      ok: false,
      body: {
        cancel() {
          throw new Error('cancel failed');
        },
      },
    }),
    async () => {
      const res = await fetchDealRadar();
      assert.equal(res, null);
    }
  );

  // Valid payload succeeds and resolves cleanly
  await withMockFetch(
    async () => ({
      ok: true,
      async json() {
        return {
          data: {
            genuineDeals: [],
            fakeSaleTraps: [],
            priceSpreadLeaders: [],
          },
        };
      },
    }),
    async () => {
      const res = await fetchDealRadar();
      assert.ok(res !== null);
      assert.deepEqual(res.genuineDeals, []);
    }
  );

  // Hooks with revoked Proxy initial payload do not throw on SSR render
  function RadarHarness({ initial }: { initial: unknown }) {
    const payload = useDealRadarPayload(
      initial as Parameters<typeof useDealRadarPayload>[0]
    );
    const index = useDealRadarIndex(
      initial as Parameters<typeof useDealRadarIndex>[0]
    );
    return React.createElement(
      'div',
      null,
      `${payload === null ? 'null' : 'ok'}:${index.size}`
    );
  }
  const html = renderToStaticMarkup(
    React.createElement(RadarHarness, {
      initial: makeRevokedProxy({ genuineDeals: [] }),
    })
  );
  assert.equal(html, '<div>null:0</div>');
}

testDealRadar()
  .then(() => {
    console.log('✅ component-stores-helpers-guards passed');
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
