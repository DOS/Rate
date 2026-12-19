import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import PageShell from '../../components/page-shell';
import { EmailUnsubscribeCard } from '@/components/email/EmailUnsubscribeCard';
import ClientMessages from '@/components/providers/ClientMessages';
import {
  normalizeEmailUnsubscribeSecret,
  verifyEmailUnsubscribeToken,
} from '@/lib/email/email-unsubscribe-token';

// Per-request unsubscribe confirmation reads query parameters and verifies
// signed tokens without caching HTML (matches strict nonce CSP policy).
export const dynamic = 'force-dynamic';

const MAX_TOKEN_PARAM_LENGTH = 2_048;

function readSingleParam(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0].trim();
  }
  return '';
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'emailUnsubscribed' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    robots: { index: false, follow: false },
  };
}

export default async function EmailUnsubscribedPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{
    token?: string | string[];
    lang?: string | string[];
    status?: string | string[];
  }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedSearch = await searchParams;

  const rawToken = readSingleParam(resolvedSearch.token);
  const rawLang = readSingleParam(resolvedSearch.lang).toLowerCase();
  const rawStatus = readSingleParam(resolvedSearch.status).toLowerCase();
  const overrideLang = rawLang === 'cs' ? 'cs' : undefined;

  let initialState: 'ready' | 'confirmed' | 'invalid' | 'unavailable' =
    'invalid';
  let validatedToken: string | undefined;

  if (rawToken.length > 0 && rawToken.length <= MAX_TOKEN_PARAM_LENGTH) {
    const secret = normalizeEmailUnsubscribeSecret(
      process.env.RATE_EMAIL_UNSUBSCRIBE_SECRET
    );
    if (!secret) {
      initialState = 'unavailable';
    } else {
      const verification = verifyEmailUnsubscribeToken(rawToken, secret);
      if (verification.ok) {
        initialState = 'ready';
        validatedToken = rawToken;
      } else {
        initialState = 'invalid';
      }
    }
  } else if (rawStatus === 'confirmed') {
    initialState = 'confirmed';
  }

  return (
    <ClientMessages scope="emailUnsubscribed">
      <PageShell locale={locale}>
        <EmailUnsubscribeCard
          initialState={initialState}
          token={validatedToken}
          overrideLang={overrideLang}
        />
      </PageShell>
    </ClientMessages>
  );
}
