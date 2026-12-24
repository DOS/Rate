import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  collectProductGalleryImages,
  isPlaceCoverDisplayedSrc,
  MAX_PRODUCT_GALLERY_IMAGES,
  shouldShowHeroCredit,
} from '@/lib/product-gallery';
import ProductHeroGallery from '../ProductHeroGallery';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

function main() {
  console.warn(
    'Testing ProductHeroGallery helper, lean budget, and 3-column PDV hero guards (DOS/Rate#3427)'
  );

  // 1. collectProductGalleryImages: main image first, deduplicates across sources, preserves order.
  const deduped = collectProductGalleryImages({
    mainImage: 'https://cdn.example.com/main.webp',
    productImages: [
      'https://cdn.example.com/main.webp',
      'https://cdn.example.com/angle-2.webp',
      '/img/devices/local-3.webp',
    ],
    variantImages: [
      'https://cdn.example.com/angle-2.webp',
      'https://cdn.example.com/variant-4.webp',
    ],
    offerImages: [
      '/img/devices/local-3.webp',
      'https://cdn.example.com/offer-5.webp',
    ],
  });
  assert.deepEqual(deduped, [
    'https://cdn.example.com/main.webp',
    'https://cdn.example.com/angle-2.webp',
    '/img/devices/local-3.webp',
    'https://cdn.example.com/variant-4.webp',
    'https://cdn.example.com/offer-5.webp',
  ]);

  // 2. Cap at MAX_PRODUCT_GALLERY_IMAGES (8) by default and respect custom maxImages.
  const many = Array.from(
    { length: 14 },
    (_, i) => `https://cdn.example.com/img-${i + 1}.webp`
  );
  const cappedDefault = collectProductGalleryImages({ productImages: many });
  assert.equal(cappedDefault.length, MAX_PRODUCT_GALLERY_IMAGES);
  assert.equal(cappedDefault[0], 'https://cdn.example.com/img-1.webp');
  assert.equal(cappedDefault[7], 'https://cdn.example.com/img-8.webp');

  const cappedCustom = collectProductGalleryImages({
    productImages: many,
    maxImages: 3,
  });
  assert.equal(cappedCustom.length, 3);

  // 3. Sanitization: rejects unsafe schemes, protocol-relative URLs, backslashes, control chars, non-strings.
  const sanitized = collectProductGalleryImages({
    mainImage: 'javascript:alert(1)',
    productImages: [
      'data:image/svg+xml,<svg/>',
      '//evil.example.com/a.jpg',
      'https://cdn.example.com/bad\\path.jpg',
      'https://cdn.example.com/ctrl\u0007.jpg',
      '',
      '   ',
      null,
      42,
      'https://cdn.example.com/safe.jpg',
    ],
  });
  assert.deepEqual(sanitized, ['https://cdn.example.com/safe.jpg']);

  // 4. Empty / nullish inputs return [].
  assert.deepEqual(collectProductGalleryImages({}), []);
  assert.deepEqual(
    collectProductGalleryImages({
      mainImage: null,
      productImages: null,
      variantImages: undefined,
      offerImages: [],
    }),
    []
  );

  // 5. ProductHeroGallery.tsx perf & icon guards.
  const gallerySource = readFileSync(
    join(webSrcDir, 'components/product/ProductHeroGallery.tsx'),
    'utf8'
  );
  const galleryBytes = Buffer.byteLength(gallerySource, 'utf8');
  assert.ok(
    galleryBytes <= 9_200,
    `ProductHeroGallery.tsx must stay ultra-lean (<= 9200 B source, got ${galleryBytes} B)`
  );
  assert.doesNotMatch(
    gallerySource,
    /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/,
    'ProductHeroGallery.tsx must not import react-icons (DOS/Rate#3895)'
  );
  assert.ok(
    gallerySource.includes("from '@/components/product/ProductUiIcon'"),
    'ProductHeroGallery.tsx must use ProductUiIcon'
  );
  assert.equal(
    /[\u2013\u2014]/.test(gallerySource),
    false,
    'ProductHeroGallery.tsx must contain zero em-dashes or en-dashes'
  );

  // 5b. Rendered LCP priority vs thumbnail deprioritization guards (DOS/Rate#4505).
  const galleryHtml = renderToStaticMarkup(
    React.createElement(ProductHeroGallery, {
      images: [
        'https://cdn.example.com/hero-1.webp',
        'https://cdn.example.com/angle-2.webp',
        'https://cdn.example.com/angle-3.webp',
      ],
      primarySrcSet:
        'https://cdn.example.com/hero-1-350.webp 350w, https://cdn.example.com/hero-1-700.webp 700w',
      primarySizes: '(max-width: 768px) 92vw, 350px',
      alt: 'Test Smartphone',
      fallback: React.createElement('span', null, 'fallback'),
      zoomLabel: 'Zoom image',
      closeLabel: 'Close',
      thumbLabelPrefix: 'Photo',
    })
  );
  const imgTags = galleryHtml.match(/<img\b[^>]*>/g) ?? [];
  assert.equal(
    imgTags.length,
    4,
    'Expected 3 thumbnail images plus 1 primary hero image'
  );
  const thumbImgTags = imgTags.slice(0, 3);
  const heroImgTag = imgTags[3]!;

  for (const [index, tag] of thumbImgTags.entries()) {
    assert.match(
      tag,
      /\bloading="lazy"/,
      `thumbnail ${index + 1} must set loading="lazy"`
    );
    assert.match(
      tag,
      /\bdecoding="async"/,
      `thumbnail ${index + 1} must set decoding="async"`
    );
    assert.match(
      tag,
      /\bfetchpriority="low"/i,
      `thumbnail ${index + 1} must set fetchPriority="low"`
    );
    assert.match(
      tag,
      /\bsizes="44px"/,
      `thumbnail ${index + 1} must set sizes="44px"`
    );
  }

  assert.match(
    heroImgTag,
    /\bfetchpriority="high"/i,
    'primary hero image must keep fetchPriority="high"'
  );
  assert.doesNotMatch(
    heroImgTag,
    /\bloading="lazy"/,
    'primary hero image must never set loading="lazy"'
  );
  assert.doesNotMatch(
    heroImgTag,
    /\bfetchpriority="low"/i,
    'primary hero image must never set fetchPriority="low"'
  );
  assert.match(
    heroImgTag,
    /\bsizes="\(max-width: 768px\) 92vw, 350px"/,
    'primary hero image must preserve primarySizes'
  );

  // 5c. Hero photo credit tracks active displayed image URL (DOS/Rate#4746).
  const attributedUrl = 'https://cdn.example.com/wikimedia-hero.jpg';
  const secondThumbUrl = 'https://cdn.example.com/second-angle.jpg';
  const fallbackUrl = 'https://cdn.example.com/fallback-store.jpg';
  const creditNode = React.createElement(
    'p',
    { 'data-testid': 'place-photo-attribution' },
    'Photo: Author, Wikimedia Commons'
  );

  const matchingCreditHtml = renderToStaticMarkup(
    React.createElement(ProductHeroGallery, {
      images: [attributedUrl, secondThumbUrl],
      fallbackSrcs: [fallbackUrl],
      alt: 'Attributed Place',
      fallback: React.createElement('span', null, 'fallback'),
      zoomLabel: 'Zoom image',
      closeLabel: 'Close',
      thumbLabelPrefix: 'Photo',
      credit: { forUrl: `  ${attributedUrl}  `, node: creditNode },
    })
  );
  assert.match(
    matchingCreditHtml,
    /data-testid="place-photo-attribution"/,
    'Credit caption must render when credit.forUrl matches the active displayed image'
  );

  const mismatchedCreditHtml = renderToStaticMarkup(
    React.createElement(ProductHeroGallery, {
      images: [secondThumbUrl, attributedUrl],
      alt: 'Attributed Place',
      fallback: React.createElement('span', null, 'fallback'),
      zoomLabel: 'Zoom image',
      closeLabel: 'Close',
      thumbLabelPrefix: 'Photo',
      credit: { forUrl: attributedUrl, node: creditNode },
    })
  );
  assert.doesNotMatch(
    mismatchedCreditHtml,
    /data-testid="place-photo-attribution"/,
    'Credit caption must hide when active image does not match credit.forUrl'
  );

  const emptyGalleryCreditHtml = renderToStaticMarkup(
    React.createElement(ProductHeroGallery, {
      images: [],
      alt: 'Attributed Place',
      fallback: React.createElement('span', null, 'fallback'),
      zoomLabel: 'Zoom image',
      closeLabel: 'Close',
      thumbLabelPrefix: 'Photo',
      credit: { forUrl: attributedUrl, node: creditNode },
    })
  );
  assert.doesNotMatch(
    emptyGalleryCreditHtml,
    /data-testid="place-photo-attribution"/,
    'Credit caption must not render when gallery falls back to empty placeholder'
  );

  // State transition checks: active image match, thumbnail switch, fallback image, placeholder.
  assert.equal(
    shouldShowHeroCredit({
      creditForUrl: attributedUrl,
      activeSrc: attributedUrl,
      displayedSrc: attributedUrl,
    }),
    true,
    'Credit shows when active thumbnail and displayed ProductImage src match creditForUrl'
  );
  assert.equal(
    shouldShowHeroCredit({
      creditForUrl: attributedUrl,
      activeSrc: secondThumbUrl,
      displayedSrc: secondThumbUrl,
    }),
    false,
    'Credit hides when user switches to another thumbnail'
  );
  assert.equal(
    shouldShowHeroCredit({
      creditForUrl: attributedUrl,
      activeSrc: secondThumbUrl,
      displayedSrc: attributedUrl,
    }),
    false,
    'Credit hides immediately on thumbnail switch before effect updates displayedSrc'
  );
  assert.equal(
    shouldShowHeroCredit({
      creditForUrl: attributedUrl,
      activeSrc: attributedUrl,
      displayedSrc: fallbackUrl,
    }),
    false,
    'Credit hides when primary image fails and ProductImage displays a fallback URL'
  );
  assert.equal(
    shouldShowHeroCredit({
      creditForUrl: attributedUrl,
      activeSrc: attributedUrl,
      displayedSrc: null,
    }),
    false,
    'Credit hides when primary image fails and ProductImage renders the placeholder fallback'
  );

  assert.ok(
    gallerySource.includes('onDisplaySrcChange={setDisplayedSrc}'),
    'ProductHeroGallery.tsx must subscribe to ProductImage displayed URL changes'
  );
  assert.equal(
    gallerySource.includes('setDisplayedSrc('),
    false,
    'ProductHeroGallery.tsx must let ProductImage.onDisplaySrcChange be the sole writer of displayedSrc so clicking zoom/thumbs never overwrites a failed fallback URL (DOS/Rate#4750)'
  );
  assert.ok(
    gallerySource.includes('shouldShowHeroCredit('),
    'ProductHeroGallery.tsx must gate credit rendering through shouldShowHeroCredit'
  );
  assert.ok(
    gallerySource.includes('isPlaceCoverDisplayedSrc('),
    'ProductHeroGallery.tsx must compute cover vs contain dynamically from displayedSrc via isPlaceCoverDisplayedSrc (DOS/Rate#4750)'
  );
  assert.equal(
    gallerySource.includes('fallbackSrcs.filter('),
    false,
    'ProductHeroGallery.tsx must not discard official logo fallbacks from fallbackSrcs (DOS/Rate#4750)'
  );

  // Dynamic cover vs contain state transitions for place hero fallbacks (DOS/Rate#4750).
  const opaqueLogoFallback = 'https://cdn.example.com/assets/opaque-logo.png';
  assert.equal(
    isPlaceCoverDisplayedSrc({
      isPlace: true,
      displayedSrc: attributedUrl,
      hasOfficialLogo: true,
      officialLogoUrl: opaqueLogoFallback,
    }),
    true,
    'Hero uses object-cover while displaying the primary place cover photo'
  );
  assert.equal(
    isPlaceCoverDisplayedSrc({
      isPlace: true,
      displayedSrc: opaqueLogoFallback,
      hasOfficialLogo: true,
      officialLogoUrl: opaqueLogoFallback,
    }),
    false,
    'Hero switches to object-contain when primary place photo fails and falls back to officialLogoUrl'
  );
  assert.equal(
    isPlaceCoverDisplayedSrc({
      isPlace: true,
      displayedSrc: 'https://cdn.example.com/logos/brand-logo.png',
    }),
    false,
    'Hero switches to object-contain when fallback URL matches isLikelyLogoImageUrl'
  );
  assert.equal(
    isPlaceCoverDisplayedSrc({
      isPlace: true,
      displayedSrc: null,
      hasOfficialLogo: true,
      officialLogoUrl: opaqueLogoFallback,
    }),
    false,
    'Hero switches off object-cover when all images fail and placeholder renders'
  );

  // 6. PDV 2-column full-height layout (Mockup v5) + compact size="sm" scorebox guards.
  const pageSource = readFileSync(
    join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  for (const marker of [
    'lg:grid-cols-[minmax(0,1fr)_320px]',
    'xl:grid-cols-[minmax(0,1fr)_340px]',
    'data-testid="pdv-sidebar"',
    'data-testid="pdv-sidebar-score"',
    'data-testid="pdv-sidebar-contact"',
    'data-testid="pdv-sidebar-sellers"',
    'data-testid="pdv-sidebar-related"',
    '<ProductHeroGallery',
    'collectProductGalleryImages(',
  ]) {
    assert.ok(
      pageSource.includes(marker),
      `smartphones/[slug]/page.tsx must include ${marker}`
    );
  }
  assert.equal(
    pageSource.includes('min-[992px]:hidden!'),
    false,
    'pdv-hero-score must be visible on all viewports (no min-[992px]:hidden!)'
  );
  assert.doesNotMatch(
    pageSource,
    /<StarRating[\s\S]{0,200}size="lg"/,
    'PDV scorebox must use compact size="sm" stars, never giant size="lg" stars'
  );

  console.warn(
    '  ProductHeroGallery and 2-column Mockup v5 PDV hero guards passed'
  );
}

main();
