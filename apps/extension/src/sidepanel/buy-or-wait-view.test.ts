/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setUiLocale, t } from '../i18n.js';
import {
  BUY_OR_WAIT_MAX_RESPONSE_BYTES,
  createBuyOrWaitRequestTracker,
  fetchBuyOrWaitAdvice,
  getBuyOrWaitCopy,
  parseBuyOrWaitPayload,
  renderBuyOrWaitCardHtml,
  resolveBuyOrWaitUiLocale,
  sanitizeBuyOrWaitSlug,
  shouldFetchBuyOrWait,
  type BuyOrWaitAdvicePayload,
} from './buy-or-wait-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeValidApiResponse(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    data: {
      slug: 'iphone-16-pro-256gb',
      locale: 'vi',
      currency: 'VND',
      verdict: 'buy_now',
      dataStatus: 'ok',
      insufficientData: false,
      confidence: 86,
      confidenceBand: 'high',
      suggestedTargetPriceVnd: 27_990_000,
      reasons: [
        'Giam gia that chuan Omnibus: gia hien tai thap hon day 30 ngay truoc do.',
        'Vi tri chu ky 90 ngay: muc P12.',
      ],
      signals: {
        omnibusStatus: 'omnibus_30d_certified',
        isOmnibusCertified: true,
        observedSpanDays: 64,
        percentile90d: 12,
        lowestInStockPriceVnd: 28_990_000,
        inStockOfferCount: 4,
        windowTruncated: false,
      },
      canonicalUrl: 'https://rate.vn/smartphones/iphone-16-pro-256gb',
      ...overrides,
    },
  };
}

function testEligibilityAndSlugSanitization(): void {
  assert.equal(
    shouldFetchBuyOrWait({
      entityType: 'product',
      categorySlug: 'smartphones',
      currency: 'VND',
      slug: 'iphone-16-pro-256gb',
    }),
    'iphone-16-pro-256gb'
  );

  // Skip PCT & bank-savings
  assert.equal(
    shouldFetchBuyOrWait({
      entityType: 'service',
      categorySlug: 'bank-savings',
      currency: 'VND',
      slug: 'vietcombank-12m',
    }),
    null
  );
  assert.equal(
    shouldFetchBuyOrWait({
      entityType: 'product',
      categorySlug: 'smartphones',
      currency: 'PCT',
      slug: 'some-rate-item',
    }),
    null
  );

  // Skip non-retail entities (organization / place)
  assert.equal(
    shouldFetchBuyOrWait({
      entityType: 'organization',
      categorySlug: 'banks',
      currency: 'VND',
      slug: 'techcombank',
    }),
    null
  );
  assert.equal(
    shouldFetchBuyOrWait({
      entityType: 'place',
      categorySlug: 'restaurants',
      currency: 'VND',
      slug: 'pho-thin',
    }),
    null
  );
  assert.equal(
    shouldFetchBuyOrWait({
      categorySlug: 'hotels',
      currency: 'VND',
      slug: 'rex-hotel',
    }),
    null
  );

  // Reject unsafe slugs
  for (const badSlug of [
    '',
    'a',
    '../etc/passwd',
    'foo..bar',
    '__proto__',
    'constructor',
    'prototype',
    'null',
    'undefined',
    'foo/bar',
    'bad slug',
    'x'.repeat(121),
    'bad\u0000slug',
    'bad\uD800slug',
  ]) {
    assert.equal(sanitizeBuyOrWaitSlug(badSlug), '', `must reject: ${badSlug}`);
  }
  assert.equal(resolveBuyOrWaitUiLocale('en-US'), 'en');
  assert.equal(resolveBuyOrWaitUiLocale('vi-VN'), 'vi');
  assert.equal(resolveBuyOrWaitUiLocale(undefined), 'vi');
}

function testParseBuyOrWaitPayload(): void {
  const parsed = parseBuyOrWaitPayload(makeValidApiResponse());
  assert.ok(parsed);
  assert.equal(parsed.slug, 'iphone-16-pro-256gb');
  assert.equal(parsed.verdict, 'buy_now');
  assert.equal(parsed.insufficientData, false);
  assert.equal(parsed.confidence, 86);
  assert.equal(parsed.confidenceBand, 'high');
  assert.equal(parsed.suggestedTargetPriceVnd, 27_990_000);
  assert.equal(
    parsed.canonicalUrl,
    'https://rate.vn/smartphones/iphone-16-pro-256gb'
  );
  assert.equal(parsed.signals?.isOmnibusCertified, true);
  assert.equal(parsed.signals?.observedSpanDays, 64);
  assert.equal(parsed.signals?.percentile90d, 12);
  assert.equal(parsed.signals?.lowestInStockPriceVnd, 28_990_000);
  assert.equal(parsed.signals?.inStockOfferCount, 4);

  // Insufficient data MUST force suggestedTargetPriceVnd to null even if server sends one
  const insufficient = parseBuyOrWaitPayload(
    makeValidApiResponse({
      insufficientData: true,
      dataStatus: 'insufficient_data',
      suggestedTargetPriceVnd: 25_000_000,
    })
  );
  assert.ok(insufficient);
  assert.equal(insufficient.insufficientData, true);
  assert.equal(insufficient.suggestedTargetPriceVnd, null);

  // Window truncation MUST force insufficientData and null target
  const truncated = parseBuyOrWaitPayload(
    makeValidApiResponse({
      insufficientData: false,
      dataStatus: 'ok',
      suggestedTargetPriceVnd: 25_000_000,
      signals: {
        omnibusStatus: 'partial_window',
        isOmnibusCertified: false,
        observedSpanDays: 45,
        percentile90d: 30,
        inStockOfferCount: 3,
        windowTruncated: true,
      },
    })
  );
  assert.ok(truncated);
  assert.equal(truncated.insufficientData, true);
  assert.equal(truncated.suggestedTargetPriceVnd, null);

  // Zero in-stock offers MUST force insufficientData and null target
  const oos = parseBuyOrWaitPayload(
    makeValidApiResponse({
      insufficientData: false,
      dataStatus: 'ok',
      suggestedTargetPriceVnd: 25_000_000,
      signals: {
        omnibusStatus: 'omnibus_30d_certified',
        isOmnibusCertified: true,
        observedSpanDays: 60,
        percentile90d: 20,
        inStockOfferCount: 0,
        windowTruncated: false,
      },
    })
  );
  assert.ok(oos);
  assert.equal(oos.insufficientData, true);
  assert.equal(oos.suggestedTargetPriceVnd, null);

  // Reject PCT currency payloads
  assert.equal(
    parseBuyOrWaitPayload(makeValidApiResponse({ currency: 'PCT' })),
    null
  );

  // Reject error envelopes, bad verdicts, and prototype-inherited properties
  assert.equal(parseBuyOrWaitPayload({ ok: false, error: 'boom' }), null);
  assert.equal(
    parseBuyOrWaitPayload(makeValidApiResponse({ verdict: 'buy_everything' })),
    null
  );
  const protoPoisoned = Object.create(makeValidApiResponse()) as unknown;
  assert.equal(parseBuyOrWaitPayload(protoPoisoned), null);
  const dataPoisoned = Object.create(
    makeValidApiResponse().data as object
  ) as unknown;
  assert.equal(parseBuyOrWaitPayload({ ok: true, data: dataPoisoned }), null);

  // Phishing canonicalUrl must fall back to Rate origin product path
  const phishing = parseBuyOrWaitPayload(
    makeValidApiResponse({
      canonicalUrl: 'https://evil.example/phish/iphone-16',
    })
  );
  assert.ok(phishing);
  assert.equal(
    phishing.canonicalUrl,
    'https://rate.vn/products/iphone-16-pro-256gb'
  );

  // Strip out-of-range targets, lone surrogates, and cap reasons at 4
  const sanitized = parseBuyOrWaitPayload(
    makeValidApiResponse({
      suggestedTargetPriceVnd: 5_000,
      reasons: ['R1\u0000\uD800', 'R2', 'R3', 'R4', 'R5'],
    })
  );
  assert.ok(sanitized);
  assert.equal(sanitized.suggestedTargetPriceVnd, null);
  assert.deepEqual(sanitized.reasons, ['R1', 'R2', 'R3', 'R4']);
}

