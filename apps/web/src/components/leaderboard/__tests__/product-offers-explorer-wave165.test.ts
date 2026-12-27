import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '@/lib/rate-domain';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { assertLinearTime } from '@/lib/__tests__/timing';

const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

import ProductOffersExplorer, {
  OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS,
  OFFERS_COPIED_MD_RESET_DELAY_MS,
  OFFERS_OBJECT_URL_REVOKE_DELAY_MS,
  buildExplorerInspectHref,
  buildOffersCsvContent,
  buildOffersJsonPayload,
  buildOffersMarkdown,
  collectSafeExplorerOffers,
  computeMerchantTrustScore,
  computeOffersPriceSpreadAudit,
  createOffersDeferredObjectUrlRevoker,
  formatOfferRiskScore100,
  hasPositiveOfferPrice,
  isSafeExternalOfferUrl,
  offerRiskScoreCsvCell,
  offerTrustScore,
  parseStrictOfferNumber,
  readSafeOffersClipboard,
  resolveExplorerOfferDiscountAnalysis,
  resolveExplorerStoreBrandTile,
  runGuardedOffersCopy,
  safeInvokeExplorerCallback,
  sanitizeOfferRiskScore100,
  sanitizeOffersFileToken,
  sanitizeOffersMarkdownCell,
  triggerOffersBlobDownload,
  writeOffersTextToClipboardWithTimeout,
  type GuardedOffersCopyController,
  type OffersClipboardWriteLike,
  type OffersDownloadAnchorLike,
  type OffersDownloadDocumentLike,
  type OfferStoreBrandTile,
  type OffersMarkdownTranslatorKey,
} from '../ProductOffersExplorer';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'ProductOffersExplorer.tsx');
const SELF_PATH = fileURLToPath(import.meta.url);

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile getter: ${key}`);
      },
    });
  }
  return obj;
}

function makeOffer(
  id: string,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  const baseMerchant = {
    id: `m-${id}`,
    name: `Shop ${id}`,
    platform: 'shopee',
    is_official: true,
    rating_star: 4.9,
    follower_count: 10_000,
    location: 'VN',
    risk_score: 12,
    dosafe_risk_score: 10,
    review_risk_score: 14,
    review_risk_breakdown: { total_reviews: 25 },
  };
  const merchantOverride = overrides.merchant;
  return {
    id,
    platform: 'shopee',
    title: `iPhone 16 Pro Max 256GB VN/A ${id}`,
    price_current: 28_990_000,
    price_original: 34_990_000,
    currency: 'VND',
    stock: 10,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 80,
    url: `https://shopee.vn/item-i.123.${id}`,
    ...overrides,
    merchant:
      merchantOverride !== undefined
        ? merchantOverride
        : {
            ...baseMerchant,
            platform:
              typeof overrides.platform === 'string'
                ? overrides.platform
                : baseMerchant.platform,
          },
  } as unknown as MerchantOffer;
}

function makeAnalysis(
  productId: string,
  verdict: MasterProductPriceHistorySummary['byOffer'][string]['verdict'] = 'genuine_deal'
): MasterProductPriceHistorySummary['byOffer'][string] {
  return {
    product_id: productId,
    merchant_name: 'Shop Official',
    platform: 'shopee',
    price_current: 28_990_000,
    price_original: 34_990_000,
    claimed_discount_pct: 17,
    real_discount_vs_median_pct: 8,
    historical_min_price: 28_500_000,
    historical_max_price: 33_000_000,
    historical_median_price: 31_000_000,
    observation_count: 15,
    verdict,
    badge_label: verdict,
    explanation: `Audit explanation for ${productId}`,
  };
}

function createCopyController(resetDelayMs = 40) {
  const events: boolean[] = [];
  const mountedRef = { current: true };
  const seqRef = { current: 0 };
  const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
    current: null,
  };
  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const controller: GuardedOffersCopyController = {
    mountedRef,
    seqRef,
    timerRef,
    setCopied: (v) => events.push(v),
    clearTimer,
    resetDelayMs,
  };
  return { controller, events, mountedRef, seqRef, timerRef, clearTimer };
}

