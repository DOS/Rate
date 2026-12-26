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
import { isPlainRecord } from '@/lib/client-guards';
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
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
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

export const onboardingWelcomeRateLimiter = new BoundedSlidingWindowRateLimiter(
  {
    windowMs: 60_000,
    maxRequests: 20,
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

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeRpcErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  let raw: unknown;
  try {
    raw = Object.hasOwn(error, 'code')
      ? (error as Record<string, unknown>).code
      : undefined;
  } catch {
    return '';
  }
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toUpperCase()
    .slice(0, 64);
}

function readResponseHttpStatus(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  try {
    const raw = Object.hasOwn(value, 'status')
      ? (value as Record<string, unknown>).status
      : undefined;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function isHttp5xxStatus(status: number | undefined): status is number {
  return status !== undefined && status >= 500;
}

function isMissingSchemaError(
  code: string,
  error?: unknown,
  responseStatus?: number
): boolean {
  if (
    isHttp5xxStatus(readResponseHttpStatus(error)) ||
    isHttp5xxStatus(responseStatus)
  ) {
    return false;
  }
  return Boolean(code) && MISSING_SCHEMA_ERROR_CODES.has(code);
}

function parseClaimRow(data: unknown): OnboardingEmailClaimRow | null {
  let row: unknown = data;
  if (Array.isArray(data)) {
    row = data.length > 0 ? data[0] : null;
  }
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    return null;
  }
  const rec = row as Record<string, unknown>;
  const claimed = Object.hasOwn(rec, 'claimed') ? rec.claimed === true : false;
  const rawNonce = Object.hasOwn(rec, 'claim_nonce') ? rec.claim_nonce : null;
  const claim_nonce =
    typeof rawNonce === 'string' && UUID_RE.test(rawNonce.trim())
      ? rawNonce.trim().toLowerCase()
      : null;
  const rawStatus = Object.hasOwn(rec, 'status') ? rec.status : null;
  const status =
    typeof rawStatus === 'string' && VALID_CLAIM_STATUSES.has(rawStatus.trim())
      ? rawStatus.trim()
      : null;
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
      60
    );
  }

  const authenticate = deps?.authenticate ?? authenticateRateRequest;
  const auth = await authenticate(
    request,
    'send onboarding welcome email',
    ONBOARDING_WELCOME_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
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

  if (!isPlainRecord(claimRes)) {
    log.warn('Onboarding claim RPC returned malformed response (fail-open)', {
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const claimStatus = readResponseHttpStatus(claimRes);
  const claimError = readOwnProperty(claimRes, 'error');
  if (claimError) {
    const code = normalizeRpcErrorCode(claimError);
    if (isMissingSchemaError(code, claimError, claimStatus)) {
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
      ...(claimStatus !== undefined ? { status: claimStatus } : {}),
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  if (isHttp5xxStatus(claimStatus)) {
    log.warn('Onboarding claim RPC returned error-less 5xx (fail-open)', {
      status: claimStatus,
      locale,
    });
    return jsonPrivateNoStore(202, {
      ok: true,
      status: 'deferred',
      reason: 'claim_error',
    });
  }

  const claim = parseClaimRow(readOwnProperty(claimRes, 'data'));
  if (!claim || !claim.claimed || !claim.claim_nonce) {
    return jsonPrivateNoStore(200, {
      ok: true,
      status: claim?.status ?? 'skipped',
      claimed: false,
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
    if (!isPlainRecord(res)) {
      log.warn('Onboarding complete RPC returned malformed response', {
        status: args.p_status,
        code: 'COMPLETE_RPC_MALFORMED_RESPONSE',
      });
      return;
    }
    const resStatus = readResponseHttpStatus(res);
    const resError = readOwnProperty(res, 'error');
    if (resError || isHttp5xxStatus(resStatus)) {
      log.warn('Onboarding complete RPC returned error', {
        status: args.p_status,
        code:
          normalizeRpcErrorCode(resError) ||
          (isHttp5xxStatus(resStatus)
            ? `HTTP_${Math.trunc(resStatus)}`
            : 'COMPLETE_RPC_ERROR'),
      });
    }
  } catch (err: unknown) {
    log.warn('Onboarding complete RPC threw', {
      status: args.p_status,
      code: normalizeRpcErrorCode(err) || 'COMPLETE_RPC_THREW',
    });
  }
}
