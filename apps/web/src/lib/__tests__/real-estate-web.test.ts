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
import RelatedItemsFields from '../../components/item/RelatedItemsFields';
import ReverseRelatedItemsSection from '../../components/item/ReverseRelatedItemsSection';
import ProductCard from '../../components/product/ProductCard';
import { EMPTY_RADAR_SIGNAL } from '../deal-radar';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  REAL_ESTATE_CATEGORY_SLUGS,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isRealEstateCategorySlug,
} from '../rate-domain-core';
import { getCategoryFilterSchema } from '../category-filters';
import {
  applySidebarRelationToggle,
  resolveSidebarBrandHeaderKey,
  sanitizeSidebarRelationValues,
} from '../sidebar-copy';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import {
  buildOrganizationStructuredData,
  resolvePlaceJsonLdType,
} from '../place-details';
import { leaderboardCriteriaForCategory } from '../leaderboard-engine';

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const LOCALES = { vi: viMessages, en: enMessages, cs: csMessages } as const;

async function main() {
  console.warn('🧪 Real Estate & Related Items web UI suite (DOS/Rate#2082)');

  // 1. Canonical category sets & entity classification.
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 31);
  assert.deepEqual(
    [...REAL_ESTATE_PLACE_CATEGORY_SLUGS],
    ['real-estate-projects']
  );
  assert.deepEqual(
    [...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS],
    ['real-estate-developers', 'real-estate-contractors', 'property-management']
  );
  for (const slug of REAL_ESTATE_CATEGORY_SLUGS) {
    assert.equal(isCanonicalCategorySlug(slug), true, slug);
    assert.equal(isRealEstateCategorySlug(slug), true, slug);
  }
  assert.equal(isPlaceCategorySlug('real-estate-projects'), true);
  assert.equal(isOrganizationCategorySlug('real-estate-projects'), false);
  for (const orgSlug of REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS) {
    assert.equal(isOrganizationCategorySlug(orgSlug), true, orgSlug);
    assert.equal(isPlaceCategorySlug(orgSlug), false, orgSlug);
    const schema = getCategoryFilterSchema(orgSlug);
    assert.equal(schema.directorySlug, 'organizations');
    assert.equal(schema.priceRangeMillion.max, 0);
    assert.deepEqual(schema.pricePresets, []);
    assert.equal(
      resolveSidebarBrandHeaderKey(schema.directorySlug),
      'sidebar.organizationHeader'
    );
  }

  // 2. App Router routes exist and `/developers` API portal stays untouched.
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const localeAppDir = path.resolve(testDir, '../../app/[locale]');
  for (const slug of REAL_ESTATE_CATEGORY_SLUGS) {
    assert.ok(
      fs.existsSync(path.join(localeAppDir, slug, 'page.tsx')),
      `missing /${slug}/page.tsx`
    );
    assert.ok(
      fs.existsSync(path.join(localeAppDir, slug, '[slug]', 'page.tsx')),
      `missing /${slug}/[slug]/page.tsx`
    );
  }
  assert.ok(
    fs.existsSync(path.join(localeAppDir, 'developers', 'page.tsx')),
    '/developers API portal route must remain intact'
  );

  // 3. Place JSON-LD & Organization JSON-LD + leaderboard criteria.
  assert.equal(resolvePlaceJsonLdType('real-estate-projects'), 'Residence');
  assert.deepEqual(leaderboardCriteriaForCategory('real-estate-projects'), [
    'value',
  ]);
  assert.deepEqual(leaderboardCriteriaForCategory('property-management'), [
    'value',
  ]);
  assert.deepEqual(
    leaderboardCriteriaForCategory('real-estate-developers'),
    []
  );
  assert.deepEqual(
    leaderboardCriteriaForCategory('real-estate-contractors'),
    []
  );

  const orgJsonLd = buildOrganizationStructuredData({
    name: 'Vinhomes',
    canonicalUrl: 'https://rate.vn/real-estate-developers/vinhomes',
    officialWebsite: 'https://vinhomes.vn',
    foundingYear: 2008,
    headquarters: 'Hà Nội',
    ratingValue: 4.4,
    ratingCount: 25,
  });
  assert.equal(orgJsonLd['@type'], 'Organization');
  assert.equal(orgJsonLd.sameAs, 'https://vinhomes.vn/');
  assert.equal(orgJsonLd.foundingDate, '2008');

  // 4. Custom fields formatting across all 4 Real Estate categories (canonical keys + aliases).
  const projectRows = buildCustomFieldDisplayRows(
    {
      property_type: 'urban_area',
      legal_status: 'pink_book_ready',
      total_area_ha: 271,
      building_density_pct: 22.5,
      management_fee_vnd_m2: 18000,
    },
    'real-estate-projects',
    'vi'
  );
  assert.equal(projectRows.length, 5);
  assert.equal(projectRows[0]!.key, 'property_type');
  assert.equal(projectRows[0]!.value, 'Khu đô thị');
  assert.equal(projectRows[1]!.key, 'legal_status');
  assert.equal(projectRows[1]!.value, 'Đã có sổ hồng');
  assert.ok(projectRows[2]!.value.includes('ha'));
  const fiftyYearRows = buildCustomFieldDisplayRows(
    { legal_status: 'fifty_year_ownership' },
    'real-estate-projects',
    'vi'
  );
  assert.equal(fiftyYearRows[0]!.value, 'Sở hữu 50 năm');

  // 5. RelatedItemsFields & ReverseRelatedItemsSection & ProductCard(organization) SSR.
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = LOCALES[locale] as unknown as Record<string, unknown>;
    const score45 = locale === 'cs' ? '4,5' : '4.5';
    const score43 = locale === 'cs' ? '4,3' : '4.3';
    const score44 = locale === 'cs' ? '4,4' : '4.4';

    const forwardHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(RelatedItemsFields, {
          locale,
          forward: [
            {
              id: 'rel-1',
              relation_type: 'developed_by',
              forward_label_vi: 'Chủ đầu tư',
              forward_label_en: 'Developer',
              is_clickable_field: true,
              display_order: 1,
              role_label: null,
              phase_or_scope: null,
              is_primary: true,
              sort_order: 0,
              confidence: 1,
              source_url: null,
              item: {
                id: '22222222-2222-4222-8222-222222222082',
                item_key: 'real-estate-developers:vinhomes',
                slug: 'vinhomes',
                name: 'Vinhomes',
                brand: 'Vinhomes',
                category_slug: 'real-estate-developers',
                category_name: 'Chủ đầu tư',
                entity_type: 'organization',
                thumbnail: null,
                expert_rating: 4.5,
                user_rating_weighted: 4.2,
                rating_score: 4.3,
                authentic_review_count: 40,
              },
            },
            {
              id: 'rel-2',
              relation_type: 'built_by',
              forward_label_vi: 'Nhà thầu xây dựng',
              forward_label_en: 'Contractor',
              is_clickable_field: true,
              display_order: 2,
              role_label: 'Tổng thầu phần thân',
              phase_or_scope: 'Rainbow',
              is_primary: true,
              sort_order: 1,
              confidence: 0.95,
              source_url: null,
              item: {
                id: '33333333-3333-4333-8333-333333332082',
                item_key: 'real-estate-contractors:coteccons',
                slug: 'coteccons',
                name: 'Coteccons',
                brand: 'Coteccons',
                category_slug: 'real-estate-contractors',
                category_name: 'Nhà thầu xây dựng',
                entity_type: 'organization',
                thumbnail: null,
                expert_rating: 4.3,
                user_rating_weighted: 4.1,
                rating_score: 4.2,
                authentic_review_count: 15,
              },
            },
          ],
        })
      )
    );
    assert.ok(forwardHtml.includes('/real-estate-developers/vinhomes'));
    assert.ok(forwardHtml.includes('/real-estate-contractors/coteccons'));
    assert.ok(forwardHtml.includes('Vinhomes'));
    assert.ok(forwardHtml.includes('Coteccons'));
    assert.ok(
      forwardHtml.includes(score45),
      `${locale}: RelatedItemsFields must preserve 0-5 expert_rating 4.5 without halving`
    );
    assert.ok(
      forwardHtml.includes(score43),
      `${locale}: RelatedItemsFields must preserve 0-5 expert_rating 4.3 without halving`
    );
    assert.equal(
      forwardHtml.includes('/10'),
      false,
      `${locale}: RelatedItemsFields must never render /10 scores`
    );

    // Multi-role reverse fixture: same project appears under developed_by AND managed_by ->
    // portfolio KPI must deduplicate to 1 project and 22 reviews (not 2 projects / 44 reviews!).
    const reverseHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ReverseRelatedItemsSection, {
          locale,
          entityName: 'Vinhomes',
          reverse: [
            {
              id: 'rev-1',
              relation_type: 'developed_by',
              reverse_label_vi: 'Dự án đã phát triển',
              reverse_label_en: 'Developed Projects',
              display_order: 1,
              role_label: null,
              phase_or_scope: 'Toàn khu',
              is_primary: true,
              sort_order: 0,
              confidence: 1,
              source_url: null,
              item: {
                id: '11111111-1111-4111-8111-111111112082',
                item_key: 'real-estate-projects:vinhomes-grand-park',
                slug: 'vinhomes-grand-park',
                name: 'Vinhomes Grand Park',
                brand: 'Vinhomes',
                category_slug: 'real-estate-projects',
                category_name: 'Dự án bất động sản',
                entity_type: 'place',
                thumbnail: null,
                expert_rating: 4.4,
                user_rating_weighted: 4.1,
                rating_score: 4.2,
                authentic_review_count: 22,
                min_price: 2_400_000_000,
                max_price: 6_500_000_000,
              },
            },
            {
              id: 'rev-2',
              relation_type: 'managed_by',
              reverse_label_vi: 'Dự án đang quản lý',
              reverse_label_en: 'Managed Projects',
              display_order: 3,
              role_label: 'Ban quản lý',
              phase_or_scope: 'Toàn khu',
              is_primary: true,
              sort_order: 0,
              confidence: 1,
              source_url: null,
              item: {
                id: '11111111-1111-4111-8111-111111112082',
                item_key: 'real-estate-projects:vinhomes-grand-park',
                slug: 'vinhomes-grand-park',
                name: 'Vinhomes Grand Park',
                brand: 'Vinhomes',
                category_slug: 'real-estate-projects',
                category_name: 'Dự án bất động sản',
                entity_type: 'place',
                thumbnail: null,
                expert_rating: 4.4,
                user_rating_weighted: 4.1,
                rating_score: 4.2,
                authentic_review_count: 22,
                min_price: 2_400_000_000,
                max_price: 6_500_000_000,
              },
            },
          ],
          reverseStats: [
            {
              relation_type: 'developed_by',
              reverse_label_vi: 'Dự án đã phát triển',
              reverse_label_en: 'Developed Projects',
              display_order: 1,
              item_count: 1,
              relation_count: 1,
              avg_expert_rating: 4.4,
              avg_user_rating: 4.1,
              total_authentic_reviews: 22,
            },
            {
              relation_type: 'managed_by',
              reverse_label_vi: 'Dự án đang quản lý',
              reverse_label_en: 'Managed Projects',
              display_order: 3,
              item_count: 1,
              relation_count: 1,
              avg_expert_rating: 4.4,
              avg_user_rating: 4.1,
              total_authentic_reviews: 22,
            },
          ],
        })
      )
    );
    assert.ok(
      reverseHtml.includes('/real-estate-projects/vinhomes-grand-park')
    );
    assert.ok(reverseHtml.includes('Vinhomes Grand Park'));
    assert.ok(
      reverseHtml.includes(score44),
      `${locale}: ReverseRelatedItemsSection must preserve 0-5 expert_rating 4.4 without halving`
    );
    assert.equal(
      reverseHtml.includes('>44<'),
      false,
      `${locale}: multi-role KPI must deduplicate authentic_review_count (22, not 44)`
    );
    assert.equal(
      reverseHtml.includes('/10'),
      false,
      `${locale}: ReverseRelatedItemsSection must never render /10 scores`
    );

    const orgCardHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductCard, {
          slug: 'coteccons',
          href: '/real-estate-contractors/coteccons',
          categoryPath: '/real-estate-contractors',
          name: 'Coteccons',
          brand: 'Coteccons',
          thumbnail: null,
          userScore: 4.3,
          reviewCount: 15,
          expertScore: 8.6,
          radarSignal: EMPTY_RADAR_SIGNAL,
          minPrice: 0,
          maxPrice: 0,
          merchantCount: 0,
          entityType: 'organization',
        })
      )
    );
    assert.equal(
      orgCardHtml.includes('rate-product-card-price-row'),
      false,
      `${locale}: Organization ProductCard must hide price row`
    );
    assert.equal(
      orgCardHtml.includes('/inspect?q='),
      false,
      `${locale}: Organization ProductCard must hide price history CTA`
    );
    const watchlistShortLabel = (
      LOCALES[locale] as { watchlist: { quickToggleShortUnwatched: string } }
    ).watchlist.quickToggleShortUnwatched;
    assert.equal(
      orgCardHtml.includes(`<span>${watchlistShortLabel}</span>`),
      false,
      `${locale}: Organization ProductCard must omit price-drop watchlist toggle`
    );
    assert.ok(orgCardHtml.includes('/real-estate-contractors/coteccons'));

    // DOS/Rate#2094: Unpriced place and service ProductCards show neutral refPrice + "-" instead of retail stock-out copy.
    const noStockText = (LOCALES[locale] as { saleState: { noStock: string } })
      .saleState.noStock;
    const refPriceText = (
      LOCALES[locale] as { productCard: { refPrice: string } }
    ).productCard.refPrice;

    for (const [slug, href, categoryPath, entityType] of [
      [
        'vinhomes-grand-park',
        '/real-estate-projects/vinhomes-grand-park',
        '/real-estate-projects',
        'place',
      ],
      [
        'vpbank-platinum-card',
        '/credit-cards/vpbank-platinum-card',
        '/credit-cards',
        'service',
      ],
    ] as const) {
      const unpricedCardHtml = renderToStaticMarkup(
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ProductCard, {
            slug,
            href,
            categoryPath,
            name: slug,
            brand: 'Rate',
            thumbnail: null,
            userScore: 4.5,
            reviewCount: 10,
            expertScore: null,
            radarSignal: EMPTY_RADAR_SIGNAL,
            minPrice: 0,
            maxPrice: 0,
            merchantCount: 0,
            saleState: 'no_stock',
            entityType,
          })
        )
      );
      assert.equal(
        unpricedCardHtml.includes(noStockText),
        false,
        `${locale}: unpriced ${entityType} ProductCard must not render "${noStockText}"`
      );
      assert.equal(
        unpricedCardHtml.includes('data-sale-state'),
        false,
        `${locale}: unpriced ${entityType} ProductCard must not render retail data-sale-state`
      );
      assert.ok(
        unpricedCardHtml.includes(refPriceText) &&
          unpricedCardHtml.includes('>-</div>'),
        `${locale}: unpriced ${entityType} ProductCard must render neutral refPrice + "-"`
      );
    }

    const retailNoStockHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductCard, {
          slug: 'iphone-16',
          href: '/smartphones/iphone-16',
          categoryPath: '/smartphones',
          name: 'iPhone 16',
          brand: 'Apple',
          thumbnail: null,
          userScore: 4.7,
          reviewCount: 12,
          expertScore: null,
          radarSignal: EMPTY_RADAR_SIGNAL,
          minPrice: 0,
          maxPrice: 0,
          merchantCount: 0,
          saleState: 'no_stock',
          entityType: 'product',
        })
      )
    );
    assert.ok(
      retailNoStockHtml.includes(noStockText) &&
        retailNoStockHtml.includes('data-sale-state="no_stock"'),
      `${locale}: retail product ProductCard keeps stock-out state`
    );
  }

  // 6. Sidebar relation filter helpers preserve 120-char slugs and uncheck UUIDs (P1-2).
  const longSlug =
    'cong-ty-co-phan-dau-tu-va-phat-trien-bat-dong-san-sai-gon-binh-duong-thu-duc-viet-nam-group';
  assert.ok(longSlug.length > 64 && longSlug.length <= 120);
  const devUuid = '22222222-2222-4222-8222-222222222082';
  assert.deepEqual(sanitizeSidebarRelationValues(`${longSlug},${devUuid}`), [
    longSlug,
    devUuid,
  ]);

  const relParams = new URLSearchParams(
    `rel_developed_by=${devUuid.toUpperCase()}`
  );
  applySidebarRelationToggle(relParams, 'rel_developed_by', longSlug, devUuid);
  assert.equal(
    relParams.get('rel_developed_by'),
    null,
    'clicking a target whose UUID is active in URL must uncheck it'
  );
  applySidebarRelationToggle(relParams, 'rel_developed_by', longSlug, devUuid);
  assert.equal(
    relParams.get('rel_developed_by'),
    longSlug,
    'checking a relation target with >64-char slug must preserve full slug up to 120 chars'
  );
  applySidebarRelationToggle(relParams, 'rel_developed_by', longSlug, devUuid);
  assert.equal(
    relParams.get('rel_developed_by'),
    null,
    'clicking the active long slug must uncheck it cleanly'
  );

  console.warn('✅ Real Estate & Related Items web UI suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
