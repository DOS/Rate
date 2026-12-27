'use client';

import React from 'react';
import { useTranslations } from 'next-intl';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import { formatListingPrice } from '@/lib/locale-format';
import { formatOriginCountryLabel } from '@/lib/origin-code-verify';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import type {
  ProductCertificationVerificationStatus,
  ProductOriginProvenance,
} from '@/lib/product-origin-profile';
import { buildDosChainVerifyLabels } from '@/lib/product-origin-verify-meta';
import LazyDosChainOriginVerifyDrawer from '@/components/product/LazyDosChainOriginVerifyDrawer';
import {
  resolveCatalogDisplayOrigin,
  type OriginCatalogLookupOutcome,
} from './origin-catalog-lookup';

export interface OriginCatalogMatchCardProps {
  readonly outcome: OriginCatalogLookupOutcome;
  readonly locale: string;
  readonly quickSearchName: string;
  readonly onQuickSearchNameChange: (value: string) => void;
  readonly onQuickSearchSubmit: (e: React.FormEvent) => void;
}

const AUTHORITATIVE_ORIGIN_PROVENANCES: ReadonlySet<ProductOriginProvenance> =
  new Set(['brand_official', 'regulatory_registry']);

function originCatalogCountryLabelKey(
  provenance: ProductOriginProvenance
): string {
  if (AUTHORITATIVE_ORIGIN_PROVENANCES.has(provenance)) {
    return 'originCatalogOriginCountryLabel';
  }
  if (provenance === 'open_catalog') {
    return 'originCatalogOriginCountrySellerStatedLabel';
  }
  return 'originCatalogOriginCountryGeneralLabel';
}

function provenanceBadgeVariant(
  provenance: ProductOriginProvenance
): BadgeProps['variant'] {
  switch (provenance) {
    case 'brand_official':
    case 'regulatory_registry':
      return 'success';
    case 'authorized_distributor':
      return 'info';
    case 'community_verified':
      return 'warning';
    case 'open_catalog':
    default:
      return 'secondary';
  }
}

function certStatusBadgeVariant(
  status: ProductCertificationVerificationStatus
): BadgeProps['variant'] {
  switch (status) {
    case 'authority_matched':
    case 'brand_attested':
      return 'success';
    case 'format_valid':
      return 'info';
    case 'expired':
      return 'warning';
    case 'revoked':
      return 'danger';
    default:
      return 'secondary';
  }
}

