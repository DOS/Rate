import { isPlainRecord, safeIsArray } from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { createLogger } from '@/lib/logger';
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
  readonly status?: number | null;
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

const log = createLogger('server.rate.rewards-hub');

function safeReadOwnObjectProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!target || typeof target !== 'object' || safeIsArray(target)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(target, key);
    return {
      ok: true,
      present,
      value: present ? (target as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | undefined;
} {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

interface NormalizedRewardsQueryResponse {
  readonly data: readonly Record<string, unknown>[] | null;
  readonly error: unknown;
  readonly status: number | undefined;
  readonly hasError: boolean;
  readonly isServerStatusFailure: boolean;
}

function normalizeRewardsQueryResponse(
  raw: unknown
): NormalizedRewardsQueryResponse {
  if (!isPlainRecord(raw)) {
    return {
      data: null,
      error: { message: 'Malformed database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const statusProp = safeReadOwnObjectProp(raw, 'status');
  const errorProp = safeReadOwnObjectProp(raw, 'error');
  const dataProp = safeReadOwnObjectProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      data: null,
      error: { message: 'Unreadable database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      error: { message: 'Empty database response envelope' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (rawStatus === 0) {
    return {
      data: null,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : { status: 0, message: 'PostgREST transport failure (HTTP 0).' },
      status: 0,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      data: null,
      error: { message: 'Invalid database HTTP status' },
      status: undefined,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  const status = parsedStatus.status;
  if (status === 204 || (status !== undefined && status >= 500)) {
    return {
      data: null,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (rawError !== null && rawError !== undefined) {
    let errIsServerStatus = false;
    if (typeof rawError === 'object' && !safeIsArray(rawError)) {
      const errStatusProp = safeReadOwnObjectProp(rawError, 'status');
      if (!errStatusProp.ok) {
        errIsServerStatus = true;
      } else if (errStatusProp.present) {
        if (errStatusProp.value === 0) {
          errIsServerStatus = true;
        } else {
          const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
          if (
            !parsedErrStatus.ok ||
            parsedErrStatus.status === 204 ||
            (parsedErrStatus.status !== undefined &&
              parsedErrStatus.status >= 500)
          ) {
            errIsServerStatus = true;
          }
        }
      }
    }
    return {
      data: null,
      error: rawError,
      status,
      hasError: true,
      isServerStatusFailure: errIsServerStatus,
    };
  }
  if (status !== undefined && status >= 400) {
    return {
      data: null,
      error: { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  if (!dataProp.present || !safeIsArray(dataProp.value)) {
    return {
      data: null,
      error: { message: 'Malformed database response data' },
      status,
      hasError: true,
      isServerStatusFailure: true,
    };
  }
  return {
    data: dataProp.value as readonly Record<string, unknown>[],
    error: null,
    status,
    hasError: false,
    isServerStatusFailure: false,
  };
}

export function isMissingRelationError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (!error || typeof error !== 'object' || safeIsArray(error)) return false;
  const nameProp = safeReadOwnObjectProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const errStatusProp = safeReadOwnObjectProp(error, 'status');
  if (!errStatusProp.ok) return false;
  let errStatus: number | undefined;
  if (errStatusProp.present) {
    if (errStatusProp.value === 0) return false;
    const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
    if (
      !parsedErrStatus.ok ||
      parsedErrStatus.status === 204 ||
      (parsedErrStatus.status !== undefined && parsedErrStatus.status >= 500)
    ) {
      return false;
    }
    errStatus = parsedErrStatus.status;
  }
  let resStatus: number | undefined;
  if (responseStatus !== undefined) {
    if (responseStatus === 0) return false;
    const parsedResStatus = parseEnvelopeHttpStatus(responseStatus);
    if (
      !parsedResStatus.ok ||
      parsedResStatus.status === 204 ||
      (parsedResStatus.status !== undefined && parsedResStatus.status >= 500)
    ) {
      return false;
    }
    resStatus = parsedResStatus.status;
  }
  const codeProp = safeReadOwnObjectProp(error, 'code');
  if (!codeProp.ok) return false;
  const msgProp = safeReadOwnObjectProp(error, 'message');
  if (!msgProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (code === 'PGRST205' || code === '42P01' || code === '404') {
    return true;
  }
  // Any other explicit Postgres/PostgREST error code (e.g. PGRST002 503 outage,
  // 26000 prepared statement missing, 3D000 database missing, 42703 column
  // drift, 57014 timeout) is not a pre-rollout missing relation.
  if (code) {
    return false;
  }
  const effectiveStatus = errStatus ?? resStatus;
  if (effectiveStatus === 404) return true;
  let rawMessage: unknown = msgProp.present ? msgProp.value : undefined;
  if (rawMessage === undefined) {
    try {
      if (error instanceof Error) {
        rawMessage = error.message;
      }
    } catch {
      return false;
    }
  }
  const message =
    typeof rawMessage === 'string' ? rawMessage.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    message.includes('could not find the relation') ||
    ((message.includes('relation') || message.includes('table')) &&
      (message.includes('does not exist') ||
        (message.includes('could not find') &&
          (message.includes('in the schema cache') ||
            message.includes('in schema cache') ||
            message.includes('from the schema cache') ||
            message.includes('from schema cache')))))
  );
}

function logDegradedRead(table: string, error: unknown): void {
  const codeProp = safeReadOwnObjectProp(error, 'code');
  const statusProp = safeReadOwnObjectProp(error, 'status');
  const msgProp = safeReadOwnObjectProp(error, 'message');
  const code =
    codeProp.ok && typeof codeProp.value === 'string'
      ? codeProp.value
      : undefined;
  const status =
    statusProp.ok && typeof statusProp.value === 'number'
      ? statusProp.value
      : undefined;
  let message = '[unserializable error]';
  let isErrInstance = false;
  try {
    isErrInstance = error instanceof Error;
  } catch {
    isErrInstance = false;
  }
  if (isErrInstance) {
    try {
      message =
        typeof (error as Error).message === 'string'
          ? (error as Error).message
          : '[unserializable error]';
    } catch {
      message = '[unserializable error]';
    }
  } else if (msgProp.ok && typeof msgProp.value === 'string') {
    message = msgProp.value;
  } else {
    try {
      message = String(error);
    } catch {
      message = '[unserializable error]';
    }
  }
  log.warn('getRewardsHubSummary read failed', {
    table,
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    message,
  });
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
    const lower = raw.trim().toLowerCase();
    if (lower === 'epoch_mint') return 'weekly_pool';
    if (lower === 'super_upvote_send' || lower === 'super_upvote_receive') {
      return 'super_upvote';
    }
    if (
      lower === 'bounty_payout' ||
      lower === 'bounty_lock' ||
      lower === 'bounty_refund'
    ) {
      return 'bounty';
    }
    if (
      lower === 'spend_feature' ||
      lower === 'spend_utility' ||
      lower === 'platform_fee' ||
      lower === 'stake_lock' ||
      lower === 'stake_forfeit'
    ) {
      return 'spend';
    }
    if (VALID_LEDGER_TYPES.has(lower as RewardLedgerEntryType)) {
      return lower as RewardLedgerEntryType;
    }
  }
  return 'other';
}

function parseEpochNumber(row: Record<string, unknown>): number {
  const key = toSafeString(row.epoch_key);
  if (key) {
    const match = /(\d+)$/.exec(key);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) return parsed;
    }
  }
  return Math.max(
    1,
    Math.floor(
      toFiniteNumber(row.epoch_number, DEFAULT_REWARD_EPOCH.epochNumber)
    )
  );
}

function mapEpochRow(row: Record<string, unknown>): RewardEpochSummary {
  const rawStatus = toSafeString(row.status, 'open').toLowerCase();
  const status: RewardEpochSummary['status'] =
    rawStatus === 'settling'
      ? 'settling'
      : rawStatus === 'settled' || rawStatus === 'closed'
        ? 'settled'
        : 'open';
  return {
    epochNumber: parseEpochNumber(row),
    poolRate: Math.max(
      0,
      toFiniteNumber(
        row.cap_rate ?? row.pool_rate,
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
    const frequency: QuestFrequency =
      code === 'weekly_extension_checks'
        ? 'extension'
        : normalizeFrequency(row.frequency ?? row.cadence);
    const title = toSafeString(
      row.title_en ?? row.title ?? row.title_vi ?? row.name,
      code
    );
    out.push({
      id,
      code,
      frequency,
      title,
      progress: 0,
      target,
      xpReward: Math.max(0, Math.floor(toFiniteNumber(row.xp_reward, 0))),
      rateReward: Math.max(0, toFiniteNumber(row.rate_reward, 0)),
      status: 'active',
    });
  }
  return out;
}

function formatResetUtc(raw: unknown): string {
  const str = toSafeString(raw);
  if (!str) return '00:00';
  if (/^\d{2}:\d{2}$/.test(str)) return str;
  const date = new Date(str);
  if (Number.isNaN(date.getTime())) return '00:00';
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function mapAccountRow(
  profileRow: Record<string, unknown> | null,
  accountRow: Record<string, unknown> | null
): RewardAccountSummary {
  const p = profileRow ?? {};
  const a = accountRow ?? {};
  const trustXp = Math.max(
    0,
    Math.floor(toFiniteNumber(p.trust_xp ?? a.trust_xp, 0))
  );
  const rankTier = normalizeTier(p.rank_tier ?? a.rank_tier ?? a.tier, trustXp);
  const energyMax = Math.max(
    1,
    Math.floor(
      toFiniteNumber(
        p.energy_max ?? a.energy_max,
        resolveMaxEnergyForTier(rankTier)
      )
    )
  );
  const energyCurrent = Math.max(
    0,
    Math.min(
      energyMax,
      Math.floor(
        toFiniteNumber(p.energy_current ?? a.energy_current, energyMax)
      )
    )
  );
  const rateAvailable = Math.max(
    0,
    toFiniteNumber(a.balance_rate ?? a.rate_available, 0)
  );
  const rateLocked = Math.max(
    0,
    toFiniteNumber(a.locked_stake_rate ?? a.rate_locked, 0)
  );
  const level = Math.max(
    1,
    Math.floor(
      toFiniteNumber(p.level ?? a.level, Math.floor(trustXp / 300) + 1)
    )
  );
  return {
    rankTier,
    level,
    trustXp,
    nextLevelXp: Math.max(
      trustXp + 1,
      Math.floor(toFiniteNumber(a.next_level_xp, resolveNextLevelXp(trustXp)))
    ),
    energyCurrent,
    energyMax,
    energyResetsAtUtc: formatResetUtc(p.energy_reset_at ?? a.energy_resets_at),
    rateAvailable,
    rateLocked,
    rateTotal: Number((rateAvailable + rateLocked).toFixed(2)),
  };
}

function defaultLedgerDescription(entryType: RewardLedgerEntryType): string {
  switch (entryType) {
    case 'super_upvote':
      return 'Super Upvote';
    case 'weekly_pool':
      return 'Weekly pool payout';
    case 'bounty':
      return 'Review bounty';
    case 'spam_bounty':
      return 'Spam bounty';
    case 'quest':
      return 'Quest reward';
    case 'spend':
      return 'RATE utility spend';
    default:
      return 'RATE activity';
  }
}

function resolveLedgerDescription(
  row: Record<string, unknown>,
  entryType: RewardLedgerEntryType
): string {
  const direct = toSafeString(row.description ?? row.memo ?? row.reason);
  if (direct) return direct;
  if (
    row.metadata &&
    typeof row.metadata === 'object' &&
    !Array.isArray(row.metadata)
  ) {
    const meta = row.metadata as Record<string, unknown>;
    const fromMeta = toSafeString(meta.description ?? meta.memo ?? meta.reason);
    if (fromMeta) return fromMeta;
  }
  return defaultLedgerDescription(entryType);
}

function mapLedgerRows(
  rows: readonly Record<string, unknown>[]
): RewardLedgerEntry[] {
  const out: RewardLedgerEntry[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const entryType = normalizeLedgerType(row.entry_type ?? row.kind);
    out.push({
      id: toSafeString(row.id, `ledger-${i}`),
      createdAt: toSafeString(row.created_at, new Date(0).toISOString()),
      description: resolveLedgerDescription(row, entryType),
      entryType,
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
  let degraded = false;
  let epochDegraded = false;
  let questsDegraded = false;
  let epoch: RewardEpochSummary = DEFAULT_REWARD_EPOCH;
  let quests: RewardQuestItem[] = [...DEFAULT_QUEST_CATALOG];

  if (!publicClient) {
    degraded = true;
    epochDegraded = true;
    questsDegraded = true;
    log.warn('getRewardsHubSummary public client unavailable');
  } else {
    const [rawEpochRes, rawQuestRes] = await Promise.all([
      Promise.resolve()
        .then(() =>
          publicClient
            .from('reward_epochs')
            .select(
              'id, epoch_key, cap_rate, distributed_rate, status, starts_at, ends_at'
            )
            .eq('status', 'open')
            .order('starts_at', { ascending: false })
            .limit(1)
        )
        .catch((err) => ({ data: null, error: err })),
      Promise.resolve()
        .then(() =>
          publicClient
            .from('quest_definitions')
            .select(
              'code, cadence, title_en, title_vi, target_count, xp_reward, is_active'
            )
            .eq('is_active', true)
            .order('code', { ascending: true })
            .limit(20)
        )
        .catch((err) => ({ data: null, error: err })),
    ]);

    const epochRes = normalizeRewardsQueryResponse(rawEpochRes);
    const questRes = normalizeRewardsQueryResponse(rawQuestRes);

    if (!epochRes.hasError && Array.isArray(epochRes.data)) {
      liveSchema = true;
      if (epochRes.data.length > 0 && epochRes.data[0]) {
        epoch = mapEpochRow(epochRes.data[0]);
      }
    } else if (epochRes.hasError) {
      if (
        epochRes.isServerStatusFailure ||
        !isMissingRelationError(epochRes.error, epochRes.status)
      ) {
        degraded = true;
        epochDegraded = true;
        logDegradedRead('reward_epochs', epochRes.error);
      }
    } else {
      degraded = true;
      epochDegraded = true;
      log.warn('getRewardsHubSummary returned invalid data', {
        table: 'reward_epochs',
      });
    }

    if (!questRes.hasError && Array.isArray(questRes.data)) {
      liveSchema = true;
      if (questRes.data.length > 0) {
        quests = mapQuestDefinitionRows(questRes.data);
      }
    } else if (questRes.hasError) {
      if (
        questRes.isServerStatusFailure ||
        !isMissingRelationError(questRes.error, questRes.status)
      ) {
        degraded = true;
        questsDegraded = true;
        logDegradedRead('quest_definitions', questRes.error);
      }
    } else {
      degraded = true;
      questsDegraded = true;
      log.warn('getRewardsHubSummary returned invalid data', {
        table: 'quest_definitions',
      });
    }
  }

  let account: RewardAccountSummary | null = null;
  let ledger: RewardLedgerEntry[] = [];

  if (userId && authedClient) {
    const rawBindingRes = await Promise.resolve()
      .then(() =>
        authedClient
          .from('reviewer_profile_bindings')
          .select('profile_id')
          .eq('user_id', userId)
          .limit(1)
      )
      .catch((err) => ({ data: null, error: err }));

    const bindingRes = normalizeRewardsQueryResponse(rawBindingRes);

    const profileId =
      !bindingRes.hasError &&
      Array.isArray(bindingRes.data) &&
      bindingRes.data.length > 0 &&
      bindingRes.data[0]
        ? toSafeString(bindingRes.data[0].profile_id)
        : '';

    if (!bindingRes.hasError && Array.isArray(bindingRes.data)) {
      liveSchema = true;
    } else if (bindingRes.hasError) {
      if (
        bindingRes.isServerStatusFailure ||
        !isMissingRelationError(bindingRes.error, bindingRes.status)
      ) {
        degraded = true;
        questsDegraded = true;
        logDegradedRead('reviewer_profile_bindings', bindingRes.error);
      }
    } else {
      degraded = true;
      questsDegraded = true;
      log.warn('getRewardsHubSummary returned invalid data', {
        table: 'reviewer_profile_bindings',
      });
    }

    if (profileId) {
      const [rawProfileRes, rawAccountRes, rawProfileQuestsRes, rawLedgerRes] =
        await Promise.all([
          Promise.resolve()
            .then(() =>
              authedClient
                .from('reviewer_profiles')
                .select(
                  'id, rank_tier, level, trust_xp, energy_current, energy_max, energy_reset_at'
                )
                .eq('id', profileId)
                .limit(1)
            )
            .catch((err) => ({ data: null, error: err })),
          Promise.resolve()
            .then(() =>
              authedClient
                .from('reward_accounts')
                .select(
                  'profile_id, balance_rate, locked_stake_rate, lifetime_earned_rate, lifetime_spent_rate'
                )
                .eq('profile_id', profileId)
                .limit(1)
            )
            .catch((err) => ({ data: null, error: err })),
          Promise.resolve()
            .then(() =>
              authedClient
                .from('profile_quests')
                .select('quest_code, period_key, progress, completed_at')
                .eq('profile_id', profileId)
                .order('period_key', { ascending: false })
                .limit(50)
            )
            .catch((err) => ({ data: null, error: err })),
          Promise.resolve()
            .then(() =>
              authedClient
                .from('reward_ledger')
                .select(
                  'id, created_at, entry_type, delta_rate, balance_after, metadata'
                )
                .eq('profile_id', profileId)
                .order('created_at', { ascending: false })
                .limit(25)
            )
            .catch((err) => ({ data: null, error: err })),
        ]);

      const profileRes = normalizeRewardsQueryResponse(rawProfileRes);
      const accountRes = normalizeRewardsQueryResponse(rawAccountRes);
      const profileQuestsRes =
        normalizeRewardsQueryResponse(rawProfileQuestsRes);
      const ledgerRes = normalizeRewardsQueryResponse(rawLedgerRes);

      if (profileRes.hasError) {
        if (
          profileRes.isServerStatusFailure ||
          !isMissingRelationError(profileRes.error, profileRes.status)
        ) {
          degraded = true;
          logDegradedRead('reviewer_profiles', profileRes.error);
        }
      } else if (!Array.isArray(profileRes.data)) {
        degraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'reviewer_profiles',
        });
      }

      if (accountRes.hasError) {
        if (
          accountRes.isServerStatusFailure ||
          !isMissingRelationError(accountRes.error, accountRes.status)
        ) {
          degraded = true;
          logDegradedRead('reward_accounts', accountRes.error);
        }
      } else if (!Array.isArray(accountRes.data)) {
        degraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'reward_accounts',
        });
      }

      const profileRow =
        !profileRes.hasError &&
        Array.isArray(profileRes.data) &&
        profileRes.data.length > 0
          ? (profileRes.data[0] ?? null)
          : null;
      const accountRow =
        !accountRes.hasError &&
        Array.isArray(accountRes.data) &&
        accountRes.data.length > 0
          ? (accountRes.data[0] ?? null)
          : null;

      if (profileRow || accountRow) {
        liveSchema = true;
        account = mapAccountRow(profileRow, accountRow);
      }

      if (profileQuestsRes.hasError) {
        if (
          profileQuestsRes.isServerStatusFailure ||
          !isMissingRelationError(
            profileQuestsRes.error,
            profileQuestsRes.status
          )
        ) {
          degraded = true;
          questsDegraded = true;
          logDegradedRead('profile_quests', profileQuestsRes.error);
        }
      } else if (!Array.isArray(profileQuestsRes.data)) {
        degraded = true;
        questsDegraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'profile_quests',
        });
      } else if (profileQuestsRes.data.length > 0) {
        liveSchema = true;
        const byQuestKey = new Map<string, Record<string, unknown>>();
        for (const row of profileQuestsRes.data) {
          const qCode = toSafeString(row.quest_code);
          if (!qCode) continue;
          const existing = byQuestKey.get(qCode);
          if (!existing) {
            byQuestKey.set(qCode, row);
            continue;
          }
          const nextPeriod = toSafeString(row.period_key);
          const prevPeriod = toSafeString(existing.period_key);
          if (nextPeriod > prevPeriod) {
            byQuestKey.set(qCode, row);
          }
        }
        quests = quests.map((quest) => {
          const match = byQuestKey.get(quest.code) ?? byQuestKey.get(quest.id);
          if (!match) return quest;
          const target = Math.max(1, quest.target);
          const progress = Math.max(
            0,
            Math.min(target, Math.floor(toFiniteNumber(match.progress, 0)))
          );
          const status = match.completed_at
            ? 'completed'
            : normalizeQuestStatus(match.status, progress, target);
          return {
            ...quest,
            progress,
            target,
            status,
          };
        });
      }

      if (!ledgerRes.hasError && Array.isArray(ledgerRes.data)) {
        liveSchema = true;
        ledger = mapLedgerRows(ledgerRes.data);
      } else if (ledgerRes.hasError) {
        if (
          ledgerRes.isServerStatusFailure ||
          !isMissingRelationError(ledgerRes.error, ledgerRes.status)
        ) {
          degraded = true;
          logDegradedRead('reward_ledger', ledgerRes.error);
        }
      } else {
        degraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'reward_ledger',
        });
      }
    }
  }

  return {
    ok: true,
    liveSchema,
    degraded,
    epochDegraded,
    questsDegraded,
    authenticated: Boolean(userId),
    account,
    epoch,
    quests,
    ledger,
    rankPerks: RANK_PERKS_TABLE,
    spendUtilities: DEFAULT_SPEND_UTILITIES,
  };
}
