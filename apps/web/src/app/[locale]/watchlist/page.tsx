import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import type { MasterProduct } from '@repo/shared-data';
import {
  getCachedMasterProducts,
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import PageShell from '../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import LazyWatchlistWorkspace from '@/components/watchlist/LazyWatchlistWorkspace';
import ClientMessages from '@/components/providers/ClientMessages';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { withoutSpecSheet } from '@/lib/hero-products';
import {
  formatListingPrice,
  formatNumber,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';
import {
  MAX_VALID_VND_PRICE,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';
import {
  isOrganizationCategorySlug,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import { expertScore10ToStars5 } from '@/lib/rating-display';
import { SITE_URL, defaultTwitterCard, pageOpenGraph } from '@/lib/seo';
import { isPlainRecord, normalizeZero } from '@/lib/client-guards';

// Cached after the first request, refreshed every 10 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 600;

const MIN_FACADE_TARGET_VND = 10_000;
const MIN_FACADE_TARGET_PCT = 0.01;
const MAX_FACADE_REVIEW_COUNT = 10_000_000;
const MAX_FACADE_QUICK_CARDS = 3;

function readOwnFiniteNumber(source: unknown, key: string): number | null {
  if (!isPlainRecord(source) || !Object.hasOwn(source, key)) return null;
  const raw = source[key];
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
  }
  return null;
}

function sanitizeFacadePrice(value: unknown, currency: string): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  return normalizeZero(
    sanitizeCurrencyPriceValue(num, normalizePriceCurrency(currency))
  );
}

function computeFacadeQuickTargetPrice(
  basePrice: unknown,
  currency: string
): number {
  const resolvedCurrency = normalizePriceCurrency(currency);
  const safeBase = sanitizeFacadePrice(basePrice, resolvedCurrency);
  if (resolvedCurrency === 'PCT') {
    if (safeBase <= 0) return 1;
    const discounted = Math.round(safeBase * 0.95 * 100) / 100;
    const capped =
      safeBase > 0.05 && discounted >= safeBase
        ? Math.round((safeBase - 0.05) * 100) / 100
        : discounted;
    return normalizeZero(
      Math.max(MIN_FACADE_TARGET_PCT, Math.min(MAX_VALID_VND_PRICE, capped))
    );
  }
  if (safeBase <= 0) return 10_000_000;
  const step = safeBase < 2_000_000 ? 10_000 : 100_000;
  let rounded = Math.round((safeBase * 0.95) / step) * step;
  if (safeBase > step && rounded >= safeBase) {
    rounded = safeBase - step;
  }
  return normalizeZero(
    Math.max(MIN_FACADE_TARGET_VND, Math.min(MAX_VALID_VND_PRICE, rounded))
  );
}

function isFacadeOrganizationEntity(product: MasterProduct): boolean {
  if (product.entity_type === 'organization') return true;
  if (typeof product.slug === 'string' && product.slug) {
    return isOrganizationCategorySlug(getMasterProductCategorySlug(product));
  }
  return false;
}

function resolveFacadeReviewCount(product: MasterProduct): number | null {
  const clampCount = (n: number): number | null => {
    if (!Number.isFinite(n) || n <= 0 || n > MAX_FACADE_REVIEW_COUNT) {
      return null;
    }
    const rounded = Math.round(n);
    return rounded > 0 ? normalizeZero(rounded) : null;
  };
  const authentic = readOwnFiniteNumber(product, 'authentic_review_count');
  if (authentic !== null && authentic >= 0) {
    return authentic > 0 ? clampCount(authentic) : null;
  }
  const total = readOwnFiniteNumber(product, 'total_reviews');
  if (total !== null && total > 0) {
    return clampCount(total);
  }
  const legacyCount = readOwnFiniteNumber(product, 'review_count');
  if (legacyCount !== null && legacyCount > 0) {
    return clampCount(legacyCount);
  }
  return null;
}

function resolveFacadeProductRatings(product: MasterProduct): {
  readonly buyerRating: number | null;
  readonly reviewCount: number | null;
  readonly expertScore10: number | null;
} {
  let rawBuyer = 0;
  try {
    rawBuyer = resolveCompareEffectiveUserRating(product);
  } catch {
    rawBuyer = 0;
  }
  const buyerRating =
    Number.isFinite(rawBuyer) && rawBuyer > 0
      ? normalizeZero(Math.min(5, rawBuyer))
      : null;
  const reviewCount =
    buyerRating !== null ? resolveFacadeReviewCount(product) : null;

  let rawExpert: number | null = null;
  try {
    rawExpert = resolveCompareExpertRating10(product);
  } catch {
    rawExpert = null;
  }
  const expertStars5 =
    rawExpert !== null ? expertScore10ToStars5(rawExpert) : null;
  return {
    buyerRating,
    reviewCount,
    expertScore10: expertStars5 !== null ? rawExpert : null,
  };
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'watchlist' });
  const title = t('metaTitle');
  const description = t('metaDescription');
  const canonicalUrl = `${SITE_URL}/watchlist`;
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
  const lang = normalizeRateLocale(locale);

  // No empty fallback: it would be cached for the whole revalidate window. A
  // failed regeneration keeps the last good page instead (DOS/Rate#491).
  const [catalogProducts, populatedCategorySlugs, t, tStarRating] =
    await Promise.all([
      loadWatchlistCatalogProducts(),
      typeof getCachedPopulatedCategorySlugsStrict === 'function'
        ? getCachedPopulatedCategorySlugsStrict()
        : getCachedPopulatedCategorySlugs(),
      getTranslations({ locale: lang, namespace: 'watchlist' }),
      getTranslations({ locale: lang, namespace: 'starRating' }),
    ]);
  const userEmptyAriaLabel = `${lang === 'en' ? 'User' : 'Người dùng'}: ${tStarRating('empty')}`;

  const slimCatalogProducts = catalogProducts.map(withoutSpecSheet);
  const formattedCatalogProducts = slimCatalogProducts.map((p) =>
    withFormattedDisplayName(p, locale, {
      categorySlug: getMasterProductCategorySlug(p),
    })
  );
  const quickCatalogProducts = formattedCatalogProducts
    .filter((p) => !isFacadeOrganizationEntity(p))
    .slice(0, MAX_FACADE_QUICK_CARDS);

  // SSR-parity empty-state facade rendered directly by the server component so
  // `/watchlist` ships zero eager WatchlistWorkspace / rate-domain-core JS
  // while keeping CLS 0.000, unified 8px [data-slot="button"] radius, 320px
  // reflow, and Buyer-before-Expert 5-star ratings (DOS/Rate#3993).
  const ssrFacade = (
    <div className="mx-auto w-full max-w-[1320px] px-[12px] py-[48px] sm:px-[16px]">
      {/* Header Banner (DESIGN.md v3.0 Dark Obsidian Command Header) */}
      <div className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] md:p-[48px]">
        <div className="flex flex-col items-start justify-between gap-[16px] lg:flex-row lg:items-center">
          <div>
            <span className="rate-eyebrow mb-[8px]">{t('heroBadge')}</span>
            <h1 className="mt-[0px]! mb-[8px]! text-[28px]! leading-[1.25]! font-bold! text-fg-primary! md:text-[32px]!">
              {t('heroTitle', { count: 0 })}
            </h1>
            <p className="mb-[0px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
              {t('heroSubtitle')}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-[8px] lg:justify-end">
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/email/preferences">
                {t('emailPreferencesBtn')}
              </IntentLink>
            </Button>
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/inspect">{t('inspectLinkBtn')}</IntentLink>
            </Button>
            <Button variant="outline" size="sm" wrap asChild>
              <IntentLink href="/smartphones">
                {t('addFromCatalogBtn')}
              </IntentLink>
            </Button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="mt-[16px] grid grid-cols-1 gap-[16px] border-t-[1px] border-solid border-border-strong/50 pt-[16px] sm:grid-cols-3">
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statWatchingLabel')}
              </div>
              <div className="text-[22px] leading-tight font-bold text-fg-primary">
                {t('statWatchingValue', { count: 0 })}
              </div>
            </div>
          </div>
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statReachedLabel')}
              </div>
              <div className="text-[22px] leading-tight font-bold text-ink-success">
                {t('statReachedValue', { count: 0 })}
              </div>
            </div>
          </div>
          <div>
            <div className="flex h-full flex-col justify-between gap-[4px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
              <div className="text-[13px] text-fg-secondary">
                {t('statAntiFakeLabel')}
              </div>
              <div className="text-[18px] leading-[1.3] font-bold text-ink-info sm:text-[20px]">
                {t('statAntiFakeValue')}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Empty State with Quick Add Suggestions */}
      <Card className="mb-[24px] p-[24px] text-center shadow-xs md:p-[48px]">
        <div className="mb-[16px] flex justify-center text-[40px] text-fg-secondary">
          <CatalogUiIcon name="bell" aria-hidden="true" />
        </div>
        <h2 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
          {t('emptyTitle')}
        </h2>
        <p className="mx-auto! mt-[0px]! mb-[24px]! max-w-[560px] text-[13px]! leading-[1.6]! text-fg-secondary!">
          {t('emptyDescPrefix')} <strong>“{t('emptyDescBtnName')}”</strong>{' '}
          {t('emptyDescSuffix')}
        </p>

        {quickCatalogProducts.length > 0 && (
          <div className="mt-[8px] grid grid-cols-1 gap-[16px] text-left md:grid-cols-2 lg:grid-cols-3">
            {quickCatalogProducts.map((p, quickIdx) => {
              const minP = Number(p.min_price || 0);
              const quickCategorySlug = getMasterProductCategorySlug(p);
              const quickCurrency = resolveListingPriceCurrency({
                categorySlug: quickCategorySlug,
                metadata: p.metadata,
              });
              const quickHasUnit = hasListingUnitSuffix(
                quickCurrency,
                quickCategorySlug
              );
              const quickTarget = computeFacadeQuickTargetPrice(
                minP,
                quickCurrency
              );
              const safeMinPrice = sanitizeFacadePrice(minP, quickCurrency);
              const thumb = productImageUrl(p);
              const cardDisplayName = formatProductDisplayTitle(p, locale, {
                categorySlug: quickCategorySlug,
              });
              const quickRatings = resolveFacadeProductRatings(p);
              return (
                <Card
                  key={p.id}
                  tone="elevated"
                  className="flex h-full flex-col p-[16px]"
                >
                  <div className="mb-[12px] flex items-center gap-[16px]">
                    <ThumbImage
                      src={thumb}
                      alt={cardDisplayName}
                      category={quickCategorySlug}
                      className="rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                      size={64}
                    />
                    <div className="min-w-0 flex-1">
                      <Badge variant="secondary" className="mb-[4px]">
                        {p.brand}
                      </Badge>
                      <h3 className="mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                        {cardDisplayName}
                      </h3>
                      <div className="text-[13px] font-bold text-ink-danger">
                        {formatListingPrice(safeMinPrice, quickCurrency, lang, {
                          categorySlug: quickCategorySlug,
                        })}
                      </div>
                    </div>
                  </div>
                  <div
                    className="mb-[12px] flex min-h-[24px] flex-wrap items-center gap-[8px]"
                    data-testid="watchlist-quick-card-ratings"
                  >
                    <span
                      className="rate-user-stars"
                      {...(quickRatings.buyerRating == null
                        ? { title: userEmptyAriaLabel }
                        : {})}
                    >
                      <RatingRoleIcon
                        kind="user"
                        muted={quickRatings.buyerRating == null}
                      />
                      <StarRating
                        value={quickRatings.buyerRating}
                        count={quickRatings.reviewCount ?? undefined}
                        size="sm"
                        showEmptyStars
                        emptyAriaLabel={userEmptyAriaLabel}
                      />
                    </span>
                    <ExpertStarRating
                      score10={quickRatings.expertScore10}
                      size="sm"
                      showEmptyStars
                      isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(p)}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    wrap
                    data-watchlist-quick-add-index={quickIdx}
                    className="mt-auto w-full"
                  >
                    {t(
                      quickHasUnit
                        ? 'quickWatch5PctBtnCurrency'
                        : 'quickWatch5PctBtn',
                      {
                        price: quickHasUnit
                          ? formatListingPrice(
                              quickTarget,
                              quickCurrency,
                              lang,
                              { categorySlug: quickCategorySlug }
                            )
                          : formatNumber(quickTarget, lang),
                      }
                    )}
                  </Button>
                </Card>
              );
            })}
          </div>
        )}
      </Card>

      <div
        id="shopping-intent"
        className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[540px] p-[16px] sm:min-h-[450px] md:p-[24px] lg:min-h-[410px]"
        aria-busy="true"
        data-testid="watchlist-shopping-intent"
        data-lazy-section="watchlist-shopping-intent"
      />

      <div
        className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[260px] p-[16px] md:p-[24px]"
        aria-busy="true"
        data-testid="watchlist-combo-optimizer"
        data-lazy-section="watchlist-combo-optimizer"
      />
    </div>
  );

  return (
    <ClientMessages scope="watchlist">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <LazyWatchlistWorkspace
          catalogProducts={formattedCatalogProducts}
          locale={locale}
        >
          {ssrFacade}
        </LazyWatchlistWorkspace>
        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
