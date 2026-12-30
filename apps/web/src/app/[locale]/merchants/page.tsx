import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  buildSummaryItemListNode,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ContentText from '@/components/elementary/ContentText';
import StarRating from '@/components/elementary/StarRating';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import {
  getCachedMerchantsList,
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
} from '@/server/rate';
import { withPublicReviewRisk } from '@/server/rate/api-handler';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import { evaluateMerchantTrustBadge } from '@/lib/merchant-trust-badge';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import {
  formatListingPrice,
  formatNumber,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import MerchantAvatar from '@/components/merchants/MerchantAvatar';
import { MerchantDirectoryIcon } from '@/components/merchants/MerchantDirectoryIcon';
import LazyMerchantDirectoryExplorer from '@/components/merchants/LazyMerchantDirectoryExplorer';
import type {
  MerchantDirectoryExplorerItem,
  MerchantDirectoryExplorerPage,
} from '@/components/merchants/MerchantDirectoryExplorer';
import styles from '@/components/merchants/MerchantDirectoryExplorer.module.css';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import { cn } from '@/lib/utils';
import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  MERCHANT_INITIAL_SSR_SIZE,
  getPopulatedMarketplacePlatforms,
  pageMerchantDirectory,
  summarizeMerchantDirectory,
  type MerchantDirectoryPage,
  type MerchantDirectoryReviewRiskBreakdown,
  type MultiSellerMarketplacePlatform,
} from '@/lib/merchant-directory';
import ClientMessages from '@/components/providers/ClientMessages';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';

// Cached: the page ships the unfiltered first page, and the explorer applies
// ?q= / ?platform= / ?official= / ?sort= in the browser through the
// directory API, so no request data is read here (DOS/Rate#560).
export const revalidate = 600;

const CURATED_HIGHLIGHTS_LIMIT = 8;
const ABOVE_THE_FOLD_EAGER_AVATAR_COUNT = 2;
const DEFERRED_MERCHANT_CARD_START_INDEX = 6;
const MAX_DIRECTORY_COUNT = 10_000_000;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MARKETPLACE_DISPLAY_LABELS: Readonly<
  Record<MultiSellerMarketplacePlatform, string>
> = {
  shopee: 'Shopee',
  lazada: 'Lazada',
  tiki: 'Tiki',
  tiktok: 'TikTok',
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale: rawLocale } = await params;
  const locale = normalizeRateLocale(rawLocale);
  const t = await getTranslations({ locale, namespace: 'merchants' });
  const canonicalUrl = 'https://rate.vn/merchants';
  const title = t('dirMetaTitle');
  const description = t('dirMetaDesc');
  const openGraph = {
    ...pageOpenGraph(locale, canonicalUrl),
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
  };
}

function parseServerFiniteNumber(value: unknown): number | null {
  if (
    value == null ||
    (typeof value !== 'number' && typeof value !== 'string')
  ) {
    return null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? (parsed === 0 ? 0 : parsed) : null;
  }
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
}

