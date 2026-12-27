import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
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

const POSTGREST_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;
const MAX_STATUS_STRING_LENGTH = 16;

function hasOwnProtoKey(target: object): boolean {
  const keys = Reflect.ownKeys(target);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === '__proto__') {
      return true;
    }
  }
  return Object.prototype.hasOwnProperty.call(target, '__proto__');
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    return !hasOwnProtoKey(value);
  } catch {
    return false;
  }
}

function isReadableOwnDescriptor(
  desc: PropertyDescriptor
):
  | { readonly readable: true; readonly isData: boolean }
  | { readonly readable: false } {
  if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
    return { readable: true, isData: true };
  }
  if (
    Object.prototype.hasOwnProperty.call(desc, 'get') &&
    typeof desc.get === 'function'
  ) {
    return { readable: true, isData: false };
  }
  return { readable: false };
}

/** @internal Exported for unit tests. */
export function safeReadOwnObjectProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!target || typeof target !== 'object' || safeIsArray(target)) {
    return { ok: false };
  }
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const check = isReadableOwnDescriptor(desc);
    if (!check.readable) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: check.isData
        ? desc.value
        : (target as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

/** @internal Exported for unit tests. */
export function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | undefined;
} {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) {
      return { ok: false, status: undefined };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: undefined };
    }
    const trimmed = raw.trim();
    if (POSTGREST_STATUS_STR_RE.test(trimmed)) {
      return { ok: true, status: Number(trimmed) };
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

function isNonActionableEnvelopeStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 429 ||
      status >= 500)
  );
}

function isNonActionableErrorStatus(status: number | undefined): boolean {
  return (
    status !== undefined && (status < 400 || status === 429 || status >= 500)
  );
}

const MAX_SAFE_ROW_SCAN = 200;

interface SafeRowReader {
  readonly read: (key: string) => unknown;
  readonly hadReadFailure: () => boolean;
}

function createSafeRowReader(row: unknown): SafeRowReader | null {
  if (!isStrictPlainRecord(row)) {
    return null;
  }
  let failed = false;
  return {
    read(key: string): unknown {
      const prop = safeReadOwnObjectProp(row, key);
      if (!prop.ok) {
        failed = true;
        return undefined;
      }
      return prop.present ? prop.value : undefined;
    },
    hadReadFailure(): boolean {
      return failed;
    },
  };
}

interface SafeRowExtraction {
  readonly ok: boolean;
  readonly rawCount: number;
  readonly rows: Record<string, unknown>[];
}

/** @internal Exported for unit tests. */
export function extractPlainRows(raw: unknown): SafeRowExtraction {
  if (!safeIsArray(raw)) {
    return { ok: false, rawCount: 0, rows: [] };
  }
  let length: number;
  try {
    const rawLen = raw.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      Object.is(rawLen, -0)
    ) {
      return { ok: false, rawCount: 0, rows: [] };
    }
    length = rawLen;
  } catch {
    return { ok: false, rawCount: 0, rows: [] };
  }
  try {
    if (Object.getPrototypeOf(raw) !== Array.prototype || hasOwnProtoKey(raw)) {
      return { ok: false, rawCount: length, rows: [] };
    }
  } catch {
    return { ok: false, rawCount: length, rows: [] };
  }
  if (length === 0) {
    return { ok: true, rawCount: 0, rows: [] };
  }
  if (length > MAX_SAFE_ROW_SCAN) {
    return { ok: false, rawCount: length, rows: [] };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let entry: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(raw, key);
      if (desc === undefined) {
        return { ok: false, rawCount: length, rows: [] };
      }
      const check = isReadableOwnDescriptor(desc);
      if (!check.readable) {
        return { ok: false, rawCount: length, rows: [] };
      }
      entry = check.isData ? desc.value : raw[i];
    } catch {
      return { ok: false, rawCount: length, rows: [] };
    }
    if (!isStrictPlainRecord(entry)) {
      return { ok: false, rawCount: length, rows: [] };
    }
    appendItem(rows, entry);
  }
  return {
    ok: true,
    rawCount: length,
    rows,
  };
}

