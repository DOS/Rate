import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import ChainBranchesSection, {
  branchDetailHref,
  buildChainBranchesApiPath,
  filterDistrictsForProvince,
} from '../../components/item/ChainBranchesSection';
import RelatedItemsFields from '../../components/item/RelatedItemsFields';
import ReverseRelatedItemsSection from '../../components/item/ReverseRelatedItemsSection';
import {
  EMPTY_CHAIN_BRANCHES_PAYLOAD,
  EMPTY_PLACE_LOCATION_FACETS,
  getChainBranchCountsBatch,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  intersectItemIdFilters,
  normalizeChainBranchesPayload,
  normalizeChainSectorFacets,
  normalizePlaceLocationFacetsPayload,
  resolvePublishedChainItemBySlug,
  sanitizeChainBranchSort,
  type ChainBranchesClient,
  type ChainBranchesQuery,
  type GetChainBranchesOptions,
} from '../chain-branches';
import {
  buildChainBranchesHistoryUrl,
  DEFAULT_CHAIN_BRANCH_SORT,
  DEFAULT_CHAIN_BRANCHES_URL_STATE,
  hasChainBranchUrlParams,
  isDefaultChainBranchesUrlState,
  mergeChainBranchesSearchParams,
  parseChainBranchesUrlState,
  resolveChainBranchesMaxPage,
  syncChainBranchesHistory,
} from '../chain-branches-url';
import { getCategoryFilterSchema } from '../category-filters';
import { pickClientMessages } from '../client-messages';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import {
  applyItemRelationsToStructuredDataNode,
  buildItemRelationStructuredDataLinks,
  buildOrganizationStructuredData,
  buildPlaceStructuredData,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  serializeSafeJsonLd,
} from '../place-details';
import { EMPTY_ITEM_RELATIONS } from '../item-relations';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../rate-domain-core';
import { RateDataUnavailableError } from '../rate-api';
import {
  applySidebarDistrictSelect,
  applySidebarProvinceSelect,
  applySidebarSectorSelect,
} from '../sidebar-copy';
import type { MasterProduct } from '@repo/shared-data';
import {
  getRatingCriteria,
  getRatingCriteriaVersion,
  type ForwardItemRelation,
  type ItemRelationsPayload,
} from '@repo/shared-data/rules';
import {
  handleChainBranchesGet,
  parseChainBranchesQueryParams,
} from '../../server/rate/chain-branches-api';
import {
  parseCatalogLocationSectorFilters,
  resolveCatalogLocationSectorItemIds,
} from '../../server/rate/api-handler';
import { buildRateOpenApiSpec } from '../../server/rate/openapi';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const LOCALES = { vi: viMessages, en: enMessages, cs: csMessages } as const;

const CHAIN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_UUID_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const BRANCH_UUID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const DRAFT_BRANCH_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';

