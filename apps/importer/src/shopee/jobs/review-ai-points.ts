/**
 * Review AI points job (DOS/Rate#1531, Docs/Proposals/2026-11-03-ai-review-points.html)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/review-ai-points.ts
 *     [--apply] [--purge <all|prompt version>] [--max <n>] [--wait-minutes <n>]
 *
 * Reads crawled user reviews, picks those that qualify (design section 1, D3),
 * sends them through the dos.ai gateway's Batch API (OpenAI format, D2 as JOY
 * decided on 2026-11-04) with a structured output schema per category
 * (section 2), checks every line it gets back (section 7.2) and
 * stores what passes as rate.review_points method 'ai' through
 * rate.store_review_ai_points, which writes the lines and the process-once
 * marker (rate.review_ai_extractions) in one transaction.
 *
 * Dry run by default: it reads, plans and logs counts and the cost ceiling,
 * and never calls a model (no key needed). `--apply` sends one batch with the
 * key in DOS_AI_API_KEY (DOS_AI_BASE_URL overrides the gateway URL), waits for
 * it (at most --wait-minutes, default 60) and stores the results.
 * It signs in as the rate_worker user (RATE_WORKER_EMAIL and
 * RATE_WORKER_PASSWORD with the publishable key), which reads the review
 * tables, writes the batch record and writes lines only through the writer.
 *
 * Switches and limits (section 8, D5):
 *   - REVIEW_AI_POINTS_ENABLED must be 'true', or the job exits before any
 *     model call; with --apply it also cancels a batch still running.
 *   - REVIEW_AI_MODEL: dos (default, Qwen3.8 27B on DOS's GPUs) or
 *     qwen3.8-max, the models the gateway's Batch API serves (D1's shape).
 *   - At most 2000 reviews a run (--max lowers it).
 *   - A monthly cap per model ($5 dos, $15 qwen3.8-max). The month's spend is the
 *     reported cost of its batches, or their reserved ceiling while running,
 *     read from rate.review_ai_batches. A batch whose ceiling would pass the
 *     cap is not sent, and the CLI exits with code 3.
 *   - `--purge all` or `--purge <version>` removes 'ai' lines and markers
 *     (dry run: it only says so). The next product-points run aggregates
 *     without them.
 *   - product-points has its own switch to hide 'ai' lines without a purge.
 *
 * Process once (section 4): a review is due when it has no marker, when its
 * text hash, the prompt version, the criteria version or its category differ
 * from its marker's, or when its marker says failed with fewer than 3
 * attempts. A batch's id and manifest are written to rate.review_ai_batches
 * right after it is created, so a run that dies collects it the next time
 * instead of sending the reviews again.
 *
 * Quality stops (section 7.2): a batch whose lines fail the evidence check
 * more than 10% of the time, or whose share of reviews with lines moves more
 * than 30 points from the last stored batch, is not stored and the run fails.
 * The batch stays 'ended': after a look, service_role marks it 'canceled' to
 * drop it, or a fixed job stores it on the next run.
 *
 * Logs hold counts only: never review text, quotes or lines. Run it from one
 * place at a time (the Rate-Services schedule), after the crawl and before
 * product-points and review-values.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { reviewDepth } from '@repo/shared-data/rules';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger, redactSensitiveString } from '../logger.js';
import {
  BoundedBodyLimitError,
  BoundedBodyTypeError,
  BoundedBodyUnavailableError,
  isAbortError,
  readBoundedResponseText,
} from '../http-bounded-body.js';
import {
  BROKER_SIGN_OUT_OPTIONS,
  signInWithRateWorkerBroker,
  takeRateWorkerBrokerConfig,
} from '../rate-worker-broker.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { reviewPointWeight, type CategoryRow, type PointMasterRow } from './product-points.js';
import {
  aiCategoryOpen,
  batchCostUsd,
  checkReviewPoints,
  DEFAULT_REVIEW_AI_MODEL,
  getRatingCriteriaVersion,
  isReviewAiModel,
  REQUEST_MAX_TOKENS,
  reserveUsd,
  REVIEW_AI_MODELS,
  REVIEW_AI_PROMPT_VERSION,
  reviewAiInstructions,
  reviewAiOutputSchema,
  reviewAiUserMessage,
  REVIEWS_PER_REQUEST,
  reviewTextHash,
  textQualifies,
  type AiPoint,
  type AiRejectReason,
  type ReviewAiModel,
} from '../review-ai-prompt.js';

const logger = createImporterLogger('ReviewAiPointsJob');

/** Reviews a run sends at most (D5). */
export const MAX_REVIEWS_PER_RUN = 2000;
/** Attempts a failed result gets in all (the writer refuses a fourth). */
export const MAX_ATTEMPTS = 3;
/** Rows per writer call; the writer takes 500. */
export const STORE_ROWS = 200;
/** Stop when more than this share of lines fail the evidence check. */
export const EVIDENCE_STOP_SHARE = 0.1;
/** ...counted once a batch returns at least this many lines. */
export const EVIDENCE_STOP_MIN_LINES = 20;
/** Stop when the share of reviews with lines moves more than this from the last batch. */
export const SHARE_JUMP_STOP = 0.3;
/** ...when both batches have at least this many reviews. */
export const SHARE_JUMP_MIN_REVIEWS = 50;
/** Exit non-zero when at least this share of a batch's requests fail. */
export const BATCH_FAILURE_EXIT_SHARE = 0.5;
const MAX_GATEWAY_REASON_CHARS = 160;
const MAX_FAILURE_REASON_BUCKETS = 32;
const DEADLOCK_ATTEMPTS = 4;
/** A batch whose results cannot be read after 28 days is treated as gone. */
const RESULTS_KEPT_MS = 28 * 24 * 60 * 60 * 1000;
const PROMPT_VERSION_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_DOS_AI_RESPONSE_CHARS = 64_000_000;
export const MAX_DOS_AI_RESPONSE_BYTES = 64_000_000;
const MAX_DOS_AI_ERROR_BODY_BYTES = 4096;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const BATCH_ENDED_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'expired',
]);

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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isSafeMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    Map.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function isSafeSet(value: unknown): value is ReadonlySet<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function isSafeDate(value: unknown): value is Date {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return Number.isFinite(Date.prototype.getTime.call(value));
  } catch {
    return false;
  }
}

function isSafeError(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isSafePromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function hasOwnStrict(obj: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return OWN_PROP_THREW;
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  return typeof process !== 'undefined' && value === process.env;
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

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || !value.trim() || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function defineOwnDataProp(
  target: object,
  key: string | number,
  value: unknown,
  enumerable = true
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = enumerable;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProp(arr, arr.length, value, true);
}

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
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
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let k = 0; k < ownNames.length; k += 1) {
    if (out.length >= safeMax) break;
    const key = ownNames[k]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= rawLength) continue;
    try {
      appendArrayElement(out, (value as Record<number, T>)[idx] as T);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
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

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

type ThenResolution =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'malformed' };

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

function resolveThenHandler(value: unknown): ThenResolution {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  if (safeIsArray(value)) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) {
          return { kind: 'malformed' };
        }
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') {
            return { kind: 'malformed' };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') {
            return { kind: 'malformed' };
          }
          return {
            kind: 'fn',
            fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        if (typeof desc.value === 'function') {
          return {
            kind: 'fn',
            fn: (desc.value as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        return { kind: 'none' };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { kind: 'none' };
  } catch {
    return { kind: 'malformed' };
  }
}

function hasAccessorThenTrap(value: unknown): boolean {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (desc && ('get' in desc || 'set' in desc)) {
          return true;
        }
        return false;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return false;
  } catch {
    return true;
  }
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (isSafePromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved);
  }
  if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return wrapResolvedRaw(MALFORMED_ENVELOPE);
    }
  }
  const thenRes = resolveThenHandler(value);
  if (thenRes.kind === 'malformed') {
    return wrapResolvedRaw(MALFORMED_ENVELOPE);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(value);
  }
  const resolved = await new Promise<unknown>((resolve, reject) => {
    thenRes.fn(resolve, reject);
  });
  return wrapResolvedRaw(hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved);
}

function readProtoChainProp(
  obj: unknown,
  propName: string
): { readonly found: boolean; readonly value: unknown; readonly threw: boolean } {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(propName)) {
    return { found: false, value: undefined, threw: false };
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, propName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, propName);
        if (!desc) {
          return { found: false, value: undefined, threw: false };
        }
        if ('get' in desc && typeof desc.get === 'function') {
          return { found: true, value: desc.get.call(obj), threw: false };
        }
        if ('value' in desc) {
          return { found: true, value: desc.value, threw: false };
        }
        return { found: false, value: undefined, threw: false };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { found: false, value: undefined, threw: false };
  } catch {
    return { found: true, value: undefined, threw: true };
  }
}

function releaseResponseBody(response: unknown): void {
  try {
    const bodyUsedProp = readProtoChainProp(response, 'bodyUsed');
    if (!bodyUsedProp.threw && bodyUsedProp.found && bodyUsedProp.value === true) return;
    const bodyProp = readProtoChainProp(response, 'body');
    if (bodyProp.threw || !bodyProp.found) return;
    const body = bodyProp.value;
    if (typeof body !== 'object' || body === null) return;
    const cancelFn = resolveObjectMethod<() => unknown>(body, 'cancel');
    if (!cancelFn) return;
    const result = cancelFn();
    if (isSafePromise(result)) {
      void result.catch(() => {});
      return;
    }
    if (typeof result === 'object' && result !== null) {
      const thenFn = resolveObjectMethod<
        (onFulfilled: () => void, onRejected: () => void) => unknown
      >(result, 'then');
      if (thenFn) {
        thenFn(
          () => {},
          () => {}
        );
      }
    }
  } catch {
    // Ignore stream cleanup failures on unread or malformed responses.
  }
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = sliceWellFormedUtf16(rawError.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError === 'boolean') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError === 'bigint') {
    return `unexpected error value (${String(rawError)})`;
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
  const msg = readOwnPropStrict(rawError, 'message');
  if (msg === OWN_PROP_THREW) return 'unknown error';
  if (typeof msg === 'string') {
    const cleaned = sliceWellFormedUtf16(msg.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  const details = readOwnPropStrict(rawError, 'details');
  if (details === OWN_PROP_THREW) return 'unknown error';
  if (typeof details === 'string') {
    const cleaned = sliceWellFormedUtf16(details.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  const code = readOwnPropStrict(rawError, 'code');
  if (code === OWN_PROP_THREW) return 'unknown error';
  if (typeof code === 'string') {
    const cleaned = sliceWellFormedUtf16(code.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  return 'unknown error';
}

function readSupabaseErrorCode(rawError: unknown): string | null {
  if (
    rawError === OWN_PROP_THREW ||
    typeof rawError !== 'object' ||
    rawError === null ||
    safeIsArray(rawError)
  ) {
    return null;
  }
  const rawCode = readOwnPropStrict(rawError, 'code');
  if (rawCode === OWN_PROP_THREW || typeof rawCode !== 'string' || /\p{Cc}/u.test(rawCode)) {
    return null;
  }
  const trimmed = rawCode.trim();
  return trimmed || null;
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(
  envelope: Record<string, unknown>,
  options: { readonly allowNoContent: boolean }
): PostgrestStatusValidation {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) {
    return { ok: true, status: undefined };
  }
  const rawStatus = readOwnPropStrict(envelope, 'status');
  if (rawStatus === undefined) {
    return { ok: true, status: undefined };
  }
  if (rawStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus) || Object.is(rawStatus, -0)) {
    const described = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (
    rawStatus < 200 ||
    rawStatus >= 300 ||
    rawStatus === 205 ||
    (!options.allowNoContent && rawStatus === 204)
  ) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

function readSupabaseResponse(
  raw: unknown,
  options: { readonly allowNoContent: boolean }
): {
  data: unknown;
  hasData: boolean;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST response error getter threw',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, hasData: false, errorMessage };
  }

  const statusResult = validatePostgrestStatus(raw, options);
  if (!statusResult.ok) {
    return { data: null, hasData: false, errorMessage: statusResult.problem };
  }

  if (!hasData && (!hasError || rawError === undefined)) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (hasData && rawData === undefined) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST returned an undefined write payload',
    };
  }
  if (statusResult.status === 204 && hasData && rawData !== null) {
    return {
      data: null,
      hasData: false,
      errorMessage: 'PostgREST returned HTTP 204 with unexpected payload',
    };
  }

  return {
    data: hasData ? rawData : null,
    hasData,
    errorMessage: null,
  };
}

/**
 * Validates optional non-null `data` returned by a PostgREST write envelope.
 * Minimal writes (`{ error: null }`, `{ data: null, error: null }`, HTTP
 * 200/201 with `data: null` on insert, and HTTP 200/201/204 with `data: null`
 * on update) pass without chaining `.select()`. Non-null `data` must be a
 * dense array of plain rows matching the write cardinality so
 * `@supabase/postgrest-js` 404-array rewrites (`{ data: [], error: null,
 * status: 200 }`) fail closed.
 */
function validateWriteResponseData(
  data: unknown,
  hasData: boolean,
  op: 'insert' | 'update',
  expectedCount: number
): string | null {
  if (!hasData || data === null) {
    return null;
  }
  if (!safeIsArray(data)) {
    return `PostgREST ${op} returned unexpected non-array data`;
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    return `PostgREST ${op} response data length getter threw`;
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    return `PostgREST ${op} returned array with invalid length`;
  }
  if (len !== expectedCount) {
    return `PostgREST ${op} returned ${len} rows (expected ${expectedCount})`;
  }
  for (let i = 0; i < len; i += 1) {
    const present = hasOwnStrict(data, String(i));
    if (present === OWN_PROP_THREW) {
      return `PostgREST ${op} returned unreadable row at index ${i}`;
    }
    if (!present) {
      return `PostgREST ${op} returned sparse row at index ${i}`;
    }
    let row: unknown;
    try {
      row = data[i];
    } catch {
      return `PostgREST ${op} returned unreadable row at index ${i}`;
    }
    if (!isPlainEnvelope(row)) {
      return `PostgREST ${op} returned non-plain row at index ${i}`;
    }
  }
  return null;
}

function readSupabaseRpcResponse(raw: unknown): {
  data: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response error getter threw',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return {
      data: null,
      errorCode: readSupabaseErrorCode(rawError),
      errorMessage,
    };
  }

  const statusResult = validatePostgrestStatus(raw, { allowNoContent: false });
  if (!statusResult.ok) {
    return { data: null, errorCode: null, errorMessage: statusResult.problem };
  }

  if (!hasData) {
    return {
      data: null,
      errorCode: null,
      errorMessage:
        !hasError || rawError === undefined
          ? 'PostgREST returned an empty response envelope'
          : 'PostgREST RPC returned missing data',
    };
  }

  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (!isPlainRecord(rawData)) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST RPC returned malformed data payload',
    };
  }
  try {
    Reflect.ownKeys(rawData);
  } catch {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST RPC returned unreadable data payload',
    };
  }

  return {
    data: rawData,
    errorCode: null,
    errorMessage: null,
  };
}

