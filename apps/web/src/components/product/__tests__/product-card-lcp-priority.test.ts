import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import * as sass from 'sass';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { deviceImageSrcSet } from '@/lib/device-images';
import { productImageUrl, usableImageUrls } from '@/lib/rate-domain-core';
import { compactCatalogCardProps } from '../compact-catalog-card';
import type { ProductCardProps } from '../ProductCard';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
} as const;

type Locale = keyof typeof LOCALE_MESSAGES;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function renderWithZeroConsoleErrors(
  locale: Locale,
  element: React.ReactElement
): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: LOCALE_MESSAGES[locale] as unknown as Record<
            string,
            unknown
          >,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        element
      )
    );
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error calls while rendering ProductCard (${locale}), got ${errors.length}`
    );
  }
}

function extractCardImgTag(html: string): string {
  const match = html.match(/<img\b[^>]*>/);
  assert.ok(match, `Expected rendered <img> tag in ProductCard HTML: ${html}`);
  return match[0];
}

function baseCardProps(
  overrides: Partial<ProductCardProps> = {}
): ProductCardProps {
  return {
    slug: 'apple-macbook-pro-m4-pro-14-inch-512gb',
    href: '/laptops/apple-macbook-pro-m4-pro-14-inch-512gb',
    categoryPath: '/laptops',
    name: 'MacBook Pro 14 M4 Pro 512GB',
    brand: 'Apple',
    thumbnail: '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
    userScore: 4.8,
    reviewCount: 42,
    expertScore: 8.8,
    radarSignal: EMPTY_RADAR_SIGNAL,
    minPrice: 49_990_000,
    maxPrice: 52_990_000,
    merchantCount: 5,
    verified: true,
    ...overrides,
  };
}

async function main() {
  console.log(
    'Running ProductCard LCP imageLoading/fetchPriority & sizes suite (DOS/Rate#3924, #4065, #4116)...'
  );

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
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    if (req === '@/components/compare/CompareQuickToggle') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'mock-compare-quick-toggle',
          }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: ProductCard } = await import('../ProductCard');

    // 1. Category listing Desktop Row 1 (0..2 eager, 3+ lazy) & firstThumbCardIndex
    //    via compactCatalogCardProps + SSR render
    const buildCatalogGridCards = (
      items: readonly {
        readonly thumbnail: string | null;
        readonly images?: readonly string[];
      }[]
    ) => {
      const firstThumbCardIndex = items.slice(0, 3).findIndex((item) => {
        const thumb = productImageUrl(item);
        return (
          thumb !== null &&
          (!thumb.startsWith('//') ||
            usableImageUrls(item.images).some((url) => !url.startsWith('//')))
        );
      });
      const cards = items.map((item, cardIndex) => {
        const thumb = productImageUrl(item);
        return compactCatalogCardProps(
          baseCardProps({
            slug: `product-${cardIndex}`,
            href: `/laptops/product-${cardIndex}`,
            thumbnail: thumb,
            imageFallbacks: Array.isArray(item.images)
              ? item.images
              : undefined,
            imageLoading:
              cardIndex === firstThumbCardIndex ||
              (cardIndex < 3 && deviceImageSrcSet(thumb) !== null)
                ? 'eager'
                : undefined,
            fetchPriority:
              cardIndex === firstThumbCardIndex ? 'high' : undefined,
          })
        );
      });
      return { firstThumbCardIndex, cards };
    };

    const validThumb =
      '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg';
    const { firstThumbCardIndex: standardFirstIdx, cards: categoryGridCards } =
      buildCatalogGridCards([
        { thumbnail: validThumb },
        { thumbnail: validThumb },
        { thumbnail: validThumb },
        { thumbnail: validThumb },
        { thumbnail: validThumb },
      ]);

    assert.equal(standardFirstIdx, 0);
    assert.equal(categoryGridCards[0]!.imageLoading, 'eager');
    assert.equal(categoryGridCards[0]!.fetchPriority, 'high');
    for (const idx of [1, 2]) {
      assert.equal(
        categoryGridCards[idx]!.imageLoading,
        'eager',
        `Desktop Row 1 card index ${idx} must keep imageLoading="eager"`
      );
      assert.equal(
        Object.hasOwn(categoryGridCards[idx]!, 'fetchPriority'),
        false,
        `Card index ${idx} must omit fetchPriority from compacted props`
      );
    }
    for (const idx of [3, 4]) {
      assert.equal(
        Object.hasOwn(categoryGridCards[idx]!, 'imageLoading'),
        false,
        `Card index ${idx} must omit default imageLoading from compacted props`
      );
      assert.equal(
        Object.hasOwn(categoryGridCards[idx]!, 'fetchPriority'),
        false,
        `Card index ${idx} must omit fetchPriority from compacted props`
      );
    }

    for (const locale of ['vi', 'en'] as const) {
      // Card 0: eager + fetchpriority="high"
      const card0Html = renderWithZeroConsoleErrors(
        locale,
        React.createElement(ProductCard, categoryGridCards[0]!)
      );
      const img0 = extractCardImgTag(card0Html);
      assert.ok(
        img0.includes('loading="eager"'),
        `${locale} card 0 must render loading="eager": ${img0}`
      );
      assert.match(
        img0,
        /\bfetchpriority="high"/i,
        `${locale} card 0 must render fetchPriority="high": ${img0}`
      );
      assert.ok(
        img0.indexOf('loading="eager"') < img0.indexOf(' src="'),
        `${locale} card 0 loading must appear before src`
      );
      assert.ok(
        img0.search(/\bfetchpriority="high"/i) < img0.indexOf(' src="'),
        `${locale} card 0 fetchPriority must appear before src`
      );
      // 5-star rating invariant: expertScore 8.8 renders as 4.4 / 4,4, never /10
      assert.ok(
        card0Html.includes('4.4'),
        `${locale} card 0 must keep 5-star halved expert score`
      );
      assert.equal(
        card0Html.includes('/10'),
        false,
        `${locale} card 0 must never render /10`
      );

      // Cards 1 and 2 (Desktop Row 1): eager, no fetchpriority
      for (const idx of [1, 2]) {
        const row1Html = renderWithZeroConsoleErrors(
          locale,
          React.createElement(ProductCard, categoryGridCards[idx]!)
        );
        const row1Img = extractCardImgTag(row1Html);
        assert.ok(
          row1Img.includes('loading="eager"'),
          `${locale} card ${idx} must render loading="eager": ${row1Img}`
        );
        assert.doesNotMatch(
          row1Img,
          /\bfetchpriority=/i,
          `${locale} card ${idx} must not emit fetchPriority: ${row1Img}`
        );
      }

      // Cards 3+: lazy, no fetchpriority
      for (const idx of [3, 4]) {
        const belowRow1Html = renderWithZeroConsoleErrors(
          locale,
          React.createElement(ProductCard, categoryGridCards[idx]!)
        );
        const belowRow1Img = extractCardImgTag(belowRow1Html);
        assert.ok(
          belowRow1Img.includes('loading="lazy"'),
          `${locale} card ${idx} must render loading="lazy": ${belowRow1Img}`
        );
        assert.doesNotMatch(
          belowRow1Img,
          /\bfetchpriority=/i,
          `${locale} card ${idx} must not emit fetchPriority: ${belowRow1Img}`
        );
      }
    }

    // 1b. fetchPriority="high" fallback within Row 1 when card 0 (or cards 0..1) lack a thumbnail
    const fallbackCard1 = buildCatalogGridCards([
      { thumbnail: null, images: [] },
      { thumbnail: validThumb },
      { thumbnail: validThumb },
      { thumbnail: validThumb },
    ]);
    assert.equal(fallbackCard1.firstThumbCardIndex, 1);
    assert.equal(Object.hasOwn(fallbackCard1.cards[0]!, 'imageLoading'), false);
    assert.equal(
      Object.hasOwn(fallbackCard1.cards[0]!, 'fetchPriority'),
      false
    );
    assert.equal(fallbackCard1.cards[1]!.imageLoading, 'eager');
    assert.equal(fallbackCard1.cards[1]!.fetchPriority, 'high');
    assert.equal(fallbackCard1.cards[2]!.imageLoading, 'eager');
    assert.equal(
      Object.hasOwn(fallbackCard1.cards[2]!, 'fetchPriority'),
      false
    );
    assert.equal(Object.hasOwn(fallbackCard1.cards[3]!, 'imageLoading'), false);
    assert.equal(
      Object.hasOwn(fallbackCard1.cards[3]!, 'fetchPriority'),
      false
    );
    const fallbackCard1Card0Html = renderWithZeroConsoleErrors(
      'vi',
      React.createElement(ProductCard, fallbackCard1.cards[0]!)
    );
    assert.equal(fallbackCard1Card0Html.includes('<img'), false);
    const fallbackCard1Img = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(ProductCard, fallbackCard1.cards[1]!)
      )
    );
    assert.ok(fallbackCard1Img.includes('loading="eager"'));
    assert.match(fallbackCard1Img, /\bfetchpriority="high"/i);
    assert.ok(
      fallbackCard1Img.search(/\bfetchpriority="high"/i) <
        fallbackCard1Img.indexOf(' src="')
    );

    const fallbackCard2 = buildCatalogGridCards([
      { thumbnail: 'javascript:alert(1)', images: [] },
      { thumbnail: null, images: [] },
      { thumbnail: null, images: [validThumb] },
      { thumbnail: validThumb },
    ]);
    assert.equal(fallbackCard2.firstThumbCardIndex, 2);
    assert.equal(fallbackCard2.cards[2]!.imageLoading, 'eager');
    assert.equal(fallbackCard2.cards[2]!.fetchPriority, 'high');
    assert.equal(Object.hasOwn(fallbackCard2.cards[3]!, 'imageLoading'), false);
    assert.equal(
      Object.hasOwn(fallbackCard2.cards[3]!, 'fetchPriority'),
      false
    );
    const fallbackCard2Img = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'en',
        React.createElement(ProductCard, fallbackCard2.cards[2]!)
      )
    );
    assert.ok(fallbackCard2Img.includes('loading="eager"'));
    assert.match(fallbackCard2Img, /\bfetchpriority="high"/i);

    // Protocol-relative `//...` thumbnail with no fallback images is dropped to
    // ImagePlaceholder by ProductImage, so fetchPriority="high" must skip card 0
    // and promote card 1.
    const protoRelativeFallback = buildCatalogGridCards([
      { thumbnail: '//cdn.example.com/proto-rel.jpg', images: [] },
      { thumbnail: validThumb },
      { thumbnail: validThumb },
      { thumbnail: validThumb },
    ]);
    assert.equal(protoRelativeFallback.firstThumbCardIndex, 1);
    assert.equal(
      Object.hasOwn(protoRelativeFallback.cards[0]!, 'fetchPriority'),
      false
    );
    assert.equal(protoRelativeFallback.cards[1]!.imageLoading, 'eager');
    assert.equal(protoRelativeFallback.cards[1]!.fetchPriority, 'high');
    const protoRelCard0Html = renderWithZeroConsoleErrors(
      'vi',
      React.createElement(ProductCard, protoRelativeFallback.cards[0]!)
    );
    assert.equal(protoRelCard0Html.includes('<img'), false);
    const protoRelCard1Img = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(ProductCard, protoRelativeFallback.cards[1]!)
      )
    );
    assert.ok(protoRelCard1Img.includes('loading="eager"'));
    assert.match(protoRelCard1Img, /\bfetchpriority="high"/i);

    // Protocol-relative `//...` thumbnail WITH a valid fallback image still renders
    // an <img> via ProductImage fallbackSrcs, so card 0 keeps fetchPriority="high".
    const protoRelWithFallback = buildCatalogGridCards([
      {
        thumbnail: '//cdn.example.com/proto-rel.jpg',
        images: [validThumb],
      },
      { thumbnail: validThumb },
      { thumbnail: validThumb },
    ]);
    assert.equal(protoRelWithFallback.firstThumbCardIndex, 0);
    assert.equal(protoRelWithFallback.cards[0]!.fetchPriority, 'high');
    const protoRelWithFallbackImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(ProductCard, protoRelWithFallback.cards[0]!)
      )
    );
    assert.ok(protoRelWithFallbackImg.includes('loading="eager"'));
    assert.match(protoRelWithFallbackImg, /\bfetchpriority="high"/i);

    // When all Row 1 cards (0..2) lack thumbnails, no card gets fetchPriority="high"
    // and card 3 stays lazy.
    const noRow1Thumb = buildCatalogGridCards([
      { thumbnail: null, images: [] },
      { thumbnail: null, images: [] },
      { thumbnail: null, images: [] },
      { thumbnail: validThumb },
    ]);
    assert.equal(noRow1Thumb.firstThumbCardIndex, -1);
    assert.equal(Object.hasOwn(noRow1Thumb.cards[3]!, 'imageLoading'), false);
    assert.equal(Object.hasOwn(noRow1Thumb.cards[3]!, 'fetchPriority'), false);
    const noRow1Card3Img = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'en',
        React.createElement(ProductCard, noRow1Thumb.cards[3]!)
      )
    );
    assert.ok(noRow1Card3Img.includes('loading="lazy"'));
    assert.doesNotMatch(noRow1Card3Img, /\bfetchpriority=/i);

    // 1c. External third-party retail CDN images in Desktop Row 1 are never eager unless primary LCP card (DOS/Rate#4116)
    const externalCellphonesThumb =
      'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358/q:90/plain/https://cellphones.com.vn/media/catalog/product/i/p/iphone-16-pro-max.jpg';
    const externalViettelThumb =
      'https://cdn1.viettelstore.vn/Images/Product/ProductImage/1778159146.jpeg';
    assert.equal(deviceImageSrcSet(externalCellphonesThumb), null);
    assert.equal(deviceImageSrcSet(externalViettelThumb), null);
    assert.notEqual(deviceImageSrcSet(validThumb), null);

    const mixedRow1External = buildCatalogGridCards([
      { thumbnail: validThumb },
      { thumbnail: externalCellphonesThumb },
      { thumbnail: externalViettelThumb },
      { thumbnail: validThumb },
    ]);
    assert.equal(mixedRow1External.firstThumbCardIndex, 0);
    assert.equal(mixedRow1External.cards[0]!.imageLoading, 'eager');
    assert.equal(mixedRow1External.cards[0]!.fetchPriority, 'high');
    for (const idx of [1, 2, 3]) {
      assert.equal(
        Object.hasOwn(mixedRow1External.cards[idx]!, 'imageLoading'),
        false,
        `Non-primary card ${idx} with external CDN or below Row 1 must omit eager imageLoading`
      );
      assert.equal(
        Object.hasOwn(mixedRow1External.cards[idx]!, 'fetchPriority'),
        false,
        `Non-primary card ${idx} must omit fetchPriority`
      );
    }
    for (const locale of ['vi', 'en'] as const) {
      for (const idx of [1, 2]) {
        const extCardImg = extractCardImgTag(
          renderWithZeroConsoleErrors(
            locale,
            React.createElement(ProductCard, mixedRow1External.cards[idx]!)
          )
        );
        assert.ok(
          extCardImg.includes('loading="lazy"'),
          `${locale} non-primary external CDN card ${idx} must render loading="lazy" so React 19 never hoists <link rel="preload" as="image">: ${extCardImg}`
        );
        assert.doesNotMatch(
          extCardImg,
          /\bfetchpriority=/i,
          `${locale} non-primary external CDN card ${idx} must not emit fetchPriority: ${extCardImg}`
        );
      }
    }

    // When the primary LCP card itself uses an external CDN URL, it keeps eager + fetchPriority="high",
    // while secondary external CDN cards in Row 1 stay lazy and local WebP rendition cards in Row 1 stay eager.
    const primaryExternalRow1 = buildCatalogGridCards([
      { thumbnail: externalCellphonesThumb },
      { thumbnail: externalViettelThumb },
      { thumbnail: validThumb },
    ]);
    assert.equal(primaryExternalRow1.firstThumbCardIndex, 0);
    assert.equal(primaryExternalRow1.cards[0]!.imageLoading, 'eager');
    assert.equal(primaryExternalRow1.cards[0]!.fetchPriority, 'high');
    assert.equal(
      Object.hasOwn(primaryExternalRow1.cards[1]!, 'imageLoading'),
      false,
      'Secondary external CDN card 1 must stay lazy when card 0 is already primary LCP candidate'
    );
    assert.equal(
      primaryExternalRow1.cards[2]!.imageLoading,
      'eager',
      'Row 1 card 2 with local pre-sized WebP rendition must keep eager loading'
    );
    assert.equal(
      Object.hasOwn(primaryExternalRow1.cards[2]!, 'fetchPriority'),
      false
    );

    // When card 0 lacks a thumbnail and cards 1..2 use external CDN URLs, only promoted card 1 is eager + high.
    const promotedExternalCard1 = buildCatalogGridCards([
      { thumbnail: null, images: [] },
      { thumbnail: externalCellphonesThumb },
      { thumbnail: externalViettelThumb },
    ]);
    assert.equal(promotedExternalCard1.firstThumbCardIndex, 1);
    assert.equal(
      Object.hasOwn(promotedExternalCard1.cards[0]!, 'imageLoading'),
      false
    );
    assert.equal(promotedExternalCard1.cards[1]!.imageLoading, 'eager');
    assert.equal(promotedExternalCard1.cards[1]!.fetchPriority, 'high');
    assert.equal(
      Object.hasOwn(promotedExternalCard1.cards[2]!, 'imageLoading'),
      false
    );

    // 2. Responsive sizes attribute matches .rate-product-card-media box (148px phone / 156px desktop)
    const squareImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(ProductCard, baseCardProps())
      )
    );
    assert.ok(
      squareImg.includes('sizes="(max-width: 767.98px) 148px, 156px"'),
      `Square multi-width device photo must use responsive 148px/156px sizes: ${squareImg}`
    );
    assert.ok(
      squareImg.indexOf('sizes=') < squareImg.indexOf(' src="') &&
        squareImg.search(/\bsrcset=/i) < squareImg.indexOf(' src="'),
      'sizes and srcset must precede src'
    );

    const landscapeImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({
            thumbnail: '/img/devices/samsung-galaxy-buds3-pro.jpg',
          })
        )
      )
    );
    assert.ok(
      landscapeImg.includes('sizes="(max-width: 767.98px) 222px, 234px"'),
      `Landscape multi-width device photo must scale sizes by aspect ratio: ${landscapeImg}`
    );

    const single1xImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({
            thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
          })
        )
      )
    );
    assert.ok(
      single1xImg.includes(' 1x"'),
      `Single-width local device photo keeps 1x srcset: ${single1xImg}`
    );
    assert.equal(
      single1xImg.includes('sizes='),
      false,
      `1x srcset photo must not emit redundant sizes attribute: ${single1xImg}`
    );

    const externalCdnImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({
            thumbnail: 'https://cdn.example.com/phone.webp',
          })
        )
      )
    );
    assert.equal(
      externalCdnImg.includes('sizes='),
      false,
      `External photo without srcset must not emit unused sizes attribute: ${externalCdnImg}`
    );

    // 3. Direct ProductCard fetchPriority low/auto & runtime defensive guards
    const lowImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({ fetchPriority: 'low' })
        )
      )
    );
    assert.match(lowImg, /\bfetchpriority="low"/i);
    assert.ok(lowImg.includes('loading="lazy"'));

    const autoImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({ fetchPriority: 'auto' })
        )
      )
    );
    assert.match(autoImg, /\bfetchpriority="auto"/i);

    const hostileDirectImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(
          ProductCard,
          baseCardProps({
            imageLoading: 'EAGER' as unknown as 'eager',
            fetchPriority: 'urgent' as unknown as 'high',
          })
        )
      )
    );
    assert.ok(
      hostileDirectImg.includes('loading="lazy"'),
      'Invalid imageLoading must fall back to lazy'
    );
    assert.doesNotMatch(
      hostileDirectImg,
      /\bfetchpriority=/i,
      'Invalid fetchPriority must be dropped'
    );

    // 4. compactCatalogCardProps omission & sanitization rules
    const compactedDefaults = compactCatalogCardProps(
      baseCardProps({ imageLoading: 'lazy', fetchPriority: 'auto' })
    );
    assert.equal(
      Object.hasOwn(compactedDefaults, 'imageLoading'),
      false,
      'compactCatalogCardProps must omit default imageLoading="lazy"'
    );
    assert.equal(
      Object.hasOwn(compactedDefaults, 'fetchPriority'),
      false,
      'compactCatalogCardProps must omit default fetchPriority="auto"'
    );

    const compactedLow = compactCatalogCardProps(
      baseCardProps({ imageLoading: 'eager', fetchPriority: 'low' })
    );
    assert.equal(compactedLow.imageLoading, 'eager');
    assert.equal(compactedLow.fetchPriority, 'low');

    const compactedInvalid = compactCatalogCardProps({
      ...baseCardProps(),
      imageLoading: 'fast' as unknown as 'eager',
      fetchPriority: 'critical' as unknown as 'high',
    });
    assert.equal(Object.hasOwn(compactedInvalid, 'imageLoading'), false);
    assert.equal(Object.hasOwn(compactedInvalid, 'fetchPriority'), false);

    // Null thumbnail renders ImagePlaceholder without <img> and drops image hints in compaction
    const nullThumbProps = compactCatalogCardProps(
      baseCardProps({
        thumbnail: null,
        imageLoading: 'eager',
        fetchPriority: 'high',
      })
    );
    assert.equal(
      Object.hasOwn(nullThumbProps, 'imageLoading'),
      false,
      'compactCatalogCardProps must omit imageLoading when thumbnail is null'
    );
    assert.equal(
      Object.hasOwn(nullThumbProps, 'fetchPriority'),
      false,
      'compactCatalogCardProps must omit fetchPriority when thumbnail is null'
    );
    const nullThumbHtml = renderWithZeroConsoleErrors(
      'vi',
      React.createElement(
        ProductCard,
        baseCardProps({
          thumbnail: null,
          imageLoading: 'eager',
          fetchPriority: 'high',
        })
      )
    );
    assert.equal(
      nullThumbHtml.includes('<img'),
      false,
      'ProductCard with null thumbnail must render ImagePlaceholder instead of <img>'
    );

    // Prototype-inherited imageLoading / fetchPriority must be ignored by compactCatalogCardProps
    const inheritedProto = {
      imageLoading: 'eager',
      fetchPriority: 'high',
    };
    const inheritedProps = Object.assign(
      Object.create(inheritedProto) as Record<string, unknown>,
      baseCardProps()
    ) as unknown as ProductCardProps;
    const compactedInherited = compactCatalogCardProps(inheritedProps);
    assert.equal(
      Object.hasOwn(compactedInherited, 'imageLoading'),
      false,
      'compactCatalogCardProps must ignore prototype-inherited imageLoading'
    );
    assert.equal(
      Object.hasOwn(compactedInherited, 'fetchPriority'),
      false,
      'compactCatalogCardProps must ignore prototype-inherited fetchPriority'
    );

    // 5. Static source wiring, offscreen catalog containment & RSC flight hygiene guards
    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    const catalogPartialPath = join(webSrcDir, 'app/style/scss/_catalog.scss');
    const catalogEntryPath = join(webSrcDir, 'app/style/scss/catalog.scss');
    const styleEntryPath = join(webSrcDir, 'app/style/scss/style.scss');
    const catalogPartialSrc = readFileSync(catalogPartialPath, 'utf8');
    const cardSrc = readFileSync(
      join(webSrcDir, 'components/product/ProductCard.tsx'),
      'utf8'
    );
    const helperSrc = readFileSync(
      join(webSrcDir, 'components/product/compact-catalog-card.ts'),
      'utf8'
    );
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.match(
      pageSrc,
      /import\s+\{\s*deviceImageSrcSet\s*\}\s+from\s+['"]@\/lib\/device-images['"]\s*;/,
      'smartphones/page.tsx must import deviceImageSrcSet from @/lib/device-images'
    );
    assert.match(
      pageSrc,
      /const\s+firstThumbCardIndex\s*=\s*products\s*\.slice\(\s*0\s*,\s*3\s*\)\s*\.findIndex\(\s*\(\s*item\s*\)\s*=>\s*\{[\s\S]*?const\s+thumb\s*=\s*productImageUrl\(\s*item\s*\);[\s\S]*?!thumb\.startsWith\(\s*'\/\/'\s*\)\s*\|\|[\s\S]*?usableImageUrls\(\s*item\.images\s*\)\.some\(\s*\(\s*url\s*\)\s*=>\s*!url\.startsWith\(\s*'\/\/'\s*\)\s*\)/,
      'CategoryCatalogContent must pre-compute firstThumbCardIndex across Desktop Row 1 cards 0..2 with ProductImage protocol-relative parity'
    );
    assert.match(
      pageSrc,
      /products\.map\(\(storedItem,\s*cardIndex\)\s*=>\s*\{/,
      'CategoryCatalogContent must track cardIndex on products.map'
    );
    assert.match(
      pageSrc,
      /imageLoading:\s*cardIndex\s*===\s*firstThumbCardIndex\s*\|\|\s*\(\s*cardIndex\s*<\s*3\s*&&\s*deviceImageSrcSet\(\s*thumb\s*\)\s*!==\s*null\s*\)\s*\?\s*'eager'\s*:\s*undefined/,
      'CategoryCatalogContent must restrict eager imageLoading to firstThumbCardIndex or Row 1 cards with local pre-sized WebP renditions (DOS/Rate#4116)'
    );
    assert.match(
      pageSrc,
      /fetchPriority:\s*cardIndex\s*===\s*firstThumbCardIndex\s*\?\s*'high'\s*:\s*undefined/,
      'CategoryCatalogContent must pass fetchPriority="high" for firstThumbCardIndex only'
    );

    const compiledCatalog = sass.compile(catalogEntryPath, {
      style: 'compressed',
    }).css;
    const compiledGlobal = sass.compile(styleEntryPath, {
      style: 'compressed',
    }).css;
    const catalogBytes = Buffer.byteLength(compiledCatalog, 'utf8');
    assert.ok(
      catalogBytes > 500 && catalogBytes <= 4_000,
      `compiled catalog.scss (${catalogBytes} B) must stay <= 4,000 B`
    );
    assert.match(
      compiledCatalog,
      /@media screen\{\.rate-catalog-grid \.rate-product-card\{contain:layout style\}\.rate-catalog-grid>div:nth-child\(n\+7\)\{content-visibility:auto;contain-intrinsic-size:auto 560px;contain-intrinsic-block-size:auto 560px\}\}@media screen and \(max-width: 640px\)\{\.rate-catalog-grid>div:nth-child\(n\+5\)\{content-visibility:auto;contain-intrinsic-size:auto 340px;contain-intrinsic-block-size:auto 340px\}\}/,
      'compiled catalog.scss must scope card contain and offscreen content-visibility with contain-intrinsic-block-size inside @media screen'
    );
    assert.equal(
      compiledGlobal.includes('.rate-catalog-grid'),
      false,
      'global style.scss must have 0 B impact from route-scoped .rate-catalog-grid rules'
    );

    assert.ok(
      cardSrc.includes('...(safeFetchPriority'),
      'ProductCard must forward fetchPriority via conditional spread so React Flight never serializes "$undefined"'
    );
    assert.ok(
      cardSrc.includes('...(cardSizes ? { sizes: cardSizes } : {})'),
      'ProductCard must forward sizes via conditional spread so React Flight never serializes "$undefined"'
    );
    assert.match(
      cardSrc,
      /<ProductImage[\s\S]*?\bfallbackCategory=\{categoryPath\}[\s\S]*?\/>/,
      'ProductCard must pass primitive fallbackCategory={categoryPath} to ProductImage instead of serializing <ImagePlaceholder /> JSX across RSC boundary (DOS/Rate#4125)'
    );
    assert.ok(
      cardSrc.includes(
        '...(entityType ? { fallbackEntityType: entityType } : {})'
      ),
      'ProductCard must forward fallbackEntityType via conditional spread when entityType is present (DOS/Rate#4125)'
    );
    assert.doesNotMatch(
      cardSrc,
      /<ProductImage[\s\S]*?\bfallback=\{[\s\S]*?\/>/,
      'ProductCard must not pass JSX fallback={<ImagePlaceholder ... />} to ProductImage (DOS/Rate#4125)'
    );
    for (const [label, src] of [
      ['ProductCard.tsx', cardSrc],
      ['compact-catalog-card.ts', helperSrc],
      ['smartphones/page.tsx', pageSrc],
      ['_catalog.scss', catalogPartialSrc],
      ['product-card-lcp-priority.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.log('✅ product-card-lcp-priority suite passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
