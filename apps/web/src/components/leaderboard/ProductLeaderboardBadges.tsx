import { getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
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
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import { roundScore } from '@/lib/rating-display';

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
  'hospitals-clinics',
  'schools',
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

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const BADGE_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const MAX_BADGE_ENTRIES = 32;

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  const last = value.charCodeAt(maxLen - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLen - 1 : maxLen;
  return value.slice(0, end);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function parseSafeFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(LONE_SURROGATE_RE, '');
  if (cleaned !== value || HAS_CONTROL_CHAR_RE.test(cleaned)) {
    return null;
  }
  const trimmed = cleaned.trim();
  if (!trimmed || trimmed.length > 32 || RADIX_PREFIX_RE.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Object.is(num, -0) ? 0 : num;
}

export function sanitizeBadgeDisplayText(
  value: unknown,
  fallback = '',
  maxLen = 120
): string {
  const safeFallback = typeof fallback === 'string' ? fallback : '';
  if (typeof value !== 'string') return safeFallback;
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 120;
  const bounded = sliceUtf16Safe(value, Math.max(safeMax * 4, 1024));
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(BADGE_CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return safeFallback;
  return sliceUtf16Safe(cleaned, safeMax).trim() || safeFallback;
}

function isValidBadgeCriterion(
  criterion: unknown
): criterion is CategoryLeaderboardCriterionKey {
  if (typeof criterion !== 'string' || UNSAFE_KEYS.has(criterion)) {
    return false;
  }
  if (VALID_BADGE_CRITERIA.has(criterion)) return true;
  try {
    return isRatingCriterionKey(criterion);
  } catch {
    return false;
  }
}

export function sanitizeLeaderboardBadgeEntry(
  rawBadge: unknown
): ProductLeaderboardBadgeInfo | null {
  if (!isPlainRecord(rawBadge)) return null;
  const rawCategory = safeOwnProp(rawBadge, 'categorySlug');
  if (
    typeof rawCategory !== 'string' ||
    !VALID_BADGE_CATEGORIES.has(rawCategory as CanonicalCategorySlug)
  ) {
    return null;
  }
  const rawCriterion = safeOwnProp(rawBadge, 'criterion');
  if (!isValidBadgeCriterion(rawCriterion)) {
    return null;
  }
  const rank = parseSafeFiniteNumber(safeOwnProp(rawBadge, 'rank'));
  if (rank === null || rank < 1) return null;
  const safeRank = Math.min(10_000, Math.round(rank));
  const rawTotal = parseSafeFiniteNumber(
    safeOwnProp(rawBadge, 'totalInCategory')
  );
  const safeTotal =
    rawTotal !== null && rawTotal >= safeRank
      ? Math.min(100_000, Math.round(rawTotal))
      : safeRank;
  const rawScore5 = parseSafeFiniteNumber(safeOwnProp(rawBadge, 'score5'));
  if (rawScore5 === null || rawScore5 <= 0) return null;
  const safeScore5 = Math.min(5, Math.max(0, rawScore5));
  const rawScore10 = parseSafeFiniteNumber(safeOwnProp(rawBadge, 'score10'));
  const safeScore10 =
    rawScore10 !== null && rawScore10 > 0
      ? Math.min(10, Math.max(0, roundScore(rawScore10, 2)))
      : roundScore(safeScore5 * 2, 2);

  return {
    categorySlug: rawCategory as CanonicalCategorySlug,
    criterion: rawCriterion,
    rank: safeRank,
    totalInCategory: safeTotal,
    score5: safeScore5,
    score10: Object.is(safeScore10, -0) ? 0 : safeScore10,
  };
}

export function sanitizeLeaderboardBadges(
  rawBadges: unknown,
  maxItems = MAX_BADGE_ENTRIES
): ProductLeaderboardBadgeInfo[] {
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(MAX_BADGE_ENTRIES, Math.floor(maxItems))
      : MAX_BADGE_ENTRIES;
  if (!safeIsArray(rawBadges)) return [];
  let length: number;
  try {
    const rawLen = rawBadges.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    length = rawLen;
  } catch {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(rawBadges);
  } catch {
    return [];
  }
  const out: ProductLeaderboardBadgeInfo[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < keys.length && out.length < safeMax; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    let rawItem: unknown;
    try {
      if (!Object.hasOwn(rawBadges, key)) continue;
      rawItem = rawBadges[index];
    } catch {
      continue;
    }
    const sanitized = sanitizeLeaderboardBadgeEntry(rawItem);
    if (!sanitized) continue;
    const dedupeKey = `${sanitized.categorySlug}:${sanitized.criterion}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(sanitized);
  }
  return out;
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
  if (!isPlainRecord(badge)) return '';
  const rawCategory = safeOwnProp(badge, 'categorySlug');
  const rawCriterion = safeOwnProp(badge, 'criterion');
  if (
    typeof rawCriterion !== 'string' ||
    !isValidBadgeCriterion(rawCriterion)
  ) {
    return '';
  }
  const safeLocale = typeof locale === 'string' ? locale : 'vi';
  const labelsObj = isPlainRecord(baseLabels) ? baseLabels : null;

  if (
    rawCriterion === 'combined' ||
    rawCriterion === 'user' ||
    rawCriterion === 'expert'
  ) {
    const direct = labelsObj ? safeOwnProp(labelsObj, rawCriterion) : undefined;
    return sanitizeBadgeDisplayText(direct, rawCriterion, 120);
  }

  if (
    typeof rawCategory === 'string' &&
    VALID_BADGE_CATEGORIES.has(rawCategory as CanonicalCategorySlug)
  ) {
    try {
      const categoryMatch = getRatingCriteria(rawCategory).find(
        (item) => item.key === rawCriterion
      );
      if (categoryMatch) {
        return sanitizeBadgeDisplayText(
          getRatingCriterionLabel(categoryMatch, safeLocale),
          rawCriterion,
          120
        );
      }
    } catch {
      // Fall through to base labels / category scan.
    }
  }

  if (labelsObj) {
    const baseLabel = safeOwnProp(labelsObj, rawCriterion);
    if (typeof baseLabel === 'string') {
      return sanitizeBadgeDisplayText(baseLabel, rawCriterion, 120);
    }
  }

  for (const cat of VALID_BADGE_CATEGORIES) {
    try {
      const fallbackMatch = getRatingCriteria(cat).find(
        (item) => item.key === rawCriterion
      );
      if (fallbackMatch) {
        return sanitizeBadgeDisplayText(
          getRatingCriterionLabel(fallbackMatch, safeLocale),
          rawCriterion,
          120
        );
      }
    } catch {
      // Continue checking remaining categories.
    }
  }
  return sanitizeBadgeDisplayText(rawCriterion, '', 120);
}

interface ProductLeaderboardBadgesProps {
  badges: ProductLeaderboardBadgeInfo[];
  locale?: string;
  isAutomatedBenchmark?: boolean;
}

export default async function ProductLeaderboardBadges({
  badges,
  locale,
  isAutomatedBenchmark = false,
}: ProductLeaderboardBadgesProps) {
  const validBadges = sanitizeLeaderboardBadges(badges);
  if (validBadges.length === 0) {
    return null;
  }

  const lang = normalizeRateLocale(
    typeof locale === 'string' ? locale : undefined
  );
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
    'hospitals-clinics': t('catHospitalsClinics'),
    schools: t('catSchools'),
  };

  const critLabels: Record<LeaderboardCriterionKey, string> = {
    combined: t('badgeCombined'),
    user: t('badgeUser'),
    expert: isAutomatedBenchmark
      ? t('critAutomatedBenchmark')
      : t('badgeExpert'),
    screen: t('badgeScreen'),
    performance: t('badgePerformance'),
    camera: t('badgeCamera'),
    battery: t('badgeBattery'),
    value: t('badgeValue'),
  };

  const sectionLabel = sanitizeBadgeDisplayText(t('standingLabel'), '', 80);

  return (
    <div className="mt-[16px] flex flex-wrap items-center gap-[8px] border-t-[1px] border-solid border-[var(--rate-glass-border)] pt-[16px]">
      <span className="inline-flex items-center gap-[4px] text-[13px] font-semibold tracking-[0.02em] text-fg-paragraph">
        {sectionLabel}
      </span>

      {validBadges.map((b) => {
        const isFirst = b.rank === 1;
        const isCombined = b.criterion === 'combined';
        const isExpert = b.criterion === 'expert';
        const criterionLabel = resolveBadgeCriterionLabel(b, lang, critLabels);
        const categoryLabel = sanitizeBadgeDisplayText(
          catNames[b.categorySlug],
          b.categorySlug,
          120
        );
        const titleText = isCombined
          ? `#${b.rank}/${b.totalInCategory} ${categoryLabel}`
          : `#${b.rank} ${criterionLabel}`;

        return (
          <Badge
            key={`${b.categorySlug}-${b.criterion}`}
            variant={
              isFirst
                ? 'warning'
                : isCombined
                  ? 'info'
                  : isExpert
                    ? 'default'
                    : 'success'
            }
            asChild
            className={
              isExpert && !isFirst
                ? 'min-h-[24px] max-w-full whitespace-normal border-[var(--rate-star-expert)]/35 bg-[var(--rate-score-expert-bg)] text-[var(--rate-ink-expert)]'
                : 'min-h-[24px] max-w-full whitespace-normal'
            }
          >
            <IntentLink
              href={`/leaderboard?cat=${b.categorySlug}&criterion=${b.criterion}`}
            >
              {isFirst ? (
                <RouteUiIcon name="trophyFill" aria-hidden="true" />
              ) : (
                <RouteUiIcon name="awardFill" aria-hidden="true" />
              )}
              <span>{titleText}</span>
              <StarRating
                value={b.score5}
                size="sm"
                digits={b.criterion === 'combined' ? 1 : 2}
                className={
                  isExpert
                    ? 'rate-badge-stars rate-stars-expert'
                    : 'rate-badge-stars'
                }
              />
              <span aria-hidden="true">↗</span>
            </IntentLink>
          </Badge>
        );
      })}
    </div>
  );
}
