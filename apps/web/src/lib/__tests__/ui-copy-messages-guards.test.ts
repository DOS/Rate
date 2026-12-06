import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ANALYZER_COPY_KEYS,
  analyzerCopy,
  listingReviewSummary,
} from '../analyzer-copy';
import { CLIENT_MESSAGE_SCOPES, pickClientMessages } from '../client-messages';
import {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProviderTypeSelect,
  applySidebarProvinceSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  resolveSidebarBrandHeaderKey,
  resolveSidebarKeywordHeaderKey,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
} from '../sidebar-copy';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomMessagesBox {
  deals = { radarBadgeTitle: 'Should be rejected' };
  rate = { nav: { home: 'Home' } };
}

class CustomOptionsBox {
  categorySlug = 'laptops';
}

describe('ui copy and client-messages guards (DOS/Rate#3146)', () => {
  it('stays client-safe with zero node:* imports, server imports, non-ASCII dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../sidebar-copy.ts',
      '../analyzer-copy.ts',
      '../client-messages.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(src.includes('\u2014'), false, `${rel} has em-dash`);
      assert.equal(src.includes('\u2013'), false, `${rel} has en-dash`);
      assert.equal(src.includes('&mdash;'), false, `${rel} has &mdash;`);
      assert.equal(src.includes('/10'), false, `${rel} must not display /10`);
      assert.equal(
        src.includes('thang 10'),
        false,
        `${rel} must not reference thang 10`
      );
      // Ensure no /g regex is used with .test()
      assert.doesNotMatch(
        src,
        /\/[^/\n]+\/[a-z]*g[a-z]*\.test\(/,
        `${rel} must not call .test() on a global regex`
      );
    }
  });

  it('survives Object.prototype throwing getters/setters and blocks unsafe prototype keys', () => {
    const sparse = new Array<unknown>(10_000_000);
    sparse[0] = 'ok-item';
    sparse[9_999_999] = 'tail-item';

    // Build test inputs before polluting Object.prototype so test harness setup
    // and tsx's __name transform do not trip the synthetic prototype traps.
    const backing = new Map<string, string>();
    const mapParams = {
      get: (k: string) => backing.get(k) ?? null,
      set: (k: string, v: string) => {
        backing.set(k, v);
      },
      delete: (k: string) => {
        backing.delete(k);
      },
      has: (k: string) => backing.has(k),
    } as unknown as URLSearchParams;
    const nativeParams = new URLSearchParams();

    const maliciousDeals = Object.create(null) as Record<string, unknown>;
    defineRaw(maliciousDeals, '__proto__', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    defineRaw(maliciousDeals, 'constructor', {
      value: 'bad',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    defineRaw(maliciousDeals, 'prototype', {
      value: 'bad',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    defineRaw(maliciousDeals, 'radarBadgeTitle', {
      value: 'Genuine Deal',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    defineRaw(maliciousDeals, 'radarBadgeList', {
      value: sparse,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const maliciousMessages = Object.create(null) as Record<string, unknown>;
    defineRaw(maliciousMessages, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    defineRaw(maliciousMessages, 'deals', {
      value: maliciousDeals,
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const pollutedKeys = [
      '0',
      '1',
      'get',
      'set',
      'count',
      'total',
      'kept',
      'removed',
      'pct',
      'rating',
      'rate',
      'nav',
      'deals',
      'compare',
      'watchlist',
      'productDetail',
      'services',
      'categorySlug',
    ];

    for (const key of pollutedKeys) {
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype getter: ${key}`);
        },
        set() {
          throw new Error(`polluted Object.prototype setter: ${key}`);
        },
      });
    }

    let kwPhone = '';
    let kwProto = '';
    let kwCtor = '';
    let kwPrototype = '';
    let brandSvc = '';
    let brandProto = '';
    let brandCtor = '';
    let brandPrototype = '';
    let relVals: string[] = [];
    let adminProto: string | null = null;
    let adminCtor: string | null = null;
    let adminPrototype: string | null = null;
    let adminHcm: string | null = null;
    let dupCopy: ReturnType<typeof analyzerCopy> = { text: '' };
    const summaryText =
      'Lần phân tích gần nhất (một nơi bán) đã xét 12 đánh giá: giữ lại 9 đánh giá thực chất và loại bỏ 3 đánh giá rác, nhận xu, ảo hoặc bom hàng.';
    let summaryOut: string | null = null;
    let picked: Record<string, unknown> = {};

    try {
      // sidebar-copy
      kwPhone = resolveSidebarKeywordHeaderKey('smartphones');
      kwProto = resolveSidebarKeywordHeaderKey('__proto__');
      kwCtor = resolveSidebarKeywordHeaderKey('constructor');
      kwPrototype = resolveSidebarKeywordHeaderKey('prototype');
      brandSvc = resolveSidebarBrandHeaderKey('services');
      brandProto = resolveSidebarBrandHeaderKey('__proto__');
      brandCtor = resolveSidebarBrandHeaderKey('constructor');
      brandPrototype = resolveSidebarBrandHeaderKey('prototype');
      relVals = sanitizeSidebarRelationValues(
        'apple, __proto__, constructor, prototype, samsung'
      );
      adminProto = sanitizeSidebarAdminCode('__proto__');
      adminCtor = sanitizeSidebarAdminCode('constructor');
      adminPrototype = sanitizeSidebarAdminCode('prototype');
      adminHcm = sanitizeSidebarAdminCode('ho-chi-minh');

      applySidebarRelationToggle(mapParams, 'rel_brand', 'apple');
      applySidebarRelationToggle(mapParams, 'rel_brand', '__proto__');
      applySidebarRelationToggle(mapParams, '__proto__', 'samsung');
      // Native URLSearchParams still must not throw even when Node's internal Array.push throws.
      applySidebarRelationToggle(nativeParams, 'rel_brand', 'apple');

      // analyzer-copy
      dupCopy = analyzerCopy(
        'Nội dung văn mẫu seeding trùng lặp giữa 3 tài khoản khác nhau.'
      );
      summaryOut = listingReviewSummary(summaryText);

      // client-messages (including polluted keys and tracked sparse array)
      picked = pickClientMessages(maliciousMessages, 'shared');
    } finally {
      for (const key of pollutedKeys) {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }

    assert.equal(kwPhone, 'sidebar.keywordChipsetHeader');
    assert.equal(kwProto, 'sidebar.keywordHeader');
    assert.equal(kwCtor, 'sidebar.keywordHeader');
    assert.equal(kwPrototype, 'sidebar.keywordHeader');
    assert.equal(brandSvc, 'sidebar.providerHeader');
    assert.equal(brandProto, 'sidebar.brandHeader');
    assert.equal(brandCtor, 'sidebar.brandHeader');
    assert.equal(brandPrototype, 'sidebar.brandHeader');
    assert.deepEqual(relVals, ['apple', 'samsung']);
    assert.equal(adminProto, null);
    assert.equal(adminCtor, null);
    assert.equal(adminPrototype, null);
    assert.equal(adminHcm, 'ho-chi-minh');
    assert.equal(backing.get('rel_brand'), 'apple');
    assert.equal(backing.has('__proto__'), false);

    assert.ok('key' in dupCopy);
    assert.equal(dupCopy.key, 'reasonDuplicateSeeding');
    assert.equal(dupCopy.values.count, 3);
    assert.equal(summaryOut, summaryText);

    assert.equal(Object.hasOwn(picked, '__proto__'), false);
    const deals = picked.deals as Record<string, unknown>;
    assert.equal(deals.radarBadgeTitle, 'Genuine Deal');
    assert.deepEqual(deals.radarBadgeList, ['ok-item', 'tail-item']);
    assert.equal(Object.hasOwn(deals, '__proto__'), false);
    assert.equal(Object.hasOwn(deals, 'constructor'), false);
    assert.equal(Object.hasOwn(deals, 'prototype'), false);
  });

  it('handles revoked Proxies, non-plain instances, and throwing getters safely', () => {
    const revocableObj = Proxy.revocable<Record<string, unknown>>(
      { deals: { radarBadgeTitle: 'hi' } },
      {}
    );
    revocableObj.revoke();

    const revocableParams = Proxy.revocable(new URLSearchParams(), {});
    revocableParams.revoke();

    // sidebar-copy with revoked Proxy & throwing custom URLSearchParams
    assert.doesNotThrow(() => {
      applySidebarRelationToggle(revocableParams.proxy, 'rel_brand', 'apple');
      applySidebarProvinceSelect(revocableParams.proxy, 'hn');
      applySidebarDistrictSelect(revocableParams.proxy, 'ba-dinh');
      applySidebarSectorSelect(revocableParams.proxy, 'cafes');
      applySidebarProviderTypeSelect(revocableParams.proxy, 'bank');
      applySidebarBankTypeSelect(revocableParams.proxy, 'digital');
    });

    const throwingParams = {
      get() {
        throw new Error('boom get');
      },
      set() {
        throw new Error('boom set');
      },
      delete() {
        throw new Error('boom delete');
      },
    } as unknown as URLSearchParams;
    assert.doesNotThrow(() => {
      applySidebarRelationToggle(throwingParams, 'rel_brand', 'apple');
      applySidebarProvinceSelect(throwingParams, 'hn');
      applySidebarDistrictSelect(throwingParams, 'ba-dinh');
    });

    // client-messages with revoked Proxy
    assert.deepEqual(pickClientMessages(revocableObj.proxy, 'shared'), {});
    assert.deepEqual(
      pickClientMessages(
        {
          deals: {
            radarBadgeOk: 'ok',
            radarBadgeRevoked: revocableObj.proxy,
          },
        },
        'shared'
      ),
      { deals: { radarBadgeOk: 'ok' } }
    );
    assert.doesNotThrow(() =>
      pickClientMessages(
        { catalog: { schemas: { smartphones: { title: 'Phones' } } } },
        'catalog',
        revocableObj.proxy as unknown as { categorySlug?: string }
      )
    );

    // client-messages with non-plain class instances
    assert.deepEqual(
      pickClientMessages(
        new CustomMessagesBox() as unknown as Record<string, unknown>,
        'shared'
      ),
      {}
    );
    assert.deepEqual(
      pickClientMessages(new Date() as unknown as Record<string, unknown>),
      {}
    );
    assert.deepEqual(
      pickClientMessages(
        {
          deals: {
            radarBadgeOk: 'ok',
            radarBadgeDate: new Date(),
            radarBadgeMap: new Map([['a', 1]]),
            radarBadgeClass: new CustomMessagesBox(),
          },
        },
        'shared'
      ),
      { deals: { radarBadgeOk: 'ok' } }
    );
    // Non-plain options object is ignored safely
    const catalogNonPlainOpt = pickClientMessages(
      {
        catalog: {
          sidebar: { title: 'Sidebar' },
          toolbar: { sort: 'Sort' },
          schemas: {
            smartphones: { title: 'Phones' },
            laptops: { title: 'Laptops' },
          },
        },
      },
      'catalog',
      new CustomOptionsBox()
    );
    assert.ok(
      Object.hasOwn(
        (catalogNonPlainOpt.catalog as Record<string, unknown>)
          .schemas as Record<string, unknown>,
        'smartphones'
      )
    );

    // client-messages with throwing getters
    const throwingMessages: Record<string, unknown> = {
      deals: {},
    };
    Object.defineProperty(throwingMessages, 'rate', {
      enumerable: true,
      get() {
        throw new Error('rate getter exploded');
      },
    });
    Object.defineProperty(throwingMessages.deals as object, 'radarBadgeBad', {
      enumerable: true,
      get() {
        throw new Error('nested getter exploded');
      },
    });
    (throwingMessages.deals as Record<string, unknown>).radarBadgeGood =
      'Still works';

    const picked = pickClientMessages(throwingMessages, 'shared');
    assert.deepEqual(picked, { deals: { radarBadgeGood: 'Still works' } });

    const throwingOptions: { categorySlug?: string } = {};
    Object.defineProperty(throwingOptions, 'categorySlug', {
      enumerable: true,
      get() {
        throw new Error('options getter exploded');
      },
    });
    assert.doesNotThrow(() =>
      pickClientMessages(
        { catalog: { sidebar: { a: '1' } } },
        'catalog',
        throwingOptions
      )
    );
  });

  it('guards sparse arrays without scanning holes via createHoleWatch', () => {
    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[5] = 'first';
    sparse[4_000_000] = 'middle';
    sparse[9_999_999] = 'last';
    const tracked = watch.track(sparse);

    const out = pickClientMessages(
      {
        deals: {
          radarBadgeItems: tracked,
        },
      },
      'shared'
    );
    assert.deepEqual((out.deals as Record<string, unknown>).radarBadgeItems, [
      'first',
      'middle',
      'last',
    ]);
    watch.assertNoHoleScan();
  });

  it('normalizes -0, drops non-finite numbers, and handles oversized numeric tokens safely', () => {
    const picked = pickClientMessages(
      {
        deals: {
          radarBadgeNegZero: -0,
          radarBadgeNaN: Number.NaN,
          radarBadgeInf: Number.POSITIVE_INFINITY,
          radarBadgeNegInf: Number.NEGATIVE_INFINITY,
          radarBadgeFinite: 42,
        },
      },
      'shared'
    );
    const deals = picked.deals as Record<string, unknown>;
    assert.equal(Object.is(deals.radarBadgeNegZero, 0), true);
    assert.equal(Object.is(deals.radarBadgeNegZero, -0), false);
    assert.equal(deals.radarBadgeFinite, 42);
    assert.equal(Object.hasOwn(deals, 'radarBadgeNaN'), false);
    assert.equal(Object.hasOwn(deals, 'radarBadgeInf'), false);
    assert.equal(Object.hasOwn(deals, 'radarBadgeNegInf'), false);

    // 400-digit count must not coerce to Infinity in analyzerCopy or listingReviewSummary
    const hugeDigits = '9'.repeat(400);
    const hugeCopy = analyzerCopy(
      `Nội dung văn mẫu seeding trùng lặp giữa ${hugeDigits} tài khoản khác nhau.`
    );
    assert.ok('key' in hugeCopy);
    assert.equal(hugeCopy.key, 'reasonDuplicateSeeding');
    assert.equal(typeof hugeCopy.values.count, 'string');
    assert.equal(hugeCopy.values.count, hugeDigits);

    const hugeSummary = listingReviewSummary(
      `Lần phân tích gần nhất (một nơi bán) chưa thấy đánh giá thực chất sau khi lọc ${hugeDigits} bình luận rác/nhận xu.`
    );
    assert.ok(typeof hugeSummary === 'string');
    assert.equal(hugeSummary.includes('Infinity'), false);
    assert.equal(hugeSummary.includes(hugeDigits), true);
  });

  it('sanitizes lone UTF-16 surrogates including truncation boundaries while preserving valid pairs', () => {
    // sidebar-copy
    const rel = sanitizeSidebarRelationValues(
      'alpha\uD800beta, \uDC00gamma, valid😀pair'
    );
    assert.deepEqual(rel, ['alphabeta', 'gamma', 'valid😀pair']);
    for (const item of rel) {
      assert.equal(LONE_SURROGATE_RE.test(item), false);
    }

    // Surrogate pair straddling the 120-char token cap
    const boundaryToken = 'a'.repeat(119) + '😀';
    const [capped] = sanitizeSidebarRelationValues(boundaryToken);
    assert.ok(capped);
    assert.equal(LONE_SURROGATE_RE.test(capped), false);
    assert.equal(capped.length, 119);

    assert.equal(
      resolveSidebarKeywordHeaderKey('smartphones\uD800'),
      'sidebar.keywordChipsetHeader'
    );
    assert.equal(
      resolveSidebarBrandHeaderKey('services\uDC00'),
      'sidebar.providerHeader'
    );
    assert.equal(sanitizeSidebarAdminCode('ha-noi\uD800'), 'ha-noi');

    // analyzer-copy
    const freeSurrogate = analyzerCopy('Pin tốt \uD800 và mượt \uDC00 😀');
    assert.ok('text' in freeSurrogate);
    assert.equal(LONE_SURROGATE_RE.test(freeSurrogate.text), false);
    assert.equal(freeSurrogate.text.includes('😀'), true);

    const boundaryAnalyzer = analyzerCopy('a'.repeat(3_999) + '😀');
    assert.ok('text' in boundaryAnalyzer);
    assert.equal(LONE_SURROGATE_RE.test(boundaryAnalyzer.text), false);
    assert.equal(boundaryAnalyzer.text.length, 3_999);

    const summarySurrogate = listingReviewSummary('Máy chạy êm \uD800 lắm.');
    assert.ok(typeof summarySurrogate === 'string');
    assert.equal(LONE_SURROGATE_RE.test(summarySurrogate), false);

    // client-messages
    const msgOut = pickClientMessages(
      {
        deals: {
          radarBadgeLabel: 'Deal \uD800 hot \uDC00 😀',
        },
      },
      'shared'
    );
    const badgeLabel = (msgOut.deals as Record<string, unknown>)
      .radarBadgeLabel as string;
    assert.equal(LONE_SURROGATE_RE.test(badgeLabel), false);
    assert.equal(badgeLabel, 'Deal  hot  😀');
  });

  it('uses stateless regexes so consecutive calls return identical results', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(sanitizeSidebarAdminCode('ho-chi-minh'), 'ho-chi-minh');
      assert.equal(
        resolveSidebarKeywordHeaderKey('laptops'),
        'sidebar.keywordChipsetHeader'
      );
      assert.deepEqual(sanitizeSidebarRelationValues('apple,samsung'), [
        'apple',
        'samsung',
      ]);
      const copy = analyzerCopy(
        'Nội dung sao chép / xào nấu văn mẫu seeding giữa các tài khoản (tương đồng cấu trúc 72%).'
      );
      assert.deepEqual(copy, {
        key: 'reasonCopiedSeeding',
        values: { pct: 72 },
      });
      assert.equal(
        listingReviewSummary('Máy dùng rất ổn định.'),
        listingReviewSummary('Máy dùng rất ổn định.')
      );
    }
    assert.ok(ANALYZER_COPY_KEYS.length > 0);
    assert.ok(Object.keys(CLIENT_MESSAGE_SCOPES).length > 0);
  });

  it('preserves sidebar toggle/select semantics and protects against cyclic message graphs', () => {
    const params = new URLSearchParams();
    applySidebarProvinceSelect(params, 'hcm');
    assert.equal(params.get('province'), 'hcm');
    applySidebarDistrictSelect(params, 'quan-1');
    assert.equal(params.get('district'), 'quan-1');
    // Switching province clears district
    applySidebarProvinceSelect(params, 'hn');
    assert.equal(params.get('province'), 'hn');
    assert.equal(params.has('district'), false);
    // Clearing province clears district and prevents setting district
    applySidebarProvinceSelect(params, 'hn');
    assert.equal(params.has('province'), false);
    applySidebarDistrictSelect(params, 'ba-dinh');
    assert.equal(params.has('district'), false);

    // Relation toggle removes matching UUID case-insensitively
    params.set('rel_brand', 'UUID-1234,samsung');
    applySidebarRelationToggle(params, 'rel_brand', 'apple', 'uuid-1234');
    assert.equal(params.get('rel_brand'), 'samsung');

    // Sector, provider type, and bank type toggles
    applySidebarSectorSelect(params, 'cafes');
    assert.equal(params.get('sector'), 'cafes');
    applySidebarSectorSelect(params, 'cafes');
    assert.equal(params.has('sector'), false);

    applySidebarBankTypeSelect(params, 'commercial');
    assert.equal(params.get('type'), 'commercial');
    applySidebarProviderTypeSelect(params, 'commercial');
    assert.equal(params.has('type'), false);

    // Cyclic message graph does not stack overflow
    const cyclic: Record<string, unknown> = {
      radarBadgeOk: 'safe',
    };
    cyclic.radarBadgeSelf = cyclic;
    const out = pickClientMessages({ deals: cyclic }, 'shared');
    assert.equal((out.deals as Record<string, unknown>).radarBadgeOk, 'safe');
  });
});
