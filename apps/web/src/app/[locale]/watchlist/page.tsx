import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import {
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import WatchlistWorkspace from '@/components/watchlist/WatchlistWorkspace';
import ClientMessages from '@/components/providers/ClientMessages';
import { withoutSpecSheet } from '@/lib/hero-products';
import { withFormattedDisplayName } from '@/lib/product-display-title';

// Cached after the first request, refreshed every 5 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 300;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'watchlist' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: {
      canonical: 'https://rate.vn/watchlist',
    },
    // A personal list kept in the browser: a crawler only ever sees the empty
    // state, so it is not worth indexing. Links on it are still followed
    // (DOS/Rate#2255).
    robots: { index: false, follow: true },
  };
}

export function loadWatchlistCatalogProducts(
  readProducts: typeof getCachedMasterProducts = getCachedMasterProducts
) {
  return readProducts({
    categorySlug: 'all',
    limit: 100,
  });
}

export default async function WatchlistPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  // No empty fallback: it would be cached for the whole revalidate window. A
  // failed regeneration keeps the last good page instead (DOS/Rate#491).
  const [catalogProducts, populatedCategorySlugs] = await Promise.all([
    loadWatchlistCatalogProducts(),
    getCachedPopulatedCategorySlugs(),
  ]);

  const slimCatalogProducts = catalogProducts.map(withoutSpecSheet);

  return (
    <ClientMessages scope="watchlist">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <WatchlistWorkspace
          catalogProducts={slimCatalogProducts.map((p) =>
            withFormattedDisplayName(p, locale, {
              categorySlug: getMasterProductCategorySlug(p),
            })
          )}
          locale={locale}
        />
        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
