import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import { getRewardsHubSummary } from '@/server/rate/rewards-hub';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  formatRateAmount,
  resolveRewardsIntlLocale,
  type QuestFrequency,
  type RewardLedgerEntryType,
  type RewardQuestItem,
  type RewardRankTier,
} from '@/lib/rewards-hub-shared';
import {
  MAX_TITLE_LENGTH,
  SITE_URL,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildRobotsMetadata,
  defaultTwitterCard,
  fitDescription,
  fitTitle,
  pageOpenGraph,
  staticPageJsonLd,
} from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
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
import JsonLd from '@/components/seo/JsonLd';
import ClientMessages from '@/components/providers/ClientMessages';
import LazyRewardsHubClient from '@/components/rewards/LazyRewardsHubClient';
import styles from '@/components/rewards/RewardsHub.module.css';
import PageShell from '../components/page-shell';

export const revalidate = 300;

const REWARDS_PATH = '/rewards';
const REWARDS_CANONICAL_URL = `${SITE_URL}${REWARDS_PATH}`;

const HOME_FALLBACK_BY_LOCALE: Readonly<Record<SupportedRateLocale, string>> = {
  vi: 'Trang chủ',
  en: 'Home',
};

const BREADCRUMB_ARIA_BY_LOCALE: Readonly<Record<SupportedRateLocale, string>> =
  {
    vi: 'Đường dẫn',
    en: 'Breadcrumb',
  };

const REWARDS_TITLE_FALLBACK_BY_LOCALE: Readonly<
  Record<SupportedRateLocale, string>
> = {
  vi: 'Nhiệm vụ & RATE',
  en: 'Quests & RATE',
};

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

function formatFacadeWeight(value: number, locale: string): string {
  return `${formatRateAmount(value, locale, { decimals: 1 })}x`;
}

