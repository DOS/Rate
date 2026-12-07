import {
  MAX_VALID_VND_PRICE,
  hasImplausiblyLowOfferId,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
} from '@repo/shared-data/rules';
import { isOfferCurrent, type OfferAvailability } from './product-market-stats';

export const COMBO_CART_MIN_ITEMS = 2;
export const COMBO_CART_MAX_ITEMS = 5;
export const COMBO_CART_DEFAULT_MIN_TRUST = 80;
export const COMBO_CART_DEFAULT_MAX_STORES = 3;
export const COMBO_CART_MIN_MAX_STORES = 1;
export const COMBO_CART_MAX_MAX_STORES = 5;
export const COMBO_CART_DEFAULT_SHIPPING_VND = 0;
export const COMBO_CART_MAX_SHIPPING_VND = 500_000;
const COMBO_CART_TOP_CHEAPEST_STORES = 8;
export const COMBO_CART_MAX_CANDIDATES_PER_ITEM = 14;
export const COMBO_CART_MAX_SEARCH_NODES = 50_000;

interface ComboCartMerchantInput {
  id?: string | null;
  name?: string | null;
  platform?: string | null;
  is_official?: boolean | null;
  risk_score?: number | null;
  dosafe_risk_score?: number | null;
  review_risk_score?: number | null;
}

export interface ComboCartOfferInput {
  id?: string | null;
  platform?: string | null;
  title?: string | null;
  price_current: number;
  price_original?: number | null;
  url?: string | null;
  availability?: OfferAvailability | string | null;
  /** ISO time the crawler last observed the listing; an old one is not current (DOS/Rate#2531). */
  observed_at?: string | null;
  merchant?: ComboCartMerchantInput | null;
}

export interface ComboCartItemInput {
  slug: string;
  name: string;
  offers: readonly ComboCartOfferInput[];
  implausiblyLowOfferIds?: ReadonlySet<string> | readonly string[] | null;
}

export interface ComboCartOptimizeOptions {
  officialOnly?: boolean;
  minTrust?: number;
  maxStores?: number;
  shippingVndPerOrder?: number;
}

export interface ComboCartSelectedAllocation {
  itemSlug: string;
  itemName: string;
  offerId: string;
  offerTitle: string;
  offerUrl: string;
  platform: string;
  storeKey: string;
  merchantId: string | null;
  merchantName: string;
  isOfficial: boolean;
  riskScore: number | null;
  trustScore: number | null;
  priceVnd: number;
}

export interface ComboCartStoreGroup {
  storeKey: string;
  merchantId: string | null;
  merchantName: string;
  platform: string;
  isOfficial: boolean;
  riskScore: number | null;
  trustScore: number | null;
  itemCount: number;
  itemsSubtotalVnd: number;
  shippingVnd: number;
  storeTotalVnd: number;
  items: ComboCartSelectedAllocation[];
}

export interface ComboCartPlan {
  kind: 'single_store' | 'multi_store';
  distinctStoreCount: number;
  itemsSubtotalVnd: number;
  shippingVnd: number;
  totalVnd: number;
  allOfficial: boolean;
  avgTrustScore: number | null;
  allocations: ComboCartSelectedAllocation[];
  storeGroups: ComboCartStoreGroup[];
}

interface ComboCartItemDiagnostic {
  slug: string;
  name: string;
  totalOffers: number;
  inStockValidOffers: number;
  baitExcludedCount: number;
  qualifyingOfferCount: number;
  candidateStoreCount: number;
  covered: boolean;
}

export interface ComboCartDiagnostics {
  itemCount: number;
  maxStores: number;
  minTrust: number;
  officialOnly: boolean;
  shippingVndPerOrder: number;
  searchNodesVisited: number;
  maxSearchNodes: number;
  nodeCapReached: boolean;
  candidateCapPerItem: number;
  candidateTrimmed: boolean;
  searchComplete: boolean;
  itemDiagnostics: ComboCartItemDiagnostic[];
}

export interface ComboCartOptimizationResult {
  singleStoreBest: ComboCartPlan | null;
  multiStoreOptimal: ComboCartPlan | null;
  savingsVsSingleStoreVnd: number;
  savingsVsSingleStorePct: number;
  cheapestPerItemSubtotalVnd: number | null;
  uncoveredSlugs: string[];
  diagnostics: ComboCartDiagnostics;
}

export interface ComboStoreIdentity {
  internalKey: string;
  storeKey: string;
  platform: string;
  merchantId: string | null;
  merchantName: string;
  offerId: string;
}

interface NormalizedCandidateOffer {
  itemIndex: number;
  itemSlug: string;
  itemName: string;
  offerId: string;
  offerTitle: string;
  offerUrl: string;
  platform: string;
  internalStoreKey: string;
  storeKey: string;
  storeId: number;
  merchantId: string | null;
  merchantName: string;
  isOfficial: boolean;
  riskScore: number | null;
  trustScore: number | null;
  priceVnd: number;
}

const MAX_RAW_ITEMS_SCAN = 1_000;
const MAX_OFFERS_PER_ITEM = 5_000;
const MAX_BAIT_IDS = 10_000;
const MAX_ITERATOR_STEPS = 20_000;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB / strict serializers).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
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
  // read exclusively via safeOwnProp, while Date/Map/Set/class instances are rejected.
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

