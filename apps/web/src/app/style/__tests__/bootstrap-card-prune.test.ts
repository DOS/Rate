import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const bootstrapScssPath = join(here, '../scss/bootstrap.scss');
const customScssPath = join(here, '../scss/_custom.scss');
const styleScssPath = join(here, '../scss/style.scss');
const tailwindCssPath = join(here, '../tailwind.css');
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');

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
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 0. Zero em-dashes or en-dashes in touched files.
  for (const [label, src] of [
    ['bootstrap.scss', bootstrapScss],
    ['_custom.scss', customScss],
    ['tailwind.css', tailwindCss],
    ['bootstrap-card-prune.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  assert.ok(
    tailwindCss.includes(
      '@source "../../components/product/PhoneCollapsible.tsx";'
    ),
    'tailwind.css must register PhoneCollapsible.tsx via @source'
  );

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
    [
      'functions',
      'variables',
      'variables-dark',
      'maps',
      'mixins',
      'root',
      'reboot',
    ],
    'bootstrap.scss must import ONLY functions, variables, variables-dark, maps, mixins, root, and reboot'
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

  // 2. Compile bootstrap.scss and confirm :root --bs- vars + reboot only (zero component/layout/utility classes).
  const compiledBootstrap = sass.compile(bootstrapScssPath, {
    style: 'compressed',
    loadPaths: [join(webRoot, 'node_modules')],
    quietDeps: true,
    silenceDeprecations: ['import'],
  });
  assert.ok(
    compiledBootstrap.css.length > 5000,
    'compiled bootstrap.scss must be non-empty'
  );
  assert.match(
    compiledBootstrap.css,
    /:root[\s\S]*--bs-/,
    'compiled bootstrap.scss must emit :root --bs- custom properties'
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
    ['.rate-product-card rule', /^\.rate-product-card\s*\{/m],
    ['.rate-category-card rule', /^\.rate-category-card\s*\{/m],
    [
      '.form-control border rule',
      /body\s+\.form-control\.form-control:not\(\.border-0\)/,
    ],
    ['.rate-stars-sm rule', /^\.rate-stars-sm\s*\{/m],
    ['.rate-stars-md rule', /^\.rate-stars-md\s*\{/m],
    ['.rate-stars-lg rule', /^\.rate-stars-lg\s*\{/m],
    ['.rate-image-placeholder-md rule', /^\.rate-image-placeholder-md\s*\{/m],
    ['.rate-image-placeholder-lg rule', /^\.rate-image-placeholder-lg\s*\{/m],
    [
      '.rate-image-placeholder-fill rule',
      /^\.rate-image-placeholder-fill\s*\{/m,
    ],
  ];
  for (const [label, re] of requiredCustomPatterns) {
    assert.match(
      customScss,
      re,
      `_custom.scss must preserve required rule ${label}`
    );
  }

  // 5. Compiled _custom.scss and style.scss omit pruned _custom.scss selectors and keep [data-slot='card'] & .rate-ink-on-dark.
  const compiledCustom = sass.compile(customScssPath, { style: 'compressed' });
  assert.doesNotMatch(
    compiledCustom.css,
    /\.btn-dark|\.btn-outline-primary|\.btn-outline-success|\.btn-outline-danger|\.btn-outline-info|\.btn-outline-secondary|\.border-end-sm|\.bg-white\[class\*=bg-opacity-\]|body \.badge/,
    'compiled _custom.scss must omit all pruned _custom.scss selectors'
  );
  const compiledStyle = sass.compile(styleScssPath, { style: 'compressed' });
  assert.doesNotMatch(
    compiledStyle.css,
    /\.btn-outline-success|\.btn-outline-info|\.border-end-sm|\.bg-white\[class\*=bg-opacity-\]|body \.badge/,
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
    `bootstrap-card-prune: ok (bootstrap=${Buffer.byteLength(compiledBootstrap.css, 'utf8')} B, style=${Buffer.byteLength(compiledStyle.css, 'utf8')} B)`
  );
}

main();
