import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHoleWatch } from './sparse-guard';
import { buildSitemapProductEntries, staticEntries } from '@/app/sitemap';
import type { SitemapLastModified } from '@/lib/sitemap-lastmod';
import { catalogPaginatedMetadata } from '../catalog-listing';
import { buildChainBranchesItemListJsonLd, serializeJsonLd } from '../seo';

const WEB_ROOT = join(import.meta.dirname, '..', '..', '..');

// 1. Sitemap static entries include /chains unconditionally and never duplicate it
{
  const nullEntries = staticEntries(null);
  const chainsEntriesNull = nullEntries.filter(
    (entry) => entry.url === 'https://rate.vn/chains'
  );
  assert.equal(
    chainsEntriesNull.length,
    1,
    'staticEntries(null) must emit https://rate.vn/chains exactly once'
  );
  assert.equal(chainsEntriesNull[0]!.changeFrequency, 'daily');
  assert.equal(chainsEntriesNull[0]!.priority, 0.86);

  const chainsDate = new Date('2026-12-10T08:30:00.000Z');
  const catalogDate = new Date('2026-12-12T00:00:00.000Z');
  const dates: SitemapLastModified = {
    latest: catalogDate,
    byCategory: new Map([
      ['chains', chainsDate],
      ['restaurants', new Date('2026-12-09T00:00:00.000Z')],
    ]),
    bySlug: new Map(),
  };
  const populatedEntries = staticEntries(dates);
  const chainsEntriesPopulated = populatedEntries.filter(
    (entry) => entry.url === 'https://rate.vn/chains'
  );
  assert.equal(
    chainsEntriesPopulated.length,
    1,
    'staticEntries(dates) must not duplicate https://rate.vn/chains via populatedWavePages'
  );
  assert.equal(
    (chainsEntriesPopulated[0]!.lastModified as Date).toISOString(),
    chainsDate.toISOString(),
    'https://rate.vn/chains must inherit the chains category lastmod date'
  );
}

// 2. Sitemap product entries emit canonical /chains/<slug> URLs with valid HTTPS images
{
  const entries = buildSitemapProductEntries({
    products: [
      {
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        model: 'highlands-coffee',
        category_id: null,
        metadata: { category_slug: 'chains' },
        updated_at: '2026-12-11T10:00:00.000Z',
      },
      {
        slug: 'cong-ca-phe',
        name: 'Cong Ca Phe',
        model: 'cong-ca-phe',
        category_id: null,
        metadata: { category_slug: 'chains' },
        updated_at: '2026-12-11T11:00:00.000Z',
      },
      {
        slug: '../escape',
        name: 'Bad Chain',
        model: 'bad',
        category_id: null,
        metadata: { category_slug: 'chains' },
        updated_at: '2026-12-11T12:00:00.000Z',
      },
    ],
    candidateProducts: [
      {
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        model: 'highlands-coffee',
        category_id: null,
        metadata: { category_slug: 'chains' },
        images: ['/img/chains/highlands.webp'],
      } as never,
    ],
    baseUrl: 'https://rate.vn',
  });

  assert.equal(entries.length, 2, 'unsafe chain slug must be dropped');
  assert.equal(entries[0]!.url, 'https://rate.vn/chains/highlands-coffee');
  assert.deepEqual(entries[0]!.images, [
    'https://rate.vn/img/chains/highlands.webp',
  ]);
  assert.equal(entries[1]!.url, 'https://rate.vn/chains/cong-ca-phe');
  assert.deepEqual(entries[1]!.images, [
    'https://rate.vn/api/v1/rate/og?type=product&amp;slug=cong-ca-phe&amp;locale=vi',
  ]);
}

