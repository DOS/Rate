import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const styleDir = join(here, '..');
const scssDir = join(styleDir, 'scss');
const webSrcDir = join(here, '../../..');
const webRoot = join(webSrcDir, '..');

const nextConfigPath = join(webRoot, 'next.config.mjs');
const styleScssPath = join(scssDir, 'style.scss');
const productEntryPath = join(scssDir, 'product.scss');
const catalogEntryPath = join(scssDir, 'catalog.scss');
const productPartialPath = join(scssDir, '_product.scss');
const catalogPartialPath = join(scssDir, '_catalog.scss');
const customPartialPath = join(scssDir, '_custom.scss');
const homeCssPath = join(styleDir, 'home.css');
const categoryGridCssPath = join(styleDir, 'category-grid.css');
const dealRadarListCssPath = join(styleDir, 'deal-radar-list.css');
const productCardCssPath = join(
  webSrcDir,
  'components/product/product-card.css'
);
const tailwindCssPath = join(styleDir, 'tailwind.css');
const homePagePath = join(webSrcDir, 'app/[locale]/page.tsx');
const productCardPath = join(webSrcDir, 'components/product/ProductCard.tsx');
const categoriesDirectoryClientPath = join(
  webSrcDir,
  'components/categories/CategoriesDirectoryClient.tsx'
);
const dealFinderSsrFacadePath = join(
  webSrcDir,
  'components/deals/DealFinderSsrFacade.tsx'
);
const dealFinderWorkspacePath = join(
  webSrcDir,
  'components/deals/DealFinderWorkspace.tsx'
);
const productMessagesPath = join(
  webSrcDir,
  'components/product/ProductDetailClientMessages.tsx'
);
const smartphonesPagePath = join(
  webSrcDir,
  'app/[locale]/smartphones/page.tsx'
);

