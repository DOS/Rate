import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const styleScssPath = join(here, '../scss/style.scss');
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
  console.warn('Testing style.scss dead template CSS pruning (DOS/Rate#2363)');

  const styleScss = readFileSync(styleScssPath, 'utf8');

  // 1. Pruned dead ListingHub / unused Bootstrap selectors must stay out of style.scss.
  const prunedSelectors: ReadonlyArray<readonly [string, RegExp]> = [
    ['.p,', /(?:^|\s)\.p\s*,/m],
    ['.form-group', /\.form-group\b/],
    ['section.min', /\bsection\.min\b/],
    ['.text-primary', /\.text-primary\b/],
    ['.text-sm', /\.text-sm\b/],
    ['.text-md', /\.text-md\b/],
    ['.ps-5', /\.ps-5\b/],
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
    ['.search-wrap .form-control', /\.search-wrap\s+\.form-control\b/],
    ['.mt-n3', /\.mt-n3\b/],
    ['.start-50', /\.start-50\b/],
    ['.card', /(?:^|\s)\.card\s*\{/m],
    ['.card-header', /\.card-header\b/],
    ['.card-body', /\.card-body\b/],
    ['.bg-primary', /\.bg-primary\b/],
    ['.badge', /(?:^|\s)\.badge\s*\{/m],
    ['.heroSearch', /\.heroSearch\b/],
    ['.mobSearch', /\.mobSearch\b/],
    ['.single-border', /\.single-border\b/],
    ['.side-border', /\.side-border\b/],
    ['.style-01', /\.style-01\b/],
    ['.container-sm', /\.container-sm\b/],
    ['.container-md', /\.container-md\b/],
    ['.container-lg', /\.container-lg\b/],
    ['.container-xl', /\.container-xl\b/],
    ['.container-xxl', /\.container-xxl\b/],
    ['.container-fluid', /\.container-fluid\b/],
    ['.inline-top-filter-wrap', /\.inline-top-filter-wrap\b/],
    ['.modal-lg', /\.modal-lg\b/],
    ['.modal-xl', /\.modal-xl\b/],
    ['.fs-1', /\.fs-1\b/],
    ['.fs-2', /\.fs-2\b/],
  ];

  for (const [label, pattern] of prunedSelectors) {
    assert.doesNotMatch(
      styleScss,
      pattern,
      `style.scss must not reintroduce pruned selector ${label}`
    );
  }

  // 2. Essential base rules, active Bootstrap/compare controls, navbar, hero, and .rate-* rules remain intact.
  const requiredPatterns: ReadonlyArray<readonly [string, RegExp]> = [
    ['body rule', /^body\s*\{/m],
    ['p rule', /^p\s*\{/m],
    ['section rule', /^section\s*\{/m],
    ['@keyframes spinner-border', /@keyframes\s+spinner-border\b/],
    ['::placeholder rule', /::placeholder\s*\{/],
    ['.btn rule', /^\.btn\s*\{/m],
    ['.btn-sm rule', /^\.btn-sm\s*\{/m],
    ['.form-control rule', /^\.form-control\s*\{/m],
    ['.form-check-input rule', /^\.form-check-input\s*\{/m],
    ['.search-wrap rule', /^\.search-wrap\s*\{/m],
    ['.text-muted rule', /^\.text-muted\s*\{/m],
    ['.bg-white rule', /^\.bg-white\s*\{/m],
    ['.table rule', /\.table\s+tr\s+th/],
    ['.header rule', /^\.header\s*\{/m],
    ['.navigation rule', /^\.navigation\s*\{/m],
    ['.nav-menu rule', /^\.nav-menu\s*\{/m],
    ['.mobile_nav rule', /\.mobile_nav\s+ul\s*\{/],
    ['.hero-banner rule', /^\.hero-banner\s*\{/m],
    ['.hero-header rule', /^\.hero-header\s*\{/m],
    ['.container rule', /\.container\s*\{/],
    ['table thead:focus-within', /table\s+thead:focus-within\s*\{/],
    ['.rate-card rule', /^\.rate-card\s*\{/m],
    ['.rate-scoreboard-dark rule', /^\.rate-scoreboard-dark\s*\{/m],
    ['.rate-wordmark rule', /^\.rate-wordmark\s*\{/m],
    ['.rc-slider-handle rule', /^\.rc-slider-handle\s*\{/m],
    [':focus-visible rule', /:focus-visible\s*\{/],
    ['.btn.rounded-pill rule', /^\.btn\.rounded-pill\s*\{/m],
  ];

  for (const [label, pattern] of requiredPatterns) {
    assert.match(
      styleScss,
      pattern,
      `style.scss must preserve active rule ${label}`
    );
  }

  // 3. Guard against non-test source files introducing references to pruned-only utility/template tokens.
  const bannedSourceTokens =
    /\b(?:btn-(?:primary|success|outline-primary|outline-success|danger|outline-danger|warning|outline-info|dark|outline-secondary|secondary)|form-group|form-border|mt-n3|start-50|bg-primary|mobSearch|single-border|side-border|style-01|container-(?:sm|md|lg|xl|xxl|fluid)|inline-top-filter-wrap|modal-(?:lg|xl)|fs-[12]|text-(?:sm|md)|ps-5)\b/;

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

  // 4. Verify style.scss compiles cleanly with Sass and omits pruned selectors.
  const compiled = sass.compile(styleScssPath, { style: 'compressed' });
  assert.ok(
    compiled.css.length > 10000,
    'compiled style.scss must be non-empty'
  );
  assert.doesNotMatch(
    compiled.css,
    /\.heroSearch|\.mobSearch|\.single-border|\.side-border|\.form-group|\.mt-n3|\.start-50|\.card-header|\.card-body|\.text-sm|\.text-md|\.ps-5|\.modal-lg|\.modal-xl|\.fs-1|\.fs-2|\.inline-top-filter-wrap|\.container-fluid/,
    'compiled CSS must omit style.scss-only pruned selectors'
  );

  console.warn(
    `style-scss-prune: ok (compiled compressed ${Buffer.byteLength(compiled.css, 'utf8')} B)`
  );
}

main();
