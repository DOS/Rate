import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ExpertStarRating from '../../elementary/ExpertStarRating';
import ProductCard, { type ProductCardProps } from '../ProductCard';
import {
  compactCatalogCardProduct,
  compactCatalogCardProps,
} from '../compact-catalog-card';
import {
  expandCatalogGridCardItem,
  toCatalogGridCardItem,
} from '../../catalog/catalog-grid-item';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar-format';
import {
  countDistinctPublishedExpertCitations,
  readExpertReviewCount,
} from '../../../lib/expert-citations';
import {
  groupRowsByItem,
  type ItemCatalogRow,
} from '../../../lib/item-directory';

const CATALOGS = {
  vi: viMessages,
  en: enMessages,
} as const;

type Locale = keyof typeof CATALOGS;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: CATALOGS[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

function buildBaseCardProps(
  overrides: Partial<ProductCardProps> = {}
): ProductCardProps {
  return {
    slug: 'apple-macbook-neo-256gb',
    href: '/laptops/apple-macbook-neo',
    categoryPath: '/laptops',
    name: 'Apple MacBook Neo',
    brand: 'Apple',
    thumbnail: '/img/devices/apple-macbook-neo.webp',
    tags: ['8GB RAM', '256GB'],
    userScore: 4.7,
    reviewCount: 42,
    expertScore: 8.6,
    expertReviewCount: 3,
    radarSignal: {
      ...EMPTY_RADAR_SIGNAL,
      verdict: 'genuine_deal',
      savingsPct: 10,
    },
    minPrice: 18_990_000,
    maxPrice: 21_990_000,
    merchantCount: 15,
    sizeChips: [
      { label: '256GB', href: '/laptops/apple-macbook-neo?v=256gb' },
      { label: '512GB', href: '/laptops/apple-macbook-neo?v=512gb' },
    ],
    verified: true,
    ...overrides,
  };
}

describe('DOS/Rate#4649 ProductCard declutter & published expert review count', () => {
  it('omits .rate-product-card-meta, .rate-product-card-sizes, and .rate-product-card-price-aside across vi/en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        React.createElement(ProductCard, buildBaseCardProps())
      );

      assert.equal(
        html.includes('rate-product-card-meta'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-meta eyebrow`
      );
      assert.equal(
        html.includes('8GB RAM'),
        false,
        `${locale}: ProductCard must not render legacy tags eyebrow text`
      );
      assert.equal(
        html.includes('rate-product-card-sizes'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-sizes variant pills`
      );
      assert.equal(
        html.includes('?v=256gb'),
        false,
        `${locale}: ProductCard must not render variant chip links`
      );
      assert.equal(
        html.includes('rate-product-card-price-aside'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-price-aside`
      );
      assert.equal(
        html.includes('15 nơi bán') || html.includes('15 stores'),
        false,
        `${locale}: ProductCard must not render merchant count sub-line`
      );
      assert.equal(
        html.includes('21.990.000') || html.includes('21,990,000'),
        false,
        `${locale}: ProductCard must not render max price range sub-line`
      );

      const expectedFromLabel = CATALOGS[locale].productCard.fromPrice;
      assert.ok(
        html.includes(
          `class="rate-product-card-muted">${expectedFromLabel}</div>`
        ),
        `${locale}: ProductCard must render concise "${expectedFromLabel}" label for on_sale minPrice`
      );
      assert.ok(
        html.includes('data-radar-compact="true"') &&
          html.includes('rate-product-card-price-delta'),
        `${locale}: ProductCard must keep compact inline RadarBadge beside the price`
      );
    }
  });

  it('always uses fromPrice for on_sale single-variant cards without sizeChips or hasMultipleVariantPrices', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        React.createElement(
          ProductCard,
          buildBaseCardProps({
            sizeChips: undefined,
            hasMultipleVariantPrices: false,
            maxPrice: 18_990_000,
          })
        )
      );

      const expectedFromLabel = CATALOGS[locale].productCard.fromPrice;
      assert.ok(
        html.includes(
          `class="rate-product-card-muted">${expectedFromLabel}</div>`
        ),
        `${locale}: single-variant on_sale ProductCard must still render "${expectedFromLabel}"`
      );
    }
  });

  it('renders (N) on ExpertStarRating when expertReviewCount > 0 and omits (0) when 0 or absent', () => {
    for (const locale of ['vi', 'en'] as const) {
      const withCount = renderWithIntl(
        locale,
        React.createElement(
          ProductCard,
          buildBaseCardProps({ expertReviewCount: 4 })
        )
      );
      assert.ok(
        withCount.includes('(4)'),
        `${locale}: ProductCard must render (4) beside expert stars when expertReviewCount=4`
      );

      const expertOnly = renderWithIntl(
        locale,
        React.createElement(ExpertStarRating, {
          score10: 8.6,
          count: 0,
          isAutomatedBenchmark: true,
        })
      );
      assert.equal(
        expertOnly.includes('(0)'),
        false,
        `${locale}: ExpertStarRating must omit (0) when count=0`
      );
      assert.equal(
        expertOnly.includes('/10'),
        false,
        `${locale}: ExpertStarRating must never print /10`
      );

      const cardZeroCount = renderWithIntl(
        locale,
        React.createElement(
          ProductCard,
          buildBaseCardProps({
            expertReviewCount: 0,
            isAutomatedBenchmark: true,
          })
        )
      );
      const expertSpanIdx = cardZeroCount.indexOf('class="rate-expert-stars"');
      assert.ok(expertSpanIdx > -1, `${locale}: expected .rate-expert-stars`);
      const expertSlice = cardZeroCount.slice(
        expertSpanIdx,
        cardZeroCount.indexOf('</div>', expertSpanIdx)
      );
      assert.equal(
        expertSlice.includes('(0)'),
        false,
        `${locale}: ProductCard must omit (0) on ExpertStarRating for automated-benchmark-only items`
      );
    }
  });

  it('deduplicates published citations by (source_id, source_url) across multi-variant items', () => {
    const count = countDistinctPublishedExpertCitations([
      // MacBook Neo 256GB + 512GB sharing the exact same RTINGS review
      {
        id: 'c1',
        item_id: '11111111-1111-4111-8111-111111111111',
        master_product_id: '22222222-2222-4222-8222-222222222221',
        source_id: 'src-rtings',
        source_url: 'https://www.rtings.com/laptop/reviews/apple/macbook-neo',
        status: 'published',
        expert_sources: { is_active: true },
      },
      {
        id: 'c2',
        item_id: '11111111-1111-4111-8111-111111111111',
        master_product_id: '22222222-2222-4222-8222-222222222222',
        source_id: 'src-rtings',
        source_url: 'https://www.rtings.com/laptop/reviews/apple/macbook-neo',
        status: 'published',
        expert_sources: { is_active: true },
      },
      // Second distinct published source
      {
        id: 'c3',
        item_id: '11111111-1111-4111-8111-111111111111',
        master_product_id: '22222222-2222-4222-8222-222222222222',
        source_id: 'src-notebookcheck',
        source_url:
          'https://www.notebookcheck.net/Apple-MacBook-Neo-Review.html',
        status: 'published',
        expert_sources: { is_active: true },
      },
      // Draft citation must be ignored
      {
        id: 'c4',
        source_id: 'src-draft',
        source_url: 'https://example.com/draft-review',
        status: 'draft',
        expert_sources: { is_active: true },
      },
      // Inactive source must be ignored
      {
        id: 'c5',
        source_id: 'src-inactive',
        source_url: 'https://example.com/inactive-review',
        status: 'published',
        expert_sources: { is_active: false },
      },
      // Rate's own automated benchmark row must be excluded from expert review count
      {
        id: 'c6',
        source_id: 'src-rate-auto',
        source_url: 'https://rate.vn/methodology#automated-benchmark',
        status: 'published',
        expert_sources: {
          domain: 'rate.vn',
          source_kind: 'public_telemetry',
          is_active: true,
        },
      },
    ]);

    assert.equal(
      count,
      2,
      'must deduplicate shared (source_id, source_url) across variants and ignore draft/inactive/automated-benchmark rows'
    );
    assert.equal(
      countDistinctPublishedExpertCitations([
        {
          id: 'c-auto-only',
          source_id: 'src-rate-auto',
          source_url: 'https://rate.vn/methodology#automated-benchmark',
          status: 'published',
          expert_sources: {
            domain: 'rate.vn',
            source_kind: 'public_telemetry',
            is_active: true,
          },
        },
      ]),
      0,
      'automated-benchmark-only citations must produce count 0'
    );
    assert.equal(readExpertReviewCount({ expert_review_count: 2 }), 2);
    assert.equal(readExpertReviewCount({ expert_review_count: 0 }), null);
    assert.equal(readExpertReviewCount({ expert_review_count: -3 }), null);
    assert.equal(readExpertReviewCount({}), null);
  });

  it('preserves positive expertReviewCount through catalog compaction, grid wire projection, and item grouping', () => {
    const rawRow = {
      id: '22222222-2222-4222-8222-222222222221',
      slug: 'apple-macbook-neo-256gb',
      name: 'Apple MacBook Neo 256GB',
      brand: 'Apple',
      model: 'MacBook Neo',
      category_id: 'laptops',
      thumbnail: null,
      images: [],
      min_price: 18_990_000,
      max_price: 21_990_000,
      merchant_count: 15,
      total_reviews: 42,
      average_rating: 4.7,
      expert_rating: 4.3,
      expert_score_origin: 'external_expert',
      expert_review_count: 2,
      metadata: { category_slug: 'laptops' },
      specifications: {},
    } as unknown as ItemCatalogRow;

    const compactedRow = compactCatalogCardProduct(rawRow, {
      categorySlug: 'laptops',
    });
    assert.equal(compactedRow.expert_review_count, 2);

    const compactedProps = compactCatalogCardProps(
      buildBaseCardProps({ expertReviewCount: 2 })
    );
    assert.equal(compactedProps.expertReviewCount, 2);

    const omittedZeroProps = compactCatalogCardProps(
      buildBaseCardProps({ expertReviewCount: 0 })
    );
    assert.equal('expertReviewCount' in omittedZeroProps, false);

    const gridItem = toCatalogGridCardItem(
      'apple-macbook-neo',
      compactedProps,
      EMPTY_RADAR_SIGNAL,
      '/laptops'
    );
    assert.equal(gridItem.expertReviewCount, 2);

    const expanded = expandCatalogGridCardItem(gridItem, '/laptops', true);
    assert.equal(expanded.expertReviewCount, 2);

    const variant512 = {
      ...rawRow,
      id: '22222222-2222-4222-8222-222222222222',
      slug: 'apple-macbook-neo-512gb',
      min_price: 21_990_000,
      expert_review_count: 2,
    } as unknown as ItemCatalogRow;
    const links = new Map([
      [
        rawRow.id,
        {
          item: {
            id: '11111111-1111-4111-8111-111111111111',
            slug: 'apple-macbook-neo',
            name: 'Apple MacBook Neo',
            merchant_count: 15,
          },
          variants: [],
        },
      ],
      [
        variant512.id,
        {
          item: {
            id: '11111111-1111-4111-8111-111111111111',
            slug: 'apple-macbook-neo',
            name: 'Apple MacBook Neo',
            merchant_count: 15,
          },
          variants: [],
        },
      ],
    ]);
    const grouped = groupRowsByItem([variant512, rawRow], links);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0]!.expert_review_count, 2);
  });
});
