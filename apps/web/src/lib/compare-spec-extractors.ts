/**
 * Pure, rules-free compare numeric spec extractors (`resolveCompareDisplaySizeInch`,
 * `resolveCompareRamGb`, `resolveCompareStorageGb`, `resolveCompareMemoryScore`,
 * and `resolveCompareBatteryMah`).
 *
 * Kept separate from `rate-domain.ts` so client workspaces (`DeepInspectWorkspace`,
 * `product-competitors`, compare views) never pull `rate-domain-core` or
 * `@repo/shared-data/rules` into their chunks (DOS/Rate#4018).
 */
import type { MasterProduct as SharedMasterProduct } from '@repo/shared-data';
import { parseFiniteNumericSpec } from './rate-domain-shell';

const DANGEROUS_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_COMPARE_DISPLAY_INCH = 100;
const MAX_COMPARE_RAM_GB = 2048;
const MAX_COMPARE_STORAGE_GB = 65536;
const MAX_COMPARE_BATTERY_MAH = 100_000;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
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
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (DANGEROUS_PROP_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeGetOwnRecord(
  obj: Record<string, unknown>,
  key: string
): Record<string, unknown> | null {
  const value = safeGetOwn(obj, key);
  return isPlainRecord(value) ? value : null;
}

function toBoundedKeySpecText(value: unknown, maxLen = 256): string {
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.trunc(maxLen), 1024)
      : 256;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(normalizeZero(value)) : '';
  }
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, safeMaxLen);
}

function toPositiveFiniteSpec(
  value: unknown,
  minExclusive: number,
  maxInclusive: number
): number | null {
  const n = parseFiniteNumericSpec(value);
  return Number.isFinite(n) && n > minExclusive && n <= maxInclusive
    ? normalizeZero(n)
    : null;
}

export function resolveCompareDisplaySizeInch(
  p: Pick<
    SharedMasterProduct,
    'screen_size_inch' | 'specifications' | 'key_specs'
  >
): number | null {
  if (!isPlainRecord(p)) return null;
  const specs = safeGetOwnRecord(p, 'specifications');
  const display = specs ? safeGetOwnRecord(specs, 'display') : null;
  const fromSpecs = toPositiveFiniteSpec(
    display ? safeGetOwn(display, 'size_inch') : undefined,
    0.5,
    MAX_COMPARE_DISPLAY_INCH
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const fromTop = toPositiveFiniteSpec(
    safeGetOwn(p, 'screen_size_inch'),
    0.5,
    MAX_COMPARE_DISPLAY_INCH
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const ks = safeGetOwnRecord(p, 'key_specs');
  // Up to two decimals ("6.78 inch"), never starting mid-number: with one
  // decimal only, "6.78" matched as 78 (DOS/Rate#546 release-gate review).
  const m = toBoundedKeySpecText(
    ks ? safeGetOwn(ks, 'screen') : undefined
  ).match(/(?<![\d.,])(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:inch|in\b|")/i);
  if (m?.[1]) {
    const parsed = toPositiveFiniteSpec(m[1], 0.5, MAX_COMPARE_DISPLAY_INCH);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function resolveCompareRamGb(
  p: Pick<SharedMasterProduct, 'ram_gb' | 'specifications' | 'key_specs'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const fromTop = toPositiveFiniteSpec(
    safeGetOwn(p, 'ram_gb'),
    0,
    MAX_COMPARE_RAM_GB
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const specs = safeGetOwnRecord(p, 'specifications');
  const hardware = specs ? safeGetOwnRecord(specs, 'hardware') : null;
  const fromSpecs = toPositiveFiniteSpec(
    hardware ? safeGetOwn(hardware, 'ram_gb') : undefined,
    0,
    MAX_COMPARE_RAM_GB
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const ks = safeGetOwnRecord(p, 'key_specs');
  const m = toBoundedKeySpecText(ks ? safeGetOwn(ks, 'ram') : undefined).match(
    /(?<![\d.,])(\d{1,4})\s*GB/i
  );
  if (m?.[1]) {
    const parsed = toPositiveFiniteSpec(m[1], 0, MAX_COMPARE_RAM_GB);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function resolveCompareStorageGb(
  p: Pick<SharedMasterProduct, 'storage_gb' | 'specifications' | 'key_specs'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const fromTop = toPositiveFiniteSpec(
    safeGetOwn(p, 'storage_gb'),
    0,
    MAX_COMPARE_STORAGE_GB
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const specs = safeGetOwnRecord(p, 'specifications');
  const hardware = specs ? safeGetOwnRecord(specs, 'hardware') : null;
  const fromSpecs = toPositiveFiniteSpec(
    hardware ? safeGetOwn(hardware, 'storage_gb') : undefined,
    0,
    MAX_COMPARE_STORAGE_GB
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const ks = safeGetOwnRecord(p, 'key_specs');
  const m = toBoundedKeySpecText(
    ks ? safeGetOwn(ks, 'storage') : undefined
  ).match(/(?<![\d.,])(\d{1,6}(?:[.,]\d{1,4})?)\s*(TB|GB)/i);
  if (m?.[1] && m?.[2]) {
    const val = Number(m[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0) {
      const gb = m[2].toUpperCase() === 'TB' ? Math.round(val * 1024) : val;
      if (Number.isFinite(gb) && gb > 0 && gb <= MAX_COMPARE_STORAGE_GB) {
        return normalizeZero(gb);
      }
    }
  }
  return null;
}

export function resolveCompareMemoryScore(
  p: Pick<
    SharedMasterProduct,
    'ram_gb' | 'storage_gb' | 'specifications' | 'key_specs'
  >
): number {
  if (!isPlainRecord(p)) return 0;
  const ram = resolveCompareRamGb(p) ?? 0;
  const rom = resolveCompareStorageGb(p) ?? 0;
  const score = ram * 1000 + rom;
  return Number.isFinite(score) ? normalizeZero(score) : 0;
}

export function resolveCompareBatteryMah(
  p: Pick<SharedMasterProduct, 'battery_mah' | 'specifications' | 'key_specs'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const specs = safeGetOwnRecord(p, 'specifications');
  const battery = specs ? safeGetOwnRecord(specs, 'battery') : null;
  const fromSpecs = toPositiveFiniteSpec(
    battery ? safeGetOwn(battery, 'capacity_mah') : undefined,
    0,
    MAX_COMPARE_BATTERY_MAH
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const fromTop = toPositiveFiniteSpec(
    safeGetOwn(p, 'battery_mah'),
    0,
    MAX_COMPARE_BATTERY_MAH
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const ks = safeGetOwnRecord(p, 'key_specs');
  const m = toBoundedKeySpecText(
    ks ? safeGetOwn(ks, 'battery') : undefined
  ).match(/(?<![\d.,])(\d{1,2}[.,]\d{3}|\d{2,6})\s*mAh/i);
  if (m?.[1]) {
    const cleaned = m[1].replace(/[.,]/g, '');
    const parsed = toPositiveFiniteSpec(cleaned, 0, MAX_COMPARE_BATTERY_MAH);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}
