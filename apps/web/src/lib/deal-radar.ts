/**
 * Single source of truth for Deal Radar on the client and in shared UI code.
 *
 * Radar is a property of a product. Every surface (catalog, leaderboard,
 * watchlist, inspect, compare, exports) must go through this module instead
 * of re-implementing fetch, slug lookup, labels or export columns.
 */
import { normalizeOfferId } from '@repo/shared-data/rules';
import {
  EMPTY_RADAR_SIGNAL,
  toSafeRadarPct,
  type RadarSignal,
  type RadarVerdict,
} from './deal-radar-format';
import { resolveCanonicalItemHref } from './item-canonical-href';
import { cleanVariantKey } from './variant-key';
import { ALL_CANONICAL_CATEGORY_SLUGS } from './rate-domain-core';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from '@/server/rate/deals';

export {
  EMPTY_RADAR_SIGNAL,
  isMultiPlatformFloor,
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  radarMarkdownCell,
  type RadarSignal,
  type RadarVerdict,
} from './deal-radar-format';

export type RadarIndex = ReadonlyMap<string, RadarSignal>;

const MAX_RADAR_ITEMS = 1_000;
const MAX_RADAR_SLUG_LEN = 256;
const MAX_RADAR_VND_PRICE = 1_000_000_000;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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
  // Allow plain-prototype objects (e.g. Object.create({ ... })); own keys are still
  // read exclusively via ownProp, while Date/Map/Set/class instances are rejected.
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

function cloneOwnPlainRecord(
  source: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(source, key)) continue;
      setOwnProperty(out, key, source[key]);
    } catch {
      // Ignore throwing getters on unrelated fields.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isSentinelVariant(key: string | null): boolean {
  return key === 'unknown' || key === 'standard' || key === 'default';
}

function readRadarCurrency(item: unknown): 'VND' | 'PCT' | undefined {
  if (!isPlainRecord(item)) return undefined;
  const currency = ownProp(item, 'currency');
  return currency === 'VND' || currency === 'PCT' ? currency : undefined;
}

/** Unwrap the `/api/v1/rate/deals` envelope (`{ data }` or bare payload). */
export function unwrapRadarPayload(
  json: unknown
): CrossPlatformDealRadarResponse | null {
  if (!isPlainRecord(json)) return null;
  const raw = ownProp(json, 'data') ?? json;
  if (!isPlainRecord(raw)) return null;
  const genuineDeals = ownProp(raw, 'genuineDeals');
  if (!safeIsArray(genuineDeals)) return null;
  const fakeSaleTraps = ownProp(raw, 'fakeSaleTraps');
  if (fakeSaleTraps !== undefined && !safeIsArray(fakeSaleTraps)) {
    return null;
  }
  const priceSpreadLeaders = ownProp(raw, 'priceSpreadLeaders');
  if (priceSpreadLeaders !== undefined && !safeIsArray(priceSpreadLeaders)) {
    return null;
  }
  return raw as unknown as CrossPlatformDealRadarResponse;
}

function normalizeRadarSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .slice(0, MAX_RADAR_SLUG_LEN);
  if (
    !cleaned ||
    UNSAFE_KEYS.has(cleaned.toLowerCase()) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function toSafeRadarPrice(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return Number.POSITIVE_INFINITY;
  }
  if (typeof value === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(value)) {
      return Number.POSITIVE_INFINITY;
    }
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.POSITIVE_INFINITY;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 && n <= MAX_RADAR_VND_PRICE
      ? normalizeZero(n)
      : Number.POSITIVE_INFINITY;
  }
  return Number.isFinite(value) && value > 0 && value <= MAX_RADAR_VND_PRICE
    ? normalizeZero(value)
    : Number.POSITIVE_INFINITY;
}

function upsertRadarSignal(
  map: Map<string, RadarSignal>,
  slug: string,
  patch: Partial<RadarSignal>
): void {
  const prev = map.get(slug) ?? EMPTY_RADAR_SIGNAL;
  map.set(slug, { ...prev, ...patch });
}

