import { createHmac, timingSafeEqual } from 'node:crypto';

export const EMAIL_UNSUBSCRIBE_TOKEN_VERSION = 'v1';
export const EMAIL_UNSUBSCRIBE_SIGNING_PREFIX = 'rate-email-unsub-v1.';
export const EMAIL_UNSUBSCRIBE_WEBHOOK_SIGNING_PREFIX =
  'rate-email-unsub-webhook-v1.';
export const MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH = 2048;
export const MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES = 32;
export const MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES = 1024;

export const EMAIL_UNSUBSCRIBE_PURPOSES = ['onboarding', 'marketing'] as const;
export type EmailUnsubscribePurpose =
  (typeof EMAIL_UNSUBSCRIBE_PURPOSES)[number];

const PURPOSE_SET: ReadonlySet<string> = new Set(EMAIL_UNSUBSCRIBE_PURPOSES);

/**
 * Non-expiring HMAC-signed payload for Rate.vn email unsubscribe links.
 * Deliberately omits `exp` (Gmail/Yahoo require old emails to remain
 * unsubscribable) and omits email plaintext (zero PII in URLs/logs).
 */
export interface EmailUnsubscribeTokenPayload {
  v: 1;
  uid: string;
  purpose: EmailUnsubscribePurpose;
  iat: number;
}

export interface SignEmailUnsubscribeTokenInput {
  uid: string;
  purpose: EmailUnsubscribePurpose;
  iat?: number;
}

export type EmailUnsubscribeVerifyErrorCode =
  | 'SECRET_UNCONFIGURED'
  | 'MALFORMED_TOKEN'
  | 'INVALID_SIGNATURE'
  | 'INVALID_PAYLOAD';

export type EmailUnsubscribeVerifyResult =
  | { ok: true; payload: EmailUnsubscribeTokenPayload }
  | {
      ok: false;
      code: EmailUnsubscribeVerifyErrorCode;
      error: string;
    };

export interface EmailUnsubscribeWebhookPayload {
  uid: string;
  purpose: EmailUnsubscribePurpose;
  unsubscribedAt: string;
}

export interface SignEmailUnsubscribeWebhookInput {
  uid: string;
  purpose: EmailUnsubscribePurpose;
  unsubscribedAt?: string;
}

export interface SignedEmailUnsubscribeWebhook {
  payload: EmailUnsubscribeWebhookPayload;
  body: string;
  signatureHex: string;
  signatureHeader: string;
}