function safeOwnProp(obj: Record<string, unknown>, key: string): unknown {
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

function forOwnArrayElements(
  raw: unknown,
  visit: (element: unknown) => boolean | void,
  maxVisited = Number.MAX_SAFE_INTEGER
): number {
  if (!safeIsArray(raw)) return 0;
  const length = safeArrayLength(raw);
  if (length === 0) return 0;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return 0;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxVisited; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let element: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      element = raw[Number(key)];
    } catch {
      continue;
    }
    visited += 1;
    if (visit(element) === false) break;
  }
  return visited;
}

function isNativeSet(value: unknown): value is ReadonlySet<unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clipCodePoints(cleaned, maxLen).trim();
}

function cleanKeyPart(raw: unknown, maxLen = 128): string {
  if (typeof raw !== 'string') return '';
  return clipCodePoints(
    raw
      .replace(LONE_SURROGATE_RE, '')
      .replace(/\p{Cc}+/gu, '')
      .trim(),
    maxLen
  );
}

function sanitizeSnapshotString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return clipCodePoints(raw.replace(LONE_SURROGATE_RE, ''), maxLen);
}

const GENERIC_FALLBACK_MERCHANT_NAMES = new Set([
  'gian hàng',
  'official store',
]);

/**
 * Resolves a collision-free store identity for an offer.
 * Offers with `merchant.id` key by that merchant ID; ID-less offers never
 * collapse onto a bare platform key, isolating distinct sellers by
 * platform + normalized seller name or falling back to listing ID.
 */
export function resolveComboStoreIdentity(
  offer: {
    id?: unknown;
    platform?: unknown;
    merchant?: unknown;
  },
  fallbackOfferId: string
): ComboStoreIdentity {
  const offerRecord = isPlainRecord(offer) ? offer : null;
  const rawMerchant = offerRecord
    ? safeOwnProp(offerRecord, 'merchant')
    : undefined;
  const merchant = isPlainRecord(rawMerchant) ? rawMerchant : null;
  const cleanMerchantPlat = cleanKeyPart(
    merchant ? safeOwnProp(merchant, 'platform') : undefined,
    40
  ).toLowerCase();
  const cleanOfferPlat = cleanKeyPart(
    offerRecord ? safeOwnProp(offerRecord, 'platform') : undefined,
    40
  ).toLowerCase();
  const platform = cleanMerchantPlat || cleanOfferPlat || 'shopee';
  const cleanMerchantId = cleanKeyPart(
    merchant ? safeOwnProp(merchant, 'id') : undefined,
    128
  );
  const rawName = cleanText(
    merchant ? safeOwnProp(merchant, 'name') : undefined,
    160
  );
  const safeFallbackOfferId = cleanKeyPart(fallbackOfferId, 128) || 'offer';
  const cleanOfferId =
    cleanKeyPart(
      offerRecord ? safeOwnProp(offerRecord, 'id') : undefined,
      128
    ) || safeFallbackOfferId;
  const merchantName = rawName || platform.toUpperCase();

  if (cleanMerchantId) {
    return {
      internalKey: `id:${cleanMerchantId}`,
      storeKey: cleanMerchantId,
      platform,
      merchantId: cleanMerchantId,
      merchantName,
      offerId: cleanOfferId,
    };
  }

  const lowerName = rawName.toLowerCase();
  const hasDistinctName =
    Boolean(lowerName) &&
    lowerName !== platform &&
    !GENERIC_FALLBACK_MERCHANT_NAMES.has(lowerName);
  const fallbackKey = hasDistinctName
    ? `${platform}:name:${lowerName}`
    : `${platform}:offer:${cleanOfferId}`;

  return {
    internalKey: fallbackKey,
    storeKey: fallbackKey,
    platform,
    merchantId: null,
    merchantName,
    offerId: cleanOfferId,
  };
}

function sanitizeSafeOfferUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const trimmed = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+(?:\.\d+){3}$/.test(host)
    ) {
      return '';
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolveOfferRiskScore(merchant: unknown): number | null {
  if (!isPlainRecord(merchant)) {
    return null;
  }
  const raw = safeOwnProp(merchant, 'risk_score');
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  return normalizeZero(Math.max(0, Math.min(100, raw)));
}

function computeTrustScore(riskScore: number | null): number | null {
  if (riskScore === null || !Number.isFinite(riskScore)) return null;
  return normalizeZero(Math.round((100 - riskScore) * 100) / 100);
}

function normalizeOfferAvailability(raw: unknown): OfferAvailability | null {
  return raw === 'in_stock' || raw === 'out_of_stock' || raw === 'discontinued'
    ? raw
    : null;
}

function isValidIntegerVndPrice(raw: unknown): raw is number {
  return (
    typeof raw === 'number' &&
    Number.isSafeInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_VALID_VND_PRICE
  );
}

function normalizeOptions(options?: ComboCartOptimizeOptions): {
  officialOnly: boolean;
  minTrust: number;
  maxStores: number;
  shippingVndPerOrder: number;
} {
  const safeOpts: Record<string, unknown> = isPlainRecord(options)
    ? options
    : {};
  const officialOnly = safeOwnProp(safeOpts, 'officialOnly') === true;

  const rawMinTrust = safeOwnProp(safeOpts, 'minTrust');
  const minTrust =
    typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)
      ? Math.max(0, Math.min(100, rawMinTrust))
      : COMBO_CART_DEFAULT_MIN_TRUST;

  const rawMaxStores = safeOwnProp(safeOpts, 'maxStores');
  const maxStores =
    typeof rawMaxStores === 'number' && Number.isFinite(rawMaxStores)
      ? Math.max(
          COMBO_CART_MIN_MAX_STORES,
          Math.min(COMBO_CART_MAX_MAX_STORES, Math.trunc(rawMaxStores))
        )
      : COMBO_CART_DEFAULT_MAX_STORES;

  const rawShipping = safeOwnProp(safeOpts, 'shippingVndPerOrder');
  const shippingVndPerOrder =
    typeof rawShipping === 'number' && Number.isFinite(rawShipping)
      ? Math.max(
          0,
          Math.min(COMBO_CART_MAX_SHIPPING_VND, Math.round(rawShipping))
        )
      : COMBO_CART_DEFAULT_SHIPPING_VND;

  return {
    officialOnly,
    minTrust: normalizeZero(minTrust),
    maxStores: normalizeZero(maxStores),
    shippingVndPerOrder: normalizeZero(shippingVndPerOrder),
  };
}

function buildCombinedBaitIdSet(
  inStockSnapshots: readonly { id: string; price_current: number }[],
  callerBaitIds: unknown
): Set<string> {
  // Keep natural bait detection on real offer IDs only; ID-less offers are
  // handled by object identity inside isOfferImplausiblyLowAgainstInStock.
  const combined = implausiblyLowOfferIds(inStockSnapshots);
  if (!callerBaitIds) {
    return combined;
  }
  if (safeIsArray(callerBaitIds)) {
    forOwnArrayElements(
      callerBaitIds,
      (rawId) => {
        const normalized = normalizeOfferId(rawId);
        if (normalized) {
          combined.add(normalized);
        }
      },
      MAX_BAIT_IDS
    );
    return combined;
  }
  if (isNativeSet(callerBaitIds)) {
    try {
      let seen = 0;
      for (const rawId of Set.prototype.values.call(callerBaitIds)) {
        if (seen >= MAX_BAIT_IDS) break;
        seen += 1;
        const normalized = normalizeOfferId(rawId);
        if (normalized) {
          combined.add(normalized);
        }
      }
    } catch {
      // Ignore exotic or revoked Set-like objects.
    }
    return combined;
  }
  if (isPlainRecord(callerBaitIds)) {
    const valuesFn = safeOwnProp(callerBaitIds, 'values');
    if (typeof valuesFn === 'function') {
      try {
        const iter = (valuesFn as () => unknown).call(callerBaitIds);
        if (
          iter !== null &&
          typeof iter === 'object' &&
          typeof (iter as Iterable<unknown>)[Symbol.iterator] === 'function'
        ) {
          let steps = 0;
          let added = 0;
          for (const rawId of iter as Iterable<unknown>) {
            steps += 1;
            if (steps > MAX_ITERATOR_STEPS || added >= MAX_BAIT_IDS) break;
            const normalized = normalizeOfferId(rawId);
            if (normalized) {
              combined.add(normalized);
              added += 1;
            }
          }
        }
      } catch {
        // Ignore throwing custom iterables.
      }
    }
  }
  return combined;
}

function compareItemOffers(
  a: Omit<NormalizedCandidateOffer, 'storeId'>,
  b: Omit<NormalizedCandidateOffer, 'storeId'>
): number {
  if (a.priceVnd !== b.priceVnd) return a.priceVnd - b.priceVnd;
  if (a.isOfficial !== b.isOfficial) return a.isOfficial ? -1 : 1;
  const trustDiff = (b.trustScore ?? -1) - (a.trustScore ?? -1);
  if (trustDiff !== 0) return trustDiff;
  const keyDiff = compareAscii(a.storeKey, b.storeKey);
  if (keyDiff !== 0) return keyDiff;
  return compareAscii(a.offerId, b.offerId);
}

function computeAvgTrustScore(
  allocations: readonly Pick<NormalizedCandidateOffer, 'trustScore'>[]
): number | null {
  let sum = 0;
  let count = 0;
  for (const a of allocations) {
    if (a.trustScore !== null && Number.isFinite(a.trustScore)) {
      sum += a.trustScore;
      count += 1;
    }
  }
  if (count === 0) return null;
  return normalizeZero(Math.round((sum / count) * 100) / 100);
}

function toAllocation(
  c: NormalizedCandidateOffer
): ComboCartSelectedAllocation {
  return {
    itemSlug: c.itemSlug,
    itemName: c.itemName,
    offerId: c.offerId,
    offerTitle: c.offerTitle,
    offerUrl: c.offerUrl,
    platform: c.platform,
    storeKey: c.storeKey,
    merchantId: c.merchantId,
    merchantName: c.merchantName,
    isOfficial: c.isOfficial,
    riskScore: c.riskScore,
    trustScore: c.trustScore,
    priceVnd: c.priceVnd,
  };
}

