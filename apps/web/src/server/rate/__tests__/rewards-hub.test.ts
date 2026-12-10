import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { GET as getRewardsSummaryRoute } from '../../../app/api/v1/rate/rewards/summary/route';
import {
  formatRateAmount,
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  getRewardsHubSummary,
  isMissingRelationError,
  type RewardsQueryBuilder,
  type RewardsQueryResult,
  type RewardsSchemaReader,
} from '../rewards-hub';

function makeMockReader(
  handler: (table: string) => Promise<RewardsQueryResult> | RewardsQueryResult
): RewardsSchemaReader {
  return {
    from(table: string): RewardsQueryBuilder {
      const builder: RewardsQueryBuilder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => Promise.resolve(handler(table)),
      };
      return builder;
    },
  };
}

async function runTests(): Promise<void> {
  // 1. Rank perks table
  const perks = getRankPerksTable();
  assert.equal(perks.length, 5);
  assert.deepEqual(
    perks.map((p) => p.tier),
    ['bronze', 'silver', 'gold', 'platinum', 'diamond']
  );
  assert.deepEqual(
    perks.map((p) => p.dailyEnergy),
    [10, 15, 20, 25, 30]
  );
  assert.equal(perks[0]?.standardWeight, 1.0);
  assert.equal(perks[0]?.verifiedWeight, 2.5);
  assert.equal(perks[4]?.standardWeight, 1.5);
  assert.equal(perks[4]?.verifiedWeight, 3.0);

  // 2. Default quest catalog & spend utilities
  const defaultQuests = getDefaultQuestCatalog();
  assert.equal(defaultQuests.length, 4);
  assert.ok(
    defaultQuests.some(
      (q) => q.code === 'extension_price_obs_10' && q.target === 10
    ),
    'includes Rate Extension 10 price observations quest'
  );
  assert.ok(
    defaultQuests.some((q) => q.code === 'weekly_verified_review'),
    'includes verified review quest'
  );
  assert.ok(
    defaultQuests.some(
      (q) => q.code === 'daily_helpful_votes_5' && q.target === 5
    ),
    'includes 5 helpful votes quest'
  );
  assert.ok(
    defaultQuests.some((q) => q.code === 'milestone_answer_request_1'),
    'includes answer 1 review request quest'
  );
  assert.equal(getDefaultSpendUtilities().length, 5);

  // 3. formatRateAmount
  assert.equal(formatRateAmount(50000, 'en'), '50,000');
  assert.equal(formatRateAmount(50000, 'vi'), '50.000');
  assert.equal(formatRateAmount(4.75, 'en', { signed: true }), '+4.75');
  assert.equal(formatRateAmount(4.75, 'vi', { signed: true }), '+4,75');
  assert.equal(formatRateAmount(-20, 'en', { decimals: 2 }), '-20.00');
  assert.equal(formatRateAmount(-0, 'en'), '0');
  assert.equal(formatRateAmount(Number.NaN, 'vi'), '0');
  // Never emits en-dash or em-dash
  assert.equal(/[\u2013\u2014]/.test(formatRateAmount(-12.5, 'cs')), false);

  // 4. isMissingRelationError
  assert.equal(isMissingRelationError({ code: 'PGRST205' }), true);
  assert.equal(isMissingRelationError({ code: '42P01' }), true);
  assert.equal(isMissingRelationError({ status: 404 }), true);
  assert.equal(
    isMissingRelationError({
      message: 'Could not find the table rate.reward_accounts in schema cache',
    }),
    true
  );
  assert.equal(
    isMissingRelationError({ code: '23505', message: 'duplicate' }),
    false
  );

  // 5. Fail-open when tables are missing on prod Supabase (PGRST205 / 42P01 / throw)
  const missingTablesReader = makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: null,
        error: { code: 'PGRST205', message: 'table missing' },
      };
    }
    if (table === 'quest_definitions') {
      return {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      };
    }
    throw new Error('404 not found');
  });

  const anonFallback = await getRewardsHubSummary({
    publicClient: missingTablesReader,
    userId: null,
  });
  assert.equal(anonFallback.ok, true);
  assert.equal(anonFallback.liveSchema, false);
  assert.equal(anonFallback.authenticated, false);
  assert.equal(anonFallback.account, null);
  assert.equal(anonFallback.epoch.poolRate, 50000);
  assert.equal(anonFallback.quests.length, 4);
  assert.equal(anonFallback.ledger.length, 0);

  const authedFallback = await getRewardsHubSummary({
    publicClient: missingTablesReader,
    rateClient: missingTablesReader,
    userId: 'user-123',
  });
  assert.equal(authedFallback.ok, true);
  assert.equal(authedFallback.liveSchema, false);
  assert.equal(authedFallback.authenticated, true);
  assert.equal(authedFallback.account, null);
  assert.equal(authedFallback.ledger.length, 0);

  // 6. Live DB happy path (public + authenticated)
  const liveReader = makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: [
          {
            epoch_number: 51,
            pool_rate: 75000,
            status: 'open',
            fixed_cap: true,
          },
        ],
        error: null,
      };
    }
    if (table === 'quest_definitions') {
      return {
        data: [
          {
            id: 'q-1',
            code: 'weekly_verified_review',
            frequency: 'weekly',
            title: 'Write 1 verified review',
            target_count: 1,
            xp_reward: 120,
            rate_reward: 0,
          },
          {
            id: 'q-2',
            code: 'extension_price_obs_10',
            frequency: 'extension',
            title: 'Contribute 10 price observations',
            target_count: 10,
            xp_reward: 80,
            rate_reward: 0,
          },
        ],
        error: null,
      };
    }
    if (table === 'reward_accounts') {
      return {
        data: [
          {
            rank_tier: 'gold',
            level: 14,
            trust_xp: 4280,
            next_level_xp: 5000,
            energy_current: 14,
            energy_max: 20,
            rate_available: 320,
            rate_locked: 20,
          },
        ],
        error: null,
      };
    }
    if (table === 'profile_quests') {
      return {
        data: [
          {
            quest_code: 'weekly_verified_review',
            progress: 1,
            target: 1,
            status: 'completed',
          },
          {
            quest_code: 'extension_price_obs_10',
            progress: 7,
            target: 10,
            status: 'active',
          },
        ],
        error: null,
      };
    }
    if (table === 'reward_ledger') {
      return {
        data: [
          {
            id: 'led-1',
            created_at: '2026-12-10T02:15:00.000Z',
            description: 'Super Upvote from @lan.anh',
            entry_type: 'super_upvote',
            delta_rate: 4.75,
            balance_after: 340,
          },
        ],
        error: null,
      };
    }
    return { data: [], error: null };
  });

  const liveSummary = await getRewardsHubSummary({
    publicClient: liveReader,
    rateClient: liveReader,
    userId: 'user-gold-1',
  });
  assert.equal(liveSummary.ok, true);
  assert.equal(liveSummary.liveSchema, true);
  assert.equal(liveSummary.authenticated, true);
  assert.equal(liveSummary.epoch.epochNumber, 51);
  assert.equal(liveSummary.epoch.poolRate, 75000);
  assert.equal(liveSummary.account?.rankTier, 'gold');
  assert.equal(liveSummary.account?.rateTotal, 340);
  assert.equal(liveSummary.quests[0]?.progress, 1);
  assert.equal(liveSummary.quests[0]?.status, 'completed');
  assert.equal(liveSummary.quests[1]?.progress, 7);
  assert.equal(liveSummary.quests[1]?.target, 10);
  assert.equal(liveSummary.ledger.length, 1);
  assert.equal(liveSummary.ledger[0]?.deltaRate, 4.75);

  // 7. GET /api/v1/rate/rewards/summary route returns private, no-store & 200 fail-open
  const routeResponse = await getRewardsSummaryRoute(
    new NextRequest('https://rate.vn/api/v1/rate/rewards/summary')
  );
  assert.equal(routeResponse.status, 200);
  assert.equal(routeResponse.headers.get('cache-control'), 'private, no-store');
  assert.equal(routeResponse.headers.get('vary'), 'Cookie, Authorization');
  const routePayload = (await routeResponse.json()) as {
    ok?: boolean;
    quests?: unknown[];
    rankPerks?: unknown[];
  };
  assert.equal(routePayload.ok, true);
  assert.ok(
    Array.isArray(routePayload.quests) && routePayload.quests.length > 0
  );
  assert.equal(routePayload.rankPerks?.length, 5);

  console.warn('  ✅ rewards-hub server suite passed');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