function createMockDownloadEnv(options?: {
  readonly useRemoveChildOnly?: boolean;
  readonly throwOnClick?: boolean;
  readonly throwOnCreateElement?: boolean;
  readonly throwOnCreateObjectURL?: boolean;
  readonly emptyObjectUrl?: boolean;
}) {
  const anchors: OffersDownloadAnchorLike[] = [];
  const appended: OffersDownloadAnchorLike[] = [];
  const removed: OffersDownloadAnchorLike[] = [];
  const createdBlobs: Blob[] = [];
  const revokedUrls: string[] = [];
  let urlSeq = 0;

  const doc: OffersDownloadDocumentLike = {
    createElement: () => {
      if (options?.throwOnCreateElement) {
        throw new Error('createElement failed');
      }
      const anchor: OffersDownloadAnchorLike = {
        href: '',
        download: '',
        rel: '',
        click() {
          if (options?.throwOnClick) {
            throw new Error('click blocked');
          }
        },
        ...(options?.useRemoveChildOnly
          ? {}
          : {
              remove() {
                removed.push(anchor);
              },
            }),
      };
      anchors.push(anchor);
      return anchor;
    },
    body: {
      appendChild(node) {
        appended.push(node);
        return node;
      },
      removeChild(node) {
        removed.push(node);
        return node;
      },
    },
  };

  const createObjectURL = (blob: Blob) => {
    if (options?.throwOnCreateObjectURL) {
      throw new Error('createObjectURL failed');
    }
    createdBlobs.push(blob);
    urlSeq += 1;
    return options?.emptyObjectUrl ? '' : `blob:rate-offers-test-${urlSeq}`;
  };

  const revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  return {
    doc,
    anchors,
    appended,
    removed,
    createdBlobs,
    revokedUrls,
    createObjectURL,
    revokeObjectURL,
  };
}

function makeMarkdownTranslators() {
  const t = (
    key: OffersMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ): string => {
    const base: Record<OffersMarkdownTranslatorKey, string> = {
      offersImplausiblyLowBadge: 'Implausibly low',
      offersDiscontinuedBadge: 'Discontinued',
      offersUnavailableBadge: 'Unavailable',
      offersTrustBadgeNoData: 'No data',
      offersMdRadarPrefix: 'Radar: {signal} ',
      offersMdSpreadLine:
        'Spread across {count} stores: {spreadVnd} ({spreadPct}) {cheapestPlatform} {cheapestMerchant} vs {priciestPlatform}',
    };
    let text = base[key];
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replace(`{${k}}`, String(v));
      }
    }
    return text;
  };
  const tVerdict = ((key: string) => key) as unknown as Parameters<
    typeof buildOffersMarkdown
  >[0]['tVerdict'];
  return { t, tVerdict };
}

