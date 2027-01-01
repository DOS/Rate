export interface StoreBrandMeta {
  readonly key: string;
  readonly label: string;
  readonly monogram: string;
  readonly badgeClass: string;
  readonly isMarketplace: boolean;
}

export interface StoreBrandTile {
  readonly key: string;
  readonly monogram: string;
  readonly badgeClass: string;
}

export interface StoreDisplayLabel {
  readonly brand: StoreBrandMeta;
  readonly storeLabel: string;
  readonly sellerName: string | null;
  readonly tooltip: string;
}

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

function sanitizeRawText(value: unknown, maxLen = 120): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeBrandKey(raw: string): string {
  const trimmedLower = raw.trim().toLowerCase();
  if (!trimmedLower || UNSAFE_KEYS.has(trimmedLower)) return '';
  const lower = trimmedLower
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]!
    .replace(/\.(?:com\.vn|vn|com|net|org)$/i, '')
    .replace(/[^a-z0-9]/g, '');
  if (!lower || UNSAFE_KEYS.has(lower)) return '';
  return lower;
}

const STORE_BRAND_ENTRIES: ReadonlyArray<
  readonly [readonly string[], StoreBrandMeta]
> = [
  [
    ['shopee'],
    {
      key: 'shopee',
      label: 'Shopee',
      monogram: 'S',
      badgeClass: 'bg-orange-700 text-zinc-50',
      isMarketplace: true,
    },
  ],
  [
    ['lazada'],
    {
      key: 'lazada',
      label: 'Lazada',
      monogram: 'L',
      badgeClass: 'bg-indigo-700 text-zinc-50',
      isMarketplace: true,
    },
  ],
  [
    ['tiki'],
    {
      key: 'tiki',
      label: 'Tiki',
      monogram: 'T',
      badgeClass: 'bg-sky-700 text-zinc-50',
      isMarketplace: true,
    },
  ],
  [
    ['cellphones'],
    {
      key: 'cellphones',
      label: 'CellphoneS',
      monogram: 'S',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['fptshop', 'fpt'],
    {
      key: 'fptshop',
      label: 'FPT Shop',
      monogram: 'F',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['tgdd', 'thegioididong'],
    {
      key: 'tgdd',
      label: 'Thế Giới Di Động',
      monogram: 'TG',
      badgeClass: 'bg-amber-400 text-zinc-950',
      isMarketplace: false,
    },
  ],
  [
    ['dienmayxanh', 'dmx'],
    {
      key: 'dienmayxanh',
      label: 'Điện Máy Xanh',
      monogram: 'DM',
      badgeClass: 'bg-blue-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['topzone'],
    {
      key: 'topzone',
      label: 'TopZone',
      monogram: 'TZ',
      badgeClass: 'bg-zinc-800 text-zinc-50 ring-1 ring-white/25',
      isMarketplace: false,
    },
  ],
  [
    ['viettelstore', 'viettel'],
    {
      key: 'viettelstore',
      label: 'Viettel Store',
      monogram: 'VT',
      badgeClass: 'bg-rose-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['hoangha', 'hoanghamobile'],
    {
      key: 'hoangha',
      label: 'Hoàng Hà',
      monogram: 'HH',
      badgeClass: 'bg-emerald-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['didongviet', 'ddv'],
    {
      key: 'didongviet',
      label: 'Di Động Việt',
      monogram: 'DD',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['mediamart'],
    {
      key: 'mediamart',
      label: 'MediaMart',
      monogram: 'MM',
      badgeClass: 'bg-pink-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['phongvu'],
    {
      key: 'phongvu',
      label: 'Phong Vũ',
      monogram: 'PV',
      badgeClass: 'bg-blue-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['anphatpc', 'anphat'],
    {
      key: 'anphatpc',
      label: 'An Phát PC',
      monogram: 'AP',
      badgeClass: 'bg-sky-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['clickbuy'],
    {
      key: 'clickbuy',
      label: 'Clickbuy',
      monogram: 'CB',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['minhtuanmobile', 'minhtuan'],
    {
      key: 'minhtuanmobile',
      label: 'Minh Tuấn',
      monogram: 'MT',
      badgeClass: 'bg-rose-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['nguyenkim'],
    {
      key: 'nguyenkim',
      label: 'Nguyễn Kim',
      monogram: 'NK',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['gearvn'],
    {
      key: 'gearvn',
      label: 'GearVN',
      monogram: 'GV',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['hacom', 'hanoicomputer'],
    {
      key: 'hacom',
      label: 'HACOM',
      monogram: 'HC',
      badgeClass: 'bg-red-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['concung'],
    {
      key: 'concung',
      label: 'Con Cưng',
      monogram: 'CC',
      badgeClass: 'bg-pink-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['hasaki'],
    {
      key: 'hasaki',
      label: 'Hasaki',
      monogram: 'HK',
      badgeClass: 'bg-emerald-800 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['longchau', 'nhathuoclongchau'],
    {
      key: 'longchau',
      label: 'Long Châu',
      monogram: 'LC',
      badgeClass: 'bg-blue-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['acfc'],
    {
      key: 'acfc',
      label: 'ACFC',
      monogram: 'AC',
      badgeClass: 'bg-zinc-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
  [
    ['dienmaycholon', 'dmcl'],
    {
      key: 'dienmaycholon',
      label: 'Chợ Lớn',
      monogram: 'CL',
      badgeClass: 'bg-blue-700 text-zinc-50',
      isMarketplace: false,
    },
  ],
];

const BRAND_LOOKUP = new Map<string, StoreBrandMeta>();
for (const [aliases, meta] of STORE_BRAND_ENTRIES) {
  for (const alias of aliases) {
    BRAND_LOOKUP.set(alias, meta);
  }
}

function buildFallbackMonogram(label: string): string {
  const ascii = label
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'D');
  const words = ascii
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
  }
  const single = words[0] ?? 'ST';
  return single.slice(0, 2).toUpperCase();
}

export function resolveStoreBrand(platformOrDomain: unknown): StoreBrandMeta {
  const cleaned = sanitizeRawText(platformOrDomain, 80);
  const isUnsafe = UNSAFE_KEYS.has(cleaned.toLowerCase());
  const key = normalizeBrandKey(cleaned);
  if (key) {
    const found = BRAND_LOOKUP.get(key);
    if (found) return found;
  }
  const fallbackLabel = !isUnsafe && cleaned ? cleaned : 'Store';
  return {
    key: key || 'store',
    label: fallbackLabel,
    monogram: buildFallbackMonogram(fallbackLabel),
    badgeClass: 'bg-zinc-700 text-zinc-50',
    isMarketplace: false,
  };
}

export interface OfferMerchantDisplay {
  readonly brand: StoreBrandMeta;
  readonly primaryLabel: string;
  readonly showStoreBadgeOnSecondLine: boolean;
}

const STRICT_ALIAS_OR_DOMAIN_RE = /^(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\/?$/i;

function normalizeDisplayCompare(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('vi');
}

/**
 * Deduplicates a seller/merchant name against the resolved platform store brand
 * label case-insensitively so compact offer rows never repeat identical names
 * on consecutive lines (e.g. "Điện Máy Xanh" then "[DM] Điện Máy Xanh").
 */
export function resolveOfferMerchantDisplay(
  platformOrDomain: unknown,
  merchantName?: unknown
): OfferMerchantDisplay {
  const brand = resolveStoreBrand(platformOrDomain);
  const cleanedMerchant = sanitizeRawText(merchantName, 120);
  const cleanedPlatform = sanitizeRawText(platformOrDomain, 80);

  if (!cleanedMerchant) {
    return {
      brand,
      primaryLabel: brand.label,
      showStoreBadgeOnSecondLine: false,
    };
  }

  const merchantFolded = normalizeDisplayCompare(cleanedMerchant);
  const brandLabelFolded = normalizeDisplayCompare(brand.label);
  const platformFolded = cleanedPlatform
    ? normalizeDisplayCompare(cleanedPlatform)
    : '';
  const merchantBrandKey = STRICT_ALIAS_OR_DOMAIN_RE.test(cleanedMerchant)
    ? normalizeBrandKey(cleanedMerchant)
    : '';
  const matchesKnownAlias =
    merchantBrandKey.length > 0 && BRAND_LOOKUP.get(merchantBrandKey) === brand;

  if (
    merchantFolded === brandLabelFolded ||
    (platformFolded.length > 0 && merchantFolded === platformFolded) ||
    matchesKnownAlias
  ) {
    return {
      brand,
      primaryLabel: brand.label,
      showStoreBadgeOnSecondLine: false,
    };
  }

  return {
    brand,
    primaryLabel: cleanedMerchant,
    showStoreBadgeOnSecondLine: true,
  };
}

export function formatStoreDisplayLabel(
  platformOrDomain: unknown,
  merchantName?: unknown
): StoreDisplayLabel {
  const brand = resolveStoreBrand(platformOrDomain);
  const cleanedMerchant = sanitizeRawText(merchantName, 120);

  if (!brand.isMarketplace) {
    return {
      brand,
      storeLabel: brand.label,
      sellerName: null,
      tooltip: cleanedMerchant || brand.label,
    };
  }

  const merchantNorm = normalizeBrandKey(cleanedMerchant);
  const hasDistinctSeller =
    cleanedMerchant.length > 0 && merchantNorm !== brand.key;

  return {
    brand,
    storeLabel: brand.label,
    sellerName: hasDistinctSeller ? cleanedMerchant : null,
    tooltip: hasDistinctSeller
      ? `${brand.label} - ${cleanedMerchant}`
      : brand.label,
  };
}

/**
 * Builds a platform -> compact store-brand tile lookup map for client offer
 * explorers, skipping empty, non-string, duplicate, and prototype-polluting keys.
 */
export function buildOfferStoreBrandMap(
  offers: readonly { readonly platform?: unknown }[]
): Record<string, StoreBrandTile> {
  const map: Record<string, StoreBrandTile> = {};
  if (!Array.isArray(offers)) return map;
  for (let i = 0; i < offers.length; i += 1) {
    if (!Object.hasOwn(offers, i)) continue;
    const offer = offers[i];
    if (!offer || typeof offer !== 'object') continue;
    const p = Object.hasOwn(offer, 'platform') ? offer.platform : undefined;
    if (
      typeof p !== 'string' ||
      !p ||
      UNSAFE_KEYS.has(p.toLowerCase()) ||
      Object.hasOwn(Object.prototype, p) ||
      Object.hasOwn(map, p)
    ) {
      continue;
    }
    const b = resolveStoreBrand(p);
    map[p] = {
      key: b.key,
      monogram: b.monogram,
      badgeClass: b.badgeClass,
    };
  }
  return map;
}
