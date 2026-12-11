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
          className="inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-elevated px-[10px] py-[6px] text-[12px] font-medium text-fg-primary transition-colors hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        >
          {t('submitTrigger')}
        </button>
      ) : (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          data-testid="social-link-submit-form"
          className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-canvas p-[12px]"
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
              className="min-w-[220px] flex-1 rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] py-[7px] text-[13px] text-fg-primary"
            />
            <button
              type="submit"
              disabled={submitting}
              data-testid="social-link-submit-btn"
              className="cursor-pointer rounded-[8px] border-0 bg-brand px-[12px] py-[7px] text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-50"
            >
              {submitting ? t('submitting') : t('submitAction')}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => setOpen(false)}
              className="cursor-pointer rounded-[8px] border-[1px] border-solid border-border-strong bg-transparent px-[10px] py-[7px] text-[12px] text-fg-primary hover:bg-elevated"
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
                  ? 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-good-fg/40 bg-status-good-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
                  : 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-bad-fg/40 bg-status-bad-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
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
                    className="font-semibold text-brand underline"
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
