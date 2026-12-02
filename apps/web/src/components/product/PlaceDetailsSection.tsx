import { getTranslations } from 'next-intl/server';
import {
  BsBuilding,
  BsClock,
  BsGeoAlt,
  BsGlobe,
  BsMap,
  BsShopWindow,
  BsStarFill,
  BsTelephone,
} from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import { formatDecimal } from '@/lib/locale-format';
import { formatScoreFixed } from '@/lib/rating-display';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  extractPlaceDisplayFacts,
  formatPlaceLocationBadge,
  sanitizePlaceText,
  type PlaceBranchSibling,
  type PlaceDetail,
} from '@/lib/place-details';

export interface PlaceDetailsSectionProps {
  readonly locale: string;
  readonly categorySlug: string;
  readonly placeDetail: PlaceDetail | null;
  readonly branches: readonly PlaceBranchSibling[];
  readonly fallbackPriceMin?: number | null;
  readonly fallbackPriceMax?: number | null;
}

export default async function PlaceDetailsSection({
  locale,
  categorySlug,
  placeDetail,
  branches,
  fallbackPriceMin,
  fallbackPriceMax,
}: PlaceDetailsSectionProps) {
  const t = await getTranslations({ locale, namespace: 'placeDetail' });

  const {
    locationBadge,
    cleanAddress,
    cleanCuisine,
    cleanOpeningHours,
    safePhone,
    safeWebsite,
    coords,
    safeTier,
    safeStarRating,
    formattedPriceRange,
    safeWebsiteHost,
    hasPlaceFacts,
  } = extractPlaceDisplayFacts({
    placeDetail,
    branches,
    categorySlug,
    locale,
    fallbackPriceMin,
    fallbackPriceMax,
  });

  if (!hasPlaceFacts) {
    return null;
  }

  return (
    <section
      id="place-details-section"
      className="mb-[24px] py-[0px]!"
      data-testid="place-details-section"
    >
      <Card>
        <CardContent className="p-[20px] sm:p-[24px]">
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <h2 className="mb-[0px]! flex items-center gap-[8px] text-[1.125rem]! leading-[1.35]! font-bold! text-fg-primary!">
              <BsShopWindow
                className="shrink-0 text-ink-primary"
                aria-hidden="true"
              />
              <span>{t('heading')}</span>
            </h2>

            <div className="flex flex-wrap items-center gap-[8px]">
              {locationBadge && (
                <Badge variant="default" data-testid="place-location-badge">
                  <BsGeoAlt
                    className="shrink-0 text-ink-primary"
                    aria-hidden="true"
                  />
                  <span>{locationBadge}</span>
                </Badge>
              )}
              {cleanCuisine && (
                <Badge variant="secondary" data-testid="place-cuisine-badge">
                  {cleanCuisine}
                </Badge>
              )}
              {safeStarRating !== null && (
                <Badge variant="warning" data-testid="place-star-rating-badge">
                  <BsStarFill
                    className="shrink-0 text-ink-warning"
                    aria-hidden="true"
                  />
                  <span>
                    {t('starRatingBadge', {
                      stars: formatDecimal(safeStarRating, locale, 1),
                    })}
                  </span>
                </Badge>
              )}
              {safeTier && (
                <Badge variant="success" data-testid="place-price-tier-badge">
                  {safeTier}
                </Badge>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[12px] md:grid-cols-2">
            {formattedPriceRange && (
              <div>
                <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('referencePriceLabel')}
                  </div>
                  <div
                    className="rate-tabular text-[15px] font-bold text-ink-primary"
                    data-testid="place-price-range"
                  >
                    {formattedPriceRange}
                  </div>
                </div>
              </div>
            )}

            {cleanOpeningHours && (
              <div>
                <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] flex items-center gap-[6px] text-[13px] text-fg-secondary">
                    <BsClock className="shrink-0" aria-hidden="true" />
                    <span>{t('openingHoursLabel')}</span>
                  </div>
                  <div
                    className="text-[15px] font-medium text-fg-primary"
                    data-testid="place-hours"
                  >
                    {cleanOpeningHours}
                  </div>
                </div>
              </div>
            )}

            {(cleanAddress || coords) && (
              <div className="md:col-span-2">
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] flex items-center gap-[6px] text-[13px] text-fg-secondary">
                    <BsGeoAlt className="shrink-0" aria-hidden="true" />
                    <span>{t('addressLabel')}</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-[10px]">
                    {cleanAddress ? (
                      <span
                        className="min-w-0 break-words text-[15px] font-medium text-fg-primary"
                        data-testid="place-address"
                      >
                        {cleanAddress}
                      </span>
                    ) : (
                      <span className="rate-tabular text-[13px] text-fg-secondary">
                        {coords ? `${coords.latText}, ${coords.lngText}` : ''}
                      </span>
                    )}
                    {coords && (
                      <Button variant="outline-primary" size="sm" wrap asChild>
                        <a
                          href={coords.mapUrl}
                          target="_blank"
                          rel="noopener noreferrer nofollow ugc"
                          data-testid="place-map-link"
                        >
                          <BsMap aria-hidden="true" />
                          <span>{t('viewOnMap')}</span>
                        </a>
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {(safePhone || safeWebsite) && (
              <div className="md:col-span-2">
                <div className="flex flex-wrap items-center gap-[12px] pt-[4px]">
                  {safePhone && (
                    <Button variant="outline" size="sm" wrap asChild>
                      <a href={safePhone.href} data-testid="place-phone-link">
                        <BsTelephone aria-hidden="true" />
                        <span className="rate-tabular">
                          {safePhone.display}
                        </span>
                      </a>
                    </Button>
                  )}
                  {safeWebsite && (
                    <Button variant="outline" size="sm" wrap asChild>
                      <a
                        href={safeWebsite}
                        target="_blank"
                        rel="noopener noreferrer nofollow ugc"
                        data-testid="place-website-link"
                      >
                        <BsGlobe aria-hidden="true" />
                        <span className="break-all">
                          {safeWebsiteHost ?? t('websiteLabel')}
                        </span>
                      </a>
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>

          {branches.length > 0 && (
            <div
              className="mt-[20px] border-t-[1px] border-solid border-border-subtle pt-[16px]"
              data-testid="place-branches-section"
            >
              <h3 className="mb-[10px]! flex items-center gap-[8px] text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                <BsBuilding
                  className="shrink-0 text-fg-secondary"
                  aria-hidden="true"
                />
                <span>{t('otherBranchesHeading')}</span>
              </h3>
              <div className="grid grid-cols-1 gap-[10px] md:grid-cols-2">
                {branches.map((branch) => {
                  const branchLoc = formatPlaceLocationBadge(
                    branch.district_code,
                    branch.province_code,
                    locale
                  );
                  const branchAddr = sanitizePlaceText(branch.address, 140);
                  const branchScore =
                    typeof branch.rating_score === 'number' &&
                    Number.isFinite(branch.rating_score) &&
                    branch.rating_score > 0
                      ? formatScoreFixed(branch.rating_score, 1)
                      : null;
                  return (
                    <div key={branch.master_id}>
                      <Link
                        href={branch.href}
                        data-slot="link"
                        className="block h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px] text-fg-primary no-underline transition-colors hover:border-border-strong hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        <div className="flex items-start justify-between gap-[8px]">
                          <span className="min-w-0 break-words text-[14px] font-semibold text-fg-primary">
                            {branch.name}
                          </span>
                          {branchScore && (
                            <Badge
                              variant="warning"
                              className="rate-tabular shrink-0"
                            >
                              <BsStarFill
                                className="shrink-0 text-ink-warning"
                                aria-hidden="true"
                              />
                              <span>{branchScore}</span>
                            </Badge>
                          )}
                        </div>
                        {(branchAddr || branchLoc) && (
                          <div className="mt-[4px] truncate text-[13px] text-fg-secondary">
                            {branchAddr ?? branchLoc}
                          </div>
                        )}
                      </Link>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
