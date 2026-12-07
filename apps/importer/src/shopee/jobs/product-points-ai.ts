/**
 * Product pros, cons and verdict AI rewording & cluster-merge batch job
 * (DOS/Rate#1623, design #1531 section 5.2, D9).
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/product-points-ai.ts
 *     [--apply] [--force] [--master <uuid>] [--hide-ai] [--wait-minutes <n>]
 *
 * Runs in importer batches (never on page load) after `product-points.ts`.
 * Dry-run by default: logs the `method = 'ai'` rows and verdict it would produce
 * without calling a model or writing to Supabase unless `--apply` (or a mock
 * `aiClient` in tests) is provided. Writes as `rate_worker` only, keeping
 * `method = 'code'` rows untouched as fallback and deleting stale `method = 'ai'`
 * rows when a master has zero `code` rows left.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { aggregateProductPoints, type PointCluster, type PointLine } from '@repo/shared-data/rules';
import {
  fetchByKey,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
  STRICT_UUID_REGEX,
} from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import {
  DEFAULT_REVIEW_AI_MODEL,
  isReviewAiModel,
  type ReviewAiModel,
} from '../review-ai-prompt.js';
import {
  PRODUCT_POINTS_AI_SCHEMA,
  buildProductPointsAiMessages,
  formatGroundedProductVerdict,
  mergeAndSelectAiProductPoints,
  parseProductPointsAiResponse,
  type AiClusterRewrite,
} from '../product-points-ai-prompt.js';
import {
  hideAiLinesFrom,
  reviewPointWeight,
  type CategoryRow,
  type PointListingRow,
  type PointMasterRow,
  type PointReviewRow,
  type ReviewPointRow,
} from './product-points.js';
import {
  DOS_AI_DEFAULT_BASE_URL,
  dosAiReviewAiClient,
  type BatchRequest,
  type ReviewAiClient,
} from './review-ai-points.js';

const logger = createImporterLogger('ProductPointsAiJob');
const IN_CHUNK = 150;
const UUID_RE = STRICT_UUID_REGEX;
const DEFAULT_WAIT_MINUTES = 30;
const MAX_WAIT_MINUTES = 1440;
const POLL_MS = 5_000;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_POINT_BODY_CHARS = 16_384;
const MAX_TIMESTAMP_CHARS = 128;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isValidDate(value: unknown): value is Date {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (!(value instanceof Date)) return false;
    return Number.isFinite(Date.prototype.getTime.call(value));
  } catch {
    return false;
  }
}

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return toWellFormedUtf16(value);
  }
  if (maxUnits <= 0) return '';
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return toWellFormedUtf16(value.slice(0, end));
}

function normalizeNonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Object.is(value, -0) ? 0 : value;
}

function defineOwnDataProperty(target: object, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProperty(arr, arr.length, value);
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const key of keys) {
    if (out.length >= safeMax) break;
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rawLength || String(idx) !== key) {
      continue;
    }
    try {
      appendArrayElement(out, value[idx] as T);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callResolvedMethod(
  target: unknown,
  methodName: string,
  context: string,
  ...args: unknown[]
): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`${context}: method "${methodName}" is not available.`);
  }
  return fn(...args);
}

async function awaitResolvedResult(value: unknown): Promise<unknown> {
  try {
    if (value instanceof Promise) {
      return await value;
    }
  } catch {
    return value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (!rawError) return null;
  if (typeof rawError === 'string') {
    const cleaned = truncateUtf16Safe(rawError.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  try {
    if (rawError instanceof Date || rawError instanceof Map || rawError instanceof Set) {
      return 'unknown error';
    }
  } catch {
    return 'unknown error';
  }
  const msg = ownProp(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = truncateUtf16Safe(msg.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return { data: null, errorMessage: null };
  }
  try {
    if (raw instanceof Date || raw instanceof Map || raw instanceof Set) {
      return { data: null, errorMessage: null };
    }
  } catch {
    return { data: null, errorMessage: null };
  }
  const errorMessage = readSupabaseErrorMessage(ownProp(raw, 'error'));
  const data = ownProp(raw, 'data');
  return {
    data: data === undefined ? null : data,
    errorMessage,
  };
}

function readCleanString(obj: unknown, key: string): string | null {
  const raw = ownProp(obj, key);
  if (typeof raw !== 'string' || /\p{Cc}/u.test(raw)) return null;
  return raw;
}

function readNonEmptyId(obj: unknown, key: string, rejectUnsafeKey = false): string | null {
  const raw = readCleanString(obj, key);
  if (!raw || !raw.trim()) return null;
  if (rejectUnsafeKey && isUnsafeObjectKey(raw)) return null;
  return raw;
}

export interface ProductPointsAiCliArgs {
  readonly apply: boolean;
  readonly force: boolean;
  readonly masterId: string | null;
  readonly hideAiLines: boolean;
  readonly waitMinutes: number;
}

function parseWaitMinutesValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error('--wait-minutes must be a positive whole number between 1 and 1440.');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_WAIT_MINUTES) {
    throw new Error('--wait-minutes must be a positive whole number between 1 and 1440.');
  }
  return parsed;
}

/**
 * Strictly parses CLI arguments (`process.argv.slice(2)`) for `product-points-ai.ts`.
 * Supports `--master <uuid>` and `--master=<uuid>` (plus `--wait-minutes <n>` / `=<n>`),
 * failing closed before any auth or DB call on missing/empty/malformed values,
 * repeated flags, or unknown CLI flags.
 */
