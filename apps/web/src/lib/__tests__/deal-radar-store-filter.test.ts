import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterRadarItemsByStore,
  filterRadarSpreadsByStore,
  normalizeRadarStoreKey,
  resolveActiveRadarStore,
  summarizeRadarStores,
} from '../deal-radar-store-filter';

test('normalizeRadarStoreKey resolves known platforms, domains, and rejects blank inputs', () => {
  assert.equal(normalizeRadarStoreKey('shopee')?.key, 'shopee');
  assert.equal(
    normalizeRadarStoreKey('https://shopee.vn/item/123')?.key,
    'shopee'
  );
  assert.equal(normalizeRadarStoreKey('tgdd')?.key, 'tgdd');
  assert.equal(normalizeRadarStoreKey('thegioididong.com')?.key, 'tgdd');
  assert.equal(
    normalizeRadarStoreKey('cellphones.com.vn')?.label,
    'CellphoneS'
  );

  assert.equal(normalizeRadarStoreKey(''), null);
  assert.equal(normalizeRadarStoreKey('   '), null);
  assert.equal(normalizeRadarStoreKey('all'), null);
  assert.equal(normalizeRadarStoreKey('all.vn'), null);
  assert.equal(normalizeRadarStoreKey('store'), null);
  assert.equal(normalizeRadarStoreKey('__proto__'), null);
  assert.equal(normalizeRadarStoreKey('constructor'), null);
  assert.equal(normalizeRadarStoreKey('prototype'), null);
  assert.equal(normalizeRadarStoreKey('toString'), null);
  assert.equal(normalizeRadarStoreKey(null), null);
  assert.equal(normalizeRadarStoreKey(undefined), null);
  assert.equal(normalizeRadarStoreKey(123), null);
});

test('summarizeRadarStores aggregates counts across genuine, trap, and spread rows without double-counting same-store spreads', () => {
  const genuine = [
    { platform: 'cellphones' },
    { platform: 'cellphones.com.vn' },
    { platform: 'tgdd' },
    { platform: '' },
  ];
  const traps = [
    { platform: 'shopee' },
    { platform: 'shopee.vn' },
    { platform: 'tiki' },
  ];
  const spreads = [
    { cheapestPlatform: 'thegioididong', priciestPlatform: 'shopee' },
    // Same store on both ends should only count once for this spread row
    { cheapestPlatform: 'tiki', priciestPlatform: 'tiki.vn' },
  ];

  const options = summarizeRadarStores(genuine, traps, spreads);

  assert.deepEqual(
    options.map((o) => ({
      key: o.key,
      count: o.count,
      genuineCount: o.genuineCount,
      trapCount: o.trapCount,
      spreadCount: o.spreadCount,
    })),
    [
      // shopee: 2 traps + 1 spread = 3
      {
        key: 'shopee',
        count: 3,
        genuineCount: 0,
        trapCount: 2,
        spreadCount: 1,
      },
      // cellphones: 2 genuine = 2 (beats tgdd & tiki on genuineCount tie-breaker)
      {
        key: 'cellphones',
        count: 2,
        genuineCount: 2,
        trapCount: 0,
        spreadCount: 0,
      },
      // tgdd: 1 genuine + 1 spread = 2 (beats tiki on genuineCount tie-breaker)
      { key: 'tgdd', count: 2, genuineCount: 1, trapCount: 0, spreadCount: 1 },
      // tiki: 1 trap + 1 deduplicated spread = 2
      { key: 'tiki', count: 2, genuineCount: 0, trapCount: 1, spreadCount: 1 },
    ]
  );
});

test('summarizeRadarStores breaks equal total and genuine counts alphabetically by store label', () => {
  const options = summarizeRadarStores(
    [{ platform: 'tiki' }, { platform: 'fptshop' }],
    [],
    []
  );
  assert.deepEqual(
    options.map((o) => o.key),
    ['fptshop', 'tiki']
  );
});

test('filterRadarItemsByStore filters by normalized store key and returns all when set to all', () => {
  const items = [
    { id: '1', platform: 'shopee.vn' },
    { id: '2', platform: 'cellphones' },
    { id: '3', platform: 'SHOPEE' },
    { id: '4', platform: '' },
  ];

  assert.equal(filterRadarItemsByStore(items, 'all').length, 4);
  assert.equal(filterRadarItemsByStore(items, '').length, 4);
  assert.deepEqual(
    filterRadarItemsByStore(items, 'shopee').map((i) => i.id),
    ['1', '3']
  );
  assert.deepEqual(filterRadarItemsByStore(items, 'lazada'), []);
});

test('filterRadarSpreadsByStore matches either cheapestPlatform or priciestPlatform', () => {
  const spreads = [
    { id: 's1', cheapestPlatform: 'cellphones', priciestPlatform: 'hoangha' },
    {
      id: 's2',
      cheapestPlatform: 'tgdd',
      priciestPlatform: 'cellphones.com.vn',
    },
    { id: 's3', cheapestPlatform: 'tiki', priciestPlatform: 'shopee' },
  ];

  assert.equal(filterRadarSpreadsByStore(spreads, 'all').length, 3);
  assert.deepEqual(
    filterRadarSpreadsByStore(spreads, 'cellphones').map((s) => s.id),
    ['s1', 's2']
  );
  assert.deepEqual(
    filterRadarSpreadsByStore(spreads, 'shopee').map((s) => s.id),
    ['s3']
  );
});

test('resolveActiveRadarStore preserves valid selection and resets to all when absent', () => {
  const options = summarizeRadarStores(
    [{ platform: 'shopee' }, { platform: 'tiki' }],
    [],
    []
  );
  assert.equal(resolveActiveRadarStore('shopee', options), 'shopee');
  assert.equal(resolveActiveRadarStore('all', options), 'all');
  assert.equal(resolveActiveRadarStore('cellphones', options), 'all');
});
