import { cache } from 'react';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import { getRateClient, RateDataUnavailableError } from '@/lib/rate-api';
import {
  RATE_CACHE_TAGS,
  merchantCacheTag,
  withRateDataCache,
} from './cache-tags';
import { getPlacePhotosAdminClient } from './place-photos';

export interface MerchantBusinessClaimStatus {
  readonly claimed: boolean;
  readonly tier: string | null;
  readonly updatedAt: string | null;
}

export interface MerchantBusinessClaimDeps {
  /**
   * Rate-schema-scoped privileged client used to read `rate.business_claims`
   * (SELECT is granted to `service_role` only).
   */
  readonly adminClient?: unknown;
  /**
   * Rate-schema-scoped read client used to read `rate.business_subscriptions`
   * (SELECT is granted to `anon`, `authenticated`, and `service_role`).
   */
  readonly client?: unknown;
}

export type ParsedEnvelopeHttpStatus =
  | { readonly kind: 'absent'; readonly status: null }
  | { readonly kind: 'transport_zero'; readonly status: 0 }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'invalid'; readonly status: null };

type ClaimLookupTable = 'business_claims' | 'business_subscriptions';

interface VerifiedBusinessClaimRow {
  readonly id: string;
  readonly updatedAt: string | null;
}

const log = createLogger('server.business-claim');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const MAX_CLAIM_FIELD_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_VERIFIED_CLAIMS = 20;
const MAX_ACTIVE_SUBSCRIPTIONS = 100;
const BUSINESS_CLAIM_SELECT_COLUMNS = 'id, status, verified_at, updated_at';
const BUSINESS_SUBSCRIPTION_SELECT_COLUMNS =
  'claim_id, tier, status, verified_badge, updated_at';
const ALLOWED_SUBSCRIPTION_TIERS: ReadonlySet<string> = new Set([
  'free',
  'pro',
  'enterprise',
]);
const SUBSCRIPTION_TIER_RANK: Readonly<Record<string, number>> = {
  free: 1,
  pro: 2,
  enterprise: 3,
};

interface ParsedBusinessSubscriptionRow {
  readonly claimIdLower: string;
  readonly tier: string | null;
  readonly updatedAt: string | null;
}

function subscriptionTierRank(tier: string | null): number {
  if (tier === null) return 0;
  return SUBSCRIPTION_TIER_RANK[tier] ?? 0;
}

function compareTimestampDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB) && msA !== msB) {
    return msB - msA;
  }
  return a < b ? 1 : -1;
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    const ownKeys = Reflect.ownKeys(value);
    for (let i = 0; i < ownKeys.length; i += 1) {
      if (ownKeys[i] === '__proto__') {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!isPlainRecord(record)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Parses a PostgREST envelope HTTP `status` field for `business_subscriptions`
 * reads. Rejects `-0`, control characters, lone UTF-16 surrogates, unbounded
 * strings, and non-ASCII whitespace, and distinguishes transport `0` from
 * valid HTTP status codes (`100..599`).
 *
 * @internal Exported for unit tests.
 */
export function parseEnvelopeHttpStatus(
  raw: unknown
): ParsedEnvelopeHttpStatus {
  if (raw === undefined) {
    return { kind: 'absent', status: null };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { kind: 'invalid', status: null };
    }
    if (raw === 0) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { kind: 'invalid', status: null };
    }
    return { kind: 'http', status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { kind: 'invalid', status: null };
    }
    if (/^ *0 *$/.test(raw)) {
      return { kind: 'transport_zero', status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { kind: 'http', status: Number(raw.trim()) };
    }
    return { kind: 'invalid', status: null };
  }
  return { kind: 'invalid', status: null };
}

function isAllowedReadHttpStatus(status: number | null): boolean {
  return status === null || status === 200 || status === 206;
}

function toSafeErrorCause(
  rawError: unknown,
  fallbackMessage: string
): { readonly message: string } {
  if (typeof rawError === 'string') {
    const cleaned = sanitizeInlineText(
      rawError,
      MAX_ERROR_MESSAGE_LENGTH,
      true
    );
    return { message: cleaned || fallbackMessage };
  }
  if (
    rawError === null ||
    (typeof rawError !== 'object' && typeof rawError !== 'function')
  ) {
    return { message: fallbackMessage };
  }
  if (safeIsError(rawError)) {
    try {
      const msg = rawError.message;
      if (typeof msg === 'string') {
        const cleaned = sanitizeInlineText(msg, MAX_ERROR_MESSAGE_LENGTH, true);
        if (cleaned) return { message: cleaned };
      }
    } catch {
      return { message: fallbackMessage };
    }
    return { message: fallbackMessage };
  }
  if (isSafePlainRecord(rawError)) {
    const msgProp = safeReadOwnEnvelopeProp(rawError, 'message');
    if (msgProp.ok && msgProp.present && typeof msgProp.value === 'string') {
      const cleaned = sanitizeInlineText(
        msgProp.value,
        MAX_ERROR_MESSAGE_LENGTH,
        true
      );
      if (cleaned) return { message: cleaned };
    }
  }
  return { message: fallbackMessage };
}

function invokeChainMethod(
  target: unknown,
  method: string,
  args: readonly unknown[],
  table: ClaimLookupTable
): unknown {
  if (
    target === null ||
    (typeof target !== 'object' && typeof target !== 'function')
  ) {
    throw new RateDataUnavailableError(table, {
      message: `Database client missing .${method}()`,
    });
  }
  let fn: unknown;
  try {
    fn = (target as Record<string, unknown>)[method];
  } catch {
    throw new RateDataUnavailableError(table, {
      message: `Database client .${method} getter threw`,
    });
  }
  if (typeof fn !== 'function') {
    throw new RateDataUnavailableError(table, {
      message: `Database client .${method} is not callable`,
    });
  }
  try {
    return Reflect.apply(fn, target, args);
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError(
      table,
      toSafeErrorCause(err, `Database client .${method}() failed`)
    );
  }
}

function extractClaimRows(
  rawData: unknown,
  table: ClaimLookupTable,
  maxRows: number
): Record<string, unknown>[] {
  if (!safeIsArray(rawData)) {
    throw new RateDataUnavailableError(table, {
      message: 'Malformed database response data',
    });
  }
  let dataLen: number;
  let ownNames: string[];
  let keys: string[];
  try {
    if (
      Object.getPrototypeOf(rawData) !== Array.prototype ||
      Object.prototype.hasOwnProperty.call(rawData, '__proto__')
    ) {
      throw new RateDataUnavailableError(table, {
        message: 'Malformed database response data',
      });
    }
    const rawLen: unknown = rawData.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      throw new RateDataUnavailableError(table, {
        message: 'Invalid database response array length',
      });
    }
    if (rawLen > maxRows) {
      throw new RateDataUnavailableError(table, {
        message: 'Unexpected extra rows in database response',
      });
    }
    dataLen = rawLen;
    ownNames = Object.getOwnPropertyNames(rawData);
    keys = Object.keys(rawData);
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError(table, {
      message: 'Unreadable database response data',
    });
  }

  const seenOwnIndices = new Set<number>();
  for (let i = 0; i < ownNames.length; i += 1) {
    const name = ownNames[i]!;
    if (!ARRAY_INDEX_RE.test(name)) continue;
    const idx = Number(name);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= dataLen) {
      throw new RateDataUnavailableError(table, {
        message: 'Unexpected array indices in database response',
      });
    }
    seenOwnIndices.add(idx);
  }

  if (dataLen === 0) {
    return [];
  }

  const seenEnumerableIndices = new Set<number>();
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= dataLen) {
      throw new RateDataUnavailableError(table, {
        message: 'Unexpected enumerable array indices in database response',
      });
    }
    seenEnumerableIndices.add(idx);
  }

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < dataLen; i += 1) {
    if (!seenOwnIndices.has(i) || !seenEnumerableIndices.has(i)) {
      throw new RateDataUnavailableError(table, {
        message: 'Sparse or non-enumerable hole in database response array',
      });
    }
    let row: unknown;
    try {
      row = rawData[i];
    } catch {
      throw new RateDataUnavailableError(table, {
        message: 'Malformed database response row',
      });
    }
    if (!isSafePlainRecord(row)) {
      throw new RateDataUnavailableError(table, {
        message: 'Malformed database response row',
      });
    }
    rows.push(row);
  }
  return rows;
}

