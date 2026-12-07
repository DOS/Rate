import assert from 'node:assert/strict';
import {
  MINIMUM_DEVICE_PRICE_FLOOR_VND,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  classifySellerChannel,
  detectProductOrigin,
  minimumListingPriceVnd,
  type MinimumListingPriceOptions,
  type ProductOrigin,
  type SellerChannel,
  type SellerChannelInput,
} from '../rules/index.js';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeHostileObject(): object {
  return {
    toString() {
      throw new Error('hostile toString');
    },
    valueOf() {
      throw new Error('hostile valueOf');
    },
  };
}

function testDetectProductOrigin(): void {
  const cases: ReadonlyArray<
    readonly [title: string, expected: ProductOrigin, description?: string]
  > = [
    [
      'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      'official_vna',
    ],
    ['Apple iPhone 16 Pro Max 256/512GB-VN/A', 'official_vna'],
    ['MacBook Air M4 16GB/256GB VNA nguyên seal', 'official_vna'],
    ['Samsung Galaxy S25 Ultra 256GB Chính hãng', 'official_vna'],
    ['iPhone 16 Pro 256GB chinh hang Apple Viet Nam', 'official_vna'],
    ['iPad Air M3 WiFi 128GB Phân phối chính hãng', 'official_vna'],
    ['Tai nghe Sony WH-1000XM5 Đại lý ủy quyền chính hãng', 'official_vna'],
    [
      'Điện thoại Apple iPhone 16 Pro Max 256GB Bản Mỹ LL/A Xách tay',
      'imported',
    ],
    ['iPhone 16 Pro 256GB ZP/A nguyên seal', 'imported'],
    ['iPhone 16 Pro Max ZA/A 2 sim vật lý', 'imported'],
    ['iPhone 15 Pro CH/A bản Trung', 'imported'],
    ['iPhone 15 Pro Max KH/A Bản Hàn', 'imported'],
    ['iPhone 16 J/A Bản Nhật', 'imported'],
    ['iPhone 16 Pro HK/A xach tay', 'imported'],
    ['Điện thoại Xiaomi 15 Pro 256GB Nội địa Trung nguyên seal', 'imported'],
    ['iPhone 16 Pro Quốc tế Mỹ 256GB', 'imported'],
    // Mixing official wording with imported markers must still classify as imported
    [
      'iPhone 16 Pro Max 256GB Chính hãng Apple',
      'imported',
      'Hàng xách tay Mỹ LL/A nguyên seal chưa active',
    ],
    // Decomposed NFD Vietnamese input normalizes cleanly to NFC
    [
      'iPhone 16 Pro 256GB Chi\u0301nh ha\u0303ng VN/A'.normalize('NFD'),
      'official_vna',
    ],
    [
      'iPhone 16 Pro 256GB Xa\u0301ch tay My\u0303'.normalize('NFD'),
      'imported',
    ],
    ['Điện thoại Samsung Galaxy S24 Ultra 256GB', 'unknown'],
    ['', 'unknown'],
  ];

  for (const [title, expected, description] of cases) {
    assert.equal(
      detectProductOrigin(title, description),
      expected,
      `detectProductOrigin(${JSON.stringify(title)}, ${JSON.stringify(description)})`
    );
  }

  // Non-string runtime inputs and overlong strings return cleanly and deterministically
  assert.equal(detectProductOrigin(null as unknown as string), 'unknown');
  assert.equal(detectProductOrigin(undefined as unknown as string), 'unknown');
  assert.equal(
    detectProductOrigin(makeHostileObject() as unknown as string),
    'unknown'
  );
  assert.equal(
    detectProductOrigin(makeRevokedProxy({}) as unknown as string),
    'unknown'
  );
  assert.equal(
    detectProductOrigin(Symbol('x') as unknown as string),
    'unknown'
  );
  assert.equal(detectProductOrigin(Number.NaN as unknown as string), 'unknown');
  assert.equal(
    detectProductOrigin(Number.POSITIVE_INFINITY as unknown as string),
    'unknown'
  );
  assert.equal(detectProductOrigin(-0 as unknown as string), 'unknown');
  // Bounded title/description length: markers past the bound are not scanned
  const longUnknown = detectProductOrigin('Phone '.repeat(20_000));
  assert.equal(longUnknown, 'unknown');
  assert.equal(
    detectProductOrigin(`${'a'.repeat(3000)} LL/A Xách tay`),
    'unknown'
  );
  assert.equal(
    detectProductOrigin('Phone', `${'a'.repeat(9000)} LL/A Xách tay`),
    'unknown'
  );
  // Lone UTF-16 surrogates do not break origin classification
  assert.equal(
    detectProductOrigin('iPhone 16\uD800 Pro\uDC00 VN/A'),
    'official_vna'
  );
  assert.equal(
    detectProductOrigin('iPhone 16\uD800 LL/A\uDC00 Xách tay'),
    'imported'
  );
}

