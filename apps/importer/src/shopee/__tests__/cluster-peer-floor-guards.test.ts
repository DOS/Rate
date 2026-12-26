import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import {
  MAX_CLUSTER_PEER_ROWS,
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from '../cluster-peer-floor.js';

function withPollutedPrototype<T extends object>(
  proto: T,
  entries: ReadonlyArray<[PropertyKey, PropertyDescriptor]>,
  fn: () => void
): void {
  const previous = new Map<PropertyKey, PropertyDescriptor | undefined>();
  for (const [key] of entries) {
    previous.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    for (const [key, desc] of entries) {
      Object.defineProperty(proto, key, desc);
    }
    fn();
  } finally {
    for (const [key] of entries) {
      const prev = previous.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        Reflect.deleteProperty(proto, key);
      }
    }
  }
}

test('resolveClusterPeerFloorPrice rejects non-array inputs safely', () => {
  const nonArrays: unknown[] = [
    null,
    undefined,
    'not-an-array',
    12345,
    true,
    { length: 1, 0: { id: 'p-1', price_current: 10_000_000 } },
    new Map([[0, { id: 'p-1', price_current: 10_000_000 }]]),
    new Set([{ id: 'p-1', price_current: 10_000_000 }]),
    new Date(),
  ];

  for (const input of nonArrays) {
    assert.equal(
      resolveClusterPeerFloorPrice(input as unknown as ClusterPeerPriceCandidate[], 'self'),
      undefined
    );
    assert.equal(
      resolveClusterPeerFloorPrice(
        input as unknown as ClusterPeerPriceCandidate[],
        'self',
        22_500_000
      ),
      22_500_000
    );
  }
});

test('resolveClusterPeerFloorPrice ignores Object.prototype pollution on candidate and merchant fields', () => {
  withPollutedPrototype(
    Object.prototype,
    [
      ['id', { value: 'self-id', configurable: true, writable: true }],
      ['cluster_id', { value: 'other-variant', configurable: true, writable: true }],
      ['price_current', { value: 1_000, configurable: true, writable: true }],
      ['merchants', { value: { is_official: true }, configurable: true, writable: true }],
      ['is_official', { value: true, configurable: true, writable: true }],
    ],
    () => {
      // Candidate without own price_current must not inherit Object.prototype.price_current.
      // Candidate without own id must not be self-excluded by Object.prototype.id.
      // Candidate without own cluster_id must not be filtered out by Object.prototype.cluster_id.
      // Candidate with {} merchants must not inherit Object.prototype.is_official.
      const peers: ClusterPeerPriceCandidate[] = [
        {},
        { price_current: 19_500_000, merchants: {} },
        { id: 'peer-non-official', price_current: 18_000_000 },
        { id: 'peer-official', price_current: 21_000_000, merchants: { is_official: true } },
      ];

      assert.equal(resolveClusterPeerFloorPrice(peers, 'self-id', 30_000_000, 'v-256'), 21_000_000);

      // With no official merchant, non-official peer price is chosen, not polluted 1_000.
      const nonOfficialOnly: ClusterPeerPriceCandidate[] = [
        {},
        { price_current: 19_500_000, merchants: {} },
      ];
      assert.equal(
        resolveClusterPeerFloorPrice(nonOfficialOnly, 'self-id', 30_000_000, 'v-256'),
        19_500_000
      );
    }
  );
});

test('resolveClusterPeerFloorPrice skips sparse array holes even when Array.prototype is polluted', () => {
  withPollutedPrototype(
    Array.prototype,
    [
      [
        0,
        {
          value: {
            id: 'polluted-hole',
            price_current: 500_000,
            merchants: { is_official: true },
          },
          configurable: true,
          writable: true,
        },
      ],
    ],
    () => {
      const sparsePeers = new Array<ClusterPeerPriceCandidate>(3);
      sparsePeers[1] = {
        id: 'real-peer',
        price_current: 24_000_000,
        merchants: { is_official: false },
      };

      assert.equal(resolveClusterPeerFloorPrice(sparsePeers, 'self'), 24_000_000);
    }
  );

  withPollutedPrototype(
    Array.prototype,
    [
      [
        0,
        {
          value: { is_official: true },
          configurable: true,
          writable: true,
        },
      ],
    ],
    () => {
      const sparseMerchants = new Array<{ is_official?: boolean | null }>(2);
      sparseMerchants[1] = { is_official: false };

      const peers: ClusterPeerPriceCandidate[] = [
        {
          id: 'peer-sparse-merchant',
          price_current: 27_000_000,
          merchants: sparseMerchants,
        },
        {
          id: 'peer-regular',
          price_current: 23_000_000,
          merchants: { is_official: false },
        },
      ];

      assert.equal(resolveClusterPeerFloorPrice(peers, 'self'), 23_000_000);
    }
  );
});

