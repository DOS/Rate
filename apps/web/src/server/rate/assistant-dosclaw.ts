import 'server-only';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { NextResponse } from 'next/server';
import { parseCookieHeader } from '@supabase/ssr';
import { z } from 'zod';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from './api-handler';
import {
  authenticateRateRequest,
  isSameOriginRequest,
  readBearerToken,
  readCookieAccessToken,
} from './request-auth';

export const DEFAULT_DOSCLAW_API_BASE_URL = 'https://api.dos.ai';
export const RATE_AI_ANON_COOKIE = 'rate_ai_anon';
export const RATE_AI_SESSION_COOKIE = 'rate_ai_sid';
export const ASSISTANT_SESSION_TOKEN_HEADER = 'x-rate-assistant-session-token';

export const MAX_ASSISTANT_BODY_BYTES = 16_384;
export const MAX_ASSISTANT_MESSAGE_LENGTH = 2_000;
export const GUEST_DAILY_MESSAGE_LIMIT = 10;
export const GUEST_DAILY_IP_MESSAGE_LIMIT = 50;
export const GUEST_MINUTE_MESSAGE_LIMIT = 5;
export const USER_DAILY_MESSAGE_LIMIT = 50;
export const USER_MINUTE_MESSAGE_LIMIT = 15;
export const ASSISTANT_CONTROL_MINUTE_LIMIT = 30;
export const ASSISTANT_CONTROL_IP_MINUTE_LIMIT = 60;
export const MAX_AGENT_STARTING_RETRY_SECONDS = 5;
export const DEFAULT_AGENT_STARTING_RETRY_SECONDS = 2;
const MAX_AGENT_STARTING_CLIENT_RETRY_SECONDS = 60;
const MAX_SESSION_COOKIE_ENTRIES = 8;
const MAX_SESSION_COOKIE_LENGTH = 2_048;

const DAY_WINDOW_MS = 86_400_000;
const MINUTE_WINDOW_MS = 60_000;
const ANON_COOKIE_MAX_AGE_SECONDS = 30 * 86_400;
const SESSION_COOKIE_MAX_AGE_SECONDS = 7 * 86_400;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const MAX_UPSTREAM_ERROR_BODY_BYTES = 8_192;
const MAX_UPSTREAM_JSON_BYTES = 262_144;
const MAX_ENV_LENGTH = 512;
const MAX_COOKIE_HEADER_LENGTH = 65_536;
const MAX_COOKIE_RECORDS = 256;
const MAX_JSON_DEPTH = 16;

const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const SESSION_ID_RE = /^ses_[A-Za-z0-9._-]{8,256}$/;
export const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ANON_ID_RE = /^[a-f0-9]{32}$/;
const HEX_SIG_RE = /^[a-f0-9]{64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const SLUG_TOKEN_RE = /^[A-Za-z0-9._-]{1,160}$/;
const CATEGORY_SLUG_RE = /^[a-z0-9-]{1,64}$/;
const FILTER_KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;
const CURSOR_TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_172_HOST_RE = /^172\.(?:1[6-9]|2\d|3[01])\./;
const CGNAT_100_HOST_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const MULTICAST_OR_RESERVED_IPV4_RE = /^(?:22[4-9]|2[34]\d|25[0-5])\./;
const PAGE_CONTEXT_OPEN_TAG_RE = /\[\/?\s*PAGE_CONTEXT_JSON\s*\]/gi;
const MESSAGE_CTRL_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]+/g;
const FORBIDDEN_JSON_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
]);

export type AssistantTier = 'guest' | 'user';

export interface AssistantCallerIdentity {
  tier: AssistantTier;
  externalUser: string;
  ipKey: string;
  setCookieHeaders: string[];
}

export interface AssistantConfig {
  agentApiKey: string;
  agentId: string;
  apiBaseUrl: string;
  hmacKey: Buffer;
}

export interface AssistantQuotaBucket {
  check(clientKey: string, now?: number): RateLimitCheckResult;
  peek?(clientKey: string, now?: number): RateLimitCheckResult;
}

class PeekableSlidingWindowRateLimiter implements AssistantQuotaBucket {
  private readonly buckets = new Map<
    string,
    { count: number; windowResetAt: number }
  >();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxBuckets: number;

  constructor(options: {
    windowMs: number;
    maxRequests: number;
    maxBuckets: number;
  }) {
    this.windowMs = Math.max(1_000, Math.min(DAY_WINDOW_MS, options.windowMs));
    this.maxRequests = Math.max(1, Math.min(100_000, options.maxRequests));
    this.maxBuckets = Math.max(1, Math.min(50_000, options.maxBuckets));
  }

  private normalizeKey(clientKey: string): string {
    return (
      (typeof clientKey === 'string'
        ? stripLoneSurrogates(clientKey)
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 128)
        : '') || 'anon'
    );
  }

  private pruneExpired(safeNow: number): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (safeNow >= bucket.windowResetAt) {
        this.buckets.delete(key);
      }
    }
  }

  public peek(clientKey: string, now = Date.now()): RateLimitCheckResult {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const normalizedKey = this.normalizeKey(clientKey);
    const existing = this.buckets.get(normalizedKey);
    if (existing && safeNow < existing.windowResetAt) {
      const resetSeconds = Math.max(
        1,
        Math.ceil((existing.windowResetAt - safeNow) / 1000)
      );
      if (existing.count >= this.maxRequests) {
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          resetSeconds,
        };
      }
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        resetSeconds,
      };
    }
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: this.maxRequests,
      resetSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
    };
  }

  public check(clientKey: string, now = Date.now()): RateLimitCheckResult {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const normalizedKey = this.normalizeKey(clientKey);
    const existing = this.buckets.get(normalizedKey);
    if (existing && safeNow < existing.windowResetAt) {
      const resetSeconds = Math.max(
        1,
        Math.ceil((existing.windowResetAt - safeNow) / 1000)
      );
      if (existing.count >= this.maxRequests) {
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          resetSeconds,
        };
      }
      existing.count += 1;
      this.buckets.delete(normalizedKey);
      this.buckets.set(normalizedKey, existing);
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        resetSeconds,
      };
    }

    if (existing) {
      this.buckets.delete(normalizedKey);
    }
    if (this.buckets.size >= this.maxBuckets) {
      this.pruneExpired(safeNow);
      while (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }
    const windowResetAt = safeNow + this.windowMs;
    this.buckets.set(normalizedKey, { count: 1, windowResetAt });
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - 1),
      resetSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
    };
  }
}

export interface AssistantQuotaLimiters {
  guestDaily: AssistantQuotaBucket;
  guestDailyIp: AssistantQuotaBucket;
  guestMinuteIp: AssistantQuotaBucket;
  userDaily: AssistantQuotaBucket;
  userMinute: AssistantQuotaBucket;
  controlMinute: AssistantQuotaBucket;
  controlMinuteIp: AssistantQuotaBucket;
}

export interface AssistantRuntimeDeps {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  resolveAuthenticatedUserId?: (request: Request) => Promise<string | null>;
  authenticateRequest?: typeof authenticateRateRequest;
  limiters?: Partial<AssistantQuotaLimiters>;
  randomAnonId?: () => string;
  randomIdempotencyKey?: () => string;
  upstreamTimeoutMs?: number;
  controlTimeoutMs?: number;
}

const DEFAULT_LIMITERS: AssistantQuotaLimiters = {
  guestDaily: new PeekableSlidingWindowRateLimiter({
    windowMs: DAY_WINDOW_MS,
    maxRequests: GUEST_DAILY_MESSAGE_LIMIT,
    maxBuckets: 20_000,
  }),
  guestDailyIp: new PeekableSlidingWindowRateLimiter({
    windowMs: DAY_WINDOW_MS,
    maxRequests: GUEST_DAILY_IP_MESSAGE_LIMIT,
    maxBuckets: 20_000,
  }),
  guestMinuteIp: new PeekableSlidingWindowRateLimiter({
    windowMs: MINUTE_WINDOW_MS,
    maxRequests: GUEST_MINUTE_MESSAGE_LIMIT,
    maxBuckets: 20_000,
  }),
  userDaily: new PeekableSlidingWindowRateLimiter({
    windowMs: DAY_WINDOW_MS,
    maxRequests: USER_DAILY_MESSAGE_LIMIT,
    maxBuckets: 20_000,
  }),
  userMinute: new PeekableSlidingWindowRateLimiter({
    windowMs: MINUTE_WINDOW_MS,
    maxRequests: USER_MINUTE_MESSAGE_LIMIT,
    maxBuckets: 20_000,
  }),
  controlMinute: new PeekableSlidingWindowRateLimiter({
    windowMs: MINUTE_WINDOW_MS,
    maxRequests: ASSISTANT_CONTROL_MINUTE_LIMIT,
    maxBuckets: 20_000,
  }),
  controlMinuteIp: new PeekableSlidingWindowRateLimiter({
    windowMs: MINUTE_WINDOW_MS,
    maxRequests: ASSISTANT_CONTROL_IP_MINUTE_LIMIT,
    maxBuckets: 20_000,
  }),
};

export function createAssistantQuotaLimiters(): AssistantQuotaLimiters {
  return {
    guestDaily: new PeekableSlidingWindowRateLimiter({
      windowMs: DAY_WINDOW_MS,
      maxRequests: GUEST_DAILY_MESSAGE_LIMIT,
      maxBuckets: 5_000,
    }),
    guestDailyIp: new PeekableSlidingWindowRateLimiter({
      windowMs: DAY_WINDOW_MS,
      maxRequests: GUEST_DAILY_IP_MESSAGE_LIMIT,
      maxBuckets: 5_000,
    }),
    guestMinuteIp: new PeekableSlidingWindowRateLimiter({
      windowMs: MINUTE_WINDOW_MS,
      maxRequests: GUEST_MINUTE_MESSAGE_LIMIT,
      maxBuckets: 5_000,
    }),
    userDaily: new PeekableSlidingWindowRateLimiter({
      windowMs: DAY_WINDOW_MS,
      maxRequests: USER_DAILY_MESSAGE_LIMIT,
      maxBuckets: 5_000,
    }),
    userMinute: new PeekableSlidingWindowRateLimiter({
      windowMs: MINUTE_WINDOW_MS,
      maxRequests: USER_MINUTE_MESSAGE_LIMIT,
      maxBuckets: 5_000,
    }),
    controlMinute: new PeekableSlidingWindowRateLimiter({
      windowMs: MINUTE_WINDOW_MS,
      maxRequests: ASSISTANT_CONTROL_MINUTE_LIMIT,
      maxBuckets: 5_000,
    }),
    controlMinuteIp: new PeekableSlidingWindowRateLimiter({
      windowMs: MINUTE_WINDOW_MS,
      maxRequests: ASSISTANT_CONTROL_IP_MINUTE_LIMIT,
      maxBuckets: 5_000,
    }),
  };
}

