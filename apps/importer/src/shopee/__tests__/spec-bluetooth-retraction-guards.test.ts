import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bluetoothVersionOnly,
  keepsBluetoothCodecs,
  withBluetoothVersionOnly,
} from '../spec-bluetooth.js';
import { specPageMatchesItem, withoutRetractedSpecs } from '../spec-retraction.js';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    if (key === 'then') {
      throw new Error('Never define Object.prototype.then across async/node:test execution');
    }
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string, enumerable = true): T {
  Object.defineProperty(target, key, {
    enumerable,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function nullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(out, k, {
      value: v,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  return out as T;
}

test('bluetoothVersionOnly handles non-strings, ReDoS padding, and Array.prototype pollution', async () => {
  const evilStringifiable = {
    toString() {
      throw new Error('toString should not be called');
    },
  };
  assert.equal(bluetoothVersionOnly(null as unknown as string), '');
  assert.equal(bluetoothVersionOnly(undefined as unknown as string), '');
  assert.equal(bluetoothVersionOnly(123 as unknown as string), '');
  assert.equal(bluetoothVersionOnly(evilStringifiable as unknown as string), '');

  const padded = `${'   '.repeat(20_000)}5.3, A2DP, LE`;
  assert.equal(bluetoothVersionOnly(padded), '5.3');

  const hugeTail = `5.3${' '.repeat(5000)}x`;
  assert.equal(bluetoothVersionOnly(hugeTail), hugeTail);

  await withPollutedPrototypes({}, { 1: '9.9' }, () => {
    assert.equal(bluetoothVersionOnly('5.4 Wireless Card'), '5.4 Wireless Card');
    assert.equal(bluetoothVersionOnly('6.0, A2DP, LE'), '6.0');
    assert.equal(bluetoothVersionOnly('Bluetooth 5.3, A2DP'), '5.3');
    assert.equal(bluetoothVersionOnly('5.3/LE Audio'), '5.3');
    assert.equal(bluetoothVersionOnly('5,3'), '5,3');
  });
});

test('keepsBluetoothCodecs and withBluetoothVersionOnly ignore Object.prototype and inherited properties', async () => {
  await withPollutedPrototypes(
    {
      category_slug: 'earbuds',
      display: {},
      cellular: { has_5g: true },
      connectivity: { bluetooth: '6.0, A2DP, LE' },
      bluetooth: '6.0, A2DP, LE',
      size_inch: 6.9,
      has_5g: true,
      polluted_enum: { value: 'polluted', enumerable: true, configurable: true, writable: true },
    },
    {},
    () => {
      assert.equal(keepsBluetoothCodecs({}), false);
      assert.equal(keepsBluetoothCodecs({ connectivity: { bluetooth: '6.0, A2DP, LE' } }), false);

      // Empty object ignores polluted Object.prototype.connectivity and Object.prototype.bluetooth.
      assert.deepEqual(withBluetoothVersionOnly({}), {});
      assert.deepEqual(withBluetoothVersionOnly({ connectivity: { wlan: 'Wi-Fi 7' } }), {
        connectivity: { wlan: 'Wi-Fi 7' },
      });

      // Polluted category_slug/display do not prevent stripping on a non-earbud.
      const stripped = withBluetoothVersionOnly({
        connectivity: { bluetooth: '6.0, A2DP, LE', wlan: 'Wi-Fi 7' },
      });
      assert.deepEqual(stripped, {
        connectivity: { bluetooth: '6.0', wlan: 'Wi-Fi 7' },
      });

      // Earbud in seed shape still keeps codecs even when Object.prototype.cellular/has_5g/size_inch are polluted.
      const earbudSeed = {
        display: {},
        cellular: {},
        hardware: { chipset: 'H3' },
        connectivity: { bluetooth: '5.4, A2DP, AVRCP, HFP (SBC, AAC, LDAC, LC3)' },
      };
      assert.equal(keepsBluetoothCodecs(earbudSeed), true);
      assert.equal(withBluetoothVersionOnly(earbudSeed), earbudSeed);
    }
  );

  // Opposite pollution: category_slug = 'smartphones' must not strip an earbud with no own slug.
  await withPollutedPrototypes({ category_slug: 'smartphones' }, {}, () => {
    const earbudSeed = {
      display: {},
      hardware: { chipset: 'H3' },
      connectivity: { bluetooth: '5.4, A2DP, AAC' },
    };
    assert.equal(keepsBluetoothCodecs(earbudSeed), true);
    assert.equal(withBluetoothVersionOnly(earbudSeed), earbudSeed);
  });

  // Inherited properties via Object.create(proto) are rejected as non-plain records.
  const inheritedSlug = Object.create({ category_slug: 'earbuds' }) as Record<string, unknown>;
  inheritedSlug.connectivity = { bluetooth: '5.3, A2DP, LE' };
  assert.equal(keepsBluetoothCodecs(inheritedSlug), false);
  assert.equal(withBluetoothVersionOnly(inheritedSlug), inheritedSlug);

  const inheritedDisplay = Object.create({ display: {}, cellular: { has_5g: false } }) as Record<
    string,
    unknown
  >;
  assert.equal(keepsBluetoothCodecs(inheritedDisplay), false);
});

test('spec-bluetooth guards non-plain-record inputs, throwing getters, and proxies', () => {
  class FakeSpecs {
    category_slug = 'earbuds';
    display = {};
    connectivity = { bluetooth: '6.0, A2DP, LE' };
  }

  for (const bad of [
    null,
    undefined,
    'earbuds',
    42,
    true,
    [],
    new Date(),
    new Map(),
    new Set(),
    /earbuds/,
    new FakeSpecs(),
  ]) {
    assert.equal(keepsBluetoothCodecs(bad as unknown as Record<string, unknown>), false);
    assert.equal(withBluetoothVersionOnly(bad as unknown as Record<string, unknown>), bad);
  }

  // Non-plain nested groups (display, cellular, connectivity) are rejected safely.
  assert.equal(
    keepsBluetoothCodecs({ display: new Date(), connectivity: { bluetooth: '5.3, A2DP' } }),
    false
  );
  assert.equal(keepsBluetoothCodecs({ display: {}, cellular: new Map() }), false);
  const nonPlainConn = {
    category_slug: 'smartphones',
    connectivity: new Date(),
  };
  assert.equal(withBluetoothVersionOnly(nonPlainConn), nonPlainConn);

  // Throwing getters on category_slug, display, cellular, and nested keys fail closed without throwing.
  const throwingSlug = withThrowingGetter(
    { display: {}, connectivity: { bluetooth: '5.3, A2DP' } },
    'category_slug'
  );
  assert.equal(keepsBluetoothCodecs(throwingSlug), false);
  assert.deepEqual(withBluetoothVersionOnly(throwingSlug), {
    display: {},
    connectivity: { bluetooth: '5.3' },
  });

  const throwingDisplay = withThrowingGetter({}, 'display');
  assert.equal(keepsBluetoothCodecs(throwingDisplay), false);

  const throwingDisplayChild = {
    display: withThrowingGetter({}, 'size_inch'),
    connectivity: { bluetooth: '5.3, A2DP' },
  };
  assert.equal(keepsBluetoothCodecs(throwingDisplayChild), false);
  assert.deepEqual(withBluetoothVersionOnly(throwingDisplayChild).connectivity, {
    bluetooth: '5.3',
  });

  const throwingCellularChild = {
    display: {},
    cellular: withThrowingGetter({}, 'has_5g'),
    connectivity: { bluetooth: '5.4, A2DP, LE' },
  };
  assert.equal(keepsBluetoothCodecs(throwingCellularChild), false);
  assert.deepEqual(withBluetoothVersionOnly(throwingCellularChild).connectivity, {
    bluetooth: '5.4',
  });

  // Throwing getters on connectivity or bluetooth return specs without throwing.
  const throwingConn = withThrowingGetter({}, 'connectivity');
  assert.equal(withBluetoothVersionOnly(throwingConn), throwingConn);

  const throwingBt = {
    category_slug: 'smartphones',
    connectivity: withThrowingGetter({}, 'bluetooth'),
  };
  assert.equal(withBluetoothVersionOnly(throwingBt), throwingBt);

  // Throwing getters on sibling properties do not crash shallow copy during normalization.
  const throwingSibling = withThrowingGetter(
    {
      category_slug: 'smartphones',
      connectivity: withThrowingGetter({ bluetooth: '5.3, A2DP, LE' }, 'wlan'),
    },
    'extra'
  );
  const normalizedSibling = withBluetoothVersionOnly(throwingSibling);
  assert.deepEqual(normalizedSibling.connectivity, { bluetooth: '5.3' });
  assert.equal(Object.hasOwn(normalizedSibling, 'extra'), false);

  // Proxy throwing on getPrototypeOf or ownKeys does not crash.
  const throwingProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('proto trap');
      },
      ownKeys() {
        throw new Error('ownKeys trap');
      },
    }
  );
  assert.equal(keepsBluetoothCodecs(throwingProxy), false);
  assert.equal(withBluetoothVersionOnly(throwingProxy), throwingProxy);
});

test('spec-bluetooth preserves pure non-mutating behavior for earbuds, phones, and tablets', () => {
  const phone = Object.freeze({
    category_slug: 'smartphones',
    display: Object.freeze({ size_inch: 6.9 }),
    connectivity: Object.freeze({ bluetooth: '6.0, A2DP, LE', wlan: 'Wi-Fi 7' }),
  });
  const phoneOut = withBluetoothVersionOnly(phone);
  assert.deepEqual(phoneOut, {
    category_slug: 'smartphones',
    display: { size_inch: 6.9 },
    connectivity: { bluetooth: '6.0', wlan: 'Wi-Fi 7' },
  });
  assert.equal(phone.connectivity.bluetooth, '6.0, A2DP, LE');

  const tabletNoSlug = Object.freeze({
    display: Object.freeze({}),
    cellular: Object.freeze({ bands_5g: 'n78' }),
    connectivity: Object.freeze({ bluetooth: '5.3, A2DP, LE' }),
  });
  assert.equal(keepsBluetoothCodecs(tabletNoSlug), false);
  assert.deepEqual(withBluetoothVersionOnly(tabletNoSlug).connectivity, { bluetooth: '5.3' });

  const nullProtoEarbud = nullProto({
    display: nullProto({}),
    cellular: nullProto({ has_5g: false }),
    connectivity: nullProto({ bluetooth: '5.4, A2DP, LDAC' }),
  });
  assert.equal(keepsBluetoothCodecs(nullProtoEarbud), true);
  assert.equal(withBluetoothVersionOnly(nullProtoEarbud), nullProtoEarbud);
});

test('withoutRetractedSpecs ignores Object.prototype / Array.prototype pollution and unsafe keys', async () => {
  await withPollutedPrototypes(
    {
      battery: { fast_charging_w: 60 },
      ram: '16GB',
    },
    {
      0: 'battery.capacity_mah',
      1: 'capacity_mah',
    },
    () => {
      // Must NOT read or mutate Object.prototype.battery.
      const emptySpecs = withoutRetractedSpecs({}, ['battery.fast_charging_w'], 'specifications');
      assert.deepEqual(emptySpecs, {});
      assert.equal(
        ((Object.prototype as Record<string, unknown>).battery as Record<string, unknown>)
          .fast_charging_w,
        60
      );

      // Sparse paths array must ignore Array.prototype[0].
      const sparsePaths = new Array<string>(2);
      sparsePaths[1] = 'regulatory.sar_head';
      const retractedSparse = withoutRetractedSpecs(
        { battery: { capacity_mah: 5000 }, regulatory: { sar_head: '1.1 W/kg' } },
        sparsePaths,
        'specifications'
      );
      assert.deepEqual(retractedSparse, {
        battery: { capacity_mah: 5000 },
        regulatory: {},
      });

      // Single-segment group retraction must delete whole group, not be tricked by Array.prototype[1].
      const retractedGroup = withoutRetractedSpecs(
        { battery: { capacity_mah: 5000 }, display: { size_inch: 6.7 } },
        ['battery'],
        'specifications'
      );
      assert.deepEqual(retractedGroup, { display: { size_inch: 6.7 } });

      // Sparse array inside specs value is cloned cleanly without polluted index 0.
      const sparseColors = new Array<string>(2);
      sparseColors[1] = 'Black';
      const clonedColors = withoutRetractedSpecs(
        { design: { colors: sparseColors }, regulatory: { sar_head: '1.1 W/kg' } },
        ['regulatory.sar_head'],
        'specifications'
      );
      assert.deepEqual(clonedColors, {
        design: { colors: ['Black'] },
        regulatory: {},
      });
    }
  );

  // Array.prototype[1] = 'ram' must not cause ['key_specs'] to delete key_specs.ram.
  await withPollutedPrototypes({}, { 1: 'ram' }, () => {
    const out = withoutRetractedSpecs({ ram: '16GB', chip: 'A19' }, ['key_specs'], 'key_specs');
    assert.deepEqual(out, { ram: '16GB', chip: 'A19' });
  });

  // Unsafe keys in paths or input objects never pollute or survive cloning.
  const inputWithUnsafe = {
    battery: { capacity_mah: 5000, fast_charging_w: 45 },
  } as Record<string, unknown>;
  Object.defineProperty(inputWithUnsafe, '__proto__', {
    enumerable: true,
    configurable: true,
    value: { polluted: true },
  });
  const sanitized = withoutRetractedSpecs(
    inputWithUnsafe,
    ['__proto__.polluted', 'constructor.prototype', 'battery.__proto__', 'battery.fast_charging_w'],
    'specifications'
  );
  assert.deepEqual(sanitized, { battery: { capacity_mah: 5000 } });
  assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('withoutRetractedSpecs guards non-plain inputs, throwing getters, and malformed paths', () => {
  class SpecHolder {
    battery = { capacity_mah: 5000, fast_charging_w: 45 };
  }
  for (const bad of [
    null,
    undefined,
    'str',
    123,
    true,
    [],
    new Date(),
    new Map(),
    new SpecHolder(),
  ]) {
    assert.equal(withoutRetractedSpecs(bad, ['battery.fast_charging_w'], 'specifications'), bad);
  }

  const base = { battery: { capacity_mah: 5000, fast_charging_w: 45 } };
  assert.equal(
    withoutRetractedSpecs(base, 'battery.fast_charging_w' as unknown as string[], 'specifications'),
    base
  );
  assert.equal(
    withoutRetractedSpecs(
      base,
      { length: 1, 0: 'battery.fast_charging_w' } as unknown as string[],
      'specifications'
    ),
    base
  );
  assert.equal(
    withoutRetractedSpecs(
      base,
      ['battery.fast_charging_w'],
      'other' as unknown as 'specifications'
    ),
    base
  );

  // Throwing getters, functions, symbols, and circular references do not crash cloning.
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  const complexInput = withThrowingGetter(
    {
      battery: withThrowingGetter({ capacity_mah: 5000, fast_charging_w: 45 }, 'bad_field'),
      regulatory: { sar_head: '1.1 W/kg' },
      fn: () => 'ignored',
      sym: Symbol('ignored'),
      circular,
    } as Record<string, unknown>,
    'bad_top'
  );
  const pathsWithBadElements = [
    null,
    123,
    'battery.fast_charging_w',
    'regulatory.sar_head',
    'battery.fast_charging_w.nested',
    'battery.',
    'battery\u0000.capacity_mah',
  ] as unknown as string[];
  const out = withoutRetractedSpecs(complexInput, pathsWithBadElements, 'specifications');
  assert.deepEqual(out, {
    battery: { capacity_mah: 5000 },
    regulatory: {},
    circular: { a: 1 },
  });
  // Input must remain untouched.
  assert.equal((complexInput.battery as Record<string, unknown>).fast_charging_w, 45);
});

test('specPageMatchesItem guards non-strings, control chars, and Array.prototype pollution', async () => {
  await withPollutedPrototypes(
    {},
    {
      0: 'iphone',
      1: 'iphone',
      2: 'iphone',
    },
    () => {
      assert.equal(specPageMatchesItem('iPhone 18 Pro', 'apple'), false);
      assert.equal(specPageMatchesItem('iPhone 18 Pro', 'apple:'), false);
      assert.equal(specPageMatchesItem('iPhone 18 Pro', 'apple:-'), false);
      assert.equal(specPageMatchesItem('itel A95', 'apple:iphone-18-pro-max'), false);
      assert.equal(specPageMatchesItem('Apple iPhone 18 Pro Max', 'apple:iphone-18-pro-max'), true);
      assert.equal(
        specPageMatchesItem('Samsung Galaxy S26 Ultra', 'samsung:galaxy-s26-ultra'),
        true
      );
      assert.equal(specPageMatchesItem('Xiaomi 17 Pro Max', 'xiaomi:17-pro-max'), true);
    }
  );

  for (const badModel of [null, undefined, 123, {}, [], 'Apple\u0000iPhone', 'a'.repeat(5000)]) {
    assert.equal(specPageMatchesItem(badModel, 'apple:iphone-18-pro'), false);
  }
  for (const badKey of [null, undefined, 123, {}, [], 'apple:iphone\n', 'a'.repeat(600)]) {
    assert.equal(specPageMatchesItem('Apple iPhone 18 Pro', badKey as unknown as string), false);
  }
});
