import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { compactCatalogCardProps } from '../compact-catalog-card';
import type { ProductCardProps } from '../ProductCard';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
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
    'Running ProductCard LCP imageLoading/fetchPriority & sizes suite (DOS/Rate#3924)...'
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

    // 1. Category listing positions 0, 1, 2+ via compactCatalogCardProps + SSR render
    const categoryGridCards = [0, 1, 2, 3].map((cardIndex) =>
      compactCatalogCardProps(
        baseCardProps({
          slug: `product-${cardIndex}`,
          href: `/laptops/product-${cardIndex}`,
          imageLoading: cardIndex < 2 ? 'eager' : undefined,
          fetchPriority: cardIndex === 0 ? 'high' : undefined,
        })
      )
    );

    assert.equal(categoryGridCards[0]!.imageLoading, 'eager');
    assert.equal(categoryGridCards[0]!.fetchPriority, 'high');
    assert.equal(categoryGridCards[1]!.imageLoading, 'eager');
    assert.equal(
      Object.hasOwn(categoryGridCards[1]!, 'fetchPriority'),
      false,
      'Card index 1 must omit fetchPriority from compacted props'
    );
    for (const idx of [2, 3]) {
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

    for (const locale of ['vi', 'en', 'cs'] as const) {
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
        card0Html.includes(locale === 'cs' ? '4,4' : '4.4'),
        `${locale} card 0 must keep 5-star halved expert score`
      );
      assert.equal(
        card0Html.includes('/10'),
        false,
        `${locale} card 0 must never render /10`
      );

      // Card 1: eager, no fetchpriority
      const card1Html = renderWithZeroConsoleErrors(
        locale,
        React.createElement(ProductCard, categoryGridCards[1]!)
      );
      const img1 = extractCardImgTag(card1Html);
      assert.ok(
        img1.includes('loading="eager"'),
        `${locale} card 1 must render loading="eager": ${img1}`
      );
      assert.doesNotMatch(
        img1,
        /\bfetchpriority=/i,
        `${locale} card 1 must not emit fetchPriority: ${img1}`
      );

      // Card 2+: lazy, no fetchpriority
      const card2Html = renderWithZeroConsoleErrors(
        locale,
        React.createElement(ProductCard, categoryGridCards[2]!)
      );
      const img2 = extractCardImgTag(card2Html);
      assert.ok(
        img2.includes('loading="lazy"'),
        `${locale} card 2 must render loading="lazy": ${img2}`
      );
      assert.doesNotMatch(
        img2,
        /\bfetchpriority=/i,
        `${locale} card 2 must not emit fetchPriority: ${img2}`
      );
    }

    // 2. Responsive sizes attribute matches .rate-product-card-media box (152px phone / 176px desktop)
    const squareImg = extractCardImgTag(
      renderWithZeroConsoleErrors(
        'vi',
        React.createElement(ProductCard, baseCardProps())
      )
    );
    assert.ok(
      squareImg.includes('sizes="(max-width: 767.98px) 152px, 176px"'),
      `Square multi-width device photo must use responsive 152px/176px sizes: ${squareImg}`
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
      landscapeImg.includes('sizes="(max-width: 767.98px) 228px, 264px"'),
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

    // 5. Static source wiring & RSC flight hygiene guards
    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    const cardSrc = readFileSync(
      join(webSrcDir, 'components/product/ProductCard.tsx'),
      'utf8'
    );
    const helperSrc = readFileSync(
      join(webSrcDir, 'components/product/compact-catalog-card.ts'),
      'utf8'
    );

    assert.match(
      pageSrc,
      /products\.map\(\(storedItem,\s*cardIndex\)\s*=>\s*\{/,
      'CategoryCatalogContent must track cardIndex on products.map'
    );
    assert.match(
      pageSrc,
      /imageLoading:\s*cardIndex\s*<\s*2\s*\?\s*'eager'\s*:\s*undefined/,
      'CategoryCatalogContent must pass eager loading for card index 0 and 1 only'
    );
    assert.match(
      pageSrc,
      /fetchPriority:\s*cardIndex\s*===\s*0\s*\?\s*'high'\s*:\s*undefined/,
      'CategoryCatalogContent must pass fetchPriority="high" for card index 0 only'
    );
    assert.ok(
      cardSrc.includes('...(safeFetchPriority'),
      'ProductCard must forward fetchPriority via conditional spread so React Flight never serializes "$undefined"'
    );
    assert.ok(
      cardSrc.includes('...(cardSizes ? { sizes: cardSizes } : {})'),
      'ProductCard must forward sizes via conditional spread so React Flight never serializes "$undefined"'
    );
    for (const [label, src] of [
      ['ProductCard.tsx', cardSrc],
      ['compact-catalog-card.ts', helperSrc],
      ['smartphones/page.tsx', pageSrc],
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