const ALLOWLISTED_PAGE_TYPES = [
  'home',
  'pdv',
  'product',
  'category',
  'leaderboard',
  'compare',
  'deals',
  'merchant',
  'business',
  'chain',
  'reviewer',
  'inspect',
  'other',
] as const;

const ALLOWLISTED_LOCALES = ['vi', 'en', 'cs'] as const;

const PageContextFilterValueSchema = z.union([
  z.string().max(120),
  z.number().finite(),
  z.boolean(),
]);

export const AssistantPageContextSchema = z.strictObject({
  pageType: z.enum(ALLOWLISTED_PAGE_TYPES),
  locale: z.enum(ALLOWLISTED_LOCALES).optional(),
  pathname: z.string().max(240).optional(),
  category: z.string().max(80).optional(),
  slug: z.string().max(160).optional(),
  title: z.string().max(240).optional(),
  variant: z.string().max(120).optional(),
  traySlugs: z.array(z.string().max(160)).max(8).optional(),
  filters: z
    .record(z.string().max(48), PageContextFilterValueSchema)
    .optional(),
});

export type AssistantPageContextInput = z.infer<
  typeof AssistantPageContextSchema
>;

export interface SanitizedPageContext {
  pageType: (typeof ALLOWLISTED_PAGE_TYPES)[number];
  locale?: (typeof ALLOWLISTED_LOCALES)[number];
  pathname?: string;
  category?: string;
  slug?: string;
  title?: string;
  variant?: string;
  traySlugs?: string[];
  filters?: Record<string, string | number | boolean>;
}

const CreateSessionBodySchema = z.strictObject({
  locale: z.enum(ALLOWLISTED_LOCALES).optional(),
  pageContext: AssistantPageContextSchema.optional(),
});

const SendMessageBodySchema = z.strictObject({
  sessionId: z.string().min(12).max(264),
  sessionToken: z.string().min(16).max(256).optional(),
  message: z
    .string()
    .min(1)
    .max(MAX_ASSISTANT_MESSAGE_LENGTH * 2),
  idempotencyKey: z.string().min(8).max(128).optional(),
  pageContext: AssistantPageContextSchema.optional(),
});

const InterruptBodySchema = z.strictObject({
  sessionId: z.string().min(12).max(264),
  runId: z.string().min(1).max(128),
  sessionToken: z.string().min(16).max(256).optional(),
});

function setOwnProp<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function stripTrailingSlashesLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function stripTrailingDotsLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return value.slice(0, end);
}

