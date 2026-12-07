import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import {
  SITEMAP_MAX_TOTAL_URLS,
  buildSitemapProductEntries,
  buildSitemapVersusEntries,
  capSitemapEntries,
  sanitizeSitemapImageUrl,
  staticEntries,
} from '@/app/sitemap';
import type { SitemapLastModified } from '@/lib/sitemap-lastmod';

function makeMasterProduct(
  slug: string,
  categorySlug: string,
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name: `Product ${slug}`,
    brand: 'TestBrand',
    model: slug,
    model_key: slug,
    category_id: null,
    metadata: { category_slug: categorySlug },
    specifications: {},
    key_specs: {},
    images: [],
    colors: [],
    min_price: 10_000_000,
    max_price: 12_000_000,
    merchant_count: 3,
    total_reviews: 25,
    average_rating: 4.6,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 20,
    status: 'published',
    updated_at: '2026-11-15T00:00:00Z',
    ...overrides,
  } as MasterProduct;
}

async function main(): Promise<void> {
  // 1. Lone UTF-16 surrogate rejection in sanitizeSitemapImageUrl and query preservation
  {
    const loneSurrogateUrls = [
      'https://rate.vn/img/\uD800.jpg',
      'https://rate.vn/img/\uDC00.jpg',
      'https://rate.vn/img/\uDC00\uD800.jpg',
      '/img/device-\uD800.png',
      '/img/device-\uDC00.png',
      'https://rate.vn/img/a.jpg?tag=\uD800',
      'https://rate.vn/img/a.jpg?tag=\uDC00',
    ];
    for (const badUrl of loneSurrogateUrls) {
      assert.equal(
        sanitizeSitemapImageUrl(badUrl, 'https://rate.vn'),
        null,
        `lone surrogate image URL must be rejected: ${JSON.stringify(badUrl)}`
      );
    }

    for (const badBase of [
      'https://rate.vn/\uD800',
      'https://rate.vn/\uDC00',
      'https://rate.vn/\uDC00\uD800',
    ]) {
      assert.equal(
        sanitizeSitemapImageUrl('/img/clean.jpg', badBase),
        null,
        `lone surrogate baseUrl must be rejected: ${JSON.stringify(badBase)}`
      );
    }

    // Valid surrogate pair (emoji) in query parameter is accepted and percent-encoded
    const emojiImage = sanitizeSitemapImageUrl(
      'https://rate.vn/img/card.png?badge=\uD83D\uDE80&fmt=webp',
      'https://rate.vn'
    );
    assert.equal(
      emojiImage,
      'https://rate.vn/img/card.png?badge=%F0%9F%9A%80&amp;fmt=webp'
    );

    // Valid query parameters preserve all '&' separators (XML-escaped for <image:loc>)
    const multiQuery = sanitizeSitemapImageUrl(
      'https://rate.vn/api/og?type=product&slug=alpha-phone&w=1200',
      'https://rate.vn'
    );
    assert.equal(
      multiQuery,
      'https://rate.vn/api/og?type=product&amp;slug=alpha-phone&amp;w=1200'
    );
    assert.ok(multiQuery !== null);
    const reparsed = new URL(multiQuery.replace(/&amp;/g, '&'));
    assert.equal(reparsed.origin, 'https://rate.vn');
    assert.equal(reparsed.pathname, '/api/og');
    assert.equal(reparsed.searchParams.get('type'), 'product');
    assert.equal(reparsed.searchParams.get('slug'), 'alpha-phone');
    assert.equal(reparsed.searchParams.get('w'), '1200');
  }

  // 2. Lone UTF-16 surrogates in buildSitemapProductEntries and buildSitemapVersusEntries
  {
    const baseRow = {
      slug: 'clean-phone',
      name: 'Clean \uD800 Phone \uDC00',
      model: 'Model \uD800 X',
      category_id: null,
      metadata: { category_slug: 'smartphones' },
      updated_at: '2026-11-15T00:00:00Z',
    };

    // Lone surrogate in baseUrl falls back to https://rate.vn
    for (const badBase of [
      'https://rate.vn/\uD800',
      'https://rate.vn/\uDC00',
      'https://staging.rate.vn/\uDC00\uD800',
    ]) {
      const entries = buildSitemapProductEntries({
        products: [baseRow],
        baseUrl: badBase,
      });
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.url, 'https://rate.vn/smartphones/clean-phone');
    }

    // Slugs with lone surrogates are dropped; valid rows survive
    const mixedProductEntries = buildSitemapProductEntries({
      products: [
        {
          slug: 'bad-\uD800-slug',
          category_id: null,
          metadata: { category_slug: 'smartphones' },
          updated_at: '2026-11-15T00:00:00Z',
        },
        {
          slug: 'bad-\uDC00-slug',
          category_id: null,
          metadata: { category_slug: 'smartphones' },
          updated_at: '2026-11-15T00:00:00Z',
        },
        {
          slug: 'surrogate-meta-phone',
          category_id: 'cat-\uD800',
          metadata: { category_slug: 'smartphones\uD800' },
          specifications: { category_slug: 'smartphones\uDC00' },
          updated_at: '2026-11-15T00:00:00Z',
        },
        baseRow,
      ],
      candidateProducts: [
        makeMasterProduct('clean-phone', 'smartphones', {
          images: [
            'https://rate.vn/img/\uD800.jpg',
            'https://rate.vn/img/valid.jpg?w=600&q=80',
          ],
        }),
      ],
      variantsByItemSlug: new Map([
        ['clean-phone', ['bad-\uD800-variant', 'clean-phone']],
      ]),
      baseUrl: 'https://rate.vn',
    });

    assert.equal(mixedProductEntries.length, 2);
    assert.equal(
      mixedProductEntries[1]?.url,
      'https://rate.vn/smartphones/clean-phone'
    );
    assert.deepEqual(mixedProductEntries[1]?.images, [
      'https://rate.vn/img/valid.jpg?w=600&amp;q=80',
    ]);

    // Versus entries reject lone surrogates in baseUrl, product slugs, and itemSlugs
    const versusEntries = buildSitemapVersusEntries({
      products: [
        makeMasterProduct('bad-\uD800-phone', 'smartphones'),
        makeMasterProduct('alpha-phone', 'smartphones'),
        makeMasterProduct('beta-phone', 'smartphones'),
      ],
      categories: ['smartphones'],
      itemSlugs: new Map([
        ['alpha-phone', 'alpha-\uD800-item'],
        ['beta-phone', 'beta-item'],
      ]),
      baseUrl: 'https://rate.vn/\uD800',
    });
    assert.equal(versusEntries.length, 1);
    assert.equal(
      versusEntries[0]?.url,
      'https://rate.vn/compare/alpha-phone-vs-beta-item'
    );
  }

  // 3. capSitemapEntries hardening (-0, negative, NaN, Infinity, non-safe-int, sparse, revoked Proxy)
  {
    const sample = [
      { url: 'https://rate.vn/smartphones/one' },
      { url: 'https://rate.vn/smartphones/two' },
      { url: 'https://rate.vn/smartphones/three' },
    ];

    // -0, 0, negative finite, and -Infinity return []
    assert.deepEqual(capSitemapEntries(sample, -0), []);
    assert.deepEqual(capSitemapEntries(sample, 0), []);
    assert.deepEqual(capSitemapEntries(sample, -1), []);
    assert.deepEqual(capSitemapEntries(sample, -0.5), []);
    assert.deepEqual(capSitemapEntries(sample, Number.NEGATIVE_INFINITY), []);

    // Fractional positive floors cleanly
    assert.equal(capSitemapEntries(sample, 0.9).length, 0);
    assert.equal(capSitemapEntries(sample, 2.9).length, 2);

    // NaN, +Infinity, non-safe-integer, and non-number fall back to protocol cap (50,000)
    assert.equal(capSitemapEntries(sample, Number.NaN).length, 3);
    assert.equal(capSitemapEntries(sample, Number.POSITIVE_INFINITY).length, 3);
    assert.equal(
      capSitemapEntries(sample, Number.MAX_SAFE_INTEGER + 2).length,
      3
    );
    assert.equal(capSitemapEntries(sample, 1e30).length, 3);
    assert.equal(capSitemapEntries(sample, '2' as unknown as number).length, 3);
    assert.equal(
      capSitemapEntries(sample, null as unknown as number).length,
      3
    );

    // Protocol cap enforced even when caller passes > SITEMAP_MAX_TOTAL_URLS or Infinity
    const overCap = Array.from(
      { length: SITEMAP_MAX_TOTAL_URLS + 5 },
      (_, idx) => ({ url: `https://rate.vn/smartphones/p-${idx}` })
    );
    assert.equal(
      capSitemapEntries(overCap, Number.POSITIVE_INFINITY).length,
      SITEMAP_MAX_TOTAL_URLS
    );
    assert.equal(
      capSitemapEntries(overCap, Number.MAX_SAFE_INTEGER + 2).length,
      SITEMAP_MAX_TOTAL_URLS
    );
    assert.equal(
      capSitemapEntries(overCap, SITEMAP_MAX_TOTAL_URLS + 100).length,
      SITEMAP_MAX_TOTAL_URLS
    );

    // Non-array inputs and revoked Proxy return []
    const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
    revokeArr();
    for (const badEntries of [
      null,
      undefined,
      42,
      'https://rate.vn',
      { 0: sample[0], length: 1 },
      new Set(sample),
      new Map([['a', sample[0]]]),
      revokedArr,
    ]) {
      assert.deepEqual(
        capSitemapEntries(badEntries as unknown as readonly unknown[], 10),
        []
      );
    }

    // Sparse array + throwing getter skipped without hole scan and still fills maxTotal
    const holeWatch = createHoleWatch();
    const sparse = new Array(1_000_000) as Array<{ url: string }>;
    Object.defineProperty(sparse, 10, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('hostile index getter');
      },
    });
    sparse[500_000] = { url: 'https://rate.vn/smartphones/mid' };
    sparse[999_999] = { url: 'https://rate.vn/smartphones/end' };

    const cappedSparse = capSitemapEntries(holeWatch.track(sparse), 2);
    assert.deepEqual(cappedSparse, [
      { url: 'https://rate.vn/smartphones/mid' },
      { url: 'https://rate.vn/smartphones/end' },
    ]);
    holeWatch.assertNoHoleScan();
  }

  // 4. updated_at / lastModified hardening and hostile/revoked-Proxy DB rows
  {
    const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable({}, {});
    revokeRow();
    const { proxy: revokedDate, revoke: revokeDate } = Proxy.revocable(
      new Date('2026-11-15T00:00:00Z'),
      {}
    );
    revokeDate();

    const throwingRow = {
      get slug(): string {
        throw new Error('throwing slug getter');
      },
      category_id: null,
      metadata: null,
      updated_at: null,
    };

    const throwingMetadataRow = {
      slug: 'throwing-meta-phone',
      category_id: null,
      get metadata(): Record<string, unknown> {
        throw new Error('throwing metadata getter');
      },
      updated_at: '2026-11-15T00:00:00Z',
    };

    const throwingUpdatedAtRow = {
      slug: 'throwing-date-phone',
      category_id: null,
      metadata: { category_slug: 'smartphones' },
      get updated_at(): string {
        throw new Error('throwing updated_at getter');
      },
    };

    const badDateStrings = [
      '',
      '   ',
      'not-a-date',
      'Invalid Date',
      'NaN',
      '2026-99-99T00:00:00Z',
      '1999-01-01T00:00:00Z',
      '2099-01-01T00:00:00Z',
      '2026-11-15T00:00:00Z\u0000',
      '2026-11-15T00:00:00Z\n',
      '2026-11-15T00:00:00Z\u200B',
      '2026-11-15T00:00:00Z\uD800',
      '2026-11-15T00:00:00Z\uDC00',
      '2026-11-15T00:00:00Z'.padEnd(100, ' '),
    ];

    const productRows = [
      revokedRow,
      throwingRow,
      throwingMetadataRow,
      throwingUpdatedAtRow,
      ...badDateStrings.map((badDate, idx) => ({
        slug: `bad-date-phone-${idx}`,
        category_id: null,
        metadata: { category_slug: 'smartphones' },
        updated_at: badDate,
      })),
      {
        slug: 'non-string-date-phone',
        category_id: null,
        metadata: { category_slug: 'smartphones' },
        updated_at: new Date('invalid') as unknown as string,
      },
      {
        slug: 'revoked-date-phone',
        category_id: null,
        metadata: { category_slug: 'smartphones' },
        updated_at: revokedDate as unknown as string,
      },
      {
        slug: 'valid-date-phone',
        category_id: null,
        metadata: { category_slug: 'smartphones' },
        updated_at: '2026-11-15T12:30:00Z',
      },
    ];

    const entries = buildSitemapProductEntries({
      products: productRows as unknown as Parameters<
        typeof buildSitemapProductEntries
      >[0]['products'],
      baseUrl: 'https://rate.vn',
    });

    // All bad date rows still produce valid URLs with undefined lastModified
    for (let i = 0; i < badDateStrings.length; i += 1) {
      const entry = entries.find(
        (item) => item.url === `https://rate.vn/smartphones/bad-date-phone-${i}`
      );
      assert.ok(entry, `bad-date-phone-${i} must still be emitted`);
      assert.equal(
        entry.lastModified,
        undefined,
        `bad updated_at (${JSON.stringify(badDateStrings[i])}) must omit lastModified`
      );
    }

    const validEntry = entries.find(
      (item) => item.url === 'https://rate.vn/smartphones/valid-date-phone'
    );
    assert.ok(validEntry);
    assert.ok(validEntry.lastModified instanceof Date);
    assert.equal(
      validEntry.lastModified.toISOString(),
      '2026-11-15T12:30:00.000Z'
    );

    const nonStringEntry = entries.find(
      (item) => item.url === 'https://rate.vn/smartphones/non-string-date-phone'
    );
    assert.ok(nonStringEntry);
    assert.equal(nonStringEntry.lastModified, undefined);

    const revokedDateEntry = entries.find(
      (item) => item.url === 'https://rate.vn/smartphones/revoked-date-phone'
    );
    assert.ok(revokedDateEntry);
    assert.equal(revokedDateEntry.lastModified, undefined);

    // staticEntries rejects Invalid Date, NaN Date, and revoked Proxy Date safely
    const hostileDates: SitemapLastModified = {
      latest: revokedDate as unknown as Date,
      byCategory: new Map<string, Date>([
        ['smartphones', new Date('invalid')],
        ['laptops', new Date(Number.NaN)],
        ['cameras', new Date('invalid')],
        ['monitors', revokedDate as unknown as Date],
        ['tvs', new Date('2026-11-15T00:00:00Z')],
      ]),
      bySlug: new Map<string, Date>(),
    };
    const statics = staticEntries(hostileDates, revokedDate as unknown as Date);
    const home = statics.find((item) => item.url === 'https://rate.vn/');
    const smartphones = statics.find(
      (item) => item.url === 'https://rate.vn/smartphones'
    );
    const merchants = statics.find(
      (item) => item.url === 'https://rate.vn/merchants'
    );
    const cameras = statics.find(
      (item) => item.url === 'https://rate.vn/cameras'
    );
    const monitors = statics.find(
      (item) => item.url === 'https://rate.vn/monitors'
    );
    const tvs = statics.find((item) => item.url === 'https://rate.vn/tvs');

    assert.ok(home);
    assert.equal(home.lastModified, undefined);
    assert.ok(smartphones);
    assert.equal(smartphones.lastModified, undefined);
    assert.ok(merchants);
    assert.equal(merchants.lastModified, undefined);
    assert.equal(
      cameras,
      undefined,
      'wave category with Invalid Date must not be emitted'
    );
    assert.equal(
      monitors,
      undefined,
      'wave category with revoked Proxy Date must not be emitted'
    );
    assert.ok(tvs);
    assert.ok(tvs.lastModified instanceof Date);
    assert.equal(tvs.lastModified.toISOString(), '2026-11-15T00:00:00.000Z');
  }

  // 5. buildSitemapVersusEntries count boundary hardening (-0, negative, -Infinity, NaN, +Infinity)
  {
    const pairProducts = [
      makeMasterProduct('alpha-phone', 'smartphones'),
      makeMasterProduct('beta-phone', 'smartphones'),
    ];
    for (const zeroCap of [-0, 0, -1, Number.NEGATIVE_INFINITY]) {
      assert.deepEqual(
        buildSitemapVersusEntries({
          products: pairProducts,
          categories: ['smartphones'],
          maxPairsPerCategory: zeroCap,
        }),
        []
      );
      assert.deepEqual(
        buildSitemapVersusEntries({
          products: pairProducts,
          categories: ['smartphones'],
          maxTotalVersusUrls: zeroCap,
        }),
        []
      );
    }

    for (const fallbackCap of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 2,
    ]) {
      const res = buildSitemapVersusEntries({
        products: pairProducts,
        categories: ['smartphones'],
        maxPairsPerCategory: fallbackCap,
        maxTotalVersusUrls: fallbackCap,
      });
      assert.equal(res.length, 1);
      assert.equal(
        res[0]?.url,
        'https://rate.vn/compare/alpha-phone-vs-beta-phone'
      );
    }
  }

  console.log('✅ sitemap runtime guards suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
