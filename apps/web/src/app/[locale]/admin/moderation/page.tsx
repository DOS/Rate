import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import LazyPlaceModerationConsole from '@/components/admin/LazyPlaceModerationConsole';
import PageShell from '../../components/page-shell';

export const dynamic = 'force-dynamic';

const METADATA_BY_LOCALE = {
  vi: {
    title: 'Kiểm duyệt đánh giá, ảnh địa điểm & xác minh chủ sở hữu | Rate',
    description:
      'Bảng điều khiển nội bộ để kiểm duyệt đánh giá cộng đồng, ảnh địa điểm và xác minh quyền sở hữu doanh nghiệp trên Rate.',
  },
  en: {
    title: 'Reviews, Place Photos & Owner Claims Moderation | Rate',
    description:
      'Internal moderation console for reviewing community reviews, place photos, and business ownership claims on Rate.',
  },
} as const;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const copy = METADATA_BY_LOCALE[lang];
  return {
    title: copy.title,
    description: copy.description,
    robots: { index: false, follow: false },
  };
}

export default async function AdminModerationPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  let populatedCategorySlugs: string[] = [];
  try {
    populatedCategorySlugs = await getCachedPopulatedCategorySlugs();
  } catch {
    populatedCategorySlugs = [];
  }

  return (
    <PageShell
      locale={lang}
      footerTop={false}
      populatedCategorySlugs={populatedCategorySlugs}
    >
      <LazyPlaceModerationConsole locale={lang} />
    </PageShell>
  );
}
