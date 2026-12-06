export interface CspViolation {
  directive: string;
  page: string | undefined;
  blocked: string | undefined;
  source: string | undefined;
  line: number | undefined;
}

export const MAX_CSP_BATCH_ENTRIES = 20;

const MAX_DIRECTIVE_LENGTH = 60;
const MAX_LINE_NUMBER = 10_000_000;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSIGNED_INT_RE = /^\d+$/;
// Unpaired UTF-16 surrogate halves (rejected by strict JSON/PostgreSQL serializers).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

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
  // still read exclusively via ownProp, while Date/Map/Set/class instances are rejected.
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

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function sanitizeDirective(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const cleaned = value.replace(LONE_SURROGATE_RE, '');
  if (cleaned.length === 0) return '';
  return clipCodePoints(cleaned, MAX_DIRECTIVE_LENGTH);
}

function readOwnDirective(
  record: Record<string, unknown>,
  primaryKey: string,
  fallbackKey: string
): string {
  const primary = sanitizeDirective(ownProp(record, primaryKey));
  if (primary.length > 0) {
    return primary;
  }
  const fallback = sanitizeDirective(ownProp(record, fallbackKey));
  if (fallback.length > 0) {
    return fallback;
  }
  return '';
}

/**
 * Normalizes a CSP report URL or keyword (`inline`, `eval`, `data:`, etc.)
 * into a bounded single-line string suitable for structured logs.
 */
export function sanitizeCspShortUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return undefined;
  try {
    const url = new URL(clean);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return clipCodePoints(`${url.origin}${url.pathname}`, 200);
    }
    return clipCodePoints(clean, 40);
  } catch {
    return clipCodePoints(clean, 40);
  }
}

/**
 * Parses a CSP line number, accepting only positive safe integers up to
 * 10,000,000 (as numbers or unsigned integer strings).
 */
export function parsePositiveSafeLine(value: unknown): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (
    typeof value === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    UNSIGNED_INT_RE.test(value)
  ) {
    n = Number(value);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_LINE_NUMBER
    ? n
    : undefined;
}

function fromLegacy(report: Record<string, unknown>): CspViolation {
  return {
    directive: readOwnDirective(
      report,
      'effective-directive',
      'violated-directive'
    ),
    page: sanitizeCspShortUrl(ownProp(report, 'document-uri')),
    blocked: sanitizeCspShortUrl(ownProp(report, 'blocked-uri')),
    source: sanitizeCspShortUrl(ownProp(report, 'source-file')),
    line: parsePositiveSafeLine(ownProp(report, 'line-number')),
  };
}

function fromReportingApi(body: Record<string, unknown>): CspViolation {
  return {
    directive: readOwnDirective(
      body,
      'effectiveDirective',
      'violatedDirective'
    ),
    page: sanitizeCspShortUrl(ownProp(body, 'documentURL')),
    blocked: sanitizeCspShortUrl(ownProp(body, 'blockedURL')),
    source: sanitizeCspShortUrl(ownProp(body, 'sourceFile')),
    line: parsePositiveSafeLine(ownProp(body, 'lineNumber')),
  };
}

/**
 * Extracts up to `MAX_CSP_BATCH_ENTRIES` CSP violations from either a Reporting
 * API batch array or a legacy `csp-report` envelope.
 */
export function parseCspViolations(parsed: unknown): CspViolation[] {
  if (safeIsArray(parsed)) {
    let length: number;
    try {
      length = parsed.length;
    } catch {
      return [];
    }
    if (!Number.isSafeInteger(length) || length <= 0) return [];
    let keys: string[];
    try {
      keys = Object.keys(parsed);
    } catch {
      return [];
    }
    const out: CspViolation[] = [];
    let inspected = 0;
    for (let i = 0; i < keys.length; i += 1) {
      if (inspected >= MAX_CSP_BATCH_ENTRIES) break;
      const key = keys[i]!;
      if (!isArrayIndexKey(key, length)) continue;
      inspected += 1;
      let entry: unknown;
      try {
        if (!Object.hasOwn(parsed, key)) continue;
        entry = parsed[Number(key)];
      } catch {
        continue;
      }
      if (!isPlainRecord(entry)) continue;
      if (ownProp(entry, 'type') !== 'csp-violation') continue;
      const body = ownProp(entry, 'body');
      if (!isPlainRecord(body)) continue;
      appendItem(out, fromReportingApi(body));
    }
    return out;
  }
  if (isPlainRecord(parsed)) {
    const report = ownProp(parsed, 'csp-report');
    if (isPlainRecord(report)) {
      const out: CspViolation[] = [];
      appendItem(out, fromLegacy(report));
      return out;
    }
  }
  return [];
}
