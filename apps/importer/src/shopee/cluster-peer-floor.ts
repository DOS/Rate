import { MAX_VALID_VND_PRICE } from '@repo/shared-data';

export const MAX_CLUSTER_PEER_ROWS = 2_000_000;
const MAX_MERCHANT_EMBED_ROWS = 1_000;

const DISALLOWED_CLUSTER_PEER_ID_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

const MAX_PEER_ID_INPUT_LENGTH = 4096;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: string): boolean {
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

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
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

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(value: unknown, maxItems: number, failOnExceed = false): unknown[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CLUSTER_PEER_ROWS)
      : MAX_CLUSTER_PEER_ROWS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Cluster peer array exceeds maximum length ${safeMax}`);
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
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
  const out: unknown[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    try {
      if (Object.prototype.hasOwnProperty.call(value, idx)) {
        appendArrayElement(out, value[idx]);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveMerchantRecord(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) {
    return value;
  }
  if (!safeIsArray(value)) {
    return null;
  }
  for (const item of denseArrayElements(value, MAX_MERCHANT_EMBED_ROWS)) {
    if (isPlainRecord(item)) {
      return item;
    }
  }
  return null;
}

function sanitizeClusterPeerId(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  }
  if (typeof value !== 'string') return '';
  if (value.length === 0 || value.length > MAX_PEER_ID_INPUT_LENGTH || hasLoneSurrogate(value)) {
    return '';
  }
  const cleaned = truncateUtf16Safe(value.replace(/\p{Cc}+/gu, '').trim(), 128);
  if (
    !cleaned ||
    /\s/.test(cleaned) ||
    /^0+$/.test(cleaned) ||
    /^[-_.]+$/.test(cleaned) ||
    DISALLOWED_CLUSTER_PEER_ID_REGEX.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function parseFiniteVndPrice(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

export interface ClusterPeerPriceCandidate {
  id?: unknown;
  /** The peer's variant. When given, only peers of `variantId` count (DOS/Rate#1213). */
  cluster_id?: unknown;
  price_current?: unknown;
  merchants?: { is_official?: boolean | null } | Array<{ is_official?: boolean | null }> | null;
}

/**
 * Computes the self-excluded peer floor price for a cluster (`id !== currentProductId`),
 * preferring Official Mall sibling prices when available, and falling back to
 * `fallbackMasterMinPrice` only when no positive-priced peer listings exist.
 * Ignores unscaled prices `> MAX_VALID_VND_PRICE` (1B VND).
 *
 * Peer floors are per variant (design doc 4.4). With `variantId` given:
 * - `null` (a listing with no variant): no floor at all, not even the fallback;
 * - an id: a row whose `cluster_id` is set and is not that id, including a
 *   NULL-variant row (`cluster_id: null`), never enters the floor.
 * Omitted, rows are taken as already filtered to one variant (unchanged behaviour).
 */
export function resolveClusterPeerFloorPrice(
  peerRows: readonly ClusterPeerPriceCandidate[],
  currentProductId: string,
  fallbackMasterMinPrice?: number | null,
  variantId?: string | null
): number | undefined {
  if (variantId === null) return undefined;
  let officialMin = Number.POSITIVE_INFINITY;
  let peerMin = Number.POSITIVE_INFINITY;
  const safeCurrentId = sanitizeClusterPeerId(currentProductId);
  const safeVariantId = variantId === undefined ? undefined : sanitizeClusterPeerId(variantId);
  // A variant id that does not sanitize names no variant: no floor.
  if (safeVariantId === '') return undefined;

  for (const row of denseArrayElements(peerRows, MAX_CLUSTER_PEER_ROWS, true)) {
    if (!isPlainRecord(row)) continue;
    const rowId = sanitizeClusterPeerId(ownProp(row, 'id'));
    if (safeCurrentId && rowId === safeCurrentId) continue;
    const rawClusterId = ownProp(row, 'cluster_id');
    if (
      safeVariantId !== undefined &&
      rawClusterId !== undefined &&
      sanitizeClusterPeerId(rawClusterId) !== safeVariantId
    ) {
      continue;
    }
    const rawPrice = parseFiniteVndPrice(ownProp(row, 'price_current'));
    if (!Number.isFinite(rawPrice) || rawPrice <= 0 || rawPrice > MAX_VALID_VND_PRICE) continue;
    const price = Math.round(rawPrice);
    if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) continue;
    if (price < peerMin) {
      peerMin = price;
    }
    const mObj = resolveMerchantRecord(ownProp(row, 'merchants'));
    if (mObj && ownProp(mObj, 'is_official') === true && price < officialMin) {
      officialMin = price;
    }
  }

  if (Number.isFinite(officialMin)) {
    return officialMin;
  }
  if (Number.isFinite(peerMin)) {
    return peerMin;
  }
  const rawFallback = parseFiniteVndPrice(fallbackMasterMinPrice);
  if (!Number.isFinite(rawFallback)) {
    return undefined;
  }
  const fb = Math.round(rawFallback);
  return Number.isFinite(fb) && fb > 0 && fb <= MAX_VALID_VND_PRICE ? fb : undefined;
}
