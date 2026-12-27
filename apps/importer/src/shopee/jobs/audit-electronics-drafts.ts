/**
 * Read-only audit of the draft masters in the electronics categories (DOS/Rate#2607): for each
 * draft, which publish rule keeps it unpublished. Nothing is written, so it runs against
 * Production with a read-only key (the anon key; the target's RLS decides whether it can see
 * drafts, and the job never writes either way).
 *
 * The reasons combine the publish predicate (DOS/Rate#3487: a fully sourced seed and at least 1
 * crawled listing, any stock state or price) with what the seed-mode publish job needs
 * (an image, DOS/Rate#1756) and two key problems the audit found on Production:
 *
 * - `no_seed`: no seed has the draft's model_key. A crawler made the draft.
 * - `stale_seed_key`: no seed has the key, but one has the key the draft was re-keyed from
 *   (`metadata.m0_rekeyed_from`, DOS.Me M0). The seed file still carries the pre-M0 key.
 * - `unknown_variant_key`: the key ends `:unknown` (the listings state no storage) while seeds
 *   exist for the same brand and model with a storage in the key.
 * - `seed_not_sourced`: the seed is only in `flagship-seed-data.ts`, or some filled spec group
 *   has no https source.
 * - `seed_has_no_images`: the seed lists no image (a JOY decision, DOS/Rate#1756).
 * - `draft_has_no_images`, `no_listings`, `no_crawled_listing`, `no_category`: the draft itself.
 *   Stock, price and chain count never block (DOS/Rate#3487); only a missing crawled listing,
 *   image or category does (JOY #3482, DOS/Rate#3573).
 * - `publish_job_blockers`: nothing above applies but the seed-mode publish job would still
 *   refuse the draft. The verdict reuses the job's own `publishBlockers` (slug, category,
 *   images and thumbnail equal to the seed's, specification schema, required groups, cameras)
 *   so the audit and the job cannot drift; the messages are in `jobBlockers`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-electronics-drafts.ts [--category <slug[,slug2]>]
 * stdout is one JSON document: the per-draft rows and the counts by reason.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  evaluateElectronicsDraftPublish,
  MIN_PUBLISH_LISTINGS,
  SOURCED_SEED_SETS,
  type PublishListing,
} from '../publish-predicate.js';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { publishBlockers } from './publish-masters.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditElectronicsDraftsJob');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
export const MAX_PAGES = 10_000;
export const MAX_THENABLE_DEPTH = 8;
export const MAX_SUPABASE_ANON_KEY_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 4096;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const PREDICATE_LISTING_CHUNK = 20_000;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MISSING_ENV_ERROR = 'Missing SUPABASE_URL or SUPABASE_ANON_KEY.';
const MALFORMED_URL_ENV_ERROR = 'Missing or malformed SUPABASE_URL in environment.';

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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeToError(err: unknown, fallbackMessage: string): Error {
  try {
    if (err instanceof Error) {
      return err;
    }
  } catch {
    // Fall through to fallback Error.
  }
  return new Error(fallbackMessage);
}

function isCanonicalArrayIndex(key: string, maxLength: number): number {
  if (!ARRAY_INDEX_RE.test(key)) return -1;
  const idx = Number(key);
  if (!Number.isSafeInteger(idx) || idx < 0 || idx >= 0xffff_ffff || idx >= maxLength) {
    return -1;
  }
  return idx;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeUtf16(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function safeTruncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  return safeTruncateUtf16(
    sanitizeUtf16(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim(),
    maxUnits
  ).trimEnd();
}

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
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
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
  return isPlainEnvelope(value);
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
    const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
    if ((hasGet || hasSet) && typeof desc.get !== 'function') {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (
    !value.trim() ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value) ||
    isUnsafeObjectKey(value.trim())
  ) {
    return null;
  }
  return value;
}

export function redactSecrets(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'symbol') {
    try {
      text = Symbol.prototype.toString.call(raw);
    } catch {
      text = 'unknown error';
    }
  } else {
    let isErr = false;
    try {
      isErr = raw instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      let msg: unknown;
      try {
        const desc = Object.getOwnPropertyDescriptor(raw as object, 'message');
        if (
          desc &&
          (Object.prototype.hasOwnProperty.call(desc, 'get') ||
            Object.prototype.hasOwnProperty.call(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          msg = undefined;
        } else {
          msg = (raw as Error).message;
        }
      } catch {
        msg = undefined;
      }
      text = typeof msg === 'string' && msg.length > 0 ? msg : 'unknown error';
    } else if (typeof raw === 'object' && raw !== null) {
      const ownMsg = ownProp(raw, 'message');
      if (typeof ownMsg === 'string' && ownMsg.length > 0) {
        text = ownMsg;
      } else {
        try {
          text = String(raw);
        } catch {
          text = 'unknown error';
        }
      }
    } else {
      try {
        text = String(raw);
      } catch {
        text = 'unknown error';
      }
    }
  }

  let out = safeTruncateUtf16(sanitizeUtf16(text), MAX_REDACT_INPUT_LENGTH)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();

  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, 64);
    } catch {
      secretsLen = 0;
    }
    for (let i = 0; i < secretsLen; i += 1) {
      let secret: unknown;
      try {
        secret = Object.prototype.hasOwnProperty.call(extraSecrets, i)
          ? extraSecrets[i]
          : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const trimmed = secret.trim();
        if (trimmed.length >= 6) {
          out = out.split(trimmed).join('[REDACTED]');
        }
      }
    }
  }

  out = out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED\]:\[REDACTED\]@)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[^\s"'`,;)}]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|next_public_supabase_[a-z_]*key|supabase_[a-z_]*key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );

  return safeTruncateUtf16(out, 500).trimEnd() || 'unknown error';
}

export function formatFatalErrorMessage(err: unknown, env?: unknown): string {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (const key of ['SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        extraSecrets.push(value);
      }
    }
  }
  return redactSecrets(err, extraSecrets);
}

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  invalidErrorMessage: string,
  maxLength: number
): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(invalidErrorMessage);
  }
  if (value.length > maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(invalidErrorMessage);
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && /\s/u.test(trimmed)) {
    throw new Error(invalidErrorMessage);
  }
  return trimmed;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  let hasOwn = false;
  try {
    hasOwn = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    throw new Error(`${label} could not be inspected.`);
  }
  if (!hasOwn) {
    return undefined;
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(`${label} could not be read.`);
  }
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
    throw new Error(`${label} must be a plain data property.`);
  }
  if (desc.value === undefined) {
    return undefined;
  }
  if (typeof desc.value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return desc.value as unknown as T;
}

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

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
  if (
    failOnExceed &&
    typeof rawLength === 'number' &&
    (!Number.isFinite(rawLength) || rawLength > safeMax)
  ) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength <= 0 ||
    safeMax === 0
  ) {
    return [];
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  let isSorted = true;
  let prevIdx = -1;
  for (let i = 0; i < ownNames.length; i += 1) {
    const idx = isCanonicalArrayIndex(ownNames[i]!, rawLength);
    if (idx === -1) continue;
    if (idx < prevIdx) {
      isSorted = false;
    }
    prevIdx = idx;
    indices.push(idx);
  }
  if (!isSorted) {
    indices.sort((a, b) => a - b);
  }
  const out: T[] = [];
  for (let i = 0; i < indices.length && out.length < safeMax; i += 1) {
    const idx = indices[i]!;
    try {
      if (Object.prototype.hasOwnProperty.call(value, idx)) {
        out.push(value[idx] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function copyOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      return denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS).map(item =>
        copyOwnPlainTree(item, depth + 1, seen)
      );
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of ownSafeKeys(value)) {
      const prop = readOwnPropStrict(value, key);
      if (isUnreadableProp(prop)) {
        return undefined;
      }
      out[key] = copyOwnPlainTree(prop, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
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
        if (
          desc &&
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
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

interface ResolvedQueryBox {
  readonly raw: unknown;
}

function wrapResolvedRaw(raw: unknown): ResolvedQueryBox {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

type ThenHandlerResult =
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'throwing'; readonly error: unknown };

function resolveThenHandler(value: unknown, label: string): ThenHandlerResult {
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
          return {
            kind: 'throwing',
            error: new Error(`${label}: query thenable descriptor could not be read`),
          };
        }
        const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
        const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
        if (hasGet || hasSet) {
          if (typeof desc.get !== 'function') {
            return {
              kind: 'throwing',
              error: new Error(`${label}: query thenable "then" is a write-only accessor`),
            };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate === 'function') {
            return {
              kind: 'fn',
              fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
                onFulfilled: (v: unknown) => void,
                onRejected: (err: unknown) => void
              ) => unknown,
            };
          }
          return { kind: 'none' };
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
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
  } catch (error) {
    return { kind: 'throwing', error };
  }
}

async function awaitQueryResult(
  value: unknown,
  label = 'query',
  depth = 0
): Promise<ResolvedQueryBox> {
  if (depth > MAX_THENABLE_DEPTH) {
    throw new Error(
      `${label}: query thenable nesting exceeded maximum depth (${MAX_THENABLE_DEPTH})`
    );
  }
  if (safeInstanceOfPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(resolved);
  }
  const thenRes = resolveThenHandler(value, label);
  if (thenRes.kind === 'throwing') {
    throw safeToError(thenRes.error, `${label}: query thenable threw while reading "then"`);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(value);
  }
  return await new Promise<ResolvedQueryBox>((resolve, reject) => {
    let settled = false;
    const onFulfilled = (v: unknown) => {
      if (settled) return;
      settled = true;
      if (safeInstanceOfPromise(v)) {
        void awaitQueryResult(v, label, depth + 1).then(resolve, reject);
        return;
      }
      const nested = resolveThenHandler(v, label);
      if (nested.kind === 'throwing') {
        reject(
          safeToError(nested.error, `${label}: nested query thenable threw while reading "then"`)
        );
        return;
      }
      if (nested.kind === 'fn') {
        void awaitQueryResult(v, label, depth + 1).then(resolve, reject);
        return;
      }
      resolve(wrapResolvedRaw(v));
    };
    const onRejected = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(onFulfilled, onRejected);
    } catch (err) {
      onRejected(err);
    }
  });
}

function readOptionalErrorField(rawError: object, key: string): string {
  const value = readOwnPropStrict(rawError, key);
  if (isUnreadableProp(value)) {
    return '';
  }
  if (typeof value === 'string') {
    const normalized = sanitizeUtf16(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized ? safeTruncateUtf16(redactSecrets(normalized), 500).trimEnd() : '';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Object.is(value, -0) ? 0 : value);
  }
  return '';
}

function readSupabaseErrorMessage(
  rawError: unknown,
  envelope?: Record<string, unknown>
): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (rawError === OWN_PROP_WRITE_ONLY) return 'PostgREST response error is a write-only accessor';
  if (typeof rawError === 'string') {
    const normalized = sanitizeUtf16(rawError)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized
      ? safeTruncateUtf16(redactSecrets(normalized), 500).trimEnd()
      : 'unknown error';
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
  if (typeof rawError === 'symbol') {
    return 'unexpected error value (symbol)';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const message = readOptionalErrorField(rawError, 'message');
  const code = readOptionalErrorField(rawError, 'code');
  const details = readOptionalErrorField(rawError, 'details');
  const hint = readOptionalErrorField(rawError, 'hint');
  if (message || code || details || hint) {
    const extras: string[] = [];
    if (code) extras.push(`code: ${code}`);
    if (details && details !== message) extras.push(`details: ${details}`);
    if (hint && hint !== message && hint !== details) extras.push(`hint: ${hint}`);
    const combined =
      message && extras.length > 0
        ? `${message} (${extras.join('; ')})`
        : message || extras.join('; ');
    return safeTruncateUtf16(redactSecrets(combined), 500).trimEnd() || 'unknown error';
  }
  const statusText =
    readOptionalErrorField(rawError, 'statusText') ||
    (envelope ? readOptionalErrorField(envelope, 'statusText') : '');
  if (statusText) {
    return statusText;
  }
  return 'unknown error';
}

function validateSupabaseStatus(raw: Record<string, unknown>): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return 'PostgREST response status is a write-only accessor';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0)
  ) {
    const statusDesc = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  if (rawStatus < 200 || rawStatus >= 300 || rawStatus === 204 || rawStatus === 205) {
    const statusText = readOptionalErrorField(raw, 'statusText');
    return statusText
      ? `PostgREST returned HTTP status ${rawStatus} (${statusText})`
      : `PostgREST returned HTTP status ${rawStatus}`;
  }
  return null;
}

export function readSupabaseResponse(raw: unknown): {
  data: unknown[] | null;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError, raw);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabaseStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
    };
  }
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    return {
      data: null,
      errorMessage: `PostgREST returned non-array data (${dataDesc})`,
    };
  }
  return {
    data: rawData,
    errorMessage: null,
  };
}

export const DEFAULT_AUDIT_CATEGORIES: readonly string[] = [
  'smartphones',
  'tablets',
  'smartwatches',
  'laptops',
  'earbuds',
  'air-purifiers',
];

export type DraftReason =
  | 'no_seed'
  | 'stale_seed_key'
  | 'unknown_variant_key'
  | 'seed_not_sourced'
  | 'seed_has_no_images'
  | 'draft_has_no_images'
  | 'no_listings'
  | 'no_crawled_listing'
  | 'no_category'
  | 'publish_job_blockers';

export interface DraftAuditInput {
  readonly model_key: string;
  readonly category_slug: string;
  readonly images: readonly string[] | null;
  readonly slug?: string | null;
  readonly category_id?: string | null;
  readonly thumbnail?: string | null;
  readonly specifications?: unknown;
  readonly metadata?: unknown;
  readonly listings: readonly PublishListing[];
}

export interface DraftAuditRow {
  readonly model_key: string;
  readonly category_slug: string;
  readonly seed: 'sourced' | 'flagship_only' | 'none';
  readonly chains: number;
  readonly listings: number;
  readonly reasons: readonly DraftReason[];
  /** What the seed-mode publish job's own check says; empty when it would accept the draft. */
  readonly jobBlockers: readonly string[];
  readonly publishable: boolean;
}

