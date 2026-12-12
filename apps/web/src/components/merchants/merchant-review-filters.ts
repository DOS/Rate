export type MerchantReviewFilterKey =
  'all' | '5' | '4' | '3' | '2' | '1' | 'reply';

export const MERCHANT_REVIEW_FILTER_KEYS: readonly MerchantReviewFilterKey[] = [
  'all',
  '5',
  '4',
  '3',
  '2',
  '1',
  'reply',
] as const;

export interface MerchantFilterableReviewMeta {
  readonly ratingStar: number;
  readonly hasSellerReply: boolean;
}

export function computeReviewTabCounts(
  items: readonly MerchantFilterableReviewMeta[]
): Record<MerchantReviewFilterKey, number> {
  const counts: Record<MerchantReviewFilterKey, number> = {
    all: items.length,
    '5': 0,
    '4': 0,
    '3': 0,
    '2': 0,
    '1': 0,
    reply: 0,
  };
  for (const item of items) {
    const key = String(item.ratingStar);
    if (
      key === '5' ||
      key === '4' ||
      key === '3' ||
      key === '2' ||
      key === '1'
    ) {
      counts[key] += 1;
    }
    if (item.hasSellerReply) {
      counts.reply += 1;
    }
  }
  return counts;
}

export function matchesMerchantReviewFilter(
  ratingStar: number,
  hasSellerReply: boolean,
  activeTab: MerchantReviewFilterKey
): boolean {
  if (activeTab === 'all') return true;
  if (activeTab === 'reply') return hasSellerReply;
  return ratingStar === Number(activeTab);
}

export function filterMerchantReviews<T extends MerchantFilterableReviewMeta>(
  items: readonly T[],
  activeTab: MerchantReviewFilterKey
): T[] {
  if (activeTab === 'all') return [...items];
  return items.filter((item) =>
    matchesMerchantReviewFilter(item.ratingStar, item.hasSellerReply, activeTab)
  );
}
