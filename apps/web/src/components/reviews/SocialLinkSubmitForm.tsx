'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'next-intl';

export default function SocialLinkSubmitForm({
  masterProductId,
}: {
  masterProductId: string;
}) {
  const t = useTranslations('socialSignals');
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/rate/products/${encodeURIComponent(masterProductId)}/social-link`,
        {
          method: 'POST',
          credentials: 'include',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: trimmed }),
        }
      );
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        code?: string;
      } | null;

      if (res.status === 401) {
        setFeedback({ kind: 'auth', message: t('submitAuthRequired') });
        return;
      }
      if (res.status === 409 && payload?.code === 'DUPLICATE_LINK') {
        setFeedback({ kind: 'error', message: t('submitDuplicate') });
        return;
      }
      if (res.status === 429) {
        setFeedback({ kind: 'error', message: t('submitRateLimited') });
        return;
      }
      if (!res.ok || !payload?.ok) {
        setFeedback({ kind: 'error', message: t('submitInvalidUrl') });
        return;
      }
      setUrl('');
      setFeedback({ kind: 'success', message: t('submitSuccess') });
    } catch {
      setFeedback({ kind: 'error', message: t('submitNetworkError') });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-[10px]">
      {!open ? (
        <button
          type="button"
          data-testid="social-link-submit-toggle"
          onClick={() => setOpen(true)}
          className="inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[6px] text-[12px] font-medium text-fg-secondary transition-colors hover:border-accent-primary hover:text-fg-primary"
        >
          {t('submitTrigger')}
        </button>
      ) : (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          data-testid="social-link-submit-form"
          className="rounded-[10px] border-[1px] border-solid border-border-default bg-bg-base p-[12px]"
        >
          <label
            htmlFor={`social-link-input-${masterProductId}`}
            className="mb-[6px] block text-[12px] font-medium text-fg-secondary"
          >
            {t('submitLabel')}
          </label>
          <div className="flex flex-wrap items-center gap-[8px]">
            <input
              id={`social-link-input-${masterProductId}`}
              type="url"
              required
              maxLength={1000}
              placeholder={t('submitPlaceholder')}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="min-w-[220px] flex-1 rounded-[8px] border-[1px] border-solid border-border-default bg-bg-card px-[10px] py-[7px] text-[13px] text-fg-primary"
            />
            <button
              type="submit"
              disabled={submitting}
              data-testid="social-link-submit-btn"
              className="cursor-pointer rounded-[8px] border-0 bg-accent-primary px-[12px] py-[7px] text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? t('submitting') : t('submitAction')}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => setOpen(false)}
              className="cursor-pointer rounded-[8px] border-[1px] border-solid border-border-default bg-transparent px-[10px] py-[7px] text-[12px] text-fg-secondary hover:text-fg-primary"
            >
              {t('cancel')}
            </button>
          </div>
          <p className="mt-[6px]! mb-0! text-[11px]! text-fg-muted!">
            {t('submitHint')}
          </p>
          {feedback && (
            <div
              role="status"
              data-testid="social-link-feedback"
              className={
                feedback.kind === 'success'
                  ? 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-ok-fg/40 bg-status-ok-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
                  : 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-danger-fg/40 bg-status-danger-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
              }
            >
              <span>{feedback.message}</span>
              {feedback.kind === 'auth' && (
                <span className="ml-[8px]">
                  <Link
                    href={`/login?callbackUrl=${encodeURIComponent(
                      typeof window !== 'undefined'
                        ? `${window.location.pathname}${window.location.search}`
                        : '/'
                    )}`}
                    className="font-semibold text-accent-primary underline"
                  >
                    {t('signInCta')}
                  </Link>
                </span>
              )}
            </div>
          )}
        </form>
      )}
    </div>
  );
}
