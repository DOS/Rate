'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  appendItem,
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  formatRateAmount,
  resolveRewardsIntlLocale,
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
import styles from './RewardsHub.module.css';

interface RewardsHubClientProps {
  readonly initialSummary: RewardsHubSummary;
  readonly locale: string;
  readonly homeLabel?: string;
}

const HOME_LABEL_BY_LOCALE = {
  vi: 'Trang chủ',
  en: 'Home',
} as const;

const BREADCRUMB_ARIA_BY_LOCALE = {
  vi: 'Đường dẫn',
  en: 'Breadcrumb',
} as const;

const QUEST_CODE_I18N_KEY: Readonly<Record<string, string>> = {
  weekly_verified_review: 'weekly_verified_review',
  weekly_extension_checks: 'extension_price_obs_10',
  extension_price_obs_10: 'extension_price_obs_10',
  daily_helpful_votes: 'daily_helpful_votes_5',
  daily_helpful_votes_5: 'daily_helpful_votes_5',
  milestone_answer_request: 'milestone_answer_request_1',
  milestone_answer_request_1: 'milestone_answer_request_1',
};

const TIER_ICONS: Readonly<Record<RewardRankTier, string>> = {
  bronze: '🥉',
  silver: '🥈',
  gold: '🥇',
  platinum: '💠',
  diamond: '💎',
};

function formatWeight(value: number, locale: string): string {
  return `${formatRateAmount(value, locale, { decimals: 1 })}x`;
}

function formatLedgerTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(resolveRewardsIntlLocale(locale), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function questFrequencyPillClass(frequency: QuestFrequency): string {
  switch (frequency) {
    case 'weekly':
      return `${styles.pill} ${styles.pillGood}`;
    case 'extension':
      return `${styles.pill} ${styles.pillSky}`;
    case 'milestone':
      return `${styles.pill} ${styles.pillWarn}`;
    default:
      return styles.pill ?? '';
  }
}

function questProgressFillClass(frequency: QuestFrequency): string {
  if (frequency === 'extension') {
    return `${styles.progFill} ${styles.progFillExtension}`;
  }
  if (frequency === 'daily') {
    return `${styles.progFill} ${styles.progFillDaily}`;
  }
  return styles.progFill ?? '';
}

function ledgerTypePillClass(entryType: RewardLedgerEntryType): string {
  switch (entryType) {
    case 'super_upvote':
    case 'spam_bounty':
    case 'quest':
      return `${styles.pill} ${styles.pillGood}`;
    case 'weekly_pool':
      return `${styles.pill} ${styles.pillSky}`;
    case 'bounty':
    case 'spend':
      return `${styles.pill} ${styles.pillWarn}`;
    default:
      return styles.pill ?? '';
  }
}

const MAX_CONTENT_TYPE_LENGTH = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const INVALID_JSON_READ = Symbol('invalid_json_read');

const MAX_QUESTS = 64;
const MAX_SCANNED_QUESTS = 128;
const MAX_LEDGER_ENTRIES = 100;
const MAX_SCANNED_LEDGER_ENTRIES = 200;
const MAX_RANK_PERKS = 16;
const MAX_SCANNED_RANK_PERKS = 32;
const MAX_SPEND_UTILITIES = 32;
const MAX_SCANNED_SPEND_UTILITIES = 64;
const MAX_SHORT_STRING_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 240;

const VALID_RANK_TIERS: ReadonlySet<RewardRankTier> = new Set<RewardRankTier>([
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
]);

const VALID_EPOCH_STATUSES: ReadonlySet<RewardEpochSummary['status']> = new Set(
  ['open', 'settling', 'settled']
);

const VALID_QUEST_FREQUENCIES: ReadonlySet<QuestFrequency> =
  new Set<QuestFrequency>(['daily', 'weekly', 'extension', 'milestone']);

const VALID_QUEST_STATUSES: ReadonlySet<QuestStatus> = new Set<QuestStatus>([
  'active',
  'completed',
  'claimed',
]);

const VALID_LEDGER_TYPES: ReadonlySet<RewardLedgerEntryType> =
  new Set<RewardLedgerEntryType>([
    'super_upvote',
    'weekly_pool',
    'bounty',
    'spam_bounty',
    'quest',
    'spend',
    'other',
  ]);

const VALID_SPEND_UTILITY_IDS: ReadonlySet<SpendUtilityItem['id']> = new Set<
  SpendUtilityItem['id']
>([
  'ai_link_check',
  'price_watch_30d',
  'export_csv_pdf',
  'super_upvote',
  'dos_ai_credit',
]);

function noop(): void {}

type StrictOwnPropResult =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function readStrictOwnProp(
  obj: Record<string, unknown>,
  key: string
): StrictOwnPropResult {
  if (!isPlainRecord(obj)) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

function readFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  options?: { readonly min?: number }
): number | null {
  const value = readSafeOwnProp(obj, key);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const normalized = normalizeZero(value);
  if (options?.min !== undefined && normalized < options.min) {
    return null;
  }
  return normalized;
}

function readNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  maxLen = MAX_SHORT_STRING_LENGTH
): string | null {
  const value = readSafeOwnProp(obj, key);
  const cleaned = sanitizeInlineText(value, maxLen, true);
  return cleaned.length > 0 ? cleaned : null;
}

