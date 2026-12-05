/**
 * Lightweight Deal Radar formatting and export helpers for client components
 * without pulling URL/slug resolution or domain rule tables into bundles.
 */
import { formatPercent } from './locale-format';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformPriceSpreadItem,
} from '@/server/rate/deals';

export type RadarVerdict = 'genuine_deal' | 'fake_sale_trap' | 'none';

export interface RadarSignal {
  verdict: RadarVerdict;
  currency?: 'VND' | 'PCT';
  savingsPct: number;
  fakeMarkupPct: number;
  spreadPct: number;
  genuineDeal: CrossPlatformDealRadarItem | null;
  fakeSaleTrap: CrossPlatformDealRadarItem | null;
  priceSpread: CrossPlatformPriceSpreadItem | null;
}

const CONTROL_CHAR_RE = /\p{Cc}/gu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

export function toSafeRadarPct(value: unknown, max = 10_000): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  if (typeof value === 'string') {
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
  }
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0;
}

export function normalizeRadarVerdict(value: unknown): RadarVerdict {
  return value === 'genuine_deal' || value === 'fake_sale_trap'
    ? value
    : 'none';
}

/**
 * True only for a deal deals.ts called the multi-platform floor, which needs
 * 3+ offers. A cheaper-than-median offer among 2 is not "Đáy giá đa sàn"
 * (DOS/Rate#1145).
 */
export function isMultiPlatformFloor(
  deal: Pick<CrossPlatformDealRadarItem, 'verdict'> | null | undefined
): boolean {
  return (
    isPlainRecord(deal) && ownProp(deal, 'verdict') === 'genuine_all_time_low'
  );
}

export const EMPTY_RADAR_SIGNAL: RadarSignal = Object.freeze({
  verdict: 'none',
  savingsPct: 0,
  fakeMarkupPct: 0,
  spreadPct: 0,
  genuineDeal: null,
  fakeSaleTrap: null,
  priceSpread: null,
});

/** Flat fields used by every Markdown/CSV/JSON export. */
export function radarExportFields(signal?: RadarSignal | null) {
  const sig = isPlainRecord(signal) ? signal : null;
  return {
    verdict: normalizeRadarVerdict(
      sig ? ownProp(sig, 'verdict') : EMPTY_RADAR_SIGNAL.verdict
    ),
    savingsPct: toSafeRadarPct(
      sig ? ownProp(sig, 'savingsPct') : EMPTY_RADAR_SIGNAL.savingsPct
    ),
    fakeMarkupPct: toSafeRadarPct(
      sig ? ownProp(sig, 'fakeMarkupPct') : EMPTY_RADAR_SIGNAL.fakeMarkupPct
    ),
    spreadPct: toSafeRadarPct(
      sig ? ownProp(sig, 'spreadPct') : EMPTY_RADAR_SIGNAL.spreadPct
    ),
  };
}

/** Short human label shared by every badge and Markdown cell. */
export function radarLabel(
  signal?: RadarSignal | null,
  minSpreadPct = 0,
  locale?: string
): string {
  const sig = isPlainRecord(signal) ? signal : null;
  const {
    verdict,
    savingsPct: safeSavingsPct,
    fakeMarkupPct: safeFakeMarkupPct,
    spreadPct: safeSpreadPct,
  } = radarExportFields(signal);
  const rawGenuineDeal = sig ? ownProp(sig, 'genuineDeal') : undefined;
  const loc = locale === 'en' || locale === 'cs' ? locale : 'vi';
  const safeMinSpreadPct =
    typeof minSpreadPct === 'number' &&
    Number.isFinite(minSpreadPct) &&
    minSpreadPct > 0
      ? minSpreadPct
      : 0;
  if (verdict === 'genuine_deal') {
    const pct = safeSavingsPct.toFixed(1);
    if (
      !isMultiPlatformFloor(
        rawGenuineDeal as
          Pick<CrossPlatformDealRadarItem, 'verdict'> | null | undefined
      )
    ) {
      if (loc === 'en') return `✅ Below median (-${pct}%)`;
      if (loc === 'cs') {
        return `✅ Pod mediánem (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
      }
      return `✅ Dưới giá trung vị (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
    }
    if (loc === 'en') return `🔥 Cross-platform low (-${pct}%)`;
    if (loc === 'cs') {
      return `🔥 Minimum napříč obchody (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
    }
    return `🔥 Đáy giá đa sàn (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
  }
  if (verdict === 'fake_sale_trap') {
    const pct = safeFakeMarkupPct.toFixed(1);
    if (loc === 'en') return `🚨 Fake sale warning (+${pct}%)`;
    if (loc === 'cs') {
      return `🚨 Upozornění na falešnou slevu (+${formatPercent(safeFakeMarkupPct, loc, { digits: 1 })})`;
    }
    return `🚨 Cảnh báo giảm giá ảo (+${formatPercent(safeFakeMarkupPct, loc, { digits: 1 })})`;
  }
  if (safeSpreadPct > 0 && safeSpreadPct >= safeMinSpreadPct) {
    const pct = safeSpreadPct.toFixed(1);
    if (loc === 'en') return `📊 +${pct}% cross-platform spread`;
    if (loc === 'cs') {
      return `📊 +${formatPercent(safeSpreadPct, loc, { digits: 1 })} rozdíl mezi e-shopy`;
    }
    return `📊 Lệch giá +${formatPercent(safeSpreadPct, loc, { digits: 1 })} đa sàn`;
  }
  return '';
}

export const RADAR_CSV_HEADERS = [
  'RadarVerdict',
  'RadarSavingsPct',
  'RadarFakeMarkupPct',
  'PriceSpreadPct',
] as const;

export function radarCsvCells(signal?: RadarSignal | null): string[] {
  const fields = radarExportFields(signal);
  return [
    fields.verdict,
    fields.savingsPct.toFixed(1),
    fields.fakeMarkupPct.toFixed(1),
    fields.spreadPct.toFixed(1),
  ];
}

/** Markdown cell content ('-' when there is no signal). */
export function radarMarkdownCell(
  signal?: RadarSignal | null,
  locale?: string
): string {
  return radarLabel(signal, 0, locale) || '-';
}
