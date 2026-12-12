import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import BusinessOwnerDashboard from '@/components/business/BusinessOwnerDashboard';
import PageShell from '../components/page-shell';

export const dynamic = 'force-dynamic';

const METADATA_BY_LOCALE = {
  vi: {
    title: 'Cổng quản trị Doanh nghiệp | Rate.vn',
    description:
      'Đăng ký doanh nghiệp theo tên miền website, quản lý danh mục sản phẩm, dịch vụ, địa điểm liên kết và phản hồi đánh giá khách hàng trên Rate.vn.',
  },
  en: {
    title: 'Business Owner Dashboard | Rate.vn',
    description:
      'Register your business by official website domain, manage related products, services, and places, and reply officially to customer reviews on Rate.vn.',
  },
  cs: {
    title: 'Portál pro majitele firem | Rate.vn',
    description:
      'Zaregistrujte svou firmu podle oficiální webové domény, spravujte propojené produkty, služby a místa a odpovídejte na recenze zákazníků na Rate.vn.',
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

export default async function BusinessOwnerPortalPage({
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
      <BusinessOwnerDashboard locale={lang} />
    </PageShell>
  );
}
