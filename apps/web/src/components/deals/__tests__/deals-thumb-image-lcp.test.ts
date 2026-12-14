import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { CrossPlatformDealRadarResponse } from '../../../lib/deal-radar';
import ThumbImage from '../../elementary/ThumbImage';
import DealFinderWorkspace from '../DealFinderWorkspace';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRootDir = path.resolve(here, '..', '..', '..', '..');
const webSrcDir = path.join(webRootDir, 'src');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

function extractImgTags(html: string): string[] {
  return html.match(/<img\b[^>]*>/g) ?? [];
}

function extractAttr(tag: string, attr: string): string | null {
  const match = new RegExp(`\\b${attr}="([^"]*)"`, 'i').exec(tag);
  return match ? match[1]! : null;
}

const sampleProducts: MasterProduct[] = [
  {
    id: 'p-lcp-1',
    slug: 'iphone-16-pro-max-256gb',
    item_slug: 'iphone-16-pro-max',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    category_id: 'cat-phones',
    metadata: { category_slug: 'smartphones' },
    thumbnail: 'https://cdn.example.com/deals/ranked-1.webp',
    rating_score: 4.9,
    user_rating_weighted: 4.9,
    average_rating: 4.9,
    expert_rating: 9.4,
    total_reviews: 420,
    authentic_review_count: 310,
    min_price: 28_990_000,
    max_price: 34_990_000,
    merchant_count: 8,
  } as unknown as MasterProduct,
  {
    id: 'p-lcp-2',
    slug: 'galaxy-s25-ultra-256gb',
    item_slug: 'galaxy-s25-ultra',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    model: 'Galaxy S25 Ultra',
    category_id: 'cat-phones',
    metadata: { category_slug: 'smartphones' },
    thumbnail: 'https://cdn.example.com/deals/ranked-2.webp',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 9.0,
    total_reviews: 280,
    authentic_review_count: 210,
    min_price: 26_490_000,
    max_price: 32_990_000,
    merchant_count: 6,
  } as unknown as MasterProduct,
  {
    id: 'p-lcp-3',
    slug: 'xiaomi-15-ultra-512gb',
    item_slug: 'xiaomi-15-ultra',
    name: 'Xiaomi 15 Ultra 512GB',
    brand: 'Xiaomi',
    model: 'Xiaomi 15 Ultra',
    category_id: 'cat-phones',
    metadata: { category_slug: 'smartphones' },
    thumbnail: 'https://cdn.example.com/deals/ranked-3.webp',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.6,
    total_reviews: 150,
    authentic_review_count: 110,
    min_price: 22_990_000,
    max_price: 26_990_000,
    merchant_count: 4,
  } as unknown as MasterProduct,
];

