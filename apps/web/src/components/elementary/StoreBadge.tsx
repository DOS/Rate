import {
  CONTROL_CHARS_RE,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import {
  formatStoreDisplayLabel,
  resolveStoreBrand,
  type StoreBrandMeta,
} from '@/lib/store-brands';

export type StoreLogoIconSize = '2xs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface StoreLogoIconProps {
  readonly platform: string;
  readonly brand?: StoreBrandMeta;
  readonly size?: StoreLogoIconSize;
  readonly className?: string;
  readonly withBrandAttr?: boolean;
}

// Intentional micro-text exception (DOS/Rate#6922): 2xs/xs/sm render aria-hidden
// 1-2 char decorative brand monograms inside 16px-20px square icon tiles where
// 12px glyphs would overflow (e.g. TG, DM, MM). Paired store labels are >= 12px.
const STORE_LOGO_ICON_SIZE_CLASSES: Readonly<
  Record<StoreLogoIconSize, string>
> = Object.freeze(
  Object.assign(Object.create(null) as Record<StoreLogoIconSize, string>, {
    '2xs': 'h-[16px] w-[16px] rounded-[4px] text-[9px]',
    xs: 'h-[18px] w-[18px] rounded-[5px] text-[9px]',
    sm: 'h-[20px] w-[20px] rounded-[5px] text-[10px]',
    md: 'h-[40px] w-[40px] rounded-[10px] text-[14px]',
    lg: 'h-[56px] w-[56px] rounded-[14px] text-[18px]',
    xl: 'h-[72px] w-[72px] rounded-[16px] text-[24px]',
  })
);

const STORE_LOGO_ICON_SIZE_SET: ReadonlySet<string> = Object.freeze(
  new Set<string>(['2xs', 'xs', 'sm', 'md', 'lg', 'xl'])
);

const EXTRA_UNSAFE_BRAND_KEYS: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    'tostring',
    'valueof',
    'hasownproperty',
    'isprototypeof',
    'propertyisenumerable',
    'tolocalestring',
    '__definegetter__',
    '__definesetter__',
    '__lookupgetter__',
    '__lookupsetter__',
  ])
);

const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const MULTI_SPACE_RE = /\s+/g;

function sanitizeStoreString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 4, 4_096));
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen).trim();
}

function sanitizeStoreBrandKey(raw: unknown): string {
  const cleaned = sanitizeStoreString(raw, 64);
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (UNSAFE_OBJECT_KEYS.has(lower) || EXTRA_UNSAFE_BRAND_KEYS.has(lower)) {
    return '';
  }
  return cleaned;
}

function sanitizeStoreLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const bounded = sliceUtf16Safe(raw, 128);
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return cleaned || undefined;
}

function sanitizeResolvedBrand(brand: StoreBrandMeta): StoreBrandMeta {
  const key = sanitizeStoreBrandKey(brand.key) || 'store';
  const label = sanitizeStoreString(brand.label, 120) || 'Store';
  const monogram = sanitizeStoreString(brand.monogram, 16) || 'ST';
  const badgeClass = sanitizeStoreString(brand.badgeClass, 256);
  return {
    key,
    label,
    monogram,
    badgeClass,
    isMarketplace: brand.isMarketplace === true,
  };
}

export function resolveStoreLogoIconSize(size: unknown): StoreLogoIconSize {
  return typeof size === 'string' && STORE_LOGO_ICON_SIZE_SET.has(size)
    ? (size as StoreLogoIconSize)
    : 'xs';
}

export function resolveStoreBadgeSize(size: unknown): 'xs' | 'sm' {
  return size === 'sm' ? 'sm' : 'xs';
}

function resolveValidatedBrand(
  preResolvedBrand: unknown,
  platform: unknown
): StoreBrandMeta {
  if (isPlainRecord(preResolvedBrand)) {
    const rawKey = readSafeOwnProp(preResolvedBrand, 'key');
    const rawLabel = readSafeOwnProp(preResolvedBrand, 'label');
    const rawMonogram = readSafeOwnProp(preResolvedBrand, 'monogram');
    const rawBadgeClass = readSafeOwnProp(preResolvedBrand, 'badgeClass');
    if (
      typeof rawKey === 'string' &&
      typeof rawLabel === 'string' &&
      typeof rawMonogram === 'string' &&
      typeof rawBadgeClass === 'string'
    ) {
      const key = sanitizeStoreBrandKey(rawKey);
      const label = sanitizeStoreString(rawLabel, 120);
      const monogram = sanitizeStoreString(rawMonogram, 16);
      const badgeClass = sanitizeStoreString(rawBadgeClass, 256);
      if (key && label && monogram) {
        const rawIsMarketplace = readSafeOwnProp(
          preResolvedBrand,
          'isMarketplace'
        );
        return {
          key,
          label,
          monogram,
          badgeClass,
          isMarketplace: rawIsMarketplace === true,
        };
      }
    }
  }
  const safePlatform = typeof platform === 'string' ? platform : '';
  return sanitizeResolvedBrand(resolveStoreBrand(safePlatform));
}