function readAndValidateRowsEnvelope(
  rawRes: unknown,
  table: ClaimLookupTable,
  maxRows: number
): Record<string, unknown>[] {
  if (!isSafePlainRecord(rawRes)) {
    throw new RateDataUnavailableError(table, {
      message: 'Malformed database response envelope',
    });
  }
  const statusProp = safeReadOwnEnvelopeProp(rawRes, 'status');
  const errorProp = safeReadOwnEnvelopeProp(rawRes, 'error');
  const dataProp = safeReadOwnEnvelopeProp(rawRes, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    throw new RateDataUnavailableError(table, {
      message: 'Unreadable database response envelope',
    });
  }
  const hasError =
    errorProp.present &&
    errorProp.value !== null &&
    errorProp.value !== undefined;
  if (!dataProp.present && !hasError) {
    throw new RateDataUnavailableError(table, {
      message: 'Empty database response envelope',
    });
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (parsedStatus.kind === 'invalid') {
    throw new RateDataUnavailableError(table, {
      message: 'Invalid database HTTP status',
    });
  }
  if (parsedStatus.kind === 'transport_zero') {
    throw new RateDataUnavailableError(
      table,
      hasError
        ? toSafeErrorCause(rawError, 'PostgREST transport failure (HTTP 0).')
        : { message: 'PostgREST transport failure (HTTP 0).' }
    );
  }
  if (hasError) {
    // Throw on transient DB/network errors so withRateDataCache does not
    // negative-cache the Data Cache entry; the outer caller still fails open.
    const fallbackMsg = !isAllowedReadHttpStatus(parsedStatus.status)
      ? `HTTP ${parsedStatus.status}`
      : 'Database query returned an error.';
    throw new RateDataUnavailableError(
      table,
      toSafeErrorCause(rawError, fallbackMsg)
    );
  }
  if (!isAllowedReadHttpStatus(parsedStatus.status)) {
    throw new RateDataUnavailableError(table, {
      message: `HTTP ${parsedStatus.status}`,
    });
  }
  return extractClaimRows(dataProp.value, table, maxRows);
}

function parseOptionalClaimString(
  row: Record<string, unknown>,
  key: 'tier' | 'verified_at' | 'updated_at',
  table: ClaimLookupTable,
  rejectUnsafeKey: boolean
): string | null {
  const prop = safeReadOwnEnvelopeProp(row, key);
  if (!prop.ok) {
    throw new RateDataUnavailableError(table, {
      message: `Unreadable business claim ${key}`,
    });
  }
  if (!prop.present || prop.value === null) {
    return null;
  }
  if (typeof prop.value !== 'string') {
    throw new RateDataUnavailableError(table, {
      message: `Malformed business claim ${key}`,
    });
  }
  const raw = prop.value;
  if (
    raw.length === 0 ||
    raw.length > MAX_CLAIM_FIELD_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    throw new RateDataUnavailableError(table, {
      message: `Invalid business claim ${key}`,
    });
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    (rejectUnsafeKey && UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase()))
  ) {
    throw new RateDataUnavailableError(table, {
      message: `Invalid business claim ${key}`,
    });
  }
  return trimmed;
}

function parseUuidField(
  row: Record<string, unknown>,
  key: 'id' | 'claim_id',
  table: ClaimLookupTable
): string {
  const prop = safeReadOwnEnvelopeProp(row, key);
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    throw new RateDataUnavailableError(table, {
      message: `Malformed business claim ${key}`,
    });
  }
  const raw = prop.value;
  if (
    raw.length === 0 ||
    raw.length > MAX_CLAIM_FIELD_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    throw new RateDataUnavailableError(table, {
      message: `Invalid business claim ${key}`,
    });
  }
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new RateDataUnavailableError(table, {
      message: `Invalid business claim ${key}`,
    });
  }
  return trimmed;
}

function parseVerifiedBusinessClaimRow(
  row: Record<string, unknown>
): VerifiedBusinessClaimRow {
  const statusProp = safeReadOwnEnvelopeProp(row, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'string'
  ) {
    throw new RateDataUnavailableError('business_claims', {
      message: 'Malformed business claim status',
    });
  }
  const rawRowStatus = statusProp.value;
  if (
    rawRowStatus.length === 0 ||
    rawRowStatus.length > 32 ||
    HAS_CONTROL_CHAR_RE.test(rawRowStatus) ||
    HAS_LONE_SURROGATE_RE.test(rawRowStatus) ||
    rawRowStatus !== 'verified'
  ) {
    throw new RateDataUnavailableError('business_claims', {
      message: 'Unexpected business claim status',
    });
  }
  const id = parseUuidField(row, 'id', 'business_claims');
  const verifiedAt = parseOptionalClaimString(
    row,
    'verified_at',
    'business_claims',
    false
  );
  const updatedAt = parseOptionalClaimString(
    row,
    'updated_at',
    'business_claims',
    false
  );
  return {
    id,
    updatedAt: verifiedAt ?? updatedAt,
  };
}