/** Build a slug -> signal index. A genuine deal wins over a trap. */
export function buildRadarIndex(
  payload: CrossPlatformDealRadarResponse | null | undefined
): RadarIndex {
  const map = new Map<string, RadarSignal>();
  if (!isPlainRecord(payload)) return map;
  const genuineDeals = readBoundedOwnArray(
    ownProp(payload, 'genuineDeals'),
    MAX_RADAR_ITEMS
  );
  const fakeSaleTraps = readBoundedOwnArray(
    ownProp(payload, 'fakeSaleTraps'),
    MAX_RADAR_ITEMS
  );
  const priceSpreadLeaders = readBoundedOwnArray(
    ownProp(payload, 'priceSpreadLeaders'),
    MAX_RADAR_ITEMS
  );
  for (let i = 0; i < genuineDeals.length; i += 1) {
    const g = genuineDeals[i];
    if (!isPlainRecord(g)) continue;
    const slug = normalizeRadarSlug(ownProp(g, 'productSlug'));
    if (!slug) continue;
    const prev = map.get(slug)?.genuineDeal;
    const prevSavings = isPlainRecord(prev)
      ? toSafeRadarPct(ownProp(prev, 'savingsVsMedianPct'))
      : 0;
    const nextSavings = toSafeRadarPct(ownProp(g, 'savingsVsMedianPct'));
    const prevPrice = isPlainRecord(prev)
      ? toSafeRadarPrice(ownProp(prev, 'priceCurrent'))
      : Number.POSITIVE_INFINITY;
    const nextPrice = toSafeRadarPrice(ownProp(g, 'priceCurrent'));
    const isStronger =
      !prev ||
      nextSavings > prevSavings ||
      (nextSavings === prevSavings && nextPrice < prevPrice);
    if (isStronger) {
      const cloned = cloneOwnPlainRecord(g);
      setOwnProperty(cloned, 'productSlug', slug);
      setOwnProperty(cloned, 'savingsVsMedianPct', nextSavings);
      upsertRadarSignal(map, slug, {
        genuineDeal: cloned as unknown as CrossPlatformDealRadarItem,
      });
    }
  }
  for (let i = 0; i < fakeSaleTraps.length; i += 1) {
    const t = fakeSaleTraps[i];
    if (!isPlainRecord(t)) continue;
    const slug = normalizeRadarSlug(ownProp(t, 'productSlug'));
    if (!slug) continue;
    const prev = map.get(slug)?.fakeSaleTrap;
    const prevMarkup = isPlainRecord(prev)
      ? toSafeRadarPct(ownProp(prev, 'fakeMarkupPct'))
      : 0;
    const nextMarkup = toSafeRadarPct(ownProp(t, 'fakeMarkupPct'));
    const prevClaimed = isPlainRecord(prev)
      ? toSafeRadarPct(ownProp(prev, 'claimedDiscountPct'), 100)
      : 0;
    const nextClaimed = toSafeRadarPct(ownProp(t, 'claimedDiscountPct'), 100);
    const isWorse =
      !prev ||
      nextMarkup > prevMarkup ||
      (nextMarkup === prevMarkup && nextClaimed > prevClaimed);
    if (isWorse) {
      const cloned = cloneOwnPlainRecord(t);
      setOwnProperty(cloned, 'productSlug', slug);
      setOwnProperty(cloned, 'fakeMarkupPct', nextMarkup);
      setOwnProperty(cloned, 'claimedDiscountPct', nextClaimed);
      upsertRadarSignal(map, slug, {
        fakeSaleTrap: cloned as unknown as CrossPlatformDealRadarItem,
      });
    }
  }
  for (let i = 0; i < priceSpreadLeaders.length; i += 1) {
    const sp = priceSpreadLeaders[i];
    if (!isPlainRecord(sp)) continue;
    const slug = normalizeRadarSlug(ownProp(sp, 'productSlug'));
    if (!slug) continue;
    const prev = map.get(slug)?.priceSpread;
    const prevSpread = isPlainRecord(prev)
      ? toSafeRadarPct(ownProp(prev, 'spreadPct'))
      : 0;
    const nextSpread = toSafeRadarPct(ownProp(sp, 'spreadPct'));
    if (!prev || nextSpread > prevSpread) {
      const cloned = cloneOwnPlainRecord(sp);
      setOwnProperty(cloned, 'productSlug', slug);
      setOwnProperty(cloned, 'spreadPct', nextSpread);
      upsertRadarSignal(map, slug, {
        priceSpread: cloned as unknown as CrossPlatformPriceSpreadItem,
      });
    }
  }
  for (const [slug, sig] of map) {
    const verdict: RadarVerdict = sig.genuineDeal
      ? 'genuine_deal'
      : sig.fakeSaleTrap
        ? 'fake_sale_trap'
        : 'none';
    const signalCurrency =
      readRadarCurrency(sig.genuineDeal) ??
      readRadarCurrency(sig.priceSpread) ??
      readRadarCurrency(sig.fakeSaleTrap);
    map.set(slug, {
      ...sig,
      verdict,
      ...(signalCurrency ? { currency: signalCurrency } : {}),
      savingsPct: normalizeZero(
        isPlainRecord(sig.genuineDeal)
          ? toSafeRadarPct(ownProp(sig.genuineDeal, 'savingsVsMedianPct'))
          : 0
      ),
      fakeMarkupPct: normalizeZero(
        isPlainRecord(sig.fakeSaleTrap)
          ? toSafeRadarPct(ownProp(sig.fakeSaleTrap, 'fakeMarkupPct'))
          : 0
      ),
      spreadPct: normalizeZero(
        isPlainRecord(sig.priceSpread)
          ? toSafeRadarPct(ownProp(sig.priceSpread, 'spreadPct'))
          : 0
      ),
    });
  }
  return map;
}

