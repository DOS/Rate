import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import ExpertStarRating from '../../components/elementary/ExpertStarRating';
import {
  buildDealJsonItem,
  buildDealsMarkdown,
} from '../../components/deals/deals-export';
import type { RankedDealRow } from '../../components/deals/deals-scoring';
import {
  buildLeaderboardCsvHeaders,
  buildLeaderboardMarkdownHeaders,
} from '../../components/leaderboard/leaderboard-export';
import ProductCard from '../../components/product/ProductCard';
import { pruneProductDetailClientMessages } from '../../components/product/ProductDetailClientMessages';
import JReviewsSsrFacade from '../../components/reviews/JReviewsSsrFacade';
import type { JReviewsSectionProps } from '../../components/reviews/JReviewsSection';
import { normalizeWatchlistItem } from '../../components/watchlist/watchlist-store';
import { resolveWatchlistItemRatings } from '../../components/watchlist/WatchlistWorkspace';
import { GET as getMarkdownRoute } from '../../app/api/v1/rate/markdown/route';
import { BoundedSlidingWindowRateLimiter } from '../../server/rate/api-handler';
import {
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateTrustModelMethodologyMarkdown,
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../../server/rate/mcp';
import { pickClientMessages } from '../client-messages';
import { EMPTY_RADAR_SIGNAL } from '../deal-radar';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_PATH,
  AUTOMATED_BENCHMARK_METHODOLOGY_URL,
  filterExternalExpertCitations,
  isAutomatedBenchmarkOnlyOrigin,
  isAutomatedBenchmarkSource,
  isRecordAutomatedBenchmarkOnly,
  mergeExpertScoreOrigins,
  normalizeExpertCitationRows,
  readExpertScoreOrigin,
  resolveExpertScoreOrigin,
  sanitizeCitationUrl,
  toApiExpertCitation,
  type ExpertCitationItem,
} from '../expert-citations';
import { buildItemProductGroupNode } from '../item-page';
import { scoreMasterProductForLeaderboard } from '../leaderboard-engine';
import {
  isMarkdownNegotiablePath,
  renderCategoryMarkdown,
  renderLeaderboardMarkdown,
  renderMethodologyMarkdown,
  renderProductMarkdown,
  renderReviewerProfileMarkdown,
  renderVersusMarkdown,
} from '../markdown-view';
import {
  buildOgTruthCardElement,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '../og-truth-card';
import {
  buildOrganizationStructuredData,
  buildPlaceStructuredData,
  type PlaceDetail,
} from '../place-details';
import type { MasterProduct } from '../rate-api';
import type { PublicReviewerProfile } from '../reviewer-profiles-shared';
import {
  buildExpertAggregateRatingJsonLd,
  buildExpertReviewJsonLdNodes,
} from '../seo';
import { versusVerdictCopy, versusVerdictFor } from '../versus-verdict';

type Locale = 'vi' | 'en' | 'cs';

const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

const CATALOGS: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

const AUTOMATED_SCORE_LABELS: Record<Locale, string> = {
  vi: 'Điểm benchmark tự động',
  en: 'Automated benchmark score',
  cs: 'Automatické benchmarkové skóre',
};

const METHODOLOGY_LINK_LABELS: Record<Locale, string> = {
  vi: 'Xem phương pháp chấm',
  en: 'View methodology',
  cs: 'Zobrazit metodiku',
};

const EXTERNAL_EXPERT_HEADINGS: Record<Locale, string> = {
  vi: 'Điểm chuyên gia',
  en: 'Expert score',
  cs: 'Expertní skóre',
};

const EXTERNAL_ARTICLE_LINK_LABELS: Record<Locale, string> = {
  vi: 'Xem bài gốc',
  en: 'Read review',
  cs: 'Původní recenze',
};

const ALL_EIGHT_AUTOMATED_BENCHMARK_SLUGS = [
  'rate-appliance-benchmark',
  'rate-display-benchmark',
  'rate-finance-benchmark',
  'rate-places-benchmark',
  'rate-real-estate-benchmark',
  'rate-retail-benchmark',
  'rate-service-benchmark',
  'rate-vps-telemetry',
] as const;

const TEN_SCALE_FORBIDDEN_RE =
  /(?:\/\s?10(?:\.0)?(?!\.\d)\b|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b)/i;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function renderWithLocale(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: CATALOGS[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

function stripSvgMarkup(html: string): string {
  return html.replace(/<svg[\s\S]*?<\/svg>/g, '');
}

function makeAutomatedCitation(
  slug: (typeof ALL_EIGHT_AUTOMATED_BENCHMARK_SLUGS)[number] = 'rate-places-benchmark',
  overrides: Partial<ExpertCitationItem> = {}
): ExpertCitationItem {
  return {
    id: `cit-${slug}`,
    sourceSlug: slug,
    sourceName: `Rate Benchmark (${slug})`,
    sourceDomain: 'rate.vn',
    sourceKind: 'public_telemetry',
    sourceUrl: AUTOMATED_BENCHMARK_METHODOLOGY_URL,
    rawScore: 76,
    rawScaleMax: 100,
    normalizedScore5: 3.8,
    normalizedScore10: 7.6,
    testedVariantNote: null,
    publishedAt: '2026-11-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeExternalCitation(
  overrides: Partial<ExpertCitationItem> = {}
): ExpertCitationItem {
  return {
    id: 'cit-rtings',
    sourceSlug: 'rtings',
    sourceName: 'RTINGS.com',
    sourceDomain: 'rtings.com',
    sourceKind: 'lab_benchmark',
    sourceUrl: 'https://www.rtings.com/tv/reviews/lg/c4-oled',
    rawScore: 8.8,
    rawScaleMax: 10,
    normalizedScore5: 4.4,
    normalizedScore10: 8.8,
    testedVariantNote: '65-inch OLED',
    publishedAt: '2026-10-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    categorySlug: string;
  }
): MasterProduct {
  const { categorySlug, ...rest } = overrides;
  return {
    brand: 'Test Brand',
    model: rest.name,
    model_key: rest.slug,
    category_id: categorySlug,
    entity_type: 'product',
    images: [],
    specifications: { category_slug: categorySlug },
    metadata: { category_slug: categorySlug },
    min_price: 45_000,
    max_price: 85_000,
    merchant_count: 1,
    total_reviews: 0,
    average_rating: 0,
    rating_score: 0,
    user_rating_weighted: 0,
    authentic_review_count: 0,
    expert_rating: 7.6,
    status: 'published',
    updated_at: '2026-12-15T10:00:00.000Z',
    ...rest,
  } as MasterProduct;
}

function makePlaceDetail(overrides: Partial<PlaceDetail> = {}): PlaceDetail {
  return {
    master_id: '11111111-1111-4111-8111-111111114170',
    place_key: 'vn:cafe-4170',
    branch_group_key: null,
    geo_lat: 10.7769,
    geo_lng: 106.7009,
    geohash7: 'w3gvk1z',
    address: '42 Nguyen Hue, Quan 1',
    province_code: 'ho-chi-minh',
    district_code: 'quan-1',
    price_min: 45_000,
    price_max: 85_000,
    price_tier: 2,
    price_unit: null,
    opening_hours: '07:00-22:00',
    phone: null,
    website: null,
    cuisine: 'coffee',
    star_rating: null,
    overture_confidence: 0.95,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  } as PlaceDetail;
}

describe('DOS/Rate#4170 automated benchmark labeling & JSON-LD compliance', () => {
  it('classifies all 8 first-party automated benchmarks vs external labs, publications, and external public telemetry', () => {
    for (const slug of ALL_EIGHT_AUTOMATED_BENCHMARK_SLUGS) {
      assert.equal(
        isAutomatedBenchmarkSource({
          slug,
          source_kind: 'public_telemetry',
          domain: 'rate.vn',
        }),
        true,
        `${slug} on rate.vn must be classified as automated benchmark`
      );
      assert.equal(
        isAutomatedBenchmarkSource({
          slug,
          sourceKind: 'public_telemetry',
          sourceDomain: 'www.rate.vn.',
        }),
        true,
        `${slug} on www.rate.vn. must normalize to automated benchmark`
      );

      const rawRows = [
        {
          id: `row-${slug}`,
          status: 'published',
          source_url: `https://rate.vn/vi/cafes/test-${slug}`,
          raw_score: 76,
          raw_scale_max: 100,
          normalized_score_5: 3.8,
          tested_variant_note: null,
          published_at: '2026-11-15T00:00:00.000Z',
          expert_sources: {
            id: `src-${slug}`,
            slug,
            name: `Rate (${slug})`,
            domain: 'rate.vn',
            source_kind: 'public_telemetry',
            is_active: true,
          },
        },
      ];

      assert.equal(resolveExpertScoreOrigin(rawRows), 'automated_benchmark');
      assert.equal(
        isAutomatedBenchmarkOnlyOrigin(resolveExpertScoreOrigin(rawRows)),
        true
      );

      const normalized = normalizeExpertCitationRows(rawRows);
      assert.equal(normalized.length, 1);
      assert.equal(
        normalized[0]!.sourceUrl,
        AUTOMATED_BENCHMARK_METHODOLOGY_URL,
        `${slug} normalized citation must point to ${AUTOMATED_BENCHMARK_METHODOLOGY_URL}`
      );
      assert.deepEqual(filterExternalExpertCitations(normalized), []);

      const apiCit = toApiExpertCitation(normalized[0]!);
      assert.equal(apiCit.is_automated_benchmark, true);
      assert.equal(apiCit.source_url, AUTOMATED_BENCHMARK_METHODOLOGY_URL);
    }

    // External public_telemetry (vnnic-ispeed on speedtest.vn), lab_benchmark, and editorial_publication
    const externalFixtures = [
      {
        slug: 'vnnic-ispeed',
        name: 'VNNIC i-Speed',
        domain: 'speedtest.vn',
        source_kind: 'public_telemetry' as const,
        url: 'https://speedtest.vn/thong-ke',
      },
      {
        slug: 'rtings',
        name: 'RTINGS.com',
        domain: 'rtings.com',
        source_kind: 'lab_benchmark' as const,
        url: 'https://www.rtings.com/tv/reviews/lg/c4-oled',
      },
      {
        slug: 'dxomark',
        name: 'DXOMARK',
        domain: 'dxomark.com',
        source_kind: 'lab_benchmark' as const,
        url: 'https://www.dxomark.com/smartphones/Apple/iPhone-16-Pro',
      },
      {
        slug: 'notebookcheck',
        name: 'NotebookCheck',
        domain: 'notebookcheck.net',
        source_kind: 'lab_benchmark' as const,
        url: 'https://www.notebookcheck.net/Apple-MacBook-Pro-14-review.html',
      },
      {
        slug: 'gsmarena',
        name: 'GSMArena',
        domain: 'gsmarena.com',
        source_kind: 'editorial_publication' as const,
        url: 'https://www.gsmarena.com/apple_iphone_16_pro-review-2750.php',
      },
      {
        slug: 'techradar',
        name: 'TechRadar',
        domain: 'techradar.com',
        source_kind: 'editorial_publication' as const,
        url: 'https://www.techradar.com/phones/iphone/iphone-16-pro-review',
      },
    ];

    for (const ext of externalFixtures) {
      assert.equal(
        isAutomatedBenchmarkSource(ext),
        false,
        `${ext.slug} (${ext.domain}) must remain an external expert source`
      );
      const extRows = [
        {
          id: `row-${ext.slug}`,
          status: 'published',
          source_url: ext.url,
          raw_score: 88,
          raw_scale_max: 100,
          normalized_score_5: 4.4,
          tested_variant_note: null,
          published_at: '2026-11-10T00:00:00.000Z',
          expert_sources: {
            id: `src-${ext.slug}`,
            slug: ext.slug,
            name: ext.name,
            domain: ext.domain,
            source_kind: ext.source_kind,
            is_active: true,
          },
        },
      ];
      assert.equal(resolveExpertScoreOrigin(extRows), 'external_expert');
      const normalized = normalizeExpertCitationRows(extRows);
      assert.equal(normalized.length, 1);
      assert.equal(normalized[0]!.sourceUrl, ext.url);
      assert.equal(filterExternalExpertCitations(normalized).length, 1);

      const apiCit = toApiExpertCitation(normalized[0]!);
      assert.equal(apiCit.is_automated_benchmark, false);
      assert.equal(apiCit.source_url, ext.url);
    }

    // Mixed citations
    const mixedList = [
      makeExternalCitation(),
      makeAutomatedCitation('rate-display-benchmark'),
    ];
    assert.equal(resolveExpertScoreOrigin(mixedList), 'mixed');
    assert.equal(isAutomatedBenchmarkOnlyOrigin('mixed'), false);
    const filteredMixed = filterExternalExpertCitations(mixedList);
    assert.equal(filteredMixed.length, 1);
    assert.equal(filteredMixed[0]!.sourceSlug, 'rtings');

    // Record helpers & hostile input safety
    assert.equal(
      readExpertScoreOrigin({ expert_score_origin: 'automated_benchmark' }),
      'automated_benchmark'
    );
    assert.equal(
      isRecordAutomatedBenchmarkOnly({
        expertScoreOrigin: 'automated_benchmark',
      }),
      true
    );
    assert.equal(
      isRecordAutomatedBenchmarkOnly({ expert_score_origin: 'mixed' }),
      false
    );
    const protoPolluted = Object.create({
      expert_score_origin: 'automated_benchmark',
      source_kind: 'public_telemetry',
      domain: 'rate.vn',
    });
    assert.equal(readExpertScoreOrigin(protoPolluted), null);
    assert.equal(isAutomatedBenchmarkSource(protoPolluted), false);
  });

  it('renders localized automated benchmark labels on ExpertStarRating & ProductCard across Place, Organization, Service, and Product in vi, en, cs', () => {
    const entityScenarios = [
      {
        label: 'Place (cafes)',
        slug: 'phe-la-ho-tung-mau',
        href: '/cafes/phe-la-ho-tung-mau',
        categoryPath: '/cafes',
        name: 'Phe La Ho Tung Mau',
        brand: 'Phe La',
        entityType: 'place' as const,
      },
      {
        label: 'Organization (banks)',
        slug: 'vietcombank',
        href: '/banks/vietcombank',
        categoryPath: '/banks',
        name: 'Vietcombank',
        brand: 'Vietcombank',
        entityType: 'organization' as const,
      },
      {
        label: 'Service (vps-hosting)',
        slug: 'vietnix-nvme-vps-4gb',
        href: '/vps-hosting/vietnix-nvme-vps-4gb',
        categoryPath: '/vps-hosting',
        name: 'Vietnix NVMe VPS 4GB',
        brand: 'Vietnix',
        entityType: 'service' as const,
      },
      {
        label: 'Product (refrigerators)',
        slug: 'panasonic-nr-bx471gpkv',
        href: '/refrigerators/panasonic-nr-bx471gpkv',
        categoryPath: '/refrigerators',
        name: 'Panasonic Inverter 420L NR-BX471GPKV',
        brand: 'Panasonic',
        entityType: 'product' as const,
      },
    ];

    for (const locale of LOCALES) {
      const expectedAutoLabel = AUTOMATED_SCORE_LABELS[locale];
      const autoStarHtml = renderWithLocale(
        locale,
        React.createElement(ExpertStarRating, {
          score10: 7.6,
          isAutomatedBenchmark: true,
        })
      );
      assert.ok(
        autoStarHtml.includes(`title="${expectedAutoLabel}"`),
        `${locale}: ExpertStarRating tooltip uses "${expectedAutoLabel}"`
      );
      assert.ok(
        autoStarHtml.includes(
          `<span class="sr-only">${expectedAutoLabel}</span>`
        ),
        `${locale}: ExpertStarRating sr-only uses "${expectedAutoLabel}"`
      );
      const visibleStarHtml = stripSvgMarkup(autoStarHtml);
      assert.equal(
        TEN_SCALE_FORBIDDEN_RE.test(visibleStarHtml),
        false,
        `${locale}: ExpertStarRating never shows 10-point scale`
      );
      for (const forbiddenExpertToken of ['Chuyên gia', 'Expert', 'Experti']) {
        assert.equal(
          visibleStarHtml.includes(forbiddenExpertToken),
          false,
          `${locale}: automated ExpertStarRating must not show "${forbiddenExpertToken}"`
        );
      }

      for (const scenario of entityScenarios) {
        const cardHtml = renderWithLocale(
          locale,
          React.createElement(ProductCard, {
            slug: scenario.slug,
            href: scenario.href,
            categoryPath: scenario.categoryPath,
            name: scenario.name,
            brand: scenario.brand,
            thumbnail: null,
            userScore: null,
            reviewCount: 0,
            expertScore: 7.6,
            isAutomatedBenchmark: true,
            radarSignal: EMPTY_RADAR_SIGNAL,
            minPrice: 45_000,
            maxPrice: 85_000,
            merchantCount: 1,
            entityType: scenario.entityType,
          })
        );
        const visibleCard = stripSvgMarkup(cardHtml);
        assert.ok(
          cardHtml.includes(expectedAutoLabel),
          `${locale} ${scenario.label}: ProductCard includes "${expectedAutoLabel}"`
        );
        assert.equal(
          TEN_SCALE_FORBIDDEN_RE.test(visibleCard),
          false,
          `${locale} ${scenario.label}: ProductCard stays strictly on 5-star scale`
        );
        for (const forbidden of [
          'Điểm chuyên gia',
          'Expert score',
          'Expertní skóre',
          '>Chuyên gia<',
          '>Expert<',
          '>Experti<',
        ]) {
          assert.equal(
            visibleCard.includes(forbidden),
            false,
            `${locale} ${scenario.label}: automated ProductCard must not contain "${forbidden}"`
          );
        }
      }
    }
  });

  it('renders distinct heading & /methodology#automated-benchmark link on JReviewsSsrFacade for automated-only, external-only, and mixed citations across vi, en, cs', () => {
    const baseProps: Omit<
      JReviewsSectionProps,
      'expertRating' | 'expertCitations' | 'isAutomatedBenchmarkOnly'
    > = {
      categorySlug: 'cafes',
      productSlug: 'phe-la-ho-tung-mau',
      productName: 'Phe La Ho Tung Mau',
      averageRating: 0,
      userRatingWeighted: null,
      authenticReviewCount: 0,
      ignoredReviewCount: 0,
      reviews: [],
      summary: {
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      },
    };

    for (const locale of LOCALES) {
      const autoLabel = AUTOMATED_SCORE_LABELS[locale];
      const methLinkLabel = METHODOLOGY_LINK_LABELS[locale];
      const expertHeading = EXTERNAL_EXPERT_HEADINGS[locale];
      const articleLinkLabel = EXTERNAL_ARTICLE_LINK_LABELS[locale];

      // 1. Automated-benchmark-only item
      const autoOnlyHtml = renderWithLocale(
        locale,
        React.createElement(JReviewsSsrFacade, {
          ...baseProps,
          expertRating: 7.6,
          expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
          isAutomatedBenchmarkOnly: true,
        })
      );
      const visibleAuto = stripSvgMarkup(autoOnlyHtml);
      assert.ok(
        visibleAuto.includes(autoLabel),
        `${locale}: automated-only JReviewsSsrFacade shows "${autoLabel}"`
      );
      assert.ok(
        visibleAuto.includes(methLinkLabel),
        `${locale}: automated-only JReviewsSsrFacade shows "${methLinkLabel}"`
      );
      assert.ok(
        autoOnlyHtml.includes(`href="${AUTOMATED_BENCHMARK_METHODOLOGY_PATH}"`),
        `${locale}: automated-only JReviewsSsrFacade links to ${AUTOMATED_BENCHMARK_METHODOLOGY_PATH}`
      );
      assert.equal(
        autoOnlyHtml.includes('target="_blank"'),
        false,
        `${locale}: automated-only methodology link must not open external target="_blank"`
      );
      assert.equal(
        visibleAuto.includes(expertHeading),
        false,
        `${locale}: automated-only JReviewsSsrFacade must not show "${expertHeading}"`
      );
      assert.equal(
        visibleAuto.includes(articleLinkLabel),
        false,
        `${locale}: automated-only JReviewsSsrFacade must not show "${articleLinkLabel}"`
      );
      assert.equal(
        TEN_SCALE_FORBIDDEN_RE.test(visibleAuto),
        false,
        `${locale}: automated-only JReviewsSsrFacade must not show /10`
      );

      // 2. External-expert-only item
      const extOnlyHtml = renderWithLocale(
        locale,
        React.createElement(JReviewsSsrFacade, {
          ...baseProps,
          categorySlug: 'tvs',
          productSlug: 'lg-oled65c4psa',
          productName: 'LG OLED evo C4 65 inch',
          expertRating: 8.8,
          expertCitations: [makeExternalCitation()],
          isAutomatedBenchmarkOnly: false,
        })
      );
      const visibleExt = stripSvgMarkup(extOnlyHtml);
      assert.ok(
        visibleExt.includes(expertHeading),
        `${locale}: external-only JReviewsSsrFacade keeps "${expertHeading}"`
      );
      assert.ok(
        visibleExt.includes(articleLinkLabel),
        `${locale}: external-only JReviewsSsrFacade keeps "${articleLinkLabel}"`
      );
      assert.ok(
        extOnlyHtml.includes('target="_blank"'),
        `${locale}: external-only citation link opens in new tab`
      );

      // 3. Mixed item (RTINGS + Rate Display Benchmark)
      const mixedHtml = renderWithLocale(
        locale,
        React.createElement(JReviewsSsrFacade, {
          ...baseProps,
          categorySlug: 'tvs',
          productSlug: 'lg-oled65c4psa',
          productName: 'LG OLED evo C4 65 inch',
          expertRating: 8.4,
          expertCitations: [
            makeExternalCitation(),
            makeAutomatedCitation('rate-display-benchmark', {
              normalizedScore5: 4.0,
              normalizedScore10: 8.0,
            }),
          ],
          isAutomatedBenchmarkOnly: false,
        })
      );
      const visibleMixed = stripSvgMarkup(mixedHtml);
      assert.ok(
        visibleMixed.includes(expertHeading),
        `${locale}: mixed item keeps expert summary heading "${expertHeading}"`
      );
      assert.ok(
        visibleMixed.includes(articleLinkLabel),
        `${locale}: mixed item keeps "${articleLinkLabel}" for RTINGS row`
      );
      assert.ok(
        visibleMixed.includes(methLinkLabel),
        `${locale}: mixed item shows "${methLinkLabel}" for Rate benchmark row`
      );
      assert.ok(
        mixedHtml.includes(`href="${AUTOMATED_BENCHMARK_METHODOLOGY_PATH}"`),
        `${locale}: mixed item links Rate benchmark row to ${AUTOMATED_BENCHMARK_METHODOLOGY_PATH}`
      );
      assert.ok(
        visibleMixed.includes(`(${autoLabel})`),
        `${locale}: mixed item tags Rate benchmark row with "(${autoLabel})"`
      );

      // 4. Client message bundle pruning preserves required automated benchmark keys
      const picked = pickClientMessages(CATALOGS[locale], 'productDetail');
      const pruned = pruneProductDetailClientMessages(picked, {
        hasReverseRelations: true,
      }) as Record<string, Record<string, unknown>>;
      assert.equal(
        typeof pruned.productDetail?.shareAuditMdAutomatedBenchmarkScore,
        'string'
      );
      assert.equal(
        typeof pruned.productDetail?.shareAuditCsvColAutomatedBenchmarkScore,
        'string'
      );
      assert.equal(
        typeof pruned.productDetail?.relatedKpiAvgAutomatedBenchmarkLabel,
        'string'
      );
      assert.equal(
        typeof pruned.reviews?.automatedBenchmarkScoreTitle,
        'string'
      );
      assert.equal(
        typeof pruned.reviews?.automatedBenchmarkMethodologyLinkLabel,
        'string'
      );
    }
  });

  it('excludes Rate automated benchmarks from JSON-LD aggregateRating and Review across Place, Organization, ProductGroup, and mixed items', () => {
    const autoCitations = [makeAutomatedCitation('rate-places-benchmark')];

    // Even if passed directly to buildExpertReviewJsonLdNodes with an editorial summary, automated-only emits []
    assert.deepEqual(
      buildExpertReviewJsonLdNodes(
        autoCitations,
        'Automated benchmark summary note.',
        7.6,
        3
      ),
      []
    );

    // Automated-benchmark-only Place with 0 buyer reviews -> zero aggregateRating and zero review
    const autoPlaceJsonLd = buildPlaceStructuredData({
      name: 'Phe La Ho Tung Mau',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/phe-la-ho-tung-mau',
      placeDetail: makePlaceDetail(),
      ratingValue: 0,
      ratingCount: 0,
    });
    assert.equal('aggregateRating' in autoPlaceJsonLd, false);
    assert.equal('review' in autoPlaceJsonLd, false);

    // Automated-benchmark-only Organization with 0 buyer reviews -> zero aggregateRating and zero review
    const autoOrgJsonLd = buildOrganizationStructuredData({
      name: 'Vietcombank',
      canonicalUrl: 'https://rate.vn/banks/vietcombank',
      schemaType: 'BankOrCreditUnion',
      ratingValue: 0,
      ratingCount: 0,
    });
    assert.equal('aggregateRating' in autoOrgJsonLd, false);
    assert.equal('review' in autoOrgJsonLd, false);

    // Automated-benchmark-only ProductGroup with 0 buyer reviews -> zero aggregateRating and zero review
    const autoProductGroupJsonLd = buildItemProductGroupNode({
      itemKey: 'refrigerators:panasonic-nr-bx471gpkv',
      name: 'Panasonic Inverter 420L NR-BX471GPKV',
      brand: 'Panasonic',
      canonicalUrl: 'https://rate.vn/refrigerators/panasonic-nr-bx471gpkv',
      description: 'Panasonic refrigerator specifications and store prices.',
      images: ['https://rate.vn/api/v1/rate/og?type=product&slug=panasonic'],
      variants: [
        {
          variantKey: '420l',
          label: '420L',
          minPrice: 12_990_000,
          maxPrice: 14_490_000,
          sellerCount: 4,
        },
      ],
      aggregateRating: null,
      categorySlug: 'refrigerators',
      isPhysicalProduct: true,
    });
    assert.equal('aggregateRating' in autoProductGroupJsonLd, false);
    assert.equal('review' in autoProductGroupJsonLd, false);

    // External expert item (VNNIC i-Speed public_telemetry on speedtest.vn) keeps Review & AggregateRating
    const vnnicCitation = makeExternalCitation({
      id: 'cit-vnnic',
      sourceSlug: 'vnnic-ispeed',
      sourceName: 'VNNIC i-Speed',
      sourceDomain: 'speedtest.vn',
      sourceKind: 'public_telemetry',
      sourceUrl: 'https://speedtest.vn/thong-ke',
      normalizedScore5: 4.3,
      normalizedScore10: 8.6,
    });
    const vnnicReviews = buildExpertReviewJsonLdNodes(
      [vnnicCitation],
      null,
      8.6,
      3
    );
    assert.equal(vnnicReviews.length, 1);
    assert.equal(
      (vnnicReviews[0]!.author as { name: string }).name,
      'VNNIC i-Speed'
    );
    const vnnicAgg = buildExpertAggregateRatingJsonLd(8.6, vnnicReviews.length);
    assert.deepEqual(vnnicAgg, {
      '@type': 'AggregateRating',
      ratingValue: 4.3,
      reviewCount: 1,
      bestRating: 5,
      worstRating: 1,
    });

    // Mixed item (RTINGS + Rate Display Benchmark): excludes Rate benchmark from JSON-LD Review nodes & count
    const mixedCitations = [
      makeExternalCitation(),
      makeAutomatedCitation('rate-display-benchmark', {
        normalizedScore5: 4.0,
        normalizedScore10: 8.0,
      }),
    ];
    const mixedExternalOnly = filterExternalExpertCitations(mixedCitations);
    assert.equal(mixedExternalOnly.length, 1);
    const mixedJsonLdReviews = buildExpertReviewJsonLdNodes(
      mixedCitations,
      'OLED TV review summary.',
      8.8,
      3
    );
    assert.equal(mixedJsonLdReviews.length, 1);
    assert.equal(
      (mixedJsonLdReviews[0]!.author as { name: string }).name,
      'RTINGS.com'
    );
  });

  it('propagates automated benchmark labels and methodology links across OG cards, Markdown views, /methodology endpoint, and MCP', async () => {
    const observedAt = '2026-12-16T10:00:00.000Z';

    // 1. OG Truth Cards (product + versus) across vi, en, cs
    for (const locale of LOCALES) {
      const expectedLabel = AUTOMATED_SCORE_LABELS[locale];
      const ogProductCard: ProductTruthCardData = {
        type: 'product',
        slug: 'phe-la-ho-tung-mau',
        categoryPath: '/cafes',
        entityType: 'place',
        name: 'Phe La Ho Tung Mau',
        brand: 'Phe La',
        minPriceVnd: 45_000,
        maxPriceVnd: 85_000,
        sellerCount: 1,
        userScore5: 0,
        expertScore10: 7.6,
        isAutomatedBenchmark: true,
        authenticReviews: 0,
        filteredReviews: 0,
        radarKind: 'verified',
        savingsPct: 0,
        fakeMarkupPct: 0,
        hasFakeSaleTrap: false,
      };
      const ogProductHtml = stripSvgMarkup(
        renderToStaticMarkup(
          buildOgTruthCardElement(ogProductCard, 'og', locale)
        )
      );
      assert.ok(
        ogProductHtml.includes(expectedLabel),
        `${locale}: OG product truth card includes "${expectedLabel}"`
      );
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(ogProductHtml), false);

      const ogVersusCard: VersusTruthCardData = {
        type: 'versus',
        versusSlug: 'vietcombank-vs-techcombank',
        itemA: {
          slug: 'vietcombank',
          categoryPath: '/banks',
          entityType: 'organization',
          name: 'Vietcombank',
          brand: 'Vietcombank',
          score5: 3.8,
          minPriceVnd: 0,
          sellerCount: 0,
          criterionWins: 2,
          authenticReviews: 0,
          expertScore10: 7.6,
          isAutomatedBenchmark: true,
        },
        itemB: {
          slug: 'techcombank',
          categoryPath: '/banks',
          entityType: 'organization',
          name: 'Techcombank',
          brand: 'Techcombank',
          score5: 3.7,
          minPriceVnd: 0,
          sellerCount: 0,
          criterionWins: 1,
          authenticReviews: 0,
          expertScore10: 7.4,
          isAutomatedBenchmark: true,
        },
        winnerSide: 'A',
        scoreDelta: '0.1',
      };
      const ogVersusHtml = stripSvgMarkup(
        renderToStaticMarkup(
          buildOgTruthCardElement(ogVersusCard, 'og', locale)
        )
      );
      assert.ok(
        ogVersusHtml.includes(expectedLabel),
        `${locale}: OG versus truth card includes "${expectedLabel}"`
      );
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(ogVersusHtml), false);
    }

    // 2. Markdown views (product, category, leaderboard, versus, reviewer profile)
    const cafeA = {
      ...makeMasterProduct({
        id: 'cafe-a',
        slug: 'phe-la-ho-tung-mau',
        name: 'Phe La Ho Tung Mau',
        brand: 'Phe La',
        categorySlug: 'cafes',
        entity_type: 'place',
        expert_rating: 7.6,
      }),
      expert_score_origin: 'automated_benchmark' as const,
    } as MasterProduct;
    const cafeB = {
      ...makeMasterProduct({
        id: 'cafe-b',
        slug: 'katinat-dong-khoi',
        name: 'Katinat Dong Khoi',
        brand: 'Katinat',
        categorySlug: 'cafes',
        entity_type: 'place',
        expert_rating: 7.4,
      }),
      expert_score_origin: 'automated_benchmark' as const,
    } as MasterProduct;

    for (const locale of LOCALES) {
      const expectedLabel = AUTOMATED_SCORE_LABELS[locale];
      const expectedMethLink = METHODOLOGY_LINK_LABELS[locale];

      const productMd = renderProductMarkdown({
        locale,
        observedAt,
        product: cafeA,
        categorySlug: 'cafes',
        offers: [],
        placeDetail: makePlaceDetail(),
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      assert.ok(productMd.includes(expectedLabel));
      assert.ok(productMd.includes(expectedMethLink));
      assert.ok(productMd.includes(AUTOMATED_BENCHMARK_METHODOLOGY_URL));
      assert.equal(productMd.includes('- Expert Rating:'), false);
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(productMd), false);
      assert.equal(/[\u2013\u2014]/.test(productMd), false);

      const categoryMd = renderCategoryMarkdown({
        locale,
        observedAt,
        categorySlug: 'cafes',
        products: [cafeA, cafeB] as never,
        totalCount: 2,
      });
      assert.ok(categoryMd.includes(`| ${expectedLabel} |`));
      assert.equal(categoryMd.includes('| Expert Rating |'), false);
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(categoryMd), false);

      const scoredA = {
        ...scoreMasterProductForLeaderboard(cafeA),
        rank: 1,
      };
      const scoredB = {
        ...scoreMasterProductForLeaderboard(cafeB),
        rank: 2,
      };
      assert.equal(scoredA.expertScoreOrigin, 'automated_benchmark');

      const leaderboardMd = renderLeaderboardMarkdown({
        locale,
        observedAt,
        category: 'cafes',
        criterion: 'combined',
        items: [scoredA, scoredB],
      });
      assert.ok(leaderboardMd.includes(`| ${expectedLabel} |`));
      assert.equal(leaderboardMd.includes('| Expert Rating |'), false);

      const versusMd = renderVersusMarkdown({
        locale,
        observedAt,
        canonicalPath: '/compare/phe-la-ho-tung-mau-vs-katinat-dong-khoi',
        categorySlug: 'cafes',
        productA: cafeA,
        productB: cafeB,
        scoreA: scoredA,
        scoreB: scoredB,
      });
      assert.ok(versusMd.includes(`| ${expectedLabel} |`));
      assert.equal(versusMd.includes('| Expert Rating |'), false);

      const benchmarkReviewerProfile: PublicReviewerProfile = {
        id: 'rev-rate-places',
        slug: 'rate-places-benchmark',
        displayName: 'Rate Places Benchmark',
        avatarUrl: null,
        bio: null,
        profileKind: 'external_expert',
        identityLevel: 0,
        identityLevelKey: 'unverified',
        trustXp: 0,
        level: 1,
        rankTier: 'bronze',
        rankProgress: {
          tier: 'bronze',
          nextTier: 'silver',
          level: 1,
          nextLevel: 2,
          trustXp: 0,
          currentThreshold: 0,
          nextThreshold: 500,
          xpToNext: 500,
          percentage: 0,
        },
        reviewWeightVerified: 1,
        reviewWeightStandard: 1,
        createdAt: '2026-10-01T00:00:00.000Z',
        memberStats: {
          realReviews: 0,
          verifiedOrders: 0,
          helpfulVotes: 0,
          extensionPrices: 0,
        },
        xpBreakdown: {
          verifiedReviews: 0,
          extensionPrices: 0,
          helpfulVotes: 0,
          spamReports: 0,
        },
        achievements: [],
        recentReviews: [],
        expertSource: {
          id: 'src-rate-places',
          slug: 'rate-places-benchmark',
          name: 'Rate Places Benchmark',
          domain: 'rate.vn',
          sourceKind: 'public_telemetry',
          labWeightMultiplier: 1,
          citationCount: 1842,
          categoryCount: 11,
        },
        recentExpertScores: [
          {
            id: 'es-1',
            targetTitle: 'Phe La Ho Tung Mau',
            targetHref: '/cafes/phe-la-ho-tung-mau',
            score10: 7.6,
            sourceUrl: AUTOMATED_BENCHMARK_METHODOLOGY_URL,
            sourceDomain: 'rate.vn',
            testedVariantNote: null,
            publishedAt: '2026-11-15T00:00:00.000Z',
          },
        ],
      };

      const reviewerMd = renderReviewerProfileMarkdown({
        locale,
        observedAt,
        profile: benchmarkReviewerProfile,
      });
      assert.ok(reviewerMd.includes('## Automated Benchmark Metadata'));
      assert.ok(
        reviewerMd.includes(
          `- Methodology URL: ${AUTOMATED_BENCHMARK_METHODOLOGY_URL}`
        )
      );
      assert.ok(
        reviewerMd.includes(
          `[${expectedMethLink}](${AUTOMATED_BENCHMARK_METHODOLOGY_URL})`
        )
      );
      assert.equal(
        reviewerMd.includes('## Expert Publication Metadata'),
        false
      );
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(reviewerMd), false);

      // 3. Negotiated Markdown /methodology route across vi, en, cs
      assert.equal(isMarkdownNegotiablePath('/methodology'), true);
      const methRes = await getMarkdownRoute(
        new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=/methodology&locale=${locale}`,
          { headers: { 'x-forwarded-for': '198.51.100.41' } }
        )
      );
      assert.equal(methRes.status, 200);
      assert.equal(
        methRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      const methBody = await methRes.text();
      assert.ok(
        methBody.includes('Canonical URL: https://rate.vn/methodology')
      );
      assert.ok(methBody.includes('(`#automated-benchmark`)'));
      for (const benchSlug of ALL_EIGHT_AUTOMATED_BENCHMARK_SLUGS) {
        assert.ok(
          methBody.includes(`\`${benchSlug}\``),
          `${locale} /methodology markdown must document ${benchSlug}`
        );
      }
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(methBody), false);
      assert.equal(/[\u2013\u2014]/.test(methBody), false);
    }

    // Direct renderMethodologyMarkdown null-prototype / sparse guard
    const minimalMethMd = renderMethodologyMarkdown({
      locale: 'en',
      observedAt,
      title: 'Rate.vn Scoring Methodology',
      subtitle: 'Three distinct rating tiers on a 5-star scale.',
      tiers: [],
      automatedTitle: 'Automated benchmark score',
      benchmarks: [
        {
          slug: 'rate-places-benchmark',
          title: 'Rate Places Benchmark',
          inputs: 'Coordinates, address, opening hours.',
        },
      ],
    });
    assert.ok(minimalMethMd.includes('(`#automated-benchmark`)'));
    assert.ok(minimalMethMd.includes('`rate-places-benchmark`'));

    // 4. MCP tools & discovery resources
    const mcpReaders: Partial<McpDataReaders> = {
      nowIso: () => observedAt,
      getCachedMasterProducts: async () => [cafeA, cafeB],
      getCachedMasterProductBySlug: async (slug) =>
        slug === cafeA.slug ? cafeA : slug === cafeB.slug ? cafeB : null,
      getCachedMasterProductOffers: async () => [],
      getCachedMasterProductExpertCitations: async (slug) =>
        slug === cafeA.slug
          ? [makeAutomatedCitation('rate-places-benchmark')]
          : [],
      getPublicReviewerProfile: async (slug) =>
        slug === 'rate-places-benchmark'
          ? ({
              id: 'rev-rate-places',
              slug: 'rate-places-benchmark',
              displayName: 'Rate Places Benchmark',
              avatarUrl: null,
              bio: null,
              profileKind: 'external_expert',
              identityLevel: 0,
              identityLevelKey: 'unverified',
              trustXp: 0,
              level: 1,
              rankTier: 'bronze',
              rankProgress: {
                tier: 'bronze',
                nextTier: 'silver',
                level: 1,
                nextLevel: 2,
                trustXp: 0,
                currentThreshold: 0,
                nextThreshold: 500,
                xpToNext: 500,
                percentage: 0,
              },
              reviewWeightVerified: 1,
              reviewWeightStandard: 1,
              createdAt: '2026-10-01T00:00:00.000Z',
              memberStats: {
                realReviews: 0,
                verifiedOrders: 0,
                helpfulVotes: 0,
                extensionPrices: 0,
              },
              xpBreakdown: {
                verifiedReviews: 0,
                extensionPrices: 0,
                helpfulVotes: 0,
                spamReports: 0,
              },
              achievements: [],
              recentReviews: [],
              expertSource: {
                id: 'src-rate-places',
                slug: 'rate-places-benchmark',
                name: 'Rate Places Benchmark',
                domain: 'rate.vn',
                sourceKind: 'public_telemetry',
                labWeightMultiplier: 1,
                citationCount: 1842,
                categoryCount: 11,
              },
              recentExpertScores: [
                {
                  id: 'es-1',
                  targetTitle: 'Phe La Ho Tung Mau',
                  targetHref: '/cafes/phe-la-ho-tung-mau',
                  score10: 7.6,
                  sourceUrl: AUTOMATED_BENCHMARK_METHODOLOGY_URL,
                  sourceDomain: 'rate.vn',
                  testedVariantNote: null,
                  publishedAt: '2026-11-15T00:00:00.000Z',
                },
              ],
            } satisfies PublicReviewerProfile)
          : null,
    };
    const mcpOpts: HandleMcpRequestOptions = {
      readers: mcpReaders,
      rateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 100,
      }),
    };

    const lbMcpRes = await handleMcpHttpPost(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-forwarded-for': '203.0.113.41',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'lb-4170',
          method: 'tools/call',
          params: {
            name: 'get_category_leaderboard',
            arguments: { category: 'cafes', limit: 2, locale: 'en' },
          },
        }),
      }),
      mcpOpts
    );
    assert.equal(lbMcpRes.status, 200);
    const lbMcpJson = (await lbMcpRes.json()) as {
      result: { structuredContent: { items: Array<Record<string, unknown>> } };
    };
    const lbItem0 = lbMcpJson.result.structuredContent.items[0]!;
    assert.equal(lbItem0.expert_score_origin, 'automated_benchmark');
    assert.equal(
      lbItem0.expert_methodology_url,
      AUTOMATED_BENCHMARK_METHODOLOGY_URL
    );

    const revMcpRes = await handleMcpHttpPost(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-forwarded-for': '203.0.113.41',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rev-4170',
          method: 'tools/call',
          params: {
            name: 'get_reviewer_profile',
            arguments: { slug: 'rate-places-benchmark' },
          },
        }),
      }),
      mcpOpts
    );
    assert.equal(revMcpRes.status, 200);
    const revMcpJson = (await revMcpRes.json()) as {
      result: {
        structuredContent: {
          reviewer: {
            expert_source: Record<string, unknown>;
            recent_expert_scores: Array<Record<string, unknown>>;
          };
        };
      };
    };
    assert.equal(
      revMcpJson.result.structuredContent.reviewer.expert_source
        .is_automated_benchmark,
      true
    );
    assert.equal(
      revMcpJson.result.structuredContent.reviewer.expert_source
        .methodology_url,
      AUTOMATED_BENCHMARK_METHODOLOGY_URL
    );
    assert.equal(
      revMcpJson.result.structuredContent.reviewer.recent_expert_scores[0]!
        .score_origin,
      'automated_benchmark'
    );
    assert.equal(
      revMcpJson.result.structuredContent.reviewer.recent_expert_scores[0]!
        .source_url,
      AUTOMATED_BENCHMARK_METHODOLOGY_URL
    );

    const prodResourceRes = await handleMcpHttpPost(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-forwarded-for': '203.0.113.41',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'res-4170',
          method: 'resources/read',
          params: { uri: 'rate://product/cafes/phe-la-ho-tung-mau' },
        }),
      }),
      mcpOpts
    );
    assert.equal(prodResourceRes.status, 200);
    const prodResourceJson = (await prodResourceRes.json()) as {
      result: { contents: Array<{ text: string }> };
    };
    const prodResourceMd = prodResourceJson.result.contents[0]!.text;
    assert.ok(prodResourceMd.includes('Automated benchmark score'));
    assert.ok(prodResourceMd.includes('View methodology'));
    assert.ok(prodResourceMd.includes(AUTOMATED_BENCHMARK_METHODOLOGY_URL));
    assert.equal(prodResourceMd.includes('- Expert Rating:'), false);

    for (const docText of [
      buildRateTrustModelMethodologyMarkdown(),
      buildRateLlmsTxt(),
      buildRateLlmsFullTxt(),
    ]) {
      assert.ok(docText.includes('/methodology'));
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(docText), false);
      assert.equal(/[\u2013\u2014]/.test(docText), false);
    }
  });

  it('keeps automated benchmark provenance across versus verdict banners, watchlist offline/live ratings, deals/leaderboard exports, and degraded JSON-LD fallbacks', () => {
    // 1. Versus 1v1 verdict banner across vi, en, cs
    for (const locale of LOCALES) {
      const autoLabel = AUTOMATED_SCORE_LABELS[locale];
      const autoVerdict = versusVerdictFor(
        {
          tie: false,
          finalA: 3.9,
          finalB: 3.6,
          winner: {
            slug: 'phe-la-ho-tung-mau',
            name: 'Phe La Ho Tung Mau',
            expertScore10: 7.8,
            expertScoreOrigin: 'automated_benchmark',
          },
        },
        'phe-la-ho-tung-mau',
        'default',
        { custom: 'Custom' },
        locale
      );
      assert.equal(autoVerdict.key, 'versusAutoVerdict');
      if (autoVerdict.key === 'versusAutoVerdict') {
        assert.ok(
          autoVerdict.values.expertSuffix.includes(autoLabel),
          `${locale}: automated versus verdict suffix includes "${autoLabel}"`
        );
        for (const forbidden of ['(Chuyên gia ', '(Expert ', '(Experti ']) {
          assert.equal(
            autoVerdict.values.expertSuffix.includes(forbidden),
            false,
            `${locale}: automated versus verdict must not emit "${forbidden}"`
          );
        }
        assert.equal(
          TEN_SCALE_FORBIDDEN_RE.test(autoVerdict.values.expertSuffix),
          false
        );
      }

      const extVerdict = versusVerdictCopy(
        {
          tie: false,
          score: 4.5,
          winnerName: 'LG OLED evo C4 65 inch',
          winnerExpertScore10: 8.8,
          winnerIsAutomatedBenchmark: false,
          weightsLabel: null,
        },
        locale
      );
      assert.equal(extVerdict.key, 'versusAutoVerdict');
      if (extVerdict.key === 'versusAutoVerdict') {
        assert.equal(extVerdict.values.expertSuffix.includes(autoLabel), false);
      }
    }

    // 2. Watchlist offline/localStorage provenance + live upgrade precedence
    const normalizedAutoWatch = normalizeWatchlistItem({
      slug: 'phe-la-ho-tung-mau',
      name: 'Phe La Ho Tung Mau',
      brand: 'Phe La',
      categoryPath: '/cafes',
      thumbnail: null,
      priceWhenAdded: 55_000,
      targetPrice: 45_000,
      addedAt: '2026-12-16T08:00:00.000Z',
      expertScore10: 7.6,
      expertScoreOrigin: 'automated_benchmark',
    });
    assert.equal(normalizedAutoWatch.expertScoreOrigin, 'automated_benchmark');

    const offlineResolved = resolveWatchlistItemRatings(
      normalizedAutoWatch,
      null,
      null
    );
    assert.equal(offlineResolved.expertStars5, 3.8);
    assert.equal(offlineResolved.isAutomatedBenchmark, true);

    const upgradedMixedLiveProduct = {
      ...makeMasterProduct({
        id: 'cafe-a-live',
        name: 'Phe La Ho Tung Mau',
        slug: 'phe-la-ho-tung-mau',
        categorySlug: 'cafes',
        entity_type: 'place',
        expert_rating: 8.4,
      }),
      expert_score_origin: 'mixed' as const,
    } as MasterProduct;
    const upgradedResolved = resolveWatchlistItemRatings(
      normalizedAutoWatch,
      null,
      upgradedMixedLiveProduct
    );
    assert.equal(upgradedResolved.expertStars5, 4.2);
    assert.equal(
      Boolean(upgradedResolved.isAutomatedBenchmark),
      false,
      'live mixed origin must override stale cached automated_benchmark in localStorage'
    );
    assert.equal(
      Object.hasOwn(upgradedResolved, 'isAutomatedBenchmark'),
      false,
      'non-automated watchlist ratings omit isAutomatedBenchmark so existing deepEqual shapes hold'
    );

    // 3. Deals Markdown + JSON exports and Leaderboard export headers
    const autoDealRow = {
      rank: 1,
      slug: 'panasonic-nr-bx471gpkv',
      name: 'Panasonic Inverter 420L NR-BX471GPKV',
      brand: 'Panasonic',
      categorySlug: 'refrigerators',
      currency: 'VND',
      personaScore5: 3.9,
      userScore5: 0,
      expertScore10: 7.8,
      expertScoreOrigin: 'automated_benchmark' as const,
      minPrice: 12_990_000,
      spreadSavingsVnd: 1_500_000,
      costPerStarVnd: 3_330_769,
      productHref: '/refrigerators/panasonic-nr-bx471gpkv',
    } as unknown as RankedDealRow;
    const extDealRow = {
      ...autoDealRow,
      rank: 2,
      slug: 'lg-oled65c4psa',
      name: 'LG OLED evo C4 65 inch',
      brand: 'LG',
      categorySlug: 'tvs',
      expertScore10: 8.8,
      expertScoreOrigin: 'external_expert' as const,
      productHref: '/tvs/lg-oled65c4psa',
    } as unknown as RankedDealRow;

    const autoDealJson = buildDealJsonItem(autoDealRow, null);
    assert.equal(autoDealJson.expertScoreOrigin, 'automated_benchmark');

    const emptyRadarIndex = {
      bySlug: new Map(),
      generatedAt: '2026-12-16T08:00:00.000Z',
    } as unknown as Parameters<typeof buildDealsMarkdown>[0]['radarIndex'];

    for (const locale of LOCALES) {
      const dealsMd = buildDealsMarkdown({
        t: (key) => key,
        locale,
        persona: 'default' as Parameters<
          typeof buildDealsMarkdown
        >[0]['persona'],
        personaLabel: 'Balanced',
        maxBudgetVnd: 30_000_000,
        url: 'https://rate.vn/deals',
        rankedDeals: [autoDealRow, extDealRow],
        radarIndex: emptyRadarIndex,
      });
      const lines = dealsMd.split('\n');
      const autoLine = lines.find((line) => line.includes('Panasonic')) ?? '';
      const extLine = lines.find((line) => line.includes('LG OLED')) ?? '';
      assert.ok(
        autoLine.includes(AUTOMATED_SCORE_LABELS[locale]),
        `${locale}: automated deal row uses "${AUTOMATED_SCORE_LABELS[locale]}"`
      );
      for (const forbidden of ['(Chuyên gia ', '(Expert ', '(Experti ']) {
        assert.equal(autoLine.includes(forbidden), false);
      }
      assert.equal(
        extLine.includes(AUTOMATED_SCORE_LABELS[locale]),
        false,
        `${locale}: external expert deal row keeps expert prefix`
      );
    }

    assert.ok(
      buildLeaderboardMarkdownHeaders('VND', {
        isAutomatedBenchmarkOnly: true,
      }).includes('Automated Benchmark Score (/5.0)')
    );
    assert.ok(
      buildLeaderboardCsvHeaders([], 'VND', {
        isAutomatedBenchmarkOnly: true,
      }).includes('AutomatedBenchmarkScore5')
    );

    // 4. Degraded JSON-LD fallback rejects Rate automated benchmark summary strings when citations are []
    assert.deepEqual(
      buildExpertReviewJsonLdNodes(
        [],
        'Rate Real Estate Benchmark (7.4/10): structured project pricing and legal status telemetry.',
        7.4,
        3
      ),
      []
    );
    assert.deepEqual(
      buildExpertReviewJsonLdNodes(
        [],
        'Rate VPS Telemetry: 30-day uptime and latency probe score.',
        7.8,
        3
      ),
      []
    );
    assert.deepEqual(
      buildExpertReviewJsonLdNodes(
        [],
        'Rate VPS & Cloud Telemetry: 30-day multi-region uptime and NVMe IOPS probe.',
        8.0,
        3
      ),
      []
    );
    assert.deepEqual(
      buildExpertReviewJsonLdNodes(
        [],
        'Rate Places Benchmarks: verified coordinates and OpenStreetMap coverage.',
        7.2,
        3
      ),
      []
    );
    const legitimateEditorialFallback = buildExpertReviewJsonLdNodes(
      [],
      'RTINGS lab measurement: high peak brightness and near-instant pixel response.',
      8.8,
      3
    );
    assert.equal(legitimateEditorialFallback.length, 1);

    // 5. Truncated 20-citation slice origin merging and locale-prefixed methodology URL canonicalization
    assert.equal(
      mergeExpertScoreOrigins('external_expert', 'mixed'),
      'mixed',
      'truncated external-only citation slice must preserve full mixed provenance from product'
    );
    assert.equal(
      mergeExpertScoreOrigins('external_expert', 'automated_benchmark'),
      'mixed'
    );
    assert.equal(
      mergeExpertScoreOrigins('automated_benchmark', null),
      'automated_benchmark'
    );
    assert.equal(
      sanitizeCitationUrl('/vi/methodology#automated-benchmark'),
      'https://rate.vn/methodology#automated-benchmark'
    );
    assert.equal(
      sanitizeCitationUrl('/en/methodology'),
      'https://rate.vn/methodology'
    );
    assert.equal(
      sanitizeCitationUrl('/cs/methodology#automated-benchmark'),
      'https://rate.vn/methodology#automated-benchmark'
    );

    // 6. Automated benchmark rows with missing or relative source_url are preserved and routed to /methodology#automated-benchmark
    const nullUrlBenchmarkRows = normalizeExpertCitationRows([
      {
        id: 'cit-auto-null-url',
        status: 'published',
        source_url: null,
        raw_score: 4.1,
        raw_scale_max: 5,
        normalized_score_5: 4.1,
        published_at: '2026-12-01T00:00:00Z',
        expert_sources: {
          slug: 'rate-places-benchmark',
          name: 'Rate Places Benchmark',
          domain: 'rate.vn',
          source_kind: 'public_telemetry',
          is_active: true,
        },
      },
      {
        id: 'cit-ext-null-url',
        status: 'published',
        source_url: null,
        raw_score: 8.4,
        raw_scale_max: 10,
        normalized_score_5: 4.2,
        published_at: '2026-12-01T00:00:00Z',
        expert_sources: {
          slug: 'rtings',
          name: 'RTINGS',
          domain: 'rtings.com',
          source_kind: 'lab_benchmark',
          is_active: true,
        },
      },
    ]);
    assert.equal(
      nullUrlBenchmarkRows.length,
      1,
      'automated benchmark row with null source_url must be kept while external row without URL is dropped'
    );
    assert.equal(
      nullUrlBenchmarkRows[0]!.sourceUrl,
      AUTOMATED_BENCHMARK_METHODOLOGY_URL
    );
    assert.equal(
      resolveExpertScoreOrigin(nullUrlBenchmarkRows),
      'automated_benchmark'
    );
    const apiNullUrlCit = toApiExpertCitation({
      ...nullUrlBenchmarkRows[0]!,
      sourceUrl: '',
    });
    assert.equal(apiNullUrlCit.is_automated_benchmark, true);
    assert.equal(apiNullUrlCit.source_url, AUTOMATED_BENCHMARK_METHODOLOGY_URL);

    // 7. Mixed product with truncated automated-only citation slice preserves expert summary provenance in Markdown and JReviewsSsrFacade
    const mixedTruncatedMd = renderProductMarkdown({
      locale: 'en',
      observedAt: '2026-12-16T12:00:00Z',
      product: makeMasterProduct({
        id: '33333333-3333-4333-8333-333333334170',
        slug: 'lg-c4-65-oled',
        name: 'LG C4 65 OLED',
        categorySlug: 'tvs',
        expert_rating: 8.4,
        expert_score_origin: 'mixed',
      }),
      categorySlug: 'tvs',
      offers: [],
      priceHistory: null,
      reviewSummary: null,
      radarSignal: EMPTY_RADAR_SIGNAL,
      expertCitations: [
        makeAutomatedCitation('rate-display-benchmark', {
          sourceName: 'Rate Display Benchmark',
          normalizedScore5: 4.0,
          normalizedScore10: 8.0,
        }),
      ],
    });
    assert.ok(
      mixedTruncatedMd.includes('- Expert Rating: ★ 4.2/5'),
      'mixed product with truncated automated-only citation slice must keep Expert Rating summary in Markdown'
    );
    assert.ok(
      mixedTruncatedMd.includes(
        `Rate Display Benchmark (Automated benchmark score): ★ 4.0/5 - [View methodology](${AUTOMATED_BENCHMARK_METHODOLOGY_URL})`
      )
    );

    const mixedTruncatedFacadeHtml = renderWithLocale(
      'en',
      React.createElement(JReviewsSsrFacade, {
        categorySlug: 'tvs',
        productSlug: 'lg-c4-65-oled',
        productName: 'LG C4 65 OLED',
        averageRating: 0,
        userRatingWeighted: null,
        authenticReviewCount: 0,
        ignoredReviewCount: 0,
        reviews: [],
        summary: {
          total_analyzed: 0,
          authentic_pct: 0,
          suspicious_pct: 0,
          fake_pct: 0,
          pros: [],
          cons: [],
          ai_summary: '',
        },
        expertRating: 8.4,
        expertCitations: [
          makeAutomatedCitation('rate-display-benchmark', {
            sourceName: 'Rate Display Benchmark',
            sourceUrl: '',
          }),
        ],
        isAutomatedBenchmarkOnly: false,
      })
    );
    assert.ok(
      stripSvgMarkup(mixedTruncatedFacadeHtml).includes(
        EXTERNAL_EXPERT_HEADINGS.en
      ),
      'explicit isAutomatedBenchmarkOnly=false must keep expert heading even when paginated citation slice is automated-only'
    );
    assert.ok(
      mixedTruncatedFacadeHtml.includes(
        `href="${AUTOMATED_BENCHMARK_METHODOLOGY_PATH}"`
      ),
      'automated benchmark citation with empty raw sourceUrl still renders methodology link in JReviewsSsrFacade'
    );
  });
});
