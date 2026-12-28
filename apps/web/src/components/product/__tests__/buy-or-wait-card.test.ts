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
        buildBuyOrWaitWatchlistItem,
        formatBuyOrWaitTargetPrice,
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
        },
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.confidence, 100);
    assert.equal(parsed.confidenceBand, 'high');
    assert.equal(parsed.reasons.length, 4);
    assert.equal(parsed.signals.observedSpanDays, 60);
    assert.equal(parsed.signals.percentile90d, 91);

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
      pctHtmlEn.includes('%'),
      'PCT target price must display percent unit'
    );
    assert.ok(pctHtmlEn.includes('Wait for drop'));
    assert.ok(pctHtmlEn.includes('Medium'));
  } finally {
    restoreLink();
  }

  console.warn('✅ All buy-or-wait-card tests passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
