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
  assert.equal(
    isMissingRelationError({
      code: 'PGRST002',
      status: 503,
      message: 'Could not query the database for the schema cache. Retrying.',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      code: '57014',
      message: 'canceling statement due to statement timeout',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      status: 503,
      message: 'Could not query the database for the schema cache. Retrying.',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      code: '26000',
      message: 'prepared statement "pgrst_1" does not exist',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      code: '3D000',
      message: 'database "postgres" does not exist',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      code: '42703',
      message: 'column reward_epochs.cap_rate does not exist',
    }),
    false
  );
  assert.equal(
    isMissingRelationError({
      message: 'relation "rate.reward_epochs" does not exist',
    }),
    true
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
  assert.equal(anonFallback.degraded, false);
  assert.equal(anonFallback.authenticated, false);
  assert.equal(anonFallback.account, null);
  assert.equal(anonFallback.epoch.poolRate, 50000);
  assert.equal(anonFallback.quests.length, 4);
  assert.equal(anonFallback.ledger.length, 0);

  const authedMissingTablesReader = makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: null,
        error: { code: 'PGRST205', message: 'table missing' },
      };
    }
    return {
      data: null,
      error: { code: '42P01', message: `relation ${table} does not exist` },
    };
  });

  const authedMissingRelationFallback = await getRewardsHubSummary({
    publicClient: authedMissingTablesReader,
    rateClient: authedMissingTablesReader,
    userId: 'user-123',
  });
  assert.equal(authedMissingRelationFallback.ok, true);
  assert.equal(authedMissingRelationFallback.liveSchema, false);
  assert.equal(authedMissingRelationFallback.degraded, false);
  assert.equal(authedMissingRelationFallback.authenticated, true);
  assert.equal(authedMissingRelationFallback.account, null);
  assert.equal(authedMissingRelationFallback.ledger.length, 0);

  const authedFallback = await getRewardsHubSummary({
    publicClient: missingTablesReader,
    rateClient: missingTablesReader,
    userId: 'user-123',
  });
  assert.equal(authedFallback.ok, true);
  assert.equal(authedFallback.liveSchema, false);
  assert.equal(authedFallback.degraded, true);
  assert.equal(authedFallback.authenticated, true);
  assert.equal(authedFallback.account, null);
  assert.equal(authedFallback.ledger.length, 0);

  // 6. Live DB happy path (public + authenticated against real migration schema)
  const liveReader = makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: [
          {
            id: 'ep-51',
            epoch_key: '2026-W51',
            cap_rate: 75000,
            distributed_rate: 12000,
            status: 'open',
            starts_at: '2026-12-07T00:00:00Z',
            ends_at: '2026-12-14T00:00:00Z',
          },
        ],
        error: null,
      };
    }
    if (table === 'quest_definitions') {
      return {
        data: [
          {
            code: 'weekly_verified_review',
            cadence: 'weekly',
            title_en: 'Publish 1 verified-purchase review',
            title_vi: 'Viết 1 đánh giá đã xác thực mua hàng',
            target_count: 1,
            xp_reward: 120,
            is_active: true,
          },
          {
            code: 'weekly_extension_checks',
            cadence: 'weekly',
            title_en: 'Contribute 10 price observations via Extension',
            title_vi: 'Đóng góp 10 dữ liệu giá qua Extension',
            target_count: 10,
            xp_reward: 80,
            is_active: true,
          },
        ],
        error: null,
      };
    }
    if (table === 'reviewer_profile_bindings') {
      return {
        data: [{ profile_id: 'prof-gold-1' }],
        error: null,
      };
    }
    if (table === 'reviewer_profiles') {
      return {
        data: [
          {
            id: 'prof-gold-1',
            rank_tier: 'gold',
            level: 14,
            trust_xp: 4280,
            energy_current: 14,
            energy_max: 20,
            energy_reset_at: '2026-12-11T00:00:00.000Z',
          },
        ],
        error: null,
      };
    }
    if (table === 'reward_accounts') {
      return {
        data: [
          {
            profile_id: 'prof-gold-1',
            balance_rate: 320,
            locked_stake_rate: 20,
            lifetime_earned_rate: 500,
            lifetime_spent_rate: 160,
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
            period_key: '2026-W50',
            progress: 0,
            completed_at: null,
          },
          {
            quest_code: 'weekly_verified_review',
            period_key: '2026-W51',
            progress: 1,
            completed_at: '2026-12-10T01:00:00.000Z',
          },
          {
            quest_code: 'weekly_extension_checks',
            period_key: '2026-W51',
            progress: 7,
            completed_at: null,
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
            entry_type: 'super_upvote_receive',
            delta_rate: 4.75,
            balance_after: 340,
            metadata: { description: 'Super Upvote from @lan.anh' },
          },
          {
            id: 'led-2',
            created_at: '2026-12-09T00:00:00.000Z',
            entry_type: 'epoch_mint',
            delta_rate: 50,
            balance_after: 335.25,
            metadata: {},
          },
          {
            id: 'led-3',
            created_at: '2026-12-08T12:00:00.000Z',
            entry_type: 'spend_feature',
            delta_rate: -15,
            balance_after: 285.25,
            metadata: {},
          },
          {
            id: 'led-4',
            created_at: '2026-12-08T10:00:00.000Z',
            entry_type: 'bounty_lock',
            delta_rate: -20,
            balance_after: 300.25,
            metadata: {},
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
  assert.equal(liveSummary.degraded, false);
  assert.equal(liveSummary.authenticated, true);
  assert.equal(liveSummary.epoch.epochNumber, 51);
  assert.equal(liveSummary.epoch.poolRate, 75000);
  assert.equal(liveSummary.account?.rankTier, 'gold');
  assert.equal(liveSummary.account?.energyResetsAtUtc, '00:00');
  assert.equal(liveSummary.account?.rateTotal, 340);
  assert.equal(liveSummary.quests[0]?.progress, 1);
  assert.equal(liveSummary.quests[0]?.status, 'completed');
  assert.equal(liveSummary.quests[1]?.frequency, 'extension');
  assert.equal(liveSummary.quests[1]?.progress, 7);
  assert.equal(liveSummary.quests[1]?.target, 10);
  assert.equal(liveSummary.ledger.length, 4);
  assert.equal(liveSummary.ledger[0]?.entryType, 'super_upvote');
  assert.equal(
    liveSummary.ledger[0]?.description,
    'Super Upvote from @lan.anh'
  );
  assert.equal(liveSummary.ledger[0]?.deltaRate, 4.75);
  assert.equal(liveSummary.ledger[1]?.entryType, 'weekly_pool');
  assert.equal(liveSummary.ledger[1]?.description, 'Weekly pool payout');
  assert.equal(liveSummary.ledger[2]?.entryType, 'spend');
  assert.equal(liveSummary.ledger[2]?.description, 'RATE utility spend');
  assert.equal(liveSummary.ledger[3]?.entryType, 'bounty');
  assert.equal(liveSummary.ledger[3]?.description, 'Review bounty');

  // 7. Transient DB/network degradation sets degraded: true and logs warning
  const nullClientSummary = await getRewardsHubSummary({
    publicClient: null,
    userId: null,
  });
  assert.equal(nullClientSummary.ok, true);
  assert.equal(nullClientSummary.liveSchema, false);
  assert.equal(nullClientSummary.degraded, true);

  const epochTimeoutReader = makeMockReader((table) => {
    if (table === 'reward_epochs') {
      return {
        data: null,
        error: {
          code: '57014',
          message: 'canceling statement due to statement timeout',
        },
      };
    }
    return { data: [], error: null };
  });
  const epochTimeoutSummary = await getRewardsHubSummary({
    publicClient: epochTimeoutReader,
    userId: null,
  });
  assert.equal(epochTimeoutSummary.ok, true);
  assert.equal(epochTimeoutSummary.liveSchema, true);
  assert.equal(epochTimeoutSummary.degraded, true);

  const questsOutageReader = makeMockReader((table) => {
    if (table === 'quest_definitions') {
      return {
        data: null,
        error: {
          code: 'PGRST002',
          status: 503,
          message:
            'Could not query the database for the schema cache. Retrying.',
        },
      };
    }
    return { data: [], error: null };
  });
  const questsOutageSummary = await getRewardsHubSummary({
    publicClient: questsOutageReader,
    userId: null,
  });
  assert.equal(questsOutageSummary.ok, true);
  assert.equal(questsOutageSummary.liveSchema, true);
  assert.equal(questsOutageSummary.degraded, true);

  const bothThrowReader = makeMockReader(() => {
    throw new Error('fetch failed: ECONNRESET');
  });
  const bothThrowSummary = await getRewardsHubSummary({
    publicClient: bothThrowReader,
    userId: null,
  });
  assert.equal(bothThrowSummary.ok, true);
  assert.equal(bothThrowSummary.liveSchema, false);
  assert.equal(bothThrowSummary.degraded, true);

  const malformedDataReader = makeMockReader(() => ({
    data: null,
    error: null,
  }));
  const malformedDataSummary = await getRewardsHubSummary({
    publicClient: malformedDataReader,
    userId: null,
  });
  assert.equal(malformedDataSummary.ok, true);
  assert.equal(malformedDataSummary.liveSchema, false);
  assert.equal(malformedDataSummary.degraded, true);

  const nullProtoErrorReader = makeMockReader(() => ({
    data: null,
    error: Object.create(null),
  }));
  const nullProtoErrorSummary = await getRewardsHubSummary({
    publicClient: nullProtoErrorReader,
    userId: null,
  });
  assert.equal(nullProtoErrorSummary.ok, true);
  assert.equal(nullProtoErrorSummary.degraded, true);

  // Authed read failure marks degraded even when public reads succeed
  for (const failingTable of [
    'reviewer_profile_bindings',
    'reviewer_profiles',
    'reward_accounts',
    'profile_quests',
    'reward_ledger',
  ] as const) {
    const authedFailingReader = makeMockReader((table) => {
      if (table === failingTable) {
        return {
          data: null,
          error: { code: '57014', message: `timeout on ${table}` },
        };
      }
      if (table === 'reviewer_profile_bindings') {
        return { data: [{ profile_id: 'prof-1' }], error: null };
      }
      return { data: [], error: null };
    });
    const authedDegradedSummary = await getRewardsHubSummary({
      publicClient: liveReader,
      rateClient: authedFailingReader,
      userId: 'user-degraded',
    });
    assert.equal(
      authedDegradedSummary.degraded,
      true,
      `authed failure on ${failingTable} must set degraded: true`
    );
    assert.equal(
      authedDegradedSummary.epochDegraded,
      false,
      `authed failure on ${failingTable} must keep epochDegraded: false`
    );
    const expectedQuestsDegraded =
      failingTable === 'reviewer_profile_bindings' ||
      failingTable === 'profile_quests';
    assert.equal(
      authedDegradedSummary.questsDegraded,
      expectedQuestsDegraded,
      `authed failure on ${failingTable} must set questsDegraded=${String(expectedQuestsDegraded)}`
    );
  }

  // Ledger-only failure still preserves signed-in quest progress with questsDegraded: false
  {
    const ledgerFailReader = makeMockReader((table) => {
      if (table === 'reward_ledger') {
        return {
          data: null,
          error: { code: '57014', message: 'timeout on reward_ledger' },
        };
      }
      if (table === 'reviewer_profile_bindings') {
        return { data: [{ profile_id: 'prof-ledger-fail' }], error: null };
      }
      if (table === 'profile_quests') {
        return {
          data: [
            {
              quest_code: 'weekly_verified_review',
              period_key: '2026-W51',
              progress: 1,
              completed_at: '2026-12-10T00:00:00.000Z',
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    const ledgerFailSummary = await getRewardsHubSummary({
      publicClient: liveReader,
      rateClient: ledgerFailReader,
      userId: 'user-ledger-fail',
    });
    assert.equal(ledgerFailSummary.degraded, true);
    assert.equal(ledgerFailSummary.epochDegraded, false);
    assert.equal(ledgerFailSummary.questsDegraded, false);
    const completedQuest = ledgerFailSummary.quests.find(
      (q) => q.code === 'weekly_verified_review'
    );
    assert.ok(completedQuest);
    assert.equal(completedQuest.progress, 1);
    assert.equal(completedQuest.status, 'completed');
  }

  // 8. GET /api/v1/rate/rewards/summary route returns private, no-store & 200 fail-open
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
