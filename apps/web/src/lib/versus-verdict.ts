import { isRecordAutomatedBenchmarkOnly } from './expert-citations';
import { toFormatLocale, type FormatLocale } from './locale-format';
import {
  displayedScore5,
  formatExpertStarsText,
  formatStarsText,
} from './rating-display';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_TEXT_LEN = 512;
const MAX_LOCALE_LEN = 32;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : null;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeText(value: unknown, maxLen = MAX_TEXT_LEN): string {
  if (typeof value !== 'string') return '';
  return truncateUtf16Safe(value.replace(LONE_SURROGATE_RE, ''), maxLen);
}

function sanitizeNullableText(
  value: unknown,
  maxLen = MAX_TEXT_LEN
): string | null {
  if (typeof value !== 'string') return null;
  return truncateUtf16Safe(value.replace(LONE_SURROGATE_RE, ''), maxLen);
}

function sanitizeLocale(locale: unknown): string | null | undefined {
  if (typeof locale !== 'string') return undefined;
  if (locale.length > MAX_LOCALE_LEN || HAS_LONE_SURROGATE_RE.test(locale)) {
    return undefined;
  }
  return locale;
}

function expertSuffixLabelFor(
  locale: FormatLocale,
  isAutomatedBenchmark = false
): string {
  if (isAutomatedBenchmark) {
    switch (locale) {
      case 'en':
        return 'Automated benchmark score';
      case 'cs':
        return 'Automatické benchmarkové skóre';
      default:
        return 'Điểm benchmark tự động';
    }
  }
  switch (locale) {
    case 'en':
      return 'Expert';
    case 'cs':
      return 'Experti';
    default:
      return 'Chuyên gia';
  }
}

/**
 * Whether two 1v1 scores are level as the page shows them (DOS/Rate#1209):
 * at one decimal, like the comparison matrix and every rating on the site
 * (DOS/Rate#1470). 5.0 vs 5.0 is a tie, not a lead for either model.
 */
export function isVersusScoreTie(scoreA: number, scoreB: number): boolean {
  const a = sanitizeFiniteNumber(scoreA);
  const b = sanitizeFiniteNumber(scoreB);
  if (a === null || b === null) return false;
  return displayedScore5(a) === displayedScore5(b);
}

export interface VersusVerdictInput {
  tie: boolean;
  /** The leader's score under the weights in use (either side on a tie). */
  score: number;
  winnerName: string;
  winnerExpertScore10?: number | null;
  winnerIsAutomatedBenchmark?: boolean;
  /** The weights' name, or null for the default weights. */
  weightsLabel: string | null;
}

export type VersusVerdictCopy =
  | {
      key: 'versusAutoVerdictNoScore';
      values: Record<string, never>;
      weightsLabel: string | null;
    }
  | {
      key: 'versusAutoVerdictTie';
      values: { score: string };
      weightsLabel: string | null;
    }
  | {
      key: 'versusAutoVerdict';
      values: { winner: string; score: string; expertSuffix: string };
      weightsLabel: string | null;
    };

/**
 * The automatic 1v1 verdict for the scoreboard's current result, so it
 * names the same leader, or the same tie, as the banner, and says which
 * weights it uses when they are not the default ones (DOS/Rate#1235).
 */
export function versusVerdictCopy(
  input: VersusVerdictInput,
  locale?: string | null
): VersusVerdictCopy {
  const safeLocale = sanitizeLocale(locale);
  if (!isPlainRecord(input)) {
    return {
      key: 'versusAutoVerdictNoScore',
      values: {},
      weightsLabel: null,
    };
  }
  const tie = safeOwnProp(input, 'tie') === true;
  const scoreNum = sanitizeFiniteNumber(safeOwnProp(input, 'score')) ?? 0;
  const weightsLabel = sanitizeNullableText(safeOwnProp(input, 'weightsLabel'));

  // Level because neither model has a score yet: say so, as the stars do,
  // instead of a "0.0" tie (DOS/Rate#1545).
  if (tie && !(scoreNum > 0)) {
    return {
      key: 'versusAutoVerdictNoScore',
      values: {},
      weightsLabel,
    };
  }
  const score = formatStarsText(scoreNum, safeLocale);
  if (tie) {
    return {
      key: 'versusAutoVerdictTie',
      values: { score },
      weightsLabel,
    };
  }
  const winner = sanitizeText(safeOwnProp(input, 'winnerName'));
  const winnerExpertScore10 = sanitizeFiniteNumber(
    safeOwnProp(input, 'winnerExpertScore10')
  );
  const winnerIsAutomatedBenchmark =
    safeOwnProp(input, 'winnerIsAutomatedBenchmark') === true;
  const expertStars =
    winnerExpertScore10 !== null
      ? formatExpertStarsText(winnerExpertScore10, safeLocale)
      : null;
  return {
    key: 'versusAutoVerdict',
    values: {
      winner,
      score,
      expertSuffix:
        expertStars != null
          ? ` (${expertSuffixLabelFor(toFormatLocale(safeLocale), winnerIsAutomatedBenchmark)} ${expertStars})`
          : '',
    },
    weightsLabel,
  };
}

