import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import JsonLd from '@/components/seo/JsonLd';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import {
  SHARE_IMAGE,
  buildHreflangAlternates,
  buildReviewerProfileJsonLd,
  buildRobotsMetadata,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
  sanitizeExternalDomainUrl,
  sanitizePublicHttpsUrl,
} from '@/lib/seo';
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

function resolveSafeExpertDomainHost(
  rawDomain: string | null | undefined
): string | null {
  const safeUrl = sanitizeExternalDomainUrl(rawDomain);
  if (safeUrl) {
    try {
      return new URL(safeUrl).hostname;
    } catch {
      return null;
    }
  }
  return null;
}

function buildReviewerSeoCopy(
  profile: PublicReviewerProfile,
  t: Awaited<ReturnType<typeof getTranslations<'reviewers'>>>
): { isExpert: boolean; title: string; description: string } {
  const isExpert = profile.profileKind !== 'rate_member';
  const safeExpertDomainHost = isExpert
    ? resolveSafeExpertDomainHost(profile.expertSource?.domain)
    : null;
  const title = isExpert
    ? t('metaExpertTitle', { name: profile.displayName })
    : t('metaMemberTitle', { name: profile.displayName });
  const cleanBio = cleanJsonLdText(profile.bio, 240);
  const description =
    cleanBio ||
    (isExpert
      ? safeExpertDomainHost
        ? t('metaExpertDescription', {
            name: profile.displayName,
            domain: safeExpertDomainHost,
          })
        : t('metaExpertDescriptionNoDomain', { name: profile.displayName })
      : t('metaMemberDescription', { name: profile.displayName }));
  return { isExpert, title, description };
}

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

  const safeSlug = isValidReviewerSlug(profile.slug) ? profile.slug : slug;
  const { isExpert, title, description } = buildReviewerSeoCopy(profile, t);
  const alternates = buildHreflangAlternates(
    `/reviewers/${encodeURIComponent(safeSlug)}`
  );
  const safeAvatarUrl = sanitizePublicHttpsUrl(profile.avatarUrl);
  const ogImage = safeAvatarUrl
    ? {
        url: safeAvatarUrl,
        alt: cleanJsonLdText(profile.displayName, 160) || 'Rate.vn',
      }
    : SHARE_IMAGE;
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
    type: (isExpert ? 'website' : 'profile') as 'website' | 'profile',
    title,
    description,
    images: [ogImage],
  };

  return {
    title,
    description,
    alternates,
    robots: buildRobotsMetadata(),
    openGraph,
    twitter: {
      ...defaultTwitterCard(ogImage),
      title,
      description,
    },
  };
}

export default async function ReviewerProfilePage({
  params,
}: {
  params: PageParams;
}) {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  if (!isValidReviewerSlug(slug)) {
    notFound();
  }

  const [profile, populatedCategorySlugs, t, tNav] = await Promise.all([
    getPublicReviewerProfile(slug),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
    getTranslations({ locale: lang, namespace: 'reviewers' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }).catch(() => null),
  ]);

  if (!profile) {
    notFound();
  }

  const claimEnabled =
    profile.profileKind === 'external_expert'
      ? await isExpertClaimEnabled().catch(() => false)
      : false;

  const safeSlug = isValidReviewerSlug(profile.slug) ? profile.slug : slug;
  const { title, description } = buildReviewerSeoCopy(profile, t);
  let homeLabel = lang === 'vi' ? 'Trang chủ' : lang === 'cs' ? 'Domů' : 'Home';
  if (tNav) {
    try {
      const translatedHome = tNav('home');
      if (translatedHome) homeLabel = translatedHome;
    } catch {
      // Keep locale fallback when nav translation is unavailable.
    }
  }

  const structuredData = buildReviewerProfileJsonLd({
    slug: safeSlug,
    locale: lang,
    displayName: profile.displayName,
    pageTitle: title,
    description,
    homeLabel,
    profileKind: profile.profileKind,
    hasExpertSource: Boolean(profile.expertSource),
    avatarUrl: profile.avatarUrl,
    bio: profile.bio,
    expertSourceName: profile.expertSource?.name,
    expertSourceDomain: profile.expertSource?.domain,
  });

  return (
    <ClientMessages scope="reviewers">
      <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
        <JsonLd data={structuredData} />
        <ReviewerProfileClient profile={profile} claimEnabled={claimEnabled} />
      </PageShell>
    </ClientMessages>
  );
}
