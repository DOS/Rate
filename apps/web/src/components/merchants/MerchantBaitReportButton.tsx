'use client';

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LazyBaitPriceReportDialog = lazy(
  () => import('./BaitPriceReportDialogLoader')
);

export interface MerchantBaitReportButtonProps {
  readonly merchantId: string;
  readonly merchantName: string;
  readonly buttonLabel: string;
  readonly locale: string;
}

/**
 * Lightweight client trigger for `/merchants/[id]` `#mer-reviews`. Renders only
 * the button on initial paint (zero dialog JS and zero `baitReport` i18n payload
 * in SSR HTML) and lazy-loads the modal on click or `?report_bait=1` deep-link
 * (DOS/Rate#3741).
 */
export default function MerchantBaitReportButton({
  merchantId,
  merchantName,
  buttonLabel,
  locale,
}: MerchantBaitReportButtonProps) {
  const [dialogState, setDialogState] = useState<{
    open: boolean;
    productId: string | null;
    listedPriceVnd: number | null;
  }>({ open: false, productId: null, listedPriceVnd: null });
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('report_bait') !== '1') return;
    const rawProduct = params.get('product')?.trim() || '';
    const productId = UUID_REGEX.test(rawProduct) ? rawProduct : null;
    const rawPrice = params.get('price')?.trim() || '';
    const parsedPrice = /^\d{1,11}$/.test(rawPrice)
      ? Number.parseInt(rawPrice, 10)
      : null;
    setDialogState({
      open: true,
      productId,
      listedPriceVnd:
        parsedPrice && parsedPrice > 0 && parsedPrice <= 10_000_000_000
          ? parsedPrice
          : null,
    });
  }, []);

  const handleClose = useCallback(() => {
    setDialogState((prev) => ({ ...prev, open: false }));
    queueMicrotask(() => {
      triggerButtonRef.current?.focus();
    });
  }, []);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        onClick={() =>
          setDialogState((prev) => ({
            ...prev,
            open: true,
          }))
        }
        data-testid="merchant-report-bait-btn"
        className="inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg px-[10px] py-[6px] text-[12px] font-semibold text-status-warn-fg transition-colors hover:border-status-warn-fg"
      >
        {buttonLabel}
      </button>

      {dialogState.open && (
        <Suspense fallback={null}>
          <LazyBaitPriceReportDialog
            locale={locale}
            merchantId={merchantId}
            merchantName={merchantName}
            productId={dialogState.productId}
            listedPriceVnd={dialogState.listedPriceVnd}
            onClose={handleClose}
          />
        </Suspense>
      )}
    </>
  );
}
