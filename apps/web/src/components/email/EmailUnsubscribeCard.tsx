'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

export type UnsubscribeCardState =
  | 'ready'
  | 'submitting'
  | 'confirmed'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable';

export interface EmailUnsubscribeCardProps {
  initialState: 'ready' | 'confirmed' | 'invalid' | 'unavailable';
  token?: string;
  overrideLang?: 'cs';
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
  badge: 'E-maily Rate.vn',
  readyTitle: 'Odhlásit se z uvítacích a produktových e-mailů Rate.vn?',
  readyDescription:
    'Po potvrzení vám Rate.vn (hello@rate.vn) přestane posílat uvítací a produktové novinky. Váš účet Rate.vn ani uložená data zůstanou nedotčena.',
  confirmButton: 'Potvrdit odhlášení',
  submittingButton: 'Ukládáme nastavení...',
  confirmedTitle: 'Odhlášení bylo potvrzeno',
  confirmedDescription:
    'Z uvítacích a produktových e-mailů Rate.vn jste úspěšně odhlášeni. Další e-maily tohoto typu z hello@rate.vn vám už posílat nebudeme.',
  invalidTitle: 'Odkaz pro odhlášení není platný',
  invalidDescription:
    'Tento odkaz pro odhlášení je neúplný nebo poškozený. Otevřete prosím původní odkaz přímo z e-mailu od Rate.vn nebo nám napište.',
  rateLimitedTitle: 'Příliš mnoho pokusů za krátkou dobu',
  rateLimitedDescription:
    'Počkejte prosím přibližně minutu a zkuste potvrdit odhlášení znovu.',
  unavailableTitle: 'Nastavení se právě nepodařilo uložit',
  unavailableDescription:
    'Služba pro uložení odhlášení je dočasně nedostupná. Zkuste to prosím za chvíli znovu.',
  retryButton: 'Zkusit znovu',
  dosIdNoteTitle: 'Bezpečnostní e-maily DOS.ID zůstávají aktivní',
  dosIdNoteBody:
    'Odhlášení se týká pouze e-mailů Rate.vn z adresy hello@rate.vn. Důležité bezpečnostní zprávy účtu DOS.ID (obnovení hesla, ověření a 2FA z no-reply@dos.me) budou chodit i nadále.',
  supportNote: 'Potřebujete pomoc? Napište nám na',
  managePreferencesButton: 'Spravovat nastavení e-mailů',
  backHomeButton: 'Zpět na Rate.vn',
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

  async function handleConfirm() {
    if (!token || state === 'submitting') return;
    setState('submitting');
    try {
      const response = await fetch('/api/v1/rate/email/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        credentials: 'same-origin',
        redirect: 'error',
      });

      if (response.ok) {
        setState('confirmed');
        scrubTokenFromAddressBar(overrideLang);
        return;
      }

      if (response.status === 400) {
        setState('invalid');
        return;
      }

      if (response.status === 429) {
        setState('rate_limited');
        return;
      }

      setState('unavailable');
    } catch {
      setState('unavailable');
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
