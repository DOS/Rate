import 'server-only';
import { NextResponse } from 'next/server';
import {
  combineChunks,
  parseCookieHeader,
  stringFromBase64URL,
} from '@supabase/ssr';
import {
  createClient,
  type SupabaseClient,
  type User,
} from '@supabase/supabase-js';
import type { Database } from '@repo/shared-data';
import {
  hasSupabaseAuthCookie,
  type CookieRecord,
} from '@/lib/supabase/cookies';
import { createLogger } from '@/lib/logger';
import { PUBLIC_API_CORS_HEADERS } from './api-handler';

const log = createLogger('server.rpc');

const rateSchemaOf = (client: SupabaseClient<Database>) =>
  client.schema('rate');
type RateSchemaClient = ReturnType<typeof rateSchemaOf>;

export interface AuthenticatedRateRequest {
  ok: true;
  userId: string;
  email: string | null;
  user: User;
  /** `rate` schema client that sends the caller's JWT, so RLS and auth.uid() apply. */
  rateClient: RateSchemaClient;
}

export interface RejectedRateRequest {
  ok: false;
  response: NextResponse;
}

const MAX_BEARER_TOKEN_LENGTH = 4096;
const MAX_AUTH_HEADER_LENGTH = 8192;
const MAX_COOKIE_HEADER_LENGTH = 65_536;
const MAX_COOKIE_RECORDS = 256;
const MAX_ACTION_LABEL_LENGTH = 120;
const MAX_ENV_VALUE_LENGTH = 4096;
const MAX_HEADER_VALUE_LENGTH = 2048;
const MAX_URL_LENGTH = 8192;
const MAX_USER_ID_LENGTH = 256;
const MAX_RPC_CODE_LENGTH = 64;
const MAX_LOG_MESSAGE_LENGTH = 1024;
const MAX_PROTO_DEPTH = 32;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'toLocaleString',
  'isPrototypeOf',
  'propertyIsEnumerable',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