function buildPlanFromSelections(
  kind: 'single_store' | 'multi_store',
  selectionsInItemOrder: readonly NormalizedCandidateOffer[],
  shippingVndPerOrder: number
): ComboCartPlan {
  const allocations = selectionsInItemOrder.map(toAllocation);
  const byStore = new Map<
    string,
    {
      meta: ComboCartSelectedAllocation;
      items: ComboCartSelectedAllocation[];
      itemsSubtotalVnd: number;
    }
  >();

  let itemsSubtotalVnd = 0;
  let allOfficial = true;

  for (let i = 0; i < allocations.length; i++) {
    const alloc = allocations[i]!;
    const internalKey = selectionsInItemOrder[i]!.internalStoreKey;
    itemsSubtotalVnd += alloc.priceVnd;
    if (!alloc.isOfficial) allOfficial = false;
    const existing = byStore.get(internalKey);
    if (existing) {
      appendItem(existing.items, alloc);
      existing.itemsSubtotalVnd += alloc.priceVnd;
    } else {
      byStore.set(internalKey, {
        meta: alloc,
        items: [alloc],
        itemsSubtotalVnd: alloc.priceVnd,
      });
    }
  }

  const storeGroups: ComboCartStoreGroup[] = Array.from(byStore.values())
    .map((group) => ({
      storeKey: group.meta.storeKey,
      merchantId: group.meta.merchantId,
      merchantName: group.meta.merchantName,
      platform: group.meta.platform,
      isOfficial: group.meta.isOfficial,
      riskScore: group.meta.riskScore,
      trustScore: group.meta.trustScore,
      itemCount: group.items.length,
      itemsSubtotalVnd: group.itemsSubtotalVnd,
      shippingVnd: shippingVndPerOrder,
      storeTotalVnd: group.itemsSubtotalVnd + shippingVndPerOrder,
      items: group.items,
    }))
    .sort((a, b) => {
      if (b.itemsSubtotalVnd !== a.itemsSubtotalVnd) {
        return b.itemsSubtotalVnd - a.itemsSubtotalVnd;
      }
      return compareAscii(a.storeKey, b.storeKey);
    });

  const distinctStoreCount = storeGroups.length;
  const shippingVnd = distinctStoreCount * shippingVndPerOrder;
  const totalVnd = itemsSubtotalVnd + shippingVnd;

  return {
    kind,
    distinctStoreCount,
    itemsSubtotalVnd,
    shippingVnd,
    totalVnd,
    allOfficial,
    avgTrustScore: computeAvgTrustScore(selectionsInItemOrder),
    allocations,
    storeGroups,
  };
}

interface PlanComparisonMetrics {
  totalVnd: number;
  distinctStoreCount: number;
  allOfficial: boolean;
  avgTrustScore: number | null;
  canonicalKey: string;
}

function isBetterMultiPlan(
  candidate: PlanComparisonMetrics,
  incumbent: PlanComparisonMetrics | null
): boolean {
  if (!incumbent) return true;
  if (candidate.totalVnd !== incumbent.totalVnd) {
    return candidate.totalVnd < incumbent.totalVnd;
  }
  if (candidate.distinctStoreCount !== incumbent.distinctStoreCount) {
    return candidate.distinctStoreCount < incumbent.distinctStoreCount;
  }
  if (candidate.allOfficial !== incumbent.allOfficial) {
    return candidate.allOfficial;
  }
  const candTrust = candidate.avgTrustScore ?? -1;
  const incTrust = incumbent.avgTrustScore ?? -1;
  if (candTrust !== incTrust) {
    return candTrust > incTrust;
  }
  return compareAscii(candidate.canonicalKey, incumbent.canonicalKey) < 0;
}

function canonicalAllocationKey(
  selectionsInItemOrder: readonly NormalizedCandidateOffer[]
): string {
  return JSON.stringify(
    selectionsInItemOrder.map((s) => [s.internalStoreKey, s.offerId])
  );
}

function getOrCreateStoreId(
  internalStoreKeyToId: Map<string, number>,
  internalStoreKey: string
): number {
  const existing = internalStoreKeyToId.get(internalStoreKey);
  if (existing !== undefined) return existing;
  const next = internalStoreKeyToId.size;
  internalStoreKeyToId.set(internalStoreKey, next);
  return next;
}

interface BranchAndBoundState {
  readonly k: number;
  readonly maxStores: number;
  readonly shippingVndPerOrder: number;
  readonly orderedCandidates: readonly (readonly NormalizedCandidateOffer[])[];
  readonly suffixMinPrices: Float64Array;
  readonly storeFreq: Int32Array;
  readonly currentBySearchDepth: (NormalizedCandidateOffer | null)[];
  searchNodesVisited: number;
  nodeCapReached: boolean;
  bestSelections: NormalizedCandidateOffer[] | null;
  bestMetrics: PlanComparisonMetrics | null;
}

