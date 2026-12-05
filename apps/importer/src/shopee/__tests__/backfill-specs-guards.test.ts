import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { ProductSpecifications } from '@repo/shared-data';
import {
  CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY,
  FLAGSHIP_DEVICES_TO_SEED,
  type FlagshipDeviceSeed,
  type FlagshipItemSeed,
} from '../flagship-seed-data.js';
import {
  MAX_KEY_SPEC_KEY_LENGTH,
  MAX_KEY_SPEC_OBJECT_KEYS,
  MAX_KEY_SPEC_STRING_LENGTH,
  REQUIRED_10_SPEC_GROUPS,
  auditMasterSpecs,
  auditedSpecGroups,
  canonicalMasterUpdate,
  hasSingleRearCamera,
  isEmptySpecValue,
  mergeKeySpecs,
  parseBackfillSpecsArgs,
  requiredSpecGroups,
  runBackfillSpecsCli,
  runMasterSpecsBackfill,
  runMasterSpecsBackfillWith,
  runQuickSpecSyncAndAudit,
  sanitizeKeySpecKey,
  seedMasterSpecUpdate,
  selectOnlyScope,
  selectOnlySeeds,
  specUpdateChanges,
  statesRearCamera,
  syncItemSeedSpecs,
  withoutEmptyOverwrites,
  withoutRetractedSpecs,
  withoutVariantKeySpecs,
  withoutVariantSpecs,
  type BackfillSpecsDeps,
} from '../jobs/backfill-specs.js';
import type { RateSupabaseClient } from '../types.js';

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

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function makeValidPhoneSpecs(extra: Record<string, unknown> = {}): ProductSpecifications {
  return {
    category_slug: 'smartphones',
    availability: { status: 'Available' },
    design: { dimensions: '147 x 71 x 7.8 mm' },
    display: { size: '6.1 inches' },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3561 },
    camera: { main_camera: '48 MP', second_camera: '12 MP' },
    connectivity: { wifi: 'Wi-Fi 7' },
    cellular: { network_technology: 'GSM / LTE / 5G' },
    multimedia: { loudspeaker: 'Stereo' },
    regulatory: { certifications: 'CE' },
    ...extra,
  } as ProductSpecifications;
}

interface QueryOperation {
  op: 'select' | 'update' | 'insert';
  table: string;
  columns?: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  payload?: unknown;
  single?: boolean;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'update' | 'insert',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    private readonly columns?: string,
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      [...this.filters, [opName, col, val]],
      this.payload
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  order(col: string): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      this.filters,
      this.payload
    );
    next.orderCol = col;
    return next;
  }

  limit(n: number): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
        payload: this.payload,
      })
    );
  }

  maybeSingle(): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
        single: true,
      })
    );
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onFulfilled?:
      ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(columns: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler, columns);
  }

  update(payload: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('update', this.table, this.handler, undefined, [], payload);
  }

  insert(payload: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('insert', this.table, this.handler, undefined, [], payload);
  }
}

class MockClassSupabaseClient {
  public readonly ops: QueryOperation[] = [];

  constructor(
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, op => {
      this.ops.push(op);
      return this.handler(op);
    });
  }
}

function makeDeps(overrides: Partial<BackfillSpecsDeps> = {}): BackfillSpecsDeps {
  return {
    enricher: { isConfigured: () => false },
    matcher: { enrichMasterProductById: async () => true },
    ...overrides,
  };
}

test('exported constants and withoutRetractedSpecs re-export stay intact', () => {
  assert.equal(REQUIRED_10_SPEC_GROUPS.length, 10);
  assert.equal(MAX_KEY_SPEC_STRING_LENGTH, 500);
  assert.equal(MAX_KEY_SPEC_KEY_LENGTH, 100);
  assert.equal(MAX_KEY_SPEC_OBJECT_KEYS, 100);
  assert.equal(typeof withoutRetractedSpecs, 'function');
  assert.deepEqual(
    withoutRetractedSpecs(
      { battery: { fast_charging_w: 60, capacity_mah: 5000 } },
      ['battery.fast_charging_w'],
      'specifications'
    ),
    { battery: { capacity_mah: 5000 } }
  );
});

test('requiredSpecGroups and auditedSpecGroups guard non-strings, control chars, unsafe keys, and prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      groups: ['availability'],
      smartphones: ['availability'],
    },
    {
      0: 'availability',
    },
    () => {
      assert.equal(requiredSpecGroups('smartphones').length, 10);
      assert.equal(requiredSpecGroups('__proto__').length, 10);
      assert.equal(requiredSpecGroups('constructor').length, 10);
      assert.equal(requiredSpecGroups('toString').length, 10);
      assert.equal(requiredSpecGroups('smartphones\u0000').length, 10);
      assert.equal(requiredSpecGroups(123).length, 10);
      assert.equal(requiredSpecGroups(null).length, 10);
      assert.equal(requiredSpecGroups({ toString: () => 'smartwatches' }).length, 10);

      assert.equal(auditedSpecGroups('smartphones').length, 10);
      assert.deepEqual(auditedSpecGroups('tvs'), []);
      assert.equal(auditedSpecGroups('__proto__').length, 10);
      assert.equal(auditedSpecGroups('constructor').length, 10);
      assert.equal(auditedSpecGroups('tvs\n').length, 10);
      assert.equal(auditedSpecGroups('x'.repeat(250)).length, 10);
      assert.equal(auditedSpecGroups(null).length, 10);
    }
  );
});

