import { getRateClient } from '@/lib/rate-api';
import {
  DEFAULT_QUEST_CATALOG,
  DEFAULT_REWARD_EPOCH,
  DEFAULT_SPEND_UTILITIES,
  RANK_PERKS_TABLE,
  formatRateAmount,
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type QuestFrequency,
  type QuestStatus,
  type RankPerkRow,
  type RewardAccountSummary,
  type RewardEpochSummary,
  type RewardLedgerEntry,
  type RewardLedgerEntryType,
  type RewardQuestItem,
  type RewardRankTier,
  type RewardsHubSummary,
  type SpendUtilityItem,
} from '@/lib/rewards-hub-shared';

export {
  formatRateAmount,
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type QuestFrequency,
  type QuestStatus,
  type RankPerkRow,
  type RewardAccountSummary,
  type RewardEpochSummary,
  type RewardLedgerEntry,
  type RewardLedgerEntryType,
  type RewardQuestItem,
  type RewardRankTier,
  type RewardsHubSummary,
  type SpendUtilityItem,
};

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
        toFiniteNumber(
          row.epoch_number ?? row.id,
          DEFAULT_REWARD_EPOCH.epochNumber
        )
      )
    ),
    poolRate: Math.max(
      0,
      toFiniteNumber(
        row.pool_rate ?? row.cap_rate,
        DEFAULT_REWARD_EPOCH.poolRate
      )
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
  let epoch: RewardEpochSummary = DEFAULT_REWARD_EPOCH;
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
