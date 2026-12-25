import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import PlaceModerationConsole, {
  ReviewModerationErrorBoundary,
  createRetryableReviewModerationLoader,
} from '../PlaceModerationConsole';
import ReviewModerationConsole from '../ReviewModerationConsole';
import LazyPlaceModerationConsole, {
  PlaceModerationConsoleErrorBoundary,
  PlaceModerationConsoleShell,
  createRetryableModerationConsoleLoader,
  observeBeforePrintMount,
  triggerFullPageReload,
} from '../LazyPlaceModerationConsole';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);

const lazyPath = join(
  webSrcDir,
  'components/admin/LazyPlaceModerationConsole.tsx'
);
const consolePath = join(
  webSrcDir,
  'components/admin/PlaceModerationConsole.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/admin/moderation/page.tsx');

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

describe('LazyPlaceModerationConsole & /admin/moderation SSR shell (DOS/Rate#4856)', () => {
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const consoleSrc = readFileSync(consolePath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('enforces AST bundle boundaries on /admin/moderation/page.tsx, LazyPlaceModerationConsole.tsx, and PlaceModerationConsole.tsx', () => {
    const pageImports = collectRuntimeImports(pageSrc);
    const pageStatic = pageImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);

    assert.equal(
      pageStatic.includes('@/components/admin/PlaceModerationConsole'),
      false,
      'admin/moderation/page.tsx must not statically import PlaceModerationConsole'
    );
    assert.equal(
      pageStatic.includes('@/components/admin/ReviewModerationConsole'),
      false,
      'admin/moderation/page.tsx must not statically import ReviewModerationConsole'
    );
    assert.ok(
      pageStatic.includes('@/components/admin/LazyPlaceModerationConsole'),
      'admin/moderation/page.tsx must statically import LazyPlaceModerationConsole'
    );
    assert.doesNotMatch(
      pageSrc,
      /next\/dynamic/,
      'admin/moderation/page.tsx must not use next/dynamic'
    );
    assert.match(pageSrc, /<LazyPlaceModerationConsole\b/);
    assert.doesNotMatch(pageSrc, /<PlaceModerationConsole\b/);
    assert.match(pageSrc, /export const dynamic\s*=\s*'force-dynamic';/);

    const namedExports = [
      ...pageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      namedExports.sort(),
      ['dynamic', 'generateMetadata'],
      'admin/moderation/page.tsx must only export valid Next.js route symbols'
    );

    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyPlaceModerationConsole.tsx must be a client component'
    );
    assert.doesNotMatch(
      lazySrc,
      /next\/dynamic/,
      'LazyPlaceModerationConsole.tsx must use React.lazy, not next/dynamic'
    );
    assert.match(lazySrc, /React\.lazy\(/);
    assert.match(
      lazySrc,
      /class PlaceModerationConsoleErrorBoundary extends Component/
    );

    const lazyImports = collectRuntimeImports(lazySrc);
    assert.deepEqual(
      lazyImports.filter((i) => !i.isDynamic).map((i) => i.specifier),
      ['react'],
      'LazyPlaceModerationConsole.tsx must have React-only static runtime imports'
    );
    assert.deepEqual(
      lazyImports.filter((i) => i.isDynamic).map((i) => i.specifier),
      ['./PlaceModerationConsole'],
      'LazyPlaceModerationConsole.tsx must dynamically import ./PlaceModerationConsole'
    );

    // PlaceModerationConsole.tsx must lazy-load ReviewModerationConsole on demand.
    const consoleImports = collectRuntimeImports(consoleSrc);
    const consoleStatic = consoleImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);
    const consoleDynamic = consoleImports
      .filter((i) => i.isDynamic)
      .map((i) => i.specifier);

    assert.equal(
      consoleStatic.some((spec) => spec.includes('ReviewModerationConsole')),
      false,
      'PlaceModerationConsole.tsx must not statically import ReviewModerationConsole'
    );
    assert.deepEqual(
      consoleDynamic,
      ['./ReviewModerationConsole'],
      'PlaceModerationConsole.tsx must dynamically import ./ReviewModerationConsole'
    );
    assert.match(consoleSrc, /React\.lazy\(/);
    assert.match(
      consoleSrc,
      /class ReviewModerationErrorBoundary extends Component/
    );

    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, src] of [
      ['admin/moderation/page.tsx', pageSrc],
      ['LazyPlaceModerationConsole.tsx', lazySrc],
      ['PlaceModerationConsole.tsx', consoleSrc],
      ['lazy-place-moderation-console.test.ts', selfSrc],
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

  it('renders exact SSR shell parity on /admin/moderation across vi, en, and fallback locales with zero hydration drift and valid Tailwind tokens', async () => {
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
        req === '../../components/page-shell' ||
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
        import(`${specifier}?test4856=1`) as Promise<{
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
        '../../../app/[locale]/admin/moderation/page'
      );

      const expectedCopy = {
        vi: [
          'Kiểm duyệt nội bộ Rate',
          'Bảng kiểm duyệt ảnh địa điểm và xác minh chủ sở hữu',
          'Mở khóa phiên kiểm duyệt',
        ],
        en: [
          'Rate Internal Moderation',
          'Place Photos &amp; Owner Claims Moderation Console',
          'Unlock Moderation Session',
        ],
      } as const;

      for (const locale of ['vi', 'en'] as const) {
        const pageHtml = renderToStaticMarkup(
          await pageMod.default({ params: Promise.resolve({ locale }) })
        );
        const lazyHtmlFirst = renderToString(
          React.createElement(LazyPlaceModerationConsole, { locale })
        );
        const lazyHtmlSecond = renderToString(
          React.createElement(LazyPlaceModerationConsole, { locale })
        );
        const liveHtml = renderToStaticMarkup(
          React.createElement(PlaceModerationConsole, { locale })
        );

        assert.equal(
          lazyHtmlFirst,
          lazyHtmlSecond,
          `[${locale}] LazyPlaceModerationConsole SSR output must be deterministic`
        );

        for (const token of extractClassTokens(pageHtml)) {
          collectedClasses.add(token);
        }

        assert.ok(
          !pageHtml.includes('\uFFFD'),
          `[${locale}] /admin/moderation SSR must contain zero mojibake`
        );
        assert.match(
          pageHtml,
          /<main\b[^>]*id="main-content"[^>]*>[\s\S]*data-lazy-section="place-moderation-console"/
        );
        assert.match(pageHtml, /data-testid="moderation-console-shell"/);
        assert.match(pageHtml, /data-testid="moderation-loading-card"/);
        assert.match(
          pageHtml,
          /data-testid="moderation-loading-form-skeleton"/
        );
        assert.match(pageHtml, /\bgap-\[14px\]/);
        assert.match(pageHtml, /\bh-10\b/);
        assert.match(pageHtml, /\bmin-h-10\b/);
        assert.match(pageHtml, /\baria-busy="true"/);
        assert.match(pageHtml, /\brole="status"/);
        assert.match(pageHtml, /\baria-live="polite"/);
        assert.doesNotMatch(
          pageHtml,
          /data-testid="moderation-unlock-card"|<form\b|<input\b/,
          `[${locale}] SSR loading shell must reserve unlock-form geometry with non-interactive placeholders until the live console mounts`
        );
        assert.match(
          liveHtml,
          /<form\b(?=[^>]*\bdata-testid="moderation-unlock-form")(?=[^>]*\bclass="[^"]*\bgap-\[14px\])/,
          `[${locale}] Live PlaceModerationConsole unlock form must keep matching gap-[14px] spacing`
        );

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

        for (const snippet of expectedCopy[locale]) {
          assert.ok(
            pageHtml.includes(snippet) && liveHtml.includes(snippet),
            `[${locale}] Both SSR shell and live PlaceModerationConsole must render "${snippet}"`
          );
        }

        const meta = await pageMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assert.deepEqual(meta.robots, { index: false, follow: false });
      }

      // Non-en locale falls back cleanly to Vietnamese shell copy.
      const fallbackLocaleHtml = renderToStaticMarkup(
        React.createElement(LazyPlaceModerationConsole, { locale: 'cs' })
      );
      assert.ok(
        fallbackLocaleHtml.includes(
          'Bảng kiểm duyệt ảnh địa điểm và xác minh chủ sở hữu'
        )
      );

      // Custom ssrFallback override works cleanly.
      const customFallbackHtml = renderToStaticMarkup(
        React.createElement(LazyPlaceModerationConsole, {
          locale: 'en',
          ssrFallback: React.createElement('div', {
            'data-testid': 'custom-moderation-ssr-shell',
          }),
        })
      );
      assert.match(
        customFallbackHtml,
        /data-testid="custom-moderation-ssr-shell"/
      );

      // First failure (retryCount = 0): retry button only, no full-page reload button yet.
      for (const locale of ['vi', 'en'] as const) {
        const firstErrorHtml = renderToStaticMarkup(
          React.createElement(PlaceModerationConsoleShell, {
            locale,
            error: true,
            retryCount: 0,
            onRetry: () => {},
          })
        );
        for (const token of extractClassTokens(firstErrorHtml)) {
          collectedClasses.add(token);
        }
        assert.ok(!firstErrorHtml.includes('\uFFFD'));
        assert.match(
          firstErrorHtml,
          /data-testid="moderation-console-error-card"/
        );
        assert.match(firstErrorHtml, /\brole="alert"/);
        assert.match(
          firstErrorHtml,
          /\/img\/home-icons\.svg\?v=1#home-icon-exclamationTriangle/
        );
        const retryBtnMatch = firstErrorHtml.match(
          /<button\b[^>]*data-testid="moderation-console-retry-btn"[^>]*>([\s\S]*?)<\/button>/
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
        assert.doesNotMatch(
          firstErrorHtml,
          /data-testid="moderation-console-reload-btn"/,
          `[${locale}] Reload button must stay hidden on first failure (retryCount === 0)`
        );

        // Repeated failure (retryCount >= 1): surfaces full-page reload recovery button.
        const repeatedErrorHtml = renderToStaticMarkup(
          React.createElement(PlaceModerationConsoleShell, {
            locale,
            error: true,
            retryCount: 1,
            onRetry: () => {},
            onReload: () => {},
          })
        );
        for (const token of extractClassTokens(repeatedErrorHtml)) {
          collectedClasses.add(token);
        }
        assert.match(
          repeatedErrorHtml,
          /data-testid="moderation-console-retry-btn"/
        );
        const reloadBtnMatch = repeatedErrorHtml.match(
          /<button\b[^>]*data-testid="moderation-console-reload-btn"[^>]*>([\s\S]*?)<\/button>/
        );
        assert.ok(
          reloadBtnMatch,
          `[${locale}] Repeated failure (retryCount >= 1) must render full-page reload button`
        );
        assert.match(reloadBtnMatch[0], /\btype="button"/);
        assert.match(reloadBtnMatch[0], /\bmin-h-\[44px\]/);
        assert.equal(
          reloadBtnMatch[1],
          locale === 'vi' ? 'Tải lại trang' : 'Reload page'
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
      assert.match(css, /max-width:\s*540px/);
      assert.match(css, /gap:\s*14px/);
      assert.match(css, /min-height:\s*44px/);
      assert.match(css, /border-radius:\s*var\(--rate-radius-btn\)/);
    } finally {
      mod._load = origLoad;
    }
  });

  it('deduplicates concurrent loads, clears failed chunk caches on rejection, and guards stale races for both PlaceModerationConsole and ReviewModerationConsole loaders', async () => {
    const fakePlaceModule = {
      default: PlaceModerationConsole,
    } as typeof import('../PlaceModerationConsole');
    const fakeReviewModule = {
      default: ReviewModerationConsole,
    } as typeof import('../ReviewModerationConsole');

    async function assertRetryableLoader<T>(
      factory: (importer: () => Promise<T>) => {
        readonly load: () => Promise<T>;
        readonly reset: () => void;
        readonly getLazyComponent: () => unknown;
      },
      fakeModule: T,
      label: string
    ) {
      let calls = 0;
      let shouldFail = true;
      let resolveSecond!: (mod: T) => void;

      const loader = factory(() => {
        calls += 1;
        if (shouldFail) {
          return Promise.reject(new Error(`ChunkLoadError: ${label} failed`));
        }
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      });

      const lazyBeforeError = loader.getLazyComponent();
      assert.equal(loader.getLazyComponent(), lazyBeforeError);

      await assert.rejects(() => loader.load(), /ChunkLoadError/);
      assert.equal(calls, 1);

      const lazyAfterError = loader.getLazyComponent();
      assert.notEqual(
        lazyAfterError,
        lazyBeforeError,
        `${label}: chunk rejection must discard rejected React.lazy wrapper`
      );

      shouldFail = false;
      const p1 = loader.load();
      const p2 = loader.load();
      assert.equal(p1, p2, `${label}: concurrent loads must deduplicate`);
      assert.equal(calls, 2);

      resolveSecond(fakeModule);
      assert.equal(await p1, fakeModule);

      loader.reset();
      const lazyAfterReset = loader.getLazyComponent();
      assert.notEqual(lazyAfterReset, lazyAfterError);
      const p3 = loader.load();
      assert.equal(calls, 3);
      resolveSecond(fakeModule);
      assert.equal(await p3, fakeModule);

      // Stale pre-reset rejection must not clobber active post-reset load.
      let rejectStale!: (reason?: unknown) => void;
      let resolveFresh!: (mod: T) => void;
      let raceCalls = 0;
      const raceLoader = factory(() => {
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

      assert.equal(raceLoader.load(), freshPromise);
      assert.equal(raceLoader.getLazyComponent(), freshLazy);

      resolveFresh(fakeModule);
      assert.equal(await freshPromise, fakeModule);
    }

    await assertRetryableLoader(
      createRetryableModerationConsoleLoader,
      fakePlaceModule,
      'PlaceModerationConsole'
    );
    await assertRetryableLoader(
      createRetryableReviewModerationLoader,
      fakeReviewModule,
      'ReviewModerationConsole'
    );
  });

  it('escalates PlaceModerationConsoleErrorBoundary to full-page reload recovery after repeated chunk failure (retryCount >= 1)', () => {
    let retryClicks = 0;
    let reloadClicks = 0;
    let capturedRetry: (() => void) | null = null;
    let capturedRetryCount = -1;

    const boundary = new PlaceModerationConsoleErrorBoundary({
      renderFallback: (retry, retryCount) => {
        capturedRetry = retry;
        capturedRetryCount = retryCount;
        return React.createElement(PlaceModerationConsoleShell, {
          locale: 'en',
          error: true,
          retryCount,
          onRetry: retry,
          onReload: () => {
            reloadClicks += 1;
          },
        });
      },
      onRetry: () => {
        retryClicks += 1;
      },
      children: React.createElement('div', {
        'data-testid': 'live-moderation-console',
      }),
    });

    boundary.setState = ((
      next:
        | { readonly hasError: boolean; readonly retryCount: number }
        | ((prev: {
            readonly hasError: boolean;
            readonly retryCount: number;
          }) => { readonly hasError: boolean; readonly retryCount: number })
    ) => {
      const resolved = typeof next === 'function' ? next(boundary.state) : next;
      boundary.state = { ...boundary.state, ...resolved };
    }) as typeof boundary.setState;

    // Healthy state renders children.
    const normalHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(normalHtml, /data-testid="live-moderation-console"/);

    // 1st failure: retryCount = 0 -> retry button shown, reload button hidden.
    boundary.state = {
      ...boundary.state,
      ...PlaceModerationConsoleErrorBoundary.getDerivedStateFromError(),
    };
    const firstErrorHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.equal(capturedRetryCount, 0);
    assert.match(firstErrorHtml, /data-testid="moderation-console-error-card"/);
    assert.match(firstErrorHtml, /data-testid="moderation-console-retry-btn"/);
    assert.doesNotMatch(
      firstErrorHtml,
      /data-testid="moderation-console-reload-btn"/
    );

    // Click retry -> clears error and increments retryCount to 1.
    assert.ok(capturedRetry !== null);
    (capturedRetry as () => void)();
    assert.equal(retryClicks, 1);
    assert.equal(boundary.state.hasError, false);
    assert.equal(boundary.state.retryCount, 1);

    // 2nd failure after retry -> retryCount = 1 -> full-page reload button is now rendered.
    boundary.state = {
      ...boundary.state,
      ...PlaceModerationConsoleErrorBoundary.getDerivedStateFromError(),
    };
    const secondErrorElement = boundary.render() as React.ReactElement<{
      readonly onReload?: () => void;
    }>;
    const secondErrorHtml = renderToStaticMarkup(secondErrorElement);
    assert.equal(capturedRetryCount, 1);
    assert.match(secondErrorHtml, /data-testid="moderation-console-retry-btn"/);
    assert.match(
      secondErrorHtml,
      /data-testid="moderation-console-reload-btn"/
    );

    secondErrorElement.props.onReload?.();
    assert.equal(reloadClicks, 1);

    // triggerFullPageReload safely invokes window.location.reload() and handles missing/throwing windows.
    let windowReloads = 0;
    assert.equal(
      triggerFullPageReload({
        location: {
          reload: () => {
            windowReloads += 1;
          },
        },
      }),
      true
    );
    assert.equal(windowReloads, 1);
    assert.equal(triggerFullPageReload(undefined), false);
    assert.equal(
      triggerFullPageReload({
        location: {
          reload: () => {
            throw new Error('blocked');
          },
        },
      }),
      false
    );
  });

  it('escalates ReviewModerationErrorBoundary to full-page reload recovery after repeated chunk failure (retryCount >= 1)', () => {
    let retryClicks = 0;
    let reloadClicks = 0;

    const boundary = new ReviewModerationErrorBoundary({
      resetKey: 'secret-1',
      title: 'Could not load reviews',
      description: 'First failure description',
      repeatedDescription: 'Repeated failure description',
      retryLabel: 'Retry loading',
      reloadLabel: 'Reload page',
      onRetry: () => {
        retryClicks += 1;
      },
      onReload: () => {
        reloadClicks += 1;
      },
      children: React.createElement('div', {
        'data-testid': 'live-review-console',
      }),
    });

    boundary.setState = ((
      next:
        | { readonly hasError: boolean; readonly retryCount: number }
        | ((prev: {
            readonly hasError: boolean;
            readonly retryCount: number;
          }) => { readonly hasError: boolean; readonly retryCount: number })
    ) => {
      const resolved = typeof next === 'function' ? next(boundary.state) : next;
      boundary.state = { ...boundary.state, ...resolved };
    }) as typeof boundary.setState;

    assert.match(
      renderToStaticMarkup(boundary.render() as React.ReactElement),
      /data-testid="live-review-console"/
    );

    // 1st failure: retry button only.
    boundary.state = {
      ...boundary.state,
      ...ReviewModerationErrorBoundary.getDerivedStateFromError(),
    };
    const firstHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(firstHtml, /data-testid="review-moderation-error-card"/);
    assert.match(firstHtml, /First failure description/);
    assert.match(firstHtml, /data-testid="review-moderation-retry-btn"/);
    assert.doesNotMatch(
      firstHtml,
      /data-testid="review-moderation-reload-btn"/
    );

    // Retry clears error and increments retryCount to 1.
    boundary.handleRetry();
    assert.equal(retryClicks, 1);
    assert.equal(boundary.state.hasError, false);
    assert.equal(boundary.state.retryCount, 1);

    // 2nd failure: surfaces reload button and repeated failure hint.
    boundary.state = {
      ...boundary.state,
      ...ReviewModerationErrorBoundary.getDerivedStateFromError(),
    };
    const secondHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.match(secondHtml, /Repeated failure description/);
    assert.match(secondHtml, /data-testid="review-moderation-retry-btn"/);
    assert.match(secondHtml, /data-testid="review-moderation-reload-btn"/);

    boundary.props.onReload?.();
    assert.equal(reloadClicks, 1);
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

      stop();
      stop();
      assert.equal(mountCalls, 1);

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
});
