import assert from 'node:assert/strict';
import {
  getCompareTray,
  normalizeCompareTrayItems,
  normalizeTrayItem,
  sanitizeTraySlug,
  setCompareTray,
  subscribeCompareTray,
  toggleCompareTrayItem,
  type CompareTrayItem,
} from '../compare-tray';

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

// 1. Reserved prototype keys rejected by sanitizeTraySlug
for (const badSlug of [
  '__proto__',
  'constructor',
  'prototype',
  '  __PROTO__  ',
  'Constructor\u0000',
  '  prototype\t',
]) {
  assert.equal(
    sanitizeTraySlug(badSlug),
    '',
    `sanitizeTraySlug must reject reserved key ${JSON.stringify(badSlug)}`
  );
}
assert.equal(sanitizeTraySlug('  iphone 16 pro  '), 'iphone-16-pro');

// 2. Unknown / injected properties parsed via JSON.parse are stripped by normalizeTrayItem
{
  const parsed = JSON.parse(
    '{"slug":"iphone-16","name":"iPhone 16","brand":"Apple","thumbnail":"https://cdn2.cellphones.com.vn/media/catalog/product/i/p/iphone-16.jpg","min_price":20990000,"currency":"VND","categorySlug":"smartphones","categoryPath":"/smartphones","extra":"evil","constructor":"bad","__proto__":{"polluted":true}}'
  ) as CompareTrayItem;

  const normalized = normalizeTrayItem(parsed);
  assert.equal(normalized.slug, 'iphone-16');
  assert.equal(normalized.name, 'iPhone 16');
  assert.equal(normalized.brand, 'Apple');
  assert.equal(normalized.min_price, 20_990_000);
  assert.equal(normalized.currency, 'VND');
  assert.equal(normalized.categorySlug, 'smartphones');
  assert.equal(normalized.categoryPath, '/smartphones');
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
  const nonStringThumb = normalizeTrayItem({
    slug: 'custom-unmapped-device-xyz',
    name: 'Custom Device XYZ',
    brand: 'Acme',
    thumbnail: { url: 'https://evil.example/a.jpg' } as unknown as string,
    min_price: 5_000_000,
  });
  assert.equal(nonStringThumb.thumbnail, null);
}

// 4. Array-masquerading and non-plain objects are rejected
{
  const arrayMasquerade = Object.assign([], {
    slug: 'iphone-16',
    name: 'iPhone 16',
    brand: 'Apple',
    thumbnail: null,
    min_price: 20_000_000,
  }) as unknown as CompareTrayItem;

  const normalizedArr = normalizeTrayItem(arrayMasquerade);
  assert.equal(normalizedArr.slug, '');
  assert.equal(normalizedArr.name, '');
  assert.equal(normalizedArr.thumbnail, null);
  assert.equal(normalizedArr.min_price, 0);

  const normalizedDate = normalizeTrayItem(
    Object.assign(new Date(), {
      slug: 'iphone-16',
      name: 'iPhone 16',
    }) as unknown as CompareTrayItem
  );
  assert.equal(normalizedDate.slug, '');
  assert.equal(normalizedDate.name, '');

  assert.deepEqual(normalizeCompareTrayItems([arrayMasquerade]), []);
}

