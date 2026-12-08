import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import ChainBranchesSection, {
  branchDetailHref,
  buildChainBranchesApiPath,
  fetchChainBranchesPayload,
  filterDistrictsForProvince,
  resolveChainBranchDisplayName,
  sanitizeChainBranchesPayload,
  sanitizeChainSlug,
  sanitizeLocationCode,
  sanitizeNonNegativeInt,
  sanitizePositiveInt,
  type ChainBranchesPayloadWithDisplayName,
} from '../ChainBranchesSection';
import ReverseRelatedItemsSection, {
  averagePositive,
  buildReverseSourceHref,
  extractReverseGroupCategoryTabs,
  filterReverseGroupItemsByCategory,
  formatReverseItemPriceLabel,
  sanitizeReverseCategorySlug,
  sanitizeReverseRelations,
  sanitizeReverseSlug,
  sanitizeReverseStats,
} from '../ReverseRelatedItemsSection';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingRecord(keys: readonly string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`Boom reading ${key}`);
      },
    });
  }
  return obj;
}

function makeSparseArray<T>(entries: ReadonlyArray<readonly [number, T]>): T[] {
  const arr: T[] = [];
  for (const [idx, val] of entries) {
    arr[idx] = val;
  }
  return arr;
}

describe('ChainBranchesSection runtime boundary guards (#3373)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('sanitizeChainSlug and sanitizeLocationCode reject traversal, delimiters, control chars, lone surrogates, and prototype keys', () => {
    const badInputs: unknown[] = [
      '',
      '   ',
      '.',
      '..',
      '../evil',
      'a/b',
      'foo?bar=1',
      'foo#frag',
      'foo\\bar',
      '__proto__',
      'constructor',
      'prototype',
      'CONSTRUCTOR',
      'bad\u0000slug',
      'bad\u0000\u0001\u0007slug',
      'lone\uD800high',
      'lone\uDC00low',
      '\uD800\u0000\uDC00',
      Symbol('slug'),
      123,
      null,
      undefined,
      makeRevokedProxy({}),
    ];

    for (let i = 0; i < badInputs.length; i += 1) {
      const input = badInputs[i];
      assert.equal(
        sanitizeChainSlug(input),
        null,
        `sanitizeChainSlug must reject badInputs[${i}]`
      );
      assert.equal(
        sanitizeLocationCode(input),
        null,
        `sanitizeLocationCode must reject badInputs[${i}]`
      );
    }

    assert.equal(sanitizeChainSlug('  highlands-coffee  '), 'highlands-coffee');
    assert.equal(sanitizeLocationCode(' ho-chi-minh '), 'ho-chi-minh');
    assert.equal(sanitizeChainSlug('cafe-😀'), 'cafe-😀');
  });

  test('sanitizePositiveInt and sanitizeNonNegativeInt normalize -0 and reject NaN, Infinity, Symbols, radix strings, and control chars', () => {
    assert.ok(Object.is(sanitizeNonNegativeInt(-0, 9), 0));
    assert.ok(Object.is(sanitizeNonNegativeInt('-0', 9), 0));
    assert.equal(sanitizePositiveInt(-0, 24), 24);
    assert.equal(sanitizePositiveInt(0, 24), 24);
    assert.equal(sanitizePositiveInt(12.9, 24), 12);
    assert.equal(sanitizePositiveInt('16', 24), 16);
    assert.equal(sanitizeNonNegativeInt(50.8, 0), 50);

    const invalidNums: unknown[] = [
      NaN,
      Infinity,
      -Infinity,
      -5,
      '0x10',
      '0b101',
      '0o77',
      '12\u0000',
      '\uD800\u0000\uDC00',
      Symbol('n'),
      {},
      null,
      undefined,
    ];
    for (const bad of invalidNums) {
      assert.equal(sanitizePositiveInt(bad, 24), 24);
      assert.equal(sanitizeNonNegativeInt(bad, 0), 0);
    }
  });

  test('resolveChainBranchDisplayName strips control chars and lone-surrogate coalescing while preserving emoji pairs', () => {
    assert.equal(
      resolveChainBranchDisplayName({
        name: 'Fallback Name',
        display_name: '\uD800\u0000\uDC00',
      }),
      'Fallback Name'
    );
    assert.equal(
      resolveChainBranchDisplayName({
        name: 'Raw\u0000\u0001\u0007Name',
        display_name: '  Cafe 😀\u0000\u0007 District 1  ',
      }),
      'Cafe 😀 District 1'
    );
    assert.equal(
      resolveChainBranchDisplayName(
        makeRevokedProxy({ name: 'Revoked' }) as { name: string }
      ),
      ''
    );
    assert.equal(
      resolveChainBranchDisplayName(
        makeThrowingRecord(['name', 'display_name']) as { name: string }
      ),
      ''
    );
  });

  test('filterDistrictsForProvince handles sparse arrays, revoked Proxies, throwing getters, and invalid province codes', () => {
    const sparse = makeSparseArray<unknown>([
      [
        1,
        {
          code: 'quan-1',
          province_code: 'ho-chi-minh',
          count: 5,
        },
      ],
      [3, makeRevokedProxy({ code: 'quan-2', province_code: 'ho-chi-minh' })],
      [4, makeThrowingRecord(['code', 'province_code', 'count'])],
      [5, { code: '../evil', province_code: 'ho-chi-minh', count: 2 }],
      [6, { code: 'quan-1', province_code: 'ho-chi-minh', count: 99 }],
      [7, { code: 'quan-3', province_code: 'ho-chi-minh', count: -0 }],
    ]);

    const filtered = filterDistrictsForProvince(
      sparse as Parameters<typeof filterDistrictsForProvince>[0],
      'ho-chi-minh'
    );
    assert.deepEqual(filtered, [
      { code: 'quan-1', province_code: 'ho-chi-minh', count: 5 },
      { code: 'quan-3', province_code: 'ho-chi-minh', count: 0 },
    ]);
    assert.ok(Object.is(filtered[1]!.count, 0));

    assert.deepEqual(
      filterDistrictsForProvince(
        makeRevokedProxy([]) as Parameters<
          typeof filterDistrictsForProvince
        >[0],
        'ho-chi-minh'
      ),
      []
    );
    assert.deepEqual(
      filterDistrictsForProvince(
        sparse as Parameters<typeof filterDistrictsForProvince>[0],
        '../evil'
      ),
      []
    );
  });

  test('buildChainBranchesApiPath and branchDetailHref block hostile slugs and sanitize numeric options', () => {
    assert.equal(
      buildChainBranchesApiPath('../evil', {
        provinceCode: 'ho-chi-minh',
        districtCode: 'quan-1',
        sort: 'rating_desc',
        limit: 24,
        offset: 0,
      }),
      ''
    );

    const safeUrl = buildChainBranchesApiPath('highlands-coffee', {
      provinceCode: '../bad-prov',
      districtCode: 'quan-1',
      sort: 'rating_desc',
      limit: Number.NaN,
      offset: -0,
      locale: 'en\u0000\u0001',
    });
    assert.equal(
      safeUrl,
      '/api/v1/rate/chains/highlands-coffee/branches?sort=rating_desc&limit=24&offset=0&locale=en'
    );

    assert.equal(
      branchDetailHref({ slug: '../evil', category_slug: 'cafes' }),
      '/'
    );
    assert.equal(
      branchDetailHref({ slug: 'foo?bar=1', category_slug: 'cafes' }),
      '/'
    );
    assert.equal(
      branchDetailHref({ slug: '__proto__', category_slug: 'cafes' }),
      '/'
    );
    assert.equal(
      branchDetailHref(
        makeRevokedProxy({ slug: 'ok', category_slug: 'cafes' })
      ),
      '/'
    );
    assert.equal(
      branchDetailHref({
        slug: 'highlands-dong-khoi',
        category_slug: 'not-a-canonical-cat',
      }),
      '/restaurants/highlands-dong-khoi'
    );
    assert.equal(
      branchDetailHref({
        slug: 'highlands-dong-khoi',
        category_slug: 'cafes',
      }),
      '/cafes/highlands-dong-khoi'
    );
  });

  test('sanitizeChainBranchesPayload guards sparse arrays, revoked Proxies, throwing getters, unsafe URLs, and prototype pollution', () => {
    assert.equal(sanitizeChainBranchesPayload(null), null);
    assert.equal(sanitizeChainBranchesPayload(makeRevokedProxy({})), null);
    assert.equal(
      sanitizeChainBranchesPayload({ branches: 'not-an-array' }),
      null
    );

    const payload = sanitizeChainBranchesPayload({
      total: -0,
      filtered_total: '0x20',
      limit: Number.POSITIVE_INFINITY,
      offset: -5,
      provinces: makeSparseArray<unknown>([
        [0, { code: 'ho-chi-minh', count: 3 }],
        [2, { code: '__proto__', count: 9 }],
        [3, makeThrowingRecord(['code', 'count'])],
      ]),
      districts: makeSparseArray<unknown>([
        [1, { code: 'quan-1', province_code: 'ho-chi-minh', count: 2 }],
        [2, { code: 'a/b', province_code: 'ho-chi-minh', count: 1 }],
      ]),
      branches: makeSparseArray<unknown>([
        [0, makeRevokedProxy({ slug: 'revoked', name: 'Revoked' })],
        [1, makeThrowingRecord(['slug', 'name'])],
        [2, { slug: '../escape', name: 'Bad Slug' }],
        [
          4,
          {
            item_id: 'id-1',
            slug: 'highlands-q1',
            name: 'Highlands\u0000\u0001 Q1',
            display_name: 'Highlands 😀 \uD800\u0000\uDC00 Q1',
            category_slug: 'cafes',
            thumbnail_url: 'javascript:alert(1)',
            rating_score: 4.5,
            user_rating_weighted: Number.NaN,
            authentic_review_count: -0,
            expert_rating: '0x8',
            expert_source_count: 1,
            address: '100 Dong Khoi\u0007',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            price_min: 45_000,
            price_max: Number.POSITIVE_INFINITY,
            price_tier: '$$',
            price_unit: 'VND',
            opening_hours: '07:00-22:00',
            phone: null,
            star_rating: 4.5,
          },
        ],
      ]),
    });

    assert.ok(payload);
    assert.ok(Object.is(payload.total, 0));
    assert.equal(payload.filtered_total, 1);
    assert.equal(payload.limit, 24);
    assert.ok(Object.is(payload.offset, 0));
    assert.deepEqual(payload.provinces, [{ code: 'ho-chi-minh', count: 3 }]);
    assert.deepEqual(payload.districts, [
      { code: 'quan-1', province_code: 'ho-chi-minh', count: 2 },
    ]);
    assert.equal(payload.branches.length, 1);
    const branch = payload.branches[0]!;
    assert.equal(branch.slug, 'highlands-q1');
    assert.equal(branch.display_name, 'Highlands 😀 Q1');
    assert.equal(branch.thumbnail_url, null);
    assert.equal(branch.user_rating_weighted, null);
    assert.equal(branch.expert_rating, null);
    assert.equal(branch.price_max, null);
    assert.ok(Object.is(branch.authentic_review_count, 0));
    assert.equal(branch.address, '100 Dong Khoi');
  });

  test('fetchChainBranchesPayload rejects invalid URLs, non-JSON content-type, oversized payloads, and cancels unread bodies', async () => {
    const controller = new AbortController();

    await assert.rejects(
      () => fetchChainBranchesPayload('/other/path', controller.signal),
      /Invalid chain branches URL/
    );
    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/foo\u0000/branches',
          controller.signal
        ),
      /Invalid chain branches URL/
    );

    let htmlCancelCalls = 0;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        body: {
          cancel() {
            htmlCancelCalls += 1;
            return Promise.resolve();
          },
        },
        async text() {
          throw new Error('should not read non-JSON body');
        },
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );
    assert.equal(htmlCancelCalls, 1);

    let hugeCancelCalls = 0;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': '99999999',
        }),
        body: {
          cancel() {
            hugeCancelCalls += 1;
            return Promise.resolve();
          },
        },
        async text() {
          throw new Error('should not read oversized body');
        },
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );
    assert.equal(hugeCancelCalls, 1);
  });

  test('ChainBranchesSection SSR survives hostile payload without crashing or leaking non-star scores', () => {
    const hostilePayload = {
      total: 1,
      filtered_total: 1,
      limit: 24,
      offset: 0,
      provinces: [{ code: 'ho-chi-minh', count: 1 }],
      districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 1 }],
      branches: [
        {
          item_id: 'b1',
          slug: 'safe-branch',
          name: 'Safe Branch 😀',
          display_name: 'Safe Branch\u0000 😀',
          category_slug: 'cafes',
          thumbnail_url: 'javascript:alert(1)',
          rating_score: 4.5,
          user_rating_weighted: 4.5,
          authentic_review_count: 10,
          expert_rating: 8.4,
          expert_source_count: 1,
          address: '100 Dong Khoi',
          province_code: 'ho-chi-minh',
          district_code: 'quan-1',
          price_min: 45_000,
          price_max: 75_000,
          price_tier: '$$',
          price_unit: 'VND',
          opening_hours: null,
          phone: null,
          star_rating: 4.5,
        },
      ],
    } as unknown as ChainBranchesPayloadWithDisplayName;

    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: enMessages as unknown as Record<string, unknown>,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ChainBranchesSection, {
          chainSlug: 'highlands-coffee',
          chainName: 'Highlands\u0000\u0001 😀',
          initialData: hostilePayload,
          locale: 'en',
        })
      )
    );

    assert.ok(html.includes('Safe Branch 😀'));
    assert.equal(html.includes('javascript:'), false);
    assert.equal(html.includes('/' + '10'), false);
  });
});

