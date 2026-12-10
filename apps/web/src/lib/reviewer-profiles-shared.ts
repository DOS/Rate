import type { ExpertSourceKind } from '@/lib/expert-citations';

export type ReviewerProfileKind =
  'rate_member' | 'external_expert' | 'verified_expert';

export type ReviewerRankTier =
  'bronze' | 'silver' | 'gold' | 'platinum' | 'diamond';

export type ReviewerIdentityLevelKey =
  'unverified' | 'email' | 'phone' | 'vneid';

export type ExpertClaimMethod = 'email_domain' | 'dns_txt';

export interface RankProgress {
  readonly tier: ReviewerRankTier;
  readonly nextTier: ReviewerRankTier | null;
  readonly level: number;
  readonly nextLevel: number | null;
  readonly trustXp: number;
  readonly currentThreshold: number;
  readonly nextThreshold: number | null;
  readonly xpToNext: number;
  readonly percentage: number;
}

export interface ReviewerAchievementItem {
  readonly code: string;
  readonly title: string;
  readonly icon: string;
  readonly xpBonus: number;
  readonly unlocked: boolean;
  readonly unlockedAt: string | null;
  readonly unlockHint: string | null;
}

export interface ReviewerMemberReviewItem {
  readonly id: string;
  readonly targetTitle: string;
  readonly targetHref: string | null;
  readonly rating5: number;
  readonly body: string;
  readonly pros: readonly string[];
  readonly cons: readonly string[];
  readonly verifiedPurchase: boolean;
  readonly verifiedLabel: string | null;
  readonly weightMultiplier: number;
  readonly helpfulCount: number;
  readonly superUpvoteCount: number;
  readonly createdAt: string;
}

export interface ReviewerExpertScoreItem {
  readonly id: string;
  readonly targetTitle: string;
  readonly targetHref: string | null;
  readonly sourceUrl: string | null;
  readonly sourceDomain: string | null;
  /** Stored 0-10 score passed strictly to <ExpertStarRating /> (never printed as /10). */
  readonly score10: number;
  readonly testedVariantNote: string | null;
  readonly publishedAt: string | null;
}

export interface ReviewerExpertSourceMeta {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly domain: string;
  readonly sourceKind: ExpertSourceKind;
  readonly citationCount: number;
  readonly labWeightMultiplier: number;
  readonly categoryCount: number;
}

export interface ReviewerMemberStats {
  readonly realReviews: number;
  readonly verifiedOrders: number;
  readonly helpfulVotes: number;
  readonly extensionPrices: number;
}

export interface ReviewerXpBreakdown {
  readonly verifiedReviews: number;
  readonly extensionPrices: number;
  readonly helpfulVotes: number;
  readonly spamReports: number;
}

export interface PublicReviewerProfile {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly bio: string | null;
  readonly profileKind: ReviewerProfileKind;
  readonly identityLevel: number;
  readonly identityLevelKey: ReviewerIdentityLevelKey;
  readonly trustXp: number;
  readonly level: number;
  readonly rankTier: ReviewerRankTier;
  readonly rankProgress: RankProgress;
  readonly reviewWeightVerified: number;
  readonly reviewWeightStandard: number;
  readonly createdAt: string;
  readonly memberStats: ReviewerMemberStats;
  readonly xpBreakdown: ReviewerXpBreakdown;
  readonly achievements: readonly ReviewerAchievementItem[];
  readonly recentReviews: readonly ReviewerMemberReviewItem[];
  readonly expertSource: ReviewerExpertSourceMeta | null;
  readonly recentExpertScores: readonly ReviewerExpertScoreItem[];
}

export interface InitiateExpertClaimResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly error?: string;
  readonly claim?: {
    readonly id: string;
    readonly slug: string;
    readonly method: ExpertClaimMethod;
    readonly status: 'pending';
    readonly verificationTarget: string;
    readonly txtRecordHint?: string;
    readonly createdAt: string;
  };
}
