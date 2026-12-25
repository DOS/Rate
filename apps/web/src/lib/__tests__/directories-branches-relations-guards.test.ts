import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  BANK_TYPE_CODES,
  HOSTING_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDER_TYPE_CODES,
} from '@repo/shared-data/rules';
import {
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  normalizeBankTypeFacets,
  type BankDirectoryClient,
} from '@/lib/bank-directory';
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
  type ChainBranchesClient,
} from '@/lib/chain-branches';
import {
  buildChainBranchesHistoryUrl,
  DEFAULT_CHAIN_BRANCHES_URL_STATE,
  hasChainBranchUrlParams,
  isDefaultChainBranchesUrlState,
  mergeChainBranchesSearchParams,
  parseChainBranchesUrlState,
  resolveChainBranchesMaxPage,
  sanitizeChainBranchSort,
  syncChainBranchesHistory,
} from '@/lib/chain-branches-url';
import {
  canonicalVersusOrder,
  compareTarget,
  dedupeCompareTargets,
  inPairOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  lookupSlugAnyCase,
  parseCompareToken,
  pickItemVariant,
  planVersusRoute,
  productFromProductAnswer,
  versusAliasRedirect,
  versusHref,
} from '@/lib/item-compare';
import {
  catalogRowSlug,
  countBrandsByItem,
  countCatalogEntriesByCategory,
  displayPlaceBrand,
  groupRowsByItem,
  hasDistinctVariantPrices,
  itemSizeChips,
  resolveVariantLabelKind,
  sitemapRowsByItem,
  sortItemRows,
  sumCountsByItemRow,
  type ItemCatalogRow,
  type ItemLinkInput,
} from '@/lib/item-directory';
import {
  EMPTY_ITEM_RELATIONS,
  isItemRelationsMissingSchemaError,
  normalizeCategoryRelationFacets,
  normalizeItemRelationsPayload,
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
  sanitizeRelationSourceUrl,
  sanitizeRelationUuid,
} from '@/lib/item-relations';
import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  filterMerchantDirectory,
  merchantDirectoryFilterParams,
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
  summarizeMerchantDirectory,
} from '@/lib/merchant-directory';
import {
  buildMerchantDirectoryHistoryUrl,
  DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
  hasMerchantDirectoryUrlParams,
  isDefaultMerchantDirectoryUrlState,
  mergeMerchantDirectorySearchParams,
  parseMerchantDirectoryUrlState,
  syncMerchantDirectoryHistory,
} from '@/lib/merchant-directory-url';
import { RateDataUnavailableError } from '@/lib/rate-api';
import type { MerchantSummary } from '@/lib/rate-domain';
import {
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
  normalizeHostingProviderTypeFacets,
  normalizeTelecomProviderTypeFacets,
  type ServiceProviderDirectoryClient,
} from '@/lib/service-provider-directory';
import { createHoleWatch, type HoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const VALID_UUID_A = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_B = '22222222-2222-4222-8222-222222222222';

function makeSparse<T>(
  watch: HoleWatch,
  entries: ReadonlyArray<readonly [number, T]>,
  length = 10_000_000
): T[] {
  const arr = new Array<T>(length);
  for (const [idx, value] of entries) {
    arr[idx] = value;
  }
  return watch.track(arr);
}

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function createThrowingGetterRecord(
  keys: readonly string[]
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(record, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`boom:${key}`);
      },
    });
  }
  return record;
}