describe('ProductOffersExplorer Wave 165 clipboard and timer lifecycle (DOS/Rate#5598)', () => {
  it('exports expected bounded timeout and delay constants', () => {
    assert.equal(OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(OFFERS_COPIED_MD_RESET_DELAY_MS, 2_500);
    assert.equal(OFFERS_OBJECT_URL_REVOKE_DELAY_MS, 1_000);
  });

  it('readSafeOffersClipboard guards missing, non-function writeText, throwing getter, and revoked Proxy inputs', () => {
    const valid: OffersClipboardWriteLike = { writeText: async () => {} };
    assert.equal(readSafeOffersClipboard({ clipboard: valid }), valid);
    assert.equal(readSafeOffersClipboard(null), null);
    assert.equal(readSafeOffersClipboard(undefined), null);
    assert.equal(readSafeOffersClipboard('navigator'), null);
    assert.equal(readSafeOffersClipboard({ clipboard: null }), null);
    assert.equal(readSafeOffersClipboard({ clipboard: 'bad' }), null);
    assert.equal(readSafeOffersClipboard({ clipboard: {} }), null);
    assert.equal(
      readSafeOffersClipboard({ clipboard: { writeText: 'not-a-fn' } }),
      null
    );
    assert.equal(
      readSafeOffersClipboard(makeThrowingGetterObject(['clipboard'])),
      null
    );
    assert.equal(
      readSafeOffersClipboard({
        clipboard: makeThrowingGetterObject(['writeText']),
      }),
      null
    );
    assert.equal(readSafeOffersClipboard(makeRevokedProxy({})), null);
  });

  it('writeOffersTextToClipboardWithTimeout bounds hanging writes and absorbs late rejections', async () => {
    const written: string[] = [];
    const okClipboard: OffersClipboardWriteLike = {
      writeText: async (text) => {
        written.push(text);
      },
    };
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(
        okClipboard,
        '### Offers',
        200
      ),
      true
    );
    assert.deepEqual(written, ['### Offers']);

    assert.equal(
      await writeOffersTextToClipboardWithTimeout(okClipboard, ''),
      false
    );
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(
        okClipboard,
        null as unknown as string
      ),
      false
    );
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(null, 'hi'),
      false
    );
    assert.equal(await writeOffersTextToClipboardWithTimeout({}, 'hi'), false);
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(
        makeThrowingGetterObject(['writeText']),
        'hi'
      ),
      false
    );
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(makeRevokedProxy({}), 'hi'),
      false
    );
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(
        {
          writeText: () => {
            throw new Error('sync denied');
          },
        },
        'hi'
      ),
      false
    );
    assert.equal(
      await writeOffersTextToClipboardWithTimeout(
        {
          writeText: () => Promise.reject(new Error('async denied')),
        },
        'hi'
      ),
      false
    );

    const lateReject = deferred<void>();
    const timedOut = await writeOffersTextToClipboardWithTimeout(
      { writeText: () => lateReject.promise },
      'slow-write',
      25
    );
    assert.equal(timedOut, false);
    lateReject.reject(new Error('late clipboard failure after timeout'));
    await waitMs(15);
  });

  it('runGuardedOffersCopy tracks timers, guards monotonic sequence, and suppresses post-unmount updates', async () => {
    // 1. Normal copy sets true and resets to false after delay
    {
      const { controller, events, timerRef } = createCopyController(30);
      const ok = await runGuardedOffersCopy(async () => true, controller);
      assert.equal(ok, true);
      assert.deepEqual(events, [true]);
      assert.notEqual(timerRef.current, null);
      await waitMs(60);
      assert.deepEqual(events, [true, false]);
      assert.equal(timerRef.current, null);
    }

    // 2. Out-of-order concurrent copy: earlier slower resolution is dropped
    {
      const { controller, events, clearTimer } = createCopyController(60);
      const first = deferred<boolean>();
      const second = deferred<boolean>();

      const p1 = runGuardedOffersCopy(() => first.promise, controller);
      const p2 = runGuardedOffersCopy(() => second.promise, controller);

      second.resolve(true);
      assert.equal(await p2, true);
      assert.deepEqual(events, [true]);

      first.resolve(true);
      assert.equal(await p1, false);
      assert.deepEqual(events, [true]);

      clearTimer();
    }

    // 3. Unmount while async copy is pending suppresses state updates & timer scheduling
    {
      const { controller, events, mountedRef, timerRef } =
        createCopyController(30);
      const pending = deferred<boolean>();
      const p = runGuardedOffersCopy(() => pending.promise, controller);
      mountedRef.current = false;
      pending.resolve(true);
      assert.equal(await p, false);
      assert.deepEqual(events, []);
      assert.equal(timerRef.current, null);
    }

    // 4. Failed or throwing copy clears timer and resets state to false
    {
      const { controller, events, timerRef } = createCopyController(50);
      await runGuardedOffersCopy(async () => true, controller);
      assert.deepEqual(events, [true]);
      const ok = await runGuardedOffersCopy(async () => {
        throw new Error('copy exploded');
      }, controller);
      assert.equal(ok, false);
      assert.deepEqual(events, [true, false]);
      assert.equal(timerRef.current, null);
    }
  });
});