export interface VerifiedWorkerAuth {
  readonly session: Record<string, unknown>;
  readonly user: Record<string, unknown>;
  readonly role: string;
}

/**
 * Validates the `client.auth.signInWithPassword(...)` response envelope as a plain
 * record before dereferencing `session` / `access_token` / `user` / `role`, failing
 * closed on malformed envelopes, throwing getters, prototype pollution, bad status,
 * missing or empty `access_token`, or non-worker roles.
 */
export function validateWorkerAuthResponse(raw: unknown): VerifiedWorkerAuth {
  if (!isPlainEnvelope(raw)) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth response envelope');
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth response envelope');
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth response error getter threw');
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    throw new Error(`Sign-in as the rate_worker user failed: ${errorMessage}`);
  }
  const statusResult = validatePostgrestStatus(raw, { allowNoContent: false });
  if (!statusResult.ok) {
    throw new Error(`Sign-in as the rate_worker user failed: ${statusResult.problem}`);
  }
  if (!hasData) {
    throw new Error('Sign-in as the rate_worker user failed: missing auth data');
  }
  const authData = readOwnPropStrict(raw, 'data');
  if (authData === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth response data getter threw');
  }
  if (!isPlainEnvelope(authData)) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth data');
  }
  const hasSession = hasOwnStrict(authData, 'session');
  if (hasSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth session');
  }
  const rawSession = hasSession ? readOwnPropStrict(authData, 'session') : undefined;
  if (rawSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth session getter threw');
  }
  if (!isPlainEnvelope(rawSession)) {
    throw new Error('Sign-in as the rate_worker user failed: no session');
  }
  const hasAccessToken = hasOwnStrict(rawSession, 'access_token');
  if (hasAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable session access_token');
  }
  if (!hasAccessToken) {
    throw new Error('Sign-in as the rate_worker user failed: missing session access_token');
  }
  const rawAccessToken = readOwnPropStrict(rawSession, 'access_token');
  if (rawAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: session access_token getter threw');
  }
  if (
    typeof rawAccessToken !== 'string' ||
    rawAccessToken.trim().length === 0 ||
    /[\s\p{Cc}]/u.test(rawAccessToken) ||
    toWellFormedUtf16(rawAccessToken) !== rawAccessToken
  ) {
    throw new Error('Sign-in as the rate_worker user failed: invalid session access_token');
  }
  const hasUser = hasOwnStrict(authData, 'user');
  if (hasUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth user');
  }
  const rawUser = hasUser ? readOwnPropStrict(authData, 'user') : undefined;
  if (rawUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth user getter threw');
  }
  if (!isPlainEnvelope(rawUser)) {
    throw new Error('Sign-in as the rate_worker user failed: missing or malformed auth user');
  }
  const hasRole = hasOwnStrict(rawUser, 'role');
  if (hasRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable user role');
  }
  const rawRole = hasRole ? readOwnPropStrict(rawUser, 'role') : undefined;
  if (rawRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: user role getter threw');
  }
  if (typeof rawRole !== 'string' || /\p{Cc}/u.test(rawRole)) {
    const displayRole =
      typeof rawRole === 'string'
        ? sliceWellFormedUtf16(rawRole.replace(/\p{Cc}+/gu, ' ').trim(), 64)
        : '';
    throw new Error(
      `The signed-in user has role '${displayRole}', not rate_worker; refusing to run.`
    );
  }
  const role = rawRole.trim();
  if (role !== 'rate_worker') {
    throw new Error(
      `The signed-in user has role '${sliceWellFormedUtf16(role, 64)}', not rate_worker; refusing to run.`
    );
  }
  return { session: rawSession, user: rawUser, role };
}

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    if (/\p{Cc}/u.test(raw)) return null;
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return null;
    return parsed === 0 ? 0 : parsed;
  }
  return null;
}

