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
const responsiveTableCssPath = join(styleDir, 'responsive-table.css');
const productCardCssPath = join(
  webSrcDir,
  'components/product/product-card.css'
);
const exportMenuCssPath = join(
  webSrcDir,
  'components/elementary/export-menu.css'
);
const versusExpertBadgeCssPath = join(
  webSrcDir,
  'components/compare/versus-expert-badge.css'
);
const reviewReportDialogCssPath = join(
  webSrcDir,
  'components/reviews/ReviewReportDialog.module.css'
);
const jReviewsSectionCssPath = join(
  webSrcDir,
  'components/reviews/JReviewsSection.module.css'
);
const specsSectionCssPath = join(
  webSrcDir,
  'components/product/SpecsSection.module.css'
);
const tailwindCssPath = join(styleDir, 'tailwind.css');
const homePagePath = join(webSrcDir, 'app/[locale]/page.tsx');
const productCardPath = join(webSrcDir, 'components/product/ProductCard.tsx');
const categoriesDirectorySsrFacadePath = join(
  webSrcDir,
  'components/categories/CategoriesDirectorySsrFacade.tsx'
);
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
const merchantsDetailPagePath = join(
  webSrcDir,
  'app/[locale]/merchants/[id]/page.tsx'
);
const developersPagePath = join(webSrcDir, 'app/[locale]/developers/page.tsx');
const compareHubSsrFacadePath = join(
  webSrcDir,
  'components/compare/CompareHubSsrFacade.tsx'
);
const compareWorkspacePath = join(
  webSrcDir,
  'components/compare/CompareWorkspace.tsx'
);
const deepInspectSsrFacadePath = join(
  webSrcDir,
  'components/inspect/DeepInspectSsrFacade.tsx'
);
const productOffersExplorerPath = join(
  webSrcDir,
  'components/leaderboard/ProductOffersExplorer.tsx'
);
const exportMenuPath = join(webSrcDir, 'components/elementary/ExportMenu.tsx');
const categoryCatalogToolbarPath = join(
  webSrcDir,
  'components/leaderboard/CategoryCatalogToolbar.tsx'
);
const jReviewsSsrFacadePath = join(
  webSrcDir,
  'components/reviews/JReviewsSsrFacade.tsx'
);
const versusScoreboardSsrFacadePath = join(
  webSrcDir,
  'components/compare/VersusScoreboardSsrFacade.tsx'
);
const versusInteractiveScoreboardPath = join(
  webSrcDir,
  'components/compare/VersusInteractiveScoreboard.tsx'
);
const reviewReportDialogPath = join(
  webSrcDir,
  'components/reviews/ReviewReportDialog.tsx'
);
const listSidebarCssPath = join(
  webSrcDir,
  'app/[locale]/components/list-sidebar-one.module.css'
);
const compareWorkspaceCssPath = join(
  webSrcDir,
  'components/compare/CompareWorkspace.module.css'
);
const leaderboardExplorerCssPath = join(
  webSrcDir,
  'components/leaderboard/LeaderboardExplorer.module.css'
);
const productOffersExplorerCssPath = join(
  webSrcDir,
  'components/leaderboard/ProductOffersExplorer.module.css'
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

describe('global CSS budget and route-scoped SCSS (DOS/Rate#3869, #3893, #3909, #4026, #4046)', () => {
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
    const categoriesDirectorySsrFacade = readFileSync(
      categoriesDirectorySsrFacadePath,
      'utf8'
    );
    const categoriesDirectoryClient = readFileSync(
      categoriesDirectoryClientPath,
      'utf8'
    );
    const dealFinderSsrFacade = readFileSync(dealFinderSsrFacadePath, 'utf8');
    const dealFinderWorkspace = readFileSync(dealFinderWorkspacePath, 'utf8');
    const compareHubSsrFacade = readFileSync(compareHubSsrFacadePath, 'utf8');
    const compareWorkspace = readFileSync(compareWorkspacePath, 'utf8');
    const deepInspectSsrFacade = readFileSync(deepInspectSsrFacadePath, 'utf8');
    const productOffersExplorer = readFileSync(
      productOffersExplorerPath,
      'utf8'
    );
    const merchantsDetailPage = readFileSync(merchantsDetailPagePath, 'utf8');
    const developersPage = readFileSync(developersPagePath, 'utf8');
    const exportMenu = readFileSync(exportMenuPath, 'utf8');
    const categoryCatalogToolbar = readFileSync(
      categoryCatalogToolbarPath,
      'utf8'
    );
    const jReviewsSsrFacade = readFileSync(jReviewsSsrFacadePath, 'utf8');
    const versusScoreboardSsrFacade = readFileSync(
      versusScoreboardSsrFacadePath,
      'utf8'
    );
    const versusInteractiveScoreboard = readFileSync(
      versusInteractiveScoreboardPath,
      'utf8'
    );
    const reviewReportDialog = readFileSync(reviewReportDialogPath, 'utf8');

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
      categoriesDirectorySsrFacade,
      /import\s+['"]@\/app\/style\/category-grid\.css['"]\s*;/,
      'CategoriesDirectorySsrFacade.tsx must import route-scoped category-grid.css'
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
    assert.match(
      compareHubSsrFacade,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'CompareHubSsrFacade.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      compareWorkspace,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'CompareWorkspace.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      deepInspectSsrFacade,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'DeepInspectSsrFacade.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      productOffersExplorer,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'ProductOffersExplorer.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      merchantsDetailPage,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'merchants/[id]/page.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      developersPage,
      /import\s+['"]@\/app\/style\/responsive-table\.css['"]\s*;/,
      'developers/page.tsx must import route-scoped responsive-table.css'
    );
    assert.match(
      exportMenu,
      /import\s+['"]\.\/export-menu\.css['"]\s*;/,
      'ExportMenu.tsx must import component-scoped export-menu.css'
    );
    assert.match(
      deepInspectSsrFacade,
      /import\s+['"]@\/components\/elementary\/export-menu\.css['"]\s*;/,
      'DeepInspectSsrFacade.tsx must import component-scoped export-menu.css'
    );
    assert.match(
      categoryCatalogToolbar,
      /import\s+['"]@\/components\/elementary\/export-menu\.css['"]\s*;/,
      'CategoryCatalogToolbar.tsx must import component-scoped export-menu.css'
    );
    assert.match(
      jReviewsSsrFacade,
      /import\s+['"]@\/components\/elementary\/export-menu\.css['"]\s*;/,
      'JReviewsSsrFacade.tsx must import component-scoped export-menu.css'
    );
    assert.match(
      smartphonesPage,
      /import\s+['"]@\/components\/elementary\/export-menu\.css['"]\s*;/,
      'smartphones/page.tsx must import component-scoped export-menu.css'
    );
    assert.match(
      versusScoreboardSsrFacade,
      /import\s+['"]\.\/versus-expert-badge\.css['"]\s*;/,
      'VersusScoreboardSsrFacade.tsx must import component-scoped versus-expert-badge.css'
    );
    assert.match(
      versusInteractiveScoreboard,
      /import\s+['"]\.\/versus-expert-badge\.css['"]\s*;/,
      'VersusInteractiveScoreboard.tsx must import component-scoped versus-expert-badge.css'
    );
    assert.match(
      reviewReportDialog,
      /import\s+\w+\s+from\s+['"]\.\/ReviewReportDialog\.module\.css['"]\s*;/,
      'ReviewReportDialog.tsx must import component-scoped ReviewReportDialog.module.css'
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
    const responsiveTableImportRe =
      /import\s+['"][^'"]*(?:\/style|\.)\/responsive-table\.css['"]\s*;/;
    const exportMenuImportRe = /import\s+['"][^'"]*\/export-menu\.css['"]\s*;/;
    const imagePlaceholderImportRe =
      /import\s+['"][^'"]*\/image-placeholder\.css['"]\s*;/;
    const versusExpertBadgeImportRe =
      /import\s+['"][^'"]*\/versus-expert-badge\.css['"]\s*;/;
    const reviewReportDialogImportRe =
      /import\s+(?:\w+\s+from\s+)?['"][^'"]*\/ReviewReportDialog\.module\.css['"]\s*;/;

    const categoryGridOwners = new Set([
      homePagePath,
      categoriesDirectorySsrFacadePath,
      categoriesDirectoryClientPath,
    ]);
    const dealRadarListOwners = new Set([
      homePagePath,
      smartphonesPagePath,
      dealFinderSsrFacadePath,
      dealFinderWorkspacePath,
    ]);
    const responsiveTableOwners = new Set([
      compareHubSsrFacadePath,
      compareWorkspacePath,
      deepInspectSsrFacadePath,
      productOffersExplorerPath,
      merchantsDetailPagePath,
      developersPagePath,
    ]);
    const exportMenuOwners = new Set([
      exportMenuPath,
      deepInspectSsrFacadePath,
      categoryCatalogToolbarPath,
      jReviewsSsrFacadePath,
      smartphonesPagePath,
    ]);
    const versusExpertBadgeOwners = new Set([
      versusScoreboardSsrFacadePath,
      versusInteractiveScoreboardPath,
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
      if (!responsiveTableOwners.has(filePath)) {
        assert.doesNotMatch(
          src,
          responsiveTableImportRe,
          `${rel} must not duplicate the responsive-table.css route import`
        );
      }
      if (!exportMenuOwners.has(filePath)) {
        assert.doesNotMatch(
          src,
          exportMenuImportRe,
          `${rel} must not duplicate the export-menu.css component import`
        );
      }
      assert.doesNotMatch(
        src,
        imagePlaceholderImportRe,
        `${rel} must not import deleted image-placeholder.css (re-inlined into _custom.scss in DOS/Rate#4080)`
      );
      if (!versusExpertBadgeOwners.has(filePath)) {
        assert.doesNotMatch(
          src,
          versusExpertBadgeImportRe,
          `${rel} must not duplicate the versus-expert-badge.css component import`
        );
      }
      if (filePath !== reviewReportDialogPath) {
        assert.doesNotMatch(
          src,
          reviewReportDialogImportRe,
          `${rel} must not duplicate the ReviewReportDialog.module.css component import`
        );
      }
    }
  });

  it('keeps global style.scss within budget and free of route-only selectors', () => {
    const compiled = sass.compile(styleScssPath, { style: 'compressed' }).css;
    const bytes = Buffer.byteLength(compiled, 'utf8');

    assert.ok(
      bytes > 10_000 && bytes <= 22_500,
      `global compiled style.scss (${bytes} B) must stay <= 22,500 B (down from 27,500 B before #4046, 36,000 B before #4026, 44,788 B before #3893, and 69,728 B before #3869)`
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
      '.rate-export-menu',
      '.rate-export-menu-list',
      '.rc-slider-handle',
      '.rc-slider-track',
      '.search-wrap',
      '.rate-score-badge-expert',
      '.rate-remove-target',
      '.rate-remove-dot',
      '.rate-wordmark-ink',
      '.rate-wordmark-light',
      '.rate-tap-link',
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, selector),
        false,
        `global style.scss must not emit route-only selector ${selector}`
      );
    }

    // Shared cross-route rules kept in _custom.scss must stay in global style.scss.
    for (const shared of [
      '.rate-surface-dark .rate-chip-btn.is-active',
      '.rate-badge-stars .rate-stars-value',
      '.rate-image-placeholder',
      '.rate-image-placeholder-md',
      '.rate-image-placeholder-lg',
      '.rate-image-placeholder-fill',
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, shared),
        true,
        `global style.scss must keep shared cross-route selector ${shared}`
      );
    }

    // Pruned unused CSS custom properties (DOS/Rate#4080) must stay absent.
    for (const unusedToken of [
      '--headingColor',
      '--rate-border-dark',
      '--rate-risk-danger',
      '--rate-risk-danger-bg',
      '--rate-ink-secondary',
      '--rate-input-bg',
    ]) {
      assert.equal(
        compiled.includes(unusedToken),
        false,
        `global style.scss must omit pruned unused CSS custom property ${unusedToken}`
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
      '.rate-home-photo-cat',
      '.rate-home-directory',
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
    assert.equal(
      hasCompiledSelector(productCardCompiled, '.rate-product-card-desc'),
      false,
      'compiled product-card.css must omit dead .rate-product-card-desc rule (DOS/Rate#4339)'
    );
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
      productBytes > 5_000 && productBytes <= 12_500,
      `compiled product.scss (${productBytes} B) must stay <= 12,500 B (down from 17,241 B before #4259, 17,607 B before #4080, 19,000 B before #4046, and 20,767 B before #3909)`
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
      '.rate-spec-value',
      '.rate-pdv-devinfo',
      '.rate-pdv-noimage',
      '.rate-pdv-about',
      '.rate-sb-card',
      '.rate-sb-title',
      '.rate-sb-link',
      '.rate-sb-more',
      '.rate-sb-btn',
      '.rate-sb-thumb',
      '.rate-sb-sub',
      '.rate-points-head',
      '.rate-rehub-total-tile',
      '.rate-rv-big',
      '.rate-rv-big-num',
      '.rate-rv-big-den',
      '.rate-rv-count',
      '.rate-rv-hist',
      '.rate-rv-hist-pct',
      '.rate-rv-meta-bar',
      '.rate-rv-criteria-grid',
      '.rate-rv-criteria-grid.is-single',
      '.rate-report-dialog',
      '.rate-report-option',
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

    const scopedStylesheets: ReadonlyArray<{
      label: string;
      path: string;
      minBytes: number;
      maxBytes: number;
      activeSelectors: ReadonlyArray<string>;
    }> = [
      {
        label: 'responsive-table.css',
        path: responsiveTableCssPath,
        minBytes: 200,
        maxBytes: 1_500,
        activeSelectors: [
          'table thead:focus-within',
          'table thead .rate-compare-head-actions',
          'attr(data-label)',
        ],
      },
      {
        label: 'export-menu.css',
        path: exportMenuCssPath,
        minBytes: 300,
        maxBytes: 2_000,
        activeSelectors: [
          '.rate-export-menu',
          '.rate-export-menu-list',
          '.rate-export-menu-list button',
          '.rate-surface-dark .rate-export-menu-list',
        ],
      },
      {
        label: 'versus-expert-badge.css',
        path: versusExpertBadgeCssPath,
        minBytes: 200,
        maxBytes: 1_500,
        activeSelectors: [
          '.rate-score-badge-expert',
          '.rate-score-badge-expert .rate-stars-value',
        ],
      },
      {
        label: 'ReviewReportDialog.module.css',
        path: reviewReportDialogCssPath,
        minBytes: 200,
        maxBytes: 900,
        activeSelectors: ['.dialog', '.option', '.option.optionSelected'],
      },
      {
        label: 'JReviewsSection.module.css',
        path: jReviewsSectionCssPath,
        minBytes: 2_000,
        maxBytes: 6_200,
        activeSelectors: ['.top', '.cd', '.tl', '.hs', '.va'],
      },
      {
        label: 'SpecsSection.module.css',
        path: specsSectionCssPath,
        minBytes: 500,
        maxBytes: 2_100,
        activeSelectors: ['.gs', '.plg', '.htd', '.ct'],
      },
    ];

    for (const sheet of scopedStylesheets) {
      const compiledSheet = sass.compileString(
        readFileSync(sheet.path, 'utf8'),
        { style: 'compressed' }
      ).css;
      const sheetBytes = Buffer.byteLength(compiledSheet, 'utf8');
      assert.ok(
        sheetBytes > sheet.minBytes && sheetBytes <= sheet.maxBytes,
        `compiled ${sheet.label} (${sheetBytes} B) must stay within (${sheet.minBytes}..${sheet.maxBytes} B)`
      );
      for (const active of sheet.activeSelectors) {
        assert.equal(
          active.startsWith('attr(')
            ? compiledSheet.includes(active)
            : hasCompiledSelector(compiledSheet, active),
          true,
          `compiled ${sheet.label} must include ${active}`
        );
      }
      assert.doesNotMatch(
        compiledSheet,
        /(?:^|[{},;])section(?=[,{])/,
        `compiled ${sheet.label} must not emit an unlayered section rule`
      );
    }

    // CSS Modules pure mode (Next.js webpack + Turbopack Lightning CSS):
    // every selector containing :global(...) must also include a local class/ID selector.
    for (const [label, filePath] of [
      ['list-sidebar-one.module.css', listSidebarCssPath],
      ['CompareWorkspace.module.css', compareWorkspaceCssPath],
      ['LeaderboardExplorer.module.css', leaderboardExplorerCssPath],
      ['ProductOffersExplorer.module.css', productOffersExplorerCssPath],
      ['ReviewReportDialog.module.css', reviewReportDialogCssPath],
      ['JReviewsSection.module.css', jReviewsSectionCssPath],
      ['SpecsSection.module.css', specsSectionCssPath],
    ] as const) {
      const stripped = readFileSync(filePath, 'utf8').replace(
        /\/\*[\s\S]*?\*\//g,
        ''
      );
      assert.doesNotMatch(
        stripped,
        /(?:^|[},;{])\s*:global\([^)]+\)\s*(?:,|{)/,
        `${label} must keep CSS Modules pure mode (no standalone :global(...) selector without a local class)`
      );
    }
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
      ['responsive-table.css', responsiveTableCssPath],
      ['export-menu.css', exportMenuCssPath],
      ['versus-expert-badge.css', versusExpertBadgeCssPath],
      ['ReviewReportDialog.module.css', reviewReportDialogCssPath],
      ['JReviewsSection.module.css', jReviewsSectionCssPath],
      ['SpecsSection.module.css', specsSectionCssPath],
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
