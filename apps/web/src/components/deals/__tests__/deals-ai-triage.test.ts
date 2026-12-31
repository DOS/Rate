import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { BuyOrWaitResult, BuyOrWaitVerdict } from '@/lib/buy-or-wait';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar-client';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  consumeAssistantPendingPrompt,
  openAssistantWithPrompt,
  resetAssistantStoreForTests,
} from '@/components/assistant/LazyAssistantHost';
import type { WatchlistItem } from '../../watchlist/watchlist-store';
import DealFinderSsrFacade from '../DealFinderSsrFacade';
import DealFinderWorkspace from '../DealFinderWorkspace';
import DealsAiTriage, {
  buildDealsTriageCacheKey,
  buildDealsTriageClawPrompt,
  buildTriageWatchlistItem,
  clampTriageConcurrency,
  DEALS_TRIAGE_CLAW_PROMPT_MAX_LEN,
  DEALS_TRIAGE_MAX_CONCURRENCY,
  DEALS_TRIAGE_MAX_ITEMS,
  formatTriageDeltaVsPriorFloor,
  isBulkAutoWatchCandidate,
  parseBuyOrWaitResponse,
  partitionTriageDeals,
  persistTriageWatchItems,
  rankTriageDeals,
  resolveEvaluatedPriceVnd,
  resolveTriageWatchTargetPrice,
  runBoundedDealsTriageBatch,
  selectFailedTriageEntries,
  summarizeTriageVerdicts,
  type TriageInFlightEntry,
} from '../DealsAiTriage';
import LazyDealsAiTriage from '../LazyDealsAiTriage';
import {
  resolveDealsAiTriageCopy,
  resolveDealsAiTriageLocale,
} from '../deals-ai-triage-copy';

const here = dirname(fileURLToPath(import.meta.url));
const copyPath = join(here, '..', 'deals-ai-triage-copy.ts');
const triagePath = join(here, '..', 'DealsAiTriage.tsx');
const lazyTriagePath = join(here, '..', 'LazyDealsAiTriage.tsx');
const facadePath = join(here, '..', 'DealFinderSsrFacade.tsx');
const workspacePath = join(here, '..', 'DealFinderWorkspace.tsx');

const EM_EN_DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;
const EXPORT_CONTROL_RE = /\b(export\s+(csv|json|markdown)|csv|xlsx)\b/i;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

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

function renderWithProviders(
  node: React.ReactElement,
  locale: 'vi' | 'en' = 'en'
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: pickClientMessages(localeCatalogs[locale], 'deals'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        node
      )
    )
  );
}

function makeRadarDeal(
  slug: string,
  overrides: Partial<CrossPlatformDealRadarItem> = {}
): CrossPlatformDealRadarItem {
  return {
    id: `deal-${slug}`,
    verdict: 'genuine_all_time_low',
    verdictBadgeVi: 'Lowest verified',
    productSlug: slug,
    productName: `Product ${slug}`,
    brand: 'TestBrand',
    categorySlug: 'smartphones',
    productHref: `/smartphones/${slug}`,
    imageUrl: null,
    platform: 'shopee',
    merchantId: 'm-1',
    merchantName: 'Official Store',
    isOfficialMall: true,
    merchantRiskScore: 5,
    priceCurrent: 15_000_000,
    priceOriginal: 18_000_000,
    marketMedianPrice: 17_000_000,
    marketMinPrice: 15_000_000,
    marketMaxPrice: 19_000_000,
    savingsVsMedianVnd: 2_000_000,
    savingsVsMedianPct: 11.8,
    marketOfferCount: 6,
    claimedDiscountPct: 16.7,
    fakeMarkupPct: 0,
    jreviewsScore10: 8.8,
    offerUrl: `https://shopee.vn/${slug}`,
    explanationVi: 'Verified below median',
    ...overrides,
  };
}

function makeAdvice(
  slug: string,
  verdict: BuyOrWaitVerdict,
  overrides: Partial<BuyOrWaitResult> = {}
): BuyOrWaitResult {
  return {
    slug,
    locale: 'en',
    currency: 'VND',
    verdict,
    dataStatus: overrides.insufficientData ? 'insufficient_data' : 'ok',
    insufficientData: false,
    confidence: 82,
    confidenceBand: 'high',
    suggestedTargetPriceVnd: 14_500_000,
    reasons: ['Price sits near verified 30-day low.'],
    signals: {
      omnibusStatus: 'omnibus_30d_certified',
      omnibusVerdict: 'verified_omnibus_reduction',
      isOmnibusCertified: true,
      observedSpanDays: 45,
      validObservationCount: 20,
      percentile90d: 12,
      cycle90dSignal: 'buy_now_floor',
      lowestInStockPriceVnd: 15_000_000,
      claimedOriginalPriceVnd: 18_000_000,
      priorFloorPriceVnd: 16_000_000,
      low90dVnd: 14_800_000,
      high90dVnd: 19_000_000,
      median90dVnd: 17_000_000,
      deltaVsPriorFloorPct: -6.3,
      claimedVsPriorFloorMarkupPct: 12.5,
      trustedOfferCount: 3,
      inStockOfferCount: 6,
      outOfStockOfferCount: 0,
      reviewTrustStatus: 'verified',
      reviewAuthenticPct: 88,
      reviewTotalAnalyzed: 40,
      stockCount: 6,
      windowTruncated: false,
    },
    observedAt: '2026-12-28T00:00:00.000Z',
    canonicalUrl: `https://rate.vn/smartphones/${slug}`,
    ...overrides,
  };
}

function makeRadarPayload(
  genuineDeals: CrossPlatformDealRadarItem[]
): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-28T00:00:00.000Z',
    categoryFilter: 'all',
    totalOffersAnalyzed: 240,
    totalClustersAnalyzed: 40,
    totalMerchantsAnalyzed: 10,
    genuineDeals,
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  };
}

