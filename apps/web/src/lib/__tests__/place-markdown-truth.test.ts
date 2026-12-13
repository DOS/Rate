import assert from 'node:assert/strict';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { renderProductMarkdown } from '@/lib/markdown-view';
import type {
  ItemRelationsJsonLdInput,
  PlaceDetail,
} from '@/lib/place-details';
import type {
  CanonicalCategorySlug,
  MasterProduct,
  MerchantOffer,
} from '@/lib/rate-api';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const TEN_SCALE_RE = /\/10\b/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s)]+/g;

const ALL_TWELVE_PLACE_CATEGORIES: readonly CanonicalCategorySlug[] = [
  'cafes',
  'restaurants',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'hospitals-clinics',
  'schools',
  'bank-branches',
  'real-estate-projects',
];

function makePlaceProduct(
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: 'place-master-1',
    slug: 'highlands-coffee-le-loi-q1',
    name: 'Highlands Coffee Le Loi',
    brand: 'Highlands Coffee',
    category_id: 'cat-cafes',
    category_slug: 'cafes',
    entity_type: 'place',
    min_price: 45_000,
    max_price: 85_000,
    average_rating: 4.3,
    user_rating_weighted: 4.3,
    total_reviews: 128,
    authentic_review_count: 112,
    expert_rating: 8.2,
    merchant_count: 0,
    thumbnail_url: null,
    key_specs: null,
    specifications: {
      custom_fields: {
        cafe_style: 'chain_coffee',
        has_wifi: true,
        has_power_outlets: true,
        amenities: ['air_conditioning', 'outdoor_seating'],
      },
    },
    criteria_scores: null,
    ...overrides,
  } as unknown as MasterProduct;
}

