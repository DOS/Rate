/**
 * Zero-rules merchant Deal Radar selector for `/merchants` (DOS/Rate#3857).
 *
 * Built on `@/lib/deal-radar-client` and `@/lib/deal-radar-format` so client
 * directory chunks never import `@/lib/deal-radar` or `@repo/shared-data/rules`.
 */
import {
  unwrapRadarPayload,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar-client';
import { toSafeRadarPct } from '@/lib/deal-radar-format';

export type { CrossPlatformDealRadarItem, CrossPlatformDealRadarResponse };

const MAX_RADAR_ITEMS = 1_000;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const VALID_MERCHANT_RADAR_ID_RE = /^[a-zA-Z0-9:._-]{1,256}$/;
const HAS_ALNUM_RE = /[a-zA-Z0-9]/;
const EDGE_PUNCT_RE = /^[.:]|[.:]$/;
const SENTINEL_ID_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof)$/i;
const SENTINEL_NAME_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;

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

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function readBoundedOwnArray(raw: unknown, limit: number): unknown[] {
  if (!safeIsArray(raw) || limit <= 0) return [];
  const length = safeArrayLength(raw);
  if (length === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < limit; i += 1) {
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Canonicalizes a merchant/offer identifier identically to `normalizeOfferId`
 * without pulling `@repo/shared-data/rules` into `/merchants` client bundles.
 */
export function normalizeMerchantRadarId(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    raw.length > 512 ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return '';
  }
  const id = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (
    !id ||
    !VALID_MERCHANT_RADAR_ID_RE.test(id) ||
    !HAS_ALNUM_RE.test(id) ||
    EDGE_PUNCT_RE.test(id) ||
    id.includes('..') ||
    id.includes('::') ||
    SENTINEL_ID_RE.test(id)
  ) {
    return '';
  }
  return id;
}

function itemBelongsToMerchant(
  item: unknown,
  targetId: string,
  nameLower: string
): item is CrossPlatformDealRadarItem {
  if (!isPlainRecord(item)) return false;
  const itemMerchantId = ownProp(item, 'merchantId');
  const itemMerchantName = ownProp(item, 'merchantName');
  return (
    (Boolean(targetId) &&
      normalizeMerchantRadarId(itemMerchantId) === targetId) ||
    (Boolean(nameLower) &&
      typeof itemMerchantName === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(itemMerchantName) &&
      itemMerchantName.replace(CONTROL_CHAR_RE, '').trim().toLowerCase() ===
        nameLower)
  );
}

/** Radar entries that belong to one merchant (matched by id or non-empty name). */
export function selectMerchantDirectoryRadar(
  payload: CrossPlatformDealRadarResponse | null | undefined,
  merchant: { id: string; name: string }
): {
  genuineDeals: CrossPlatformDealRadarItem[];
  fakeSaleTraps: CrossPlatformDealRadarItem[];
  genuineDealCount: number;
  fakeTrapCount: number;
  bestSavingsPct: number;
} {
  const safeMerchant = isPlainRecord(merchant) ? merchant : null;
  const rawMerchantId = safeMerchant ? ownProp(safeMerchant, 'id') : undefined;
  const rawMerchantName = safeMerchant
    ? ownProp(safeMerchant, 'name')
    : undefined;
  const targetId = normalizeMerchantRadarId(rawMerchantId);
  const rawNameLower =
    typeof rawMerchantName === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawMerchantName)
      ? Array.from(rawMerchantName.replace(CONTROL_CHAR_RE, '').trim())
          .slice(0, 256)
          .join('')
          .toLowerCase()
      : '';
  const nameLower =
    rawNameLower && !SENTINEL_NAME_RE.test(rawNameLower) ? rawNameLower : '';

  const unwrapped = unwrapRadarPayload(payload);
  const envelopeData = isPlainRecord(payload)
    ? ownProp(payload, 'data')
    : undefined;
  const safePayload = isPlainRecord(unwrapped)
    ? (unwrapped as unknown as Record<string, unknown>)
    : isPlainRecord(envelopeData) &&
        (safeIsArray(ownProp(envelopeData, 'genuineDeals')) ||
          safeIsArray(ownProp(envelopeData, 'fakeSaleTraps')))
      ? envelopeData
      : isPlainRecord(payload)
        ? payload
        : null;

  const rawDeals = safePayload
    ? readBoundedOwnArray(ownProp(safePayload, 'genuineDeals'), MAX_RADAR_ITEMS)
    : [];
  const rawTraps = safePayload
    ? readBoundedOwnArray(
        ownProp(safePayload, 'fakeSaleTraps'),
        MAX_RADAR_ITEMS
      )
    : [];

  const genuineDeals: CrossPlatformDealRadarItem[] = [];
  let bestSavingsPct = 0;
  for (let i = 0; i < rawDeals.length; i += 1) {
    const deal = rawDeals[i];
    if (!itemBelongsToMerchant(deal, targetId, nameLower)) continue;
    appendItem(genuineDeals, deal);
    const pct = toSafeRadarPct(
      ownProp(deal as unknown as Record<string, unknown>, 'savingsVsMedianPct')
    );
    if (pct > bestSavingsPct) {
      bestSavingsPct = pct;
    }
  }

  const fakeSaleTraps: CrossPlatformDealRadarItem[] = [];
  for (let i = 0; i < rawTraps.length; i += 1) {
    const trap = rawTraps[i];
    if (!itemBelongsToMerchant(trap, targetId, nameLower)) continue;
    appendItem(fakeSaleTraps, trap);
  }

  return {
    genuineDeals,
    fakeSaleTraps,
    genuineDealCount: genuineDeals.length,
    fakeTrapCount: fakeSaleTraps.length,
    bestSavingsPct: normalizeZero(bestSavingsPct),
  };
}
