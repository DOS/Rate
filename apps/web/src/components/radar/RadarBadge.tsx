import React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import {
  EMPTY_RADAR_SIGNAL,
  isMultiPlatformFloor,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { formatDecimal, formatPercent } from '@/lib/locale-format';
import {
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
} from '@/lib/client-guards';

export function sanitizeRadarPercentage(value: unknown, maxPct = 1000): number {
  const safeMax =
    typeof maxPct === 'number' && Number.isFinite(maxPct) && maxPct > 0
      ? maxPct
      : 1000;
  const num = parseSafeDecimalNumber(value);
  if (num === null || num <= 0) return 0;
  return Math.min(safeMax, num);
}

export function sanitizeRadarMinSpreadPct(
  value: unknown,
  fallback = 10
): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
      ? normalizeZero(fallback)
      : 10;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (value === Number.NEGATIVE_INFINITY) return 0;
  const num = parseSafeDecimalNumber(value);
  if (num === null) return safeFallback;
  return num <= 0 ? 0 : num;
}

export function readSafeRadarSignal(signal: unknown): RadarSignal {
  if (!isPlainRecord(signal)) return EMPTY_RADAR_SIGNAL;
  const rawVerdict = readSafeOwnProp(signal, 'verdict');
  const verdict =
    rawVerdict === 'genuine_deal' || rawVerdict === 'fake_sale_trap'
      ? rawVerdict
      : 'none';
  const rawGenuine = readSafeOwnProp(signal, 'genuineDeal');
  return {
    verdict,
    savingsPct: sanitizeRadarPercentage(
      readSafeOwnProp(signal, 'savingsPct'),
      100
    ),
    fakeMarkupPct: sanitizeRadarPercentage(
      readSafeOwnProp(signal, 'fakeMarkupPct'),
      1000
    ),
    spreadPct: sanitizeRadarPercentage(
      readSafeOwnProp(signal, 'spreadPct'),
      1000
    ),
    genuineDeal: isPlainRecord(rawGenuine)
      ? (rawGenuine as unknown as RadarSignal['genuineDeal'])
      : null,
    fakeSaleTrap: null,
    priceSpread: null,
  };
}

const LEADING_RADAR_EMOJI_RE =
  /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)+/u;

export function formatCompactRadarAccessibleLabel(label: unknown): string {
  if (typeof label !== 'string') return '';
  const trimmed = label.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(LEADING_RADAR_EMOJI_RE, '').trim();
  return stripped || trimmed;
}

interface RadarBadgeProps {
  readonly signal: RadarSignal;
  /** Hide the spread-only badge below this percentage (default 10). */
  readonly minSpreadPct?: number;
  /**
   * Compact inline percentage delta mode for dense cards such as ProductCard
   * (DOS/Rate#4274, #4469): renders `-12,8%` (genuine deal) or a short
   * localized fake-sale label (`Giá ảo +21%` / `Inflated +21%`) with zero
   * emojis while preserving the full localized label in `title` and
   * `aria-label`. Spread-only signals render `emptyFallback`.
   */
  readonly compact?: boolean;
  readonly className?: string;
  /** Rendered when the product has no radar signal. */
  readonly emptyFallback?: React.ReactNode;
  readonly style?: React.CSSProperties;
}

/**
 * The only place that decides how a Deal Radar signal looks.
 * Renders nothing when the product has no signal.
 */
export default function RadarBadge({
  signal,
  minSpreadPct = 10,
  compact = false,
  className = '',
  emptyFallback = null,
  style,
}: RadarBadgeProps) {
  const tDeals = useTranslations('deals');
  const locale = useLocale();
  const sig = readSafeRadarSignal(signal);
  const safeSavingsPct = sig.savingsPct;
  const safeFakeMarkupPct = sig.fakeMarkupPct;
  const safeSpreadPct = sig.spreadPct;
  const safeMinSpreadPct = sanitizeRadarMinSpreadPct(minSpreadPct, 10);
  const isCompact = compact === true;
  const safeClassName = typeof className === 'string' ? className : '';
  let label = '';
  if (sig.verdict === 'genuine_deal' && safeSavingsPct > 0) {
    label = tDeals(
      isMultiPlatformFloor(sig.genuineDeal)
        ? 'radarBadgeGenuine'
        : 'radarBadgeBelowMedian',
      { pct: formatDecimal(safeSavingsPct, locale, 1) }
    );
  } else if (sig.verdict === 'fake_sale_trap' && safeFakeMarkupPct > 0) {
    label = tDeals('radarBadgeFakeTrap', {
      pct: formatDecimal(safeFakeMarkupPct, locale, 1),
    });
  } else if (safeSpreadPct > 0 && safeSpreadPct >= safeMinSpreadPct) {
    label = tDeals('radarBadgeSpread', {
      pct: formatDecimal(safeSpreadPct, locale, 1),
    });
  }
  if (!label) return <>{emptyFallback}</>;
  if (isCompact) {
    let compactDelta = '';
    if (sig.verdict === 'genuine_deal' && safeSavingsPct > 0) {
      compactDelta = `-${formatPercent(safeSavingsPct, locale, { digits: 1 })}`;
    } else if (sig.verdict === 'fake_sale_trap' && safeFakeMarkupPct > 0) {
      compactDelta = tDeals('radarBadgeFakeTrapCompact', {
        pct: formatDecimal(
          Math.max(1, Math.round(safeFakeMarkupPct)),
          locale,
          0
        ),
      });
    }
    if (!compactDelta) return <>{emptyFallback}</>;
    const accessibleLabel = formatCompactRadarAccessibleLabel(label);
    const compactVariant =
      sig.verdict === 'genuine_deal' ? 'success' : 'danger';
    return (
      <Badge
        variant={compactVariant}
        role="img"
        data-testid="radar-badge"
        data-radar-verdict={sig.verdict}
        data-radar-compact="true"
        title={accessibleLabel}
        aria-label={accessibleLabel}
        className={cn('rate-tabular', safeClassName)}
        style={style}
      >
        {compactDelta}
      </Badge>
    );
  }
  const variant =
    sig.verdict === 'genuine_deal'
      ? 'success'
      : sig.verdict === 'fake_sale_trap'
        ? 'danger'
        : 'warning';
  return (
    <Badge
      variant={variant}
      data-testid="radar-badge"
      data-radar-verdict={sig.verdict}
      className={cn('rate-tabular', safeClassName)}
      style={style}
    >
      {label}
    </Badge>
  );
}
