import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { safeExternalHttpUrl } from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import type { LiveCouponItem } from '@/lib/live-coupons';
import styles from './LiveCouponsSection.module.css';

export interface LiveCouponsSsrFacadeProps {
  readonly coupons: readonly LiveCouponItem[];
}

const INITIAL_VISIBLE_COUPONS = 6;
const EXPANDED_VISIBLE_COUPONS = 18;

/**
 * Pure Server Component SSR facade for `#live-coupons` on `/deals`
 * (DOS/Rate#4097). Renders identical initial DOM (6 visible cards, store
 * filter buttons, Show More button, safe external Apply links, and high-contrast
 * expiry labels) with 0.000 CLS while keeping `LiveCouponsSection`,
 * `StoreBadge`, and `store-brands` out of initial client JS.
 */
export default function LiveCouponsSsrFacade({
  coupons,
}: LiveCouponsSsrFacadeProps) {
  const locale = useLocale();
  const t = useTranslations('deals');

  if (coupons.length === 0) return null;

  const seenStores = new Map<string, string>();
  for (const coupon of coupons) {
    if (!seenStores.has(coupon.domain)) {
      seenStores.set(coupon.domain, coupon.storeName);
    }
  }
  const storeOptions = Array.from(seenStores.entries()).map(
    ([domain, storeName]) => ({
      domain,
      storeName,
    })
  );

  const filteredCoupons = coupons.slice(0, EXPANDED_VISIBLE_COUPONS);
  const visibleCoupons = filteredCoupons.slice(0, INITIAL_VISIBLE_COUPONS);
  const remainingCoupons = Math.max(
    0,
    filteredCoupons.length - visibleCoupons.length
  );

  const sectionClassName = [
    styles.section,
    'mt-[24px] scroll-mt-[24px] p-[20px] sm:p-[24px]',
  ]
    .filter(Boolean)
    .join(' ');
  const gridClassName = [
    styles.grid,
    'grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3',
  ]
    .filter(Boolean)
    .join(' ');
  const cardClassName = [
    styles.card,
    'flex flex-col justify-between gap-[12px] rounded-[12px] border border-border-subtle bg-elevated p-[16px]',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Card
      id="live-coupons"
      className={sectionClassName}
      data-testid="live-coupons-section"
      data-coupons-facade="true"
    >
      <div className="mb-[16px] flex flex-wrap items-end justify-between gap-[12px]">
        <div>
          <div className="rate-eyebrow mb-[6px]">{t('couponsEyebrow')}</div>
          <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
            {t('couponsTitle', { count: coupons.length })}
          </h2>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('couponsSubtitle')}
          </p>
        </div>

        {storeOptions.length > 1 && (
          <div
            className="flex flex-wrap gap-[8px]"
            role="group"
            aria-label={t('couponsStoreFilterAria')}
          >
            <Button
              type="button"
              size="sm"
              variant="primary"
              aria-pressed={true}
              className="min-h-[44px] sm:min-h-9"
              data-coupon-store="all"
            >
              {t('couponsAllStores')}
            </Button>
            {storeOptions.map((store) => (
              <Button
                key={store.domain}
                type="button"
                size="sm"
                variant="outline"
                aria-pressed={false}
                className="min-h-[44px] gap-[6px] sm:min-h-9"
                data-coupon-store={store.domain}
              >
                <StoreLogoIcon platform={store.domain} size="2xs" />
                <span lang={contentLang(store.storeName, locale)}>
                  {store.storeName}
                </span>
              </Button>
            ))}
          </div>
        )}
      </div>

      <div className={gridClassName}>
        {visibleCoupons.map((coupon) => {
          const safeOutboundUrl = safeExternalHttpUrl(
            coupon.outboundUrl,
            2_048
          );
          return (
            <div
              key={coupon.id}
              className={cardClassName}
              data-coupon-card={coupon.id}
            >
              <div className="flex flex-col gap-[8px]">
                <div className="flex items-center justify-between gap-[8px]">
                  <StoreBadge
                    platform={coupon.domain}
                    merchantName={coupon.storeName}
                    locale={locale}
                    size="sm"
                    showSeller={false}
                  />
                  {coupon.expiresDateLabel && (
                    <span className="text-[12px] text-fg-secondary">
                      {t('couponsExpiresLabel', {
                        date: coupon.expiresDateLabel,
                      })}
                    </span>
                  )}
                </div>

                <p className="mt-[0px]! mb-[0px]! line-clamp-2 text-[13px] leading-[1.45] text-fg-primary">
                  {coupon.description}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-[8px] border-t border-border-subtle pt-[10px]">
                <code className="rounded-[6px] border border-dashed border-border-subtle bg-surface px-[8px] py-[4px] font-mono text-[13px] font-semibold tracking-wide text-fg-primary">
                  {coupon.code}
                </code>

                <div className="flex items-center gap-[6px]">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-[44px] sm:min-h-9"
                    aria-label={t('couponsCopyAria', {
                      code: coupon.code,
                      store: coupon.storeName,
                    })}
                    data-coupon-copy-id={coupon.id}
                    data-coupons-facade-copied-label={t(
                      'couponsCopiedAnnouncement',
                      {
                        code: coupon.code,
                        store: coupon.storeName,
                      }
                    )}
                  >
                    {t('couponsCopyBtn')}
                  </Button>
                  {safeOutboundUrl ? (
                    <Button
                      size="sm"
                      variant="primary"
                      className="min-h-[44px] sm:min-h-9"
                      asChild
                    >
                      <a
                        href={safeOutboundUrl}
                        target="_blank"
                        rel="noopener noreferrer nofollow sponsored"
                        aria-label={t('couponsApplyAria', {
                          code: coupon.code,
                          store: coupon.storeName,
                        })}
                      >
                        {t('couponsApplyBtn')}
                      </a>
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {remainingCoupons > 0 && (
        <div className="mt-[16px] text-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            data-coupon-show-more="true"
          >
            {t('couponsShowMore', { count: remainingCoupons })}
          </Button>
        </div>
      )}
    </Card>
  );
}