test('withoutVariantSpecs and withoutVariantKeySpecs guard non-plain objects, polluted prototypes, throwing getters, and unsafe keys', async () => {
  class SpecsClass {
    hardware = { chipset: 'A18', ram_gb: 8, storage_gb: 256 };
  }
  class KeySpecsClass {
    ram = '8GB';
    storage = '256GB';
    chip = 'A18';
  }

  for (const bad of [null, undefined, 42, 'str', [], new Date(), new SpecsClass()]) {
    assert.deepEqual(withoutVariantSpecs(bad as unknown as ProductSpecifications), {});
  }
  for (const bad of [null, undefined, 42, 'str', [], new Date(), new KeySpecsClass()]) {
    assert.deepEqual(withoutVariantKeySpecs(bad as unknown as Record<string, unknown>), {});
  }

  await withPollutedPrototypes(
    {
      hardware: { chipset: 'polluted', ram_gb: 99, storage_gb: 999 },
      ram: '99GB',
      storage: '999GB',
    },
    {},
    () => {
      assert.deepEqual(withoutVariantSpecs({ display: { size_inch: 6.1 } }), {
        display: { size_inch: 6.1 },
      });

      const throwingSpecs = withThrowingGetter(
        { display: { size_inch: 6.1 } } as ProductSpecifications,
        'hardware'
      );
      assert.deepEqual(withoutVariantSpecs(throwingSpecs), { display: { size_inch: 6.1 } });

      const nullProtoSpecs = nullProto({
        hardware: nullProto({ chipset: 'A18', ram_gb: 8, storage_gb: 256 }),
      });
      assert.deepEqual(withoutVariantSpecs(nullProtoSpecs as ProductSpecifications), {
        hardware: { chipset: 'A18' },
      });

      const unsafeSpecs = JSON.parse(
        '{"__proto__":{"polluted":true},"hardware":{"chipset":"A18","ram_gb":8,"storage_gb":256,"__proto__":{"x":1}}}'
      ) as ProductSpecifications;
      const cleanedSpecs = withoutVariantSpecs(unsafeSpecs);
      assert.deepEqual(cleanedSpecs, { hardware: { chipset: 'A18' } });
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      const throwingKeySpecs = withThrowingGetter(
        { chip: 'A18', ram: '8GB', storage: '256GB' } as Record<string, unknown>,
        'camera'
      );
      assert.deepEqual(withoutVariantKeySpecs(throwingKeySpecs), { chip: 'A18' });

      const nullProtoKeys = nullProto({ chip: 'A18', ram: '8GB', storage: '256GB' });
      assert.deepEqual(withoutVariantKeySpecs(nullProtoKeys), { chip: 'A18' });

      const unsafeKeySpecs = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","ram":"8GB","chip":"A18"}'
      ) as Record<string, unknown>;
      assert.deepEqual(withoutVariantKeySpecs(unsafeKeySpecs), { chip: 'A18' });
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }
  );
});

test('isEmptySpecValue handles sparse arrays, throwing proxies, non-plain objects, and unsafe-only objects', () => {
  assert.equal(isEmptySpecValue(new Array(5)), true);
  const sparseWithItem = new Array<string>(5);
  sparseWithItem[4] = 'x';
  assert.equal(isEmptySpecValue(sparseWithItem), false);

  const throwingLenProxy = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(isEmptySpecValue(throwingLenProxy), true);

  const throwingKeysProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('ownKeys exploded');
      },
    }
  );
  assert.equal(isEmptySpecValue(throwingKeysProxy), true);

  assert.equal(isEmptySpecValue(new Date()), true);
  assert.equal(isEmptySpecValue(new Map([['a', 1]])), true);
  assert.equal(
    isEmptySpecValue(() => {}),
    true
  );
  assert.equal(isEmptySpecValue(Symbol('s')), true);
  assert.equal(isEmptySpecValue(JSON.parse('{"__proto__":"x"}')), true);
  assert.equal(isEmptySpecValue(nullProto({ a: 1 })), false);
  assert.equal(isEmptySpecValue(false), false);
  assert.equal(isEmptySpecValue(0), false);
});