interface NormalizedRewardsQueryResponse {
  readonly data: readonly Record<string, unknown>[] | null;
  readonly error: unknown;
  readonly status: number | undefined;
  readonly hasError: boolean;
  readonly isServerStatusFailure: boolean;
}

/** @internal Exported for unit tests. */
export function normalizeRewardsQueryResponse(
  raw: unknown
): NormalizedRewardsQueryResponse {
  if (!isStrictPlainRecord(raw)) {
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
  if (status === 0) {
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
  if (isNonActionableEnvelopeStatus(status)) {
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
    let errIsServerStatus = isNonActionableErrorStatus(status);
    if (!errIsServerStatus) {
      if (!isStrictPlainRecord(rawError)) {
        errIsServerStatus = true;
      } else {
        const errStatusProp = safeReadOwnObjectProp(rawError, 'status');
        if (!errStatusProp.ok) {
          errIsServerStatus = true;
        } else if (errStatusProp.present) {
          const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
          if (
            !parsedErrStatus.ok ||
            isNonActionableErrorStatus(parsedErrStatus.status)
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
  if (!isStrictPlainRecord(error)) return false;
  const nameProp = safeReadOwnObjectProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const errStatusProp = safeReadOwnObjectProp(error, 'status');
  if (!errStatusProp.ok) return false;
  let errStatus: number | undefined;
  if (errStatusProp.present) {
    const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
    if (
      !parsedErrStatus.ok ||
      isNonActionableErrorStatus(parsedErrStatus.status)
    ) {
      return false;
    }
    errStatus = parsedErrStatus.status;
  }
  let resStatus: number | undefined;
  if (responseStatus !== undefined) {
    const parsedResStatus = parseEnvelopeHttpStatus(responseStatus);
    if (
      !parsedResStatus.ok ||
      isNonActionableErrorStatus(parsedResStatus.status)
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
  const rawMessage: unknown = msgProp.present ? msgProp.value : undefined;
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

function parseEpochNumber(epochKey: unknown, epochNumber: unknown): number {
  const key = toSafeString(epochKey);
  if (key) {
    const match = /(\d+)$/.exec(key);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) return parsed;
    }
  }
  return Math.max(
    1,
    Math.floor(toFiniteNumber(epochNumber, DEFAULT_REWARD_EPOCH.epochNumber))
  );
}

function mapEpochRow(row: unknown): RewardEpochSummary | null {
  const reader = createSafeRowReader(row);
  if (!reader) return null;
  reader.read('id');
  reader.read('distributed_rate');
  const epochKey = reader.read('epoch_key');
  const epochNumber = reader.read('epoch_number');
  const capRate = reader.read('cap_rate');
  const poolRate = reader.read('pool_rate');
  const rawStatusValue = reader.read('status');
  const startsAt = reader.read('starts_at');
  const endsAt = reader.read('ends_at');
  const fixedCap = reader.read('fixed_cap');
  if (reader.hadReadFailure()) {
    return null;
  }
  const rawStatus = toSafeString(rawStatusValue, 'open').toLowerCase();
  const status: RewardEpochSummary['status'] =
    rawStatus === 'settling'
      ? 'settling'
      : rawStatus === 'settled' || rawStatus === 'closed'
        ? 'settled'
        : 'open';
  return {
    epochNumber: parseEpochNumber(epochKey, epochNumber),
    poolRate: Math.max(
      0,
      toFiniteNumber(capRate ?? poolRate, DEFAULT_REWARD_EPOCH.poolRate)
    ),
    status,
    startsAt: toSafeString(startsAt) || null,
    endsAt: toSafeString(endsAt) || null,
    fixedCap: fixedCap !== false,
  };
}

function mapQuestDefinitionRows(rows: readonly unknown[]): RewardQuestItem[] {
  const extracted = extractPlainRows(rows);
  if (!extracted.ok || extracted.rawCount === 0) {
    return [];
  }
  const out: RewardQuestItem[] = [];
  for (let i = 0; i < extracted.rows.length; i += 1) {
    const reader = createSafeRowReader(extracted.rows[i]);
    if (!reader) continue;
    reader.read('is_active');
    const rawCode = reader.read('code');
    const rawSlug = reader.read('slug');
    const rawId = reader.read('id');
    const rawTargetCount = reader.read('target_count');
    const rawTarget = reader.read('target');
    const rawFrequency = reader.read('frequency');
    const rawCadence = reader.read('cadence');
    const rawTitleEn = reader.read('title_en');
    const rawTitle = reader.read('title');
    const rawTitleVi = reader.read('title_vi');
    const rawName = reader.read('name');
    const rawXpReward = reader.read('xp_reward');
    const rawRateReward = reader.read('rate_reward');
    if (reader.hadReadFailure()) {
      continue;
    }
    const code = toSafeString(rawCode ?? rawSlug, `quest_${out.length + 1}`);
    const id = toSafeString(rawId, code);
    const target = Math.max(
      1,
      Math.floor(toFiniteNumber(rawTargetCount ?? rawTarget, 1))
    );
    const frequency: QuestFrequency =
      code === 'weekly_extension_checks'
        ? 'extension'
        : normalizeFrequency(rawFrequency ?? rawCadence);
    const title = toSafeString(
      rawTitleEn ?? rawTitle ?? rawTitleVi ?? rawName,
      code
    );
    out.push({
      id,
      code,
      frequency,
      title,
      progress: 0,
      target,
      xpReward: Math.max(0, Math.floor(toFiniteNumber(rawXpReward, 0))),
      rateReward: Math.max(0, toFiniteNumber(rawRateReward, 0)),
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

interface SafeProfileRowFields {
  readonly trust_xp: unknown;
  readonly rank_tier: unknown;
  readonly energy_max: unknown;
  readonly energy_current: unknown;
  readonly level: unknown;
  readonly energy_reset_at: unknown;
}

interface SafeAccountRowFields {
  readonly trust_xp: unknown;
  readonly rank_tier: unknown;
  readonly tier: unknown;
  readonly energy_max: unknown;
  readonly energy_current: unknown;
  readonly balance_rate: unknown;
  readonly rate_available: unknown;
  readonly locked_stake_rate: unknown;
  readonly rate_locked: unknown;
  readonly level: unknown;
  readonly next_level_xp: unknown;
  readonly energy_resets_at: unknown;
}

function readProfileRowFields(row: unknown): SafeProfileRowFields | null {
  const reader = createSafeRowReader(row);
  if (!reader) return null;
  reader.read('id');
  const fields: SafeProfileRowFields = {
    trust_xp: reader.read('trust_xp'),
    rank_tier: reader.read('rank_tier'),
    energy_max: reader.read('energy_max'),
    energy_current: reader.read('energy_current'),
    level: reader.read('level'),
    energy_reset_at: reader.read('energy_reset_at'),
  };
  return reader.hadReadFailure() ? null : fields;
}

function readAccountRowFields(row: unknown): SafeAccountRowFields | null {
  const reader = createSafeRowReader(row);
  if (!reader) return null;
  reader.read('profile_id');
  reader.read('lifetime_earned_rate');
  reader.read('lifetime_spent_rate');
  const fields: SafeAccountRowFields = {
    trust_xp: reader.read('trust_xp'),
    rank_tier: reader.read('rank_tier'),
    tier: reader.read('tier'),
    energy_max: reader.read('energy_max'),
    energy_current: reader.read('energy_current'),
    balance_rate: reader.read('balance_rate'),
    rate_available: reader.read('rate_available'),
    locked_stake_rate: reader.read('locked_stake_rate'),
    rate_locked: reader.read('rate_locked'),
    level: reader.read('level'),
    next_level_xp: reader.read('next_level_xp'),
    energy_resets_at: reader.read('energy_resets_at'),
  };
  return reader.hadReadFailure() ? null : fields;
}

function mapAccountRow(
  profileRow: SafeProfileRowFields | null,
  accountRow: SafeAccountRowFields | null
): RewardAccountSummary {
  const p = profileRow;
  const a = accountRow;
  const trustXp = Math.max(
    0,
    Math.floor(toFiniteNumber(p?.trust_xp ?? a?.trust_xp, 0))
  );
  const rankTier = normalizeTier(
    p?.rank_tier ?? a?.rank_tier ?? a?.tier,
    trustXp
  );
  const energyMax = Math.max(
    1,
    Math.floor(
      toFiniteNumber(
        p?.energy_max ?? a?.energy_max,
        resolveMaxEnergyForTier(rankTier)
      )
    )
  );
  const energyCurrent = Math.max(
    0,
    Math.min(
      energyMax,
      Math.floor(
        toFiniteNumber(p?.energy_current ?? a?.energy_current, energyMax)
      )
    )
  );
  const rateAvailable = Math.max(
    0,
    toFiniteNumber(a?.balance_rate ?? a?.rate_available, 0)
  );
  const rateLocked = Math.max(
    0,
    toFiniteNumber(a?.locked_stake_rate ?? a?.rate_locked, 0)
  );
  const level = Math.max(
    1,
    Math.floor(
      toFiniteNumber(p?.level ?? a?.level, Math.floor(trustXp / 300) + 1)
    )
  );
  return {
    rankTier,
    level,
    trustXp,
    nextLevelXp: Math.max(
      trustXp + 1,
      Math.floor(toFiniteNumber(a?.next_level_xp, resolveNextLevelXp(trustXp)))
    ),
    energyCurrent,
    energyMax,
    energyResetsAtUtc: formatResetUtc(
      p?.energy_reset_at ?? a?.energy_resets_at
    ),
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
  reader: SafeRowReader,
  entryType: RewardLedgerEntryType
): { readonly ok: boolean; readonly description: string } {
  const rawDescription = reader.read('description');
  const rawMemo = reader.read('memo');
  const rawReason = reader.read('reason');
  const rawMetadata = reader.read('metadata');
  if (reader.hadReadFailure()) {
    return { ok: false, description: '' };
  }
  const direct = toSafeString(rawDescription ?? rawMemo ?? rawReason);
  if (direct) {
    return { ok: true, description: direct };
  }
  if (rawMetadata !== undefined && rawMetadata !== null) {
    const metaReader = createSafeRowReader(rawMetadata);
    if (metaReader) {
      const metaDesc = metaReader.read('description');
      const metaMemo = metaReader.read('memo');
      const metaReason = metaReader.read('reason');
      if (metaReader.hadReadFailure()) {
        return { ok: false, description: '' };
      }
      const fromMeta = toSafeString(metaDesc ?? metaMemo ?? metaReason);
      if (fromMeta) {
        return { ok: true, description: fromMeta };
      }
    }
  }
  return { ok: true, description: defaultLedgerDescription(entryType) };
}

function mapLedgerRows(rows: readonly unknown[]): RewardLedgerEntry[] {
  const extracted = extractPlainRows(rows);
  if (!extracted.ok || extracted.rawCount === 0) {
    return [];
  }
  const out: RewardLedgerEntry[] = [];
  for (let i = 0; i < extracted.rows.length; i += 1) {
    const reader = createSafeRowReader(extracted.rows[i]);
    if (!reader) continue;
    const rawId = reader.read('id');
    const rawCreatedAt = reader.read('created_at');
    const rawEntryType = reader.read('entry_type');
    const rawKind = reader.read('kind');
    const rawDeltaRate = reader.read('delta_rate');
    const rawAmount = reader.read('amount');
    const rawBalanceAfter = reader.read('balance_after');
    if (reader.hadReadFailure()) {
      continue;
    }
    const entryType = normalizeLedgerType(rawEntryType ?? rawKind);
    const resolvedDesc = resolveLedgerDescription(reader, entryType);
    if (!resolvedDesc.ok) {
      continue;
    }
    out.push({
      id: toSafeString(rawId, `ledger-${out.length}`),
      createdAt: toSafeString(rawCreatedAt, new Date(0).toISOString()),
      description: resolvedDesc.description,
      entryType,
      deltaRate: toFiniteNumber(rawDeltaRate ?? rawAmount, 0),
      balanceAfter:
        rawBalanceAfter === null || rawBalanceAfter === undefined
          ? null
          : toFiniteNumber(rawBalanceAfter, 0),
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

    if (!epochRes.hasError && safeIsArray(epochRes.data)) {
      const extracted = extractPlainRows(epochRes.data);
      if (!extracted.ok) {
        degraded = true;
        epochDegraded = true;
        log.warn('getRewardsHubSummary returned malformed rows', {
          table: 'reward_epochs',
        });
      } else if (extracted.rawCount === 0) {
        liveSchema = true;
      } else {
        let mappedEpoch: RewardEpochSummary | null = null;
        for (const row of extracted.rows) {
          mappedEpoch = mapEpochRow(row);
          if (mappedEpoch) break;
        }
        if (mappedEpoch) {
          liveSchema = true;
          epoch = mappedEpoch;
        } else {
          degraded = true;
          epochDegraded = true;
          log.warn('getRewardsHubSummary returned unreadable rows', {
            table: 'reward_epochs',
          });
        }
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

    if (!questRes.hasError && safeIsArray(questRes.data)) {
      const extracted = extractPlainRows(questRes.data);
      if (!extracted.ok) {
        degraded = true;
        questsDegraded = true;
        log.warn('getRewardsHubSummary returned malformed rows', {
          table: 'quest_definitions',
        });
      } else if (extracted.rawCount === 0) {
        liveSchema = true;
      } else {
        const mappedQuests = mapQuestDefinitionRows(extracted.rows);
        if (mappedQuests.length > 0) {
          liveSchema = true;
          quests = mappedQuests;
        } else {
          degraded = true;
          questsDegraded = true;
          log.warn('getRewardsHubSummary returned unreadable rows', {
            table: 'quest_definitions',
          });
        }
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

    let profileId = '';
    if (!bindingRes.hasError && safeIsArray(bindingRes.data)) {
      const extracted = extractPlainRows(bindingRes.data);
      if (!extracted.ok) {
        degraded = true;
        questsDegraded = true;
        log.warn('getRewardsHubSummary returned malformed rows', {
          table: 'reviewer_profile_bindings',
        });
      } else if (extracted.rawCount === 0) {
        liveSchema = true;
      } else {
        for (const row of extracted.rows) {
          const reader = createSafeRowReader(row);
          if (!reader) continue;
          const candidate = toSafeString(reader.read('profile_id'));
          if (reader.hadReadFailure() || !candidate) continue;
          profileId = candidate;
          break;
        }
        if (profileId) {
          liveSchema = true;
        } else {
          degraded = true;
          questsDegraded = true;
          log.warn('getRewardsHubSummary returned unreadable rows', {
            table: 'reviewer_profile_bindings',
          });
        }
      }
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

      let profileRow: SafeProfileRowFields | null = null;
      if (profileRes.hasError) {
        if (
          profileRes.isServerStatusFailure ||
          !isMissingRelationError(profileRes.error, profileRes.status)
        ) {
          degraded = true;
          logDegradedRead('reviewer_profiles', profileRes.error);
        }
      } else if (!safeIsArray(profileRes.data)) {
        degraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'reviewer_profiles',
        });
      } else {
        const extracted = extractPlainRows(profileRes.data);
        if (!extracted.ok) {
          degraded = true;
          log.warn('getRewardsHubSummary returned malformed rows', {
            table: 'reviewer_profiles',
          });
        } else if (extracted.rawCount > 0) {
          for (const row of extracted.rows) {
            profileRow = readProfileRowFields(row);
            if (profileRow) break;
          }
          if (!profileRow) {
            degraded = true;
            log.warn('getRewardsHubSummary returned unreadable rows', {
              table: 'reviewer_profiles',
            });
          }
        }
      }

      let accountRow: SafeAccountRowFields | null = null;
      if (accountRes.hasError) {
        if (
          accountRes.isServerStatusFailure ||
          !isMissingRelationError(accountRes.error, accountRes.status)
        ) {
          degraded = true;
          logDegradedRead('reward_accounts', accountRes.error);
        }
      } else if (!safeIsArray(accountRes.data)) {
        degraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'reward_accounts',
        });
      } else {
        const extracted = extractPlainRows(accountRes.data);
        if (!extracted.ok) {
          degraded = true;
          log.warn('getRewardsHubSummary returned malformed rows', {
            table: 'reward_accounts',
          });
        } else if (extracted.rawCount > 0) {
          for (const row of extracted.rows) {
            accountRow = readAccountRowFields(row);
            if (accountRow) break;
          }
          if (!accountRow) {
            degraded = true;
            log.warn('getRewardsHubSummary returned unreadable rows', {
              table: 'reward_accounts',
            });
          }
        }
      }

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
      } else if (!safeIsArray(profileQuestsRes.data)) {
        degraded = true;
        questsDegraded = true;
        log.warn('getRewardsHubSummary returned invalid data', {
          table: 'profile_quests',
        });
      } else {
        const extracted = extractPlainRows(profileQuestsRes.data);
        if (!extracted.ok) {
          degraded = true;
          questsDegraded = true;
          log.warn('getRewardsHubSummary returned malformed rows', {
            table: 'profile_quests',
          });
        } else if (extracted.rawCount > 0) {
          const byQuestKey = new Map<
            string,
            {
              readonly periodKey: string;
              readonly progress: number;
              readonly completedAt: unknown;
              readonly status: unknown;
            }
          >();
          for (const row of extracted.rows) {
            const reader = createSafeRowReader(row);
            if (!reader) continue;
            const rawQuestCode = reader.read('quest_code');
            const rawPeriodKey = reader.read('period_key');
            const rawProgress = reader.read('progress');
            const rawCompletedAt = reader.read('completed_at');
            const rawStatus = reader.read('status');
            if (reader.hadReadFailure()) continue;
            const qCode = toSafeString(rawQuestCode);
            if (!qCode) continue;
            const parsedEntry = {
              periodKey: toSafeString(rawPeriodKey),
              progress: toFiniteNumber(rawProgress, 0),
              completedAt: rawCompletedAt,
              status: rawStatus,
            };
            const existing = byQuestKey.get(qCode);
            if (!existing || parsedEntry.periodKey > existing.periodKey) {
              byQuestKey.set(qCode, parsedEntry);
            }
          }
          if (byQuestKey.size > 0) {
            liveSchema = true;
            quests = quests.map((quest) => {
              const match =
                byQuestKey.get(quest.code) ?? byQuestKey.get(quest.id);
              if (!match) return quest;
              const target = Math.max(1, quest.target);
              const progress = Math.max(
                0,
                Math.min(target, Math.floor(match.progress))
              );
              const status = match.completedAt
                ? 'completed'
                : normalizeQuestStatus(match.status, progress, target);
              return {
                ...quest,
                progress,
                target,
                status,
              };
            });
          } else {
            degraded = true;
            questsDegraded = true;
            log.warn('getRewardsHubSummary returned unreadable rows', {
              table: 'profile_quests',
            });
          }
        }
      }

      if (!ledgerRes.hasError && safeIsArray(ledgerRes.data)) {
        const extracted = extractPlainRows(ledgerRes.data);
        if (!extracted.ok) {
          degraded = true;
          log.warn('getRewardsHubSummary returned malformed rows', {
            table: 'reward_ledger',
          });
        } else if (extracted.rawCount === 0) {
          liveSchema = true;
          ledger = [];
        } else {
          const mappedLedger = mapLedgerRows(extracted.rows);
          if (mappedLedger.length > 0) {
            liveSchema = true;
            ledger = mappedLedger;
          } else {
            degraded = true;
            log.warn('getRewardsHubSummary returned unreadable rows', {
              table: 'reward_ledger',
            });
          }
        }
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
