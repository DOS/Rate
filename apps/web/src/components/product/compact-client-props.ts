import type { RadarSignal } from '@/lib/deal-radar-format';
import type { StoredProductPointRow } from '@/lib/product-points-display';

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
export function compactRadarSignalForClient(signal: RadarSignal): RadarSignal {
  return {
    verdict: signal.verdict,
    ...(signal.currency !== undefined ? { currency: signal.currency } : {}),
    savingsPct: signal.savingsPct,
    fakeMarkupPct: signal.fakeMarkupPct,
    spreadPct: signal.spreadPct,
    genuineDeal: signal.genuineDeal
      ? ({
          verdict: signal.genuineDeal.verdict,
          merchantName: signal.genuineDeal.merchantName,
          platform: signal.genuineDeal.platform,
        } as unknown as RadarSignal['genuineDeal'])
      : null,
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
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map((row) => ({
    id: row.id,
    criterion_key: row.criterion_key,
    kind: row.kind,
    label: row.label,
    support: row.support,
    reviewer_count: row.reviewer_count,
    has_expert: row.has_expert,
    ...(row.has_own_words !== undefined
      ? { has_own_words: row.has_own_words }
      : {}),
    ...(row.last_seen !== undefined ? { last_seen: row.last_seen } : {}),
    method: row.method,
    updated_at: row.updated_at,
  }));
}
