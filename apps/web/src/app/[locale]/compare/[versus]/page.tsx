import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { BsTrophy } from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import {
  getCachedCompareMasterProducts,
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '@/server/rate';
import { resolveVersusPlan } from '@/server/rate/item-compare';
import {
  canonicalVersusOrder,
  inPairOrder,
  versusAliasRedirect,
} from '@/lib/item-compare';
import { catalogRowSlug, type ItemCatalogRow } from '@/lib/item-directory';
import { getItemSlugsFor } from '@/server/rate/item-directory';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildCompareEntityItemNode,
  buildOgTruthCardImage,
  cleanJsonLdText,
  defaultOpenGraph,
  defaultTwitterCard,
  fitNamesTitle,
  fitTitle,
  fitDescription,
} from '@/lib/seo';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import PageShell from '../../components/page-shell';
import CompareWorkspace from '@/components/compare/CompareWorkspace';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import VersusInteractiveScoreboard from '@/components/compare/VersusInteractiveScoreboard';
import VersusMatchupSwitcher from '@/components/compare/VersusMatchupSwitcher';
import ClientMessages from '@/components/providers/ClientMessages';
import JsonLd from '@/components/seo/JsonLd';
import { withScoringSpecs } from '@/lib/hero-products';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';

export const revalidate = 60;

// Nothing is prerendered at build; each versus renders on its first request.
export function generateStaticParams(): { versus: string }[] {
  return [];
}

interface VersusPageProps {
  params: Promise<{ locale: string; versus: string }>;
}

/**
 * The two slugs of a versus URL, lower-cased, or with their case kept for the
 * catalogue lookup (Item slugs are matched exactly, DOS/Rate#1383).
 */
export function parseVersusSlugs(
  rawVersus: string,
  keepCase = false
): [string, string] | null {
  if (typeof rawVersus !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawVersus).trim();
  } catch {
    return null;
  }
  const cleaned = keepCase ? decoded : decoded.toLowerCase();
  const parts = cleaned.split('-vs-');
  if (parts.length !== 2) return null;
  const slugA = parts[0]?.trim() || '';
  const slugB = parts[1]?.trim() || '';
  if (!slugA || !slugB || slugA === slugB) return null;
  return [slugA, slugB];
}

export async function generateMetadata({
  params,
}: VersusPageProps): Promise<Metadata> {
  const { locale, versus } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'compare' });
  // Both cases below render the 404 page, so they are titled as one
  // (DOS/Rate#877).
  const notFoundMeta = async (): Promise<Metadata> => {
    const tNotFound = await getTranslations({
      locale: lang,
      namespace: 'errors.notFound',
    });
    return { title: `${tNotFound('title')} | Rate.vn` };
  };
  const parsed = parseVersusSlugs(versus);
  if (!parsed) {
    return notFoundMeta();
  }

  // RATE_ITEM_MODEL on: the Item pair is the page (DOS/Rate#1156).
  // The Item lookup is exact: the slugs go as typed, each side falling back
  // to lower case (DOS/Rate#1383).
  const asTyped = parseVersusSlugs(versus, true) ?? parsed;
  const plan = await resolveVersusPlan(asTyped[0], asTyped[1]);
  if (plan && plan.kind !== 'render') {
    return notFoundMeta();
  }
  // Master-product route: the canonical order, whichever way the URL named
  // the pair (the other order 308s there, #1367).
  const pair = plan
    ? [plan.slugA, plan.slugB]
    : canonicalVersusOrder(parsed[0], parsed[1]);
  const compared = await getCachedCompareMasterProducts(pair.join(','));
  const [a, b] = inPairOrder(compared, pair);
  if (!a || !b) {
    return notFoundMeta();
  }

  const canonicalVersusSlug = plan
    ? plan.canonical.replace(/^\/compare\//, '')
    : `${pair[0]}-vs-${pair[1]}`;
  const canonicalUrl = plan
    ? `https://rate.vn${plan.canonical}`
    : `https://rate.vn/compare/${canonicalVersusSlug}`;
  const nameA = formatProductDisplayTitle(a, lang, {
    categorySlug: getMasterProductCategorySlug(a),
  });
  const nameB = formatProductDisplayTitle(b, lang, {
    categorySlug: getMasterProductCategorySlug(b),
  });
  const fullTitle = t('versusMetaTitle', { nameA, nameB });
  // Both names first; the fixed text, then the site name, give way to fit a
  // search result (DOS/Rate#777). The share card keeps the full title.
  const title = fitTitle(
    [
      fullTitle,
      t('versusMetaTitleShort', { nameA, nameB }),
      // Each name is cut to its own share, so neither side disappears
      // (DOS/Rate#2252).
      fitNamesTitle([nameA, nameB], undefined, lang),
    ],
    undefined,
    lang
  );
  const description = fitDescription(
    t('versusMetaDescription', {
      nameA,
      nameB,
    }),
    lang
  );
  const ogImage = buildOgTruthCardImage({
    type: 'versus',
    versus: canonicalVersusSlug,
    locale: lang,
    alt: `${nameA} vs ${nameB}`,
  });

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      ...defaultOpenGraph(lang),
      title: fullTitle,
      description,
      url: canonicalUrl,
      images: [ogImage],
    },
    twitter: defaultTwitterCard(ogImage),
  };
}

