import type {
  KeySpecs,
  MasterProduct,
  ProductSpecifications,
} from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  resolveCompareBatteryMah,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '@/lib/compare-spec-extractors';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
} from './client-guards';

const MAX_COMPETITOR_VND_PRICE = 1_000_000_000;
const MAX_COMPETITOR_PEERS_SCAN = 1_000;
const MAX_SPEC_SEGMENT_LENGTH = 80;
const MAX_RAW_TEXT_LEN = 2_048;
const MAX_RAW_PRICE_TEXT_LEN = 128;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  if (out.length < value.length && !/\s/.test(value[out.length]!)) {
    const lastSpace = out.lastIndexOf(' ');
    if (lastSpace >= Math.floor(maxUnits * 0.5)) {
      return out.slice(0, lastSpace).trimEnd();
    }
  }
  return out.trimEnd();
}

function toValidCompetitorPrice(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = normalizeZero(value);
  } else {
    if (
      value.length > MAX_RAW_PRICE_TEXT_LEN ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return 0;
    }
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !/^[+-]?0[xbo]/i.test(cleaned)
    ) {
      n = normalizeZero(Number(cleaned));
    }
  }
  return Number.isFinite(n) && n > 0 && n <= MAX_COMPETITOR_VND_PRICE ? n : 0;
}

function normalizeCompetitorSlug(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_RAW_TEXT_LEN ||
    HAS_LONE_SURROGATE_RE.test(value)
  ) {
    return '';
  }
  const cleaned = value
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase()
    .slice(0, 256);
  if (
    !cleaned ||
    UNSAFE_KEYS.has(cleaned) ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleaned) ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function sanitizeSpecSegment(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded = truncateUtf16Safe(value, MAX_RAW_TEXT_LEN);
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_SPEC_SEGMENT_LENGTH);
}

function toPositiveFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const normalized = normalizeZero(value);
  return normalized > 0 ? normalized : null;
}

interface RankedPeerCandidate<T> {
  readonly peer: T;
  readonly price: number;
}

/**
 * Category peers for the "direct competitors" strip on a product page: priced
 * peers first (closest price first), unpriced peers last (DOS/Rate#558).
 */
export function rankRelatedCompetitors<
  T extends Pick<MasterProduct, 'slug' | 'min_price'>,
>(
  peers: readonly T[],
  currentSlug: string,
  currentMinPrice: number,
  limit = 3
): T[] {
  if (!safeIsArray(peers)) return [];
  const safeCurrentSlug = normalizeCompetitorSlug(currentSlug);
  const safeBasePrice = toValidCompetitorPrice(currentMinPrice);
  const safeLimit =
    typeof limit === 'number' &&
    Number.isFinite(limit) &&
    normalizeZero(limit) >= 0
      ? Math.min(50, Math.floor(normalizeZero(limit)))
      : 3;
  if (safeLimit === 0) return [];

  const length = safeArrayLength(peers);
  if (length === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(peers);
  } catch {
    return [];
  }

  const candidates: RankedPeerCandidate<T>[] = [];
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_COMPETITOR_PEERS_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let rawPeer: unknown;
    try {
      if (!Object.hasOwn(peers, key)) continue;
      rawPeer = peers[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainOrDelegatedRecord(rawPeer)) continue;
    const peerSlug = normalizeCompetitorSlug(ownProp(rawPeer, 'slug'));
    if (!peerSlug || peerSlug === safeCurrentSlug) continue;
    const price = toValidCompetitorPrice(ownProp(rawPeer, 'min_price'));
    appendItem(candidates, {
      peer: rawPeer as unknown as T,
      price,
    });
  }

  candidates.sort((a, b) => {
    if (a.price > 0 !== b.price > 0) return a.price > 0 ? -1 : 1;
    return (
      Math.abs(a.price - safeBasePrice) - Math.abs(b.price - safeBasePrice)
    );
  });

  const out: T[] = [];
  const count = Math.min(candidates.length, safeLimit);
  for (let i = 0; i < count; i += 1) {
    appendItem(out, candidates[i]!.peer);
  }
  return out;
}

/** Price difference to show on a peer card, or 0 when either side has no price. */
export function peerPriceDelta(
  peerPrice: number,
  currentMinPrice: number
): number {
  const safePeer = toValidCompetitorPrice(peerPrice);
  const safeCurrent = toValidCompetitorPrice(currentMinPrice);
  return safePeer > 0 && safeCurrent > 0
    ? normalizeZero(safePeer - safeCurrent)
    : 0;
}

type KeySpecProductInput = Pick<
  MasterProduct,
  'key_specs' | 'specifications' | 'ram_gb' | 'storage_gb' | 'battery_mah'
>;

