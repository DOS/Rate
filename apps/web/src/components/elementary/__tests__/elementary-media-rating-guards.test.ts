import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ExpertStarRating from '../ExpertStarRating';
import ImagePlaceholder from '../ImagePlaceholder';
import ProductImage from '../ProductImage';
import RatingRoleIcon from '../RatingRoleIcon';
import StarRating from '../StarRating';
import ThumbImage from '../ThumbImage';

const catalogs = { vi: viMessages, en: enMessages } as const;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

function renderIntl(
  locale: keyof typeof catalogs,
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: catalogs[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

function extractAttr(html: string, attr: string): string | null {
  const match = new RegExp(`\\b${attr}="([^"]*)"`).exec(html);
  return match ? match[1]! : null;
}

function assertCleanOutput(html: string, context: string): void {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(html),
    false,
    `${context}: must not emit lone UTF-16 surrogates`
  );
  assert.equal(
    CONTROL_CHAR_RE.test(html),
    false,
    `${context}: must not emit control characters`
  );
}

function testStarRatingGuards(): void {
  // Non-finite, negative, zero, and -0 ratings fall back to the empty state.
  for (const badValue of [
    -0,
    0,
    -1,
    -4.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null,
    undefined,
  ]) {
    const html = renderIntl(
      'en',
      React.createElement(StarRating, { value: badValue })
    );
    assert.match(html, /\bis-empty\b/, `value=${String(badValue)} is empty`);
    assert.equal(
      html.includes('rate-stars-fill'),
      false,
      `value=${String(badValue)} omits fill`
    );
    assertCleanOutput(html, `StarRating(${String(badValue)})`);
  }

  // Out-of-range positive ratings clamp to 5.0 stars and 100% fill.
  const clamped = renderIntl(
    'en',
    React.createElement(StarRating, { value: 99 })
  );
  assert.equal(extractAttr(clamped, 'data-rating'), '5.0');
  assert.match(clamped, /width:100%/);

  // Invalid review counts (-5, NaN, Infinity, -Infinity) are omitted; -0 becomes 0.
  for (const badCount of [
    -1,
    -42,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const html = renderIntl(
      'en',
      React.createElement(StarRating, { value: 4.5, count: badCount })
    );
    assert.equal(
      html.includes('rate-stars-count'),
      false,
      `count=${String(badCount)} must be omitted`
    );
  }
  const negZeroCount = renderIntl(
    'en',
    React.createElement(StarRating, { value: 4.5, count: -0 })
  );
  assert.match(
    negZeroCount,
    /<span class="rate-stars-count"[^>]*>\(0\)<\/span>/
  );
  assert.equal(
    extractAttr(negZeroCount, 'aria-label')?.includes('-0'),
    false,
    'aria-label must not contain -0'
  );

  // Invalid runtime size and digits fall back cleanly.
  const badSizeDigits = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: 4.25,
      size: 'xl" onclick="alert(1)' as unknown as 'md',
      digits: Number.NaN as unknown as 1,
    })
  );
  assert.match(badSizeDigits, /\brate-stars-md\b/);
  assert.equal(extractAttr(badSizeDigits, 'data-rating'), '4.3');
  assert.equal(badSizeDigits.includes('onclick'), false);

  // Lone surrogates and control chars are stripped from labels and ARIA attributes.
  const dirtyEmpty = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: null,
      emptyLabel: 'No\u0000 rating\uD800 yet\u001F\uDC00',
      title: 'Tip\u0007\uD800 text',
      className: 'custom\u0000-cls\uD800',
      testId: 'tid\u0000\uDC00',
    })
  );
  assertCleanOutput(dirtyEmpty, 'StarRating dirty empty');
  assert.ok(dirtyEmpty.includes('No rating yet'));
  assert.equal(extractAttr(dirtyEmpty, 'title'), 'Tip text');
  assert.equal(extractAttr(dirtyEmpty, 'data-testid'), 'tid');

  // All-control-char emptyLabel falls back to localized empty text; title omitted.
  const allControlEmpty = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: null,
      emptyLabel: '\u0000\uD800\u001F',
      title: '\u0000\uDC00',
    })
  );
  assertCleanOutput(allControlEmpty, 'StarRating all-control empty');
  assert.equal(extractAttr(allControlEmpty, 'title'), null);
  assert.equal(allControlEmpty.includes('sr-only'), false);
  assert.ok(allControlEmpty.includes(enMessages.starRating.empty));

  // Valid surrogate pairs (emoji) survive intact.
  const validEmoji = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: 4.8,
      title: 'Verified badge 😀',
    })
  );
  assertCleanOutput(validEmoji, 'StarRating valid emoji');
  assert.equal(extractAttr(validEmoji, 'title'), 'Verified badge 😀');

  // Single-tile variant and expert tone preserve rating attributes and classes.
  const singleStar = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: 4.5,
      count: 42,
      variant: 'single',
      tone: 'expert',
    })
  );
  assert.match(singleStar, /\bis-expert\b/);
  assert.equal(/\bis-(?:good|fair|poor)\b/.test(singleStar), false);
  assert.match(singleStar, /class="rate-stars-icons is-single"/);
  assert.equal((singleStar.match(/<svg/g) ?? []).length, 2);
  assert.equal((singleStar.match(/<use /g) ?? []).length, 2);
  assert.ok(singleStar.includes('viewBox="0 0 16 16"'));
  assert.ok(singleStar.includes('href="/img/icons.svg?v=3#rate-icon-star"'));
  assert.match(singleStar, /class="rate-stars-fill" style="width:90%"/);
  assert.equal(extractAttr(singleStar, 'role'), 'img');
  assert.equal(extractAttr(singleStar, 'data-rating'), '4.5');
  assert.match(
    singleStar,
    /<span class="rate-stars-count"[^>]*>\(42\)<\/span>/
  );
  assertCleanOutput(singleStar, 'StarRating single expert');

  // Invalid runtime variant and tone fall back to five-tile auto tone.
  const badVariantTone = renderIntl(
    'en',
    React.createElement(StarRating, {
      value: 4.6,
      variant: 'triple' as unknown as 'five',
      tone: 'neon' as unknown as 'auto',
    })
  );
  assert.match(badVariantTone, /\bis-good\b/);
  assert.equal(badVariantTone.includes('is-single'), false);
  assert.equal((badVariantTone.match(/<use /g) ?? []).length, 10);
}