export function attachVersusItemSlug<
  T extends { slug: string; item_slug?: string },
>(
  product: T,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): T & { item_slug?: string } {
  const mapped =
    itemSlugBySlug &&
    product.slug &&
    Object.hasOwn(itemSlugBySlug, product.slug)
      ? itemSlugBySlug[product.slug]
      : undefined;
  return typeof mapped === 'string' && mapped
    ? { ...product, item_slug: mapped }
    : product;
}

export function buildVersusItemListSchema(
  nameA: string,
  nameB: string,
  entries: ReadonlyArray<{
    name: string;
    brand?: string | null;
    userScore5?: number | null;
    authenticReviewCount?: number | null;
    product: Pick<
      ItemCatalogRow,
      | 'slug'
      | 'item_slug'
      | 'name'
      | 'model'
      | 'category_id'
      | 'metadata'
      | 'specifications'
    > & {
      entity_type?: string | null;
      brand?: string | null;
      thumbnail?: string | null;
      images?: readonly string[] | null;
      rating_score?: number | null;
      user_rating_weighted?: number | null;
      average_rating?: number | null;
      authentic_review_count?: number | null;
      total_reviews?: number | null;
    };
  }>
) {
  const cleanNameA = cleanJsonLdText(nameA, 120) || nameA;
  const cleanNameB = cleanJsonLdText(nameB, 120) || nameB;
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `${cleanNameA} vs ${cleanNameB}`,
    numberOfItems: entries.length,
    itemListElement: entries.map((entry, idx) => {
      const categorySlug = getMasterProductCategorySlug(entry.product);
      const href = getMasterProductHref({
        ...entry.product,
        slug: catalogRowSlug(entry.product),
        metadata: {
          ...(entry.product.metadata &&
          typeof entry.product.metadata === 'object' &&
          !Array.isArray(entry.product.metadata)
            ? entry.product.metadata
            : {}),
          category_slug: categorySlug,
        },
      });
      const cleanEntryName = cleanJsonLdText(entry.name, 200) || entry.name;
      const firstImage =
        typeof entry.product.thumbnail === 'string' && entry.product.thumbnail
          ? entry.product.thumbnail
          : Array.isArray(entry.product.images) &&
              typeof entry.product.images[0] === 'string'
            ? entry.product.images[0]
            : null;
      const ratingValue =
        entry.userScore5 ??
        entry.product.rating_score ??
        entry.product.user_rating_weighted ??
        entry.product.average_rating ??
        null;
      const reviewCount =
        entry.authenticReviewCount ??
        entry.product.authentic_review_count ??
        entry.product.total_reviews ??
        null;
      const itemNode = buildCompareEntityItemNode({
        name: cleanEntryName,
        url: `${SITE_URL}${href}`,
        entityType: entry.product.entity_type ?? null,
        categorySlug,
        brand: entry.brand ?? entry.product.brand ?? null,
        image: firstImage,
        ratingValue,
        reviewCount,
      });
      return {
        '@type': 'ListItem',
        position: idx + 1,
        name: itemNode.name || cleanEntryName,
        url: itemNode.url,
        item: itemNode,
      };
    }),
  };
}

const HOME_BREADCRUMB_FALLBACK: Record<'vi' | 'en' | 'cs', string> = {
  vi: 'Trang chủ',
  en: 'Home',
  cs: 'Domů',
};

const COMPARE_BREADCRUMB_FALLBACK: Record<'vi' | 'en' | 'cs', string> = {
  vi: 'So sánh',
  en: 'Compare',
  cs: 'Porovnat',
};

