'use client';

import React, { useId } from 'react';
import { CompareIcon } from './CompareIcon';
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
} from '@/lib/use-case-weights-core';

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

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CRITERIA_INSPECTED = 256;
const MAX_CRITERIA_ITEMS = 64;

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return end > 0 ? value.slice(0, end) : '';
}

export function sanitizeWeightBarId(
  value: unknown,
  fallback: string,
  maxLen = 128
): string {
  if (typeof value !== 'string') return fallback;
  const bounded = value.length > 512 ? sliceUtf16Safe(value, 512) : value;
  // Strip lone UTF-16 surrogates BEFORE control chars so \uD800\u0000\uDC00
  // never coalesces into a surrogate pair.
  const cleaned = sliceUtf16Safe(
    bounded
      .replace(LONE_SURROGATE_RE, '')
      .replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, ''),
    maxLen
  );
  return cleaned || fallback;
}

export function sanitizeWeightBarText(
  value: unknown,
  fallback = '',
  maxLen = 200
): string {
  if (typeof value !== 'string') return fallback;
  const bounded = value.length > 4_096 ? sliceUtf16Safe(value, 4_096) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen) || fallback;
}

export function extractSafeAvailableCriteria(
  input: unknown,
  maxItems = MAX_CRITERIA_ITEMS
): RatingCriterionKey[] {
  let isArr = false;
  try {
    isArr = Array.isArray(input);
  } catch {
    return [];
  }
  if (!isArr) return [];
  let len = 0;
  try {
    const rawLen = (input as readonly unknown[]).length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(input as readonly unknown[]);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: RatingCriterionKey[] = [];
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (!ARRAY_INDEX_RE.test(k)) continue;
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_CRITERIA_INSPECTED) break;
    let entry: unknown;
    try {
      entry = (input as readonly unknown[])[idx];
    } catch {
      continue;
    }
    if (typeof entry !== 'string') continue;
    const cleaned = entry
      .replace(LONE_SURROGATE_RE, '')
      .replace(/\p{Cc}+/gu, '')
      .trim();
    if (
      !cleaned ||
      PROTO_KEYS.has(cleaned.toLowerCase()) ||
      seen.has(cleaned)
    ) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned as RatingCriterionKey);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function readSafeWeightBarProp(obj: unknown, key: unknown): unknown {
  if (
    typeof key !== 'string' ||
    !key ||
    PROTO_KEYS.has(key.toLowerCase()) ||
    !obj ||
    typeof obj !== 'object'
  ) {
    return undefined;
  }
  try {
    if (Array.isArray(obj) || !Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function readSafeWeightBarLabel(
  map: unknown,
  key: unknown
): string | undefined {
  const raw = readSafeWeightBarProp(map, key);
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeWeightBarText(raw);
  return cleaned || undefined;
}

export function sanitizeSliderWeightValue(
  value: unknown,
  min = 0,
  max = 100
): number {
  let num: number;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return min;
    num = Number(trimmed);
  } else {
    return min;
  }
  if (!Number.isFinite(num)) return min;
  const clamped = Math.min(max, Math.max(min, num));
  return Object.is(clamped, -0) ? 0 : clamped;
}

function buildSafeCriterionLabelMap(
  rawMap: unknown,
  criteria: readonly RatingCriterionKey[]
): Partial<Record<RatingCriterionKey, string>> | undefined {
  if (!rawMap || typeof rawMap !== 'object') return undefined;
  let hasAny = false;
  const out: Partial<Record<RatingCriterionKey, string>> = {};
  for (const key of criteria) {
    const label = readSafeWeightBarLabel(rawMap, key);
    if (label) {
      out[key] = label;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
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
  const safeTestIdPrefix = sanitizeWeightBarId(
    testIdPrefix,
    'use-case-weights'
  );
  const groupLabelId = sanitizeWeightBarId(
    groupLabelIdProp,
    `${reactId}-group-label`
  );
  const slidersPanelId = sanitizeWeightBarId(
    slidersPanelIdProp,
    `${reactId}-sliders-panel`
  );
  const isDark = variant === 'dark';
  const safeCriteria = extractSafeAvailableCriteria(availableCriteria);

  const presets = availableCategoryUseCasePresets(categorySlug, safeCriteria);
  const criteria = getRatingCriteria(categorySlug);
  const availableSet = new Set<RatingCriterionKey>(safeCriteria);
  const sliderCriteria = criteria.filter((c) => availableSet.has(c.key));
  if (presets.length === 0 || sliderCriteria.length === 0) {
    return trailingActions ? (
      <div className="flex flex-wrap items-center justify-end gap-[8px]">
        {trailingActions}
      </div>
    ) : null;
  }

  const presetLabelsMap = readSafeWeightBarProp(copy, 'presetLabels');
  const criterionLabelsMap = readSafeWeightBarProp(copy, 'criterionLabels');
  const safeCriterionLabels = buildSafeCriterionLabelMap(
    criterionLabelsMap,
    safeCriteria
  );
  const safeGroupLabel = readSafeWeightBarLabel(copy, 'groupLabel') ?? '';
  const safeCustomizeBtn = readSafeWeightBarLabel(copy, 'customizeBtn') ?? '';
  const safeCustomActiveBadge =
    readSafeWeightBarLabel(copy, 'customActiveBadge') ?? '';
  const safeResetBtn = readSafeWeightBarLabel(copy, 'resetBtn') ?? '';
  const safeSummaryPrefix =
    readSafeWeightBarLabel(copy, 'normalizedSummaryPrefix') ?? '';
  const safeOfficialKeepNote =
    readSafeWeightBarLabel(copy, 'officialKeepNote') ?? '';

  const normalized = normalizeCategoryWeights(
    categorySlug,
    weights,
    safeCriteria
  );
  const isDefault = isDefaultCategoryWeights(
    categorySlug,
    mode,
    weights,
    safeCriteria
  );
  const weightSummary = formatNormalizedWeightSummary(
    categorySlug,
    normalized.normalizedPercent,
    locale,
    safeCriterionLabels,
    safeCriteria
  );

  const resolvePresetLabel = (
    presetId: UseCasePresetId,
    fallbackObj: { label: { vi: string; en: string } }
  ) => {
    const customText = readSafeWeightBarLabel(presetLabelsMap, presetId);
    return customText ?? getRatingUseCasePresetLabel(fallbackObj, locale);
  };

  const resolveCriterionText = (
    criterionKey: RatingCriterionKey,
    fallbackObj: { label: { vi: string; en: string } }
  ) => {
    const customText = readSafeWeightBarLabel(criterionLabelsMap, criterionKey);
    return customText ?? getRatingCriterionLabel(fallbackObj, locale);
  };

  return (
    <div data-testid={`${safeTestIdPrefix}-bar`}>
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
            {safeGroupLabel}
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
                data-testid={`${safeTestIdPrefix}-preset-${preset.id}`}
                onClick={() => onSelectPreset(preset.id)}
                className={
                  isSelected && !isDark
                    ? 'min-h-[44px] shadow-xs sm:min-h-9'
                    : 'min-h-[44px] sm:min-h-9'
                }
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
            data-testid={`${safeTestIdPrefix}-toggle-sliders`}
            onClick={onToggleSliders}
            className="min-h-[44px] sm:min-h-9"
          >
            <CompareIcon name="sliders" aria-hidden="true" />
            {safeCustomizeBtn}
            {mode === 'custom' && (
              <span className="sr-only">{`: ${safeCustomActiveBadge}`}</span>
            )}
          </Button>

          {!isDefault && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              data-testid={`${safeTestIdPrefix}-reset`}
              onClick={onReset}
              className="min-h-[44px] sm:min-h-9"
            >
              <CompareIcon name="arrowCounterclockwise" aria-hidden="true" />
              {safeResetBtn}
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
          data-testid={`${safeTestIdPrefix}-summary`}
          className="mt-[8px] text-[0.8125rem] text-fg-secondary"
        >
          <span className="font-semibold">{safeSummaryPrefix}</span>{' '}
          <span className="rate-tabular">{weightSummary}</span>
          {!isDefault && safeOfficialKeepNote ? (
            <span>{` · ${safeOfficialKeepNote}`}</span>
          ) : null}
        </div>
      )}

      {showSliders && sliderCriteria.length > 0 && (
        <div
          id={slidersPanelId}
          data-testid={`${safeTestIdPrefix}-sliders-panel`}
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
              const rawVal = sanitizeSliderWeightValue(
                readSafeWeightBarProp(normalized.sliderWeights, criterion.key)
              );
              const normPct = sanitizeSliderWeightValue(
                readSafeWeightBarProp(
                  normalized.normalizedPercent,
                  criterion.key
                )
              );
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
                      onUpdateWeight(
                        criterion.key,
                        sanitizeSliderWeightValue(e.target.value)
                      )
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