function testClassifySellerChannel(): void {
  const cases: ReadonlyArray<
    readonly [
      Parameters<typeof classifySellerChannel>[0],
      SellerChannel,
      string,
    ]
  > = [
    // Direct Vietnamese authorized retail chains -> authorized_vat
    [
      {
        platform: 'topzone',
        isOfficial: true,
        merchantName: 'TopZone',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'authorized_vat',
      'TopZone retail chain',
    ],
    [
      {
        platform: 'cellphones',
        isOfficial: false,
        merchantName: 'CellphoneS',
        title: 'Samsung Galaxy S25 Ultra 256GB',
      },
      'authorized_vat',
      'CellphoneS direct chain even when isOfficial flag is unset/false',
    ],
    [
      {
        platform: 'fptshop',
        isOfficial: true,
        merchantName: 'FPT Shop',
        title: 'MacBook Air M4 13 inch',
      },
      'authorized_vat',
      'FPT Shop direct chain',
    ],
    [
      {
        platform: 'tgdd',
        isOfficial: true,
        merchantName: 'Thế Giới Di Động',
        title: 'iPhone 16 128GB',
      },
      'authorized_vat',
      'TGDD direct chain',
    ],
    [
      {
        platform: 'shopdunk',
        isOfficial: true,
        merchantName: 'ShopDunk',
        title: 'iPad Pro M4',
      },
      'authorized_vat',
      'ShopDunk Apple AAR chain',
    ],
    [
      {
        platform: 'tiki',
        isOfficial: true,
        merchantName: 'Tiki Trading',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'authorized_vat',
      'Tiki Trading 1P VAT distributor',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'FPT Shop Official',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'authorized_vat',
      'Authorized chain official storefront on Shopee Mall',
    ],
    // Marketplace official Mall storefronts -> official_mall
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'Apple Flagship Store',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'official_mall',
      'Shopee Mall brand flagship store',
    ],
    [
      {
        platform: 'tiki',
        isOfficial: true,
        merchantName: 'Cửa Hàng Điện Thoại Hà Nội',
        title: 'iPhone 16 Pro Max 256GB chính hãng',
      },
      'official_mall',
      'Official marketplace merchant on Tiki',
    ],
    [
      {
        platform: 'lazada',
        isOfficial: true,
        merchantName: 'Samsung Official Store',
        title: 'Galaxy S25 Ultra 256GB',
      },
      'official_mall',
      'LazMall official store',
    ],
    // Third-party / unverified / spoofed / imported listings -> independent_shop
    [
      {
        platform: 'shopee',
        isOfficial: false,
        merchantName: 'FPT Shop Gia Re',
        title: 'iPhone 16 Pro Max 256GB',
      },
      'independent_shop',
      'Non-official Shopee shop spoofing chain name must stay independent_shop',
    ],
    [
      {
        platform: 'lazada',
        isOfficial: false,
        merchantName: 'Minh Tuan Mobile',
        title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
      },
      'independent_shop',
      'Independent non-mall shop selling VN/A',
    ],
    [
      {
        platform: 'clickbuy',
        isOfficial: false,
        merchantName: 'Clickbuy',
        title: 'iPhone 15 Pro Max 256GB Bản Mỹ LL/A Xách tay',
      },
      'independent_shop',
      'Imported LL/A listing never classifies as authorized_vat',
    ],
    [
      {
        platform: 'tiktok',
        isOfficial: true,
        merchantName: 'Demo Mall',
        title: 'iPhone 16 Bản Nhật J/A Xách tay',
      },
      'independent_shop',
      'Imported listing on TikTok Mall falls back to independent_shop',
    ],
    [null, 'independent_shop', 'null input'],
    [undefined, 'independent_shop', 'undefined input'],
    [{}, 'independent_shop', 'empty object input'],
    // Substring boundary guards against unrelated Official Mall storefronts
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'Toàn Phát Official',
        title: 'Tai nghe Bluetooth',
      },
      'official_mall',
      'Substring an phat inside Toan Phat Official must not misclassify as authorized_vat',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'Lan Phát Official',
        title: 'Loa Bluetooth',
      },
      'official_mall',
      'Substring an phat inside Lan Phat Official stays official_mall',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'Hoàng Hào Official',
        title: 'Phụ kiện điện thoại',
      },
      'official_mall',
      'Substring hoang ha inside Hoang Hao Official stays official_mall',
    ],
    [
      {
        platform: 'lazada',
        isOfficial: true,
        merchantName: 'Laptopzone Official',
        title: 'Laptop Gaming',
      },
      'official_mall',
      'Substring topzone inside Laptopzone Official stays official_mall',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'SelfStudio Official',
        title: 'Đèn studio',
      },
      'official_mall',
      'Substring fstudio inside SelfStudio Official stays official_mall',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'An Phát PC Official',
        title: 'Laptop ASUS',
      },
      'authorized_vat',
      'Whole-word An Phat PC Official keeps authorized_vat',
    ],
    // Tiki Trading 1P handling across isOfficial values
    [
      {
        platform: 'tiki',
        isOfficial: null,
        merchantName: 'Tiki Trading',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'authorized_vat',
      'Tiki Trading on Tiki with isOfficial null classifies as authorized_vat',
    ],
    [
      {
        platform: 'tiki',
        isOfficial: false,
        merchantName: 'Tiki Trading',
        title: 'iPhone 16 Pro Max 256GB VN/A',
      },
      'independent_shop',
      'Tiki Trading on Tiki with isOfficial explicitly false falls back to independent_shop',
    ],
    // Explicit authorized VAT cues
    [
      {
        platform: 'shopee',
        isOfficial: true,
        merchantName: 'Apple Shop',
        title: 'MacBook Air M4 Xuất hóa đơn VAT',
      },
      'authorized_vat',
      'Official store explicitly promising VAT invoice classifies as authorized_vat',
    ],
    [
      {
        platform: 'shopee',
        isOfficial: false,
        merchantName: 'Shop ABC',
        title: 'iPhone 16 Xuất hóa đơn VAT',
      },
      'independent_shop',
      'Non-official shop title alone cannot claim authorized_vat',
    ],
  ];

  for (const [input, expected, label] of cases) {
    assert.equal(classifySellerChannel(input), expected, label);
  }

  // Adversarial long inputs remain bounded without wall-clock assertions
  const longNoise = `${'xách tay chính hãng vn/a '.repeat(250)} LL/A`;
  assert.equal(
    detectProductOrigin(longNoise, `${'official mall '.repeat(300)}`),
    'imported'
  );
  assert.equal(
    classifySellerChannel({
      platform: 'shopee',
      isOfficial: true,
      merchantName: 'Toan Phat '.repeat(120),
      title: 'a '.repeat(800),
    }),
    'official_mall'
  );
}

