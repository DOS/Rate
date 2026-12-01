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
import { resolveSidebarBrandHeaderKey } from '../sidebar-copy';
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

  // 4. Custom fields formatting across all 4 Real Estate categories.
  const projectRows = buildCustomFieldDisplayRows(
    {
      project_type: 'urban_area',
      legal_status: 'pink_book_ready',
      land_area_ha: 271,
      construction_density_pct: 22.5,
      management_fee_vnd_m2: 18000,
    },
    'real-estate-projects',
    'vi'
  );
  assert.equal(projectRows.length, 5);
  assert.equal(projectRows[0]!.key, 'project_type');
  assert.equal(projectRows[0]!.value, 'Khu đô thị');
  assert.equal(projectRows[1]!.key, 'legal_status');
  assert.equal(projectRows[1]!.value, 'Đã có sổ hồng');
  assert.ok(projectRows[2]!.value.includes('ha'));

  // 5. RelatedItemsFields & ReverseRelatedItemsSection & ProductCard(organization) SSR.
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = LOCALES[locale] as unknown as Record<string, unknown>;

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
              display_order: 10,
              role_label: null,
              phase_or_scope: null,
              is_primary: true,
              sort_order: 0,
              source_url: null,
              target: {
                id: '22222222-2222-4222-8222-222222222082',
                slug: 'vinhomes',
                name: 'Vinhomes',
                category_slug: 'real-estate-developers',
                category_name: 'Chủ đầu tư',
                entity_type: 'organization',
                thumbnail: null,
                expert_rating: 9.0,
                user_rating_weighted: 4.2,
                rating_score: 4.3,
                authentic_review_count: 40,
              },
            },
            {
              id: 'rel-2',
              relation_type: 'built_by',
              forward_label_vi: 'Tổng thầu xây dựng',
              forward_label_en: 'Main contractor',
              is_clickable_field: true,
              display_order: 20,
              role_label: 'Tổng thầu phần thân',
              phase_or_scope: 'Rainbow',
              is_primary: true,
              sort_order: 1,
              source_url: null,
              target: {
                id: '33333333-3333-4333-8333-333333332082',
                slug: 'coteccons',
                name: 'Coteccons',
                category_slug: 'real-estate-contractors',
                category_name: 'Nhà thầu xây dựng',
                entity_type: 'organization',
                thumbnail: null,
                expert_rating: 8.6,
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
    assert.equal(
      forwardHtml.includes('/10'),
      false,
      `${locale}: RelatedItemsFields must never render /10 scores`
    );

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
              reverse_label_en: 'Developed projects',
              display_order: 10,
              role_label: null,
              phase_or_scope: 'Toàn khu',
              is_primary: true,
              sort_order: 0,
              source_url: null,
              source: {
                id: '11111111-1111-4111-8111-111111112082',
                slug: 'vinhomes-grand-park',
                name: 'Vinhomes Grand Park',
                category_slug: 'real-estate-projects',
                category_name: 'Dự án bất động sản',
                entity_type: 'place',
                thumbnail: null,
                expert_rating: 8.8,
                user_rating_weighted: 4.1,
                rating_score: 4.2,
                authentic_review_count: 22,
                custom_fields: { legal_status: 'pink_book_ready' },
              },
            },
          ],
          reverseStats: [
            {
              relation_type: 'developed_by',
              reverse_label_vi: 'Dự án đã phát triển',
              reverse_label_en: 'Developed projects',
              item_count: 3,
              avg_expert_rating: 8.8,
              avg_user_rating: 4.1,
              total_authentic_reviews: 65,
            },
          ],
        })
      )
    );
    assert.ok(
      reverseHtml.includes('/real-estate-projects/vinhomes-grand-park')
    );
    assert.ok(reverseHtml.includes('Vinhomes Grand Park'));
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
    assert.ok(orgCardHtml.includes('/real-estate-contractors/coteccons'));
  }

  console.warn('✅ Real Estate & Related Items web UI suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