type HeaderGetter = (name: string) => unknown;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function hasLoneSurrogate(value: string): boolean {
  return HAS_LONE_SURROGATE_RE.test(value);
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObjectLike(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isObjectLike(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return obj[key];
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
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

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (!isObjectLike(obj) || isUnsafeObjectKey(propName)) {
    return undefined;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, propName);
      if (desc) {
        if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
          return desc.value;
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'get') &&
          typeof desc.get === 'function'
        ) {
          // Read through the receiver so Proxy-wrapped Request/Headers keep their
          // native target binding via the Proxy `get` trap.
          return Reflect.get(obj, propName, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (!isObjectLike(obj) || isUnsafeObjectKey(methodName)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      const desc = Object.getOwnPropertyDescriptor(cur, methodName);
      if (desc) {
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          // Read through the receiver so Proxy-wrapped Headers keep their target
          // binding from the Proxy `get` trap instead of throwing ERR_INVALID_THIS.
          const fn = obj[methodName];
          return typeof fn === 'function' ? (fn.bind(obj) as T) : null;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveRequestHeadersGet(request: unknown): HeaderGetter | null {
  const headers = resolveObjectProp(request, 'headers');
  return resolveObjectMethod<HeaderGetter>(headers, 'get');
}

function readRawHeader(getHeader: HeaderGetter, name: string): string | null {
  try {
    const raw = getHeader(name);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

function readSafeEnv(key: string): string {
  if (typeof process !== 'object' || process === null) return '';
  let env: unknown;
  try {
    env = process.env;
  } catch {
    return '';
  }
  const raw = ownProp(env, key);
  if (typeof raw !== 'string') return '';
  if (
    raw.length > MAX_ENV_VALUE_LENGTH ||
    /\p{Cc}/u.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    return '';
  }
  return raw.trim();
}

function isValidSupabaseUrl(rawUrl: string): boolean {
  if (
    !rawUrl ||
    rawUrl.length > MAX_HEADER_VALUE_LENGTH ||
    /[\s\p{Cc}]/u.test(rawUrl) ||
    hasLoneSurrogate(rawUrl)
  ) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function sanitizeCorsHeaders(corsHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(PUBLIC_API_CORS_HEADERS)) {
    setOwnProperty(out, key, value);
  }
  if (!isPlainRecord(corsHeaders)) {
    return out;
  }
  let keys: string[];
  try {
    keys = Object.keys(corsHeaders);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key) || !HTTP_HEADER_NAME_RE.test(key)) {
      continue;
    }
    const rawValue = ownProp(corsHeaders, key);
    if (
      typeof rawValue !== 'string' ||
      rawValue.length > MAX_HEADER_VALUE_LENGTH ||
      /[\r\n\p{Cc}]/u.test(rawValue) ||
      hasLoneSurrogate(rawValue)
    ) {
      continue;
    }
    setOwnProperty(out, key, rawValue);
  }
  return out;
}

function sanitizeActionLabel(action: unknown): string {
  if (typeof action !== 'string') return 'perform this action';
  const cleaned = stripLoneSurrogates(action)
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, MAX_ACTION_LABEL_LENGTH);
  return cleaned || 'perform this action';
}

function isValidAccessToken(token: string): boolean {
  return (
    token.length > 0 &&
    token.length <= MAX_BEARER_TOKEN_LENGTH &&
    !/[\s\p{Cc}]/u.test(token) &&
    !hasLoneSurrogate(token) &&
    !/^(?:null|undefined|nan|true|false|0+)$/i.test(token)
  );
}

export function readBearerToken(request: Request): string {
  const getHeader = resolveRequestHeadersGet(request);
  if (!getHeader) {
    return '';
  }
  const rawHeader = readRawHeader(getHeader, 'authorization');
  if (
    rawHeader === null ||
    rawHeader.length > MAX_AUTH_HEADER_LENGTH ||
    /\p{Cc}/u.test(rawHeader) ||
    hasLoneSurrogate(rawHeader)
  ) {
    return '';
  }
  const header = rawHeader.trim();
  if (header.length <= 7 || header.slice(0, 6).toLowerCase() !== 'bearer') {
    return '';
  }
  const sep = header[6];
  if (!sep || !/\s/.test(sep)) {
    return '';
  }
  const token = header.slice(7).trim();
  return isValidAccessToken(token) ? token : '';
}

function readCookies(request: Request): CookieRecord[] {
  const getHeader = resolveRequestHeadersGet(request);
  if (!getHeader) {
    return [];
  }
  const rawCookieHeader = readRawHeader(getHeader, 'cookie');
  if (
    !rawCookieHeader ||
    rawCookieHeader.length > MAX_COOKIE_HEADER_LENGTH ||
    hasLoneSurrogate(rawCookieHeader)
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = parseCookieHeader(rawCookieHeader);
  } catch {
    return [];
  }
  const safeCookies: CookieRecord[] = [];
  forEachOwnArrayItem(parsed, (item) => {
    if (safeCookies.length >= MAX_COOKIE_RECORDS) return false;
    if (!isPlainRecord(item)) return;
    const name = ownProp(item, 'name');
    if (
      typeof name !== 'string' ||
      !name ||
      /\p{Cc}/u.test(name) ||
      hasLoneSurrogate(name)
    ) {
      return;
    }
    const rawValue = ownProp(item, 'value');
    const value =
      typeof rawValue === 'string' && !hasLoneSurrogate(rawValue)
        ? rawValue
        : '';
    safeCookies.push({ name, value });
  });
  return safeCookies;
}

const AUTH_COOKIE_RE = /^(sb-[a-z0-9_-]{1,64}-auth-token)(?:\.\d{1,3})?$/i;
const BASE64_PREFIX = 'base64-';
const MAX_COOKIE_SESSION_LENGTH = 16_384;

/**
 * Reads the access token from the @supabase/ssr session cookie
 * (`sb-<ref>-auth-token`, possibly split into `.0`, `.1` chunks and
 * `base64-` encoded) without touching the network.
 */
export async function readCookieAccessToken(
  cookies: CookieRecord[]
): Promise<string | null> {
  const safeCookies: CookieRecord[] = [];
  forEachOwnArrayItem(cookies, (c) => {
    if (safeCookies.length >= MAX_COOKIE_RECORDS) return false;
    if (!isPlainRecord(c)) return;
    const name = ownProp(c, 'name');
    const value = ownProp(c, 'value');
    if (
      typeof name === 'string' &&
      typeof value === 'string' &&
      !hasLoneSurrogate(name) &&
      !hasLoneSurrogate(value)
    ) {
      safeCookies.push({ name, value });
    }
  });
  if (safeCookies.length === 0) return null;
  const byName = new Map(safeCookies.map((c) => [c.name, c.value]));
  const key = safeCookies
    .map((c) => AUTH_COOKIE_RE.exec(c.name)?.[1])
    .find((k): k is string => Boolean(k));
  if (!key) return null;
  let raw: string | null | undefined;
  try {
    raw = await combineChunks(key, (name) => byName.get(name));
  } catch {
    return null;
  }
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.length > MAX_COOKIE_SESSION_LENGTH ||
    hasLoneSurrogate(raw)
  ) {
    return null;
  }
  try {
    const json = raw.startsWith(BASE64_PREFIX)
      ? stringFromBase64URL(raw.slice(BASE64_PREFIX.length))
      : raw;
    if (
      typeof json !== 'string' ||
      !json ||
      json.length > MAX_COOKIE_SESSION_LENGTH ||
      hasLoneSurrogate(json)
    ) {
      return null;
    }
    const session: unknown = JSON.parse(json);
    if (!isPlainRecord(session)) {
      return null;
    }
    const rawAccessToken = ownProp(session, 'access_token');
    if (typeof rawAccessToken !== 'string') {
      return null;
    }
    const token = rawAccessToken.trim();
    return isValidAccessToken(token) ? token : null;
  } catch {
    return null;
  }
}

/**
 * Cookies ride along on cross-site requests, so a cookie-authenticated write must
 * come from this site. Browsers send Origin on every POST fetch.
 */
export function isSameOriginRequest(request: Request): boolean {
  const getHeader = resolveRequestHeadersGet(request);
  if (!getHeader) {
    return false;
  }
  const rawOrigin = readRawHeader(getHeader, 'origin');
  if (
    !rawOrigin ||
    rawOrigin.length > MAX_HEADER_VALUE_LENGTH ||
    /[\s\p{Cc}]/u.test(rawOrigin) ||
    hasLoneSurrogate(rawOrigin) ||
    rawOrigin.trim().toLowerCase() === 'null'
  ) {
    return false;
  }
  const rawForwardedHost = readRawHeader(getHeader, 'x-forwarded-host');
  const forwardedHost =
    rawForwardedHost &&
    rawForwardedHost.length <= MAX_HEADER_VALUE_LENGTH &&
    !hasLoneSurrogate(rawForwardedHost)
      ? rawForwardedHost.split(',')[0]?.trim()
      : '';
  const rawHostHeader = readRawHeader(getHeader, 'host');
  const hostHeader =
    rawHostHeader &&
    rawHostHeader.length <= MAX_HEADER_VALUE_LENGTH &&
    !hasLoneSurrogate(rawHostHeader)
      ? rawHostHeader.trim()
      : '';
  let fallbackHost = '';
  const rawRequestUrl = resolveObjectProp(request, 'url');
  if (
    typeof rawRequestUrl === 'string' &&
    rawRequestUrl.length <= MAX_URL_LENGTH &&
    !hasLoneSurrogate(rawRequestUrl)
  ) {
    try {
      fallbackHost = new URL(rawRequestUrl).host;
    } catch {
      fallbackHost = '';
    }
  }
  const host = (forwardedHost || hostHeader || fallbackHost).toLowerCase();
  if (
    !host ||
    host.length > 255 ||
    /[\s\p{Cc}/\\@]/u.test(host) ||
    hasLoneSurrogate(host) ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return false;
  }
  try {
    const parsedOrigin = new URL(rawOrigin.trim());
    if (
      parsedOrigin.protocol !== 'http:' &&
      parsedOrigin.protocol !== 'https:'
    ) {
      return false;
    }
    if (parsedOrigin.username !== '' || parsedOrigin.password !== '') {
      return false;
    }
    return parsedOrigin.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/**
 * Verifies the caller's Supabase session and returns a client that acts as that
 * user. Write routes use this instead of a service-role client, so the database
 * sees the real caller (auth.uid()) and RLS / grants stay in force.
 *
 * Accepts an `Authorization: Bearer` access token (browser extension, API
 * clients) or the cookie session set by the web app's browser client. Cookie
 * sessions must come from a same-origin request.
 */
export async function authenticateRateRequest(
  request: Request,
  action: string,
  corsHeaders?: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  const responseHeaders = sanitizeCorsHeaders(corsHeaders);
  const supabaseUrl =
    readSafeEnv('NEXT_PUBLIC_SUPABASE_URL') || readSafeEnv('SUPABASE_URL');
  const anonKey =
    readSafeEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    readSafeEnv('SUPABASE_ANON_KEY');
  if (!isValidSupabaseUrl(supabaseUrl) || !anonKey) {
    return rejected(
      500,
      'CONFIG_MISSING',
      'Missing Supabase configuration',
      responseHeaders
    );
  }

  const bearer = readBearerToken(request);
  if (bearer) {
    return authenticateAccessToken(
      bearer,
      supabaseUrl,
      anonKey,
      responseHeaders
    );
  }
  return authenticateCookieSession(
    request,
    action,
    supabaseUrl,
    anonKey,
    responseHeaders
  );
}

async function authenticateAccessToken(
  token: string,
  supabaseUrl: string,
  anonKey: string,
  responseHeaders: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  let baseClient: SupabaseClient<Database>;
  let result: unknown;
  try {
    baseClient = createClient<Database>(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    result = await baseClient.auth.getUser(token);
  } catch {
    return rejected(
      401,
      'AUTH_INVALID',
      'Invalid or expired authentication token',
      responseHeaders
    );
  }
  const error = ownProp(result, 'error');
  const data = ownProp(result, 'data');
  const user = ownProp(data, 'user');
  const rawUserId = ownProp(user, 'id');
  const userId =
    typeof rawUserId === 'string' &&
    rawUserId.length <= MAX_USER_ID_LENGTH &&
    !/\p{Cc}/u.test(rawUserId) &&
    !hasLoneSurrogate(rawUserId)
      ? rawUserId.trim()
      : '';
  if (error || !userId || !isObjectLike(user)) {
    return rejected(
      401,
      'AUTH_INVALID',
      'Invalid or expired authentication token',
      responseHeaders
    );
  }
  const rawEmail = ownProp(user, 'email');
  const email =
    typeof rawEmail === 'string' &&
    rawEmail.length <= MAX_HEADER_VALUE_LENGTH &&
    !/[\r\n\p{Cc}]/u.test(rawEmail) &&
    !hasLoneSurrogate(rawEmail)
      ? rawEmail
      : null;

  let rateClient: RateSchemaClient;
  try {
    rateClient = rateSchemaOf(baseClient);
  } catch {
    return rejected(
      500,
      'CONFIG_MISSING',
      'Missing Supabase configuration',
      responseHeaders
    );
  }

  return {
    ok: true,
    userId,
    email,
    user: user as unknown as User,
    rateClient,
  };
}

export interface RpcRejection {
  status: number;
  code: string;
  /** Fixed user-facing text. The database message is never echoed: native
   * errors with the same SQLSTATE would leak schema and constraint names. */
  error: string;
}

function normalizeRpcCode(error: unknown): string {
  const rawCode = ownProp(error, 'code');
  if (typeof rawCode !== 'string' || hasLoneSurrogate(rawCode)) {
    return '';
  }
  const code = rawCode
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toUpperCase();
  if (!code || code.length > MAX_RPC_CODE_LENGTH || isUnsafeObjectKey(code)) {
    return '';
  }
  return code;
}

function isValidRpcRejection(value: unknown): value is RpcRejection {
  if (!isPlainRecord(value)) return false;
  const status = ownProp(value, 'status');
  const code = ownProp(value, 'code');
  const error = ownProp(value, 'error');
  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    !Object.is(status, -0) &&
    status >= 100 &&
    status <= 599 &&
    typeof code === 'string' &&
    code.length > 0 &&
    !hasLoneSurrogate(code) &&
    typeof error === 'string' &&
    error.length > 0 &&
    !hasLoneSurrogate(error)
  );
}

/** Maps a deliberate RPC SQLSTATE to an HTTP rejection, or null for other errors. */
export function mapRpcRejection(
  error: { code?: string } | null | undefined,
  table: Record<string, RpcRejection>
): RpcRejection | null {
  const code = normalizeRpcCode(error);
  const candidate =
    code && isPlainRecord(table) ? ownProp(table, code) : undefined;
  const rejection = isValidRpcRejection(candidate) ? candidate : null;
  if (rejection) {
    const rawMessage = ownProp(error, 'message');
    // Native Postgres errors can share these SQLSTATEs; keep the real text in logs.
    log.warn('rpc rejected', {
      code,
      message:
        typeof rawMessage === 'string'
          ? stripLoneSurrogates(rawMessage).slice(0, MAX_LOG_MESSAGE_LENGTH)
          : undefined,
    });
  }
  return rejection;
}

function rejected(
  status: number,
  code: string,
  error: string,
  headers: Record<string, string>
): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      { ok: false, error, code },
      { status, headers }
    ),
  };
}

async function authenticateCookieSession(
  request: Request,
  action: string,
  supabaseUrl: string,
  anonKey: string,
  responseHeaders: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  const cookies = readCookies(request);
  if (!hasSupabaseAuthCookie(cookies)) {
    return rejected(
      401,
      'AUTH_REQUIRED',
      `Authentication required to ${sanitizeActionLabel(action)}`,
      responseHeaders
    );
  }
  if (!isSameOriginRequest(request)) {
    return rejected(
      403,
      'CROSS_SITE',
      'Cross-site request rejected',
      responseHeaders
    );
  }
  // Validate the stored access token as is. A Supabase client here would refresh
  // an expired session and drop the rotated tokens (route handlers cannot set
  // the browser's cookies), which burns the refresh token. An expired token gets
  // a 401 and the browser client refreshes it.
  const token = await readCookieAccessToken(cookies);
  if (!token) {
    return rejected(
      401,
      'AUTH_INVALID',
      'Invalid or expired authentication token',
      responseHeaders
    );
  }
  return authenticateAccessToken(token, supabaseUrl, anonKey, responseHeaders);
}

/** PostgREST reports a function missing from its schema cache as PGRST202. */
export function isMissingRpcError(
  error: { code?: string } | null | undefined
): boolean {
  return normalizeRpcCode(error) === 'PGRST202';
}