/**
 * The radar payload a client export needs, cut to the given products
 * (DOS/Rate#3147). The category page sent the whole payload (up to 50 deals,
 * traps and spreads with offer URLs, merchant names and explanations: 120 KB
 * raw in the HTML) to a toolbar whose exports read only the verdict and three
 * percentages per product. `buildRadarIndex` over the result gives the same
 * `radarExportFields`, `radarCsvCells` and `radarMarkdownCell` as over the full
 * payload for every slug in `slugs`; a slug with no signal stays out.
 */
export function slimRadarForSlugs(
  payload: CrossPlatformDealRadarResponse | null | undefined,
  slugs: Iterable<string>
): CrossPlatformDealRadarResponse | null {
  if (!isPlainRecord(payload)) return null;
  const index = buildRadarIndex(payload);
  const genuineDeals: CrossPlatformDealRadarItem[] = [];
  const fakeSaleTraps: CrossPlatformDealRadarItem[] = [];
  const priceSpreadLeaders: CrossPlatformPriceSpreadItem[] = [];
  const seen = new Set<string>();
  for (const raw of slugs) {
    const slug = normalizeRadarSlug(raw);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const signal = getRadarSignal(index, slug);
    // The signal's currency comes from the first of the three that has one.
    const currency = signal.currency ? { currency: signal.currency } : {};
    if (signal.genuineDeal) {
      genuineDeals.push({
        productSlug: slug,
        verdict: signal.genuineDeal.verdict,
        savingsVsMedianPct: signal.savingsPct,
        ...currency,
      } as CrossPlatformDealRadarItem);
    }
    if (signal.fakeSaleTrap) {
      fakeSaleTraps.push({
        productSlug: slug,
        fakeMarkupPct: signal.fakeMarkupPct,
        ...currency,
      } as CrossPlatformDealRadarItem);
    }
    if (signal.priceSpread) {
      priceSpreadLeaders.push({
        productSlug: slug,
        spreadPct: signal.spreadPct,
        ...currency,
      } as CrossPlatformPriceSpreadItem);
    }
  }
  return {
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
  } as CrossPlatformDealRadarResponse;
}

function isNativeMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Map.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

export function getRadarSignal(
  index: RadarIndex | null | undefined,
  slug: string
): RadarSignal {
  const safeSlug = normalizeRadarSlug(slug);
  if (!safeSlug || index === null || typeof index !== 'object') {
    return EMPTY_RADAR_SIGNAL;
  }
  if (isNativeMap(index)) {
    try {
      const found = Map.prototype.get.call(index, safeSlug);
      return isPlainRecord(found)
        ? (found as unknown as RadarSignal)
        : EMPTY_RADAR_SIGNAL;
    } catch {
      return EMPTY_RADAR_SIGNAL;
    }
  }
  if (isPlainRecord(index)) {
    const getFn = ownProp(index, 'get');
    if (typeof getFn === 'function') {
      try {
        const found = (getFn as (key: string) => unknown).call(index, safeSlug);
        return isPlainRecord(found)
          ? (found as unknown as RadarSignal)
          : EMPTY_RADAR_SIGNAL;
      } catch {
        return EMPTY_RADAR_SIGNAL;
      }
    }
  }
  return EMPTY_RADAR_SIGNAL;
}

const SAFE_RADAR_HREF_RE = new RegExp(
  `^\\/(${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,255})(?:\\?v=([a-z0-9][a-z0-9-]{0,40}))?$`,
  'i'
);

/**
 * Resolve the canonical Item product link for a Deal Radar entry, preserving
 * `?v=` on multi-variant Items and omitting it on single-variant or sizeless
 * Items while guarding against malformed or legacy hrefs.
 */
