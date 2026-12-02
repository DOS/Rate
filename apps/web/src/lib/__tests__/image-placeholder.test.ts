import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ImagePlaceholder from '../../components/elementary/ImagePlaceholder';
import {
  PLACEHOLDER_ICON_BY_KIND,
  PLACEHOLDER_SPRITE_URL,
} from '../image-placeholder-icons';
import ProductImage from '../../components/elementary/ProductImage';
import ThumbImage from '../../components/elementary/ThumbImage';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  type CanonicalCategorySlug,
} from '../rate-domain-core';
import {
  categoryKeyOf,
  imageCandidates,
  imagePlaceholderKind,
  nextUnfailedImage,
} from '../image-placeholder';

// DOS/Rate#2197 (a store CDN drops an image and the card shows a broken icon) and #2198 (the
// words "Chưa có ảnh" fill every card of an imageless category).

function testEveryCategoryHasItsOwnKind() {
  const generic: CanonicalCategorySlug[] = [];
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    if (imagePlaceholderKind(slug) === 'generic') generic.push(slug);
  }
  assert.deepEqual(
    generic,
    [],
    `categories on the generic tile: ${generic.join(', ')}`
  );
  assert.equal(imagePlaceholderKind('cafes'), 'cafe');
  assert.equal(imagePlaceholderKind('tvs'), 'tv');
  assert.equal(imagePlaceholderKind('banks'), 'bank');
  assert.equal(imagePlaceholderKind('chains'), 'chain');
  assert.equal(imagePlaceholderKind('gyms-fitness'), 'gym');
}

function testPathsAndEntityTypeFallback() {
  assert.equal(categoryKeyOf('/cafes'), 'cafes');
  assert.equal(categoryKeyOf('/cafes/ca-phe-thoi-hanoi?x=1'), 'cafes');
  assert.equal(categoryKeyOf('Cafes'), 'cafes');
  assert.equal(categoryKeyOf(null), '');
  assert.equal(imagePlaceholderKind('/cafes'), 'cafe');
  // Unknown category: the entity type decides, then the generic tile.
  assert.equal(imagePlaceholderKind('unknown-cat', 'place'), 'place');
  assert.equal(
    imagePlaceholderKind('unknown-cat', 'organization'),
    'organization'
  );
  assert.equal(imagePlaceholderKind('unknown-cat', 'service'), 'service');
  assert.equal(imagePlaceholderKind('unknown-cat', 'product'), 'generic');
  assert.equal(imagePlaceholderKind(undefined, undefined), 'generic');
  // A prototype key is not a category.
  assert.equal(imagePlaceholderKind('constructor'), 'generic');
  assert.equal(imagePlaceholderKind('__proto__', 'constructor'), 'generic');
}

function testImageCandidates() {
  assert.deepEqual(
    imageCandidates('https://cdn.example.com/a.png', [
      'https://cdn.example.com/a.png',
      'https://cdn.example.com/b.png',
      '  https://cdn.example.com/c.png ',
      '',
      'javascript:alert(1)',
      42,
      '/images/local.webp',
    ]),
    [
      'https://cdn.example.com/a.png',
      'https://cdn.example.com/b.png',
      'https://cdn.example.com/c.png',
      '/images/local.webp',
    ]
  );
  assert.deepEqual(imageCandidates(null, null), []);
  assert.deepEqual(imageCandidates(undefined, 'x' as unknown as string[]), []);
  assert.deepEqual(
    imageCandidates('https://cdn.example.com/a.png', undefined),
    ['https://cdn.example.com/a.png']
  );
}

function testNextUnfailedImage() {
  const c = ['a', 'b', 'c'];
  assert.equal(nextUnfailedImage(c, []), 'a');
  assert.equal(nextUnfailedImage(c, ['a']), 'b');
  assert.equal(nextUnfailedImage(c, ['a', 'c']), 'b');
  assert.equal(nextUnfailedImage(c, ['a', 'b', 'c']), null);
  assert.equal(nextUnfailedImage([], []), null);
}

function testPlaceholderMarkup() {
  const html = renderToStaticMarkup(
    React.createElement(ImagePlaceholder, { category: '/cafes' })
  );
  assert.match(html, /rate-image-placeholder/);
  assert.match(html, /data-kind="cafe"/);
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /<svg/);
  // The icon is a reference to the cached sprite, not inline path data (DOS/Rate#2204).
  assert.match(
    html,
    /<use href="\/img\/placeholders\.svg\?v=1#rate-ph-cupHot"/
  );
  assert.doesNotMatch(html, /<path/);
  // Wordless: no text a card could read as "missing data". A match test, so no tag is ever
  // stripped or left half-stripped: after a closing `>` only whitespace or the next tag follows.
  assert.doesNotMatch(html, />\s*[^\s<]/);
  assert.doesNotMatch(html, /^\s*[^\s<]/);
  const large = renderToStaticMarkup(
    React.createElement(ImagePlaceholder, {
      entityType: 'organization',
      size: 'lg',
    })
  );
  assert.match(large, /rate-image-placeholder-lg/);
  assert.match(large, /data-kind="organization"/);
}

