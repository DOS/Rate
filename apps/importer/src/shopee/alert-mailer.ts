/**
 * Localized Price-Alert Email Renderer, Resend HTTP Sender & Audience Suppression (DOS/Rate#1874)
 *
 * Delivers dark-mode-friendly HTML + plain-text alert emails in `vi` and `en`
 * (falling back to `vi`) with RFC 8058 one-click `List-Unsubscribe` headers, strict HTML
 * escaping, CR/LF header stripping, UTF-16 surrogate sanitization (#1853), and `https://` URLs.
 */
import { isIP } from 'node:net';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import { normalizeAlertSubscriberEmail } from './alert-unsubscribe-token.js';
import {
  BoundedBodyLimitError,
  BoundedBodyTypeError,
  BoundedBodyUnavailableError,
  isAbortError,
  readBoundedResponseText,
  releaseBoundedResponseBody,
} from './http-bounded-body.js';

export type AlertLocale = 'vi' | 'en';

export const DEFAULT_RATE_SITE_ORIGIN = 'https://rate.vn';
export const RESEND_API_BASE_URL = 'https://api.resend.com';
export const DEFAULT_RESEND_TIMEOUT_MS = 10_000;
export const MAX_RESEND_SUPPRESSION_PAGES = 1000;

const UNSUBSCRIBE_TOKEN_WIRE_RE = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const HOST_LABEL_RE = /^[a-z0-9-]+$/;
const TLD_ALPHA_RE = /^[a-z]{2,63}$/;
const TLD_PUNYCODE_RE = /^xn--[a-z0-9-]{2,59}$/;
const RFC5322_DISPLAY_FORBIDDEN_RE = /[,;:@\\()[\]<>"]/;
const RESEND_AUDIENCE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RESEND_IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;

export interface RenderPriceAlertEmailInput {
  readonly locale?: string | null;
  readonly productName: string;
  readonly targetPrice: number;
  readonly bestPrice: number;
  readonly merchantName: string;
  readonly productUrl: string;
  readonly unsubscribeToken: string;
  readonly siteOrigin?: string;
  readonly isAllTimeLow90d?: boolean;
}

export interface RenderedPriceAlertEmail {
  readonly locale: AlertLocale;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly unsubscribeUrl: string;
  readonly headers: {
    readonly 'List-Unsubscribe': string;
    readonly 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click';
  };
}

export interface SendPriceAlertEmailInput extends RenderPriceAlertEmailInput {
  readonly toEmail: string;
  readonly fromEmail: string;
  readonly resendApiKey: string;
  readonly idempotencyKey?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface SendPriceAlertEmailResult {
  readonly id: string | null;
  readonly status: number;
}

export interface ParsedResendErrorPayload {
  readonly errorName: string | null;
  readonly errorMessage: string | null;
}

export interface ResendApiErrorOptions {
  readonly status: number;
  readonly endpoint: string;
  readonly errorName?: string | null;
  readonly message: string;
}

const RESEND_IDEMPOTENT_PAYLOAD_MISMATCH_NAMES: ReadonlySet<string> = new Set([
  'invalid_idempotency_key',
  'idempotent_request_mismatch',
  'invalid_idempotent_request',
]);

/**
 * Typed HTTP error thrown when a Resend API call fails, including structured 409
 * idempotency conflict classification (`concurrent_idempotent_requests`,
 * `invalid_idempotency_key`, `idempotent_request_mismatch`, `invalid_idempotent_request`).
 */
export class ResendApiError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly errorName: string | null;
  readonly isIdempotencyConflict: boolean;
  readonly isConcurrentIdempotentRequest: boolean;
  readonly isIdempotentPayloadMismatch: boolean;

  constructor(options: ResendApiErrorOptions) {
    const safeMessage = stripHeaderCrLf(options.message, 512) || 'Resend API request failed.';
    super(safeMessage);
    this.name = 'ResendApiError';
    Object.setPrototypeOf(this, new.target.prototype);
    this.status = options.status;
    this.endpoint = stripHeaderCrLf(options.endpoint, 128) || 'unknown';
    const normalizedErrorName =
      typeof options.errorName === 'string'
        ? stripHeaderCrLf(options.errorName, 128).toLowerCase()
        : '';
    this.errorName = normalizedErrorName || null;
    this.isConcurrentIdempotentRequest =
      options.status === 409 && this.errorName === 'concurrent_idempotent_requests';
    this.isIdempotentPayloadMismatch =
      options.status === 409 &&
      this.errorName !== null &&
      RESEND_IDEMPOTENT_PAYLOAD_MISMATCH_NAMES.has(this.errorName);
    this.isIdempotencyConflict =
      this.isConcurrentIdempotentRequest || this.isIdempotentPayloadMismatch;
  }
}

export function isResendApiError(err: unknown): err is ResendApiError {
  try {
    return err instanceof ResendApiError;
  } catch {
    return false;
  }
}

function redactResendSecrets(raw: string, secretsToRedact?: readonly string[]): string {
  if (!raw) return '';
  let out = raw;
  const safeSecrets = denseArrayElements(secretsToRedact, 16);
  for (let i = 0; i < safeSecrets.length; i += 1) {
    const secret = safeSecrets[i];
    if (typeof secret === 'string' && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bre_[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(/\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
  return out;
}

/**
 * Parses a bounded Resend JSON error payload (`name`, `message`) using own-property checks only,
 * stripping CR/LF and redacting secrets before returning sanitized fields.
 */
export function parseResendErrorPayload(
  rawBody: string,
  secretsToRedact?: readonly string[]
): ParsedResendErrorPayload {
  if (
    typeof rawBody !== 'string' ||
    rawBody.length > MAX_RESEND_ERROR_BODY_BYTES ||
    !rawBody.trim()
  ) {
    return { errorName: null, errorMessage: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { errorName: null, errorMessage: null };
  }
  if (!isPlainRecord(parsed)) {
    return { errorName: null, errorMessage: null };
  }
  const rawName = ownProp(parsed, 'name');
  const rawMessage = ownProp(parsed, 'message');
  const cleanedName =
    typeof rawName === 'string'
      ? stripHeaderCrLf(redactResendSecrets(rawName, secretsToRedact), 128).toLowerCase()
      : '';
  const cleanedMessage =
    typeof rawMessage === 'string'
      ? stripHeaderCrLf(redactResendSecrets(rawMessage, secretsToRedact), 240)
      : '';
  return {
    errorName: cleanedName || null,
    errorMessage: cleanedMessage || null,
  };
}

export interface FetchResendUnsubscribedOptions {
  readonly resendApiKey: string;
  readonly audienceId: string;
  readonly timeoutMs?: number;
  readonly maxPages?: number;
  readonly fetchImpl?: typeof fetch;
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

/**
 * Slices a UTF-16 string to at most `maxUnits` code units without splitting an astral
 * surrogate pair (#1853), bounding the raw input BEFORE UTF-16 normalization.
 */
export function sanitizeUtf16WellFormed(raw: unknown, maxUnits = 500): string {
  if (typeof raw !== 'string' || !raw) return '';
  const safeMax =
    typeof maxUnits === 'number' && Number.isFinite(maxUnits) && maxUnits >= 1
      ? Math.min(Math.trunc(maxUnits), 16_384)
      : 500;
  let preEnd = Math.min(raw.length, safeMax);
  if (raw.length > safeMax && preEnd > 0) {
    const prev = raw.charCodeAt(preEnd - 1);
    const next = raw.charCodeAt(preEnd);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      preEnd -= 1;
    }
  }
  return toWellFormedUtf16(preEnd < raw.length ? raw.slice(0, preEnd) : raw);
}

/**
 * Strips CR, LF, Unicode line/paragraph separators, format controls, and C0/C1 control
 * characters from single-line strings (email subjects, headers, display names).
 */
export function stripHeaderCrLf(raw: unknown, maxUnits = 512): string {
  if (typeof raw !== 'string' || !raw) return '';
  const safeMax =
    typeof maxUnits === 'number' && Number.isFinite(maxUnits) && maxUnits >= 1
      ? Math.min(Math.trunc(maxUnits), 8192)
      : 512;
  const bounded = sanitizeUtf16WellFormed(raw, Math.min(safeMax * 2, 16_384));
  const cleaned = bounded
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeUtf16WellFormed(cleaned, safeMax).trimEnd();
}

/**
 * Escapes `&`, `<`, `>`, `"`, and `'` for safe HTML interpolation in elements and attributes,
 * after sanitizing lone UTF-16 surrogates and stripping C0/C1 control characters.
 */
export function escapeHtml(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  let preEnd = Math.min(raw.length, 32_768);
  if (raw.length > 32_768 && preEnd > 0) {
    const prev = raw.charCodeAt(preEnd - 1);
    const next = raw.charCodeAt(preEnd);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      preEnd -= 1;
    }
  }
  const wellFormed = toWellFormedUtf16(preEnd < raw.length ? raw.slice(0, preEnd) : raw).replace(
    /(?:(?![\t\n])\p{Cc})/gu,
    ''
  );
  return wellFormed
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeAlertLocale(raw: unknown): AlertLocale {
  if (typeof raw !== 'string') return 'vi';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'en') return 'en';
  return 'vi';
}

function stripTrailingSlashesLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    !host ||
    host.length > 253 ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host.startsWith('[') ||
    host.endsWith(']')
  ) {
    return true;
  }
  const bareIpv6 = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bareIpv6) !== 0) {
    return true;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host.endsWith('.nip.io') ||
    host.endsWith('.sslip.io') ||
    host.endsWith('.xip.io')
  ) {
    return true;
  }
  const labels = host.split('.');
  if (labels.length < 2) {
    return true;
  }
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i]!;
    if (
      !label ||
      label.length > 63 ||
      !HOST_LABEL_RE.test(label) ||
      label.startsWith('-') ||
      label.endsWith('-')
    ) {
      return true;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!TLD_ALPHA_RE.test(tld) && !TLD_PUNYCODE_RE.test(tld)) {
    return true;
  }
  return false;
}

