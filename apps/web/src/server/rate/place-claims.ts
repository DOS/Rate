import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { isIP } from 'node:net';
import { revalidateTag } from 'next/cache';
import { NextResponse, type NextRequest } from 'next/server';
import { isPlainRecord } from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  BoundedSlidingWindowRateLimiter,
  type RateLimitCheckResult,
} from './api-handler';
import { merchantCacheTag } from './cache-tags';
import {
  batchLookupPlaceSummaries,
  getPlacePhotosAdminClient,
  getPlacePhotosReadClient,
  isLegacyApiKeyDisabledError,
  isSchemaUnavailableError,
  isValidUuid,
  sanitizePlacePhotoText,
  verifyPlacePhotoAdminSecret,
  type PlacePhotosAdminClient,
} from './place-photos';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from './request-auth';

export const PLACE_CLAIM_SUBMISSION_METHODS = [
  'domain_email',
  'dns_txt',
  'manual_docs',
] as const;
export type PlaceClaimSubmissionMethod =
  (typeof PLACE_CLAIM_SUBMISSION_METHODS)[number];

export const PLACE_CLAIM_VERIFICATION_METHODS = [
  'domain_email',
  'dns_txt',
  'platform_oauth',
  'manual_docs',
] as const;
export type PlaceClaimVerificationMethod =
  (typeof PLACE_CLAIM_VERIFICATION_METHODS)[number];

export const PLACE_CLAIM_STATUSES = [
  'pending',
  'verified',
  'rejected',
  'revoked',
] as const;
export type PlaceClaimStatus = (typeof PLACE_CLAIM_STATUSES)[number];

export const PLACE_CLAIM_REVIEW_STATUSES = [
  'verified',
  'rejected',
  'revoked',
] as const;
export type PlaceClaimReviewStatus =
  (typeof PLACE_CLAIM_REVIEW_STATUSES)[number];

export const PLACE_CLAIM_EVIDENCE_NOTE_MAX = 500;
export const PLACE_CLAIM_REVIEW_NOTE_MAX = 500;
export const PLACE_CLAIM_REVIEWED_BY_MAX = 120;

const ALLOWED_PROD_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'https://rate.vn',
  'https://www.rate.vn',
]);
const ALLOWED_DEV_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);
const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const CONTROL_OR_SPACE_RE = /[\s\p{Cc}]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const BEARER_HEADER_RE = /^Bearer\s+\S+/i;
const DNS_VERIFY_TOKEN_RE = /^rate-verify=([A-Za-z0-9_-]{16,128})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DNS_TXT_TIMEOUT_MS = 5_000;

const ALLOWED_CLAIM_TRANSITIONS: Readonly<
  Record<PlaceClaimStatus, ReadonlySet<PlaceClaimReviewStatus>>
> = {
  pending: new Set<PlaceClaimReviewStatus>(['verified', 'rejected']),
  verified: new Set<PlaceClaimReviewStatus>(['revoked']),
  rejected: new Set<PlaceClaimReviewStatus>(),
  revoked: new Set<PlaceClaimReviewStatus>(),
};

const log = createLogger('server.place-claims');

const SAFE_CLAIM_SELECT_COLUMNS =
  'id, item_id, merchant_id, claimant_user_id, business_email, verification_method, status, verified_at, revoked_at, reviewed_by, metadata, created_at, updated_at';

const USER_SCOPED_CLAIM_SELECT_COLUMNS =
  'id, item_id, merchant_id, claimant_user_id, business_email, verification_method, status, verified_at, revoked_at, created_at, updated_at';

export interface PlaceClaimApiItem {
  readonly id: string;
  readonly item_id: string;
  readonly place_title?: string | null;
  readonly place_slug?: string | null;
  readonly merchant_id: string | null;
  readonly claimant_user_id?: string;
  readonly business_email: string | null;
  readonly verification_method: PlaceClaimVerificationMethod;
  readonly status: PlaceClaimStatus;
  readonly verified_at: string | null;
  readonly revoked_at: string | null;
  readonly reviewed_by: string | null;
  readonly metadata: Record<string, unknown> | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export type OptionalPlaceClaimAuthOutcome =
  | { readonly kind: 'authenticated'; readonly auth: AuthenticatedRateRequest }
  | { readonly kind: 'anonymous' }
  | { readonly kind: 'rejected'; readonly response: NextResponse };

export interface PlaceClaimStatusPayload {
  readonly place_id: string;
  readonly has_verified_owner: boolean;
  readonly is_verified_owner: boolean;
  readonly website_host: string | null;
  readonly my_claim: PlaceClaimApiItem | null;
}

export interface PlaceClaimTarget {
  readonly placeId: string;
  readonly itemId: string;
  readonly websiteHost: string | null;
}

export type PlaceClaimsAdminClient = PlacePhotosAdminClient;

export interface PlaceClaimsTestOverrides {
  adminClient?: PlaceClaimsAdminClient | null;
  readClient?: PlaceClaimsAdminClient | null;
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
  resolveTxt?: (hostname: string) => Promise<string[][]>;
  revalidateTag?: (tag: string, profile: string | { expire?: number }) => void;
}

let testOverrides: PlaceClaimsTestOverrides | null = null;

export const PLACE_CLAIM_CREATE_RATE_LIMIT = 10;
export const PLACE_CLAIM_CREATE_WINDOW_SECONDS = 600;
export const PLACE_CLAIM_VERIFY_RATE_LIMIT = 15;
export const PLACE_CLAIM_VERIFY_WINDOW_SECONDS = 600;

function createClaimSubmissionLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: PLACE_CLAIM_CREATE_WINDOW_SECONDS * 1_000,
    maxRequests: PLACE_CLAIM_CREATE_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createClaimVerifyLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: PLACE_CLAIM_VERIFY_WINDOW_SECONDS * 1_000,
    maxRequests: PLACE_CLAIM_VERIFY_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

let claimSubmissionLimiter = createClaimSubmissionLimiter();
let claimVerifyLimiter = createClaimVerifyLimiter();

export function checkPlaceClaimCreateRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = claimSubmissionLimiter.check(`place-claim-create:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
  };
}

export function checkPlaceClaimVerifyRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = claimVerifyLimiter.check(`place-claim-verify:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
  };
}

export function resetPlaceClaimsRateLimitersForTests(): void {
  claimSubmissionLimiter = createClaimSubmissionLimiter();
  claimVerifyLimiter = createClaimVerifyLimiter();
}

export function setPlaceClaimsTestOverrides(
  overrides: PlaceClaimsTestOverrides | null
): void {
  testOverrides = overrides;
}

export function resetPlaceClaimsTestOverrides(): void {
  testOverrides = null;
}

