import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type {
  VersusAiTimingItemInput,
  VersusAiTimingPayload,
} from '../VersusAiTimingVerdict';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPARE_DIR = join(HERE, '..');

function makeItem(
  slug: string,
  name: string,
  overrides?: Partial<VersusAiTimingItemInput>
): VersusAiTimingItemInput {
  return {
    slug,
    name,
    brand: 'Apple',
    categorySlug: 'smartphones',
    categoryPath: '/smartphones',
    thumbnail: `https://cdn.rate.vn/${slug}.webp`,
    minPrice: 25_000_000,
    entityType: 'product',
    currency: 'VND',
    ...overrides,
  };
}

function makePayload(
  overrides?: Partial<VersusAiTimingPayload>
): VersusAiTimingPayload {
  return {
    slug: 'iphone-16-pro',
    locale: 'vi',
    currency: 'VND',
    verdict: 'buy_now',
    insufficientData: false,
    confidence: 84,
    confidenceBand: 'high',
    suggestedTargetPriceVnd: 24_500_000,
    reasons: ['Gia thap hon day 30 ngay.'],
    signals: {
      isOmnibusCertified: true,
      observedSpanDays: 45,
      validObservationCount: 42,
      percentile90d: 14,
      lowestInStockPriceVnd: 24_990_000,
      inStockOfferCount: 4,
      trustedOfferCount: 2,
    },
    ...overrides,
  };
}

