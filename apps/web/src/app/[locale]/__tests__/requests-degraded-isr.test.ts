import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, describe, it } from 'node:test';
import React from 'react';
import { RateDataUnavailableError } from '@/lib/rate-api';

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

type RequestsPage = (props: {
  params: Promise<{ locale: string }>;
}) => Promise<React.ReactNode>;

const mod = Module as unknown as ModuleLoader;
const origLoad = mod._load;
const passThrough = {
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
};

let state = { schemaReady: true, degraded: false };
let RequestsPageComponent: RequestsPage;

const render = (locale: string) =>
  RequestsPageComponent({ params: Promise.resolve({ locale }) });

describe('/[locale]/requests ISR guard for partial reads', () => {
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
        req === '@/components/requests/LazyReviewRequestsClient'
      ) {
        return passThrough;
      }
      if (req === '@/server/rate') {
        return { getCachedPopulatedCategorySlugs: async () => [] };
      }
      if (req === '@/server/rate/review-requests') {
        return {
          listReviewRequests: async () => ({
            ok: true,
            requests: [],
            totalOpenCount: 0,
            topRespondents: [],
            sort: 'hot',
            ...state,
          }),
          isReviewRequestsWriteAvailable: async () => true,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    const page = await import('../requests/page');
    RequestsPageComponent = page.default as RequestsPage;
  });

  after(() => {
    mod._load = origLoad;
  });

  for (const locale of ['vi', 'en']) {
    it(`[${locale}] throws RateDataUnavailableError on a partial read`, async () => {
      state = { schemaReady: true, degraded: true };
      await assert.rejects(
        render(locale),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    it(`[${locale}] renders a healthy read`, async () => {
      state = { schemaReady: true, degraded: false };
      assert.ok(React.isValidElement(await render(locale)));
    });

    it(`[${locale}] still renders when the schema is not ready`, async () => {
      state = { schemaReady: false, degraded: true };
      assert.ok(React.isValidElement(await render(locale)));
    });
  }
});