export interface AuditSeeds {
  readonly sourced: readonly FlagshipDeviceSeed[];
  readonly flagship: readonly FlagshipDeviceSeed[];
}

export const DEFAULT_AUDIT_SEEDS: AuditSeeds = {
  sourced: SOURCED_SEED_SETS.flat(),
  flagship: FLAGSHIP_DEVICES_TO_SEED,
};

const norm = (value: string) => value.trim().toLowerCase();

function brandAndModelOf(key: string): [string, string | undefined] {
  const firstColon = key.indexOf(':');
  if (firstColon === -1) return [key, undefined];
  const secondColon = key.indexOf(':', firstColon + 1);
  return [
    key.slice(0, firstColon),
    secondColon === -1 ? key.slice(firstColon + 1) : key.slice(firstColon + 1, secondColon),
  ];
}

function rekeyedFrom(metadata: unknown): string | null {
  if (!isPlainRecord(metadata)) return null;
  const value = ownProp(metadata, 'm0_rekeyed_from');
  if (typeof value !== 'string' || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) return null;
  const normalized = norm(value);
  return normalized && !isUnsafeObjectKey(normalized) ? normalized : null;
}

function sanitizeAuditSeedList(raw: unknown): FlagshipDeviceSeed[] {
  const out: FlagshipDeviceSeed[] = [];
  for (const candidate of denseArrayElements<unknown>(raw, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(candidate)) continue;
    const modelKey = readOwnNonEmptyId(candidate, 'model_key');
    if (!modelKey) continue;
    if (isUnreadableProp(readOwnPropStrict(candidate, 'categorySlug'))) continue;
    if (isUnreadableProp(readOwnPropStrict(candidate, 'images'))) continue;
    out.push(candidate as unknown as FlagshipDeviceSeed);
  }
  return out;
}

