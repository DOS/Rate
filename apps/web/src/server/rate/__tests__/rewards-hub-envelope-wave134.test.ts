import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  DEFAULT_QUEST_CATALOG,
  DEFAULT_REWARD_EPOCH,
} from '@/lib/rewards-hub-shared';
import {
  getRewardsHubSummary,
  isMissingRelationError,
  type RewardsQueryBuilder,
  type RewardsQueryResult,
  type RewardsSchemaReader,
} from '../rewards-hub';

const VALID_USER_UUID = '11111111-2222-4333-8444-555555555555';

function makeMockReader(
  handler: (table: string) => Promise<unknown> | unknown
): RewardsSchemaReader {
  return {
    from(table: string): RewardsQueryBuilder {
      const builder: RewardsQueryBuilder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => Promise.resolve(handler(table) as RewardsQueryResult),
      };
      return builder;
    },
  };
}

function makeHealthyPublicReader(): RewardsSchemaReader {
  return makeMockReader((table) => {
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
        status: 200,
      };
    }
    if (table === 'quest_definitions') {
      return {
        data: [
          {
            code: 'weekly_verified_review',
            cadence: 'weekly',
            title_en: 'Publish 1 verified-purchase review',
            target_count: 1,
            xp_reward: 120,
            is_active: true,
          },
        ],
        error: null,
        status: 200,
      };
    }
    return { data: [], error: null, status: 200 };
  });
}

function makeMissingPublicReader(): RewardsSchemaReader {
  return makeMockReader((table) => ({
    data: null,
    error: { code: 'PGRST205', message: `table ${table} missing` },
    status: 404,
  }));
}

function makeThrowingElementArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('array element getter exploded');
    },
  });
  return arr;
}

function makeThrowingPropRecord(
  prop: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const rec: Record<string, unknown> = { ...base };
  Object.defineProperty(rec, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`property getter ${prop} exploded`);
    },
  });
  return rec;
}

