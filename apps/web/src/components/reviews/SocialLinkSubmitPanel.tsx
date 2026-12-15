'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

export type SocialLinkFeedbackKey =
  | 'submitSuccess'
  | 'submitAuthRequired'
  | 'submitAccountAnonymous'
  | 'submitAccountUnconfirmed'
  | 'submitAccountTooNew'
  | 'submitAccountIneligible'
  | 'submitDuplicate'
  | 'submitRateLimited'
  | 'submitInvalidUrl'
  | 'submitNetworkError';

export interface SocialLinkSubmitOutcome {
  readonly kind: 'success' | 'error' | 'auth';
  readonly messageKey: SocialLinkFeedbackKey;
}

export interface SocialLinkSubmitPayload {
  readonly ok?: boolean;
  readonly code?: string;
}

export interface SocialLinkResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: { cancel?: () => unknown } | null;
  json: () => Promise<unknown>;
}

function isJsonContentType(res: SocialLinkResponseLike): boolean {
  let raw: string | null | undefined;
  try {
    raw = res.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (typeof raw !== 'string') return false;
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || mime.endsWith('+json');
}

function parseSubmitPayload(raw: unknown): SocialLinkSubmitPayload | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const ok =
    Object.hasOwn(record, 'ok') && typeof record.ok === 'boolean'
      ? record.ok
      : undefined;
  const code =
    Object.hasOwn(record, 'code') && typeof record.code === 'string'
      ? record.code.trim()
      : undefined;
  return { ok, code };
}

export function mapSocialLinkSubmitResult(
  status: number,
  ok: boolean,
  payload: SocialLinkSubmitPayload | null
): SocialLinkSubmitOutcome {
  if (status === 401) {
    return { kind: 'auth', messageKey: 'submitAuthRequired' };
  }
  if (status === 403) {
    if (payload?.code === 'ACCOUNT_ANONYMOUS') {
      return { kind: 'auth', messageKey: 'submitAccountAnonymous' };
    }
    if (payload?.code === 'ACCOUNT_UNCONFIRMED') {
      return { kind: 'error', messageKey: 'submitAccountUnconfirmed' };
    }
    if (payload?.code === 'ACCOUNT_TOO_NEW') {
      return { kind: 'error', messageKey: 'submitAccountTooNew' };
    }
    if (payload?.code === 'ACCOUNT_INELIGIBLE') {
      return { kind: 'error', messageKey: 'submitAccountIneligible' };
    }
    return { kind: 'error', messageKey: 'submitNetworkError' };
  }
  if (status === 409 && payload?.code === 'DUPLICATE_LINK') {
    return { kind: 'error', messageKey: 'submitDuplicate' };
  }
  if (status === 429) {
    return { kind: 'error', messageKey: 'submitRateLimited' };
  }
  if (status === 400) {
    return { kind: 'error', messageKey: 'submitInvalidUrl' };
  }
  if (!ok || !payload?.ok) {
    if (status >= 500 || !payload) {
      return { kind: 'error', messageKey: 'submitNetworkError' };
    }
    return { kind: 'error', messageKey: 'submitInvalidUrl' };
  }
  return { kind: 'success', messageKey: 'submitSuccess' };
}

export async function resolveSocialLinkSubmitResponse(
  res: SocialLinkResponseLike
): Promise<SocialLinkSubmitOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', messageKey: 'submitAuthRequired' };
  }
  if (res.status === 429) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'submitRateLimited' };
  }
  if (!isJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return mapSocialLinkSubmitResult(res.status, res.ok, null);
  }
  let raw: unknown = null;
  try {
    raw = await res.json();
  } catch {
    cancelUnreadResponseBody(res);
    raw = null;
  }
  return mapSocialLinkSubmitResult(res.status, res.ok, parseSubmitPayload(raw));
}

export default function SocialLinkSubmitPanel({
  masterProductId,
  onClose,
}: {
  masterProductId: string;
  onClose: () => void;
}) {
  const t = useTranslations('socialSignals');
  const [url, setUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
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
      const outcome = await resolveSocialLinkSubmitResponse(res);
      if (outcome.kind === 'success') {
        setUrl('');
      }
      setFeedback({
        kind: outcome.kind,
        message: t(outcome.messageKey),
      });
    } catch {
      setFeedback({ kind: 'error', message: t('submitNetworkError') });
    } finally {
      setSubmitting(false);
    }
  };

  return (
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
          onClick={onClose}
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
              <IntentLink
                href={`/login?callbackUrl=${encodeURIComponent(
                  typeof window !== 'undefined'
                    ? `${window.location.pathname}${window.location.search}`
                    : '/'
                )}`}
                className="font-semibold text-brand underline"
              >
                {t('signInCta')}
              </IntentLink>
            </span>
          )}
        </div>
      )}
    </form>
  );
}
