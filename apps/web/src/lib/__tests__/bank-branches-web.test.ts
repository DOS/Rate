import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'next-intl';
import {
  BANK_BRANCH_SERVICE_CODES as ROOT_BANK_BRANCH_SERVICE_CODES,
  BANK_BRANCH_TYPE_CODES as ROOT_BANK_BRANCH_TYPE_CODES,
  BANK_BRANCHES_CUSTOM_FIELD_KEYS as ROOT_BANK_BRANCHES_CUSTOM_FIELD_KEYS,
  RATE_ROUTES,
  type BankBranchServiceCode as RootBankBranchServiceCode,
  type BankBranchTypeCode as RootBankBranchTypeCode,
} from '@repo/shared-data';
import {
  BANK_BRANCH_SERVICE_CODES,
  BANK_BRANCH_TYPE_CODES,
  BANK_BRANCHES_CUSTOM_FIELD_KEYS,
  RELATION_TYPES_CATALOG,
  getRatingCriteria,
  getRatingCriteriaVersion,
  type BankBranchServiceCode,
  type BankBranchTypeCode,
  type ChainBranchesPayload,
  type ForwardItemRelation,
  type ReverseItemRelation,
} from '@repo/shared-data/rules';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { isCanonicalTrayCategorySlug } from '../../components/compare/compare-tray';
import ChainBranchesSection from '../../components/item/ChainBranchesSection';
import RelatedItemsFields from '../../components/item/RelatedItemsFields';
import ReverseRelatedItemsSection from '../../components/item/ReverseRelatedItemsSection';
import { resolveLeaderboardEntityFlags } from '../../components/leaderboard/LeaderboardExplorer';
import {
  ALL_PLACE_CATEGORY_SLUGS,
  parseCatalogLocationSectorFilters,
  parseProductsFilterBounds,
} from '../../server/rate/api-handler';
import {
  MCP_SUPPORTED_CATEGORY_COUNT,
  SUPPORTED_PLACE_CATEGORY_ENUM,
  buildRateLlmsTxt,
} from '../../server/rate/mcp';
import { getCategoryFilterSchema } from '../category-filters';
import { CLIENT_MESSAGE_SCOPES, pickClientMessages } from '../client-messages';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import { imagePlaceholderKind } from '../image-placeholder';
import {
  categoryCriteriaForSlug,
  leaderboardCriteriaForCategory,
} from '../leaderboard-engine';
import {
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  formatPlaceKindLabel,
  resolvePlaceJsonLdType,
} from '../place-details';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  getCategoryRouteHref,
  isBankBranchPlaceCategorySlug,
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '../rate-domain-core';

const Provider = IntlProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const BANK_UUID = '11111111-1111-4111-8111-111111111101';
const BRANCH_UUID = '22222222-2222-4222-8222-222222222201';
const CARD_UUID = '33333333-3333-4333-8333-333333333301';

