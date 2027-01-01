import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// DOS/Rate#5655, #7128: static regression guard blocking low-contrast pairings of
// --rate-brand-fg (white) on --rate-brand-bg / --rate-brand-bg-subtle (near-white
// pink #fff1f2 in light theme, ~1.10:1 contrast) across CSS/SCSS rules and
// TSX utility class strings (including cross-variant inheritance), blocking
// filter: brightness(>1) hover/focus rules on solid --rate-brand white-text
// controls, and verifying computed WCAG AA (>= 4.5:1) contrast for solid brand
// tokens used by .mca and .pga in JReviewsSection.module.css.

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
const WHITE_OR_BRAND_FG_VAR_RE =
  /(?:^|;)\s*color\s*:\s*(?:var\(\s*--rate-brand-fg(?:\s*,[^)]*)?\)|#(?:fff|ffffff)\b|white\b|rgba?\(\s*255\s*,\s*255\s*,\s*255(?:\s*,\s*(?:1(?:\.0+)?|100%))?\s*\))/i;
const ANY_BG_DECL_RE = /(?:^|;)\s*background(?:-color)?\s*:/i;
const ANY_COLOR_DECL_RE = /(?:^|;)\s*color\s*:/i;
const SOLID_BRAND_BG_VAR_RE =
  /(?:^|;)\s*background(?:-color)?\s*:[^;]*var\(\s*--rate-brand(?:-hover)?(?:\s*,[^)]*)?\)/i;
const FILTER_DECL_RE = /(?:^|;)\s*filter\s*:([^;]*)/gi;
const BRIGHTNESS_FN_RE = /\bbrightness\(\s*([0-9]*\.?[0-9]+)(%?)\s*\)/gi;
const HOVER_FOCUS_PSEUDO_RE = /:(?:hover|focus(?:-visible|-within)?)\b/i;

const SOLID_BRAND_BG_CLASS_RE =
  /^bg-(?:brand(?:-hover)?|\[var\(--rate-brand(?:-hover)?\)\])!?$/;
const TINT_BRAND_BG_CLASS_RE =
  /^bg-(?:brand-bg|\[var\(--rate-brand-bg(?:-subtle)?\)\])!?$/;
const BRAND_FG_CLASS_RE = /^text-(?:brand-fg|\[var\(--rate-brand-fg\)\])!?$/;
const NON_COLOR_BG_UTILITY_RE =
  /^bg-(?:fixed|local|scroll|clip-\S+|origin-\S+|auto|cover|contain|repeat(?:-[xy]|-round|-space)?|no-repeat|center|top|bottom|left|right|(?:left|right)-(?:top|bottom)|gradient-to-\S+|linear-\S+|radial-\S+|conic-\S+|opacity-\S+|blend-\S+|none|\[(?!var\(--rate-brand)(?:url|linear-gradient|radial-gradient|conic-gradient|length|position|percentage|size):?[^\]]*\])!?$/;