const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const ALLOWED_TOKEN_KEYS: ReadonlySet<string> = new Set([
  'v',
  'uid',
  'purpose',
  'iat',
]);
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
// Unpaired UTF-16 surrogate halves (stateless non-global regex for .test()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function readOwnProp(
  obj: Record<string, unknown>,
  key: string
): { ok: true; value: unknown } | { ok: false } {
  if (UNSAFE_KEYS.has(key)) return { ok: true, value: undefined };
  try {
    return {
      ok: true,
      value: Object.hasOwn(obj, key) ? obj[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function isValidPurpose(value: unknown): value is EmailUnsubscribePurpose {
  return typeof value === 'string' && PURPOSE_SET.has(value);
}

/**
 * Validates `RATE_EMAIL_UNSUBSCRIBE_SECRET` without mutating surrounding bytes:
 * rejects lone UTF-16 surrogates, control characters, leading/trailing
 * whitespace, or UTF-8 byte length outside `[32, 1024]`.
 */
export function normalizeEmailUnsubscribeSecret(
  secret: unknown
): string | null {
  if (typeof secret !== 'string' || secret.length === 0) return null;
  if (HAS_LONE_SURROGATE_RE.test(secret)) return null;
  if (secret !== secret.trim() || /\p{Cc}/u.test(secret)) return null;
  const byteLength = Buffer.byteLength(secret, 'utf8');
  if (
    byteLength < MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES ||
    byteLength > MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES
  ) {
    return null;
  }
  return secret;
}

/**
 * Signs a canonical non-expiring `v1.<payloadB64>.<sigB64>` RFC 8058
 * unsubscribe token using domain prefix `rate-email-unsub-v1.`.
 */
export function signEmailUnsubscribeToken(
  input: SignEmailUnsubscribeTokenInput,
  secret: string
): string {
  const cleanSecret = normalizeEmailUnsubscribeSecret(secret);
  if (!cleanSecret) {
    throw new Error(
      `RATE_EMAIL_UNSUBSCRIBE_SECRET must be ${MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES}..${MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES} UTF-8 bytes with no control characters or surrounding whitespace`
    );
  }
  if (!isPlainRecord(input)) {
    throw new Error('Invalid email unsubscribe token input');
  }

  const uidProp = readOwnProp(input, 'uid');
  const purposeProp = readOwnProp(input, 'purpose');
  const iatProp = readOwnProp(input, 'iat');
  if (!uidProp.ok || !purposeProp.ok || !iatProp.ok) {
    throw new Error('Invalid email unsubscribe token input');
  }

  const rawUid = uidProp.value;
  const rawPurpose = purposeProp.value;
  const rawIat = iatProp.value;

  const uid = typeof rawUid === 'string' ? rawUid.trim().toLowerCase() : '';
  if (!UUID_RE.test(uid)) {
    throw new Error('Invalid user UUID (uid)');
  }

  const purpose =
    typeof rawPurpose === 'string' ? rawPurpose.trim().toLowerCase() : '';
  if (!isValidPurpose(purpose)) {
    throw new Error('Invalid email unsubscribe purpose');
  }

  const iat = rawIat === undefined ? Math.floor(Date.now() / 1000) : rawIat;
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) {
    throw new Error('Invalid issued-at timestamp (iat)');
  }

  const payload: EmailUnsubscribeTokenPayload = {
    v: 1,
    uid,
    purpose,
    iat,
  };
  const payloadJson = JSON.stringify(payload);
  const payloadB64 = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', cleanSecret)
    .update(EMAIL_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest('base64url');
  return `${EMAIL_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function parsePrototypeSafeTokenPayload(
  payloadBytes: Buffer
): EmailUnsubscribeTokenPayload | null {
  let jsonText: string;
  try {
    jsonText = UTF8_FATAL_DECODER.decode(payloadBytes);
  } catch {
    return null;
  }
  if (
    !jsonText ||
    jsonText.length > MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(jsonText)
  ) {
    return null;
  }

  let sawForbiddenKey = false;
  let parsedMemberCount = 0;
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText, (key, value) => {
      if (key !== '') {
        parsedMemberCount += 1;
      }
      if (UNSAFE_KEYS.has(key)) {
        sawForbiddenKey = true;
        return undefined;
      }
      return value;
    });
  } catch {
    return null;
  }

  if (
    sawForbiddenKey ||
    parsedMemberCount !== ALLOWED_TOKEN_KEYS.size ||
    !isPlainRecord(raw)
  ) {
    return null;
  }

  const keys = Object.keys(raw);
  if (keys.length !== ALLOWED_TOKEN_KEYS.size) {
    return null;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!ALLOWED_TOKEN_KEYS.has(keys[i]!)) {
      return null;
    }
  }

  const vProp = readOwnProp(raw, 'v');
  const uidProp = readOwnProp(raw, 'uid');
  const purposeProp = readOwnProp(raw, 'purpose');
  const iatProp = readOwnProp(raw, 'iat');
  if (!vProp.ok || !uidProp.ok || !purposeProp.ok || !iatProp.ok) {
    return null;
  }

  const v = vProp.value;
  const uid = uidProp.value;
  const purpose = purposeProp.value;
  const iat = iatProp.value;

  if (v !== 1) return null;
  if (typeof uid !== 'string' || !UUID_RE.test(uid)) return null;
  if (!isValidPurpose(purpose)) return null;
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) {
    return null;
  }

  const canonicalPayload: EmailUnsubscribeTokenPayload = {
    v: 1,
    uid: uid.toLowerCase(),
    purpose,
    iat,
  };
  if (
    jsonText.replace(/[\t\n\r ]+/g, '').length !==
    JSON.stringify(canonicalPayload).length
  ) {
    return null;
  }
  return canonicalPayload;
}

/**
 * Verifies a stateless non-expiring HMAC-SHA256 `v1.<payloadB64>.<sigB64>`
 * email unsubscribe token in constant time.
 */
export function verifyEmailUnsubscribeToken(
  token: unknown,
  secret: unknown
): EmailUnsubscribeVerifyResult {
  const cleanSecret = normalizeEmailUnsubscribeSecret(secret);
  if (!cleanSecret) {
    return {
      ok: false,
      code: 'SECRET_UNCONFIGURED',
      error: 'Email unsubscribe verification is not configured',
    };
  }

  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(token) ||
    /[\s\p{Cc}]/u.test(token)
  ) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      error: 'Malformed unsubscribe token',
    };
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      error: 'Malformed unsubscribe token',
    };
  }

  const [version, payloadB64, sigB64] = segments;
  if (
    version !== EMAIL_UNSUBSCRIBE_TOKEN_VERSION ||
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_SEGMENT_RE.test(payloadB64) ||
    !BASE64URL_SEGMENT_RE.test(sigB64)
  ) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      error: 'Malformed unsubscribe token',
    };
  }

  const expectedSig = createHmac('sha256', cleanSecret)
    .update(EMAIL_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest();
  const providedSig = Buffer.from(sigB64, 'base64url');
  if (
    providedSig.byteLength !== expectedSig.byteLength ||
    !timingSafeEqual(providedSig, expectedSig) ||
    providedSig.toString('base64url') !== sigB64
  ) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      error: 'Invalid unsubscribe token signature',
    };
  }

  const payloadBytes = Buffer.from(payloadB64, 'base64url');
  if (
    payloadBytes.byteLength === 0 ||
    payloadBytes.toString('base64url') !== payloadB64
  ) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      error: 'Malformed unsubscribe token payload',
    };
  }

  const payload = parsePrototypeSafeTokenPayload(payloadBytes);
  if (!payload) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      error: 'Invalid unsubscribe token payload',
    };
  }

  return { ok: true, payload };
}

/**
 * Signs a `{ uid, purpose, unsubscribedAt }` webhook JSON body for the
 * `rate-email-unsubscribe` Edge Function using the separate domain prefix
 * `rate-email-unsub-webhook-v1.`.
 */
export function signEmailUnsubscribeWebhook(
  input: SignEmailUnsubscribeWebhookInput,
  secret: string
): SignedEmailUnsubscribeWebhook {
  const cleanSecret = normalizeEmailUnsubscribeSecret(secret);
  if (!cleanSecret) {
    throw new Error(
      `RATE_EMAIL_UNSUBSCRIBE_SECRET must be ${MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES}..${MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES} UTF-8 bytes with no control characters or surrounding whitespace`
    );
  }
  if (!isPlainRecord(input)) {
    throw new Error('Invalid email unsubscribe webhook input');
  }

  const uidProp = readOwnProp(input, 'uid');
  const purposeProp = readOwnProp(input, 'purpose');
  const tsProp = readOwnProp(input, 'unsubscribedAt');
  if (!uidProp.ok || !purposeProp.ok || !tsProp.ok) {
    throw new Error('Invalid email unsubscribe webhook input');
  }

  const uid =
    typeof uidProp.value === 'string' ? uidProp.value.trim().toLowerCase() : '';
  if (!UUID_RE.test(uid)) {
    throw new Error('Invalid user UUID (uid)');
  }

  const purpose =
    typeof purposeProp.value === 'string'
      ? purposeProp.value.trim().toLowerCase()
      : '';
  if (!isValidPurpose(purpose)) {
    throw new Error('Invalid email unsubscribe purpose');
  }

  const unsubscribedAt =
    tsProp.value === undefined
      ? new Date().toISOString()
      : typeof tsProp.value === 'string'
        ? tsProp.value.trim()
        : '';
  if (
    !unsubscribedAt ||
    HAS_LONE_SURROGATE_RE.test(unsubscribedAt) ||
    !ISO_UTC_TIMESTAMP_RE.test(unsubscribedAt) ||
    Number.isNaN(Date.parse(unsubscribedAt))
  ) {
    throw new Error('Invalid unsubscribedAt ISO-8601 timestamp');
  }

  const payload: EmailUnsubscribeWebhookPayload = {
    uid,
    purpose,
    unsubscribedAt,
  };
  const body = JSON.stringify(payload);
  const signatureHex = createHmac('sha256', cleanSecret)
    .update(EMAIL_UNSUBSCRIBE_WEBHOOK_SIGNING_PREFIX + body, 'utf8')
    .digest('hex');

  return {
    payload,
    body,
    signatureHex,
    signatureHeader: `sha256=${signatureHex}`,
  };
}

/**
 * Verifies an `X-Rate-Unsubscribe-Signature: sha256=<hex>` header against a
 * raw webhook JSON body using the `rate-email-unsub-webhook-v1.` domain prefix.
 */
export function verifyEmailUnsubscribeWebhookSignature(
  body: unknown,
  signatureHeader: unknown,
  secret: unknown
): boolean {
  const cleanSecret = normalizeEmailUnsubscribeSecret(secret);
  if (!cleanSecret) return false;
  if (typeof body !== 'string' || body.length === 0) return false;
  if (
    typeof signatureHeader !== 'string' ||
    !signatureHeader.startsWith('sha256=')
  ) {
    return false;
  }
  const providedHex = signatureHeader.slice('sha256='.length).toLowerCase();
  if (!HEX_SHA256_RE.test(providedHex)) return false;

  const expectedBuf = createHmac('sha256', cleanSecret)
    .update(EMAIL_UNSUBSCRIBE_WEBHOOK_SIGNING_PREFIX + body, 'utf8')
    .digest();
  const providedBuf = Buffer.from(providedHex, 'hex');
  return (
    providedBuf.byteLength === expectedBuf.byteLength &&
    timingSafeEqual(providedBuf, expectedBuf)
  );
}