// 5. getCompareTray rejects reserved slugs, arrays, and strips injected JSON properties
withMockWindow(
  {
    rate_compare_tray_v1: JSON.stringify([
      JSON.parse(
        '{"slug":"__proto__","name":"Proto","brand":"Bad","thumbnail":null,"min_price":1000000}'
      ),
      JSON.parse(
        '{"slug":"constructor","name":"Ctor","brand":"Bad","thumbnail":null,"min_price":1000000}'
      ),
      JSON.parse(
        '{"slug":"prototype","name":"Prototype","brand":"Bad","thumbnail":null,"min_price":1000000}'
      ),
      ['not-an-object'],
      JSON.parse(
        '{"slug":"custom-earbud-pro","name":"Custom Earbud Pro","brand":"Acme","thumbnail":"https://cdn2.cellphones.com.vn/media/catalog/product/a/b/ab.jpg","min_price":1500000,"categorySlug":"earbuds","categoryPath":"/earbuds","extra":"evil","constructor":"bad","__proto__":{"polluted":true}}'
      ),
    ]),
  },
  () => {
    const tray = getCompareTray();
    assert.equal(tray.length, 1);
    const [item] = tray;
    assert.ok(item);
    assert.equal(item.slug, 'custom-earbud-pro');
    assert.equal(item.name, 'Custom Earbud Pro');
    assert.equal(item.brand, 'Acme');
    assert.equal(
      item.thumbnail,
      'https://cdn2.cellphones.com.vn/media/catalog/product/a/b/ab.jpg'
    );
    assert.equal(item.min_price, 1_500_000);
    assert.equal(item.categorySlug, 'earbuds');
    assert.equal(item.categoryPath, '/earbuds');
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

// 6. Valid round-trip (VND + PCT + optional fields) via setCompareTray / getCompareTray / toggleCompareTrayItem
withMockWindow({}, () => {
  const pctItem: CompareTrayItem = {
    slug: 'vietcombank-12m',
    name: 'Vietcombank 12M',
    brand: 'Vietcombank',
    thumbnail:
      'https://cdn2.cellphones.com.vn/media/catalog/product/v/c/vcb.jpg',
    min_price: 4.85,
    currency: 'PCT',
    categorySlug: 'bank-savings',
    categoryPath: '/bank-savings',
  };
  setCompareTray([pctItem]);
  const roundTripped = getCompareTray();
  assert.deepEqual(roundTripped, [pctItem]);

  const rejectedToggle = toggleCompareTrayItem({
    slug: '__proto__',
    name: 'Bad',
    brand: 'Bad',
    thumbnail: null,
    min_price: 1_000_000,
  });
  assert.equal(rejectedToggle.added, false);
  assert.deepEqual(rejectedToggle.items, [pctItem]);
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
      slug: 'cache-phone-alpha',
      name: 'Cache Phone Alpha',
      brand: 'Acme',
      thumbnail: null,
      min_price: 15_000_000,
      categorySlug: 'smartphones',
    },
    {
      slug: 'cache-phone-beta',
      name: 'Cache Phone Beta',
      brand: 'Acme',
      thumbnail: null,
      min_price: 18_000_000,
      categorySlug: 'smartphones',
    },
  ]);

  withTrackedMockWindow({ rate_compare_tray_v1: seedRaw }, ({ store }) => {
    withJsonParseCounter((getParseCount) => {
      const reads: CompareTrayItem[][] = [];
      for (let i = 0; i < 30; i += 1) {
        reads.push(getCompareTray());
      }
      assert.equal(
        getParseCount(),
        1,
        '30 sequential getCompareTray() reads with unchanged raw string must invoke JSON.parse once'
      );
      assert.equal(reads[0]!.length, 2);
      assert.equal(reads[29]![0]!.slug, 'cache-phone-alpha');

      // Caller mutation of returned array or items must not poison cached snapshot
      const first = reads[0]!;
      first[0]!.name = 'MUTATED';
      first.push({
        slug: 'poisoned',
        name: 'Poisoned',
        brand: 'Bad',
        thumbnail: null,
        min_price: 1,
      });
      const freshAfterMutation = getCompareTray();
      assert.equal(
        getParseCount(),
        1,
        'cached read after caller mutation must still hit snapshot cache'
      );
      assert.equal(freshAfterMutation.length, 2);
      assert.equal(freshAfterMutation[0]!.name, 'Cache Phone Alpha');

      // Direct localStorage mutation without event invalidates cache by raw-string mismatch
      store.set(
        'rate_compare_tray_v1',
        JSON.stringify([
          {
            slug: 'cache-phone-gamma',
            name: 'Cache Phone Gamma',
            brand: 'Acme',
            thumbnail: null,
            min_price: 22_000_000,
            categorySlug: 'smartphones',
          },
        ])
      );
      const afterDirectChange = getCompareTray();
      assert.equal(
        getParseCount(),
        2,
        'direct localStorage string change must re-parse once'
      );
      assert.equal(afterDirectChange.length, 1);
      assert.equal(afterDirectChange[0]!.slug, 'cache-phone-gamma');
      for (let i = 0; i < 24; i += 1) {
        assert.equal(getCompareTray()[0]!.slug, 'cache-phone-gamma');
      }
      assert.equal(
        getParseCount(),
        2,
        '24 reads after direct change must stay cached'
      );

      // setCompareTray warms cache so subsequent reads and returned-value mutations stay isolated
      const written = setCompareTray([
        {
          slug: 'cache-phone-delta',
          name: 'Cache Phone Delta',
          brand: 'Acme',
          thumbnail: null,
          min_price: 25_000_000,
          categorySlug: 'smartphones',
        },
      ]);
      written[0]!.name = 'MUTATED_AFTER_SET';
      for (let i = 0; i < 24; i += 1) {
        const snap = getCompareTray();
        assert.equal(snap.length, 1);
        assert.equal(snap[0]!.name, 'Cache Phone Delta');
      }
      assert.equal(
        getParseCount(),
        2,
        'setCompareTray must warm cache without triggering extra JSON.parse calls'
      );

      // Missing/empty storage never calls JSON.parse
      store.delete('rate_compare_tray_v1');
      for (let i = 0; i < 24; i += 1) {
        assert.deepEqual(getCompareTray(), []);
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
        subscribeCompareTray(() => {
          counts[0]! += 1;
          throw new Error('subscriber 0 boom');
        })
      );
      for (let i = 1; i < 24; i += 1) {
        const idx = i;
        unsubs.push(
          subscribeCompareTray(() => {
            counts[idx]! += 1;
          })
        );
      }

      assert.equal(
        activeListeners.get('rate:compare-tray-change')?.size ?? 0,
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
      // and warms the snapshot cache so 24 reads inside subscribers do 0 JSON.parse calls
      withJsonParseCounter((getParseCount) => {
        setCompareTray([
          {
            slug: 'multiplex-phone',
            name: 'Multiplex Phone',
            brand: 'Acme',
            thumbnail: null,
            min_price: 12_000_000,
            categorySlug: 'smartphones',
          },
        ]);
        for (let i = 0; i < 24; i += 1) {
          assert.equal(counts[i], 1);
          assert.equal(getCompareTray()[0]!.slug, 'multiplex-phone');
        }
        assert.equal(getParseCount(), 0);
      });

      // Unrelated storage key event is ignored
      const unrelatedEvent = Object.assign(new Event('storage'), {
        key: 'unrelated_key',
      });
      mockWindow.dispatchEvent(unrelatedEvent);
      assert.equal(counts[1], 1);

      // Matching cross-tab storage event invalidates cache and notifies all subscribers
      store.set(
        'rate_compare_tray_v1',
        JSON.stringify([
          {
            slug: 'cross-tab-phone',
            name: 'Cross Tab Phone',
            brand: 'Acme',
            thumbnail: null,
            min_price: 14_000_000,
            categorySlug: 'smartphones',
          },
        ])
      );
      const matchingEvent = Object.assign(new Event('storage'), {
        key: 'rate_compare_tray_v1',
      });
      mockWindow.dispatchEvent(matchingEvent);
      assert.equal(counts[1], 2);
      assert.equal(getCompareTray()[0]!.slug, 'cross-tab-phone');

      // Storage clear event (key: null) also notifies subscribers
      store.clear();
      const clearEvent = Object.assign(new Event('storage'), { key: null });
      mockWindow.dispatchEvent(clearEvent);
      assert.equal(counts[1], 3);
      assert.deepEqual(getCompareTray(), []);

      // Duplicate callback reference subscriptions unsubscribe independently
      let sharedCbCount = 0;
      const sharedCb = () => {
        sharedCbCount += 1;
      };
      const dupUnsub1 = subscribeCompareTray(sharedCb);
      const dupUnsub2 = subscribeCompareTray(sharedCb);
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
        activeListeners.get('rate:compare-tray-change')?.size ?? 0,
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
      const rebindUnsub = subscribeCompareTray(() => {
        afterRebindCount += 1;
      });
      assert.equal(
        activeListeners.get('rate:compare-tray-change')?.size ?? 0,
        1
      );
      mockWindow.dispatchEvent(new CustomEvent('rate:compare-tray-change'));
      assert.equal(afterRebindCount, 1);
      rebindUnsub();
      assert.equal(
        activeListeners.get('rate:compare-tray-change')?.size ?? 0,
        0
      );

      // Re-entrant unsubscribe during dispatch skips already-removed sibling,
      // and mutating CustomEvent.detail cannot poison the cached snapshot
      let secondCalled = 0;
      let unsubSecond: () => void = () => {};
      const unsubFirst = subscribeCompareTray(() => {
        unsubSecond();
      });
      unsubSecond = subscribeCompareTray(() => {
        secondCalled += 1;
      });
      const detailListener = (ev: Event) => {
        const detail = (ev as CustomEvent<CompareTrayItem[]>).detail;
        if (Array.isArray(detail) && detail[0]) {
          detail[0].name = 'MUTATED_DETAIL';
          detail.push({
            slug: 'detail-poison',
            name: 'Detail Poison',
            brand: 'Bad',
            thumbnail: null,
            min_price: 1,
          });
        }
      };
      mockWindow.addEventListener('rate:compare-tray-change', detailListener);
      setCompareTray([
        {
          slug: 'detail-safe-phone',
          name: 'Detail Safe Phone',
          brand: 'Acme',
          thumbnail: null,
          min_price: 11_000_000,
          categorySlug: 'smartphones',
        },
      ]);
      mockWindow.removeEventListener(
        'rate:compare-tray-change',
        detailListener
      );
      assert.equal(secondCalled, 0);
      const afterDetailMutation = getCompareTray();
      assert.equal(afterDetailMutation.length, 1);
      assert.equal(afterDetailMutation[0]!.name, 'Detail Safe Phone');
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
    const noopUnsub = subscribeCompareTray(() => {});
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

// 9. Storage write errors (QuotaExceededError / SecurityError) report persisted: false
//    and reconcile toggleCompareTrayItem + dispatched event to persisted storage (DOS/Rate#4226)
{
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const store = new Map<string, string>();
  let failWritesWith: Error | null = null;
  const dispatchedDetails: CompareTrayItem[][] = [];
  const mockTarget = new EventTarget();
  mockTarget.addEventListener('rate:compare-tray-change', (ev) => {
    const detail = (ev as CustomEvent<CompareTrayItem[]>).detail;
    if (Array.isArray(detail)) {
      dispatchedDetails.push(detail);
    }
  });
  const mockWindow = Object.assign(mockTarget, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failWritesWith) {
          throw failWritesWith;
        }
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
    const phoneA: CompareTrayItem = {
      slug: 'iphone-16-pro',
      name: 'iPhone 16 Pro',
      brand: 'Apple',
      thumbnail: null,
      min_price: 28_990_000,
      categorySlug: 'smartphones',
      categoryPath: '/smartphones',
    };
    const earbudB: CompareTrayItem = {
      slug: 'airpods-pro-2',
      name: 'AirPods Pro 2',
      brand: 'Apple',
      thumbnail: null,
      min_price: 5_490_000,
      categorySlug: 'earbuds',
      categoryPath: '/earbuds',
    };

    // (a) Add fails with QuotaExceededError on empty storage
    failWritesWith = new DOMException('Quota exceeded', 'QuotaExceededError');
    const failedAdd = toggleCompareTrayItem(phoneA);
    assert.equal(failedAdd.persisted, false);
    assert.equal(failedAdd.added, false);
    assert.equal(failedAdd.limitReached, false);
    assert.deepEqual(failedAdd.items, []);
    assert.deepEqual(dispatchedDetails.at(-1), []);

    // (b) Seed storage cleanly, then fail remove with SecurityError
    failWritesWith = null;
    const seeded = toggleCompareTrayItem(phoneA);
    assert.equal(seeded.persisted, true);
    assert.equal(seeded.added, true);
    assert.equal(seeded.items.length, 1);

    failWritesWith = new DOMException('Access denied', 'SecurityError');
    const failedRemove = toggleCompareTrayItem(phoneA);
    assert.equal(failedRemove.persisted, false);
    assert.equal(failedRemove.added, true);
    assert.deepEqual(
      failedRemove.items.map((x) => x.slug),
      ['iphone-16-pro']
    );
    assert.deepEqual(
      dispatchedDetails.at(-1)?.map((x) => x.slug),
      ['iphone-16-pro']
    );

    // (c) Category switch failure preserves existing persisted smartphone and omits categorySwitched
    const failedSwitch = toggleCompareTrayItem(earbudB);
    assert.equal(failedSwitch.persisted, false);
    assert.equal(failedSwitch.added, false);
    assert.equal(failedSwitch.categorySwitched, undefined);
    assert.deepEqual(
      failedSwitch.items.map((x) => x.slug),
      ['iphone-16-pro']
    );

    // (d) Direct setCompareTray failure returns the persisted storage state matching the event
    //     rather than the unsaved in-memory array (DOS/Rate#4234)
    const mutatingListener = (ev: Event) => {
      const detail = (ev as CustomEvent<CompareTrayItem[]>).detail;
      if (Array.isArray(detail) && detail[0]) {
        detail[0].name = 'MUTATED_EVENT_DETAIL';
        detail.push(earbudB);
      }
    };
    mockWindow.addEventListener('rate:compare-tray-change', mutatingListener);
    try {
      const failedSet = setCompareTray([earbudB]);
      assert.deepEqual(
        failedSet.map((x) => x.slug),
        ['iphone-16-pro']
      );
      assert.equal(
        failedSet[0]?.name,
        'iPhone 16 Pro',
        'returned items must be cloned independently from dispatched event detail'
      );
      assert.deepEqual(
        getCompareTray().map((x) => x.slug),
        ['iphone-16-pro']
      );

      // Clearing when localStorage.setItem throws also returns the persisted list
      const failedClear = setCompareTray([]);
      assert.deepEqual(
        failedClear.map((x) => x.slug),
        ['iphone-16-pro']
      );
    } finally {
      mockWindow.removeEventListener(
        'rate:compare-tray-change',
        mutatingListener
      );
    }

    // (e) Direct setCompareTray failure on empty storage returns []
    store.clear();
    const failedSetEmpty = setCompareTray([phoneA]);
    assert.deepEqual(failedSetEmpty, []);
    assert.deepEqual(dispatchedDetails.at(-1), []);
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

console.log('✅ compare-tray-sanitization passed');