const NON_COLOR_TEXT_UTILITY_RE =
  /^text-(?:(?:xs|sm|base|lg|[2-9]?xl)(?:\/(?:\d+(?:\.\d+)?|\[[^\]]+\]|none|tight|snug|normal|relaxed|loose))?|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|opacity-\S+|shadow-\S+|\[(?:clamp\(|calc\(|min\(|max\(|length:|var\(--(?:font|text)-|\d+(?:\.\d+)?(?:px|rem|em|%|vw|vh))[^\]]*\])!?$/;
const APPLY_DIRECTIVE_RE = /(?:^|;)\s*@apply\s+([^;]+)/gi;
const STRING_LITERAL_RE = /'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g;
const INLINE_STYLE_RE = /style=\{\{[^}]*\}\}/g;

type BgKind = 'none' | 'tint' | 'solid' | 'other';
type FgKind = 'none' | 'brand-fg' | 'other';

interface VariantState {
  bg: BgKind;
  fg: FgKind;
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === separator && bracketDepth === 0 && parenDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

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
  const byVariant = new Map<string, VariantState>();
  const ensureState = (variant: string): VariantState => {
    let state = byVariant.get(variant);
    if (!state) {
      state = { bg: 'none', fg: 'none' };
      byVariant.set(variant, state);
    }
    return state;
  };

  for (const rawToken of classList.split(/\s+/)) {
    const token = rawToken.trim();
    if (!token) continue;
    const { variant, utility } = splitVariantAndUtility(token);
    if (TINT_BRAND_BG_CLASS_RE.test(utility)) {
      ensureState(variant).bg = 'tint';
    } else if (SOLID_BRAND_BG_CLASS_RE.test(utility)) {
      ensureState(variant).bg = 'solid';
    } else if (
      utility.startsWith('bg-') &&
      !NON_COLOR_BG_UTILITY_RE.test(utility)
    ) {
      ensureState(variant).bg = 'other';
    } else if (BRAND_FG_CLASS_RE.test(utility)) {
      ensureState(variant).fg = 'brand-fg';
    } else if (
      utility.startsWith('text-') &&
      !NON_COLOR_TEXT_UTILITY_RE.test(utility)
    ) {
      ensureState(variant).fg = 'other';
    }
  }

  const base = byVariant.get('') ?? { bg: 'none', fg: 'none' };
  if (base.bg === 'tint' && base.fg === 'brand-fg') {
    return 'base';
  }

  for (const [variant, state] of byVariant.entries()) {
    if (!variant) continue;
    let effectiveBg: BgKind = base.bg;
    let effectiveFg: FgKind = base.fg;

    const segments = splitTopLevel(variant, ':');
    for (let len = 1; len < segments.length; len += 1) {
      const prefixState = byVariant.get(segments.slice(0, len).join(':'));
      if (!prefixState) continue;
      if (prefixState.bg !== 'none') effectiveBg = prefixState.bg;
      if (prefixState.fg !== 'none') effectiveFg = prefixState.fg;
    }

    if (state.bg !== 'none') effectiveBg = state.bg;
    if (state.fg !== 'none') effectiveFg = state.fg;

    if (effectiveBg === 'tint' && effectiveFg === 'brand-fg') {
      return variant;
    }
  }
  return null;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'of',
  'await',
  'yield',
  'else',
  'do',
]);

/**
 * String- and template-literal-aware JS/TS/TSX comment stripper that preserves
 * newline offsets so line numbers match the original source. Unclosed single/
 * double quotes reset at newlines so apostrophes in JSX text never swallow
 * following lines.
 */
function stripJsComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;
  let prevChar = '';
  const templateBraceStack: number[] = [];

  const scanQuotedString = (quote: "'" | '"') => {
    out.push(quote);
    i += 1;
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\' && i + 1 < len) {
        out.push(ch, source[i + 1]!);
        i += 2;
        continue;
      }
      out.push(ch);
      i += 1;
      if (ch === quote || ch === '\n') {
        break;
      }
    }
    canStartRegex = false;
    prevChar = quote;
  };

  const scanRegexLiteral = () => {
    out.push('/');
    i += 1;
    let inCharClass = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\' && i + 1 < len) {
        out.push(ch, source[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === '\n') {
        out.push(ch);
        i += 1;
        break;
      }
      if (ch === '[') inCharClass = true;
      else if (ch === ']') inCharClass = false;
      else if (ch === '/' && !inCharClass) {
        out.push(ch);
        i += 1;
        while (i < len && /[a-z]/i.test(source[i]!)) {
          out.push(source[i]!);
          i += 1;
        }
        break;
      }
      out.push(ch);
      i += 1;
    }
    canStartRegex = false;
    prevChar = '/';
  };

  const scanTemplateBody = () => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\' && i + 1 < len) {
        out.push(ch, source[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === '`') {
        out.push(ch);
        i += 1;
        canStartRegex = false;
        prevChar = '`';
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out.push('$', '{');
        i += 2;
        templateBraceStack.push(0);
        canStartRegex = true;
        prevChar = '{';
        return;
      }
      out.push(ch);
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "'" || ch === '"') {
      scanQuotedString(ch);
      continue;
    }

    if (ch === '`') {
      out.push(ch);
      i += 1;
      scanTemplateBody();
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          break;
        }
        if (source[i] === '\n') {
          out.push('\n');
        }
        i += 1;
      }
      continue;
    }

    if (ch === '/' && canStartRegex && prevChar !== '<') {
      scanRegexLiteral();
      continue;
    }

    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]! += 1;
    } else if (ch === '}' && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1]!;
      if (top === 0) {
        templateBraceStack.pop();
        out.push(ch);
        i += 1;
        scanTemplateBody();
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = top - 1;
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[a-zA-Z0-9_$]/.test(source[end]!)) {
        end += 1;
      }
      const word = source.slice(i, end);
      out.push(word);
      i = end;
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      prevChar = word[word.length - 1]!;
      continue;
    }

    out.push(ch);
    i += 1;
    if (!/\s/.test(ch)) {
      canStartRegex = '([,{;=!&|?:+-*%~^<>'.includes(ch);
      prevChar = ch;
    }
  }

  return out.join('');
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

