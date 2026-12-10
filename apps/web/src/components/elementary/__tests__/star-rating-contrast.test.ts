import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DOS/Rate#3517: WCAG 1.4.11 non-text contrast (>= 3:1) for all 5 light-mode
// star tiers (--rate-hist-5..1) and expert indigo (--rate-star-expert) on
// white cards (#ffffff), page canvas (#f8fafc), and elevated surface (#f1f5f9),
// plus clear filled/empty star distinction for --rate-star-empty.

function linearizeChannel(hexPair: string): number {
  const srgb = parseInt(hexPair, 16) / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  assert.match(
    hex,
    /^#[0-9a-f]{6}$/i,
    `expected 6-digit hex color, got ${hex}`
  );
  const r = linearizeChannel(hex.slice(1, 3));
  const g = linearizeChannel(hex.slice(3, 5));
  const b = linearizeChannel(hex.slice(5, 7));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing CSS block "${marker}"`);
  const braceStart = source.indexOf('{', start);
  assert.notEqual(braceStart, -1, `missing opening brace for "${marker}"`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart + 1, i);
    }
  }
  throw new Error(`unclosed CSS block "${marker}"`);
}

function extractToken(block: string, tokenName: string): string {
  const re = new RegExp(`${tokenName}:\\s*(#[0-9a-f]{6})\\s*;`, 'i');
  const match = block.match(re);
  const value = match?.[1];
  assert.ok(value, `missing hex token ${tokenName}`);
  return value.toLowerCase();
}

function main() {
  const styleDir = join(__dirname, '..', '..', '..', 'app', 'style');
  const customScss = readFileSync(
    join(styleDir, 'scss', '_custom.scss'),
    'utf8'
  );
  const themeScss = readFileSync(join(styleDir, 'scss', '_theme.scss'), 'utf8');
  const tailwindCss = readFileSync(join(styleDir, 'tailwind.css'), 'utf8');

  const rootLightBlock = extractBlock(customScss, "[data-bs-theme='light'] {");
  const mixinLightBlock = extractBlock(themeScss, '@mixin rate-light-tokens');
  const mixinDarkBlock = extractBlock(themeScss, '@mixin rate-dark-tokens');

  const lightTokens = [
    '--rate-hist-5',
    '--rate-hist-4',
    '--rate-hist-3',
    '--rate-hist-2',
    '--rate-hist-1',
    '--rate-star-empty',
    '--rate-star-expert',
  ] as const;
  type LightToken = (typeof lightTokens)[number];

  const lightPalette = new Map<LightToken, string>();
  for (const token of lightTokens) {
    const rootVal = extractToken(rootLightBlock, token);
    const mixinVal = extractToken(mixinLightBlock, token);
    assert.equal(
      rootVal,
      mixinVal,
      `light token ${token} must match between _custom.scss (${rootVal}) and _theme.scss (${mixinVal})`
    );
    lightPalette.set(token, rootVal);
  }

  const getLightToken = (token: LightToken): string => {
    const val = lightPalette.get(token);
    assert.ok(val, `missing light palette entry for ${token}`);
    return val;
  };

  // Verify every filled star tier and expert indigo passes WCAG 1.4.11 (>= 3.0)
  // on white card (#ffffff), page canvas (#f8fafc), and elevated surface (#f1f5f9).
  const lightBackgrounds = [
    ['white card', '#ffffff'],
    ['page canvas', '#f8fafc'],
    ['elevated surface', '#f1f5f9'],
  ] as const;

  const filledTokens = [
    '--rate-hist-5',
    '--rate-hist-4',
    '--rate-hist-3',
    '--rate-hist-2',
    '--rate-hist-1',
    '--rate-star-expert',
  ] as const;

  for (const token of filledTokens) {
    const color = getLightToken(token);
    for (const [bgLabel, bgHex] of lightBackgrounds) {
      const ratio = contrastRatio(color, bgHex);
      assert.ok(
        ratio >= 3.0,
        `${token} (${color}) on ${bgLabel} (${bgHex}) must be >= 3.0:1 (got ${ratio.toFixed(2)}:1)`
      );
    }
  }

  // Verify light-mode empty star is visibly darkened from #cbd5e1 (1.42:1 on #f8fafc)
  // while remaining lighter than every filled tier for clear filled/empty distinction.
  const emptyColor = getLightToken('--rate-star-empty');
  const emptyOnWhite = contrastRatio(emptyColor, '#ffffff');
  const emptyOnCanvas = contrastRatio(emptyColor, '#f8fafc');
  assert.ok(
    emptyOnWhite >= 2.5,
    `--rate-star-empty (${emptyColor}) on #ffffff must be >= 2.5:1 (got ${emptyOnWhite.toFixed(2)}:1)`
  );
  assert.ok(
    emptyOnCanvas >= 2.4,
    `--rate-star-empty (${emptyColor}) on #f8fafc must be >= 2.4:1 (got ${emptyOnCanvas.toFixed(2)}:1)`
  );
  const emptyLum = relativeLuminance(emptyColor);
  for (const token of filledTokens) {
    const filledColor = getLightToken(token);
    const filledLum = relativeLuminance(filledColor);
    assert.ok(
      emptyLum > filledLum,
      `--rate-star-empty (${emptyColor}) must stay lighter than filled ${token} (${filledColor})`
    );
  }

  // Verify dark-mode filled tiers remain >= 3.0:1 on dark canvas (#0b0d11) and card (#12161f).
  for (const token of filledTokens) {
    const darkColor = extractToken(mixinDarkBlock, token);
    for (const [bgLabel, bgHex] of [
      ['dark canvas', '#0b0d11'],
      ['dark surface', '#12161f'],
    ] as const) {
      const ratio = contrastRatio(darkColor, bgHex);
      assert.ok(
        ratio >= 3.0,
        `dark ${token} (${darkColor}) on ${bgLabel} (${bgHex}) must be >= 3.0:1 (got ${ratio.toFixed(2)}:1)`
      );
    }
  }

  // Verify tailwind.css keeps pure --rate-* token mappings for t5..t1 and expert stars.
  for (const expectedMapping of [
    '--rate-star-on: var(--rate-hist-5);',
    '--rate-star-on: var(--rate-hist-4);',
    '--rate-star-on: var(--rate-hist-3);',
    '--rate-star-on: var(--rate-hist-2);',
    '--rate-star-on: var(--rate-hist-1);',
    '--rate-star-on: var(--rate-star-expert);',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedMapping),
      `tailwind.css must map ${expectedMapping}`
    );
  }

  console.warn('star-rating-contrast.test.ts passed');
}

main();