function parseOptionalVerifiedBadge(row: Record<string, unknown>): boolean {
  const prop = safeReadOwnEnvelopeProp(row, 'verified_badge');
  if (!prop.ok) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Unreadable business subscription verified_badge',
    });
  }
  if (!prop.present || prop.value === null) {
    return false;
  }
  if (typeof prop.value !== 'boolean') {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed business subscription verified_badge',
    });
  }
  return prop.value;
}

function parseBusinessSubscriptionRow(
  row: Record<string, unknown>,
  verifiedClaimByIdLower: ReadonlyMap<string, VerifiedBusinessClaimRow>
): ParsedBusinessSubscriptionRow {
  const claimIdLower = parseUuidField(
    row,
    'claim_id',
    'business_subscriptions'
  ).toLowerCase();
  if (!verifiedClaimByIdLower.has(claimIdLower)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Mismatched business subscription claim_id',
    });
  }
  const statusProp = safeReadOwnEnvelopeProp(row, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'string'
  ) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed business subscription status',
    });
  }
  const rawRowStatus = statusProp.value;
  if (
    rawRowStatus.length === 0 ||
    rawRowStatus.length > 32 ||
    HAS_CONTROL_CHAR_RE.test(rawRowStatus) ||
    HAS_LONE_SURROGATE_RE.test(rawRowStatus) ||
    rawRowStatus !== 'active'
  ) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Unexpected business subscription status',
    });
  }
  const tier = parseOptionalClaimString(
    row,
    'tier',
    'business_subscriptions',
    true
  );
  if (tier !== null && !ALLOWED_SUBSCRIPTION_TIERS.has(tier)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Unexpected business subscription tier',
    });
  }
  parseOptionalVerifiedBadge(row);
  const updatedAt = parseOptionalClaimString(
    row,
    'updated_at',
    'business_subscriptions',
    false
  );
  return {
    claimIdLower,
    tier,
    updatedAt,
  };
}

function pickPreferredBusinessSubscription(
  rows: readonly ParsedBusinessSubscriptionRow[],
  verifiedClaimByIdLower: ReadonlyMap<string, VerifiedBusinessClaimRow>
): ParsedBusinessSubscriptionRow {
  let best = rows[0]!;
  for (let i = 1; i < rows.length; i += 1) {
    const candidate = rows[i]!;
    const rankDiff =
      subscriptionTierRank(candidate.tier) - subscriptionTierRank(best.tier);
    if (rankDiff > 0) {
      best = candidate;
      continue;
    }
    if (rankDiff < 0) {
      continue;
    }
    const candidateUpdatedAt =
      candidate.updatedAt ??
      verifiedClaimByIdLower.get(candidate.claimIdLower)?.updatedAt ??
      null;
    const bestUpdatedAt =
      best.updatedAt ??
      verifiedClaimByIdLower.get(best.claimIdLower)?.updatedAt ??
      null;
    const tsCmp = compareTimestampDesc(candidateUpdatedAt, bestUpdatedAt);
    if (tsCmp < 0) {
      best = candidate;
      continue;
    }
    if (tsCmp > 0) {
      continue;
    }
    if (candidate.claimIdLower < best.claimIdLower) {
      best = candidate;
    }
  }
  return best;
}

function hasConfiguredSupabaseUrl(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim()
  );
}

/**
 * Resolves a merchant's verified business claim through `rate.business_claims`
 * (via the server-only privileged client, since SELECT is granted only to
 * `service_role`) and enriches it with the active `rate.business_subscriptions`
 * row matched by `claim_id` (DOS/Rate#7148).
 */
