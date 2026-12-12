import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildSitemapLastModified,
  newestOf,
  rowLastModified,
  versusLastModified,
} from '../sitemap-lastmod';

const CAT_SMARTPHONES = 'c0000000-0000-4000-8000-000000000001';
const CAT_TABLETS = 'c0000000-0000-4000-8000-000000000002';
const CAT_LAPTOPS = 'c0000000-0000-4000-8000-000000000003';
const CAT_SMARTWATCHES = 'c0000000-0000-4000-8000-000000000004';
const CAT_EARBUDS = 'c0000000-0000-4000-8000-000000000005';

function makeCatalogProduct(overrides: {
  id: string;
  slug: string;
  name: string;
  brand: string;
  categoryId: string;
  categorySlug: string;
  minPrice: number;
  ratingScore: number;
  expertRating: number;
  updatedAt?: string;
}): MasterProduct {
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.name,
    brand: overrides.brand,
    model: overrides.name,
    model_key: `${overrides.brand.toLowerCase()}:${overrides.slug}`,
    variant_name: '256GB',
    category_id: overrides.categoryId,
    status: 'published',
    storage_gb: 256,
    ram_gb: 12,
    min_price: overrides.minPrice,
    max_price: overrides.minPrice,
    merchant_count: 4,
    rating_score: overrides.ratingScore,
    user_rating_weighted: overrides.ratingScore,
    average_rating: overrides.ratingScore,
    expert_rating: overrides.expertRating,
    authentic_review_count: 20,
    total_reviews: 24,
    images: [],
    thumbnail: null,
    key_specs: {},
    metadata: { category_slug: overrides.categorySlug },
    specifications: {
      category_slug: overrides.categorySlug,
    } as MasterProduct['specifications'],
    ...(overrides.updatedAt ? { updated_at: overrides.updatedAt } : {}),
  } as unknown as MasterProduct;
}

