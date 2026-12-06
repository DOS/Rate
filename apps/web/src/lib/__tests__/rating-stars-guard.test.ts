import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { computeProductValueMetrics } from '../../components/leaderboard/ProductValueCalculator';
import { formatStarsText } from '../rating-display';

// DOS/Rate#2188: every rating Rate shows users is stars on a 5-star scale,
// never a bare number like "6.2" or "6.2/10" (AGENTS.md 0.8). 10-point values
// live only in stored data and the public API. This guard scans the source of
// every user-facing surface (web, extension, importer emails) and every message
// catalog, and fails when one prints a rating on the 10-point scale. It is
// checked against deliberately broken fixtures so it cannot go silent.

/** Identifiers that hold a rating on the stored 0-10 scale. */
const SCORE10_IDENT =
  '[\\w.?]*(?:[Ss]core10|[Rr]ating10|[Ss]core_10|[Rr]ating_10)';

/** Number formatters that print what they are given. */
const PRINT_FORMATTER =
  '(?:formatDecimal|formatScoreFixed|formatRatingValue|formatNumber|localizeDecimalPoints|formatPlainNumber)';

const CODE_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    // `${score}/10`, `{score}/10`, `{score} / 10` in a template or JSX text.
    name: 'a "/10" denominator after an interpolation',
    pattern: /\}\s*\/\s*10(?:\.0)?(?![\d.]|\s*[*+\-/)])/,
  },
  {
    // "6.2/10" written in a string, a template or JSX text: a number of its
    // own, not part of a model code (AC0650/10) or a date (31/10/2026).
    name: 'a literal "x/10" rating',
    pattern: /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])/,
  },
  {
    // A bare "/10" denominator in JSX text right after a tag.
    name: 'a "/10" denominator in JSX text',
    pattern: /<\/?[\w.]+[^<>]*>[^<>{}\n]*\s\/\s?10(?![\w/.,-])/,
  },
  {
    // t('x', { score: formatRatingValue(...) }): a bare number in text where a
    // rating or a gap between ratings belongs (a message that already holds the
    // star, like valAuthenticReviews, takes `rating`) (DOS/Rate#2194). Use
    // formatStarsText (`★ 4.8`).
    name: 'a bare rating passed into message text',
    pattern: /\b(?:score|delta):\s*formatRatingValue\(/,
  },
  {
    // formatDecimal(battle.scoreDelta5, ...), formatDecimal(x.leadScore5, ...):
    // a 0-5 rating or gap printed as a bare number (DOS/Rate#2194).
    name: 'a 0-5 rating or gap passed to a number formatter',
    // formatScoreFixed is the data formatter of CSV cells (headers say /5.0).
    pattern: new RegExp(
      `(?:formatDecimal|formatRatingValue)\\(\\s*[\\w.?]*(?:[Dd]elta\\d*|[Ss]core5|[Rr]ating5)\\b`
    ),
  },
  {
    // A Greek letter in a shown string (Δ): it alone makes a page download the
    // Inter Greek font (19 KB). Write the gap as `+★ 0.3`.
    name: 'a Greek letter in a string',
    pattern: /['"`][^'"`\n]*[\u0370-\u03ff][^'"`\n]*['"`]/,
  },
  {
    name: 'an "out of 10" phrase',
    pattern: /\bout of 10\b/i,
  },
  {
    // formatDecimal(entry.expertScore10, ...), formatScoreFixed(safeScore10).
    name: 'a 0-10 score passed to a number formatter',
    pattern: new RegExp(`${PRINT_FORMATTER}\\(\\s*${SCORE10_IDENT}\\b`),
  },
  {
    // expertScore10.toFixed(1)
    name: 'a 0-10 score printed with toFixed',
    pattern: new RegExp(`${SCORE10_IDENT}\\s*\\)?\\.toFixed\\(`),
  },
  {
    // `${expertScore10}` or {expertScore10} as JSX text (not `score10={x}`).
    name: 'a 0-10 score interpolated as text',
    pattern: new RegExp(`(?:\\$\\{|(?<![=\\w])\\{)\\s*${SCORE10_IDENT}\\s*\\}`),
  },
  {
    // "${score} / 5 stars" / "/ 5 sao" / "/ 5 hvězd" (DOS/Rate#3013):
    // ratings show a star beside the number (`★ 3.2` or inline SVG star in OG cards).
    name: 'a worded "/ 5 stars" rating instead of a star beside the number',
    pattern: /\/\s*5\s+(?:stars?|sao|hvězd)\b/i,
  },
];

