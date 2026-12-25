import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SingleStarTile, StarRow } from '@/components/elementary/IconSprite';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import ClientMessages from '@/components/providers/ClientMessages';
import LazyReviewerProfileClient from '@/components/reviewers/LazyReviewerProfileClient';
import styles from '@/components/reviewers/ReviewerProfile.module.css';
import type { ReviewerProfileClientProps } from '@/components/reviewers/ReviewerProfileClient';
import JsonLd from '@/components/seo/JsonLd';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_PATH,
  isAutomatedBenchmarkSource,
} from '@/lib/expert-citations';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  displayRating,
  expertScore10ToStars5,
  formatRatingAttr,
  formatRatingValue,
  ratingFillPercent,
  ratingStarTier,
  ratingTone,
} from '@/lib/rating-display';
import {
  DEFAULT_REVIEWER_PROFILE_URL_STATE,
  MAX_REVIEWER_SEARCH_QUERY_LENGTH,
  filterAndSortExpertScores,
  filterAndSortMemberReviews,
} from '@/lib/reviewer-profile-url';
import type {
  PublicReviewerProfile,
  ReviewerRankTier,
} from '@/lib/reviewer-profiles-shared';
import {
  SHARE_IMAGE,
  buildHreflangAlternates,
  buildReviewerProfileJsonLd,
  buildRobotsMetadata,
  cleanJsonLdText,
  defaultTwitterCard,
  pageOpenGraph,
  sanitizeExternalDomainUrl,
  sanitizePublicHttpsUrl,
} from '@/lib/seo';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
} from '@/server/rate';
import {
  getExpertClaimAvailabilityResult,
  getPublicReviewerProfile,
  isExpertClaimEnabled,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../../components/page-shell';

export const revalidate = 1800;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

type PageParams = Promise<{ locale: string; slug: string }>;
type ReviewersTranslator = Awaited<
  ReturnType<typeof getTranslations<'reviewers'>>
>;
type StarRatingTranslator = Awaited<
  ReturnType<typeof getTranslations<'starRating'>>
>;

const MAX_URL_LENGTH = 2_048;
const UNSAFE_URL_CHARS_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const RANK_PILL_CLASS: Readonly<Record<ReviewerRankTier, string>> = {
  bronze: styles.rankPillBronze ?? '',
  silver: styles.rankPillSilver ?? '',
  gold: styles.rankPillGold ?? '',
  platinum: styles.rankPillPlatinum ?? '',
  diamond: styles.rankPillDiamond ?? '',
};

function isSafeFacadeAvatarUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    LONE_SURROGATE_RE.test(trimmed)
  ) {
    return false;
  }
  if (trimmed.startsWith('/')) {
    return (
      !trimmed.startsWith('//') &&
      !trimmed.startsWith('/\\') &&
      !trimmed.includes('\\')
    );
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.length > 0 &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

function sanitizeFacadeInternalHref(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    LONE_SURROGATE_RE.test(trimmed) ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  return trimmed;
}

function sanitizeFacadeExternalHttpUrl(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    LONE_SURROGATE_RE.test(trimmed) ||
    !/^https?:\/\//i.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.hostname.length === 0 ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function initialsFromName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return 'R';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function FacadeRankTierEmblem({ tier }: { readonly tier: ReviewerRankTier }) {
  switch (tier) {
    case 'bronze':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="bronze"
        >
          <path
            d="M8 1.75L13 4v4c0 3.05-2.1 5.3-5 6.25C5.1 13.3 3 11.05 3 8V4l5-2.25Z"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
          <circle cx={8} cy={8} r={2} fill="currentColor" />
        </svg>
      );
    case 'silver':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="silver"
        >
          <path
            d="M8 1.5L13.25 4.25v4.1c0 2.95-2.15 5.15-5.25 6.15-3.1-1-5.25-3.2-5.25-6.15v-4.1L8 1.5Z"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
          <path
            d="M5.5 8.2L8 6l2.5 2.2M5.5 10.6L8 8.4l2.5 2.2"
            stroke="currentColor"
            strokeWidth={1.3}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'gold':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="gold"
        >
          <path
            d="M8 1.6l1.85 3.75 4.15.6-3 2.92.71 4.13L8 11.05 4.29 13l.71-4.13-3-2.92 4.15-.6L8 1.6Z"
            fill="currentColor"
            fillOpacity={0.26}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'platinum':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="platinum"
        >
          <polygon
            points="8,1.5 13.5,4.75 13.5,11.25 8,14.5 2.5,11.25 2.5,4.75"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <polygon points="8,4.6 10.8,8 8,11.4 5.2,8" fill="currentColor" />
        </svg>
      );
    case 'diamond':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="diamond"
        >
          <path
            d="M4.4 2.2h7.2l2.6 3.8L8 14 1.8 6l2.6-3.8Z"
            fill="currentColor"
            fillOpacity={0.24}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <path
            d="M2.2 6h11.6M5.8 6L8 13.6 10.2 6M4.4 2.2L5.8 6M11.6 2.2L10.2 6"
            stroke="currentColor"
            strokeWidth={1.1}
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

function resolveStarAria(
  tStars: StarRatingTranslator | null,
  valueText: string
): string {
  if (tStars) {
    try {
      const translated = tStars('aria', { value: valueText });
      if (translated) return translated;
    } catch {
      // Fall back to star-formatted label if translation is unavailable.
    }
  }
  return `★ ${valueText}`;
}

function resolveStarEmpty(tStars: StarRatingTranslator | null): string {
  if (tStars) {
    try {
      const translated = tStars('empty');
      if (translated) return translated;
    } catch {
      // Ignore missing translation fallback.
    }
  }
  return '';
}

function resolveExpertLabel(tStars: StarRatingTranslator | null): string {
  if (tStars) {
    try {
      const translated = tStars('expertLabel');
      if (translated) return translated;
    } catch {
      // Fall back to default label if translation is unavailable.
    }
  }
  return 'Expert';
}

function resolveAutomatedBenchmarkLabel(
  tStars: StarRatingTranslator | null
): string {
  if (tStars) {
    try {
      const translated = tStars('automatedBenchmarkLabel');
      if (translated) return translated;
    } catch {
      // Fall back to default label if translation is unavailable.
    }
  }
  return 'Automated benchmark score';
}

function isAutomatedBenchmarkReviewerProfile(
  profile: PublicReviewerProfile
): boolean {
  return (
    profile.profileKind !== 'rate_member' &&
    isAutomatedBenchmarkSource({
      slug: profile.expertSource?.slug ?? profile.slug,
      domain: profile.expertSource?.domain,
      sourceKind: profile.expertSource?.sourceKind,
    })
  );
}

function FacadeBuyerStarRating({
  value,
  locale,
  tStars,
}: {
  readonly value: number | null | undefined;
  readonly locale: string;
  readonly tStars: StarRatingTranslator | null;
}) {
  const rating = displayRating(value);
  if (rating == null) {
    return (
      <span className="rate-stars rate-stars-sm is-empty">
        {resolveStarEmpty(tStars)}
      </span>
    );
  }
  const valueText = formatRatingValue(rating, locale, 1);
  const rawFill = ratingFillPercent(rating, 1);
  const fillPercent = Number.isFinite(rawFill)
    ? Math.max(0, Math.min(100, Math.round(rawFill * 100) / 100))
    : 0;
  const toneClass = `is-${ratingTone(rating, 1)} ${ratingStarTier(rating, 1)}`;

  return (
    <span
      className={`rate-stars rate-stars-sm ${toneClass}`}
      role="img"
      aria-label={resolveStarAria(tStars, valueText)}
      data-rating={formatRatingAttr(rating, locale, 1)}
    >
      <span className="rate-stars-icons" aria-hidden="true">
        <span className="rate-stars-track">
          <StarRow />
        </span>
        <span className="rate-stars-fill" style={{ width: `${fillPercent}%` }}>
          <StarRow />
        </span>
      </span>
      <span className="rate-stars-value" aria-hidden="true">
        {valueText}
      </span>
    </span>
  );
}

function FacadeExpertStarRating({
  score10,
  locale,
  tStars,
  isAutomatedBenchmark = false,
}: {
  readonly score10: number | null | undefined;
  readonly locale: string;
  readonly tStars: StarRatingTranslator | null;
  readonly isAutomatedBenchmark?: boolean;
}) {
  const stars = expertScore10ToStars5(score10);
  if (stars == null) return null;

  const expertLabel = isAutomatedBenchmark
    ? resolveAutomatedBenchmarkLabel(tStars)
    : resolveExpertLabel(tStars);
  const valueText = formatRatingValue(stars, locale, 1);
  const rawFill = ratingFillPercent(stars, 1);
  const fillPercent = Number.isFinite(rawFill)
    ? Math.max(0, Math.min(100, Math.round(rawFill * 100) / 100))
    : 0;

  return (
    <span
      className="rate-expert-stars"
      title={expertLabel || undefined}
      data-score-origin={
        isAutomatedBenchmark ? 'automated-benchmark' : 'expert'
      }
    >
      <RatingRoleIcon kind="expert" />
      {expertLabel ? <span className="sr-only">{expertLabel}</span> : null}
      <span
        className="rate-stars rate-stars-sm is-expert"
        role="img"
        aria-label={resolveStarAria(tStars, valueText)}
        data-rating={formatRatingAttr(stars, locale, 1)}
      >
        <span className="rate-stars-icons is-single" aria-hidden="true">
          <span className="rate-stars-track">
            <SingleStarTile />
          </span>
          <span
            className="rate-stars-fill"
            style={{ width: `${fillPercent}%` }}
          >
            <SingleStarTile />
          </span>
        </span>
        <span className="rate-stars-value" aria-hidden="true">
          {valueText}
        </span>
      </span>
    </span>
  );
}

function FacadeReviewerAvatar({
  avatarUrl,
  displayName,
  initials,
  isExpert,
}: {
  readonly avatarUrl: string | null;
  readonly displayName: string;
  readonly initials: string;
  readonly isExpert: boolean;
}) {
  const safeSrc = isSafeFacadeAvatarUrl(avatarUrl) ? avatarUrl.trim() : null;
  return (
    <div className={`${styles.avatar} ${isExpert ? styles.avatarExpert : ''}`}>
      {safeSrc ? (
        <img
          src={safeSrc}
          alt={displayName}
          className={styles.avatarImg}
          decoding="async"
          referrerPolicy="no-referrer"
        />
      ) : (
        initials
      )}
    </div>
  );
}

function FacadeReviewerBreadcrumb({
  locale,
  homeLabel,
  displayName,
}: {
  readonly locale: string;
  readonly homeLabel: string;
  readonly displayName: string;
}) {
  const breadcrumbAriaLabel = locale === 'en' ? 'Breadcrumb' : 'Đường dẫn';
  return (
    <nav
      aria-label={breadcrumbAriaLabel}
      data-testid="breadcrumb"
      className="mb-[12px]"
    >
      <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
        <li>
          <a
            href="/"
            data-slot="link"
            className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0 [@media(pointer:coarse)]:min-h-[44px]"
          >
            {homeLabel}
          </a>
        </li>
        <li aria-hidden="true" className="text-fg-muted">
          /
        </li>
        <li
          aria-current="page"
          className="min-w-0 max-w-full font-semibold wrap-anywhere text-fg-primary"
        >
          {displayName}
        </li>
      </ol>
    </nav>
  );
}

function ReviewerProfileSsrFacade({
  profile,
  claimEnabled,
  homeLabel,
  locale,
  t,
  tStars,
}: ReviewerProfileClientProps & {
  readonly locale: string;
  readonly t: ReviewersTranslator;
  readonly tStars: StarRatingTranslator | null;
}) {
  const isExpert = profile.profileKind !== 'rate_member';
  const isVerifiedExpert = profile.profileKind === 'verified_expert';
  const initials = initialsFromName(profile.displayName);
  const hasCleanBio = Boolean(cleanJsonLdText(profile.bio, 400));
  const resolvedHomeLabel =
    homeLabel && homeLabel.trim().length > 0
      ? homeLabel.trim()
      : locale === 'en'
        ? 'Home'
        : 'Trang chủ';
  const formatWeight = (value: number) => `${formatDecimal(value, locale, 1)}x`;
  const formatLabWeight = (value: number) =>
    `${formatDecimal(value, locale, 2)}x`;

  if (isExpert) {
    const source = profile.expertSource;
    const isAutomatedBenchmark = isAutomatedBenchmarkReviewerProfile(profile);
    const domain = source?.domain ?? `${profile.slug}.com`;
    const citationCount =
      source?.citationCount ?? profile.recentExpertScores.length;
    const labMultiplier = source?.labWeightMultiplier ?? 1.2;
    const categoryCount = source?.categoryCount ?? 1;
    const sourceKindKey = source?.sourceKind ?? 'lab_benchmark';
    const defaultExpertScores = filterAndSortExpertScores(
      profile.recentExpertScores,
      DEFAULT_REVIEWER_PROFILE_URL_STATE
    );

    return (
      <div className={styles.root} data-testid="reviewer-profile-expert">
        <FacadeReviewerBreadcrumb
          locale={locale}
          homeLabel={resolvedHomeLabel}
          displayName={profile.displayName}
        />
        <div className={styles.layout}>
          <div className={styles.main}>
            <section className={styles.card}>
              <div className={styles.heroRow}>
                <FacadeReviewerAvatar
                  avatarUrl={profile.avatarUrl}
                  displayName={profile.displayName}
                  initials={initials}
                  isExpert
                />

                <div className={styles.heroBody}>
                  <div className={styles.badgeRow}>
                    <span className={`${styles.pill} ${styles.pillExpert}`}>
                      {isAutomatedBenchmark
                        ? t('sourceKindAutomatedBenchmark')
                        : t(`sourceKind.${sourceKindKey}`)}
                    </span>
                    <span
                      className={`${styles.pill} ${
                        isVerifiedExpert || isAutomatedBenchmark
                          ? styles.pillGood
                          : ''
                      }`}
                      data-testid="expert-claim-status"
                    >
                      {isAutomatedBenchmark
                        ? t('automatedBenchmarkStatusFirstParty')
                        : isVerifiedExpert
                          ? t('expertStatusVerified')
                          : t('expertStatusUnclaimed')}
                    </span>
                  </div>
                  <h1 className={styles.displayName}>{profile.displayName}</h1>
                  {hasCleanBio ? (
                    <p className={styles.bio} data-speakable="reviewer-bio">
                      {profile.bio}
                    </p>
                  ) : (
                    <p className={styles.bio}>
                      {isAutomatedBenchmark
                        ? t('automatedBenchmarkDefaultBio')
                        : t('expertDefaultBio', { domain })}
                    </p>
                  )}
                </div>
              </div>

              <div className={styles.statsGrid}>
                <div className={styles.statTile}>
                  <div className={`${styles.statVal} ${styles.statValExpert}`}>
                    {formatNumber(citationCount, locale)}
                  </div>
                  <div className={styles.statLbl}>{t('statCitations')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>
                    {formatLabWeight(labMultiplier)}
                  </div>
                  <div className={styles.statLbl}>{t('statLabWeight')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>
                    {formatNumber(categoryCount, locale)}
                  </div>
                  <div className={styles.statLbl}>{t('statCategories')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>{domain}</div>
                  <div className={styles.statLbl}>{t('statDomain')}</div>
                </div>
              </div>
            </section>

            <section className={styles.card}>
              <div className={styles.reviewsHeader}>
                <h2 className={styles.sectionTitle}>
                  {t('recentReviewsTitle')}
                </h2>
              </div>
              {defaultExpertScores.length === 0 ? (
                <p className={styles.emptyText}>
                  {t(
                    isAutomatedBenchmark
                      ? 'emptyAutomatedBenchmarkScores'
                      : 'emptyExpertScores'
                  )}
                </p>
              ) : (
                <>
                  <div
                    className={styles.reviewsToolbar}
                    role="region"
                    aria-label={t('reviewsToolbarAria')}
                    data-testid="reviewer-reviews-toolbar"
                  >
                    <div className={styles.searchWrap}>
                      <label
                        htmlFor="reviewer-expert-search"
                        className={styles.srOnly}
                      >
                        {t('searchLabel')}
                      </label>
                      <input
                        id="reviewer-expert-search"
                        type="search"
                        className={styles.searchInput}
                        defaultValue=""
                        placeholder={t('searchPlaceholder')}
                        maxLength={MAX_REVIEWER_SEARCH_QUERY_LENGTH}
                      />
                    </div>

                    <div className={styles.sortWrap}>
                      <label
                        htmlFor="reviewer-expert-sort"
                        className={styles.sortLabel}
                      >
                        {t('sortLabel')}
                      </label>
                      <select
                        id="reviewer-expert-sort"
                        className={styles.sortSelect}
                        defaultValue="newest"
                      >
                        <option value="newest">{t('sortNewest')}</option>
                        <option value="rating_desc">
                          {t('sortRatingDesc')}
                        </option>
                      </select>
                    </div>
                  </div>

                  {defaultExpertScores.map((item) => {
                    const safeTargetHref = sanitizeFacadeInternalHref(
                      item.targetHref
                    );
                    const safeSourceUrl = sanitizeFacadeExternalHttpUrl(
                      item.sourceUrl
                    );
                    return (
                      <div key={item.id} className={styles.expertScoreRow}>
                        <div>
                          {safeTargetHref ? (
                            <a
                              href={safeTargetHref}
                              className={styles.reviewTitle}
                            >
                              {item.targetTitle}
                            </a>
                          ) : (
                            <strong className={styles.reviewTitle}>
                              {item.targetTitle}
                            </strong>
                          )}
                          <div>
                            {isAutomatedBenchmark ? (
                              <a
                                href={AUTOMATED_BENCHMARK_METHODOLOGY_PATH}
                                className={styles.expertScoreDomain}
                              >
                                {t('automatedBenchmarkMethodologyCta')}
                              </a>
                            ) : safeSourceUrl ? (
                              <a
                                href={safeSourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.expertScoreDomain}
                              >
                                {item.sourceDomain ?? domain} ↗
                              </a>
                            ) : (
                              <span className={styles.expertScoreDomain}>
                                {item.sourceDomain ?? domain}
                              </span>
                            )}
                          </div>
                        </div>
                        <FacadeExpertStarRating
                          score10={item.score10}
                          locale={locale}
                          tStars={tStars}
                          isAutomatedBenchmark={isAutomatedBenchmark}
                        />
                      </div>
                    );
                  })}
                </>
              )}
            </section>
          </div>

          <aside className={styles.sidebar}>
            {isAutomatedBenchmark ? (
              <section
                className={`${styles.card} ${styles.cardExpertAccent}`}
                data-testid="automated-benchmark-methodology-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('sourceKindAutomatedBenchmark')}</span>
                  <span className={`${styles.pill} ${styles.pillGood}`}>
                    {t('automatedBenchmarkStatusFirstParty')}
                  </span>
                </h2>
                <p className={styles.bio}>
                  {t('automatedBenchmarkDefaultBio')}
                </p>
                <div className={styles.sidebarLinks}>
                  <a
                    href={AUTOMATED_BENCHMARK_METHODOLOGY_PATH}
                    className={`${styles.btn} ${styles.btnPrimary} ${styles.btnFull}`}
                  >
                    {t('automatedBenchmarkMethodologyCta')}
                  </a>
                </div>
              </section>
            ) : isVerifiedExpert ? (
              <section
                className={`${styles.card} ${styles.cardVerifiedAccent}`}
                data-testid="expert-verified-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('verifiedExpertTitle')}</span>
                  <span className={`${styles.pill} ${styles.pillGood}`}>
                    {t('expertStatusVerified')}
                  </span>
                </h2>
                <p className={styles.bio}>
                  {t('verifiedExpertSummary', {
                    domain,
                    count: formatNumber(citationCount, locale),
                  })}
                </p>
                <div className={styles.sidebarLinks}>
                  <a
                    href="/requests"
                    className={`${styles.btn} ${styles.btnFull}`}
                  >
                    {t('linkRequests')}
                  </a>
                </div>
              </section>
            ) : (
              <section
                className={`${styles.card} ${styles.cardExpertAccent}`}
                data-testid="expert-claim-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('claimTitle', { name: profile.displayName })}</span>
                  <span className={`${styles.pill} ${styles.pillExpert}`}>
                    {claimEnabled ? t('claimBadge') : t('claimSoonBadge')}
                  </span>
                </h2>

                <ul className={styles.claimBenefits}>
                  <li>✓ {t('claimBenefitVerify', { domain: `@${domain}` })}</li>
                  <li>
                    ✓{' '}
                    {t('claimBenefitMerge', {
                      count: formatNumber(citationCount, locale),
                    })}
                  </li>
                  <li>✓ {t('claimBenefitDirect')}</li>
                </ul>

                {claimEnabled ? (
                  <form className={styles.claimForm} noValidate>
                    <div
                      className={styles.segTabs}
                      role="tablist"
                      aria-label={t('claimMethodAria')}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected="true"
                        className={`${styles.segTab} ${styles.segTabActive}`}
                      >
                        {t('claimMethodEmail')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected="false"
                        className={styles.segTab}
                      >
                        {t('claimMethodDns')}
                      </button>
                    </div>

                    <div>
                      <label
                        htmlFor="expert-claim-email"
                        className={styles.fieldLabel}
                      >
                        {t('claimEmailLabel')}
                      </label>
                      <input
                        id="expert-claim-email"
                        type="email"
                        className={styles.input}
                        defaultValue=""
                        placeholder={`editor@${domain}`}
                        autoComplete="email"
                        required
                      />
                    </div>

                    <button
                      type="submit"
                      className={`${styles.btn} ${styles.btnPrimary} ${styles.btnFull}`}
                    >
                      {t('claimSubmitBtn')}
                    </button>
                  </form>
                ) : (
                  <div
                    className={styles.claimRolloutNotice}
                    data-testid="expert-claim-rollout-notice"
                    role="note"
                  >
                    {t('claimUnavailable')}
                  </div>
                )}
              </section>
            )}
          </aside>
        </div>
      </div>
    );
  }

  const rankLabel = t(`rank.${profile.rankTier}`);
  const rankPillClass = RANK_PILL_CLASS[profile.rankTier];
  const nextTierLabel = profile.rankProgress.nextTier
    ? t(`rank.${profile.rankProgress.nextTier}`)
    : null;
  const unlockedCount = profile.achievements.filter((a) => a.unlocked).length;
  const totalAchievements = profile.achievements.length;
  const showVneidSoon = profile.identityLevel < 3;
  const verifiedReviewCount = profile.recentReviews.filter(
    (item) => item.verifiedPurchase
  ).length;
  const defaultMemberReviews = filterAndSortMemberReviews(
    profile.recentReviews,
    DEFAULT_REVIEWER_PROFILE_URL_STATE
  );

  return (
    <div className={styles.root} data-testid="reviewer-profile-member">
      <FacadeReviewerBreadcrumb
        locale={locale}
        homeLabel={resolvedHomeLabel}
        displayName={profile.displayName}
      />
      <div className={styles.layout}>
        <div className={styles.main}>
          <section className={styles.card}>
            <div className={styles.heroRow}>
              <FacadeReviewerAvatar
                avatarUrl={profile.avatarUrl}
                displayName={profile.displayName}
                initials={initials}
                isExpert={false}
              />

              <div className={styles.heroBody}>
                <div className={styles.badgeRow}>
                  <span
                    className={`${styles.pill} ${rankPillClass}`}
                    data-testid="reviewer-rank-badge"
                  >
                    <FacadeRankTierEmblem tier={profile.rankTier} />
                    <span>
                      {rankLabel} · Lv.{profile.level}
                    </span>
                  </span>
                  <span
                    className={`${styles.pill} ${
                      profile.identityLevel > 0 ? styles.pillGood : ''
                    }`}
                  >
                    {t(`identity.${profile.identityLevelKey}`)}
                  </span>
                  {showVneidSoon ? (
                    <span className={styles.pill}>{t('vneidSoon')}</span>
                  ) : null}
                </div>

                <h1 className={styles.displayName}>{profile.displayName}</h1>
                {hasCleanBio ? (
                  <p className={styles.bio} data-speakable="reviewer-bio">
                    {profile.bio}
                  </p>
                ) : null}

                <div className={styles.xpHead}>
                  <span className={styles.xpNextLabel}>
                    {nextTierLabel && profile.rankProgress.nextLevel
                      ? t('xpNextRank', {
                          level: profile.rankProgress.nextLevel,
                          rank: nextTierLabel,
                        })
                      : t('xpMaxRank')}
                  </span>
                  <span className={styles.xpNumbers}>
                    {profile.rankProgress.nextThreshold
                      ? `${formatNumber(profile.trustXp, locale)} / ${formatNumber(profile.rankProgress.nextThreshold, locale)} XP`
                      : `${formatNumber(profile.trustXp, locale)} XP`}
                  </span>
                </div>
                <div
                  className={styles.progTrack}
                  role="progressbar"
                  aria-valuenow={Math.round(profile.rankProgress.percentage)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={t('xpProgressAria')}
                >
                  <div
                    className={styles.progFill}
                    style={{ width: `${profile.rankProgress.percentage}%` }}
                  />
                </div>
              </div>
            </div>

            <div className={styles.statsGrid}>
              <div className={styles.statTile}>
                <div className={styles.statVal}>
                  {formatNumber(profile.memberStats.realReviews, locale)}
                </div>
                <div className={styles.statLbl}>{t('statRealReviews')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={`${styles.statVal} ${styles.statValGood}`}>
                  {formatNumber(profile.memberStats.verifiedOrders, locale)}
                </div>
                <div className={styles.statLbl}>{t('statVerifiedOrders')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={styles.statVal}>
                  {formatNumber(profile.memberStats.helpfulVotes, locale)}
                </div>
                <div className={styles.statLbl}>{t('statHelpful')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={`${styles.statVal} ${styles.statValSky}`}>
                  {formatNumber(profile.memberStats.extensionPrices, locale)}
                </div>
                <div className={styles.statLbl}>{t('statExtensionPrices')}</div>
              </div>
            </div>
          </section>

          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>
              {totalAchievements > 0
                ? t('achievementsTitleWithCount', {
                    unlocked: unlockedCount,
                    total: totalAchievements,
                  })
                : t('achievementsTitle')}
            </h2>
            {totalAchievements === 0 ? (
              <p className={styles.emptyText}>{t('emptyAchievements')}</p>
            ) : (
              <div className={styles.achGrid}>
                {profile.achievements.map((ach) => (
                  <div
                    key={ach.code}
                    className={`${styles.achBadge} ${
                      ach.unlocked ? '' : styles.achLocked
                    }`}
                  >
                    <span className={styles.achIcon} aria-hidden="true">
                      {ach.icon}
                    </span>
                    <div>
                      <div className={styles.achTitle}>{ach.title}</div>
                      <div
                        className={`${styles.achMeta} ${
                          ach.unlocked ? '' : styles.achMetaLocked
                        }`}
                      >
                        {ach.unlocked
                          ? `+${formatNumber(ach.xpBonus, locale)} XP`
                          : (ach.unlockHint ?? t('achievementLocked'))}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className={styles.card}>
            <div className={styles.reviewsHeader}>
              <h2 className={styles.sectionTitle}>{t('recentReviewsTitle')}</h2>
            </div>
            {defaultMemberReviews.length === 0 ? (
              <p className={styles.emptyText}>{t('emptyMemberReviews')}</p>
            ) : (
              <>
                <div
                  className={styles.reviewsToolbar}
                  role="region"
                  aria-label={t('reviewsToolbarAria')}
                  data-testid="reviewer-reviews-toolbar"
                >
                  <div
                    className={styles.filterGroup}
                    role="group"
                    aria-label={t('filterGroupAria')}
                  >
                    <button
                      type="button"
                      aria-pressed="true"
                      className={`${styles.filterBtn} ${styles.filterBtnActive}`}
                    >
                      {t('filterAll', {
                        count: formatNumber(
                          profile.recentReviews.length,
                          locale
                        ),
                      })}
                    </button>
                    <button
                      type="button"
                      aria-pressed="false"
                      className={styles.filterBtn}
                    >
                      {t('filterVerified', {
                        count: formatNumber(verifiedReviewCount, locale),
                      })}
                    </button>
                  </div>

                  <div className={styles.searchWrap}>
                    <label
                      htmlFor="reviewer-member-search"
                      className={styles.srOnly}
                    >
                      {t('searchLabel')}
                    </label>
                    <input
                      id="reviewer-member-search"
                      type="search"
                      className={styles.searchInput}
                      defaultValue=""
                      placeholder={t('searchPlaceholder')}
                      maxLength={MAX_REVIEWER_SEARCH_QUERY_LENGTH}
                    />
                  </div>

                  <div className={styles.sortWrap}>
                    <label
                      htmlFor="reviewer-member-sort"
                      className={styles.sortLabel}
                    >
                      {t('sortLabel')}
                    </label>
                    <select
                      id="reviewer-member-sort"
                      className={styles.sortSelect}
                      defaultValue="newest"
                    >
                      <option value="newest">{t('sortNewest')}</option>
                      <option value="rating_desc">{t('sortRatingDesc')}</option>
                      <option value="helpful">{t('sortHelpful')}</option>
                    </select>
                  </div>
                </div>

                {defaultMemberReviews.map((review) => {
                  const safeTargetHref = sanitizeFacadeInternalHref(
                    review.targetHref
                  );
                  return (
                    <article key={review.id} className={styles.reviewItem}>
                      <div className={styles.reviewHead}>
                        <div className={styles.reviewMetaRow}>
                          {safeTargetHref ? (
                            <a
                              href={safeTargetHref}
                              className={styles.reviewTitle}
                            >
                              {review.targetTitle}
                            </a>
                          ) : (
                            <strong className={styles.reviewTitle}>
                              {review.targetTitle}
                            </strong>
                          )}
                          {review.verifiedPurchase ? (
                            <span
                              className={`${styles.pill} ${styles.pillGood}`}
                            >
                              {review.verifiedLabel ??
                                t('verifiedPurchasePill')}
                            </span>
                          ) : null}
                          <span className={`${styles.pill} ${styles.pillWarn}`}>
                            {formatWeight(review.weightMultiplier)}
                          </span>
                        </div>
                        <FacadeBuyerStarRating
                          value={review.rating5}
                          locale={locale}
                          tStars={tStars}
                        />
                      </div>

                      <p className={styles.reviewBody}>{review.body}</p>

                      {review.pros.length > 0 || review.cons.length > 0 ? (
                        <div className={styles.prosConsGrid}>
                          {review.pros.length > 0 ? (
                            <div>
                              <div className={styles.prosHeading}>
                                {t('prosLabel')}
                              </div>
                              <ul className={styles.pointsList}>
                                {review.pros.map((pro, idx) => (
                                  <li key={`${review.id}-pro-${idx}`}>{pro}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {review.cons.length > 0 ? (
                            <div>
                              <div className={styles.consHeading}>
                                {t('consLabel')}
                              </div>
                              <ul className={styles.pointsList}>
                                {review.cons.map((con, idx) => (
                                  <li key={`${review.id}-con-${idx}`}>{con}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      <div className={styles.reviewActions}>
                        <div className={styles.actionGroup}>
                          <button
                            type="button"
                            aria-pressed="false"
                            className={styles.btn}
                          >
                            {t('helpfulBtn', {
                              count: formatNumber(review.helpfulCount, locale),
                            })}
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnGood}`}
                            title={t('superUpvoteTooltip')}
                          >
                            {t('superUpvoteBtn', {
                              count: formatNumber(
                                review.superUpvoteCount,
                                locale
                              ),
                            })}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </>
            )}
          </section>
        </div>

        <aside className={styles.sidebar}>
          <section className={styles.card}>
            <h2 className={styles.sbTitle}>
              <span>{t('sidebarWeightTitle')}</span>
              <span className={`${styles.pill} ${styles.pillGood}`}>
                {formatWeight(profile.reviewWeightVerified)}
              </span>
            </h2>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightExternalCrawl')}</span>
              <strong className={styles.sbVal}>{formatWeight(1.0)}</strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightStandardRate')}</span>
              <strong className={styles.sbVal}>
                {formatWeight(profile.reviewWeightStandard)}
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightVerifiedRate')}</span>
              <strong className={`${styles.sbVal} ${styles.sbValGood}`}>
                {formatWeight(profile.reviewWeightVerified)}
              </strong>
            </div>
          </section>

          <section className={styles.card}>
            <h2 className={styles.sbTitle}>
              <span>{t('sidebarXpTitle')}</span>
            </h2>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceVerified')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.verifiedReviews, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceExtension')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.extensionPrices, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceHelpful')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.helpfulVotes, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceSpam')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.spamReports, locale)} XP
              </strong>
            </div>

            <div className={styles.sidebarLinks}>
              <a href="/rewards" className={`${styles.btn} ${styles.btnFull}`}>
                {t('linkRewards')}
              </a>
              <a href="/requests" className={`${styles.btn} ${styles.btnFull}`}>
                {t('linkRequests')}
              </a>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function resolveSafeExpertDomainHost(
  rawDomain: string | null | undefined
): string | null {
  const safeUrl = sanitizeExternalDomainUrl(rawDomain);
  if (safeUrl) {
    try {
      return new URL(safeUrl).hostname;
    } catch {
      return null;
    }
  }
  return null;
}

function buildReviewerSeoCopy(
  profile: PublicReviewerProfile,
  t: ReviewersTranslator
): { isExpert: boolean; title: string; description: string } {
  const isExpert = profile.profileKind !== 'rate_member';
  const isAutomatedBenchmark = isAutomatedBenchmarkReviewerProfile(profile);
  const safeExpertDomainHost = isExpert
    ? resolveSafeExpertDomainHost(profile.expertSource?.domain)
    : null;
  const title = isAutomatedBenchmark
    ? t('metaAutomatedBenchmarkTitle', { name: profile.displayName })
    : isExpert
      ? t('metaExpertTitle', { name: profile.displayName })
      : t('metaMemberTitle', { name: profile.displayName });
  const cleanBio = cleanJsonLdText(profile.bio, 240);
  const description =
    cleanBio ||
    (isAutomatedBenchmark
      ? t('metaAutomatedBenchmarkDescription', { name: profile.displayName })
      : isExpert
        ? safeExpertDomainHost
          ? t('metaExpertDescription', {
              name: profile.displayName,
              domain: safeExpertDomainHost,
            })
          : t('metaExpertDescriptionNoDomain', { name: profile.displayName })
        : t('metaMemberDescription', { name: profile.displayName }));
  return { isExpert, title, description };
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'reviewers' });

  if (!isValidReviewerSlug(slug)) {
    return {
      title: t('metaFallbackTitle'),
      robots: { index: false, follow: false },
    };
  }

  const profile = await getPublicReviewerProfile(slug);
  if (!profile) {
    return {
      title: t('metaFallbackTitle'),
      robots: { index: false, follow: false },
    };
  }

  const safeSlug = isValidReviewerSlug(profile.slug) ? profile.slug : slug;
  const { isExpert, title, description } = buildReviewerSeoCopy(profile, t);
  const alternates = buildHreflangAlternates(
    `/reviewers/${encodeURIComponent(safeSlug)}`
  );
  const safeAvatarUrl = sanitizePublicHttpsUrl(profile.avatarUrl);
  const ogImage = safeAvatarUrl
    ? {
        url: safeAvatarUrl,
        alt: cleanJsonLdText(profile.displayName, 160) || 'Rate',
      }
    : SHARE_IMAGE;
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
    type: (isExpert ? 'website' : 'profile') as 'website' | 'profile',
    title,
    description,
    images: [ogImage],
  };

  return {
    title,
    description,
    alternates,
    robots: buildRobotsMetadata(),
    openGraph,
    twitter: {
      ...defaultTwitterCard(ogImage),
      title,
      description,
    },
  };
}

export default async function ReviewerProfilePage({
  params,
}: {
  params: PageParams;
}) {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  if (!isValidReviewerSlug(slug)) {
    notFound();
  }

  const [profile, populatedCategorySlugs, t, tNav, tStars] = await Promise.all([
    getPublicReviewerProfile(slug),
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs(),
    getTranslations({ locale: lang, namespace: 'reviewers' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }).catch(() => null),
    getTranslations({ locale: lang, namespace: 'starRating' }).catch(
      () => null
    ),
  ]);

  if (!profile) {
    notFound();
  }

  const isAutomatedBenchmark = isAutomatedBenchmarkReviewerProfile(profile);
  const claimEnabled =
    !isAutomatedBenchmark && profile.profileKind === 'external_expert'
      ? await (
          typeof getExpertClaimAvailabilityResult === 'function'
            ? getExpertClaimAvailabilityResult().then((res) => {
                if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
                  throw new RateDataUnavailableError(
                    'reviewer profile expert claim availability',
                    {
                      message:
                        'expert claim availability probe degraded during ISR revalidation',
                    }
                  );
                }
                return res.enabled;
              })
            : isExpertClaimEnabled()
        ).catch((err) => {
          if (
            !isMissingSchemaTableError(err) &&
            shouldRethrowRuntimeRateDataError(err)
          ) {
            throw toRuntimeRateDataUnavailableError(
              'reviewer profile expert claim availability',
              err
            );
          }
          return false;
        })
      : false;

  const safeSlug = isValidReviewerSlug(profile.slug) ? profile.slug : slug;
  const { title, description } = buildReviewerSeoCopy(profile, t);
  let homeLabel = lang === 'vi' ? 'Trang chủ' : 'Home';
  if (tNav) {
    try {
      const translatedHome = tNav('home');
      if (translatedHome) homeLabel = translatedHome;
    } catch {
      // Keep locale fallback when nav translation is unavailable.
    }
  }

  const isExpertProfile = profile.profileKind !== 'rate_member';
  const expertCitationCount = isExpertProfile
    ? (profile.expertSource?.citationCount ?? profile.recentExpertScores.length)
    : undefined;
  const structuredData = buildReviewerProfileJsonLd({
    slug: safeSlug,
    locale: lang,
    displayName: profile.displayName,
    pageTitle: title,
    description,
    homeLabel,
    profileKind: profile.profileKind,
    hasExpertSource: Boolean(profile.expertSource),
    avatarUrl: profile.avatarUrl,
    bio: profile.bio,
    expertSourceName: profile.expertSource?.name,
    expertSourceDomain: profile.expertSource?.domain,
    createdAt: profile.createdAt,
    realReviews: isExpertProfile ? undefined : profile.memberStats?.realReviews,
    citationCount: expertCitationCount,
    helpfulVotes: isExpertProfile
      ? undefined
      : profile.memberStats?.helpfulVotes,
  });

  return (
    <ClientMessages scope="reviewers">
      <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
        <ScrollReadingProgress />
        <JsonLd data={structuredData} />
        <LazyReviewerProfileClient
          profile={profile}
          claimEnabled={claimEnabled}
          homeLabel={homeLabel}
        >
          <ReviewerProfileSsrFacade
            profile={profile}
            claimEnabled={claimEnabled}
            homeLabel={homeLabel}
            locale={lang}
            t={t}
            tStars={tStars}
          />
        </LazyReviewerProfileClient>
      </PageShell>
    </ClientMessages>
  );
}
