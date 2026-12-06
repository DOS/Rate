import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  LocationDistrictFacet,
  LocationProvinceFacet,
} from '@repo/shared-data/rules';
import {
  CHAIN_BRANCH_SORT_OPTIONS,
  DEFAULT_CHAIN_BRANCHES_URL_STATE,
  DEFAULT_CHAIN_BRANCH_SORT,
  buildChainBranchesHistoryUrl,
  hasChainBranchUrlParams,
  isDefaultChainBranchesUrlState,
  mergeChainBranchesSearchParams,
  parseChainBranchesUrlState,
  resolveChainBranchesMaxPage,
  sanitizeChainBranchSort,
  syncChainBranchesHistory,
  type ChainBranchesHistoryLike,
  type ChainBranchesLocationLike,
  type ChainBranchesUrlState,
  type ParseChainBranchesUrlOptions,
} from '@/lib/chain-branches-url';
import {
  buildReverseRelatedTabHistoryUrl,
  hasReverseRelatedTabParam,
  mergeReverseRelatedTabSearchParams,
  parseReverseRelatedTabParam,
  sanitizeReverseRelatedTab,
  syncReverseRelatedTabHistory,
  type ReverseRelatedHistoryLike,
  type ReverseRelatedLocationLike,
} from '@/lib/reverse-related-url';
import {
  SALE_STATES,
  listingCountForSaleState,
  masterSaleState,
  saleStateLabelKey,
  saleStateOfMaster,
  type SaleStateInput,
} from '@/lib/sale-state';

const SAMPLE_PROVINCES: readonly LocationProvinceFacet[] = [
  { code: 'ho-chi-minh', count: 50 },
  { code: 'ha-noi', count: 17 },
];

const SAMPLE_DISTRICTS: readonly LocationDistrictFacet[] = [
  { code: 'quan-1', province_code: 'ho-chi-minh', count: 30 },
  { code: 'quan-3', province_code: 'ho-chi-minh', count: 20 },
  { code: 'hoan-kiem', province_code: 'ha-noi', count: 17 },
];