describe('ProductOffersExplorer Wave 165 downloads, deferred revoke, and close guards (DOS/Rate#5598)', () => {
  it('createOffersDeferredObjectUrlRevoker revokes after delay and flushes immediately on unmount', async () => {
    const revoked: string[] = [];
    const revoker = createOffersDeferredObjectUrlRevoker({
      delayMs: 40,
      revokeObjectURL: (u) => revoked.push(u),
    });

    revoker.schedule('');
    revoker.schedule(null as unknown as string);
    assert.equal(revoker.pendingCount(), 0);

    revoker.schedule('blob:delayed-1');
    assert.equal(revoker.pendingCount(), 1);
    await waitMs(70);
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, ['blob:delayed-1']);

    revoker.schedule('blob:flush-1');
    revoker.schedule('blob:flush-2');
    assert.equal(revoker.pendingCount(), 2);
    revoker.flushAll();
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, [
      'blob:delayed-1',
      'blob:flush-1',
      'blob:flush-2',
    ]);
  });

  it('triggerOffersBlobDownload sets rel="noopener", cleans up anchor in finally, and defers revoke', () => {
    const env = createMockDownloadEnv();
    const revoker = createOffersDeferredObjectUrlRevoker({
      delayMs: 5_000,
      revokeObjectURL: env.revokeObjectURL,
    });

    const ok = triggerOffersBlobDownload(
      '\uFEFFOfferID,Platform\r\no1,shopee',
      'text/csv;charset=utf-8;',
      'rate-offers-iphone-16.csv',
      {
        document: env.doc,
        BlobCtor: Blob,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        revoker,
      }
    );

    assert.equal(ok, true);
    assert.equal(env.anchors.length, 1);
    assert.equal(env.anchors[0]!.href, 'blob:rate-offers-test-1');
    assert.equal(env.anchors[0]!.download, 'rate-offers-iphone-16.csv');
    assert.equal(env.anchors[0]!.rel, 'noopener');
    assert.equal(env.appended.length, 1);
    assert.equal(env.removed.length, 1);
    assert.equal(env.revokedUrls.length, 0);
    assert.equal(revoker.pendingCount(), 1);

    revoker.flushAll();
    assert.deepEqual(env.revokedUrls, ['blob:rate-offers-test-1']);
  });

  it('triggerOffersBlobDownload cleans up via removeChild fallback and revokes immediately when click throws', () => {
    const env = createMockDownloadEnv({
      useRemoveChildOnly: true,
      throwOnClick: true,
    });
    const revoker = createOffersDeferredObjectUrlRevoker({
      delayMs: 5_000,
      revokeObjectURL: env.revokeObjectURL,
    });

    const ok = triggerOffersBlobDownload(
      '{"ok":true}',
      'application/json;charset=utf-8;',
      'rate-offers-iphone-16.json',
      {
        document: env.doc,
        BlobCtor: Blob,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        revoker,
      }
    );

    assert.equal(ok, false);
    assert.equal(env.appended.length, 1);
    assert.equal(env.removed.length, 1);
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(env.revokedUrls, ['blob:rate-offers-test-1']);
  });

  it('triggerOffersBlobDownload fails closed when Blob, document.body, createObjectURL, or inputs are missing/throwing', () => {
    const env = createMockDownloadEnv();
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: undefined,
        document: env.doc,
        createObjectURL: env.createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: Blob,
        document: { createElement: env.doc.createElement, body: null },
        createObjectURL: env.createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: Blob,
        document: env.doc,
        createObjectURL: undefined,
      }),
      false
    );
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: Blob,
        document: env.doc,
        createObjectURL: createMockDownloadEnv({ emptyObjectUrl: true })
          .createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: Blob,
        document: createMockDownloadEnv({ throwOnCreateElement: true }).doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
      }),
      false
    );
    assert.equal(env.revokedUrls.length, 1);
    assert.equal(
      triggerOffersBlobDownload('x', '', 'a.csv', {
        BlobCtor: Blob,
        document: env.doc,
        createObjectURL: env.createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerOffersBlobDownload('x', 'text/csv', '   ', {
        BlobCtor: Blob,
        document: env.doc,
        createObjectURL: env.createObjectURL,
      }),
      false
    );
  });

  it('safeInvokeExplorerCallback invokes functions and swallows non-functions or thrown errors', () => {
    let called = 0;
    safeInvokeExplorerCallback(() => {
      called += 1;
    });
    assert.equal(called, 1);

    assert.doesNotThrow(() => safeInvokeExplorerCallback(null));
    assert.doesNotThrow(() => safeInvokeExplorerCallback(undefined));
    assert.doesNotThrow(() => safeInvokeExplorerCallback('not-a-fn'));
    assert.doesNotThrow(() =>
      safeInvokeExplorerCallback(() => {
        throw new Error('close exploded');
      })
    );
  });
});

