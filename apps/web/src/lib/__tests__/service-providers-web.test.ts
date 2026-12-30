import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'next-intl';
import { RATE_ROUTES } from '@repo/shared-data';
import {
  HOSTING_PROVIDER_TYPE_CODES,
  HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS,
  RELATION_TYPES_CATALOG,
  TELECOM_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS,
  getRatingCriteria,
  getRatingCriteriaVersion,
  type ForwardItemRelation,
  type ReverseItemRelation,
} from '@repo/shared-data/rules';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { isCanonicalTrayCategorySlug } from '../../components/compare/compare-tray';
import RelatedItemsFields from '../../components/item/RelatedItemsFields';
import ReverseRelatedItemsSection, {
  formatReverseItemPriceLabel,
} from '../../components/item/ReverseRelatedItemsSection';
import { resolveLeaderboardEntityFlags } from '../../components/leaderboard/LeaderboardExplorer';
import { getCategoryFilterSchema } from '../category-filters';
import { pickClientMessages } from '../client-messages';
import {
  buildCustomFieldDisplayRows,
  customFieldsGroupHeading,
} from '../custom-fields-display';
import { imagePlaceholderKind } from '../image-placeholder';
import {
  categoryCriteriaForSlug,
  leaderboardCriteriaForCategory,
} from '../leaderboard-engine';
import {
  buildItemRelationStructuredDataLinks,
  buildOrganizationStructuredData,
} from '../place-details';
import { RateDataUnavailableError } from '../rate-api';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../rate-domain-core';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  getCachedProviderServiceCountsBatch,
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
  normalizeHostingProviderTypeFacets,
  normalizeTelecomProviderTypeFacets,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
  type ServiceProviderDirectoryClient,
  type ServiceProviderDirectoryQuery,
} from '../service-provider-directory';
import { applySidebarProviderTypeSelect } from '../sidebar-copy';

function makeProviderUuid(prefix: string, index: number): string {
  return `${prefix}-1111-4111-8111-${String(index).padStart(12, '0')}`;
}

function createStubClient(handlers: {
  rpc?: (
    fn: string,
    params?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
  }>;
  from?: (table: string) => ServiceProviderDirectoryQuery;
}): ServiceProviderDirectoryClient {
  return {
    rpc(fn, params) {
      if (handlers.rpc) return handlers.rpc(fn, params);
      return Promise.resolve({ data: [], error: null });
    },
    from(table) {
      if (handlers.from) return handlers.from(table);
      throw new Error(`Unexpected table read: ${table}`);
    },
  };
}

function makeStubQuery(
  exec: (state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  }) => Promise<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
  }>
): ServiceProviderDirectoryQuery {
  const state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  } = {
    eqs: {},
    ins: {},
  };
  const q: ServiceProviderDirectoryQuery = {
    select() {
      return q;
    },
    eq(column, value) {
      state.eqs[column] = value;
      return q;
    },
    in(column, values) {
      state.ins[column] = values;
      return q;
    },
    order() {
      return q;
    },
    range() {
      return q;
    },
    then(onfulfilled, onrejected) {
      return exec(state).then(onfulfilled, onrejected);
    },
  };
  return q;
}

