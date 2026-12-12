import {
  EMPTY_RADAR_SIGNAL,
  normalizeRadarVerdict,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import type { StoredProductPointRow } from '@/lib/product-points-display';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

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
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      typeof proto === 'object' &&
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function finiteNumberOrZero(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Strips server-only Deal Radar fields before crossing the RSC boundary into
 * Product Detail Client Components (DOS/Rate#3740).
 *
 * Client widgets (`RadarBadge`, `ProductShareAuditButton`, `PriceHistorySection`,
 * `ProductOffersExplorer`, `ProductValueCalculator`) only read the flat verdict
 * and percentage fields plus `genuineDeal.verdict`, `genuineDeal.merchantName`,
 * and `genuineDeal.platform`. Omitting `fakeSaleTrap`, `priceSpread`, and the
 * rest of `genuineDeal` saves ~2.5 KB of serialized RSC flight JSON per signal.
 */
export function compactRadarSignalForClient(
  signal: RadarSignal | null | undefined
): RadarSignal {
  if (!isPlainRecord(signal)) return EMPTY_RADAR_SIGNAL;

  const verdict = normalizeRadarVerdict(ownProp(signal, 'verdict'));
  const rawCurrency = ownProp(signal, 'currency');
  const currency =
    rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
  const rawGenuine = ownProp(signal, 'genuineDeal');
  let compactGenuine: RadarSignal['genuineDeal'] = null;
  if (isPlainRecord(rawGenuine)) {
    const dealVerdict = ownProp(rawGenuine, 'verdict');
    const merchantName = ownProp(rawGenuine, 'merchantName');
    const platform = ownProp(rawGenuine, 'platform');
    compactGenuine = {
      verdict: typeof dealVerdict === 'string' ? dealVerdict : '',
      merchantName: typeof merchantName === 'string' ? merchantName : '',
      platform: typeof platform === 'string' ? platform : '',
    } as unknown as RadarSignal['genuineDeal'];
  }

  return {
    verdict,
    ...(currency !== undefined ? { currency } : {}),
    savingsPct: finiteNumberOrZero(ownProp(signal, 'savingsPct')),
    fakeMarkupPct: finiteNumberOrZero(ownProp(signal, 'fakeMarkupPct')),
    spreadPct: finiteNumberOrZero(ownProp(signal, 'spreadPct')),
    genuineDeal: compactGenuine,
    fakeSaleTrap: null,
    priceSpread: null,
  };
}

/**
 * Strips database-only columns (`master_id`, `first_seen`) from stored product
 * point rows before passing them to `JReviewsSection` / `ProductPointsBlock`.
 */
export function compactProductPointsForClient(
  rows: readonly StoredProductPointRow[] | null | undefined
): StoredProductPointRow[] {
  if (!safeIsArray(rows)) return [];
  let length = 0;
  try {
    length = rows.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];

  const out: StoredProductPointRow[] = [];
  let keys: string[];
  try {
    keys = Object.keys(rows);
  } catch {
    return [];
  }
  for (let i = 0; i < keys.length; i += 1) {
    const idxKey = keys[i]!;
    if (!/^(?:0|[1-9]\d*)$/.test(idxKey)) continue;
    const idx = Number(idxKey);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= length) continue;
    let rawRow: unknown;
    try {
      rawRow = rows[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(rawRow)) continue;
    const id = ownProp(rawRow, 'id');
    const kind = ownProp(rawRow, 'kind');
    const label = ownProp(rawRow, 'label');
    const method = ownProp(rawRow, 'method');
    const updatedAt = ownProp(rawRow, 'updated_at');
    if (
      typeof id !== 'string' ||
      typeof kind !== 'string' ||
      typeof label !== 'string' ||
      typeof method !== 'string' ||
      typeof updatedAt !== 'string'
    ) {
      continue;
    }
    const criterionKey = ownProp(rawRow, 'criterion_key');
    const support = ownProp(rawRow, 'support');
    const reviewerCount = ownProp(rawRow, 'reviewer_count');
    const hasExpert = ownProp(rawRow, 'has_expert');
    const hasOwnWords = ownProp(rawRow, 'has_own_words');
    const lastSeen = ownProp(rawRow, 'last_seen');

    out.push({
      id,
      criterion_key: typeof criterionKey === 'string' ? criterionKey : null,
      kind,
      label,
      support:
        typeof support === 'number' || typeof support === 'string'
          ? support
          : 0,
      reviewer_count:
        typeof reviewerCount === 'number' || typeof reviewerCount === 'string'
          ? reviewerCount
          : 0,
      has_expert: Boolean(hasExpert),
      ...(typeof hasOwnWords === 'boolean'
        ? { has_own_words: hasOwnWords }
        : {}),
      ...(typeof lastSeen === 'string' ? { last_seen: lastSeen } : {}),
      method,
      updated_at: updatedAt,
    });
  }
  return out;
}