function readSafeArrayLength(raw: unknown): number | null {
  if (!safeIsArray(raw)) {
    return null;
  }
  try {
    const len = raw.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
      return null;
    }
    return len;
  } catch {
    return null;
  }
}

export function isRewardsHubJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  let raw: string | null | undefined;
  try {
    raw = response?.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

export interface ParseRewardsHubSummaryResponseOptions {
  readonly signal?: AbortSignal;
  readonly isAborted?: () => boolean;
}

function checkAborted(
  signal: AbortSignal | undefined,
  isAborted: (() => boolean) | undefined
): boolean {
  try {
    if (signal?.aborted) return true;
    if (isAborted?.()) return true;
  } catch {
    return true;
  }
  return false;
}

async function readJsonPayloadOrCancel(
  res: Response,
  signal: AbortSignal | undefined,
  shouldAbort: () => boolean
): Promise<unknown> {
  if (shouldAbort()) {
    cancelUnreadResponseBody(res);
    return ABORTED_JSON_READ;
  }
  let jsonFn: unknown;
  try {
    jsonFn = res.json;
  } catch {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }
  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (signal.aborted) {
          cancelUnreadResponseBody(res);
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelUnreadResponseBody(res);
          resolve(ABORTED_JSON_READ);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const jsonPromise = Promise.resolve().then(() =>
      (jsonFn as (this: Response) => Promise<unknown>).call(res)
    );
    if (abortPromise) {
      jsonPromise.then(noop, noop);
      return await Promise.race([jsonPromise, abortPromise]);
    }
    return await jsonPromise;
  } catch {
    cancelUnreadResponseBody(res);
    return shouldAbort() ? ABORTED_JSON_READ : INVALID_JSON_READ;
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore cleanup errors on custom AbortSignal implementations.
      }
    }
  }
}

/**
 * Validates and parses a `/api/v1/rate/rewards/summary` fetch response.
 * Rejects non-2xx, 204/205, non-JSON Content-Type, aborted reads, and
 * non-plain or non-ok envelopes while cancelling unread response bodies on
 * every rejected or aborted path.
 */
export async function parseRewardsHubSummaryResponse(
  res: Response | null | undefined,
  options?: ParseRewardsHubSummaryResponseOptions
): Promise<Record<string, unknown> | null> {
  const signal = options?.signal;
  const shouldAbort = () => checkAborted(signal, options?.isAborted);

  if (!res) {
    return null;
  }

  if (shouldAbort()) {
    cancelUnreadResponseBody(res);
    return null;
  }

  let isOk = false;
  let statusCode = 0;
  try {
    isOk = Boolean(res.ok);
    statusCode = typeof res.status === 'number' ? res.status : 0;
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  if (
    !isOk ||
    !Number.isInteger(statusCode) ||
    statusCode < 200 ||
    statusCode >= 300 ||
    statusCode === 204 ||
    statusCode === 205 ||
    !isRewardsHubJsonContentType(res)
  ) {
    cancelUnreadResponseBody(res);
    return null;
  }

  const data = await readJsonPayloadOrCancel(res, signal, shouldAbort);
  if (
    data === ABORTED_JSON_READ ||
    data === INVALID_JSON_READ ||
    shouldAbort()
  ) {
    return null;
  }

  if (!isPlainRecord(data) || readSafeOwnProp(data, 'ok') !== true) {
    return null;
  }

  return data;
}

export interface FetchRewardsHubSummaryUpdateParams {
  readonly signal?: AbortSignal;
  readonly isActive: () => boolean;
  readonly onSummary: (next: Record<string, unknown>) => void;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Fetches `/api/v1/rate/rewards/summary` with `cache: 'no-store'`, cancels
 * unread bodies on abort/unmount/rejection, and delivers validated envelopes
 * only while the caller remains mounted and un-aborted.
 */
export async function fetchRewardsHubSummaryUpdate(
  params: FetchRewardsHubSummaryUpdateParams
): Promise<boolean> {
  const isStillActive = (): boolean => {
    try {
      if (params.signal?.aborted) return false;
      return Boolean(params.isActive());
    } catch {
      return false;
    }
  };

  if (!isStillActive()) {
    return false;
  }

  const fetchFn = params.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchFn('/api/v1/rate/rewards/summary', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: params.signal,
    });
  } catch {
    return false;
  }

  if (!isStillActive()) {
    cancelUnreadResponseBody(res);
    return false;
  }

  const parsed = await parseRewardsHubSummaryResponse(res, {
    signal: params.signal,
    isAborted: () => !isStillActive(),
  });

  if (!parsed || !isStillActive()) {
    return false;
  }

  params.onSummary(parsed);
  return true;
}

