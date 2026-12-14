import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import BusinessDirectoryView from '../BusinessDirectoryView';
import BusinessLogoImage, {
  type BusinessLogoFetchPriority,
  type BusinessLogoSize,
} from '../BusinessLogoImage';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const require = createRequire(import.meta.url);

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, timeZone: 'UTC', messages: {} },
      element
    )
  );
}

function makeBusiness(index: number): PublicBusinessProfile {
  const num = index + 1;
  return {
    id: `11111111-1111-4111-8111-${String(393100000000 + num).padStart(12, '0')}`,
    slug: `verified-biz-${num}`,
    name: `Verified Business ${num}`,
    legal_name: `Verified Business ${num} JSC`,
    primary_type: 'seller',
    business_roles: ['seller', 'service_provider'],
    country_code: 'VN',
    website_url: `https://biz${num}.example.vn`,
    primary_domain: `biz${num}.example.vn`,
    additional_domains: [],
    logo_url: `https://cdn.rate.vn/businesses/biz-${num}.webp`,
    description: `Verified business ${num} description for CWV containment test.`,
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: num + 2,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function extractImgTag(html: string): string {
  const match = html.match(/<img\b[^>]*>/);
  assert.ok(match, `Expected an <img> tag in HTML: ${html}`);
  return match[0];
}

function extractCardBlock(html: string, slug: string): string {
  const marker = `data-testid="business-card-${slug}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Expected card for ${slug} in SSR HTML`);
  const tagStart = html.lastIndexOf('<div', start);
  assert.notEqual(tagStart, -1, `Expected opening <div for card ${slug}`);
  const nextCard = html.indexOf('data-testid="business-card-', start + 1);
  if (nextCard === -1) {
    return html.slice(tagStart);
  }
  const nextTagStart = html.lastIndexOf('<div', nextCard);
  return html.slice(tagStart, nextTagStart);
}

function extractCardClassTokens(cardBlock: string): string[] {
  const openTagMatch = cardBlock.match(/^<div\b[^>]*>/);
  assert.ok(openTagMatch, `Expected opening card <div> tag in: ${cardBlock}`);
  const classMatch = openTagMatch[0].match(/\bclass="([^"]+)"/);
  assert.ok(
    classMatch,
    `Expected class attribute on card <div>: ${openTagMatch[0]}`
  );
  return classMatch[1]!.split(/\s+/).filter(Boolean);
}