function readCategoryIdFromMap(categoryIds: unknown, slug: string): string | null {
  if (categoryIds === undefined || categoryIds === null) return null;
  if (categoryIds instanceof Map) {
    const val = Map.prototype.get.call(categoryIds, slug);
    return typeof val === 'string' &&
      val.length > 0 &&
      !/\p{Cc}/u.test(val) &&
      !isUnsafeObjectKey(val.trim())
      ? val
      : null;
  }
  const getFn = resolveObjectMethod<(key: string) => unknown>(categoryIds, 'get');
  if (!getFn) {
    throw new Error('explainDraft requires categoryIds to be a Map');
  }
  const val = getFn(slug);
  return typeof val === 'string' &&
    val.length > 0 &&
    !/\p{Cc}/u.test(val) &&
    !isUnsafeObjectKey(val.trim())
    ? val
    : null;
}

function evaluateDraftDecision(
  modelKey: string,
  listings: readonly PublishListing[],
  categoryPriceFloor: number,
  sourcedMatch: readonly FlagshipDeviceSeed[],
  master: {
    readonly category_id: string | null;
    readonly images: readonly string[] | null;
    readonly thumbnail: string | null;
  }
): {
  readonly seedSourced: boolean;
  readonly chains: readonly string[];
  readonly crawledListingCount: number;
  readonly hasCategory: boolean;
} {
  const seeds = sourcedMatch.length > 0 ? sourcedMatch : [];
  const predicateMaster = { model_key: modelKey, ...master };
  if (listings.length <= PREDICATE_LISTING_CHUNK) {
    const decision = evaluateElectronicsDraftPublish({
      master: predicateMaster,
      listings,
      categoryPriceFloor,
      seeds,
    });
    return {
      seedSourced: decision.seedSourced,
      chains: decision.chains,
      crawledListingCount: decision.qualifyingListingCount,
      hasCategory: !decision.blockers.includes('no_category'),
    };
  }
  const chainSet = new Set<string>();
  let seedSourced = false;
  let hasCategory = false;
  let crawledListingCount = 0;
  for (let i = 0; i < listings.length; i += PREDICATE_LISTING_CHUNK) {
    const chunkDecision = evaluateElectronicsDraftPublish({
      master: predicateMaster,
      listings: listings.slice(i, i + PREDICATE_LISTING_CHUNK),
      categoryPriceFloor,
      seeds,
    });
    if (i === 0) {
      seedSourced = chunkDecision.seedSourced;
      hasCategory = !chunkDecision.blockers.includes('no_category');
    }
    crawledListingCount += chunkDecision.qualifyingListingCount;
    for (const chain of chunkDecision.chains) {
      chainSet.add(chain);
    }
  }
  return {
    seedSourced,
    chains: [...chainSet].sort(),
    crawledListingCount,
    hasCategory,
  };
}