/**
 * Enforces a strict `https://` public origin (no path, query, fragment, or credentials).
 */
export function validateHttpsSiteOrigin(rawOrigin: unknown = DEFAULT_RATE_SITE_ORIGIN): string {
  if (typeof rawOrigin !== 'string' || rawOrigin.length > 512) {
    throw new Error('siteOrigin must be an https:// URL origin.');
  }
  const wellFormed = toWellFormedUtf16(rawOrigin);
  if (wellFormed !== rawOrigin) {
    throw new Error('siteOrigin contains invalid UTF-16 surrogates.');
  }
  const trimmed = stripTrailingSlashesLinear(wellFormed.trim());
  if (!trimmed || /[\s\p{Cc}\p{Cf}<>"'\\]/u.test(trimmed)) {
    throw new Error('siteOrigin is missing or contains disallowed characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('siteOrigin must be a valid https:// URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('siteOrigin must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('siteOrigin must not contain credentials.');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('siteOrigin must not specify a non-443 port.');
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('siteOrigin must not contain a path, query string, or fragment.');
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new Error('siteOrigin must use a valid public domain name.');
  }
  return parsed.origin;
}

/**
 * Enforces a strict `https://` public URL without credentials or control characters.
 */
export function validateHttpsUrl(rawUrl: unknown, label = 'URL'): string {
  const safeLabel = stripHeaderCrLf(label, 64) || 'URL';
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new Error(`${safeLabel} must be an https:// URL.`);
  }
  const wellFormed = toWellFormedUtf16(rawUrl);
  if (wellFormed !== rawUrl) {
    throw new Error(`${safeLabel} contains invalid UTF-16 surrogates.`);
  }
  const trimmed = wellFormed.trim();
  if (!trimmed || /[\s\p{Cc}\p{Cf}<>"'\\]/u.test(trimmed)) {
    throw new Error(`${safeLabel} is missing or contains disallowed characters.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${safeLabel} must be a valid https:// URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${safeLabel} must use https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${safeLabel} must not contain embedded credentials.`);
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error(`${safeLabel} must not specify a non-443 port.`);
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new Error(`${safeLabel} must use a valid public domain name.`);
  }
  return parsed.toString();
}

/**
 * Validates `ALERT_EMAIL_FROM` (`alerts@rate.vn` or `Rate <alerts@rate.vn>`),
 * rejecting CR/LF, format controls, multi-mailbox smuggling, and RFC 5322 phrase specials.
 */
export function validateSenderFromAddress(rawFrom: unknown): string {
  if (typeof rawFrom !== 'string' || rawFrom.length > 320) {
    throw new Error('ALERT_EMAIL_FROM is required.');
  }
  const wellFormed = toWellFormedUtf16(rawFrom);
  if (wellFormed !== rawFrom || /[\r\n\u2028\u2029\p{Cc}\p{Cf}]/u.test(wellFormed)) {
    throw new Error('ALERT_EMAIL_FROM contains invalid control characters or surrogates.');
  }
  const trimmed = wellFormed.trim();
  if (!trimmed) {
    throw new Error('ALERT_EMAIL_FROM must be a non-empty sender address.');
  }

  const openAngle = trimmed.indexOf('<');
  if (openAngle === -1) {
    if (trimmed.includes('>')) {
      throw new Error('ALERT_EMAIL_FROM has unmatched angle brackets.');
    }
    const bare = normalizeAlertSubscriberEmail(trimmed);
    if (!bare) {
      throw new Error('ALERT_EMAIL_FROM is not a valid email address.');
    }
    return bare;
  }

  if (!trimmed.endsWith('>') || openAngle !== trimmed.lastIndexOf('<')) {
    throw new Error('ALERT_EMAIL_FROM must match "Display Name <email@domain>".');
  }
  let displayPart = trimmed.slice(0, openAngle).trim();
  if (displayPart.startsWith('"') || displayPart.endsWith('"')) {
    if (displayPart.length < 2 || !displayPart.startsWith('"') || !displayPart.endsWith('"')) {
      throw new Error('ALERT_EMAIL_FROM has unmatched double quotes in display name.');
    }
    displayPart = displayPart.slice(1, -1).trim();
  }
  if (displayPart.length > 120 || RFC5322_DISPLAY_FORBIDDEN_RE.test(displayPart)) {
    throw new Error(
      'ALERT_EMAIL_FROM display name contains disallowed RFC 5322 special characters.'
    );
  }
  const cleanDisplay = stripHeaderCrLf(displayPart, 120);
  const angleEmail = normalizeAlertSubscriberEmail(trimmed.slice(openAngle + 1, -1));
  if (!angleEmail) {
    throw new Error('ALERT_EMAIL_FROM angle address is not a valid email.');
  }
  return cleanDisplay ? `${cleanDisplay} <${angleEmail}>` : angleEmail;
}

export function validateResendApiKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string' || rawKey.length > 512) {
    throw new Error('RESEND_API_KEY is required.');
  }
  const wellFormed = toWellFormedUtf16(rawKey);
  if (wellFormed !== rawKey) {
    throw new Error('RESEND_API_KEY contains invalid UTF-16 surrogates.');
  }
  const trimmed = wellFormed.trim();
  if (!trimmed || /[\s\p{Cc}\p{Cf}]/u.test(trimmed)) {
    throw new Error('RESEND_API_KEY is missing or malformed.');
  }
  return trimmed;
}

