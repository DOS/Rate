import { Suspense } from 'react';
import type { Metadata } from 'next';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import {
  SITE_URL,
  absoluteUrl,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import {
  getCachedInspectProductOrShopUrl,
  getCachedPopulatedCategorySlugs,
} from '@/server/rate';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import DeepInspectSsrFacade from '@/components/inspect/DeepInspectSsrFacade';
import LazyDeepInspectWorkspace from '@/components/inspect/LazyDeepInspectWorkspace';
import ClientMessages from '@/components/providers/ClientMessages';
import { SAMPLE_AUDIT_URLS } from '@/lib/inspect-samples';
import { isOriginCodeCandidate } from '@/lib/origin-code-verify';

const INSPECT_CANONICAL_URL = absoluteUrl('/inspect');
const INSPECT_WEBAPP_ID = `${INSPECT_CANONICAL_URL}#webapp`;
const INSPECT_SPEAKABLE_SELECTORS = ['h1', '.rate-scoreboard-dark p'] as const;
const INSPECT_FEATURE_LIST = [
  'Anti-fake-discount e-commerce URL price auditor',
  'Barcode, QR code, and GS1 product origin verifier',
  'Merchant trust and buyer review authenticity analyzer',
] as const;

// Reads searchParams, so it renders per request. The [locale] layout's
// generateStaticParams would otherwise make it static, and the searchParams
// read would then fail with DYNAMIC_SERVER_USAGE (DOS/Rate#491).
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const [{ locale }, sp] = await Promise.all([params, searchParams]);
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'inspect' });
  const title = t('metaTitle');
  const description = t('metaDescription');
  const canonicalUrl = INSPECT_CANONICAL_URL;
  const openGraph = {
    ...pageOpenGraph(lang, canonicalUrl),
    title,
    description,
  };
  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
    // Every query renders its own result page; only the tool itself is a
    // search result (DOS/Rate#746).
    ...(sp.q || sp.url ? { robots: { index: false, follow: true } } : {}),
  };
}

export default async function InspectPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale }, sp] = await Promise.all([params, searchParams]);
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const rawQ = sp.q ?? sp.url ?? '';
  const initialQuery = (Array.isArray(rawQ) ? rawQ[0] : rawQ)?.trim() || '';
  const skipServerLookup = isOriginCodeCandidate(initialQuery);

  // Without ?q= the workspace shows the first sample link. Inspect it here too,
  // so the result renders with the page instead of growing after hydration
  // and pushing the footer down (DOS/Rate#763). Raw IMEIs, 1D barcodes, and
  // non-URL QR payloads are verified client-side in the Origin tab and skip
  // server-side inspect lookups (DOS/Rate#4320, DOS/Rate#4331).
  // Run i18n bundles, inspect lookup, and populated category slugs concurrently (DOS/Rate#4513).
  const [t, tNav, initialInspection, populatedCategorySlugs] =
    await Promise.all([
      getTranslations({ locale: lang, namespace: 'inspect' }),
      getTranslations({ locale: lang, namespace: 'rate.nav' }),
      skipServerLookup
        ? Promise.resolve(null)
        : getCachedInspectProductOrShopUrl(
            initialQuery || SAMPLE_AUDIT_URLS[0]!.query
          ).catch(() => null),
      getCachedPopulatedCategorySlugs(),
    ]);

  const inspectDateModified = resolveJsonLdDateModified(
    STATIC_PAGE_LAST_MODIFIED['/inspect']
  );
  const webAppAlternateName = cleanJsonLdText(
    t('metaTitle').replace(/\s*\|\s*Rate\.vn\s*$/i, ''),
    200
  );
  const webAppDescription = cleanJsonLdText(t('metaDescription'), 500);
  const inspectWebApplicationNode: Record<string, unknown> = {
    '@type': 'WebApplication',
    '@id': INSPECT_WEBAPP_ID,
    url: INSPECT_CANONICAL_URL,
    name: 'Rate.vn Deep Inspect',
    ...(webAppAlternateName ? { alternateName: webAppAlternateName } : {}),
    ...(webAppDescription ? { description: webAppDescription } : {}),
    applicationCategory: 'ShoppingApplication',
    operatingSystem: 'Any',
    browserRequirements: 'Requires JavaScript',
    isAccessibleForFree: true,
    inLanguage: lang === 'en' ? 'en' : 'vi',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'VND',
    },
    featureList: [...INSPECT_FEATURE_LIST],
    provider: { '@id': `${SITE_URL}/#organization` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(inspectDateModified ? { dateModified: inspectDateModified } : {}),
  };

  return (
    <ClientMessages scope="inspect">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        {!initialQuery && (
          <StaticPageJsonLd
            locale={locale}
            type="WebPage"
            path="/inspect"
            namespace="inspect"
            titleKey="metaTitle"
            descriptionKey="metaDescription"
            breadcrumb
            breadcrumbLabel={tNav('inspect')}
            dateModified={inspectDateModified}
            speakableSelectors={INSPECT_SPEAKABLE_SELECTORS}
            mainEntityId={INSPECT_WEBAPP_ID}
            extraNodes={[inspectWebApplicationNode]}
          />
        )}
        <Suspense
          fallback={
            <div className="rate-island-fallback mx-auto w-full max-w-[1320px] px-[12px] py-[48px] text-center text-fg-secondary sm:px-[16px]">
              {t('loading')}
            </div>
          }
        >
          <LazyDeepInspectWorkspace
            initialQuery={initialQuery}
            initialInspection={initialInspection}
            locale={locale}
            ssrFallback={
              <DeepInspectSsrFacade
                initialQuery={initialQuery}
                initialInspection={initialInspection}
                locale={locale}
              />
            }
          />
        </Suspense>
        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