function invalidateMerchantBusinessClaimCache(
  merchantIds: readonly (string | null | undefined)[]
): void {
  const fn = testOverrides?.revalidateTag ?? revalidateTag;
  const tags = new Set<string>();
  for (const rawId of merchantIds) {
    if (typeof rawId !== 'string') continue;
    const cleanId = rawId.trim();
    if (!cleanId || !isValidUuid(cleanId)) continue;
    const tag = merchantCacheTag(cleanId);
    if (tag !== 'rate:merchant:') {
      tags.add(tag);
    }
  }
  for (const tag of tags) {
    try {
      fn(tag, { expire: 0 });
    } catch {
      // Ignore revalidateTag errors outside Next.js request context so a
      // committed claim mutation never turns into a 500.
    }
  }
}

/**
 * Trusted server-side `merchant_id` resolution (DOS/Rate#7164): only link
 * when the claim has no `merchant_id` yet and `rate.merchants` has a unique
 * UUID match for `item_id`. Never read `merchant_id` from claimant input.
 * Note: `rate.merchants.item_id` (uuid, nullable, unique partial index
 * `uq_rate_merchants_item_id`) lives in the authoritative DOS-Me ledger
 * (`20270102000000_rate_sellers_views_reviews_gamification_main_sync.sql`)
 * and in Prod, even though this repo's open-core type mirror lags behind.
 * Transient lookup failures return retryable 503 before updating the claim
 * (because `pending -> verified -> revoked` is one-way terminal), while
 * missing-column/schema-unavailable errors, zero/ambiguous rows, and invalid
 * UUIDs continue unlinked.
 */
async function resolveUniqueMerchantIdByItemId(
  client: PlaceClaimsAdminClient,
  itemId: string,
  claimId: string
): Promise<
  | { readonly ok: true; readonly merchantId: string | null }
  | {
      readonly ok: false;
      readonly status: 503;
      readonly code: 'QUERY_FAILED';
      readonly error: string;
    }
> {
  if (!isValidUuid(itemId)) {
    return { ok: true, merchantId: null };
  }
  try {
    const merchantEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('merchants')
        .select('id')
        .eq('item_id', itemId)
        .limit(2),
      { expectArray: true }
    );
    if (!merchantEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(merchantEnvelope)) {
        log.warn(
          'merchants.item_id unavailable during claim verification; proceeding without linking',
          {
            claimId,
            itemId,
            status: merchantEnvelope.status,
          }
        );
        return { ok: true, merchantId: null };
      }
      log.warn(
        'failed to resolve merchant_id by item_id during claim verification; returning retryable 503',
        {
          claimId,
          itemId,
          status: merchantEnvelope.status,
        }
      );
      return {
        ok: false,
        status: 503,
        code: 'QUERY_FAILED',
        error:
          'Could not resolve merchant record for this claim. Please retry.',
      };
    }
    if (merchantEnvelope.data.length !== 1) {
      return { ok: true, merchantId: null };
    }
    const row = merchantEnvelope.data[0];
    const candidateId =
      isPlainRecord(row) && typeof row.id === 'string' ? row.id.trim() : '';
    if (!candidateId || !isValidUuid(candidateId)) {
      return { ok: true, merchantId: null };
    }
    return { ok: true, merchantId: candidateId };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      log.warn(
        'merchants.item_id unavailable during claim verification; proceeding without linking',
        {
          claimId,
          itemId,
          error: serializeError(error),
        }
      );
      return { ok: true, merchantId: null };
    }
    log.warn(
      'unexpected error resolving merchant_id by item_id during claim verification; returning retryable 503',
      {
        claimId,
        itemId,
        error: serializeError(error),
      }
    );
    return {
      ok: false,
      status: 503,
      code: 'QUERY_FAILED',
      error: 'Could not resolve merchant record for this claim. Please retry.',
    };
  }
}

export function getPlaceClaimsReadClient(): PlaceClaimsAdminClient | null {
  if (testOverrides && 'readClient' in testOverrides) {
    return testOverrides.readClient ?? null;
  }
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  return getPlacePhotosReadClient();
}

export function getPlaceClaimsAdminClient(): PlaceClaimsAdminClient | null {
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  return getPlacePhotosAdminClient();
}

export async function authenticatePlaceClaimUser(
  request: Request,
  action: string,
  headers: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  if (testOverrides?.authenticate) {
    return testOverrides.authenticate(request, action, headers);
  }
  return authenticateRateRequest(request, action, headers);
}

export async function tryAuthenticateOptionalPlaceClaimUser(
  request: NextRequest,
  headers: Record<string, string>
): Promise<OptionalPlaceClaimAuthOutcome> {
  const rawAuthHeader = request.headers.get('authorization');
  const trimmedAuthHeader = rawAuthHeader?.trim() ?? '';
  const hasAuthHeader = Boolean(trimmedAuthHeader);
  const hasCookie = Boolean(request.headers.get('cookie')?.trim());

  if (hasAuthHeader && !BEARER_HEADER_RE.test(trimmedAuthHeader)) {
    return {
      kind: 'rejected',
      response: NextResponse.json(
        {
          ok: false,
          error: 'Invalid or malformed Authorization header',
          code: 'AUTH_INVALID',
        },
        { status: 401, headers }
      ),
    };
  }

  if (!hasAuthHeader && !hasCookie) {
    return { kind: 'anonymous' };
  }

  const result = await authenticatePlaceClaimUser(
    request,
    'view place claim status',
    headers
  );
  if (result.ok) {
    return { kind: 'authenticated', auth: result };
  }

  let code = '';
  try {
    const body = (await result.response.clone().json()) as {
      code?: unknown;
    } | null;
    if (body && typeof body.code === 'string') {
      code = body.code;
    }
  } catch {
    code = '';
  }

  if (code === 'AUTH_REQUIRED' && !hasAuthHeader) {
    return { kind: 'anonymous' };
  }

  return { kind: 'rejected', response: result.response };
}

export function verifyPlaceClaimAdminSecret(request: NextRequest): {
  configured: boolean;
  authorized: boolean;
} {
  return verifyPlacePhotoAdminSecret(request);
}

function isAllowedWebOrigin(origin: string): boolean {
  if (ALLOWED_PROD_WEB_ORIGINS.has(origin)) return true;
  if (
    process.env.NODE_ENV !== 'production' &&
    ALLOWED_DEV_WEB_ORIGINS.has(origin)
  ) {
    return true;
  }
  return false;
}

export function buildPlaceClaimsResponseHeaders(
  request: NextRequest,
  methods: string
): {
  headers: Record<string, string>;
  origin: string | null;
  originAllowed: boolean;
} {
  const rawOrigin = request.headers.get('origin');
  const origin = rawOrigin ? sanitizePlacePhotoText(rawOrigin, 256) : null;
  const originAllowed = origin === null || isAllowedWebOrigin(origin);

  const headers: Record<string, string> = {
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  };

  if (origin !== null && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = methods;
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Rate-Moderation-Secret, X-Rate-Revalidate-Token';
  }

  return { headers, origin, originAllowed };
}

