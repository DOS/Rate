import { getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
import type {
  CategoryLeaderboardCriterionKey,
  LeaderboardCriterionKey,
  ProductLeaderboardBadgeInfo,
} from '@/lib/leaderboard-engine';
import {
  getRatingCriteria,
  getRatingCriterionLabel,
  isRatingCriterionKey,
} from '@repo/shared-data/rules';
import { BsAwardFill, BsTrophyFill } from 'react-icons/bs';
import { formatStarsText, roundScore } from '@/lib/rating-display';

const VALID_BADGE_CATEGORIES = new Set<CanonicalCategorySlug>([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
]);

const VALID_BADGE_CRITERIA = new Set<string>([
  'combined',
  'user',
  'expert',
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
]);

function isValidBadgeCriterion(
  criterion: unknown
): criterion is CategoryLeaderboardCriterionKey {
  return (
    typeof criterion === 'string' &&
    (VALID_BADGE_CRITERIA.has(criterion) || isRatingCriterionKey(criterion))
  );
}

export function sanitizeLeaderboardBadgeEntry(
  rawBadge: unknown
): ProductLeaderboardBadgeInfo | null {
  if (!rawBadge || typeof rawBadge !== 'object') return null;
  const candidate = rawBadge as Partial<ProductLeaderboardBadgeInfo>;
  if (
    typeof candidate.categorySlug !== 'string' ||
    !VALID_BADGE_CATEGORIES.has(candidate.categorySlug as CanonicalCategorySlug)
  ) {
    return null;
  }
  if (!isValidBadgeCriterion(candidate.criterion)) {
    return null;
  }
  const rank = Number(candidate.rank);
  if (!Number.isFinite(rank) || rank < 1) return null;
  const safeRank = Math.min(10_000, Math.round(rank));
  const rawTotal = Number(candidate.totalInCategory);
  const safeTotal =
    Number.isFinite(rawTotal) && rawTotal >= safeRank
      ? Math.min(100_000, Math.round(rawTotal))
      : safeRank;
  const rawScore5 = Number(candidate.score5);
  if (!Number.isFinite(rawScore5) || rawScore5 <= 0) return null;
  const safeScore5 = Math.min(5, Math.max(0, rawScore5));
  const rawScore10 = Number(candidate.score10);
  const safeScore10 =
    Number.isFinite(rawScore10) && rawScore10 > 0
      ? Math.min(10, Math.max(0, roundScore(rawScore10, 2)))
      : roundScore(safeScore5 * 2, 2);

  return {
    categorySlug: candidate.categorySlug as CanonicalCategorySlug,
    criterion: candidate.criterion,
    rank: safeRank,
    totalInCategory: safeTotal,
    score5: safeScore5,
    score10: safeScore10,
  };
}

/**
 * Resolve a localized badge label for overall, user, expert, legacy, or
 * category-specific v7/v8 criterion keys without adding extra i18n keys.
 */
export function resolveBadgeCriterionLabel(
  badge: Pick<ProductLeaderboardBadgeInfo, 'categorySlug' | 'criterion'>,
  locale: string,
  baseLabels: Record<LeaderboardCriterionKey, string>
): string {
  if (
    badge.criterion === 'combined' ||
    badge.criterion === 'user' ||
    badge.criterion === 'expert'
  ) {
    return baseLabels[badge.criterion];
  }
  const categoryMatch = getRatingCriteria(badge.categorySlug).find(
    (item) => item.key === badge.criterion
  );
  if (categoryMatch) {
    return getRatingCriterionLabel(categoryMatch, locale);
  }
  if (Object.prototype.hasOwnProperty.call(baseLabels, badge.criterion)) {
    return baseLabels[badge.criterion as LeaderboardCriterionKey];
  }
  for (const cat of VALID_BADGE_CATEGORIES) {
    const fallbackMatch = getRatingCriteria(cat).find(
      (item) => item.key === badge.criterion
    );
    if (fallbackMatch) {
      return getRatingCriterionLabel(fallbackMatch, locale);
    }
  }
  return badge.criterion;
}

interface ProductLeaderboardBadgesProps {
  badges: ProductLeaderboardBadgeInfo[];
  locale?: string;
}

/**
 * The score in a standing pill: stars, never a bare number (AGENTS.md 0.8),
 * with the locale's decimal sign (`★ 4,13` vi, `★ 4.13` en). The combined
 * score shows one decimal, a criterion score two.
 */
export function formatStandingScore(
  score5: number,
  locale: string | null | undefined,
  criterion: string
): string {
  return formatStarsText(score5, locale, criterion === 'combined' ? 1 : 2);
}

export default async function ProductLeaderboardBadges({
  badges,
  locale,
}: ProductLeaderboardBadgesProps) {
  const validBadges = Array.isArray(badges)
    ? badges
        .map(sanitizeLeaderboardBadgeEntry)
        .filter((b): b is ProductLeaderboardBadgeInfo => b !== null)
    : [];
  if (validBadges.length === 0) {
    return null;
  }

  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'leaderboard' });

  const catNames: Record<CanonicalCategorySlug, string> = {
    smartphones: t('catSmartphones'),
    tablets: t('catTablets'),
    laptops: t('catLaptops'),
    smartwatches: t('catSmartwatches'),
    earbuds: t('catEarbuds'),
    tvs: t('catTvs'),
    'air-conditioners': t('catAirConditioners'),
    refrigerators: t('catRefrigerators'),
    'washing-machines': t('catWashingMachines'),
    'air-purifiers': t('catAirPurifiers'),
    'bank-savings': t('catBankSavings'),
    'internet-telecom': t('catInternetTelecom'),
    supplements: t('catSupplements'),
    cosmetics: t('catCosmetics'),
    'mother-baby': t('catMotherBaby'),
    restaurants: t('catRestaurants'),
    cafes: t('catCafes'),
    hotels: t('catHotels'),
    homestays: t('catHomestays'),
    'dental-clinics': t('catDentalClinics'),
    'gyms-fitness': t('catGymsFitness'),
    'spas-aesthetics': t('catSpasAesthetics'),
    'english-centers': t('catEnglishCenters'),
    'credit-cards': t('catCreditCards'),
    monitors: t('catMonitors'),
    cameras: t('catCameras'),
    'vps-hosting': t('catVpsHosting'),
    'real-estate-projects': t('catRealEstateProjects'),
    'real-estate-developers': t('catRealEstateDevelopers'),
    'real-estate-contractors': t('catRealEstateContractors'),
    'property-management': t('catPropertyManagement'),
    chains: t('catChains'),
    banks: t('catBanks'),
    'bank-branches': t('catBankBranches'),
    'hosting-providers': t('catHostingProviders'),
    'telecom-providers': t('catTelecomProviders'),
  };

  const critLabels: Record<LeaderboardCriterionKey, string> = {
    combined: t('badgeCombined'),
    user: t('badgeUser'),
    expert: t('badgeExpert'),
    screen: t('badgeScreen'),
    performance: t('badgePerformance'),
    camera: t('badgeCamera'),
    battery: t('badgeBattery'),
    value: t('badgeValue'),
  };

  const sectionLabel = t('standingLabel');

  return (
    <div className="mt-[16px] flex flex-wrap items-center gap-[8px] border-t-[1px] border-solid border-[var(--rate-glass-border)] pt-[16px]">
      <span className="inline-flex items-center gap-[4px] text-[13px] font-semibold tracking-[0.02em] text-fg-paragraph">
        {sectionLabel}
      </span>

      {validBadges.map((b) => {
        const isFirst = b.rank === 1;
        const isCombined = b.criterion === 'combined';
        const criterionLabel = resolveBadgeCriterionLabel(b, lang, critLabels);
        const titleText = isCombined
          ? `#${b.rank}/${b.totalInCategory} ${catNames[b.categorySlug]}`
          : `#${b.rank} ${criterionLabel}`;

        return (
          <Badge
            key={`${b.categorySlug}-${b.criterion}`}
            variant={isFirst ? 'warning' : isCombined ? 'info' : 'success'}
            asChild
            className="min-h-[24px] max-w-full whitespace-normal"
          >
            <IntentLink
              href={`/leaderboard?cat=${b.categorySlug}&criterion=${b.criterion}`}
            >
              {isFirst ? (
                <BsTrophyFill aria-hidden="true" />
              ) : (
                <BsAwardFill aria-hidden="true" />
              )}
              <span>{titleText}</span>
              <span className="rate-tabular font-mono text-[13px]">
                ({formatStandingScore(b.score5, lang, b.criterion)}) ↗
              </span>
            </IntentLink>
          </Badge>
        );
      })}
    </div>
  );
}
