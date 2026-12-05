import React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import {
  EMPTY_RADAR_SIGNAL,
  isMultiPlatformFloor,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { formatDecimal } from '@/lib/locale-format';

export function sanitizeRadarPercentage(value: unknown, maxPct = 1000): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(maxPct, num);
}

export function sanitizeRadarMinSpreadPct(
  value: unknown,
  fallback = 10
): number {
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  const num = typeof value === 'number' ? value : Number(value);
  if (Number.isNaN(num)) return fallback;
  if (num === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, num);
}

interface RadarBadgeProps {
  readonly signal: RadarSignal;
  /** Hide the spread-only badge below this percentage (default 10). */
  readonly minSpreadPct?: number;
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
  className = '',
  emptyFallback = null,
  style,
}: RadarBadgeProps) {
  const tDeals = useTranslations('deals');
  const locale = useLocale();
  const sig = signal ?? EMPTY_RADAR_SIGNAL;
  const safeSavingsPct = sanitizeRadarPercentage(sig.savingsPct, 100);
  const safeFakeMarkupPct = sanitizeRadarPercentage(sig.fakeMarkupPct, 1000);
  const safeSpreadPct = sanitizeRadarPercentage(sig.spreadPct, 1000);
  const safeMinSpreadPct = sanitizeRadarMinSpreadPct(minSpreadPct, 10);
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
      className={cn('rate-tabular', className)}
      style={style}
    >
      {label}
    </Badge>
  );
}
