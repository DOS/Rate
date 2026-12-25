import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, describe, it } from 'node:test';
import React from 'react';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  getRewardsHubSummary,
  type RewardsQueryBuilder,
  type RewardsQueryResult,
  type RewardsSchemaReader,
} from '@/server/rate/rewards-hub';

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

type RewardsPageFn = (props: {
  params: Promise<{ locale: string }>;
}) => Promise<React.ReactNode>;

const mod = Module as unknown as ModuleLoader;
const origLoad = mod._load;
const passThrough = {
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
};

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

let currentPublicClient: RewardsSchemaReader | null = null;
let RewardsPageComponent: RewardsPageFn;

const render = (locale: string) =>
  RewardsPageComponent({ params: Promise.resolve({ locale }) });

describe('/[locale]/rewards ISR guard for transient DB degradation', () => {
  before(async () => {
    mod._load = function patchedLoad(req, parent, isMain) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (
        req === '../components/page-shell' ||
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/rewards/LazyRewardsHubClient'
      ) {
        return passThrough;
      }
      if (req === '@/components/rewards/RewardsHub.module.css') {
        const cssProxy = new Proxy<Record<string, string>>(
          {},
          {
            get: (_target, prop) =>
              typeof prop === 'string' ? prop : undefined,
          }
        );
        return { __esModule: true, default: cssProxy };
      }
      if (req === '@/server/rate') {
        return { getCachedPopulatedCategorySlugs: async () => [] };
      }
      if (req === '@/server/rate/rewards-hub') {
        return {
          getRewardsHubSummary: () =>
            getRewardsHubSummary({ publicClient: currentPublicClient }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    const page = await import('../rewards/page');
    RewardsPageComponent = page.default as RewardsPageFn;
  });

  after(() => {
    mod._load = origLoad;
  });

  for (const locale of ['vi', 'en']) {
    it(`[${locale}] renders cleanly on healthy live reads`, async () => {
      currentPublicClient = makeMockReader((table) => {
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
        return { data: [], error: null };
      });
      assert.ok(React.isValidElement(await render(locale)));
    });

    it(`[${locale}] renders defaults cleanly on pre-rollout missing-relation errors`, async () => {
      currentPublicClient = makeMockReader((table) => {
        if (table === 'reward_epochs') {
          return {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
          };
        }
        return {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
        };
      });
      assert.ok(React.isValidElement(await render(locale)));
    });

    it(`[${locale}] throws RateDataUnavailableError when publicClient is unavailable`, async () => {
      currentPublicClient = null;
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    it(`[${locale}] throws RateDataUnavailableError on transient reward_epochs failure`, async () => {
      currentPublicClient = makeMockReader((table) => {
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
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    it(`[${locale}] throws RateDataUnavailableError on transient quest_definitions failure`, async () => {
      currentPublicClient = makeMockReader((table) => {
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
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    it(`[${locale}] throws RateDataUnavailableError on pooler/column errors containing "does not exist" and malformed null data`, async () => {
      currentPublicClient = makeMockReader((table) => {
        if (table === 'reward_epochs') {
          return {
            data: null,
            error: {
              code: '26000',
              message: 'prepared statement "pgrst_1" does not exist',
            },
          };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      currentPublicClient = makeMockReader(() => ({
        data: null,
        error: null,
      }));
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });
  }
});