const sampleDealRadar: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-14T00:00:00Z',
  categoryFilter: 'all',
  totalOffersAnalyzed: 921,
  totalClustersAnalyzed: 100,
  totalMerchantsAnalyzed: 18,
  genuineDeals: [
    {
      id: 'g-lcp-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Lowest across 22 stores',
      productSlug: 'iphone-16-pro-max-256gb',
      productName: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-pro-max-256gb',
      imageUrl: 'https://cdn.example.com/deals/genuine-1.webp',
      platform: 'shopee',
      merchantId: 'm-1',
      merchantName: 'Apple Flagship Store',
      isOfficialMall: true,
      merchantRiskScore: 5,
      priceCurrent: 28_990_000,
      priceOriginal: 34_990_000,
      marketMedianPrice: 31_500_000,
      marketMinPrice: 28_990_000,
      marketMaxPrice: 34_990_000,
      savingsVsMedianVnd: 2_510_000,
      savingsVsMedianPct: 8.0,
      marketOfferCount: 8,
      claimedDiscountPct: 17.1,
      fakeMarkupPct: 0,
      jreviewsScore10: 9.0,
      offerUrl: 'https://shopee.vn/item-1',
      explanationVi: 'Verified below market median',
    },
    {
      id: 'g-lcp-2',
      verdict: 'best_market_deal',
      verdictBadgeVi: 'Below market median',
      productSlug: 'galaxy-s25-ultra-256gb',
      productName: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      categorySlug: 'smartphones',
      productHref: '/smartphones/galaxy-s25-ultra-256gb',
      imageUrl: 'https://cdn.example.com/deals/genuine-2.webp',
      platform: 'cellphones',
      merchantId: 'm-2',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 8,
      priceCurrent: 26_490_000,
      priceOriginal: 33_990_000,
      marketMedianPrice: 29_500_000,
      marketMinPrice: 26_490_000,
      marketMaxPrice: 33_990_000,
      savingsVsMedianVnd: 3_010_000,
      savingsVsMedianPct: 10.2,
      marketOfferCount: 6,
      claimedDiscountPct: 22.1,
      fakeMarkupPct: 0,
      jreviewsScore10: 8.8,
      offerUrl: 'https://cellphones.com.vn/item-2',
      explanationVi: 'Verified below market median',
    },
  ],
  fakeSaleTraps: [
    {
      id: 't-lcp-1',
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'List price above median',
      productSlug: 'huawei-watch-6',
      productName: 'Huawei Watch 6',
      brand: 'Huawei',
      categorySlug: 'smartwatches',
      productHref: '/smartwatches/huawei-watch-6',
      imageUrl: 'https://cdn.example.com/deals/trap-1.webp',
      platform: 'lazada',
      merchantId: 'm-3',
      merchantName: 'Viettel Store Official',
      isOfficialMall: true,
      merchantRiskScore: 15,
      priceCurrent: 10_910_000,
      priceOriginal: 38_290_000,
      marketMedianPrice: 10_910_000,
      marketMinPrice: 10_500_000,
      marketMaxPrice: 11_900_000,
      savingsVsMedianVnd: 0,
      savingsVsMedianPct: 0,
      marketOfferCount: 5,
      claimedDiscountPct: 71.5,
      fakeMarkupPct: 68.5,
      jreviewsScore10: 8.0,
      offerUrl: 'https://lazada.vn/item-3',
      explanationVi: 'Inflated original price above median',
    },
    {
      id: 't-lcp-2',
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'List price above median',
      productSlug: 'garmin-forerunner-965',
      productName: 'Garmin Forerunner 965',
      brand: 'Garmin',
      categorySlug: 'smartwatches',
      productHref: '/smartwatches/garmin-forerunner-965',
      imageUrl: 'https://cdn.example.com/deals/trap-2.webp',
      platform: 'shopee',
      merchantId: 'm-4',
      merchantName: 'Garmin Store',
      isOfficialMall: true,
      merchantRiskScore: 12,
      priceCurrent: 14_990_000,
      priceOriginal: 25_990_000,
      marketMedianPrice: 15_200_000,
      marketMinPrice: 14_500_000,
      marketMaxPrice: 16_000_000,
      savingsVsMedianVnd: 0,
      savingsVsMedianPct: 0,
      marketOfferCount: 4,
      claimedDiscountPct: 42.3,
      fakeMarkupPct: 71.0,
      jreviewsScore10: 8.4,
      offerUrl: 'https://shopee.vn/item-4',
      explanationVi: 'Inflated original price above median',
    },
  ],
  priceSpreadLeaders: [
    {
      id: 's-lcp-1',
      productSlug: 'iphone-16-pro-max-256gb',
      productName: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-pro-max-256gb',
      imageUrl: 'https://cdn.example.com/deals/spread-1.webp',
      platformCount: 4,
      cheapestPlatform: 'shopee',
      cheapestMerchantName: 'Apple Flagship Store',
      cheapestOfferUrl: 'https://shopee.vn/item-1',
      priciestPlatform: 'cellphones',
      priciestMerchantName: 'CellphoneS',
      minPrice: 28_990_000,
      maxPrice: 34_990_000,
      medianPrice: 31_500_000,
      spreadVnd: 6_000_000,
      spreadPct: 20.7,
      offerCount: 8,
      explanationVi: 'Wide price spread across stores',
    },
    {
      id: 's-lcp-2',
      productSlug: 'galaxy-s25-ultra-256gb',
      productName: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      categorySlug: 'smartphones',
      productHref: '/smartphones/galaxy-s25-ultra-256gb',
      imageUrl: 'https://cdn.example.com/deals/spread-2.webp',
      platformCount: 3,
      cheapestPlatform: 'tiki',
      cheapestMerchantName: 'Tiki Trading',
      cheapestOfferUrl: 'https://tiki.vn/item-2',
      priciestPlatform: 'fptshop',
      priciestMerchantName: 'FPT Shop',
      minPrice: 26_490_000,
      maxPrice: 32_990_000,
      medianPrice: 29_500_000,
      spreadVnd: 6_500_000,
      spreadPct: 24.5,
      offerCount: 6,
      explanationVi: 'Wide price spread across stores',
    },
  ],
};

