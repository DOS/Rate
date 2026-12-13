import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const here = dirname(fileURLToPath(import.meta.url));
const styleDir = join(here, '..');
const scssDir = join(styleDir, 'scss');
const tailwindCssPath = join(styleDir, 'tailwind.css');
const styleScssPath = join(scssDir, 'style.scss');
const bootstrapScssPath = join(scssDir, 'bootstrap.scss');
const pdvPagePath = join(styleDir, '../[locale]/smartphones/[slug]/page.tsx');

const LAYER_ORDER_RE =
  /@layer\s+theme,\s*bootstrap-reboot,\s*components,\s*utilities;/;

describe('Section default padding cascade layer guard (DOS/Rate#3798)', () => {
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
  const styleScss = readFileSync(styleScssPath, 'utf8');
  const bootstrapScss = readFileSync(bootstrapScssPath, 'utf8');
  const pdvPage = readFileSync(pdvPagePath, 'utf8');

  it('declares matching @layer order with bootstrap-reboot below components and utilities', () => {
    assert.match(
      tailwindCss,
      LAYER_ORDER_RE,
      'tailwind.css must declare @layer theme, bootstrap-reboot, components, utilities;'
    );
    assert.match(
      bootstrapScss,
      LAYER_ORDER_RE,
      'bootstrap.scss must declare the exact same @layer order as tailwind.css'
    );
  });

  it('layers legacy section { padding: 80px 0 80px; } inside @layer bootstrap-reboot in tailwind.css', () => {
    const rebootBlockMatch = tailwindCss.match(
      /@layer\s+bootstrap-reboot\s*\{([\s\S]*?)\n\}/
    );
    assert.ok(
      rebootBlockMatch && rebootBlockMatch[1],
      'tailwind.css must contain a @layer bootstrap-reboot block'
    );
    const rebootBody = rebootBlockMatch[1];

    assert.match(
      rebootBody,
      /(?:^|\n)\s*section\s*\{[\s\S]*?padding:\s*80px\s+0\s+80px;[\s\S]*?\}/,
      '@layer bootstrap-reboot must keep legacy section { padding: 80px 0 80px; } below @layer utilities'
    );

    // Ensure no unlayered top-level section rule exists in tailwind.css outside @layer blocks.
    const withoutReboot = tailwindCss.replace(
      /@layer\s+bootstrap-reboot\s*\{[\s\S]*?\n\}/g,
      ''
    );
    assert.doesNotMatch(
      withoutReboot,
      /^section\s*\{/m,
      'tailwind.css must not define an unlayered section rule'
    );
  });

  it('emits zero unlayered section rules from style.scss and its Sass partials', () => {
    assert.doesNotMatch(
      styleScss,
      /^section\s*\{/m,
      'style.scss must not contain an unlayered section rule'
    );

    const compiled = sass.compile(styleScssPath, { style: 'compressed' });
    assert.doesNotMatch(
      compiled.css,
      /(?:^|[},])section\{/,
      'compiled style.scss must not emit an unlayered section rule that overrides Tailwind utilities'
    );
  });

  it('uses p-[16px] md:p-[24px] on the product detail hero card section', () => {
    const heroMatch = pdvPage.match(
      /<section\b[^>]*data-testid="pdv-hero-card"[^>]*>/
    );
    assert.ok(
      heroMatch,
      'smartphones/[slug]/page.tsx must render hero <section data-testid="pdv-hero-card">'
    );
    const heroTag = heroMatch[0];
    assert.ok(
      heroTag.includes('p-[16px] md:p-[24px]'),
      'product detail hero <section> must use p-[16px] md:p-[24px]'
    );
    assert.equal(
      heroTag.includes('p-[10px]') || heroTag.includes('md:p-[18px]'),
      false,
      'product detail hero <section> must not regress to tight p-[10px] md:p-[18px]'
    );
  });

  it('keeps touched files free of em-dash and en-dash characters', () => {
    for (const [label, source] of [
      ['tailwind.css', tailwindCss],
      ['style.scss', styleScss],
      ['smartphones/[slug]/page.tsx', pdvPage],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(source),
        false,
        `${label} must not contain em-dash or en-dash characters`
      );
    }
  });
});