/** Strings that name the 10-point scale in a message catalog. */
const TEXT_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'a "/10" denominator', pattern: /\/\s?10(?![\d])/ },
  { name: '"out of 10"', pattern: /\bout of 10\b/i },
  { name: '"thang 10"', pattern: /\bthang (?:điểm )?10\b/i },
  { name: '"10-point"', pattern: /\b10[- ]point\b/i },
  { name: '"10bodový"', pattern: /\b10bod/i },
  { name: '"10 điểm"', pattern: /\b10 điểm\b/i },
  {
    // A price per point ("₫ / điểm", "₫ / pt"): a price is per star.
    name: 'a price per point',
    pattern:
      /[₫đ]\s*\/\s*(?:\d[.,]?\d*\s*)?(?:điểm|pts?|points?|bod|b\.)(?![\p{L}])/iu,
  },
  {
    // "{delta} điểm", "{score} pts", "Rozdíl {delta} bodu": a gap or score in
    // points. A rating is `★ 4.8` (the placeholder carries the star).
    name: 'a {delta}/{score} placeholder in points',
    pattern:
      /\{(?:delta|score|rating)\}\s?(?:điểm|pts?|points?|bodu?|bodů|b\.)(?![\p{L}])|(?:điểm|pts?|points?)\s?\{(?:delta|score)\}/iu,
  },
];

