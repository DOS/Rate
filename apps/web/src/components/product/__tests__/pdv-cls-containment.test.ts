import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';
import ProductHeroGallery from '../ProductHeroGallery';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const productEntryPath = join(webSrcDir, 'app/style/scss/product.scss');
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');

function extractImgTags(html: string): string[] {
  return html.match(/<img\b[^>]*>/g) ?? [];
}

/**
 * Extract the balanced brace block `{ ... }` starting at `openBraceIndex`.
 * Works reliably on nested `@media` blocks in compiled CSS.
 */
function extractBalancedBlock(css: string, openBraceIndex: number): string {
  assert.equal(
    css[openBraceIndex],
    '{',
    `Expected '{' at index ${openBraceIndex}`
  );
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex, i + 1);
    }
  }
  assert.fail(`Unbalanced '{' at index ${openBraceIndex}`);
}

/** Collect all balanced `@media` blocks whose prelude matches `mediaPattern`. */
function collectMediaBlocks(css: string, mediaPattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(mediaPattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

/** Collect all declaration blocks for an exact selector in a CSS slice. */
function collectRuleDeclarations(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[{};])(${escaped})\\{([^}]*)\\}`, 'g');
  const out: string[] = [];
  for (const match of css.matchAll(re)) {
    if (match[2]) out.push(match[2]);
  }
  return out;
}

describe('PDV mobile CLS elimination and below-fold CSS containment (DOS/Rate#3925)', () => {
  const compiledProductCss = sass.compile(productEntryPath, {
    style: 'compressed',
  }).css;

  it('renders explicit intrinsic width and height attributes on primary hero and thumbnail images in SSR HTML', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: [
          'https://cdn.example.com/phone-front.webp',
          'https://cdn.example.com/phone-back.webp',
          'https://cdn.example.com/phone-side.webp',
        ],
        primarySrcSet:
          'https://cdn.example.com/phone-front-350.webp 350w, https://cdn.example.com/phone-front-700.webp 700w',
        primarySizes: '(max-width: 767.98px) 104px, 350px',
        alt: 'Test Flagship Phone',
        fallback: React.createElement('span', null, 'fallback'),
        zoomLabel: 'Zoom product photo',
        closeLabel: 'Close lightbox',
        thumbLabelPrefix: 'Product photo',
      })
    );

    const imgs = extractImgTags(html);
    // 3 thumbnails + 1 primary hero image (dialog image is only mounted when open).
    assert.equal(
      imgs.length,
      4,
      `Expected 4 SSR <img> tags (3 thumbs + 1 hero), got ${imgs.length}`
    );

    for (const tag of imgs) {
      assert.match(
        tag,
        /\bwidth="[1-9]\d*"/,
        `Every gallery <img> must emit a positive width attribute: ${tag}`
      );
      assert.match(
        tag,
        /\bheight="[1-9]\d*"/,
        `Every gallery <img> must emit a positive height attribute: ${tag}`
      );
    }

    const thumbTags = imgs.slice(0, 3);
    for (const thumb of thumbTags) {
      assert.match(thumb, /\bwidth="44"/);
      assert.match(thumb, /\bheight="44"/);
      assert.match(thumb, /\bobject-contain\b/);
      assert.match(thumb, /\bh-auto\b/);
      assert.match(thumb, /\bw-auto\b/);
    }

    const heroTag = imgs[3]!;
    assert.match(heroTag, /\bwidth="350"/);
    assert.match(heroTag, /\bheight="350"/);
    assert.match(heroTag, /alt="Test Flagship Phone"/);
    assert.match(heroTag, /fetchpriority="high"/i);
  });

  it('renders explicit intrinsic dimensions for single-image galleries and safe fallback for empty galleries', () => {
    const singleHtml = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: ['https://cdn.example.com/single-phone.webp'],
        alt: 'Single Photo Phone',
        fallback: React.createElement('span', null, 'fallback'),
        zoomLabel: 'Zoom',
        closeLabel: 'Close',
        thumbLabelPrefix: 'Photo',
      })
    );

    const singleImgs = extractImgTags(singleHtml);
    assert.equal(singleImgs.length, 1);
    assert.match(singleImgs[0]!, /\bwidth="350"/);
    assert.match(singleImgs[0]!, /\bheight="350"/);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ProductHeroGallery, {
        images: [],
        alt: 'No Photo Phone',
        fallback: React.createElement(
          'span',
          { 'data-testid': 'no-img' },
          'empty'
        ),
        zoomLabel: 'Zoom',
        closeLabel: 'Close',
        thumbLabelPrefix: 'Photo',
      })
    );

    assert.equal(extractImgTags(emptyHtml).length, 0);
    assert.match(emptyHtml, /rate-pdv-media/);
    assert.match(emptyHtml, /data-testid="no-img"/);
  });

  it('stabilizes desktop and mobile .rate-pdv-media and .rate-pdv-hero-score geometry in compiled product.scss', () => {
    // Desktop base rules for .rate-pdv-media and its nested img.
    const mediaDecls = collectRuleDeclarations(
      compiledProductCss,
      '.rate-pdv-media'
    );
    assert.ok(
      mediaDecls.some((d) =>
        /min-height:calc\(350px \+ 2\.5rem \+ 2px\)/.test(d)
      ),
      'desktop .rate-pdv-media must reserve 350px image + 2.5rem padding + 2px border'
    );

    const mediaImgDecls = collectRuleDeclarations(
      compiledProductCss,
      '.rate-pdv-media img'
    );
    assert.ok(
      mediaImgDecls.some(
        (d) =>
          /width:auto/.test(d) &&
          /height:auto/.test(d) &&
          /max-width:100%/.test(d) &&
          /max-height:350px/.test(d) &&
          /object-fit:contain/.test(d)
      ),
      'desktop .rate-pdv-media img must preserve aspect ratio with width:auto, height:auto, max-height:350px, object-fit:contain'
    );

    // Mobile <= 767.98px rules for .rate-pdv-media and .rate-pdv-media img.
    const mobileBlocks = collectMediaBlocks(
      compiledProductCss,
      /@media\s*\(max-width:\s*767\.98px\)/
    );
    assert.ok(mobileBlocks.length > 0, 'mobile @media block must exist');
    const mobileCss = mobileBlocks.join('\n');
    const mobileMediaDecls = collectRuleDeclarations(
      mobileCss,
      '.rate-pdv-media'
    );
    assert.ok(
      mobileMediaDecls.some((d) =>
        /min-height:calc\(104px \+ \.75rem \+ 2px\)|min-height:calc\(104px \+ 0\.75rem \+ 2px\)/.test(
          d
        )
      ),
      'mobile .rate-pdv-media must reserve 104px image + 0.75rem padding + 2px border to eliminate post-decode CLS'
    );
    const mobileImgDecls = collectRuleDeclarations(
      mobileCss,
      '.rate-pdv-media img'
    );
    assert.ok(
      mobileImgDecls.some((d) => /max-height:104px/.test(d)),
      'mobile .rate-pdv-media img must cap max-height at 104px'
    );

    // .rate-pdv-hero-score base (mobile) and desktop (min-width: 768px) geometry.
    const heroScoreDecls = collectRuleDeclarations(
      compiledProductCss,
      '.rate-pdv-hero-score'
    );
    assert.ok(
      heroScoreDecls.some(
        (d) =>
          /min-height:1\.75rem/.test(d) &&
          /line-height:1\.35/.test(d) &&
          /font-variant-numeric:tabular-nums/.test(d)
      ),
      'base .rate-pdv-hero-score must lock min-height:1.75rem, line-height:1.35, and tabular-nums'
    );

    const desktopBlocks = collectMediaBlocks(
      compiledProductCss,
      /@media\s*\(min-width:\s*768px\)/
    );
    const desktopScoreDecls = collectRuleDeclarations(
      desktopBlocks.join('\n'),
      '.rate-pdv-hero-score'
    );
    assert.ok(
      desktopScoreDecls.some((d) => /min-height:2rem/.test(d)),
      'desktop .rate-pdv-hero-score must reserve min-height:2rem'
    );
  });

  it('scopes below-the-fold CSS containment to @media screen, preserves anchor scroll-margin, and stays within CSS budget', () => {
    const compiledBytes = Buffer.byteLength(compiledProductCss, 'utf8');
    assert.ok(
      compiledBytes <= 19_000,
      `compiled product.scss (${compiledBytes} B) must stay <= 19,000 B`
    );

    // Every content-visibility: auto rule must live inside @media screen so
    // print media never skips off-screen sections.
    const screenBlocks = collectMediaBlocks(
      compiledProductCss,
      /@media screen\b/
    );
    assert.ok(screenBlocks.length > 0, '@media screen block must exist');
    const screenCss = screenBlocks.join('\n');

    let strippedCss = compiledProductCss;
    for (const block of screenBlocks) {
      strippedCss = strippedCss.replace(block, '');
    }
    assert.doesNotMatch(
      strippedCss,
      /content-visibility\s*:\s*auto/,
      'content-visibility: auto must be scoped strictly to @media screen (never apply to print)'
    );

    assert.match(
      screenCss,
      /#price-history-section[^}]*content-visibility:auto/,
      '#price-history-section must apply content-visibility: auto in @media screen'
    );
    assert.match(
      screenCss,
      /#jreviews-section[^}]*content-visibility:auto/,
      '#jreviews-section must apply content-visibility: auto in @media screen'
    );
    assert.match(screenCss, /contain-intrinsic-block-size:auto 560px/);
    assert.match(screenCss, /contain-intrinsic-block-size:auto 900px/);

    // `#offers-table` isolates layout/style without skipping off-screen
    // rendering so visible merchant price verdicts remain in `body.innerText()`.
    const offersDecls = collectRuleDeclarations(screenCss, '#offers-table');
    assert.ok(
      offersDecls.some((d) => /contain:layout style/.test(d)),
      '#offers-table must apply contain: layout style in @media screen'
    );
    assert.doesNotMatch(
      screenCss,
      /#offers-table[^}]*content-visibility:auto/,
      '#offers-table must not apply content-visibility: auto (preserves body.innerText() price verdicts)'
    );

    // Anchor clearance comes from global html { scroll-padding-top } in
    // _custom.scss (DOS/Rate#6949) so offsets are never double-counted.
    const customScss = readFileSync(
      join(webSrcDir, 'app/style/scss/_custom.scss'),
      'utf8'
    );
    assert.match(
      customScss,
      /html\s*\{[^}]*scroll-padding-top:\s*calc\(5rem \+ var\(--rate-pdv-jump-clearance,\s*0px\)\)/
    );
    for (const id of [
      '#offers-table',
      '#pdv-price-history',
      '#price-history-section',
      '#specs-section',
      '#jreviews-section',
    ]) {
      assert.doesNotMatch(
        compiledProductCss,
        new RegExp(`${id}[^\\{]*\\{[^\\}]*scroll-margin-top:`),
        `${id} must not duplicate scroll-margin-top on top of global scroll-padding-top`
      );
    }
  });

  it('keeps 100% SSR HTML intact for PDV SEO sections (no ssr: false)', () => {
    const pageSrc = readFileSync(pdvPagePath, 'utf8');
    assert.doesNotMatch(
      pageSrc,
      /\bssr\s*:\s*false\b/,
      'smartphones/[slug]/page.tsx must never use ssr: false'
    );
    for (const marker of [
      'application/ld+json',
      'id="specs-section"',
      '<JReviewsSection',
      'id="pdv-price-history"',
      'id="offers-table"',
    ]) {
      assert.ok(
        pageSrc.includes(marker),
        `PDV SSR page must preserve ${marker}`
      );
    }
  });
});
