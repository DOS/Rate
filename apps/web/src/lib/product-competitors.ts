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
} from '@/lib/rate-domain';

const MAX_COMPETITOR_VND_PRICE = 1_000_000_000;
const MAX_COMPETITOR_PEERS_SCAN = 1_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function toValidCompetitorPrice(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = value;
  } else {
    const cleaned = value.replace(/\p{Cc}+/gu, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !/^[+-]?0[xbo]/i.test(cleaned)
    ) {
      n = Number(cleaned);
    }
  }
  return Number.isFinite(n) && n > 0 && n <= MAX_COMPETITOR_VND_PRICE ? n : 0;
}

function normalizeCompetitorSlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .slice(0, 256);
  if (
    !cleaned ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleaned) ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function sanitizeSpecSegment(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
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
  if (!Array.isArray(peers)) return [];
  const safeCurrentSlug = normalizeCompetitorSlug(currentSlug);
  const safeBasePrice = toValidCompetitorPrice(currentMinPrice);
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
      ? Math.min(50, Math.floor(limit))
      : 3;
  return peers
    .slice(0, MAX_COMPETITOR_PEERS_SCAN)
    .filter((p) => {
      if (!isPlainRecord(p)) return false;
      const peerSlug = normalizeCompetitorSlug(ownProp(p, 'slug'));
      return Boolean(peerSlug) && peerSlug !== safeCurrentSlug;
    })
    .sort((a, b) => {
      const pa = isPlainRecord(a)
        ? toValidCompetitorPrice(ownProp(a, 'min_price'))
        : 0;
      const pb = isPlainRecord(b)
        ? toValidCompetitorPrice(ownProp(b, 'min_price'))
        : 0;
      if (pa > 0 !== pb > 0) return pa > 0 ? -1 : 1;
      return Math.abs(pa - safeBasePrice) - Math.abs(pb - safeBasePrice);
    })
    .slice(0, safeLimit);
}

/** Price difference to show on a peer card, or 0 when either side has no price. */
export function peerPriceDelta(
  peerPrice: number,
  currentMinPrice: number
): number {
  const safePeer = toValidCompetitorPrice(peerPrice);
  const safeCurrent = toValidCompetitorPrice(currentMinPrice);
  return safePeer > 0 && safeCurrent > 0 ? safePeer - safeCurrent : 0;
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
  if (isPlainRecord(rawKeySpecs)) {
    for (const key of ['chip', 'ram', 'storage', 'battery'] as const) {
      const val = ownProp(rawKeySpecs, key);
      if (val !== undefined && val !== null) cleanKeySpecs[key] = val;
    }
  }

  const cleanSpecs = Object.create(null) as Record<string, unknown>;
  const rawSpecs = ownProp(storedProduct, 'specifications');
  if (isPlainRecord(rawSpecs)) {
    const rawHardware = ownProp(rawSpecs, 'hardware');
    if (isPlainRecord(rawHardware)) {
      const cleanHardware = Object.create(null) as Record<string, unknown>;
      for (const key of ['chipset', 'ram_gb', 'storage_gb'] as const) {
        const val = ownProp(rawHardware, key);
        if (val !== undefined && val !== null) cleanHardware[key] = val;
      }
      cleanSpecs.hardware = cleanHardware;
    }
    const rawBattery = ownProp(rawSpecs, 'battery');
    if (isPlainRecord(rawBattery)) {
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
  if (!isPlainRecord(storedProduct)) return '';
  const cleanInput = sanitizeKeySpecInput(storedProduct);
  const product = applyCategorySpecTemplate(categorySlug, cleanInput);
  const productRecord = isPlainRecord(product)
    ? product
    : (Object.create(null) as Record<string, unknown>);
  const rawKeySpecs = ownProp(productRecord, 'key_specs');
  const keySpecs = isPlainRecord(rawKeySpecs) ? rawKeySpecs : null;
  const rawSpecs = ownProp(productRecord, 'specifications');
  const specs = isPlainRecord(rawSpecs) ? rawSpecs : null;
  const rawHardware = specs ? ownProp(specs, 'hardware') : undefined;
  const hardware = isPlainRecord(rawHardware) ? rawHardware : null;

  const chip =
    (keySpecs ? ownProp(keySpecs, 'chip') : undefined) ||
    (hardware ? ownProp(hardware, 'chipset') : undefined);
  const ram = keySpecs ? ownProp(keySpecs, 'ram') : undefined;
  const storage = keySpecs ? ownProp(keySpecs, 'storage') : undefined;
  const battery = keySpecs ? ownProp(keySpecs, 'battery') : undefined;

  const ramGb = resolveCompareRamGb(product);
  const storageGb = resolveCompareStorageGb(product);
  const batteryMah = resolveCompareBatteryMah(product);
  return [
    chip,
    ram || (ramGb ? `${ramGb}GB RAM` : null),
    storage || (storageGb ? `${storageGb}GB` : null),
    battery || (batteryMah ? `${batteryMah} mAh` : null),
  ]
    .map(sanitizeSpecSegment)
    .filter(Boolean)
    .join(' • ');
}