function testClassifySellerChannelHardening(): void {
  // Null-prototype record works identically
  const nullProtoInput = Object.assign(Object.create(null), {
    platform: 'cellphones',
    isOfficial: false,
    merchantName: 'CellphoneS',
    title: 'iPhone 16 Pro Max',
  }) as SellerChannelInput;
  assert.equal(classifySellerChannel(nullProtoInput), 'authorized_vat');

  // Non-plain objects, primitives, and revoked Proxies return independent_shop
  class CustomSeller {
    platform = 'cellphones';
    isOfficial = true;
    merchantName = 'CellphoneS';
    title = 'iPhone 16';
  }
  for (const bad of [
    42,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -0,
    'cellphones',
    true,
    Symbol('seller'),
    ['cellphones'],
    new Date(),
    new Map([['platform', 'cellphones']]),
    new Set(['cellphones']),
    /cellphones/,
    new CustomSeller(),
    makeRevokedProxy({ platform: 'cellphones', isOfficial: true }),
  ]) {
    assert.equal(
      classifySellerChannel(bad as unknown as SellerChannelInput),
      'independent_shop'
    );
  }

  // Throwing getters on any field never throw
  const throwingInput = {} as SellerChannelInput;
  for (const key of [
    'platform',
    'isOfficial',
    'merchantName',
    'title',
  ] as const) {
    Object.defineProperty(throwingInput, key, {
      get() {
        throw new Error(`${key} getter boom`);
      },
      enumerable: true,
    });
  }
  assert.equal(classifySellerChannel(throwingInput), 'independent_shop');

  // Object.prototype pollution must never leak into classifySellerChannel
  const objProto = Object.prototype as Record<string, unknown>;
  const polluted: ReadonlyArray<readonly [string, unknown]> = [
    ['platform', 'cellphones'],
    ['isOfficial', true],
    ['merchantName', 'FPT Shop'],
    ['title', 'Xách tay LL/A'],
  ];
  for (const [k, v] of polluted) {
    Object.defineProperty(objProto, k, {
      value: v,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    assert.equal(classifySellerChannel({}), 'independent_shop');
    assert.equal(
      classifySellerChannel({ platform: 'shopee', isOfficial: true }),
      'official_mall'
    );
  } finally {
    for (const [k] of polluted) {
      delete objProto[k];
    }
  }

  // Lone UTF-16 surrogates in channel inputs are sanitized safely
  assert.equal(
    classifySellerChannel({
      platform: 'shopee\uD800',
      isOfficial: true,
      merchantName: 'FPT\uDC00 Shop Official',
      title: 'iPhone 16\uD800 VN/A',
    }),
    'authorized_vat'
  );
}

function testListingPriceFloorHardening(): void {
  // Deterministic Proxy hole-watch assertion: sparse array holes are never read
  const sparseTarget = new Array<string>(1_000_000);
  sparseTarget[500_000] = 'Apple AirPods Pro 2';
  let holeReads = 0;
  const sparseProxy = new Proxy(sparseTarget, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.hasOwn(target, prop)
      ) {
        holeReads += 1;
        throw new Error(`Unexpected sparse hole read at index ${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(
    minimumListingPriceVnd(sparseProxy),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
  assert.equal(holeReads, 0);

  // Hostile array lengths (NaN, Infinity, -0, negative, non-integer) never read holes or throw
  for (const badLength of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    -5,
    1.5,
  ]) {
    let badLenReads = 0;
    const hostileLenProxy = new Proxy([] as string[], {
      get(target, prop, receiver) {
        if (prop === 'length') return badLength;
        if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop)) {
          badLenReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const floor = minimumListingPriceVnd(hostileLenProxy);
    assert.equal(floor, MINIMUM_DEVICE_PRICE_FLOOR_VND);
    assert.equal(Object.is(floor, -0), false);
    assert.equal(badLenReads, 0);
  }

  // Bounded text count and bounded text length prevent unbounded regex scanning
  const manyTexts = Array.from({ length: 100 }, () => 'iPhone 16 Pro');
  manyTexts[99] = 'Apple AirPods Pro 2';
  assert.equal(
    minimumListingPriceVnd(manyTexts),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd([`${'a'.repeat(5000)} Apple AirPods Pro 2`]),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], {
      categorySlug: `${' '.repeat(200)}earbuds`,
    }),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );

  // Lone UTF-16 surrogates in texts and options do not leak or throw
  const surrogateTitle = 'Apple\uD800 AirPods\uDC00 Pro 2';
  assert.equal(HAS_LONE_SURROGATE_RE.test(surrogateTitle), true);
  assert.equal(
    minimumListingPriceVnd([surrogateTitle]),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], {
      categorySlug: 'ear\uD800buds\uDC00',
    }),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );

  // Return value is always finite and never -0
  const zeroFloor = minimumListingPriceVnd(['Savings'], {
    entityType: 'service',
  } as MinimumListingPriceOptions);
  assert.equal(zeroFloor, 0);
  assert.equal(Object.is(zeroFloor, -0), false);
}

function main(): void {
  console.log('Running offer-origin, seller-channel & price-floor tests...');
  testDetectProductOrigin();
  testClassifySellerChannel();
  testClassifySellerChannelHardening();
  testListingPriceFloorHardening();
  console.log('All offer-origin, seller-channel & price-floor tests passed!');
}

main();