function readPropSafe(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Standalone store brand monogram emblem tile. Uses zero external favicon
 * requests and semantic Tailwind utility tokens from store-brands.ts.
 */
export function StoreLogoIcon(rawProps: StoreLogoIconProps) {
  const rawPlatform = readPropSafe(rawProps, 'platform');
  const rawBrand = readPropSafe(rawProps, 'brand');
  const rawSize = readPropSafe(rawProps, 'size');
  const rawClassName = readPropSafe(rawProps, 'className');
  const rawWithBrandAttr = readPropSafe(rawProps, 'withBrandAttr');

  const brand = resolveValidatedBrand(rawBrand, rawPlatform);
  const resolvedSize = resolveStoreLogoIconSize(rawSize);
  const sizeClass = STORE_LOGO_ICON_SIZE_CLASSES[resolvedSize];
  const safeClassName = sanitizeStoreString(rawClassName, 1_024);
  const emitBrandAttr =
    rawWithBrandAttr === undefined ? true : rawWithBrandAttr === true;

  return (
    <span
      aria-hidden="true"
      data-store-brand={emitBrandAttr ? brand.key : undefined}
      className={[
        'inline-flex shrink-0 items-center justify-center leading-none font-bold tracking-tight select-none',
        sizeClass,
        brand.badgeClass,
        safeClassName,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {brand.monogram}
    </span>
  );
}

export interface StoreBadgeProps {
  readonly platform: string;
  readonly merchantName?: string | null;
  readonly locale?: string;
  readonly size?: 'xs' | 'sm';
  readonly showSeller?: boolean;
  readonly className?: string;
}

/**
 * Compact visual store emblem + deduplicated store label for Deal Radar,
 * Price Spread cards, Product Offers, Merchants, and Live Coupons.
 */
export default function StoreBadge(rawProps: StoreBadgeProps) {
  const rawPlatform = readPropSafe(rawProps, 'platform');
  const rawMerchantName = readPropSafe(rawProps, 'merchantName');
  const rawLocale = readPropSafe(rawProps, 'locale');
  const rawSize = readPropSafe(rawProps, 'size');
  const rawShowSeller = readPropSafe(rawProps, 'showSeller');
  const rawClassName = readPropSafe(rawProps, 'className');

  const safePlatform = typeof rawPlatform === 'string' ? rawPlatform : '';
  const safeMerchantName =
    typeof rawMerchantName === 'string' ? rawMerchantName : null;
  const display = formatStoreDisplayLabel(safePlatform, safeMerchantName);
  const brand = sanitizeResolvedBrand(display.brand);
  const storeLabel = sanitizeStoreString(display.storeLabel, 120) || 'Store';
  const sellerName = display.sellerName
    ? sanitizeStoreString(display.sellerName, 120) || null
    : null;
  const tooltip = sanitizeStoreString(display.tooltip, 240) || storeLabel;

  const resolvedSize = resolveStoreBadgeSize(rawSize);
  const textSizeClass = resolvedSize === 'sm' ? 'text-[13px]' : 'text-[12px]';
  const safeLocale = sanitizeStoreLocale(rawLocale);
  const safeClassName = sanitizeStoreString(rawClassName, 1_024);
  const shouldShowSeller =
    rawShowSeller === undefined ? true : rawShowSeller === true;

  return (
    <span
      data-store-brand={brand.key}
      title={tooltip}
      className={[
        'inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[2px] align-middle md:flex-nowrap',
        textSizeClass,
        safeClassName,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <StoreLogoIcon
        platform={safePlatform}
        brand={brand}
        size={resolvedSize}
        withBrandAttr={false}
      />
      <span
        lang={safeLocale ? contentLang(storeLabel, safeLocale) : undefined}
        className="min-w-0 truncate rate-wrap-phone font-semibold text-fg-primary"
      >
        {storeLabel}
      </span>
      {shouldShowSeller && sellerName && (
        <span
          lang={safeLocale ? contentLang(sellerName, safeLocale) : undefined}
          className="min-w-0 truncate rate-wrap-phone font-normal text-fg-secondary"
        >
          · {sellerName}
        </span>
      )}
    </span>
  );
}
