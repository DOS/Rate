import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import appDynamic from 'next/dist/shared/lib/app-dynamic';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type UrlInspectionResult,
} from '@/lib/rate-domain';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const workspacePath = join(
  webSrcDir,
  'components',
  'inspect',
  'DeepInspectWorkspace.tsx'
);
const facadePath = join(
  webSrcDir,
  'components',
  'inspect',
  'DeepInspectSsrFacade.tsx'
);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-cwv-4505',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function stubCssExtension(): () => void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  const hadCss = Boolean(extMap?.['.css']);
  if (extMap && !hadCss) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  return () => {
    if (extMap && !hadCss) {
      delete extMap['.css'];
    }
  };
}

function buildInspectionFixture(options?: {
  readonly includeMerchant?: boolean;
}): UrlInspectionResult {
  const includeMerchant = options?.includeMerchant ?? true;
  const offer: MerchantOffer = {
    id: 'offer-4505-1',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB VN/A',
    price_current: 29_990_000,
    price_original: 34_990_000,
    stock: 10,
    rating_star: 4.8,
    rating_count: 88,
    url: 'https://shopee.vn/item-i.4505.1',
    availability: 'in_stock',
    merchant: {
      id: 'merchant-4505',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 150_000,
      location: 'VN',
      risk_score: 8,
      dosafe_risk_score: 8,
      review_risk_score: 10,
      review_risk_breakdown: {
        total_reviews: 100,
        authentic_reviews: 88,
        suspicious_reviews: 8,
        fake_reviews: 4,
      },
    },
  } as unknown as MerchantOffer;

  return {
    query: 'https://shopee.vn/item-i.4505.1',
    matchedType: 'product_listing',
    parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/item-i.4505.1'),
    masterProduct: {
      id: 'prod-4505',
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max-256gb',
      entity_type: 'product',
      category: { slug: 'smartphones', name: 'Smartphones' },
      min_price: 29_990_000,
      max_price: 33_990_000,
      merchant_count: 2,
      total_reviews: 120,
      authentic_review_count: 105,
      rating_score: 4.8,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      expert_rating: 9.2,
      expert_criteria_scores: { overall: 9.2 },
      images: [],
      colors: [],
      specifications: {},
      key_specs: {
        chip: 'Apple A18 Pro',
        ram_gb: 8,
        storage_gb: 256,
        battery_mah: 4685,
      },
      status: 'published',
      metadata: { category_slug: 'smartphones' },
    },
    matchedOffer: offer,
    merchantProfile: includeMerchant
      ? {
          id: 'merchant-4505',
          name: 'Apple Flagship Store',
          platform: 'shopee',
          platform_shop_id: '450501',
          is_official: true,
          trust_score: 94,
          dosafe_risk_score: 8,
          dosafe_risk_known: true,
          review_risk_score: 10,
          review_risk_breakdown: {
            total_reviews: 100,
            authentic_reviews: 88,
            suspicious_reviews: 8,
            fake_reviews: 4,
          },
        }
      : null,
    allOffers: [offer],
    discountAnalysis: {
      product_id: 'offer-4505-1',
      merchant_name: 'Apple Flagship Store',
      platform: 'shopee',
      price_current: 29_990_000,
      price_original: 34_990_000,
      claimed_discount_pct: 14,
      real_discount_vs_median_pct: 10,
      historical_min_price: 29_500_000,
      historical_max_price: 34_990_000,
      historical_median_price: 33_200_000,
      observation_count: 12,
      verdict: 'genuine_deal',
      badge_label: 'Genuine discount',
      explanation: 'Below 30-day median',
    },
    radarSignal: EMPTY_RADAR_SIGNAL,
    reviewSummary: {
      total_analyzed: 100,
      authentic_pct: 88,
      suspicious_pct: 8,
      fake_pct: 4,
      ai_summary: 'Verified buyer feedback matches real delivery photos.',
    },
    priceHistory: null,
    suggestions: [],
    canonicalHrefs: {
      'prod-4505': '/smartphones/iphone-16-pro-max-256gb',
    },
  } as unknown as UrlInspectionResult;
}

