import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import {
  loadAndScore,
  parseReviewRiskBackfillArgs,
  runReviewRiskBackfill,
} from '../jobs/backfill-review-risk.js';
import {
  MAX_CLUSTER_PEER_ROWS,
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from '../cluster-peer-floor.js';
import { categoryNeedsAiSpecs, specificationsCompleteForCategory } from '../ai-enrich-guards.js';
import {
  bluetoothVersionOnly,
  keepsBluetoothCodecs,
  withBluetoothVersionOnly,
} from '../spec-bluetooth.js';
import { specPageMatchesItem, withoutRetractedSpecs } from '../spec-retraction.js';
import { ITEM_MODEL_ENV, ITEM_MODEL_MODES, resolveItemModelMode } from '../item-model-flag.js';
import type { RateSupabaseClient } from '../types.js';

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function createHoleWatchingSparseArray<T>(
  length: number,
  entries: ReadonlyArray<[number, T]>
): { array: T[]; probedHoles: string[] } {
  const raw = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    raw[idx] = val;
    populated.add(String(idx));
  }
  const probedHoles: string[] = [];
  const isHoleKey = (prop: PropertyKey): boolean => {
    if (typeof prop !== 'string') return false;
    if (!/^(?:0|[1-9]\d*)$/.test(prop)) return false;
    return !populated.has(prop);
  };
  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      if (isHoleKey(prop)) {
        probedHoles.push(`get:${String(prop)}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isHoleKey(prop)) {
        probedHoles.push(`has:${String(prop)}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isHoleKey(prop)) {
        probedHoles.push(`gopd:${String(prop)}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
}

function withPollutedDescriptorPrototypes<T>(fn: () => T): T {
  const prevObjGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
  const prevObjSet = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
  const prevArr0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);

  const defineSafe = (target: object, key: PropertyKey, desc: PropertyDescriptor): void => {
    const d = Object.create(null) as PropertyDescriptor;
    if (Object.hasOwn(desc, 'configurable')) d.configurable = desc.configurable;
    if (Object.hasOwn(desc, 'enumerable')) d.enumerable = desc.enumerable;
    if (Object.hasOwn(desc, 'writable')) d.writable = desc.writable;
    if (Object.hasOwn(desc, 'value')) d.value = desc.value;
    if (Object.hasOwn(desc, 'get')) d.get = desc.get;
    if (Object.hasOwn(desc, 'set')) d.set = desc.set;
    Object.defineProperty(target, key, d);
  };

  const pollutedGet = (): string => 'polluted-getter';
  const pollutedSet = (): void => {
    throw new Error('polluted setter invoked');
  };
  const pollutedArrGet = (): string => 'polluted-arr-0';
  const pollutedArrSet = (): void => {
    throw new Error('Array.prototype[0] setter exploded');
  };

  try {
    // Polluting Object.prototype.get/set breaks Object.defineProperty calls that use plain
    // object-literal descriptors instead of Object.create(null).
    defineSafe(Object.prototype, 'get', {
      value: pollutedGet,
      configurable: true,
      writable: true,
    });
    defineSafe(Object.prototype, 'set', {
      value: pollutedSet,
      configurable: true,
      writable: true,
    });
    defineSafe(Array.prototype, 0, {
      configurable: true,
      get: pollutedArrGet,
      set: pollutedArrSet,
    });
    return fn();
  } finally {
    if (prevObjGet) {
      defineSafe(Object.prototype, 'get', prevObjGet);
    } else {
      Reflect.deleteProperty(Object.prototype, 'get');
    }
    if (prevObjSet) {
      defineSafe(Object.prototype, 'set', prevObjSet);
    } else {
      Reflect.deleteProperty(Object.prototype, 'set');
    }
    if (prevArr0) {
      defineSafe(Array.prototype, 0, prevArr0);
    } else {
      Reflect.deleteProperty(Array.prototype, 0);
    }
  }
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function buildMockSupabase(
  tableResponses: Record<string, { data?: unknown; error?: unknown }>
): RateSupabaseClient {
  const makeBuilder = (table: string) => {
    let seenGt = false;
    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      in() {
        return builder;
      },
      gt() {
        seenGt = true;
        return builder;
      },
      order() {
        return builder;
      },
      async limit() {
        if (seenGt) {
          return { data: [], error: null };
        }
        return tableResponses[table] ?? { data: [], error: null };
      },
    };
    return builder;
  };
  return {
    from(table: string) {
      return makeBuilder(table);
    },
  } as unknown as RateSupabaseClient;
}

test('backfill-review-risk guards revoked Proxies, sparse holes, lone surrogates, and descriptor pollution', async () => {
  const revokedArr = createRevokedProxy<string[]>(['--apply']);
  assert.throws(() => parseReviewRiskBackfillArgs(revokedArr), /CLI arguments must be an array/);

  // Sparse argv fails closed without probing intermediate holes.
  const { array: sparseArgv, probedHoles: argvProbes } = createHoleWatchingSparseArray<string>(
    200,
    [[199, '--apply']]
  );
  assert.throws(() => parseReviewRiskBackfillArgs(sparseArgv), /sparse/);
  assert.deepEqual(argvProbes, []);

  // Lone UTF-16 surrogates in CLI args are rejected.
  assert.throws(() => parseReviewRiskBackfillArgs(['--apply\uD800']), /invalid characters/);
  assert.throws(() => parseReviewRiskBackfillArgs(['\uDC00']), /invalid characters/);

  // Revoked Proxy options and client fail safely.
  const revokedClient = createRevokedProxy<object>({}) as unknown as RateSupabaseClient;
  await assert.rejects(
    () => loadAndScore(revokedClient),
    /Supabase client method "from" is not available/
  );

  // Sparse catalog arrays never probe holes; revoked Proxy rows are ignored safely.
  const revokedRow = createRevokedProxy<object>({ id: 'm-revoked' });
  const { array: sparseMerchants, probedHoles: merchantProbes } =
    createHoleWatchingSparseArray<unknown>(10_000, [
      [5_000, revokedRow],
      [9_999, { id: 'm-1', shop_name: 'Shop 1', review_risk_score: null, metadata: null }],
    ]);
  const { array: sparseMasters, probedHoles: masterProbes } =
    createHoleWatchingSparseArray<unknown>(10_000, [
      [1_000, { id: 'c-1', min_price: Number.NaN }],
      [2_000, { id: 'c-2', min_price: Number.POSITIVE_INFINITY }],
      [3_000, { id: 'c-3', min_price: -0 }],
      [9_999, { id: 'c-valid', min_price: 20_000_000 }],
    ]);

  const supabase = buildMockSupabase({
    merchants: { data: sparseMerchants, error: null },
    products: {
      data: [{ id: 'p-1', merchant_id: 'm-1', cluster_id: 'c-valid', price_current: 5_000_000 }],
      error: null,
    },
    reviews: {
      data: [
        {
          id: 'r-1',
          product_id: 'p-1',
          rating_star: 5,
          comment: 'Great',
          review_flags: {
            verdict: 'authentic',
            flag_category: 'authentic',
            include_in_rating: true,
          },
        },
      ],
      error: null,
    },
    master_products: { data: sparseMasters, error: null },
  });

  withPollutedDescriptorPrototypes(() => {
    assert.deepEqual(parseReviewRiskBackfillArgs(['--apply']), { apply: true });
    assert.deepEqual(parseReviewRiskBackfillArgs([]), { apply: false });
  });

  const revokedOpts = createRevokedProxy<{ apply?: boolean }>({});
  await assert.rejects(
    () => runReviewRiskBackfill(supabase, revokedOpts),
    /options must be a plain object/
  );
  const summary = await runReviewRiskBackfill(supabase, {});
  assert.equal(summary.apply, false);
  assert.equal(summary.scored, 1);
  assert.equal(summary.written, 0);
  assert.deepEqual(merchantProbes, []);
  assert.deepEqual(masterProbes, []);

  // Supabase error message with emoji across 500-code-unit boundary and lone surrogates
  // is truncated without splitting surrogate pairs or leaking lone surrogates.
  const boundaryErrorMsg = `${'a'.repeat(499)}\u{1F600}\uD800tail`;
  const errorClient = buildMockSupabase({
    merchants: { data: null, error: { message: boundaryErrorMsg } },
  });
  await assert.rejects(
    () => loadAndScore(errorClient),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(hasLoneSurrogate(err.message), false);
      assert.ok(err.message.includes('a'.repeat(499)));
      return true;
    }
  );
});

test('cluster-peer-floor guards revoked Proxies, sparse holes, lone surrogates, and numeric edge cases', async () => {
  const revokedPeers = createRevokedProxy<ClusterPeerPriceCandidate[]>([]);
  assert.equal(resolveClusterPeerFloorPrice(revokedPeers, 'self'), undefined);
  assert.equal(resolveClusterPeerFloorPrice(revokedPeers, 'self', 15_000_000), 15_000_000);

  assert.equal(MAX_CLUSTER_PEER_ROWS, 2_000_000);

  const revokedRow = createRevokedProxy<ClusterPeerPriceCandidate>({ id: 'p-1', price_current: 1 });
  const revokedMerchant = createRevokedProxy<{ is_official?: boolean }>({ is_official: true });
  const { array: sparseMerchants, probedHoles: merchantProbes } =
    createHoleWatchingSparseArray<unknown>(500, [[499, { is_official: true }]]);
  const { array: sparsePeers, probedHoles: peerProbes } = createHoleWatchingSparseArray<unknown>(
    MAX_CLUSTER_PEER_ROWS,
    [
      [10_000, revokedRow],
      [
        20_000,
        {
          id: 'p-bad-num',
          price_current: Number.NaN,
          merchants: revokedMerchant,
        },
      ],
      [
        20_001,
        {
          id: 'p-neg-zero',
          price_current: -0,
          merchants: { is_official: true },
        },
      ],
      [
        20_002,
        {
          id: 'p-inf',
          price_current: Number.POSITIVE_INFINITY,
          merchants: { is_official: true },
        },
      ],
      [
        20_003,
        {
          id: 'p-overflow',
          price_current: MAX_VALID_VND_PRICE + 1,
          merchants: { is_official: true },
        },
      ],
      [
        MAX_CLUSTER_PEER_ROWS - 1,
        {
          id: 'p-valid-official',
          price_current: 21_500_000,
          merchants: sparseMerchants,
        },
      ],
    ]
  );

  const floor = resolveClusterPeerFloorPrice(
    sparsePeers as ClusterPeerPriceCandidate[],
    'self',
    30_000_000
  );
  assert.equal(floor, 21_500_000);
  assert.deepEqual(peerProbes, []);
  assert.deepEqual(merchantProbes, []);

  // Arrays exceeding MAX_CLUSTER_PEER_ROWS fail closed without probing sparse holes.
  const { array: overLimitPeers, probedHoles: overLimitProbes } =
    createHoleWatchingSparseArray<unknown>(MAX_CLUSTER_PEER_ROWS + 500, [
      [
        MAX_CLUSTER_PEER_ROWS + 10,
        {
          id: 'p-past-limit',
          price_current: 1_000_000,
          merchants: { is_official: true },
        },
      ],
    ]);
  assert.throws(
    () =>
      resolveClusterPeerFloorPrice(
        overLimitPeers as ClusterPeerPriceCandidate[],
        'self',
        30_000_000
      ),
    /Cluster peer array exceeds maximum length 2000000/
  );
  assert.deepEqual(overLimitProbes, []);

  // Polluted descriptor prototypes and Array.prototype[0] setter do not break floor resolution.
  const floorUnderPollution = withPollutedDescriptorPrototypes(() =>
    resolveClusterPeerFloorPrice(
      [
        {
          id: 'p-valid-official',
          price_current: 21_500_000,
          merchants: [{ is_official: true }],
        },
      ],
      'self',
      30_000_000
    )
  );
  assert.equal(floorUnderPollution, 21_500_000);

  // Lone UTF-16 surrogates in variantId fail closed to undefined (no floor).
  assert.equal(
    resolveClusterPeerFloorPrice(
      [{ id: 'p-1', cluster_id: 'v-1', price_current: 10_000_000 }],
      'self',
      20_000_000,
      'v-1\uD800'
    ),
    undefined
  );

  // Surrogate-pair-safe truncation at 128 code units for IDs: emoji spanning index 127..128
  // is not split into a lone surrogate, so identical truncated IDs match cleanly.
  const longIdWithEmoji = `${'x'.repeat(127)}\u{1F600}suffix`;
  assert.equal(
    resolveClusterPeerFloorPrice(
      [{ id: longIdWithEmoji, price_current: 10_000_000 }],
      longIdWithEmoji
    ),
    undefined
  );

  // Non-finite, -0, and sub-1 fallback prices return undefined.
  for (const badFallback of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    0.4,
    -100,
  ]) {
    assert.equal(resolveClusterPeerFloorPrice([], 'self', badFallback), undefined);
  }
});

test('ai-enrich-guards handles revoked Proxies, sparse holes, lone surrogates, and throwing camera getters', async () => {
  const revokedObj = createRevokedProxy<Record<string, unknown>>({});
  const revokedArr = createRevokedProxy<string[]>(['Black']);
  const revokedSlug = createRevokedProxy<object>({}) as unknown as string;

  assert.equal(categoryNeedsAiSpecs(revokedSlug), true);
  assert.equal(categoryNeedsAiSpecs('earbuds\uD800'), true);
  assert.equal(categoryNeedsAiSpecs('a'.repeat(500)), true);
  assert.equal(specificationsCompleteForCategory(revokedObj, 'earbuds'), false);
  assert.equal(specificationsCompleteForCategory(revokedObj, revokedSlug), false);

  const baseEarbuds = {
    multimedia: { audio_features: 'ANC' },
    hardware: { chipset: 'H2' },
    battery: { capacity_mah: 500 },
    connectivity: { bluetooth: '5.3' },
    design: { colors: ['White'] },
  };

  // Sparse array in design.colors resolves without probing holes.
  const { array: sparseColors, probedHoles: colorProbes } = createHoleWatchingSparseArray<unknown>(
    40_000,
    [[39_999, 'Titanium']]
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, design: { colors: sparseColors } },
      'earbuds'
    ),
    true
  );
  assert.deepEqual(colorProbes, []);

  const completeUnderPollution = withPollutedDescriptorPrototypes(() =>
    specificationsCompleteForCategory(baseEarbuds, 'earbuds')
  );
  assert.equal(completeUnderPollution, true);

  // Sparse array past MAX_DENSE_ARRAY_ITEMS (50_000) returns false without probing holes.
  const { array: hugeSparseColors, probedHoles: hugeProbes } =
    createHoleWatchingSparseArray<unknown>(1_000_001, [[1_000_000, 'Titanium']]);
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, design: { colors: hugeSparseColors } },
      'earbuds'
    ),
    false
  );
  assert.deepEqual(hugeProbes, []);

  // Revoked Proxy array or lone surrogates in values are treated as incomplete.
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, design: { colors: revokedArr } },
      'earbuds'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, hardware: { chipset: '\uD800' } },
      'earbuds'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, hardware: { chipset: 'H2\uDC00' } },
      'earbuds'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, battery: { capacity_mah: Number.NaN } },
      'earbuds'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...baseEarbuds, battery: { capacity_mah: Number.POSITIVE_INFINITY } },
      'earbuds'
    ),
    false
  );

  // Throwing getters on camera fields do not crash specificationsCompleteForCategory.
  const hostileCamera: Record<string, unknown> = {};
  Object.defineProperty(hostileCamera, 'rear_setup', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('rear_setup exploded');
    },
  });
  assert.equal(
    specificationsCompleteForCategory(
      {
        hardware: { chipset: 'A18' },
        display: { size_inch: 6.1 },
        battery: { capacity_mah: 4000 },
        camera: hostileCamera,
        connectivity: { bluetooth: '5.3' },
        cellular: { has_5g: true },
        design: { colors: ['Black'] },
      },
      'smartphones'
    ),
    false
  );
});

test('spec-bluetooth guards revoked Proxies, lone surrogates, and descriptor prototype pollution', async () => {
  const revokedSpecs = createRevokedProxy<Record<string, unknown>>({});
  assert.equal(keepsBluetoothCodecs(revokedSpecs), false);
  assert.equal(withBluetoothVersionOnly(revokedSpecs), revokedSpecs);

  const revokedConn = createRevokedProxy<Record<string, unknown>>({});
  const withRevokedConn = { connectivity: revokedConn };
  assert.equal(withBluetoothVersionOnly(withRevokedConn), withRevokedConn);

  // Lone UTF-16 surrogates are healed so output never contains lone surrogates.
  assert.equal(bluetoothVersionOnly('\uD800'), '');
  assert.equal(bluetoothVersionOnly('\uDC00'), '');
  assert.equal(bluetoothVersionOnly('5.3, A2DP\uD800, LE'), '5.3');
  assert.equal(bluetoothVersionOnly('5.4\uD800 Wireless Card'), '5.4 Wireless Card');
  assert.equal(hasLoneSurrogate(bluetoothVersionOnly('5.4\uD800 Wireless Card')), false);
  // Valid surrogate pairs remain intact.
  assert.equal(bluetoothVersionOnly('5.4 \u{1F4F6} Card'), '5.4 \u{1F4F6} Card');

  // Null-prototype descriptors protect cloning even when Object.prototype.get/set are polluted.
  const outBluetooth = withPollutedDescriptorPrototypes(() => {
    const input = {
      category_slug: 'smartphones',
      connectivity: { bluetooth: '6.0, A2DP, LE', wifi: 'Wi-Fi 7' },
    };
    return withBluetoothVersionOnly(input);
  });
  assert.deepEqual(outBluetooth, {
    category_slug: 'smartphones',
    connectivity: { bluetooth: '6.0', wifi: 'Wi-Fi 7' },
  });
});

test('spec-retraction guards revoked Proxies, sparse holes, lone surrogates, and descriptor pollution', async () => {
  const revokedSpecs = createRevokedProxy<Record<string, unknown>>({});
  const revokedPaths = createRevokedProxy<string[]>(['battery.fast_charging_w']);
  assert.equal(
    withoutRetractedSpecs(revokedSpecs, ['battery.fast_charging_w'], 'specifications'),
    revokedSpecs
  );
  const sampleSpecs = {
    battery: { fast_charging_w: 45, capacity_mah: 5000 },
    design: { colors: ['Black'] },
  };
  assert.equal(withoutRetractedSpecs(sampleSpecs, revokedPaths, 'specifications'), sampleSpecs);

  // Sparse paths and sparse nested arrays never probe holes.
  const { array: sparsePaths, probedHoles: pathProbes } = createHoleWatchingSparseArray<string>(
    40_000,
    [[39_999, 'battery.fast_charging_w']]
  );
  const { array: sparseColors, probedHoles: nestedProbes } = createHoleWatchingSparseArray<unknown>(
    40_000,
    [
      [10_000, createRevokedProxy<object>({})],
      [39_999, 'Silver'],
    ]
  );

  const sparseOut = withoutRetractedSpecs(
    {
      battery: { fast_charging_w: 45, capacity_mah: 5000 },
      design: { colors: sparseColors },
    },
    sparsePaths,
    'specifications'
  );
  assert.deepEqual(sparseOut, {
    battery: { capacity_mah: 5000 },
    design: { colors: [undefined, 'Silver'] },
  });
  assert.deepEqual(pathProbes, []);
  assert.deepEqual(nestedProbes, []);

  const pollutedOut = withPollutedDescriptorPrototypes(() =>
    withoutRetractedSpecs(
      {
        battery: { fast_charging_w: 45, capacity_mah: 5000 },
        design: { colors: ['Silver'] },
      },
      ['battery.fast_charging_w'],
      'specifications'
    )
  );
  assert.deepEqual(pollutedOut, {
    battery: { capacity_mah: 5000 },
    design: { colors: ['Silver'] },
  });

  // Paths with lone surrogates are ignored; specPageMatchesItem rejects lone surrogates and revoked Proxies.
  const unchanged = withoutRetractedSpecs(
    { battery: { fast_charging_w: 45 } },
    ['battery.fast_charging_w\uD800'],
    'specifications'
  );
  assert.deepEqual(unchanged, { battery: { fast_charging_w: 45 } });

  assert.equal(specPageMatchesItem('iPhone 18 Pro\uD800', 'apple:iphone-18-pro'), false);
  assert.equal(specPageMatchesItem('iPhone 18 Pro', 'apple:iphone-18-pro\uDC00'), false);
  assert.equal(specPageMatchesItem(createRevokedProxy<object>({}), 'apple:iphone-18-pro'), false);
  assert.equal(
    specPageMatchesItem('iPhone 18 Pro', createRevokedProxy<object>({}) as unknown as string),
    false
  );
});

test('item-model-flag guards hostile inputs, lone surrogates, oversized strings, and hostile process.env', () => {
  assert.equal(Object.isFrozen(ITEM_MODEL_MODES), true);
  assert.deepEqual([...ITEM_MODEL_MODES], ['item', 'nullable_variant']);

  // Valid values
  assert.equal(resolveItemModelMode('item'), 'item');
  assert.equal(resolveItemModelMode('nullable_variant'), 'nullable_variant');
  assert.equal(resolveItemModelMode(' Nullable-Variant \n'), 'nullable_variant');

  // Hostile explicit values
  assert.equal(resolveItemModelMode(createRevokedProxy<object>({})), 'item');
  assert.equal(resolveItemModelMode('nullable_variant\uD800'), 'item');
  assert.equal(resolveItemModelMode('nullable_variant\u0000'), 'item');
  assert.equal(resolveItemModelMode(`${' '.repeat(500)}nullable_variant`), 'item');
  assert.equal(resolveItemModelMode(Number.NaN), 'item');
  assert.equal(resolveItemModelMode(Symbol('mode')), 'item');

  // Polluted Object.prototype.RATE_ITEM_MODEL is ignored when env key is absent.
  const prevEnv = process.env[ITEM_MODEL_ENV];
  const prevProtoDesc = Object.getOwnPropertyDescriptor(Object.prototype, ITEM_MODEL_ENV);
  try {
    delete process.env[ITEM_MODEL_ENV];
    Object.defineProperty(Object.prototype, ITEM_MODEL_ENV, {
      value: 'nullable_variant',
      configurable: true,
      writable: true,
    });
    assert.equal(resolveItemModelMode(), 'item');
    assert.equal(resolveItemModelMode(undefined), 'item');
  } finally {
    if (prevProtoDesc) {
      Object.defineProperty(Object.prototype, ITEM_MODEL_ENV, prevProtoDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, ITEM_MODEL_ENV);
    }
    if (prevEnv === undefined) {
      delete process.env[ITEM_MODEL_ENV];
    } else {
      process.env[ITEM_MODEL_ENV] = prevEnv;
    }
  }
});
