import { NextResponse } from 'next/server';
import { CSP_CACHED_POLICY_TAG, CSP_INLINE_POLICY_TAG } from '@/lib/csp';
import { parseCspViolations } from '@/lib/csp-report-parser';
import { createLogger } from '@/lib/logger';

const log = createLogger('csp');

// A legacy report is a few hundred bytes and a Reporting API batch holds a few dozen: anything
// larger is not a report.
const MAX_REPORT_BYTES = 16 * 1024;
// The body types a browser sends a violation report as; any other type is not one, and the
// endpoint answers before it reads the body. No type at all is read as before.
const REPORT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'application/csp-report',
  'application/reports+json',
  'application/json',
]);
// One log line per distinct violation per window and instance, at most this many
// distinct ones: an endpoint anyone can post to must not flood the logs.
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const MAX_DISTINCT = 200;
const MAX_JSON_DEPTH = 6;
const MAX_JSON_KEYS = 64;
const MAX_JSON_ARRAY_ITEMS = 64;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTENT_LENGTH_RE = /^\d+$/;
const DIRECTIVE_RE = /^[a-z-]+$/;
const CTRL_CHAR_RE = /\p{Cc}/u;
const CTRL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_LOG_FIELD_UNITS = 200;
const MAX_DIRECTIVE_UNITS = 60;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const seen = new Map<string, number>();

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function clipCodePoints(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function sanitizeLogField(
  value: unknown,
  maxUnits: number = MAX_LOG_FIELD_UNITS
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeLoneSurrogates(value)
    .replace(CTRL_CHAR_GLOBAL_RE, '')
    .trim();
  if (cleaned.length === 0) return undefined;
  return clipCodePoints(cleaned, maxUnits);
}

function sanitizeLogLine(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  return normalizeZero(value);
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
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_JSON_ARRAY_ITEMS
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
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_JSON_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      appendItem(out, sanitizeJsonValue(dense[i], depth + 1));
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_JSON_KEYS);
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
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }

  return undefined;
}

function safeRequestHeaders(request: Request): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed/revoked request objects.
  }
  return new Headers();
}

function safeHeaderGet(headers: Headers, name: string): string | null {
  try {
    const value = headers.get(name);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function parseStrictContentLength(
  rawLength: string | null
): number | null | 'invalid' {
  if (rawLength === null) return null;
  if (CTRL_CHAR_RE.test(rawLength)) return 'invalid';
  const cleanLen = sanitizeLoneSurrogates(rawLength).trim();
  if (cleanLen.length === 0) return null;
  if (!CONTENT_LENGTH_RE.test(cleanLen)) return 'invalid';
  const declared = Number(cleanLen);
  if (!Number.isSafeInteger(declared) || declared < 0) return 'invalid';
  return normalizeZero(declared);
}

/** The body as text, or null once it passes `limit` bytes (stops reading there). */
async function readCapped(
  request: Request,
  limit: number
): Promise<string | null> {
  const headers = safeRequestHeaders(request);
  const rawLength = safeHeaderGet(headers, 'content-length');
  const declaredLength = parseStrictContentLength(rawLength);
  if (declaredLength === 'invalid') return null;
  if (declaredLength !== null && declaredLength > limit) return null;

  let body: ReadableStream<Uint8Array> | null = null;
  try {
    body = request.body;
  } catch {
    return null;
  }
  if (!body || typeof body.getReader !== 'function') return '';
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        return null;
      }
      const chunkLen = value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        await reader.cancel().catch(() => {});
        return null;
      }
      size += chunkLen;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      appendItem(chunks, value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const c = chunks[i];
    if (!c) continue;
    all.set(c, at);
    at += c.byteLength;
  }
  return sanitizeLoneSurrogates(new TextDecoder().decode(all));
}