function extractOpeningTagByTestId(html: string, testId: string): string {
  const escaped = testId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<[^>]*data-testid="${escaped}"[^>]*>`).exec(html);
  assert.ok(match, `Expected element with data-testid="${testId}" in HTML`);
  return match[0];
}

function findReactElementByTestId(
  node: unknown,
  testId: string
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElementByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (el.props?.['data-testid'] === testId) {
    return el;
  }
  return findReactElementByTestId(el.props?.children, testId);
}

async function renderStreamToString(element: React.ReactElement): Promise<{
  html: string;
  errors: unknown[];
}> {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(element, {
    onError(error: unknown) {
      errors.push(error);
    },
  });
  await stream.allReady;
  const html = await new Response(stream).text();
  return { html, errors };
}

describe('/inspect dynamic chunk splitting and below-the-fold content-visibility (DOS/Rate#4505)', () => {
  const workspaceSrc = readFileSync(workspacePath, 'utf8');
  const facadeSrc = readFileSync(facadePath, 'utf8');

  test('dynamic-imports CameraBarcodeScannerModal (ssr: false, cameraOpen-gated) and OriginCodeVerifierPanel (with skeleton and warm preload)', () => {
    assert.match(
      workspaceSrc,
      /import\s+dynamic\s+from\s+['"]next\/dynamic['"]/,
      'DeepInspectWorkspace.tsx must import dynamic from next/dynamic'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /^import\s+CameraBarcodeScannerModal\s+from\b/m,
      'DeepInspectWorkspace.tsx must not statically import CameraBarcodeScannerModal'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /^import\s+OriginCodeVerifierPanel\s+from\b/m,
      'DeepInspectWorkspace.tsx must not statically import OriginCodeVerifierPanel'
    );
    assert.match(
      workspaceSrc,
      /const\s+CameraBarcodeScannerModal\s*=\s*dynamic\(\s*\(\)\s*=>\s*import\(['"]@\/components\/inspect\/CameraBarcodeScannerModal['"]\),\s*\{\s*ssr:\s*false\s*\}\s*\)/s,
      'CameraBarcodeScannerModal must use next/dynamic(..., { ssr: false })'
    );
    assert.match(
      workspaceSrc,
      /const\s+OriginCodeVerifierPanel\s*=\s*dynamic\(\s*\(\)\s*=>\s*import\(['"]@\/components\/inspect\/OriginCodeVerifierPanel['"]\),\s*\{\s*loading:\s*\(\)\s*=>\s*<OriginCodeVerifierPanelSkeleton\s*\/>\s*\}\s*\)/s,
      'OriginCodeVerifierPanel must use next/dynamic with OriginCodeVerifierPanelSkeleton loading fallback'
    );
    assert.match(
      workspaceSrc,
      /\{cameraOpen\s*\?\s*\(\s*<CameraBarcodeScannerModal\b/s,
      'CameraBarcodeScannerModal must only mount when cameraOpen is true'
    );
    assert.match(
      workspaceSrc,
      /onMouseEnter=\{preloadOriginCodeVerifierPanel\}[\s\S]{0,120}onFocus=\{preloadOriginCodeVerifierPanel\}/,
      'Origin tab must warm-preload OriginCodeVerifierPanel on hover/focus'
    );
    assert.match(
      workspaceSrc,
      /data-testid="origin-verification-panel-skeleton"[\s\S]{0,120}min-h-\[420px\]/,
      'OriginCodeVerifierPanelSkeleton must reserve stable block height to prevent CLS'
    );
  });

  test('applies @media screen content-visibility: auto ONLY to below-the-fold cards in both SSR facade and hydrated workspace', async () => {
    const restoreCss = stubCssExtension();
    try {
      const [
        { default: DeepInspectWorkspace },
        { default: DeepInspectSsrFacade },
      ] = await Promise.all([
        import('../DeepInspectWorkspace'),
        import('../DeepInspectSsrFacade'),
      ]);

      const fullInspection = buildInspectionFixture({ includeMerchant: true });
      const noMerchantInspection = buildInspectionFixture({
        includeMerchant: false,
      });

      for (const [locale, rawMessages] of [
        ['vi', viMessages],
        ['en', enMessages],
      ] as const) {
        const messages = pickClientMessages(
          rawMessages as unknown as Record<string, unknown>,
          'inspect'
        );

        const renderPair = (inspection: UrlInspectionResult) => ({
          facadeHtml: renderToStaticMarkup(
            React.createElement(
              IntlProvider,
              { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
              React.createElement(DeepInspectSsrFacade, {
                initialQuery: inspection.query,
                initialInspection: inspection,
                locale,
              })
            )
          ),
          workspaceHtml: renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              React.createElement(
                IntlProvider,
                { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
                React.createElement(DeepInspectWorkspace, {
                  initialQuery: inspection.query,
                  initialInspection: inspection,
                  locale,
                })
              )
            )
          ),
        });

        const fullRendered = renderPair(fullInspection);
        for (const [surface, html] of Object.entries(fullRendered)) {
          // Default URL view must never render the camera scanner or origin verifier panel.
          assert.equal(
            html.includes('origin-camera-scanner-panel'),
            false,
            `${locale} ${surface}: default URL view must not mount CameraBarcodeScannerModal`
          );
          assert.equal(
            html.includes('origin-verification-panel'),
            false,
            `${locale} ${surface}: default URL view must not mount OriginCodeVerifierPanel`
          );

          // Above-the-fold hero and verdict card must never carry content-visibility: auto.
          const heroTag = /<div[^>]*rate-scoreboard-dark[^>]*>/.exec(html)?.[0];
          assert.ok(heroTag, `${locale} ${surface}: hero card must render`);
          assert.equal(
            heroTag.includes('content-visibility:auto'),
            false,
            `${locale} ${surface}: above-the-fold hero card must never apply content-visibility: auto`
          );

          const verdictTag = extractOpeningTagByTestId(
            html,
            'inspect-price-verdict-card'
          );
          assert.equal(
            verdictTag.includes('content-visibility:auto'),
            false,
            `${locale} ${surface}: above-the-fold price verdict card must never apply content-visibility: auto`
          );

          // Strictly below-the-fold Offers Table card and Review Taxonomy card must use @media screen content-visibility: auto.
          const offersTag = extractOpeningTagByTestId(
            html,
            'inspect-offers-card'
          );
          assert.ok(
            offersTag.includes('[@media_screen]:[content-visibility:auto]') &&
              offersTag.includes(
                '[@media_screen]:[contain-intrinsic-block-size:auto_360px]'
              ),
            `${locale} ${surface}: below-the-fold offers card must apply @media screen content-visibility: auto + auto 360px intrinsic block size`
          );

          const taxonomyTag = extractOpeningTagByTestId(
            html,
            'inspect-review-taxonomy-card'
          );
          assert.ok(
            taxonomyTag.includes('[@media_screen]:[content-visibility:auto]') &&
              taxonomyTag.includes(
                '[@media_screen]:[contain-intrinsic-block-size:auto_320px]'
              ),
            `${locale} ${surface}: below-the-fold review taxonomy card must apply @media screen content-visibility: auto + auto 320px intrinsic block size`
          );
        }

        // When merchant is absent, review taxonomy is the top card in the right column
        // and must NOT receive content-visibility: auto.
        const noMerchantRendered = renderPair(noMerchantInspection);
        for (const [surface, html] of Object.entries(noMerchantRendered)) {
          const taxonomyTag = extractOpeningTagByTestId(
            html,
            'inspect-review-taxonomy-card'
          );
          assert.equal(
            taxonomyTag.includes('content-visibility:auto'),
            false,
            `${locale} ${surface}: review taxonomy card must not apply content-visibility: auto when merchant card is absent`
          );
        }
      }
    } finally {
      restoreCss();
    }
  });

  test('scopes every content-visibility utility to @media screen and avoids em-dashes', () => {
    for (const [label, src] of [
      ['DeepInspectWorkspace.tsx', workspaceSrc],
      ['DeepInspectSsrFacade.tsx', facadeSrc],
    ] as const) {
      const bareCvMatches = src.match(
        /(?<!\[@media_screen\]:)\[content-visibility:auto\]/g
      );
      assert.equal(
        bareCvMatches,
        null,
        `${label} must scope every content-visibility:auto strictly to @media screen`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  });

  test('wraps dynamic CameraBarcodeScannerModal and OriginCodeVerifierPanel in InspectChunkErrorBoundary with in-place semantic-token retry (DOS/Rate#4514)', async () => {
    assert.match(
      workspaceSrc,
      /<InspectChunkErrorBoundary[\s\S]*?testId="camera-scanner-chunk-error"[\s\S]*?<CameraBarcodeScannerModal\b[\s\S]*?<\/InspectChunkErrorBoundary>/,
      'CameraBarcodeScannerModal must be wrapped inside InspectChunkErrorBoundary'
    );
    assert.match(
      workspaceSrc,
      /<InspectChunkErrorBoundary[\s\S]*?testId="origin-verifier-chunk-error"[\s\S]*?<OriginCodeVerifierPanel\b[\s\S]*?<\/InspectChunkErrorBoundary>/,
      'OriginCodeVerifierPanel must be wrapped inside InspectChunkErrorBoundary'
    );

    const restoreCss = stubCssExtension();
    try {
      const { InspectChunkErrorBoundary } =
        await import('../DeepInspectWorkspace');

      let retryCalls = 0;
      let dismissCalls = 0;
      const boundary = new InspectChunkErrorBoundary({
        title: 'Could not load origin verifier',
        description: 'A transient network error occurred.',
        retryLabel: 'Retry',
        dismissLabel: 'Close',
        resetKey: 'origin',
        testId: 'origin-verifier-chunk-error',
        onRetry: () => {
          retryCalls += 1;
        },
        onDismiss: () => {
          dismissCalls += 1;
        },
        children: React.createElement(
          'div',
          { 'data-testid': 'healthy-child' },
          'OK'
        ),
      });

      // 1. Renders children normally when healthy.
      const healthyHtml = renderToStaticMarkup(
        boundary.render() as React.ReactElement
      );
      assert.ok(healthyHtml.includes('data-testid="healthy-child"'));

      // 2. Transitions to local error card with semantic tokens on chunk-load error.
      assert.deepEqual(InspectChunkErrorBoundary.getDerivedStateFromError(), {
        hasError: true,
      });
      boundary.state = {
        ...boundary.state,
        ...InspectChunkErrorBoundary.getDerivedStateFromError(),
      };
      const errorHtml = renderToStaticMarkup(
        boundary.render() as React.ReactElement
      );
      assert.ok(errorHtml.includes('role="alert"'));
      assert.ok(
        errorHtml.includes('data-testid="origin-verifier-chunk-error"')
      );
      assert.ok(
        errorHtml.includes('data-testid="origin-verifier-chunk-error-retry"')
      );
      assert.ok(
        errorHtml.includes('data-testid="origin-verifier-chunk-error-dismiss"')
      );
      assert.ok(errorHtml.includes('bg-surface'));
      assert.ok(errorHtml.includes('text-fg-primary'));
      assert.ok(errorHtml.includes('text-fg-secondary'));
      assert.ok(errorHtml.includes('border-status-bad-fg/35'));

      // 3. Clicking retry clears hasError, bumps retryNonce, and invokes onRetry.
      boundary.setState = ((
        updater:
          | Partial<{ hasError: boolean; retryNonce: number }>
          | ((prev: { hasError: boolean; retryNonce: number }) => {
              hasError: boolean;
              retryNonce: number;
            })
      ) => {
        const next =
          typeof updater === 'function' ? updater(boundary.state) : updater;
        boundary.state = { ...boundary.state, ...next };
      }) as typeof boundary.setState;

      boundary.handleRetry();
      assert.equal(retryCalls, 1);
      assert.equal(boundary.state.hasError, false);
      assert.equal(boundary.state.retryNonce, 1);

      // 4. Dismiss while errored clears error, invokes onRetry to replace the poisoned lazy loader, and calls onDismiss.
      boundary.state = { hasError: true, retryNonce: 1 };
      boundary.handleDismiss();
      assert.equal(dismissCalls, 1);
      assert.equal(retryCalls, 2);
      assert.equal(boundary.state.hasError, false);
      assert.equal(boundary.state.retryNonce, 2);

      // 5. Changing resetKey clears a prior error state and invokes onRetry to discard the failed dynamic chunk.
      boundary.state = { hasError: true, retryNonce: 2 };
      boundary.componentDidUpdate({
        ...boundary.props,
        resetKey: 'url',
      });
      assert.equal(retryCalls, 3);
      assert.equal(boundary.state.hasError, false);
      assert.equal(boundary.state.retryNonce, 3);
    } finally {
      restoreCss();
    }
  });

  test('InspectChunkErrorBoundary recovers in-place when 1st next/dynamic import rejects and 2nd succeeds on Retry (DOS/Rate#4520)', async () => {
    // Verify DeepInspectWorkspace wires error/retry/mode recovery callbacks for both dynamic chunks.
    assert.match(
      workspaceSrc,
      /onError=\{handleCameraChunkError\}[\s\S]{0,80}onRetry=\{handleRetryCameraChunk\}/,
      'Camera scanner boundary must wire onError and onRetry to recreate dynamic loader'
    );
    assert.match(
      workspaceSrc,
      /onError=\{handleOriginChunkError\}[\s\S]{0,80}onRetry=\{handleRetryOriginChunk\}/,
      'Origin verifier boundary must wire onError and onRetry to recreate dynamic loader'
    );

    const restoreCss = stubCssExtension();
    try {
      const { InspectChunkErrorBoundary } =
        await import('../DeepInspectWorkspace');

      interface MockPanelProps {
        readonly code: string;
      }

      let importAttempts = 0;
      const flakyImport = async (): Promise<{
        default: React.ComponentType<MockPanelProps>;
      }> => {
        importAttempts += 1;
        if (importAttempts === 1) {
          throw new Error('ChunkLoadError: simulated transient chunk drop');
        }
        return {
          default: function RecoveredOriginPanel({ code }: MockPanelProps) {
            return React.createElement(
              'section',
              { 'data-testid': 'recovered-origin-panel' },
              `Origin verified for ${code}`
            );
          },
        };
      };

      const createDynamicPanel = () =>
        appDynamic<MockPanelProps>(flakyImport, {
          loading: () =>
            React.createElement(
              'div',
              { 'data-testid': 'origin-panel-loading' },
              'Loading...'
            ),
        });

      const initialDynamic = createDynamicPanel();
      let activeDynamic = initialDynamic;
      let onErrorCount = 0;
      let onRetryCount = 0;

      const buildBoundaryProps = () => ({
        title: 'Could not load origin verifier',
        description: 'A transient network error occurred.',
        retryLabel: 'Retry',
        resetKey: '8934563138165',
        testId: 'origin-verifier-chunk-error',
        onError: () => {
          onErrorCount += 1;
        },
        onRetry: () => {
          onRetryCount += 1;
          activeDynamic = createDynamicPanel();
        },
        children: React.createElement(activeDynamic, {
          code: '8934563138165',
        }),
      });

      const boundary = new InspectChunkErrorBoundary(buildBoundaryProps());
      boundary.setState = ((
        updater:
          | Partial<{ hasError: boolean; retryNonce: number }>
          | ((prev: { hasError: boolean; retryNonce: number }) => {
              hasError: boolean;
              retryNonce: number;
            })
      ) => {
        const next =
          typeof updater === 'function' ? updater(boundary.state) : updater;
        boundary.state = { ...boundary.state, ...next };
      }) as typeof boundary.setState;

      // 1. First dynamic import fails and poisons React.lazy on initialDynamic.
      const firstAttempt = await renderStreamToString(
        boundary.render() as React.ReactElement
      );
      assert.equal(importAttempts, 1);
      assert.equal(firstAttempt.errors.length, 1);
      assert.match(String(firstAttempt.errors[0]), /ChunkLoadError/);

      // Prove that remounting the same next/dynamic instance with a fresh key
      // still re-throws the cached rejection without re-invoking import().
      const staleRetryAttempt = await renderStreamToString(
        React.createElement(
          React.Fragment,
          { key: 'remounted-stale' },
          React.createElement(initialDynamic, { code: '8934563138165' })
        )
      );
      assert.equal(
        importAttempts,
        1,
        'React.lazy caches rejection on the same dynamic instance'
      );
      assert.equal(staleRetryAttempt.errors.length, 1);

      // 2. Error boundary catches the chunk error and renders the Retry button.
      boundary.state = {
        ...boundary.state,
        ...InspectChunkErrorBoundary.getDerivedStateFromError(),
      };
      boundary.componentDidCatch(firstAttempt.errors[0] as Error);
      assert.equal(onErrorCount, 1);

      const errorCardElement = boundary.render();
      const retryButton = findReactElementByTestId(
        errorCardElement,
        'origin-verifier-chunk-error-retry'
      );
      assert.ok(retryButton, 'Expected Retry button in error card');
      assert.equal(typeof retryButton.props.onClick, 'function');

      // 3. Clicking Retry recreates a fresh next/dynamic component and clears error state.
      (retryButton.props.onClick as () => void)();
      assert.equal(onRetryCount, 1);
      assert.equal(boundary.state.hasError, false);
      assert.equal(boundary.state.retryNonce, 1);
      assert.notEqual(
        activeDynamic,
        initialDynamic,
        'Retry must swap in a fresh next/dynamic component instance'
      );

      // 4. Re-render boundary with the recreated dynamic component; 2nd import succeeds in-place.
      (
        boundary as unknown as {
          props: ReturnType<typeof buildBoundaryProps>;
        }
      ).props = buildBoundaryProps();
      const recoveredAttempt = await renderStreamToString(
        boundary.render() as React.ReactElement
      );
      assert.equal(
        importAttempts,
        2,
        'Retry must invoke the dynamic import a second time'
      );
      assert.equal(recoveredAttempt.errors.length, 0);
      assert.ok(
        recoveredAttempt.html.includes('data-testid="recovered-origin-panel"'),
        'Recovered dynamic panel must render in-place after Retry'
      );
      assert.ok(
        recoveredAttempt.html.includes('Origin verified for 8934563138165')
      );
    } finally {
      restoreCss();
    }
  });
});