async function main() {
  console.warn('🧪 Sitemap lastmod & 1v1 versus guards suite');

  const dates = buildSitemapLastModified([
    {
      slug: 'a',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-01T00:00:00Z',
    },
    {
      slug: 'b',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-05T00:00:00Z',
    },
    { slug: 'c', categorySlug: 'earbuds', updatedAt: '2026-10-03T00:00:00Z' },
    { slug: 'd', categorySlug: 'earbuds', updatedAt: null },
    { slug: 'e', categorySlug: 'tablets', updatedAt: 'not a date' },
  ]);

  // The newest change overall and per category (DOS/Rate#786).
  assert.equal(dates.latest?.toISOString(), '2026-10-05T00:00:00.000Z');
  assert.equal(
    dates.byCategory.get('smartphones')?.toISOString(),
    '2026-10-05T00:00:00.000Z'
  );
  assert.equal(
    dates.byCategory.get('earbuds')?.toISOString(),
    '2026-10-03T00:00:00.000Z'
  );
  // A category whose rows have no usable date gets none.
  assert.equal(dates.byCategory.has('tablets'), false);
  assert.equal(dates.bySlug.has('d'), false);

  // A versus page takes the newer of its two products, or the one it has.
  assert.equal(
    versusLastModified(dates, 'a', 'c')?.toISOString(),
    '2026-10-03T00:00:00.000Z'
  );
  assert.equal(
    versusLastModified(dates, 'd', 'a')?.toISOString(),
    '2026-10-01T00:00:00.000Z'
  );
  assert.equal(versusLastModified(dates, 'd', 'e'), undefined);

  // Rows without a date carry none instead of the render time.
  assert.equal(rowLastModified(null), undefined);
  assert.equal(rowLastModified(''), undefined);
  assert.equal(rowLastModified('garbage'), undefined);
  assert.equal(
    rowLastModified('2026-10-02T00:00:00Z')?.toISOString(),
    '2026-10-02T00:00:00.000Z'
  );

  // An empty catalogue has no latest date.
  assert.equal(buildSitemapLastModified([]).latest, undefined);

  // The merchant directory takes the newest of the catalogue and its stores.
  assert.equal(
    newestOf(
      dates.latest,
      rowLastModified('2026-10-09T00:00:00Z'),
      undefined
    )?.toISOString(),
    '2026-10-09T00:00:00.000Z'
  );
  assert.equal(
    newestOf(dates.latest, undefined)?.toISOString(),
    '2026-10-05T00:00:00.000Z'
  );
  assert.equal(newestOf(), undefined);

  // DOS/Rate#850: Reject Unix epoch placeholders (< 2020-01-01) and far-future timestamps (> now + 24h)
  assert.equal(rowLastModified('1970-01-01T00:00:00Z'), undefined);
  assert.equal(rowLastModified('2099-01-01T00:00:00Z'), undefined);
  const cleanedDates = buildSitemapLastModified([
    {
      slug: '  iphone-16\u0000 ',
      categorySlug: ' smartphones\r\n ',
      updatedAt: '2026-10-05T00:00:00Z',
    },
    {
      slug: '   ',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-06T00:00:00Z',
    },
  ]);
  assert.equal(cleanedDates.bySlug.has('iphone-16'), true);
  assert.equal(
    cleanedDates.byCategory.get('smartphones')?.toISOString(),
    '2026-10-05T00:00:00.000Z'
  );

  // DOS/Rate#1822: Keep newer timestamp on duplicate slugs, resolve case-insensitively,
  // and resolve across canonical Item slugs + fallback variant slugs.
  const overlongItemSlug = `apple-ipad-pro-${'x'.repeat(115)}`;
  assert.ok(overlongItemSlug.length > 120 && overlongItemSlug.length <= 256);
  const itemAndFallbackDates = buildSitemapLastModified([
    {
      slug: 'Apple-iPhone-16',
      fallbackSlugs: ['apple-iphone-16-128gb', 'apple-iphone-16-256gb'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-12T00:00:00Z',
    },
    {
      slug: 'Apple-iPhone-16',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-02T00:00:00Z',
    },
    {
      slug: overlongItemSlug,
      fallbackSlugs: ['ipad-pro-m4-256gb', 'ipad-pro-m4-512gb'],
      categorySlug: 'tablets',
      updatedAt: '2026-10-14T00:00:00Z',
    },
    {
      slug: 'constructor',
      fallbackSlugs: ['safe-fallback-variant'],
      categorySlug: 'tablets',
      updatedAt: '2026-10-15T00:00:00Z',
    },
    {
      slug: 'samsung-galaxy-s25-ultra',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-10T00:00:00Z',
    },
  ]);

  assert.equal(
    itemAndFallbackDates.bySlug.get('Apple-iPhone-16')?.toISOString(),
    '2026-10-12T00:00:00.000Z',
    'older duplicate row must not overwrite a newer slug timestamp'
  );
  assert.equal(
    versusLastModified(
      itemAndFallbackDates,
      'apple-iphone-16',
      'samsung-galaxy-s25-ultra'
    )?.toISOString(),
    '2026-10-12T00:00:00.000Z',
    'versusLastModified matches canonical Item slugs case-insensitively'
  );
  assert.equal(
    versusLastModified(
      itemAndFallbackDates,
      'ipad-pro-m4-256gb',
      'samsung-galaxy-s25-ultra'
    )?.toISOString(),
    '2026-10-14T00:00:00.000Z',
    'versusLastModified resolves fallback variant slug via Item row fallbackSlugs'
  );
  assert.equal(
    versusLastModified(
      itemAndFallbackDates,
      'safe-fallback-variant',
      'samsung-galaxy-s25-ultra'
    )?.toISOString(),
    '2026-10-15T00:00:00.000Z',
    'reserved primary Item slug still preserves timestamp under its clean fallback variant slug'
  );
  const variantOnlyDates = buildSitemapLastModified([
    {
      slug: 'pixel-9-pro-256gb',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-11T00:00:00Z',
    },
  ]);
  assert.equal(
    versusLastModified(
      variantOnlyDates,
      ['google-pixel-9-pro', 'pixel-9-pro-256gb'],
      'missing-peer'
    )?.toISOString(),
    '2026-10-11T00:00:00.000Z',
    'versusLastModified resolves candidate slug arrays across canonical and fallback slugs'
  );

  // Reject >256-char slugs rather than truncating prefixes (prevents prefix collisions)
  // while still preserving each Item's timestamp via its own fallbackSlugs.
  const shared256Prefix = `item-${'p'.repeat(251)}`;
  assert.equal(shared256Prefix.length, 256);
  const over256ItemA = `${shared256Prefix}-alpha`;
  const over256ItemB = `${shared256Prefix}-bravo`;
  const over256Dates = buildSitemapLastModified([
    {
      slug: over256ItemA,
      fallbackSlugs: ['prefix-item-a-256gb'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-04T00:00:00Z',
    },
    {
      slug: over256ItemB,
      fallbackSlugs: ['prefix-item-b-256gb'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-18T00:00:00Z',
    },
  ]);
  assert.equal(
    versusLastModified(
      over256Dates,
      ['prefix-item-a-256gb', over256ItemA],
      'missing-peer'
    )?.toISOString(),
    '2026-10-04T00:00:00.000Z',
    '>256-char Item slugs sharing a 256-char prefix must not bleed timestamps across items'
  );
  assert.equal(
    versusLastModified(
      over256Dates,
      ['prefix-item-b-256gb', over256ItemB],
      'missing-peer'
    )?.toISOString(),
    '2026-10-18T00:00:00.000Z'
  );

  // Mutations to dates.bySlug (same-size update or delete) are reflected immediately.
  const mutableDates = buildSitemapLastModified([
    {
      slug: 'Mutable-Phone',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-03T00:00:00Z',
    },
  ]);
  mutableDates.bySlug.set('Mutable-Phone', new Date('2026-10-19T00:00:00Z'));
  assert.equal(
    versusLastModified(mutableDates, 'mutable-phone', 'missing')?.toISOString(),
    '2026-10-19T00:00:00.000Z',
    'in-place bySlug update must refresh case-insensitive lookup cache'
  );
  mutableDates.bySlug.delete('Mutable-Phone');
  assert.equal(
    versusLastModified(mutableDates, 'mutable-phone', 'missing'),
    undefined,
    'deleting from bySlug must not retain stale cached entries'
  );

  // DOS/Rate#2806: Plain-record, array, Map/Date instance, and own-property guards.
  type SitemapRowsArg = Parameters<typeof buildSitemapLastModified>[0];
  type SitemapIndexArg = Parameters<typeof versusLastModified>[0];
  type SitemapUpdatedAtArg = Parameters<typeof rowLastModified>[0];
  type SitemapNewestArg = Parameters<typeof newestOf>[0];

  const withPrototypeField = <R>(
    protoTarget: object,
    key: string | number,
    value: unknown,
    run: () => R
  ): R => {
    const proto = protoTarget as Record<string | number, unknown>;
    const hadOwn = Object.prototype.hasOwnProperty.call(proto, key);
    const prevDesc = hadOwn
      ? Object.getOwnPropertyDescriptor(proto, key)
      : undefined;
    Object.defineProperty(proto, key, {
      value,
      configurable: true,
      writable: true,
    });
    try {
      return run();
    } finally {
      if (prevDesc) {
        Object.defineProperty(proto, key, prevDesc);
      } else {
        delete proto[key];
      }
    }
  };

  // 1. Non-array rows in buildSitemapLastModified return empty structure.
  for (const nonArrayRows of [
    null,
    undefined,
    'not-an-array',
    123,
    true,
    {},
    new Map(),
    {
      length: 1,
      0: {
        slug: 'a',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-01T00:00:00Z',
      },
    },
  ]) {
    const emptyRes = buildSitemapLastModified(
      nonArrayRows as unknown as SitemapRowsArg
    );
    assert.equal(emptyRes.latest, undefined);
    assert.equal(emptyRes.byCategory instanceof Map, true);
    assert.equal(emptyRes.byCategory.size, 0);
    assert.equal(emptyRes.bySlug instanceof Map, true);
    assert.equal(emptyRes.bySlug.size, 0);
  }

  // 2. Non-plain-record elements and non-string/non-array fields in rows are ignored.
  class CustomRow {
    slug = 'custom-class-slug';
    categorySlug = 'smartphones';
    updatedAt = '2026-10-08T00:00:00Z';
  }
  const inheritedRow = Object.assign(
    Object.create({
      slug: 'inherited-proto-slug',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-08T00:00:00Z',
    }) as Record<string, unknown>,
    {}
  );
  const mixedMalformedRows = [
    null,
    undefined,
    'primitive-string',
    42,
    true,
    ['array-row'],
    new Date('2026-10-08T00:00:00Z'),
    new Map([['slug', 'map-row']]),
    new Set(['set-row']),
    /regex-row/,
    new CustomRow(),
    inheritedRow,
    {
      slug: 123,
      categorySlug: 'smartphones',
      updatedAt: '2026-10-08T00:00:00Z',
    },
    {
      slug: 'bad-category-type',
      categorySlug: ['smartphones'],
      updatedAt: '2026-10-08T00:00:00Z',
    },
    {
      slug: 'bad-updated-at-type',
      categorySlug: 'smartphones',
      updatedAt: new Date('2026-10-08T00:00:00Z'),
    },
    {
      slug: 'bad-fallbacks-type',
      fallbackSlugs: 'not-an-array',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-04T00:00:00Z',
    },
    {
      slug: 'valid-survivor',
      fallbackSlugs: [123, null, {}, 'valid-survivor-alias'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-06T00:00:00Z',
    },
  ];
  const malformedRes = buildSitemapLastModified(
    mixedMalformedRows as unknown as SitemapRowsArg
  );
  assert.equal(malformedRes.bySlug.size, 2);
  assert.equal(malformedRes.bySlug.has('bad-fallbacks-type'), true);
  assert.equal(malformedRes.bySlug.has('valid-survivor'), true);
  assert.equal(malformedRes.bySlug.has('custom-class-slug'), false);
  assert.equal(malformedRes.bySlug.has('inherited-proto-slug'), false);
  assert.equal(
    versusLastModified(
      malformedRes,
      'valid-survivor-alias',
      'missing'
    )?.toISOString(),
    '2026-10-06T00:00:00.000Z'
  );
  assert.equal(malformedRes.latest?.toISOString(), '2026-10-06T00:00:00.000Z');

  // 3. Object.create(null) parity for both input rows and versusLastModified index.
  const nullProtoRow1 = Object.assign(
    Object.create(null) as Record<string, unknown>,
    {
      slug: 'Null-Proto-Phone',
      fallbackSlugs: ['null-proto-phone-128gb'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-11T00:00:00Z',
    }
  );
  const nullProtoRow2 = Object.assign(
    Object.create(null) as Record<string, unknown>,
    {
      slug: 'null-proto-tablet',
      categorySlug: 'tablets',
      updatedAt: '2026-10-13T00:00:00Z',
    }
  );
  const plainBuilt = buildSitemapLastModified([
    {
      slug: 'Null-Proto-Phone',
      fallbackSlugs: ['null-proto-phone-128gb'],
      categorySlug: 'smartphones',
      updatedAt: '2026-10-11T00:00:00Z',
    },
    {
      slug: 'null-proto-tablet',
      categorySlug: 'tablets',
      updatedAt: '2026-10-13T00:00:00Z',
    },
  ]);
  const nullProtoBuilt = buildSitemapLastModified([
    nullProtoRow1,
    nullProtoRow2,
  ] as unknown as SitemapRowsArg);
  assert.equal(
    nullProtoBuilt.latest?.toISOString(),
    plainBuilt.latest?.toISOString()
  );
  assert.deepEqual([...nullProtoBuilt.bySlug], [...plainBuilt.bySlug]);
  assert.deepEqual([...nullProtoBuilt.byCategory], [...plainBuilt.byCategory]);

  const nullProtoIndex = Object.assign(
    Object.create(null) as Record<string, unknown>,
    {
      latest: nullProtoBuilt.latest,
      byCategory: new Map(nullProtoBuilt.byCategory),
      bySlug: new Map(nullProtoBuilt.bySlug),
    }
  );
  assert.equal(
    versusLastModified(
      nullProtoIndex as unknown as SitemapIndexArg,
      'null-proto-phone',
      'missing'
    )?.toISOString(),
    '2026-10-11T00:00:00.000Z'
  );
  assert.equal(
    versusLastModified(
      nullProtoIndex as unknown as SitemapIndexArg,
      'null-proto-tablet',
      'null-proto-phone'
    )?.toISOString(),
    '2026-10-13T00:00:00.000Z'
  );

  // 4. Inherited Object.prototype property pollution must not leak into rows or index.
  withPrototypeField(Object.prototype, 'slug', 'polluted-slug', () =>
    withPrototypeField(Object.prototype, 'categorySlug', 'smartphones', () =>
      withPrototypeField(
        Object.prototype,
        'updatedAt',
        '2026-10-20T00:00:00Z',
        () =>
          withPrototypeField(
            Object.prototype,
            'fallbackSlugs',
            ['polluted-fallback'],
            () => {
              const pollutedRowsResult = buildSitemapLastModified([
                {} as unknown as SitemapRowsArg[number],
                {
                  slug: 'own-clean-slug',
                  categorySlug: 'smartphones',
                  updatedAt: '2026-10-05T00:00:00Z',
                },
              ]);
              assert.equal(
                pollutedRowsResult.bySlug.has('polluted-slug'),
                false
              );
              assert.equal(
                pollutedRowsResult.bySlug.has('own-clean-slug'),
                true
              );
              assert.equal(
                versusLastModified(
                  pollutedRowsResult,
                  'polluted-fallback',
                  'missing'
                ),
                undefined
              );
              assert.equal(
                versusLastModified(
                  pollutedRowsResult,
                  'own-clean-slug',
                  'missing'
                )?.toISOString(),
                '2026-10-05T00:00:00.000Z'
              );
            }
          )
      )
    )
  );

  withPrototypeField(
    Object.prototype,
    'bySlug',
    new Map([['polluted-slug', new Date('2026-10-20T00:00:00Z')]]),
    () =>
      withPrototypeField(
        Object.prototype,
        'byCategory',
        new Map([['smartphones', new Date('2026-10-20T00:00:00Z')]]),
        () =>
          withPrototypeField(
            Object.prototype,
            'latest',
            new Date('2026-10-20T00:00:00Z'),
            () => {
              assert.equal(
                versusLastModified(
                  {} as unknown as SitemapIndexArg,
                  'polluted-slug',
                  'missing'
                ),
                undefined,
                'versusLastModified must ignore inherited Object.prototype.bySlug'
              );
              const emptyUnderPollution = buildSitemapLastModified(
                null as unknown as SitemapRowsArg
              );
              assert.equal(emptyUnderPollution.latest, undefined);
              assert.equal(emptyUnderPollution.byCategory.size, 0);
              assert.equal(emptyUnderPollution.bySlug.size, 0);
            }
          )
      )
  );

  // Sparse arrays & inherited array/object prototype index pollution.
  withPrototypeField(
    Object.prototype,
    0,
    {
      slug: 'polluted-index-row',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-20T00:00:00Z',
    },
    () => {
      const sparseRows: SitemapRowsArg[number][] = [];
      sparseRows[1] = {
        slug: 'sparse-own-row',
        fallbackSlugs: (() => {
          const arr: string[] = [];
          arr[1] = 'sparse-own-alias';
          return arr;
        })(),
        categorySlug: 'smartphones',
        updatedAt: '2026-10-09T00:00:00Z',
      };
      const sparseRes = buildSitemapLastModified(sparseRows);
      assert.equal(sparseRes.bySlug.has('polluted-index-row'), false);
      assert.equal(sparseRes.bySlug.has('sparse-own-row'), true);
      const sparseCandidates: string[] = [];
      sparseCandidates[1] = 'sparse-own-alias';
      assert.equal(
        versusLastModified(
          sparseRes,
          sparseCandidates,
          'missing'
        )?.toISOString(),
        '2026-10-09T00:00:00.000Z'
      );
    }
  );
  withPrototypeField(Array.prototype, 0, 'polluted-array-proto-slug', () => {
    const sparseCandidateInput: string[] = [];
    sparseCandidateInput[1] = 'own-clean-candidate';
    const cleanDates = buildSitemapLastModified([
      {
        slug: 'polluted-array-proto-slug',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-20T00:00:00Z',
      },
      {
        slug: 'own-clean-candidate',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-03T00:00:00Z',
      },
    ]);
    assert.equal(
      versusLastModified(
        cleanDates,
        sparseCandidateInput,
        'missing'
      )?.toISOString(),
      '2026-10-03T00:00:00.000Z'
    );
  });

  // 5. Prototype keys (toString, constructor, __proto__) behave safely in Maps and caches.
  const protoKeyDates = buildSitemapLastModified([
    {
      slug: 'toString',
      fallbackSlugs: ['constructor', '__proto__', 'hasOwnProperty'],
      categorySlug: 'toString',
      updatedAt: '2026-10-12T00:00:00Z',
    },
    {
      slug: '__proto__',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-15T00:00:00Z',
    },
    {
      slug: 'safe-prod',
      categorySlug: '__proto__',
      updatedAt: '2026-10-15T00:00:00Z',
    },
  ]);
  assert.equal(protoKeyDates.bySlug.has('toString'), true);
  assert.equal(protoKeyDates.bySlug.has('__proto__'), false);
  assert.equal(protoKeyDates.bySlug.has('safe-prod'), false);
  assert.equal(protoKeyDates.byCategory.has('toString'), true);
  assert.equal(protoKeyDates.byCategory.has('__proto__'), false);
  assert.equal(
    versusLastModified(protoKeyDates, 'toString', 'missing')?.toISOString(),
    '2026-10-12T00:00:00.000Z'
  );
  assert.equal(
    versusLastModified(protoKeyDates, 'tostring', 'missing')?.toISOString(),
    '2026-10-12T00:00:00.000Z'
  );
  assert.equal(
    versusLastModified(
      protoKeyDates,
      'hasownproperty',
      'missing'
    )?.toISOString(),
    '2026-10-12T00:00:00.000Z'
  );
  protoKeyDates.bySlug.set('__proto__', new Date('2026-10-16T00:00:00Z'));
  protoKeyDates.bySlug.set('constructor', new Date('2026-10-16T00:00:00Z'));
  assert.equal(
    versusLastModified(protoKeyDates, '__proto__', 'constructor'),
    undefined
  );

  // 6. Invalid Date / non-Map / non-plain-record checks in newestOf, versusLastModified, rowLastModified.
  const validOct10 = new Date('2026-10-10T00:00:00Z');
  const fakeDate = { getTime: () => Date.UTC(2030, 0, 1) };
  assert.equal(newestOf(new Date('invalid')), undefined);
  assert.equal(newestOf(new Date(Number.NaN), validOct10), validOct10);
  assert.equal(
    newestOf(
      fakeDate as unknown as SitemapNewestArg,
      '2026-10-20T00:00:00Z' as unknown as SitemapNewestArg,
      null as unknown as SitemapNewestArg,
      validOct10
    ),
    validOct10
  );

  for (const badIndex of [
    null,
    undefined,
    'bad',
    123,
    [],
    new Date('2026-10-10T00:00:00Z'),
    new Map(),
    Object.create({
      bySlug: new Map([['a', validOct10]]),
    }),
    { bySlug: null },
    { bySlug: {} },
    { bySlug: [] },
    { bySlug: new Set(['a']) },
    { bySlug: new Map([['a', new Date('invalid')]]) },
    { bySlug: new Map([['a', '2026-10-10T00:00:00Z']]) },
    { bySlug: new Map([['a', fakeDate]]) },
  ]) {
    assert.equal(
      versusLastModified(badIndex as unknown as SitemapIndexArg, 'a', 'b'),
      undefined
    );
  }

  for (const badUpdatedAt of [
    new Date('2026-10-10T00:00:00Z'),
    new Date('invalid'),
    new Map(),
    { updatedAt: '2026-10-10T00:00:00Z' },
    Object.create(null),
    ['2026-10-10T00:00:00Z'],
    1234567890,
    true,
    {
      toString() {
        throw new Error('must not coerce non-string updatedAt');
      },
    },
  ]) {
    assert.equal(
      rowLastModified(badUpdatedAt as unknown as SitemapUpdatedAtArg),
      undefined
    );
  }

  // DOS/Rate#1822: End-to-end sitemap() integration across RATE_ITEM_MODEL on & off.
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevItemModel = process.env.RATE_ITEM_MODEL;
  const prevFetch = globalThis.fetch;

  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

    const nodeModule = await import('node:module');
    const extMap = (
      nodeModule.default as unknown as {
        _extensions?: Record<string, (mod: { exports: unknown }) => void>;
      }
    )._extensions;
    if (extMap && !extMap['.css']) {
      extMap['.css'] = (mod) => {
        mod.exports = {};
      };
    }

    const { resetRateClientForTests } = await import('../rate-api');
    const { canonicalVersusOrder, planVersusRoute, versusAliasRedirect } =
      await import('../item-compare');
    const { parseVersusSlugs } =
      await import('../../app/[locale]/compare/[versus]/page');
    const { sanitizeCachedProductSlug } = await import('../../server/rate');
    resetRateClientForTests();

    const ITEM_IPHONE = '11111111-1111-4111-8111-111111111822';
    const ITEM_GALAXY = '22222222-2222-4222-8222-222222221822';
    const ITEM_XIAOMI = '33333333-3333-4333-8333-333333331822';
    const ITEM_BAD_VS = '44444444-4444-4444-8444-444444441822';
    const ITEM_OVERLONG_IPAD = '55555555-5555-4555-8555-555555551822';
    const ITEM_GALAXY_TAB = '66666666-6666-4666-8666-666666661822';
    const ITEM_ALPHA_VS_END = '77777777-7777-4777-8777-777777771822';
    const ITEM_BETA_VS_END = '88888888-8888-4888-8888-888888881822';
    const ITEM_ZETA_LAPTOP = '99999999-9999-4999-8999-999999991822';
    const ITEM_WATCH_ULTRA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1822';
    const ITEM_GARMIN_FENIX = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb1822';
    const ITEM_WATCH_FOO = 'cccccccc-cccc-4ccc-8ccc-cccccccc1822';

    const catalogProducts: MasterProduct[] = [
      // Smartphones: top 3 raw variants ALL belong to the SAME Item (iPhone 16 Pro Max),
      // plus an Item whose stored slug holds "-VS-", followed by Galaxy S25 Ultra (2 variants),
      // Xiaomi 15 Ultra, and an unlinked Pixel 9 Pro.
      makeCatalogProduct({
        id: 'mp-bad-vs-item',
        slug: 'caseco-flagship-256gb',
        name: 'Case VS Cover Flagship',
        brand: 'CaseCo',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 20_000_000,
        ratingScore: 5.0,
        expertRating: 9.8,
        updatedAt: '2026-10-10T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-iphone-256',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 29_990_000,
        ratingScore: 4.9,
        expertRating: 9.6,
        updatedAt: '2026-10-08T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-iphone-512',
        slug: 'apple-iphone-16-pro-max-512gb',
        name: 'Apple iPhone 16 Pro Max 512GB',
        brand: 'Apple',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 34_990_000,
        ratingScore: 4.9,
        expertRating: 9.6,
        updatedAt: '2026-10-16T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-iphone-1tb',
        slug: 'apple-iphone-16-pro-max-1tb',
        name: 'Apple iPhone 16 Pro Max 1TB',
        brand: 'Apple',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 40_990_000,
        ratingScore: 4.9,
        expertRating: 9.6,
        updatedAt: '2026-10-12T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-galaxy-256',
        slug: 'samsung-galaxy-s25-ultra-256gb',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 27_990_000,
        ratingScore: 4.8,
        expertRating: 9.4,
        updatedAt: '2026-10-11T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-galaxy-512',
        slug: 'samsung-galaxy-s25-ultra-512gb',
        name: 'Samsung Galaxy S25 Ultra 512GB',
        brand: 'Samsung',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 31_990_000,
        ratingScore: 4.8,
        expertRating: 9.4,
        updatedAt: '2026-10-13T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-xiaomi-512',
        slug: 'xiaomi-15-ultra-512gb',
        name: 'Xiaomi 15 Ultra 512GB',
        brand: 'Xiaomi',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 24_990_000,
        ratingScore: 4.7,
        expertRating: 9.2,
        updatedAt: '2026-10-09T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-pixel-unlinked',
        slug: 'google-pixel-9-pro-256gb',
        name: 'Google Pixel 9 Pro 256GB',
        brand: 'Google',
        categoryId: CAT_SMARTPHONES,
        categorySlug: 'smartphones',
        minPrice: 22_990_000,
        ratingScore: 4.6,
        expertRating: 9.0,
        updatedAt: '2026-10-07T00:00:00Z',
      }),

      // Tablets: overlong Item slug (>120 chars) where #1 variant has an unusable
      // mixed-case slug ('Ipad-Pro-M4-BadCase'), #2 variant ('ipad-pro-m4-256gb')
      // recovers cleanly as the Item representative, and #3 ('ipad-pro-m4-512gb')
      // is deduplicated; plus a raw "-vs-" variant slug.
      makeCatalogProduct({
        id: 'mp-raw-vs-tablet',
        slug: 'tab-case-vs-cover-256gb',
        name: 'Tab Case VS Cover',
        brand: 'CaseCo',
        categoryId: CAT_TABLETS,
        categorySlug: 'tablets',
        minPrice: 15_000_000,
        ratingScore: 5.0,
        expertRating: 9.7,
        updatedAt: '2026-10-10T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-ipad-badcase',
        slug: 'Ipad-Pro-M4-BadCase',
        name: 'iPad Pro M4 BadCase',
        brand: 'Apple',
        categoryId: CAT_TABLETS,
        categorySlug: 'tablets',
        minPrice: 24_990_000,
        ratingScore: 4.95,
        expertRating: 9.6,
        updatedAt: '2026-10-05T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-ipad-256',
        slug: 'ipad-pro-m4-256gb',
        name: 'iPad Pro M4 256GB',
        brand: 'Apple',
        categoryId: CAT_TABLETS,
        categorySlug: 'tablets',
        minPrice: 26_990_000,
        ratingScore: 4.9,
        expertRating: 9.5,
        updatedAt: '2026-10-06T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-ipad-512',
        slug: 'ipad-pro-m4-512gb',
        name: 'iPad Pro M4 512GB',
        brand: 'Apple',
        categoryId: CAT_TABLETS,
        categorySlug: 'tablets',
        minPrice: 31_990_000,
        ratingScore: 4.9,
        expertRating: 9.5,
        updatedAt: '2026-10-17T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-tab-s10',
        slug: 'samsung-galaxy-tab-s10-ultra-256gb',
        name: 'Samsung Galaxy Tab S10 Ultra 256GB',
        brand: 'Samsung',
        categoryId: CAT_TABLETS,
        categorySlug: 'tablets',
        minPrice: 25_990_000,
        ratingScore: 4.8,
        expertRating: 9.3,
        updatedAt: '2026-10-11T00:00:00Z',
      }),

      // Laptops: two trailing "-vs" slugs (mixed-case Item 'Alpha-Book-VS' backed by
      // lowercase master 'alpha-book-vs', plus 'beta-book-vs') and normal 'zeta-ultrabook'.
      makeCatalogProduct({
        id: 'mp-laptop-alpha-vs',
        slug: 'alpha-book-vs',
        name: 'Alpha Book VS',
        brand: 'Alpha',
        categoryId: CAT_LAPTOPS,
        categorySlug: 'laptops',
        minPrice: 28_000_000,
        ratingScore: 4.9,
        expertRating: 9.4,
        updatedAt: '2026-10-12T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-laptop-beta-vs',
        slug: 'beta-book-vs',
        name: 'Beta Book VS',
        brand: 'Beta',
        categoryId: CAT_LAPTOPS,
        categorySlug: 'laptops',
        minPrice: 27_000_000,
        ratingScore: 4.8,
        expertRating: 9.2,
        updatedAt: '2026-10-11T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-laptop-zeta',
        slug: 'zeta-ultrabook',
        name: 'Zeta Ultrabook',
        brand: 'Zeta',
        categoryId: CAT_LAPTOPS,
        categorySlug: 'laptops',
        minPrice: 26_000_000,
        ratingScore: 4.7,
        expertRating: 9.1,
        updatedAt: '2026-10-10T00:00:00Z',
      }),

      // Smartwatches: exercises cross-category versusSeen deduplication in both
      // Item mode (duplicate Item pair already emitted by smartphones) and variant
      // mode (duplicate variant slugs already emitted by smartphones), plus a
      // mixed-case linked variant 'Foo-Cross-Case' that must NOT bleed onto
      // earbuds' unlinked 'foo-cross-case'.
      makeCatalogProduct({
        id: 'mp-watch-dup-a',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Duplicate Cross-Cat A',
        brand: 'Apple',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 29_990_000,
        ratingScore: 4.95,
        expertRating: 9.7,
        updatedAt: '2026-10-08T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-watch-dup-b',
        slug: 'caseco-flagship-256gb',
        name: 'Duplicate Cross-Cat B',
        brand: 'CaseCo',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 20_000_000,
        ratingScore: 4.94,
        expertRating: 9.7,
        updatedAt: '2026-10-10T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-watch-dup-galaxy',
        slug: 'samsung-galaxy-s25-ultra-256gb',
        name: 'Duplicate Cross-Cat Galaxy',
        brand: 'Samsung',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 27_990_000,
        ratingScore: 4.92,
        expertRating: 9.6,
        updatedAt: '2026-10-11T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-watch-foo-upper',
        slug: 'Foo-Cross-Case',
        name: 'Foo Cross Case Watch',
        brand: 'Foo',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 9_990_000,
        ratingScore: 4.91,
        expertRating: 9.5,
        updatedAt: '2026-10-11T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-watch-ultra-2',
        slug: 'apple-watch-ultra-2-49mm',
        name: 'Apple Watch Ultra 2',
        brand: 'Apple',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 19_990_000,
        ratingScore: 4.85,
        expertRating: 9.3,
        updatedAt: '2026-10-12T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-watch-garmin',
        slug: 'garmin-fenix-8-47mm',
        name: 'Garmin Fenix 8',
        brand: 'Garmin',
        categoryId: CAT_SMARTWATCHES,
        categorySlug: 'smartwatches',
        minPrice: 24_990_000,
        ratingScore: 4.8,
        expertRating: 9.2,
        updatedAt: '2026-10-10T00:00:00Z',
      }),

      // Earbuds: invalid mixed-case unlinked 'Sony-WF-1000XM5' (#1) must be skipped
      // so valid lowercase 'sony-wf-1000xm5' (#2) emits canonical 200 URLs; unlinked
      // 'foo-cross-case' must NOT inherit smartwatches' 'Foo-Cross-Case' Item.
      makeCatalogProduct({
        id: 'mp-buds-sony-upper',
        slug: 'Sony-WF-1000XM5',
        name: 'Sony WF-1000XM5 Uppercase',
        brand: 'Sony',
        categoryId: CAT_EARBUDS,
        categorySlug: 'earbuds',
        minPrice: 5_990_000,
        ratingScore: 4.95,
        expertRating: 9.5,
        updatedAt: '2026-10-14T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-buds-sony-lower',
        slug: 'sony-wf-1000xm5',
        name: 'Sony WF-1000XM5',
        brand: 'Sony',
        categoryId: CAT_EARBUDS,
        categorySlug: 'earbuds',
        minPrice: 6_190_000,
        ratingScore: 4.9,
        expertRating: 9.4,
        updatedAt: '2026-10-09T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-buds-foo-unlinked',
        slug: 'foo-cross-case',
        name: 'Foo Cross Case Buds',
        brand: 'Foo',
        categoryId: CAT_EARBUDS,
        categorySlug: 'earbuds',
        minPrice: 4_990_000,
        ratingScore: 4.85,
        expertRating: 9.3,
        updatedAt: '2026-10-10T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-buds-airpods',
        slug: 'apple-airpods-pro-2',
        name: 'Apple AirPods Pro 2',
        brand: 'Apple',
        categoryId: CAT_EARBUDS,
        categorySlug: 'earbuds',
        minPrice: 5_490_000,
        ratingScore: 4.8,
        expertRating: 9.2,
        updatedAt: '2026-10-11T00:00:00Z',
      }),
    ];

    const itemRows = [
      { id: ITEM_IPHONE, slug: 'Apple-iPhone-16-Pro-Max' },
      { id: ITEM_GALAXY, slug: 'samsung-galaxy-s25-ultra' },
      { id: ITEM_XIAOMI, slug: 'xiaomi-15-ultra' },
      { id: ITEM_BAD_VS, slug: 'Case-VS-Cover' },
      { id: ITEM_OVERLONG_IPAD, slug: overlongItemSlug },
      { id: ITEM_GALAXY_TAB, slug: 'samsung-galaxy-tab-s10-ultra' },
      { id: ITEM_ALPHA_VS_END, slug: 'Alpha-Book-VS' },
      { id: ITEM_BETA_VS_END, slug: 'beta-book-vs' },
      { id: ITEM_ZETA_LAPTOP, slug: 'zeta-ultrabook' },
      { id: ITEM_WATCH_ULTRA, slug: 'apple-watch-ultra-2' },
      { id: ITEM_GARMIN_FENIX, slug: 'garmin-fenix-8' },
      { id: ITEM_WATCH_FOO, slug: 'unrelated-watch-foo' },
    ];

    const itemLinksBySlug = new Map<string, string | null>([
      ['caseco-flagship-256gb', ITEM_BAD_VS],
      ['apple-iphone-16-pro-max-256gb', ITEM_IPHONE],
      ['apple-iphone-16-pro-max-512gb', ITEM_IPHONE],
      ['apple-iphone-16-pro-max-1tb', ITEM_IPHONE],
      ['samsung-galaxy-s25-ultra-256gb', ITEM_GALAXY],
      ['samsung-galaxy-s25-ultra-512gb', ITEM_GALAXY],
      ['xiaomi-15-ultra-512gb', ITEM_XIAOMI],
      ['google-pixel-9-pro-256gb', null],
      ['tab-case-vs-cover-256gb', null],
      ['Ipad-Pro-M4-BadCase', ITEM_OVERLONG_IPAD],
      ['ipad-pro-m4-256gb', ITEM_OVERLONG_IPAD],
      ['ipad-pro-m4-512gb', ITEM_OVERLONG_IPAD],
      ['samsung-galaxy-tab-s10-ultra-256gb', ITEM_GALAXY_TAB],
      ['alpha-book-vs', ITEM_ALPHA_VS_END],
      ['beta-book-vs', ITEM_BETA_VS_END],
      ['zeta-ultrabook', ITEM_ZETA_LAPTOP],
      ['Foo-Cross-Case', ITEM_WATCH_FOO],
      ['apple-watch-ultra-2-49mm', ITEM_WATCH_ULTRA],
      ['garmin-fenix-8-47mm', ITEM_GARMIN_FENIX],
      ['Sony-WF-1000XM5', null],
      ['sony-wf-1000xm5', null],
      ['foo-cross-case', null],
      ['apple-airpods-pro-2', null],
    ]);

    // Route-level 200 parity verifier matching /compare/[versus]/page.tsx:
    // ensures zero emitted sitemap URLs 308-redirect or 404.
    const validMasterSet = new Set(
      catalogProducts
        .map((p) => p.slug)
        .filter((s) => sanitizeCachedProductSlug(s) === s)
    );
    const itemById = new Map(itemRows.map((i) => [i.id, i]));
    const variantsForItemId = (itemId: string) =>
      catalogProducts
        .filter((p) => itemLinksBySlug.get(p.slug) === itemId)
        .filter((p) => sanitizeCachedProductSlug(p.slug) === p.slug)
        .map((p, idx) => ({
          id: p.id,
          slug: p.slug,
          variant_key: `v${idx}`,
        }));

    const resolveFixtureSide = (rawSlug: string) => {
      const exactItem = itemRows.find((i) => i.slug === rawSlug);
      if (exactItem) {
        const variants = variantsForItemId(exactItem.id);
        return {
          slug: rawSlug,
          resolution: {
            kind: 'item' as const,
            item: {
              id: exactItem.id,
              slug: exactItem.slug,
              default_variant_id: variants[0]?.id ?? null,
            },
            variants,
          },
        };
      }
      const lower = rawSlug.toLowerCase();
      const lowerItem = itemRows.find((i) => i.slug === lower);
      if (lowerItem) {
        const variants = variantsForItemId(lowerItem.id);
        return {
          slug: lower,
          resolution: {
            kind: 'item' as const,
            item: {
              id: lowerItem.id,
              slug: lowerItem.slug,
              default_variant_id: variants[0]?.id ?? null,
            },
            variants,
          },
        };
      }
      const linkedItemId =
        itemLinksBySlug.get(rawSlug) ?? itemLinksBySlug.get(lower) ?? null;
      const linkedItem = linkedItemId ? itemById.get(linkedItemId) : undefined;
      const matchedSlug = itemLinksBySlug.has(rawSlug) ? rawSlug : lower;
      if (linkedItem && validMasterSet.has(matchedSlug)) {
        const variants = variantsForItemId(linkedItem.id);
        const own =
          variants.find((v) => v.slug === matchedSlug) ?? variants[0]!;
        return {
          slug: matchedSlug,
          resolution: {
            kind: 'variant' as const,
            item: {
              id: linkedItem.id,
              slug: linkedItem.slug,
              default_variant_id: variants[0]?.id ?? null,
            },
            variant: own,
            variants,
            retired: false,
          },
        };
      }
      return { slug: rawSlug, resolution: { kind: 'unlinked' as const } };
    };

    const assertEveryCompareUrlRenders200 = (
      urls: readonly string[],
      itemModeOn: boolean,
      label: string
    ) => {
      assert.ok(urls.length > 0, `${label}: expected compare URLs`);
      for (const fullUrl of urls) {
        const parsedUrl = new URL(fullUrl);
        assert.equal(
          parsedUrl.origin,
          'https://rate.vn',
          `${label}: unexpected origin in ${fullUrl}`
        );
        const pathname = parsedUrl.pathname;
        const versus = pathname.replace(/^\/compare\//, '');
        const parsedLower = parseVersusSlugs(versus);
        const parsedTyped = parseVersusSlugs(versus, true);
        assert.ok(
          parsedLower && parsedTyped,
          `${label}: unparseable ${fullUrl}`
        );

        let canonicalPath: string;
        let masterPair: [string, string];
        if (itemModeOn) {
          const plan = planVersusRoute(
            resolveFixtureSide(parsedTyped[0]),
            resolveFixtureSide(parsedTyped[1])
          );
          assert.ok(
            plan.kind === 'render' || plan.kind === 'legacy',
            `${label}: ${fullUrl} resolved to ${plan.kind} instead of render/legacy`
          );
          if (plan.kind === 'render') {
            canonicalPath = plan.canonical;
            masterPair = [plan.slugA, plan.slugB];
          } else {
            const ordered = canonicalVersusOrder(
              parsedLower[0],
              parsedLower[1]
            );
            canonicalPath = `/compare/${ordered.join('-vs-')}`;
            masterPair = ordered;
          }
        } else {
          const ordered = canonicalVersusOrder(parsedLower[0], parsedLower[1]);
          canonicalPath = `/compare/${ordered.join('-vs-')}`;
          masterPair = ordered;
        }

        assert.equal(
          pathname,
          canonicalPath,
          `${label}: ${fullUrl} differs from canonical ${canonicalPath}`
        );
        assert.equal(
          versusAliasRedirect(versus, canonicalPath),
          null,
          `${label}: ${fullUrl} triggers a 308 redirect`
        );
        for (const masterSlug of masterPair) {
          assert.equal(
            sanitizeCachedProductSlug(masterSlug),
            masterSlug,
            `${label}: ${fullUrl} master slug ${masterSlug} fails sanitizeCachedProductSlug`
          );
          assert.ok(
            validMasterSet.has(masterSlug),
            `${label}: ${fullUrl} master slug ${masterSlug} missing from master_products`
          );
        }
      }
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const query = decodeURIComponent(url.search);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });

      if (Number(url.searchParams.get('offset') ?? 0) > 0) {
        return json([]);
      }

      if (url.pathname === '/rest/v1/categories') {
        return json([
          { id: CAT_SMARTPHONES, slug: 'smartphones' },
          { id: CAT_TABLETS, slug: 'tablets' },
          { id: CAT_LAPTOPS, slug: 'laptops' },
          { id: CAT_SMARTWATCHES, slug: 'smartwatches' },
          { id: CAT_EARBUDS, slug: 'earbuds' },
        ]);
      }

      if (url.pathname === '/rest/v1/merchants') {
        return json([{ id: 'merchant-1', updated_at: '2026-10-12T00:00:00Z' }]);
      }

      if (url.pathname === '/rest/v1/items') {
        return json(itemRows);
      }

      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        return json(catalogProducts);
      }

      if (url.pathname === '/rest/v1/master_products') {
        if (query.includes('select=slug,item_id')) {
          return json(
            catalogProducts.map((p) => ({
              slug: p.slug,
              item_id: itemLinksBySlug.get(p.slug) ?? null,
            }))
          );
        }
        return json(
          catalogProducts.map((p) => ({
            slug: p.slug,
            name: p.name,
            model: p.model,
            category_id: p.category_id,
            metadata: p.metadata,
            specifications: p.specifications,
            updated_at: p.updated_at ?? null,
          }))
        );
      }

      return json([]);
    }) as typeof fetch;

    const {
      default: sitemap,
      capSitemapEntries,
      SITEMAP_MAX_TOTAL_URLS,
    } = await import('../../app/sitemap');

    assert.equal(SITEMAP_MAX_TOTAL_URLS, 50_000);
    const overCapEntries = Array.from({ length: 50_100 }, (_, i) => ({
      url: `https://rate.vn/smartphones/item-${i}`,
    }));
    const cappedEntries = capSitemapEntries(overCapEntries);
    assert.equal(
      cappedEntries.length,
      50_000,
      'capSitemapEntries must enforce the 50,000 URL protocol cap'
    );
    assert.equal(cappedEntries[0]?.url, 'https://rate.vn/smartphones/item-0');
    assert.equal(
      cappedEntries[49_999]?.url,
      'https://rate.vn/smartphones/item-49999'
    );
    assert.equal(capSitemapEntries(overCapEntries, 0).length, 0);
    assert.equal(capSitemapEntries(overCapEntries, -5).length, 0);
    assert.equal(capSitemapEntries(overCapEntries.slice(0, 3)).length, 3);

    // 1. Always-on Item model across unset, 'off', 'item', and 'nullable_variant':
    for (const mode of [
      undefined,
      'off',
      'item',
      'nullable_variant',
    ] as const) {
      if (mode === undefined) delete process.env.RATE_ITEM_MODEL;
      else process.env.RATE_ITEM_MODEL = mode;
      const entries = await sitemap();
      const compareEntries = entries.filter((e) =>
        new URL(e.url).pathname.startsWith('/compare/')
      );
      const compareUrls = compareEntries.map((e) => e.url);
      const comparePaths = compareEntries.map((e) => new URL(e.url).pathname);
      const comparePathSet = new Set(comparePaths);

      assertEveryCompareUrlRenders200(compareUrls, true, `[${mode}]`);

      // Smartphones: top 3 raw variants of iPhone 16 Pro Max + Case-VS-Cover Item
      // must NOT starve the 3 distinct Item-vs-Item pairs.
      assert.deepEqual(
        compareUrls.slice(0, 3),
        [
          'https://rate.vn/compare/Apple-iPhone-16-Pro-Max-vs-samsung-galaxy-s25-ultra',
          'https://rate.vn/compare/Apple-iPhone-16-Pro-Max-vs-xiaomi-15-ultra',
          'https://rate.vn/compare/samsung-galaxy-s25-ultra-vs-xiaomi-15-ultra',
        ],
        `[${mode}] smartphones must emit 3 distinct canonical Item-vs-Item URLs via versusHref`
      );
      const iphoneVsGalaxy = compareEntries.find(
        (e) =>
          new URL(e.url).pathname ===
          '/compare/Apple-iPhone-16-Pro-Max-vs-samsung-galaxy-s25-ultra'
      );
      assert.equal(
        (iphoneVsGalaxy?.lastModified as Date | undefined)?.toISOString(),
        '2026-10-16T00:00:00.000Z',
        `[${mode}] Item versus lastModified must reflect newest variant timestamp`
      );

      // Tablets: skips #1 invalid 'Ipad-Pro-M4-BadCase' without poisoning seenItemKeys,
      // falls back to #2 'ipad-pro-m4-256gb' via versusHref, deduplicates #3 'ipad-pro-m4-512gb',
      // skips 'tab-case-vs-cover-256gb', and resolves lastModified (2026-10-17).
      const tabletFallback = compareEntries.find(
        (e) =>
          new URL(e.url).pathname ===
          '/compare/ipad-pro-m4-256gb-vs-samsung-galaxy-tab-s10-ultra'
      );
      assert.ok(
        tabletFallback,
        `[${mode}] overlong Item slug must recover on #2 valid lowercase variant slug`
      );
      assert.equal(
        (tabletFallback.lastModified as Date | undefined)?.toISOString(),
        '2026-10-17T00:00:00.000Z',
        `[${mode}] fallback variant versus URL must still resolve Item newest lastModified`
      );
      assert.ok(
        !comparePaths.some(
          (p) =>
            p.includes('Ipad-Pro-M4-BadCase') || p.includes('ipad-pro-m4-512gb')
        ),
        `[${mode}] invalid #1 and duplicate #3 variants of overlong-slug Item must not emit`
      );

      // Laptops: Alpha-Book-VS vs beta-book-vs (both ending in -vs) excluded;
      // single trailing -vs pairs emit in parseable order (zeta-ultrabook first).
      assert.ok(
        !comparePaths.some(
          (p) =>
            p.toLowerCase().includes('alpha-book-vs') &&
            p.toLowerCase().includes('beta-book-vs')
        ),
        `[${mode}] unparseable pair of two -vs-suffixed slugs must be excluded`
      );
      assert.ok(
        comparePathSet.has('/compare/zeta-ultrabook-vs-Alpha-Book-VS') &&
          comparePathSet.has('/compare/zeta-ultrabook-vs-beta-book-vs'),
        `[${mode}] single trailing -vs Item slug paired with normal slug emits in parseable canonical order`
      );

      // Smartwatches: cross-category duplicate iPhone vs Galaxy pair skipped by versusSeen;
      // valid watch pair still emits.
      assert.equal(
        comparePaths.filter(
          (p) =>
            p.toLowerCase() ===
            '/compare/apple-iphone-16-pro-max-vs-samsung-galaxy-s25-ultra'
        ).length,
        1,
        `[${mode}] cross-category duplicate pairKey must be emitted only once`
      );
      assert.ok(
        comparePathSet.has('/compare/apple-watch-ultra-2-vs-garmin-fenix-8'),
        `[${mode}] smartwatches must still emit valid watch-vs-watch URL after skipping cross-category duplicate`
      );

      // Earbuds: invalid mixed-case unlinked 'Sony-WF-1000XM5' skipped so valid
      // lowercase 'sony-wf-1000xm5' emits; unlinked 'foo-cross-case' never inherits
      // smartwatches' 'Foo-Cross-Case' Item ('unrelated-watch-foo').
      assert.ok(
        !comparePaths.some((p) => p.includes('Sony-WF-1000XM5')) &&
          !comparePaths.some((p) => p.includes('unrelated-watch-foo')),
        `[${mode}] unlinked mixed-case rows must be skipped and unlinked lowercase rows must never cross-link by case`
      );
      assert.ok(
        comparePathSet.has('/compare/apple-airpods-pro-2-vs-sony-wf-1000xm5') &&
          comparePathSet.has('/compare/foo-cross-case-vs-sony-wf-1000xm5'),
        `[${mode}] valid lowercase unlinked earbuds emit canonical 200 versus URLs`
      );

      assert.ok(
        !comparePaths.some(
          (p) =>
            p.toLowerCase().includes('case-vs-cover') ||
            p.toLowerCase().includes('caseco-flagship-256gb')
        ),
        `[${mode}] slugs containing -vs- (any case) and variants of -vs- Items must never appear in sitemap`
      );
      const lowerSet = new Set(compareUrls.map((u) => u.toLowerCase()));
      assert.equal(
        lowerSet.size,
        compareUrls.length,
        `[${mode ?? 'unset'}] versusSeen must prevent case-insensitive duplicate compare URLs`
      );
    }

    // 2. Starved non-top category backfill + /chains & < 2 item category preservation (DOS/Rate#2175).
    resetRateClientForTests();
    const CAT_CHAINS = 'cccccccc-0000-4000-8000-000000000001';
    const CAT_RE_PROJECTS = 'cccccccc-0000-4000-8000-000000000002';
    const chainProducts: MasterProduct[] = [
      makeCatalogProduct({
        id: 'mp-chain-1',
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        brand: 'Highlands',
        categoryId: CAT_CHAINS,
        categorySlug: 'chains',
        minPrice: 0,
        ratingScore: 4.6,
        expertRating: 8.6,
        updatedAt: '2026-10-18T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-chain-2',
        slug: 'phuc-long',
        name: 'Phuc Long',
        brand: 'Phuc Long',
        categoryId: CAT_CHAINS,
        categorySlug: 'chains',
        minPrice: 0,
        ratingScore: 4.5,
        expertRating: 8.4,
        updatedAt: '2026-10-19T00:00:00Z',
      }),
    ];
    const singleReProject = makeCatalogProduct({
      id: 'mp-re-1',
      slug: 'vinhomes-grand-park',
      name: 'Vinhomes Grand Park',
      brand: 'Vinhomes',
      categoryId: CAT_RE_PROJECTS,
      categorySlug: 'real-estate-projects',
      minPrice: 0,
      ratingScore: 4.7,
      expertRating: 8.8,
      updatedAt: '2026-10-20T00:00:00Z',
    });
    const allSitemapProducts = [
      ...catalogProducts.slice(1, 4),
      ...chainProducts,
      singleReProject,
    ];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const query = decodeURIComponent(url.search);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      if (Number(url.searchParams.get('offset') ?? 0) > 0) {
        return json([]);
      }
      if (url.pathname === '/rest/v1/categories') {
        const cats = [
          { id: CAT_SMARTPHONES, slug: 'smartphones' },
          { id: CAT_CHAINS, slug: 'chains' },
          { id: CAT_RE_PROJECTS, slug: 'real-estate-projects' },
        ];
        const eqMatch = /slug=eq\.([a-z0-9-]+)/.exec(query);
        if (eqMatch) {
          return json(cats.find((c) => c.slug === eqMatch[1]) ?? null);
        }
        return json(cats);
      }
      if (url.pathname === '/rest/v1/merchants') {
        return json([]);
      }
      if (url.pathname === '/rest/v1/items') {
        return json([]);
      }
      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        const parsedBody =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as { p_category_id?: string | null })
            : {};
        if (parsedBody.p_category_id === CAT_CHAINS) {
          return json(chainProducts);
        }
        // Global fetch returns smartphones only, starving chains until backfill runs.
        return json(catalogProducts.slice(1, 4));
      }
      if (url.pathname === '/rest/v1/master_products') {
        if (query.includes('select=slug,item_id')) {
          return json([]);
        }
        return json(
          allSitemapProducts.map((p) => ({
            slug: p.slug,
            name: p.name,
            model: p.model,
            category_id: p.category_id,
            metadata: p.metadata,
            specifications: p.specifications,
            updated_at: p.updated_at ?? null,
          }))
        );
      }
      return json([]);
    }) as typeof fetch;

    const backfilledEntries = await sitemap();
    const backfilledPathSet = new Set(
      backfilledEntries.map((e) => new URL(e.url).pathname)
    );
    assert.ok(
      backfilledPathSet.has('/chains'),
      'sitemap must preserve /chains route'
    );
    // A personal, empty-for-crawlers page is noindex and so not listed (DOS/Rate#2255).
    assert.ok(
      !backfilledPathSet.has('/watchlist'),
      'sitemap must not list /watchlist'
    );
    assert.ok(
      backfilledPathSet.has('/inspect') && backfilledPathSet.has('/compare'),
      'sitemap must keep the utility pages worth indexing'
    );
    assert.ok(
      backfilledPathSet.has('/chains/highlands-coffee') &&
        backfilledPathSet.has('/chains/phuc-long'),
      'sitemap must preserve /chains/[slug] routes'
    );
    assert.ok(
      backfilledPathSet.has('/real-estate-projects') &&
        backfilledPathSet.has('/real-estate-projects/vinhomes-grand-park'),
      'sitemap must preserve < 2 item categories without throwing'
    );
    assert.ok(
      backfilledPathSet.has('/compare/highlands-coffee-vs-phuc-long'),
      'sitemap must backfill starved non-top categories for versus coverage'
    );

    // 3. Backfill resilience: if one starved category fetch rejects, other categories
    // and sitemap() still succeed without throwing.
    resetRateClientForTests();
    const CAT_BANKS = 'cccccccc-0000-4000-8000-000000000003';
    const bankProducts: MasterProduct[] = [
      makeCatalogProduct({
        id: 'mp-bank-1',
        slug: 'vietcombank',
        name: 'Vietcombank',
        brand: 'Vietcombank',
        categoryId: CAT_BANKS,
        categorySlug: 'banks',
        minPrice: 0,
        ratingScore: 4.5,
        expertRating: 8.5,
        updatedAt: '2026-10-21T00:00:00Z',
      }),
      makeCatalogProduct({
        id: 'mp-bank-2',
        slug: 'techcombank',
        name: 'Techcombank',
        brand: 'Techcombank',
        categoryId: CAT_BANKS,
        categorySlug: 'banks',
        minPrice: 0,
        ratingScore: 4.6,
        expertRating: 8.7,
        updatedAt: '2026-10-22T00:00:00Z',
      }),
    ];
    const partialOutageProducts = [
      ...catalogProducts.slice(1, 4),
      ...chainProducts,
      ...bankProducts,
    ];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const query = decodeURIComponent(url.search);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      if (Number(url.searchParams.get('offset') ?? 0) > 0) {
        return json([]);
      }
      if (url.pathname === '/rest/v1/categories') {
        const cats = [
          { id: CAT_SMARTPHONES, slug: 'smartphones' },
          { id: CAT_CHAINS, slug: 'chains' },
          { id: CAT_BANKS, slug: 'banks' },
        ];
        const eqMatch = /slug=eq\.([a-z0-9-]+)/.exec(query);
        if (eqMatch) {
          return json(cats.find((c) => c.slug === eqMatch[1]) ?? null);
        }
        return json(cats);
      }
      if (
        url.pathname === '/rest/v1/merchants' ||
        url.pathname === '/rest/v1/items'
      ) {
        return json([]);
      }
      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        const parsedBody =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as { p_category_id?: string | null })
            : {};
        if (parsedBody.p_category_id === CAT_BANKS) {
          throw new Error('simulated banks backfill outage');
        }
        if (parsedBody.p_category_id === CAT_CHAINS) {
          return json(chainProducts);
        }
        return json(catalogProducts.slice(1, 4));
      }
      if (url.pathname === '/rest/v1/master_products') {
        if (query.includes('select=slug,item_id')) {
          return json([]);
        }
        return json(
          partialOutageProducts.map((p) => ({
            slug: p.slug,
            name: p.name,
            model: p.model,
            category_id: p.category_id,
            metadata: p.metadata,
            specifications: p.specifications,
            updated_at: p.updated_at ?? null,
          }))
        );
      }
      return json([]);
    }) as typeof fetch;

    const partialOutageEntries = await sitemap();
    const partialOutagePaths = new Set(
      partialOutageEntries.map((e) => new URL(e.url).pathname)
    );
    assert.ok(
      partialOutagePaths.has('/banks') &&
        partialOutagePaths.has('/compare/highlands-coffee-vs-phuc-long'),
      'sitemap must isolate individual category backfill rejections and succeed'
    );

    // 4. _getCachedSitemapRowsData omits redundant metadata/specifications when
    // category_id resolves via categorySlugById, and keeps fallback hints when not (#2690).
    resetRateClientForTests();
    const { getCachedSitemapRows } = await import('../../server/rate');
    const resolvedCatProduct = makeCatalogProduct({
      id: 'mp-slim-resolved',
      slug: 'resolved-phone-1',
      name: 'Resolved Phone 1',
      brand: 'Brand',
      categoryId: CAT_SMARTPHONES,
      categorySlug: 'smartphones',
      minPrice: 10_000_000,
      ratingScore: 4.5,
      expertRating: 8.5,
      updatedAt: '2026-10-23T00:00:00Z',
    });
    const metaFallbackProduct = makeCatalogProduct({
      id: 'mp-slim-meta-fallback',
      slug: 'opaque-item-meta',
      name: 'Opaque Item Meta',
      brand: 'Brand',
      categoryId: '00000000-0000-4000-8000-000000009991',
      categorySlug: 'tablets',
      minPrice: 12_000_000,
      ratingScore: 4.4,
      expertRating: 8.4,
      updatedAt: '2026-10-23T00:00:00Z',
    });
    const specsFallbackProduct = {
      ...makeCatalogProduct({
        id: 'mp-slim-specs-fallback',
        slug: 'opaque-item-specs',
        name: 'Opaque Item Specs',
        brand: 'Brand',
        categoryId: '00000000-0000-4000-8000-000000009992',
        categorySlug: 'earbuds',
        minPrice: 4_000_000,
        ratingScore: 4.3,
        expertRating: 8.3,
        updatedAt: '2026-10-23T00:00:00Z',
      }),
      metadata: null,
    } as unknown as MasterProduct;
    const slimFixtureProducts = [
      resolvedCatProduct,
      metaFallbackProduct,
      specsFallbackProduct,
    ];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const query = decodeURIComponent(url.search);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      if (Number(url.searchParams.get('offset') ?? 0) > 0) {
        return json([]);
      }
      if (url.pathname === '/rest/v1/categories') {
        return json([{ id: CAT_SMARTPHONES, slug: 'smartphones' }]);
      }
      if (
        url.pathname === '/rest/v1/merchants' ||
        url.pathname === '/rest/v1/items' ||
        url.pathname === '/rest/v1/rpc/search_master_products'
      ) {
        return json([]);
      }
      if (url.pathname === '/rest/v1/master_products') {
        if (query.includes('select=slug,item_id')) {
          return json([]);
        }
        return json(
          slimFixtureProducts.map((p) => ({
            slug: p.slug,
            name: p.name,
            model: p.model,
            category_id: p.category_id,
            metadata: p.metadata,
            specifications: p.specifications,
            updated_at: p.updated_at ?? null,
          }))
        );
      }
      return json([]);
    }) as typeof fetch;

    const slimRows = await getCachedSitemapRows();
    const bySlug = new Map(slimRows.products.map((p) => [p.slug, p]));
    assert.equal(
      bySlug.get('resolved-phone-1')?.metadata,
      null,
      'resolved category_id row must omit redundant metadata wrapper'
    );
    assert.equal(
      'specifications' in (bySlug.get('resolved-phone-1') ?? {}),
      false,
      'resolved category_id row must omit redundant specifications wrapper'
    );
    assert.deepEqual(
      bySlug.get('opaque-item-meta')?.metadata,
      { category_slug: 'tablets' },
      'unresolved category_id row must preserve metadata category_slug fallback'
    );
    assert.equal(
      'specifications' in (bySlug.get('opaque-item-meta') ?? {}),
      false,
      'unresolved category_id row with metadata hint omits redundant specifications'
    );
    assert.deepEqual(
      bySlug.get('opaque-item-specs')?.specifications,
      { category_slug: 'earbuds' },
      'unresolved category_id row without metadata hint must preserve specifications category_slug fallback'
    );

    const slimSitemapEntries = await sitemap();
    const slimSitemapPaths = new Set(
      slimSitemapEntries.map((e) => new URL(e.url).pathname)
    );
    assert.ok(
      slimSitemapPaths.has('/smartphones/resolved-phone-1') &&
        slimSitemapPaths.has('/tablets/opaque-item-meta') &&
        slimSitemapPaths.has('/earbuds/opaque-item-specs'),
      'sitemap() must resolve canonical category URLs for both slimmed and fallback rows'
    );

    const { buildSitemapProductEntries, sanitizeSitemapImageUrl } =
      await import('../../app/sitemap');

    for (const productPath of [
      '/smartphones/resolved-phone-1',
      '/tablets/opaque-item-meta',
      '/earbuds/opaque-item-specs',
    ]) {
      const entry = slimSitemapEntries.find(
        (e) => new URL(e.url).pathname === productPath
      );
      assert.ok(
        entry?.images && entry.images.length === 1,
        `sitemap() product entry ${productPath} must emit a primary image`
      );
      const imageLoc = entry.images[0]!;
      assert.equal(
        /(?:[<>"'\\]|&(?!amp;))/.test(imageLoc),
        false,
        `sitemap() image URL ${imageLoc} must be XML-safe without unescaped entities`
      );
      const parsedImage = new URL(imageLoc.replace(/&amp;/g, '&'));
      assert.equal(parsedImage.origin, 'https://rate.vn');
      assert.equal(parsedImage.pathname, '/api/v1/rate/og');
      assert.equal(parsedImage.searchParams.get('type'), 'product');
      assert.ok(parsedImage.searchParams.get('slug'));
    }

    assert.equal(
      sanitizeSitemapImageUrl('/img/devices/apple-iphone-16-128gb.jpg'),
      'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg'
    );
    assert.equal(
      sanitizeSitemapImageUrl(
        '/api/v1/rate/og?type=product&slug=highlands-coffee&locale=vi'
      ),
      'https://rate.vn/api/v1/rate/og?type=product&amp;slug=highlands-coffee&amp;locale=vi'
    );
    for (const unsafeUrl of [
      '',
      '   ',
      'http://rate.vn/img/devices/apple-iphone-16-128gb.jpg',
      'https://evil.example/photo.jpg',
      'https://cdn2.fptshop.com.vn/unsafe/photo.jpg',
      '//rate.vn/img/devices/apple-iphone-16-128gb.jpg',
      '/img/../secret.png',
      'javascript:alert(1)',
      'https://user:pass@rate.vn/img/a.jpg',
      'https://rate.vn:8443/img/a.jpg',
      'https://rate.vn/img/a.jpg?x=<script>',
      'https://rate.vn/img/a.jpg"onload="1',
      "https://rate.vn/img/a.jpg'",
    ]) {
      assert.equal(
        sanitizeSitemapImageUrl(unsafeUrl),
        null,
        `sanitizeSitemapImageUrl must reject unsafe input: ${unsafeUrl}`
      );
    }

    const imageEntries = buildSitemapProductEntries({
      products: [
        {
          slug: 'apple-iphone-16-128gb',
          category_id: CAT_SMARTPHONES,
          metadata: null,
          updated_at: '2026-10-23T00:00:00Z',
        },
        {
          slug: 'Apple-iPhone-16-Pro-Max',
          category_id: CAT_SMARTPHONES,
          metadata: null,
          updated_at: '2026-10-23T00:00:00Z',
        },
        {
          slug: 'Custom-Candidate-Phone',
          category_id: CAT_SMARTPHONES,
          metadata: null,
          updated_at: '2026-10-23T00:00:00Z',
        },
        {
          slug: 'highlands-coffee',
          category_id: null,
          metadata: { category_slug: 'chains' },
          updated_at: '2026-10-23T00:00:00Z',
        },
        {
          slug: `too-long-slug-${'a'.repeat(120)}`,
          category_id: CAT_SMARTPHONES,
          metadata: null,
          updated_at: '2026-10-23T00:00:00Z',
        },
      ],
      categorySlugById: new Map([[CAT_SMARTPHONES, 'smartphones']]),
      variantsByItemSlug: new Map([
        [
          'Apple-iPhone-16-Pro-Max',
          ['apple-iphone-16-pro-max-512gb', 'apple-iphone-16-pro-max-256gb'],
        ],
      ]),
      candidateProducts: [
        {
          ...makeCatalogProduct({
            id: 'mp-custom-local',
            slug: 'custom-candidate-phone-256gb',
            name: 'Custom Candidate Phone 256GB',
            brand: 'Custom',
            categoryId: CAT_SMARTPHONES,
            categorySlug: 'smartphones',
            minPrice: 15_000_000,
            ratingScore: 4.5,
            expertRating: 8.5,
          }),
          thumbnail: '/img/custom-candidate.png',
        } as unknown as MasterProduct,
        {
          ...makeCatalogProduct({
            id: 'mp-external-thumb',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            brand: 'Highlands',
            categoryId: 'cat-chains',
            categorySlug: 'chains',
            minPrice: 0,
            ratingScore: 4.5,
            expertRating: 8.5,
          }),
          thumbnail: 'https://cdn2.external.example/highlands.jpg',
        } as unknown as MasterProduct,
      ],
      itemSlugs: new Map([
        ['custom-candidate-phone-256gb', 'Custom-Candidate-Phone'],
      ]),
    });

    assert.deepEqual(imageEntries[0]?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg',
    ]);
    assert.deepEqual(imageEntries[1]?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-pro-max-256gb.jpg',
    ]);
    assert.deepEqual(imageEntries[2]?.images, [
      'https://rate.vn/img/custom-candidate.png',
    ]);
    assert.deepEqual(imageEntries[3]?.images, [
      'https://rate.vn/api/v1/rate/og?type=product&amp;slug=highlands-coffee&amp;locale=vi',
    ]);
    assert.equal(
      'images' in (imageEntries[4] ?? {}),
      false,
      'invalid/overlong slug without local photo must omit generic share image'
    );
    assert.equal(
      imageEntries[4]?.url,
      `https://rate.vn/smartphones/too-long-slug-${'a'.repeat(120)}`,
      'valid >120-char catalog slug up to 256 chars must still emit canonical URL'
    );

    // 5. Prototype-pollution & malformed-input hardening for sitemap image builders.
    assert.equal(
      sanitizeSitemapImageUrl(
        '/api/v1/rate/og?type=product&amp;slug=highlands-coffee&amp;locale=vi'
      ),
      'https://rate.vn/api/v1/rate/og?type=product&amp;slug=highlands-coffee&amp;locale=vi',
      'sanitizeSitemapImageUrl must not double-escape &amp;'
    );
    assert.equal(
      sanitizeSitemapImageUrl(
        '/img/devices/apple-iphone-16-128gb.jpg',
        123 as unknown as string
      ),
      null,
      'sanitizeSitemapImageUrl must reject non-string baseUrl'
    );
    assert.deepEqual(
      buildSitemapProductEntries(null as never),
      [],
      'buildSitemapProductEntries must reject null options'
    );
    assert.deepEqual(
      buildSitemapProductEntries([] as never),
      [],
      'buildSitemapProductEntries must reject array options'
    );

    const sparseProducts = new Array(5) as unknown[];
    sparseProducts[1] = {
      slug: 'clean-phone',
      category_id: CAT_SMARTPHONES,
      metadata: null,
      updated_at: '2026-10-23T00:00:00Z',
    };
    sparseProducts[2] = null;
    sparseProducts[3] = ['not-a-plain-record'];
    sparseProducts[4] = {
      slug: 12345,
      category_id: CAT_SMARTPHONES,
      metadata: null,
      updated_at: '2026-10-23T00:00:00Z',
    };

    const sparseCandidates = new Array(3) as unknown[];
    sparseCandidates[1] = null;
    sparseCandidates[2] = {
      slug: 'clean-phone',
      get thumbnail() {
        throw new Error('throwing candidate thumbnail getter');
      },
      images: [123, '/img/clean-candidate.png'],
    };
    const throwingRow = {
      slug: 'safe-getter-phone',
      category_id: null,
      metadata: {},
      updated_at: '2026-10-24T00:00:00Z',
    };
    Object.defineProperty(throwingRow, 'name', {
      enumerable: true,
      get() {
        throw new Error('throwing row name getter');
      },
    });
    const reservedSlugRows = [
      {
        slug: '',
        category_id: CAT_SMARTPHONES,
        metadata: null,
        updated_at: null,
      },
      {
        slug: 'constructor',
        category_id: CAT_SMARTPHONES,
        metadata: null,
        updated_at: null,
      },
      {
        slug: 'prototype',
        category_id: CAT_SMARTPHONES,
        metadata: null,
        updated_at: null,
      },
      {
        slug: '../escape',
        category_id: CAT_SMARTPHONES,
        metadata: null,
        updated_at: null,
      },
    ];
    const protoSlugRow = Object.create(Object.prototype) as Record<
      string,
      unknown
    >;
    Object.defineProperty(protoSlugRow, '__proto__', {
      enumerable: true,
      value: 'ignored',
    });

    const protoTargets = [
      [Object.prototype, 'slug', 'polluted-proto-slug'],
      [Object.prototype, 'name', 'polluted MacBook Pro'],
      [Object.prototype, 'model', 'polluted MacBook'],
      [Object.prototype, 'thumbnail', '/img/polluted-thumb.png'],
      [Object.prototype, 'images', ['/img/polluted-array.png']],
      [Object.prototype, 'category_id', 'polluted-cat-id'],
      [Object.prototype, 'category_slug', 'laptops'],
      [Object.prototype, 'updated_at', '2026-12-01T00:00:00Z'],
      [Object.prototype, 'get', () => 'laptops'],
      [
        Object.prototype,
        '0',
        {
          slug: 'polluted-index-zero',
          category_id: null,
          metadata: null,
          updated_at: null,
        },
      ],
      [
        Array.prototype,
        '0',
        {
          slug: 'polluted-array-index-zero',
          category_id: null,
          metadata: null,
          updated_at: null,
        },
      ],
    ] as const;

    const hardenedInput = {
      products: [
        ...sparseProducts,
        throwingRow,
        ...reservedSlugRows,
        protoSlugRow,
        {
          slug: '__proto__',
          category_id: CAT_SMARTPHONES,
          metadata: null,
          updated_at: null,
        },
      ] as unknown as Parameters<
        typeof buildSitemapProductEntries
      >[0]['products'],
      categorySlugById: {
        get: () => 'laptops',
      } as unknown as ReadonlyMap<string, string>,
      variantsByItemSlug: {
        get: () => ['apple-iphone-16-128gb'],
      } as unknown as ReadonlyMap<string, readonly string[]>,
      candidateProducts: sparseCandidates as unknown as MasterProduct[],
      itemSlugs: {
        get: () => 'polluted-item',
      } as unknown as ReadonlyMap<string, string>,
      baseUrl: 42 as unknown as string,
    };

    const savedProtoDescriptors = protoTargets.map(([target, key]) => ({
      target,
      key,
      descriptor: Object.getOwnPropertyDescriptor(target, key),
    }));

    let hardenedEntries: ReturnType<typeof buildSitemapProductEntries>;
    try {
      for (const [target, key, value] of protoTargets) {
        const desc = Object.create(null) as PropertyDescriptor;
        desc.configurable = true;
        desc.writable = true;
        desc.enumerable = true;
        desc.value = value;
        Object.defineProperty(target, key, desc);
      }

      hardenedEntries = buildSitemapProductEntries(hardenedInput);
    } finally {
      for (const { target, key, descriptor } of savedProtoDescriptors) {
        if (descriptor) {
          Object.defineProperty(target, key, descriptor);
        } else {
          delete (target as Record<string, unknown>)[key];
        }
      }
    }

    assert.equal(
      hardenedEntries.length,
      2,
      'hardened buildSitemapProductEntries must skip sparse holes, prototype entries, non-plain rows, and reserved slugs'
    );
    assert.equal(
      hardenedEntries[0]?.url,
      'https://rate.vn/smartphones/clean-phone',
      'non-Map categorySlugById and polluted Object.prototype must not reroute clean-phone'
    );
    assert.deepEqual(
      hardenedEntries[0]?.images,
      ['https://rate.vn/img/clean-candidate.png'],
      'clean candidate images array must be used when thumbnail getter throws'
    );
    assert.equal(
      hardenedEntries[1]?.url,
      'https://rate.vn/smartphones/safe-getter-phone',
      'polluted Object.prototype.{name,category_slug,category_id} must not leak into clean rows'
    );
    assert.deepEqual(hardenedEntries[1]?.images, [
      'https://rate.vn/api/v1/rate/og?type=product&amp;slug=safe-getter-phone&amp;locale=vi',
    ]);
    assert.equal(
      hardenedEntries.some((entry) => {
        const path = new URL(entry.url).pathname;
        return path === '/smartphones' || path.includes('polluted');
      }),
      false,
      'reserved/malformed slugs and polluted prototype values must never emit category-root or polluted URLs'
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevSupabaseAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupabaseAnonKey;
    }
    if (prevItemModel === undefined) {
      delete process.env.RATE_ITEM_MODEL;
    } else {
      process.env.RATE_ITEM_MODEL = prevItemModel;
    }
    const { resetRateClientForTests } = await import('../rate-api');
    resetRateClientForTests();
  }

  // DOS/Rate#3728: /requests is included in STATIC_PAGES with catalog lastModified
  // (omitted when dates is null) and /businesses uses real latestBusiness date only.
  {
    const { staticEntries } = await import('../../app/sitemap');
    const withoutDates = staticEntries(null);
    const requestsNoDate = withoutDates.find(
      (entry) => new URL(entry.url).pathname === '/requests'
    );
    assert.ok(requestsNoDate, 'staticEntries(null) must include /requests');
    assert.equal(
      requestsNoDate.lastModified,
      undefined,
      '/requests must omit lastModified when catalog dates are unavailable'
    );

    const latestBusiness = new Date('2026-12-09T10:00:00.000Z');
    const withDates = staticEntries(dates, undefined, latestBusiness);
    const requestsWithDate = withDates.find(
      (entry) => new URL(entry.url).pathname === '/requests'
    );
    assert.ok(requestsWithDate?.lastModified instanceof Date);
    assert.equal(
      requestsWithDate.lastModified.toISOString(),
      dates.latest?.toISOString(),
      '/requests must carry catalog lastModified when catalog dates exist'
    );
    const businessesWithDate = withDates.find(
      (entry) => new URL(entry.url).pathname === '/businesses'
    );
    assert.ok(businessesWithDate?.lastModified instanceof Date);
    assert.equal(
      businessesWithDate.lastModified.toISOString(),
      latestBusiness.toISOString(),
      '/businesses must carry latest verified business updated_at when present'
    );
  }

  console.warn('✅ Sitemap lastmod & 1v1 versus guards suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
