import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import PageShell from '../../components/page-shell';
import { EmailPreferencesCard } from '@/components/email/EmailPreferencesCard';
import ClientMessages from '@/components/providers/ClientMessages';

// Per-request email preferences screen renders user-scoped settings without
// caching HTML (matches strict nonce CSP policy).
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'emailPreferences' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    robots: { index: false, follow: false },
  };
}

export default async function EmailPreferencesPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);

  return (
    <ClientMessages scope="emailPreferences">
      <PageShell locale={locale}>
        <EmailPreferencesCard />
      </PageShell>
    </ClientMessages>
  );
}
