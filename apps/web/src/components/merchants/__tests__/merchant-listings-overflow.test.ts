import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MerchantListingsOverflow, {
  MerchantListingsOverflowErrorBanner,
  navigateMerchantOverflowPage,
  resolveOverflowErrorCopy,
  type ApiListingItem,
} from '../MerchantListingsOverflow';

const WEB_ROOT = resolve(import.meta.dirname, '../../../..');

function createHarness(
  fetchImpl: typeof fetch,
  overrides: { totalPages?: number; pageSize?: number; locale?: string } = {}
) {
  let page = 1;
  let loadingPage: number | null = null;
  let pages: Readonly<Record<number, readonly ApiListingItem[]>> = {};
  let failedPages: Readonly<Record<number, boolean>> = {};
  const inFlightPages = new Set<number>();

  const navigate = (nextPage: number) =>
    navigateMerchantOverflowPage(nextPage, {
      merchantId: 'shop-1',
      locale: overrides.locale ?? 'vi',
      totalPages: overrides.totalPages ?? 3,
      pageSize: overrides.pageSize ?? 10,
      pages,
      loadingPage,
      inFlightPages,
      setPage: (next) => {
        page = next;
      },
      setLoadingPage: (updater) => {
        loadingPage =
          typeof updater === 'function' ? updater(loadingPage) : updater;
      },
      setPages: (updater) => {
        pages = updater(pages);
      },
      setFailedPages: (updater) => {
        failedPages = updater(failedPages);
      },
      fetchImpl,
    });

  return {
    navigate,
    getState: () => ({
      page,
      loadingPage,
      pages,
      failedPages,
      inFlightSize: inFlightPages.size,
    }),
  };
}

describe('MerchantListingsOverflow duplicate-click guard and inline retry (DOS/Rate#4309)', () => {
  it('ignores duplicate clicks while the target page is already loading', async () => {
    let fetchCalls = 0;
    let resolveFetch!: (res: Response) => void;
    const harness = createHarness(async () => {
      fetchCalls += 1;
      return new Promise<Response>((resolvePromise) => {
        resolveFetch = resolvePromise;
      });
    });

    const first = harness.navigate(2);
    assert.equal(fetchCalls, 1);
    assert.equal(harness.getState().loadingPage, 2);

    // Clicking the currently loading page again must not issue a second request.
    const secondResult = await harness.navigate(2);
    assert.equal(secondResult, 'in-flight');
    assert.equal(fetchCalls, 1);
    assert.equal(harness.getState().loadingPage, 2);

    resolveFetch(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            listings: [
              { id: 'item-11', title: 'Phone 11', price_current: 11_000_000 },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    assert.equal(await first, 'loaded');
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().inFlightSize, 0);
    assert.equal(harness.getState().pages[2]?.length, 1);

    // Subsequent clicks on an already cached page skip fetch too.
    assert.equal(await harness.navigate(2), 'cached');
    assert.equal(fetchCalls, 1);
  });

  it('tracks fetch failures (HTTP 500, invalid JSON, network error) and recovers on retry', async () => {
    let attempt = 0;
    const harness = createHarness(async (input) => {
      attempt += 1;
      const url = String(input);
      if (attempt === 1) {
        return new Response(JSON.stringify({ ok: false }), { status: 500 });
      }
      if (attempt === 2) {
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 3) {
        throw new Error('offline');
      }
      assert.match(url, /offset=10&limit=10/);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            listings: [
              {
                id: 'item-11',
                title: 'Recovered Phone',
                price_current: 9_500_000,
                url: 'https://shopee.vn/item-11',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    // 1. HTTP 500 -> failed state recorded
    assert.equal(await harness.navigate(2), 'failed');
    assert.equal(harness.getState().page, 2);
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().failedPages[2], true);
    assert.equal(Object.hasOwn(harness.getState().pages, 2), false);

    // 2. Malformed response -> stays failed
    assert.equal(await harness.navigate(2), 'failed');
    assert.equal(harness.getState().failedPages[2], true);

    // 3. Network rejection -> stays failed
    assert.equal(await harness.navigate(2), 'failed');
    assert.equal(harness.getState().failedPages[2], true);

    // 4. Retry succeeds -> clears failed flag and caches items
    assert.equal(await harness.navigate(2), 'loaded');
    assert.equal(harness.getState().failedPages[2], undefined);
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().pages[2]?.[0]?.title, 'Recovered Phone');
    assert.equal(attempt, 4);
  });

  it('renders localized vi/en retry banners and keeps locale json keys in parity', () => {
    const viLocale = JSON.parse(
      readFileSync(resolve(WEB_ROOT, 'locales/vi.json'), 'utf8')
    ) as { merchants: Record<string, string> };
    const enLocale = JSON.parse(
      readFileSync(resolve(WEB_ROOT, 'locales/en.json'), 'utf8')
    ) as { merchants: Record<string, string> };

    assert.ok(viLocale.merchants.paginationLoadError);
    assert.ok(viLocale.merchants.paginationRetry);
    assert.ok(enLocale.merchants.paginationLoadError);
    assert.ok(enLocale.merchants.paginationRetry);

    const viCopy = resolveOverflowErrorCopy('vi');
    const enCopy = resolveOverflowErrorCopy('en');
    assert.equal(viCopy.loadError, viLocale.merchants.paginationLoadError);
    assert.equal(viCopy.retry, viLocale.merchants.paginationRetry);
    assert.equal(enCopy.loadError, enLocale.merchants.paginationLoadError);
    assert.equal(enCopy.retry, enLocale.merchants.paginationRetry);

    const viBannerHtml = renderToStaticMarkup(
      React.createElement(MerchantListingsOverflowErrorBanner, {
        loadError: viCopy.loadError,
        retry: viCopy.retry,
        onRetry: () => {},
      })
    );
    assert.match(viBannerHtml, /role="alert"/);
    assert.match(
      viBannerHtml,
      /data-testid="merchant-listings-overflow-error"/
    );
    assert.match(
      viBannerHtml,
      /data-testid="merchant-listings-overflow-retry"/
    );
    assert.ok(viBannerHtml.includes(viCopy.loadError));
    assert.ok(viBannerHtml.includes(viCopy.retry));

    const enBannerHtml = renderToStaticMarkup(
      React.createElement(MerchantListingsOverflowErrorBanner, {
        loadError: enCopy.loadError,
        retry: enCopy.retry,
        onRetry: () => {},
      })
    );
    assert.ok(enBannerHtml.includes(enCopy.loadError));
    assert.ok(enBannerHtml.includes(enCopy.retry));

    const pagerHtml = renderToStaticMarkup(
      React.createElement(MerchantListingsOverflow, {
        merchantId: 'shop-1',
        locale: 'en',
        totalListings: 24,
        pageSize: 10,
        navAriaLabel: enLocale.merchants.paginationNavAria!,
        prevLabel: enLocale.merchants.paginationPrev!,
        nextLabel: enLocale.merchants.paginationNext!,
        verifySourceLabel: enLocale.merchants.verifySourceBtn!,
        summaryTemplate: enLocale.merchants.paginationSummary!,
        loadErrorLabel: enLocale.merchants.paginationLoadError,
        retryLabel: enLocale.merchants.paginationRetry,
      })
    );
    assert.match(pagerHtml, /data-testid="merchant-listings-pagination"/);
    assert.ok(!pagerHtml.includes('merchant-listings-overflow-error'));
  });
});
