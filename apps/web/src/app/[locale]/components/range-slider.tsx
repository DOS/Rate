'use client';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import Slider from 'rc-slider';
import 'rc-slider/assets/index.css';
import {
  normalizeZero,
  parseSafeDecimalNumber,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { formatSliderNumber, sliderValueText } from '@/lib/slider-value-text';

export interface RangeSliderProps {
  min?: number;
  max?: number;
  step?: number;
  value?: [number, number];
  defaultValue?: [number, number];
  unitSuffix?: string;
  /** The unit as spoken for a handle's value text; defaults to `unitSuffix`. */
  spokenUnit?: string;
  onChange?: (values: [number, number]) => void;
  onChangeComplete?: (values: [number, number]) => void;
}

const DEFAULT_MIN = 0;
const DEFAULT_MAX = 100;
const DEFAULT_STEP = 1;

function readSafeArrayLength(tuple: unknown): number {
  if (!safeIsArray(tuple)) return 0;
  try {
    const rawLen = tuple.length;
    return typeof rawLen === 'number' &&
      Number.isSafeInteger(rawLen) &&
      rawLen > 0
      ? rawLen
      : 0;
  } catch {
    return 0;
  }
}

function readSafeTupleNumber(tuple: unknown, index: 0 | 1): number | null {
  if (!safeIsArray(tuple)) return null;
  const key = String(index);
  try {
    if (!Object.hasOwn(tuple, key)) return null;
    return parseSafeDecimalNumber(tuple[index]);
  } catch {
    return null;
  }
}

export function sanitizeSliderBounds(
  min?: unknown,
  max?: unknown,
  step?: unknown
): { min: number; max: number; step: number } {
  const rawMin = parseSafeDecimalNumber(min);
  const rawMax = parseSafeDecimalNumber(max);
  const rawStep = parseSafeDecimalNumber(step);

  let safeMin = rawMin !== null ? normalizeZero(rawMin) : DEFAULT_MIN;
  let safeMax: number;

  if (
    rawMax !== null &&
    rawMax > safeMin &&
    Number.isFinite(rawMax - safeMin)
  ) {
    safeMax = normalizeZero(rawMax);
  } else {
    const fallbackMax = safeMin + DEFAULT_MAX;
    if (
      Number.isFinite(fallbackMax) &&
      fallbackMax > safeMin &&
      Number.isFinite(fallbackMax - safeMin)
    ) {
      safeMax = normalizeZero(fallbackMax);
    } else {
      safeMin = DEFAULT_MIN;
      safeMax = DEFAULT_MAX;
    }
  }

  const span = safeMax - safeMin;
  const defaultStep = span >= DEFAULT_STEP ? DEFAULT_STEP : normalizeZero(span);
  const safeStep =
    rawStep !== null && rawStep > 0 && rawStep <= span
      ? normalizeZero(rawStep)
      : defaultStep;

  return { min: safeMin, max: safeMax, step: safeStep };
}

export function sanitizeSliderTuple(
  tuple: unknown,
  min: number,
  max: number
): [number, number] {
  const { min: safeMin, max: safeMax } = sanitizeSliderBounds(
    min,
    max,
    DEFAULT_STEP
  );
  if (readSafeArrayLength(tuple) < 2) {
    return [safeMin, safeMax];
  }
  const n0 = readSafeTupleNumber(tuple, 0);
  const n1 = readSafeTupleNumber(tuple, 1);
  const clamped0 =
    n0 !== null
      ? normalizeZero(Math.min(safeMax, Math.max(safeMin, n0)))
      : safeMin;
  const clamped1 =
    n1 !== null
      ? normalizeZero(Math.min(safeMax, Math.max(safeMin, n1)))
      : safeMax;
  return [
    normalizeZero(Math.min(clamped0, clamped1)),
    normalizeZero(Math.max(clamped0, clamped1)),
  ];
}

export default function RangeSlider({
  min = 0,
  max = 100,
  step = 1,
  value,
  defaultValue = [20, 80],
  unitSuffix = '',
  spokenUnit,
  onChange,
  onChangeComplete,
}: RangeSliderProps) {
  const tSidebar = useTranslations('catalog.sidebar');
  const locale = useLocale();
  const {
    min: safeMin,
    max: safeMax,
    step: safeStep,
  } = sanitizeSliderBounds(min, max, step);
  const safeUnitSuffix = sanitizeInlineText(unitSuffix, 40, true);
  const safeSpokenUnit =
    spokenUnit !== undefined
      ? sanitizeInlineText(spokenUnit, 60, true)
      : safeUnitSuffix;

  const hasControlledValue = readSafeArrayLength(value) >= 2;
  const valueMin = hasControlledValue ? readSafeTupleNumber(value, 0) : null;
  const valueMax = hasControlledValue ? readSafeTupleNumber(value, 1) : null;

  const [internalRange, setInternalRange] = useState<[number, number]>(() =>
    sanitizeSliderTuple(
      hasControlledValue ? value : defaultValue,
      safeMin,
      safeMax
    )
  );

  // Depend on the two numbers, not the array, so a new array with the same
  // bounds does not re-sync.
  useEffect(() => {
    if (valueMin !== null && valueMax !== null) {
      setInternalRange(
        sanitizeSliderTuple([valueMin, valueMax], safeMin, safeMax)
      );
    }
  }, [valueMin, valueMax, safeMin, safeMax]);

  const activeRange = hasControlledValue
    ? sanitizeSliderTuple([valueMin, valueMax], safeMin, safeMax)
    : internalRange;

  const handleRangeChange = (values: number | number[]) => {
    if (readSafeArrayLength(values) < 2) return;
    const raw0 = readSafeTupleNumber(values, 0);
    const raw1 = readSafeTupleNumber(values, 1);
    if (raw0 === null || raw1 === null) return;
    const next = sanitizeSliderTuple([raw0, raw1], safeMin, safeMax);
    setInternalRange(next);
    try {
      onChange?.(next);
    } catch {
      // Ignore throwing caller callback so slider remains interactive.
    }
  };

  const handleAfterChange = (values: number | number[]) => {
    if (readSafeArrayLength(values) < 2) return;
    const raw0 = readSafeTupleNumber(values, 0);
    const raw1 = readSafeTupleNumber(values, 1);
    if (raw0 === null || raw1 === null) return;
    const next = sanitizeSliderTuple([raw0, raw1], safeMin, safeMax);
    try {
      onChangeComplete?.(next);
    } catch {
      // Ignore throwing caller callback so slider remains interactive.
    }
  };

  return (
    <div className="mt-[8px]">
      <Slider
        range
        min={safeMin}
        max={safeMax}
        step={safeStep}
        value={activeRange}
        onChange={handleRangeChange}
        onChangeComplete={handleAfterChange}
        allowCross={false}
        // Each handle is a role="slider" and needs an accessible name.
        ariaLabelForHandle={[
          tSidebar('minPriceAria'),
          tSidebar('maxPriceAria'),
        ]}
        // Read as "2 triệu ₫", not a bare "2" (DOS/Rate#2307).
        ariaValueTextFormatterForHandle={(v) => {
          const safeVal = parseSafeDecimalNumber(v) ?? safeMin;
          return sliderValueText(safeVal, safeSpokenUnit, locale);
        }}
      />
      <div className="mt-[10px] flex items-center justify-between text-[13px] font-medium text-fg-secondary">
        <span>
          {tSidebar('rangeFrom')}{' '}
          <strong className="font-semibold! text-fg-primary! tabular-nums">
            {formatSliderNumber(activeRange[0], locale)}
          </strong>
          {safeUnitSuffix ? ` ${safeUnitSuffix}` : ''}
        </span>
        <span>
          {tSidebar('rangeTo')}{' '}
          <strong className="font-semibold! text-fg-primary! tabular-nums">
            {formatSliderNumber(activeRange[1], locale)}
          </strong>
          {safeUnitSuffix ? ` ${safeUnitSuffix}` : ''}
        </span>
      </div>
    </div>
  );
}