const COMPARE_CATEGORY_KEY_BY_SLUG: Readonly<Record<string, string>> = {
  smartphones: 'catSmartphones',
  tablets: 'catTablets',
  laptops: 'catLaptops',
  smartwatches: 'catSmartwatches',
  earbuds: 'catEarbuds',
  tvs: 'catTvs',
  'air-conditioners': 'catAirConditioners',
  refrigerators: 'catRefrigerators',
  'washing-machines': 'catWashingMachines',
  'air-purifiers': 'catAirPurifiers',
  'bank-savings': 'catBankSavings',
  'internet-telecom': 'catInternetTelecom',
  supplements: 'catSupplements',
  cosmetics: 'catCosmetics',
  'mother-baby': 'catMotherBaby',
  restaurants: 'catRestaurants',
  cafes: 'catCafes',
  hotels: 'catHotels',
  homestays: 'catHomestays',
  'dental-clinics': 'catDentalClinics',
  'gyms-fitness': 'catGymsFitness',
  'spas-aesthetics': 'catSpasAesthetics',
  'english-centers': 'catEnglishCenters',
  'credit-cards': 'catCreditCards',
  monitors: 'catMonitors',
  cameras: 'catCameras',
  'vps-hosting': 'catVpsHosting',
  'real-estate-projects': 'catRealEstateProjects',
  'real-estate-developers': 'catRealEstateDevelopers',
  'real-estate-contractors': 'catRealEstateContractors',
  'property-management': 'catPropertyManagement',
  chains: 'catChains',
  banks: 'catBanks',
  'bank-branches': 'catBankBranches',
  'hosting-providers': 'catHostingProviders',
  'telecom-providers': 'catTelecomProviders',
  'hospitals-clinics': 'catHospitalsClinics',
  schools: 'catSchools',
};

function resolveLocalizedCategoryLabel(
  catSlug: string,
  tCompare: (key: string) => string,
  tNav: ((key: string) => string) | null
): string {
  const compareKey = Object.hasOwn(COMPARE_CATEGORY_KEY_BY_SLUG, catSlug)
    ? COMPARE_CATEGORY_KEY_BY_SLUG[catSlug]
    : undefined;
  if (compareKey) {
    try {
      const resolved = tCompare(compareKey);
      if (typeof resolved === 'string' && resolved.trim()) {
        return resolved.trim();
      }
    } catch {
      // Fallback to nav translation or slug.
    }
  }
  if (tNav) {
    try {
      const resolved = tNav(catSlug);
      if (typeof resolved === 'string' && resolved.trim()) {
        return resolved.trim();
      }
    } catch {
      // Fallback to slug.
    }
  }
  return catSlug;
}

function safeNavLabel(
  tNav: ((key: 'home' | 'compare') => string) | null,
  key: 'home' | 'compare',
  fallback: string
): string {
  if (!tNav) return fallback;
  try {
    const resolved = tNav(key);
    return typeof resolved === 'string' && resolved.trim()
      ? resolved.trim()
      : fallback;
  } catch {
    return fallback;
  }
}

