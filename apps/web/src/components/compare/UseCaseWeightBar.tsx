'use client';

import React, { useId } from 'react';
import { BsArrowCounterclockwise, BsSliders } from 'react-icons/bs';
import { Button } from '@/components/ui/button';
import {
  getRatingCriteria,
  getRatingCriterionLabel,
  getRatingUseCasePresetLabel,
  type RatingCriterionKey,
  type UseCasePresetId,
} from '@repo/shared-data/rules';
import { formatPercent } from '@/lib/locale-format';
import {
  availableCategoryUseCasePresets,
  formatNormalizedWeightSummary,
  isDefaultCategoryWeights,
  normalizeCategoryWeights,
  type ActiveWeightMode,
  type CategoryCriterionWeights,
} from '@/lib/use-case-weights';

export interface UseCaseWeightBarCopy {
  readonly groupLabel: string;
  readonly customizeBtn: string;
  readonly customActiveBadge: string;
  readonly resetBtn: string;
  readonly normalizedSummaryPrefix: string;
  readonly officialKeepNote: string;
  readonly presetLabels?: Readonly<Partial<Record<UseCasePresetId, string>>>;
  readonly criterionLabels?: Readonly<
    Partial<Record<RatingCriterionKey, string>>
  >;
}

export interface UseCaseWeightBarProps {
  readonly categorySlug: string;
  readonly availableCriteria: readonly RatingCriterionKey[];
  readonly mode: ActiveWeightMode;
  readonly weights: CategoryCriterionWeights;
  readonly showSliders: boolean;
  readonly onToggleSliders: () => void;
  readonly onSelectPreset: (presetId: UseCasePresetId) => void;
  readonly onUpdateWeight: (key: RatingCriterionKey, value: number) => void;
  readonly onReset: () => void;
  readonly copy: UseCaseWeightBarCopy;
  readonly locale?: string;
  readonly variant?: 'light' | 'dark';
  readonly groupLabelId?: string;
  readonly slidersPanelId?: string;
  readonly trailingActions?: React.ReactNode;
  readonly testIdPrefix?: string;
}

