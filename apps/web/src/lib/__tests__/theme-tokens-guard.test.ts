import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SERIES_COLORS } from '@/components/price-history/series-colors';

// DOS/Rate#4490 (Dark Theme #392 WS2): static regression guard blocking
// unmapped Tailwind/shadcn color classes and legacy Bootstrap light-only
// classes across apps/web/src/components/ and apps/web/src/app/, plus a
// mathematical WCAG 2.1 AA non-text contrast (>= 3.0) verification for
// light and dark price-history chart series tokens.

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '../..');
const componentsDir = join(webSrcDir, 'components');
const appDir = join(webSrcDir, 'app');

const tailwindCssPath = join(appDir, 'style/tailwind.css');
const homeCssPath = join(appDir, 'style/home.css');
const emailUnsubscribeCardPath = join(
  componentsDir,
  'email/EmailUnsubscribeCard.tsx'
);
const priceHistorySectionPath = join(
  componentsDir,
  'price-history/PriceHistorySection.tsx'
);
const seriesColorsPath = join(componentsDir, 'price-history/series-colors.ts');

const LIGHT_CHART_SURFACE = '#ffffff';
const LIGHT_CHART_ELEVATED = '#f1f5f9';
const DARK_CHART_SURFACE = '#12161f';
const DARK_CHART_ELEVATED = '#181d29';
const WCAG_AA_NON_TEXT_MIN_CONTRAST = 3.0;

interface ForbiddenTokenRule {
  readonly name: string;
  readonly pattern: RegExp;
}