describe('ProductOffersExplorer Wave 165 offer guards, prototype keys, and throwing getters (DOS/Rate#5598)', () => {
  it('collectSafeExplorerOffers filters non-arrays, sparse holes, non-plain offers, missing/non-plain merchant, and missing platform', () => {
    assert.deepEqual(collectSafeExplorerOffers(null), []);
    assert.deepEqual(collectSafeExplorerOffers(undefined), []);
    assert.deepEqual(collectSafeExplorerOffers('offers'), []);
    assert.deepEqual(collectSafeExplorerOffers(123), []);
    assert.deepEqual(collectSafeExplorerOffers({}), []);
    assert.deepEqual(collectSafeExplorerOffers(makeRevokedProxy([])), []);

    class CustomOffer {
      id = 'cls-1';
      platform = 'shopee';
      merchant = { name: 'Shop' };
    }
    class CustomMerchant {
      name = 'Custom';
    }

    const validOffer = makeOffer('ok-1');
    const sparse = new Array<unknown>(10);
    sparse[0] = validOffer;
    sparse[1] = null;
    sparse[2] = 'string-offer';
    sparse[3] = new CustomOffer();
    sparse[4] = makeOffer('no-merchant', { merchant: null });
    sparse[5] = makeOffer('non-plain-merchant', {
      merchant: new CustomMerchant(),
    });
    sparse[6] = makeOffer('no-platform', { platform: '   ' });
    sparse[7] = makeOffer('num-platform', { platform: 123 });
    // sparse[8] is intentionally a sparse hole
    const throwingMerchantOffer = makeOffer('throw-merchant');
    Object.defineProperty(throwingMerchantOffer, 'merchant', {
      enumerable: true,
      get() {
        throw new Error('hostile merchant getter');
      },
    });
    sparse[9] = throwingMerchantOffer;

    const throwingPlatformOffer = makeOffer('throw-platform');
    Object.defineProperty(throwingPlatformOffer, 'platform', {
      enumerable: true,
      get() {
        throw new Error('hostile platform getter');
      },
    });
    sparse.push(throwingPlatformOffer);
    sparse.push(makeRevokedProxy(makeOffer('revoked-offer')));

    const collected = collectSafeExplorerOffers(sparse);
    assert.equal(collected.length, 1);
    assert.equal(collected[0]!.id, 'ok-1');
  });

  it('resolveExplorerOfferDiscountAnalysis rejects UNSAFE_OBJECT_KEYS and guards throwing getters', () => {
    const validOffer = makeOffer('offer-1');
    const inStock = [validOffer];
    const emptyBait = new Set<string>();

    // Valid lookup succeeds
    const normalByOffer: MasterProductPriceHistorySummary['byOffer'] = {
      'offer-1': makeAnalysis('offer-1', 'genuine_deal'),
    };
    assert.equal(
      resolveExplorerOfferDiscountAnalysis(
        validOffer,
        normalByOffer,
        inStock,
        emptyBait
      )?.verdict,
      'genuine_deal'
    );

    // Even when __proto__, constructor, prototype are defined as OWN properties on byOffer, they MUST be rejected
    const poisonedByOffer: Record<string, unknown> = {};
    for (const unsafeKey of [
      '__proto__',
      'constructor',
      'prototype',
      'CONSTRUCTOR',
      'PROTOTYPE',
    ]) {
      Object.defineProperty(poisonedByOffer, unsafeKey, {
        value: makeAnalysis(unsafeKey, 'fake_discount'),
        enumerable: true,
        configurable: true,
      });
      assert.equal(
        resolveExplorerOfferDiscountAnalysis(
          makeOffer(unsafeKey),
          poisonedByOffer as MasterProductPriceHistorySummary['byOffer'],
          inStock,
          emptyBait
        ),
        null,
        `must reject unsafe byOffer key: ${unsafeKey}`
      );
    }

    // Throwing getters on byOffer, analysis, and offer never crash
    const throwingByOffer = makeThrowingGetterObject(['offer-1']);
    assert.equal(
      resolveExplorerOfferDiscountAnalysis(
        validOffer,
        throwingByOffer as MasterProductPriceHistorySummary['byOffer'],
        inStock,
        emptyBait
      ),
      null
    );

    const throwingVerdictAnalysis = makeThrowingGetterObject(['verdict']);
    assert.equal(
      resolveExplorerOfferDiscountAnalysis(
        makeOffer('offer-throw-v', { availability: 'out_of_stock' }),
        {
          'offer-throw-v': throwingVerdictAnalysis,
        } as unknown as MasterProductPriceHistorySummary['byOffer'],
        inStock,
        emptyBait
      ),
      null
    );

    assert.equal(
      resolveExplorerOfferDiscountAnalysis(
        makeThrowingGetterObject([
          'id',
          'price_current',
          'availability',
        ]) as unknown as MerchantOffer,
        normalByOffer,
        inStock,
        emptyBait
      ),
      null
    );

    assert.equal(
      resolveExplorerOfferDiscountAnalysis(
        validOffer,
        makeRevokedProxy(normalByOffer),
        inStock,
        emptyBait
      ),
      null
    );
  });

  it('resolveExplorerStoreBrandTile rejects UNSAFE_OBJECT_KEYS and guards throwing getters', () => {
    const tile: OfferStoreBrandTile = {
      key: 'shopee',
      monogram: 'S',
      badgeClass: 'brand-shopee',
    };
    const validMap: Record<string, OfferStoreBrandTile> = { shopee: tile };
    assert.deepEqual(resolveExplorerStoreBrandTile(validMap, 'shopee'), tile);

    // Own unsafe keys are rejected
    const poisonedMap: Record<string, unknown> = {};
    for (const unsafeKey of [
      '__proto__',
      'constructor',
      'prototype',
      'CONSTRUCTOR',
    ]) {
      Object.defineProperty(poisonedMap, unsafeKey, {
        value: tile,
        enumerable: true,
        configurable: true,
      });
      assert.equal(
        resolveExplorerStoreBrandTile(poisonedMap, unsafeKey),
        null,
        `must reject unsafe storeBrandByPlatform key: ${unsafeKey}`
      );
    }

    // Throwing getter on map entry or tile field fails closed
    assert.equal(
      resolveExplorerStoreBrandTile(
        makeThrowingGetterObject(['shopee']),
        'shopee'
      ),
      null
    );
    assert.equal(
      resolveExplorerStoreBrandTile(
        { shopee: makeThrowingGetterObject(['key', 'monogram', 'badgeClass']) },
        'shopee'
      ),
      null
    );
    assert.equal(
      resolveExplorerStoreBrandTile(makeRevokedProxy(validMap), 'shopee'),
      null
    );
    assert.equal(resolveExplorerStoreBrandTile(null, 'shopee'), null);
    assert.equal(
      resolveExplorerStoreBrandTile({ shopee: 'invalid' }, 'shopee'),
      null
    );
  });
});

