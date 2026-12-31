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
import type { BuyOrWaitResult } from '@/lib/buy-or-wait';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import LazyWatchlistAiAdvisor from '../LazyWatchlistAiAdvisor';
import WatchlistAiAdvisor, {
  ADVISOR_CLAW_PROMPT_MAX_LEN,
  ADVISOR_COMBO_MAX_ITEMS,
  ADVISOR_MAX_CONCURRENCY,
  buildAdvisorCacheKey,
  buildAdvisorComboHref,
  buildAdvisorComboSelection,
  buildWatchlistPrioritizePrompt,
  clampAdvisorConcurrency,
  filterAdvisorEntries,
  formatDeltaVsPriorFloor,
  getFailedEligibleAdvisorItems,
  isAdvisorTargetSyncEligible,
  parseBuyOrWaitApiPayload,
  partitionAdvisorItems,
  resolveInsufficientDataHint,
  resolveVerifiedAdvisorCurrentLowVnd,
  runBoundedBuyOrWaitBatch,
  summarizeAdvisorVerdicts,
  syncAdvisorTargets,
  type WatchlistAiAdvisorItem,
} from '../WatchlistAiAdvisor';
import {
  resolveWatchlistAiAdvisorCopy,
  resolveWatchlistAiAdvisorLocale,
} from '../watchlist-ai-advisor-copy';
import type { WatchlistItem } from '../watchlist-store';
import WatchlistWorkspace, {
  runWatchlistAdvisorTargetUpdatesCloudSync,
} from '../WatchlistWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const copyPath = join(here, '..', 'watchlist-ai-advisor-copy.ts');
const advisorPath = join(here, '..', 'WatchlistAiAdvisor.tsx');
const lazyAdvisorPath = join(here, '..', 'LazyWatchlistAiAdvisor.tsx');
const workspacePath = join(here, '..', 'WatchlistWorkspace.tsx');

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;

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
  locale: 'vi' | 'en' = 'vi'
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: pickClientMessages(localeCatalogs[locale], 'watchlist'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        node
      )
    )
  );
}