// 3. buildChainBranchesItemListJsonLd emits valid #1059 summary ItemList linked to #entity and #webpage
{
  const jsonLd = buildChainBranchesItemListJsonLd({
    canonicalUrl: 'https://rate.vn/chains/highlands-coffee',
    chainName: 'Highlands Coffee',
    locale: 'vi',
    totalBranches: 42,
    branches: [
      {
        slug: 'highlands-coffee-le-loi-q1',
        name: 'Highlands Coffee Le Loi',
        display_name: 'Highlands Coffee Le Loi, Quan 1',
        category_slug: 'cafes',
      },
      {
        slug: 'highlands-coffee-le-loi-q1',
        name: 'Duplicate branch must be deduplicated',
        category_slug: 'cafes',
      },
      {
        slug: 'highlands-coffee-vincom-ba-trieu',
        name: 'Highlands Coffee Vincom Ba Trieu',
        category_slug: 'cafes',
      },
      {
        slug: 'highlands-coffee',
        name: 'Self link must be skipped',
        category_slug: 'chains',
      },
      {
        slug: 'bad-category-branch',
        name: 'Unknown Category',
        category_slug: 'not-a-category',
      },
      {
        slug: '../traversal',
        name: 'Traversal',
        category_slug: 'cafes',
      },
    ],
  });

  assert.ok(jsonLd !== null);
  assert.equal(jsonLd['@context'], 'https://schema.org');
  assert.equal(jsonLd['@type'], 'ItemList');
  assert.equal(
    jsonLd['@id'],
    'https://rate.vn/chains/highlands-coffee#branches'
  );
  assert.equal(
    jsonLd.url,
    'https://rate.vn/chains/highlands-coffee#chain-branches-section'
  );
  assert.equal(jsonLd.name, 'Chi nhánh Highlands Coffee');
  assert.equal(jsonLd.numberOfItems, 42);
  assert.deepEqual(jsonLd.about, {
    '@id': 'https://rate.vn/chains/highlands-coffee#entity',
  });
  assert.deepEqual(jsonLd.isPartOf, {
    '@id': 'https://rate.vn/chains/highlands-coffee#webpage',
  });
  assert.equal(jsonLd.itemListElement.length, 2);
  assert.deepEqual(jsonLd.itemListElement[0], {
    '@type': 'ListItem',
    position: 1,
    name: 'Highlands Coffee Le Loi, Quan 1',
    url: 'https://rate.vn/cafes/highlands-coffee-le-loi-q1',
  });
  assert.deepEqual(jsonLd.itemListElement[1], {
    '@type': 'ListItem',
    position: 2,
    name: 'Highlands Coffee Vincom Ba Trieu',
    url: 'https://rate.vn/cafes/highlands-coffee-vincom-ba-trieu',
  });

  // Strict #1059 summary contract and zero /10 ratings
  const serialized = serializeJsonLd(jsonLd);
  assert.equal(serialized.includes('"Product"'), false);
  assert.equal(serialized.includes('"LocalBusiness"'), false);
  assert.equal(serialized.includes('/10'), false);
  for (const item of jsonLd.itemListElement) {
    assert.equal(
      'item' in item,
      false,
      'summary ListItem must omit nested item'
    );
    assert.ok(item.url.startsWith('https://rate.vn/'));
  }
}

// 4. Localized titles (en, cs) and maxItems cap
{
  const branches = Array.from({ length: 20 }, (_, i) => ({
    slug: `branch-${i + 1}`,
    name: `Branch ${i + 1}`,
    category_slug: 'restaurants',
  }));
  const enLd = buildChainBranchesItemListJsonLd({
    canonicalUrl: 'https://rate.vn/chains/golden-gate',
    chainName: 'Golden Gate',
    locale: 'en',
    branches,
    totalBranches: 20,
    maxItems: 5,
  });
  assert.ok(enLd !== null);
  assert.equal(enLd.name, 'Golden Gate branches');
  assert.equal(enLd.itemListElement.length, 5);
  assert.equal(enLd.numberOfItems, 20);

  const csLd = buildChainBranchesItemListJsonLd({
    canonicalUrl: 'https://rate.vn/chains/golden-gate',
    chainName: 'Golden Gate',
    locale: 'cs',
    branches: branches.slice(0, 1),
  });
  assert.ok(csLd !== null);
  assert.equal(csLd.name, 'Pobočky Golden Gate');
  assert.equal(csLd.numberOfItems, 1);
}