function createMemoryStorage(options?: {
  throwOnSet?: boolean;
  dropOnSet?: boolean;
}) {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (options?.throwOnSet) {
        throw new Error('QuotaExceededError');
      }
      if (!options?.dropOnSet) {
        store.set(key, value);
      }
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function installMockWindow(storage: ReturnType<typeof createMemoryStorage>) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const mockWindow = {
    localStorage: storage,
    location: { hash: '' },
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const fn of set) {
        if (typeof fn === 'function') fn(event);
        else fn.handleEvent(event);
      }
      return true;
    },
  };
  (globalThis as { window?: unknown }).window = mockWindow;
  return {
    mockWindow,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

describe('VersusAiTimingVerdict & LazyVersusAiTimingVerdict (DOS/Rate#5992)', () => {
  it('enforces source hygiene: ASCII hyphens, 5-star only, zero consumer export controls, and scoreboard mount order', () => {
    const newFiles = [
      'versus-ai-timing-copy.ts',
      'VersusAiTimingVerdict.tsx',
      'LazyVersusAiTimingVerdict.tsx',
    ];
    for (const filename of newFiles) {
      const source = readFileSync(join(COMPARE_DIR, filename), 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(source),
        false,
        `${filename} must contain zero Unicode em/en-dashes`
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(source),
        false,
        `${filename} must never include /10 rating strings`
      );
      assert.equal(
        /thang\s*10/i.test(source),
        false,
        `${filename} must never mention thang 10`
      );
      assert.equal(
        /\b(exportCsv|exportJson|exportMarkdown|createObjectURL|text\/csv|text\/markdown)\b/.test(
          source
        ),
        false,
        `${filename} must contain zero consumer export controls`
      );
    }

    const lazySrc = readFileSync(
      join(COMPARE_DIR, 'LazyVersusAiTimingVerdict.tsx'),
      'utf8'
    );
    assert.match(lazySrc, /React\.lazy/);
    assert.match(lazySrc, /import\(['"]\.\/VersusAiTimingVerdict['"]\)/);
    assert.doesNotMatch(
      lazySrc,
      /from\s+['"]@\/components\/watchlist\/watchlist-store['"]/,
      'Lazy wrapper must keep watchlist-store out of initial JS'
    );

    const scoreboardSrc = readFileSync(
      join(COMPARE_DIR, 'VersusInteractiveScoreboard.tsx'),
      'utf8'
    );
    assert.equal(
      scoreboardSrc.includes('LazyVersusAiTimingVerdict'),
      false,
      'VersusInteractiveScoreboard must stay decoupled from LazyVersusAiTimingVerdict'
    );

    const comparePageSrc = readFileSync(
      join(COMPARE_DIR, '../../app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );
    const scoreboardIdx = comparePageSrc.indexOf(
      '<VersusInteractiveScoreboard'
    );
    const mountIdx = comparePageSrc.indexOf('<LazyVersusAiTimingVerdict');
    assert.ok(scoreboardIdx > 0, 'VersusInteractiveScoreboard must exist');
    assert.ok(
      mountIdx > scoreboardIdx,
      'LazyVersusAiTimingVerdict must mount right after VersusInteractiveScoreboard'
    );
  });

  it('resolves locales, templates, and clean vi/en copy', async () => {
    const {
      formatVersusAiTimingTemplate,
      getVersusAiTimingCopy,
      resolveVersusAiTimingLocale,
    } = await import('../versus-ai-timing-copy');

    assert.equal(resolveVersusAiTimingLocale('vi'), 'vi');
    assert.equal(resolveVersusAiTimingLocale('vi-VN'), 'vi');
    assert.equal(resolveVersusAiTimingLocale('en'), 'en');
    assert.equal(resolveVersusAiTimingLocale('en-US'), 'en');
    assert.equal(resolveVersusAiTimingLocale(undefined), 'vi');

    const vi = getVersusAiTimingCopy('vi');
    const en = getVersusAiTimingCopy('en');
    assert.ok(vi.subtitle.includes('Rate'));
    assert.ok(en.subtitle.includes('Rate'));
    assert.equal(
      formatVersusAiTimingTemplate('{a} - {b}', { a: 'Alpha', b: 2 }),
      'Alpha - 2'
    );
    assert.equal(formatVersusAiTimingTemplate('{missing}', {}), '{missing}');
  });

  it('validates API envelopes strictly and rejects mismatched slugs or unsafe payloads', async () => {
    const { buildVersusAiTimingApiUrl, parseVersusAiTimingResponse } =
      await import('../VersusAiTimingVerdict');

    assert.equal(
      buildVersusAiTimingApiUrl('iphone-16-pro', 'en-US'),
      '/api/v1/rate/buy-or-wait?slug=iphone-16-pro&locale=en'
    );
    assert.equal(
      buildVersusAiTimingApiUrl('../bad', 'vi'),
      '/api/v1/rate/buy-or-wait?slug=&locale=vi'
    );

    const valid = parseVersusAiTimingResponse(
      {
        ok: true,
        data: {
          slug: 'iphone-16-pro',
          locale: 'en',
          currency: 'VND',
          verdict: 'good_price',
          confidence: 140,
          suggestedTargetPriceVnd: 23_990_000,
          reasons: ['r1', 'r2', 'r3', 'r4'],
          signals: {
            isOmnibusCertified: true,
            observedSpanDays: 42.9,
            validObservationCount: 38,
            percentile90d: 28.4,
            lowestInStockPriceVnd: 24_990_000,
            inStockOfferCount: 5,
            trustedOfferCount: 3,
          },
        },
      },
      'iphone-16-pro'
    );
    assert.equal(valid.kind, 'ok');
    if (valid.kind === 'ok') {
      assert.equal(valid.data.confidence, 100);
      assert.equal(valid.data.confidenceBand, 'high');
      assert.equal(valid.data.reasons.length, 3);
      assert.equal(valid.data.signals.observedSpanDays, 42);
      assert.equal(valid.data.signals.percentile90d, 28);
    }

    const pct = parseVersusAiTimingResponse({
      ok: true,
      data: {
        slug: 'savings-12m',
        currency: ' pct ',
        verdict: 'good_price',
        confidence: 70,
      },
    });
    assert.deepEqual(pct, { kind: 'skip_pct' });

    for (const badCurrency of ['USD', 'EUR', '', undefined, null, 123]) {
      assert.deepEqual(
        parseVersusAiTimingResponse(
          {
            ok: true,
            data: {
              slug: 'iphone-16-pro',
              currency: badCurrency,
              verdict: 'buy_now',
              confidence: 80,
            },
          },
          'iphone-16-pro'
        ),
        { kind: 'invalid' },
        `must reject currency ${String(badCurrency)}`
      );
    }

    assert.deepEqual(
      parseVersusAiTimingResponse(
        {
          ok: true,
          data: {
            slug: 'wrong-product',
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 80,
          },
        },
        'iphone-16-pro'
      ),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseVersusAiTimingResponse(
        {
          ok: true,
          data: {
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 80,
          },
        },
        'iphone-16-pro'
      ),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseVersusAiTimingResponse(
        {
          ok: true,
          data: {
            slug: '   ',
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 80,
          },
        },
        'iphone-16-pro'
      ),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseVersusAiTimingResponse(
        {
          ok: true,
          data: {
            slug: 'iphone-16-pro',
            currency: 'VND',
            verdict: 'buy_now',
            confidence: 80,
          },
        },
        '../bad'
      ),
      { kind: 'invalid' }
    );
    const withSignalMeta = parseVersusAiTimingResponse(
      {
        ok: true,
        data: {
          slug: 'iphone-16-pro',
          currency: ' vnd ',
          verdict: 'wait_for_drop',
          insufficientData: true,
          confidence: 30,
          signals: {
            omnibusStatus: 'blackout_gap',
            windowTruncated: true,
            observedSpanDays: 35,
          },
        },
      },
      'iphone-16-pro'
    );
    assert.equal(withSignalMeta.kind, 'ok');
    if (withSignalMeta.kind === 'ok') {
      assert.equal(withSignalMeta.data.currency, 'VND');
      assert.equal(withSignalMeta.data.signals.omnibusStatus, 'blackout_gap');
      assert.equal(withSignalMeta.data.signals.windowTruncated, true);
    }
    assert.deepEqual(parseVersusAiTimingResponse({ ok: false, data: {} }), {
      kind: 'invalid',
    });
    assert.deepEqual(
      parseVersusAiTimingResponse({
        ok: true,
        data: { currency: 'VND', verdict: 'unknown', confidence: 50 },
      }),
      { kind: 'invalid' }
    );
    assert.deepEqual(
      parseVersusAiTimingResponse({
        ok: true,
        data: { currency: 'VND', verdict: 'buy_now', confidence: Number.NaN },
      }),
      { kind: 'invalid' }
    );
  });

  it('explains insufficientData from the actual primary reason or signal metadata', async () => {
    const { resolveVersusInsufficientDataNote } =
      await import('../VersusAiTimingVerdict');

    const baseSignals = makePayload().signals;
    assert.equal(
      resolveVersusInsufficientDataNote(
        {
          reasons: ['Hiện chưa có nơi bán còn hàng đã xác minh.'],
          signals: { ...baseSignals, observedSpanDays: 12 },
        },
        'vi'
      ),
      'Hiện chưa có nơi bán còn hàng đã xác minh.'
    );

    const truncatedNote = resolveVersusInsufficientDataNote(
      {
        reasons: [],
        signals: {
          ...baseSignals,
          omnibusStatus: 'partial_window',
          windowTruncated: true,
          observedSpanDays: 45,
        },
      },
      'en'
    );
    assert.match(truncatedNote, /pagination cap/i);

    const blackoutNote = resolveVersusInsufficientDataNote(
      {
        reasons: [],
        signals: {
          ...baseSignals,
          omnibusStatus: 'blackout_gap',
          observedSpanDays: 35,
        },
      },
      'en'
    );
    assert.match(blackoutNote, /tracking gap/i);

    const noInStockNote = resolveVersusInsufficientDataNote(
      {
        reasons: [],
        signals: {
          ...baseSignals,
          omnibusStatus: 'insufficient_history',
          lowestInStockPriceVnd: null,
          inStockOfferCount: 0,
        },
      },
      'en'
    );
    assert.match(noInStockNote, /in-stock/i);

    const shortSpanNote = resolveVersusInsufficientDataNote(
      {
        reasons: [],
        signals: {
          ...baseSignals,
          omnibusStatus: 'partial_window',
          observedSpanDays: 14,
        },
      },
      'en'
    );
    assert.match(shortSpanNote, /14/);

    const fallbackNote = resolveVersusInsufficientDataNote(
      {
        reasons: [],
        signals: {
          ...baseSignals,
          omnibusStatus: null,
          observedSpanDays: 45,
        },
      },
      'en'
    );
    assert.doesNotMatch(fallbackNote, /fewer than 30 days/i);

    const componentSrc = readFileSync(
      join(COMPARE_DIR, 'VersusAiTimingVerdict.tsx'),
      'utf8'
    );
    assert.match(
      componentSrc,
      /const handleAutoWatch = useCallback\([\s\S]*?if \(data\.insufficientData\) \{[\s\S]*?return;/
    );

    const comparePageSrc = readFileSync(
      join(COMPARE_DIR, '../../app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );
    assert.match(
      comparePageSrc,
      /switcherPeerCount[\s\S]*?localizedCategoryLabel/
    );
    assert.doesNotMatch(
      comparePageSrc,
      /switcherPeerCount[\s\S]{0,160}\{catSlug\}/
    );
    assert.match(comparePageSrc, /categoryLabel=\{localizedCategoryLabel\}/);

    const switcherSrc = readFileSync(
      join(COMPARE_DIR, 'VersusMatchupSwitcher.tsx'),
      'utf8'
    );
    assert.match(switcherSrc, /switcherPeerCount[\s\S]*?displayCategoryLabel/);
    assert.doesNotMatch(
      switcherSrc,
      /switcherPeerCount[\s\S]{0,160}\{categorySlug\}/
    );
  });

  it('skips non-retail entities and PCT-quoted items before fetching', async () => {
    const { resolveVersusItemEligibility } =
      await import('../VersusAiTimingVerdict');

    assert.equal(
      resolveVersusItemEligibility(makeItem('iphone-16', 'iPhone 16')),
      'eligible'
    );
    assert.equal(
      resolveVersusItemEligibility(
        makeItem('cafe-abc', 'Cafe ABC', {
          categorySlug: 'cafes',
          entityType: 'place',
        })
      ),
      'skipped_non_retail'
    );
    assert.equal(
      resolveVersusItemEligibility(
        makeItem('bank-xyz', 'Bank XYZ', {
          categorySlug: 'banks',
          entityType: 'organization',
        })
      ),
      'skipped_non_retail'
    );
    assert.equal(
      resolveVersusItemEligibility(
        makeItem('savings-12m', 'Savings 12m', {
          categorySlug: 'bank-savings',
          currency: 'PCT',
        })
      ),
      'skipped_pct'
    );
  });

  it('applies deterministic verdict ranking and tie-breaking', async () => {
    const { compareVersusTimingPair } =
      await import('../VersusAiTimingVerdict');
    const itemA = { name: 'Alpha' };
    const itemB = { name: 'Beta' };

    const r1 = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: { status: 'loaded', data: makePayload({ verdict: 'buy_now' }) },
      stateB: {
        status: 'loaded',
        data: makePayload({ verdict: 'good_price' }),
      },
      locale: 'en',
    });
    assert.equal(r1.winner, 'A');
    assert.equal(r1.reason, 'buy_now');

    const r2 = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          signals: { ...makePayload().signals, percentile90d: 35 },
        }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          signals: { ...makePayload().signals, percentile90d: 18 },
        }),
      },
      locale: 'en',
    });
    assert.equal(r2.winner, 'B');
    assert.equal(r2.reason, 'same_verdict_percentile');

    const r3 = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          confidence: 88,
          signals: { ...makePayload().signals, percentile90d: 25 },
        }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          confidence: 70,
          signals: { ...makePayload().signals, percentile90d: 25 },
        }),
      },
      locale: 'en',
    });
    assert.equal(r3.winner, 'A');
    assert.equal(r3.reason, 'same_verdict_confidence');

    const r4 = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          confidence: 80,
          signals: { ...makePayload().signals, percentile90d: 25 },
        }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({
          verdict: 'good_price',
          confidence: 82,
          signals: { ...makePayload().signals, percentile90d: 25 },
        }),
      },
      locale: 'en',
    });
    assert.equal(r4.winner, 'tie');
    assert.equal(r4.reason, 'tie');

    const rWait = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({ verdict: 'wait_for_drop' }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({ verdict: 'wait_for_drop' }),
      },
      locale: 'en',
    });
    assert.equal(rWait.reason, 'both_wait');

    const rAvoid = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({ verdict: 'avoid_inflated' }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({ verdict: 'avoid_inflated' }),
      },
      locale: 'en',
    });
    assert.equal(rAvoid.reason, 'both_avoid');

    const rSingleCaution = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({ verdict: 'wait_for_drop' }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({ insufficientData: true }),
      },
      locale: 'en',
    });
    assert.equal(rSingleCaution.winner, 'none');
    assert.equal(rSingleCaution.reason, 'single_caution');

    const rSingleReadyEvaluatedInsufficient = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({ verdict: 'buy_now' }),
      },
      stateB: {
        status: 'loaded',
        data: makePayload({ insufficientData: true }),
      },
      locale: 'en',
    });
    assert.equal(rSingleReadyEvaluatedInsufficient.winner, 'A');
    assert.equal(rSingleReadyEvaluatedInsufficient.reason, 'single_ready');

    const rPartialError = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: {
        status: 'loaded',
        data: makePayload({ verdict: 'buy_now' }),
      },
      stateB: { status: 'error' },
      locale: 'en',
    });
    assert.equal(rPartialError.winner, 'none');
    assert.equal(rPartialError.reason, 'partial_error');
    assert.match(rPartialError.summary, /Beta/);

    const rPartialErrorWithInsufficient = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: { status: 'error' },
      stateB: {
        status: 'loaded',
        data: makePayload({ insufficientData: true }),
      },
      locale: 'en',
    });
    assert.equal(rPartialErrorWithInsufficient.winner, 'none');
    assert.equal(rPartialErrorWithInsufficient.reason, 'partial_error');
    assert.match(rPartialErrorWithInsufficient.summary, /Alpha/);

    const rBothError = compareVersusTimingPair({
      itemA,
      itemB,
      stateA: { status: 'error' },
      stateB: { status: 'error' },
      locale: 'en',
    });
    assert.equal(rBothError.winner, 'none');
    assert.equal(rBothError.reason, 'load_error');
  });

  it('persists watchlist items and fails closed when storage rejects writes', async () => {
    const { buildVersusTimingWatchlistItem, persistVersusTimingWatchlistItem } =
      await import('../VersusAiTimingVerdict');
    const { getWatchlist } =
      await import('@/components/watchlist/watchlist-store');

    const item = makeItem('iphone-16-pro', 'iPhone 16 Pro');
    const wlItem = buildVersusTimingWatchlistItem({
      item,
      priceWhenAdded: 25_000_000,
      targetPrice: 23_500_000,
      addedAt: '2026-12-28T00:00:00.000Z',
    });

    const okStorage = createMemoryStorage();
    const okEnv = installMockWindow(okStorage);
    try {
      const res = persistVersusTimingWatchlistItem(wlItem);
      assert.deepEqual(res, { ok: true, targetPrice: 23_500_000 });
      const stored = getWatchlist();
      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.targetPrice, 23_500_000);
    } finally {
      okEnv.restore();
    }

    // Preserves existing baseline metadata when updating targetPrice (Codex P1).
    const mergeStorage = createMemoryStorage();
    const mergeEnv = installMockWindow(mergeStorage);
    try {
      const { upsertWatchlistItem } =
        await import('@/components/watchlist/watchlist-store');
      upsertWatchlistItem({
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro (Original)',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: 'https://cdn.rate.vn/orig.webp',
        priceWhenAdded: 30_000_000,
        targetPrice: 28_000_000,
        currency: 'VND',
        addedAt: '2026-11-01T00:00:00.000Z',
        buyerRating: 4.8,
        reviewCount: 42,
        expertScore10: 8.6,
        expertScoreOrigin: 'external_expert',
      });
      const updated = persistVersusTimingWatchlistItem(
        buildVersusTimingWatchlistItem({
          item,
          priceWhenAdded: 25_000_000,
          targetPrice: 23_500_000,
          addedAt: '2026-12-28T00:00:00.000Z',
        })
      );
      assert.deepEqual(updated, { ok: true, targetPrice: 23_500_000 });
      const after = getWatchlist();
      assert.equal(after.length, 1);
      assert.equal(after[0]?.targetPrice, 23_500_000);
      assert.equal(after[0]?.priceWhenAdded, 30_000_000);
      assert.equal(after[0]?.addedAt, '2026-11-01T00:00:00.000Z');
      assert.equal(after[0]?.buyerRating, 4.8);
      assert.equal(after[0]?.reviewCount, 42);
      assert.equal(after[0]?.expertScore10, 8.6);
      assert.equal(after[0]?.expertScoreOrigin, 'external_expert');
      assert.equal(after[0]?.thumbnail, 'https://cdn.rate.vn/orig.webp');
    } finally {
      mergeEnv.restore();
    }

    const dropStorage = createMemoryStorage({ dropOnSet: true });
    const dropEnv = installMockWindow(dropStorage);
    try {
      const res = persistVersusTimingWatchlistItem(wlItem);
      assert.deepEqual(res, { ok: false });
    } finally {
      dropEnv.restore();
    }

    const throwStorage = createMemoryStorage({ throwOnSet: true });
    const throwEnv = installMockWindow(throwStorage);
    try {
      const res = persistVersusTimingWatchlistItem(wlItem);
      assert.deepEqual(res, { ok: false });
    } finally {
      throwEnv.restore();
    }
  });

  it('hardens fetch calls with redirect error, bounded JSON, 404 handling, and abort cleanup', async () => {
    const { fetchVersusAiTimingItem } =
      await import('../VersusAiTimingVerdict');

    let capturedInit: RequestInit | undefined;
    const okRes = await fetchVersusAiTimingItem('iphone-16-pro', 'en', {
      fetchImpl: async (_url, init) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({
            ok: true,
            data: makePayload({ slug: 'iphone-16-pro', locale: 'en' }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(okRes?.status, 'loaded');

    const notFound = await fetchVersusAiTimingItem('missing-phone', 'vi', {
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    assert.deepEqual(notFound, { status: 'not_found' });

    const tooLarge = await fetchVersusAiTimingItem('big-phone', 'vi', {
      fetchImpl: async () =>
        new Response('x'.repeat(70_000), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.deepEqual(tooLarge, { status: 'error' });

    const callerAbort = new AbortController();
    const aborted = await fetchVersusAiTimingItem('iphone-16-pro', 'vi', {
      signal: callerAbort.signal,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
          callerAbort.abort();
        }),
    });
    assert.equal(aborted, null);

    const timedOut = await fetchVersusAiTimingItem('slow-phone', 'vi', {
      timeoutMs: 15,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Timeout', 'AbortError'));
          });
        }),
    });
    assert.deepEqual(timedOut, { status: 'error' });
  });

  it('observes viewport mounting and cleans up IntersectionObserver listeners', async () => {
    const { VERSUS_AI_TIMING_OBSERVER_OPTIONS, observeVersusAiTimingMount } =
      await import('../LazyVersusAiTimingVerdict');

    assert.equal(VERSUS_AI_TIMING_OBSERVER_OPTIONS.rootMargin, '400px 0px');

    const prevIO = (globalThis as { IntersectionObserver?: unknown })
      .IntersectionObserver;
    let disconnectCount = 0;
    let callback:
      | ((
          entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>
        ) => void)
      | null = null;
    class FakeObserver {
      constructor(
        cb: (
          entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>
        ) => void
      ) {
        callback = cb;
      }
      observe() {}
      disconnect() {
        disconnectCount += 1;
      }
    }
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
      FakeObserver;
    try {
      let entered = 0;
      const stop = observeVersusAiTimingMount({} as Element, () => {
        entered += 1;
      });
      assert.equal(entered, 0);
      callback!([{ isIntersecting: true, intersectionRatio: 0.2 }]);
      assert.equal(entered, 1);
      assert.equal(disconnectCount, 1);
      stop();
      assert.equal(disconnectCount, 1);
    } finally {
      if (prevIO === undefined) {
        delete (globalThis as { IntersectionObserver?: unknown })
          .IntersectionObserver;
      } else {
        (
          globalThis as { IntersectionObserver?: unknown }
        ).IntersectionObserver = prevIO;
      }
    }
  });

  it('renders CLS-safe SSR skeleton and accessible side-by-side verdict markup', async () => {
    const [
      { LazyVersusAiTimingVerdict, VersusAiTimingSkeleton },
      { VersusAiTimingVerdict },
    ] = await Promise.all([
      import('../LazyVersusAiTimingVerdict'),
      import('../VersusAiTimingVerdict'),
    ]);

    const skeletonHtml = renderToStaticMarkup(
      React.createElement(VersusAiTimingSkeleton, { locale: 'vi' })
    );
    assert.ok(skeletonHtml.includes('min-h-[168px]'));
    assert.ok(skeletonHtml.includes('data-lazy-section="versus-ai-timing"'));
    assert.ok(skeletonHtml.includes('role="status"'));

    const itemA = makeItem('iphone-16-pro', 'iPhone 16 Pro');
    const itemB = makeItem('galaxy-s25-ultra', 'Galaxy S25 Ultra');

    const lazyHtml = renderToStaticMarkup(
      React.createElement(LazyVersusAiTimingVerdict, {
        itemA,
        itemB,
        locale: 'en',
      })
    );
    assert.ok(lazyHtml.includes('id="versus-ai-timing"'));
    assert.ok(lazyHtml.includes('min-h-[168px]'));

    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages: {}, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(VersusAiTimingVerdict, {
          itemA,
          itemB,
          locale: 'en',
          initialStates: {
            a: {
              status: 'loaded',
              data: makePayload({
                slug: 'iphone-16-pro',
                verdict: 'buy_now',
                confidence: 84,
              }),
            },
            b: {
              status: 'loaded',
              data: makePayload({
                slug: 'galaxy-s25-ultra',
                verdict: 'wait_for_drop',
                confidence: 62,
                confidenceBand: 'medium',
                suggestedTargetPriceVnd: 22_000_000,
              }),
            },
          },
        })
      )
    );
    assert.ok(html.includes('data-testid="versus-ai-timing-card"'));
    assert.ok(html.includes('<h2'));
    assert.equal(html.includes('<h3'), false);
    assert.ok(html.includes('data-testid="versus-ai-timing-recommendation"'));
    assert.ok(html.includes('data-winner="A"'));
    assert.ok(html.includes('<progress'));
    assert.ok(html.includes('min-h-[44px]'));
    assert.ok(html.includes('data-testid="versus-ai-timing-autowatch-a"'));
    assert.ok(html.includes('data-testid="versus-ai-timing-autowatch-b"'));
    assert.ok(html.includes('/watchlist'));
    assert.equal(html.includes('/10'), false);
    assert.equal(/[\u2013\u2014]/.test(html), false);

    const partialErrorHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'vi', messages: {}, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(VersusAiTimingVerdict, {
          itemA,
          itemB,
          locale: 'vi',
          initialStates: {
            a: {
              status: 'loaded',
              data: makePayload({
                slug: 'iphone-16-pro',
                verdict: 'good_price',
              }),
            },
            b: { status: 'error' },
          },
        })
      )
    );
    assert.ok(partialErrorHtml.includes('data-state="partial-error"'));
    assert.ok(partialErrorHtml.includes('data-winner="none"'));
    assert.ok(partialErrorHtml.includes('data-reason="partial_error"'));
    assert.ok(
      partialErrorHtml.includes('data-testid="versus-ai-timing-retry-btn"')
    );

    const customReason = 'Lịch sử giá có khoảng trống trong 30 ngày qua.';
    const insufficientHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'vi', messages: {}, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(VersusAiTimingVerdict, {
          itemA,
          itemB,
          locale: 'vi',
          initialStates: {
            a: {
              status: 'loaded',
              data: makePayload({
                slug: 'iphone-16-pro',
                insufficientData: true,
                reasons: [customReason],
              }),
            },
            b: {
              status: 'loaded',
              data: makePayload({
                slug: 'galaxy-s25-ultra',
                insufficientData: false,
                verdict: 'good_price',
              }),
            },
          },
        })
      )
    );
    assert.ok(
      insufficientHtml.includes(
        'data-testid="versus-ai-timing-insufficient-note-a"'
      )
    );
    assert.ok(insufficientHtml.includes(customReason));

    const skippedHtml = renderToStaticMarkup(
      React.createElement(VersusAiTimingVerdict, {
        itemA: makeItem('cafe-a', 'Cafe A', {
          categorySlug: 'cafes',
          entityType: 'place',
        }),
        itemB: makeItem('cafe-b', 'Cafe B', {
          categorySlug: 'cafes',
          entityType: 'place',
        }),
        locale: 'vi',
      })
    );
    assert.ok(skippedHtml.includes('data-state="skipped"'));
    assert.ok(skippedHtml.includes('<h2'));
    assert.equal(skippedHtml.includes('<h3'), false);
    assert.equal(skippedHtml.includes('autowatch'), false);
  });
});