test('withoutEmptyOverwrites and specUpdateChanges guard prototype pollution, throwing getters, cycles, and unsafe keys', async () => {
  await withPollutedPrototypes(
    {
      has_5g: false,
      ram_gb: 16,
      specifications: { battery: { capacity_mah: 9999 } },
    },
    {},
    () => {
      // Stored {} must not inherit Object.prototype.has_5g = false, so payload has_5g: null is preserved.
      assert.deepEqual(withoutEmptyOverwrites({}, { has_5g: null, ram_gb: 8 }), {
        has_5g: null,
        ram_gb: 8,
      });

      // Non-plain stored is ignored; non-plain payload returns {}.
      assert.deepEqual(
        withoutEmptyOverwrites(new Date() as unknown as Record<string, unknown>, { ram_gb: 8 }),
        { ram_gb: 8 }
      );
      assert.deepEqual(
        withoutEmptyOverwrites({}, new Date() as unknown as Record<string, unknown>),
        {}
      );

      // Throwing getters on stored and payload do not crash.
      const badStored = withThrowingGetter({ ram_gb: 8 } as Record<string, unknown>, 'has_5g');
      const badPayload = withThrowingGetter(
        { ram_gb: null, has_5g: false, battery_mah: 5000 } as Record<string, unknown>,
        'colors'
      );
      assert.deepEqual(withoutEmptyOverwrites(badStored, badPayload), {
        has_5g: false,
        battery_mah: 5000,
      });

      // Unsafe keys in payload are dropped.
      const unsafePayload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","ram_gb":12}'
      );
      assert.deepEqual(withoutEmptyOverwrites({}, unsafePayload), { ram_gb: 12 });
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      // specUpdateChanges handles null-proto, throwing getters, cycles, BigInt, and polluted prototypes.
      assert.deepEqual(specUpdateChanges({}, { ram_gb: 8 }), ['ram_gb: (none) -> 8']);
      assert.deepEqual(specUpdateChanges({}, new Date() as unknown as Record<string, unknown>), []);

      const cyclicA: Record<string, unknown> = { ram_gb: 8 };
      cyclicA.self = cyclicA;
      const cyclicB: Record<string, unknown> = { ram_gb: 8 };
      cyclicB.self = cyclicB;
      assert.deepEqual(specUpdateChanges(cyclicA, cyclicB), []);

      const unserializable = nullProto({
        big: 10n,
        throwingJson: [
          {
            toJSON() {
              throw new Error('toJSON exploded');
            },
          },
        ],
      });
      const changes = specUpdateChanges(null, unserializable);
      assert.equal(changes.length, 2);
      assert.ok(changes.some(c => c.includes('(unserializable)')));
    }
  );
});

test('seedMasterSpecUpdate and canonicalMasterUpdate guard non-plain objects, throwing getters, sparse arrays, and unsafe paths', async () => {
  const realSeed = FLAGSHIP_DEVICES_TO_SEED[0]!;
  const realCanonicalKey = Object.keys(CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY)[0]!;
  const realCanonical = CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY[realCanonicalKey]!;

  assert.deepEqual(seedMasterSpecUpdate({}, null as unknown as FlagshipDeviceSeed), {
    specifications: {},
    key_specs: {},
  });
  assert.deepEqual(canonicalMasterUpdate({}, new Date() as unknown as typeof realCanonical), {
    specifications: {},
    key_specs: {},
  });

  await withPollutedPrototypes(
    {
      specifications: { battery: { capacity_mah: 9999 } },
      key_specs: { chip: 'PollutedChip' },
      retract_spec_fields: ['battery.capacity_mah'],
      variant_name: 'PollutedVariant',
    },
    {
      0: 'PollutedColor',
    },
    () => {
      // Seed without retract_spec_fields ignores polluted Object.prototype.retract_spec_fields.
      const noRetractSeed = { ...realSeed };
      delete noRetractSeed.retract_spec_fields;
      const throwingExisting = withThrowingGetter(
        withThrowingGetter({} as Record<string, unknown>, 'specifications'),
        'key_specs'
      );
      const updated = seedMasterSpecUpdate(throwingExisting, noRetractSeed);
      assert.equal(Object.hasOwn(updated, 'variant_name'), false);
      assert.equal((updated.key_specs as Record<string, unknown>).chip !== 'PollutedChip', true);

      // Unsafe retraction path does not pollute Object.prototype.
      const sparseColors = new Array<string>(2);
      sparseColors[1] = 'Black';
      const customSeed = nullProto({
        ...noRetractSeed,
        colors: sparseColors,
        retract_spec_fields: ['__proto__.polluted', 'constructor.x', 'battery.capacity_mah'],
      });
      const retracted = seedMasterSpecUpdate({}, customSeed as FlagshipDeviceSeed);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.deepEqual(retracted.colors, ['Black']);

      const canonUpdated = canonicalMasterUpdate(
        throwingExisting,
        nullProto({ ...realCanonical, colors: sparseColors }) as typeof realCanonical
      );
      assert.deepEqual(canonUpdated.colors, ['Black']);
    }
  );
});

