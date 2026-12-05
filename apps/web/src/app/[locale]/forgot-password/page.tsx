import { Suspense } from 'react';
import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import PageShell from '../components/page-shell';
import RateAuthPortal from '@/components/auth/RateAuthPortal';
import ClientMessages from '@/components/providers/ClientMessages';

// A sign-in screen gains nothing from the cache and carries no cached HTML to keep in
// step with the page CSP: it renders per request, so it gets the strict nonce policy
// (DOS/Rate#1348, src/lib/csp-routes.ts).
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'authPortal' });
  return {
    title: t('metaForgotTitle'),
    // Sign-in screens are not search results (DOS/Rate#746).
    robots: { index: false, follow: true },
  };
}

export default async function ForgotPasswordPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'authPortal' });
  return (
    <ClientMessages scope="auth">
      <PageShell locale={locale}>
        <Suspense
          fallback={
            <div className="rate-island-fallback mx-auto w-full max-w-[1320px] px-[12px] py-[48px] text-center text-fg-secondary sm:px-[16px]">
              {t('loadingFallback')}
            </div>
          }
        >
          <RateAuthPortal mode="forgot-password" locale={locale} />
        </Suspense>
      </PageShell>
    </ClientMessages>
  );
}
