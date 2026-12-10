import { getRateClient } from '@/lib/rate-api';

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
  readonly authenticated: boolean;
  readonly account: RewardAccountSummary | null;
  readonly epoch: RewardEpochSummary;
  readonly quests: readonly RewardQuestItem[];
  readonly ledger: readonly RewardLedgerEntry[];
  readonly rankPerks: readonly RankPerkRow[];
  readonly spendUtilities: readonly SpendUtilityItem[];
}

export interface RewardsQueryResult {
  readonly data: readonly Record<string, unknown>[] | null;
  readonly error: unknown;
}

export interface RewardsQueryBuilder {
  select: (cols: string) => RewardsQueryBuilder;
  eq: (col: string, val: unknown) => RewardsQueryBuilder;
  order: (col: string, opts?: { ascending?: boolean }) => RewardsQueryBuilder;
  limit: (n: number) => Promise<RewardsQueryResult>;
}

export interface RewardsSchemaReader {
  from: (table: string) => RewardsQueryBuilder;
}

const RANK_PERKS_TABLE: readonly RankPerkRow[] = Object.freeze([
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

const DEFAULT_QUEST_CATALOG: readonly RewardQuestItem[] = Object.freeze([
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

const DEFAULT_SPEND_UTILITIES: readonly SpendUtilityItem[] = Object.freeze([
  Object.freeze({ id: 'ai_link_check', costRate: 10 }),
  Object.freeze({ id: 'price_watch_30d', costRate: 50 }),
  Object.freeze({ id: 'export_csv_pdf', costRate: 15 }),
  Object.freeze({ id: 'super_upvote', costRate: 5 }),
  Object.freeze({ id: 'dos_ai_credit', costRate: 100 }),
]);

const DEFAULT_EPOCH: RewardEpochSummary = Object.freeze({
  epochNumber: 49,
  poolRate: 50000,
  status: 'open',
  startsAt: null,
  endsAt: null,
  fixedCap: true,
});

const VALID_TIERS = new Set<RewardRankTier>([
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
]);

const VALID_FREQUENCIES = new Set<QuestFrequency>([
  'daily',
  'weekly',
  'extension',
  'milestone',
]);

const VALID_LEDGER_TYPES = new Set<RewardLedgerEntryType>([
  'super_upvote',
  'weekly_pool',
  'bounty',
  'spam_bounty',
  'quest',
  'spend',
  'other',
]);

export function getRankPerksTable(): readonly RankPerkRow[] {
  return RANK_PERKS_TABLE;
}

export function getDefaultQuestCatalog(): readonly RewardQuestItem[] {
  return DEFAULT_QUEST_CATALOG;
}

export function getDefaultSpendUtilities(): readonly SpendUtilityItem[] {
  return DEFAULT_SPEND_UTILITIES;
}

function resolveIntlLocale(locale: string): string {
  const normalized = (locale || 'vi').trim().toLowerCase();
  if (normalized.startsWith('en')) return 'en-US';
  if (normalized.startsWith('cs')) return 'cs-CZ';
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
  const formatted = new Intl.NumberFormat(resolveIntlLocale(locale), {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(Math.abs(safe));
  if (safe < 0) return `-${formatted}`;
  if (options?.signed && safe > 0) return `+${formatted}`;
  return formatted;
}

export function isMissingRelationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const code =
    typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  if (code === 'PGRST205' || code === '42P01' || code === '404') {
    return true;
  }
  const status = typeof record.status === 'number' ? record.status : 0;
  if (status === 404) return true;
  const message =
    typeof record.message === 'string' ? record.message.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    message.includes('does not exist') ||
    message.includes('schema cache')
  );
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Object.is(parsed, -0) ? 0 : parsed;
  }
  return fallback;
}

function toSafeString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : fallback;
}

function normalizeTier(raw: unknown, trustXp: number): RewardRankTier {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as RewardRankTier;
    if (VALID_TIERS.has(lower)) return lower;
  }
  let matched: RewardRankTier = 'bronze';
  for (const row of RANK_PERKS_TABLE) {
    if (trustXp >= row.minXp) matched = row.tier;
  }
  return matched;
}

function resolveNextLevelXp(trustXp: number): number {
  for (const row of RANK_PERKS_TABLE) {
    if (row.minXp > trustXp) return row.minXp;
  }
  return Math.max(10000, Math.ceil((trustXp + 1000) / 1000) * 1000);
}

function resolveMaxEnergyForTier(tier: RewardRankTier): number {
  const row = RANK_PERKS_TABLE.find((item) => item.tier === tier);
  return row ? row.dailyEnergy : 10;
}

function normalizeFrequency(raw: unknown): QuestFrequency {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as QuestFrequency;
    if (VALID_FREQUENCIES.has(lower)) return lower;
  }
  return 'weekly';
}