function makePlaceDetail(overrides: Partial<PlaceDetail> = {}): PlaceDetail {
  return {
    master_id: 'place-master-1',
    place_key: 'highlands-coffee-le-loi-q1',
    branch_group_key: 'highlands-coffee',
    address: '123 Le Loi, Ben Thanh Ward',
    province_code: 'hcm',
    district_code: 'q1',
    geo_lat: 10.772109,
    geo_lng: 106.698278,
    geohash7: 'w3gv420',
    price_min: 45_000,
    price_max: 85_000,
    price_tier: '$$',
    price_unit: 'vnd_per_person',
    opening_hours: '07:00 - 22:00',
    phone: '+84 28 3823 6688',
    website: 'https://www.highlandscoffee.com.vn/',
    cuisine: null,
    star_rating: null,
    overture_confidence: 0.95,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function assertCleanTruthCard(md: string, label: string): void {
  assert.equal(
    LONE_SURROGATE_RE.test(md),
    false,
    `${label}: must not contain lone UTF-16 surrogates`
  );
  assert.equal(
    md.includes('\u2014') || md.includes('\u2013'),
    false,
    `${label}: must not contain em-dash or en-dash`
  );
  assert.equal(
    TEN_SCALE_RE.test(md.replace(URL_IN_TEXT_RE, '')),
    false,
    `${label}: must strictly use 5-star scale (zero /10)`
  );
  assert.equal(
    /https:\/\/rate\.vn\/(?:vi|en|cs)(?:\/|$)/.test(md),
    false,
    `${label}: canonical URLs must stay cookie-only (no locale prefix)`
  );
  assert.ok(md.endsWith('\n'), `${label}: must end with trailing newline`);
}

function main(): void {
  // 1. Every one of the 12 Place categories renders authentic Place Truth Card
  //    without retail-only Brand: N/A, Sale State, or empty Price Truth & Verified Offers
  for (const categorySlug of ALL_TWELVE_PLACE_CATEGORIES) {
    const product = makePlaceProduct({
      id: `place-${categorySlug}`,
      slug: `sample-${categorySlug}-q1`,
      name: `Sample ${categorySlug} Venue`,
      brand: null as unknown as string,
      specifications:
        categorySlug === 'bank-branches'
          ? {
              category_slug: categorySlug,
              custom_fields: {
                atm_24_7: true,
                cdm_deposit: true,
                open_saturday: true,
                has_parking: true,
              },
            }
          : {
              category_slug: categorySlug,
              custom_fields: {
                has_wifi: true,
              },
            },
    });
    const placeDetail = makePlaceDetail({
      master_id: `place-${categorySlug}`,
      cuisine: categorySlug === 'restaurants' ? 'Vietnamese Pho' : null,
      star_rating: categorySlug === 'hotels' ? 5 : null,
    });

    const md = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product,
      categorySlug,
      offers: [],
      placeDetail,
    });

    assertCleanTruthCard(md, `place category ${categorySlug}`);
    assert.ok(
      md.includes(
        `Canonical URL: https://rate.vn/${categorySlug}/sample-${categorySlug}-q1`
      ),
      `${categorySlug}: canonical URL must match category and slug`
    );
    assert.ok(
      md.includes('Place Type: '),
      `${categorySlug}: must emit Place Type header`
    );
    assert.ok(
      md.includes('## Location & Local Business Truth'),
      `${categorySlug}: must emit Location & Local Business Truth section`
    );
    assert.ok(
      md.includes('- Street Address: 123 Le Loi, Ben Thanh Ward'),
      `${categorySlug}: must include street address`
    );
    assert.ok(
      md.includes('- District: District 1'),
      `${categorySlug}: must include formatted district`
    );
    assert.ok(
      md.includes('- City / Province: Ho Chi Minh City'),
      `${categorySlug}: must include formatted province`
    );
    assert.ok(
      md.includes('- Phone: +84 28 3823 6688'),
      `${categorySlug}: must include phone`
    );
    assert.ok(
      md.includes('- Website: https://www.highlandscoffee.com.vn/'),
      `${categorySlug}: must include website`
    );
    assert.ok(
      md.includes('- Opening Hours: 07:00 - 22:00'),
      `${categorySlug}: must include opening hours`
    );
    assert.ok(
      md.includes('- Price Tier: $$'),
      `${categorySlug}: must include price tier`
    );
    assert.ok(
      md.includes('- Reference Price Range: '),
      `${categorySlug}: must include reference price range`
    );
    assert.equal(
      md.includes('Brand: N/A'),
      false,
      `${categorySlug}: must never emit retail Brand: N/A`
    );
    assert.equal(
      md.includes('Sale State:'),
      false,
      `${categorySlug}: must not emit retail Sale State`
    );
    assert.equal(
      md.includes('## Price Truth & Verified Offers'),
      false,
      `${categorySlug}: must omit empty retail Price Truth & Verified Offers`
    );
    if (categorySlug === 'restaurants') {
      assert.ok(md.includes('- Cuisine: Vietnamese Pho'));
    }
    if (categorySlug === 'hotels') {
      assert.ok(
        md.includes('- Official Classification: ★ 5.0/5'),
        'hotel star classification must render on strict 5-star scale'
      );
    }
  }

  // 2. District q1-q12 guard and 'vn' province guard across locales
  {
    const invalidDistrictCodes = [
      'q0',
      'q13',
      'q43',
      'quan-0',
      'quan-99',
      'q01',
    ];
    for (const badCode of invalidDistrictCodes) {
      const md = renderProductMarkdown({
        locale: 'vi',
        observedAt: '2026-12-13T00:00:00Z',
        product: makePlaceProduct({ brand: null as unknown as string }),
        categorySlug: 'cafes',
        offers: [],
        placeDetail: makePlaceDetail({
          district_code: badCode,
          province_code: 'vn',
        }),
      });
      assertCleanTruthCard(md, `invalid district ${badCode}`);
      assert.equal(
        md.includes('- District:'),
        false,
        `invalid district_code ${badCode} must be omitted cleanly`
      );
      assert.equal(
        md.includes('- City / Province:'),
        false,
        'non-province code vn must be omitted cleanly'
      );
    }

    const viMd = renderProductMarkdown({
      locale: 'vi',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({ brand: 'Independent' }),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: makePlaceDetail({
        district_code: 'quan-7',
        province_code: 'hcm',
      }),
    });
    assertCleanTruthCard(viMd, 'vi place localization');
    assert.ok(viMd.includes('- Brand: Độc lập'));
    assert.ok(viMd.includes('- District: Quận 7'));
    assert.ok(viMd.includes('- City / Province: TP. Hồ Chí Minh'));

    const csMd = renderProductMarkdown({
      locale: 'cs',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({ brand: 'Independent' }),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: makePlaceDetail({
        district_code: 'q12',
        province_code: 'hcm',
      }),
    });
    assertCleanTruthCard(csMd, 'cs place localization');
    assert.ok(csMd.includes('- Brand: Nezávislé'));
    assert.ok(csMd.includes('- District: Obvod 12'));
  }

  // 3. Chain & Real Estate relations (deduplicated, self-reference filtered, no duplicate Brand)
  {
    const chainRelations: ItemRelationsJsonLdInput = {
      forward: [
        {
          relation_type: 'part_of_chain',
          item: {
            id: 'chain-1',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            category_slug: 'chains',
          },
        },
        // Duplicate relation must be deduplicated
        {
          relation_type: 'part_of_chain',
          item: {
            id: 'chain-1',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            category_slug: 'chains',
          },
        },
        // Self-reference must be filtered out
        {
          relation_type: 'part_of_chain',
          item: {
            id: 'place-master-1',
            slug: 'highlands-coffee-le-loi-q1',
            name: 'Highlands Coffee Le Loi',
            category_slug: 'cafes',
          },
        },
      ],
      reverse: [],
    } as unknown as ItemRelationsJsonLdInput;

    const md = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({ brand: 'Highlands Coffee' }),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: makePlaceDetail(),
      itemRelations: chainRelations,
    });
    assertCleanTruthCard(md, 'chain relations');
    const expectedChainLink =
      '[Highlands Coffee](https://rate.vn/chains/highlands-coffee)';
    const chainLine = md
      .split('\n')
      .find((line) => line.startsWith('- Chain:'));
    assert.ok(chainLine, 'part_of_chain must render a - Chain: line');
    assert.equal(
      chainLine.split(expectedChainLink).length - 1,
      1,
      'duplicate chain relations must render the canonical chain link exactly once'
    );
    assert.equal(
      md.includes('- Brand: Highlands Coffee'),
      false,
      'must not duplicate Brand when identical Chain relation is emitted'
    );
    assert.equal(
      chainLine.includes('https://rate.vn/cafes/highlands-coffee-le-loi-q1'),
      false,
      'self-reference destination must be excluded from Chain line'
    );

    const reRelations: ItemRelationsJsonLdInput = {
      forward: [
        {
          relation_type: 'developed_by',
          item: {
            id: 'dev-1',
            slug: 'vinhomes',
            name: 'Vinhomes',
            category_slug: 'real-estate-developers',
          },
        },
        {
          relation_type: 'built_by',
          item: {
            id: 'con-1',
            slug: 'coteccons',
            name: 'Coteccons',
            category_slug: 'real-estate-contractors',
          },
        },
        {
          relation_type: 'managed_by',
          item: {
            id: 'ops-1',
            slug: 'savills-vietnam',
            name: 'Savills Vietnam',
            category_slug: 'property-management',
          },
        },
      ],
      reverse: [],
    } as unknown as ItemRelationsJsonLdInput;

    const reMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        slug: 'vinhomes-grand-park',
        name: 'Vinhomes Grand Park',
        brand: null as unknown as string,
        specifications: { category_slug: 'real-estate-projects' },
      }),
      categorySlug: 'real-estate-projects',
      offers: [],
      placeDetail: makePlaceDetail({ district_code: 'thu-duc' }),
      itemRelations: reRelations,
    });
    assertCleanTruthCard(reMd, 'real estate relations');
    assert.ok(
      reMd.includes(
        '- Developer: [Vinhomes](https://rate.vn/real-estate-developers/vinhomes)'
      )
    );
    assert.ok(
      reMd.includes(
        '- Builder: [Coteccons](https://rate.vn/real-estate-contractors/coteccons)'
      )
    );
    assert.ok(
      reMd.includes(
        '- Operator: [Savills Vietnam](https://rate.vn/property-management/savills-vietnam)'
      )
    );
  }

  // 4. Sparse place omits absent fields cleanly (no empty Location section, no fabricated fields)
  {
    const sparsePlace = makePlaceProduct({
      brand: null as unknown as string,
      min_price: undefined,
      max_price: undefined,
      specifications: undefined,
      key_specs: undefined,
    });
    const md = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: sparsePlace,
      categorySlug: 'cafes',
      offers: [],
      placeDetail: null,
    });
    assertCleanTruthCard(md, 'sparse place');
    assert.equal(
      md.includes('## Location & Local Business Truth'),
      false,
      'sparse place with zero location facts must omit empty Location section'
    );
    assert.equal(md.includes('Brand: N/A'), false);
    assert.equal(md.includes('## Price Truth & Verified Offers'), false);
    assert.ok(md.includes('## Ratings (5-Star Scale)'));
  }

  // 5. Retail product output remains intact (Brand, Sale State, Price Truth & Verified Offers)
  {
    const smartphone = makePlaceProduct({
      id: 'phone-1',
      slug: 'iphone-16-pro-max',
      name: 'iPhone 16 Pro Max',
      brand: 'Apple',
      entity_type: 'product',
      min_price: 31_990_000,
      max_price: 34_990_000,
      specifications: { category_slug: 'smartphones' },
    });
    const offer: MerchantOffer = {
      id: 'offer-1',
      master_product_id: 'phone-1',
      platform: 'shopee',
      price_current: 31_990_000,
      currency: 'VND',
      is_active: true,
      in_stock: true,
      rating_star: 4.9,
      merchant: {
        id: 'm-1',
        name: 'Apple Flagship Store',
        is_official: true,
        rating_star: 4.9,
      },
    } as unknown as MerchantOffer;

    const md = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: smartphone,
      categorySlug: 'smartphones',
      offers: [offer],
    });
    assertCleanTruthCard(md, 'retail smartphone regression guard');
    assert.ok(md.includes('Brand: Apple'));
    assert.ok(md.includes('Sale State: '));
    assert.ok(md.includes('## Price Truth & Verified Offers'));
    assert.ok(md.includes('| shopee | Apple Flagship Store | Yes |'));
    assert.equal(md.includes('## Location & Local Business Truth'), false);
    assert.equal(md.includes('Place Type:'), false);
  }

  // 6. Hostile inputs: Markdown injection, unsafe URLs, prototype pollution,
  //    throwing getters, revoked Proxy, and sparse arrays
  {
    const hostileDetail = {
      master_id: 'place-hostile',
      address:
        '[Click me](javascript:alert(1)) | # Injected \u2014 \uD800\u202E\u200B\n<script>',
      province_code: 'hcm',
      district_code: 'q43',
      geo_lat: 999,
      geo_lng: -999,
      price_min: -500,
      price_max: Number.NaN,
      price_tier: '$$$$$',
      opening_hours: '08:00\u201422:00 `evil` *star*',
      phone: 'javascript:alert(1)',
      website: 'https://169.254.169.254/latest/meta-data',
      cuisine: 'Pho\u0000Soup',
      star_rating: 10,
      branch_group_key: null,
    } as unknown as PlaceDetail;

    const holeWatch = createHoleWatch();
    const sparseOffers = new Array(50_000) as MerchantOffer[];
    const sparseRelations = new Array(50_000) as unknown[];
    sparseRelations[49_999] = {
      relation_type: 'part_of_chain',
      item: {
        slug: '../evil',
        name: '[Bad Chain](https://evil.example) \u2014 \uD800',
        category_slug: 'chains',
      },
    };

    const throwingSpecs = Object.defineProperty({}, 'custom_fields', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const throwingKeySpecs = Object.defineProperty({}, 'cpu', {
      enumerable: true,
      get() {
        throw new Error('hostile key_specs getter');
      },
    });

    const hostileProduct = makePlaceProduct({
      brand: 'N/A',
      min_price: undefined,
      max_price: undefined,
      specifications:
        throwingSpecs as unknown as MasterProduct['specifications'],
      key_specs: throwingKeySpecs as unknown as MasterProduct['key_specs'],
    });

    const md = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: hostileProduct,
      categorySlug: 'restaurants',
      offers: holeWatch.track(sparseOffers),
      placeDetail: hostileDetail,
      itemRelations: holeWatch.track(
        sparseRelations
      ) as unknown as ItemRelationsJsonLdInput,
    });

    holeWatch.assertNoHoleScan();
    assertCleanTruthCard(md, 'hostile inputs');
    assert.ok(
      md.includes('\\[Click me\\]\\(javascript:alert\\(1\\)\\)'),
      'Markdown link syntax in street address must be escaped'
    );
    assert.equal(
      md.includes('- Website:'),
      false,
      'link-local metadata website URL must be rejected'
    );
    assert.equal(
      md.includes('- Phone:'),
      false,
      'non-phone script string must be rejected'
    );
    assert.equal(
      md.includes('- Coordinates:'),
      false,
      'out-of-range coordinates must be rejected'
    );
    assert.equal(
      md.includes('- Official Classification:'),
      false,
      'out-of-range star_rating (10) must be rejected'
    );
    assert.equal(
      md.includes('- Price Tier:'),
      false,
      'invalid price_tier must be rejected'
    );
    assert.equal(
      md.includes('- District:'),
      false,
      'invalid q43 district must be rejected'
    );
    assert.equal(
      md.includes('https://rate.vn/chains/..'),
      false,
      'path traversal relation slug must not produce a link'
    );
    assert.ok(
      md.includes('\\[Bad Chain\\]\\(https://evil.example\\)'),
      'escaped plain text relation name renders safely without link when slug is invalid'
    );

    // Revoked proxy for placeDetail & itemRelations, null-prototype / non-string slug,
    // Bidi/format stripping, hostile website metachars, and variant lone surrogate guard
    assert.equal(
      /[\u202E\u200B]/u.test(md),
      false,
      'Bidi/format chars must be stripped from rendered Markdown'
    );

    const { proxy: revokedDetail, revoke: revokeDetail } = Proxy.revocable(
      {},
      {}
    );
    revokeDetail();
    const { proxy: revokedRelations, revoke: revokeRelations } =
      Proxy.revocable([], {});
    revokeRelations();
    const nullProtoVal = Object.create(null);
    const revokedMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        slug: null as unknown as string,
        brand: nullProtoVal as unknown as string,
        specifications: undefined,
      }),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: revokedDetail as unknown as PlaceDetail,
      itemRelations: revokedRelations as unknown as ItemRelationsJsonLdInput,
      variants: [
        { slug: 'bad-\uD800-slug', label: 'Bad Surrogate Variant' },
        { slug: '../traversal', label: 'Traversal Variant' },
        { slug: 'safe-variant', label: 'Safe Variant', minPrice: 55_000 },
      ],
    });
    assertCleanTruthCard(revokedMd, 'revoked proxies and hostile variants');
    assert.ok(revokedMd.includes('Safe Variant'));
    assert.equal(revokedMd.includes('Bad Surrogate Variant'), false);
    assert.equal(revokedMd.includes('Traversal Variant'), false);

    // Unsafe website URLs with Markdown metachars or non-global IPv4 are omitted
    for (const badSite of [
      'https://example.com/?a=`code`',
      'https://example.com/?a=|pipe|',
      'https://100.64.0.1/cafe',
      'https://0.1.2.3/cafe',
      'https://198.18.0.1/cafe',
    ]) {
      const siteMd = renderProductMarkdown({
        locale: 'en',
        observedAt: '2026-12-13T00:00:00Z',
        product: makePlaceProduct({ brand: null as unknown as string }),
        categorySlug: 'cafes',
        offers: [],
        placeDetail: makePlaceDetail({ website: badSite }),
      });
      assert.equal(
        siteMd.includes('- Website:'),
        false,
        `hostile website ${badSite} must be omitted`
      );
    }
  }

  // 7. Edge cases: coordinates + -0, Independent brand suppression with Chain,
  //    bank-branches default target category, ?v= self-reference filter, caps,
  //    custom-field dedupe, active offers on place, and Object.prototype pollution
  {
    // Valid coordinates & -0 normalization
    const coordMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({ brand: 'Independent' }),
      categorySlug: 'cafes',
      canonicalPath: '/cafes/highlands-coffee-le-loi-q1?v=branch-a',
      offers: [],
      placeDetail: makePlaceDetail({ geo_lat: -0, geo_lng: 106.698278 }),
      itemRelations: {
        forward: [
          // Lone-surrogate-only name must NOT consume relation cap or suppress brand
          {
            relation_type: 'part_of_chain',
            item: {
              slug: 'ghost-chain',
              name: '\uD800',
              category_slug: 'chains',
            },
          },
          // Self-reference even when canonicalPath has ?v= query must be excluded
          {
            relation_type: 'part_of_chain',
            item: {
              slug: 'highlands-coffee-le-loi-q1',
              name: 'Highlands Self',
              category_slug: 'cafes',
            },
          },
          {
            relation_type: 'part_of_chain',
            item: {
              slug: 'highlands-coffee',
              name: 'Highlands Coffee\uD800',
              category_slug: 'chains',
            },
          },
        ],
        reverse: [],
      } as unknown as ItemRelationsJsonLdInput,
    });
    assertCleanTruthCard(coordMd, 'coords + independent suppression');
    assert.ok(
      coordMd.includes(
        '- Coordinates: 0.000000, 106.698278 ([Map](https://www.openstreetmap.org/?mlat=0.000000&mlon=106.698278#map=17/0.000000/106.698278))'
      )
    );
    assert.ok(
      coordMd.includes(
        '- Chain: [Highlands Coffee](https://rate.vn/chains/highlands-coffee)'
      )
    );
    assert.equal(
      coordMd.includes('- Brand: Independent'),
      false,
      'Independent brand default must be suppressed when part_of_chain is present'
    );
    assert.equal(
      coordMd.includes('Highlands Self'),
      false,
      'self-reference must be filtered even when canonicalPath carries ?v= query'
    );

    // bank-branches part_of_chain without item.category_slug defaults to /banks/<slug>
    const bankMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        slug: 'vietcombank-le-loi',
        name: 'Vietcombank Le Loi',
        brand: null as unknown as string,
      }),
      categorySlug: 'bank-branches',
      offers: [],
      placeDetail: makePlaceDetail(),
      itemRelations: [
        {
          relation_type: 'part_of_chain',
          item: { slug: 'vietcombank', name: 'Vietcombank' },
        },
      ] as unknown as ItemRelationsJsonLdInput,
    });
    assertCleanTruthCard(bankMd, 'bank-branches default target category');
    assert.ok(
      bankMd.includes(
        '- Chain: [Vietcombank](https://rate.vn/banks/vietcombank)'
      )
    );

    // Relation caps (4 per role, 8 total) & custom-field cap (16) + star_rating/cuisine dedupe
    const manyRelations = [
      ...Array.from({ length: 6 }, (_, i) => ({
        relation_type: 'part_of_chain',
        item: {
          slug: `chain-${i}`,
          name: `Chain ${i}`,
          category_slug: 'chains',
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        relation_type: 'developed_by',
        item: {
          slug: `dev-${i}`,
          name: `Dev ${i}`,
          category_slug: 'real-estate-developers',
        },
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        relation_type: 'built_by',
        item: {
          slug: `builder-${i}`,
          name: `Builder ${i}`,
          category_slug: 'real-estate-contractors',
        },
      })),
    ];
    const manyCustomFields: Record<string, string | number | boolean> = {
      star_rating: 5,
      cuisine_type: 'Vietnamese Pho',
    };
    for (let i = 0; i < 24; i += 1) {
      manyCustomFields[`extra_attr_${i}`] = `Value ${i}`;
    }
    const cappedMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        brand: null as unknown as string,
        specifications: {
          category_slug: 'hotels',
          custom_fields: manyCustomFields,
        },
      }),
      categorySlug: 'hotels',
      offers: [],
      placeDetail: makePlaceDetail({
        star_rating: 5,
        cuisine: 'Vietnamese Pho',
      }),
      itemRelations: manyRelations as unknown as ItemRelationsJsonLdInput,
    });
    assertCleanTruthCard(cappedMd, 'relation and custom-field caps');
    assert.ok(cappedMd.includes('Chain 3'));
    assert.equal(cappedMd.includes('Chain 4'), false, 'per-role cap is 4');
    assert.ok(cappedMd.includes('Dev 3'));
    assert.equal(cappedMd.includes('Dev 4'), false, 'per-role cap is 4');
    assert.equal(
      cappedMd.includes('- Builder:'),
      false,
      'total relation cap is 8 across roles'
    );
    assert.equal(
      cappedMd.match(/Value \d+/g)?.length ?? 0,
      16,
      'custom_fields rendered rows must cap at 16'
    );
    assert.equal(
      cappedMd.includes('- Star rating:'),
      false,
      'duplicate custom_fields star_rating must be skipped when Official Classification is emitted'
    );

    // Place WITH active offer still renders Price Truth & Verified Offers
    const offerOnPlace: MerchantOffer = {
      id: 'offer-hotel-1',
      master_product_id: 'place-master-1',
      platform: 'agoda',
      price_current: 2_500_000,
      currency: 'VND',
      is_active: true,
      in_stock: true,
      rating_star: 4.8,
      merchant: {
        id: 'm-h1',
        name: 'Agoda',
        is_official: true,
        rating_star: 4.8,
      },
    } as unknown as MerchantOffer;
    const placeWithOfferMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        brand: null as unknown as string,
        specifications: { category_slug: 'hotels' },
      }),
      categorySlug: 'hotels',
      offers: [offerOnPlace],
      placeDetail: makePlaceDetail({ star_rating: 5 }),
    });
    assertCleanTruthCard(placeWithOfferMd, 'place with active offer');
    assert.ok(placeWithOfferMd.includes('## Location & Local Business Truth'));
    assert.ok(placeWithOfferMd.includes('## Price Truth & Verified Offers'));

    // Object.prototype pollution must not leak into Place or Retail Markdown
    const proto = Object.prototype as Record<string, unknown>;
    const pollutedKeys = [
      'entity_type',
      'district_code',
      'brand',
      'custom_fields',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const k of pollutedKeys) {
      saved.set(k, Object.getOwnPropertyDescriptor(proto, k));
    }
    try {
      proto.entity_type = 'place';
      proto.district_code = 'q1';
      proto.brand = 'PollutedBrand';
      proto.custom_fields = { has_wifi: true };
      const cleanRetail = {
        id: 'retail-proto-1',
        slug: 'proto-phone',
        name: 'Proto Phone',
        min_price: 10_000_000,
        max_price: 12_000_000,
        average_rating: 4.5,
        user_rating_weighted: 4.5,
        total_reviews: 10,
        authentic_review_count: 10,
        expert_rating: 8.0,
        merchant_count: 1,
        specifications: { category_slug: 'smartphones' },
      } as unknown as MasterProduct;
      const protoRetailMd = renderProductMarkdown({
        locale: 'en',
        observedAt: '2026-12-13T00:00:00Z',
        product: cleanRetail,
        categorySlug: 'smartphones',
        offers: [],
      });
      assertCleanTruthCard(protoRetailMd, 'prototype pollution retail guard');
      assert.equal(
        protoRetailMd.includes('## Location & Local Business Truth'),
        false,
        'polluted Object.prototype.entity_type must not turn retail product into place'
      );
      assert.equal(
        protoRetailMd.includes('PollutedBrand'),
        false,
        'polluted Object.prototype.brand must not leak'
      );
    } finally {
      for (const [k, desc] of saved.entries()) {
        if (desc) Object.defineProperty(proto, k, desc);
        else delete proto[k];
      }
    }
  }

  // 10. Regression guards: tilde website paths, >500-char URL non-truncation,
  // partial Place price isolation, custom_fields.star_rating 5-star cap,
  // ZWJ emoji preservation, and >200 retail offer calculations.
  {
    // Website with tilde path preserved; double-tilde rejected; >500-char URL omitted
    const tildeMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        name: 'Chef \uD83D\uDC69\u200D\uD83C\uDF73 Bistro \u202Ertl\u200B',
      }),
      categorySlug: 'restaurants',
      offers: [],
      placeDetail: makePlaceDetail({
        website: 'https://example.com/~cafe/',
      }),
    });
    assertCleanTruthCard(tildeMd, 'tilde website + ZWJ emoji');
    assert.ok(
      tildeMd.includes('- Website: https://example.com/~cafe/'),
      'valid website path containing a tilde must be preserved'
    );
    assert.ok(
      tildeMd.includes('Chef \uD83D\uDC69\u200D\uD83C\uDF73 Bistro rtl'),
      'ZWJ emoji joiner must be preserved while bidi/ZWS controls are stripped'
    );

    const overlongWebsite = `https://example.com/${'a'.repeat(481)}b`;
    const overlongMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct(),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: makePlaceDetail({ website: overlongWebsite }),
    });
    assertCleanTruthCard(overlongMd, 'overlong website non-truncation');
    assert.equal(
      overlongMd.includes('- Website:'),
      false,
      'website URL exceeding 500 chars must be omitted rather than truncated'
    );

    // Partial Place price must not mix with master product fallback prices
    const partialPriceMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({ min_price: 100_000, max_price: undefined }),
      categorySlug: 'cafes',
      offers: [],
      placeDetail: makePlaceDetail({
        price_min: null,
        price_max: 85_000,
        price_unit: 'vnd_per_person',
      }),
    });
    assertCleanTruthCard(partialPriceMd, 'partial place price isolation');
    assert.ok(
      partialPriceMd.includes('85'),
      'stored Place price_max must be preserved'
    );
    assert.equal(
      partialPriceMd.includes('100,000') || partialPriceMd.includes('100.000'),
      false,
      'master min_price must not replace or invert a stored Place price_max'
    );

    // custom_fields.star_rating must enforce 1-5 scale and never leak 10-star
    const outOfRangeStarMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        specifications: {
          category_slug: 'hotels',
          custom_fields: { star_rating: 10 },
        },
      }),
      categorySlug: 'hotels',
      offers: [],
      placeDetail: makePlaceDetail({ star_rating: null }),
    });
    assertCleanTruthCard(outOfRangeStarMd, 'out-of-range custom star_rating');
    assert.equal(
      outOfRangeStarMd.includes('10-star') ||
        outOfRangeStarMd.includes('Official Classification:'),
      false,
      'custom_fields.star_rating > 5 must be omitted'
    );

    const validFallbackStarMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: makePlaceProduct({
        specifications: {
          category_slug: 'hotels',
          custom_fields: { star_rating: 4 },
        },
      }),
      categorySlug: 'hotels',
      offers: [],
      placeDetail: makePlaceDetail({ star_rating: null }),
    });
    assertCleanTruthCard(validFallbackStarMd, 'valid custom star_rating');
    assert.ok(
      validFallbackStarMd.includes('- Official Classification: ★ 4.0/5'),
      'valid 1-5 custom_fields.star_rating fallback must use 5-star format'
    );

    // Retail offers beyond 200 items: availability filtering & max price accuracy
    const makeRetailOffer = (idx: number, price: number, inStock: boolean) => ({
      id: `offer-${idx}`,
      master_id: 'retail-proto-1',
      platform: 'shopee',
      url: `https://shopee.vn/item-${idx}`,
      price_current: price,
      price_original: price,
      currency: 'VND',
      in_stock: inStock,
      is_available: inStock,
      availability: inStock ? 'in_stock' : 'out_of_stock',
      status: inStock ? 'active' : 'unavailable',
      rating_star: 4.8,
      merchant: {
        id: `m-${idx}`,
        name: `Seller ${idx}`,
        is_official: idx === 201,
        rating_star: 4.8,
      },
    });
    const oosPlusCurrent = [
      ...Array.from({ length: 200 }, (_, i) =>
        makeRetailOffer(i + 1, 10_000_000 + i * 1_000, false)
      ),
      makeRetailOffer(201, 12_500_000, true),
    ];
    const retailProductForOffers = {
      id: 'retail-offers-201',
      slug: 'retail-phone-201',
      name: 'Retail Phone 201',
      brand: 'TestBrand',
      min_price: 10_000_000,
      max_price: 13_000_000,
      average_rating: 4.6,
      user_rating_weighted: 4.6,
      total_reviews: 20,
      authentic_review_count: 20,
      expert_rating: 8.4,
      merchant_count: 1,
      specifications: { category_slug: 'smartphones' },
    } as unknown as MasterProduct;
    const beyond200OosMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: retailProductForOffers,
      categorySlug: 'smartphones',
      offers: oosPlusCurrent as never,
    });
    assertCleanTruthCard(beyond200OosMd, 'retail 201st current offer');
    assert.ok(
      beyond200OosMd.includes('| shopee | Seller 201 | Yes |'),
      '201st current offer after 200 out-of-stock offers must appear in seller table'
    );

    const allCurrent205 = Array.from({ length: 205 }, (_, i) =>
      makeRetailOffer(i + 1, 10_000_000 + i * 10_000, true)
    );
    const beyond200MaxMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      product: retailProductForOffers,
      categorySlug: 'smartphones',
      offers: allCurrent205 as never,
    });
    assertCleanTruthCard(beyond200MaxMd, 'retail 205 current offers max');
    assert.ok(
      beyond200MaxMd.includes('12,040,000') ||
        beyond200MaxMd.includes('12.040.000'),
      'Verified Max Price must reflect the 205th current offer (12,040,000)'
    );
    const sellerRows = beyond200MaxMd
      .split('\n')
      .filter((line) => line.startsWith('| shopee | Seller '));
    assert.equal(
      sellerRows.length,
      10,
      'seller table must still be capped at 10 rows'
    );
  }

  console.log('✅ place-markdown-truth suite passed');
}

main();