test('resolveClusterPeerFloorPrice ignores non-plain objects and accepts null-prototype records', () => {
  class PeerClass {
    id = 'class-peer';
    price_current = 1_000_000;
    merchants = { is_official: true };
  }

  class MerchantClass {
    is_official = true;
  }

  const dateWithFields = Object.assign(new Date(), {
    id: 'date-peer',
    price_current: 1_500_000,
    merchants: { is_official: true },
  });

  const mapWithFields = Object.assign(new Map(), {
    id: 'map-peer',
    price_current: 1_600_000,
    merchants: { is_official: true },
  });

  const nullProtoMerchant = Object.create(null) as { is_official?: boolean };
  nullProtoMerchant.is_official = true;

  const nullProtoPeer = Object.create(null) as ClusterPeerPriceCandidate;
  nullProtoPeer.id = 'null-proto-peer';
  nullProtoPeer.price_current = 25_000_000;
  nullProtoPeer.merchants = nullProtoMerchant;

  const peers = [
    null,
    undefined,
    42,
    'string-row',
    ['array-row'],
    new PeerClass(),
    dateWithFields,
    mapWithFields,
    {
      id: 'non-plain-merchant-peer',
      price_current: 20_000_000,
      merchants: Object.assign(new MerchantClass(), { is_official: true }),
    },
    nullProtoPeer,
  ] as unknown as ClusterPeerPriceCandidate[];

  assert.equal(resolveClusterPeerFloorPrice(peers, 'self'), 25_000_000);
});

test('resolveClusterPeerFloorPrice survives throwing getters on arrays, candidates, and nested merchants', () => {
  const throwingLengthProxy = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length getter exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  assert.equal(
    resolveClusterPeerFloorPrice(
      throwingLengthProxy as unknown as ClusterPeerPriceCandidate[],
      'self',
      17_000_000
    ),
    17_000_000
  );

  const throwingIndexArray: ClusterPeerPriceCandidate[] = [];
  Object.defineProperty(throwingIndexArray, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('index 0 exploded');
    },
  });
  throwingIndexArray[1] = {
    id: 'good-peer',
    price_current: 21_500_000,
    merchants: { is_official: true },
  };
  assert.equal(resolveClusterPeerFloorPrice(throwingIndexArray, 'self'), 21_500_000);

  const throwingPriceCandidate: ClusterPeerPriceCandidate = { id: 'bad-price' };
  Object.defineProperty(throwingPriceCandidate, 'price_current', {
    enumerable: true,
    get() {
      throw new Error('price_current exploded');
    },
  });

  const throwingIdCandidate: ClusterPeerPriceCandidate = { price_current: 26_000_000 };
  Object.defineProperty(throwingIdCandidate, 'id', {
    enumerable: true,
    get() {
      throw new Error('id exploded');
    },
  });

  const throwingMerchantArray: Array<{ is_official?: boolean }> = [];
  Object.defineProperty(throwingMerchantArray, 0, {
    enumerable: true,
    get() {
      throw new Error('merchant index 0 exploded');
    },
  });
  throwingMerchantArray[1] = { is_official: true };

  const throwingIsOfficial: { is_official?: boolean } = {};
  Object.defineProperty(throwingIsOfficial, 'is_official', {
    enumerable: true,
    get() {
      throw new Error('is_official exploded');
    },
  });

  assert.equal(
    resolveClusterPeerFloorPrice(
      [
        throwingPriceCandidate,
        throwingIdCandidate,
        {
          id: 'bad-official-getter',
          price_current: 15_000_000,
          merchants: throwingIsOfficial,
        },
        {
          id: 'second-merchant-official',
          price_current: 24_000_000,
          merchants: throwingMerchantArray,
        },
      ],
      'self'
    ),
    24_000_000
  );
});

