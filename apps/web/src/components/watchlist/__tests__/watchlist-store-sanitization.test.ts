import assert from 'node:assert/strict';
import {
  getWatchlist,
  normalizeWatchlistItem,
  sanitizeWatchlistSlug,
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

console.log('✅ watchlist-store-sanitization passed');