export async function readMerchantBusinessClaimUncached(
  cleanId: string,
  deps?: MerchantBusinessClaimDeps
): Promise<MerchantBusinessClaimStatus | null> {
  let hasInjectedAdminClient = false;
  let injectedAdminClient: unknown;
  let hasInjectedClient = false;
  let injectedClient: unknown;
  if (deps !== undefined) {
    if (!isSafePlainRecord(deps)) {
      throw new RateDataUnavailableError('business_claims', {
        message: 'Malformed business claim dependencies',
      });
    }
    const depsAdminProp = safeReadOwnEnvelopeProp(deps, 'adminClient');
    if (!depsAdminProp.ok) {
      throw new RateDataUnavailableError('business_claims', {
        message: 'Unreadable business claim adminClient dependency',
      });
    }
    if (depsAdminProp.present && depsAdminProp.value !== undefined) {
      hasInjectedAdminClient = true;
      injectedAdminClient = depsAdminProp.value;
    }
    const depsClientProp = safeReadOwnEnvelopeProp(deps, 'client');
    if (!depsClientProp.ok) {
      throw new RateDataUnavailableError('business_subscriptions', {
        message: 'Unreadable business claim client dependency',
      });
    }
    if (depsClientProp.present && depsClientProp.value !== undefined) {
      hasInjectedClient = true;
      injectedClient = depsClientProp.value;
    }
  }

  const envConfigured = hasConfiguredSupabaseUrl();
  if (!hasInjectedAdminClient && !envConfigured) {
    return null;
  }

  let adminClient: unknown;
  if (hasInjectedAdminClient) {
    if (injectedAdminClient === null) {
      throw new RateDataUnavailableError('business_claims', {
        message: 'Privileged database client unavailable',
      });
    }
    adminClient = injectedAdminClient;
  } else {
    let baseAdmin: unknown;
    try {
      baseAdmin = getPlacePhotosAdminClient();
    } catch (err) {
      if (err instanceof RateDataUnavailableError) throw err;
      throw new RateDataUnavailableError(
        'business_claims',
        toSafeErrorCause(err, 'Failed to initialize privileged database client')
      );
    }
    if (!baseAdmin) {
      throw new RateDataUnavailableError('business_claims', {
        message: 'Privileged database client unavailable',
      });
    }
    adminClient = invokeChainMethod(
      baseAdmin,
      'schema',
      ['rate'],
      'business_claims'
    );
  }

  let rawClaimRes: unknown;
  try {
    const claimQuery = invokeChainMethod(
      invokeChainMethod(
        invokeChainMethod(
          invokeChainMethod(
            invokeChainMethod(
              invokeChainMethod(
                invokeChainMethod(
                  invokeChainMethod(
                    invokeChainMethod(
                      adminClient,
                      'from',
                      ['business_claims'],
                      'business_claims'
                    ),
                    'select',
                    [BUSINESS_CLAIM_SELECT_COLUMNS],
                    'business_claims'
                  ),
                  'eq',
                  ['merchant_id', cleanId],
                  'business_claims'
                ),
                'eq',
                ['status', 'verified'],
                'business_claims'
              ),
              'is',
              ['revoked_at', null],
              'business_claims'
            ),
            'order',
            ['verified_at', { ascending: false, nullsFirst: false }],
            'business_claims'
          ),
          'order',
          ['updated_at', { ascending: false, nullsFirst: false }],
          'business_claims'
        ),
        'order',
        ['id', { ascending: true }],
        'business_claims'
      ),
      'limit',
      [MAX_VERIFIED_CLAIMS],
      'business_claims'
    );
    rawClaimRes = await claimQuery;
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError(
      'business_claims',
      toSafeErrorCause(err, 'Database query failed')
    );
  }

  const claimRows = readAndValidateRowsEnvelope(
    rawClaimRes,
    'business_claims',
    MAX_VERIFIED_CLAIMS
  );
  if (claimRows.length === 0) {
    return null;
  }
  const verifiedClaims: VerifiedBusinessClaimRow[] = [];
  const verifiedClaimByIdLower = new Map<string, VerifiedBusinessClaimRow>();
  const verifiedClaimIds: string[] = [];
  for (let i = 0; i < claimRows.length; i += 1) {
    const parsed = parseVerifiedBusinessClaimRow(claimRows[i]!);
    const idLower = parsed.id.toLowerCase();
    if (!verifiedClaimByIdLower.has(idLower)) {
      verifiedClaimByIdLower.set(idLower, parsed);
      verifiedClaims.push(parsed);
      verifiedClaimIds.push(parsed.id);
    }
  }
  const primaryClaim = verifiedClaims[0]!;

  // If caller injected only adminClient in an unconfigured env (no URL),
  // preserve the verified claim without crashing on getRateClient().
  if (!hasInjectedClient && !envConfigured) {
    return {
      claimed: true,
      tier: null,
      updatedAt: primaryClaim.updatedAt,
    };
  }

  let client: unknown;
  if (hasInjectedClient) {
    client = injectedClient;
  } else {
    try {
      client = getRateClient();
    } catch (err) {
      if (err instanceof RateDataUnavailableError) throw err;
      throw new RateDataUnavailableError(
        'business_subscriptions',
        toSafeErrorCause(err, 'Failed to initialize database client')
      );
    }
  }

  let rawSubRes: unknown;
  try {
    const subQuery = invokeChainMethod(
      invokeChainMethod(
        invokeChainMethod(
          invokeChainMethod(
            invokeChainMethod(
              client,
              'from',
              ['business_subscriptions'],
              'business_subscriptions'
            ),
            'select',
            [BUSINESS_SUBSCRIPTION_SELECT_COLUMNS],
            'business_subscriptions'
          ),
          'in',
          ['claim_id', verifiedClaimIds],
          'business_subscriptions'
        ),
        'eq',
        ['status', 'active'],
        'business_subscriptions'
      ),
      'limit',
      [MAX_ACTIVE_SUBSCRIPTIONS],
      'business_subscriptions'
    );
    rawSubRes = await subQuery;
  } catch (err) {
    if (err instanceof RateDataUnavailableError) throw err;
    throw new RateDataUnavailableError(
      'business_subscriptions',
      toSafeErrorCause(err, 'Database query failed')
    );
  }

  const subRows = readAndValidateRowsEnvelope(
    rawSubRes,
    'business_subscriptions',
    MAX_ACTIVE_SUBSCRIPTIONS
  );
  // A verified, non-revoked business_claims row establishes ownership even
  // before an active business_subscriptions record is created (matching
  // place-claims.ts `hasVerifiedOwner`).
  if (subRows.length === 0) {
    return {
      claimed: true,
      tier: null,
      updatedAt: primaryClaim.updatedAt,
    };
  }
  const parsedSubs = subRows.map((row) =>
    parseBusinessSubscriptionRow(row, verifiedClaimByIdLower)
  );
  const bestSub = pickPreferredBusinessSubscription(
    parsedSubs,
    verifiedClaimByIdLower
  );
  const matchingClaim = verifiedClaimByIdLower.get(bestSub.claimIdLower)!;
  return {
    claimed: true,
    tier: bestSub.tier,
    updatedAt: bestSub.updatedAt ?? matchingClaim.updatedAt,
  };
}

