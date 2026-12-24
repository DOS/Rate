import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { pickClientMessages } from '@/lib/client-messages';
import type { ItemCatalogRow } from '@/lib/item-directory';
import type { LeaderboardHubCategoryPreview } from '@/lib/leaderboard-hub';
import { isOfficialLogoUrl, officialLogoUrl } from '@/lib/place-photo-bridge';
import {
  isLikelyLogoImageUrl,
  isPlaceCoverDisplayedSrc,
  isPlaceHeroCover,
} from '@/lib/product-gallery';
import ProductImage from '@/components/elementary/ProductImage';
import { productImageUrl } from '@/lib/rate-domain-core';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import {
  expandCatalogGridCardItem,
  toCatalogGridCardItem,
} from '@/components/catalog/catalog-grid-item';
import {
  compactCatalogCardProduct,
  compactCatalogCardProps,
} from '../compact-catalog-card';
import ProductHeroGallery from '../ProductHeroGallery';
import type { ProductCardProps } from '../ProductCard';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(webSrcDir, '../locales');

const EN_MESSAGES = JSON.parse(
  readFileSync(join(localesDir, 'en.json'), 'utf8')
) as Record<string, unknown>;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

function normalizeDynamicIdsAndMarkers(html: string): string {
  return html
    .replace(/\s+data-leaderboard-hub-facade="true"/g, '')
    .replace(/\baria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
    .replace(
      /\bid="[^"]*"(?=[^>]*data-testid="category-picker-popover")/g,
      'id="POPOVER_ID"'
    );
}

