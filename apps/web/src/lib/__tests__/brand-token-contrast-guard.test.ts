import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// DOS/Rate#5655: static regression guard blocking low-contrast pairings of
// --rate-brand-fg (white) on --rate-brand-bg / --rate-brand-bg-subtle (near-white
// pink #fff1f2 in light theme, ~1.10:1 contrast) across CSS/SCSS rules and
// TSX utility class strings, plus computed WCAG AA (>= 4.5:1) verification for
// the solid brand tokens used by .mca and .pga in JReviewsSection.module.css.

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '../..');
const customScssPath = join(webSrcDir, 'app/style/scss/_custom.scss');
const themeScssPath = join(webSrcDir, 'app/style/scss/_theme.scss');
const jReviewsCssPath = join(
  webSrcDir,
  'components/reviews/JReviewsSection.module.css'
);

const WCAG_AA_TEXT_MIN_CONTRAST = 4.5;

const BRAND_BG_VAR_RE =
  /(?:^|;)\s*background(?:-color)?\s*:[^;]*var\(\s*--rate-brand-bg(?:-subtle)?(?:\s*,[^)]*)?\)/i;
const BRAND_FG_VAR_RE =
  /(?:^|;)\s*color\s*:[^;]*var\(\s*--rate-brand-fg(?:\s*,[^)]*)?\)/i;
const SOLID_BRAND_BG_VAR_RE =
  /(?:^|;)\s*background(?:-color)?\s*:[^;]*var\(\s*--rate-brand(?:-hover)?(?:\s*,[^)]*)?\)/i;

const SOLID_BRAND_BG_CLASS_RE =
  /^bg-(?:brand(?:-hover)?|\[var\(--rate-brand(?:-hover)?\)\])!?$/;
const TINT_BRAND_BG_CLASS_RE =
  /^bg-(?:brand-bg|\[var\(--rate-brand-bg(?:-subtle)?\)\])!?$/;
const BRAND_FG_CLASS_RE = /^text-(?:brand-fg|\[var\(--rate-brand-fg\)\])!?$/;
const APPLY_DIRECTIVE_RE = /(?:^|;)\s*@apply\s+([^;]+)/gi;
const STRING_LITERAL_RE = /'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g;
const INLINE_STYLE_RE = /style=\{\{[^}]*\}\}/g;

function splitVariantAndUtility(token: string): {
  variant: string;
  utility: string;
} {
  let bracketDepth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && bracketDepth === 0) lastColon = i;
  }
  if (lastColon === -1) {
    return { variant: '', utility: token };
  }
  return {
    variant: token.slice(0, lastColon),
    utility: token.slice(lastColon + 1),
  };
}

function findUnsafeTailwindVariant(classList: string): string | null {
  const byVariant = new Map<
    string,
    { hasTint: boolean; hasSolid: boolean; hasFg: boolean }
  >();
  for (const rawToken of classList.split(/\s+/)) {
    const token = rawToken.trim();
    if (!token) continue;
    const { variant, utility } = splitVariantAndUtility(token);
    let state = byVariant.get(variant);
    if (!state) {
      state = { hasTint: false, hasSolid: false, hasFg: false };
      byVariant.set(variant, state);
    }
    if (TINT_BRAND_BG_CLASS_RE.test(utility)) state.hasTint = true;
    else if (SOLID_BRAND_BG_CLASS_RE.test(utility)) state.hasSolid = true;
    else if (BRAND_FG_CLASS_RE.test(utility)) state.hasFg = true;
  }

  for (const [variant, state] of byVariant.entries()) {
    if (state.hasTint && state.hasFg && !state.hasSolid) {
      return variant || 'base';
    }
  }
  return null;
}

interface ParsedRuleBlock {
  readonly selector: string;
  readonly line: number;
  readonly declarations: string;
}

interface ContrastViolation {
  readonly location: string;
  readonly selector: string;
  readonly reason: string;
}

