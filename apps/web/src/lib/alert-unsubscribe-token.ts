import { createHmac, timingSafeEqual } from 'node:crypto';

export const ALERT_UNSUBSCRIBE_TOKEN_VERSION = 'v1';
export const ALERT_UNSUBSCRIBE_SIGNING_PREFIX = 'rate-alert-unsub-v1.';
export const MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH = 2048;
export const MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES = 32;
export const MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES = 1024;
const DEFAULT_ALERT_UNSUBSCRIBE_TTL_SEC = 7_776_000; // 90 days

export interface AlertUnsubscribeTokenPayload {
  v: 1;
  aid: string;
  email: string;
  mid: string;
  iat: number;
  exp: number;
}

export interface SignAlertUnsubscribeTokenInput {
  aid: string;
  email: string;
  mid: string;
  iat: number;
  exp?: number;
}

type AlertUnsubscribeVerifyErrorCode =
  | 'SECRET_UNCONFIGURED'
  | 'MALFORMED_TOKEN'
  | 'INVALID_SIGNATURE'
  | 'INVALID_PAYLOAD'
  | 'TOKEN_EXPIRED';

export type AlertUnsubscribeVerifyResult =
  | { ok: true; payload: AlertUnsubscribeTokenPayload }
  | {
      ok: false;
      code: AlertUnsubscribeVerifyErrorCode;
      error: string;
    };