export default function UseCaseWeightBar({
  categorySlug,
  availableCriteria,
  mode,
  weights,
  showSliders,
  onToggleSliders,
  onSelectPreset,
  onUpdateWeight,
  onReset,
  copy,
  locale = 'vi',
  variant = 'light',
  groupLabelId: groupLabelIdProp,
  slidersPanelId: slidersPanelIdProp,
  trailingActions,
  testIdPrefix = 'use-case-weights',
}: UseCaseWeightBarProps) {
  const reactId = useId();
  const groupLabelId = groupLabelIdProp || `${reactId}-group-label`;
  const slidersPanelId = slidersPanelIdProp || `${reactId}-sliders-panel`;
  const isDark = variant === 'dark';

  const presets = availableCategoryUseCasePresets(
    categorySlug,
    availableCriteria
  );
  const criteria = getRatingCriteria(categorySlug);
  const availableSet = new Set<RatingCriterionKey>(availableCriteria);
  const sliderCriteria = criteria.filter((c) => availableSet.has(c.key));
  if (presets.length === 0 || sliderCriteria.length === 0) {
    return trailingActions ? (
      <div className="flex flex-wrap items-center justify-end gap-[8px]">
        {trailingActions}
      </div>
    ) : null;
  }

  const normalized = normalizeCategoryWeights(
    categorySlug,
    weights,
    availableCriteria
  );
  const isDefault = isDefaultCategoryWeights(
    categorySlug,
    mode,
    weights,
    availableCriteria
  );
  const weightSummary = formatNormalizedWeightSummary(
    categorySlug,
    normalized.normalizedPercent,
    locale,
    copy.criterionLabels,
    availableCriteria
  );

  const resolvePresetLabel = (
    presetId: UseCasePresetId,
    fallbackObj: { label: { vi: string; en: string; cs: string } }
  ) => {
    const customText =
      copy.presetLabels &&
      Object.prototype.hasOwnProperty.call(copy.presetLabels, presetId)
        ? copy.presetLabels[presetId]
        : undefined;
    return customText && customText.trim()
      ? customText
      : getRatingUseCasePresetLabel(fallbackObj, locale);
  };

  const resolveCriterionText = (
    criterionKey: RatingCriterionKey,
    fallbackObj: { label: { vi: string; en: string; cs: string } }
  ) => {
    const customText =
      copy.criterionLabels &&
      Object.prototype.hasOwnProperty.call(copy.criterionLabels, criterionKey)
        ? copy.criterionLabels[criterionKey]
        : undefined;
    return customText && customText.trim()
      ? customText
      : getRatingCriterionLabel(fallbackObj, locale);
  };

  return (
    <div data-testid={`${testIdPrefix}-bar`}>
      <div className="flex flex-wrap items-center justify-between gap-[8px]">
        <div
          className="flex flex-wrap items-center gap-[8px]"
          role="group"
          aria-labelledby={groupLabelId}
        >
          <span
            id={groupLabelId}
            className="mr-[4px] text-[13px] font-semibold text-fg-secondary"
          >
            {copy.groupLabel}
          </span>

          {presets.map((preset) => {
            const isSelected = mode === preset.id;
            return (
              <Button
                key={preset.id}
                type="button"
                variant={isSelected ? 'primary' : 'outline'}
                size="sm"
                wrap
                aria-pressed={isSelected}
                data-testid={`${testIdPrefix}-preset-${preset.id}`}
                onClick={() => onSelectPreset(preset.id)}
                className={isSelected && !isDark ? 'shadow-xs' : undefined}
              >
                {resolvePresetLabel(preset.id, preset)}
              </Button>
            );
          })}

          <Button
            type="button"
            variant={
              showSliders || mode === 'custom'
                ? isDark
                  ? 'warning'
                  : 'primary'
                : isDark
                  ? 'outline'
                  : 'outline-primary'
            }
            size="sm"
            wrap
            aria-expanded={showSliders}
            aria-controls={slidersPanelId}
            data-testid={`${testIdPrefix}-toggle-sliders`}
            onClick={onToggleSliders}
          >
            <BsSliders aria-hidden="true" />
            {copy.customizeBtn}
            {mode === 'custom' && (
              <span className="sr-only">{`: ${copy.customActiveBadge}`}</span>
            )}
          </Button>

          {!isDefault && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              data-testid={`${testIdPrefix}-reset`}
              onClick={onReset}
            >
              <BsArrowCounterclockwise aria-hidden="true" />
              {copy.resetBtn}
            </Button>
          )}
        </div>

        {trailingActions && (
          <div className="flex flex-wrap items-center gap-[8px]">
            {trailingActions}
          </div>
        )}
      </div>

      {(!isDefault || showSliders) && weightSummary && (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-summary`}
          className="mt-[8px] text-[0.8125rem] text-fg-secondary"
        >
          <span className="font-semibold">{copy.normalizedSummaryPrefix}</span>{' '}
          <span className="rate-tabular">{weightSummary}</span>
          {!isDefault && copy.officialKeepNote ? (
            <span>{` · ${copy.officialKeepNote}`}</span>
          ) : null}
        </div>
      )}

      {showSliders && sliderCriteria.length > 0 && (
        <div
          id={slidersPanelId}
          data-testid={`${testIdPrefix}-sliders-panel`}
          className={
            isDark
              ? 'mt-[12px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]'
              : 'mt-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]'
          }
        >
          <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-3">
            {sliderCriteria.map((criterion) => {
              const sliderId = `${reactId}-slider-${criterion.key}`;
              const labelText = resolveCriterionText(criterion.key, criterion);
              const rawVal = normalized.sliderWeights[criterion.key] ?? 0;
              const normPct = normalized.normalizedPercent[criterion.key] ?? 0;
              return (
                <div key={criterion.key} className="min-w-0">
                  <div className="mb-[4px] flex items-center justify-between gap-[8px] text-[13px] font-semibold">
                    <label
                      htmlFor={sliderId}
                      className="mb-[0px]! text-fg-primary"
                    >
                      {labelText}
                    </label>
                    <span
                      className={`rate-tabular font-bold ${
                        isDark ? 'text-ink-warning' : 'text-ink-danger'
                      }`}
                    >
                      {formatPercent(normPct, locale)}
                    </span>
                  </div>
                  <input
                    id={sliderId}
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={rawVal}
                    aria-valuetext={`${rawVal} (${formatPercent(normPct, locale)})`}
                    onChange={(e) =>
                      onUpdateWeight(criterion.key, Number(e.target.value))
                    }
                    className="h-9 w-full cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