describe('Deals AI Timing Triage (DOS/Rate#5995)', () => {
  it('resolves locale and inline vi/en copy with ASCII hyphens and zero /10 ratings', () => {
    assert.equal(resolveDealsAiTriageLocale('en'), 'en');
    assert.equal(resolveDealsAiTriageLocale('en-US'), 'en');
    assert.equal(resolveDealsAiTriageLocale('vi'), 'vi');
    assert.equal(resolveDealsAiTriageLocale('vi-VN'), 'vi');
    assert.equal(resolveDealsAiTriageLocale(undefined), 'vi');

    for (const loc of ['vi', 'en'] as const) {
      const copy = resolveDealsAiTriageCopy(loc);
      const flatStrings = [
        copy.regionLabel,
        copy.eyebrow,
        copy.title,
        copy.subtitle,
        copy.shellHint(4),
        copy.shellHint(0),
        copy.launchCta,
        copy.launchCtaEmpty,
        copy.analyzeBtn,
        copy.reanalyzeBtn,
        copy.cancelBtn,
        copy.analyzingProgress(2, 6),
        copy.progressAriaLabel,
        copy.noEligibleTitle,
        copy.noEligibleBody,
        copy.skippedNotice(2, 1),
        copy.cappedNotice(6, 10),
        copy.partialErrorNotice(2),
        copy.filterAllLabel(6),
        copy.filterGroupLabel,
        copy.summaryGroupLabel,
        ...Object.values(copy.verdictLabels),
        ...Object.values(copy.verdictHints),
        ...Object.values(copy.confidenceBandLabels),
        copy.confidenceChipLabel(82, copy.confidenceBandLabels.high),
        copy.insufficientDataBadge,
        copy.insufficientDataHint,
        copy.cachedBadge,
        copy.currentPriceLabel,
        copy.marketLowPriceLabel,
        copy.radarOfferNote('16.000.000 ₫'),
        copy.suggestedTargetLabel,
        copy.vsPriorFloorLabel,
        copy.deltaNoFloorLabel,
        copy.watchBtn,
        copy.watchingBadge,
        copy.watchFailedNotice,
        copy.watchCapacityFullNotice(50),
        copy.bulkWatchBtn(3),
        copy.bulkWatchDisabledBtn,
        copy.singleWatchDone('Phone X'),
        copy.bulkWatchDone(3),
        copy.bulkWatchPartialFailure(2, 1),
        copy.bulkWatchCapacityPartial(1, 2, 50),
        copy.bulkWatchPartialMixed(1, 1, 1, 50),
        copy.viewItemLink,
        copy.errorItemBadge,
        copy.errorNetwork,
        copy.errorInvalidResponse,
        copy.errorRateLimited,
        copy.errorUnavailable,
        copy.errorNotFound,
        copy.retryBtn,
        copy.retryFailedBtn(2),
        copy.askClawBtn,
        copy.askClawIntro,
        copy.askClawSummary({
          buyNow: 1,
          goodPrice: 2,
          waitForDrop: 1,
          avoidInflated: 0,
          insufficientData: 1,
        }),
        copy.askClawPending,
        copy.askClawInsufficient,
        copy.askClawError,
        copy.askClawMore(3),
        copy.askClawQuestion,
        copy.emptyFilterText,
        copy.loadingChunkText,
        copy.chunkErrorText,
        copy.pendingLabel,
      ];
      for (const str of flatStrings) {
        assert.equal(
          EM_EN_DASH_RE.test(str),
          false,
          `${loc}: dash in "${str}"`
        );
        assert.equal(TEN_POINT_RE.test(str), false, `${loc}: /10 in "${str}"`);
        assert.equal(
          EXPORT_CONTROL_RE.test(str),
          false,
          `${loc}: export control wording in "${str}"`
        );
      }
    }
    assert.equal(
      resolveDealsAiTriageCopy('en').launchCta,
      'Analyze top deals with AI'
    );
  });

  it('partitions deals: skips non-retail, PCT, hostile slugs, duplicates, and caps at 6', () => {
    const items: CrossPlatformDealRadarItem[] = [
      makeRadarDeal('phone-1'),
      makeRadarDeal('phone-1'), // duplicate
      makeRadarDeal('bank-deposit', {
        categorySlug: 'bank-savings',
        currency: 'PCT',
        priceCurrent: 5.5,
      }),
      makeRadarDeal('explicit-pct', {
        categorySlug: 'smartphones',
        currency: 'PCT',
        priceCurrent: 4.2,
      }),
      makeRadarDeal('cafe-1', { categorySlug: 'cafes' }),
      makeRadarDeal('bank-org', { categorySlug: 'banks' }),
      makeRadarDeal('place-flag', {
        categorySlug: 'smartphones',
        entityType: 'place',
      } as unknown as Partial<CrossPlatformDealRadarItem>),
      makeRadarDeal('__proto__'),
      makeRadarDeal('../escape'),
      makeRadarDeal('zero-price', { priceCurrent: 0 }),
      makeRadarDeal('phone-2'),
      makeRadarDeal('phone-3'),
      makeRadarDeal('phone-4'),
      makeRadarDeal('phone-5'),
      makeRadarDeal('phone-6'),
      makeRadarDeal('phone-7'),
      makeRadarDeal('phone-8'),
    ];

    const partitioned = partitionTriageDeals(items);
    assert.equal(partitioned.eligible.length, DEALS_TRIAGE_MAX_ITEMS);
    assert.equal(partitioned.totalEligible, 8);
    assert.equal(partitioned.skippedNonRetail, 3);
    assert.equal(partitioned.skippedPct, 2);
    assert.deepEqual(
      partitioned.eligible.map((d) => d.productSlug),
      ['phone-1', 'phone-2', 'phone-3', 'phone-4', 'phone-5', 'phone-6']
    );
  });

  it('clamps concurrency <= 3, caches by slug:locale, and enforces redirect:error', async () => {
    assert.equal(clampTriageConcurrency(10), DEALS_TRIAGE_MAX_CONCURRENCY);
    assert.equal(clampTriageConcurrency(0), 1);
    assert.equal(clampTriageConcurrency(undefined), 3);
    assert.equal(buildDealsTriageCacheKey(' iPhone-16 ', 'en'), 'iphone-16:en');

    const deals = Array.from({ length: 6 }, (_, i) =>
      makeRadarDeal(`deal-${i + 1}`)
    );
    const cache = new Map<string, BuyOrWaitResult>();
    let active = 0;
    let maxActive = 0;
    const requestedUrls: string[] = [];
    const redirectModes: Array<RequestRedirect | undefined> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      redirectModes.push(init?.redirect);
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;

      const parsedUrl = new URL(url, 'https://rate.vn');
      const slug = parsedUrl.searchParams.get('slug') ?? '';
      return new Response(
        JSON.stringify({
          ok: true,
          data: makeAdvice(slug, 'buy_now'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const firstBatch = await runBoundedDealsTriageBatch({
      items: deals,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
      maxConcurrency: 99, // must be clamped to <= 3
    });

    assert.equal(firstBatch.aborted, false);
    assert.equal(maxActive <= 3, true, `max concurrency was ${maxActive}`);
    assert.equal(Object.keys(firstBatch.results).length, 6);
    assert.equal(requestedUrls.length, 6);
    assert.equal(
      redirectModes.every((mode) => mode === 'error'),
      true
    );

    // Second run with same locale hits cache completely (0 extra fetches).
    const cachedBatch = await runBoundedDealsTriageBatch({
      items: deals,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(Object.keys(cachedBatch.results).length, 6);
    assert.equal(requestedUrls.length, 6);

    // Different locale misses cache (slug:vi !== slug:en).
    const viBatch = await runBoundedDealsTriageBatch({
      items: deals.slice(0, 2),
      locale: 'vi',
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(Object.keys(viBatch.results).length, 2);
    assert.equal(requestedUrls.length, 8);
  });

  it('aborts safely, times out hung requests, and handles PCT / error / invalid rows gracefully', async () => {
    const controller = new AbortController();
    const cache = new Map<string, BuyOrWaitResult>();
    const deals = [
      makeRadarDeal('ok-deal'),
      makeRadarDeal('pct-deal'),
      makeRadarDeal('rate-limited'),
      makeRadarDeal('bad-json'),
      makeRadarDeal('mismatch-slug'),
    ];

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      const slug = new URL(url, 'https://rate.vn').searchParams.get('slug');
      if (slug === 'ok-deal') {
        return new Response(
          JSON.stringify({ ok: true, data: makeAdvice(slug, 'good_price') }),
          { status: 200 }
        );
      }
      if (slug === 'pct-deal') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { ...makeAdvice(slug, 'buy_now'), currency: 'PCT' },
          }),
          { status: 200 }
        );
      }
      if (slug === 'rate-limited') {
        return new Response('too many', { status: 429 });
      }
      if (slug === 'bad-json') {
        return new Response('{broken', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: makeAdvice('other-slug', 'buy_now'),
        }),
        { status: 200 }
      );
    };

    const res = await runBoundedDealsTriageBatch({
      items: deals,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
      maxConcurrency: 2,
    });
    assert.equal(res.aborted, false);
    assert.ok(res.results['ok-deal']);
    assert.deepEqual(res.skippedPctSlugs, ['pct-deal']);
    assert.equal(
      res.errors['rate-limited'],
      resolveDealsAiTriageCopy('en').errorRateLimited
    );
    assert.equal(
      res.errors['bad-json'],
      resolveDealsAiTriageCopy('en').errorInvalidResponse
    );
    assert.equal(
      res.errors['mismatch-slug'],
      resolveDealsAiTriageCopy('en').errorInvalidResponse
    );

    // Abort safety before starting.
    controller.abort();
    let calledAfterAbort = false;
    const abortedRes = await runBoundedDealsTriageBatch({
      items: [makeRadarDeal('never-run')],
      locale: 'en',
      cache: new Map(),
      signal: controller.signal,
      fetchImpl: async () => {
        calledAfterAbort = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(abortedRes.aborted, true);
    assert.equal(calledAfterAbort, false);

    // Timeout safety (including a fetchImpl that ignores abort signal and resolves late).
    const timeoutRes = await runBoundedDealsTriageBatch({
      items: [makeRadarDeal('slow-deal')],
      locale: 'en',
      cache: new Map(),
      timeoutMs: 20,
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });
    assert.equal(timeoutRes.aborted, false);
    assert.equal(
      timeoutRes.errors['slow-deal'],
      resolveDealsAiTriageCopy('en').errorNetwork
    );

    const lateCache = new Map<string, BuyOrWaitResult>();
    const lateTimeoutRes = await runBoundedDealsTriageBatch({
      items: [makeRadarDeal('late-deal'), makeRadarDeal('after-late-deal')],
      locale: 'en',
      cache: lateCache,
      maxConcurrency: 1,
      timeoutMs: 15,
      fetchImpl: async (input) => {
        const slug = new URL(
          typeof input === 'string' ? input : input.toString(),
          'https://rate.vn'
        ).searchParams.get('slug');
        if (slug === 'late-deal') {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Response(
            JSON.stringify({ ok: true, data: makeAdvice(slug, 'buy_now') }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: makeAdvice('after-late-deal', 'good_price'),
          }),
          { status: 200 }
        );
      },
    });
    assert.equal(lateTimeoutRes.aborted, false);
    assert.equal(
      lateTimeoutRes.errors['late-deal'],
      resolveDealsAiTriageCopy('en').errorNetwork
    );
    assert.equal(lateCache.has('late-deal:en'), false);
    assert.equal(
      lateTimeoutRes.results['after-late-deal']?.verdict,
      'good_price'
    );

    // Payload parser rejects invalid confidence / verdict / oversized target.
    assert.deepEqual(
      parseBuyOrWaitResponse(
        {
          ok: true,
          data: { ...makeAdvice('x', 'buy_now'), confidence: 150 },
        },
        'x'
      ),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseBuyOrWaitResponse(
        {
          ok: true,
          data: {
            ...makeAdvice('x', 'buy_now'),
            suggestedTargetPriceVnd: -100,
          },
        },
        'x'
      ),
      { kind: 'invalid' }
    );

    // Payload parser normalizes dataStatus:'insufficient_data', strips extra
    // properties, clears suggested target on insufficient data, and sanitizes reasons.
    const dirtyPayload = {
      ok: true,
      data: {
        ...makeAdvice('clean-slug', 'buy_now', {
          dataStatus: 'insufficient_data',
          insufficientData: false,
          suggestedTargetPriceVnd: 12_000_000,
        }),
        reasons: [
          'Good price\u0007 \u2014 verified\u2013floor\n\tnow',
          '   ',
          'r2',
          'r3',
          'r4',
          `r5-${'x'.repeat(300)}`,
          'r6-dropped',
        ],
        canonicalUrl: 'javascript:alert(1)',
        unexpectedField: 'must-be-dropped',
      },
    };
    const parsedClean = parseBuyOrWaitResponse(dirtyPayload, 'clean-slug');
    assert.equal(parsedClean.kind, 'ok');
    if (parsedClean.kind === 'ok') {
      assert.equal(parsedClean.data.insufficientData, true);
      assert.equal(parsedClean.data.dataStatus, 'insufficient_data');
      assert.equal(parsedClean.data.suggestedTargetPriceVnd, null);
      assert.equal(parsedClean.data.canonicalUrl, '');
      assert.equal(Object.hasOwn(parsedClean.data, 'unexpectedField'), false);
      assert.equal(parsedClean.data.reasons.length, 5);
      assert.equal(
        parsedClean.data.reasons[0],
        'Good price - verified-floor now'
      );
      assert.equal(parsedClean.data.reasons[4]!.length <= 240, true);
      for (const reason of parsedClean.data.reasons) {
        assert.equal(EM_EN_DASH_RE.test(reason), false);
      }
    }
  });

  it('prevents aborted in-flight entries from poisoning or deleting immediate re-analyze entries', async () => {
    const sharedInFlight = new Map<string, TriageInFlightEntry>();
    const cache = new Map<string, BuyOrWaitResult>();
    const deals = [makeRadarDeal('race-slug')];
    const firstGate: { resolve?: () => void } = {};
    let firstAborted = false;
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      fetchCalls += 1;
      const callNum = fetchCalls;
      if (callNum === 1) {
        return new Promise<Response>((resolve) => {
          init?.signal?.addEventListener('abort', () => {
            firstAborted = true;
          });
          firstGate.resolve = () => {
            resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  data: makeAdvice('race-slug', 'avoid_inflated'),
                }),
                { status: 200 }
              )
            );
          };
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(
        JSON.stringify({
          ok: true,
          data: makeAdvice('race-slug', 'buy_now'),
        }),
        { status: 200 }
      );
    };

    const controller1 = new AbortController();
    const run1 = runBoundedDealsTriageBatch({
      items: deals,
      locale: 'en',
      cache,
      inFlight: sharedInFlight,
      signal: controller1.signal,
      fetchImpl: mockFetch,
    });

    // Abort run1 before it resolves, then immediately launch run2.
    controller1.abort();
    assert.equal(firstAborted, true);

    const controller2 = new AbortController();
    const run2 = runBoundedDealsTriageBatch({
      items: deals,
      locale: 'en',
      cache,
      inFlight: sharedInFlight,
      signal: controller2.signal,
      fetchImpl: mockFetch,
    });

    const entry2 = sharedInFlight.get('race-slug:en');
    assert.ok(entry2, 'run2 must install its own inFlight entry');
    assert.equal(entry2.controller.signal.aborted, false);

    // Now settle run1 late: its finally must NOT delete run2's inFlight entry.
    firstGate.resolve?.();
    const res1 = await run1;
    assert.equal(res1.aborted, true);
    assert.equal(sharedInFlight.get('race-slug:en'), entry2);

    const res2 = await run2;
    assert.equal(res2.aborted, false);
    assert.equal(res2.results['race-slug']?.verdict, 'buy_now');
    assert.equal(fetchCalls, 2);
    assert.equal(sharedInFlight.has('race-slug:en'), false);
    assert.equal(cache.get('race-slug:en')?.verdict, 'buy_now');
  });

  it('ranks deals by verdict order, confidence, savings, and summarizes buckets', () => {
    const entries = [
      makeRadarDeal('avoid-1', { savingsVsMedianPct: 20 }),
      makeRadarDeal('wait-1', { savingsVsMedianPct: 15 }),
      makeRadarDeal('buy-low-conf', { savingsVsMedianPct: 10 }),
      makeRadarDeal('buy-insufficient', { savingsVsMedianPct: 30 }),
      makeRadarDeal('buy-high-conf', { savingsVsMedianPct: 8 }),
      makeRadarDeal('good-1', { savingsVsMedianPct: 12 }),
      makeRadarDeal('error-1'),
    ];
    const results: Record<string, BuyOrWaitResult> = {
      'avoid-1': makeAdvice('avoid-1', 'avoid_inflated', { confidence: 90 }),
      'wait-1': makeAdvice('wait-1', 'wait_for_drop', { confidence: 70 }),
      'buy-low-conf': makeAdvice('buy-low-conf', 'buy_now', { confidence: 65 }),
      'buy-insufficient': makeAdvice('buy-insufficient', 'buy_now', {
        confidence: 95,
        insufficientData: true,
        suggestedTargetPriceVnd: null,
      }),
      'buy-high-conf': makeAdvice('buy-high-conf', 'buy_now', {
        confidence: 88,
      }),
      'good-1': makeAdvice('good-1', 'good_price', { confidence: 80 }),
    };
    const errors = { 'error-1': 'network failed' };

    const ranked = rankTriageDeals(entries, results, errors);
    const summary = summarizeTriageVerdicts(Object.values(results));
    assert.deepEqual(summary, {
      buy_now: 2,
      good_price: 1,
      wait_for_drop: 1,
      avoid_inflated: 1,
      insufficientData: 1,
      total: 5,
    });

    assert.deepEqual(
      ranked.map((d) => d.productSlug),
      [
        'buy-high-conf',
        'buy-low-conf',
        'good-1',
        'wait-1',
        'avoid-1',
        'buy-insufficient',
        'error-1',
      ]
    );

    assert.equal(formatTriageDeltaVsPriorFloor(-6.3, 'en'), '-6.3%');
    assert.equal(formatTriageDeltaVsPriorFloor(4.2, 'vi'), '+4,2%');
    assert.equal(formatTriageDeltaVsPriorFloor(null, 'en'), null);
  });

  it('confirms watchlist persistence via re-read before reporting success and scopes bulk watch to buy_now', () => {
    const buyNow = makeRadarDeal('buy-1', { priceCurrent: 12_000_000 });
    const buyInsufficient = makeRadarDeal('buy-insuff', {
      priceCurrent: 12_000_000,
    });
    const goodDeal = makeRadarDeal('good-1', { priceCurrent: 10_000_000 });

    const results: Record<string, BuyOrWaitResult> = {
      'buy-1': makeAdvice('buy-1', 'buy_now', {
        suggestedTargetPriceVnd: 11_500_000,
      }),
      'buy-insuff': makeAdvice('buy-insuff', 'buy_now', {
        insufficientData: true,
        suggestedTargetPriceVnd: null,
        signals: {
          ...makeAdvice('buy-insuff', 'buy_now').signals,
          lowestInStockPriceVnd: 12_000_000,
        },
      }),
      'good-1': makeAdvice('good-1', 'good_price', {
        suggestedTargetPriceVnd: 9_600_000,
      }),
    };

    assert.equal(
      isBulkAutoWatchCandidate(buyNow, results['buy-1'], new Set()),
      true
    );
    assert.equal(
      isBulkAutoWatchCandidate(buyNow, results['buy-1'], new Set(['buy-1'])),
      false
    );
    assert.equal(
      isBulkAutoWatchCandidate(
        buyInsufficient,
        results['buy-insuff'],
        new Set()
      ),
      false
    );
    assert.equal(
      isBulkAutoWatchCandidate(goodDeal, results['good-1'], new Set()),
      false
    );

    assert.equal(
      resolveTriageWatchTargetPrice(buyNow, results['buy-1']),
      11_500_000
    );
    assert.equal(
      resolveTriageWatchTargetPrice(buyInsufficient, results['buy-insuff']),
      11_400_000
    );

    // Simulated working storage.
    const stored: WatchlistItem[] = [];
    const okOutcome = persistTriageWatchItems([buyNow], results, 'en', {
      upsertFn: (item) => {
        stored.push(item);
        return [...stored];
      },
      readWatchlistFn: () => [...stored],
    });
    assert.deepEqual(okOutcome.confirmedSlugs, ['buy-1']);
    assert.deepEqual(okOutcome.skippedExistingSlugs, []);
    assert.deepEqual(okOutcome.failedSlugs, []);
    assert.equal(stored[0]?.targetPrice, 11_500_000);
    // Must NOT persist buyer-rating fallback `jreviewsScore10` as `expertScore10`.
    assert.equal(
      Object.hasOwn(stored[0] ?? {}, 'expertScore10'),
      false,
      'must not cache radar jreviewsScore10 as expertScore10'
    );

    // Existing watched item with custom target must NOT be overwritten.
    const customStored: WatchlistItem[] = [
      {
        ...buildTriageWatchlistItem(buyNow, results['buy-1'], 'en'),
        targetPrice: 9_999_000,
      },
    ];
    let upsertCalls = 0;
    const skipOutcome = persistTriageWatchItems([buyNow], results, 'en', {
      upsertFn: (item) => {
        upsertCalls += 1;
        customStored.push(item);
        return [...customStored];
      },
      readWatchlistFn: () => [...customStored],
    });
    assert.equal(upsertCalls, 0);
    assert.deepEqual(skipOutcome.confirmedSlugs, []);
    assert.deepEqual(skipOutcome.skippedExistingSlugs, ['buy-1']);
    assert.equal(customStored[0]?.targetPrice, 9_999_000);

    // Evaluated market-low price overrides mismatched radar offer price.
    const higherRadarOffer = makeRadarDeal('mismatch-price', {
      priceCurrent: 16_500_000,
      jreviewsScore10: 9.1,
    });
    const lowerMarketAdvice = makeAdvice('mismatch-price', 'buy_now', {
      signals: {
        ...makeAdvice('mismatch-price', 'buy_now').signals,
        lowestInStockPriceVnd: 14_900_000,
      },
      suggestedTargetPriceVnd: 14_500_000,
    });
    assert.deepEqual(
      resolveEvaluatedPriceVnd(higherRadarOffer, lowerMarketAdvice),
      { priceVnd: 14_900_000, isMarketLow: true }
    );
    const builtItem = buildTriageWatchlistItem(
      higherRadarOffer,
      lowerMarketAdvice,
      'en'
    );
    assert.equal(builtItem.priceWhenAdded, 14_900_000);
    assert.equal(Object.hasOwn(builtItem, 'expertScore10'), false);

    // Simulated silent storage failure (upsert does not persist -> re-read misses it).
    const failedOutcome = persistTriageWatchItems(
      [buyNow, goodDeal],
      results,
      'en',
      {
        upsertFn: () => [],
        readWatchlistFn: () => [],
      }
    );
    assert.deepEqual(failedOutcome.confirmedSlugs, []);
    assert.deepEqual(failedOutcome.capacitySkippedSlugs, []);
    assert.deepEqual(failedOutcome.failedSlugs, ['buy-1', 'good-1']);

    // 50-item watchlist capacity: existing custom-target alerts are never evicted.
    const existing49: WatchlistItem[] = Array.from({ length: 49 }, (_, i) => ({
      ...buildTriageWatchlistItem(
        makeRadarDeal(`existing-${i + 1}`, { priceCurrent: 10_000_000 }),
        null,
        'en'
      ),
      targetPrice: 8_000_000 + i * 1_000,
    }));
    const capStore: WatchlistItem[] = [...existing49];
    const newCandidates = [
      makeRadarDeal('new-buy-1', { priceCurrent: 12_000_000 }),
      makeRadarDeal('new-buy-2', { priceCurrent: 13_000_000 }),
      makeRadarDeal('new-buy-3', { priceCurrent: 14_000_000 }),
    ];
    const capResults: Record<string, BuyOrWaitResult> = {
      'new-buy-1': makeAdvice('new-buy-1', 'buy_now'),
      'new-buy-2': makeAdvice('new-buy-2', 'buy_now'),
      'new-buy-3': makeAdvice('new-buy-3', 'buy_now'),
    };
    let capUpserts = 0;
    const capOutcome = persistTriageWatchItems(
      newCandidates,
      capResults,
      'en',
      {
        upsertFn: (item) => {
          capUpserts += 1;
          capStore.unshift(item);
          return capStore.slice(0, 50);
        },
        readWatchlistFn: () => [...capStore],
      }
    );
    assert.equal(capUpserts, 1);
    assert.deepEqual(capOutcome.confirmedSlugs, ['new-buy-1']);
    assert.deepEqual(capOutcome.capacitySkippedSlugs, [
      'new-buy-2',
      'new-buy-3',
    ]);
    assert.deepEqual(capOutcome.failedSlugs, []);
    assert.equal(capStore.length, 50);
    // Oldest existing alert (existing-49) and its custom target remain intact.
    const oldestExisting = capStore.find((item) => item.slug === 'existing-49');
    assert.equal(oldestExisting?.targetPrice, 8_048_000);

    // At 50/50 full capacity: 0 inserts, 0 evictions.
    let fullUpserts = 0;
    const fullOutcome = persistTriageWatchItems(
      [newCandidates[1]!, newCandidates[2]!],
      capResults,
      'en',
      {
        upsertFn: () => {
          fullUpserts += 1;
          return [...capStore];
        },
        readWatchlistFn: () => [...capStore],
      }
    );
    assert.equal(fullUpserts, 0);
    assert.deepEqual(fullOutcome.confirmedSlugs, []);
    assert.deepEqual(fullOutcome.capacitySkippedSlugs, [
      'new-buy-2',
      'new-buy-3',
    ]);
    assert.deepEqual(fullOutcome.failedSlugs, []);

    // When initial watchlist read throws, fail closed (never risk silent eviction).
    let throwUpserts = 0;
    const throwOutcome = persistTriageWatchItems([buyNow], results, 'en', {
      upsertFn: () => {
        throwUpserts += 1;
        return [];
      },
      readWatchlistFn: () => {
        throw new Error('storage blocked');
      },
    });
    assert.equal(throwUpserts, 0);
    assert.deepEqual(throwOutcome.confirmedSlugs, []);
    assert.deepEqual(throwOutcome.failedSlugs, ['buy-1']);
  });

  it('renders zero-fetch trigger shell, active triage results, and mounts inside DealFinderWorkspace', () => {
    const deals = [
      makeRadarDeal('phone-a'),
      makeRadarDeal('phone-b', { categorySlug: 'laptops' }),
      makeRadarDeal('bank-1', {
        categorySlug: 'bank-savings',
        currency: 'PCT',
      }),
    ];

    // Lazy shell in en and vi: zero results fetched, CTA matches exact wording.
    const shellEn = renderWithProviders(
      React.createElement(LazyDealsAiTriage, {
        genuineDeals: deals,
        locale: 'en',
      }),
      'en'
    );
    assert.ok(shellEn.includes('data-testid="deals-ai-triage-trigger"'));
    assert.ok(shellEn.includes('data-lazy-section="deals-ai-triage"'));
    assert.ok(shellEn.includes('Analyze top deals with AI'));
    assert.ok(shellEn.includes('min-h-[44px]'));
    assert.equal(
      shellEn.includes('data-testid="deals-ai-triage-results"'),
      false
    );

    const shellVi = renderWithProviders(
      React.createElement(LazyDealsAiTriage, {
        genuineDeals: deals,
        locale: 'vi',
      }),
      'vi'
    );
    assert.ok(shellVi.includes('Phân tích deal hàng đầu bằng AI'));
    assert.ok(shellVi.includes('data-lazy-section="deals-ai-triage"'));

    // Shell with 0 eligible deals disables button.
    const emptyShell = renderWithProviders(
      React.createElement(LazyDealsAiTriage, {
        genuineDeals: [
          makeRadarDeal('bank-only', {
            categorySlug: 'bank-savings',
            currency: 'PCT',
          }),
        ],
        locale: 'en',
      }),
      'en'
    );
    assert.match(emptyShell, /<button[^>]*disabled=""/);

    // Active panel with initial fixture results (including radar vs market-low mismatch).
    const mismatchDeals = [
      makeRadarDeal('phone-a', { priceCurrent: 16_500_000 }),
      ...deals.slice(1),
    ];
    const activeHtml = renderWithProviders(
      React.createElement(DealsAiTriage, {
        genuineDeals: mismatchDeals,
        locale: 'en',
        initialResults: {
          'phone-a': makeAdvice('phone-a', 'buy_now', {
            confidence: 87,
            confidenceBand: 'high',
            suggestedTargetPriceVnd: 14_200_000,
          }),
          'phone-b': makeAdvice('phone-b', 'wait_for_drop', {
            confidence: 52,
            confidenceBand: 'medium',
            insufficientData: true,
            suggestedTargetPriceVnd: null,
          }),
        },
        initialWatchedSlugs: ['phone-a'],
      }),
      'en'
    );
    assert.ok(activeHtml.includes('data-testid="deals-ai-triage-filters"'));
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-filter-buy_now"')
    );
    assert.ok(activeHtml.includes('Market low (in stock)'));
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-radar-note-phone-a"')
    );
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-confidence-phone-a"')
    );
    assert.ok(activeHtml.includes('87% confidence - High'));
    assert.ok(activeHtml.includes('Insufficient data'));
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-insufficient-phone-b"')
    );
    assert.ok(
      activeHtml.includes(
        'data-testid="deals-ai-triage-filter-insufficient_data"'
      )
    );
    assert.ok(activeHtml.includes('Insufficient data (1)'));
    assert.ok(activeHtml.includes('Wait for drop (0)'));
    assert.ok(activeHtml.includes('All (2)'));
    assert.ok(
      activeHtml.includes(
        'Not enough verified price history to score buy timing yet.'
      )
    );
    assert.equal(activeHtml.includes('Above optimal entry zone'), false);
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-watched-phone-a"')
    );
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-watch-phone-b"')
    );
    assert.ok(
      activeHtml.includes('data-testid="deals-ai-triage-skipped-notice"')
    );
    assert.equal(TEN_POINT_RE.test(activeHtml), false);
    assert.equal(EM_EN_DASH_RE.test(activeHtml), false);

    // All-error state keeps filter controls accessible (no stranded empty filter).
    const allErrorHtml = renderWithProviders(
      React.createElement(DealsAiTriage, {
        genuineDeals: [makeRadarDeal('err-a')],
        locale: 'en',
        initialErrors: { 'err-a': 'Rate limit reached.' },
      }),
      'en'
    );
    assert.ok(
      allErrorHtml.includes('data-testid="deals-ai-triage-filter-all"')
    );
    assert.ok(
      allErrorHtml.includes('data-testid="deals-ai-triage-retry-err-a"')
    );

    // Mounted inside DealFinderSsrFacade after genuine deals/fake-sales grid and before shopping-intent strip (DOS/Rate#6936).
    const facadeHtml = renderWithProviders(
      React.createElement(DealFinderSsrFacade, {
        products: [],
        dealRadar: makeRadarPayload(deals),
      }),
      'en'
    );
    const facadeGenuineListIdx = facadeHtml.indexOf(
      'rate-radar-list-title is-good'
    );
    const facadeTriageIdx = facadeHtml.indexOf(
      'data-testid="deals-ai-triage-trigger"'
    );
    const facadeIntentIdx = facadeHtml.indexOf(
      'data-testid="deals-shopping-intent-strip"'
    );
    assert.ok(
      facadeGenuineListIdx > 0,
      'DealFinderSsrFacade must render genuine deals heading'
    );
    assert.ok(
      facadeTriageIdx > facadeGenuineListIdx,
      'LazyDealsAiTriage must mount after genuine deals grid in DealFinderSsrFacade'
    );
    assert.ok(
      facadeIntentIdx > facadeTriageIdx,
      'deals-shopping-intent-strip must mount after LazyDealsAiTriage in DealFinderSsrFacade'
    );
    assert.equal(EM_EN_DASH_RE.test(facadeHtml), false);

    const facadeTrapsOnlyHtml = renderWithProviders(
      React.createElement(DealFinderSsrFacade, {
        products: [],
        dealRadar: makeRadarPayload(deals),
        initialUrlState: { saleMode: 'inflated_presale_warnings' },
      }),
      'en'
    );
    assert.equal(
      facadeTrapsOnlyHtml.includes('data-testid="deals-ai-triage-trigger"'),
      false
    );

    // Mounted inside DealFinderWorkspace after genuine deals grid (DOS/Rate#6936).
    const wsHtml = renderWithProviders(
      React.createElement(DealFinderWorkspace, {
        products: [],
        dealRadar: makeRadarPayload(deals),
      }),
      'en'
    );
    const triageIdx = wsHtml.indexOf('data-testid="deals-ai-triage-trigger"');
    const genuineListIdx = wsHtml.indexOf('rate-radar-list-title is-good');
    assert.ok(
      triageIdx > 0,
      'LazyDealsAiTriage must mount in DealFinderWorkspace'
    );
    assert.ok(
      triageIdx > genuineListIdx,
      'LazyDealsAiTriage must appear after the genuine deals grid so deals sit above the fold'
    );

    // Hidden when campaign filter is inflated_presale_warnings.
    const trapsOnlyHtml = renderWithProviders(
      React.createElement(DealFinderWorkspace, {
        products: [],
        dealRadar: makeRadarPayload(deals),
        initialUrlState: { saleMode: 'inflated_presale_warnings' },
      }),
      'en'
    );
    assert.equal(
      trapsOnlyHtml.includes('data-testid="deals-ai-triage-trigger"'),
      false
    );
  });

  it('enforces static hygiene, lazy decoupling, and fetch hardening guards', () => {
    const copySrc = readFileSync(copyPath, 'utf8');
    const triageSrc = readFileSync(triagePath, 'utf8');
    const lazySrc = readFileSync(lazyTriagePath, 'utf8');
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const workspaceSrc = readFileSync(workspacePath, 'utf8');

    for (const [label, src] of [
      ['deals-ai-triage-copy.ts', copySrc],
      ['DealsAiTriage.tsx', triageSrc],
      ['LazyDealsAiTriage.tsx', lazySrc],
      ['DealFinderSsrFacade.tsx', facadeSrc],
      ['DealFinderWorkspace.tsx', workspaceSrc],
    ] as const) {
      assert.equal(
        EM_EN_DASH_RE.test(src),
        false,
        `${label} must not contain Unicode em/en-dashes`
      );
      assert.equal(
        /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/.test(src),
        false,
        `${label} must not import react-icons`
      );
    }

    assert.ok(facadeSrc.includes('<LazyDealsAiTriage'));
    assert.equal(
      triageSrc.includes('as unknown as BuyOrWaitResult'),
      false,
      'DealsAiTriage must not use unsafe BuyOrWaitResult cast'
    );
    assert.ok(triageSrc.includes('inFlight.get(cacheKey) === inFlightEntry'));
    assert.ok(triageSrc.includes('MAX_WATCHLIST_ITEMS'));

    for (const [label, src] of [
      ['DealsAiTriage.tsx', triageSrc],
      ['LazyDealsAiTriage.tsx', lazySrc],
    ] as const) {
      assert.equal(
        /\bfrom\s+['"]@\/lib\/rate-domain(?:-core|-shell)?['"]/.test(src),
        false,
        `${label} must not import heavy rate-domain modules`
      );
      assert.equal(
        /\bfrom\s+['"]@repo\/shared-data\/rules['"]/.test(src),
        false,
        `${label} must not import @repo/shared-data/rules`
      );
      assert.equal(
        TEN_POINT_RE.test(src),
        false,
        `${label} must not render /10 rating strings`
      );
    }

    // Lazy shell stays zero-fetch and zero-watchlist-store.
    assert.equal(lazySrc.includes('watchlist-store'), false);
    assert.equal(/\bfetch\s*\(/.test(lazySrc), false);
    assert.ok(lazySrc.includes("React.lazy(() => import('./DealsAiTriage'))"));

    // Active panel uses redirect:'error' and bounded JSON response helper.
    assert.ok(triageSrc.includes("redirect: 'error'"));
    assert.ok(triageSrc.includes('readBoundedJsonResponse'));
    assert.ok(triageSrc.includes('cancelUnreadResponseBody'));
    assert.ok(triageSrc.includes('upsertWatchlistItem'));
    assert.ok(triageSrc.includes('getWatchlist'));
    assert.ok(triageSrc.includes('subscribeWatchlist'));
    assert.equal(triageSrc.includes('expertScore10'), false);
    assert.ok(triageSrc.includes("aria-disabled={status === 'running'}"));
    assert.ok(
      triageSrc.includes(
        'runAnalysis(failedEntries, {\n      forceRefresh: true,\n      append: true,\n    })'
      )
    );
    assert.ok(triageSrc.includes('openAssistantWithPrompt(clawPrompt)'));
    assert.ok(
      triageSrc.includes('runtimeSkippedPctSlugs'),
      'DealsAiTriage must track runtime skip_pct slugs to exclude them from DOS Claw prompt'
    );
    assert.equal(
      triageSrc.includes(
        'delete next[slug];\n          }\n          return next;'
      ),
      false,
      'append retries must keep old errors until each slug settles so cancel preserves unfinished failures and focus stays mounted'
    );
  });

  it('scopes bulk retry to failed eligible deals and preserves succeeded results (DOS/Rate#7041)', () => {
    const okDeal = makeRadarDeal('ok-deal');
    const failedOne = makeRadarDeal('failed-1');
    const failedTwo = makeRadarDeal('failed-2');
    const eligible = [okDeal, failedOne, failedTwo];
    const errors: Record<string, string> = {
      'failed-1': 'Rate limit reached.',
      'failed-2': 'Network error.',
      'non-eligible-slug': 'Ignored.',
    };

    const scoped = selectFailedTriageEntries(eligible, errors);
    assert.deepEqual(
      scoped.map((d) => d.productSlug),
      ['failed-1', 'failed-2']
    );

    // Partial error summary renders Retry failed (N) inside error summary banner.
    const partialHtmlEn = renderWithProviders(
      React.createElement(DealsAiTriage, {
        genuineDeals: [okDeal, failedOne, failedTwo],
        locale: 'en',
        initialResults: {
          'ok-deal': makeAdvice('ok-deal', 'buy_now'),
        },
        initialErrors: errors,
      }),
      'en'
    );
    const summaryStart = partialHtmlEn.indexOf(
      'data-testid="deals-ai-triage-error-summary"'
    );
    const retryBtnStart = partialHtmlEn.indexOf(
      'data-testid="deals-ai-triage-retry-failed-btn"'
    );
    assert.ok(summaryStart > 0);
    assert.ok(
      retryBtnStart > summaryStart,
      'Retry failed button must be inside deals-ai-triage-error-summary'
    );
    const retryBtnMatch = partialHtmlEn.match(
      /<button[^>]*data-testid="deals-ai-triage-retry-failed-btn"[^>]*>[\s\S]*?<\/button>/
    );
    assert.ok(retryBtnMatch, 'Retry failed button markup must exist');
    const retryBtnHtml = retryBtnMatch[0];
    assert.match(retryBtnHtml, /type="button"/);
    assert.match(retryBtnHtml, /aria-disabled="false"/);
    assert.match(retryBtnHtml, /min-h-11/);
    assert.match(retryBtnHtml, /sm:min-h-9/);
    assert.match(retryBtnHtml, /aria-disabled:cursor-not-allowed/);
    assert.match(retryBtnHtml, /aria-disabled:opacity-50/);
    assert.match(retryBtnHtml, /Retry failed \(2\)/);
    assert.equal(EM_EN_DASH_RE.test(partialHtmlEn), false);
    assert.equal(TEN_POINT_RE.test(partialHtmlEn), false);

    // Vietnamese label matches count and stays ASCII hyphen-only.
    const partialHtmlVi = renderWithProviders(
      React.createElement(DealsAiTriage, {
        genuineDeals: [failedOne],
        locale: 'vi',
        initialErrors: { 'failed-1': 'Lỗi mạng.' },
      }),
      'vi'
    );
    assert.match(partialHtmlVi, /Thử lại mục lỗi \(1\)/);
    assert.equal(EM_EN_DASH_RE.test(partialHtmlVi), false);
  });

  it('builds bounded sanitized Ask DOS Claw prompt with 5-star ratings and zero /10 (DOS/Rate#7041)', () => {
    const deals: CrossPlatformDealRadarItem[] = [
      makeRadarDeal('phone-pro', {
        productName: 'Phone Pro\u0007 \u2014 8.5/10\uD800',
        priceCurrent: 16_000_000,
        jreviewsScore10: 8.8,
      }),
      makeRadarDeal('laptop-air', {
        productName: 'Laptop Air \u2013 Ultra',
        priceCurrent: 22_000_000,
        jreviewsScore10: 9.0,
      }),
      makeRadarDeal('watch-mini', {
        productName: 'Watch Mini',
        priceCurrent: 5_000_000,
        jreviewsScore10: 0,
      }),
      makeRadarDeal('earbuds-x', {
        productName: 'Earbuds X',
        priceCurrent: 2_500_000,
        jreviewsScore10: 7.4,
      }),
      makeRadarDeal('bank-pct', {
        categorySlug: 'bank-savings',
        currency: 'PCT',
        priceCurrent: 5.5,
      }),
      makeRadarDeal('cafe-org', { categorySlug: 'cafes' }),
      makeRadarDeal('phone-pro'), // duplicate
      makeRadarDeal('../bad-slug'),
    ];
    const resultsBySlug: Record<string, BuyOrWaitResult> = {
      'phone-pro': makeAdvice('phone-pro', 'buy_now', {
        signals: {
          ...makeAdvice('phone-pro', 'buy_now').signals,
          lowestInStockPriceVnd: 15_200_000,
        },
      }),
      'laptop-air': makeAdvice('laptop-air', 'wait_for_drop', {
        insufficientData: true,
        suggestedTargetPriceVnd: null,
      }),
    };
    const errorsBySlug: Record<string, string> = {
      'watch-mini': 'Timeout',
    };

    const promptEn = buildDealsTriageClawPrompt({
      entries: deals,
      resultsBySlug,
      errorsBySlug,
      locale: 'en',
    });
    assert.ok(promptEn);
    assert.ok(promptEn.length <= DEALS_TRIAGE_CLAW_PROMPT_MAX_LEN);
    assert.match(promptEn, /Verdict summary: Buy now 1/);
    assert.match(promptEn, /insufficient data: 1/);
    assert.match(promptEn, /15,200,000/);
    assert.match(promptEn, /★ 4\.4/);
    assert.match(promptEn, /★ 4\.5/);
    assert.doesNotMatch(promptEn, /8\.5\/10/);
    assert.match(promptEn, /Buy now/);
    assert.match(promptEn, /insufficient data/);
    assert.match(promptEn, /check failed/);
    assert.match(promptEn, /not analyzed yet/);
    assert.doesNotMatch(promptEn, /bank-pct/);
    assert.doesNotMatch(promptEn, /cafe-org/);
    assert.doesNotMatch(promptEn, /bad-slug/);
    assert.equal(promptEn.includes('\u0007'), false);
    assert.doesNotMatch(promptEn, /[\uD800-\uDFFF]/);
    assert.equal(EM_EN_DASH_RE.test(promptEn), false);
    assert.equal(TEN_POINT_RE.test(promptEn), false);

    // Model codes containing /10 (e.g. AC0650/10) are preserved while x/10 ratings are stripped.
    const modelCodePrompt = buildDealsTriageClawPrompt({
      entries: [
        makeRadarDeal('philips-purifier', {
          productName: 'Philips AC0650/10 (9/10)',
          priceCurrent: 2_900_000,
        }),
      ],
      resultsBySlug: {},
      locale: 'en',
    });
    assert.ok(modelCodePrompt);
    assert.match(modelCodePrompt, /AC0650\/10/);
    assert.doesNotMatch(modelCodePrompt, /9\/10/);

    // Vietnamese locale uses comma decimals in 5-star ratings and Vietnamese summary.
    const promptVi = buildDealsTriageClawPrompt({
      entries: deals.slice(0, 2),
      resultsBySlug,
      locale: 'vi',
    });
    assert.ok(promptVi);
    assert.match(promptVi, /Tóm tắt khuyến nghị: Nên mua ngay 1/);
    assert.match(promptVi, /★ 4,4/);
    assert.match(promptVi, /Nên mua ngay/);
    assert.equal(EM_EN_DASH_RE.test(promptVi), false);
    assert.equal(TEN_POINT_RE.test(promptVi), false);

    // Bounded maxItems and maxLength.
    const manyDeals = Array.from({ length: 8 }, (_, i) =>
      makeRadarDeal(`deal-${i + 1}`, {
        productName: `Deal item ${i + 1} ${'A'.repeat(60)}`,
        priceCurrent: 10_000_000 + i * 500_000,
        jreviewsScore10: 8.2,
      })
    );
    const boundedItemsPrompt = buildDealsTriageClawPrompt({
      entries: manyDeals,
      resultsBySlug: {},
      locale: 'en',
      maxItems: 2,
    });
    assert.ok(boundedItemsPrompt);
    assert.match(boundedItemsPrompt, /\.\.\.and 6 more deal\(s\)\./);

    const tightlyBounded = buildDealsTriageClawPrompt({
      entries: manyDeals,
      resultsBySlug: {},
      locale: 'en',
      maxLength: 200,
    });
    assert.ok(tightlyBounded);
    assert.ok(tightlyBounded.length <= 200);
    assert.equal(EM_EN_DASH_RE.test(tightlyBounded), false);

    // Non-retail / PCT only returns null.
    assert.equal(
      buildDealsTriageClawPrompt({
        entries: [
          makeRadarDeal('bank-only', {
            categorySlug: 'bank-savings',
            currency: 'PCT',
          }),
          makeRadarDeal('cafe-only', { categorySlug: 'cafes' }),
        ],
        resultsBySlug: {},
        locale: 'en',
      }),
      null
    );
  });

  it('renders Ask DOS Claw button only when assistant is enabled and queues prompt (DOS/Rate#7041)', () => {
    const prevEnv = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    const deals = [makeRadarDeal('iphone-16', { jreviewsScore10: 9.2 })];
    const initialResults = {
      'iphone-16': makeAdvice('iphone-16', 'buy_now'),
    };
    try {
      resetAssistantStoreForTests();
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      const hiddenHtml = renderWithProviders(
        React.createElement(DealsAiTriage, {
          genuineDeals: deals,
          locale: 'en',
          initialResults,
        }),
        'en'
      );
      assert.doesNotMatch(
        hiddenHtml,
        /data-testid="deals-ai-triage-ask-claw-btn"/
      );

      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
      const shownEn = renderWithProviders(
        React.createElement(DealsAiTriage, {
          genuineDeals: deals,
          locale: 'en',
          initialResults,
        }),
        'en'
      );
      assert.match(shownEn, /data-testid="deals-ai-triage-ask-claw-btn"/);
      assert.match(shownEn, /Ask DOS Claw about these deals/);
      assert.equal(TEN_POINT_RE.test(shownEn), false);
      assert.equal(EM_EN_DASH_RE.test(shownEn), false);

      const shownVi = renderWithProviders(
        React.createElement(DealsAiTriage, {
          genuineDeals: deals,
          locale: 'vi',
          initialResults,
        }),
        'vi'
      );
      assert.match(shownVi, /Hỏi DOS Claw về các deal này/);
      assert.equal(TEN_POINT_RE.test(shownVi), false);
      assert.equal(EM_EN_DASH_RE.test(shownVi), false);

      const builtPrompt = buildDealsTriageClawPrompt({
        entries: deals,
        resultsBySlug: initialResults,
        locale: 'en',
      });
      assert.ok(builtPrompt);
      assert.equal(openAssistantWithPrompt(builtPrompt), true);
      assert.equal(consumeAssistantPendingPrompt(), builtPrompt);
    } finally {
      resetAssistantStoreForTests();
      if (prevEnv === undefined) {
        delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      } else {
        process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevEnv;
      }
    }
  });
});