/** One string or single-line template literal. */
const STRING_LITERAL =
  /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\\n]|\\.)*`/g;
/** "/10" standing on its own (Expert /10), not a model code or a date. */
const BARE_DENOMINATOR = /(?:^|\s)\/\s?10(?:\.0)?(?![\w/.,-])/;

export function findCodeViolations(source: string): string[] {
  const found: string[] = [];
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    // Comments may name the stored scale ("kept 0-10"); they are not shown.
    if (/^(?:\/\/|\/\*|\*)/.test(trimmed)) return;
    const code = line.replace(/\s\/\/.*$/, '');
    // A bare "/10" denominator inside a string or template literal.
    for (const literal of code.match(STRING_LITERAL) ?? []) {
      if (BARE_DENOMINATOR.test(literal.slice(1, -1))) {
        found.push(
          `line ${index + 1}: a literal "/10" denominator: ${trimmed.slice(0, 120)}`
        );
      }
    }
    for (const rule of CODE_RULES) {
      if (rule.pattern.test(code)) {
        found.push(`line ${index + 1}: ${rule.name}: ${trimmed.slice(0, 120)}`);
      }
    }
  });
  return found;
}

export function findTextViolations(text: string): string[] {
  return TEXT_RULES.filter((rule) => rule.pattern.test(text)).map(
    (rule) => rule.name
  );
}

// --- The guard catches deliberately broken fixtures ------------------------

const brokenCode: ReadonlyArray<string> = [
  'return <span>{expertScore10}/10</span>;',
  'const label = `${score}/10`;',
  'const label = `${formatDecimal(entry.expertScore10, locale, 1)} / 10`;',
  "const text = '6.2/10';",
  'row.push(formatScoreFixed(safeExpertScore10, 1));',
  'const text = expertRating_10.toFixed(1);',
  'return <b>{masterExpertRating10}</b>;',
  'const t = `Expert ${expertScore10}`;',
  'const t = "Score: 8 out of 10";',
  "return t('versusAutoVerdict', { score: formatRatingValue(s, locale) });",
  'delta: formatRatingValue(gap, locale, 2),',
  'delta: formatDecimal(battle.scoreDelta5, locale, 1),',
  'return `Δ ${formatDecimal(delta5, locale, scoreDigits)}`;',
  'return `Δ ${formatStarsText(delta, locale)}`;',
  'const s = formatDecimal(customWinner.leadScore5, locale, 2);',
  "const t = 'Expert /10';",
  'return <small>Expert score /10</small>;',
  'const t = `Điểm 8,4 / 10`;',
  'const t = `${score} / 5 stars (Bayes)`;',
  'const t = `Chuyên gia ${score} / 5 sao`;',
  'const t = `Experti ${score} / 5 hvězd`;',
];
for (const sample of brokenCode) {
  assert.notEqual(
    findCodeViolations(sample).length,
    0,
    `guard missed a broken fixture: ${sample}`
  );
}

const brokenText: ReadonlyArray<string> = [
  'Expert score (/10)',
  'Điểm chuyên gia 6.2/10',
  'Price per point on a 10-point scale',
  'Giá trên mỗi điểm (VND / 1.0 điểm thang 10)',
  'Cena za bod na 10bodové škále',
  'Rated 8 out of 10',
  'Chênh {delta} điểm',
  '({cost} ₫ / điểm JReviews)',
  '{cost} ₫ / 1.0 pt',
  '{delta} pts apart',
  'Rozdíl {delta} bodu',
  'Chênh lệch +{delta} điểm sao tổng',
];
for (const sample of brokenText) {
  assert.notEqual(
    findTextViolations(sample).length,
    0,
    `guard missed a broken catalog string: ${sample}`
  );
}

// ...and stays quiet on the star forms and on arithmetic that is not shown.
const cleanCode: ReadonlyArray<string> = [
  '<ExpertStarRating score10={entry.expertScore10} size="sm" />',
  'const stars = expertScore10ToStars5(entry.expertScore10);',
  "const text = formatExpertStarsText(expertScore10, locale) ?? '';",
  'const rounded = Math.round(value * 10) / 10;',
  'const pct = Math.round((a / b) * 1000) / 10;',
  'const safe = roundScore(rawScore10, 2);',
  'const label = `${score} / 5.0`;',
  'const label = `${score}/100`;',
  '// stored as 6.2/10, shown as stars',
  'expert_rating_10: resolveExpertRating10(product),',
  "model: 'AC0650/10',",
  'return `+${formatStarsText(delta, locale, scoreDigits)}`;',
  'const key = formatDecimal(price, locale, 1);',
  "return t('versusAutoVerdict', { score: formatStarsText(s, locale) });",
  "chip: 'Apple M4 (9-core CPU / 10-core GPU)',",
  'const scaled = n > 10 ? n / 10 : n;',
  "const x = a ? 'yes' : Math.round(v) / 10;",
  "const date = 'Updated 31/10/2026';",
];
for (const sample of cleanCode) {
  assert.deepEqual(
    findCodeViolations(sample),
    [],
    `guard flagged clean code: ${sample}`
  );
}
for (const sample of [
  'Expert score (stars, /5.0)',
  'Trust: {score}/100',
  '★ {rating} / 5.0',
  'Giá trên mỗi sao (VND / 1.0 sao)',
  'Chênh {delta}',
  '({cost} ₫ / sao JReviews)',
  '{cost} ₫ / 1.0 sao',
  '{delta} apart',
  'Hơn {delta} ở sao tổng',
  'Under {preset}: {winner} leads ({score}, {delta} ahead)',
  'Điểm tin cậy: {score}/100',
]) {
  assert.deepEqual(
    findTextViolations(sample),
    [],
    `guard flagged a clean catalog string: ${sample}`
  );
}

// --- The repository itself is clean ---------------------------------------

const repoRoot = join(__dirname, '..', '..', '..', '..', '..');

function walk(dir: string, extensions: readonly string[], out: string[]) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (
      name === '__tests__' ||
      name === 'node_modules' ||
      name === '.next' ||
      name === 'dist'
    ) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, extensions, out);
    else if (
      extensions.some((ext) => path.endsWith(ext)) &&
      !/\.(?:test|spec)\./.test(name) &&
      !name.startsWith('test-')
    ) {
      out.push(path);
    }
  }
}

const codeFiles: string[] = [];
for (const dir of ['apps/web/src', 'apps/extension/src', 'apps/importer/src']) {
  walk(join(repoRoot, dir), ['.ts', '.tsx', '.mjs'], codeFiles);
}
assert.ok(codeFiles.length > 200, 'the guard scans the surface source files');

const violations: string[] = [];
for (const file of codeFiles) {
  for (const problem of findCodeViolations(readFileSync(file, 'utf8'))) {
    violations.push(`${relative(repoRoot, file)}: ${problem}`);
  }
}
assert.deepEqual(
  violations,
  [],
  `a rating is shown on the 10-point scale (use ExpertStarRating, expertScore10ToStars5 or formatExpertStarsText):\n${violations.join('\n')}`
);

function collectStrings(node: unknown, path: string, out: [string, string][]) {
  if (typeof node === 'string') out.push([path, node]);
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      collectStrings(value, path ? `${path}.${key}` : key, out);
    }
  }
}

const catalogs = [
  'apps/web/locales/vi.json',
  'apps/web/locales/en.json',
  'apps/web/locales/cs.json',
  'apps/extension/src/_locales/vi/messages.json',
  'apps/extension/src/_locales/en/messages.json',
  'apps/extension/src/_locales/cs/messages.json',
];
const textViolations: string[] = [];
let stringCount = 0;
for (const catalog of catalogs) {
  const file = join(repoRoot, catalog);
  if (!existsSync(file)) continue;
  const strings: [string, string][] = [];
  collectStrings(JSON.parse(readFileSync(file, 'utf8')), '', strings);
  stringCount += strings.length;
  for (const [path, text] of strings) {
    for (const problem of findTextViolations(text)) {
      textViolations.push(`${catalog} ${path}: ${problem}`);
    }
  }
}
assert.ok(stringCount > 1000, 'the guard scans the message catalogs');
assert.deepEqual(
  textViolations,
  [],
  `a message names the 10-point scale to users:\n${textViolations.join('\n')}`
);

// --- The value calculator prices a star, not a point of the 0-10 value ----

const metrics = computeProductValueMetrics({
  brand: 'Samsung',
  categorySlug: 'smartphones',
  minPriceVnd: 10_000_000,
  maxPriceVnd: 11_000_000,
  userScore5: 4,
  expertScore10: 8,
  months: 24,
  includeResale: false,
});
assert.equal(metrics.combined10, 8);
// 4 stars (user) and 4 stars (expert, 8 / 2): 10 000 000 / 4 stars.
assert.equal(metrics.costPerStar, 2_500_000);
assert.equal(
  computeProductValueMetrics({
    brand: 'Samsung',
    categorySlug: 'smartphones',
    minPriceVnd: 10_000_000,
    maxPriceVnd: 10_000_000,
    userScore5: 0,
    expertScore10: null,
    months: 24,
    includeResale: false,
  }).costPerStar,
  0
);

// Text-only ratings and gaps read `★ 4.8` (`★ 4,8` on vi and cs) (DOS/Rate#2194, #2413).
assert.equal(formatStarsText(4.8, 'vi'), '★ 4,8');
assert.equal(formatStarsText(0.1, 'en'), '★ 0.1');
assert.equal(formatStarsText(4.35, 'cs', 2), '★ 4,35');

console.warn('rating-stars-guard.test.ts passed');