function resolveWeightsLabel(labels: unknown, persona: string): string | null {
  if (persona === 'default') return null;
  const direct = persona ? safeOwnProp(labels, persona) : undefined;
  const fallback = safeOwnProp(labels, 'custom');
  return sanitizeNullableText(direct) ?? sanitizeNullableText(fallback);
}

/**
 * `versusVerdictCopy` for a scoreboard result: the leader's score under the
 * weights in use, and the weights' label unless they are the default ones
 * (a persona without its own label reads as custom weights).
 */
export function versusVerdictFor(
  result: {
    tie: boolean;
    finalA: number;
    finalB: number;
    winner: {
      slug: string;
      name: string;
      expertScore10?: number | null;
      expertScoreOrigin?: string | null;
      product?: unknown;
    };
  },
  slugA: string,
  persona: string,
  labels: Partial<Record<string, string>> & { custom: string },
  locale?: string | null
): VersusVerdictCopy {
  const safeLocale = sanitizeLocale(locale);
  const safePersona = sanitizeText(persona);
  const weightsLabel = resolveWeightsLabel(labels, safePersona);

  if (!isPlainRecord(result)) {
    return {
      key: 'versusAutoVerdictNoScore',
      values: {},
      weightsLabel,
    };
  }

  const tie = safeOwnProp(result, 'tie') === true;
  const finalA = sanitizeFiniteNumber(safeOwnProp(result, 'finalA')) ?? 0;
  const finalB = sanitizeFiniteNumber(safeOwnProp(result, 'finalB')) ?? 0;
  const winner = safeOwnProp(result, 'winner');
  const winnerSlug = sanitizeText(safeOwnProp(winner, 'slug'));
  const winnerName = sanitizeText(safeOwnProp(winner, 'name'));
  const winnerExpertScore10 = sanitizeFiniteNumber(
    safeOwnProp(winner, 'expertScore10')
  );
  const winnerIsAutomatedBenchmark =
    safeOwnProp(winner, 'expertScoreOrigin') === 'automated_benchmark' ||
    isRecordAutomatedBenchmarkOnly(winner) ||
    isRecordAutomatedBenchmarkOnly(safeOwnProp(winner, 'product'));
  const safeSlugA = sanitizeText(slugA);

  return versusVerdictCopy(
    {
      tie,
      score: tie || winnerSlug === safeSlugA ? finalA : finalB,
      winnerName,
      winnerExpertScore10,
      winnerIsAutomatedBenchmark,
      weightsLabel,
    },
    safeLocale
  );
}

export type VersusPersonaLeadCopy =
  | {
      key: 'versusPersonaLead';
      values: { weights: string; winner: string; score: string };
    }
  | { key: 'versusPersonaTie'; values: { weights: string; score: string } };

/**
 * The lead under a picked preset or custom weights (DOS/Rate#1647), shown
 * apart from the verdict: the final winner stays the one by the overall
 * stars. Null with the default weights or when neither side has a score.
 */
export function versusPersonaLeadCopy(
  result: {
    tie: boolean;
    finalA: number;
    finalB: number;
    winner: { slug: string; name: string };
  } | null,
  slugA: string,
  persona: string,
  labels: Partial<Record<string, string>> & { custom: string },
  locale?: string | null
): VersusPersonaLeadCopy | null {
  const safePersona = sanitizeText(persona);
  if (!isPlainRecord(result) || safePersona === 'default') return null;

  const tie = safeOwnProp(result, 'tie') === true;
  const finalA = sanitizeFiniteNumber(safeOwnProp(result, 'finalA')) ?? 0;
  const finalB = sanitizeFiniteNumber(safeOwnProp(result, 'finalB')) ?? 0;
  const winner = safeOwnProp(result, 'winner');
  const winnerSlug = sanitizeText(safeOwnProp(winner, 'slug'));
  const winnerName = sanitizeText(safeOwnProp(winner, 'name'));
  const safeSlugA = sanitizeText(slugA);

  const lead = tie || winnerSlug === safeSlugA ? finalA : finalB;
  if (!(lead > 0)) return null;

  const weights = resolveWeightsLabel(labels, safePersona) ?? '';
  const score = formatStarsText(lead, sanitizeLocale(locale));
  return tie
    ? { key: 'versusPersonaTie', values: { weights, score } }
    : {
        key: 'versusPersonaLead',
        values: { weights, winner: winnerName, score },
      };
}
