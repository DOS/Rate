'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  formatRateAmount,
  resolveRewardsIntlLocale,
  type QuestFrequency,
  type RewardLedgerEntryType,
  type RewardQuestItem,
  type RewardRankTier,
  type RewardsHubSummary,
} from '@/lib/rewards-hub-shared';
import styles from './RewardsHub.module.css';

interface RewardsHubClientProps {
  readonly initialSummary: RewardsHubSummary;
  readonly locale: string;
  readonly homeLabel?: string;
}

const HOME_LABEL_BY_LOCALE = {
  vi: 'Trang chủ',
  en: 'Home',
} as const;

const BREADCRUMB_ARIA_BY_LOCALE = {
  vi: 'Đường dẫn',
  en: 'Breadcrumb',
} as const;

const QUEST_CODE_I18N_KEY: Readonly<Record<string, string>> = {
  weekly_verified_review: 'weekly_verified_review',
  weekly_extension_checks: 'extension_price_obs_10',
  extension_price_obs_10: 'extension_price_obs_10',
  daily_helpful_votes: 'daily_helpful_votes_5',
  daily_helpful_votes_5: 'daily_helpful_votes_5',
  milestone_answer_request: 'milestone_answer_request_1',
  milestone_answer_request_1: 'milestone_answer_request_1',
};

const TIER_ICONS: Readonly<Record<RewardRankTier, string>> = {
  bronze: '🥉',
  silver: '🥈',
  gold: '🥇',
  platinum: '💠',
  diamond: '💎',
};

function formatWeight(value: number, locale: string): string {
  return `${formatRateAmount(value, locale, { decimals: 1 })}x`;
}

function formatLedgerTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(resolveRewardsIntlLocale(locale), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function questFrequencyPillClass(frequency: QuestFrequency): string {
  switch (frequency) {
    case 'weekly':
      return `${styles.pill} ${styles.pillGood}`;
    case 'extension':
      return `${styles.pill} ${styles.pillSky}`;
    case 'milestone':
      return `${styles.pill} ${styles.pillWarn}`;
    default:
      return styles.pill ?? '';
  }
}

function questProgressFillClass(frequency: QuestFrequency): string {
  if (frequency === 'extension') {
    return `${styles.progFill} ${styles.progFillExtension}`;
  }
  if (frequency === 'daily') {
    return `${styles.progFill} ${styles.progFillDaily}`;
  }
  return styles.progFill ?? '';
}

function ledgerTypePillClass(entryType: RewardLedgerEntryType): string {
  switch (entryType) {
    case 'super_upvote':
    case 'spam_bounty':
    case 'quest':
      return `${styles.pill} ${styles.pillGood}`;
    case 'weekly_pool':
      return `${styles.pill} ${styles.pillSky}`;
    case 'bounty':
    case 'spend':
      return `${styles.pill} ${styles.pillWarn}`;
    default:
      return styles.pill ?? '';
  }
}

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function mergeRewardsHubSummaryUpdate(
  prev: RewardsHubSummary,
  next: RewardsHubSummary
): RewardsHubSummary {
  const isDegraded =
    next.degraded === true ||
    next.epochDegraded === true ||
    next.questsDegraded === true;
  const safeAccount = isNonArrayObject(next.account)
    ? next.account
    : next.account === null && !isDegraded
      ? null
      : prev.account;
  const safeEpoch = isNonArrayObject(next.epoch) ? next.epoch : prev.epoch;
  const safeQuests = Array.isArray(next.quests) ? next.quests : prev.quests;
  const safeLedger = Array.isArray(next.ledger) ? next.ledger : prev.ledger;
  const safeRankPerks = Array.isArray(next.rankPerks)
    ? next.rankPerks
    : prev.rankPerks;
  const safeSpendUtilities = Array.isArray(next.spendUtilities)
    ? next.spendUtilities
    : prev.spendUtilities;

  if (!isDegraded) {
    return {
      ...next,
      liveSchema: Boolean(next.liveSchema),
      authenticated: Boolean(next.authenticated),
      account: safeAccount,
      epoch: safeEpoch,
      quests: safeQuests,
      ledger: safeLedger,
      rankPerks: safeRankPerks,
      spendUtilities: safeSpendUtilities,
    };
  }
  if (!next.authenticated) {
    return prev;
  }
  const hasUsableEpoch =
    next.epochDegraded === false && isNonArrayObject(next.epoch);
  const hasUsableQuests =
    next.questsDegraded === false &&
    Array.isArray(next.quests) &&
    next.quests.length > 0;
  const hasUsableLedger = Array.isArray(next.ledger) && next.ledger.length > 0;
  return {
    ...prev,
    liveSchema: prev.liveSchema || Boolean(next.liveSchema),
    authenticated: true,
    account: isNonArrayObject(next.account) ? next.account : prev.account,
    epoch: hasUsableEpoch ? next.epoch : prev.epoch,
    quests: hasUsableQuests ? next.quests : prev.quests,
    ledger: hasUsableLedger ? next.ledger : prev.ledger,
  };
}

export default function RewardsHubClient({
  initialSummary,
  locale,
  homeLabel,
}: RewardsHubClientProps) {
  const t = useTranslations('rewards');
  const tNav = useTranslations('rate.nav');
  const [summary, setSummary] = useState<RewardsHubSummary>(initialSummary);
  const resolvedLang = locale === 'en' ? 'en' : 'vi';

  let resolvedHomeLabel: string = HOME_LABEL_BY_LOCALE[resolvedLang];
  if (homeLabel && homeLabel.trim().length > 0) {
    resolvedHomeLabel = homeLabel.trim();
  } else if (typeof tNav.has !== 'function' || tNav.has('home')) {
    try {
      const label = tNav('home');
      if (label && label !== 'home' && !label.startsWith('rate.nav.')) {
        resolvedHomeLabel = label.trim();
      }
    } catch {
      // Keep localized fallback.
    }
  }
  const breadcrumbAriaLabel = BREADCRUMB_ARIA_BY_LOCALE[resolvedLang];

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/v1/rate/rewards/summary', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (
          data &&
          typeof data === 'object' &&
          (data as { ok?: unknown }).ok === true
        ) {
          const next = data as RewardsHubSummary;
          setSummary((prev) => mergeRewardsHubSummaryUpdate(prev, next));
        }
      })
      .catch(() => {
        // Keep initial SSR summary on network or abort errors.
      });
    return () => controller.abort();
  }, []);

  const account = summary.account;
  const activeTier: RewardRankTier | null = account ? account.rankTier : null;

  const renderQuestTitle = (quest: RewardQuestItem): string => {
    const i18nKey = QUEST_CODE_I18N_KEY[quest.code];
    if (i18nKey) {
      return t(`quests.items.${i18nKey}` as never);
    }
    return quest.title;
  };

  return (
    <div className={styles.rewardsHub}>
      <nav
        aria-label={breadcrumbAriaLabel}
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
              {resolvedHomeLabel}
            </IntentLink>
          </li>
          <li aria-hidden="true" className={styles.breadcrumbSep}>
            /
          </li>
          <li aria-current="page" className={styles.breadcrumbCurrent}>
            {t('title')}
          </li>
        </ol>
      </nav>

      <div className={styles.headerRow}>
        <div className={styles.headerTitles}>
          <h1 className={styles.pageTitle}>{t('title')}</h1>
          <p className={styles.pageSubtitle} data-speakable="rewards-subtitle">
            {t('subtitle')}
          </p>
        </div>
        <div className={styles.headerActions}>
          <IntentLink href="/requests" data-slot="link" className={styles.btn}>
            {t('actions.openRequests')}
          </IntentLink>
          {!summary.authenticated ? (
            <IntentLink
              href="/login"
              data-slot="link"
              className={`${styles.btn} ${styles.btnPrimary}`}
            >
              {t('actions.signIn')}
            </IntentLink>
          ) : null}
        </div>
      </div>

      {/* 4-Card Top HUD */}
      <section className={styles.hudGrid} aria-label={t('hud.ariaLabel')}>
        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.rankLabel')}</div>
          <div className={styles.hudValue}>
            {account
              ? `${TIER_ICONS[account.rankTier]} ${t(`tiers.${account.rankTier}` as never)} · Lv.${account.level}`
              : `${TIER_ICONS.bronze} ${t('tiers.bronze')}`}
          </div>
          <div className={account ? styles.hudMetaGood : styles.hudMeta}>
            {account
              ? `${formatRateAmount(account.trustXp, locale)} / ${formatRateAmount(account.nextLevelXp, locale)} XP`
              : t('hud.signInToTrackXp')}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.energyLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueWarn}`}>
            {account
              ? `${account.energyCurrent} / ${account.energyMax} ⚡`
              : `${summary.rankPerks[0]?.dailyEnergy ?? 10} ⚡`}
          </div>
          <div className={styles.hudMeta}>{t('hud.energyReset')}</div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{t('hud.balanceLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueGood}`}>
            {account
              ? `${formatRateAmount(account.rateTotal, locale)} RATE`
              : '0 RATE'}
          </div>
          <div className={styles.hudMeta}>
            {t('hud.balanceBreakdown', {
              available: formatRateAmount(account?.rateAvailable ?? 0, locale),
              locked: formatRateAmount(account?.rateLocked ?? 0, locale),
            })}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>
            {t('hud.epochLabel', { epoch: summary.epoch.epochNumber })}
          </div>
          <div className={styles.hudValue}>
            {`${formatRateAmount(summary.epoch.poolRate, locale)} RATE`}
          </div>
          <div className={styles.hudMeta}>{t('hud.epochMeta')}</div>
        </div>
      </section>

      <div className={styles.layoutGrid}>
        <div className={styles.mainStack}>
          {/* Quests Card */}
          <section
            className={styles.card}
            aria-labelledby="rewards-quests-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-quests-heading" className={styles.cardTitle}>
                {t('quests.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillSky}`}>
                {t('quests.extensionBadge')}
              </span>
            </div>

            <div className={styles.questList}>
              {summary.quests.map((quest) => {
                const pct =
                  quest.target > 0
                    ? Math.min(
                        100,
                        Math.round((quest.progress / quest.target) * 100)
                      )
                    : 0;
                const isDone =
                  quest.progress >= quest.target && quest.target > 0;
                const counterText = `${quest.progress} / ${quest.target}`;
                return (
                  <div key={quest.id} className={styles.questItem}>
                    <div className={styles.questTop}>
                      <div className={styles.questMeta}>
                        <span
                          className={questFrequencyPillClass(quest.frequency)}
                        >
                          {t(`quests.frequency.${quest.frequency}` as never)}
                        </span>
                        <strong className={styles.questTitle}>
                          {renderQuestTitle(quest)}
                        </strong>
                        <span
                          className={
                            isDone
                              ? `${styles.questCounter} ${styles.questCounterDone}`
                              : styles.questCounter
                          }
                        >
                          {counterText}
                        </span>
                      </div>
                      <span
                        className={
                          isDone
                            ? `${styles.pill} ${styles.pillGood}`
                            : styles.pill
                        }
                      >
                        {quest.status === 'claimed'
                          ? `✓ +${quest.xpReward} XP`
                          : `+${quest.xpReward} XP`}
                      </span>
                    </div>
                    <div
                      className={styles.progTrack}
                      role="progressbar"
                      aria-valuenow={quest.progress}
                      aria-valuemin={0}
                      aria-valuemax={quest.target}
                      aria-label={renderQuestTitle(quest)}
                    >
                      <div
                        className={questProgressFillClass(quest.frequency)}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 3 Compact Verified Purchase Tiles */}
          <section
            className={styles.card}
            aria-labelledby="rewards-verify-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-verify-heading" className={styles.cardTitle}>
                {t('verify.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillGood}`}>
                {`${formatWeight(2.5, locale)} - ${formatWeight(3.0, locale)}`}
              </span>
            </div>
            <div className={styles.verifyGrid}>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.extensionTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {t('verify.extensionDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.receiptTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {t('verify.receiptDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {t('verify.emailTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>{t('verify.emailDesc')}</p>
              </div>
            </div>
          </section>

          {/* Immutable RATE Ledger */}
          <section
            className={styles.card}
            aria-labelledby="rewards-ledger-heading"
          >
            <div className={styles.cardHeader}>
              <h2 id="rewards-ledger-heading" className={styles.cardTitle}>
                {t('ledger.heading')}
              </h2>
              <span className={styles.pill}>{t('ledger.immutableBadge')}</span>
            </div>

            {summary.authenticated && summary.ledger.length > 0 ? (
              <TableContainer
                aria-labelledby="rewards-ledger-heading"
                className={styles.ledgerWrap}
              >
                <Table className={styles.ledgerTable}>
                  <TableCaption className="sr-only">
                    {t('ledger.heading')}
                  </TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('ledger.colTime')}</TableHead>
                      <TableHead scope="col">
                        {t('ledger.colActivity')}
                      </TableHead>
                      <TableHead scope="col">{t('ledger.colType')}</TableHead>
                      <TableHead scope="col" className={styles.ledgerDeltaCell}>
                        {t('ledger.colDelta')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {summary.ledger.map((entry) => (
                      <TableRow key={entry.id}>
                        <TableCell className={styles.ledgerTime}>
                          {formatLedgerTime(entry.createdAt, locale)}
                        </TableCell>
                        <TableCell>{entry.description}</TableCell>
                        <TableCell>
                          <span
                            className={ledgerTypePillClass(entry.entryType)}
                          >
                            {t(`ledger.types.${entry.entryType}` as never)}
                          </span>
                        </TableCell>
                        <TableCell
                          className={`${styles.ledgerDeltaCell} ${
                            entry.deltaRate >= 0
                              ? styles.deltaPos
                              : styles.deltaNeg
                          }`}
                        >
                          {formatRateAmount(entry.deltaRate, locale, {
                            signed: true,
                            decimals: 2,
                          })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            ) : summary.authenticated ? (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {t('ledger.emptyAuthed')}
                </p>
                <IntentLink
                  href="/requests"
                  data-slot="link"
                  className={styles.btn}
                >
                  {t('actions.answerRequests')}
                </IntentLink>
              </div>
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {t('ledger.signInPrompt')}
                </p>
                <IntentLink
                  href="/login"
                  data-slot="link"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  {t('actions.signIn')}
                </IntentLink>
              </div>
            )}
          </section>
        </div>

        {/* Sticky Right Sidebar */}
        <aside className={styles.sidebar} aria-label={t('sidebar.ariaLabel')}>
          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('spend.heading')}</span>
            </h2>
            {summary.spendUtilities.map((item) => (
              <div key={item.id} className={styles.sbRow}>
                <span>{t(`spend.items.${item.id}` as never)}</span>
                <strong className={styles.sbValue}>
                  {`${formatRateAmount(item.costRate, locale)} RATE`}
                </strong>
              </div>
            ))}
          </div>

          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('ranks.heading')}</span>
            </h2>
            {summary.rankPerks.map((perk) => {
              const isCurrent = activeTier === perk.tier;
              const perkLabel = `${perk.dailyEnergy}⚡ · ${formatWeight(perk.standardWeight, locale)} / ${formatWeight(perk.verifiedWeight, locale)}`;
              return (
                <div key={perk.tier} className={styles.sbRow}>
                  <span className={isCurrent ? styles.sbTierActive : undefined}>
                    {`${TIER_ICONS[perk.tier]} ${t(`tiers.${perk.tier}` as never)}`}
                  </span>
                  <span
                    className={
                      isCurrent ? styles.sbPerkActive : styles.sbPerkMeta
                    }
                  >
                    {perkLabel}
                  </span>
                </div>
              );
            })}
          </div>

          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{t('requestsShortcut.heading')}</span>
            </h2>
            <p className={styles.emptyStateText}>
              {t('requestsShortcut.desc')}
            </p>
            <div style={{ marginTop: 10 }}>
              <IntentLink
                href="/requests"
                data-slot="link"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('requestsShortcut.cta')}
              </IntentLink>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