async function main() {
  console.warn(
    '🧪 Bank Branches & /banks/[slug] Branch Explorer suite (DOS/Rate#2276)'
  );

  // 1. Canonical registration, Place classification, routes, & part_of_chain source allowlist
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
  assert.deepEqual([...BANK_BRANCH_PLACE_CATEGORY_SLUGS], ['bank-branches']);
  assert.equal(isCanonicalCategorySlug('bank-branches'), true);
  assert.equal(isPlaceCategorySlug('bank-branches'), true);
  assert.equal(isBankBranchPlaceCategorySlug('bank-branches'), true);
  assert.equal(isOrganizationCategorySlug('bank-branches'), false);
  assert.equal(isNonRetailCategoryOrEntity('bank-branches'), true);
  assert.equal(RATE_ROUTES.BANK_BRANCHES, '/bank-branches');
  assert.equal(getCategoryRouteHref('bank-branches'), '/bank-branches');
  assert.equal(imagePlaceholderKind('bank-branches'), 'bank');
  assert.equal(isCanonicalTrayCategorySlug('bank-branches'), true);

  assert.equal(
    RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.length,
    11
  );
  assert.ok(
    RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.includes(
      'bank-branches'
    )
  );
  assert.deepEqual(
    RELATION_TYPES_CATALOG.part_of_chain.allowedTargetCategories,
    ['chains', 'banks']
  );

  // 2. Criteria v8 (sum=100) and leaderboard flags
  assert.equal(getRatingCriteriaVersion('bank-branches'), 8);
  const branchCriteria = getRatingCriteria('bank-branches');
  assert.deepEqual(
    branchCriteria.map((c) => c.key),
    ['service_quality', 'speed', 'convenience', 'location', 'transparency']
  );
  assert.equal(
    branchCriteria.reduce((acc, c) => acc + c.weight, 0),
    100
  );
  assert.deepEqual(
    branchCriteria.filter((c) => c.required).map((c) => c.key),
    ['service_quality']
  );
  assert.deepEqual(categoryCriteriaForSlug('bank-branches'), [
    'service_quality',
    'speed',
    'convenience',
    'location',
    'transparency',
  ]);
  assert.deepEqual(leaderboardCriteriaForCategory('bank-branches'), []);
  assert.deepEqual(resolveLeaderboardEntityFlags('bank-branches'), {
    isOrganization: false,
    isPlace: true,
    isNonRetail: true,
  });

  // 3. Custom fields formatting & 1:1 parity across shared-data, importer, and custom-fields-display.ts
  assert.deepEqual(
    [...BANK_BRANCH_TYPE_CODES],
    [
      'headquarters',
      'main_branch',
      'branch',
      'transaction_office',
      'atm_kiosk',
      'priority_lounge',
    ]
  );
  assert.deepEqual(
    [...BANK_BRANCH_SERVICE_CODES],
    [
      'atm',
      'cdm',
      'teller',
      'foreign_exchange',
      'safe_deposit',
      'wealth_management',
      'business_banking',
      'mortgage',
    ]
  );
  assert.deepEqual(
    [...BANK_BRANCHES_CUSTOM_FIELD_KEYS],
    [
      'branch_type',
      'services',
      'atm_24_7',
      'cdm_deposit',
      'open_saturday',
      'has_parking',
    ]
  );
  assert.equal(ROOT_BANK_BRANCH_TYPE_CODES, BANK_BRANCH_TYPE_CODES);
  assert.equal(ROOT_BANK_BRANCH_SERVICE_CODES, BANK_BRANCH_SERVICE_CODES);
  assert.equal(
    ROOT_BANK_BRANCHES_CUSTOM_FIELD_KEYS,
    BANK_BRANCHES_CUSTOM_FIELD_KEYS
  );
  const rootBranchTypeSample: RootBankBranchTypeCode = 'priority_lounge';
  const rulesBranchTypeSample: BankBranchTypeCode = rootBranchTypeSample;
  const rootServiceSample: RootBankBranchServiceCode = 'wealth_management';
  const rulesServiceSample: BankBranchServiceCode = rootServiceSample;
  assert.ok(BANK_BRANCH_TYPE_CODES.includes(rulesBranchTypeSample));
  assert.ok(BANK_BRANCH_SERVICE_CODES.includes(rulesServiceSample));

  const branchTypeChecks = [
    ['headquarters', 'Hội sở chính', 'Headquarters', 'Centrála'],
    [
      'main_branch',
      'Chi nhánh chính / Sở giao dịch',
      'Main branch',
      'Hlavní pobočka',
    ],
    ['branch', 'Chi nhánh / Sở giao dịch', 'Branch', 'Pobočka'],
    [
      'transaction_office',
      'Phòng giao dịch',
      'Transaction Office',
      'Obchodní místo',
    ],
    [
      'atm_kiosk',
      'Điểm ATM / Kiosk tự động',
      'ATM / Self-service kiosk',
      'Bankomat / Samoobslužný kiosek',
    ],
    [
      'priority_lounge',
      'Trung tâm khách hàng ưu tiên',
      'Priority banking lounge',
      'Prémiová pobočka',
    ],
  ] as const;
  assert.deepEqual(
    branchTypeChecks.map(([code]) => code),
    [...BANK_BRANCH_TYPE_CODES]
  );
  for (const [code, viVal, enVal, csVal] of branchTypeChecks) {
    assert.equal(
      buildCustomFieldDisplayRows(
        { branch_type: code },
        'bank-branches',
        'vi'
      )[0]?.value,
      viVal
    );
    assert.equal(
      buildCustomFieldDisplayRows(
        { branch_type: code },
        'bank-branches',
        'en'
      )[0]?.value,
      enVal
    );
    assert.equal(
      buildCustomFieldDisplayRows(
        { branch_type: code },
        'bank-branches',
        'cs'
      )[0]?.value,
      csVal
    );
  }

  for (const code of BANK_BRANCH_TYPE_CODES) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { branch_type: code },
        'bank-branches',
        locale
      )[0];
      assert.ok(
        row && row.value !== code && row.lang === undefined,
        `bank-branches branch_type=${code} (${locale}) must be localized`
      );
    }
  }

  for (const serviceCode of BANK_BRANCH_SERVICE_CODES) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { services: serviceCode },
        'bank-branches',
        locale
      )[0];
      assert.ok(
        row && row.value !== serviceCode && row.lang === undefined,
        `bank-branches services=${serviceCode} (${locale}) must be localized`
      );
    }
  }

  const branchRowsVi = buildCustomFieldDisplayRows(
    {
      has_parking: true,
      open_saturday: false,
      cdm_deposit: true,
      atm_24_7: true,
      services: [...BANK_BRANCH_SERVICE_CODES],
      branch_type: 'transaction_office',
    },
    'bank-branches',
    'vi'
  );
  assert.deepEqual(
    branchRowsVi.map((r) => r.key),
    [...BANK_BRANCHES_CUSTOM_FIELD_KEYS]
  );
  assert.equal(branchRowsVi[0]?.value, 'Phòng giao dịch');
  assert.equal(
    branchRowsVi[1]?.value,
    'Rút tiền ATM, Nộp tiền tự động CDM, Giao dịch tại quầy, Thu đổi ngoại tệ, Thuê két sắt an toàn, Quản lý tài sản & ưu tiên, Khách hàng doanh nghiệp, Vay mua nhà & thế chấp'
  );
  assert.equal(branchRowsVi[2]?.value, 'Có ATM 24/7');
  assert.equal(branchRowsVi[3]?.value, 'Có máy nộp tiền CDM');
  assert.equal(branchRowsVi[4]?.value, 'Không');
  assert.equal(branchRowsVi[5]?.value, 'Có');

  const branchRowsEn = buildCustomFieldDisplayRows(
    {
      has_parking: false,
      open_saturday: true,
      cdm_deposit: true,
      atm_24_7: true,
      services: [...BANK_BRANCH_SERVICE_CODES],
      branch_type: 'branch',
    },
    'bank-branches',
    'en'
  );
  assert.deepEqual(
    branchRowsEn.map((r) => r.key),
    [...BANK_BRANCHES_CUSTOM_FIELD_KEYS]
  );
  assert.equal(branchRowsEn[0]?.value, 'Branch');
  assert.equal(
    branchRowsEn[1]?.value,
    'ATM, Cash deposit (CDM), Teller counter, Foreign exchange, Safe deposit box, Wealth management, Business banking, Mortgage & home loans'
  );
  assert.equal(branchRowsEn[2]?.value, '24/7 ATM available');
  assert.equal(branchRowsEn[3]?.value, 'Cash deposit machine (CDM)');
  assert.equal(branchRowsEn[4]?.value, 'Yes');
  assert.equal(branchRowsEn[5]?.value, 'No');

  // Verify 1:1 source parity across packages/shared-data, apps/web/src/lib/custom-fields-display.ts, and apps/importer/src/shopee/product-normalizer.ts
  const parityTestDir = path.dirname(fileURLToPath(import.meta.url));
  const parityWebRoot = path.resolve(parityTestDir, '../../..');
  const parityRepoRoot = path.resolve(parityWebRoot, '../..');
  const displaySrc = fs.readFileSync(
    path.join(parityWebRoot, 'src/lib/custom-fields-display.ts'),
    'utf8'
  );
  const displayOrderBlock = displaySrc.match(
    /'bank-branches':\s*\[([\s\S]*?)\]/
  )?.[1];
  assert.ok(
    displayOrderBlock,
    'custom-fields-display.ts must define bank-branches key order'
  );
  assert.deepEqual(
    [...displayOrderBlock.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]),
    [...BANK_BRANCHES_CUSTOM_FIELD_KEYS]
  );

  const displayBranchTypeBlock = displaySrc.match(
    /const BANK_BRANCH_TYPE_ENUM[\s\S]*?=\s*\{([\s\S]*?)\n\};/
  )?.[1];
  assert.ok(
    displayBranchTypeBlock,
    'custom-fields-display.ts must define BANK_BRANCH_TYPE_ENUM'
  );
  assert.deepEqual(
    [...displayBranchTypeBlock.matchAll(/^\s{2}([a-z0-9_]+):\s*\{/gm)].map(
      (m) => m[1]
    ),
    [...BANK_BRANCH_TYPE_CODES]
  );

  const displayServicesBlock = displaySrc.match(
    /const BANK_BRANCH_SERVICES_ENUM[\s\S]*?=\s*\{([\s\S]*?)\n\};/
  )?.[1];
  assert.ok(
    displayServicesBlock,
    'custom-fields-display.ts must define BANK_BRANCH_SERVICES_ENUM'
  );
  assert.deepEqual(
    [...displayServicesBlock.matchAll(/^\s{2}([a-z0-9_]+):\s*\{/gm)].map(
      (m) => m[1]
    ),
    [...BANK_BRANCH_SERVICE_CODES]
  );

  const normalizerSrc = fs.readFileSync(
    path.join(parityRepoRoot, 'apps/importer/src/shopee/product-normalizer.ts'),
    'utf8'
  );
  const preAtmKioskBlock = normalizerSrc.match(
    /const BANK_BRANCH_PRE_ATM_KIOSK_RULES[\s\S]*?=\s*\[([\s\S]*?)\n\];/
  )?.[1];
  const atmKioskBlock = normalizerSrc.match(
    /const BANK_BRANCH_ATM_KIOSK_RULES[\s\S]*?=\s*\[([\s\S]*?)\n\];/
  )?.[1];
  assert.ok(
    preAtmKioskBlock && atmKioskBlock,
    'product-normalizer.ts must define bank-branch type rules'
  );
  const normalizerBranchTypes = new Set(
    [
      ...preAtmKioskBlock.matchAll(/^\s*'([a-z0-9_]+)',$/gm),
      ...atmKioskBlock.matchAll(/^\s*'([a-z0-9_]+)',$/gm),
    ].map((m) => m[1])
  );
  assert.deepEqual(
    [...normalizerBranchTypes].sort(),
    [...BANK_BRANCH_TYPE_CODES].sort()
  );

  const normalizerServicesBlock = normalizerSrc.match(
    /const BANK_BRANCH_SERVICE_RULES[\s\S]*?=\s*\[([\s\S]*?)\n\];/
  )?.[1];
  assert.ok(
    normalizerServicesBlock,
    'product-normalizer.ts must define BANK_BRANCH_SERVICE_RULES'
  );
  assert.deepEqual(
    [...normalizerServicesBlock.matchAll(/^\s*'([a-z0-9_]+)',$/gm)].map(
      (m) => m[1]
    ),
    [...BANK_BRANCH_SERVICE_CODES]
  );

  const extractorFnBlock = normalizerSrc.match(
    /export function extractBankBranchCustomFields\([\s\S]*?\n\}/
  )?.[0];
  assert.ok(
    extractorFnBlock,
    'product-normalizer.ts must define extractBankBranchCustomFields'
  );
  const extractorKeys = new Set(
    [...extractorFnBlock.matchAll(/\bfields\.([a-z0-9_]+)\s*=/g)].map(
      (m) => m[1]
    )
  );
  assert.deepEqual(
    [...extractorKeys].sort(),
    [...BANK_BRANCHES_CUSTOM_FIELD_KEYS].sort()
  );

  // 4. LocalBusiness JSON-LD with address, geo, openingHours, branchOf, parentOrganization -> /banks/[slug]
  assert.equal(resolvePlaceJsonLdType('bank-branches'), 'LocalBusiness');
  const bankLinkRelation: ForwardItemRelation = {
    id: 'rel-bank-1',
    relation_type: 'part_of_chain',
    forward_label_vi: 'Thuộc hệ thống / chuỗi',
    forward_label_en: 'Part of chain',
    is_clickable_field: true,
    display_order: 5,
    role_label: null,
    phase_or_scope: null,
    is_primary: true,
    sort_order: 0,
    confidence: 1,
    source_url: null,
    item: {
      id: BANK_UUID,
      item_key: 'banks:vietcombank',
      slug: 'vietcombank',
      name: 'Vietcombank',
      brand: 'Vietcombank',
      category_slug: 'banks',
      category_name: 'Ngân hàng',
      entity_type: 'organization',
      thumbnail: null,
      expert_rating: 8.8,
      user_rating_weighted: 4.5,
      rating_score: 4.5,
      authentic_review_count: 180,
    },
  };
  const branchJsonLd = buildPlaceStructuredData({
    name: 'Vietcombank CN TP.HCM',
    categorySlug: 'bank-branches',
    canonicalUrl: 'https://rate.vn/bank-branches/vietcombank-cn-tphcm',
    placeDetail: {
      master_id: BRANCH_UUID,
      place_key: 'vcb-hcm',
      branch_group_key: 'vietcombank',
      geo_lat: 10.7712,
      geo_lng: 106.7042,
      geohash7: 'w3gvk1v',
      address: '5 Công Trường Mê Linh, Bến Nghé, Quận 1',
      province_code: 'ho-chi-minh',
      district_code: 'quan-1',
      price_min: null,
      price_max: null,
      price_tier: null,
      price_unit: null,
      opening_hours: 'Mo-Fr 08:00-16:30',
      phone: '028 3829 7245',
      website: 'https://vietcombank.com.vn',
      cuisine: null,
      star_rating: null,
      overture_confidence: null,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
    ratingValue: 4.4,
    ratingCount: 32,
    itemRelations: [bankLinkRelation],
  });
  assert.equal(branchJsonLd['@type'], 'LocalBusiness');
  assert.equal(branchJsonLd.openingHours, 'Mo-Fr 08:00-16:30');
  assert.deepEqual(branchJsonLd.branchOf, {
    '@type': 'Organization',
    name: 'Vietcombank',
    url: 'https://rate.vn/banks/vietcombank',
  });
  assert.deepEqual(branchJsonLd.parentOrganization, {
    '@type': 'Organization',
    name: 'Vietcombank',
    url: 'https://rate.vn/banks/vietcombank',
  });

  // 5. Client message scope isolation: bankDetail gets chainBranches, productDetail does NOT
  assert.equal(
    (CLIENT_MESSAGE_SCOPES.bankDetail as readonly string[]).includes(
      'chainBranches'
    ),
    true
  );
  assert.equal(
    (CLIENT_MESSAGE_SCOPES.productDetail as readonly string[]).includes(
      'chainBranches'
    ),
    false
  );
  assert.ok(
    pickClientMessages(
      viMessages as unknown as Record<string, unknown>,
      'bankDetail'
    ).chainBranches
  );
  assert.equal(
    pickClientMessages(
      viMessages as unknown as Record<string, unknown>,
      'productDetail'
    ).chainBranches,
    undefined
  );

  // 6. ReverseRelatedItemsSection (mode="bank") & ChainBranchesSection & RelatedItemsFields
  const bankCardReverse: ReverseItemRelation = {
    id: 'rev-card-1',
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
      id: CARD_UUID,
      slug: 'vietcombank-visa-signature',
      name: 'Vietcombank Visa Signature',
      brand: 'Vietcombank',
      item_key: 'credit-cards:vietcombank-visa-signature',
      category_slug: 'credit-cards',
      category_name: 'Thẻ tín dụng',
      entity_type: 'service',
      thumbnail: null,
      rating_score: 4.6,
      user_rating_weighted: 4.6,
      expert_rating: 8.8,
      authentic_review_count: 25,
      min_price: 2_900_000,
      max_price: 2_900_000,
    },
  };
  const bankBranchReverse: ReverseItemRelation = {
    id: 'rev-branch-1',
    relation_type: 'part_of_chain',
    role_label: null,
    phase_or_scope: null,
    display_order: 5,
    is_primary: true,
    sort_order: 0,
    confidence: 1,
    source_url: null,
    reverse_label_vi: 'Chi nhánh thuộc ngân hàng',
    reverse_label_en: 'Bank branches',
    item: {
      id: BRANCH_UUID,
      slug: 'vietcombank-cn-tphcm',
      name: 'Vietcombank CN TP.HCM',
      brand: 'Vietcombank',
      item_key: 'bank-branches:vietcombank-cn-tphcm',
      category_slug: 'bank-branches',
      category_name: 'Chi nhánh ngân hàng',
      entity_type: 'place',
      thumbnail: null,
      rating_score: 4.4,
      user_rating_weighted: 4.4,
      expert_rating: 8.0,
      authentic_review_count: 32,
      min_price: null,
      max_price: null,
    },
  };

  // Bank with issued card + branch: ReverseRelatedItemsSection excludes part_of_chain from list & KPI count (1, not 2!)
  const bankMixedHtml = renderToStaticMarkup(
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
        reverse: [bankCardReverse, bankBranchReverse],
        reverseStats: [
          {
            relation_type: 'issued_by',
            reverse_label_vi: 'Sản phẩm phát hành',
            reverse_label_en: 'Issued products',
            display_order: 0,
            item_count: 1,
            relation_count: 1,
            avg_user_rating: 4.6,
            avg_expert_rating: 8.8,
            total_authentic_reviews: 25,
          },
          {
            relation_type: 'part_of_chain',
            reverse_label_vi: 'Chi nhánh thuộc ngân hàng',
            reverse_label_en: 'Bank branches',
            display_order: 5,
            item_count: 42,
            relation_count: 42,
            avg_user_rating: 4.3,
            avg_expert_rating: 8.1,
            total_authentic_reviews: 210,
          },
        ],
        entityName: 'Vietcombank',
        locale: 'vi',
        excludeListRelationTypes: ['part_of_chain'],
        mode: 'bank',
      })
    )
  );
  assert.ok(bankMixedHtml.includes('/credit-cards/vietcombank-visa-signature'));
  assert.equal(
    bankMixedHtml.includes('/bank-branches/vietcombank-cn-tphcm'),
    false
  );
  assert.ok(bankMixedHtml.includes('>1<'));
  assert.equal(bankMixedHtml.includes('>43<'), false);
  assert.equal(bankMixedHtml.includes('>2<'), false);

  // Bank with ONLY part_of_chain branches (0 issued financial products) suppresses ReverseRelatedItemsSection cleanly
  const bankBranchesOnlyReverseHtml = renderToStaticMarkup(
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
        reverse: [bankBranchReverse],
        reverseStats: [
          {
            relation_type: 'part_of_chain',
            reverse_label_vi: 'Chi nhánh thuộc ngân hàng',
            reverse_label_en: 'Bank branches',
            display_order: 5,
            item_count: 12,
            relation_count: 12,
            avg_user_rating: 4.3,
            avg_expert_rating: 8.1,
            total_authentic_reviews: 60,
          },
        ],
        entityName: 'Vietcombank',
        locale: 'vi',
        excludeListRelationTypes: ['part_of_chain'],
        mode: 'bank',
      })
    )
  );
  assert.equal(bankBranchesOnlyReverseHtml, '');

  // ChainBranchesSection renders bank-branches cards linking to /bank-branches/[slug]
  const bankBranchesPayload: ChainBranchesPayload = {
    total: 1,
    filtered_total: 1,
    limit: 24,
    offset: 0,
    provinces: [{ code: 'ho-chi-minh', count: 1 }],
    districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 1 }],
    branches: [
      {
        item_id: BRANCH_UUID,
        slug: 'vietcombank-cn-tphcm',
        name: 'Vietcombank CN TP.HCM',
        category_slug: 'bank-branches',
        thumbnail_url: null,
        rating_score: 4.4,
        user_rating_weighted: 4.4,
        authentic_review_count: 32,
        expert_rating: 8.0,
        expert_source_count: 2,
        address: '5 Công Trường Mê Linh, Quận 1',
        province_code: 'ho-chi-minh',
        district_code: 'quan-1',
        price_min: null,
        price_max: null,
        price_tier: null,
        price_unit: null,
        opening_hours: 'Mo-Fr 08:00-16:30',
        phone: '028 3829 7245',
        star_rating: null,
      },
    ],
  };
  const bankExplorerHtml = renderToStaticMarkup(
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
      React.createElement(ChainBranchesSection, {
        chainSlug: 'vietcombank',
        chainName: 'Vietcombank',
        initialData: bankBranchesPayload,
        locale: 'vi',
      })
    )
  );
  assert.ok(bankExplorerHtml.includes('data-testid="chain-branches-section"'));
  assert.ok(bankExplorerHtml.includes('/bank-branches/vietcombank-cn-tphcm'));

  // RelatedItemsFields shows localized bank label when part_of_chain points to banks
  for (const [locale, rawMsgs, expectedLabel] of [
    ['vi', viMessages, 'Thuộc ngân hàng'],
    ['en', enMessages, 'Bank'],
    ['cs', csMessages, 'Banka'],
  ] as const) {
    const forwardHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale,
          messages: pickClientMessages(
            rawMsgs as unknown as Record<string, unknown>,
            'productDetail'
          ),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(RelatedItemsFields, {
          locale,
          forward: [bankLinkRelation],
        })
      )
    );
    assert.ok(forwardHtml.includes('/banks/vietcombank'));
    assert.ok(forwardHtml.includes(expectedLabel));
  }

  // 7. Routes, config, filter schema, API/MCP/Place coverage, & i18n integrity
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(testDir, '../../..');
  const appLocaleDir = path.join(webRoot, 'src/app/[locale]');
  assert.ok(fs.existsSync(path.join(appLocaleDir, 'bank-branches/page.tsx')));
  assert.ok(
    fs.existsSync(path.join(appLocaleDir, 'bank-branches/[slug]/page.tsx'))
  );

  const pdvPageSrc = fs.readFileSync(
    path.join(appLocaleDir, 'smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(
    pdvPageSrc.includes(
      '(isChainEntity || isBankEntity) && expertCitationItemId'
    )
  );
  assert.match(
    pdvPageSrc,
    /isChainEntity\s*\|\|\s*isBankEntity\s*\?\s*\['part_of_chain'\]/
  );
  assert.match(
    pdvPageSrc,
    /\(isChainEntity\s*\|\|\s*isBankEntity\)\s*&&\s*\(chainBranches\.total\s*>\s*0\s*\|\|\s*chainBranches\.branches\.length\s*>\s*0\)/
  );

  const nextConfigSrc = fs.readFileSync(
    path.join(webRoot, 'next.config.mjs'),
    'utf8'
  );
  const proxySrc = fs.readFileSync(path.join(webRoot, 'src/proxy.ts'), 'utf8');
  assert.ok(nextConfigSrc.includes('|bank-branches'));
  assert.ok(
    proxySrc.includes('[bB][aA][nN][kK]-[bB][rR][aA][nN][cC][hH][eE][sS]')
  );

  const schema = getCategoryFilterSchema('bank-branches');
  assert.equal(schema.directorySlug, 'places');
  assert.equal(schema.priceRangeMillion.max, 0);

  assert.equal(ALL_PLACE_CATEGORY_SLUGS.includes('bank-branches'), true);
  assert.equal(ALL_PLACE_CATEGORY_SLUGS.length, 12);
  assert.equal(
    SUPPORTED_PLACE_CATEGORY_ENUM.options.includes('bank-branches'),
    true
  );
  assert.equal(
    parseProductsFilterBounds(
      new URLSearchParams({ category: 'bank-branches' })
    )?.categorySlug,
    'bank-branches'
  );
  assert.equal(
    parseCatalogLocationSectorFilters('bank-branches', {
      province: 'ho-chi-minh',
      district: 'quan-1',
    }).ok,
    true
  );
  assert.equal(MCP_SUPPORTED_CATEGORY_COUNT, 38);
  const llmsTxt = buildRateLlmsTxt();
  assert.ok(llmsTxt.includes('bank-branches'));
  assert.ok(
    llmsTxt.includes(
      'Real Estate, `chains`, `banks`, `bank-branches`, `hosting-providers`, `telecom-providers`, `hospitals-clinics`, and `schools`'
    )
  );

  assert.equal(
    formatPlaceKindLabel('bank-branches', 'vi'),
    'chi nhánh ngân hàng'
  );
  assert.equal(formatPlaceKindLabel('bank-branches', 'en'), 'bank branch');
  assert.equal(formatPlaceKindLabel('bank-branches', 'cs'), 'pobočka banky');
  assert.ok(
    buildPlaceTitleCandidates({
      name: 'Vietcombank CN Bến Thành',
      categorySlug: 'bank-branches',
      districtCode: 'quan-1',
      provinceCode: 'ho-chi-minh',
      locale: 'vi',
    })[0]?.includes('chi nhánh ngân hàng')
  );
  assert.ok(
    buildPlaceDescription({
      name: 'Vietcombank CN Bến Thành',
      categorySlug: 'bank-branches',
      districtCode: 'quan-1',
      provinceCode: 'ho-chi-minh',
      ratingStars: 4.5,
      ratingCount: 12,
      locale: 'vi',
    }).includes('chi nhánh ngân hàng tại')
  );

  for (const [locale, msgs] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
  ] as const) {
    assert.ok(msgs.rate.nav['bank-branches']);
    assert.ok(msgs.rate.footer.links['bank-branches']);
    assert.ok(msgs.compare.catBankBranches && msgs.compare.catBankBranchesUnit);
    assert.ok(
      msgs.leaderboard.catBankBranches && msgs.leaderboard.tabBankBranches
    );
    assert.ok(msgs.homePage.catDescBankBranches);
    assert.ok(msgs.catalog.meta['bank-branches'].titleDefault);
    assert.ok(msgs.catalog.schemas['bank-branches'].title);
    assert.ok(msgs.catalog.sidebar.rel_part_of_bank);
    const jsonText = JSON.stringify(msgs);
    assert.equal(
      /[\u2013\u2014]/.test(jsonText),
      false,
      `${locale}.json must not contain Unicode em-dash or en-dash`
    );
  }

  console.warn('✅ Bank Branches & /banks/[slug] Branch Explorer suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
