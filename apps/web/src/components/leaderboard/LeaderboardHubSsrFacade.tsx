import { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import { IntentLink } from '@/components/elementary/IntentLink';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { parseCompareToken } from '@/lib/item-compare';
import { isLikelyLogoImageUrl } from '@/lib/product-gallery';
import {
  LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT,
  formatCompactViewCount,
  formatLeaderboardHubExpandLabel,
  resolveHubPreviewItemHref,
  type LeaderboardHubCategoryPreview,
} from '@/lib/leaderboard-hub';
import {
  isCategoryVisibleInDirectory,
  isPlaceCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import pickerStyles from './CategoryPickerPopover.module.css';
import styles from './LeaderboardExplorer.module.css';
import { LeaderboardIcon, type LeaderboardIconName } from './LeaderboardIcon';

const COMPARE_PIN_RE = /^[a-z0-9][a-z0-9._-]{0,159}@[a-z0-9][a-z0-9-]{0,40}$/i;

function hasFinitePositiveScore(score: number | null | undefined): boolean {
  return typeof score === 'number' && Number.isFinite(score) && score > 0;
}

function hasAuthenticUserRating(
  userScore5: number | null | undefined,
  authenticCount: number | null | undefined
): boolean {
  return (
    hasFinitePositiveScore(userScore5) &&
    typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
  );
}

function resolveUserEmptyCopy(
  authenticCount: number | null | undefined,
  noReviewsCopy: string,
  unratedCopy: string
): string {
  return typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
    ? unratedCopy
    : noReviewsCopy;
}

interface HubCompareEntry {
  readonly token: string;
  readonly variantSlug: string;
}

function buildHubCompareEntries(
  preview: Pick<LeaderboardHubCategoryPreview, 'items'>,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  limit = 3
): HubCompareEntry[] {
  const seen = new Set<string>();
  const out: HubCompareEntry[] = [];
  if (limit <= 0) return out;
  for (const item of preview.items) {
    const rawSlug = item.slug?.trim() ?? '';
    if (!rawSlug) continue;
    const mappedSlug =
      itemSlugBySlug && Object.hasOwn(itemSlugBySlug, rawSlug)
        ? itemSlugBySlug[rawSlug]
        : undefined;
    const canonical = (mappedSlug || item.itemSlug || rawSlug).trim();
    const key = (canonical || rawSlug).toLowerCase();
    if (!key || seen.has(key)) continue;

    let token = itemSlugBySlug === null ? rawSlug : canonical || rawSlug;
    const hasExplicitItemSlug =
      itemSlugBySlug !== null &&
      Boolean(item.itemSlug || (mappedSlug && mappedSlug !== rawSlug));
    const isConfirmedDefault = Boolean(
      item.defaultVariantId && item.id && item.id === item.defaultVariantId
    );
    if (
      hasExplicitItemSlug &&
      !isConfirmedDefault &&
      (Number(item.variantCount) > 1 ||
        Boolean(item.defaultVariantId && item.id))
    ) {
      const rawKey =
        typeof item.variantKey === 'string'
          ? item.variantKey.trim().toLowerCase()
          : '';
      const pinned = rawKey ? `${canonical}@${rawKey}` : '';
      token = pinned && COMPARE_PIN_RE.test(pinned) ? pinned : rawSlug || token;
    }

    if (!token) continue;
    seen.add(key);
    out.push({ token, variantSlug: rawSlug });
    if (out.length >= limit) break;
  }
  return out;
}

function buildHubCompareHref(
  entries: readonly HubCompareEntry[],
  category: CanonicalCategorySlug
): string {
  const slugs = entries
    .map(({ token }) => encodeURIComponent(token).replace(/%40/gi, '@'))
    .join(',');
  const fallbacks = new URLSearchParams();
  const needsFallback = entries.some(({ token, variantSlug }) => {
    const { slug, variantKey } = parseCompareToken(token);
    const master = variantSlug.toLowerCase();
    if (!variantKey) return master !== slug;
    return (
      variantKey === 'standard' ||
      slug.endsWith(`-${variantKey}`) ||
      `${slug}-${variantKey}` !== master
    );
  });
  if (needsFallback) {
    for (const { token, variantSlug } of entries) {
      if (token !== variantSlug) {
        fallbacks.set(`variant.${token.toLowerCase()}`, variantSlug);
      }
    }
  }
  const href = `/compare?cat=${category}&slugs=${slugs}`;
  return fallbacks.size ? `${href}&${fallbacks}` : href;
}

type TranslateFn = ReturnType<typeof useTranslations<'leaderboard'>>;

interface HubCategoryTabDef {
  readonly slug: CanonicalCategorySlug;
  readonly iconName: LeaderboardIconName;
  readonly label: string;
}

function buildHubCategoryTabs(t: TranslateFn): readonly HubCategoryTabDef[] {
  return [
    { slug: 'smartphones', iconName: 'phone', label: t('tabSmartphones') },
    { slug: 'tablets', iconName: 'tablet', label: t('tabTablets') },
    { slug: 'laptops', iconName: 'laptop', label: t('tabLaptops') },
    {
      slug: 'smartwatches',
      iconName: 'smartwatch',
      label: t('tabSmartwatches'),
    },
    { slug: 'earbuds', iconName: 'earbuds', label: t('tabEarbuds') },
    { slug: 'tvs', iconName: 'tv', label: t('tabTvs') },
    {
      slug: 'air-conditioners',
      iconName: 'snow',
      label: t('tabAirConditioners'),
    },
    {
      slug: 'refrigerators',
      iconName: 'boxSeam',
      label: t('tabRefrigerators'),
    },
    {
      slug: 'washing-machines',
      iconName: 'droplet',
      label: t('tabWashingMachines'),
    },
    { slug: 'air-purifiers', iconName: 'wind', label: t('tabAirPurifiers') },
    { slug: 'bank-savings', iconName: 'bank', label: t('tabBankSavings') },
    {
      slug: 'internet-telecom',
      iconName: 'wifi',
      label: t('tabInternetTelecom'),
    },
    { slug: 'supplements', iconName: 'capsule', label: t('tabSupplements') },
    { slug: 'cosmetics', iconName: 'stars', label: t('tabCosmetics') },
    { slug: 'mother-baby', iconName: 'heartPulse', label: t('tabMotherBaby') },
    { slug: 'restaurants', iconName: 'forkKnife', label: t('tabRestaurants') },
    { slug: 'cafes', iconName: 'cupHot', label: t('tabCafes') },
    { slug: 'hotels', iconName: 'building', label: t('tabHotels') },
    { slug: 'homestays', iconName: 'houseHeart', label: t('tabHomestays') },
    {
      slug: 'dental-clinics',
      iconName: 'hospital',
      label: t('tabDentalClinics'),
    },
    {
      slug: 'gyms-fitness',
      iconName: 'personArmsUp',
      label: t('tabGymsFitness'),
    },
    {
      slug: 'spas-aesthetics',
      iconName: 'stars',
      label: t('tabSpasAesthetics'),
    },
    {
      slug: 'english-centers',
      iconName: 'mortarboard',
      label: t('tabEnglishCenters'),
    },
    {
      slug: 'credit-cards',
      iconName: 'creditCard2Front',
      label: t('tabCreditCards'),
    },
    { slug: 'monitors', iconName: 'display', label: t('tabMonitors') },
    { slug: 'cameras', iconName: 'camera', label: t('tabCameras') },
    { slug: 'vps-hosting', iconName: 'server', label: t('tabVpsHosting') },
    {
      slug: 'real-estate-projects',
      iconName: 'buildings',
      label: t('tabRealEstateProjects'),
    },
    {
      slug: 'real-estate-developers',
      iconName: 'building',
      label: t('tabRealEstateDevelopers'),
    },
    {
      slug: 'real-estate-contractors',
      iconName: 'hammer',
      label: t('tabRealEstateContractors'),
    },
    {
      slug: 'property-management',
      iconName: 'clipboardCheck',
      label: t('tabPropertyManagement'),
    },
    { slug: 'chains', iconName: 'shop', label: t('tabChains') },
    { slug: 'banks', iconName: 'bank', label: t('tabBanks') },
    { slug: 'bank-branches', iconName: 'bank', label: t('tabBankBranches') },
    {
      slug: 'hosting-providers',
      iconName: 'server',
      label: t('tabHostingProviders'),
    },
    {
      slug: 'telecom-providers',
      iconName: 'wifi',
      label: t('tabTelecomProviders'),
    },
    {
      slug: 'hospitals-clinics',
      iconName: 'hospital',
      label: t('tabHospitalsClinics'),
    },
    { slug: 'schools', iconName: 'mortarboard', label: t('tabSchools') },
  ];
}

export interface LeaderboardHubSsrFacadeProps {
  readonly categoryCounts?: Readonly<Record<string, number>>;
  readonly locale?: string;
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
  readonly initialCategory?: CanonicalCategorySlug;
  readonly initialView?: 'hub' | 'category';
  readonly hubPreviews?: readonly LeaderboardHubCategoryPreview[];
  readonly hubTotalCount?: number;
  readonly hubViewCounts?: Readonly<Record<string, number>>;
}

/**
 * Pure Server Component SSR facade for `LeaderboardHubShell` (DOS/Rate#4054).
 *
 * Mirrors the exact DOM hierarchy, CSS module classes, ARIA attributes,
 * 5-star ratings (User rating strictly before Expert rating), and localized
 * copy of `LeaderboardHubShell` + closed `CategoryPickerPopover` so canonical
 * `/leaderboard` renders with 0.000 CLS while keeping `LeaderboardHubShell`
 * and `CategoryPickerPopover` out of the initial client bundle.
 */
export default function LeaderboardHubSsrFacade({
  categoryCounts: categoryCountsProp,
  locale: localeProp,
  itemSlugBySlug,
  initialCategory = 'smartphones',
  initialView = 'hub',
  hubPreviews,
  hubTotalCount,
  hubViewCounts,
}: LeaderboardHubSsrFacadeProps) {
  const t = useTranslations('leaderboard');
  const intlLocale = useLocale();
  const locale = localeProp ?? intlLocale;
  const popoverId = useId();
  const hasHub = Boolean(hubPreviews && hubPreviews.length > 0);

  if (!hasHub || initialView !== 'hub') {
    return (
      <Card
        className="p-[24px] text-center text-[13px] text-fg-secondary"
        role="status"
        data-testid="leaderboard-detail-loading"
        data-leaderboard-hub-facade="true"
      >
        {t('categoryLoading')}
      </Card>
    );
  }

  const safePreviews = hubPreviews ?? [];
  const categoryTabs = buildHubCategoryTabs(t);

  const categoryCounts = new Map<CanonicalCategorySlug, number>();
  if (categoryCountsProp) {
    for (const [slug, n] of Object.entries(categoryCountsProp)) {
      categoryCounts.set(slug as CanonicalCategorySlug, n);
    }
  }

  const tabBySlug = new Map<CanonicalCategorySlug, HubCategoryTabDef>();
  for (const tab of categoryTabs) {
    tabBySlug.set(tab.slug, tab);
  }

  const pickerOptions = categoryTabs.filter((tab) =>
    isCategoryVisibleInDirectory(
      tab.slug,
      categoryCounts.get(tab.slug) ?? 0,
      initialCategory
    )
  );

  const hotCategories: HubCategoryTabDef[] = [];
  for (const preview of safePreviews) {
    const tab = tabBySlug.get(preview.slug);
    if (!tab) continue;
    hotCategories.push(tab);
    if (hotCategories.length >= 4) break;
  }
  const inlineQuickOptions = (
    hotCategories.length > 0 ? hotCategories : pickerOptions.slice(0, 4)
  ).slice(0, 3);

  const totalHubCount = Math.max(
    safePreviews.length,
    typeof hubTotalCount === 'number' && Number.isFinite(hubTotalCount)
      ? Math.trunc(hubTotalCount)
      : 0
  );
  const hasViewStats =
    safePreviews.some((p) => (p.viewCount ?? 0) > 0) ||
    Boolean(
      hubViewCounts && Object.values(hubViewCounts).some((v) => Number(v) > 0)
    );
  const rankHintText = hasViewStats
    ? t('pickerRankHintViews')
    : t('pickerRankHintActivity');

  const trustNote = t('hubTrustNote');
  const viewFullBtn = t('hubViewFullBtn');
  const unratedShort = t('unratedShort');
  const noAuthenticReviews = t('noAuthenticReviews');

  let hubHeaderCompare: {
    readonly category: CanonicalCategorySlug;
    readonly entries: readonly HubCompareEntry[];
    readonly label: string;
    readonly ariaLabel: string;
  } | null = null;

  for (const preview of safePreviews) {
    const entries = buildHubCompareEntries(preview, itemSlugBySlug, 3);
    if (entries.length >= 2) {
      const categoryLabel = tabBySlug.get(preview.slug)?.label ?? preview.slug;
      const label =
        entries.length >= 3
          ? t('compareTop3ShortBtn')
          : t('compareTop2ShortBtn');
      const ariaLabel = t('compareTopAria', {
        label,
        category: categoryLabel,
      });
      hubHeaderCompare = {
        category: preview.slug,
        entries,
        label,
        ariaLabel,
      };
      break;
    }
  }

  return (
    <div data-leaderboard-hub-facade="true">
      <div data-testid="leaderboard-hub-view">
        <Card className="mb-[16px] p-[12px] shadow-xs md:px-[16px] md:py-[14px]">
          <div className={styles.hubToolbar}>
            <div
              className={pickerStyles.wrap}
              role="group"
              aria-label={t('categoryTabsAria')}
              data-testid="category-picker-group"
            >
              <Button
                type="button"
                variant="primary"
                size="sm"
                aria-pressed={true}
                className="min-h-[44px] sm:min-h-9"
                data-testid="category-picker-inline-hub"
              >
                <LeaderboardIcon name="grid" aria-hidden="true" />
                <span>{t('pickerAllHubLabel')}</span>
              </Button>

              {inlineQuickOptions.map((item) => (
                <Button
                  key={item.slug}
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-pressed={false}
                  className="min-h-[44px] sm:min-h-9"
                  data-testid={`category-quick-${item.slug}`}
                >
                  <LeaderboardIcon name={item.iconName} aria-hidden="true" />
                  <span>{item.label}</span>
                </Button>
              ))}

              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={false}
                aria-controls={popoverId}
                className={`${pickerStyles.trigger} min-h-[44px] sm:min-h-9`}
                data-testid="category-picker-trigger"
              >
                <span className={pickerStyles.triggerLabel}>
                  {t('pickerTriggerLabel')}
                </span>
                <span className={`${pickerStyles.triggerCount} rate-tabular`}>
                  {t('pickerCategoriesCount', { count: pickerOptions.length })}
                </span>
                <LeaderboardIcon
                  name="chevronDown"
                  aria-hidden="true"
                  className={pickerStyles.chevron}
                />
              </Button>

              <span
                className={pickerStyles.rankHint}
                data-testid="category-picker-rank-hint"
              >
                <LeaderboardIcon name="fire" aria-hidden="true" />
                <span>{rankHintText}</span>
              </span>

              <div
                id={popoverId}
                className={pickerStyles.popover}
                role="region"
                aria-label={t('pickerRegionAria')}
                hidden
                data-testid="category-picker-popover"
              />
            </div>

            <div className={styles.hubSearchWrap}>
              <LeaderboardIcon
                name="search"
                aria-hidden="true"
                className={styles.hubSearchIcon}
              />
              <Input
                type="search"
                defaultValue=""
                placeholder={t('hubSearchPlaceholder')}
                aria-label={t('hubSearchPlaceholder')}
                className="min-h-[44px] pl-[36px] placeholder:text-fg-muted! sm:min-h-9"
                data-testid="leaderboard-hub-search"
              />
            </div>
          </div>
        </Card>

        <div className={styles.hubHeader}>
          <div className={styles.hubHeaderText}>
            <h2 className="m-[0px]! mb-[4px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
              {t('hubSectionTitle')}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {t('hubSectionSubtitle')}
            </p>
          </div>
          {hubHeaderCompare && (
            <div className={styles.hubHeaderAction}>
              <Button
                variant="primary"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                asChild
              >
                <IntentLink
                  href={buildHubCompareHref(
                    hubHeaderCompare.entries,
                    hubHeaderCompare.category
                  )}
                  aria-label={hubHeaderCompare.ariaLabel}
                  title={hubHeaderCompare.ariaLabel}
                  data-testid="leaderboard-hub-compare-top-cta"
                >
                  <LeaderboardIcon name="arrowLeftRight" aria-hidden="true" />
                  <span>{hubHeaderCompare.label}</span>
                </IntentLink>
              </Button>
            </div>
          )}
        </div>

        <div className={styles.hubGrid} data-testid="leaderboard-hub-grid">
          {safePreviews
            .slice(0, LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT)
            .map((preview, idx) => {
              const rank = idx + 1;
              const tab = tabBySlug.get(preview.slug);
              const catIconName = tab?.iconName ?? 'folder2Open';
              const catLabel = tab?.label ?? preview.slug;
              const itemCountLabel = t('hubItemCount', {
                count: preview.totalCount,
              });
              const previewViews = preview.viewCount ?? 0;
              const viewsShortLabel =
                previewViews > 0
                  ? t('pickerViewsShort', {
                      views: formatCompactViewCount(previewViews, locale),
                    })
                  : null;
              const viewFullAriaLabel = t('hubViewFullAria', {
                category: catLabel,
              });

              return (
                <article
                  key={preview.slug}
                  className={
                    idx >= 4
                      ? `${styles.hubCard} ${styles.hubCardDeferred}`
                      : styles.hubCard
                  }
                  data-testid={`hub-card-${preview.slug}`}
                >
                  <div className={styles.hubCardHead}>
                    <h3 className={styles.hubCardTitle}>
                      <LeaderboardIcon
                        name={catIconName}
                        aria-hidden="true"
                        className="shrink-0"
                      />
                      <span>{catLabel}</span>
                      <Badge variant="default" className="rate-tabular">
                        {itemCountLabel}
                      </Badge>
                    </h3>
                    <span
                      className={`${
                        rank <= 4
                          ? styles.hubCardRankMeta
                          : styles.hubCardRankMetaMuted
                      } rate-tabular`}
                    >
                      #{rank}
                      {viewsShortLabel ? ` · ${viewsShortLabel}` : ''}
                    </span>
                  </div>

                  <div className={styles.hubList}>
                    {preview.items.map((item, itemIdx) => {
                      const isPlaceCover =
                        isPlaceCategorySlug(preview.slug) &&
                        Boolean(item.thumbnail) &&
                        !item.isLogoThumbnail &&
                        !isLikelyLogoImageUrl(item.thumbnail);
                      return (
                        <div
                          key={item.id ?? item.slug}
                          className={styles.hubRow}
                          data-testid="hub-item-row"
                        >
                          <span
                            className={`${styles.hubRank} ${
                              itemIdx === 0 ? styles.hubRankTop : ''
                            } rate-tabular`}
                          >
                            {itemIdx + 1}
                          </span>
                          <span
                            className={
                              isPlaceCover
                                ? `${styles.hubThumbLink} ${styles.hubThumbLinkCover} overflow-hidden`
                                : styles.hubThumbLink
                            }
                            aria-hidden="true"
                          >
                            {item.thumbnail ? (
                              <ProductImage
                                loading="lazy"
                                decoding="async"
                                src={item.thumbnail}
                                resizeWidth={128}
                                alt=""
                                width={isPlaceCover ? 48 : 42}
                                height={isPlaceCover ? 48 : 42}
                                sizes="48px"
                                className={
                                  isPlaceCover
                                    ? 'h-full w-full object-cover'
                                    : 'max-h-full max-w-full object-contain'
                                }
                                fallbackCategory={preview.slug}
                                fallbackSize="fill"
                              />
                            ) : (
                              <ImagePlaceholder
                                category={preview.slug}
                                size="fill"
                              />
                            )}
                          </span>
                          <div className={styles.hubItemMain}>
                            <IntentLink
                              href={resolveHubPreviewItemHref(
                                preview.slug,
                                item
                              )}
                              data-slot="link"
                              className={styles.hubItemLink}
                            >
                              <span className={styles.hubItemName}>
                                {item.name}
                              </span>
                            </IntentLink>
                            <div className={styles.hubItemMeta}>
                              {hasAuthenticUserRating(
                                item.userScore5,
                                item.authenticCount
                              ) ? (
                                <StarRating
                                  value={item.userScore5}
                                  count={item.authenticCount}
                                  size="sm"
                                  variant="single"
                                  tone="auto"
                                  emptyLabel={unratedShort}
                                />
                              ) : !hasFinitePositiveScore(
                                  item.expertScore10
                                ) ? (
                                <span
                                  className={styles.hubNoReviews}
                                  data-testid="hub-no-authentic-reviews"
                                >
                                  {resolveUserEmptyCopy(
                                    item.authenticCount,
                                    noAuthenticReviews,
                                    unratedShort
                                  )}
                                </span>
                              ) : null}
                              {hasFinitePositiveScore(item.expertScore10) && (
                                <ExpertStarRating
                                  score10={item.expertScore10}
                                  count={
                                    item.expertReviewCount &&
                                    item.expertReviewCount > 0
                                      ? item.expertReviewCount
                                      : undefined
                                  }
                                  size="sm"
                                  variant="single"
                                  compactLabel
                                  isAutomatedBenchmark={
                                    item.expertScoreOrigin ===
                                    'automated_benchmark'
                                  }
                                />
                              )}
                            </div>
                          </div>
                          {item.priceText && (
                            <span
                              className={`${styles.hubPrice} rate-tabular whitespace-nowrap`}
                            >
                              {item.priceText}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className={styles.hubCardFoot}>
                    <span>{trustNote}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-[44px] sm:min-h-9"
                      aria-label={viewFullAriaLabel}
                      data-testid={`hub-open-${preview.slug}`}
                    >
                      <span>{viewFullBtn}</span>
                      <span aria-hidden="true">-&gt;</span>
                    </Button>
                  </div>
                </article>
              );
            })}
        </div>
        {totalHubCount > LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT && (
          <div
            className="mt-[20px] flex flex-col items-center gap-[8px]"
            data-testid="leaderboard-hub-show-all-wrap"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[44px] min-w-[220px] px-[20px] text-[14px] font-semibold"
              aria-expanded={false}
              data-testid="leaderboard-hub-show-all-btn"
            >
              {formatLeaderboardHubExpandLabel(totalHubCount, false, locale)}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