function sanitizeAccount(raw: unknown): RewardAccountSummary | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rawRankTier = readSafeOwnProp(raw, 'rankTier');
  if (
    typeof rawRankTier !== 'string' ||
    !VALID_RANK_TIERS.has(rawRankTier as RewardRankTier)
  ) {
    return null;
  }
  const level = readFiniteNumber(raw, 'level', { min: 0 });
  const trustXp = readFiniteNumber(raw, 'trustXp', { min: 0 });
  const nextLevelXp = readFiniteNumber(raw, 'nextLevelXp', { min: 0 });
  const energyCurrent = readFiniteNumber(raw, 'energyCurrent', { min: 0 });
  const energyMax = readFiniteNumber(raw, 'energyMax', { min: 0 });
  const rateAvailable = readFiniteNumber(raw, 'rateAvailable', { min: 0 });
  const rateLocked = readFiniteNumber(raw, 'rateLocked', { min: 0 });
  const rateTotal = readFiniteNumber(raw, 'rateTotal', { min: 0 });
  if (
    level === null ||
    trustXp === null ||
    nextLevelXp === null ||
    energyCurrent === null ||
    energyMax === null ||
    rateAvailable === null ||
    rateLocked === null ||
    rateTotal === null
  ) {
    return null;
  }

  const resetProp = readStrictOwnProp(raw, 'energyResetsAtUtc');
  if (!resetProp.ok) {
    return null;
  }
  let energyResetsAtUtc = '00:00';
  if (resetProp.present) {
    const cleaned = sanitizeInlineText(resetProp.value, 32, true);
    if (!cleaned) {
      return null;
    }
    energyResetsAtUtc = cleaned;
  }

  return {
    rankTier: rawRankTier as RewardRankTier,
    level,
    trustXp,
    nextLevelXp,
    energyCurrent,
    energyMax,
    energyResetsAtUtc,
    rateAvailable,
    rateLocked,
    rateTotal,
  };
}

function sanitizeEpoch(raw: unknown): RewardEpochSummary | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const epochNumber = readFiniteNumber(raw, 'epochNumber', { min: 0 });
  const poolRate = readFiniteNumber(raw, 'poolRate', { min: 0 });
  if (epochNumber === null || poolRate === null) {
    return null;
  }

  const statusProp = readStrictOwnProp(raw, 'status');
  if (!statusProp.ok) {
    return null;
  }
  let status: RewardEpochSummary['status'] = 'open';
  if (statusProp.present) {
    if (
      typeof statusProp.value !== 'string' ||
      !VALID_EPOCH_STATUSES.has(
        statusProp.value as RewardEpochSummary['status']
      )
    ) {
      return null;
    }
    status = statusProp.value as RewardEpochSummary['status'];
  }

  const startsAtProp = readStrictOwnProp(raw, 'startsAt');
  const endsAtProp = readStrictOwnProp(raw, 'endsAt');
  const fixedCapProp = readStrictOwnProp(raw, 'fixedCap');
  if (!startsAtProp.ok || !endsAtProp.ok || !fixedCapProp.ok) {
    return null;
  }

  let startsAt: string | null = null;
  if (startsAtProp.present && startsAtProp.value !== null) {
    if (typeof startsAtProp.value !== 'string') {
      return null;
    }
    startsAt = sanitizeInlineText(startsAtProp.value, 64, true) || null;
  }

  let endsAt: string | null = null;
  if (endsAtProp.present && endsAtProp.value !== null) {
    if (typeof endsAtProp.value !== 'string') {
      return null;
    }
    endsAt = sanitizeInlineText(endsAtProp.value, 64, true) || null;
  }

  let fixedCap = true;
  if (fixedCapProp.present) {
    if (typeof fixedCapProp.value !== 'boolean') {
      return null;
    }
    fixedCap = fixedCapProp.value;
  }

  return {
    epochNumber,
    poolRate,
    status,
    startsAt,
    endsAt,
    fixedCap,
  };
}