export function normalizeWebsiteHost(
  website: string | null | undefined
): string | null {
  if (typeof website !== 'string') return null;
  const trimmed = website.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return null;
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname
      .toLowerCase()
      .replace(/\.$/, '')
      .replace(/^www\./, '');
    if (!host || !HOSTNAME_RE.test(host)) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

export function normalizeBusinessEmail(
  raw: unknown
):
  | { readonly ok: true; readonly email: string; readonly domain: string }
  | { readonly ok: false; readonly code: string; readonly error: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_EMAIL',
      error: 'A valid business_email is required.',
    };
  }
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.length > 254 ||
    CONTROL_OR_SPACE_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    !EMAIL_RE.test(trimmed)
  ) {
    return {
      ok: false,
      code: 'INVALID_EMAIL',
      error: 'Please enter a valid business email address.',
    };
  }
  const atIndex = trimmed.lastIndexOf('@');
  const domain = trimmed.slice(atIndex + 1).replace(/^www\./, '');
  if (!domain || !HOSTNAME_RE.test(domain)) {
    return {
      ok: false,
      code: 'INVALID_EMAIL',
      error: 'Please enter a valid business email address.',
    };
  }
  return { ok: true, email: trimmed, domain };
}

export function doesEmailMatchWebsiteHost(
  emailDomain: string,
  websiteHost: string | null
): boolean {
  if (!websiteHost) return false;
  const cleanEmailDomain = emailDomain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  const cleanWebsiteHost = websiteHost
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!cleanEmailDomain || !cleanWebsiteHost) return false;
  return cleanEmailDomain === cleanWebsiteHost;
}

export function generateClaimVerificationToken(): {
  readonly token: string;
  readonly tokenHash: string;
} {
  const token = randomBytes(24).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return { token, tokenHash };
}

function normalizeDnsVerificationHost(
  host: string | null | undefined
): string | null {
  if (typeof host !== 'string') return null;
  const clean = host.trim().toLowerCase().replace(/\.$/, '');
  if (!clean || clean.length > 253) return null;
  if (isIP(clean) !== 0) return null;
  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    return null;
  }
  const labels = clean.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
  }
  if (!HOSTNAME_RE.test(clean)) return null;
  return clean;
}

async function resolveTxtRecordsWithTimeout(
  hostname: string,
  timeoutMs: number
): Promise<string[][]> {
  const resolver = testOverrides?.resolveTxt ?? dnsResolveTxt;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookupPromise = resolver(hostname);
  // Prevent unhandled rejections if the timeout wins before DNS settles.
  lookupPromise.catch(() => undefined);

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('DNS TXT lookup timed out'));
    }, timeoutMs);
  });

  try {
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function verifyPlaceClaimDnsTxt(
  host: string | null | undefined,
  expectedTokenHash: string | null | undefined
): Promise<boolean> {
  const cleanHost = normalizeDnsVerificationHost(host);
  if (!cleanHost) return false;
  if (
    typeof expectedTokenHash !== 'string' ||
    !SHA256_HEX_RE.test(expectedTokenHash.trim())
  ) {
    return false;
  }

  const expectedBuf = Buffer.from(
    expectedTokenHash.trim().toLowerCase(),
    'hex'
  );
  const candidates = [cleanHost, `_rate-verify.${cleanHost}`];

  for (const candidate of candidates) {
    let records: string[][];
    try {
      records = await resolveTxtRecordsWithTimeout(
        candidate,
        DNS_TXT_TIMEOUT_MS
      );
    } catch {
      continue;
    }
    if (!Array.isArray(records)) continue;
    for (const chunks of records) {
      if (!Array.isArray(chunks)) continue;
      const joined = chunks.join('').trim();
      const match = DNS_VERIFY_TOKEN_RE.exec(joined);
      if (!match?.[1]) continue;
      const candidateHash = createHash('sha256').update(match[1]).digest();
      if (
        candidateHash.length === expectedBuf.length &&
        timingSafeEqual(candidateHash, expectedBuf)
      ) {
        return true;
      }
    }
  }

  return false;
}

export type PlaceClaimPostgrestEnvelopeValidation<TData> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly count: number | null;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx: boolean;
    };

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function validatePlainRecordArray(
  raw: unknown
):
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false } {
  const arrCheck = safeCheckEnvelopeArray(raw);
  if (!arrCheck.ok || !arrCheck.isArray) {
    return { ok: false };
  }
  const arr = raw as readonly unknown[];
  let length: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false };
    }
    length = rawLen;
  } catch {
    return { ok: false };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(arr, key);
      entry = present ? arr[i] : undefined;
    } catch {
      return { ok: false };
    }
    if (!present || !isSafePlainRecord(entry)) {
      return { ok: false };
    }
    rows.push(entry);
  }
  return { ok: true, rows };
}

function safeReadOwnEnvelopeProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0') {
      return { ok: true, status: 0 };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

/**
 * Self-contained PostgREST envelope validator for place-claim queries.
 * Rejects non-plain envelopes and rows, unreadable/throwing getters, revoked
 * proxies, invalid or non-finite HTTP statuses, transport-failure `status: 0`
 * (even when `error` is null), HTTP `1xx` (`< 200`), HTTP `205`, HTTP `3xx`
 * (`300-399`), HTTP >= 500 (even when `error` is null), HTTP 204 empty-body
 * responses on read/returning queries (`expectArray !== null`), HTTP 429
 * rate-limit outages, non-null `error`, error-less non-2xx statuses, and
 * unexpected `data` shapes.
 *
 * @internal Exported for unit tests.
 */
