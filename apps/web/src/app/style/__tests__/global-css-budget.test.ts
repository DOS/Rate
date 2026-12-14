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
const tailwindCssPath = join(styleDir, 'tailwind.css');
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

describe('global CSS budget and route-scoped SCSS (DOS/Rate#3869)', () => {
  it('configures Turbopack-safe cssChunking in next.config.mjs (strict on webpack, loose on Turbopack)', () => {
    const nextConfig = readFileSync(nextConfigPath, 'utf8');
    assert.match(
      nextConfig,
      /experimental\s*:\s*\{[\s\S]*?cssChunking\s*:\s*process\.env\.TURBOPACK\s*\?\s*true\s*:\s*['"]strict['"]/,
      'next.config.mjs must keep Turbopack-safe cssChunking (true on Turbopack, "strict" on webpack)'
    );
    assert.doesNotMatch(
      nextConfig,
      /cssChunking\s*:\s*['"]graph['"]/,
      'next.config.mjs must not enable overshipping cssChunking: "graph"'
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

  it('imports route-scoped product.scss and catalog.scss only at their route owners', () => {
    const productMessages = readFileSync(productMessagesPath, 'utf8');
    const smartphonesPage = readFileSync(smartphonesPagePath, 'utf8');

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

    const productImportRe =
      /import\s+['"][^'"]*\/scss\/_?product\.scss['"]\s*;/;
    const catalogImportRe =
      /import\s+['"][^'"]*\/scss\/_?catalog\.scss['"]\s*;/;

    for (const filePath of collectNonTestSourceFiles(webSrcDir)) {
      const src = readFileSync(filePath, 'utf8');
      const rel = relative(webRoot, filePath);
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
    }
  });

  it('keeps global style.scss within budget and free of product/catalog-only selectors', () => {
    const compiled = sass.compile(styleScssPath, { style: 'compressed' }).css;
    const bytes = Buffer.byteLength(compiled, 'utf8');

    assert.ok(
      bytes > 10_000 && bytes <= 47_000,
      `global compiled style.scss (${bytes} B) must stay <= 47,000 B (down from 69,728 B before #3869)`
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
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, selector),
        false,
        `global style.scss must not emit route-only selector ${selector}`
      );
    }

    // Shared cross-route rules moved to _custom.scss must stay in global style.scss.
    for (const shared of [
      '.rate-export-menu',
      '.rate-radar-list:empty',
      '.rate-surface-dark .rate-chip-btn.is-active',
    ]) {
      assert.equal(
        hasCompiledSelector(compiled, shared),
        true,
        `global style.scss must keep shared cross-route selector ${shared}`
      );
    }
  });

  it('compiles product.scss and catalog.scss standalone within budgets', () => {
    const productCompiled = sass.compile(productEntryPath, {
      style: 'compressed',
    }).css;
    const productBytes = Buffer.byteLength(productCompiled, 'utf8');
    assert.ok(
      productBytes > 5_000 && productBytes <= 22_000,
      `compiled product.scss (${productBytes} B) must stay <= 22,000 B`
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
