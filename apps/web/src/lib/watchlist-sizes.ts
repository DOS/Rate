// The size picker of a watchlist entry that names a whole Item (DOS/Rate#1278).
// Price alerts stay per size (design doc Q5): while `RATE_ITEM_MODEL` is on,
// the watchlist API answers such an entry with `size_required`, and a save
// with 422 `SIZE_REQUIRED`, until a size is chosen. Pure, for the client.

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const VALID_SLUG_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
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

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

const MAX_NUMERIC_RAW_LEN = 64;
const MAX_WATCHLIST_VARIANTS = 500;

function parsePositiveNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const normalized = normalizeZero(raw);
    return normalized > 0 ? normalized : null;
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_NUMERIC_RAW_LEN) return null;
    const trimmed = sanitizeLoneSurrogates(raw).trim();
    if (!DECIMAL_NUMBER_RE.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    const normalized = normalizeZero(parsed);
    return normalized > 0 ? normalized : null;
  }
  return null;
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
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function createChoice(
  slug: string,
  name: string,
  label: string,
  minPrice: number
): WatchlistSizeChoice {
  const choice = {} as WatchlistSizeChoice;
  setOwnProperty(choice, 'slug', slug);
  setOwnProperty(choice, 'name', name);
  setOwnProperty(choice, 'label', label);
  setOwnProperty(choice, 'minPrice', minPrice);
  return choice;
}

export interface WatchlistSizeChoice {
  slug: string;
  name: string;
  label: string;
  minPrice: number;
}

/** The sizes to choose from, in the API's order, one per label. */
export function watchlistSizeChoices(
  rawVariants: unknown,
  formatStorage: (gb: number) => string
): WatchlistSizeChoice[] {
  if (!safeIsArray(rawVariants)) return [];
  const out: WatchlistSizeChoice[] = [];
  const labels = new Set<string>();
  const canFormatStorage = typeof formatStorage === 'function';

  forEachOwnArrayItem(rawVariants, (raw) => {
    if (!isPlainRecord(raw)) return;
    const rawSlug = ownProp(raw, 'slug');
    const slug = typeof rawSlug === 'string' ? rawSlug : '';
    if (!VALID_SLUG_RE.test(slug) || UNSAFE_KEYS.has(slug)) return;

    const gb = parsePositiveNumber(ownProp(raw, 'storage_gb'));
    let label = '';
    if (gb !== null && canFormatStorage) {
      try {
        const formatted = formatStorage(gb);
        if (typeof formatted === 'string') {
          label = sanitizeLoneSurrogates(formatted);
        }
      } catch {
        label = '';
      }
    }
    if (!label) {
      const rawVariantKey = ownProp(raw, 'variant_key');
      if (typeof rawVariantKey === 'string') {
        label = sanitizeLoneSurrogates(rawVariantKey);
      }
    }
    if (!label || labels.has(label)) return;
    labels.add(label);

    const rawName = ownProp(raw, 'name');
    const cleanName =
      typeof rawName === 'string' ? sanitizeLoneSurrogates(rawName) : '';
    const price = parsePositiveNumber(ownProp(raw, 'min_price'));
    appendItem(out, createChoice(slug, cleanName || slug, label, price ?? 0));
    if (out.length >= MAX_WATCHLIST_VARIANTS) return false;
  });

  return out;
}

/** Whether a save answer means "choose a size first". */
export function isSizeRequiredAnswer(
  status: number,
  payload: unknown
): boolean {
  if (
    typeof status !== 'number' ||
    !Number.isFinite(status) ||
    status !== 422
  ) {
    return false;
  }
  return ownProp(payload, 'code') === 'SIZE_REQUIRED';
}