/**
 * Validates `RESEND_AUDIENCE_ID` against strict alphanumeric/UUID/slug format (`1..128` chars),
 * matching `apps/web` (`#1875`).
 */
export function validateResendAudienceId(rawAudienceId: unknown): string {
  if (typeof rawAudienceId !== 'string' || rawAudienceId.length > 256) {
    throw new Error('RESEND_AUDIENCE_ID must be a non-empty identifier.');
  }
  const wellFormed = toWellFormedUtf16(rawAudienceId);
  if (wellFormed !== rawAudienceId) {
    throw new Error('RESEND_AUDIENCE_ID contains invalid UTF-16 surrogates.');
  }
  const trimmed = wellFormed.trim();
  if (!RESEND_AUDIENCE_ID_RE.test(trimmed)) {
    throw new Error('RESEND_AUDIENCE_ID is invalid.');
  }
  return trimmed;
}

/**
 * Sanitizes a Resend `Idempotency-Key` header value to strict printable non-whitespace
 * ASCII (`/^[\x21-\x7E]{1,128}$/`), trimming leading/trailing ASCII spaces/tabs first.
 * Returns `''` when non-matching so callers omit the header instead of letting `Headers`
 * throw a `ByteString` `TypeError` or sending malformed header values.
 */
export function sanitizeResendIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    return '';
  }
  let start = 0;
  let end = raw.length;
  while (start < end && (raw.charCodeAt(start) === 0x20 || raw.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (end > start && (raw.charCodeAt(end - 1) === 0x20 || raw.charCodeAt(end - 1) === 0x09)) {
    end -= 1;
  }
  if (start >= end || end - start > 128) {
    return '';
  }
  const trimmed = start === 0 && end === raw.length ? raw : raw.slice(start, end);
  return RESEND_IDEMPOTENCY_KEY_RE.test(trimmed) ? trimmed : '';
}

function validatePositiveVndAmount(raw: unknown, fieldName: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw > MAX_VALID_VND_PRICE) {
    throw new Error(`${fieldName} must be a finite positive VND amount.`);
  }
  const rounded = Math.round(raw);
  if (rounded < 1 || rounded > MAX_VALID_VND_PRICE) {
    throw new Error(`${fieldName} must be at least 1 VND.`);
  }
  return rounded;
}