function parseFiniteNonNegativeNumber(raw: unknown): number {
  const n = parseFiniteNumber(raw);
  if (n === null || n <= 0) return 0;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

function safeJsonReviver(key: string, value: unknown): unknown {
  if (key !== '' && isUnsafeObjectKey(key)) {
    return undefined;
  }
  return value;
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

// --- The model client: the Batch API as the job uses it, so tests pass a fake. ------------

/** One line of a dos.ai (OpenAI-format) batch input file. */
export interface BatchRequest {
  custom_id: string;
  method: 'POST';
  url: '/v1/chat/completions';
  body: {
    model: ReviewAiModel;
    max_tokens: number;
    temperature: number;
    stream: false;
    messages: [{ role: 'system'; content: string }, { role: 'user'; content: string }];
    response_format: {
      type: 'json_schema';
      json_schema: { name: string; strict: true; schema: Record<string, unknown> };
    };
  };
}

export interface BatchUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export type BatchResult =
  | {
      custom_id: string;
      result: {
        type: 'succeeded';
        message: {
          stop_reason: string | null;
          content: { type: string; text?: string }[];
          usage: BatchUsage;
        };
      };
    }
  | {
      custom_id: string;
      result: {
        type: 'errored' | 'expired' | 'canceled' | 'unbilled' | 'transient';
        statusCode?: number;
        errorCode?: string;
        reason?: string;
      };
    };

export interface ReviewAiClient {
  createBatch(requests: BatchRequest[]): Promise<{ id: string }>;
  batchStatus(id: string): Promise<'in_progress' | 'canceling' | 'ended'>;
  results(id: string): AsyncIterable<BatchResult>;
  cancelBatch(id: string): Promise<void>;
}

/** The dos.ai gateway's default base URL, as the importer's other AI clients use it. */
export const DOS_AI_DEFAULT_BASE_URL = 'https://api.dos.me/v1';
const DOS_AI_TIMEOUT_MS = 60_000;
const DOS_AI_ATTEMPTS = 3;

const GATEWAY_PAYLOAD_ECHO_RE =
  /(?:\\?["'])?(?:messages|reviews|prompt|input|content|text|comment|body)(?:\\?["'])?\s*[:=]\s*(?:\\?["'[{])/i;
const TRANSIENT_GATEWAY_CODE_RE =
  /(?:^|[_-])(?:unavailable|rate_?limit(?:_?exceeded)?|too_?many_?requests|overloaded|bad_?gateway|gateway_?timeout|upstream_?timeout|request_?timeout|timed?_?out|timeout|service_?unavailable|backend_?unavailable|model_?route_?unavailable|route_?unavailable|server_?error|internal_?server_?error|connection_?(?:refused|reset|closed|unavailable|timeout)|econnrefused|econnreset|etimedout|ehostunreach)(?:$|[_-])/i;
const TRANSIENT_GATEWAY_REASON_RE =
  /\b(?:all backends unavailable|model route unavailable|no (?:healthy |available )?backends?|service unavailable|bad gateway|gateway timeout|upstream timeout|request timeout|timed?\s*out|too many requests|rate limit(?:ed| exceeded)?|temporarily unavailable|temporarily overloaded|overloaded|connection (?:refused|reset|closed|unavailable|timed?\s*out)|econnrefused|econnreset|etimedout|ehostunreach)\b|\b(?:route|backends?|upstream|gateway|service|model|server)\s+(?:is\s+|are\s+)?(?:temporarily\s+)?unavailable\b/i;

/**
 * Sanitizes a gateway error string so logs never contain review text, secrets,
 * control characters, or unbounded payloads.
 */
export function sanitizeGatewayErrorReason(
  raw: unknown,
  maxLen = MAX_GATEWAY_REASON_CHARS
): string {
  if (typeof raw !== 'string' || !raw) return '';
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 1
      ? Math.min(Math.floor(maxLen), MAX_GATEWAY_REASON_CHARS)
      : MAX_GATEWAY_REASON_CHARS;
  const bounded = raw.length > 4096 ? raw.slice(0, 4096) : raw;
  const preview = formatDosAiBodyPreview(bounded, 400);
  if (!preview) return '';
  let cleaned = redactSensitiveString(preview);
  const echoMatch = GATEWAY_PAYLOAD_ECHO_RE.exec(cleaned);
  if (echoMatch) {
    const prefix = cleaned
      .slice(0, echoMatch.index)
      .replace(/[\s:,{[(-]+$/, '')
      .trim();
    cleaned = prefix || 'gateway_payload_error';
  }
  return sliceWellFormedUtf16(cleaned.trim(), safeMax).trim();
}

function buildGatewayFailureReason(input: {
  statusCode?: number;
  errorCode?: string;
  errorMessage?: string;
}): string {
  const { statusCode, errorCode, errorMessage } = input;
  const detail = errorMessage || errorCode || '';
  if (statusCode !== undefined && detail) {
    const prefix = `http ${statusCode}`;
    return detail.toLowerCase().startsWith(prefix)
      ? sliceWellFormedUtf16(detail, MAX_GATEWAY_REASON_CHARS)
      : sliceWellFormedUtf16(`${prefix}: ${detail}`, MAX_GATEWAY_REASON_CHARS);
  }
  if (detail) return sliceWellFormedUtf16(detail, MAX_GATEWAY_REASON_CHARS);
  if (statusCode !== undefined) return `http ${statusCode}`;
  return '';
}

/**
 * Returns true when gateway error metadata indicates a transient availability
 * outage (route/backends unavailable, HTTP 429/408/5xx, timeout, connection loss)
 * that should keep items due without spending a retry attempt.
 */
export function isTransientGatewayError(info: {
  statusCode?: unknown;
  errorCode?: unknown;
  reason?: unknown;
}): boolean {
  if (!isPlainRecord(info)) return false;
  const rawStatus = ownProp(info, 'statusCode');
  if (
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    (rawStatus === 429 || rawStatus === 408 || (rawStatus >= 500 && rawStatus <= 599))
  ) {
    return true;
  }
  const rawCode = readOwnString(info, 'errorCode');
  if (rawCode) {
    const cleanCode = sanitizeGatewayErrorReason(rawCode, 80);
    if (cleanCode && TRANSIENT_GATEWAY_CODE_RE.test(cleanCode)) return true;
  }
  const rawReason = readOwnString(info, 'reason');
  if (rawReason) {
    const cleanReason = sanitizeGatewayErrorReason(rawReason, MAX_GATEWAY_REASON_CHARS);
    if (cleanReason && TRANSIENT_GATEWAY_REASON_RE.test(cleanReason)) return true;
  }
  return false;
}

/**
 * Extracts a sanitized failure reason from a non-succeeded BatchResult payload,
 * falling back to `fallbackReason` when the gateway supplied no error detail.
 */
export function extractBatchResultFailureReason(
  rawResult: unknown,
  fallbackReason: string
): string {
  const safeFallback = sanitizeGatewayErrorReason(fallbackReason, 80) || 'errored';
  if (!isPlainRecord(rawResult)) return safeFallback;
  const rawStatus = ownProp(rawResult, 'statusCode');
  const statusCode =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599 &&
    rawStatus !== 200
      ? rawStatus
      : undefined;
  const errorCode = sanitizeGatewayErrorReason(readOwnString(rawResult, 'errorCode') ?? '', 80);
  const errorMessage = sanitizeGatewayErrorReason(readOwnString(rawResult, 'reason') ?? '');
  return buildGatewayFailureReason({ statusCode, errorCode, errorMessage }) || safeFallback;
}

/** Increments a sanitized failure reason counter while preventing prototype pollution. */
export function recordFailureReasonCount(counts: Record<string, number>, rawReason: string): void {
  if (!isPlainRecord(counts)) return;
  const sanitized = sanitizeGatewayErrorReason(rawReason, 120);
  const key = !sanitized || isUnsafeObjectKey(sanitized) ? 'unknown_error' : sanitized;
  const prev =
    Object.prototype.hasOwnProperty.call(counts, key) && typeof counts[key] === 'number'
      ? counts[key]!
      : 0;
  if (prev === 0 && Object.keys(counts).length >= MAX_FAILURE_REASON_BUCKETS) {
    const otherPrev =
      Object.prototype.hasOwnProperty.call(counts, 'other') && typeof counts.other === 'number'
        ? counts.other!
        : 0;
    defineOwnDataProp(counts, 'other', otherPrev + 1);
    return;
  }
  defineOwnDataProp(counts, key, prev + 1);
}

/** Formats failure reason counts as a concise deterministic string for structured log messages. */
export function formatFailureReasonsSummary(counts: Record<string, number>): string {
  if (!isPlainRecord(counts)) return 'none';
  const entries: [string, number][] = [];
  for (const key of Object.keys(counts)) {
    if (isUnsafeObjectKey(key)) continue;
    const val = ownProp(counts, key);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      entries.push([key, val]);
    }
  }
  if (entries.length === 0) return 'none';
  entries.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.map(([reason, count]) => `${reason} (${count})`).join('; ');
}

/**
 * True when all requests in a non-empty batch failed or the failed share meets
 * or exceeds BATCH_FAILURE_EXIT_SHARE (50%).
 */
export function isBatchFailureThresholdExceeded(
  totalRequests: number,
  failedRequests: number
): boolean {
  if (
    typeof totalRequests !== 'number' ||
    !Number.isFinite(totalRequests) ||
    totalRequests <= 0 ||
    typeof failedRequests !== 'number' ||
    !Number.isFinite(failedRequests) ||
    failedRequests <= 0
  ) {
    return false;
  }
  return (
    failedRequests >= totalRequests || failedRequests / totalRequests >= BATCH_FAILURE_EXIT_SHARE
  );
}

/** One line of a dos.ai batch output file (OpenAI batch format). */
interface DosAiOutputLine {
  custom_id?: string;
  response?: {
    status_code?: number;
    body?: {
      choices?: { message?: { content?: string | null }; finish_reason?: string | null }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
      };
      error?: { code?: string; type?: string; message?: string } | string | null;
      code?: string | null;
      message?: string | null;
      detail?: string | null;
    };
  } | null;
  error?: { code?: string; type?: string; message?: string } | null;
}

/**
 * A dos.ai output line as the job reads results: a 200 response is a
 * message whose stop reason is the finish reason ('stop' ends normally,
 * 'length' is cut off, 'content_filter' is refused); a line the gateway did
 * not run for want of credits (402, insufficient_credits) is 'unbilled', and
 * transient gateway availability errors (route/backends unavailable, 429, 408,
 * 5xx, timeout/connection unavailable) are 'transient', so their reviews stay
 * due without spending an attempt; anything else errored.
 * Cached prompt tokens are split out of prompt_tokens.
 */
export function fromDosAiOutputLine(line: DosAiOutputLine): BatchResult | null {
  if (!isPlainRecord(line)) return null;
  const customId = readOwnString(line, 'custom_id');
  if (
    !customId ||
    !customId.trim() ||
    customId.length > 256 ||
    /\p{Cc}/u.test(customId) ||
    isUnsafeObjectKey(customId) ||
    toWellFormedUtf16(customId) !== customId
  ) {
    return null;
  }

  const rawResponse = ownProp(line, 'response');
  const response = isPlainRecord(rawResponse) ? rawResponse : null;
  const rawError = readOwnPropStrict(line, 'error');
  const hasError = rawError === OWN_PROP_THREW || Boolean(rawError);
  const errorObj = rawError !== OWN_PROP_THREW && isPlainRecord(rawError) ? rawError : null;
  const rawStatusCode = response ? ownProp(response, 'status_code') : undefined;
  const statusCode =
    typeof rawStatusCode === 'number' &&
    Number.isInteger(rawStatusCode) &&
    rawStatusCode >= 100 &&
    rawStatusCode <= 599
      ? rawStatusCode
      : undefined;
  const rawBody = response ? ownProp(response, 'body') : undefined;
  const body = isPlainRecord(rawBody) ? rawBody : null;

  const isHttpNon200 = statusCode !== undefined && statusCode !== 200;
  if (hasError || statusCode !== 200 || !body) {
    const topErrorCode =
      (errorObj ? readOwnString(errorObj, 'code') : null) ??
      (errorObj ? readOwnString(errorObj, 'type') : null) ??
      '';
    const topErrorMessage = errorObj
      ? (readOwnString(errorObj, 'message') ?? '')
      : typeof rawError === 'string'
        ? rawError
        : '';
    const rawBodyError = isHttpNon200 && body ? ownProp(body, 'error') : undefined;
    const bodyErrorObj = isPlainRecord(rawBodyError) ? rawBodyError : null;
    const bodyErrorCode =
      (bodyErrorObj ? readOwnString(bodyErrorObj, 'code') : null) ??
      (bodyErrorObj ? readOwnString(bodyErrorObj, 'type') : null) ??
      (isHttpNon200 && body ? readOwnString(body, 'code') : null) ??
      '';
    const bodyErrorMessage =
      (bodyErrorObj ? readOwnString(bodyErrorObj, 'message') : null) ??
      (typeof rawBodyError === 'string' ? rawBodyError : null) ??
      (isHttpNon200 && body ? readOwnString(body, 'message') : null) ??
      (isHttpNon200 && body ? readOwnString(body, 'detail') : null) ??
      (isHttpNon200 && typeof rawBody === 'string' ? rawBody : null) ??
      '';

    const effectiveStatusCode = isHttpNon200 ? statusCode : undefined;
    const errorCode = sanitizeGatewayErrorReason(topErrorCode || bodyErrorCode, 80);
    const errorMessage = sanitizeGatewayErrorReason(topErrorMessage || bodyErrorMessage);
    const reason = buildGatewayFailureReason({
      statusCode: effectiveStatusCode,
      errorCode,
      errorMessage,
    });

    const failureMeta: { statusCode?: number; errorCode?: string; reason?: string } = {};
    if (effectiveStatusCode !== undefined) failureMeta.statusCode = effectiveStatusCode;
    if (errorCode) failureMeta.errorCode = errorCode;
    if (reason) failureMeta.reason = reason;

    if (
      effectiveStatusCode === 402 ||
      /insufficient|credit|balance/i.test(errorCode) ||
      /insufficient\s+credits?|out\s+of\s+credits?|insufficient\s+balance/i.test(errorMessage)
    ) {
      return { custom_id: customId, result: { type: 'unbilled', ...failureMeta } };
    }
    if (
      isTransientGatewayError({
        statusCode: effectiveStatusCode,
        errorCode,
        reason: errorMessage || reason,
      })
    ) {
      return { custom_id: customId, result: { type: 'transient', ...failureMeta } };
    }
    return { custom_id: customId, result: { type: 'errored', ...failureMeta } };
  }

  const choices = denseArrayElements(ownProp(body, 'choices'), MAX_EMBED_ARRAY_ITEMS);
  const choice = choices.length > 0 && isPlainRecord(choices[0]) ? choices[0] : null;
  const rawFinish = choice ? readOwnString(choice, 'finish_reason') : null;
  const finish = rawFinish !== null ? sliceWellFormedUtf16(rawFinish, 64) : null;
  const rawMessage = choice ? ownProp(choice, 'message') : undefined;
  const message = isPlainRecord(rawMessage) ? rawMessage : null;
  const contentText = toWellFormedUtf16((message ? readOwnString(message, 'content') : null) ?? '');
  const rawUsage = ownProp(body, 'usage');
  const usage = isPlainRecord(rawUsage) ? rawUsage : null;
  const rawPromptDetails = usage ? ownProp(usage, 'prompt_tokens_details') : undefined;
  const promptDetails = isPlainRecord(rawPromptDetails) ? rawPromptDetails : null;
  const n = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, Number.MAX_SAFE_INTEGER) : 0;
  const cachedRead = n(promptDetails ? ownProp(promptDetails, 'cached_tokens') : undefined);
  const cachedWrite = n(promptDetails ? ownProp(promptDetails, 'cache_write_tokens') : undefined);
  const promptTokens = n(usage ? ownProp(usage, 'prompt_tokens') : undefined);
  const uncachedPrompt = promptTokens - cachedRead - cachedWrite;
  return {
    custom_id: customId,
    result: {
      type: 'succeeded',
      message: {
        stop_reason:
          finish === 'stop'
            ? 'end_turn'
            : finish === 'length'
              ? 'max_tokens'
              : finish === 'content_filter'
                ? 'refusal'
                : finish,
        content: [{ type: 'text', text: contentText }],
        usage: {
          input_tokens: uncachedPrompt > 0 ? uncachedPrompt : 0,
          output_tokens: n(usage ? ownProp(usage, 'completion_tokens') : undefined),
          cache_read_input_tokens: cachedRead,
          cache_creation_input_tokens: cachedWrite,
        },
      },
    },
  };
}

/**
 * A batch whose results will never come: the gateway failed it as a whole
 * (a refused file, a Zero Data Retention organization, no credits at start),
 * it ended with no output, or its output file is gone. The job closes its row
 * and stores nothing, so its reviews are due again without spending an attempt.
 */
export class BatchGoneError extends Error {
  constructor(
    message: string,
    readonly status: 'canceled' | 'expired'
  ) {
    super(message);
    this.name = 'BatchGoneError';
  }
}

/**
 * The real client: the dos.ai gateway's OpenAI-compatible Files and Batch API
 * (POST /files, POST /batches, GET /batches/:id, POST /batches/:id/cancel,
 * GET /files/:id/content), with the key in DOS_AI_API_KEY as a Bearer token.
 * Each call, body included, has a timeout. A 429 or 5xx, or a network error,
 * is retried, except on POST /batches: a batch may have been created behind a
 * lost answer, and a retry would run and bill a second one, so that call is
 * retried only on 429 (refused before anything was created). A 402 (no
 * credits left) stops the run.
 */
/** Linear O(n) replacement for `.replace(/\/+$/, '')` without end-anchored backtracking. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* / */) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

function sliceWellFormedUtf16(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return toWellFormedUtf16(value);
  let preEnd = maxUnits;
  if (preEnd > 0) {
    const prev = value.charCodeAt(preEnd - 1);
    const next = value.charCodeAt(preEnd);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      preEnd -= 1;
    }
  }
  return toWellFormedUtf16(value.slice(0, preEnd));
}

function formatDosAiBodyPreview(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string' || !raw) return '';
  const boundedRaw = raw.length > 65_536 ? raw.slice(0, 65_536) : raw;
  const collapsed = boundedRaw
    .replace(/[\r\n\t\p{Cc}]+/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const redacted = collapsed
    .replace(/Bearer\s+[^\s\x22\x27]+/gi, 'Bearer [redacted]')
    .replace(/\bdos_sk_[^\s\x22\x27]+/gi, '[redacted-key]');
  return sliceWellFormedUtf16(redacted, maxLen);
}

function isPrivateOrRestrictedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrRestrictedIpv6(host: string): boolean {
  if (!host.startsWith('[') || !host.endsWith(']')) return false;
  const inner = host.slice(1, -1).toLowerCase();
  if (!inner) return true;
  if (inner === '::' || inner === '::1') return true;
  if (inner.includes('::ffff:') || inner.startsWith('0:0:0:0:0:ffff:')) return true;
  if (/^(?:0+:){5,7}0*[01]?$/.test(inner)) return true;
  if (/^(?:(?:fc|fd|ff)[0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(inner)) return true;
  return false;
}

function validateDosAiBaseUrl(rawBaseUrl: unknown): string {
  if (typeof rawBaseUrl !== 'string') {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  const stripped = trimTrailingSlashes(rawBaseUrl.trim());
  if (!stripped || stripped.length > 2048 || /[\s\p{Cc}\p{Cf}<>\x22\x27\\]/u.test(stripped)) {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  if (toWellFormedUtf16(stripped) !== stripped) {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  const hostLower = parsed.hostname.toLowerCase();
  const isIpv6 = hostLower.startsWith('[') && hostLower.endsWith(']');
  if (
    !hostLower ||
    hostLower.startsWith('.') ||
    hostLower.endsWith('.') ||
    hostLower.includes('..') ||
    (!isIpv6 && !hostLower.includes('.')) ||
    hostLower.endsWith('.localhost') ||
    hostLower.endsWith('.local') ||
    hostLower.endsWith('.internal') ||
    hostLower.endsWith('.arpa') ||
    isPrivateOrRestrictedIpv4(hostLower) ||
    isPrivateOrRestrictedIpv6(hostLower)
  ) {
    throw new Error('DOS_AI_BASE_URL must be an https URL.');
  }
  return trimTrailingSlashes(parsed.toString());
}

function validateDosAiApiKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string' || rawKey.length > 512) {
    throw new Error('DOS_AI_API_KEY is required.');
  }
  if (toWellFormedUtf16(rawKey) !== rawKey) {
    throw new Error('DOS_AI_API_KEY contains invalid UTF-16 surrogates.');
  }
  const trimmed = rawKey.trim();
  if (!trimmed || /[\s\p{Cc}\p{Cf}]/u.test(trimmed)) {
    throw new Error('DOS_AI_API_KEY is missing or malformed.');
  }
  return trimmed;
}

function normalizeErrorMessage(err: unknown, fallbackMessage = 'request failed'): string {
  if (isSafeError(err)) {
    try {
      const desc = Object.getOwnPropertyDescriptor(err, 'message');
      if (!desc || 'value' in desc) {
        const clean = formatDosAiBodyPreview(err.message, 240);
        if (clean) return clean;
      }
    } catch {
      return fallbackMessage;
    }
  }
  if (typeof err === 'string') {
    return formatDosAiBodyPreview(err, 240) || fallbackMessage;
  }
  if (typeof err === 'object' && err !== null && !safeIsArray(err)) {
    const msg = ownProp(err, 'message');
    if (typeof msg === 'string') {
      return formatDosAiBodyPreview(msg, 240) || fallbackMessage;
    }
  }
  return fallbackMessage;
}

function normalizeThrownFetchError(err: unknown, fallbackMessage: string): Error {
  if (isSafeError(err)) {
    try {
      const desc = Object.getOwnPropertyDescriptor(err, 'message');
      if (!desc || 'value' in desc) {
        void err.message;
        return err;
      }
    } catch {
      return new Error(fallbackMessage);
    }
  }
  return new Error(normalizeErrorMessage(err, fallbackMessage));
}

function toJsonSafeValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'string') {
    return toWellFormedUtf16(value);
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (safeIsArray(value)) {
    const items = denseArrayElements(value, MAX_CATALOG_ARRAY_ITEMS, true);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const next = toJsonSafeValue(items[i], depth + 1);
      appendArrayElement(out, next === undefined ? null : next);
    }
    defineOwnDataProp(out, 'toJSON', undefined, false);
    return out;
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  defineOwnDataProp(out, 'toJSON', undefined, false);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const key of keys) {
    if (key === 'toJSON' || isUnsafeObjectKey(key)) continue;
    const prop = readOwnPropStrict(value, key);
    if (prop === OWN_PROP_THREW || prop === undefined) continue;
    const next = toJsonSafeValue(prop, depth + 1);
    if (next === undefined) continue;
    defineOwnDataProp(out, key, next, true);
  }
  return out;
}

async function readDosAiResponse(
  response: unknown,
  method: string,
  path: string,
  signal?: AbortSignal
): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string }> {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    throw new Error(`dos.ai ${method} ${path}: returned non-object HTTP response.`);
  }
  const statusProp = readProtoChainProp(response, 'status');
  if (
    statusProp.threw ||
    !statusProp.found ||
    typeof statusProp.value !== 'number' ||
    !Number.isInteger(statusProp.value) ||
    statusProp.value < 100 ||
    statusProp.value > 599
  ) {
    releaseResponseBody(response);
    throw new Error(`dos.ai ${method} ${path}: response status could not be read.`);
  }
  const status = statusProp.value;
  const okProp = readProtoChainProp(response, 'ok');
  const isExplicitNotOk = !okProp.threw && okProp.found && okProp.value === false;

  if (status < 200 || status >= 300 || isExplicitNotOk) {
    let errText = '';
    try {
      const maybeText = await readBoundedResponseText(response, {
        maxBytes: MAX_DOS_AI_ERROR_BODY_BYTES,
        signal,
        truncateOnLimit: true,
      });
      errText = maybeText.slice(0, 2048);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw err;
      }
      errText = '';
    }
    if (status >= 200 && status < 300 && isExplicitNotOk) {
      throw new Error(`dos.ai ${method} ${path}: response marked ok=false`);
    }
    return { status, ok: false, text: errText };
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedResponseText(response, {
      maxBytes: MAX_DOS_AI_RESPONSE_BYTES,
      signal,
    });
  } catch (err) {
    if (err instanceof BoundedBodyLimitError) {
      throw new Error(`dos.ai ${method} ${path}: response body exceeds maximum allowed size.`, {
        cause: err,
      });
    }
    if (err instanceof BoundedBodyUnavailableError) {
      throw new Error(`dos.ai ${method} ${path}: response is missing a text() method.`);
    }
    if (err instanceof BoundedBodyTypeError) {
      throw new Error(`dos.ai ${method} ${path}: response text() must return a string.`);
    }
    if (isAbortError(err) || signal?.aborted) {
      throw err;
    }
    throw new Error(`dos.ai ${method} ${path}: response body could not be read.`);
  }
  if (rawBody.length > MAX_DOS_AI_RESPONSE_CHARS) {
    throw new Error(`dos.ai ${method} ${path}: response body exceeds maximum allowed size.`, {
      cause: new BoundedBodyLimitError(MAX_DOS_AI_RESPONSE_BYTES),
    });
  }
  return { status, ok: true, text: rawBody };
}

export function parseDosAiJsonResponse<T>(text: string, method: string, path: string): T {
  const safeMethod =
    typeof method === 'string' ? method.replace(/\p{Cc}+/gu, ' ').trim() || 'GET' : 'GET';
  const safePath = typeof path === 'string' ? path.replace(/\p{Cc}+/gu, ' ').trim() || '/' : '/';
  if (typeof text !== 'string') {
    throw new Error(`dos.ai ${safeMethod} ${safePath}: invalid JSON response (empty body)`);
  }
  if (text.length > MAX_DOS_AI_RESPONSE_CHARS) {
    throw new Error(`dos.ai ${safeMethod} ${safePath}: response body exceeds maximum allowed size`);
  }
  try {
    return JSON.parse(text, safeJsonReviver) as T;
  } catch (err) {
    const preview = formatDosAiBodyPreview(text, 200);
    throw new Error(
      `dos.ai ${safeMethod} ${safePath}: invalid JSON response${preview ? `: ${preview}` : ' (empty body)'}`,
      { cause: err }
    );
  }
}

export function dosAiReviewAiClient(
  apiKey: string,
  baseUrl: string = DOS_AI_DEFAULT_BASE_URL,
  fetchImpl: typeof fetch = fetch,
  wait: (ms: number) => Promise<unknown> = ms => new Promise(r => setTimeout(r, ms)),
  timeoutMs: number = DOS_AI_TIMEOUT_MS
): ReviewAiClient {
  const cleanApiKey = validateDosAiApiKey(apiKey);
  const base = validateDosAiBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation must be a function.');
  }
  const waitFn =
    typeof wait === 'function' ? wait : (ms: number) => new Promise(r => setTimeout(r, ms));
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(timeoutMs), DOS_AI_TIMEOUT_MS))
      : DOS_AI_TIMEOUT_MS;
  const call = async (
    path: string,
    init: RequestInit = {},
    retry: 'all' | 'throttled' = 'all'
  ): Promise<{ status: number; text: string }> => {
    const safeInit = isPlainRecord(init) ? init : {};
    const method = readOwnString(safeInit, 'method') ?? 'GET';
    const rawExtraHeaders = ownProp(safeInit, 'headers');
    const headers: Record<string, string> = { Authorization: `Bearer ${cleanApiKey}` };
    if (isPlainRecord(rawExtraHeaders)) {
      for (const key of Object.keys(rawExtraHeaders)) {
        if (isUnsafeObjectKey(key) || key.toLowerCase() === 'authorization') continue;
        const val = readOwnString(rawExtraHeaders, key);
        if (val !== null) headers[key] = val;
      }
    }
    const body = ownProp(safeInit, 'body');

    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      let status = 0;
      let ok = false;
      let text = '';
      let failure: unknown = null;
      try {
        const response = await fetchImpl(`${base}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: body as BodyInit } : {}),
          signal: controller.signal,
          redirect: 'error',
        });
        const readRes = await readDosAiResponse(response, method, path, controller.signal);
        status = readRes.status;
        ok = readRes.ok;
        text = readRes.text;
      } catch (err) {
        failure = err;
      } finally {
        clearTimeout(timer);
      }
      if (failure === null && ok) return { status, text };
      if (status === 402) {
        throw new Error('dos.ai refused the request: no credits left on the key (402).');
      }
      let isSizeLimitFailure = false;
      if (isSafeError(failure)) {
        try {
          isSizeLimitFailure = failure.cause instanceof BoundedBodyLimitError;
        } catch {
          isSizeLimitFailure = false;
        }
      }
      const retryable =
        retry === 'all'
          ? (failure !== null && !isSizeLimitFailure) || status === 429 || status >= 500
          : status === 429;
      if (!retryable || attempt >= DOS_AI_ATTEMPTS) {
        if (failure !== null && retry === 'throttled') {
          throw new Error(
            `dos.ai ${method} ${path}: no answer (${normalizeErrorMessage(failure)}). A batch may have been created; check the key's batches on dos.ai before the next run.`
          );
        }
        if (failure !== null) {
          throw normalizeThrownFetchError(failure, `dos.ai ${method} ${path} request failed.`);
        }
        // The body names the reason; it holds no review text of ours.
        const preview = formatDosAiBodyPreview(text, 300);
        const httpErr = new Error(
          `dos.ai ${method} ${path}: ${status}${preview ? ` ${preview}` : ''}`
        ) as Error & { status?: number };
        defineOwnDataProp(httpErr, 'status', status);
        throw httpErr;
      }
      await waitFn(1000 * 2 ** (attempt - 1));
    }
  };
  const json = async <T>(path: string, init?: RequestInit, retry?: 'all' | 'throttled') => {
    const safeInit = isPlainRecord(init) ? init : {};
    const method = readOwnString(safeInit, 'method') ?? 'GET';
    const res = await call(path, init, retry);
    return parseDosAiJsonResponse<T>(res.text, method, path);
  };
  const jsonObject = async <T extends Record<string, unknown>>(
    path: string,
    init?: RequestInit,
    treat429As?: 'throttled'
  ): Promise<T> => {
    const safeInit = isPlainRecord(init) ? init : {};
    const method = readOwnString(safeInit, 'method') ?? 'GET';
    const parsed = await json<unknown>(path, init, treat429As);
    if (!isPlainRecord(parsed)) {
      throw new Error(`dos.ai ${method} ${path}: expected JSON object response`);
    }
    return parsed as T;
  };
  const normalizePathId = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('Invalid dos.ai resource identifier.');
    const wellFormed = toWellFormedUtf16(value).trim();
    if (
      !wellFormed ||
      wellFormed === '.' ||
      wellFormed === '..' ||
      wellFormed.length > 256 ||
      /[\s/?#\\\p{Cc}]/u.test(wellFormed)
    ) {
      throw new Error('Invalid dos.ai resource identifier.');
    }
    return wellFormed;
  };
  const encodePathId = (value: unknown): string => encodeURIComponent(normalizePathId(value));
  return {
    async createBatch(requests) {
      const safeRequests = denseArrayElements(requests, MAX_CATALOG_ARRAY_ITEMS, true);
      const lines: string[] = [];
      for (const req of safeRequests) {
        appendArrayElement(lines, JSON.stringify(toJsonSafeValue(req)));
      }
      const form = new FormData();
      form.append('purpose', 'batch');
      form.append(
        'file',
        new Blob([lines.join('\n') + '\n'], {
          type: 'application/jsonl',
        }),
        'review-ai-points.jsonl'
      );
      const file = await jsonObject<{ id?: unknown }>('/files', { method: 'POST', body: form });
      const fileId = normalizePathId(ownProp(file, 'id'));
      const batch = await jsonObject<{ id?: unknown }>(
        '/batches',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            Object.assign(Object.create(null), {
              input_file_id: fileId,
              endpoint: '/v1/chat/completions',
              completion_window: '24h',
            })
          ),
        },
        'throttled'
      );
      return { id: normalizePathId(ownProp(batch, 'id')) };
    },
    async batchStatus(id) {
      const encodedId = encodePathId(id);
      const batch = await jsonObject<{ status?: unknown }>(`/batches/${encodedId}`);
      const status = ownProp(batch, 'status');
      if (typeof status !== 'string' || !status.trim()) {
        throw new Error(`dos.ai GET /batches/${encodedId}: missing batch status`);
      }
      if (status === 'cancelling') return 'canceling';
      return BATCH_ENDED_STATUSES.has(status) ? 'ended' : 'in_progress';
    },
    async *results(id) {
      const encodedId = encodePathId(id);
      const batch = await jsonObject<{
        status?: unknown;
        output_file_id?: unknown;
        errmsg?: unknown;
      }>(`/batches/${encodedId}`);
      const outputFileId = ownProp(batch, 'output_file_id');
      const rawStatus = ownProp(batch, 'status');
      const rawErrmsg = ownProp(batch, 'errmsg');
      if (!outputFileId) {
        // Failed as a whole, or ended with no line run: nothing to store.
        const statusText =
          typeof rawStatus === 'string' && rawStatus.trim()
            ? formatDosAiBodyPreview(rawStatus, 64)
            : 'without a status';
        const errmsgSnippet =
          typeof rawErrmsg === 'string' && rawErrmsg ? formatDosAiBodyPreview(rawErrmsg, 200) : '';
        throw new BatchGoneError(
          `dos.ai batch ${id} ended ${statusText} with no output${errmsgSnippet ? `: ${errmsgSnippet}` : ''}`,
          rawStatus === 'expired' ? 'expired' : 'canceled'
        );
      }
      let text: string;
      try {
        text = (await call(`/files/${encodePathId(outputFileId)}/content`)).text;
      } catch (err) {
        const errStatus = ownProp(err, 'status');
        const is404 =
          errStatus === 404 ||
          (typeof errStatus !== 'number' && / 404(?: |$)/.test(normalizeErrorMessage(err)));
        if (is404) {
          throw new BatchGoneError(`dos.ai batch ${id}: its output file is gone (404)`, 'expired');
        }
        throw err;
      }
      let pos = 0;
      let lineCount = 0;
      while (pos <= text.length && lineCount < MAX_CATALOG_ARRAY_ITEMS) {
        const nl = text.indexOf('\n', pos);
        const raw = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
        pos = nl === -1 ? text.length + 1 : nl + 1;
        lineCount += 1;
        if (!raw.trim()) continue;
        let line: unknown;
        try {
          line = JSON.parse(raw, safeJsonReviver) as unknown;
        } catch {
          continue;
        }
        const result = fromDosAiOutputLine(line as DosAiOutputLine);
        if (result) yield result;
      }
    },
    async cancelBatch(id) {
      await call(`/batches/${encodePathId(id)}/cancel`, { method: 'POST' });
    },
  };
}

