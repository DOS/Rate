'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { isPlainRecord, readSafeOwnProp } from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

export type UnsubscribeCardState =
  | 'ready'
  | 'submitting'
  | 'confirmed'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable';

export type EmailUnsubscribeConfirmOutcome =
  'confirmed' | 'invalid' | 'rate_limited' | 'unavailable';

export interface EmailUnsubscribeConfirmEnvelope {
  readonly ok: true;
  readonly unsubscribed: true;
}

export interface ExecuteEmailUnsubscribeConfirmOptions {
  readonly signal?: AbortSignal;
  readonly isMounted?: () => boolean;
  readonly isAborted?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface EmailUnsubscribeCardProps {
  initialState: 'ready' | 'confirmed' | 'invalid' | 'unavailable';
  token?: string;
  overrideLang?: 'cs';
}

const UNSUBSCRIBE_API_PATH = '/api/v1/rate/email/unsubscribe';
const MAX_CONTENT_TYPE_LENGTH = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');

function noop(): void {}

function isJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  let raw: string | null | undefined;
  try {
    raw = response?.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (typeof raw !== 'string' || raw.length > MAX_CONTENT_TYPE_LENGTH) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

async function readJsonSafely(
  response: Response,
  signal?: AbortSignal
): Promise<unknown> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(response);
    return ABORTED_JSON_READ;
  }
  if (typeof response?.json !== 'function') {
    cancelUnreadResponseBody(response);
    return null;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const jsonPromise = Promise.resolve(response.json());
    if (abortPromise) {
      jsonPromise.then(noop, noop);
      return await Promise.race([jsonPromise, abortPromise]);
    }
    return await jsonPromise;
  } catch {
    return null;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Validates that a `2xx` `POST /api/v1/rate/email/unsubscribe` response body is
 * a plain own-property object explicitly confirming `{ ok: true, unsubscribed: true }`.
 */
export function isValidEmailUnsubscribeConfirmEnvelope(
  raw: unknown
): raw is EmailUnsubscribeConfirmEnvelope {
  if (!isPlainRecord(raw)) return false;
  return (
    readSafeOwnProp(raw, 'ok') === true &&
    readSafeOwnProp(raw, 'unsubscribed') === true
  );
}

/**
 * Executes `POST /api/v1/rate/email/unsubscribe` with `cache: 'no-store'`,
 * `credentials: 'same-origin'`, `redirect: 'error'`, and strict `2xx` JSON
 * envelope validation so malformed or truncated responses fail closed into
 * `'unavailable'` without destroying the confirmation token.
 */
export async function executeEmailUnsubscribeConfirm(
  token: string,
  options?: ExecuteEmailUnsubscribeConfirmOptions
): Promise<EmailUnsubscribeConfirmOutcome | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const shouldIgnore = (): boolean => {
    try {
      if (options?.signal?.aborted) return true;
      if (options?.isAborted?.()) return true;
      if (options?.isMounted && !options.isMounted()) return true;
    } catch {
      return true;
    }
    return false;
  };

  if (shouldIgnore()) {
    return null;
  }

  try {
    const response = await fetchFn(UNSUBSCRIBE_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: options?.signal,
    });

    if (shouldIgnore()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (response.status === 400) {
      cancelUnreadResponseBody(response);
      return 'invalid';
    }

    if (response.status === 429) {
      cancelUnreadResponseBody(response);
      return 'rate_limited';
    }

    if (!response.ok || response.status === 204 || response.status === 205) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    if (!isJsonContentType(response)) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    const payload = await readJsonSafely(response, options?.signal);
    if (payload === ABORTED_JSON_READ || shouldIgnore()) {
      return null;
    }

    if (!isValidEmailUnsubscribeConfirmEnvelope(payload)) {
      return 'unavailable';
    }

    return 'confirmed';
  } catch {
    if (shouldIgnore()) {
      return null;
    }
    return 'unavailable';
  }
}

interface UnsubscribeCopy {
  badge: string;
  readyTitle: string;
  readyDescription: string;
  confirmButton: string;
  submittingButton: string;
  confirmedTitle: string;
  confirmedDescription: string;
  invalidTitle: string;
  invalidDescription: string;
  rateLimitedTitle: string;
  rateLimitedDescription: string;
  unavailableTitle: string;
  unavailableDescription: string;
  retryButton: string;
  dosIdNoteTitle: string;
  dosIdNoteBody: string;
  supportNote: string;
  managePreferencesButton: string;
  backHomeButton: string;
}

const CZECH_COPY: UnsubscribeCopy = {
  badge: 'E-maily Rate',
  readyTitle: 'Odhlásit se z uvítacích a produktových e-mailů Rate?',
  readyDescription:
    'Po potvrzení vám Rate (hi@rate.vn) přestane posílat uvítací a produktové novinky. Váš účet Rate ani uložená data zůstanou nedotčena.',
  confirmButton: 'Potvrdit odhlášení',
  submittingButton: 'Ukládáme nastavení...',
  confirmedTitle: 'Odhlášení bylo potvrzeno',
  confirmedDescription:
    'Z uvítacích a produktových e-mailů Rate jste úspěšně odhlášeni. Další e-maily tohoto typu z hi@rate.vn vám už posílat nebudeme.',
  invalidTitle: 'Odkaz pro odhlášení není platný',
  invalidDescription:
    'Tento odkaz pro odhlášení je neúplný nebo poškozený. Otevřete prosím původní odkaz přímo z e-mailu od Rate nebo nám napište.',
  rateLimitedTitle: 'Příliš mnoho pokusů za krátkou dobu',
  rateLimitedDescription:
    'Počkejte prosím přibližně minutu a zkuste potvrdit odhlášení znovu.',
  unavailableTitle: 'Nastavení se právě nepodařilo uložit',
  unavailableDescription:
    'Služba pro uložení odhlášení je dočasně nedostupná. Zkuste to prosím za chvíli znovu.',
  retryButton: 'Zkusit znovu',
  dosIdNoteTitle: 'Bezpečnostní e-maily DOS.ID zůstávají aktivní',
  dosIdNoteBody:
    'Odhlášení se týká pouze e-mailů Rate z adresy hi@rate.vn. Důležité bezpečnostní zprávy účtu DOS.ID (obnovení hesla, ověření a 2FA z no-reply@dos.me) budou chodit i nadále.',
  supportNote: 'Potřebujete pomoc? Napište nám na',
  managePreferencesButton: 'Spravovat nastavení e-mailů',
  backHomeButton: 'Zpět na Rate',
};

function useUnsubscribeCopy(overrideLang?: 'cs'): UnsubscribeCopy {
  const t = useTranslations('emailUnsubscribed');
  if (overrideLang === 'cs') {
    return CZECH_COPY;
  }
  return {
    badge: t('badge'),
    readyTitle: t('readyTitle'),
    readyDescription: t('readyDescription'),
    confirmButton: t('confirmButton'),
    submittingButton: t('submittingButton'),
    confirmedTitle: t('confirmedTitle'),
    confirmedDescription: t('confirmedDescription'),
    invalidTitle: t('invalidTitle'),
    invalidDescription: t('invalidDescription'),
    rateLimitedTitle: t('rateLimitedTitle'),
    rateLimitedDescription: t('rateLimitedDescription'),
    unavailableTitle: t('unavailableTitle'),
    unavailableDescription: t('unavailableDescription'),
    retryButton: t('retryButton'),
    dosIdNoteTitle: t('dosIdNoteTitle'),
    dosIdNoteBody: t('dosIdNoteBody'),
    supportNote: t('supportNote'),
    managePreferencesButton: t('managePreferencesButton'),
    backHomeButton: t('backHomeButton'),
  };
}

function scrubTokenFromAddressBar(overrideLang?: 'cs'): void {
  if (typeof window === 'undefined') return;
  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete('token');
    nextUrl.searchParams.set('status', 'confirmed');
    if (overrideLang === 'cs') {
      nextUrl.searchParams.set('lang', 'cs');
    }
    window.history.replaceState(
      null,
      '',
      `${nextUrl.pathname}${nextUrl.search}`
    );
  } catch {
    // Best-effort URL cleanup only.
  }
}