function testPlaceholderSpriteFile() {
  const file = readFileSync(
    new URL('../../../public/img/placeholders.svg', import.meta.url),
    'utf8'
  );
  const defined = new Set(
    [...file.matchAll(/<symbol id="rate-ph-([A-Za-z0-9]+)"/g)].map((m) => m[1])
  );
  const used = new Set<string>(Object.values(PLACEHOLDER_ICON_BY_KIND));
  assert.deepEqual([...defined].sort(), [...used].sort());
  assert.equal(PLACEHOLDER_SPRITE_URL, '/img/placeholders.svg?v=1');
  // Every category keeps its own icon: two categories only share one on purpose.
  const byIcon = new Map<string, string[]>();
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    const icon = PLACEHOLDER_ICON_BY_KIND[imagePlaceholderKind(slug)];
    byIcon.set(icon, [...(byIcon.get(icon) ?? []), slug]);
  }
  assert.ok(byIcon.size >= 20, `category icons: ${byIcon.size}`);
}

function testProductImageServerMarkup() {
  const fallback = React.createElement('span', { id: 'fb' }, 'fallback');
  const html = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: 'https://cdn.example.com/a.png',
      fallbackSrcs: ['https://cdn.example.com/b.png'],
      fallback,
      alt: '',
      loading: 'lazy',
    })
  );
  // Rendered on the server the first image is the one in the markup; the fallback waits for a
  // load failure that only the browser can report.
  assert.match(html, /<img[^>]*src="https:\/\/cdn\.example\.com\/a\.png"/);
  assert.doesNotMatch(html, /fallback/);
}

function testCardAndDetailNoLongerPrintTheWords() {
  const read = (path: string) =>
    readFileSync(new URL(path, import.meta.url), 'utf8');
  const card = read('../../components/product/ProductCard.tsx');
  assert.doesNotMatch(
    card,
    /t\('noImage'\)/,
    'the card prints no "no image" words'
  );
  assert.match(card, /<ImagePlaceholder/);
  assert.match(card, /<ProductImage/);
  const detail = read('../../app/[locale]/smartphones/[slug]/page.tsx');
  assert.doesNotMatch(detail, /t\('noProductImage'\)/);
  assert.match(detail, /<ImagePlaceholder/);
  assert.match(detail, /<ProductImage/);
}

function testThumbImageMarkup() {
  const withImage = renderToStaticMarkup(
    React.createElement(ThumbImage, {
      src: 'https://cdn.example.com/a.png',
      alt: 'Samsung TV',
      category: 'tvs',
      className: 'rounded-2 border bg-white p-1',
      size: 44,
    })
  );
  assert.match(withImage, /<img[^>]*src="https:\/\/cdn\.example\.com\/a\.png"/);
  assert.match(withImage, /width:44px;height:44px/);
  // No image (or an empty string): a same-sized tile with the category icon, no words.
  for (const src of [null, undefined, '']) {
    const html = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src,
        alt: 'Samsung TV',
        category: 'tvs',
        className: 'rounded-2 border bg-white p-1',
        size: 44,
      })
    );
    assert.doesNotMatch(html, /<img/, `src ${String(src)}`);
    assert.match(html, /data-kind="tv"/);
    assert.match(html, /rate-image-placeholder-fill/);
    assert.match(html, /width:44px;height:44px/);
    assert.doesNotMatch(html, />\s*[^\s<]/);
  }
}

function testNoRawThumbnailImgLeftInTheTiles() {
  const files = [
    '../../components/compare/CompareTrayBar.tsx',
    '../../components/compare/CompareWorkspace.tsx',
    '../../components/watchlist/WatchlistWorkspace.tsx',
    '../../components/deals/DealFinderWorkspace.tsx',
    '../../components/leaderboard/LeaderboardExplorer.tsx',
  ];
  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(
      source,
      /<img\b[^>]*\bsrc=\{(?:thumb|[\w.]*thumbnail)\}/,
      `${file} renders a raw thumbnail <img>: use ProductImage or ThumbImage (DOS/Rate#2197)`
    );
    assert.doesNotMatch(
      source,
      /t\('noImg'\)/,
      `${file} prints a no-image text`
    );
  }
}

console.warn('🧪 image placeholder suite (DOS/Rate#2197, #2198)');
testEveryCategoryHasItsOwnKind();
testPathsAndEntityTypeFallback();
testImageCandidates();
testNextUnfailedImage();
testPlaceholderMarkup();
testPlaceholderSpriteFile();
testProductImageServerMarkup();
testCardAndDetailNoLongerPrintTheWords();
testThumbImageMarkup();
testNoRawThumbnailImgLeftInTheTiles();
console.warn('  ✅ image placeholder suite passed');
