/**
 * Semantic CSS custom property tokens for price-history chart series.
 *
 * Kept in a lightweight non-client module so both `PriceHistorySection.tsx`
 * and Node unit tests can import the palette without loading the client
 * component tree or `next-intl`.
 */
export const SERIES_COLORS = [
  'var(--rate-chart-series-1)',
  'var(--rate-chart-series-2)',
  'var(--rate-chart-series-3)',
  'var(--rate-chart-series-4)',
  'var(--rate-chart-series-5)',
  'var(--rate-chart-series-6)',
] as const;

export type SeriesColorToken = (typeof SERIES_COLORS)[number];
