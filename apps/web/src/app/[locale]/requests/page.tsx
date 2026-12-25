import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import {
  formatDate,
  toFormatLocale,
  type FormatLocale,
} from '@/lib/locale-format';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/rate-domain-shell';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import type { ReviewRequestItem } from '@/lib/review-requests-shared';
import {
  buildHreflangAlternates,
  buildRobotsMetadata,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import StaticPageJsonLd from '@/components/seo/StaticPageJsonLd';
import {
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
} from '@/server/rate';
import {
  getReviewRequestsWriteAvailabilityResult,
  isReviewRequestsWriteAvailable,
  listReviewRequests,
} from '@/server/rate/review-requests';
import ClientMessages from '@/components/providers/ClientMessages';
import LazyReviewRequestsClient from '@/components/requests/LazyReviewRequestsClient';
import type { ReviewRequestsClientProps } from '@/components/requests/ReviewRequestsClient';
import styles from '@/components/requests/ReviewRequests.module.css';
import PageShell from '../components/page-shell';

export const revalidate = 300;

interface PageProps {
  readonly params: Promise<{ locale: string }>;
}

const REQUESTS_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const MAX_CATEGORY_SLUG_LEN = 64;
const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ALL_CATEGORY_LABEL_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Tất cả',
  en: 'All',
};

const CATEGORY_FILTER_ARIA_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Danh mục',
  en: 'Categories',
};

const HOME_LABEL_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Trang chủ',
  en: 'Home',
};

const BREADCRUMB_ARIA_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Đường dẫn',
  en: 'Breadcrumb',
};

function normalizeFacadeCategorySlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .slice(0, MAX_CATEGORY_SLUG_LEN * 2)
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
  if (
    !cleaned ||
    cleaned === 'all' ||
    cleaned.length > MAX_CATEGORY_SLUG_LEN ||
    UNSAFE_OBJECT_KEYS.has(cleaned) ||
    !CATEGORY_SLUG_RE.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function resolveFacadeCategoryLabel(
  slug: string | null | undefined,
  categoryLabels: Readonly<Record<string, string>>
): string | null {
  const normalized = normalizeFacadeCategorySlug(slug);
  if (!normalized) return null;
  if (Object.hasOwn(categoryLabels, normalized)) {
    const mapped = categoryLabels[normalized];
    if (typeof mapped === 'string' && mapped.trim().length > 0) {
      return mapped.trim();
    }
  }
  return normalized
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function deriveFacadeCategoryOptions(
  requests: readonly ReviewRequestItem[],
  categoryLabels: Readonly<Record<string, string>>
): Array<{ readonly slug: string; readonly label: string }> {
  const seen = new Set<string>();
  const options: Array<{ readonly slug: string; readonly label: string }> = [];
  for (const req of requests) {
    const slug = normalizeFacadeCategorySlug(req.category_slug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const label = resolveFacadeCategoryLabel(slug, categoryLabels);
    if (!label) continue;
    options.push({ slug, label });
  }
  return options;
}

function formatFacadeRequestDate(iso: string, locale: string): string {
  if (typeof iso !== 'string' || iso.trim().length === 0) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const formatted = formatDate(parsed, locale, {
    timeZone: REQUESTS_TIME_ZONE,
  });
  return formatted === 'Invalid Date' ? '' : formatted;
}

function buildFacadeWriteReviewHref(req: ReviewRequestItem): string {
  const query = req.source_url || req.requested_title;
  return `/inspect?q=${encodeURIComponent(query)}`;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: 'requests',
  });

  const title = t('metaTitle');
  const description = t('metaDescription');
  const alternates = buildHreflangAlternates('/requests');
  const openGraph = {
    ...pageOpenGraph(resolvedLocale, alternates.canonical),
    title,
    description,
  };

  return {
    title,
    description,
    alternates,
    robots: buildRobotsMetadata(),
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title,
      description,
    },
  };
}

