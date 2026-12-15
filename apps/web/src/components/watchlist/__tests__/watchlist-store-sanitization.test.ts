import assert from 'node:assert/strict';
import {
  getWatchlist,
  normalizeWatchlistItem,
  removeWatchlistItem,
  sanitizeWatchlistSlug,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from '../watchlist-store';

function withMockWindow(
  initialStorage: Record<string, string>,
  fn: (store: Map<string, string>) => void
) {
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const store = new Map<string, string>(Object.entries(initialStorage));
  const mockTarget = new EventTarget();
  const mockWindow = Object.assign(mockTarget, {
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
  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  try {
    fn(store);
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

// 1. Reserved prototype keys rejected by sanitizeWatchlistSlug
for (const badSlug of [
  '__proto__',
  'constructor',
  'prototype',
  '  __PROTO__  ',
  'Constructor\u0000',
  '  prototype\t',
]) {
  assert.equal(
    sanitizeWatchlistSlug(badSlug),
    '',
    `sanitizeWatchlistSlug must reject reserved key ${JSON.stringify(badSlug)}`
  );
}
assert.equal(sanitizeWatchlistSlug('  iphone-16\u0000  '), 'iphone-16');

// 2. Unknown / injected properties parsed via JSON.parse are stripped by normalizeWatchlistItem
{
  const parsed = JSON.parse(
    '{"slug":"iphone-16","name":"iPhone 16","brand":"Apple","categoryPath":"/smartphones","thumbnail":"https://cdn2.cellphones.com.vn/media/catalog/product/i/p/iphone-16.jpg","priceWhenAdded":21990000,"targetPrice":19900000,"currency":"VND","addedAt":"2026-12-01T00:00:00.000Z","extra":"evil","constructor":"bad","__proto__":{"polluted":true}}'
  ) as WatchlistItem;

  const normalized = normalizeWatchlistItem(parsed);
  assert.equal(normalized.slug, 'iphone-16');
  assert.equal(normalized.name, 'iPhone 16');
  assert.equal(normalized.brand, 'Apple');
  assert.equal(normalized.categoryPath, '/smartphones');
  assert.equal(normalized.priceWhenAdded, 21_990_000);
  assert.equal(normalized.targetPrice, 19_900_000);
  assert.equal(normalized.currency, 'VND');
  assert.equal(normalized.addedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(
    Object.prototype.hasOwnProperty.call(normalized, 'extra'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(normalized, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(normalized, '__proto__'),
    false
  );
  assert.equal('polluted' in normalized, false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
}

// 3. Non-string thumbnail is rejected (never forwarded)
{
  const nonStringThumb = normalizeWatchlistItem({
    slug: 'custom-unmapped-watch-item',
    name: 'Custom Watch Item',
    brand: 'Acme',
    categoryPath: '/earbuds',
    thumbnail: ['https://evil.example/x.png'] as unknown as string,
    priceWhenAdded: 2_000_000,
    targetPrice: 1_800_000,
    addedAt: '2026-12-01T00:00:00.000Z',
  });
  assert.equal(nonStringThumb.thumbnail, null);
}

// 4. Array-masquerading and non-plain objects are rejected by normalizeWatchlistItem
{
  const arrayMasquerade = Object.assign([], {
    slug: 'iphone-16',
    name: 'iPhone 16',
    brand: 'Apple',
    categoryPath: '/smartphones',
    thumbnail:
      'https://cdn2.cellphones.com.vn/media/catalog/product/i/p/iphone-16.jpg',
    priceWhenAdded: 20_000_000,
    targetPrice: 18_000_000,
    addedAt: '2026-12-01T00:00:00.000Z',
  }) as unknown as WatchlistItem;

  const normalizedArr = normalizeWatchlistItem(arrayMasquerade);
  assert.equal(normalizedArr.slug, '');
  assert.equal(normalizedArr.name, '');
  assert.equal(normalizedArr.thumbnail, null);
  assert.equal(normalizedArr.priceWhenAdded, 0);
  assert.equal(normalizedArr.targetPrice, 0);

  const normalizedDate = normalizeWatchlistItem(
    Object.assign(new Date(), {
      slug: 'iphone-16',
      name: 'iPhone 16',
    }) as unknown as WatchlistItem
  );
  assert.equal(normalizedDate.slug, '');
  assert.equal(normalizedDate.name, '');
}

// 5. getWatchlist rejects arrays, reserved slugs, and strips injected JSON properties
withMockWindow(
  {
    rate_price_watchlist_v1: JSON.stringify([
      ['array-item'],
      JSON.parse(
        '{"slug":"__proto__","name":"Proto","brand":"Bad","categoryPath":"/smartphones","thumbnail":null,"priceWhenAdded":1000000,"targetPrice":900000,"addedAt":"2026-12-01T00:00:00.000Z"}'
      ),
      JSON.parse(
        '{"slug":"constructor","name":"Ctor","brand":"Bad","categoryPath":"/smartphones","thumbnail":null,"priceWhenAdded":1000000,"targetPrice":900000,"addedAt":"2026-12-01T00:00:00.000Z"}'
      ),
      JSON.parse(
        '{"slug":"prototype","name":"ProtoProp","brand":"Bad","categoryPath":"/smartphones","thumbnail":null,"priceWhenAdded":1000000,"targetPrice":900000,"addedAt":"2026-12-01T00:00:00.000Z"}'
      ),
      JSON.parse(
        '{"slug":"custom-earbud-pro","name":"Custom Earbud Pro","brand":"Acme","categoryPath":"/earbuds","thumbnail":"https://cdn2.cellphones.com.vn/media/catalog/product/a/b/ab.jpg","priceWhenAdded":1500000,"targetPrice":1200000,"currency":"VND","addedAt":"2026-12-01T00:00:00.000Z","extra":"evil","constructor":"bad","__proto__":{"polluted":true}}'
      ),
    ]),
  },
  () => {
    const list = getWatchlist();
    assert.equal(list.length, 1);
    const [item] = list;
    assert.ok(item);
    assert.equal(item.slug, 'custom-earbud-pro');
    assert.equal(item.name, 'Custom Earbud Pro');
    assert.equal(item.brand, 'Acme');
    assert.equal(item.categoryPath, '/earbuds');
    assert.equal(
      item.thumbnail,
      'https://cdn2.cellphones.com.vn/media/catalog/product/a/b/ab.jpg'
    );
    assert.equal(item.priceWhenAdded, 1_500_000);
    assert.equal(item.targetPrice, 1_200_000);
    assert.equal(item.currency, 'VND');
    assert.equal(item.addedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'extra'), false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(item, 'constructor'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(item, '__proto__'),
      false
    );
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  }
);

// 6. Valid round-trip (VND + PCT + thumbnail + targetPrice) via upsertWatchlistItem / getWatchlist
withMockWindow({}, () => {
  const pctItem: WatchlistItem = {
    slug: 'vietcombank-12m',
    name: 'Vietcombank 12M',
    brand: 'Vietcombank',
    categoryPath: '/bank-savings',
    thumbnail:
      'https://cdn2.cellphones.com.vn/media/catalog/product/v/c/vcb.jpg',
    priceWhenAdded: 5.5,
    targetPrice: 5.15,
    currency: 'PCT',
    addedAt: '2026-12-02T10:30:00.000Z',
  };
  upsertWatchlistItem(pctItem);
  assert.deepEqual(getWatchlist(), [pctItem]);

  const afterReservedUpsert = upsertWatchlistItem({
    ...pctItem,
    slug: 'constructor',
  });
  assert.deepEqual(afterReservedUpsert, [pctItem]);
});

function withTrackedMockWindow(
  initialStorage: Record<string, string>,
  fn: (ctx: {
    store: Map<string, string>;
    mockWindow: EventTarget & {
      localStorage: {
        getItem: (key: string) => string | null;
        setItem: (key: string, value: string) => void;
        removeItem: (key: string) => void;
        clear: () => void;
      };
    };
    activeListeners: Map<string, Set<EventListenerOrEventListenerObject>>;
    getAddCount: () => number;
    getRemoveCount: () => number;
  }) => void
) {
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const store = new Map<string, string>(Object.entries(initialStorage));
  const activeListeners = new Map<
    string,
    Set<EventListenerOrEventListenerObject>
  >();
  let addCount = 0;
  let removeCount = 0;
  const mockTarget = new EventTarget();
  const origAdd = mockTarget.addEventListener.bind(mockTarget);
  const origRemove = mockTarget.removeEventListener.bind(mockTarget);
  const mockWindow = Object.assign(mockTarget, {
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) {
      if (listener) {
        addCount += 1;
        let bucket = activeListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          activeListeners.set(type, bucket);
        }
        bucket.add(listener);
      }
      origAdd(type, listener, options);
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions
    ) {
      if (listener) {
        removeCount += 1;
        activeListeners.get(type)?.delete(listener);
      }
      origRemove(type, listener, options);
    },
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
  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  try {
    fn({
      store,
      mockWindow,
      activeListeners,
      getAddCount: () => addCount,
      getRemoveCount: () => removeCount,
    });
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

function withJsonParseCounter<T>(fn: (getCount: () => number) => T): T {
  const originalParse = JSON.parse;
  let count = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    count += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;
  try {
    return fn(() => count);
  } finally {
    JSON.parse = originalParse;
  }
}

// 7. Raw-string snapshot cache: 24+ sequential reads invoke JSON.parse at most once and isolate mutations (DOS/Rate#4045)
{
  const seedRaw = JSON.stringify([
    {
      slug: 'watch-phone-alpha',
      name: 'Watch Phone Alpha',
      brand: 'Acme',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 19_000_000,
      targetPrice: 18_000_000,
      currency: 'VND',
      addedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      slug: 'watch-phone-beta',
      name: 'Watch Phone Beta',
      brand: 'Acme',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 22_000_000,
      targetPrice: 20_500_000,
      currency: 'VND',
      addedAt: '2026-12-02T00:00:00.000Z',
    },
  ]);

  withTrackedMockWindow({ rate_price_watchlist_v1: seedRaw }, ({ store }) => {
    withJsonParseCounter((getParseCount) => {
      const reads: WatchlistItem[][] = [];
      for (let i = 0; i < 30; i += 1) {
        reads.push(getWatchlist());
      }
      assert.equal(
        getParseCount(),
        1,
        '30 sequential getWatchlist() reads with unchanged raw string must invoke JSON.parse once'
      );
      assert.equal(reads[0]!.length, 2);
      assert.equal(reads[29]![0]!.slug, 'watch-phone-alpha');

      // Caller mutation of returned array or item cannot poison cached snapshot
      const first = reads[0]!;
      first[0]!.name = 'MUTATED';
      first.push({
        slug: 'poisoned',
        name: 'Poisoned',
        brand: 'Bad',
        categoryPath: '/smartphones',
        thumbnail: null,
        priceWhenAdded: 1,
        targetPrice: 1,
        addedAt: '2026-12-01T00:00:00.000Z',
      });
      const freshAfterMutation = getWatchlist();
      assert.equal(
        getParseCount(),
        1,
        'cached read after caller mutation must still hit snapshot cache'
      );
      assert.equal(freshAfterMutation.length, 2);
      assert.equal(freshAfterMutation[0]!.name, 'Watch Phone Alpha');

      // Direct localStorage mutation without event invalidates cache by raw-string mismatch
      store.set(
        'rate_price_watchlist_v1',
        JSON.stringify([
          {
            slug: 'watch-phone-gamma',
            name: 'Watch Phone Gamma',
            brand: 'Acme',
            categoryPath: '/smartphones',
            thumbnail: null,
            priceWhenAdded: 25_000_000,
            targetPrice: 23_000_000,
            currency: 'VND',
            addedAt: '2026-12-03T00:00:00.000Z',
          },
        ])
      );
      const afterDirectChange = getWatchlist();
      assert.equal(
        getParseCount(),
        2,
        'direct localStorage string change must re-parse once'
      );
      assert.equal(afterDirectChange.length, 1);
      assert.equal(afterDirectChange[0]!.slug, 'watch-phone-gamma');
      for (let i = 0; i < 24; i += 1) {
        assert.equal(getWatchlist()[0]!.slug, 'watch-phone-gamma');
      }
      assert.equal(
        getParseCount(),
        2,
        '24 reads after direct change must stay cached'
      );

      // upsertWatchlistItem and removeWatchlistItem warm cache and isolate returned mutations
      const afterUpsert = upsertWatchlistItem({
        slug: 'watch-phone-delta',
        name: 'Watch Phone Delta',
        brand: 'Acme',
        categoryPath: '/smartphones',
        thumbnail: null,
        priceWhenAdded: 16_000_000,
        targetPrice: 15_000_000,
        currency: 'VND',
        addedAt: '2026-12-04T00:00:00.000Z',
      });
      afterUpsert[0]!.name = 'MUTATED_AFTER_UPSERT';
      for (let i = 0; i < 24; i += 1) {
        const snap = getWatchlist();
        assert.equal(snap.length, 2);
        assert.equal(snap[0]!.name, 'Watch Phone Delta');
      }
      assert.equal(
        getParseCount(),
        2,
        'upsertWatchlistItem must warm cache without triggering extra JSON.parse calls'
      );

      const afterRemove = removeWatchlistItem('watch-phone-delta');
      assert.equal(afterRemove.length, 1);
      assert.equal(getWatchlist()[0]!.slug, 'watch-phone-gamma');
      assert.equal(getParseCount(), 2);

      // Missing/empty storage never invokes JSON.parse
      store.delete('rate_price_watchlist_v1');
      for (let i = 0; i < 24; i += 1) {
        assert.deepEqual(getWatchlist(), []);
      }
      assert.equal(
        getParseCount(),
        2,
        'empty localStorage reads must never invoke JSON.parse'
      );
    });
  });
}

// 8. Multiplexed subscriber registry: at most 1 shared listener pair on window for 24+ subscribers, clean teardown, and error isolation (DOS/Rate#4045)
{
  withTrackedMockWindow(
    {},
    ({ store, mockWindow, activeListeners, getAddCount, getRemoveCount }) => {
      const counts = new Array<number>(24).fill(0);
      const unsubs: Array<() => void> = [];

      // First subscriber throws to verify error isolation across sibling subscribers
      unsubs.push(
        subscribeWatchlist(() => {
          counts[0]! += 1;
          throw new Error('watchlist subscriber 0 boom');
        })
      );
      for (let i = 1; i < 24; i += 1) {
        const idx = i;
        unsubs.push(
          subscribeWatchlist(() => {
            counts[idx]! += 1;
          })
        );
      }

      assert.equal(
        activeListeners.get('rate:watchlist:change')?.size ?? 0,
        1,
        '24 subscribers must attach exactly 1 custom-event listener on window'
      );
      assert.equal(
        activeListeners.get('storage')?.size ?? 0,
        1,
        '24 subscribers must attach exactly 1 storage listener on window'
      );
      assert.equal(getAddCount(), 2);

      // Same-tab store write notifies all 24 subscribers (even when subscriber 0 throws)
      // and warms the snapshot cache so 24 reads trigger 0 JSON.parse calls
      withJsonParseCounter((getParseCount) => {
        upsertWatchlistItem({
          slug: 'multiplex-watch',
          name: 'Multiplex Watch',
          brand: 'Acme',
          categoryPath: '/smartphones',
          thumbnail: null,
          priceWhenAdded: 10_000_000,
          targetPrice: 9_000_000,
          currency: 'VND',
          addedAt: '2026-12-05T00:00:00.000Z',
        });
        for (let i = 0; i < 24; i += 1) {
          assert.equal(counts[i], 1);
          assert.equal(getWatchlist()[0]!.slug, 'multiplex-watch');
        }
        assert.equal(getParseCount(), 0);
      });

      // Unrelated storage key event is ignored
      const unrelatedEvent = Object.assign(new Event('storage'), {
        key: 'rate_compare_tray_v1',
      });
      mockWindow.dispatchEvent(unrelatedEvent);
      assert.equal(counts[1], 1);

      // Matching cross-tab storage event invalidates cache and notifies all subscribers
      store.set(
        'rate_price_watchlist_v1',
        JSON.stringify([
          {
            slug: 'cross-tab-watch',
            name: 'Cross Tab Watch',
            brand: 'Acme',
            categoryPath: '/smartphones',
            thumbnail: null,
            priceWhenAdded: 12_000_000,
            targetPrice: 11_000_000,
            currency: 'VND',
            addedAt: '2026-12-06T00:00:00.000Z',
          },
        ])
      );
      const matchingEvent = Object.assign(new Event('storage'), {
        key: 'rate_price_watchlist_v1',
      });
      mockWindow.dispatchEvent(matchingEvent);
      assert.equal(counts[1], 2);
      assert.equal(getWatchlist()[0]!.slug, 'cross-tab-watch');

      // Storage clear event (key: null) also notifies subscribers
      store.clear();
      const clearEvent = Object.assign(new Event('storage'), { key: null });
      mockWindow.dispatchEvent(clearEvent);
      assert.equal(counts[1], 3);
      assert.deepEqual(getWatchlist(), []);

      // Duplicate callback reference subscriptions unsubscribe independently
      let sharedCbCount = 0;
      const sharedCb = () => {
        sharedCbCount += 1;
      };
      const dupUnsub1 = subscribeWatchlist(sharedCb);
      const dupUnsub2 = subscribeWatchlist(sharedCb);
      dupUnsub1();
      dupUnsub1(); // idempotent repeat call
      mockWindow.dispatchEvent(new Event('storage'));
      assert.equal(
        sharedCbCount,
        1,
        'unsubscribing first duplicate registration must keep second registration active'
      );
      dupUnsub2();

      // Unsubscribing all subscribers detaches both window listeners cleanly
      for (const unsub of unsubs) {
        unsub();
        unsub(); // idempotent
      }
      assert.equal(
        activeListeners.get('rate:watchlist:change')?.size ?? 0,
        0,
        'custom-event listener must detach when subscriber set becomes empty'
      );
      assert.equal(
        activeListeners.get('storage')?.size ?? 0,
        0,
        'storage listener must detach when subscriber set becomes empty'
      );
      assert.equal(getRemoveCount(), 2);

      // Re-subscribing after full teardown re-attaches cleanly
      let afterRebindCount = 0;
      const rebindUnsub = subscribeWatchlist(() => {
        afterRebindCount += 1;
      });
      assert.equal(activeListeners.get('rate:watchlist:change')?.size ?? 0, 1);
      mockWindow.dispatchEvent(new CustomEvent('rate:watchlist:change'));
      assert.equal(afterRebindCount, 1);
      rebindUnsub();
      assert.equal(activeListeners.get('rate:watchlist:change')?.size ?? 0, 0);

      // Re-entrant unsubscribe during dispatch skips already-removed sibling
      let secondCalled = 0;
      let unsubSecond: () => void = () => {};
      const unsubFirst = subscribeWatchlist(() => {
        unsubSecond();
      });
      unsubSecond = subscribeWatchlist(() => {
        secondCalled += 1;
      });
      mockWindow.dispatchEvent(new CustomEvent('rate:watchlist:change'));
      assert.equal(secondCalled, 0);
      unsubFirst();
      unsubSecond();
    }
  );

  // Partial attach rollback when attaching the second ('storage') listener throws
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const partialAttached = new Set<string>();
  const partialWindow = {
    addEventListener(type: string) {
      if (type === 'storage') {
        throw new Error('storage listener blocked');
      }
      partialAttached.add(type);
    },
    removeEventListener(type: string) {
      partialAttached.delete(type);
    },
  };
  Object.defineProperty(globalThis, 'window', {
    value: partialWindow,
    configurable: true,
    writable: true,
  });
  try {
    const noopUnsub = subscribeWatchlist(() => {});
    assert.equal(
      partialAttached.size,
      0,
      'custom-event listener must roll back when storage listener registration throws'
    );
    noopUnsub();
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

console.log('✅ watchlist-store-sanitization passed');