function stripAtRuleBlocks(css: string, atRulePrefix: string): string {
  let result = '';
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(atRulePrefix, idx);
    if (start === -1) {
      result += css.slice(idx);
      break;
    }
    const openBrace = css.indexOf('{', start + atRulePrefix.length);
    if (openBrace === -1) {
      result += css.slice(idx);
      break;
    }
    result += css.slice(idx, start);
    let depth = 0;
    let cursor = openBrace;
    while (cursor < css.length) {
      const ch = css[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    idx = cursor;
  }
  return result;
}

function testBusinessLogoImageIntrinsicSizeAndFetchPriority() {
  // 1. Default md size emits width="44" height="44", loading="lazy", and omits fetchPriority.
  const mdHtml = renderToStaticMarkup(
    React.createElement(BusinessLogoImage, {
      name: 'CellphoneS Vietnam',
      logoUrl: 'https://cdn.rate.vn/businesses/cellphones.webp',
    })
  );
  const mdImg = extractImgTag(mdHtml);
  assert.match(mdImg, /\bwidth="44"/);
  assert.match(mdImg, /\bheight="44"/);
  assert.match(mdImg, /\bloading="lazy"/);
  assert.doesNotMatch(mdImg, /\bfetchpriority=/i);
  assert.match(mdImg, /\bh-auto\b/);
  assert.match(mdImg, /\bw-auto\b/);
  assert.match(mdImg, /\bobject-contain\b/);
  assert.doesNotMatch(mdImg, /\bobject-cover\b/);

  // 2. lg size + eager + fetchPriority="high" emits width="64" height="64" and fetchPriority before src.
  const lgHeroHtml = renderToStaticMarkup(
    React.createElement(BusinessLogoImage, {
      name: 'VinFast Auto',
      logoUrl: 'https://cdn.rate.vn/businesses/vinfast.webp',
      size: 'lg',
      loading: 'eager',
      fetchPriority: 'high',
    })
  );
  const lgHeroImg = extractImgTag(lgHeroHtml);
  assert.match(lgHeroImg, /\bwidth="64"/);
  assert.match(lgHeroImg, /\bheight="64"/);
  assert.match(lgHeroImg, /\bloading="eager"/);
  assert.match(lgHeroImg, /\bfetchpriority="high"/i);
  const fpIdx = lgHeroImg.toLowerCase().indexOf('fetchpriority="high"');
  const loadIdx = lgHeroImg.indexOf('loading="eager"');
  const srcIdx = lgHeroImg.indexOf('src="https://cdn.rate.vn/');
  assert.ok(
    loadIdx !== -1 &&
      fpIdx !== -1 &&
      srcIdx !== -1 &&
      loadIdx < srcIdx &&
      fpIdx < srcIdx,
    `loading and fetchPriority must precede src on <img>: ${lgHeroImg}`
  );

  // 3. Valid fetchPriority values ("low", "auto") forward cleanly.
  for (const priority of [
    'low',
    'auto',
  ] as const satisfies readonly BusinessLogoFetchPriority[]) {
    const html = renderToStaticMarkup(
      React.createElement(BusinessLogoImage, {
        name: 'Priority Test',
        logoUrl: 'https://cdn.rate.vn/businesses/priority.webp',
        fetchPriority: priority,
      })
    );
    const img = extractImgTag(html);
    assert.match(img, new RegExp(`\\bfetchpriority="${priority}"`, 'i'));
  }

  // 4. Invalid runtime fetchPriority, loading, and prototype-polluting size fail closed.
  const invalidHtml = renderToStaticMarkup(
    React.createElement(BusinessLogoImage, {
      name: 'Adversarial Test',
      logoUrl: 'https://cdn.rate.vn/businesses/adversarial.webp',
      size: '__proto__' as unknown as BusinessLogoSize,
      loading: 'auto' as unknown as 'lazy',
      fetchPriority: 'urgent' as unknown as BusinessLogoFetchPriority,
    })
  );
  const invalidImg = extractImgTag(invalidHtml);
  assert.match(invalidImg, /\bwidth="44"/);
  assert.match(invalidImg, /\bheight="44"/);
  assert.match(invalidImg, /\bloading="lazy"/);
  assert.doesNotMatch(invalidImg, /\bfetchpriority=/i);

  // 5. Fallback tile (missing/unsafe URL or prototype size) omits <img> and preload links.
  for (const badLogoUrl of [
    null,
    'javascript:alert(1)',
    'http://insecure.example/logo.png',
  ]) {
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(BusinessLogoImage, {
        name: 'No Logo Business',
        logoUrl: badLogoUrl,
        size: 'lg',
        loading: 'eager',
        fetchPriority: 'high',
      })
    );
    assert.match(fallbackHtml, /data-business-logo="fallback"/);
    assert.equal(fallbackHtml.includes('<img'), false);
    assert.doesNotMatch(fallbackHtml, /<link\b[^>]*rel="preload"/i);
  }

  const protoFallbackHtml = renderToStaticMarkup(
    React.createElement(BusinessLogoImage, {
      name: 'Proto Fallback Business',
      logoUrl: null,
      size: '__proto__' as unknown as BusinessLogoSize,
    })
  );
  assert.match(protoFallbackHtml, /data-business-logo="fallback"/);
  assert.match(protoFallbackHtml, /<svg\b[^>]*\bwidth="20"/);
  assert.match(protoFallbackHtml, /<svg\b[^>]*\bheight="20"/);
}

