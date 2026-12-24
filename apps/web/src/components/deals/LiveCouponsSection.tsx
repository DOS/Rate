'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { safeExternalHttpUrl } from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import type { LiveCouponItem } from '@/lib/live-coupons';
import styles from './LiveCouponsSection.module.css';

export interface LiveCouponsSectionProps {
  readonly coupons: readonly LiveCouponItem[];
  readonly initialCopiedId?: string | null;
  readonly onStatusMessageChange?: (message: string) => void;
}

const INITIAL_VISIBLE_COUPONS = 6;
const EXPANDED_VISIBLE_COUPONS = 18;

export default function LiveCouponsSection({
  coupons,
  initialCopiedId = null,
  onStatusMessageChange,
}: LiveCouponsSectionProps) {
  const locale = useLocale();
  const t = useTranslations('deals');
  const [selectedDomain, setSelectedDomain] = useState<string>('all');
  const [expanded, setExpanded] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(
    () => initialCopiedId ?? null
  );
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!initialCopiedId) return;
    setCopiedId(initialCopiedId);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedId((prev) => (prev === initialCopiedId ? null : prev));
      copyTimerRef.current = null;
    }, 2_000);
  }, [initialCopiedId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const storeOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const coupon of coupons) {
      if (!seen.has(coupon.domain)) {
        seen.set(coupon.domain, coupon.storeName);
      }
    }
    return Array.from(seen.entries()).map(([domain, storeName]) => ({
      domain,
      storeName,
    }));
  }, [coupons]);

  const filteredCoupons = useMemo(() => {
    const filtered =
      selectedDomain === 'all'
        ? coupons
        : coupons.filter((c) => c.domain === selectedDomain);
    return filtered.slice(0, EXPANDED_VISIBLE_COUPONS);
  }, [coupons, selectedDomain]);

  const visibleCoupons = useMemo(
    () =>
      expanded
        ? filteredCoupons
        : filteredCoupons.slice(0, INITIAL_VISIBLE_COUPONS),
    [expanded, filteredCoupons]
  );
  const remainingCoupons = Math.max(
    0,
    filteredCoupons.length - visibleCoupons.length
  );
  const copiedCoupon = useMemo(
    () => (copiedId ? (coupons.find((c) => c.id === copiedId) ?? null) : null),
    [copiedId, coupons]
  );
  const statusAnnouncement = copiedCoupon
    ? t('couponsCopiedAnnouncement', {
        code: copiedCoupon.code,
        store: copiedCoupon.storeName,
      })
    : '';

  useEffect(() => {
    onStatusMessageChange?.(statusAnnouncement);
  }, [onStatusMessageChange, statusAnnouncement]);

  if (coupons.length === 0) return null;

  const handleCopy = async (coupon: LiveCouponItem) => {
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.clipboard?.writeText !== 'function'
    ) {
      return;
    }
    try {
      await navigator.clipboard.writeText(coupon.code);
      setCopiedId(coupon.id);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((prev) => (prev === coupon.id ? null : prev));
        copyTimerRef.current = null;
      }, 2_000);
    } catch {
      setCopiedId(null);
    }
  };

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
              variant={selectedDomain === 'all' ? 'primary' : 'outline'}
              aria-pressed={selectedDomain === 'all'}
              className="min-h-[44px] sm:min-h-9"
              data-coupon-store="all"
              onClick={() => {
                setSelectedDomain('all');
                setExpanded(false);
              }}
            >
              {t('couponsAllStores')}
            </Button>
            {storeOptions.map((store) => (
              <Button
                key={store.domain}
                type="button"
                size="sm"
                variant={
                  selectedDomain === store.domain ? 'primary' : 'outline'
                }
                aria-pressed={selectedDomain === store.domain}
                className="min-h-[44px] gap-[6px] sm:min-h-9"
                data-coupon-store={store.domain}
                onClick={() => {
                  setSelectedDomain(store.domain);
                  setExpanded(false);
                }}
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
          const isCopied = copiedId === coupon.id;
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
                    aria-label={
                      isCopied
                        ? t('couponsCopiedAnnouncement', {
                            code: coupon.code,
                            store: coupon.storeName,
                          })
                        : t('couponsCopyAria', {
                            code: coupon.code,
                            store: coupon.storeName,
                          })
                    }
                    data-coupon-copy-id={coupon.id}
                    onClick={() => void handleCopy(coupon)}
                  >
                    {isCopied ? t('couponsCopiedBtn') : t('couponsCopyBtn')}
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

      {(remainingCoupons > 0 || expanded) && (
        <div className="mt-[16px] text-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            data-coupon-show-more="true"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('couponsShowLess')
              : t('couponsShowMore', { count: remainingCoupons })}
          </Button>
        </div>
      )}

      {!onStatusMessageChange && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
          data-testid="live-coupons-status"
        >
          {statusAnnouncement}
        </div>
      )}
    </Card>
  );
}
