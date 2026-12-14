import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const scssDir = join(here, '../scss');
const styleScssPath = join(scssDir, 'style.scss');
const productEntryScssPath = join(scssDir, 'product.scss');
const catalogEntryScssPath = join(scssDir, 'catalog.scss');
const catalogScssPath = join(scssDir, '_catalog.scss');
const customScssPath = join(scssDir, '_custom.scss');
const productScssPath = join(scssDir, '_product.scss');
const themeScssPath = join(scssDir, '_theme.scss');
const dealRadarListCssPath = join(here, '../deal-radar-list.css');
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const webE2eDir = join(webRoot, 'e2e');

function collectFiles(
  dir: string,
  options: { excludeTests?: boolean; excludeStyle?: boolean } = {}
): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      if (options.excludeTests && entry.name === '__tests__') continue;
      if (options.excludeStyle && full.endsWith('/src/app/style')) continue;
      out.push(...collectFiles(full, options));
    } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
      if (options.excludeTests && /\.test\./.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function main() {
  console.warn(
    'Testing style.scss and partial dead template CSS pruning (DOS/Rate#2363, #2418)'
  );

  const styleScss = readFileSync(styleScssPath, 'utf8');
  const catalogScss = readFileSync(catalogScssPath, 'utf8');
  const customScss = readFileSync(customScssPath, 'utf8');
  const productScss = readFileSync(productScssPath, 'utf8');
  const themeScss = readFileSync(themeScssPath, 'utf8');
  const dealRadarListCss = readFileSync(dealRadarListCssPath, 'utf8');

  // 1. Pruned dead ListingHub / unused Bootstrap selectors must stay out of style.scss.
  const prunedSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.p,', /(?:^|\s)\.p\s*,/m],
    ['.form-group', /\.form-group\b/],
    ['section.min', /\bsection\.min\b/],
    ['.text-primary', /\.text-primary\b/],
    ['.text-muted', /\.text-muted\b/],
    ['.text-sm', /\.text-sm\b/],
    ['.text-md', /\.text-md\b/],
    ['.text-truncate', /\.text-truncate\b/],
    ['.ps-5', /\.ps-5\b/],
    ['@keyframes spinner-border', /@keyframes\s+spinner-border\b/],
    ['.btn', /^\.btn(?=[{.,:[ >~+\s])/m],
    ['.btn-sm', /\.btn-sm\b/],
    ['.btn:focus-visible', /\.btn:focus-visible\b/],
    ['.btn.rounded-pill', /\.btn\.rounded-pill\b/],
    ['.btn-primary', /\.btn-primary\b/],
    ['.btn-success', /\.btn-success\b/],
    ['.btn-outline-primary', /\.btn-outline-primary\b/],
    ['.btn-outline-success', /\.btn-outline-success\b/],
    ['.btn-danger', /\.btn-danger\b/],
    ['.btn-outline-danger', /\.btn-outline-danger\b/],
    ['.btn-warning', /\.btn-warning\b/],
    ['.btn-outline-info', /\.btn-outline-info\b/],
    ['.btn.btn-dark', /\.btn\.btn-dark\b/],
    ['.btn-outline-secondary', /\.btn-outline-secondary\b/],
    ['.btn-secondary', /\.btn-secondary\b/],
    ['.btn.active', /\.btn\.active\b/],
    ['button.disabled', /\bbutton\.disabled\b/],
    ['.form-border', /\.form-border\b/],
    ['.form-control', /\.form-control\b/],
    ['.form-select', /\.form-select\b/],
    ['.form-check', /\.form-check\b/],
    ['.form-check-input', /\.form-check-input\b/],
    ['.fw-bold', /\.fw-bold\b/],
    ['.search-wrap .form-control', /\.search-wrap\s+\.form-control\b/],
    ['.mt-n3', /\.mt-n3\b/],
    ['.start-50', /\.start-50\b/],
    ['.card', /(?:^|\s)\.card\s*\{/m],
    ['.card-header', /\.card-header\b/],
    ['.card-body', /\.card-body\b/],
    ['.bg-primary', /\.bg-primary\b/],
    ['.bg-white', /\.bg-white\b/],
    ['.table', /(?:^|\s)(?:table)?\.table(?=[{.,:[ >~+\s])/m],
    ['.badge', /(?:^|\s)\.badge\s*\{/m],
    ['.heroSearch', /\.heroSearch\b/],
    ['.mobSearch', /\.mobSearch\b/],
    ['.single-border', /\.single-border\b/],
    ['.side-border', /\.side-border\b/],
    ['.style-01', /\.style-01\b/],
    ['.container', /\.container\b/],
    ['.container-sm', /\.container-sm\b/],
    ['.container-md', /\.container-md\b/],
    ['.container-lg', /\.container-lg\b/],
    ['.container-xl', /\.container-xl\b/],
    ['.container-xxl', /\.container-xxl\b/],
    ['.container-fluid', /\.container-fluid\b/],
    ['.h1', /\.h1\b/],
    ['.h2', /\.h2\b/],
    ['.small', /(?:^|\s|,\s*)\.small(?=[,\s{])/m],
    ['.navigation-hidden', /\.navigation-hidden\b/],
    ['.navigation .col', /\.navigation\s+\.col\b/],
    ['.inline-top-filter-wrap', /\.inline-top-filter-wrap\b/],
    ['.modal-lg', /\.modal-lg\b/],
    ['.modal-xl', /\.modal-xl\b/],
    ['.fs-1', /\.fs-1\b/],
    ['.fs-2', /\.fs-2\b/],
    ['.nav-dropdown-left', /\.nav-dropdown-left\b/],
    ['.logo', /\.logo\b/],
    ['.hero-header .subtitle', /\.hero-header\s+\.subtitle\b/],
    ['.list-buttons.light', /\.list-buttons\.light\b/],
    ['.nav-dropdown > .focus', /\.nav-dropdown\s*>\s*\.focus\b/],
    ['.nav-dropdown .nav-dropdown', /\.nav-dropdown\s+\.nav-dropdown\b/],
    ['.nav-dropdown:before', /\.nav-dropdown:before\b/],
    ['slideInDown', /\bslideInDown\b/],
    ['li.list-buttons a', /li\.list-buttons\s*(?:>\s*)?a\b/],
  ];

  for (const [label, pattern] of prunedSelectors) {
    assert.doesNotMatch(
      styleScss,
      pattern,
      `style.scss must not reintroduce pruned selector ${label}`
    );
  }

  // 1b. Pruned dead selectors in _catalog.scss, _custom.scss, _product.scss, and _theme.scss stay omitted.
  const prunedCatalogSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.form-select', /\.form-select\b/],
    ['.rate-catalog-toolbar-label', /\.rate-catalog-toolbar-label\b/],
    ['.rate-catalog-toolbar-vs', /\.rate-catalog-toolbar-vs\b/],
    ['.offcanvas', /\.offcanvas\b/],
    ['.largeshow', /\.largeshow\b/],
  ];
  for (const [label, pattern] of prunedCatalogSelectors) {
    assert.doesNotMatch(
      catalogScss,
      pattern,
      `_catalog.scss must not reintroduce pruned selector ${label}`
    );
  }

  const prunedCustomSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.text-secondary', /\.text-secondary\b/],
    ['.text-warning', /\.text-warning\b/],
    ['.text-info', /\.text-info\b/],
    ['.bg-dark', /\.bg-dark\b/],
    ['.text-bg-dark', /\.text-bg-dark\b/],
    ['.input-group', /\.input-group\b/],
    ['.input-group-text', /\.input-group-text\b/],
    ['.me-1', /\.me-1\b/],
    ['.col-xl', /\.col-xl\b/],
    ['.form-group', /\.form-group\b/],
    ['.form-border', /\.form-border\b/],
    ['.form-control', /\.form-control\b/],
    ['.border-start-0', /\.border-start-0\b/],
    ['.border-end-0', /\.border-end-0\b/],
    ['.visually-hidden-focusable', /\.visually-hidden-focusable\b/],
    ['.rate-radar-platform', /\.rate-radar-platform\b/],
    ['.rate-pdv-score', /\.rate-pdv-score\b/],
  ];
  for (const [label, pattern] of prunedCustomSelectors) {
    assert.doesNotMatch(
      customScss,
      pattern,
      `_custom.scss must not reintroduce pruned selector ${label}`
    );
  }

  const prunedProductSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.rate-pdv-score-value', /\.rate-pdv-score-value\b/],
    ['.rate-pdv-score-sub', /\.rate-pdv-score-sub\b/],
    ['.rate-pdv-variants', /\.rate-pdv-variants\b/],
    ['.btn-outline-secondary', /\.btn-outline-secondary\b/],
    ['.rate-report-dialog-close', /\.rate-report-dialog-close\b/],
    ['.form-check-input', /\.form-check-input\b/],
    ['.rate-report-dialog-backdrop', /\.rate-report-dialog-backdrop\b/],
    ['.rate-rv-summary-main', /\.rate-rv-summary-main\b/],
    ['.rate-rv-overall', /\.rate-rv-overall\b/],
    ['.rate-rv-rows', /\.rate-rv-rows\b/],
    ['.rate-rv-row', /\.rate-rv-row\b/],
    ['.rate-rv-row-label', /\.rate-rv-row-label\b/],
    ['.rate-rv-criteria-note', /\.rate-rv-criteria-note\b/],
    ['.rate-rv-crit-value', /\.rate-rv-crit-value\b/],
    ['.rate-rv-inline-value', /\.rate-rv-inline-value\b/],
    ['.rate-pdv-tag', /\.rate-pdv-tag\b/],
    ['.rate-rehub-total-tile', /\.rate-rehub-total-tile\b/],
    ['.rate-rv-big', /\.rate-rv-big(?![a-zA-Z0-9_-])/],
    ['.rate-rv-big-den', /\.rate-rv-big-den\b/],
    [
      '.rate-rv-criteria-grid.is-single',
      /\.rate-rv-criteria-grid\s*\{[^}]*&\.is-single\b|\.rate-rv-criteria-grid\.is-single\b/,
    ],
  ];
  for (const [label, pattern] of prunedProductSelectors) {
    assert.doesNotMatch(
      productScss,
      pattern,
      `_product.scss must not reintroduce pruned selector ${label}`
    );
  }

  const prunedThemeSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.bg-white', /\.bg-white\b/],
    ['.bg-light', /\.bg-light\b/],
    ['.bg-dark', /\.bg-dark\b/],
    ['.bg-info', /\.bg-info\b/],
    ['.bg-primary-subtle', /\.bg-primary-subtle\b/],
    ['.bg-danger-subtle', /\.bg-danger-subtle\b/],
    ['.bg-success-subtle', /\.bg-success-subtle\b/],
    ['.bg-warning-subtle', /\.bg-warning-subtle\b/],
    ['.bg-info-subtle', /\.bg-info-subtle\b/],
    ['.bg-secondary-subtle', /\.bg-secondary-subtle\b/],
    ['.text-bg-light', /\.text-bg-light\b/],
    ['.text-bg-dark', /\.text-bg-dark\b/],
    ['.text-bg-warning', /\.text-bg-warning\b/],
    ['.text-bg-info', /\.text-bg-info\b/],
    ['.text-dark', /\.text-dark\b/],
    ['.text-body', /\.text-body\b/],
    ['.text-black', /\.text-black\b/],
    ['.link-dark', /\.link-dark\b/],
    ['.text-muted', /\.text-muted\b/],
    ['.text-body-secondary', /\.text-body-secondary\b/],
    ['.text-black-50', /\.text-black-50\b/],
    ['.text-light', /\.text-light\b/],
    ['.text-white-50', /\.text-white-50\b/],
    ['.border-top', /\.border-top\b/],
    ['.border-bottom', /\.border-bottom\b/],
    ['.border-start', /\.border-start\b/],
    ['.border-end', /\.border-end\b/],
    ['.border-light', /\.border-light\b/],
    ['.border-white', /\.border-white\b/],
    ['.card', /(?:^|\s)\.card(?=[{.,:[ >~+\s])/m],
    ['.modal-content', /\.modal-content\b/],
    ['.table', /\.table\b/],
    ['.table-light', /\.table-light\b/],
    ['.form-control', /\.form-control\b/],
    ['.form-select', /\.form-select\b/],
    ['.btn-light', /\.btn-light\b/],
    ['.btn-outline-dark', /\.btn-outline-dark\b/],
    ['.btn-dark', /\.btn-dark\b/],
    ['.btn-outline-primary', /\.btn-outline-primary\b/],
    ['.btn-outline-danger', /\.btn-outline-danger\b/],
    ['.btn-warning', /\.btn-warning\b/],
    ['.btn-outline-light', /\.btn-outline-light\b/],
  ];
  for (const [label, pattern] of prunedThemeSelectors) {
    assert.doesNotMatch(
      themeScss,
      pattern,
      `_theme.scss must not reintroduce pruned selector ${label}`
    );
  }

  // 2. Essential base rules, active table/compare controls, navbar, hero, and .rate-* rules remain intact.
  const requiredPatterns: ReadonlyArray<readonly [string, RegExp]> = [
    ['body rule', /^body\s*\{/m],
    ['p rule', /^p\s*\{/m],
    ['::placeholder rule', /::placeholder\s*\{/],
    ['.search-wrap rule', /^\.search-wrap\s*\{/m],
    ['.header rule', /^\.header\s*\{/m],
    ['.navigation rule', /^\.navigation\s*\{/m],
    ['.nav-menu rule', /^\.nav-menu\s*\{/m],
    ['.mobile_nav rule', /\.mobile_nav\s+ul\s*\{/],
    ['.hero-banner rule', /^\.hero-banner\s*\{/m],
    ['.hero-header rule', /^\.hero-header\s*\{/m],
    ['table thead:focus-within', /table\s+thead:focus-within\s*\{/],
    [
      'table thead .rate-compare-head-actions',
      /table\s+thead\s+\.rate-compare-head-actions\s*\{/,
    ],
    ['.rate-card rule', /^\.rate-card\s*\{/m],
    ['.rate-scoreboard-dark rule', /^\.rate-scoreboard-dark\s*\{/m],
    ['.rate-wordmark rule', /^\.rate-wordmark\s*\{/m],
    ['.rate-wordmark-ink rule', /^\.rate-wordmark-ink\s*\{/m],
    ['.rate-wordmark-light rule', /^\.rate-wordmark-light\s*\{/m],
    ['.rc-slider-handle rule', /^\.rc-slider-handle\s*\{/m],
    ['.rc-slider-track rule', /^\.rc-slider-track,/m],
    ['.rc-slider-handle-dragging rule', /^\.rc-slider-handle-dragging\s*\{/m],
    [':focus-visible rule', /:focus-visible\s*\{/],
  ];

  for (const [label, pattern] of requiredPatterns) {
    assert.match(
      styleScss,
      pattern,
      `style.scss must preserve active rule ${label}`
    );
  }

  for (const [label, pattern] of [
    ['.rate-results-link', /^\.rate-results-link\s*\{/m],
    ['.rate-catalog-toolbar', /^\.rate-catalog-toolbar\s*\{/m],
    ['.rate-catalog-grid', /^\.rate-catalog-grid\s*\{/m],
  ] as const) {
    assert.match(
      catalogScss,
      pattern,
      `_catalog.scss must preserve active rule ${label}`
    );
  }

  for (const [label, pattern] of [
    ['.rate-export-menu', /^\.rate-export-menu\s*\{/m],
    [
      '.rate-surface-dark .rate-chip-btn.is-active',
      /^\.rate-surface-dark\s+\.rate-chip-btn\.is-active\s*\{/m,
    ],
  ] as const) {
    assert.match(
      customScss,
      pattern,
      `_custom.scss must preserve shared cross-route rule ${label}`
    );
  }
  assert.match(
    dealRadarListCss,
    /^\.rate-radar-list:empty\s*\{/m,
    'deal-radar-list.css must preserve .rate-radar-list:empty rule (route-scoped in DOS/Rate#4026)'
  );

  for (const [label, pattern] of [
    [':root[data-bs-theme=dark]', /:root\[data-bs-theme='dark'\]\s*\{/],
    ['.rate-theme-toggle', /^\.rate-theme-toggle\s*\{/m],
    [
      '.rate-ink-on-dark [data-slot=card]',
      /\.rate-ink-on-dark\s+\[data-slot='card'\]/,
    ],
    [
      '.rate-product-card-media-link img',
      /\.rate-product-card-media-link\s+img\s*\{/,
    ],
  ] as const) {
    assert.match(
      themeScss,
      pattern,
      `_theme.scss must preserve active rule ${label}`
    );
  }

  // 3. Guard against non-test source files introducing references to pruned-only utility/template tokens.
  const bannedSourceTokens =
    /\b(?:btn-(?:primary|success|outline-primary|outline-success|danger|outline-danger|warning|outline-info|dark|outline-dark|light|outline-light|outline-secondary|secondary|info|sm)|form-group|form-border|form-check(?:-input|-label)?|form-select|input-group(?:-text)?|mt-n3|start-50|bg-primary|bg-info|bg-(?:primary|danger|success|warning|info|secondary)-subtle|text-(?:dark|body|black|body-secondary|black-50|light|white-50|sm|md|truncate)|link-dark|text-bg-(?:light|warning|info)|border-(?:light|white|start-0|end-0)|modal-(?:content|lg|xl)|mobSearch|single-border|side-border|style-01|container-(?:sm|md|lg|xl|xxl|fluid)|col-xl|inline-top-filter-wrap|fs-[12]|ps-5|me-1|table-light|spinner-border|rounded-pill|visually-hidden-focusable|offcanvas|largeshow|nav-dropdown-left|rate-catalog-toolbar-label|rate-catalog-toolbar-vs|rate-pdv-variants|rate-report-dialog-close|rate-report-dialog-backdrop|rate-pdv-score-(?:value|sub)|rate-radar-platform|rate-rv-summary-main|rate-rv-overall|rate-rv-rows|rate-rv-row-label|rate-rv-criteria-note|rate-rv-crit-value|rate-rv-inline-value)\b|(?<![a-zA-Z0-9_-])rate-rv-row(?![a-zA-Z0-9_-])/;

  for (const filePath of collectFiles(webSrcDir, {
    excludeTests: true,
    excludeStyle: true,
  })) {
    const src = readFileSync(filePath, 'utf8');
    const rel = relative(webRoot, filePath);
    assert.doesNotMatch(
      src,
      bannedSourceTokens,
      `${rel} must not use pruned template/Bootstrap CSS classes`
    );
  }

  for (const filePath of collectFiles(webE2eDir)) {
    const src = readFileSync(filePath, 'utf8');
    const rel = relative(webRoot, filePath);
    assert.doesNotMatch(
      src,
      bannedSourceTokens,
      `${rel} must not rely on pruned template/Bootstrap CSS classes`
    );
  }

  // 4. Verify style.scss, product.scss, and catalog.scss compile cleanly with Sass and omit pruned selectors.
  const compiled = sass.compile(styleScssPath, { style: 'compressed' });
  const compiledProduct = sass.compile(productEntryScssPath, {
    style: 'compressed',
  });
  const compiledCatalog = sass.compile(catalogEntryScssPath, {
    style: 'compressed',
  });
  const compiledBytes = Buffer.byteLength(compiled.css, 'utf8');
  const compiledProductBytes = Buffer.byteLength(compiledProduct.css, 'utf8');
  assert.ok(
    compiledBytes > 10000 && compiledBytes <= 27500,
    `compiled style.scss (${compiledBytes} B) must stay non-empty and under route-scoped ceiling (27,500 B vs 36,000 B pre-#4026, 44,788 B pre-#3893, and 69,728 B pre-#3869)`
  );
  assert.ok(
    compiledProductBytes > 5000 && compiledProductBytes <= 19000,
    `compiled product.scss (${compiledProductBytes} B) must stay non-empty and under ceiling (19,000 B vs 20,767 B pre-#3909)`
  );
  const prunedCompiledRe =
    /spinner-border|slideInDown|\.nav-dropdown\s+\.nav-dropdown|\.nav-dropdown:before|li\.list-buttons\s+a|\.heroSearch|\.mobSearch|\.single-border|\.side-border|\.form-group|\.form-border|\.form-control|\.form-select|\.form-check|\.mt-n3|\.start-50|\.card-header|\.card-body|\.text-sm|\.text-md|\.text-muted|\.text-truncate|\.ps-5|\.me-1|\.border-start-0|\.border-end-0|\.col-xl|\.modal-lg|\.modal-xl|\.modal-content|\.fs-1|\.fs-2|\.inline-top-filter-wrap|\.container-fluid|\.container(?=[{.,:[ >~+])|\.btn(?=[{.,:[ >~+])|\.btn-sm|\.btn-light|\.btn-outline-dark|\.btn-outline-light|\.bg-white(?=[{.,:[ >~+])|\.table(?=[{.,:[ >~+])|\.table-light|\.visually-hidden-focusable|\.offcanvas|\.largeshow|\.nav-dropdown-left|\.rate-catalog-toolbar-label|\.rate-catalog-toolbar-vs|\.rate-pdv-variants|\.rate-report-dialog-close|\.rate-report-dialog-backdrop|\.rate-pdv-score-value|\.rate-pdv-score-sub|\.rate-radar-platform|\.rate-rv-summary-main|\.rate-rv-overall|\.rate-rv-rows|\.rate-rv-row(?=[{.,:[ >~+])|\.rate-rv-row-label|\.rate-rv-criteria-note|\.rate-rv-crit-value|\.rate-rv-inline-value|\.rate-pdv-tag(?=[{.,:[ >~+])|\.rate-rehub-total-tile(?=[{.,:[ >~+])|\.rate-rv-big(?=[{.,:[ >~+])|\.rate-rv-big-den(?=[{.,:[ >~+])|\.rate-rv-criteria-grid\.is-single(?=[{.,:[ >~+])|\.logo\b/;
  for (const [label, css] of [
    ['style.scss', compiled.css],
    ['product.scss', compiledProduct.css],
    ['catalog.scss', compiledCatalog.css],
  ] as const) {
    assert.doesNotMatch(
      css,
      prunedCompiledRe,
      `compiled ${label} must omit pruned selectors`
    );
  }

  const styleScssNoComments = styleScss
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(
    styleScssNoComments,
    /(?:^|[{},;])\s*section\s*[,{]/m,
    'style.scss must not define an unlayered section rule (keep default section padding in tailwind.css @layer bootstrap-reboot; DOS/Rate#3798)'
  );
  assert.doesNotMatch(
    compiled.css,
    /(?:^|[{},;])section(?=[,{])/,
    'compiled style.scss must not emit an unlayered section rule (DOS/Rate#3798)'
  );

  // Guard mobile drawer open-state cascade: .nav-menus-wrapper-open must both
  // appear after .navigation .nav-menus-wrapper and carry >= specificity so
  // consolidating mobile media queries never pins the drawer off-screen.
  const closedDrawerIdx = compiled.css.indexOf(
    '.navigation .nav-menus-wrapper{'
  );
  const openDrawerIdx = compiled.css.indexOf(
    '.navigation .nav-menus-wrapper.nav-menus-wrapper-open{left:0}'
  );
  assert.ok(
    closedDrawerIdx !== -1 && openDrawerIdx > closedDrawerIdx,
    'compiled style.scss must keep .navigation .nav-menus-wrapper.nav-menus-wrapper-open{left:0} after .navigation .nav-menus-wrapper'
  );

  console.warn(
    `✅ style-scss-prune passed (compiled compressed ${compiledBytes} B)`
  );
}

main();
