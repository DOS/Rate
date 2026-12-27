import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import Module from 'node:module';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import sharp from 'sharp';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  OG_COMBO_SHIPPING_PRESETS,
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SITE_URL,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildBusinessOgTruthCardPath,
  buildExpertAggregateRatingJsonLd,
  buildExpertReviewJsonLdNodes,
  buildMerchantDetailJsonLd,
  buildOgTruthCardImage,
  buildOgTruthCardPath,
  buildProductDetailJsonLd,
  buildProductNotesItemList,
  buildSummaryItemListNode,
  buildVerifiedReviewJsonLdNodes,
  defaultOpenGraph,
  defaultTwitterCard,
  developersWebApiJsonLd,
  fitDescription,
  fitTitle,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
  isPhysicalProductCategory,
  isValidOgSlug,
  normalizeOgLocale,
  pageOpenGraph,
  parseOgVersusPair,
  safeExternalHttpUrl,
  sanitizeJsonLdOffers,
  sanitizeVerifiedReviewJsonLdNodes,
  siteJsonLd,
  staticPageJsonLd,
} from '../seo';
import {
  OG_TRUTH_CARD_CACHE_CONTROL,
  parseOgTruthCardQuery,
  renderOgTruthCardPng,
  sanitizeOgCardText,
} from '../og-truth-card';
import { serializeJsonLd } from '../../components/seo/JsonLd';
import { BoundedSlidingWindowRateLimiter } from '../../server/rate/api-handler';
import {
  OPTIONS as ogOptions,
  handleOgTruthCardRequest,
} from '../../app/api/v1/rate/og/route';
import { buildSafeCsvContent, escapeCsvCell } from '../csv-safe';
import {
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
} from '../merchant-directory';
import { assertLinearTime } from './timing';