/**
 * Formats integer VND deterministically across locales without ICU non-breaking space drift.
 */
export function formatAlertVndPrice(amountVnd: number, locale: AlertLocale): string {
  const safeLocale = normalizeAlertLocale(locale);
  const clamped =
    typeof amountVnd === 'number' && Number.isFinite(amountVnd) && amountVnd > 0
      ? Math.min(Math.round(amountVnd), Number.MAX_SAFE_INTEGER)
      : 0;
  const rounded = Object.is(clamped, -0) ? 0 : clamped;
  const digits = String(rounded);
  const sep = safeLocale === 'en' ? ',' : '.';
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  return safeLocale === 'vi' ? `${grouped} ₫` : `${grouped} VND`;
}

interface LocalizedCopy {
  readonly subject: (product: string, bestPrice: string, isAtl: boolean) => string;
  readonly badgeBrand: string;
  readonly badgeAtl: string;
  readonly heading: string;
  readonly intro: (product: string) => string;
  readonly labelBestPrice: string;
  readonly labelTargetPrice: string;
  readonly labelSavings: string;
  readonly savingsExactTarget: string;
  readonly labelMerchant: string;
  readonly ctaLabel: string;
  readonly footerReason: string;
  readonly unsubLabel: string;
}

const COPY_BY_LOCALE: Record<AlertLocale, LocalizedCopy> = {
  vi: {
    subject: (product, bestPrice, isAtl) =>
      isAtl
        ? `[Rate] Đáy giá 90 ngày: ${product} còn ${bestPrice}`
        : `[Rate] Chạm giá mục tiêu: ${product} còn ${bestPrice}`,
    badgeBrand: 'CẢNH BÁO GIÁ RATE',
    badgeAtl: 'Đáy giá 90 ngày đã kiểm chứng (ATL)',
    heading: 'Sản phẩm bạn theo dõi đã chạm mức giá mục tiêu',
    intro: product =>
      `Hệ thống kiểm chứng giá của Rate vừa ghi nhận mức giá còn hàng hợp lệ đạt mục tiêu bạn đặt cho ${product}.`,
    labelBestPrice: 'Giá tốt nhất đang còn hàng',
    labelTargetPrice: 'Giá mục tiêu của bạn',
    labelSavings: 'Tiết kiệm so với mục tiêu',
    savingsExactTarget: '0 ₫ (Chạm đúng mức giá mục tiêu)',
    labelMerchant: 'Nhà bán đã kiểm chứng',
    ctaLabel: 'Xem chi tiết trên Rate',
    footerReason:
      'Bạn nhận được email này vì đã bật cảnh báo giá bằng tài khoản xác minh trên Rate.',
    unsubLabel: 'Hủy cảnh báo giá 1 chạm',
  },
  en: {
    subject: (product, bestPrice, isAtl) =>
      isAtl
        ? `[Rate] 90-day low reached: ${product} is now ${bestPrice}`
        : `[Rate] Price alert reached: ${product} is now ${bestPrice}`,
    badgeBrand: 'RATE PRICE ALERT',
    badgeAtl: 'Verified 90-Day Price Floor (ATL)',
    heading: 'Your tracked product hit your target price',
    intro: product =>
      `Rate verified an in-stock, non-bait offer that meets your target price for ${product}.`,
    labelBestPrice: 'Verified in-stock best price',
    labelTargetPrice: 'Your target price',
    labelSavings: 'Savings below target',
    savingsExactTarget: '0 VND (At your target price)',
    labelMerchant: 'Verified merchant',
    ctaLabel: 'View verified offers on Rate',
    footerReason:
      'You received this email because you subscribed to a verified price alert on Rate.',
    unsubLabel: 'Unsubscribe from this alert',
  },
};