/** Which rules keep one draft unpublished. Pure: no database, no clock. */
export function explainDraft(
  draft: DraftAuditInput,
  seeds: AuditSeeds = DEFAULT_AUDIT_SEEDS,
  categoryIds: ReadonlyMap<string, string> = new Map()
): DraftAuditRow {
  if (!isPlainRecord(draft)) {
    throw new Error('explainDraft requires a plain draft object');
  }
  const rawModelKey = readOwnPropStrict(draft, 'model_key');
  const rawCategorySlug = readOwnPropStrict(draft, 'category_slug');
  const rawImages = readOwnPropStrict(draft, 'images');
  const rawSlug = readOwnPropStrict(draft, 'slug');
  const rawCategoryId = readOwnPropStrict(draft, 'category_id');
  const rawThumbnail = readOwnPropStrict(draft, 'thumbnail');
  const rawSpecs = readOwnPropStrict(draft, 'specifications');
  const rawMetadata = readOwnPropStrict(draft, 'metadata');
  const rawListings = readOwnPropStrict(draft, 'listings');
  if (
    isUnreadableProp(rawModelKey) ||
    isUnreadableProp(rawCategorySlug) ||
    isUnreadableProp(rawImages) ||
    isUnreadableProp(rawSlug) ||
    isUnreadableProp(rawCategoryId) ||
    isUnreadableProp(rawThumbnail) ||
    isUnreadableProp(rawSpecs) ||
    isUnreadableProp(rawMetadata) ||
    isUnreadableProp(rawListings)
  ) {
    throw new Error('explainDraft could not read draft properties');
  }
  if (
    typeof rawModelKey !== 'string' ||
    /\p{Cc}/u.test(rawModelKey) ||
    hasLoneSurrogate(rawModelKey) ||
    isUnsafeObjectKey(rawModelKey.trim())
  ) {
    throw new Error('explainDraft requires a valid draft.model_key string');
  }
  const safeModelKey = rawModelKey;
  const safeCategorySlug =
    typeof rawCategorySlug === 'string' &&
    !/\p{Cc}/u.test(rawCategorySlug) &&
    !hasLoneSurrogate(rawCategorySlug) &&
    !isUnsafeObjectKey(rawCategorySlug.trim())
      ? rawCategorySlug
      : '';

  if (!isPlainRecord(seeds)) {
    throw new Error('explainDraft requires a plain seeds object');
  }
  const rawSourced = readOwnPropStrict(seeds, 'sourced');
  const rawFlagship = readOwnPropStrict(seeds, 'flagship');
  if (isUnreadableProp(rawSourced) || isUnreadableProp(rawFlagship)) {
    throw new Error('explainDraft could not read seeds properties');
  }
  const sourcedSeeds = sanitizeAuditSeedList(rawSourced);
  const flagshipSeeds = sanitizeAuditSeedList(rawFlagship);
  const safeListings = denseArrayElements<unknown>(
    rawListings,
    MAX_CATALOG_ARRAY_ITEMS,
    true
  ).filter(isPlainRecord) as unknown as PublishListing[];

  const key = norm(safeModelKey);
  const sourcedMatch = sourcedSeeds.filter(s => norm(s.model_key) === key);
  const flagshipMatch = flagshipSeeds.filter(s => norm(s.model_key) === key);
  const seedMatch =
    sourcedMatch.length > 0
      ? sourcedMatch[0]!
      : flagshipMatch.length > 0
        ? flagshipMatch[0]!
        : null;

  const priceFloorOpts = Object.assign(Object.create(null) as object, {
    categorySlug: safeCategorySlug,
    entityType: null,
    currency: null,
  }) as { categorySlug: string; entityType: null; currency: null };
  const floor = minimumListingPriceVnd([], priceFloorOpts);
  const decision = evaluateDraftDecision(safeModelKey, safeListings, floor, sourcedMatch, {
    category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
    images: safeIsArray(rawImages) ? (rawImages as readonly string[]) : null,
    thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
  });

  const reasons: DraftReason[] = [];
  if (!seedMatch) {
    const from = rekeyedFrom(rawMetadata);
    const [brand, model] = brandAndModelOf(key);
    const matchesSeedKey = (target: string) =>
      sourcedSeeds.some(s => norm(s.model_key) === target) ||
      flagshipSeeds.some(s => norm(s.model_key) === target);
    const matchesBrandModel = (s: FlagshipDeviceSeed) => {
      const [b, m] = brandAndModelOf(norm(s.model_key));
      return m !== undefined && b === brand && m === model;
    };
    if (from && matchesSeedKey(from)) reasons.push('stale_seed_key');
    else if (
      key.endsWith(':unknown') &&
      model !== undefined &&
      (sourcedSeeds.some(matchesBrandModel) || flagshipSeeds.some(matchesBrandModel))
    ) {
      reasons.push('unknown_variant_key');
    } else reasons.push('no_seed');
  } else if (!decision.seedSourced) {
    reasons.push('seed_not_sourced');
  }

  const rawSeedImages = seedMatch ? readOwnPropStrict(seedMatch, 'images') : undefined;
  const seedImages =
    rawSeedImages !== undefined && !isUnreadableProp(rawSeedImages)
      ? denseArrayElements<unknown>(rawSeedImages, MAX_DENSE_ARRAY_ITEMS).filter(
          (img): img is string => typeof img === 'string'
        )
      : [];
  if (seedMatch && seedImages.length === 0) reasons.push('seed_has_no_images');

  const draftImages = safeIsArray(rawImages)
    ? denseArrayElements<unknown>(rawImages, MAX_DENSE_ARRAY_ITEMS).filter(
        (img): img is string => typeof img === 'string'
      )
    : null;
  if (!draftImages || draftImages.length === 0) reasons.push('draft_has_no_images');

  if (safeListings.length === 0) reasons.push('no_listings');
  else if (decision.crawledListingCount < MIN_PUBLISH_LISTINGS) reasons.push('no_crawled_listing');
  if (!decision.hasCategory) reasons.push('no_category');

  const seedCategorySlug = seedMatch ? readOwnString(seedMatch, 'categorySlug') : null;
  const resolvedCategoryId =
    seedCategorySlug &&
    !/\p{Cc}/u.test(seedCategorySlug) &&
    !isUnsafeObjectKey(seedCategorySlug.trim())
      ? readCategoryIdFromMap(categoryIds, seedCategorySlug)
      : null;

  const jobBlockers = seedMatch
    ? publishBlockers(
        {
          id: '',
          model_key: safeModelKey,
          slug: typeof rawSlug === 'string' ? rawSlug : null,
          status: 'draft',
          category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
          images: safeIsArray(rawImages) ? (rawImages as readonly string[]) : null,
          thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
          specifications: (rawSpecs ?? null) as never,
        },
        seedMatch,
        resolvedCategoryId
      )
    : [];
  if (reasons.length === 0 && jobBlockers.length > 0) reasons.push('publish_job_blockers');

  return {
    model_key: safeModelKey,
    category_slug: safeCategorySlug,
    seed: sourcedMatch.length > 0 ? 'sourced' : flagshipMatch.length > 0 ? 'flagship_only' : 'none',
    chains: decision.chains.length,
    listings: safeListings.length,
    reasons,
    jobBlockers,
    publishable: reasons.length === 0,
  };
}

