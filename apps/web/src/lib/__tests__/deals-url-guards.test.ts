import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DEALS_MAX_BUDGET_VND,
  DEFAULT_DEALS_URL_STATE,
  MAX_DEALS_SEARCH_QUERY_LENGTH,
  MAX_DEALS_URL_PAGE,
  buildDealsUrlHref,
  formatDealsUrlSearch,
  hasDealsUrlParams,
  isDefaultDealsUrlState,
  mergeDealsSearchParams,
  normalizeDealsUrlState,
  parseDealsUrlParams,
  sanitizeDealsBudget,
  syncDealsHistory,
  type DealsHistoryLike,
  type DealsLocationLike,
  type DealsSearchInput,
  type DealsUrlState,
  type ParseDealsUrlOptions,
} from '@/lib/deals-url';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

class FakeDealsInput {
  cat = 'smartphones';
  persona = 'gaming';
  saleMode = 'genuine_sale_drops';
  sort = 'price_asc';
  budget = 20_000_000;
  q = 'iPhone';
  page = 3;
  maxPage = 2;
  validCategories = ['smartphones'];
  basePath = '/evil';
  hash = '#evil';
  currentSearch = '?cat=laptops';
}

describe('deals-url prototype and query-param guards (DOS/Rate#3058)', () => {
  it('rejects non-plain records (Date, Map, Set, RegExp, Error, class instances, arrays, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    const revParams = Proxy.revocable(new URLSearchParams('cat=laptops'), {});
    revParams.revoke();
    const revSet = Proxy.revocable(new Set(['smartphones']), {});
    revSet.revoke();

    const dateObj = Object.assign(new Date(), {
      cat: 'smartphones',
      page: '4',
      maxPage: 2,
      basePath: '/custom',
    });
    const mapObj = Object.assign(new Map(), {
      cat: 'smartphones',
      page: '4',
    });
    const setObj = Object.assign(new Set(['smartphones']), {
      cat: 'smartphones',
      page: '4',
    });
    const regexObj = Object.assign(/deals/, {
      cat: 'smartphones',
      page: '4',
    });
    const errObj = Object.assign(new Error('boom'), {
      cat: 'smartphones',
      page: '4',
    });
    const classObj = new FakeDealsInput();
    const arrObj = Object.assign(['smartphones'], {
      cat: 'smartphones',
      page: '4',
    });

    const nonPlainRecords: unknown[] = [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      errObj,
      classObj,
      arrObj,
      revObj.proxy,
      revArr.proxy,
      revParams.proxy,
      revSet.proxy,
    ];

    for (const bad of nonPlainRecords) {
      assert.deepEqual(
        parseDealsUrlParams(bad as DealsSearchInput),
        DEFAULT_DEALS_URL_STATE
      );
      assert.equal(hasDealsUrlParams(bad as DealsSearchInput), false);
      assert.deepEqual(
        normalizeDealsUrlState(bad as Partial<DealsUrlState>),
        DEFAULT_DEALS_URL_STATE
      );
      assert.equal(isDefaultDealsUrlState(bad as Partial<DealsUrlState>), true);
      assert.equal(
        mergeDealsSearchParams(
          bad as DealsSearchInput,
          DEFAULT_DEALS_URL_STATE
        ).toString(),
        ''
      );
      assert.equal(
        buildDealsUrlHref(
          bad as Partial<DealsUrlState>,
          bad as ParseDealsUrlOptions
        ),
        '/deals'
      );
      assert.equal(
        formatDealsUrlSearch(
          bad as Partial<DealsUrlState>,
          bad as ParseDealsUrlOptions
        ),
        ''
      );
      // Non-plain options are ignored cleanly rather than throwing or overriding defaults.
      assert.equal(
        parseDealsUrlParams(
          '?cat=smartphones&page=5',
          bad as ParseDealsUrlOptions
        ).page,
        5
      );
      // Invalid validCategories fails closed for non-default categories.
      if (bad !== setObj && bad !== arrObj) {
        assert.equal(
          parseDealsUrlParams('?cat=smartphones', {
            validCategories: bad as unknown as readonly string[],
          }).cat,
          'all'
        );
      }
    }

    // Revoked Proxy for locationLike / historyLike never throws.
    assert.equal(
      syncDealsHistory(
        revObj.proxy as DealsLocationLike,
        revObj.proxy as DealsHistoryLike,
        { cat: 'smartphones' }
      ),
      false
    );
  });

  it('preserves native URLSearchParams and Set even when instance methods are shadowed', () => {
    const usp = new URLSearchParams(
      'utm_source=fb&cat=smartphones&persona=gaming&budget=20000000&page=3&__proto__=evil&constructor=bad&prototype=nope'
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

    const validSet = new Set(['smartphones', 'laptops']);
    Object.defineProperty(validSet, 'has', {
      value() {
        throw new Error('shadowed Set.has');
      },
    });

    const parsed = parseDealsUrlParams(usp, { validCategories: validSet });
    assert.deepEqual(parsed, {
      cat: 'smartphones',
      persona: 'gaming',
      saleMode: 'all',
      sort: 'best_value',
      budget: 20_000_000,
      q: '',
      page: 3,
    });
    assert.equal(hasDealsUrlParams(usp), true);

    const merged = mergeDealsSearchParams(usp, {
      cat: 'laptops',
      budget: 15_000_000,
      page: 2,
    });
    assert.equal(merged.has('__proto__'), false);
    assert.equal(merged.has('constructor'), false);
    assert.equal(merged.has('prototype'), false);
    assert.equal(
      merged.toString(),
      'utm_source=fb&cat=laptops&budget=15000000&page=2'
    );
  });

  it('survives throwing getters on search records, state, options, array slots, and location/history', () => {
    const searchRecord: Record<string, unknown> = {
      cat: 'laptops',
      page: '4',
      utm_source: 'ok',
    };
    Object.defineProperty(searchRecord, 'persona', {
      enumerable: true,
      get() {
        throw new Error('persona getter boom');
      },
    });
    Object.defineProperty(searchRecord, 'budget', {
      enumerable: true,
      get() {
        throw new Error('budget getter boom');
      },
    });
    const throwingArray: unknown[] = [];
    Object.defineProperty(throwingArray, 0, {
      enumerable: true,
      get() {
        throw new Error('slot 0 boom');
      },
    });
    searchRecord.q = throwingArray;

    assert.deepEqual(parseDealsUrlParams(searchRecord as DealsSearchInput), {
      cat: 'laptops',
      persona: 'value_hunter',
      saleMode: 'all',
      sort: 'best_value',
      budget: DEFAULT_DEALS_MAX_BUDGET_VND,
      q: '',
      page: 4,
    });

    const throwingState: Record<string, unknown> = { cat: 'smartphones' };
    Object.defineProperty(throwingState, 'sort', {
      enumerable: true,
      get() {
        throw new Error('sort boom');
      },
    });
    Object.defineProperty(throwingState, 'budget', {
      enumerable: true,
      get() {
        throw new Error('budget boom');
      },
    });
    assert.deepEqual(
      normalizeDealsUrlState(throwingState as Partial<DealsUrlState>),
      {
        ...DEFAULT_DEALS_URL_STATE,
        cat: 'smartphones',
      }
    );

    const throwingOptions: Record<string, unknown> = {};
    Object.defineProperty(throwingOptions, 'maxPage', {
      enumerable: true,
      get() {
        throw new Error('maxPage boom');
      },
    });
    Object.defineProperty(throwingOptions, 'validCategories', {
      enumerable: true,
      get() {
        throw new Error('validCategories boom');
      },
    });
    Object.defineProperty(throwingOptions, 'currentSearch', {
      enumerable: true,
      get() {
        throw new Error('currentSearch boom');
      },
    });
    assert.equal(
      formatDealsUrlSearch(
        { cat: 'laptops', budget: 20_000_000 },
        throwingOptions
      ),
      '?cat=laptops&budget=20000000'
    );
    assert.deepEqual(
      parseDealsUrlParams(
        '?cat=smartphones&page=5',
        throwingOptions as ParseDealsUrlOptions
      ),
      {
        ...DEFAULT_DEALS_URL_STATE,
        cat: 'smartphones',
        page: 5,
      }
    );

    const throwingCategories: unknown[] = [];
    Object.defineProperty(throwingCategories, 0, {
      enumerable: true,
      get() {
        throw new Error('cat slot 0 boom');
      },
    });
    throwingCategories[1] = 'smartphones';
    assert.equal(
      parseDealsUrlParams('?cat=smartphones', {
        validCategories: throwingCategories as readonly string[],
      }).cat,
      'smartphones'
    );

    const throwingLocation = {
      get pathname(): string {
        throw new Error('pathname boom');
      },
      search: '?cat=laptops',
      hash: '',
    };
    const throwingHistory: DealsHistoryLike = {
      state: null,
      replaceState() {
        throw new Error('SecurityError');
      },
    };
    assert.equal(
      syncDealsHistory(throwingLocation, throwingHistory, {
        cat: 'smartphones',
      }),
      false
    );
    assert.equal(
      syncDealsHistory(
        { pathname: '/deals', search: '', hash: '' },
        throwingHistory,
        { cat: 'smartphones' }
      ),
      false
    );
  });

  it('handles sparse/huge arrays without hanging and ignores Array.prototype pollution', () => {
    const hugeEmpty = new Array<string>(10_000_000);
    assert.equal(
      parseDealsUrlParams('?cat=smartphones', { validCategories: hugeEmpty })
        .cat,
      'all'
    );

    const sparseCats: string[] = [];
    sparseCats[1_000_000] = 'smartphones';
    (sparseCats as unknown as Record<string, unknown>).extra = 'laptops';

    const sparseParam = new Array<string>(10_000_000);
    sparseParam[500_000] = 'laptops';

    const origProto0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    Object.defineProperty(Array.prototype, 0, {
      configurable: true,
      enumerable: true,
      get() {
        return 'monitors';
      },
      set() {
        throw new Error('Array.prototype[0] setter triggered');
      },
    });
    try {
      // Finds own element at sparse index 1_000_000, ignores polluted index 0 and non-index .extra.
      assert.equal(
        parseDealsUrlParams('?cat=smartphones', {
          validCategories: sparseCats,
        }).cat,
        'smartphones'
      );
      assert.equal(
        parseDealsUrlParams('?cat=monitors', { validCategories: sparseCats })
          .cat,
        'all'
      );
      assert.equal(
        parseDealsUrlParams('?cat=laptops', { validCategories: sparseCats })
          .cat,
        'all'
      );
      // Sparse query param array without own index 0 does not inherit Array.prototype[0].
      assert.equal(parseDealsUrlParams({ cat: sparseParam }).cat, 'all');
    } finally {
      if (origProto0) {
        Object.defineProperty(Array.prototype, 0, origProto0);
      } else {
        delete (Array.prototype as unknown as Record<number, unknown>)[0];
      }
    }
  });

  it('survives Object.prototype property and get/set descriptor pollution', () => {
    const pollutedKeys = [
      'cat',
      'persona',
      'saleMode',
      'sort',
      'budget',
      'q',
      'page',
      'maxPage',
      'validCategories',
      'basePath',
      'hash',
      'currentSearch',
      'pathname',
      'search',
      'get',
      'set',
    ] as const;

    const originals = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      originals.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
    }

    try {
      Object.defineProperty(Object.prototype, 'cat', {
        configurable: true,
        writable: true,
        value: 'laptops',
      });
      Object.defineProperty(Object.prototype, 'persona', {
        configurable: true,
        writable: true,
        value: 'gaming',
      });
      Object.defineProperty(Object.prototype, 'saleMode', {
        configurable: true,
        writable: true,
        value: 'genuine_sale_drops',
      });
      Object.defineProperty(Object.prototype, 'sort', {
        configurable: true,
        writable: true,
        value: 'price_asc',
      });
      Object.defineProperty(Object.prototype, 'budget', {
        configurable: true,
        writable: true,
        value: 20_000_000,
      });
      Object.defineProperty(Object.prototype, 'q', {
        configurable: true,
        writable: true,
        value: 'polluted',
      });
      Object.defineProperty(Object.prototype, 'page', {
        configurable: true,
        writable: true,
        value: 9,
      });
      Object.defineProperty(Object.prototype, 'maxPage', {
        configurable: true,
        writable: true,
        value: 1,
      });
      Object.defineProperty(Object.prototype, 'validCategories', {
        configurable: true,
        writable: true,
        value: ['monitors'],
      });
      Object.defineProperty(Object.prototype, 'basePath', {
        configurable: true,
        writable: true,
        value: '/polluted',
      });
      Object.defineProperty(Object.prototype, 'hash', {
        configurable: true,
        writable: true,
        value: '#polluted',
      });
      Object.defineProperty(Object.prototype, 'currentSearch', {
        configurable: true,
        writable: true,
        value: '?utm_source=polluted',
      });
      Object.defineProperty(Object.prototype, 'pathname', {
        configurable: true,
        writable: true,
        value: '/polluted',
      });
      Object.defineProperty(Object.prototype, 'search', {
        configurable: true,
        writable: true,
        value: '?cat=laptops',
      });
      defineRaw(Object.prototype, 'get', {
        configurable: true,
        writable: true,
        value() {
          throw new Error('Object.prototype.get invoked');
        },
      });
      defineRaw(Object.prototype, 'set', {
        configurable: true,
        writable: true,
        value() {
          throw new Error('Object.prototype.set invoked');
        },
      });

      assert.deepEqual(parseDealsUrlParams({}), DEFAULT_DEALS_URL_STATE);
      assert.deepEqual(normalizeDealsUrlState({}), DEFAULT_DEALS_URL_STATE);
      assert.equal(buildDealsUrlHref({}), '/deals');
      assert.equal(buildDealsUrlHref({}, {}), '/deals');
      assert.equal(formatDealsUrlSearch({}, {}), '');
      assert.deepEqual(parseDealsUrlParams('?cat=smartphones&page=5', {}), {
        ...DEFAULT_DEALS_URL_STATE,
        cat: 'smartphones',
        page: 5,
      });
      assert.equal(
        syncDealsHistory(
          {} as DealsLocationLike,
          { state: null, replaceState() {} },
          { cat: 'smartphones' }
        ),
        false
      );
    } finally {
      for (const key of pollutedKeys) {
        const orig = originals.get(key);
        if (orig) {
          Object.defineProperty(Object.prototype, key, orig);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });

  it('normalizes non-finite numbers, -0, and unsafe page/maxPage values', () => {
    const badPages: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -10,
      'NaN',
      'Infinity',
      '-Infinity',
      '0x10',
      '1.5',
      '999999999999999999999999999',
    ];
    for (const bad of badPages) {
      const state = normalizeDealsUrlState({
        page: bad as number,
      });
      assert.equal(state.page, 1);
      assert.equal(Object.is(state.page, -0), false);
    }

    for (const badMax of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -5,
    ]) {
      assert.equal(
        parseDealsUrlParams(`?page=${MAX_DEALS_URL_PAGE + 10}`, {
          maxPage: badMax,
        }).page,
        MAX_DEALS_URL_PAGE
      );
    }

    assert.equal(normalizeDealsUrlState({ page: 9 }, { maxPage: 3.8 }).page, 3);

    const revokedBudget = Proxy.revocable({}, {});
    revokedBudget.revoke();
    const throwingCoercible = {
      valueOf() {
        throw new Error('valueOf boom');
      },
      toString() {
        throw new Error('toString boom');
      },
    };
    for (const badBudget of [
      null,
      undefined,
      true,
      false,
      Symbol('budget'),
      20_000_000n,
      throwingCoercible,
      new Number(20_000_000),
      revokedBudget.proxy,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -20_000_000,
      20_000_000.5,
      Number.MAX_SAFE_INTEGER + 1,
      '9007199254740992',
      'NaN',
      'Infinity',
      '-Infinity',
      '0x10',
      '20000000.5',
      '999999999999999999999999999',
    ]) {
      const sanitized = sanitizeDealsBudget(badBudget);
      assert.equal(sanitized, DEFAULT_DEALS_MAX_BUDGET_VND);
      assert.equal(Object.is(sanitized, -0), false);
    }
  });

  it('strips or rejects lone UTF-16 surrogates and clips emoji boundaries safely', () => {
    // Repeat calls to prove stateless regex (no /g lastIndex alternation bug).
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(
        normalizeDealsUrlState({
          cat: 'smartphones\uD800' as DealsUrlState['cat'],
          persona: 'gaming\uDC00' as DealsUrlState['persona'],
          saleMode: 'genuine_sale_drops\uD800' as DealsUrlState['saleMode'],
          sort: 'price_asc\uDC00' as DealsUrlState['sort'],
          budget: '20000000\uD800' as unknown as number,
          q: 'iPhone \uD800 16 \uDC00 Pro',
          page: '3\uD800' as unknown as number,
        }),
        {
          ...DEFAULT_DEALS_URL_STATE,
          q: 'iPhone 16 Pro',
        }
      );

      assert.deepEqual(
        parseDealsUrlParams({
          cat: 'smartphones\uD800',
          persona: 'gaming\uDC00',
          budget: '20000000\uDC00',
          q: 'iPhone \uD800 16',
          page: '2\uDC00',
          ['bad\uD800key']: 'ignored',
        }),
        {
          ...DEFAULT_DEALS_URL_STATE,
          q: 'iPhone 16',
        }
      );
    }

    // Clipping at MAX_DEALS_SEARCH_QUERY_LENGTH never splits a valid surrogate pair.
    const emojiEdge = `${'a'.repeat(MAX_DEALS_SEARCH_QUERY_LENGTH - 1)}🔥`;
    const normalized = normalizeDealsUrlState({ q: emojiEdge });
    assert.equal(normalized.q.length, MAX_DEALS_SEARCH_QUERY_LENGTH - 1);
    assert.equal(HAS_LONE_SURROGATE_RE.test(normalized.q), false);

    // Lone surrogates in basePath/hash fall back cleanly.
    const href = buildDealsUrlHref(
      { cat: 'smartphones' },
      { basePath: '/deals\uD800', hash: '#list\uDC00' }
    );
    assert.equal(href, '/deals?cat=smartphones');
    assert.equal(HAS_LONE_SURROGATE_RE.test(href), false);
  });

  it('supports host-like prototype chains for locationLike and historyLike in syncDealsHistory', () => {
    const locationProto = {
      get pathname() {
        return '/deals';
      },
      get search() {
        return '?utm_source=fb';
      },
      get hash() {
        return '#top';
      },
    };
    const hostLocation = Object.create(locationProto) as DealsLocationLike;

    const calls: Array<{
      state: unknown;
      url: string | URL | null | undefined;
    }> = [];
    const historyProto = {
      get state() {
        return { idx: 1 };
      },
      replaceState(state: unknown, _unused: string, url?: string | URL | null) {
        calls.push({ state, url });
      },
    };
    const hostHistory = Object.create(historyProto) as DealsHistoryLike;

    assert.equal(
      syncDealsHistory(hostLocation, hostHistory, {
        cat: 'smartphones',
        page: 2,
      }),
      true
    );
    assert.deepEqual(calls, [
      {
        state: { idx: 1 },
        url: '/deals?utm_source=fb&cat=smartphones&page=2#top',
      },
    ]);
  });

  it('keeps deals-url.ts client-safe (no node:* imports, no em/en-dashes, no /10 ratings)', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(testDir, '../deals-url.ts'), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(src, /\/10\b/);
  });
});