export default async function VersusComparePage({ params }: VersusPageProps) {
  const { locale, versus } = await params;
  setRequestLocale(locale);
  const parsed = parseVersusSlugs(versus);
  if (!parsed) {
    notFound();
  }
  const lang = normalizeRateLocale(locale);
  const [t, tNav] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'compare' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }).catch(() => null),
  ]);

  // RATE_ITEM_MODEL on: versus URLs name Items, an old variant pair 308s to
  // its Item pair and a same-Item pair is no versus (DOS/Rate#1156); off:
  // null, and the page is as before.
  // The Item lookup is exact: the slugs go as typed, each side falling back
  // to lower case (DOS/Rate#1383).
  const asTyped = parseVersusSlugs(versus, true) ?? parsed;
  const plan = await resolveVersusPlan(asTyped[0], asTyped[1]);
  if (plan?.kind === 'redirect') permanentRedirect(plan.to);
  if (plan?.kind === 'not_found') notFound();
  // One URL per pair, its slugs sorted: the other order, letter case or
  // encoding 308s there, on either route (#1367).
  const canonicalPath =
    plan?.kind === 'render'
      ? plan.canonical
      : `/compare/${canonicalVersusOrder(parsed[0], parsed[1]).join('-vs-')}`;
  const aliasHref = versusAliasRedirect(versus, canonicalPath);
  if (aliasHref) permanentRedirect(aliasHref);
  // The page shows the pair in the canonical order its metadata uses, also
  // when the URL was not redirected (a slug that is no plain catalogue slug).
  const pair =
    plan?.kind === 'render'
      ? [plan.slugA, plan.slugB]
      : canonicalVersusOrder(parsed[0], parsed[1]);

  const [compared, directory, populatedCategorySlugs] = await Promise.all([
    getCachedCompareMasterProducts(pair.join(',')),
    getCachedMasterProducts({
      categorySlug: 'all',
      limit: 60,
      sort: 'rating_desc',
    }),
    getCachedPopulatedCategorySlugs(),
  ]);

  if (compared.length < 2 || !compared[0] || !compared[1]) {
    notFound();
  }

  const [prodA, prodB] = inPairOrder(compared, pair);
  if (!prodA || !prodB) {
    notFound();
  }
  // RATE_ITEM_MODEL on: in-app versus and product links name Items (DOS/Rate#1290, #1764).
  const itemSlugBySlug = await getItemSlugsFor([
    ...compared.map((p) => p.slug),
    ...directory.map((p) => p.slug),
  ]);
  const itemProdA = withFormattedDisplayName(
    attachVersusItemSlug(prodA, itemSlugBySlug),
    lang,
    { categorySlug: getMasterProductCategorySlug(prodA) }
  );
  const itemProdB = withFormattedDisplayName(
    attachVersusItemSlug(prodB, itemSlugBySlug),
    lang,
    { categorySlug: getMasterProductCategorySlug(prodB) }
  );
  const catSlug = getMasterProductCategorySlug(itemProdA);
  const localizedCategoryLabel = resolveLocalizedCategoryLabel(
    catSlug,
    (key) => t(key as Parameters<typeof t>[0]),
    tNav ? (key) => tNav(key as Parameters<typeof tNav>[0]) : null
  );
  const scoreA = scoreMasterProductForLeaderboard(itemProdA, 'combined');
  const scoreB = scoreMasterProductForLeaderboard(itemProdB, 'combined');
  const itemSlugProps = itemSlugBySlug ? { itemSlugBySlug } : {};
  // The picker and switcher rank and list the directory; an added product gets
  // its full sheet from the page the selection navigates to (DOS/Rate#1515).
  const scoredDirectory = directory.map(withScoringSpecs);
  const candidateRows = scoredDirectory.map((p) =>
    attachVersusItemSlug(
      withFormattedDisplayName(p, lang, {
        categorySlug: getMasterProductCategorySlug(p),
      }),
      itemSlugBySlug
    )
  );

  // Summary ItemList: each item links to its product page, which carries the
  // Product markup (DOS/Rate#1059).
  const itemListSchema = buildVersusItemListSchema(
    itemProdA.name,
    itemProdB.name,
    [scoreA, scoreB]
  );
  const { '@context': _itemListContext, ...itemListNode } = itemListSchema;
  const breadcrumbNode = buildBreadcrumbListNode([
    {
      name: safeNavLabel(tNav, 'home', HOME_BREADCRUMB_FALLBACK[lang]),
      item: SITE_URL,
    },
    {
      name: safeNavLabel(tNav, 'compare', COMPARE_BREADCRUMB_FALLBACK[lang]),
      item: `${SITE_URL}/compare`,
    },
    {
      name: `${itemProdA.name} vs ${itemProdB.name}`,
      item: absoluteUrl(canonicalPath),
    },
  ]);
  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [...(breadcrumbNode ? [breadcrumbNode] : []), itemListNode],
  };

  return (
    <ClientMessages scope="compare">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={structuredData} />

        {/* DESIGN.md v3.0 1v1 Head-to-Head Hero Scoreboard */}
        <section
          className="rate-surface-dark rate-ink-on-dark border-b-[1px] border-solid border-[var(--rate-glass-border)] pt-[40px]! pb-[36px]! text-fg-primary"
          style={{
            background:
              'linear-gradient(135deg, #0b0d10 0%, #12161f 55%, #181c26 100%)',
          }}
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
              <Badge
                variant="brand"
                className="max-w-full px-[16px] py-[8px] text-[13px] font-bold whitespace-normal"
              >
                {/* 1V1 HEAD-TO-HEAD AUDIT */}
                {t('versusHeroBadge', { category: localizedCategoryLabel })}
              </Badge>
              <Button variant="outline" size="sm" wrap asChild>
                <Link href={`/leaderboard?cat=${catSlug}`}>
                  <BsTrophy aria-hidden="true" />
                  {t('viewCategoryLeaderboard')}
                </Link>
              </Button>
            </div>

            <h1 className="mt-[0px]! mb-[8px]! text-[clamp(1.5rem,2.8vw,2.25rem)]! font-bold! text-fg-primary!">
              {scoreA.name} <span className="mx-[4px] text-ink-danger">vs</span>{' '}
              {scoreB.name}
            </h1>

            <VersusInteractiveScoreboard
              scoreA={scoreA}
              scoreB={scoreB}
              locale={locale}
            />

            <VersusMatchupSwitcher
              currentSlugA={scoreA.slug}
              currentSlugB={scoreB.slug}
              categorySlug={catSlug}
              catalogCandidates={candidateRows}
              locale={locale}
              {...itemSlugProps}
            />
          </div>
        </section>

        <section className="bg-elevated py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <CompareWorkspace
              initialProducts={[itemProdA, itemProdB]}
              catalogCandidates={candidateRows}
              initialCategory={catSlug}
              hasExplicitSlugs={true}
              locale={locale}
              layout="versus"
              {...itemSlugProps}
            />
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
