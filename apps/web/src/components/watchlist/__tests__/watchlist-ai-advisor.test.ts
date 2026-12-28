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
  ADVISOR_MAX_CONCURRENCY,
  buildAdvisorCacheKey,
  buildAdvisorComboHref,
  clampAdvisorConcurrency,
  formatDeltaVsPriorFloor,
  isAdvisorTargetSyncEligible,
  parseBuyOrWaitApiPayload,
  partitionAdvisorItems,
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
import WatchlistWorkspace from '../WatchlistWorkspace';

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
    assert.equal(vi.bulkSyncBtn(3), 'Đồng bộ 3 giá mục tiêu AI');
    assert.equal(en.bulkSyncBtn(1), 'Sync 1 smart target');
    assert.equal(en.bulkSyncBtn(2), 'Sync 2 smart targets');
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
      'too-high': makeBuyOrWaitResult('too-high', {
        suggestedTargetPriceVnd: 17_500_000,
      }),
    };

    const outcome = syncAdvisorTargets(entries, resultsBySlug, (item) => {
      upserted.push(item);
      return upserted;
    });

    assert.equal(outcome.syncedCount, 1);
    assert.deepEqual(outcome.syncedSlugs, ['sync-me']);
    assert.equal(upserted.length, 1);
    assert.equal(upserted[0]?.targetPrice, 17_200_000);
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
            { deltaVsPriorFloorPct: -2.0, priorFloorPriceVnd: 12_250_000 }
          ),
          'item-wait': makeBuyOrWaitResult(
            'item-wait',
            {
              verdict: 'wait_for_drop',
              confidence: 64,
              confidenceBand: 'medium',
              suggestedTargetPriceVnd: 21_500_000,
            },
            { deltaVsPriorFloorPct: 5.5, priorFloorPriceVnd: 23_700_000 }
          ),
          'item-avoid': makeBuyOrWaitResult(
            'item-avoid',
            {
              verdict: 'avoid_inflated',
              confidence: 81,
              confidenceBand: 'high',
              suggestedTargetPriceVnd: 7_500_000,
            },
            { deltaVsPriorFloorPct: 14.0, priorFloorPriceVnd: 7_900_000 }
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
    assert.match(html, /Sync 4 smart targets/);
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