// --- Rows the job reads. ------------------------------------------------------------------

type FlagRow = {
  include_in_rating: boolean | null;
  verdict: string | null;
  flag_category: string | null;
};

export interface AiReviewRow {
  id: string;
  product_id: string;
  origin: string | null;
  reviewer_type: string | null;
  helpfulness_weight: number | string | null;
  comment: string | null;
  review_flags: FlagRow | FlagRow[] | null;
}

export interface AiListingRow {
  id: string;
  cluster_id: string | null;
  origin: string | null;
}

export interface AiMarkerRow {
  review_id: string;
  text_hash: string;
  prompt_version: string;
  criteria_version: number;
  category_slug: string;
  outcome: string;
  attempts: number;
  batch_id: string | null;
}

export interface ManifestReview {
  ref: number;
  id: string;
  text_hash: string;
}

export interface ManifestRequest {
  custom_id: string;
  category: string;
  criteria_version: number;
  reviews: ManifestReview[];
}

export interface AiBatchRow {
  id: string;
  model: string;
  prompt_version: string;
  status: string;
  manifest: ManifestRequest[];
  reserved_usd: number | string;
  cost_usd: number | string | null;
  submitted_at: string;
  stored_at: string | null;
}

/** One row of rate.store_review_ai_points. */
export interface AiStoreRow {
  id: string;
  text_hash: string;
  prompt_version: string;
  criteria_version: number;
  category: string;
  model: string;
  batch_id: string | null;
  failed: boolean;
  rejected: number;
  points: AiPoint[];
}

export type StoreCounts = Record<
  | 'stored'
  | 'empty'
  | 'rejected'
  | 'failed'
  | 'missing'
  | 'not_crawl'
  | 'writer'
  | 'stale'
  | 'unquoted'
  | 'done'
  | 'exhausted',
  number
>;

const emptyCounts = (): StoreCounts => ({
  stored: 0,
  empty: 0,
  rejected: 0,
  failed: 0,
  missing: 0,
  not_crawl: 0,
  writer: 0,
  stale: 0,
  unquoted: 0,
  done: 0,
  exhausted: 0,
});

const flagOf = (review: Record<string, unknown>): Record<string, unknown> | null => {
  const rawFlags = ownProp(review, 'review_flags');
  if (safeIsArray(rawFlags)) {
    for (const item of denseArrayElements(rawFlags, MAX_EMBED_ARRAY_ITEMS)) {
      if (isPlainRecord(item)) {
        return item;
      }
    }
    return null;
  }
  return isPlainRecord(rawFlags) ? rawFlags : null;
};

// --- Which reviews are due (sections 1 and 4). --------------------------------------------

export interface AiCandidate {
  id: string;
  text: string;
  textHash: string;
  category: string;
}

/**
 * The reviews to send, in review id order: crawled user reviews past the
 * gate (a flag that does not exclude them, a weight above 0, not filler), long
 * enough and in Vietnamese or English, on a crawled listing of a master in an
 * open category, with no writer line, not waiting in an open batch, and due
 * by their marker.
 */
