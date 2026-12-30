import { NextResponse } from 'next/server';
import { isSafeUnsubscribeWebhookUrl } from '@/lib/alert-unsubscribe-webhook';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from '@/server/rate/request-auth';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger } from '@/lib/logger';
import {
  DEFAULT_ONBOARDING_EMAIL_FROM,
  DEFAULT_ONBOARDING_EMAIL_REPLY_TO,
  parseEmailAddress,
  sendBrevoOnboardingEmail,
  type BrevoSendInput,
  type BrevoSendOptions,
  type BrevoSendOutcome,
} from './brevo-client';
import {
  normalizeEmailUnsubscribeSecret,
  signEmailUnsubscribeToken,
} from './email-unsubscribe-token';
import {
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
} from './email-unsubscribe-handler';
import {
  normalizeOnboardingEmailLocale,
  renderOnboardingEmail,
  sanitizeEmailDisplayName,
  type OnboardingEmailLocale,
} from './onboarding-template';

const log = createLogger('api.onboarding.welcome');

export const ONBOARDING_WELCOME_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store',
};

const MAX_WELCOME_BODY_BYTES = 4_096;
const BODY_READ_TIMEOUT_MS = 5_000;
const MAX_HTTP_STATUS_STRING_LENGTH = 16;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const HTTP_STATUS_STRING_RE = /^ *[1-5]\d{2} *$/;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

const MISSING_SCHEMA_ERROR_CODES: ReadonlySet<string> = new Set([
  'PGRST202',
  'PGRST205',
  '42883',
  '42P01',
]);

const VALID_CLAIM_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'sending',
  'sent',
  'failed',
  'unknown',
  'skipped',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const ONBOARDING_WELCOME_RATE_LIMIT = 20;
export const ONBOARDING_WELCOME_WINDOW_SECONDS = 60;

export const onboardingWelcomeRateLimiter = new BoundedSlidingWindowRateLimiter(
  {
    windowMs: ONBOARDING_WELCOME_WINDOW_SECONDS * 1_000,
    maxRequests: ONBOARDING_WELCOME_RATE_LIMIT,
    maxBuckets: 5_000,
  }
);

export interface OnboardingEmailClaimRow {
  claimed?: boolean;
  claim_nonce?: string | null;
  status?: string | null;
}

export interface OnboardingEmailRpcError {
  code?: string | null;
  message?: string | null;
  status?: number | null;
}

export interface OnboardingEmailRpcResult<T = unknown> {
  data: T | null;
  error: OnboardingEmailRpcError | null;
  status?: number | null;
}

/**
 * Explicit local TypeScript interface for `rate.claim_onboarding_email` and
 * `rate.complete_onboarding_email` so `apps/web` has zero compile-time
 * dependency on `packages/shared-data/src/database.types.ts`.
 */
export interface OnboardingEmailRpcClient {
  rpc(
    fn: 'claim_onboarding_email',
    args: { p_locale: OnboardingEmailLocale }
  ): PromiseLike<
    OnboardingEmailRpcResult<
      OnboardingEmailClaimRow | OnboardingEmailClaimRow[]
    >
  >;
  rpc(
    fn: 'complete_onboarding_email',
    args: {
      p_claim_nonce: string;
      p_status: 'sent' | 'failed' | 'unknown';
      p_provider_message_id: string | null;
      p_last_error_code: string | null;
    }
  ): PromiseLike<OnboardingEmailRpcResult<unknown>>;
}

export interface OnboardingWelcomeDeps {
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
  sendEmail?: (
    input: BrevoSendInput,
    options?: BrevoSendOptions
  ) => Promise<BrevoSendOutcome>;
  rateLimiter?: Pick<BoundedSlidingWindowRateLimiter, 'allow'>;
  dnsLookup?: WebhookDnsLookupAllFn;
  env?: Record<string, string | undefined>;
  nowSec?: () => number;
}

function jsonPrivateNoStore(
  status: number,
  body: Record<string, unknown>
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: ONBOARDING_WELCOME_HEADERS,
  });
}

