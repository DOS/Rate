export type RewardRankTier =
  'bronze' | 'silver' | 'gold' | 'platinum' | 'diamond';

export interface RankPerkRow {
  readonly tier: RewardRankTier;
  readonly minLevel: number;
  readonly minXp: number;
  readonly dailyEnergy: number;
  readonly standardWeight: number;
  readonly verifiedWeight: number;
}

export type QuestFrequency = 'daily' | 'weekly' | 'extension' | 'milestone';
export type QuestStatus = 'active' | 'completed' | 'claimed';

export interface RewardQuestItem {
  readonly id: string;
  readonly code: string;
  readonly frequency: QuestFrequency;
  readonly title: string;
  readonly progress: number;
  readonly target: number;
  readonly xpReward: number;
  readonly rateReward: number;
  readonly status: QuestStatus;
}

export interface RewardEpochSummary {
  readonly epochNumber: number;
  readonly poolRate: number;
  readonly status: 'open' | 'settling' | 'settled';
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly fixedCap: boolean;
}

export interface RewardAccountSummary {
  readonly rankTier: RewardRankTier;
  readonly level: number;
  readonly trustXp: number;
  readonly nextLevelXp: number;
  readonly energyCurrent: number;
  readonly energyMax: number;
  readonly energyResetsAtUtc: string;
  readonly rateAvailable: number;
  readonly rateLocked: number;
  readonly rateTotal: number;
}

export type RewardLedgerEntryType =
  | 'super_upvote'
  | 'weekly_pool'
  | 'bounty'
  | 'spam_bounty'
  | 'quest'
  | 'spend'
  | 'other';

export interface RewardLedgerEntry {
  readonly id: string;
  readonly createdAt: string;
  readonly description: string;
  readonly entryType: RewardLedgerEntryType;
  readonly deltaRate: number;
  readonly balanceAfter: number | null;
}

export interface SpendUtilityItem {
  readonly id:
    | 'ai_link_check'
    | 'price_watch_30d'
    | 'export_csv_pdf'
    | 'super_upvote'
    | 'dos_ai_credit';
  readonly costRate: number;
}

export interface RewardsHubSummary {
  readonly ok: true;
  readonly liveSchema: boolean;
  readonly degraded?: boolean;
  readonly epochDegraded?: boolean;
  readonly questsDegraded?: boolean;
  readonly authenticated: boolean;
  readonly account: RewardAccountSummary | null;
  readonly epoch: RewardEpochSummary;
  readonly quests: readonly RewardQuestItem[];
  readonly ledger: readonly RewardLedgerEntry[];
  readonly rankPerks: readonly RankPerkRow[];
  readonly spendUtilities: readonly SpendUtilityItem[];
}

export const RANK_PERKS_TABLE: readonly RankPerkRow[] = Object.freeze([
  Object.freeze({
    tier: 'bronze',
    minLevel: 1,
    minXp: 0,
    dailyEnergy: 10,
    standardWeight: 1.0,
    verifiedWeight: 2.5,
  }),
  Object.freeze({
    tier: 'silver',
    minLevel: 6,
    minXp: 1000,
    dailyEnergy: 15,
    standardWeight: 1.5,
    verifiedWeight: 2.5,
  }),
  Object.freeze({
    tier: 'gold',
    minLevel: 12,
    minXp: 3000,
    dailyEnergy: 20,
    standardWeight: 1.5,
    verifiedWeight: 3.0,
  }),
  Object.freeze({
    tier: 'platinum',
    minLevel: 18,
    minXp: 5000,
    dailyEnergy: 25,
    standardWeight: 1.5,
    verifiedWeight: 3.0,
  }),
  Object.freeze({
    tier: 'diamond',
    minLevel: 25,
    minXp: 10000,
    dailyEnergy: 30,
    standardWeight: 1.5,
    verifiedWeight: 3.0,
  }),
]);

export const DEFAULT_QUEST_CATALOG: readonly RewardQuestItem[] = Object.freeze([
  Object.freeze({
    id: 'quest-weekly-verified-review',
    code: 'weekly_verified_review',
    frequency: 'weekly',
    title: 'Write 1 verified review',
    progress: 0,
    target: 1,
    xpReward: 120,
    rateReward: 0,
    status: 'active',
  }),
  Object.freeze({
    id: 'quest-extension-price-obs',
    code: 'extension_price_obs_10',
    frequency: 'extension',
    title: 'Contribute 10 passive price observations via Rate Extension',
    progress: 0,
    target: 10,
    xpReward: 80,
    rateReward: 0,
    status: 'active',
  }),
  Object.freeze({
    id: 'quest-daily-helpful-votes',
    code: 'daily_helpful_votes_5',
    frequency: 'daily',
    title: 'Cast 5 helpful review votes',
    progress: 0,
    target: 5,
    xpReward: 25,
    rateReward: 0,
    status: 'active',
  }),
  Object.freeze({
    id: 'quest-milestone-answer-request',
    code: 'milestone_answer_request_1',
    frequency: 'milestone',
    title: 'Answer 1 community review request',
    progress: 0,
    target: 1,
    xpReward: 150,
    rateReward: 0,
    status: 'active',
  }),
]);

export const DEFAULT_SPEND_UTILITIES: readonly SpendUtilityItem[] =
  Object.freeze([
    Object.freeze({ id: 'ai_link_check', costRate: 10 }),
    Object.freeze({ id: 'price_watch_30d', costRate: 50 }),
    Object.freeze({ id: 'export_csv_pdf', costRate: 15 }),
    Object.freeze({ id: 'super_upvote', costRate: 5 }),
    Object.freeze({ id: 'dos_ai_credit', costRate: 100 }),
  ]);

export const DEFAULT_REWARD_EPOCH: RewardEpochSummary = Object.freeze({
  epochNumber: 49,
  poolRate: 50000,
  status: 'open',
  startsAt: null,
  endsAt: null,
  fixedCap: true,
});

export function getRankPerksTable(): readonly RankPerkRow[] {
  return RANK_PERKS_TABLE;
}

export function getDefaultQuestCatalog(): readonly RewardQuestItem[] {
  return DEFAULT_QUEST_CATALOG;
}

export function getDefaultSpendUtilities(): readonly SpendUtilityItem[] {
  return DEFAULT_SPEND_UTILITIES;
}

export function resolveRewardsIntlLocale(locale: string): string {
  const normalized = (locale || 'vi').trim().toLowerCase();
  if (normalized.startsWith('en')) return 'en-US';
  return 'vi-VN';
}

export function formatRateAmount(
  value: number,
  locale: string,
  options?: { signed?: boolean; decimals?: number }
): string {
  const safe = Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : 0;
  const decimals =
    typeof options?.decimals === 'number' &&
    Number.isInteger(options.decimals) &&
    options.decimals >= 0 &&
    options.decimals <= 4
      ? options.decimals
      : Number.isInteger(safe)
        ? 0
        : 2;
  const formatted = new Intl.NumberFormat(resolveRewardsIntlLocale(locale), {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(Math.abs(safe));
  if (safe < 0) return `-${formatted}`;
  if (options?.signed && safe > 0) return `+${formatted}`;
  return formatted;
}