export function parseProductPointsAiArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env
): ProductPointsAiCliArgs {
  if (!safeIsArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let argvLen = 0;
  try {
    argvLen = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isSafeInteger(argvLen) || argvLen < 0 || argvLen > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments length is invalid.');
  }
  const safeArgs: string[] = [];
  for (let i = 0; i < argvLen; i += 1) {
    let hasOwn = false;
    let rawArg: unknown;
    try {
      hasOwn = Object.prototype.hasOwnProperty.call(argv, i);
      rawArg = hasOwn ? argv[i] : undefined;
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasOwn) {
      throw new Error('CLI arguments must not be sparse.');
    }
    if (typeof rawArg !== 'string') {
      throw new Error('CLI arguments must be strings.');
    }
    if (rawArg.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(rawArg)) {
      throw new Error('CLI arguments must not contain control characters or exceed length bounds.');
    }
    safeArgs.push(rawArg);
  }

  const safeEnv: Record<string, string | undefined> = Object.create(null);
  if (env === process.env || isPlainRecord(env)) {
    const rawEnvHideAi = readOwnPropStrict(env, 'PRODUCT_POINTS_HIDE_AI');
    if (rawEnvHideAi === OWN_PROP_THREW) {
      throw new Error('PRODUCT_POINTS_HIDE_AI could not be read.');
    }
    if (rawEnvHideAi !== undefined) {
      if (typeof rawEnvHideAi !== 'string') {
        throw new Error('PRODUCT_POINTS_HIDE_AI must be true or false.');
      }
      if (/\p{Cc}/u.test(rawEnvHideAi)) {
        throw new Error('PRODUCT_POINTS_HIDE_AI must not contain control characters.');
      }
      safeEnv.PRODUCT_POINTS_HIDE_AI = rawEnvHideAi;
    }
  }

  let apply = false;
  let force = false;
  let masterId: string | null = null;
  let waitMinutes: number | null = null;
  let hideAiSeen = false;
  let hideAiLines = hideAiLinesFrom([], safeEnv);

  for (let i = 0; i < safeArgs.length; i += 1) {
    const arg = safeArgs[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    if (arg === '--force') {
      if (force) throw new Error('--force is repeated.');
      force = true;
      continue;
    }
    if (arg === '--master') {
      if (masterId !== null) throw new Error('--master is repeated.');
      const next = safeArgs[i + 1];
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error('--master requires a valid UUID.');
      }
      masterId = parseStrictMasterUuid(next, '--master');
      i += 1;
      continue;
    }
    if (arg.startsWith('--master=')) {
      if (masterId !== null) throw new Error('--master is repeated.');
      const raw = arg.slice('--master='.length);
      if (!raw) throw new Error('--master requires a valid UUID.');
      masterId = parseStrictMasterUuid(raw, '--master');
      continue;
    }
    if (arg === '--wait-minutes') {
      if (waitMinutes !== null) throw new Error('--wait-minutes is repeated.');
      const next = safeArgs[i + 1];
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error('--wait-minutes requires a positive integer.');
      }
      waitMinutes = parseWaitMinutesValue(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--wait-minutes=')) {
      if (waitMinutes !== null) throw new Error('--wait-minutes is repeated.');
      const raw = arg.slice('--wait-minutes='.length);
      if (!raw) throw new Error('--wait-minutes requires a positive integer.');
      waitMinutes = parseWaitMinutesValue(raw);
      continue;
    }
    if (arg === '--hide-ai' || arg.startsWith('--hide-ai=')) {
      if (hideAiSeen) throw new Error('--hide-ai is repeated.');
      hideAiSeen = true;
      hideAiLines = hideAiLinesFrom([arg], safeEnv);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(truncateUtf16Safe(arg, 120))}.`);
  }

  return {
    apply,
    force,
    masterId,
    hideAiLines,
    waitMinutes: waitMinutes ?? DEFAULT_WAIT_MINUTES,
  };
}

export interface StoredProductPointRow {
  id: string;
  master_id: string;
  criterion_key: string | null;
  kind: 'pro' | 'con';
  label: string;
  support: number | string;
  reviewer_count: number;
  has_expert: boolean;
  first_seen: string;
  last_seen: string;
  method: 'code' | 'ai';
  updated_at: string;
}

export interface ProductPointAiInsert {
  master_id: string;
  criterion_key: string | null;
  kind: 'pro' | 'con';
  label: string;
  support: number;
  reviewer_count: number;
  has_expert: boolean;
  first_seen: string;
  last_seen: string;
  method: 'ai';
  updated_at: string;
}

function readRowUpdatedAtMs(row: unknown): number | null {
  if (!isPlainRecord(row)) return null;
  const raw = ownProp(row, 'updated_at');
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_TIMESTAMP_CHARS ||
    !raw.trim() ||
    /\p{Cc}/u.test(raw)
  ) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/** True when `code` rows are new or newer than existing `ai` rows (or `--force`). */
export function isMasterDueForAiPoints(
  codeRows: readonly Pick<StoredProductPointRow, 'updated_at'>[],
  aiRows: readonly Pick<StoredProductPointRow, 'updated_at'>[],
  force = false
): boolean {
  const safeCodeRows = denseArrayElements(codeRows);
  const codeTimes: number[] = [];
  for (const row of safeCodeRows) {
    const ms = readRowUpdatedAtMs(row);
    if (ms !== null) codeTimes.push(ms);
  }
  if (codeTimes.length === 0) return false;

  const isForce = force === true;
  const safeAiRows = denseArrayElements(aiRows);
  const aiTimes: number[] = [];
  for (const row of safeAiRows) {
    const ms = readRowUpdatedAtMs(row);
    if (ms !== null) aiTimes.push(ms);
  }
  if (isForce || aiTimes.length === 0) return true;

  let maxCode = -Infinity;
  for (const ms of codeTimes) {
    if (ms > maxCode) maxCode = ms;
  }
  let minAi = Infinity;
  for (const ms of aiTimes) {
    if (ms < minAi) minAi = ms;
  }
  return maxCode > minAi;
}

const COUNTED_ORIGINS = new Set(['crawl', 'community']);

function chunks<T>(items: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function selectIn<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: readonly string[],
  key = 'id'
): Promise<T[]> {
  const rows: T[] = [];
  for (const part of chunks([...new Set(ids)])) {
    const chunkRows = await fetchByKey<T>(supabase, table, columns, key, query =>
      query.in(column, part)
    );
    for (const row of chunkRows) {
      rows.push(row);
    }
  }
  return rows;
}

export interface ProductPointsAiJobResult {
  apply: boolean;
  dueMasters: number;
  skippedUnchanged: number;
  staleClearedMasters: number;
  points: number;
  inserted: number;
  deleted: number;
  verdicts: Record<string, string>;
}

function sanitizeReviewFlags(
  rawFlags: unknown
): { include_in_rating: boolean | null; verdict: string | null } | null {
  const flagCandidate = safeIsArray(rawFlags) ? denseArrayElements(rawFlags, 10)[0] : rawFlags;
  if (!isPlainRecord(flagCandidate)) return null;
  const rawInclude = ownProp(flagCandidate, 'include_in_rating');
  const rawVerdict = ownProp(flagCandidate, 'verdict');
  return {
    include_in_rating: typeof rawInclude === 'boolean' ? rawInclude : null,
    verdict: typeof rawVerdict === 'string' && !/\p{Cc}/u.test(rawVerdict) ? rawVerdict : null,
  };
}

function sanitizePointReviewRow(raw: unknown): PointReviewRow | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyId(raw, 'id');
  const productId = readNonEmptyId(raw, 'product_id');
  const origin = readCleanString(raw, 'origin');
  if (!id || !productId || !origin || !COUNTED_ORIGINS.has(origin)) return null;

  const reviewerType = readCleanString(raw, 'reviewer_type');
  const rawWeight = ownProp(raw, 'helpfulness_weight');
  let safeWeight: number | string | null = null;
  if (typeof rawWeight === 'number') {
    safeWeight = normalizeNonNegativeNumber(rawWeight);
  } else if (typeof rawWeight === 'string') {
    const trimmed = rawWeight.replace(/\p{Cc}+/gu, '').trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      safeWeight = 0;
    } else {
      const parsed = Number(trimmed);
      safeWeight = Number.isFinite(parsed) && parsed > 0 ? trimmed : 0;
    }
  }

  const rawCriteriaVersion = ownProp(raw, 'criteria_version');
  const criteriaVersion =
    typeof rawCriteriaVersion === 'number' && Number.isSafeInteger(rawCriteriaVersion)
      ? Object.is(rawCriteriaVersion, -0)
        ? 0
        : rawCriteriaVersion
      : null;

  return {
    id,
    product_id: productId,
    origin,
    reviewer_type: reviewerType,
    helpfulness_weight: safeWeight,
    created_at: readCleanString(raw, 'created_at'),
    platform_created_at: readCleanString(raw, 'platform_created_at'),
    criteria_version: criteriaVersion,
    review_flags: sanitizeReviewFlags(ownProp(raw, 'review_flags')),
  };
}

export async function runProductPointsAiJob(
  supabase: RateSupabaseClient,
  options: {
    apply?: boolean;
    force?: boolean;
    masterId?: string | null;
    now?: Date;
    hideAiLines?: boolean;
    model?: ReviewAiModel;
    waitMinutes?: number;
    aiClient?: ReviewAiClient | null;
    pollWait?: (ms: number) => Promise<unknown>;
  } = {}
): Promise<ProductPointsAiJobResult> {
  if (!isPlainRecord(options)) {
    throw new Error('runProductPointsAiJob options must be a plain object.');
  }

  const rawApply = readOwnPropStrict(options, 'apply');
  if (rawApply === OWN_PROP_THREW) throw new Error('options.apply could not be read.');
  const apply = rawApply === true;

  const rawForce = readOwnPropStrict(options, 'force');
  if (rawForce === OWN_PROP_THREW) throw new Error('options.force could not be read.');
  const force = rawForce === true;

  const rawNow = readOwnPropStrict(options, 'now');
  if (rawNow === OWN_PROP_THREW) throw new Error('options.now could not be read.');
  let now: Date;
  if (rawNow === undefined) {
    now = new Date();
  } else if (isValidDate(rawNow)) {
    now = rawNow;
  } else {
    throw new Error('options.now must be a valid Date.');
  }

  const rawMasterId = readOwnPropStrict(options, 'masterId');
  if (rawMasterId === OWN_PROP_THREW) throw new Error('options.masterId could not be read.');
  const only =
    rawMasterId === undefined || rawMasterId === null
      ? null
      : parseStrictMasterUuid(rawMasterId, '--master');

  const rawModel = readOwnPropStrict(options, 'model');
  if (rawModel === OWN_PROP_THREW) throw new Error('options.model could not be read.');
  let model: ReviewAiModel;
  if (rawModel === undefined) {
    model = DEFAULT_REVIEW_AI_MODEL;
  } else if (typeof rawModel === 'string' && isReviewAiModel(rawModel)) {
    model = rawModel;
  } else {
    throw new Error('Unsupported options.model.');
  }

  const rawHideAiLines = readOwnPropStrict(options, 'hideAiLines');
  if (rawHideAiLines === OWN_PROP_THREW) throw new Error('options.hideAiLines could not be read.');
  const hideAiLines = rawHideAiLines === true;

  const rawWaitMinutes = readOwnPropStrict(options, 'waitMinutes');
  if (rawWaitMinutes === OWN_PROP_THREW) throw new Error('options.waitMinutes could not be read.');
  let waitMinutes: number;
  if (rawWaitMinutes === undefined) {
    waitMinutes = DEFAULT_WAIT_MINUTES;
  } else if (
    typeof rawWaitMinutes === 'number' &&
    Number.isFinite(rawWaitMinutes) &&
    rawWaitMinutes > 0 &&
    rawWaitMinutes <= MAX_WAIT_MINUTES
  ) {
    waitMinutes = rawWaitMinutes;
  } else {
    throw new Error(`options.waitMinutes must be a positive finite number <= ${MAX_WAIT_MINUTES}.`);
  }

  const rawAiClient = readOwnPropStrict(options, 'aiClient');
  if (rawAiClient === OWN_PROP_THREW) throw new Error('options.aiClient could not be read.');
  let boundAiClient: {
    createBatch: ReviewAiClient['createBatch'];
    batchStatus: ReviewAiClient['batchStatus'];
    results: ReviewAiClient['results'];
    cancelBatch: ReviewAiClient['cancelBatch'];
  } | null = null;
  if (rawAiClient !== undefined && rawAiClient !== null) {
    const createBatch = resolveObjectMethod<ReviewAiClient['createBatch']>(
      rawAiClient,
      'createBatch'
    );
    const batchStatus = resolveObjectMethod<ReviewAiClient['batchStatus']>(
      rawAiClient,
      'batchStatus'
    );
    const results = resolveObjectMethod<ReviewAiClient['results']>(rawAiClient, 'results');
    const cancelBatch = resolveObjectMethod<ReviewAiClient['cancelBatch']>(
      rawAiClient,
      'cancelBatch'
    );
    if (!createBatch || !batchStatus || !results || !cancelBatch) {
      throw new Error('options.aiClient is missing required batch methods.');
    }
    boundAiClient = { createBatch, batchStatus, results, cancelBatch };
  }

  const rawPollWait = readOwnPropStrict(options, 'pollWait');
  if (rawPollWait === OWN_PROP_THREW) throw new Error('options.pollWait could not be read.');
  let waitFn: (ms: number) => Promise<unknown>;
  if (rawPollWait === undefined) {
    waitFn = ms => new Promise(r => setTimeout(r, ms));
  } else if (typeof rawPollWait === 'function') {
    waitFn = rawPollWait as (ms: number) => Promise<unknown>;
  } else {
    throw new Error('options.pollWait must be a function.');
  }

  if (!resolveObjectMethod<(table: string) => unknown>(supabase, 'from')) {
    throw new Error('Supabase client with a .from() method is required.');
  }

  const stored = await fetchByKey<StoredProductPointRow>(
    supabase,
    'product_points',
    'id, master_id, criterion_key, kind, label, support, reviewer_count, has_expert, first_seen, last_seen, method, updated_at',
    'id',
    only === null ? undefined : query => query.eq('master_id', only)
  );

  const codeByMaster = new Map<
    string,
    Pick<StoredProductPointRow, 'id' | 'master_id' | 'method' | 'updated_at'>[]
  >();
  const aiByMaster = new Map<
    string,
    Pick<StoredProductPointRow, 'id' | 'master_id' | 'method' | 'updated_at'>[]
  >();
  for (const rawRow of denseArrayElements(stored)) {
    if (!isPlainRecord(rawRow)) continue;
    const rowId = readNonEmptyId(rawRow, 'id');
    const masterId = readNonEmptyId(rawRow, 'master_id', true);
    const method = ownProp(rawRow, 'method');
    const updatedAt = readCleanString(rawRow, 'updated_at');
    if (!rowId || !masterId || (method !== 'ai' && method !== 'code') || updatedAt === null) {
      continue;
    }
    if (only !== null && masterId !== only) continue;
    const map = method === 'ai' ? aiByMaster : codeByMaster;
    const list = map.get(masterId) ?? [];
    list.push({ id: rowId, master_id: masterId, method, updated_at: updatedAt });
    map.set(masterId, list);
  }

  const allMasterIds = [...new Set([...codeByMaster.keys(), ...aiByMaster.keys()])];
  const staleMasterIds: string[] = [];
  const dueMasterIds: string[] = [];
  let skippedUnchanged = 0;

  for (const id of allMasterIds) {
    const codeRows = codeByMaster.get(id) ?? [];
    const aiRows = aiByMaster.get(id) ?? [];
    if (codeRows.length === 0) {
      if (aiRows.length > 0) staleMasterIds.push(id);
      continue;
    }
    if (isMasterDueForAiPoints(codeRows, aiRows, force)) dueMasterIds.push(id);
    else skippedUnchanged += 1;
  }

  let inserted = 0;
  let deleted = 0;
  for (const id of staleMasterIds) {
    const oldAiIds = (aiByMaster.get(id) ?? []).map(r => r.id);
    logger.info(
      'product_points_ai.stale',
      `${apply ? 'Deleting' : 'Would delete'} ${oldAiIds.length} stale AI points for ${id} (0 code rows remain).`,
      { master_id: id, deleted: oldAiIds.length }
    );
    if (!apply) continue;
    for (const part of chunks(oldAiIds)) {
      const tableBuilder = callResolvedMethod(supabase, 'from', 'product_points', 'product_points');
      const deleteBuilder = callResolvedMethod(tableBuilder, 'delete', 'product_points');
      const inBuilder = callResolvedMethod(deleteBuilder, 'in', 'product_points', 'id', part);
      const res = await awaitResolvedResult(inBuilder);
      const { errorMessage } = readSupabaseResponse(res);
      if (errorMessage !== null) {
        throw new Error(`product_points stale delete for ${id}: ${errorMessage}`);
      }
      deleted += part.length;
    }
  }

  if (dueMasterIds.length === 0) {
    return {
      apply,
      dueMasters: 0,
      skippedUnchanged,
      staleClearedMasters: staleMasterIds.length,
      points: 0,
      inserted,
      deleted,
      verdicts: {},
    };
  }

  const masters = await selectIn<PointMasterRow>(
    supabase,
    'master_products',
    'id, category_id',
    'id',
    dueMasterIds
  );
  const categories = await fetchByKey<CategoryRow>(supabase, 'categories', 'id, slug', 'id');
  const listings = await selectIn<PointListingRow>(
    supabase,
    'products',
    'id, cluster_id, origin',
    'cluster_id',
    dueMasterIds
  );
  const crawledListings: { id: string; cluster_id: string }[] = [];
  for (const rawListing of denseArrayElements(listings)) {
    if (!isPlainRecord(rawListing)) continue;
    const listingId = readNonEmptyId(rawListing, 'id');
    const clusterId = readNonEmptyId(rawListing, 'cluster_id', true);
    const origin = readCleanString(rawListing, 'origin');
    if (listingId && clusterId && origin === 'crawl') {
      crawledListings.push({ id: listingId, cluster_id: clusterId });
    }
  }

  const reviews = await selectIn<PointReviewRow>(
    supabase,
    'reviews',
    'id, product_id, origin, reviewer_type, helpfulness_weight, created_at, platform_created_at, criteria_version, review_flags(include_in_rating, verdict)',
    'product_id',
    crawledListings.map(l => l.id)
  );
  const countedReviews: PointReviewRow[] = [];
  for (const rawReview of denseArrayElements(reviews)) {
    const sanitized = sanitizePointReviewRow(rawReview);
    if (sanitized) countedReviews.push(sanitized);
  }

  const reviewPoints = await selectIn<ReviewPointRow>(
    supabase,
    'review_points',
    'id, review_id, criterion_key, kind, body, method',
    'review_id',
    countedReviews.map(r => r.id)
  );

  const slugByCat = new Map<string, string>();
  for (const rawCat of denseArrayElements(categories)) {
    if (!isPlainRecord(rawCat)) continue;
    const catId = readNonEmptyId(rawCat, 'id');
    const slug = readCleanString(rawCat, 'slug');
    if (catId && slug !== null) slugByCat.set(catId, slug);
  }

  const catByMaster = new Map<string, string | null>();
  for (const rawMaster of denseArrayElements(masters)) {
    if (!isPlainRecord(rawMaster)) continue;
    const masterId = readNonEmptyId(rawMaster, 'id', true);
    if (!masterId) continue;
    const catId = readNonEmptyId(rawMaster, 'category_id');
    catByMaster.set(masterId, catId ? (slugByCat.get(catId) ?? null) : null);
  }

  const masterByListing = new Map(crawledListings.map(l => [l.id, l.cluster_id]));
  const reviewById = new Map(countedReviews.map(r => [r.id, r]));
  const linesByMaster = new Map<string, PointLine[]>();

  for (const rawPt of denseArrayElements(reviewPoints)) {
    if (!isPlainRecord(rawPt)) continue;
    const ptId = readNonEmptyId(rawPt, 'id');
    const reviewId = readNonEmptyId(rawPt, 'review_id');
    const kind = ownProp(rawPt, 'kind');
    const body = ownProp(rawPt, 'body');
    if (!ptId || !reviewId || (kind !== 'pro' && kind !== 'con') || typeof body !== 'string') {
      continue;
    }
    const rev = reviewById.get(reviewId);
    if (!rev) continue;
    const masterId = masterByListing.get(rev.product_id);
    if (!masterId || !catByMaster.has(masterId)) continue;
    const rawMethod = ownProp(rawPt, 'method');
    const method = rawMethod === undefined || rawMethod === null ? 'writer' : rawMethod;
    if (method !== 'writer' && method !== 'ai') continue;
    if (hideAiLines && method === 'ai') continue;
    const criterionKey = readCleanString(rawPt, 'criterion_key');
    const arr = linesByMaster.get(masterId) ?? [];
    arr.push({
      id: ptId,
      reviewId: rev.id,
      writerId: rev.id,
      kind,
      criterionKey,
      body: truncateUtf16Safe(body, MAX_POINT_BODY_CHARS),
      weight: reviewPointWeight(rev),
      isExpert: rev.reviewer_type === 'expert',
      writtenAt: rev.platform_created_at ?? rev.created_at ?? '',
      method,
      criteriaVersion: rev.criteria_version ?? null,
    });
    linesByMaster.set(masterId, arr);
  }

  const plans = new Map<
    string,
    {
      categorySlug: string | null;
      lines: PointLine[];
      visibleClusters: PointCluster[];
      reviewCount: number;
    }
  >();
  const batchRequests: BatchRequest[] = [];
  for (const id of dueMasterIds) {
    const lines = linesByMaster.get(id) ?? [];
    const categorySlug = catByMaster.get(id) ?? null;
    const aggregated = aggregateProductPoints(categorySlug, lines, now, { hideAiLines });
    const visibleClusters = aggregated.clusters.filter(c => c.visible);
    plans.set(id, { categorySlug, lines, visibleClusters, reviewCount: aggregated.reviewCount });
    if (visibleClusters.length > 0) {
      const msgs = buildProductPointsAiMessages(
        categorySlug,
        visibleClusters,
        new Map(lines.map(l => [l.id, l]))
      );
      batchRequests.push({
        custom_id: id,
        method: 'POST',
        url: '/v1/chat/completions',
        body: {
          model,
          max_tokens: 1800,
          temperature: 0.1,
          stream: false,
          messages: msgs,
          response_format: PRODUCT_POINTS_AI_SCHEMA,
        },
      });
    }
  }

  const aiOutputs = new Map<string, { rewrites: AiClusterRewrite[]; verdict: string | null }>();
  if (batchRequests.length > 0 && boundAiClient) {
    const deadline = Date.now() + Math.max(1, waitMinutes) * 60_000;
    const batch = await boundAiClient.createBatch(batchRequests);
    const batchId =
      typeof batch === 'object' && batch !== null && !safeIsArray(batch)
        ? readNonEmptyId(batch, 'id')
        : null;
    if (!batchId) {
      throw new Error('AI batch creation returned an invalid batch id.');
    }
    while ((await boundAiClient.batchStatus(batchId)) !== 'ended') {
      if (Date.now() >= deadline) {
        await Promise.resolve(boundAiClient.cancelBatch(batchId)).catch(() => undefined);
        throw new Error(`Timed out waiting for dos.ai batch ${batchId} to finish.`);
      }
      await waitFn(POLL_MS);
    }
    const resultsIterable = boundAiClient.results(batchId);
    let isIterable = false;
    if (typeof resultsIterable === 'object' && resultsIterable !== null) {
      try {
        isIterable =
          typeof (resultsIterable as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] ===
            'function' ||
          typeof (resultsIterable as { [Symbol.iterator]?: unknown })[Symbol.iterator] ===
            'function';
      } catch {
        isIterable = false;
      }
    }
    if (!isIterable) {
      throw new Error('AI client results() did not return an iterable.');
    }
    for await (const item of resultsIterable) {
      if (!isPlainRecord(item)) continue;
      const customId = readNonEmptyId(item, 'custom_id', true);
      const result = ownProp(item, 'result');
      if (!customId || !isPlainRecord(result)) continue;
      if (ownProp(result, 'type') !== 'succeeded') continue;
      const message = ownProp(result, 'message');
      if (!isPlainRecord(message) || ownProp(message, 'stop_reason') !== 'end_turn') {
        continue;
      }
      const contentBlocks = denseArrayElements(ownProp(message, 'content'), 10);
      const firstBlock = contentBlocks[0];
      const rawTextValue = isPlainRecord(firstBlock) ? ownProp(firstBlock, 'text') : undefined;
      const rawText = typeof rawTextValue === 'string' ? rawTextValue : '';
      try {
        aiOutputs.set(customId, parseProductPointsAiResponse(rawText));
      } catch {
        logger.warn(
          'product_points_ai.parse_failed',
          `Invalid JSON from AI for master ${customId}; skipping write so master stays due.`,
          { master_id: customId }
        );
      }
    }
  } else if (apply && batchRequests.length > 0 && !boundAiClient) {
    throw new Error('Missing AI client (DOS_AI_API_KEY) when running with --apply.');
  }

  const stamp = Date.prototype.toISOString.call(now);
  const verdicts: Record<string, string> = {};
  let totalPoints = 0;

  for (const id of dueMasterIds) {
    const plan = plans.get(id)!;
    if (apply && plan.visibleClusters.length > 0 && !aiOutputs.has(id)) {
      logger.warn(
        'product_points_ai.master_deferred',
        `AI result unavailable for ${id}; keeping existing rows so master stays due.`,
        { master_id: id }
      );
      continue;
    }
    const aiOut = aiOutputs.get(id);
    const merged = mergeAndSelectAiProductPoints(
      plan.visibleClusters,
      plan.lines,
      aiOut?.rewrites ?? [],
      now
    );
    const rows: ProductPointAiInsert[] = merged.shown.map(c => ({
      master_id: id,
      criterion_key: c.criterionKey,
      kind: c.kind,
      label: toWellFormedUtf16(c.label),
      support: normalizeNonNegativeNumber(c.support),
      reviewer_count:
        typeof c.reviewerCount === 'number' &&
        Number.isSafeInteger(c.reviewerCount) &&
        c.reviewerCount >= 0
          ? Object.is(c.reviewerCount, -0)
            ? 0
            : c.reviewerCount
          : 0,
      has_expert: Boolean(c.hasExpert),
      first_seen: isValidDate(c.firstSeen) ? Date.prototype.toISOString.call(c.firstSeen) : stamp,
      last_seen: isValidDate(c.lastSeen) ? Date.prototype.toISOString.call(c.lastSeen) : stamp,
      method: 'ai',
      updated_at: stamp,
    }));
    const verdict = formatGroundedProductVerdict({
      aiVerdict: aiOut?.verdict,
      summary: merged.summary,
      reviewCount: plan.reviewCount,
      updatedAt: now,
    });
    if (verdict) defineOwnDataProperty(verdicts, id, verdict);
    const oldAiIds = (aiByMaster.get(id) ?? []).map(r => r.id);
    totalPoints += rows.length;

    logger.info(
      'product_points_ai.master',
      `${apply ? 'Writing' : 'Would write'} ${rows.length} AI points for ${id} (replacing ${oldAiIds.length} AI rows; code rows untouched).`,
      {
        master_id: id,
        points: rows.length,
        replaced: oldAiIds.length,
        verdict_ready: Boolean(verdict),
        planned_labels: apply
          ? undefined
          : rows.map(r => `${r.kind}:${r.criterion_key ?? 'general'}:${r.label}`),
      }
    );
    if (!apply) continue;

    const insertedSet = new Set<string>();
    if (rows.length > 0) {
      const tableBuilder = callResolvedMethod(supabase, 'from', 'product_points', 'product_points');
      const insertBuilder = callResolvedMethod(tableBuilder, 'insert', 'product_points', rows);
      const selectBuilder = callResolvedMethod(insertBuilder, 'select', 'product_points', 'id');
      const res = await awaitResolvedResult(selectBuilder);
      const { data: insertedRows, errorMessage } = readSupabaseResponse(res);
      if (errorMessage !== null) {
        throw new Error(`product_points AI insert for ${id}: ${errorMessage}`);
      }
      for (const r of denseArrayElements(insertedRows)) {
        if (!isPlainRecord(r)) continue;
        const rowId = ownProp(r, 'id');
        if (typeof rowId === 'string' && UUID_RE.test(rowId)) {
          insertedSet.add(rowId);
        }
      }
      if (insertedSet.size !== rows.length) {
        throw new Error(
          `product_points AI insert for ${id}: expected ${rows.length} UUIDs, got ${insertedSet.size}.`
        );
      }
      inserted += insertedSet.size;
    }
    const currentAiRows = await fetchByKey<{ id: string }>(
      supabase,
      'product_points',
      'id',
      'id',
      query => query.eq('master_id', id).eq('method', 'ai')
    );
    const currentAiIds: string[] = [];
    for (const r of denseArrayElements(currentAiRows)) {
      if (!isPlainRecord(r)) continue;
      const rowId = readNonEmptyId(r, 'id');
      if (rowId) currentAiIds.push(rowId);
    }
    const idsToDelete = [...new Set([...oldAiIds, ...currentAiIds])].filter(
      rowId => !insertedSet.has(rowId)
    );
    for (const part of chunks(idsToDelete)) {
      const tableBuilder = callResolvedMethod(supabase, 'from', 'product_points', 'product_points');
      const deleteBuilder = callResolvedMethod(tableBuilder, 'delete', 'product_points');
      const inBuilder = callResolvedMethod(deleteBuilder, 'in', 'product_points', 'id', part);
      const res = await awaitResolvedResult(inBuilder);
      const { errorMessage } = readSupabaseResponse(res);
      if (errorMessage !== null) {
        throw new Error(`product_points AI delete for ${id}: ${errorMessage}`);
      }
      deleted += part.length;
    }
  }

  logger.info(
    'product_points_ai.done',
    `${apply ? 'Wrote' : 'Dry run:'} ${totalPoints} AI points for ${dueMasterIds.length} masters (${skippedUnchanged} unchanged skipped, ${staleMasterIds.length} stale cleared).`,
    {
      apply,
      dueMasters: dueMasterIds.length,
      skippedUnchanged,
      staleClearedMasters: staleMasterIds.length,
      points: totalPoints,
      inserted,
      deleted,
    }
  );

  return {
    apply,
    dueMasters: dueMasterIds.length,
    skippedUnchanged,
    staleClearedMasters: staleMasterIds.length,
    points: totalPoints,
    inserted,
    deleted,
    verdicts,
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  (async () => {
    const { apply, force, masterId, hideAiLines, waitMinutes } = parseProductPointsAiArgs(
      process.argv.slice(2),
      process.env
    );
    const rawModel = (process.env.REVIEW_AI_MODEL || DEFAULT_REVIEW_AI_MODEL).trim();
    if (!isReviewAiModel(rawModel)) {
      throw new Error(`Unsupported REVIEW_AI_MODEL: ${JSON.stringify(rawModel)}.`);
    }

    let aiClient: ReviewAiClient | null = null;
    if (apply) {
      const aiKey = (process.env.DOS_AI_API_KEY || '').trim();
      if (!aiKey) {
        throw new Error('Missing DOS_AI_API_KEY in environment for --apply.');
      }
      const aiBase = (process.env.DOS_AI_BASE_URL || DOS_AI_DEFAULT_BASE_URL).trim();
      if (!/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(aiBase)) {
        throw new Error('DOS_AI_BASE_URL must be an https:// URL.');
      }
      aiClient = dosAiReviewAiClient(aiKey, aiBase);
    }

    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const key = (
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      ''
    ).trim();
    const email = (process.env.RATE_WORKER_EMAIL || '').trim();
    const password = process.env.RATE_WORKER_PASSWORD || '';
    if (!rawUrl.trim() || !key || !email || !password) {
      throw new Error(
        'Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL or RATE_WORKER_PASSWORD in environment.'
      );
    }
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const client = createClient(url, key, { auth: { persistSession: false } });
    const { data: auth, error: authError } = await client.auth.signInWithPassword({
      email,
      password,
    });
    if (authError || !auth.session) {
      throw new Error(
        `Sign-in as the rate_worker user failed: ${authError?.message ?? 'no session'}`
      );
    }
    try {
      const role = (auth.user?.role ?? '').trim();
      if (role !== 'rate_worker') {
        throw new Error(`The signed-in user has role '${role}', not rate_worker; refusing to run.`);
      }

      logger.info(
        'product_points_ai.target',
        `Target: ${host} (${apply ? 'apply' : 'dry run'}${force ? ', force' : ''}${hideAiLines ? ', AI lines hidden' : ''})`,
        { host, apply, force, hideAiLines, model: rawModel }
      );
      await runProductPointsAiJob(scopeSupabaseToRate(client), {
        apply,
        force,
        masterId,
        hideAiLines,
        model: rawModel,
        waitMinutes,
        aiClient,
      });
    } finally {
      await client.auth.signOut().catch(() => undefined);
    }
  })().catch((err: unknown) => {
    logger.error(
      'product_points_ai.fatal',
      `Product points AI job failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