function testExpertStarRatingGuards(): void {
  // Non-finite, negative, zero, and -0 scores render nothing without emptyLabel.
  for (const badScore of [
    -0,
    0,
    -2.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null,
    undefined,
  ]) {
    const html = renderIntl(
      'en',
      React.createElement(ExpertStarRating, { score10: badScore })
    );
    assert.equal(html, '', `score10=${String(badScore)} renders empty`);
  }

  // Out-of-range positive score clamps to 5.0 stars and never prints raw stored score.
  const high = renderIntl(
    'en',
    React.createElement(ExpertStarRating, {
      score10: 42,
      size: 'huge' as unknown as 'sm',
    })
  );
  assert.match(high, /\brate-stars-sm\b/);
  assert.equal(extractAttr(high, 'data-rating'), '5.0');
  const highText = high.replace(/<svg[\s\S]*?<\/svg>/g, '');
  assert.equal(highText.includes('42'), false);
  assertCleanOutput(high, 'ExpertStarRating high');

  // Lone surrogates and control chars are stripped from labels/title/class/testId.
  const dirtyEmpty = renderIntl(
    'en',
    React.createElement(ExpertStarRating, {
      score10: 0,
      emptyLabel: 'Pending\u0000\uD800 review\u001F',
      title: 'Lab\u0007\uDC00 note',
      testId: 'exp\u0000-id\uD800',
    })
  );
  assertCleanOutput(dirtyEmpty, 'ExpertStarRating dirty empty');
  assert.ok(dirtyEmpty.includes('Pending review'));
  assert.equal(extractAttr(dirtyEmpty, 'title'), 'Lab note');
  assert.equal(extractAttr(dirtyEmpty, 'data-testid'), 'exp-id');

  // All-control-char emptyLabel renders nothing.
  const controlOnly = renderIntl(
    'en',
    React.createElement(ExpertStarRating, {
      score10: -0,
      emptyLabel: '\u0000\uD800',
    })
  );
  assert.equal(controlOnly, '');

  // ExpertStarRating supports count, single-tile variant, and compact sr-only label.
  const compactExpert = renderIntl(
    'en',
    React.createElement(ExpertStarRating, {
      score10: 8.4,
      count: 15,
      variant: 'single',
      compactLabel: true,
    })
  );
  assert.match(compactExpert, /\bis-expert\b/);
  assert.match(compactExpert, /class="rate-stars-icons is-single"/);
  assert.equal((compactExpert.match(/<use /g) ?? []).length, 2);
  assert.equal(extractAttr(compactExpert, 'data-rating'), '4.2');
  assert.match(
    compactExpert,
    /<span class="rate-stars-count"[^>]*>\(15\)<\/span>/
  );
  assert.ok(
    compactExpert.includes(
      `<span class="sr-only">${enMessages.starRating.expertLabel}</span>`
    )
  );
  assert.equal(compactExpert.includes('rate-expert-stars-label'), false);
  assert.equal(compactExpert.includes('rate-score-badge-expert'), false);
  assert.ok(compactExpert.includes('rate-role-ico is-expert'));
  assertCleanOutput(compactExpert, 'ExpertStarRating compact single');
}