function formatFacadeLedgerTime(iso: string, locale: string): string {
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

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'rewards' });
  const title = fitTitle([t('metaTitle'), t('title')], MAX_TITLE_LENGTH, lang);
  const description = fitDescription(t('metaDescription'), lang);
  const alternates = buildHreflangAlternates(REWARDS_PATH);
  const openGraph = {
    ...pageOpenGraph(lang, alternates.canonical),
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

export default async function RewardsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  setRequestLocale(lang);

  const [t, tNav, initialSummary, populatedCategorySlugs] = await Promise.all([
    getTranslations({ locale: lang, namespace: 'rewards' }).catch(() => null),
    getTranslations({ locale: lang, namespace: 'rate.nav' }).catch(() => null),
    getRewardsHubSummary(),
    getCachedPopulatedCategorySlugs().catch((err) => {
      if (
        !isMissingSchemaTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError(
          'rewards hub populated categories',
          err
        );
      }
      return [] as string[];
    }),
  ]);

  // Throw on transient DB degradation so Next.js ISR keeps the last-known-good
  // render instead of caching placeholder defaults for 5 minutes. Pre-rollout
  // missing-relation environments report degraded: false and render normally.
  if (initialSummary.degraded === true) {
    throw new RateDataUnavailableError(
      'Rewards hub summary unavailable during ISR render',
      null
    );
  }

  const tr = (
    key: string,
    values?: Record<string, string | number>
  ): string => {
    if (!t) return '';
    try {
      const translate = t as unknown as (
        k: string,
        v?: Record<string, string | number>
      ) => string;
      return values ? translate(key, values) : translate(key);
    } catch {
      return '';
    }
  };

  let homeLabel = HOME_FALLBACK_BY_LOCALE[lang];
  if (tNav) {
    try {
      const value = tNav('home');
      if (value.trim()) homeLabel = value.trim();
    } catch {
      // Keep localized fallback.
    }
  }

  let rewardsTitle = REWARDS_TITLE_FALLBACK_BY_LOCALE[lang];
  if (t) {
    try {
      const value = t('title');
      if (value.trim()) rewardsTitle = value.trim();
    } catch {
      // Keep localized fallback.
    }
  }

  let rawMetaTitle = rewardsTitle;
  let rawMetaDescription = '';
  if (t) {
    try {
      const value = t('metaTitle');
      if (value.trim()) rawMetaTitle = value.trim();
    } catch {
      // Keep localized title fallback.
    }
    try {
      const value = t('metaDescription');
      if (value.trim()) rawMetaDescription = value.trim();
    } catch {
      // Keep empty description fallback.
    }
  }

  const pageTitle = fitTitle(
    [rawMetaTitle, rewardsTitle],
    MAX_TITLE_LENGTH,
    lang
  );
  const pageDescription = fitDescription(rawMetaDescription, lang);
  const breadcrumbAriaLabel = BREADCRUMB_ARIA_BY_LOCALE[lang];

  const breadcrumbNode = buildBreadcrumbListNode(
    [
      { name: homeLabel, item: SITE_URL },
      { name: rewardsTitle, item: REWARDS_CANONICAL_URL },
    ],
    REWARDS_CANONICAL_URL
  );
  const { '@context': _pageContext, ...webPageNode } = staticPageJsonLd({
    type: 'WebPage',
    path: REWARDS_PATH,
    name: pageTitle,
    description: pageDescription,
    locale: lang,
    dateModified: STATIC_PAGE_LAST_MODIFIED['/rewards'],
    speakableSelectors: ['h1', '[data-speakable="rewards-subtitle"]'],
    ...(breadcrumbNode?.['@id'] ? { breadcrumbId: breadcrumbNode['@id'] } : {}),
  });

  const structuredData = {
    '@context': 'https://schema.org',
    '@graph': [...(breadcrumbNode ? [breadcrumbNode] : []), webPageNode],
  };

  const account = initialSummary.account;
  const activeTier: RewardRankTier | null = account ? account.rankTier : null;

  const renderFacadeQuestTitle = (quest: RewardQuestItem): string => {
    const i18nKey = QUEST_CODE_I18N_KEY[quest.code];
    if (i18nKey) {
      const translated = tr(`quests.items.${i18nKey}`);
      if (translated) return translated;
    }
    return quest.title;
  };

  const ssrFacade = (
    <div className={styles.rewardsHub}>
      <nav
        aria-label={breadcrumbAriaLabel}
        data-testid="breadcrumb"
        className={styles.breadcrumbNav}
      >
        <ol className={styles.breadcrumbList}>
          <li>
            <a href="/" data-slot="link" className={styles.breadcrumbLink}>
              {homeLabel}
            </a>
          </li>
          <li aria-hidden="true" className={styles.breadcrumbSep}>
            /
          </li>
          <li aria-current="page" className={styles.breadcrumbCurrent}>
            {rewardsTitle}
          </li>
        </ol>
      </nav>

      <div className={styles.headerRow}>
        <div className={styles.headerTitles}>
          <h1 className={styles.pageTitle}>{rewardsTitle}</h1>
          <p className={styles.pageSubtitle} data-speakable="rewards-subtitle">
            {tr('subtitle')}
          </p>
        </div>
        <div className={styles.headerActions}>
          <a href="/requests" data-slot="link" className={styles.btn}>
            {tr('actions.openRequests')}
          </a>
          {!initialSummary.authenticated ? (
            <a
              href="/login"
              data-slot="link"
              className={`${styles.btn} ${styles.btnPrimary}`}
            >
              {tr('actions.signIn')}
            </a>
          ) : null}
        </div>
      </div>

      {/* 4-Card Top HUD */}
      <section className={styles.hudGrid} aria-label={tr('hud.ariaLabel')}>
        <div className={styles.card}>
          <div className={styles.hudLabel}>{tr('hud.rankLabel')}</div>
          <div className={styles.hudValue}>
            {account
              ? `${TIER_ICONS[account.rankTier]} ${tr(`tiers.${account.rankTier}`)} · Lv.${account.level}`
              : `${TIER_ICONS.bronze} ${tr('tiers.bronze')}`}
          </div>
          <div className={account ? styles.hudMetaGood : styles.hudMeta}>
            {account
              ? `${formatRateAmount(account.trustXp, lang)} / ${formatRateAmount(account.nextLevelXp, lang)} XP`
              : tr('hud.signInToTrackXp')}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{tr('hud.energyLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueWarn}`}>
            {account
              ? `${account.energyCurrent} / ${account.energyMax} ⚡`
              : `${initialSummary.rankPerks[0]?.dailyEnergy ?? 10} ⚡`}
          </div>
          <div className={styles.hudMeta}>{tr('hud.energyReset')}</div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>{tr('hud.balanceLabel')}</div>
          <div className={`${styles.hudValue} ${styles.hudValueGood}`}>
            {account
              ? `${formatRateAmount(account.rateTotal, lang)} RATE`
              : '0 RATE'}
          </div>
          <div className={styles.hudMeta}>
            {tr('hud.balanceBreakdown', {
              available: formatRateAmount(account?.rateAvailable ?? 0, lang),
              locked: formatRateAmount(account?.rateLocked ?? 0, lang),
            })}
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.hudLabel}>
            {tr('hud.epochLabel', { epoch: initialSummary.epoch.epochNumber })}
          </div>
          <div className={styles.hudValue}>
            {`${formatRateAmount(initialSummary.epoch.poolRate, lang)} RATE`}
          </div>
          <div className={styles.hudMeta}>{tr('hud.epochMeta')}</div>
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
                {tr('quests.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillSky}`}>
                {tr('quests.extensionBadge')}
              </span>
            </div>

            <div className={styles.questList}>
              {initialSummary.quests.map((quest) => {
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
                const questTitle = renderFacadeQuestTitle(quest);
                return (
                  <div key={quest.id} className={styles.questItem}>
                    <div className={styles.questTop}>
                      <div className={styles.questMeta}>
                        <span
                          className={questFrequencyPillClass(quest.frequency)}
                        >
                          {tr(`quests.frequency.${quest.frequency}`)}
                        </span>
                        <strong className={styles.questTitle}>
                          {questTitle}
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
                      aria-label={questTitle}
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
                {tr('verify.heading')}
              </h2>
              <span className={`${styles.pill} ${styles.pillGood}`}>
                {`${formatFacadeWeight(2.5, lang)} - ${formatFacadeWeight(3.0, lang)}`}
              </span>
            </div>
            <div className={styles.verifyGrid}>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {tr('verify.extensionTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {tr('verify.extensionDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {tr('verify.receiptTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {tr('verify.receiptDesc')}
                </p>
              </div>
              <div className={styles.verifyTile}>
                <strong className={styles.verifyTileTitle}>
                  {tr('verify.emailTitle')}
                </strong>
                <p className={styles.verifyTileDesc}>
                  {tr('verify.emailDesc')}
                </p>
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
                {tr('ledger.heading')}
              </h2>
              <span className={styles.pill}>{tr('ledger.immutableBadge')}</span>
            </div>

            {initialSummary.authenticated &&
            initialSummary.ledger.length > 0 ? (
              <TableContainer
                aria-labelledby="rewards-ledger-heading"
                className={styles.ledgerWrap}
              >
                <Table className={styles.ledgerTable}>
                  <TableCaption className="sr-only">
                    {tr('ledger.heading')}
                  </TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{tr('ledger.colTime')}</TableHead>
                      <TableHead scope="col">
                        {tr('ledger.colActivity')}
                      </TableHead>
                      <TableHead scope="col">{tr('ledger.colType')}</TableHead>
                      <TableHead scope="col" className={styles.ledgerDeltaCell}>
                        {tr('ledger.colDelta')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {initialSummary.ledger.map((entry) => (
                      <TableRow key={entry.id}>
                        <TableCell className={styles.ledgerTime}>
                          {formatFacadeLedgerTime(entry.createdAt, lang)}
                        </TableCell>
                        <TableCell>{entry.description}</TableCell>
                        <TableCell>
                          <span
                            className={ledgerTypePillClass(entry.entryType)}
                          >
                            {tr(`ledger.types.${entry.entryType}`)}
                          </span>
                        </TableCell>
                        <TableCell
                          className={`${styles.ledgerDeltaCell} ${
                            entry.deltaRate >= 0
                              ? styles.deltaPos
                              : styles.deltaNeg
                          }`}
                        >
                          {formatRateAmount(entry.deltaRate, lang, {
                            signed: true,
                            decimals: 2,
                          })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            ) : initialSummary.authenticated ? (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {tr('ledger.emptyAuthed')}
                </p>
                <a href="/requests" data-slot="link" className={styles.btn}>
                  {tr('actions.answerRequests')}
                </a>
              </div>
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.emptyStateText}>
                  {tr('ledger.signInPrompt')}
                </p>
                <a
                  href="/login"
                  data-slot="link"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  {tr('actions.signIn')}
                </a>
              </div>
            )}
          </section>
        </div>

        {/* Sticky Right Sidebar */}
        <aside className={styles.sidebar} aria-label={tr('sidebar.ariaLabel')}>
          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{tr('spend.heading')}</span>
            </h2>
            {initialSummary.spendUtilities.map((item) => (
              <div key={item.id} className={styles.sbRow}>
                <span>{tr(`spend.items.${item.id}`)}</span>
                <strong className={styles.sbValue}>
                  {`${formatRateAmount(item.costRate, lang)} RATE`}
                </strong>
              </div>
            ))}
          </div>

          <div className={styles.card}>
            <h2 className={styles.sidebarTitle}>
              <span>{tr('ranks.heading')}</span>
            </h2>
            {initialSummary.rankPerks.map((perk) => {
              const isCurrent = activeTier === perk.tier;
              const perkLabel = `${perk.dailyEnergy}⚡ · ${formatFacadeWeight(perk.standardWeight, lang)} / ${formatFacadeWeight(perk.verifiedWeight, lang)}`;
              return (
                <div key={perk.tier} className={styles.sbRow}>
                  <span className={isCurrent ? styles.sbTierActive : undefined}>
                    {`${TIER_ICONS[perk.tier]} ${tr(`tiers.${perk.tier}`)}`}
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
              <span>{tr('requestsShortcut.heading')}</span>
            </h2>
            <p className={styles.emptyStateText}>
              {tr('requestsShortcut.desc')}
            </p>
            <div style={{ marginTop: 10 }}>
              <a
                href="/requests"
                data-slot="link"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {tr('requestsShortcut.cta')}
              </a>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );

  return (
    <ClientMessages scope="rewards">
      <PageShell
        locale={lang}
        footerTop={false}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={structuredData} />
        <LazyRewardsHubClient
          initialSummary={initialSummary}
          locale={lang}
          homeLabel={homeLabel}
        >
          {ssrFacade}
        </LazyRewardsHubClient>
      </PageShell>
    </ClientMessages>
  );
}