function normalizeQuestStatus(
  raw: unknown,
  progress: number,
  target: number
): QuestStatus {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'claimed') return 'claimed';
    if (lower === 'completed') return 'completed';
  }
  return progress >= target && target > 0 ? 'completed' : 'active';
}

function normalizeLedgerType(raw: unknown): RewardLedgerEntryType {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as RewardLedgerEntryType;
    if (VALID_LEDGER_TYPES.has(lower)) return lower;
  }
  return 'other';
}

function mapEpochRow(row: Record<string, unknown>): RewardEpochSummary {
  const rawStatus = toSafeString(row.status, 'open').toLowerCase();
  const status: RewardEpochSummary['status'] =
    rawStatus === 'settling' || rawStatus === 'settled' ? rawStatus : 'open';
  return {
    epochNumber: Math.max(
      1,
      Math.floor(
        toFiniteNumber(row.epoch_number ?? row.id, DEFAULT_EPOCH.epochNumber)
      )
    ),
    poolRate: Math.max(
      0,
      toFiniteNumber(row.pool_rate ?? row.cap_rate, DEFAULT_EPOCH.poolRate)
    ),
    status,
    startsAt: toSafeString(row.starts_at) || null,
    endsAt: toSafeString(row.ends_at) || null,
    fixedCap: row.fixed_cap !== false,
  };
}

function mapQuestDefinitionRows(
  rows: readonly Record<string, unknown>[]
): RewardQuestItem[] {
  const out: RewardQuestItem[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const code = toSafeString(row.code ?? row.slug, `quest_${i + 1}`);
    const id = toSafeString(row.id, code);
    const target = Math.max(
      1,
      Math.floor(toFiniteNumber(row.target_count ?? row.target, 1))
    );
    out.push({
      id,
      code,
      frequency: normalizeFrequency(row.frequency ?? row.cadence),
      title: toSafeString(row.title ?? row.name, code),
      progress: 0,
      target,
      xpReward: Math.max(0, Math.floor(toFiniteNumber(row.xp_reward, 0))),
      rateReward: Math.max(0, toFiniteNumber(row.rate_reward, 0)),
      status: 'active',
    });
  }
  return out;
}

function mapAccountRow(row: Record<string, unknown>): RewardAccountSummary {
  const trustXp = Math.max(0, Math.floor(toFiniteNumber(row.trust_xp, 0)));
  const rankTier = normalizeTier(row.rank_tier ?? row.tier, trustXp);
  const energyMax = Math.max(
    1,
    Math.floor(
      toFiniteNumber(row.energy_max, resolveMaxEnergyForTier(rankTier))
    )
  );
  const energyCurrent = Math.max(
    0,
    Math.min(
      energyMax,
      Math.floor(toFiniteNumber(row.energy_current, energyMax))
    )
  );
  const rateAvailable = Math.max(0, toFiniteNumber(row.rate_available, 0));
  const rateLocked = Math.max(0, toFiniteNumber(row.rate_locked, 0));
  const level = Math.max(
    1,
    Math.floor(toFiniteNumber(row.level, Math.floor(trustXp / 300) + 1))
  );
  return {
    rankTier,
    level,
    trustXp,
    nextLevelXp: Math.max(
      trustXp + 1,
      Math.floor(toFiniteNumber(row.next_level_xp, resolveNextLevelXp(trustXp)))
    ),
    energyCurrent,
    energyMax,
    energyResetsAtUtc: toSafeString(row.energy_resets_at, '00:00'),
    rateAvailable,
    rateLocked,
    rateTotal: Number((rateAvailable + rateLocked).toFixed(2)),
  };
}

function mapLedgerRows(
  rows: readonly Record<string, unknown>[]
): RewardLedgerEntry[] {
  const out: RewardLedgerEntry[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    out.push({
      id: toSafeString(row.id, `ledger-${i}`),
      createdAt: toSafeString(row.created_at, new Date(0).toISOString()),
      description: toSafeString(
        row.description ?? row.memo ?? row.reason,
        'RATE activity'
      ),
      entryType: normalizeLedgerType(row.entry_type ?? row.kind),
      deltaRate: toFiniteNumber(row.delta_rate ?? row.amount, 0),
      balanceAfter:
        row.balance_after === null || row.balance_after === undefined
          ? null
          : toFiniteNumber(row.balance_after, 0),
    });
  }
  return out;
}

function resolveDefaultPublicClient(): RewardsSchemaReader | null {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) {
    return null;
  }
  try {
    return getRateClient() as unknown as RewardsSchemaReader;
  } catch {
    return null;
  }
}

