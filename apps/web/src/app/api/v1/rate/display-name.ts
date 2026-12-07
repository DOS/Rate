import type { NextRequest } from 'next/server';
import {
  formatProductDisplayTitle,
  type FormatProductDisplayTitleOptions,
  type ProductDisplayTitleInput,
} from '@/lib/product-display-title';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CTRL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_LOCALE_INPUT_LENGTH = 64;
const MAX_URL_INPUT_LENGTH = 8192;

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

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function normalizeLocaleValue(raw: unknown): SupportedRateLocale {
  if (typeof raw !== 'string') {
    return normalizeRateLocale(null);
  }
  const bounded =
    raw.length > MAX_LOCALE_INPUT_LENGTH
      ? raw.slice(0, MAX_LOCALE_INPUT_LENGTH)
      : raw;
  const cleaned = sanitizeLoneSurrogates(bounded).replace(
    CTRL_CHAR_GLOBAL_RE,
    ''
  );
  return normalizeRateLocale(cleaned);
}

function readNextUrlLocale(request: object): string | null | undefined {
  let hasNextUrl = false;
  try {
    hasNextUrl = 'nextUrl' in request;
  } catch {
    return undefined;
  }
  if (!hasNextUrl) return undefined;
  // Intentionally read outside the try block so throwing `nextUrl` getters
  // propagate to route-level 500 `Cache-Control: no-store` error handlers.
  const nextUrl = (request as NextRequest).nextUrl;
  try {
    if (!nextUrl || typeof nextUrl !== 'object') return undefined;
    const searchParams = nextUrl.searchParams;
    if (!searchParams || typeof searchParams.get !== 'function') {
      return undefined;
    }
    const val = searchParams.get('locale');
    if (val === null || typeof val === 'string') {
      return val;
    }
    return null;
  } catch {
    return undefined;
  }
}

/**
 * Parses `?locale=` from an API v1 request and normalizes it to a supported
 * Rate locale (`vi`, `en`, or `cs`), defaulting safely to `'vi'`.
 */
export function parseApiDisplayLocale(
  request: Request | NextRequest
): SupportedRateLocale {
  if (request === null || typeof request !== 'object') {
    return 'vi';
  }
  const fromNextUrl = readNextUrlLocale(request);
  if (fromNextUrl !== undefined) {
    return normalizeLocaleValue(fromNextUrl);
  }
  let rawUrl: unknown;
  try {
    rawUrl = request.url;
  } catch {
    return 'vi';
  }
  if (
    typeof rawUrl === 'string' &&
    rawUrl.length > 0 &&
    rawUrl.length <= MAX_URL_INPUT_LENGTH
  ) {
    try {
      const parsed = new URL(sanitizeLoneSurrogates(rawUrl));
      return normalizeLocaleValue(parsed.searchParams.get('locale'));
    } catch {
      return 'vi';
    }
  }
  return 'vi';
}

/**
 * Attaches an additive localized `display_name` property to an API product
 * payload while leaving the raw stored `name` untouched.
 */
export function withApiDisplayName<T extends ProductDisplayTitleInput>(
  product: T,
  locale: SupportedRateLocale,
  options?: FormatProductDisplayTitleOptions
): T & { display_name: string } {
  const safeLocale = normalizeLocaleValue(locale);
  const out: Record<string, unknown> = {};
  if (isPlainRecord(product)) {
    const keys = safeOwnRecordKeys(product);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      setOwnProperty(out, key, safeGetOwn(product, key));
    }
  }

  let safeOptions: FormatProductDisplayTitleOptions | undefined;
  if (isPlainRecord(options)) {
    const rawCat = safeGetOwn(options, 'categorySlug');
    if (typeof rawCat === 'string') {
      safeOptions = { categorySlug: sanitizeLoneSurrogates(rawCat) };
    } else if (rawCat === null) {
      safeOptions = { categorySlug: null };
    }
  }

  let displayName = '';
  try {
    const formatted = formatProductDisplayTitle(
      out as ProductDisplayTitleInput,
      safeLocale,
      safeOptions
    );
    displayName =
      typeof formatted === 'string' ? sanitizeLoneSurrogates(formatted) : '';
  } catch {
    const rawName = safeGetOwn(out, 'name');
    displayName =
      typeof rawName === 'string' ? sanitizeLoneSurrogates(rawName) : '';
  }

  setOwnProperty(out, 'display_name', displayName);
  return out as unknown as T & { display_name: string };
}