export function validatePlaceClaimPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: true }
): PlaceClaimPostgrestEnvelopeValidation<unknown[]>;
export function validatePlaceClaimPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: false }
): PlaceClaimPostgrestEnvelopeValidation<Record<string, unknown> | null>;
export function validatePlaceClaimPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: null }
): PlaceClaimPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
>;
export function validatePlaceClaimPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: boolean | null }
): PlaceClaimPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;

  // Reject HTTP 5xx before inspecting error codes so a 5xx outage cannot be
  // misclassified downstream as a missing-schema error or empty result.
  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !isSchemaUnavailableError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // PostgREST / supabase-js returns `status: 0` on fetch/network failures.
  // Reject error-less `status: 0` and prevent `status: 0` envelopes from being
  // misclassified as missing-schema errors, while preserving genuine network
  // failure `error` payloads and `status: 0`.
  if (status === 0) {
    if (hasError && !isSchemaUnavailableError(rawError)) {
      return {
        ok: false,
        error: rawError,
        status: 0,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      error: new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 1xx informational statuses (100-199) on all queries so they
  // never pass as healthy 2xx or masquerade as missing-schema errors.
  if (status !== null && status < 200) {
    return {
      ok: false,
      error:
        hasError && !isSchemaUnavailableError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 204 on read/returning queries (`expectArray !== null`) because
  // gateway empty-body 204 outages must not masquerade as empty arrays or null
  // not-found results, while keeping 204 valid for error-less void writes
  // (`expectArray: null`).
  if (status === 204 && (options.expectArray !== null || hasError)) {
    return {
      ok: false,
      error:
        hasError && !isSchemaUnavailableError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 205 (Reset Content) on all queries so empty-body proxy
  // responses fail closed instead of masquerading as empty claim state.
  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !isSchemaUnavailableError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 3xx redirect/not-modified statuses (300-399) on all queries so
  // proxy redirects or cached 304 responses never pass as healthy data or
  // trigger schema_unavailable fallbacks.
  if (status !== null && status >= 300 && status < 400) {
    return {
      ok: false,
      error:
        hasError && !isSchemaUnavailableError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 429 rate-limit outages before schema-unavailable classification
  // while preserving genuine non-schema error payloads.
  if (status === 429) {
    if (hasError && !isSchemaUnavailableError(rawError)) {
      return {
        ok: false,
        error: rawError,
        status: 429,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      error: new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    return {
      ok: false,
      error: rawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  // Reject error-less 4xx responses (e.g. gateway 403/404) after preserving
  // real 4xx `error` payloads above so genuine schema-missing codes keep their
  // metadata while error-less 4xx never masquerades as healthy data.
  if (status !== null && status >= 400) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
  }

  if (!dataProp.present) {
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const rawCount = countProp.present ? countProp.value : null;
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? rawCount
      : null;

  if (options.expectArray === true) {
    const validatedRows = validatePlainRecordArray(dataProp.value);
    if (!validatedRows.ok) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: validatedRows.rows,
      count,
      status,
    };
  }

  if (dataProp.value === null) {
    return {
      ok: true,
      data: null,
      count,
      status,
    };
  }

  if (options.expectArray === null) {
    const arrayCheck = safeCheckEnvelopeArray(dataProp.value);
    if (!arrayCheck.ok) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (arrayCheck.isArray) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Expected array of plain records in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: validatedRows.rows,
        count,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      count,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected object or null data in PostgREST response envelope.'
      ),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    count,
    status,
  };
}

/**
 * @internal Exported for unit tests.
 */
export function isSchemaUnavailableEnvelopeFailure(
  envelope: Extract<
    PlaceClaimPostgrestEnvelopeValidation<unknown>,
    { readonly ok: false }
  >
): boolean {
  if (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    envelope.status === 0 ||
    envelope.status === 204 ||
    envelope.status === 205 ||
    envelope.status === 429 ||
    (envelope.status !== null &&
      (envelope.status < 200 ||
        (envelope.status >= 300 && envelope.status < 400) ||
        envelope.status >= 500))
  ) {
    return false;
  }
  return isSchemaUnavailableError(envelope.error);
}

/**
 * @internal Exported for unit tests.
 */
export function postgrestFailureStatus(
  envelope: Extract<
    PlaceClaimPostgrestEnvelopeValidation<unknown>,
    { readonly ok: false }
  >
): 500 | 503 {
  if (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    envelope.status === 0 ||
    envelope.status === 204 ||
    envelope.status === 205 ||
    envelope.status === 429 ||
    (envelope.status !== null &&
      (envelope.status < 200 ||
        (envelope.status >= 300 && envelope.status < 400) ||
        envelope.status >= 500))
  ) {
    return 503;
  }
  return 500;
}

export function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  try {
    if (Array.isArray(error)) return false;
    const rec = error as Record<string, unknown>;
    const rawCode = Object.hasOwn(rec, 'code') ? rec.code : undefined;
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (code === '23505') return true;
    const rawMessage = Object.hasOwn(rec, 'message') ? rec.message : undefined;
    const message =
      typeof rawMessage === 'string' ? rawMessage.toLowerCase() : '';
    return message.includes('duplicate key') || message.includes('unique');
  } catch {
    return false;
  }
}

export function toPlaceClaimApiItem(
  raw: Record<string, unknown>,
  options?: { includeClaimantUserId?: boolean }
): PlaceClaimApiItem | null {
  const id = typeof raw.id === 'string' ? raw.id : '';
  const itemId = typeof raw.item_id === 'string' ? raw.item_id : '';
  const businessEmail =
    typeof raw.business_email === 'string' && raw.business_email.trim()
      ? raw.business_email
      : null;
  const method = PLACE_CLAIM_VERIFICATION_METHODS.includes(
    raw.verification_method as PlaceClaimVerificationMethod
  )
    ? (raw.verification_method as PlaceClaimVerificationMethod)
    : null;
  const status = PLACE_CLAIM_STATUSES.includes(raw.status as PlaceClaimStatus)
    ? (raw.status as PlaceClaimStatus)
    : null;

  if (!id || !itemId || !method || !status) {
    return null;
  }

  const rawMeta = isPlainRecord(raw.metadata) ? raw.metadata : null;

  const claimantUserId =
    typeof raw.claimant_user_id === 'string' ? raw.claimant_user_id : undefined;

  return {
    id,
    item_id: itemId,
    merchant_id: typeof raw.merchant_id === 'string' ? raw.merchant_id : null,
    ...(options?.includeClaimantUserId && claimantUserId
      ? { claimant_user_id: claimantUserId }
      : {}),
    business_email: businessEmail,
    verification_method: method,
    status,
    verified_at: typeof raw.verified_at === 'string' ? raw.verified_at : null,
    revoked_at: typeof raw.revoked_at === 'string' ? raw.revoked_at : null,
    reviewed_by: typeof raw.reviewed_by === 'string' ? raw.reviewed_by : null,
    metadata: rawMeta,
    created_at:
      typeof raw.created_at === 'string'
        ? raw.created_at
        : new Date(0).toISOString(),
    updated_at:
      typeof raw.updated_at === 'string'
        ? raw.updated_at
        : new Date(0).toISOString(),
  };
}

export async function resolvePlaceClaimTarget(
  client: PlaceClaimsAdminClient,
  placeId: string
): Promise<
  | { readonly ok: true; readonly target: PlaceClaimTarget }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  try {
    const placeEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('place_details')
        .select('master_id, website')
        .eq('master_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!placeEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(placeEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Place details schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(placeEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not load place details',
      };
    }

    const placeRow = placeEnvelope.data;
    if (!placeRow) {
      return {
        ok: false,
        status: 404,
        code: 'PLACE_NOT_FOUND',
        error: 'Place not found',
      };
    }

    const masterEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('master_products')
        .select('item_id')
        .eq('id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!masterEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(masterEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Master products schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(masterEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not resolve place item linkage',
      };
    }

    const masterRow = masterEnvelope.data;
    const itemId =
      masterRow &&
      typeof masterRow.item_id === 'string' &&
      isValidUuid(masterRow.item_id)
        ? masterRow.item_id
        : null;

    if (!itemId) {
      return {
        ok: false,
        status: 409,
        code: 'PLACE_ITEM_UNLINKED',
        error: 'Place is not linked to a canonical item',
      };
    }

    const websiteHost = normalizeWebsiteHost(
      typeof placeRow.website === 'string' ? placeRow.website : null
    );

    return {
      ok: true,
      target: {
        placeId,
        itemId,
        websiteHost,
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Place details schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'QUERY_FAILED',
      error: 'Could not load place details',
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRateSchemaClient(
  client: unknown
): client is ReturnType<PlaceClaimsAdminClient['schema']> {
  return isPlainObject(client) && typeof client.from === 'function';
}

export interface GetPlaceClaimStatusOptions {
  readonly userRateClient?: AuthenticatedRateRequest['rateClient'] | null;
  readonly adminClient?: PlaceClaimsAdminClient | null;
}

export async function getPlaceClaimStatus(
  readClient: PlaceClaimsAdminClient,
  target: PlaceClaimTarget,
  viewerUserId: string | null,
  options?: GetPlaceClaimStatusOptions
): Promise<
  | { readonly ok: true; readonly data: PlaceClaimStatusPayload }
  | {
      readonly ok: false;
      readonly status: 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  try {
    let subscriptionVerified = false;
    try {
      const subEnvelope = validatePlaceClaimPostgrestEnvelope(
        await readClient
          .schema('rate')
          .from('business_subscriptions')
          .select('item_id, verified_badge, claim_id')
          .eq('item_id', target.itemId)
          .maybeSingle(),
        { expectArray: false }
      );

      if (!subEnvelope.ok) {
        if (!isSchemaUnavailableEnvelopeFailure(subEnvelope)) {
          const failureStatus = postgrestFailureStatus(subEnvelope);
          log.warn('failed to read business_subscriptions for place claim', {
            placeId: target.placeId,
            itemId: target.itemId,
            status: subEnvelope.status,
            error: serializeError(subEnvelope.error),
          });
          if (
            failureStatus === 503 ||
            (subEnvelope.status !== null && subEnvelope.status >= 500)
          ) {
            return {
              ok: false,
              status: failureStatus,
              code: 'QUERY_FAILED',
              error: 'Could not load claim status',
            };
          }
        }
      } else if (
        isPlainRecord(subEnvelope.data) &&
        subEnvelope.data.verified_badge === true &&
        typeof subEnvelope.data.claim_id === 'string' &&
        subEnvelope.data.claim_id.trim().length > 0
      ) {
        subscriptionVerified = true;
      }
    } catch (subErr) {
      log.warn('unexpected error reading business_subscriptions for claim', {
        placeId: target.placeId,
        itemId: target.itemId,
        error: serializeError(subErr),
      });
    }

    const adminClient =
      options && 'adminClient' in options
        ? (options.adminClient ?? null)
        : getPlaceClaimsAdminClient();

    let myClaim: PlaceClaimApiItem | null = null;
    let myClaimMatchesViewer = false;
    if (viewerUserId) {
      const rawUserRateClient: unknown = options?.userRateClient;
      if (isRateSchemaClient(rawUserRateClient)) {
        const myEnvelope = validatePlaceClaimPostgrestEnvelope(
          await rawUserRateClient
            .from('business_claims')
            .select(USER_SCOPED_CLAIM_SELECT_COLUMNS)
            .eq('item_id', target.itemId)
            .eq('claimant_user_id', viewerUserId)
            .order('created_at', { ascending: false })
            .limit(1),
          { expectArray: true }
        );

        if (!myEnvelope.ok) {
          if (isSchemaUnavailableEnvelopeFailure(myEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Business claims schema is not available yet',
            };
          }
          const failureStatus = postgrestFailureStatus(myEnvelope);
          log.warn('failed to load caller claim via user-scoped client', {
            placeId: target.placeId,
            itemId: target.itemId,
            status: myEnvelope.status,
            error: serializeError(myEnvelope.error),
          });
          if (
            failureStatus === 503 ||
            (myEnvelope.status !== null && myEnvelope.status >= 500)
          ) {
            return {
              ok: false,
              status: failureStatus,
              code: 'QUERY_FAILED',
              error: 'Could not load claim status',
            };
          }
        } else if (isPlainRecord(myEnvelope.data[0])) {
          const first = myEnvelope.data[0];
          myClaim = toPlaceClaimApiItem(first);
          myClaimMatchesViewer = first.claimant_user_id === viewerUserId;
        }
      } else if (adminClient) {
        try {
          const myEnvelope = validatePlaceClaimPostgrestEnvelope(
            await adminClient
              .schema('rate')
              .from('business_claims')
              .select(SAFE_CLAIM_SELECT_COLUMNS)
              .eq('item_id', target.itemId)
              .eq('claimant_user_id', viewerUserId)
              .order('created_at', { ascending: false })
              .limit(1),
            { expectArray: true }
          );

          if (!myEnvelope.ok) {
            if (
              isSchemaUnavailableEnvelopeFailure(myEnvelope) ||
              (postgrestFailureStatus(myEnvelope) !== 503 &&
                isLegacyApiKeyDisabledError(myEnvelope.error))
            ) {
              log.warn(
                'degrading admin fallback caller claim query due to unavailable key or schema',
                {
                  placeId: target.placeId,
                  itemId: target.itemId,
                  error: serializeError(myEnvelope.error),
                }
              );
            } else {
              const failureStatus = postgrestFailureStatus(myEnvelope);
              log.warn(
                'admin fallback caller claim query failed; continuing with null my_claim',
                {
                  placeId: target.placeId,
                  itemId: target.itemId,
                  status: myEnvelope.status,
                  error: serializeError(myEnvelope.error),
                }
              );
              if (
                failureStatus === 503 ||
                (myEnvelope.status !== null && myEnvelope.status >= 500)
              ) {
                return {
                  ok: false,
                  status: failureStatus,
                  code: 'QUERY_FAILED',
                  error: 'Could not load claim status',
                };
              }
            }
          } else if (isPlainRecord(myEnvelope.data[0])) {
            const first = myEnvelope.data[0];
            myClaim = toPlaceClaimApiItem(first);
            myClaimMatchesViewer = first.claimant_user_id === viewerUserId;
          }
        } catch (myErr) {
          log.warn(
            'unexpected error during admin fallback caller claim query',
            {
              placeId: target.placeId,
              itemId: target.itemId,
              error: serializeError(myErr),
            }
          );
        }
      }
    }

    let isVerifiedOwner = Boolean(
      myClaim &&
      myClaimMatchesViewer &&
      myClaim.status === 'verified' &&
      myClaim.revoked_at === null
    );
    let hasVerifiedOwner = subscriptionVerified || isVerifiedOwner;

    if (!hasVerifiedOwner && adminClient) {
      try {
        const verifiedEnvelope = validatePlaceClaimPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('business_claims')
            .select('id, claimant_user_id, revoked_at')
            .eq('item_id', target.itemId)
            .eq('status', 'verified')
            .is('revoked_at', null)
            .limit(1),
          { expectArray: true }
        );

        if (!verifiedEnvelope.ok) {
          if (
            isSchemaUnavailableEnvelopeFailure(verifiedEnvelope) ||
            (postgrestFailureStatus(verifiedEnvelope) !== 503 &&
              isLegacyApiKeyDisabledError(verifiedEnvelope.error))
          ) {
            log.warn(
              'degrading verified-owner check due to unavailable admin key or schema',
              {
                placeId: target.placeId,
                itemId: target.itemId,
                error: serializeError(verifiedEnvelope.error),
              }
            );
          } else {
            const failureStatus = postgrestFailureStatus(verifiedEnvelope);
            log.warn(
              'admin verified-owner check failed; falling back to least-privilege status',
              {
                placeId: target.placeId,
                itemId: target.itemId,
                status: verifiedEnvelope.status,
                error: serializeError(verifiedEnvelope.error),
              }
            );
            if (
              failureStatus === 503 ||
              (verifiedEnvelope.status !== null &&
                verifiedEnvelope.status >= 500)
            ) {
              return {
                ok: false,
                status: failureStatus,
                code: 'QUERY_FAILED',
                error: 'Could not load claim status',
              };
            }
          }
        } else {
          const activeVerifiedRows = verifiedEnvelope.data.filter(
            (row): row is Record<string, unknown> =>
              isPlainRecord(row) &&
              (row.revoked_at === null || row.revoked_at === undefined)
          );
          if (activeVerifiedRows.length > 0) {
            hasVerifiedOwner = true;
            if (
              viewerUserId &&
              !isVerifiedOwner &&
              activeVerifiedRows.some(
                (row) => row.claimant_user_id === viewerUserId
              )
            ) {
              isVerifiedOwner = true;
            }
          }
        }
      } catch (adminErr) {
        log.warn(
          'unexpected error during admin verified-owner check; falling back cleanly',
          {
            placeId: target.placeId,
            itemId: target.itemId,
            error: serializeError(adminErr),
          }
        );
      }
    }

    return {
      ok: true,
      data: {
        place_id: target.placeId,
        has_verified_owner: hasVerifiedOwner,
        is_verified_owner: isVerifiedOwner,
        website_host: target.websiteHost,
        my_claim: myClaim,
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'QUERY_FAILED',
      error: 'Could not load claim status',
    };
  }
}

export async function createPendingPlaceClaim(
  client: PlaceClaimsAdminClient,
  target: PlaceClaimTarget,
  userId: string,
  input: {
    readonly verificationMethod: PlaceClaimSubmissionMethod;
    readonly businessEmail: string;
    readonly emailDomain: string;
    readonly evidenceNote: string | null;
  }
): Promise<
  | {
      readonly ok: true;
      readonly claim: PlaceClaimApiItem;
      readonly dnsTxtRecord?: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 409 | 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  if (input.verificationMethod === 'domain_email') {
    if (!target.websiteHost) {
      return {
        ok: false,
        status: 400,
        code: 'PLACE_WEBSITE_MISSING',
        error:
          'This place does not have a website on file for domain email verification. Use manual documents instead.',
      };
    }
    if (!doesEmailMatchWebsiteHost(input.emailDomain, target.websiteHost)) {
      return {
        ok: false,
        status: 400,
        code: 'EMAIL_DOMAIN_MISMATCH',
        error: `Business email domain must match ${target.websiteHost}.`,
      };
    }
  }

  if (input.verificationMethod === 'dns_txt' && !target.websiteHost) {
    return {
      ok: false,
      status: 400,
      code: 'PLACE_WEBSITE_REQUIRED',
      error:
        'This place does not have a website on file for DNS TXT verification. Use manual documents instead.',
    };
  }

  try {
    const verifiedEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select('id')
        .eq('item_id', target.itemId)
        .eq('status', 'verified')
        .limit(1),
      { expectArray: true }
    );

    if (!verifiedEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(verifiedEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(verifiedEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not verify existing claim state',
      };
    }

    if (verifiedEnvelope.data.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_VERIFIED',
        error: 'This place already has a verified owner.',
      };
    }

    const pendingEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select('id')
        .eq('item_id', target.itemId)
        .eq('claimant_user_id', userId)
        .eq('status', 'pending')
        .limit(1),
      { expectArray: true }
    );

    if (!pendingEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(pendingEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(pendingEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not verify pending claims',
      };
    }

    if (pendingEnvelope.data.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'CLAIM_ALREADY_PENDING',
        error: 'You already have a pending ownership claim for this place.',
      };
    }

    const { token, tokenHash } = generateClaimVerificationToken();
    const metadata: Record<string, unknown> = {
      place_id: target.placeId,
      ...(target.websiteHost ? { website_host: target.websiteHost } : {}),
      ...(input.verificationMethod === 'dns_txt' && target.websiteHost
        ? { dns_txt_host: target.websiteHost }
        : {}),
      ...(input.evidenceNote ? { evidence_note: input.evidenceNote } : {}),
    };

    const insertEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .insert({
          item_id: target.itemId,
          claimant_user_id: userId,
          business_email: input.businessEmail,
          verification_method: input.verificationMethod,
          verification_token_hash: tokenHash,
          status: 'pending',
          metadata,
        })
        .select(SAFE_CLAIM_SELECT_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!insertEnvelope.ok) {
      const failureStatus = postgrestFailureStatus(insertEnvelope);
      if (
        failureStatus !== 503 &&
        isUniqueViolationError(insertEnvelope.error)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'CLAIM_CONFLICT',
          error: 'A conflicting ownership claim already exists for this place.',
        };
      }
      if (isSchemaUnavailableEnvelopeFailure(insertEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: failureStatus,
        code: failureStatus === 503 ? 'QUERY_FAILED' : 'DB_INSERT_FAILED',
        error: 'Could not submit ownership claim',
      };
    }

    const claim = insertEnvelope.data
      ? toPlaceClaimApiItem(insertEnvelope.data)
      : null;
    if (!claim) {
      return {
        ok: false,
        status: 500,
        code: 'DB_INSERT_FAILED',
        error: 'Could not serialize created claim',
      };
    }

    return {
      ok: true,
      claim,
      ...(input.verificationMethod === 'dns_txt'
        ? { dnsTxtRecord: `rate-verify=${token}` }
        : {}),
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'DB_INSERT_FAILED',
      error: 'Could not submit ownership claim',
    };
  }
}

export async function listAdminPlaceClaims(
  client: PlaceClaimsAdminClient,
  options: {
    readonly status: PlaceClaimStatus | null;
    readonly limit: number;
  }
): Promise<
  | { readonly ok: true; readonly claims: PlaceClaimApiItem[] }
  | {
      readonly ok: false;
      readonly status: 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  try {
    let query = client
      .schema('rate')
      .from('business_claims')
      .select(SAFE_CLAIM_SELECT_COLUMNS)
      .order('created_at', { ascending: true })
      .limit(options.limit);

    if (options.status) {
      query = query.eq('status', options.status);
    }

    const claimsEnvelope = validatePlaceClaimPostgrestEnvelope(await query, {
      expectArray: true,
    });
    if (!claimsEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(claimsEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(claimsEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not load business claims',
      };
    }

    const rawClaims: PlaceClaimApiItem[] = [];
    for (const raw of claimsEnvelope.data) {
      if (!isPlainRecord(raw)) continue;
      const item = toPlaceClaimApiItem(raw, {
        includeClaimantUserId: true,
      });
      if (item) {
        rawClaims.push(item);
      }
    }

    const placeSummaries = await batchLookupPlaceSummaries(
      client,
      'items',
      rawClaims.map((claim) => claim.item_id)
    );

    const claims: PlaceClaimApiItem[] = rawClaims.map((claim) => {
      const summary = placeSummaries.get(claim.item_id.trim().toLowerCase());
      return {
        ...claim,
        place_title: summary?.place_title ?? null,
        place_slug: summary?.place_slug ?? null,
      };
    });

    return { ok: true, claims };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'QUERY_FAILED',
      error: 'Could not load business claims',
    };
  }
}

export async function verifyOwnPendingDnsTxtClaim(
  client: PlaceClaimsAdminClient,
  input: {
    readonly placeId: string;
    readonly userId: string;
  }
): Promise<
  | { readonly ok: true; readonly claim: PlaceClaimApiItem }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  const targetResult = await resolvePlaceClaimTarget(client, input.placeId);
  if (!targetResult.ok) {
    return targetResult;
  }
  const { target } = targetResult;

  try {
    const pendingEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select(
          'id, item_id, merchant_id, status, verification_method, verification_token_hash, metadata'
        )
        .eq('item_id', target.itemId)
        .eq('claimant_user_id', input.userId)
        .eq('status', 'pending')
        .eq('verification_method', 'dns_txt')
        .order('created_at', { ascending: false })
        .limit(1),
      { expectArray: true }
    );

    if (!pendingEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(pendingEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(pendingEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not load pending DNS TXT claim',
      };
    }

    const pendingRow = isPlainRecord(pendingEnvelope.data[0])
      ? pendingEnvelope.data[0]
      : null;

    if (!pendingRow || typeof pendingRow.id !== 'string') {
      return {
        ok: false,
        status: 404,
        code: 'CLAIM_NOT_FOUND',
        error: 'No pending DNS TXT claim found for this place.',
      };
    }

    const pendingId = pendingRow.id;
    const verifiedEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select('id')
        .eq('item_id', target.itemId)
        .eq('status', 'verified')
        .neq('id', pendingId)
        .limit(1),
      { expectArray: true }
    );

    if (!verifiedEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(verifiedEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(verifiedEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not verify existing claim state',
      };
    }

    if (verifiedEnvelope.data.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_VERIFIED',
        error: 'Another verified owner claim already exists for this place.',
      };
    }

    const pendingMeta = isPlainRecord(pendingRow.metadata)
      ? pendingRow.metadata
      : {};

    const dnsHost =
      typeof pendingMeta.dns_txt_host === 'string'
        ? normalizeWebsiteHost(pendingMeta.dns_txt_host)
        : target.websiteHost;

    const tokenHash =
      typeof pendingRow.verification_token_hash === 'string'
        ? pendingRow.verification_token_hash
        : null;

    const dnsVerified = await verifyPlaceClaimDnsTxt(dnsHost, tokenHash);
    if (!dnsVerified) {
      return {
        ok: false,
        status: 409,
        code: 'DNS_TXT_NOT_VERIFIED',
        error:
          'DNS TXT verification record was not found yet. Confirm the TXT record is published and try again.',
      };
    }

    const existingMerchantId =
      typeof pendingRow.merchant_id === 'string' &&
      isValidUuid(pendingRow.merchant_id.trim())
        ? pendingRow.merchant_id.trim()
        : null;
    let resolvedMerchantId: string | null = null;
    if (!existingMerchantId) {
      const merchantLookup = await resolveUniqueMerchantIdByItemId(
        client,
        target.itemId,
        pendingId
      );
      if (!merchantLookup.ok) {
        return merchantLookup;
      }
      resolvedMerchantId = merchantLookup.merchantId;
    }

    const nowIso = new Date().toISOString();
    const nextMetadata: Record<string, unknown> = {
      ...pendingMeta,
      dns_txt_verified_at: nowIso,
    };

    const updateFields: Record<string, unknown> = {
      status: 'verified',
      verified_at: nowIso,
      revoked_at: null,
      reviewed_by: 'dns_txt_auto',
      metadata: nextMetadata,
      updated_at: nowIso,
      ...(!existingMerchantId && resolvedMerchantId
        ? { merchant_id: resolvedMerchantId }
        : {}),
    };

    const updateEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .update(updateFields)
        .eq('id', pendingId)
        .eq('status', 'pending')
        .select(SAFE_CLAIM_SELECT_COLUMNS)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      const failureStatus = postgrestFailureStatus(updateEnvelope);
      if (
        failureStatus !== 503 &&
        isUniqueViolationError(updateEnvelope.error)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'ALREADY_VERIFIED',
          error: 'Another verified owner claim already exists for this place.',
        };
      }
      if (isSchemaUnavailableEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: failureStatus,
        code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
        error: 'Could not verify business claim',
      };
    }

    const updated = updateEnvelope.data;
    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: 'CLAIM_STATE_CONFLICT',
        error:
          'Business claim status changed concurrently. Refresh and try again.',
      };
    }

    const claim = toPlaceClaimApiItem(updated);
    if (!claim) {
      return {
        ok: false,
        status: 500,
        code: 'UPDATE_FAILED',
        error: 'Could not serialize verified claim',
      };
    }

    invalidateMerchantBusinessClaimCache([
      existingMerchantId,
      claim.merchant_id,
    ]);

    return { ok: true, claim };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'UPDATE_FAILED',
      error: 'Could not verify business claim',
    };
  }
}

export async function reviewAdminPlaceClaim(
  client: PlaceClaimsAdminClient,
  input: {
    readonly claimId: string;
    readonly status: PlaceClaimReviewStatus;
    readonly reviewedBy: string | null;
    readonly note: string | null;
  }
): Promise<
  | { readonly ok: true; readonly claim: PlaceClaimApiItem }
  | {
      readonly ok: false;
      readonly status: 400 | 404 | 409 | 500 | 503;
      readonly code: string;
      readonly error: string;
    }
> {
  if (!isValidUuid(input.claimId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CLAIM_ID',
      error: 'Invalid claim_id',
    };
  }

  try {
    const fetchEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .select(
          'id, item_id, merchant_id, status, verification_method, verification_token_hash, metadata'
        )
        .eq('id', input.claimId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!fetchEnvelope.ok) {
      if (isSchemaUnavailableEnvelopeFailure(fetchEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(fetchEnvelope),
        code: 'QUERY_FAILED',
        error: 'Could not load business claim',
      };
    }

    const existing = fetchEnvelope.data;
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: 'CLAIM_NOT_FOUND',
        error: 'Business claim not found',
      };
    }

    const existingRecord = existing;
    const existingStatus = PLACE_CLAIM_STATUSES.includes(
      existingRecord.status as PlaceClaimStatus
    )
      ? (existingRecord.status as PlaceClaimStatus)
      : null;

    if (
      !existingStatus ||
      !ALLOWED_CLAIM_TRANSITIONS[existingStatus].has(input.status)
    ) {
      return {
        ok: false,
        status: 409,
        code: 'INVALID_STATE_TRANSITION',
        error: `Cannot transition business claim from "${String(existingRecord.status)}" to "${input.status}".`,
      };
    }

    const existingId =
      typeof existingRecord.id === 'string' ? existingRecord.id : input.claimId;
    const existingItemId =
      typeof existingRecord.item_id === 'string' ? existingRecord.item_id : '';
    const existingMerchantId =
      typeof existingRecord.merchant_id === 'string' &&
      isValidUuid(existingRecord.merchant_id.trim())
        ? existingRecord.merchant_id.trim()
        : null;
    let resolvedMerchantId: string | null = null;

    const nowIso = new Date().toISOString();
    const existingMeta = isPlainRecord(existingRecord.metadata)
      ? existingRecord.metadata
      : {};

    const nextMetadata: Record<string, unknown> = {
      ...existingMeta,
      ...(input.note ? { review_note: input.note } : {}),
    };

    if (input.status === 'verified') {
      const conflictEnvelope = validatePlaceClaimPostgrestEnvelope(
        await client
          .schema('rate')
          .from('business_claims')
          .select('id')
          .eq('item_id', existingItemId)
          .eq('status', 'verified')
          .neq('id', existingId)
          .limit(1),
        { expectArray: true }
      );

      if (!conflictEnvelope.ok) {
        if (isSchemaUnavailableEnvelopeFailure(conflictEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business claims schema is not available yet',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(conflictEnvelope),
          code: 'QUERY_FAILED',
          error: 'Could not verify existing claim state',
        };
      }

      if (conflictEnvelope.data.length > 0) {
        return {
          ok: false,
          status: 409,
          code: 'ALREADY_VERIFIED',
          error: 'Another verified owner claim already exists for this place.',
        };
      }

      if (existingRecord.verification_method === 'dns_txt') {
        const alreadyVerifiedAt =
          typeof existingMeta.dns_txt_verified_at === 'string' &&
          existingMeta.dns_txt_verified_at.length > 0;

        if (!alreadyVerifiedAt) {
          let dnsHost: string | null =
            typeof existingMeta.dns_txt_host === 'string'
              ? normalizeWebsiteHost(existingMeta.dns_txt_host)
              : typeof existingMeta.website_host === 'string'
                ? normalizeWebsiteHost(existingMeta.website_host)
                : null;

          if (
            !dnsHost &&
            typeof existingMeta.place_id === 'string' &&
            isValidUuid(existingMeta.place_id)
          ) {
            const placeEnvelope = validatePlaceClaimPostgrestEnvelope(
              await client
                .schema('rate')
                .from('place_details')
                .select('website')
                .eq('master_id', existingMeta.place_id)
                .maybeSingle(),
              { expectArray: false }
            );
            if (!placeEnvelope.ok) {
              if (isSchemaUnavailableEnvelopeFailure(placeEnvelope)) {
                return {
                  ok: false,
                  status: 503,
                  code: 'schema_unavailable',
                  error: 'Place details schema is not available yet',
                };
              }
              return {
                ok: false,
                status: postgrestFailureStatus(placeEnvelope),
                code: 'QUERY_FAILED',
                error: 'Could not load place details',
              };
            }
            if (
              placeEnvelope.data &&
              typeof placeEnvelope.data.website === 'string'
            ) {
              dnsHost = normalizeWebsiteHost(placeEnvelope.data.website);
            }
          }

          const tokenHash =
            typeof existingRecord.verification_token_hash === 'string'
              ? existingRecord.verification_token_hash
              : null;

          const dnsVerified = await verifyPlaceClaimDnsTxt(dnsHost, tokenHash);
          if (!dnsVerified) {
            return {
              ok: false,
              status: 409,
              code: 'DNS_TXT_NOT_VERIFIED',
              error:
                'Required DNS TXT verification record was not found for this domain.',
            };
          }
          nextMetadata.dns_txt_verified_at = nowIso;
        }
      }

      if (!existingMerchantId) {
        const merchantLookup = await resolveUniqueMerchantIdByItemId(
          client,
          existingItemId,
          existingId
        );
        if (!merchantLookup.ok) {
          return merchantLookup;
        }
        resolvedMerchantId = merchantLookup.merchantId;
      }
    }

    const updateFields: Record<string, unknown> = {
      status: input.status,
      reviewed_by: input.reviewedBy ?? 'admin',
      metadata: nextMetadata,
      updated_at: nowIso,
      ...(input.status === 'verified'
        ? { verified_at: nowIso, revoked_at: null }
        : {}),
      ...(input.status === 'verified' &&
      !existingMerchantId &&
      resolvedMerchantId
        ? { merchant_id: resolvedMerchantId }
        : {}),
      ...(input.status === 'revoked' ? { revoked_at: nowIso } : {}),
    };

    const updateEnvelope = validatePlaceClaimPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_claims')
        .update(updateFields)
        .eq('id', input.claimId)
        .eq('status', existingStatus)
        .select(SAFE_CLAIM_SELECT_COLUMNS)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      const failureStatus = postgrestFailureStatus(updateEnvelope);
      if (
        failureStatus !== 503 &&
        isUniqueViolationError(updateEnvelope.error)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'ALREADY_VERIFIED',
          error: 'Another verified owner claim already exists for this place.',
        };
      }
      if (isSchemaUnavailableEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business claims schema is not available yet',
        };
      }
      return {
        ok: false,
        status: failureStatus,
        code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
        error: 'Could not update business claim',
      };
    }

    const updated = updateEnvelope.data;
    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: 'CLAIM_STATE_CONFLICT',
        error:
          'Business claim status changed concurrently. Refresh and try again.',
      };
    }

    const claim = toPlaceClaimApiItem(updated, {
      includeClaimantUserId: true,
    });

    if (!claim) {
      return {
        ok: false,
        status: 500,
        code: 'UPDATE_FAILED',
        error: 'Could not serialize updated claim',
      };
    }

    if (input.status === 'verified' || input.status === 'revoked') {
      invalidateMerchantBusinessClaimCache([
        existingMerchantId,
        claim.merchant_id,
      ]);
    }

    return { ok: true, claim };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business claims schema is not available yet',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'UPDATE_FAILED',
      error: 'Could not update business claim',
    };
  }
}
