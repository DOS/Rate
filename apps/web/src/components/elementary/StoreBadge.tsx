import ContentText from '@/components/elementary/ContentText';
import { formatStoreDisplayLabel } from '@/lib/store-brands';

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
 * Price Spread cards, and Live Coupons. Uses zero external favicon requests.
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
  const iconSizeClass =
    size === 'sm'
      ? 'h-[20px] w-[20px] text-[10px]'
      : 'h-[18px] w-[18px] text-[9px]';
  const textSizeClass = size === 'sm' ? 'text-[13px]' : 'text-[12px]';

  return (
    <span
      data-store-brand={display.brand.key}
      title={display.tooltip}
      className={[
        'inline-flex max-w-full min-w-0 items-center gap-[6px] align-middle',
        textSizeClass,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span
        aria-hidden="true"
        className={[
          'inline-flex shrink-0 items-center justify-center rounded-[5px] leading-none font-bold tracking-tight select-none',
          iconSizeClass,
          display.brand.badgeClass,
        ].join(' ')}
      >
        {display.brand.monogram}
      </span>
      <span className="min-w-0 truncate font-semibold text-fg-primary">
        {display.storeLabel}
      </span>
      {showSeller && display.sellerName && (
        <span className="min-w-0 truncate font-normal text-fg-secondary">
          ·{' '}
          {locale ? (
            <ContentText text={display.sellerName} locale={locale} />
          ) : (
            display.sellerName
          )}
        </span>
      )}
    </span>
  );
}
