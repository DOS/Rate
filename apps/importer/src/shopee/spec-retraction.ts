const MAX_SPEC_ARRAY_ITEMS = 50_000;
const MAX_CLONE_DEPTH = 16;
const MAX_SPEC_PATH_LENGTH = 512;
const MAX_SPEC_TEXT_LENGTH = 4096;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isCanonicalArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  if (key.length > 1 && key.charCodeAt(0) === 48) return false;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function definePlainProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(obj, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
}

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_SPEC_ARRAY_ITEMS): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, maxItems)
      : 0;
  if (limit === 0) {
    return [];
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i]!;
    if (!isCanonicalArrayIndex(key)) continue;
    const idx = Number(key);
    if (idx < limit) {
      appendArrayElement(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const out: T[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    try {
      if (Object.prototype.hasOwnProperty.call(value, idx)) {
        appendArrayElement(out, value[idx] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function cloneOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_CLONE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const items = denseArrayElements(value, MAX_SPEC_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < items.length; i += 1) {
        appendArrayElement(out, cloneOwnPlainTree(items[i], depth + 1, seen));
      }
      return out;
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return out;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (isUnsafeObjectKey(key)) continue;
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW || prop === undefined) continue;
      const cloned = cloneOwnPlainTree(prop, depth + 1, seen);
      if (cloned !== undefined) {
        definePlainProp(out, key, cloned);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Removes retracted spec paths ("battery.fast_charging_w", "key_specs.ram"): values an
 * earlier, unsourced seed wrote that the sources do not support. Both the backfill and the
 * Arena sync merge field by field, so without this a retracted value would survive, or be
 * written back (DOS/Rate#1459). Pure: the input is cloned, never changed.
 */
export function withoutRetractedSpecs<T>(
  value: T,
  paths: readonly string[] | undefined,
  scope: 'specifications' | 'key_specs'
): T {
  if (!isPlainRecord(value)) return value;
  if (scope !== 'specifications' && scope !== 'key_specs') return value;
  const safePaths = denseArrayElements<unknown>(paths, MAX_SPEC_ARRAY_ITEMS);
  if (safePaths.length === 0) return value;
  const copy = (cloneOwnPlainTree(value) as Record<string, unknown> | undefined) ?? {};
  for (let i = 0; i < safePaths.length; i += 1) {
    const path = safePaths[i];
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      path.length > MAX_SPEC_PATH_LENGTH ||
      /\p{Cc}/u.test(path) ||
      hasLoneSurrogate(path)
    ) {
      continue;
    }
    const parts = path.split('.');
    if (parts.length > 2) continue;
    const p0 = parts.length > 0 && Object.hasOwn(parts, 0) ? parts[0] : undefined;
    const p1 = parts.length > 1 && Object.hasOwn(parts, 1) ? parts[1] : undefined;
    const own = scope === 'key_specs' ? p0 === 'key_specs' : p0 !== 'key_specs';
    if (!own) continue;
    const group = scope === 'key_specs' ? p1 : p0;
    const field = scope === 'key_specs' ? undefined : p1;
    if (!group || isUnsafeObjectKey(group)) continue;
    if (field === undefined) {
      if (Object.hasOwn(copy, group)) {
        delete copy[group];
      }
      continue;
    }
    if (field === '' || isUnsafeObjectKey(field)) continue;
    if (!Object.hasOwn(copy, group)) continue;
    const record = copy[group];
    if (isPlainRecord(record) && Object.hasOwn(record, field)) {
      // A group the retraction empties stays as {}: the spec audit and publish-masters
      // require the group (DOS/Rate#1792).
      delete record[field];
    }
  }
  return copy as T;
}

/**
 * Whether a spec page's model name can be the Item's model: it names the first word of the
 * Item key's model part ("iphone" of "iphone-18-pro-max", "galaxy", "watch", "17" of Xiaomi
 * "17-pro-max"). Loose on purpose (a page name need not carry a key's size or chip, "Apple
 * Watch Series 11" for "watch-series-11-46mm"), it still keeps a page for another device
 * ("itel A95" under an iPhone 18 Pro Max URL) off the Item (DOS/Rate#1459).
 */
export function specPageMatchesItem(modelName: unknown, itemKey: string): boolean {
  if (typeof modelName !== 'string' || typeof itemKey !== 'string') return false;
  if (
    modelName.length === 0 ||
    modelName.length > MAX_SPEC_TEXT_LENGTH ||
    itemKey.length === 0 ||
    itemKey.length > MAX_SPEC_PATH_LENGTH
  ) {
    return false;
  }
  if (
    /\p{Cc}/u.test(modelName) ||
    /\p{Cc}/u.test(itemKey) ||
    hasLoneSurrogate(modelName) ||
    hasLoneSurrogate(itemKey)
  ) {
    return false;
  }
  const colonIdx = itemKey.indexOf(':');
  if (colonIdx === -1) return false;
  const nextColonIdx = itemKey.indexOf(':', colonIdx + 1);
  const modelSlug =
    nextColonIdx === -1 ? itemKey.slice(colonIdx + 1) : itemKey.slice(colonIdx + 1, nextColonIdx);
  if (!modelSlug) return false;
  let first = '';
  const slugParts = modelSlug.split('-');
  for (let i = 0; i < slugParts.length; i += 1) {
    if (!Object.hasOwn(slugParts, i)) continue;
    const part = slugParts[i];
    if (part) {
      first = part.toLowerCase();
      break;
    }
  }
  if (!first) return false;
  const tokens = modelName.toLowerCase().split(/[^a-z0-9]+/);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!Object.hasOwn(tokens, i)) continue;
    if (tokens[i] === first) return true;
  }
  return false;
}