function renderWorkspace(
  locale: keyof typeof localeCatalogs,
  props: React.ComponentProps<typeof DealFinderWorkspace>
): string {
  const messages = pickClientMessages(localeCatalogs[locale], 'deals');
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(DealFinderWorkspace, props)
    )
  );
}

describe('ThumbImage loading, fetchPriority, and intrinsic size contract (DOS/Rate#3932)', () => {
  test('emits explicit width/height and defaults to loading="lazy" without fetchPriority', () => {
    const html = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/thumb.webp',
        alt: 'Demo phone',
        category: 'smartphones',
        size: 48,
      })
    );
    const imgs = extractImgTags(html);
    assert.equal(imgs.length, 1);
    const img = imgs[0]!;
    assert.equal(extractAttr(img, 'loading'), 'lazy');
    assert.equal(extractAttr(img, 'fetchpriority'), null);
    assert.equal(extractAttr(img, 'width'), '48');
    assert.equal(extractAttr(img, 'height'), '48');
    assert.match(img, /width:48px;height:48px;object-fit:contain/);
    assert.ok(
      img.indexOf('loading="lazy"') < img.indexOf('src="'),
      'loading attribute must appear before src'
    );
    assert.ok(
      img.indexOf('width="48"') < img.indexOf('src="') &&
        img.indexOf('height="48"') < img.indexOf('src="'),
      'width and height attributes must appear before src'
    );
  });

  test('supports loading="eager" and fetchPriority="high" | "low" | "auto" before src', () => {
    const highHtml = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/hero-thumb.webp',
        alt: 'Spotlight deal',
        category: 'smartphones',
        size: 80,
        loading: 'eager',
        fetchPriority: 'high',
      })
    );
    const highImg = extractImgTags(highHtml)[0]!;
    assert.equal(extractAttr(highImg, 'loading'), 'eager');
    assert.equal(extractAttr(highImg, 'fetchpriority'), 'high');
    assert.equal(extractAttr(highImg, 'width'), '80');
    assert.equal(extractAttr(highImg, 'height'), '80');
    assert.match(highImg, /width:80px;height:80px;object-fit:contain/);
    assert.ok(
      highImg.indexOf('loading="eager"') < highImg.indexOf('src="'),
      'loading="eager" must appear before src'
    );
    assert.ok(
      highImg.toLowerCase().indexOf('fetchpriority="high"') <
        highImg.indexOf('src="'),
      'fetchPriority="high" must appear before src'
    );

    for (const priority of ['low', 'auto'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(ThumbImage, {
          src: 'https://cdn.example.com/item.webp',
          alt: 'Item',
          size: 48,
          fetchPriority: priority,
        })
      );
      const img = extractImgTags(html)[0]!;
      assert.equal(extractAttr(img, 'loading'), 'lazy');
      assert.equal(extractAttr(img, 'fetchpriority'), priority);
    }
  });

  test('sanitizes invalid runtime loading, fetchPriority, and size values safely', () => {
    const invalidHtml = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/item.webp',
        alt: 'Invalid props',
        size: Number.NaN,
        loading: 'instant" onclick="alert(1)' as unknown as 'eager',
        fetchPriority: 'urgent' as unknown as 'high',
      })
    );
    const img = extractImgTags(invalidHtml)[0]!;
    assert.equal(extractAttr(img, 'loading'), 'lazy');
    assert.equal(extractAttr(img, 'fetchpriority'), null);
    assert.equal(extractAttr(img, 'width'), '44');
    assert.equal(extractAttr(img, 'height'), '44');
    assert.equal(img.includes('onclick'), false);

    const clampedHtml = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/huge.webp',
        alt: 'Huge',
        size: 50_000,
      })
    );
    const clampedImg = extractImgTags(clampedHtml)[0]!;
    assert.equal(extractAttr(clampedImg, 'width'), '1024');
    assert.equal(extractAttr(clampedImg, 'height'), '1024');
    assert.match(clampedImg, /width:1024px;height:1024px;object-fit:contain/);

    // Fractional sizes emit valid positive integer HTML width/height attributes.
    const fractionalHtml = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/frac.webp',
        alt: 'Fractional',
        size: 48.5,
      })
    );
    const fractionalImg = extractImgTags(fractionalHtml)[0]!;
    assert.equal(extractAttr(fractionalImg, 'width'), '49');
    assert.equal(extractAttr(fractionalImg, 'height'), '49');

    const tinyHtml = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: 'https://cdn.example.com/tiny.webp',
        alt: 'Tiny',
        size: 0.4,
      })
    );
    const tinyImg = extractImgTags(tinyHtml)[0]!;
    assert.equal(extractAttr(tinyImg, 'width'), '1');
    assert.equal(extractAttr(tinyImg, 'height'), '1');

    // Missing or unsafe src with eager/high props renders fallback placeholder, never <img>.
    for (const badSrc of [null, undefined, '', 'javascript:alert(1)']) {
      const fbHtml = renderToStaticMarkup(
        React.createElement(ThumbImage, {
          src: badSrc,
          alt: 'Fallback',
          category: 'smartphones',
          size: 48,
          loading: 'eager',
          fetchPriority: 'high',
        })
      );
      assert.equal(extractImgTags(fbHtml).length, 0);
      assert.match(fbHtml, /data-kind="phone"/);
      assert.match(fbHtml, /width:48px;height:48px/);
    }
  });
});

