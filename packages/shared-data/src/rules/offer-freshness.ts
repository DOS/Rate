/**
 * How old an in-stock offer may be before it stops counting as current
 * (DOS/Rate#2531). Plain functions and constants only, shared by rate.vn and
 * the importer freshness report.
 *
 * An offer's age is the time since the crawler last observed the listing
 * (`rate.products.last_crawled_at`). An `in_stock` offer older than its
 * platform's threshold is "stale": it keeps its last price on the offer table,
 * with the date and a "price may be out of date" label, but it is not counted
 * in the minimum price, the merchant count or "best price now".
 */

/** Default threshold, in days (PO decision, DOS/Rate#2531). */
export const OFFER_STALE_AFTER_DAYS = 14;

/**
 * Per-platform override of the threshold, in days, keyed by the lowercase
 * `rate.products.platform` value. It starts empty on purpose: every platform
 * uses {@link OFFER_STALE_AFTER_DAYS}.
 *
 * Platform to watch: `tiki`. It is the slowest crawled retailer (19 of its 136
 * in-stock listings were last crawled more than 3 days ago on 2026-12-03, and
 * 17 had a last price observation older than 7 days). If it is ever flagged
 * stale while its prices are still right, raise it here, for example
 * `{ tiki: 21 }`, rather than raising the default.
 */
export const OFFER_STALE_AFTER_DAYS_BY_PLATFORM: Readonly<
  Record<string, number>
> = {};

/** The ages, in days, the importer freshness report counts listings older than. */
export const OFFER_FRESHNESS_REPORT_DAYS: readonly number[] = [3, 7, 14];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Kept out of the exported functions below: the browser-safety scan in
// shared-data.test.ts reads quoted text before an export's first semicolon as
// an import specifier.
const trimmedText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

const isOverrideRecord = (
  value: unknown
): value is Readonly<Record<string, number>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Days after which an offer of `platform` is stale. */
export function offerStaleAfterDays(
  platform?: string | null,
  overrides: Readonly<
    Record<string, number>
  > = OFFER_STALE_AFTER_DAYS_BY_PLATFORM
): number {
  const key = trimmedText(platform).toLowerCase();
  const override =
    key && isOverrideRecord(overrides) && Object.hasOwn(overrides, key)
      ? overrides[key]
      : undefined;
  return typeof override === 'number' &&
    Number.isFinite(override) &&
    override > 0
    ? override
    : OFFER_STALE_AFTER_DAYS;
}

/** Parses an ISO timestamp from the database, or `null` when it is missing or invalid. */
export function parseObservedAt(raw: unknown): number | null {
  const text = trimmedText(raw);
  if (text === '') return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether an offer last observed at `observedAt` is older than the threshold of
 * its platform at `now` (epoch milliseconds). An offer with no known observation
 * time (never crawled, or the column was not read) is not called stale: the age
 * is unknown, and the other pages already treat unknown as in stock.
 */
export function isObservationStale(
  observedAt: unknown,
  platform: string | null | undefined,
  now: number,
  overrides: Readonly<
    Record<string, number>
  > = OFFER_STALE_AFTER_DAYS_BY_PLATFORM
): boolean {
  const observed = parseObservedAt(observedAt);
  if (observed === null || !Number.isFinite(now)) return false;
  return now - observed > offerStaleAfterDays(platform, overrides) * MS_PER_DAY;
}

/** Whole days between `observedAt` and `now`, or `null` when unknown. */
export function observationAgeDays(
  observedAt: unknown,
  now: number
): number | null {
  const observed = parseObservedAt(observedAt);
  if (observed === null || !Number.isFinite(now)) return null;
  return Math.max(0, Math.floor((now - observed) / MS_PER_DAY));
}
