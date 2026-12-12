'use client';

import { useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Link } from '@/lib/navigation';
import StarRating from '@/components/elementary/StarRating';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import type {
  ExpertClaimMethod,
  PublicReviewerProfile,
  ReviewerRankTier,
} from '@/lib/reviewer-profiles-shared';
import styles from './ReviewerProfile.module.css';

export interface ReviewerProfileClientProps {
  readonly profile: PublicReviewerProfile;
  readonly claimEnabled?: boolean;
}

const RANK_ICON: Readonly<Record<ReviewerRankTier, string>> = {
  bronze: '🥉',
  silver: '🥈',
  gold: '🥇',
  platinum: '💠',
  diamond: '💎',
};

function initialsFromName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return 'R';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

export default function ReviewerProfileClient({
  profile,
  claimEnabled = false,
}: ReviewerProfileClientProps) {
  const t = useTranslations('reviewers');
  const locale = useLocale();
  const isExpert = profile.profileKind !== 'rate_member';
  const isVerifiedExpert = profile.profileKind === 'verified_expert';

  const [helpfulState, setHelpfulState] = useState<Record<string, boolean>>({});
  const [superDelta, setSuperDelta] = useState<Record<string, number>>({});

  const [claimMethod, setClaimMethod] =
    useState<ExpertClaimMethod>('email_domain');
  const [contactEmail, setContactEmail] = useState('');
  const [domainInput, setDomainInput] = useState(
    profile.expertSource?.domain ?? ''
  );
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimFeedback, setClaimFeedback] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  const initials = initialsFromName(profile.displayName);
  const rankIcon = RANK_ICON[profile.rankTier];
  const rankLabel = t(`rank.${profile.rankTier}`);
  const nextTierLabel = profile.rankProgress.nextTier
    ? t(`rank.${profile.rankProgress.nextTier}`)
    : null;

  const formatWeight = (value: number) => `${formatDecimal(value, locale, 1)}x`;
  const formatLabWeight = (value: number) =>
    `${formatDecimal(value, locale, 2)}x`;

  const toggleHelpful = (reviewId: string) => {
    setHelpfulState((prev) => ({ ...prev, [reviewId]: !prev[reviewId] }));
  };

  const triggerSuperUpvote = (reviewId: string) => {
    setSuperDelta((prev) => ({
      ...prev,
      [reviewId]: (prev[reviewId] ?? 0) + 1,
    }));
  };

  const handleClaimSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (claimSubmitting) return;

    setClaimSubmitting(true);
    setClaimFeedback(null);

    try {
      const payload =
        claimMethod === 'email_domain'
          ? { method: 'email_domain', contactEmail: contactEmail.trim() }
          : { method: 'dns_txt', domain: domainInput.trim() };

      const response = await fetch(
        `/api/v1/rate/reviewers/${encodeURIComponent(profile.slug)}/claim`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          redirect: 'error',
        }
      );

      const data = (await response.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly error?: string;
        readonly claim?: {
          readonly verificationTarget?: string;
          readonly txtRecordHint?: string;
        };
      } | null;

      if (response.ok && data?.ok) {
        const target = data.claim?.verificationTarget ?? '';
        const txtHint = data.claim?.txtRecordHint;
        setClaimFeedback({
          ok: true,
          text: txtHint
            ? t('claimSuccessDns', { target, txtRecord: txtHint })
            : t('claimSuccessEmail', { target }),
        });
      } else if (response.status === 401 || response.status === 403) {
        setClaimFeedback({
          ok: false,
          text: t('claimAuthRequired'),
        });
      } else if (response.status === 429) {
        setClaimFeedback({
          ok: false,
          text: t('claimRateLimited'),
        });
      } else if (response.status === 503) {
        setClaimFeedback({
          ok: false,
          text: t('claimUnavailable'),
        });
      } else {
        setClaimFeedback({
          ok: false,
          text: data?.error || t('claimErrorGeneric'),
        });
      }
    } catch {
      setClaimFeedback({
        ok: false,
        text: t('claimErrorGeneric'),
      });
    } finally {
      setClaimSubmitting(false);
    }
  };

  if (isExpert) {
    const source = profile.expertSource;
    const domain = source?.domain ?? `${profile.slug}.com`;
    const citationCount =
      source?.citationCount ?? profile.recentExpertScores.length;
    const labMultiplier = source?.labWeightMultiplier ?? 1.2;
    const categoryCount = source?.categoryCount ?? 1;
    const sourceKindKey = source?.sourceKind ?? 'lab_benchmark';

    return (
      <div className={styles.root} data-testid="reviewer-profile-expert">
        <div className={styles.layout}>
          <div className={styles.main}>
            <section className={styles.card}>
              <div className={styles.heroRow}>
                <div className={`${styles.avatar} ${styles.avatarExpert}`}>
                  {profile.avatarUrl ? (
                    <img
                      src={profile.avatarUrl}
                      alt={profile.displayName}
                      className={styles.avatarImg}
                    />
                  ) : (
                    initials
                  )}
                </div>

                <div className={styles.heroBody}>
                  <div className={styles.badgeRow}>
                    <span className={`${styles.pill} ${styles.pillExpert}`}>
                      {t(`sourceKind.${sourceKindKey}`)}
                    </span>
                    <span
                      className={`${styles.pill} ${
                        isVerifiedExpert ? styles.pillGood : ''
                      }`}
                      data-testid="expert-claim-status"
                    >
                      {isVerifiedExpert
                        ? t('expertStatusVerified')
                        : t('expertStatusUnclaimed')}
                    </span>
                  </div>
                  <h1 className={styles.displayName}>{profile.displayName}</h1>
                  {profile.bio ? (
                    <p className={styles.bio}>{profile.bio}</p>
                  ) : (
                    <p className={styles.bio}>
                      {t('expertDefaultBio', { domain })}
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
              <h2 className={styles.sectionTitle}>{t('recentReviewsTitle')}</h2>
              {profile.recentExpertScores.length === 0 ? (
                <p className={styles.emptyText}>{t('emptyExpertScores')}</p>
              ) : (
                profile.recentExpertScores.map((item) => (
                  <div key={item.id} className={styles.expertScoreRow}>
                    <div>
                      {item.targetHref ? (
                        <Link
                          href={item.targetHref}
                          className={styles.reviewTitle}
                        >
                          {item.targetTitle}
                        </Link>
                      ) : (
                        <strong className={styles.reviewTitle}>
                          {item.targetTitle}
                        </strong>
                      )}
                      <div>
                        {item.sourceUrl ? (
                          <a
                            href={item.sourceUrl}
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
                    <ExpertStarRating
                      score10={item.score10}
                      variant="single"
                      compactLabel
                      size="sm"
                    />
                  </div>
                ))
              )}
            </section>
          </div>

          <aside className={styles.sidebar}>
            {isVerifiedExpert ? (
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
                  <Link
                    href="/requests"
                    className={`${styles.btn} ${styles.btnFull}`}
                  >
                    {t('linkRequests')}
                  </Link>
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
                  <form
                    className={styles.claimForm}
                    onSubmit={handleClaimSubmit}
                    noValidate
                  >
                    <div
                      className={styles.segTabs}
                      role="tablist"
                      aria-label={t('claimMethodAria')}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={claimMethod === 'email_domain'}
                        className={`${styles.segTab} ${
                          claimMethod === 'email_domain'
                            ? styles.segTabActive
                            : ''
                        }`}
                        onClick={() => setClaimMethod('email_domain')}
                      >
                        {t('claimMethodEmail')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={claimMethod === 'dns_txt'}
                        className={`${styles.segTab} ${
                          claimMethod === 'dns_txt' ? styles.segTabActive : ''
                        }`}
                        onClick={() => setClaimMethod('dns_txt')}
                      >
                        {t('claimMethodDns')}
                      </button>
                    </div>

                    {claimMethod === 'email_domain' ? (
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
                          value={contactEmail}
                          onChange={(e) => setContactEmail(e.target.value)}
                          placeholder={`editor@${domain}`}
                          autoComplete="email"
                          required
                        />
                      </div>
                    ) : (
                      <div>
                        <label
                          htmlFor="expert-claim-domain"
                          className={styles.fieldLabel}
                        >
                          {t('claimDomainLabel')}
                        </label>
                        <input
                          id="expert-claim-domain"
                          type="text"
                          className={styles.input}
                          value={domainInput}
                          onChange={(e) => setDomainInput(e.target.value)}
                          placeholder={domain}
                          required
                        />
                        <div className={styles.statLbl}>
                          {t('claimDnsHint')}{' '}
                          <code className={styles.codeInline}>
                            rate-expert-verify={profile.slug}
                          </code>
                        </div>
                      </div>
                    )}

                    <button
                      type="submit"
                      className={`${styles.btn} ${styles.btnPrimary} ${styles.btnFull}`}
                      disabled={claimSubmitting}
                    >
                      {claimSubmitting
                        ? t('claimSubmitting')
                        : t('claimSubmitBtn')}
                    </button>

                    {claimFeedback ? (
                      <div
                        role="status"
                        className={`${styles.claimFeedback} ${
                          claimFeedback.ok
                            ? styles.claimFeedbackOk
                            : styles.claimFeedbackErr
                        }`}
                      >
                        {claimFeedback.text}
                      </div>
                    ) : null}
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

  const unlockedCount = profile.achievements.filter((a) => a.unlocked).length;
  const totalAchievements = profile.achievements.length;
  const showVneidSoon = profile.identityLevel < 3;

  return (
    <div className={styles.root} data-testid="reviewer-profile-member">
      <div className={styles.layout}>
        <div className={styles.main}>
          <section className={styles.card}>
            <div className={styles.heroRow}>
              <div className={styles.avatar}>
                {profile.avatarUrl ? (
                  <img
                    src={profile.avatarUrl}
                    alt={profile.displayName}
                    className={styles.avatarImg}
                  />
                ) : (
                  initials
                )}
              </div>

              <div className={styles.heroBody}>
                <div className={styles.badgeRow}>
                  <span className={`${styles.pill} ${styles.pillWarn}`}>
                    {rankIcon} {rankLabel} · Lv.{profile.level}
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
                {profile.bio ? (
                  <p className={styles.bio}>{profile.bio}</p>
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
            <h2 className={styles.sectionTitle}>{t('recentReviewsTitle')}</h2>
            {profile.recentReviews.length === 0 ? (
              <p className={styles.emptyText}>{t('emptyMemberReviews')}</p>
            ) : (
              profile.recentReviews.map((review) => {
                const isHelpful = Boolean(helpfulState[review.id]);
                const helpfulTotal = review.helpfulCount + (isHelpful ? 1 : 0);
                const extraSupers = superDelta[review.id] ?? 0;
                const superTotal = review.superUpvoteCount + extraSupers;

                return (
                  <article key={review.id} className={styles.reviewItem}>
                    <div className={styles.reviewHead}>
                      <div className={styles.reviewMetaRow}>
                        {review.targetHref ? (
                          <Link
                            href={review.targetHref}
                            className={styles.reviewTitle}
                          >
                            {review.targetTitle}
                          </Link>
                        ) : (
                          <strong className={styles.reviewTitle}>
                            {review.targetTitle}
                          </strong>
                        )}
                        {review.verifiedPurchase ? (
                          <span className={`${styles.pill} ${styles.pillGood}`}>
                            {review.verifiedLabel ?? t('verifiedPurchasePill')}
                          </span>
                        ) : null}
                        <span className={`${styles.pill} ${styles.pillWarn}`}>
                          {formatWeight(review.weightMultiplier)}
                        </span>
                      </div>
                      <StarRating value={review.rating5} size="sm" />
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
                          className={`${styles.btn} ${
                            isHelpful ? styles.btnGood : ''
                          }`}
                          onClick={() => toggleHelpful(review.id)}
                        >
                          {t('helpfulBtn', {
                            count: formatNumber(helpfulTotal, locale),
                          })}
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnGood}`}
                          title={t('superUpvoteTooltip')}
                          onClick={() => triggerSuperUpvote(review.id)}
                        >
                          {t('superUpvoteBtn', {
                            count: formatNumber(superTotal, locale),
                          })}
                        </button>
                      </div>
                      {extraSupers > 0 ? (
                        <span className={styles.actionHint}>
                          {t('superUpvoteHint')}
                        </span>
                      ) : null}
                    </div>
                  </article>
                );
              })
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
              <Link
                href="/rewards"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('linkRewards')}
              </Link>
              <Link
                href="/requests"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('linkRequests')}
              </Link>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