function clampTimeoutMs(timeoutMs: unknown): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_RESEND_TIMEOUT_MS;
  }
  return Math.max(100, Math.min(DEFAULT_RESEND_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

/**
 * Builds the localized HTML + plain-text alert email and RFC 8058 unsubscribe headers.
 */
export function renderPriceAlertEmail(input: RenderPriceAlertEmailInput): RenderedPriceAlertEmail {
  if (!isPlainRecord(input)) {
    throw new Error('Email render input must be an object.');
  }
  const locale = normalizeAlertLocale(ownProp(input, 'locale'));
  const copy = COPY_BY_LOCALE[locale];

  const rawSiteOrigin = ownProp(input, 'siteOrigin');
  const siteOrigin =
    rawSiteOrigin === undefined ? DEFAULT_RATE_SITE_ORIGIN : validateHttpsSiteOrigin(rawSiteOrigin);
  const productUrl = validateHttpsUrl(ownProp(input, 'productUrl'), 'productUrl');

  const rawTokenProp = ownProp(input, 'unsubscribeToken');
  const rawToken =
    typeof rawTokenProp === 'string' && rawTokenProp.length <= 4096 ? rawTokenProp.trim() : '';
  if (!rawToken || rawToken.length > 2048 || !UNSUBSCRIBE_TOKEN_WIRE_RE.test(rawToken)) {
    throw new Error('unsubscribeToken is missing or malformed.');
  }

  const unsubscribeUrl = validateHttpsUrl(
    `${siteOrigin}/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(rawToken)}`,
    'unsubscribeUrl'
  );

  const cleanProductName = stripHeaderCrLf(ownProp(input, 'productName'), 180) || 'Rate Product';
  const cleanMerchantName =
    stripHeaderCrLf(ownProp(input, 'merchantName'), 140) || 'Verified Merchant';
  const bestPrice = validatePositiveVndAmount(ownProp(input, 'bestPrice'), 'bestPrice');
  const targetPrice = validatePositiveVndAmount(ownProp(input, 'targetPrice'), 'targetPrice');
  const savingsVnd = Math.max(0, targetPrice - bestPrice);
  const isAtl = ownProp(input, 'isAllTimeLow90d') === true;

  const bestPriceText = formatAlertVndPrice(bestPrice, locale);
  const targetPriceText = formatAlertVndPrice(targetPrice, locale);
  const savingsText =
    savingsVnd > 0 ? formatAlertVndPrice(savingsVnd, locale) : copy.savingsExactTarget;

  const subject = stripHeaderCrLf(copy.subject(cleanProductName, bestPriceText, isAtl), 200);

  const escapedProduct = escapeHtml(cleanProductName);
  const escapedMerchant = escapeHtml(cleanMerchantName);
  const escapedBestPrice = escapeHtml(bestPriceText);
  const escapedTargetPrice = escapeHtml(targetPriceText);
  const escapedSavings = escapeHtml(savingsText);
  const escapedHeading = escapeHtml(copy.heading);
  const escapedIntro = escapeHtml(copy.intro(cleanProductName));
  const escapedProductUrl = escapeHtml(productUrl);
  const escapedUnsubUrl = escapeHtml(unsubscribeUrl);

  const atlHtmlBlock = isAtl
    ? `<div style="display:inline-block;margin-left:8px;padding:4px 10px;border-radius:6px;background-color:#132a1c;border:1px solid #22c55e;color:#4ade80;font-size:12px;font-weight:700;">${escapeHtml(copy.badgeAtl)}</div>`
    : '';

  const html = [
    '<!DOCTYPE html>',
    `<html lang="${locale}" data-theme="dark">`,
    '<head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<meta name="color-scheme" content="dark light" />',
    '<meta name="supported-color-schemes" content="dark light" />',
    `<title>${escapeHtml(subject)}</title>`,
    '</head>',
    '<body style="margin:0;padding:24px 12px;background-color:#0f1113;color:#e8edf2;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;line-height:1.6;">',
    '<div style="max-width:560px;margin:0 auto;background-color:#161a1e;border:1px solid #2a313a;border-radius:12px;padding:24px;">',
    '<div style="margin-bottom:14px;">',
    `<span style="display:inline-block;padding:4px 10px;border-radius:6px;background-color:#2b1416;border:1px solid #FF2E29;color:#ff7a76;font-size:12px;font-weight:700;letter-spacing:0.03em;">${escapeHtml(copy.badgeBrand)}</span>`,
    atlHtmlBlock,
    '</div>',
    `<h1 style="margin:0 0 10px;font-size:20px;line-height:1.35;color:#ffffff;">${escapedHeading}</h1>`,
    `<p style="margin:0 0 18px;font-size:14px;color:#c7d0d9;">${escapedIntro}</p>`,
    '<div style="background-color:#1d2228;border:1px solid #2a313a;border-radius:10px;padding:16px;margin-bottom:20px;">',
    `<div style="font-size:16px;font-weight:700;color:#ffffff;margin-bottom:12px;">${escapedProduct}</div>`,
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;">',
    `<tr><td style="padding:6px 0;color:#9ba5b0;">${escapeHtml(copy.labelBestPrice)}</td><td style="padding:6px 0;text-align:right;font-weight:800;font-size:17px;color:#4ade80;">${escapedBestPrice}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#9ba5b0;border-top:1px solid #2a313a;">${escapeHtml(copy.labelTargetPrice)}</td><td style="padding:6px 0;text-align:right;font-weight:600;color:#e8edf2;border-top:1px solid #2a313a;">${escapedTargetPrice}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#9ba5b0;border-top:1px solid #2a313a;">${escapeHtml(copy.labelSavings)}</td><td style="padding:6px 0;text-align:right;font-weight:600;color:#fbbf24;border-top:1px solid #2a313a;">${escapedSavings}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#9ba5b0;border-top:1px solid #2a313a;">${escapeHtml(copy.labelMerchant)}</td><td style="padding:6px 0;text-align:right;font-weight:600;color:#e8edf2;border-top:1px solid #2a313a;">${escapedMerchant}</td></tr>`,
    '</table>',
    '</div>',
    '<div style="margin-bottom:22px;">',
    `<a href="${escapedProductUrl}" style="display:inline-block;padding:12px 20px;background-color:#FF2E29;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">${escapeHtml(copy.ctaLabel)}</a>`,
    '</div>',
    '<div style="border-top:1px solid #2a313a;padding-top:14px;font-size:12px;color:#9ba5b0;">',
    `<p style="margin:0 0 6px;">${escapeHtml(copy.footerReason)}</p>`,
    `<p style="margin:0;"><a href="${escapedUnsubUrl}" style="color:#ff7a76;text-decoration:underline;">${escapeHtml(copy.unsubLabel)}</a></p>`,
    '</div>',
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');

  const textLines: string[] = [copy.badgeBrand];
  if (isAtl) {
    appendArrayElement(textLines, `[${copy.badgeAtl}]`);
  }
  const restTextLines = [
    '',
    copy.heading,
    copy.intro(cleanProductName),
    '',
    `${cleanProductName}`,
    `- ${copy.labelBestPrice}: ${bestPriceText}`,
    `- ${copy.labelTargetPrice}: ${targetPriceText}`,
    `- ${copy.labelSavings}: ${savingsText}`,
    `- ${copy.labelMerchant}: ${cleanMerchantName}`,
    '',
    `${copy.ctaLabel}: ${productUrl}`,
    '',
    copy.footerReason,
    `${copy.unsubLabel}: ${unsubscribeUrl}`,
  ];
  for (let i = 0; i < restTextLines.length; i += 1) {
    appendArrayElement(textLines, restTextLines[i]!);
  }
  const text = textLines.join('\n');

  const listUnsubscribeHeader = stripHeaderCrLf(`<${unsubscribeUrl}>`, 2200);
  if (!listUnsubscribeHeader.startsWith('<https://') || !listUnsubscribeHeader.endsWith('>')) {
    throw new Error('Constructed List-Unsubscribe header failed validation.');
  }

  return {
    locale,
    subject,
    html,
    text,
    unsubscribeUrl,
    headers: {
      'List-Unsubscribe': listUnsubscribeHeader,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

const MAX_RESEND_RESPONSE_CHARS = 4_000_000;
export const MAX_RESEND_RESPONSE_BYTES = 4_000_000;
const MAX_RESEND_ERROR_BODY_BYTES = 4096;
const MAX_RESEND_CONTACTS_ITEMS = 50_000;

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

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d{0,9})$/;

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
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

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function appendArrayElement<T>(arr: T[], value: T): void {
  Object.defineProperty(arr, arr.length, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

function denseArrayElements(value: unknown, maxItems = MAX_RESEND_CONTACTS_ITEMS): unknown[] {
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
      ? Math.min(maxItems, MAX_RESEND_CONTACTS_ITEMS)
      : MAX_RESEND_CONTACTS_ITEMS;
  if (
    safeMax === 0 ||
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength <= 0
  ) {
    return [];
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < ownNames.length && out.length < safeMax; i += 1) {
    const key = ownNames[i]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= rawLength) continue;
    try {
      appendArrayElement(out, value[idx]);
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

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string,
  bindToObj = true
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
  if (!desc || !('value' in desc)) {
    throw new Error(`${label} must be a plain data property.`);
  }
  if (desc.value === undefined) {
    return undefined;
  }
  if (typeof desc.value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  if (bindToObj) {
    return resolveObjectMethod<T>(obj, key) ?? undefined;
  }
  return desc.value as unknown as T;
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

function normalizeThrownFetchError(err: unknown, fallbackMessage: string): Error {
  if (safeIsError(err)) {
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
  if (typeof err === 'string') {
    const clean = stripHeaderCrLf(err, 240);
    return new Error(clean || fallbackMessage);
  }
  if (typeof err === 'object' && err !== null && !safeIsArray(err)) {
    const msg = ownProp(err, 'message');
    if (typeof msg === 'string') {
      const clean = stripHeaderCrLf(msg, 240);
      return new Error(clean || fallbackMessage);
    }
  }
  return new Error(fallbackMessage);
}

async function readResendResponseBody(
  response: unknown,
  endpointLabel: string,
  signal?: AbortSignal,
  options: {
    readonly allowPost2xxBodyFailure?: boolean;
    readonly secretsToRedact?: readonly string[];
  } = {}
): Promise<{ readonly status: number; readonly rawBody: string }> {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    throw new Error(`Resend ${endpointLabel} returned non-object HTTP response.`);
  }

  const statusProp = readProtoChainProp(response, 'status');
  if (statusProp.threw) {
    releaseBoundedResponseBody(response);
    throw new Error(`Resend ${endpointLabel} response status could not be read.`);
  }
  if (
    !statusProp.found ||
    typeof statusProp.value !== 'number' ||
    !Number.isInteger(statusProp.value) ||
    statusProp.value < 100 ||
    statusProp.value > 599
  ) {
    releaseBoundedResponseBody(response);
    throw new Error(`Resend ${endpointLabel} response returned an invalid status code.`);
  }
  const status = statusProp.value;

  const okProp = readProtoChainProp(response, 'ok');
  const isExplicitNotOk = !okProp.threw && okProp.found && okProp.value === false;

  if (status < 200 || status >= 300 || isExplicitNotOk) {
    let rawErrBody = '';
    try {
      const maybeText = await readBoundedResponseText(response, {
        maxBytes: MAX_RESEND_ERROR_BODY_BYTES,
        signal,
        truncateOnLimit: true,
      });
      rawErrBody = maybeText.slice(0, MAX_RESEND_ERROR_BODY_BYTES);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw normalizeThrownFetchError(err, `Resend ${endpointLabel} request aborted.`);
      }
      rawErrBody = '';
    }
    const parsedErr = parseResendErrorPayload(rawErrBody, options.secretsToRedact);
    let errMessage: string;
    if (parsedErr.errorName || parsedErr.errorMessage) {
      const namePart = parsedErr.errorName ? ` (${parsedErr.errorName})` : '';
      const detailPart = parsedErr.errorMessage ? `: ${parsedErr.errorMessage}` : '';
      errMessage = `Resend ${endpointLabel} failed with HTTP ${status}${namePart}${detailPart}`;
    } else {
      const safeSnippet = stripHeaderCrLf(
        redactResendSecrets(rawErrBody, options.secretsToRedact),
        240
      );
      errMessage = `Resend ${endpointLabel} failed with HTTP ${status}${safeSnippet ? `: ${safeSnippet}` : ''}`;
    }
    throw new ResendApiError({
      status,
      endpoint: endpointLabel,
      errorName: parsedErr.errorName,
      message: errMessage,
    });
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedResponseText(response, {
      maxBytes: MAX_RESEND_RESPONSE_BYTES,
      signal,
    });
  } catch (err) {
    if (options.allowPost2xxBodyFailure) {
      releaseBoundedResponseBody(response);
      return { status, rawBody: '' };
    }
    if (err instanceof BoundedBodyLimitError) {
      throw new Error(`Resend ${endpointLabel} response body exceeds maximum allowed size.`);
    }
    if (err instanceof BoundedBodyUnavailableError) {
      throw new Error(`Resend ${endpointLabel} response is missing a text() method.`);
    }
    if (err instanceof BoundedBodyTypeError) {
      throw new Error(`Resend ${endpointLabel} response text() must return a string.`);
    }
    if (isAbortError(err) || signal?.aborted) {
      throw normalizeThrownFetchError(err, `Resend ${endpointLabel} request aborted.`);
    }
    throw new Error(`Resend ${endpointLabel} response body could not be read.`);
  }

  if (rawBody.length > MAX_RESEND_RESPONSE_CHARS) {
    if (options.allowPost2xxBodyFailure) {
      releaseBoundedResponseBody(response);
      return { status, rawBody: '' };
    }
    throw new Error(`Resend ${endpointLabel} response body exceeds maximum allowed size.`);
  }
  return { status, rawBody };
}

export interface ParsedResendContactsPage {
  readonly unsubscribedEmails: string[];
  readonly hasMore: boolean;
  readonly lastId: string | null;
}

/**
 * Extracts and CR/LF-strips the `id` from a Resend `POST /emails` JSON body.
 * Returns `null` for empty/non-JSON 2xx bodies, non-record payloads, or missing/non-string own `id`.
 */
export function parseResendSendEmailId(rawBody: string): string | null {
  if (
    typeof rawBody !== 'string' ||
    rawBody.length > MAX_RESEND_RESPONSE_CHARS ||
    !rawBody.trim()
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    // A 2xx response without JSON body still succeeded at the HTTP layer.
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }
  const rawId = ownProp(parsed, 'id');
  if (typeof rawId !== 'string') {
    return null;
  }
  const cleanId = stripHeaderCrLf(rawId, 128);
  return cleanId || null;
}

/**
 * Parses a Resend `GET /audiences/:id/contacts` JSON page using own-property checks only.
 * Fails closed on invalid JSON, non-object roots, missing `data` array, or missing boolean `has_more`.
 */
export function parseResendContactsPage(rawBody: string): ParsedResendContactsPage {
  if (typeof rawBody !== 'string' || rawBody.length > MAX_RESEND_RESPONSE_CHARS) {
    throw new Error('Resend GET /audiences/contacts returned invalid JSON.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error('Resend GET /audiences/contacts returned invalid JSON.');
  }

  if (!isPlainRecord(parsed)) {
    throw new Error('Resend GET /audiences/contacts returned non-object payload.');
  }

  const data = ownProp(parsed, 'data');
  if (!safeIsArray(data)) {
    throw new Error('Resend GET /audiences/contacts payload is missing data array.');
  }

  const hasMore = ownProp(parsed, 'has_more');
  if (typeof hasMore !== 'boolean') {
    throw new Error('Resend GET /audiences/contacts payload is missing boolean has_more.');
  }

  const safeItems = denseArrayElements(data, MAX_RESEND_CONTACTS_ITEMS);
  const unsubscribedEmails: string[] = [];
  for (let i = 0; i < safeItems.length; i += 1) {
    const item = safeItems[i];
    if (!isPlainRecord(item)) continue;
    if (ownProp(item, 'unsubscribed') !== true) continue;
    const rawEmail = ownProp(item, 'email');
    if (typeof rawEmail !== 'string') continue;
    const normalized = normalizeAlertSubscriberEmail(rawEmail);
    if (normalized) {
      appendArrayElement(unsubscribedEmails, normalized);
    }
  }

  let tail: unknown;
  try {
    const len = data.length;
    if (
      typeof len === 'number' &&
      Number.isInteger(len) &&
      len > 0 &&
      len <= MAX_RESEND_CONTACTS_ITEMS &&
      Object.prototype.hasOwnProperty.call(data, len - 1)
    ) {
      tail = data[len - 1];
    }
  } catch {
    tail = undefined;
  }
  const rawTailId = isPlainRecord(tail) ? ownProp(tail, 'id') : undefined;
  const trimmedLastId = typeof rawTailId === 'string' ? rawTailId.trim() : '';

  return {
    unsubscribedEmails,
    hasMore,
    lastId: trimmedLastId.length > 0 ? trimmedLastId : null,
  };
}

/**
 * Sends a localized price-alert email via Resend HTTP API (`POST https://api.resend.com/emails`)
 * with `AbortSignal.timeout(10_000)` and RFC 8058 one-click unsubscribe headers.
 */
export async function sendPriceAlertEmail(
  input: SendPriceAlertEmailInput
): Promise<SendPriceAlertEmailResult> {
  if (!isPlainRecord(input)) {
    throw new Error('Email send input must be a plain object.');
  }
  const apiKey = validateResendApiKey(ownProp(input, 'resendApiKey'));
  const from = validateSenderFromAddress(ownProp(input, 'fromEmail'));
  const to = normalizeAlertSubscriberEmail(ownProp(input, 'toEmail'));
  if (!to) {
    throw new Error('Recipient subscriber email is invalid.');
  }

  const rendered = renderPriceAlertEmail(input);
  const fetchFn =
    readOptionalOwnFunction<typeof fetch>(input, 'fetchImpl', 'input.fetchImpl', false) ??
    globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch implementation must be a function.');
  }
  const timeoutMs = clampTimeoutMs(ownProp(input, 'timeoutMs'));
  const rawIdempotencyKey = ownProp(input, 'idempotencyKey');
  const idempotencyKey = sanitizeResendIdempotencyKey(rawIdempotencyKey);

  const toList = [to];
  Object.defineProperty(toList, 'toJSON', {
    value: undefined,
    configurable: true,
    writable: true,
    enumerable: false,
  });

  const requestHeaders: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) {
    requestHeaders['Idempotency-Key'] = idempotencyKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number;
  let rawBody: string;
  try {
    let response: unknown;
    try {
      response = await fetchFn(`${RESEND_API_BASE_URL}/emails`, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(
          Object.assign(Object.create(null), {
            from,
            to: toList,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            headers: Object.assign(Object.create(null), rendered.headers),
          })
        ),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (err) {
      throw normalizeThrownFetchError(err, 'Resend POST /emails request failed.');
    }

    const rawUnsubToken = ownProp(input, 'unsubscribeToken');
    const secretsToRedact: string[] = [apiKey];
    if (typeof rawUnsubToken === 'string' && rawUnsubToken.trim()) {
      appendArrayElement(secretsToRedact, rawUnsubToken.trim());
    }
    const readResult = await readResendResponseBody(response, 'POST /emails', controller.signal, {
      allowPost2xxBodyFailure: true,
      secretsToRedact,
    });
    status = readResult.status;
    rawBody = readResult.rawBody;
  } finally {
    clearTimeout(timer);
  }

  return {
    id: parseResendSendEmailId(rawBody),
    status,
  };
}

/**
 * Fetches all paginated contacts from `GET /audiences/:audienceId/contacts` and returns
 * a lowercase `Set<string>` of addresses where `unsubscribed === true`.
 * Fails closed (throws) on any HTTP error, network timeout, malformed body, missing `has_more`,
 * or stalled cursor.
 */
export async function fetchResendUnsubscribedEmails(
  options: FetchResendUnsubscribedOptions
): Promise<Set<string>> {
  if (!isPlainRecord(options)) {
    throw new Error('Resend unsubscribe fetch options must be a plain object.');
  }
  const apiKey = validateResendApiKey(ownProp(options, 'resendApiKey'));
  const audienceId = validateResendAudienceId(ownProp(options, 'audienceId'));
  const fetchFn =
    readOptionalOwnFunction<typeof fetch>(options, 'fetchImpl', 'options.fetchImpl', false) ??
    globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch implementation must be a function.');
  }
  const timeoutMs = clampTimeoutMs(ownProp(options, 'timeoutMs'));
  const rawMaxPages = ownProp(options, 'maxPages');
  const maxPages =
    typeof rawMaxPages === 'number' && Number.isSafeInteger(rawMaxPages) && rawMaxPages >= 1
      ? Math.min(rawMaxPages, MAX_RESEND_SUPPRESSION_PAGES)
      : MAX_RESEND_SUPPRESSION_PAGES;

  const unsubscribed = new Set<string>();
  const seenCursors = new Set<string>();
  let afterCursor: string | null = null;
  let pagesFetched = 0;

  for (;;) {
    pagesFetched += 1;
    if (pagesFetched > maxPages) {
      throw new Error(`Resend audience contacts exceeded maxPages (${maxPages}).`);
    }

    const query =
      afterCursor === null ? '?limit=100' : `?limit=100&after=${encodeURIComponent(afterCursor)}`;
    const url = `${RESEND_API_BASE_URL}/audiences/${encodeURIComponent(audienceId)}/contacts${query}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let rawBody: string;
    try {
      let response: unknown;
      try {
        response = await fetchFn(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
          redirect: 'error',
        });
      } catch (err) {
        throw normalizeThrownFetchError(err, 'Resend GET /audiences/contacts request failed.');
      }

      const readResult = await readResendResponseBody(
        response,
        'GET /audiences/contacts',
        controller.signal,
        { secretsToRedact: [apiKey] }
      );
      rawBody = readResult.rawBody;
    } finally {
      clearTimeout(timer);
    }

    const page = parseResendContactsPage(rawBody);
    for (let i = 0; i < page.unsubscribedEmails.length; i += 1) {
      unsubscribed.add(page.unsubscribedEmails[i]!);
    }

    if (!page.hasMore) {
      break;
    }

    const rawNextCursor = page.lastId ?? '';
    if (
      !rawNextCursor ||
      rawNextCursor.length > 128 ||
      /[\s\p{Cc}\p{Cf}]/u.test(rawNextCursor) ||
      toWellFormedUtf16(rawNextCursor) !== rawNextCursor ||
      seenCursors.has(rawNextCursor)
    ) {
      throw new Error(
        'Resend GET /audiences/contacts indicated has_more without an advancing cursor id.'
      );
    }
    seenCursors.add(rawNextCursor);
    afterCursor = rawNextCursor;
  }

  return unsubscribed;
}
