import { NextResponse, type NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
} from '@/server/rate/api-handler';

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const DEFAULT_ORIGIN = 'https://rate.vn';
const MAX_ORIGIN_LENGTH = 512;
const MAX_SPEC_DEPTH = 24;
const MAX_SPEC_KEYS = 2048;
const MAX_SPEC_ARRAY_ITEMS = 2048;
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CTRL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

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

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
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
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_SPEC_ARRAY_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      appendItem(indices, Number.parseInt(key, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(input, idx)) continue;
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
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

function sanitizeOpenApiValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SPEC_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_SPEC_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      const sanitized = sanitizeOpenApiValue(dense[i], depth + 1);
      if (sanitized !== undefined) {
        appendItem(out, sanitized);
      }
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_SPEC_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      let prop: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        prop = value[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      const sanitized = sanitizeOpenApiValue(prop, depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, cleanKey, sanitized);
      }
    }
    return out;
  }

  return undefined;
}

function normalizeCandidateOrigin(rawOrigin: unknown): string {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0) {
    return DEFAULT_ORIGIN;
  }
  const bounded =
    rawOrigin.length > MAX_ORIGIN_LENGTH
      ? rawOrigin.slice(0, MAX_ORIGIN_LENGTH)
      : rawOrigin;
  const clean = sanitizeLoneSurrogates(bounded).trim();
  if (!clean || CTRL_CHAR_RE.test(clean)) {
    return DEFAULT_ORIGIN;
  }
  try {
    const parsed = new URL(clean);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.host) {
      return DEFAULT_ORIGIN;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

export async function GET(request: NextRequest) {
  try {
    // Access request.nextUrl directly inside try so a throwing getter or
    // revoked Proxy surfaces cleanly as a 500 error with Cache-Control: no-store.
    const nextUrl =
      request && typeof request === 'object' ? request.nextUrl : undefined;
    const rawOrigin =
      nextUrl && typeof nextUrl === 'object'
        ? (nextUrl as { origin?: unknown }).origin
        : undefined;
    const origin = normalizeCandidateOrigin(rawOrigin);
    const spec = buildRateOpenApiSpec(origin);
    const safeSpec = sanitizeOpenApiValue(spec);

    return NextResponse.json(safeSpec, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      },
    });
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to build OpenAPI specification',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}
