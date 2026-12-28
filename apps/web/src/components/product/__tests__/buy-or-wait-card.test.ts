import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BuyOrWaitPayload } from '../BuyOrWaitCard';

const testDir = dirname(fileURLToPath(import.meta.url));
const productDir = join(testDir, '..');

function makePayload(overrides?: Partial<BuyOrWaitPayload>): BuyOrWaitPayload {
  return {
    slug: 'iphone-16-pro-max-256gb',
    locale: 'vi',
    currency: 'VND',
    verdict: 'buy_now',
    insufficientData: false,
    confidence: 82,
    confidenceBand: 'high',
    suggestedTargetPriceVnd: 27_990_000,
    reasons: [
      'Giá hiện tại thấp hơn đáy 30 ngày đã xác minh.',
      'Đang có 4 nơi bán chính hãng còn hàng.',
    ],
    signals: {
      isOmnibusCertified: true,
      observedSpanDays: 45,
      validObservationCount: 40,
      percentile90d: 12,
      lowestInStockPriceVnd: 28_990_000,
      inStockOfferCount: 4,
      trustedOfferCount: 2,
    },
    ...overrides,
  };
}

function patchIntentLink(): () => void {
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function patched(req: string, parent: unknown, isMain: boolean) {
    if (req === '@/components/elementary/IntentLink') {
      return {
        IntentLink: ({
          href,
          children,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  return () => {
    mod._load = origLoad;
  };
}

async function runTests() {
  console.warn('🧪 Buy-or-Wait Card & Lazy Loader test suite (DOS/Rate#5964)');

  // 1. Source hygiene: zero em/en-dashes, zero /10 ratings, zero legacy Bootstrap classes.
  for (const filename of [
    'buy-or-wait-copy.ts',
    'BuyOrWaitCard.tsx',
    'LazyBuyOrWaitCard.tsx',
  ]) {
    const source = readFileSync(join(productDir, filename), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(source),
      false,
      `${filename} must contain zero Unicode em-dashes or en-dashes`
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
  }

  const restoreLink = patchIntentLink();
  try {
    const [
      { formatBuyOrWaitTemplate, getBuyOrWaitCopy, resolveBuyOrWaitLocale },
      {
        BuyOrWaitCard,
        buildBuyOrWaitApiUrl,
        buildBuyOrWaitAssistantPrompt,
        buildBuyOrWaitWatchlistItem,
        formatBuyOrWaitTargetPrice,
        mergeBuyOrWaitWatchlistItem,
        parseBuyOrWaitResponse,
        persistBuyOrWaitWatchlistItem,
        resolveVerdictBadgeVariant,
      },
      {
        BUY_OR_WAIT_ANCHOR_HASHES,
        BUY_OR_WAIT_OBSERVER_OPTIONS,
        BuyOrWaitCardSkeleton,
        LazyBuyOrWaitCard,
        observeBuyOrWaitMount,
      },
      { getWatchlist, upsertWatchlistItem },
    ] = await Promise.all([
      import('../buy-or-wait-copy'),
      import('../BuyOrWaitCard'),
      import('../LazyBuyOrWaitCard'),
      import('@/components/watchlist/watchlist-store'),
    ]);

    // 2. Copy localization checks (vi/en diacritics & template interpolation).
    assert.equal(resolveBuyOrWaitLocale('vi'), 'vi');
    assert.equal(resolveBuyOrWaitLocale('vi-VN'), 'vi');
    assert.equal(resolveBuyOrWaitLocale('en'), 'en');
    assert.equal(resolveBuyOrWaitLocale('en-US'), 'en');
    assert.equal(resolveBuyOrWaitLocale('fr'), 'vi');
    assert.equal(getBuyOrWaitCopy('vi').verdicts.buy_now, 'Mua ngay');
    assert.equal(getBuyOrWaitCopy('vi').verdicts.good_price, 'Giá tốt');
    assert.equal(
      getBuyOrWaitCopy('vi').verdicts.wait_for_drop,
      'Chờ giảm thêm'
    );
    assert.equal(
      getBuyOrWaitCopy('vi').verdicts.avoid_inflated,
      'Tránh nâng giá ảo'
    );
    assert.equal(getBuyOrWaitCopy('en').verdicts.buy_now, 'Buy now');
    assert.equal(getBuyOrWaitCopy('en').verdicts.good_price, 'Good price');
    assert.equal(
      getBuyOrWaitCopy('en').verdicts.wait_for_drop,
      'Wait for drop'
    );
    assert.equal(
      getBuyOrWaitCopy('en').verdicts.avoid_inflated,
      'Avoid inflated'
    );
    assert.equal(
      formatBuyOrWaitTemplate('Watch at {price}', { price: '27.990.000 ₫' }),
      'Watch at 27.990.000 ₫'
    );

    // 3. API URL builder sanitizes slug & locale.
    assert.equal(
      buildBuyOrWaitApiUrl('iphone-16-pro-max-256gb', 'en'),
      '/api/v1/rate/buy-or-wait?slug=iphone-16-pro-max-256gb&locale=en'
    );
    assert.equal(
      buildBuyOrWaitApiUrl('../bad/slug', 'vi'),
      '/api/v1/rate/buy-or-wait?slug=&locale=vi'
    );
    const slug120 = 'a'.repeat(120);
    const slug121 = 'a'.repeat(121);
    assert.equal(
      buildBuyOrWaitApiUrl(slug120, 'vi'),
      `/api/v1/rate/buy-or-wait?slug=${slug120}&locale=vi`
    );
    assert.equal(
      buildBuyOrWaitApiUrl(slug121, 'vi'),
      '/api/v1/rate/buy-or-wait?slug=&locale=vi',
      'Client slug sanitization must match server MAX_SLUG_LEN = 120'
    );

    // 4. Response parser validation & prototype-pollution resistance.
    assert.equal(parseBuyOrWaitResponse(null), null);
    assert.equal(parseBuyOrWaitResponse({ ok: false, data: {} }), null);
    assert.equal(
      parseBuyOrWaitResponse({
        ok: true,
        data: { verdict: 'unknown', confidence: 50 },
      }),
      null
    );
    const parsed = parseBuyOrWaitResponse({
      ok: true,
      data: {
        slug: 'galaxy-s25-ultra',
        locale: 'en',
        currency: 'VND',
        verdict: 'avoid_inflated',
        insufficientData: false,
        confidence: 145,
        suggestedTargetPriceVnd: 25_000_000,
        reasons: ['r1', 'r2', 'r3', 'r4', 'r5'],
        signals: {
          isOmnibusCertified: true,
          observedSpanDays: 60.9,
          validObservationCount: 55,
          percentile90d: 91.4,
          lowestInStockPriceVnd: 29_990_000,
          inStockOfferCount: 3,
          trustedOfferCount: 2,
          windowTruncated: true,
          omnibusStatus: 'blackout_gap',
        },
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.confidence, 100);
    assert.equal(parsed.confidenceBand, 'high');
    assert.equal(parsed.reasons.length, 4);
    assert.equal(parsed.signals.observedSpanDays, 60);
    assert.equal(parsed.signals.percentile90d, 91);
    assert.equal(parsed.signals.windowTruncated, true);
    assert.equal(parsed.signals.omnibusStatus, 'blackout_gap');

    const unknownStatusParsed = parseBuyOrWaitResponse({
      ok: true,
      data: {
        slug: 'galaxy-s25',
        verdict: 'buy_now',
        confidence: 70,
        signals: {
          omnibusStatus: 'unexpected_value',
          windowTruncated: 'yes',
        },
      },
    });
    assert.ok(unknownStatusParsed);
    assert.equal(unknownStatusParsed.signals.windowTruncated, false);
    assert.equal(unknownStatusParsed.signals.omnibusStatus, undefined);

    const pctParsed = parseBuyOrWaitResponse({
      ok: true,
      data: {
        slug: 'vcb-12m-saving',
        locale: 'vi',
        currency: 'PCT',
        verdict: 'good_price',
        insufficientData: true,
        confidence: 32,
        suggestedTargetPriceVnd: 6.2,
        reasons: ['Lãi suất đang ổn định.'],
        signals: { observedSpanDays: 12 },
      },
    });
    assert.ok(pctParsed);
    assert.equal(pctParsed.currency, 'PCT');
    assert.equal(pctParsed.insufficientData, true);
    assert.equal(pctParsed.confidenceBand, 'low');

    // 5. Verdict badge variant mapping.
    assert.equal(resolveVerdictBadgeVariant('buy_now', false), 'success');
    assert.equal(resolveVerdictBadgeVariant('good_price', false), 'info');
    assert.equal(resolveVerdictBadgeVariant('wait_for_drop', false), 'warning');
    assert.equal(resolveVerdictBadgeVariant('avoid_inflated', false), 'danger');
    assert.equal(resolveVerdictBadgeVariant('buy_now', true), 'secondary');

    // 6. Currency formatting for VND and PCT.
    const vndText = formatBuyOrWaitTargetPrice(
      27_990_000,
      'VND',
      'vi',
      'smartphones'
    );
    assert.ok(
      vndText.includes('27.990.000'),
      `expected VND digits in "${vndText}"`
    );
    const pctText = formatBuyOrWaitTargetPrice(
      6.2,
      'PCT',
      'vi',
      'bank-savings'
    );
    assert.ok(pctText.includes('%'), `expected % unit in "${pctText}"`);

    // 7. Watchlist persistence with exact suggestedTargetPriceVnd via upsertWatchlistItem.
    const storeMap = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v);
        },
        removeItem: (k: string) => {
          storeMap.delete(k);
        },
      },
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      const watchlistItem = buildBuyOrWaitWatchlistItem({
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
        priceWhenAdded: 28_990_000,
        targetPrice: 27_990_000,
        currency: 'VND',
        addedAt: '2026-12-28T00:00:00.000Z',
      });
      const updated = upsertWatchlistItem(watchlistItem);
      const stored = updated.find((x) => x.slug === 'iphone-16-pro-max-256gb');
      assert.ok(stored, 'upsertWatchlistItem must persist the watched product');
      assert.equal(stored.targetPrice, 27_990_000);
      assert.equal(stored.priceWhenAdded, 28_990_000);
      assert.equal(stored.currency, 'VND');

      // Re-reading from watchlist store returns exact persisted targetPrice.
      const reread = getWatchlist().find(
        (x) => x.slug === 'iphone-16-pro-max-256gb'
      );
      assert.ok(reread);
      assert.equal(reread.targetPrice, 27_990_000);

      // persistBuyOrWaitWatchlistItem confirms persistence when storage succeeds.
      const okResult = persistBuyOrWaitWatchlistItem({
        ...watchlistItem,
        slug: 'galaxy-s25-ultra-512gb',
        targetPrice: 26_500_000,
      });
      assert.deepEqual(okResult, { ok: true, targetPrice: 26_500_000 });

      // Updating an already-watched entry merges targetPrice while preserving
      // addedAt, priceWhenAdded, cached ratings, and provenance.
      const enrichedExisting = {
        ...watchlistItem,
        slug: 'preserved-history-phone',
        priceWhenAdded: 31_990_000,
        targetPrice: 29_990_000,
        addedAt: '2026-10-15T08:30:00.000Z',
        buyerRating: 4.6,
        reviewCount: 128,
        expertScore10: 8.6,
        expertScoreOrigin: 'external_expert' as const,
      };
      upsertWatchlistItem(enrichedExisting);
      const mergedPreview = mergeBuyOrWaitWatchlistItem(
        enrichedExisting,
        27_490_000
      );
      assert.equal(mergedPreview.targetPrice, 27_490_000);
      assert.equal(mergedPreview.addedAt, '2026-10-15T08:30:00.000Z');
      assert.equal(mergedPreview.priceWhenAdded, 31_990_000);
      assert.equal(mergedPreview.expertScoreOrigin, 'external_expert');

      const mergeResult = persistBuyOrWaitWatchlistItem({
        ...watchlistItem,
        slug: 'preserved-history-phone',
        priceWhenAdded: 28_000_000,
        targetPrice: 27_490_000,
        addedAt: '2026-12-28T00:00:00.000Z',
      });
      assert.deepEqual(mergeResult, { ok: true, targetPrice: 27_490_000 });
      const mergedStored = getWatchlist().find(
        (x) => x.slug === 'preserved-history-phone'
      );
      assert.ok(mergedStored);
      assert.equal(mergedStored.targetPrice, 27_490_000);
      assert.equal(mergedStored.priceWhenAdded, 31_990_000);
      assert.equal(mergedStored.addedAt, '2026-10-15T08:30:00.000Z');
      assert.equal(mergedStored.buyerRating, 4.6);
      assert.equal(mergedStored.reviewCount, 128);
      assert.equal(mergedStored.expertScore10, 8.6);
      assert.equal(mergedStored.expertScoreOrigin, 'external_expert');

      // Repeating persist with matching targetPrice skips redundant localStorage rewrites.
      let writeCount = 0;
      const origSetItemForCount = (
        globalThis as {
          window: { localStorage: { setItem: (k: string, v: string) => void } };
        }
      ).window.localStorage.setItem;
      (
        globalThis as {
          window: { localStorage: { setItem: (k: string, v: string) => void } };
        }
      ).window.localStorage.setItem = (k: string, v: string) => {
        writeCount += 1;
        origSetItemForCount(k, v);
      };
      try {
        const skipResult = persistBuyOrWaitWatchlistItem({
          ...watchlistItem,
          slug: 'preserved-history-phone',
          priceWhenAdded: 25_000_000,
          targetPrice: 27_490_000,
          addedAt: '2026-12-28T12:00:00.000Z',
        });
        assert.deepEqual(skipResult, { ok: true, targetPrice: 27_490_000 });
        assert.equal(
          writeCount,
          0,
          'persistBuyOrWaitWatchlistItem must skip redundant rewrite when targetPrice already matches'
        );
      } finally {
        (
          globalThis as {
            window: {
              localStorage: { setItem: (k: string, v: string) => void };
            };
          }
        ).window.localStorage.setItem = origSetItemForCount;
      }

      // When localStorage.setItem throws (quota/blocked), persistence check MUST fail closed.
      const originalSetItem = (
        globalThis as { window: { localStorage: { setItem: unknown } } }
      ).window.localStorage.setItem;
      (
        globalThis as { window: { localStorage: { setItem: unknown } } }
      ).window.localStorage.setItem = () => {
        throw new Error('QuotaExceededError');
      };
      try {
        const failResult = persistBuyOrWaitWatchlistItem({
          ...watchlistItem,
          slug: 'blocked-storage-item',
          targetPrice: 19_990_000,
        });
        assert.deepEqual(failResult, { ok: false });
      } finally {
        (
          globalThis as { window: { localStorage: { setItem: unknown } } }
        ).window.localStorage.setItem = originalSetItem;
      }
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }

    // 7b. Variant binding & watchlist subscription guards in source.
    const cardSource = readFileSync(
      join(productDir, 'BuyOrWaitCard.tsx'),
      'utf8'
    );
    assert.ok(
      cardSource.includes("redirect: 'error'"),
      'BuyOrWaitCard fetch must set redirect: error'
    );
    assert.ok(
      cardSource.includes('subscribeWatchlist'),
      'BuyOrWaitCard must subscribe to watchlist updates'
    );
    assert.ok(
      cardSource.includes('useSelectedVariant'),
      'BuyOrWaitCard must bind to selected variant on multi-size Item pages'
    );
    const pageSource = readFileSync(
      join(
        productDir,
        '..',
        '..',
        'app',
        '[locale]',
        'smartphones',
        '[slug]',
        'page.tsx'
      ),
      'utf8'
    );
    assert.ok(
      pageSource.includes('{...quickActionVariantProps}'),
      'PDV page must forward quickActionVariantProps to LazyBuyOrWaitCard'
    );
    assert.ok(
      /effectiveCurrency\s*!==\s*'PCT'[\s\S]{0,120}<LazyBuyOrWaitCard/.test(
        pageSource
      ),
      'PDV page must not mount LazyBuyOrWaitCard on PCT savings-rate pages'
    );

    // 8. Lazy mount observer triggers cleanly, respects hash deep-link, and cleans up.
    assert.equal(BUY_OR_WAIT_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.ok(BUY_OR_WAIT_ANCHOR_HASHES.includes('#pdv-buy-or-wait'));
    let entered = 0;
    const origIO = globalThis.IntersectionObserver;
    try {
      (globalThis as Record<string, unknown>).IntersectionObserver = undefined;
      const stopFallback = observeBuyOrWaitMount({} as Element, () => {
        entered += 1;
      });
      assert.equal(entered, 1);
      stopFallback();

      let disconnected = false;
      const callbacks: Array<
        (
          entries: Array<{
            isIntersecting: boolean;
            intersectionRatio: number;
          }>
        ) => void
      > = [];
      (globalThis as Record<string, unknown>).IntersectionObserver = class {
        constructor(
          cb: (
            entries: Array<{
              isIntersecting: boolean;
              intersectionRatio: number;
            }>
          ) => void
        ) {
          callbacks.push(cb);
        }
        observe() {}
        disconnect() {
          disconnected = true;
        }
      };
      entered = 0;
      const stopObs = observeBuyOrWaitMount({} as Element, () => {
        entered += 1;
      });
      assert.equal(entered, 0);
      assert.equal(callbacks.length, 1);
      callbacks[0]!([{ isIntersecting: true, intersectionRatio: 0.5 }]);
      assert.equal(entered, 1);
      assert.equal(disconnected, true);
      stopObs();

      disconnected = false;
      entered = 0;
      const cancel = observeBuyOrWaitMount({} as Element, () => {
        entered += 1;
      });
      cancel();
      assert.equal(entered, 0);
      assert.equal(disconnected, true);
    } finally {
      globalThis.IntersectionObserver = origIO;
    }

    // 9. SSR rendering checks across vi/en, loaded, insufficientData, PCT, and lazy skeleton.
    const skeletonHtml = renderToStaticMarkup(
      React.createElement(LazyBuyOrWaitCard, {
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: null,
        currentMinPrice: 28_990_000,
        currency: 'VND',
        locale: 'vi',
      })
    );
    assert.ok(skeletonHtml.includes('id="pdv-buy-or-wait"'));
    assert.ok(skeletonHtml.includes('data-lazy-section="buy-or-wait"'));
    assert.ok(skeletonHtml.includes('min-h-[220px]'));
    assert.ok(skeletonHtml.includes('role="status"'));
    assert.ok(skeletonHtml.includes('motion-reduce:animate-none'));

    const standaloneSkeleton = renderToStaticMarkup(
      React.createElement(BuyOrWaitCardSkeleton, { locale: 'en', withId: true })
    );
    assert.ok(standaloneSkeleton.includes('Loading Buy-or-Wait advice'));

    const richHtmlVi = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 28_990_000,
        currency: 'VND',
        locale: 'vi',
        initialData: makePayload({ locale: 'vi' }),
      })
    );
    assert.ok(richHtmlVi.includes('data-testid="buy-or-wait-card"'));
    assert.ok(richHtmlVi.includes('data-verdict="buy_now"'));
    assert.ok(richHtmlVi.includes('Mua ngay'));
    assert.ok(richHtmlVi.includes('role="progressbar"'));
    assert.ok(richHtmlVi.includes('aria-valuenow="82"'));
    assert.ok(richHtmlVi.includes('Cao'));
    assert.ok(richHtmlVi.includes('27.990.000'));
    assert.ok(richHtmlVi.includes('data-testid="buy-or-wait-autowatch-btn"'));
    assert.ok(richHtmlVi.includes('href="/watchlist"'));
    assert.ok(richHtmlVi.includes('min-h-[44px]'));
    assert.equal(
      /\d\s*\/\s*10(?![0-9])/.test(richHtmlVi),
      false,
      'Rendered HTML must never contain /10 scores'
    );

    const insufficientHtmlEn = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'new-phone',
        name: 'New Phone',
        brand: 'BrandX',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 12_000_000,
        currency: 'VND',
        locale: 'en',
        initialData: makePayload({
          locale: 'en',
          verdict: 'good_price',
          insufficientData: true,
          confidence: 35,
          confidenceBand: 'low',
          suggestedTargetPriceVnd: null,
          reasons: ['Only 10 days of verified price history recorded.'],
          signals: {
            isOmnibusCertified: false,
            observedSpanDays: 10,
            validObservationCount: 8,
            percentile90d: null,
            lowestInStockPriceVnd: 12_000_000,
            inStockOfferCount: 2,
            trustedOfferCount: 1,
          },
        }),
      })
    );
    assert.ok(insufficientHtmlEn.includes('data-state="insufficient-data"'));
    assert.ok(insufficientHtmlEn.includes('Early data'));
    assert.ok(
      insufficientHtmlEn.includes(
        'data-testid="buy-or-wait-insufficient-notice"'
      )
    );
    assert.ok(
      insufficientHtmlEn.includes('Not enough certified price history yet')
    );
    assert.equal(
      insufficientHtmlEn.includes('data-testid="buy-or-wait-autowatch-btn"'),
      false,
      'Must hide 1-click auto-watch button when no suggested target price exists'
    );

    const pctHtmlEn = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'vcb-12m',
        name: 'VCB 12M',
        brand: 'VCB',
        categoryPath: '/bank-savings',
        categorySlug: 'bank-savings',
        thumbnail: null,
        currentMinPrice: 5.5,
        currency: 'PCT',
        locale: 'en',
        initialData: makePayload({
          slug: 'vcb-12m',
          locale: 'en',
          currency: 'PCT',
          verdict: 'wait_for_drop',
          insufficientData: false,
          confidence: 65,
          confidenceBand: 'medium',
          suggestedTargetPriceVnd: 6.2,
          reasons: ['Rate sits near recent median.'],
        }),
      })
    );
    assert.ok(
      pctHtmlEn.includes('data-state="unsupported"'),
      'PCT payload must render unsupported state'
    );
    assert.equal(
      pctHtmlEn.includes('wait_for_drop'),
      false,
      'PCT payload must never expose wait_for_drop verdict attribute'
    );
    assert.equal(
      pctHtmlEn.includes('Wait for drop'),
      false,
      'PCT payload must never render Wait for drop badge text'
    );
    assert.ok(pctHtmlEn.includes('Percentage yield'));
    assert.ok(pctHtmlEn.includes('percentage-yield products'));
    assert.equal(
      pctHtmlEn.includes('data-testid="buy-or-wait-autowatch-btn"'),
      false,
      'Must hide auto-watch button on PCT pages'
    );
    assert.ok(pctHtmlEn.includes('Medium'));

    // Context-accurate notices: truncated window, zero in-stock listings, blackout gap.
    const truncatedHtmlVi = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'popular-phone',
        name: 'Popular Phone',
        brand: 'BrandY',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 18_000_000,
        currency: 'VND',
        locale: 'vi',
        initialData: makePayload({
          locale: 'vi',
          verdict: 'wait_for_drop',
          insufficientData: true,
          confidence: 40,
          confidenceBand: 'low',
          suggestedTargetPriceVnd: 17_000_000,
          signals: {
            isOmnibusCertified: false,
            observedSpanDays: 60,
            validObservationCount: 500,
            percentile90d: null,
            lowestInStockPriceVnd: 18_000_000,
            inStockOfferCount: 3,
            trustedOfferCount: 2,
            windowTruncated: true,
            omnibusStatus: 'omnibus_30d_certified',
          },
        }),
      })
    );
    assert.ok(truncatedHtmlVi.includes('giới hạn phân trang'));
    assert.ok(truncatedHtmlVi.includes('Dữ liệu bị cắt'));
    assert.equal(
      truncatedHtmlVi.includes('Chưa đủ 30 ngày'),
      false,
      'Truncated window notice must not claim fewer than 30 days'
    );
    assert.equal(
      truncatedHtmlVi.includes('data-testid="buy-or-wait-autowatch-btn"'),
      false,
      'Must guard auto-watch CTA when insufficientData is true even if suggestedTargetPriceVnd is set'
    );

    const outOfStockHtmlEn = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'sold-out-phone',
        name: 'Sold Out Phone',
        brand: 'BrandZ',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 15_000_000,
        currency: 'VND',
        locale: 'en',
        initialData: makePayload({
          locale: 'en',
          verdict: 'wait_for_drop',
          insufficientData: true,
          confidence: 20,
          confidenceBand: 'low',
          suggestedTargetPriceVnd: null,
          signals: {
            isOmnibusCertified: false,
            observedSpanDays: 45,
            validObservationCount: 30,
            percentile90d: null,
            lowestInStockPriceVnd: null,
            inStockOfferCount: 0,
            trustedOfferCount: 0,
            windowTruncated: false,
            omnibusStatus: 'omnibus_30d_certified',
          },
        }),
      })
    );
    assert.ok(
      outOfStockHtmlEn.includes('No verified in-stock listing'),
      'Zero in-stock state must display out-of-stock notice'
    );
    assert.ok(outOfStockHtmlEn.includes('Out of stock'));
    assert.equal(
      outOfStockHtmlEn.includes('Fewer than 30 days'),
      false,
      'Out-of-stock notice must not claim fewer than 30 days'
    );

    const blackoutHtmlEn = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'gap-phone',
        name: 'Gap Phone',
        brand: 'BrandG',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 11_000_000,
        currency: 'VND',
        locale: 'en',
        initialData: makePayload({
          locale: 'en',
          verdict: 'good_price',
          insufficientData: true,
          confidence: 25,
          confidenceBand: 'low',
          suggestedTargetPriceVnd: null,
          signals: {
            isOmnibusCertified: false,
            observedSpanDays: 35,
            validObservationCount: 15,
            percentile90d: null,
            lowestInStockPriceVnd: 11_000_000,
            inStockOfferCount: 2,
            trustedOfferCount: 1,
            windowTruncated: false,
            omnibusStatus: 'blackout_gap',
          },
        }),
      })
    );
    assert.ok(blackoutHtmlEn.includes('tracking gap inside the 30-day'));

    // Prop currency="PCT" with payload currency="VND" must still format target as VND (never %).
    const mismatchedCurrencyHtml = renderToStaticMarkup(
      React.createElement(BuyOrWaitCard, {
        slug: 'vnd-payload-item',
        name: 'VND Payload Item',
        brand: 'BrandV',
        categoryPath: '/smartphones',
        categorySlug: 'smartphones',
        thumbnail: null,
        currentMinPrice: 28_990_000,
        currency: 'PCT',
        locale: 'vi',
        initialData: makePayload({
          currency: 'VND',
          suggestedTargetPriceVnd: 27_990_000,
          insufficientData: false,
        }),
      })
    );
    assert.ok(
      mismatchedCurrencyHtml.includes('27.990.000'),
      'Target price must format using data.currency (VND) even if prop currency is PCT'
    );
    assert.equal(
      mismatchedCurrencyHtml.includes('27990000%'),
      false,
      'Must never format a VND target as a percentage'
    );

    // 10. DOS Claw handoff prompt builder & button visibility (DOS/Rate#6021).
    assert.equal(
      buildBuyOrWaitAssistantPrompt({
        slug: 'vcb-12m',
        name: 'VCB 12M',
        locale: 'en',
        currency: 'PCT',
        verdict: 'wait_for_drop',
        insufficientData: false,
        confidence: 65,
      }),
      null,
      'PCT items must never generate a Buy-or-Wait discount prompt'
    );

    const readyPromptEn = buildBuyOrWaitAssistantPrompt({
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max \u2014 256GB',
      locale: 'en',
      currency: 'VND',
      verdict: 'buy_now',
      insufficientData: false,
      confidence: 82,
    });
    assert.ok(readyPromptEn);
    assert.ok(readyPromptEn.includes('iPhone 16 Pro Max - 256GB'));
    assert.ok(readyPromptEn.includes('Buy now'));
    assert.ok(readyPromptEn.includes('82%'));
    assert.equal(/[\u2013\u2014]/.test(readyPromptEn), false);

    const earlyPromptVi = buildBuyOrWaitAssistantPrompt({
      slug: 'new-phone',
      name: 'Điện thoại mới',
      locale: 'vi',
      currency: 'VND',
      verdict: 'buy_now',
      insufficientData: true,
      confidence: 35,
      statusLabel: 'Dữ liệu đang tích lũy',
    });
    assert.ok(earlyPromptVi);
    assert.ok(earlyPromptVi.includes('Dữ liệu đang tích lũy'));
    assert.equal(
      earlyPromptVi.includes('"Mua ngay"'),
      false,
      'Insufficient data prompt must not assert a firm Mua ngay verdict'
    );
    assert.equal(/[\u2013\u2014]/.test(earlyPromptVi), false);

    const prevAssistantEnv = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    try {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      const disabledHtml = renderToStaticMarkup(
        React.createElement(BuyOrWaitCard, {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categoryPath: '/smartphones',
          categorySlug: 'smartphones',
          thumbnail: null,
          currentMinPrice: 28_990_000,
          currency: 'VND',
          locale: 'en',
          initialData: makePayload({ locale: 'en' }),
        })
      );
      assert.equal(
        disabledHtml.includes('data-testid="buy-or-wait-ask-claw-btn"'),
        false,
        'Ask DOS Claw button must stay hidden when assistant flag is off'
      );

      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
      const enabledVndHtml = renderToStaticMarkup(
        React.createElement(BuyOrWaitCard, {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categoryPath: '/smartphones',
          categorySlug: 'smartphones',
          thumbnail: null,
          currentMinPrice: 28_990_000,
          currency: 'VND',
          locale: 'en',
          initialData: makePayload({ locale: 'en' }),
        })
      );
      assert.ok(
        enabledVndHtml.includes('data-testid="buy-or-wait-ask-claw-btn"')
      );
      assert.ok(enabledVndHtml.includes('Ask DOS Claw why'));

      const enabledVndViHtml = renderToStaticMarkup(
        React.createElement(BuyOrWaitCard, {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categoryPath: '/smartphones',
          categorySlug: 'smartphones',
          thumbnail: null,
          currentMinPrice: 28_990_000,
          currency: 'VND',
          locale: 'vi',
          initialData: makePayload({ locale: 'vi' }),
        })
      );
      assert.ok(enabledVndViHtml.includes('Hỏi DOS Claw lý do'));

      const enabledPctHtml = renderToStaticMarkup(
        React.createElement(BuyOrWaitCard, {
          slug: 'vcb-12m',
          name: 'VCB 12M',
          brand: 'VCB',
          categoryPath: '/bank-savings',
          categorySlug: 'bank-savings',
          thumbnail: null,
          currentMinPrice: 5.5,
          currency: 'PCT',
          locale: 'en',
          initialData: makePayload({
            slug: 'vcb-12m',
            locale: 'en',
            currency: 'PCT',
          }),
        })
      );
      assert.equal(
        enabledPctHtml.includes('data-testid="buy-or-wait-ask-claw-btn"'),
        false,
        'Ask DOS Claw button must stay hidden on PCT/unsupported cards'
      );
    } finally {
      if (prevAssistantEnv === undefined) {
        delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      } else {
        process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevAssistantEnv;
      }
    }
  } finally {
    restoreLink();
  }

  console.warn('✅ All buy-or-wait-card tests passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
