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

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

function parseSafeDecimal(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || CONTROL_CHAR_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || RADIX_PREFIX_RE.test(trimmed)) {
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  return Object.is(n, -0) ? 0 : n;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeRadarPercentage(value: unknown, maxPct = 1000): number {
  const safeMax =
    typeof maxPct === 'number' && Number.isFinite(maxPct) && maxPct > 0
      ? maxPct
      : 1000;
  const num = parseSafeDecimal(value);
  if (num === null || num <= 0) return 0;
  return Math.min(safeMax, num);
}

export function sanitizeRadarMinSpreadPct(
  value: unknown,
  fallback = 10
): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
      ? Object.is(fallback, -0)
        ? 0
        : fallback
      : 10;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (value === Number.NEGATIVE_INFINITY) return 0;
  const num = parseSafeDecimal(value);
  if (num === null) return safeFallback;
  return num <= 0 ? 0 : num;
}

export function readSafeRadarSignal(signal: unknown): RadarSignal {
  if (!isPlainObject(signal)) return EMPTY_RADAR_SIGNAL;
  const rawVerdict = safeOwn(signal, 'verdict');
  const verdict =
    rawVerdict === 'genuine_deal' || rawVerdict === 'fake_sale_trap'
      ? rawVerdict
      : 'none';
  const rawGenuine = safeOwn(signal, 'genuineDeal');
  return {
    verdict,
    savingsPct: sanitizeRadarPercentage(safeOwn(signal, 'savingsPct'), 100),
    fakeMarkupPct: sanitizeRadarPercentage(
      safeOwn(signal, 'fakeMarkupPct'),
      1000
    ),
    spreadPct: sanitizeRadarPercentage(safeOwn(signal, 'spreadPct'), 1000),
    genuineDeal: isPlainObject(rawGenuine)
      ? (rawGenuine as unknown as RadarSignal['genuineDeal'])
      : null,
    fakeSaleTrap: null,
    priceSpread: null,
  };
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
  const sig = readSafeRadarSignal(signal);
  const safeSavingsPct = sig.savingsPct;
  const safeFakeMarkupPct = sig.fakeMarkupPct;
  const safeSpreadPct = sig.spreadPct;
  const safeMinSpreadPct = sanitizeRadarMinSpreadPct(minSpreadPct, 10);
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