function runBranchAndBound(
  state: BranchAndBoundState,
  depth: number,
  currentSubtotal: number,
  distinctStores: number
): void {
  if (state.searchNodesVisited >= COMBO_CART_MAX_SEARCH_NODES) {
    state.nodeCapReached = true;
    return;
  }
  state.searchNodesVisited += 1;

  const {
    k,
    maxStores,
    shippingVndPerOrder,
    orderedCandidates,
    suffixMinPrices,
    storeFreq,
    currentBySearchDepth,
  } = state;

  if (depth === k) {
    const selectionsInItemOrder: NormalizedCandidateOffer[] = [];
    for (let d = 0; d < k; d++) {
      appendItem(selectionsInItemOrder, currentBySearchDepth[d]!);
    }
    for (let d = 0; d < k; d++) {
      const picked = currentBySearchDepth[d]!;
      setOwnProperty(selectionsInItemOrder, picked.itemIndex, picked);
    }
    const totalVnd = currentSubtotal + distinctStores * shippingVndPerOrder;
    const allOfficial = selectionsInItemOrder.every((s) => s.isOfficial);
    const avgTrustScore = computeAvgTrustScore(selectionsInItemOrder);
    const candidateMetrics: PlanComparisonMetrics = {
      totalVnd,
      distinctStoreCount: distinctStores,
      allOfficial,
      avgTrustScore,
      canonicalKey: canonicalAllocationKey(selectionsInItemOrder),
    };
    if (isBetterMultiPlan(candidateMetrics, state.bestMetrics)) {
      state.bestMetrics = candidateMetrics;
      state.bestSelections = selectionsInItemOrder;
    }
    return;
  }

  // Compute admissible lower bound and minimum final store count for depth..k-1
  let lowerBoundTotal: number;
  let minStoresNeeded: number;
  if (distinctStores === maxStores) {
    let remMinCost = 0;
    for (let j = depth; j < k; j++) {
      let minUsedPrice = -1;
      for (const cand of orderedCandidates[j]!) {
        if (storeFreq[cand.storeId]! > 0) {
          minUsedPrice = cand.priceVnd;
          break; // orderedCandidates[j] is sorted by priceVnd ascending
        }
      }
      if (minUsedPrice < 0) {
        return; // Impossible to complete without exceeding maxStores
      }
      remMinCost += minUsedPrice;
    }
    minStoresNeeded = distinctStores;
    lowerBoundTotal =
      currentSubtotal + remMinCost + distinctStores * shippingVndPerOrder;
  } else {
    let needsNewStore = distinctStores === 0;
    if (!needsNewStore) {
      for (let j = depth; j < k; j++) {
        let hasUsed = false;
        for (const cand of orderedCandidates[j]!) {
          if (storeFreq[cand.storeId]! > 0) {
            hasUsed = true;
            break;
          }
        }
        if (!hasUsed) {
          needsNewStore = true;
          break;
        }
      }
    }
    minStoresNeeded = distinctStores + (needsNewStore ? 1 : 0);
    if (minStoresNeeded > maxStores) {
      return;
    }
    lowerBoundTotal =
      currentSubtotal +
      suffixMinPrices[depth]! +
      minStoresNeeded * shippingVndPerOrder;
  }

  if (
    state.bestMetrics !== null &&
    (lowerBoundTotal > state.bestMetrics.totalVnd ||
      (lowerBoundTotal === state.bestMetrics.totalVnd &&
        minStoresNeeded > state.bestMetrics.distinctStoreCount))
  ) {
    return;
  }

  const candidates = orderedCandidates[depth]!;
  const remSuffix = suffixMinPrices[depth + 1]!;

  for (let idx = 0; idx < candidates.length; idx++) {
    if (state.searchNodesVisited >= COMBO_CART_MAX_SEARCH_NODES) {
      state.nodeCapReached = true;
      return;
    }
    const cand = candidates[idx]!;
    const prevCount = storeFreq[cand.storeId]!;
    const nextDistinct = distinctStores + (prevCount === 0 ? 1 : 0);
    if (nextDistinct > maxStores) {
      continue;
    }
    const nextSubtotal = currentSubtotal + cand.priceVnd;
    const childMinTotal =
      nextSubtotal + remSuffix + nextDistinct * shippingVndPerOrder;
    if (
      state.bestMetrics !== null &&
      (childMinTotal > state.bestMetrics.totalVnd ||
        (childMinTotal === state.bestMetrics.totalVnd &&
          nextDistinct > state.bestMetrics.distinctStoreCount))
    ) {
      continue;
    }

    storeFreq[cand.storeId] = prevCount + 1;
    setOwnProperty(currentBySearchDepth, depth, cand);
    runBranchAndBound(state, depth + 1, nextSubtotal, nextDistinct);
    setOwnProperty(currentBySearchDepth, depth, null);
    storeFreq[cand.storeId] = prevCount;
  }
}

/**
 * Solves single-store (exact intersection) and bounded multi-store branch-and-bound
 * purchasing plans across 2 to 5 distinct items.
 */
