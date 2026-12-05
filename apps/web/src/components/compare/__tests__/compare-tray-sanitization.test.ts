import assert from 'node:assert/strict';
import {
  getCompareTray,
  normalizeCompareTrayItems,
  normalizeTrayItem,
  sanitizeTraySlug,
  setCompareTray,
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

console.log('✅ compare-tray-sanitization passed');