function sanitizeQuests(raw: unknown): readonly RewardQuestItem[] | null {
  const len = readSafeArrayLength(raw);
  if (len === null) {
    return null;
  }
  if (len === 0) {
    return [];
  }
  const out: RewardQuestItem[] = [];
  const seenIds = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SCANNED_QUESTS, (entry) => {
    if (out.length >= MAX_QUESTS) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const id = readNonEmptyString(entry, 'id', MAX_SHORT_STRING_LENGTH);
    const code = readNonEmptyString(entry, 'code', MAX_SHORT_STRING_LENGTH);
    const title = readNonEmptyString(entry, 'title', MAX_DESCRIPTION_LENGTH);
    const rawFrequency = readSafeOwnProp(entry, 'frequency');
    const rawStatus = readSafeOwnProp(entry, 'status');
    const progress = readFiniteNumber(entry, 'progress', { min: 0 });
    const target = readFiniteNumber(entry, 'target', { min: 0 });
    const xpReward = readFiniteNumber(entry, 'xpReward', { min: 0 });
    const rateReward = readFiniteNumber(entry, 'rateReward', { min: 0 });
    if (
      !id ||
      seenIds.has(id) ||
      !code ||
      !title ||
      typeof rawFrequency !== 'string' ||
      !VALID_QUEST_FREQUENCIES.has(rawFrequency as QuestFrequency) ||
      typeof rawStatus !== 'string' ||
      !VALID_QUEST_STATUSES.has(rawStatus as QuestStatus) ||
      progress === null ||
      target === null ||
      xpReward === null ||
      rateReward === null
    ) {
      return;
    }
    seenIds.add(id);
    appendItem(out, {
      id,
      code,
      frequency: rawFrequency as QuestFrequency,
      title,
      progress,
      target,
      xpReward,
      rateReward,
      status: rawStatus as QuestStatus,
    });
  });
  return out.length > 0 ? out : null;
}

function sanitizeLedger(raw: unknown): readonly RewardLedgerEntry[] | null {
  const len = readSafeArrayLength(raw);
  if (len === null) {
    return null;
  }
  if (len === 0) {
    return [];
  }
  const out: RewardLedgerEntry[] = [];
  const seenIds = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SCANNED_LEDGER_ENTRIES, (entry) => {
    if (out.length >= MAX_LEDGER_ENTRIES) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const id = readNonEmptyString(entry, 'id', MAX_SHORT_STRING_LENGTH);
    const createdAt = readNonEmptyString(entry, 'createdAt', 64);
    const description = readNonEmptyString(
      entry,
      'description',
      MAX_DESCRIPTION_LENGTH
    );
    const rawEntryType = readSafeOwnProp(entry, 'entryType');
    const deltaRate = readFiniteNumber(entry, 'deltaRate');
    const balanceAfterProp = readStrictOwnProp(entry, 'balanceAfter');
    if (
      !id ||
      seenIds.has(id) ||
      !createdAt ||
      !description ||
      typeof rawEntryType !== 'string' ||
      !VALID_LEDGER_TYPES.has(rawEntryType as RewardLedgerEntryType) ||
      deltaRate === null ||
      !balanceAfterProp.ok
    ) {
      return;
    }
    let balanceAfter: number | null = null;
    if (balanceAfterProp.present && balanceAfterProp.value !== null) {
      if (
        typeof balanceAfterProp.value !== 'number' ||
        !Number.isFinite(balanceAfterProp.value)
      ) {
        return;
      }
      balanceAfter = normalizeZero(balanceAfterProp.value);
    }
    seenIds.add(id);
    appendItem(out, {
      id,
      createdAt,
      description,
      entryType: rawEntryType as RewardLedgerEntryType,
      deltaRate,
      balanceAfter,
    });
  });
  return out.length > 0 ? out : null;
}