function collectFiles(dir: string, extensions: RegExp): string[] {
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
      out.push(...collectFiles(full, extensions));
    } else if (
      extensions.test(entry.name) &&
      !/\.(?:test|spec)\.(?:tsx?|jsx?)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function stripStylesheetComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    '\n'.repeat(match.split('\n').length - 1)
  );
  return withoutBlock.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function parseStyleBlocks(source: string): ParsedRuleBlock[] {
  const cleaned = stripStylesheetComments(source);
  const stack: Array<{
    selector: string;
    isAtRule: boolean;
    line: number;
    decls: string[];
    pending: string;
  }> = [];
  const blocks: ParsedRuleBlock[] = [];
  let lineNo = 1;
  let buffer = '';

  const flushPendingAsDeclaration = (
    frame: (typeof stack)[number],
    text: string
  ) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    frame.decls.push(trimmed);
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '\n') {
      lineNo += 1;
      buffer += ' ';
      continue;
    }

    if (ch === '{') {
      const current = stack[stack.length - 1];
      const rawSelector = (
        current ? `${current.pending} ${buffer}` : buffer
      ).trim();
      if (current) {
        current.pending = '';
      }
      const isAtRule = rawSelector.startsWith('@');
      const selector =
        current && !current.isAtRule && !isAtRule
          ? `${current.selector} > ${rawSelector}`
          : rawSelector;
      stack.push({
        selector,
        isAtRule,
        line: lineNo,
        decls: [],
        pending: '',
      });
      buffer = '';
    } else if (ch === ';') {
      const current = stack[stack.length - 1];
      if (current) {
        flushPendingAsDeclaration(current, `${current.pending} ${buffer}`);
        current.pending = '';
      }
      buffer = '';
    } else if (ch === '}') {
      const finished = stack.pop();
      if (finished) {
        if (buffer.trim() || finished.pending.trim()) {
          flushPendingAsDeclaration(finished, `${finished.pending} ${buffer}`);
        }
        blocks.push({
          selector: finished.selector,
          line: finished.line,
          declarations: finished.decls.join('; '),
        });
      }
      buffer = '';
    } else {
      buffer += ch;
    }
  }

  return blocks;
}

function findCssBrandContrastViolations(
  source: string,
  fileLabel: string
): ContrastViolation[] {
  const blocks = parseStyleBlocks(source);
  const violations: ContrastViolation[] = [];
  const bgBySelector = new Map<string, number>();
  const fgBySelector = new Map<string, number>();

  for (const block of blocks) {
    if (!block.selector || block.selector.startsWith('@')) {
      continue;
    }
    const decls = block.declarations;
    for (const applyMatch of decls.matchAll(APPLY_DIRECTIVE_RE)) {
      const badVariant = findUnsafeTailwindVariant(applyMatch[1] ?? '');
      if (badVariant) {
        violations.push({
          location: `${fileLabel}:${block.line}`,
          selector: block.selector,
          reason: `@apply (${badVariant}) pairs bg-brand-bg with text-brand-fg`,
        });
      }
    }

    const hasBrandBgTint = BRAND_BG_VAR_RE.test(decls);
    const hasSolidBrandBg = SOLID_BRAND_BG_VAR_RE.test(decls);
    const hasBrandFg = BRAND_FG_VAR_RE.test(decls);

    if (hasBrandBgTint && hasBrandFg && !hasSolidBrandBg) {
      violations.push({
        location: `${fileLabel}:${block.line}`,
        selector: block.selector,
        reason: 'pairs --rate-brand-bg(-subtle) with --rate-brand-fg',
      });
      continue;
    }

    const selectors = block.selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sel of selectors) {
      if (hasSolidBrandBg) {
        bgBySelector.delete(sel);
      } else if (hasBrandBgTint) {
        bgBySelector.set(sel, block.line);
      }
      if (hasBrandFg) {
        fgBySelector.set(sel, block.line);
      }
    }
  }

  for (const [sel, fgLine] of fgBySelector.entries()) {
    const bgLine = bgBySelector.get(sel);
    if (bgLine !== undefined) {
      violations.push({
        location: `${fileLabel}:${bgLine}/${fgLine}`,
        selector: sel,
        reason:
          'split rules pair --rate-brand-bg(-subtle) with --rate-brand-fg',
      });
    }
  }

  return violations;
}