test('hasSingleRearCamera and statesRearCamera guard non-plain objects, throwing getters, and prototype pollution', async () => {
  class CameraClass {
    rear_setup = 'Single Camera';
    main_camera = '48 MP';
  }
  for (const bad of [null, undefined, 'Single', 123, [], new Date(), new CameraClass()]) {
    assert.equal(hasSingleRearCamera(bad as never), false);
    assert.equal(statesRearCamera(bad as never), false);
  }

  await withPollutedPrototypes(
    {
      rear_setup: 'Single Camera',
      main_camera: '48 MP',
      third_camera: '12 MP',
      fourth_camera: '5 MP',
    },
    {},
    () => {
      assert.equal(hasSingleRearCamera({}), false);
      assert.equal(statesRearCamera({}), false);
      assert.equal(hasSingleRearCamera({ rear_setup: '   Single Camera' }), true);
      assert.equal(statesRearCamera(nullProto({ main_camera: '48 MP' })), true);

      const throwingCam = withThrowingGetter(
        { rear_setup: 'Single Camera' } as Record<string, unknown>,
        'third_camera'
      );
      assert.equal(hasSingleRearCamera(throwingCam), true);
      const throwingAll = withThrowingGetter({} as Record<string, unknown>, 'rear_setup');
      assert.equal(statesRearCamera(throwingAll), false);
    }
  );
});

test('sanitizeKeySpecKey and mergeKeySpecs guard unsafe keys, sparse arrays, cycles, non-plain objects, and prototype pollution', async () => {
  for (const unsafe of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'TOSTRING',
    '',
    '   ',
    'x'.repeat(MAX_KEY_SPEC_KEY_LENGTH + 1),
    'x'.repeat(5000),
    123 as unknown as string,
  ]) {
    assert.equal(sanitizeKeySpecKey(unsafe), null, `should reject ${String(unsafe)}`);
  }

  await withPollutedPrototypes(
    {
      chip: 'PollutedChip',
      pollutedKey: 'PollutedVal',
    },
    {
      0: 'PollutedArrayItem',
    },
    () => {
      class BadObj {
        chip = 'ClassChip';
      }
      assert.deepEqual(
        mergeKeySpecs(new BadObj(), new Date() as unknown as Record<string, unknown>),
        {}
      );

      const sparseArr = new Array<string>(2);
      sparseArr[1] = 'OLED';
      const throwingSource = withThrowingGetter(
        nullProto({
          display: sparseArr,
          chip: 'A18',
          __proto__: { evil: true },
          constructor: 'bad',
          toString: 'bad',
        }) as Record<string, unknown>,
        'battery'
      );
      const merged = mergeKeySpecs(throwingSource, { ram: '8GB' });
      assert.deepEqual(merged, {
        display: ['OLED'],
        chip: 'A18',
        ram: '8GB',
      });
      assert.equal(({} as Record<string, unknown>).evil, undefined);
    }
  );
});

test('parseBackfillSpecsArgs guards non-array, sparse, oversized, throwing-getter, non-string, control-char, and overflow argv', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
      auditOnly: true,
      only: ['apple:iphone-16:128gb'],
    },
    {
      0: '--apply',
    },
    () => {
      assert.throws(() => parseBackfillSpecsArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseBackfillSpecsArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseBackfillSpecsArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseBackfillSpecsArgs(sparse), /sparse/);

      // Keep argv bounded at 50_000.
      const huge = new Array<string>(50_001);
      assert.throws(() => parseBackfillSpecsArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseBackfillSpecsArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseBackfillSpecsArgs(throwingElem), /could not be read/);

      assert.throws(() => parseBackfillSpecsArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseBackfillSpecsArgs([null as unknown as string]), /string/);
      assert.throws(() => parseBackfillSpecsArgs(['--apply\u0000']), /invalid characters/);
      assert.throws(() => parseBackfillSpecsArgs(['--only', 'a\n']), /invalid characters/);
      assert.throws(() => parseBackfillSpecsArgs(['x'.repeat(65_537)]), /length bounds/);
      assert.throws(
        () => parseBackfillSpecsArgs(['--expect', '9'.repeat(30)]),
        /--expect takes a whole number/
      );
      assert.throws(
        () => parseBackfillSpecsArgs(['--expect-inserts', '9'.repeat(30)]),
        /--expect-inserts takes a whole number/
      );

      assert.deepEqual(parseBackfillSpecsArgs([]), { apply: false, auditOnly: false });
    }
  );
});

