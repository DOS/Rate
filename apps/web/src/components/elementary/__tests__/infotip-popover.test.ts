import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import InfoTip, {
  buildInfoTipAnchorName,
  computeInfoTipFallbackPosition,
  hasUnrelatedOpenPopover,
  sanitizeInfoTipText,
} from '../InfoTip';

const here = dirname(fileURLToPath(import.meta.url));
const deletedCssModulePath = join(here, '..', 'InfoTip.module.css');
const productPartialPath = join(
  here,
  '..',
  '..',
  '..',
  'app/style/scss/_product.scss'
);
const tsxPath = join(here, '..', 'InfoTip.tsx');

describe('Native Top-Layer popover InfoTip (DOS/Rate#4225)', () => {
  it('renders native popover="auto" attributes, accessible description, and anchor styles in SSR HTML', () => {
    const html = renderToStaticMarkup(
      React.createElement(InfoTip, {
        label: 'About verified price',
        text: 'Compiled from live in-stock listings without paid placement.',
        testId: 'verified-price-tip',
      })
    );

    assert.match(html, /data-testid="verified-price-tip"/);
    assert.match(html, /<button\b[^>]*type="button"/);
    assert.match(html, /aria-label="About verified price"/);
    assert.match(html, /aria-describedby="([^"]+)"/);
    assert.match(html, /popovertarget="([^"]+)"/i);
    assert.match(html, /popovertargetaction="toggle"/i);
    assert.match(html, /popover="auto"/);
    assert.match(html, /role="tooltip"/);
    assert.match(html, /anchor-name:--rate-tip-/);
    assert.match(html, /position-anchor:--rate-tip-/);

    const describedBy = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    const target = /popovertarget="([^"]+)"/i.exec(html)?.[1];
    const bubbleId = /<span\b[^>]*id="([^"]+)"[^>]*role="tooltip"/.exec(
      html
    )?.[1];
    assert.ok(describedBy && target && bubbleId);
    assert.equal(describedBy, bubbleId);
    assert.equal(target, bubbleId);
    assert.ok(
      html.includes(
        'Compiled from live in-stock listings without paid placement.'
      )
    );
  });

  it('sanitizes text and generates valid CSS dashed-ident anchor names', () => {
    assert.equal(sanitizeInfoTipText('  Clean\u0000 tip  '), 'Clean tip');
    assert.equal(sanitizeInfoTipText(undefined), '');
    assert.equal(buildInfoTipAnchorName(':r12:'), '--rate-tip-r12');
    assert.equal(buildInfoTipAnchorName('_r_9_'), '--rate-tip-_r_9_');
    assert.equal(buildInfoTipAnchorName('***'), '--rate-tip-anchor');
    assert.equal(buildInfoTipAnchorName(null), '--rate-tip-anchor');
    assert.match(
      buildInfoTipAnchorName('«r3»!@#'),
      /^--rate-tip-[a-zA-Z0-9_-]+$/
    );
  });

  it('clamps fallback fixed coordinates inside narrow mobile viewports and flips above near bottom edges', () => {
    // Near left edge on 390px phone -> clamped to 12px margin.
    const leftEdge = computeInfoTipFallbackPosition(
      { top: 120, bottom: 144, left: 10, right: 34, width: 24, height: 24 },
      { width: 280, height: 72 },
      { width: 390, height: 844 }
    );
    assert.equal(leftEdge.placement, 'bottom');
    assert.equal(leftEdge.left, 12);
    assert.equal(leftEdge.top, 150);
    assert.ok(leftEdge.left + 280 <= 390 - 12);

    // Near right edge on 390px phone -> clamped so bubble right <= 378px.
    const rightEdge = computeInfoTipFallbackPosition(
      { top: 120, bottom: 144, left: 356, right: 380, width: 24, height: 24 },
      { width: 280, height: 72 },
      { width: 390, height: 844 }
    );
    assert.equal(rightEdge.placement, 'bottom');
    assert.equal(rightEdge.left, 98);
    assert.ok(rightEdge.left >= 12);
    assert.ok(rightEdge.left + 280 <= 390 - 12);

    // Near bottom edge -> flips above trigger.
    const bottomEdge = computeInfoTipFallbackPosition(
      { top: 790, bottom: 814, left: 180, right: 204, width: 24, height: 24 },
      { width: 260, height: 80 },
      { width: 390, height: 844 }
    );
    assert.equal(bottomEdge.placement, 'top');
    assert.equal(bottomEdge.top, 704);
    assert.ok(bottomEdge.top >= 12);
  });

  it('uses CSS Anchor Positioning with @starting-style, reduced-motion safety, synchronous fallback positioning, and zero extra CSS modules', () => {
    assert.equal(
      existsSync(deletedCssModulePath),
      false,
      'InfoTip.module.css must stay deleted so PDP stays under the 36 KB Production CSS budget (DOS/Rate#4230)'
    );

    const productScss = readFileSync(productPartialPath, 'utf8');
    const tsx = readFileSync(tsxPath, 'utf8');

    assert.match(
      productScss,
      /@supports\s*\(anchor-name:\s*--a\)\s*and\s*\(position-area:\s*block-end\)/
    );
    assert.match(productScss, /position-area:\s*block-end\s+span-all/);
    assert.match(productScss, /position-try-fallbacks:\s*flip-block/);
    assert.match(productScss, /justify-self:\s*anchor-center/);
    assert.match(productScss, /@starting-style/);
    assert.match(productScss, /transition-behavior:\s*allow-discrete/);
    assert.match(
      productScss,
      /@media\s*\(prefers-reduced-motion:\s*no-preference\)/
    );
    assert.match(productScss, /@media\s*\(forced-colors:\s*active\)/);
    assert.match(tsx, /motion-reduce:transition-none/);

    // Opus P2 fix (#4230): compute fallback coords synchronously before
    // showPopover() and on beforetoggle, and listen to scroll in capture phase
    // with passive: true so nested scroll containers keep the tooltip aligned.
    assert.match(
      tsx,
      /syncFallbackPosition\(\);\s*if\s*\(supportsNativePopover\(bubble\)\)/
    );
    assert.match(tsx, /addEventListener\('beforetoggle'/);
    assert.match(
      tsx,
      /addEventListener\('scroll',\s*onViewportChange,\s*\{\s*capture:\s*true,\s*passive:\s*true,?\s*\}\)/
    );

    const waveCSlice = productScss.slice(
      productScss.indexOf('// Wave C PDP primitives')
    );
    const strippedWaveCScss = waveCSlice
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(strippedWaveCScss, /#[0-9a-f]{3,8}\b/i);
    assert.doesNotMatch(strippedWaveCScss, /\b100vw\b/);
    assert.doesNotMatch(strippedWaveCScss, /color-mix\(\s*in\s+oklch\b/i);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(waveCSlice), false);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(tsx), false);

    // Fallback open rule must never be comma-combined with :popover-open, and
    // runtimes without :popover-open must hide closed popovers pre-hydration.
    assert.doesNotMatch(
      strippedWaveCScss,
      /:popover-open\s*,\s*[^\n{]*data-popover-fallback/
    );
    assert.match(
      strippedWaveCScss,
      /@supports\s+not\s+selector\(:popover-open\)/
    );
  });

  it('guards passive hover against dismissing unrelated open native popovers', () => {
    const selfTip = {
      hasAttribute: (attr: string) => attr === 'data-infotip-popover',
    } as unknown as Element;
    const siblingTip = {
      hasAttribute: (attr: string) => attr === 'data-infotip-popover',
    } as unknown as Element;
    const menuPopover = {
      hasAttribute: () => false,
    } as unknown as Element;

    assert.equal(
      hasUnrelatedOpenPopover(selfTip, {
        querySelectorAll: () =>
          [selfTip, siblingTip] as unknown as NodeListOf<Element>,
      }),
      false
    );
    assert.equal(
      hasUnrelatedOpenPopover(selfTip, {
        querySelectorAll: () => [menuPopover] as unknown as NodeListOf<Element>,
      }),
      true
    );
    assert.equal(hasUnrelatedOpenPopover(selfTip, null), false);
  });
});