function readEnvString(
  envSource: Record<string, string | undefined>,
  key: string
): string {
  const raw = Object.hasOwn(envSource, key) ? envSource[key] : undefined;
  if (typeof raw !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(raw) || /\p{Cc}/u.test(raw)) return '';
  return raw.trim();
}

export type ParsedEnvelopeHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

type OwnPropReadResult =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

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

function tryReadOwnProperty(record: unknown, key: string): OwnPropReadResult {
  if (record === null || typeof record !== 'object' || UNSAFE_KEYS.has(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? (record as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function ensurePrivateNoStoreResponse(response: NextResponse): NextResponse {
  try {
    if (response.headers.get('cache-control') === 'private, no-store') {
      return response;
    }
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch {
    const headers = new Headers();
    try {
      response.headers.forEach((value, key) => {
        headers.set(key, value);
      });
    } catch {
      // Ignore unreadable source headers and fall back to Cache-Control only.
    }
    headers.set('Cache-Control', 'private, no-store');
    let rawStatus = 401;
    try {
      if (
        typeof response.status === 'number' &&
        Number.isInteger(response.status) &&
        response.status >= 200 &&
        response.status <= 599
      ) {
        rawStatus = response.status;
      }
    } catch {
      rawStatus = 401;
    }
    const isNullBodyStatus =
      rawStatus === 204 || rawStatus === 205 || rawStatus === 304;
    let responseBody: BodyInit | null = null;
    if (!isNullBodyStatus) {
      try {
        responseBody = response.body;
      } catch {
        responseBody = null;
      }
    }
    return new NextResponse(responseBody, {
      status: rawStatus,
      headers,
    });
  }
}

function normalizeRpcErrorCode(error: unknown): string {
  if (!isSafePlainRecord(error) && !safeIsError(error)) return '';
  const codeProp = tryReadOwnProperty(error, 'code');
  if (!codeProp.ok || !codeProp.present) return '';
  const raw = codeProp.value;
  if (
    typeof raw !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return '';
  }
  return raw.trim().toUpperCase().slice(0, 64);
}

function parseHttpStatusValue(raw: unknown): ParsedEnvelopeHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw > 599
    ) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_HTTP_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (HTTP_STATUS_STRING_RE.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

/**
 * Parses an HTTP `status` field from a PostgREST envelope or error object.
 * Accepts omitted/`undefined` status and integer HTTP statuses `100..599`
 * (including clean 3-digit ASCII strings); rejects `-0`, `0`, floats,
 * out-of-range numbers, control chars, lone surrogates, `null`, and throwing
 * `status` getters.
 *
 * @internal Exported for unit tests.
 */
export function readResponseHttpStatus(
  value: unknown
): ParsedEnvelopeHttpStatus {
  if (value === undefined || value === null) {
    return { ok: true, status: undefined };
  }
  if (typeof value !== 'object' || safeIsArray(value)) {
    return { ok: false };
  }
  const statusProp = tryReadOwnProperty(value, 'status');
  if (!statusProp.ok) {
    return { ok: false };
  }
  if (!statusProp.present) {
    if (safeIsError(value)) {
      try {
        let proto: unknown = Object.getPrototypeOf(value);
        let depth = 0;
        while (
          proto !== null &&
          typeof proto === 'object' &&
          proto !== Error.prototype &&
          proto !== Object.prototype &&
          depth < 8
        ) {
          if (Object.hasOwn(proto, 'status')) {
            return parseHttpStatusValue(
              (value as unknown as Record<string, unknown>).status
            );
          }
          proto = Object.getPrototypeOf(proto);
          depth += 1;
        }
      } catch {
        return { ok: false };
      }
    }
    return { ok: true, status: undefined };
  }
  return parseHttpStatusValue(statusProp.value);
}

function isHealthyPostgrestSuccessStatus(status: number | undefined): boolean {
  return (
    status === undefined ||
    (status >= 200 && status < 300 && status !== 204 && status !== 205)
  );
}

function isAllowedMissingSchemaHttpStatus(
  parsed: ParsedEnvelopeHttpStatus
): boolean {
  if (!parsed.ok) return false;
  return (
    parsed.status === undefined ||
    parsed.status === 400 ||
    parsed.status === 404
  );
}

/**
 * Restricts fail-open missing-schema RPC classification to `PGRST202`,
 * `PGRST205`, `42883`, and `42P01` paired exclusively with HTTP status
 * `undefined`, `400`, or `404` on both the envelope and error object.
 *
 * @internal Exported for unit tests.
 */
export function isMissingSchemaError(
  code: string,
  error?: unknown,
  responseStatus?: ParsedEnvelopeHttpStatus | number
): boolean {
  if (!code || !MISSING_SCHEMA_ERROR_CODES.has(code)) {
    return false;
  }
  if (responseStatus !== undefined) {
    const parsedResStatus: ParsedEnvelopeHttpStatus =
      typeof responseStatus === 'number'
        ? parseHttpStatusValue(responseStatus)
        : responseStatus;
    if (!isAllowedMissingSchemaHttpStatus(parsedResStatus)) {
      return false;
    }
  }
  if (error !== undefined) {
    if (!isSafePlainRecord(error) && !safeIsError(error)) {
      return false;
    }
    const parsedErrorStatus = readResponseHttpStatus(error);
    if (!isAllowedMissingSchemaHttpStatus(parsedErrorStatus)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses and validates the `claim_onboarding_email` RPC payload.
 * Requires either a single plain-record row or a 1-element dense `Array`
 * containing a plain-record row, strict boolean `claimed`, safe property reads
 * (rejecting throwing getters), and a valid UUID `claim_nonce` whenever
 * `claimed === true` (or whenever a non-nullish `claim_nonce` is present).
 *
 * @internal Exported for unit tests.
 */
export function parseClaimRow(data: unknown): OnboardingEmailClaimRow | null {
  let row: unknown = data;
  if (safeIsArray(data)) {
    let len: number;
    try {
      if (
        Object.getPrototypeOf(data) !== Array.prototype ||
        Object.hasOwn(data, '__proto__')
      ) {
        return null;
      }
      len = data.length;
    } catch {
      return null;
    }
    if (len !== 1) {
      return null;
    }
    const firstProp = tryReadOwnProperty(data, '0');
    if (!firstProp.ok || !firstProp.present) {
      return null;
    }
    row = firstProp.value;
  }

  if (!isSafePlainRecord(row)) {
    return null;
  }

  const claimedProp = tryReadOwnProperty(row, 'claimed');
  if (
    !claimedProp.ok ||
    !claimedProp.present ||
    typeof claimedProp.value !== 'boolean'
  ) {
    return null;
  }
  const claimed = claimedProp.value;

  const nonceProp = tryReadOwnProperty(row, 'claim_nonce');
  if (!nonceProp.ok) {
    return null;
  }
  let claim_nonce: string | null = null;
  if (
    nonceProp.present &&
    nonceProp.value !== null &&
    nonceProp.value !== undefined
  ) {
    if (
      typeof nonceProp.value !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(nonceProp.value) ||
      HAS_LONE_SURROGATE_RE.test(nonceProp.value)
    ) {
      return null;
    }
    const trimmedNonce = nonceProp.value.trim();
    if (!UUID_RE.test(trimmedNonce)) {
      return null;
    }
    claim_nonce = trimmedNonce.toLowerCase();
  }

  if (claimed && !claim_nonce) {
    return null;
  }

  const statusProp = tryReadOwnProperty(row, 'status');
  if (!statusProp.ok) {
    return null;
  }
  let status: string | null = null;
  if (
    statusProp.present &&
    typeof statusProp.value === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(statusProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(statusProp.value)
  ) {
    const trimmedStatus = statusProp.value.trim();
    if (VALID_CLAIM_STATUSES.has(trimmedStatus)) {
      status = trimmedStatus;
    }
  }

  return { claimed, claim_nonce, status };
}

function extractCookieLocale(request: Request): string | null {
  try {
    const cookieHeader = request.headers.get('cookie');
    if (!cookieHeader || cookieHeader.length > 16_384) return null;
    const match = /(?:^|;\s*)NEXT_LOCALE=([^;\s]{1,16})/i.exec(cookieHeader);
    return match ? match[1]! : null;
  } catch {
    return null;
  }
}

async function readRequestedLocale(
  request: Request
): Promise<
  { ok: true; locale: OnboardingEmailLocale } | { ok: false; tooLarge: true }
> {
  const fallback = normalizeOnboardingEmailLocale(extractCookieLocale(request));

  let rawLength: string | null = null;
  try {
    rawLength = request.headers.get('content-length');
  } catch {
    rawLength = null;
  }
  if (rawLength !== null && rawLength.trim() !== '') {
    const trimmed = rawLength.trim();
    if (DIGITS_ONLY_RE.test(trimmed)) {
      const declared = Number.parseInt(trimmed, 10);
      if (declared > MAX_WELCOME_BODY_BYTES) {
        return { ok: false, tooLarge: true };
      }
    }
  }

  if (!request.body) {
    return { ok: true, locale: fallback };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return { ok: true, locale: fallback };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ done: true; value: undefined }>(
    (resolve) => {
      timerId = setTimeout(() => {
        timedOut = true;
        resolve({ done: true, value: undefined });
        cancelStreamReaderBestEffort(reader);
      }, BODY_READ_TIMEOUT_MS);
    }
  );

  try {
    for (;;) {
      const readPromise = Promise.resolve(reader.read());
      void readPromise.catch(() => {});
      const step: unknown = await Promise.race([readPromise, timeoutPromise]);
      if (timedOut) {
        return { ok: true, locale: fallback };
      }
      if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        cancelStreamReaderBestEffort(reader);
        return { ok: true, locale: fallback };
      }
      const { done, value } = step as { done?: unknown; value?: unknown };
      if (done === true) break;
      if (!(value instanceof Uint8Array)) {
        cancelStreamReaderBestEffort(reader);
        return { ok: true, locale: fallback };
      }
      const chunkLen = value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        cancelStreamReaderBestEffort(reader);
        return { ok: true, locale: fallback };
      }
      size += chunkLen;
      if (size > MAX_WELCOME_BODY_BYTES) {
        cancelStreamReaderBestEffort(reader);
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    if (!timedOut) {
      cancelStreamReaderBestEffort(reader);
    }
    return { ok: true, locale: fallback };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
    releaseStreamReaderLockBestEffort(reader);
  }

  if (size === 0) {
    return { ok: true, locale: fallback };
  }

  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = UTF8_FATAL_DECODER.decode(combined);
    const parsed: unknown = JSON.parse(text, (key, value) =>
      UNSAFE_KEYS.has(key) ? undefined : value
    );
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.hasOwn(parsed, 'locale')
    ) {
      const rawLocale = (parsed as Record<string, unknown>).locale;
      if (typeof rawLocale === 'string' && rawLocale.trim().length > 0) {
        return { ok: true, locale: normalizeOnboardingEmailLocale(rawLocale) };
      }
    }
  } catch {
    // Ignore malformed optional body and fall back to cookie / default locale.
  }

  return { ok: true, locale: fallback };
}

function extractUserDisplayName(
  user: AuthenticatedRateRequest['user']
): string | null {
  const meta = user?.user_metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const rec = meta as Record<string, unknown>;
  const candidate =
    (Object.hasOwn(rec, 'full_name') ? rec.full_name : undefined) ??
    (Object.hasOwn(rec, 'name') ? rec.name : undefined) ??
    (Object.hasOwn(rec, 'display_name') ? rec.display_name : undefined);
  return sanitizeEmailDisplayName(candidate);
}

function hasConfirmedEmail(user: AuthenticatedRateRequest['user']): boolean {
  if (!user || typeof user !== 'object') return false;
  const raw = (user as { email_confirmed_at?: unknown }).email_confirmed_at;
  return typeof raw === 'string' && raw.trim().length > 0;
}

export async function handleOnboardingWelcomePost(
  request: Request,
  deps?: OnboardingWelcomeDeps
): Promise<NextResponse> {
  const limiter = deps?.rateLimiter ?? onboardingWelcomeRateLimiter;
  const clientKey = extractClientRateLimitKey(request.headers);
  if (!limiter.allow(clientKey)) {
    return rateLimitExceededResponse(
      'Rate limit exceeded for onboarding email trigger.',
      ONBOARDING_WELCOME_HEADERS,
      ONBOARDING_WELCOME_WINDOW_SECONDS,
      {
        limit: ONBOARDING_WELCOME_RATE_LIMIT,
        windowSeconds: ONBOARDING_WELCOME_WINDOW_SECONDS,
      }
    );
  }

  const authenticate = deps?.authenticate ?? authenticateRateRequest;
  const auth = await authenticate(
    request,
    'send onboarding welcome email',
    ONBOARDING_WELCOME_HEADERS
  );
  if (!auth.ok) {
    return ensurePrivateNoStoreResponse(auth.response);
  }

  const envSource = deps?.env ?? process.env;
  const enabled =
    readEnvString(envSource, 'RATE_ONBOARDING_EMAIL_ENABLED').toLowerCase() ===
    'true';
  if (!enabled) {
    return jsonPrivateNoStore(200, {
      ok: true,
      status: 'skipped',
      reason: 'disabled',
    });
  }

  const apiKey = readEnvString(envSource, 'BREVO_API_KEY');
  const unsubSecret = normalizeEmailUnsubscribeSecret(
    Object.hasOwn(envSource, 'RATE_EMAIL_UNSUBSCRIBE_SECRET')
      ? envSource.RATE_EMAIL_UNSUBSCRIBE_SECRET
      : undefined
  );
  const unsubscribeWebhookUrl = readEnvString(
    envSource,
    'RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL'
  );
  const publicOrigin = normalizeOpenApiServerOrigin(
    readEnvString(envSource, 'APP_PUBLIC_URL') || 'https://rate.vn'
  );
  const fromAddress =
    readEnvString(envSource, 'RATE_ONBOARDING_EMAIL_FROM') ||
    DEFAULT_ONBOARDING_EMAIL_FROM;
  const replyToAddress =
    readEnvString(envSource, 'RATE_ONBOARDING_EMAIL_REPLY_TO') ||
    DEFAULT_ONBOARDING_EMAIL_REPLY_TO;
  if (
    !apiKey ||
    !unsubSecret ||
    !isSafeUnsubscribeWebhookUrl(unsubscribeWebhookUrl) ||
    !publicOrigin.startsWith('https://') ||
    !parseEmailAddress(fromAddress) ||
    !parseEmailAddress(replyToAddress)
  ) {
    return jsonPrivateNoStore(200, {
      ok: true,
      status: 'skipped',
      reason: 'unconfigured',
    });
  }

  const recipientEmail =
    typeof auth.email === 'string' ? auth.email.trim().toLowerCase() : '';
  if (!recipientEmail || !hasConfirmedEmail(auth.user)) {
    return jsonPrivateNoStore(200, {
      ok: true,
      status: 'skipped',
      reason: 'email_unconfirmed',
    });
  }

  const webhookDns = await validatePublicWebhookUrl(
    unsubscribeWebhookUrl,
    deps?.dnsLookup ? { lookup: deps.dnsLookup } : undefined
  );
  if (!webhookDns.ok) {
    log.warn(
      'Onboarding unsubscribe webhook URL failed pre-send DNS/IP check',
      {
        reason: webhookDns.reason,
      }
    );
    return jsonPrivateNoStore(200, {
      ok: true,
      status: 'skipped',
      reason: 'unconfigured',
    });
  }

  const localeResult = await readRequestedLocale(request);
  if (!localeResult.ok) {
    return payloadTooLargeResponse(ONBOARDING_WELCOME_HEADERS);
  }
  const locale = localeResult.locale;

  const rpcClient = auth.rateClient as unknown as OnboardingEmailRpcClient;
  let claimRes: OnboardingEmailRpcResult<
    OnboardingEmailClaimRow | OnboardingEmailClaimRow[]
  >;
  try {
    claimRes = await rpcClient.rpc('claim_onboarding_email', {
      p_locale: locale,
    });
  } catch (err: unknown) {
    const code = normalizeRpcErrorCode(err);
    if (isMissingSchemaError(code, err)) {
      log.warn('Onboarding claim RPC unavailable (fail-open)', {
        code,
        locale,
      });
      return jsonPrivateNoStore(200, {
        ok: true,
        status: 'skipped',
        reason: 'rpc_unavailable',
      });
    }
    log.warn('Onboarding claim RPC threw (fail-open)', {
      code: code || 'RPC_THREW',
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  if (!isSafePlainRecord(claimRes)) {
    log.warn('Onboarding claim RPC returned malformed response (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const statusProp = tryReadOwnProperty(claimRes, 'status');
  const errorProp = tryReadOwnProperty(claimRes, 'error');
  const dataProp = tryReadOwnProperty(claimRes, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    log.warn('Onboarding claim RPC envelope property read threw (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const hasError =
    errorProp.present &&
    errorProp.value !== null &&
    errorProp.value !== undefined;
  if (!dataProp.present && !hasError) {
    log.warn('Onboarding claim RPC returned empty envelope (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const parsedStatus: ParsedEnvelopeHttpStatus = statusProp.present
    ? parseHttpStatusValue(statusProp.value)
    : { ok: true, status: undefined };

  if (hasError) {
    const claimError = errorProp.value;
    const code = normalizeRpcErrorCode(claimError);
    if (isMissingSchemaError(code, claimError, parsedStatus)) {
      log.warn('Onboarding claim RPC unavailable (fail-open)', {
        code,
        locale,
      });
      return jsonPrivateNoStore(200, {
        ok: true,
        status: 'skipped',
        reason: 'rpc_unavailable',
      });
    }
    log.warn('Onboarding claim RPC returned error (fail-open)', {
      code: code || 'RPC_ERROR',
      ...(parsedStatus.ok && parsedStatus.status !== undefined
        ? { status: parsedStatus.status }
        : {}),
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  if (
    !parsedStatus.ok ||
    !isHealthyPostgrestSuccessStatus(parsedStatus.status)
  ) {
    log.warn('Onboarding claim RPC returned unhealthy status (fail-open)', {
      ...(parsedStatus.ok && parsedStatus.status !== undefined
        ? { status: parsedStatus.status }
        : { code: 'INVALID_STATUS' }),
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const claim = parseClaimRow(dataProp.value);
  if (!claim) {
    log.warn('Onboarding claim RPC returned malformed data (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }
  if (!claim.claimed) {
    return jsonPrivateNoStore(200, {
      ok: true,
      status: claim.status ?? 'skipped',
      claimed: false,
    });
  }
  if (!claim.claim_nonce) {
    log.warn('Onboarding claim RPC missing claim_nonce (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  let unsubscribeToken: string;
  try {
    unsubscribeToken = signEmailUnsubscribeToken(
      {
        uid: auth.userId,
        purpose: 'onboarding',
        iat: deps?.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000),
      },
      unsubSecret
    );
  } catch {
    await completeClaimSafely(rpcClient, {
      p_claim_nonce: claim.claim_nonce,
      p_status: 'failed',
      p_provider_message_id: null,
      p_last_error_code: 'TOKEN_SIGN_ERROR',
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'failed',
      locale,
      errorCode: 'TOKEN_SIGN_ERROR',
    });
  }

  const unsubscribeUrl = `${publicOrigin}/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}&locale=${locale}`;
  const displayName = extractUserDisplayName(auth.user);
  let rendered: ReturnType<typeof renderOnboardingEmail>;
  try {
    rendered = renderOnboardingEmail({
      locale,
      displayName,
      unsubscribeUrl,
      siteUrl: publicOrigin,
    });
  } catch {
    await completeClaimSafely(rpcClient, {
      p_claim_nonce: claim.claim_nonce,
      p_status: 'failed',
      p_provider_message_id: null,
      p_last_error_code: 'RENDER_ERROR',
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'failed',
      locale,
      errorCode: 'RENDER_ERROR',
    });
  }

  const sendEmail = deps?.sendEmail ?? sendBrevoOnboardingEmail;
  let outcome: BrevoSendOutcome;
  try {
    outcome = await sendEmail({
      apiKey,
      from: fromAddress,
      replyTo: replyToAddress,
      toEmail: recipientEmail,
      toName: displayName,
      subject: rendered.subject,
      htmlContent: rendered.html,
      textContent: rendered.text,
      unsubscribeUrl,
      locale,
    });
  } catch {
    outcome = { status: 'unknown', errorCode: 'SEND_THREW' };
  }

  await completeClaimSafely(rpcClient, {
    p_claim_nonce: claim.claim_nonce,
    p_status: outcome.status,
    p_provider_message_id:
      outcome.status === 'sent' ? outcome.providerMessageId : null,
    p_last_error_code: outcome.status === 'sent' ? null : outcome.errorCode,
  });

  if (outcome.status === 'sent') {
    log.info('Onboarding welcome email sent', {
      status: 'sent',
      locale,
      providerMessageId: outcome.providerMessageId,
    });
    return jsonPrivateNoStore(200, {
      ok: true,
      status: 'sent',
      locale,
    });
  }

  log.warn('Onboarding welcome email did not complete as sent', {
    status: outcome.status,
    locale,
    errorCode: outcome.errorCode,
  });
  return jsonPrivateNoStore(202, {
    ok: true,
    status: outcome.status,
    locale,
    errorCode: outcome.errorCode,
  });
}

async function completeClaimSafely(
  rpcClient: OnboardingEmailRpcClient,
  args: {
    p_claim_nonce: string;
    p_status: 'sent' | 'failed' | 'unknown';
    p_provider_message_id: string | null;
    p_last_error_code: string | null;
  }
): Promise<void> {
  try {
    const res = await rpcClient.rpc('complete_onboarding_email', args);
    if (!isSafePlainRecord(res)) {
      log.warn('Onboarding complete RPC returned malformed response', {
        status: args.p_status,
        code: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      });
      return;
    }
    const statusProp = tryReadOwnProperty(res, 'status');
    const errorProp = tryReadOwnProperty(res, 'error');
    const dataProp = tryReadOwnProperty(res, 'data');
    if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
      log.warn('Onboarding complete RPC envelope property read threw', {
        status: args.p_status,
        code: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      });
      return;
    }
    const parsedStatus: ParsedEnvelopeHttpStatus = statusProp.present
      ? parseHttpStatusValue(statusProp.value)
      : { ok: true, status: undefined };
    const hasError =
      errorProp.present &&
      errorProp.value !== null &&
      errorProp.value !== undefined;
    if (hasError) {
      const errorCode = normalizeRpcErrorCode(errorProp.value);
      const fallbackCode = !parsedStatus.ok
        ? 'COMPLETE_RPC_INVALID_STATUS'
        : !isHealthyPostgrestSuccessStatus(parsedStatus.status) &&
            parsedStatus.status !== undefined
          ? `HTTP_${parsedStatus.status}`
          : 'COMPLETE_RPC_ERROR';
      log.warn('Onboarding complete RPC returned error', {
        status: args.p_status,
        code: errorCode || fallbackCode,
      });
      return;
    }
    if (!dataProp.present || !errorProp.present) {
      log.warn('Onboarding complete RPC returned incomplete envelope', {
        status: args.p_status,
        code: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      });
      return;
    }
    if (!parsedStatus.ok) {
      log.warn('Onboarding complete RPC returned invalid status', {
        status: args.p_status,
        code: 'COMPLETE_RPC_INVALID_STATUS',
      });
      return;
    }
    if (
      !isHealthyPostgrestSuccessStatus(parsedStatus.status) &&
      parsedStatus.status !== undefined
    ) {
      log.warn('Onboarding complete RPC returned error', {
        status: args.p_status,
        code: `HTTP_${parsedStatus.status}`,
      });
    }
  } catch (err: unknown) {
    log.warn('Onboarding complete RPC threw', {
      status: args.p_status,
      code: normalizeRpcErrorCode(err) || 'COMPLETE_RPC_THREW',
    });
  }
}
