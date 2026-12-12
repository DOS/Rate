import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import {
  getPublicReviewerProfile,
  isExpertClaimEnabled,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';
import PageShell from '../../components/page-shell';
import ClientMessages from '@/components/providers/ClientMessages';
import ReviewerProfileClient from '@/components/reviewers/ReviewerProfileClient';

export const revalidate = 120;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

type PageParams = Promise<{ locale: string; slug: string }>;

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'reviewers' });

  if (!isValidReviewerSlug(slug)) {
    return {
      title: t('metaFallbackTitle'),
      robots: { index: false, follow: false },
    };
  }

  const profile = await getPublicReviewerProfile(slug);
  if (!profile) {
    return {
      title: t('metaFallbackTitle'),
      robots: { index: false, follow: false },
    };
  }

  const isExpert = profile.profileKind !== 'rate_member';
  const title = isExpert
    ? t('metaExpertTitle', { name: profile.displayName })
    : t('metaMemberTitle', { name: profile.displayName });
  const description =
    profile.bio ||
    (isExpert
      ? t('metaExpertDescription', {
          name: profile.displayName,
          domain: profile.expertSource?.domain ?? `${profile.slug}.com`,
        })
      : t('metaMemberDescription', { name: profile.displayName }));

  return {
    title,
    description,
    alternates: {
      canonical: `https://rate.vn/reviewers/${profile.slug}`,
    },
  };
}

export default async function ReviewerProfilePage({
  params,
}: {
  params: PageParams;
}) {
  const { locale, slug } = await params;
  setRequestLocale(locale);

  if (!isValidReviewerSlug(slug)) {
    notFound();
  }

  const [profile, populatedCategorySlugs] = await Promise.all([
    getPublicReviewerProfile(slug),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  if (!profile) {
    notFound();
  }

  const claimEnabled =
    profile.profileKind === 'external_expert'
      ? await isExpertClaimEnabled().catch(() => false)
      : false;

  return (
    <ClientMessages scope="reviewers">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <ReviewerProfileClient profile={profile} claimEnabled={claimEnabled} />
      </PageShell>
    </ClientMessages>
  );
}