function makeWatchlistItem(
  slug: string,
  overrides: Partial<WatchlistItem> = {}
): WatchlistItem {
  return {
    slug,
    name: `Product ${slug}`,
    brand: 'TestBrand',
    categoryPath: '/smartphones',
    thumbnail: null,
    priceWhenAdded: 20_000_000,
    targetPrice: 19_000_000,
    currency: 'VND',
    addedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeAdvisorItem(
  slug: string,
  overrides: Partial<WatchlistAiAdvisorItem> = {},
  itemOverrides: Partial<WatchlistItem> = {}
): WatchlistAiAdvisorItem {
  const item = makeWatchlistItem(slug, itemOverrides);
  return {
    item,
    displayName: overrides.displayName ?? item.name,
    detailHref: overrides.detailHref ?? `/smartphones/${slug}`,
    currentMinPrice: overrides.currentMinPrice ?? 18_500_000,
    currency: overrides.currency ?? 'VND',
    isEligible: overrides.isEligible ?? true,
    ...(overrides.skipReason ? { skipReason: overrides.skipReason } : {}),
  };
}

function makeBuyOrWaitResult(
  slug: string,
  overrides: Partial<BuyOrWaitResult> = {},
  signalOverrides: Partial<BuyOrWaitResult['signals']> = {}
): BuyOrWaitResult {
  return {
    slug,
    locale: overrides.locale ?? 'en',
    currency: overrides.currency ?? 'VND',
    verdict: overrides.verdict ?? 'buy_now',
    dataStatus: overrides.dataStatus ?? 'ok',
    insufficientData: overrides.insufficientData ?? false,
    confidence: overrides.confidence ?? 88,
    confidenceBand: overrides.confidenceBand ?? 'high',
    suggestedTargetPriceVnd:
      overrides.suggestedTargetPriceVnd !== undefined
        ? overrides.suggestedTargetPriceVnd
        : 17_500_000,
    reasons: overrides.reasons ?? [
      'Verified Omnibus drop below the 30-day floor.',
    ],
    signals: {
      omnibusStatus: 'omnibus_30d_certified',
      omnibusVerdict: 'verified_omnibus_reduction',
      isOmnibusCertified: true,
      observedSpanDays: 45,
      validObservationCount: 20,
      percentile90d: 10,
      cycle90dSignal: 'buy_now_floor',
      lowestInStockPriceVnd: 18_500_000,
      claimedOriginalPriceVnd: 21_000_000,
      priorFloorPriceVnd: 20_000_000,
      low90dVnd: 18_000_000,
      high90dVnd: 22_000_000,
      median90dVnd: 20_500_000,
      deltaVsPriorFloorPct: -7.5,
      claimedVsPriorFloorMarkupPct: 5,
      trustedOfferCount: 3,
      inStockOfferCount: 4,
      outOfStockOfferCount: 0,
      reviewTrustStatus: 'verified',
      reviewAuthenticPct: 91,
      reviewTotalAnalyzed: 30,
      stockCount: 4,
      windowTruncated: false,
      ...signalOverrides,
    },
    observedAt: '2026-12-28T00:00:00.000Z',
    canonicalUrl: `https://rate.vn/smartphones/${slug}`,
  };
}

function makeCatalogProduct(
  id: string,
  slug: string,
  categorySlug: string,
  minPrice: number
): MasterProduct {
  return {
    id,
    slug,
    name: `Catalog ${slug}`,
    brand: 'TestBrand',
    model: slug,
    category_id: `cat-${categorySlug}`,
    status: 'published',
    min_price: minPrice,
    max_price: minPrice + 500_000,
    avg_rating: 4.5,
    user_rating_weighted: 4.5,
    expert_rating: 8.6,
    review_count: 10,
    merchant_count: 3,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

describe('WatchlistAiAdvisor pure helpers and hygiene (DOS/Rate#5966)', () => {
  it('keeps zero em-dashes, en-dashes, and /10 strings across all new modules', () => {
    const files = [
      ['watchlist-ai-advisor-copy.ts', readFileSync(copyPath, 'utf8')],
      ['WatchlistAiAdvisor.tsx', readFileSync(advisorPath, 'utf8')],
      ['LazyWatchlistAiAdvisor.tsx', readFileSync(lazyAdvisorPath, 'utf8')],
    ] as const;
    for (const [name, src] of files) {
      assert.equal(
        EM_EN_DASH_RE.test(src),
        false,
        `${name} must use ASCII hyphens only`
      );
      assert.equal(
        TEN_POINT_RE.test(src),
        false,
        `${name} must never contain /10 rating strings`
      );
    }
  });

  it('enforces React-only lazy wrapper with 0 B initial JS and no eager WatchlistAiAdvisor import in WatchlistWorkspace', () => {
    const lazySrc = readFileSync(lazyAdvisorPath, 'utf8');
    const workspaceSrc = readFileSync(workspacePath, 'utf8');

    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\s)[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(runtimeImports, ['react']);
    assert.match(
      lazySrc,
      /React\.lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/WatchlistAiAdvisor['"]\)\s*\)/
    );
    assert.match(lazySrc, /class AdvisorErrorBoundary/);

    assert.doesNotMatch(
      workspaceSrc,
      /^import\s+(?!type\s).*from\s+['"]\.\/WatchlistAiAdvisor['"]/m
    );
    assert.match(
      workspaceSrc,
      /import\s+LazyWatchlistAiAdvisor\s+from\s+['"]\.\/LazyWatchlistAiAdvisor['"]/
    );
    assert.match(workspaceSrc, /<LazyWatchlistAiAdvisor\b/);
  });

  it('resolves vi/en copy with Vietnamese diacritics and ASCII hyphens', () => {
    assert.equal(resolveWatchlistAiAdvisorLocale('vi'), 'vi');
    assert.equal(resolveWatchlistAiAdvisorLocale('vi-VN'), 'vi');
    assert.equal(resolveWatchlistAiAdvisorLocale('en'), 'en');
    assert.equal(resolveWatchlistAiAdvisorLocale('en-US'), 'en');
    assert.equal(resolveWatchlistAiAdvisorLocale(undefined), 'vi');

    const vi = resolveWatchlistAiAdvisorCopy('vi');
    const en = resolveWatchlistAiAdvisorCopy('en');
    assert.match(vi.title, /Nên mua ngay/);
    assert.match(en.title, /Buy now/);
    assert.equal(vi.bulkSyncBtn(3), 'Áp dụng tất cả mục tiêu gợi ý (3)');
    assert.equal(en.bulkSyncBtn(1), 'Apply all suggested targets (1)');
    assert.equal(en.bulkSyncBtn(2), 'Apply all suggested targets (2)');

    // Honesty copy tightened to 30/90-day floor (Req 10).
    assert.equal(vi.verdictHints.buy_now, 'Gần đáy 30/90 ngày');
    assert.equal(en.verdictHints.buy_now, 'Near 30/90-day floor');
    assert.doesNotMatch(vi.verdictHints.buy_now, /lịch sử đã xác minh/i);
    assert.doesNotMatch(en.verdictHints.buy_now, /verified historical floor/i);
  });

  it('clamps concurrency, builds slug:locale cache keys, and partitions non-retail / PCT items', () => {
    assert.equal(ADVISOR_MAX_CONCURRENCY, 3);
    assert.equal(clampAdvisorConcurrency(undefined), 3);
    assert.equal(clampAdvisorConcurrency(10), 3);
    assert.equal(clampAdvisorConcurrency(2.9), 2);
    assert.equal(clampAdvisorConcurrency(0), 1);
    assert.equal(clampAdvisorConcurrency(-5), 1);

    assert.equal(buildAdvisorCacheKey('IPhone-16', 'vi'), 'iphone-16:vi');
    assert.equal(buildAdvisorCacheKey(' iphone-16 ', 'en'), 'iphone-16:en');

    const partitioned = partitionAdvisorItems([
      makeAdvisorItem('phone-a'),
      makeAdvisorItem('PHONE-A'),
      makeAdvisorItem('org-1', {
        isEligible: false,
        skipReason: 'non_retail',
      }),
      makeAdvisorItem(
        'bank-1',
        { isEligible: false, currency: 'PCT', skipReason: 'pct_currency' },
        { currency: 'PCT', categoryPath: '/bank-savings' }
      ),
      makeAdvisorItem('pct-eligible-flag', {
        isEligible: true,
        currency: 'PCT',
      }),
    ]);

    assert.equal(partitioned.eligible.length, 1);
    assert.equal(partitioned.eligible[0]?.item.slug, 'phone-a');
    assert.equal(partitioned.skippedNonRetail, 1);
    assert.equal(partitioned.skippedPct, 2);
  });

  it('validates /api/v1/rate/buy-or-wait payloads safely', () => {
    const valid = makeBuyOrWaitResult('iphone-16');
    assert.deepEqual(
      parseBuyOrWaitApiPayload({ ok: true, data: valid }, 'iphone-16'),
      { kind: 'ok', data: valid }
    );
    assert.deepEqual(
      parseBuyOrWaitApiPayload(
        { ok: true, data: { ...valid, currency: 'PCT' } },
        'iphone-16'
      ),
      { kind: 'skip_pct' }
    );
    assert.deepEqual(
      parseBuyOrWaitApiPayload({ ok: false, error: 'boom' }, 'iphone-16'),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseBuyOrWaitApiPayload({ ok: true, data: valid }, 'other-slug'),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseBuyOrWaitApiPayload(
        { ok: true, data: { ...valid, confidence: 120 } },
        'iphone-16'
      ),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseBuyOrWaitApiPayload(
        { ok: true, data: { ...valid, verdict: 'unknown' } },
        'iphone-16'
      ),
      { kind: 'invalid' }
    );
  });

  it('evaluates target sync eligibility, verdict summaries, combo hrefs, and floor deltas', () => {
    const item = makeAdvisorItem(
      'phone-a',
      { currentMinPrice: 18_500_000 },
      {
        targetPrice: 18_000_000,
      }
    );
    assert.equal(
      isAdvisorTargetSyncEligible(
        item,
        makeBuyOrWaitResult('phone-a', { suggestedTargetPriceVnd: 17_500_000 })
      ),
      true
    );
    assert.equal(
      isAdvisorTargetSyncEligible(
        item,
        makeBuyOrWaitResult('phone-a', { suggestedTargetPriceVnd: 18_500_000 })
      ),
      false
    );
    assert.equal(
      isAdvisorTargetSyncEligible(
        item,
        makeBuyOrWaitResult('phone-a', {
          suggestedTargetPriceVnd: 17_500_000,
          insufficientData: true,
        })
      ),
      false
    );
    assert.equal(
      isAdvisorTargetSyncEligible(
        item,
        makeBuyOrWaitResult('phone-a', { suggestedTargetPriceVnd: 18_000_000 }),
        { requireChange: true }
      ),
      false
    );
    assert.equal(
      isAdvisorTargetSyncEligible(
        makeAdvisorItem('bank-1', { currency: 'PCT', isEligible: false }),
        makeBuyOrWaitResult('bank-1', { currency: 'PCT' })
      ),
      false
    );

    const list = [
      makeBuyOrWaitResult('a', { verdict: 'buy_now' }),
      makeBuyOrWaitResult('b', { verdict: 'good_price' }),
      makeBuyOrWaitResult('c', { verdict: 'wait_for_drop' }),
      makeBuyOrWaitResult('d', { verdict: 'avoid_inflated' }),
    ];
    assert.deepEqual(summarizeAdvisorVerdicts(list), {
      buy_now: 1,
      good_price: 1,
      wait_for_drop: 1,
      avoid_inflated: 1,
      total: 4,
    });
    assert.equal(buildAdvisorComboHref([list[0]!, list[2]!]), null);
    assert.equal(buildAdvisorComboHref(list), '/watchlist?items=a,b');

    assert.equal(formatDeltaVsPriorFloor(-7.5, 'en'), '-7.5%');
    assert.equal(formatDeltaVsPriorFloor(4.2, 'en'), '+4.2%');
    assert.equal(formatDeltaVsPriorFloor(0, 'en'), '0%');
    assert.equal(formatDeltaVsPriorFloor(null, 'en'), null);
    assert.equal(formatDeltaVsPriorFloor(-7.5, 'vi'), '-7,5%');
  });
});

describe('WatchlistAiAdvisor batch concurrency, caching, errors, abort, and sync', () => {
  it('enforces bounded concurrency <= 3 across 7 items', async () => {
    const items = Array.from({ length: 7 }, (_, idx) =>
      makeAdvisorItem(`item-${idx + 1}`)
    );
    let active = 0;
    let peak = 0;
    const cache = new Map<string, BuyOrWaitResult>();

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input), 'https://rate.vn');
      const slug = url.searchParams.get('slug') ?? '';
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult(slug) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const out = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
      maxConcurrency: 10, // should be clamped to 3
    });

    assert.equal(out.aborted, false);
    assert.equal(Object.keys(out.results).length, 7);
    assert.equal(Object.keys(out.errors).length, 0);
    assert.ok(
      peak <= 3 && peak >= 2,
      `expected peak concurrency in [2,3], got ${peak}`
    );
  });

  it('caches and deduplicates by slug:locale and re-fetches on locale change', async () => {
    const items = [makeAdvisorItem('phone-x')];
    const cache = new Map<string, BuyOrWaitResult>();
    const requestedUrls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          data: makeBuyOrWaitResult('phone-x', {
            locale: String(input).includes('locale=vi') ? 'vi' : 'en',
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(requestedUrls.length, 1);

    // Repeat same locale -> served from cache
    await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(requestedUrls.length, 1);

    // Different locale -> new fetch
    await runBoundedBuyOrWaitBatch({
      items,
      locale: 'vi',
      cache,
      fetchImpl: mockFetch,
    });
    assert.equal(requestedUrls.length, 2);
  });

  it('handles partial failures and PCT server responses without aborting batch', async () => {
    const items = [
      makeAdvisorItem('ok-item'),
      makeAdvisorItem('err-500'),
      makeAdvisorItem('err-429'),
      makeAdvisorItem('pct-item'),
      makeAdvisorItem('net-fail'),
    ];
    const cache = new Map<string, BuyOrWaitResult>();

    const mockFetch: typeof fetch = async (input) => {
      const slug = new URL(String(input), 'https://rate.vn').searchParams.get(
        'slug'
      );
      if (slug === 'err-500') {
        return new Response('boom', { status: 500 });
      }
      if (slug === 'err-429') {
        return new Response('limit', { status: 429 });
      }
      if (slug === 'net-fail') {
        throw new TypeError('network down');
      }
      if (slug === 'pct-item') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: makeBuyOrWaitResult('pct-item', { currency: 'PCT' }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult('ok-item') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const out = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
    });

    assert.equal(Object.keys(out.results).length, 1);
    assert.ok(out.results['ok-item']);
    assert.deepEqual(out.skippedPctSlugs, ['pct-item']);
    assert.equal(Object.keys(out.errors).length, 3);
    assert.match(out.errors['err-429'] ?? '', /Rate limit/);
  });

  it('aborts cleanly when signal fires mid-batch', async () => {
    const items = Array.from({ length: 6 }, (_, idx) =>
      makeAdvisorItem(`abort-${idx + 1}`)
    );
    const cache = new Map<string, BuyOrWaitResult>();
    const controller = new AbortController();

    const mockFetch: typeof fetch = async (input, init) => {
      controller.abort();
      if (init?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult('abort-1') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const out = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      signal: controller.signal,
      fetchImpl: mockFetch,
    });

    assert.equal(out.aborted, true);
    assert.equal(Object.keys(out.results).length, 0);
  });

  it('treats per-request response-body timeouts as per-item errors and keeps scanning queue', async () => {
    const items = [makeAdvisorItem('slow-body'), makeAdvisorItem('fast-after')];
    const cache = new Map<string, BuyOrWaitResult>();
    const progressEvents: Array<[number, number]> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const slug = new URL(String(input), 'https://rate.vn').searchParams.get(
        'slug'
      );
      assert.equal(init?.redirect, 'error');
      if (slug === 'slow-body') {
        const stalledBody = new ReadableStream<Uint8Array>({
          start() {
            // Intentionally never enqueue or close so the per-request timeout fires.
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult('fast-after') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const out = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      fetchImpl: mockFetch,
      maxConcurrency: 1,
      timeoutMs: 25,
      onProgress: (done, total) => progressEvents.push([done, total]),
    });

    assert.equal(out.aborted, false);
    assert.ok(out.errors['slow-body']);
    assert.ok(out.results['fast-after']);
    assert.deepEqual(progressEvents, [
      [1, 2],
      [2, 2],
    ]);
  });

  it('disables individual Retry buttons while batch is running in source', () => {
    const src = readFileSync(advisorPath, 'utf8');
    assert.match(src, /redirect:\s*'error'/);
    assert.match(
      src,
      /disabled=\{status === 'running'\}[\s\S]{0,400}ai-advisor-retry-/
    );
  });

  it('bulk target sync updates only eligible items with suggestedTargetPriceVnd < currentMinPrice', () => {
    const upserted: WatchlistItem[] = [];
    const entries = [
      makeAdvisorItem(
        'sync-me',
        { currentMinPrice: 18_500_000 },
        { targetPrice: 18_000_000 }
      ),
      makeAdvisorItem(
        'already-same',
        { currentMinPrice: 18_500_000 },
        { targetPrice: 17_500_000 }
      ),
      makeAdvisorItem(
        'too-high',
        { currentMinPrice: 17_000_000 },
        { targetPrice: 16_000_000 }
      ),
      makeAdvisorItem('skip-org', {
        isEligible: false,
        skipReason: 'non_retail',
      }),
    ];
    const resultsBySlug: Record<string, BuyOrWaitResult> = {
      'sync-me': makeBuyOrWaitResult('sync-me', {
        suggestedTargetPriceVnd: 17_200_000,
      }),
      'already-same': makeBuyOrWaitResult('already-same', {
        suggestedTargetPriceVnd: 17_500_000,
      }),
      'too-high': makeBuyOrWaitResult(
        'too-high',
        { suggestedTargetPriceVnd: 17_500_000 },
        { lowestInStockPriceVnd: 17_000_000 }
      ),
    };

    const outcome = syncAdvisorTargets(entries, resultsBySlug, (item) => {
      upserted.push(item);
      return upserted;
    });

    assert.equal(outcome.syncedCount, 1);
    assert.deepEqual(outcome.syncedSlugs, ['sync-me']);
    assert.deepEqual(outcome.failedSlugs, []);
    assert.equal(upserted.length, 1);
    assert.equal(upserted[0]?.targetPrice, 17_200_000);
  });
});

describe('WatchlistAiAdvisor Wave 192 blocker regressions (DOS/Rate#6005)', () => {
  it('[P1] bypasses inFlightRef on forceRefresh and recovers from stale aborted promises without exiting worker()', async () => {
    const items = [
      makeAdvisorItem('first-slug'),
      makeAdvisorItem('second-slug'),
    ];
    const cache = new Map<string, BuyOrWaitResult>();
    type InFlightMap = NonNullable<
      Parameters<typeof runBoundedBuyOrWaitBatch>[0]['inFlight']
    >;
    type BatchOutcome = Awaited<
      ReturnType<
        InFlightMap extends Map<string, Promise<infer U>> ? () => U : never
      >
    >;
    const inFlight: InFlightMap = new Map();

    // 1. Seed a doomed aborted promise into inFlight (simulating cancel race)
    let resolveStale!: (v: BatchOutcome) => void;
    const stalePromise = new Promise<BatchOutcome>((resolve) => {
      resolveStale = resolve;
    });
    inFlight.set(buildAdvisorCacheKey('first-slug', 'en'), stalePromise);

    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const slug =
        new URL(String(input), 'https://rate.vn').searchParams.get('slug') ??
        '';
      calls.push(slug);
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult(slug) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    // forceRefresh MUST bypass stale inFlight promise and fetch fresh for both items
    const refreshed = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache,
      inFlight,
      forceRefresh: true,
      fetchImpl: mockFetch,
      maxConcurrency: 1,
    });
    resolveStale({ kind: 'aborted' });
    await Promise.resolve();

    assert.equal(refreshed.aborted, false);
    assert.ok(refreshed.results['first-slug']);
    assert.ok(refreshed.results['second-slug']);
    assert.deepEqual(calls, ['first-slug', 'second-slug']);

    // 2. Non-forceRefresh caller awaiting a shared promise that resolves { kind: 'aborted' }
    //    MUST retry when its own signal is NOT aborted and finish remaining items.
    const cache2 = new Map<string, BuyOrWaitResult>();
    const inFlight2: InFlightMap = new Map();
    inFlight2.set(
      buildAdvisorCacheKey('first-slug', 'en'),
      Promise.resolve({ kind: 'aborted' })
    );
    const calls2: string[] = [];
    const mockFetch2: typeof fetch = async (input) => {
      const slug =
        new URL(String(input), 'https://rate.vn').searchParams.get('slug') ??
        '';
      calls2.push(slug);
      return new Response(
        JSON.stringify({ ok: true, data: makeBuyOrWaitResult(slug) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const retried = await runBoundedBuyOrWaitBatch({
      items,
      locale: 'en',
      cache: cache2,
      inFlight: inFlight2,
      fetchImpl: mockFetch2,
      maxConcurrency: 1,
    });
    assert.equal(retried.aborted, false);
    assert.ok(retried.results['first-slug']);
    assert.ok(retried.results['second-slug']);
    assert.deepEqual(calls2, ['first-slug', 'second-slug']);
  });

  it('[P1] validates smart targets and Current low strictly against advice.signals.lowestInStockPriceVnd', () => {
    // entry.currentMinPrice looks high (stale priceWhenAdded = 25M),
    // but verified lowestInStockPriceVnd is null or lower (17M).
    const staleEntry = makeAdvisorItem(
      'stale-price',
      { currentMinPrice: 25_000_000 },
      { targetPrice: 22_000_000 }
    );
    const noInStockAdvice = makeBuyOrWaitResult(
      'stale-price',
      { suggestedTargetPriceVnd: 18_000_000 },
      { lowestInStockPriceVnd: null }
    );
    assert.equal(resolveVerifiedAdvisorCurrentLowVnd(noInStockAdvice), null);
    assert.equal(
      isAdvisorTargetSyncEligible(staleEntry, noInStockAdvice),
      false
    );

    const lowerInStockAdvice = makeBuyOrWaitResult(
      'stale-price',
      { suggestedTargetPriceVnd: 17_500_000 },
      { lowestInStockPriceVnd: 17_000_000 }
    );
    assert.equal(
      resolveVerifiedAdvisorCurrentLowVnd(lowerInStockAdvice),
      17_000_000
    );
    assert.equal(
      isAdvisorTargetSyncEligible(staleEntry, lowerInStockAdvice),
      false
    );

    const validAdvice = makeBuyOrWaitResult(
      'stale-price',
      { suggestedTargetPriceVnd: 16_000_000 },
      { lowestInStockPriceVnd: 17_000_000 }
    );
    assert.equal(isAdvisorTargetSyncEligible(staleEntry, validAdvice), true);

    // SSR renders verified lowestInStockPriceVnd (17.000.000), NOT stale 25.000.000.
    const htmlVerified = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items: [staleEntry],
        locale: 'en',
        initialResults: { 'stale-price': lowerInStockAdvice },
      }),
      'en'
    );
    assert.match(htmlVerified, /17[.,]000[.,]000/);
    assert.doesNotMatch(htmlVerified, /25[.,]000[.,]000/);
  });

  it('[P1] excludes insufficientData results from verdict buckets, combo links, and renders evidence-specific copy', () => {
    const insuffNoPct = makeBuyOrWaitResult(
      'insuff-a',
      {
        verdict: 'good_price',
        insufficientData: true,
        suggestedTargetPriceVnd: 10_000_000,
      },
      {
        omnibusStatus: 'omnibus_30d_certified',
        observedSpanDays: 45,
        validObservationCount: 25,
        percentile90d: null,
        lowestInStockPriceVnd: 12_000_000,
      }
    );
    const insuffShort = makeBuyOrWaitResult(
      'insuff-b',
      {
        verdict: 'buy_now',
        insufficientData: true,
        suggestedTargetPriceVnd: 9_000_000,
      },
      {
        omnibusStatus: 'insufficient_history',
        observedSpanDays: 8,
        validObservationCount: 4,
        percentile90d: null,
        lowestInStockPriceVnd: 11_000_000,
      }
    );
    const validBuy = makeBuyOrWaitResult('valid-buy', { verdict: 'buy_now' });

    assert.deepEqual(
      summarizeAdvisorVerdicts([insuffNoPct, insuffShort, validBuy]),
      {
        buy_now: 1,
        good_price: 0,
        wait_for_drop: 0,
        avoid_inflated: 0,
        total: 1,
      }
    );
    assert.equal(buildAdvisorComboHref([insuffNoPct, validBuy]), null);
    assert.equal(
      buildAdvisorComboSelection([insuffNoPct, insuffShort, validBuy]).href,
      null
    );

    const enCopy = resolveWatchlistAiAdvisorCopy('en');
    assert.match(
      resolveInsufficientDataHint(insuffNoPct, enCopy),
      /90-day percentile/
    );
    assert.match(
      resolveInsufficientDataHint(insuffShort, enCopy),
      /8d \/ 4 samples/
    );

    // SSR when ALL items are insufficientData still displays cards & hides actionable verdict badge/hint
    const html = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items: [makeAdvisorItem('insuff-a'), makeAdvisorItem('insuff-b')],
        locale: 'en',
        initialResults: {
          'insuff-a': insuffNoPct,
          'insuff-b': insuffShort,
        },
      }),
      'en'
    );
    assert.match(html, /data-testid="ai-advisor-insufficient-insuff-a"/);
    assert.match(html, /data-testid="ai-advisor-insufficient-insuff-b"/);
    assert.match(html, /data-testid="ai-advisor-filter-insufficient_data"/);
    assert.match(html, /Insufficient data \(2\)/);
    assert.match(html, /All \(2\)/);
    // Filter pills show Good price (0), while the item cards never show verdict badge/hint.
    const resultsIdx = html.indexOf('data-testid="ai-advisor-results"');
    assert.ok(resultsIdx >= 0);
    const resultsHtml = html.slice(resultsIdx);
    assert.doesNotMatch(resultsHtml, /Good price/);
    assert.doesNotMatch(resultsHtml, /Buy now/);
    assert.doesNotMatch(html, /Near 30\/90-day floor/);
    assert.match(html, /90-day percentile/);
    assert.match(html, /8d \/ 4 samples/);
  });

  it('[P1] keeps signed-in cloud alerts aligned via runWatchlistAdvisorTargetUpdatesCloudSync', async () => {
    const originalFetch = globalThis.fetch;
    const productBySlug = new Map<string, MasterProduct>([
      ['a', makeCatalogProduct('1', 'a', 'smartphones', 15_000_000)],
      ['b', makeCatalogProduct('2', 'b', 'smartphones', 12_000_000)],
    ]);
    const items = [
      makeWatchlistItem('a', { targetPrice: 14_000_000 }),
      makeWatchlistItem('b', { targetPrice: 11_000_000 }),
      makeWatchlistItem('unchanged', { targetPrice: 9_000_000 }),
    ];

    try {
      // Unauthenticated: 0 network calls, honest local_only outcome
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch;

      const unauth = await runWatchlistAdvisorTargetUpdatesCloudSync({
        updatedItems: items,
        changedSlugs: ['a', 'b'],
        productBySlug,
        locale: 'en',
        isMountedRef: { current: true },
        getHeaders: async () => null,
        openSizePicker: () => {},
      });
      assert.deepEqual(unauth, { kind: 'local_only', count: 2 });
      assert.equal(fetchCalls, 0);

      // Authenticated: syncs only changedSlugs and requires persistedInCloud === true
      const requestedSlugs: string[] = [];
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        requestedSlugs.push(body.slug);
        return new Response(
          JSON.stringify({ ok: true, persistedInCloud: true }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof fetch;

      const synced = await runWatchlistAdvisorTargetUpdatesCloudSync({
        updatedItems: items,
        changedSlugs: ['a', 'b'],
        productBySlug,
        locale: 'en',
        isMountedRef: { current: true },
        getHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        openSizePicker: () => {},
      });
      assert.deepEqual(synced, { kind: 'synced', count: 2 });
      assert.deepEqual(requestedSlugs.sort(), ['a', 'b']);

      // HTTP 200 with persistedInCloud: false MUST be reported as failed (never synced)
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            ok: true,
            persistedInCloud: body.slug === 'a',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof fetch;

      const unpersisted = await runWatchlistAdvisorTargetUpdatesCloudSync({
        updatedItems: items,
        changedSlugs: ['a', 'b'],
        productBySlug,
        locale: 'en',
        isMountedRef: { current: true },
        getHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        openSizePicker: () => {},
      });
      assert.deepEqual(unpersisted, {
        kind: 'failed',
        count: 2,
        syncedCount: 1,
      });

      // Superseded queued items (user manually edited target while queued) MUST be skipped
      const dispatchedAfterEdit: string[] = [];
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        dispatchedAfterEdit.push(body.slug);
        return new Response(
          JSON.stringify({ ok: true, persistedInCloud: true }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof fetch;

      const withSuperseded = await runWatchlistAdvisorTargetUpdatesCloudSync({
        updatedItems: items,
        changedSlugs: ['a', 'b'],
        productBySlug,
        locale: 'en',
        isMountedRef: { current: true },
        getHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        openSizePicker: () => {},
        readLatestWatchlist: () => [
          makeWatchlistItem('a', { targetPrice: 14_000_000 }),
          // User manually changed 'b' to 10.5M before queued worker dispatched
          makeWatchlistItem('b', { targetPrice: 10_500_000 }),
        ],
      });
      assert.deepEqual(dispatchedAfterEdit, ['a']);
      assert.deepEqual(withSuperseded, { kind: 'synced', count: 1 });

      // Partial failure reports failed with exact syncedCount
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return body.slug === 'a'
          ? new Response(JSON.stringify({ ok: true, persistedInCloud: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          : new Response('err', { status: 500 });
      }) as typeof fetch;

      const partial = await runWatchlistAdvisorTargetUpdatesCloudSync({
        updatedItems: items,
        changedSlugs: ['a', 'b'],
        productBySlug,
        locale: 'en',
        isMountedRef: { current: true },
        getHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        openSizePicker: () => {},
      });
      assert.deepEqual(partial, { kind: 'failed', count: 2, syncedCount: 1 });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const workspaceSrc = readFileSync(workspacePath, 'utf8');
    assert.match(workspaceSrc, /onItemsSynced=\{handleAdvisorItemsSynced\}/);
  });

  it('[P2] wraps upsertWatchlistItem in try/catch and verifies persisted targetPrice', () => {
    const entries = [
      makeAdvisorItem('throw-item', {}, { targetPrice: 18_000_000 }),
      makeAdvisorItem('stale-item', {}, { targetPrice: 18_000_000 }),
      makeAdvisorItem('ok-item', {}, { targetPrice: 18_000_000 }),
    ];
    const resultsBySlug: Record<string, BuyOrWaitResult> = {
      'throw-item': makeBuyOrWaitResult('throw-item', {
        suggestedTargetPriceVnd: 17_000_000,
      }),
      'stale-item': makeBuyOrWaitResult('stale-item', {
        suggestedTargetPriceVnd: 17_000_000,
      }),
      'ok-item': makeBuyOrWaitResult('ok-item', {
        suggestedTargetPriceVnd: 17_000_000,
      }),
    };

    const stored: WatchlistItem[] = [];
    const out = syncAdvisorTargets(
      entries,
      resultsBySlug,
      (item) => {
        if (item.slug === 'throw-item') {
          throw new Error('QuotaExceededError');
        }
        if (item.slug === 'stale-item') {
          // Simulates silent storage write rejection returning old targetPrice
          return [{ ...item, targetPrice: 18_000_000 }];
        }
        stored.push(item);
        return stored;
      },
      () => stored
    );

    assert.equal(out.syncedCount, 1);
    assert.deepEqual(out.syncedSlugs, ['ok-item']);
    assert.deepEqual(out.failedSlugs, ['throw-item', 'stale-item']);
  });

  it('[P2] hardens parseBuyOrWaitApiPayload for malformed reasons, insufficientData, and signal fields', () => {
    const malformed = {
      ok: true,
      data: {
        ...makeBuyOrWaitResult('phone-m'),
        insufficientData: 'truthy-string',
        dataStatus: 'ok',
        reasons: [
          '  Valid reason\nwith control\tchar  ',
          123,
          null,
          '',
          'x'.repeat(500),
          'r3',
          'r4',
          'r5',
          'r6',
          'r7',
          'r8',
          'r9',
          'r10',
          'r11-dropped',
          'r12-dropped',
        ],
        signals: {
          omnibusStatus: 42,
          omnibusVerdict: null,
          isOmnibusCertified: 'yes',
          observedSpanDays: 'bad',
          validObservationCount: Number.POSITIVE_INFINITY,
          percentile90d: Number.NaN,
          cycle90dSignal: {},
          lowestInStockPriceVnd: '18500000',
          priorFloorPriceVnd: Number.NEGATIVE_INFINITY,
          deltaVsPriorFloorPct: 'not-a-number',
          trustedOfferCount: -5,
          reviewTrustStatus: 'bogus',
          reviewAuthenticPct: 150,
          windowTruncated: 1,
        },
      },
    };
    const parsed = parseBuyOrWaitApiPayload(malformed, 'phone-m');
    assert.equal(parsed.kind, 'ok');
    if (parsed.kind !== 'ok') return;

    assert.equal(parsed.data.insufficientData, true);
    assert.equal(parsed.data.dataStatus, 'insufficient_data');
    assert.equal(parsed.data.reasons.length, 10);
    assert.equal(parsed.data.reasons[0], 'Valid reason with control char');
    assert.equal(parsed.data.reasons[1]?.length, 320);
    assert.equal(parsed.data.signals.observedSpanDays, 0);
    assert.equal(parsed.data.signals.validObservationCount, 0);
    assert.equal(parsed.data.signals.percentile90d, null);
    assert.equal(parsed.data.signals.lowestInStockPriceVnd, null);
    assert.equal(parsed.data.signals.priorFloorPriceVnd, null);
    assert.equal(parsed.data.signals.deltaVsPriorFloorPct, null);
    assert.equal(parsed.data.signals.trustedOfferCount, 0);
    assert.equal(parsed.data.signals.reviewTrustStatus, 'unverified');
    assert.equal(parsed.data.signals.reviewAuthenticPct, null);
    assert.equal(parsed.data.signals.windowTruncated, true);
  });

  it('[P2] caps combo CTA count and href from the same bounded selection (max 5) and renders subset note', () => {
    const sevenBuyNow = Array.from({ length: 7 }, (_, i) =>
      makeBuyOrWaitResult(`deal-${i + 1}`, { verdict: 'buy_now' })
    );
    const selection = buildAdvisorComboSelection(sevenBuyNow);
    assert.equal(selection.selectedCount, ADVISOR_COMBO_MAX_ITEMS);
    assert.equal(selection.totalEligibleCount, 7);
    assert.equal(selection.isSubset, true);
    assert.equal(
      selection.href,
      '/watchlist?items=deal-1,deal-2,deal-3,deal-4,deal-5'
    );

    const items = sevenBuyNow.map((r) => makeAdvisorItem(r.slug));
    const initialResults: Record<string, BuyOrWaitResult> = {};
    for (const r of sevenBuyNow) initialResults[r.slug] = r;

    const html = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items,
        locale: 'en',
        initialResults,
      }),
      'en'
    );
    assert.match(html, /Optimize combo \(5 items\)/);
    assert.match(html, /data-testid="ai-advisor-combo-subset-note"/);
    assert.match(html, /first 5 of 7 eligible items/);
  });

  it('[P2] makes auto-start StrictMode-restartable, locale-scoped, and resets activeBucket on full rescans', () => {
    const src = readFileSync(advisorPath, 'utf8');
    // Non-append rescan resets activeBucket to 'all'
    assert.match(
      src,
      /if \(!options\?\.append\)\s*\{\s*setActiveBucket\('all'\);/
    );
    // Auto-start tracks advisorLocale instead of a plain boolean
    assert.match(
      src,
      /autoStartCompletedRef = useRef<WatchlistAiAdvisorLocale \| null>\(null\)/
    );
    assert.match(src, /autoStartCompletedRef\.current === advisorLocale/);
    assert.match(src, /autoStartCompletedRef\.current !== targetLocale/);
    assert.match(
      src,
      /autoStartedRef\.current === targetLocale[\s\S]{0,80}autoStartedRef\.current = null;[\s\S]{0,80}stopActiveScan\(\);/
    );
  });
});

describe('WatchlistAiAdvisor SSR rendering and WatchlistWorkspace mount', () => {
  it('renders lightweight collapsed trigger in vi and en before lazy chunk load', () => {
    const items = [
      makeAdvisorItem('phone-1'),
      makeAdvisorItem('org-1', { isEligible: false, skipReason: 'non_retail' }),
    ];
    const htmlVi = renderWithProviders(
      React.createElement(LazyWatchlistAiAdvisor, { items, locale: 'vi' }),
      'vi'
    );
    assert.match(htmlVi, /data-testid="watchlist-ai-advisor-trigger"/);
    assert.match(htmlVi, /Phân tích AI \(1 sản phẩm\)/);
    assert.match(htmlVi, /min-h-\[44px\]/);

    const htmlEn = renderWithProviders(
      React.createElement(LazyWatchlistAiAdvisor, { items, locale: 'en' }),
      'en'
    );
    assert.match(htmlEn, /Analyze with AI \(1\)/);
    assert.equal(EM_EN_DASH_RE.test(htmlVi), false);
    assert.equal(EM_EN_DASH_RE.test(htmlEn), false);
    assert.equal(TEN_POINT_RE.test(htmlVi), false);
    assert.equal(TEN_POINT_RE.test(htmlEn), false);
  });

  it('renders summary counts, confidence chips, prior-floor delta, bulk sync, combo link, and partial errors', () => {
    const items = [
      makeAdvisorItem(
        'item-buy',
        { currentMinPrice: 18_500_000 },
        { targetPrice: 18_200_000 }
      ),
      makeAdvisorItem(
        'item-good',
        { currentMinPrice: 12_000_000 },
        { targetPrice: 11_800_000 }
      ),
      makeAdvisorItem(
        'item-wait',
        { currentMinPrice: 25_000_000 },
        { targetPrice: 22_000_000 }
      ),
      makeAdvisorItem(
        'item-avoid',
        { currentMinPrice: 9_000_000 },
        { targetPrice: 8_000_000 }
      ),
      makeAdvisorItem('item-err', { currentMinPrice: 5_000_000 }),
      makeAdvisorItem('org-skip', {
        isEligible: false,
        skipReason: 'non_retail',
      }),
      makeAdvisorItem('pct-skip', {
        isEligible: false,
        currency: 'PCT',
        skipReason: 'pct_currency',
      }),
    ];

    const html = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items,
        locale: 'en',
        initialResults: {
          'item-buy': makeBuyOrWaitResult(
            'item-buy',
            {
              verdict: 'buy_now',
              confidence: 92,
              confidenceBand: 'high',
              suggestedTargetPriceVnd: 17_500_000,
            },
            { deltaVsPriorFloorPct: -8.5, priorFloorPriceVnd: 20_200_000 }
          ),
          'item-good': makeBuyOrWaitResult(
            'item-good',
            {
              verdict: 'good_price',
              confidence: 76,
              confidenceBand: 'medium',
              suggestedTargetPriceVnd: 11_200_000,
            },
            {
              deltaVsPriorFloorPct: -2.0,
              priorFloorPriceVnd: 12_250_000,
              lowestInStockPriceVnd: 12_000_000,
            }
          ),
          'item-wait': makeBuyOrWaitResult(
            'item-wait',
            {
              verdict: 'wait_for_drop',
              confidence: 64,
              confidenceBand: 'medium',
              suggestedTargetPriceVnd: 21_500_000,
            },
            {
              deltaVsPriorFloorPct: 5.5,
              priorFloorPriceVnd: 23_700_000,
              lowestInStockPriceVnd: 25_000_000,
            }
          ),
          'item-avoid': makeBuyOrWaitResult(
            'item-avoid',
            {
              verdict: 'avoid_inflated',
              confidence: 81,
              confidenceBand: 'high',
              suggestedTargetPriceVnd: 7_500_000,
            },
            {
              deltaVsPriorFloorPct: 14.0,
              priorFloorPriceVnd: 7_900_000,
              lowestInStockPriceVnd: 9_000_000,
            }
          ),
        },
        initialErrors: {
          'item-err': 'Rate limit reached. Wait a moment and retry.',
        },
      }),
      'en'
    );

    assert.match(html, /data-testid="ai-advisor-summary-buy_now"/);
    assert.match(html, /data-testid="ai-advisor-summary-good_price"/);
    assert.match(html, /data-testid="ai-advisor-summary-wait_for_drop"/);
    assert.match(html, /data-testid="ai-advisor-summary-avoid_inflated"/);
    assert.match(html, /92% confidence - High/);
    assert.match(html, /-8\.5%/);
    assert.match(html, /Apply all suggested targets \(4\)/);
    assert.match(html, /href="\/watchlist\?items=item-buy,item-good"/);
    assert.match(html, /Optimize combo \(2 items\)/);
    assert.match(html, /Skipped: 1 non-retail, 1 %-denominated/);
    assert.match(html, /data-testid="ai-advisor-error-summary"/);
    assert.match(html, /data-testid="ai-advisor-retry-item-err"/);
    assert.equal(EM_EN_DASH_RE.test(html), false);
    assert.equal(TEN_POINT_RE.test(html), false);
  });

  it('mounts LazyWatchlistAiAdvisor inside WatchlistWorkspace only when watchlist has items', () => {
    const catalog = [
      makeCatalogProduct('p1', 'iphone-16', 'smartphones', 19_000_000),
    ];
    const emptyHtml = renderWithProviders(
      React.createElement(WatchlistWorkspace, {
        catalogProducts: catalog,
        locale: 'vi',
        initialItems: [],
      }),
      'vi'
    );
    assert.doesNotMatch(
      emptyHtml,
      /data-testid="watchlist-ai-advisor-trigger"/
    );

    const populatedHtml = renderWithProviders(
      React.createElement(WatchlistWorkspace, {
        catalogProducts: catalog,
        locale: 'vi',
        initialItems: [makeWatchlistItem('iphone-16')],
      }),
      'vi'
    );
    assert.match(populatedHtml, /data-testid="watchlist-ai-advisor-trigger"/);
  });
});

describe('WatchlistAiAdvisor Wave 194 DOS Claw handoff & metadata-safe bulk apply (DOS/Rate#6021)', () => {
  it('preserves existing addedAt, priceWhenAdded, and rating metadata while counting skipped items', () => {
    const persisted = new Map<string, WatchlistItem>([
      [
        'eligible-item',
        makeWatchlistItem('eligible-item', {
          priceWhenAdded: 24_990_000,
          targetPrice: 21_000_000,
          addedAt: '2026-09-01T10:00:00.000Z',
          buyerRating: 4.7,
          reviewCount: 42,
          expertScore10: 8.8,
          expertScoreOrigin: 'external_expert',
        }),
      ],
    ]);

    const entries = [
      makeAdvisorItem(
        'eligible-item',
        { currentMinPrice: 20_000_000 },
        {
          // Intentionally stale prop snapshot to verify pre-read merge preserves live metadata
          priceWhenAdded: 19_990_000,
          targetPrice: 21_000_000,
          addedAt: '2026-12-28T00:00:00.000Z',
        }
      ),
      makeAdvisorItem('pct-item', {
        currency: 'PCT',
        isEligible: false,
        skipReason: 'pct_currency',
      }),
      makeAdvisorItem('insuff-item', { currentMinPrice: 15_000_000 }),
    ];

    const resultsBySlug: Record<string, BuyOrWaitResult> = {
      'eligible-item': makeBuyOrWaitResult(
        'eligible-item',
        { suggestedTargetPriceVnd: 18_500_000 },
        { lowestInStockPriceVnd: 20_000_000 }
      ),
      'pct-item': makeBuyOrWaitResult('pct-item', {
        currency: 'PCT',
        suggestedTargetPriceVnd: 6.2,
      }),
      'insuff-item': makeBuyOrWaitResult(
        'insuff-item',
        { insufficientData: true, suggestedTargetPriceVnd: 13_000_000 },
        { lowestInStockPriceVnd: 15_000_000 }
      ),
    };

    const outcome = syncAdvisorTargets(
      entries,
      resultsBySlug,
      (item) => {
        persisted.set(item.slug, item);
        return Array.from(persisted.values());
      },
      () => Array.from(persisted.values())
    );

    assert.equal(outcome.syncedCount, 1);
    assert.deepEqual(outcome.syncedSlugs, ['eligible-item']);
    assert.equal(outcome.failedSlugs.length, 0);
    assert.equal(outcome.skippedCount, 2);

    const updated = persisted.get('eligible-item');
    assert.ok(updated);
    assert.equal(updated.targetPrice, 18_500_000);
    assert.equal(updated.priceWhenAdded, 24_990_000);
    assert.equal(updated.addedAt, '2026-09-01T10:00:00.000Z');
    assert.equal(updated.buyerRating, 4.7);
    assert.equal(updated.reviewCount, 42);
    assert.equal(updated.expertScore10, 8.8);
    assert.equal(updated.expertScoreOrigin, 'external_expert');
  });

  it('builds bounded, safe prioritization prompts skipping PCT and hiding unverified verdicts', () => {
    const entries = [
      makeAdvisorItem('iphone-16-pro'),
      makeAdvisorItem('galaxy-s25-ultra'),
      makeAdvisorItem('bank-saving-pct', {
        currency: 'PCT',
        isEligible: false,
        skipReason: 'pct_currency',
      }),
      ...Array.from({ length: 15 }, (_, idx) =>
        makeAdvisorItem(`extra-device-${idx + 1}`)
      ),
      makeAdvisorItem('bad slug/with spaces'),
    ];
    const resultsBySlug: Record<string, BuyOrWaitResult> = {
      'iphone-16-pro': makeBuyOrWaitResult('iphone-16-pro', {
        verdict: 'buy_now',
      }),
      'galaxy-s25-ultra': makeBuyOrWaitResult('galaxy-s25-ultra', {
        verdict: 'buy_now',
        insufficientData: true,
      }),
    };

    const promptEn = buildWatchlistPrioritizePrompt({
      entries,
      resultsBySlug,
      locale: 'en',
    });
    assert.ok(promptEn);
    assert.ok(promptEn.length <= ADVISOR_CLAW_PROMPT_MAX_LEN);
    assert.match(promptEn, /iphone-16-pro: Buy now/);
    assert.match(promptEn, /galaxy-s25-ultra: insufficient data/);
    assert.doesNotMatch(promptEn, /bank-saving-pct/);
    assert.doesNotMatch(promptEn, /bad slug/);
    assert.match(promptEn, /\.\.\.and \d+ more item\(s\)\./);
    assert.equal(EM_EN_DASH_RE.test(promptEn), false);

    const promptVi = buildWatchlistPrioritizePrompt({
      entries: [makeAdvisorItem('iphone-16-pro')],
      resultsBySlug,
      locale: 'vi',
    });
    assert.ok(promptVi);
    assert.match(promptVi, /iphone-16-pro: Nên mua ngay/);
    assert.equal(EM_EN_DASH_RE.test(promptVi), false);

    assert.equal(
      buildWatchlistPrioritizePrompt({
        entries: [
          makeAdvisorItem('only-pct', {
            currency: 'PCT',
            isEligible: false,
            skipReason: 'pct_currency',
          }),
        ],
        resultsBySlug: {},
        locale: 'en',
      }),
      null
    );
  });

  it('renders Ask DOS Claw prioritize button only when assistant flag is enabled', () => {
    const prevEnv = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    const items = [makeAdvisorItem('iphone-16-pro')];
    const initialResults = {
      'iphone-16-pro': makeBuyOrWaitResult('iphone-16-pro', {
        verdict: 'buy_now',
      }),
    };
    try {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      const hiddenHtml = renderWithProviders(
        React.createElement(WatchlistAiAdvisor, {
          items,
          locale: 'en',
          initialResults,
        }),
        'en'
      );
      assert.doesNotMatch(hiddenHtml, /data-testid="ai-advisor-ask-claw-btn"/);

      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
      const shownEn = renderWithProviders(
        React.createElement(WatchlistAiAdvisor, {
          items,
          locale: 'en',
          initialResults,
        }),
        'en'
      );
      assert.match(shownEn, /data-testid="ai-advisor-ask-claw-btn"/);
      assert.match(shownEn, /Ask DOS Claw to prioritize my watchlist/);

      const shownVi = renderWithProviders(
        React.createElement(WatchlistAiAdvisor, {
          items,
          locale: 'vi',
          initialResults,
        }),
        'vi'
      );
      assert.match(shownVi, /Hỏi DOS Claw ưu tiên danh sách/);
      assert.equal(EM_EN_DASH_RE.test(shownVi), false);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      } else {
        process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevEnv;
      }
    }
  });
});

describe('WatchlistAiAdvisor Wave 261 state/UX fixes (DOS/Rate#7042)', () => {
  it('filters errorCount and failedEligible to current eligible slugs so removed items clear phantom errors', () => {
    const remainingOk = makeAdvisorItem('keep-ok');
    const remainingErr = makeAdvisorItem('keep-err');
    const errors: Record<string, string> = {
      'keep-err': 'Rate limit reached.',
      'removed-err': 'Server timeout.',
    };

    const failed = getFailedEligibleAdvisorItems(
      [remainingOk, remainingErr],
      errors
    );
    assert.deepEqual(
      failed.map((entry) => entry.item.slug),
      ['keep-err']
    );

    // When all failed items have been removed from eligible, error banner disappears
    // and All (N) reflects only current eligible items.
    const htmlCleared = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items: [remainingOk],
        locale: 'en',
        initialResults: {
          'keep-ok': makeBuyOrWaitResult('keep-ok', { verdict: 'buy_now' }),
        },
        initialErrors: {
          'removed-err': 'Server timeout.',
        },
      }),
      'en'
    );
    assert.doesNotMatch(htmlCleared, /data-testid="ai-advisor-error-summary"/);
    assert.doesNotMatch(
      htmlCleared,
      /data-testid="ai-advisor-retry-failed-btn"/
    );
    assert.match(htmlCleared, /All \(1\)/);

    // Mixed eligible + removed error only counts the eligible failure in banner and All (N).
    const htmlScoped = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items: [remainingOk, remainingErr],
        locale: 'en',
        initialResults: {
          'keep-ok': makeBuyOrWaitResult('keep-ok', { verdict: 'buy_now' }),
        },
        initialErrors: errors,
      }),
      'en'
    );
    assert.match(htmlScoped, /1 item\(s\) failed to load/);
    assert.match(htmlScoped, /All \(2\)/);
  });

  it('renders bulk retry button inside error summary with accessible loading attributes and scoped append retry', () => {
    const items = [
      makeAdvisorItem('ok-item'),
      makeAdvisorItem('fail-a'),
      makeAdvisorItem('fail-b'),
    ];
    const htmlEn = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items,
        locale: 'en',
        initialResults: {
          'ok-item': makeBuyOrWaitResult('ok-item', { verdict: 'good_price' }),
        },
        initialErrors: {
          'fail-a': 'Network error.',
          'fail-b': 'Rate limit reached.',
          'removed-c': 'Gone.',
        },
      }),
      'en'
    );

    const summaryStart = htmlEn.indexOf(
      'data-testid="ai-advisor-error-summary"'
    );
    const summaryEnd = htmlEn.indexOf('data-testid="ai-advisor-filters"');
    assert.ok(summaryStart >= 0 && summaryEnd > summaryStart);
    const summaryHtml = htmlEn.slice(summaryStart, summaryEnd);
    assert.match(summaryHtml, /data-testid="ai-advisor-retry-failed-btn"/);
    assert.match(summaryHtml, /type="button"/);
    assert.match(summaryHtml, /aria-disabled="false"/);
    assert.match(summaryHtml, /min-h-11/);
    assert.match(summaryHtml, /sm:min-h-9/);
    assert.match(summaryHtml, /Retry failed \(2\)/);

    const htmlVi = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items,
        locale: 'vi',
        initialErrors: {
          'fail-a': 'Lỗi mạng.',
        },
      }),
      'vi'
    );
    assert.match(htmlVi, /Thử lại mục lỗi \(1\)/);
    assert.equal(EM_EN_DASH_RE.test(htmlVi), false);

    const src = readFileSync(advisorPath, 'utf8');
    assert.match(src, /aria-disabled=\{status === 'running'\}/);
    assert.match(
      src,
      /runAnalysis\(failedEligible,\s*\{\s*forceRefresh:\s*true,\s*append:\s*true,?\s*\}\)/
    );
    // Append retries keep existing errors until each item resolves ok/skip_pct so Cancel
    // never drops unfinished items and aria-disabled stays visible while retrying.
    assert.doesNotMatch(
      src,
      /if \(!options\?\.append\)[\s\S]{0,300}\}\s*else\s*\{\s*setErrors\(/
    );
    assert.match(
      src,
      /if \(outcome\.kind === 'ok'\)[\s\S]{0,350}setErrors\(\(prev\) => \{\s*if \(!Object\.hasOwn\(prev, slug\)\) return prev;/
    );
    assert.match(
      src,
      /else if \(outcome\.kind === 'skip_pct'\) \{\s*setErrors\(\(prev\) => \{\s*if \(!Object\.hasOwn\(prev, slug\)\) return prev;/
    );
  });

  it('shows filter pills when all results are insufficientData and filters the insufficient_data bucket', () => {
    const items = [
      makeAdvisorItem('buy-item'),
      makeAdvisorItem('insuff-1'),
      makeAdvisorItem('insuff-2'),
    ];
    const results: Record<string, BuyOrWaitResult> = {
      'buy-item': makeBuyOrWaitResult('buy-item', { verdict: 'buy_now' }),
      'insuff-1': makeBuyOrWaitResult('insuff-1', {
        verdict: 'buy_now',
        insufficientData: true,
      }),
      'insuff-2': makeBuyOrWaitResult('insuff-2', {
        verdict: 'good_price',
        insufficientData: true,
      }),
    };
    const errors: Record<string, string> = {};

    const onlyInsuff = filterAdvisorEntries({
      eligible: items,
      results,
      errors,
      activeBucket: 'insufficient_data',
      status: 'done',
    });
    assert.deepEqual(
      onlyInsuff.map((entry) => entry.item.slug),
      ['insuff-1', 'insuff-2']
    );

    const onlyBuyNow = filterAdvisorEntries({
      eligible: items,
      results,
      errors,
      activeBucket: 'buy_now',
      status: 'done',
    });
    assert.deepEqual(
      onlyBuyNow.map((entry) => entry.item.slug),
      ['buy-item']
    );

    const allOnlyInsuffHtml = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items: [makeAdvisorItem('insuff-1')],
        locale: 'vi',
        initialResults: {
          'insuff-1': results['insuff-1']!,
        },
      }),
      'vi'
    );
    assert.match(allOnlyInsuffHtml, /data-testid="ai-advisor-filters"/);
    assert.match(
      allOnlyInsuffHtml,
      /data-testid="ai-advisor-filter-insufficient_data"/
    );
    assert.match(allOnlyInsuffHtml, /Chưa đủ dữ liệu \(1\)/);
    assert.match(allOnlyInsuffHtml, /Tất cả \(1\)/);
    assert.equal(EM_EN_DASH_RE.test(allOnlyInsuffHtml), false);

    // Mixed view also renders insufficient_data pill alongside verdict counts.
    const mixedHtml = renderWithProviders(
      React.createElement(WatchlistAiAdvisor, {
        items,
        locale: 'en',
        initialResults: results,
      }),
      'en'
    );
    assert.match(
      mixedHtml,
      /data-testid="ai-advisor-filter-insufficient_data"/
    );
    assert.match(mixedHtml, /Insufficient data \(2\)/);
    assert.match(mixedHtml, /Buy now \(1\)/);
    assert.match(mixedHtml, /All \(3\)/);
  });

  it('tracks advisorLocale in autoStartCompletedRef and updates it on cancel for vi <-> en re-scans', () => {
    const src = readFileSync(advisorPath, 'utf8');
    assert.match(
      src,
      /const autoStartedRef = useRef<WatchlistAiAdvisorLocale \| null>\(null\);/
    );
    assert.match(
      src,
      /const autoStartCompletedRef = useRef<WatchlistAiAdvisorLocale \| null>\(null\);/
    );
    // Clear previous completed locale when starting a new locale scan so vi -> en -> vi
    // cannot abort en and stall in running state.
    assert.match(
      src,
      /const targetLocale = advisorLocale;\s*autoStartCompletedRef\.current = null;\s*autoStartedRef\.current = targetLocale;/
    );
    assert.match(src, /autoStartCompletedRef\.current = targetLocale;/);
    assert.match(
      src,
      /handleCancelScan = useCallback\(\(\) => \{\s*autoStartCompletedRef\.current = advisorLocale;/
    );
    assert.match(
      src,
      /\[advisorLocale, autoStart, runAnalysis, stopActiveScan\]/
    );
  });
});