async function testFetchBuyOrWaitAdvice(): Promise<void> {
  const seenUrls: string[] = [];
  const seenInits: Array<RequestInit | undefined> = [];
  const okAdvice = await fetchBuyOrWaitAdvice({
    apiBaseUrl: 'https://evil.example',
    slug: 'iphone-16-pro-256gb',
    locale: 'en-US',
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      seenInits.push(init);
      return new Response(
        JSON.stringify(makeValidApiResponse({ locale: 'en' })),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch,
  });
  assert.ok(okAdvice);
  assert.equal(
    seenUrls[0],
    'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-pro-256gb&locale=en'
  );
  assert.equal(seenInits[0]?.redirect, 'error');
  assert.ok(seenInits[0]?.signal instanceof AbortSignal);

  // Non-OK status releases response body and returns null
  let cancelledNonOk = false;
  const nonOkRes = {
    ok: false,
    status: 404,
    body: {
      cancel: async () => {
        cancelledNonOk = true;
      },
    },
  } as unknown as Response;
  const notFound = await fetchBuyOrWaitAdvice({
    apiBaseUrl: 'https://rate.vn',
    slug: 'missing-product',
    locale: 'vi',
    fetchFn: (async () => nonOkRes) as typeof fetch,
  });
  assert.equal(notFound, null);
  assert.equal(cancelledNonOk, true);

  // Oversized response returns null and cancels stream
  assert.equal(BUY_OR_WAIT_MAX_RESPONSE_BYTES, 128 * 1024);
  let cancelledOversized = false;
  const encoder = new TextEncoder();
  const oversizedChunk = encoder.encode(
    JSON.stringify(
      makeValidApiResponse({
        reasons: ['a'.repeat(2048)],
      })
    )
  );
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(oversizedChunk);
    },
    cancel() {
      cancelledOversized = true;
    },
  });
  const oversized = await fetchBuyOrWaitAdvice({
    apiBaseUrl: 'https://rate.vn',
    slug: 'iphone-16-pro-256gb',
    locale: 'en',
    maxBytes: 1024,
    fetchFn: (async () =>
      new Response(oversizedStream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  assert.equal(oversized, null);
  assert.equal(cancelledOversized, true);

  // Pre-aborted external signal skips fetch entirely
  const preAborted = new AbortController();
  preAborted.abort();
  let fetchCalled = false;
  const abortedResult = await fetchBuyOrWaitAdvice({
    apiBaseUrl: 'https://rate.vn',
    slug: 'iphone-16-pro-256gb',
    locale: 'en',
    signal: preAborted.signal,
    fetchFn: (async () => {
      fetchCalled = true;
      return new Response(JSON.stringify(makeValidApiResponse()), {
        status: 200,
      });
    }) as typeof fetch,
  });
  assert.equal(abortedResult, null);
  assert.equal(fetchCalled, false);

  // Timeout aborts hanging fetch (keep a ref'd timer because Node's AbortSignal.timeout is unref'd)
  const keepAlive = setTimeout(() => {}, 250);
  let sawAbort = false;
  try {
    const timedOut = await fetchBuyOrWaitAdvice({
      apiBaseUrl: 'https://rate.vn',
      slug: 'iphone-16-pro-256gb',
      locale: 'en',
      timeoutMs: 25,
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new DOMException('Timed out', 'AbortError'));
          });
        });
      }) as typeof fetch,
    });
    assert.equal(timedOut, null);
    assert.equal(sawAbort, true);
  } finally {
    clearTimeout(keepAlive);
  }

  // Request tracker cancels stale requests
  const tracker = createBuyOrWaitRequestTracker();
  const h1 = tracker.start();
  assert.equal(h1.isCurrent(), true);
  assert.equal(h1.signal?.aborted, false);
  const h2 = tracker.start();
  assert.equal(h1.isCurrent(), false);
  assert.equal(h1.signal?.aborted, true);
  assert.equal(h2.isCurrent(), true);
  tracker.cancel();
  assert.equal(h2.isCurrent(), false);
  assert.equal(h2.signal?.aborted, true);
}

function testRenderBuyOrWaitCardHtml(): void {
  const verdicts: BuyOrWaitAdvicePayload['verdict'][] = [
    'buy_now',
    'good_price',
    'wait_for_drop',
    'avoid_inflated',
  ];
  try {
    for (const locale of ['vi', 'en'] as const) {
      setUiLocale(locale);
      const copy = getBuyOrWaitCopy(locale);
      for (const verdict of verdicts) {
        const advice = parseBuyOrWaitPayload(
          makeValidApiResponse({
            locale,
            verdict,
            confidence:
              verdict === 'buy_now' ? 88 : verdict === 'good_price' ? 62 : 35,
            confidenceBand:
              verdict === 'buy_now'
                ? 'high'
                : verdict === 'good_price'
                  ? 'medium'
                  : 'low',
          })
        );
        assert.ok(advice);
        const html = renderBuyOrWaitCardHtml(advice, {
          apiBaseUrl: 'https://rate.vn',
          detailUrl: '/smartphones/iphone-16-pro-256gb',
          productName: 'Apple iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          liveBestPriceVnd: 28_990_000,
          locale,
          isPinned: false,
        });
        assert.ok(html.includes(`data-buy-or-wait-verdict="${verdict}"`));
        assert.ok(html.includes(copy.verdicts[verdict]));
        assert.ok(html.includes('data-buy-or-wait-target="true"'));
        assert.ok(html.includes('data-buy-or-wait-pin-btn="true"'));
        assert.ok(html.includes('aria-pressed="false"'));
        assert.ok(html.includes(copy.pinSmartTarget));
        assert.ok(html.includes(copy.openOnRate));
        assert.ok(
          html.includes(
            'href="https://rate.vn/smartphones/iphone-16-pro-256gb"'
          )
        );
        assert.ok(html.includes('data-buy-or-wait-handoff-link="true"'));
        assert.ok(html.includes('bow-handoff-link'));
        const expectProminent =
          verdict === 'wait_for_drop' || verdict === 'avoid_inflated';
        assert.ok(
          html.includes(
            `data-buy-or-wait-handoff-prominent="${expectProminent ? 'true' : 'false'}"`
          )
        );
        assert.equal(
          html.includes('bow-handoff-link prominent'),
          expectProminent
        );
        assert.ok(
          html.includes('href="https://rate.vn/watchlist?intent=') &&
            html.includes('#shopping-intent"')
        );
        assert.ok(html.includes('data-buy-or-wait-compare-link="true"'));
        assert.ok(
          html.includes(
            'href="https://rate.vn/compare?cat=smartphones&amp;slugs=iphone-16-pro-256gb"'
          )
        );
        assert.ok(
          html.includes(
            locale === 'vi'
              ? 'So s\u00e1nh thay th\u1ebf'
              : 'Compare Alternatives'
          )
        );
        assert.ok(html.includes('data-buy-or-wait-step-delta="-5"'));
        assert.ok(html.includes('data-buy-or-wait-step-delta="5"'));
        assert.ok(
          html.includes(
            locale === 'vi'
              ? 'aria-label="-5%: Gi\u1ea3m gi\u00e1 m\u1ee5c ti\u00eau 5%"'
              : 'aria-label="-5%: Lower target price by 5%"'
          )
        );
        assert.ok(
          html.includes(
            locale === 'vi'
              ? 'aria-label="+5%: T\u0103ng gi\u00e1 m\u1ee5c ti\u00eau 5%"'
              : 'aria-label="+5%: Raise target price by 5%"'
          )
        );
        assert.equal(/\bonclick=/i.test(html), false);
        const expectedHandoffLabel =
          locale === 'vi'
            ? expectProminent
              ? 'AI s\u0103n deal r\u1ebb h\u01a1n'
              : 'AI s\u0103n deal t\u01b0\u01a1ng t\u1ef1'
            : expectProminent
              ? 'Hunt a Better Deal with AI'
              : 'AI Deal Hunt';
        assert.ok(
          html.includes(
            `aria-label="${expectedHandoffLabel}: Apple iPhone 16 Pro 256GB"`
          ),
          `handoff aria-label must satisfy WCAG 2.5.3 for ${locale}/${verdict}`
        );
        assert.equal(html.includes('bow-target-hit-pill'), false);
        assert.equal(/\/10\b|thang 10/i.test(html), false);
        assert.equal(/[\u2013\u2014]/.test(html), false);
      }
    }

    setUiLocale('en');
    // Pinned state shows active button
    const validAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({ locale: 'en' })
    );
    assert.ok(validAdvice);
    const pinnedHtml = renderBuyOrWaitCardHtml(validAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
      isPinned: true,
      pinnedTargetVnd: 27_990_000,
    });
    assert.ok(pinnedHtml.includes('bow-pin-btn active'));
    assert.ok(pinnedHtml.includes('aria-pressed="true"'));
    assert.ok(pinnedHtml.includes('Pinned'));
    assert.equal(pinnedHtml.includes('bow-target-hit-pill'), false);

    // Target reached pill renders strictly when live price <= pinned target
    const targetHitHtml = renderBuyOrWaitCardHtml(validAdvice, {
      apiBaseUrl: 'https://rate.vn',
      productName: 'Apple iPhone 16 Pro 256GB',
      categorySlug: 'smartphones',
      liveBestPriceVnd: 27_500_000,
      locale: 'en',
      isPinned: true,
      pinnedTargetVnd: 27_990_000,
    });
    assert.ok(targetHitHtml.includes('class="bow-target-hit-pill"'));
    assert.ok(targetHitHtml.includes('data-buy-or-wait-target-hit="true"'));
    assert.ok(targetHitHtml.includes('Target Reached'));

    setUiLocale('vi');
    const targetHitViHtml = renderBuyOrWaitCardHtml(validAdvice, {
      apiBaseUrl: 'https://rate.vn',
      productName: 'Apple iPhone 16 Pro 256GB',
      categorySlug: 'smartphones',
      liveBestPriceVnd: 27_990_000,
      locale: 'vi',
      isPinned: true,
      pinnedTargetVnd: 27_990_000,
    });
    assert.ok(targetHitViHtml.includes('class="bow-target-hit-pill"'));
    assert.ok(
      targetHitViHtml.includes('\u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau')
    );
    setUiLocale('en');

    // Insufficient data card hides auto-pin target and shows honest notice
    const earlyAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        verdict: 'good_price',
        insufficientData: true,
        dataStatus: 'insufficient_data',
        confidence: 32,
        confidenceBand: 'low',
        suggestedTargetPriceVnd: 24_000_000,
        signals: {
          omnibusStatus: 'partial_window',
          isOmnibusCertified: false,
          observedSpanDays: 12,
          percentile90d: null,
          inStockOfferCount: 2,
          windowTruncated: false,
        },
      })
    );
    assert.ok(earlyAdvice);
    const earlyHtml = renderBuyOrWaitCardHtml(earlyAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
    });
    assert.ok(earlyHtml.includes('data-buy-or-wait-insufficient="true"'));
    assert.equal(earlyHtml.includes('data-buy-or-wait-target="true"'), false);
    assert.equal(earlyHtml.includes('data-buy-or-wait-pin-btn="true"'), false);
    assert.ok(earlyHtml.includes('Early data'));
    assert.ok(earlyHtml.includes('Open on Rate'));

    // Blackout gap notice
    const gapAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        insufficientData: true,
        dataStatus: 'insufficient_data',
        signals: {
          omnibusStatus: 'blackout_gap',
          isOmnibusCertified: false,
          observedSpanDays: 20,
          percentile90d: null,
          inStockOfferCount: 2,
          windowTruncated: false,
        },
      })
    );
    assert.ok(gapAdvice);
    const gapHtml = renderBuyOrWaitCardHtml(gapAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
    });
    assert.ok(gapHtml.includes('tracking gap'));
    assert.equal(gapHtml.includes('data-buy-or-wait-pin-btn="true"'), false);

    // Truncated window notice
    const truncatedAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        signals: {
          omnibusStatus: 'partial_window',
          isOmnibusCertified: false,
          observedSpanDays: 60,
          percentile90d: 10,
          inStockOfferCount: 4,
          windowTruncated: true,
        },
      })
    );
    assert.ok(truncatedAdvice);
    const truncatedHtml = renderBuyOrWaitCardHtml(truncatedAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
    });
    assert.ok(truncatedHtml.includes('Truncated'));
    assert.ok(truncatedHtml.includes('pagination cap'));
    assert.equal(
      truncatedHtml.includes('data-buy-or-wait-pin-btn="true"'),
      false
    );
    assert.equal(truncatedHtml.includes('90d: P10'), false);

    // Out of stock notice
    const oosAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        signals: {
          omnibusStatus: 'omnibus_30d_certified',
          isOmnibusCertified: true,
          observedSpanDays: 60,
          percentile90d: 20,
          inStockOfferCount: 0,
          windowTruncated: false,
        },
      })
    );
    assert.ok(oosAdvice);
    const oosHtml = renderBuyOrWaitCardHtml(oosAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
    });
    assert.ok(oosHtml.includes('No verified in-stock listing'));
    assert.equal(oosHtml.includes('data-buy-or-wait-pin-btn="true"'), false);

    // Sub-10,000 VND target on certified data omits target row without false insufficient-data notice
    const subMinAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        insufficientData: false,
        dataStatus: 'ok',
        suggestedTargetPriceVnd: 8_500,
      })
    );
    assert.ok(subMinAdvice);
    assert.equal(subMinAdvice.insufficientData, false);
    assert.equal(subMinAdvice.suggestedTargetPriceVnd, null);
    const subMinHtml = renderBuyOrWaitCardHtml(subMinAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
    });
    assert.equal(subMinHtml.includes('data-buy-or-wait-target="true"'), false);
    assert.equal(subMinHtml.includes('data-buy-or-wait-pin-btn="true"'), false);
    assert.equal(
      subMinHtml.includes('data-buy-or-wait-insufficient="true"'),
      false
    );
    assert.ok(subMinHtml.includes('EU Omnibus 30d'));

    // canPinTarget: false hides pin button and stepper while keeping suggested target visible
    const noPinBaselineHtml = renderBuyOrWaitCardHtml(validAdvice, {
      apiBaseUrl: 'https://rate.vn',
      locale: 'en',
      canPinTarget: false,
    });
    assert.ok(noPinBaselineHtml.includes('data-buy-or-wait-target="true"'));
    assert.equal(
      noPinBaselineHtml.includes('data-buy-or-wait-pin-btn="true"'),
      false
    );
    assert.equal(
      noPinBaselineHtml.includes('data-buy-or-wait-step-btn="true"'),
      false
    );
    // Missing or non-retail category omits Compare Alternatives link
    for (const nonRetailCat of [
      undefined,
      'bank-savings',
      'restaurants',
      'banks',
    ]) {
      const noCompareHtml = renderBuyOrWaitCardHtml(validAdvice, {
        apiBaseUrl: 'https://rate.vn',
        categorySlug: nonRetailCat,
        locale: 'en',
      });
      assert.equal(
        noCompareHtml.includes('data-buy-or-wait-compare-link="true"'),
        false
      );
    }

    // Absolute detailUrl preserves ?v= variant query parameter
    const variantLinkHtml = renderBuyOrWaitCardHtml(validAdvice, {
      apiBaseUrl: 'https://rate.vn',
      detailUrl: 'https://rate.vn/smartphones/iphone-16-pro?v=256gb',
      locale: 'en',
    });
    assert.ok(
      variantLinkHtml.includes(
        'href="https://rate.vn/smartphones/iphone-16-pro?v=256gb"'
      )
    );

    // Strict XSS escaping and external href locking
    const xssAdvice = parseBuyOrWaitPayload(
      makeValidApiResponse({
        locale: 'en',
        reasons: ['<img src=x onerror=alert(1)> "quoted" & \'single\''],
        canonicalUrl: 'javascript:alert(1)',
      })
    );
    assert.ok(xssAdvice);
    const xssHtml = renderBuyOrWaitCardHtml(xssAdvice, {
      apiBaseUrl: 'https://rate.vn',
      detailUrl: 'javascript:alert(1)',
      locale: 'en',
    });
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.equal(xssHtml.includes('javascript:'), false);
    assert.ok(
      xssHtml.includes('href="https://rate.vn/products/iphone-16-pro-256gb"')
    );
  } finally {
    setUiLocale(null);
  }
}