test('selectOnlySeeds and selectOnlyScope guard prototype pollution, sparse/non-plain inputs, > 50_000 seeds, and 2_000_001 fail-closed cap', async () => {
  const firstSeed = FLAGSHIP_DEVICES_TO_SEED[0]!;
  const canonicalKey = Object.keys(CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY).find(
    k => !FLAGSHIP_DEVICES_TO_SEED.some(s => s.model_key === k)
  )!;

  await withPollutedPrototypes(
    {
      model_key: firstSeed.model_key,
      'evil:key:1gb': { ram_gb: 1 },
    },
    {
      0: firstSeed,
    },
    () => {
      assert.throws(() => selectOnlySeeds(null as unknown as string[]), /at least one model_key/);
      assert.throws(() => selectOnlyScope(null as unknown as string[]), /at least one model_key/);
      assert.throws(() => selectOnlySeeds(new Array<string>(2)), /at least one model_key/);
      assert.throws(() => selectOnlyScope(['__proto__']), /no seed and no canonical entry/);
      assert.throws(() => selectOnlyScope(['constructor']), /no seed and no canonical entry/);
      assert.throws(() => selectOnlyScope(['evil:key:1gb']), /no seed and no canonical entry/);
      assert.throws(
        () => selectOnlyScope([`${firstSeed.model_key}\u0000`]),
        /no seed and no canonical entry/
      );

      const throwingCanon = withThrowingGetter({} as Record<string, never>, canonicalKey);
      assert.throws(
        () => selectOnlyScope([canonicalKey], [], throwingCanon),
        /no seed and no canonical entry/
      );
    }
  );

  // > 50_000 seeds in sparse array must NOT truncate at 50_000.
  const largeSeeds = new Array<FlagshipDeviceSeed>(50_005);
  largeSeeds[50_004] = firstSeed;
  assert.equal(selectOnlySeeds([firstSeed.model_key], largeSeeds).length, 1);
  assert.equal(selectOnlyScope([firstSeed.model_key], largeSeeds).seeds.length, 1);

  // 2_000_001 fails closed.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () => selectOnlySeeds([firstSeed.model_key], oversized),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => selectOnlyScope([firstSeed.model_key], oversized),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => selectOnlySeeds(oversized, [firstSeed]),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => selectOnlyScope(oversized, [firstSeed]),
    /Catalog array exceeds maximum length 2000000/
  );
});

test('syncItemSeedSpecs supports MockClassSupabaseClient, real createClient, prototype pollution, > 50_000 seeds, and 2_000_001 fail-closed cap', async () => {
  const sampleItemSeed: FlagshipItemSeed = {
    itemKey: 'apple:iphone-16',
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 16',
    name: 'Apple iPhone 16',
    description: 'Apple iPhone 16 description',
    images: ['https://example.invalid/iphone16.jpg'],
    specifications: makeValidPhoneSpecs(),
    key_specs: { chip: 'A18' },
    retract_spec_fields: [],
    variants: [],
  };

  await withPollutedPrototypes(
    {
      apply: true,
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      maybeSingle: () => {
        throw new Error('polluted Object.prototype.maybeSingle called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      error: { message: 'polluted Object.prototype.error' },
      data: { id: 'polluted-item' },
      id: 'polluted-id',
      specifications: { battery: { capacity_mah: 9999 } },
      key_specs: { chip: 'Polluted' },
    },
    {
      0: sampleItemSeed,
    },
    async () => {
      // Dry run ignores polluted Object.prototype.apply = true.
      const dryClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') throw new Error('update called in dry run');
        return { data: { id: 'item-1', specifications: {}, key_specs: {} } };
      });
      const dryRes = await syncItemSeedSpecs(dryClient as unknown as RateSupabaseClient, {
        seeds: [sampleItemSeed],
      });
      assert.deepEqual(dryRes, { updated: 1, missing: [] });

      // Apply via class-based client updates safely.
      const applyClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') return { data: null };
        return { data: { id: 'item-1', specifications: {}, key_specs: {} }, error: null };
      });
      const applyRes = await syncItemSeedSpecs(applyClient as unknown as RateSupabaseClient, {
        apply: true,
        seeds: [sampleItemSeed],
      });
      assert.deepEqual(applyRes, { updated: 1, missing: [] });
      assert.ok(applyClient.ops.some(o => o.op === 'update' && o.table === 'items'));

      // Missing / non-plain / throwing response errors handled safely.
      const nonPlainRowClient = new MockClassSupabaseClient(() => ({
        data: new Date(),
        error: null,
      }));
      const missingRes = await syncItemSeedSpecs(
        nonPlainRowClient as unknown as RateSupabaseClient,
        { seeds: [sampleItemSeed] }
      );
      assert.deepEqual(missingRes, { updated: 0, missing: ['apple:iphone-16'] });

      const throwingErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: withThrowingGetter({} as Record<string, unknown>, 'message'),
      }));
      await assert.rejects(
        () =>
          syncItemSeedSpecs(throwingErrClient as unknown as RateSupabaseClient, {
            seeds: [sampleItemSeed],
          }),
        /Failed to look up Item apple:iphone-16: unknown error/
      );

      // Real createClient with custom fetch.
      const requests: Array<{ method: string; path: string }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            const method = (init?.method ?? 'GET').toUpperCase();
            requests.push({ method, path: parsed.pathname });
            if (method === 'PATCH') {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(
              JSON.stringify({ id: 'item-real-1', specifications: {}, key_specs: {} }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          },
        },
      }).schema('rate');

      const realRes = await syncItemSeedSpecs(realClient as unknown as RateSupabaseClient, {
        apply: true,
        seeds: [sampleItemSeed],
      });
      assert.deepEqual(realRes, { updated: 1, missing: [] });
      assert.ok(requests.some(r => r.method === 'GET' && r.path.endsWith('/items')));
      assert.ok(requests.some(r => r.method === 'PATCH' && r.path.endsWith('/items')));

      // > 50_000 sparse seeds processed without silent truncation.
      const largeSeeds = new Array<FlagshipItemSeed>(50_005);
      largeSeeds[50_004] = sampleItemSeed;
      const largeRes = await syncItemSeedSpecs(dryClient as unknown as RateSupabaseClient, {
        seeds: largeSeeds,
      });
      assert.deepEqual(largeRes, { updated: 1, missing: [] });

      // 2_000_001 seeds fail closed.
      await assert.rejects(
        () =>
          syncItemSeedSpecs(dryClient as unknown as RateSupabaseClient, {
            seeds: new Array<never>(2_000_001),
          }),
        /Catalog array exceeds maximum length 2000000/
      );
    }
  );
});

