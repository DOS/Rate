import './versus-expert-badge.css';
import { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  getRatingCriteria,
  getRatingCriterionLabel,
  getRatingUseCasePresetLabel,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { CompareIcon } from './CompareIcon';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import {
  hasSubjectiveAutomatedBenchmarkCriteria,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
} from '@/lib/expert-citations';
import {
  CRITERION_RANK_WRITERS,
  sharedScoredCriteria,
} from '@/lib/leaderboard-engine';
import {
  availableCategoryUseCasePresets,
  extractCategoryCriteriaScores,
  resolveLocalizedPresetName,
  sharedCategoryCriteriaForPair,
} from '@/lib/use-case-weights';
import { versusVerdictFor } from '@/lib/versus-verdict';
import {
  PERSONA_WEIGHTS,
  computeVersusResult,
  versusAvailablePersonas,
  versusCategoryCriteriaHeadToHead,
  type PersonaPresetKey,
  type ScoredVersusItem,
  type VersusOverallScoreSource,
} from '@/lib/versus-score';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { formatPercent } from '@/lib/locale-format';
import { formatStarsText } from '@/lib/rating-display';

export interface VersusScoreboardSsrFacadeProps {
  readonly scoreA: ScoredVersusItem;
  readonly scoreB: ScoredVersusItem;
  readonly locale?: string;
}

/**
 * Pure Server Component SSR facade for `VersusInteractiveScoreboard`
 * (DOS/Rate#4019).
 *
 * Renders the exact default 1v1 scoreboard DOM, 5-star Buyer-before-Expert
 * ratings, preset chips, collapsed sliders toggle, criteria comparison rows,
 * export/swap triggers, and Deal Radar placeholder with CLS 0.000 without
 * bundling `VersusInteractiveScoreboard`, `UseCaseWeightBar`,
 * `use-case-weights`, `leaderboard-engine`, `csv-safe`, or `use-deal-radar`
 * into the initial `/compare/[versus]` client JavaScript.
 */
export default function VersusScoreboardSsrFacade({
  scoreA,
  scoreB,
  locale: localeProp,
}: VersusScoreboardSsrFacadeProps) {
  const catSlug = scoreA.categorySlug || 'smartphones';
  const t = useTranslations('compare');
  const tStars = useTranslations('starRating');
  const hookLocale = useLocale();
  const locale = localeProp || hookLocale;
  const useCaseLabelId = useId();
  const slidersPanelId = useId();

  const summaryScore = (score: number): string =>
    score > 0 ? formatStarsText(score, locale) : tStars('empty');

  const catScoresA = extractCategoryCriteriaScores(
    scoreA.product,
    catSlug,
    CRITERION_RANK_WRITERS,
    scoreA.rankCriteria
  );
  const catScoresB = extractCategoryCriteriaScores(
    scoreB.product,
    catSlug,
    CRITERION_RANK_WRITERS,
    scoreB.rankCriteria
  );
  const sharedCategoryCriteria = sharedCategoryCriteriaForPair(
    catSlug,
    catScoresA,
    catScoresB
  );

  const sharedCriteria = sharedScoredCriteria(
    scoreA.rankCriteria,
    scoreB.rankCriteria
  );
  const availablePersonas = versusAvailablePersonas(sharedCriteria);
  const availableCategoryPresets = availableCategoryUseCasePresets(
    catSlug,
    sharedCategoryCriteria
  );
  const canWeigh =
    availablePersonas.length > 0 && availableCategoryPresets.length > 0;

  const availableCriteriaForBar = canWeigh ? sharedCategoryCriteria : [];
  const barPresets = availableCategoryUseCasePresets(
    catSlug,
    availableCriteriaForBar
  );
  const availableSet = new Set(availableCriteriaForBar);
  const sliderCriteria = getRatingCriteria(catSlug).filter((c) =>
    availableSet.has(c.key)
  );
  const showWeightBar = barPresets.length > 0 && sliderCriteria.length > 0;

  const activePresetTitle = resolveLocalizedPresetName(
    catSlug,
    'default',
    locale,
    undefined,
    t('customWeightsActive')
  );

  const versus = computeVersusResult(
    scoreA,
    scoreB,
    'default',
    PERSONA_WEIGHTS.default
  );
  const overallResult = versus.overall;

  const isAutomatedSide = (sideItem: ScoredVersusItem): boolean =>
    sideItem.expertScoreOrigin === 'automated_benchmark' ||
    isRecordAutomatedBenchmarkOnly(sideItem.product);
  const isAutomatedA = isAutomatedSide(scoreA);
  const isAutomatedB = isAutomatedSide(scoreB);

  const expertSourceNote = (
    source: VersusOverallScoreSource | null,
    name: string,
    isAutomated: boolean
  ) =>
    source === 'expert_criteria'
      ? t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkNote'
            : 'overallSourceExpertNote',
          { name }
        )
      : undefined;

  const expertSourceBadge = (
    source: VersusOverallScoreSource | null,
    name: string,
    side: 'a' | 'b',
    isAutomated: boolean
  ) =>
    source === 'expert_criteria' ? (
      <span
        className="rate-score-badge-expert"
        title={t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkNote'
            : 'overallSourceExpertNote',
          { name }
        )}
        data-testid={`versus-overall-source-${side}`}
      >
        {t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkBadge'
            : 'overallSourceExpertBadge'
        )}
      </span>
    ) : null;

  const sourceSuffix = (
    source: VersusOverallScoreSource | null,
    isAutomated: boolean
  ) =>
    source === 'expert_criteria'
      ? ` (${t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkBadge'
            : 'overallSourceExpertBadge'
        )})`
      : null;

  const expertSourceNotes = [
    {
      side: 'a',
      note: expertSourceNote(overallResult.sourceA, scoreA.name, isAutomatedA),
    },
    {
      side: 'b',
      note: expertSourceNote(overallResult.sourceB, scoreB.name, isAutomatedB),
    },
  ].filter((entry): entry is { side: string; note: string } => !!entry.note);

  const verdictFallbackEntries = (
    overallResult.tie
      ? [
          {
            source: overallResult.sourceA,
            name: scoreA.name,
            isAutomated: isAutomatedA,
          },
          {
            source: overallResult.sourceB,
            name: scoreB.name,
            isAutomated: isAutomatedB,
          },
        ]
      : [
          {
            source:
              overallResult.winnerSide === 'A'
                ? overallResult.sourceA
                : overallResult.sourceB,
            name: overallResult.winner.name,
            isAutomated:
              overallResult.winnerSide === 'A' ? isAutomatedA : isAutomatedB,
          },
        ]
  ).filter((entry) => entry.source === 'expert_criteria');
  const verdictExpertNames = verdictFallbackEntries
    .filter((entry) => !entry.isAutomated)
    .map((entry) => entry.name);
  const verdictAutomatedNames = verdictFallbackEntries
    .filter((entry) => entry.isAutomated)
    .map((entry) => entry.name);

  const noData = t('criterionNoData');
  const notRatedYet = t('notRatedYet');

  const categoryCriteriaRows = versusCategoryCriteriaHeadToHead(
    scoreA,
    scoreB
  ).map((row) => ({
    key: row.key,
    label: getRatingCriterionLabel(row.criterion, locale),
    weightPercent: row.criterion.weight,
    aVal: row.aVal,
    bVal: row.bVal,
    aWins: row.winner === 'A',
    bWins: row.winner === 'B',
  }));

  const personaLabels: Partial<Record<PersonaPresetKey, string>> & {
    custom: string;
  } = {
    default: t('personaDefault'),
    photography: t('personaPhotography'),
    gaming: t('personaGaming'),
    endurance: t('personaEndurance'),
    business: activePresetTitle,
    value_hunter: t('personaValueHunter'),
    custom: t('customWeightsActive'),
  };

  const verdict = versusVerdictFor(
    overallResult,
    scoreA.slug,
    'default',
    personaLabels,
    locale
  );

  const comboCartHref = buildWatchlistComboHref([scoreA.slug, scoreB.slug], {
    minItems: 2,
  });

  const hasAnyCriterionScore = categoryCriteriaRows.some(
    (row) => row.aVal != null || row.bVal != null
  );
  const showAutomatedSubjectiveCriteriaRows =
    (isAutomatedA || isAutomatedB) &&
    hasSubjectiveAutomatedBenchmarkCriteria(catSlug) &&
    categoryCriteriaRows.length > 0;

  const actionButtons = (
    <>
      {comboCartHref && (
        <Button
          variant="outline"
          size="sm"
          wrap
          asChild
          className="min-h-[44px] sm:min-h-9"
        >
          <IntentLink href={comboCartHref} data-testid="versus-combo-cart-link">
            {t('comboCartBtn', { count: 2 })}
          </IntentLink>
        </Button>
      )}
      <Button
        type="button"
        variant="warning"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
      >
        {t('copy1v1VerdictBtn')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        data-testid="versus-export-csv-btn"
      >
        CSV
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        data-testid="versus-export-json-btn"
      >
        JSON
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        aria-pressed={false}
        data-testid="versus-swap-btn"
        title={t('swapDevicesTitle')}
      >
        ⇄ {t('swapAbBtn')}
      </Button>
    </>
  );

  return (
    <>
      <p
        className="mt-[0px]! mb-[24px]! text-[13px]! leading-[1.5]! text-fg-secondary!"
        data-testid="versus-verdict"
        aria-live="polite"
      >
        {verdict.key === 'versusAutoVerdictNoScore'
          ? t(verdict.key)
          : verdict.key === 'versusAutoVerdictTie'
            ? t(verdict.key, verdict.values)
            : t(verdict.key, verdict.values)}
        {verdict.weightsLabel &&
          ` ${t('versusVerdictWeights', { weights: verdict.weightsLabel })}`}
        {verdictExpertNames.length > 0 &&
          ` ${t('versusVerdictExpertSource', { name: verdictExpertNames.join(', ') })}`}
        {verdictAutomatedNames.length > 0 &&
          ` ${t('versusVerdictAutomatedBenchmarkSource', { name: verdictAutomatedNames.join(', ') })}`}
      </p>
      <Card className="rate-scoreboard-dark p-[16px] text-[13px] md:p-[24px]">
        {/* Top Action & Category Use-Case Filter Strip */}
        <div className="mb-[16px] border-b border-border-strong pb-[16px]">
          {showWeightBar ? (
            <div data-testid="versus-weights-bar">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <div
                  className="flex flex-wrap items-center gap-[8px]"
                  role="group"
                  aria-labelledby={useCaseLabelId}
                >
                  <span
                    id={useCaseLabelId}
                    className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
                  >
                    {t('useCaseLabel')}
                  </span>

                  {barPresets.map((preset) => {
                    const isSelected = preset.id === 'default';
                    return (
                      <Button
                        key={preset.id}
                        type="button"
                        variant={isSelected ? 'primary' : 'outline'}
                        size="sm"
                        wrap
                        aria-pressed={isSelected}
                        data-testid={`versus-weights-preset-${preset.id}`}
                        className="min-h-[44px] sm:min-h-9"
                      >
                        {getRatingUseCasePresetLabel(preset, locale)}
                      </Button>
                    );
                  })}

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    aria-expanded={false}
                    aria-controls={slidersPanelId}
                    data-testid="versus-weights-toggle-sliders"
                    className="min-h-[44px] sm:min-h-9"
                  >
                    <CompareIcon name="sliders" aria-hidden="true" />
                    {t('customWeightsBtn')}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-[8px]">
                  {actionButtons}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-[8px]">
              {actionButtons}
            </div>
          )}
        </div>

        {/* Dynamic 1v1 Official Winner Banner */}
        <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg p-[16px]">
          <div>
            <Badge
              variant="success"
              className="mr-[8px] max-w-full whitespace-normal"
            >
              {overallResult.tie ? t('tie1v1Badge') : t('leading1v1Badge')}
            </Badge>
            {overallResult.tie ? (
              <span className="text-fg-secondary">
                {overallResult.bothScored
                  ? t('tieDeltaNote')
                  : t('valNoReviews')}
              </span>
            ) : (
              <>
                <strong className="text-[14px] text-fg-primary">
                  {overallResult.winner.name}
                </strong>
                {overallResult.delta != null && (
                  <span className="ml-[8px] text-fg-secondary">
                    {t('leadingDeltaNote', {
                      delta: formatStarsText(
                        Number(overallResult.delta),
                        locale
                      ),
                    })}
                  </span>
                )}
              </>
            )}
          </div>
          <div className="rate-tabular font-bold text-ink-warning">
            {scoreA.name}: {summaryScore(overallResult.finalA)}
            {sourceSuffix(overallResult.sourceA, isAutomatedA)} • {scoreB.name}:{' '}
            {summaryScore(overallResult.finalB)}
            {sourceSuffix(overallResult.sourceB, isAutomatedB)}
          </div>
        </div>

        {/* Personalized Custom-Weight Score Callout Slot */}
        <div role="status" aria-live="polite" />

        {/* Product Headers (Buyer rating always before Expert rating) */}
        <div className="mb-[16px] grid grid-cols-12 items-center gap-[12px] border-b border-border-strong pb-[16px]">
          <div className="col-span-5">
            <IntentLink
              href={scoreA.productHref}
              data-slot="link"
              className="inline-flex min-h-[24px] items-center text-[16px] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary"
            >
              {scoreA.name}
            </IntentLink>
            <div className="mt-[4px] flex flex-wrap gap-[8px]">
              <StarRating value={overallResult.finalA} variant="single" />
              {expertSourceBadge(
                overallResult.sourceA,
                scoreA.name,
                'a',
                isAutomatedA
              )}
              <ExpertStarRating
                score10={scoreA.expertScore10}
                count={
                  scoreA.expertReviewCount && scoreA.expertReviewCount > 0
                    ? scoreA.expertReviewCount
                    : undefined
                }
                size="sm"
                variant="single"
                emptyLabel={t('labScorePending')}
                isAutomatedBenchmark={isAutomatedA}
              />
            </div>
          </div>
          <div className="col-span-2 text-center">
            <Badge variant="brand" className="px-[12px] py-[6px] font-bold">
              VS
            </Badge>
          </div>
          <div className="col-span-5 text-right">
            <IntentLink
              href={scoreB.productHref}
              data-slot="link"
              className="inline-flex min-h-[24px] items-center text-[16px] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary"
            >
              {scoreB.name}
            </IntentLink>
            <div className="mt-[4px] flex flex-wrap justify-end gap-[8px]">
              <StarRating value={overallResult.finalB} variant="single" />
              {expertSourceBadge(
                overallResult.sourceB,
                scoreB.name,
                'b',
                isAutomatedB
              )}
              <ExpertStarRating
                score10={scoreB.expertScore10}
                count={
                  scoreB.expertReviewCount && scoreB.expertReviewCount > 0
                    ? scoreB.expertReviewCount
                    : undefined
                }
                size="sm"
                variant="single"
                emptyLabel={t('labScorePending')}
                isAutomatedBenchmark={isAutomatedB}
              />
            </div>
          </div>
        </div>

        {expertSourceNotes.length > 0 && (
          <div
            className="mb-[16px] text-ink-warning"
            data-testid="versus-overall-source-note"
          >
            {expertSourceNotes.map(({ side, note }) => (
              <div key={side}>{note}</div>
            ))}
          </div>
        )}

        {/* Category-Driven Criteria Dual Progress Bar Comparison Rows */}
        {!hasAnyCriterionScore && !showAutomatedSubjectiveCriteriaRows ? (
          <div
            data-testid="versus-criteria-empty"
            className="mt-[8px] rounded-[8px] border border-border-subtle bg-surface/40 px-[12px] py-[10px] text-[13px] text-fg-secondary"
          >
            {t('criteriaSourceExpert')}: {noData}
          </div>
        ) : (
          <>
            <div className="mt-[8px] text-fg-secondary">
              {t('criteriaSourceExpert')}
            </div>
            {categoryCriteriaRows.map((row) => {
              const { aWins, bWins } = row;
              const isSubjRow = isSubjectiveAutomatedBenchmarkCriterion(
                catSlug,
                row.key
              );
              const emptyLabelA =
                isAutomatedA && isSubjRow ? notRatedYet : noData;
              const emptyLabelB =
                isAutomatedB && isSubjRow ? notRatedYet : noData;
              const aPct = Math.min(
                100,
                Math.round(((row.aVal ?? 0) / 5) * 100)
              );
              const bPct = Math.min(
                100,
                Math.round(((row.bVal ?? 0) / 5) * 100)
              );
              return (
                <div
                  key={row.key}
                  className="grid grid-cols-12 items-center gap-[8px] border-b border-border-subtle py-[8px]"
                >
                  <div className="col-span-4">
                    <div className="flex items-center gap-[8px]">
                      <span
                        className={`rate-tabular font-bold ${
                          aWins ? 'text-ink-success' : 'text-fg-secondary'
                        }`}
                      >
                        <StarRating
                          value={row.aVal}
                          size="sm"
                          variant="single"
                          emptyLabel={emptyLabelA}
                        />
                        {aWins && (
                          <span aria-hidden="true" className="ml-[4px]">
                            ✓
                          </span>
                        )}
                      </span>
                      <div className="hidden h-[6px] flex-1 overflow-hidden rounded-[6px] bg-border-strong/60 md:flex">
                        <div
                          className={`h-full ${
                            aWins ? 'bg-ink-success' : 'bg-fg-muted'
                          }`}
                          style={{
                            width: `${aPct}%`,
                            visibility: row.aVal != null ? undefined : 'hidden',
                          }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="col-span-4 text-center font-semibold text-fg-primary">
                    {row.label}{' '}
                    <span className="rate-tabular text-fg-secondary">
                      ({formatPercent(row.weightPercent, locale)})
                    </span>
                  </div>
                  <div className="col-span-4 text-right">
                    <div className="flex items-center justify-end gap-[8px]">
                      <div className="hidden h-[6px] flex-1 justify-end overflow-hidden rounded-[6px] bg-border-strong/60 md:flex">
                        <div
                          className={`h-full ${
                            bWins ? 'bg-ink-success' : 'bg-fg-muted'
                          }`}
                          style={{
                            width: `${bPct}%`,
                            visibility: row.bVal != null ? undefined : 'hidden',
                          }}
                        />
                      </div>
                      <span
                        className={`rate-tabular font-bold ${
                          bWins ? 'text-ink-success' : 'text-fg-secondary'
                        }`}
                      >
                        {bWins && (
                          <span aria-hidden="true" className="mr-[4px]">
                            ✓
                          </span>
                        )}
                        <StarRating
                          value={row.bVal}
                          size="sm"
                          variant="single"
                          emptyLabel={emptyLabelB}
                        />
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </>
        )}

        {/* 1v1 Live Deal Radar & Fake-Sale Trap Comparison Row */}
        <div
          data-testid="versus-radar-row"
          className="mt-[8px] grid grid-cols-12 items-center gap-[8px] border-t border-border-strong pt-[16px]"
        >
          <div className="col-span-4">
            <Badge
              variant="secondary"
              className="rate-tabular max-w-full whitespace-normal"
            >
              {t('price60dStable')}
            </Badge>
          </div>
          <div className="col-span-4 text-center font-semibold text-ink-warning">
            {t('radarRowTitle')}
          </div>
          <div className="col-span-4 text-right">
            <Badge
              variant="secondary"
              className="rate-tabular max-w-full whitespace-normal"
            >
              {t('price60dStable')}
            </Badge>
          </div>
        </div>
      </Card>
    </>
  );
}
