'use client';

/**
 * Returns the signed-in user's Supabase access token, or null when nobody is signed
 * in. Write endpoints (reviews, votes, price alerts) require it as a Bearer token.
 * The Supabase client loads on the first call, when the user writes, so pages
 * that only read do not ship it (DOS/Rate#756).
 */
const MAX_BROWSER_ACCESS_TOKEN_LENGTH = 16_384;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_RE = /\s/u;
const PLACEHOLDER_TOKEN_RE = /^(?:null|undefined|nan|true|false|0)$/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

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
  return proto === Object.prototype || proto === null;
}

function safeReadOwn(obj: object, key: string): unknown {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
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

function buildJsonHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  setOwnProperty(headers, 'Content-Type', 'application/json');
  if (token) {
    setOwnProperty(headers, 'Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function sanitizeBrowserAccessToken(rawToken: unknown): string | null {
  if (
    typeof rawToken !== 'string' ||
    rawToken.length === 0 ||
    rawToken.length > MAX_BROWSER_ACCESS_TOKEN_LENGTH * 2
  ) {
    return null;
  }
  const trimmed = sanitizeLoneSurrogates(
    rawToken.replace(CONTROL_CHARS_GLOBAL_RE, '')
  ).trim();
  if (
    !trimmed ||
    trimmed.length > MAX_BROWSER_ACCESS_TOKEN_LENGTH ||
    Set.prototype.has.call(UNSAFE_KEYS, trimmed) ||
    Object.hasOwn(Object.prototype, trimmed) ||
    WHITESPACE_RE.test(trimmed) ||
    PLACEHOLDER_TOKEN_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export async function getBrowserAccessToken(): Promise<string | null> {
  try {
    const mod = await import('@/lib/supabase/browser');
    if (mod === null || typeof mod !== 'object') return null;
    const getBrowserSupabase = safeReadOwn(mod, 'getBrowserSupabase');
    if (typeof getBrowserSupabase !== 'function') return null;
    const client = (getBrowserSupabase as () => unknown)();
    if (client === null || typeof client !== 'object' || safeIsArray(client)) {
      return null;
    }
    const auth = (client as { auth?: unknown }).auth;
    if (auth === null || typeof auth !== 'object' || safeIsArray(auth)) {
      return null;
    }
    const getSession = (auth as { getSession?: unknown }).getSession;
    if (typeof getSession !== 'function') return null;
    const result = await (getSession as () => Promise<unknown>).call(auth);
    if (!isPlainRecord(result)) return null;
    const data = safeReadOwn(result, 'data');
    if (!isPlainRecord(data)) return null;
    const session = safeReadOwn(data, 'session');
    if (!isPlainRecord(session)) return null;
    return sanitizeBrowserAccessToken(safeReadOwn(session, 'access_token'));
  } catch {
    return null;
  }
}

export async function authorizedJsonHeaders(): Promise<Record<
  string,
  string
> | null> {
  const token = await getBrowserAccessToken();
  if (!token) return null;
  return buildJsonHeaders(token);
}

/**
 * Headers for a same-origin write the user asked for. Adds the Bearer token when
 * the browser client has a session; without one the request still goes out, so
 * the route can authenticate the @supabase/ssr cookie session itself and answer
 * 401 when nobody is signed in.
 */
export async function jsonWriteHeaders(): Promise<Record<string, string>> {
  const token = await getBrowserAccessToken();
  return buildJsonHeaders(token);
}
