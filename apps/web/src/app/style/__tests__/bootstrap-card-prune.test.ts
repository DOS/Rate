import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const styleDir = join(here, '..');
const bootstrapScssPath = join(here, '../scss/bootstrap.scss');
const customScssPath = join(here, '../scss/_custom.scss');
const themeScssPath = join(here, '../scss/_theme.scss');
const styleScssPath = join(here, '../scss/style.scss');
const tailwindCssPath = join(here, '../tailwind.css');
const categoryGridCssPath = join(here, '../category-grid.css');
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const productCardCssPath = join(
  webSrcDir,
  'components/product/product-card.css'
);
const imagePlaceholderCssPath = join(
  webSrcDir,
  'components/elementary/image-placeholder.css'
);

function collectStyleFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...collectStyleFiles(full));
    } else if (/\.(scss|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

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

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function main() {
  console.warn(
    'Testing Bootstrap card/utility and _custom.scss pruning (DOS/Rate#2370)'
  );

  const bootstrapScss = readFileSync(bootstrapScssPath, 'utf8');
  const customScss = readFileSync(customScssPath, 'utf8');
  const themeScss = readFileSync(themeScssPath, 'utf8');
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
  const productCardCss = readFileSync(productCardCssPath, 'utf8');
  const categoryGridCss = readFileSync(categoryGridCssPath, 'utf8');
  const imagePlaceholderCss = readFileSync(imagePlaceholderCssPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 0. Zero em-dashes or en-dashes in touched files.
  for (const [label, src] of [
    ['bootstrap.scss', bootstrapScss],
    ['_custom.scss', customScss],
    ['_theme.scss', themeScss],
    ['tailwind.css', tailwindCss],
    ['bootstrap-card-prune.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  // 1. bootstrap.scss retains only :root variables and reboot, omitting all component/layout/utility partials.
  assert.equal(
    bootstrapScss.includes("'bootstrap/scss/card'"),
    false,
    'bootstrap.scss must omit bootstrap/scss/card'
  );
  const newlyPrunedPartials = [
    'bootstrap/scss/utilities',
    'bootstrap/scss/type',
    'bootstrap/scss/containers',
    'bootstrap/scss/grid',
    'bootstrap/scss/tables',
    'bootstrap/scss/forms',
    'bootstrap/scss/buttons',
    'bootstrap/scss/helpers/text-truncation',
    'bootstrap/scss/utilities/api',
  ] as const;
  for (const partial of newlyPrunedPartials) {
    assert.equal(
      bootstrapScss.includes(`'${partial}'`) ||
        bootstrapScss.includes(`"${partial}"`),
      false,
      `bootstrap.scss must omit ${partial}`
    );
  }
  assert.equal(
    bootstrapScss.includes('$utilities'),
    false,
    'bootstrap.scss must omit $utilities map-remove block'
  );

  const importedBootstrapPartials = [
    ...bootstrapScss.matchAll(
      /@import\s+['"]bootstrap\/scss\/([^'"]+)['"]\s*;/g
    ),
  ].map((m) => m[1] ?? '');
  assert.deepEqual(
    importedBootstrapPartials,
    [],
    'bootstrap.scss must contain zero @import "bootstrap/scss/*" imports'
  );
  assert.equal(
    /bootstrap\/scss/.test(bootstrapScss),
    false,
    'bootstrap.scss must not reference bootstrap/scss'
  );

  const topComment = bootstrapScss.slice(
    0,
    bootstrapScss.indexOf('@layer theme')
  );
  for (const documentedPartial of [
    'card',
    'type',
    'containers',
    'grid',
    'tables',
    'forms',
    'buttons',
    'text-truncation',
    'utilities',
  ]) {
    assert.match(
      topComment,
      new RegExp(`\\b${documentedPartial}\\b`),
      `bootstrap.scss left-out header comment must document ${documentedPartial}`
    );
  }

  // 2. Compile bootstrap.scss standalone and confirm lean :root --rate- vars + reboot only (<= 5,050 B vs 5,175 B / 12,155 B baseline).
  const compiledBootstrap = sass.compile(bootstrapScssPath, {
    style: 'compressed',
  });
  const compiledBootstrapBytes = Buffer.byteLength(
    compiledBootstrap.css,
    'utf8'
  );
  assert.ok(
    compiledBootstrapBytes > 3000,
    'compiled bootstrap.scss must be non-empty'
  );
  assert.ok(
    compiledBootstrapBytes <= 5050,
    `compiled bootstrap.scss (${compiledBootstrapBytes} B) must stay <= 5,050 B (before 5,175 B -> after 4,951 B, baseline 12,155 B)`
  );
  assert.match(
    compiledBootstrap.css,
    /:root\{[\s\S]*--rate-/,
    'compiled bootstrap.scss must emit :root --rate- custom properties'
  );
  assert.doesNotMatch(
    compiledBootstrap.css,
    /--bs-/,
    'compiled bootstrap.scss must emit zero --bs- custom properties or var(--bs-*) references'
  );
  assert.match(
    compiledBootstrap.css,
    /@layer bootstrap-reboot\{[\s\S]*box-sizing:border-box/,
    'compiled bootstrap.scss must emit @layer bootstrap-reboot rules'
  );
  assert.doesNotMatch(
    compiledBootstrap.css,
    /(?:^|[},])\.card(?:-(?:body|header|footer|title|subtitle|text|link|img|group))?(?=[{.,:[ >~+])/,
    'compiled bootstrap.scss must not emit .card selectors'
  );
  assert.doesNotMatch(
    compiledBootstrap.css,
    /(?:^|[},])\.(?:border-opacity-\d+|fs-[1-6]|lh-(?:1|sm|base|lg)|pe-(?:(?:sm|md|lg|xl|xxl)-)?(?:[0-5]|auto))(?=[{.,:[ >~+])/,
    'compiled bootstrap.scss must not emit pruned utility classes'
  );
  assert.doesNotMatch(
    compiledBootstrap.css,
    /(?:^|[},])\.(?:container(?:-fluid|-sm|-md|-lg|-xl|-xxl)?|row|col-|btn(?:-|$|[.{,: ])|form-control|form-check|table(?:-|$|[.{,: ])|text-truncate|d-flex)/,
    'compiled bootstrap.scss must not emit .container, .row, .col-, .btn, .form-control, .form-check, .table, .text-truncate, or .d-flex selectors'
  );

  // 2b. Zero --bs-* definitions or var(--bs-*) references across non-test apps/web/src/app/style/**.
  const remainingBsVars = new Map<string, string[]>();
  for (const styleFile of collectStyleFiles(styleDir)) {
    const src = readFileSync(styleFile, 'utf8');
    const rel = relative(webRoot, styleFile);
    const matches = [...src.matchAll(/--bs-[a-zA-Z0-9_-]+/g)].map((m) => m[0]);
    if (matches.length > 0) {
      remainingBsVars.set(rel, matches);
    }
  }
  assert.deepEqual(
    [...remainingBsVars.entries()],
    [],
    `zero --bs-* definitions or var(--bs-*) references may remain in apps/web/src/app/style/**: ${JSON.stringify([...remainingBsVars.entries()])}`
  );

  // 3. Zero non-test apps/web/src/ usages of Bootstrap .card and pruned Bootstrap utilities/components.
  const bannedClassTokenRe =
    /^(?:card(?:-(?:body|header|footer|title|subtitle|text|link|img(?:-(?:top|bottom|overlay))?|group))?|border-opacity-\d+|fs-[1-6]|lh-(?:1|sm|base|lg)|pe-(?:(?:sm|md|lg|xl|xxl)-)?(?:[0-5]|auto))$/;
  const bannedBootstrapTokens = new Set([
    'd-md-none',
    'd-print-none',
    'd-none',
    'd-block',
    'd-flex',
    'd-inline',
    'd-inline-flex',
    'w-100',
    'h-100',
    'text-truncate',
    'table-light',
    'table-responsive',
    'form-control',
    'form-check',
    'form-check-input',
    'btn-sm',
    'rounded-pill',
  ]);
  const bannedUtilityTokenRe =
    /\b(?:border-opacity-\d+|fs-[1-6]|lh-(?:1|sm|base|lg)|pe-(?:(?:sm|md|lg|xl|xxl)-)?(?:[0-5]|auto))\b/;

  for (const filePath of collectFiles(webSrcDir, {
    excludeTests: true,
    excludeStyle: true,
  })) {
    const src = readFileSync(filePath, 'utf8');
    const rel = relative(webRoot, filePath);
    assert.doesNotMatch(
      src,
      bannedUtilityTokenRe,
      `${rel} must not use pruned Bootstrap utilities (border-opacity-*, fs-*, lh-*, pe-*)`
    );
    for (const cls of extractSourceClassStrings(src)) {
      const tokens = cls
        .replace(/\$\{[^}]+\}/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      for (const token of tokens) {
        assert.equal(
          bannedBootstrapTokens.has(token),
          false,
          `${rel} className "${cls}" must not use pruned Bootstrap token "${token}"`
        );
        assert.doesNotMatch(
          token,
          bannedClassTokenRe,
          `${rel} className "${cls}" must not use Bootstrap .card or pruned utility "${token}"`
        );
      }
    }
  }

  // 4. Pruned dead _custom.scss selectors remain absent while required rules remain intact.
  const prunedCustomPatterns: ReadonlyArray<readonly [string, RegExp]> = [
    ['.bg-white[class*=bg-opacity-]', /\.bg-white\[class\*='bg-opacity-'\]/],
    ['.btn-dark', /\.btn-dark\b/],
    ['.btn-outline-primary', /\.btn-outline-primary\b/],
    ['.btn-outline-success', /\.btn-outline-success\b/],
    ['.btn-outline-danger', /\.btn-outline-danger\b/],
    ['.btn-outline-info', /\.btn-outline-info\b/],
    ['.btn-outline-secondary', /\.btn-outline-secondary\b/],
    ['body .badge', /\bbody\s+\.badge\b/],
    ['.border-end-sm', /\.border-end-sm\b/],
    [
      'body .form-control.form-control:not(.border-0)',
      /body\s+\.form-control\.form-control:not\(\.border-0\)/,
    ],
    ['.border-start-0', /\.border-start-0\b/],
    ['.border-end-0', /\.border-end-0\b/],
  ];
  for (const [label, re] of prunedCustomPatterns) {
    assert.doesNotMatch(
      customScss,
      re,
      `_custom.scss must omit pruned dead selector ${label}`
    );
  }

  const requiredCustomPatterns: ReadonlyArray<readonly [string, RegExp]> = [
    ['[data-slot=card] dark island rule', /\[data-slot='card'\]/],
    ['.rate-ink-on-dark rule', /\.rate-ink-on-dark\s*\{/],
    ['.rate-surface-dark rule', /\.rate-surface-dark,/],
    ['.rate-scoreboard-dark rule', /\.rate-scoreboard-dark\s*\{/],
    ['.rate-stars-sm rule', /^\.rate-stars-sm\s*\{/m],
    ['.rate-stars-md rule', /^\.rate-stars-md\s*\{/m],
    ['.rate-stars-lg rule', /^\.rate-stars-lg\s*\{/m],
  ];
  for (const [label, re] of requiredCustomPatterns) {
    assert.match(
      customScss,
      re,
      `_custom.scss must preserve required rule ${label}`
    );
  }
  for (const [label, re] of [
    ['.rate-image-placeholder-md rule', /^\.rate-image-placeholder-md\s*\{/m],
    ['.rate-image-placeholder-lg rule', /^\.rate-image-placeholder-lg\s*\{/m],
    [
      '.rate-image-placeholder-fill rule',
      /^\.rate-image-placeholder-fill\s*\{/m,
    ],
  ] as const) {
    assert.match(
      imagePlaceholderCss,
      re,
      `image-placeholder.css must preserve ${label} (component-scoped in DOS/Rate#4046)`
    );
  }
  assert.match(
    productCardCss,
    /^\.rate-product-card\s*\{/m,
    'product-card.css must preserve .rate-product-card rule (route-scoped in DOS/Rate#4026)'
  );
  assert.match(
    categoryGridCss,
    /^\.rate-category-card\s*\{/m,
    'category-grid.css must preserve .rate-category-card rule (route-scoped in DOS/Rate#4026)'
  );

  // 5. Compiled _custom.scss and style.scss omit pruned _custom.scss selectors, emit zero --bs-*, and keep [data-slot='card'] & .rate-ink-on-dark.
  const compiledCustom = sass.compile(customScssPath, { style: 'compressed' });
  assert.doesNotMatch(
    compiledCustom.css,
    /--bs-/,
    'compiled _custom.scss must emit zero --bs- custom properties'
  );
  assert.doesNotMatch(
    compiledCustom.css,
    /\.btn-dark|\.btn-outline-primary|\.btn-outline-success|\.btn-outline-danger|\.btn-outline-info|\.btn-outline-secondary|\.border-end-sm|\.bg-white\[class\*=bg-opacity-\]|body \.badge|\.form-control|\.border-start-0|\.border-end-0/,
    'compiled _custom.scss must omit all pruned _custom.scss selectors'
  );
  const compiledStyle = sass.compile(styleScssPath, { style: 'compressed' });
  assert.doesNotMatch(
    compiledStyle.css,
    /--bs-/,
    'compiled style.scss must emit zero --bs- custom properties'
  );
  assert.doesNotMatch(
    compiledStyle.css,
    /\.btn-outline-success|\.btn-outline-info|\.border-end-sm|\.bg-white\[class\*=bg-opacity-\]|body \.badge|\.form-control|\.border-start-0|\.border-end-0/,
    'compiled style.scss must omit _custom.scss-only pruned selectors'
  );
  assert.match(
    compiledStyle.css,
    /\[data-slot=card\]/,
    'compiled style.scss must preserve [data-slot=card] overrides'
  );
  assert.match(
    compiledStyle.css,
    /\.rate-ink-on-dark/,
    'compiled style.scss must preserve .rate-ink-on-dark tokens'
  );

  console.warn(
    `✅ bootstrap-card-prune passed (bootstrap=${Buffer.byteLength(compiledBootstrap.css, 'utf8')} B, style=${Buffer.byteLength(compiledStyle.css, 'utf8')} B)`
  );
}

main();
