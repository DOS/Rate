'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate } from '@/lib/locale-format';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { cn } from '@/lib/utils';
import { isPlainRecord } from '@/lib/client-guards';

export type OnboardingEmailStatus =
  'sent' | 'pending' | 'sending' | 'failed' | 'unknown' | 'skipped';

export interface OnboardingEmailSummary {
  readonly status: OnboardingEmailStatus;
  readonly locale: string | null;
  readonly sentAt: string | null;
  readonly updatedAt: string | null;
}

export interface EmailPreferencesData {
  readonly schemaReady: boolean;
  readonly marketingOptIn: boolean | null;
  readonly marketingUnsubscribedAt: string | null;
  readonly updatedAt: string | null;
  readonly onboardingEmail: OnboardingEmailSummary | null;
  readonly activePriceAlerts: number | null;
}

export type EmailPreferencesViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly data: EmailPreferencesData };

export type EmailPreferencesFeedback =
  | {
      readonly tone: 'success';
      readonly key: 'saveSuccessOn' | 'saveSuccessOff';
    }
  | {
      readonly tone: 'warning';
      readonly key: 'saveRateLimited' | 'saveRolloutUnavailable';
    }
  | { readonly tone: 'error'; readonly key: 'saveGenericError' };

export interface EmailPreferencesCardProps {
  readonly initialState?: EmailPreferencesViewState;
}

const PREFERENCES_API_PATH = '/api/v1/rate/email/preferences';
const MAX_ACTIVE_PRICE_ALERTS = 100_000;
const MAX_ISO_TIMESTAMP_LEN = 64;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_ONBOARDING_STATUSES: ReadonlySet<string> = new Set([
  'sent',
  'pending',
  'sending',
  'failed',
  'unknown',
  'skipped',
]);

const VALID_LOCALE_RE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

function readOwnProp(source: unknown, key: string): unknown {
  if (!isPlainRecord(source) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(source, key) ? source[key] : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnPropSafe(source: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(source, key);
  } catch {
    return false;
  }
}

/**
 * Validates that a `2xx` `GET /api/v1/rate/email/preferences` envelope
 * explicitly confirms `{ ok: true }` on a plain own-property record.
 */
export function isValidEmailPreferencesOkEnvelope(
  raw: unknown
): raw is Record<string, unknown> {
  if (!isPlainRecord(raw)) return false;
  return readOwnProp(raw, 'ok') === true;
}

/**
 * Validates that a `2xx` `PATCH /api/v1/rate/email/preferences` envelope
 * explicitly confirms `{ ok: true }` and a persisted boolean `marketingOptIn`
 * (either inside `preferences.marketingOptIn` or top-level `marketingOptIn`)
 * before merging into UI state.
 */
export function isValidEmailPreferencesPatchEnvelope(
  raw: unknown
): raw is Record<string, unknown> {
  if (!isPlainRecord(raw)) return false;
  if (readOwnProp(raw, 'ok') !== true) return false;

  if (hasOwnPropSafe(raw, 'schemaReady')) {
    if (typeof readOwnProp(raw, 'schemaReady') !== 'boolean') return false;
  }

  if (hasOwnPropSafe(raw, 'preferences')) {
    const rawPrefs = readOwnProp(raw, 'preferences');
    if (!isPlainRecord(rawPrefs)) return false;
    return typeof readOwnProp(rawPrefs, 'marketingOptIn') === 'boolean';
  }

  return typeof readOwnProp(raw, 'marketingOptIn') === 'boolean';
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ISO_TIMESTAMP_LEN) return null;
  if (/[\p{Cc}]/u.test(trimmed)) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return trimmed;
}

function sanitizeLocaleTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16 || !VALID_LOCALE_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeAlertCount(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    Object.is(value, -0) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    return null;
  }
  return Math.min(MAX_ACTIVE_PRICE_ALERTS, value);
}

