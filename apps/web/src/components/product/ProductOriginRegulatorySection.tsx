import type {
  CanonicalDisplayOrigin,
  ProductCertificationRecord,
  ProductCertificationVerificationStatus,
  ProductIdentifierRecord,
  ProductOriginProfile,
  ProductOriginProvenance,
} from '@/lib/product-origin-profile';
import {
  formatOriginCountryLabel,
  getCategoryRegulatoryChecklist,
  normalizeGtinQuery,
  resolveCanonicalDisplayOrigin,
} from '@/lib/product-origin-profile';
import { buildDosChainVerifyLabels } from '@/lib/product-origin-verify-meta';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import LazyDosChainOriginVerifyDrawer from '@/components/product/LazyDosChainOriginVerifyDrawer';

export type OriginTranslator = (key: string) => string;

export interface ProductOriginRegulatorySectionProps {
  readonly profile: ProductOriginProfile;
  readonly categorySlug: string | null;
  readonly masterProductId?: string | null;
  readonly locale?: string | null;
  readonly t: OriginTranslator;
}

const GTIN_IDENTIFIER_TYPES = new Set([
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
]);

const AUTHORITATIVE_ORIGIN_PROVENANCES: ReadonlySet<ProductOriginProvenance> =
  new Set(['brand_official', 'regulatory_registry']);

const INSPECT_ORIGIN_HREF = '/inspect?tab=origin';
const PUBLIC_GTIN_DIGITS_RE = /^[0-9]{8}$|^[0-9]{12,14}$/;

/**
 * Builds the `/inspect` CTA href dynamically for a product's identifiers.
 * Deep-links with `?tab=origin&q=<gtin>` ONLY when a public retail GTIN
 * (`ean13`, `ean8`, `upc_a`, `gtin14`, `jan`) has a valid digits-only
 * `normalizedValue` passing GS1 Mod-10 verification. Never puts MPN, SKU,
 * serial numbers, or IMEIs in the URL.
 */