test('auditMasterSpecs guards prototype pollution, throwing getters, non-plain rows, > 50_000 rows, and 2_000_001 fail-closed cap', async () => {
  const validRow = {
    id: 'm1',
    name: 'Valid Phone',
    model_key: 'apple:iphone-16:128gb',
    specifications: makeValidPhoneSpecs(),
  };

  await withPollutedPrototypes(
    {
      scope: ['bad:scope:key'],
      specifications: { category_slug: 'smartphones' },
      camera: { main_camera: '48 MP' },
      main_camera: '48 MP',
      second_camera: '12 MP',
    },
    {
      0: { id: 'polluted', name: 'Polluted', model_key: 'bad', specifications: null },
    },
    async () => {
      // Non-iterable scope fails closed.
      const emptyClient = new MockClassSupabaseClient(() => ({ data: [], error: null }));
      await assert.rejects(
        () =>
          auditMasterSpecs(emptyClient as unknown as RateSupabaseClient, {
            scope: null as unknown as Iterable<string>,
          }),
        /must be an iterable/
      );

      // Non-plain rows and sparse holes are skipped cleanly.
      const sparseClient = new MockClassSupabaseClient(op => {
        if (op.filters.some(([k]) => k === 'gt')) return { data: [], error: null };
        const arr = new Array<unknown>(3);
        arr[1] = new Date();
        arr[2] = validRow;
        return { data: arr, error: null };
      });
      assert.equal(await auditMasterSpecs(sparseClient as unknown as RateSupabaseClient, {}), 1);

      // Non-string camera.main_camera does not throw TypeError on .trim(); throwing getter fails schema safely.
      const badCamRow = {
        id: 'm-bad-cam',
        name: 'Bad Cam',
        model_key: 'acme:bad-cam:1gb',
        specifications: makeValidPhoneSpecs({
          camera: { rear_setup: 'Dual', main_camera: 48, second_camera: 12 },
        }),
      };
      const badCamClient = new MockClassSupabaseClient(op => ({
        data: op.filters.some(([k]) => k === 'gt') ? [] : [badCamRow],
        error: null,
      }));
      await assert.rejects(
        () => auditMasterSpecs(badCamClient as unknown as RateSupabaseClient),
        /is missing camera\.main_camera/
      );

      const throwingSpecRow = withThrowingGetter(
        { id: 'm-throw', name: 'Throw', model_key: 'acme:throw:1gb' } as Record<string, unknown>,
        'specifications'
      );
      const throwingClient = new MockClassSupabaseClient(op => ({
        data: op.filters.some(([k]) => k === 'gt') ? [] : [throwingSpecRow],
        error: null,
      }));
      await assert.rejects(
        () => auditMasterSpecs(throwingClient as unknown as RateSupabaseClient),
        /failed ProductSpecificationsSchema validation/
      );

      // Real createClient with custom fetch.
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            const idParams = parsed.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify([validRow]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');
      assert.equal(await auditMasterSpecs(realClient as unknown as RateSupabaseClient), 1);

      // > 50_000 keyset-paged rows are all audited without silent truncation.
      const pagedRows = Array.from({ length: 50_005 }, (_, i) => ({
        id: `m-${String(i + 1).padStart(6, '0')}`,
        name: `Device ${i + 1}`,
        model_key: `acme:dev-${i + 1}:128gb`,
        specifications: makeValidPhoneSpecs(),
      }));
      const pagedClient = new MockClassSupabaseClient(op => {
        const gtFilter = op.filters.find(([k]) => k === 'gt');
        const cursor = gtFilter ? String(gtFilter[2]) : '';
        const remaining = pagedRows.filter(r => r.id > cursor);
        return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
      });
      assert.equal(await auditMasterSpecs(pagedClient as unknown as RateSupabaseClient), 50_005);

      // 2_000_001 rows in scope array fails closed.
      await assert.rejects(
        () =>
          auditMasterSpecs(emptyClient as unknown as RateSupabaseClient, {
            scope: new Array<string>(2_000_001),
          }),
        /Catalog array exceeds maximum length 2000000/
      );
    }
  );
});

test('runMasterSpecsBackfillWith supports MockClassSupabaseClient, real createClient, prototype pollution, > 50_000 rows, and 2_000_001 fail-closed cap', async () => {
  const seed = FLAGSHIP_DEVICES_TO_SEED[0]!;
  const canonicalKey = Object.keys(CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY).find(
    k => !FLAGSHIP_DEVICES_TO_SEED.some(s => s.model_key === k)
  )!;

  await withPollutedPrototypes(
    {
      apply: true,
      insertMissing: true,
      only: ['bad:key:1gb'],
      expect: 99,
      expectInserts: 99,
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      maybeSingle: () => {
        throw new Error('polluted Object.prototype.maybeSingle called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      insert: () => {
        throw new Error('polluted Object.prototype.insert called');
      },
      error: { message: 'polluted Object.prototype.error' },
      data: [{ id: 'polluted-row' }],
      isConfigured: () => true,
      enrichMasterProductById: async () => true,
    },
    {
      0: { id: 'polluted-array-row' },
    },
    async () => {
      // Non-plain deps fails closed.
      const noopClient = new MockClassSupabaseClient(() => ({ data: [], error: null }));
      await assert.rejects(
        () =>
          runMasterSpecsBackfillWith(
            noopClient as unknown as RateSupabaseClient,
            new Date() as unknown as BackfillSpecsDeps,
            {}
          ),
        /plain deps object/
      );

      // Class-based client with dry-run & apply + scoped canonical + class-based enricher/matcher.
      class ClassEnricher {
        isConfigured() {
          return true;
        }
      }
      class ClassMatcher {
        public readonly enriched: string[] = [];
        async enrichMasterProductById(id: string) {
          this.enriched.push(id);
          return true;
        }
      }
      const classMatcher = new ClassMatcher();

      const applyClassClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') {
          return { data: [{ id: 'cat-1', slug: seed.categorySlug }], error: null };
        }
        if (op.op === 'update' || op.op === 'insert') {
          return { data: null };
        }
        if (op.single && op.table === 'master_products') {
          const mk = op.filters.find(([, col]) => col === 'model_key')?.[2];
          if (mk === seed.model_key) {
            return {
              data: { id: 'seed-row-1', specifications: {}, key_specs: {}, battery_mah: 1 },
              error: null,
            };
          }
          if (mk === canonicalKey) {
            return {
              data: {
                id: 'canon-row-1',
                name: 'Canon',
                specifications: {},
                key_specs: {},
                battery_mah: 1,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }
        if (op.single && op.table === 'items') {
          return { data: { id: 'item-1', specifications: {}, key_specs: {} }, error: null };
        }
        return { data: [], error: null };
      });

      const scopedRes = await runMasterSpecsBackfillWith(
        applyClassClient as unknown as RateSupabaseClient,
        makeDeps({
          enricher: new ClassEnricher(),
          matcher: classMatcher,
          seeds: [seed],
        }),
        { apply: true, only: [seed.model_key, canonicalKey], expect: 2 }
      );
      assert.equal(scopedRes.apply, true);
      assert.equal(scopedRes.planned, 2);
      assert.equal(scopedRes.catalogUpdated, 2);
      assert.equal(classMatcher.enriched.length, 0);

      // Empty options {} ignores polluted Object.prototype.apply=true and Object.prototype.only.
      const dryClassClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update' || op.op === 'insert') {
          throw new Error('write called during dry run');
        }
        if (op.table === 'categories') {
          return { data: [{ id: 'cat-1', slug: seed.categorySlug }], error: null };
        }
        if (op.table === 'master_products' && !op.single) {
          const gtFilter = op.filters.find(([k]) => k === 'gt');
          if (gtFilter) return { data: [], error: null };
          if (op.columns?.includes('key_specs')) {
            return {
              data: [{ id: 'ai-1', name: 'AI Device', model_key: 'acme:ai:1gb' }],
              error: null,
            };
          }
          return { data: [], error: null };
        }
        return { data: null, error: null };
      });
      const dryRes = await runMasterSpecsBackfillWith(
        dryClassClient as unknown as RateSupabaseClient,
        makeDeps({ enricher: new ClassEnricher(), matcher: classMatcher, seeds: [seed] }),
        {}
      );
      assert.equal(dryRes.apply, false);
      assert.equal(dryRes.insertsSkipped, 1);

      // Real createClient with custom fetch.
      const seenReqs: Array<{ method: string; path: string }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            const method = (init?.method ?? 'GET').toUpperCase();
            seenReqs.push({ method, path: parsed.pathname });
            if (method === 'PATCH' || method === 'POST') {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (parsed.pathname.endsWith('/categories')) {
              return new Response(JSON.stringify([{ id: 'cat-1', slug: seed.categorySlug }]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (parsed.pathname.endsWith('/master_products')) {
              const mk = parsed.searchParams.get('model_key');
              if (mk === `eq.${seed.model_key}`) {
                return new Response(
                  JSON.stringify({
                    id: 'real-seed-1',
                    specifications: {},
                    key_specs: {},
                    battery_mah: 1,
                  }),
                  { status: 200, headers: { 'content-type': 'application/json' } }
                );
              }
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const realRes = await runMasterSpecsBackfillWith(
        realClient as unknown as RateSupabaseClient,
        makeDeps({ seeds: [seed] }),
        { apply: true, only: [seed.model_key], expect: 1 }
      );
      assert.equal(realRes.catalogUpdated, 1);
      assert.ok(seenReqs.some(r => r.method === 'PATCH' && r.path.endsWith('/master_products')));

      // > 50_000 sparse categories and seeds do not truncate at 50_000.
      const largeCategories = new Array<Record<string, unknown>>(50_005);
      largeCategories[50_004] = { id: 'cat-tail', slug: seed.categorySlug };
      const largeSeeds = new Array<FlagshipDeviceSeed>(50_005);
      largeSeeds[50_004] = seed;
      const largeCatClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') return { data: largeCategories, error: null };
        if (op.single) {
          return {
            data: { id: 'seed-tail', specifications: {}, key_specs: {}, battery_mah: 1 },
            error: null,
          };
        }
        return { data: [], error: null };
      });
      const largeRes = await runMasterSpecsBackfillWith(
        largeCatClient as unknown as RateSupabaseClient,
        makeDeps({ seeds: largeSeeds }),
        { only: [seed.model_key], expect: 1 }
      );
      assert.equal(largeRes.planned, 1);

      // > 50_000 keyset-paged masters in unscoped run are all processed without silent truncation.
      const pagedMasters = Array.from({ length: 50_005 }, (_, i) => ({
        id: `um-${String(i + 1).padStart(6, '0')}`,
        name: `Unscoped Master ${i + 1}`,
        model_key: i === 50_004 ? canonicalKey : `acme:other-${i + 1}:128gb`,
        specifications: {},
        key_specs: {},
      }));
      const pagedMasterClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') return { data: [], error: null };
        if (op.table === 'master_products' && !op.single && op.columns?.includes('key_specs')) {
          const gtFilter = op.filters.find(([k]) => k === 'gt');
          const cursor = gtFilter ? String(gtFilter[2]) : '';
          const remaining = pagedMasters.filter(r => r.id > cursor);
          return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
        }
        return { data: [], error: null };
      });
      const unscopedLargeRes = await runMasterSpecsBackfillWith(
        pagedMasterClient as unknown as RateSupabaseClient,
        makeDeps({ seeds: [] }),
        {}
      );
      assert.equal(unscopedLargeRes.planned, 1);
      assert.equal(unscopedLargeRes.skipped, 50_004);

      // 2_000_001 seeds and 2_000_001 DB rows fail closed.
      await assert.rejects(
        () =>
          runMasterSpecsBackfillWith(
            noopClient as unknown as RateSupabaseClient,
            makeDeps({ seeds: new Array<never>(2_000_001) }),
            {}
          ),
        /Catalog array exceeds maximum length 2000000/
      );

      const oversizedCatClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') {
          return { data: new Array<never>(2_000_001), error: null };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        () =>
          runMasterSpecsBackfillWith(
            oversizedCatClient as unknown as RateSupabaseClient,
            makeDeps({ seeds: [seed] }),
            {}
          ),
        /Catalog array exceeds maximum length 2000000/
      );
    }
  );
});