const FORBIDDEN_TOKEN_RULES: readonly ForbiddenTokenRule[] = [
  {
    name: 'unmapped shadcn bg-background',
    pattern:
      /(?<![A-Za-z0-9_-])bg-background(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'unmapped shadcn border-border',
    pattern:
      /(?<![A-Za-z0-9_-])border-border(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'hardcoded Tailwind bg-gray-*',
    pattern:
      /(?<![A-Za-z0-9_-])bg-gray-\d+(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'hardcoded Tailwind text-gray-*',
    pattern:
      /(?<![A-Za-z0-9_-])text-gray-\d+(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'hardcoded Tailwind text-slate-*',
    pattern:
      /(?<![A-Za-z0-9_-])text-slate-\d+(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'hardcoded Tailwind border-gray-*',
    pattern:
      /(?<![A-Za-z0-9_-])border-gray-\d+(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'hardcoded Tailwind bg-neutral-*',
    pattern:
      /(?<![A-Za-z0-9_-])bg-neutral-\d+(?:\/\d+(?:\.\d+)?)?(?![A-Za-z0-9_-])/,
  },
  {
    name: 'legacy Bootstrap bg-light',
    pattern: /(?<![A-Za-z0-9_-])bg-light(?![A-Za-z0-9_-])/,
  },
  {
    name: 'legacy Bootstrap text-dark',
    pattern: /(?<![A-Za-z0-9_-])text-dark(?![A-Za-z0-9_-])/,
  },
  {
    name: 'legacy Bootstrap table-light',
    pattern: /(?<![A-Za-z0-9_-])table-light(?![A-Za-z0-9_-])/,
  },
];

function stripSourceComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function collectRuntimeUiFiles(dir: string): string[] {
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
      out.push(...collectRuntimeUiFiles(full));
    } else if (
      /\.(?:tsx?|jsx?)$/.test(entry.name) &&
      !/\.(?:test|spec)\.(?:tsx?|jsx?)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function findForbiddenTokenMatches(source: string): string[] {
  const cleaned = stripSourceComments(source);
  const hits: string[] = [];
  for (const rule of FORBIDDEN_TOKEN_RULES) {
    const match = cleaned.match(rule.pattern);
    if (match) {
      hits.push(`${rule.name} (${match[0]})`);
    }
  }
  return hits;
}

function srgbChannelToLinear(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  assert.ok(match && match[1], `Expected 6-digit hex color, received: ${hex}`);
  const value = Number.parseInt(match[1], 16);
  const r = srgbChannelToLinear((value >> 16) & 255);
  const g = srgbChannelToLinear((value >> 8) & 255);
  const b = srgbChannelToLinear(value & 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssColorToHex(raw: string): string {
  const trimmed = raw.trim();
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hexMatch && hexMatch[1]) {
    return `#${hexMatch[1].toLowerCase()}`;
  }
  const rgbMatch =
    /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(trimmed);
  assert.ok(
    rgbMatch,
    `Expected #rrggbb or rgb(r, g, b) color, received: ${raw}`
  );
  const channels = [rgbMatch[1], rgbMatch[2], rgbMatch[3]].map((part) => {
    const num = Number.parseInt(part ?? '', 10);
    assert.ok(
      Number.isInteger(num) && num >= 0 && num <= 255,
      `RGB channel out of bounds in ${raw}`
    );
    return num.toString(16).padStart(2, '0');
  });
  return `#${channels.join('')}`;
}

function parseChartSeriesBlock(
  cssBlock: string,
  label: string
): Map<number, string> {
  const parsed = new Map<number, string>();
  const re =
    /--rate-chart-series-(\d+)\s*:\s*(#[0-9a-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))\s*;/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssBlock)) !== null) {
    const idx = Number.parseInt(match[1] ?? '', 10);
    const hex = parseCssColorToHex(match[2] ?? '');
    assert.equal(
      parsed.has(idx),
      false,
      `${label} must not declare duplicate --rate-chart-series-${idx}`
    );
    parsed.set(idx, hex);
  }
  return parsed;
}

describe('Dark theme semantic token guard and chart series contrast (DOS/Rate#4490)', () => {
  it('catches every forbidden token fixture and ignores valid semantic tokens', () => {
    const brokenFixtures: readonly [string, string][] = [
      ['bg-background', '<div className="bg-background/60 p-4" />'],
      ['border-border', '<Card className="border-border bg-surface" />'],
      ['border-border/80', '<div className="border border-border/80" />'],
      ['bg-gray-100', '<div className="hover:bg-gray-100" />'],
      ['text-gray-600', '<p className="text-gray-600" />'],
      ['text-slate-700', '<span className="text-slate-700" />'],
      ['border-gray-300', '<div className="border-gray-300" />'],
      ['bg-neutral-50', '<section className="bg-neutral-50" />'],
      ['bg-light', '<div className="card bg-light" />'],
      ['text-dark', '<h2 className="text-dark" />'],
      ['table-light', '<thead className="table-light" />'],
    ];
    for (const [label, snippet] of brokenFixtures) {
      const hits = findForbiddenTokenMatches(snippet);
      assert.ok(
        hits.length > 0,
        `Guard must catch forbidden token fixture ${label}`
      );
    }

    const validSemanticSnippet = `
      <Card className="border-border-subtle bg-surface hover:bg-surface-hover">
        <div className="border border-solid border-border-strong bg-elevated text-fg-primary">
          <a className="text-fg-secondary hover:text-ink-primary focus-visible:outline-focus-ring" />
          <div className="border-border-hover bg-canvas text-fg-muted" />
        </div>
      </Card>
    `;
    assert.deepEqual(
      findForbiddenTokenMatches(validSemanticSnippet),
      [],
      'Guard must not falsely flag valid @theme inline semantic tokens'
    );
  });

  it('blocks unmapped Tailwind/shadcn and legacy Bootstrap light classes across components/ and app/', () => {
    const files = [
      ...collectRuntimeUiFiles(componentsDir),
      ...collectRuntimeUiFiles(appDir),
    ];
    assert.ok(
      files.length > 50,
      `Expected > 50 runtime UI files under components/ and app/, found ${files.length}`
    );

    const violations: string[] = [];
    for (const filePath of files) {
      const source = readFileSync(filePath, 'utf8');
      const hits = findForbiddenTokenMatches(source);
      if (hits.length > 0) {
        const rel = relative(webSrcDir, filePath);
        violations.push(`${rel}: ${hits.join(', ')}`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found forbidden unmapped/legacy theme classes:\n${violations.join('\n')}`
    );
  });

  it('uses semantic tokens in EmailUnsubscribeCard.tsx and home.css .rate-battle-card', () => {
    const unsubSrc = readFileSync(emailUnsubscribeCardPath, 'utf8');
    assert.doesNotMatch(
      unsubSrc,
      /#(?:ff2e29|e02622)/i,
      'EmailUnsubscribeCard.tsx must not hardcode raw #FF2E29 or #e02622 hex colors'
    );
    assert.match(
      unsubSrc,
      /border-border-subtle/,
      'EmailUnsubscribeCard.tsx must use semantic border-border-subtle token'
    );
    assert.match(
      unsubSrc,
      /bg-elevated/,
      'EmailUnsubscribeCard.tsx callout must use semantic bg-elevated surface token'
    );
    assert.match(
      unsubSrc,
      /variant="primary"/,
      'EmailUnsubscribeCard.tsx confirm button must use Button variant="primary" semantic tokens'
    );
    assert.match(
      unsubSrc,
      /hover:text-ink-primary/,
      'EmailUnsubscribeCard.tsx support link must use semantic hover:text-ink-primary token'
    );

    const homeCss = stripSourceComments(readFileSync(homeCssPath, 'utf8'));
    const battleCardMatch = homeCss.match(/\.rate-battle-card\s*\{([^}]*)\}/);
    assert.ok(
      battleCardMatch && battleCardMatch[1],
      'home.css must define .rate-battle-card'
    );
    assert.match(
      battleCardMatch[1],
      /background-color:\s*var\(--rate-bg-surface\);/,
      '.rate-battle-card must use semantic background-color: var(--rate-bg-surface)'
    );
    assert.doesNotMatch(
      battleCardMatch[1],
      /rgba\(\s*255\s*,\s*255\s*,\s*255/,
      '.rate-battle-card must not hardcode white alpha overlay'
    );

    const battleHoverMatch = homeCss.match(
      /\.rate-battle-card:hover\s*\{([^}]*)\}/
    );
    assert.ok(
      battleHoverMatch && battleHoverMatch[1],
      'home.css must define .rate-battle-card:hover'
    );
    assert.match(
      battleHoverMatch[1],
      /background-color:\s*var\(--rate-surface-hover\);/,
      '.rate-battle-card:hover must use semantic background-color: var(--rate-surface-hover)'
    );
    assert.doesNotMatch(
      battleHoverMatch[1],
      /rgba\(\s*255\s*,\s*255\s*,\s*255/,
      '.rate-battle-card:hover must not hardcode white alpha overlay'
    );
  });

  it('wires PriceHistorySection SERIES_COLORS from a non-client module to CSS custom properties with WCAG 2.1 AA >= 3:1 contrast on light and dark surfaces', () => {
    const seriesColorsSrc = readFileSync(seriesColorsPath, 'utf8');
    assert.doesNotMatch(
      seriesColorsSrc,
      /['"]use client['"]/,
      'series-colors.ts must remain a non-client module without a "use client" directive'
    );
    assert.doesNotMatch(
      seriesColorsSrc,
      /from\s+['"](?:react|next-intl)['"]/,
      'series-colors.ts must not import react or next-intl'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(seriesColorsSrc),
      false,
      'series-colors.ts must contain zero em-dashes, en-dashes, or HTML dash entities'
    );

    assert.equal(
      SERIES_COLORS.length,
      6,
      'PriceHistorySection SERIES_COLORS must define 6 series tokens'
    );
    for (let i = 0; i < SERIES_COLORS.length; i += 1) {
      assert.equal(
        SERIES_COLORS[i],
        `var(--rate-chart-series-${i + 1})`,
        `SERIES_COLORS[${i}] must reference var(--rate-chart-series-${i + 1})`
      );
    }

    const priceHistorySrc = readFileSync(priceHistorySectionPath, 'utf8');
    assert.match(
      priceHistorySrc,
      /import\s*\{\s*SERIES_COLORS\s*\}\s*from\s*['"]\.\/series-colors['"]/,
      'PriceHistorySection.tsx must import SERIES_COLORS from ./series-colors'
    );
    assert.doesNotMatch(
      priceHistorySrc,
      /const\s+SERIES_COLORS\s*=/,
      'PriceHistorySection.tsx must not redefine SERIES_COLORS inline'
    );
    assert.match(
      priceHistorySrc,
      /stroke=\{s\.color\}/,
      'PriceHistorySection SVG polyline must apply series CSS var via stroke={s.color}'
    );
    assert.match(
      priceHistorySrc,
      /fill=\{s\.color\}/,
      'PriceHistorySection SVG data point circle must apply series CSS var via fill={s.color}'
    );
    assert.match(
      priceHistorySrc,
      /style=\{\{\s*backgroundColor:\s*color\s*\}\}/,
      'PriceHistorySection legend dot must apply series CSS var via backgroundColor'
    );

    const tailwindCss = stripSourceComments(
      readFileSync(tailwindCssPath, 'utf8')
    );

    const lightRootMatch = tailwindCss.match(
      /@layer\s+theme\s*\{\s*:root\s*\{([^}]*)\}/
    );
    assert.ok(
      lightRootMatch && lightRootMatch[1],
      'tailwind.css @layer theme must declare light :root block'
    );
    const darkThemeMatch = tailwindCss.match(
      /\.rate-surface-dark,\s*\.rate-scoreboard-dark,\s*:root\[data-bs-theme='dark'\]\s*\{([^}]*)\}/
    );
    assert.ok(
      darkThemeMatch && darkThemeMatch[1],
      "tailwind.css @layer theme must declare :root[data-bs-theme='dark'] block"
    );
    const lightOverrideMatch = tailwindCss.match(
      /:root:not\(\[data-bs-theme='dark'\]\)\s*:is\(\.rate-surface-dark,\s*\.rate-scoreboard-dark,\s*\.rate-ink-on-dark\)\s*\{([^}]*)\}/
    );
    assert.ok(
      lightOverrideMatch && lightOverrideMatch[1],
      'tailwind.css @layer theme must declare light override block for dark-classed containers'
    );

    const lightSeries = parseChartSeriesBlock(lightRootMatch[1], 'light :root');
    const darkSeries = parseChartSeriesBlock(
      darkThemeMatch[1],
      "dark :root[data-bs-theme='dark']"
    );
    const lightOverrideSeries = parseChartSeriesBlock(
      lightOverrideMatch[1],
      'light override block'
    );

    assert.equal(
      lightSeries.size,
      SERIES_COLORS.length,
      'tailwind.css light :root must define all 6 --rate-chart-series-* tokens'
    );
    assert.equal(
      darkSeries.size,
      SERIES_COLORS.length,
      'tailwind.css dark theme must define all 6 --rate-chart-series-* tokens'
    );
    assert.equal(
      new Set(lightSeries.values()).size,
      SERIES_COLORS.length,
      'All 6 light chart series colors must be distinct'
    );
    assert.equal(
      new Set(darkSeries.values()).size,
      SERIES_COLORS.length,
      'All 6 dark chart series colors must be distinct'
    );

    for (let i = 1; i <= SERIES_COLORS.length; i += 1) {
      const lightHex = lightSeries.get(i);
      const darkHex = darkSeries.get(i);
      const overrideHex = lightOverrideSeries.get(i);
      assert.ok(lightHex, `Missing light --rate-chart-series-${i}`);
      assert.ok(darkHex, `Missing dark --rate-chart-series-${i}`);
      assert.equal(
        overrideHex,
        lightHex,
        `Light override --rate-chart-series-${i} must match light :root (${lightHex})`
      );
      assert.notEqual(
        darkHex,
        lightHex,
        `--rate-chart-series-${i} should adapt to dark surface instead of reusing light hex ${lightHex}`
      );

      const lightOnWhite = wcagContrastRatio(lightHex, LIGHT_CHART_SURFACE);
      const lightOnElevated = wcagContrastRatio(lightHex, LIGHT_CHART_ELEVATED);
      assert.ok(
        lightOnWhite >= WCAG_AA_NON_TEXT_MIN_CONTRAST,
        `Light --rate-chart-series-${i} (${lightHex}) contrast on ${LIGHT_CHART_SURFACE} is ${lightOnWhite.toFixed(2)}:1 (must be >= ${WCAG_AA_NON_TEXT_MIN_CONTRAST}:1)`
      );
      assert.ok(
        lightOnElevated >= WCAG_AA_NON_TEXT_MIN_CONTRAST,
        `Light --rate-chart-series-${i} (${lightHex}) contrast on ${LIGHT_CHART_ELEVATED} is ${lightOnElevated.toFixed(2)}:1 (must be >= ${WCAG_AA_NON_TEXT_MIN_CONTRAST}:1)`
      );

      const darkOnSurface = wcagContrastRatio(darkHex, DARK_CHART_SURFACE);
      const darkOnElevated = wcagContrastRatio(darkHex, DARK_CHART_ELEVATED);
      assert.ok(
        darkOnSurface >= WCAG_AA_NON_TEXT_MIN_CONTRAST,
        `Dark --rate-chart-series-${i} (${darkHex}) contrast on ${DARK_CHART_SURFACE} is ${darkOnSurface.toFixed(2)}:1 (must be >= ${WCAG_AA_NON_TEXT_MIN_CONTRAST}:1)`
      );
      assert.ok(
        darkOnElevated >= WCAG_AA_NON_TEXT_MIN_CONTRAST,
        `Dark --rate-chart-series-${i} (${darkHex}) contrast on ${DARK_CHART_ELEVATED} is ${darkOnElevated.toFixed(2)}:1 (must be >= ${WCAG_AA_NON_TEXT_MIN_CONTRAST}:1)`
      );
    }
  });
});
