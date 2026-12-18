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
import type { RadarSignal } from '@/lib/deal-radar';
import { contentLang } from '@/lib/content-lang';
import { formatPlaceBrandLabel } from '@/lib/place-details';
import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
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
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import { resolveVariantLabelKind } from '@/lib/item-directory';
import { localizeVariantLabel } from '@/lib/variant-label-locale';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import { expertScore10ToStars5 } from '@/lib/rating-display';
import { Badge } from '@/components/ui/badge';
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
  /** Other stored images, tried in order when the thumbnail fails to load (DOS/Rate#2197). */
  readonly imageFallbacks?: readonly string[];
  /** Short facts shown after the brand, e.g. "8GB RAM", "120Hz". */
  readonly tags?: readonly string[];
  /**
   * Concise short summary (`rate.items.description`) clamped to 2 lines in body
   * track 5 (DOS/Rate#4163). Falls back to a localized brand + category summary
   * when null or empty.
   */
  readonly description?: string | null;
  /** Optional localized category label override for the empty-description fallback. */
  readonly categoryLabel?: string | null;
  /** Deprecated legacy 3-line spec prop (ignored; kept for type compatibility). */
  readonly specs?: readonly ProductCardSpec[];
  readonly userScore: number | null;
  readonly reviewCount: number;
  readonly expertScore: number | null;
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
   * An Item's variants (sizes or service plans/tenors), each linking to the
   * Item with that variant preselected (DOS/Rate#1155, #2057). With them the
   * price reads "from".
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
const PRODUCT_CARD_HTML_TAG_RE = /<[^>]*>/g;
const PRODUCT_CARD_EM_EN_DASH_RE = /[\u2013\u2014]|&(?:m|n)dash;/gi;
const PRODUCT_CARD_TEN_SCALE_RE = /\b(\d{1,2}(?:[.,]\d+)?)\s*\/\s*10\b/g;
const PRODUCT_CARD_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_PRODUCT_CARD_DESCRIPTION_LEN = 220;

export function sanitizeProductCardDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded = value.length > 4_096 ? value.slice(0, 4_096) : value;
  const cleaned = bounded
    .replace(PRODUCT_CARD_LONE_SURROGATE_RE, '')
    .replace(PRODUCT_CARD_HTML_TAG_RE, ' ')
    .replace(PRODUCT_CARD_EM_EN_DASH_RE, '-')
    .replace(PRODUCT_CARD_TEN_SCALE_RE, (_match, rawScore: string) => {
      const numeric = Number(String(rawScore).replace(',', '.'));
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 10) return '';
      const stars5 = expertScore10ToStars5(numeric);
      return stars5 !== null ? `★ ${stars5.toFixed(1)}` : '';
    })
    .replace(/[\r\n\t]+/g, ' ')
    .replace(PRODUCT_CARD_CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= MAX_PRODUCT_CARD_DESCRIPTION_LEN) return cleaned;
  const lastCode = cleaned.charCodeAt(MAX_PRODUCT_CARD_DESCRIPTION_LEN - 1);
  const safeSlice =
    lastCode >= 0xd800 && lastCode <= 0xdbff
      ? cleaned.slice(0, MAX_PRODUCT_CARD_DESCRIPTION_LEN - 1)
      : cleaned.slice(0, MAX_PRODUCT_CARD_DESCRIPTION_LEN);
  return safeSlice.trim();
}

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
 * (media, meta, two-line title, scores, two-line description, price with
 * compact inline delta, actions) keep every card in a row aligned whatever
 * data a product has.
 */