describe('/deals DealFinderWorkspace LCP thumbnail priority (DOS/Rate#3932)', () => {
  test('renders exactly one eager high-priority spotlight thumbnail when Deal Radar has genuine deals across vi, en, and cs', () => {
    for (const locale of Object.keys(localeCatalogs) as Array<
      keyof typeof localeCatalogs
    >) {
      const html = renderWorkspace(locale, {
        products: sampleProducts,
        dealRadar: sampleDealRadar,
      });
      const imgs = extractImgTags(html);
      assert.ok(
        imgs.length >= 6,
        `${locale}: expected radar and ranked deal thumbnails, got ${imgs.length}`
      );

      const eagerImgs = imgs.filter(
        (img) => extractAttr(img, 'loading') === 'eager'
      );
      const highPriorityImgs = imgs.filter(
        (img) => extractAttr(img, 'fetchpriority') === 'high'
      );

      assert.equal(
        eagerImgs.length,
        1,
        `${locale}: exactly 1 thumbnail must be loading="eager"`
      );
      assert.equal(
        highPriorityImgs.length,
        1,
        `${locale}: exactly 1 thumbnail must have fetchPriority="high"`
      );
      assert.equal(
        extractAttr(eagerImgs[0]!, 'src'),
        'https://cdn.example.com/deals/genuine-1.webp',
        `${locale}: primary genuine deal spotlight must be the eager LCP thumbnail`
      );
      assert.equal(extractAttr(eagerImgs[0]!, 'fetchpriority'), 'high');
      assert.equal(extractAttr(eagerImgs[0]!, 'width'), '48');
      assert.equal(extractAttr(eagerImgs[0]!, 'height'), '48');

      for (const img of imgs) {
        const src = extractAttr(img, 'src') ?? '';
        const expectedSize = src.includes('/ranked-') ? '80' : '48';
        assert.equal(
          extractAttr(img, 'width'),
          expectedSize,
          `${locale}: ${src} must emit width="${expectedSize}"`
        );
        assert.equal(
          extractAttr(img, 'height'),
          expectedSize,
          `${locale}: ${src} must emit height="${expectedSize}"`
        );
        assert.match(
          img,
          /object-fit:contain/,
          `${locale}: ${src} must preserve object-fit:contain`
        );
        if (src !== 'https://cdn.example.com/deals/genuine-1.webp') {
          assert.equal(
            extractAttr(img, 'loading'),
            'lazy',
            `${locale}: below-fold thumbnail ${src} must stay loading="lazy"`
          );
          assert.equal(
            extractAttr(img, 'fetchpriority'),
            null,
            `${locale}: below-fold thumbnail ${src} must omit fetchPriority`
          );
        }
      }
    }
  });

  test('promotes first fake-sale trap thumbnail when genuine deals are hidden by campaign filter', () => {
    const html = renderWorkspace('vi', {
      products: sampleProducts,
      dealRadar: sampleDealRadar,
      initialUrlState: { saleMode: 'inflated_presale_warnings' },
    });
    const imgs = extractImgTags(html);
    assert.ok(imgs.length >= 4);
    const eagerImgs = imgs.filter(
      (img) => extractAttr(img, 'loading') === 'eager'
    );
    const highPriorityImgs = imgs.filter(
      (img) => extractAttr(img, 'fetchpriority') === 'high'
    );
    assert.equal(eagerImgs.length, 1);
    assert.equal(highPriorityImgs.length, 1);
    assert.equal(
      extractAttr(eagerImgs[0]!, 'src'),
      'https://cdn.example.com/deals/trap-1.webp'
    );
    assert.equal(extractAttr(eagerImgs[0]!, 'fetchpriority'), 'high');
    assert.equal(extractAttr(eagerImgs[0]!, 'width'), '48');
    assert.equal(extractAttr(eagerImgs[0]!, 'height'), '48');
    for (const img of imgs) {
      if (
        extractAttr(img, 'src') !== 'https://cdn.example.com/deals/trap-1.webp'
      ) {
        assert.equal(extractAttr(img, 'loading'), 'lazy');
        assert.equal(extractAttr(img, 'fetchpriority'), null);
      }
    }
  });

  test('promotes first price-spread leader thumbnail when genuine deals and traps are empty or hidden', () => {
    for (const props of [
      {
        products: sampleProducts,
        dealRadar: {
          ...sampleDealRadar,
          genuineDeals: [],
          fakeSaleTraps: [],
        },
      },
      {
        products: sampleProducts,
        dealRadar: {
          ...sampleDealRadar,
          genuineDeals: [],
        },
        initialUrlState: { saleMode: 'genuine_sale_drops' as const },
      },
    ]) {
      const html = renderWorkspace('en', props);
      const imgs = extractImgTags(html);
      assert.ok(imgs.length >= 2);
      const eagerImgs = imgs.filter(
        (img) => extractAttr(img, 'loading') === 'eager'
      );
      const highPriorityImgs = imgs.filter(
        (img) => extractAttr(img, 'fetchpriority') === 'high'
      );
      assert.equal(eagerImgs.length, 1);
      assert.equal(highPriorityImgs.length, 1);
      assert.equal(
        extractAttr(eagerImgs[0]!, 'src'),
        'https://cdn.example.com/deals/spread-1.webp'
      );
      assert.equal(extractAttr(eagerImgs[0]!, 'fetchpriority'), 'high');
      assert.equal(extractAttr(eagerImgs[0]!, 'width'), '48');
      assert.equal(extractAttr(eagerImgs[0]!, 'height'), '48');
      for (const img of imgs) {
        if (
          extractAttr(img, 'src') !==
          'https://cdn.example.com/deals/spread-1.webp'
        ) {
          assert.equal(extractAttr(img, 'loading'), 'lazy');
          assert.equal(extractAttr(img, 'fetchpriority'), null);
        }
      }
    }
  });

  test('skips null or unsafe leading imageUrl values and cascades to the first renderable thumbnail', () => {
    // 1. Genuine deal 0 has null imageUrl -> promotes genuine deal 1.
    const secondGenuineHtml = renderWorkspace('vi', {
      products: sampleProducts,
      dealRadar: {
        ...sampleDealRadar,
        genuineDeals: [
          { ...sampleDealRadar.genuineDeals[0]!, imageUrl: null },
          sampleDealRadar.genuineDeals[1]!,
        ],
      },
    });
    const secondGenuineImgs = extractImgTags(secondGenuineHtml);
    const secondGenuineEager = secondGenuineImgs.filter(
      (img) => extractAttr(img, 'loading') === 'eager'
    );
    assert.equal(secondGenuineEager.length, 1);
    assert.equal(
      extractAttr(secondGenuineEager[0]!, 'src'),
      'https://cdn.example.com/deals/genuine-2.webp'
    );
    assert.equal(extractAttr(secondGenuineEager[0]!, 'fetchpriority'), 'high');

    // 2. All genuine deals have null/unsafe imageUrl -> cascades to trap 1.
    const cascadeTrapHtml = renderWorkspace('vi', {
      products: sampleProducts,
      dealRadar: {
        ...sampleDealRadar,
        genuineDeals: sampleDealRadar.genuineDeals.map((g, idx) => ({
          ...g,
          imageUrl: idx === 0 ? null : 'javascript:alert(1)',
        })),
      },
    });
    const cascadeTrapEager = extractImgTags(cascadeTrapHtml).filter(
      (img) => extractAttr(img, 'loading') === 'eager'
    );
    assert.equal(cascadeTrapEager.length, 1);
    assert.equal(
      extractAttr(cascadeTrapEager[0]!, 'src'),
      'https://cdn.example.com/deals/trap-1.webp'
    );
    assert.equal(extractAttr(cascadeTrapEager[0]!, 'fetchpriority'), 'high');

    // 3. Non-null dealRadar with empty arrays and empty thumbnail on ranked 0 -> promotes ranked 1.
    const cascadeRankedHtml = renderWorkspace('en', {
      products: [
        { ...sampleProducts[0]!, thumbnail: '' } as unknown as MasterProduct,
        sampleProducts[1]!,
        sampleProducts[2]!,
      ],
      dealRadar: {
        ...sampleDealRadar,
        genuineDeals: [],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      },
    });
    const cascadeRankedImgs = extractImgTags(cascadeRankedHtml);
    const cascadeRankedEager = cascadeRankedImgs.filter(
      (img) => extractAttr(img, 'loading') === 'eager'
    );
    assert.equal(cascadeRankedEager.length, 1);
    assert.equal(
      extractAttr(cascadeRankedEager[0]!, 'src'),
      'https://cdn.example.com/deals/ranked-2.webp'
    );
    assert.equal(extractAttr(cascadeRankedEager[0]!, 'fetchpriority'), 'high');
    assert.equal(extractAttr(cascadeRankedEager[0]!, 'width'), '80');
    assert.equal(extractAttr(cascadeRankedEager[0]!, 'height'), '80');
  });

  test('promotes first ranked deal card thumbnail (80x80) when Deal Radar is absent', () => {
    const html = renderWorkspace('vi', {
      products: sampleProducts,
      dealRadar: null,
    });
    const imgs = extractImgTags(html);
    assert.equal(imgs.length, 3);

    const eagerImgs = imgs.filter(
      (img) => extractAttr(img, 'loading') === 'eager'
    );
    const highPriorityImgs = imgs.filter(
      (img) => extractAttr(img, 'fetchpriority') === 'high'
    );
    assert.equal(eagerImgs.length, 1);
    assert.equal(highPriorityImgs.length, 1);
    assert.equal(
      extractAttr(eagerImgs[0]!, 'src'),
      'https://cdn.example.com/deals/ranked-1.webp'
    );
    assert.equal(extractAttr(eagerImgs[0]!, 'width'), '80');
    assert.equal(extractAttr(eagerImgs[0]!, 'height'), '80');

    for (const img of imgs.slice(1)) {
      assert.equal(extractAttr(img, 'loading'), 'lazy');
      assert.equal(extractAttr(img, 'fetchpriority'), null);
      assert.equal(extractAttr(img, 'width'), '80');
      assert.equal(extractAttr(img, 'height'), '80');
    }
  });

  test('source files keep conditional fetchPriority spread and contain zero em-dashes', () => {
    const thumbSrc = readFileSync(
      path.join(webSrcDir, 'components/elementary/ThumbImage.tsx'),
      'utf8'
    );
    const workspaceSrc = readFileSync(
      path.join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
      'utf8'
    );
    const preloadSpecSrc = readFileSync(
      path.join(webRootDir, 'e2e/image-preload.spec.ts'),
      'utf8'
    );

    assert.match(
      thumbSrc,
      /\.\.\.\(safeFetchPriority\s*\?\s*\{\s*fetchPriority:\s*safeFetchPriority\s*\}\s*:\s*\{\}\)/,
      'ThumbImage must forward fetchPriority via conditional spread'
    );
    assert.match(thumbSrc, /\bwidth=\{intrinsicSize\}/);
    assert.match(thumbSrc, /\bheight=\{intrinsicSize\}/);

    for (const [name, src] of [
      ['ThumbImage.tsx', thumbSrc],
      ['DealFinderWorkspace.tsx', workspaceSrc],
      ['image-preload.spec.ts', preloadSpecSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${name} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
