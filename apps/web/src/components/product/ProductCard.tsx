import './product-card.css';
import React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { buildProductMediaViewTransitionName } from '@/lib/view-transition';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import type { EntityType } from '@repo/shared-data';
import { saleStateLabelKey, type SaleState } from '@/lib/sale-state';
import { IntentLink } from '@/components/elementary/IntentLink';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import RadarBadge from '@/components/radar/RadarBadge';
import type { RadarSignal } from '@/lib/deal-radar-format';
import {
  MAX_VALID_VND_PRICE,
  isOrganizationCategorySlug,
  isServiceCategorySlug,
} from '@/lib/category-entity-slugs';
import { isPlaceCategorySlug } from '@/lib/place-category-slugs';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import {
  formatListingPrice,
  formatPriceVnd,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  deviceImageSizesForHeight,
  deviceImageSrcSet,
} from '@/lib/device-images';
import { isPlaceCoverDisplayedSrc } from '@/lib/product-gallery';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import { Button } from '@/components/ui/button';

export interface ProductCardSpec {
  readonly key: string;
  readonly icon: React.ReactNode;
  readonly label: string;
}

export interface ProductCardProps {
  readonly slug: string;
  readonly href: string;
  /** Category listing path, used by the watchlist and compare tray. */
  readonly categoryPath: string;
  readonly name: string;
  readonly brand: string;
  readonly thumbnail: string | null;
  /** True when `thumbnail` is an official brand/chain logo (`metadata.image_source.kind === 'official_logo'`). */
  readonly isLogoThumbnail?: boolean;
  /** Official logo URL from `metadata.image_source` so opaque logo fallbacks switch to `object-contain` (DOS/Rate#4750). */
  readonly officialLogoUrl?: string | null;
  /** Other stored images, tried in order when the thumbnail fails to load (DOS/Rate#2197). */
  readonly imageFallbacks?: readonly string[];
  /** Deprecated legacy meta tag prop (ignored; meta eyebrow removed in DOS/Rate#4649). */
  readonly tags?: readonly string[];
  /** Deprecated legacy short summary prop (ignored; kept for type compatibility, DOS/Rate#4339). */
  readonly description?: string | null;
  /** Deprecated legacy category label fallback prop (ignored; kept for type compatibility, DOS/Rate#4339). */
  readonly categoryLabel?: string | null;
  /** Deprecated legacy 3-line spec prop (ignored; kept for type compatibility). */
  readonly specs?: readonly ProductCardSpec[];
  readonly userScore: number | null;
  readonly reviewCount: number;
  readonly expertScore: number | null;
  /** Count of published expert review citations shown as `(N)` beside expert stars (omitted when 0/null, DOS/Rate#4649). */
  readonly expertReviewCount?: number | null;
  /** True when `expertScore` comes strictly from Rate's automated benchmark (DOS/Rate#4170). */
  readonly isAutomatedBenchmark?: boolean;
  readonly radarSignal: RadarSignal;
  readonly minPrice: number;
  readonly maxPrice: number;
  readonly currency?: string | null;
  readonly priceUnit?: string | null;
  readonly merchantCount: number;
  /**
   * Shown instead of the price when no store has it in stock
   * (DOS/Rate#1188); defaults to on sale.
   */
  readonly saleState?: SaleState;
  readonly verified?: boolean;
  /**
   * Deprecated legacy variant pill prop (ignored; variant pills removed from
   * ProductCard in DOS/Rate#4649; kept optional for backward compatibility).
   */
  readonly sizeChips?: readonly { label: string; href: string }[];
  /**
   * True when the Item has >= 2 distinct positive variant prices, so the card
   * renders "from" (`fromPrice`) even for non-storage Items without chips
   * (DOS/Rate#2057).
   */
  readonly hasMultipleVariantPrices?: boolean;
  /** Entity kind (`organization` hides retail price / price-history chrome, #2082). */
  readonly entityType?: EntityType | null;
  /**
   * Image loading strategy for the card thumbnail; defaults to `'lazy'` while
   * above-the-fold category cards can opt into `'eager'` (DOS/Rate#3924).
   */
  readonly imageLoading?: 'lazy' | 'eager';
  /**
   * Optional HTML `fetchPriority` hint for the card thumbnail (e.g. `'high'`
   * on the first above-the-fold category LCP card, DOS/Rate#3924).
   */
  readonly fetchPriority?: 'high' | 'low' | 'auto';
}