export default function ProductCard({
  slug,
  href,
  categoryPath,
  name,
  brand,
  thumbnail,
  imageFallbacks,
  tags = [],
  description,
  categoryLabel,
  userScore,
  reviewCount,
  expertScore,
  isAutomatedBenchmark = false,
  radarSignal,
  minPrice,
  maxPrice,
  currency,
  priceUnit,
  merchantCount,
  saleState = 'on_sale',
  verified = false,
  sizeChips = [],
  hasMultipleVariantPrices = false,
  entityType = null,
  imageLoading,
  fetchPriority,
}: ProductCardProps) {
  const t = useTranslations('productCard');
  const tNav = useTranslations('rate.nav');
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
  const variantLabelKind = resolveVariantLabelKind(categoryPath);
  const variantChipsAriaLabel =
    variantLabelKind === 'plans'
      ? t('plansLabel')
      : variantLabelKind === 'options'
        ? t('optionsLabel')
        : t('sizesLabel');
  const safeMinPrice = sanitizeProductCardPriceVnd(minPrice, currency);
  const safeMaxPrice = sanitizeProductCardPriceVnd(maxPrice, currency);
  const hasMinPrice = safeMinPrice > 0;
  const hasRange =
    saleState === 'on_sale' && hasMinPrice && safeMaxPrice > safeMinPrice;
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
  const safeMerchantCount = sanitizeProductCardCount(merchantCount);
  const safeSlug = sanitizeProductCardSlug(slug);
  const mediaTransitionName = buildProductMediaViewTransitionName(safeSlug);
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
  const formattedBrand = formatPlaceBrandLabel(brand, locale);
  const meta = [formattedBrand, ...(Array.isArray(tags) ? tags : [])].filter(
    Boolean
  );
  const cleanDescription = sanitizeProductCardDescription(description);
  const resolvedCategoryLabel =
    sanitizeProductCardDescription(categoryLabel) ||
    (isCanonicalCategorySlug(normalizedCategorySlug) &&
    tNav.has(normalizedCategorySlug)
      ? tNav(normalizedCategorySlug)
      : '');
  const cleanBrandLabel = formattedBrand.trim();
  const brandLang = cleanBrandLabel
    ? contentLang(cleanBrandLabel, locale)
    : undefined;
  const categoryLang = resolvedCategoryLabel
    ? contentLang(resolvedCategoryLabel, locale)
    : undefined;
  const brandVal = (chunks: React.ReactNode): React.ReactNode =>
    brandLang ? <span lang={brandLang}>{chunks}</span> : chunks;
  const catVal = (chunks: React.ReactNode): React.ReactNode =>
    categoryLang ? <span lang={categoryLang}>{chunks}</span> : chunks;
  const fallbackDescription: React.ReactNode = isOrganization
    ? resolvedCategoryLabel
      ? t.rich('fallbackOrgCat', {
          category: resolvedCategoryLabel,
          catVal,
        })
      : t('fallbackGeneric')
    : isPlace
      ? cleanBrandLabel && resolvedCategoryLabel
        ? t.rich('fallbackPlaceBrandCat', {
            brand: cleanBrandLabel,
            category: resolvedCategoryLabel,
            brandVal,
            catVal,
          })
        : resolvedCategoryLabel
          ? t.rich('fallbackPlaceCat', {
              category: resolvedCategoryLabel,
              catVal,
            })
          : t('fallbackGeneric')
      : isService
        ? cleanBrandLabel && resolvedCategoryLabel
          ? t.rich('fallbackServiceBrandCat', {
              brand: cleanBrandLabel,
              category: resolvedCategoryLabel,
              brandVal,
              catVal,
            })
          : resolvedCategoryLabel
            ? t.rich('fallbackServiceCat', {
                category: resolvedCategoryLabel,
                catVal,
              })
            : t('fallbackGeneric')
        : cleanBrandLabel && resolvedCategoryLabel
          ? t.rich('fallbackProductBrandCat', {
              brand: cleanBrandLabel,
              category: resolvedCategoryLabel,
              brandVal,
              catVal,
            })
          : resolvedCategoryLabel
            ? t.rich('fallbackProductCat', {
                category: resolvedCategoryLabel,
                catVal,
              })
            : cleanBrandLabel
              ? t.rich('fallbackProductBrand', {
                  brand: cleanBrandLabel,
                  brandVal,
                })
              : t('fallbackGeneric');
  const displayDescription: React.ReactNode =
    cleanDescription || fallbackDescription;

  const mediaLinkNode = (
    <IntentLink
      href={href}
      className="rate-product-card-media-link"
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
          {...(safeImageFallbacks ? { fallbackSrcs: safeImageFallbacks } : {})}
          alt=""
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
        <p className="rate-product-card-meta">{meta.join(' · ')}</p>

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
          <span className="rate-user-stars">
            <RatingRoleIcon kind="user" muted={safeUserScore == null} />
            <StarRating
              value={safeUserScore}
              count={safeReviewCount}
              size="sm"
              emptyLabel={t('noReviews')}
            />
          </span>
          <ExpertStarRating
            score10={safeExpertScore}
            size="sm"
            showEmptyStars
            isAutomatedBenchmark={isAutomatedBenchmark === true}
          />
        </div>

        <p
          className="rate-product-card-desc"
          {...(cleanDescription
            ? { lang: contentLang(cleanDescription, locale) }
            : {})}
        >
          {displayDescription}
        </p>

        {sizeChips.length > 0 && (
          <ul
            className="rate-product-card-sizes"
            aria-label={variantChipsAriaLabel}
          >
            {sizeChips.map((chip) => (
              <li key={chip.href}>
                <Badge variant="outline" asChild>
                  <IntentLink
                    href={chip.href}
                    aria-label={`${name} ${localizeVariantLabel(chip.label, locale)}`}
                  >
                    {localizeVariantLabel(chip.label, locale)}
                  </IntentLink>
                </Badge>
              </li>
            ))}
          </ul>
        )}

        <div className="rate-product-card-footer">
          {!isOrganization && (
            <div className="rate-product-card-price-row">
              <div>
                {saleState === 'on_sale' && hasMinPrice ? (
                  <>
                    <div className="rate-product-card-muted">
                      {sizeChips.length > 0 || hasMultipleVariantPrices
                        ? t('fromPrice')
                        : t('refPrice')}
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
              {(hasRange || safeMerchantCount > 0) && (
                <div className="rate-product-card-price-aside">
                  {[
                    hasRange
                      ? t('priceUpTo', {
                          price: formatProductCardVnd(
                            safeMaxPrice,
                            locale,
                            currency,
                            categoryPath,
                            priceUnit
                          ),
                        })
                      : null,
                    safeMerchantCount > 0
                      ? t('sources', { count: safeMerchantCount })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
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