function parseOnboardingEmailSummary(
  raw: unknown
): OnboardingEmailSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawStatus = readOwnProp(raw, 'status');
  if (typeof rawStatus !== 'string') return null;
  const normalizedStatus = rawStatus.trim().toLowerCase();
  if (!VALID_ONBOARDING_STATUSES.has(normalizedStatus)) return null;
  const sentAt =
    sanitizeIsoTimestamp(readOwnProp(raw, 'sentAt')) ??
    sanitizeIsoTimestamp(readOwnProp(raw, 'sent_at'));
  const updatedAt =
    sanitizeIsoTimestamp(readOwnProp(raw, 'updatedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(raw, 'updated_at'));
  return {
    status: normalizedStatus as OnboardingEmailStatus,
    locale: sanitizeLocaleTag(readOwnProp(raw, 'locale')),
    sentAt,
    updatedAt,
  };
}

/**
 * Prototype-safe parser for `GET /api/v1/rate/email/preferences` responses.
 * Ignores any unexpected or PII fields and clamps counts strictly.
 */
export function parseEmailPreferencesPayload(
  raw: unknown
): EmailPreferencesData | null {
  if (!isPlainRecord(raw)) return null;
  const rawPrefs = readOwnProp(raw, 'preferences');
  if (!isPlainRecord(rawPrefs)) return null;

  const rawSchemaReady = readOwnProp(raw, 'schemaReady');
  const schemaReady =
    typeof rawSchemaReady === 'boolean' ? rawSchemaReady : true;
  const rawOptIn = readOwnProp(rawPrefs, 'marketingOptIn');
  const marketingOptIn: boolean | null =
    typeof rawOptIn === 'boolean' ? rawOptIn : null;

  const marketingUnsubscribedAt =
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketingUnsubscribedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketing_unsubscribed_at'));
  const updatedAt =
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updatedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updated_at'));

  return {
    schemaReady,
    marketingOptIn,
    marketingUnsubscribedAt,
    updatedAt,
    onboardingEmail: parseOnboardingEmailSummary(
      readOwnProp(raw, 'onboardingEmail')
    ),
    activePriceAlerts: sanitizeAlertCount(
      readOwnProp(raw, 'activePriceAlerts')
    ),
  };
}

/**
 * Merges a `PATCH /api/v1/rate/email/preferences` 200 payload into existing state
 * while preserving read-only onboarding and watchlist summaries if omitted.
 */
export function mergeEmailPreferencesPatchPayload(
  current: EmailPreferencesData,
  raw: unknown,
  requestedOptIn: boolean
): EmailPreferencesData {
  if (!isPlainRecord(raw)) {
    return {
      ...current,
      marketingOptIn: requestedOptIn,
    };
  }
  const rawSchemaReady = readOwnProp(raw, 'schemaReady');
  const schemaReady =
    typeof rawSchemaReady === 'boolean' ? rawSchemaReady : current.schemaReady;
  const rawPrefs = readOwnProp(raw, 'preferences');

  let marketingOptIn: boolean | null = requestedOptIn;
  let marketingUnsubscribedAt = current.marketingUnsubscribedAt;
  let updatedAt = current.updatedAt;

  if (isPlainRecord(rawPrefs)) {
    const nextOptIn = readOwnProp(rawPrefs, 'marketingOptIn');
    if (typeof nextOptIn === 'boolean') {
      marketingOptIn = nextOptIn;
    }
    const nextUnsub =
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketingUnsubscribedAt')) ??
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketing_unsubscribed_at'));
    if (
      Object.hasOwn(rawPrefs, 'marketingUnsubscribedAt') ||
      Object.hasOwn(rawPrefs, 'marketing_unsubscribed_at')
    ) {
      marketingUnsubscribedAt = nextUnsub;
    }
    const nextUpdated =
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updatedAt')) ??
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updated_at'));
    if (nextUpdated !== null) {
      updatedAt = nextUpdated;
    }
  } else {
    const topOptIn = readOwnProp(raw, 'marketingOptIn');
    if (typeof topOptIn === 'boolean') {
      marketingOptIn = topOptIn;
    }
  }

  const parsedOnboarding = Object.hasOwn(raw, 'onboardingEmail')
    ? parseOnboardingEmailSummary(readOwnProp(raw, 'onboardingEmail'))
    : current.onboardingEmail;

  const activePriceAlerts = hasOwnPropSafe(raw, 'activePriceAlerts')
    ? sanitizeAlertCount(readOwnProp(raw, 'activePriceAlerts'))
    : current.activePriceAlerts;

  return {
    schemaReady,
    marketingOptIn,
    marketingUnsubscribedAt,
    updatedAt,
    onboardingEmail: parsedOnboarding,
    activePriceAlerts,
  };
}

export function isSchemaNotReadyErrorPayload(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const code = readOwnProp(raw, 'code');
  if (
    typeof code === 'string' &&
    code.trim().toUpperCase() === 'SCHEMA_NOT_READY'
  ) {
    return true;
  }
  return readOwnProp(raw, 'schemaReady') === false;
}

export function formatPreferenceTimestamp(
  iso: string | null,
  locale: string
): string | null {
  const safeIso = sanitizeIsoTimestamp(iso);
  if (!safeIso) return null;
  const formatted = formatDate(safeIso, locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return formatted && formatted !== 'Invalid Date' ? formatted : null;
}

export function resolveMarketingBadgeVariant(
  marketingOptIn: boolean | null
): BadgeProps['variant'] {
  if (marketingOptIn === true) return 'success';
  if (marketingOptIn === false) return 'secondary';
  return 'info';
}

export function resolveOnboardingBadgeVariant(
  status: OnboardingEmailStatus | null
): BadgeProps['variant'] {
  switch (status) {
    case 'sent':
      return 'success';
    case 'pending':
    case 'sending':
      return 'info';
    case 'failed':
      return 'danger';
    case 'skipped':
    case 'unknown':
    case null:
    default:
      return 'secondary';
  }
}

function resolveOnboardingStatusKey(
  status: OnboardingEmailStatus | null
):
  | 'onboardingStatusSent'
  | 'onboardingStatusPending'
  | 'onboardingStatusSending'
  | 'onboardingStatusFailed'
  | 'onboardingStatusSkipped'
  | 'onboardingStatusNone' {
  switch (status) {
    case 'sent':
      return 'onboardingStatusSent';
    case 'pending':
      return 'onboardingStatusPending';
    case 'sending':
      return 'onboardingStatusSending';
    case 'failed':
      return 'onboardingStatusFailed';
    case 'skipped':
      return 'onboardingStatusSkipped';
    case 'unknown':
    case null:
    default:
      return 'onboardingStatusNone';
  }
}

async function readJsonSafely(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export interface EmailPreferencesGetResult {
  readonly view: EmailPreferencesViewState;
}

export interface EmailPreferencesPatchResult {
  readonly view?: EmailPreferencesViewState;
  readonly feedback?: EmailPreferencesFeedback;
}

/**
 * Executes `GET /api/v1/rate/email/preferences` with `cache: 'no-store'` and
 * strict `204`/envelope checks so stale caches or malformed `2xx` replies fail
 * closed into the error recovery view instead of masking preference state.
 */
export async function executeEmailPreferencesGet(options?: {
  readonly signal?: AbortSignal;
  readonly isAborted?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<EmailPreferencesGetResult | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const isAborted = () =>
    Boolean(options?.isAborted?.()) || Boolean(options?.signal?.aborted);

  try {
    const response = await fetchFn(PREFERENCES_API_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: options?.signal,
    });

    if (isAborted()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (response.status === 401) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'signed_out' } };
    }

    if (!response.ok || response.status === 204) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'error' } };
    }

    const payload = await readJsonSafely(response);
    if (isAborted()) return null;

    if (!isValidEmailPreferencesOkEnvelope(payload)) {
      return { view: { kind: 'error' } };
    }

    const parsed = parseEmailPreferencesPayload(payload);
    if (!parsed) {
      return { view: { kind: 'error' } };
    }

    return { view: { kind: 'ready', data: parsed } };
  } catch {
    if (isAborted()) return null;
    return { view: { kind: 'error' } };
  }
}

