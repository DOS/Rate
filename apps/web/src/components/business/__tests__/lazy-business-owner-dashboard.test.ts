import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import BusinessOwnerDashboard from '../BusinessOwnerDashboard';
import LazyBusinessOwnerDashboard, {
  BusinessOwnerDashboardErrorBoundary,
  BusinessOwnerDashboardShell,
  createRetryableDashboardLoader,
  observeBeforePrintMount,
  reloadBusinessDashboardPage,
  shouldOfferFullPageReload,
} from '../LazyBusinessOwnerDashboard';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);

const lazyPath = join(
  webSrcDir,
  'components/business/LazyBusinessOwnerDashboard.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/business/page.tsx');

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    expertLabel: 'Expert',
    aria: '{value} out of 5 stars',
    ariaWithCount: '{value} out of 5 stars, {countText} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

interface CollectedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectRuntimeImports(source: string): CollectedImport[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: true,
    decorators: false,
    dynamicImport: true,
  });
  const found: CollectedImport[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    if (node.type === 'ImportDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      if (node.declaration) visit(node.declaration);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        found.push({ specifier, isDynamic: false });
      }
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamic = isAstNode(callee) && callee.type === 'Import';
      const isRequire =
        isAstNode(callee) &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      if ((isDynamic || isRequire) && args.length > 0 && isAstNode(args[0])) {
        const expr = isAstNode(args[0].expression)
          ? args[0].expression
          : args[0];
        if (expr.type === 'StringLiteral' && typeof expr.value === 'string') {
          found.push({ specifier: expr.value, isDynamic });
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue;
      visit(node[key]);
    }
  };

  visit(ast.body);
  return found;
}

function extractClassTokens(html: string): string[] {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/\bclass="([^"]+)"/g)) {
    for (const token of (match[1] ?? '').split(/\s+/)) {
      if (token) tokens.add(token);
    }
  }
  return [...tokens];
}

