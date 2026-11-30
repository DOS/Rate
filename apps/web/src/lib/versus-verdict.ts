import { toFormatLocale, type FormatLocale } from './locale-format';
import {
  displayedScore5,
  formatExpertStarsText,
  formatRatingValue,
} from './rating-display';

const EXPERT_SUFFIX_LABEL: Record<FormatLocale, string> = {
  vi: 'Chuyên gia',
  en: 'Expert',
  cs: 'Experti',
};

/**
 * Whether two 1v1 scores are level as the page shows them (DOS/Rate#1209):
 * at one decimal, like the comparison matrix and every rating on the site
 * (DOS/Rate#1470). 5.0 vs 5.0 is a tie, not a lead for either model.
 */
export function isVersusScoreTie(scoreA: number, scoreB: number): boolean {
  if (!Number.isFinite(scoreA) || !Number.isFinite(scoreB)) return false;
  return displayedScore5(scoreA) === displayedScore5(scoreB);
}

export interface VersusVerdictInput {
  tie: boolean;
  /** The leader's score under the weights in use (either side on a tie). */
  score: number;
  winnerName: string;
  winnerExpertScore10?: number | null;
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
  // Level because neither model has a score yet: say so, as the stars do,
  // instead of a "0.0" tie (DOS/Rate#1545).
  if (input.tie && !(input.score > 0)) {
    return {
      key: 'versusAutoVerdictNoScore',
      values: {},
      weightsLabel: input.weightsLabel,
    };
  }
  const score = formatRatingValue(input.score, locale);
  if (input.tie) {
    return {
      key: 'versusAutoVerdictTie',
      values: { score },
      weightsLabel: input.weightsLabel,
    };
  }
  return {
    key: 'versusAutoVerdict',
    values: {
      winner: input.winnerName,
      score,
      expertSuffix:
        formatExpertStarsText(input.winnerExpertScore10, locale) != null
          ? ` (${EXPERT_SUFFIX_LABEL[toFormatLocale(locale)]} ${formatExpertStarsText(input.winnerExpertScore10, locale)})`
          : '',
    },
    weightsLabel: input.weightsLabel,
  };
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
    winner: { slug: string; name: string; expertScore10?: number | null };
  },
  slugA: string,
  persona: string,
  labels: Partial<Record<string, string>> & { custom: string },
  locale?: string | null
): VersusVerdictCopy {
  return versusVerdictCopy(
    {
      tie: result.tie,
      score:
        result.tie || result.winner.slug === slugA
          ? result.finalA
          : result.finalB,
      winnerName: result.winner.name,
      winnerExpertScore10: result.winner.expertScore10,
      weightsLabel:
        persona === 'default' ? null : (labels[persona] ?? labels.custom),
    },
    locale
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
  if (!result || persona === 'default') return null;
  const lead =
    result.tie || result.winner.slug === slugA ? result.finalA : result.finalB;
  if (!(lead > 0)) return null;
  const weights = labels[persona] ?? labels.custom;
  const score = formatRatingValue(lead, locale);
  return result.tie
    ? { key: 'versusPersonaTie', values: { weights, score } }
    : {
        key: 'versusPersonaLead',
        values: { weights, winner: result.winner.name, score },
      };
}
