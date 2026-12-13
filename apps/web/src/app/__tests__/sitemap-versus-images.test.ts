import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { buildSitemapLastModified } from '@/lib/sitemap-lastmod';
import { VALID_LEADERBOARD_CATEGORIES } from '@/lib/leaderboard-engine';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import sitemap, {
  SITEMAP_MAX_TOTAL_URLS,
  SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY,
  SITEMAP_MAX_VERSUS_URLS,
  buildSitemapVersusEntries,
  sanitizeSitemapImageUrl,
} from '../sitemap';

function makeProduct(
  slug: string,
  categorySlug: CanonicalCategorySlug,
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

function assertXmlSafeHttpsRateImages(
  images: readonly string[] | undefined,
  label: string
): void {
  assert.ok(
    Array.isArray(images) && images.length > 0,
    `${label}: expected non-empty images`
  );
  for (const img of images) {
    assert.equal(
      /(?:[<>"'\\]|&(?!amp;))/.test(img),
      false,
      `${label}: image URL must be XML-safe without unescaped entities (${img})`
    );
    const parsed = new URL(img.replace(/&amp;/g, '&'));
    assert.equal(parsed.protocol, 'https:', `${label}: image must be HTTPS`);
    assert.equal(
      parsed.origin,
      'https://rate.vn',
      `${label}: image must be first-party`
    );
  }
}

async function main(): Promise<void> {
  // 1. Expanded versus budget constants and 25-pair per-category indexation
  {
    assert.equal(SITEMAP_MAX_TOTAL_URLS, 50_000);
    assert.equal(SITEMAP_MAX_VERSUS_URLS, 2_500);
    assert.equal(SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY, 25);

    // 8 distinct candidates yield C(8,2) = 28 >= 25 pairs, capped cleanly at 25.
    const eightPhones = Array.from({ length: 8 }, (_, idx) =>
      makeProduct(
        `flagship-phone-${String(idx + 1).padStart(2, '0')}`,
        'smartphones',
        {
          authentic_review_count: 100 - idx * 5,
          rating_score: 4.9 - idx * 0.05,
          user_rating_weighted: 4.9 - idx * 0.05,
          average_rating: 4.9 - idx * 0.05,
        }
      )
    );
    const twentyFiveFromEight = buildSitemapVersusEntries({
      products: eightPhones,
      categories: ['smartphones'],
    });
    assert.equal(
      twentyFiveFromEight.length,
      25,
      '8 candidates in one category must fill the expanded 25-pair per-category budget'
    );

    // 12 distinct candidates still cap at 25 per category and remain deterministic.
    const twelvePhones = Array.from({ length: 12 }, (_, idx) =>
      makeProduct(
        `pro-phone-${String(idx + 1).padStart(2, '0')}`,
        'smartphones',
        {
          authentic_review_count: 120 - idx * 5,
          rating_score: 4.9 - idx * 0.03,
          user_rating_weighted: 4.9 - idx * 0.03,
          average_rating: 4.9 - idx * 0.03,
        }
      )
    );
    const runA = buildSitemapVersusEntries({
      products: twelvePhones,
      categories: ['smartphones'],
    });
    const runB = buildSitemapVersusEntries({
      products: [...twelvePhones].reverse(),
      categories: ['smartphones'],
    });
    assert.equal(runA.length, 25);
    assert.deepEqual(
      runA,
      runB,
      'versus entries and images must be deterministic across input order'
    );

    // Zero /en/ or /cs/ prefixes and canonical sorted side slugs.
    const uniqueUrls = new Set<string>();
    for (const entry of runA) {
      const parsed = new URL(entry.url);
      assert.equal(parsed.pathname.startsWith('/compare/'), true);
      assert.equal(parsed.pathname.startsWith('/en/'), false);
      assert.equal(parsed.pathname.startsWith('/cs/'), false);
      uniqueUrls.add(entry.url.toLowerCase());
      const [sideA, sideB] = parsed.pathname
        .replace(/^\/compare\//, '')
        .split('-vs-');
      assert.ok(sideA && sideB && sideA.toLowerCase() < sideB.toLowerCase());
    }
    assert.equal(uniqueUrls.size, 25);

    // Multi-category total cap respects SITEMAP_MAX_VERSUS_URLS (2_500) and fair round-robin.
    const populatedCategories = VALID_LEADERBOARD_CATEGORIES.slice(0, 6);
    const multiCatProducts: MasterProduct[] = [];
    for (const cat of populatedCategories) {
      for (let i = 1; i <= 10; i += 1) {
        multiCatProducts.push(
          makeProduct(`${cat}-model-${String(i).padStart(2, '0')}`, cat, {
            authentic_review_count: 60 - i,
          })
        );
      }
    }
    const multiCatFull = buildSitemapVersusEntries({
      products: multiCatProducts,
      categories: populatedCategories,
    });
    assert.equal(
      multiCatFull.length,
      populatedCategories.length * 25,
      'each populated category must receive 25 pairs under the 2,500 global versus budget'
    );
    const tightGlobalCap = buildSitemapVersusEntries({
      products: multiCatProducts,
      categories: populatedCategories,
      maxTotalVersusUrls: 12,
    });
    assert.equal(tightGlobalCap.length, 12);
    for (const cat of populatedCategories) {
      const countForCat = tightGlobalCap.filter((e) =>
        new URL(e.url).pathname.includes(`${cat}-model-`)
      ).length;
      assert.equal(
        countForCat,
        2,
        `tight cap must round-robin 2 slots to ${cat}`
      );
    }
  }

  // 2. Versus image coverage: both sides, canonical order, dedup, single side, OG fallback, guards
  {
    const dates = buildSitemapLastModified([
      {
        slug: 'apple-iphone-16-128gb',
        categorySlug: 'smartphones',
        updatedAt: '2026-11-10T00:00:00Z',
      },
      {
        slug: 'beta-phone',
        categorySlug: 'smartphones',
        updatedAt: '2026-11-12T00:00:00Z',
      },
    ]);

    // 2a. Both candidates have distinct valid first-party HTTPS images, ordered canonically.
    // Give `beta-phone` strictly higher ranking signals than `apple-iphone-16-128gb`
    // so `popularPairs` emits `(beta-phone, apple-iphone-16-128gb)` and exercises the
    // `firstSlug === resolvedB.side` swap branch while still emitting [appleImage, betaImage].
    const betaTopRanked = makeProduct('beta-phone', 'smartphones', {
      thumbnail: 'https://rate.vn/img/beta.png?w=600&q=80',
      rating_score: 4.95,
      user_rating_weighted: 4.95,
      average_rating: 4.95,
      authentic_review_count: 200,
    });
    const appleLowerRanked = makeProduct(
      'apple-iphone-16-128gb',
      'smartphones',
      {
        rating_score: 4.2,
        user_rating_weighted: 4.2,
        average_rating: 4.2,
        authentic_review_count: 10,
      }
    );
    const bothForward = buildSitemapVersusEntries({
      products: [betaTopRanked, appleLowerRanked],
      categories: ['smartphones'],
      dates,
    });
    const bothReversed = buildSitemapVersusEntries({
      products: [appleLowerRanked, betaTopRanked],
      categories: ['smartphones'],
      dates,
    });
    assert.equal(bothForward.length, 1);
    assert.equal(
      bothForward[0]?.url,
      'https://rate.vn/compare/apple-iphone-16-128gb-vs-beta-phone'
    );
    assert.deepEqual(bothForward[0]?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg',
      'https://rate.vn/img/beta.png?w=600&amp;q=80',
    ]);
    assert.deepEqual(bothForward, bothReversed);
    assert.equal(
      bothForward[0]?.lastModified instanceof Date
        ? bothForward[0].lastModified.toISOString()
        : null,
      '2026-11-12T00:00:00.000Z'
    );

    // 2b. Identical candidate image URLs (including & vs &amp; query encoding) are deduplicated to 1 image.
    const dedupPair = buildSitemapVersusEntries({
      products: [
        makeProduct('alpha-dup', 'smartphones', {
          thumbnail: '/img/shared-card.png',
        }),
        makeProduct('beta-dup', 'smartphones', {
          images: ['https://rate.vn/img/shared-card.png'],
        }),
      ],
      categories: ['smartphones'],
    });
    assert.equal(dedupPair.length, 1);
    assert.deepEqual(dedupPair[0]?.images, [
      'https://rate.vn/img/shared-card.png',
    ]);

    const dedupQueryPair = buildSitemapVersusEntries({
      products: [
        makeProduct('alpha-qdup', 'smartphones', {
          thumbnail: '/img/shared.png?w=600&q=80',
        }),
        makeProduct('beta-qdup', 'smartphones', {
          images: ['https://rate.vn/img/shared.png?w=600&amp;q=80'],
        }),
      ],
      categories: ['smartphones'],
    });
    assert.equal(dedupQueryPair.length, 1);
    assert.deepEqual(dedupQueryPair[0]?.images, [
      'https://rate.vn/img/shared.png?w=600&amp;q=80',
    ]);

    // 2c. Only one candidate has a valid first-party HTTPS image (other is external CDN).
    const singleSide = buildSitemapVersusEntries({
      products: [
        makeProduct('alpha-ext', 'smartphones', {
          thumbnail: 'https://cdn2.fptshop.com.vn/unsafe/alpha.jpg',
          images: ['http://rate.vn/insecure.png', 'javascript:alert(1)'],
        }),
        makeProduct('beta-local', 'smartphones', {
          images: ['https://evil.example/x.png', '/img/beta-only.webp'],
        }),
      ],
      categories: ['smartphones'],
    });
    assert.equal(singleSide.length, 1);
    assert.deepEqual(singleSide[0]?.images, [
      'https://rate.vn/img/beta-only.webp',
    ]);

    // 2d. Neither candidate has a valid first-party image -> real first-party versus OG truth card.
    const ogFallback = buildSitemapVersusEntries({
      products: [
        makeProduct('highlands-coffee', 'chains', {
          thumbnail: 'https://cdn2.external.example/highlands.jpg',
        }),
        makeProduct('phuc-long', 'chains', {
          thumbnail: 'https://cdn2.external.example/phuclong.jpg',
        }),
      ],
      categories: ['chains'],
    });
    assert.equal(ogFallback.length, 1);
    assert.equal(
      ogFallback[0]?.url,
      'https://rate.vn/compare/highlands-coffee-vs-phuc-long'
    );
    assert.deepEqual(ogFallback[0]?.images, [
      'https://rate.vn/api/v1/rate/og?type=versus&amp;versus=highlands-coffee-vs-phuc-long&amp;locale=vi',
    ]);
    assertXmlSafeHttpsRateImages(ogFallback[0]?.images, 'versus OG fallback');

    // 2e. Overlong slug (>120 chars) is rejected as a versus candidate; a valid
    // versus slug whose OG truth card resolves to SHARE_IMAGE omits `images`.
    const overlongSlug = `overlong-phone-${'a'.repeat(115)}`;
    const overlongPair = buildSitemapVersusEntries({
      products: [
        makeProduct(overlongSlug, 'smartphones'),
        makeProduct('short-phone', 'smartphones'),
      ],
      categories: ['smartphones'],
    });
    assert.equal(overlongPair.length, 0);

    const shareImageFallbackPair = buildSitemapVersusEntries({
      products: [
        makeProduct('valid-zero-variant', 'smartphones'),
        makeProduct('short-phone', 'smartphones'),
      ],
      categories: ['smartphones'],
      itemSlugs: new Map([['valid-zero-variant', '000']]),
    });
    assert.equal(shareImageFallbackPair.length, 1);
    assert.equal(
      shareImageFallbackPair[0]?.url,
      'https://rate.vn/compare/000-vs-short-phone'
    );
    assert.equal(
      'images' in (shareImageFallbackPair[0] ?? {}),
      false,
      'versus pair without candidate images must omit generic SHARE_IMAGE fallback'
    );

    // 2f. Non-HTTPS baseUrl omits images completely (no http:// <image:loc>).
    const httpBasePair = buildSitemapVersusEntries({
      products: [
        makeProduct('alpha-http', 'smartphones', { thumbnail: '/img/a.png' }),
        makeProduct('beta-http', 'smartphones', { thumbnail: '/img/b.png' }),
      ],
      categories: ['smartphones'],
      baseUrl: 'http://localhost:3000',
    });
    assert.equal(httpBasePair.length, 1);
    assert.equal(
      'images' in (httpBasePair[0] ?? {}),
      false,
      'non-HTTPS baseUrl must never emit HTTP image URLs'
    );

    // 2g. Linked Item inherits sibling variant local image; unlinked row never bleeds by case.
    const itemModePair = buildSitemapVersusEntries({
      products: [
        makeProduct('apple-iphone-16-pro-max-512gb', 'smartphones'),
        makeProduct('galaxy-candidate-256gb', 'smartphones', {
          thumbnail: '/img/galaxy-256.png',
        }),
      ],
      categories: ['smartphones'],
      itemSlugs: new Map([
        ['apple-iphone-16-pro-max-512gb', 'Apple-iPhone-16-Pro-Max'],
        ['galaxy-candidate-256gb', 'Samsung-Galaxy-S25-Ultra'],
      ]),
      variantsByItemSlug: new Map([
        [
          'Apple-iPhone-16-Pro-Max',
          ['apple-iphone-16-pro-max-512gb', 'apple-iphone-16-pro-max-256gb'],
        ],
      ]),
    });
    assert.equal(itemModePair.length, 1);
    assert.equal(
      itemModePair[0]?.url,
      'https://rate.vn/compare/Apple-iPhone-16-Pro-Max-vs-Samsung-Galaxy-S25-Ultra'
    );
    assert.deepEqual(itemModePair[0]?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      'https://rate.vn/img/galaxy-256.png',
    ]);

    // Unlinked lowercase row must NOT inherit differently-cased Item image from another category.
    const noCaseBleed = buildSitemapVersusEntries({
      products: [
        makeProduct('unrelated-watch-foo', 'smartwatches', {
          thumbnail: '/img/watch-foo-secret.png',
        }),
        makeProduct('foo-cross-case', 'earbuds'),
        makeProduct('bar-earbud', 'earbuds', {
          thumbnail: '/img/bar-earbud.png',
        }),
      ],
      categories: ['earbuds'],
      itemSlugs: new Map([['unrelated-watch-foo', 'Foo-Cross-Case']]),
    });
    assert.equal(noCaseBleed.length, 1);
    assert.deepEqual(
      noCaseBleed[0]?.images,
      ['https://rate.vn/img/bar-earbud.png'],
      'unlinked lowercase slug must never inherit another Item image by case collision'
    );

    // Linked Item in one category must NOT bleed into a differently-cased linked Item in another category.
    const noLinkedCrossCategoryBleed = buildSitemapVersusEntries({
      products: [
        makeProduct('watch-variant-foo', 'smartwatches', {
          thumbnail: '/img/watch-linked-secret.png',
        }),
        makeProduct('earbud-variant-foo', 'earbuds'),
        makeProduct('earbud-variant-bar', 'earbuds', {
          thumbnail: '/img/earbud-bar.png',
        }),
      ],
      categories: ['smartwatches', 'earbuds'],
      itemSlugs: new Map([
        ['watch-variant-foo', 'Foo-Cross-Case'],
        ['earbud-variant-foo', 'foo-cross-case'],
        ['earbud-variant-bar', 'bar-earbud'],
      ]),
    });
    assert.equal(noLinkedCrossCategoryBleed.length, 1);
    assert.equal(
      noLinkedCrossCategoryBleed[0]?.url,
      'https://rate.vn/compare/bar-earbud-vs-foo-cross-case'
    );
    assert.deepEqual(
      noLinkedCrossCategoryBleed[0]?.images,
      ['https://rate.vn/img/earbud-bar.png'],
      'linked Item in another category must not bleed images across category boundaries'
    );

    // Multi-variant Item determinism: top-ranked variant lacks direct image; two lower-ranked
    // siblings carry distinct images. Both forward and reversed product order must pick the
    // higher-ranked sibling image deterministically.
    const multiVariantProducts = [
      makeProduct('item-alpha-top', 'smartphones', {
        rating_score: 4.95,
        user_rating_weighted: 4.95,
        average_rating: 4.95,
        authentic_review_count: 150,
      }),
      makeProduct('item-alpha-mid', 'smartphones', {
        thumbnail: '/img/alpha-mid-winner.png',
        rating_score: 4.8,
        user_rating_weighted: 4.8,
        average_rating: 4.8,
        authentic_review_count: 90,
      }),
      makeProduct('item-alpha-low', 'smartphones', {
        thumbnail: '/img/alpha-low-loser.png',
        rating_score: 4.3,
        user_rating_weighted: 4.3,
        average_rating: 4.3,
        authentic_review_count: 20,
      }),
      makeProduct('item-beta-main', 'smartphones', {
        thumbnail: '/img/beta-main.png',
        rating_score: 4.85,
        user_rating_weighted: 4.85,
        average_rating: 4.85,
        authentic_review_count: 120,
      }),
    ];
    const multiVariantItemSlugs = new Map([
      ['item-alpha-top', 'Alpha-Item'],
      ['item-alpha-mid', 'Alpha-Item'],
      ['item-alpha-low', 'Alpha-Item'],
      ['item-beta-main', 'Beta-Item'],
    ]);
    const mvForward = buildSitemapVersusEntries({
      products: multiVariantProducts,
      categories: ['smartphones'],
      itemSlugs: multiVariantItemSlugs,
    });
    const mvReversed = buildSitemapVersusEntries({
      products: [...multiVariantProducts].reverse(),
      categories: ['smartphones'],
      itemSlugs: multiVariantItemSlugs,
    });
    assert.equal(mvForward.length, 1);
    assert.deepEqual(mvForward[0]?.images, [
      'https://rate.vn/img/alpha-mid-winner.png',
      'https://rate.vn/img/beta-main.png',
    ]);
    assert.deepEqual(
      mvForward,
      mvReversed,
      'multi-variant sibling image fallback must be deterministic across input order'
    );

    // Hostile variantsByItemSlug / itemSlugs containers and post-escape URL length guard.
    const siblingHoleWatch = createHoleWatch();
    const sparseSiblings = new Array(50_000) as string[];
    sparseSiblings[10] = 'bad\uD800slug';
    sparseSiblings[20] = 'bad\u0007control';
    sparseSiblings[49_999] = 'apple-iphone-16-128gb';
    const sparseSiblingResult = buildSitemapVersusEntries({
      products: [
        makeProduct('hostile-a-512gb', 'smartphones'),
        makeProduct('hostile-b-256gb', 'smartphones', {
          thumbnail: '/img/hostile-b.png',
        }),
      ],
      categories: ['smartphones'],
      itemSlugs: new Map([
        ['hostile-a-512gb', 'Hostile-A'],
        ['hostile-b-256gb', 'Hostile-B'],
      ]),
      variantsByItemSlug: new Map([
        ['Hostile-A', siblingHoleWatch.track(sparseSiblings)],
      ]),
    });
    siblingHoleWatch.assertNoHoleScan();
    assert.equal(sparseSiblingResult.length, 1);
    assert.deepEqual(sparseSiblingResult[0]?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg',
      'https://rate.vn/img/hostile-b.png',
    ]);

    const { proxy: revokedMapProxy, revoke } = Proxy.revocable(
      new Map<string, readonly string[]>([
        ['Hostile-A', ['apple-iphone-16-128gb']],
      ]),
      {}
    );
    revoke();
    const fakeNonMap = {
      get: () => {
        throw new Error('non-Map get must not be called');
      },
    } as unknown as ReadonlyMap<string, readonly string[]>;
    const hostileMapEntries = buildSitemapVersusEntries({
      products: [
        makeProduct('hostile-proxy-a', 'smartphones'),
        makeProduct('hostile-proxy-b', 'smartphones', {
          thumbnail: '/img/hostile-proxy-b.png',
        }),
      ],
      categories: ['smartphones'],
      itemSlugs: fakeNonMap as unknown as ReadonlyMap<string, string>,
      variantsByItemSlug: revokedMapProxy,
    });
    assert.equal(hostileMapEntries.length, 1);
    assert.deepEqual(hostileMapEntries[0]?.images, [
      'https://rate.vn/img/hostile-proxy-b.png',
    ]);

    // Post-XML-escaping URL length check (> 2048 chars after & -> &amp; expansion is rejected).
    const preEscapeUnderLimit = `https://rate.vn/img/x.png?${Array.from(
      { length: 270 },
      (_, idx) => `k${idx}=1`
    ).join('&')}`;
    assert.ok(
      preEscapeUnderLimit.length <= 2048,
      'pre-escape test URL must fit within 2048 chars'
    );
    assert.ok(
      preEscapeUnderLimit.replace(/&/g, '&amp;').length > 2048,
      'post-escape test URL must exceed 2048 chars'
    );
    assert.equal(
      sanitizeSitemapImageUrl(preEscapeUnderLimit, 'https://rate.vn'),
      null,
      'sanitizeSitemapImageUrl must reject URLs exceeding 2048 chars after XML escaping'
    );

    // 2h. Sparse images array + prototype pollution safety in buildSitemapVersusEntries.
    const holeWatch = createHoleWatch();
    const sparseImgArr = new Array(100_000) as string[];
    sparseImgArr[99_999] = '/img/sparse-versus.png';
    const savedThumbDesc = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'thumbnail'
    );
    const savedImagesDesc = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'images'
    );
    let sparseResult: ReturnType<typeof buildSitemapVersusEntries>;
    try {
      Object.defineProperty(Object.prototype, 'thumbnail', {
        configurable: true,
        writable: true,
        enumerable: true,
        value: '/img/polluted-versus-thumb.png',
      });
      Object.defineProperty(Object.prototype, 'images', {
        configurable: true,
        writable: true,
        enumerable: true,
        value: ['/img/polluted-versus-img.png'],
      });
      sparseResult = buildSitemapVersusEntries({
        products: [
          makeProduct('sparse-a', 'smartphones', {
            images: holeWatch.track(sparseImgArr),
          }),
          makeProduct('sparse-b', 'smartphones', {
            images: [],
          }),
        ],
        categories: ['smartphones'],
      });
    } finally {
      if (savedThumbDesc) {
        Object.defineProperty(Object.prototype, 'thumbnail', savedThumbDesc);
      } else {
        delete (Object.prototype as Record<string, unknown>).thumbnail;
      }
      if (savedImagesDesc) {
        Object.defineProperty(Object.prototype, 'images', savedImagesDesc);
      } else {
        delete (Object.prototype as Record<string, unknown>).images;
      }
    }
    holeWatch.assertNoHoleScan();
    assert.equal(sparseResult.length, 1);
    assert.deepEqual(
      sparseResult[0]?.images,
      ['https://rate.vn/img/sparse-versus.png'],
      'sparse candidate images must work without hole scanning or prototype pollution'
    );
  }

  // 3. End-to-end sitemap(): merchant image validation, versus images, and priority order
  const prevFetch = globalThis.fetch;
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevItemModel = process.env.RATE_ITEM_MODEL;

  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
    delete process.env.RATE_ITEM_MODEL;
    const { resetRateClientForTests } = await import('../../lib/rate-api');
    resetRateClientForTests();

    const CAT_SMARTPHONES = 'aaaaaaaa-0000-4000-8000-000000000001';
    const e2eProducts = [
      makeProduct('apple-iphone-16-128gb', 'smartphones', {
        id: 'mp-1',
        category_id: CAT_SMARTPHONES,
        updated_at: '2026-11-10T00:00:00Z',
      }),
      makeProduct('samsung-galaxy-s25-ultra', 'smartphones', {
        id: 'mp-2',
        category_id: CAT_SMARTPHONES,
        thumbnail: '/img/s25-ultra.png',
        updated_at: '2026-11-11T00:00:00Z',
      }),
      makeProduct('xiaomi-15-pro', 'smartphones', {
        id: 'mp-3',
        category_id: CAT_SMARTPHONES,
        thumbnail: 'https://cdn2.external.example/xiaomi.jpg',
        updated_at: '2026-11-12T00:00:00Z',
      }),
    ];

    // Mock rows inject optional merchant image fields to exercise the defensive
    // sitemap.ts validation contract; `merchant-no-logo` mirrors the current
    // production `getSitemapRows()` projection (`{ id, updated_at }`).
    const e2eMerchants = [
      {
        id: 'merchant-top-logo',
        updated_at: '2026-11-01T00:00:00Z',
        logo_url: '/img/merchants/cellphones.png',
      },
      {
        id: 'merchant-top-avatar',
        updated_at: '2026-11-02T00:00:00Z',
        avatar_url: 'https://rate.vn/img/merchants/tgdd.png?w=120&q=80',
      },
      {
        id: 'merchant-meta-fallback',
        updated_at: '2026-11-03T00:00:00Z',
        logo_url: 'https://evil.example/spoof.png',
        metadata: {
          avatar_url: '/img/merchants/fpt-safe.png',
        },
      },
      {
        id: 'merchant-unsafe-only',
        updated_at: '2026-11-04T00:00:00Z',
        logo_url: 'http://rate.vn/insecure.png',
        avatar_url: 'javascript:alert(1)',
        image_url: 'https://rate.vn/img/\uD800.png',
        metadata: {
          logo_url: 'https://evil.example/logo.png',
          logo: '/img/../secret.png',
        },
      },
      {
        id: 'merchant-hostile-urls',
        updated_at: '2026-11-05T00:00:00Z',
        logo_url: '//rate.vn/protocol-relative.png',
        avatar_url: 'https://user:pass@rate.vn/userinfo.png',
        image_url: 'https://rate.vn:8443/custom-port.png',
        metadata: {
          logo_url: 'https://rate.vn/img/nul\u0000byte.png',
          avatar_url: 'https://rate.vn/img/crlf\r\n.png',
          image_url: 'https://rate.vn/img/zwsp\u200B.png',
        },
      },
      {
        id: 'merchant-no-logo',
        updated_at: null,
      },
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
      if (url.pathname === '/rest/v1/merchants') {
        return json(e2eMerchants);
      }
      if (url.pathname === '/rest/v1/items') {
        return json([]);
      }
      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        return json(e2eProducts);
      }
      if (url.pathname === '/rest/v1/master_products') {
        if (query.includes('select=slug,item_id')) {
          return json([]);
        }
        return json(
          e2eProducts.map((p) => ({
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

    const pollutedMerchantKeys: Array<[string, unknown]> = [
      ['logo_url', '/img/polluted-merchant-logo.png'],
      ['avatar_url', '/img/polluted-merchant-avatar.png'],
      ['image_url', '/img/polluted-merchant-image.png'],
      ['metadata', { logo_url: '/img/polluted-merchant-meta.png' }],
      ['logo', '/img/polluted-meta-logo.png'],
      ['avatar', '/img/polluted-meta-avatar.png'],
      ['image', '/img/polluted-meta-image.png'],
    ];
    const savedMerchantDescs = new Map<string, PropertyDescriptor | undefined>(
      pollutedMerchantKeys.map(([key]) => [
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key),
      ])
    );
    let entries: Awaited<ReturnType<typeof sitemap>>;
    try {
      for (const [key, value] of pollutedMerchantKeys) {
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          writable: true,
          enumerable: true,
          value,
        });
      }
      entries = await sitemap();
    } finally {
      for (const [key] of pollutedMerchantKeys) {
        const desc = savedMerchantDescs.get(key);
        if (desc) {
          Object.defineProperty(Object.prototype, key, desc);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }

    const byPath = new Map(entries.map((e) => [new URL(e.url).pathname, e]));

    // Merchant image checks
    const topLogoEntry = byPath.get('/merchants/merchant-top-logo');
    assert.deepEqual(topLogoEntry?.images, [
      'https://rate.vn/img/merchants/cellphones.png',
    ]);
    assert.equal(
      topLogoEntry?.lastModified instanceof Date
        ? topLogoEntry.lastModified.toISOString()
        : null,
      '2026-11-01T00:00:00.000Z'
    );

    const topAvatarEntry = byPath.get('/merchants/merchant-top-avatar');
    assert.deepEqual(topAvatarEntry?.images, [
      'https://rate.vn/img/merchants/tgdd.png?w=120&amp;q=80',
    ]);

    const metaFallbackEntry = byPath.get('/merchants/merchant-meta-fallback');
    assert.deepEqual(metaFallbackEntry?.images, [
      'https://rate.vn/img/merchants/fpt-safe.png',
    ]);

    const unsafeOnlyEntry = byPath.get('/merchants/merchant-unsafe-only');
    assert.ok(
      unsafeOnlyEntry,
      'unsafe-logo merchant must still emit its canonical URL'
    );
    assert.equal(
      'images' in unsafeOnlyEntry,
      false,
      'merchant with only unsafe/external logo URLs must omit images'
    );

    const hostileUrlsEntry = byPath.get('/merchants/merchant-hostile-urls');
    assert.ok(
      hostileUrlsEntry,
      'hostile-URL merchant must still emit its canonical URL'
    );
    assert.equal(
      'images' in hostileUrlsEntry,
      false,
      'merchant with protocol-relative, userinfo, custom-port, or control-char URLs must omit images'
    );

    const noLogoEntry = byPath.get('/merchants/merchant-no-logo');
    assert.ok(noLogoEntry);
    assert.equal(
      'images' in noLogoEntry,
      false,
      'merchant without logo must omit images and ignore polluted Object.prototype'
    );
    assert.equal(
      noLogoEntry.lastModified,
      undefined,
      'merchant with null updated_at must omit lastModified (never new Date())'
    );

    // Versus image checks inside full sitemap()
    const iphoneVsS25 = byPath.get(
      '/compare/apple-iphone-16-128gb-vs-samsung-galaxy-s25-ultra'
    );
    assert.deepEqual(iphoneVsS25?.images, [
      'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg',
      'https://rate.vn/img/s25-ultra.png',
    ]);

    const s25VsXiaomi = byPath.get(
      '/compare/samsung-galaxy-s25-ultra-vs-xiaomi-15-pro'
    );
    assert.deepEqual(s25VsXiaomi?.images, [
      'https://rate.vn/img/s25-ultra.png',
    ]);

    // Budget precedence: static, merchants, products appear strictly before versus pairs.
    const lastMerchantIdx = entries.reduce(
      (acc, e, idx) =>
        new URL(e.url).pathname.startsWith('/merchants/') ? idx : acc,
      -1
    );
    const lastProductIdx = entries.reduce(
      (acc, e, idx) =>
        new URL(e.url).pathname.startsWith('/smartphones/') ? idx : acc,
      -1
    );
    const firstVersusIdx = entries.findIndex((e) =>
      new URL(e.url).pathname.startsWith('/compare/')
    );
    assert.ok(lastMerchantIdx >= 0 && lastProductIdx > lastMerchantIdx);
    assert.ok(
      firstVersusIdx > lastProductIdx,
      'versus entries must appear strictly after static, merchant, and product entries'
    );

    // Global invariants across every emitted sitemap entry
    assert.ok(entries.length <= SITEMAP_MAX_TOTAL_URLS);
    for (const entry of entries) {
      const parsed = new URL(entry.url);
      assert.equal(parsed.pathname.startsWith('/en/'), false);
      assert.equal(parsed.pathname.startsWith('/cs/'), false);
      if (entry.images) {
        assertXmlSafeHttpsRateImages(entry.images, parsed.pathname);
      }
    }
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
    const { resetRateClientForTests } = await import('../../lib/rate-api');
    resetRateClientForTests();
  }

  console.log(
    '✅ Sitemap versus expansion & merchant/versus images suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