function clampServerScore100(value: number): number {
  const clamped = Math.min(100, Math.max(0, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

function sanitizeFacadeCount(value: unknown): number {
  const parsed = parseServerFiniteNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const clamped = Math.min(MAX_DIRECTORY_COUNT, Math.round(parsed));
  return clamped === 0 ? 0 : clamped;
}

function sanitizeFacadeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(value) || /\p{Cc}/u.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function getFacadeDosafeDisplay(merchant: MerchantDirectoryExplorerItem): {
  score: number;
  tone: MerchantRiskTone;
  statusKey: 'scamStatusClean' | 'scamStatusCaution' | 'scamStatusAlert';
} | null {
  if (merchant.dosafe_risk_known === false) return null;
  const parsedScore = parseServerFiniteNumber(merchant.dosafe_risk_score);
  if (parsedScore == null) return null;
  const rawDosafe = knownDosafeRiskScore({
    dosafe_risk_score: parsedScore,
    dosafe_risk_known: merchant.dosafe_risk_known,
  });
  if (rawDosafe == null) return null;
  const score = clampServerScore100(rawDosafe);
  const tone = merchantRiskTone(score);
  return {
    score,
    tone,
    statusKey:
      tone === 'good'
        ? 'scamStatusClean'
        : tone === 'warn'
          ? 'scamStatusCaution'
          : 'scamStatusAlert',
  };
}

function getFacadeReviewRiskDisplay(merchant: MerchantDirectoryExplorerItem): {
  score: number;
  tone: MerchantRiskTone;
} | null {
  const brk = merchant.review_risk_breakdown;
  if (!hasReviewRiskEvidence(brk)) return null;
  if (brk && brk.total_reviews !== undefined) {
    const count = parseServerFiniteNumber(brk.total_reviews);
    if (count == null || count <= 0) return null;
  }
  const parsedScore = parseServerFiniteNumber(merchant.review_risk_score);
  if (parsedScore == null) return null;
  const score = clampServerScore100(parsedScore);
  return {
    score,
    tone: merchantRiskTone(score),
  };
}

function getFacadeTrustDisplay(trustScore: unknown): {
  score: number;
  tier: 'high' | 'moderate' | 'risk';
} | null {
  const parsed = parseServerFiniteNumber(trustScore);
  if (parsed == null) return null;
  const score = clampServerScore100(parsed);
  if (score >= 80) return { score, tier: 'high' };
  if (score > 50) return { score, tier: 'moderate' };
  return { score, tier: 'risk' };
}

const MIN_FACADE_RETAIL_PRICE_VND = 1_000;

function sanitizeFacadePriceVnd(value: unknown): number | null {
  const raw = parseServerFiniteNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const sanitized = sanitizeCurrencyPriceValue(raw, null);
  if (
    sanitized <= 0 ||
    sanitized > MAX_VALID_VND_PRICE ||
    sanitized < MIN_FACADE_RETAIL_PRICE_VND
  ) {
    return null;
  }
  return sanitized === 0 ? 0 : sanitized;
}

function isNonRetailFacadeMerchant(
  merchant: MerchantDirectoryExplorerItem
): boolean {
  const platform =
    typeof merchant.platform === 'string'
      ? merchant.platform.trim().toLowerCase()
      : '';
  return (
    platform === 'bank' ||
    platform === 'banks' ||
    platform === 'bank-savings' ||
    platform === 'credit-cards' ||
    platform === 'utility' ||
    platform === 'telecom'
  );
}

function formatFacadePriceRange(
  merchant: MerchantDirectoryExplorerItem,
  locale: string
): string | null {
  if (isNonRetailFacadeMerchant(merchant)) return null;
  const rawMin = parseServerFiniteNumber(merchant.min_price);
  const rawMax = parseServerFiniteNumber(merchant.max_price);
  if (
    (rawMin != null && rawMin > 0 && rawMin < MIN_FACADE_RETAIL_PRICE_VND) ||
    (rawMax != null && rawMax > 0 && rawMax < MIN_FACADE_RETAIL_PRICE_VND)
  ) {
    return null;
  }
  const safeMin = sanitizeFacadePriceVnd(merchant.min_price);
  const safeMax = sanitizeFacadePriceVnd(merchant.max_price);
  if (safeMin == null && safeMax == null) return null;
  if (safeMin != null && safeMax != null) {
    const low = Math.min(safeMin, safeMax);
    const high = Math.max(safeMin, safeMax);
    return high > low
      ? `${formatListingPrice(low, null, locale)} - ${formatListingPrice(high, null, locale)}`
      : formatListingPrice(low, null, locale);
  }
  return formatListingPrice((safeMin ?? safeMax)!, null, locale);
}

function selectCuratedMerchantHighlights(
  items: readonly MerchantDirectoryExplorerItem[],
  maxItems = CURATED_HIGHLIGHTS_LIMIT
): MerchantDirectoryExplorerItem[] {
  return items.slice(0, maxItems);
}

function parseServerNonNegativeInt(value: unknown): number | null {
  const parsed = parseServerFiniteNumber(value);
  if (
    parsed == null ||
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_DIRECTORY_COUNT
  ) {
    return null;
  }
  return parsed === 0 ? 0 : parsed;
}

function sanitizeFacadeRatingStar(value: unknown): number | null {
  const parsed = parseServerFiniteNumber(value);
  if (parsed == null || parsed <= 0) return null;
  const clamped = Math.min(5, Math.max(0, parsed));
  return clamped === 0 ? 0 : clamped;
}

function projectFacadeReviewBreakdown(
  raw: unknown
): MerchantDirectoryReviewRiskBreakdown | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const totalReviews = sanitizeFacadeCount(
    Object.hasOwn(rec, 'total_reviews') ? rec.total_reviews : undefined
  );
  if (totalReviews <= 0) return undefined;
  return {
    total_reviews: totalReviews,
    authentic_count: sanitizeFacadeCount(
      Object.hasOwn(rec, 'authentic_count') ? rec.authentic_count : undefined
    ),
    coin_spam_count: sanitizeFacadeCount(
      Object.hasOwn(rec, 'coin_spam_count') ? rec.coin_spam_count : undefined
    ),
    seeding_fake_count: sanitizeFacadeCount(
      Object.hasOwn(rec, 'seeding_fake_count')
        ? rec.seeding_fake_count
        : undefined
    ),
  };
}

export function toPublicMerchantDirectoryPage(
  page: MerchantDirectoryPage
): MerchantDirectoryExplorerPage {
  return {
    matched: sanitizeFacadeCount(page.matched),
    offset: sanitizeFacadeCount(page.offset),
    items: page.items.map((m) => {
      const pub = withPublicReviewRisk(m);
      const rec = m as unknown as Record<string, unknown>;
      const rawDosafe =
        m.dosafe_risk_known !== false &&
        parseServerFiniteNumber(m.dosafe_risk_score) != null
          ? knownDosafeRiskScore(m)
          : null;
      const brk = m.review_risk_breakdown as { total_reviews?: unknown } | null;
      const parsedCount =
        brk &&
        typeof brk === 'object' &&
        'total_reviews' in brk &&
        brk.total_reviews !== undefined
          ? parseServerFiniteNumber(brk.total_reviews)
          : undefined;
      const reviewKnown =
        hasReviewRiskEvidence(brk) &&
        (parsedCount === undefined || (parsedCount != null && parsedCount > 0));
      const rawReview = reviewKnown
        ? parseServerFiniteNumber(pub.review_risk_score)
        : null;
      const rawRisk = parseServerFiniteNumber(pub.risk_score);
      const rawTrust = parseServerFiniteNumber(pub.trust_score);
      const safeUrl = sanitizeFacadeExternalUrl(pub.url);
      const safeLogoUrl = sanitizeMerchantLogoUrl(pub.logo_url);
      const rawMinPrice = parseServerFiniteNumber(pub.min_price);
      const rawMaxPrice = parseServerFiniteNumber(pub.max_price);
      const hasBogusTinyPrice =
        (rawMinPrice != null &&
          rawMinPrice > 0 &&
          rawMinPrice < MIN_FACADE_RETAIL_PRICE_VND) ||
        (rawMaxPrice != null &&
          rawMaxPrice > 0 &&
          rawMaxPrice < MIN_FACADE_RETAIL_PRICE_VND);
      const safeMinPrice = hasBogusTinyPrice
        ? null
        : sanitizeFacadePriceVnd(pub.min_price);
      const safeMaxPrice = hasBogusTinyPrice
        ? null
        : sanitizeFacadePriceVnd(pub.max_price);
      const slimBreakdown = projectFacadeReviewBreakdown(
        pub.review_risk_breakdown
      );
      const offerCount = Object.hasOwn(rec, 'offerCount')
        ? parseServerNonNegativeInt(rec.offerCount)
        : undefined;
      const activeFakeDiscountCount = Object.hasOwn(
        rec,
        'activeFakeDiscountCount'
      )
        ? parseServerNonNegativeInt(rec.activeFakeDiscountCount)
        : undefined;
      const fakeDiscountCount = Object.hasOwn(rec, 'fakeDiscountCount')
        ? parseServerNonNegativeInt(rec.fakeDiscountCount)
        : undefined;

      const pricingRisk = resolveMerchantPricingRisk(pub);
      const hasBaitWarning =
        (pub as { bait_price_warning?: unknown }).bait_price_warning === true ||
        rec.bait_price_warning === true;
      const projected: MerchantDirectoryExplorerItem = {
        id: typeof pub.id === 'string' ? pub.id : '',
        platform: typeof pub.platform === 'string' ? pub.platform : 'shopee',
        platform_shop_id:
          typeof pub.platform_shop_id === 'string' ? pub.platform_shop_id : '',
        name: typeof pub.name === 'string' ? pub.name : '',
        is_official: pub.is_official === true,
        rating_star: sanitizeFacadeRatingStar(pub.rating_star),
        follower_count: sanitizeFacadeCount(pub.follower_count),
        dosafe_risk_score:
          rawDosafe == null ? null : clampServerScore100(rawDosafe),
        ...(pricingRisk != null
          ? {
              pricing_risk_score: pricingRisk.score,
              pricing_risk: pricingRisk,
            }
          : {}),
        ...(hasBaitWarning ? { bait_price_warning: true } : {}),
        review_risk_score:
          rawReview == null ? null : clampServerScore100(rawReview),
        risk_score: rawRisk == null ? null : clampServerScore100(rawRisk),
        trust_score: rawTrust == null ? null : clampServerScore100(rawTrust),
        product_count: sanitizeFacadeCount(pub.product_count),
      };
      if (safeUrl !== null) projected.url = safeUrl;
      if (safeLogoUrl !== null) projected.logo_url = safeLogoUrl;
      if (safeMinPrice !== null) projected.min_price = safeMinPrice;
      if (safeMaxPrice !== null) projected.max_price = safeMaxPrice;
      if (slimBreakdown !== undefined) {
        projected.review_risk_breakdown = slimBreakdown;
      }
      if (offerCount !== undefined && offerCount !== null) {
        projected.offerCount = offerCount;
      }
      if (
        activeFakeDiscountCount !== undefined &&
        activeFakeDiscountCount !== null
      ) {
        projected.activeFakeDiscountCount = activeFakeDiscountCount;
      }
      if (fakeDiscountCount !== undefined && fakeDiscountCount !== null) {
        projected.fakeDiscountCount = fakeDiscountCount;
      }
      return projected;
    }),
  };
}

export default async function MerchantsDirectoryPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedLocale = normalizeRateLocale(locale);
  const canonicalUrl = `${SITE_URL}/merchants`;
  const [t, tNav, merchants, populatedCategorySlugs] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: 'merchants' }),
    getTranslations({ locale: resolvedLocale, namespace: 'rate.nav' }).catch(
      () => null
    ),
    getCachedMerchantsList(),
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs(),
  ]);

  // Only the first page and whole-directory stats go to the browser; the
  // explorer fetches further pages and exports from the directory API.
  // Strip internal dosafe_risk_known and baseline scores before RSC serialization
  // (matching /api/v1/rate/merchants/directory, DOS/Rate#1465, #1821).
  const initialPage = toPublicMerchantDirectoryPage(
    pageMerchantDirectory(
      merchants,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      0,
      MERCHANT_INITIAL_SSR_SIZE
    )
  );
  const summary = summarizeMerchantDirectory(merchants);
  const curatedHighlights = selectCuratedMerchantHighlights(
    initialPage.items,
    CURATED_HIGHLIGHTS_LIMIT
  );
  const platformCounts = new Map(Object.entries(summary.platformCounts));
  const marketplacePlatforms = getPopulatedMarketplacePlatforms(platformCounts);

  const merchantListItems = initialPage.items.slice(0, 15).map((m) => ({
    name: m.name,
    url: `${SITE_URL}/merchants/${encodeURIComponent(m.id)}`,
  }));
  const merchantsItemListNode =
    merchantListItems.length > 0
      ? buildSummaryItemListNode({
          name: t('dirHeroTitle'),
          description: t('dirHeroSubtitle'),
          items: merchantListItems,
          maxItems: 15,
        })
      : null;
  const hasMerchantItems = Boolean(
    merchantsItemListNode && merchantsItemListNode.numberOfItems > 0
  );
  const itemListId = `${canonicalUrl}#itemlist`;
  let homeLabel = resolvedLocale === 'vi' ? 'Trang chủ' : 'Home';
  if (tNav) {
    try {
      const translatedHome = tNav('home');
      if (translatedHome) homeLabel = translatedHome;
    } catch {
      // Keep locale fallback when nav translation is unavailable.
    }
  }
  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: homeLabel, item: SITE_URL },
      { name: t('breadcrumbMerchants'), item: canonicalUrl },
    ],
    canonicalUrl
  );
  const collectionName =
    cleanJsonLdText(t('dirMetaTitle'), 200) ||
    cleanJsonLdText(t('dirHeroTitle'), 200) ||
    cleanJsonLdText(t('breadcrumbMerchants'), 200);
  const collectionDescription = cleanJsonLdText(t('dirMetaDesc'), 500);
  const merchantsSpeakable = buildSpeakableSpecification([
    'h1',
    '.hero-banner p',
  ]);
  const collectionPageNode = {
    '@type': 'CollectionPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    ...(collectionName ? { name: collectionName } : {}),
    ...(collectionDescription ? { description: collectionDescription } : {}),
    inLanguage: resolvedLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumbNode?.['@id']
      ? { breadcrumb: { '@id': breadcrumbNode['@id'] } }
      : {}),
    ...(merchantsSpeakable ? { speakable: merchantsSpeakable } : {}),
    ...(hasMerchantItems ? { mainEntity: { '@id': itemListId } } : {}),
  };
  const merchantsStructuredData = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(breadcrumbNode ? [breadcrumbNode] : []),
      collectionPageNode,
      ...(hasMerchantItems && merchantsItemListNode
        ? [{ '@id': itemListId, ...merchantsItemListNode }]
        : []),
    ],
  };

  return (
    <ClientMessages scope="merchants">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={merchantsStructuredData} />
        <div className="hero-banner rate-surface-dark rate-ink-on-dark relative overflow-hidden border-b-[1px] border-solid border-[var(--rate-glass-border)] bg-elevated py-[16px]! text-fg-primary md:py-[20px]!">
          <div className="relative z-1 mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <nav
              aria-label={t('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[6px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline sm:min-h-[24px] lg:min-h-0"
                  >
                    {t('breadcrumbHome')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {t('breadcrumbMerchants')}
                </li>
              </ol>
            </nav>
            <div className="flex flex-col gap-[10px] md:flex-row md:items-center md:justify-between">
              <div className="min-w-0 text-left">
                <h1 className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.2]! font-bold! tracking-[-0.02em]! text-fg-primary! md:text-[26px]!">
                  {t('dirHeroTitle')}
                </h1>
                <p className="mb-[6px]! max-w-[720px] text-[14px]! leading-[1.5]! text-fg-secondary!">
                  {t('dirHeroSubtitle')}
                </p>
                <div className="rate-tabular flex flex-wrap items-center gap-x-[8px] gap-y-[2px] text-[13px] text-fg-secondary">
                  <span>
                    <strong className="text-fg-primary">{summary.total}</strong>{' '}
                    {t('merchantsUnit')}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    <strong className="text-fg-primary">
                      {summary.official}
                    </strong>{' '}
                    {t('lookupOfficialStatLabel')}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    <strong
                      className="text-fg-primary"
                      data-testid="merchant-safe-count"
                    >
                      {summary.safe}
                    </strong>{' '}
                    {t('lookupSafeStatLabel')}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
                <Button
                  variant="primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <IntentLink href="/inspect">
                    <MerchantDirectoryIcon name="search" />
                    {t('inspectUrlBtn')}
                  </IntentLink>
                </Button>
              </div>
            </div>
          </div>
        </div>

        <section className="bg-canvas py-[20px]! md:py-[28px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <LazyMerchantDirectoryExplorer
              initialPage={initialPage}
              summary={summary}
              locale={locale}
            >
              <div>
                {/* Search-First Lookup & Marketplace Controls (SSR facade) */}
                <Card
                  className="mb-[20px] p-[16px] shadow-xs sm:p-[20px]"
                  data-merchant-directory-controls=""
                >
                  <div className="grid grid-cols-1 items-center gap-[12px] md:grid-cols-2 lg:grid-cols-12">
                    {/* Search Input */}
                    <div className="md:col-span-2 lg:col-span-6">
                      <div className="relative flex items-center">
                        <MerchantDirectoryIcon
                          name="search"
                          className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
                        />
                        <Input
                          type="search"
                          className="min-h-[44px] pl-[36px] sm:min-h-10"
                          placeholder={t('searchPlaceholder')}
                          defaultValue=""
                          aria-label={t('searchPlaceholder')}
                        />
                      </div>
                    </div>

                    {/* Sort Select */}
                    <div className="lg:col-span-3">
                      <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
                        <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                          <MerchantDirectoryIcon name="sortDown" />
                          <span>{t('sortLabel')}</span>
                        </span>
                        <Select
                          size="sm"
                          className="min-h-[44px] rounded-none border-0 py-[6px] focus:outline-none focus-visible:outline-none sm:min-h-9"
                          defaultValue="trust_desc"
                          aria-label={t('sortLabel')}
                          data-merchant-control="sort-select"
                        >
                          <option value="trust_desc">{t('sortTrust')}</option>
                          <option value="products_desc">
                            {t('sortProducts')}
                          </option>
                          <option value="seeding_asc">
                            {t('sortSeeding')}
                          </option>
                          <option value="followers_desc">
                            {t('sortFollowers')}
                          </option>
                        </Select>
                      </div>
                    </div>

                    {/* Status Count */}
                    <div className="flex flex-wrap items-center gap-[8px] lg:col-span-3 lg:justify-end">
                      <span
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                        className="text-[13px] text-fg-secondary"
                      >
                        {t('showingCount')}{' '}
                        <strong className="text-fg-primary">
                          {curatedHighlights.length}
                        </strong>{' '}
                        {t('ofCount')} {summary.total} {t('merchantsUnit')}
                      </span>
                    </div>
                  </div>

                  {/* Real Marketplaces Only + Collapsible Secondary Filters */}
                  <div className="mt-[10px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                    <div
                      className={cn(
                        scrollStyles.scrollFadeX,
                        scrollStyles.scrollFadeRail,
                        'flex w-full flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] [scrollbar-width:thin]'
                      )}
                      role="group"
                      aria-label={t('platformFilterAria')}
                      data-merchant-control="platform-group"
                    >
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
                        aria-pressed={true}
                        data-merchant-control="platform"
                        data-merchant-control-index="0"
                      >
                        {t('allPlatforms')} ({summary.total})
                      </Button>
                      {marketplacePlatforms.map((p, idx) => {
                        const count = platformCounts.get(p) ?? 0;
                        return (
                          <Button
                            key={p}
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-[44px] shrink-0 gap-[6px] whitespace-nowrap sm:min-h-9"
                            aria-pressed={false}
                            data-merchant-control="platform"
                            data-merchant-control-index={String(idx + 1)}
                          >
                            <StoreLogoIcon platform={p} size="2xs" />
                            <span>
                              {MARKETPLACE_DISPLAY_LABELS[p]} ({count})
                            </span>
                          </Button>
                        );
                      })}
                    </div>

                    <details
                      className="mt-[8px]"
                      data-testid="merchant-secondary-filters"
                    >
                      <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-elevated px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary select-none hover:border-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-9">
                        <MerchantDirectoryIcon name="funnel" />
                        <span>{t('lookupFiltersToggle')}</span>
                      </summary>

                      <div className="mt-[10px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px]">
                        <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
                          <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                            <MerchantDirectoryIcon name="funnel" />
                            <span>{t('riskFilterLabel')}</span>
                          </span>
                          <Select
                            size="sm"
                            className="min-h-[44px] rounded-none border-0 py-[6px] focus:outline-none focus-visible:outline-none sm:min-h-9"
                            defaultValue="all"
                            aria-label={t('riskFilterLabel')}
                            data-merchant-control="risk-select"
                          >
                            <option value="all">{t('riskAll')}</option>
                            <option value="safe">{t('riskSafe')}</option>
                            <option value="moderate">
                              {t('riskModerate')}
                            </option>
                            <option value="warning">{t('riskWarning')}</option>
                          </Select>
                        </div>

                        <Button
                          type="button"
                          variant="outline-success"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          aria-pressed={false}
                          data-merchant-control="official"
                        >
                          <MerchantDirectoryIcon name="checkCircleFill" />
                          {t('officialMallOnly')}
                        </Button>

                        <Button
                          type="button"
                          variant="outline-success"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          aria-pressed={false}
                          data-testid="merchant-verified-safe-filter"
                        >
                          <MerchantDirectoryIcon name="shieldCheck" />
                          {t('verifiedSafeFilterBtn')}
                        </Button>

                        <div
                          className="flex flex-wrap gap-[4px]"
                          role="group"
                          aria-label={t('seedingFilterAria')}
                          data-merchant-control="seeding-group"
                        >
                          {(
                            [
                              { id: 'all', label: t('seedingAll') },
                              { id: 'low', label: t('seedingLow') },
                              { id: 'elevated', label: t('seedingElevated') },
                            ] as const
                          ).map((tier, idx) => (
                            <Button
                              key={tier.id}
                              type="button"
                              variant={
                                tier.id === 'all'
                                  ? 'primary'
                                  : 'outline-primary'
                              }
                              size="sm"
                              wrap
                              className="min-h-[44px] sm:min-h-9"
                              aria-pressed={tier.id === 'all'}
                              data-merchant-control="seeding"
                              data-merchant-control-index={String(idx)}
                            >
                              {tier.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    </details>
                  </div>
                </Card>

                {/* Section Header (preserves h1 -> h2 -> h3 order) */}
                <div className="mb-[14px] flex flex-wrap items-center justify-between gap-[10px]">
                  <div>
                    <h2 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {t('lookupHighlightsTitle')}
                    </h2>
                    {initialPage.matched > curatedHighlights.length && (
                      <p className="mt-[2px]! mb-[0px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
                        {t('lookupHighlightsSubtitle', {
                          shown: curatedHighlights.length,
                          total: summary.total || initialPage.matched,
                        })}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-[8px]">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      wrap
                      className="min-h-[44px] sm:min-h-9"
                      aria-pressed={false}
                      data-testid="merchant-risk-watchlist-btn"
                    >
                      <MerchantDirectoryIcon name="shieldExclamation" />
                      {t('lookupRiskWatchlistBtn')}
                    </Button>
                  </div>
                </div>

                {/* Curated Highlights Grid (<= 8 cards) or Empty State */}
                {initialPage.matched === 0 || curatedHighlights.length === 0 ? (
                  <Card className="p-[32px] text-center shadow-xs sm:p-[48px]">
                    <div className="mb-[12px] flex justify-center">
                      <MerchantDirectoryIcon
                        name="shieldExclamation"
                        className="text-[36px] text-ink-warning"
                      />
                    </div>
                    <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                      {t('emptyTitle')}
                    </h3>
                    <p className="mx-auto! mb-[24px]! max-w-[520px] text-[13px]! leading-[1.5]! text-fg-secondary!">
                      {t('emptySubtitle')}
                    </p>
                    <div className="flex flex-wrap justify-center gap-[8px]">
                      <Button
                        variant="primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <IntentLink href="/inspect">
                          <MerchantDirectoryIcon name="search" />
                          {t('inspectUrlCta')}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-[20px] lg:grid-cols-2 lg:gap-[24px]">
                      {curatedHighlights.map((merchant, cardIndex) => {
                        const dosafeDisplay = getFacadeDosafeDisplay(merchant);
                        const reviewDisplay =
                          getFacadeReviewRiskDisplay(merchant);
                        const trustDisplay = getFacadeTrustDisplay(
                          merchant.trust_score
                        );
                        const priceRangeText = formatFacadePriceRange(
                          merchant,
                          resolvedLocale
                        );
                        const brk = merchant.review_risk_breakdown;
                        const totalReviews = sanitizeFacadeCount(
                          brk?.total_reviews
                        );
                        const safeStoreUrl = sanitizeFacadeExternalUrl(
                          merchant.url
                        );
                        const safeMerchantHref = `/merchants/${encodeURIComponent(merchant.id)}`;
                        const safeFollowerCount = sanitizeFacadeCount(
                          merchant.follower_count
                        );
                        const safeProductCount = sanitizeFacadeCount(
                          merchant.product_count
                        );
                        const isDeferredCard =
                          cardIndex >= DEFERRED_MERCHANT_CARD_START_INDEX;
                        const trustBadge = evaluateMerchantTrustBadge({
                          dosafe_risk_score: merchant.dosafe_risk_score,
                          dosafe_risk_known: merchant.dosafe_risk_known,
                          review_risk_score: merchant.review_risk_score,
                          review_risk_breakdown: merchant.review_risk_breakdown,
                          pricing_risk_score:
                            merchant.pricing_risk_score ??
                            merchant.pricing_risk?.score ??
                            null,
                          bait_price_signal:
                            merchant.bait_price_warning === true
                              ? { hasAnyBaitWarning: true }
                              : undefined,
                          risk_score: merchant.risk_score,
                          trust_score: merchant.trust_score,
                          is_official: merchant.is_official,
                          offerCount:
                            merchant.offerCount ?? merchant.product_count,
                          product_count: merchant.product_count,
                          activeFakeDiscountCount:
                            merchant.activeFakeDiscountCount ??
                            merchant.fakeDiscountCount ??
                            null,
                        });
                        const dosafeVal =
                          trustBadge.signals.dosafeRiskScore != null
                            ? `${formatNumber(Math.round(trustBadge.signals.dosafeRiskScore), resolvedLocale)}/100`
                            : t('reviewRiskNoDataShort');
                        const reviewVal =
                          trustBadge.signals.reviewRiskScore != null
                            ? `${formatNumber(Math.round(trustBadge.signals.reviewRiskScore), resolvedLocale)}/100`
                            : t('reviewRiskNoDataShort');
                        const authorityVal = trustBadge.signals.isOfficial
                          ? trustBadge.signals.combinedTrustScore != null
                            ? `${t('officialBadge')} (${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), resolvedLocale)}/100)`
                            : t('officialBadge')
                          : trustBadge.signals.combinedTrustScore != null
                            ? `${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), resolvedLocale)}/100`
                            : t('trustNoData');
                        const signalTooltip = trustBadge.verifiedSafe
                          ? `${t('verifiedSafeTooltip')}: ${t('verifiedSafeSignalDosafe')} ${dosafeVal} | ${t('verifiedSafeSignalReview')} ${reviewVal} | ${t('verifiedSafeSignalTrust')} ${authorityVal} | ${t('verifiedSafeSignalFakeZero')}`
                          : '';

                        return (
                          <Card
                            key={merchant.id}
                            className={
                              isDeferredCard
                                ? [
                                    'rate-card flex h-full flex-col p-[16px] shadow-xs md:p-[24px]',
                                    styles.merchantCardDeferred,
                                  ]
                                    .filter(Boolean)
                                    .join(' ')
                                : 'rate-card flex h-full flex-col p-[16px] shadow-xs md:p-[24px]'
                            }
                            data-merchant-id={merchant.id}
                          >
                            <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
                              <div className="flex min-w-0 flex-1 items-center gap-[12px]">
                                <MerchantAvatar
                                  name={merchant.name}
                                  platform={merchant.platform}
                                  logoUrl={merchant.logo_url}
                                  size="lg"
                                  loading={
                                    cardIndex <
                                    ABOVE_THE_FOLD_EAGER_AVATAR_COUNT
                                      ? 'eager'
                                      : 'lazy'
                                  }
                                  {...(cardIndex === 0
                                    ? { fetchPriority: 'high' as const }
                                    : {})}
                                />
                                <div className="min-w-0">
                                  <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                                    <StoreBadge
                                      platform={merchant.platform}
                                      locale={resolvedLocale}
                                      size="xs"
                                      showSeller={false}
                                    />
                                    {merchant.is_official && (
                                      <Badge variant="success">
                                        <MerchantDirectoryIcon name="checkCircleFill" />
                                        {t('officialBadge')}
                                      </Badge>
                                    )}
                                    <span className="hidden text-[13px] text-fg-secondary md:inline">
                                      ID:{' '}
                                      <code>{merchant.platform_shop_id}</code>
                                    </span>
                                  </div>
                                  <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                                    <IntentLink
                                      href={safeMerchantHref}
                                      data-slot="link"
                                      className="inline-flex min-h-[44px] items-center text-fg-primary no-underline hover:text-ink-primary hover:underline sm:min-h-0"
                                    >
                                      <ContentText
                                        text={merchant.name}
                                        locale={resolvedLocale}
                                      />
                                    </IntentLink>
                                  </h3>
                                </div>
                              </div>

                              <div className="max-w-full shrink-0 text-right">
                                <Badge
                                  variant={
                                    trustDisplay == null
                                      ? 'secondary'
                                      : trustDisplay.tier === 'high'
                                        ? 'success'
                                        : trustDisplay.tier === 'moderate'
                                          ? 'warning'
                                          : 'danger'
                                  }
                                  className="rate-tabular max-w-full text-left whitespace-normal"
                                  data-testid="merchant-directory-trust-badge"
                                >
                                  {trustDisplay == null
                                    ? t('trustBadgeNoData')
                                    : t('trustBadge', {
                                        score: trustDisplay.score,
                                      })}
                                </Badge>
                              </div>
                            </div>

                            {/* Shop quick metrics: buyer 5-star rating first */}
                            <ul className="rate-tabular m-[0px]! mb-[12px]! flex list-none flex-wrap gap-x-[16px] gap-y-[4px] p-[0px]! text-[13px]">
                              <li className="flex items-center gap-[4px]">
                                <span className="text-fg-secondary">
                                  {t('platformRating')}:
                                </span>
                                <StarRating
                                  value={merchant.rating_star}
                                  size="sm"
                                  emptyLabel={t('noRating')}
                                />
                              </li>
                              {safeFollowerCount > 0 && (
                                <li className="flex items-center gap-[4px]">
                                  <MerchantDirectoryIcon
                                    name="peopleFill"
                                    className="shrink-0 text-ink-primary"
                                  />
                                  <span className="text-fg-secondary">
                                    {t('followers')}:
                                  </span>
                                  <strong className="text-fg-primary">
                                    {formatNumber(
                                      safeFollowerCount,
                                      resolvedLocale
                                    )}
                                  </strong>
                                </li>
                              )}
                              <li className="flex items-center gap-[4px]">
                                <MerchantDirectoryIcon
                                  name="boxSeam"
                                  className="shrink-0 text-ink-success"
                                />
                                <strong className="text-fg-primary">
                                  {safeProductCount} {t('productsUnit')}
                                </strong>
                              </li>
                            </ul>

                            <div className="mt-auto flex flex-col">
                              {/* Secondary risk signals tucked behind compact disclosure so
                                  Trust Score remains the single prominent card index (#6939). */}
                              <details
                                className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px]"
                                data-testid="merchant-secondary-risk-details"
                              >
                                <summary className="inline-flex min-h-[44px] w-full cursor-pointer list-none items-center justify-between gap-[8px] text-[12px] font-medium text-fg-secondary select-none hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[28px]">
                                  <span>{t('cardRiskDetailsToggle')}</span>
                                  <span className="rate-tabular text-fg-muted">
                                    {totalReviews > 0
                                      ? `${sanitizeFacadeCount(brk?.authentic_count)}/${totalReviews}`
                                      : ''}
                                  </span>
                                </summary>
                                <div className="mt-[8px] flex flex-col gap-[6px] border-t border-border-subtle pt-[8px] text-[12px] text-fg-secondary">
                                  <div className="flex flex-wrap items-center justify-between gap-[6px]">
                                    <span className="flex items-center gap-[4px] font-medium">
                                      <MerchantDirectoryIcon
                                        name="shield"
                                        className="shrink-0"
                                      />
                                      <span>{t('riskScamLabel')}</span>
                                    </span>
                                    <span
                                      className="rate-tabular font-semibold text-fg-primary"
                                      data-testid="merchant-directory-scam-badge"
                                      data-tone={
                                        dosafeDisplay?.tone ?? 'unknown'
                                      }
                                    >
                                      {dosafeDisplay == null
                                        ? t('reviewRiskNoDataShort')
                                        : `${dosafeDisplay.score}/100`}
                                    </span>
                                  </div>
                                  {dosafeDisplay != null && (
                                    <div className="text-[12px] text-fg-secondary">
                                      {t(dosafeDisplay.statusKey)}
                                    </div>
                                  )}
                                  {(() => {
                                    const pricingRisk =
                                      resolveMerchantPricingRisk(merchant);
                                    if (pricingRisk == null) return null;
                                    const pricingTone = merchantRiskTone(
                                      pricingRisk.score
                                    );
                                    const pricingReason =
                                      formatMerchantPricingRiskSummaryText(
                                        pricingRisk,
                                        resolvedLocale
                                      );
                                    return (
                                      <div
                                        className="flex flex-col gap-[2px] border-t border-border-subtle pt-[6px]"
                                        data-testid="merchant-directory-pricing-block"
                                      >
                                        <div className="flex flex-wrap items-center justify-between gap-[6px]">
                                          <span className="font-medium">
                                            {t('riskPricingLabel')}
                                          </span>
                                          <span
                                            className="rate-tabular font-semibold text-fg-primary"
                                            data-testid="merchant-directory-pricing-badge"
                                            data-tone={pricingTone}
                                          >
                                            {pricingRisk.score}/100
                                          </span>
                                        </div>
                                        {pricingReason && (
                                          <div
                                            className="text-[12px] text-fg-secondary"
                                            data-testid="merchant-directory-pricing-reason"
                                          >
                                            {pricingReason}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}
                                  <div className="flex flex-wrap items-center justify-between gap-[6px] border-t border-border-subtle pt-[6px]">
                                    <span className="flex items-center gap-[4px] font-medium">
                                      <MerchantDirectoryIcon
                                        name="robot"
                                        className="shrink-0"
                                      />
                                      <span>{t('riskReviewLabel')}</span>
                                    </span>
                                    <span
                                      className="rate-tabular font-semibold text-fg-primary"
                                      data-testid="merchant-directory-review-badge"
                                      data-tone={
                                        reviewDisplay?.tone ?? 'unknown'
                                      }
                                    >
                                      {reviewDisplay == null
                                        ? t('reviewRiskNoDataShort')
                                        : `${reviewDisplay.score}/100`}
                                    </span>
                                  </div>
                                  <div className="text-[12px] text-fg-secondary">
                                    {totalReviews > 0 ? (
                                      <>
                                        {t('authenticLabel')}{' '}
                                        <strong className="text-fg-primary">
                                          {sanitizeFacadeCount(
                                            brk?.authentic_count
                                          )}
                                        </strong>
                                        /{totalReviews} (
                                        {t('filteredSpamCount', {
                                          count:
                                            sanitizeFacadeCount(
                                              brk?.coin_spam_count
                                            ) +
                                            sanitizeFacadeCount(
                                              brk?.seeding_fake_count
                                            ),
                                        })}
                                        )
                                      </>
                                    ) : (
                                      t('layer2NoReviews')
                                    )}
                                  </div>
                                </div>
                              </details>

                              {priceRangeText && (
                                <div className="mb-[8px] text-[13px] text-fg-secondary">
                                  {t('priceRangeLabel')}{' '}
                                  <strong className="rate-tabular text-fg-primary">
                                    {priceRangeText}
                                  </strong>
                                </div>
                              )}

                              <div
                                className="mb-[12px] flex flex-wrap items-center gap-[4px]"
                                data-testid="merchant-deal-radar-badge"
                              >
                                {trustBadge.verifiedSafe && (
                                  <details
                                    className="inline-block"
                                    data-testid="merchant-verified-safe-details"
                                  >
                                    <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center sm:min-h-[24px]">
                                      <Badge
                                        variant="success"
                                        data-testid="merchant-verified-safe-badge"
                                        title={signalTooltip}
                                      >
                                        <MerchantDirectoryIcon name="shieldCheck" />
                                        {t('verifiedSafeBadge')}
                                      </Badge>
                                    </summary>
                                    <div
                                      className="mt-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary"
                                      data-testid="merchant-verified-safe-breakdown"
                                    >
                                      <div className="mb-[4px] font-semibold text-ink-success">
                                        {t('verifiedSafeTooltip')}
                                      </div>
                                      <ul className="m-[0px]! flex list-none flex-col gap-[4px] p-[0px]!">
                                        <li>
                                          {t('verifiedSafeSignalDosafe')}{' '}
                                          <strong>{dosafeVal}</strong>
                                        </li>
                                        <li>
                                          {t('verifiedSafeSignalReview')}{' '}
                                          <strong>{reviewVal}</strong>
                                        </li>
                                        <li>
                                          {t('verifiedSafeSignalTrust')}{' '}
                                          <strong>{authorityVal}</strong>
                                        </li>
                                        <li>
                                          {t('verifiedSafeSignalFakeZero')}
                                        </li>
                                      </ul>
                                    </div>
                                  </details>
                                )}
                                <Badge
                                  variant="secondary"
                                  className="max-w-full text-left whitespace-normal"
                                >
                                  {t('radarZeroFakeBadge')}
                                </Badge>
                              </div>

                              <div className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                                <Button
                                  variant="primary"
                                  size="sm"
                                  wrap
                                  className="min-h-[44px] sm:min-h-9"
                                  asChild
                                >
                                  <IntentLink
                                    href={safeMerchantHref}
                                    aria-label={t('viewTrustProfileAria', {
                                      name: merchant.name,
                                    })}
                                  >
                                    {t('viewTrustProfileCta')}
                                  </IntentLink>
                                </Button>
                                {safeStoreUrl &&
                                  (() => {
                                    const outbound = buildAffiliateOutboundLink(
                                      safeStoreUrl,
                                      { placement: 'merchant_directory' }
                                    );
                                    return (
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        wrap
                                        className="min-h-[44px] sm:min-h-9"
                                        asChild
                                      >
                                        <a
                                          href={outbound.href}
                                          target="_blank"
                                          rel={
                                            outbound.isAffiliate
                                              ? 'noopener noreferrer sponsored'
                                              : 'noopener noreferrer'
                                          }
                                          aria-label={t('openStorefrontAria', {
                                            name: merchant.name,
                                          })}
                                        >
                                          {t('openStorefrontCta')}
                                        </a>
                                      </Button>
                                    );
                                  })()}
                              </div>
                            </div>
                          </Card>
                        );
                      })}
                    </div>

                    {initialPage.matched > curatedHighlights.length && (
                      <div className="mt-[24px] text-center">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          data-testid="merchant-browse-all-btn"
                        >
                          {t('lookupBrowseAllBtn', {
                            total: summary.total || initialPage.matched,
                          })}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </LazyMerchantDirectoryExplorer>
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