describe('ProductOffersExplorer Wave 165 strict numeric parsing and lone surrogates (DOS/Rate#5598)', () => {
  it('rejects hex/binary/octal strings, -0, booleans, Symbol, and throwing valueOf across all numeric helpers', () => {
    const throwingValueOf = {
      valueOf() {
        throw new Error('hostile valueOf');
      },
    };
    const throwingToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('hostile toPrimitive');
      },
    };

    const rejected: readonly unknown[] = [
      '0x10',
      '-0x10',
      '+0x1f',
      '0XFF',
      '0b101',
      '-0b10',
      '+0B11',
      '0o77',
      '-0o10',
      '+0O12',
      -0,
      '-0',
      '-0.0',
      '-0e5',
      '-1e-400',
      '',
      '   ',
      '\t\n',
      true,
      false,
      null,
      undefined,
      Symbol('num'),
      throwingValueOf,
      throwingToPrimitive,
      {},
      [],
      42n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'NaN',
      'Infinity',
      '-Infinity',
      '25\uD800',
      '25\u0000',
      '1'.repeat(65),
    ];

    for (let i = 0; i < rejected.length; i += 1) {
      const bad = rejected[i];
      assert.equal(
        parseStrictOfferNumber(bad),
        null,
        `parseStrictOfferNumber must reject rejected[${i}]`
      );
      assert.equal(
        hasPositiveOfferPrice(bad),
        false,
        `hasPositiveOfferPrice must reject rejected[${i}]`
      );
      assert.equal(
        offerTrustScore(bad),
        null,
        `offerTrustScore must reject rejected[${i}]`
      );
      assert.equal(
        computeMerchantTrustScore(bad),
        100,
        `computeMerchantTrustScore must default rejected[${i}] to 100`
      );
      assert.equal(
        sanitizeOfferRiskScore100(bad),
        0,
        `sanitizeOfferRiskScore100 must default rejected[${i}] to 0`
      );
      assert.equal(
        Object.is(sanitizeOfferRiskScore100(bad), 0),
        true,
        `sanitizeOfferRiskScore100 must never return -0 for rejected[${i}]`
      );
      assert.equal(
        formatOfferRiskScore100(bad),
        '-',
        `formatOfferRiskScore100 must return "-" for rejected[${i}]`
      );
      assert.equal(
        offerRiskScoreCsvCell(bad),
        '',
        `offerRiskScoreCsvCell must return "" for rejected[${i}]`
      );
      assert.equal(
        buildExplorerInspectHref('https://shopee.vn/item', bad),
        '/inspect?q=https%3A%2F%2Fshopee.vn%2Fitem'
      );
    }

    // Valid finite decimal inputs preserve exact behavior
    assert.equal(hasPositiveOfferPrice(28_990_000), true);
    assert.equal(hasPositiveOfferPrice('28990000'), true);
    assert.equal(hasPositiveOfferPrice(0), false);
    assert.equal(hasPositiveOfferPrice(-100), false);
    assert.equal(hasPositiveOfferPrice(MAX_VALID_VND_PRICE), true);
    assert.equal(hasPositiveOfferPrice(MAX_VALID_VND_PRICE + 1), false);

    assert.equal(computeMerchantTrustScore(0), 100);
    assert.equal(computeMerchantTrustScore(18), 82);
    assert.equal(computeMerchantTrustScore('18'), 82);
    assert.equal(computeMerchantTrustScore(150), 0);
    assert.equal(computeMerchantTrustScore(-25), 100);

    assert.equal(offerTrustScore(0), 100);
    assert.equal(offerTrustScore('0'), 100);
    assert.equal(offerTrustScore(25), 75);
    assert.equal(offerTrustScore(' 25 '), 75);

    assert.equal(sanitizeOfferRiskScore100(42.4), 42);
    assert.equal(sanitizeOfferRiskScore100('42.6'), 43);
    assert.equal(sanitizeOfferRiskScore100(145.6), 100);
    assert.equal(sanitizeOfferRiskScore100(-12), 0);

    assert.equal(formatOfferRiskScore100(0), '0');
    assert.equal(formatOfferRiskScore100('37'), '37');
    assert.equal(formatOfferRiskScore100(42.5), '43');
    assert.equal(formatOfferRiskScore100(250), '100');
  });

  it('rejects or strips lone surrogates in isSafeExternalOfferUrl, sanitizeOffersMarkdownCell, and sanitizeOffersFileToken', () => {
    // isSafeExternalOfferUrl rejects lone high/low surrogates, allows valid surrogate pair
    assert.equal(
      isSafeExternalOfferUrl('https://shopee.vn/item-\uD800'),
      false
    );
    assert.equal(
      isSafeExternalOfferUrl('https://shopee.vn/item-\uDC00'),
      false
    );
    assert.equal(isSafeExternalOfferUrl('\uD800https://shopee.vn/item'), false);
    assert.equal(
      isSafeExternalOfferUrl('https://shopee.vn/item-\uD83D\uDE00'),
      true
    );

    // sanitizeOffersMarkdownCell strips lone surrogates and keeps UTF-16 slice safe
    assert.equal(sanitizeOffersMarkdownCell('\uD800'), '-');
    assert.equal(sanitizeOffersMarkdownCell('\uDC00'), '-');
    assert.equal(
      sanitizeOffersMarkdownCell('Shop\uD800 Official\uDC00 | VN'),
      'Shop Official - VN'
    );
    const cellWithBoundaryEmoji = sanitizeOffersMarkdownCell(
      `${'a'.repeat(179)}\uD83D\uDE00tail`
    );
    assert.equal(HAS_LONE_SURROGATE_RE.test(cellWithBoundaryEmoji), false);
    assert.equal(cellWithBoundaryEmoji, 'a'.repeat(179));

    // sanitizeOffersFileToken strips lone surrogates and stays linear-time
    assert.equal(sanitizeOffersFileToken('\uD800'), 'audit');
    assert.equal(sanitizeOffersFileToken('\uDC00'), 'audit');
    assert.equal(sanitizeOffersFileToken('iphone\uD800-16\uDC00'), 'iphone-16');
    assertLinearTime(
      'sanitizeOffersFileToken',
      (n) => {
        const input = `${'-'.repeat(n)}a\uD800${'-'.repeat(n)}`;
        return () => sanitizeOffersFileToken(input);
      },
      20_000
    );
  });

  it('hardens CSV, JSON, Markdown, and price spread exports against malformed and hostile offer payloads', () => {
    const valid1 = makeOffer('o1', {
      platform: 'shopee',
      price_current: 28_000_000,
    });
    const valid2 = makeOffer('o2', {
      platform: 'lazada',
      price_current: 30_000_000,
    });
    const hostileHexOffer = makeOffer('o-hex', {
      platform: 'tiki',
      price_current: '0x100000' as unknown as number,
      price_original: '0x200000' as unknown as number,
      url: 'https://tiki.vn/bad-\uD800',
      merchant: {
        id: 'm-hex',
        name: 'Hex\uD800 | Shop',
        platform: 'tiki',
        is_official: false,
        risk_score: '0x10' as unknown as number,
        dosafe_risk_score: -0,
        review_risk_score: '0b101' as unknown as number,
        review_risk_breakdown: { total_reviews: 10 },
      },
    });
    const sparseOffers = new Array<unknown>(6);
    sparseOffers[0] = valid1;
    sparseOffers[1] = valid2;
    sparseOffers[2] = hostileHexOffer;
    sparseOffers[3] = { id: 'missing-merchant', platform: 'shopee' };
    sparseOffers[4] = makeOffer('missing-platform', { platform: '' });

    const typedMixed = sparseOffers as unknown as readonly MerchantOffer[];

    const spread = computeOffersPriceSpreadAudit(typedMixed);
    assert.ok(spread);
    assert.equal(spread.cheapest.id, 'o1');
    assert.equal(spread.priciest.id, 'o2');
    assert.equal(spread.spreadVnd, 2_000_000);

    const csv = buildOffersCsvContent({ offers: typedMixed });
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(!csv.includes('https://tiki.vn/bad-'));
    assert.ok(!HAS_LONE_SURROGATE_RE.test(csv));

    const json = buildOffersJsonPayload({
      productSlug: 'iphone-16',
      productName: 'iPhone 16',
      offers: typedMixed,
      exportedAt: '2026-12-27T00:00:00.000Z',
    });
    assert.equal(json.offerCount, 3);
    const hexJsonOffer = json.offers.find((o) => o.id === 'o-hex');
    assert.ok(hexJsonOffer);
    assert.equal(hexJsonOffer.trustScorePercent, null);
    assert.equal(hexJsonOffer.priceCurrentVnd, null);
    assert.equal(hexJsonOffer.priceOriginalVnd, null);
    assert.equal(hexJsonOffer.url, '');

    const { t, tVerdict } = makeMarkdownTranslators();
    const md = buildOffersMarkdown({
      productName: 'iPhone\uD800 16 | Pro',
      offers: typedMixed,
      locale: 'en',
      t,
      tVerdict,
    });
    assert.ok(!HAS_LONE_SURROGATE_RE.test(md));
    assert.ok(md.includes('iPhone 16 - Pro'));
    assert.ok(md.includes('Hex - Shop'));
  });
});