function findTsxBrandContrastViolations(
  source: string,
  fileLabel: string
): ContrastViolation[] {
  const violations: ContrastViolation[] = [];
  const cleaned = stripStylesheetComments(source);

  for (const match of cleaned.matchAll(STRING_LITERAL_RE)) {
    const lit = match[0];
    const inner = lit.slice(1, -1);
    const badVariant = findUnsafeTailwindVariant(inner);
    if (badVariant) {
      const line = cleaned.slice(0, match.index ?? 0).split('\n').length;
      violations.push({
        location: `${fileLabel}:${line}`,
        selector: lit.slice(0, 80),
        reason: `class string (${badVariant}) pairs bg-brand-bg with text-brand-fg`,
      });
    }
  }

  for (const match of cleaned.matchAll(INLINE_STYLE_RE)) {
    const expr = match[0];
    if (
      /background(?:Color)?\s*:[^,}]*--rate-brand-bg(?:-subtle)?\b/.test(
        expr
      ) &&
      /\bcolor\s*:[^,}]*--rate-brand-fg\b/.test(expr)
    ) {
      const line = cleaned.slice(0, match.index ?? 0).split('\n').length;
      violations.push({
        location: `${fileLabel}:${line}`,
        selector: expr.slice(0, 80),
        reason: 'inline style pairs --rate-brand-bg with --rate-brand-fg',
      });
    }
  }

  return violations;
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

function readTokenHex(source: string, tokenName: string): string {
  const re = new RegExp(`${tokenName}\\s*:\\s*(#[0-9a-f]{6})\\s*;`, 'i');
  const match = source.match(re);
  assert.ok(match && match[1], `Token ${tokenName} hex not found`);
  return match[1].toLowerCase();
}

