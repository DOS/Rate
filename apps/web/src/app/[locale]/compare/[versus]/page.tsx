import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { CompareIcon } from '@/components/compare/CompareIcon';
import {
  getCachedCompareMasterProducts,
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '@/server/rate';
import {
  resolveVersusPlan,
  resolveVersusPlanResult,
} from '@/server/rate/item-compare';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { isBuildOrUnconfiguredRateEnv } from '@/lib/isr-guards';
import {
  canonicalVersusOrder,
  inPairOrder,
  isParseableVersusPair,
  versusAliasRedirect,
  versusHref,
} from '@/lib/item-compare';
import {
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import {
  formatListingPrice,
  resolveListingUnitSuffix,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { catalogRowSlug, type ItemCatalogRow } from '@/lib/item-directory';
import {
  getItemSlugsFor,
  getItemSlugsForResult,
} from '@/server/rate/item-directory';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildCompareVersusWebPageNode,
  buildDatasetJsonLd,
  buildOgTruthCardImage,
  cleanJsonLdText,
  defaultOpenGraph,
  defaultTwitterCard,
  fitNamesTitle,
  fitTitle,
  fitDescription,
  normalizeCanonicalSiteUrl,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../../components/page-shell';
import LazyCompareWorkspace from '@/components/compare/LazyCompareWorkspace';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import { LazyVersusInteractiveScoreboard as VersusInteractiveScoreboard } from '@/components/compare/LazyVersusInteractiveScoreboard';
import LazyVersusAiTimingVerdict from '@/components/compare/LazyVersusAiTimingVerdict';
import VersusScoreboardSsrFacade from '@/components/compare/VersusScoreboardSsrFacade';
import { LazyVersusMatchupSwitcher as VersusMatchupSwitcher } from '@/components/compare/LazyVersusMatchupSwitcher';
import CompareMessages from '@/components/compare/CompareMessages';
import JsonLd from '@/components/seo/JsonLd';
import {
  withCompactVersusScoreProduct,
  withCompareCandidateDto,
  withCompareWorkspaceProductDto,
} from '@/lib/compare-candidate-dto';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';

export const revalidate = 1800;

const VERSUS_CANDIDATE_LIMIT = 24;

async function resolveVersusPlanForIsr(
  slugA: string,
  slugB: string
): Promise<Awaited<ReturnType<typeof resolveVersusPlan>>> {
  if (typeof resolveVersusPlanResult === 'function') {
    const result = await resolveVersusPlanResult(slugA, slugB);
    if (result?.degraded === true && !isBuildOrUnconfiguredRateEnv()) {
      throw new RateDataUnavailableError('versus route plan', {
        message: 'item versus plan lookup degraded during ISR revalidation',
      });
    }
    return result?.plan ?? null;
  }
  return resolveVersusPlan(slugA, slugB);
}

async function resolveVersusItemSlugsForIsr(
  slugs: readonly string[]
): Promise<Record<string, string> | null> {
  if (typeof getItemSlugsForResult === 'function') {
    const result = await getItemSlugsForResult(slugs);
    if (result?.degraded === true && !isBuildOrUnconfiguredRateEnv()) {
      throw new RateDataUnavailableError('versus item slugs', {
        message: 'item slug directory lookup degraded during ISR revalidation',
      });
    }
    return result?.slugs ?? null;
  }
  return getItemSlugsFor(slugs);
}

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
    return {
      title: `${tNotFound('title')} | Rate`,
      robots: { index: false, follow: false },
    };
  };
  const parsed = parseVersusSlugs(versus);
  if (!parsed) {
    return notFoundMeta();
  }

  // RATE_ITEM_MODEL on: the Item pair is the page (DOS/Rate#1156).
  // The Item lookup is exact: the slugs go as typed, each side falling back
  // to lower case (DOS/Rate#1383).
  const asTyped = parseVersusSlugs(versus, true) ?? parsed;
  const plan = await resolveVersusPlanForIsr(asTyped[0], asTyped[1]);
  if (plan?.kind === 'redirect') {
    return {
      alternates: {
        canonical: normalizeCanonicalSiteUrl(plan.to.split('?')[0]),
      },
    };
  }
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
    twitter: {
      ...defaultTwitterCard(ogImage),
      title: fullTitle,
      description,
    },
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
    product: Pick<
      ItemCatalogRow,
      | 'slug'
      | 'item_slug'
      | 'name'
      | 'model'
      | 'category_id'
      | 'metadata'
      | 'specifications'
    >;
  }>,
  canonicalPath?: string
) {
  const cleanNameA = cleanJsonLdText(nameA, 120);
  const cleanNameB = cleanJsonLdText(nameB, 120);
  const listId =
    typeof canonicalPath === 'string' && canonicalPath.trim()
      ? `${normalizeCanonicalSiteUrl(canonicalPath)}#itemlist`
      : undefined;
  const itemListElement: Array<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly url: string;
  }> = [];
  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i += 1) {
      if (!Object.hasOwn(entries, i)) continue;
      const entry = entries[i];
      if (!entry || typeof entry !== 'object' || !entry.product) continue;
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
      const canonicalUrl = normalizeCanonicalSiteUrl(`${SITE_URL}${href}`);
      const cleanEntryName = cleanJsonLdText(entry.name, 200);
      itemListElement.push({
        '@type': 'ListItem',
        position: itemListElement.length + 1,
        name: cleanEntryName,
        url: canonicalUrl,
      });
    }
  }
  return {
    '@type': 'ItemList' as const,
    ...(listId ? { '@id': listId } : {}),
    name: `${cleanNameA} vs ${cleanNameB}`,
    numberOfItems: itemListElement.length,
    itemListElement,
  };
}