// 5. Empty branches, invalid canonical URL, and hostile/adversarial inputs
{
  assert.equal(
    buildChainBranchesItemListJsonLd({
      canonicalUrl: 'https://rate.vn/chains/empty-chain',
      chainName: 'Empty Chain',
      branches: [],
      totalBranches: 0,
    }),
    null,
    'must return null instead of emitting an empty ItemList (#3166)'
  );

  assert.equal(
    buildChainBranchesItemListJsonLd({
      canonicalUrl: 'https://rate.vn/smartphones/iphone-16',
      chainName: 'Wrong Category',
      branches: [
        { slug: 'branch-a', name: 'Branch A', category_slug: 'cafes' },
      ],
    }),
    null,
    'non-/chains/ canonical URL must return null'
  );

  assert.equal(
    buildChainBranchesItemListJsonLd({
      canonicalUrl: 'https://rate.vn/chains',
      chainName: 'Root Chains',
      branches: [
        { slug: 'branch-a', name: 'Branch A', category_slug: 'cafes' },
      ],
    }),
    null,
    '/chains directory root must return null'
  );

  assert.equal(
    buildChainBranchesItemListJsonLd(null as never),
    null,
    'null input must return null'
  );

  // Revoked Proxy input and revoked Proxy branches array
  const { proxy: revokedInput, revoke: revokeInput } = Proxy.revocable({}, {});
  revokeInput();
  assert.equal(buildChainBranchesItemListJsonLd(revokedInput as never), null);

  const { proxy: revokedBranches, revoke: revokeBranches } = Proxy.revocable(
    [],
    {}
  );
  revokeBranches();
  assert.equal(
    buildChainBranchesItemListJsonLd({
      canonicalUrl: 'https://rate.vn/chains/test-chain',
      chainName: 'Test Chain',
      branches: revokedBranches as never,
    }),
    null
  );

  // Sparse array with hole watch + throwing getter + prototype keys + XSS + lone surrogates
  const watch = createHoleWatch();
  const sparse = new Array(10_000_000);
  sparse[9_999_999] = {
    slug: 'safe-branch',
    name: 'Safe </script><script>alert(1)</script> \uD800 Branch\u0007',
    category_slug: 'cafes',
  };
  const throwingEntry = {};
  Object.defineProperty(throwingEntry, 'slug', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  sparse[1] = throwingEntry;

  const ld = buildChainBranchesItemListJsonLd({
    canonicalUrl: 'https://rate.vn/chains/test-chain',
    chainName: 'Test \uD800 Chain',
    branches: watch.track(sparse) as never,
    totalBranches: -0,
    maxItems: Number.NaN,
  });
  assert.ok(ld !== null);
  assert.equal(ld.itemListElement.length, 1);
  assert.equal(ld.numberOfItems, 1);
  assert.equal(Object.is(ld.numberOfItems, -0), false);
  assert.equal(ld.name, 'Chi nhánh Test Chain');
  const serialized = serializeJsonLd(ld);
  assert.equal(serialized.includes('</script>'), false);
  assert.equal(serialized.includes('\uD800'), false);
  assert.equal(serialized.includes('\u0007'), false);
  watch.assertNoHoleScan();

  // Prototype-polluted / unsafe slug keys are rejected
  assert.equal(
    buildChainBranchesItemListJsonLd({
      canonicalUrl: 'https://rate.vn/chains/test-chain',
      chainName: 'Test Chain',
      branches: [
        { slug: '__proto__', name: 'Proto', category_slug: 'cafes' },
        { slug: 'constructor', name: 'Ctor', category_slug: 'cafes' },
        { slug: 'prototype', name: 'Prototype', category_slug: 'cafes' },
      ],
    }),
    null
  );
}

// 6. catalogPaginatedMetadata for /chains provides Twitter card + OpenGraph parity
{
  const page1 = catalogPaginatedMetadata({
    locale: 'vi',
    baseTitle: 'Chuỗi thương hiệu (25) | Rate.vn',
    baseDescription: 'Tổng hợp đánh giá các chuỗi thương hiệu tại Việt Nam.',
    rawSearch: {},
    canonicalUrl: 'https://rate.vn/chains',
  });
  assert.equal(page1.openGraph?.url, 'https://rate.vn/chains');
  assert.equal(page1.twitter?.card, 'summary_large_image');
  assert.equal(page1.twitter?.title, page1.title);
  assert.equal(page1.twitter?.description, page1.description);
  assert.ok(
    Array.isArray(page1.twitter?.images) && page1.twitter.images.length > 0
  );

  const page2 = catalogPaginatedMetadata({
    locale: 'en',
    baseTitle: 'Brand Chains (25) | Rate.vn',
    baseDescription: 'Verified reviews and branch ratings for brand chains.',
    rawSearch: { page: '2' },
    canonicalUrl: 'https://rate.vn/chains?page=2',
  });
  assert.equal(page2.isPaginated, true);
  assert.equal(page2.openGraph?.url, 'https://rate.vn/chains?page=2');
  assert.equal(page2.twitter?.card, 'summary_large_image');
  assert.match(page2.twitter?.title ?? '', /Page 2/);
}

// 7. Route contract checks: zero duplicate JSON-LD, Twitter parity, zero /10 or em/en-dashes
{
  const chainsListingSource = readFileSync(
    join(WEB_ROOT, 'src', 'app', '[locale]', 'chains', 'page.tsx'),
    'utf8'
  );
  assert.ok(
    chainsListingSource.includes('CategoryCatalogContent'),
    '/chains/page.tsx must delegate to CategoryCatalogContent for unified @graph JSON-LD'
  );
  assert.ok(
    chainsListingSource.includes('defaultCategorySlug="chains"') &&
      chainsListingSource.includes('basePath="/chains"'),
    '/chains/page.tsx must pass chains category and basePath'
  );
  assert.equal(
    chainsListingSource.includes('<JsonLd'),
    false,
    '/chains/page.tsx must not emit a duplicate <JsonLd> block'
  );
  assert.ok(
    chainsListingSource.includes('defaultTwitterCard'),
    '/chains/page.tsx must guarantee defaultTwitterCard parity'
  );

  const chainDetailSource = readFileSync(
    join(WEB_ROOT, 'src', 'app', '[locale]', 'chains', '[slug]', 'page.tsx'),
    'utf8'
  );
  assert.ok(
    chainDetailSource.includes('generateCategoryProductMetadata'),
    '/chains/[slug]/page.tsx must delegate base metadata to generateCategoryProductMetadata'
  );
  assert.ok(
    chainDetailSource.includes('defaultTwitterCard'),
    '/chains/[slug]/page.tsx must guarantee Twitter card parity'
  );
  assert.ok(
    chainDetailSource.includes('buildChainBranchesItemListJsonLd'),
    '/chains/[slug]/page.tsx must emit branch ItemList JSON-LD via buildChainBranchesItemListJsonLd'
  );
  assert.ok(
    chainDetailSource.includes('<JsonLd data={branchListJsonLd} />'),
    '/chains/[slug]/page.tsx must render branch ItemList via <JsonLd>'
  );
  assert.equal(
    chainDetailSource.includes('BreadcrumbList') &&
      chainDetailSource.includes("'@type': 'BreadcrumbList'"),
    false,
    '/chains/[slug]/page.tsx must not duplicate BreadcrumbList JSON-LD'
  );
  assert.equal(
    chainDetailSource.includes("'@type': 'Organization'"),
    false,
    '/chains/[slug]/page.tsx must not duplicate Organization JSON-LD'
  );

  for (const [label, src] of [
    ['chains/page.tsx', chainsListingSource],
    ['chains/[slug]/page.tsx', chainDetailSource],
  ] as const) {
    assert.equal(
      /\/10|[—–]/.test(src),
      false,
      `${label} must not contain /10 ratings or em/en-dashes`
    );
  }
}

console.log('✅ chains SEO and sitemap parity tests passed');
