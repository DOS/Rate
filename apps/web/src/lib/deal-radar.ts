/**
 * Single source of truth for Deal Radar on the client and in shared UI code.
 *
 * Radar is a property of a product. Every surface (catalog, leaderboard,
 * watchlist, inspect, compare, exports) must go through this module instead
 * of re-implementing fetch, slug lookup, labels or export columns.
 */
import { normalizeOfferId } from '@repo/shared-data/rules';
import { resolveCanonicalItemHref } from './item-canonical-href';
import { cleanVariantKey } from './variant-key';
import { formatPercent } from './locale-format';
import { ALL_CANONICAL_CATEGORY_SLUGS } from './rate-domain-core';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from '@/server/rate/deals';

export type RadarVerdict = 'genuine_deal' | 'fake_sale_trap' | 'none';

export interface RadarSignal {
  verdict: RadarVerdict;
  currency?: 'VND' | 'PCT';
  savingsPct: number;
  fakeMarkupPct: number;
  spreadPct: number;
  genuineDeal: CrossPlatformDealRadarItem | null;
  fakeSaleTrap: CrossPlatformDealRadarItem | null;
  priceSpread: CrossPlatformPriceSpreadItem | null;
}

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

/**
 * True only for a deal deals.ts called the multi-platform floor, which needs
 * 3+ offers. A cheaper-than-median offer among 2 is not "Đáy giá đa sàn"
 * (DOS/Rate#1145).
 */
export function isMultiPlatformFloor(
  deal: Pick<CrossPlatformDealRadarItem, 'verdict'> | null | undefined
): boolean {
  return (
    isPlainRecord(deal) && ownProp(deal, 'verdict') === 'genuine_all_time_low'
  );
}

export const EMPTY_RADAR_SIGNAL: RadarSignal = Object.freeze({
  verdict: 'none',
  savingsPct: 0,
  fakeMarkupPct: 0,
  spreadPct: 0,
  genuineDeal: null,
  fakeSaleTrap: null,
  priceSpread: null,
});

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

function toSafeRadarPct(value: unknown, max = 10_000): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  if (typeof value === 'string') {
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
  }
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0;
}

function normalizeRadarVerdict(value: unknown): RadarVerdict {
  return value === 'genuine_deal' || value === 'fake_sale_trap'
    ? value
    : 'none';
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

/** Short human label shared by every badge and Markdown cell. */
export function radarLabel(
  signal?: RadarSignal | null,
  minSpreadPct = 0,
  locale?: string
): string {
  const sig = isPlainRecord(signal) ? signal : null;
  const {
    verdict,
    savingsPct: safeSavingsPct,
    fakeMarkupPct: safeFakeMarkupPct,
    spreadPct: safeSpreadPct,
  } = radarExportFields(signal);
  const rawGenuineDeal = sig ? ownProp(sig, 'genuineDeal') : undefined;
  const loc = locale === 'en' || locale === 'cs' ? locale : 'vi';
  const safeMinSpreadPct =
    typeof minSpreadPct === 'number' &&
    Number.isFinite(minSpreadPct) &&
    minSpreadPct > 0
      ? minSpreadPct
      : 0;
  if (verdict === 'genuine_deal') {
    const pct = safeSavingsPct.toFixed(1);
    if (
      !isMultiPlatformFloor(
        rawGenuineDeal as
          Pick<CrossPlatformDealRadarItem, 'verdict'> | null | undefined
      )
    ) {
      if (loc === 'en') return `✅ Below median (-${pct}%)`;
      if (loc === 'cs') {
        return `✅ Pod mediánem (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
      }
      return `✅ Dưới giá trung vị (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
    }
    if (loc === 'en') return `🔥 Cross-platform low (-${pct}%)`;
    if (loc === 'cs') {
      return `🔥 Minimum napříč obchody (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
    }
    return `🔥 Đáy giá đa sàn (-${formatPercent(safeSavingsPct, loc, { digits: 1 })})`;
  }
  if (verdict === 'fake_sale_trap') {
    const pct = safeFakeMarkupPct.toFixed(1);
    if (loc === 'en') return `🚨 Fake sale warning (+${pct}%)`;
    if (loc === 'cs') {
      return `🚨 Upozornění na falešnou slevu (+${formatPercent(safeFakeMarkupPct, loc, { digits: 1 })})`;
    }
    return `🚨 Cảnh báo giảm giá ảo (+${formatPercent(safeFakeMarkupPct, loc, { digits: 1 })})`;
  }
  if (safeSpreadPct > 0 && safeSpreadPct >= safeMinSpreadPct) {
    const pct = safeSpreadPct.toFixed(1);
    if (loc === 'en') return `📊 +${pct}% cross-platform spread`;
    if (loc === 'cs') {
      return `📊 +${formatPercent(safeSpreadPct, loc, { digits: 1 })} rozdíl mezi e-shopy`;
    }
    return `📊 Lệch giá +${formatPercent(safeSpreadPct, loc, { digits: 1 })} đa sàn`;
  }
  return '';
}

/** Flat fields used by every Markdown/CSV/JSON export. */
export function radarExportFields(signal?: RadarSignal | null) {
  const sig = isPlainRecord(signal) ? signal : null;
  return {
    verdict: normalizeRadarVerdict(
      sig ? ownProp(sig, 'verdict') : EMPTY_RADAR_SIGNAL.verdict
    ),
    savingsPct: toSafeRadarPct(
      sig ? ownProp(sig, 'savingsPct') : EMPTY_RADAR_SIGNAL.savingsPct
    ),
    fakeMarkupPct: toSafeRadarPct(
      sig ? ownProp(sig, 'fakeMarkupPct') : EMPTY_RADAR_SIGNAL.fakeMarkupPct
    ),
    spreadPct: toSafeRadarPct(
      sig ? ownProp(sig, 'spreadPct') : EMPTY_RADAR_SIGNAL.spreadPct
    ),
  };
}

export const RADAR_CSV_HEADERS = [
  'RadarVerdict',
  'RadarSavingsPct',
  'RadarFakeMarkupPct',
  'PriceSpreadPct',
] as const;

export function radarCsvCells(signal?: RadarSignal | null): string[] {
  const fields = radarExportFields(signal);
  return [
    fields.verdict,
    fields.savingsPct.toFixed(1),
    fields.fakeMarkupPct.toFixed(1),
    fields.spreadPct.toFixed(1),
  ];
}

/** Markdown cell content ('-' when there is no signal). */
export function radarMarkdownCell(
  signal?: RadarSignal | null,
  locale?: string
): string {
  return radarLabel(signal, 0, locale) || '-';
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