test('resolveClusterPeerFloorPrice rejects NaN, Infinity, non-positive, and oversized prices', () => {
  const invalidPricePeers: ClusterPeerPriceCandidate[] = [
    { id: 'nan', price_current: Number.NaN, merchants: { is_official: true } },
    { id: 'inf', price_current: Number.POSITIVE_INFINITY, merchants: { is_official: true } },
    { id: 'ninf', price_current: Number.NEGATIVE_INFINITY, merchants: { is_official: true } },
    { id: 'str-inf', price_current: 'Infinity', merchants: { is_official: true } },
    { id: 'str-overflow', price_current: '1e400', merchants: { is_official: true } },
    { id: 'zero', price_current: 0, merchants: { is_official: true } },
    { id: 'neg', price_current: -15_000_000, merchants: { is_official: true } },
    { id: 'round-zero', price_current: 0.4, merchants: { is_official: true } },
    { id: 'hex', price_current: '0x1000000', merchants: { is_official: true } },
    {
      id: 'over-max',
      price_current: MAX_VALID_VND_PRICE + 1,
      merchants: { is_official: true },
    },
  ];

  assert.equal(resolveClusterPeerFloorPrice(invalidPricePeers, 'self'), undefined);
  assert.equal(resolveClusterPeerFloorPrice(invalidPricePeers, 'self', Number.NaN), undefined);
  assert.equal(
    resolveClusterPeerFloorPrice(invalidPricePeers, 'self', Number.POSITIVE_INFINITY),
    undefined
  );
  assert.equal(resolveClusterPeerFloorPrice(invalidPricePeers, 'self', 0), undefined);
  assert.equal(resolveClusterPeerFloorPrice(invalidPricePeers, 'self', -500), undefined);
  assert.equal(resolveClusterPeerFloorPrice(invalidPricePeers, 'self', 0.4), undefined);
  assert.equal(
    resolveClusterPeerFloorPrice(invalidPricePeers, 'self', MAX_VALID_VND_PRICE + 1),
    undefined
  );
  assert.equal(
    resolveClusterPeerFloorPrice(invalidPricePeers, 'self', MAX_VALID_VND_PRICE),
    MAX_VALID_VND_PRICE
  );
});

test('resolveClusterPeerFloorPrice enforces MAX_CLUSTER_PEER_ROWS fail-closed and handles real floor scenarios', () => {
  assert.equal(MAX_CLUSTER_PEER_ROWS, 2_000_000);

  const rowsAtExactLimit = new Array<ClusterPeerPriceCandidate>(MAX_CLUSTER_PEER_ROWS);
  rowsAtExactLimit[MAX_CLUSTER_PEER_ROWS - 1] = {
    id: 'peer-within-limit',
    price_current: 19_990_000,
    merchants: { is_official: false },
  };
  assert.equal(resolveClusterPeerFloorPrice(rowsAtExactLimit, 'self'), 19_990_000);

  const rowsPastLimit = new Array<ClusterPeerPriceCandidate>(MAX_CLUSTER_PEER_ROWS + 1);
  rowsPastLimit[MAX_CLUSTER_PEER_ROWS - 1] = {
    id: 'peer-within-limit',
    price_current: 19_990_000,
    merchants: { is_official: false },
  };
  rowsPastLimit[MAX_CLUSTER_PEER_ROWS] = {
    id: 'peer-past-limit',
    price_current: 12_000_000,
    merchants: { is_official: true },
  };
  assert.throws(
    () => resolveClusterPeerFloorPrice(rowsPastLimit, 'self'),
    /Cluster peer array exceeds maximum length 2000000/
  );

  const realPeers: ClusterPeerPriceCandidate[] = [
    {
      id: '  self-1\u0000 ',
      cluster_id: 'v-256',
      price_current: 1_000_000,
      merchants: { is_official: true },
    },
    {
      id: 'peer-bait',
      cluster_id: 'v-256',
      price_current: 18_490_000.6,
      merchants: { is_official: false },
    },
    {
      id: 'peer-other-variant',
      cluster_id: 'v-512',
      price_current: 17_000_000,
      merchants: { is_official: true },
    },
    {
      id: 'peer-null-variant',
      cluster_id: null,
      price_current: 16_000_000,
      merchants: { is_official: true },
    },
    {
      id: 'peer-mall',
      cluster_id: 'v-256',
      price_current: '23990000.4',
      merchants: [{ is_official: true }],
    },
  ];

  assert.equal(resolveClusterPeerFloorPrice(realPeers, 'self-1', 25_000_000, 'v-256'), 23_990_000);
  assert.equal(resolveClusterPeerFloorPrice(realPeers, 'self-1', 25_000_000, null), undefined);
  assert.equal(resolveClusterPeerFloorPrice(realPeers, 'self-1', 25_000_000, '  '), undefined);
  assert.equal(resolveClusterPeerFloorPrice([], 'self-1', 24_990_000.6, 'v-256'), 24_990_001);
});
