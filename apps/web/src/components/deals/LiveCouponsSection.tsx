'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import StoreBadge from '@/components/elementary/StoreBadge';
import { resolveStoreBrand } from '@/lib/store-brands';
import type { LiveCouponItem } from '@/lib/live-coupons';

interface LiveCouponsSectionProps {
  coupons: readonly LiveCouponItem[];
}

const INITIAL_VISIBLE_COUPONS = 6;
const EXPANDED_VISIBLE_COUPONS = 18;

export default function LiveCouponsSection({
  coupons,
}: LiveCouponsSectionProps) {
  const t = useTranslations('deals');
  const [selectedDomain, setSelectedDomain] = useState<string>('all');
  const [expanded, setExpanded] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  return (
    <Card
      id="live-coupons"
      className="mt-[24px] scroll-mt-[24px] p-[20px] sm:p-[24px]"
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
          <div className="flex flex-wrap gap-[8px]">
            <Button
              type="button"
              size="sm"
              variant={selectedDomain === 'all' ? 'primary' : 'outline'}
              className="min-h-[44px] sm:min-h-9"
              onClick={() => {
                setSelectedDomain('all');
                setExpanded(false);
              }}
            >
              {t('couponsAllStores')}
            </Button>
            {storeOptions.map((store) => {
              const brand = resolveStoreBrand(store.domain);
              return (
                <Button
                  key={store.domain}
                  type="button"
                  size="sm"
                  variant={
                    selectedDomain === store.domain ? 'primary' : 'outline'
                  }
                  className="min-h-[44px] gap-[6px] sm:min-h-9"
                  onClick={() => {
                    setSelectedDomain(store.domain);
                    setExpanded(false);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className={[
                      'inline-flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-[4px] text-[9px] leading-none font-bold',
                      brand.badgeClass,
                    ].join(' ')}
                  >
                    {brand.monogram}
                  </span>
                  <span>{store.storeName}</span>
                </Button>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3">
        {visibleCoupons.map((coupon) => {
          const isCopied = copiedId === coupon.id;
          return (
            <div
              key={coupon.id}
              className="flex flex-col justify-between gap-[12px] rounded-[12px] border border-border-subtle bg-elevated p-[16px]"
            >
              <div className="flex flex-col gap-[8px]">
                <div className="flex items-center justify-between gap-[8px]">
                  <StoreBadge
                    platform={coupon.domain}
                    merchantName={coupon.storeName}
                    size="sm"
                    showSeller={false}
                  />
                  {coupon.expiresDateLabel && (
                    <span className="text-[12px] text-fg-muted">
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
                    onClick={() => void handleCopy(coupon)}
                  >
                    {isCopied ? t('couponsCopiedBtn') : t('couponsCopyBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <a
                      href={coupon.outboundUrl}
                      target="_blank"
                      rel="noopener noreferrer sponsored"
                    >
                      {t('couponsApplyBtn')}
                    </a>
                  </Button>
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
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('couponsShowLess')
              : t('couponsShowMore', { count: remainingCoupons })}
          </Button>
        </div>
      )}
    </Card>
  );
}