export function aiCandidates(input: {
  reviews: readonly AiReviewRow[];
  writerReviewIds: ReadonlySet<string>;
  markers: readonly AiMarkerRow[];
  listings: readonly AiListingRow[];
  masters: readonly PointMasterRow[];
  categories: readonly CategoryRow[];
  pending: ReadonlySet<string>;
  promptVersion?: string;
}): AiCandidate[] {
  if (!isPlainRecord(input)) {
    return [];
  }
  const rawPromptVersion = ownProp(input, 'promptVersion');
  const promptVersion =
    typeof rawPromptVersion === 'string' && PROMPT_VERSION_RE.test(rawPromptVersion)
      ? rawPromptVersion
      : REVIEW_AI_PROMPT_VERSION;
  const rawWriterIds = ownProp(input, 'writerReviewIds');
  const writerReviewIds = isSafeSet(rawWriterIds)
    ? (rawWriterIds as ReadonlySet<string>)
    : new Set<string>();
  const rawPending = ownProp(input, 'pending');
  const pending = isSafeSet(rawPending) ? (rawPending as ReadonlySet<string>) : new Set<string>();

  const slugByCategory = new Map<string, string>();
  for (const c of denseArrayElements(ownProp(input, 'categories'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(c)) continue;
    const id = readOwnNonEmptyId(c, 'id');
    const slug = readOwnString(c, 'slug');
    if (!id || slug === null) continue;
    slugByCategory.set(id, slug);
  }
  const slugByMaster = new Map<string, string | null>();
  for (const m of denseArrayElements(ownProp(input, 'masters'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(m)) continue;
    const id = readOwnNonEmptyId(m, 'id');
    if (!id) continue;
    const categoryId = readOwnNonEmptyId(m, 'category_id');
    slugByMaster.set(id, categoryId ? (slugByCategory.get(categoryId) ?? null) : null);
  }
  const slugByListing = new Map<string, string | null>();
  for (const l of denseArrayElements(ownProp(input, 'listings'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(l)) continue;
    if (ownProp(l, 'origin') !== 'crawl') continue;
    const id = readOwnNonEmptyId(l, 'id');
    const clusterId = readOwnNonEmptyId(l, 'cluster_id');
    if (!id || !clusterId) continue;
    slugByListing.set(id, slugByMaster.get(clusterId) ?? null);
  }
  const markerById = new Map<string, Record<string, unknown>>();
  for (const m of denseArrayElements(ownProp(input, 'markers'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(m)) continue;
    const reviewId = readOwnNonEmptyId(m, 'review_id');
    if (!reviewId) continue;
    markerById.set(reviewId, m);
  }
  const out: AiCandidate[] = [];
  for (const review of denseArrayElements(
    ownProp(input, 'reviews'),
    MAX_CATALOG_ARRAY_ITEMS,
    true
  )) {
    if (!isPlainRecord(review)) continue;
    const reviewId = readOwnNonEmptyId(review, 'id');
    if (!reviewId) continue;
    const origin = readOwnString(review, 'origin');
    const reviewerType = readOwnString(review, 'reviewer_type');
    if (origin !== 'crawl' || reviewerType !== 'user') continue;
    if (writerReviewIds.has(reviewId) || pending.has(reviewId)) continue;
    const productId = readOwnNonEmptyId(review, 'product_id');
    const category = productId ? (slugByListing.get(productId) ?? null) : null;
    if (!aiCategoryOpen(category)) continue;
    const flag = flagOf(review);
    const weight = reviewPointWeight({
      id: reviewId,
      product_id: productId!,
      origin,
      reviewer_type: reviewerType,
      helpfulness_weight: ownProp(review, 'helpfulness_weight') as number | string | null,
      created_at: null,
      platform_created_at: null,
      review_flags: flag
        ? {
            include_in_rating:
              typeof ownProp(flag, 'include_in_rating') === 'boolean'
                ? (ownProp(flag, 'include_in_rating') as boolean)
                : null,
            verdict: readOwnString(flag, 'verdict'),
          }
        : null,
    });
    if (weight === 0) continue;
    const rawComment = readOwnString(review, 'comment');
    const text = toWellFormedUtf16(rawComment ?? '').normalize('NFC');
    const depth = reviewDepth({
      comment: text,
      verdict: null,
      points: [],
      reviewerType,
      flagCategory: flag !== null ? readOwnString(flag, 'flag_category') : null,
    });
    if (depth === 'filler' || !textQualifies(text)) continue;
    const textHash = reviewTextHash(text);
    const marker = markerById.get(reviewId);
    const markerAttempts =
      marker !== undefined ? parseFiniteNumber(ownProp(marker, 'attempts')) : null;
    const markerCriteriaVersion =
      marker !== undefined ? parseFiniteNumber(ownProp(marker, 'criteria_version')) : null;
    const sameKey =
      marker !== undefined &&
      readOwnString(marker, 'text_hash') === textHash &&
      readOwnString(marker, 'prompt_version') === promptVersion &&
      markerCriteriaVersion === getRatingCriteriaVersion(category) &&
      readOwnString(marker, 'category_slug') === category;
    if (
      sameKey &&
      !(
        readOwnString(marker, 'outcome') === 'failed' &&
        markerAttempts !== null &&
        markerAttempts >= 0 &&
        markerAttempts < MAX_ATTEMPTS
      )
    ) {
      continue;
    }
    appendArrayElement(out, { id: reviewId, text, textHash, category });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Requests of up to REVIEWS_PER_REQUEST reviews of one category, with their manifest. */
export function buildRequests(
  candidates: readonly AiCandidate[],
  model: ReviewAiModel
): { requests: BatchRequest[]; manifest: ManifestRequest[]; instructions: string[] } {
  if (!isReviewAiModel(model)) {
    throw new Error(`Unknown model '${String(model)}'.`);
  }
  const byCategory = new Map<string, AiCandidate[]>();
  for (const c of denseArrayElements(candidates, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(c)) continue;
    const id = readOwnNonEmptyId(c, 'id');
    const text = readOwnString(c, 'text');
    const textHash = readOwnString(c, 'textHash');
    const category = readOwnString(c, 'category');
    if (
      !id ||
      text === null ||
      textHash === null ||
      !category ||
      /\p{Cc}/u.test(category) ||
      isUnsafeObjectKey(category)
    ) {
      continue;
    }
    const list = byCategory.get(category) ?? [];
    appendArrayElement(list, { id, text, textHash, category });
    byCategory.set(category, list);
  }
  const requests: BatchRequest[] = [];
  const manifest: ManifestRequest[] = [];
  const instructions: string[] = [];
  for (const [category, list] of [...byCategory].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const system = reviewAiInstructions(category);
    const schema = reviewAiOutputSchema(category);
    for (let i = 0; i < list.length; i += REVIEWS_PER_REQUEST) {
      const part = list.slice(i, i + REVIEWS_PER_REQUEST);
      const custom_id = `${category}-${requests.length}`;
      const refs = part.map((c, j) => ({ ref: j + 1, candidate: c }));
      appendArrayElement(requests, {
        custom_id,
        method: 'POST',
        url: '/v1/chat/completions',
        body: {
          model,
          max_tokens: REQUEST_MAX_TOKENS,
          temperature: 0,
          stream: false,
          // The instructions first and the same for a category: a shared prefix the
          // gateway's backends can cache on their own.
          messages: [
            { role: 'system', content: system },
            {
              role: 'user',
              content: reviewAiUserMessage(refs.map(r => ({ ref: r.ref, text: r.candidate.text }))),
            },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'review_points', strict: true, schema },
          },
        },
      });
      appendArrayElement(instructions, system);
      appendArrayElement(manifest, {
        custom_id,
        category,
        criteria_version: getRatingCriteriaVersion(category),
        reviews: refs.map(r => ({
          ref: r.ref,
          id: r.candidate.id,
          text_hash: r.candidate.textHash,
        })),
      });
    }
  }
  return { requests, manifest, instructions };
}

// --- Reading a batch's results (section 7.2). ---------------------------------------------

export interface CollectedBatch {
  rows: AiStoreRow[];
  usage: Required<{ [K in keyof BatchUsage]: number }>;
  costUsd: number;
  lines: number;
  rejects: Record<AiRejectReason, number>;
  unaccented: number;
  failedReviews: number;
  /** Reviews in requests the gateway did not run for want of credits: still due. */
  unbilledReviews: number;
  /** Reviews in requests that hit transient gateway availability errors: still due, no attempt spent. */
  transientReviews: number;
  /** Total valid manifest requests evaluated in this batch. */
  totalRequests: number;
  /** Requests that failed (gateway outage, unbilled, errored, expired, canceled, missing, or invalid output). */
  failedRequests: number;
  /** Requests classified as transient gateway availability errors. */
  transientRequests: number;
  /** Requests classified as unbilled (402 / insufficient credits). */
  unbilledRequests: number;
  /** Count of failed requests grouped by sanitized failure reason (zero review text, zero secrets). */
  failureReasons: Record<string, number>;
  reviewsWithLines: number;
  reviewsAnswered: number;
}

/** The text the model returned, parsed, or null. */
export function parseOutput(message: unknown): unknown {
  if (!isPlainRecord(message)) return null;
  const rawContent = ownProp(message, 'content');
  if (!safeIsArray(rawContent)) return null;

  const chunks: string[] = [];
  let totalChars = 0;
  for (const block of denseArrayElements(rawContent, MAX_DENSE_ARRAY_ITEMS)) {
    if (!isPlainRecord(block)) continue;
    if (ownProp(block, 'type') !== 'text') continue;
    const rawText = ownProp(block, 'text');
    if (typeof rawText === 'string') {
      totalChars += rawText.length;
      if (totalChars > MAX_DOS_AI_RESPONSE_CHARS) return null;
      appendArrayElement(chunks, rawText);
    }
  }
  const text = chunks.join('');
  if (text.trim().length === 0 || text.length > MAX_DOS_AI_RESPONSE_CHARS) return null;
  try {
    return JSON.parse(text, safeJsonReviver);
  } catch {
    return null;
  }
}

/**
 * The writer's rows for every review of a batch. A request that did not end
 * normally (cut off at max_tokens, refused, errored, expired, canceled, or
 * not JSON), or a review the model left out, gives failed rows: never an
 * empty result.
 */
export function collectBatch(
  batch: Pick<AiBatchRow, 'id' | 'model' | 'prompt_version' | 'manifest'>,
  results: readonly BatchResult[],
  textById: ReadonlyMap<string, string>
): CollectedBatch {
  if (!isPlainRecord(batch)) {
    throw new Error('collectBatch requires a plain batch object.');
  }
  const batchId = readOwnNonEmptyId(batch, 'id') ?? '';
  const batchModel = readOwnString(batch, 'model') ?? '';
  const promptVersion = readOwnString(batch, 'prompt_version') ?? '';
  const manifest = denseArrayElements(ownProp(batch, 'manifest'), MAX_CATALOG_ARRAY_ITEMS, true);
  const safeResults = denseArrayElements(results, MAX_CATALOG_ARRAY_ITEMS, true);
  const safeTextById = isSafeMap(textById)
    ? (textById as ReadonlyMap<string, string>)
    : new Map<string, string>();
  const model = batchModel as ReviewAiModel;

  const byId = new Map<string, Record<string, unknown>>();
  for (const r of safeResults) {
    if (!isPlainRecord(r)) continue;
    const cid = readOwnNonEmptyId(r, 'custom_id');
    if (!cid) continue;
    byId.set(cid, r);
  }

  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const out: CollectedBatch = {
    rows: [],
    usage,
    costUsd: 0,
    lines: 0,
    rejects: {
      shape: 0,
      evidence: 0,
      length: 0,
      criterion: 0,
      evasive: 0,
      duplicate: 0,
      too_many: 0,
    },
    unaccented: 0,
    failedReviews: 0,
    unbilledReviews: 0,
    transientReviews: 0,
    totalRequests: 0,
    failedRequests: 0,
    transientRequests: 0,
    unbilledRequests: 0,
    failureReasons: {},
    reviewsWithLines: 0,
    reviewsAnswered: 0,
  };
  for (const request of manifest) {
    if (!isPlainRecord(request)) continue;
    const customId = readOwnNonEmptyId(request, 'custom_id');
    const category = readOwnString(request, 'category');
    const criteriaVersion = ownProp(request, 'criteria_version');
    if (
      !customId ||
      !category ||
      /\p{Cc}/u.test(category) ||
      isUnsafeObjectKey(category) ||
      typeof criteriaVersion !== 'number' ||
      !Number.isSafeInteger(criteriaVersion)
    ) {
      continue;
    }
    out.totalRequests += 1;
    const requestReviews = denseArrayElements(
      ownProp(request, 'reviews'),
      MAX_DENSE_ARRAY_ITEMS
    ).filter(isPlainRecord);
    const resultRecord = byId.get(customId);
    const rawResult = resultRecord ? ownProp(resultRecord, 'result') : undefined;
    const resultType = isPlainRecord(rawResult) ? readOwnString(rawResult, 'type') : null;
    let entries: Map<number, unknown> | null = null;
    let succeededFailureReason: string | null = null;
    if (resultType === 'succeeded') {
      const message = ownProp(rawResult, 'message');
      if (isPlainRecord(message)) {
        const rawUsage = ownProp(message, 'usage');
        if (isPlainRecord(rawUsage)) {
          for (const key of Object.keys(usage) as (keyof typeof usage)[]) {
            const n = parseFiniteNonNegativeNumber(ownProp(rawUsage, key));
            if (n > 0) {
              const next = usage[key] + n;
              usage[key] = Number.isFinite(next)
                ? Math.min(next, Number.MAX_SAFE_INTEGER)
                : Number.MAX_SAFE_INTEGER;
            }
          }
        }
        const stopReason = ownProp(message, 'stop_reason');
        if (stopReason === 'end_turn') {
          const parsed = parseOutput(message);
          if (isPlainRecord(parsed)) {
            const rawReviews = ownProp(parsed, 'reviews');
            if (safeIsArray(rawReviews)) {
              entries = new Map();
              for (const entry of denseArrayElements(rawReviews, MAX_DENSE_ARRAY_ITEMS)) {
                if (!isPlainRecord(entry)) continue;
                const ref = ownProp(entry, 'ref');
                const points = ownProp(entry, 'points');
                if (typeof ref === 'number' && Number.isSafeInteger(ref) && !entries.has(ref)) {
                  entries.set(ref, points);
                }
              }
            }
          }
          if (entries === null) {
            succeededFailureReason = 'invalid_output';
          }
        } else {
          const safeStop =
            typeof stopReason === 'string' && stopReason.trim() ? stopReason.trim() : 'unknown';
          succeededFailureReason = `stop_reason:${safeStop}`;
        }
      } else {
        succeededFailureReason = 'invalid_output';
      }
    }
    // A request the gateway never ran for want of credits: its reviews stay due, no attempt spent.
    if (resultType === 'unbilled') {
      out.unbilledReviews += requestReviews.length;
      out.unbilledRequests += 1;
      out.failedRequests += 1;
      recordFailureReasonCount(
        out.failureReasons,
        extractBatchResultFailureReason(rawResult, 'unbilled')
      );
      continue;
    }
    // Transient gateway availability outage: reviews stay due without spending an attempt.
    const isTransient =
      resultType === 'transient' ||
      (resultType === 'errored' && isPlainRecord(rawResult) && isTransientGatewayError(rawResult));
    if (isTransient) {
      out.transientReviews += requestReviews.length;
      out.transientRequests += 1;
      out.failedRequests += 1;
      recordFailureReasonCount(
        out.failureReasons,
        extractBatchResultFailureReason(rawResult, 'transient')
      );
      continue;
    }
    if (resultType === 'succeeded') {
      if (succeededFailureReason !== null) {
        out.failedRequests += 1;
        recordFailureReasonCount(out.failureReasons, succeededFailureReason);
      }
    } else {
      out.failedRequests += 1;
      recordFailureReasonCount(
        out.failureReasons,
        extractBatchResultFailureReason(rawResult, resultType ?? 'missing_result')
      );
    }
    for (const review of requestReviews) {
      const reviewId = readOwnNonEmptyId(review, 'id');
      const textHash = readOwnString(review, 'text_hash');
      const reviewRef = ownProp(review, 'ref');
      if (
        !reviewId ||
        textHash === null ||
        typeof reviewRef !== 'number' ||
        !Number.isSafeInteger(reviewRef)
      ) {
        continue;
      }
      const base = {
        id: reviewId,
        text_hash: textHash,
        prompt_version: promptVersion,
        criteria_version: criteriaVersion,
        category,
        model: batchModel,
        batch_id: batchId,
      };
      const raw = entries?.get(reviewRef);
      if (entries === null || !safeIsArray(raw)) {
        out.failedReviews += 1;
        appendArrayElement(out.rows, { ...base, failed: true, rejected: 0, points: [] });
        continue;
      }
      const safeRawPoints = denseArrayElements(raw, MAX_EMBED_ARRAY_ITEMS).map(item => {
        if (!isPlainRecord(item)) return Object.create(null) as Record<string, unknown>;
        return Object.assign(Object.create(null) as Record<string, unknown>, {
          kind: ownProp(item, 'kind'),
          criterion_key: ownProp(item, 'criterion_key'),
          body: ownProp(item, 'body'),
          evidence: ownProp(item, 'evidence'),
        });
      });
      const checked = checkReviewPoints(
        safeTextById.get(reviewId) ?? '',
        category,
        safeRawPoints,
        criteriaVersion
      );
      const rejected = Object.values(checked.rejected).reduce((s, n) => s + n, 0);
      for (const [reason, n] of Object.entries(checked.rejected) as [AiRejectReason, number][]) {
        out.rejects[reason] += n;
      }
      out.lines += checked.points.length + rejected;
      out.unaccented += checked.points.filter(p => p.match === 'unaccented').length;
      out.reviewsAnswered += 1;
      if (checked.points.length > 0) out.reviewsWithLines += 1;
      appendArrayElement(out.rows, {
        ...base,
        failed: false,
        rejected: Math.min(rejected, 20),
        points: checked.points,
      });
    }
  }
  const rawCost = isReviewAiModel(model) ? batchCostUsd(model, usage) : 0;
  out.costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
  return out;
}

/** Why a collected batch must not be stored, or null (section 7.2). */
export function qualityStop(
  collected: CollectedBatch,
  previousShare: { share: number; reviews: number } | null
): string | null {
  if (!isPlainRecord(collected)) return null;
  const lines = ownProp(collected, 'lines');
  const rejects = ownProp(collected, 'rejects');
  const evidenceRejects = isPlainRecord(rejects) ? ownProp(rejects, 'evidence') : undefined;
  if (
    typeof lines === 'number' &&
    Number.isFinite(lines) &&
    typeof evidenceRejects === 'number' &&
    Number.isFinite(evidenceRejects) &&
    evidenceRejects >= 0 &&
    lines >= EVIDENCE_STOP_MIN_LINES &&
    evidenceRejects / lines > EVIDENCE_STOP_SHARE
  ) {
    return `${evidenceRejects} of ${lines} lines failed the evidence check`;
  }
  const reviewsAnswered = ownProp(collected, 'reviewsAnswered');
  const reviewsWithLines = ownProp(collected, 'reviewsWithLines');
  if (isPlainRecord(previousShare)) {
    const prevReviews = ownProp(previousShare, 'reviews');
    const prevShare = ownProp(previousShare, 'share');
    if (
      typeof prevReviews === 'number' &&
      Number.isFinite(prevReviews) &&
      typeof prevShare === 'number' &&
      Number.isFinite(prevShare) &&
      prevShare >= 0 &&
      prevShare <= 1 &&
      typeof reviewsAnswered === 'number' &&
      Number.isFinite(reviewsAnswered) &&
      typeof reviewsWithLines === 'number' &&
      Number.isFinite(reviewsWithLines) &&
      reviewsWithLines >= 0 &&
      prevReviews >= SHARE_JUMP_MIN_REVIEWS &&
      reviewsAnswered >= SHARE_JUMP_MIN_REVIEWS
    ) {
      const share = reviewsWithLines / reviewsAnswered;
      if (Math.abs(share - prevShare) > SHARE_JUMP_STOP) {
        return `the share of reviews with lines moved from ${prevShare.toFixed(2)} to ${share.toFixed(2)}`;
      }
    }
  }
  return null;
}

// --- Database calls. ----------------------------------------------------------------------

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stores rows in calls of STORE_ROWS, retrying a deadlock; returns the summed counts. */
export async function storeAiRows(
  supabase: RateSupabaseClient,
  rows: readonly AiStoreRow[],
  wait: (ms: number) => Promise<unknown> = sleep
): Promise<StoreCounts> {
  const safeRows = denseArrayElements<AiStoreRow>(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as AiStoreRow[];
  const waitFn = typeof wait === 'function' ? wait : sleep;
  const total = emptyCounts();
  for (let i = 0; i < safeRows.length; i += STORE_ROWS) {
    const part = safeRows.slice(i, i + STORE_ROWS);
    for (let attempt = 1; ; attempt++) {
      const rpcOp = callClientMethod(
        supabase,
        'rpc',
        'store_review_ai_points',
        toJsonSafeValue({ p_rows: part })
      );
      const { raw: rawRes } = await awaitQueryResult(rpcOp);
      const { data, errorCode, errorMessage } = readSupabaseRpcResponse(rawRes);
      if (errorMessage === null) {
        if (!isPlainRecord(data)) {
          throw new Error(
            'store_review_ai_points (no code): PostgREST RPC returned malformed data payload'
          );
        }
        for (const key of Object.keys(total) as (keyof StoreCounts)[]) {
          const rawCount = readOwnPropStrict(data, key);
          if (rawCount === OWN_PROP_THREW) {
            throw new Error(
              `store_review_ai_points (no code): response field "${key}" getter threw`
            );
          }
          const count = parseFiniteNonNegativeNumber(rawCount);
          const next = total[key] + count;
          total[key] = Number.isFinite(next)
            ? Math.min(next, Number.MAX_SAFE_INTEGER)
            : Number.MAX_SAFE_INTEGER;
        }
        break;
      }
      if (errorCode === '40P01' && attempt < DEADLOCK_ATTEMPTS) {
        await waitFn(250 * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(`store_review_ai_points (${errorCode ?? 'no code'}): ${errorMessage}`);
    }
  }
  return total;
}

const monthStartMs = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

function parseBatchUsd(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.POSITIVE_INFINITY;
  }
  if (typeof raw === 'string') {
    if (/\p{Cc}/u.test(raw)) return Number.POSITIVE_INFINITY;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return Number.POSITIVE_INFINITY;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  }
  return Number.POSITIVE_INFINITY;
}

/** This month's spend of a model: reported cost, or the reserved ceiling while open. */
export function monthSpendUsd(batches: readonly AiBatchRow[], model: string, now: Date): number {
  if (!isSafeDate(now)) {
    return Number.POSITIVE_INFINITY;
  }
  const startMs = monthStartMs(now);
  if (
    !Number.isFinite(startMs) ||
    typeof model !== 'string' ||
    /\p{Cc}/u.test(model) ||
    !safeIsArray(batches)
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const targetModel = model.trim();
  const safeBatches = denseArrayElements(batches, MAX_CATALOG_ARRAY_ITEMS, true);
  let total = 0;
  for (const b of safeBatches) {
    if (!isPlainRecord(b)) return Number.POSITIVE_INFINITY;
    const rawModel = readOwnPropStrict(b, 'model');
    if (rawModel === OWN_PROP_THREW) return Number.POSITIVE_INFINITY;
    const rowModel = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (rowModel !== targetModel) continue;

    const rawSubmittedAt = readOwnPropStrict(b, 'submitted_at');
    if (rawSubmittedAt === OWN_PROP_THREW || typeof rawSubmittedAt !== 'string') {
      return Number.POSITIVE_INFINITY;
    }
    const submittedMs = Date.parse(rawSubmittedAt);
    if (!Number.isFinite(submittedMs)) return Number.POSITIVE_INFINITY;
    if (submittedMs < startMs) continue;

    const rawCost = readOwnPropStrict(b, 'cost_usd');
    const rawReserved = readOwnPropStrict(b, 'reserved_usd');
    if (rawCost === OWN_PROP_THREW || rawReserved === OWN_PROP_THREW) {
      return Number.POSITIVE_INFINITY;
    }
    const cost = parseBatchUsd(rawCost);
    const reserved = parseBatchUsd(rawReserved);
    if (cost === Number.POSITIVE_INFINITY || reserved === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY;
    }
    if (cost === null) {
      if (reserved === null || reserved < 0) return Number.POSITIVE_INFINITY;
      total += reserved;
      continue;
    }
    if (cost < 0) {
      if (reserved === null || reserved < 0) return Number.POSITIVE_INFINITY;
      total += reserved;
      continue;
    }
    total += cost;
  }
  return Number.isFinite(total) ? (total === 0 ? 0 : total) : Number.POSITIVE_INFINITY;
}

const BATCH_COLUMNS =
  'id, model, prompt_version, status, manifest, reserved_usd, cost_usd, submitted_at, stored_at';

export interface BatchFailureSummary {
  batchId: string;
  totalRequests: number;
  failedRequests: number;
  transientRequests: number;
  unbilledRequests: number;
  transientReviews: number;
  unbilledReviews: number;
  failedReviews: number;
  failureReasons: Record<string, number>;
  thresholdExceeded: boolean;
}

export interface ReviewAiPointsResult {
  apply: boolean;
  enabled: boolean;
  model: ReviewAiModel;
  candidates: number;
  sent: number;
  requests: number;
  reservedUsd: number;
  monthSpendUsd: number;
  capped: boolean;
  collected: string[];
  stored: StoreCounts;
  canceled: string[];
  waiting: string[];
  purged: { lines: number; markers: number } | null;
  batchFailures: BatchFailureSummary[];
  batchFailureExceeded: boolean;
}

/**
 * Computes the CLI exit code for a completed review-ai-points run:
 *   - 3: monthly budget cap reached
 *   - 2: batch failure threshold exceeded, unquoted rows, or exhausted reviews
 *   - 0: normal completion (including isolated single-request failures below threshold)
 */
export function reviewAiPointsExitCode(result: ReviewAiPointsResult): number {
  if (!isPlainRecord(result)) return 1;
  if (ownProp(result, 'capped') === true) return 3;
  if (ownProp(result, 'batchFailureExceeded') === true) return 2;
  const stored = ownProp(result, 'stored');
  if (isPlainRecord(stored)) {
    const unquoted = parseFiniteNonNegativeNumber(ownProp(stored, 'unquoted'));
    const exhausted = parseFiniteNonNegativeNumber(ownProp(stored, 'exhausted'));
    if (unquoted > 0 || exhausted > 0) return 2;
  }
  return 0;
}

export interface ReviewAiPointsOptions {
  apply?: boolean;
  /** REVIEW_AI_POINTS_ENABLED === 'true'. */
  enabled?: boolean;
  model?: ReviewAiModel;
  purge?: string | null;
  maxReviews?: number;
  /** Needed only to send, collect or cancel (never in a dry run). */
  ai?: ReviewAiClient | null;
  now?: Date;
  waitMs?: number;
  pollMs?: number;
  wait?: (ms: number) => Promise<unknown>;
  promptVersion?: string;
}

export async function runReviewAiPointsJob(
  supabase: RateSupabaseClient,
  options: ReviewAiPointsOptions = {}
): Promise<ReviewAiPointsResult> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const apply = ownProp(safeOptions, 'apply') === true;
  const enabled = ownProp(safeOptions, 'enabled') === true;
  const rawModel = ownProp(safeOptions, 'model');
  const model = rawModel === undefined ? DEFAULT_REVIEW_AI_MODEL : rawModel;
  if (!isReviewAiModel(model)) throw new Error(`Unknown model '${String(model)}'.`);

  const rawPromptVersion = ownProp(safeOptions, 'promptVersion');
  const promptVersion =
    rawPromptVersion === undefined ? REVIEW_AI_PROMPT_VERSION : rawPromptVersion;
  if (typeof promptVersion !== 'string' || !PROMPT_VERSION_RE.test(promptVersion)) {
    throw new Error('promptVersion must be a valid prompt version.');
  }

  const rawMaxReviews = ownProp(safeOptions, 'maxReviews');
  const maxReviews =
    rawMaxReviews === undefined
      ? MAX_REVIEWS_PER_RUN
      : typeof rawMaxReviews === 'number'
        ? Math.min(rawMaxReviews, MAX_REVIEWS_PER_RUN)
        : Number.NaN;
  if (!Number.isInteger(maxReviews) || maxReviews < 1) throw new Error('--max must be 1 to 2000.');

  const rawNow = ownProp(safeOptions, 'now');
  const now = rawNow === undefined ? new Date() : rawNow;
  if (!isSafeDate(now)) {
    throw new Error('runReviewAiPointsJob requires a valid Date for options.now.');
  }

  const rawWait = ownProp(safeOptions, 'wait');
  const wait =
    typeof rawWait === 'function' ? (rawWait as (ms: number) => Promise<unknown>) : sleep;

  const rawWaitMs = ownProp(safeOptions, 'waitMs');
  const waitMs = rawWaitMs === undefined ? 60 * 60 * 1000 : rawWaitMs;
  if (
    typeof waitMs !== 'number' ||
    !Number.isFinite(waitMs) ||
    waitMs < 0 ||
    waitMs > 24 * 60 * 60 * 1000
  ) {
    throw new Error('--wait-minutes must be 0 to 1440.');
  }

  const rawPollMs = ownProp(safeOptions, 'pollMs');
  const pollMs =
    rawPollMs === undefined
      ? 60 * 1000
      : typeof rawPollMs === 'number' && Number.isFinite(rawPollMs) && rawPollMs >= 0
        ? rawPollMs
        : 60 * 1000;

  const rawAi = ownProp(safeOptions, 'ai');
  const rawPurge = ownProp(safeOptions, 'purge');

  const result: ReviewAiPointsResult = {
    apply,
    enabled,
    model,
    candidates: 0,
    sent: 0,
    requests: 0,
    reservedUsd: 0,
    monthSpendUsd: 0,
    capped: false,
    collected: [],
    stored: emptyCounts(),
    canceled: [],
    waiting: [],
    purged: null,
    batchFailures: [],
    batchFailureExceeded: false,
  };

  const needAi = (): ReviewAiClient => {
    if (typeof rawAi !== 'object' || rawAi === null || safeIsArray(rawAi)) {
      throw new Error('DOS_AI_API_KEY is needed to send or collect a batch.');
    }
    const createBatchFn = resolveObjectMethod<ReviewAiClient['createBatch']>(rawAi, 'createBatch');
    const batchStatusFn = resolveObjectMethod<ReviewAiClient['batchStatus']>(rawAi, 'batchStatus');
    const resultsFn = resolveObjectMethod<ReviewAiClient['results']>(rawAi, 'results');
    const cancelBatchFn = resolveObjectMethod<ReviewAiClient['cancelBatch']>(rawAi, 'cancelBatch');
    if (!createBatchFn || !batchStatusFn || !resultsFn || !cancelBatchFn) {
      throw new Error('DOS_AI_API_KEY is needed to send or collect a batch.');
    }
    return {
      createBatch: createBatchFn,
      batchStatus: batchStatusFn,
      results: resultsFn,
      cancelBatch: cancelBatchFn,
    };
  };

  // The purge: one call, nothing else.
  if (rawPurge !== undefined && rawPurge !== null) {
    if (typeof rawPurge !== 'string' || (rawPurge !== 'all' && !PROMPT_VERSION_RE.test(rawPurge))) {
      throw new Error("--purge takes 'all' or a prompt version.");
    }
    const version = rawPurge;
    if (!apply) {
      logger.info('review_ai.purge', `Dry run: would purge ai lines of ${version}.`, { version });
      return result;
    }
    const rpcOp = callClientMethod(
      supabase,
      'rpc',
      'purge_review_ai_points',
      toJsonSafeValue({ p_prompt_version: version })
    );
    const { raw: rawRes } = await awaitQueryResult(rpcOp);
    const { data, errorMessage } = readSupabaseRpcResponse(rawRes);
    if (errorMessage !== null) throw new Error(`purge_review_ai_points: ${errorMessage}`);
    if (!isPlainRecord(data)) {
      throw new Error('purge_review_ai_points: PostgREST RPC returned malformed data payload');
    }
    const rawLines = readOwnPropStrict(data, 'lines');
    const rawMarkers = readOwnPropStrict(data, 'markers');
    if (rawLines === OWN_PROP_THREW || rawMarkers === OWN_PROP_THREW) {
      throw new Error('purge_review_ai_points: response count getter threw');
    }
    const lines = parseFiniteNonNegativeNumber(rawLines);
    const markers = parseFiniteNonNegativeNumber(rawMarkers);
    result.purged = { lines, markers };
    logger.info('review_ai.purge', `Purged ai lines of ${version}.`, { version, ...result.purged });
    return result;
  }

  const batches = sanitizePlainRows<AiBatchRow>(
    await fetchByKey<AiBatchRow>(supabase, 'review_ai_batches', BATCH_COLUMNS, 'id')
  );
  const open = batches.filter(b => {
    const status = readOwnString(b, 'status');
    return status === 'submitted' || status === 'ended';
  });

  // The kill switch: no model call; --apply cancels what is still running at the API. The
  // row stays open: requests that finished before the cancel are paid for, so the next
  // enabled run collects them (the canceled ones come back as failed rows, to retry).
  if (!enabled) {
    if (apply) {
      for (const batch of open) {
        if (readOwnString(batch, 'status') !== 'submitted') continue;
        const batchId = readOwnNonEmptyId(batch, 'id');
        if (!batchId) continue;
        if ((await needAi().batchStatus(batchId)) !== 'in_progress') continue;
        await needAi().cancelBatch(batchId);
        appendArrayElement(result.canceled, batchId);
      }
    }
    logger.info(
      'review_ai.disabled',
      `REVIEW_AI_POINTS_ENABLED is not 'true': no model call${result.canceled.length ? `, ${result.canceled.length} batches canceled` : ''}.`,
      { canceled: result.canceled.length }
    );
    return result;
  }

  // Collect what an earlier run left open, then what this run sends.
  const collectOpen = async (batch: AiBatchRow): Promise<boolean> => {
    const batchId = readOwnNonEmptyId(batch, 'id');
    if (!batchId) return false;
    const ai = needAi();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const status = await ai.batchStatus(batchId);
      if (status === 'ended') break;
      if (Date.now() >= deadline) {
        appendArrayElement(result.waiting, batchId);
        logger.info('review_ai.waiting', `Batch ${batchId} still running; collected next run.`, {
          batch: batchId,
        });
        return false;
      }
      await wait(pollMs);
    }
    const results: BatchResult[] = [];
    try {
      for await (const entry of ai.results(batchId)) {
        appendArrayElement(results, entry);
      }
    } catch (err) {
      // Results that will never come (the client says so, or the batch is past 28 days):
      // close the row and store nothing, so the reviews are due again with no attempt spent.
      let gone = false;
      try {
        gone = err instanceof BatchGoneError;
      } catch {
        gone = false;
      }
      const submittedAt = readOwnString(batch, 'submitted_at');
      const submittedMs = submittedAt ? Date.parse(submittedAt) : Number.NaN;
      if (
        !gone &&
        (!Number.isFinite(submittedMs) || now.getTime() - submittedMs < RESULTS_KEPT_MS)
      ) {
        throw err;
      }
      const status = gone ? (err as BatchGoneError).status : 'expired';
      const tableQuery = callClientMethod(supabase, 'from', 'review_ai_batches');
      const updateQuery = callClientMethod(
        tableQuery,
        'update',
        toJsonSafeValue({
          status,
          ended_at: now.toISOString(),
        })
      );
      const eqOp = callClientMethod(updateQuery, 'eq', 'id', batchId);
      const { raw: closeRes } = await awaitQueryResult(eqOp);
      const {
        data: closeData,
        hasData: closeHasData,
        errorMessage,
      } = readSupabaseResponse(closeRes, { allowNoContent: true });
      const closeProblem =
        errorMessage ?? validateWriteResponseData(closeData, closeHasData, 'update', 1);
      if (closeProblem !== null) throw new Error(`review_ai_batches close: ${closeProblem}`);
      const goneManifest = denseArrayElements(
        ownProp(batch, 'manifest'),
        MAX_CATALOG_ARRAY_ITEMS,
        true
      );
      let manifestRequests = 0;
      let manifestReviews = 0;
      for (const reqItem of goneManifest) {
        if (!isPlainRecord(reqItem)) continue;
        manifestRequests += 1;
        manifestReviews += denseArrayElements(
          ownProp(reqItem, 'reviews'),
          MAX_DENSE_ARRAY_ITEMS
        ).filter(isPlainRecord).length;
      }
      const goneReason =
        sanitizeGatewayErrorReason(normalizeErrorMessage(err)) || `batch_${status}`;
      const failureReasons: Record<string, number> = {};
      recordFailureReasonCount(failureReasons, goneReason);
      if (manifestRequests > 1) {
        const firstKey = Object.keys(failureReasons)[0];
        if (firstKey) defineOwnDataProp(failureReasons, firstKey, manifestRequests);
      }
      const transientRequests = isTransientGatewayError({ reason: goneReason })
        ? manifestRequests
        : 0;
      appendArrayElement(result.batchFailures, {
        batchId,
        totalRequests: manifestRequests,
        failedRequests: manifestRequests,
        transientRequests,
        unbilledRequests: 0,
        transientReviews: manifestReviews,
        unbilledReviews: 0,
        failedReviews: 0,
        failureReasons,
        thresholdExceeded: true,
      });
      result.batchFailureExceeded = true;
      logger.error(
        'review_ai.batch_failed',
        `Batch ${batchId} has no results to store; marked ${status} (${manifestRequests}/${manifestRequests} requests failed; reasons: ${formatFailureReasonsSummary(failureReasons)}). Reviews remain due with attempts unchanged.`,
        {
          batch: batchId,
          status,
          total_requests: manifestRequests,
          failed_requests: manifestRequests,
          transient_requests: transientRequests,
          unbilled_requests: 0,
          transient_reviews: manifestReviews,
          unbilled_reviews: 0,
          failed_reviews: 0,
          failure_reasons: failureReasons,
          reason: goneReason,
        }
      );
      return false;
    }
    const batchManifest = denseArrayElements(
      ownProp(batch, 'manifest'),
      MAX_CATALOG_ARRAY_ITEMS,
      true
    );
    const ids: string[] = [];
    for (const reqItem of batchManifest) {
      if (!isPlainRecord(reqItem)) continue;
      for (const revItem of denseArrayElements(
        ownProp(reqItem, 'reviews'),
        MAX_DENSE_ARRAY_ITEMS
      )) {
        if (!isPlainRecord(revItem)) continue;
        const rId = readOwnNonEmptyId(revItem, 'id');
        if (rId) appendArrayElement(ids, rId);
      }
    }
    const texts = await selectReviewsIn(supabase, ids);
    const textMap = new Map<string, string>();
    for (const r of texts) {
      const rId = readOwnNonEmptyId(r, 'id');
      if (!rId) continue;
      const comment = readOwnString(r, 'comment') ?? '';
      textMap.set(rId, comment.normalize('NFC'));
    }
    const collected = collectBatch(batch, results, textMap);
    const endTable = callClientMethod(supabase, 'from', 'review_ai_batches');
    const endUpdate = callClientMethod(
      endTable,
      'update',
      toJsonSafeValue({
        status: 'ended',
        ended_at: now.toISOString(),
        input_tokens: collected.usage.input_tokens,
        output_tokens: collected.usage.output_tokens,
        cache_read_tokens: collected.usage.cache_read_input_tokens,
        cache_write_tokens: collected.usage.cache_creation_input_tokens,
        cost_usd: Number(collected.costUsd.toFixed(4)),
      })
    );
    const endEqOp = callClientMethod(endUpdate, 'eq', 'id', batchId);
    const { raw: endRes } = await awaitQueryResult(endEqOp);
    const {
      data: endData,
      hasData: endHasData,
      errorMessage: endError,
    } = readSupabaseResponse(endRes, { allowNoContent: true });
    const endProblem = endError ?? validateWriteResponseData(endData, endHasData, 'update', 1);
    if (endProblem !== null) throw new Error(`review_ai_batches end: ${endProblem}`);

    const latest = sanitizePlainRows<AiBatchRow>(
      await fetchByKey<AiBatchRow>(supabase, 'review_ai_batches', BATCH_COLUMNS, 'id')
    );
    const stop = qualityStop(collected, await previousShare(supabase, latest, batchId));
    if (stop !== null) {
      throw new Error(`Batch ${batchId} not stored: ${stop}. Look at it before the next run.`);
    }

    const thresholdExceeded = isBatchFailureThresholdExceeded(
      collected.totalRequests,
      collected.failedRequests
    );
    if (collected.failedRequests > 0) {
      appendArrayElement(result.batchFailures, {
        batchId,
        totalRequests: collected.totalRequests,
        failedRequests: collected.failedRequests,
        transientRequests: collected.transientRequests,
        unbilledRequests: collected.unbilledRequests,
        transientReviews: collected.transientReviews,
        unbilledReviews: collected.unbilledReviews,
        failedReviews: collected.failedReviews,
        failureReasons: collected.failureReasons,
        thresholdExceeded,
      });
    }
    if (thresholdExceeded) {
      result.batchFailureExceeded = true;
    }

    // If every request in the batch was deferred (transient outage or unbilled) and zero
    // rows were produced, close the batch as 'canceled' instead of 'stored' so reviews stay
    // due with attempts unchanged and previousShare keeps the last real stored baseline.
    const allDeferredWithoutRows =
      collected.rows.length === 0 &&
      collected.totalRequests > 0 &&
      collected.failedRequests >= collected.totalRequests;
    if (allDeferredWithoutRows) {
      const closeTable = callClientMethod(supabase, 'from', 'review_ai_batches');
      const closeUpdate = callClientMethod(
        closeTable,
        'update',
        toJsonSafeValue({
          status: 'canceled',
          ended_at: now.toISOString(),
        })
      );
      const closeEqOp = callClientMethod(closeUpdate, 'eq', 'id', batchId);
      const { raw: closeRes } = await awaitQueryResult(closeEqOp);
      const {
        data: closeData,
        hasData: closeHasData,
        errorMessage: closeError,
      } = readSupabaseResponse(closeRes, { allowNoContent: true });
      const closeProblem =
        closeError ?? validateWriteResponseData(closeData, closeHasData, 'update', 1);
      if (closeProblem !== null) throw new Error(`review_ai_batches close: ${closeProblem}`);
      logger.error(
        'review_ai.batch_failed',
        `Batch ${batchId} failed all requests (${collected.failedRequests}/${collected.totalRequests}; reasons: ${formatFailureReasonsSummary(collected.failureReasons)}). Marked canceled; reviews remain due with attempts unchanged.`,
        {
          batch: batchId,
          status: 'canceled',
          total_requests: collected.totalRequests,
          failed_requests: collected.failedRequests,
          transient_requests: collected.transientRequests,
          unbilled_requests: collected.unbilledRequests,
          transient_reviews: collected.transientReviews,
          unbilled_reviews: collected.unbilledReviews,
          failed_reviews: collected.failedReviews,
          failure_reasons: collected.failureReasons,
          cost_usd: Number(collected.costUsd.toFixed(4)),
        }
      );
      return false;
    }

    // A run that died after storing part of this batch: its rows already have markers of
    // this batch. Storing them again would count a failed review's attempt twice.
    const extractionMarkers = sanitizePlainRows<{ review_id: string }>(
      await fetchByKey<{ review_id: string }>(
        supabase,
        'review_ai_extractions',
        'review_id',
        'review_id',
        query => query.eq('batch_id', batchId)
      )
    );
    const done = new Set(
      extractionMarkers
        .map(m => readOwnNonEmptyId(m, 'review_id'))
        .filter((id): id is string => id !== null)
    );
    const counts = await storeAiRows(
      supabase,
      collected.rows.filter(row => !done.has(row.id)),
      wait
    );
    for (const key of Object.keys(result.stored) as (keyof StoreCounts)[]) {
      result.stored[key] += parseFiniteNonNegativeNumber(ownProp(counts, key));
    }
    const storeTable = callClientMethod(supabase, 'from', 'review_ai_batches');
    const storeUpdate = callClientMethod(
      storeTable,
      'update',
      toJsonSafeValue({
        status: 'stored',
        stored_at: new Date().toISOString(),
      })
    );
    const storeEqOp = callClientMethod(storeUpdate, 'eq', 'id', batchId);
    const { raw: storeRes } = await awaitQueryResult(storeEqOp);
    const {
      data: storeData,
      hasData: storeHasData,
      errorMessage: storeError,
    } = readSupabaseResponse(storeRes, { allowNoContent: true });
    const storeProblem =
      storeError ?? validateWriteResponseData(storeData, storeHasData, 'update', 1);
    if (storeProblem !== null) throw new Error(`review_ai_batches store: ${storeProblem}`);
    appendArrayElement(result.collected, batchId);
    const batchLogMeta = {
      batch: batchId,
      reviews: collected.rows.length,
      lines: collected.lines,
      rejects: collected.rejects,
      unaccented: collected.unaccented,
      total_requests: collected.totalRequests,
      failed_requests: collected.failedRequests,
      transient_requests: collected.transientRequests,
      unbilled_requests: collected.unbilledRequests,
      failed_reviews: collected.failedReviews,
      transient_reviews: collected.transientReviews,
      unbilled_reviews: collected.unbilledReviews,
      ...(collected.failedRequests > 0 ? { failure_reasons: collected.failureReasons } : {}),
      cost_usd: Number(collected.costUsd.toFixed(4)),
      ...counts,
    };
    if (thresholdExceeded) {
      logger.error(
        'review_ai.batch_failed',
        `Batch ${batchId} exceeded failure threshold (${collected.failedRequests}/${collected.totalRequests} requests failed; reasons: ${formatFailureReasonsSummary(collected.failureReasons)}).`,
        batchLogMeta
      );
    } else if (collected.failedRequests > 0) {
      logger.warn(
        'review_ai.partial_failure',
        `Batch ${batchId} had ${collected.failedRequests}/${collected.totalRequests} failed requests (reasons: ${formatFailureReasonsSummary(collected.failureReasons)}).`,
        batchLogMeta
      );
      logger.info('review_ai.stored', `Stored batch ${batchId}.`, batchLogMeta);
    } else {
      logger.info('review_ai.stored', `Stored batch ${batchId}.`, batchLogMeta);
    }
    return true;
  };

  if (apply) {
    for (const batch of open) await collectOpen(batch);
  }

  // Plan this run's batch.
  const reviews = sanitizePlainRows<AiReviewRow>(
    await fetchByKey<AiReviewRow>(
      supabase,
      'reviews',
      'id, product_id, origin, reviewer_type, helpfulness_weight, comment, review_flags(include_in_rating, verdict, flag_category)',
      'id',
      query => query.eq('origin', 'crawl').eq('reviewer_type', 'user')
    )
  );
  const writerLines = sanitizePlainRows<{ id: string; review_id: string }>(
    await fetchByKey<{ id: string; review_id: string }>(
      supabase,
      'review_points',
      'id, review_id',
      'id',
      query => query.eq('method', 'writer')
    )
  );
  const markers = sanitizePlainRows<AiMarkerRow>(
    await fetchByKey<AiMarkerRow>(
      supabase,
      'review_ai_extractions',
      'review_id, text_hash, prompt_version, criteria_version, category_slug, outcome, attempts, batch_id',
      'review_id'
    )
  );
  const listings = sanitizePlainRows<AiListingRow>(
    await fetchByKey<AiListingRow>(supabase, 'products', 'id, cluster_id, origin', 'id', query =>
      query.eq('origin', 'crawl')
    )
  );
  const masters = sanitizePlainRows<PointMasterRow>(
    await fetchByKey<PointMasterRow>(supabase, 'master_products', 'id, category_id', 'id')
  );
  const categories = sanitizePlainRows<CategoryRow>(
    await fetchByKey<CategoryRow>(supabase, 'categories', 'id, slug', 'id')
  );
  // Reviews in a batch still open are not due: after --apply, the ones still running; in a
  // dry run, which collects nothing, every open batch.
  const stillOpen = new Set(
    apply
      ? result.waiting
      : open.map(b => readOwnNonEmptyId(b, 'id')).filter((id): id is string => id !== null)
  );
  const pending = new Set<string>();
  for (const b of batches) {
    const bId = readOwnNonEmptyId(b, 'id');
    if (!bId || !stillOpen.has(bId)) continue;
    for (const reqItem of denseArrayElements(
      ownProp(b, 'manifest'),
      MAX_CATALOG_ARRAY_ITEMS,
      true
    )) {
      if (!isPlainRecord(reqItem)) continue;
      for (const revItem of denseArrayElements(
        ownProp(reqItem, 'reviews'),
        MAX_DENSE_ARRAY_ITEMS
      )) {
        if (!isPlainRecord(revItem)) continue;
        const rId = readOwnNonEmptyId(revItem, 'id');
        if (rId) pending.add(rId);
      }
    }
  }
  const writerReviewIds = new Set(
    writerLines
      .map(l => readOwnNonEmptyId(l, 'review_id'))
      .filter((id): id is string => id !== null)
  );
  const candidates = aiCandidates({
    reviews,
    writerReviewIds,
    markers,
    listings,
    masters,
    categories,
    pending,
    promptVersion,
  });
  result.candidates = candidates.length;
  const chosen = candidates.slice(0, maxReviews);
  const { requests, manifest, instructions } = buildRequests(chosen, model);
  result.requests = requests.length;
  result.reservedUsd = reserveUsd(
    model,
    requests.map((r, i) => ({
      instructions: instructions[i]!,
      message: r.body.messages[1].content,
    }))
  );
  const refreshed = sanitizePlainRows<AiBatchRow>(
    await fetchByKey<AiBatchRow>(supabase, 'review_ai_batches', BATCH_COLUMNS, 'id')
  );
  result.monthSpendUsd = monthSpendUsd(refreshed, model, now);
  const cap = REVIEW_AI_MODELS[model].monthlyCapUsd;
  result.capped =
    requests.length > 0 &&
    (!Number.isFinite(result.monthSpendUsd) ||
      !Number.isFinite(result.reservedUsd) ||
      result.monthSpendUsd + result.reservedUsd > cap);
  const monthText = Number.isFinite(result.monthSpendUsd)
    ? `$${result.monthSpendUsd.toFixed(4)}`
    : 'non-finite (fail-closed)';
  logger.info(
    'review_ai.plan',
    `${apply ? 'Sending' : 'Would send'} ${chosen.length} of ${candidates.length} due reviews in ${requests.length} requests; ceiling $${result.reservedUsd.toFixed(4)}, month ${monthText} of $${cap}.`,
    {
      apply,
      model,
      candidates: candidates.length,
      reviews: chosen.length,
      requests: requests.length,
      reserved_usd: result.reservedUsd,
      month_usd: result.monthSpendUsd,
      cap_usd: cap,
      capped: result.capped,
    }
  );
  if (result.capped) {
    logger.warn(
      'review_ai.cap',
      `The batch would pass the $${cap} monthly cap of ${model}; not sent.`,
      {
        model,
      }
    );
    return result;
  }
  if (!apply || requests.length === 0) return result;

  const created = await needAi().createBatch(requests);
  const createdId = isPlainRecord(created) ? readOwnNonEmptyId(created, 'id') : null;
  if (!createdId) {
    throw new Error('dos.ai createBatch returned an invalid batch id.');
  }
  // The id first, so a run that dies from here on collects this batch instead of re-sending.
  const row = {
    id: createdId,
    model,
    prompt_version: promptVersion,
    status: 'submitted',
    request_count: requests.length,
    review_count: chosen.length,
    manifest,
    reserved_usd: result.reservedUsd,
    submitted_at: now.toISOString(),
  };
  let insertProblem: string | null = null;
  try {
    const insertTable = callClientMethod(supabase, 'from', 'review_ai_batches');
    const insertOp = callClientMethod(insertTable, 'insert', toJsonSafeValue(row));
    const { raw: insertRes } = await awaitQueryResult(insertOp);
    const {
      data: insertData,
      hasData: insertHasData,
      errorMessage: insertError,
    } = readSupabaseResponse(insertRes, { allowNoContent: false });
    insertProblem =
      insertError ?? validateWriteResponseData(insertData, insertHasData, 'insert', 1);
  } catch (err) {
    insertProblem = normalizeErrorMessage(err, 'insert threw');
  }
  if (insertProblem !== null) {
    // Unrecorded, its results would never be collected: stop it before more is spent.
    const canceled = await needAi()
      .cancelBatch(createdId)
      .then(
        () => 'canceled',
        () => 'NOT canceled; cancel it by hand'
      );
    throw new Error(
      `review_ai_batches insert for ${createdId}: ${insertProblem}. The batch was ${canceled}.`
    );
  }
  result.sent = chosen.length;
  await collectOpen({ ...row, cost_usd: null, stored_at: null });
  return result;
}

async function selectReviewsIn(
  supabase: RateSupabaseClient,
  ids: readonly string[]
): Promise<{ id: string; comment: string | null }[]> {
  const safeIds = denseArrayElements<string>(ids, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    (id): id is string => typeof id === 'string' && id.length > 0 && !/\p{Cc}/u.test(id)
  );
  const rows: { id: string; comment: string | null }[] = [];
  const unique = [...new Set(safeIds)];
  for (let i = 0; i < unique.length; i += 150) {
    const part = unique.slice(i, i + 150);
    const fetched = sanitizePlainRows<{ id: string; comment: string | null }>(
      await fetchByKey<{ id: string; comment: string | null }>(
        supabase,
        'reviews',
        'id, comment',
        'id',
        query => query.in('id', part)
      )
    );
    if (rows.length + fetched.length > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of fetched) {
      appendArrayElement(rows, row);
    }
  }
  return rows;
}

/** The share of answered reviews with lines in the last stored batch, from its markers. */
async function previousShare(
  supabase: RateSupabaseClient,
  batches: readonly AiBatchRow[],
  current: string
): Promise<{ share: number; reviews: number } | null> {
  const storedBatches = denseArrayElements(batches, MAX_CATALOG_ARRAY_ITEMS, true)
    .filter(isPlainRecord)
    .filter(b => {
      const id = readOwnNonEmptyId(b, 'id');
      const storedAt = readOwnString(b, 'stored_at');
      return (
        id !== null &&
        id !== current &&
        readOwnString(b, 'status') === 'stored' &&
        storedAt !== null &&
        storedAt.trim().length > 0
      );
    })
    .sort((a, b) => {
      const sa = readOwnString(a, 'stored_at') ?? '';
      const sb = readOwnString(b, 'stored_at') ?? '';
      const ta = Date.parse(sa);
      const tb = Date.parse(sb);
      if (Number.isFinite(ta) && Number.isFinite(tb)) {
        if (ta !== tb) return tb - ta;
      } else if (Number.isFinite(ta) !== Number.isFinite(tb)) {
        return Number.isFinite(ta) ? -1 : 1;
      } else if (sa !== sb) {
        return sa < sb ? 1 : -1;
      }
      const idA = readOwnNonEmptyId(a, 'id') ?? '';
      const idB = readOwnNonEmptyId(b, 'id') ?? '';
      return idA < idB ? 1 : idA > idB ? -1 : 0;
    });
  const last = storedBatches[0];
  const lastId = last ? readOwnNonEmptyId(last, 'id') : null;
  if (!lastId) return null;
  const markers = sanitizePlainRows<{ review_id: string; outcome: string }>(
    await fetchByKey<{ review_id: string; outcome: string }>(
      supabase,
      'review_ai_extractions',
      'review_id, outcome',
      'review_id',
      query => query.eq('batch_id', lastId)
    )
  );
  const answered = markers.filter(m => readOwnString(m, 'outcome') !== 'failed');
  if (answered.length === 0) return null;
  return {
    share: answered.filter(m => readOwnString(m, 'outcome') === 'stored').length / answered.length,
    reviews: answered.length,
  };
}

// --- CLI. ---------------------------------------------------------------------------------

export interface ReviewAiPointsCliArgs {
  readonly apply: boolean;
  readonly purge: string | null;
  readonly maxReviews?: number;
  readonly waitMs?: number;
}

/**
 * Strictly parses CLI arguments (`process.argv.slice(2)`) for `review-ai-points.ts`.
 * Supports both `--flag <val>` and `--flag=<val>`, failing closed before any auth
 * or DB call on missing, empty, malformed, repeated, or unknown flags.
 */
export function parseReviewAiPointsArgs(argv: readonly string[]): ReviewAiPointsCliArgs {
  if (!safeIsArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(argv);
  } catch {
    throw new Error('CLI arguments could not be read.');
  }
  const presentIndices = new Set<number>();
  for (let k = 0; k < ownNames.length; k += 1) {
    const key = ownNames[k]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < rawLength) {
      presentIndices.add(idx);
    }
  }
  if (presentIndices.size !== rawLength) {
    throw new Error('CLI arguments must not contain sparse holes.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (
      item.length > MAX_CLI_ARG_LENGTH ||
      /\p{Cc}/u.test(item) ||
      toWellFormedUtf16(item) !== item
    ) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    appendArrayElement(args, item);
  }

  let apply = false;
  let purge: string | null = null;
  let maxRaw: string | null = null;
  let waitRaw: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    if (arg === '--purge' || arg.startsWith('--purge=')) {
      if (purge !== null) throw new Error('--purge is repeated.');
      const val = arg === '--purge' ? args[++i] : arg.slice('--purge='.length);
      if (val === undefined || val === '' || (arg === '--purge' && val.startsWith('-'))) {
        throw new Error("--purge takes 'all' or a prompt version.");
      }
      if (val !== 'all' && !PROMPT_VERSION_RE.test(val)) {
        throw new Error("--purge takes 'all' or a prompt version.");
      }
      purge = val;
      continue;
    }
    if (arg === '--max' || arg.startsWith('--max=')) {
      if (maxRaw !== null) throw new Error('--max is repeated.');
      const val = arg === '--max' ? args[++i] : arg.slice('--max='.length);
      if (val === undefined || val === '' || (arg === '--max' && val.startsWith('-'))) {
        throw new Error('--max must be 1 to 2000.');
      }
      if (!/^[1-9]\d*$/.test(val.trim())) {
        throw new Error('--max must be 1 to 2000.');
      }
      maxRaw = val.trim();
      continue;
    }
    if (arg === '--wait-minutes' || arg.startsWith('--wait-minutes=')) {
      if (waitRaw !== null) throw new Error('--wait-minutes is repeated.');
      const val = arg === '--wait-minutes' ? args[++i] : arg.slice('--wait-minutes='.length);
      if (val === undefined || val === '' || (arg === '--wait-minutes' && val.startsWith('-'))) {
        throw new Error('--wait-minutes must be 0 to 1440.');
      }
      if (!/^\d+(?:\.\d+)?$/.test(val.trim())) {
        throw new Error('--wait-minutes must be 0 to 1440.');
      }
      waitRaw = val.trim();
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }

  let maxReviews: number | undefined;
  if (maxRaw !== null) {
    const parsedMax = Number(maxRaw);
    if (!Number.isSafeInteger(parsedMax) || parsedMax < 1 || parsedMax > MAX_REVIEWS_PER_RUN) {
      throw new Error('--max must be 1 to 2000.');
    }
    maxReviews = parsedMax;
  }

  let waitMs: number | undefined;
  if (waitRaw !== null) {
    const parsedMinutes = Number(waitRaw);
    if (!Number.isFinite(parsedMinutes) || parsedMinutes < 0 || parsedMinutes > 1440) {
      throw new Error('--wait-minutes must be 0 to 1440.');
    }
    waitMs = parsedMinutes * 60 * 1000;
  }

  return {
    apply,
    purge,
    ...(maxReviews !== undefined ? { maxReviews } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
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
    const cliArgs = parseReviewAiPointsArgs(process.argv.slice(2));
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl =
      readEnvString(process.env, 'SUPABASE_URL') ||
      readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_URL');
    // The publishable key plus the worker user's sign-in: its access token
    // carries the rate_worker role, which reads the review tables, writes the
    // batch record and writes lines only through rate.store_review_ai_points.
    const key = (
      readEnvString(process.env, 'SUPABASE_PUBLISHABLE_KEY') ||
      readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY')
    ).trim();
    const email = readEnvString(process.env, 'RATE_WORKER_EMAIL').trim();
    const password = readEnvString(process.env, 'RATE_WORKER_PASSWORD');
    const broker = takeRateWorkerBrokerConfig(process.env);
    if (!rawUrl.trim() || !key || (!broker && (!email || !password))) {
      throw new Error(
        broker
          ? 'Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in environment.'
          : 'Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL or RATE_WORKER_PASSWORD in environment.'
      );
    }
    const modelName = (
      readEnvString(process.env, 'REVIEW_AI_MODEL') || DEFAULT_REVIEW_AI_MODEL
    ).trim();
    if (!isReviewAiModel(modelName)) {
      throw new Error(
        `REVIEW_AI_MODEL must be one of ${Object.keys(REVIEW_AI_MODELS).join(', ')}.`
      );
    }
    const { apply } = cliArgs;
    const enabled = readEnvString(process.env, 'REVIEW_AI_POINTS_ENABLED').trim() === 'true';
    // The gateway key is read only for a run that may call it. DOS_AI_BASE_URL alone
    // overrides the gateway (beta-api.dos.ai, say); AI_BASE_URL is the other
    // importer jobs' and may name another provider. Validated before sign-in so an
    // invalid URL never opens or leaks a rate_worker Auth session.
    const apiKey = readEnvString(process.env, 'DOS_AI_API_KEY').trim();
    const rawBaseUrl =
      readEnvString(process.env, 'DOS_AI_BASE_URL').trim() || DOS_AI_DEFAULT_BASE_URL;
    const baseUrl = validateDosAiBaseUrl(rawBaseUrl);
    const ai = apply && apiKey ? dosAiReviewAiClient(apiKey, baseUrl) : null;
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const client = createClient(url, key, { auth: { persistSession: false } });
    const { raw: authRes } = await awaitQueryResult(
      broker
        ? signInWithRateWorkerBroker(client, broker)
        : client.auth.signInWithPassword({
            email,
            password,
          })
    );
    try {
      validateWorkerAuthResponse(authRes);
      const supabase = scopeSupabaseToRate(client);
      logger.info(
        'review_ai.target',
        `Target: ${host} (${apply ? 'apply' : 'dry run'}, ${enabled ? 'enabled' : 'disabled'}, ${modelName})`,
        { host }
      );
      const result = await runReviewAiPointsJob(supabase, {
        apply,
        enabled,
        model: modelName,
        purge: cliArgs.purge,
        maxReviews: cliArgs.maxReviews,
        waitMs: cliArgs.waitMs,
        ai,
      });
      const exitCode = reviewAiPointsExitCode(result);
      if (exitCode !== 0) process.exitCode = exitCode;
    } finally {
      await client.auth
        .signOut(broker ? BROKER_SIGN_OUT_OPTIONS : undefined)
        .catch(() => undefined);
    }
  })().catch((err: unknown) => {
    logger.error(
      'review_ai.fatal',
      `Review AI points job failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