export function optimizeComboCart(
  rawItems: readonly ComboCartItemInput[],
  options?: ComboCartOptimizeOptions
): ComboCartOptimizationResult {
  if (!safeIsArray(rawItems)) {
    throw new RangeError(
      'Combo cart optimizer requires an array of 2 to 5 items.'
    );
  }

  interface NormalizedComboItem {
    slug: string;
    name: string;
    offers: readonly unknown[];
    implausiblyLowOfferIds: unknown;
  }

  const seenSlugs = new Set<string>();
  const items: NormalizedComboItem[] = [];
  forOwnArrayElements(
    rawItems,
    (rawItem) => {
      if (!isPlainRecord(rawItem)) return;
      const slug = cleanKeyPart(safeOwnProp(rawItem, 'slug'), 160);
      if (!slug) return;
      const lowerSlug = slug.toLowerCase();
      if (seenSlugs.has(lowerSlug)) return;
      seenSlugs.add(lowerSlug);
      const rawOffersVal = safeOwnProp(rawItem, 'offers');
      appendItem(items, {
        slug,
        name: cleanText(safeOwnProp(rawItem, 'name'), 240) || slug,
        offers: safeIsArray(rawOffersVal) ? rawOffersVal : [],
        implausiblyLowOfferIds: safeOwnProp(rawItem, 'implausiblyLowOfferIds'),
      });
      if (items.length > COMBO_CART_MAX_ITEMS) return false;
    },
    MAX_RAW_ITEMS_SCAN
  );

  if (
    items.length < COMBO_CART_MIN_ITEMS ||
    items.length > COMBO_CART_MAX_ITEMS
  ) {
    throw new RangeError(
      `Combo cart optimizer requires ${COMBO_CART_MIN_ITEMS} to ${COMBO_CART_MAX_ITEMS} distinct items.`
    );
  }

  const { officialOnly, minTrust, maxStores, shippingVndPerOrder } =
    normalizeOptions(options);
  const maxAllowedRiskScaled = Math.round((100 - minTrust) * 1_000_000);

  const internalStoreKeyToId = new Map<string, number>();

  const dedupedPerItem: Map<string, NormalizedCandidateOffer>[] = [];
  const sortedOffersPerItem: NormalizedCandidateOffer[][] = [];
  const itemDiagnostics: ComboCartItemDiagnostic[] = [];
  const uncoveredSlugs: string[] = [];

  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex]!;
    const rawOffers = item.offers;

    // Compute in-stock market pool first before trust/official filters so bait
    // detection reflects the true marketplace distribution for this item.
    interface PlausibilitySnapshot {
      id: string;
      platform: string;
      title: string;
      price_current: number;
      availability: OfferAvailability | null;
      observed_at: string | null;
    }
    interface InStockEntry {
      rawOffer: Record<string, unknown>;
      plausibilitySnapshot: PlausibilitySnapshot;
    }

    const inStockEntries: InStockEntry[] = [];
    const totalOffers = forOwnArrayElements(
      rawOffers,
      (rawOffer) => {
        if (!isPlainRecord(rawOffer)) return;
        const avail = normalizeOfferAvailability(
          safeOwnProp(rawOffer, 'availability')
        );
        const rawPlatform = safeOwnProp(rawOffer, 'platform');
        const rawObservedAt = safeOwnProp(rawOffer, 'observed_at');
        const rawPrice = safeOwnProp(rawOffer, 'price_current');
        if (!isValidIntegerVndPrice(rawPrice)) return;
        const rawId = safeOwnProp(rawOffer, 'id');
        const rawTitle = safeOwnProp(rawOffer, 'title');

        const plausibilitySnapshot: PlausibilitySnapshot = {
          id: sanitizeSnapshotString(rawId, 256),
          platform: sanitizeSnapshotString(rawPlatform, 64),
          title: sanitizeSnapshotString(rawTitle, 512),
          price_current: rawPrice,
          availability: avail,
          observed_at:
            typeof rawObservedAt === 'string'
              ? sanitizeSnapshotString(rawObservedAt, 64)
              : null,
        };
        if (!isOfferCurrent(plausibilitySnapshot)) return;

        appendItem(inStockEntries, {
          rawOffer,
          plausibilitySnapshot,
        });
      },
      MAX_OFFERS_PER_ITEM
    );

    const inStockSnapshots = inStockEntries.map(
      (entry) => entry.plausibilitySnapshot
    );
    const baitIdSet = buildCombinedBaitIdSet(
      inStockSnapshots,
      item.implausiblyLowOfferIds
    );

    const bestByStore = new Map<
      string,
      Omit<NormalizedCandidateOffer, 'storeId'>
    >();
    let baitExcludedCount = 0;

    for (let idx = 0; idx < inStockEntries.length; idx++) {
      const entry = inStockEntries[idx]!;
      const isExplicitCallerBait = hasImplausiblyLowOfferId(
        baitIdSet,
        entry.plausibilitySnapshot.id
      );
      const isBait =
        isExplicitCallerBait ||
        isOfferImplausiblyLowAgainstInStock(
          entry.plausibilitySnapshot,
          inStockSnapshots,
          baitIdSet
        );
      if (isBait) {
        baitExcludedCount += 1;
        continue;
      }

      const rawMerchant = safeOwnProp(entry.rawOffer, 'merchant');
      const merchant = isPlainRecord(rawMerchant) ? rawMerchant : null;
      const isOfficial =
        merchant !== null && safeOwnProp(merchant, 'is_official') === true;
      if (officialOnly && !isOfficial) {
        continue;
      }

      const riskScore = resolveOfferRiskScore(merchant);
      if (minTrust > 0) {
        if (
          riskScore === null ||
          Math.round(riskScore * 1_000_000) > maxAllowedRiskScaled
        ) {
          continue;
        }
      }

      const storeIdentity = resolveComboStoreIdentity(
        entry.rawOffer,
        `offer-${itemIndex}-${idx + 1}`
      );

      const candidate: Omit<NormalizedCandidateOffer, 'storeId'> = {
        itemIndex,
        itemSlug: item.slug,
        itemName: item.name,
        offerId: storeIdentity.offerId,
        offerTitle:
          cleanText(entry.plausibilitySnapshot.title, 320) || item.name,
        offerUrl: sanitizeSafeOfferUrl(safeOwnProp(entry.rawOffer, 'url')),
        platform: storeIdentity.platform,
        internalStoreKey: storeIdentity.internalKey,
        storeKey: storeIdentity.storeKey,
        merchantId: storeIdentity.merchantId,
        merchantName: storeIdentity.merchantName,
        isOfficial,
        riskScore,
        trustScore: computeTrustScore(riskScore),
        priceVnd: entry.plausibilitySnapshot.price_current,
      };

      const existing = bestByStore.get(storeIdentity.internalKey);
      if (!existing || compareItemOffers(candidate, existing) < 0) {
        bestByStore.set(storeIdentity.internalKey, candidate);
      }
    }

    const dedupedSorted = Array.from(bestByStore.values())
      .sort(compareItemOffers)
      .map((entry) => ({
        ...entry,
        storeId: getOrCreateStoreId(
          internalStoreKeyToId,
          entry.internalStoreKey
        ),
      }));

    const itemMap = new Map<string, NormalizedCandidateOffer>();
    for (const c of dedupedSorted) {
      itemMap.set(c.internalStoreKey, c);
    }

    appendItem(dedupedPerItem, itemMap);
    appendItem(sortedOffersPerItem, dedupedSorted);
    if (dedupedSorted.length === 0) {
      appendItem(uncoveredSlugs, item.slug);
    }

    appendItem(itemDiagnostics, {
      slug: item.slug,
      name: item.name,
      totalOffers,
      inStockValidOffers: inStockEntries.length,
      baitExcludedCount,
      qualifyingOfferCount: dedupedSorted.length,
      candidateStoreCount: 0,
      covered: dedupedSorted.length > 0,
    });
  }

  const allItemsCovered = uncoveredSlugs.length === 0;
  const cheapestPerItemSubtotalVnd = allItemsCovered
    ? sortedOffersPerItem.reduce((sum, list) => sum + list[0]!.priceVnd, 0)
    : null;

  // Plan A: exact intersection of stores carrying all k items
  let singleStoreBest: ComboCartPlan | null = null;
  let singleStoreBestMetrics: {
    storeKey: string;
    totalVnd: number;
    allOfficial: boolean;
    avgTrustScore: number | null;
    selections: NormalizedCandidateOffer[];
  } | null = null;

  if (allItemsCovered) {
    const firstItemStores = sortedOffersPerItem[0]!;
    for (const firstOffer of firstItemStores) {
      const internalKey = firstOffer.internalStoreKey;
      const selections: NormalizedCandidateOffer[] = [firstOffer];
      let coversAll = true;
      let subtotal = firstOffer.priceVnd;
      let allOfficial = firstOffer.isOfficial;

      for (let i = 1; i < items.length; i++) {
        const match = dedupedPerItem[i]!.get(internalKey);
        if (!match) {
          coversAll = false;
          break;
        }
        appendItem(selections, match);
        subtotal += match.priceVnd;
        if (!match.isOfficial) allOfficial = false;
      }

      if (!coversAll) continue;
      const totalVnd = subtotal + shippingVndPerOrder;
      const avgTrustScore = computeAvgTrustScore(selections);

      const isBetterSingle =
        !singleStoreBestMetrics ||
        totalVnd < singleStoreBestMetrics.totalVnd ||
        (totalVnd === singleStoreBestMetrics.totalVnd &&
          (allOfficial !== singleStoreBestMetrics.allOfficial
            ? allOfficial
            : (avgTrustScore ?? -1) !==
                (singleStoreBestMetrics.avgTrustScore ?? -1)
              ? (avgTrustScore ?? -1) >
                (singleStoreBestMetrics.avgTrustScore ?? -1)
              : compareAscii(
                  firstOffer.storeKey,
                  singleStoreBestMetrics.storeKey
                ) < 0));

      if (isBetterSingle) {
        singleStoreBestMetrics = {
          storeKey: firstOffer.storeKey,
          totalVnd,
          allOfficial,
          avgTrustScore,
          selections,
        };
      }
    }

    if (singleStoreBestMetrics) {
      singleStoreBest = buildPlanFromSelections(
        'single_store',
        singleStoreBestMetrics.selections,
        shippingVndPerOrder
      );
    }
  }

  // Count how many items each store carries for Plan B candidate selection
  const storeItemFrequency = new Map<string, number>();
  for (const itemMap of dedupedPerItem) {
    for (const internalKey of itemMap.keys()) {
      storeItemFrequency.set(
        internalKey,
        (storeItemFrequency.get(internalKey) ?? 0) + 1
      );
    }
  }

  const candidateOffersPerItem: NormalizedCandidateOffer[][] = [];
  let candidateTrimmed = false;

  for (let i = 0; i < items.length; i++) {
    const sorted = sortedOffersPerItem[i]!;
    const picked = new Set<string>();
    const combined: NormalizedCandidateOffer[] = [];

    for (
      let idx = 0;
      idx < sorted.length && combined.length < COMBO_CART_TOP_CHEAPEST_STORES;
      idx++
    ) {
      const offer = sorted[idx]!;
      picked.add(offer.internalStoreKey);
      appendItem(combined, offer);
    }

    for (
      let idx = 0;
      idx < sorted.length &&
      combined.length < COMBO_CART_MAX_CANDIDATES_PER_ITEM;
      idx++
    ) {
      const offer = sorted[idx]!;
      if (picked.has(offer.internalStoreKey)) continue;
      if ((storeItemFrequency.get(offer.internalStoreKey) ?? 0) >= 2) {
        picked.add(offer.internalStoreKey);
        appendItem(combined, offer);
      }
    }

    if (combined.length < sorted.length) {
      candidateTrimmed = true;
    }

    appendItem(candidateOffersPerItem, combined);
    itemDiagnostics[i]!.candidateStoreCount = combined.length;
  }

  // Plan B: bounded branch-and-bound solver
  let multiStoreOptimal: ComboCartPlan | null = null;
  let searchNodesVisited = 0;
  let nodeCapReached = false;

  if (allItemsCovered) {
    let bestSelections: NormalizedCandidateOffer[] | null = null;
    let bestMetrics: PlanComparisonMetrics | null = null;

    if (singleStoreBestMetrics && maxStores >= 1) {
      bestSelections = singleStoreBestMetrics.selections;
      bestMetrics = {
        totalVnd: singleStoreBestMetrics.totalVnd,
        distinctStoreCount: 1,
        allOfficial: singleStoreBestMetrics.allOfficial,
        avgTrustScore: singleStoreBestMetrics.avgTrustScore,
        canonicalKey: canonicalAllocationKey(singleStoreBestMetrics.selections),
      };
    }

    // Order items by fewest candidates first (MRV) for tighter branch-and-bound pruning
    const searchOrder = items
      .map((_, index) => index)
      .sort((a, b) => {
        const lenDiff =
          candidateOffersPerItem[a]!.length - candidateOffersPerItem[b]!.length;
        return lenDiff !== 0 ? lenDiff : a - b;
      });

    const k = searchOrder.length;
    const orderedCandidates = searchOrder.map(
      (origIdx) => candidateOffersPerItem[origIdx]!
    );
    const suffixMinPrices = new Float64Array(k + 1);
    for (let d = k - 1; d >= 0; d--) {
      suffixMinPrices[d] =
        suffixMinPrices[d + 1]! + orderedCandidates[d]![0]!.priceVnd;
    }

    const totalStores = internalStoreKeyToId.size;
    const storeFreq = new Int32Array(totalStores);
    const currentBySearchDepth: (NormalizedCandidateOffer | null)[] = [];
    for (let d = 0; d < k; d++) {
      appendItem(currentBySearchDepth, null);
    }

    const state: BranchAndBoundState = {
      k,
      maxStores,
      shippingVndPerOrder,
      orderedCandidates,
      suffixMinPrices,
      storeFreq,
      currentBySearchDepth,
      searchNodesVisited,
      nodeCapReached,
      bestSelections,
      bestMetrics,
    };

    runBranchAndBound(state, 0, 0, 0);
    searchNodesVisited = state.searchNodesVisited;
    nodeCapReached = state.nodeCapReached;
    bestSelections = state.bestSelections;

    if (bestSelections) {
      multiStoreOptimal = buildPlanFromSelections(
        'multi_store',
        bestSelections,
        shippingVndPerOrder
      );
    }
  }

  const savingsVsSingleStoreVnd =
    singleStoreBest && multiStoreOptimal
      ? normalizeZero(
          Math.max(0, singleStoreBest.totalVnd - multiStoreOptimal.totalVnd)
        )
      : 0;
  const savingsVsSingleStorePct =
    singleStoreBest &&
    multiStoreOptimal &&
    singleStoreBest.totalVnd > 0 &&
    savingsVsSingleStoreVnd > 0
      ? normalizeZero(
          Math.round(
            (savingsVsSingleStoreVnd / singleStoreBest.totalVnd) * 1000
          ) / 10
        )
      : 0;

  return {
    singleStoreBest,
    multiStoreOptimal,
    savingsVsSingleStoreVnd,
    savingsVsSingleStorePct,
    cheapestPerItemSubtotalVnd,
    uncoveredSlugs,
    diagnostics: {
      itemCount: items.length,
      maxStores,
      minTrust,
      officialOnly,
      shippingVndPerOrder,
      searchNodesVisited,
      maxSearchNodes: COMBO_CART_MAX_SEARCH_NODES,
      nodeCapReached,
      candidateCapPerItem: COMBO_CART_MAX_CANDIDATES_PER_ITEM,
      candidateTrimmed,
      searchComplete: !nodeCapReached && !candidateTrimmed,
      itemDiagnostics,
    },
  };
}