export default async function ReviewRequestsPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const resolvedLocale: SupportedRateLocale = normalizeRateLocale(locale);
  const formatLocale = toFormatLocale(resolvedLocale);

  const [
    t,
    tNav,
    tCategories,
    requestsResult,
    populatedCategorySlugs,
    writeReady,
  ] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: 'requests' }).catch(
      () => null
    ),
    getTranslations({ locale: resolvedLocale, namespace: 'rate.nav' }).catch(
      () => null
    ),
    getTranslations({
      locale: resolvedLocale,
      namespace: 'categoriesPage',
    }).catch(() => null),
    listReviewRequests({ sort: 'hot', limit: 24 }),
    typeof getCachedPopulatedCategorySlugsStrict === 'function'
      ? getCachedPopulatedCategorySlugsStrict()
      : getCachedPopulatedCategorySlugs(),
    (typeof getReviewRequestsWriteAvailabilityResult === 'function'
      ? getReviewRequestsWriteAvailabilityResult().then((res) => {
          if (res.degraded && !isBuildOrUnconfiguredRateEnv()) {
            throw new RateDataUnavailableError(
              'review requests write availability',
              {
                message:
                  'review requests write availability probe degraded during ISR revalidation',
              }
            );
          }
          return res.enabled;
        })
      : isReviewRequestsWriteAvailable()
    ).catch((err) => {
      if (
        !isMissingSchemaTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError(
          'review requests write availability',
          err
        );
      }
      return false;
    }),
  ]);

  // Throw on a partial read so ISR keeps the last good page instead of caching
  // the partial one. `schemaReady: false` still renders so pre-rollout works.
  if (requestsResult.schemaReady && requestsResult.degraded) {
    throw new RateDataUnavailableError(
      'Review requests partially unavailable during ISR render',
      null
    );
  }

  const tr = (
    key: string,
    values?: Record<string, string | number>
  ): string => {
    if (!t) return '';
    try {
      return values ? t(key, values) : t(key);
    } catch {
      return '';
    }
  };

  const categoryLabels: Record<string, string> = {};
  if (tNav) {
    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      if (typeof tNav.has === 'function' && !tNav.has(slug)) continue;
      try {
        const label = tNav(slug);
        if (label && label !== slug && !label.startsWith('rate.nav.')) {
          categoryLabels[slug] = label;
        }
      } catch {
        // Keep safe fallback for unmapped category slugs.
      }
    }
  }

  let allCategoryLabel: string | undefined;
  if (
    tCategories &&
    (typeof tCategories.has !== 'function' || tCategories.has('filterAll'))
  ) {
    try {
      const label = tCategories('filterAll');
      if (
        label &&
        label !== 'filterAll' &&
        !label.startsWith('categoriesPage.')
      ) {
        allCategoryLabel = label;
      }
    } catch {
      // ReviewRequestsClient falls back to a localized "All" label.
    }
  }

  let categoryFilterAriaLabel: string | undefined;
  if (tNav && (typeof tNav.has !== 'function' || tNav.has('categories'))) {
    try {
      const label = tNav('categories');
      if (label && label !== 'categories' && !label.startsWith('rate.nav.')) {
        categoryFilterAriaLabel = label;
      }
    } catch {
      // ReviewRequestsClient falls back to a localized categories aria-label.
    }
  }

  let homeLabel: string | undefined;
  if (tNav && (typeof tNav.has !== 'function' || tNav.has('home'))) {
    try {
      const label = tNav('home');
      if (label && label !== 'home' && !label.startsWith('rate.nav.')) {
        homeLabel = label.trim() || undefined;
      }
    } catch {
      // Keep localized fallback.
    }
  }

  const writesEnabled = requestsResult.schemaReady && writeReady;
  const headingText = tr('heading');
  const breadcrumbLabel = headingText || undefined;
  const facadeHomeLabel = homeLabel || HOME_LABEL_BY_LOCALE[formatLocale];
  const facadeBreadcrumbAria = BREADCRUMB_ARIA_BY_LOCALE[formatLocale];

  const facadeAllCategoryText =
    allCategoryLabel || ALL_CATEGORY_LABEL_BY_LOCALE[formatLocale];
  const facadeCategoryFilterAria =
    categoryFilterAriaLabel || CATEGORY_FILTER_ARIA_BY_LOCALE[formatLocale];
  const facadeCategoryOptions = deriveFacadeCategoryOptions(
    requestsResult.requests,
    categoryLabels
  );

  const clientProps: ReviewRequestsClientProps = {
    initialRequests: requestsResult.requests,
    initialTotalOpenCount: requestsResult.totalOpenCount,
    initialTopRespondents: requestsResult.topRespondents,
    initialSort: requestsResult.sort,
    schemaReady: requestsResult.schemaReady,
    writesEnabled,
    locale: resolvedLocale,
    categoryLabels,
    allCategoryLabel,
    categoryFilterAriaLabel,
    homeLabel: facadeHomeLabel,
  };

  return (
    <ClientMessages scope="requests">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <StaticPageJsonLd
          locale={resolvedLocale}
          type="CollectionPage"
          path="/requests"
          namespace="requests"
          titleKey="metaTitle"
          descriptionKey="metaDescription"
          breadcrumb
          breadcrumbLabel={breadcrumbLabel}
          speakableSelectors={['#requests-heading']}
        />
        <LazyReviewRequestsClient
          initialRequests={clientProps.initialRequests}
          initialTotalOpenCount={clientProps.initialTotalOpenCount}
          initialTopRespondents={clientProps.initialTopRespondents}
          initialSort={clientProps.initialSort}
          schemaReady={clientProps.schemaReady}
          writesEnabled={clientProps.writesEnabled}
          locale={resolvedLocale}
          categoryLabels={categoryLabels}
          allCategoryLabel={allCategoryLabel}
          categoryFilterAriaLabel={categoryFilterAriaLabel}
          homeLabel={facadeHomeLabel}
        >
          <div className={styles.pageWrap}>
            <div className={styles.container}>
              <nav
                aria-label={facadeBreadcrumbAria}
                data-testid="breadcrumb"
                className={styles.breadcrumbNav}
              >
                <ol className={styles.breadcrumbList}>
                  <li>
                    <IntentLink
                      href="/"
                      data-slot="link"
                      className={styles.breadcrumbLink}
                    >
                      {facadeHomeLabel}
                    </IntentLink>
                  </li>
                  <li aria-hidden="true" className={styles.breadcrumbSep}>
                    /
                  </li>
                  <li aria-current="page" className={styles.breadcrumbCurrent}>
                    {headingText}
                  </li>
                </ol>
              </nav>
              <div className={styles.layout}>
                <div className={styles.mainStack}>
                  {/* Composer Card */}
                  <section
                    id="compose"
                    className={styles.card}
                    aria-labelledby="requests-heading"
                  >
                    <div className={styles.composerHeader}>
                      <h1 id="requests-heading" className={styles.heading}>
                        {headingText}
                      </h1>
                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                        ⚡ {tr('energyCostPill')}
                      </span>
                    </div>

                    {writesEnabled ? (
                      <>
                        <div
                          className={styles.segTabs}
                          role="tablist"
                          aria-label={tr('modeAriaLabel')}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={true}
                            data-testid="review-requests-mode-url"
                            className={`${styles.segTab} ${styles.segTabActive}`}
                          >
                            {tr('modeUrl')}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={false}
                            data-testid="review-requests-mode-existing"
                            className={styles.segTab}
                          >
                            {tr('modeExisting')}
                          </button>
                        </div>

                        <form data-testid="review-requests-composer-form">
                          <div>
                            <div className={styles.composerRow}>
                              <input
                                type="url"
                                defaultValue=""
                                data-testid="review-requests-url-input"
                                className={`${styles.input} ${styles.urlInput}`}
                                placeholder={tr('urlPlaceholder')}
                                aria-label={tr('urlPlaceholder')}
                              />
                              <button
                                type="button"
                                data-testid="review-requests-demo-url-btn"
                                className={`${styles.btn} ${styles.btnSm}`}
                              >
                                {tr('demoUrlBtn')}
                              </button>
                            </div>
                          </div>

                          <textarea
                            defaultValue=""
                            maxLength={1000}
                            data-testid="review-requests-question-input"
                            className={styles.textarea}
                            placeholder={tr('questionPlaceholder')}
                            aria-label={tr('questionPlaceholder')}
                          />

                          <div className={styles.composerFooter}>
                            <button
                              type="submit"
                              data-testid="review-requests-submit-btn"
                              className={`${styles.btn} ${styles.btnPrimary}`}
                            >
                              {tr('submitBtn')}
                            </button>
                          </div>
                        </form>
                      </>
                    ) : (
                      <div
                        className={styles.composerUnavailableNotice}
                        data-testid="review-requests-writes-unavailable"
                        role="note"
                      >
                        {tr('composerUnavailableNotice')}
                      </div>
                    )}
                  </section>

                  {/* Filter Bar */}
                  <div className={styles.filterBar}>
                    <div
                      className={styles.segTabs}
                      role="tablist"
                      aria-label={tr('sortAriaLabel')}
                    >
                      {(
                        [
                          ['hot', tr('sortHot')],
                          ['bounty', tr('sortBounty')],
                          ['newest', tr('sortNewest')],
                          ['answered', tr('sortAnswered')],
                        ] as const
                      ).map(([sortKey, label]) => {
                        const isSelected = requestsResult.sort === sortKey;
                        return (
                          <button
                            key={sortKey}
                            type="button"
                            role="tab"
                            aria-selected={isSelected}
                            data-testid={`review-requests-sort-${sortKey}`}
                            className={`${styles.segTab} ${isSelected ? styles.segTabActive : ''}`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                    <span className={styles.openCount}>
                      {tr('openCount', {
                        count: requestsResult.totalOpenCount,
                      })}
                    </span>
                  </div>

                  {facadeCategoryOptions.length > 0 && (
                    <div
                      className={styles.pillRow}
                      role="group"
                      aria-label={facadeCategoryFilterAria}
                      data-testid="review-requests-category-filters"
                    >
                      <button
                        type="button"
                        aria-pressed={true}
                        data-testid="review-requests-category-all"
                        className={`${styles.btn} ${styles.btnSm} ${styles.btnWatching}`}
                      >
                        {facadeAllCategoryText}
                      </button>
                      {facadeCategoryOptions.map((option) => (
                        <button
                          key={option.slug}
                          type="button"
                          aria-pressed={false}
                          data-testid={`review-requests-category-${option.slug}`}
                          className={`${styles.btn} ${styles.btnSm}`}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Request Feed */}
                  <div
                    className={styles.feed}
                    aria-busy={false}
                    data-testid="review-requests-feed"
                  >
                    {requestsResult.requests.length === 0 ? (
                      <div className={styles.emptyCard}>
                        <h2 className={styles.emptyTitle}>
                          {requestsResult.schemaReady
                            ? tr('emptyTitle')
                            : tr('emptyPendingTitle')}
                        </h2>
                        <p className={styles.emptyDesc}>
                          {requestsResult.schemaReady
                            ? tr('emptyDesc')
                            : tr('emptyPendingDesc')}
                        </p>
                      </div>
                    ) : (
                      requestsResult.requests.map((req, index) => {
                        const isAnswered = req.status === 'fulfilled';
                        const catLabel = resolveFacadeCategoryLabel(
                          req.category_slug,
                          categoryLabels
                        );
                        const dateLabel = formatFacadeRequestDate(
                          req.created_at,
                          resolvedLocale
                        );
                        const reviewHref = buildFacadeWriteReviewHref(req);
                        const containmentClass =
                          index < 4
                            ? '[@media_screen]:[contain:layout_style]'
                            : '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_180px]';

                        return (
                          <article
                            key={req.id}
                            data-testid={`review-request-card-${req.id}`}
                            className={`${styles.reqCard} ${isAnswered ? styles.reqCardAnswered : ''} ${containmentClass}`}
                          >
                            <div className={styles.reqCardHead}>
                              <div
                                className={styles.autoThumb}
                                aria-hidden="true"
                              >
                                {req.requested_title.charAt(0).toUpperCase()}
                              </div>
                              <div className={styles.reqCardBody}>
                                <div className={styles.pillRow}>
                                  {catLabel && (
                                    <span className={styles.pill}>
                                      {catLabel}
                                    </span>
                                  )}
                                  {req.source_url && (
                                    <span
                                      className={`${styles.pill} ${styles.pillInfo}`}
                                    >
                                      {tr('fromLinkPill')}
                                    </span>
                                  )}
                                  {!isAnswered && req.bounty_rate > 0 && (
                                    <span
                                      className={`${styles.pill} ${styles.pillWarn}`}
                                    >
                                      {req.bounty_rate} RATE
                                    </span>
                                  )}
                                  {isAnswered && (
                                    <span
                                      className={`${styles.pill} ${styles.pillGood}`}
                                    >
                                      ✓ {tr('answeredBadge')}
                                    </span>
                                  )}
                                </div>

                                <h2 className={styles.reqTitle}>
                                  {req.requested_title}
                                </h2>

                                {req.question_note && (
                                  <p className={styles.reqQuestion}>
                                    {req.question_note}
                                  </p>
                                )}

                                <div className={styles.reqMeta}>
                                  {req.requester ? (
                                    <IntentLink
                                      href={`/reviewers/${req.requester.slug}`}
                                      data-slot="link"
                                      className={styles.authorLink}
                                    >
                                      @{req.requester.slug}
                                    </IntentLink>
                                  ) : (
                                    <span>{tr('communityMember')}</span>
                                  )}
                                  {req.source_hostname && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>{req.source_hostname}</span>
                                    </>
                                  )}
                                  {dateLabel && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <time
                                        dateTime={req.created_at}
                                        className={styles.tabular}
                                      >
                                        {dateLabel}
                                      </time>
                                    </>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className={styles.reqCardFoot}>
                              {isAnswered ? (
                                <>
                                  {typeof req.fulfilled_rating_5 === 'number' &&
                                  Number.isFinite(req.fulfilled_rating_5) &&
                                  req.fulfilled_rating_5 > 0 ? (
                                    <StarRating
                                      variant="single"
                                      value={req.fulfilled_rating_5}
                                      count={1}
                                      size="sm"
                                    />
                                  ) : (
                                    <span
                                      className={`${styles.pill} ${styles.pillGood}`}
                                    >
                                      ✓ {tr('answeredBadge')}
                                    </span>
                                  )}
                                  <IntentLink
                                    href={reviewHref}
                                    data-slot="link"
                                    className={`${styles.btn} ${styles.btnGood} ${styles.btnSm}`}
                                  >
                                    {tr('viewReviewCta')}
                                  </IntentLink>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={!writesEnabled}
                                    aria-pressed={false}
                                    data-testid={`review-requests-watch-${req.id}`}
                                    className={`${styles.btn} ${styles.btnSm}`}
                                  >
                                    +1 ({req.watcher_count})
                                  </button>

                                  <div className={styles.reqActions}>
                                    <IntentLink
                                      href={reviewHref}
                                      data-slot="link"
                                      className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                                    >
                                      {req.bounty_rate > 0
                                        ? tr('writeReviewWithBountyCta', {
                                            bounty: req.bounty_rate,
                                          })
                                        : tr('writeReviewCta')}
                                    </IntentLink>
                                  </div>
                                </>
                              )}
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Sticky Right Sidebar */}
                <aside
                  className={styles.sidebar}
                  aria-label={tr('sidebarAriaLabel')}
                >
                  <section className={styles.card}>
                    <h2 className={styles.sbTitle}>
                      <span>{tr('accountTitle')}</span>
                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                        ⚡ {tr('energyBadge')}
                      </span>
                    </h2>
                    <div className={styles.energyHeader}>
                      <span>⚡ Energy</span>
                      <strong className={styles.tabular}>20 / 20 ⚡</strong>
                    </div>
                    <div className={styles.progTrack} aria-hidden="true">
                      <div
                        className={styles.progFill}
                        style={{ width: '100%' }}
                      />
                    </div>
                    <div className={`${styles.sbRow} ${styles.sbRowFirst}`}>
                      <span className={styles.sbLabel}>
                        {tr('requestCostLabel')}
                      </span>
                      <strong className={styles.sbValue}>2 ⚡</strong>
                    </div>
                    <div className={styles.sbRow}>
                      <span className={styles.sbLabel}>
                        {tr('bountyRewardLabel')}
                      </span>
                      <strong
                        className={`${styles.sbValue} ${styles.sbValueGood}`}
                      >
                        RATE + XP
                      </strong>
                    </div>
                    <IntentLink
                      href="/rewards"
                      data-slot="link"
                      className={`${styles.btn} ${styles.btnSm} ${styles.btnFull}`}
                    >
                      {tr('rewardsLinkCta')}
                    </IntentLink>
                  </section>

                  <section className={styles.card}>
                    <h2 className={styles.sbTitle}>
                      <span>{tr('topRespondentsTitle')}</span>
                    </h2>
                    {requestsResult.topRespondents.length === 0 ? (
                      <p className={styles.emptyDesc}>
                        {tr('topRespondentsEmpty')}
                      </p>
                    ) : (
                      requestsResult.topRespondents.map((person, index) => (
                        <div
                          key={person.id}
                          className={`${styles.sbRow} ${index === 0 ? styles.sbRowFirst : ''}`}
                        >
                          <div>
                            <IntentLink
                              href={`/reviewers/${person.slug}`}
                              data-slot="link"
                              className={styles.respondentName}
                            >
                              {person.display_name}
                            </IntentLink>
                            <div className={styles.respondentSub}>
                              Lv.{person.level} · {person.rank_tier}
                            </div>
                          </div>
                          <span className={`${styles.pill} ${styles.pillGood}`}>
                            Lv.{person.level}
                          </span>
                        </div>
                      ))
                    )}
                  </section>
                </aside>
              </div>
            </div>
          </div>
        </LazyReviewRequestsClient>
      </PageShell>
    </ClientMessages>
  );
}
