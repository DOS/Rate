import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ImagePlaceholder from '../../components/elementary/ImagePlaceholder';
import ProductImage from '../../components/elementary/ProductImage';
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

console.warn('🧪 image placeholder suite (DOS/Rate#2197, #2198)');
testEveryCategoryHasItsOwnKind();
testPathsAndEntityTypeFallback();
testImageCandidates();
testNextUnfailedImage();
testPlaceholderMarkup();
testProductImageServerMarkup();
testCardAndDetailNoLongerPrintTheWords();
console.warn('  ✅ image placeholder suite passed');