function defineRaw(
  target: object,
  key: PropertyKey,
  props: Record<string, unknown>
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(props)) {
    desc[k] = v;
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class FakeChainInput {
  provinceCode = 'ho-chi-minh';
  districtCode = 'quan-1';
  sort = 'expert_desc';
  page = 2;
  provinces = SAMPLE_PROVINCES;
  districts = SAMPLE_DISTRICTS;
  total = 67;
  pageSize = 24;
  code = 'ho-chi-minh';
  province_code = 'ho-chi-minh';
  count = 50;
}

class FakeSaleInput {
  minPrice = 20_000_000;
  min_price = 20_000_000;
  listingCount = 3;
  vn_sale_state = 'discontinued';
  metadata = { vn_sale_state: 'discontinued' };
  availabilityStatus = 'Discontinued';
  specifications = { availability: { status: 'Discontinued' } };
  availability = { status: 'Discontinued' };
  status = 'Discontinued';
}

class HostLocation {
  private _pathname: string;
  private _search: string;
  private _hash: string;

  constructor(pathname: string, search: string, hash: string) {
    this._pathname = pathname;
    this._search = search;
    this._hash = hash;
  }

  get pathname(): string {
    return this._pathname;
  }
  get search(): string {
    return this._search;
  }
  get hash(): string {
    return this._hash;
  }
}

class HostHistory {
  readonly calls: Array<{ data: unknown; unused: string; url: unknown }> = [];
  private _state: unknown;

  constructor(state: unknown) {
    this._state = state;
  }

  get state(): unknown {
    return this._state;
  }

  replaceState(data: unknown, unused: string, url?: string | URL | null): void {
    this.calls.push({ data, unused, url });
  }
}

describe('chain-branches-url hardening guards (DOS/Rate#3096)', () => {
  it('rejects non-plain records and revoked Proxies across all entrypoints', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    const revParams = Proxy.revocable(
      new URLSearchParams('province=ho-chi-minh&page=2'),
      {}
    );
    revParams.revoke();

    const nonPlain: unknown[] = [
      Object.assign(new Date(), { provinceCode: 'ho-chi-minh', page: 2 }),
      Object.assign(new Map(), { provinceCode: 'ho-chi-minh', page: 2 }),
      Object.assign(new Set(['ho-chi-minh']), {
        provinceCode: 'ho-chi-minh',
        page: 2,
      }),
      Object.assign(/chain/, { provinceCode: 'ho-chi-minh', page: 2 }),
      Object.assign(new Error('boom'), {
        provinceCode: 'ho-chi-minh',
        page: 2,
      }),
      new FakeChainInput(),
      Object.assign([], { provinceCode: 'ho-chi-minh', page: 2 }),
      revObj.proxy,
      revArr.proxy,
      revParams.proxy,
      null,
      undefined,
      42,
      true,
    ];

    for (const bad of nonPlain) {
      assert.deepEqual(
        parseChainBranchesUrlState(bad as string, {
          provinces: SAMPLE_PROVINCES,
          districts: SAMPLE_DISTRICTS,
        }),
        DEFAULT_CHAIN_BRANCHES_URL_STATE
      );
      assert.deepEqual(
        parseChainBranchesUrlState(
          '?province=ho-chi-minh&page=2',
          bad as ParseChainBranchesUrlOptions
        ),
        {
          provinceCode: null,
          districtCode: null,
          sort: DEFAULT_CHAIN_BRANCH_SORT,
          page: 2,
        }
      );
      assert.equal(
        resolveChainBranchesMaxPage(
          bad as Parameters<typeof resolveChainBranchesMaxPage>[0]
        ),
        1
      );
      assert.equal(
        isDefaultChainBranchesUrlState(bad as ChainBranchesUrlState),
        true
      );
      assert.equal(hasChainBranchUrlParams(bad as string), false);
      assert.equal(
        mergeChainBranchesSearchParams(
          bad as string,
          bad as ChainBranchesUrlState
        ).toString(),
        ''
      );
      assert.equal(
        buildChainBranchesHistoryUrl(
          bad as ChainBranchesLocationLike,
          bad as ChainBranchesUrlState
        ),
        ''
      );
      assert.equal(
        syncChainBranchesHistory(
          bad as ChainBranchesLocationLike,
          bad as ChainBranchesHistoryLike,
          {
            provinceCode: 'ho-chi-minh',
            districtCode: null,
            sort: 'rating_desc',
            page: 1,
          }
        ),
        false
      );
    }

    // Non-plain facet entries inside provinces/districts arrays are ignored.
    assert.deepEqual(
      parseChainBranchesUrlState('?province=ho-chi-minh&district=quan-1', {
        provinces: [
          new FakeChainInput() as unknown as LocationProvinceFacet,
          revObj.proxy as unknown as LocationProvinceFacet,
        ],
        districts: [
          new FakeChainInput() as unknown as LocationDistrictFacet,
          revObj.proxy as unknown as LocationDistrictFacet,
        ],
      }),
      DEFAULT_CHAIN_BRANCHES_URL_STATE
    );
  });

  it('preserves native URLSearchParams (with shadowed methods) and host Location/History', () => {
    const usp = new URLSearchParams(
      'utm_source=fb&province=HO-CHI-MINH&district=QUAN-1&sort=name_asc&page=2&__proto__=evil&constructor=bad&prototype=nope'
    );
    Object.defineProperties(usp, {
      get: {
        value() {
          throw new Error('shadowed get');
        },
      },
      has: {
        value() {
          throw new Error('shadowed has');
        },
      },
      forEach: {
        value() {
          throw new Error('shadowed forEach');
        },
      },
      toString: {
        value() {
          throw new Error('shadowed toString');
        },
      },
    });

    const parsed = parseChainBranchesUrlState(usp, {
      provinces: SAMPLE_PROVINCES,
      districts: SAMPLE_DISTRICTS,
      total: 67,
      pageSize: 24,
    });
    assert.deepEqual(parsed, {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sort: 'name_asc',
      page: 2,
    });
    assert.equal(hasChainBranchUrlParams(usp), true);

    const merged = mergeChainBranchesSearchParams(usp, {
      provinceCode: 'ha-noi',
      districtCode: null,
      sort: 'rating_desc',
      page: 1,
    });
    assert.equal(merged.has('__proto__'), false);
    assert.equal(merged.has('constructor'), false);
    assert.equal(merged.has('prototype'), false);
    assert.equal(merged.toString(), 'utm_source=fb&province=ha-noi');

    const loc = new HostLocation(
      '/chains/highlands',
      '?utm_source=fb',
      '#branches'
    );
    const hist = new HostHistory({ key: 'host-state' });
    const synced = syncChainBranchesHistory(loc, hist, {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sort: 'expert_desc',
      page: 2,
    });
    assert.equal(synced, true);
    assert.equal(hist.calls.length, 1);
    assert.deepEqual(hist.calls[0], {
      data: { key: 'host-state' },
      unused: '',
      url: '/chains/highlands?utm_source=fb&province=ho-chi-minh&district=quan-1&sort=expert_desc&page=2#branches',
    });
  });

  it('handles sparse/huge facet arrays, throwing getters, non-finite numbers, and lone surrogates', () => {
    const sparseProvinces = new Array<LocationProvinceFacet>(1_000_000);
    sparseProvinces[999_999] = {
      code: 'ho-chi-minh',
      count: 50,
    };
    const throwingFacet = {};
    defineRaw(throwingFacet, 'code', {
      enumerable: true,
      get() {
        throw new Error('code boom');
      },
    });
    sparseProvinces[5] = throwingFacet as LocationProvinceFacet;
    defineRaw(sparseProvinces, 10, {
      enumerable: true,
      get() {
        throw new Error('slot boom');
      },
    });

    const parsed = parseChainBranchesUrlState('?province=ho-chi-minh&page=2', {
      provinces: sparseProvinces,
      districts: [],
      total: 50,
      pageSize: 24,
    });
    assert.equal(parsed.provinceCode, 'ho-chi-minh');
    assert.equal(parsed.page, 2);

    // Fractional pageSize (< 1), NaN, Infinity, -Infinity, and -0 never divide by zero or return NaN/Infinity.
    for (const badSize of [
      0,
      -0,
      -5,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      assert.equal(
        resolveChainBranchesMaxPage({
          provinceCode: 'ho-chi-minh',
          districtCode: null,
          provinces: SAMPLE_PROVINCES,
          districts: SAMPLE_DISTRICTS,
          total: 50,
          pageSize: badSize,
        }),
        3
      );
    }
    assert.equal(
      resolveChainBranchesMaxPage({
        provinceCode: null,
        districtCode: null,
        provinces: [],
        districts: [],
        total: Number.POSITIVE_INFINITY,
        pageSize: 24,
      }),
      1
    );
    assert.equal(
      isDefaultChainBranchesUrlState({
        provinceCode: null,
        districtCode: null,
        sort: 'rating_desc',
        page: Number.NaN,
      }),
      true
    );
    assert.equal(
      mergeChainBranchesSearchParams('', {
        provinceCode: null,
        districtCode: null,
        sort: 'rating_desc',
        page: Number.POSITIVE_INFINITY,
      }).toString(),
      ''
    );

    // Lone UTF-16 surrogates are rejected consistently on repeated calls (stateless regex).
    for (let i = 0; i < 3; i += 1) {
      assert.equal(
        sanitizeChainBranchSort('expert_desc\uD800'),
        DEFAULT_CHAIN_BRANCH_SORT
      );
      assert.equal(
        sanitizeChainBranchSort('\uDC00name_asc'),
        DEFAULT_CHAIN_BRANCH_SORT
      );
      assert.deepEqual(
        parseChainBranchesUrlState(
          '?province=ho-chi-minh\uD800&sort=name_asc\uDC00&page=2\uD800',
          { provinces: SAMPLE_PROVINCES, districts: SAMPLE_DISTRICTS }
        ),
        DEFAULT_CHAIN_BRANCHES_URL_STATE
      );
      assert.equal(
        syncChainBranchesHistory(
          { pathname: '/chains/a\uD800', search: '', hash: '' },
          new HostHistory(null),
          {
            provinceCode: 'ho-chi-minh',
            districtCode: null,
            sort: 'rating_desc',
            page: 1,
          }
        ),
        false
      );
    }

    // Throwing replaceState returns false without crashing.
    assert.equal(
      syncChainBranchesHistory(
        { pathname: '/chains/a', search: '', hash: '' },
        {
          state: null,
          replaceState() {
            throw new Error('replaceState blocked');
          },
        },
        {
          provinceCode: 'ho-chi-minh',
          districtCode: null,
          sort: 'rating_desc',
          page: 1,
        }
      ),
      false
    );

    assert.equal(Object.isFrozen(CHAIN_BRANCH_SORT_OPTIONS), true);
  });

  it('is immune to Object.prototype and Array.prototype pollution', () => {
    const proto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    const pollutedKeys = [
      'provinceCode',
      'districtCode',
      'sort',
      'page',
      'provinces',
      'districts',
      'total',
      'pageSize',
      'code',
      'province_code',
      'count',
      'get',
      'set',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }
    const savedArr0 = Object.getOwnPropertyDescriptor(Array.prototype, '0');

    try {
      defineRaw(proto, 'provinceCode', {
        value: 'ho-chi-minh',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'districtCode', {
        value: 'quan-1',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'sort', {
        value: 'expert_desc',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'page', {
        value: 5,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'provinces', {
        value: SAMPLE_PROVINCES,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'districts', {
        value: SAMPLE_DISTRICTS,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'total', {
        value: 200,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'pageSize', {
        value: 10,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'code', {
        value: 'ho-chi-minh',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'province_code', {
        value: 'ho-chi-minh',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'count', {
        value: 99,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'get', {
        value() {
          throw new Error('polluted get');
        },
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'set', {
        value() {
          throw new Error('polluted set');
        },
        configurable: true,
        writable: true,
      });
      defineRaw(arrProto, '0', {
        value: { code: 'ho-chi-minh', name: 'TP.HCM', count: 50 },
        configurable: true,
        writable: true,
      });

      assert.equal(
        isDefaultChainBranchesUrlState({} as ChainBranchesUrlState),
        true
      );
      assert.equal(
        mergeChainBranchesSearchParams(
          '',
          {} as ChainBranchesUrlState
        ).toString(),
        ''
      );
      // Sparse array with hole at 0 must NOT read Array.prototype[0].
      const holey = new Array<LocationProvinceFacet>(1);
      assert.deepEqual(
        parseChainBranchesUrlState('?province=ho-chi-minh', {
          provinces: holey,
          districts: [],
        }),
        DEFAULT_CHAIN_BRANCHES_URL_STATE
      );
      assert.equal(
        resolveChainBranchesMaxPage(
          {} as Parameters<typeof resolveChainBranchesMaxPage>[0]
        ),
        1
      );
    } finally {
      for (const key of pollutedKeys) {
        const desc = saved.get(key);
        if (desc) Object.defineProperty(Object.prototype, key, desc);
        else delete proto[key];
      }
      if (savedArr0) Object.defineProperty(Array.prototype, '0', savedArr0);
      else delete arrProto['0'];
    }
  });
});

describe('reverse-related-url hardening guards (DOS/Rate#3096)', () => {
  it('rejects non-plain records, revoked Proxies, unsafe keys, and lone surrogates', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    const revParams = Proxy.revocable(
      new URLSearchParams('tab=credit-cards'),
      {}
    );
    revParams.revoke();
    const revSet = Proxy.revocable(new Set(['credit-cards']), {});
    revSet.revoke();

    for (const bad of [
      new Date(),
      new Map(),
      /tab/,
      new Error('boom'),
      revObj.proxy,
      revArr.proxy,
      revParams.proxy,
      revSet.proxy,
      null,
      undefined,
      123,
    ]) {
      assert.equal(sanitizeReverseRelatedTab(bad), null);
      assert.equal(
        parseReverseRelatedTabParam(bad as string, ['credit-cards']),
        null
      );
      assert.equal(
        parseReverseRelatedTabParam(
          '?tab=credit-cards',
          bad as unknown as readonly string[]
        ),
        null
      );
      assert.equal(hasReverseRelatedTabParam(bad as string), false);
      assert.equal(
        mergeReverseRelatedTabSearchParams(
          bad as string,
          bad as string
        ).toString(),
        ''
      );
      assert.equal(
        buildReverseRelatedTabHistoryUrl(
          bad as ReverseRelatedLocationLike,
          'credit-cards'
        ),
        '?tab=credit-cards'
      );
      assert.equal(
        syncReverseRelatedTabHistory(
          bad as ReverseRelatedLocationLike,
          bad as ReverseRelatedHistoryLike,
          'credit-cards'
        ),
        false
      );
    }

    for (let i = 0; i < 3; i += 1) {
      assert.equal(sanitizeReverseRelatedTab('credit-cards\uD800'), null);
      assert.equal(sanitizeReverseRelatedTab('\uDC00credit-cards'), null);
      assert.equal(sanitizeReverseRelatedTab('__proto__'), null);
      assert.equal(sanitizeReverseRelatedTab('constructor'), null);
      assert.equal(sanitizeReverseRelatedTab('prototype'), null);
    }
  });

  it('preserves native URLSearchParams, Set, host Location/History, and survives sparse arrays + prototype pollution', () => {
    const usp = new URLSearchParams(
      'province=ha-noi&tab=CREDIT-CARDS&__proto__=evil&constructor=bad'
    );
    Object.defineProperties(usp, {
      get: {
        value() {
          throw new Error('shadowed get');
        },
      },
      forEach: {
        value() {
          throw new Error('shadowed forEach');
        },
      },
      toString: {
        value() {
          throw new Error('shadowed toString');
        },
      },
    });

    const allowedSet = new Set(['credit-cards', 'bank-savings']);
    Object.defineProperty(allowedSet, 'forEach', {
      value() {
        throw new Error('shadowed Set.forEach');
      },
    });

    assert.equal(
      parseReverseRelatedTabParam(
        usp,
        allowedSet as unknown as readonly string[]
      ),
      'credit-cards'
    );
    assert.equal(hasReverseRelatedTabParam(usp), true);

    const merged = mergeReverseRelatedTabSearchParams(usp, 'bank-savings');
    assert.equal(merged.has('__proto__'), false);
    assert.equal(merged.has('constructor'), false);
    assert.equal(merged.toString(), 'province=ha-noi&tab=bank-savings');

    // Sparse huge array with throwing slot and Array.prototype[0] pollution.
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    const savedArr0 = Object.getOwnPropertyDescriptor(Array.prototype, '0');
    try {
      defineRaw(arrProto, '0', {
        value: 'credit-cards',
        configurable: true,
        writable: true,
      });
      const holey = new Array<string>(1);
      assert.equal(
        parseReverseRelatedTabParam('?tab=credit-cards', holey),
        null
      );

      const sparse = new Array<string>(1_000_000);
      defineRaw(sparse, 3, {
        enumerable: true,
        get() {
          throw new Error('slot 3 boom');
        },
      });
      sparse[999_999] = 'BANK-SAVINGS';
      assert.equal(
        parseReverseRelatedTabParam('?tab=bank-savings', sparse),
        'bank-savings'
      );
    } finally {
      if (savedArr0) Object.defineProperty(Array.prototype, '0', savedArr0);
      else delete arrProto['0'];
    }

    const loc = new HostLocation('/banks/vcb', '?province=ha-noi', '#related');
    const hist = new HostHistory({ scroll: 1 });
    assert.equal(syncReverseRelatedTabHistory(loc, hist, 'credit-cards'), true);
    assert.deepEqual(hist.calls[0], {
      data: { scroll: 1 },
      unused: '',
      url: '/banks/vcb?province=ha-noi&tab=credit-cards#related',
    });
  });
});

describe('sale-state hardening guards (DOS/Rate#3096)', () => {
  it('rejects non-plain records and revoked Proxies for input, master, metadata, and specs', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const nonPlain: unknown[] = [
      Object.assign(new Date(), {
        minPrice: 20_000_000,
        min_price: 20_000_000,
        vn_sale_state: 'discontinued',
        status: 'Discontinued',
      }),
      Object.assign(new Map(), {
        minPrice: 20_000_000,
        vn_sale_state: 'discontinued',
      }),
      Object.assign(new Set(), {
        minPrice: 20_000_000,
        vn_sale_state: 'discontinued',
      }),
      Object.assign(/sale/, {
        minPrice: 20_000_000,
        vn_sale_state: 'discontinued',
      }),
      Object.assign(new Error('boom'), {
        minPrice: 20_000_000,
        vn_sale_state: 'discontinued',
      }),
      new FakeSaleInput(),
      Object.assign([], {
        minPrice: 20_000_000,
        min_price: 20_000_000,
        vn_sale_state: 'discontinued',
        status: 'Discontinued',
      }),
      revObj.proxy,
      revArr.proxy,
      null,
      undefined,
      42,
      'discontinued',
    ];

    for (const bad of nonPlain) {
      assert.equal(masterSaleState(bad as SaleStateInput), 'no_stock');
      assert.equal(
        saleStateOfMaster(bad as Parameters<typeof saleStateOfMaster>[0], 2),
        'no_stock'
      );
      assert.equal(masterSaleState({ minPrice: 0, metadata: bad }), 'no_stock');
      assert.equal(
        saleStateOfMaster({ min_price: 0, specifications: bad }),
        'no_stock'
      );
      assert.equal(
        saleStateOfMaster({
          min_price: 0,
          specifications: { availability: bad },
        }),
        'no_stock'
      );
    }

    assert.equal(Object.isFrozen(SALE_STATES), true);
  });

  it('guards non-finite numbers, booleans/symbols/objects, -0, lone surrogates, and throwing getters', () => {
    // Non-finite minPrice or booleans/objects/symbols must never trigger on_sale.
    for (const badPrice of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -100,
      true,
      [20_000_000],
      Symbol('price'),
      {
        valueOf() {
          throw new Error('valueOf boom');
        },
      },
    ]) {
      assert.equal(
        masterSaleState({
          minPrice: badPrice as unknown as number,
        }),
        'no_stock'
      );
    }

    // Non-finite or negative listingCount is treated as unknown, -0 normalizes to 0 (not_listed).
    assert.equal(
      masterSaleState({ minPrice: 0, listingCount: Number.POSITIVE_INFINITY }),
      'no_stock'
    );
    assert.equal(
      masterSaleState({ minPrice: 0, listingCount: Number.NaN }),
      'no_stock'
    );
    assert.equal(
      masterSaleState({ minPrice: 0, listingCount: -3 }),
      'no_stock'
    );
    assert.equal(
      masterSaleState({ minPrice: 0, listingCount: -0 }),
      'not_listed'
    );

    // listingCountForSaleState handles non-finite, negative, and -0 cleanly.
    assert.equal(listingCountForSaleState(2, 0), 2);
    assert.equal(listingCountForSaleState(2, 1), undefined);
    assert.equal(listingCountForSaleState(0, -0), 0);
    assert.equal(Object.is(listingCountForSaleState(-0, 0), 0), true);
    assert.equal(
      listingCountForSaleState(Number.POSITIVE_INFINITY, 0),
      undefined
    );
    assert.equal(listingCountForSaleState(Number.NaN, 0), undefined);
    assert.equal(listingCountForSaleState(-2, 0), undefined);
    assert.equal(listingCountForSaleState(2, Number.NaN), undefined);
    assert.equal(
      listingCountForSaleState(2, Number.POSITIVE_INFINITY),
      undefined
    );
    assert.equal(listingCountForSaleState(2, -1), undefined);

    // Lone surrogates in curated metadata are rejected; lone surrogates in free-text status are stripped safely.
    assert.equal(
      masterSaleState({
        minPrice: 0,
        metadata: { vn_sale_state: 'discontinued\uD800' },
      }),
      'no_stock'
    );
    assert.equal(
      masterSaleState({
        minPrice: 0,
        availabilityStatus: 'Discontinued\uD800',
      }),
      'discontinued'
    );
    assert.equal(
      masterSaleState({
        minPrice: 0,
        availabilityStatus: '\uD800\uDC00',
      }),
      'no_stock'
    );

    // Throwing getters never crash.
    const throwingMaster = {};
    defineRaw(throwingMaster, 'min_price', {
      enumerable: true,
      get() {
        throw new Error('min_price boom');
      },
    });
    defineRaw(throwingMaster, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('metadata boom');
      },
    });
    defineRaw(throwingMaster, 'specifications', {
      enumerable: true,
      get() {
        throw new Error('specs boom');
      },
    });
    assert.equal(saleStateOfMaster(throwingMaster), 'no_stock');
    assert.equal(
      saleStateLabelKey(
        '__proto__' as unknown as Exclude<
          Parameters<typeof saleStateLabelKey>[0],
          never
        >
      ),
      'noStock'
    );
  });

  it('is immune to Object.prototype pollution', () => {
    const proto = Object.prototype as Record<string, unknown>;
    const pollutedKeys = [
      'minPrice',
      'min_price',
      'listingCount',
      'metadata',
      'vn_sale_state',
      'specifications',
      'availability',
      'status',
      'availabilityStatus',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }

    try {
      defineRaw(proto, 'minPrice', {
        value: 20_000_000,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'min_price', {
        value: 20_000_000,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'listingCount', {
        value: 5,
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'metadata', {
        value: { vn_sale_state: 'discontinued' },
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'vn_sale_state', {
        value: 'discontinued',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'specifications', {
        value: { availability: { status: 'Discontinued' } },
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'availability', {
        value: { status: 'Discontinued' },
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'status', {
        value: 'Discontinued',
        configurable: true,
        writable: true,
      });
      defineRaw(proto, 'availabilityStatus', {
        value: 'Discontinued',
        configurable: true,
        writable: true,
      });

      assert.equal(masterSaleState({} as SaleStateInput), 'no_stock');
      assert.equal(masterSaleState({ minPrice: 0, metadata: {} }), 'no_stock');
      assert.equal(saleStateOfMaster({}), 'no_stock');
      assert.equal(
        saleStateOfMaster({
          min_price: 0,
          metadata: {},
          specifications: { availability: {} },
        }),
        'no_stock'
      );
    } finally {
      for (const key of pollutedKeys) {
        const desc = saved.get(key);
        if (desc) Object.defineProperty(Object.prototype, key, desc);
        else delete proto[key];
      }
    }
  });
});

describe('client-safety and dash hygiene static checks (DOS/Rate#3096)', () => {
  it('keeps zero node:* imports and zero em/en dashes in all 3 hardened modules', () => {
    const libDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..'
    );
    for (const file of [
      'chain-branches-url.ts',
      'reverse-related-url.ts',
      'sale-state.ts',
    ]) {
      const src = readFileSync(path.join(libDir, file), 'utf8');
      assert.equal(
        /\bnode:[a-z0-9_-]+/i.test(src),
        false,
        `${file} must remain client-safe with zero node:* imports`
      );
      assert.equal(
        /[\u2013\u2014]|&mdash;/.test(src),
        false,
        `${file} must not contain em-dashes or en-dashes`
      );
    }
  });
});