async function main() {
  console.warn('🧪 Chains & Place Location Taxonomy suite (DOS/Rate#2104)');

  // 1. Canonical 'chains' registration, routes, criteria v8, Organization JSON-LD, custom fields.
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 33);
  assert.deepEqual([...CHAIN_ORGANIZATION_CATEGORY_SLUGS], ['chains']);
  assert.equal(isCanonicalCategorySlug('chains'), true);
  assert.equal(isOrganizationCategorySlug('chains'), true);
  assert.equal(isPlaceCategorySlug('chains'), false);
  assert.equal(getRatingCriteriaVersion('chains'), 8);
  const chainCriteria = getRatingCriteria('chains');
  assert.deepEqual(
    chainCriteria.map((c) => c.key),
    ['consistency', 'quality', 'service_attitude', 'value', 'convenience']
  );
  assert.equal(
    chainCriteria.reduce((acc, c) => acc + c.weight, 0),
    100
  );
  assert.deepEqual(
    chainCriteria.filter((c) => c.required).map((c) => c.key),
    ['value']
  );

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const appLocaleDir = path.resolve(testDir, '../../app/[locale]');
  assert.ok(fs.existsSync(path.join(appLocaleDir, 'chains/page.tsx')));
  assert.ok(fs.existsSync(path.join(appLocaleDir, 'chains/[slug]/page.tsx')));
  assert.ok(
    fs.existsSync(
      path.resolve(
        testDir,
        '../../app/api/v1/rate/chains/[slug]/branches/route.ts'
      )
    )
  );

  const chainSchema = getCategoryFilterSchema('chains');
  assert.equal(chainSchema.directorySlug, 'organizations');
  assert.equal(chainSchema.priceRangeMillion.max, 0);

  const orgJsonLd = buildOrganizationStructuredData({
    name: 'Highlands Coffee',
    canonicalUrl: 'https://rate.vn/chains/highlands-coffee',
    officialWebsite: 'https://highlandscoffee.com.vn',
    foundingYear: 1999,
    headquarters: 'TP. Hồ Chí Minh',
    ratingValue: 4.2,
    ratingCount: 150,
  });
  assert.equal(orgJsonLd['@type'], 'Organization');
  assert.equal(orgJsonLd.foundingDate, '1999');

  const chainCustomRows = buildCustomFieldDisplayRows(
    {
      founded_year: 1999,
      headquarters: 'TP. Hồ Chí Minh',
      origin_type: 'domestic',
      primary_segment: 'F&B',
      official_website: 'https://highlandscoffee.com.vn',
    },
    'chains',
    'vi'
  );
  assert.equal(chainCustomRows.length, 5);

  // 2. Place Vietnamese location formatters preserve formatPlaceLocationBadge cleanly.
  assert.equal(
    formatPlaceLocationBadge('quan-1', 'ho-chi-minh'),
    'Quan 1, Ho Chi Minh'
  );
  assert.equal(
    formatVietnamProvinceLabel('ho-chi-minh', 'vi'),
    'TP. Hồ Chí Minh'
  );
  assert.equal(
    formatVietnamProvinceLabel('ho-chi-minh', 'en'),
    'Ho Chi Minh City'
  );
  assert.equal(formatVietnamProvinceLabel('ha-noi', 'vi'), 'Hà Nội');
  assert.equal(formatVietnamProvinceLabel('ha-noi', 'cs'), 'Hanoj');
  assert.equal(formatVietnamDistrictLabel('quan-1', 'vi'), 'Quận 1');
  assert.equal(formatVietnamDistrictLabel('quan-1', 'en'), 'District 1');
  assert.equal(
    formatVietnamDistrictLabel('hai-ba-trung', 'vi'),
    'Hai Bà Trưng'
  );
  assert.equal(
    formatPlaceLocationDisplay('quan-1', 'ho-chi-minh', 'vi'),
    'Quận 1, TP. Hồ Chí Minh'
  );
  assert.equal(
    formatPlaceLocationDisplay('ba-dinh', 'ha-noi', 'en'),
    'Ba Dinh, Hanoi'
  );

  // 3. Normalizers, intersectItemIdFilters & district-without-province guard.
  assert.equal(sanitizeChainBranchSort('  EXPERT_DESC '), 'expert_desc');
  assert.equal(sanitizeChainBranchSort('unknown'), 'rating_desc');

  assert.equal(intersectItemIdFilters(undefined, undefined), undefined);
  assert.deepEqual(intersectItemIdFilters([BRANCH_UUID_1], []), []);
  assert.deepEqual(
    intersectItemIdFilters(
      [BRANCH_UUID_2.toUpperCase(), BRANCH_UUID_1],
      [BRANCH_UUID_1, BRANCH_UUID_2]
    ),
    [BRANCH_UUID_1, BRANCH_UUID_2]
  );

  const normalizedBranches = normalizeChainBranchesPayload({
    total: 2,
    filtered_total: 1,
    limit: 500,
    offset: -10,
    provinces: [
      { code: 'ho-chi-minh', count: 2 },
      { code: '__proto__', count: 99 },
    ],
    districts: [
      { code: 'quan-1', province_code: 'ho-chi-minh', count: 1 },
      { code: 'bad!', province_code: 'ho-chi-minh', count: 1 },
    ],
    branches: [
      {
        item_id: BRANCH_UUID_1,
        slug: 'highlands-dong-khoi',
        name: 'Highlands Coffee Đồng Khởi',
        category_slug: 'cafes',
        thumbnail_url: 'javascript:alert(1)',
        rating_score: 4.5,
        user_rating_weighted: 4.4,
        authentic_review_count: 18,
        expert_rating: 4.2,
        expert_source_count: 1,
        address: '100 Đồng Khởi, Quận 1',
        province_code: 'ho-chi-minh',
        district_code: 'quan-1',
        price_min: 45000,
        price_max: 75000,
        price_tier: '$$',
        price_unit: 'vnd_per_person',
        opening_hours: '07:00-22:30',
        phone: '+84 28 3823 0000',
        star_rating: 4.5,
      },
      {
        item_id: 'not-a-uuid',
        slug: 'dropped',
        name: 'Dropped',
      },
    ],
  });
  assert.equal(normalizedBranches.limit, 100);
  assert.equal(normalizedBranches.offset, 0);
  assert.equal(normalizedBranches.provinces.length, 1);
  assert.equal(normalizedBranches.districts.length, 1);
  assert.equal(normalizedBranches.branches.length, 1);
  assert.equal(normalizedBranches.branches[0]?.thumbnail_url, null);

  // Legacy >5 (/2) and >10 (/20 user, /10 expert) rating scale normalization.
  const scaledBranches = normalizeChainBranchesPayload({
    total: 2,
    filtered_total: 2,
    limit: 24,
    offset: 0,
    provinces: [],
    districts: [],
    branches: [
      {
        item_id: BRANCH_UUID_1,
        slug: 'legacy-10pt',
        name: 'Legacy 10pt Branch',
        rating_score: 8.6,
        user_rating_weighted: 9,
        expert_rating: 8.4,
        star_rating: 8.2,
      },
      {
        item_id: BRANCH_UUID_2,
        slug: 'legacy-100pt',
        name: 'Legacy 100pt Branch',
        rating_score: 88,
        user_rating_weighted: 84,
        expert_rating: 84,
        star_rating: 90,
      },
    ],
  });
  assert.equal(scaledBranches.branches[0]?.rating_score, 4.3);
  assert.equal(scaledBranches.branches[0]?.user_rating_weighted, 4.5);
  assert.equal(scaledBranches.branches[0]?.expert_rating, 8.4);
  assert.equal(scaledBranches.branches[0]?.star_rating, 4.1);
  assert.equal(scaledBranches.branches[1]?.rating_score, 4.4);
  assert.equal(scaledBranches.branches[1]?.user_rating_weighted, 4.2);
  assert.equal(scaledBranches.branches[1]?.expert_rating, 8.4);
  assert.equal(scaledBranches.branches[1]?.star_rating, 4.5);

  const normalizedPlaceFacets = normalizePlaceLocationFacetsPayload({
    provinces: [{ code: 'ha-noi', count: 5 }],
    districts: [{ code: 'hoan-kiem', province_code: 'ha-noi', count: 3 }],
  });
  assert.equal(normalizedPlaceFacets.provinces[0]?.count, 5);
  assert.equal(normalizedPlaceFacets.districts[0]?.code, 'hoan-kiem');

  const normalizedSectors = normalizeChainSectorFacets([
    {
      sector_slug: 'cafes',
      sector_name: 'Quán cà phê',
      chain_count: 4,
      branch_count: 42,
    },
    {
      sector_slug: 'restaurants',
      sector_name: 'Nhà hàng',
      chain_count: 0,
      branch_count: 0,
    },
  ]);
  assert.equal(normalizedSectors.length, 1);
  assert.equal(normalizedSectors[0]?.sector_slug, 'cafes');

  // 4. RPC readers: province/district forwarding, missing-schema degradation, hard DB error throws.
  const recordedRpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const mockRpcClient: ChainBranchesClient = {
    rpc: async (fn, args = {}) => {
      recordedRpcs.push({ fn, args });
      if (fn === 'get_chain_branches') {
        return {
          data: {
            total: 1,
            filtered_total: 1,
            limit: 24,
            offset: 0,
            provinces: [{ code: 'ho-chi-minh', count: 1 }],
            districts: [
              { code: 'quan-1', province_code: 'ho-chi-minh', count: 1 },
            ],
            branches: [normalizedBranches.branches[0]],
          },
          error: null,
        };
      }
      if (fn === 'get_place_location_facets') {
        return { data: normalizedPlaceFacets, error: null };
      }
      if (fn === 'get_place_item_ids_by_location') {
        return { data: [BRANCH_UUID_1], error: null };
      }
      if (fn === 'get_chain_sector_facets') {
        return { data: normalizedSectors, error: null };
      }
      if (fn === 'get_chain_item_ids_by_sector') {
        return { data: [CHAIN_UUID], error: null };
      }
      return { data: null, error: null };
    },
    from: () => {
      throw new Error('not used');
    },
  };

  // Passing district without province must strip p_district_code!
  await getChainBranches(
    CHAIN_UUID,
    { provinceCode: null, districtCode: 'quan-1', sort: 'expert_desc' },
    { client: mockRpcClient }
  );
  assert.equal(recordedRpcs[0]?.fn, 'get_chain_branches');
  assert.equal(recordedRpcs[0]?.args.p_province_code, undefined);
  assert.equal(recordedRpcs[0]?.args.p_district_code, undefined);

  await getChainBranches(
    CHAIN_UUID,
    { provinceCode: 'ho-chi-minh', districtCode: 'quan-1' },
    { client: mockRpcClient }
  );
  assert.equal(recordedRpcs[1]?.args.p_province_code, 'ho-chi-minh');
  assert.equal(recordedRpcs[1]?.args.p_district_code, 'quan-1');

  const facetsRes = await getPlaceLocationFacets('cafes', 'ha-noi', {
    client: mockRpcClient,
  });
  assert.equal(facetsRes.provinces[0]?.code, 'ha-noi');
  assert.deepEqual(
    await getPlaceItemIdsByLocation('cafes', 'ho-chi-minh', 'quan-1', {
      client: mockRpcClient,
    }),
    [BRANCH_UUID_1]
  );
  assert.equal(
    (await getChainSectorFacets({ client: mockRpcClient })).length,
    1
  );
  assert.deepEqual(
    await getChainItemIdsBySector('cafes', { client: mockRpcClient }),
    [CHAIN_UUID]
  );

  // Missing-schema codes degrade cleanly to empty structures.
  const missingSchemaClient: ChainBranchesClient = {
    rpc: async () => ({
      data: null,
      error: { code: '42883', message: 'function does not exist' },
    }),
    from: () => {
      throw new Error('not used');
    },
  };
  assert.deepEqual(
    await getChainBranches(CHAIN_UUID, {}, { client: missingSchemaClient }),
    EMPTY_CHAIN_BRANCHES_PAYLOAD
  );
  assert.deepEqual(
    await getPlaceLocationFacets('cafes', null, {
      client: missingSchemaClient,
    }),
    EMPTY_PLACE_LOCATION_FACETS
  );
  assert.deepEqual(
    await getPlaceItemIdsByLocation('cafes', 'ha-noi', null, {
      client: missingSchemaClient,
    }),
    []
  );
  assert.deepEqual(
    await getChainSectorFacets({ client: missingSchemaClient }),
    []
  );
  assert.deepEqual(
    await getChainItemIdsBySector('cafes', { client: missingSchemaClient }),
    []
  );

  // Real DB outage throws RateDataUnavailableError.
  const brokenDbClient: ChainBranchesClient = {
    rpc: async () => ({
      data: null,
      error: { code: '57014', message: 'statement timeout' },
    }),
    from: () => {
      throw new Error('not used');
    },
  };
  await assert.rejects(
    () => getChainBranches(CHAIN_UUID, {}, { client: brokenDbClient }),
    RateDataUnavailableError
  );

  // 5. resolvePublishedChainItemBySlug & getChainBranchCountsBatch.
  const recordedRelationOrders: string[] = [];
  const makeStubQuery = (
    handler: (
      table: string,
      filters: Record<string, unknown>
    ) => {
      data: unknown;
      error: { code?: string; message: string } | null;
    }
  ): ChainBranchesClient => ({
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const q: ChainBranchesQuery = {
        select: () => q,
        eq: (col, val) => {
          filters[col] = val;
          return q;
        },
        in: (col, vals) => {
          filters[col] = vals;
          return q;
        },
        order: (col) => {
          if (table === 'item_relations') {
            recordedRelationOrders.push(col);
          }
          return q;
        },
        range: () => q,
        maybeSingle: async () => handler(table, filters),
        then: (onfulfilled, onrejected) =>
          Promise.resolve(
            handler(table, filters) as {
              data: unknown[] | null;
              error: { code?: string; message: string } | null;
            }
          ).then(onfulfilled, onrejected),
      };
      return q;
    },
  });

  const nonChainClient = makeStubQuery((table) =>
    table === 'items'
      ? {
          data: {
            id: CHAIN_UUID,
            slug: 'vinhomes',
            name: 'Vinhomes',
            category_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          },
          error: null,
        }
      : { data: { id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2' }, error: null }
  );
  assert.equal(
    await resolvePublishedChainItemBySlug('vinhomes', {
      client: nonChainClient,
    }),
    null
  );

  // DOS/Rate#2182: resolvePublishedChainItemBySlug resolves both 'chains' and 'banks' Items
  // and degrades cleanly when the categories/items schema is missing.
  const BANK_UUID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const CHAINS_CAT_UUID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
  const BANKS_CAT_UUID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
  const chainsAndBanksClient = makeStubQuery((table, filters) => {
    if (table === 'categories') {
      return {
        data: [
          { id: CHAINS_CAT_UUID, slug: 'chains' },
          { id: BANKS_CAT_UUID, slug: 'banks' },
        ],
        error: null,
      };
    }
    if (table === 'items') {
      if (filters.slug === 'highlands-coffee') {
        return {
          data: {
            id: CHAIN_UUID,
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            category_id: CHAINS_CAT_UUID,
          },
          error: null,
        };
      }
      if (filters.slug === 'vietcombank') {
        return {
          data: {
            id: BANK_UUID,
            slug: 'vietcombank',
            name: 'Vietcombank',
            category_id: BANKS_CAT_UUID,
          },
          error: null,
        };
      }
      return {
        data: {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          slug: 'vinhomes',
          name: 'Vinhomes',
          category_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        },
        error: null,
      };
    }
    return { data: [], error: null };
  });
  assert.deepEqual(
    await resolvePublishedChainItemBySlug('highlands-coffee', {
      client: chainsAndBanksClient,
    }),
    {
      id: CHAIN_UUID,
      slug: 'highlands-coffee',
      name: 'Highlands Coffee',
      categorySlug: 'chains',
    }
  );
  assert.deepEqual(
    await resolvePublishedChainItemBySlug('vietcombank', {
      client: chainsAndBanksClient,
    }),
    {
      id: BANK_UUID,
      slug: 'vietcombank',
      name: 'Vietcombank',
      categorySlug: 'banks',
    }
  );
  assert.equal(
    await resolvePublishedChainItemBySlug('vinhomes', {
      client: chainsAndBanksClient,
    }),
    null
  );
  const missingCategorySchemaClient = makeStubQuery(() => ({
    data: null,
    error: {
      code: '42P01',
      message: 'relation "rate.categories" does not exist',
    },
  }));
  assert.equal(
    await resolvePublishedChainItemBySlug('vietcombank', {
      client: missingCategorySchemaClient,
    }),
    null
  );

  const validChainClient = makeStubQuery((table, filters) => {
    if (table === 'categories') {
      return {
        data: { id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2' },
        error: null,
      };
    }
    if (table === 'items') {
      // Branch publication verification query (`in('id', sourceChunk)`).
      if (Array.isArray(filters.id)) {
        assert.equal(filters.status, 'published');
        return {
          data: [{ id: BRANCH_UUID_1 }, { id: BRANCH_UUID_2 }],
          error: null,
        };
      }
      // Chain slug lookup must filter by published status + chains category_id.
      assert.equal(filters.status, 'published');
      assert.equal(filters.category_id, 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2');
      return {
        data: [
          {
            id: CHAIN_UUID,
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            category_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
          },
        ],
        error: null,
      };
    }
    // Duplicate source_item_id on BRANCH_UUID_1 -> deduped, and
    // DRAFT_BRANCH_UUID (omitted from published items above) -> excluded!
    return {
      data: [
        { target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_1 },
        { target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_1 },
        { target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_2 },
        { target_item_id: CHAIN_UUID, source_item_id: DRAFT_BRANCH_UUID },
      ],
      error: null,
    };
  });
  const branchCounts = await getChainBranchCountsBatch(
    ['highlands-coffee', 'constructor', 'prototype', '__proto__'],
    { client: validChainClient }
  );
  assert.equal(branchCounts['highlands-coffee'], 2);
  assert.equal(Object.getPrototypeOf(branchCounts), null);
  assert.equal(Object.hasOwn(branchCounts, 'constructor'), false);
  assert.equal(branchCounts.constructor, undefined);
  assert.deepEqual(recordedRelationOrders, [
    'target_item_id',
    'source_item_id',
  ]);

  // 6. GET /api/v1/rate/chains/[slug]/branches handler & OpenAPI coverage.
  const badQuery = parseChainBranchesQueryParams(
    new URLSearchParams({ sort: 'evil_sort' })
  );
  assert.equal(badQuery.ok, false);

  const districtNoProvQuery = parseChainBranchesQueryParams(
    new URLSearchParams({ district: 'quan-1', limit: '24', offset: '0' })
  );
  assert.equal(districtNoProvQuery.ok, true);
  if (districtNoProvQuery.ok) {
    assert.equal(districtNoProvQuery.params.provinceCode, null);
    assert.equal(districtNoProvQuery.params.districtCode, null);
  }

  const badSlugRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/..bad/branches'),
    { params: Promise.resolve({ slug: '..bad' }) }
  );
  assert.equal(badSlugRes.status, 400);

  const badLimitRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=500'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) }
  );
  assert.equal(badLimitRes.status, 400);

  const notFoundRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/missing-chain/branches'),
    { params: Promise.resolve({ slug: 'missing-chain' }) },
    {
      resolveChain: async () => null,
    }
  );
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.headers.get('Access-Control-Allow-Origin'), '*');

  let capturedApiReadOpts: GetChainBranchesOptions = {};
  const okRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?province=ho-chi-minh&district=quan-1&sort=rating_desc&limit=24&offset=0'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async (slug) => ({
        id: CHAIN_UUID,
        slug,
        name: 'Highlands Coffee',
      }),
      readBranches: async (_id, opts) => {
        capturedApiReadOpts = { ...opts };
        return normalizedBranches;
      },
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(capturedApiReadOpts.provinceCode, 'ho-chi-minh');
  assert.equal(capturedApiReadOpts.districtCode, 'quan-1');
  const okJson = (await okRes.json()) as {
    ok: boolean;
    chain: { slug: string; category_slug?: string };
    data: { branches: Array<{ slug: string }> };
  };
  assert.equal(okJson.ok, true);
  assert.equal(okJson.chain.slug, 'highlands-coffee');
  assert.equal(okJson.chain.category_slug, 'chains');
  assert.equal(okJson.data.branches[0]?.slug, 'highlands-dong-khoi');

  const bankBranchesRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/vietcombank/branches?province=ho-chi-minh'
    ),
    { params: Promise.resolve({ slug: 'vietcombank' }) },
    {
      resolveChain: async (slug) => ({
        id: BANK_UUID,
        slug,
        name: 'Vietcombank',
        categorySlug: 'banks',
      }),
      readBranches: async () => normalizedBranches,
    }
  );
  assert.equal(bankBranchesRes.status, 200);
  const bankBranchesJson = (await bankBranchesRes.json()) as {
    ok: boolean;
    chain: { id: string; slug: string; name: string; category_slug: string };
  };
  assert.equal(bankBranchesJson.ok, true);
  assert.equal(bankBranchesJson.chain.slug, 'vietcombank');
  assert.equal(bankBranchesJson.chain.category_slug, 'banks');

  // parseCatalogLocationSectorFilters + resolveCatalogLocationSectorItemIds bankType coverage (#2182).
  assert.deepEqual(
    parseCatalogLocationSectorFilters('banks', { bankType: ' DIGITAL_BANK ' }),
    {
      ok: true,
      filters: {
        provinceCode: null,
        districtCode: null,
        sectorSlug: null,
        bankType: 'digital_bank',
      },
    }
  );
  assert.equal(
    parseCatalogLocationSectorFilters('all', { bankType: 'state_owned' }).ok,
    true
  );
  assert.equal(
    parseCatalogLocationSectorFilters('smartphones', {
      bankType: 'state_owned',
    }).ok,
    false
  );
  assert.equal(
    parseCatalogLocationSectorFilters('banks', { bankType: 'invalid_type' }).ok,
    false
  );
  assert.deepEqual(
    await resolveCatalogLocationSectorItemIds(
      'all',
      {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sectorSlug: null,
        bankType: 'state_owned',
      },
      {
        getPlaceItemIdsByLocation: async () => [BANK_UUID, BRANCH_UUID_1],
        getBankItemIdsByType: async (t) =>
          t === 'state_owned' ? [BANK_UUID, CHAIN_UUID] : [],
      }
    ),
    [BANK_UUID]
  );

  const openApi = buildRateOpenApiSpec('https://rate.vn');
  assert.ok(
    openApi.paths['/api/v1/rate/chains/{slug}/branches']?.get,
    'OpenAPI must document GET /api/v1/rate/chains/{slug}/branches'
  );

  // 7. ChainBranchesSection, ReverseRelatedItemsSection (mode="chain") & RelatedItemsFields SSR.
  assert.deepEqual(
    filterDistrictsForProvince(
      [
        { code: 'quan-1', province_code: 'ho-chi-minh', count: 5 },
        { code: 'hoan-kiem', province_code: 'ha-noi', count: 3 },
      ],
      'ho-chi-minh'
    ).map((d) => d.code),
    ['quan-1']
  );
  assert.equal(
    buildChainBranchesApiPath('highlands-coffee', {
      provinceCode: null,
      districtCode: 'quan-1',
      sort: 'rating_desc',
      limit: 24,
      offset: 0,
    }).includes('district='),
    false,
    'API URL helper must omit district when province is null'
  );
  assert.equal(
    branchDetailHref({ slug: 'highlands-dong-khoi', category_slug: 'cafes' }),
    '/cafes/highlands-dong-khoi'
  );

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = LOCALES[locale] as unknown as Record<string, unknown>;

    const branchesHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ChainBranchesSection, {
          chainSlug: 'highlands-coffee',
          chainName: 'Highlands Coffee',
          initialData: {
            ...normalizedBranches,
            total: 30,
            filtered_total: 30,
            limit: 24,
          },
          locale,
        })
      )
    );
    assert.ok(branchesHtml.includes('data-testid="chain-branches-section"'));
    assert.ok(branchesHtml.includes('/cafes/highlands-dong-khoi'));
    assert.ok(branchesHtml.includes('data-testid="chain-branches-pagination"'));
    assert.equal(
      branchesHtml.includes('data-testid="chain-branches-clear-filters"'),
      false,
      `${locale}: default SSR render hides clear-filters action until a filter is active`
    );
    assert.equal(
      branchesHtml.includes('/10'),
      false,
      `${locale}: ChainBranchesSection must follow Rule 8 without /10 leakage`
    );
    if (locale === 'vi') {
      assert.ok(branchesHtml.includes('Điểm tổng hợp cao nhất'));
      assert.ok(branchesHtml.includes('Điểm chuyên gia cao nhất'));
      assert.ok(branchesHtml.includes('TP. Hồ Chí Minh'));
      assert.ok(branchesHtml.includes('Quận 1, TP. Hồ Chí Minh'));
    }

    // Empty branches degrades cleanly to ''.
    const emptyBranchesHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ChainBranchesSection, {
          chainSlug: 'empty-chain',
          chainName: 'Empty Chain',
          initialData: EMPTY_CHAIN_BRANCHES_PAYLOAD,
          locale,
        })
      )
    );
    assert.equal(emptyBranchesHtml, '');

    // ReverseRelatedItemsSection in mode="chain" suppresses part_of_chain card grid
    // while keeping aggregated Track Record KPIs clearly separated.
    const chainTrackRecordHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ReverseRelatedItemsSection, {
          reverse: [],
          reverseStats: [
            {
              relation_type: 'part_of_chain',
              reverse_label_vi: 'Chi nhánh thuộc chuỗi',
              reverse_label_en: 'Chain Branches',
              display_order: 5,
              item_count: 48,
              relation_count: 48,
              avg_user_rating: 4.3,
              avg_expert_rating: 4.1,
              total_authentic_reviews: 620,
            },
          ],
          entityName: 'Highlands Coffee',
          locale,
          excludeListRelationTypes: ['part_of_chain'],
          mode: 'chain',
        })
      )
    );
    assert.ok(
      chainTrackRecordHtml.includes(
        'data-testid="reverse-related-items-section"'
      )
    );
    assert.ok(chainTrackRecordHtml.includes('620'));
    assert.ok(chainTrackRecordHtml.includes('48'));
    if (locale === 'vi') {
      assert.ok(chainTrackRecordHtml.includes('Chi nhánh trực thuộc'));
      assert.equal(
        chainTrackRecordHtml.includes('Dự án liên kết'),
        false,
        'chain Track Record must not use Real Estate project wording'
      );
    }

    // Branch page RelatedItemsFields part_of_chain links directly to /chains/<slug>.
    const forwardChainHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(RelatedItemsFields, {
          locale,
          forward: [
            {
              id: 'rel-chain-1',
              relation_type: 'part_of_chain',
              forward_label_vi: 'Thuộc chuỗi thương hiệu',
              forward_label_en: 'Part of Chain',
              is_clickable_field: true,
              display_order: 5,
              role_label: null,
              phase_or_scope: null,
              is_primary: true,
              sort_order: 0,
              confidence: 1,
              source_url: null,
              item: {
                id: CHAIN_UUID,
                item_key: 'chains:highlands-coffee',
                slug: 'highlands-coffee',
                name: 'Highlands Coffee',
                brand: 'Highlands Coffee',
                category_slug: 'chains',
                category_name: 'Chuỗi thương hiệu',
                entity_type: 'organization',
                thumbnail: null,
                expert_rating: 4.1,
                user_rating_weighted: 4.2,
                rating_score: 4.2,
                authentic_review_count: 95,
              },
            },
          ],
        })
      )
    );
    assert.ok(forwardChainHtml.includes('/chains/highlands-coffee'));
  }

  // 8. Sidebar nested Province -> District & Sector URL mutation helpers.
  const placeParams = new URLSearchParams(
    'rel_part_of_chain=highlands-coffee&q=latte'
  );
  applySidebarDistrictSelect(placeParams, 'quan-1');
  assert.equal(
    placeParams.get('district'),
    null,
    'cannot set district without province'
  );
  applySidebarProvinceSelect(placeParams, 'ho-chi-minh');
  assert.equal(placeParams.get('province'), 'ho-chi-minh');
  applySidebarDistrictSelect(placeParams, 'quan-1');
  assert.equal(placeParams.get('district'), 'quan-1');
  assert.equal(placeParams.get('rel_part_of_chain'), 'highlands-coffee');
  // Switching province clears district automatically.
  applySidebarProvinceSelect(placeParams, 'ha-noi');
  assert.equal(placeParams.get('province'), 'ha-noi');
  assert.equal(placeParams.get('district'), null);

  const sectorParams = new URLSearchParams('q=coffee');
  applySidebarSectorSelect(sectorParams, 'cafes');
  assert.equal(sectorParams.get('sector'), 'cafes');
  applySidebarSectorSelect(sectorParams, 'cafes');
  assert.equal(sectorParams.get('sector'), null);

  // 9. Client message isolation: chainBranches stays off generic productDetail HTML.
  const productDetailScoped = pickClientMessages(
    viMessages as unknown as Record<string, unknown>,
    'productDetail'
  );
  assert.equal(productDetailScoped.chainBranches, undefined);
  const chainDetailScoped = pickClientMessages(
    viMessages as unknown as Record<string, unknown>,
    'chainDetail'
  );
  assert.ok(chainDetailScoped.chainBranches);

  // 10. Organization SEO metadata strings across vi/en/cs avoid retail stock wording.
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const pd = (
      LOCALES[locale] as unknown as {
        productDetail: Record<string, string>;
      }
    ).productDetail;
    assert.ok(pd.metaDescOrganization?.includes('{name}'));
    assert.ok((pd.ogDescOrganization ?? '').length > 20);
    assert.equal(
      /còn hàng|in stock|skladem|lịch sử giá|price history|historii cen/i.test(
        `${pd.metaDescOrganization} ${pd.ogDescOrganization}`
      ),
      false,
      `${locale}: organization metadata must avoid retail stock/price-history copy`
    );
  }

  // 11. ChainBranchesSection URL query parsing, validation, replaceState sync, and clear-filters reset (DOS/Rate#2167).
  const facetProvinces = [
    { code: 'ho-chi-minh', count: 55 },
    { code: 'ha-noi', count: 12 },
  ] as const;
  const facetDistricts = [
    { code: 'quan-1', province_code: 'ho-chi-minh', count: 30 },
    { code: 'quan-3', province_code: 'ho-chi-minh', count: 10 },
    { code: 'hoan-kiem', province_code: 'ha-noi', count: 12 },
  ] as const;
  const parseOpts = {
    provinces: facetProvinces,
    districts: facetDistricts,
    total: 67,
    pageSize: 24,
  } as const;

  // Valid params normalize cleanly and preserve bounded page within matching facet.
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=HO-CHI-MINH&district=QUAN-1&sort=EXPERT_DESC&page=2',
      parseOpts
    ),
    {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sort: 'expert_desc',
      page: 2,
    }
  );

  // Unknown province clears both province and district; invalid sort/page fall back safely.
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=unknown-city&district=quan-1&sort=evil_sort&page=0',
      parseOpts
    ),
    DEFAULT_CHAIN_BRANCHES_URL_STATE
  );

  // District without province or belonging to another province is cleared.
  assert.deepEqual(
    parseChainBranchesUrlState('?district=quan-1&page=-3', parseOpts),
    DEFAULT_CHAIN_BRANCHES_URL_STATE
  );
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=ha-noi&district=quan-1&sort=name_asc&page=abc',
      parseOpts
    ),
    {
      provinceCode: 'ha-noi',
      districtCode: null,
      sort: 'name_asc',
      page: 1,
    }
  );

  // Unsafe keys and fractional/non-numeric/overflow pages clamp safely to active facet bounds.
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=__proto__&district=constructor&page=1.5',
      parseOpts
    ),
    DEFAULT_CHAIN_BRANCHES_URL_STATE
  );
  assert.equal(
    resolveChainBranchesMaxPage({
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-3',
      provinces: facetProvinces,
      districts: facetDistricts,
      total: 67,
      pageSize: 24,
    }),
    1
  );
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=ho-chi-minh&district=quan-3&page=9',
      parseOpts
    ),
    {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-3',
      sort: DEFAULT_CHAIN_BRANCH_SORT,
      page: 1,
    }
  );
  assert.deepEqual(
    parseChainBranchesUrlState(
      '?province=ho-chi-minh&page=999999999999999999999',
      parseOpts
    ),
    {
      provinceCode: 'ho-chi-minh',
      districtCode: null,
      sort: DEFAULT_CHAIN_BRANCH_SORT,
      page: 3,
    }
  );

  // Serialization omits defaults and preserves unrelated query params and hash.
  const mergedParams = mergeChainBranchesSearchParams(
    '?utm_source=newsletter&province=ha-noi&district=hoan-kiem&page=3',
    {
      provinceCode: 'ho-chi-minh',
      districtCode: null,
      sort: 'reviews_desc',
      page: 1,
    }
  );
  assert.equal(mergedParams.get('utm_source'), 'newsletter');
  assert.equal(mergedParams.get('province'), 'ho-chi-minh');
  assert.equal(mergedParams.get('district'), null);
  assert.equal(mergedParams.get('sort'), 'reviews_desc');
  assert.equal(mergedParams.get('page'), null);

  assert.equal(
    buildChainBranchesHistoryUrl(
      {
        pathname: '/chains/highlands-coffee',
        search: '?utm_source=fb&province=ho-chi-minh&sort=name_asc&page=2',
        hash: '#chain-branches-section',
      },
      DEFAULT_CHAIN_BRANCHES_URL_STATE
    ),
    '/chains/highlands-coffee?utm_source=fb#chain-branches-section'
  );

  // replaceState helper preserves history.state, ignores default URLs without branch params,
  // cleans stale params, and resets cleanly on clear-filters.
  const replaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockHistory = {
    state: { scrollKey: 'abc' },
    replaceState: (
      data: unknown,
      _unused: string,
      url?: string | URL | null
    ) => {
      replaceCalls.push({ state: data, url });
    },
  };

  assert.equal(
    syncChainBranchesHistory(
      {
        pathname: '/chains/highlands-coffee',
        search: '?utm_source=fb',
        hash: '#chain-branches-section',
      },
      mockHistory,
      DEFAULT_CHAIN_BRANCHES_URL_STATE
    ),
    false,
    'default state with no branch params must not trigger redundant replaceState'
  );
  assert.equal(replaceCalls.length, 0);

  assert.equal(
    syncChainBranchesHistory(
      {
        pathname: '/chains/highlands-coffee',
        search:
          '?utm_source=fb&province=ho-chi-minh&district=bad&sort=bad&page=1',
        hash: '#chain-branches-section',
      },
      mockHistory,
      {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sort: 'rating_desc',
        page: 1,
      }
    ),
    true
  );
  assert.deepEqual(replaceCalls[0], {
    state: { scrollKey: 'abc' },
    url: '/chains/highlands-coffee?utm_source=fb&province=ho-chi-minh#chain-branches-section',
  });

  // Clear-filters strips all branch query params while keeping unrelated params and hash.
  assert.equal(
    syncChainBranchesHistory(
      {
        pathname: '/chains/highlands-coffee',
        search:
          '?utm_source=fb&province=ho-chi-minh&district=quan-1&sort=expert_desc&page=2',
        hash: '#chain-branches-section',
      },
      mockHistory,
      DEFAULT_CHAIN_BRANCHES_URL_STATE
    ),
    true
  );
  assert.deepEqual(replaceCalls[1], {
    state: { scrollKey: 'abc' },
    url: '/chains/highlands-coffee?utm_source=fb#chain-branches-section',
  });
  assert.equal(hasChainBranchUrlParams('?utm_source=fb'), false);
  assert.equal(hasChainBranchUrlParams('?utm_source=fb&page=2'), true);
  assert.equal(
    isDefaultChainBranchesUrlState(DEFAULT_CHAIN_BRANCHES_URL_STATE),
    true
  );

  // ISR & accessibility guard: ChainBranchesSection stays strictly client-side (no useSearchParams),
  // chains/[slug]/page.tsx keeps revalidate = 300, and locales + >=44px tap target are present.
  const chainPageSrc = fs.readFileSync(
    path.join(appLocaleDir, 'chains/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(chainPageSrc.includes('export const revalidate = 300;'));
  const sectionSrc = fs.readFileSync(
    path.resolve(testDir, '../../components/item/ChainBranchesSection.tsx'),
    'utf8'
  );
  assert.equal(sectionSrc.includes('useSearchParams'), false);
  assert.ok(sectionSrc.includes('window.location.search'));
  assert.ok(
    sectionSrc.includes('window.history.replaceState') ||
      sectionSrc.includes('syncChainBranchesHistory')
  );
  assert.ok(sectionSrc.includes('data-testid="chain-branches-clear-filters"'));
  assert.ok(sectionSrc.includes("minHeight: '44px'"));

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const cb = (
      LOCALES[locale] as unknown as {
        chainBranches: Record<string, string>;
      }
    ).chainBranches;
    assert.ok(
      typeof cb.chainBranchesClearFilters === 'string' &&
        cb.chainBranchesClearFilters.length > 0,
      `${locale}: chainBranches.chainBranchesClearFilters must be defined`
    );
  }

  // 9. Sitemap per-category versus coverage across all canonical categories (DOS/Rate#2175).
  {
    const { buildSitemapVersusEntries } = await import('../../app/sitemap');
    const totalCategories = ALL_CANONICAL_CATEGORY_SLUGS.length;

    const makeSitemapTestProduct = (
      categorySlug: string,
      index: number,
      ratingScore: number | null
    ): MasterProduct => ({
      id: `mp-2175-${categorySlug}-${index}`,
      slug: `${categorySlug}-entity-${index}`,
      name: `${categorySlug} Entity ${index}`,
      brand: `Brand ${index}`,
      model: `${categorySlug}-${index}`,
      model_key: `${categorySlug}:entity-${index}`,
      category_id: `cat-${categorySlug}`,
      min_price: 1_000_000,
      max_price: 2_000_000,
      merchant_count: 3,
      rating_score: ratingScore,
      user_rating_weighted: ratingScore,
      average_rating: ratingScore,
      authentic_review_count: ratingScore ? 20 - index : 0,
      total_reviews: ratingScore ? 20 - index : 0,
      expert_rating: ratingScore ? 8.5 : null,
      status: 'published',
      specifications: { category_slug: categorySlug },
      key_specs: {},
      metadata: { category_slug: categorySlug },
      has_5g: false,
      colors: [],
      images: [],
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-15T00:00:00Z',
    });

    // Seed 2 items in every canonical category (plus 2 extra in smartphones
    // and 2 unrated items in 'chains' to verify unrated fallback without starvation).
    const allCategoryProducts: MasterProduct[] = [];
    for (const cat of ALL_CANONICAL_CATEGORY_SLUGS) {
      const scoreA = cat === 'chains' ? null : 4.8;
      const scoreB = cat === 'chains' ? null : 4.5;
      allCategoryProducts.push(makeSitemapTestProduct(cat, 1, scoreA));
      allCategoryProducts.push(makeSitemapTestProduct(cat, 2, scoreB));
      if (cat === 'smartphones') {
        allCategoryProducts.push(makeSitemapTestProduct(cat, 3, 4.4));
        allCategoryProducts.push(makeSitemapTestProduct(cat, 4, 4.3));
      }
    }

    const fullVersus = buildSitemapVersusEntries({
      products: allCategoryProducts,
      maxPairsPerCategory: 6,
      maxTotalVersusUrls: 1_000,
    });

    // Every single canonical category gets versus coverage.
    for (const cat of ALL_CANONICAL_CATEGORY_SLUGS) {
      const catUrls = fullVersus.filter((entry) =>
        new URL(entry.url).pathname.includes(`${cat}-entity-`)
      );
      assert.ok(
        catUrls.length >= 1,
        `expected at least 1 versus URL for category ${cat}`
      );
      // Category isolation: both sides in each URL must belong to the same category.
      for (const entry of catUrls) {
        const versusSegment = new URL(entry.url).pathname.replace(
          /^\/compare\//,
          ''
        );
        const [sideA, sideB] = versusSegment.split('-vs-');
        assert.ok(sideA && sideA.startsWith(`${cat}-entity-`), entry.url);
        assert.ok(sideB && sideB.startsWith(`${cat}-entity-`), entry.url);
        assert.ok(
          sideA.toLowerCase() <= sideB.toLowerCase(),
          `expected canonical sorted order in ${entry.url}`
        );
      }
    }

    // Smartphones with 4 items produces all C(4,2) = 6 pairs (beyond legacy 3-pair limit).
    const smartphoneVersus = fullVersus.filter((entry) =>
      new URL(entry.url).pathname.includes('smartphones-entity-')
    );
    assert.equal(smartphoneVersus.length, 6);

    // Deterministic ordering across repeated calls.
    const secondRun = buildSitemapVersusEntries({
      products: allCategoryProducts,
      maxPairsPerCategory: 6,
      maxTotalVersusUrls: 1_000,
    });
    assert.deepEqual(
      fullVersus.map((e) => e.url),
      secondRun.map((e) => e.url)
    );

    // Fair round-robin cap: N URLs across N populated categories gives 1 URL per category.
    const cappedFair = buildSitemapVersusEntries({
      products: allCategoryProducts,
      maxPairsPerCategory: 6,
      maxTotalVersusUrls: totalCategories,
    });
    assert.equal(cappedFair.length, totalCategories);
    for (const cat of ALL_CANONICAL_CATEGORY_SLUGS) {
      assert.equal(
        cappedFair.filter((entry) =>
          new URL(entry.url).pathname.includes(`${cat}-entity-`)
        ).length,
        1,
        `capped budget of ${totalCategories} must allocate 1 fair slot to ${cat}`
      );
    }

    // Categories with < 2 items and empty/zero bounds never throw or emit invalid pairs.
    const singlePerCat = ALL_CANONICAL_CATEGORY_SLUGS.map((cat) =>
      makeSitemapTestProduct(cat, 1, 4.7)
    );
    assert.deepEqual(
      buildSitemapVersusEntries({
        products: singlePerCat,
      }),
      []
    );
    assert.deepEqual(
      buildSitemapVersusEntries({
        products: allCategoryProducts,
        maxTotalVersusUrls: 0,
      }),
      []
    );
    assert.deepEqual(
      buildSitemapVersusEntries({
        products: allCategoryProducts,
        maxPairsPerCategory: 0,
      }),
      []
    );
  }

  // 10. Chain/branch (parentOrganization / branchOf), RE developer/contractor JSON-LD & XSS safety (DOS/Rate#2175).
  {
    const makeRelation = (
      overrides: Omit<Partial<ForwardItemRelation>, 'item'> & {
        relation_type: ForwardItemRelation['relation_type'];
        item: Partial<ForwardItemRelation['item']> & {
          id: string;
          slug: string;
          name: string;
        };
      }
    ): ForwardItemRelation => ({
      id: overrides.id ?? `rel-${overrides.relation_type}-${overrides.item.id}`,
      relation_type: overrides.relation_type,
      forward_label_vi: overrides.forward_label_vi ?? 'Liên kết',
      forward_label_en: overrides.forward_label_en ?? 'Related',
      is_clickable_field: overrides.is_clickable_field ?? true,
      display_order: overrides.display_order ?? 1,
      role_label: overrides.role_label ?? null,
      phase_or_scope: overrides.phase_or_scope ?? null,
      is_primary: overrides.is_primary ?? true,
      sort_order: overrides.sort_order ?? 0,
      confidence: overrides.confidence ?? 1,
      source_url: overrides.source_url ?? null,
      item: {
        id: overrides.item.id,
        item_key: overrides.item.item_key ?? null,
        slug: overrides.item.slug,
        name: overrides.item.name,
        brand: overrides.item.brand ?? null,
        category_slug: overrides.item.category_slug ?? null,
        category_name: overrides.item.category_name ?? null,
        entity_type: overrides.item.entity_type ?? 'organization',
        thumbnail: overrides.item.thumbnail ?? null,
        expert_rating: overrides.item.expert_rating ?? null,
        user_rating_weighted: overrides.item.user_rating_weighted ?? null,
        rating_score: overrides.item.rating_score ?? null,
        authentic_review_count: overrides.item.authentic_review_count ?? 0,
      },
    });

    const chainRel = makeRelation({
      relation_type: 'part_of_chain',
      forward_label_en: 'Part of Chain',
      item: {
        id: CHAIN_UUID,
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        category_slug: 'chains',
      },
    });

    // LocalBusiness subtypes (CafeOrCoffeeShop, Restaurant, Hotel, Dentist) emit both branchOf and parentOrganization.
    const cafeJsonLd = buildPlaceStructuredData({
      name: 'Highlands Coffee Đồng Khởi',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/highlands-dong-khoi',
      ratingValue: 4.5,
      ratingCount: 18,
      itemRelations: {
        forward: [chainRel, chainRel],
        reverse: [],
        reverse_stats: [],
      },
    });
    assert.equal(cafeJsonLd['@type'], 'CafeOrCoffeeShop');
    assert.deepEqual(cafeJsonLd.branchOf, {
      '@type': 'Organization',
      name: 'Highlands Coffee',
      url: 'https://rate.vn/chains/highlands-coffee',
    });
    assert.deepEqual(cafeJsonLd.parentOrganization, {
      '@type': 'Organization',
      name: 'Highlands Coffee',
      url: 'https://rate.vn/chains/highlands-coffee',
    });

    // EducationalOrganization (english-centers) & Organization / BankOrCreditUnion emit parentOrganization only (no branchOf).
    const eduJsonLd = buildPlaceStructuredData({
      name: 'ILA Quận 1',
      categorySlug: 'english-centers',
      canonicalUrl: 'https://rate.vn/english-centers/ila-quan-1',
      itemRelations: [
        makeRelation({
          relation_type: 'part_of_chain',
          item: {
            id: CHAIN_UUID,
            slug: 'ila-vietnam',
            name: 'ILA Vietnam',
            category_slug: 'chains',
          },
        }),
      ],
    });
    assert.equal(eduJsonLd['@type'], 'EducationalOrganization');
    assert.equal('branchOf' in eduJsonLd, false);
    assert.deepEqual(eduJsonLd.parentOrganization, {
      '@type': 'Organization',
      name: 'ILA Vietnam',
      url: 'https://rate.vn/chains/ila-vietnam',
    });

    const bankOrgJsonLd = buildOrganizationStructuredData({
      name: 'Vietcombank HCM',
      canonicalUrl: 'https://rate.vn/chains/vietcombank-hcm',
      schemaType: 'BankOrCreditUnion',
      itemRelations: [chainRel],
    });
    assert.equal(bankOrgJsonLd['@type'], 'BankOrCreditUnion');
    assert.equal('branchOf' in bankOrgJsonLd, false);
    assert.equal('additionalProperty' in bankOrgJsonLd, false);
    assert.deepEqual(bankOrgJsonLd.parentOrganization, {
      '@type': 'Organization',
      name: 'Highlands Coffee',
      url: 'https://rate.vn/chains/highlands-coffee',
    });

    // Real-estate project (Residence) emits additionalProperty for Developer/Contractor/Manager
    // without invalid branchOf, parentOrganization, brand, manufacturer, founder, organizer, or provider.
    const reRelations: ItemRelationsPayload = {
      forward: [
        makeRelation({
          relation_type: 'developed_by',
          forward_label_en: 'Developer',
          item: {
            id: '11111111-1111-4111-8111-111111111111',
            slug: 'vinhomes',
            name: 'Vinhomes',
            category_slug: 'real-estate-developers',
          },
        }),
        makeRelation({
          relation_type: 'built_by',
          forward_label_en: 'Contractor',
          item: {
            id: '22222222-2222-4222-8222-222222222222',
            slug: 'coteccons',
            name: 'Coteccons',
            category_slug: 'real-estate-contractors',
          },
        }),
        makeRelation({
          relation_type: 'managed_by',
          forward_label_en: 'Property Manager',
          item: {
            id: '33333333-3333-4333-8333-333333333333',
            slug: 'vinhomes-management',
            name: 'Vinhomes Management',
            category_slug: 'property-management',
          },
        }),
        // Even if part_of_chain is erroneously present on Residence, never emit branchOf/parentOrganization.
        chainRel,
      ],
      reverse: [],
      reverse_stats: [],
    };
    const reProjectJsonLd = buildPlaceStructuredData({
      name: 'Vinhomes Grand Park',
      categorySlug: 'real-estate-projects',
      canonicalUrl: 'https://rate.vn/real-estate-projects/vinhomes-grand-park',
      itemRelations: reRelations,
    });
    assert.equal(reProjectJsonLd['@type'], 'Residence');
    for (const forbiddenProp of [
      'branchOf',
      'parentOrganization',
      'brand',
      'manufacturer',
      'founder',
      'organizer',
      'provider',
    ]) {
      assert.equal(
        forbiddenProp in reProjectJsonLd,
        false,
        `Residence must not emit invalid property ${forbiddenProp}`
      );
    }
    assert.deepEqual(reProjectJsonLd.additionalProperty, [
      {
        '@type': 'PropertyValue',
        propertyID: 'developed_by',
        name: 'Developer',
        value: 'Vinhomes',
        url: 'https://rate.vn/real-estate-developers/vinhomes',
      },
      {
        '@type': 'PropertyValue',
        propertyID: 'built_by',
        name: 'Contractor',
        value: 'Coteccons',
        url: 'https://rate.vn/real-estate-contractors/coteccons',
      },
      {
        '@type': 'PropertyValue',
        propertyID: 'managed_by',
        name: 'Property Manager',
        value: 'Vinhomes Management',
        url: 'https://rate.vn/property-management/vinhomes-management',
      },
    ]);

    // Service (issued_by + cross-relation dedup) & Product (made_by + cross-relation dedup) nodes.
    const serviceJsonLd = applyItemRelationsToStructuredDataNode(
      {
        '@type': 'Service',
        name: 'VPBank StepUp',
        url: 'https://rate.vn/credit-cards/vpbank-stepup',
      },
      [
        makeRelation({
          relation_type: 'issued_by',
          item: {
            id: '44444444-4444-4444-8444-444444444444',
            slug: 'vpbank',
            name: 'VPBank',
            category_slug: 'banks',
          },
        }),
        makeRelation({
          relation_type: 'developed_by',
          item: {
            id: '44444444-4444-4444-8444-444444444444',
            slug: 'vpbank',
            name: 'VPBank',
            category_slug: 'banks',
          },
        }),
      ]
    );
    assert.deepEqual(serviceJsonLd.provider, {
      '@type': 'Organization',
      name: 'VPBank',
      url: 'https://rate.vn/banks/vpbank',
    });

    const productJsonLd = applyItemRelationsToStructuredDataNode(
      {
        '@type': 'Product',
        name: 'iPhone 17 Pro',
        url: 'https://rate.vn/smartphones/iphone-17-pro',
      },
      [
        makeRelation({
          relation_type: 'made_by',
          item: {
            id: '55555555-5555-4555-8555-555555555555',
            slug: 'apple',
            name: 'Apple',
            category_slug: 'chains',
          },
        }),
        makeRelation({
          relation_type: 'built_by',
          item: {
            id: '55555555-5555-4555-8555-555555555555',
            slug: 'apple',
            name: 'Apple',
            category_slug: 'chains',
          },
        }),
      ]
    );
    assert.deepEqual(productJsonLd.manufacturer, {
      '@type': 'Organization',
      name: 'Apple',
      url: 'https://rate.vn/chains/apple',
    });

    // Self-reference guard: exact URL self-links and URL-less selfSlug links are excluded,
    // while same-slug cross-category branch -> chain links remain intact.
    const selfRefChainJsonLd = buildOrganizationStructuredData({
      name: 'Highlands Coffee',
      canonicalUrl: 'https://rate.vn/chains/highlands-coffee',
      itemRelations: [chainRel],
    });
    assert.equal('parentOrganization' in selfRefChainJsonLd, false);

    const sameSlugBranchJsonLd = buildPlaceStructuredData({
      name: 'Highlands Coffee Flagship',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/highlands-coffee',
      itemRelations: [chainRel],
    });
    assert.deepEqual(sameSlugBranchJsonLd.branchOf, {
      '@type': 'Organization',
      name: 'Highlands Coffee',
      url: 'https://rate.vn/chains/highlands-coffee',
    });

    const urlLessSelfLinks = buildItemRelationStructuredDataLinks({
      schemaType: 'Product',
      selfSlug: 'apple',
      itemRelations: [
        makeRelation({
          relation_type: 'made_by',
          item: {
            id: '55555555-5555-4555-8555-555555555559',
            slug: 'apple',
            name: 'Apple',
            category_slug: null,
          },
        }),
      ],
    });
    assert.equal('manufacturer' in urlLessSelfLinks, false);

    // Missing/empty relations emit zero relation fields, and malformed slugs omit url safely.
    const emptyCafeJsonLd = buildPlaceStructuredData({
      name: 'Standalone Cafe',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/standalone-cafe',
      itemRelations: EMPTY_ITEM_RELATIONS,
    });
    assert.equal('branchOf' in emptyCafeJsonLd, false);
    assert.equal('parentOrganization' in emptyCafeJsonLd, false);
    assert.equal('additionalProperty' in emptyCafeJsonLd, false);

    const xssChainLinks = buildItemRelationStructuredDataLinks({
      schemaType: 'CafeOrCoffeeShop',
      itemRelations: [
        makeRelation({
          relation_type: 'part_of_chain',
          item: {
            id: '66666666-6666-4666-8666-666666666666',
            slug: '../evil-slug',
            name: 'Cafe & Bar </script><script>alert(1)</script>',
            category_slug: 'chains',
          },
        }),
        makeRelation({
          relation_type: 'part_of_chain',
          item: {
            id: '77777777-7777-4777-8777-777777777777',
            slug: 'blank-name',
            name: '   ',
            category_slug: 'chains',
          },
        }),
      ],
    });
    assert.deepEqual(xssChainLinks.branchOf, {
      '@type': 'Organization',
      name: 'Cafe & Bar </script><script>alert(1)</script>',
    });
    const serialized = serializeSafeJsonLd({
      '@context': 'https://schema.org',
      '@graph': [reProjectJsonLd, xssChainLinks],
    });
    assert.equal(serialized.includes('</script>'), false);
    assert.equal(serialized.includes('<'), false);
    assert.equal(serialized.includes('>'), false);
    assert.equal(serialized.includes('&'), false);
    assert.ok(serialized.includes('\\u003c/script\\u003e'));
    assert.ok(serialized.includes('\\u0026'));
    assert.equal(serializeSafeJsonLd(undefined), 'null');
    assert.ok(
      Buffer.byteLength(serialized, 'utf8') < 2048,
      'compact JSON-LD graph must stay well below perf HTML budget'
    );
  }

  console.warn(
    '✅ Chains & Place Location Taxonomy suite passed (DOS/Rate#2104, #2167, #2175)'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