describe('ProductOffersExplorer Wave 165 SSR and preservation checks (DOS/Rate#5598)', () => {
  it('renders cleanly in vi and en even with sparse/malformed offers, poisoned byOffer, and hostile storeBrandByPlatform', () => {
    const valid1 = makeOffer('ssr-1', {
      platform: 'shopee',
      price_current: 28_000_000,
    });
    const valid2 = makeOffer('ssr-2', {
      platform: 'lazada',
      price_current: 30_500_000,
    });
    const mixed = new Array<unknown>(5);
    mixed[0] = valid1;
    mixed[1] = valid2;
    mixed[2] = null;
    mixed[3] = { id: 'bad-no-merchant', platform: 'tiki' };

    const hostileByOffer: Record<string, unknown> = {
      'ssr-1': makeAnalysis('ssr-1', 'genuine_deal'),
    };
    Object.defineProperty(hostileByOffer, '__proto__', {
      value: makeAnalysis('__proto__', 'fake_discount'),
      enumerable: true,
    });
    Object.defineProperty(hostileByOffer, 'ssr-2', {
      enumerable: true,
      get() {
        throw new Error('hostile byOffer getter');
      },
    });

    const hostileBrands: Record<string, unknown> = {
      shopee: {
        key: 'shopee',
        monogram: 'S',
        badgeClass: 'brand-shopee',
      },
    };
    Object.defineProperty(hostileBrands, 'lazada', {
      enumerable: true,
      get() {
        throw new Error('hostile brand getter');
      },
    });

    const catalogs = {
      vi: viMessages as unknown as Record<string, unknown>,
      en: enMessages as unknown as Record<string, unknown>,
    };

    for (const locale of ['vi', 'en'] as const) {
      const messages = pickClientMessages(catalogs[locale], 'productDetail');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ProductOffersExplorer, {
            productName: 'iPhone 16 Pro Max 256GB',
            productSlug: 'iphone-16-pro-max-256gb',
            offers: mixed as unknown as readonly MerchantOffer[],
            byOffer:
              hostileByOffer as unknown as MasterProductPriceHistorySummary['byOffer'],
            storeBrandByPlatform: hostileBrands as unknown as Readonly<
              Record<string, OfferStoreBrandTile>
            >,
          })
        )
      );
      assert.ok(html.includes('data-testid="price-spread-audit-banner"'));
      assert.ok(html.includes('data-store-brand="shopee"'));
      assert.ok(!html.includes('bad-no-merchant'));
      assert.doesNotMatch(html, new RegExp('\\d\\s*/' + '10\\b'));
    }
  });

  it('preserves responsive-table CSS import, type-only rate-domain import, and strict ASCII dash hygiene', () => {
    const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
    const selfSrc = readFileSync(SELF_PATH, 'utf8');

    assert.ok(
      componentSrc.includes("import '@/app/style/responsive-table.css';"),
      'ProductOffersExplorer.tsx must preserve responsive-table.css import'
    );
    assert.match(
      componentSrc,
      /import type \{[\s\S]*?\} from '@\/lib\/rate-domain';/,
      'ProductOffersExplorer.tsx must keep @/lib/rate-domain as type-only import'
    );
    assert.doesNotMatch(
      componentSrc,
      /import\s+\{[^}]*\}\s+from\s+['"]@\/lib\/rate-domain['"]/,
      'ProductOffersExplorer.tsx must not add runtime import from @/lib/rate-domain'
    );
    for (const [label, src] of [
      ['ProductOffersExplorer.tsx', componentSrc],
      ['product-offers-explorer-wave165.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must not contain Unicode em/en dashes or HTML dash entities`
      );
    }
  });
});