const HOME_BREADCRUMB_FALLBACK: Record<'vi' | 'en', string> = {
  vi: 'Trang chủ',
  en: 'Home',
};

const COMPARE_BREADCRUMB_FALLBACK: Record<'vi' | 'en', string> = {
  vi: 'So sánh',
  en: 'Compare',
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

function sanitizeFacadePeerPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE ? normalized : 0;
}

function formatFacadePeerPriceBadge(
  value: unknown,
  options: {
    readonly currency?: string | null;
    readonly categorySlug?: string | null;
    readonly locale?: string | null;
  }
): string {
  const currency = resolveListingPriceCurrency({
    categorySlug: options.categorySlug,
    currency: options.currency,
  });
  const num = sanitizeFacadePeerPriceVnd(value, currency);
  if (num <= 0) return 'N/A';
  if (currency === 'PCT') {
    return formatListingPrice(num, 'PCT', options.locale, {
      categorySlug: options.categorySlug,
      includeUnitSuffix: false,
    });
  }
  const suffix = resolveListingUnitSuffix(
    'VND',
    options.categorySlug,
    options.locale
  );
  if (num >= 1_000_000) {
    return `${Math.max(1, Math.round(num / 1_000_000))}M${suffix}`;
  }
  if (num < 1_000) {
    return `${num}${suffix}`;
  }
  return `${Math.max(1, Math.round(num / 1_000))}K${suffix}`;
}

function lookupFacadeOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || typeof map !== 'object' || !slug) return undefined;
  try {
    if (!Object.hasOwn(map, slug)) return undefined;
    const val = map[slug];
    return typeof val === 'string' && val ? val : undefined;
  } catch {
    return undefined;
  }
}

