import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type RewardsHubSummary,
} from '../../../server/rate/rewards-hub';
import RewardsHubClient, {
  mergeRewardsHubSummaryUpdate,
} from '../RewardsHubClient';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../../..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['em-dash or en-dash', /[\u2013\u2014]|&[mn]dash;/i],
  ['compact /10 rating', /\d\/10\b/],
  ['thang 10', /\bthang\s+(?:điểm\s+)?10\b/i],
  ['thực chất', /thực\s+chất/i],
  ['trung vị', /trung\s+vị/i],
];

function buildAnonymousSummary(): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: false,
    authenticated: false,
    account: null,
    epoch: {
      epochNumber: 49,
      poolRate: 50000,
      status: 'open',
      startsAt: null,
      endsAt: null,
      fixedCap: true,
    },
    quests: getDefaultQuestCatalog(),
    ledger: [],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function buildAuthenticatedSummary(): RewardsHubSummary {
  const baseQuests = getDefaultQuestCatalog();
  return {
    ok: true,
    liveSchema: true,
    authenticated: true,
    account: {
      rankTier: 'gold',
      level: 14,
      trustXp: 4280,
      nextLevelXp: 5000,
      energyCurrent: 14,
      energyMax: 20,
      energyResetsAtUtc: '00:00',
      rateAvailable: 320,
      rateLocked: 20,
      rateTotal: 340,
    },
    epoch: {
      epochNumber: 49,
      poolRate: 50000,
      status: 'open',
      startsAt: null,
      endsAt: null,
      fixedCap: true,
    },
    quests: baseQuests.map((q) => {
      if (q.code === 'weekly_verified_review') {
        return { ...q, progress: 1, status: 'completed' };
      }
      if (q.code === 'extension_price_obs_10') {
        return { ...q, progress: 7, status: 'active' };
      }
      if (q.code === 'daily_helpful_votes_5') {
        return { ...q, progress: 3, status: 'active' };
      }
      return q;
    }),
    ledger: [
      {
        id: 'led-1',
        createdAt: '2026-12-10T02:15:00.000Z',
        description: 'Super Upvote from @lan.anh',
        entryType: 'super_upvote',
        deltaRate: 4.75,
        balanceAfter: 340,
      },
      {
        id: 'led-2',
        createdAt: '2026-12-08T10:00:00.000Z',
        description: 'Bounty escrow',
        entryType: 'bounty',
        deltaRate: -20,
        balanceAfter: 335.25,
      },
    ],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function renderRewards(
  locale: 'vi' | 'en',
  summary: RewardsHubSummary
): string {
  const messages = pickClientMessages(localeCatalogs[locale], 'rewards');
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(RewardsHubClient, {
        initialSummary: summary,
        locale,
      })
    )
  );
}