test('runMasterSpecsBackfill, runQuickSpecSyncAndAudit, and runBackfillSpecsCli ignore prototype pollution', async () => {
  const envKeys = [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'SUPABASE_ANON_KEY',
  ];
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  try {
    await withPollutedPrototypes(
      {
        apply: true,
        auditOnly: true,
        insertMissing: true,
        only: ['bad:key:1gb'],
        expect: 1,
        expectInserts: 1,
        SUPABASE_URL: 'https://polluted.supabase.co',
        NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.co',
        SUPABASE_SECRET_KEY: 'polluted-secret-key',
        parseArgs: () => ({ apply: true, auditOnly: true }),
      },
      {},
      async () => {
        // Missing env vars fail closed even when Object.prototype carries SUPABASE_URL / SUPABASE_SECRET_KEY.
        await assert.rejects(
          () => runMasterSpecsBackfill({}),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );
        await assert.rejects(
          () => runQuickSpecSyncAndAudit({}),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );

        // runBackfillSpecsCli ignores Object.prototype.auditOnly / apply / insertMissing.
        const calls: unknown[] = [];
        await runBackfillSpecsCli([], {
          runBackfill: async opts => {
            calls.push(opts);
            return 'ok';
          },
        });
        assert.deepEqual(calls, [{ apply: false }]);

        // Custom parseArgs returning object missing own fields ignores polluted Object.prototype.apply/auditOnly.
        const customCalls: unknown[] = [];
        await runBackfillSpecsCli([], {
          parseArgs: () => ({}) as ReturnType<typeof parseBackfillSpecsArgs>,
          runBackfill: async opts => {
            customCalls.push(opts);
            return 'ok';
          },
        });
        assert.deepEqual(customCalls, [{ apply: false }]);
      }
    );
  } finally {
    for (const k of envKeys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
});