describe('chain-branches guards', () => {
  it('handles revoked proxies, throwing getters, and sparse arrays without probing holes', () => {
    const revoked = createRevokedProxy({});
    assert.deepEqual(
      normalizeChainBranchesPayload(revoked),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );
    assert.deepEqual(
      normalizePlaceLocationFacetsPayload(revoked),
      EMPTY_PLACE_LOCATION_FACETS
    );
    assert.deepEqual(normalizeChainSectorFacets(revoked), []);
    assert.deepEqual(
      intersectItemIdFilters(
        createRevokedProxy([]) as unknown as readonly string[]
      ),
      []
    );

    const watch = createHoleWatch();
    const sparseBranches = makeSparse<unknown>(watch, [
      [
        0,
        {
          item_id: VALID_UUID_A,
          slug: 'highlands-q1',
          name: 'Highlands Q1 \uD800',
          rating_score: 4.5,
          authentic_review_count: 1e30,
          price_min: 1e30,
          price_max: -0,
        },
      ],
      [
        1,
        createThrowingGetterRecord(['item_id', 'slug', 'name', 'rating_score']),
      ],
    ]);
    const sparseProvinces = makeSparse<unknown>(watch, [
      [0, { code: 'hcm', count: 1e30 }],
      [1, { code: '__proto__', count: 5 }],
    ]);
    const sparseDistricts = makeSparse<unknown>(watch, [
      [0, { code: 'quan-1', province_code: 'hcm', count: -0 }],
    ]);

    const payload = normalizeChainBranchesPayload({
      total: 1e30,
      filtered_total: Number.POSITIVE_INFINITY,
      limit: -5,
      offset: -0,
      branches: sparseBranches,
      provinces: sparseProvinces,
      districts: sparseDistricts,
    });

    assert.equal(payload.branches.length, 1);
    assert.equal(payload.branches[0]?.name, 'Highlands Q1');
    assert.equal(
      payload.branches[0]?.authentic_review_count,
      Number.MAX_SAFE_INTEGER
    );
    assert.equal(payload.branches[0]?.price_min, null);
    assert.equal(payload.branches[0]?.price_max, null);
    assert.equal(payload.total, Number.MAX_SAFE_INTEGER);
    assert.equal(Object.is(payload.offset, 0), true);
    assert.deepEqual(payload.provinces, [
      { code: 'hcm', count: Number.MAX_SAFE_INTEGER },
    ]);
    assert.deepEqual(payload.districts, [
      { code: 'quan-1', province_code: 'hcm', count: 0 },
    ]);

    const sparseFilter = makeSparse<string>(watch, [
      [0, VALID_UUID_A],
      [5, VALID_UUID_B],
    ]);
    const intersected = intersectItemIdFilters(sparseFilter, [VALID_UUID_A]);
    assert.deepEqual(intersected, [VALID_UUID_A]);
    watch.assertNoHoleScan();
  });

  it('fails closed on malformed non-record DB response envelopes (#4937)', async () => {
    const nullResponseClient: ChainBranchesClient = {
      rpc: async () => null as unknown as { data: unknown; error: null },
      from: () => {
        const query = {
          select: () => query,
          eq: () => query,
          in: () => query,
          order: () => query,
          range: () => query,
          maybeSingle: async () =>
            null as unknown as { data: unknown; error: null },
          then: ((
            resolve: (v: { data: unknown[] | null; error: null }) => unknown
          ) =>
            Promise.resolve(
              null as unknown as { data: unknown[] | null; error: null }
            ).then(resolve)) as ChainBranchesClient['from'] extends (
            t: string
          ) => infer Q
            ? Q extends { then: infer T }
              ? T
              : never
            : never,
        };
        return query;
      },
    };

    await assert.rejects(
      () =>
        getChainBranches(VALID_UUID_A, undefined, {
          client: nullResponseClient,
        }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        getPlaceLocationFacets('cafes', 'hcm', {
          client: nullResponseClient,
        }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        getPlaceItemIdsByLocation('cafes', 'hcm', 'quan-1', {
          client: nullResponseClient,
        }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () => getChainSectorFacets({ client: nullResponseClient }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () => getChainItemIdsBySector('cafes', { client: nullResponseClient }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        resolvePublishedChainItemBySlug('highlands', {
          client: nullResponseClient,
        }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        getChainBranchCountsBatch(['highlands'], {
          client: nullResponseClient,
        }),
      RateDataUnavailableError
    );
  });
});

describe('chain-branches-url guards', () => {
  it('bounds query param scans, overflow numbers, sparse facets, and hostile history objects', () => {
    assert.equal(sanitizeChainBranchSort('__proto__'), 'rating_desc');
    assert.equal(sanitizeChainBranchSort('name_asc\uD800'), 'rating_desc');

    const watch = createHoleWatch();
    const sparseProvinces = makeSparse<{ code: string; count: number }>(watch, [
      [0, { code: 'hcm', count: 1e30 }],
    ]);
    const sparseDistricts = makeSparse<{
      code: string;
      province_code: string;
      count: number;
    }>(watch, [[0, { code: 'quan-1', province_code: 'hcm', count: 50 }]]);

    const maxPage = resolveChainBranchesMaxPage({
      provinceCode: 'hcm',
      districtCode: null,
      provinces: sparseProvinces,
      districts: sparseDistricts,
      total: 1e30,
      pageSize: 1e30,
    });
    assert.equal(Number.isSafeInteger(maxPage), true);
    assert.equal(maxPage, 1);

    const parsed = parseChainBranchesUrlState(
      '?province=hcm&district=quan-1&sort=name_asc&page=999999999999999999999999',
      {
        provinces: sparseProvinces,
        districts: sparseDistricts,
        total: 100,
        pageSize: 24,
      }
    );
    assert.equal(parsed.provinceCode, 'hcm');
    assert.equal(parsed.districtCode, 'quan-1');
    assert.equal(parsed.page, 3);
    watch.assertNoHoleScan();

    const manyParams = Array.from(
      { length: 700 },
      (_, i) => `k${i}=v${i}`
    ).join('&');
    const merged = mergeChainBranchesSearchParams(manyParams, {
      provinceCode: 'hcm',
      districtCode: null,
      sort: 'rating_desc',
      page: 1e30,
    });
    assert.equal(merged.get('province'), 'hcm');
    assert.equal(merged.get('page'), String(Number.MAX_SAFE_INTEGER));
    assert.equal(merged.has('k650'), false);

    assert.equal(
      isDefaultChainBranchesUrlState(
        createRevokedProxy(DEFAULT_CHAIN_BRANCHES_URL_STATE)
      ),
      true
    );
    assert.equal(
      hasChainBranchUrlParams(createRevokedProxy(new URLSearchParams())),
      false
    );

    const longPathname = `/${'😀'.repeat(1500)}`;
    const built = buildChainBranchesHistoryUrl(
      { pathname: longPathname, search: '?province=hcm', hash: '#top' },
      DEFAULT_CHAIN_BRANCHES_URL_STATE
    );
    assert.equal(LONE_SURROGATE_RE.test(built), false);

    assert.equal(
      syncChainBranchesHistory(
        createRevokedProxy({ pathname: '/chains/a', search: '', hash: '' }),
        { state: null, replaceState: () => undefined },
        DEFAULT_CHAIN_BRANCHES_URL_STATE
      ),
      false
    );
    assert.equal(
      syncChainBranchesHistory(
        { pathname: '/chains/a', search: '?province=hcm', hash: '' },
        {
          state: null,
          replaceState: () => {
            throw new Error('blocked');
          },
        },
        DEFAULT_CHAIN_BRANCHES_URL_STATE
      ),
      false
    );
  });
});

describe('item-relations guards', () => {
  it('guards payloads, URLs, filter comma bombs, and surrogate-safe truncation', () => {
    const revoked = createRevokedProxy({});
    assert.equal(isItemRelationsMissingSchemaError(revoked), false);
    assert.deepEqual(
      normalizeItemRelationsPayload(revoked),
      EMPTY_ITEM_RELATIONS
    );
    assert.deepEqual(normalizeCategoryRelationFacets(revoked), []);
    assert.deepEqual(
      parseActiveRelationFilters(
        revoked as unknown as Record<string, string | string[] | undefined>
      ),
      {}
    );

    assert.equal(sanitizeRelationUuid(`${VALID_UUID_A}\uD800`), '');
    assert.equal(sanitizeRelationSlug('../bad'), '');
    assert.equal(sanitizeRelationCategorySlug('bad/slug'), '');
    assert.equal(
      sanitizeRelationSourceUrl(`https://example.com/${'a'.repeat(2100)}`),
      null
    );
    assert.equal(sanitizeRelationSourceUrl('javascript:alert(1)'), null);

    const watch = createHoleWatch();
    const sparseForward = makeSparse<unknown>(watch, [
      [
        0,
        {
          id: VALID_UUID_A,
          relation_type: 'part_of_chain',
          role_label: `${'😀'.repeat(80)}`,
          display_order: 1e30,
          item: {
            id: VALID_UUID_B,
            slug: 'highlands-coffee',
            name: `${'a'.repeat(199)}😀`,
            authentic_review_count: 1e30,
          },
        },
      ],
      [1, createThrowingGetterRecord(['relation_type', 'item'])],
    ]);

    const normalized = normalizeItemRelationsPayload({
      forward: sparseForward,
      reverse: [],
      reverse_stats: [],
    });
    watch.assertNoHoleScan();
    assert.equal(normalized.forward.length, 1);
    assert.equal(
      LONE_SURROGATE_RE.test(normalized.forward[0]!.item.name),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(normalized.forward[0]!.role_label ?? ''),
      false
    );
    assert.equal(normalized.forward[0]!.display_order, Number.MAX_SAFE_INTEGER);

    const commaBomb = Array.from({ length: 500 }, (_, i) => `slug-${i}`).join(
      ','
    );
    const filters = parseActiveRelationFilters({
      rel_part_of_chain: commaBomb,
      __proto__: 'polluted',
    } as Record<string, string | string[] | undefined>);
    assert.equal(filters.part_of_chain?.length, 20);
    assert.equal(Object.hasOwn(filters, '__proto__'), false);
  });
});

describe('item-directory guards', () => {
  it('protects against sparse arrays, poisoned Maps/Sets, non-decimal strings, and split surrogates', () => {
    const revoked = createRevokedProxy({});
    assert.equal(catalogRowSlug(revoked as { slug: string }), '');
    assert.equal(displayPlaceBrand(null), null);
    assert.equal(resolveVariantLabelKind('smartphones/\uD800'), 'storage');
    assert.equal(hasDistinctVariantPrices(revoked as ItemCatalogRow), false);

    const emojiName = `${'a'.repeat(20)}😀tail`;
    const chips = itemSizeChips(
      {
        id: 'p1',
        slug: 'item-1',
        item_variants: [
          {
            id: 'v1',
            variant_key: 'plan-a',
            variant_name: emojiName,
            storage_gb: null,
            min_price: 100_000,
          },
          {
            id: 'v2',
            variant_key: 'plan-b',
            variant_name: 'Plan B',
            storage_gb: null,
            min_price: 200_000,
          },
        ],
      } as unknown as ItemCatalogRow,
      '/items/item-1',
      (gb) => `${gb}GB`
    );
    assert.equal(chips.length, 2);
    assert.equal(LONE_SURROGATE_RE.test(chips[0]!.label), false);

    const watch = createHoleWatch();
    const sparseRows = makeSparse<MasterProduct>(watch, [
      [
        0,
        {
          id: 'v1',
          slug: 'v1-slug',
          name: 'Variant 1',
          min_price: '0x100' as unknown as number,
          max_price: 1e30,
          merchant_count: '0b111' as unknown as number,
        } as unknown as MasterProduct,
      ],
    ]);
    const fakeMap = {
      get() {
        throw new Error('poisoned map');
      },
    } as unknown as ReadonlyMap<string, ItemLinkInput>;
    const grouped = groupRowsByItem(sparseRows, fakeMap);
    assert.equal(grouped.length, 1);

    const fakeSet = {
      has() {
        throw new Error('poisoned set');
      },
    } as unknown as ReadonlySet<string>;
    const countsByCat = countCatalogEntriesByCategory(
      [{ id: 'm1', categoryId: 'cat1', itemId: 'i1' }],
      fakeSet
    );
    assert.equal(countsByCat.get('cat1'), 1);

    const sparseBrands = makeSparse<{ brand: string; key: string }>(watch, [
      [0, { brand: 'Apple\uD800', key: 'k1' }],
    ]);
    const brandCounts = countBrandsByItem(sparseBrands);
    assert.deepEqual(brandCounts, [{ name: 'Apple', count: 1 }]);
    watch.assertNoHoleScan();

    const sitemapOut = sitemapRowsByItem(
      [{ slug: 'v1', updated_at: '2026-01-01T00:00:00Z' }],
      fakeMap as unknown as ReadonlyMap<string, string>
    );
    assert.equal(sitemapOut.length, 1);

    const sorted = sortItemRows(
      [{ min_price: '0x20' }, { min_price: 100 }, { min_price: -0 }],
      'price_asc'
    );
    assert.equal(sorted[0]?.min_price, 100);

    const summed = sumCountsByItemRow(
      [
        {
          id: 'row-1',
          item_variants: [{ id: 'v1' }, { id: '__proto__' }],
        } as unknown as ItemCatalogRow,
      ],
      { 'row-1': 2, v1: 3, __proto__: 99 } as unknown as Record<string, number>
    );
    assert.equal(summed['row-1'], 5);
    assert.equal(Object.hasOwn(summed, '__proto__'), false);
  });
});

describe('item-compare guards', () => {
  it('handles revoked proxies, sparse arrays, oversized paths, and unsafe keys', async () => {
    const revoked = createRevokedProxy({});
    assert.deepEqual(parseCompareToken('iphone-16@256gb\uD800'), {
      slug: 'iphone-16',
      variantKey: '256gb',
    });
    assert.equal(
      pickItemVariant(
        revoked as { id: string; slug: string; default_variant_id: null },
        [],
        null
      ),
      null
    );
    assert.equal(
      compareTarget(null, revoked as { slug: string; variantKey: null }),
      null
    );

    const watch = createHoleWatch();
    const sparseTargets = makeSparse<{
      variantSlug: string;
      itemId: string | null;
    } | null>(watch, [
      [0, { variantSlug: 'a', itemId: 'i1' }],
      [1, { variantSlug: 'b', itemId: 'i1' }],
      [2, { variantSlug: 'c\uD800', itemId: 'i2' }],
    ]);
    const deduped = dedupeCompareTargets(sparseTargets);
    assert.equal(deduped.length, 1);

    assert.deepEqual(canonicalVersusOrder('b\uD800', 'a'), ['a', 'b']);
    assert.equal(isParseableVersusPair('a\uD800', 'b'), false);

    const sparseCompared = makeSparse<{ slug: string }>(watch, [
      [0, { slug: 'alpha' }],
    ]);
    const ordered = inPairOrder(sparseCompared, ['alpha', 'beta']);
    assert.equal(ordered[0]?.slug, 'alpha');
    assert.equal(ordered[1], undefined);
    watch.assertNoHoleScan();

    assert.equal(
      versusAliasRedirect('a-vs-b', `/compare/${'a'.repeat(600)}-vs-b`),
      null
    );
    assert.deepEqual(
      await lookupSlugAnyCase(
        'SlugA',
        null as unknown as (s: string) => Promise<null>
      ),
      { slug: 'SlugA', found: null }
    );
    assert.deepEqual(
      planVersusRoute(
        revoked as { slug: string; resolution: null },
        revoked as { slug: string; resolution: null }
      ),
      { kind: 'not_found' }
    );
    assert.equal(
      versusHref('constructor', 'iphone-16', {
        constructor: 'evil',
      } as Record<string, string>),
      '/compare/constructor-vs-iphone-16'
    );
    assert.equal(
      itemSlugFromProductAnswer(
        { ok: true, data: { item: { slug: '__proto__' } } },
        'safe-slug'
      ),
      'safe-slug'
    );
    assert.equal(productFromProductAnswer(revoked, 'safe-slug'), null);
  });
});

describe('service-provider-directory and bank-directory guards', () => {
  it('handles sparse arrays, overflow counts, control chars, and malformed DB responses', async () => {
    const validHostingType = HOSTING_PROVIDER_TYPE_CODES[0]!;
    const secondHostingType =
      HOSTING_PROVIDER_TYPE_CODES[1] ?? validHostingType;
    const validTelecomType = TELECOM_PROVIDER_TYPE_CODES[0]!;
    const secondTelecomType =
      TELECOM_PROVIDER_TYPE_CODES[1] ?? validTelecomType;
    const validBankType = BANK_TYPE_CODES[0]!;
    const secondBankType = BANK_TYPE_CODES[1] ?? validBankType;

    const watch = createHoleWatch();
    const sparseHosting = makeSparse<unknown>(watch, [
      [0, { hosting_provider_type: validHostingType, item_count: 1e30 }],
      [1, { hosting_provider_type: secondHostingType, item_count: '12\u0007' }],
      [2, { hosting_provider_type: secondHostingType, item_count: '0x10' }],
    ]);
    const hostingFacets = normalizeHostingProviderTypeFacets(sparseHosting);
    assert.deepEqual(hostingFacets, [
      {
        hosting_provider_type: validHostingType,
        provider_count: Number.MAX_SAFE_INTEGER,
      },
    ]);

    const sparseTelecom = makeSparse<unknown>(watch, [
      [0, { telecom_provider_type: validTelecomType, count: 1e30 }],
      [1, { telecom_provider_type: secondTelecomType, count: '0b101' }],
    ]);
    const telecomFacets = normalizeTelecomProviderTypeFacets(sparseTelecom);
    assert.deepEqual(telecomFacets, [
      {
        telecom_provider_type: validTelecomType,
        provider_count: Number.MAX_SAFE_INTEGER,
      },
    ]);

    const sparseBanks = makeSparse<unknown>(watch, [
      [0, { bank_type: validBankType, bank_count: 1e30 }],
      [1, { bank_type: secondBankType, bank_count: '5\u0000' }],
    ]);
    const bankFacets = normalizeBankTypeFacets(sparseBanks);
    assert.deepEqual(bankFacets, [
      { bank_type: validBankType, bank_count: Number.MAX_SAFE_INTEGER },
    ]);
    watch.assertNoHoleScan();

    const missingSchemaClient = {
      rpc: async () => ({
        data: null,
        error: { code: '42883', message: 'function does not exist' },
      }),
      from: () => {
        const q = {
          select: () => q,
          eq: () => q,
          in: () => q,
          order: () => q,
          range: () => q,
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({
              data: null,
              error: { code: '42P01', message: 'relation does not exist' },
            }).then(resolve),
        };
        return q;
      },
    };

    assert.deepEqual(
      await getHostingProviderTypeFacets({
        client:
          missingSchemaClient as unknown as ServiceProviderDirectoryClient,
      }),
      []
    );
    assert.deepEqual(
      await getHostingProviderItemIdsByType(validHostingType, {
        client:
          missingSchemaClient as unknown as ServiceProviderDirectoryClient,
      }),
      []
    );
    assert.deepEqual(
      await getTelecomProviderTypeFacets({
        client:
          missingSchemaClient as unknown as ServiceProviderDirectoryClient,
      }),
      []
    );
    assert.deepEqual(
      await getTelecomProviderItemIdsByType(validTelecomType, {
        client:
          missingSchemaClient as unknown as ServiceProviderDirectoryClient,
      }),
      []
    );
    const providerCounts = await getProviderServiceCountsBatch(
      'hosting-providers',
      ['viettel-idc'],
      {
        client:
          missingSchemaClient as unknown as ServiceProviderDirectoryClient,
      }
    );
    assert.equal(Object.getPrototypeOf(providerCounts), null);
    assert.deepEqual(Object.keys(providerCounts), []);

    assert.deepEqual(
      await getBankTypeFacets({
        client: missingSchemaClient as unknown as BankDirectoryClient,
      }),
      []
    );
    assert.deepEqual(
      await getBankItemIdsByType(validBankType, {
        client: missingSchemaClient as unknown as BankDirectoryClient,
      }),
      []
    );
    const bankCounts = await getBankProductCountsBatch(['vietcombank'], {
      client: missingSchemaClient as unknown as BankDirectoryClient,
    });
    assert.equal(Object.getPrototypeOf(bankCounts), null);
    assert.deepEqual(Object.keys(bankCounts), []);
  });
});

describe('merchant-directory and merchant-directory-url guards', () => {
  it('handles sparse arrays, surrogate-safe query clipping, unsafe platforms, and hostile URL/history inputs', () => {
    const emojiQuery = `${'a'.repeat(159)}😀tail`;
    const parsedFilters = parseMerchantDirectoryFilters((key) =>
      key === 'q' ? emojiQuery : key === 'platform' ? '__proto__' : null
    );
    assert.equal(LONE_SURROGATE_RE.test(parsedFilters.query), false);
    assert.equal(parsedFilters.query.length, 159);
    assert.equal(parsedFilters.platform, 'all');

    const params = merchantDirectoryFilterParams({
      ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      query: emojiQuery,
      platform: 'constructor',
    });
    assert.equal(LONE_SURROGATE_RE.test(params.get('q') ?? ''), false);
    assert.equal(params.has('platform'), false);

    const watch = createHoleWatch();
    const sparseMerchants = makeSparse<MerchantSummary>(watch, [
      [
        0,
        {
          id: 'm1',
          slug: 'shop-1',
          name: 'Shop 1',
          platform: 'shopee',
          is_official: true,
          trust_score: 92,
          product_count: 1e30,
          follower_count: -0,
        } as unknown as MerchantSummary,
      ],
      [
        1,
        {
          id: 'm2',
          slug: 'shop-2',
          name: 'Shop 2',
          platform: '__proto__',
          is_official: false,
          trust_score: Number.NaN,
          product_count: '0x50',
        } as unknown as MerchantSummary,
      ],
    ]);

    const summary = summarizeMerchantDirectory(sparseMerchants);
    assert.equal(summary.total, 2);
    assert.equal(summary.official, 1);
    assert.equal(Object.hasOwn(summary.platformCounts, '__proto__'), false);
    assert.equal(summary.platformCounts.shopee, 1);

    const filtered = filterMerchantDirectory(
      sparseMerchants,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS
    );
    assert.equal(filtered.length, 2);

    const paged = pageMerchantDirectory(
      sparseMerchants,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      -5,
      Number.POSITIVE_INFINITY
    );
    assert.equal(paged.offset, 0);
    assert.equal(paged.items.length, 2);

    const sparsePlatforms = makeSparse<string>(watch, [[0, 'shopee']]);
    const urlState = parseMerchantDirectoryUrlState(
      `?platform=shopee&q=${encodeURIComponent(emojiQuery)}`,
      { validPlatforms: sparsePlatforms }
    );
    assert.equal(urlState.platform, 'shopee');
    assert.equal(LONE_SURROGATE_RE.test(urlState.query), false);
    watch.assertNoHoleScan();

    const manyParams = Array.from(
      { length: 700 },
      (_, i) => `p${i}=v${i}`
    ).join('&');
    const mergedUrlParams = mergeMerchantDirectorySearchParams(manyParams, {
      ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
      platform: 'shopee',
    });
    assert.equal(mergedUrlParams.get('platform'), 'shopee');
    assert.equal(mergedUrlParams.has('p650'), false);

    assert.equal(
      isDefaultMerchantDirectoryUrlState(
        createRevokedProxy(DEFAULT_MERCHANT_DIRECTORY_URL_STATE)
      ),
      true
    );
    assert.equal(
      hasMerchantDirectoryUrlParams(createRevokedProxy(new URLSearchParams())),
      false
    );

    const builtUrl = buildMerchantDirectoryHistoryUrl(
      {
        pathname: `/${'😀'.repeat(1500)}`,
        search: '?platform=shopee',
        hash: '',
      },
      DEFAULT_MERCHANT_DIRECTORY_URL_STATE
    );
    assert.equal(LONE_SURROGATE_RE.test(builtUrl), false);

    assert.equal(
      syncMerchantDirectoryHistory(
        createRevokedProxy({ pathname: '/merchants', search: '', hash: '' }),
        { state: null, replaceState: () => undefined },
        DEFAULT_MERCHANT_DIRECTORY_URL_STATE
      ),
      false
    );
  });
});

describe('static guard assertions for directories, branches, and relations', () => {
  it('contains zero unbounded Math.min/Math.max/push spreads across all 9 hardened files', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const libDir = path.resolve(dir, '..');
    const files = [
      'chain-branches.ts',
      'chain-branches-url.ts',
      'item-relations.ts',
      'item-directory.ts',
      'item-compare.ts',
      'service-provider-directory.ts',
      'bank-directory.ts',
      'merchant-directory.ts',
      'merchant-directory-url.ts',
    ];
    for (const file of files) {
      const src = readFileSync(path.join(libDir, file), 'utf8');
      assert.equal(
        /Math\.(?:min|max)\s*\(\s*\.\.\./.test(src),
        false,
        `${file} must not spread into Math.min/Math.max`
      );
      assert.equal(
        /\.push\s*\(\s*\.\.\./.test(src),
        false,
        `${file} must not use unbounded .push(...arr)`
      );
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${file} must not contain em-dashes or en-dashes`
      );
    }
  });
});
