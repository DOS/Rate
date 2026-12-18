import type { CanonicalCategorySlug } from './rate-domain-shell';
import type { ExpertScoreOrigin } from './expert-citations';

export type ShoppingIntentSummaryKind =
  | 'category'
  | 'budget'
  | 'ram'
  | 'storage'
  | 'brand'
  | 'trusted'
  | 'deal'
  | 'rating'
  | 'keyword';

export interface ShoppingIntentSummaryChip {
  readonly key: string;
  readonly kind: ShoppingIntentSummaryKind;
  readonly label: string;
}

export interface ShoppingIntentCriteria {
  readonly categorySlug: CanonicalCategorySlug | null;
  readonly minPriceVnd: number | null;
  readonly maxPriceVnd: number | null;
  readonly minRamGb: number | null;
  readonly minStorageGb: number | null;
  readonly brands: string[];
  readonly trustedMerchantsOnly: boolean;
  readonly genuineDealsOnly: boolean;
  readonly minStars5: number | null;
  readonly keywords: string[];
}

export type ShoppingIntentDealVerdict =
  'all_time_low' | 'genuine_deal' | 'fake_sale_trap' | 'none';

export interface ShoppingIntentBestOffer {
  readonly id: string;
  readonly platform: string;
  readonly merchantName: string;
  readonly priceVnd: number;
  readonly originalPriceVnd: number | null;
  readonly isOfficialMall: boolean;
  readonly isTrustedMerchant: boolean;
  readonly verifiedSafe: boolean;
  readonly baitPriceWarning?: boolean;
  readonly trustScore: number | null;
  readonly url: string;
}

export interface ShoppingIntentMatchItem {
  readonly masterProductId: string;
  readonly slug: string;
  readonly name: string;
  readonly displayName: string;
  readonly brand: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly productHref: string;
  readonly imageUrl: string | null;
  readonly currency: 'VND' | 'PCT';
  readonly lowestVerifiedPriceVnd: number;
  readonly maxPriceVnd: number;
  readonly ramGb: number | null;
  readonly storageGb: number | null;
  readonly ratingStars5: number | null;
  readonly buyerStars5: number | null;
  readonly reviewCount: number | null;
  readonly expertStars5: number | null;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly merchantCount: number;
  readonly platformCount: number;
  readonly bestOffer: ShoppingIntentBestOffer | null;
  readonly dealVerdict: ShoppingIntentDealVerdict;
  readonly savingsVsMedianPct: number | null;
  readonly savingsVsMedianVnd: number | null;
  readonly matchedTags: string[];
  readonly matchScore: number;
  readonly observedAt: string | null;
}

export interface ShoppingIntentParsePayload {
  readonly query: string;
  readonly locale: 'vi' | 'en' | 'cs';
  readonly criteria: ShoppingIntentCriteria;
  readonly summaryChips: ShoppingIntentSummaryChip[];
}

export interface ShoppingIntentMatchPayload {
  readonly locale: 'vi' | 'en' | 'cs';
  readonly criteria: ShoppingIntentCriteria;
  readonly summaryChips: ShoppingIntentSummaryChip[];
  readonly totalCandidatesScanned: number;
  readonly count: number;
  readonly matches: ShoppingIntentMatchItem[];
  readonly freshness: string;
}

export interface ShoppingIntentCheckRequestItem {
  readonly id?: string;
  readonly criteria: ShoppingIntentCriteria;
}

export interface ShoppingIntentCheckResultItem {
  readonly id: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly summaryChips: ShoppingIntentSummaryChip[];
  readonly totalCandidatesScanned: number;
  readonly count: number;
  readonly matches: ShoppingIntentMatchItem[];
  readonly dealSignature: string;
  readonly freshness: string;
}

export interface ShoppingIntentCheckPayload {
  readonly locale: 'vi' | 'en' | 'cs';
  readonly count: number;
  readonly checkedAt: string;
  readonly results: ShoppingIntentCheckResultItem[];
  readonly freshness: string;
}

export interface ShoppingIntentDiffSummary {
  readonly newMatchesCount: number;
  readonly newPriceDropsCount: number;
  readonly newMatchProductIds: string[];
  readonly priceDropsByProductId: Record<string, number>;
  readonly nextPricesByProductId: Record<string, number>;
}

export interface SavedShoppingIntent {
  readonly id: string;
  readonly query: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly syncState?: 'local_only' | 'synced';
  readonly alertsEnabled?: boolean;
  readonly paused?: boolean;
  readonly lastCheckedAt?: string | null;
  readonly lastSeenPricesByProductId?: Readonly<Record<string, number>>;
}