function testBusinessDirectoryLcpAndContainmentSsr(): string[] {
  const businesses = Array.from({ length: 8 }, (_, idx) => makeBusiness(idx));
  const collectedCardClasses = new Set<string>();

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const html = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: businesses,
        initialTotal: businesses.length,
      })
    );

    // Lazy cards (>= 2) must never emit <link rel="preload"> hints in SSR HTML.
    for (let i = 2; i < businesses.length; i += 1) {
      const lazyUrl = businesses[i]!.logo_url!;
      assert.doesNotMatch(
        html,
        new RegExp(
          `<link\\b[^>]*rel="preload"[^>]*href="${lazyUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`,
          'i'
        ),
        `${locale} lazy card ${i} must not emit image preload link`
      );
    }

    // Card 0: above-the-fold LCP card -> eager + fetchPriority="high" + layout/style containment only.
    const card0 = extractCardBlock(html, businesses[0]!.slug);
    for (const token of extractCardClassTokens(card0)) {
      collectedCardClasses.add(token);
    }
    const img0 = extractImgTag(card0);
    assert.match(img0, /\bloading="eager"/, `${locale} card 0 must be eager`);
    assert.match(
      img0,
      /\bfetchpriority="high"/i,
      `${locale} card 0 must set fetchPriority="high"`
    );
    assert.match(img0, /\bwidth="44"/);
    assert.match(img0, /\bheight="44"/);
    assert.ok(
      card0.includes('[@media_screen]:[contain:layout_style]'),
      `${locale} card 0 must use @media screen layout+style containment`
    );
    assert.equal(
      card0.includes('content-visibility:auto'),
      false,
      `${locale} card 0 must not use content-visibility:auto above the fold`
    );

    // Card 1: above-the-fold neighbor -> eager, no fetchPriority, layout/style containment only.
    const card1 = extractCardBlock(html, businesses[1]!.slug);
    for (const token of extractCardClassTokens(card1)) {
      collectedCardClasses.add(token);
    }
    const img1 = extractImgTag(card1);
    assert.match(img1, /\bloading="eager"/, `${locale} card 1 must be eager`);
    assert.doesNotMatch(
      img1,
      /\bfetchpriority=/i,
      `${locale} card 1 must omit fetchPriority`
    );
    assert.match(img1, /\bwidth="44"/);
    assert.match(img1, /\bheight="44"/);
    assert.ok(card1.includes('[@media_screen]:[contain:layout_style]'));
    assert.equal(card1.includes('content-visibility:auto'), false);

    // Cards 2..5: lazy, no fetchPriority, layout/style containment only (visible on 3-col desktop).
    for (let i = 2; i < 6; i += 1) {
      const card = extractCardBlock(html, businesses[i]!.slug);
      for (const token of extractCardClassTokens(card)) {
        collectedCardClasses.add(token);
      }
      const img = extractImgTag(card);
      assert.match(
        img,
        /\bloading="lazy"/,
        `${locale} card ${i} must stay lazy`
      );
      assert.doesNotMatch(
        img,
        /\bfetchpriority=/i,
        `${locale} card ${i} must omit fetchPriority`
      );
      assert.match(img, /\bwidth="44"/);
      assert.match(img, /\bheight="44"/);
      assert.ok(card.includes('[@media_screen]:[contain:layout_style]'));
      assert.equal(card.includes('content-visibility:auto'), false);
    }

    // Cards 6..7: off-screen below-the-fold -> lazy + @media screen content-visibility: auto + intrinsic block size.
    for (let i = 6; i < businesses.length; i += 1) {
      const card = extractCardBlock(html, businesses[i]!.slug);
      for (const token of extractCardClassTokens(card)) {
        collectedCardClasses.add(token);
      }
      const img = extractImgTag(card);
      assert.match(
        img,
        /\bloading="lazy"/,
        `${locale} card ${i} must stay lazy`
      );
      assert.doesNotMatch(
        img,
        /\bfetchpriority=/i,
        `${locale} card ${i} must omit fetchPriority`
      );
      assert.match(img, /\bwidth="44"/);
      assert.match(img, /\bheight="44"/);
      assert.ok(
        card.includes('[@media_screen]:[content-visibility:auto]'),
        `${locale} off-screen card ${i} must use @media screen content-visibility: auto`
      );
      assert.ok(
        card.includes(
          '[@media_screen]:[contain-intrinsic-block-size:auto_260px]'
        ),
        `${locale} off-screen card ${i} must define @media screen contain-intrinsic-block-size`
      );
      assert.equal(
        card.includes('[@media_screen]:[contain:layout_style]'),
        false,
        `${locale} off-screen card ${i} should not redundantly emit contain:layout_style alongside content-visibility:auto`
      );
    }
  }

  return Array.from(collectedCardClasses);
}