function resolveInspectOriginHref(
  identifiers: readonly ProductIdentifierRecord[]
): string {
  for (const item of identifiers) {
    if (!GTIN_IDENTIFIER_TYPES.has(item.identifierType)) continue;
    const candidate = item.normalizedValue.trim();
    if (!PUBLIC_GTIN_DIGITS_RE.test(candidate)) continue;
    const validated = normalizeGtinQuery(candidate);
    if (validated.ok) {
      return `${INSPECT_ORIGIN_HREF}&q=${encodeURIComponent(validated.normalized)}`;
    }
  }
  return INSPECT_ORIGIN_HREF;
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

function originCountryFieldKey(provenance: ProductOriginProvenance): string {
  if (AUTHORITATIVE_ORIGIN_PROVENANCES.has(provenance)) {
    return 'fieldCountryOfOrigin';
  }
  if (provenance === 'open_catalog') {
    return 'fieldCountryOfOriginSellerStated';
  }
  return 'fieldCountryOfOriginGeneral';
}

function resolveStandaloneStatusBadge(
  origin: Extract<CanonicalDisplayOrigin, { status: 'resolved' }>
): {
  readonly labelKey: string;
  readonly variant: BadgeProps['variant'];
} {
  if (origin.provenance === 'open_catalog') {
    return {
      labelKey: 'originStatusSellerStated',
      variant: 'secondary',
    };
  }
  if (
    !AUTHORITATIVE_ORIGIN_PROVENANCES.has(origin.provenance) &&
    origin.sourceListingCount === 1
  ) {
    return {
      labelKey: 'originStatusSingleSource',
      variant: 'secondary',
    };
  }
  return {
    labelKey: 'originStatusResolved',
    variant: 'default',
  };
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

function renderStandaloneOriginCard(
  origin: CanonicalDisplayOrigin,
  identifierCount: number,
  locale: string | null | undefined,
  t: OriginTranslator
) {
  if (origin.status === 'conflicted') {
    return (
      <div className="mb-[16px]">
        <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.35]! font-semibold! text-fg-primary!">
          {t('standaloneOriginHeading')}
        </h3>
        <div
          className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[16px]"
          data-testid="pdv-origin-standalone-card"
          data-origin-status="conflicted"
          data-origin-source={origin.source}
        >
          <div className="flex flex-wrap items-center justify-between gap-[6px]">
            <Badge variant="warning">{t('originStatusConflicted')}</Badge>
            <Badge variant={provenanceBadgeVariant(origin.provenance)}>
              {t(`prov_${origin.provenance}`)}
            </Badge>
          </div>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('originConflictedNote')}
          </p>
          {(origin.conflictingCountries.length >= 2 ||
            origin.sourceListingCount > 0) && (
            <dl className="m-[0px] grid grid-cols-1 gap-[4px] text-[13px] leading-[1.45]">
              {origin.conflictingCountries.length >= 2 && (
                <div className="flex flex-wrap gap-x-[6px]">
                  <dt className="text-fg-secondary">
                    {t('fieldReportedCountries')}:
                  </dt>
                  <dd
                    className="m-[0px] font-medium text-fg-primary"
                    data-testid="pdv-origin-conflicting-countries"
                  >
                    {origin.conflictingCountries
                      .map((code) => formatOriginCountryLabel(code, locale))
                      .join(', ')}
                  </dd>
                </div>
              )}
              {origin.sourceListingCount > 0 && (
                <div className="flex flex-wrap gap-x-[6px]">
                  <dt className="text-fg-secondary">
                    {t('fieldConflictingListingCount')}:
                  </dt>
                  <dd className="rate-tabular m-[0px] font-medium text-fg-primary">
                    {origin.sourceListingCount}
                  </dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </div>
    );
  }

  const countryLabel = formatOriginCountryLabel(origin.countryOfOrigin, locale);
  const statusBadge = resolveStandaloneStatusBadge(origin);
  const countryFieldKey = originCountryFieldKey(origin.provenance);

  return (
    <div className="mb-[16px]">
      <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.35]! font-semibold! text-fg-primary!">
        {t('standaloneOriginHeading')}
      </h3>
      <div
        className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[16px]"
        data-testid="pdv-origin-standalone-card"
        data-origin-status="resolved"
        data-origin-source={origin.source}
        data-origin-country={origin.countryOfOrigin}
      >
        <div className="flex flex-wrap items-center justify-between gap-[6px]">
          <Badge
            variant={statusBadge.variant}
            data-testid="pdv-origin-status-badge"
          >
            {t(statusBadge.labelKey)}
          </Badge>
          <Badge variant={provenanceBadgeVariant(origin.provenance)}>
            {t(`prov_${origin.provenance}`)}
          </Badge>
        </div>
        <dl className="m-[0px] grid grid-cols-1 gap-[4px] text-[13px] leading-[1.45]">
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">{t(countryFieldKey)}:</dt>
            <dd
              className="m-[0px] font-semibold text-fg-primary"
              data-testid="pdv-origin-country-value"
            >
              {countryLabel}
            </dd>
          </div>
          {origin.provenance === 'open_catalog' &&
            origin.sourceListingCount === 1 && (
              <div className="flex flex-wrap gap-x-[6px]">
                <dt className="text-fg-secondary">{t('fieldSourceBasis')}:</dt>
                <dd
                  className="m-[0px] font-medium text-fg-primary"
                  data-testid="pdv-origin-single-source"
                >
                  {t('singleSourceListingNote')}
                </dd>
              </div>
            )}
          {origin.provenance === 'open_catalog' &&
            origin.sourceListingCount !== null &&
            origin.sourceListingCount > 1 && (
              <div className="flex flex-wrap gap-x-[6px]">
                <dt className="text-fg-secondary">
                  {t('fieldSourceListingCount')}:
                </dt>
                <dd className="rate-tabular m-[0px] font-medium text-fg-primary">
                  {origin.sourceListingCount}
                </dd>
              </div>
            )}
        </dl>
        {origin.sourceUrl && (
          <div className="pt-[2px]">
            <a
              href={origin.sourceUrl}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="text-[12px] font-medium text-ink-primary underline underline-offset-2"
            >
              {t('sourceLink')}
            </a>
          </div>
        )}
      </div>
      {identifierCount === 0 && (
        <p className="mt-[10px]! mb-[0px]! text-[12px]! leading-[1.45]! text-fg-secondary!">
          {t('standaloneOriginHonestyNote')}
        </p>
      )}
    </div>
  );
}

function renderIdentifierCard(
  item: ProductIdentifierRecord,
  canonicalOrigin: CanonicalDisplayOrigin | null,
  locale: string | null | undefined,
  t: OriginTranslator
) {
  const showIdentifierOriginCountry =
    Boolean(item.countryOfOrigin) &&
    !(
      canonicalOrigin?.source === 'origin_profile' &&
      !AUTHORITATIVE_ORIGIN_PROVENANCES.has(item.provenance)
    );
  return (
    <div
      key={item.id}
      className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[16px]"
      data-testid="pdv-origin-identifier-item"
    >
      <div className="flex flex-wrap items-center justify-between gap-[6px]">
        <Badge variant="default">{t(`type_${item.identifierType}`)}</Badge>
        <Badge variant={provenanceBadgeVariant(item.provenance)}>
          {t(`prov_${item.provenance}`)}
        </Badge>
      </div>
      <div className="rate-tabular break-all font-mono text-[15px] font-semibold text-fg-primary">
        {item.identifierValue}
      </div>
      <dl className="m-[0px] grid grid-cols-1 gap-[4px] text-[13px] leading-[1.45]">
        {item.marketCode && (
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">{t('fieldMarketCode')}:</dt>
            <dd className="m-[0px] font-medium text-fg-primary">
              {item.marketCode}
            </dd>
          </div>
        )}
        {showIdentifierOriginCountry && item.countryOfOrigin && (
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">
              {t(originCountryFieldKey(item.provenance))}:
            </dt>
            <dd className="m-[0px] font-medium text-fg-primary">
              {formatOriginCountryLabel(item.countryOfOrigin, locale)}
            </dd>
          </div>
        )}
        {item.gs1PrefixCountry && (
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">{t('fieldGs1PrefixCountry')}:</dt>
            <dd className="m-[0px] font-medium text-fg-primary">
              {item.gs1PrefixCountry}
            </dd>
          </div>
        )}
        {item.authorizedDistributor && (
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">{t('fieldDistributor')}:</dt>
            <dd className="m-[0px] break-words font-medium text-fg-primary">
              {item.authorizedDistributor}
            </dd>
          </div>
        )}
      </dl>
      {item.sourceUrl && (
        <div className="pt-[2px]">
          <a
            href={item.sourceUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-[12px] font-medium text-ink-primary underline underline-offset-2"
          >
            {t('sourceLink')}
          </a>
        </div>
      )}
    </div>
  );
}

function renderCertificationCard(
  cert: ProductCertificationRecord,
  t: OriginTranslator
) {
  return (
    <div
      key={cert.id}
      className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border border-solid border-border-subtle bg-surface p-[16px]"
      data-testid="pdv-origin-certification-item"
    >
      <div className="flex flex-wrap items-center gap-[6px]">
        <Badge variant="default">{t(`cert_${cert.certType}`)}</Badge>
        <Badge variant={certStatusBadgeVariant(cert.verificationStatus)}>
          {t(`status_${cert.verificationStatus}`)}
        </Badge>
        {cert.vietnameseSubLabelRequired && (
          <Badge variant="warning">{t('subLabelRequiredBadge')}</Badge>
        )}
      </div>
      <dl className="m-[0px] grid grid-cols-1 gap-[4px] text-[13px] leading-[1.45]">
        <div className="flex flex-wrap gap-x-[6px]">
          <dt className="text-fg-secondary">{t('fieldCertNumber')}:</dt>
          <dd className="rate-tabular m-[0px] break-all font-mono font-semibold text-fg-primary">
            {cert.certNumber}
          </dd>
        </div>
        <div className="flex flex-wrap gap-x-[6px]">
          <dt className="text-fg-secondary">{t('fieldIssuingAuthority')}:</dt>
          <dd className="m-[0px] break-words font-medium text-fg-primary">
            {cert.issuingAuthority}
          </dd>
        </div>
        {cert.holderName && (
          <div className="flex flex-wrap gap-x-[6px]">
            <dt className="text-fg-secondary">{t('fieldHolder')}:</dt>
            <dd className="m-[0px] break-words font-medium text-fg-primary">
              {cert.holderName}
            </dd>
          </div>
        )}
        {(cert.issuedAt || cert.expiresAt) && (
          <div className="flex flex-wrap gap-x-[12px] gap-y-[2px]">
            {cert.issuedAt && (
              <span className="text-fg-secondary">
                {t('fieldIssuedAt')}:{' '}
                <strong className="rate-tabular font-medium text-fg-primary">
                  {cert.issuedAt}
                </strong>
              </span>
            )}
            {cert.expiresAt && (
              <span className="text-fg-secondary">
                {t('fieldExpiresAt')}:{' '}
                <strong className="rate-tabular font-medium text-fg-primary">
                  {cert.expiresAt}
                </strong>
              </span>
            )}
          </div>
        )}
      </dl>
      {cert.officialLookupUrl && (
        <div className="pt-[2px]">
          <a
            href={cert.officialLookupUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-[12px] font-medium text-ink-primary underline underline-offset-2"
          >
            {t('officialLookupLink')}
          </a>
        </div>
      )}
    </div>
  );
}

/**
 * Pure Server Component (0 KB client JS) rendering SKU origin identifiers and
 * Vietnam Decree 43/2017 & 111/2021 regulatory filings on product detail pages,
 * or a compact category-aware verification checklist when DB rows are not yet
 * populated (DOS/Rate#4334).
 */
export default function ProductOriginRegulatorySection({
  profile,
  categorySlug,
  masterProductId,
  locale,
  t,
}: ProductOriginRegulatorySectionProps) {
  const attestation = profile.attestation ?? null;
  const canonicalOrigin = resolveCanonicalDisplayOrigin(profile);
  const showStandaloneOrigin =
    canonicalOrigin !== null && canonicalOrigin.source === 'origin_profile';
  const hasRecords =
    profile.identifiers.length > 0 ||
    profile.certifications.length > 0 ||
    attestation !== null ||
    canonicalOrigin !== null;

  if (!hasRecords) {
    const guide = getCategoryRegulatoryChecklist(categorySlug);
    return (
      <Card
        id="origin-regulatory-section"
        role="region"
        aria-labelledby="origin-regulatory-heading"
        className="mt-[24px] p-[24px] shadow-xs"
        data-testid="pdv-origin-regulatory-section"
        data-state="checklist"
        data-guide-profile={guide.profileKey}
      >
        <div
          className="mb-[12px] flex flex-col items-start gap-3 sm:flex-row sm:items-start sm:justify-between"
          data-testid="pdv-origin-header"
        >
          <div className="w-full min-w-0 sm:w-auto sm:flex-1">
            <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
              <span className="rate-eyebrow w-fit max-w-full text-[12px] font-semibold tracking-wider text-fg-secondary uppercase">
                {t('checklistEyebrow')}
              </span>
              <Badge variant="secondary">{t(guide.badgeKey)}</Badge>
            </div>
            <h2
              id="origin-regulatory-heading"
              className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
            >
              {t('checklistTitle')}
            </h2>
          </div>
          <Button variant="outline" size="sm" className="shrink-0" asChild>
            <a href={INSPECT_ORIGIN_HREF} data-testid="pdv-origin-inspect-cta">
              {t('inspectCta')}
            </a>
          </Button>
        </div>
        <p className="mt-[0px]! mb-[12px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
          {t('checklistSubtitle')}
        </p>
        <ul className="m-[0px] flex list-disc flex-col gap-[6px] pl-[18px] text-[13px] leading-[1.5] text-fg-primary">
          {guide.itemKeys.map((key) => (
            <li key={key} className="break-words">
              {t(key)}
            </li>
          ))}
        </ul>
        {guide.portals.length > 0 && (
          <div className="mt-[12px] flex flex-wrap gap-x-[16px] gap-y-[6px] text-[12px]">
            {guide.portals.map((portal) => (
              <a
                key={portal.id}
                href={portal.url}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="font-medium text-ink-primary underline underline-offset-2"
              >
                {t(portal.labelKey)}
              </a>
            ))}
          </div>
        )}
      </Card>
    );
  }

  const inspectHref = resolveInspectOriginHref(profile.identifiers);
  const hasSummarySignals =
    canonicalOrigin !== null ||
    profile.certifications.length > 0 ||
    profile.identifiers.length > 0;

  return (
    <Card
      id="origin-regulatory-section"
      role="region"
      aria-labelledby="origin-regulatory-heading"
      className="mt-[24px] p-[24px] shadow-xs"
      data-testid="pdv-origin-regulatory-section"
      data-state="populated"
    >
      <div
        className="mb-[12px] flex flex-col items-start gap-3 sm:flex-row sm:items-start sm:justify-between"
        data-testid="pdv-origin-header"
      >
        <div className="w-full min-w-0 sm:w-auto sm:flex-1">
          <span className="rate-eyebrow mb-[4px] w-fit max-w-full text-[12px] font-semibold tracking-wider text-fg-secondary uppercase">
            {t('eyebrow')}
          </span>
          <h2
            id="origin-regulatory-heading"
            className="m-[0px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!"
          >
            {t('title')}
          </h2>
        </div>
        <Button variant="outline" size="sm" className="shrink-0" asChild>
          <a href={inspectHref} data-testid="pdv-origin-inspect-cta">
            {t('inspectCta')}
          </a>
        </Button>
      </div>

      {hasSummarySignals && (
        <div
          className="mb-[16px] flex flex-wrap items-center gap-[8px]"
          data-testid="pdv-origin-summary-strip"
        >
          {canonicalOrigin?.status === 'resolved' && (
            <Badge variant="default" data-testid="pdv-origin-summary-country">
              {t('summaryOriginLabel')}:{' '}
              {formatOriginCountryLabel(
                canonicalOrigin.countryOfOrigin,
                locale
              )}
            </Badge>
          )}
          {canonicalOrigin?.status === 'conflicted' && (
            <Badge
              variant="warning"
              data-testid="pdv-origin-summary-conflicted"
            >
              {t('originStatusConflicted')}
            </Badge>
          )}
          {profile.certifications.length > 0 && (
            <Badge variant="info" data-testid="pdv-origin-summary-certs">
              {t('summaryCertsLabel')}:{' '}
              <span className="rate-tabular">
                {profile.certifications.length}
              </span>
            </Badge>
          )}
          {profile.identifiers.length > 0 && (
            <Badge
              variant="secondary"
              data-testid="pdv-origin-summary-identifiers"
            >
              {t('summaryIdentifiersLabel')}:{' '}
              <span className="rate-tabular">{profile.identifiers.length}</span>
            </Badge>
          )}
        </div>
      )}

      {attestation && (
        <div className="mb-[16px]">
          <LazyDosChainOriginVerifyDrawer
            attestation={attestation}
            expectedMasterProductId={
              masterProductId ?? profile.identifiers[0]?.masterProductId ?? null
            }
            expectedGtins={Array.from(
              new Set(
                profile.identifiers
                  .filter((item) =>
                    GTIN_IDENTIFIER_TYPES.has(item.identifierType)
                  )
                  .map((item) => item.normalizedValue)
              )
            )}
            labels={buildDosChainVerifyLabels(t, 'dosChain')}
            locale={locale}
          />
        </div>
      )}

      {showStandaloneOrigin &&
        renderStandaloneOriginCard(
          canonicalOrigin,
          profile.identifiers.length,
          locale,
          t
        )}

      {profile.identifiers.length > 0 && (
        <div className="mb-[16px]">
          <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.35]! font-semibold! text-fg-primary!">
            {t('identifiersHeading')}
          </h3>
          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
            {profile.identifiers.map((item) =>
              renderIdentifierCard(item, canonicalOrigin, locale, t)
            )}
          </div>
          <p className="mt-[10px]! mb-[0px]! text-[12px]! leading-[1.45]! text-fg-secondary!">
            {t('gs1HonestyNote')}
          </p>
        </div>
      )}

      {profile.certifications.length > 0 && (
        <div>
          <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.35]! font-semibold! text-fg-primary!">
            {t('certificationsHeading')}
          </h3>
          <div className="grid grid-cols-1 gap-[12px]">
            {profile.certifications.map((cert) =>
              renderCertificationCard(cert, t)
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
