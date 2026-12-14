'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { env } from '@/env.mjs';
import { isDevelopment } from '@/lib/general-helpers';

interface Props {
  readonly error: Error;
  readonly reset: () => void;
}

export default function Error({ error, reset }: Props) {
  const t = useTranslations('errors.global');

  // The SDK is only there to load when a DSN is configured; a static import
  // put it in every page's bundle through this boundary (DOS/Rate#752).
  useEffect(() => {
    if (!env.NEXT_PUBLIC_SENTRY_DSN) return;
    void import('@sentry/nextjs').then((Sentry) =>
      Sentry.captureException(error)
    );
  }, [error]);

  const isDev = isDevelopment();

  return (
    // The boundary replaces the whole page, PageShell included, so it brings
    // its own <main> landmark (DOS/Rate#764).
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center bg-canvas py-[48px]!"
    >
      <div className="mx-auto w-full max-w-[1320px] px-[12px] py-[48px] sm:px-[16px]">
        <div className="mx-auto max-w-[760px]">
          <Card>
            <CardContent className="p-[24px] text-center sm:p-[40px] md:p-[48px]">
              <div className="mb-[12px]">
                <Badge variant="brand" className="px-[12px] py-[4px]">
                  Rate.vn
                </Badge>
              </div>
              <h1 className="mt-[0px]! mb-[8px]! text-[24px]! leading-[1.2]! font-bold! text-fg-primary!">
                {t('somethingWentWrong')}
              </h1>
              <p className="mb-[24px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                {t('invalidContent')}
                {isDev ? `: ${error.message}` : null}
              </p>

              {isDev && error.stack && (
                <div className="mb-[24px] overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-left font-mono text-[13px] text-fg-primary">
                  <pre className="m-[0px]! whitespace-pre-wrap">
                    {error.stack.split('\n').slice(0, 7).join('\n')}
                  </pre>
                </div>
              )}

              <div className="flex flex-wrap justify-center gap-[8px]">
                <Button type="button" variant="primary" onClick={() => reset()}>
                  <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
                  {t('tryAgain')}
                </Button>
                <Button variant="outline" asChild>
                  <IntentLink href="/">
                    <RouteUiIcon name="house" aria-hidden="true" />
                    {t('goHome')}
                  </IntentLink>
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </main>
  );
}