export default function OriginCatalogMatchCard({
  outcome,
  locale,
  quickSearchName,
  onQuickSearchNameChange,
  onQuickSearchSubmit,
}: OriginCatalogMatchCardProps) {
  const t = useTranslations('inspect');

  if (outcome.status === 'idle') {
    return null;
  }

  const renderQuickSearchForm = () => (
    <form
      onSubmit={onQuickSearchSubmit}
      className="flex flex-col gap-[8px] sm:flex-row"
    >
      <Input
        type="text"
        value={quickSearchName}
        onChange={(e) => onQuickSearchNameChange(e.target.value)}
        placeholder={t('originCatalogQuickSearchPlaceholder')}
        aria-label={t('originCatalogQuickSearchPlaceholder')}
        className="h-11 min-w-0 flex-1 text-[14px]"
      />
      <Button
        type="submit"
        variant="primary"
        size="default"
        className="min-h-[44px] shrink-0 sm:min-h-11"
      >
        <InspectIcon name="search" aria-hidden="true" />
        <span>{t('originCatalogQuickSearchBtn')}</span>
      </Button>
    </form>
  );

  return (
    <div
      className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
      data-testid="origin-catalog-crosscheck"
    >
      <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.3]! font-bold! text-fg-primary!">
        {t('originCatalogMatchHeading')}
      </h3>

      {outcome.status === 'loading' && (
        <p
          className="m-[0px]! text-[13px]! text-fg-secondary!"
          data-testid="origin-catalog-loading"
        >
          {t('originCatalogSearching')}
        </p>
      )}

      {outcome.status === 'matched' &&
        (() => {
          const displayTitle =
            formatProductDisplayTitle(
              {
                slug: outcome.match.slug,
                name: outcome.match.name,
                brand: outcome.match.brand,
              },
              locale,
              { categorySlug: outcome.match.categorySlug }
            ) || outcome.match.name;
          const priceCurrency = resolveListingPriceCurrency({
            categorySlug: outcome.match.categorySlug,
          });
          const matchedIdentifier = outcome.match.matchedIdentifier;
          const displayOrigin =
            outcome.match.displayOrigin ??
            resolveCatalogDisplayOrigin(
              matchedIdentifier,
              outcome.match.originProfile
            );
          const isConflictedOrigin = displayOrigin?.status === 'conflicted';
          const resolvedCountryOfOrigin =
            displayOrigin?.status === 'resolved'
              ? displayOrigin.countryOfOrigin
              : null;
          const showProfileProvenanceInline =
            displayOrigin != null &&
            Boolean(matchedIdentifier) &&
            matchedIdentifier?.provenance !== displayOrigin.provenance;
          const hasOriginMeta = Boolean(
            resolvedCountryOfOrigin ||
            isConflictedOrigin ||
            matchedIdentifier?.marketCode ||
            matchedIdentifier?.authorizedDistributor
          );
          const provenanceForBadge =
            matchedIdentifier?.provenance ?? displayOrigin?.provenance ?? null;
          return (
            <div
              className="flex flex-col gap-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
              data-testid="origin-catalog-match-card"
            >
              <div className="flex flex-wrap items-center gap-[6px]">
                <Badge
                  variant="success"
                  className="max-w-full text-left whitespace-normal"
                >
                  <InspectIcon name="checkCircleFill" aria-hidden="true" />
                  <span>{t('originCatalogMatchedBadge')}</span>
                </Badge>
                {provenanceForBadge && (
                  <Badge
                    variant={provenanceBadgeVariant(provenanceForBadge)}
                    className="max-w-full text-left whitespace-normal"
                  >
                    {t(`originCatalogProv_${provenanceForBadge}`)}
                  </Badge>
                )}
              </div>

              <div className="flex min-w-0 items-start gap-[12px]">
                {outcome.match.thumbnailUrl && (
                  <img
                    src={outcome.match.thumbnailUrl}
                    alt={displayTitle}
                    width={64}
                    height={64}
                    loading="lazy"
                    decoding="async"
                    className="h-[64px] w-[64px] shrink-0 rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated object-contain p-[4px]"
                    data-testid="origin-catalog-match-thumb"
                  />
                )}
                <div className="min-w-0 flex-1">
                  {outcome.match.brand && (
                    <div className="mb-[2px] text-[12px] font-semibold text-fg-secondary">
                      {outcome.match.brand}
                    </div>
                  )}
                  <div
                    className="break-words text-[15px] leading-[1.35] font-bold text-fg-primary"
                    data-testid="origin-catalog-match-name"
                  >
                    {displayTitle}
                  </div>

                  {/* Strictly 5-star ratings only: buyer before expert */}
                  <div className="mt-[8px] flex flex-wrap items-center gap-[10px]">
                    {outcome.match.userRating5 != null ? (
                      <StarRating
                        value={outcome.match.userRating5}
                        count={
                          outcome.match.totalReviews > 0
                            ? outcome.match.totalReviews
                            : undefined
                        }
                        size="sm"
                      />
                    ) : (
                      <span className="text-[12px] text-fg-secondary">
                        {t('userNoScore')}
                      </span>
                    )}
                    {outcome.match.expertRating5 != null && (
                      <ExpertStarRating
                        score10={Math.min(10, outcome.match.expertRating5 * 2)}
                        size="sm"
                      />
                    )}
                  </div>

                  {outcome.match.minPriceVnd != null && (
                    <div className="mt-[8px] flex flex-wrap items-baseline gap-x-[8px] gap-y-[2px]">
                      <span className="text-[12px] text-fg-secondary">
                        {t('originCatalogPriceLabel')}:
                      </span>
                      <span
                        className="rate-tabular text-[15px] font-bold text-ink-danger"
                        data-testid="origin-catalog-match-price"
                      >
                        {formatListingPrice(
                          outcome.match.minPriceVnd,
                          priceCurrency,
                          locale
                        )}
                      </span>
                      {outcome.match.merchantCount != null && (
                        <span
                          className="text-[12px] text-fg-secondary"
                          data-testid="origin-catalog-merchant-count"
                        >
                          (
                          {t('originCatalogMerchantCount', {
                            count: outcome.match.merchantCount,
                          })}
                          )
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {hasOriginMeta && (
                <dl
                  className="m-[0px] grid grid-cols-1 gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[12px] leading-[1.45] sm:grid-cols-2"
                  data-testid="origin-catalog-origin-meta"
                >
                  {resolvedCountryOfOrigin && displayOrigin && (
                    <div className="flex min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[4px]">
                      <dt className="text-fg-secondary">
                        {t(
                          originCatalogCountryLabelKey(displayOrigin.provenance)
                        )}
                        :
                      </dt>
                      <dd
                        className="m-[0px] break-words font-semibold text-fg-primary"
                        data-testid="origin-catalog-origin-country"
                      >
                        {formatOriginCountryLabel(
                          resolvedCountryOfOrigin,
                          locale
                        )}
                      </dd>
                      {showProfileProvenanceInline && displayOrigin && (
                        <Badge
                          variant={provenanceBadgeVariant(
                            displayOrigin.provenance
                          )}
                          className="max-w-full text-left whitespace-normal"
                          data-testid="origin-catalog-origin-profile-prov"
                        >
                          {t(`originCatalogProv_${displayOrigin.provenance}`)}
                        </Badge>
                      )}
                    </div>
                  )}
                  {isConflictedOrigin && displayOrigin && (
                    <div
                      className="flex min-w-0 flex-col gap-[4px] sm:col-span-2"
                      data-testid="origin-catalog-origin-conflicted"
                    >
                      <div className="flex flex-wrap items-center gap-[6px]">
                        <Badge
                          variant="warning"
                          className="max-w-full text-left whitespace-normal"
                        >
                          {t('originCatalogOriginConflictedBadge')}
                        </Badge>
                        {showProfileProvenanceInline && (
                          <Badge
                            variant={provenanceBadgeVariant(
                              displayOrigin.provenance
                            )}
                            className="max-w-full text-left whitespace-normal"
                            data-testid="origin-catalog-origin-profile-prov"
                          >
                            {t(`originCatalogProv_${displayOrigin.provenance}`)}
                          </Badge>
                        )}
                      </div>
                      {displayOrigin.conflictingCountries.length > 0 && (
                        <div className="flex min-w-0 flex-wrap gap-x-[6px]">
                          <dt className="text-fg-secondary">
                            {t('originCatalogConflictingCountriesLabel')}:
                          </dt>
                          <dd
                            className="m-[0px] break-words font-semibold text-fg-primary"
                            data-testid="origin-catalog-conflicting-countries"
                          >
                            {displayOrigin.conflictingCountries
                              .map((code) =>
                                formatOriginCountryLabel(code, locale)
                              )
                              .join(', ')}
                          </dd>
                        </div>
                      )}
                    </div>
                  )}
                  {matchedIdentifier?.marketCode && (
                    <div className="flex min-w-0 flex-wrap gap-x-[6px]">
                      <dt className="text-fg-secondary">
                        {t('originCatalogMarketCodeLabel')}:
                      </dt>
                      <dd className="m-[0px] font-mono font-semibold text-fg-primary">
                        {matchedIdentifier.marketCode}
                      </dd>
                    </div>
                  )}
                  {matchedIdentifier?.authorizedDistributor && (
                    <div className="flex min-w-0 flex-wrap gap-x-[6px] sm:col-span-2">
                      <dt className="text-fg-secondary">
                        {t('originCatalogDistributorLabel')}:
                      </dt>
                      <dd className="m-[0px] break-words font-semibold text-fg-primary">
                        {matchedIdentifier.authorizedDistributor}
                      </dd>
                    </div>
                  )}
                </dl>
              )}

              {outcome.match.certifications.length > 0 && (
                <div
                  className="flex flex-col gap-[8px]"
                  data-testid="origin-catalog-certifications"
                >
                  <div className="text-[12px] font-bold text-fg-primary">
                    {t('originCatalogCertsHeading')}
                  </div>
                  <div className="flex flex-col gap-[8px]">
                    {outcome.match.certifications.map((cert) => (
                      <div
                        key={cert.id}
                        className="flex min-w-0 flex-col gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px]"
                        data-testid="origin-catalog-cert-item"
                      >
                        <div className="flex flex-wrap items-center gap-[6px]">
                          <Badge
                            variant="default"
                            className="max-w-full text-left whitespace-normal"
                          >
                            {t(`originCatalogCert_${cert.certType}`)}
                          </Badge>
                          <Badge
                            variant={certStatusBadgeVariant(
                              cert.verificationStatus
                            )}
                            className="max-w-full text-left whitespace-normal"
                          >
                            {t(
                              `originCatalogStatus_${cert.verificationStatus}`
                            )}
                          </Badge>
                          {cert.vietnameseSubLabelRequired && (
                            <Badge
                              variant="warning"
                              className="max-w-full text-left whitespace-normal"
                            >
                              {t('originCatalogSubLabelBadge')}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-[10px] gap-y-[2px] text-[12px] leading-[1.45]">
                          <span className="rate-tabular break-all font-mono font-semibold text-fg-primary">
                            {cert.certNumber}
                          </span>
                          <span className="break-words text-fg-secondary">
                            {cert.issuingAuthority}
                          </span>
                          {cert.officialLookupUrl && (
                            <a
                              href={cert.officialLookupUrl}
                              target="_blank"
                              rel="noopener noreferrer nofollow"
                              className="font-medium text-ink-primary underline underline-offset-2"
                            >
                              {t('originCatalogOfficialLookup')}
                            </a>
                          )}
                        </div>
                        {(cert.holderName || cert.expiresAt) && (
                          <div
                            className="flex flex-wrap items-center gap-x-[12px] gap-y-[2px] text-[12px] leading-[1.45] text-fg-secondary"
                            data-testid="origin-catalog-cert-meta"
                          >
                            {cert.holderName && (
                              <span
                                className="break-words"
                                data-testid="origin-catalog-cert-holder"
                              >
                                {t('originCatalogCertHolderLabel')}:{' '}
                                <strong className="font-medium text-fg-primary">
                                  {cert.holderName}
                                </strong>
                              </span>
                            )}
                            {cert.expiresAt && (
                              <span
                                className="rate-tabular"
                                data-testid="origin-catalog-cert-expires"
                              >
                                {t('originCatalogCertExpiresLabel')}:{' '}
                                <strong className="font-medium text-fg-primary">
                                  {cert.expiresAt}
                                </strong>
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {outcome.match.attestation && (
                <LazyDosChainOriginVerifyDrawer
                  attestation={outcome.match.attestation}
                  expectedMasterProductId={outcome.match.masterProductId}
                  expectedGtin={outcome.gtin}
                  labels={buildDosChainVerifyLabels(t, 'originCatalogDosChain')}
                  locale={locale}
                  compact
                />
              )}

              <div className="pt-[2px]">
                <Button
                  asChild
                  variant="outline-primary"
                  size="sm"
                  className="min-h-[44px] w-full sm:min-h-9 sm:w-auto"
                >
                  <IntentLink
                    href={outcome.match.href}
                    data-testid="origin-catalog-product-link"
                  >
                    <span>{t('originCatalogViewProductBtn')}</span>
                    <InspectIcon name="arrowRight" aria-hidden="true" />
                  </IntentLink>
                </Button>
              </div>
            </div>
          );
        })()}

      {outcome.status === 'unmatched' && (
        <div
          className="flex flex-col gap-[12px]"
          data-testid="origin-catalog-fallback"
          data-schema-ready={outcome.schemaReady ? 'true' : 'false'}
        >
          <div>
            <div className="mb-[4px] text-[14px] font-semibold text-fg-primary">
              {t('originCatalogNoMatchTitle')}
            </div>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {outcome.schemaReady
                ? t('originCatalogNoMatchDesc')
                : t('originCatalogPendingDesc')}
            </p>
          </div>
          {renderQuickSearchForm()}
        </div>
      )}

      {(outcome.status === 'rate_limited' || outcome.status === 'error') && (
        <div
          className="flex flex-col gap-[12px]"
          data-testid="origin-catalog-fallback"
          data-error-kind={outcome.status}
        >
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {outcome.status === 'rate_limited'
              ? t('originCatalogRateLimited')
              : t('originCatalogMatchError')}
          </p>
          {renderQuickSearchForm()}
        </div>
      )}
    </div>
  );
}