function testSourceAndHtmlContracts(): void {
  const viewSrc = fs.readFileSync(
    path.resolve(__dirname, 'buy-or-wait-view.ts'),
    'utf8'
  );
  const sidepanelSrc = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel.ts'),
    'utf8'
  );
  const sidepanelHtml = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel.html'),
    'utf8'
  );
  const ownSrc = fs.readFileSync(
    path.resolve(__dirname, 'buy-or-wait-view.test.ts'),
    'utf8'
  );

  for (const [label, src] of [
    ['buy-or-wait-view.ts', viewSrc],
    ['sidepanel.ts', sidepanelSrc],
    ['sidepanel.html', sidepanelHtml],
    ['buy-or-wait-view.test.ts', ownSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must not contain Unicode en-dashes or em-dashes`
    );
  }

  assert.equal(
    /\/10\b|thang 10/i.test(viewSrc),
    false,
    'buy-or-wait-view.ts must not contain /10 rating strings'
  );
  assert.equal(
    /\bexport\b/.test(sidepanelSrc),
    false,
    'sidepanel.ts must remain export-free'
  );
  assert.ok(sidepanelHtml.includes('id="buy-or-wait-slot"'));
  assert.ok(sidepanelHtml.includes('.bow-handoff-link'));
  assert.ok(sidepanelHtml.includes('.bow-target-hit-pill'));
  assert.ok(sidepanelHtml.includes('.bow-target-stepper'));
  assert.ok(sidepanelHtml.includes('.bow-step-btn'));
  assert.ok(sidepanelHtml.includes('.bow-compare-link'));
  assert.equal(/\bonclick=/i.test(sidepanelHtml), false);
  assert.ok(sidepanelSrc.includes("from './buy-or-wait-view.js'"));
  assert.ok(sidepanelSrc.includes("from './buy-or-wait-handoff.js'"));
  assert.ok(sidepanelSrc.includes('togglePinnedAlert('));
  assert.ok(sidepanelSrc.includes('clearBuyOrWaitSlot()'));
}

async function testSidepanelIntegrationPinToggle(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevDocument = g.document;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevSetTimeout = g.setTimeout;

  interface MockEl {
    id: string;
    innerHTML: string;
    textContent: string;
    value: string;
    checked: boolean;
    className: string;
    attrs: Map<string, string>;
    listeners: Map<string, Array<(e?: unknown) => void>>;
    addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    querySelector: (sel: string) => MockEl | null;
    querySelectorAll: (sel: string) => MockEl[];
    click: () => void;
  }

  const makeEl = (id: string): MockEl => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(e?: unknown) => void>>();
    let html = '';
    let bowPinBtn: MockEl | null = null;
    let bowStepDownBtn: MockEl | null = null;
    let bowStepUpBtn: MockEl | null = null;
    let bowTargetPriceEl: MockEl | null = null;
    let bowTargetHitSlotEl: MockEl | null = null;
    const el: MockEl = {
      id,
      get innerHTML() {
        return html;
      },
      set innerHTML(next: string) {
        html = next;
        if (next.includes('data-buy-or-wait-pin-btn="true"')) {
          bowPinBtn = makeEl(`${id}-bow-pin`);
          const pressedMatch = next.match(
            /data-buy-or-wait-pin-btn="true"[^>]*aria-pressed="(true|false)"/
          );
          if (pressedMatch?.[1]) {
            bowPinBtn.setAttribute('aria-pressed', pressedMatch[1]);
          }
        } else {
          bowPinBtn = null;
        }
        if (next.includes('data-buy-or-wait-step-delta="-5"')) {
          bowStepDownBtn = makeEl(`${id}-bow-step-down`);
          bowStepDownBtn.setAttribute('data-buy-or-wait-step-delta', '-5');
        } else {
          bowStepDownBtn = null;
        }
        if (next.includes('data-buy-or-wait-step-delta="5"')) {
          bowStepUpBtn = makeEl(`${id}-bow-step-up`);
          bowStepUpBtn.setAttribute('data-buy-or-wait-step-delta', '5');
        } else {
          bowStepUpBtn = null;
        }
        if (next.includes('data-buy-or-wait-target-price="true"')) {
          bowTargetPriceEl = makeEl(`${id}-bow-target-price`);
          const priceMatch = next.match(
            /data-buy-or-wait-target-price="true">([^<]*)</
          );
          bowTargetPriceEl.textContent = priceMatch?.[1] ?? '';
        } else {
          bowTargetPriceEl = null;
        }
        if (next.includes('data-buy-or-wait-target-hit-slot="true"')) {
          bowTargetHitSlotEl = makeEl(`${id}-bow-hit-slot`);
          const hitMatch = next.match(
            /data-buy-or-wait-target-hit-slot="true">([\s\S]*?)<\/div>/
          );
          bowTargetHitSlotEl.innerHTML = hitMatch?.[1] ?? '';
        } else {
          bowTargetHitSlotEl = null;
        }
      },
      textContent: '',
      value: '',
      checked: false,
      className: '',
      attrs,
      listeners,
      addEventListener(ev, fn) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-buy-or-wait-pin-btn="true"]') {
          return bowPinBtn ? [bowPinBtn] : [];
        }
        if (sel === '[data-buy-or-wait-step-btn="true"]') {
          return [bowStepDownBtn, bowStepUpBtn].filter(
            (x): x is MockEl => x !== null
          );
        }
        if (sel === '[data-buy-or-wait-target-price="true"]') {
          return bowTargetPriceEl ? [bowTargetPriceEl] : [];
        }
        if (sel === '[data-buy-or-wait-target-hit-slot="true"]') {
          return bowTargetHitSlotEl ? [bowTargetHitSlotEl] : [];
        }
        return [];
      },
      click() {
        for (const fn of listeners.get('click') ?? []) {
          fn();
        }
      },
    };
    return el;
  };

  const els = new Map<string, MockEl>();
  for (const id of [
    'panel-root',
    'buy-or-wait-slot',
    'pinned-alerts-slot',
    'deal-radar-slot',
    'merchant-trust-slot',
    'btn-lang-vi',
    'btn-lang-en',
    'btn-refresh',
    'form-quick-inspect',
    'inp-quick-query',
    'chk-crowd-optin',
    'chk-checkout-guard',
    'inp-api-base',
  ]) {
    els.set(id, makeEl(id));
  }

  const domReadyListeners: Array<() => void> = [];
  const storedState: Record<string, unknown> = {
    apiBaseUrl: 'https://rate.vn',
    uiLocale: 'en',
    pinnedAlerts: [],
  };
  const fetchedUrls: string[] = [];
  const smartTargetMessages: Array<{ slug: unknown; reached: unknown }> = [];
  let delayNextSmartTargetHit: { resolve: () => void } | null = null;

  try {
    g.document = {
      documentElement: { lang: 'vi' },
      title: 'Rate',
      addEventListener(ev: string, fn: () => void) {
        if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
      },
      getElementById(id: string) {
        return els.get(id) ?? null;
      },
      querySelectorAll() {
        return [];
      },
    };

    g.fetch = async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      fetchedUrls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname === '/api/v1/rate/buy-or-wait') {
        return new Response(
          JSON.stringify(
            makeValidApiResponse({
              slug: 'iphone-16-pro-256gb',
              locale: 'en',
              suggestedTargetPriceVnd: 26_500_000,
            })
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      storage: {
        local: {
          get: async () => ({ ...storedState }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(storedState, items);
          },
        },
        onChanged: { addListener: () => {} },
      },
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => {
          if (msg.type === 'RATE_SMART_TARGET_STATUS') {
            smartTargetMessages.push({
              slug: msg.slug,
              reached: msg.reached,
            });
            if (msg.reached === true && delayNextSmartTargetHit) {
              const gate = delayNextSmartTargetHit;
              delayNextSmartTargetHit = null;
              return await new Promise((resolve) => {
                gate.resolve = () => resolve({ ok: true, applied: true });
              });
            }
            return { ok: true, applied: true };
          }
          if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
            return {
              ok: true,
              settings: {
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
                checkoutGuardEnabled: true,
              },
              signal: {
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
                externalItemId: '2',
                externalShopId: '1',
                title: 'Apple iPhone 16 Pro 256GB',
                selectedVariant: '256GB',
                price: 29_990_000,
                originalPrice: null,
                ratingStar: 4.9,
                ratingCount: 100,
              },
              data: {
                matchStatus: 'exact_listing',
                categorySlug: 'smartphones',
                entityType: 'product',
                currency: 'VND',
                productDetailUrl: '/smartphones/iphone-16-pro-256gb',
                masterProduct: {
                  id: '11111111-1111-4111-8111-111111111111',
                  slug: 'iphone-16-pro-256gb',
                  name: 'Apple iPhone 16 Pro 256GB',
                  display_name: 'Apple iPhone 16 Pro 256GB',
                  min_price: 28_990_000,
                },
                priceAssessment: {
                  verdict: 'fair_market_price',
                  observedPrice: 29_990_000,
                  marketMedianPrice: 29_500_000,
                },
                allOffers: [],
                topCheaperOffers: [],
              },
            };
          }
          return { ok: false };
        },
      },
    };

    await import(
      new URL('./sidepanel.js?case=6020_integration', import.meta.url).href
    );
    assert.ok(domReadyListeners[0], 'sidepanel must register DOMContentLoaded');
    domReadyListeners[0]!();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 80));

    const bowSlot = els.get('buy-or-wait-slot')!;
    assert.ok(
      fetchedUrls.some((u) =>
        u.startsWith(
          '/api/v1/rate/buy-or-wait?slug=iphone-16-pro-256gb&locale=en'
        )
      ),
      `expected buy-or-wait fetch, got: ${fetchedUrls.join(', ')}`
    );
    assert.ok(
      bowSlot.innerHTML.includes('data-buy-or-wait-card="true"'),
      'Buy-or-Wait card should render into #buy-or-wait-slot'
    );
    assert.ok(
      bowSlot.innerHTML.includes('data-buy-or-wait-handoff-link="true"')
    );
    assert.ok(
      bowSlot.innerHTML.includes('href="https://rate.vn/watchlist?intent=')
    );
    assert.ok(bowSlot.innerHTML.includes('data-buy-or-wait-pin-btn="true"'));

    // 1-click Pin Smart Target calls togglePinnedAlert with the AI target price
    const pinBtn = bowSlot.querySelectorAll(
      '[data-buy-or-wait-pin-btn="true"]'
    )[0];
    assert.ok(pinBtn, 'Pin Smart Target button must exist');
    pinBtn!.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));

    const savedPins = storedState.pinnedAlerts as Array<{
      slug: string;
      targetPriceVnd: number;
    }>;
    assert.ok(Array.isArray(savedPins) && savedPins.length === 1);
    assert.equal(savedPins[0]!.slug, 'iphone-16-pro-256gb');
    assert.equal(savedPins[0]!.targetPriceVnd, 26_500_000);
    assert.equal(pinBtn!.getAttribute('aria-pressed'), 'true');

    // Existing pin is treated as pinned showing its saved target; clicking unpins it
    storedState.pinnedAlerts = [
      {
        slug: 'iphone-16-pro-256gb',
        productName: 'Apple iPhone 16 Pro 256GB',
        categorySlug: 'smartphones',
        targetPriceVnd: 28_490_000,
        bestPriceAtPinVnd: 29_990_000,
        currentPriceVnd: 29_990_000,
        pinnedAt: new Date().toISOString(),
      },
    ];
    domReadyListeners[0]!();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 80));
    const existingPinBtn = bowSlot.querySelectorAll(
      '[data-buy-or-wait-pin-btn="true"]'
    )[0];
    assert.ok(existingPinBtn, 'Pin Smart Target button must exist');
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'true');
    existingPinBtn!.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    assert.equal((storedState.pinnedAlerts as unknown[]).length, 0);
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'false');

    // +5% stepper pins and raises target from 26.5M to 27.8M; another +5% raises to 29.2M (>= 28.99M live price -> HIT)
    const stepBtns = bowSlot.querySelectorAll(
      '[data-buy-or-wait-step-btn="true"]'
    );
    assert.equal(stepBtns.length, 2, 'both -5% and +5% steppers must exist');
    const stepDown = stepBtns[0]!;
    const stepUp = stepBtns[1]!;
    const hitSlot = bowSlot.querySelectorAll(
      '[data-buy-or-wait-target-hit-slot="true"]'
    )[0]!;
    const priceEl = bowSlot.querySelectorAll(
      '[data-buy-or-wait-target-price="true"]'
    )[0]!;

    stepUp.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    let steppedPins = storedState.pinnedAlerts as Array<{
      targetPriceVnd: number;
    }>;
    assert.equal(steppedPins[0]!.targetPriceVnd, 27_800_000);
    assert.ok(priceEl.textContent.includes('27,800,000'));
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'true');
    assert.equal(hitSlot.innerHTML.includes('bow-target-hit-pill'), false);

    stepUp.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    steppedPins = storedState.pinnedAlerts as Array<{
      targetPriceVnd: number;
    }>;
    assert.equal(steppedPins[0]!.targetPriceVnd, 29_200_000);
    assert.ok(priceEl.textContent.includes('29,200,000'));
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'true');
    assert.ok(hitSlot.innerHTML.includes('data-buy-or-wait-target-hit="true"'));
    assert.deepEqual(smartTargetMessages[smartTargetMessages.length - 1], {
      slug: 'iphone-16-pro-256gb',
      reached: true,
    });

    // -5% stepper lowers target back below live price -> HIT clears deterministically
    stepDown.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    steppedPins = storedState.pinnedAlerts as Array<{
      targetPriceVnd: number;
    }>;
    assert.equal(steppedPins[0]!.targetPriceVnd, 27_700_000);
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'true');
    assert.equal(hitSlot.innerHTML.includes('bow-target-hit-pill'), false);
    assert.deepEqual(smartTargetMessages[smartTargetMessages.length - 1], {
      slug: 'iphone-16-pro-256gb',
      reached: false,
    });

    // Clicking the pin button after stepping unpins cleanly instead of resetting to 26.5M
    existingPinBtn!.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    assert.equal((storedState.pinnedAlerts as unknown[]).length, 0);
    assert.equal(existingPinBtn!.getAttribute('aria-pressed'), 'false');

    // Delayed reached:true followed immediately by reached:false MUST still emit reached:false
    stepUp.click();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
    const delayedGate = { resolve: () => {} };
    delayNextSmartTargetHit = delayedGate;
    const msgsBeforeRace = smartTargetMessages.length;
    stepUp.click(); // reaches 29.2M >= 28.99M -> sends delayed reached:true
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
    stepDown.click(); // drops below 28.99M before delayed reply -> MUST still send reached:false
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
    delayedGate.resolve();
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    const raceMsgs = smartTargetMessages.slice(msgsBeforeRace);
    assert.deepEqual(raceMsgs, [
      { slug: 'iphone-16-pro-256gb', reached: true },
      { slug: 'iphone-16-pro-256gb', reached: false },
    ]);
  } finally {
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevChrome === undefined) delete g.chrome;
    else g.chrome = prevChrome;
    if (prevFetch === undefined) delete g.fetch;
    else g.fetch = prevFetch;
  }
}

async function testServiceWorkerSmartTargetBadge(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevSetTimeout = g.setTimeout;

  type MessageHandler = (
    message: Record<string, unknown>,
    sender: Record<string, unknown>,
    sendResponse: (resp: unknown) => void
  ) => boolean | void;

  const badgeTextByTab = new Map<number, string>();
  const badgeColorByTab = new Map<number, string>();
  const titleByTab = new Map<number, string>();
  const closedTabs = new Set<number>();
  const localStore: Record<string, unknown> = {
    pinnedAlerts: [
      {
        slug: 'iphone-16-pro-256gb',
        targetPriceVnd: 28_000_000,
      },
    ],
  };
  const sessionStore: Record<string, unknown> = {
    tab_7: {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
        price: 29_990_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    },
    lookup_tab_7: {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 28_990_000 },
      priceAssessment: {
        verdict: 'inflated_fake_sale',
        observedPrice: 29_990_000,
      },
    },
    tab_9: {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/galaxy-s25-i.3.4',
        price: 30_000_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    },
    lookup_tab_9: {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'galaxy-s25-ultra', min_price: 30_000_000 },
      priceAssessment: { verdict: 'above_market', observedPrice: 30_000_000 },
    },
  };
  const tabUrlById = new Map<number, string>([
    [5, 'https://shopee.vn/iphone-16-pro-i.1.2'],
    [7, 'https://shopee.vn/iphone-16-pro-i.1.2'],
    [9, 'https://shopee.vn/galaxy-s25-i.3.4'],
    [11, 'https://shopee.vn/iphone-16-pro-i.1.2'],
  ]);
  let activeTabId = 7;
  let onMessageListener: MessageHandler | null = null;
  let onStorageChangedListener:
    | ((
        changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
        areaName: string
      ) => void)
    | null = null;
  let onTabRemovedListener: ((tabId: number) => void) | null = null;
  const runtimeId = 'rate-ext-test-id';

  const sendMsg = (
    message: Record<string, unknown>,
    sender: Record<string, unknown>
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      assert.ok(onMessageListener);
      const handled = onMessageListener!(message, sender, (resp) => {
        resolve((resp ?? {}) as Record<string, unknown>);
      });
      if (!handled) {
        // Sync reply already invoked; fallback timer safety
        (prevSetTimeout as typeof setTimeout)(() => resolve({}), 10);
      }
    });

  try {
    badgeTextByTab.set(7, '!');
    badgeColorByTab.set(7, '#d83030');
    badgeTextByTab.set(9, '!');
    badgeColorByTab.set(9, '#f59e0b');

    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        id: runtimeId,
        getManifest: () => ({ version: '2.1.2' }),
        getURL: (p: string) => `chrome-extension://${runtimeId}/${p}`,
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (fn: MessageHandler) => {
            onMessageListener = fn;
          },
        },
      },
      tabs: {
        query: async () => [{ id: activeTabId, url: 'https://shopee.vn/item' }],
        get: async (id: number) => {
          if (closedTabs.has(id)) {
            throw new Error(`No tab with id: ${id}`);
          }
          return { id, url: tabUrlById.get(id) ?? '' };
        },
        create: async () => ({ id: 99 }),
        onRemoved: {
          addListener: (fn: (tabId: number) => void) => {
            onTabRemovedListener = fn;
          },
        },
      },
      storage: {
        local: {
          get: async (keys?: string | string[]) => {
            if (typeof keys === 'string') {
              return { [keys]: localStore[keys] };
            }
            return { ...localStore };
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
          remove: async () => {},
        },
        onChanged: {
          addListener: (
            fn: (
              changes: Record<
                string,
                { oldValue?: unknown; newValue?: unknown }
              >,
              areaName: string
            ) => void
          ) => {
            onStorageChangedListener = fn;
          },
        },
        session: {
          get: async (keys?: string | string[]) => {
            if (typeof keys === 'string') {
              return { [keys]: sessionStore[keys] };
            }
            return { ...sessionStore };
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(sessionStore, items);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete sessionStore[k];
            }
          },
        },
      },
      sidePanel: {
        setPanelBehavior: async () => {},
        open: async () => {},
      },
      action: {
        setBadgeText: async ({
          text,
          tabId,
        }: {
          text: string;
          tabId?: number;
        }) => {
          if (typeof tabId === 'number') {
            if (closedTabs.has(tabId)) {
              throw new Error(`No tab with id: ${tabId}`);
            }
            badgeTextByTab.set(tabId, text);
          }
        },
        setBadgeBackgroundColor: async ({
          color,
          tabId,
        }: {
          color: string;
          tabId?: number;
        }) => {
          if (typeof tabId === 'number') badgeColorByTab.set(tabId, color);
        },
        setTitle: async ({
          title,
          tabId,
        }: {
          title: string;
          tabId?: number;
        }) => {
          if (typeof tabId === 'number') titleByTab.set(tabId, title);
        },
        onClicked: { addListener: () => {} },
      },
    };

    await import(
      new URL(
        '../background/service-worker.js?case=6060_hit_badge',
        import.meta.url
      ).href
    );
    assert.ok(onMessageListener, 'service worker must register onMessage');

    const trustedSender = {
      id: runtimeId,
      url: `chrome-extension://${runtimeId}/sidepanel/sidepanel.html`,
    };

    // Untrusted sender rejected
    const badSenderResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      { id: 'evil-ext', url: 'https://shopee.vn/item' }
    );
    assert.equal(badSenderResp.ok, false);
    assert.equal(badgeTextByTab.get(7), '!');

    // Non-boolean reached rejected
    const badReachedResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: 'true',
      },
      trustedSender
    );
    assert.equal(badReachedResp.ok, false);
    assert.equal(badgeTextByTab.get(7), '!');

    // Unsafe slug rejected
    const badSlugResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: '../etc/passwd',
        reached: true,
      },
      trustedSender
    );
    assert.equal(badSlugResp.ok, false);
    assert.equal(badgeTextByTab.get(7), '!');

    // Only non-matching tab exists (no tab matches iphone-16-pro-256gb yet) -> MUST NOT clobber tab 9
    activeTabId = 9;
    const savedTab7Lookup = sessionStore.lookup_tab_7;
    delete sessionStore.lookup_tab_7;
    const mismatchResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(mismatchResp.ok, true);
    assert.equal(mismatchResp.applied, false);
    assert.equal(badgeTextByTab.get(9), '!');
    assert.equal(badgeColorByTab.get(9), '#f59e0b');
    sessionStore.lookup_tab_7 = savedTab7Lookup;

    // Valid reached === true sets HIT badge + accessible title on matching tab (even when another tab is active)
    activeTabId = 9;
    const hitResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(hitResp.ok, true);
    assert.equal(hitResp.applied, true);
    assert.equal(badgeTextByTab.get(7), 'HIT');
    assert.equal(badgeColorByTab.get(7), '#2dba69');
    assert.ok(titleByTab.get(7)?.includes('Rate:'));
    // Tab 9 must remain untouched
    assert.equal(badgeTextByTab.get(9), '!');
    assert.equal(badgeColorByTab.get(9), '#f59e0b');

    // Content-script sender with sender.tab is rejected
    const tabSenderResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      { ...trustedSender, tab: { id: 7 } }
    );
    assert.equal(tabSenderResp.ok, false);
    assert.equal(badgeTextByTab.get(7), 'HIT');

    // Clearing a non-matching slug on tab 7 must NOT clobber HIT badge on tab 7
    activeTabId = 7;
    const wrongClearResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'galaxy-s25-ultra',
        reached: false,
      },
      trustedSender
    );
    assert.equal(wrongClearResp.ok, true);
    assert.equal(wrongClearResp.applied, false);
    assert.equal(badgeTextByTab.get(7), 'HIT');

    // Simulate MV3 worker restart (fresh module instance): persisted session hit map survives
    await import(
      new URL(
        '../background/service-worker.js?case=6060_hit_badge_restart',
        import.meta.url
      ).href
    );

    // Clearing while tab 9 is active still restores tab 7's original price-risk badge and localized action title
    activeTabId = 9;
    const clearResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      },
      trustedSender
    );
    assert.equal(clearResp.ok, true);
    assert.equal(clearResp.applied, true);
    assert.equal(badgeTextByTab.get(7), t('badgeFakeSale'));
    assert.equal(badgeColorByTab.get(7), '#d83030');
    assert.equal(titleByTab.get(7), t('actionTitle'));
    assert.equal(badgeTextByTab.get(9), '!');
    assert.equal(badgeColorByTab.get(9), '#f59e0b');

    // Clearing again when no tab holds HIT returns applied:false and never clobbers tab 9
    activeTabId = 9;
    const clearOtherResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      },
      trustedSender
    );
    assert.equal(clearOtherResp.ok, true);
    assert.equal(clearOtherResp.applied, false);
    assert.equal(badgeTextByTab.get(9), '!');
    assert.equal(badgeColorByTab.get(9), '#f59e0b');

    // One closed tab must NOT abort badge set or clear for live matching tabs
    sessionStore.tab_5 = {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
        price: 29_990_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    };
    sessionStore.lookup_tab_5 = {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 28_990_000 },
      priceAssessment: {
        verdict: 'inflated_fake_sale',
        observedPrice: 29_990_000,
      },
    };
    sessionStore.tab_11 = {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
        price: 29_990_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    };
    sessionStore.lookup_tab_11 = {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 28_990_000 },
      priceAssessment: {
        verdict: 'inflated_fake_sale',
        observedPrice: 29_990_000,
      },
    };
    closedTabs.add(5);
    const multiSetResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(multiSetResp.ok, true);
    assert.equal(multiSetResp.applied, true);
    assert.equal(badgeTextByTab.get(7), 'HIT');
    assert.equal(badgeTextByTab.get(11), 'HIT');
    assert.equal(badgeTextByTab.has(5), false);

    // Clear with closed tab 5 still in hit map (simulate crash before cleanup)
    closedTabs.add(7);
    const multiClearResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      },
      trustedSender
    );
    assert.equal(multiClearResp.ok, true);
    assert.equal(multiClearResp.applied, true);
    assert.equal(badgeTextByTab.get(11), t('badgeFakeSale'));
    assert.equal(titleByTab.get(11), t('actionTitle'));
    // Closed tab 7 was pruned automatically during clear
    assert.equal('lookup_tab_7' in sessionStore, false);
    closedTabs.delete(7);
    closedTabs.delete(5);
    delete sessionStore.lookup_tab_5;
    delete sessionStore.tab_5;
    // Re-open tab 7 for the remaining checks
    sessionStore.tab_7 = {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
        price: 29_990_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    };
    sessionStore.lookup_tab_7 = {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 28_990_000 },
      priceAssessment: {
        verdict: 'inflated_fake_sale',
        observedPrice: 29_990_000,
      },
    };

    // tabs.onRemoved removes lookup_tab_<id> and persisted hit entry
    const tabRemovedFn = onTabRemovedListener as
      ((tabId: number) => void) | null;
    assert.ok(tabRemovedFn);
    tabRemovedFn!(11);
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 30));
    assert.equal('lookup_tab_11' in sessionStore, false);

    // Removing the pin via storage.onChanged clears HIT badge across tabs even without sidepanel
    await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(badgeTextByTab.get(7), 'HIT');
    const storageChangedFn = onStorageChangedListener as
      | ((
          changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          areaName: string
        ) => void)
      | null;
    assert.ok(storageChangedFn);
    localStore.pinnedAlerts = [];
    storageChangedFn!({ pinnedAlerts: { newValue: [] } }, 'local');
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    assert.equal(badgeTextByTab.get(7), t('badgeFakeSale'));
    assert.equal(titleByTab.get(7), t('actionTitle'));

    // Live-price parity: min_price 28.99M < target 29.2M while observedPrice is 29.99M MUST keep HIT
    // across both storage.onChanged (including stale out-of-order events) and reload (updateActionBadge).
    localStore.pinnedAlerts = [
      { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_200_000 },
    ];
    await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(badgeTextByTab.get(7), 'HIT');
    // Stale older onChanged event with 27.8M must NOT clear HIT when latest localStore has 29.2M
    storageChangedFn!(
      {
        pinnedAlerts: {
          newValue: [
            { slug: 'iphone-16-pro-256gb', targetPriceVnd: 27_800_000 },
          ],
        },
      },
      'local'
    );
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    assert.equal(badgeTextByTab.get(7), 'HIT');

    // Reload with min_price 28.99M and observedPrice 29.99M keeps HIT + title
    const prevFetch = (globalThis as Record<string, unknown>).fetch;
    try {
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 28_990_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 29_990_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      activeTabId = 7;
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(7), 'HIT');
      assert.equal(badgeColorByTab.get(7), '#2dba69');
      assert.ok(titleByTab.get(7)?.includes('Rate:'));

      // Cheaper buyable offer in allOffers keeps HIT even when min_price & observedPrice exceed target
      localStore.pinnedAlerts = [
        { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_000_000 },
      ];
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 29_990_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 30_500_000,
              },
              allOffers: [
                {
                  price_current: 28_500_000,
                  currency: 'VND',
                  is_in_stock: true,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(7), 'HIT');

      // Raising live price above target clears HIT on reload (updateActionBadge)
      localStore.pinnedAlerts = [
        { slug: 'iphone-16-pro-256gb', targetPriceVnd: 28_000_000 },
      ];
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 31_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 31_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(7), t('badgeFakeSale'));
      assert.equal(badgeColorByTab.get(7), '#d83030');
      assert.equal(titleByTab.get(7), t('actionTitle'));
    } finally {
      if (prevFetch === undefined) {
        delete (globalThis as Record<string, unknown>).fetch;
      } else {
        (globalThis as Record<string, unknown>).fetch = prevFetch;
      }
    }

    // Tab that navigated away to an unrelated site must NOT receive HIT badge; stale lookup is dropped
    sessionStore.tab_12 = {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
        price: 27_000_000,
      },
      updatedAt: Date.now(),
      source: 'page',
    };
    sessionStore.lookup_tab_12 = {
      matchStatus: 'exact_listing',
      masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 27_000_000 },
      priceAssessment: {
        verdict: 'genuine_deal',
        observedPrice: 27_000_000,
      },
    };
    tabUrlById.set(12, 'https://example.com/');
    const navResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      },
      trustedSender
    );
    assert.equal(navResp.ok, true);
    assert.equal(badgeTextByTab.has(12), false);
    assert.equal('lookup_tab_12' in sessionStore, false);

    // First detection of a pinned product already below target (no prior hit entry) sets HIT;
    // a failed lookup clears HIT; next successful detection restores HIT automatically.
    const prevFetch2 = (globalThis as Record<string, unknown>).fetch;
    try {
      localStore.pinnedAlerts = [
        { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_500_000 },
      ];
      sessionStore.smart_target_hit_by_tab = {};
      badgeTextByTab.delete(13);
      badgeColorByTab.delete(13);
      titleByTab.delete(13);
      tabUrlById.set(13, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore.tab_13 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          externalItemId: '2',
          externalShopId: '1',
          title: 'iPhone 16 Pro 256GB',
          selectedVariant: null,
          price: 29_990_000,
          originalPrice: null,
          ratingStar: 4.9,
          ratingCount: 100,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 28_990_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 29_990_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      activeTabId = 13;
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(13), 'HIT');
      assert.equal(badgeColorByTab.get(13), '#2dba69');
      assert.ok(titleByTab.get(13)?.includes('Rate:'));

      // Failed lookup clears HIT
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response('server error', { status: 500 });
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(13), '');
      assert.equal(titleByTab.get(13), t('actionTitle'));

      // Next successful lookup restores HIT automatically
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 28_990_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 29_990_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(13), 'HIT');
      assert.equal(badgeColorByTab.get(13), '#2dba69');

      // Navigating tab 13 to an unrelated page skips HIT/lookup writes on sidepanel reload
      badgeTextByTab.delete(13);
      badgeColorByTab.delete(13);
      delete sessionStore.lookup_tab_13;
      tabUrlById.set(13, 'https://example.com/');
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.has(13), false);
      assert.equal('lookup_tab_13' in sessionStore, false);
    } finally {
      if (prevFetch2 === undefined) {
        delete (globalThis as Record<string, unknown>).fetch;
      } else {
        (globalThis as Record<string, unknown>).fetch = prevFetch2;
      }
    }

    // Navigating away after HIT must NOT paint the old product's risk badge when cleared
    // via reached:false OR via storage.onChanged pin removal.
    const setupNavigatedHitTab = async (tabId: number) => {
      tabUrlById.set(tabId, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore[`tab_${tabId}`] = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          price: 27_000_000,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore[`lookup_tab_${tabId}`] = {
        matchStatus: 'exact_listing',
        masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 27_000_000 },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      localStore.pinnedAlerts = [
        { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_000_000 },
      ];
      await sendMsg(
        {
          type: 'RATE_SMART_TARGET_STATUS',
          slug: 'iphone-16-pro-256gb',
          reached: true,
        },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(tabId), 'HIT');
      badgeTextByTab.delete(tabId);
      tabUrlById.set(tabId, 'https://example.com/');
    };

    await setupNavigatedHitTab(14);
    const navClearResp = await sendMsg(
      {
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      },
      trustedSender
    );
    assert.equal(navClearResp.ok, true);
    assert.equal(badgeTextByTab.has(14), false);
    assert.equal('lookup_tab_14' in sessionStore, false);

    await setupNavigatedHitTab(15);
    localStore.pinnedAlerts = [];
    storageChangedFn!({ pinnedAlerts: { newValue: [] } }, 'local');
    await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
    assert.equal(badgeTextByTab.has(15), false);
    assert.equal('lookup_tab_15' in sessionStore, false);

    // Unchosen variant (item set + selectedVariant null) MUST NEVER receive HIT via
    // RATE_SMART_TARGET_STATUS, storage.onChanged, or RATE_SIDEPANEL_FETCH_FULL.
    const prevFetch3 = (globalThis as Record<string, unknown>).fetch;
    try {
      tabUrlById.set(16, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore.tab_16 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          price: 27_000_000,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore.lookup_tab_16 = {
        matchStatus: 'exact_listing',
        item: { id: 'item-1', name: 'iPhone 16 Pro' },
        selectedVariant: null,
        masterProduct: { slug: 'iphone-16-pro-256gb', min_price: 27_000_000 },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      localStore.pinnedAlerts = [
        { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_000_000 },
      ];
      delete sessionStore.lookup_tab_7;
      delete sessionStore.tab_7;
      badgeTextByTab.delete(16);
      const ambigStatusResp = await sendMsg(
        {
          type: 'RATE_SMART_TARGET_STATUS',
          slug: 'iphone-16-pro-256gb',
          reached: true,
        },
        trustedSender
      );
      assert.equal(ambigStatusResp.ok, true);
      assert.equal(ambigStatusResp.applied, false);
      assert.equal(badgeTextByTab.has(16), false);

      storageChangedFn!(
        {
          pinnedAlerts: {
            newValue: [
              { slug: 'iphone-16-pro-256gb', targetPriceVnd: 29_000_000 },
            ],
          },
        },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.has(16), false);

      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              item: { id: 'item-1', name: 'iPhone 16 Pro' },
              selectedVariant: null,
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 27_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 27_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      activeTabId = 16;
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(16), t('badgeFakeSale'));
      assert.equal(titleByTab.get(16), t('actionTitle'));
    } finally {
      if (prevFetch3 === undefined) {
        delete (globalThis as Record<string, unknown>).fetch;
      } else {
        (globalThis as Record<string, unknown>).fetch = prevFetch3;
      }
    }

    // DOS/Rate#6079 (Fix 1): reconcile HIT badges against refreshed
    // pinnedAlerts.currentPriceVnd and explicit unavailability.
    const pinCreatedAt = '2026-12-01T00:00:00.000Z';
    const prevFetch4 = (globalThis as Record<string, unknown>).fetch;
    try {
      tabUrlById.set(17, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore.tab_17 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          externalItemId: '2',
          externalShopId: '1',
          title: 'iPhone 16 Pro 256GB',
          selectedVariant: null,
          price: 27_000_000,
          originalPrice: null,
          ratingStar: 4.9,
          ratingCount: 100,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore.lookup_tab_17 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 27_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      localStore.pinnedAlerts = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 27_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      await sendMsg(
        {
          type: 'RATE_SMART_TARGET_STATUS',
          slug: 'iphone-16-pro-256gb',
          reached: true,
        },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(17), 'HIT');

      // 1a. Refreshed currentPriceVnd above target clears stale HIT even though
      // lookup_tab_17 still holds the older 27M snapshot.
      const prevPin1a = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 27_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      const nextPin1a = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 31_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = nextPin1a;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: prevPin1a, newValue: nextPin1a } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), t('badgeFakeSale'));
      assert.equal(badgeColorByTab.get(17), '#d83030');
      assert.equal(titleByTab.get(17), t('actionTitle'));

      // 1b. Refreshed currentPriceVnd dropping below target paints HIT even
      // though lookup_tab_17 holds a stale 31M snapshot.
      sessionStore.lookup_tab_17 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 31_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 31_000_000,
        },
      };
      const nextPin1b = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 27_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = nextPin1b;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: nextPin1a, newValue: nextPin1b } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), 'HIT');
      assert.equal(badgeColorByTab.get(17), '#2dba69');

      // 1c. Explicit unavailability (applyLivePricesToPinnedAlerts stripping
      // currentPriceVnd) clears HIT and stays cleared on unrelated pin writes.
      sessionStore.lookup_tab_17 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 27_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      const nextPin1c = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = nextPin1c;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: nextPin1b, newValue: nextPin1c } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), t('badgeFakeSale'));
      assert.equal(titleByTab.get(17), t('actionTitle'));

      const unrelatedPinAdded = [
        ...nextPin1c,
        {
          slug: 'galaxy-s25-ultra',
          targetPriceVnd: 25_000_000,
          currentPriceVnd: 26_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = unrelatedPinAdded;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: nextPin1c, newValue: unrelatedPinAdded } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), t('badgeFakeSale'));

      // 1d. Fresh lookup via updateActionBadge supersedes stale pinned 31M,
      // survives an unrelated pin change, then clears when pinned price jumps to 32M.
      const pin31m = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 31_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = pin31m;
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 27_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 27_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      activeTabId = 17;
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      assert.equal(badgeTextByTab.get(17), 'HIT');

      const pin31mPlusOther = [
        ...pin31m,
        {
          slug: 'galaxy-s25-ultra',
          targetPriceVnd: 25_000_000,
          currentPriceVnd: 26_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = pin31mPlusOther;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: pin31m, newValue: pin31mPlusOther } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), 'HIT');

      const pin32m = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 32_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = pin32m;
      storageChangedFn!(
        { pinnedAlerts: { oldValue: pin31mPlusOther, newValue: pin32m } },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(17), t('badgeFakeSale'));

      // DOS/Rate#6079 (Fix 2): RATE_PRODUCT_DETECTED checks live tab URL
      // before painting HIT or persisting lookup state.
      localStore.pinnedAlerts = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 29_000_000,
          currentPriceVnd: 27_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      tabUrlById.set(20, 'https://shopee.vn/iphone-16-pro-i.1.2');
      badgeTextByTab.delete(20);
      const detectFetchGate = { resolve: () => {} };
      (globalThis as Record<string, unknown>).fetch = async () => {
        await new Promise<void>((resolve) => {
          detectFetchGate.resolve = resolve;
        });
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 27_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 27_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };
      const detectPromise = sendMsg(
        {
          type: 'RATE_PRODUCT_DETECTED',
          signal: {
            platform: 'shopee',
            canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
            externalItemId: '2',
            externalShopId: '1',
            title: 'iPhone 16 Pro 256GB',
            selectedVariant: null,
            price: 27_000_000,
            originalPrice: null,
            ratingStar: 4.9,
            ratingCount: 100,
          },
        },
        {
          id: runtimeId,
          frameId: 0,
          url: 'https://shopee.vn/iphone-16-pro-i.1.2',
          origin: 'https://shopee.vn',
          tab: {
            id: 20,
            active: false,
            url: 'https://shopee.vn/iphone-16-pro-i.1.2',
          },
        }
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
      // Navigate away while pill lookup is in flight.
      tabUrlById.set(20, 'https://example.com/');
      detectFetchGate.resolve();
      const detectNavResp = await detectPromise;
      assert.equal(detectNavResp.stale, true);
      assert.equal(badgeTextByTab.has(20), false);
      assert.equal('lookup_tab_20' in sessionStore, false);
      assert.equal('tab_20' in sessionStore, false);

      // Normal RATE_PRODUCT_DETECTED on live product URL still paints HIT.
      tabUrlById.set(20, 'https://shopee.vn/iphone-16-pro-i.1.2');
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 27_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 27_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const detectLiveResp = await sendMsg(
        {
          type: 'RATE_PRODUCT_DETECTED',
          signal: {
            platform: 'shopee',
            canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
            externalItemId: '2',
            externalShopId: '1',
            title: 'iPhone 16 Pro 256GB',
            selectedVariant: null,
            price: 27_000_000,
            originalPrice: null,
            ratingStar: 4.9,
            ratingCount: 100,
          },
        },
        {
          id: runtimeId,
          frameId: 0,
          url: 'https://shopee.vn/iphone-16-pro-i.1.2',
          origin: 'https://shopee.vn',
          tab: {
            id: 20,
            active: false,
            url: 'https://shopee.vn/iphone-16-pro-i.1.2',
          },
        }
      );
      assert.equal(detectLiveResp.ok, true);
      assert.equal(badgeTextByTab.get(20), 'HIT');
      assert.equal('lookup_tab_20' in sessionStore, true);

      // DOS/Rate#6079 (Fix 3): removeStaleTabStateIfUnchanged must NOT delete
      // a newer tab detection written during async awaits.
      const chromeTabs = (
        g.chrome as { tabs: { get: (id: number) => Promise<unknown> } }
      ).tabs;
      const origTabsGet = chromeTabs.get;
      const tab21CheckGate = { resolve: () => {} };
      let pausedOnce = false;
      tabUrlById.set(21, 'https://example.com/');
      sessionStore.tab_21 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          price: 27_000_000,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore.lookup_tab_21 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 27_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      chromeTabs.get = async (id: number) => {
        if (id === 21 && !pausedOnce) {
          pausedOnce = true;
          await new Promise<void>((resolve) => {
            tab21CheckGate.resolve = resolve;
          });
        }
        return origTabsGet(id);
      };
      try {
        const staleCleanupPromise = sendMsg(
          {
            type: 'RATE_SMART_TARGET_STATUS',
            slug: 'iphone-16-pro-256gb',
            reached: true,
          },
          trustedSender
        );
        await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
        // Concurrent newer detection arrives on tab 21 while stale check awaits.
        tabUrlById.set(21, 'https://shopee.vn/galaxy-s25-i.3.4');
        (globalThis as Record<string, unknown>).fetch = async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matchStatus: 'exact_listing',
                masterProduct: {
                  id: '22222222-2222-4222-8222-222222222222',
                  slug: 'galaxy-s25-ultra',
                  min_price: 30_000_000,
                },
                priceAssessment: {
                  verdict: 'above_market',
                  observedPrice: 30_000_000,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        const newerDetectPromise = sendMsg(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/galaxy-s25-i.3.4',
              externalItemId: '4',
              externalShopId: '3',
              title: 'Galaxy S25 Ultra',
              selectedVariant: null,
              price: 30_000_000,
              originalPrice: null,
              ratingStar: 4.8,
              ratingCount: 50,
            },
          },
          {
            id: runtimeId,
            frameId: 0,
            url: 'https://shopee.vn/galaxy-s25-i.3.4',
            origin: 'https://shopee.vn',
            tab: {
              id: 21,
              active: false,
              url: 'https://shopee.vn/galaxy-s25-i.3.4',
            },
          }
        );
        await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
        tab21CheckGate.resolve();
        await Promise.all([staleCleanupPromise, newerDetectPromise]);
        const tab21After = sessionStore.tab_21 as
          { signal?: { canonicalUrl?: string } } | undefined;
        assert.equal(
          tab21After?.signal?.canonicalUrl,
          'https://shopee.vn/galaxy-s25-i.3.4',
          'stale cleanup must not delete newer tab 21 detection'
        );
        const lookup21After = sessionStore.lookup_tab_21 as
          { masterProduct?: { slug?: string } } | undefined;
        assert.equal(lookup21After?.masterProduct?.slug, 'galaxy-s25-ultra');
      } finally {
        chromeTabs.get = origTabsGet;
      }

      // Multi-tab P2 regression: Tab 17 freshly observes 31M (matching
      // pinnedAlerts.currentPriceVnd = 31M) while Tab 18 holds stale 27M.
      // An unrelated pin write must still clear Tab 18's stale HIT badge.
      const multiPinBase = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 28_000_000,
          currentPriceVnd: 31_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = multiPinBase;
      tabUrlById.set(18, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore.tab_18 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          price: 27_000_000,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore.lookup_tab_18 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 27_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      badgeTextByTab.set(18, 'HIT');
      sessionStore.smart_target_hit_by_tab = {
        ...((sessionStore.smart_target_hit_by_tab as Record<string, string>) ??
          {}),
        '18': 'iphone-16-pro-256gb',
      };
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 31_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 31_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      activeTabId = 17;
      await sendMsg(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        trustedSender
      );
      const multiPinPlusOther = [
        ...multiPinBase,
        {
          slug: 'galaxy-s25-ultra',
          targetPriceVnd: 25_000_000,
          currentPriceVnd: 26_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      localStore.pinnedAlerts = multiPinPlusOther;
      storageChangedFn!(
        {
          pinnedAlerts: {
            oldValue: multiPinBase,
            newValue: multiPinPlusOther,
          },
        },
        'local'
      );
      await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 40));
      assert.equal(badgeTextByTab.get(18), t('badgeFakeSale'));
      assert.equal(titleByTab.get(18), t('actionTitle'));

      // P1 regression: navigation occurring BETWEEN RATE_PRODUCT_DETECTED's
      // URL check and updateActionBadge's URL check clears existing HIT badge,
      // skips persisting lookup_tab_22, and returns stale:true.
      localStore.pinnedAlerts = [
        {
          slug: 'iphone-16-pro-256gb',
          targetPriceVnd: 29_000_000,
          currentPriceVnd: 27_000_000,
          pinnedAt: pinCreatedAt,
        },
      ];
      tabUrlById.set(22, 'https://shopee.vn/iphone-16-pro-i.1.2');
      badgeTextByTab.set(22, 'HIT');
      titleByTab.set(22, 'Rate: Target price reached');
      sessionStore.smart_target_hit_by_tab = {
        ...((sessionStore.smart_target_hit_by_tab as Record<string, string>) ??
          {}),
        '22': 'iphone-16-pro-256gb',
      };
      (globalThis as Record<string, unknown>).fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'iphone-16-pro-256gb',
                min_price: 27_000_000,
              },
              priceAssessment: {
                verdict: 'inflated_fake_sale',
                observedPrice: 27_000_000,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      let tab22GetCount = 0;
      chromeTabs.get = async (id: number) => {
        if (id === 22) {
          tab22GetCount += 1;
          if (tab22GetCount === 1) {
            // First check (in RATE_PRODUCT_DETECTED) sees product URL;
            // flip tab URL before updateActionBadge runs its second check.
            const urlNow = tabUrlById.get(22) ?? '';
            tabUrlById.set(22, 'https://example.com/');
            return { id, url: urlNow };
          }
        }
        return origTabsGet(id);
      };
      try {
        const navBetweenResp = await sendMsg(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
              externalItemId: '2',
              externalShopId: '1',
              title: 'iPhone 16 Pro 256GB',
              selectedVariant: null,
              price: 27_000_000,
              originalPrice: null,
              ratingStar: 4.9,
              ratingCount: 100,
            },
          },
          {
            id: runtimeId,
            frameId: 0,
            url: 'https://shopee.vn/iphone-16-pro-i.1.2',
            origin: 'https://shopee.vn',
            tab: {
              id: 22,
              active: false,
              url: 'https://shopee.vn/iphone-16-pro-i.1.2',
            },
          }
        );
        assert.equal(navBetweenResp.stale, true);
        assert.equal(badgeTextByTab.get(22), '');
        assert.equal(titleByTab.get(22), t('actionTitle'));
        assert.equal('lookup_tab_22' in sessionStore, false);
        assert.equal('tab_22' in sessionStore, false);
      } finally {
        chromeTabs.get = origTabsGet;
      }

      // Race regression: restoreTabBadgeAfterHit during reached:false clearing
      // must not overwrite a newer detection on tab 23.
      tabUrlById.set(23, 'https://shopee.vn/iphone-16-pro-i.1.2');
      sessionStore.tab_23 = {
        signal: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
          price: 27_000_000,
        },
        updatedAt: Date.now(),
        source: 'page',
      };
      sessionStore.lookup_tab_23 = {
        matchStatus: 'exact_listing',
        masterProduct: {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'iphone-16-pro-256gb',
          min_price: 27_000_000,
        },
        priceAssessment: {
          verdict: 'inflated_fake_sale',
          observedPrice: 27_000_000,
        },
      };
      badgeTextByTab.set(23, 'HIT');
      sessionStore.smart_target_hit_by_tab = {
        ...((sessionStore.smart_target_hit_by_tab as Record<string, string>) ??
          {}),
        '23': 'iphone-16-pro-256gb',
      };
      const tab23CheckGate = { resolve: () => {} };
      let tab23Paused = false;
      chromeTabs.get = async (id: number) => {
        if (id === 23 && !tab23Paused) {
          tab23Paused = true;
          await new Promise<void>((resolve) => {
            tab23CheckGate.resolve = resolve;
          });
        }
        return origTabsGet(id);
      };
      try {
        const clear23Promise = sendMsg(
          {
            type: 'RATE_SMART_TARGET_STATUS',
            slug: 'iphone-16-pro-256gb',
            reached: false,
          },
          trustedSender
        );
        await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
        tabUrlById.set(23, 'https://shopee.vn/galaxy-s25-i.3.4');
        (globalThis as Record<string, unknown>).fetch = async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matchStatus: 'exact_listing',
                masterProduct: {
                  id: '22222222-2222-4222-8222-222222222222',
                  slug: 'galaxy-s25-ultra',
                  min_price: 30_000_000,
                },
                priceAssessment: {
                  verdict: 'above_market',
                  observedPrice: 30_000_000,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        const newDetect23Promise = sendMsg(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/galaxy-s25-i.3.4',
              externalItemId: '4',
              externalShopId: '3',
              title: 'Galaxy S25 Ultra',
              selectedVariant: null,
              price: 30_000_000,
              originalPrice: null,
              ratingStar: 4.8,
              ratingCount: 50,
            },
          },
          {
            id: runtimeId,
            frameId: 0,
            url: 'https://shopee.vn/galaxy-s25-i.3.4',
            origin: 'https://shopee.vn',
            tab: {
              id: 23,
              active: false,
              url: 'https://shopee.vn/galaxy-s25-i.3.4',
            },
          }
        );
        await new Promise((r) => (prevSetTimeout as typeof setTimeout)(r, 20));
        tab23CheckGate.resolve();
        const [clear23Resp] = await Promise.all([
          clear23Promise,
          newDetect23Promise,
        ]);
        assert.equal(clear23Resp.applied, false);
        const tab23After = sessionStore.tab_23 as
          { signal?: { canonicalUrl?: string } } | undefined;
        assert.equal(
          tab23After?.signal?.canonicalUrl,
          'https://shopee.vn/galaxy-s25-i.3.4'
        );
        const lookup23After = sessionStore.lookup_tab_23 as
          { masterProduct?: { slug?: string } } | undefined;
        assert.equal(lookup23After?.masterProduct?.slug, 'galaxy-s25-ultra');
      } finally {
        chromeTabs.get = origTabsGet;
      }
    } finally {
      if (prevFetch4 === undefined) {
        delete (globalThis as Record<string, unknown>).fetch;
      } else {
        (globalThis as Record<string, unknown>).fetch = prevFetch4;
      }
    }
  } finally {
    if (prevChrome === undefined) delete g.chrome;
    else g.chrome = prevChrome;
  }
}

async function main(): Promise<void> {
  testEligibilityAndSlugSanitization();
  testParseBuyOrWaitPayload();
  await testFetchBuyOrWaitAdvice();
  testRenderBuyOrWaitCardHtml();
  testSourceAndHtmlContracts();
  await testSidepanelIntegrationPinToggle();
  await testServiceWorkerSmartTargetBadge();
  process.stdout.write('All buy-or-wait-view tests passed (7 groups).\n');
}

main().catch((err: unknown) => {
  const detail =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`${detail}\n`);
  process.exit(1);
});
