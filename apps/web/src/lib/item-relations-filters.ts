import {
  parseRelationFilterParamName,
  type RelationTypeCode,
} from '@repo/shared-data/rules';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_SCAN = 5_000;
const MAX_ENTRIES_SCAN = 512;
const MAX_FILTER_TOKENS_SCAN = 200;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const SAFE_CATEGORY_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONTROL_CHAR_REPLACE_RE = /\p{Cc}+/gu;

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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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

function readOwnArrayItems(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function readOwnEntries(
  record: unknown,
  maxEntries = MAX_ENTRIES_SCAN
): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  if (!isPlainRecord(record)) return out;
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxEntries; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(record, key)) continue;
      appendItem(out, [key, record[key]]);
    } catch {
      // Ignore throwing getters on individual properties.
    }
  }
  return out;
}

export function sanitizeRelationUuid(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw.replace(CONTROL_CHAR_REPLACE_RE, '').trim().toLowerCase();
  if (!UUID_REGEX.test(cleaned)) return '';
  if (/^0+$/.test(cleaned.replace(/-/g, ''))) return '';
  return cleaned;
}

export function sanitizeRelationSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw
    .replace(CONTROL_CHAR_REPLACE_RE, '')
    .trim()
    .toLowerCase()
    .slice(0, 120);
  if (
    !SAFE_SLUG_REGEX.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.')
  ) {
    return '';
  }
  return cleaned;
}

export function sanitizeRelationCategorySlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw
    .replace(CONTROL_CHAR_REPLACE_RE, '')
    .trim()
    .toLowerCase()
    .slice(0, 64);
  return SAFE_CATEGORY_SLUG_REGEX.test(cleaned) ? cleaned : '';
}

/**
 * Extracts active `rel_<relation_type>` filter values (slugs or UUIDs) from
 * URL search params. Returns an empty object when no valid relation filter is active.
 */
export function parseActiveRelationFilters(
  rawSearch: Record<string, string | string[] | undefined>
): Partial<Record<RelationTypeCode, string[]>> {
  const result: Partial<Record<RelationTypeCode, string[]>> = {};
  if (!isPlainRecord(rawSearch)) return result;

  const entries = readOwnEntries(rawSearch);
  for (let i = 0; i < entries.length; i += 1) {
    const [paramName, rawValue] = entries[i]!;
    const relationType = parseRelationFilterParamName(paramName);
    if (!relationType) continue;
    const rawList: unknown[] = safeIsArray(rawValue)
      ? readOwnArrayItems(rawValue)
      : typeof rawValue === 'string'
        ? [rawValue]
        : [];
    const values: string[] = [];
    const seen = new Set<string>();
    for (let j = 0; j < rawList.length; j += 1) {
      const chunk = rawList[j];
      if (typeof chunk !== 'string') continue;
      const tokens = chunk.split(',', MAX_FILTER_TOKENS_SCAN);
      for (let k = 0; k < tokens.length; k += 1) {
        const token = tokens[k]!;
        const cleaned =
          sanitizeRelationUuid(token) || sanitizeRelationSlug(token);
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        appendItem(values, cleaned);
        if (values.length >= 20) break;
      }
      if (values.length >= 20) break;
    }
    if (values.length > 0) {
      setOwnProperty(result, relationType, values);
    }
  }
  return result;
}
