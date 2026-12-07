import { createServerClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface CookieRecord {
  name: string;
  value: string;
}

interface CookieWriteOptions {
  [key: string]: unknown;
}

export interface CookieAdapter {
  getAll(): CookieRecord[];
  /** `headers` are the cache headers @supabase/ssr requires on any response
   * that sets auth cookies (Cache-Control: private, no-store, ...). */
  setAll?(
    cookies: { name: string; value: string; options: CookieWriteOptions }[],
    headers: Record<string, string>
  ): void;
}

/** Supabase stores the session in `sb-<project>-auth-token` cookies (possibly chunked). */
const SUPABASE_AUTH_COOKIE_NAME_RE =
  /^sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?$/i;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_COOKIES = 256;
const MAX_COOKIE_OPTIONS = 64;
const MAX_COOKIE_HEADERS = 64;
const MAX_COOKIE_VALUE_SCAN = 65_536;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeEnvText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sanitizeLoneSurrogates(
    value.replace(CONTROL_CHARS_GLOBAL_RE, '')
  ).trim();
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

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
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

function safeReadOwn(obj: object, key: string): unknown {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeReadEnvVar(key: string): string {
  try {
    if (typeof process === 'undefined' || process === null) return '';
    const env = process.env;
    if (env === null || typeof env !== 'object') return '';
    return sanitizeEnvText(safeReadOwn(env, key));
  } catch {
    return '';
  }
}

function supabasePublicEnv(): { url: string; anonKey: string } | null {
  const url =
    safeReadEnvVar('NEXT_PUBLIC_SUPABASE_URL') ||
    safeReadEnvVar('SUPABASE_URL');
  const anonKey =
    safeReadEnvVar('NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    safeReadEnvVar('SUPABASE_ANON_KEY');
  if (!url || !anonKey) return null;
  const result = {} as { url: string; anonKey: string };
  setOwnProperty(result, 'url', url);
  setOwnProperty(result, 'anonKey', anonKey);
  return result;
}

function isValidCookieAdapter(adapter: unknown): adapter is CookieAdapter {
  if (adapter === null || typeof adapter !== 'object' || safeIsArray(adapter)) {
    return false;
  }
  try {
    return typeof (adapter as CookieAdapter).getAll === 'function';
  } catch {
    return false;
  }
}

function sanitizeCookieRecords(raw: unknown): CookieRecord[] {
  const out: CookieRecord[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < MAX_COOKIES; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      entry = raw[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const rawName = safeReadOwn(entry, 'name');
    const rawValue = safeReadOwn(entry, 'value');
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') continue;
    const name = sanitizeLoneSurrogates(rawName);
    if (
      !name ||
      Set.prototype.has.call(UNSAFE_KEYS, name) ||
      HAS_CONTROL_CHAR_RE.test(name)
    ) {
      continue;
    }
    const record = {} as CookieRecord;
    setOwnProperty(record, 'name', name);
    setOwnProperty(record, 'value', sanitizeLoneSurrogates(rawValue));
    appendItem(out, record);
  }
  return out;
}

function sanitizeCookieOptions(raw: unknown): CookieWriteOptions {
  const out: CookieWriteOptions = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const limit = Math.min(keys.length, MAX_COOKIE_OPTIONS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (Set.prototype.has.call(UNSAFE_KEYS, key)) continue;
    const value = safeReadOwn(raw, key);
    if (value === undefined) continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      setOwnProperty(out, key, normalizeZero(value));
    } else if (typeof value === 'string') {
      setOwnProperty(out, key, sanitizeLoneSurrogates(value));
    } else {
      setOwnProperty(out, key, value);
    }
  }
  return out;
}

function sanitizeWriteCookies(
  raw: unknown
): { name: string; value: string; options: CookieWriteOptions }[] {
  const out: { name: string; value: string; options: CookieWriteOptions }[] =
    [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < MAX_COOKIES; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      entry = raw[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const rawName = safeReadOwn(entry, 'name');
    const rawValue = safeReadOwn(entry, 'value');
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') continue;
    const name = sanitizeLoneSurrogates(rawName);
    if (
      !name ||
      Set.prototype.has.call(UNSAFE_KEYS, name) ||
      HAS_CONTROL_CHAR_RE.test(name)
    ) {
      continue;
    }
    const item = {} as {
      name: string;
      value: string;
      options: CookieWriteOptions;
    };
    setOwnProperty(item, 'name', name);
    setOwnProperty(item, 'value', sanitizeLoneSurrogates(rawValue));
    setOwnProperty(
      item,
      'options',
      sanitizeCookieOptions(safeReadOwn(entry, 'options'))
    );
    appendItem(out, item);
  }
  return out;
}

function sanitizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const limit = Math.min(keys.length, MAX_COOKIE_HEADERS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (
      Set.prototype.has.call(UNSAFE_KEYS, key) ||
      HAS_CONTROL_CHAR_RE.test(key)
    ) {
      continue;
    }
    const cleanKey = sanitizeLoneSurrogates(key).trim();
    if (!cleanKey || Set.prototype.has.call(UNSAFE_KEYS, cleanKey)) continue;
    const rawVal = safeReadOwn(raw, key);
    if (typeof rawVal !== 'string') continue;
    const cleanVal = sanitizeLoneSurrogates(
      rawVal.replace(CONTROL_CHARS_GLOBAL_RE, '')
    ).trim();
    setOwnProperty(out, cleanKey, cleanVal);
  }
  return out;
}

export function hasSupabaseAuthCookie(cookies: CookieRecord[]): boolean {
  if (!safeIsArray(cookies)) return false;
  const length = safeArrayLength(cookies);
  if (length === 0) return false;
  let keys: string[];
  try {
    keys = Object.keys(cookies);
  } catch {
    return false;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length && inspected < MAX_COOKIES; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let entry: unknown;
    try {
      if (!Object.hasOwn(cookies, key)) continue;
      entry = cookies[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const name = safeReadOwn(entry, 'name');
    if (
      typeof name !== 'string' ||
      Set.prototype.has.call(UNSAFE_KEYS, name) ||
      !SUPABASE_AUTH_COOKIE_NAME_RE.test(name)
    ) {
      continue;
    }
    const value = safeReadOwn(entry, 'value');
    if (typeof value !== 'string') continue;
    const cleanedValue = sanitizeLoneSurrogates(
      value.slice(0, MAX_COOKIE_VALUE_SCAN).replace(CONTROL_CHARS_GLOBAL_RE, '')
    ).trim();
    if (cleanedValue.length > 0) return true;
  }
  return false;
}

function adapterGetAll(adapter: CookieAdapter): CookieRecord[] {
  try {
    return sanitizeCookieRecords(adapter.getAll());
  } catch {
    return [];
  }
}

function adapterSetAll(
  adapter: CookieAdapter,
  cookies: { name: string; value: string; options: CookieWriteOptions }[],
  headers: Record<string, string>
): void {
  let setAllFn: unknown;
  try {
    setAllFn = adapter.setAll;
  } catch {
    return;
  }
  if (typeof setAllFn !== 'function') return;
  const safeCookies = sanitizeWriteCookies(cookies);
  const safeHeaders = sanitizeHeaders(headers);
  (setAllFn as NonNullable<CookieAdapter['setAll']>).call(
    adapter,
    safeCookies,
    safeHeaders
  );
}

/** A server client that reads (and, when setAll is given, refreshes) the cookie session. */
export function createCookieSupabase(
  adapter: CookieAdapter
): SupabaseClient | null {
  if (!isValidCookieAdapter(adapter)) return null;
  const env = supabasePublicEnv();
  if (!env) return null;
  const cookieHandlers = {} as {
    getAll: () => CookieRecord[];
    setAll: (
      cookies: { name: string; value: string; options: CookieWriteOptions }[],
      headers: Record<string, string>
    ) => void;
  };
  setOwnProperty(cookieHandlers, 'getAll', adapterGetAll.bind(null, adapter));
  setOwnProperty(cookieHandlers, 'setAll', adapterSetAll.bind(null, adapter));
  const options = {} as { cookies: typeof cookieHandlers };
  setOwnProperty(options, 'cookies', cookieHandlers);
  return createServerClient(env.url, env.anonKey, options);
}