function readSafeHeader(request: Request, name: string): string | null {
  try {
    if (!request || typeof request !== 'object') return null;
    const headers = (request as { headers?: unknown }).headers;
    if (!headers || typeof headers !== 'object') return null;
    const getFn = (headers as { get?: unknown }).get;
    if (typeof getFn !== 'function') return null;
    const value = (getFn as (headerName: string) => unknown).call(
      headers,
      name
    );
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function readSafeAbortSignal(request: Request): AbortSignal | undefined {
  try {
    if (!request || typeof request !== 'object') return undefined;
    const signal = (request as { signal?: unknown }).signal;
    if (
      signal &&
      typeof signal === 'object' &&
      typeof (signal as { aborted?: unknown }).aborted === 'boolean' &&
      typeof (signal as { addEventListener?: unknown }).addEventListener ===
        'function'
    ) {
      return signal as AbortSignal;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readOptionalEnvResult(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'ok'; value: string } {
  const source =
    env ??
    (typeof process === 'object' && process !== null ? process.env : undefined);
  if (!source || typeof source !== 'object') return { kind: 'absent' };
  try {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      return { kind: 'absent' };
    }
    const raw = source[key];
    if (raw === undefined || raw === null) return { kind: 'absent' };
    if (typeof raw !== 'string') return { kind: 'invalid' };
    if (raw.length === 0) return { kind: 'absent' };
    if (
      raw.length > MAX_ENV_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { kind: 'invalid' };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { kind: 'absent' };
    return { kind: 'ok', value: trimmed };
  } catch {
    return { kind: 'invalid' };
  }
}

function readSafeEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string
): string {
  const result = readOptionalEnvResult(env, key);
  return result.kind === 'ok' ? result.value : '';
}

export function validateDosClawBaseUrl(rawUrl: string): string | null {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_ENV_LENGTH ||
    /[\s\p{Cc}]/u.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.endsWith('..')) return null;
  const host = stripTrailingDotsLinear(rawHost);
  if (
    !host ||
    host.startsWith('.') ||
    host.includes('..') ||
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.startsWith('[') ||
    host.includes(':') ||
    !host.includes('.')
  ) {
    return null;
  }
  if (
    IPV4_HOST_RE.test(host) &&
    (host.startsWith('0.') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      PRIVATE_172_HOST_RE.test(host) ||
      CGNAT_100_HOST_RE.test(host) ||
      MULTICAST_OR_RESERVED_IPV4_RE.test(host))
  ) {
    return null;
  }

  const normalizedPath = stripTrailingSlashesLinear(parsed.pathname);
  return `${parsed.origin}${normalizedPath}`;
}

export function resolveAssistantConfig(
  env?: Readonly<Record<string, string | undefined>>
): AssistantConfig | null {
  const agentApiKey = readSafeEnvValue(env, 'DOSCLAW_AGENT_API_KEY');
  const agentId = readSafeEnvValue(env, 'DOSCLAW_AGENT_ID');
  if (!agentApiKey || /\s/.test(agentApiKey)) {
    return null;
  }
  if (!agentId || !AGENT_ID_RE.test(agentId) || agentId.includes('..')) {
    return null;
  }

  const baseUrlOverride = readOptionalEnvResult(env, 'DOSCLAW_API_BASE_URL');
  if (baseUrlOverride.kind === 'invalid') {
    return null;
  }
  const apiBaseUrl = validateDosClawBaseUrl(
    baseUrlOverride.kind === 'ok'
      ? baseUrlOverride.value
      : DEFAULT_DOSCLAW_API_BASE_URL
  );
  if (!apiBaseUrl) {
    return null;
  }

  const explicitHmacSecret = readSafeEnvValue(
    env,
    'RATE_ASSISTANT_HMAC_SECRET'
  );
  const hmacKey = explicitHmacSecret
    ? createHash('sha256')
        .update('rate-assistant-hmac-v1:')
        .update(explicitHmacSecret, 'utf8')
        .digest()
    : createHash('sha256')
        .update('rate-assistant-hmac-v1:')
        .update(agentApiKey, 'utf8')
        .digest();

  return {
    agentApiKey,
    agentId,
    apiBaseUrl,
    hmacKey,
  };
}

function hmacHex(hmacKey: Buffer, payload: string): string {
  return createHmac('sha256', hmacKey).update(payload, 'utf8').digest('hex');
}

function constantTimeHexEquals(candidate: string, expected: string): boolean {
  if (!HEX_SIG_RE.test(candidate) || !HEX_SIG_RE.test(expected)) {
    return false;
  }
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function signAnonVisitorCookie(anonId: string, hmacKey: Buffer): string {
  const sig = hmacHex(hmacKey, `anon-v1|${anonId}`);
  return `${anonId}.${sig}`;
}

export function verifyAnonVisitorCookie(
  rawCookieValue: string | undefined,
  hmacKey: Buffer
): string | null {
  if (typeof rawCookieValue !== 'string') return null;
  const dotIdx = rawCookieValue.indexOf('.');
  if (dotIdx <= 0 || rawCookieValue.indexOf('.', dotIdx + 1) !== -1) {
    return null;
  }
  const anonId = rawCookieValue.slice(0, dotIdx);
  const sig = rawCookieValue.slice(dotIdx + 1);
  if (!ANON_ID_RE.test(anonId) || !HEX_SIG_RE.test(sig)) {
    return null;
  }
  const expected = hmacHex(hmacKey, `anon-v1|${anonId}`);
  return constantTimeHexEquals(sig, expected) ? anonId : null;
}

export function isValidAssistantSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SESSION_ID_RE.test(value) &&
    !value.includes('..')
  );
}

export function isValidAssistantRunId(value: unknown): value is string {
  return (
    typeof value === 'string' && RUN_ID_RE.test(value) && !value.includes('..')
  );
}

export function signAssistantSessionToken(
  sessionId: string,
  externalUser: string,
  hmacKey: Buffer
): string {
  return hmacHex(hmacKey, `session-v1|${externalUser}|${sessionId}`);
}

export function verifyAssistantSessionToken(
  sessionId: string,
  externalUser: string,
  candidateToken: unknown,
  hmacKey: Buffer
): boolean {
  if (
    !isValidAssistantSessionId(sessionId) ||
    typeof candidateToken !== 'string' ||
    !HEX_SIG_RE.test(candidateToken)
  ) {
    return false;
  }
  const expected = signAssistantSessionToken(sessionId, externalUser, hmacKey);
  return constantTimeHexEquals(candidateToken, expected);
}

function buildCookieHeader(
  name: string,
  value: string,
  maxAgeSeconds: number
): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSeconds}`;
}

function parseSafeCookies(request: Request): Map<string, string> {
  const result = new Map<string, string>();
  const raw = readSafeHeader(request, 'cookie');
  if (
    !raw ||
    raw.length > MAX_COOKIE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return result;
  }
  let parsed: unknown;
  try {
    parsed = parseCookieHeader(raw);
  } catch {
    return result;
  }
  if (!safeIsArray(parsed)) return result;
  const maxItems = Math.min(parsed.length, MAX_COOKIE_RECORDS);
  for (let i = 0; i < maxItems; i += 1) {
    const entry = parsed[i];
    if (!isPlainRecord(entry)) continue;
    const name = readSafeOwnProp(entry, 'name');
    const value = readSafeOwnProp(entry, 'value');
    if (
      typeof name === 'string' &&
      name.length > 0 &&
      !HAS_CONTROL_CHAR_RE.test(name) &&
      !HAS_LONE_SURROGATE_RE.test(name) &&
      typeof value === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(value)
    ) {
      result.set(name, value);
    }
  }
  return result;
}

function parseSessionCookieEntries(
  cookies: Map<string, string>
): Array<{ sessionId: string; sig: string }> {
  const raw = cookies.get(RATE_AI_SESSION_COOKIE);
  if (!raw || raw.length > MAX_SESSION_COOKIE_LENGTH) return [];
  const parts = raw.split(',');
  const limit = Math.min(parts.length, MAX_SESSION_COOKIE_ENTRIES * 2);
  const entries: Array<{ sessionId: string; sig: string }> = [];
  for (let i = 0; i < limit; i += 1) {
    const token = parts[i]?.trim();
    if (!token || token.length > 350) continue;
    const dotIdx = token.lastIndexOf('.');
    if (dotIdx <= 0) continue;
    const sid = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    if (isValidAssistantSessionId(sid) && HEX_SIG_RE.test(sig)) {
      entries.push({ sessionId: sid, sig });
    }
  }
  return entries;
}

function parseSessionCookieToken(
  cookies: Map<string, string>,
  expectedSessionId: string
): string | null {
  const entries = parseSessionCookieEntries(cookies);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.sessionId === expectedSessionId) {
      return entry.sig;
    }
  }
  return null;
}

function buildUpdatedSessionCookieValue(
  cookies: Map<string, string>,
  newSessionId: string,
  newSessionToken: string,
  externalUser: string,
  hmacKey: Buffer
): string {
  const existing = parseSessionCookieEntries(cookies);
  const retained: Array<{ sessionId: string; sig: string }> = [];
  const seen = new Set<string>([newSessionId]);
  for (const entry of existing) {
    if (seen.has(entry.sessionId)) continue;
    if (
      verifyAssistantSessionToken(
        entry.sessionId,
        externalUser,
        entry.sig,
        hmacKey
      )
    ) {
      seen.add(entry.sessionId);
      retained.push(entry);
    }
  }
  retained.push({ sessionId: newSessionId, sig: newSessionToken });
  const bounded = retained.slice(-MAX_SESSION_COOKIE_ENTRIES);
  return bounded.map((entry) => `${entry.sessionId}.${entry.sig}`).join(',');
}

function extractSessionTokenCandidate(
  request: Request,
  cookies: Map<string, string>,
  sessionId: string,
  explicitToken?: string | null
): string | null {
  const fromHeader = readSafeHeader(request, ASSISTANT_SESSION_TOKEN_HEADER);
  if (typeof fromHeader === 'string' && HEX_SIG_RE.test(fromHeader.trim())) {
    return fromHeader.trim();
  }
  if (
    typeof explicitToken === 'string' &&
    HEX_SIG_RE.test(explicitToken.trim())
  ) {
    return explicitToken.trim();
  }
  return parseSessionCookieToken(cookies, sessionId);
}

type AuthResolutionOutcome =
  | { kind: 'user'; userId: string }
  | { kind: 'none' }
  | { kind: 'auth_invalid' }
  | { kind: 'auth_unavailable' };

async function defaultResolveAuthenticatedUser(
  request: Request,
  authenticateImpl: typeof authenticateRateRequest = authenticateRateRequest
): Promise<AuthResolutionOutcome> {
  const bearer = readBearerToken(request);
  const cookies = parseSafeCookies(request);
  const cookieList = Array.from(cookies.entries()).map(([name, value]) => ({
    name,
    value,
  }));
  const accessToken =
    bearer || (await readCookieAccessToken(cookieList)) || null;
  if (!accessToken) {
    return { kind: 'none' };
  }
  try {
    // Callers already passed route-level origin checks (`isSameOriginRequest`
    // on POST, `isGetOriginAllowed` on GET). Same-origin browser GET requests
    // omit the `Origin` header, which would make `authenticateCookieSession`
    // reject with 403 CROSS_SITE; validate the extracted cookie JWT directly
    // via a synthetic Bearer request.
    const authRequest = bearer
      ? request
      : new Request('https://rate.vn/api/v1/rate/assistant', {
          headers: { authorization: `Bearer ${accessToken}` },
        });
    const auth = await authenticateImpl(authRequest, 'assistant');
    if (auth.ok && auth.userId) {
      return { kind: 'user', userId: auth.userId };
    }
    if (!auth.ok && auth.response.status >= 500) {
      return { kind: 'auth_unavailable' };
    }
    return { kind: 'auth_invalid' };
  } catch {
    return { kind: 'auth_unavailable' };
  }
}

type CallerIdentityResult =
  | { ok: true; caller: AssistantCallerIdentity }
  | { ok: false; status: number; code: string; message: string };

async function resolveCallerIdentity(
  request: Request,
  config: AssistantConfig,
  deps: AssistantRuntimeDeps,
  options?: { preserveExistingSignedInSession?: boolean }
): Promise<CallerIdentityResult> {
  let ipKey = 'anon';
  try {
    if (request && typeof request === 'object' && request.headers) {
      ipKey = extractClientRateLimitKey(request.headers);
    }
  } catch {
    ipKey = 'anon';
  }

  let authOutcome: AuthResolutionOutcome;
  if (deps.resolveAuthenticatedUserId) {
    try {
      const rawUserId = await deps.resolveAuthenticatedUserId(request);
      if (
        typeof rawUserId === 'string' &&
        rawUserId.length > 0 &&
        rawUserId.length <= 128 &&
        !/[\s\p{Cc}]/u.test(rawUserId) &&
        !HAS_LONE_SURROGATE_RE.test(rawUserId)
      ) {
        authOutcome = { kind: 'user', userId: rawUserId };
      } else {
        authOutcome = { kind: 'none' };
      }
    } catch {
      authOutcome = { kind: 'auth_unavailable' };
    }
  } else {
    authOutcome = await defaultResolveAuthenticatedUser(
      request,
      deps.authenticateRequest
    );
  }

  if (authOutcome.kind === 'auth_unavailable') {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_UNAVAILABLE',
      message:
        'Authentication verification is temporarily unavailable. Please try again.',
    };
  }

  if (authOutcome.kind === 'user') {
    const rawUserId = authOutcome.userId;
    if (
      rawUserId.length > 0 &&
      rawUserId.length <= 128 &&
      !/[\s\p{Cc}]/u.test(rawUserId) &&
      !HAS_LONE_SURROGATE_RE.test(rawUserId)
    ) {
      return {
        ok: true,
        caller: {
          tier: 'user',
          externalUser: `uid:${rawUserId}`,
          ipKey,
          setCookieHeaders: [],
        },
      };
    }
  }

  const cookies = parseSafeCookies(request);
  const existingAnonId = verifyAnonVisitorCookie(
    cookies.get(RATE_AI_ANON_COOKIE),
    config.hmacKey
  );

  // If the caller presented auth credentials on an existing-session request
  // and has no valid guest cookie, do not silently downgrade to a new guest
  // identity (which would return 403 and clear their saved session ID during
  // a transient Supabase verification error).
  if (
    authOutcome.kind === 'auth_invalid' &&
    options?.preserveExistingSignedInSession &&
    !existingAnonId
  ) {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_UNAVAILABLE',
      message:
        'Session authentication could not be verified right now. Please try again.',
    };
  }

  if (existingAnonId) {
    return {
      ok: true,
      caller: {
        tier: 'guest',
        externalUser: `anon:${existingAnonId}`,
        ipKey,
        setCookieHeaders: [],
      },
    };
  }

  const freshAnonId = deps.randomAnonId
    ? deps.randomAnonId()
    : randomBytes(16).toString('hex');
  const safeAnonId = ANON_ID_RE.test(freshAnonId)
    ? freshAnonId
    : randomBytes(16).toString('hex');
  const signedCookie = signAnonVisitorCookie(safeAnonId, config.hmacKey);

  return {
    ok: true,
    caller: {
      tier: 'guest',
      externalUser: `anon:${safeAnonId}`,
      ipKey,
      setCookieHeaders: [
        buildCookieHeader(
          RATE_AI_ANON_COOKIE,
          signedCookie,
          ANON_COOKIE_MAX_AGE_SECONDS
        ),
      ],
    },
  };
}

function buildPrivateHeaders(
  request: Request,
  extra?: Record<string, string>
): Headers {
  const headers = new Headers();
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Origin, Cookie, Authorization');

  const rawOrigin = readSafeHeader(request, 'origin');
  if (rawOrigin && isSameOriginRequest(request)) {
    headers.set('Access-Control-Allow-Origin', rawOrigin.trim());
    headers.set('Access-Control-Allow-Credentials', 'true');
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === 'string') {
        headers.set(key, value);
      }
    }
  }
  return headers;
}

function appendSetCookies(headers: Headers, setCookies: readonly string[]) {
  for (let i = 0; i < setCookies.length; i += 1) {
    const cookie = setCookies[i];
    if (cookie) {
      headers.append('Set-Cookie', cookie);
    }
  }
}

function buildJsonResponse(
  request: Request,
  status: number,
  body: Record<string, unknown>,
  options?: {
    extraHeaders?: Record<string, string>;
    setCookieHeaders?: readonly string[];
  }
): NextResponse {
  const headers = buildPrivateHeaders(request, options?.extraHeaders);
  if (options?.setCookieHeaders?.length) {
    appendSetCookies(headers, options.setCookieHeaders);
  }
  return NextResponse.json(body, { status, headers });
}

function buildErrorResponse(
  request: Request,
  status: number,
  code: string,
  message: string,
  options?: {
    details?: Record<string, unknown>;
    extraHeaders?: Record<string, string>;
    setCookieHeaders?: readonly string[];
  }
): NextResponse {
  const errorObj: Record<string, unknown> = {};
  setOwnProp(errorObj, 'code', code);
  setOwnProp(errorObj, 'message', message);
  if (options?.details) {
    for (const [key, value] of Object.entries(options.details)) {
      if (!FORBIDDEN_JSON_KEYS.has(key.toLowerCase())) {
        setOwnProp(errorObj, key, value);
      }
    }
  }
  const payload: Record<string, unknown> = {};
  setOwnProp(payload, 'ok', false);
  setOwnProp(payload, 'error', errorObj);
  return buildJsonResponse(request, status, payload, {
    extraHeaders: options?.extraHeaders,
    setCookieHeaders: options?.setCookieHeaders,
  });
}

function hasForbiddenObjectKey(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return true;
  if (safeIsArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasForbiddenObjectKey(value[i], depth + 1)) return true;
    }
    return false;
  }
  if (typeof value === 'object' && value !== null) {
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return true;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (FORBIDDEN_JSON_KEYS.has(key.toLowerCase())) {
        return true;
      }
      let child: unknown;
      try {
        child = (value as Record<string, unknown>)[key];
      } catch {
        return true;
      }
      if (hasForbiddenObjectKey(child, depth + 1)) return true;
    }
  }
  return false;
}

function neutralizeContextDelimiters(value: string): string {
  let out = value;
  for (;;) {
    const next = out.replace(PAGE_CONTEXT_OPEN_TAG_RE, '');
    if (next === out) return out;
    out = next;
  }
}

function sanitizeSlugToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeInlineText(raw, 160, false);
  if (!cleaned || cleaned.includes('..') || !SLUG_TOKEN_RE.test(cleaned)) {
    return null;
  }
  if (UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

function sanitizeCategoryToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeInlineText(raw, 64, false).toLowerCase();
  if (!cleaned || !CATEGORY_SLUG_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizePathnameToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = neutralizeContextDelimiters(
    sanitizeInlineText(raw, 240, false)
  );
  if (!cleaned) return null;
  const withoutQuery = cleaned.split(/[?#]/, 1)[0] ?? '';
  if (!withoutQuery || /\s/.test(withoutQuery) || withoutQuery.includes('\\')) {
    return null;
  }
  const segments = withoutQuery
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  if (segments.some((seg) => seg.includes('..') || !SLUG_TOKEN_RE.test(seg))) {
    return null;
  }
  return segments.length > 0 ? `/${segments.join('/')}` : '/';
}

export function sanitizePageContext(
  input: AssistantPageContextInput
): SanitizedPageContext {
  const out: SanitizedPageContext = {
    pageType: input.pageType,
  };
  if (input.locale) {
    out.locale = input.locale;
  }
  const pathname = sanitizePathnameToken(input.pathname);
  if (pathname) {
    out.pathname = pathname;
  }
  const category = sanitizeCategoryToken(input.category);
  if (category) {
    out.category = category;
  }
  const slug = sanitizeSlugToken(input.slug);
  if (slug) {
    out.slug = slug;
  }
  if (typeof input.title === 'string') {
    const cleanTitle = neutralizeContextDelimiters(
      sanitizeInlineText(input.title, 160, true)
    );
    if (cleanTitle) {
      out.title = cleanTitle;
    }
  }
  if (typeof input.variant === 'string') {
    const cleanVariant = neutralizeContextDelimiters(
      sanitizeInlineText(input.variant, 80, true)
    );
    if (cleanVariant) {
      out.variant = cleanVariant;
    }
  }
  if (safeIsArray(input.traySlugs) && input.traySlugs.length > 0) {
    const seen = new Set<string>();
    const cleanSlugs: string[] = [];
    for (let i = 0; i < input.traySlugs.length && cleanSlugs.length < 8; i++) {
      const token = sanitizeSlugToken(input.traySlugs[i]);
      if (token && !seen.has(token)) {
        seen.add(token);
        cleanSlugs.push(token);
      }
    }
    if (cleanSlugs.length > 0) {
      out.traySlugs = cleanSlugs;
    }
  }
  if (isPlainRecord(input.filters)) {
    const cleanFilters: Record<string, string | number | boolean> = {};
    let count = 0;
    for (const key of Object.keys(input.filters)) {
      if (count >= 12) break;
      if (
        !FILTER_KEY_RE.test(key) ||
        FORBIDDEN_JSON_KEYS.has(key.toLowerCase())
      ) {
        continue;
      }
      const rawVal = readSafeOwnProp(input.filters, key);
      if (typeof rawVal === 'string') {
        const cleanVal = neutralizeContextDelimiters(
          sanitizeInlineText(rawVal, 80, true)
        );
        if (cleanVal) {
          setOwnProp(cleanFilters, key, cleanVal);
          count += 1;
        }
      } else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
        setOwnProp(cleanFilters, key, normalizeZero(rawVal));
        count += 1;
      } else if (typeof rawVal === 'boolean') {
        setOwnProp(cleanFilters, key, rawVal);
        count += 1;
      }
    }
    if (count > 0) {
      out.filters = cleanFilters;
    }
  }
  return out;
}

export function sanitizeUserMessage(raw: string): string {
  const bounded = sliceUtf16Safe(raw, MAX_ASSISTANT_MESSAGE_LENGTH * 2);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(/\r\n?/g, '\n')
    .replace(MESSAGE_CTRL_CHARS_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_ASSISTANT_MESSAGE_LENGTH).trim();
}

const LOCALE_LANGUAGE_NAMES: Readonly<
  Record<(typeof ALLOWLISTED_LOCALES)[number], string>
> = {
  vi: 'Vietnamese',
  en: 'English',
  cs: 'Czech',
};

const ASSISTANT_RATING_SCALE_NOTE =
  'Ratings in pageContext (including userRating and expertRating) are ALREADY on the 5-star scale (0 to 5 stars) and must NOT be divided by 2. Only MCP tool fields explicitly named *_10 (such as expert_rating_10 or expert_score_10) are converted to 5-star ratings by dividing by 2. Always display all ratings on the 5-star scale (e.g. ★ 4.6).';

export function buildFramedAssistantMessage(
  sanitizedMessage: string,
  pageContext?: SanitizedPageContext
): string {
  if (!pageContext) {
    return sanitizedMessage;
  }
  const localeLanguage =
    typeof pageContext.locale === 'string'
      ? readSafeOwnProp(LOCALE_LANGUAGE_NAMES, pageContext.locale)
      : undefined;
  const replyLanguageNote =
    typeof localeLanguage === 'string'
      ? `Reply in the user's message language; if ambiguous, match the active page locale (${pageContext.locale}, ${localeLanguage}).`
      : "Reply in the user's message language.";
  const framedContext = {
    ...pageContext,
    ratingScale: '5-star' as const,
    ratingScaleNote: ASSISTANT_RATING_SCALE_NOTE,
    replyLanguageNote,
  };
  const serializedContext = JSON.stringify(framedContext);
  return `[PAGE_CONTEXT_JSON]\n${serializedContext}\n[/PAGE_CONTEXT_JSON]\n\n${sanitizedMessage}`;
}

function sanitizeUpstreamJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) return null;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'string') {
    return stripLoneSurrogates(value);
  }
  if (safeIsArray(value)) {
    const out: unknown[] = [];
    const limit = Math.min(value.length, 200);
    for (let i = 0; i < limit; i += 1) {
      out.push(sanitizeUpstreamJsonValue(value[i], depth + 1));
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value);
    const limit = Math.min(keys.length, 100);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i]!;
      if (FORBIDDEN_JSON_KEYS.has(key.toLowerCase())) continue;
      const child = readSafeOwnProp(value, key);
      if (child === undefined) continue;
      setOwnProp(out, key, sanitizeUpstreamJsonValue(child, depth + 1));
    }
    return out;
  }
  return null;
}

async function readOptionalBoundedJsonBody(
  request: Request,
  maxBytes: number
): Promise<
  | { kind: 'empty' }
  | { kind: 'too_large' }
  | { kind: 'invalid_json' }
  | { kind: 'ok'; value: unknown }
> {
  const rawContentLength = readSafeHeader(request, 'content-length');
  if (rawContentLength !== null && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }
  let rawText = '';
  try {
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          if (!(step.value instanceof Uint8Array)) {
            await reader.cancel().catch(() => {});
            return { kind: 'invalid_json' };
          }
          total += step.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { kind: 'too_large' };
          }
          chunks.push(step.value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release error.
        }
      }
      if (total === 0) {
        return { kind: 'empty' };
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(combined);
    } else {
      rawText = await request.text();
      if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
        return { kind: 'too_large' };
      }
    }
  } catch {
    return { kind: 'invalid_json' };
  }

  if (rawText.trim() === '') {
    return { kind: 'empty' };
  }
  try {
    return { kind: 'ok', value: JSON.parse(rawText) };
  } catch {
    return { kind: 'invalid_json' };
  }
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string | null> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (!res.body) {
    try {
      const text = await res.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
      return text;
    } catch {
      return null;
    }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return null;
      }
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        return null;
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    return null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release error.
    }
  }
  if (signal?.aborted) {
    return null;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function parseRawRetryAfterSeconds(rawHeader: string | null): number | null {
  if (!rawHeader) return null;
  const trimmed = rawHeader.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return null;
}

function parseRetryAfterSeconds(
  rawHeader: string | null,
  fallback = DEFAULT_AGENT_STARTING_RETRY_SECONDS,
  maxSeconds = MAX_AGENT_STARTING_RETRY_SECONDS
): number {
  const parsed = parseRawRetryAfterSeconds(rawHeader);
  if (parsed !== null) {
    return Math.min(parsed, maxSeconds);
  }
  return fallback;
}

function isAgentStartingPayload(rawText: string | null): boolean {
  if (!rawText) return false;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainRecord(parsed)) return false;
    const topCode = readSafeOwnProp(parsed, 'code');
    if (topCode === 'agent_starting') return true;
    const errProp = readSafeOwnProp(parsed, 'error');
    if (errProp === 'agent_starting') return true;
    if (isPlainRecord(errProp)) {
      const nestedCode = readSafeOwnProp(errProp, 'code');
      if (nestedCode === 'agent_starting') return true;
      const nestedType = readSafeOwnProp(errProp, 'type');
      if (nestedType === 'agent_starting') return true;
    }
  } catch {
    return false;
  }
  return false;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createLinkedAbortController(
  clientSignal: AbortSignal | null | undefined,
  timeoutMs: number
): {
  controller: AbortController;
  cleanup: () => void;
  isTimedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onClientAbort = () => {
    controller.abort(clientSignal?.reason ?? new Error('Client disconnected'));
  };
  if (clientSignal) {
    if (clientSignal.aborted) {
      onClientAbort();
    } else {
      clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Upstream timeout'));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    if (clientSignal) {
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  };
  return { controller, cleanup, isTimedOut: () => timedOut };
}

function isGetOriginAllowed(request: Request): boolean {
  const rawOrigin = readSafeHeader(request, 'origin');
  if (rawOrigin !== null && !isSameOriginRequest(request)) {
    return false;
  }
  const secFetchSite = readSafeHeader(request, 'sec-fetch-site')
    ?.trim()
    .toLowerCase();
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none'
  ) {
    return false;
  }
  return true;
}

