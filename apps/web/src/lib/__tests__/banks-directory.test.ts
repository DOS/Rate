import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'next-intl';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  BANK_ORGANIZATION_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../rate-domain-core';
import { getCategoryFilterSchema } from '../category-filters';
import {
  BANK_TYPE_CODES,
  BANKS_CUSTOM_FIELD_KEYS,
  RELATION_TYPES_CATALOG,
  getRatingCriteria,
  getRatingCriteriaVersion,
  type ReverseItemRelation,
} from '@repo/shared-data/rules';
import { RATE_ROUTES } from '@repo/shared-data';
import { buildOrganizationStructuredData } from '../place-details';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import {
  formatBankTypeLabel,
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  getCachedBankProductCountsBatch,
  normalizeBankTypeFacets,
  sanitizeBankType,
  type BankDirectoryClient,
  type BankDirectoryQuery,
} from '../bank-directory';
import { applySidebarBankTypeSelect } from '../sidebar-copy';
import { RateDataUnavailableError } from '../rate-api';
import ReverseRelatedItemsSection, {
  extractReverseGroupCategoryTabs,
  filterReverseGroupItemsByCategory,
  formatReverseItemPriceLabel,
} from '../../components/item/ReverseRelatedItemsSection';
import RelatedItemsFields from '../../components/item/RelatedItemsFields';
import {
  buildReverseRelatedTabHistoryUrl,
  hasReverseRelatedTabParam,
  mergeReverseRelatedTabSearchParams,
  parseReverseRelatedTabParam,
  sanitizeReverseRelatedTab,
  syncReverseRelatedTabHistory,
} from '../reverse-related-url';
import { pickClientMessages } from '../client-messages';
import viMessages from '../../../locales/vi.json';
import enMessages from '../../../locales/en.json';
import { withQuietConsole } from './quiet-console';