function buildFacadePeerItemSlugMap(
  peers: readonly ItemCatalogRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  if (itemSlugBySlug) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        if (slug === '__proto__') {
          Object.defineProperty(map, slug, {
            value: itemSlug,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else {
          map[slug] = itemSlug;
        }
      }
    }
  }
  for (const peer of peers) {
    if (!peer || typeof peer.slug !== 'string' || !peer.slug) continue;
    if (
      typeof peer.item_slug === 'string' &&
      peer.item_slug &&
      !lookupFacadeOwnSlug(map, peer.slug)
    ) {
      if (peer.slug === '__proto__') {
        Object.defineProperty(map, peer.slug, {
          value: peer.item_slug,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        map[peer.slug] = peer.item_slug;
      }
    }
  }
  return map;
}

function resolveFacadePeerSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (typeof slug !== 'string' || !slug) return '';
  const mapped = lookupFacadeOwnSlug(itemSlugBySlug, slug);
  return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
}

function isSameFacadePeerItem(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const sideA = resolveFacadePeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveFacadePeerSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return true;
  const rawItemA = lookupFacadeOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupFacadeOwnSlug(itemSlugBySlug, slugB);
  return Boolean(
    rawItemA && rawItemB && rawItemA.toLowerCase() === rawItemB.toLowerCase()
  );
}

function isValidFacadePeerPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (isSameFacadePeerItem(slugA, slugB, itemSlugBySlug)) return false;
  if (
    lookupFacadeOwnSlug(itemSlugBySlug, slugA)
      ?.toLowerCase()
      .includes('-vs-') ||
    lookupFacadeOwnSlug(itemSlugBySlug, slugB)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const sideA = resolveFacadePeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveFacadePeerSideSlug(slugB, itemSlugBySlug);
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

function resolveFacadeEffectivePeerSlugs(
  peers: readonly ItemCatalogRow[],
  requestedSlugA: string,
  requestedSlugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): { effectiveSlugA: string; effectiveSlugB: string } {
  const mergedMap = buildFacadePeerItemSlugMap(peers, itemSlugBySlug);
  const validSlugs = new Set(peers.map((p) => p.slug).filter(Boolean));
  const effectiveSlugA = validSlugs.has(requestedSlugA)
    ? requestedSlugA
    : ((requestedSlugA
        ? peers.find(
            (p) =>
              p.slug && isSameFacadePeerItem(p.slug, requestedSlugA, mergedMap)
          )?.slug
        : undefined) ??
      peers.find(
        (p) =>
          p.slug &&
          peers.some(
            (other) =>
              other.slug && isValidFacadePeerPair(p.slug, other.slug, mergedMap)
          )
      )?.slug ??
      peers[0]?.slug ??
      '');
  const effectiveSlugB =
    validSlugs.has(requestedSlugB) &&
    isValidFacadePeerPair(requestedSlugB, effectiveSlugA, mergedMap)
      ? requestedSlugB
      : ((requestedSlugB
          ? peers.find(
              (p) =>
                p.slug &&
                isSameFacadePeerItem(p.slug, requestedSlugB, mergedMap) &&
                isValidFacadePeerPair(p.slug, effectiveSlugA, mergedMap)
            )?.slug
          : undefined) ??
        peers.find(
          (p) =>
            p.slug && isValidFacadePeerPair(p.slug, effectiveSlugA, mergedMap)
        )?.slug ??
        '');
  return { effectiveSlugA, effectiveSlugB };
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
  const plan = await resolveVersusPlanForIsr(asTyped[0], asTyped[1]);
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

  const [compared, populatedCategorySlugs] = await Promise.all([
    getCachedCompareMasterProducts(pair.join(',')),
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs(),
  ]);

  if (compared.length < 2 || !compared[0] || !compared[1]) {
    notFound();
  }

  const [prodA, prodB] = inPairOrder(compared, pair);
  if (!prodA || !prodB) {
    notFound();
  }
  const catSlug = getMasterProductCategorySlug(prodA);
  const directory = await getCachedMasterProducts({
    categorySlug: catSlug,
    limit: VERSUS_CANDIDATE_LIMIT,
    sort: 'rating_desc',
  });
  const directorySlugs = new Set(directory.map((p) => p.slug));
  const mergedDirectory = [
    ...(directorySlugs.has(prodA.slug) ? [] : [prodA]),
    ...(directorySlugs.has(prodB.slug) ||
    getMasterProductCategorySlug(prodB) !== catSlug
      ? []
      : [prodB]),
    ...directory,
  ];
  // RATE_ITEM_MODEL on: in-app versus and product links name Items (DOS/Rate#1290, #1764).
  const itemSlugBySlug = await resolveVersusItemSlugsForIsr([
    ...compared.map((p) => p.slug),
    ...mergedDirectory.map((p) => p.slug),
  ]);
  const itemProdA = withFormattedDisplayName(
    attachVersusItemSlug(prodA, itemSlugBySlug),
    lang,
    { categorySlug: catSlug }
  );
  const itemProdB = withFormattedDisplayName(
    attachVersusItemSlug(prodB, itemSlugBySlug),
    lang,
    { categorySlug: getMasterProductCategorySlug(prodB) }
  );
  const localizedCategoryLabel = resolveLocalizedCategoryLabel(
    catSlug,
    (key) => t(key as Parameters<typeof t>[0]),
    tNav ? (key) => tNav(key as Parameters<typeof tNav>[0]) : null
  );
  const scoreA = scoreMasterProductForLeaderboard(itemProdA, 'combined');
  const scoreB = scoreMasterProductForLeaderboard(itemProdB, 'combined');
  const itemSlugProps = itemSlugBySlug ? { itemSlugBySlug } : {};
  // The picker and switcher rank and list the category-scoped directory using
  // slim DTOs; an added product gets its full sheet from the page the
  // selection navigates to (DOS/Rate#1515, DOS/Rate#4625).
  const candidateRows = mergedDirectory.map((p) =>
    withCompareCandidateDto(
      attachVersusItemSlug(
        withFormattedDisplayName(p, lang, {
          categorySlug: getMasterProductCategorySlug(p),
        }),
        itemSlugBySlug
      )
    )
  );
  const sameCategoryPeers = candidateRows.filter(
    (p) => p && getMasterProductCategorySlug(p) === catSlug
  );
  const resolvedPeerItemSlugBySlug = buildFacadePeerItemSlugMap(
    sameCategoryPeers,
    itemSlugBySlug
  );
  const {
    effectiveSlugA: facadeEffectiveSlugA,
    effectiveSlugB: facadeEffectiveSlugB,
  } = resolveFacadeEffectivePeerSlugs(
    sameCategoryPeers,
    scoreA.slug,
    scoreB.slug,
    resolvedPeerItemSlugBySlug
  );
  const canLaunchSwitcherFacade =
    sameCategoryPeers.length >= 2 &&
    isValidFacadePeerPair(
      facadeEffectiveSlugA,
      facadeEffectiveSlugB,
      resolvedPeerItemSlugBySlug
    );
  const facadeTargetHref = canLaunchSwitcherFacade
    ? versusHref(
        facadeEffectiveSlugA,
        facadeEffectiveSlugB,
        resolvedPeerItemSlugBySlug
      )
    : '';
  const facadeCurrentHref =
    scoreA.slug && scoreB.slug
      ? versusHref(scoreA.slug, scoreB.slug, resolvedPeerItemSlugBySlug)
      : '';
  const facadeIsDifferentFromCurrent = Boolean(
    facadeTargetHref && facadeTargetHref !== facadeCurrentHref
  );

  // Summary ItemList: each item links to its product page, which carries the
  // Product markup (DOS/Rate#1059). Linked from WebPage via @id (DOS/Rate#3748, #4132).
  const itemListSchema = buildVersusItemListSchema(
    itemProdA.name,
    itemProdB.name,
    [scoreA, scoreB],
    canonicalPath
  );
  const { '@context': _itemListContext, ...itemListNode } =
    itemListSchema as typeof itemListSchema & { readonly '@context'?: string };
  const canonicalUrl = normalizeCanonicalSiteUrl(canonicalPath);
  const breadcrumbId = `${canonicalUrl}#breadcrumb`;
  const versusTitle = `${itemProdA.name} vs ${itemProdB.name}`;
  const versusDescription = fitDescription(
    t('versusMetaDescription', {
      nameA: itemProdA.name,
      nameB: itemProdB.name,
    }),
    lang
  );
  const versusDateModified = resolveJsonLdDateModified(null, [
    itemProdA.updated_at,
    itemProdB.updated_at,
  ]);
  const webPageNode = buildCompareVersusWebPageNode({
    canonicalPath,
    name: versusTitle,
    description: versusDescription,
    locale: lang,
    mainEntityId: itemListNode['@id'],
    breadcrumbId,
    dateModified: versusDateModified,
    speakableSelectors: ['h1', '[data-testid="versus-verdict"]'],
  });
  const versusDataset = buildDatasetJsonLd({
    path: canonicalPath,
    name: versusTitle,
    description: versusDescription || versusTitle,
    locale: lang,
    dateModified: versusDateModified,
    keywords: [
      'head-to-head comparison',
      localizedCategoryLabel,
      itemProdA.name,
      itemProdB.name,
      '5-star verified consumer ratings',
    ],
    variableMeasured: [
      '5-star buyer rating',
      '5-star expert rating',
      'VND retail price',
      'Standardized category specifications',
    ],
  });
  const homeBreadcrumbLabel = safeNavLabel(
    tNav,
    'home',
    HOME_BREADCRUMB_FALLBACK[lang]
  );
  const compareBreadcrumbLabel = safeNavLabel(
    tNav,
    'compare',
    COMPARE_BREADCRUMB_FALLBACK[lang]
  );
  const breadcrumbNode = buildBreadcrumbListNode([
    {
      name: homeBreadcrumbLabel,
      item: SITE_URL,
    },
    {
      name: compareBreadcrumbLabel,
      item: `${SITE_URL}/compare`,
    },
    {
      name: versusTitle,
      item: absoluteUrl(canonicalPath),
    },
  ]);
  const compactScoreA = withCompactVersusScoreProduct(scoreA);
  const compactScoreB = withCompactVersusScoreProduct(scoreB);
  const workspaceProducts = [
    withCompareWorkspaceProductDto(itemProdA),
    withCompareWorkspaceProductDto(itemProdB),
  ];
  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [{ '@id': breadcrumbId, ...breadcrumbNode }] : []),
      webPageNode,
      itemListNode,
      ...(versusDataset ? [versusDataset] : []),
    ],
  };

  return (
    <CompareMessages>
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <ScrollReadingProgress />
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
            <nav
              aria-label={t('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[12px]"
            >
              <ol className="m-[0px]! flex list-none! flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                  >
                    {homeBreadcrumbLabel}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li>
                  <IntentLink
                    href="/compare"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                  >
                    {compareBreadcrumbLabel}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {versusTitle}
                </li>
              </ol>
            </nav>

            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
              <Badge
                variant="brand"
                className="max-w-full px-[16px] py-[8px] text-[13px] font-bold whitespace-normal"
              >
                {/* 1V1 HEAD-TO-HEAD AUDIT */}
                {t('versusHeroBadge', { category: localizedCategoryLabel })}
              </Badge>
              <Button
                variant="outline"
                size="sm"
                wrap
                asChild
                className="min-h-[44px] sm:min-h-9"
              >
                <IntentLink href={`/leaderboard?cat=${catSlug}`}>
                  <CompareIcon name="trophy" aria-hidden="true" />
                  {t('viewCategoryLeaderboard')}
                </IntentLink>
              </Button>
            </div>

            <h1 className="mt-[0px]! mb-[8px]! text-[clamp(1.5rem,2.8vw,2.25rem)]! font-bold! text-fg-primary!">
              {scoreA.name} <span className="mx-[4px] text-ink-danger">vs</span>{' '}
              {scoreB.name}
            </h1>

            <VersusInteractiveScoreboard
              scoreA={compactScoreA}
              scoreB={compactScoreB}
              locale={locale}
              ssrFallback={
                <VersusScoreboardSsrFacade
                  scoreA={compactScoreA}
                  scoreB={compactScoreB}
                  locale={locale}
                />
              }
            />

            <LazyVersusAiTimingVerdict
              itemA={{
                slug: scoreA.slug,
                name: scoreA.name,
                brand: scoreA.brand,
                categorySlug: scoreA.categorySlug,
                categoryPath: scoreA.categoryPath,
                thumbnail: scoreA.thumbnail || null,
                minPrice: Number.isFinite(scoreA.minPrice)
                  ? scoreA.minPrice
                  : 0,
                entityType: scoreA.product?.entity_type,
                currency: resolveListingPriceCurrency({
                  master: scoreA.product,
                  categorySlug: scoreA.categorySlug,
                }),
              }}
              itemB={{
                slug: scoreB.slug,
                name: scoreB.name,
                brand: scoreB.brand,
                categorySlug: scoreB.categorySlug,
                categoryPath: scoreB.categoryPath,
                thumbnail: scoreB.thumbnail || null,
                minPrice: Number.isFinite(scoreB.minPrice)
                  ? scoreB.minPrice
                  : 0,
                entityType: scoreB.product?.entity_type,
                currency: resolveListingPriceCurrency({
                  master: scoreB.product,
                  categorySlug: scoreB.categorySlug,
                }),
              }}
              locale={locale}
            />

            {canLaunchSwitcherFacade && (
              <VersusMatchupSwitcher
                currentSlugA={scoreA.slug}
                currentSlugB={scoreB.slug}
                categorySlug={catSlug}
                categoryLabel={localizedCategoryLabel}
                catalogCandidates={candidateRows}
                locale={locale}
                {...itemSlugProps}
              >
                <Card
                  data-testid="versus-matchup-switcher"
                  data-switching="false"
                  aria-busy={false}
                  className="mt-[12px] border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px] opacity-100 transition-opacity duration-150 motion-reduce:transition-none"
                >
                  <form>
                    <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                      <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
                        <CompareIcon
                          name="lightningCharge"
                          aria-hidden="true"
                          className="shrink-0"
                        />
                        <span>{t('switcherTitle')}</span>
                      </div>
                      <span className="text-[13px] text-fg-secondary">
                        {t('switcherPeerCount', {
                          count: sameCategoryPeers.length,
                        })}{' '}
                        <span className="font-medium text-ink-info!">
                          {localizedCategoryLabel}
                        </span>
                      </span>
                    </div>

                    <div className="grid grid-cols-1 items-center gap-[8px] md:grid-cols-2 lg:grid-cols-12">
                      <div className="min-w-0 lg:col-span-5">
                        <Select
                          size="sm"
                          aria-label={t('selectDeviceAAria')}
                          data-versus-select="a"
                          defaultValue={facadeEffectiveSlugA}
                          className="min-h-[44px] py-[6px] sm:min-h-9"
                        >
                          {sameCategoryPeers.map((peer) => {
                            const peerCurrency = resolveListingPriceCurrency({
                              categorySlug: catSlug,
                              master: peer,
                            });
                            return (
                              <option
                                key={`a-${peer.slug}`}
                                value={peer.slug}
                                disabled={
                                  !isValidFacadePeerPair(
                                    peer.slug,
                                    facadeEffectiveSlugB,
                                    resolvedPeerItemSlugBySlug
                                  )
                                }
                              >
                                [A] {peer.name} (
                                {formatFacadePeerPriceBadge(peer.min_price, {
                                  currency: peerCurrency,
                                  categorySlug: catSlug,
                                  locale: lang,
                                })}
                                )
                              </option>
                            );
                          })}
                        </Select>
                      </div>

                      <div className="min-w-0 lg:col-span-5">
                        <Select
                          size="sm"
                          aria-label={t('selectDeviceBAria')}
                          data-versus-select="b"
                          defaultValue={facadeEffectiveSlugB}
                          className="min-h-[44px] py-[6px] sm:min-h-9"
                        >
                          {sameCategoryPeers.map((peer) => {
                            const peerCurrency = resolveListingPriceCurrency({
                              categorySlug: catSlug,
                              master: peer,
                            });
                            return (
                              <option
                                key={`b-${peer.slug}`}
                                value={peer.slug}
                                disabled={
                                  !isValidFacadePeerPair(
                                    peer.slug,
                                    facadeEffectiveSlugA,
                                    resolvedPeerItemSlugBySlug
                                  )
                                }
                              >
                                [B] {peer.name} (
                                {formatFacadePeerPriceBadge(peer.min_price, {
                                  currency: peerCurrency,
                                  categorySlug: catSlug,
                                  locale: lang,
                                })}
                                )
                              </option>
                            );
                          })}
                        </Select>
                      </div>

                      <div className="md:col-span-2 lg:col-span-2">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          wrap
                          disabled={!facadeIsDifferentFromCurrent}
                          className="min-h-[44px] w-full sm:min-h-9"
                        >
                          {t('launch1v1Btn')}
                        </Button>
                      </div>
                    </div>
                  </form>
                </Card>
              </VersusMatchupSwitcher>
            )}
          </div>
        </section>

        <section className="min-w-0 max-w-full overflow-x-clip bg-elevated py-[48px]!">
          <div className="mx-auto w-full min-w-0 max-w-[1320px] px-[12px] sm:px-[16px]">
            <LazyCompareWorkspace
              initialProducts={workspaceProducts}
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
    </CompareMessages>
  );
}