function resolveLimiters(deps: AssistantRuntimeDeps): AssistantQuotaLimiters {
  return {
    guestDaily: deps.limiters?.guestDaily ?? DEFAULT_LIMITERS.guestDaily,
    guestDailyIp: deps.limiters?.guestDailyIp ?? DEFAULT_LIMITERS.guestDailyIp,
    guestMinuteIp:
      deps.limiters?.guestMinuteIp ?? DEFAULT_LIMITERS.guestMinuteIp,
    userDaily: deps.limiters?.userDaily ?? DEFAULT_LIMITERS.userDaily,
    userMinute: deps.limiters?.userMinute ?? DEFAULT_LIMITERS.userMinute,
    controlMinute:
      deps.limiters?.controlMinute ?? DEFAULT_LIMITERS.controlMinute,
    controlMinuteIp:
      deps.limiters?.controlMinuteIp ?? DEFAULT_LIMITERS.controlMinuteIp,
  };
}

function mapUpstreamFailureResponse(
  request: Request,
  status: number,
  options?: {
    retryAfterHeader?: string | null;
    isAgentStarting?: boolean;
    setCookieHeaders?: readonly string[];
    tier?: AssistantTier;
  }
): NextResponse {
  if (status === 404) {
    return buildErrorResponse(
      request,
      404,
      'SESSION_NOT_FOUND',
      'Assistant session was not found or has expired.',
      { setCookieHeaders: options?.setCookieHeaders }
    );
  }
  if (status === 429) {
    const retryAfter = parseRetryAfterSeconds(
      options?.retryAfterHeader ?? null,
      15,
      120
    );
    const details: Record<string, unknown> = {
      retryAfterSeconds: retryAfter,
    };
    if (options?.tier) {
      details.tier = options.tier;
    }
    return buildErrorResponse(
      request,
      429,
      'UPSTREAM_RATE_LIMITED',
      'Assistant is busy right now. Please retry shortly.',
      {
        details,
        extraHeaders: { 'Retry-After': String(retryAfter) },
        setCookieHeaders: options?.setCookieHeaders,
      }
    );
  }
  if (status === 503 && options?.isAgentStarting) {
    const retryAfter = parseRetryAfterSeconds(
      options?.retryAfterHeader ?? null,
      DEFAULT_AGENT_STARTING_RETRY_SECONDS,
      MAX_AGENT_STARTING_CLIENT_RETRY_SECONDS
    );
    return buildErrorResponse(
      request,
      503,
      'AGENT_STARTING',
      'Assistant is starting up. Please retry in a few seconds.',
      {
        details: { retryAfterSeconds: retryAfter },
        extraHeaders: { 'Retry-After': String(retryAfter) },
        setCookieHeaders: options?.setCookieHeaders,
      }
    );
  }
  if (status === 401 || status === 403 || status === 503) {
    return buildErrorResponse(
      request,
      503,
      'ASSISTANT_UNAVAILABLE',
      'AI assistant is temporarily unavailable.',
      { setCookieHeaders: options?.setCookieHeaders }
    );
  }
  return buildErrorResponse(
    request,
    502,
    'UPSTREAM_ERROR',
    'AI assistant could not complete your request. Please try again.',
    { setCookieHeaders: options?.setCookieHeaders }
  );
}

export function handleAssistantOptions(
  request: Request,
  allowMethods: string
): NextResponse {
  try {
    const headers = buildPrivateHeaders(request, {
      Allow: allowMethods,
      'Access-Control-Allow-Methods': allowMethods,
      'Access-Control-Allow-Headers': `Content-Type, Authorization, Idempotency-Key, ${ASSISTANT_SESSION_TOKEN_HEADER}`,
    });
    return new NextResponse(null, { status: 204, headers });
  } catch {
    return new NextResponse(null, {
      status: 204,
      headers: {
        'Cache-Control': 'private, no-store',
        Allow: allowMethods,
      },
    });
  }
}