describe('ReverseRelatedItemsSection runtime boundary guards (#3373)', () => {
  test('sanitizeReverseSlug and sanitizeReverseCategorySlug block traversal, delimiters, control chars, lone surrogates, and prototype keys', () => {
    const badInputs: unknown[] = [
      '',
      '  ',
      '.',
      '..',
      '../evil',
      'a/b',
      'foo?bar',
      'foo#bar',
      'foo\\bar',
      '__proto__',
      'constructor',
      'prototype',
      'bad\u0000\u0001slug',
      '\uD800\u0000\uDC00',
      Symbol('s'),
      null,
      undefined,
    ];
    for (const bad of badInputs) {
      assert.equal(sanitizeReverseSlug(bad), null);
      assert.equal(sanitizeReverseCategorySlug(bad), null);
    }
    assert.equal(
      sanitizeReverseSlug('  vinhomes-grand-park  '),
      'vinhomes-grand-park'
    );
    assert.equal(
      sanitizeReverseCategorySlug('  Credit-Cards '),
      'credit-cards'
    );
  });

  test('averagePositive handles sparse arrays, revoked Proxies, -0, NaN, Infinity, Symbols, and radix strings', () => {
    assert.equal(averagePositive(null), null);
    assert.equal(averagePositive(makeRevokedProxy([])), null);
    assert.equal(
      averagePositive([
        -0,
        0,
        -3,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        '0x10',
        '0b10',
        '0o10',
        Symbol('x'),
        '\uD800\u0000\uDC00',
      ]),
      null
    );

    const sparse = makeSparseArray<unknown>([
      [1, 4],
      [3, '5'],
      [5, -0],
      [6, Number.NaN],
      [7, '0x10'],
    ]);
    assert.equal(averagePositive(sparse), 4.5);
  });

  test('sanitizeReverseRelations and sanitizeReverseStats filter hostile entries and normalize numbers', () => {
    const hostileRelations = makeSparseArray<unknown>([
      [0, makeRevokedProxy({ relation_type: 'issued_by' })],
      [1, makeThrowingRecord(['relation_type', 'item'])],
      [
        2,
        {
          id: 'r-bad-slug',
          relation_type: 'issued_by',
          item: { id: 'i1', slug: '../evil', name: 'Bad' },
        },
      ],
      [
        3,
        {
          id: 'r-bad-rel',
          relation_type: '__proto__',
          item: { id: 'i2', slug: 'good-slug', name: 'Good' },
        },
      ],
      [
        5,
        {
          id: 'r-good',
          relation_type: 'issued_by',
          reverse_label_vi: 'Phát hành\u0000',
          reverse_label_en: 'Issued 😀 \uD800\u0000\uDC00',
          role_label: 'Issuer\u0001\u0002',
          phase_or_scope: null,
          item: {
            id: 'item-1',
            slug: 'vib-cash-back',
            name: 'VIB Cash Back 😀',
            category_slug: 'Credit-Cards',
            category_name: 'Credit Cards\u0000',
            rating_score: 4.6,
            user_rating_weighted: Number.NaN,
            authentic_review_count: -0,
            expert_rating: 8.8,
            min_price: -0,
            max_price: '0x100',
          },
        },
      ],
    ]);

    const cleanRelations = sanitizeReverseRelations(hostileRelations);
    assert.equal(cleanRelations.length, 1);
    const rel = cleanRelations[0]!;
    assert.equal(rel.id, 'r-good');
    assert.equal(rel.reverse_label_en, 'Issued 😀');
    assert.equal(rel.role_label, 'Issuer');
    assert.equal(rel.item.slug, 'vib-cash-back');
    assert.equal(rel.item.category_slug, 'credit-cards');
    assert.ok(Object.is(rel.item.authentic_review_count, 0));
    assert.ok(Object.is(rel.item.min_price, 0));
    assert.equal(rel.item.max_price, null);

    const hostileStats = makeSparseArray<unknown>([
      [0, makeRevokedProxy({ relation_type: 'issued_by' })],
      [1, makeThrowingRecord(['relation_type', 'item_count'])],
      [2, { relation_type: 'constructor', item_count: 5 }],
      [
        4,
        {
          relation_type: 'issued_by',
          reverse_label_vi: 'SP',
          reverse_label_en: 'Products',
          item_count: -0,
          total_authentic_reviews: Number.POSITIVE_INFINITY,
          avg_expert_rating: -0,
          avg_user_rating: '4.4',
        },
      ],
    ]);

    const cleanStats = sanitizeReverseStats(hostileStats);
    assert.equal(cleanStats.length, 1);
    assert.ok(Object.is(cleanStats[0]!.item_count, 0));
    assert.ok(Object.is(cleanStats[0]!.total_authentic_reviews, 0));
    assert.equal(cleanStats[0]!.avg_expert_rating, null);
    assert.equal(cleanStats[0]!.avg_user_rating, 4.4);
  });

  test('extractReverseGroupCategoryTabs, filterReverseGroupItemsByCategory, formatReverseItemPriceLabel, and buildReverseSourceHref guard hostile inputs', () => {
    const items = makeSparseArray<unknown>([
      [0, makeRevokedProxy({ item: { category_slug: 'credit-cards' } })],
      [1, makeThrowingRecord(['item'])],
      [
        2,
        {
          id: 'r1',
          relation_type: 'issued_by',
          item: {
            id: '1',
            slug: 'card-a',
            name: 'Card A',
            category_slug: 'credit-cards',
            category_name: 'Credit Cards',
          },
        },
      ],
      [
        3,
        {
          id: 'r2',
          relation_type: 'issued_by',
          item: {
            id: '2',
            slug: 'evil-cat',
            name: 'Evil Cat',
            category_slug: '../evil',
            category_name: 'Evil',
          },
        },
      ],
    ]);

    const tabs = extractReverseGroupCategoryTabs(
      items as Parameters<typeof extractReverseGroupCategoryTabs>[0]
    );
    assert.deepEqual(tabs, [
      { categorySlug: 'credit-cards', count: 1, fallbackName: 'Credit Cards' },
    ]);

    assert.equal(
      filterReverseGroupItemsByCategory(
        items as Parameters<typeof filterReverseGroupItemsByCategory>[0],
        '../evil'
      ).length,
      0
    );
    assert.equal(
      filterReverseGroupItemsByCategory(
        items as Parameters<typeof filterReverseGroupItemsByCategory>[0],
        'credit-cards'
      ).length,
      1
    );

    assert.equal(
      formatReverseItemPriceLabel(
        makeRevokedProxy({
          category_slug: 'credit-cards',
          min_price: 0,
          max_price: 0,
        }),
        'en',
        { freeAnnualFee: 'Free' }
      ),
      null
    );
    assert.deepEqual(
      formatReverseItemPriceLabel(
        {
          category_slug: 'credit-cards',
          min_price: -0,
          max_price: 0,
        },
        'en',
        { freeAnnualFee: 'Free\u0000' }
      ),
      { kind: 'annual_fee', formatted: 'Free' }
    );

    assert.equal(
      buildReverseSourceHref(
        {
          id: 'r1',
          relation_type: 'issued_by',
          reverse_label_vi: '',
          reverse_label_en: '',
          display_order: 0,
          role_label: null,
          phase_or_scope: null,
          is_primary: false,
          sort_order: 0,
          confidence: null,
          source_url: null,
          item: {
            id: '1',
            item_key: null,
            slug: '../escape',
            name: 'Bad',
            brand: null,
            category_slug: 'credit-cards',
            category_name: null,
            entity_type: null,
            thumbnail: null,
            rating_score: null,
            user_rating_weighted: null,
            authentic_review_count: 0,
            expert_rating: null,
            min_price: null,
            max_price: null,
          },
        },
        'bank'
      ),
      '/'
    );
    assert.equal(
      buildReverseSourceHref(
        {
          id: 'r2',
          relation_type: 'issued_by',
          reverse_label_vi: '',
          reverse_label_en: '',
          display_order: 0,
          role_label: null,
          phase_or_scope: null,
          is_primary: false,
          sort_order: 0,
          confidence: null,
          source_url: null,
          item: {
            id: '2',
            item_key: null,
            slug: 'valid-card',
            name: 'Valid Card',
            brand: null,
            category_slug: 'not-canonical',
            category_name: null,
            entity_type: null,
            thumbnail: null,
            rating_score: null,
            user_rating_weighted: null,
            authentic_review_count: 0,
            expert_rating: null,
            min_price: null,
            max_price: null,
          },
        },
        'hosting_provider'
      ),
      '/vps-hosting/valid-card'
    );
  });

  test('ReverseRelatedItemsSection SSR survives hostile inputs and enforces strict 5-star display', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: enMessages as unknown as Record<string, unknown>,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReverseRelatedItemsSection, {
          entityName: 'Acme Bank\u0000\u0001 😀',
          locale: 'en',
          mode: 'bank',
          reverse: sanitizeReverseRelations([
            makeRevokedProxy({ relation_type: 'issued_by' }),
            {
              id: 'r1',
              relation_type: 'issued_by',
              reverse_label_vi: 'Sản phẩm',
              reverse_label_en: 'Issued Products',
              role_label: null,
              phase_or_scope: null,
              item: {
                id: 'item-1',
                slug: 'acme-platinum',
                name: 'Acme Platinum 😀',
                category_slug: 'credit-cards',
                category_name: 'Credit Cards',
                rating_score: 4.5,
                user_rating_weighted: 4.5,
                authentic_review_count: 12,
                expert_rating: 8.6,
                min_price: 0,
                max_price: 0,
              },
            },
          ]),
          reverseStats: [],
        })
      )
    );

    assert.ok(html.includes('Acme Bank 😀'));
    assert.ok(html.includes('Acme Platinum 😀'));
    assert.equal(html.includes('/' + '10'), false);
  });
});