/** True the first time a key is seen in the window, while the table has room. */
function firstInWindow(key: string, now: number): boolean {
  const safeNow = Number.isFinite(now) ? normalizeZero(now) : Date.now();
  const last = seen.get(key);
  if (last !== undefined && safeNow - last < DEDUPE_WINDOW_MS) return false;
  if (last === undefined && seen.size >= MAX_DISTINCT) {
    for (const [k, t] of seen) {
      if (safeNow - t >= DEDUPE_WINDOW_MS) seen.delete(k);
    }
    if (seen.size >= MAX_DISTINCT) return false;
  }
  seen.set(key, safeNow);
  return true;
}

/** True for a body type a browser reports violations with, or none at all. */
function isReportContentType(header: string | null): boolean {
  if (!header) return true;
  if (CTRL_CHAR_RE.test(header)) return false;
  const clean = sanitizeLoneSurrogates(header);
  const semi = clean.indexOf(';');
  const type = (semi === -1 ? clean : clean.slice(0, semi))
    .trim()
    .toLowerCase();
  return REPORT_CONTENT_TYPES.has(type);
}

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
};

function noContentResponse(): NextResponse {
  return new NextResponse(null, { status: 204, headers: NO_STORE_HEADERS });
}

/**
 * POST /api/csp-report: violation reports of the report-only Content Security
 * Policy (DOS/Rate#1311). It reads the legacy `report-uri` body and the batched
 * Reporting API body (`report-to`, DOS/Rate#2239). A report needs a directive and a page on
 * this site's origin; each distinct one is logged once per window, without query strings, so
 * the report window can be read from the logs before the policy is enforced. A body of
 * another type, one over the size cap and everything else that is not a report answers 204
 * before any parsing. Always 204.
 */
export async function POST(request: Request) {
  try {
    if (request === null || typeof request !== 'object') {
      return noContentResponse();
    }
    const headers = safeRequestHeaders(request);
    if (!isReportContentType(safeHeaderGet(headers, 'content-type'))) {
      return noContentResponse();
    }
    const text = await readCapped(request, MAX_REPORT_BYTES);
    if (!text) return noContentResponse();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return noContentResponse();
    }
    const sanitized = sanitizeJsonValue(parsed);
    const violations = denseArrayItems(
      parseCspViolations(sanitized),
      MAX_JSON_ARRAY_ITEMS
    );
    if (violations.length === 0) return noContentResponse();
    let rawUrl: unknown;
    try {
      rawUrl = request.url;
    } catch {
      return noContentResponse();
    }
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
      return noContentResponse();
    }
    const url = new URL(sanitizeLoneSurrogates(rawUrl));
    const origin = url.origin;
    // Which report-only policy sent it: the measured inline-script one and the cached-page one
    // tag their report endpoints; any other value, or none, is the strict nonce policy
    // (DOS/Rate#1323, #1348).
    const rawTag = url.searchParams.get('policy');
    const tag =
      typeof rawTag === 'string' ? sanitizeLoneSurrogates(rawTag) : '';
    const policy =
      tag === CSP_INLINE_POLICY_TAG || tag === CSP_CACHED_POLICY_TAG
        ? tag
        : 'strict';
    const now = Date.now();
    for (let i = 0; i < violations.length; i += 1) {
      const violation = violations[i];
      if (!isPlainRecord(violation)) continue;
      const directive = sanitizeLogField(
        violation.directive,
        MAX_DIRECTIVE_UNITS
      );
      const page = sanitizeLogField(violation.page, MAX_LOG_FIELD_UNITS);
      const blocked = sanitizeLogField(violation.blocked, MAX_LOG_FIELD_UNITS);
      const source = sanitizeLogField(violation.source, MAX_LOG_FIELD_UNITS);
      const line = sanitizeLogLine(violation.line);
      if (
        !directive ||
        !DIRECTIVE_RE.test(directive) ||
        !page ||
        !page.startsWith(`${origin}/`)
      ) {
        continue;
      }
      if (
        firstInWindow(
          `${policy}|${directive}|${blocked ?? ''}|${page}|${source ?? ''}`,
          now
        )
      ) {
        log.warn('csp violation', {
          policy,
          directive,
          blocked,
          page,
          source,
          line,
        });
      }
    }
  } catch {
    // Not a report: nothing to log.
  }
  return noContentResponse();
}