function main() {
  console.warn('🧪 SEO helpers suite');

  // Relative paths resolve on rate.vn; absolute URLs pass through (#738).
  assert.equal(
    absoluteUrl('/img/devices/apple-iphone-16-128gb.jpg'),
    'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg'
  );
  assert.equal(absoluteUrl('img/x.png'), 'https://rate.vn/img/x.png');
  assert.equal(
    absoluteUrl('https://cdn.example.com/a.jpg'),
    'https://cdn.example.com/a.jpg'
  );

  const site = siteJsonLd('en', 'Real prices and filtered reviews');
  const [org, web] = site['@graph'];
  assert.equal(org!['@type'], 'Organization');
  assert.equal(org!.logo, 'https://rate.vn/icon.png');
  assert.deepEqual(org!.sameAs, [
    'https://github.com/DOS/Rate',
    'https://glama.ai/mcp/connectors/io.github.DOS/Rate',
    'https://claude.ai/directory/rate-vn',
  ]);
  assert.equal(org!.publishingPrinciples, 'https://rate.vn/about-us');
  assert.equal(org!.areaServed, 'VN');
  assert.deepEqual(org!.contactPoint, {
    '@type': 'ContactPoint',
    contactType: 'customer support',
    email: 'hi@rate.vn',
    url: 'https://rate.vn/contact-us',
  });
  assert.ok(Array.isArray(org!.knowsAbout) && org!.knowsAbout.length >= 8);
  assert.ok(org!.knowsAbout.includes('Smartphones'));
  assert.ok(org!.knowsAbout.includes('Laptops'));
  assert.ok(org!.knowsAbout.includes('Cosmetics'));
  const siteVi = siteJsonLd('vi', 'Giá thật và đánh giá đã lọc');
  const [orgVi] = siteVi['@graph'];
  assert.ok(Array.isArray(orgVi!.knowsAbout) && orgVi!.knowsAbout.length >= 8);
  assert.ok(orgVi!.knowsAbout.includes('Điện thoại'));
  assert.ok(orgVi!.knowsAbout.includes('Laptop'));
  assert.ok(orgVi!.knowsAbout.includes('Mỹ phẩm'));
  const throwingKnowsAbout = ['  Valid\u0000Topic  ', 'Second Topic'];
  Object.defineProperty(throwingKnowsAbout, 2, {
    get() {
      throw new Error('boom');
    },
  });
  const siteWithThrowingKnowsAbout = siteJsonLd(
    'vi',
    'Mô tả',
    throwingKnowsAbout
  );
  assert.deepEqual(siteWithThrowingKnowsAbout['@graph'][0]!.knowsAbout, [
    'Valid Topic',
    'Second Topic',
  ]);
  assert.equal(web!['@type'], 'WebSite');
  assert.equal(web!.inLanguage, 'en');
  assert.deepEqual(web!.publisher, { '@id': org!['@id'] });
  assert.deepEqual(web!.potentialAction, {
    '@type': 'SearchAction',
    target: {
      '@type': 'EntryPoint',
      urlTemplate: 'https://rate.vn/inspect?q={search_term_string}',
    },
    'query-input': 'required name=search_term_string',
  });

  // Physical product category gating for Schema.org itemCondition (#2689).
  assert.equal(isPhysicalProductCategory('smartphones'), true);
  assert.equal(isPhysicalProductCategory('air-conditioners'), true);
  assert.equal(isPhysicalProductCategory('cosmetics'), true);
  assert.equal(isPhysicalProductCategory('monitors'), true);
  assert.equal(isPhysicalProductCategory('vps-hosting'), false);
  assert.equal(isPhysicalProductCategory('credit-cards'), false);
  assert.equal(isPhysicalProductCategory('banks'), false);
  assert.equal(isPhysicalProductCategory('restaurants'), false);
  assert.equal(isPhysicalProductCategory('real-estate-projects'), false);
  assert.equal(isPhysicalProductCategory('smartphones', 'service'), false);
  assert.equal(isPhysicalProductCategory('unknown-category'), false);

  // buildProductNotesItemList (#2689).
  assert.equal(buildProductNotesItemList([]), undefined);
  assert.equal(buildProductNotesItemList(['   ', '\u0000']), undefined);
  const notesList = buildProductNotesItemList(
    [
      'Bright OLED display',
      'bright oled display',
      'Long battery life',
      'Fast charging',
    ],
    2
  );
  assert.deepEqual(notesList, {
    '@type': 'ItemList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Bright OLED display' },
      { '@type': 'ListItem', position: 2, name: 'Long battery life' },
    ],
  });

  // buildVerifiedReviewJsonLdNodes (#2689): 1-5 scale only, strict filtering.
  const longBody = 'x'.repeat(620);
  const verifiedReviews = buildVerifiedReviewJsonLdNodes(
    [
      {
        include_in_rating: false,
        verdict: 'fake',
        author_name: 'Fake Bot',
        rating_star: 5,
        comment: 'Spam review',
      },
      {
        include_in_rating: true,
        verdict: 'authentic',
        helpfulness_weight: 0,
        author_name: 'Zero Weight',
        rating_star: 5,
        comment: 'Zero helpfulness weight',
      },
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Invalid Score',
        rating_star: 6,
        comment: 'Out of 1-5 bounds',
      },
      {
        include_in_rating: true,
        verdict: 'authentic',
        helpfulness_weight: 1.5,
        author_name: '  Minh Nguyen  ',
        rating_star: 4,
        writer_verdict: longBody,
        comment: 'Fallback comment',
        created_at: '2026-11-10T08:30:00Z',
        writer_pros: ['Great camera', 'Solid build'],
        writer_cons: ['Slow charger in box'],
      },
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Lan Tran',
        rating_star: 5,
        comment: 'Smooth screen and reliable battery.',
        created_at: 'not-a-date',
      },
    ],
    2
  );
  assert.equal(verifiedReviews.length, 2);
  assert.equal(verifiedReviews[0]!.author.name, 'Minh Nguyen');
  assert.equal(verifiedReviews[0]!.datePublished, '2026-11-10T08:30:00Z');
  assert.equal(verifiedReviews[0]!.reviewBody.length, 500);
  assert.deepEqual(verifiedReviews[0]!.reviewRating, {
    '@type': 'Rating',
    ratingValue: 4,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(verifiedReviews[0]!.positiveNotes?.itemListElement.length, 2);
  assert.equal(verifiedReviews[0]!.negativeNotes?.itemListElement.length, 1);
  assert.equal(verifiedReviews[1]!.datePublished, undefined);

  // buildVerifiedReviewJsonLdNodes (#2989): ignore prototype-inherited entries/fields & throwing getters.
  const protoInheritedReview = Object.create({
    include_in_rating: true,
    verdict: 'authentic',
    author_name: 'Inherited User',
    rating_star: 5,
    comment: 'Inherited comment',
  });
  const throwingOptionalReview = {
    include_in_rating: true,
    verdict: 'authentic',
    author_name: 'Tuan Pham',
    rating_star: 4.5,
    comment: 'Fallback comment stays safe',
  } as Record<string, unknown>;
  for (const optKey of [
    'created_at',
    'writer_verdict',
    'writer_pros',
    'writer_cons',
  ]) {
    Object.defineProperty(throwingOptionalReview, optKey, {
      enumerable: true,
      get() {
        throw new Error(`boom-${optKey}`);
      },
    });
  }
  const throwingRequiredReview = {
    include_in_rating: true,
    verdict: 'authentic',
    rating_star: 5,
    comment: 'Should be skipped',
  } as Record<string, unknown>;
  Object.defineProperty(throwingRequiredReview, 'author_name', {
    enumerable: true,
    get() {
      throw new Error('boom-author');
    },
  });
  const sparseReviews = [
    protoInheritedReview,
    throwingRequiredReview,
    throwingOptionalReview,
  ];
  Object.defineProperty(sparseReviews, 3, {
    get() {
      throw new Error('boom-index');
    },
  });
  const guardedReviews = buildVerifiedReviewJsonLdNodes(
    sparseReviews as never,
    5
  );
  assert.equal(guardedReviews.length, 1);
  assert.equal(guardedReviews[0]!.author.name, 'Tuan Pham');
  assert.equal(guardedReviews[0]!.reviewBody, 'Fallback comment stays safe');
  assert.equal(guardedReviews[0]!.reviewRating.ratingValue, 4.5);
  assert.equal(guardedReviews[0]!.datePublished, undefined);
  assert.equal(guardedReviews[0]!.positiveNotes, undefined);
  assert.equal(guardedReviews[0]!.negativeNotes, undefined);

  // buildExpertAggregateRatingJsonLd & buildExpertReviewJsonLdNodes (DOS/Rate#3870):
  // strict 5-star scale (bestRating: 5, worstRating: 1), Organization authors, and hostile-input guards.
  assert.deepEqual(buildExpertAggregateRatingJsonLd(8.7, 3), {
    '@type': 'AggregateRating',
    ratingValue: 4.4,
    reviewCount: 3,
    bestRating: 5,
    worstRating: 1,
  });
  assert.deepEqual(buildExpertAggregateRatingJsonLd(10, 1), {
    '@type': 'AggregateRating',
    ratingValue: 5,
    reviewCount: 1,
    bestRating: 5,
    worstRating: 1,
  });
  // Low positive 0..10 scores clamp strictly to [1, 5] once converted via expertScore10ToStars5.
  assert.deepEqual(buildExpertAggregateRatingJsonLd(1.0, 2), {
    '@type': 'AggregateRating',
    ratingValue: 1,
    reviewCount: 2,
    bestRating: 5,
    worstRating: 1,
  });
  assert.deepEqual(buildExpertAggregateRatingJsonLd(0.2, 1), {
    '@type': 'AggregateRating',
    ratingValue: 1,
    reviewCount: 1,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(buildExpertAggregateRatingJsonLd(0.05, 1), undefined);
  for (const invalidScore of [
    0,
    -0,
    -1,
    10.1,
    11,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '8.5',
    null,
    undefined,
  ]) {
    assert.equal(
      buildExpertAggregateRatingJsonLd(invalidScore, 2),
      undefined,
      `invalid expert score ${String(invalidScore)} must return undefined`
    );
  }
  for (const invalidCount of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '2',
    null,
    undefined,
  ]) {
    assert.equal(
      buildExpertAggregateRatingJsonLd(8.6, invalidCount),
      undefined,
      `invalid expert review count ${String(invalidCount)} must return undefined`
    );
  }

  const expertCitationReviews = buildExpertReviewJsonLdNodes(
    [
      {
        sourceName: '  GSMArena  ',
        normalizedScore5: 4.35,
        normalizedScore10: 8.7,
        testedVariantNote: 'Global 256GB unit tested for battery & camera.',
        publishedAt: '2026-10-15T00:00:00Z',
      },
      {
        sourceName: 'RTINGS.com',
        normalizedScore10: 8.2,
        testedVariantNote: null,
        publishedAt: '2026-10-12',
      },
      {
        sourceName: 'LowScoreLab',
        normalizedScore5: 0.4,
        testedVariantNote: 'Clamped to 1 star minimum.',
        publishedAt: 'not-an-iso-date',
      },
      {
        sourceName: 'BadScoreZero',
        normalizedScore5: 0,
        normalizedScore10: 8.0,
        testedVariantNote: 'Must be rejected because score5 is 0.',
        publishedAt: '2026-10-10',
      },
      {
        sourceName: 'OutOfRangeLab',
        normalizedScore5: 6,
        testedVariantNote: 'Must be rejected because score5 > 5.',
        publishedAt: '2026-10-10',
      },
      {
        sourceName: 'FourthValidLab',
        normalizedScore5: 4.6,
        testedVariantNote: 'Capped out by default limit 3.',
        publishedAt: '2026-10-09',
      },
    ],
    'Balanced flagship with bright OLED panel.',
    8.6
  );
  assert.equal(expertCitationReviews.length, 3);
  assert.deepEqual(expertCitationReviews[0], {
    '@type': 'Review',
    author: { '@type': 'Organization', name: 'GSMArena' },
    datePublished: '2026-10-15T00:00:00Z',
    reviewRating: {
      '@type': 'Rating',
      ratingValue: 4.4,
      bestRating: 5,
      worstRating: 1,
    },
    reviewBody: 'Global 256GB unit tested for battery & camera.',
  });
  assert.deepEqual(expertCitationReviews[1], {
    '@type': 'Review',
    author: { '@type': 'Organization', name: 'RTINGS.com' },
    datePublished: '2026-10-12',
    reviewRating: {
      '@type': 'Rating',
      ratingValue: 4.1,
      bestRating: 5,
      worstRating: 1,
    },
    reviewBody: 'Balanced flagship with bright OLED panel.',
  });
  assert.deepEqual(expertCitationReviews[2], {
    '@type': 'Review',
    author: { '@type': 'Organization', name: 'LowScoreLab' },
    reviewRating: {
      '@type': 'Rating',
      ratingValue: 1,
      bestRating: 5,
      worstRating: 1,
    },
    reviewBody: 'Clamped to 1 star minimum.',
  });

  // Summary-only editorial fallback when no usable citations exist.
  const editorialFallbackReviews = buildExpertReviewJsonLdNodes(
    [],
    '  Strong thermal efficiency and dependable 5G modem.\u0000 ',
    8.5
  );
  assert.deepEqual(editorialFallbackReviews, [
    {
      '@type': 'Review',
      author: { '@type': 'Organization', name: 'Rate' },
      reviewRating: {
        '@type': 'Rating',
        ratingValue: 4.3,
        bestRating: 5,
        worstRating: 1,
      },
      reviewBody: 'Strong thermal efficiency and dependable 5G modem.',
    },
  ]);

  // 0 citations + missing score or missing summary emits empty list (never fabricates).
  assert.deepEqual(buildExpertReviewJsonLdNodes([], null, 8.5), []);
  assert.deepEqual(
    buildExpertReviewJsonLdNodes([], 'Summary without valid score', 0),
    []
  );
  assert.deepEqual(buildExpertReviewJsonLdNodes([], null, null), []);
  assert.deepEqual(
    buildExpertReviewJsonLdNodes(
      [
        {
          sourceName: 'GSMArena',
          normalizedScore5: 4.5,
          testedVariantNote: null,
          publishedAt: '2026-10-01',
        },
      ],
      null,
      9.0
    ),
    []
  );

  // Prototype-pollution, throwing getters, revoked Proxy, and XSS escaping on expert reviews.
  const protoCitation = Object.create({
    sourceName: 'Inherited Lab',
    normalizedScore5: 4.8,
    testedVariantNote: 'Inherited note',
    publishedAt: '2026-10-01',
  });
  const throwingCitation = {} as Record<string, unknown>;
  Object.defineProperty(throwingCitation, 'sourceName', {
    enumerable: true,
    get() {
      throw new Error('boom-source-name');
    },
  });
  const nullProtoCitation = Object.create(null) as Record<string, unknown>;
  nullProtoCitation.sourceName =
    'Notebookcheck </script><script>alert(1)</script>';
  nullProtoCitation.normalizedScore5 = 4.2;
  nullProtoCitation.testedVariantNote = 'Tested <b>OLED</b> & battery';
  nullProtoCitation.publishedAt = '2026-10-05';
  const revokedCitationArray = Proxy.revocable([], {});
  revokedCitationArray.revoke();
  assert.deepEqual(
    buildExpertReviewJsonLdNodes(
      revokedCitationArray.proxy as never,
      null,
      null
    ),
    []
  );
  const revokedCitationItem = Proxy.revocable({}, {});
  revokedCitationItem.revoke();
  const guardedExpertReviews = buildExpertReviewJsonLdNodes(
    [
      protoCitation,
      throwingCitation,
      revokedCitationItem.proxy,
      nullProtoCitation,
    ] as never,
    null,
    null
  );
  assert.equal(guardedExpertReviews.length, 1);
  assert.equal(guardedExpertReviews[0]!.author['@type'], 'Organization');
  assert.equal(guardedExpertReviews[0]!.reviewRating.ratingValue, 4.2);
  const serializedExpertReview = serializeJsonLd(guardedExpertReviews);
  assert.equal(serializedExpertReview.includes('<'), false);
  assert.equal(serializedExpertReview.includes('>'), false);
  assert.equal(serializedExpertReview.includes('&'), false);
  assert.ok(serializedExpertReview.includes('\\u003c/script\\u003e'));

  // sanitizeVerifiedReviewJsonLdNodes accepts Person and Organization authors only.
  const protoOrgAuthor = Object.create({
    '@type': 'Organization',
    name: 'Inherited Org',
  });
  const sanitizedMixedAuthors = sanitizeVerifiedReviewJsonLdNodes(
    [
      {
        '@type': 'Review',
        author: { '@type': 'Person', name: 'Buyer One' },
        reviewRating: {
          '@type': 'Rating',
          ratingValue: 4.5,
          bestRating: 5,
          worstRating: 1,
        },
        reviewBody: 'Verified buyer comment.',
      },
      {
        '@type': 'Review',
        author: { '@type': 'Organization', name: 'GSMArena' },
        reviewRating: {
          '@type': 'Rating',
          ratingValue: 4.3,
          bestRating: 5,
          worstRating: 1,
        },
        reviewBody: 'Verified lab benchmark review.',
      },
      {
        '@type': 'Review',
        author: { '@type': 'Thing', name: 'Unsupported Type' },
        reviewRating: {
          '@type': 'Rating',
          ratingValue: 4.0,
          bestRating: 5,
          worstRating: 1,
        },
        reviewBody: 'Must be rejected.',
      },
      {
        '@type': 'Review',
        author: protoOrgAuthor,
        reviewRating: {
          '@type': 'Rating',
          ratingValue: 4.0,
          bestRating: 5,
          worstRating: 1,
        },
        reviewBody: 'Inherited author must be rejected.',
      },
      {
        '@type': 'Review',
        author: { '@type': 'Organization', name: 'Bad Scale Org' },
        reviewRating: {
          '@type': 'Rating',
          ratingValue: 4.0,
          bestRating: 10,
          worstRating: 1,
        },
        reviewBody: 'Non-5 bestRating must be rejected.',
      },
    ],
    5
  );
  assert.equal(sanitizedMixedAuthors.length, 2);
  assert.equal(sanitizedMixedAuthors[0]!.author['@type'], 'Person');
  assert.equal(sanitizedMixedAuthors[1]!.author['@type'], 'Organization');
  assert.equal(sanitizedMixedAuthors[1]!.author.name, 'GSMArena');

  // buildProductDetailJsonLd preserves Organization expert reviews & 5-star AggregateRating.
  const expertDetailGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/smartphones/test-expert-only',
    locale: 'en',
    name: 'Test Expert Phone',
    entityNode: {
      '@type': 'Product',
      name: 'Test Expert Phone',
      url: 'https://rate.vn/smartphones/test-expert-only',
      aggregateRating: buildExpertAggregateRatingJsonLd(8.6, 2),
      review: expertCitationReviews,
    },
  });
  const expertDetailEntity = expertDetailGraph['@graph'].find(
    (n) => (n as Record<string, unknown>)['@type'] === 'Product'
  ) as Record<string, unknown>;
  assert.deepEqual(expertDetailEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.3,
    reviewCount: 2,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(
    (expertDetailEntity.review as Array<Record<string, unknown>>).length,
    3
  );
  assert.equal(
    (
      (expertDetailEntity.review as Array<Record<string, unknown>>)[0]!
        .author as Record<string, unknown>
    )['@type'],
    'Organization'
  );

  // sanitizeJsonLdOffers (#2689): HTTPS URLs, VND, in-stock, sorted by price.
  const sanitizedOffers = sanitizeJsonLdOffers(
    [
      {
        price_current: 22990000,
        currency: 'VND',
        availability: 'out_of_stock',
        url: 'https://shop-a.vn/p/1',
        merchant: { name: 'Out of Stock Shop' },
      },
      {
        price_current: 21990000,
        currency: 'VND',
        availability: 'in_stock',
        url: 'http://insecure-shop.vn/p/2',
        merchant: { name: 'Insecure HTTP Shop' },
      },
      {
        price_current: 24990000,
        currency: 'VND',
        availability: 'in_stock',
        url: 'https://shop-b.vn/p/3',
        merchant: { name: 'Shop B' },
      },
      {
        price_current: 23500000,
        currency: 'VND',
        availability: 'in_stock',
        url: 'https://shop-c.vn/p/4',
        merchant: { name: 'Shop C' },
      },
    ],
    true,
    5
  );
  assert.deepEqual(sanitizedOffers, [
    {
      '@type': 'Offer',
      priceCurrency: 'VND',
      price: 23500000,
      availability: 'https://schema.org/InStock',
      url: 'https://shop-c.vn/p/4',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: 'Shop C' },
    },
    {
      '@type': 'Offer',
      priceCurrency: 'VND',
      price: 24990000,
      availability: 'https://schema.org/InStock',
      url: 'https://shop-b.vn/p/3',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: 'Shop B' },
    },
  ]);
  const nonPhysicalOffers = sanitizeJsonLdOffers(
    [
      {
        price_current: 150000,
        currency: 'VND',
        availability: 'in_stock',
        url: 'https://host.vn/vps',
        merchant: { name: 'Cloud Host' },
      },
    ],
    false,
    5
  );
  assert.equal('itemCondition' in nonPhysicalOffers[0]!, false);

  // Layout robots/discovery links and merchant revalidate contract (#2689).
  const layoutSrc = readFileSync(
    new URL('../../app/[locale]/layout.tsx', import.meta.url),
    'utf8'
  );
  assert.match(layoutSrc, /max-image-preview['"]?:\s*['"]large['"]/);
  assert.doesNotMatch(layoutSrc, /robots:\s*\{[^}]*index:\s*true/);
  assert.match(layoutSrc, /href="\/llms\.txt"/);
  assert.match(layoutSrc, /href="\/llms-full\.txt"/);
  assert.match(
    layoutSrc,
    /rel="api-catalog"[\s\S]*href="\/\.well-known\/api-catalog"/
  );
  const merchantPageSrc = readFileSync(
    new URL('../../app/[locale]/merchants/[id]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.match(merchantPageSrc, /export const revalidate = 1800;/);
  assert.match(merchantPageSrc, /buildMerchantDetailJsonLd\(/);
  assert.match(
    merchantPageSrc,
    /buildMerchantDetailJsonLd\(\{[\s\S]*?locale,[\s\S]*?description:\s*merchantDescription,[\s\S]*?recentReviews:\s*merchant\.recent_reviews,[\s\S]*?listings:\s*merchantJsonLdListings/
  );

  // safeExternalHttpUrl (#2714): allow clean http/https external hosts, reject unsafe schemes, creds, localhost/private IPs.
  assert.equal(safeExternalHttpUrl('https://anker.vn'), 'https://anker.vn/');
  assert.equal(
    safeExternalHttpUrl('  https://anker.vn/store\u0000  '),
    'https://anker.vn/store'
  );
  assert.equal(
    safeExternalHttpUrl('http://anker.vn/catalog?page=2'),
    'http://anker.vn/catalog?page=2'
  );
  const longExternalUrl = `https://anker.vn/items/${'x'.repeat(550)}`;
  const truncatedExternalUrl = safeExternalHttpUrl(longExternalUrl);
  assert.ok(truncatedExternalUrl && truncatedExternalUrl.length === 500);
  for (const unsafeUrl of [
    null,
    undefined,
    123,
    {},
    '',
    '   ',
    '\u0000\u0007',
    'javascript:alert(1)',
    'java\u0000script:alert(1)',
    'data:text/html,hi',
    'ftp://anker.vn/file',
    'http://localhost:3000',
    'http://sub.localhost/test',
    'http://printer.local',
    'http://service.internal',
    'http://127.0.0.1',
    'http://192.168.1.1',
    'http://10.0.0.1',
    'http://172.16.0.1',
    'http://172.31.255.255',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0',
    'http://[::1]/',
    'https://user:pass@anker.vn',
    'https://user@anker.vn',
  ] as const) {
    assert.equal(
      safeExternalHttpUrl(unsafeUrl),
      null,
      `Expected safeExternalHttpUrl(${JSON.stringify(unsafeUrl)}) to be null`
    );
  }

  // buildMerchantDetailJsonLd (#2714, #4118): BreadcrumbList + ProfilePage + hardened OnlineStore.
  const merchantDoc = buildMerchantDetailJsonLd({
    id: 'shopee-anker-official',
    name: '  Anker\u0000 Official Store  ',
    externalUrl: 'https://anker.vn/official',
    homeLabel: 'Home',
    merchantsLabel: 'Merchants',
    ratingStar: 4.856,
    totalReviews: 120,
  });
  assert.equal(merchantDoc['@context'], 'https://schema.org');
  assert.equal(merchantDoc['@graph'].length, 3);
  assert.deepEqual(merchantDoc['@graph'][0], {
    '@type': 'BreadcrumbList',
    '@id': `${SITE_URL}/merchants/shopee-anker-official#breadcrumb`,
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Merchants',
        item: `${SITE_URL}/merchants`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: 'Anker Official Store',
        item: `${SITE_URL}/merchants/shopee-anker-official`,
      },
    ],
  });
  assert.deepEqual(merchantDoc['@graph'][1], {
    '@type': 'ProfilePage',
    '@id': `${SITE_URL}/merchants/shopee-anker-official#webpage`,
    url: `${SITE_URL}/merchants/shopee-anker-official`,
    name: 'Anker Official Store',
    inLanguage: 'vi',
    isPartOf: {
      '@type': 'WebSite',
      '@id': `${SITE_URL}/#website`,
      name: 'Rate',
      url: SITE_URL,
    },
    publisher: {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'Rate',
      url: SITE_URL,
    },
    breadcrumb: {
      '@id': `${SITE_URL}/merchants/shopee-anker-official#breadcrumb`,
    },
    mainEntity: { '@id': `${SITE_URL}/merchants/shopee-anker-official#store` },
    speakable: {
      '@type': 'SpeakableSpecification',
      cssSelector: [
        'h1',
        '[data-testid="merchant-review-summary"]',
        '[data-testid="merchant-trust-label"]',
      ],
    },
  });
  assert.deepEqual(merchantDoc['@graph'][2], {
    '@type': 'OnlineStore',
    '@id': `${SITE_URL}/merchants/shopee-anker-official#store`,
    name: 'Anker Official Store',
    url: `${SITE_URL}/merchants/shopee-anker-official`,
    areaServed: 'VN',
    sameAs: ['https://anker.vn/official'],
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: 4.86,
      reviewCount: 120,
      bestRating: 5,
      worstRating: 1,
    },
  });

  // buildMerchantDetailJsonLd (#4118): ProfilePage inLanguage across vi/en locales and fallback when omitted/invalid (including legacy cs).
  for (const [localeInput, expectedInLanguage] of [
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'vi'],
    [undefined, 'vi'],
    [null, 'vi'],
    ['fr', 'vi'],
    ['EN', 'vi'],
  ] as const) {
    const localeDoc = buildMerchantDetailJsonLd({
      id: 'tiki-trading',
      locale: localeInput,
      name: 'Tiki Trading',
      description: 'Official Tiki store profile.',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
    });
    const profilePage = localeDoc['@graph'].find(
      (n) => n['@type'] === 'ProfilePage'
    ) as Record<string, unknown> | undefined;
    const onlineStore = localeDoc['@graph'].find(
      (n) => n['@type'] === 'OnlineStore'
    ) as Record<string, unknown> | undefined;
    assert.ok(profilePage);
    assert.ok(onlineStore);
    assert.equal(profilePage.inLanguage, expectedInLanguage);
    assert.equal(
      profilePage['@id'],
      `${SITE_URL}/merchants/tiki-trading#webpage`
    );
    assert.equal(profilePage.url, `${SITE_URL}/merchants/tiki-trading`);
    assert.equal(profilePage.name, 'Tiki Trading');
    assert.equal(profilePage.description, 'Official Tiki store profile.');
    assert.deepEqual(profilePage.isPartOf, {
      '@type': 'WebSite',
      '@id': `${SITE_URL}/#website`,
      name: 'Rate',
      url: SITE_URL,
    });
    assert.deepEqual(profilePage.publisher, {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'Rate',
      url: SITE_URL,
    });
    assert.deepEqual(profilePage.mainEntity, {
      '@id': `${SITE_URL}/merchants/tiki-trading#store`,
    });
    assert.equal(
      onlineStore['@id'],
      `${SITE_URL}/merchants/tiki-trading#store`
    );
  }

  // buildMerchantDetailJsonLd (#2989): areaServed, bounded description, verified 1-5 star reviews,
  // plus prototype-pollution & throwing-getter resilience.
  const longMerchantDesc = `Official store ${'x'.repeat(600)}`;
  const enrichedMerchantInput = {
    id: 'lazada-flagship',
    locale: 'en',
    name: 'Flagship Store',
    description: `  ${longMerchantDesc}\u0000  `,
    externalUrl: 'https://flagship.vn',
    homeLabel: 'Home',
    merchantsLabel: 'Merchants',
    ratingStar: 4.7,
    totalReviews: 45,
    recentReviews: [
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Hung Le',
        rating_star: 5,
        comment: 'Authentic seal and fast shipping.',
        created_at: '2026-11-12T09:00:00Z',
      },
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Bad Ten Scale',
        rating_star: 8.5,
        comment: 'Out-of-range rating must be rejected.',
      },
      {
        include_in_rating: false,
        verdict: 'fake',
        author_name: 'Seeding Bot',
        rating_star: 5,
        comment: 'Excluded review must be skipped.',
      },
    ],
  };
  const enrichedMerchantDoc = buildMerchantDetailJsonLd(enrichedMerchantInput);
  const enrichedProfilePage = enrichedMerchantDoc['@graph'][1] as Record<
    string,
    unknown
  >;
  assert.equal(enrichedProfilePage['@type'], 'ProfilePage');
  assert.equal(enrichedProfilePage.inLanguage, 'en');
  assert.equal((enrichedProfilePage.description as string).length, 500);
  const enrichedStore = enrichedMerchantDoc['@graph'][2] as Record<
    string,
    unknown
  >;
  assert.equal(enrichedStore.areaServed, 'VN');
  assert.equal((enrichedStore.description as string).length, 500);
  assert.equal((enrichedStore.review as unknown[]).length, 1);
  assert.deepEqual(
    (enrichedStore.review as Array<Record<string, unknown>>)[0],
    {
      '@type': 'Review',
      author: { '@type': 'Person', name: 'Hung Le' },
      datePublished: '2026-11-12T09:00:00Z',
      reviewRating: {
        '@type': 'Rating',
        ratingValue: 5,
        bestRating: 5,
        worstRating: 1,
      },
      reviewBody: 'Authentic seal and fast shipping.',
    }
  );
  const nullProtoMerchantDoc = buildMerchantDetailJsonLd(
    Object.assign(Object.create(null), enrichedMerchantInput)
  );
  assert.deepEqual(nullProtoMerchantDoc, enrichedMerchantDoc);

  const protoMerchantInput = Object.assign(
    Object.create({
      locale: 'en',
      description: 'Inherited evil description',
      externalUrl: 'https://inherited.example',
      recentReviews: [
        {
          include_in_rating: true,
          verdict: 'authentic',
          author_name: 'Inherited Reviewer',
          rating_star: 5,
          comment: 'Inherited review',
        },
      ],
    }),
    {
      id: 'proto-shop',
      name: 'Proto Shop',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
    }
  ) as Record<string, unknown>;
  Object.defineProperty(protoMerchantInput, 'description', {
    enumerable: true,
    get() {
      throw new Error('boom-desc');
    },
  });
  Object.defineProperty(protoMerchantInput, 'recentReviews', {
    enumerable: true,
    get() {
      throw new Error('boom-reviews');
    },
  });
  const guardedMerchantDoc = buildMerchantDetailJsonLd(
    protoMerchantInput as never
  );
  const guardedProfilePage = guardedMerchantDoc['@graph'][1] as Record<
    string,
    unknown
  >;
  assert.equal(guardedProfilePage['@type'], 'ProfilePage');
  assert.equal(guardedProfilePage.inLanguage, 'vi');
  assert.equal('description' in guardedProfilePage, false);
  const guardedStore = guardedMerchantDoc['@graph'][2] as Record<
    string,
    unknown
  >;
  assert.equal(guardedStore.areaServed, 'VN');
  assert.equal('description' in guardedStore, false);
  assert.equal('sameAs' in guardedStore, false);
  assert.equal('review' in guardedStore, false);

  // Invalid externalUrl, out-of-range ratingStar, or non-positive/non-integer totalReviews are omitted.
  const merchantUnsafeUrlDoc = buildMerchantDetailJsonLd({
    id: 'shop 1/id',
    name: 'Shop Unsafe',
    externalUrl: 'javascript:alert(1)',
    homeLabel: 'Home',
    merchantsLabel: 'Merchants',
    ratingStar: 5.5,
    totalReviews: 10,
  });
  const unsafeStoreNode = merchantUnsafeUrlDoc['@graph'][2] as Record<
    string,
    unknown
  >;
  assert.equal(unsafeStoreNode.url, `${SITE_URL}/merchants/shop%201%2Fid`);
  assert.equal(
    unsafeStoreNode['@id'],
    `${SITE_URL}/merchants/shop%201%2Fid#store`
  );
  assert.equal('sameAs' in unsafeStoreNode, false);
  assert.equal('aggregateRating' in unsafeStoreNode, false);

  for (const [ratingStar, totalReviews] of [
    [Number.NaN, 10],
    [0, 10],
    [-1, 10],
    [5.01, 10],
    [null, 10],
    [4.5, 0],
    [4.5, -5],
    [4.5, 1.5],
    [4.5, null],
  ] as const) {
    const doc = buildMerchantDetailJsonLd({
      id: 'shop-guard',
      name: 'Shop Guard',
      externalUrl: 'http://127.0.0.1:8080',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      ratingStar,
      totalReviews,
    });
    const storeNode = doc['@graph'][2] as Record<string, unknown>;
    assert.equal('sameAs' in storeNode, false);
    assert.equal('aggregateRating' in storeNode, false);
  }

  // buildMerchantDetailJsonLd (#4126): dot-segment and UNSAFE_KEYS IDs safely fall back to /merchants.
  for (const unsafeId of [
    '.',
    '..',
    ' . ',
    ' .. ',
    '\u0000.\u0000',
    '\uD800..\uDC00',
    '__proto__',
    'constructor',
    'prototype',
    '__PROTO__',
    'CONSTRUCTOR',
    'PROTOTYPE',
  ] as const) {
    const idDoc = buildMerchantDetailJsonLd({
      id: unsafeId,
      name: 'Fallback Shop',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
    });
    const pageNode = idDoc['@graph'][1] as Record<string, unknown>;
    const storeNode = idDoc['@graph'][2] as Record<string, unknown>;
    assert.equal(
      pageNode.url,
      `${SITE_URL}/merchants`,
      `unsafe merchant id ${JSON.stringify(unsafeId)} must fall back to /merchants`
    );
    assert.equal(pageNode['@id'], `${SITE_URL}/merchants#webpage`);
    assert.equal(storeNode.url, `${SITE_URL}/merchants`);
    assert.equal(storeNode['@id'], `${SITE_URL}/merchants#store`);
  }

  // buildMerchantDetailJsonLd (#4126): optional #1059 summary ItemList (#listings) across vi/en,
  // deduplication, hostile URL filtering, 15-item cap, and omission when empty (#3166).
  const mixedMerchantListings = [
    {
      name: '  iPhone\u0000 16 Pro Max 256GB  ',
      url: '/smartphones/iphone-16-pro-max-256gb',
    },
    {
      name: 'Duplicate Locale-Prefixed',
      url: 'https://rate.vn/en/smartphones/iphone-16-pro-max-256gb/',
    },
    {
      name: 'Samsung Galaxy S25 Ultra',
      url: 'https://rate.vn/cs/smartphones/samsung-galaxy-s25-ultra/',
    },
    { name: 'External Phish', url: 'https://evil.example/smartphones/x' },
    { name: 'Protocol Relative', url: '//evil.example/smartphones/x' },
    { name: 'Traversal', url: '/smartphones/../admin' },
    { name: 'Single Dot', url: '/smartphones/.' },
    { name: 'Mid Dot', url: '/smartphones/./iphone-16' },
    { name: 'Encoded Dot', url: '/smartphones/%2e' },
    { name: 'Inline DotDot', url: '/smartphones/phone..v2' },
    { name: 'HTML Href', url: '/smartphones/<script>alert(1)</script>' },
    { name: 'Unsafe Key Segment', url: '/smartphones/__proto__' },
    { name: 'Query Href', url: '/smartphones/pixel?utm=1' },
    { name: 'Hash Href', url: '/smartphones/pixel#top' },
    { name: 'Self Link Relative', url: '/merchants/cellphones-flagship' },
    {
      name: 'Self Link Canonical',
      url: 'https://rate.vn/en/merchants/cellphones-flagship/',
    },
    { name: 'Merchants Index Link', url: '/merchants' },
    { name: 'Root Link', url: '/' },
    { name: 'Site Root Link', url: 'https://rate.vn' },
    { name: 'Locale Root Link', url: '/vi' },
    { name: 'Ctrl Char Href', url: '/smartphones/bad\nline' },
    { name: 'Surrogate Href', url: '/smartphones/\uD800' },
    { name: '   ', url: '/smartphones/valid-but-blank-name' },
  ];

  for (const [localeInput, expectedListName] of [
    ['vi', 'Sản phẩm tại CellphoneS Flagship'],
    ['en', 'CellphoneS Flagship listings'],
  ] as const) {
    const withListingsDoc = buildMerchantDetailJsonLd({
      id: 'cellphones-flagship',
      locale: localeInput,
      name: 'CellphoneS Flagship',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      listings: mixedMerchantListings,
    });
    assert.equal(withListingsDoc['@graph'].length, 4);
    for (const node of withListingsDoc['@graph']) {
      assert.equal(
        '@context' in node,
        false,
        'nested @context must not appear in @graph nodes'
      );
    }
    const listNode = withListingsDoc['@graph'][3];
    assert.ok(listNode && listNode['@type'] === 'ItemList');
    assert.equal(listNode['@type'], 'ItemList');
    assert.equal(
      listNode['@id'],
      `${SITE_URL}/merchants/cellphones-flagship#listings`
    );
    assert.equal(listNode.name, expectedListName);
    assert.equal(listNode.numberOfItems, 2);
    assert.deepEqual(listNode.about, {
      '@id': `${SITE_URL}/merchants/cellphones-flagship#store`,
    });
    assert.deepEqual(listNode.isPartOf, {
      '@id': `${SITE_URL}/merchants/cellphones-flagship#webpage`,
    });
    assert.deepEqual(listNode.itemListElement, [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'iPhone 16 Pro Max 256GB',
        url: `${SITE_URL}/smartphones/iphone-16-pro-max-256gb`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Samsung Galaxy S25 Ultra',
        url: `${SITE_URL}/smartphones/samsung-galaxy-s25-ultra`,
      },
    ]);
  }

  // Cap #listings at 15 items and omit completely when 0 valid listings exist (#3166).
  const twentyMerchantListings = Array.from({ length: 20 }, (_, idx) => ({
    name: `Product ${idx + 1}`,
    url: `${SITE_URL}/smartphones/product-${idx + 1}`,
  }));
  const cappedMerchantDoc = buildMerchantDetailJsonLd({
    id: 'capped-shop',
    locale: 'en',
    name: 'Capped Shop',
    homeLabel: 'Home',
    merchantsLabel: 'Merchants',
    listings: twentyMerchantListings,
  });
  assert.equal(cappedMerchantDoc['@graph'].length, 4);
  const cappedListNode = cappedMerchantDoc['@graph'][3];
  assert.ok(cappedListNode && cappedListNode['@type'] === 'ItemList');
  assert.equal(cappedListNode.numberOfItems, 15);
  assert.equal(cappedListNode.itemListElement.length, 15);
  assert.equal(cappedListNode.itemListElement[0]?.position, 1);
  assert.equal(cappedListNode.itemListElement[14]?.position, 15);

  for (const emptyListings of [
    undefined,
    null,
    [],
    [{ name: 'Invalid External', url: 'https://evil.example/item' }],
    [{ name: 'Self Reference', url: '/merchants/empty-shop' }],
  ] as const) {
    const emptyDoc = buildMerchantDetailJsonLd({
      id: 'empty-shop',
      name: 'Empty Shop',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      listings: emptyListings,
    });
    assert.equal(
      emptyDoc['@graph'].length,
      3,
      'must omit ItemList node when 0 valid listings remain (#3166)'
    );
    assert.equal(
      emptyDoc['@graph'].some((n) => n['@type'] === 'ItemList'),
      false
    );
  }

  // The first title that fits wins; otherwise the last is cut at a word (#777).
  assert.equal(fitTitle(['short', 'shorter']), 'short');
  const long = `So sánh ${'A'.repeat(30)} và ${'B'.repeat(30)}: thông số | Rate`;
  assert.equal(
    fitTitle([long, 'Apple Watch Series 11 vs Apple Watch Ultra 2 | Rate']),
    'Apple Watch Series 11 vs Apple Watch Ultra 2 | Rate'
  );
  const cut = fitTitle([
    long,
    'Apple Watch Series 11 46mm GPS 64GB vs Apple Watch Ultra 2 49mm 64GB',
  ]);
  assert.equal(
    cut,
    'Apple Watch Series 11 46mm GPS 64GB vs Apple Watch Ultra 2 49mm…'
  );
  assert.ok(cut.length <= MAX_TITLE_LENGTH);
  // A single word longer than the limit is cut inside it.
  const word = fitTitle(['x'.repeat(80)]);
  assert.equal(word.length, MAX_TITLE_LENGTH);
  assert.ok(word.endsWith('…'));
  // No dangling joiner ("vs", "và", "-", "+", "|", ":") before the ellipsis.
  assert.equal(
    fitTitle([
      'ABCDE Galaxy S25 Ultra 256GB vs Galaxy S25 Ultra 512GB Gold vs X Y',
    ]),
    'ABCDE Galaxy S25 Ultra 256GB vs Galaxy S25 Ultra 512GB Gold…'
  );
  for (const joiner of ['vs', 'và', '-', '+', '|', ':']) {
    const prefix = 'Apple iPhone 17 Pro Max 256GB Titanium Flagship Edition';
    const candidate = `${prefix} ${joiner} Trailing Word`;
    const fitted = fitTitle([candidate], prefix.length + joiner.length + 3);
    assert.equal(fitted, `${prefix}…`);
  }
  const nonJoinerPrefix = 'Apple iPhone 17 Pro Max 256GB vs2';
  assert.equal(
    fitTitle(
      [`${nonJoinerPrefix} Comparison Extra Words`],
      nonJoinerPrefix.length + 5
    ),
    `${nonJoinerPrefix}…`
  );
  // DOS/Rate#2564: ReDoS hardening for dangling-joiner stripping & 50k adversarial inputs.
  const danglingJoinerRe = /(?<!\s)\s+(vs|và|-|\+|\||:)$/u;
  assert.equal('Phone A vs'.replace(danglingJoinerRe, ''), 'Phone A');
  assert.equal('Phone A   và'.replace(danglingJoinerRe, ''), 'Phone A');
  assert.equal('   -'.replace(danglingJoinerRe, ''), '');
  assert.equal('Phone A vs B'.replace(danglingJoinerRe, ''), 'Phone A vs B');
  const adversarialSeoInputs: Array<(count: number) => string> = [
    (count) => ' '.repeat(count),
    (count) => `a${' '.repeat(count)}x`,
    (count) => '-'.repeat(count),
    (count) => '9'.repeat(count),
  ];
  for (const [i, makeInput] of adversarialSeoInputs.entries()) {
    assertLinearTime(
      `SEO helpers on adversarial input ${i}`,
      (count) => {
        const input = makeInput(count);
        return () => {
          danglingJoinerRe.test(input);
          input.replace(danglingJoinerRe, '');
          fitTitle([input], MAX_TITLE_LENGTH);
          fitDescription(input);
        };
      },
      50_000
    );
  }
  // Degenerate input stays sane.
  assert.equal(fitTitle([]), '');
  assert.ok(fitTitle(['abc def ghi jkl'], 0).length <= 1);
  // An emoji is never split into a lone surrogate.
  const emoji = fitTitle(['😀'.repeat(70)]);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji));
  assert.ok(emoji.length <= MAX_TITLE_LENGTH);
  assert.ok(
    fitTitle([
      'iPhone 16 Pro Max 256GB vs Galaxy S25 Ultra 256GB 😀😀😀😀😀😀😀😀😀😀 extra words',
    ]).length <= MAX_TITLE_LENGTH
  );
  // DOS/Rate#3636: fitTitle fallback preserves trailing pack / variant tokens ("1 gói" vs "3 gói")
  // instead of raw left-slice truncation that drops the pack count.
  const damode1Name =
    'Damode DMAXX thức uống bổ sung vitamin năng lượng không đường 1 gói';
  const damode3Name =
    'Damode DMAXX thức uống bổ sung vitamin năng lượng không đường 3 gói';
  for (const limit of [60, MAX_TITLE_LENGTH] as const) {
    const damode1Title = fitTitle(
      [`${damode1Name} | Rate`, damode1Name],
      limit,
      'vi'
    );
    const damode3Title = fitTitle(
      [`${damode3Name} | Rate`, damode3Name],
      limit,
      'vi'
    );
    assert.notEqual(
      damode1Title,
      damode3Title,
      `Damode 1 gói vs 3 gói must remain distinct at limit=${limit}`
    );
    assert.ok(
      damode1Title.endsWith('… 1 gói') && damode1Title.length <= limit,
      damode1Title
    );
    assert.ok(
      damode3Title.endsWith('… 3 gói') && damode3Title.length <= limit,
      damode3Title
    );
  }
  const singleCandidateBrand1 = fitTitle([`${damode1Name} | Rate`], 60, 'vi');
  const singleCandidateBrand3 = fitTitle([`${damode3Name} | Rate`], 60, 'vi');
  assert.notEqual(singleCandidateBrand1, singleCandidateBrand3);
  assert.ok(
    singleCandidateBrand1.endsWith('… 1 gói') &&
      singleCandidateBrand1.length <= 60,
    singleCandidateBrand1
  );
  assert.ok(
    singleCandidateBrand3.endsWith('… 3 gói') &&
      singleCandidateBrand3.length <= 60,
    singleCandidateBrand3
  );

  // Descriptions built from long names are cut at a word under 160 (#793).
  const longDesc = `So sánh giá ${'Galaxy Z Fold7 Ultra '.repeat(8)}từ 5 gian hàng trên Rate.`;
  const fittedDesc = fitDescription(longDesc);
  assert.ok(fittedDesc.length <= MAX_DESCRIPTION_LENGTH);
  assert.ok(fittedDesc.endsWith('…'));
  assert.equal(fitDescription('Ngắn gọn.'), 'Ngắn gọn.');

  // DOS/Rate#848: absoluteUrl protocol-relative/credential/invalid guards, fitTitle NaN/control chars, CSV & merchant-directory bounds
  assert.equal(absoluteUrl('//evil.example.com/phish'), SITE_URL);
  assert.equal(absoluteUrl('/\\evil.example.com/phish'), SITE_URL);
  assert.equal(
    absoluteUrl('https://user:pass@cdn.example.com/a.jpg'),
    SITE_URL
  );
  assert.equal(absoluteUrl('javascript:alert(1)'), SITE_URL);
  assert.equal(absoluteUrl('http://[invalid-url'), SITE_URL);
  assert.equal(
    fitTitle(['  iPhone 16\u0000\r\nPro   Max  '], Number.NaN),
    'iPhone 16 Pro Max'
  );

  assert.equal(
    escapeCsvCell('\u0000=cmd|"/c calc"!A0'),
    `"'=cmd|""/c calc""!A0"`
  );
  assert.equal(escapeCsvCell('\u000b+SUM(A1:A2)'), "'+SUM(A1:A2)");
  assert.equal(escapeCsvCell('-15.4%'), '-15.4%');
  assert.equal(escapeCsvCell('x'.repeat(12_000)).length, 10_000);
  const csvOut = buildSafeCsvContent(['col1', 'col2'], [['\u0000=1+1', 42]]);
  assert.ok(csvOut.includes("'=1+1,42"));

  const params848 = new URLSearchParams(
    'q=  Apple\u0000\r\nStore  &platform=bad<script>plat'
  );
  const parsedFilters848 = parseMerchantDirectoryFilters((k) =>
    params848.get(k)
  );
  assert.equal(parsedFilters848.query, 'Apple Store');
  assert.equal(parsedFilters848.platform, 'all');
  const paged848 = pageMerchantDirectory([], parsedFilters848, -10, 999_999);
  assert.equal(paged848.offset, 0);

  // DOS/Rate#1865: Dynamic OpenGraph truth cards, strict anti-phishing query
  // validation, metadata wiring, and 100% offline PNG rendering (vi/en).
  assert.equal(normalizeOgLocale('EN'), 'en');
  assert.equal(normalizeOgLocale(' cs\u0000 '), 'vi');
  assert.equal(normalizeOgLocale('__proto__'), 'vi');
  assert.equal(normalizeOgLocale(null), 'vi');

  assert.equal(isValidOgSlug('apple-iphone-17-pro-256gb'), true);
  assert.equal(isValidOgSlug('xiaomi.15.ultra'), true);
  assert.equal(isValidOgSlug('_undotted_catalog_slug'), true);
  assert.equal(isValidOgSlug('_dotted.slug'), false);
  assert.equal(isValidOgSlug('../etc/passwd'), false);
  assert.equal(isValidOgSlug('__proto__'), false);
  assert.equal(isValidOgSlug('tostring'), false);
  assert.equal(isValidOgSlug('hasownproperty'), false);
  assert.equal(isValidOgSlug('na'), false);
  assert.equal(isValidOgSlug('000'), false);
  assert.equal(isValidOgSlug('slug.'), false);
  assert.equal(isValidOgSlug('slug with space'), false);

  assert.deepEqual(
    parseOgVersusPair('iphone-17-pro-vs-samsung-galaxy-s26-ultra'),
    ['iphone-17-pro', 'samsung-galaxy-s26-ultra']
  );
  assert.equal(parseOgVersusPair('_leading-vs-samsung-galaxy-s26'), null);
  assert.equal(parseOgVersusPair('iphone-17-pro-vs-iphone-17-pro'), null);
  assert.equal(parseOgVersusPair('only-one-slug'), null);

  assert.equal(
    buildOgTruthCardPath({
      type: 'product',
      slug: 'apple-iphone-17-pro-256gb',
      locale: 'vi',
    }),
    '/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&locale=vi'
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'product',
      slug: 'apple-iphone-17-pro-256gb',
      locale: 'en',
      format: 'social',
      download: true,
    }),
    '/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&locale=en&format=social&download=1'
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'versus',
      versus: 'apple-iphone-17-pro-vs-samsung-galaxy-s26-ultra',
      locale: 'en',
    }),
    '/api/v1/rate/og?type=versus&versus=apple-iphone-17-pro-vs-samsung-galaxy-s26-ultra&locale=en'
  );
  assert.equal(
    buildOgTruthCardPath({ type: 'deals', locale: 'vi' }),
    '/api/v1/rate/og?type=deals&locale=vi'
  );
  assert.equal(
    buildOgTruthCardPath({ type: 'product', slug: '../bad' }),
    SHARE_IMAGE.url
  );

  const ogImgMeta = buildOgTruthCardImage({
    type: 'product',
    slug: 'apple-iphone-17-pro-256gb',
    locale: 'vi',
    alt: 'iPhone 17 Pro 256GB',
  });
  assert.equal(
    ogImgMeta.url,
    'https://rate.vn/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&locale=vi'
  );
  assert.equal(ogImgMeta.width, OG_TRUTH_CARD_WIDTH);
  assert.equal(ogImgMeta.height, OG_TRUTH_CARD_HEIGHT);
  const twitterMeta = defaultTwitterCard(ogImgMeta);
  assert.equal(twitterMeta.card, 'summary_large_image');
  assert.equal(twitterMeta.site, '@rate_vn');
  assert.deepEqual(twitterMeta.images, [ogImgMeta]);

  // Anti-phishing / anti-DoS query parser rejects untrusted text & cache-busting params
  assert.equal(
    parseOgTruthCardQuery(
      new URLSearchParams('type=product&slug=iphone-17&title=Fake+1000d')
    ),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(
      new URLSearchParams('type=product&slug=iphone-17&price=1000')
    ),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&bust=123')),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=product&slug=a&slug=b')),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&locale=fr')),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&format=9999x9999')),
    null
  );
  assert.equal(parseOgTruthCardQuery(new URLSearchParams('type=DeAlS')), null);
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&locale=')),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&locale=%20vi')),
    null
  );
  assert.equal(
    parseOgTruthCardQuery(new URLSearchParams('type=deals&locale=vi%00')),
    null
  );
  assert.deepEqual(
    parseOgTruthCardQuery(
      new URLSearchParams(
        'type=product&slug=apple-iphone-17-pro&variant=512gb&locale=vi&format=social&download=1'
      )
    ),
    {
      type: 'product',
      slug: 'apple-iphone-17-pro',
      variant: '512gb',
      locale: 'vi',
      format: 'social',
      download: true,
    }
  );
  assert.equal(
    parseOgTruthCardQuery(
      new URLSearchParams('type=deals'),
      `?${'a'.repeat(600)}`
    ),
    null
  );

  // 8D.2: Combo OG Truth Card query cap (512 preserved for non-combo, 800 for type=combo) & finite allowlist
  assert.deepEqual(
    [...OG_COMBO_SHIPPING_PRESETS],
    [0, 15_000, 20_000, 25_000, 30_000, 40_000, 50_000, 100_000]
  );
  assert.equal(isOgComboShippingPreset(30_000), true);
  assert.equal(isOgComboShippingPreset(12_345), false);
  assert.equal(isOgComboMinTrust(80), true);
  assert.equal(isOgComboMinTrust(81), false);
  assert.equal(isOgComboMaxStores(3), true);
  assert.equal(isOgComboMaxStores(6), false);

  assert.equal(
    buildOgTruthCardPath({
      type: 'combo',
      items: ['apple-iphone-17-pro-256gb', 'apple-airpods-pro-2-usb-c'],
      officialOnly: true,
      minTrust: 85,
      maxStores: 2,
      shippingVnd: 30_000,
      locale: 'vi',
      format: 'social',
      download: true,
    }),
    '/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb%2Capple-airpods-pro-2-usb-c&officialOnly=1&minTrust=85&maxStores=2&shippingVnd=30000&locale=vi&format=social&download=1'
  );
  // Fail-closed buildOgTruthCardPath on invalid combo inputs
  assert.equal(
    buildOgTruthCardPath({ type: 'combo', items: ['only-one'] }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'combo',
      items: ['s1', 's2', 's3', 's4', 's5', 's6'],
    }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({ type: 'combo', items: ['a', 'A'] }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({ type: 'combo', items: ['../bad', 'iphone-17'] }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'combo',
      items: ['iphone-17', 'airpods-pro-2'],
      minTrust: 81,
    }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'combo',
      items: ['iphone-17', 'airpods-pro-2'],
      maxStores: 6,
    }),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildOgTruthCardPath({
      type: 'combo',
      items: ['iphone-17', 'airpods-pro-2'],
      shippingVnd: 12_345,
    }),
    SHARE_IMAGE.url
  );

  // Valid combo query with explicit params and defaults
  assert.deepEqual(
    parseOgTruthCardQuery(
      new URLSearchParams('type=combo&items=iphone-17,airpods-pro-2')
    ),
    {
      type: 'combo',
      items: ['iphone-17', 'airpods-pro-2'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 0,
      locale: 'vi',
      format: 'og',
      download: false,
    }
  );
  assert.deepEqual(
    parseOgTruthCardQuery(
      new URLSearchParams(
        'type=combo&items=iphone-17%2Cairpods-pro-2&officialOnly=1&minTrust=95&maxStores=4&shippingVnd=50000&locale=en&format=social&download=1'
      )
    ),
    {
      type: 'combo',
      items: ['iphone-17', 'airpods-pro-2'],
      officialOnly: true,
      minTrust: 95,
      maxStores: 4,
      shippingVnd: 50_000,
      locale: 'en',
      format: 'social',
      download: true,
    }
  );

  // Query length boundary: 512 strict for product/versus/deals, 800 strictly for combo
  const fiveMaxSlugs = [1, 2, 3, 4, 5].map((n) => `p${n}-${'x'.repeat(117)}`);
  const maxComboPath = buildOgTruthCardPath({
    type: 'combo',
    items: fiveMaxSlugs,
    officialOnly: true,
    minTrust: 100,
    maxStores: 5,
    shippingVnd: 100_000,
    locale: 'vi',
    format: 'social',
    download: true,
  });
  const maxComboSearch = maxComboPath.slice(maxComboPath.indexOf('?'));
  assert.ok(
    maxComboSearch.length > 512 && maxComboSearch.length <= 800,
    `5 max-length slugs query (${maxComboSearch.length} chars) must sit in (512, 800]`
  );
  assert.ok(
    parseOgTruthCardQuery(
      new URLSearchParams(maxComboSearch),
      maxComboSearch
    ) !== null,
    'type=combo must accept valid queries up to 800 chars'
  );
  assert.equal(
    parseOgTruthCardQuery(
      new URLSearchParams('type=combo&items=a,b'),
      `?${'a'.repeat(800)}`
    ),
    null,
    'type=combo must reject queries exceeding 800 chars'
  );
  for (const nonComboSearch of [
    'type=product&slug=iphone-17',
    'type=business&slug=cellphones-com-vn',
    'type=versus&versus=iphone-17-vs-galaxy-s26',
    'type=deals',
  ]) {
    assert.equal(
      parseOgTruthCardQuery(
        new URLSearchParams(nonComboSearch),
        `?${'a'.repeat(512)}`
      ),
      null,
      `${nonComboSearch} must keep strict 512-char query cap`
    );
  }

  // Finite allowlist rejections for type=combo (mapping to HTTP 400)
  for (const badComboQuery of [
    'type=combo',
    'type=combo&items=only-one',
    'type=combo&items=s1,s2,s3,s4,s5,s6',
    'type=combo&items=iphone-17,IPHONE-17',
    'type=combo&items=iphone-17,,airpods-pro-2',
    'type=combo&items=-bad,airpods-pro-2',
    'type=combo&items=_bad,airpods-pro-2',
    'type=combo&items=iphone-17,__proto__',
    'type=combo&items=iphone-17,airpods-pro-2&officialOnly=true',
    'type=combo&items=iphone-17,airpods-pro-2&officialOnly=2',
    'type=combo&items=iphone-17,airpods-pro-2&minTrust=81',
    'type=combo&items=iphone-17,airpods-pro-2&minTrust=080',
    'type=combo&items=iphone-17,airpods-pro-2&minTrust=105',
    'type=combo&items=iphone-17,airpods-pro-2&minTrust=-5',
    'type=combo&items=iphone-17,airpods-pro-2&maxStores=0',
    'type=combo&items=iphone-17,airpods-pro-2&maxStores=6',
    'type=combo&items=iphone-17,airpods-pro-2&shippingVnd=12345',
    'type=combo&items=iphone-17,airpods-pro-2&shippingVnd=030000',
    'type=combo&items=iphone-17,airpods-pro-2&shippingVnd=10000',
    'type=combo&items=iphone-17,airpods-pro-2&shippingVnd=200000',
    'type=combo&items=iphone-17,airpods-pro-2&bust=1',
  ]) {
    assert.equal(
      parseOgTruthCardQuery(new URLSearchParams(badComboQuery)),
      null,
      `Expected null (HTTP 400) for ${badComboQuery}`
    );
  }

  // Verify metadata wiring on product detail, compare/[versus], deals, and business profile pages
  for (const relPage of [
    '../../app/[locale]/smartphones/[slug]/page.tsx',
    '../../app/[locale]/compare/[versus]/page.tsx',
    '../../app/[locale]/deals/page.tsx',
  ]) {
    const pageSrc = readFileSync(new URL(relPage, import.meta.url), 'utf8');
    assert.ok(
      pageSrc.includes('buildOgTruthCardImage(') &&
        pageSrc.includes('defaultTwitterCard('),
      `${relPage} must wire buildOgTruthCardImage and defaultTwitterCard`
    );
  }

  // DOS/Rate#3707: Business Directory profile OG truth card path & metadata wiring
  assert.equal(
    buildBusinessOgTruthCardPath('cellphones-com-vn'),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=vi'
  );
  assert.equal(
    buildBusinessOgTruthCardPath('CellphoneS-Com-Vn', 'en'),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
  );
  assert.equal(
    buildBusinessOgTruthCardPath('cellphones-com-vn', {
      locale: 'en',
      format: 'social',
      download: true,
    }),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en&format=social&download=1'
  );
  for (const badBizSlug of [
    '',
    '../bad',
    'cellphones.com.vn',
    '__proto__',
    'constructor',
    '0000',
    'bad\uD800slug',
  ]) {
    assert.equal(
      buildBusinessOgTruthCardPath(badBizSlug, 'vi'),
      SHARE_IMAGE.url,
      `buildBusinessOgTruthCardPath must fail closed for ${JSON.stringify(badBizSlug)}`
    );
  }
  const { proxy: revokedBizOpts, revoke: revokeBizOpts } = Proxy.revocable(
    { locale: 'en' },
    {}
  );
  revokeBizOpts();
  for (const badOpts of [
    new Date(),
    ['en'],
    revokedBizOpts,
    123,
  ] as unknown[]) {
    assert.equal(
      buildBusinessOgTruthCardPath(
        'cellphones-com-vn',
        badOpts as unknown as Parameters<typeof buildBusinessOgTruthCardPath>[1]
      ),
      SHARE_IMAGE.url,
      'buildBusinessOgTruthCardPath must fail closed on non-plain or revoked options'
    );
  }
  const throwingBizOpts = Object.defineProperty({ locale: 'en' }, 'format', {
    enumerable: true,
    get() {
      throw new Error('throwing format getter');
    },
  });
  assert.equal(
    buildBusinessOgTruthCardPath(
      'cellphones-com-vn',
      throwingBizOpts as unknown as Parameters<
        typeof buildBusinessOgTruthCardPath
      >[1]
    ),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en',
    'buildBusinessOgTruthCardPath must ignore throwing option getters safely'
  );
  const businessPageSrc = readFileSync(
    new URL('../../app/[locale]/businesses/[slug]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    businessPageSrc.includes('buildBusinessOgTruthCardPath(') &&
      businessPageSrc.includes('defaultTwitterCard(') &&
      businessPageSrc.includes('images: [ogImage]'),
    'businesses/[slug]/page.tsx must wire buildBusinessOgTruthCardPath into openGraph.images and twitter'
  );

  // DOS/Rate#2255: the watchlist is a personal list that a crawler sees empty: noindex, but
  // followable, and not in the sitemap (sitemap-lastmod.test.ts checks the sitemap itself).
  const watchlistSrc = readFileSync(
    new URL('../../app/[locale]/watchlist/page.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    watchlistSrc,
    /robots:\s*\{\s*index:\s*false,\s*follow:\s*true\s*\}/,
    'watchlist metadata must be noindex, follow'
  );
  const sitemapSrc = readFileSync(
    new URL('../../app/sitemap.ts', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(
    sitemapSrc,
    /path:\s*'\/watchlist'/,
    'the sitemap must not list /watchlist'
  );

  // DOS/Rate#2254: og:url is the page's canonical on every page that has a canonical.
  assert.deepEqual(pageOpenGraph('en', 'https://rate.vn/cafes'), {
    ...defaultOpenGraph('en'),
    url: 'https://rate.vn/cafes',
  });
  assert.equal(pageOpenGraph('xx', 'https://rate.vn/').locale, 'vi_VN');
  const localeDir = new URL('../../app/[locale]/', import.meta.url);
  const pageFiles = [
    new URL('page.tsx', localeDir),
    ...readdirSync(localeDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => new URL(`${entry.name}/page.tsx`, localeDir)),
  ].filter((url) => {
    try {
      readFileSync(url);
      return true;
    } catch {
      return false;
    }
  });
  // The watchlist is noindex (DOS/Rate#2255), so it has no use for an og:url.
  const withCanonical = pageFiles.filter(
    (url) =>
      !url.pathname.endsWith('/watchlist/page.tsx') &&
      /canonical:/.test(readFileSync(url, 'utf8'))
  );
  assert.ok(
    withCanonical.length > 40,
    'the guard sees the pages with a canonical'
  );
  const extractCatalogPaginatedArg = (src: string): string | null => {
    const marker = 'catalogPaginatedMetadata({';
    const start = src.indexOf(marker);
    if (start < 0) return null;
    let depth = 0;
    for (let i = start + marker.length - 1; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start + marker.length - 1, i + 1);
      }
    }
    return null;
  };
  const missingOgUrl = withCanonical.filter((url) => {
    const src = readFileSync(url, 'utf8');
    // Either the helper, catalogPaginatedMetadata with canonicalUrl, or an openGraph block of its own that names a url.
    const paginatedArg = extractCatalogPaginatedArg(src);
    const usesCatalogPaginatedOg =
      paginatedArg !== null &&
      /\bcanonicalUrl\b/.test(paginatedArg) &&
      /openGraph:\s*paginatedMeta\.openGraph/.test(src);
    return !(
      /pageOpenGraph\(/.test(src) ||
      usesCatalogPaginatedOg ||
      /openGraph:\s*\{[^}]*\burl:/s.test(src)
    );
  });
  assert.deepEqual(
    missingOgUrl.map((url) => url.pathname.split('/[locale]/')[1]),
    [],
    'every page with a canonical sets og:url (use pageOpenGraph)'
  );

  const escaped = serializeJsonLd({
    t: `</script><b>&${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}`,
  });
  assert.doesNotMatch(escaped, /[<>&]/);
  assert.ok(!escaped.includes(String.fromCharCode(0x2028)));
  assert.ok(!escaped.includes(String.fromCharCode(0x2029)));
  assert.equal(
    JSON.parse(escaped).t,
    `</script><b>&${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}`,
    'escaping keeps the data'
  );

  // DOS/Rate#2254: the category ItemList states the size of the whole category, and only
  // while no filter narrows it; the static pages carry JSON-LD.
  const categoryPageSrc = readFileSync(
    new URL('../../app/[locale]/smartphones/page.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    categoryPageSrc,
    /activeChips\.length === 0 && !q && facets\.totalUnfiltered > 0\s*\?\s*\{ numberOfItems: facets\.totalUnfiltered \}/,
    'the category ItemList carries numberOfItems'
  );
  for (const [page, marker] of [
    ['about-us', 'type="AboutPage"'],
    ['contact-us', 'type="ContactPage"'],
    ['privacy-policy', 'type="WebPage"'],
    ['developers', 'developersWebApiJsonLd('],
    ['merchants', "'@type': 'CollectionPage'"],
    ['deals', "'@type': 'CollectionPage'"],
    ['requests', 'type="CollectionPage"'],
    ['inspect', 'type="WebPage"'],
    ['compare', "'@type': 'CollectionPage'"],
    ['leaderboard', "'@type': 'CollectionPage'"],
    ['faq', "type: 'FAQPage'"],
  ] as const) {
    const src = readFileSync(
      new URL(`../../app/[locale]/${page}/page.tsx`, import.meta.url),
      'utf8'
    );
    assert.ok(src.includes(marker), `${page} must emit ${marker} JSON-LD`);
  }

  const faqLd = staticPageJsonLd({
    type: 'FAQPage',
    path: '/faq',
    name: 'Hỏi đáp',
    description: 'Câu hỏi thường gặp',
    locale: 'vi',
    faq: [
      { question: 'Rate là gì?', answer: 'Một trang so sánh giá.' },
      { question: '  ', answer: 'bỏ' },
      { question: 'Có miễn phí không?', answer: '' },
      { question: 'Dữ liệu từ đâu?', answer: 'Từ các cửa hàng.' },
    ],
  });
  assert.equal(faqLd['@type'], 'FAQPage');
  assert.equal(faqLd.url, 'https://rate.vn/faq');
  assert.equal(faqLd['@id'], 'https://rate.vn/faq#webpage');
  assert.deepEqual(faqLd.isPartOf, {
    '@type': 'WebSite',
    '@id': 'https://rate.vn/#website',
    name: 'Rate',
    url: 'https://rate.vn',
  });
  assert.deepEqual(faqLd.publisher, {
    '@type': 'Organization',
    '@id': 'https://rate.vn/#organization',
    name: 'Rate',
    url: 'https://rate.vn',
  });
  assert.deepEqual(
    (faqLd as { mainEntity: unknown }).mainEntity,
    [
      {
        '@type': 'Question',
        name: 'Rate là gì?',
        acceptedAnswer: { '@type': 'Answer', text: 'Một trang so sánh giá.' },
      },
      {
        '@type': 'Question',
        name: 'Dữ liệu từ đâu?',
        acceptedAnswer: { '@type': 'Answer', text: 'Từ các cửa hàng.' },
      },
    ],
    'an entry without a question or an answer is left out'
  );
  // A FAQPage with no usable question is a plain WebPage; other types carry no mainEntity.
  const emptyFaq = staticPageJsonLd({
    type: 'FAQPage',
    path: '/faq',
    name: 'x',
    description: 'y',
    locale: 'en',
    faq: [{ question: '', answer: '' }],
  });
  assert.equal(emptyFaq['@type'], 'WebPage');
  assert.equal('mainEntity' in emptyFaq, false);
  const aboutLd = staticPageJsonLd({
    type: 'AboutPage',
    path: '/about-us',
    name: 'About\u0000 us',
    description: 'a\n  b',
    locale: 'en',
  });
  assert.equal(aboutLd['@type'], 'AboutPage');
  assert.equal(aboutLd.name, 'About us');
  assert.equal(aboutLd.description, 'a b');
  assert.equal(aboutLd.inLanguage, 'en');
  assert.equal(
    staticPageJsonLd({
      ...{ type: 'WebPage', path: '/x', name: 'n', description: 'd' },
      locale: 'cs',
    }).inLanguage,
    'vi'
  );

  // DOS/Rate#2094: Service detail pages emit @type: 'Service' JSON-LD (without retail sku)
  // before Product / ProductGroup fallback.
  const detailPageSrc = readFileSync(
    new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
    'utf8'
  );
  const serviceJsonLdMatch = detailPageSrc.match(
    /isServiceEntity\s*\?\s*\{([\s\S]*?)\}\s*:\s*\(itemGroupNode/
  );
  assert.ok(
    serviceJsonLdMatch,
    'smartphones/[slug]/page.tsx must branch on isServiceEntity before itemGroupNode/Product JSON-LD'
  );
  assert.ok(
    serviceJsonLdMatch[1]!.includes("'@type': 'Service'"),
    'Service JSON-LD branch must emit @type: Service'
  );
  assert.equal(
    serviceJsonLdMatch[1]!.includes('sku:'),
    false,
    'Service JSON-LD branch must not emit retail product sku'
  );
  assert.ok(
    serviceJsonLdMatch[1]!.includes(
      "availability: 'https://schema.org/InStock'"
    ),
    'Service JSON-LD AggregateOffer must emit InStock availability when sellerCount > 0'
  );
  assert.equal(
    serviceJsonLdMatch[1]!.includes('positiveNotes'),
    false,
    'Service JSON-LD branch must not emit top-level positiveNotes (#4939)'
  );
  assert.equal(
    serviceJsonLdMatch[1]!.includes('negativeNotes'),
    false,
    'Service JSON-LD branch must not emit top-level negativeNotes (#4939)'
  );
  assert.ok(
    serviceJsonLdMatch[1]!.includes('review: jsonLdReviews'),
    'Service JSON-LD branch must attach verified review nodes'
  );
  assert.equal(
    /const\s+pointsSelection\s*=\s*!isNonRetailEntity/.test(detailPageSrc),
    false,
    'pointsSelection must not be gated off for Place, Organization, or Service entities (#2989)'
  );
  assert.equal(
    /const\s+jsonLdReviews\s*=\s*!isNonRetailEntity/.test(detailPageSrc),
    false,
    'jsonLdReviews must not be gated off for Place, Organization, or Service entities (#2989)'
  );
  const placeJsonLdCall = detailPageSrc.match(
    /buildPlaceStructuredData\(\{([\s\S]*?)\n\s*\}\)\s*\n\s*:\s*isOrganization/
  );
  assert.ok(
    placeJsonLdCall,
    'smartphones/[slug]/page.tsx must call buildPlaceStructuredData'
  );
  assert.equal(
    placeJsonLdCall[1]!.includes('positiveNotes'),
    false,
    'Place/LocalBusiness JSON-LD must not emit top-level positiveNotes (#4939)'
  );
  assert.equal(
    placeJsonLdCall[1]!.includes('negativeNotes'),
    false,
    'Place/LocalBusiness JSON-LD must not emit top-level negativeNotes (#4939)'
  );
  assert.match(placeJsonLdCall[1]!, /review:\s*jsonLdReviews/);

  const orgJsonLdCall = detailPageSrc.match(
    /buildOrganizationStructuredData\(\{([\s\S]*?)\n\s*\}\);/
  );
  assert.ok(
    orgJsonLdCall,
    'smartphones/[slug]/page.tsx must call buildOrganizationStructuredData'
  );
  assert.equal(
    orgJsonLdCall[1]!.includes('positiveNotes'),
    false,
    'Organization/BankOrCreditUnion JSON-LD must not emit top-level positiveNotes (#4939)'
  );
  assert.equal(
    orgJsonLdCall[1]!.includes('negativeNotes'),
    false,
    'Organization/BankOrCreditUnion JSON-LD must not emit top-level negativeNotes (#4939)'
  );
  assert.match(orgJsonLdCall[1]!, /review:\s*jsonLdReviews/);

  const productGroupCall = detailPageSrc.match(
    /buildItemProductGroupNode\(\{([\s\S]*?)\n\s*\}\),\s*\n\s*itemRelations/
  );
  assert.ok(
    productGroupCall,
    'smartphones/[slug]/page.tsx must call buildItemProductGroupNode'
  );
  assert.match(productGroupCall[1]!, /category:\s*cleanCategoryLabel/);
  assert.match(
    productGroupCall[1]!,
    /priceValidUntil:[\s\S]*?offerPriceValidUntil/
  );
  assert.match(productGroupCall[1]!, /positiveNotes/);
  assert.match(productGroupCall[1]!, /negativeNotes/);

  assert.match(
    detailPageSrc,
    /'@type':\s*'Product'[\s\S]*?category:\s*cleanCategoryLabel[\s\S]*?priceValidUntil:\s*offerPriceValidUntil[\s\S]*?positiveNotes[\s\S]*?negativeNotes/
  );

  // DOS/Rate#4952: buildProductDetailJsonLd defensively strips top-level
  // positiveNotes/negativeNotes on non-Product/ProductGroup entity nodes while
  // preserving nested review notes and Product/ProductGroup top-level notes.
  const samplePositiveNotes = buildProductNotesItemList(['Fast checkout']);
  const sampleNegativeNotes = buildProductNotesItemList(['Busy weekends']);
  const sampleReviewWithNotes = [
    {
      '@type': 'Review',
      author: { '@type': 'Person', name: 'Verified Reviewer' },
      reviewRating: {
        '@type': 'Rating',
        ratingValue: 4.5,
        bestRating: 5,
        worstRating: 1,
      },
      reviewBody: 'Solid experience overall.',
      positiveNotes: samplePositiveNotes,
      negativeNotes: sampleNegativeNotes,
    },
  ];
  for (const nonProductType of [
    'LocalBusiness',
    'Organization',
    'BankOrCreditUnion',
    'Service',
  ] as const) {
    const nonProductGraph = buildProductDetailJsonLd({
      canonicalUrl: `https://rate.vn/services/test-${nonProductType.toLowerCase()}`,
      locale: 'en',
      name: `Test ${nonProductType}`,
      entityNode: {
        '@type': nonProductType,
        name: `Test ${nonProductType}`,
        url: `https://rate.vn/services/test-${nonProductType.toLowerCase()}`,
        positiveNotes: samplePositiveNotes,
        negativeNotes: sampleNegativeNotes,
        review: sampleReviewWithNotes,
      },
    });
    const nonProductEntity = nonProductGraph['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === nonProductType
    ) as Record<string, unknown>;
    assert.ok(nonProductEntity, `expected ${nonProductType} entity node`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(nonProductEntity, 'positiveNotes'),
      false,
      `${nonProductType} must strip top-level positiveNotes (#4952)`
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(nonProductEntity, 'negativeNotes'),
      false,
      `${nonProductType} must strip top-level negativeNotes (#4952)`
    );
    const preservedReviews = nonProductEntity.review as Array<
      Record<string, unknown>
    >;
    assert.equal(preservedReviews.length, 1);
    assert.deepEqual(preservedReviews[0]!.positiveNotes, samplePositiveNotes);
    assert.deepEqual(preservedReviews[0]!.negativeNotes, sampleNegativeNotes);
  }

  // Product and ProductGroup (including variantless ProductGroup downgraded to Product)
  // retain top-level positiveNotes and negativeNotes.
  for (const retailEntity of [
    {
      '@type': 'Product',
      expectedType: 'Product',
      name: 'Test Retail Product',
      positiveNotes: samplePositiveNotes,
      negativeNotes: sampleNegativeNotes,
    },
    {
      '@type': 'ProductGroup',
      expectedType: 'ProductGroup',
      name: 'Test Retail Group',
      hasVariant: [
        {
          '@type': 'Product',
          name: 'Test Retail Group 256GB',
          url: 'https://rate.vn/smartphones/test-retail-group-256gb',
        },
      ],
      positiveNotes: samplePositiveNotes,
      negativeNotes: sampleNegativeNotes,
    },
    {
      '@type': 'ProductGroup',
      expectedType: 'Product',
      name: 'Variantless Group Downgraded To Product',
      hasVariant: [],
      positiveNotes: samplePositiveNotes,
      negativeNotes: sampleNegativeNotes,
    },
  ]) {
    const { expectedType, ...entityNodeInput } = retailEntity;
    const retailGraph = buildProductDetailJsonLd({
      canonicalUrl: 'https://rate.vn/smartphones/test-retail',
      locale: 'en',
      name: retailEntity.name,
      entityNode: entityNodeInput,
    });
    const retailNode = retailGraph['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === expectedType
    ) as Record<string, unknown>;
    assert.ok(retailNode, `expected ${expectedType} entity node`);
    assert.deepEqual(retailNode.positiveNotes, samplePositiveNotes);
    assert.deepEqual(retailNode.negativeNotes, sampleNegativeNotes);
  }
  // DOS/Rate#3870: buyer-primary precedence with strict 5-star expert JSON-LD fallback.
  assert.match(
    detailPageSrc,
    /const\s+hasBuyerAggregateRating\s*=\s*displayUserRating\s*>\s*0\s*&&\s*authenticCount\s*>\s*0/
  );
  assert.match(
    detailPageSrc,
    /const\s+expertJsonLdSummaryFallback\s*=\s*externalExpertCitations\.length\s*>\s*0\s*\|\|\s*expertScoreOrigin\s*===\s*'external_expert'/
  );
  assert.match(
    detailPageSrc,
    /buildExpertReviewJsonLdNodes\(\s*externalExpertCitations,\s*expertJsonLdSummaryFallback,\s*externalExpertRating10,\s*3\s*\)/
  );
  assert.match(
    detailPageSrc,
    /buildExpertAggregateRatingJsonLd\(\s*externalExpertRating10,\s*expertJsonLdReviewCount\s*\)/
  );
  assert.match(
    detailPageSrc,
    /buildPlaceStructuredData\(\{[\s\S]*?ratingValue:\s*entityJsonLdRatingValue,[\s\S]*?ratingCount:\s*entityJsonLdRatingCount/
  );
  assert.match(
    detailPageSrc,
    /buildOrganizationStructuredData\(\{[\s\S]*?ratingValue:\s*entityJsonLdRatingValue,[\s\S]*?ratingCount:\s*entityJsonLdRatingCount/
  );

  // DOS/Rate#2695: Hub breadcrumbs, WebAPI JSON-LD, and summary ItemList helpers.
  assert.equal(buildBreadcrumbListNode([]), undefined);
  assert.equal(
    buildBreadcrumbListNode([
      { name: '   ', item: 'https://rate.vn' },
      { name: 'Offsite', item: 'https://evil.example.com/deals' },
      { name: 'Insecure', item: 'http://rate.vn/deals' },
      { name: 'Relative', item: '/deals' },
      { name: 'Traversal', item: 'https://rate.vn/deals/../secret' },
      { name: 'Port', item: 'https://rate.vn:8443/deals' },
      { name: 'Userinfo', item: 'https://user@rate.vn/deals' },
    ]),
    undefined
  );
  assert.deepEqual(
    buildBreadcrumbListNode([
      { name: 'Invalid skipped', item: 'https://evil.example.com' },
      { name: '  Trang\u0000 chủ  ', item: 'https://rate.vn' },
      { name: '  Deals  ', item: ' https://rate.vn/deals ' },
    ]),
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Trang chủ',
          item: 'https://rate.vn',
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Deals',
          item: 'https://rate.vn/deals',
        },
      ],
    }
  );

  // DOS/Rate#4624: buildBreadcrumbListNode with canonicalUrl emits @id: "<canonical>#breadcrumb"
  // and staticPageJsonLd links breadcrumbId cleanly while rejecting hostile URLs.
  const linkedCrumb = buildBreadcrumbListNode(
    [
      { name: 'Home', item: 'https://rate.vn' },
      { name: 'Deals', item: 'https://rate.vn/deals' },
    ],
    'https://rate.vn/deals'
  );
  assert.equal(linkedCrumb?.['@id'], 'https://rate.vn/deals#breadcrumb');
  const relativeLinkedCrumb = buildBreadcrumbListNode(
    [
      { name: 'Home', item: 'https://rate.vn' },
      { name: 'FAQ', item: 'https://rate.vn/faq' },
    ],
    '/faq'
  );
  assert.equal(relativeLinkedCrumb?.['@id'], 'https://rate.vn/faq#breadcrumb');
  const hostileLinkedCrumb = buildBreadcrumbListNode(
    [{ name: 'Home', item: 'https://rate.vn' }],
    'https://evil.example.com/deals'
  );
  assert.equal('@id' in (hostileLinkedCrumb ?? {}), false);

  const faqWithBreadcrumb = staticPageJsonLd({
    type: 'FAQPage',
    path: '/faq',
    name: 'FAQ',
    description: 'Frequently asked questions',
    locale: 'en',
    faq: [{ question: 'How does Rate work?', answer: 'Independent reviews.' }],
    breadcrumbId: 'https://rate.vn/faq#breadcrumb',
  });
  assert.deepEqual(faqWithBreadcrumb.breadcrumb, {
    '@id': 'https://rate.vn/faq#breadcrumb',
  });
  const staticHostileBreadcrumb = staticPageJsonLd({
    type: 'WebPage',
    path: '/about-us',
    name: 'About',
    description: 'About Rate',
    locale: 'en',
    breadcrumbId: 'https://evil.example.com/about#breadcrumb',
  });
  assert.equal('breadcrumb' in staticHostileBreadcrumb, false);

  const devWebApi = developersWebApiJsonLd({
    locale: 'en',
    name: 'REST API v1 docs for developers | Rate',
    description: 'Open-Core REST API and MCP documentation.',
    homeLabel: 'Home',
    developersLabel: 'API',
  });
  assert.equal(devWebApi['@context'], 'https://schema.org');
  assert.equal(devWebApi['@graph'].length, 3);
  assert.deepEqual(devWebApi['@graph'][0], {
    '@type': 'BreadcrumbList',
    '@id': 'https://rate.vn/developers#breadcrumb',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: 'https://rate.vn',
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'API',
        item: 'https://rate.vn/developers',
      },
    ],
  });
  assert.deepEqual(devWebApi['@graph'][1], {
    '@type': 'WebPage',
    '@id': 'https://rate.vn/developers#webpage',
    url: 'https://rate.vn/developers',
    name: 'REST API v1 docs for developers | Rate',
    description: 'Open-Core REST API and MCP documentation.',
    inLanguage: 'en',
    isPartOf: {
      '@type': 'WebSite',
      '@id': 'https://rate.vn/#website',
      name: 'Rate',
      url: 'https://rate.vn',
    },
    publisher: {
      '@type': 'Organization',
      '@id': 'https://rate.vn/#organization',
      name: 'Rate',
      url: 'https://rate.vn',
    },
    breadcrumb: { '@id': 'https://rate.vn/developers#breadcrumb' },
    mainEntity: { '@id': 'https://rate.vn/developers#webapi' },
    speakable: {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-testid="developers-hero-subtitle"]'],
    },
  });
  assert.deepEqual(devWebApi['@graph'][2], {
    '@type': 'WebAPI',
    '@id': 'https://rate.vn/developers#webapi',
    name: 'REST API v1 docs for developers | Rate',
    description: 'Open-Core REST API and MCP documentation.',
    url: 'https://rate.vn/api/v1/rate/openapi.json',
    documentation: 'https://rate.vn/developers',
    termsOfService: 'https://rate.vn/privacy-policy',
    inLanguage: 'en',
    provider: {
      '@type': 'Organization',
      '@id': 'https://rate.vn/#organization',
      name: 'Rate',
      url: 'https://rate.vn',
    },
  });
  for (const node of devWebApi['@graph']) {
    assert.equal(
      '@context' in node,
      false,
      'developersWebApiJsonLd @graph nodes must never contain nested @context'
    );
  }
  const fallbackDevGraph = developersWebApiJsonLd({
    locale: 'zz',
    name: 'API',
    description: 'Docs',
    homeLabel: 'Trang chủ',
    developersLabel: 'API',
  })['@graph'];
  assert.equal(
    (fallbackDevGraph[1] as { inLanguage: string }).inLanguage,
    'vi'
  );
  assert.equal(
    (fallbackDevGraph[2] as { inLanguage: string }).inLanguage,
    'vi'
  );

  const manyDeals = Array.from({ length: 20 }, (_, i) => ({
    name: `Deal ${i + 1}`,
    url: `https://rate.vn/smartphones/item-${i + 1}`,
  }));
  const cappedSummary = buildSummaryItemListNode({
    name: 'Genuine Deals',
    description: '  Verified cross-platform deals  ',
    items: [
      { name: 'Offsite', url: 'https://other.example.com/item' },
      { name: '', url: 'https://rate.vn/smartphones/blank' },
      ...manyDeals,
    ],
  });
  assert.equal(cappedSummary['@type'], 'ItemList');
  assert.equal(cappedSummary.name, 'Genuine Deals');
  assert.equal(cappedSummary.description, 'Verified cross-platform deals');
  assert.equal(cappedSummary.numberOfItems, 15);
  assert.equal(cappedSummary.itemListElement.length, 15);
  assert.deepEqual(cappedSummary.itemListElement[0], {
    '@type': 'ListItem',
    position: 1,
    name: 'Deal 1',
    url: 'https://rate.vn/smartphones/item-1',
  });
  assert.deepEqual(cappedSummary.itemListElement[14], {
    '@type': 'ListItem',
    position: 15,
    name: 'Deal 15',
    url: 'https://rate.vn/smartphones/item-15',
  });
  const noDescSummary = buildSummaryItemListNode({
    name: 'Custom Capped',
    items: manyDeals,
    maxItems: 2,
  });
  assert.equal('description' in noDescSummary, false);
  assert.equal(noDescSummary.numberOfItems, 2);

  // Route contract checks for hub BreadcrumbList, WebAPI, and Deals ItemList (#2695).
  const leaderboardPageSrc = readFileSync(
    new URL('../../app/[locale]/leaderboard/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    leaderboardPageSrc.includes('buildBreadcrumbListNode(') &&
      leaderboardPageSrc.includes("'@graph':") &&
      leaderboardPageSrc.includes("'@type': 'ItemList'") &&
      !leaderboardPageSrc.match(/const itemListSchema = \{[^}]*?'@context':/),
    'leaderboard/page.tsx must combine BreadcrumbList and ItemList in a single @graph without nested @context'
  );

  const versusPageSrc = readFileSync(
    new URL('../../app/[locale]/compare/[versus]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    versusPageSrc.includes('buildBreadcrumbListNode(') &&
      versusPageSrc.includes("'@graph':") &&
      versusPageSrc.includes('${SITE_URL}/compare') &&
      versusPageSrc.includes("'@context': _itemListContext"),
    'compare/[versus]/page.tsx must combine BreadcrumbList and ItemList in a single @graph without nested @context'
  );

  const developersPageSrc = readFileSync(
    new URL('../../app/[locale]/developers/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    !developersPageSrc.includes('<StaticPageJsonLd') &&
      developersPageSrc.includes('<JsonLd') &&
      developersPageSrc.includes('developersWebApiJsonLd({') &&
      developersPageSrc.includes("tNav('home')") &&
      developersPageSrc.includes("tNav('developers')"),
    'developers/page.tsx must emit a single unified developersWebApiJsonLd @graph without StaticPageJsonLd'
  );

  const dealsPageSrc = readFileSync(
    new URL('../../app/[locale]/deals/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    !dealsPageSrc.includes('<StaticPageJsonLd') &&
      dealsPageSrc.includes("'@type': 'CollectionPage'") &&
      dealsPageSrc.includes('`${canonicalUrl}#webpage`') &&
      dealsPageSrc.includes('`${canonicalUrl}#itemlist`') &&
      dealsPageSrc.includes('buildBreadcrumbListNode(') &&
      dealsPageSrc.includes('buildSummaryItemListNode(') &&
      dealsPageSrc.includes("'@graph':") &&
      dealsPageSrc.includes('catalogRobotsMetadata(resolvedSearch, [])'),
    'deals/page.tsx must emit a single unified CollectionPage + BreadcrumbList + optional ItemList @graph and omit hub JSON-LD on filtered noindex queries'
  );

  // sanitizeOgCardText normalizes NFD Vietnamese/Czech diacritics, strips U+00AD SHY & unmapped codepoints, replaces ₫ and dashes, and strips emojis
  assert.equal(
    sanitizeOgCardText(
      'Đie\u0302\u0323n thoa\u0323i iPhone\u00AD17 \u0180 \u1E00 \u1EFF 28.490.000₫ \u2014 \u2013 🔥 Čtečka řádků'
    ),
    'Điện thoại iPhone17 28.490.000đ - - Čtečka řádků'
  );
}

async function runOgTruthCardAsyncSuite() {
  const pngMagic = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const originalFetch = globalThis.fetch;
  const externalUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (!rawUrl.startsWith('data:')) {
      externalUrls.push(rawUrl);
      throw new Error(`Unexpected external fetch during OG render: ${rawUrl}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const sampleProduct = {
      type: 'product' as const,
      slug: 'apple-iphone-17-pro-256gb',
      categoryPath: '/smartphones',
      name: 'Điện thoại iPhone\u00AD17 Pro 256GB \u0180 \u1E00 Chính hãng ệ ắ đ ư ơ',
      brand: 'Apple',
      minPriceVnd: 28_490_000,
      maxPriceVnd: 31_990_000,
      sellerCount: 14,
      userScore5: 4.72,
      expertScore10: 9.2,
      authenticReviews: 1_420,
      filteredReviews: 140,
      radarKind: 'multi_platform_floor' as const,
      savingsPct: 8.4,
      fakeMarkupPct: 0,
      hasFakeSaleTrap: false,
    };

    const sampleVersus = {
      type: 'versus' as const,
      versusSlug: 'apple-iphone-17-pro-vs-samsung-galaxy-s26-ultra',
      itemA: {
        slug: 'apple-iphone-17-pro',
        name: 'Apple iPhone 17 Pro ệ ắ đ',
        brand: 'Apple',
        score5: 4.8,
        minPriceVnd: 28_490_000,
        sellerCount: 14,
        criterionWins: 3,
      },
      itemB: {
        slug: 'samsung-galaxy-s26-ultra',
        name: 'Samsung Galaxy S26 Ultra Čtečka řádků žlutá ě ů',
        brand: 'Samsung',
        score5: 4.7,
        minPriceVnd: 29_990_000,
        sellerCount: 16,
        criterionWins: 2,
      },
      winnerSide: 'A' as const,
      scoreDelta: '0.1',
    };

    const sampleDeals = {
      type: 'deals' as const,
      genuineDealCount: 18,
      fakeSaleTrapCount: 7,
      totalOffersAnalyzed: 312,
      totalClustersAnalyzed: 48,
      topDeals: [
        {
          name: 'iPhone 17 Pro 256GB Đáy giá đa sàn',
          minPriceVnd: 28_490_000,
          savingsPct: 8.4,
          offerCount: 14,
        },
        {
          name: 'Čtečka knih PocketBook Era žlutá ě ů',
          minPriceVnd: 5_490_000,
          savingsPct: 11.2,
          offerCount: 6,
        },
      ],
    };

    const sampleCombo = {
      type: 'combo' as const,
      items: [
        { slug: 'apple-iphone-17-pro-256gb', name: 'iPhone 17 Pro 256GB' },
        {
          slug: 'apple-airpods-pro-2-usb-c',
          name: 'AirPods Pro 2 Čtečka ě ů',
        },
      ],
      query: {
        officialOnly: false,
        minTrust: 80,
        maxStores: 3,
        shippingVnd: 30_000,
      },
      singleStoreBest: {
        distinctStoreCount: 1,
        itemsSubtotalVnd: 34_500_000,
        shippingVnd: 30_000,
        totalVnd: 34_530_000,
        allOfficial: true,
        avgTrustScore: 92,
        verifiedSafeStoreCount: 1,
        storeNames: ['CellphoneS'],
      },
      multiStoreOptimal: {
        distinctStoreCount: 2,
        itemsSubtotalVnd: 32_900_000,
        shippingVnd: 60_000,
        totalVnd: 32_960_000,
        allOfficial: true,
        avgTrustScore: 93.5,
        verifiedSafeStoreCount: 2,
        storeNames: ['Apple Flagship Store', 'Tiki Trading'],
      },
      savingsVsSingleStoreVnd: 1_570_000,
      savingsVsSingleStorePct: 4.5,
      snapshotTimestampIso: '2026-11-24T02:15:00.000Z',
    };

    const sampleComboSingleOnly = {
      type: 'combo' as const,
      items: [
        { slug: 'item-1', name: 'Workstation A' },
        { slug: 'item-2', name: 'Workstation B' },
        { slug: 'item-3', name: 'Display C' },
        { slug: 'item-4', name: 'Dock D' },
        { slug: 'item-5', name: 'Keyboard E' },
      ],
      query: {
        officialOnly: true,
        minTrust: 90,
        maxStores: 5,
        shippingVnd: 0,
      },
      singleStoreBest: {
        distinctStoreCount: 1,
        itemsSubtotalVnd: 1_450_000_000,
        shippingVnd: 0,
        totalVnd: 1_450_000_000,
        allOfficial: true,
        avgTrustScore: 95,
        verifiedSafeStoreCount: 1,
        storeNames: ['Phong Vu'],
      },
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      savingsVsSingleStorePct: 0,
      snapshotTimestampIso: '2026-11-24T02:15:00.000Z',
    };

    const sampleComboMultiAndOverflow = {
      ...sampleCombo,
      singleStoreBest: null,
      multiStoreOptimal: {
        distinctStoreCount: 5,
        itemsSubtotalVnd: 1_350_000_000,
        shippingVnd: 150_000,
        totalVnd: 1_350_150_000,
        allOfficial: false,
        avgTrustScore: 88,
        verifiedSafeStoreCount: 3,
        storeNames: [
          'CellphoneS',
          'Tiki Trading',
          'FPT Shop',
          'Phong Vu',
          'GearVN',
        ],
      },
      savingsVsSingleStoreVnd: 0,
      savingsVsSingleStorePct: 0,
    };

    const sampleComboBothNull = {
      ...sampleCombo,
      singleStoreBest: null,
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      savingsVsSingleStorePct: 0,
    };

    for (const locale of ['vi', 'en'] as const) {
      for (const format of ['og', 'social'] as const) {
        const expectedWidth =
          format === 'social' ? SOCIAL_TRUTH_CARD_WIDTH : OG_TRUTH_CARD_WIDTH;
        const expectedHeight =
          format === 'social' ? SOCIAL_TRUTH_CARD_HEIGHT : OG_TRUTH_CARD_HEIGHT;

        for (const card of [
          sampleProduct,
          sampleVersus,
          sampleDeals,
          sampleCombo,
          sampleComboSingleOnly,
          sampleComboMultiAndOverflow,
          sampleComboBothNull,
        ]) {
          const bytes = Buffer.from(
            await renderOgTruthCardPng(card, format, locale)
          );
          assert.ok(
            bytes.subarray(0, 8).equals(pngMagic),
            `Expected PNG magic bytes for ${card.type}/${locale}/${format}`
          );
          assert.ok(bytes.length > 5_000, 'Expected non-trivial PNG payload');
          const meta = await sharp(bytes).metadata();
          assert.equal(meta.format, 'png');
          assert.equal(meta.width, expectedWidth);
          assert.equal(meta.height, expectedHeight);
        }
      }
    }

    assert.deepEqual(
      externalUrls,
      [],
      'OG truth card renderer must make zero external network calls'
    );

    // Route handler verification: OPTIONS, 200, 400, 404, 429, and 500
    const optRes = await ogOptions();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const testLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 5,
      maxBuckets: 100,
    });
    const mockResolvers = {
      rateLimiter: testLimiter,
      resolveProduct: async (slug: string) =>
        slug === sampleProduct.slug ? sampleProduct : null,
      resolveVersus: async (pair: readonly [string, string]) =>
        pair[0] === 'apple-iphone-17-pro' ? sampleVersus : null,
      resolveDeals: async () => sampleDeals,
      resolveCombo: async (query: { readonly items: readonly string[] }) =>
        query.items[0] === 'apple-iphone-17-pro-256gb' ? sampleCombo : null,
    };

    // 200 OK product social download
    const origNow = Date.now;
    const pinnedNow = origNow();
    Date.now = () => pinnedNow;
    try {
      const okRes = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&locale=vi&format=social&download=1',
          { headers: { 'x-forwarded-for': '203.0.113.10' } }
        ),
        mockResolvers
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('content-type'), 'image/png');
      assert.equal(
        okRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
      assert.match(
        okRes.headers.get('content-disposition') ?? '',
        /^attachment; filename="rate-truth-card-apple-iphone-17-pro-256gb-4x5\.png"$/
      );
      const okBytes = Buffer.from(await okRes.arrayBuffer());
      assert.ok(okBytes.subarray(0, 8).equals(pngMagic));

      // 400 Bad Request on untrusted free-form query parameters
      const phishRes = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=product&slug=apple-iphone-17-pro-256gb&title=Fake+Sale&price=1000',
          { headers: { 'x-forwarded-for': '203.0.113.10' } }
        ),
        mockResolvers
      );
      assert.equal(phishRes.status, 400);
      assert.equal(phishRes.headers.get('cache-control'), 'no-store');

      // 404 Not Found on unknown catalog slug
      const missingRes = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=product&slug=unknown-device-999&locale=en',
          { headers: { 'x-forwarded-for': '203.0.113.10' } }
        ),
        mockResolvers
      );
      assert.equal(missingRes.status, 404);

      // 429 Rate Limit Exceeded after 5 requests in window from same IP
      await handleOgTruthCardRequest(
        new NextRequest('https://rate.vn/api/v1/rate/og?type=deals&locale=vi', {
          headers: { 'x-forwarded-for': '203.0.113.10' },
        }),
        mockResolvers
      );
      await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=versus&versus=apple-iphone-17-pro-vs-samsung-galaxy-s26-ultra&locale=en',
          { headers: { 'x-forwarded-for': '203.0.113.10' } }
        ),
        mockResolvers
      );
      const limitedRes = await handleOgTruthCardRequest(
        new NextRequest('https://rate.vn/api/v1/rate/og?type=deals&locale=vi', {
          headers: { 'x-forwarded-for': '203.0.113.10' },
        }),
        mockResolvers
      );
      assert.equal(limitedRes.status, 429);
      assert.equal(limitedRes.headers.get('retry-after'), '60');
    } finally {
      Date.now = origNow;
    }

    // 500 Internal Error masks internal database messages
    const errRes = await handleOgTruthCardRequest(
      new NextRequest('https://rate.vn/api/v1/rate/og?type=deals&locale=vi', {
        headers: { 'x-forwarded-for': '203.0.113.99' },
      }),
      {
        ...mockResolvers,
        resolveDeals: async () => {
          throw new Error('PGRST116: relation "rate.master_products" failed');
        },
      }
    );
    assert.equal(errRes.status, 500);
    const errBody = (await errRes.json()) as { ok: boolean; error: string };
    assert.equal(errBody.ok, false);
    assert.ok(!errBody.error.includes('PGRST'));

    // Combo route handler: 200 PNG, 400 allowlist rejections, 404 missing entities
    const comboOkRes = await handleOgTruthCardRequest(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb%2Capple-airpods-pro-2-usb-c&officialOnly=0&minTrust=80&maxStores=3&shippingVnd=30000&locale=vi&format=social&download=1',
        { headers: { 'x-forwarded-for': '203.0.113.55' } }
      ),
      mockResolvers
    );
    assert.equal(comboOkRes.status, 200);
    assert.equal(comboOkRes.headers.get('content-type'), 'image/png');
    assert.equal(
      comboOkRes.headers.get('cache-control'),
      OG_TRUTH_CARD_CACHE_CONTROL
    );
    assert.match(
      comboOkRes.headers.get('content-disposition') ?? '',
      /^attachment; filename="rate-truth-card-combo-.*-4x5\.png"$/
    );
    const comboBytes = Buffer.from(await comboOkRes.arrayBuffer());
    assert.ok(comboBytes.subarray(0, 8).equals(pngMagic));
    const comboMeta = await sharp(comboBytes).metadata();
    assert.equal(comboMeta.width, SOCIAL_TRUTH_CARD_WIDTH);
    assert.equal(comboMeta.height, SOCIAL_TRUTH_CARD_HEIGHT);

    for (const badPath of [
      '/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb,apple-airpods-pro-2-usb-c&shippingVnd=12345',
      '/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb,apple-airpods-pro-2-usb-c&minTrust=81',
      '/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb,apple-airpods-pro-2-usb-c&maxStores=6',
      '/api/v1/rate/og?type=combo&items=apple-iphone-17-pro-256gb,apple-airpods-pro-2-usb-c&officialOnly=true',
    ]) {
      const badComboRes = await handleOgTruthCardRequest(
        new NextRequest(`https://rate.vn${badPath}`, {
          headers: { 'x-forwarded-for': '203.0.113.56' },
        }),
        mockResolvers
      );
      assert.equal(badComboRes.status, 400, `Expected 400 for ${badPath}`);
      assert.equal(badComboRes.headers.get('cache-control'), 'no-store');
    }

    const comboMissingRes = await handleOgTruthCardRequest(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=unknown-one,unknown-two',
        { headers: { 'x-forwarded-for': '203.0.113.57' } }
      ),
      mockResolvers
    );
    assert.equal(comboMissingRes.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.warn('✅ SEO & OG truth cards suite passed');
}

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  for (const match of html.matchAll(
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi
  )) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    blocks.push(JSON.parse(raw) as Record<string, unknown>);
  }
  return blocks;
}

function assertValidGraphWithoutNestedContext(
  doc: Record<string, unknown>,
  label: string
): Record<string, unknown>[] {
  assert.equal(
    doc['@context'],
    'https://schema.org',
    `${label}: root @context must be https://schema.org`
  );
  const graph = doc['@graph'];
  assert.ok(
    Array.isArray(graph) && graph.length > 0,
    `${label}: must have @graph`
  );
  for (const node of graph) {
    assert.ok(
      node && typeof node === 'object' && !Array.isArray(node),
      `${label}: @graph entries must be objects`
    );
    assert.equal(
      '@context' in (node as Record<string, unknown>),
      false,
      `${label}: @graph node must not carry nested @context`
    );
  }
  return graph as Record<string, unknown>[];
}

async function runTrustAndMerchantsJsonLdSuite() {
  const locales = ['vi', 'en'] as const;
  type Locale = (typeof locales)[number];
  const messagesByLocale: Record<Locale, Record<string, unknown>> = {
    vi: viMessages as unknown as Record<string, unknown>,
    en: enMessages as unknown as Record<string, unknown>,
  };

  let mockMerchants: Array<Record<string, unknown>> = [];

  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getTranslations: async (opts?: {
          locale?: string;
          namespace?: string;
        }) => {
          const loc: Locale = opts?.locale === 'en' ? 'en' : 'vi';
          return createTranslator({
            locale: loc,
            messages: messagesByLocale[loc],
            namespace: opts?.namespace,
          });
        },
      };
    }
    if (
      req === '../components/page-shell' ||
      req.endsWith('/components/page-shell')
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (
      req === '@/components/providers/ClientMessages' ||
      req === '@/components/compare/CompareMessages' ||
      req === '@/components/inspect/InspectMessages'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(React.Fragment, null, children),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return {
        __esModule: true,
        default: () => null,
      };
    }
    if (
      req === '@/components/merchants/MerchantDirectoryExplorer' ||
      req === '@/components/merchants/LazyMerchantDirectoryExplorer'
    ) {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'merchant-explorer-stub',
          }),
      };
    }
    if (
      req === '@/components/home/HeroSearchInspector' ||
      req === '@/components/home/LazyHeroSearchInspector' ||
      req === '@/components/home/HeroSearchSsrFacade' ||
      req === '@/components/contact/CommunityQuarantineSubmitForm' ||
      req === '@/components/contact/LazyCommunityQuarantineSubmitForm' ||
      req === '@/components/inspect/DeepInspectWorkspace' ||
      req === '@/components/inspect/LazyDeepInspectWorkspace' ||
      req === '@/components/inspect/DeepInspectSsrFacade' ||
      req === '@/components/compare/CompareWorkspace' ||
      req === '@/components/compare/LazyCompareHubWorkspace' ||
      req === '@/components/compare/CompareHubSsrFacade'
    ) {
      return {
        __esModule: true,
        default: () => React.createElement('div'),
      };
    }
    if (req === '@/server/rate/compare-selection') {
      return {
        getComparePageSelection: async () => ({
          catalogCandidates: [],
          rawCandidateSlugs: [],
          activeCategory: 'smartphones',
          initialProducts: [],
          hasExplicitSlugs: false,
          resolvedSelection: {},
        }),
        getRequestedComparison: async () => ({ products: [] }),
        parseCompareSlugs: () => [],
      };
    }
    if (req === '@/server/rate/item-directory') {
      return {
        getItemSlugsFor: async () => null,
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMasterProducts: async () => [],
        getCachedInspectProductOrShopUrl: async () => null,
        getCachedMerchantsList: async () => mockMerchants,
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getCachedRatePlatformStats: async () => ({
          masterProductsCount: 420,
          priceObservationsCount: 15800,
          authenticRatioPct: 94.2,
          merchantsCount: 22,
          totalReviewsCount: 3100,
          categoriesWithCounts: [{ slug: 'smartphones', productCount: 120 }],
        }),
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          children,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const [
      { default: StaticPageJsonLd },
      { default: FaqPage },
      { default: MerchantsDirectoryPage },
      { default: AboutUsPage },
      { default: ContactUsPage },
      { default: PrivacyPolicyPage },
      { default: InspectPage },
      { default: ComparePhonesPage },
    ] = await Promise.all([
      import('../../components/seo/StaticPageJsonLd'),
      import('../../app/[locale]/faq/page'),
      import('../../app/[locale]/merchants/page'),
      import('../../app/[locale]/about-us/page'),
      import('../../app/[locale]/contact-us/page'),
      import('../../app/[locale]/privacy-policy/page'),
      import('../../app/[locale]/inspect/page'),
      import('../../app/[locale]/compare/page'),
    ]);

    const countBreadcrumbNodes = (scripts: Record<string, unknown>[]) =>
      scripts.reduce((count, doc) => {
        if (doc['@type'] === 'BreadcrumbList') return count + 1;
        const g = doc['@graph'];
        if (Array.isArray(g)) {
          return (
            count +
            g.filter(
              (n) =>
                n &&
                typeof n === 'object' &&
                (n as Record<string, unknown>)['@type'] === 'BreadcrumbList'
            ).length
          );
        }
        return count;
      }, 0);

    // 1. StaticPageJsonLd defaults breadcrumb=false (no BreadcrumbList or @graph unless opted in).
    for (const [type, path, namespace, titleKey, descriptionKey] of [
      ['WebPage', '/developers', 'developers', 'seoTitle', 'seoDesc'],
      ['CollectionPage', '/deals', 'deals', 'metaTitle', 'metaDescription'],
      [
        'WebPage',
        '/privacy-policy',
        'staticPages',
        'privacySeoTitle',
        'privacySeoDesc',
      ],
    ] as const) {
      const defaultHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type,
          path,
          namespace,
          titleKey,
          descriptionKey,
        })
      );
      const defaultScripts = extractJsonLdScripts(defaultHtml);
      assert.equal(defaultScripts.length, 1);
      assert.equal(defaultScripts[0]!['@type'], type);
      assert.equal('@graph' in defaultScripts[0]!, false);
      assert.equal(countBreadcrumbNodes(defaultScripts), 0);
    }

    // Opting into breadcrumb without breadcrumbLabel strips trailing " | Rate".
    const fallbackLabelHtml = renderToStaticMarkup(
      await StaticPageJsonLd({
        locale: 'en',
        type: 'WebPage',
        path: '/inspect',
        namespace: 'inspect',
        titleKey: 'metaTitle',
        descriptionKey: 'metaDescription',
        breadcrumb: true,
      })
    );
    const fallbackGraph = assertValidGraphWithoutNestedContext(
      extractJsonLdScripts(fallbackLabelHtml)[0]!,
      'StaticPageJsonLd breadcrumb fallback label'
    );
    const fallbackCrumbName = (
      fallbackGraph[0]!.itemListElement as Array<{ name: string }>
    )[1]!.name;
    assert.ok(fallbackCrumbName.length > 0);
    assert.equal(fallbackCrumbName.includes('| Rate'), false);

    // When opted in with breadcrumbLabel across locales, emits BreadcrumbList + page node in @graph.
    for (const locale of locales) {
      const msgs = messagesByLocale[locale] as {
        compare: { breadcrumbCompare: string };
        rate: {
          nav: { home: string; inspect: string };
          footer: {
            links: { about: string; contact: string; privacy: string };
          };
        };
      };
      for (const [
        type,
        path,
        namespace,
        titleKey,
        descriptionKey,
        expectedLabel,
      ] of [
        [
          'AboutPage',
          '/about-us',
          'staticPages',
          'aboutSeoTitle',
          'aboutSeoDesc',
          msgs.rate.footer.links.about,
        ],
        [
          'ContactPage',
          '/contact-us',
          'staticPages',
          'contactSeoTitle',
          'contactSeoDesc',
          msgs.rate.footer.links.contact,
        ],
        [
          'WebPage',
          '/privacy-policy',
          'staticPages',
          'privacySeoTitle',
          'privacySeoDesc',
          msgs.rate.footer.links.privacy,
        ],
        [
          'WebPage',
          '/inspect',
          'inspect',
          'metaTitle',
          'metaDescription',
          msgs.rate.nav.inspect,
        ],
        [
          'WebPage',
          '/compare',
          'compare',
          'compareMetaDefaultTitle',
          'compareMetaDefaultDesc',
          msgs.compare.breadcrumbCompare,
        ],
      ] as const) {
        const el = await StaticPageJsonLd({
          locale,
          type,
          path,
          namespace,
          titleKey,
          descriptionKey,
          breadcrumb: true,
          breadcrumbLabel: expectedLabel,
        });
        const scripts = extractJsonLdScripts(renderToStaticMarkup(el));
        assert.equal(
          scripts.length,
          1,
          `${locale} ${path} must emit 1 JSON-LD block`
        );
        const graph = assertValidGraphWithoutNestedContext(
          scripts[0]!,
          `${locale} ${path}`
        );
        assert.equal(graph.length, 2);
        assert.equal(graph[0]!['@type'], 'BreadcrumbList');
        assert.deepEqual(graph[0]!.itemListElement, [
          {
            '@type': 'ListItem',
            position: 1,
            name: msgs.rate.nav.home,
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: expectedLabel,
            item: `${SITE_URL}${path}`,
          },
        ]);
        assert.equal(graph[1]!['@type'], type);
        assert.equal(graph[1]!.url, `${SITE_URL}${path}`);
      }
    }

    const rootHtml = renderToStaticMarkup(
      await StaticPageJsonLd({
        locale: 'en',
        type: 'WebPage',
        path: '/',
        namespace: 'staticPages',
        titleKey: 'aboutSeoTitle',
        descriptionKey: 'aboutSeoDesc',
        breadcrumb: true,
      })
    );
    const rootDoc = extractJsonLdScripts(rootHtml)[0]!;
    assert.equal(rootDoc['@type'], 'WebPage');
    assert.equal('@graph' in rootDoc, false);

    // Source contracts: owned trust pages opt into StaticPageJsonLd breadcrumbs;
    // /developers and /deals emit a single unified @graph via <JsonLd /> without <StaticPageJsonLd />.
    for (const rel of [
      'about-us',
      'contact-us',
      'privacy-policy',
      'inspect',
      'requests',
    ] as const) {
      const src = readFileSync(
        new URL(`../../app/[locale]/${rel}/page.tsx`, import.meta.url),
        'utf8'
      );
      const tagMatch = src.match(/<StaticPageJsonLd[\s\S]*?\/>/);
      assert.ok(tagMatch, `${rel}/page.tsx must render <StaticPageJsonLd />`);
      assert.ok(
        /\bbreadcrumb\b/.test(tagMatch[0]!) &&
          /\bbreadcrumbLabel=/.test(tagMatch[0]!),
        `${rel}/page.tsx must opt into concise StaticPageJsonLd breadcrumb`
      );
    }
    for (const rel of ['developers', 'deals'] as const) {
      const src = readFileSync(
        new URL(`../../app/[locale]/${rel}/page.tsx`, import.meta.url),
        'utf8'
      );
      assert.equal(
        src.includes('<StaticPageJsonLd'),
        false,
        `${rel}/page.tsx must NOT render <StaticPageJsonLd /> (emits a single unified @graph via <JsonLd />)`
      );
      assert.ok(
        src.includes('<JsonLd'),
        `${rel}/page.tsx must render unified <JsonLd />`
      );
    }

    // 2. faq/page.tsx combines BreadcrumbList and FAQPage in a single @graph without nested @context.
    for (const locale of locales) {
      const msgs = messagesByLocale[locale] as {
        rate: { nav: { home: string } };
        staticPages: Record<string, string>;
      };
      const faqHtml = renderToStaticMarkup(
        await FaqPage({ params: Promise.resolve({ locale }) })
      );
      const scripts = extractJsonLdScripts(faqHtml);
      assert.equal(
        scripts.length,
        1,
        `${locale} /faq must emit 1 JSON-LD block`
      );
      const graph = assertValidGraphWithoutNestedContext(
        scripts[0]!,
        `${locale} /faq`
      );
      assert.equal(graph.length, 2);
      assert.equal(graph[0]!['@type'], 'BreadcrumbList');
      assert.deepEqual(graph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: msgs.rate.nav.home,
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: msgs.staticPages.faqHeroTitle,
          item: `${SITE_URL}/faq`,
        },
      ]);
      assert.equal(graph[1]!['@type'], 'FAQPage');
      assert.equal(graph[1]!.url, `${SITE_URL}/faq`);
      assert.equal(
        (graph[1]!.mainEntity as unknown[]).length,
        7,
        `${locale} /faq must keep all 7 FAQ items`
      );
      assert.deepEqual(graph[1]!.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '.rate-faq-question', '.rate-faq-answer'],
      });
      assert.match(
        faqHtml,
        /<h1\b/,
        `${locale} /faq must render <h1> for speakable`
      );
      const questionMatches =
        faqHtml.match(/class="[^"]*\brate-faq-question\b[^"]*"/g) ?? [];
      const answerMatches =
        faqHtml.match(/class="[^"]*\brate-faq-answer\b[^"]*"/g) ?? [];
      assert.equal(
        questionMatches.length,
        7,
        `${locale} /faq must render .rate-faq-question on all 7 FAQ items only`
      );
      assert.equal(
        answerMatches.length,
        7,
        `${locale} /faq must render .rate-faq-answer on all 7 FAQ items only`
      );
    }

    // 3. about-us/page.tsx and privacy-policy/page.tsx emit exactly 1 BreadcrumbList each.
    const resolveStaticPageJsonLd = async (
      node: React.ReactNode
    ): Promise<React.ReactNode> => {
      if (Array.isArray(node)) {
        return Promise.all(node.map((child) => resolveStaticPageJsonLd(child)));
      }
      if (!React.isValidElement(node)) return node;
      if (node.type === StaticPageJsonLd) {
        return StaticPageJsonLd(
          node.props as Parameters<typeof StaticPageJsonLd>[0]
        );
      }
      const props = node.props as { children?: React.ReactNode };
      if (props.children !== undefined) {
        const resolvedChildren = await resolveStaticPageJsonLd(props.children);
        return Array.isArray(resolvedChildren)
          ? React.cloneElement(node, undefined, ...resolvedChildren)
          : React.cloneElement(node, undefined, resolvedChildren);
      }
      return node;
    };

    for (const [pageLabel, renderPage, expectedType, expectedPath] of [
      [
        'about-us',
        () => AboutUsPage({ params: Promise.resolve({ locale: 'en' }) }),
        'AboutPage',
        '/about-us',
      ],
      [
        'contact-us',
        () => ContactUsPage({ params: Promise.resolve({ locale: 'en' }) }),
        'ContactPage',
        '/contact-us',
      ],
      [
        'privacy-policy',
        () => PrivacyPolicyPage({ params: Promise.resolve({ locale: 'en' }) }),
        'WebPage',
        '/privacy-policy',
      ],
      [
        'inspect',
        () =>
          InspectPage({
            params: Promise.resolve({ locale: 'en' }),
            searchParams: Promise.resolve({}),
          }),
        'WebPage',
        '/inspect',
      ],
      [
        'compare',
        () =>
          ComparePhonesPage({
            params: Promise.resolve({ locale: 'en' }),
            searchParams: Promise.resolve({}),
          }),
        'CollectionPage',
        '/compare',
      ],
    ] as const) {
      const renderedHtml = renderToStaticMarkup(
        await resolveStaticPageJsonLd(await renderPage())
      );
      const pageScripts = extractJsonLdScripts(renderedHtml);
      assert.equal(
        pageScripts.length,
        1,
        `${pageLabel} must emit 1 JSON-LD block`
      );
      assert.equal(
        countBreadcrumbNodes(pageScripts),
        1,
        `${pageLabel} must emit exactly 1 BreadcrumbList`
      );
      const graph = assertValidGraphWithoutNestedContext(
        pageScripts[0]!,
        pageLabel
      );
      assert.equal(graph[0]!['@type'], 'BreadcrumbList');
      assert.equal(graph[0]!['@id'], `${SITE_URL}${expectedPath}#breadcrumb`);
      assert.deepEqual(
        (graph[0]!.itemListElement as Array<{ item: string }>).map(
          (entry) => entry.item
        ),
        pageLabel === 'compare'
          ? [SITE_URL, `${SITE_URL}/categories`, `${SITE_URL}${expectedPath}`]
          : [SITE_URL, `${SITE_URL}${expectedPath}`]
      );
      assert.equal(graph[1]!['@type'], expectedType);
      assert.equal(graph[1]!.url, `${SITE_URL}${expectedPath}`);
      assert.deepEqual(graph[1]!.breadcrumb, {
        '@id': `${SITE_URL}${expectedPath}#breadcrumb`,
      });
    }

    // 4. merchants/page.tsx emits unified @graph (BreadcrumbList + CollectionPage + ItemList up to 15 items).

    mockMerchants = Array.from({ length: 18 }, (_, i) => ({
      id: `shop ${i + 1}/id`,
      platform: 'shopee',
      platform_shop_id: `shop-${i + 1}`,
      name: `Verified Store ${i + 1}`,
      slug: `verified-store-${i + 1}`,
      url: `https://shopee.vn/shop-${i + 1}`,
      is_official: true,
      rating_star: 4.9,
      follower_count: 10_000 - i * 10,
      location: 'Ho Chi Minh',
      dosafe_risk_score: 10,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 200 },
      product_count: 50,
    }));

    const merchantsHtml = renderToStaticMarkup(
      await resolveStaticPageJsonLd(
        await MerchantsDirectoryPage({
          params: Promise.resolve({ locale: 'en' }),
        })
      )
    );
    const merchantScripts = extractJsonLdScripts(merchantsHtml);
    assert.equal(
      merchantScripts.length,
      1,
      '/merchants with items must emit a single unified @graph JSON-LD script'
    );
    const merchantGraph = assertValidGraphWithoutNestedContext(
      merchantScripts[0]!,
      '/merchants @graph'
    );
    assert.equal(merchantGraph.length, 3);
    assert.equal(merchantGraph[0]!['@type'], 'BreadcrumbList');
    assert.equal(merchantGraph[1]!['@type'], 'CollectionPage');
    assert.deepEqual(merchantGraph[1]!.mainEntity, {
      '@id': `${SITE_URL}/merchants#itemlist`,
    });
    assert.deepEqual(merchantGraph[0]!.itemListElement, [
      {
        '@type': 'ListItem',
        position: 1,
        name: (messagesByLocale.en as { rate: { nav: { home: string } } }).rate
          .nav.home,
        item: SITE_URL,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: (
          messagesByLocale.en as { merchants: { breadcrumbMerchants: string } }
        ).merchants.breadcrumbMerchants,
        item: `${SITE_URL}/merchants`,
      },
    ]);

    const merchantItemList = merchantGraph[2]!;
    assert.equal(merchantItemList['@type'], 'ItemList');
    assert.equal(merchantItemList['@id'], `${SITE_URL}/merchants#itemlist`);
    assert.equal(merchantItemList.numberOfItems, 15);
    const listElements = merchantItemList.itemListElement as Array<{
      position: number;
      name: string;
      url: string;
    }>;
    assert.equal(listElements.length, 15);
    assert.equal(listElements[0]!.position, 1);
    assert.equal(listElements[0]!.name, 'Verified Store 1');
    assert.equal(
      listElements[0]!.url,
      `${SITE_URL}/merchants/${encodeURIComponent('shop 1/id')}`
    );
    assert.equal(listElements[14]!.position, 15);
    assert.equal(
      merchantScripts.filter((s) => {
        const g = s['@graph'];
        return (
          s['@type'] === 'BreadcrumbList' ||
          (Array.isArray(g) &&
            g.some(
              (n) =>
                (n as Record<string, unknown>)['@type'] === 'BreadcrumbList'
            ))
        );
      }).length,
      1,
      '/merchants must not duplicate BreadcrumbList'
    );

    // Empty merchants list gracefully omits ItemList and mainEntity without duplicating BreadcrumbList.
    mockMerchants = [];
    const emptyMerchantsHtml = renderToStaticMarkup(
      await resolveStaticPageJsonLd(
        await MerchantsDirectoryPage({
          params: Promise.resolve({ locale: 'vi' }),
        })
      )
    );
    const emptyMerchantScripts = extractJsonLdScripts(emptyMerchantsHtml);
    assert.equal(
      emptyMerchantScripts.length,
      1,
      '/merchants with 0 items must omit empty ItemList'
    );
    const emptyGraph = assertValidGraphWithoutNestedContext(
      emptyMerchantScripts[0]!,
      '/merchants empty'
    );
    assert.equal(emptyGraph.length, 2);
    assert.equal(emptyGraph[0]!['@type'], 'BreadcrumbList');
    assert.equal(emptyGraph[1]!['@type'], 'CollectionPage');
    assert.equal('mainEntity' in emptyGraph[1]!, false);
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn('✅ Trust, FAQ, and merchants JSON-LD suite passed');
}

main();
// The two suites run together and finish in either order, so the completion
// line is printed once both are done (it must be the last "passed" line).
void Promise.all([
  runOgTruthCardAsyncSuite(),
  runTrustAndMerchantsJsonLdSuite(),
])
  .then(() => {
    console.warn('✅ seo test file passed (both suites)');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
