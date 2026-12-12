import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JsonLd, { serializeJsonLd } from '@/components/seo/JsonLd';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type {
  PublicBusinessListing,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  BUSINESS_SITEMAP_MAX_ENTRIES,
  buildBusinessDetailJsonLd,
  buildSitemapBusinessEntries,
  computeBusinessAggregateRating,
  type BusinessOrganizationJsonLdNode,
} from '@/lib/business-seo';
import sitemap, { staticEntries } from '@/app/sitemap';
import {
  listPublicBusinessSitemapRows,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..');

function makeBusiness(
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
    primary_type: 'seller',
    business_roles: ['seller', 'distributor'],
    country_code: 'VN',
    website_url: 'https://cellphones.com.vn/cua-hang',
    primary_domain: 'cellphones.com.vn',
    additional_domains: ['dienthoaivui.com.vn'],
    logo_url: 'https://cellphones.com.vn/media/logo.png',
    description:
      'Authorized technology retailer and warranty service network across Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: 2,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeListing(
  overrides: Partial<PublicBusinessListing> = {}
): PublicBusinessListing {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    business_id: '11111111-1111-4111-8111-111111111111',
    item_id: '33333333-3333-4333-8333-333333333333',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'product',
    relationship_role: 'authorized_seller',
    title: 'iPhone 17 Pro',
    category_slug: 'smartphones',
    summary: 'Official Vietnam warranty',
    website_url: 'https://cellphones.com.vn/iphone-17-pro',
    address: null,
    province: null,
    price_vnd: 29_990_000,
    status: 'approved',
    item_slug: 'iphone-17-pro',
    item_name: 'iPhone 17 Pro',
    item_entity_type: 'product',
    item_category_slug: 'smartphones',
    item_thumbnail: null,
    average_rating: 4.5,
    user_rating_weighted: 4.6,
    authentic_review_count: 20,
    total_reviews: 25,
    min_price: 29_990_000,
    public_href: '/smartphones/iphone-17-pro',
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function createFakeSitemapReadClient(
  pages: readonly {
    readonly data: unknown;
    readonly error: unknown;
  }[]
): BusinessesClient {
  let callIndex = 0;
  const builder = {
    select: () => builder,
    eq: () => builder,
    order: () => builder,
    range: async () => {
      const response = pages[callIndex] ?? { data: [], error: null };
      callIndex += 1;
      return response;
    },
  };
  return {
    schema: () => ({
      from: () => builder,
    }),
  } as unknown as BusinessesClient;
}

async function main(): Promise<void> {
  // 1. staticEntries includes /businesses and honors optional latestBusiness date
  {
    const noDateEntries = staticEntries(null);
    const bizIndexNoDate = noDateEntries.find(
      (entry) => entry.url === 'https://rate.vn/businesses'
    );
    assert.ok(bizIndexNoDate, 'staticEntries(null) must include /businesses');
    assert.equal(
      bizIndexNoDate.lastModified,
      undefined,
      '/businesses must omit lastModified when latestBusiness is absent'
    );
    assert.equal(bizIndexNoDate.changeFrequency, 'daily');
    assert.equal(bizIndexNoDate.priority, 0.86);

    const latestBiz = new Date('2026-12-11T08:30:00.000Z');
    const withDateEntries = staticEntries(null, undefined, latestBiz);
    const bizIndexWithDate = withDateEntries.find(
      (entry) => entry.url === 'https://rate.vn/businesses'
    );
    assert.ok(bizIndexWithDate);
    assert.equal(
      (bizIndexWithDate.lastModified as Date).toISOString(),
      '2026-12-11T08:30:00.000Z'
    );

    const { proxy: revokedDate, revoke } = Proxy.revocable(new Date(), {});
    revoke();
    const invalidDateEntries = staticEntries(
      null,
      new Date('invalid'),
      revokedDate as unknown as Date
    );
    const bizIndexInvalidDate = invalidDateEntries.find(
      (entry) => entry.url === 'https://rate.vn/businesses'
    );
    assert.ok(bizIndexInvalidDate);
    assert.equal(bizIndexInvalidDate.lastModified, undefined);
  }

  // 2. listPublicBusinessSitemapRows offline/missing-env fallback, error fallback, and bounded reads
  {
    try {
      setBusinessesTestOverrides({ readClient: null });
      const offlineRows = await listPublicBusinessSitemapRows();
      assert.deepEqual(
        offlineRows,
        [],
        'missing DB client must fall back cleanly to []'
      );

      const errorClient = createFakeSitemapReadClient([
        { data: null, error: { message: 'relation not found' } },
      ]);
      setBusinessesTestOverrides({ readClient: errorClient });
      assert.deepEqual(
        await listPublicBusinessSitemapRows(),
        [],
        'DB error must fall back cleanly to []'
      );

      const throwingClient = {
        schema: () => {
          throw new Error('connection refused');
        },
      } as unknown as BusinessesClient;
      setBusinessesTestOverrides({ readClient: throwingClient });
      assert.deepEqual(
        await listPublicBusinessSitemapRows(),
        [],
        'throwing DB client must fall back cleanly to []'
      );

      const populatedClient = createFakeSitemapReadClient([
        {
          data: [
            {
              slug: 'cellphones-com-vn',
              updated_at: '2026-12-10T00:00:00.000Z',
            },
            { slug: 'fptshop-com-vn', updated_at: null },
            { slug: '', updated_at: '2026-12-10T00:00:00.000Z' },
          ],
          error: null,
        },
      ]);
      setBusinessesTestOverrides({ readClient: populatedClient });
      const rows = await listPublicBusinessSitemapRows(50);
      assert.deepEqual(rows, [
        { slug: 'cellphones-com-vn', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: 'fptshop-com-vn', updated_at: null },
      ]);

      assert.deepEqual(
        await listPublicBusinessSitemapRows(0),
        [],
        'zero limit must return []'
      );
      assert.deepEqual(
        await listPublicBusinessSitemapRows(-5),
        [],
        'negative limit must return []'
      );
    } finally {
      resetBusinessesTestOverrides();
    }
  }

  // 3. sitemap() default export falls back cleanly when DB env is missing
  {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    try {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      setBusinessesTestOverrides({ readClient: null });

      const entries = await sitemap();
      assert.ok(Array.isArray(entries) && entries.length > 0);
      assert.ok(
        entries.some((entry) => entry.url === 'https://rate.vn/businesses'),
        'offline sitemap() must still emit /businesses index'
      );
      assert.equal(
        entries.some((entry) =>
          entry.url.startsWith('https://rate.vn/businesses/')
        ),
        false,
        'offline sitemap() must emit zero /businesses/[slug] entries'
      );
    } finally {
      resetBusinessesTestOverrides();
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      if (prevAnon === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  }

  // 4. buildSitemapBusinessEntries validation, deduplication, capping, and sparse/hostile guards
  {
    const entries = buildSitemapBusinessEntries({
      businesses: [
        { slug: 'cellphones-com-vn', updated_at: '2026-12-10T12:00:00.000Z' },
        { slug: 'cellphones-com-vn', updated_at: '2026-12-11T12:00:00.000Z' },
        { slug: 'fptshop-com-vn', updated_at: null },
        { slug: 'UpperCase-Slug', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: '../etc/passwd', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: '__proto__', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: 'constructor', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: 'null', updated_at: '2026-12-10T00:00:00.000Z' },
        {
          slug: 'bad</script><script>alert(1)</script>',
          updated_at: '2026-12-10T00:00:00.000Z',
        },
        { slug: 'lone-\uD800-slug', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: 'valid-biz', updated_at: 'not-a-date' },
      ],
      baseUrl: 'https://rate.vn///',
    });

    assert.equal(entries.length, 3);
    assert.equal(
      entries[0]?.url,
      'https://rate.vn/businesses/cellphones-com-vn'
    );
    assert.equal(
      (entries[0]?.lastModified as Date).toISOString(),
      '2026-12-10T12:00:00.000Z'
    );
    assert.equal(entries[0]?.changeFrequency, 'daily');
    assert.equal(entries[0]?.priority, 0.82);
    assert.equal(entries[1]?.url, 'https://rate.vn/businesses/fptshop-com-vn');
    assert.equal(entries[1]?.lastModified, undefined);
    assert.equal(entries[2]?.url, 'https://rate.vn/businesses/valid-biz');
    assert.equal(entries[2]?.lastModified, undefined);

    // Malformed baseUrl falls back to https://rate.vn
    const fallbackBase = buildSitemapBusinessEntries({
      businesses: [{ slug: 'alpha-corp', updated_at: null }],
      baseUrl: 'javascript:alert(1)',
    });
    assert.equal(fallbackBase[0]?.url, 'https://rate.vn/businesses/alpha-corp');

    // maxEntries cap respected
    const capped = buildSitemapBusinessEntries({
      businesses: [
        { slug: 'biz-1', updated_at: null },
        { slug: 'biz-2', updated_at: null },
        { slug: 'biz-3', updated_at: null },
      ],
      maxEntries: 2,
    });
    assert.equal(capped.length, 2);
    assert.equal(BUSINESS_SITEMAP_MAX_ENTRIES, 5_000);

    // Sparse array & hostile Proxy guards
    const holeWatch = createHoleWatch();
    const sparseBusinesses = new Array(1_000_000) as Array<{
      slug: string;
      updated_at: string | null;
    }>;
    sparseBusinesses[999_999] = {
      slug: 'sparse-business',
      updated_at: '2026-12-11T00:00:00.000Z',
    };
    const sparseEntries = buildSitemapBusinessEntries({
      businesses: holeWatch.track(sparseBusinesses),
    });
    assert.equal(sparseEntries.length, 1);
    assert.equal(
      sparseEntries[0]?.url,
      'https://rate.vn/businesses/sparse-business'
    );
    holeWatch.assertNoHoleScan();

    const { proxy: revokedOptions, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.deepEqual(
      buildSitemapBusinessEntries(
        revokedOptions as unknown as Parameters<
          typeof buildSitemapBusinessEntries
        >[0]
      ),
      []
    );
  }

  // 5. Organization JSON-LD structure, sameAs/logo validation, and 5-star aggregateRating compliance
  {
    const business = makeBusiness();
    const listings = [
      makeListing({
        id: 'list-1',
        item_id: 'item-a',
        user_rating_weighted: 4.8,
        authentic_review_count: 30,
      }),
      // Duplicate item_id with fewer reviews must not double-count
      makeListing({
        id: 'list-1-dup',
        item_id: 'item-a',
        user_rating_weighted: 3.0,
        authentic_review_count: 10,
      }),
      makeListing({
        id: 'list-2',
        item_id: 'item-b',
        user_rating_weighted: null,
        average_rating: 4.0,
        authentic_review_count: 0,
        total_reviews: 10,
      }),
      // Out-of-scale (> 5) value must be rejected to guarantee strict 5-star compliance
      makeListing({
        id: 'list-bad-scale',
        item_id: 'item-bad',
        user_rating_weighted: 8.6,
        authentic_review_count: 100,
      }),
    ];

    const graph = buildBusinessDetailJsonLd({
      business,
      listings,
      homeLabel: 'Home',
      directoryLabel: 'Business Directory',
    });

    assert.equal(graph['@context'], 'https://schema.org');
    assert.equal(graph['@graph'].length, 2);

    const breadcrumb = graph['@graph'][0];
    assert.equal(breadcrumb?.['@type'], 'BreadcrumbList');

    const org = graph['@graph'][1] as BusinessOrganizationJsonLdNode;
    assert.equal(org['@type'], 'Organization');
    assert.equal(org.name, 'CellphoneS Vietnam');
    assert.equal(
      org.legalName,
      'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc'
    );
    assert.equal(org.url, 'https://rate.vn/businesses/cellphones-com-vn');
    assert.equal(org.logo, 'https://cellphones.com.vn/media/logo.png');
    assert.equal(org.areaServed, 'VN');
    assert.deepEqual(org.sameAs, [
      'https://cellphones.com.vn/',
      'https://cellphones.com.vn/cua-hang',
      'https://dienthoaivui.com.vn/',
    ]);

    // Weighted average of (4.8 * 30 + 4.0 * 10) / 40 = 184 / 40 = 4.6
    assert.deepEqual(org.aggregateRating, {
      '@type': 'AggregateRating',
      ratingValue: 4.6,
      reviewCount: 40,
      bestRating: 5,
      worstRating: 1,
    });

    const serialized = serializeJsonLd(graph);
    assert.equal(
      /\/\s*10\b/i.test(serialized),
      false,
      'Organization JSON-LD must contain zero /10 references'
    );
  }

  // 6. Unrated business & unsafe logo/sameAs rejection + out-of-range rating rejection
  {
    const unratedGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({
        legal_name: null,
        description: null,
        logo_url: 'http://insecure.example.com/logo.png',
        primary_domain: null,
        website_url: 'javascript:alert(1)',
        additional_domains: ['localhost', '127.0.0.1'],
      }),
      listings: [],
    });
    const org = unratedGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.ok(org);
    assert.equal(org.legalName, undefined);
    assert.equal(org.description, undefined);
    assert.equal(org.logo, undefined, 'non-HTTPS logo must be omitted');
    assert.equal(org.sameAs, undefined, 'unsafe/local sameAs must be omitted');
    assert.equal(
      org.aggregateRating,
      undefined,
      'unrated business must omit aggregateRating'
    );

    // Rejects > 5, < 1, 0, NaN, and zero reviewCount
    assert.equal(
      computeBusinessAggregateRating([
        makeListing({ user_rating_weighted: 9.2, authentic_review_count: 50 }),
        makeListing({
          id: 'low',
          item_id: 'item-low',
          user_rating_weighted: 0.5,
          authentic_review_count: 10,
        }),
        makeListing({
          id: 'zero-reviews',
          item_id: 'item-zero',
          user_rating_weighted: 4.5,
          authentic_review_count: 0,
          total_reviews: 0,
        }),
      ]),
      undefined
    );

    // Explicit out-of-range ratingValue (e.g. 8.5) is also rejected
    const outOfRangeGraph = buildBusinessDetailJsonLd({
      business: makeBusiness(),
      listings: [],
      ratingValue: 8.5,
      reviewCount: 20,
    });
    const outOrg = outOfRangeGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.equal(outOrg.aggregateRating, undefined);
  }

  // 7. XSS-safe JSON-LD serialization and <JsonLd /> rendering
  {
    const lineSep = String.fromCharCode(0x2028);
    const paraSep = String.fromCharCode(0x2029);
    const xssGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({
        name: `Acme </script><script>alert("xss")</script> & Co ${lineSep}x${paraSep}y`,
        legal_name: '<img src=x onerror=alert(1)> \uD800 Corp',
        description: 'Trusted <a href="https://evil.test">brand</a> & partners',
      }),
      listings: [
        makeListing({
          user_rating_weighted: 4.9,
          authentic_review_count: 12,
        }),
      ],
      homeLabel: 'Home <tag>',
      directoryLabel: 'Directory & List',
    });

    const html = renderToStaticMarkup(
      React.createElement(JsonLd, { data: xssGraph })
    );
    const prefix = '<script type="application/ld+json">';
    const suffix = '</script>';
    assert.ok(
      html.startsWith(prefix) && html.endsWith(suffix),
      'must render inside <script type="application/ld+json">...</script>'
    );

    const inner = html.slice(prefix.length, html.length - suffix.length);
    assert.equal(inner.includes('</script>'), false, 'must escape </script>');
    assert.equal(inner.includes('<'), false, 'must escape <');
    assert.equal(inner.includes('>'), false, 'must escape >');
    assert.equal(inner.includes('&'), false, 'must escape &');
    assert.equal(inner.includes(lineSep), false, 'must escape U+2028');
    assert.equal(inner.includes(paraSep), false, 'must escape U+2029');
    assert.ok(inner.includes('\\u003c'), 'must emit \\u003c');
    assert.ok(inner.includes('\\u003e'), 'must emit \\u003e');
    assert.ok(inner.includes('\\u0026'), 'must emit \\u0026');

    const parsed = JSON.parse(inner) as {
      '@context': string;
      '@graph': Array<Record<string, unknown>>;
    };
    assert.equal(parsed['@context'], 'https://schema.org');
    const orgNode = parsed['@graph'].find((n) => n['@type'] === 'Organization');
    assert.ok(orgNode);
    assert.equal(
      (orgNode.aggregateRating as Record<string, unknown>).bestRating,
      5
    );
    assert.equal(
      (orgNode.aggregateRating as Record<string, unknown>).worstRating,
      1
    );
  }

  // 8. Source hygiene checks on businesses/[slug]/page.tsx and business-seo.ts
  {
    const detailPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
      'utf8'
    );
    assert.ok(
      detailPageSrc.includes("import JsonLd from '@/components/seo/JsonLd';"),
      'businesses/[slug]/page.tsx must import JsonLd'
    );
    assert.ok(
      detailPageSrc.includes('buildBusinessDetailJsonLd'),
      'businesses/[slug]/page.tsx must use buildBusinessDetailJsonLd'
    );
    assert.ok(
      detailPageSrc.includes('<JsonLd '),
      'businesses/[slug]/page.tsx must render <JsonLd />'
    );
    assert.equal(
      detailPageSrc.includes('dangerouslySetInnerHTML'),
      false,
      'businesses/[slug]/page.tsx must not use raw dangerouslySetInnerHTML'
    );

    const helperSrc = readFileSync(
      join(webSrcDir, 'lib/business-seo.ts'),
      'utf8'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(helperSrc),
      false,
      'business-seo.ts must contain zero em-dashes or en-dashes'
    );
  }

  console.log('✅ business SEO & sitemap suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