async function testTailwindMediaScreenContainmentCompilation(
  cardClassTokens: readonly string[]
) {
  const tw = require('tailwindcss') as {
    compile: (
      css: string,
      opts: {
        loadStylesheet: (
          id: string,
          base: string
        ) => Promise<{ path: string; base: string; content: string }>;
      }
    ) => Promise<{ build: (candidates: string[]) => string }>;
  };

  const compiler = await tw.compile('@import "tailwindcss/utilities.css";', {
    loadStylesheet: async (id, base) => {
      const resolved = require.resolve(id, { paths: [base || webSrcDir] });
      return {
        path: resolved,
        base: dirname(resolved),
        content: readFileSync(resolved, 'utf8'),
      };
    },
  });

  const css = compiler.build([...cardClassTokens]);

  assert.match(css, /@media screen\s*\{/);
  assert.match(css, /contain:\s*layout style;/);
  assert.match(css, /content-visibility:\s*auto;/);
  assert.match(css, /contain-intrinsic-block-size:\s*auto 260px;/);

  // Strip @media screen blocks via brace-balanced parser and confirm zero
  // unguarded containment rules leak to print media.
  const withoutMediaScreen = stripAtRuleBlocks(css, '@media screen');
  assert.doesNotMatch(
    withoutMediaScreen,
    /content-visibility\s*:/,
    'content-visibility must be scoped strictly to @media screen'
  );
  assert.doesNotMatch(
    withoutMediaScreen,
    /contain\s*:/,
    'contain must be scoped strictly to @media screen'
  );
  assert.doesNotMatch(
    withoutMediaScreen,
    /contain-intrinsic-block-size\s*:/,
    'contain-intrinsic-block-size must be scoped strictly to @media screen'
  );
}

function testBusinessProfileHeroAndSourceHygiene() {
  const profilePageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
    'utf8'
  );
  const logoTagMatch = profilePageSrc.match(/<BusinessLogoImage\b[\s\S]*?\/>/);
  assert.ok(
    logoTagMatch,
    'businesses/[slug]/page.tsx must render <BusinessLogoImage />'
  );
  assert.match(
    logoTagMatch[0],
    /\bsize="lg"/,
    'businesses/[slug] hero logo must use size="lg"'
  );
  assert.match(
    logoTagMatch[0],
    /\bloading="eager"/,
    'businesses/[slug] hero logo must use loading="eager"'
  );
  assert.match(
    logoTagMatch[0],
    /\bfetchPriority="high"/,
    'businesses/[slug] hero logo must pass fetchPriority="high"'
  );

  for (const rel of [
    'components/business/BusinessLogoImage.tsx',
    'components/business/BusinessDirectoryView.tsx',
    'app/[locale]/businesses/[slug]/page.tsx',
  ] as const) {
    const src = readFileSync(join(webSrcDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${rel} must contain zero em-dashes or en-dashes`
    );
    assert.doesNotMatch(
      src,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${rel} must keep 5-star ratings only`
    );
    assert.doesNotMatch(
      src,
      /object-cover/,
      `${rel} must not use object-cover`
    );
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
      `${rel} must contain zero hardcoded hex colors`
    );
  }
}

async function main() {
  testBusinessLogoImageIntrinsicSizeAndFetchPriority();
  const cardClassTokens = testBusinessDirectoryLcpAndContainmentSsr();
  await testTailwindMediaScreenContainmentCompilation(cardClassTokens);
  testBusinessProfileHeroAndSourceHygiene();
  console.log('✅ business logo LCP & containment suite passed');
}

void main();