export function sanitizeProductCardPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  return sanitizeCurrencyPriceValue(num, currency);
}

export function formatProductCardVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null,
  priceUnit?: string | null
): string {
  const safe = sanitizeProductCardPriceVnd(value, currency);
  return currency || categorySlug || priceUnit
    ? formatListingPrice(safe, currency ?? 'VND', locale, {
        categorySlug,
        priceUnit,
      })
    : formatPriceVnd(safe, locale);
}

export function sanitizeProductCardScore(
  value: unknown,
  maxScore: number
): number | null {
  if (value == null) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.min(maxScore, num);
}

const PRODUCT_CARD_CONTROL_CHARS_RE = /\p{Cc}+/gu;

export function sanitizeProductCardSlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(PRODUCT_CARD_CONTROL_CHARS_RE, '').trim().slice(0, 256);
}

export function sanitizeProductCardCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

/**
 * Product tile for the home grid and the category catalogs. Fixed regions
 * (media, meta, two-line title, scores, price with compact inline delta,
 * actions) keep every card in a row aligned whatever data a product has.
 */
export default function ProductCard({
  slug,
  href,
  categoryPath,
  name,
  brand,
  thumbnail,
  isLogoThumbnail = false,
  officialLogoUrl,
  imageFallbacks,
  userScore,
  reviewCount,
  expertScore,
  expertReviewCount,
  isAutomatedBenchmark = false,
  radarSignal,
  minPrice,
  maxPrice,
  currency,
  priceUnit,
  saleState = 'on_sale',
  verified = false,
  entityType = null,
  imageLoading,
  fetchPriority,
}: ProductCardProps) {
  const t = useTranslations('productCard');
  const tSale = useTranslations('saleState');
  const locale = useLocale();
  const normalizedCategorySlug =
    categoryPath
      .replace(/^\/+/, '')
      .replace(/^(?:vi|en|cs)(?:\/|$)/i, '')
      .replace(/^\/+/, '')
      .split(/[/?#]/, 1)[0]
      ?.toLowerCase() ?? '';
  const isOrganization =
    entityType === 'organization' ||
    isOrganizationCategorySlug(normalizedCategorySlug);
  const isPlace =
    entityType === 'place' ||
    (!isOrganization && isPlaceCategorySlug(normalizedCategorySlug));
  const isService =
    entityType === 'service' ||
    (!isOrganization &&
      !isPlace &&
      isServiceCategorySlug(normalizedCategorySlug));
  const safeMinPrice = sanitizeProductCardPriceVnd(minPrice, currency);
  const safeMaxPrice = sanitizeProductCardPriceVnd(maxPrice, currency);
  const hasMinPrice = safeMinPrice > 0;
  const hasUpToOnly =
    saleState === 'on_sale' &&
    !hasMinPrice &&
    safeMaxPrice > 0 &&
    (Boolean(priceUnit) ||
      /^\/(?:restaurants|cafes|hotels|homestays|dental-clinics|gyms-fitness|spas-aesthetics|english-centers|real-estate-projects|bank-branches|hospitals-clinics|schools)(?:\/|$)/.test(
        categoryPath
      ));
  const safeUserScore = sanitizeProductCardScore(userScore, 5);
  const safeExpertScore = sanitizeProductCardScore(expertScore, 10);
  const safeReviewCount = sanitizeProductCardCount(reviewCount);
  const safeExpertReviewCount = sanitizeProductCardCount(expertReviewCount);
  const userRoleLabel = locale.toLowerCase().startsWith('en')
    ? 'User'
    : 'Người dùng';
  const userEmptyAriaLabel = `${userRoleLabel}: ${t('noReviews')}`;
  const safeSlug = sanitizeProductCardSlug(slug);
  const mediaTransitionName = buildProductMediaViewTransitionName(safeSlug);
  const trimmedOfficialLogoUrl =
    typeof officialLogoUrl === 'string' && officialLogoUrl.trim() !== ''
      ? officialLogoUrl.trim()
      : undefined;
  const isPlaceCover = isPlaceCoverDisplayedSrc({
    isPlace,
    displayedSrc: thumbnail,
    isLogoThumbnail,
    primarySrc: thumbnail,
    officialLogoUrl: trimmedOfficialLogoUrl,
  });
  const safeImageFallbacks =
    Array.isArray(imageFallbacks) && imageFallbacks.length > 0
      ? imageFallbacks
      : undefined;
  const cardSizes = thumbnail
    ? deviceImageSizesForHeight(thumbnail, { phone: 148, other: 156 })
    : undefined;
  const safeImageLoading: 'lazy' | 'eager' =
    imageLoading === 'eager' ? 'eager' : 'lazy';
  const safeFetchPriority: 'high' | 'low' | 'auto' | undefined =
    fetchPriority === 'high' ||
    fetchPriority === 'low' ||
    fetchPriority === 'auto'
      ? fetchPriority
      : undefined;
  const normalizedCurrency = currency
    ? normalizePriceCurrency(currency)
    : undefined;
  const defaultCategoryCurrency = resolveListingPriceCurrency({
    categorySlug: normalizedCategorySlug || undefined,
  });
  const compareItemCurrency =
    normalizedCurrency && normalizedCurrency !== defaultCategoryCurrency
      ? normalizedCurrency
      : undefined;

  const mediaLinkNode = (
    <IntentLink
      href={href}
      className={
        isPlaceCover
          ? 'rate-product-card-media-link is-place-cover overflow-hidden'
          : 'rate-product-card-media-link'
      }
      tabIndex={-1}
      aria-hidden="true"
      style={
        mediaTransitionName
          ? ({ '--rate-vt-media': mediaTransitionName } as React.CSSProperties)
          : undefined
      }
    >
      {thumbnail ? (
        // Pre-sized WebP for local device photos; .rate-product-card-media
        // reserves a dedicated top action strip (DOS/Rate#4280) and caps the
        // image box at 148 px tall on phones and 156 px on tablet/desktop
        // (DOS/Rate#1332, #3924, #4274). loading, fetchPriority, srcSet and
        // sizes come before src, so an image React creates never starts the
        // JPEG (#1413). A dropped store image gives way to the next stored
        // one, then to the category tile (#2197).
        <ProductImage
          loading={safeImageLoading}
          {...(safeFetchPriority ? { fetchPriority: safeFetchPriority } : {})}
          srcSet={deviceImageSrcSet(thumbnail) ?? undefined}
          {...(cardSizes ? { sizes: cardSizes } : {})}
          src={thumbnail}
          resizeWidth={280}
          {...(safeImageFallbacks ? { fallbackSrcs: safeImageFallbacks } : {})}
          {...(isPlaceCover ? { logoClassName: 'object-contain' } : {})}
          {...(isPlaceCover && trimmedOfficialLogoUrl
            ? { officialLogoUrl: trimmedOfficialLogoUrl }
            : {})}
          alt=""
          className={
            isPlaceCover ? 'h-full w-full object-cover' : 'object-contain'
          }
          fallbackCategory={categoryPath}
          {...(entityType ? { fallbackEntityType: entityType } : {})}
        />
      ) : (
        <ImagePlaceholder category={categoryPath} entityType={entityType} />
      )}
    </IntentLink>
  );

  return (
    <article className="rate-card rate-product-card h-full">
      <div className="rate-product-card-media">
        <div className="rate-product-card-actions">
          <CompareQuickToggle
            compact
            {...(isOrganization ? { includeWatchlist: false } : {})}
            item={{
              slug: safeSlug,
              name,
              brand,
              thumbnail,
              min_price: safeMinPrice,
              ...(compareItemCurrency ? { currency: compareItemCurrency } : {}),
              categoryPath,
            }}
          />
        </div>
        {mediaLinkNode}
      </div>

      <div className="rate-product-card-body">
        <h3 className="rate-product-card-title">
          <IntentLink href={href}>
            {name}
            {verified && (
              <SpriteIcon
                name="patchCheckFill"
                className="rate-product-card-verified"
                role="img"
                aria-label={t('verified')}
              />
            )}
          </IntentLink>
        </h3>

        <div className="rate-product-card-scores">
          <span
            className="rate-user-stars"
            {...(safeUserScore == null ? { title: userEmptyAriaLabel } : {})}
          >
            <RatingRoleIcon kind="user" muted={safeUserScore == null} />
            <StarRating
              value={safeUserScore}
              count={safeReviewCount}
              size="sm"
              showEmptyStars
              emptyLabel={t('noReviews')}
              emptyAriaLabel={userEmptyAriaLabel}
            />
          </span>
          <ExpertStarRating
            score10={safeExpertScore}
            count={
              safeExpertReviewCount > 0 ? safeExpertReviewCount : undefined
            }
            size="sm"
            showEmptyStars
            isAutomatedBenchmark={isAutomatedBenchmark === true}
          />
        </div>

        <div className="rate-product-card-footer">
          {!isOrganization && (
            <div className="rate-product-card-price-row">
              <div>
                {saleState === 'on_sale' && hasMinPrice ? (
                  <>
                    <div className="rate-product-card-muted">
                      {t('fromPrice')}
                    </div>
                    <div className="rate-product-card-price">
                      {formatProductCardVnd(
                        safeMinPrice,
                        locale,
                        currency,
                        categoryPath,
                        priceUnit
                      )}
                      <RadarBadge
                        signal={radarSignal}
                        compact
                        className="rate-product-card-price-delta"
                      />
                    </div>
                  </>
                ) : hasUpToOnly ? (
                  <>
                    <div className="rate-product-card-muted">
                      {t('refPrice')}
                    </div>
                    <div className="rate-product-card-price">
                      {t('priceUpTo', {
                        price: formatProductCardVnd(
                          safeMaxPrice,
                          locale,
                          currency,
                          categoryPath,
                          priceUnit
                        ),
                      })}
                      <RadarBadge
                        signal={radarSignal}
                        compact
                        className="rate-product-card-price-delta"
                      />
                    </div>
                  </>
                ) : (isPlace || isService) &&
                  saleState !== 'discontinued' &&
                  saleState !== 'coming_soon' ? (
                  <>
                    <div className="rate-product-card-muted">
                      {t('refPrice')}
                    </div>
                    <div className="rate-product-card-price text-fg-muted!">
                      -
                    </div>
                  </>
                ) : (
                  <div
                    className="rate-product-card-muted font-semibold"
                    data-sale-state={saleState}
                  >
                    {tSale(
                      saleStateLabelKey(
                        saleState === 'on_sale' ? 'no_stock' : saleState
                      )
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="rate-product-card-cta">
            <Button variant="primary" size="sm" asChild>
              <IntentLink
                href={href}
                aria-label={t('viewDetailsAria', { name })}
              >
                {t('viewDetails')}
              </IntentLink>
            </Button>
            {!isOrganization && (
              <Button variant="outline" size="sm" asChild>
                <IntentLink
                  href={`/inspect?q=${encodeURIComponent(safeSlug)}`}
                  title={t('priceHistoryTitle')}
                  aria-label={t('priceHistoryAria', { name })}
                >
                  <SpriteIcon name="graphUpArrow" aria-hidden="true" />
                  <span>{t('priceHistory')}</span>
                </IntentLink>
              </Button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
