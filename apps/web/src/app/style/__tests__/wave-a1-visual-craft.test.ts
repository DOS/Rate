import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const styleDir = join(here, '..');
const scssDir = join(styleDir, 'scss');
const webSrcDir = join(here, '../../..');
const repoRoot = join(webSrcDir, '../../..');

const tailwindCssPath = join(styleDir, 'tailwind.css');
const homeCssPath = join(styleDir, 'home.css');
const styleScssPath = join(scssDir, 'style.scss');
const customScssPath = join(scssDir, '_custom.scss');
const themeScssPath = join(scssDir, '_theme.scss');
const homePagePath = join(webSrcDir, 'app/[locale]/page.tsx');
const productCardCssPath = join(
  webSrcDir,
  'components/product/product-card.css'
);
const proposalHtmlPath = join(
  repoRoot,
  'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html'
);
const selfTestPath = fileURLToPath(import.meta.url);

function stripCssComments(source: string, stripLineComments = false): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return stripLineComments
    ? withoutBlock.replace(/^\s*\/\/.*$/gm, '')
    : withoutBlock;
}

function collectStyleFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.next' ||
      entry.name === '__tests__'
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectStyleFiles(full));
    } else if (/\.(?:css|scss)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.next' ||
      entry.name === '__tests__'
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(?:tsx?|css|scss)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('Wave A1 visual craft, spring motion, typography & subgrid (DOS/Rate#4146)', () => {
  const tailwindRaw = readFileSync(tailwindCssPath, 'utf8');
  const tailwindCss = stripCssComments(tailwindRaw);
  const homeCssRaw = readFileSync(homeCssPath, 'utf8');
  const homeCss = stripCssComments(homeCssRaw);
  const homePageRaw = readFileSync(homePagePath, 'utf8');
  const themeRaw = readFileSync(themeScssPath, 'utf8');
  const themeScss = stripCssComments(themeRaw, true);
  const productCardRaw = readFileSync(productCardCssPath, 'utf8');
  const productCardCss = stripCssComments(productCardRaw);

  it('sets scrollbar-gutter: stable and editorial text-wrap rules inside @layer bootstrap-reboot without 100vw overflow regressions', () => {
    const rebootMatch = tailwindCss.match(
      /@layer\s+bootstrap-reboot\s*\{([\s\S]*?)\n\}/
    );
    assert.ok(
      rebootMatch && rebootMatch[1],
      'tailwind.css must declare @layer bootstrap-reboot'
    );
    const rebootBody = rebootMatch[1];

    assert.match(
      rebootBody,
      /html\s*\{[^}]*scrollbar-gutter:\s*stable;[^}]*\}/,
      '@layer bootstrap-reboot must set html { scrollbar-gutter: stable; }'
    );
    assert.match(
      rebootBody,
      /h1,\s*h2,\s*h3,\s*h4\s*\{[^}]*text-wrap:\s*balance;[^}]*\}/,
      '@layer bootstrap-reboot must balance h1..h4 display and section headings'
    );
    assert.match(
      rebootBody,
      /p,\s*blockquote\s*\{[^}]*text-wrap:\s*pretty;[^}]*\}/,
      '@layer bootstrap-reboot must apply text-wrap: pretty to paragraphs and blockquotes'
    );

    // Ensure no stylesheet or TSX class introduces bare width: 100vw / w-screen full-bleed
    // containers that would overflow horizontally when scrollbar-gutter: stable is active.
    for (const filePath of collectSourceFiles(webSrcDir)) {
      const content = stripCssComments(
        readFileSync(filePath, 'utf8'),
        filePath.endsWith('.scss')
      );
      const rel = relative(webSrcDir, filePath);
      assert.doesNotMatch(
        content,
        /\bw-screen\b|(?:^|[;{\s])(?:min-)?width\s*:\s*100vw\s*[;!]/m,
        `${rel} must not use bare w-screen or width: 100vw layout containers with scrollbar-gutter: stable`
      );
    }
  });

  it('applies 800-weight editorial headings/numerals and tabular-nums alignment across scores and prices', () => {
    assert.match(
      tailwindCss,
      /\.hero-header\s+h1,\s*\[data-testid='pdv-hero-card'\]\s+h1\s*\{[^}]*font-weight:\s*800\s*!important;/,
      'tailwind.css must apply 800 weight to hero and PDV primary H1 headings'
    );
    assert.match(
      tailwindCss,
      /\[data-testid='jreviews-overall-value'\],\s*\.rate-stars-lg\s+\.rate-stars-value,\s*\[data-testid='pdv-hero-score'\]\s+\.rate-stars-value\s*\{[^}]*font-weight:\s*800;[^}]*font-variant-numeric:\s*tabular-nums;/,
      'tailwind.css must apply 800 weight and tabular-nums to primary score numerals'
    );
    assert.match(
      tailwindCss,
      /\.rate-user-stars,\s*\.rate-stars-value,\s*\.rate-stars-count,\s*\.rate-pdv-price-line\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/,
      'tailwind.css must enforce tabular-nums on star rating rows, counts, and PDV price lines'
    );
    assert.match(
      productCardCss,
      /\.rate-product-card-title\s*\{[^}]*text-wrap:\s*balance;[^}]*-webkit-line-clamp:\s*2;[^}]*line-clamp:\s*2;/,
      'product-card.css must apply text-wrap: balance alongside 2-line clamp on .rate-product-card-title'
    );
    assert.match(
      productCardCss,
      /\.rate-product-card-scores\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/,
      'product-card.css must enforce tabular-nums on .rate-product-card-scores'
    );
  });

  it('pairs 800-weight homepage hero H1 with DESIGN.md 2.85rem / 1.14 scale and removes conflicting home.css h1 overrides to prevent desktop font-swap CLS (DOS/Rate#4157)', () => {
    const heroIdx = homePageRaw.indexOf('className="hero-header ');
    assert.notEqual(
      heroIdx,
      -1,
      'app/[locale]/page.tsx must render .hero-header'
    );
    const heroSlice = homePageRaw.slice(heroIdx, heroIdx + 1_600);
    const h1Match = heroSlice.match(/<h1\s+className="([^"]+)"/);
    assert.ok(
      h1Match && h1Match[1],
      '.hero-header must contain an <h1 className="..."> headline'
    );
    const h1Classes = h1Match[1];

    const clampMatch = h1Classes.match(
      /\btext-\[clamp\(([0-9.]+)rem,([0-9.]+)vw,([0-9.]+)rem\)\]!/
    );
    assert.ok(
      clampMatch,
      `.hero-header h1 must declare fluid clamp() rem/vw/rem sizing (found: ${h1Classes})`
    );
    const minRem = Number(clampMatch[1]);
    const fluidVw = Number(clampMatch[2]);
    const maxRem = Number(clampMatch[3]);

    assert.equal(
      minRem,
      2,
      '.hero-header h1 must keep 2rem mobile floor so mobile CLS stays 0'
    );
    assert.ok(
      maxRem <= 2.85,
      `.hero-header h1 max size (${maxRem}rem) must not exceed DESIGN.md 2.85rem at 800 weight; 3.25rem overflows max-w-[960px] from 2 to 3 lines when deferred fontInter swaps in (CLS 0.2325)`
    );
    const maxCapViewportPx = (maxRem * 16) / (fluidVw / 100);
    assert.ok(
      maxCapViewportPx <= 1_050,
      `.hero-header h1 fluid slope (${fluidVw}vw -> cap at ${Math.round(maxCapViewportPx)}px) must reach ${maxRem}rem by 1050px alongside max-w-[960px] so 1024-1150px viewports never flip line counts on font swap`
    );
    assert.match(
      h1Classes,
      /\bleading-\[1\.14\]!/,
      '.hero-header h1 must use DESIGN.md 1.14 display line-height'
    );

    assert.match(
      homeCss,
      /^\.hero-header\s*\{/m,
      'home.css must preserve .hero-header flex container layout'
    );
    assert.doesNotMatch(
      homeCss,
      /\.hero-header\s+h1\b/,
      'home.css must not declare legacy .hero-header h1 font-size/line-height overrides'
    );
  });

  it('defines perceptual color-mix(in oklab, ...) tokens in light and dark themes and forbids color-mix(in oklch)', () => {
    for (const token of [
      '--color-surface-hover: var(--rate-surface-hover)',
      '--color-border-hover: var(--rate-border-hover)',
      '--rate-surface-hover: color-mix(\n      in oklab,',
      '--rate-border-hover: color-mix(\n      in oklab,',
      '--rate-ring-soft: color-mix(\n      in oklab,',
      '--rate-brand-tint: color-mix(\n      in oklab,',
      '--rate-card-hairline: color-mix(\n      in oklab,',
    ]) {
      assert.ok(
        tailwindCss.includes(token),
        `tailwind.css must define Oklab color-mix token: ${token}`
      );
    }

    assert.match(
      themeScss,
      /@mixin\s+rate-dark-tokens\s*\{[\s\S]*?--rate-card-hairline:\s*color-mix\(in oklab,/,
      '_theme.scss rate-dark-tokens must define --rate-card-hairline via color-mix(in oklab, ...)'
    );
    assert.match(
      themeScss,
      /@mixin\s+rate-light-tokens\s*\{[\s\S]*?--rate-card-hairline:\s*color-mix\(in oklab,/,
      '_theme.scss rate-light-tokens must define --rate-card-hairline via color-mix(in oklab, ...)'
    );

    for (const filePath of collectStyleFiles(webSrcDir)) {
      const stripped = stripCssComments(
        readFileSync(filePath, 'utf8'),
        filePath.endsWith('.scss')
      );
      const rel = relative(webSrcDir, filePath);
      assert.doesNotMatch(
        stripped,
        /color-mix\(\s*in\s+oklch\b/i,
        `${rel} must never use color-mix(in oklch, ...) due to Chromium low-chroma neutral hue interpolation bugs`
      );
    }
  });

  it('defines CSS linear() spring easing tokens with cubic-bezier fallback, tactile micro-feedback, and prefers-reduced-motion safety', () => {
    assert.match(
      tailwindCss,
      /:root\s*\{[\s\S]*?--rate-ease-spring:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);[\s\S]*?--rate-ease-spring-snappy:\s*cubic-bezier\(0\.2,\s*0,\s*0,\s*1\);/,
      'tailwind.css :root must define cubic-bezier fallbacks for --rate-ease-spring and --rate-ease-spring-snappy'
    );
    assert.match(
      tailwindCss,
      /@supports\s*\(transition-timing-function:\s*linear\(0,\s*1\)\)\s*\{\s*:root\s*\{\s*--rate-ease-spring:\s*linear\([\s\S]*?--rate-ease-spring-snappy:\s*linear\(/,
      'tailwind.css must progressively upgrade spring tokens to CSS linear(...) inside @supports'
    );
    assert.match(
      tailwindCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{[\s\S]*?--rate-duration-spring:\s*0ms;[\s\S]*?--rate-duration-snappy:\s*0ms;/,
      'tailwind.css must zero spring durations under @media (prefers-reduced-motion: reduce)'
    );
    assert.match(
      tailwindCss,
      /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\[data-slot='button'\]:not\(:disabled\):not\(\[aria-disabled='true'\]\):active[\s\S]*?scale:\s*0\.97;/,
      'tailwind.css must apply tactile scale: 0.97 press feedback only when prefers-reduced-motion: no-preference'
    );
    assert.match(
      tailwindCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\[data-slot='button'\][\s\S]*?scale:\s*none\s*!important;\s*transform:\s*none\s*!important;/,
      'tailwind.css must neutralize button spatial transforms under prefers-reduced-motion: reduce'
    );
    assert.match(
      productCardCss,
      /@media\s*\(hover:\s*hover\)\s*and\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.rate-product-card:hover\s*\{\s*transform:\s*translateY\(-2px\);\s*\}\s*\.rate-product-card:hover\s+\.rate-product-card-media-link\s+img\s*\{\s*transform:\s*scale\(1\.025\);\s*\}\s*\}/,
      'product-card.css must gate hover elevation and studio thumbnail zoom behind (hover: hover) and (prefers-reduced-motion: no-preference)'
    );
    assert.match(
      productCardCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.rate-product-card,\s*\.rate-product-card-media-link\s+img\s*\{[\s\S]*?transform:\s*none\s*!important;/,
      'product-card.css must neutralize card and thumbnail transforms under prefers-reduced-motion: reduce'
    );
  });

  it('implements progressive 8-track CSS Subgrid alignment across multi-column ProductCard grids and compiles cleanly via PostCSS + Sass', async () => {
    assert.match(
      tailwindCss,
      /@supports\s*\(grid-template-rows:\s*subgrid\)\s*\{\s*@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?grid-row:\s*span\s+8;[\s\S]*?content-visibility:\s*visible;[\s\S]*?contain:\s*style;[\s\S]*?\.rate-product-card-body\s*\{\s*grid-row:\s*2\s*\/\s*-1;/,
      'tailwind.css must progressively enable 8-track CSS Subgrid alignment on multi-column ProductCard grids at >= 768px'
    );

    const expectedCardRows: ReadonlyArray<readonly [string, RegExp]> = [
      ['media (track 1)', /\.rate-product-card-media\s*\{[^}]*grid-row:\s*1;/],
      ['meta (body row 1)', /\.rate-product-card-meta\s*\{[^}]*grid-row:\s*1;/],
      [
        'title (body row 2)',
        /\.rate-product-card-title\s*\{[^}]*grid-row:\s*2;/,
      ],
      [
        'scores (body row 3)',
        /\.rate-product-card-scores\s*\{[^}]*grid-row:\s*3;/,
      ],
      [
        'radar (body row 4)',
        /\.rate-product-card-radar\s*\{[^}]*grid-row:\s*4;[^}]*justify-self:\s*start;/,
      ],
      [
        'specs (body row 5)',
        /\.rate-product-card-specs\s*\{[^}]*grid-row:\s*5;/,
      ],
    ];
    for (const [label, pattern] of expectedCardRows) {
      assert.match(
        productCardCss,
        pattern,
        `product-card.css must pin ${label} explicitly so optional omitted tracks never shift subsequent rows`
      );
    }

    assert.match(
      tailwindCss,
      /\.rate-product-card-sizes\s*\{[^}]*grid-row:\s*6;/,
      'tailwind.css must pin .rate-product-card-sizes to body row 6'
    );
    assert.match(
      tailwindCss,
      /\.rate-product-card-footer\s*\{[^}]*grid-row:\s*7;[^}]*align-self:\s*stretch;[^}]*margin-top:\s*0;/,
      'tailwind.css must pin .rate-product-card-footer to body row 7 and stretch it vertically'
    );
    assert.match(
      tailwindCss,
      /\.rate-product-card-cta\s*\{\s*margin-top:\s*auto;\s*\}/,
      'tailwind.css must anchor .rate-product-card-cta to the bottom of the stretched footer track'
    );

    const compiledTailwind = await postcss([tailwindcss()]).process(
      tailwindRaw,
      { from: tailwindCssPath }
    );
    assert.equal(
      compiledTailwind.warnings().length,
      0,
      'tailwind.css must compile via @tailwindcss/postcss with zero warnings'
    );
    assert.ok(
      compiledTailwind.css.includes('scrollbar-gutter: stable') ||
        compiledTailwind.css.includes('scrollbar-gutter:stable'),
      'compiled tailwind.css must emit scrollbar-gutter: stable'
    );
    assert.ok(
      compiledTailwind.css.includes('--rate-ease-spring'),
      'compiled tailwind.css must emit --rate-ease-spring custom property'
    );

    const compiledProductCard = sass.compileString(productCardRaw, {
      style: 'compressed',
    }).css;
    assert.ok(
      Buffer.byteLength(compiledProductCard, 'utf8') <= 4_500,
      'compiled product-card.css must stay within its 4,500 B budget'
    );
  });

  it('enforces single-row desktop flexbox navbar, unobstructed card action strip, and same-line price delta (DOS/Rate#4280)', () => {
    assert.match(
      productCardCss,
      /\.rate-product-card-media\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*height:\s*13rem;/,
      'product-card.css .rate-product-card-media must stack action strip above media box with 13rem phone height'
    );
    assert.match(
      productCardCss,
      /@media\s*\(min-width:\s*768px\)\s*\{\s*\.rate-product-card-media\s*\{\s*height:\s*13\.5rem;\s*\}\s*\}/,
      'product-card.css .rate-product-card-media must expand to 13.5rem at >= 768px to keep 156px thumbnail height'
    );
    const actionsMatch = productCardCss.match(
      /\.rate-product-card-actions\s*\{([^}]*)\}/
    );
    assert.ok(
      actionsMatch && actionsMatch[1],
      'product-card.css must define .rate-product-card-actions'
    );
    assert.match(
      actionsMatch[1],
      /display:\s*flex;[^}]*justify-content:\s*flex-end;[^}]*flex-shrink:\s*0;/,
      '.rate-product-card-actions must occupy a dedicated top flex strip'
    );
    assert.doesNotMatch(
      actionsMatch[1],
      /position:\s*absolute/,
      '.rate-product-card-actions must not float via position: absolute over product photos'
    );
    assert.match(
      productCardCss,
      /\.rate-product-card-price-row\s*\{[^}]*flex-direction:\s*column;/,
      '.rate-product-card-price-row must stack primary price+delta above the secondary range/merchant sub-line'
    );
    assert.match(
      productCardCss,
      /\.rate-product-card-price\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*nowrap;[^}]*white-space:\s*nowrap;/,
      '.rate-product-card-price must keep primary price and compact delta on one unbroken horizontal line'
    );
    assert.match(
      productCardCss,
      /\.rate-product-card-price-delta\s*\{[^}]*flex-shrink:\s*0;/,
      '.rate-product-card-price-delta must set flex-shrink: 0'
    );

    const compiledStyle = sass.compile(styleScssPath, {
      style: 'compressed',
    }).css;
    assert.ok(
      compiledStyle.includes('.navigation{width:100%;display:table;') &&
        compiledStyle.includes(
          '@media(min-width: 992px){.navigation{display:flex;align-items:center}'
        ),
      'compiled style.scss must preserve base display:table for 320px phone reflow and switch .navigation to Flexbox at >= 992px'
    );
    assert.ok(
      compiledStyle.includes(
        '.navigation .nav-menus-wrapper{display:flex;align-items:center;flex:1;min-width:0;gap:.5rem}'
      ),
      'compiled style.scss must make desktop .nav-menus-wrapper a single-row flex container'
    );
    assert.ok(
      compiledStyle.includes(
        '.navigation .nav-menu{display:flex;align-items:center;flex-wrap:nowrap;min-width:0}'
      ),
      'compiled style.scss must keep desktop .nav-menu nowrap'
    );
    assert.ok(
      compiledStyle.includes(
        '.navigation .nav-menu.nav-menu-social{float:none;flex-shrink:0;margin-left:auto}'
      ),
      'compiled style.scss must align desktop .nav-menu-social to the right via margin-left:auto without float wrapping'
    );

    const styleScssRaw = readFileSync(styleScssPath, 'utf8');
    const customScssRaw = readFileSync(customScssPath, 'utf8');
    for (const [label, content] of [
      ['style.scss', styleScssRaw],
      ['_custom.scss', customScssRaw],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dash or en-dash characters`
      );
    }
  });

  it('commits dark-themed Vietnamese proposal HTML and enforces zero em/en-dashes and zero /10 strings', () => {
    assert.equal(
      existsSync(proposalHtmlPath),
      true,
      'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html must exist in the repository'
    );
    const proposalHtml = readFileSync(proposalHtmlPath, 'utf8');
    assert.match(
      proposalHtml,
      /<meta\s+name=["']color-scheme["']\s+content=["']dark["']\s*\/?>/i,
      'Proposal HTML must declare <meta name="color-scheme" content="dark">'
    );
    assert.doesNotMatch(
      proposalHtml,
      /\/10\b/,
      'Proposal HTML must contain zero /10 rating strings (5-star rule)'
    );

    for (const [label, content] of [
      [
        'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html',
        proposalHtml,
      ],
      ['tailwind.css', tailwindRaw],
      ['home.css', homeCssRaw],
      ['app/[locale]/page.tsx', homePageRaw],
      ['_theme.scss', themeRaw],
      ['product-card.css', productCardRaw],
      ['wave-a1-visual-craft.test.ts', readFileSync(selfTestPath, 'utf8')],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dash or en-dash characters`
      );
    }
  });
});