async function _readMerchantBusinessClaim(
  cleanId: string
): Promise<MerchantBusinessClaimStatus | null> {
  return readMerchantBusinessClaimUncached(cleanId);
}

const _getCachedBusinessClaimById = cache(async (cleanId: string) =>
  withRateDataCache(
    _readMerchantBusinessClaim,
    ['rate-merchant-business-claim', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.MERCHANTS, merchantCacheTag(cleanId)],
    }
  )(cleanId)
);

/**
 * Resolves verified business claim status via `rate.business_claims` (privileged
 * server-only lookup) and `rate.business_subscriptions` (public read), cached
 * (`revalidate: 1800`) and fail-open on `/merchants/[id]` (DOS/Rate#3466, #7148).
 */
export async function getMerchantBusinessClaimStatus(
  merchantId: string
): Promise<MerchantBusinessClaimStatus | null> {
  if (
    typeof merchantId !== 'string' ||
    merchantId.length === 0 ||
    merchantId.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(merchantId) ||
    HAS_LONE_SURROGATE_RE.test(merchantId)
  ) {
    return null;
  }
  const cleanId = merchantId.trim();
  if (!UUID_RE.test(cleanId)) return null;
  try {
    return await _getCachedBusinessClaimById(cleanId);
  } catch (err) {
    log.warn('failed to read merchant business claim status; failing open', {
      merchantId: cleanId,
      error: serializeError(err),
    });
    return null;
  }
}