function sanitizeRankPerks(raw: unknown): readonly RankPerkRow[] | null {
  const len = readSafeArrayLength(raw);
  if (len === null || len === 0) {
    return null;
  }
  const out: RankPerkRow[] = [];
  const seenTiers = new Set<RewardRankTier>();
  forEachOwnArrayEntry(raw, MAX_SCANNED_RANK_PERKS, (entry) => {
    if (out.length >= MAX_RANK_PERKS) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const rawTier = readSafeOwnProp(entry, 'tier');
    const minLevel = readFiniteNumber(entry, 'minLevel', { min: 0 });
    const minXp = readFiniteNumber(entry, 'minXp', { min: 0 });
    const dailyEnergy = readFiniteNumber(entry, 'dailyEnergy', { min: 0 });
    const standardWeight = readFiniteNumber(entry, 'standardWeight', {
      min: 0,
    });
    const verifiedWeight = readFiniteNumber(entry, 'verifiedWeight', {
      min: 0,
    });
    if (
      typeof rawTier !== 'string' ||
      !VALID_RANK_TIERS.has(rawTier as RewardRankTier) ||
      seenTiers.has(rawTier as RewardRankTier) ||
      minLevel === null ||
      minXp === null ||
      dailyEnergy === null ||
      standardWeight === null ||
      verifiedWeight === null
    ) {
      return;
    }
    const tier = rawTier as RewardRankTier;
    seenTiers.add(tier);
    appendItem(out, {
      tier,
      minLevel,
      minXp,
      dailyEnergy,
      standardWeight,
      verifiedWeight,
    });
  });
  return out.length > 0 ? out : null;
}

function sanitizeSpendUtilities(
  raw: unknown
): readonly SpendUtilityItem[] | null {
  const len = readSafeArrayLength(raw);
  if (len === null || len === 0) {
    return null;
  }
  const out: SpendUtilityItem[] = [];
  const seenIds = new Set<SpendUtilityItem['id']>();
  forEachOwnArrayEntry(raw, MAX_SCANNED_SPEND_UTILITIES, (entry) => {
    if (out.length >= MAX_SPEND_UTILITIES) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const rawId = readSafeOwnProp(entry, 'id');
    const costRate = readFiniteNumber(entry, 'costRate', { min: 0 });
    if (
      typeof rawId !== 'string' ||
      !VALID_SPEND_UTILITY_IDS.has(rawId as SpendUtilityItem['id']) ||
      seenIds.has(rawId as SpendUtilityItem['id']) ||
      costRate === null
    ) {
      return;
    }
    const id = rawId as SpendUtilityItem['id'];
    seenIds.add(id);
    appendItem(out, { id, costRate });
  });
  return out.length > 0 ? out : null;
}

export function mergeRewardsHubSummaryUpdate(
  prev: RewardsHubSummary,
  next: unknown
): RewardsHubSummary {
  if (!isPlainRecord(next) || readSafeOwnProp(next, 'ok') !== true) {
    return prev;
  }

  const degradedProp = readStrictOwnProp(next, 'degraded');
  const epochDegradedProp = readStrictOwnProp(next, 'epochDegraded');
  const questsDegradedProp = readStrictOwnProp(next, 'questsDegraded');
  const liveSchemaProp = readStrictOwnProp(next, 'liveSchema');
  const authenticatedProp = readStrictOwnProp(next, 'authenticated');
  const accountProp = readStrictOwnProp(next, 'account');
  const epochProp = readStrictOwnProp(next, 'epoch');
  const questsProp = readStrictOwnProp(next, 'quests');
  const ledgerProp = readStrictOwnProp(next, 'ledger');
  const rankPerksProp = readStrictOwnProp(next, 'rankPerks');
  const spendUtilitiesProp = readStrictOwnProp(next, 'spendUtilities');

  if (
    !degradedProp.ok ||
    !epochDegradedProp.ok ||
    !questsDegradedProp.ok ||
    !liveSchemaProp.ok ||
    !authenticatedProp.ok
  ) {
    return prev;
  }

  const isDegraded =
    degradedProp.value === true ||
    epochDegradedProp.value === true ||
    questsDegradedProp.value === true;

  const parsedAccount = accountProp.ok
    ? sanitizeAccount(accountProp.value)
    : null;
  const parsedEpoch = epochProp.ok ? sanitizeEpoch(epochProp.value) : null;
  const parsedQuests = questsProp.ok ? sanitizeQuests(questsProp.value) : null;
  const parsedLedger = ledgerProp.ok ? sanitizeLedger(ledgerProp.value) : null;
  const parsedRankPerks = rankPerksProp.ok
    ? sanitizeRankPerks(rankPerksProp.value)
    : null;
  const parsedSpendUtilities = spendUtilitiesProp.ok
    ? sanitizeSpendUtilities(spendUtilitiesProp.value)
    : null;

  if (!isDegraded) {
    const safeAuthenticated =
      typeof authenticatedProp.value === 'boolean'
        ? authenticatedProp.value
        : prev.authenticated;
    const safeLiveSchema =
      typeof liveSchemaProp.value === 'boolean'
        ? liveSchemaProp.value
        : prev.liveSchema;
    const safeAccount = parsedAccount
      ? parsedAccount
      : accountProp.ok && accountProp.present && accountProp.value === null
        ? null
        : prev.account;

    return {
      ok: true,
      liveSchema: safeLiveSchema,
      ...(typeof degradedProp.value === 'boolean'
        ? { degraded: degradedProp.value }
        : {}),
      ...(typeof epochDegradedProp.value === 'boolean'
        ? { epochDegraded: epochDegradedProp.value }
        : {}),
      ...(typeof questsDegradedProp.value === 'boolean'
        ? { questsDegraded: questsDegradedProp.value }
        : {}),
      authenticated: safeAuthenticated,
      account: safeAccount,
      epoch: parsedEpoch ?? prev.epoch,
      quests: parsedQuests ?? prev.quests,
      ledger: parsedLedger ?? prev.ledger,
      rankPerks: parsedRankPerks ?? prev.rankPerks,
      spendUtilities: parsedSpendUtilities ?? prev.spendUtilities,
    };
  }

  if (authenticatedProp.value !== true) {
    return prev;
  }

  const hasUsableEpoch =
    epochDegradedProp.value === false && parsedEpoch !== null;
  const hasUsableQuests =
    questsDegradedProp.value === false &&
    parsedQuests !== null &&
    parsedQuests.length > 0;
  const hasUsableLedger = parsedLedger !== null && parsedLedger.length > 0;

  return {
    ...prev,
    liveSchema: prev.liveSchema || liveSchemaProp.value === true,
    authenticated: true,
    account: parsedAccount ?? prev.account,
    epoch: hasUsableEpoch ? parsedEpoch : prev.epoch,
    quests: hasUsableQuests ? parsedQuests : prev.quests,
    ledger: hasUsableLedger ? parsedLedger : prev.ledger,
  };
}