export interface DraftAuditSummary {
  readonly drafts: number;
  readonly publishable: number;
  /** Drafts per exact reason combination (reasons joined with `+`), largest first. */
  readonly byReasons: ReadonlyArray<{ readonly reasons: string; readonly count: number }>;
  /** Drafts that carry each single reason. */
  readonly byReason: Readonly<Record<string, number>>;
}

export function summarizeDraftAudit(rows: readonly DraftAuditRow[]): DraftAuditSummary {
  const safeRows = denseArrayElements<unknown>(rows, MAX_CATALOG_ARRAY_ITEMS, true);
  const combos = new Map<string, number>();
  const singleMap = new Map<string, number>();
  let drafts = 0;
  let publishable = 0;

  for (const row of safeRows) {
    if (!isPlainRecord(row)) continue;
    const rawReasons = readOwnPropStrict(row, 'reasons');
    const rawPublishable = readOwnPropStrict(row, 'publishable');
    if (
      isUnreadableProp(rawReasons) ||
      isUnreadableProp(rawPublishable) ||
      !safeIsArray(rawReasons)
    ) {
      continue;
    }
    const reasons = denseArrayElements<unknown>(rawReasons, MAX_DENSE_ARRAY_ITEMS).filter(
      (r): r is string =>
        typeof r === 'string' && r.length > 0 && !/\p{Cc}/u.test(r) && !isUnsafeObjectKey(r)
    );
    drafts += 1;
    if (rawPublishable === true) {
      publishable += 1;
    }
    const label = reasons.length === 0 ? 'publishable' : reasons.join('+');
    combos.set(label, (combos.get(label) ?? 0) + 1);
    for (const reason of reasons) {
      singleMap.set(reason, (singleMap.get(reason) ?? 0) + 1);
    }
  }

  const byReason: Record<string, number> = {};
  for (const [reason, count] of singleMap.entries()) {
    if (!isUnsafeObjectKey(reason)) {
      Object.defineProperty(byReason, reason, {
        value: count,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return {
    drafts,
    publishable,
    byReasons: [...combos.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([reasons, count]) => ({ reasons, count })),
    byReason,
  };
}

export interface LoadedDrafts {
  readonly drafts: DraftAuditInput[];
  /** Every category's slug to id, as the publish job's `publishBlockers` expects. */
  readonly categoryIds: ReadonlyMap<string, string>;
}

/** Listings per request chunk: `cluster_id IN (...)` stays well under the URL length limit. */
const MASTER_CHUNK = 150;

type QueryFilterStep =
  | { readonly kind: 'eq'; readonly column: string; readonly value: string }
  | { readonly kind: 'in'; readonly column: string; readonly values: readonly string[] };

async function fetchCatalogByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  key: string,
  filters: readonly QueryFilterStep[] = []
): Promise<T[]> {
  const rawTable = typeof table === 'string' ? table.trim() : '';
  if (!rawTable || /[\s\p{Cc}]/u.test(rawTable) || isUnsafeObjectKey(rawTable)) {
    throw new Error('fetchCatalogByKey: table must be a non-empty table name');
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (!safeKey || /[\s\p{Cc}]/u.test(safeKey) || isUnsafeObjectKey(safeKey)) {
    throw new Error(`${rawTable}: key must be a non-empty column name`);
  }
  if (typeof columns !== 'string' || !columns.trim() || /\p{Cc}/u.test(columns)) {
    throw new Error(`${rawTable}: columns must be a non-empty string`);
  }

  const out: T[] = [];
  const seenCursors = new Set<string>();
  let totalRawRows = 0;
  let pages = 0;
  let last: string | null = null;

  for (;;) {
    const tableBuilder = callClientMethod(supabase, 'from', rawTable);
    let queryBuilder = callClientMethod(tableBuilder, 'select', columns);
    for (const step of filters) {
      if (step.kind === 'eq') {
        queryBuilder = callClientMethod(queryBuilder, 'eq', step.column, step.value);
      } else {
        queryBuilder = callClientMethod(queryBuilder, 'in', step.column, step.values);
      }
    }
    const gtQuery =
      last !== null ? callClientMethod(queryBuilder, 'gt', safeKey, last) : queryBuilder;
    const ordered = callClientMethod(gtQuery, 'order', safeKey);
    const limited = callClientMethod(ordered, 'limit', PAGE_ROWS);
    const { raw: rawRes } = await awaitQueryResult(limited, rawTable);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      throw new Error(`Failed to read ${rawTable}: ${errorMessage}`);
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (rawRows.length === 0) {
      return out;
    }
    pages += 1;
    if (pages > MAX_PAGES) {
      throw new Error(`${rawTable}: exceeded maximum page limit (${MAX_PAGES})`);
    }
    totalRawRows += rawRows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rawRows) {
      if (isPlainRecord(row)) {
        out.push(row as T);
      }
    }
    let nextCursor = '';
    for (let i = rawRows.length - 1; i >= 0; i -= 1) {
      const candidate = rawRows[i];
      if (!isPlainRecord(candidate)) continue;
      const rawCursor = readOwnPropStrict(candidate, safeKey);
      if (isUnreadableProp(rawCursor)) continue;
      if (
        typeof rawCursor === 'string' &&
        rawCursor.trim().length > 0 &&
        !/\p{Cc}/u.test(rawCursor) &&
        !hasLoneSurrogate(rawCursor) &&
        !isUnsafeObjectKey(rawCursor.trim())
      ) {
        nextCursor = rawCursor;
        break;
      }
      if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
        nextCursor = String(Object.is(rawCursor, -0) ? 0 : rawCursor);
        break;
      }
    }
    if (!nextCursor) {
      throw new Error(`${rawTable}: missing key "${safeKey}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `${rawTable}: keyset cursor "${safeKey}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

interface SanitizedDraftRow {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string | null;
  readonly category_id: string;
  readonly images: string[] | null;
  readonly thumbnail: string | null;
  readonly specifications: unknown;
  readonly metadata: unknown;
}

/**
 * Reads the drafts of `categories` with their listings. Reads only. Every read is keyset
 * paged (`fetchCatalogByKey`): one PostgREST response stops silently at 1000 rows, and a master
 * chunk can hold more listings than that, which would show as false `no_listings` or
 * `no_crawled_listing`.
 */
export async function loadDrafts(
  supabase: RateSupabaseClient,
  categories: readonly string[]
): Promise<LoadedDrafts> {
  if (!safeIsArray(categories)) {
    throw new Error('loadDrafts requires categories to be an array.');
  }
  const safeCategories = denseArrayElements<unknown>(categories, MAX_DENSE_ARRAY_ITEMS).filter(
    (c): c is string =>
      typeof c === 'string' &&
      c.trim().length > 0 &&
      !/\p{Cc}/u.test(c) &&
      !hasLoneSurrogate(c) &&
      !isUnsafeObjectKey(c.trim())
  );

  const rawCats = await fetchCatalogByKey<Record<string, unknown>>(
    supabase,
    'categories',
    'id, slug',
    'id'
  );
  const categoryIds = new Map<string, string>();
  const wanted = new Set(safeCategories);
  const slugById = new Map<string, string>();
  for (const row of rawCats) {
    const id = readOwnNonEmptyId(row, 'id');
    const slug = readOwnString(row, 'slug');
    if (
      !id ||
      slug === null ||
      !slug.trim() ||
      /\p{Cc}/u.test(slug) ||
      hasLoneSurrogate(slug) ||
      isUnsafeObjectKey(slug.trim())
    ) {
      continue;
    }
    categoryIds.set(slug, id);
    if (wanted.has(slug)) {
      slugById.set(id, slug);
    }
  }

  const rawDrafts = await fetchCatalogByKey<Record<string, unknown>>(
    supabase,
    'master_products',
    'id, model_key, slug, category_id, images, thumbnail, specifications, metadata',
    'id',
    [
      { kind: 'eq', column: 'status', value: 'draft' },
      { kind: 'in', column: 'category_id', values: [...slugById.keys()] },
    ]
  );

  const drafts: SanitizedDraftRow[] = [];
  const listingsByMaster = new Map<string, PublishListing[]>();
  for (const row of rawDrafts) {
    const id = readOwnNonEmptyId(row, 'id');
    const modelKey = readOwnNonEmptyId(row, 'model_key');
    const categoryId = readOwnNonEmptyId(row, 'category_id');
    const rawSlug = readOwnPropStrict(row, 'slug');
    const rawImages = readOwnPropStrict(row, 'images');
    const rawThumbnail = readOwnPropStrict(row, 'thumbnail');
    const rawSpecs = readOwnPropStrict(row, 'specifications');
    const rawMetadata = readOwnPropStrict(row, 'metadata');
    if (
      !id ||
      !modelKey ||
      !categoryId ||
      isUnreadableProp(rawSlug) ||
      isUnreadableProp(rawImages) ||
      isUnreadableProp(rawThumbnail) ||
      isUnreadableProp(rawSpecs) ||
      isUnreadableProp(rawMetadata)
    ) {
      continue;
    }
    const images = safeIsArray(rawImages)
      ? denseArrayElements<unknown>(rawImages, MAX_DENSE_ARRAY_ITEMS).filter(
          (img): img is string => typeof img === 'string'
        )
      : null;
    drafts.push({
      id,
      model_key: modelKey,
      slug: typeof rawSlug === 'string' ? rawSlug : null,
      category_id: categoryId,
      images,
      thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
      specifications: rawSpecs === undefined ? null : (copyOwnPlainTree(rawSpecs) ?? null),
      metadata: rawMetadata === undefined ? null : (copyOwnPlainTree(rawMetadata) ?? null),
    });
    listingsByMaster.set(id, []);
  }

  const ids = drafts.map(d => d.id);
  let totalListingsCount = 0;
  for (let i = 0; i < ids.length; i += MASTER_CHUNK) {
    const chunk = ids.slice(i, i + MASTER_CHUNK);
    const rawProductRows = await fetchCatalogByKey<Record<string, unknown>>(
      supabase,
      'products',
      'id, cluster_id, platform, price_current, currency, availability, stock, origin',
      'id',
      [{ kind: 'in', column: 'cluster_id', values: chunk }]
    );
    totalListingsCount += rawProductRows.length;
    if (totalListingsCount > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rawProductRows) {
      const id = readOwnNonEmptyId(row, 'id');
      const clusterId = readOwnNonEmptyId(row, 'cluster_id');
      const rawPlatform = readOwnPropStrict(row, 'platform');
      const rawPrice = readOwnPropStrict(row, 'price_current');
      const rawCurrency = readOwnPropStrict(row, 'currency');
      const rawAvailability = readOwnPropStrict(row, 'availability');
      const rawStock = readOwnPropStrict(row, 'stock');
      const rawOrigin = readOwnPropStrict(row, 'origin');
      if (
        !id ||
        !clusterId ||
        isUnreadableProp(rawPlatform) ||
        isUnreadableProp(rawPrice) ||
        isUnreadableProp(rawCurrency) ||
        isUnreadableProp(rawAvailability) ||
        isUnreadableProp(rawStock) ||
        isUnreadableProp(rawOrigin)
      ) {
        continue;
      }
      const bucket = listingsByMaster.get(clusterId);
      if (!bucket) continue;
      bucket.push({
        platform: typeof rawPlatform === 'string' ? rawPlatform : null,
        price_current:
          typeof rawPrice === 'number' || typeof rawPrice === 'string' ? rawPrice : null,
        currency: typeof rawCurrency === 'string' ? rawCurrency : null,
        availability: typeof rawAvailability === 'string' ? rawAvailability : null,
        stock: typeof rawStock === 'number' || typeof rawStock === 'string' ? rawStock : null,
        origin: typeof rawOrigin === 'string' ? rawOrigin : null,
      });
    }
  }

  return {
    categoryIds,
    drafts: drafts.map(d => ({
      model_key: d.model_key,
      category_slug: slugById.get(d.category_id) ?? '',
      images: d.images,
      slug: d.slug,
      category_id: d.category_id,
      thumbnail: d.thumbnail,
      specifications: d.specifications,
      metadata: d.metadata,
      listings: listingsByMaster.get(d.id) ?? [],
    })),
  };
}

export interface AuditArgs {
  readonly categories: readonly string[];
}

export function parseAuditArgs(argv: readonly string[]): AuditArgs {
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

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let categories: string[] | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg !== '--category') throw new Error(`Unknown argument: ${arg}`);
    if (categories !== undefined) throw new Error('--category is repeated');
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('--category needs a value');
    categories = value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (categories.length === 0) throw new Error('--category needs a value');
    for (const slug of categories) {
      if (/\s/u.test(slug) || hasLoneSurrogate(slug) || isUnsafeObjectKey(slug)) {
        throw new Error(`Invalid category slug: ${slug}`);
      }
    }
  }
  return { categories: categories ?? DEFAULT_AUDIT_CATEGORIES };
}

export interface CreateAuditSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createAuditSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateAuditSupabaseClientOptions
): Promise<{ supabase: RateSupabaseClient; host: string }> {
  if (!isEnvRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }
  let createClientFn: typeof import('@supabase/supabase-js').createClient | undefined;
  let resolveTargetFn: typeof resolveBackfillSupabaseTarget | undefined;
  if (options !== undefined) {
    if (!isPlainEnvelope(options)) {
      throw new Error('createAuditSupabaseClientFromEnv options must be a plain object.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateAuditSupabaseClientOptions['createClientFn']>
    >(options as Record<string, unknown>, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateAuditSupabaseClientOptions['resolveTargetFn']>
    >(options as Record<string, unknown>, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const rawUrl =
    readEnvVarStrict(env, 'SUPABASE_URL', MALFORMED_URL_ENV_ERROR, MAX_SUPABASE_URL_LENGTH) ||
    readEnvVarStrict(
      env,
      'NEXT_PUBLIC_SUPABASE_URL',
      MALFORMED_URL_ENV_ERROR,
      MAX_SUPABASE_URL_LENGTH
    );
  // The anon key only: this audit never needs a write-capable key.
  const key =
    readEnvVarStrict(env, 'SUPABASE_ANON_KEY', MISSING_ENV_ERROR, MAX_SUPABASE_ANON_KEY_LENGTH) ||
    readEnvVarStrict(
      env,
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      MISSING_ENV_ERROR,
      MAX_SUPABASE_ANON_KEY_LENGTH
    );
  if (!rawUrl || !key || /\s/u.test(rawUrl) || /\s/u.test(key)) {
    throw new Error(MISSING_ENV_ERROR);
  }

  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: { url: string; host: string };
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, [rawUrl, key]));
  }
  const safeUrl = isPlainRecord(target) ? readOwnString(target, 'url') : null;
  const safeHostRaw = isPlainRecord(target) ? readOwnString(target, 'host') : null;
  if (!safeUrl || !safeHostRaw) {
    throw new Error(MALFORMED_URL_ENV_ERROR);
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(safeUrl, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(`Failed to initialize Supabase client: ${redactSecrets(err, [key])}`);
  }
  if (!resolveObjectMethod(rawClient, 'schema')) {
    throw new Error('Supabase client method "schema" is not available');
  }
  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate(rawClient as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, [key])}`);
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return {
    supabase: scopedClient,
    host: sanitizeText(safeHostRaw, 256) || 'unknown',
  };
}

export function isDirectCliEntry(entryArg: unknown, moduleUrl: string = import.meta.url): boolean {
  if (typeof entryArg !== 'string' || entryArg.length === 0 || typeof moduleUrl !== 'string') {
    return false;
  }
  if (/\p{Cc}/u.test(entryArg) || hasLoneSurrogate(entryArg)) {
    return false;
  }
  try {
    return moduleUrl === pathToFileURL(entryArg).href;
  } catch {
    return false;
  }
}

export function loadAuditDotenv(
  configFn: (options?: { path?: string; quiet?: boolean }) => unknown = dotenv.config
): void {
  if (typeof configFn !== 'function') {
    return;
  }
  for (const options of [{ quiet: true }, { path: '../../.env', quiet: true }]) {
    try {
      configFn(options);
    } catch {
      // Ignore dotenv errors so already-populated process.env values can still be used.
    }
  }
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !safeIsArray(process.argv)) return false;
  try {
    if (!Object.prototype.hasOwnProperty.call(process.argv, 1)) return false;
    const desc = Object.getOwnPropertyDescriptor(process.argv, 1);
    if (!desc) return false;
    const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
    const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
    if ((hasGet || hasSet) && typeof desc.get !== 'function') return false;
    return isDirectCliEntry(process.argv[1], import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  void (async () => {
    loadAuditDotenv();
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const args = parseAuditArgs(rawArgv.slice(2));
    const { supabase, host } = await createAuditSupabaseClientFromEnv(process.env);
    const safeHost = sanitizeText(host, 256) || 'unknown';
    try {
      process.stderr.write(`Target: ${safeHost} (read-only)\n`);
    } catch {
      // Ignore diagnostic stderr write failures so stdout JSON output remains intact.
    }
    const { drafts, categoryIds } = await loadDrafts(supabase, args.categories);
    const rows = drafts.map(d => explainDraft(d, DEFAULT_AUDIT_SEEDS, categoryIds));
    process.stdout.write(
      `${JSON.stringify({ summary: summarizeDraftAudit(rows), rows }, null, 2)}\n`
    );
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error('audit.fatal', `Draft audit failed: ${formatFatalErrorMessage(err, env)}`);
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exit(1);
  });
}