function sanitizeKeySpecInput(
  storedProduct: Record<string, unknown>
): KeySpecProductInput {
  const cleanKeySpecs = Object.create(null) as Record<string, unknown>;
  const rawKeySpecs = ownProp(storedProduct, 'key_specs');
  if (isPlainOrDelegatedRecord(rawKeySpecs)) {
    for (const key of ['chip', 'ram', 'storage', 'battery'] as const) {
      const val = ownProp(rawKeySpecs, key);
      if (val !== undefined && val !== null) cleanKeySpecs[key] = val;
    }
  }

  const cleanSpecs = Object.create(null) as Record<string, unknown>;
  const rawSpecs = ownProp(storedProduct, 'specifications');
  if (isPlainOrDelegatedRecord(rawSpecs)) {
    const rawHardware = ownProp(rawSpecs, 'hardware');
    if (isPlainOrDelegatedRecord(rawHardware)) {
      const cleanHardware = Object.create(null) as Record<string, unknown>;
      for (const key of ['chipset', 'ram_gb', 'storage_gb'] as const) {
        const val = ownProp(rawHardware, key);
        if (val !== undefined && val !== null) cleanHardware[key] = val;
      }
      cleanSpecs.hardware = cleanHardware;
    }
    const rawBattery = ownProp(rawSpecs, 'battery');
    if (isPlainOrDelegatedRecord(rawBattery)) {
      const cleanBattery = Object.create(null) as Record<string, unknown>;
      const capacityMah = ownProp(rawBattery, 'capacity_mah');
      if (capacityMah !== undefined && capacityMah !== null) {
        cleanBattery.capacity_mah = capacityMah;
      }
      cleanSpecs.battery = cleanBattery;
    }
  }

  const cleanInput = Object.create(null) as Record<string, unknown>;
  cleanInput.key_specs = cleanKeySpecs as KeySpecs;
  cleanInput.specifications = cleanSpecs as ProductSpecifications;
  for (const key of ['ram_gb', 'storage_gb', 'battery_mah'] as const) {
    const val = ownProp(storedProduct, key);
    if (val !== undefined && val !== null) cleanInput[key] = val;
  }
  return cleanInput as unknown as KeySpecProductInput;
}

/**
 * "Chip • RAM • storage • battery" for the share card, from key_specs with a
 * fallback to the 10-group specifications and top-level columns. With a
 * category it reads only what the category's spec template has, so an
 * earbud never shows RAM or storage (DOS/Rate#1166).
 */
export function buildKeySpecLine(
  storedProduct: KeySpecProductInput,
  categorySlug?: string | null
): string {
  if (!isPlainOrDelegatedRecord(storedProduct)) return '';
  const cleanInput = sanitizeKeySpecInput(storedProduct);
  const safeCategorySlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= MAX_RAW_TEXT_LEN &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug)
      ? categorySlug
      : null;
  let product: KeySpecProductInput = cleanInput;
  try {
    product = applyCategorySpecTemplate(safeCategorySlug, cleanInput);
  } catch {
    product = cleanInput;
  }
  const productRecord = isPlainOrDelegatedRecord(product)
    ? product
    : (Object.create(null) as Record<string, unknown>);
  const rawKeySpecs = ownProp(productRecord, 'key_specs');
  const keySpecs = isPlainOrDelegatedRecord(rawKeySpecs) ? rawKeySpecs : null;
  const rawSpecs = ownProp(productRecord, 'specifications');
  const specs = isPlainOrDelegatedRecord(rawSpecs) ? rawSpecs : null;
  const rawHardware = specs ? ownProp(specs, 'hardware') : undefined;
  const hardware = isPlainOrDelegatedRecord(rawHardware) ? rawHardware : null;

  const chip =
    sanitizeSpecSegment(keySpecs ? ownProp(keySpecs, 'chip') : undefined) ||
    sanitizeSpecSegment(hardware ? ownProp(hardware, 'chipset') : undefined);
  let ramGb: number | null = null;
  let storageGb: number | null = null;
  let batteryMah: number | null = null;
  try {
    ramGb = toPositiveFiniteNumber(resolveCompareRamGb(product));
  } catch {
    ramGb = null;
  }
  try {
    storageGb = toPositiveFiniteNumber(resolveCompareStorageGb(product));
  } catch {
    storageGb = null;
  }
  try {
    batteryMah = toPositiveFiniteNumber(resolveCompareBatteryMah(product));
  } catch {
    batteryMah = null;
  }

  const ram =
    sanitizeSpecSegment(keySpecs ? ownProp(keySpecs, 'ram') : undefined) ||
    (ramGb !== null ? `${ramGb}GB RAM` : '');
  const storage =
    sanitizeSpecSegment(keySpecs ? ownProp(keySpecs, 'storage') : undefined) ||
    (storageGb !== null ? `${storageGb}GB` : '');
  const battery =
    sanitizeSpecSegment(keySpecs ? ownProp(keySpecs, 'battery') : undefined) ||
    (batteryMah !== null ? `${batteryMah} mAh` : '');

  let out = '';
  if (chip) out = chip;
  if (ram) out = out ? `${out} • ${ram}` : ram;
  if (storage) out = out ? `${out} • ${storage}` : storage;
  if (battery) out = out ? `${out} • ${battery}` : battery;
  return out;
}