describe('Brand token contrast guard (DOS/Rate#5655)', () => {
  it('detector catches unsafe CSS/SCSS and TSX pairings without flagging safe rules', () => {
    const unsafeCss = `
      @layer components {
        .badChip {
          background: var(--rate-brand-bg);
          color: var(--rate-brand-fg);
        }
        .badSubtle {
          background-color: var(--rate-brand-bg-subtle);
          color: var(--rate-brand-fg);
        }
        .safeSolid {
          background: var(--rate-brand);
          color: var(--rate-brand-fg);
        }
        .safeTint {
          background: var(--rate-brand-bg);
          color: var(--rate-ink-primary);
        }
        :root {
          --color-brand-bg: var(--rate-brand-bg);
          --color-brand-fg: var(--rate-brand-fg);
        }
      }
    `;
    const cssHits = findCssBrandContrastViolations(unsafeCss, 'fixture.css');
    assert.equal(cssHits.length, 2, JSON.stringify(cssHits));

    const multilineAndNestedCss = `
      @media (min-width: 640px) {
        .multiline {
          background:
            var(--rate-brand-bg);
          color: var(--rate-brand-fg);
        }
        .parent {
          &:hover {
            background-color: var(--rate-brand-bg-subtle);
            color: var(--rate-brand-fg);
          }
        }
      }
    `;
    const nestedHits = findCssBrandContrastViolations(
      multilineAndNestedCss,
      'nested.css'
    );
    assert.equal(nestedHits.length, 2, JSON.stringify(nestedHits));

    const splitUnsafeCss = `
      .splitChip { background: var(--rate-brand-bg); }
      .splitChip { color: var(--rate-brand-fg); }
    `;
    assert.equal(
      findCssBrandContrastViolations(splitUnsafeCss, 'split.css').length,
      1
    );

    const safeTsx = `
      <button className={active ? 'bg-brand text-brand-fg' : 'bg-brand-bg text-ink-primary'} />
      <button className="bg-brand-bg text-ink-primary hover:bg-brand hover:text-brand-fg" />
    `;
    assert.equal(findTsxBrandContrastViolations(safeTsx, 'safe.tsx').length, 0);

    const unsafeTsx = `
      <button className="inline-flex bg-brand-bg text-brand-fg" />
      <button className="hover:bg-brand-bg hover:text-brand-fg" />
    `;
    assert.equal(
      findTsxBrandContrastViolations(unsafeTsx, 'bad.tsx').length,
      2
    );

    const applyFixture = `
      .safeApply {
        @apply bg-brand text-brand-fg hover:bg-brand-hover hover:text-brand-fg;
      }
      .unsafeApply {
        @apply bg-brand-bg text-brand-fg;
      }
      .unsafeHoverApply {
        @apply bg-brand-bg text-ink-primary hover:bg-brand-bg hover:text-brand-fg;
      }
    `;
    assert.equal(
      findCssBrandContrastViolations(applyFixture, 'apply.css').length,
      2
    );
  });

  it('has no CSS/SCSS rule pairing --rate-brand-bg(-subtle) with --rate-brand-fg', () => {
    const files = collectFiles(webSrcDir, /\.(?:css|scss)$/);
    assert.ok(files.length > 0, 'Expected stylesheets under apps/web/src');

    const violations: ContrastViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      violations.push(
        ...findCssBrandContrastViolations(source, relative(webSrcDir, file))
      );
    }

    assert.deepEqual(
      violations,
      [],
      `Found low-contrast brand token pairings:\n${violations
        .map((v) => `- ${v.location} [${v.selector}]: ${v.reason}`)
        .join('\n')}`
    );
  });

  it('has no TSX/TS class string or inline style pairing bg-brand-bg with text-brand-fg', () => {
    const files = collectFiles(webSrcDir, /\.(?:tsx?|jsx?)$/);
    assert.ok(files.length > 0, 'Expected UI files under apps/web/src');

    const violations: ContrastViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      violations.push(
        ...findTsxBrandContrastViolations(source, relative(webSrcDir, file))
      );
    }

    assert.deepEqual(
      violations,
      [],
      `Found low-contrast TSX brand token pairings:\n${violations
        .map((v) => `- ${v.location} [${v.selector}]: ${v.reason}`)
        .join('\n')}`
    );
  });

  it('uses solid --rate-brand background on .mca and .pga with WCAG AA >= 4.5:1 contrast', () => {
    const css = readFileSync(jReviewsCssPath, 'utf8');
    assert.match(
      css,
      /\.mca,\s*\.mca:hover\s*\{[^}]*background:\s*var\(--rate-brand\);[^}]*color:\s*var\(--rate-brand-fg\);/
    );
    assert.match(
      css,
      /\.pga,\s*\.pga:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--rate-brand\);[^}]*color:\s*var\(--rate-brand-fg\);/
    );

    const customScss = readFileSync(customScssPath, 'utf8');
    const themeScss = readFileSync(themeScssPath, 'utf8');
    const brandHex = readTokenHex(customScss, '--rate-brand');
    const brandHoverHex = readTokenHex(customScss, '--rate-brand-hover');
    const brandFgHex = readTokenHex(customScss, '--rate-brand-fg');
    const brandBgLightHex = readTokenHex(customScss, '--rate-brand-bg');

    // Ensure dark theme inherits the same verified solid tokens rather than
    // silently overriding them with an unchecked value.
    assert.doesNotMatch(
      themeScss,
      /--rate-brand(?:-hover|-fg)?\s*:/,
      'Dark theme overrides --rate-brand / --rate-brand-hover / --rate-brand-fg; update contrast assertions'
    );

    const solidRatio = wcagContrastRatio(brandFgHex, brandHex);
    const hoverRatio = wcagContrastRatio(brandFgHex, brandHoverHex);
    const tintRatio = wcagContrastRatio(brandFgHex, brandBgLightHex);

    assert.ok(
      solidRatio >= WCAG_AA_TEXT_MIN_CONTRAST,
      `--rate-brand-fg (${brandFgHex}) on --rate-brand (${brandHex}) is ${solidRatio.toFixed(2)}:1 (< ${WCAG_AA_TEXT_MIN_CONTRAST}:1)`
    );
    assert.ok(
      hoverRatio >= WCAG_AA_TEXT_MIN_CONTRAST,
      `--rate-brand-fg (${brandFgHex}) on --rate-brand-hover (${brandHoverHex}) is ${hoverRatio.toFixed(2)}:1 (< ${WCAG_AA_TEXT_MIN_CONTRAST}:1)`
    );
    assert.ok(
      tintRatio < WCAG_AA_TEXT_MIN_CONTRAST,
      `Expected light --rate-brand-bg (${brandBgLightHex}) to remain a low-contrast tint for --rate-brand-fg (${brandFgHex}), got ${tintRatio.toFixed(2)}:1`
    );
  });
});