const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_EMAIL_PART_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_CHAR_RE = /^[a-z0-9.-]+$/;
const DOMAIN_LABEL_RE = /^[a-z0-9-]+$/;
const ALLOWED_PAYLOAD_KEYS = new Set([
  'v',
  'aid',
  'email',
  'mid',
  'iat',
  'exp',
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
  // Allow plain-prototype objects (e.g. Object.create({ ... })); own keys are
  // still read exclusively via readOwnProp, while Date/Map/Set/class instances are rejected.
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

/**
 * Validates `RATE_ALERT_UNSUBSCRIBE_SECRET` without mutating surrounding bytes,
 * matching `@repo/crawlers` (`apps/importer`) byte-for-byte: rejects lone UTF-16
 * surrogates, control characters, leading/trailing whitespace, or byte length
 * outside `[32, 1024]`.
 */
export function normalizeAlertUnsubscribeSecret(
  secret: unknown
): string | null {
  if (typeof secret !== 'string' || secret.length === 0) return null;
  if (HAS_LONE_SURROGATE_RE.test(secret)) {
    return null;
  }
  if (secret !== secret.trim() || /\p{Cc}/u.test(secret)) {
    return null;
  }
  const byteLength = Buffer.byteLength(secret, 'utf8');
  if (
    byteLength < MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES ||
    byteLength > MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES
  ) {
    return null;
  }
  return secret;
}

function isValidNormalizedAlertEmail(email: unknown): email is string {
  if (
    typeof email !== 'string' ||
    email.length < 3 ||
    email.length > 254 ||
    email !== email.toLowerCase() ||
    /[\s\p{Cc}]/u.test(email)
  ) {
    return false;
  }
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex > 64 || email.indexOf('@', atIndex + 1) !== -1) {
    return false;
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (
    !local ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !LOCAL_EMAIL_PART_RE.test(local)
  ) {
    return false;
  }
  if (
    domain.length < 3 ||
    domain.length > 253 ||
    !domain.includes('.') ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.includes('..') ||
    !DOMAIN_CHAR_RE.test(domain)
  ) {
    return false;
  }
  const labels = domain.split('.');
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i]!;
    if (
      label.length < 1 ||
      label.length > 63 ||
      label.startsWith('-') ||
      label.endsWith('-') ||
      !DOMAIN_LABEL_RE.test(label)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Signs a canonical `v1.<payloadB64>.<sigB64>` RFC 8058 unsubscribe token
 * matching `@repo/crawlers` (`apps/importer/src/shopee/alert-unsubscribe-token.ts`)
 * byte-for-byte (key order: `v`, `aid`, `email`, `mid`, `iat`, `exp`).
 */
export function signAlertUnsubscribeToken(
  input: SignAlertUnsubscribeTokenInput,
  secret: string
): string {
  const cleanSecret = normalizeAlertUnsubscribeSecret(secret);
  if (!cleanSecret) {
    throw new Error(
      `RATE_ALERT_UNSUBSCRIBE_SECRET must be ${MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES}..${MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES} UTF-8 bytes with no control characters or surrounding whitespace`
    );
  }
  if (!isPlainRecord(input)) {
    throw new Error('Invalid alert unsubscribe token input');
  }
  const aidProp = readOwnProp(input, 'aid');
  const midProp = readOwnProp(input, 'mid');
  const emailProp = readOwnProp(input, 'email');
  const iatProp = readOwnProp(input, 'iat');
  const expProp = readOwnProp(input, 'exp');
  if (
    !aidProp.ok ||
    !midProp.ok ||
    !emailProp.ok ||
    !iatProp.ok ||
    !expProp.ok
  ) {
    throw new Error('Invalid alert unsubscribe token input');
  }
  const rawAid = aidProp.value;
  const rawMid = midProp.value;
  const rawEmail = emailProp.value;
  const iat = iatProp.value;
  const rawExp = expProp.value;

  const aid = typeof rawAid === 'string' ? rawAid.trim().toLowerCase() : '';
  const mid = typeof rawMid === 'string' ? rawMid.trim().toLowerCase() : '';
  const email =
    typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';

  if (!UUID_RE.test(aid)) {
    throw new Error('Invalid alert UUID (aid)');
  }
  if (!UUID_RE.test(mid)) {
    throw new Error('Invalid master product UUID (mid)');
  }
  if (!isValidNormalizedAlertEmail(email)) {
    throw new Error('Invalid subscriber email');
  }
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) {
    throw new Error('Invalid issued-at timestamp (iat)');
  }
  const exp =
    rawExp === undefined ? iat + DEFAULT_ALERT_UNSUBSCRIBE_TTL_SEC : rawExp;
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= iat) {
    throw new Error('Invalid expiration timestamp (exp must exceed iat)');
  }

  // Exact key order locked for cross-package interoperability (#1874, #1875).
  const payload: AlertUnsubscribeTokenPayload = {
    v: 1,
    aid,
    email,
    mid,
    iat,
    exp,
  };
  const payloadJson = JSON.stringify(payload);
  const payloadB64 = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', cleanSecret)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest('base64url');
  return `${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function parsePrototypeSafePayload(
  payloadBytes: Buffer
): AlertUnsubscribeTokenPayload | null {
  let jsonText: string;
  try {
    jsonText = UTF8_FATAL_DECODER.decode(payloadBytes);
  } catch {
    return null;
  }
  if (
    !jsonText ||
    jsonText.length > MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH ||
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
    parsedMemberCount !== ALLOWED_PAYLOAD_KEYS.size ||
    !isPlainRecord(raw)
  ) {
    return null;
  }

  const keys = Object.keys(raw);
  if (keys.length !== ALLOWED_PAYLOAD_KEYS.size) {
    return null;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!ALLOWED_PAYLOAD_KEYS.has(keys[i]!)) {
      return null;
    }
  }

  const vProp = readOwnProp(raw, 'v');
  const aidProp = readOwnProp(raw, 'aid');
  const midProp = readOwnProp(raw, 'mid');
  const emailProp = readOwnProp(raw, 'email');
  const iatProp = readOwnProp(raw, 'iat');
  const expProp = readOwnProp(raw, 'exp');
  if (
    !vProp.ok ||
    !aidProp.ok ||
    !midProp.ok ||
    !emailProp.ok ||
    !iatProp.ok ||
    !expProp.ok
  ) {
    return null;
  }
  const v = vProp.value;
  const aid = aidProp.value;
  const mid = midProp.value;
  const email = emailProp.value;
  const iat = iatProp.value;
  const exp = expProp.value;

  if (v !== 1) return null;
  if (typeof aid !== 'string' || !UUID_RE.test(aid)) return null;
  if (typeof mid !== 'string' || !UUID_RE.test(mid)) return null;
  if (!isValidNormalizedAlertEmail(email)) return null;
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) {
    return null;
  }
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= iat) {
    return null;
  }

  const canonicalPayload: AlertUnsubscribeTokenPayload = {
    v: 1,
    aid: aid.toLowerCase(),
    email,
    mid: mid.toLowerCase(),
    iat,
    exp,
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
 * Verifies a stateless HMAC-SHA256 `v1.<payloadB64>.<sigB64>` unsubscribe token
 * in constant time and checks token expiration (`nowSec <= exp`).
 */
export function verifyAlertUnsubscribeToken(
  token: unknown,
  secret: unknown,
  options?: { nowSec?: number }
): AlertUnsubscribeVerifyResult {
  const cleanSecret = normalizeAlertUnsubscribeSecret(secret);
  if (!cleanSecret) {
    return {
      ok: false,
      code: 'SECRET_UNCONFIGURED',
      error: 'Unsubscribe verification is not configured',
    };
  }

  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH ||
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
    version !== ALERT_UNSUBSCRIBE_TOKEN_VERSION ||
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
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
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

  const payload = parsePrototypeSafePayload(payloadBytes);
  if (!payload) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      error: 'Invalid unsubscribe token payload',
    };
  }

  let nowSec: number;
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        error: 'Invalid verification clock',
      };
    }
    const nowSecProp = readOwnProp(options, 'nowSec');
    if (!nowSecProp.ok) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        error: 'Invalid verification clock',
      };
    }
    const rawNowSec = nowSecProp.value;
    if (rawNowSec !== undefined) {
      if (typeof rawNowSec !== 'number' || !Number.isFinite(rawNowSec)) {
        return {
          ok: false,
          code: 'INVALID_PAYLOAD',
          error: 'Invalid verification clock',
        };
      }
      const floored = Math.floor(rawNowSec);
      nowSec = floored === 0 ? 0 : floored;
    } else {
      nowSec = Math.floor(Date.now() / 1000);
    }
  } else {
    nowSec = Math.floor(Date.now() / 1000);
  }

  if (nowSec > payload.exp) {
    return {
      ok: false,
      code: 'TOKEN_EXPIRED',
      error: 'Unsubscribe token has expired',
    };
  }

  return { ok: true, payload };
}