function makeBankUuid(index: number): string {
  return `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
}

function makeProductUuid(prefix: string, index: number): string {
  return `${prefix}-2222-4222-8222-${String(index).padStart(12, '0')}`;
}

function createBankStubClient(handlers: {
  rpc?: (
    fn: string,
    params?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
  }>;
  from?: (table: string) => BankDirectoryQuery;
}): BankDirectoryClient {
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
): BankDirectoryQuery {
  const state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  } = {
    eqs: {},
    ins: {},
  };
  const q: BankDirectoryQuery = {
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

function makeIssuedReverseRel(params: {
  id: string;
  slug: string;
  name: string;
  categorySlug: 'credit-cards' | 'bank-savings';
  categoryName: string;
  minPrice: number;
  maxPrice: number;
  rating: number;
  expertRating: number;
  reviews: number;
}): ReverseItemRelation {
  return {
    id: params.id,
    relation_type: 'issued_by',
    role_label: null,
    phase_or_scope: null,
    display_order: 0,
    is_primary: true,
    sort_order: 0,
    confidence: 1,
    source_url: null,
    reverse_label_vi: 'Sản phẩm phát hành',
    reverse_label_en: 'Issued products',
    item: {
      id: params.id,
      slug: params.slug,
      name: params.name,
      brand: 'Vietcombank',
      item_key: `${params.categorySlug}:${params.slug}`,
      category_slug: params.categorySlug,
      category_name: params.categoryName,
      entity_type: 'service',
      thumbnail: null,
      rating_score: params.rating,
      user_rating_weighted: params.rating,
      expert_rating: params.expertRating,
      authentic_review_count: params.reviews,
      min_price: params.minPrice,
      max_price: params.maxPrice,
    },
  };
}

async function main() {
  console.warn(
    '🧪 Banks Directory & Tabbed Issued Products suite (DOS/Rate#2157)'
  );

  // 1. Canonical 'banks' registration, routes, criteria v8, BankOrCreditUnion JSON-LD, custom fields.
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
  assert.deepEqual([...BANK_ORGANIZATION_CATEGORY_SLUGS], ['banks']);
  assert.ok(ORGANIZATION_CATEGORY_SLUGS.includes('banks'));
  assert.equal(isCanonicalCategorySlug('banks'), true);
  assert.equal(isOrganizationCategorySlug('banks'), true);
  assert.equal(isPlaceCategorySlug('banks'), false);
  assert.equal(RATE_ROUTES.BANKS, '/banks');
  assert.deepEqual(
    RELATION_TYPES_CATALOG.part_of_chain.allowedTargetCategories,
    ['chains', 'banks']
  );
  assert.deepEqual(
    [...BANKS_CUSTOM_FIELD_KEYS],
    [
      'bank_type',
      'bank_code',
      'stock_ticker',
      'established_year',
      'headquarters',
      'hotline',
      'official_website',
      'deposit_insurance',
    ]
  );
  assert.deepEqual(
    [...BANK_TYPE_CODES],
    ['state_owned', 'joint_stock', 'foreign', 'digital_bank']
  );

  assert.equal(getRatingCriteriaVersion('banks'), 8);
  const bankCriteria = getRatingCriteria('banks');
  assert.deepEqual(
    bankCriteria.map((c) => c.key),
    [
      'safety',
      'digital_experience',
      'fees_transparency',
      'service_quality',
      'product_ecosystem',
    ]
  );
  assert.equal(
    bankCriteria.reduce((acc, c) => acc + c.weight, 0),
    100
  );
  assert.deepEqual(
    bankCriteria.filter((c) => c.required).map((c) => c.key),
    ['safety']
  );

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(testDir, '../../..');
  const appLocaleDir = path.join(webRoot, 'src/app/[locale]');
  assert.ok(fs.existsSync(path.join(appLocaleDir, 'banks/page.tsx')));
  assert.ok(fs.existsSync(path.join(appLocaleDir, 'banks/[slug]/page.tsx')));
  const nextConfigSrc = fs.readFileSync(
    path.join(webRoot, 'next.config.mjs'),
    'utf8'
  );
  const proxySrc = fs.readFileSync(path.join(webRoot, 'src/proxy.ts'), 'utf8');
  assert.ok(nextConfigSrc.includes('|banks'));
  assert.ok(proxySrc.includes('[bB][aA][nN][kK][sS]'));

  const bankSchema = getCategoryFilterSchema('banks');
  assert.equal(bankSchema.directorySlug, 'organizations');
  assert.equal(bankSchema.priceRangeMillion.max, 0);

  const bankJsonLd = buildOrganizationStructuredData({
    schemaType: 'BankOrCreditUnion',
    name: 'Ngân hàng TMCP Ngoại thương Việt Nam (Vietcombank)',
    canonicalUrl: 'https://rate.vn/banks/vietcombank',
    officialWebsite: 'https://vietcombank.com.vn',
    foundingYear: 1963,
    headquarters: 'Hà Nội',
    telephone: '1900 545 413',
    ratingValue: 4.5,
    ratingCount: 180,
  });
  assert.equal(bankJsonLd['@type'], 'BankOrCreditUnion');
  assert.equal(bankJsonLd.foundingDate, '1963');
  assert.equal(bankJsonLd.telephone, '1900 545 413');
  assert.equal(bankJsonLd.url, 'https://rate.vn/banks/vietcombank');
  assert.equal(bankJsonLd.sameAs, 'https://vietcombank.com.vn/');

  const bankCustomRows = buildCustomFieldDisplayRows(
    {
      bank_type: 'state_owned',
      bank_code: 'VCB',
      stock_ticker: 'HOSE: VCB',
      established_year: 1963,
      headquarters: 'Hà Nội',
      hotline: '1900 545 413',
      official_website: 'https://vietcombank.com.vn',
      deposit_insurance: true,
    },
    'banks',
    'vi'
  );
  assert.equal(bankCustomRows.length, 8);
  assert.equal(bankCustomRows[0]?.value, 'Ngân hàng TM Nhà nước (Big4)');

  // 2. bank-directory sanitizers, label formatting & RPC graceful fallbacks.
  assert.equal(sanitizeBankType('state_owned'), 'state_owned');
  assert.equal(sanitizeBankType('  DIGITAL_BANK '), 'digital_bank');
  assert.equal(sanitizeBankType('__proto__'), null);
  assert.equal(sanitizeBankType('state_owned\n'), null);
  assert.equal(sanitizeBankType('unknown'), null);

  assert.equal(
    formatBankTypeLabel('state_owned', 'vi'),
    'Ngân hàng TM Nhà nước (Big4)'
  );
  assert.equal(formatBankTypeLabel('joint_stock', 'vi'), 'Ngân hàng TMCP');
  assert.equal(
    formatBankTypeLabel('foreign', 'vi'),
    'Ngân hàng 100% vốn nước ngoài'
  );
  assert.equal(formatBankTypeLabel('digital_bank', 'vi'), 'Ngân hàng số');
  assert.equal(
    formatBankTypeLabel('joint_stock', 'en'),
    'Joint-stock commercial bank'
  );
  assert.equal(formatBankTypeLabel('digital_bank', 'en'), 'Digital bank');
  assert.equal(formatBankTypeLabel('invalid', 'vi'), null);

  // Accepts both real SQL RPC `{ bank_type, count }` shape and `{ bank_type, bank_count }`.
  const normalizedSqlShape = normalizeBankTypeFacets([
    { bank_type: 'joint_stock', count: 10 },
    { bank_type: 'state_owned', count: 4 },
    { bank_type: 'foreign', count: '3' },
    { bank_type: 'digital_bank', count: 0 },
  ]);
  assert.deepEqual(normalizedSqlShape, [
    { bank_type: 'state_owned', bank_count: 4 },
    { bank_type: 'joint_stock', bank_count: 10 },
    { bank_type: 'foreign', bank_count: 3 },
  ]);

  const normalizedFacets = normalizeBankTypeFacets([
    { bank_type: 'joint_stock', bank_count: 14 },
    { bank_type: 'state_owned', bank_count: 4 },
    { bank_type: '__proto__', bank_count: 99 },
    { bank_type: 'invalid_type', bank_count: 3 },
    { bank_type: 'digital_bank', bank_count: 0 },
  ]);
  assert.deepEqual(normalizedFacets, [
    { bank_type: 'state_owned', bank_count: 4 },
    { bank_type: 'joint_stock', bank_count: 14 },
  ]);

  const missingRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: {
        message:
          'Could not find the function rate.get_bank_type_facets in the schema cache',
        code: 'PGRST202',
        status: 404,
      },
    }),
  });
  assert.deepEqual(await getBankTypeFacets({ client: missingRpcClient }), []);
  assert.deepEqual(
    await getBankItemIdsByType('joint_stock', { client: missingRpcClient }),
    []
  );

  const outageRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: {
        message: 'canceling statement due to statement timeout',
        code: '57014',
      },
    }),
  });
  await assert.rejects(
    () => getBankTypeFacets({ client: outageRpcClient }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () => getBankItemIdsByType('joint_stock', { client: outageRpcClient }),
    RateDataUnavailableError
  );

  const vcbUuid = makeBankUuid(1);
  const bidvUuid = makeBankUuid(2);
  const validRpcClient = createBankStubClient({
    rpc: async (fn, params) => {
      if (fn === 'get_bank_type_facets') {
        return {
          data: [
            { bank_type: 'joint_stock', count: 10 },
            { bank_type: 'state_owned', count: 4 },
          ],
          error: null,
        };
      }
      if (fn === 'get_bank_item_ids_by_type') {
        assert.ok(
          params?.p_bank_type === 'state_owned' ||
            params?.p_bank_type === 'joint_stock'
        );
        if (params?.p_bank_type === 'joint_stock') {
          return { data: [vcbUuid, bidvUuid], error: null };
        }
        return {
          data: [{ item_id: vcbUuid }, { item_id: bidvUuid }],
          error: null,
        };
      }
      return { data: [], error: null };
    },
  });
  assert.deepEqual(await getBankTypeFacets({ client: validRpcClient }), [
    { bank_type: 'state_owned', bank_count: 4 },
    { bank_type: 'joint_stock', bank_count: 10 },
  ]);
  assert.deepEqual(
    await getBankItemIdsByType('state_owned', { client: validRpcClient }),
    [vcbUuid, bidvUuid]
  );
  assert.deepEqual(
    await getBankItemIdsByType('joint_stock', { client: validRpcClient }),
    [vcbUuid, bidvUuid]
  );

  // 3. getBankProductCountsBatch chunking, deduplication & published financial-category filter.
  const catBanksId = makeProductUuid('aaaaaaaa', 1);
  const catCreditCardsId = makeProductUuid('aaaaaaaa', 2);
  const catBankSavingsId = makeProductUuid('aaaaaaaa', 3);
  const bankSlugs = Array.from({ length: 25 }, (_, i) => `bank-${i + 1}`);
  const bankIds = bankSlugs.map((_, i) => makeBankUuid(i + 1));
  const ccPub1 = makeProductUuid('bbbbbbbb', 1);
  const savPub1 = makeProductUuid('bbbbbbbb', 2);
  const savDraft1 = makeProductUuid('bbbbbbbb', 3);
  const cafePub1 = makeProductUuid('bbbbbbbb', 4);
  const ccPub2 = makeProductUuid('bbbbbbbb', 5);

  let itemSlugChunksQueried = 0;
  let relationChunksQueried = 0;
  const countsClient = createBankStubClient({
    from(table) {
      if (table === 'categories') {
        return makeStubQuery(async () => ({
          data: [
            { id: catBanksId, slug: 'banks' },
            { id: catCreditCardsId, slug: 'credit-cards' },
            { id: catBankSavingsId, slug: 'bank-savings' },
          ],
          error: null,
        }));
      }
      if (table === 'item_relations') {
        relationChunksQueried += 1;
        return makeStubQuery(async ({ eqs, ins }) => {
          assert.equal(eqs.relation_type, 'issued_by');
          assert.equal(eqs.status, 'published');
          const targets = (ins.target_item_id ?? []) as string[];
          const rows: Array<{
            source_item_id: string;
            target_item_id: string;
          }> = [];
          if (targets.includes(bankIds[0]!)) {
            rows.push(
              { source_item_id: ccPub1, target_item_id: bankIds[0]! },
              { source_item_id: ccPub1, target_item_id: bankIds[0]! },
              { source_item_id: savPub1, target_item_id: bankIds[0]! },
              { source_item_id: savDraft1, target_item_id: bankIds[0]! },
              { source_item_id: cafePub1, target_item_id: bankIds[0]! }
            );
          }
          if (targets.includes(bankIds[24]!)) {
            rows.push({
              source_item_id: ccPub2,
              target_item_id: bankIds[24]!,
            });
          }
          return { data: rows, error: null };
        });
      }
      if (table === 'items') {
        return makeStubQuery(async ({ eqs, ins }) => {
          assert.equal(eqs.status, 'published');
          if (Array.isArray(ins.slug)) {
            itemSlugChunksQueried += 1;
            assert.equal(eqs.category_id, catBanksId);
            const slugs = ins.slug as string[];
            return {
              data: slugs.map((slug) => ({
                id: bankIds[Number(slug.split('-')[1])! - 1]!,
                slug,
              })),
              error: null,
            };
          }
          const categoryIds = (ins.category_id ?? []) as string[];
          assert.deepEqual(
            [...categoryIds].sort(),
            [catCreditCardsId, catBankSavingsId].sort()
          );
          const filterIds = (ins.id ?? []) as string[];
          const validRows = new Map<string, string>([
            [ccPub1, catCreditCardsId],
            [savPub1, catBankSavingsId],
            [ccPub2, catCreditCardsId],
          ]);
          return {
            data: filterIds
              .filter((id) => validRows.has(id))
              .map((id) => ({ id, category_id: validRows.get(id)! })),
            error: null,
          };
        });
      }
      throw new Error(`Unexpected table ${table}`);
    },
  });
  const counts = await getBankProductCountsBatch(bankSlugs, {
    client: countsClient,
  });
  assert.equal(Object.getPrototypeOf(counts), null);
  assert.equal(itemSlugChunksQueried, 2);
  assert.equal(relationChunksQueried, 2);
  assert.equal(counts['bank-1'], 2);
  assert.equal(counts['bank-25'], 1);
  assert.equal(counts['bank-2'], undefined);

  // 3b. Plain-record and own-property hardening across bank-directory helpers (#2752, #2824).
  const nullProtoFacetState = Object.assign(Object.create(null), {
    bank_type: 'state_owned',
    bank_count: 4,
  });
  const nullProtoFacetDigital = Object.assign(Object.create(null), {
    bank_type: 'digital_bank',
    count: '2',
  });
  const nonPlainInheritedBankCount = Object.assign(
    Object.create({ bank_count: 99 }),
    { bank_type: 'foreign', count: 3 }
  );
  const nonPlainInheritedCount = Object.assign(Object.create({ count: 99 }), {
    bank_type: 'joint_stock',
    bank_count: 6,
  });
  const inheritedOnlyFacet = Object.create({
    bank_type: 'state_owned',
    bank_count: 50,
  });
  const nonPlainInheritedCountsFacet = Object.assign(
    Object.create({ bank_count: 77, count: 88 }),
    { bank_type: 'digital_bank' }
  );
  const arrayRowFacet = Object.assign(['state_owned', 12], {
    bank_type: 'state_owned',
    bank_count: 12,
  });
  assert.deepEqual(
    normalizeBankTypeFacets([
      arrayRowFacet,
      ['foreign', 5],
      inheritedOnlyFacet,
      nonPlainInheritedCountsFacet,
      nonPlainInheritedCount,
      nonPlainInheritedBankCount,
      nullProtoFacetDigital,
      nullProtoFacetState,
    ]),
    [
      { bank_type: 'state_owned', bank_count: 4 },
      { bank_type: 'digital_bank', bank_count: 2 },
    ]
  );

  // Inherited/array RPC error fields must not spoof missing-schema fallback.
  const inheritedErrorRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.create({
        status: 404,
        message: 'does not exist in schema cache',
      }) as { message: string; code?: string; status?: number },
    }),
  });
  await assert.rejects(
    () => getBankTypeFacets({ client: inheritedErrorRpcClient }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () =>
      getBankItemIdsByType('state_owned', { client: inheritedErrorRpcClient }),
    RateDataUnavailableError
  );

  const arrayErrorRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.assign([], {
        status: 404,
        message: 'does not exist in schema cache',
      }) as unknown as { message: string; code?: string; status?: number },
    }),
  });
  await assert.rejects(
    () => getBankTypeFacets({ client: arrayErrorRpcClient }),
    RateDataUnavailableError
  );

  // Bare 404 error without missing-schema code or message (e.g. non-JSON gateway 404)
  // must fail closed rather than poisoning the 30m Data Cache (#5029).
  const nullProtoMissingStatusRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.assign(Object.create(null), {
        status: 404,
        message: 'not found',
      }) as { message: string; code?: string; status?: number },
    }),
  });
  await assert.rejects(
    () => getBankTypeFacets({ client: nullProtoMissingStatusRpcClient }),
    RateDataUnavailableError
  );

  const nullProtoMissingMessageRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.assign(Object.create(null), {
        message: 'Could not find the function in schema cache',
      }) as { message: string; code?: string; status?: number },
    }),
  });
  assert.deepEqual(
    await getBankItemIdsByType('state_owned', {
      client: nullProtoMissingMessageRpcClient,
    }),
    []
  );

  const inheritedCodeErrorRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.create({
        code: 'PGRST202',
        message: 'transient error',
      }) as { message: string; code?: string; status?: number },
    }),
  });
  await assert.rejects(
    () => getBankTypeFacets({ client: inheritedCodeErrorRpcClient }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () =>
      getBankItemIdsByType('state_owned', {
        client: inheritedCodeErrorRpcClient,
      }),
    RateDataUnavailableError
  );

  const nullProtoMissingCodeRpcClient = createBankStubClient({
    rpc: async () => ({
      data: null,
      error: Object.assign(Object.create(null), {
        code: 'PGRST202',
        message: 'missing rpc',
      }) as { message: string; code?: string; status?: number },
    }),
  });
  assert.deepEqual(
    await getBankTypeFacets({ client: nullProtoMissingCodeRpcClient }),
    []
  );
  assert.deepEqual(
    await getBankItemIdsByType('state_owned', {
      client: nullProtoMissingCodeRpcClient,
    }),
    []
  );

  // getBankItemIdsByType ignores array and non-plain prototype entries while accepting plain/null-prototype rows.
  const uuid3 = makeBankUuid(3);
  const uuid4 = makeBankUuid(4);
  const hardenedIdsRpcClient = createBankStubClient({
    rpc: async () => ({
      data: [
        Object.assign([uuid4], { item_id: uuid4, id: uuid4 }),
        [uuid4],
        Object.create({ item_id: uuid4, id: uuid4 }),
        Object.assign(Object.create({ item_id: uuid4 }), { id: uuid3 }),
        { id: uuid3 },
        Object.assign(Object.create(null), { item_id: vcbUuid }),
        Object.assign(Object.create(null), { id: bidvUuid }),
      ],
      error: null,
    }),
  });
  assert.deepEqual(
    await getBankItemIdsByType('state_owned', {
      client: hardenedIdsRpcClient,
    }),
    [uuid3, vcbUuid, bidvUuid]
  );

  // getBankProductCountsBatch ignores array/inherited rows and supports null-prototype rows across all 4 queries.
  const fakeCatId = makeProductUuid('cccccccc', 9);
  const fakeBankId = makeBankUuid(99);
  const hardenedCountsClient = createBankStubClient({
    from(table) {
      if (table === 'categories') {
        return makeStubQuery(async () => ({
          data: [
            Object.assign([], { id: fakeCatId, slug: 'banks' }),
            Object.create({ id: fakeCatId, slug: 'credit-cards' }),
            Object.assign(Object.create(null), {
              id: catBanksId,
              slug: 'banks',
            }),
            Object.assign(Object.create(null), {
              id: catCreditCardsId,
              slug: 'credit-cards',
            }),
          ],
          error: null,
        }));
      }
      if (table === 'item_relations') {
        return makeStubQuery(async () => ({
          data: [
            Object.assign([], {
              target_item_id: bankIds[0]!,
              source_item_id: ccPub2,
            }),
            Object.create({
              target_item_id: bankIds[0]!,
              source_item_id: ccPub2,
            }),
            Object.assign(Object.create(null), {
              target_item_id: bankIds[0]!,
              source_item_id: ccPub1,
            }),
            Object.assign(Object.create(null), {
              target_item_id: bankIds[0]!,
              source_item_id: savPub1,
            }),
          ],
          error: null,
        }));
      }
      if (table === 'items') {
        return makeStubQuery(async ({ ins }) => {
          if (Array.isArray(ins.slug)) {
            return {
              data: [
                Object.assign([], { id: fakeBankId, slug: 'bank-fake-arr' }),
                Object.create({ id: fakeBankId, slug: 'bank-fake-proto' }),
                Object.assign(Object.create(null), {
                  id: bankIds[0]!,
                  slug: 'bank-1',
                }),
              ],
              error: null,
            };
          }
          return {
            data: [
              Object.assign([], { id: ccPub2, category_id: catCreditCardsId }),
              Object.create({ id: savPub1, category_id: catCreditCardsId }),
              Object.assign(Object.create(null), {
                id: ccPub1,
                category_id: catCreditCardsId,
              }),
            ],
            error: null,
          };
        });
      }
      throw new Error(`Unexpected table ${table}`);
    },
  });
  const hardenedCounts = await getBankProductCountsBatch(
    ['bank-1', 'bank-fake-arr', 'bank-fake-proto'],
    { client: hardenedCountsClient }
  );
  assert.equal(Object.getPrototypeOf(hardenedCounts), null);
  assert.equal(hardenedCounts['bank-1'], 1);
  assert.equal(hardenedCounts['bank-fake-arr'], undefined);
  assert.equal(hardenedCounts['bank-fake-proto'], undefined);

  // 3c. Strict plain-record, sparse array, Object.create(null) parity, prototype keys & pollution tests (#2824).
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
      await withQuietConsole(fn);
    } finally {
      for (const key of Object.keys(props)) {
        const desc = saved.get(key);
        if (desc) Object.defineProperty(Object.prototype, key, desc);
        else delete protoRecord[key];
      }
    }
  }

  async function withPollutedArrayPrototype(
    entries: Array<[number, unknown]>,
    fn: () => Promise<void> | void
  ): Promise<void> {
    const arrProto = Array.prototype as unknown as Record<number, unknown>;
    const saved = new Map<number, PropertyDescriptor | undefined>();
    for (const [idx] of entries) {
      saved.set(idx, Object.getOwnPropertyDescriptor(Array.prototype, idx));
    }
    try {
      for (const [idx, value] of entries) {
        Object.defineProperty(arrProto, idx, {
          value,
          configurable: true,
          writable: true,
        });
      }
      await withQuietConsole(fn);
    } finally {
      for (const [idx] of entries) {
        const desc = saved.get(idx);
        if (desc) Object.defineProperty(Array.prototype, idx, desc);
        else delete arrProto[idx];
      }
    }
  }

  // Non-array, primitive, class-instance, and non-plain prototype payloads return empty results.
  for (const invalidPayload of [
    null,
    undefined,
    'state_owned',
    123,
    true,
    new Date(),
    new Map([['bank_type', 'state_owned']]),
    { bank_type: 'state_owned', bank_count: 5 },
    makeNullProto({ bank_type: 'state_owned', bank_count: 5 }),
    Object.create({ bank_type: 'state_owned', bank_count: 5 }),
  ]) {
    assert.deepEqual(normalizeBankTypeFacets(invalidPayload), []);
  }

  // Fractional < 1, non-finite, negative, non-numeric, non-plain rows are dropped; > 1 decimals floor cleanly.
  assert.deepEqual(
    normalizeBankTypeFacets([
      null,
      undefined,
      'state_owned',
      42,
      new Date(),
      new Map([['bank_type', 'state_owned']]),
      ['foreign', 2],
      Object.assign(['state_owned'], { bank_type: 'state_owned', count: 7 }),
      Object.create({ bank_type: 'state_owned', bank_count: 5 }),
      { bank_type: 'state_owned', bank_count: 0.5 },
      { bank_type: 'state_owned', count: '0.9' },
      { bank_type: 'state_owned', bank_count: -3 },
      { bank_type: 'state_owned', bank_count: Number.POSITIVE_INFINITY },
      { bank_type: 'state_owned', bank_count: Number.NaN },
      { bank_type: 'state_owned', bank_count: '   ' },
      { bank_type: 'state_owned', bank_count: 'not-a-number' },
      { bank_type: '__proto__', bank_count: 9 },
      { bank_type: 'constructor', bank_count: 9 },
      { bank_type: 'toString', bank_count: 9 },
      { bank_type: 'joint_stock', count: 2.9 },
      { bank_type: 'joint_stock', bank_count: '5.8' },
      { bank_type: 'digital_bank', bank_count: 1.7 },
    ]),
    [
      { bank_type: 'joint_stock', bank_count: 5 },
      { bank_type: 'digital_bank', bank_count: 1 },
    ]
  );

  // Object.create(null) parity vs plain objects for normalizeBankTypeFacets
  assert.deepEqual(
    normalizeBankTypeFacets([
      makeNullProto({ bank_type: 'foreign', count: 3 }),
      makeNullProto({ bank_type: 'state_owned', bank_count: '4' }),
    ]),
    normalizeBankTypeFacets([
      { bank_type: 'foreign', count: 3 },
      { bank_type: 'state_owned', bank_count: '4' },
    ])
  );

  // Malformed non-record RPC response envelopes must fail closed (RateDataUnavailableError, #4937),
  // while valid plain-record envelopes with non-array data degrade cleanly to [].
  const nonRecordRpcResponses: unknown[] = [
    null,
    undefined,
    'not-an-object',
    ['array-response'],
    new Map([['data', [{ bank_type: 'state_owned', count: 4 }]]]),
    Object.create({
      data: [{ bank_type: 'state_owned', count: 4 }],
      error: null,
    }),
  ];
  for (const resp of nonRecordRpcResponses) {
    const stub = createBankStubClient({
      rpc: async () =>
        resp as { data: unknown; error: { message: string } | null },
    });
    await assert.rejects(
      () => getBankTypeFacets({ client: stub }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () => getBankItemIdsByType('state_owned', { client: stub }),
      RateDataUnavailableError
    );
  }
  const nonArrayDataRpcResponses: unknown[] = [
    { data: 'not-an-array', error: null },
    { data: { bank_type: 'state_owned', count: 4 }, error: null },
  ];
  for (const resp of nonArrayDataRpcResponses) {
    const stub = createBankStubClient({
      rpc: async () =>
        resp as { data: unknown; error: { message: string } | null },
    });
    assert.deepEqual(await getBankTypeFacets({ client: stub }), []);
    assert.deepEqual(
      await getBankItemIdsByType('state_owned', { client: stub }),
      []
    );
  }

  // Non-plain error payloads (string, Error instance, non-plain Object.create) must reject instead of being dropped
  for (const nonPlainError of [
    'statement timeout',
    new Error('rpc crashed'),
    Object.create({ code: 'PGRST202', status: 404, message: 'schema cache' }),
    Object.assign([], {
      code: 'PGRST202',
      status: 404,
      message: 'schema cache',
    }),
  ]) {
    const errStub = createBankStubClient({
      rpc: async () => ({
        data: null,
        error: nonPlainError as {
          message: string;
          code?: string;
          status?: number;
        },
      }),
    });
    await assert.rejects(
      () => getBankTypeFacets({ client: errStub }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () => getBankItemIdsByType('state_owned', { client: errStub }),
      RateDataUnavailableError
    );
  }

  // Null-prototype parity for RPC response wrapper + deps + client
  const rpcParityPlain = await getBankItemIdsByType('state_owned', {
    client: {
      rpc: async () => ({
        data: [
          null,
          123,
          'not-a-uuid',
          '00000000-0000-0000-0000-000000000000',
          new Date(),
          [vcbUuid],
          Object.assign([], { item_id: vcbUuid }),
          Object.create({ item_id: vcbUuid }),
          vcbUuid,
          { item_id: vcbUuid },
          { id: bidvUuid },
        ],
        error: null,
      }),
      from() {
        throw new Error('unused');
      },
    },
  });
  const rpcParityNullProto = await getBankItemIdsByType(
    'state_owned',
    makeNullProto({
      client: makeNullProto({
        rpc: async () =>
          makeNullProto({
            data: [
              null,
              makeNullProto({ item_id: vcbUuid }),
              makeNullProto({ id: bidvUuid }),
            ],
            error: null,
          }),
        from() {
          throw new Error('unused');
        },
      }),
    })
  );
  assert.deepEqual(rpcParityNullProto, rpcParityPlain);
  assert.deepEqual(rpcParityPlain, [vcbUuid, bidvUuid]);

  // Non-array / primitive / array-like bankSlugs return empty null-prototype record cleanly
  for (const badSlugs of [
    null,
    undefined,
    'bank-1',
    123,
    { 0: 'bank-1', length: 1 },
    Object.create(['bank-1']),
  ]) {
    const res = await getBankProductCountsBatch(
      badSlugs as unknown as readonly string[],
      { client: createBankStubClient({}) }
    );
    assert.equal(Object.getPrototypeOf(res), null);
    assert.equal(Object.keys(res).length, 0);

    const cachedRes = await getCachedBankProductCountsBatch(
      badSlugs as unknown as readonly string[]
    );
    assert.equal(Object.getPrototypeOf(cachedRes), null);
    assert.equal(Object.keys(cachedRes).length, 0);
  }

  // Non-plain DB error and malformed non-record DB response in getBankProductCountsBatch
  // both fail closed with RateDataUnavailableError (#4937).
  const malformedDbQueryClient = createBankStubClient({
    from: () =>
      makeStubQuery(
        async () =>
          Object.create({
            data: [{ id: catBanksId, slug: 'banks' }],
            error: null,
          }) as { data: unknown[] | null; error: null }
      ),
  });
  await assert.rejects(
    () =>
      getBankProductCountsBatch(['bank-1'], {
        client: malformedDbQueryClient,
      }),
    RateDataUnavailableError
  );

  const nonPlainDbErrClient = createBankStubClient({
    from: () =>
      makeStubQuery(async () => ({
        data: null,
        error: Object.create({
          status: 404,
          code: 'PGRST202',
          message: 'schema cache',
        }) as { message: string; code?: string; status?: number },
      })),
  });
  await assert.rejects(
    () =>
      getBankProductCountsBatch(['bank-1'], { client: nonPlainDbErrClient }),
    RateDataUnavailableError
  );

  // Prototype-key slugs ('constructor', 'tostring', 'hasownproperty', '__proto__', 'toString'),
  // mismatched relation_type, Map accumulation across duplicate target slugs, and Object.create(null) parity
  const constructorBankId = makeBankUuid(41);
  const constructorBankIdDup = makeBankUuid(42);
  const toStringBankId = makeBankUuid(43);
  const hasOwnBankId = makeBankUuid(44);
  const otherCatId = makeProductUuid('cccccccc', 77);
  const buildBatchParityClient = (
    useNullProto: boolean
  ): BankDirectoryClient => {
    const wrap = <T extends Record<string, unknown>>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;
    return wrap({
      rpc: async () => wrap({ data: [], error: null }),
      from: (table: string) =>
        makeStubQuery(async ({ ins }) => {
          if (table === 'categories') {
            return wrap({
              data: [
                null,
                Object.assign([], { id: fakeCatId, slug: 'banks' }),
                Object.create({ id: fakeCatId, slug: 'credit-cards' }),
                wrap({ id: catBanksId, slug: 'banks' }),
                wrap({ id: catCreditCardsId, slug: 'credit-cards' }),
                wrap({ id: catBankSavingsId, slug: 'bank-savings' }),
              ],
              error: null,
            });
          }
          if (table === 'items' && Array.isArray(ins.slug)) {
            return wrap({
              data: [
                null,
                'bad-row',
                Object.assign([], { id: fakeBankId, slug: 'bank-1' }),
                Object.create({ id: fakeBankId, slug: 'bank-1' }),
                wrap({ id: bankIds[0]!, slug: 'bank-1' }),
                wrap({ id: constructorBankId, slug: 'constructor' }),
                wrap({ id: constructorBankIdDup, slug: 'constructor' }),
                wrap({ id: toStringBankId, slug: 'toString' }),
                wrap({ id: hasOwnBankId, slug: 'hasOwnProperty' }),
              ],
              error: null,
            });
          }
          if (table === 'item_relations') {
            return wrap({
              data: [
                null,
                Object.assign([], {
                  target_item_id: bankIds[0]!,
                  source_item_id: ccPub2,
                }),
                Object.create({
                  target_item_id: bankIds[0]!,
                  source_item_id: ccPub2,
                }),
                wrap({
                  relation_type: 'part_of_chain',
                  target_item_id: bankIds[0]!,
                  source_item_id: ccPub2,
                }),
                wrap({
                  relation_type: 'issued_by',
                  target_item_id: bankIds[0]!,
                  source_item_id: ccPub1,
                }),
                wrap({
                  target_item_id: constructorBankId,
                  source_item_id: ccPub1,
                }),
                wrap({
                  target_item_id: constructorBankIdDup,
                  source_item_id: savPub1,
                }),
                wrap({
                  target_item_id: toStringBankId,
                  source_item_id: savPub1,
                }),
                wrap({
                  target_item_id: hasOwnBankId,
                  source_item_id: ccPub2,
                }),
              ],
              error: null,
            });
          }
          if (table === 'items') {
            return wrap({
              data: [
                Object.assign([], {
                  id: ccPub2,
                  category_id: catCreditCardsId,
                }),
                Object.create({ id: ccPub1, category_id: catCreditCardsId }),
                wrap({ id: ccPub1, category_id: catCreditCardsId }),
                wrap({ id: savPub1, category_id: catBankSavingsId }),
                wrap({ id: ccPub2, category_id: otherCatId }),
              ],
              error: null,
            });
          }
          return wrap({ data: [], error: null });
        }),
    });
  };

  const slugInputs = [
    'bank-1',
    'constructor',
    'toString',
    'hasOwnProperty',
    '__proto__',
    'prototype',
  ];
  const plainProtoKeyCounts = await getBankProductCountsBatch(slugInputs, {
    client: buildBatchParityClient(false),
  });
  const nullProtoKeyCounts = await getBankProductCountsBatch(
    slugInputs,
    makeNullProto({ client: buildBatchParityClient(true) })
  );
  assert.equal(Object.getPrototypeOf(plainProtoKeyCounts), null);
  assert.equal(Object.getPrototypeOf(nullProtoKeyCounts), null);
  assert.deepEqual(nullProtoKeyCounts, plainProtoKeyCounts);
  assert.equal(plainProtoKeyCounts['bank-1'], 1);
  assert.equal(plainProtoKeyCounts['constructor'], 2);
  assert.equal(plainProtoKeyCounts['tostring'], 1);
  assert.equal(plainProtoKeyCounts['hasownproperty'], undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(plainProtoKeyCounts, 'constructor'),
    true
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(plainProtoKeyCounts, 'tostring'),
    true
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(plainProtoKeyCounts, '__proto__'),
    false
  );

  // Sparse arrays + Array.prototype[0]/[1] pollution (cleaned in try/finally)
  await withPollutedArrayPrototype(
    [
      [0, { bank_type: 'state_owned', bank_count: 99 }],
      [1, { item_id: uuid4 }],
    ],
    async () => {
      const sparseFacets: unknown[] = [];
      sparseFacets[2] = { bank_type: 'joint_stock', bank_count: 5 };
      assert.deepEqual(normalizeBankTypeFacets(sparseFacets), [
        { bank_type: 'joint_stock', bank_count: 5 },
      ]);

      const sparseIds: unknown[] = [];
      sparseIds[2] = uuid3;
      const sparseIdsClient = createBankStubClient({
        rpc: async () => ({ data: sparseIds, error: null }),
      });
      assert.deepEqual(
        await getBankItemIdsByType('state_owned', { client: sparseIdsClient }),
        [uuid3]
      );
    }
  );

  await withPollutedArrayPrototype(
    [
      [0, 'bank-polluted'],
      [1, 'bank-polluted-2'],
    ],
    async () => {
      const sparseSlugs: string[] = [];
      sparseSlugs[2] = 'bank-1';
      let queriedSlugIns: readonly unknown[] = [];
      const sparseCatRows: unknown[] = [];
      sparseCatRows[1] = { id: catBanksId, slug: 'banks' };
      sparseCatRows[2] = { id: catCreditCardsId, slug: 'credit-cards' };
      const sparseItemRows: unknown[] = [];
      sparseItemRows[1] = { id: bankIds[0]!, slug: 'bank-1' };
      const sparseRelRows: unknown[] = [];
      sparseRelRows[1] = {
        target_item_id: bankIds[0]!,
        source_item_id: ccPub1,
      };
      const sparseSourceRows: unknown[] = [];
      sparseSourceRows[1] = { id: ccPub1, category_id: catCreditCardsId };

      const sparseCounts = await getBankProductCountsBatch(sparseSlugs, {
        client: createBankStubClient({
          from(table) {
            if (table === 'categories') {
              return makeStubQuery(async () => ({
                data: sparseCatRows,
                error: null,
              }));
            }
            if (table === 'items') {
              return makeStubQuery(async ({ ins }) => {
                if (Array.isArray(ins.slug)) {
                  queriedSlugIns = ins.slug;
                  return { data: sparseItemRows, error: null };
                }
                return { data: sparseSourceRows, error: null };
              });
            }
            if (table === 'item_relations') {
              return makeStubQuery(async () => ({
                data: sparseRelRows,
                error: null,
              }));
            }
            throw new Error(`Unexpected table ${table}`);
          },
        }),
      });
      assert.deepEqual(queriedSlugIns, ['bank-1']);
      assert.equal(sparseCounts['bank-1'], 1);
      assert.equal(sparseCounts['bank-polluted'], undefined);

      // Sparse slugs with only holes must not read Array.prototype[0] in getCachedBankProductCountsBatch
      const emptySparseSlugs: string[] = new Array<string>(2);
      const cachedSparseCounts =
        await getCachedBankProductCountsBatch(emptySparseSlugs);
      assert.equal(Object.getPrototypeOf(cachedSparseCounts), null);
      assert.equal(Object.keys(cachedSparseCounts).length, 0);
    }
  );

  await withPollutedArrayPrototype(
    [
      [0, { id: fakeCatId, slug: 'banks' }],
      [1, { id: fakeBankId, slug: 'bank-1' }],
    ],
    async () => {
      const sparseDbRows: unknown[] = new Array<unknown>(2);
      sparseDbRows[2] = { id: catBanksId, slug: 'banks' };
      sparseDbRows[3] = { id: catCreditCardsId, slug: 'credit-cards' };
      const res = await getBankProductCountsBatch(['bank-1'], {
        client: createBankStubClient({
          from(table) {
            if (table === 'categories') {
              return makeStubQuery(async () => ({
                data: sparseDbRows,
                error: null,
              }));
            }
            if (table === 'items') {
              return makeStubQuery(async ({ ins }) => {
                if (Array.isArray(ins.slug)) {
                  const rows: unknown[] = new Array<unknown>(2);
                  rows[2] = { id: bankIds[0]!, slug: 'bank-1' };
                  return { data: rows, error: null };
                }
                const rows: unknown[] = new Array<unknown>(2);
                rows[2] = { id: ccPub1, category_id: catCreditCardsId };
                return { data: rows, error: null };
              });
            }
            if (table === 'item_relations') {
              const rows: unknown[] = new Array<unknown>(2);
              rows[2] = { target_item_id: bankIds[0]!, source_item_id: ccPub1 };
              return makeStubQuery(async () => ({ data: rows, error: null }));
            }
            throw new Error(`Unexpected table ${table}`);
          },
        }),
      });
      assert.equal(res['bank-1'], 1);
    }
  );

  // Inherited Object.prototype pollution must be ignored across facets, RPCs, deps & batch counts (cleaned in try/finally)
  let pollutedClientInvoked = false;
  await withPollutedObjectPrototype(
    {
      bank_type: 'state_owned',
      bank_count: 99,
      count: 88,
      item_id: uuid4,
      id: catBanksId,
      slug: 'banks',
      target_item_id: bankIds[0]!,
      source_item_id: ccPub2,
      relation_type: 'unrelated_relation',
      category_id: catCreditCardsId,
      data: [{ bank_type: 'state_owned', bank_count: 99 }],
      error: { code: '500', message: 'polluted error' },
      code: 'PGRST202',
      status: 404,
      message: 'polluted error message',
      rpc: async () => {
        pollutedClientInvoked = true;
        return { data: [], error: null };
      },
      from: () => {
        pollutedClientInvoked = true;
        throw new Error('polluted from should never run');
      },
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
      // Own properties override polluted Object.prototype, while missing own props are rejected
      assert.deepEqual(
        normalizeBankTypeFacets([
          {},
          { bank_type: 'digital_bank' },
          { bank_count: 5 },
          { bank_type: 'foreign', count: 3 },
          { bank_type: 'joint_stock', bank_count: 6 },
        ]),
        [
          { bank_type: 'joint_stock', bank_count: 6 },
          { bank_type: 'foreign', bank_count: 3 },
        ]
      );

      // Empty RPC response `{}` fails closed instead of inheriting polluted Object.prototype.data/error (#5029)
      const emptyRespStub = createBankStubClient({
        rpc: async () => ({}) as { data: unknown; error: null },
      });
      await assert.rejects(
        () => getBankTypeFacets({ client: emptyRespStub }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted error')
      );
      // Genuine empty envelope with own data/error ignores polluted Object.prototype.status/error/data
      assert.deepEqual(
        await getBankTypeFacets({
          client: createBankStubClient({
            rpc: async () => ({ data: [], error: null }),
          }),
        }),
        []
      );
      assert.deepEqual(
        await getBankItemIdsByType('state_owned', {
          client: createBankStubClient({
            rpc: async () => ({
              data: [{}, { id: uuid3 }],
              error: null,
            }),
          }),
        }),
        [uuid3]
      );

      // Real DB error lacking own status/code/message must NOT inherit polluted 404 / PGRST202 / message
      await assert.rejects(
        () =>
          getBankTypeFacets({
            client: createBankStubClient({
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

      // Empty `{}` DB rows are ignored, while valid item_relations without own relation_type still count
      const countsUnderPollution = await getBankProductCountsBatch(['bank-1'], {
        client: createBankStubClient({
          from: (table) =>
            makeStubQuery(async ({ ins }) => {
              if (table === 'categories') {
                return {
                  data: [
                    {},
                    { id: catBanksId, slug: 'banks' },
                    { id: catCreditCardsId, slug: 'credit-cards' },
                  ],
                  error: null,
                };
              }
              if (table === 'items' && Array.isArray(ins.slug)) {
                return {
                  data: [{}, { id: bankIds[0]!, slug: 'bank-1' }],
                  error: null,
                };
              }
              if (table === 'item_relations') {
                return {
                  data: [
                    {},
                    { target_item_id: bankIds[0]!, source_item_id: ccPub1 },
                  ],
                  error: null,
                };
              }
              if (table === 'items') {
                return {
                  data: [{}, { id: ccPub1, category_id: catCreditCardsId }],
                  error: null,
                };
              }
              return { data: [], error: null };
            }),
        }),
      });
      assert.equal(countsUnderPollution['bank-1'], 1);

      // Class-based client (SupabaseClient pattern) works with `this` binding even under Object.prototype pollution
      class ClassBankClient {
        private readonly facetCount: number;
        private readonly bankUuid: string;
        constructor(facetCount: number, bankUuid: string) {
          this.facetCount = facetCount;
          this.bankUuid = bankUuid;
        }
        async rpc(fn: string) {
          if (fn === 'get_bank_type_facets') {
            return {
              data: [{ bank_type: 'state_owned', count: this.facetCount }],
              error: null,
            };
          }
          return { data: [this.bankUuid], error: null };
        }
        from(table: string) {
          if (table === 'categories') {
            return makeStubQuery(async () => ({
              data: [
                { id: catBanksId, slug: 'banks' },
                { id: catCreditCardsId, slug: 'credit-cards' },
              ],
              error: null,
            }));
          }
          if (table === 'item_relations') {
            return makeStubQuery(async () => ({
              data: [{ target_item_id: this.bankUuid, source_item_id: ccPub1 }],
              error: null,
            }));
          }
          if (table === 'items') {
            return makeStubQuery(async ({ ins }) => {
              if (Array.isArray(ins.slug)) {
                return {
                  data: [{ id: this.bankUuid, slug: 'bank-1' }],
                  error: null,
                };
              }
              return {
                data: [{ id: ccPub1, category_id: catCreditCardsId }],
                error: null,
              };
            });
          }
          throw new Error(`Unexpected table ${table}`);
        }
      }
      class SubclassBankClient extends ClassBankClient {}

      const classClient = new ClassBankClient(4, bankIds[0]!);
      const subclassClient = new SubclassBankClient(7, bankIds[0]!);
      assert.deepEqual(
        await getBankTypeFacets({
          client: classClient as unknown as BankDirectoryClient,
        }),
        [{ bank_type: 'state_owned', bank_count: 4 }]
      );
      assert.deepEqual(
        await getBankTypeFacets(
          makeNullProto({
            client: subclassClient as unknown as BankDirectoryClient,
          })
        ),
        [{ bank_type: 'state_owned', bank_count: 7 }]
      );
      assert.deepEqual(
        await getBankItemIdsByType('state_owned', {
          client: classClient as unknown as BankDirectoryClient,
        }),
        [bankIds[0]!]
      );
      const classBatchCounts = await getBankProductCountsBatch(['bank-1'], {
        client: classClient as unknown as BankDirectoryClient,
      });
      assert.equal(Object.getPrototypeOf(classBatchCounts), null);
      assert.equal(classBatchCounts['bank-1'], 1);

      // Polluted Object.prototype.client / rpc / from must not be picked up from `{}` deps, `{}` client, or non-client objects
      await assert.rejects(() => getBankTypeFacets({}));
      await assert.rejects(() =>
        getBankTypeFacets({ client: {} as unknown as BankDirectoryClient })
      );
      await assert.rejects(() =>
        getBankTypeFacets({
          client: Object.create(null) as unknown as BankDirectoryClient,
        })
      );
      await assert.rejects(() =>
        getBankTypeFacets({
          client: new Date() as unknown as BankDirectoryClient,
        })
      );
      await assert.rejects(() =>
        getBankProductCountsBatch(['bank-1'], {
          client: {
            rpc: async () => ({ data: [], error: null }),
          } as unknown as BankDirectoryClient,
        })
      );
      assert.equal(pollutedClientInvoked, false);
    }
  );

  // 4. applySidebarBankTypeSelect toggles or clears ?type=<bank_type>.
  const bankTypeParams = new URLSearchParams('q=viet&sort=rating_desc');
  applySidebarBankTypeSelect(bankTypeParams, 'state_owned');
  assert.equal(
    bankTypeParams.toString(),
    'q=viet&sort=rating_desc&type=state_owned'
  );
  // Toggling same type clears it cleanly.
  applySidebarBankTypeSelect(bankTypeParams, 'state_owned');
  assert.equal(bankTypeParams.toString(), 'q=viet&sort=rating_desc');
  applySidebarBankTypeSelect(bankTypeParams, 'joint_stock');
  assert.equal(bankTypeParams.get('type'), 'joint_stock');
  applySidebarBankTypeSelect(bankTypeParams, null);
  assert.equal(bankTypeParams.get('type'), null);

  // 5. ReverseRelatedItemsSection category tabs & category-aware price formatting (#2157).
  const mixedIssuedRelations: ReverseItemRelation[] = [
    makeIssuedReverseRel({
      id: 'rel-1',
      slug: 'vietcombank-visa-signature',
      name: 'Vietcombank Visa Signature',
      categorySlug: 'credit-cards',
      categoryName: 'Thẻ tín dụng',
      minPrice: 2_900_000,
      maxPrice: 2_900_000,
      rating: 4.6,
      expertRating: 8.9,
      reviews: 35,
    }),
    makeIssuedReverseRel({
      id: 'rel-2',
      slug: 'vietcombank-digimi-cashback',
      name: 'Vietcombank Digimi Cashback',
      categorySlug: 'credit-cards',
      categoryName: 'Thẻ tín dụng',
      minPrice: 0,
      maxPrice: 0,
      rating: 4.4,
      expertRating: 8.4,
      reviews: 19,
    }),
    makeIssuedReverseRel({
      id: 'rel-3',
      slug: 'vietcombank-tiet-kiem-thuong',
      name: 'Tiết kiệm thường Vietcombank',
      categorySlug: 'bank-savings',
      categoryName: 'Tiết kiệm',
      minPrice: 0.1,
      maxPrice: 4.7,
      rating: 4.5,
      expertRating: 8.6,
      reviews: 48,
    }),
  ];

  const tabs = extractReverseGroupCategoryTabs(mixedIssuedRelations);
  assert.deepEqual(
    tabs.map((t) => [t.categorySlug, t.count]),
    [
      ['credit-cards', 2],
      ['bank-savings', 1],
    ]
  );
  assert.equal(
    filterReverseGroupItemsByCategory(mixedIssuedRelations, 'bank-savings')
      .length,
    1
  );
  assert.equal(
    filterReverseGroupItemsByCategory(mixedIssuedRelations, 'credit-cards')
      .length,
    2
  );
  assert.equal(
    filterReverseGroupItemsByCategory(mixedIssuedRelations, null).length,
    3
  );

  // Price label formatting per category
  const savingsPriceVi = formatReverseItemPriceLabel(
    mixedIssuedRelations[2]!.item,
    'vi',
    { freeAnnualFee: 'Miễn phí' }
  );
  assert.equal(savingsPriceVi?.kind, 'interest_rate');
  assert.equal(savingsPriceVi?.formatted, '0,1% - 4,7%/năm');
  assert.equal(savingsPriceVi?.formatted.includes('₫'), false);

  const freeCardPriceVi = formatReverseItemPriceLabel(
    mixedIssuedRelations[1]!.item,
    'vi',
    { freeAnnualFee: 'Miễn phí' }
  );
  assert.deepEqual(freeCardPriceVi, {
    kind: 'annual_fee',
    formatted: 'Miễn phí',
  });

  // Null min_price with max_price === 0 also resolves to free annual fee (#2157 review).
  assert.deepEqual(
    formatReverseItemPriceLabel(
      {
        category_slug: 'credit-cards',
        min_price: null,
        max_price: 0,
      },
      'vi',
      { freeAnnualFee: 'Miễn phí' }
    ),
    { kind: 'annual_fee', formatted: 'Miễn phí' }
  );

  const paidCardPriceVi = formatReverseItemPriceLabel(
    mixedIssuedRelations[0]!.item,
    'vi',
    { freeAnnualFee: 'Miễn phí' }
  );
  assert.equal(paidCardPriceVi?.kind, 'annual_fee');
  assert.equal(paidCardPriceVi?.formatted, '2.900.000 ₫/năm');

  assert.equal(
    formatReverseItemPriceLabel(
      {
        category_slug: 'real-estate-projects',
        min_price: 3_500_000_000,
        max_price: 5_000_000_000,
      },
      'vi',
      { freeAnnualFee: 'Miễn phí' }
    ),
    null
  );

  const Provider = IntlProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;

  // SSR render of ReverseRelatedItemsSection in vi / en / cs with filter buttons & price lines
  for (const [locale, rawMessages] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale,
          messages: pickClientMessages(
            rawMessages as unknown as Record<string, unknown>,
            'bankDetail'
          ),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReverseRelatedItemsSection, {
          reverse: mixedIssuedRelations,
          reverseStats: [
            {
              relation_type: 'issued_by',
              reverse_label_vi: 'Sản phẩm phát hành',
              reverse_label_en: 'Issued products',
              display_order: 0,
              item_count: 3,
              relation_count: 3,
              avg_user_rating: 4.5,
              avg_expert_rating: 8.6,
              total_authentic_reviews: 102,
            },
          ],
          entityName: 'Vietcombank',
          locale,
          mode: 'bank',
        })
      )
    );
    assert.ok(
      html.includes('data-testid="reverse-relation-tabs-issued_by"') &&
        html.includes('role="group"') &&
        html.includes('aria-pressed="true"') &&
        html.includes('aria-pressed="false"'),
      `${locale} multi-category issued_by must render accessible aria-pressed filter group`
    );
    assert.equal(
      html.includes('role="tablist"') || html.includes('role="tab"'),
      false,
      `${locale} filter group must not use partial tablist/tab ARIA roles without tabpanels`
    );
    assert.ok(
      html.includes('data-testid="reverse-relation-tab-issued_by-all"'),
      `${locale} must render All filter button`
    );
    assert.ok(
      html.includes(
        'data-testid="reverse-relation-tab-issued_by-credit-cards"'
      ),
      `${locale} must render credit-cards tab`
    );
    assert.ok(
      html.includes(
        'data-testid="reverse-relation-tab-issued_by-bank-savings"'
      ),
      `${locale} must render bank-savings tab`
    );
    assert.ok(
      html.includes(
        'data-testid="reverse-related-price-vietcombank-tiet-kiem-thuong"'
      ),
      `${locale} must render savings interest rate line`
    );
    assert.ok(
      html.includes('/credit-cards/vietcombank-visa-signature') &&
        html.includes('/bank-savings/vietcombank-tiet-kiem-thuong')
    );
  }

  // Single-category reverse relation omits category tabs.
  const singleCategoryHtml = renderToStaticMarkup(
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
      React.createElement(ReverseRelatedItemsSection, {
        reverse: [mixedIssuedRelations[0]!, mixedIssuedRelations[1]!],
        reverseStats: [],
        entityName: 'Vietcombank',
        locale: 'vi',
        mode: 'bank',
      })
    )
  );
  assert.equal(
    singleCategoryHtml.includes('reverse-relation-tabs-issued_by'),
    false,
    'Single-category reverse group must omit category tabs'
  );

  // 6. RelatedItemsFields routes issued_by to /banks/[slug] even when category_slug is missing.
  const relatedIssuedHtml = renderToStaticMarkup(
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
        locale: 'vi',
        forward: [
          {
            id: 'fwd-issued-1',
            relation_type: 'issued_by',
            role_label: null,
            phase_or_scope: null,
            display_order: 0,
            is_primary: true,
            sort_order: 0,
            confidence: 1,
            source_url: null,
            forward_label_vi: 'Đơn vị phát hành',
            forward_label_en: 'Issued by',
            is_clickable_field: true,
            item: {
              id: vcbUuid,
              slug: 'vietcombank',
              name: 'Vietcombank',
              brand: 'Vietcombank',
              item_key: 'banks:vietcombank',
              category_slug: null,
              category_name: null,
              entity_type: 'organization',
              thumbnail: null,
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              expert_rating: 8.8,
              authentic_review_count: 180,
            },
          },
        ],
      })
    )
  );
  assert.ok(relatedIssuedHtml.includes('/banks/vietcombank'));
  assert.equal(
    relatedIssuedHtml.includes('/real-estate-developers/vietcombank'),
    false
  );

  // 7. Locale parity, client-isolation & zero em/en-dash check across vi/en/cs.
  for (const [locale, msgs] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    assert.ok(msgs.rate.nav.banks);
    assert.ok(msgs.rate.footer.links.banks);
    assert.ok(msgs.compare.catBanks && msgs.compare.catBanksUnit);
    assert.ok(msgs.leaderboard.catBanks && msgs.leaderboard.tabBanks);
    assert.ok(msgs.reviews.pointCrit_digital_experience);
    assert.ok(msgs.reviews.pointCrit_fees_transparency);
    assert.ok(msgs.reviews.pointCrit_product_ecosystem);
    assert.ok(msgs.bankDetail.jumpNavBankProducts);
    assert.ok(msgs.bankDetail.relatedTrackRecordBankHeading);
    assert.ok(msgs.bankDetail.relatedKpiBankProductCountLabel);
    assert.ok(msgs.bankDetail.relatedAllCategories);
    assert.ok(msgs.bankDetail.relatedAnnualFeeFree);
    assert.ok(msgs.bankDetail.relatedAnnualFeeLabel);
    assert.ok(msgs.bankDetail.relatedInterestRateLabel);
    assert.ok(msgs.homePage.catDescBanks);
    assert.ok(msgs.catalog.meta.banks.titleDefault);
    assert.ok(msgs.catalog.schemas.banks.title);
    assert.ok(msgs.catalog.page.chipBankType);
    assert.ok(msgs.catalog.page.bankProductsTag);
    assert.ok(msgs.catalog.sidebar.bankTypeHeader);
    assert.ok(msgs.catalog.sidebar.allBankTypes);
    const jsonText = JSON.stringify(msgs);
    assert.equal(
      /[\u2013\u2014]/.test(jsonText),
      false,
      `${locale}.json must not contain Unicode em-dash or en-dash`
    );
  }

  // 8. Client-bundle boundary guard: no 'use client' file imports server bank-directory.
  const webSrcRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..'
  );
  const clientFilesImportingServerBankDir: string[] = [];
  const walkClientBoundary = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        walkClientBoundary(fullPath);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const src = fs.readFileSync(fullPath, 'utf8');
        if (
          /^['"]use client['"]/m.test(src) &&
          src.includes('bank-directory')
        ) {
          clientFilesImportingServerBankDir.push(
            path.relative(webSrcRoot, fullPath)
          );
        }
      }
    }
  };
  walkClientBoundary(webSrcRoot);
  assert.deepEqual(
    clientFilesImportingServerBankDir,
    [],
    "'use client' components must import from '@/lib/bank-type-format', never server '@/lib/bank-directory'"
  );

  // Also ensure bankDetail copy never leaks into generic productDetail client payloads.
  assert.equal(
    pickClientMessages(
      viMessages as unknown as Record<string, unknown>,
      'productDetail'
    ).bankDetail,
    undefined
  );
  assert.ok(
    pickClientMessages(
      viMessages as unknown as Record<string, unknown>,
      'bankDetail'
    ).bankDetail
  );

  // 9. ReverseRelatedItemsSection URL tab sync, Tailwind v4 migration, 5-star UI & >=44px tap targets (DOS/Rate#2222).
  assert.equal(sanitizeReverseRelatedTab('credit-cards'), 'credit-cards');
  assert.equal(sanitizeReverseRelatedTab('  BANK-SAVINGS '), 'bank-savings');
  assert.equal(sanitizeReverseRelatedTab('all'), null);
  assert.equal(sanitizeReverseRelatedTab('ALL'), null);
  assert.equal(sanitizeReverseRelatedTab('__proto__'), null);
  assert.equal(sanitizeReverseRelatedTab('constructor'), null);
  assert.equal(sanitizeReverseRelatedTab('credit-cards\n'), null);
  assert.equal(sanitizeReverseRelatedTab('../credit-cards'), null);

  const availableBankTabs = ['credit-cards', 'bank-savings'] as const;
  assert.equal(
    parseReverseRelatedTabParam('?tab=CREDIT-CARDS', availableBankTabs),
    'credit-cards'
  );
  assert.equal(
    parseReverseRelatedTabParam(
      '?province=ho-chi-minh&tab=bank-savings',
      availableBankTabs
    ),
    'bank-savings'
  );
  assert.equal(
    parseReverseRelatedTabParam('?tab=all', availableBankTabs),
    null
  );
  assert.equal(
    parseReverseRelatedTabParam('?tab=smartphones', availableBankTabs),
    null
  );
  assert.equal(
    parseReverseRelatedTabParam('?tab=__proto__', availableBankTabs),
    null
  );

  const mergedTabParams = mergeReverseRelatedTabSearchParams(
    '?province=ho-chi-minh&district=quan-1&utm_source=fb',
    'credit-cards'
  );
  assert.equal(mergedTabParams.get('province'), 'ho-chi-minh');
  assert.equal(mergedTabParams.get('district'), 'quan-1');
  assert.equal(mergedTabParams.get('utm_source'), 'fb');
  assert.equal(mergedTabParams.get('tab'), 'credit-cards');

  assert.equal(
    buildReverseRelatedTabHistoryUrl(
      {
        pathname: '/banks/vietcombank',
        search: '?province=ho-chi-minh&tab=credit-cards',
        hash: '#related-portfolio-section',
      },
      null
    ),
    '/banks/vietcombank?province=ho-chi-minh#related-portfolio-section'
  );

  const bankReplaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockBankHistory = {
    state: { scrollKey: 'bank-vcb' },
    replaceState: (
      data: unknown,
      _unused: string,
      url?: string | URL | null
    ) => {
      bankReplaceCalls.push({ state: data, url });
    },
  };

  assert.equal(
    syncReverseRelatedTabHistory(
      {
        pathname: '/banks/vietcombank',
        search: '?province=ho-chi-minh&district=quan-1',
        hash: '#related-portfolio-section',
      },
      mockBankHistory,
      null
    ),
    false,
    'default tab with no ?tab param must not trigger redundant replaceState'
  );
  assert.equal(bankReplaceCalls.length, 0);

  assert.equal(
    syncReverseRelatedTabHistory(
      {
        pathname: '/banks/vietcombank',
        search: '?province=ho-chi-minh&district=quan-1',
        hash: '#related-portfolio-section',
      },
      mockBankHistory,
      'bank-savings'
    ),
    true
  );
  assert.deepEqual(bankReplaceCalls[0], {
    state: { scrollKey: 'bank-vcb' },
    url: '/banks/vietcombank?province=ho-chi-minh&district=quan-1&tab=bank-savings#related-portfolio-section',
  });

  // Clearing back to default ('all' / null) strips ?tab while keeping unrelated params and hash.
  assert.equal(
    syncReverseRelatedTabHistory(
      {
        pathname: '/banks/vietcombank',
        search: '?province=ho-chi-minh&district=quan-1&tab=bank-savings',
        hash: '#related-portfolio-section',
      },
      mockBankHistory,
      null
    ),
    true
  );
  assert.deepEqual(bankReplaceCalls[1], {
    state: { scrollKey: 'bank-vcb' },
    url: '/banks/vietcombank?province=ho-chi-minh&district=quan-1#related-portfolio-section',
  });

  // Invalid/default ?tab=all or ?tab=unknown is normalized out via replaceState.
  assert.equal(
    syncReverseRelatedTabHistory(
      {
        pathname: '/banks/vietcombank',
        search: '?province=ha-noi&tab=all',
        hash: '',
      },
      mockBankHistory,
      null
    ),
    true
  );
  assert.deepEqual(bankReplaceCalls[2], {
    state: { scrollKey: 'bank-vcb' },
    url: '/banks/vietcombank?province=ha-noi',
  });
  assert.equal(hasReverseRelatedTabParam('?province=ha-noi'), false);
  assert.equal(
    hasReverseRelatedTabParam('?province=ha-noi&tab=credit-cards'),
    true
  );

  // ISR & hydration guard: banks/[slug]/page.tsx keeps revalidate = 1800 without searchParams,
  // and ReverseRelatedItemsSection avoids useSearchParams.
  const bankDetailPageSrc = fs.readFileSync(
    path.join(appLocaleDir, 'banks/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(bankDetailPageSrc.includes('export const revalidate = 1800;'));
  assert.equal(bankDetailPageSrc.includes('searchParams'), false);

  const tailwindCssSrc = fs.readFileSync(
    path.join(webRoot, 'src/app/style/tailwind.css'),
    'utf8'
  );
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCssSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  const reverseSectionSrc = fs.readFileSync(
    path.join(webRoot, 'src/components/item/ReverseRelatedItemsSection.tsx'),
    'utf8'
  );
  const chainSectionSrc = fs.readFileSync(
    path.join(webRoot, 'src/components/item/ChainBranchesSection.tsx'),
    'utf8'
  );
  const relatedFieldsSrc = fs.readFileSync(
    path.join(webRoot, 'src/components/item/RelatedItemsFields.tsx'),
    'utf8'
  );
  const reverseUrlSrc = fs.readFileSync(
    path.join(webRoot, 'src/lib/reverse-related-url.ts'),
    'utf8'
  );

  assert.equal(reverseSectionSrc.includes('useSearchParams'), false);
  assert.ok(reverseSectionSrc.includes('window.location.search'));
  assert.ok(reverseSectionSrc.includes('syncReverseRelatedTabHistory'));
  assert.ok(reverseUrlSrc.includes('replaceState'));

  const legacyBootstrapPatterns: Array<[string, RegExp]> = [
    ['btn-*', /\bbtn-/],
    ['card-body / card-header', /\bcard-(?:body|header)\b/],
    ['form-select*', /\bform-select(?:-[a-z]+)?\b/],
    ['form-control / form-label', /\bform-(?:control|label)\b/],
    [
      'd-flex / d-inline-flex / d-block / d-inline-block',
      /\bd-(?:inline-)?(?:flex|block)\b/,
    ],
    ['flex-column / flex-*-row', /\bflex-(?:column|(?:sm|md|lg|xl)-row)\b/],
    [
      'justify-content-* / align-items-*',
      /\b(?:justify-content|align-items)-[a-z-]+\b/,
    ],
    ['fw-* / fs-*', /\b(?:fw-(?:bold|semibold|medium)|fs-\d+)\b/],
    [
      'text-truncate / text-nowrap / text-decoration-none',
      /\b(?:text-truncate|text-nowrap|text-decoration-none)\b/,
    ],
    [
      'text-muted / text-dark / text-secondary / text-danger',
      /\btext-(?:muted|dark|secondary|danger)\b/,
    ],
    [
      'rounded-2 / rounded-3 / rounded-pill / rounded-full',
      /\brounded-(?:2|3|pill|full)\b/,
    ],
    ['h-100 / small / h4 / h6', /\b(?:h-100|small|h4|h6)\b/],
    [
      'Bootstrap spacing mb-0..4 / mt-1..4 / pt-2..3 / p-3..4 / px-3 / py-1 / gap-1..2 / g-2..3',
      /\b(?:mb-[0-4]|mt-[1-4]|pt-[23]|p-[34]|px-3|py-1|gap-[12]|g-[23])\b/,
    ],
    [
      'Bootstrap grid row / col-*',
      /(?<![-:a-zA-Z0-9_])(?:row|col-(?:lg|md|sm|xl|xxl|\d+))(?![-:a-zA-Z0-9_])/,
    ],
  ];

  for (const [label, src] of [
    ['ReverseRelatedItemsSection.tsx', reverseSectionSrc],
    ['ChainBranchesSection.tsx', chainSectionSrc],
    ['RelatedItemsFields.tsx', relatedFieldsSrc],
    ['reverse-related-url.ts', reverseUrlSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must not contain Unicode em-dash or en-dash`
    );
  }

  for (const [label, src] of [
    ['ReverseRelatedItemsSection.tsx', reverseSectionSrc],
    ['ChainBranchesSection.tsx', chainSectionSrc],
    ['RelatedItemsFields.tsx', relatedFieldsSrc],
  ] as const) {
    assert.ok(
      src.includes('data-slot="link"'),
      `${label} must set data-slot="link" on IntentLink cards/pills`
    );
    for (const [patternName, re] of legacyBootstrapPatterns) {
      assert.doesNotMatch(
        src,
        re,
        `${label} must not contain legacy Bootstrap class (${patternName})`
      );
    }
  }

  // >= 44px mobile tap targets (min-h-11) & 5-star UI rule (zero /10 numbers).
  assert.ok(relatedFieldsSrc.includes('min-h-11'));
  assert.ok(reverseSectionSrc.includes('min-h-11'));
  assert.ok(chainSectionSrc.includes('min-h-11'));
  assert.ok(relatedIssuedHtml.includes('min-h-11'));
  assert.equal(relatedIssuedHtml.includes('/10'), false);

  const bankRenderHtml = renderToStaticMarkup(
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
        reverse: mixedIssuedRelations,
        reverseStats: [],
        entityName: 'Vietcombank',
        locale: 'vi',
        mode: 'bank',
      })
    )
  );
  assert.ok(bankRenderHtml.includes('min-h-11'));
  assert.ok(bankRenderHtml.includes('data-slot="link"'));
  assert.equal(bankRenderHtml.includes('/10'), false);

  console.warn('✅ Banks Directory & Tabbed Issued Products suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
