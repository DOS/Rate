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

const STORE_LOGO_ICON_SIZE_CLASSES: Record<StoreLogoIconSize, string> = {
  '2xs': 'h-[16px] w-[16px] rounded-[4px] text-[9px]',
  xs: 'h-[18px] w-[18px] rounded-[5px] text-[9px]',
  sm: 'h-[20px] w-[20px] rounded-[5px] text-[10px]',
  md: 'h-[40px] w-[40px] rounded-[10px] text-[14px]',
  lg: 'h-[56px] w-[56px] rounded-[14px] text-[18px]',
  xl: 'h-[72px] w-[72px] rounded-[16px] text-[24px]',
};

/**
 * Standalone store brand monogram emblem tile. Uses zero external favicon
 * requests and semantic Tailwind utility tokens from store-brands.ts.
 */
export function StoreLogoIcon({
  platform,
  brand: preResolvedBrand,
  size = 'xs',
  className = '',
  withBrandAttr = true,
}: StoreLogoIconProps) {
  const brand = preResolvedBrand ?? resolveStoreBrand(platform);
  const sizeClass =
    STORE_LOGO_ICON_SIZE_CLASSES[size] ?? STORE_LOGO_ICON_SIZE_CLASSES.xs;

  return (
    <span
      aria-hidden="true"
      data-store-brand={withBrandAttr ? brand.key : undefined}
      className={[
        'inline-flex shrink-0 items-center justify-center leading-none font-bold tracking-tight select-none',
        sizeClass,
        brand.badgeClass,
        className,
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
export default function StoreBadge({
  platform,
  merchantName,
  locale,
  size = 'xs',
  showSeller = true,
  className = '',
}: StoreBadgeProps) {
  const display = formatStoreDisplayLabel(platform, merchantName);
  const textSizeClass = size === 'sm' ? 'text-[13px]' : 'text-[12px]';

  return (
    <span
      data-store-brand={display.brand.key}
      title={display.tooltip}
      className={[
        'inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[2px] align-middle md:flex-nowrap',
        textSizeClass,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <StoreLogoIcon
        platform={platform}
        brand={display.brand}
        size={size}
        withBrandAttr={false}
      />
      <span
        lang={locale ? contentLang(display.storeLabel, locale) : undefined}
        className="min-w-0 truncate rate-wrap-phone font-semibold text-fg-primary"
      >
        {display.storeLabel}
      </span>
      {showSeller && display.sellerName && (
        <span
          lang={locale ? contentLang(display.sellerName, locale) : undefined}
          className="min-w-0 truncate rate-wrap-phone font-normal text-fg-secondary"
        >
          · {display.sellerName}
        </span>
      )}
    </span>
  );
}