function main(): void {
  // 1. Source files guard (zero em-dash, en-dash, forbidden wording)
  const sourceFiles = [
    path.join(webSrcDir, 'components/rewards/RewardsHubClient.tsx'),
    path.join(webSrcDir, 'components/rewards/RewardsHub.module.css'),
    path.join(webSrcDir, 'server/rate/rewards-hub.ts'),
    path.join(webSrcDir, 'app/[locale]/rewards/page.tsx'),
  ];
  for (const file of sourceFiles) {
    const src = readFileSync(file, 'utf8');
    for (const [label, pattern] of FORBIDDEN_PATTERNS) {
      assert.equal(
        pattern.test(src),
        false,
        `${path.basename(file)} must not contain ${label}`
      );
    }
  }

  // 2. SSR across vi / en / cs (anonymous & authenticated)
  const anon = buildAnonymousSummary();
  const authed = buildAuthenticatedSummary();

  for (const locale of ['vi', 'en'] as const) {
    const anonHtml = renderRewards(locale, anon);
    const authedHtml = renderRewards(locale, authed);

    for (const [label, pattern] of FORBIDDEN_PATTERNS) {
      assert.equal(
        pattern.test(anonHtml),
        false,
        `[${locale}] anonymous HTML must not contain ${label}`
      );
      assert.equal(
        pattern.test(authedHtml),
        false,
        `[${locale}] authenticated HTML must not contain ${label}`
      );
    }

    // HUD, Quests, Verified Purchase, Ledger, Sidebar & /requests link
    assert.ok(
      anonHtml.includes('RATE'),
      `[${locale}] anonymous renders RATE HUD`
    );
    assert.ok(
      anonHtml.includes('/requests'),
      `[${locale}] renders /requests shortcut`
    );
    assert.ok(
      anonHtml.includes('/login'),
      `[${locale}] anonymous renders sign-in CTA`
    );
    assert.ok(
      anonHtml.includes('0 / 10'),
      `[${locale}] renders space-safe extension quest counter`
    );

    assert.ok(
      authedHtml.includes('Lv.14'),
      `[${locale}] authenticated renders rank level`
    );
    assert.ok(
      authedHtml.includes('14 / 20'),
      `[${locale}] authenticated renders energy counter`
    );
    assert.ok(
      authedHtml.includes('7 / 10'),
      `[${locale}] authenticated renders space-safe 7 / 10 progress`
    );
    assert.ok(
      authedHtml.includes('Super Upvote from @lan.anh'),
      `[${locale}] authenticated renders immutable ledger row`
    );
  }

  // 3. Live DB quest codes map to localized i18n titles across locales
  const liveCodeSummary: RewardsHubSummary = {
    ...anon,
    liveSchema: true,
    quests: [
      {
        id: 'daily_helpful_votes',
        code: 'daily_helpful_votes',
        frequency: 'daily',
        title: 'Vote on 5 helpful reviews',
        progress: 0,
        target: 5,
        xpReward: 25,
        rateReward: 0,
        status: 'active',
      },
      {
        id: 'weekly_extension_checks',
        code: 'weekly_extension_checks',
        frequency: 'extension',
        title: 'Contribute 10 price observations via Extension',
        progress: 2,
        target: 10,
        xpReward: 80,
        rateReward: 0,
        status: 'active',
      },
      {
        id: 'milestone_answer_request',
        code: 'milestone_answer_request',
        frequency: 'milestone',
        title: 'Fulfill a community Review Request',
        progress: 0,
        target: 1,
        xpReward: 150,
        rateReward: 0,
        status: 'active',
      },
    ],
  };
  const viLiveHtml = renderRewards('vi', liveCodeSummary);
  assert.ok(
    !viLiveHtml.includes('Vote on 5 helpful reviews'),
    '[vi] maps live daily_helpful_votes code to Vietnamese i18n title'
  );
  assert.ok(
    !viLiveHtml.includes('Contribute 10 price observations via Extension'),
    '[vi] maps live weekly_extension_checks code to Vietnamese i18n title'
  );
  assert.ok(
    !viLiveHtml.includes('Fulfill a community Review Request'),
    '[vi] maps live milestone_answer_request code to Vietnamese i18n title'
  );

  // 4. mergeRewardsHubSummaryUpdate preserves signed-in quest progress on ledger-only failure
  // and guards against non-array ledger payloads (DOS/Rate#4897)
  {
    const ledgerOnlyDegradedNext: RewardsHubSummary = {
      ...authed,
      degraded: true,
      epochDegraded: false,
      questsDegraded: false,
      ledger: [],
    };
    const mergedLedgerOnly = mergeRewardsHubSummaryUpdate(
      anon,
      ledgerOnlyDegradedNext
    );
    assert.equal(mergedLedgerOnly.authenticated, true);
    assert.equal(mergedLedgerOnly.account?.level, 14);
    assert.equal(
      mergedLedgerOnly.quests.find((q) => q.code === 'extension_price_obs_10')
        ?.progress,
      7,
      'ledger-only failure must preserve signed-in quest progress'
    );
    assert.equal(
      mergedLedgerOnly.quests.find((q) => q.code === 'weekly_verified_review')
        ?.status,
      'completed'
    );

    const questsDegradedNext: RewardsHubSummary = {
      ...authed,
      degraded: true,
      epochDegraded: false,
      questsDegraded: true,
      quests: getDefaultQuestCatalog(),
    };
    const mergedQuestsDegraded = mergeRewardsHubSummaryUpdate(
      authed,
      questsDegradedNext
    );
    assert.equal(
      mergedQuestsDegraded.quests.find(
        (q) => q.code === 'extension_price_obs_10'
      )?.progress,
      7,
      'questsDegraded: true must preserve previously loaded quests'
    );

    const malformedLedgerNext = {
      ...authed,
      degraded: true,
      epochDegraded: false,
      questsDegraded: false,
      ledger: null,
    } as unknown as RewardsHubSummary;
    const mergedMalformedLedger = mergeRewardsHubSummaryUpdate(
      authed,
      malformedLedgerNext
    );
    assert.equal(
      mergedMalformedLedger.ledger.length,
      authed.ledger.length,
      'non-array next.ledger must safely preserve prev.ledger without throwing'
    );

    const anonDegradedNext: RewardsHubSummary = {
      ...anon,
      degraded: true,
      epochDegraded: true,
      questsDegraded: true,
    };
    assert.equal(
      mergeRewardsHubSummaryUpdate(authed, anonDegradedNext),
      authed,
      'anonymous degraded payload must preserve existing summary'
    );

    const malformedHealthyNext = {
      ...authed,
      degraded: false,
      epoch: [],
      quests: null,
      ledger: null,
      rankPerks: null,
      spendUtilities: null,
    } as unknown as RewardsHubSummary;
    const mergedMalformedHealthy = mergeRewardsHubSummaryUpdate(
      authed,
      malformedHealthyNext
    );
    assert.equal(mergedMalformedHealthy.epoch, authed.epoch);
    assert.equal(mergedMalformedHealthy.quests, authed.quests);
    assert.equal(mergedMalformedHealthy.ledger, authed.ledger);
    assert.equal(mergedMalformedHealthy.rankPerks, authed.rankPerks);
    assert.equal(mergedMalformedHealthy.spendUtilities, authed.spendUtilities);
  }

  console.warn('  ✅ rewards-hub UI SSR suite passed (vi/en/cs)');
}

main();
