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
  /^@layer\s+theme,\s*bootstrap-reboot,\s*components,\s*utilities;/m;

function stripComments(source: string, stripLineComments = false): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return stripLineComments
    ? withoutBlock.replace(/^\s*\/\/.*$/gm, '')
    : withoutBlock;
}

function assertLayerOrderPrecedesBlocks(
  label: string,
  source: string,
  stripLineComments = false
): void {
  const stripped = stripComments(source, stripLineComments);
  const orderMatch = stripped.match(LAYER_ORDER_RE);
  assert.ok(
    orderMatch && typeof orderMatch.index === 'number',
    `${label} must declare @layer theme, bootstrap-reboot, components, utilities;`
  );
  const orderIndex = orderMatch.index;

  const firstImport = stripped.match(/^@import\b/m);
  if (firstImport && typeof firstImport.index === 'number') {
    assert.ok(
      orderIndex < firstImport.index,
      `${label} must declare @layer order before the first @import`
    );
  }

  const firstLayerBlock = stripped.match(/^@layer\s+[a-z-]+\s*\{/m);
  if (firstLayerBlock && typeof firstLayerBlock.index === 'number') {
    assert.ok(
      orderIndex < firstLayerBlock.index,
      `${label} must declare @layer order before the first @layer block`
    );
  }
}

describe('Section default padding cascade layer guard (DOS/Rate#3798)', () => {
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
  const styleScss = readFileSync(styleScssPath, 'utf8');
  const bootstrapScss = readFileSync(bootstrapScssPath, 'utf8');
  const pdvPage = readFileSync(pdvPagePath, 'utf8');

  it('declares matching @layer order before any @import or @layer block', () => {
    assertLayerOrderPrecedesBlocks('tailwind.css', tailwindCss);
    assertLayerOrderPrecedesBlocks('bootstrap.scss', bootstrapScss, true);
  });

  it('layers tightened section { padding-block: clamp(2rem, 4vw, 3.25rem); } inside @layer bootstrap-reboot in tailwind.css', () => {
    const tailwindNoComments = stripComments(tailwindCss);
    const rebootBlockMatch = tailwindNoComments.match(
      /@layer\s+bootstrap-reboot\s*\{([\s\S]*?)\n\}/
    );
    assert.ok(
      rebootBlockMatch && rebootBlockMatch[1],
      'tailwind.css must contain a @layer bootstrap-reboot block'
    );
    const rebootBody = rebootBlockMatch[1];

    assert.match(
      rebootBody,
      /(?:^|\n)\s*section\s*\{[^}]*padding-block:\s*clamp\(2rem,\s*4vw,\s*3\.25rem\);[^}]*\}/,
      '@layer bootstrap-reboot must keep tightened section { padding-block: clamp(2rem, 4vw, 3.25rem); } below @layer utilities'
    );

    // Ensure no unlayered or non-reboot section rule exists in tailwind.css.
    const withoutReboot = tailwindNoComments.replace(
      /@layer\s+bootstrap-reboot\s*\{[\s\S]*?\n\}/g,
      ''
    );
    assert.doesNotMatch(
      withoutReboot,
      /(?:^|[{},;])\s*section\s*[,{]/m,
      'tailwind.css must not define a section rule outside @layer bootstrap-reboot'
    );
  });

  it('emits zero unlayered section rules from style.scss and its Sass partials', () => {
    const styleScssNoComments = stripComments(styleScss, true);
    assert.doesNotMatch(
      styleScssNoComments,
      /(?:^|[{},;])\s*section\s*[,{]/m,
      'style.scss must not contain an unlayered section rule'
    );

    const compiled = sass.compile(styleScssPath, { style: 'compressed' });
    assert.doesNotMatch(
      compiled.css,
      /(?:^|[{},;])section(?=[,{])/,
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
