/**
 * Bluetooth values stored as the version only ("6.0", "5.3"), the form DOS/Rate#1910 gave the
 * canonical iPhones. Spec pages and the AI enricher state "6.0, A2DP, LE": profile names
 * are not a version, and a re-run of any writer (seed backfill, AI enrich, Arena sync) would
 * write them back over a clean value (DOS/Rate#1955). Pure: no input is changed.
 */

const MAX_BLUETOOTH_VALUE_LENGTH = 2048;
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

function stripLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i]! + value[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += value[i]!;
  }
  return out;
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

function everyOwnPlainValue(
  record: Record<string, unknown>,
  predicate: (value: unknown) => boolean
): boolean {
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return false;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) return false;
    const value = readOwnPropStrict(record, key);
    if (value === OWN_PROP_THREW) return false;
    if (!predicate(value)) return false;
  }
  return true;
}

function cloneOwnPlainShallow(
  record: Record<string, unknown>,
  overrideKey: string,
  overrideValue: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    keys = [];
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key) || key === overrideKey) continue;
    const val = readOwnPropStrict(record, key);
    if (val === OWN_PROP_THREW) continue;
    definePlainProp(out, key, val);
  }
  if (!isUnsafeObjectKey(overrideKey)) {
    definePlainProp(out, overrideKey, overrideValue);
  }
  return out;
}

const PROFILE_TOKEN = '(?:A2DP|AVRCP|HFP|HSP|LE|LDAC|aptX|AAC|SBC|LC3|LHDC)\\b';
// A version (optionally "Bluetooth 5.3"), then a list: "6.0, A2DP, LE", "5.4; LDAC", "5.3 (SBC)",
// "5.3/LE Audio", "5.3 LE". A comma directly before a digit is a decimal comma ("5,3"), and
// "5.4 Wireless Card" is not a list.
const BLUETOOTH_VERSION_WITH_LIST_RE = new RegExp(
  `^\\s*(?:Bluetooth\\s+)?(\\d+(?:\\.\\d+)?)\\s*(?:(?:,(?!\\d)|[;(/])\\s*\\S|\\s+${PROFILE_TOKEN})`,
  'i'
);

/** The version of "6.0, A2DP, LE"; a value that does not start with a version is returned as is. */
export function bluetoothVersionOnly(value: string): string {
  if (typeof value !== 'string') return '';
  const safeValue = stripLoneSurrogates(value);
  const trimmedStart = safeValue.trimStart();
  if (trimmedStart.length === 0 || trimmedStart.length > MAX_BLUETOOTH_VALUE_LENGTH) {
    return safeValue;
  }
  const match = BLUETOOTH_VERSION_WITH_LIST_RE.exec(trimmedStart);
  if (!match || !Object.hasOwn(match, 1)) return safeValue;
  const version = match[1];
  return typeof version === 'string' ? version : safeValue;
}

const hasNoValue = (group: Record<string, unknown>): boolean =>
  everyOwnPlainValue(group, v => v === undefined || v === null);

/**
 * Earbuds keep their codecs in `connectivity.bluetooth` (the enricher prompt asks for them
 * there: "put their codecs in connectivity.bluetooth"), so only they are left alone.
 * `category_slug` is trusted first. A master with no slug is an earbud only in the seeds'
 * earbud shape (DOS/Rate#1793): a `display` group with no value and a `cellular` group that
 * states no network (nothing but `has_5g: false` or empty). A phone or tablet missing its
 * display values but with a network field (`has_5g: true`, bands) is cut.
 */
export function keepsBluetoothCodecs(specs: Record<string, unknown>): boolean {
  if (!isPlainRecord(specs)) return false;
  const rawSlug = readOwnPropStrict(specs, 'category_slug');
  if (rawSlug === OWN_PROP_THREW) return false;
  const slug = typeof rawSlug === 'string' ? rawSlug : '';
  if (slug) return slug === 'earbuds';
  const display = readOwnPropStrict(specs, 'display');
  if (display === OWN_PROP_THREW || !isPlainRecord(display)) return false;
  if (!hasNoValue(display)) return false;
  const cellular = readOwnPropStrict(specs, 'cellular');
  if (cellular === OWN_PROP_THREW) return false;
  if (cellular === undefined || cellular === null) return true;
  if (!isPlainRecord(cellular)) return false;
  return everyOwnPlainValue(cellular, v => v === undefined || v === null || v === false);
}

/** `specs` with `connectivity.bluetooth` cut to its version, except for earbuds. */
export function withBluetoothVersionOnly<T extends Record<string, unknown>>(specs: T): T {
  if (!isPlainRecord(specs)) return specs;
  const connectivity = readOwnPropStrict(specs, 'connectivity');
  if (connectivity === OWN_PROP_THREW || !isPlainRecord(connectivity)) {
    return specs;
  }
  const bluetooth = readOwnPropStrict(connectivity, 'bluetooth');
  if (
    bluetooth === OWN_PROP_THREW ||
    typeof bluetooth !== 'string' ||
    keepsBluetoothCodecs(specs)
  ) {
    return specs;
  }
  const version = bluetoothVersionOnly(bluetooth);
  if (version === bluetooth) return specs;
  const nextConnectivity = cloneOwnPlainShallow(connectivity, 'bluetooth', version);
  return cloneOwnPlainShallow(specs, 'connectivity', nextConnectivity) as T;
}