export function EmailUnsubscribeCard({
  initialState,
  token,
  overrideLang,
}: EmailUnsubscribeCardProps) {
  const copy = useUnsubscribeCopy(overrideLang);
  const [state, setState] = useState<UnsubscribeCardState>(initialState);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submittingRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  async function handleConfirm() {
    if (
      !token ||
      submittingRef.current ||
      state === 'submitting' ||
      state === 'confirmed' ||
      state === 'invalid'
    ) {
      return;
    }

    const controller = new AbortController();
    submittingRef.current = true;
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    setState('submitting');

    try {
      const outcome = await executeEmailUnsubscribeConfirm(token, {
        signal: controller.signal,
        isMounted: () => mountedRef.current,
        isAborted: () => !mountedRef.current || controller.signal.aborted,
      });

      if (!outcome || !mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (outcome === 'confirmed') {
        setState('confirmed');
        scrubTokenFromAddressBar(overrideLang);
        return;
      }

      setState(outcome);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        if (mountedRef.current) {
          submittingRef.current = false;
        }
      }
    }
  }

  let title = copy.readyTitle;
  let description = copy.readyDescription;
  if (state === 'confirmed') {
    title = copy.confirmedTitle;
    description = copy.confirmedDescription;
  } else if (state === 'invalid') {
    title = copy.invalidTitle;
    description = copy.invalidDescription;
  } else if (state === 'rate_limited') {
    title = copy.rateLimitedTitle;
    description = copy.rateLimitedDescription;
  } else if (state === 'unavailable') {
    title = copy.unavailableTitle;
    description = copy.unavailableDescription;
  }

  const canSubmit =
    Boolean(token) &&
    (state === 'ready' ||
      state === 'submitting' ||
      state === 'rate_limited' ||
      state === 'unavailable');

  return (
    <section
      className="mx-auto w-full max-w-[640px] px-[16px] py-[48px] sm:py-[64px]"
      lang={overrideLang}
    >
      <Card className="border-border-subtle bg-surface shadow-sm">
        <CardContent className="space-y-6 p-6 sm:p-8">
          <div className="space-y-3">
            <Badge variant="outline" className="text-xs font-medium">
              {copy.badge}
            </Badge>
            <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
              {title}
            </h1>
            <p className="text-[14px] leading-relaxed text-fg-secondary">
              {description}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {canSubmit ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleConfirm()}
                disabled={state === 'submitting'}
              >
                {state === 'submitting'
                  ? copy.submittingButton
                  : state === 'ready'
                    ? copy.confirmButton
                    : copy.retryButton}
              </Button>
            ) : null}

            <Button asChild variant="outline">
              <IntentLink href="/email/preferences">
                {copy.managePreferencesButton}
              </IntentLink>
            </Button>

            <Button asChild variant="outline">
              <IntentLink href="/">{copy.backHomeButton}</IntentLink>
            </Button>
          </div>

          <div className="space-y-1.5 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4">
            <p className="text-xs font-semibold text-fg-primary">
              {copy.dosIdNoteTitle}
            </p>
            <p className="text-xs leading-relaxed text-fg-secondary">
              {copy.dosIdNoteBody}
            </p>
          </div>

          <p className="text-xs text-fg-secondary">
            {copy.supportNote}{' '}
            <a
              href="mailto:support@rate.vn"
              className="font-medium text-fg-primary underline underline-offset-4 hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              support@rate.vn
            </a>
          </p>
        </CardContent>
      </Card>
    </section>
  );
}