function collectNonTestSourceFiles(dir: string): string[] {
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
      out.push(...collectNonTestSourceFiles(full));
    } else if (/\.(tsx?|mjs|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function hasCompiledSelector(css: string, selector: string): boolean {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?![a-zA-Z0-9_-])`).test(css);
}

describe('global CSS budget and route-scoped SCSS (DOS/Rate#3869, #3893, #3909, #4026)', () => {
  it('configures Turbopack graph cssChunking tuned against overshipping and micro-chunks (strict on webpack)', () => {
    const nextConfig = readFileSync(nextConfigPath, 'utf8');
    const nextConfigNoComments = nextConfig
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.match(
      nextConfigNoComments,
      /experimental\s*:\s*\{[\s\S]*?cssChunking\s*:\s*process\.env\.TURBOPACK\s*\?\s*\{\s*type:\s*['"]graph['"]\s*,\s*requestCost:\s*2500\s*,\s*weightDistribution:\s*1\s*,?\s*\}\s*:\s*['"]strict['"]/,
      'next.config.mjs must use Turbopack graph cssChunking ({ type: "graph", requestCost: 2500, weightDistribution: 1 }) and webpack "strict"'
    );
    assert.doesNotMatch(
      nextConfigNoComments,
      /requestCost\s*:\s*0\b/,
      'next.config.mjs must not set requestCost: 0 (splits tiny @font-face CSS into separate HTTP/2 responses)'
    );
    assert.doesNotMatch(
      nextConfigNoComments,
      /cssChunking\s*:\s*['"]graph['"]/,
      'next.config.mjs must not enable default overshipping cssChunking: "graph" string shorthand'
    );
  });

  it('excludes product and catalog partials from global style.scss', () => {
    const styleScss = readFileSync(styleScssPath, 'utf8');
    assert.doesNotMatch(
      styleScss,
      /@(?:use|import)\s+['"][^'"]*product(?:\.scss)?['"]/,
      'style.scss must not load product SCSS globally'
    );
    assert.doesNotMatch(
      styleScss,
      /@(?:use|import)\s+['"][^'"]*catalog(?:\.scss)?['"]/,
      'style.scss must not load catalog SCSS globally'
    );
  });

  it('imports route-scoped stylesheets only at their route/component owners', () => {
    const homePage = readFileSync(homePagePath, 'utf8');
    const productMessages = readFileSync(productMessagesPath, 'utf8');
    const smartphonesPage = readFileSync(smartphonesPagePath, 'utf8');
    const productCard = readFileSync(productCardPath, 'utf8');
    const categoriesDirectoryClient = readFileSync(
      categoriesDirectoryClientPath,
      'utf8'
    );
    const dealFinderSsrFacade = readFileSync(dealFinderSsrFacadePath, 'utf8');
    const dealFinderWorkspace = readFileSync(dealFinderWorkspacePath, 'utf8');

    assert.match(
      homePage,
      /import\s+['"]@\/app\/style\/home\.css['"]\s*;/,
      'app/[locale]/page.tsx must import route-scoped home.css'
    );
    assert.match(
      homePage,
      /import\s+['"]@\/app\/style\/category-grid\.css['"]\s*;/,
      'app/[locale]/page.tsx must import route-scoped category-grid.css'
    );
    assert.match(
      homePage,
      /import\s+['"]@\/app\/style\/deal-radar-list\.css['"]\s*;/,
      'app/[locale]/page.tsx must import route-scoped deal-radar-list.css'
    );
    assert.match(
      productCard,
      /import\s+['"]\.\/product-card\.css['"]\s*;/,
      'ProductCard.tsx must import component-scoped product-card.css'
    );
    assert.match(
      categoriesDirectoryClient,
      /import\s+['"]@\/app\/style\/category-grid\.css['"]\s*;/,
      'CategoriesDirectoryClient.tsx must import route-scoped category-grid.css'
    );
    assert.match(
      productMessages,
      /import\s+['"]@\/app\/style\/scss\/product\.scss['"]\s*;/,
      'ProductDetailClientMessages.tsx must import route-scoped product.scss'
    );
    assert.match(
      smartphonesPage,
      /import\s+['"]@\/app\/style\/scss\/catalog\.scss['"]\s*;/,
      'smartphones/page.tsx must import route-scoped catalog.scss'
    );
    assert.match(
      smartphonesPage,
      /import\s+['"]@\/app\/style\/deal-radar-list\.css['"]\s*;/,
      'smartphones/page.tsx must import route-scoped deal-radar-list.css'
    );
    assert.match(
      dealFinderSsrFacade,
      /import\s+['"]@\/app\/style\/deal-radar-list\.css['"]\s*;/,
      'DealFinderSsrFacade.tsx must import route-scoped deal-radar-list.css'
    );
    assert.match(
      dealFinderWorkspace,
      /import\s+['"]@\/app\/style\/deal-radar-list\.css['"]\s*;/,
      'DealFinderWorkspace.tsx must import route-scoped deal-radar-list.css'
    );

    const homeImportRe = /import\s+['"][^'"]*(?:\/style|\.)\/home\.css['"]\s*;/;
    const productImportRe =
      /import\s+['"][^'"]*\/scss\/_?product\.scss['"]\s*;/;
    const catalogImportRe =
      /import\s+['"][^'"]*\/scss\/_?catalog\.scss['"]\s*;/;
    const productCardImportRe =
      /import\s+['"][^'"]*\/product-card\.css['"]\s*;/;
    const categoryGridImportRe =
      /import\s+['"][^'"]*(?:\/style|\.)\/category-grid\.css['"]\s*;/;
    const dealRadarListImportRe =
      /import\s+['"][^'"]*(?:\/style|\.)\/deal-radar-list\.css['"]\s*;/;

    const categoryGridOwners = new Set([
      homePagePath,
      categoriesDirectoryClientPath,
    ]);
    const dealRadarListOwners = new Set([
      homePagePath,
      smartphonesPagePath,
      dealFinderSsrFacadePath,
      dealFinderWorkspacePath,
    ]);

    for (const filePath of collectNonTestSourceFiles(webSrcDir)) {
      const src = readFileSync(filePath, 'utf8');
      const rel = relative(webRoot, filePath);
      if (filePath !== homePagePath) {
        assert.doesNotMatch(
          src,
          homeImportRe,
          `${rel} must not duplicate the home.css route import`
        );
      }
      if (filePath !== productMessagesPath) {
        assert.doesNotMatch(
          src,
          productImportRe,
          `${rel} must not duplicate the product.scss route import`
        );
      }
      if (filePath !== smartphonesPagePath) {
        assert.doesNotMatch(
          src,
          catalogImportRe,
          `${rel} must not duplicate the catalog.scss route import`
        );
      }
      if (filePath !== productCardPath) {
        assert.doesNotMatch(
          src,
          productCardImportRe,
          `${rel} must not duplicate the product-card.css component import`
        );
      }
      if (!categoryGridOwners.has(filePath)) {
        assert.doesNotMatch(
          src,
          categoryGridImportRe,
          `${rel} must not duplicate the category-grid.css route import`
        );
      }
      if (!dealRadarListOwners.has(filePath)) {
        assert.doesNotMatch(
          src,
          dealRadarListImportRe,
          `${rel} must not duplicate the deal-radar-list.css route import`
        );
      }
    }
  });

  it('keeps global style.scss within budget and free of route-only selectors', () => {
    const compiled = sass.compile(styleScssPath, { style: 'compressed' }).css;
    const bytes = Buffer.byteLength(compiled, 'utf8');

    assert.ok(
      bytes > 10_000 && bytes <= 27_500,
      `global compiled style.scss (${bytes} B) must stay <= 27,500 B (down from 36,000 B before #4026, 44,788 B before #3893, and 69,728 B before #3869)`
    );

    for (const selector of [
      '.rate-pdv-media',
      '.rate-pdv-hero-score',
      '.rate-rv-summary',
      '.rate-points-block',
      '.rate-infotip',
      '.rate-catalog-layout',
      '.rate-catalog-grid',
      '.rate-catalog-toolbar',
      '.rate-results-link',
      '.rate-section-head',
      '.rate-section-links',
      '.rate-home-more-cats',
      '.rate-battles',
      '.rate-battle-card',
      '.rate-home-radar',
      '.rate-home-radar-title',
      '.rate-radar-list',
      '.rate-radar-list:empty',
      '.rate-radar-list-title',
      '.rate-radar-item-main',
      '.rate-radar-tag',
      '.rate-radar-spread',
      '.rate-product-card',
      '.rate-product-card-media',
      '.rate-product-card-body',
      '.rate-product-card-title',
      '.rate-product-card-footer',
      '.rate-category-grid',
      '.rate-category-card',
      '.rate-category-card-title',
      '.rate-merchant-card',
      '.rate-review-card',
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, selector),
        false,
        `global style.scss must not emit route-only selector ${selector}`
      );
    }

    // Shared cross-route rules kept in _custom.scss must stay in global style.scss.
    for (const shared of [
      '.rate-export-menu',
      '.rate-surface-dark .rate-chip-btn.is-active',
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, shared),
        true,
        `global style.scss must keep shared cross-route selector ${shared}`
      );
    }
  });

  it('compiles route/component-scoped stylesheets standalone within budgets', () => {
    const homeCompiled = sass.compileString(readFileSync(homeCssPath, 'utf8'), {
      style: 'compressed',
    }).css;
    const homeBytes = Buffer.byteLength(homeCompiled, 'utf8');
    assert.ok(
      homeBytes > 4_000 && homeBytes <= 9_000,
      `compiled home.css (${homeBytes} B) must stay <= 9,000 B`
    );
    for (const active of [
      '.rate-section-head',
      '.rate-home-more-cats',
      '.rate-battles',
      '.rate-merchant-card',
      '.rate-review-card',
    ]) {
      assert.equal(
        hasCompiledSelector(homeCompiled, active),
        true,
        `compiled home.css must include ${active}`
      );
    }
    assert.doesNotMatch(
      homeCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled home.css must not emit an unlayered section rule'
    );

    const productCardCompiled = sass.compileString(
      readFileSync(productCardCssPath, 'utf8'),
      { style: 'compressed' }
    ).css;
    const productCardBytes = Buffer.byteLength(productCardCompiled, 'utf8');
    assert.ok(
      productCardBytes > 1_500 && productCardBytes <= 4_500,
      `compiled product-card.css (${productCardBytes} B) must stay <= 4,500 B`
    );
    for (const active of [
      '.rate-product-card',
      '.rate-product-card-media',
      '.rate-product-card-media-link',
      '.rate-surface-dark .rate-product-card-media-link img',
      '.rate-product-card-title',
      '.rate-product-card-cta',
    ]) {
      assert.equal(
        hasCompiledSelector(productCardCompiled, active),
        true,
        `compiled product-card.css must include ${active}`
      );
    }
    assert.doesNotMatch(
      productCardCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled product-card.css must not emit an unlayered section rule'
    );

    const categoryGridCompiled = sass.compileString(
      readFileSync(categoryGridCssPath, 'utf8'),
      { style: 'compressed' }
    ).css;
    const categoryGridBytes = Buffer.byteLength(categoryGridCompiled, 'utf8');
    assert.ok(
      categoryGridBytes > 800 && categoryGridBytes <= 2_500,
      `compiled category-grid.css (${categoryGridBytes} B) must stay <= 2,500 B`
    );
    for (const active of [
      '.rate-category-grid',
      '.rate-category-card',
      '.rate-category-card-icon',
      '.rate-category-card-count.is-empty',
      '.rate-category-card-cta',
    ]) {
      assert.equal(
        hasCompiledSelector(categoryGridCompiled, active),
        true,
        `compiled category-grid.css must include ${active}`
      );
    }
    assert.doesNotMatch(
      categoryGridCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled category-grid.css must not emit an unlayered section rule'
    );

    const dealRadarCompiled = sass.compileString(
      readFileSync(dealRadarListCssPath, 'utf8'),
      { style: 'compressed' }
    ).css;
    const dealRadarBytes = Buffer.byteLength(dealRadarCompiled, 'utf8');
    assert.ok(
      dealRadarBytes > 1_500 && dealRadarBytes <= 4_000,
      `compiled deal-radar-list.css (${dealRadarBytes} B) must stay <= 4,000 B`
    );
    for (const active of [
      '.rate-home-radar',
      '.rate-radar-list-title',
      '.rate-radar-list:empty',
      '.rate-radar-item-main',
      '.rate-radar-tag',
      '.rate-radar-spread-item',
    ]) {
      assert.equal(
        hasCompiledSelector(dealRadarCompiled, active),
        true,
        `compiled deal-radar-list.css must include ${active}`
      );
    }
    assert.doesNotMatch(
      dealRadarCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled deal-radar-list.css must not emit an unlayered section rule'
    );

    const productCompiled = sass.compile(productEntryPath, {
      style: 'compressed',
    }).css;
    const productBytes = Buffer.byteLength(productCompiled, 'utf8');
    assert.ok(
      productBytes > 5_000 && productBytes <= 19_000,
      `compiled product.scss (${productBytes} B) must stay <= 19,000 B (down from 20,767 B before #3909)`
    );
    for (const active of [
      '.rate-pdv-media',
      '.rate-rv-summary',
      '.rate-points-block',
      '.rate-infotip',
    ]) {
      assert.equal(
        hasCompiledSelector(productCompiled, active),
        true,
        `compiled product.scss must include ${active}`
      );
    }
    for (const pruned of [
      '.rate-pdv-tag',
      '.rate-rehub-total-tile',
      '.rate-rv-big',
      '.rate-rv-big-den',
      '.rate-rv-criteria-grid.is-single',
    ]) {
      assert.equal(
        hasCompiledSelector(productCompiled, pruned),
        false,
        `compiled product.scss must omit pruned selector ${pruned}`
      );
    }

    const catalogCompiled = sass.compile(catalogEntryPath, {
      style: 'compressed',
    }).css;
    const catalogBytes = Buffer.byteLength(catalogCompiled, 'utf8');
    assert.ok(
      catalogBytes > 500 && catalogBytes <= 2_000,
      `compiled catalog.scss (${catalogBytes} B) must stay <= 2,000 B`
    );
    for (const active of [
      '.rate-results-link',
      '.rate-catalog-layout',
      '.rate-catalog-grid',
    ]) {
      assert.equal(
        hasCompiledSelector(catalogCompiled, active),
        true,
        `compiled catalog.scss must include ${active}`
      );
    }

    // Route-scoped stylesheets must also never reintroduce unlayered `section` rules (DOS/Rate#3798).
    assert.doesNotMatch(
      productCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled product.scss must not emit an unlayered section rule'
    );
    assert.doesNotMatch(
      catalogCompiled,
      /(?:^|[{},;])section(?=[,{])/,
      'compiled catalog.scss must not emit an unlayered section rule'
    );
  });

  it('prunes dead .rate-pdv-score from tailwind.css and enforces zero em/en-dashes across edited SCSS', () => {
    const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
    assert.doesNotMatch(
      tailwindCss,
      /\.rate-pdv-score\b/,
      'tailwind.css must omit pruned dead .rate-pdv-score selector'
    );

    for (const [label, filePath] of [
      ['style.scss', styleScssPath],
      ['home.css', homeCssPath],
      ['product-card.css', productCardCssPath],
      ['category-grid.css', categoryGridCssPath],
      ['deal-radar-list.css', dealRadarListCssPath],
      ['product.scss', productEntryPath],
      ['catalog.scss', catalogEntryPath],
      ['_product.scss', productPartialPath],
      ['_catalog.scss', catalogPartialPath],
      ['_custom.scss', customPartialPath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