function withPatchedModules<T>(fn: () => Promise<T>): Promise<T> {
  const mod = Module as unknown as {
    _extensions?: Record<string, (m: { exports: unknown }) => void>;
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const cssProxy = new Proxy(
    {},
    { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
  );
  const origLoad = mod._load;
  const origCssExt = mod._extensions?.['.css'];
  if (mod._extensions && !mod._extensions['.css']) {
    mod._extensions['.css'] = (m) => {
      m.exports = cssProxy;
    };
  }
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('.css') || req.endsWith('.scss')) {
      return { __esModule: true, default: cssProxy };
    }
    if (req === 'next/navigation') {
      return { useSearchParams: () => new URLSearchParams() };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: boolean | null;
          children?: React.ReactNode;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    if (req === '@/components/compare/CompareQuickToggle') {
      return {
        __esModule: true,
        default: () => React.createElement('button', { type: 'button' }, '+'),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return fn().finally(() => {
    mod._load = origLoad;
    if (mod._extensions && !origCssExt) {
      delete mod._extensions['.css'];
    }
  });
}

function baseCardProps(
  overrides: Partial<ProductCardProps> = {}
): ProductCardProps {
  return {
    slug: 'sample-item',
    href: '/hotels/sample-item',
    categoryPath: '/hotels',
    name: 'Sample Hotel',
    brand: 'Sample Group',
    thumbnail: 'https://cdn.example.com/hotel-cover.webp',
    userScore: 4.7,
    reviewCount: 42,
    expertScore: 8.8,
    radarSignal: EMPTY_RADAR_SIGNAL,
    minPrice: 2_500_000,
    maxPrice: 3_500_000,
    merchantCount: 1,
    verified: true,
    ...overrides,
  };
}

describe('Place and hotel cover photo object-cover framing (DOS/Rate#4734)', () => {
  it('frames place cover photos with object-cover on LeaderboardHubSsrFacade and LeaderboardHubShell with 1:1 SSR parity while keeping hardware object-contain', async () => {
    await withPatchedModules(async () => {
      const [
        { default: LeaderboardHubSsrFacade },
        { default: LeaderboardHubShell },
      ] = await Promise.all([
        import('@/components/leaderboard/LeaderboardHubSsrFacade'),
        import('@/components/leaderboard/LeaderboardHubShell'),
      ]);

      const previews: readonly LeaderboardHubCategoryPreview[] = [
        {
          slug: 'hotels' as CanonicalCategorySlug,
          totalCount: 14,
          viewCount: 1200,
          activityScore: 100,
          items: [
            {
              id: 'h1',
              slug: 'intercontinental-danang',
              name: 'InterContinental Danang',
              brand: 'IHG',
              productHref: '/hotels/intercontinental-danang',
              thumbnail: 'https://cdn.example.com/danang-hotel.webp',
              userScore5: 4.9,
              authenticCount: 30,
              expertScore10: 9.2,
              priceText: '8.500.000 d',
            },
            {
              id: 'h2',
              slug: 'hotel-without-photo',
              name: 'Hotel Without Photo',
              brand: 'Local',
              productHref: '/hotels/hotel-without-photo',
              thumbnail: '',
              userScore5: 4.4,
              authenticCount: 12,
              expertScore10: null,
              priceText: null,
            },
          ],
        },
        {
          slug: 'restaurants' as CanonicalCategorySlug,
          totalCount: 10,
          viewCount: 900,
          activityScore: 80,
          items: [
            {
              id: 'r1',
              slug: 'anan-saigon',
              name: 'Anan Saigon',
              brand: 'Anan',
              productHref: '/restaurants/anan-saigon',
              thumbnail: 'https://cdn.example.com/anan.webp',
              userScore5: 4.8,
              authenticCount: 25,
              expertScore10: 9.0,
              priceText: null,
            },
          ],
        },
        {
          slug: 'cafes' as CanonicalCategorySlug,
          totalCount: 8,
          viewCount: 700,
          activityScore: 60,
          items: [
            {
              id: 'c1',
              slug: 'the-workshop-coffee',
              name: 'The Workshop Coffee',
              brand: 'Workshop',
              productHref: '/cafes/the-workshop-coffee',
              thumbnail: 'https://cdn.example.com/workshop.webp',
              userScore5: 4.6,
              authenticCount: 18,
              expertScore10: null,
              priceText: null,
            },
          ],
        },
        {
          slug: 'smartphones' as CanonicalCategorySlug,
          totalCount: 20,
          viewCount: 2500,
          activityScore: 150,
          items: [
            {
              id: 'p1',
              slug: 'iphone-16-pro-max',
              name: 'iPhone 16 Pro Max',
              brand: 'Apple',
              productHref: '/smartphones/iphone-16-pro-max',
              thumbnail: '/img/devices/iphone-16-pro-max.webp',
              userScore5: 4.8,
              authenticCount: 50,
              expertScore10: 9.1,
              priceText: '29.990.000 d',
            },
          ],
        },
        {
          slug: 'laptops' as CanonicalCategorySlug,
          totalCount: 12,
          viewCount: 1500,
          activityScore: 90,
          items: [
            {
              id: 'l1',
              slug: 'macbook-pro-14',
              name: 'MacBook Pro 14',
              brand: 'Apple',
              productHref: '/laptops/macbook-pro-14',
              thumbnail: '/img/devices/macbook-pro-14.webp',
              userScore5: 4.9,
              authenticCount: 22,
              expertScore10: 9.3,
              priceText: '39.990.000 d',
            },
          ],
        },
      ];

      const categoryCounts = {
        hotels: 14,
        restaurants: 10,
        cafes: 8,
        smartphones: 20,
        laptops: 12,
      };
      const messages = pickClientMessages(EN_MESSAGES, 'leaderboard');

      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubSsrFacade, {
            categoryCounts,
            hubPreviews: previews,
            initialView: 'hub',
            locale: 'en',
          })
        )
      );
      const shellHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubShell, {
            categoryCounts,
            hubPreviews: previews,
            initialView: 'hub',
            locale: 'en',
          })
        )
      );

      assert.equal(
        normalizeDynamicIdsAndMarkers(facadeHtml),
        normalizeDynamicIdsAndMarkers(shellHtml),
        'LeaderboardHubSsrFacade and LeaderboardHubShell must produce 1:1 identical SSR HTML for place and hardware cards'
      );

      const sliceCard = (slug: string): string => {
        const start = facadeHtml.indexOf(`data-testid="hub-card-${slug}"`);
        assert.ok(start > -1, `Missing hub-card-${slug}`);
        const end = facadeHtml.indexOf('</article>', start);
        return facadeHtml.slice(start, end);
      };

      for (const placeSlug of ['hotels', 'restaurants', 'cafes'] as const) {
        const card = sliceCard(placeSlug);
        assert.match(
          card,
          /class="[^"]*hubThumbLink[^"]*hubThumbLinkCover[^"]*overflow-hidden[^"]*"/,
          `${placeSlug}: place thumbnail wrapper must use hubThumbLinkCover + overflow-hidden`
        );
        assert.match(
          card,
          /<img\b[^>]*class="h-full w-full object-cover"[^>]*>/,
          `${placeSlug}: real place thumbnail must render with h-full w-full object-cover`
        );
      }

      // Missing thumbnail in hotels keeps untouched icon fallback without hubThumbLinkCover.
      const hotelsCard = sliceCard('hotels');
      const noPhotoRowIdx = hotelsCard.indexOf('Hotel Without Photo');
      const secondRowStart = hotelsCard.lastIndexOf(
        'data-testid="hub-item-row"',
        noPhotoRowIdx
      );
      const noPhotoSlice = hotelsCard.slice(secondRowStart, noPhotoRowIdx);
      assert.match(noPhotoSlice, /rate-image-placeholder/);
      assert.doesNotMatch(noPhotoSlice, /hubThumbLinkCover/);

      for (const hardwareSlug of ['smartphones', 'laptops'] as const) {
        const card = sliceCard(hardwareSlug);
        assert.match(
          card,
          /<img\b[^>]*class="max-h-full max-w-full object-contain"[^>]*>/,
          `${hardwareSlug}: hardware thumbnail must stay object-contain`
        );
        assert.doesNotMatch(
          card,
          /object-cover/,
          `${hardwareSlug}: hardware card must never use object-cover`
        );
      }
    });
  });

  it('frames place cover photos with object-cover on ProductCard while keeping hardware and organizations object-contain', async () => {
    await withPatchedModules(async () => {
      const { default: ProductCard } = await import('../ProductCard');

      const renderCard = (overrides: Partial<ProductCardProps>) =>
        renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              messages: EN_MESSAGES,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(ProductCard, baseCardProps(overrides))
          )
        );

      for (const slug of ['hotels', 'restaurants', 'cafes'] as const) {
        const html = renderCard({
          categoryPath: `/${slug}`,
          href: `/${slug}/sample`,
        });
        assert.match(
          html,
          /class="rate-product-card-media-link is-place-cover overflow-hidden"/,
          `${slug}: ProductCard media link must use is-place-cover + overflow-hidden`
        );
        assert.match(
          html,
          /<img\b[^>]*class="h-full w-full object-cover"[^>]*>/,
          `${slug}: ProductCard cover photo must render with h-full w-full object-cover`
        );
      }

      // Place card with missing thumbnail keeps icon fallback untouched.
      const placeNoThumb = renderCard({
        categoryPath: '/hotels',
        thumbnail: null,
      });
      assert.match(placeNoThumb, /class="rate-product-card-media-link"/);
      assert.doesNotMatch(placeNoThumb, /is-place-cover/);
      assert.match(placeNoThumb, /rate-image-placeholder/);

      // Place card whose thumbnail is an official logo (SVG, logo/icon URL, or metadata marker) stays object-contain.
      assert.equal(isLikelyLogoImageUrl('/img/logos/highlands.png'), true);
      assert.equal(
        isLikelyLogoImageUrl('https://cdn.example.com/brand-logo.webp'),
        true
      );
      assert.equal(
        isLikelyLogoImageUrl('https://cdn.example.com/mark.svg?v=1'),
        true
      );
      // Pinned official logo URLs from set-official-logos.ts
      for (const pinnedLogo of [
        'https://thecoffeehouse.com/icon/tch-app-icon.png',
        'https://starbucks.vn/assets/images/touch-icon-iphone4.png',
        'https://vus.edu.vn/webroot/css/images/apple-touch-icon.png?v=2',
        'https://shinhan.com.vn/public/themes/shinhan/img/2-apple-icon-180x180.png',
        'https://westcoastinternational.com/wp-content/uploads/westcoast-logo1.png',
      ]) {
        assert.equal(
          isLikelyLogoImageUrl(pinnedLogo),
          true,
          `Expected pinned importer logo URL to be detected as logo: ${pinnedLogo}`
        );
      }
      assert.equal(
        isLikelyLogoImageUrl('https://cdn.example.com/hotel-lobby.webp'),
        false
      );

      // Metadata-driven official_logo detection (authoritative even for opaque CDN URLs).
      assert.equal(
        isOfficialLogoUrl(
          {
            image_source: {
              kind: 'official_logo',
              url: 'https://cdn.example.com/opaque-id-123.png',
            },
          },
          'https://cdn.example.com/opaque-id-123.png'
        ),
        true
      );
      assert.equal(
        isOfficialLogoUrl(
          {
            image_source: {
              kind: 'official_logo',
              url: 'https://cdn.example.com/opaque-id-123.png',
            },
          },
          'https://cdn.example.com/real-photo.jpg'
        ),
        false
      );
      assert.equal(
        isOfficialLogoUrl(
          { image_source: { kind: 'official_logo' } },
          'https://cdn.example.com/anything.png'
        ),
        true
      );

      const placeLogoCard = renderCard({
        categoryPath: '/cafes',
        thumbnail: 'https://cdn.example.com/logos/highlands-logo.png',
      });
      assert.match(placeLogoCard, /class="rate-product-card-media-link"/);
      assert.doesNotMatch(placeLogoCard, /is-place-cover/);
      assert.match(placeLogoCard, /<img\b[^>]*class="object-contain"[^>]*>/);
      assert.doesNotMatch(placeLogoCard, /object-cover/);

      const opaqueLogoCard = renderCard({
        categoryPath: '/cafes',
        thumbnail: 'https://cdn.example.com/opaque-12345.png',
        isLogoThumbnail: true,
      });
      assert.match(opaqueLogoCard, /class="rate-product-card-media-link"/);
      assert.doesNotMatch(opaqueLogoCard, /is-place-cover/);
      assert.match(opaqueLogoCard, /<img\b[^>]*class="object-contain"[^>]*>/);
      assert.doesNotMatch(opaqueLogoCard, /object-cover/);

      // End-to-end catalog grid wire pipeline preserves isLogoThumbnail through
      // compactCatalogCardProps -> toCatalogGridCardItem -> expandCatalogGridCardItem -> ProductCard.
      const compactedLogo = compactCatalogCardProps(
        baseCardProps({
          categoryPath: '/cafes',
          href: '/cafes/opaque-cafe',
          thumbnail: 'https://cdn.example.com/opaque-98765.png',
          isLogoThumbnail: true,
        })
      );
      assert.equal(compactedLogo.isLogoThumbnail, true);
      const wireItem = toCatalogGridCardItem(
        'cafe-logo-1',
        compactedLogo,
        EMPTY_RADAR_SIGNAL,
        '/cafes'
      );
      assert.equal(wireItem.isLogoThumbnail, true);
      const expandedLogoProps = expandCatalogGridCardItem(wireItem, '/cafes');
      assert.equal(expandedLogoProps.isLogoThumbnail, true);
      const wireLogoHtml = renderCard(expandedLogoProps);
      assert.match(wireLogoHtml, /class="rate-product-card-media-link"/);
      assert.doesNotMatch(wireLogoHtml, /is-place-cover/);
      assert.match(wireLogoHtml, /<img\b[^>]*class="object-contain"[^>]*>/);
      assert.doesNotMatch(wireLogoHtml, /object-cover/);

      // Hardware and organization cards stay object-contain.
      for (const slug of ['smartphones', 'laptops', 'banks'] as const) {
        const html = renderCard({
          categoryPath: `/${slug}`,
          href: `/${slug}/sample`,
          thumbnail: 'https://cdn.example.com/item.webp',
        });
        assert.match(
          html,
          /class="rate-product-card-media-link"/,
          `${slug}: non-place card must not add is-place-cover`
        );
        assert.match(
          html,
          /<img\b[^>]*class="object-contain"[^>]*>/,
          `${slug}: non-place card image must stay object-contain`
        );
        assert.doesNotMatch(html, /object-cover/);
      }
    });
  });

  it('frames place cover photos with object-cover on ProductHeroGallery via categorySlug/entityType (and page.tsx wiring) while keeping hardware object-contain', () => {
    // Helper checks.
    assert.equal(isPlaceHeroCover('hotels'), true);
    assert.equal(isPlaceHeroCover('restaurants'), true);
    assert.equal(isPlaceHeroCover('cafes'), true);
    assert.equal(isPlaceHeroCover('real-estate-projects'), true);
    assert.equal(isPlaceHeroCover('bank-branches'), true);
    assert.equal(isPlaceHeroCover(undefined, 'place'), true);
    assert.equal(isPlaceHeroCover('smartphones'), false);
    assert.equal(isPlaceHeroCover('laptops'), false);
    assert.equal(isPlaceHeroCover('banks'), false);
    assert.equal(isPlaceHeroCover('real-estate-developers'), false);

    // Production PDV page wires categorySlug and entityType directly into ProductHeroGallery.
    const pdvPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    assert.match(
      pdvPageSrc,
      /<ProductHeroGallery[\s\S]{0,400}categorySlug=\{categorySlug\}[\s\S]{0,120}entityType=\{product\.entity_type\}/,
      'smartphones/[slug]/page.tsx must pass categorySlug and entityType to ProductHeroGallery'
    );

    const renderGallery = (props: {
      categorySlug?: string;
      entityType?: string;
    }) =>
      renderToStaticMarkup(
        React.createElement(ProductHeroGallery, {
          images: [
            'https://cdn.example.com/cover-1.webp',
            'https://cdn.example.com/cover-2.webp',
          ],
          alt: 'Test Cover',
          fallback: React.createElement(ImagePlaceholder, {
            category: props.categorySlug,
            entityType: props.entityType,
            size: 'lg',
          }),
          categorySlug: props.categorySlug,
          entityType: props.entityType,
          zoomLabel: 'Zoom',
          closeLabel: 'Close',
          thumbLabelPrefix: 'Photo',
        })
      );

    for (const placeSlug of [
      'hotels',
      'restaurants',
      'cafes',
      'real-estate-projects',
      'bank-branches',
    ] as const) {
      const html = renderGallery({ categorySlug: placeSlug });
      assert.match(
        html,
        /rate-pdv-media[^"]*flex-none md:flex-1 is-cover overflow-hidden/,
        `${placeSlug}: ProductHeroGallery must use flex-none md:flex-1 is-cover overflow-hidden for locked mobile multi-image height`
      );
      assert.doesNotMatch(
        html,
        /is-studio/,
        `${placeSlug}: ProductHeroGallery must not wrap place cover in white is-studio box`
      );
      const imgs = html.match(/<img\b[^>]*>/g) ?? [];
      assert.equal(imgs.length, 3, 'Expected 2 thumbs + 1 hero img');
      for (const img of imgs) {
        assert.match(
          img,
          /class="h-full w-full object-cover"/,
          `${placeSlug}: gallery img must use h-full w-full object-cover`
        );
      }
    }

    // Logo image inside a place gallery stays object-contain (both URL heuristic and metadata marker).
    const placeLogoGallery = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: ['https://cdn.example.com/logos/chain-logo.svg'],
        alt: 'Chain Cafe Logo',
        fallback: React.createElement(ImagePlaceholder, {
          category: 'cafes',
          size: 'lg',
        }),
        categorySlug: 'cafes',
        zoomLabel: 'Zoom',
        closeLabel: 'Close',
        thumbLabelPrefix: 'Photo',
      })
    );
    assert.match(placeLogoGallery, /rate-pdv-media[^"]*is-studio/);
    assert.doesNotMatch(placeLogoGallery, /is-cover/);
    assert.doesNotMatch(placeLogoGallery, /object-cover/);

    const opaqueMetadataLogoGallery = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: ['https://cdn.example.com/opaque-brand-asset.png'],
        alt: 'Branch Logo',
        fallback: React.createElement(ImagePlaceholder, {
          category: 'bank-branches',
          size: 'lg',
        }),
        categorySlug: 'bank-branches',
        hasOfficialLogo: true,
        officialLogoUrl: 'https://cdn.example.com/opaque-brand-asset.png',
        zoomLabel: 'Zoom',
        closeLabel: 'Close',
        thumbLabelPrefix: 'Photo',
      })
    );
    assert.match(opaqueMetadataLogoGallery, /rate-pdv-media[^"]*is-studio/);
    assert.doesNotMatch(opaqueMetadataLogoGallery, /is-cover/);
    assert.doesNotMatch(opaqueMetadataLogoGallery, /object-cover/);

    for (const hardwareSlug of ['smartphones', 'laptops'] as const) {
      const html = renderGallery({ categorySlug: hardwareSlug });
      assert.match(
        html,
        /rate-pdv-media[^"]*is-studio/,
        `${hardwareSlug}: hardware gallery must keep is-studio`
      );
      assert.doesNotMatch(html, /is-cover/);
      assert.doesNotMatch(html, /object-cover/);
      const imgs = html.match(/<img\b[^>]*>/g) ?? [];
      assert.equal(imgs.length, 3);
      for (const img of imgs) {
        assert.match(img, /\bobject-contain\b/);
      }
    }
  });

  it('preserves official_logo detection and fallback filtering from uncompacted storedItem.metadata on catalog pages after compactCatalogCardProduct (DOS/Rate#4746)', () => {
    const opaqueLogoUrl = 'https://cdn.example.com/assets/b8f92e1a.png';
    const realPhotoUrl = 'https://cdn.example.com/places/storefront-01.jpg';
    assert.equal(
      isLikelyLogoImageUrl(opaqueLogoUrl),
      false,
      'Test URL must be opaque so detection relies on metadata.image_source'
    );

    const makeRawCatalogRow = (
      overrides: Partial<ItemCatalogRow>
    ): ItemCatalogRow => ({
      id: 'cafe-row-1',
      slug: 'sample-cafe',
      name: 'Sample Cafe',
      brand: 'Sample Chain',
      model: 'Sample Cafe',
      model_key: 'sample-cafe',
      category_id: 'cat-cafes',
      entity_type: 'place',
      has_5g: false,
      specifications: {},
      key_specs: {},
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
      total_reviews: 0,
      average_rating: null,
      status: 'published',
      thumbnail: null,
      images: [],
      colors: [],
      metadata: {},
      ...overrides,
    });

    // Case 1: Row whose primary thumbnail is an opaque official_logo URL.
    const rawLogoRow = makeRawCatalogRow({
      id: 'cafe-opaque-logo-1',
      slug: 'highlands-nguyen-hue',
      name: 'Highlands Coffee Nguyen Hue',
      brand: 'Highlands Coffee',
      thumbnail: opaqueLogoUrl,
      images: [opaqueLogoUrl],
      metadata: {
        image_source: {
          kind: 'official_logo',
          url: opaqueLogoUrl,
        },
      },
    });
    const compactedLogoRow = compactCatalogCardProduct(rawLogoRow, {
      categorySlug: 'cafes',
    });
    const logoThumb = productImageUrl(compactedLogoRow);
    // Compaction strips metadata.image_source, so reading compacted metadata would silently return false/null.
    assert.equal(
      isOfficialLogoUrl(compactedLogoRow.metadata, logoThumb),
      false
    );
    assert.equal(officialLogoUrl(compactedLogoRow.metadata), null);
    // Reading uncompacted storedItem.metadata preserves isLogoThumbnail: true.
    assert.equal(isOfficialLogoUrl(rawLogoRow.metadata, logoThumb), true);
    assert.equal(officialLogoUrl(rawLogoRow.metadata), opaqueLogoUrl);

    // Case 2: Row whose primary thumbnail is a real photo, with the opaque logo and a second photo in images[].
    // DOS/Rate#4750: keep usable official logo fallbacks intact and pass officialLogoUrl through the wire shape
    // so ProductImage switches dynamically to object-contain if the primary place photo fails.
    const fallbackPhotoUrl = 'https://cdn.example.com/places/interior-02.jpg';
    const rawPhotoWithLogoFallbackRow = makeRawCatalogRow({
      id: 'cafe-photo-plus-logo-2',
      slug: 'phuc-long-dong-khoi',
      name: 'Phuc Long Dong Khoi',
      brand: 'Phuc Long',
      thumbnail: realPhotoUrl,
      images: [realPhotoUrl, opaqueLogoUrl, fallbackPhotoUrl],
      metadata: {
        image_source: {
          kind: 'official_logo',
          url: opaqueLogoUrl,
        },
      },
    });
    const compactedPhotoRow = compactCatalogCardProduct(
      rawPhotoWithLogoFallbackRow,
      { categorySlug: 'cafes' }
    );
    const photoThumb = productImageUrl(compactedPhotoRow);
    const isLogoThumb = isOfficialLogoUrl(
      rawPhotoWithLogoFallbackRow.metadata,
      photoThumb
    );
    const logoUrlForCard = officialLogoUrl(
      rawPhotoWithLogoFallbackRow.metadata
    );
    assert.equal(isLogoThumb, false);
    assert.equal(logoUrlForCard, opaqueLogoUrl);
    const cardFallbacks = Array.isArray(compactedPhotoRow.images)
      ? compactedPhotoRow.images
      : undefined;
    assert.deepEqual(cardFallbacks, [opaqueLogoUrl, fallbackPhotoUrl]);

    const photoCardWire = toCatalogGridCardItem(
      'cafe-photo-plus-logo-2',
      {
        ...compactCatalogCardProps(
          baseCardProps({
            categoryPath: '/cafes',
            href: '/cafes/phuc-long-dong-khoi',
            thumbnail: photoThumb,
            imageFallbacks: cardFallbacks,
          })
        ),
        officialLogoUrl: logoUrlForCard,
      },
      EMPTY_RADAR_SIGNAL,
      '/cafes'
    );
    assert.equal(photoCardWire.officialLogoUrl, opaqueLogoUrl);
    const expandedPhotoProps = expandCatalogGridCardItem(
      photoCardWire,
      '/cafes'
    );
    assert.equal(expandedPhotoProps.officialLogoUrl, opaqueLogoUrl);
    assert.deepEqual(expandedPhotoProps.imageFallbacks, [
      opaqueLogoUrl,
      fallbackPhotoUrl,
    ]);

    // Dynamic framing: cover for real place photo, contain when displayedSrc falls back to opaque logo, URL logo, or null.
    assert.equal(
      isPlaceCoverDisplayedSrc({
        isPlace: true,
        displayedSrc: realPhotoUrl,
        officialLogoUrl: opaqueLogoUrl,
      }),
      true
    );
    assert.equal(
      isPlaceCoverDisplayedSrc({
        isPlace: true,
        displayedSrc: opaqueLogoUrl,
        officialLogoUrl: opaqueLogoUrl,
      }),
      false
    );
    assert.equal(
      isPlaceCoverDisplayedSrc({
        isPlace: true,
        displayedSrc: 'https://cdn.example.com/logos/phuc-long-logo.png',
      }),
      false
    );
    assert.equal(
      isPlaceCoverDisplayedSrc({
        isPlace: true,
        displayedSrc: null,
        officialLogoUrl: opaqueLogoUrl,
      }),
      false
    );

    // ProductImage dynamically switches to logoClassName="object-contain" when displaying an official logo fallback.
    const fallbackLogoImgHtml = renderToStaticMarkup(
      React.createElement(ProductImage, {
        src: '',
        fallbackSrcs: [opaqueLogoUrl],
        alt: 'Phuc Long',
        className: 'h-full w-full object-cover',
        logoClassName: 'object-contain',
        officialLogoUrl: opaqueLogoUrl,
      })
    );
    assert.match(fallbackLogoImgHtml, /<img\b[^>]*class="object-contain"/);
    assert.doesNotMatch(fallbackLogoImgHtml, /object-cover/);

    // Source guard: catalog page must read storedItem.metadata (not compacted item.metadata) and preserve logo fallbacks.
    const catalogPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    assert.match(
      catalogPageSrc,
      /isOfficialLogoUrl\(\s*storedItem\.metadata\s*,\s*thumb\s*\)/,
      'smartphones/page.tsx must pass storedItem.metadata to isOfficialLogoUrl'
    );
    assert.match(
      catalogPageSrc,
      /officialLogoUrl\(\s*storedItem\.metadata\s*\)/,
      'smartphones/page.tsx must pass storedItem.metadata to officialLogoUrl'
    );
    assert.doesNotMatch(
      catalogPageSrc,
      /(?:isOfficialLogoUrl|officialLogoUrl)\(\s*item\.metadata\b/,
      'smartphones/page.tsx must not pass compacted item.metadata to official-logo helpers'
    );
    assert.match(
      catalogPageSrc,
      /officialLogoUrl:\s*logoUrlForCard/,
      'smartphones/page.tsx must forward officialLogoUrl into CatalogGridCardItem'
    );

    // Source guard: PDV page displays Wikimedia displayCredit when author is missing.
    const pdvSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    assert.match(
      pdvSrc,
      /placePhotoAttribution\.author\s*\?\?\s*placePhotoAttribution\.displayCredit/,
      'smartphones/[slug]/page.tsx must fall back to placePhotoAttribution.displayCredit when author is missing'
    );
  });
});