export function resolveRadarProductHref(
  entry:
    | {
        readonly productSlug?: string | null;
        readonly categorySlug?: string | null;
        readonly productHref?: string | null;
        readonly itemSlug?: string | null;
        readonly variantKey?: string | null;
      }
    | null
    | undefined
): string {
  if (!isPlainRecord(entry)) return '/deals';
  const ownProductHref = ownProp(entry, 'productHref');
  const rawHref =
    typeof ownProductHref === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(ownProductHref) &&
    !/[\s\p{Cc}\\]/u.test(ownProductHref) &&
    !ownProductHref.includes('..') &&
    !/%2e%2e|%5c/i.test(ownProductHref)
      ? ownProductHref.trim()
      : '';
  const match = rawHref ? SAFE_RADAR_HREF_RE.exec(rawHref) : null;
  const hrefCategory = match?.[1]?.toLowerCase() ?? null;
  const hrefSlug = match?.[2] ? normalizeRadarSlug(match[2]) : '';
  const hrefVariant = match?.[3] ? cleanVariantKey(match[3]) : null;

  const ownItemSlug = ownProp(entry, 'itemSlug');
  const ownVariantKey = ownProp(entry, 'variantKey');
  const ownProductSlug = ownProp(entry, 'productSlug');
  const ownCategorySlug = ownProp(entry, 'categorySlug');
  const safeCategorySlug =
    (typeof ownCategorySlug === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(ownCategorySlug)) ||
    ownCategorySlug === null
      ? ownCategorySlug
      : undefined;

  const cleanItemSlug = normalizeRadarSlug(ownItemSlug);
  const safeVariantKeyInput =
    typeof ownVariantKey === 'string' &&
    HAS_LONE_SURROGATE_RE.test(ownVariantKey)
      ? undefined
      : ownVariantKey;
  const cleanVariant = cleanVariantKey(safeVariantKeyInput);
  const rawEffectiveVariant =
    ownVariantKey === null ? null : (cleanVariant ?? hrefVariant);
  const effectiveVariant =
    rawEffectiveVariant && !isSentinelVariant(rawEffectiveVariant)
      ? rawEffectiveVariant
      : null;

  if (cleanItemSlug) {
    if (
      hrefCategory &&
      hrefSlug &&
      hrefSlug.toLowerCase() === cleanItemSlug.toLowerCase() &&
      hrefVariant === effectiveVariant
    ) {
      return `/${hrefCategory}/${hrefSlug}${hrefVariant ? `?v=${encodeURIComponent(hrefVariant)}` : ''}`;
    }
    return resolveCanonicalItemHref({
      slug: normalizeRadarSlug(ownProductSlug) || hrefSlug,
      categorySlug: safeCategorySlug ?? hrefCategory,
      itemSlug: cleanItemSlug,
      itemCategorySlug: hrefCategory,
      variantKey: effectiveVariant,
      variantCount: ownVariantKey === null || !effectiveVariant ? 1 : 2,
    });
  }

  if (hrefCategory && hrefSlug) {
    return `/${hrefCategory}/${hrefSlug}${hrefVariant ? `?v=${encodeURIComponent(hrefVariant)}` : ''}`;
  }

  return resolveCanonicalItemHref({
    slug: normalizeRadarSlug(ownProductSlug),
    categorySlug: safeCategorySlug,
  });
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
      typeof itemMerchantId === 'string' &&
      itemMerchantId.length <= 512 &&
      !HAS_LONE_SURROGATE_RE.test(itemMerchantId) &&
      normalizeOfferId(itemMerchantId) === targetId) ||
    (Boolean(nameLower) &&
      typeof itemMerchantName === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(itemMerchantName) &&
      itemMerchantName.replace(CONTROL_CHAR_RE, '').trim().toLowerCase() ===
        nameLower)
  );
}

/** Radar entries that belong to one merchant (matched by id or non-empty name). */
export function selectMerchantRadar(
  payload: CrossPlatformDealRadarResponse | null | undefined,
  merchant: { id: string; name: string }
) {
  const safeMerchant = isPlainRecord(merchant) ? merchant : null;
  const rawMerchantId = safeMerchant ? ownProp(safeMerchant, 'id') : undefined;
  const rawMerchantName = safeMerchant
    ? ownProp(safeMerchant, 'name')
    : undefined;
  const targetId =
    typeof rawMerchantId === 'string' &&
    rawMerchantId.length <= 512 &&
    !HAS_LONE_SURROGATE_RE.test(rawMerchantId)
      ? normalizeOfferId(rawMerchantId)
      : '';
  const rawNameLower =
    typeof rawMerchantName === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawMerchantName)
      ? rawMerchantName
          .replace(CONTROL_CHAR_RE, '')
          .trim()
          .slice(0, 256)
          .toLowerCase()
      : '';
  const nameLower =
    rawNameLower &&
    !/^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(
      rawNameLower
    )
      ? rawNameLower
      : '';
  const safePayload = isPlainRecord(payload) ? payload : null;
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

export type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
};