function testRatingRoleIconGuards(): void {
  // Invalid runtime kind falls back to user; non-boolean muted does not add is-muted.
  const badKind = renderToStaticMarkup(
    React.createElement(RatingRoleIcon, {
      kind: 'admin" onclick="alert(1)' as unknown as 'user',
      muted: 'yes' as unknown as boolean,
      className: 'custom\u0000-role\uD800\u001F',
    })
  );
  assert.ok(badKind.includes('class="rate-role-ico is-user custom-role"'));
  assert.equal(badKind.includes('is-muted'), false);
  assert.equal(badKind.includes('onclick'), false);
  assert.equal(extractAttr(badKind, 'aria-hidden'), 'true');
  assertCleanOutput(badKind, 'RatingRoleIcon bad kind');

  const mutedExpert = renderToStaticMarkup(
    React.createElement(RatingRoleIcon, {
      kind: 'expert',
      muted: true,
      className: '\u0000\uDC00   ',
    })
  );
  assert.ok(mutedExpert.includes('class="rate-role-ico is-expert is-muted"'));
  assertCleanOutput(mutedExpert, 'RatingRoleIcon muted expert');
}

function testProductImageGuards(): void {
  const fallback = React.createElement('span', { 'data-fb': '1' }, 'fb');

  // Unsafe URL schemes, protocol-relative, credentials, control chars, lone surrogates.
  const unsafeUrls = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'data:text/html;base64,PHNjcmlwdD4=',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/1234',
    '//evil.example/a.png',
    '/\\evil.example/a.png',
    'https://user:pass@cdn.example.com/a.png',
    'https://user@cdn.example.com/a.png',
    'https://cdn.example.com/a.png\u0000',
    'https://cdn.example.com/a\n.png',
    'https://cdn.example.com/\uD800.png',
    'https://cdn.example.com/\uDC00.png',
  ];
  for (const url of unsafeUrls) {
    const html = renderToStaticMarkup(
      React.createElement(ProductImage, {
        src: url,
        fallback,
        alt: 'item',
      })
    );
    assert.equal(
      html.includes('<img'),
      false,
      `unsafe url must fall back: ${JSON.stringify(url)}`
    );
    assert.equal(extractAttr(html, 'data-fb'), '1');
    assertCleanOutput(html, `ProductImage(${JSON.stringify(url)})`);
  }

  // Falls through unsafe primary src and unsafe fallbackSrc to the first safe fallbackSrc.
  const safeFallbackUrl = 'https://cdn.example.com/safe.png';
  const fallthrough = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: 'javascript:alert(1)',
      fallbackSrcs: [
        'data:image/png;base64,AA==',
        'https://u:p@cdn.example.com/secret.png',
        safeFallbackUrl,
      ],
      fallback,
      alt: 'Phone\u0000\uD800 Pro\u001F',
      title: 'Title\u0007\uDC00',
      width: -0,
      height: Number.NaN,
      style: {
        width: Number.POSITIVE_INFINITY,
        height: -10,
        objectFit: 'contain',
      },
    })
  );
  assertCleanOutput(fallthrough, 'ProductImage fallthrough');
  const renderedSrc = extractAttr(fallthrough, 'src');
  assert.equal(renderedSrc, safeFallbackUrl);
  assert.equal(new URL(renderedSrc!).protocol, 'https:');
  assert.equal(extractAttr(fallthrough, 'alt'), 'Phone Pro');
  assert.equal(extractAttr(fallthrough, 'title'), 'Title');
  assert.equal(extractAttr(fallthrough, 'width'), null);
  assert.equal(extractAttr(fallthrough, 'height'), null);
  assert.equal(fallthrough.includes('Infinity'), false);
  assert.equal(fallthrough.includes('-10'), false);

  // srcSet drops unsafe candidates and keeps valid ones.
  const primarySafe = 'https://cdn.example.com/main.png';
  const srcsetHtml = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: primarySafe,
      srcSet:
        'javascript:alert(1) 1x, https://cdn.example.com/main@2x.png 2x, https://u:p@cdn.example.com/bad.png 3x',
      fallback,
      alt: 'Main',
      width: 120,
      height: 80,
    })
  );
  assert.equal(extractAttr(srcsetHtml, 'src'), primarySafe);
  assert.equal(
    extractAttr(srcsetHtml, 'srcSet'),
    'https://cdn.example.com/main@2x.png 2x'
  );
  assert.equal(extractAttr(srcsetHtml, 'width'), '120');
  assert.equal(extractAttr(srcsetHtml, 'height'), '80');

  // Root-relative safe paths remain allowed.
  const relativeHtml = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: '/img/devices/demo.webp',
      fallback,
      alt: 'Demo',
    })
  );
  assert.equal(extractAttr(relativeHtml, 'src'), '/img/devices/demo.webp');

  // Negative/non-finite string dimensions are dropped.
  const badStringDims = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: '/img/devices/demo.webp',
      fallback,
      alt: 'Demo',
      width: '-0',
      height: 'Infinity',
    })
  );
  assert.equal(extractAttr(badStringDims, 'width'), null);
  assert.equal(extractAttr(badStringDims, 'height'), null);

  // Primitive fallback props (fallbackCategory, fallbackEntityType, fallbackSize) render
  // <ImagePlaceholder /> internally when current === null and custom fallback is omitted (DOS/Rate#4125).
  const primitivePlaceholderHtml = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: null,
      fallbackCategory: '/laptops',
      fallbackEntityType: 'product',
      alt: '',
    })
  );
  assert.equal(primitivePlaceholderHtml.includes('<img'), false);
  assert.match(primitivePlaceholderHtml, /\brate-image-placeholder-md\b/);
  assert.equal(extractAttr(primitivePlaceholderHtml, 'data-kind'), 'laptop');
  assertCleanOutput(
    primitivePlaceholderHtml,
    'ProductImage primitive fallback'
  );

  const primitiveFillHtml = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: 'javascript:alert(1)',
      fallbackCategory: 'cafes',
      fallbackSize: 'fill',
      alt: '',
    })
  );
  assert.equal(primitiveFillHtml.includes('<img'), false);
  assert.match(primitiveFillHtml, /\brate-image-placeholder-fill\b/);
  assert.equal(extractAttr(primitiveFillHtml, 'data-kind'), 'cafe');
  assertCleanOutput(primitiveFillHtml, 'ProductImage primitive fill fallback');

  // Custom fallback ReactNode still takes precedence over primitive fallback props when provided.
  const customOverPrimitiveHtml = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: null,
      fallback,
      fallbackCategory: 'cafes',
      fallbackSize: 'fill',
      alt: '',
    })
  );
  assert.equal(extractAttr(customOverPrimitiveHtml, 'data-fb'), '1');
  assert.equal(
    customOverPrimitiveHtml.includes('rate-image-placeholder'),
    false
  );
}

