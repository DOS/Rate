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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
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
  if (!Array.isArray(genuineDeals)) return null;
  const fakeSaleTraps = ownProp(raw, 'fakeSaleTraps');
  if (fakeSaleTraps !== undefined && !Array.isArray(fakeSaleTraps)) {
    return null;
  }
  const priceSpreadLeaders = ownProp(raw, 'priceSpreadLeaders');
  if (priceSpreadLeaders !== undefined && !Array.isArray(priceSpreadLeaders)) {
    return null;
  }
  return raw as unknown as CrossPlatformDealRadarResponse;
}

const MAX_RADAR_ITEMS = 1_000;
const MAX_RADAR_SLUG_LEN = 256;
const MAX_RADAR_VND_PRICE = 1_000_000_000;
const CONTROL_CHAR_RE = /\p{Cc}/gu;

function normalizeRadarSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .slice(0, MAX_RADAR_SLUG_LEN);
  if (
    !cleaned ||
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
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.POSITIVE_INFINITY;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 && n <= MAX_RADAR_VND_PRICE
      ? n
      : Number.POSITIVE_INFINITY;
  }
  return Number.isFinite(value) && value > 0 && value <= MAX_RADAR_VND_PRICE
    ? value
    : Number.POSITIVE_INFINITY;
}

/** Build a slug -> signal index. A genuine deal wins over a trap. */
export function buildRadarIndex(
  payload: CrossPlatformDealRadarResponse | null | undefined
): RadarIndex {
  const map = new Map<string, RadarSignal>();
  if (!isPlainRecord(payload)) return map;
  const upsert = (slug: string, patch: Partial<RadarSignal>) => {
    const prev = map.get(slug) ?? EMPTY_RADAR_SIGNAL;
    map.set(slug, { ...prev, ...patch });
  };
  const rawGenuineDeals = ownProp(payload, 'genuineDeals');
  const rawFakeSaleTraps = ownProp(payload, 'fakeSaleTraps');
  const rawPriceSpreadLeaders = ownProp(payload, 'priceSpreadLeaders');
  const genuineDeals = Array.isArray(rawGenuineDeals)
    ? rawGenuineDeals.slice(0, MAX_RADAR_ITEMS)
    : [];
  const fakeSaleTraps = Array.isArray(rawFakeSaleTraps)
    ? rawFakeSaleTraps.slice(0, MAX_RADAR_ITEMS)
    : [];
  const priceSpreadLeaders = Array.isArray(rawPriceSpreadLeaders)
    ? rawPriceSpreadLeaders.slice(0, MAX_RADAR_ITEMS)
    : [];
  for (const g of genuineDeals) {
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
      upsert(slug, {
        genuineDeal: {
          ...(g as unknown as CrossPlatformDealRadarItem),
          productSlug: slug,
          savingsVsMedianPct: nextSavings,
        },
      });
    }
  }
  for (const t of fakeSaleTraps) {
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
      upsert(slug, {
        fakeSaleTrap: {
          ...(t as unknown as CrossPlatformDealRadarItem),
          productSlug: slug,
          fakeMarkupPct: nextMarkup,
          claimedDiscountPct: nextClaimed,
        },
      });
    }
  }
  for (const sp of priceSpreadLeaders) {
    if (!isPlainRecord(sp)) continue;
    const slug = normalizeRadarSlug(ownProp(sp, 'productSlug'));
    if (!slug) continue;
    const prev = map.get(slug)?.priceSpread;
    const prevSpread = isPlainRecord(prev)
      ? toSafeRadarPct(ownProp(prev, 'spreadPct'))
      : 0;
    const nextSpread = toSafeRadarPct(ownProp(sp, 'spreadPct'));
    if (!prev || nextSpread > prevSpread) {
      upsert(slug, {
        priceSpread: {
          ...(sp as unknown as CrossPlatformPriceSpreadItem),
          productSlug: slug,
          spreadPct: nextSpread,
        },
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
      savingsPct: isPlainRecord(sig.genuineDeal)
        ? toSafeRadarPct(ownProp(sig.genuineDeal, 'savingsVsMedianPct'))
        : 0,
      fakeMarkupPct: isPlainRecord(sig.fakeSaleTrap)
        ? toSafeRadarPct(ownProp(sig.fakeSaleTrap, 'fakeMarkupPct'))
        : 0,
      spreadPct: isPlainRecord(sig.priceSpread)
        ? toSafeRadarPct(ownProp(sig.priceSpread, 'spreadPct'))
        : 0,
    });
  }
  return map;
}

export function getRadarSignal(
  index: RadarIndex | null | undefined,
  slug: string
): RadarSignal {
  const safeSlug = normalizeRadarSlug(slug);
  if (!safeSlug) return EMPTY_RADAR_SIGNAL;
  return index?.get(safeSlug) ?? EMPTY_RADAR_SIGNAL;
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
    typeof ownCategorySlug === 'string' || ownCategorySlug === null
      ? ownCategorySlug
      : undefined;

  const cleanItemSlug = normalizeRadarSlug(ownItemSlug);
  const cleanVariant = cleanVariantKey(ownVariantKey);
  const isSentinelVariant = (key: string | null) =>
    key === 'unknown' || key === 'standard' || key === 'default';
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
    typeof rawMerchantId === 'string' && rawMerchantId.length <= 512
      ? normalizeOfferId(rawMerchantId)
      : '';
  const rawNameLower =
    typeof rawMerchantName === 'string'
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
  const belongs = (i: unknown): i is CrossPlatformDealRadarItem => {
    if (!isPlainRecord(i)) return false;
    const itemMerchantId = ownProp(i, 'merchantId');
    const itemMerchantName = ownProp(i, 'merchantName');
    return (
      (Boolean(targetId) &&
        typeof itemMerchantId === 'string' &&
        itemMerchantId.length <= 512 &&
        normalizeOfferId(itemMerchantId) === targetId) ||
      (Boolean(nameLower) &&
        typeof itemMerchantName === 'string' &&
        itemMerchantName.replace(CONTROL_CHAR_RE, '').trim().toLowerCase() ===
          nameLower)
    );
  };
  const safePayload = isPlainRecord(payload) ? payload : null;
  const rawGenuineDeals = safePayload
    ? ownProp(safePayload, 'genuineDeals')
    : undefined;
  const rawFakeSaleTraps = safePayload
    ? ownProp(safePayload, 'fakeSaleTraps')
    : undefined;
  const rawDeals = Array.isArray(rawGenuineDeals) ? rawGenuineDeals : [];
  const rawTraps = Array.isArray(rawFakeSaleTraps) ? rawFakeSaleTraps : [];
  const genuineDeals = rawDeals.slice(0, MAX_RADAR_ITEMS).filter(belongs);
  const fakeSaleTraps = rawTraps.slice(0, MAX_RADAR_ITEMS).filter(belongs);
  return {
    genuineDeals,
    fakeSaleTraps,
    genuineDealCount: genuineDeals.length,
    fakeTrapCount: fakeSaleTraps.length,
    bestSavingsPct: genuineDeals.reduce(
      (max, g) =>
        Math.max(
          max,
          isPlainRecord(g)
            ? toSafeRadarPct(ownProp(g, 'savingsVsMedianPct'))
            : 0
        ),
      0
    ),
  };
}

export type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
};
