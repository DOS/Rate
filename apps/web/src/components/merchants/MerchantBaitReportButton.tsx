'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import type { BaitPriceReportDialogLoaderProps } from './BaitPriceReportDialogLoader';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DialogLoaderComponent = ComponentType<BaitPriceReportDialogLoaderProps>;

let cachedDialogLoader: DialogLoaderComponent | null = null;

export interface MerchantBaitReportButtonProps {
  readonly merchantId: string;
  readonly merchantName: string;
  readonly buttonLabel: string;
  readonly locale: string;
}

/**
 * Lightweight client trigger for `/merchants/[id]` `#mer-reviews`. Renders only
 * the button on initial paint (zero dialog JS and zero `baitReport` i18n payload
 * in SSR HTML) and dynamically loads the modal chunk on click or `?report_bait=1`
 * deep-link with graceful retryable error handling (DOS/Rate#3741).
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
  const [DialogLoader, setDialogLoader] =
    useState<DialogLoaderComponent | null>(() => cachedDialogLoader);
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
    setDialogState({ open: false, productId: null, listedPriceVnd: null });
    queueMicrotask(() => {
      triggerButtonRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!dialogState.open || DialogLoader) return;
    let cancelled = false;
    void import('./BaitPriceReportDialogLoader')
      .then((mod) => {
        cachedDialogLoader = mod.default;
        if (!cancelled) {
          setDialogLoader(() => mod.default);
        }
      })
      .catch(() => {
        if (!cancelled) {
          handleClose();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [dialogState.open, DialogLoader, handleClose]);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        aria-busy={dialogState.open && !DialogLoader ? true : undefined}
        onClick={() =>
          setDialogState((prev) =>
            prev.open
              ? prev
              : {
                  open: true,
                  productId: null,
                  listedPriceVnd: null,
                }
          )
        }
        data-testid="merchant-report-bait-btn"
        className={styles.baitBtn}
      >
        {buttonLabel}
      </button>

      {dialogState.open && DialogLoader && (
        <DialogLoader
          locale={locale}
          merchantId={merchantId}
          merchantName={merchantName}
          productId={dialogState.productId}
          listedPriceVnd={dialogState.listedPriceVnd}
          onClose={handleClose}
        />
      )}
    </>
  );
}