/**
 * Executes `PATCH /api/v1/rate/email/preferences` and validates that `2xx`
 * responses are not HTTP `204` and carry a valid `{ ok: true }` envelope before
 * merging into local UI state.
 */
export async function executeEmailPreferencesPatch(
  currentData: EmailPreferencesData,
  nextOptIn: boolean,
  options?: {
    readonly isMounted?: () => boolean;
    readonly fetchImpl?: typeof fetch;
  }
): Promise<EmailPreferencesPatchResult | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const isMounted = () => (options?.isMounted ? options.isMounted() : true);

  try {
    const response = await fetchFn(PREFERENCES_API_PATH, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketingOptIn: nextOptIn }),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });

    if (!isMounted()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (response.status === 401) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'signed_out' } };
    }

    if (response.status === 429) {
      cancelUnreadResponseBody(response);
      return { feedback: { tone: 'warning', key: 'saveRateLimited' } };
    }

    if (response.status === 204) {
      cancelUnreadResponseBody(response);
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    const payload = await readJsonSafely(response);
    if (!isMounted()) return null;

    if (response.status === 503 && isSchemaNotReadyErrorPayload(payload)) {
      return {
        view: {
          kind: 'ready',
          data: { ...currentData, schemaReady: false },
        },
        feedback: { tone: 'warning', key: 'saveRolloutUnavailable' },
      };
    }

    if (!response.ok || !isValidEmailPreferencesPatchEnvelope(payload)) {
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    const updated = mergeEmailPreferencesPatchPayload(
      currentData,
      payload,
      nextOptIn
    );
    return {
      view: { kind: 'ready', data: updated },
      feedback: {
        tone: 'success',
        key:
          (updated.marketingOptIn ?? nextOptIn)
            ? 'saveSuccessOn'
            : 'saveSuccessOff',
      },
    };
  } catch {
    if (!isMounted()) return null;
    return { feedback: { tone: 'error', key: 'saveGenericError' } };
  }
}