describe('Wave 134: rewards-hub PostgREST status, row, and auth envelope hardening (#5188)', () => {
  describe('HTTP status fail-closed validation on public queries', () => {
    const REJECTED_STATUSES: ReadonlyArray<unknown> = [
      0,
      100,
      101,
      199,
      204,
      205,
      300,
      301,
      302,
      304,
      307,
      308,
      399,
      400,
      401,
      403,
      404,
      500,
      502,
      503,
      '100',
      '204',
      '205',
      '302',
      '307',
      '403',
      '503',
      '0',
      null,
      Number.NaN,
      200.5,
      99,
      600,
      'not-a-status',
    ];

    for (const badStatus of REJECTED_STATUSES) {
      it(`fails closed on reward_epochs and quest_definitions with status=${String(badStatus)} and null error`, async () => {
        const bothBadReader = makeMockReader(() => ({
          data: [],
          error: null,
          status: badStatus,
        }));
        const bothSummary = await getRewardsHubSummary({
          publicClient: bothBadReader,
          userId: null,
        });
        assert.equal(bothSummary.ok, true);
        assert.equal(bothSummary.liveSchema, false);
        assert.equal(bothSummary.degraded, true);
        assert.equal(bothSummary.epochDegraded, true);
        assert.equal(bothSummary.questsDegraded, true);
        assert.deepEqual(bothSummary.epoch, DEFAULT_REWARD_EPOCH);
        assert.equal(bothSummary.quests.length, DEFAULT_QUEST_CATALOG.length);

        const epochOnlyBadReader = makeMockReader((table) => {
          if (table === 'reward_epochs') {
            return { data: [], error: null, status: badStatus };
          }
          return { data: [], error: null, status: 200 };
        });
        const epochOnlySummary = await getRewardsHubSummary({
          publicClient: epochOnlyBadReader,
          userId: null,
        });
        assert.equal(epochOnlySummary.degraded, true);
        assert.equal(epochOnlySummary.epochDegraded, true);
        assert.equal(epochOnlySummary.questsDegraded, false);

        const questsOnlyBadReader = makeMockReader((table) => {
          if (table === 'quest_definitions') {
            return { data: [], error: null, status: badStatus };
          }
          return { data: [], error: null, status: 200 };
        });
        const questsOnlySummary = await getRewardsHubSummary({
          publicClient: questsOnlyBadReader,
          userId: null,
        });
        assert.equal(questsOnlySummary.degraded, true);
        assert.equal(questsOnlySummary.epochDegraded, false);
        assert.equal(questsOnlySummary.questsDegraded, true);
      });
    }

    it('accepts omitted status and valid 2xx statuses excluding 204/205', async () => {
      for (const goodStatus of [undefined, 200, 201, 203, 206, 299, '200']) {
        const reader = makeMockReader(() => ({
          data: [],
          error: null,
          ...(goodStatus !== undefined ? { status: goodStatus } : {}),
        }));
        const summary = await getRewardsHubSummary({
          publicClient: reader,
          userId: null,
        });
        assert.equal(
          summary.liveSchema,
          true,
          `status=${String(goodStatus)} should succeed`
        );
        assert.equal(summary.degraded, false);
        assert.equal(summary.epochDegraded, false);
        assert.equal(summary.questsDegraded, false);
      }
    });

    it('never treats PGRST205/42P01 with 1xx/204/205/3xx/5xx status as pre-rollout missing schema', async () => {
      for (const status of [0, 100, 204, 205, 301, 302, 304, 307, 503]) {
        const reader = makeMockReader(() => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status,
        }));
        const summary = await getRewardsHubSummary({
          publicClient: reader,
          userId: null,
        });
        assert.equal(
          summary.degraded,
          true,
          `status=${status} must mark degraded even with PGRST205`
        );
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.epochDegraded, true);
        assert.equal(summary.questsDegraded, true);
      }
    });
  });

  describe('HTTP status fail-closed validation on authenticated queries', () => {
    const AUTHED_TABLES = [
      'reviewer_profile_bindings',
      'reviewer_profiles',
      'reward_accounts',
      'profile_quests',
      'reward_ledger',
    ] as const;

    const AUTHED_BAD_STATUSES = [205, 100, 301, 302, 304, 307, 403, 503];

    for (const failingTable of AUTHED_TABLES) {
      for (const badStatus of AUTHED_BAD_STATUSES) {
        it(`marks degraded when ${failingTable} returns status=${badStatus} with { data: [], error: null }`, async () => {
          const authedReader = makeMockReader((table) => {
            if (table === failingTable) {
              return { data: [], error: null, status: badStatus };
            }
            if (table === 'reviewer_profile_bindings') {
              return {
                data: [{ profile_id: 'prof-1' }],
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          });

          const summary = await getRewardsHubSummary({
            publicClient: makeHealthyPublicReader(),
            rateClient: authedReader,
            userId: VALID_USER_UUID,
          });
          assert.equal(summary.degraded, true);
          assert.equal(summary.epochDegraded, false);
          const expectedQuestsDegraded =
            failingTable === 'reviewer_profile_bindings' ||
            failingTable === 'profile_quests';
          assert.equal(summary.questsDegraded, expectedQuestsDegraded);
        });
      }
    }

    it('never sets liveSchema=true when public tables are missing and binding returns 205/3xx/1xx/403/503', async () => {
      for (const badStatus of AUTHED_BAD_STATUSES) {
        const authedReader = makeMockReader(() => ({
          data: [],
          error: null,
          status: badStatus,
        }));
        const summary = await getRewardsHubSummary({
          publicClient: makeMissingPublicReader(),
          rateClient: authedReader,
          userId: VALID_USER_UUID,
        });
        assert.equal(summary.liveSchema, false);
        assert.equal(summary.degraded, true);
        assert.equal(summary.questsDegraded, true);
      }
    });
  });

  describe('isMissingRelationError rejects 0, 1xx, 204, 205, 3xx, and 5xx statuses', () => {
    const REJECTED = [
      0,
      100,
      199,
      204,
      205,
      300,
      301,
      302,
      304,
      307,
      399,
      500,
      503,
      '100',
      '204',
      '205',
      '302',
      '503',
      null,
      Number.NaN,
    ];

    for (const status of REJECTED) {
      it(`returns false for error.status=${String(status)} and responseStatus=${String(status)}`, () => {
        assert.equal(
          isMissingRelationError({
            code: 'PGRST205',
            status,
            message: 'Could not find the table rate.reward_epochs',
          }),
          false
        );
        assert.equal(
          isMissingRelationError(
            {
              code: '42P01',
              message: 'relation "rate.reward_epochs" does not exist',
            },
            status
          ),
          false
        );
        assert.equal(
          isMissingRelationError(
            {
              message: 'Could not find the table rate.reward_epochs',
            },
            status
          ),
          false
        );
      });
    }

    it('preserves true for genuine 404/400 missing-relation errors', () => {
      assert.equal(isMissingRelationError({ code: 'PGRST205' }, 404), true);
      assert.equal(isMissingRelationError({ code: '42P01' }, 400), true);
      assert.equal(isMissingRelationError({ status: 404 }), true);
      assert.equal(
        isMissingRelationError({
          message: 'relation "rate.reward_epochs" does not exist',
        }),
        true
      );
    });
  });

  describe('row mapper hardening against non-plain items, sparse holes, prototype props, and throwing getters', () => {
    it('handles malformed, sparse, and throwing rows in reward_epochs without throwing', async () => {
      const badPayloads: unknown[] = [
        [null],
        ['not-an-object'],
        [new Date()],
        [[]],
        [Object.create({ epoch_key: '2026-W99', cap_rate: 99999 })],
        new Array(2),
        makeThrowingElementArray(),
        new Proxy([], {
          get(_target, prop) {
            if (prop === 'length') throw new Error('length exploded');
            return undefined;
          },
        }),
        [makeThrowingPropRecord('epoch_key', { cap_rate: 75000 })],
        [makeThrowingPropRecord('cap_rate', { epoch_key: '2026-W51' })],
        [makeThrowingPropRecord('fixed_cap', { epoch_key: '2026-W51' })],
      ];

      for (const badData of badPayloads) {
        const reader = makeMockReader((table) => {
          if (table === 'reward_epochs') {
            return { data: badData, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });
        const summary = await getRewardsHubSummary({
          publicClient: reader,
          userId: null,
        });
        assert.equal(summary.ok, true);
        assert.equal(summary.degraded, true);
        assert.equal(summary.epochDegraded, true);
        assert.equal(summary.questsDegraded, false);
        assert.deepEqual(summary.epoch, DEFAULT_REWARD_EPOCH);
      }
    });

    it('handles malformed, sparse, and throwing rows in quest_definitions without throwing', async () => {
      const badPayloads: unknown[] = [
        [null, new Date()],
        new Array(3),
        makeThrowingElementArray(),
        [Object.create({ code: 'proto_quest', title_en: 'Proto' })],
        [makeThrowingPropRecord('code', { title_en: 'Test' })],
        [makeThrowingPropRecord('xp_reward', { code: 'q1' })],
      ];

      for (const badData of badPayloads) {
        const reader = makeMockReader((table) => {
          if (table === 'quest_definitions') {
            return { data: badData, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });
        const summary = await getRewardsHubSummary({
          publicClient: reader,
          userId: null,
        });
        assert.equal(summary.ok, true);
        assert.equal(summary.degraded, true);
        assert.equal(summary.epochDegraded, false);
        assert.equal(summary.questsDegraded, true);
        assert.equal(summary.quests.length, DEFAULT_QUEST_CATALOG.length);
      }

      // Non-plain element mixed into row array fails closed under strict dense plain-array validation (#5464)
      const nonPlainMixedReader = makeMockReader((table) => {
        if (table === 'quest_definitions') {
          return {
            data: [
              null,
              makeThrowingPropRecord('title_en', { code: 'bad' }),
              {
                code: 'weekly_verified_review',
                cadence: 'weekly',
                title_en: 'Valid quest',
                target_count: 2,
                xp_reward: 150,
              },
            ],
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      });
      const nonPlainMixedSummary = await getRewardsHubSummary({
        publicClient: nonPlainMixedReader,
        userId: null,
      });
      assert.equal(nonPlainMixedSummary.ok, true);
      assert.equal(nonPlainMixedSummary.degraded, true);
      assert.equal(nonPlainMixedSummary.epochDegraded, false);
      assert.equal(nonPlainMixedSummary.questsDegraded, true);
      assert.equal(
        nonPlainMixedSummary.quests.length,
        DEFAULT_QUEST_CATALOG.length
      );

      // Throwing column getter on a plain row is skipped while mapping remaining valid plain rows
      const mixedReader = makeMockReader((table) => {
        if (table === 'quest_definitions') {
          return {
            data: [
              makeThrowingPropRecord('title_en', { code: 'bad' }),
              {
                code: 'weekly_verified_review',
                cadence: 'weekly',
                title_en: 'Valid quest',
                target_count: 2,
                xp_reward: 150,
              },
            ],
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      });
      const mixedSummary = await getRewardsHubSummary({
        publicClient: mixedReader,
        userId: null,
      });
      assert.equal(mixedSummary.degraded, false);
      assert.equal(mixedSummary.quests.length, 1);
      assert.equal(mixedSummary.quests[0]?.title, 'Valid quest');
    });

    it('handles malformed, sparse, and throwing rows in reviewer_profile_bindings without throwing', async () => {
      const badPayloads: unknown[] = [
        [null],
        new Array(1),
        makeThrowingElementArray(),
        [Object.create({ profile_id: 'proto-prof' })],
        [makeThrowingPropRecord('profile_id')],
        [{}],
      ];

      for (const badData of badPayloads) {
        const authedReader = makeMockReader((table) => {
          if (table === 'reviewer_profile_bindings') {
            return { data: badData, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });
        const summary = await getRewardsHubSummary({
          publicClient: makeHealthyPublicReader(),
          rateClient: authedReader,
          userId: VALID_USER_UUID,
        });
        assert.equal(summary.ok, true);
        assert.equal(summary.degraded, true);
        assert.equal(summary.questsDegraded, true);
        assert.equal(summary.account, null);
      }
    });

    it('handles malformed, sparse, and throwing rows in reviewer_profiles, reward_accounts, profile_quests, and reward_ledger', async () => {
      const tableCases: ReadonlyArray<{
        readonly table:
          | 'reviewer_profiles'
          | 'reward_accounts'
          | 'profile_quests'
          | 'reward_ledger';
        readonly payloads: unknown[];
        readonly expectQuestsDegraded: boolean;
      }> = [
        {
          table: 'reviewer_profiles',
          payloads: [
            [null],
            new Array(1),
            makeThrowingElementArray(),
            [Object.create({ rank_tier: 'diamond', trust_xp: 9999 })],
            [makeThrowingPropRecord('trust_xp', { rank_tier: 'gold' })],
            [makeThrowingPropRecord('energy_reset_at', { trust_xp: 100 })],
          ],
          expectQuestsDegraded: false,
        },
        {
          table: 'reward_accounts',
          payloads: [
            [null],
            new Array(1),
            makeThrowingElementArray(),
            [Object.create({ balance_rate: 999 })],
            [makeThrowingPropRecord('balance_rate')],
            [makeThrowingPropRecord('locked_stake_rate', { balance_rate: 10 })],
          ],
          expectQuestsDegraded: false,
        },
        {
          table: 'profile_quests',
          payloads: [
            [null],
            new Array(2),
            makeThrowingElementArray(),
            [
              Object.create({
                quest_code: 'weekly_verified_review',
                progress: 1,
              }),
            ],
            [makeThrowingPropRecord('quest_code', { progress: 1 })],
            [
              makeThrowingPropRecord('progress', {
                quest_code: 'weekly_verified_review',
              }),
            ],
            [
              makeThrowingPropRecord('completed_at', {
                quest_code: 'weekly_verified_review',
                progress: 1,
              }),
            ],
          ],
          expectQuestsDegraded: true,
        },
        {
          table: 'reward_ledger',
          payloads: [
            [null],
            new Array(2),
            makeThrowingElementArray(),
            [Object.create({ id: 'l1', entry_type: 'quest', delta_rate: 5 })],
            [makeThrowingPropRecord('entry_type', { id: 'l1' })],
            [makeThrowingPropRecord('delta_rate', { id: 'l1' })],
            [
              {
                id: 'l-meta-boom',
                created_at: '2026-12-10T00:00:00Z',
                entry_type: 'quest',
                delta_rate: 5,
                metadata: makeThrowingPropRecord('description'),
              },
            ],
          ],
          expectQuestsDegraded: false,
        },
      ];

      for (const tc of tableCases) {
        for (const badData of tc.payloads) {
          const authedReader = makeMockReader((table) => {
            if (table === 'reviewer_profile_bindings') {
              return {
                data: [{ profile_id: 'prof-safe-1' }],
                error: null,
                status: 200,
              };
            }
            if (table === tc.table) {
              return { data: badData, error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          });

          const summary = await getRewardsHubSummary({
            publicClient: makeHealthyPublicReader(),
            rateClient: authedReader,
            userId: VALID_USER_UUID,
          });
          assert.equal(summary.ok, true);
          assert.equal(
            summary.degraded,
            true,
            `${tc.table} malformed row must mark degraded`
          );
          assert.equal(summary.epochDegraded, false);
          assert.equal(summary.questsDegraded, tc.expectQuestsDegraded);
        }
      }
    });

    it('ignores inherited Object.prototype properties on plain row objects', async () => {
      const proto = Object.prototype as Record<string, unknown>;
      Object.defineProperty(proto, 'profile_id', {
        value: 'polluted-profile',
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, 'cap_rate', {
        value: 999999,
        configurable: true,
        writable: true,
      });
      try {
        const publicReader = makeMockReader((table) => {
          if (table === 'reward_epochs') {
            return { data: [{ epoch_key: '2026-W51' }], error: null };
          }
          return { data: [], error: null };
        });
        const authedReader = makeMockReader((table) => {
          if (table === 'reviewer_profile_bindings') {
            return { data: [{}], error: null };
          }
          return { data: [], error: null };
        });
        const summary = await getRewardsHubSummary({
          publicClient: publicReader,
          rateClient: authedReader,
          userId: VALID_USER_UUID,
        });
        // cap_rate must NOT come from Object.prototype; falls back to DEFAULT_REWARD_EPOCH.poolRate
        assert.equal(summary.epoch.poolRate, DEFAULT_REWARD_EPOCH.poolRate);
        // profile_id must NOT come from Object.prototype; binding row has no own profile_id -> degraded
        assert.equal(summary.degraded, true);
        assert.equal(summary.account, null);
      } finally {
        delete proto.profile_id;
        delete proto.cap_rate;
      }
    });
  });

  describe('GET /api/v1/rate/rewards/summary auth.getUser envelope hardening', () => {
    type RouteGetFn = (request: NextRequest) => Promise<Response>;
    type ModuleLoader = {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };

    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    let routeGet: RouteGetFn;
    let nextAuthGetUser: () => Promise<unknown> = async () => ({
      data: { user: null },
      error: null,
    });
    let nextSchemaReturn: unknown = makeMockReader(() => ({
      data: [],
      error: null,
    }));
    let throwOnFirstSummaryCall = false;
    let capturedAuthArgs: Array<{
      readonly userId: string | null | undefined;
      readonly hasRateClient: boolean;
    }> = [];

    before(async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

      mod._load = function patchedLoad(req, parent, isMain) {
        if (req === '@supabase/supabase-js') {
          return {
            createClient: () => ({
              auth: {
                getUser: () => nextAuthGetUser(),
              },
              schema: () => nextSchemaReturn,
            }),
          };
        }
        if (req === '@/server/rate/rewards-hub') {
          return {
            getRewardsHubSummary: async (opts?: {
              userId?: string | null;
              rateClient?: RewardsSchemaReader | null;
              publicClient?: RewardsSchemaReader | null;
            }) => {
              capturedAuthArgs.push({
                userId: opts?.userId,
                hasRateClient: Boolean(opts?.rateClient),
              });
              if (throwOnFirstSummaryCall) {
                throwOnFirstSummaryCall = false;
                throw new Error('simulated summary failure');
              }
              return getRewardsHubSummary({
                userId: opts?.userId ?? null,
                rateClient: opts?.rateClient ?? null,
                publicClient:
                  opts?.publicClient !== undefined
                    ? opts.publicClient
                    : makeHealthyPublicReader(),
              });
            },
          };
        }
        return origLoad.call(this, req, parent, isMain);
      };

      const routeMod =
        await import('../../../app/api/v1/rate/rewards/summary/route');
      routeGet = routeMod.GET as RouteGetFn;
    });

    after(() => {
      mod._load = origLoad;
      if (prevUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      }
      if (prevAnon === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
      }
    });

    it('fails closed to unauthenticated on malformed, non-plain, throwing, error, and non-UUID auth envelopes', async () => {
      const badAuthCases: ReadonlyArray<{
        readonly label: string;
        readonly fn: () => Promise<unknown>;
      }> = [
        { label: 'null envelope', fn: async () => null },
        { label: 'undefined envelope', fn: async () => undefined },
        { label: 'array envelope', fn: async () => [] },
        { label: 'Date envelope', fn: async () => new Date() },
        {
          label: 'non-plain prototype envelope',
          fn: async () =>
            Object.create({
              data: { user: { id: VALID_USER_UUID } },
              error: null,
            }),
        },
        {
          label: 'throwing error getter',
          fn: async () =>
            makeThrowingPropRecord('error', {
              data: { user: { id: VALID_USER_UUID } },
            }),
        },
        {
          label: 'throwing data getter',
          fn: async () => makeThrowingPropRecord('data', { error: null }),
        },
        {
          label: 'truthy error object with valid user',
          fn: async () => ({
            data: { user: { id: VALID_USER_UUID } },
            error: { message: 'token expired' },
          }),
        },
        {
          label: 'truthy boolean error',
          fn: async () => ({
            data: { user: { id: VALID_USER_UUID } },
            error: true,
          }),
        },
        {
          label: 'non-null false error',
          fn: async () => ({
            data: { user: { id: VALID_USER_UUID } },
            error: false,
          }),
        },
        {
          label: 'non-plain data object',
          fn: async () => ({
            data: Object.create({ user: { id: VALID_USER_UUID } }),
            error: null,
          }),
        },
        {
          label: 'throwing user getter',
          fn: async () => ({
            data: makeThrowingPropRecord('user'),
            error: null,
          }),
        },
        {
          label: 'non-plain user object',
          fn: async () => ({
            data: { user: Object.create({ id: VALID_USER_UUID }) },
            error: null,
          }),
        },
        {
          label: 'throwing user.id getter',
          fn: async () => ({
            data: { user: makeThrowingPropRecord('id') },
            error: null,
          }),
        },
        {
          label: 'non-UUID user.id',
          fn: async () => ({
            data: { user: { id: 'not-a-uuid' } },
            error: null,
          }),
        },
        {
          label: 'whitespace-padded UUID user.id',
          fn: async () => ({
            data: { user: { id: ` ${VALID_USER_UUID} ` } },
            error: null,
          }),
        },
        {
          label: 'numeric user.id',
          fn: async () => ({
            data: { user: { id: 12345 } },
            error: null,
          }),
        },
        {
          label: 'getUser rejects',
          fn: async () => {
            throw new Error('auth service unreachable');
          },
        },
      ];

      for (const tc of badAuthCases) {
        capturedAuthArgs = [];
        nextAuthGetUser = tc.fn;
        nextSchemaReturn = makeMockReader(() => ({ data: [], error: null }));

        const res = await routeGet(
          new NextRequest('https://rate.vn/api/v1/rate/rewards/summary', {
            headers: { Authorization: 'Bearer fake.jwt.token' },
          })
        );
        assert.equal(res.status, 200, `${tc.label}: status must be 200`);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store',
          `${tc.label}: Cache-Control must remain private, no-store`
        );
        assert.equal(
          res.headers.get('vary'),
          'Cookie, Authorization',
          `${tc.label}: Vary must remain Cookie, Authorization`
        );
        const body = (await res.json()) as {
          ok: boolean;
          authenticated: boolean;
          account: unknown;
        };
        assert.equal(body.ok, true, `${tc.label}: ok must be true`);
        assert.equal(
          body.authenticated,
          false,
          `${tc.label}: must fail closed to unauthenticated`
        );
        assert.equal(body.account, null);
        assert.deepEqual(capturedAuthArgs, [
          { userId: null, hasRateClient: false },
        ]);
      }
    });

    it('fails closed when client.schema("rate") returns null', async () => {
      capturedAuthArgs = [];
      nextAuthGetUser = async () => ({
        data: { user: { id: VALID_USER_UUID } },
        error: null,
      });
      nextSchemaReturn = null;

      const res = await routeGet(
        new NextRequest('https://rate.vn/api/v1/rate/rewards/summary', {
          headers: { Authorization: 'Bearer fake.jwt.token' },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('vary'), 'Cookie, Authorization');
      const body = (await res.json()) as { authenticated: boolean };
      assert.equal(body.authenticated, false);
      assert.deepEqual(capturedAuthArgs, [
        { userId: null, hasRateClient: false },
      ]);
    });

    it('accepts valid plain and null-prototype auth envelopes with UUID user.id', async () => {
      const nullProtoUser = Object.create(null) as Record<string, unknown>;
      nullProtoUser.id = VALID_USER_UUID;
      const nullProtoData = Object.create(null) as Record<string, unknown>;
      nullProtoData.user = nullProtoUser;
      const nullProtoEnv = Object.create(null) as Record<string, unknown>;
      nullProtoEnv.data = nullProtoData;
      nullProtoEnv.error = null;

      for (const envelope of [
        { data: { user: { id: VALID_USER_UUID } }, error: null },
        nullProtoEnv,
      ]) {
        capturedAuthArgs = [];
        nextAuthGetUser = async () => envelope;
        nextSchemaReturn = makeMockReader(() => ({ data: [], error: null }));

        const res = await routeGet(
          new NextRequest('https://rate.vn/api/v1/rate/rewards/summary', {
            headers: { Authorization: 'Bearer fake.jwt.token' },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(res.headers.get('vary'), 'Cookie, Authorization');
        const body = (await res.json()) as {
          ok: boolean;
          authenticated: boolean;
        };
        assert.equal(body.ok, true);
        assert.equal(body.authenticated, true);
        assert.deepEqual(capturedAuthArgs, [
          { userId: VALID_USER_UUID, hasRateClient: true },
        ]);
      }
    });

    it('keeps Cache-Control: private, no-store and Vary on fallback error path', async () => {
      capturedAuthArgs = [];
      throwOnFirstSummaryCall = true;
      nextAuthGetUser = async () => ({
        data: { user: { id: VALID_USER_UUID } },
        error: null,
      });
      nextSchemaReturn = makeMockReader(() => ({ data: [], error: null }));

      const res = await routeGet(
        new NextRequest('https://rate.vn/api/v1/rate/rewards/summary', {
          headers: { Authorization: 'Bearer fake.jwt.token' },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('vary'), 'Cookie, Authorization');
      const body = (await res.json()) as {
        ok: boolean;
        authenticated: boolean;
        degraded: boolean;
      };
      assert.equal(body.ok, true);
      assert.equal(body.authenticated, false);
      assert.equal(body.degraded, true);
    });
  });
});
