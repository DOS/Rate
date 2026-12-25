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
  sanitizeSitemapBusinessImageUrl,
  type BusinessListingsItemListJsonLdNode,
  type BusinessOrganizationJsonLdNode,
  type BusinessProfilePageJsonLdNode,
} from '@/lib/business-seo';
import sitemap, { staticEntries } from '@/app/sitemap';
import {
  getPublicBusinessDetail,
  getPublicBusinessOrganizationRating,
  listPublicBusinessSitemapRows,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..');

function entryPathname(url: string): string {
  return new URL(url).pathname;
}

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
    listing_kind: 'organization',
    relationship_role: 'owner',
    title: 'CellphoneS Vietnam',
    category_slug: 'retailers',
    summary: 'Official verified business profile',
    website_url: 'https://cellphones.com.vn',
    address: null,
    province: null,
    price_vnd: null,
    status: 'approved',
    item_slug: 'cellphones-vietnam',
    item_name: 'CellphoneS Vietnam',
    item_entity_type: 'organization',
    item_category_slug: 'retailers',
    item_thumbnail: null,
    average_rating: 4.5,
    user_rating_weighted: 4.6,
    authentic_review_count: 20,
    total_reviews: 25,
    min_price: null,
    public_href: null,
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function createFakeSitemapReadClient(
  pages: readonly {
    readonly data?: unknown;
    readonly error?: unknown;
    readonly throwError?: Error;
  }[]
): { readonly client: BusinessesClient; readonly getCalls: () => number } {
  let callIndex = 0;
  const builder = {
    select: () => builder,
    eq: () => builder,
    order: () => builder,
    range: async () => {
      const response = pages[callIndex] ?? { data: [], error: null };
      callIndex += 1;
      if (response.throwError) {
        throw response.throwError;
      }
      return { data: response.data ?? [], error: response.error ?? null };
    },
  };
  return {
    client: {
      schema: () => ({
        from: () => builder,
      }),
    } as unknown as BusinessesClient,
    getCalls: () => callIndex,
  };
}

async function main(): Promise<void> {
  // 1. staticEntries includes /businesses (host-independent) and omits unreliable lastModified
  {
    const noDateEntries = staticEntries(null);
    const bizIndexNoDate = noDateEntries.find(
      (entry) => entryPathname(entry.url) === '/businesses'
    );
    assert.ok(bizIndexNoDate, 'staticEntries(null) must include /businesses');
    assert.equal(
      bizIndexNoDate.lastModified,
      undefined,
      '/businesses must omit unreliable lastModified'
    );
    assert.equal(bizIndexNoDate.changeFrequency, 'daily');
    assert.equal(bizIndexNoDate.priority, 0.86);

    const { proxy: revokedDate, revoke } = Proxy.revocable(new Date(), {});
    revoke();
    const invalidDateEntries = staticEntries(
      null,
      revokedDate as unknown as Date
    );
    const bizIndexInvalidDate = invalidDateEntries.find(
      (entry) => entryPathname(entry.url) === '/businesses'
    );
    assert.ok(bizIndexInvalidDate);
    assert.equal(bizIndexInvalidDate.lastModified, undefined);
  }

  // 2. listPublicBusinessSitemapRows offline/missing-env fallback, error fallback, and bounded pagination
  {
    const offlineEnvKeys = [
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_URL',
      'SUPABASE_ANON_KEY',
    ] as const;
    const savedOfflineEnv = new Map<string, string | undefined>();
    for (const key of offlineEnvKeys) {
      savedOfflineEnv.set(key, process.env[key]);
      delete process.env[key];
    }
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
      setBusinessesTestOverrides({ readClient: errorClient.client });
      assert.deepEqual(
        await listPublicBusinessSitemapRows(),
        [],
        'DB error on page 1 must fall back cleanly to []'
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

      // Page cap & inner row cap guard, and real DB updated_at + logo_url preserved (omitted when absent)
      let selectedColumns = '';
      const excessClient = (() => {
        const inner = createFakeSitemapReadClient([
          {
            data: [
              {
                slug: 'cellphones-com-vn',
                updated_at: '2026-12-10T00:00:00.000Z',
                logo_url: 'https://cellphones.com.vn/media/logo.png',
              },
              { slug: 'fptshop-com-vn', updated_at: null, logo_url: null },
              { slug: 'thegioididong-com', updated_at: null },
            ],
            error: null,
          },
        ]);
        const origSchema = inner.client.schema.bind(inner.client);
        return {
          getCalls: inner.getCalls,
          client: {
            schema: (schemaName: string) => {
              const s = origSchema(schemaName);
              return {
                from: (table: string) => {
                  const b = s.from(table);
                  const origSelect = b.select.bind(b);
                  return {
                    ...b,
                    select: (cols: string) => {
                      selectedColumns = cols;
                      return origSelect(cols);
                    },
                  };
                },
              };
            },
          } as unknown as BusinessesClient,
        };
      })();
      setBusinessesTestOverrides({ readClient: excessClient.client });
      const cappedRows = await listPublicBusinessSitemapRows(2);
      assert.equal(excessClient.getCalls(), 1);
      assert.equal(
        selectedColumns,
        'slug, updated_at, logo_url',
        'listPublicBusinessSitemapRows must select slug, updated_at, and logo_url'
      );
      assert.deepEqual(cappedRows, [
        {
          slug: 'cellphones-com-vn',
          updated_at: '2026-12-10T00:00:00.000Z',
          logo_url: 'https://cellphones.com.vn/media/logo.png',
        },
        { slug: 'fptshop-com-vn', updated_at: null },
      ]);

      // Empty-slug full page still terminates after 1 page when limit <= PAGE_SIZE
      const emptySlugClient = createFakeSitemapReadClient([
        {
          data: [
            { slug: '', updated_at: null },
            { slug: '', updated_at: null },
          ],
          error: null,
        },
        {
          data: [{ slug: 'should-not-be-queried', updated_at: null }],
          error: null,
        },
      ]);
      setBusinessesTestOverrides({ readClient: emptySlugClient.client });
      const emptyResult = await listPublicBusinessSitemapRows(2);
      assert.equal(emptySlugClient.getCalls(), 1);
      assert.deepEqual(emptyResult, []);

      // Page 2+ throw preserves page 1 rows consistently with PostgREST error
      const page1Rows = Array.from({ length: 1_000 }, (_, i) => ({
        slug: `biz-${i}`,
      }));
      const partialThrowClient = createFakeSitemapReadClient([
        { data: page1Rows, error: null },
        { throwError: new Error('page 2 timeout') },
      ]);
      setBusinessesTestOverrides({ readClient: partialThrowClient.client });
      const partialRows = await listPublicBusinessSitemapRows(2_000);
      assert.equal(partialRows.length, 1_000);
      assert.equal(partialRows[0]?.slug, 'biz-0');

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

      // Hostile row (throwing getter) and Object.prototype pollution must not abort pagination or leak
      const proto = Object.prototype as Record<string, unknown>;
      const prevLogoDesc = Object.getOwnPropertyDescriptor(proto, 'logo_url');
      try {
        proto.logo_url = 'https://evil.example.com/polluted.png';
        const throwingRow = Object.defineProperty({}, 'slug', {
          enumerable: true,
          get() {
            throw new Error('boom row');
          },
        });
        const resilientClient = createFakeSitemapReadClient([
          {
            data: [
              throwingRow,
              {
                slug: 'clean-biz',
                updated_at: '2026-12-10T00:00:00.000Z',
              },
            ],
            error: null,
          },
        ]);
        setBusinessesTestOverrides({ readClient: resilientClient.client });
        const resilientRows = await listPublicBusinessSitemapRows(10);
        assert.deepEqual(resilientRows, [
          {
            slug: 'clean-biz',
            updated_at: '2026-12-10T00:00:00.000Z',
          },
        ]);
      } finally {
        if (prevLogoDesc) {
          Object.defineProperty(proto, 'logo_url', prevLogoDesc);
        } else {
          delete proto.logo_url;
        }
      }
    } finally {
      resetBusinessesTestOverrides();
      for (const key of offlineEnvKeys) {
        const prev = savedOfflineEnv.get(key);
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
    }
  }

  // 3. sitemap() default export: offline empty fallback AND preserves business entries when catalog fails
  {
    const envKeys = [
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_URL',
      'SUPABASE_ANON_KEY',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    try {
      // 3a. Complete offline fallback (DB env missing)
      setBusinessesTestOverrides({ readClient: null });
      const offlineEntries = await sitemap();
      assert.ok(Array.isArray(offlineEntries) && offlineEntries.length > 0);
      assert.ok(
        offlineEntries.some(
          (entry) => entryPathname(entry.url) === '/businesses'
        ),
        'offline sitemap() must still emit /businesses index'
      );
      assert.equal(
        offlineEntries.some((entry) =>
          entryPathname(entry.url).startsWith('/businesses/')
        ),
        false,
        'offline sitemap() must emit zero /businesses/[slug] entries'
      );

      // 3b. Catalog read rejects, but businesses read succeeds -> business entries preserved
      const liveBizClient = createFakeSitemapReadClient([
        {
          data: [{ slug: 'cellphones-com-vn' }, { slug: 'na' }],
          error: null,
        },
      ]);
      setBusinessesTestOverrides({ readClient: liveBizClient.client });
      const partialFallback = await sitemap();
      const bizIndex = partialFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses'
      );
      const bizDetail = partialFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses/cellphones-com-vn'
      );
      const routableShortSlug = partialFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses/na'
      );
      assert.ok(bizIndex, 'partial fallback must include /businesses');
      assert.equal(
        bizIndex.lastModified,
        undefined,
        'omits lastModified when no reliable page-level date exists'
      );
      assert.ok(
        bizDetail,
        'catalog failure must not drop verified business profile entries'
      );
      assert.equal(bizDetail.lastModified, undefined);
      assert.ok(
        routableShortSlug,
        'routable lowercase slugs like "na" must be included in sitemap'
      );

      // 3c. Verified businesses with real DB updated_at emit accurate lastModified
      // on both /businesses index and /businesses/[slug] without fabricating dates.
      const datedBizClient = createFakeSitemapReadClient([
        {
          data: [
            {
              slug: 'cellphones-com-vn',
              updated_at: '2026-12-10T08:30:00.000Z',
              logo_url:
                'https://cellphones.com.vn/media/logo.png?w=256&fmt=png',
            },
            {
              slug: 'fptshop-com-vn',
              updated_at: '2026-12-11T14:15:00.000Z',
              logo_url: 'http://insecure.fptshop.com.vn/logo.png',
            },
            {
              slug: 'na',
              updated_at: null,
              logo_url: null,
            },
          ],
          error: null,
        },
      ]);
      setBusinessesTestOverrides({ readClient: datedBizClient.client });
      const datedFallback = await sitemap();
      const datedBizIndex = datedFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses'
      );
      const datedCellphones = datedFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses/cellphones-com-vn'
      );
      const datedFpt = datedFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses/fptshop-com-vn'
      );
      const undatedNa = datedFallback.find(
        (entry) => entryPathname(entry.url) === '/businesses/na'
      );
      assert.ok(datedBizIndex?.lastModified instanceof Date);
      assert.equal(
        datedBizIndex.lastModified.toISOString(),
        '2026-12-11T14:15:00.000Z',
        '/businesses index must use newest verified business updated_at'
      );
      assert.ok(datedCellphones?.lastModified instanceof Date);
      assert.equal(
        datedCellphones.lastModified.toISOString(),
        '2026-12-10T08:30:00.000Z'
      );
      assert.deepEqual(
        datedCellphones.images,
        ['https://cellphones.com.vn/media/logo.png?w=256&amp;fmt=png'],
        'valid HTTPS business logo_url must be XML-escaped into sitemap images'
      );
      assert.ok(datedFpt?.lastModified instanceof Date);
      assert.equal(
        datedFpt.lastModified.toISOString(),
        '2026-12-11T14:15:00.000Z'
      );
      assert.equal(
        datedFpt.images,
        undefined,
        'non-HTTPS business logo_url must omit images'
      );
      assert.equal(
        undatedNa?.lastModified,
        undefined,
        'business row without updated_at must omit lastModified rather than fabricate'
      );
      assert.equal(
        undatedNa?.images,
        undefined,
        'business row without logo_url must omit images rather than fabricate'
      );
    } finally {
      resetBusinessesTestOverrides();
      for (const [key, val] of savedEnv.entries()) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  }

  // 4. buildSitemapBusinessEntries validation, deduplication, capping, and sparse/hostile guards
  {
    const entries = buildSitemapBusinessEntries({
      businesses: [
        { slug: 'cellphones-com-vn', updated_at: '2026-12-10T12:00:00.000Z' },
        { slug: 'cellphones-com-vn', updated_at: '2026-12-11T12:00:00.000Z' },
        { slug: 'fptshop-com-vn', updated_at: null },
        { slug: 'na', updated_at: null },
        { slug: 'none', updated_at: null },
        { slug: 'UpperCase-Slug', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: '../etc/passwd', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: '__proto__', updated_at: '2026-12-10T00:00:00.000Z' },
        {
          slug: 'bad</script><script>alert(1)</script>',
          updated_at: '2026-12-10T00:00:00.000Z',
        },
        { slug: 'lone-\uD800-slug', updated_at: '2026-12-10T00:00:00.000Z' },
        { slug: 'valid-biz', updated_at: 'not-a-date' },
      ],
      baseUrl: 'https://rate.vn///',
    });

    assert.equal(entries.length, 5);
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
    assert.equal(entries[2]?.url, 'https://rate.vn/businesses/na');
    assert.equal(entries[3]?.url, 'https://rate.vn/businesses/none');
    assert.equal(entries[4]?.url, 'https://rate.vn/businesses/valid-biz');
    assert.equal(entries[4]?.lastModified, undefined);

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

    // 4b. Business sitemap image URL XML-safety and HTTPS validation (DOS/Rate#3770)
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        'https://cdn.example.com/logo.png?w=200&h=200'
      ),
      'https://cdn.example.com/logo.png?w=200&amp;h=200'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        'https://cdn.example.com/logos/at&amp;t.png'
      ),
      'https://cdn.example.com/logos/at&amp;amp;t.png',
      'literal &amp; in stored logo URL must be preserved and XML-escaped for output'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        'https://cdn.example.com/logos/acme..png'
      ),
      'https://cdn.example.com/logos/acme..png',
      'non-traversal double dots in filename must remain allowed'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl('https://0.gravatar.com/avatar/logo.png'),
      'https://0.gravatar.com/avatar/logo.png',
      'public DNS hostnames starting with numeric labels must remain allowed'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl('/img/businesses/cellphones.png'),
      'https://rate.vn/img/businesses/cellphones.png'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        '/img/businesses/cellphones.png',
        'http://rate.vn'
      ),
      null,
      'root-relative logo must be rejected when baseUrl is not HTTPS'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        '/img/businesses/cellphones.png',
        'https://rate.vn:8443'
      ),
      null,
      'root-relative logo must be rejected when baseUrl uses non-standard port'
    );
    assert.equal(
      sanitizeSitemapBusinessImageUrl(
        '/img/businesses/cellphones.png',
        'https://user:pass@rate.vn'
      ),
      null,
      'root-relative logo must be rejected when baseUrl has credentials'
    );
    const ampOverflowUrl = `https://cdn.example.com/logo.png?${'a=1&'.repeat(500)}`;
    assert.equal(
      sanitizeSitemapBusinessImageUrl(ampOverflowUrl),
      null,
      'URL expanding past 2048 chars after & -> &amp; escaping must be rejected'
    );
    const unsafeLogoUrls: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      42,
      {},
      'http://cdn.example.com/logo.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      '//evil.example.com/logo.png',
      'https://user:pass@cdn.example.com/logo.png',
      'https://cdn.example.com:8443/logo.png',
      'https://cdn.example.com/logo.png#fragment',
      'https://cdn.example.com./logo.png',
      'https://localhost/logo.png',
      'https://localhost./logo.png',
      'https://127.0.0.1/logo.png',
      'https://0177.0.0.1/logo.png',
      'https://0x7f000001/logo.png',
      'https://2130706433/logo.png',
      'https://0.0.0.0/logo.png',
      'https://0.1.2.3/logo.png',
      'https://10.0.0.1/logo.png',
      'https://192.168.1.1/logo.png',
      'https://192.0.2.1/logo.png',
      'https://198.18.0.1/logo.png',
      'https://198.51.100.1/logo.png',
      'https://203.0.113.1/logo.png',
      'https://224.0.0.1/logo.png',
      'https://240.0.0.1/logo.png',
      'https://255.255.255.255/logo.png',
      'https://169.254.169.254/latest/meta-data',
      'https://172.16.0.5/logo.png',
      'https://100.64.0.1/logo.png',
      'https://[::1]/logo.png',
      'https://[::ffff:127.0.0.1]/logo.png',
      'https://internal.local/logo.png',
      'https://service.internal/logo.png',
      'https://host.arpa/logo.png',
      'https://host.lan/logo.png',
      'https://host.corp/logo.png',
      'https://host.intranet/logo.png',
      'https://cdn.example.com/logo.png?x=<script>alert(1)</script>',
      'https://cdn.example.com/logo.png?x="quote"',
      "https://cdn.example.com/logo.png?x='quote'",
      'https://cdn.example.com/a\\b.png',
      'https://cdn.example.com/../secret.png',
      'https://cdn.example.com/logos/..?x=1',
      'https://cdn.example.com/%2e%2e/secret.png',
      'https://cdn.example.com/a/%2e%2e%2fsecret.png',
      '/img/%2e%2e%5csecret.png',
      'https://cdn.example.com/logo-\uD800.png',
      'https://cdn.example.com/logo\n.png',
      'https://cdn.example.com/logo.png\r\n',
      '\nhttps://cdn.example.com/logo.png',
      'https://cdn.example.com/logo\u200B.png',
      `${' '.repeat(2100)}https://cdn.example.com/logo.png`,
      `https://cdn.example.com/${'a'.repeat(2050)}.png`,
    ];
    for (const badLogo of unsafeLogoUrls) {
      assert.equal(
        sanitizeSitemapBusinessImageUrl(badLogo),
        null,
        `unsafe logo_url (${String(badLogo).slice(0, 60)}) must be rejected`
      );
    }

    const imageEntries = buildSitemapBusinessEntries({
      businesses: [
        {
          slug: 'with-valid-logo',
          updated_at: null,
          logo_url: 'https://cdn.example.com/a.png?v=1&s=2',
        },
        {
          slug: 'with-relative-logo',
          updated_at: null,
          logo_url: '/img/businesses/rel.png',
        },
        {
          slug: 'with-bad-logo',
          updated_at: null,
          logo_url: 'http://cdn.example.com/insecure.png',
        },
        {
          slug: 'without-logo',
          updated_at: null,
        },
      ],
    });
    assert.deepEqual(imageEntries[0]?.images, [
      'https://cdn.example.com/a.png?v=1&amp;s=2',
    ]);
    assert.deepEqual(imageEntries[1]?.images, [
      'https://rate.vn/img/businesses/rel.png',
    ]);
    assert.equal(imageEntries[2]?.images, undefined);
    assert.equal(imageEntries[3]?.images, undefined);
  }

  // 5. Organization JSON-LD structure, verified sameAs, no inferred areaServed, and strict 5-star rating
  {
    const business = makeBusiness();
    const listings = [
      // Approved organization catalog entity matching business identity -> counted
      makeListing({
        id: 'list-org-1',
        item_id: 'item-org-a',
        resolved_item_id: 'item-org-a',
        item_slug: 'cellphones-com-vn',
        item_name: 'CellphoneS Vietnam',
        listing_kind: 'organization',
        relationship_role: 'owner',
        item_entity_type: 'organization',
        user_rating_weighted: 4.8,
        authentic_review_count: 30,
      }),
      // Duplicate link via master_product_id resolving to the SAME canonical item must NOT double-count
      makeListing({
        id: 'list-org-1-master-dup',
        item_id: null,
        master_product_id: 'master-org-a',
        resolved_item_id: 'item-org-a',
        item_slug: 'cellphones-com-vn',
        item_name: 'CellphoneS Vietnam',
        listing_kind: 'organization',
        relationship_role: 'owner',
        item_entity_type: 'organization',
        user_rating_weighted: 4.8,
        authentic_review_count: 30,
      }),
      // Separately named subsidiary chain owned by the same business must NOT be merged into parent
      makeListing({
        id: 'list-org-subsidiary',
        item_id: 'item-org-sub',
        resolved_item_id: 'item-org-sub',
        item_slug: 'dienthoaivui-com-vn',
        item_name: 'Dien Thoai Vui',
        listing_kind: 'organization',
        relationship_role: 'owner',
        item_entity_type: 'organization',
        user_rating_weighted: 4.0,
        authentic_review_count: 50,
      }),
      // Mismatched item_entity_type ('product') must NOT be attributed even if slug matches
      makeListing({
        id: 'list-mismatched-entity',
        item_id: 'item-phone-mismatched',
        item_slug: 'cellphones-com-vn',
        item_name: 'CellphoneS Vietnam',
        listing_kind: 'organization',
        relationship_role: 'owner',
        item_entity_type: 'product',
        user_rating_weighted: 1.5,
        authentic_review_count: 400,
      }),
      // Product sold by this retailer must NOT be attributed to Organization.aggregateRating
      makeListing({
        id: 'list-product',
        item_id: 'item-phone',
        listing_kind: 'product',
        relationship_role: 'authorized_seller',
        item_entity_type: 'product',
        user_rating_weighted: 2.0,
        authentic_review_count: 500,
      }),
    ];

    const graph = buildBusinessDetailJsonLd({
      business,
      listings,
      homeLabel: 'Home',
      directoryLabel: 'Business Directory',
    });

    assert.equal(graph['@context'], 'https://schema.org');
    assert.equal(graph['@graph'].length, 3);

    const breadcrumb = graph['@graph'][0];
    assert.equal(breadcrumb?.['@type'], 'BreadcrumbList');

    const profilePage = graph['@graph'][1] as BusinessProfilePageJsonLdNode;
    assert.equal(profilePage['@type'], 'ProfilePage');
    assert.equal(
      profilePage['@id'],
      'https://rate.vn/businesses/cellphones-com-vn#webpage'
    );
    assert.equal(
      profilePage.url,
      'https://rate.vn/businesses/cellphones-com-vn'
    );
    assert.equal(profilePage.name, 'CellphoneS Vietnam');
    assert.equal(
      profilePage.description,
      'Authorized technology retailer and warranty service network across Vietnam.'
    );
    assert.equal(profilePage.inLanguage, 'vi');
    assert.equal(profilePage.dateCreated, '2026-12-01T00:00:00.000Z');
    assert.equal(profilePage.dateModified, '2026-12-10T00:00:00.000Z');
    assert.deepEqual(profilePage.isPartOf, {
      '@type': 'WebSite',
      '@id': 'https://rate.vn/#website',
      name: 'Rate',
      url: 'https://rate.vn',
    });
    assert.deepEqual(profilePage.publisher, {
      '@type': 'Organization',
      '@id': 'https://rate.vn/#organization',
      name: 'Rate',
      url: 'https://rate.vn',
    });
    assert.deepEqual(profilePage.mainEntity, {
      '@id': 'https://rate.vn/businesses/cellphones-com-vn#organization',
    });
    assert.deepEqual(profilePage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-testid="business-profile-description"]'],
    });

    const org = graph['@graph'][2] as BusinessOrganizationJsonLdNode;
    assert.equal(org['@type'], 'Organization');
    assert.equal(
      org['@id'],
      'https://rate.vn/businesses/cellphones-com-vn#organization'
    );
    assert.equal(org.name, 'CellphoneS Vietnam');
    assert.equal(
      org.legalName,
      'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc'
    );
    assert.equal(org.url, 'https://rate.vn/businesses/cellphones-com-vn');
    assert.equal(org.logo, 'https://cellphones.com.vn/media/logo.png');
    assert.equal(org.image, 'https://cellphones.com.vn/media/logo.png');
    assert.equal(
      'areaServed' in org,
      false,
      'must not infer nationwide areaServed from profile country_code'
    );
    // Only verified primary domain + same-domain website_url; unverified additional_domains excluded
    assert.deepEqual(org.sameAs, [
      'https://cellphones.com.vn/',
      'https://cellphones.com.vn/cua-hang',
    ]);

    // Only the deduplicated self-matching organization item is emitted (30 reviews, not 60 or 80)
    assert.deepEqual(org.aggregateRating, {
      '@type': 'AggregateRating',
      ratingValue: 4.8,
      reviewCount: 30,
      bestRating: 5,
      worstRating: 1,
    });

    // user_rating_weighted = 0 still falls back to average_rating on an identity-matched org item
    // when authentic_review_count is legacy/uncomputed (null)
    const fallbackRating = computeBusinessAggregateRating(
      [
        makeListing({
          id: 'list-zero-weighted',
          item_id: 'item-org-zero-weighted',
          item_slug: 'other-slug',
          item_name: 'cellphones   vietnam',
          listing_kind: 'organization',
          relationship_role: 'owner',
          item_entity_type: 'organization',
          user_rating_weighted: 0,
          average_rating: 4.2,
          authentic_review_count: null,
          total_reviews: 12,
        }),
      ],
      business
    );
    assert.deepEqual(fallbackRating, {
      '@type': 'AggregateRating',
      ratingValue: 4.2,
      reviewCount: 12,
      bestRating: 5,
      worstRating: 1,
    });

    // #4727: explicit authentic_review_count === 0 (all reviews filtered as spam/fake)
    // must NOT fall back to total_reviews and must omit AggregateRating JSON-LD.
    const spamOnlyRating = computeBusinessAggregateRating(
      [
        makeListing({
          id: 'list-spam-only',
          item_id: 'item-org-spam-only',
          item_slug: 'other-slug',
          item_name: 'cellphones   vietnam',
          listing_kind: 'organization',
          relationship_role: 'owner',
          item_entity_type: 'organization',
          user_rating_weighted: 0,
          average_rating: 4.2,
          authentic_review_count: 0,
          total_reviews: 12,
        }),
      ],
      business
    );
    assert.equal(
      spamOnlyRating,
      undefined,
      '#4727: explicit authentic_review_count=0 with total_reviews=12 must omit AggregateRating'
    );

    // Parent business owning two separately reviewed subsidiary chains emits NO Organization.aggregateRating
    const parentBusiness = makeBusiness({
      slug: 'acme-holdings',
      name: 'Acme Holdings',
      legal_name: 'Acme Holdings JSC',
    });
    assert.equal(
      computeBusinessAggregateRating(
        [
          makeListing({
            id: 'sub-1',
            item_id: 'item-sub-1',
            item_slug: 'chain-alpha',
            item_name: 'Chain Alpha',
            listing_kind: 'organization',
            relationship_role: 'owner',
            item_entity_type: 'organization',
            user_rating_weighted: 4.7,
            authentic_review_count: 25,
          }),
          makeListing({
            id: 'sub-2',
            item_id: 'item-sub-2',
            item_slug: 'chain-beta',
            item_name: 'Chain Beta',
            listing_kind: 'organization',
            relationship_role: 'owner',
            item_entity_type: 'organization',
            user_rating_weighted: 3.9,
            authentic_review_count: 15,
          }),
        ],
        parentBusiness
      ),
      undefined,
      'subsidiary organization reviews must not be attributed to parent business'
    );

    // Two distinct canonical items that both match identity are ambiguous -> skipped, never blended
    // (even when the second matching item is unrated)
    assert.equal(
      computeBusinessAggregateRating(
        [
          makeListing({
            id: 'ambig-1',
            item_id: 'item-ambig-1',
            item_slug: 'cellphones-com-vn',
            item_name: 'CellphoneS Vietnam',
            user_rating_weighted: 4.8,
            authentic_review_count: 20,
          }),
          makeListing({
            id: 'ambig-2',
            item_id: 'item-ambig-2',
            item_slug: 'cellphones-com-vn',
            item_name: 'CellphoneS Vietnam',
            user_rating_weighted: 3.2,
            authentic_review_count: 20,
          }),
        ],
        business
      ),
      undefined,
      'ambiguous multiple distinct canonical organization items must not be blended'
    );
    assert.equal(
      computeBusinessAggregateRating(
        [
          makeListing({
            id: 'ambig-rated',
            item_id: 'item-ambig-rated',
            item_slug: 'cellphones-com-vn',
            item_name: 'CellphoneS Vietnam',
            user_rating_weighted: 4.8,
            authentic_review_count: 20,
          }),
          makeListing({
            id: 'ambig-unrated',
            item_id: 'item-ambig-unrated',
            item_slug: 'cellphones-com-vn',
            item_name: 'CellphoneS Vietnam',
            user_rating_weighted: null,
            average_rating: null,
            authentic_review_count: 0,
            total_reviews: 0,
          }),
        ],
        business
      ),
      undefined,
      'ambiguity with an unrated second matching organization item must still suppress attribution'
    );

    // Explicit ratingValue: null must not fall back to listings
    const explicitNullGraph = buildBusinessDetailJsonLd({
      business,
      listings,
      ratingValue: null,
      reviewCount: null,
    });
    const explicitNullOrg = explicitNullGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.equal(
      explicitNullOrg.aggregateRating,
      undefined,
      'explicit null ratingValue must suppress fallback to listings'
    );

    const serialized = serializeJsonLd(graph);
    assert.equal(
      /\/\s*10\b/i.test(serialized),
      false,
      'Organization JSON-LD must contain zero /10 references'
    );
  }

  // 5b. getPublicBusinessOrganizationRating loads independently of the 100-row
  // listing-card window and deduplicates item_id + master_product_id links by
  // canonical item_id from enrichment
  {
    const businessId = '11111111-1111-4111-8111-111111111111';
    const canonicalItemId = '33333333-3333-4333-8333-333333333333';
    const masterId = '44444444-4444-4444-8444-444444444444';

    const businessRow = {
      id: businessId,
      slug: 'cellphones-com-vn',
      name: 'CellphoneS Vietnam',
      legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
      primary_type: 'seller',
      business_roles: ['seller'],
      country_code: 'VN',
      website_url: 'https://cellphones.com.vn',
      primary_domain: 'cellphones.com.vn',
      additional_domains: [],
      logo_url: 'https://cellphones.com.vn/logo.png',
      description: 'Official retailer.',
      verification_status: 'verified',
      domain_verified_at: '2026-12-01T00:00:00.000Z',
      verified_at: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    };

    // 105 newer product listings followed by 2 older organization-owner listings
    // pointing to the SAME canonical item (one via item_id, one via master_product_id)
    const allListings: Record<string, unknown>[] = [];
    for (let i = 0; i < 105; i += 1) {
      allListings.push({
        id: `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`,
        business_id: businessId,
        item_id: null,
        master_product_id: null,
        merchant_id: null,
        listing_kind: 'product',
        relationship_role: 'seller',
        title: `Product ${i + 1}`,
        category_slug: 'dien-thoai',
        summary: null,
        website_url: null,
        address: null,
        province: null,
        price_vnd: 10_000_000,
        status: 'approved',
        created_at: `2026-12-10T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
        updated_at: '2026-12-10T00:00:00.000Z',
      });
    }
    allListings.push(
      {
        id: '66666666-6666-4666-8666-666666666661',
        business_id: businessId,
        item_id: canonicalItemId,
        master_product_id: null,
        merchant_id: null,
        listing_kind: 'organization',
        relationship_role: 'owner',
        title: 'CellphoneS Vietnam',
        category_slug: 'retailers',
        summary: null,
        website_url: 'https://cellphones.com.vn',
        address: null,
        province: null,
        price_vnd: null,
        status: 'approved',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: '66666666-6666-4666-8666-666666666662',
        business_id: businessId,
        item_id: null,
        master_product_id: masterId,
        merchant_id: null,
        listing_kind: 'organization',
        relationship_role: 'owner',
        title: 'CellphoneS Vietnam (Master Link)',
        category_slug: 'retailers',
        summary: null,
        website_url: 'https://cellphones.com.vn',
        address: null,
        province: null,
        price_vnd: null,
        status: 'approved',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      }
    );

    const itemsTable = [
      {
        id: canonicalItemId,
        slug: 'cellphones-com-vn',
        name: 'CellphoneS Vietnam',
        entity_type: 'organization',
        category_id: null,
        thumbnail: null,
        average_rating: 4.7,
        user_rating_weighted: 4.7,
        authentic_review_count: 20,
        total_reviews: 20,
        min_price: null,
      },
    ];
    const mastersTable = [
      {
        id: masterId,
        item_id: canonicalItemId,
        slug: 'cellphones-com-vn',
        name: 'CellphoneS Vietnam',
        entity_type: 'organization',
        category_id: null,
        thumbnail: null,
        average_rating: 4.7,
        user_rating_weighted: 4.7,
        authentic_review_count: 20,
        total_reviews: 20,
        min_price: null,
      },
    ];

    const createTableQuery = (table: string) => {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let limitCount: number | null = null;
      let rangeBounds: readonly [number, number] | null = null;

      const resolveRows = () => {
        const source =
          table === 'businesses'
            ? [businessRow]
            : table === 'business_listings'
              ? allListings
              : table === 'items'
                ? itemsTable
                : table === 'master_products'
                  ? mastersTable
                  : [];
        let rows = source.filter((r) => filters.every((fn) => fn(r)));
        if (rangeBounds) {
          rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
        } else if (limitCount !== null) {
          rows = rows.slice(0, limitCount);
        }
        return rows;
      };

      const query = {
        select: () => query,
        eq: (col: string, val: unknown) => {
          filters.push((row) => row[col] === val);
          return query;
        },
        in: (col: string, vals: readonly unknown[]) => {
          const allowed = new Set(vals);
          filters.push((row) => allowed.has(row[col]));
          return query;
        },
        order: () => query,
        limit: (n: number) => {
          limitCount = n;
          return query;
        },
        range: (from: number, to: number) => {
          rangeBounds = [from, to];
          return query;
        },
        maybeSingle: async () => ({
          data: resolveRows()[0] ?? null,
          error: null,
        }),
        then: (
          resolve: (value: { data: unknown; error: null }) => void,
          reject?: (err: unknown) => void
        ) =>
          Promise.resolve({ data: resolveRows(), error: null }).then(
            resolve,
            reject
          ),
      };
      return query;
    };

    const mockClient = {
      schema: () => ({
        from: (table: string) => createTableQuery(table),
      }),
    } as unknown as BusinessesClient;

    setBusinessesTestOverrides({ readClient: mockClient });
    try {
      const detail = await getPublicBusinessDetail('cellphones-com-vn');
      assert.ok(detail);
      assert.equal(
        detail.listings.length,
        100,
        'listing-card window is capped at the 100 newest rows'
      );
      assert.equal(
        detail.listings.some((l) => l.listing_kind === 'organization'),
        false,
        'older organization listing fell outside the 100-row card window'
      );

      const rating = await getPublicBusinessOrganizationRating(detail.business);
      assert.deepEqual(
        rating,
        {
          '@type': 'AggregateRating',
          ratingValue: 4.7,
          reviewCount: 20,
          bestRating: 5,
          worstRating: 1,
        },
        'organization rating must remain intact past 100 unrelated listings and deduplicate master/item links to 20 (not 40) reviews'
      );
    } finally {
      resetBusinessesTestOverrides();
    }

    // Partial page-read error on page 2 must return null instead of publishing an incomplete rating
    let pageCalls = 0;
    const partialErrorClient = {
      schema: () => ({
        from: () => {
          const query = {
            select: () => query,
            eq: () => query,
            order: () => query,
            range: async () => {
              pageCalls += 1;
              if (pageCalls === 1) {
                return {
                  data: Array.from({ length: 100 }, (_, idx) => ({
                    id: `77777777-7777-4777-8777-${String(idx + 1).padStart(12, '0')}`,
                    business_id: businessId,
                    item_id: canonicalItemId,
                    master_product_id: null,
                    merchant_id: null,
                    listing_kind: 'organization',
                    relationship_role: 'owner',
                    title: 'CellphoneS Vietnam',
                    category_slug: 'retailers',
                    summary: null,
                    website_url: null,
                    address: null,
                    province: null,
                    price_vnd: null,
                    status: 'approved',
                    created_at: '2026-12-01T00:00:00.000Z',
                    updated_at: '2026-12-01T00:00:00.000Z',
                  })),
                  error: null,
                };
              }
              return { data: null, error: { message: 'page 2 timeout' } };
            },
          };
          return query;
        },
      }),
    } as unknown as BusinessesClient;

    setBusinessesTestOverrides({ readClient: partialErrorClient });
    try {
      const partialRating = await getPublicBusinessOrganizationRating(
        makeBusiness({ id: businessId })
      );
      assert.equal(
        partialRating,
        null,
        'page-read failure on page 2 must return null instead of partial rating'
      );
      assert.equal(pageCalls, 2);
    } finally {
      resetBusinessesTestOverrides();
    }
  }

  // 6. Routable slugs ("na"/"none"), unverified domain sameAs gating, and strict 5-star guards
  {
    // Routable slug "na" keeps its canonical profile URL in Organization & BreadcrumbList
    const shortSlugGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({ slug: 'na', name: 'NA Corp' }),
      listings: [],
    });
    const shortOrg = shortSlugGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.equal(shortOrg.url, 'https://rate.vn/businesses/na');

    // Unverified domain (domain_verified_at: null) must NOT emit sameAs
    const unverifiedDomainGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({
        domain_verified_at: null,
        primary_domain: 'unverified-new-domain.vn',
        website_url: 'https://unverified-new-domain.vn',
        additional_domains: ['other.vn'],
      }),
      listings: [
        makeListing({
          listing_kind: 'product',
          relationship_role: 'seller',
          item_entity_type: 'product',
          user_rating_weighted: 4.9,
          authentic_review_count: 150,
        }),
      ],
    });
    const unverifiedOrg = unverifiedDomainGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.ok(unverifiedOrg);
    assert.equal(
      unverifiedOrg.sameAs,
      undefined,
      'unverified primary domain must not be emitted in sameAs'
    );
    assert.equal(
      unverifiedOrg.aggregateRating,
      undefined,
      'product listing reviews must not be attributed to Organization.aggregateRating'
    );

    // Off-domain website_url is excluded even when primary_domain is verified
    const offDomainGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({
        domain_verified_at: '2026-12-01T00:00:00.000Z',
        primary_domain: 'cellphones.com.vn',
        website_url: 'https://different-unverified.example.com/shop',
      }),
      listings: [],
    });
    const offDomainOrg = offDomainGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    assert.deepEqual(offDomainOrg.sameAs, ['https://cellphones.com.vn/']);

    // Unsafe logo & control-char breadcrumb labels fallback cleanly
    const unsafeFieldsGraph = buildBusinessDetailJsonLd({
      business: makeBusiness({
        legal_name: null,
        description: null,
        logo_url: 'http://insecure.example.com/logo.png',
        primary_domain: null,
        website_url: 'javascript:alert(1)',
        additional_domains: ['localhost', '127.0.0.1'],
      }),
      listings: [],
      homeLabel: '\u0000\u0007',
      directoryLabel: '\u001F',
    });
    const breadcrumbNode = unsafeFieldsGraph['@graph'].find(
      (node) => node['@type'] === 'BreadcrumbList'
    ) as { itemListElement: Array<{ name: string }> } | undefined;
    assert.ok(breadcrumbNode);
    assert.equal(breadcrumbNode.itemListElement[0]?.name, 'Rate');
    assert.equal(breadcrumbNode.itemListElement[1]?.name, 'Business Directory');

    const unsafeOrg = unsafeFieldsGraph['@graph'].find(
      (node) => node['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    const unsafePage = unsafeFieldsGraph['@graph'].find(
      (node) => node['@type'] === 'ProfilePage'
    ) as BusinessProfilePageJsonLdNode;
    assert.deepEqual(unsafePage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1'],
    });
    assert.equal(unsafeOrg.legalName, undefined);
    assert.equal(unsafeOrg.description, undefined);
    assert.equal(unsafeOrg.logo, undefined, 'non-HTTPS logo must be omitted');
    assert.equal(
      'image' in unsafeOrg,
      false,
      'non-HTTPS logo must not emit image'
    );
    assert.equal(unsafeOrg.sameAs, undefined);
    assert.equal(unsafeOrg.aggregateRating, undefined);

    // Rejects > 5, < 1, 0, non-approved status, non-organization entity, and zero reviewCount
    assert.equal(
      computeBusinessAggregateRating(
        [
          makeListing({
            user_rating_weighted: 9.2,
            authentic_review_count: 50,
          }),
          makeListing({
            id: 'low',
            item_id: 'item-low',
            user_rating_weighted: 0.5,
            authentic_review_count: 10,
          }),
          makeListing({
            id: 'pending-org',
            item_id: 'item-pending',
            status: 'pending_review',
            user_rating_weighted: 4.8,
            authentic_review_count: 10,
          }),
          makeListing({
            id: 'null-entity-type',
            item_id: 'item-null-entity',
            item_entity_type: null,
            user_rating_weighted: 4.8,
            authentic_review_count: 10,
          }),
          makeListing({
            id: 'zero-reviews',
            item_id: 'item-zero',
            user_rating_weighted: 4.5,
            authentic_review_count: 0,
            total_reviews: 0,
          }),
        ],
        makeBusiness()
      ),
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

  // 6b. Linked ProfilePage + #1059 ItemList (#listings) across vi/en/cs & hostile input hardening (#4055)
  {
    const business = makeBusiness();
    const mixedListings: PublicBusinessListing[] = [
      makeListing({
        id: 'list-valid-1',
        item_name: 'iPhone 16 Pro Max',
        title: 'Fallback Title 1',
        status: 'approved',
        public_href: '/smartphones/iphone-16-pro-max',
      }),
      // Duplicate canonical URL (locale-prefixed variant) must deduplicate
      makeListing({
        id: 'list-valid-1-dup',
        item_name: 'iPhone 16 Pro Max Duplicate',
        status: 'approved',
        public_href: '/en/smartphones/iphone-16-pro-max',
      }),
      makeListing({
        id: 'list-valid-2',
        item_name: null,
        title: 'Galaxy S25 Ultra',
        status: 'approved',
        public_href: '/cs/smartphones/galaxy-s25-ultra/',
      }),
      // Unapproved listings must be excluded
      makeListing({
        id: 'list-pending',
        item_name: 'Pending Phone',
        status: 'pending_review',
        public_href: '/smartphones/pending-phone',
      }),
      makeListing({
        id: 'list-draft',
        item_name: 'Draft Phone',
        status: 'draft',
        public_href: '/smartphones/draft-phone',
      }),
      // Hostile / invalid public_href values must be excluded
      makeListing({
        id: 'list-ext',
        item_name: 'External Phish',
        status: 'approved',
        public_href: 'https://evil.example/smartphones/x',
      }),
      makeListing({
        id: 'list-proto-rel',
        item_name: 'Proto Rel',
        status: 'approved',
        public_href: '//evil.example/smartphones/x',
      }),
      makeListing({
        id: 'list-traversal',
        item_name: 'Traversal',
        status: 'approved',
        public_href: '/smartphones/../admin',
      }),
      makeListing({
        id: 'list-dot-seg',
        item_name: 'Single Dot',
        status: 'approved',
        public_href: '/smartphones/.',
      }),
      makeListing({
        id: 'list-dot-mid',
        item_name: 'Mid Dot',
        status: 'approved',
        public_href: '/smartphones/./iphone-16',
      }),
      makeListing({
        id: 'list-encoded-dot',
        item_name: 'Encoded Dot',
        status: 'approved',
        public_href: '/smartphones/%2e',
      }),
      makeListing({
        id: 'list-inline-dotdot',
        item_name: 'Inline DotDot',
        status: 'approved',
        public_href: '/smartphones/phone..v2',
      }),
      makeListing({
        id: 'list-html-href',
        item_name: 'HTML Href',
        status: 'approved',
        public_href: '/smartphones/<script>alert(1)</script>',
      }),
      makeListing({
        id: 'list-proto-key',
        item_name: 'Proto Key',
        status: 'approved',
        public_href: '/smartphones/__proto__',
      }),
      makeListing({
        id: 'list-query',
        item_name: 'Query Href',
        status: 'approved',
        public_href: '/smartphones/pixel?utm=1',
      }),
      makeListing({
        id: 'list-hash',
        item_name: 'Hash Href',
        status: 'approved',
        public_href: '/smartphones/pixel#top',
      }),
      makeListing({
        id: 'list-self',
        item_name: 'Self Link',
        status: 'approved',
        public_href: '/businesses/cellphones-com-vn',
      }),
      makeListing({
        id: 'list-root',
        item_name: 'Root Link',
        status: 'approved',
        public_href: '/',
      }),
      makeListing({
        id: 'list-ctrl',
        item_name: 'Ctrl Href',
        status: 'approved',
        public_href: '/smartphones/bad\nline',
      }),
      makeListing({
        id: 'list-surrogate',
        item_name: 'Surrogate Href',
        status: 'approved',
        public_href: '/smartphones/\uD800',
      }),
      makeListing({
        id: 'list-null',
        item_name: 'No Href',
        status: 'approved',
        public_href: null,
      }),
    ];

    for (const locale of ['vi', 'en'] as const) {
      const enriched = buildBusinessDetailJsonLd({
        business,
        listings: mixedListings,
        locale,
        ratingValue: null,
        reviewCount: null,
      });
      assert.equal(enriched['@context'], 'https://schema.org');
      assert.equal(
        enriched['@graph'].length,
        4,
        `expected 4 linked nodes for locale=${locale}`
      );
      for (const node of enriched['@graph']) {
        assert.equal(
          '@context' in node,
          false,
          'nested @context must not appear in @graph nodes'
        );
      }
      const pageNode = enriched['@graph'][1] as BusinessProfilePageJsonLdNode;
      const orgNode = enriched['@graph'][2] as BusinessOrganizationJsonLdNode;
      const listNode = enriched[
        '@graph'
      ][3] as BusinessListingsItemListJsonLdNode;

      assert.equal(pageNode['@type'], 'ProfilePage');
      assert.equal(pageNode.inLanguage, locale);
      assert.deepEqual(pageNode.mainEntity, { '@id': orgNode['@id'] });
      assert.equal('areaServed' in orgNode, false);

      assert.equal(listNode['@type'], 'ItemList');
      assert.equal(
        listNode['@id'],
        'https://rate.vn/businesses/cellphones-com-vn#listings'
      );
      assert.deepEqual(listNode.about, { '@id': orgNode['@id'] });
      assert.equal(listNode.numberOfItems, 2);
      assert.equal(listNode.itemListElement.length, 2);
      assert.deepEqual(listNode.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'iPhone 16 Pro Max',
          url: 'https://rate.vn/smartphones/iphone-16-pro-max',
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Galaxy S25 Ultra',
          url: 'https://rate.vn/smartphones/galaxy-s25-ultra',
        },
      ]);
      for (const el of listNode.itemListElement) {
        assert.equal(
          'item' in el,
          false,
          '#1059 summary ItemList must not embed ListItem.item'
        );
      }
      const serialized = serializeJsonLd(enriched);
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(serialized),
        false,
        `serialized JSON-LD (${locale}) must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /https:\/\/rate\.vn\/(?:vi|en|cs)\//i.test(serialized),
        false,
        `serialized JSON-LD (${locale}) must never emit locale-prefixed URLs`
      );
    }

    // Cap #listings at 15 items when > 15 approved listings exist (and rejected .. items must not steal cap slots)
    const twentyListings = [
      makeListing({
        id: 'slot-thief-dotdot',
        item_name: 'Slot Thief',
        status: 'approved',
        public_href: '/smartphones/phone..v2',
      }),
      ...Array.from({ length: 20 }, (_, idx) =>
        makeListing({
          id: `cap-${idx + 1}`,
          item_name: `Catalog Item ${idx + 1}`,
          status: 'approved',
          public_href: `/smartphones/catalog-item-${idx + 1}`,
        })
      ),
    ];
    const cappedGraph = buildBusinessDetailJsonLd({
      business,
      listings: twentyListings,
      locale: 'en',
      ratingValue: null,
      reviewCount: null,
    });
    const cappedList = cappedGraph['@graph'].find(
      (node) => node['@type'] === 'ItemList'
    ) as BusinessListingsItemListJsonLdNode | undefined;
    assert.ok(cappedList);
    assert.equal(cappedList.numberOfItems, 15);
    assert.equal(cappedList.itemListElement.length, 15);

    // Prototype keys as business.slug must never resolve to /businesses/<proto-key>
    for (const protoSlug of ['__proto__', 'constructor', 'prototype']) {
      const protoGraph = buildBusinessDetailJsonLd({
        business: makeBusiness({ slug: protoSlug }),
        locale: 'en',
      });
      const protoPage = protoGraph['@graph'].find(
        (n) => n['@type'] === 'ProfilePage'
      ) as BusinessProfilePageJsonLdNode;
      const protoOrg = protoGraph['@graph'].find(
        (n) => n['@type'] === 'Organization'
      ) as BusinessOrganizationJsonLdNode;
      assert.equal(protoPage.url, 'https://rate.vn/businesses');
      assert.equal(protoOrg.url, 'https://rate.vn/businesses');
    }

    // Zero empty ItemList when all listings lack valid approved public_href
    const unapprovedOnlyGraph = buildBusinessDetailJsonLd({
      business,
      listings: [
        makeListing({
          id: 'unapproved-only',
          status: 'pending_review',
          public_href: '/smartphones/unapproved-phone',
        }),
        makeListing({
          id: 'no-href',
          status: 'approved',
          public_href: null,
        }),
      ],
      locale: 'en',
    });
    assert.equal(unapprovedOnlyGraph['@graph'].length, 3);
    assert.equal(
      unapprovedOnlyGraph['@graph'].some((n) => n['@type'] === 'ItemList'),
      false,
      'must never emit an empty ItemList'
    );

    // Invalid ISO dates (calendar rollover, epoch fallback, far future, control chars, lone surrogates)
    const invalidDates = [
      'not-a-date',
      '2026-02-30T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '1970-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00Z',
      '2026-12-01T00:00:00',
      '2026-12-01T00:00:00Z\n',
      '2026-12-01T00:00:00Z\u200B',
      '2026-12-01T\uD800Z',
      '',
    ];
    for (const badDate of invalidDates) {
      const badDateGraph = buildBusinessDetailJsonLd({
        business: makeBusiness({
          created_at: badDate,
          updated_at: badDate,
        }),
        locale: 'en',
      });
      const badPage = badDateGraph['@graph'].find(
        (n) => n['@type'] === 'ProfilePage'
      ) as BusinessProfilePageJsonLdNode;
      assert.equal(
        'dateCreated' in badPage,
        false,
        `must omit invalid dateCreated: ${JSON.stringify(badDate)}`
      );
      assert.equal(
        'dateModified' in badPage,
        false,
        `must omit invalid dateModified: ${JSON.stringify(badDate)}`
      );
    }

    // Throwing getters, prototype pollution, and sparse arrays never throw or leak
    const hostileBusiness = Object.create({
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z',
      logo_url: 'https://inherited.example.com/logo.png',
    }) as Record<string, unknown>;
    hostileBusiness.slug = 'hostile-biz';
    hostileBusiness.name = 'Hostile Biz';
    Object.defineProperty(hostileBusiness, 'description', {
      enumerable: true,
      get() {
        throw new Error('boom-desc');
      },
    });
    const holeWatch = createHoleWatch();
    const sparseListings = new Array(100_000) as PublicBusinessListing[];
    sparseListings[99_999] = makeListing({
      id: 'sparse-ok',
      item_name: 'Sparse Safe Item',
      status: 'approved',
      public_href: '/smartphones/sparse-safe',
    });
    const hostileGraph = buildBusinessDetailJsonLd({
      business: hostileBusiness as unknown as PublicBusinessProfile,
      listings: holeWatch.track(sparseListings),
      locale: '__proto__' as unknown as string,
    });
    holeWatch.assertNoHoleScan();
    const hostilePage = hostileGraph['@graph'].find(
      (n) => n['@type'] === 'ProfilePage'
    ) as BusinessProfilePageJsonLdNode;
    const hostileOrg = hostileGraph['@graph'].find(
      (n) => n['@type'] === 'Organization'
    ) as BusinessOrganizationJsonLdNode;
    const hostileList = hostileGraph['@graph'].find(
      (n) => n['@type'] === 'ItemList'
    ) as BusinessListingsItemListJsonLdNode;
    assert.equal(hostilePage.inLanguage, 'vi');
    assert.equal('dateCreated' in hostilePage, false);
    assert.equal('dateModified' in hostilePage, false);
    assert.equal('description' in hostilePage, false);
    assert.equal('logo' in hostileOrg, false);
    assert.equal('image' in hostileOrg, false);
    assert.equal('areaServed' in hostileOrg, false);
    assert.equal(hostileList.numberOfItems, 1);
    assert.equal(
      hostileList.itemListElement[0]?.url,
      'https://rate.vn/smartphones/sparse-safe'
    );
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
          item_slug: 'cellphones-com-vn',
          listing_kind: 'organization',
          relationship_role: 'owner',
          item_entity_type: 'organization',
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
    assert.match(
      detailPageSrc,
      /buildBusinessDetailJsonLd\(\{[\s\S]*?\blistings,[\s\S]*?\blocale:\s*lang,/,
      'businesses/[slug]/page.tsx must pass listings and locale to buildBusinessDetailJsonLd'
    );
    assert.ok(
      detailPageSrc.includes('getPublicBusinessOrganizationRating'),
      'businesses/[slug]/page.tsx must load organization rating independently of the listing-card limit'
    );
    assert.ok(
      detailPageSrc.includes('data-testid="business-organization-rating"'),
      'businesses/[slug]/page.tsx must render visible StarRating matching emitted aggregateRating'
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
    assert.ok(
      detailPageSrc.includes('buildHreflangAlternates'),
      'businesses/[slug]/page.tsx must use buildHreflangAlternates'
    );
    assert.equal(
      /\/(?:en|cs)\/businesses/.test(detailPageSrc),
      false,
      'businesses/[slug]/page.tsx must not emit /en/ or /cs/ hreflang URLs'
    );

    const directoryPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/businesses/page.tsx'),
      'utf8'
    );
    assert.ok(
      directoryPageSrc.includes('buildHreflangAlternates'),
      'businesses/page.tsx must use buildHreflangAlternates'
    );
    assert.equal(
      /\/(?:en|cs)\/businesses/.test(directoryPageSrc),
      false,
      'businesses/page.tsx must not emit /en/ or /cs/ hreflang URLs'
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

    const sitemapSrc = readFileSync(join(webSrcDir, 'app/sitemap.ts'), 'utf8');
    const capStart = sitemapSrc.lastIndexOf('return capSitemapEntries(');
    assert.ok(capStart > 0, 'sitemap.ts must call capSitemapEntries');
    const capTail = sitemapSrc.slice(capStart);
    assert.ok(
      capTail.indexOf('...businessEntries') > -1 &&
        capTail.indexOf('...productEntries') > -1 &&
        capTail.indexOf('...versusEntries') > -1 &&
        capTail.indexOf('...businessEntries') <
          capTail.indexOf('...productEntries') &&
        capTail.indexOf('...businessEntries') <
          capTail.indexOf('...versusEntries'),
      'businessEntries must appear before productEntries and versusEntries so tail capping cannot drop verified business profiles'
    );
  }

  console.log('✅ business SEO & sitemap suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