function DosIdSeparationCallout({
  title,
  body,
}: {
  readonly title: string;
  readonly body: string;
}) {
  return (
    <div
      data-testid="email-preferences-dosid-note"
      className="space-y-1.5 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4"
    >
      <p className="text-[13px] font-semibold text-fg-primary">{title}</p>
      <p className="text-[13px] leading-relaxed text-fg-secondary">{body}</p>
    </div>
  );
}

function SupportFooter({
  supportNote,
  backHomeButton,
}: {
  readonly supportNote: string;
  readonly backHomeButton: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-solid border-border-subtle pt-4">
      <p className="text-[13px] text-fg-secondary">
        {supportNote}{' '}
        <a
          href="mailto:support@rate.vn"
          className="font-medium text-fg-primary underline underline-offset-4 hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        >
          support@rate.vn
        </a>
      </p>
      <Button asChild variant="outline" size="sm" wrap>
        <IntentLink href="/">{backHomeButton}</IntentLink>
      </Button>
    </div>
  );
}

export function EmailPreferencesCard({
  initialState,
}: EmailPreferencesCardProps) {
  const t = useTranslations('emailPreferences');
  const locale = useLocale();
  const marketingLabelId = useId();
  const marketingDescId = useId();

  const [view, setView] = useState<EmailPreferencesViewState>(
    initialState ?? { kind: 'loading' }
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<EmailPreferencesFeedback | null>(
    null
  );
  const mountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);

  const loadPreferences = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    if (mountedRef.current) {
      setView({ kind: 'loading' });
      setFeedback(null);
    }

    const result = await executeEmailPreferencesGet({
      signal: controller.signal,
      isAborted: () => !mountedRef.current || controller.signal.aborted,
    });
    if (!result || !mountedRef.current || controller.signal.aborted) {
      return;
    }
    setView(result.view);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!initialState) {
      void loadPreferences();
    }
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, [initialState, loadPreferences]);

  async function handleUpdateMarketing(nextOptIn: boolean) {
    if (view.kind !== 'ready' || saving) return;
    const currentData = view.data;

    setSaving(true);
    setFeedback(null);

    try {
      const result = await executeEmailPreferencesPatch(
        currentData,
        nextOptIn,
        {
          isMounted: () => mountedRef.current,
        }
      );
      if (!result || !mountedRef.current) {
        return;
      }
      if (result.view) {
        setView(result.view);
      }
      if (result.feedback) {
        setFeedback(result.feedback);
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  return (
    <section className="mx-auto w-full max-w-[640px] px-[16px] py-[48px] sm:py-[64px]">
      <Card className="bg-surface shadow-xs">
        <CardContent className="space-y-6 p-6 sm:p-8">
          {view.kind === 'loading' ? (
            <div
              aria-busy="true"
              aria-live="polite"
              data-testid="email-preferences-loading"
              className="space-y-5"
            >
              <span className="sr-only">{t('loadingLabel')}</span>
              <div className="space-y-3">
                <Skeleton className="h-6 w-28" />
                <Skeleton className="h-8 w-3/4" />
                <Skeleton className="h-4 w-full" />
              </div>
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : view.kind === 'signed_out' ? (
            <>
              <div className="space-y-3">
                <Badge variant="outline" className="text-xs font-medium">
                  {t('badge')}
                </Badge>
                <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                  {t('signedOutTitle')}
                </h1>
                <p className="text-[14px] leading-relaxed text-fg-secondary">
                  {t('signedOutDescription')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Button asChild variant="primary" wrap>
                  <IntentLink href="/login?callbackUrl=%2Femail%2Fpreferences">
                    {t('signInButton')}
                  </IntentLink>
                </Button>
                <Button asChild variant="outline" wrap>
                  <IntentLink href="/watchlist">
                    {t('watchlistManageButton')}
                  </IntentLink>
                </Button>
              </div>

              <DosIdSeparationCallout
                title={t('dosIdNoteTitle')}
                body={t('dosIdNoteBody')}
              />

              <SupportFooter
                supportNote={t('supportNote')}
                backHomeButton={t('backHomeButton')}
              />
            </>
          ) : view.kind === 'error' ? (
            <>
              <div className="space-y-3">
                <Badge variant="outline" className="text-xs font-medium">
                  {t('badge')}
                </Badge>
                <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                  {t('loadErrorTitle')}
                </h1>
                <p className="text-[14px] leading-relaxed text-fg-secondary">
                  {t('loadErrorDescription')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="primary"
                  wrap
                  onClick={() => void loadPreferences()}
                >
                  {t('retryButton')}
                </Button>
              </div>

              <DosIdSeparationCallout
                title={t('dosIdNoteTitle')}
                body={t('dosIdNoteBody')}
              />

              <SupportFooter
                supportNote={t('supportNote')}
                backHomeButton={t('backHomeButton')}
              />
            </>
          ) : (
            (() => {
              const { data } = view;
              const isMarketingUnknown = data.marketingOptIn === null;
              const isMarketingOptedIn = data.marketingOptIn === true;
              const formattedUpdatedAt = formatPreferenceTimestamp(
                data.updatedAt,
                locale
              );
              const onboardingStatus = data.onboardingEmail?.status ?? null;
              const formattedOnboardingSentAt = formatPreferenceTimestamp(
                data.onboardingEmail?.sentAt ?? null,
                locale
              );
              return (
                <>
                  <div className="space-y-3">
                    <Badge variant="outline" className="text-xs font-medium">
                      {t('badge')}
                    </Badge>
                    <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                      {t('title')}
                    </h1>
                    <p className="text-[14px] leading-relaxed text-fg-secondary">
                      {t('subtitle')}
                    </p>
                  </div>

                  {data.schemaReady === false ? (
                    <div
                      role="status"
                      data-testid="email-preferences-rollout-banner"
                      className="space-y-1 rounded-[10px] border border-solid border-status-info-fg/25 bg-status-info-bg p-4 text-status-info-fg"
                    >
                      <p className="text-[13px] font-semibold">
                        {t('rolloutNoticeTitle')}
                      </p>
                      <p className="text-[13px] leading-relaxed">
                        {t('rolloutNoticeBody')}
                      </p>
                    </div>
                  ) : null}

                  <div className="space-y-3 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4">
                    <div
                      className={cn(
                        'flex gap-4',
                        isMarketingUnknown
                          ? 'flex-col sm:flex-row sm:items-start sm:justify-between'
                          : 'items-start justify-between'
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            id={marketingLabelId}
                            className="text-[15px] font-semibold text-fg-primary"
                          >
                            {t('marketingTitle')}
                          </h2>
                          <Badge
                            data-testid="email-preferences-marketing-status"
                            variant={resolveMarketingBadgeVariant(
                              data.marketingOptIn
                            )}
                            className="text-xs font-medium"
                          >
                            {saving
                              ? t('marketingSaving')
                              : data.marketingOptIn === true
                                ? t('marketingStatusOn')
                                : data.marketingOptIn === false
                                  ? t('marketingStatusOff')
                                  : t('marketingStatusUnavailable')}
                          </Badge>
                        </div>
                        <p
                          id={marketingDescId}
                          className="text-[13px] leading-relaxed text-fg-secondary"
                        >
                          {t('marketingDescription')}
                        </p>
                        {isMarketingUnknown ? (
                          <p
                            data-testid="email-preferences-marketing-unknown-note"
                            className="text-[12px] leading-relaxed text-fg-secondary"
                          >
                            {t('marketingUnknownNote')}
                          </p>
                        ) : null}
                        {formattedUpdatedAt ? (
                          <p className="text-[12px] text-fg-secondary">
                            {t('marketingUpdatedAt', {
                              date: formattedUpdatedAt,
                            })}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex min-h-11 shrink-0 items-center">
                        {isMarketingUnknown ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            wrap
                            disabled={saving}
                            data-testid="email-preferences-opt-out-button"
                            aria-describedby={marketingDescId}
                            onClick={() => void handleUpdateMarketing(false)}
                          >
                            {saving
                              ? t('marketingSaving')
                              : t('marketingOptOutButton')}
                          </Button>
                        ) : (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isMarketingOptedIn}
                            aria-labelledby={marketingLabelId}
                            aria-describedby={marketingDescId}
                            disabled={saving}
                            onClick={() =>
                              void handleUpdateMarketing(!isMarketingOptedIn)
                            }
                            className={cn(
                              'relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border-2 border-solid transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none',
                              isMarketingOptedIn
                                ? 'border-brand bg-brand'
                                : 'border-border-strong bg-border-strong'
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                'pointer-events-none block h-5 w-5 rounded-full bg-brand-fg shadow-xs transition-transform motion-reduce:transition-none',
                                isMarketingOptedIn
                                  ? 'translate-x-5'
                                  : 'translate-x-0.5'
                              )}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    {feedback ? (
                      <div
                        role={feedback.tone === 'success' ? 'status' : 'alert'}
                        aria-live="polite"
                        data-testid="email-preferences-feedback"
                        className={cn(
                          'rounded-[8px] border border-solid px-3.5 py-2.5 text-[13px] leading-relaxed',
                          feedback.tone === 'success' &&
                            'border-status-good-fg/25 bg-status-good-bg text-status-good-fg',
                          feedback.tone === 'warning' &&
                            'border-status-warn-fg/25 bg-status-warn-bg text-status-warn-fg',
                          feedback.tone === 'error' &&
                            'border-status-bad-fg/25 bg-status-bad-bg text-status-bad-fg'
                        )}
                      >
                        {t(feedback.key)}
                      </div>
                    ) : null}
                  </div>

                  <div
                    data-testid="email-preferences-onboarding"
                    className="space-y-2 rounded-[10px] border border-solid border-border-subtle bg-surface p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-[15px] font-semibold text-fg-primary">
                        {t('onboardingTitle')}
                      </h2>
                      <Badge
                        variant={resolveOnboardingBadgeVariant(
                          onboardingStatus
                        )}
                        className="text-xs font-medium"
                      >
                        {t(resolveOnboardingStatusKey(onboardingStatus))}
                      </Badge>
                    </div>
                    <p className="text-[13px] leading-relaxed text-fg-secondary">
                      {t('onboardingDescription')}
                    </p>
                    {formattedOnboardingSentAt ? (
                      <p className="text-[12px] font-medium text-fg-secondary">
                        {t('onboardingSentAt', {
                          date: formattedOnboardingSentAt,
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div
                    data-testid="email-preferences-watchlist"
                    className="flex flex-col gap-3 rounded-[10px] border border-solid border-border-subtle bg-surface p-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[15px] font-semibold text-fg-primary">
                          {t('watchlistTitle')}
                        </h2>
                        {data.activePriceAlerts !== null ? (
                          <Badge
                            data-testid="email-preferences-watchlist-count"
                            variant="outline"
                            className="text-xs font-medium"
                          >
                            {t('watchlistActiveCount', {
                              count: data.activePriceAlerts,
                            })}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="text-[13px] leading-relaxed text-fg-secondary">
                        {t('watchlistDescription')}
                      </p>
                    </div>

                    <div className="shrink-0">
                      <Button asChild variant="outline" size="sm" wrap>
                        <IntentLink href="/watchlist">
                          {t('watchlistManageButton')}
                        </IntentLink>
                      </Button>
                    </div>
                  </div>

                  <DosIdSeparationCallout
                    title={t('dosIdNoteTitle')}
                    body={t('dosIdNoteBody')}
                  />

                  <SupportFooter
                    supportNote={t('supportNote')}
                    backHomeButton={t('backHomeButton')}
                  />
                </>
              );
            })()
          )}
        </CardContent>
      </Card>
    </section>
  );
}