async function main() {
  console.warn(
    '🧪 Service Providers (hosting-providers & telecom-providers) web suite (DOS/Rate#2382)'
  );

  // 1. Canonical registration, Organization classification, routes & provided_by contract
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
  assert.deepEqual(
    [...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS],
    ['hosting-providers']
  );
  assert.deepEqual(
    [...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS],
    ['telecom-providers']
  );
  assert.ok(ORGANIZATION_CATEGORY_SLUGS.includes('hosting-providers'));
  assert.ok(ORGANIZATION_CATEGORY_SLUGS.includes('telecom-providers'));

  for (const slug of ['hosting-providers', 'telecom-providers'] as const) {
    assert.equal(isCanonicalCategorySlug(slug), true);
    assert.equal(isOrganizationCategorySlug(slug), true);
    assert.equal(isPlaceCategorySlug(slug), false);
    assert.equal(isNonRetailCategoryOrEntity(slug), true);
    assert.equal(getCategoryRouteHref(slug), `/${slug}`);
    assert.equal(isCanonicalTrayCategorySlug(slug), true);
    assert.equal(getRatingCriteriaVersion(slug), 8);
    assert.equal(leaderboardCriteriaForCategory(slug).length, 0);
    assert.deepEqual(resolveLeaderboardEntityFlags(slug), {
      isOrganization: true,
      isPlace: false,
      isNonRetail: true,
    });
    const filterSchema = getCategoryFilterSchema(slug);
    assert.equal(filterSchema.directorySlug, 'organizations');
    assert.equal(filterSchema.priceRangeMillion.max, 0);
  }
  assert.equal(RATE_ROUTES.HOSTING_PROVIDERS, '/hosting-providers');
  assert.equal(RATE_ROUTES.TELECOM_PROVIDERS, '/telecom-providers');
  assert.equal(imagePlaceholderKind('hosting-providers'), 'hosting');
  assert.equal(imagePlaceholderKind('telecom-providers'), 'telecom');

  assert.deepEqual(
    [...RELATION_TYPES_CATALOG.provided_by.allowedSourceCategories],
    ['vps-hosting', 'internet-telecom']
  );
  assert.deepEqual(
    [...RELATION_TYPES_CATALOG.provided_by.allowedTargetCategories],
    ['hosting-providers', 'telecom-providers']
  );
  assert.equal(RELATION_TYPES_CATALOG.provided_by.displayOrder, 7);

  // Criteria v8 keys & weights
  const hostingCriteria = getRatingCriteria('hosting-providers');
  assert.deepEqual(
    hostingCriteria.map((c) => c.key),
    [
      'uptime_reliability',
      'performance',
      'support_quality',
      'pricing_value',
      'security_features',
    ]
  );
  assert.deepEqual(categoryCriteriaForSlug('hosting-providers'), [
    'uptime_reliability',
    'performance',
    'support_quality',
    'pricing_value',
    'security_features',
  ]);
  assert.equal(
    hostingCriteria.reduce((acc, c) => acc + c.weight, 0),
    100
  );
  assert.deepEqual(
    hostingCriteria.filter((c) => c.required).map((c) => c.key),
    ['uptime_reliability']
  );

  const telecomCriteria = getRatingCriteria('telecom-providers');
  assert.deepEqual(
    telecomCriteria.map((c) => c.key),
    [
      'network_speed',
      'coverage_infrastructure',
      'customer_service',
      'pricing_transparency',
      'equipment_ecosystem',
    ]
  );
  assert.deepEqual(categoryCriteriaForSlug('telecom-providers'), [
    'network_speed',
    'coverage_infrastructure',
    'customer_service',
    'pricing_transparency',
    'equipment_ecosystem',
  ]);
  assert.equal(
    telecomCriteria.reduce((acc, c) => acc + c.weight, 0),
    100
  );
  assert.deepEqual(
    telecomCriteria.filter((c) => c.required).map((c) => c.key),
    ['network_speed']
  );

  // Static Next.js routes, next.config.mjs & proxy.ts wiring
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(testDir, '../../..');
  const appLocaleDir = path.join(webRoot, 'src/app/[locale]');
  for (const dir of ['hosting-providers', 'telecom-providers'] as const) {
    assert.ok(fs.existsSync(path.join(appLocaleDir, dir, 'page.tsx')));
    assert.ok(fs.existsSync(path.join(appLocaleDir, dir, '[slug]/page.tsx')));
  }
  const nextConfigSrc = fs.readFileSync(
    path.join(webRoot, 'next.config.mjs'),
    'utf8'
  );
  const proxySrc = fs.readFileSync(path.join(webRoot, 'src/proxy.ts'), 'utf8');
  assert.ok(nextConfigSrc.includes('|hosting-providers|telecom-providers'));
  assert.ok(
    proxySrc.includes(
      '[hH][oO][sS][tT][iI][nN][gG]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]'
    )
  );
  assert.ok(
    proxySrc.includes(
      '[tT][eE][lL][eE][cC][oO][mM]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]'
    )
  );
  const catalogPageSrc = fs.readFileSync(
    path.join(appLocaleDir, 'smartphones/page.tsx'),
    'utf8'
  );
  assert.ok(
    catalogPageSrc.includes('activeHostingProviderType') &&
      catalogPageSrc.includes('activeTelecomProviderType') &&
      catalogPageSrc.includes('buildFilterHref(basePath, rawSearch, {') &&
      catalogPageSrc.includes('hosting-providers-type-strip') &&
      catalogPageSrc.includes('telecom-providers-type-strip')
  );
  assert.equal(
    getMasterProductCategorySlug({
      name: 'VinaHost Cloud VPS SSD 2GB',
      slug: 'vinahost-cloud-vps-ssd-2gb',
    }),
    'vps-hosting'
  );
  assert.ok(
    getCategoryFilterSchema('vps-hosting').defaultBrands.includes('VinaHost')
  );

  // 2. Custom fields parity across vi / en / cs & JSON-LD Organization + Service.provider
  assert.deepEqual(
    [...HOSTING_PROVIDER_TYPE_CODES],
    ['vn_hosting_vps', 'vn_enterprise_cloud', 'global_cloud']
  );
  assert.deepEqual(
    [...TELECOM_PROVIDER_TYPE_CODES],
    ['full_service_carrier', 'fixed_isp', 'mobile_mvno']
  );
  assert.equal(HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS.length, 9);
  assert.equal(TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS.length, 7);

  const hostingRowsVi = buildCustomFieldDisplayRows(
    {
      hosting_provider_type: 'vn_hosting_vps',
      founded_year: 2008,
      headquarters_city: 'TP. Hồ Chí Minh',
      datacenter_locations: ['Hà Nội', 'TP. Hồ Chí Minh'],
      sla_uptime_pct: 99.9,
      tier3_datacenter: true,
      ipv6_support: true,
      support_24_7: true,
      official_website: 'https://vinahost.vn',
    },
    'hosting-providers',
    'vi'
  );
  assert.equal(hostingRowsVi.length, 9);
  assert.equal(hostingRowsVi[0]?.value, 'Hosting & VPS nội địa');
  assert.equal(hostingRowsVi[4]?.value, '99,9%');
  assert.equal(hostingRowsVi[5]?.value, 'Có');

  const telecomRowsEn = buildCustomFieldDisplayRows(
    {
      telecom_provider_type: 'full_service_carrier',
      founded_year: 2004,
      headquarters_city: 'Hà Nội',
      service_lines: ['Fiber Internet', 'Mobile 5G'],
      hotline: '1800 8098',
      asn_number: 'AS7552',
      official_website: 'https://vietteltelecom.vn',
    },
    'telecom-providers',
    'en'
  );
  assert.equal(telecomRowsEn.length, 7);
  assert.equal(
    telecomRowsEn[0]?.value,
    'Full-service Carrier (Fiber + Mobile)'
  );
  assert.equal(telecomRowsEn[5]?.value, 'AS7552');

  for (const locale of ['vi', 'en'] as const) {
    assert.ok(customFieldsGroupHeading(locale, 'hosting-providers').length > 0);
    assert.ok(customFieldsGroupHeading(locale, 'telecom-providers').length > 0);
  }

  const hostingOrgJsonLd = buildOrganizationStructuredData({
    schemaType: 'Organization',
    name: 'VinaHost',
    canonicalUrl: 'https://rate.vn/hosting-providers/vinahost',
    officialWebsite: 'https://vinahost.vn',
    foundingYear: 2008,
    headquarters: 'TP. Hồ Chí Minh',
    ratingValue: 4.6,
    ratingCount: 42,
  });
  assert.equal(hostingOrgJsonLd['@type'], 'Organization');
  assert.equal(hostingOrgJsonLd.foundingDate, '2008');
  assert.equal(hostingOrgJsonLd.sameAs, 'https://vinahost.vn/');

  // JSON-LD Service.provider mapping for provided_by
  const vpsServiceLinks = buildItemRelationStructuredDataLinks({
    schemaType: 'Service',
    selfUrl: 'https://rate.vn/vps-hosting/vinahost-vps-ssd-1',
    itemRelations: [
      {
        id: 'rel-prov-1',
        relation_type: 'provided_by',
        role_label: null,
        phase_or_scope: null,
        display_order: 0,
        is_primary: true,
        sort_order: 0,
        confidence: 1,
        source_url: null,
        forward_label_vi: 'Nhà cung cấp dịch vụ',
        forward_label_en: 'Service Provider',
        is_clickable_field: true,
        item: {
          id: makeProviderUuid('aaaa1111', 1),
          slug: 'vinahost',
          name: 'VinaHost',
          brand: 'VinaHost',
          item_key: 'hosting-providers:vinahost',
          category_slug: 'hosting-providers',
          category_name: 'Nhà cung cấp Hosting & Cloud',
          entity_type: 'organization',
          thumbnail: null,
          rating_score: 4.6,
          user_rating_weighted: 4.6,
          expert_rating: 8.8,
          authentic_review_count: 42,
        },
      },
    ],
  });
  assert.deepEqual(vpsServiceLinks, {
    provider: {
      '@type': 'Organization',
      name: 'VinaHost',
      url: 'https://rate.vn/hosting-providers/vinahost',
    },
  });

  // Defensive JSON-LD fallback for provided_by when rel.item.category_slug is absent
  const telecomFallbackLinks = buildItemRelationStructuredDataLinks({
    schemaType: 'Service',
    sourceCategorySlug: 'internet-telecom',
    selfUrl: 'https://rate.vn/internet-telecom/viettel-home-net',
    itemRelations: [
      {
        id: 'rel-prov-fallback',
        relation_type: 'provided_by',
        role_label: null,
        phase_or_scope: null,
        display_order: 0,
        is_primary: true,
        sort_order: 0,
        confidence: 1,
        source_url: null,
        forward_label_vi: 'Nhà cung cấp dịch vụ',
        forward_label_en: 'Service Provider',
        is_clickable_field: true,
        item: {
          id: makeProviderUuid('bbbb1111', 2),
          slug: 'viettel-telecom',
          name: 'Viettel Telecom',
          brand: 'Viettel',
          item_key: 'telecom-providers:viettel-telecom',
          category_slug: '',
          category_name: '',
          entity_type: 'organization',
          thumbnail: null,
          rating_score: 4.5,
          user_rating_weighted: 4.5,
          expert_rating: 8.7,
          authentic_review_count: 88,
        },
      },
    ],
  });
  assert.deepEqual(telecomFallbackLinks, {
    provider: {
      '@type': 'Organization',
      name: 'Viettel Telecom',
      url: 'https://rate.vn/telecom-providers/viettel-telecom',
    },
  });

  // 3. service-provider-directory sanitizers, Phase 5A SQL contract { provider_type, item_count } & graceful missing-RPC fallback
  assert.equal(
    sanitizeHostingProviderType('  VN_HOSTING_VPS '),
    'vn_hosting_vps'
  );
  assert.equal(sanitizeHostingProviderType('__proto__'), null);
  assert.equal(sanitizeHostingProviderType('vn_hosting_vps\n'), null);
  assert.equal(
    sanitizeTelecomProviderType('FULL_SERVICE_CARRIER'),
    'full_service_carrier'
  );
  assert.equal(sanitizeTelecomProviderType('unknown'), null);

  assert.equal(
    formatHostingProviderTypeLabel('global_cloud', 'en'),
    'Global Cloud (Hyperscaler)'
  );
  assert.equal(
    formatTelecomProviderTypeLabel('mobile_mvno', 'en'),
    'Mobile MVNO'
  );

  // Exact Phase 5A SQL signature (`DOS/DOS.Me#2157`): TABLE(provider_type text, item_count bigint)
  assert.deepEqual(
    normalizeHostingProviderTypeFacets([
      { provider_type: 'global_cloud', item_count: 3 },
      { provider_type: 'vn_hosting_vps', item_count: '8' },
      { provider_type: 'vn_enterprise_cloud', item_count: 0 },
      { provider_type: '__proto__', item_count: 99 },
    ]),
    [
      { hosting_provider_type: 'vn_hosting_vps', provider_count: 8 },
      { hosting_provider_type: 'global_cloud', provider_count: 3 },
    ]
  );
  assert.deepEqual(
    normalizeTelecomProviderTypeFacets([
      { provider_type: 'mobile_mvno', item_count: 2 },
      { provider_type: 'full_service_carrier', item_count: 3 },
      { telecom_provider_type: 'fixed_isp', provider_count: 1 },
    ]),
    [
      { telecom_provider_type: 'full_service_carrier', provider_count: 3 },
      { telecom_provider_type: 'fixed_isp', provider_count: 1 },
      { telecom_provider_type: 'mobile_mvno', provider_count: 2 },
    ]
  );

  const missingRpcClient = createStubClient({
    rpc: async () => ({
      data: null,
      error: {
        code: 'PGRST202',
        status: 404,
        message:
          'Could not find the function rate.get_hosting_provider_type_facets in schema cache',
      },
    }),
  });
  assert.deepEqual(
    await getHostingProviderTypeFacets({ client: missingRpcClient }),
    []
  );
  assert.deepEqual(
    await getHostingProviderItemIdsByType('vn_hosting_vps', {
      client: missingRpcClient,
    }),
    []
  );
  assert.deepEqual(
    await getTelecomProviderTypeFacets({ client: missingRpcClient }),
    []
  );
  assert.deepEqual(
    await getTelecomProviderItemIdsByType('full_service_carrier', {
      client: missingRpcClient,
    }),
    []
  );

  const hostingUuid1 = makeProviderUuid('aaaa1111', 1);
  const telecomUuid1 = makeProviderUuid('bbbb1111', 1);
  const rpcCalls: Array<{ fn: string; params?: Record<string, unknown> }> = [];
  const happyClient = createStubClient({
    rpc: async (fn, params) => {
      rpcCalls.push({ fn, params });
      if (fn === 'get_hosting_provider_type_facets') {
        return {
          data: [
            { provider_type: 'vn_hosting_vps', item_count: 6 },
            { provider_type: 'global_cloud', item_count: 2 },
          ],
          error: null,
        };
      }
      if (fn === 'get_hosting_provider_item_ids_by_type') {
        return { data: [{ item_id: hostingUuid1 }], error: null };
      }
      if (fn === 'get_telecom_provider_type_facets') {
        return {
          data: [{ provider_type: 'full_service_carrier', item_count: 3 }],
          error: null,
        };
      }
      if (fn === 'get_telecom_provider_item_ids_by_type') {
        return { data: [{ item_id: telecomUuid1 }], error: null };
      }
      return { data: [], error: null };
    },
  });
  assert.equal(
    (await getHostingProviderTypeFacets({ client: happyClient })).length,
    2
  );
  assert.deepEqual(
    await getHostingProviderItemIdsByType('  VN_HOSTING_VPS ', {
      client: happyClient,
    }),
    [hostingUuid1]
  );
  assert.deepEqual(
    await getTelecomProviderItemIdsByType('full_service_carrier', {
      client: happyClient,
    }),
    [telecomUuid1]
  );
  assert.deepEqual(
    rpcCalls.find((c) => c.fn === 'get_hosting_provider_item_ids_by_type')
      ?.params,
    { p_provider_type: 'vn_hosting_vps' }
  );

  await assert.rejects(
    () =>
      getHostingProviderTypeFacets({
        client: createStubClient({
          rpc: async () => ({
            data: null,
            error: { code: '500', message: 'connection reset' },
          }),
        }),
      }),
    RateDataUnavailableError
  );

  // Batch linked plan counts scoped by provided_by + published vps-hosting / internet-telecom
  const orgId = makeProviderUuid('11111111', 1);
  const planId1 = makeProviderUuid('22222222', 1);
  const planId2 = makeProviderUuid('22222222', 2);
  const hostingCounts = await getProviderServiceCountsBatch(
    'hosting-providers',
    ['vinahost'],
    {
      client: createStubClient({
        from: (table) =>
          makeStubQuery(async (state) => {
            if (table === 'categories') {
              return {
                data: [
                  {
                    id: makeProviderUuid('cccc1111', 1),
                    slug: 'hosting-providers',
                  },
                  { id: makeProviderUuid('cccc1111', 2), slug: 'vps-hosting' },
                ],
                error: null,
              };
            }
            if (
              table === 'items' &&
              state.eqs.category_id === makeProviderUuid('cccc1111', 1)
            ) {
              return { data: [{ id: orgId, slug: 'vinahost' }], error: null };
            }
            if (table === 'item_relations') {
              assert.equal(state.eqs.relation_type, 'provided_by');
              return {
                data: [
                  { target_item_id: orgId, source_item_id: planId1 },
                  { target_item_id: orgId, source_item_id: planId2 },
                ],
                error: null,
              };
            }
            if (
              table === 'items' &&
              state.eqs.category_id === makeProviderUuid('cccc1111', 2)
            ) {
              return {
                data: [
                  {
                    id: planId1,
                    category_id: makeProviderUuid('cccc1111', 2),
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
      }),
    }
  );
  assert.equal(Object.getPrototypeOf(hostingCounts), null);
  assert.equal(hostingCounts.vinahost, 1);

  // 3b. Plain-record, array, null-prototype & Object.prototype pollution guards (DOS/Rate#2807)
  const makeNullProto = <T extends Record<string, unknown>>(obj: T): T =>
    Object.assign(Object.create(null) as T, obj);

  async function withPollutedObjectPrototype(
    props: Record<string, unknown>,
    fn: () => Promise<void> | void
  ): Promise<void> {
    const protoRecord = Object.prototype as Record<string, unknown>;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of Object.keys(props)) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }
    try {
      for (const [key, value] of Object.entries(props)) {
        Object.defineProperty(protoRecord, key, {
          value,
          configurable: true,
          writable: true,
        });
      }
      await fn();
    } finally {
      for (const key of Object.keys(props)) {
        const desc = saved.get(key);
        if (desc) Object.defineProperty(Object.prototype, key, desc);
        else delete protoRecord[key];
      }
    }
  }

  // Non-array inputs & array-element traps for facet normalization
  for (const invalidPayload of [
    null,
    undefined,
    'vn_hosting_vps',
    123,
    { provider_type: 'vn_hosting_vps', item_count: 5 },
    makeNullProto({ provider_type: 'vn_hosting_vps', item_count: 5 }),
  ]) {
    assert.deepEqual(normalizeHostingProviderTypeFacets(invalidPayload), []);
    assert.deepEqual(normalizeTelecomProviderTypeFacets(invalidPayload), []);
  }

  const arrayWithPropsHosting = Object.assign(['vn_hosting_vps'], {
    provider_type: 'vn_hosting_vps',
    item_count: 7,
  });
  assert.deepEqual(
    normalizeHostingProviderTypeFacets([
      null,
      undefined,
      'vn_hosting_vps',
      42,
      ['global_cloud', 2],
      arrayWithPropsHosting,
      { provider_type: 'global_cloud', item_count: 0.5 },
      { provider_type: 'global_cloud', item_count: -3 },
      { provider_type: 'global_cloud', item_count: Number.POSITIVE_INFINITY },
      { provider_type: 'global_cloud', item_count: 'not-a-number' },
      { provider_type: 'vn_enterprise_cloud', count: 2 },
      { provider_type: 'vn_enterprise_cloud', provider_count: '4' },
    ]),
    [{ hosting_provider_type: 'vn_enterprise_cloud', provider_count: 4 }]
  );

  // Object.create(null) parity vs plain objects in facet normalization
  assert.deepEqual(
    normalizeHostingProviderTypeFacets([
      makeNullProto({ provider_type: 'global_cloud', item_count: 3 }),
      makeNullProto({
        hosting_provider_type: 'vn_hosting_vps',
        provider_count: '8',
      }),
    ]),
    normalizeHostingProviderTypeFacets([
      { provider_type: 'global_cloud', item_count: 3 },
      { hosting_provider_type: 'vn_hosting_vps', provider_count: '8' },
    ])
  );
  assert.deepEqual(
    normalizeTelecomProviderTypeFacets([
      makeNullProto({ provider_type: 'mobile_mvno', count: 2 }),
      makeNullProto({
        telecom_provider_type: 'full_service_carrier',
        item_count: 5,
      }),
    ]),
    normalizeTelecomProviderTypeFacets([
      { provider_type: 'mobile_mvno', count: 2 },
      { telecom_provider_type: 'full_service_carrier', item_count: 5 },
    ])
  );

  // Malformed RPC payloads & Object.create(null) parity for RPC readers
  const hostingUuid2 = makeProviderUuid('aaaa1111', 2);
  const arrayElementWithUuidProp = Object.assign([], { item_id: hostingUuid2 });
  const malformedRpcClient = createStubClient({
    rpc: async (fn) => {
      if (fn === 'get_hosting_provider_type_facets') {
        return { data: 'not-an-array', error: null };
      }
      if (fn === 'get_telecom_provider_type_facets') {
        return {
          data: [
            null,
            ['fixed_isp', 4],
            makeNullProto({ provider_type: 'fixed_isp', item_count: 4 }),
          ],
          error: null,
        };
      }
      if (fn === 'get_hosting_provider_item_ids_by_type') {
        return {
          data: [
            null,
            123,
            [hostingUuid1],
            arrayElementWithUuidProp,
            'not-a-uuid',
            '00000000-0000-0000-0000-000000000000',
            hostingUuid1,
            makeNullProto({ item_id: hostingUuid1 }),
            { id: hostingUuid2 },
          ],
          error: null,
        };
      }
      if (fn === 'get_telecom_provider_item_ids_by_type') {
        return makeNullProto({
          data: [makeNullProto({ id: telecomUuid1 })],
          error: null,
        }) as { data: unknown; error: null };
      }
      return { data: null, error: null };
    },
  });

  await assert.rejects(
    () => getHostingProviderTypeFacets({ client: malformedRpcClient }),
    RateDataUnavailableError
  );
  assert.deepEqual(
    await getTelecomProviderTypeFacets({ client: malformedRpcClient }),
    [{ telecom_provider_type: 'fixed_isp', provider_count: 4 }]
  );
  assert.deepEqual(
    await getHostingProviderItemIdsByType('vn_hosting_vps', {
      client: malformedRpcClient,
    }),
    [hostingUuid1, hostingUuid2]
  );
  assert.deepEqual(
    await getTelecomProviderItemIdsByType(
      'full_service_carrier',
      makeNullProto({ client: malformedRpcClient })
    ),
    [telecomUuid1]
  );

  // Null-prototype error payload for missing RPC check
  const nullProtoMissingRpcClient = createStubClient({
    rpc: async () =>
      makeNullProto({
        data: null,
        error: makeNullProto({
          code: 'PGRST202',
          status: 404,
          message: 'schema cache miss',
        }),
      }),
  });
  assert.deepEqual(
    await getHostingProviderTypeFacets(
      makeNullProto({ client: nullProtoMissingRpcClient })
    ),
    []
  );

  // Invalid orgCategorySlug, prototype-key slugs & non-array providerSlugs
  for (const badOrgSlug of [
    'toString',
    'constructor',
    '__proto__',
    'prototype',
    'unknown-org',
  ]) {
    const emptyCounts = await getProviderServiceCountsBatch(
      badOrgSlug as Parameters<typeof getProviderServiceCountsBatch>[0],
      ['vinahost'],
      { client: createStubClient({}) }
    );
    assert.equal(Object.getPrototypeOf(emptyCounts), null);
    assert.equal(Object.keys(emptyCounts).length, 0);

    const cachedEmptyCounts = await getCachedProviderServiceCountsBatch(
      badOrgSlug as Parameters<typeof getCachedProviderServiceCountsBatch>[0],
      ['vinahost']
    );
    assert.equal(Object.getPrototypeOf(cachedEmptyCounts), null);
    assert.equal(Object.keys(cachedEmptyCounts).length, 0);
  }

  const nonArrayCounts = await getProviderServiceCountsBatch(
    'hosting-providers',
    'vinahost' as unknown as readonly string[],
    { client: createStubClient({}) }
  );
  assert.equal(Object.getPrototypeOf(nonArrayCounts), null);
  assert.equal(Object.keys(nonArrayCounts).length, 0);

  const cachedNonArrayCounts = await getCachedProviderServiceCountsBatch(
    'hosting-providers',
    null as unknown as readonly string[]
  );
  assert.equal(Object.getPrototypeOf(cachedNonArrayCounts), null);
  assert.equal(Object.keys(cachedNonArrayCounts).length, 0);

  // Malformed DB rows, array-element rows, mismatched relation_type & Object.create(null) parity
  const catHostingId = makeProviderUuid('cccc1111', 1);
  const catVpsId = makeProviderUuid('cccc1111', 2);
  const otherCatId = makeProviderUuid('cccc1111', 9);
  const constructorOrgId = makeProviderUuid('11111111', 99);
  const buildCountsStubClient = (useNullProto: boolean) => {
    const wrap = <T extends Record<string, unknown>>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;
    return createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return wrap({
              data: [
                null,
                Object.assign([], {
                  id: otherCatId,
                  slug: 'hosting-providers',
                }),
                wrap({ id: 'invalid-uuid', slug: 'hosting-providers' }),
                wrap({ id: catHostingId, slug: 'hosting-providers' }),
                wrap({ id: catVpsId, slug: 'vps-hosting' }),
              ],
              error: null,
            });
          }
          if (table === 'items' && state.eqs.category_id === catHostingId) {
            return wrap({
              data: [
                'bad-row',
                Object.assign([], { id: constructorOrgId, slug: 'bad-arr' }),
                wrap({ id: orgId, slug: 'vinahost' }),
                wrap({ id: constructorOrgId, slug: 'constructor' }),
              ],
              error: null,
            });
          }
          if (table === 'item_relations') {
            return wrap({
              data: [
                null,
                Object.assign([], {
                  target_item_id: orgId,
                  source_item_id: planId1,
                }),
                wrap({
                  relation_type: 'hosted_on',
                  target_item_id: orgId,
                  source_item_id: planId2,
                }),
                wrap({
                  relation_type: 'provided_by',
                  target_item_id: orgId,
                  source_item_id: planId1,
                }),
                wrap({
                  target_item_id: constructorOrgId,
                  source_item_id: planId1,
                }),
                wrap({
                  target_item_id: orgId,
                  source_item_id: planId2,
                }),
              ],
              error: null,
            });
          }
          if (table === 'items' && state.eqs.category_id === catVpsId) {
            return wrap({
              data: [
                Object.assign([], { id: planId2, category_id: catVpsId }),
                wrap({ id: planId1, category_id: catVpsId }),
                wrap({ id: planId2, category_id: otherCatId }),
              ],
              error: null,
            });
          }
          return wrap({ data: [], error: null });
        }),
    });
  };

  const plainCounts = await getProviderServiceCountsBatch(
    'hosting-providers',
    ['vinahost', 'constructor', '__proto__', 'toString'],
    { client: buildCountsStubClient(false) }
  );
  const nullProtoCounts = await getProviderServiceCountsBatch(
    'hosting-providers',
    ['vinahost', 'constructor', '__proto__', 'toString'],
    makeNullProto({ client: buildCountsStubClient(true) })
  );
  assert.equal(Object.getPrototypeOf(plainCounts), null);
  assert.equal(Object.getPrototypeOf(nullProtoCounts), null);
  assert.deepEqual(nullProtoCounts, plainCounts);
  assert.equal(plainCounts.vinahost, 1);
  assert.equal(plainCounts.constructor, 1);
  assert.equal(plainCounts.toString, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(plainCounts, '__proto__'),
    false
  );

  // Inherited Object.prototype pollution must be ignored across facets, RPCs & batch counts
  let pollutedClientInvoked = false;
  await withPollutedObjectPrototype(
    {
      provider_type: 'global_cloud',
      hosting_provider_type: 'vn_hosting_vps',
      telecom_provider_type: 'fixed_isp',
      item_count: 99,
      provider_count: 88,
      count: 77,
      item_id: hostingUuid2,
      id: catHostingId,
      slug: 'hosting-providers',
      target_item_id: orgId,
      source_item_id: planId1,
      relation_type: 'unrelated_relation',
      category_id: catVpsId,
      data: [{ provider_type: 'global_cloud', item_count: 99 }],
      error: { code: '500', message: 'polluted error' },
      code: 'PGRST202',
      status: 404,
      message: 'polluted error message',
      client: {
        rpc: async () => {
          pollutedClientInvoked = true;
          return { data: [], error: null };
        },
        from: () => {
          pollutedClientInvoked = true;
          throw new Error('polluted client should never run');
        },
      },
    },
    async () => {
      assert.deepEqual(
        normalizeHostingProviderTypeFacets([
          {},
          { provider_type: 'vn_hosting_vps' },
          { item_count: 5 },
          { provider_type: 'vn_enterprise_cloud', item_count: 3 },
        ]),
        [{ hosting_provider_type: 'vn_enterprise_cloud', provider_count: 3 }]
      );
      assert.deepEqual(
        normalizeTelecomProviderTypeFacets([
          {},
          { telecom_provider_type: 'mobile_mvno' },
          { count: 2 },
          { telecom_provider_type: 'full_service_carrier', item_count: 4 },
        ]),
        [{ telecom_provider_type: 'full_service_carrier', provider_count: 4 }]
      );

      // Empty RPC response object fails closed instead of inheriting polluted Object.prototype.data/error (#5029)
      const emptyRpcRespClient = createStubClient({
        rpc: async () => ({}) as { data: unknown; error: null },
      });
      await assert.rejects(
        () => getHostingProviderTypeFacets({ client: emptyRpcRespClient }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted error')
      );
      // Genuine empty envelope with own data/error ignores polluted Object.prototype.status/error/data
      assert.deepEqual(
        await getHostingProviderTypeFacets({
          client: createStubClient({
            rpc: async () => ({ data: [], error: null }),
          }),
        }),
        []
      );
      assert.deepEqual(
        await getHostingProviderItemIdsByType('vn_hosting_vps', {
          client: createStubClient({
            rpc: async () => ({
              data: [{}, { item_id: hostingUuid1 }],
              error: null,
            }),
          }),
        }),
        [hostingUuid1]
      );

      // Real DB error lacking own status/code/message must NOT inherit polluted 404 / PGRST202 / message
      await assert.rejects(
        () =>
          getTelecomProviderTypeFacets({
            client: createStubClient({
              rpc: async () => ({
                data: null,
                error: { code: 'ECONNRESET' } as {
                  message: string;
                  code?: string;
                },
              }),
            }),
          }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted error message')
      );

      // Empty {} DB rows are ignored, while valid item_relations without own relation_type still count
      const countsUnderPollution = await getProviderServiceCountsBatch(
        'hosting-providers',
        ['vinahost'],
        {
          client: createStubClient({
            from: (table) =>
              makeStubQuery(async (state) => {
                if (table === 'categories') {
                  return {
                    data: [
                      {},
                      { id: catHostingId, slug: 'hosting-providers' },
                      { id: catVpsId, slug: 'vps-hosting' },
                    ],
                    error: null,
                  };
                }
                if (
                  table === 'items' &&
                  state.eqs.category_id === catHostingId
                ) {
                  return {
                    data: [{}, { id: orgId, slug: 'vinahost' }],
                    error: null,
                  };
                }
                if (table === 'item_relations') {
                  return {
                    data: [
                      {},
                      { target_item_id: orgId, source_item_id: planId1 },
                    ],
                    error: null,
                  };
                }
                if (table === 'items' && state.eqs.category_id === catVpsId) {
                  return {
                    data: [{}, { id: planId1, category_id: catVpsId }],
                    error: null,
                  };
                }
                return { data: [], error: null };
              }),
          }),
        }
      );
      assert.equal(countsUnderPollution.vinahost, 1);

      // Polluted Object.prototype.client must not be picked up from empty deps {}
      await assert.rejects(() => getHostingProviderTypeFacets({}));
      assert.equal(pollutedClientInvoked, false);
    }
  );

  // 4. applySidebarProviderTypeSelect toggles ?type=
  const typeParams = new URLSearchParams('q=cloud&sort=rating_desc');
  applySidebarProviderTypeSelect(typeParams, 'vn_hosting_vps');
  assert.equal(
    typeParams.toString(),
    'q=cloud&sort=rating_desc&type=vn_hosting_vps'
  );
  applySidebarProviderTypeSelect(typeParams, 'vn_hosting_vps');
  assert.equal(typeParams.toString(), 'q=cloud&sort=rating_desc');

  // 5. RelatedItemsFields dual-target routing for provided_by
  const Provider = IntlProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;

  const dualProviderForward: ForwardItemRelation[] = [
    {
      id: 'rel-vps-prov',
      relation_type: 'provided_by',
      role_label: null,
      phase_or_scope: null,
      display_order: 0,
      is_primary: true,
      sort_order: 0,
      confidence: 1,
      source_url: null,
      forward_label_vi: 'Nhà cung cấp dịch vụ',
      forward_label_en: 'Service Provider',
      is_clickable_field: true,
      item: {
        id: hostingUuid1,
        slug: 'vinahost',
        name: 'VinaHost',
        brand: 'VinaHost',
        item_key: 'hosting-providers:vinahost',
        category_slug: 'hosting-providers',
        category_name: 'Nhà cung cấp Hosting & Cloud',
        entity_type: 'organization',
        thumbnail: null,
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        expert_rating: 8.8,
        authentic_review_count: 15,
      },
    },
    {
      id: 'rel-tel-prov',
      relation_type: 'provided_by',
      role_label: null,
      phase_or_scope: null,
      display_order: 1,
      is_primary: false,
      sort_order: 1,
      confidence: 1,
      source_url: null,
      forward_label_vi: 'Nhà cung cấp dịch vụ',
      forward_label_en: 'Service Provider',
      is_clickable_field: true,
      item: {
        id: telecomUuid1,
        slug: 'viettel-telecom',
        name: 'Viettel Telecom',
        brand: 'Viettel',
        item_key: 'telecom-providers:viettel-telecom',
        category_slug: 'telecom-providers',
        category_name: 'Nhà mạng & Viễn thông',
        entity_type: 'organization',
        thumbnail: null,
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        expert_rating: 8.7,
        authentic_review_count: 88,
      },
    },
  ];
  const relatedHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'vi',
        messages: pickClientMessages(
          viMessages as unknown as Record<string, unknown>,
          'productDetail'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(RelatedItemsFields, {
        forward: dualProviderForward,
        locale: 'vi',
        sourceCategorySlug: 'vps-hosting',
      })
    )
  );
  assert.ok(relatedHtml.includes('/hosting-providers/vinahost'));
  assert.ok(relatedHtml.includes('/telecom-providers/viettel-telecom'));
  assert.equal(relatedHtml.includes('real-estate-developers'), false);

  // Fallback when category_slug missing never hits real-estate-developers
  const missingCatForward: ForwardItemRelation[] = [
    {
      ...dualProviderForward[0]!,
      item: {
        ...dualProviderForward[0]!.item,
        slug: 'vnpt-telecom',
        category_slug: '',
      },
    },
  ];
  const fallbackTelHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'en',
        messages: pickClientMessages(
          enMessages as unknown as Record<string, unknown>,
          'productDetail'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(RelatedItemsFields, {
        forward: missingCatForward,
        locale: 'en',
        sourceCategorySlug: 'internet-telecom',
      })
    )
  );
  assert.ok(fallbackTelHtml.includes('/telecom-providers/vnpt-telecom'));
  assert.equal(fallbackTelHtml.includes('real-estate-developers'), false);

  // 6. ReverseRelatedItemsSection localized monthly pricing for vps-hosting & internet-telecom (vi/en/cs)
  const vpsSingleVi = formatReverseItemPriceLabel(
    { category_slug: 'vps-hosting', min_price: 150_000, max_price: 150_000 },
    'vi',
    { freeAnnualFee: 'Miễn phí' }
  );
  assert.deepEqual(vpsSingleVi, {
    kind: 'monthly_price',
    formatted: '150.000 ₫/tháng',
  });
  const telecomRangeEn = formatReverseItemPriceLabel(
    {
      category_slug: 'internet-telecom',
      min_price: 165_000,
      max_price: 250_000,
    },
    'en',
    { freeAnnualFee: 'Free' }
  );
  assert.deepEqual(telecomRangeEn, {
    kind: 'monthly_price',
    formatted: '165,000 ₫ - 250,000 ₫/mo',
  });
  const vpsVi = formatReverseItemPriceLabel(
    { category_slug: 'vps-hosting', min_price: 200_000, max_price: 200_000 },
    'vi',
    { freeAnnualFee: 'Miễn phí' }
  );
  assert.equal(vpsVi?.kind, 'monthly_price');
  assert.ok(vpsVi?.formatted.endsWith('/tháng'));

  const reversePlans: ReverseItemRelation[] = [
    {
      id: 'rev-plan-1',
      relation_type: 'provided_by',
      role_label: null,
      phase_or_scope: null,
      display_order: 0,
      is_primary: true,
      sort_order: 0,
      confidence: 1,
      source_url: null,
      reverse_label_vi: 'Gói dịch vụ đang cung cấp',
      reverse_label_en: 'Services Provided',
      item: {
        id: planId1,
        slug: 'vinahost-vps-ssd-1',
        name: 'VinaHost VPS SSD 1',
        brand: 'VinaHost',
        item_key: 'vps-hosting:vinahost-vps-ssd-1',
        category_slug: 'vps-hosting',
        category_name: 'VPS & Cloud Hosting',
        entity_type: 'service',
        thumbnail: null,
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        expert_rating: 8.6,
        authentic_review_count: 18,
        min_price: 120_000,
        max_price: 240_000,
      },
    },
  ];
  for (const [loc, msg] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    const revHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: loc,
          messages: pickClientMessages(
            msg as unknown as Record<string, unknown>,
            'bankDetail'
          ),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReverseRelatedItemsSection, {
          reverse: reversePlans,
          reverseStats: [
            {
              relation_type: 'provided_by',
              reverse_label_vi: 'Gói dịch vụ đang cung cấp',
              reverse_label_en: 'Services Provided',
              display_order: 0,
              item_count: 1,
              relation_count: 1,
              avg_user_rating: 4.5,
              avg_expert_rating: 8.6,
              total_authentic_reviews: 18,
            },
          ],
          entityName: 'VinaHost',
          locale: loc,
          mode: 'hosting_provider',
        })
      )
    );
    assert.ok(revHtml.includes('/vps-hosting/vinahost-vps-ssd-1'));
    assert.ok(
      revHtml.includes('data-testid="reverse-related-price-vinahost-vps-ssd-1"')
    );
    if (loc === 'vi') assert.ok(revHtml.includes('/tháng'));
    if (loc === 'en') assert.ok(revHtml.includes('/mo'));
  }

  // Defensive ReverseRelatedItemsSection sourceHref fallback when item.category_slug is absent
  const fallbackHostingRevHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'vi',
        messages: pickClientMessages(
          viMessages as unknown as Record<string, unknown>,
          'bankDetail'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(ReverseRelatedItemsSection, {
        reverse: [
          {
            ...reversePlans[0]!,
            item: {
              ...reversePlans[0]!.item,
              category_slug: '',
            },
          },
        ],
        reverseStats: [],
        entityName: 'VinaHost',
        locale: 'vi',
        mode: 'hosting_provider',
      })
    )
  );
  assert.ok(fallbackHostingRevHtml.includes('/vps-hosting/vinahost-vps-ssd-1'));
  assert.equal(fallbackHostingRevHtml.includes('real-estate-projects'), false);

  const fallbackTelecomRevHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'en',
        messages: pickClientMessages(
          enMessages as unknown as Record<string, unknown>,
          'bankDetail'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(ReverseRelatedItemsSection, {
        reverse: [
          {
            ...reversePlans[0]!,
            item: {
              ...reversePlans[0]!.item,
              slug: 'fpt-fiber-1gbps',
              name: 'FPT Fiber 1Gbps',
              category_slug: '',
            },
          },
        ],
        reverseStats: [],
        entityName: 'FPT Telecom',
        locale: 'en',
        mode: 'telecom_provider',
      })
    )
  );
  assert.ok(
    fallbackTelecomRevHtml.includes('/internet-telecom/fpt-fiber-1gbps')
  );
  assert.equal(fallbackTelecomRevHtml.includes('real-estate-projects'), false);

  console.warn('✅ Service Providers web suite passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