export default function RewardsHubClient({
  initialSummary,
  locale,
  homeLabel,
}: RewardsHubClientProps) {
  const t = useTranslations('rewards');
  const tNav = useTranslations('rate.nav');
  const [summary, setSummary] = useState<RewardsHubSummary>(initialSummary);
  const resolvedLang = locale === 'en' ? 'en' : 'vi';

  let resolvedHomeLabel: string = HOME_LABEL_BY_LOCALE[resolvedLang];
  if (homeLabel && homeLabel.trim().length > 0) {
    resolvedHomeLabel = homeLabel.trim();
  } else if (typeof tNav.has !== 'function' || tNav.has('home')) {
    try {
      const label = tNav('home');
      if (label && label !== 'home' && !label.startsWith('rate.nav.')) {
        resolvedHomeLabel = label.trim();
      }
    } catch {
      // Keep localized fallback.
    }
  }
  const breadcrumbAriaLabel = BREADCRUMB_ARIA_BY_LOCALE[resolvedLang];

  useEffect(() => {
    let mounted = true;
    const controller = new AbortController();
    const isActive = () => mounted && !controller.signal.aborted;

    void fetchRewardsHubSummaryUpdate({
      signal: controller.signal,
      isActive,
      onSummary: (next) => {
        if (!isActive()) return;
        setSummary((prev) => mergeRewardsHubSummaryUpdate(prev, next));
      },
    });

    return () => {
      mounted = false;
      controller.abort();
    };
  }, []);

  const account = summary.account;
  const activeTier: RewardRankTier | null = account ? account.rankTier : null;

  const renderQuestTitle = (quest: RewardQuestItem): string => {
    const i18nKey = Object.hasOwn(QUEST_CODE_I18N_KEY, quest.code)
      ? QUEST_CODE_I18N_KEY[quest.code]
      : undefined;
    if (i18nKey) {
      return t(`quests.items.${i18nKey}` as never);
    }
    return quest.title;
  };

  return (
    <div className={styles.rewardsHub}>
      <nav
        aria-label={breadcrumbAriaLabel}
        data-testid="breadcrumb"
        className={styles.breadcrumbNav}
      >
        <ol className={styles.breadcrumbList}>
          <li>
            <IntentLink
              href="/"
              data-slot="link"
              className={styles.breadcrumbLink}
            >
              {resolvedHomeLabel}
            </IntentLink>
          </li>
          <li aria-hidden="true" className={styles.breadcrumbSep}>
            /
          </li>
          <li aria-current="page" className={styles.breadcrumbCurrent}>
            {t('title')}
          </li>
        </ol>
      </nav>

      <div className={styles.headerRow}>
        <div className={styles.headerTitles}>
          <h1 className={styles.pageTitle}>{t('title')}</h1>
          <p className={styles.pageSubtitle} data-speakable="rewards-subtitle">
            {t('subtitle')}
          </p>
        </div>
        <div className={styles.headerActions}>
          <IntentLink href="/requests" data-slot="link" className={styles.btn}>
            {t('actions.openRequests')}
          </IntentLink>
          {!summary.authenticated ? (
            <IntentLink
              href="/login"
              data-slot="link"
              className={`${styles.btn} ${styles.btnPrimary}`}
            >
              {t('actions.signIn')}
            </IntentLink>
          ) : null}
        </div>
      </div>

      {/* 4-Card Top HUD */}
      <section className={styles.hudGrid} aria-label={t('hud.ariaLabel')}>
        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.rankLabel')}</div>
          <div className={styles.hudValue}>
            {account
              ? `${TIER_ICONS[account.rankTier]} ${t(`tiers.${account.rankTier}` as never)} · Lv.${account.level}`
              : `${TIER_ICONS.bronze} ${t('tiers.bronze')}`}
          </div>
          <div className={account ? styles.hudMetaGood : styles.hudMeta}>
            {account
              ? `${formatRateAmount(account.trustXp, locale)} / ${formatRateAmount(account.nextLevelXp, locale)} XP`
              : t('hud.signInToTrackXp')}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.energyLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueWarn}`}>
            {account
              ? `${account.energyCurrent} / ${account.energyMax} ⚡`
              : `${summary.rankPerks[0]?.dailyEnergy ?? 10} ⚡`}
          </div>
          <div className={styles.hudMeta}>{t('hud.energyReset')}</div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.balanceLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueGood}`}>
            {account
              ? `${formatRateAmount(account.rateTotal, locale)} RATE`
              : '0 RATE'}
          </div>
          <div className={styles.hudMeta}>
            {t('hud.balanceBreakdown', {
              available: formatRateAmount(account?.rateAvailable ?? 0, locale),
              locked: formatRateAmount(account?.rateLocked ?? 0, locale),
            })}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>
            {t('hud.epochLabel', { epoch: summary.epoch.epochNumber })}
          </div>
          <div className={styles.hudValue}>
            {`${formatRateAmount(summary.epoch.poolRate, locale)} RATE`}
          </div>
          <div className={styles.hudMeta}>{t('hud.epochMeta')}</div>
        </div>
      </section>

      <div className={styles.layoutGrid}>
        <div className={styles.mainStack}>
          {/* Quests Card */}
          <section
            className={styles.card}
            aria-labelledby="rewards-quests-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-quests-heading" className={styles.cardTitle}>
                {t('quests.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillSky}`}>
                {t('quests.extensionBadge')}
              </span>
            </div>

            <div className={styles.questList}>
              {summary.quests.map((quest) => {
                const pct =
                  quest.target > 0
                    ? Math.min(
                        100,
                        Math.round((quest.progress / quest.target) * 100)
                      )
                    : 0;
                const isDone =
                  quest.progress >= quest.target && quest.target > 0;
                const counterText = `${quest.progress} / ${quest.target}`;
                return (
                  <div key={quest.id} className={styles.questItem}>
                    <div className={styles.questTop}>
                      <div className={styles.questMeta}>
                        <span
                          className={questFrequencyPillClass(quest.frequency)}
                        >
                          {t(`quests.frequency.${quest.frequency}` as never)}
                        </span>
                        <strong className={styles.questTitle}>
                          {renderQuestTitle(quest)}
                        </strong>
                        <span
                          className={
                            isDone
                              ? `${styles.questCounter} ${styles.questCounterDone}`
                              : styles.questCounter
                          }
                        >
                          {counterText}
                        </span>
                      </div>
                      <span
                        className={
                          isDone
                            ? `${styles.pill} ${styles.pillGood}`
                            : styles.pill
                        }
                      >
                        {quest.status === 'claimed'
                          ? `✓ +${quest.xpReward} XP`
                          : `+${quest.xpReward} XP`}
                      </span>
                    </div>
                    <div
                      className={styles.progTrack}
                      role="progressbar"
                      aria-valuenow={quest.progress}
                      aria-valuemin={0}
                      aria-valuemax={quest.target}
                      aria-label={renderQuestTitle(quest)}
                    >
                      <div
                        className={questProgressFillClass(quest.frequency)}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 3 Compact Verified Purchase Tiles */}
          <section
            className={styles.card}
            aria-labelledby="rewards-verify-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-verify-heading" className={styles.cardTitle}>
                {t('verify.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillGood}`}>
                {`${formatWeight(2.5, locale)} - ${formatWeight(3.0, locale)}`}
              </span>
            </div>
            <div className={styles.verifyGrid}>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.extensionTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {t('verify.extensionDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.receiptTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {t('verify.receiptDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.emailTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>{t('verify.emailDesc')}</p>
              </div>
            </div>
          </section>

          {/* Immutable RATE Ledger */}
          <section
            className={styles.card}
            aria-labelledby="rewards-ledger-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-ledger-heading" className={styles.cardTitle}>
                {t('ledger.heading')}
              </h2>
              <span className={styles.pill}>{t('ledger.immutableBadge')}</span>
            </div>

            {summary.authenticated && summary.ledger.length > 0 ? (
              <TableContainer
                aria-labelledby="rewards-ledger-heading"
                className={styles.ledgerWrap}
              >
                <Table className={styles.ledgerTable}>
                  <TableCaption className="sr-only">
                    {t('ledger.heading')}
                  </TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('ledger.colTime')}</TableHead>
                      <TableHead scope="col">
                        {t('ledger.colActivity')}
                      </TableHead>
                      <TableHead scope="col">{t('ledger.colType')}</TableHead>
                      <TableHead scope="col" className={styles.ledgerDeltaCell}>
                        {t('ledger.colDelta')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {summary.ledger.map((entry) => (
                      <TableRow key={entry.id}>
                        <TableCell className={styles.ledgerTime}>
                          {formatLedgerTime(entry.createdAt, locale)}
                        </TableCell>
                        <TableCell>{entry.description}</TableCell>
                        <TableCell>
                          <span
                            className={ledgerTypePillClass(entry.entryType)}
                          >
                            {t(`ledger.types.${entry.entryType}` as never)}
                          </span>
                        </TableCell>
                        <TableCell
                          className={`${styles.ledgerDeltaCell} ${
                            entry.deltaRate >= 0
                              ? styles.deltaPos
                              : styles.deltaNeg
                          }`}
                        >
                          {formatRateAmount(entry.deltaRate, locale, {
                            signed: true,
                            decimals: 2,
                          })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            ) : summary.authenticated ? (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {t('ledger.emptyAuthed')}
                </p>
                <IntentLink
                  href="/requests"
                  data-slot="link"
                  className={styles.btn}
                >
                  {t('actions.answerRequests')}
                </IntentLink>
              </div>
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {t('ledger.signInPrompt')}
                </p>
                <IntentLink
                  href="/login"
                  data-slot="link"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  {t('actions.signIn')}
                </IntentLink>
              </div>
            )}
          </section>
        </div>

        {/* Sticky Right Sidebar */}
        <aside className={styles.sidebar} aria-label={t('sidebar.ariaLabel')}>
          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('spend.heading')}</span>
            </h2>
            {summary.spendUtilities.map((item) => (
              <div key={item.id} className={styles.sbRow}>
                <span>{t(`spend.items.${item.id}` as never)}</span>
                <strong className={styles.sbValue}>
                  {`${formatRateAmount(item.costRate, locale)} RATE`}
                </strong>
              </div>
            ))}
          </div>

          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('ranks.heading')}</span>
            </h2>
            {summary.rankPerks.map((perk) => {
              const isCurrent = activeTier === perk.tier;
              const perkLabel = `${perk.dailyEnergy}⚡ · ${formatWeight(perk.standardWeight, locale)} / ${formatWeight(perk.verifiedWeight, locale)}`;
              return (
                <div key={perk.tier} className={styles.sbRow}>
                  <span className={isCurrent ? styles.sbTierActive : undefined}>
                    {`${TIER_ICONS[perk.tier]} ${t(`tiers.${perk.tier}` as never)}`}
                  </span>
                  <span
                    className={
                      isCurrent ? styles.sbPerkActive : styles.sbPerkMeta
                    }
                  >
                    {perkLabel}
                  </span>
                </div>
              );
            })}
          </div>

          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('requestsShortcut.heading')}</span>
            </h2>
            <p className={styles.emptyStateText}>
              {t('requestsShortcut.desc')}
            </p>
            <div style={{ marginTop: 10 }}>
              <IntentLink
                href="/requests"
                data-slot="link"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('requestsShortcut.cta')}
              </IntentLink>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