export async function getRewardsHubSummary(options?: {
  userId?: string | null;
  rateClient?: RewardsSchemaReader | null;
  publicClient?: RewardsSchemaReader | null;
}): Promise<RewardsHubSummary> {
  const publicClient =
    options?.publicClient !== undefined
      ? options.publicClient
      : resolveDefaultPublicClient();
  const userId =
    typeof options?.userId === 'string' && options.userId.trim().length > 0
      ? options.userId.trim()
      : null;
  const authedClient = userId ? (options?.rateClient ?? null) : null;

  let liveSchema = false;
  let epoch: RewardEpochSummary = DEFAULT_EPOCH;
  let quests: RewardQuestItem[] = [...DEFAULT_QUEST_CATALOG];

  if (publicClient) {
    const [epochRes, questRes] = await Promise.all([
      Promise.resolve()
        .then(() =>
          publicClient
            .from('reward_epochs')
            .select(
              'id, epoch_number, pool_rate, cap_rate, status, starts_at, ends_at, fixed_cap'
            )
            .eq('status', 'open')
            .order('epoch_number', { ascending: false })
            .limit(1)
        )
        .catch((err) => ({ data: null, error: err })),
      Promise.resolve()
        .then(() =>
          publicClient
            .from('quest_definitions')
            .select(
              'id, code, slug, title, name, frequency, cadence, target_count, target, xp_reward, rate_reward, is_active'
            )
            .eq('is_active', true)
            .order('sort_order', { ascending: true })
            .limit(20)
        )
        .catch((err) => ({ data: null, error: err })),
    ]);

    if (!epochRes.error && Array.isArray(epochRes.data)) {
      liveSchema = true;
      if (epochRes.data.length > 0 && epochRes.data[0]) {
        epoch = mapEpochRow(epochRes.data[0]);
      }
    } else if (epochRes.error && !isMissingRelationError(epochRes.error)) {
      // Fail open to default epoch on transient read errors.
    }

    if (!questRes.error && Array.isArray(questRes.data)) {
      liveSchema = true;
      if (questRes.data.length > 0) {
        quests = mapQuestDefinitionRows(questRes.data);
      }
    }
  }

  let account: RewardAccountSummary | null = null;
  let ledger: RewardLedgerEntry[] = [];

  if (userId && authedClient) {
    const [accountRes, profileQuestsRes, ledgerRes] = await Promise.all([
      Promise.resolve()
        .then(() =>
          authedClient
            .from('reward_accounts')
            .select(
              'rank_tier, tier, level, trust_xp, next_level_xp, energy_current, energy_max, energy_resets_at, rate_available, rate_locked'
            )
            .eq('user_id', userId)
            .limit(1)
        )
        .catch((err) => ({ data: null, error: err })),
      Promise.resolve()
        .then(() =>
          authedClient
            .from('profile_quests')
            .select('quest_id, quest_code, progress, target, status')
            .eq('user_id', userId)
            .limit(50)
        )
        .catch((err) => ({ data: null, error: err })),
      Promise.resolve()
        .then(() =>
          authedClient
            .from('reward_ledger')
            .select(
              'id, created_at, description, memo, reason, entry_type, kind, delta_rate, amount, balance_after'
            )
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(25)
        )
        .catch((err) => ({ data: null, error: err })),
    ]);

    if (!accountRes.error && Array.isArray(accountRes.data)) {
      liveSchema = true;
      if (accountRes.data.length > 0 && accountRes.data[0]) {
        account = mapAccountRow(accountRes.data[0]);
      }
    }

    if (
      !profileQuestsRes.error &&
      Array.isArray(profileQuestsRes.data) &&
      profileQuestsRes.data.length > 0
    ) {
      liveSchema = true;
      const byQuestKey = new Map<string, Record<string, unknown>>();
      for (const row of profileQuestsRes.data) {
        const qId = toSafeString(row.quest_id);
        const qCode = toSafeString(row.quest_code);
        if (qId) byQuestKey.set(qId, row);
        if (qCode) byQuestKey.set(qCode, row);
      }
      quests = quests.map((quest) => {
        const match = byQuestKey.get(quest.id) ?? byQuestKey.get(quest.code);
        if (!match) return quest;
        const target = Math.max(
          1,
          Math.floor(toFiniteNumber(match.target, quest.target))
        );
        const progress = Math.max(
          0,
          Math.min(target, Math.floor(toFiniteNumber(match.progress, 0)))
        );
        return {
          ...quest,
          progress,
          target,
          status: normalizeQuestStatus(match.status, progress, target),
        };
      });
    }

    if (!ledgerRes.error && Array.isArray(ledgerRes.data)) {
      liveSchema = true;
      ledger = mapLedgerRows(ledgerRes.data);
    }
  }

  return {
    ok: true,
    liveSchema,
    authenticated: Boolean(userId),
    account,
    epoch,
    quests,
    ledger,
    rankPerks: RANK_PERKS_TABLE,
    spendUtilities: DEFAULT_SPEND_UTILITIES,
  };
}