describe('LazyBusinessOwnerDashboard & /business SSR shell (DOS/Rate#4844)', () => {
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('enforces zero static import of BusinessOwnerDashboard on /business/page.tsx, React-only wrapper, and source hygiene', () => {
    const pageImports = collectRuntimeImports(pageSrc);
    const pageStatic = pageImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);

    assert.equal(
      pageStatic.includes('@/components/business/BusinessOwnerDashboard'),
      false,
      'business/page.tsx must not statically import BusinessOwnerDashboard'
    );
    assert.ok(
      pageStatic.includes('@/components/business/LazyBusinessOwnerDashboard'),
      'business/page.tsx must statically import LazyBusinessOwnerDashboard'
    );
    assert.doesNotMatch(
      pageSrc,
      /next\/dynamic/,
      'business/page.tsx must not use next/dynamic'
    );
    assert.match(pageSrc, /<LazyBusinessOwnerDashboard\b/);
    assert.doesNotMatch(pageSrc, /<BusinessOwnerDashboard\b/);
    assert.match(pageSrc, /export const dynamic\s*=\s*'force-dynamic';/);

    const namedExports = [
      ...pageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      namedExports.sort(),
      ['dynamic', 'generateMetadata'],
      'business/page.tsx must only export valid Next.js route symbols'
    );

    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyBusinessOwnerDashboard.tsx must be a client component'
    );
    assert.doesNotMatch(
      lazySrc,
      /next\/dynamic/,
      'LazyBusinessOwnerDashboard.tsx must use React.lazy, not next/dynamic'
    );
    assert.match(lazySrc, /React\.lazy\(/);
    assert.match(
      lazySrc,
      /class BusinessOwnerDashboardErrorBoundary extends Component/
    );

    const lazyImports = collectRuntimeImports(lazySrc);
    assert.deepEqual(
      lazyImports.filter((i) => !i.isDynamic).map((i) => i.specifier),
      ['react'],
      'LazyBusinessOwnerDashboard.tsx must have React-only static runtime imports'
    );
    assert.deepEqual(
      lazyImports.filter((i) => i.isDynamic).map((i) => i.specifier),
      ['./BusinessOwnerDashboard'],
      'LazyBusinessOwnerDashboard.tsx must dynamically import ./BusinessOwnerDashboard'
    );

    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, src] of [
      ['business/page.tsx', pageSrc],
      ['LazyBusinessOwnerDashboard.tsx', lazySrc],
      ['lazy-business-owner-dashboard.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        forbiddenTenScaleRe.test(src),
        false,
        `${label} must not contain 10-point ratings`
      );
      assert.equal(
        forbiddenBrandRe.test(src),
        false,
        `${label} must not reference legacy developer brand name`
      );
      if (label.endsWith('.tsx')) {
        const codeOnly = src
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        assert.doesNotMatch(
          codeOnly,
          /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
          `${label} must contain zero hardcoded hex colors`
        );
        assert.doesNotMatch(
          src,
          /\bconsole\.(?:log|debug|info|warn|error)\b/,
          `${label} must not log to console`
        );
        assert.doesNotMatch(
          src,
          /\blocalStorage\b|\bsessionStorage\b/,
          `${label} must not touch browser storage`
        );
      }
    }
  });

  it('renders exact SSR shell parity on /business across vi, en, and fallback locales with zero hydration drift and valid Tailwind tokens', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const collectedClasses = new Set<string>();

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
        };
      }
      if (
        req === '../components/page-shell' ||
        req.endsWith('/components/page-shell')
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const loadPageModule = (specifier: string) =>
        import(`${specifier}?test4844=1`) as Promise<{
          default: (p: {
            params: Promise<{ locale: string }>;
          }) => Promise<React.ReactElement>;
          generateMetadata: (p: {
            params: Promise<{ locale: string }>;
          }) => Promise<{
            title?: string;
            description?: string;
            robots?: { index?: boolean; follow?: boolean };
          }>;
        }>;
      const pageMod = await loadPageModule(
        '../../../app/[locale]/business/page'
      );

      const expectedCopy = {
        vi: [
          'Cổng Doanh nghiệp Rate',
          'Bảng điều khiển Chủ doanh nghiệp',
          'Đang tải không gian làm việc doanh nghiệp...',
        ],
        en: [
          'Rate Business Portal',
          'Business Owner Dashboard',
          'Loading your business workspace...',
        ],
      } as const;

      for (const locale of ['vi', 'en'] as const) {
        const pageHtml = renderToStaticMarkup(
          await pageMod.default({ params: Promise.resolve({ locale }) })
        );
        const lazyHtmlFirst = renderToString(
          React.createElement(LazyBusinessOwnerDashboard, { locale })
        );
        const lazyHtmlSecond = renderToString(
          React.createElement(LazyBusinessOwnerDashboard, { locale })
        );
        const liveHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale,
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: STAR_RATING_MESSAGES,
            },
            React.createElement(BusinessOwnerDashboard, { locale })
          )
        );

        // Deterministic SSR guarantees zero hydration mismatch on initial mount.
        assert.equal(
          lazyHtmlFirst,
          lazyHtmlSecond,
          `[${locale}] LazyBusinessOwnerDashboard SSR output must be deterministic`
        );

        for (const token of extractClassTokens(pageHtml)) {
          collectedClasses.add(token);
        }

        assert.ok(
          !pageHtml.includes('\uFFFD'),
          `[${locale}] /business SSR must contain zero mojibake`
        );
        assert.match(
          pageHtml,
          /<main\b[^>]*id="main-content"[^>]*>[\s\S]*data-lazy-section="business-owner-dashboard"/
        );
        assert.match(pageHtml, /data-testid="business-owner-dashboard"/);
        assert.match(pageHtml, /data-testid="business-loading-card"/);
        assert.match(pageHtml, /\baria-busy="true"/);
        assert.match(pageHtml, /\brole="status"/);
        assert.match(pageHtml, /\baria-live="polite"/);
        assert.match(
          pageHtml,
          /\/img\/home-icons\.svg\?v=1#home-icon-building/
        );

        // Named <section aria-labelledby="..."> points to the single <h1>.
        const labelledByMatch = pageHtml.match(
          /<section\b[^>]*aria-labelledby="([^"]+)"/
        );
        assert.ok(
          labelledByMatch && labelledByMatch[1],
          `[${locale}] SSR shell <section> must carry aria-labelledby`
        );
        const headingId = labelledByMatch[1];
        assert.ok(
          pageHtml.includes(`<h1 id="${headingId}"`),
          `[${locale}] SSR shell <h1> must carry id matching section aria-labelledby`
        );

        // Exact copy parity between SSR shell and live BusinessOwnerDashboard initial state.
        for (const snippet of expectedCopy[locale]) {
          assert.ok(
            pageHtml.includes(snippet) && liveHtml.includes(snippet),
            `[${locale}] Both SSR shell and live BusinessOwnerDashboard must render "${snippet}"`
          );
        }

        const meta = await pageMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assert.deepEqual(meta.robots, { index: false, follow: false });
      }

      // Non-en locale falls back cleanly to Vietnamese shell copy.
      const fallbackLocaleHtml = renderToStaticMarkup(
        React.createElement(LazyBusinessOwnerDashboard, { locale: 'cs' })
      );
      assert.ok(
        fallbackLocaleHtml.includes('Bảng điều khiển Chủ doanh nghiệp')
      );

      // Custom ssrFallback and children overrides work cleanly.
      const customFallbackHtml = renderToStaticMarkup(
        React.createElement(LazyBusinessOwnerDashboard, {
          locale: 'en',
          ssrFallback: React.createElement('div', {
            'data-testid': 'custom-ssr-shell',
          }),
        })
      );
      assert.match(customFallbackHtml, /data-testid="custom-ssr-shell"/);

      // Error shell renders accessible alert + 44px Retry button in vi and en.
      for (const locale of ['vi', 'en'] as const) {
        const errorHtml = renderToStaticMarkup(
          React.createElement(BusinessOwnerDashboardShell, {
            locale,
            error: true,
            onRetry: () => {},
          })
        );
        for (const token of extractClassTokens(errorHtml)) {
          collectedClasses.add(token);
        }
        assert.ok(!errorHtml.includes('\uFFFD'));
        assert.match(errorHtml, /data-testid="business-owner-dashboard"/);
        assert.match(errorHtml, /data-testid="business-dashboard-error-card"/);
        assert.match(errorHtml, /\brole="alert"/);
        assert.match(
          errorHtml,
          /\/img\/home-icons\.svg\?v=1#home-icon-exclamationTriangle/
        );
        const retryBtnMatch = errorHtml.match(
          /<button\b[^>]*data-testid="business-dashboard-retry-btn"[^>]*>([\s\S]*?)<\/button>/
        );
        assert.ok(
          retryBtnMatch,
          `[${locale}] Error shell must render retry button`
        );
        assert.match(retryBtnMatch[0], /\btype="button"/);
        assert.match(retryBtnMatch[0], /\bdata-slot="button"/);
        assert.match(retryBtnMatch[0], /\bmin-h-\[44px\]/);
        assert.match(retryBtnMatch[0], /rounded-\[var\(--rate-radius-btn\)\]/);
        assert.equal(
          retryBtnMatch[1],
          locale === 'vi' ? 'Thử tải lại' : 'Retry loading'
        );
        assert.equal(
          errorHtml.includes('data-testid="business-dashboard-reload-btn"'),
          false,
          `[${locale}] First transient error must not show full-page reload button yet`
        );

        // Repeated failure (retryCount >= 1) surfaces bilingual full-page reload recovery button alongside in-place retry.
        const repeatedErrorHtml = renderToStaticMarkup(
          React.createElement(BusinessOwnerDashboardShell, {
            locale,
            error: true,
            retryCount: 1,
            onRetry: () => {},
            onReloadPage: () => {},
          })
        );
        for (const token of extractClassTokens(repeatedErrorHtml)) {
          collectedClasses.add(token);
        }
        assert.ok(!repeatedErrorHtml.includes('\uFFFD'));
        assert.match(
          repeatedErrorHtml,
          /data-testid="business-dashboard-stale-chunk-hint"/
        );
        const reloadBtnMatch = repeatedErrorHtml.match(
          /<button\b[^>]*data-testid="business-dashboard-reload-btn"[^>]*>([\s\S]*?)<\/button>/
        );
        assert.ok(
          reloadBtnMatch,
          `[${locale}] Repeated error shell must render full-page reload button`
        );
        assert.match(reloadBtnMatch[0], /\btype="button"/);
        assert.match(reloadBtnMatch[0], /\bdata-slot="button"/);
        assert.match(reloadBtnMatch[0], /\bmin-h-\[44px\]/);
        assert.match(reloadBtnMatch[0], /rounded-\[var\(--rate-radius-btn\)\]/);
        assert.equal(
          reloadBtnMatch[1],
          locale === 'vi' ? 'Tải lại trang' : 'Reload page'
        );
        assert.match(
          repeatedErrorHtml,
          /data-testid="business-dashboard-retry-btn"/
        );
      }

      // Tailwind v4 compiles all semantic layout/theme classes cleanly.
      const tw = require('tailwindcss') as {
        compile: (
          css: string,
          opts: {
            loadStylesheet: (
              id: string,
              base: string
            ) => Promise<{ path: string; base: string; content: string }>;
          }
        ) => Promise<{ build: (candidates: string[]) => string }>;
      };
      const compiler = await tw.compile(
        '@import "tailwindcss/utilities.css";',
        {
          loadStylesheet: async (id, base) => {
            const resolved = require.resolve(id, {
              paths: [base || webSrcDir],
            });
            return {
              path: resolved,
              base: dirname(resolved),
              content: readFileSync(resolved, 'utf8'),
            };
          },
        }
      );
      const css = compiler.build([...collectedClasses]);
      assert.match(css, /max-width:\s*1200px/);
      assert.match(css, /min-height:\s*44px/);
      assert.match(css, /border-radius:\s*var\(--rate-radius-btn\)/);
    } finally {
      mod._load = origLoad;
    }
  });

  it('deduplicates concurrent loads, clears failed chunk cache on rejection, and succeeds cleanly on retry', async () => {
    let calls = 0;
    let shouldFail = true;
    const fakeModule = {
      default: BusinessOwnerDashboard,
    } as typeof import('../BusinessOwnerDashboard');

    let resolveSecond!: (
      mod: typeof import('../BusinessOwnerDashboard')
    ) => void;

    const loader = createRetryableDashboardLoader(() => {
      calls += 1;
      if (shouldFail) {
        return Promise.reject(
          new Error('ChunkLoadError: Loading chunk failed')
        );
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    const lazyBeforeError = loader.getLazyComponent();
    assert.equal(
      loader.getLazyComponent(),
      lazyBeforeError,
      'getLazyComponent must return stable React.lazy reference while healthy'
    );

    // First attempt fails -> promise and lazy wrapper are cleared for retry.
    await assert.rejects(() => loader.load(), /ChunkLoadError/);
    assert.equal(calls, 1);

    const lazyAfterError = loader.getLazyComponent();
    assert.notEqual(
      lazyAfterError,
      lazyBeforeError,
      'Chunk rejection must discard the rejected React.lazy wrapper so retry can mount'
    );

    // Retry attempt deduplicates concurrent callers and resolves cleanly.
    shouldFail = false;
    const p1 = loader.load();
    const p2 = loader.load();
    assert.equal(
      p1,
      p2,
      'Concurrent load() calls must share one in-flight promise'
    );
    assert.equal(calls, 2);

    resolveSecond(fakeModule);
    const resolved = await p1;
    assert.equal(resolved, fakeModule);

    // Explicit reset forces a fresh dynamic import and fresh React.lazy wrapper.
    loader.reset();
    const lazyAfterReset = loader.getLazyComponent();
    assert.notEqual(lazyAfterReset, lazyAfterError);
    const p3 = loader.load();
    assert.equal(calls, 3);
    resolveSecond(fakeModule);
    assert.equal(await p3, fakeModule);

    // Late rejection from a pre-reset promise must not clobber an active post-reset load.
    let rejectStale!: (reason?: unknown) => void;
    let resolveFresh!: (
      mod: typeof import('../BusinessOwnerDashboard')
    ) => void;
    let raceCalls = 0;
    const raceLoader = createRetryableDashboardLoader(() => {
      raceCalls += 1;
      if (raceCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectStale = reject;
        });
      }
      return new Promise((resolve) => {
        resolveFresh = resolve;
      });
    });

    const stalePromise = raceLoader.load();
    raceLoader.reset();
    const freshPromise = raceLoader.load();
    const freshLazy = raceLoader.getLazyComponent();

    rejectStale(new Error('StaleChunkFailure'));
    await assert.rejects(() => stalePromise, /StaleChunkFailure/);

    assert.equal(
      raceLoader.load(),
      freshPromise,
      'Stale pre-reset rejection must not clear active post-reset inFlightPromise'
    );
    assert.equal(
      raceLoader.getLazyComponent(),
      freshLazy,
      'Stale pre-reset rejection must not discard active post-reset React.lazy wrapper'
    );

    resolveFresh(fakeModule);
    assert.equal(await freshPromise, fakeModule);
  });

  it('transitions BusinessOwnerDashboardErrorBoundary into retryable error state and resets on retry click', () => {
    let retryClicks = 0;
    let capturedRetry: (() => void) | null = null;

    const boundary = new BusinessOwnerDashboardErrorBoundary({
      renderFallback: (retry) => {
        capturedRetry = retry;
        return React.createElement(BusinessOwnerDashboardShell, {
          locale: 'en',
          error: true,
          onRetry: retry,
        });
      },
      onRetry: () => {
        retryClicks += 1;
      },
      children: React.createElement('div', { 'data-testid': 'live-dashboard' }),
    });

    // Healthy state renders children.
    const normalHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(normalHtml, /data-testid="live-dashboard"/);

    // Simulate React catching a chunk/render error via getDerivedStateFromError.
    boundary.state =
      BusinessOwnerDashboardErrorBoundary.getDerivedStateFromError();
    assert.equal(boundary.state.hasError, true);

    const errorHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(errorHtml, /data-testid="business-dashboard-error-card"/);
    assert.match(errorHtml, /data-testid="business-dashboard-retry-btn"/);
    assert.ok(
      capturedRetry !== null,
      'Error boundary must pass retry handler to fallback'
    );

    // Triggering retry clears hasError and invokes onRetry.
    const stateUpdates: Array<{ readonly hasError: boolean }> = [];
    boundary.setState = ((
      next:
        | { readonly hasError: boolean }
        | ((prev: { readonly hasError: boolean }) => {
            readonly hasError: boolean;
          })
    ) => {
      const resolved = typeof next === 'function' ? next(boundary.state) : next;
      stateUpdates.push(resolved);
      boundary.state = resolved;
    }) as typeof boundary.setState;

    (capturedRetry as () => void)();
    assert.equal(retryClicks, 1);
    assert.deepEqual(stateUpdates, [{ hasError: false }]);
    assert.equal(boundary.state.hasError, false);

    const recoveredHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(recoveredHtml, /data-testid="live-dashboard"/);
  });

  it('subscribes and cleans up observeBeforePrintMount idempotently', () => {
    const originalWindow = globalThis.window;
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      addEventListener(type: string, listener: EventListener) {
        let bucket = listeners.get(type);
        if (!bucket) {
          bucket = new Set();
          listeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        listeners.get(type)?.delete(listener);
      },
    };
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCalls = 0;
      const stop = observeBeforePrintMount(() => {
        mountCalls += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);

      for (const fn of [...(listeners.get('beforeprint') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(mountCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      // Idempotent cleanup after trigger does not throw or double-invoke.
      stop();
      stop();
      assert.equal(mountCalls, 1);

      // Cleanup before trigger detaches listener cleanly.
      const stopEarly = observeBeforePrintMount(() => {
        mountCalls += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);
      stopEarly();
      assert.equal(listeners.get('beforeprint')?.size, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('offers full-page reload recovery only after repeated chunk failure and invokes window.location.reload safely (DOS/Rate#4851)', () => {
    assert.equal(shouldOfferFullPageReload(undefined), false);
    assert.equal(shouldOfferFullPageReload(0), false);
    assert.equal(shouldOfferFullPageReload(-1), false);
    assert.equal(shouldOfferFullPageReload(Number.NaN), false);
    assert.equal(shouldOfferFullPageReload(1), true);
    assert.equal(shouldOfferFullPageReload(2), true);

    // Invokes location.reload with proper `this` binding on mock window.
    let reloadCalls = 0;
    let boundToLocation = false;
    const mockLocation = {
      reload(this: unknown) {
        reloadCalls += 1;
        boundToLocation = this === mockLocation;
      },
    };
    const invoked = reloadBusinessDashboardPage({
      location: mockLocation as unknown as Location,
    });
    assert.equal(invoked, true);
    assert.equal(reloadCalls, 1);
    assert.equal(boundToLocation, true);

    // Handles missing window/location or throwing reload gracefully without crashing.
    assert.equal(reloadBusinessDashboardPage(null), false);
    assert.equal(reloadBusinessDashboardPage(undefined), false);
    const throwingInvoked = reloadBusinessDashboardPage({
      location: {
        reload() {
          throw new Error('SecurityError');
        },
      } as unknown as Location,
    });
    assert.equal(throwingInvoked, false);

    // Works via globalThis.window when no explicit window argument is passed.
    const originalWindow = globalThis.window;
    let globalReloadCalls = 0;
    (
      globalThis as unknown as {
        window: { location: { reload: () => void } };
      }
    ).window = {
      location: {
        reload() {
          globalReloadCalls += 1;
        },
      },
    };
    try {
      assert.equal(reloadBusinessDashboardPage(), true);
      assert.equal(globalReloadCalls, 1);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });
});