export async function handleAssistantCreateSession(
  request: Request,
  deps: AssistantRuntimeDeps = {}
): Promise<NextResponse> {
  try {
    if (!request || typeof request !== 'object') {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Malformed HTTP request.'
      );
    }
    if (!isSameOriginRequest(request)) {
      return buildErrorResponse(
        request,
        403,
        'ORIGIN_NOT_ALLOWED',
        'Cross-origin requests are not allowed.'
      );
    }

    const config = resolveAssistantConfig(deps.env);
    if (!config) {
      return buildErrorResponse(
        request,
        503,
        'ASSISTANT_UNAVAILABLE',
        'AI assistant is temporarily unavailable.'
      );
    }

    const callerResult = await resolveCallerIdentity(request, config, deps);
    if (!callerResult.ok) {
      return buildErrorResponse(
        request,
        callerResult.status,
        callerResult.code,
        callerResult.message
      );
    }
    const caller = callerResult.caller;
    const limiters = resolveLimiters(deps);
    const nowMs = deps.now ? deps.now() : Date.now();
    const controlKey = `${caller.externalUser}:${caller.ipKey}`;
    const controlPeek = limiters.controlMinute.peek
      ? limiters.controlMinute.peek(controlKey, nowMs)
      : null;
    if (controlPeek && !controlPeek.allowed) {
      return buildErrorResponse(
        request,
        429,
        'RATE_LIMITED',
        'Too many assistant session requests. Please try again shortly.',
        {
          details: {
            tier: caller.tier,
            limitPerDay:
              caller.tier === 'guest'
                ? GUEST_DAILY_MESSAGE_LIMIT
                : USER_DAILY_MESSAGE_LIMIT,
            loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
            retryAfterSeconds: controlPeek.resetSeconds,
          },
          extraHeaders: {
            ...buildRateLimitHeaders(controlPeek),
            'Retry-After': String(controlPeek.resetSeconds),
          },
          setCookieHeaders: caller.setCookieHeaders,
        }
      );
    }
    if (caller.tier === 'guest') {
      const ipControlCheck = limiters.controlMinuteIp.check(
        caller.ipKey,
        nowMs
      );
      if (!ipControlCheck.allowed) {
        return buildErrorResponse(
          request,
          429,
          'RATE_LIMITED',
          'Too many assistant session requests from this network. Please try again shortly.',
          {
            details: {
              tier: caller.tier,
              limitPerDay: GUEST_DAILY_MESSAGE_LIMIT,
              loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
              retryAfterSeconds: ipControlCheck.resetSeconds,
            },
            extraHeaders: {
              ...buildRateLimitHeaders(ipControlCheck),
              'Retry-After': String(ipControlCheck.resetSeconds),
            },
            setCookieHeaders: caller.setCookieHeaders,
          }
        );
      }
    }
    const controlCheck = limiters.controlMinute.check(controlKey, nowMs);
    if (!controlCheck.allowed) {
      return buildErrorResponse(
        request,
        429,
        'RATE_LIMITED',
        'Too many assistant session requests. Please try again shortly.',
        {
          details: {
            tier: caller.tier,
            limitPerDay:
              caller.tier === 'guest'
                ? GUEST_DAILY_MESSAGE_LIMIT
                : USER_DAILY_MESSAGE_LIMIT,
            loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
            retryAfterSeconds: controlCheck.resetSeconds,
          },
          extraHeaders: {
            ...buildRateLimitHeaders(controlCheck),
            'Retry-After': String(controlCheck.resetSeconds),
          },
          setCookieHeaders: caller.setCookieHeaders,
        }
      );
    }

    const rawContentType = readSafeHeader(request, 'content-type');
    if (rawContentType && rawContentType.toLowerCase().includes('json')) {
      const bodyResult = await readOptionalBoundedJsonBody(
        request,
        MAX_ASSISTANT_BODY_BYTES
      );
      if (bodyResult.kind === 'too_large') {
        return buildErrorResponse(
          request,
          413,
          'PAYLOAD_TOO_LARGE',
          'Request body exceeds maximum size.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      if (bodyResult.kind === 'invalid_json') {
        return buildErrorResponse(
          request,
          400,
          'INVALID_JSON',
          'Request body must be valid JSON.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      if (bodyResult.kind === 'ok') {
        if (
          !isPlainRecord(bodyResult.value) ||
          hasForbiddenObjectKey(bodyResult.value)
        ) {
          return buildErrorResponse(
            request,
            400,
            'INVALID_REQUEST',
            'Invalid request payload.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
        const parsed = CreateSessionBodySchema.safeParse(bodyResult.value);
        if (!parsed.success) {
          return buildErrorResponse(
            request,
            400,
            'INVALID_REQUEST',
            'Invalid session creation parameters.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
      }
    }

    const clientSignal = readSafeAbortSignal(request);
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const upstreamUrl = `${config.apiBaseUrl}/v1/agent/${encodeURIComponent(config.agentId)}/sessions`;
    const { controller, cleanup, isTimedOut } = createLinkedAbortController(
      clientSignal,
      deps.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
    );

    let upstreamRes: Response;
    let rawText: string | null = null;
    try {
      try {
        upstreamRes = await fetchImpl(upstreamUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.agentApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: '{}',
          redirect: 'error',
          signal: controller.signal,
        });
      } catch {
        if (clientSignal?.aborted) {
          return buildErrorResponse(
            request,
            499,
            'CLIENT_ABORTED',
            'Request cancelled by client.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
        if (isTimedOut()) {
          return buildErrorResponse(
            request,
            504,
            'UPSTREAM_TIMEOUT',
            'AI assistant timed out while creating a session.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
        return buildErrorResponse(
          request,
          502,
          'UPSTREAM_ERROR',
          'AI assistant could not be reached while creating a session.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }

      if (!upstreamRes.ok) {
        const retryAfterHeader = upstreamRes.headers.get('retry-after');
        let starting = false;
        if (upstreamRes.status === 503) {
          const errText = await readBoundedResponseText(
            upstreamRes,
            MAX_UPSTREAM_ERROR_BODY_BYTES,
            controller.signal
          );
          if (clientSignal?.aborted) {
            return buildErrorResponse(
              request,
              499,
              'CLIENT_ABORTED',
              'Request cancelled by client.',
              { setCookieHeaders: caller.setCookieHeaders }
            );
          }
          if (isTimedOut()) {
            return buildErrorResponse(
              request,
              504,
              'UPSTREAM_TIMEOUT',
              'AI assistant timed out while reading session error response.',
              { setCookieHeaders: caller.setCookieHeaders }
            );
          }
          starting = isAgentStartingPayload(errText);
        } else {
          cancelUnreadResponseBody(upstreamRes);
        }
        return mapUpstreamFailureResponse(request, upstreamRes.status, {
          retryAfterHeader,
          isAgentStarting: starting,
          setCookieHeaders: caller.setCookieHeaders,
          tier: caller.tier,
        });
      }

      rawText = await readBoundedResponseText(
        upstreamRes,
        MAX_UPSTREAM_JSON_BYTES,
        controller.signal
      );
    } finally {
      cleanup();
    }

    if (!rawText) {
      if (clientSignal?.aborted) {
        return buildErrorResponse(
          request,
          499,
          'CLIENT_ABORTED',
          'Request cancelled by client.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      if (isTimedOut()) {
        return buildErrorResponse(
          request,
          504,
          'UPSTREAM_TIMEOUT',
          'AI assistant timed out while reading session response.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid session response.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid session response.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    const candidateSessionId = isPlainRecord(parsedBody)
      ? (readSafeOwnProp(parsedBody, 'id') ??
        readSafeOwnProp(parsedBody, 'session_id') ??
        readSafeOwnProp(parsedBody, 'sessionId'))
      : null;

    if (!isValidAssistantSessionId(candidateSessionId)) {
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid session identifier.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    const sessionToken = signAssistantSessionToken(
      candidateSessionId,
      caller.externalUser,
      config.hmacKey
    );
    const existingCookies = parseSafeCookies(request);
    const updatedSessionCookieVal = buildUpdatedSessionCookieValue(
      existingCookies,
      candidateSessionId,
      sessionToken,
      caller.externalUser,
      config.hmacKey
    );
    const sessionCookie = buildCookieHeader(
      RATE_AI_SESSION_COOKIE,
      updatedSessionCookieVal,
      SESSION_COOKIE_MAX_AGE_SECONDS
    );

    const limitPerDay =
      caller.tier === 'guest'
        ? GUEST_DAILY_MESSAGE_LIMIT
        : USER_DAILY_MESSAGE_LIMIT;

    return buildJsonResponse(
      request,
      201,
      {
        ok: true,
        data: {
          sessionId: candidateSessionId,
          sessionToken,
          tier: caller.tier,
          quota: {
            limitPerDay,
            loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
          },
        },
      },
      {
        setCookieHeaders: [...caller.setCookieHeaders, sessionCookie],
      }
    );
  } catch {
    return buildErrorResponse(
      request,
      500,
      'INTERNAL_ERROR',
      'Unexpected assistant error.'
    );
  }
}

export async function handleAssistantListEvents(
  request: Request,
  deps: AssistantRuntimeDeps = {}
): Promise<NextResponse> {
  try {
    if (!request || typeof request !== 'object') {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Malformed HTTP request.'
      );
    }
    if (!isGetOriginAllowed(request)) {
      return buildErrorResponse(
        request,
        403,
        'ORIGIN_NOT_ALLOWED',
        'Cross-origin requests are not allowed.'
      );
    }

    const config = resolveAssistantConfig(deps.env);
    if (!config) {
      return buildErrorResponse(
        request,
        503,
        'ASSISTANT_UNAVAILABLE',
        'AI assistant is temporarily unavailable.'
      );
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid request URL.'
      );
    }

    const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    if (!isValidAssistantSessionId(sessionId)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid or missing sessionId parameter.'
      );
    }

    const rawLimit = url.searchParams.get('limit');
    let limit = 50;
    if (rawLimit !== null && rawLimit.trim() !== '') {
      if (!/^\d{1,3}$/.test(rawLimit.trim())) {
        return buildErrorResponse(
          request,
          400,
          'INVALID_REQUEST',
          'Invalid limit parameter.'
        );
      }
      const parsedLimit = Number.parseInt(rawLimit.trim(), 10);
      if (parsedLimit < 1 || parsedLimit > 100) {
        return buildErrorResponse(
          request,
          400,
          'INVALID_REQUEST',
          'limit must be between 1 and 100.'
        );
      }
      limit = parsedLimit;
    }

    const rawAfter = url.searchParams.get('after')?.trim() ?? '';
    if (rawAfter && !CURSOR_TOKEN_RE.test(rawAfter)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid after cursor parameter.'
      );
    }

    const callerResult = await resolveCallerIdentity(request, config, deps, {
      preserveExistingSignedInSession: true,
    });
    if (!callerResult.ok) {
      return buildErrorResponse(
        request,
        callerResult.status,
        callerResult.code,
        callerResult.message
      );
    }
    const caller = callerResult.caller;
    const limiters = resolveLimiters(deps);
    const nowMs = deps.now ? deps.now() : Date.now();
    const controlCheck = limiters.controlMinute.check(
      `${caller.externalUser}:${caller.ipKey}`,
      nowMs
    );
    if (!controlCheck.allowed) {
      return buildErrorResponse(
        request,
        429,
        'RATE_LIMITED',
        'Too many assistant event requests. Please try again shortly.',
        {
          details: {
            tier: caller.tier,
            limitPerDay:
              caller.tier === 'guest'
                ? GUEST_DAILY_MESSAGE_LIMIT
                : USER_DAILY_MESSAGE_LIMIT,
            loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
            retryAfterSeconds: controlCheck.resetSeconds,
          },
          extraHeaders: {
            ...buildRateLimitHeaders(controlCheck),
            'Retry-After': String(controlCheck.resetSeconds),
          },
        }
      );
    }

    const cookies = parseSafeCookies(request);
    // Never accept session tokens in GET URL query parameters (avoids log/Referer leaks).
    const tokenCandidate = extractSessionTokenCandidate(
      request,
      cookies,
      sessionId
    );
    if (
      !verifyAssistantSessionToken(
        sessionId,
        caller.externalUser,
        tokenCandidate,
        config.hmacKey
      )
    ) {
      return buildErrorResponse(
        request,
        403,
        'SESSION_OWNERSHIP_INVALID',
        'Session ownership verification failed.'
      );
    }

    const clientSignal = readSafeAbortSignal(request);
    const upstreamParams = new URLSearchParams();
    upstreamParams.set('limit', String(limit));
    if (rawAfter) {
      upstreamParams.set('after', rawAfter);
    }
    const upstreamUrl = `${config.apiBaseUrl}/v1/agent/${encodeURIComponent(config.agentId)}/sessions/${encodeURIComponent(sessionId)}/events?${upstreamParams.toString()}`;
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const { controller, cleanup, isTimedOut } = createLinkedAbortController(
      clientSignal,
      deps.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
    );

    let upstreamRes: Response;
    let rawText: string | null = null;
    try {
      try {
        upstreamRes = await fetchImpl(upstreamUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${config.agentApiKey}`,
            Accept: 'application/json',
          },
          redirect: 'error',
          signal: controller.signal,
        });
      } catch {
        if (clientSignal?.aborted) {
          return buildErrorResponse(
            request,
            499,
            'CLIENT_ABORTED',
            'Request cancelled by client.'
          );
        }
        if (isTimedOut()) {
          return buildErrorResponse(
            request,
            504,
            'UPSTREAM_TIMEOUT',
            'AI assistant timed out while loading session events.'
          );
        }
        return buildErrorResponse(
          request,
          502,
          'UPSTREAM_ERROR',
          'AI assistant could not be reached while loading session events.'
        );
      }

      if (!upstreamRes.ok) {
        const retryAfterHeader = upstreamRes.headers.get('retry-after');
        let starting = false;
        if (upstreamRes.status === 503) {
          const errText = await readBoundedResponseText(
            upstreamRes,
            MAX_UPSTREAM_ERROR_BODY_BYTES,
            controller.signal
          );
          if (clientSignal?.aborted) {
            return buildErrorResponse(
              request,
              499,
              'CLIENT_ABORTED',
              'Request cancelled by client.'
            );
          }
          if (isTimedOut()) {
            return buildErrorResponse(
              request,
              504,
              'UPSTREAM_TIMEOUT',
              'AI assistant timed out while reading session error response.'
            );
          }
          starting = isAgentStartingPayload(errText);
        } else {
          cancelUnreadResponseBody(upstreamRes);
        }
        return mapUpstreamFailureResponse(request, upstreamRes.status, {
          retryAfterHeader,
          isAgentStarting: starting,
          tier: caller.tier,
        });
      }

      rawText = await readBoundedResponseText(
        upstreamRes,
        MAX_UPSTREAM_JSON_BYTES,
        controller.signal
      );
    } finally {
      cleanup();
    }

    if (!rawText) {
      if (clientSignal?.aborted) {
        return buildErrorResponse(
          request,
          499,
          'CLIENT_ABORTED',
          'Request cancelled by client.'
        );
      }
      if (isTimedOut()) {
        return buildErrorResponse(
          request,
          504,
          'UPSTREAM_TIMEOUT',
          'AI assistant timed out while reading session events.'
        );
      }
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid events response.'
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid events response.'
      );
    }

    const rawEvents = isPlainRecord(parsedBody)
      ? (readSafeOwnProp(parsedBody, 'data') ??
        readSafeOwnProp(parsedBody, 'events'))
      : safeIsArray(parsedBody)
        ? parsedBody
        : [];
    const rawTruncated = isPlainRecord(parsedBody)
      ? readSafeOwnProp(parsedBody, 'truncated')
      : undefined;
    const safeEvents = safeIsArray(rawEvents)
      ? sanitizeUpstreamJsonValue(rawEvents)
      : [];

    const responseData: Record<string, unknown> = {
      sessionId,
      tier: caller.tier,
      events: safeEvents,
    };
    if (typeof rawTruncated === 'boolean') {
      responseData.truncated = rawTruncated;
    }

    return buildJsonResponse(request, 200, {
      ok: true,
      data: responseData,
    });
  } catch {
    return buildErrorResponse(
      request,
      500,
      'INTERNAL_ERROR',
      'Unexpected assistant error.'
    );
  }
}

export async function handleAssistantSendMessage(
  request: Request,
  deps: AssistantRuntimeDeps = {}
): Promise<NextResponse | Response> {
  try {
    if (!request || typeof request !== 'object') {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Malformed HTTP request.'
      );
    }
    if (!isSameOriginRequest(request)) {
      return buildErrorResponse(
        request,
        403,
        'ORIGIN_NOT_ALLOWED',
        'Cross-origin requests are not allowed.'
      );
    }

    const config = resolveAssistantConfig(deps.env);
    if (!config) {
      return buildErrorResponse(
        request,
        503,
        'ASSISTANT_UNAVAILABLE',
        'AI assistant is temporarily unavailable.'
      );
    }

    const bodyResult = await readBoundedJsonBody(
      request,
      MAX_ASSISTANT_BODY_BYTES
    );
    if (bodyResult.tooLarge) {
      return buildErrorResponse(
        request,
        413,
        'PAYLOAD_TOO_LARGE',
        'Request body exceeds maximum size.'
      );
    }
    if (bodyResult.value === null || !isPlainRecord(bodyResult.value)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_JSON',
        'Request body must be a valid JSON object.'
      );
    }
    if (hasForbiddenObjectKey(bodyResult.value)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid request payload.'
      );
    }

    const parsed = SendMessageBodySchema.safeParse(bodyResult.value);
    if (!parsed.success) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid message payload.'
      );
    }

    const { sessionId, sessionToken, pageContext } = parsed.data;
    if (!isValidAssistantSessionId(sessionId)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid sessionId format.'
      );
    }

    const sanitizedMessage = sanitizeUserMessage(parsed.data.message);
    if (!sanitizedMessage) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Message must not be empty.'
      );
    }

    const headerIdem = readSafeHeader(request, 'idempotency-key')?.trim();
    const rawIdem = parsed.data.idempotencyKey ?? headerIdem;
    if (rawIdem && !IDEMPOTENCY_KEY_RE.test(rawIdem)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid Idempotency-Key format.'
      );
    }
    const idempotencyKey =
      rawIdem ||
      (deps.randomIdempotencyKey ? deps.randomIdempotencyKey() : randomUUID());

    const callerResult = await resolveCallerIdentity(request, config, deps, {
      preserveExistingSignedInSession: true,
    });
    if (!callerResult.ok) {
      return buildErrorResponse(
        request,
        callerResult.status,
        callerResult.code,
        callerResult.message
      );
    }
    const caller = callerResult.caller;
    const cookies = parseSafeCookies(request);
    const tokenCandidate = extractSessionTokenCandidate(
      request,
      cookies,
      sessionId,
      sessionToken
    );
    if (
      !verifyAssistantSessionToken(
        sessionId,
        caller.externalUser,
        tokenCandidate,
        config.hmacKey
      )
    ) {
      return buildErrorResponse(
        request,
        403,
        'SESSION_OWNERSHIP_INVALID',
        'Session ownership verification failed.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    const limiters = resolveLimiters(deps);
    const nowMs = deps.now ? deps.now() : Date.now();
    const limitPerDay =
      caller.tier === 'guest'
        ? GUEST_DAILY_MESSAGE_LIMIT
        : USER_DAILY_MESSAGE_LIMIT;

    const buildQuotaExceededResponse = (
      checkResult: RateLimitCheckResult,
      message: string
    ) =>
      buildErrorResponse(request, 429, 'RATE_LIMITED', message, {
        details: {
          tier: caller.tier,
          limitPerDay,
          loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
          retryAfterSeconds: checkResult.resetSeconds,
        },
        extraHeaders: {
          ...buildRateLimitHeaders(checkResult),
          'Retry-After': String(checkResult.resetSeconds),
        },
        setCookieHeaders: caller.setCookieHeaders,
      });

    let dailyCheck: RateLimitCheckResult;
    if (caller.tier === 'guest') {
      const dailyPeek = limiters.guestDaily.peek?.(caller.externalUser, nowMs);
      if (dailyPeek && !dailyPeek.allowed) {
        return buildQuotaExceededResponse(
          dailyPeek,
          'Daily guest message limit reached. Sign in with DOS.Me to unlock 50 messages per day.'
        );
      }
      const dailyIpPeek = limiters.guestDailyIp.peek?.(
        `ip:${caller.ipKey}`,
        nowMs
      );
      if (dailyIpPeek && !dailyIpPeek.allowed) {
        return buildQuotaExceededResponse(
          dailyIpPeek,
          'Daily guest message limit reached for this network. Sign in with DOS.Me to unlock 50 messages per day.'
        );
      }
      const minutePeek = limiters.guestMinuteIp.peek?.(
        `ip:${caller.ipKey}`,
        nowMs
      );
      if (minutePeek && !minutePeek.allowed) {
        return buildQuotaExceededResponse(
          minutePeek,
          'Too many messages per minute. Sign in with DOS.Me for higher limits.'
        );
      }

      const minuteCheck = limiters.guestMinuteIp.check(
        `ip:${caller.ipKey}`,
        nowMs
      );
      if (!minuteCheck.allowed) {
        return buildQuotaExceededResponse(
          minuteCheck,
          'Too many messages per minute. Sign in with DOS.Me for higher limits.'
        );
      }
      dailyCheck = limiters.guestDaily.check(caller.externalUser, nowMs);
      if (!dailyCheck.allowed) {
        return buildQuotaExceededResponse(
          dailyCheck,
          'Daily guest message limit reached. Sign in with DOS.Me to unlock 50 messages per day.'
        );
      }
      const dailyIpCheck = limiters.guestDailyIp.check(
        `ip:${caller.ipKey}`,
        nowMs
      );
      if (!dailyIpCheck.allowed) {
        return buildQuotaExceededResponse(
          dailyIpCheck,
          'Daily guest message limit reached for this network. Sign in with DOS.Me to unlock 50 messages per day.'
        );
      }
    } else {
      const dailyPeek = limiters.userDaily.peek?.(caller.externalUser, nowMs);
      if (dailyPeek && !dailyPeek.allowed) {
        return buildQuotaExceededResponse(
          dailyPeek,
          'Daily message limit reached. Please try again tomorrow.'
        );
      }
      const minutePeek = limiters.userMinute.peek?.(caller.externalUser, nowMs);
      if (minutePeek && !minutePeek.allowed) {
        return buildQuotaExceededResponse(
          minutePeek,
          'Too many messages per minute. Please wait a moment.'
        );
      }

      const minuteCheck = limiters.userMinute.check(caller.externalUser, nowMs);
      if (!minuteCheck.allowed) {
        return buildQuotaExceededResponse(
          minuteCheck,
          'Too many messages per minute. Please wait a moment.'
        );
      }
      dailyCheck = limiters.userDaily.check(caller.externalUser, nowMs);
      if (!dailyCheck.allowed) {
        return buildQuotaExceededResponse(
          dailyCheck,
          'Daily message limit reached. Please try again tomorrow.'
        );
      }
    }

    const sanitizedContext = pageContext
      ? sanitizePageContext(pageContext)
      : undefined;
    const framedContent = buildFramedAssistantMessage(
      sanitizedMessage,
      sanitizedContext
    );

    const clientSignal = readSafeAbortSignal(request);
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const sleepImpl = deps.sleep ?? defaultSleep;
    const upstreamUrl = `${config.apiBaseUrl}/v1/agent/${encodeURIComponent(config.agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`;
    const upstreamBody = JSON.stringify({
      type: 'user.message',
      content: [{ type: 'text', text: framedContent }],
    });
    const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;

    let upstreamRes: Response | null = null;
    let activeCleanup: (() => void) | null = null;
    let activeController: AbortController | null = null;
    let activeIsTimedOut: (() => boolean) | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const linked = createLinkedAbortController(clientSignal, timeoutMs);
      activeController = linked.controller;
      activeCleanup = linked.cleanup;
      activeIsTimedOut = linked.isTimedOut;

      try {
        upstreamRes = await fetchImpl(upstreamUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.agentApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'Idempotency-Key': idempotencyKey,
          },
          body: upstreamBody,
          redirect: 'error',
          signal: linked.controller.signal,
        });
      } catch {
        linked.cleanup();
        if (clientSignal?.aborted) {
          return buildErrorResponse(
            request,
            499,
            'CLIENT_ABORTED',
            'Request cancelled by client.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
        if (linked.isTimedOut()) {
          return buildErrorResponse(
            request,
            504,
            'UPSTREAM_TIMEOUT',
            'AI assistant timed out while answering your message.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }
        return buildErrorResponse(
          request,
          502,
          'UPSTREAM_ERROR',
          'AI assistant could not be reached while answering your message.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }

      if (upstreamRes.status === 503) {
        const retryAfterHeader = upstreamRes.headers.get('retry-after');
        const errText = await readBoundedResponseText(
          upstreamRes,
          MAX_UPSTREAM_ERROR_BODY_BYTES,
          linked.controller.signal
        );
        const timedOut = linked.isTimedOut();
        const agentStarting = isAgentStartingPayload(errText);
        linked.cleanup();

        if (clientSignal?.aborted) {
          return buildErrorResponse(
            request,
            499,
            'CLIENT_ABORTED',
            'Request cancelled by client.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }

        if (timedOut) {
          return buildErrorResponse(
            request,
            504,
            'UPSTREAM_TIMEOUT',
            'AI assistant timed out while reading error response.',
            { setCookieHeaders: caller.setCookieHeaders }
          );
        }

        const advertisedRetrySeconds =
          parseRawRetryAfterSeconds(retryAfterHeader);
        const canAutoRetry =
          agentStarting &&
          attempt === 0 &&
          (advertisedRetrySeconds === null ||
            advertisedRetrySeconds <= MAX_AGENT_STARTING_RETRY_SECONDS);
        if (canAutoRetry) {
          const retryDelaySeconds =
            advertisedRetrySeconds ?? DEFAULT_AGENT_STARTING_RETRY_SECONDS;
          try {
            await sleepImpl(retryDelaySeconds * 1000, clientSignal);
          } catch {
            return buildErrorResponse(
              request,
              499,
              'CLIENT_ABORTED',
              'Request cancelled by client.',
              { setCookieHeaders: caller.setCookieHeaders }
            );
          }
          continue;
        }

        return mapUpstreamFailureResponse(request, 503, {
          retryAfterHeader,
          isAgentStarting: agentStarting,
          setCookieHeaders: caller.setCookieHeaders,
          tier: caller.tier,
        });
      }

      break;
    }

    if (!upstreamRes) {
      activeCleanup?.();
      return buildErrorResponse(
        request,
        503,
        'ASSISTANT_UNAVAILABLE',
        'AI assistant is temporarily unavailable.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    if (!upstreamRes.ok) {
      const retryAfterHeader = upstreamRes.headers.get('retry-after');
      cancelUnreadResponseBody(upstreamRes);
      activeCleanup?.();
      return mapUpstreamFailureResponse(request, upstreamRes.status, {
        retryAfterHeader,
        setCookieHeaders: caller.setCookieHeaders,
        tier: caller.tier,
      });
    }

    const upstreamContentType =
      upstreamRes.headers.get('content-type')?.toLowerCase() ?? '';
    if (upstreamContentType.includes('text/event-stream') && upstreamRes.body) {
      const upstreamBodyStream = upstreamRes.body;
      const cleanup = activeCleanup;
      const controller = activeController;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let cleanedUp = false;
      let streamClosed = false;
      let onAbortSignal: (() => void) | null = null;
      const finalize = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (onAbortSignal && controller) {
          controller.signal.removeEventListener('abort', onAbortSignal);
        }
        cleanup?.();
      };
      const safeClose = (
        streamController: ReadableStreamDefaultController<Uint8Array>
      ) => {
        if (streamClosed) return;
        streamClosed = true;
        try {
          streamController.close();
        } catch {
          // Ignore if already closed or errored.
        }
      };

      const emitSanitizedSseError = (
        streamController: ReadableStreamDefaultController<Uint8Array>,
        code: string,
        status: number
      ) => {
        if (streamClosed) return;
        try {
          const payload = JSON.stringify({
            type: 'session.error',
            code,
            status,
          });
          streamController.enqueue(
            new TextEncoder().encode(
              `event: session.error\ndata: ${payload}\n\n`
            )
          );
        } catch {
          // Ignore if controller cannot accept chunks.
        }
      };

      const sseStream = new ReadableStream<Uint8Array>({
        start(streamController) {
          reader = upstreamBodyStream.getReader();
          onAbortSignal = () => {
            if (reader) {
              reader.cancel().catch(() => {});
            }
            if (!clientSignal?.aborted && activeIsTimedOut?.()) {
              emitSanitizedSseError(streamController, 'UPSTREAM_TIMEOUT', 504);
            }
            finalize();
            safeClose(streamController);
          };
          if (controller) {
            if (controller.signal.aborted) {
              onAbortSignal();
            } else {
              controller.signal.addEventListener('abort', onAbortSignal, {
                once: true,
              });
            }
          }
        },
        async pull(streamController) {
          if (!reader || streamClosed) {
            finalize();
            safeClose(streamController);
            return;
          }
          try {
            for (;;) {
              if (streamClosed) {
                finalize();
                return;
              }
              const step = await reader.read();
              if (step.done || streamClosed) {
                finalize();
                try {
                  reader.releaseLock();
                } catch {
                  // Ignore lock release error.
                }
                safeClose(streamController);
                return;
              }
              if (step.value instanceof Uint8Array) {
                streamController.enqueue(step.value);
                return;
              }
            }
          } catch {
            if (!clientSignal?.aborted) {
              const timedOut = Boolean(activeIsTimedOut?.());
              emitSanitizedSseError(
                streamController,
                timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
                timedOut ? 504 : 502
              );
            }
            finalize();
            try {
              reader.releaseLock();
            } catch {
              // Ignore lock release error.
            }
            safeClose(streamController);
          }
        },
        async cancel() {
          streamClosed = true;
          controller?.abort(new Error('Stream cancelled'));
          if (reader) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel error.
            }
            try {
              reader.releaseLock();
            } catch {
              // Ignore lock release error.
            }
          }
          finalize();
        },
      });

      const headers = buildPrivateHeaders(request, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        ...buildRateLimitHeaders(dailyCheck),
      });
      appendSetCookies(headers, caller.setCookieHeaders);
      return new Response(sseStream, { status: 200, headers });
    }

    let rawText: string | null = null;
    try {
      rawText = await readBoundedResponseText(
        upstreamRes,
        MAX_UPSTREAM_JSON_BYTES,
        activeController?.signal
      );
    } finally {
      activeCleanup?.();
    }
    if (!rawText) {
      if (clientSignal?.aborted) {
        return buildErrorResponse(
          request,
          499,
          'CLIENT_ABORTED',
          'Request cancelled by client.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      if (activeIsTimedOut?.()) {
        return buildErrorResponse(
          request,
          504,
          'UPSTREAM_TIMEOUT',
          'AI assistant timed out while reading the response.',
          { setCookieHeaders: caller.setCookieHeaders }
        );
      }
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid response.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant returned an invalid response.',
        { setCookieHeaders: caller.setCookieHeaders }
      );
    }

    const sanitizedData = sanitizeUpstreamJsonValue(parsedJson);
    const extractContentText = (val: unknown): string | null => {
      if (typeof val === 'string' && val.length > 0) return val;
      if (safeIsArray(val)) {
        const parts: string[] = [];
        for (let i = 0; i < val.length; i += 1) {
          const item = val[i];
          if (!isPlainRecord(item)) continue;
          const blockType = readSafeOwnProp(item, 'type');
          if (blockType !== undefined && blockType !== 'text') continue;
          const text = readSafeOwnProp(item, 'text');
          if (typeof text === 'string' && text.length > 0) {
            parts.push(text);
          }
        }
        return parts.length > 0 ? parts.join('') : null;
      }
      return null;
    };
    const extractReplyText = (node: unknown): string | null => {
      const direct = extractContentText(node);
      if (direct) return direct;
      if (!isPlainRecord(node)) return null;
      for (const key of ['text', 'content', 'message', 'delta']) {
        const val = readSafeOwnProp(node, key);
        const extracted = extractContentText(val);
        if (extracted) return extracted;
      }
      const nestedPayload = readSafeOwnProp(node, 'payload');
      if (isPlainRecord(nestedPayload)) {
        for (const key of ['text', 'content', 'message', 'delta']) {
          const val = readSafeOwnProp(nestedPayload, key);
          const extracted = extractContentText(val);
          if (extracted) return extracted;
        }
      }
      return null;
    };
    const replyText = extractReplyText(sanitizedData);
    const jsonPayload: Record<string, unknown> = {
      ok: true,
      data: sanitizedData,
    };
    if (replyText) {
      setOwnProp(jsonPayload, 'text', replyText);
    }

    return buildJsonResponse(request, 200, jsonPayload, {
      extraHeaders: buildRateLimitHeaders(dailyCheck),
      setCookieHeaders: caller.setCookieHeaders,
    });
  } catch {
    return buildErrorResponse(
      request,
      500,
      'INTERNAL_ERROR',
      'Unexpected assistant error.'
    );
  }
}

export async function handleAssistantInterrupt(
  request: Request,
  deps: AssistantRuntimeDeps = {}
): Promise<NextResponse> {
  try {
    if (!request || typeof request !== 'object') {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Malformed HTTP request.'
      );
    }
    if (!isSameOriginRequest(request)) {
      return buildErrorResponse(
        request,
        403,
        'ORIGIN_NOT_ALLOWED',
        'Cross-origin requests are not allowed.'
      );
    }

    const config = resolveAssistantConfig(deps.env);
    if (!config) {
      return buildErrorResponse(
        request,
        503,
        'ASSISTANT_UNAVAILABLE',
        'AI assistant is temporarily unavailable.'
      );
    }

    const bodyResult = await readBoundedJsonBody(
      request,
      MAX_ASSISTANT_BODY_BYTES
    );
    if (bodyResult.tooLarge) {
      return buildErrorResponse(
        request,
        413,
        'PAYLOAD_TOO_LARGE',
        'Request body exceeds maximum size.'
      );
    }
    if (bodyResult.value === null || !isPlainRecord(bodyResult.value)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_JSON',
        'Request body must be a valid JSON object.'
      );
    }
    if (hasForbiddenObjectKey(bodyResult.value)) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid request payload.'
      );
    }

    const parsed = InterruptBodySchema.safeParse(bodyResult.value);
    if (
      !parsed.success ||
      !isValidAssistantSessionId(parsed.data.sessionId) ||
      !isValidAssistantRunId(parsed.data.runId)
    ) {
      return buildErrorResponse(
        request,
        400,
        'INVALID_REQUEST',
        'Invalid or missing sessionId or runId.'
      );
    }

    const { sessionId, runId, sessionToken } = parsed.data;
    const callerResult = await resolveCallerIdentity(request, config, deps, {
      preserveExistingSignedInSession: true,
    });
    if (!callerResult.ok) {
      return buildErrorResponse(
        request,
        callerResult.status,
        callerResult.code,
        callerResult.message
      );
    }
    const caller = callerResult.caller;
    const limiters = resolveLimiters(deps);
    const nowMs = deps.now ? deps.now() : Date.now();
    const controlCheck = limiters.controlMinute.check(
      `${caller.externalUser}:${caller.ipKey}`,
      nowMs
    );
    if (!controlCheck.allowed) {
      return buildErrorResponse(
        request,
        429,
        'RATE_LIMITED',
        'Too many assistant interrupt requests. Please try again shortly.',
        {
          details: {
            tier: caller.tier,
            limitPerDay:
              caller.tier === 'guest'
                ? GUEST_DAILY_MESSAGE_LIMIT
                : USER_DAILY_MESSAGE_LIMIT,
            loginUnlocksDailyLimit: USER_DAILY_MESSAGE_LIMIT,
            retryAfterSeconds: controlCheck.resetSeconds,
          },
          extraHeaders: {
            ...buildRateLimitHeaders(controlCheck),
            'Retry-After': String(controlCheck.resetSeconds),
          },
        }
      );
    }

    const cookies = parseSafeCookies(request);
    const tokenCandidate = extractSessionTokenCandidate(
      request,
      cookies,
      sessionId,
      sessionToken
    );
    if (
      !verifyAssistantSessionToken(
        sessionId,
        caller.externalUser,
        tokenCandidate,
        config.hmacKey
      )
    ) {
      return buildErrorResponse(
        request,
        403,
        'SESSION_OWNERSHIP_INVALID',
        'Session ownership verification failed.'
      );
    }

    const clientSignal = readSafeAbortSignal(request);
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const upstreamUrl = `${config.apiBaseUrl}/v1/agent/${encodeURIComponent(config.agentId)}/sessions/${encodeURIComponent(sessionId)}/interrupt`;
    const { controller, cleanup, isTimedOut } = createLinkedAbortController(
      clientSignal,
      deps.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
    );

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(upstreamUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.agentApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ run_id: runId }),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      if (clientSignal?.aborted) {
        return buildErrorResponse(
          request,
          499,
          'CLIENT_ABORTED',
          'Request cancelled by client.'
        );
      }
      if (isTimedOut()) {
        return buildErrorResponse(
          request,
          504,
          'UPSTREAM_TIMEOUT',
          'AI assistant timed out while interrupting the active run.'
        );
      }
      return buildErrorResponse(
        request,
        502,
        'UPSTREAM_ERROR',
        'AI assistant could not be reached while interrupting the active run.'
      );
    } finally {
      cleanup();
    }

    if (!upstreamRes.ok) {
      const retryAfterHeader = upstreamRes.headers.get('retry-after');
      cancelUnreadResponseBody(upstreamRes);
      return mapUpstreamFailureResponse(request, upstreamRes.status, {
        retryAfterHeader,
        tier: caller.tier,
      });
    }

    cancelUnreadResponseBody(upstreamRes);
    return buildJsonResponse(request, 200, {
      ok: true,
      data: {
        sessionId,
        runId,
        interrupted: true,
      },
    });
  } catch {
    return buildErrorResponse(
      request,
      500,
      'INTERNAL_ERROR',
      'Unexpected assistant error.'
    );
  }
}
