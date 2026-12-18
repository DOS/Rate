'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import type { ReviewReportReason } from '@/lib/rate-domain';
import { REVIEW_REPORT_OPTION_COPY } from '@/lib/review-display';
import { cn } from '@/lib/utils';
import styles from './ReviewReportDialog.module.css';

export interface ReportReasonDialogProps {
  dialogId: string;
  reviewId: string;
  onClose: (restoreFocus: boolean) => void;
  onSubmit: (reviewId: string, reason: ReviewReportReason) => void;
}

export function ReportReasonDialog({
  dialogId,
  reviewId,
  onClose,
  onSubmit,
}: ReportReasonDialogProps) {
  const t = useTranslations('reviews');
  const titleId = `${dialogId}-title`;
  const descId = `${dialogId}-desc`;
  const radioName = `${dialogId}-reason`;
  const [selectedReason, setSelectedReason] =
    useState<ReviewReportReason>('spam');
  const firstRadioRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    firstRadioRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(true);
      }}
      id={dialogId}
      aria-labelledby={titleId}
      aria-describedby={descId}
      className={cn(
        'rate-report-dialog w-full overflow-y-auto rounded-[16px] border-[1px] border-solid border-border-strong p-[20px]',
        styles.dialog
      )}
      data-testid="review-report-dialog"
    >
      <div className="mb-[8px] flex items-center justify-between gap-[8px]">
        <h3
          id={titleId}
          className="mb-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!"
        >
          {t('reportDialogTitle')}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="min-h-11 min-w-11 shrink-0"
          aria-label={t('closeAlertAria')}
          onClick={() => onClose(true)}
        >
          <ProductUiIcon name="x" aria-hidden="true" size={20} />
        </Button>
      </div>
      <p
        id={descId}
        className="rate-report-dialog-desc mb-[12px]! text-[13px]! text-fg-secondary!"
      >
        {t('reportDialogDesc')}
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(reviewId, selectedReason);
        }}
      >
        <fieldset className="m-[0px] border-[0px] p-[0px]">
          <legend className="sr-only">{t('reportReasonsLegend')}</legend>
          <div className="mb-[12px] flex flex-col gap-[8px]">
            {REVIEW_REPORT_OPTION_COPY.map((opt, idx) => {
              const inputId = `${dialogId}-opt-${opt.reason}`;
              const optDescId = `${inputId}-desc`;
              const isSelected = selectedReason === opt.reason;
              return (
                <div
                  key={opt.reason}
                  className={cn(
                    'rate-report-option relative flex min-h-11 cursor-pointer items-start gap-[10px] rounded-[10px]',
                    styles.option,
                    isSelected && 'is-selected',
                    isSelected && styles.optionSelected
                  )}
                >
                  <input
                    ref={idx === 0 ? firstRadioRef : undefined}
                    id={inputId}
                    type="radio"
                    name={radioName}
                    value={opt.reason}
                    checked={isSelected}
                    onChange={() => setSelectedReason(opt.reason)}
                    aria-describedby={optDescId}
                    className="relative z-2 mt-[3px] h-[16px] w-[16px] shrink-0 accent-[var(--rate-brand)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  />
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor={inputId}
                      className="block cursor-pointer text-[13px] font-semibold text-fg-primary after:absolute after:inset-0 after:z-1 after:content-['']"
                    >
                      {t(opt.labelKey)}
                    </label>
                    <span
                      id={optDescId}
                      className="rate-report-option-desc block text-[13px] text-fg-secondary"
                    >
                      {t(opt.descKey)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </fieldset>

        <div className="flex flex-wrap justify-end gap-[8px]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={() => onClose(true)}
          >
            {t('reportCancelBtn')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            className="min-h-11 sm:min-h-9"
            data-testid="review-report-submit-btn"
          >
            {t('reportSubmitBtn')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