function testThumbImageGuards(): void {
  // Unsafe src renders ImagePlaceholder fallback tile, never <img>.
  const unsafeThumb = renderToStaticMarkup(
    React.createElement(ThumbImage, {
      src: 'javascript:alert(1)',
      alt: 'Bad\u0000\uD800 thumb',
      category: 'smartphones',
      size: 48,
    })
  );
  assert.equal(unsafeThumb.includes('<img'), false);
  assert.equal(extractAttr(unsafeThumb, 'data-kind'), 'phone');
  assert.match(unsafeThumb, /width:48px;height:48px/);
  assertCleanOutput(unsafeThumb, 'ThumbImage unsafe src');

  // Invalid sizes (-0, 0, negative, NaN, Infinity, -Infinity) fall back to 44px.
  for (const badSize of [
    -0,
    0,
    -24,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const html = renderToStaticMarkup(
      React.createElement(ThumbImage, {
        src: '/img/devices/demo.webp',
        alt: 'Thumb\u0007\uD800',
        category: 'laptops',
        className: 'cls\u0000\uDC00',
        size: badSize,
      })
    );
    assert.match(
      html,
      /width:44px;height:44px/,
      `size=${String(badSize)} falls back to 44px`
    );
    assert.equal(extractAttr(html, 'alt'), 'Thumb');
    assertCleanOutput(html, `ThumbImage(${String(badSize)})`);
  }

  // Oversized size clamps to 1024px.
  const huge = renderToStaticMarkup(
    React.createElement(ThumbImage, {
      src: '/img/devices/demo.webp',
      alt: 'Huge',
      size: 50_000,
    })
  );
  assert.match(huge, /width:1024px;height:1024px/);

  // ThumbImage forwards primitive fallback props to ProductImage without serializing <ImagePlaceholder /> JSX (DOS/Rate#4125).
  const hereDir = dirname(fileURLToPath(import.meta.url));
  const thumbSrc = readFileSync(join(hereDir, '..', 'ThumbImage.tsx'), 'utf8');
  assert.doesNotMatch(
    thumbSrc,
    /<ImagePlaceholder\b/,
    'ThumbImage.tsx must not render <ImagePlaceholder /> JSX across ProductImage client boundary (DOS/Rate#4125)'
  );
  assert.match(
    thumbSrc,
    /\bfallbackSize="fill"/,
    'ThumbImage.tsx must pass primitive fallbackSize="fill" to ProductImage'
  );
}

function testImagePlaceholderGuards(): void {
  // Invalid runtime size falls back to md.
  const badSize = renderToStaticMarkup(
    React.createElement(ImagePlaceholder, {
      category: '/cafes\u0000\uD800',
      size: 'xl" data-x="1' as unknown as 'md',
    })
  );
  assert.match(badSize, /\brate-image-placeholder-md\b/);
  assert.equal(extractAttr(badSize, 'data-kind'), 'cafe');
  assert.equal(badSize.includes('data-x'), false);
  assertCleanOutput(badSize, 'ImagePlaceholder badSize');

  // Prototype-pollution keys resolve to generic safely.
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const html = renderToStaticMarkup(
      React.createElement(ImagePlaceholder, {
        category: key,
        entityType: key,
      })
    );
    assert.equal(extractAttr(html, 'data-kind'), 'generic');
    assert.equal(extractAttr(html, 'aria-hidden'), 'true');
  }
}

testStarRatingGuards();
testExpertStarRatingGuards();
testRatingRoleIconGuards();
testProductImageGuards();
testThumbImageGuards();
testImagePlaceholderGuards();
console.warn('elementary-media-rating-guards.test.ts passed');