function normalizeHoverBaseSelector(selector: string): string {
  return selector
    .replace(/\s*>\s*&/g, '')
    .replace(/&/g, '')
    .replace(/:(?:hover|focus(?:-visible|-within)?|active|visited)\b/gi, '')
    .replace(/:not\([^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveCompoundState<T extends string>(
  map: Map<string, T>,
  normalizedBase: string
): T | undefined {
  const exact = map.get(normalizedBase);
  if (exact !== undefined) return exact;
  const segments = normalizedBase.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  const rightmost = segments[segments.length - 1];
  if (!rightmost) return undefined;
  const exactRightmost = map.get(rightmost);
  if (exactRightmost !== undefined) return exactRightmost;
  const classTokens = rightmost.match(/\.[a-zA-Z0-9_-]+/g);
  if (!classTokens) return undefined;
  let resolved: T | undefined;
  for (const token of classTokens) {
    const state = map.get(token);
    if (state !== undefined) resolved = state;
  }
  return resolved;
}

function findBrandBrightnessHoverViolations(
  source: string,
  fileLabel: string
): ContrastViolation[] {
  const blocks = parseStyleBlocks(source);
  const violations: ContrastViolation[] = [];
  const bgStateByBase = new Map<string, 'solid' | 'other'>();
  const fgStateByBase = new Map<string, 'white' | 'other'>();

  for (const block of blocks) {
    if (!block.selector || block.selector.startsWith('@')) continue;
    const decls = block.declarations;
    const hasSolidBrandBg = SOLID_BRAND_BG_VAR_RE.test(decls);
    const hasAnyBg = ANY_BG_DECL_RE.test(decls);
    const hasWhiteFg = WHITE_OR_BRAND_FG_VAR_RE.test(decls);
    const hasAnyFg = ANY_COLOR_DECL_RE.test(decls);

    const selectors = splitTopLevel(block.selector, ',')
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sel of selectors) {
      if (HOVER_FOCUS_PSEUDO_RE.test(sel)) continue;
      const base = normalizeHoverBaseSelector(sel);
      if (!base) continue;
      if (hasSolidBrandBg) {
        bgStateByBase.set(base, 'solid');
      } else if (hasAnyBg) {
        bgStateByBase.set(base, 'other');
      }
      if (hasWhiteFg) {
        fgStateByBase.set(base, 'white');
      } else if (hasAnyFg) {
        fgStateByBase.set(base, 'other');
      }
    }
  }

  for (const block of blocks) {
    if (!block.selector || block.selector.startsWith('@')) continue;
    const decls = block.declarations;
    const brightenedValues: string[] = [];
    for (const filterDecl of decls.matchAll(FILTER_DECL_RE)) {
      const value = filterDecl[1] ?? '';
      for (const match of value.matchAll(BRIGHTNESS_FN_RE)) {
        const raw = match[1];
        if (!raw) continue;
        const numeric = Number.parseFloat(raw);
        const factor = match[2] === '%' ? numeric / 100 : numeric;
        if (factor > 1) {
          brightenedValues.push(`${raw}${match[2] ?? ''}`);
        }
      }
    }
    if (brightenedValues.length === 0) continue;

    const hasSolidBrandBg = SOLID_BRAND_BG_VAR_RE.test(decls);
    const hasAnyBg = ANY_BG_DECL_RE.test(decls);
    const hasWhiteFg = WHITE_OR_BRAND_FG_VAR_RE.test(decls);
    const hasAnyFg = ANY_COLOR_DECL_RE.test(decls);

    const selectors = splitTopLevel(block.selector, ',')
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sel of selectors) {
      if (!HOVER_FOCUS_PSEUDO_RE.test(sel)) continue;
      const base = normalizeHoverBaseSelector(sel);
      const effectiveBg = hasSolidBrandBg
        ? 'solid'
        : hasAnyBg
          ? 'other'
          : resolveCompoundState(bgStateByBase, base);
      const effectiveFg = hasWhiteFg
        ? 'white'
        : hasAnyFg
          ? 'other'
          : resolveCompoundState(fgStateByBase, base);

      if (effectiveBg === 'solid' && effectiveFg === 'white') {
        violations.push({
          location: `${fileLabel}:${block.line}`,
          selector: sel,
          reason: `filter: brightness(${brightenedValues.join(', ')}) lightens solid --rate-brand with white text on hover/focus; use var(--rate-brand-hover)`,
        });
      }
    }
  }

  return violations;
}

function findTsxBrandContrastViolations(
  source: string,
  fileLabel: string
): ContrastViolation[] {
  const violations: ContrastViolation[] = [];
  const cleaned = stripJsComments(source);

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

describe('Brand token contrast guard (DOS/Rate#5655, #7128)', () => {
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
      <button className="bg-brand-bg text-brand-fg text-[clamp(1.5rem,3vw,2rem)]" />
      <button className="bg-brand-bg text-brand-fg text-sm/6" />
      <button className="bg-brand-bg text-brand-fg text-[calc(1rem+2px)]" />
    `;
    assert.equal(
      findTsxBrandContrastViolations(unsafeTsx, 'bad.tsx').length,
      5
    );

    // Cross-variant inheritance fixtures (DOS/Rate#7128)
    const crossVariantUnsafeTsx = `
      <button className="bg-brand-bg text-ink-primary hover:text-brand-fg" />
      <button className="bg-brand text-brand-fg hover:bg-brand-bg" />
      <button className="bg-brand-bg text-ink-primary sm:hover:text-brand-fg" />
      <button className="bg-brand-bg hover:text-brand-fg focus:bg-brand" />
    `;
    assert.equal(
      findTsxBrandContrastViolations(crossVariantUnsafeTsx, 'cross-bad.tsx')
        .length,
      4
    );

    const crossVariantSafeTsx = `
      <button className="bg-brand-bg text-ink-primary hover:bg-brand-hover hover:text-brand-fg" />
      <button className="bg-brand text-brand-fg hover:bg-brand-bg hover:text-ink-primary" />
      <button className="bg-brand-bg text-ink-primary sm:bg-brand sm:hover:text-brand-fg" />
      <button className="bg-brand-bg text-ink-primary hover:bg-slate-900 hover:text-brand-fg" />
    `;
    assert.equal(
      findTsxBrandContrastViolations(crossVariantSafeTsx, 'cross-safe.tsx')
        .length,
      0
    );

    // String-aware comment stripping fixtures (DOS/Rate#7128)
    const commentTrapTsx = `
      const glob = '/api/*';
      const unsafeAfterGlob = 'bg-brand-bg text-brand-fg';
      const closingGlob = '*/';
      const protoLess = '//cdn.example.com'; const unsafeSameLine = 'bg-brand-bg text-brand-fg';
      const tpl = \`/api/* \${/* ignored */ 'ok'} // still template\`; const unsafeAfterTpl = 'bg-brand-bg text-brand-fg';
      const re = /\\/\\*|\\/\\//; const unsafeAfterRegex = 'bg-brand-bg text-brand-fg';
      const jsx = <div>Don't break</div>;
      const unsafeAfterApostrophe = 'bg-brand-bg text-brand-fg';
      // const ignoredLineComment = 'bg-brand-bg text-brand-fg';
      /* const ignoredBlockComment = 'bg-brand-bg text-brand-fg'; */
    `;
    const commentTrapHits = findTsxBrandContrastViolations(
      commentTrapTsx,
      'comments.tsx'
    );
    assert.equal(commentTrapHits.length, 5, JSON.stringify(commentTrapHits));

    // filter: brightness(>1) hover/focus fixtures (DOS/Rate#7128)
    const unsafeBrightnessCss = `
      .primaryBtn {
        background: var(--rate-brand, #d83030);
        color: var(--rate-brand-fg, #ffffff);
      }
      .primaryBtn:hover,
      .primaryBtn:focus {
        filter: brightness(1.06);
      }
      .whiteHexBtn {
        background: var(--rate-brand, #ff2e29);
        color: #ffffff;
      }
      .whiteHexBtn:hover:not(:disabled) {
        background: var(--rate-brand, #ff2e29);
        filter: brightness(106%);
      }
      .nestedPrimary {
        background: var(--rate-brand);
        color: #fff;
        &:hover {
          filter: contrast(1) brightness(1.08);
        }
      }
      .btn {
        background: var(--rate-bg-elevated);
        color: var(--rate-fg-primary);
      }
      .card:hover .primaryBtn {
        filter: brightness(1.06);
      }
      .btn.primaryBtn:hover {
        filter: brightness(1.06);
      }
      .safeDarken {
        background: var(--rate-brand);
        color: var(--rate-brand-fg);
      }
      .safeDarken:hover {
        filter: brightness(0.92);
      }
      .safeHoverToken {
        background: var(--rate-brand);
        color: var(--rate-brand-fg);
      }
      .safeHoverToken:hover,
      .safeHoverToken:focus {
        background: var(--rate-brand-hover);
      }
      .safeNonBrand {
        background: var(--rate-bg-elevated);
        color: var(--rate-fg-primary);
      }
      .safeNonBrand:hover {
        filter: brightness(1.06);
      }
      .safeBackdrop {
        background: var(--rate-brand);
        color: #ffffff;
      }
      .safeBackdrop:hover {
        backdrop-filter: brightness(1.1);
      }
      .safeBgOverride {
        background: var(--rate-brand);
        color: #ffffff;
      }
      .safeBgOverride:hover {
        background: var(--rate-bg-elevated);
        filter: brightness(1.06);
      }
    `;
    const brightnessHits = findBrandBrightnessHoverViolations(
      unsafeBrightnessCss,
      'brightness.css'
    );
    assert.equal(brightnessHits.length, 6, JSON.stringify(brightnessHits));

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
      .unsafeInheritedApply {
        @apply bg-brand-bg text-ink-primary hover:text-brand-fg;
      }
    `;
    assert.equal(
      findCssBrandContrastViolations(applyFixture, 'apply.css').length,
      3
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

  it('has no CSS/SCSS hover/focus rule applying filter: brightness(>1) to --rate-brand white-text controls', () => {
    const files = collectFiles(webSrcDir, /\.(?:css|scss)$/);
    assert.ok(files.length > 0, 'Expected stylesheets under apps/web/src');

    const violations: ContrastViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      violations.push(
        ...findBrandBrightnessHoverViolations(source, relative(webSrcDir, file))
      );
    }

    assert.deepEqual(
      violations,
      [],
      `Found filter: brightness(>1) hover/focus rules on solid --rate-brand white-text controls:\n${violations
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
