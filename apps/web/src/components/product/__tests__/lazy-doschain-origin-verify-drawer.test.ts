import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  buildDosChainVerifyLabels,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-meta';
import DosChainOriginVerifyDrawer from '../DosChainOriginVerifyDrawer';
import LazyDosChainOriginVerifyDrawer, {
  DosChainOriginBadgeCardShell,
  DosChainOriginVerifyErrorBoundary,
  createRetryableOriginVerifyDrawerLoader,
  normalizeRecoveryLocale,
  shouldOfferOriginVerifyFullPageReload,
  triggerOriginVerifyFullPageReload,
} from '../LazyDosChainOriginVerifyDrawer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const selfPath = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);

const lazyDrawerPath = join(
  webSrcDir,
  'components/product/LazyDosChainOriginVerifyDrawer.tsx'
);
const heavyDrawerPath = join(
  webSrcDir,
  'components/product/DosChainOriginVerifyDrawer.tsx'
);
const pdpSectionPath = join(
  webSrcDir,
  'components/product/ProductOriginRegulatorySection.tsx'
);
const matchCardPath = join(
  webSrcDir,
  'components/inspect/OriginCatalogMatchCard.tsx'
);
const lookupPath = join(
  webSrcDir,
  'components/inspect/origin-catalog-lookup.ts'
);
const metaPath = join(webSrcDir, 'lib/product-origin-verify-meta.ts');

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

function makeTranslator(dict: Record<string, string>) {
  return (key: string): string => {
    const val = dict[key];
    assert.ok(typeof val === 'string', `Missing key: ${key}`);
    return val;
  };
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

const SAMPLE_ATTESTATION: ProductAttestationSummary = {
  attestationUid:
    '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c',
  chainId: 7979,
  schemaUid:
    '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001',
  evidenceBundleHash:
    '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8',
  txHash: '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f',
  verifierTier: 1,
  activeCertCount: 2,
  status: 'active',
  revokedAt: null,
  revocationReason: null,
  supersededByUid: null,
  expiresAt: '2028-12-19T00:00:00Z',
};

describe('LazyDosChainOriginVerifyDrawer & PDP/Inspect bundle boundary (DOS/Rate#4869)', () => {
  const lazySrc = readFileSync(lazyDrawerPath, 'utf8');
  const heavySrc = readFileSync(heavyDrawerPath, 'utf8');
  const pdpSrc = readFileSync(pdpSectionPath, 'utf8');
  const matchCardSrc = readFileSync(matchCardPath, 'utf8');
  const lookupSrc = readFileSync(lookupPath, 'utf8');
  const metaSrc = readFileSync(metaPath, 'utf8');
  const selfSrc = readFileSync(selfPath, 'utf8');

  it('enforces AST static import boundaries across LazyDosChainOriginVerifyDrawer, ProductOriginRegulatorySection, OriginCatalogMatchCard, and origin-catalog-lookup', () => {
    const lazyImports = collectRuntimeImports(lazySrc);
    const lazyStatic = lazyImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier)
      .sort();
    const lazyDynamic = lazyImports
      .filter((i) => i.isDynamic)
      .map((i) => i.specifier);

    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyDosChainOriginVerifyDrawer.tsx must be a client component'
    );
    assert.doesNotMatch(
      lazySrc,
      /next\/dynamic/,
      'LazyDosChainOriginVerifyDrawer.tsx must use React.lazy, not next/dynamic'
    );
    assert.match(lazySrc, /React\.lazy\(/);
    assert.match(lazySrc, /new AbortController\(\)/);
    assert.match(lazySrc, /autoOpenOnMount/);
    assert.match(
      lazySrc,
      /class DosChainOriginVerifyErrorBoundary extends Component/
    );
    assert.deepEqual(
      lazyStatic,
      ['@/lib/product-origin-verify-meta', 'react'],
      'LazyDosChainOriginVerifyDrawer.tsx must keep minimal static runtime imports'
    );
    assert.deepEqual(
      lazyDynamic,
      ['./DosChainOriginVerifyDrawer'],
      'LazyDosChainOriginVerifyDrawer.tsx must dynamically import only ./DosChainOriginVerifyDrawer'
    );

    // product-origin-verify-meta.ts must have zero runtime imports.
    assert.deepEqual(
      collectRuntimeImports(metaSrc),
      [],
      'product-origin-verify-meta.ts must have zero runtime imports'
    );

    const forbiddenStatic = [
      'product-origin-verify-client',
      'DosChainOriginVerifyDrawer',
      '@/components/ui/sheet',
      '@/components/ui/dialog',
    ];

    for (const [label, src] of [
      ['LazyDosChainOriginVerifyDrawer.tsx', lazySrc],
      ['ProductOriginRegulatorySection.tsx', pdpSrc],
      ['OriginCatalogMatchCard.tsx', matchCardSrc],
      ['origin-catalog-lookup.ts', lookupSrc],
    ] as const) {
      const staticSpecs = collectRuntimeImports(src)
        .filter((i) => !i.isDynamic)
        .map((i) => i.specifier);

      for (const spec of staticSpecs) {
        for (const forbidden of forbiddenStatic) {
          const isMatch =
            spec === forbidden ||
            spec.endsWith(`/${forbidden}`) ||
            (forbidden === 'DosChainOriginVerifyDrawer' &&
              /(?:^|\/)DosChainOriginVerifyDrawer$/.test(spec));
          assert.equal(
            isMatch,
            false,
            `${label} must never statically import ${forbidden} (got ${spec})`
          );
        }
      }
    }

    assert.match(pdpSrc, /<LazyDosChainOriginVerifyDrawer\b/);
    assert.doesNotMatch(pdpSrc, /<DosChainOriginVerifyDrawer\b/);
    assert.match(matchCardSrc, /<LazyDosChainOriginVerifyDrawer\b/);
    assert.doesNotMatch(matchCardSrc, /<DosChainOriginVerifyDrawer\b/);
    assert.match(heavySrc, /autoOpenOnMount/);

    // Code hygiene: zero em/en-dashes, zero 10-point ratings, zero legacy brand, zero console.*
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, src] of [
      ['LazyDosChainOriginVerifyDrawer.tsx', lazySrc],
      ['DosChainOriginVerifyDrawer.tsx', heavySrc],
      ['product-origin-verify-meta.ts', metaSrc],
      ['lazy-doschain-origin-verify-drawer.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must not contain em-dashes, en-dashes, or HTML dash entities`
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
          `${label} must not contain hardcoded hex colors`
        );
        assert.doesNotMatch(
          src,
          /\bconsole\.(?:log|debug|info|warn|error)\b/,
          `${label} must not log to console`
        );
      }
    }
  });

  it('maintains exact SSR badge-card markup parity across statuses, networks, tiers, compact mode, and locales with valid Tailwind classes', async () => {
    const labelsByLocale = {
      vi: buildDosChainVerifyLabels(
        makeTranslator(viMessages.productOrigin as Record<string, string>),
        'dosChain'
      ),
      en: buildDosChainVerifyLabels(
        makeTranslator(enMessages.productOrigin as Record<string, string>),
        'dosChain'
      ),
    } as const;

    const collectedClasses = new Set<string>();

    for (const locale of ['vi', 'en'] as const) {
      const labels = labelsByLocale[locale];
      for (const status of [
        'active',
        'regulatory_revoked',
        'superseded',
        'expired',
      ] as const) {
        for (const compact of [false, true] as const) {
          const chainId = status === 'expired' ? 3939 : 7979;
          const verifierTier =
            status === 'active' ? 1 : status === 'superseded' ? 2 : 3;
          const attestation: ProductAttestationSummary = {
            ...SAMPLE_ATTESTATION,
            status,
            chainId,
            verifierTier,
          };

          const lazyHtml = renderToStaticMarkup(
            React.createElement(LazyDosChainOriginVerifyDrawer, {
              attestation,
              labels,
              compact,
              locale,
            })
          );
          const lazyHydration1 = renderToString(
            React.createElement(LazyDosChainOriginVerifyDrawer, {
              attestation,
              labels,
              compact,
              locale,
            })
          );
          const lazyHydration2 = renderToString(
            React.createElement(LazyDosChainOriginVerifyDrawer, {
              attestation,
              labels,
              compact,
              locale,
            })
          );
          assert.equal(
            lazyHydration1,
            lazyHydration2,
            'LazyDosChainOriginVerifyDrawer SSR output must be deterministic'
          );

          const heavyHtml = renderToStaticMarkup(
            React.createElement(DosChainOriginVerifyDrawer, {
              attestation,
              labels,
              compact,
            })
          );
          // Strip the hidden <dialog> sheet element from heavy drawer HTML so
          // the visible badge-card DOM must match character-for-character.
          const heavyBadgeCardOnly = heavyHtml.replace(
            /<dialog\b[\s\S]*<\/dialog>/,
            ''
          );

          assert.equal(
            lazyHtml,
            heavyBadgeCardOnly,
            `[${locale}/${status}/compact=${String(compact)}] Lazy SSR badge card must match DosChainOriginVerifyDrawer badge card exactly`
          );

          assert.equal(
            lazyHtml.includes('<dialog'),
            false,
            'Lazy SSR facade must not emit the deferred <dialog> sheet'
          );

          for (const token of extractClassTokens(lazyHtml)) {
            collectedClasses.add(token);
          }
        }
      }
    }

    // Error & stale-chunk reload recovery markup classes
    for (const locale of ['vi', 'en'] as const) {
      const labels = labelsByLocale[locale];
      const firstErrHtml = renderToStaticMarkup(
        React.createElement(DosChainOriginBadgeCardShell, {
          attestation: SAMPLE_ATTESTATION,
          labels,
          locale,
          loadError: true,
          retryCount: 0,
        })
      );
      assert.match(firstErrHtml, /data-testid="doschain-origin-load-error"/);
      assert.match(firstErrHtml, /role="alert"/);
      assert.match(firstErrHtml, /data-testid="doschain-origin-retry-btn"/);
      assert.doesNotMatch(
        firstErrHtml,
        /data-testid="doschain-origin-reload-btn"/,
        'Reload button must stay hidden on first failure (retryCount === 0)'
      );
      for (const token of extractClassTokens(firstErrHtml)) {
        collectedClasses.add(token);
      }

      const secondErrHtml = renderToStaticMarkup(
        React.createElement(DosChainOriginBadgeCardShell, {
          attestation: SAMPLE_ATTESTATION,
          labels,
          locale,
          loadError: true,
          retryCount: 1,
        })
      );
      assert.match(
        secondErrHtml,
        /data-testid="doschain-origin-stale-chunk-hint"/
      );
      assert.match(secondErrHtml, /data-testid="doschain-origin-retry-btn"/);
      assert.match(secondErrHtml, /data-testid="doschain-origin-reload-btn"/);
      for (const token of extractClassTokens(secondErrHtml)) {
        collectedClasses.add(token);
      }
    }

    // Verify all Tailwind v4 utility classes compile cleanly.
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
    const compiler = await tw.compile('@import "tailwindcss/utilities.css";', {
      loadStylesheet: async (id, base) => {
        const resolved = require.resolve(id, { paths: [base || webSrcDir] });
        return {
          path: resolved,
          base: dirname(resolved),
          content: readFileSync(resolved, 'utf8'),
        };
      },
    });
    const css = compiler.build([...collectedClasses]);
    assert.match(css, /min-height:\s*38px/);
    assert.match(css, /border-radius:\s*var\(--rate-radius-btn\)/);
  });

  it('deduplicates concurrent drawer loads, clears rejected caches for retry, and guards stale pre-reset failures', async () => {
    const fakeModule = {
      default: DosChainOriginVerifyDrawer,
    } as typeof import('../DosChainOriginVerifyDrawer');

    let calls = 0;
    let shouldFail = true;
    let resolveSecond!: (mod: typeof fakeModule) => void;

    const loader = createRetryableOriginVerifyDrawerLoader(() => {
      calls += 1;
      if (shouldFail) {
        return Promise.reject(
          new Error('ChunkLoadError: DosChainOriginVerifyDrawer failed')
        );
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
      'Chunk rejection must discard the rejected React.lazy wrapper'
    );

    shouldFail = false;
    const p1 = loader.load();
    const p2 = loader.load();
    assert.equal(p1, p2, 'Concurrent loads must deduplicate');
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
    let resolveFresh!: (mod: typeof fakeModule) => void;
    let raceCalls = 0;
    const raceLoader = createRetryableOriginVerifyDrawerLoader(() => {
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
  });

  it('escalates DosChainOriginVerifyErrorBoundary to stale-chunk full-page reload recovery after retry', () => {
    const enLabels = buildDosChainVerifyLabels(
      makeTranslator(enMessages.productOrigin as Record<string, string>),
      'dosChain'
    );

    assert.equal(shouldOfferOriginVerifyFullPageReload(0), false);
    assert.equal(shouldOfferOriginVerifyFullPageReload(-1), false);
    assert.equal(shouldOfferOriginVerifyFullPageReload(NaN), false);
    assert.equal(shouldOfferOriginVerifyFullPageReload(1), true);
    assert.equal(shouldOfferOriginVerifyFullPageReload(2), true);

    let retryClicks = 0;
    let reloadClicks = 0;
    let capturedRetry: (() => void) | null = null;
    let capturedRetryCount = -1;

    const boundary = new DosChainOriginVerifyErrorBoundary({
      renderFallback: (retry, retryCount) => {
        capturedRetry = retry;
        capturedRetryCount = retryCount;
        return React.createElement(DosChainOriginBadgeCardShell, {
          attestation: SAMPLE_ATTESTATION,
          labels: enLabels,
          locale: 'en',
          loadError: true,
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
        'data-testid': 'live-origin-drawer',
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
    assert.match(normalHtml, /data-testid="live-origin-drawer"/);

    // 1st failure: retryCount = 0 -> retry button shown, reload button hidden.
    boundary.state = {
      ...boundary.state,
      ...DosChainOriginVerifyErrorBoundary.getDerivedStateFromError(),
    };
    const firstErrorHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.equal(capturedRetryCount, 0);
    assert.match(firstErrorHtml, /data-testid="doschain-origin-load-error"/);
    assert.match(firstErrorHtml, /data-testid="doschain-origin-retry-btn"/);
    assert.doesNotMatch(
      firstErrorHtml,
      /data-testid="doschain-origin-reload-btn"/
    );

    // Click retry -> clears error and increments retryCount to 1.
    assert.ok(capturedRetry !== null);
    (capturedRetry as () => void)();
    assert.equal(retryClicks, 1);
    assert.equal(boundary.state.hasError, false);
    assert.equal(boundary.state.retryCount, 1);

    // 2nd failure after retry -> retryCount = 1 -> reload button is now rendered.
    boundary.state = {
      ...boundary.state,
      ...DosChainOriginVerifyErrorBoundary.getDerivedStateFromError(),
    };
    const secondErrorElement = boundary.render() as React.ReactElement<{
      readonly onReload?: () => void;
    }>;
    const secondErrorHtml = renderToStaticMarkup(secondErrorElement);
    assert.equal(capturedRetryCount, 1);
    assert.match(secondErrorHtml, /data-testid="doschain-origin-retry-btn"/);
    assert.match(secondErrorHtml, /data-testid="doschain-origin-reload-btn"/);

    secondErrorElement.props.onReload?.();
    assert.equal(reloadClicks, 1);

    // triggerOriginVerifyFullPageReload safely calls window.location.reload().
    let windowReloads = 0;
    assert.equal(
      triggerOriginVerifyFullPageReload({
        location: {
          reload: () => {
            windowReloads += 1;
          },
        },
      }),
      true
    );
    assert.equal(windowReloads, 1);
    assert.equal(triggerOriginVerifyFullPageReload(undefined), false);
    assert.equal(
      triggerOriginVerifyFullPageReload({
        location: {
          reload: () => {
            throw new Error('blocked');
          },
        },
      }),
      false
    );
  });

  it('normalizes recovery locales and renders Czech (cs) stale-chunk recovery copy (DOS/Rate#4885)', () => {
    assert.equal(normalizeRecoveryLocale('vi'), 'vi');
    assert.equal(normalizeRecoveryLocale('vi-VN'), 'vi');
    assert.equal(normalizeRecoveryLocale('en'), 'en');
    assert.equal(normalizeRecoveryLocale('EN-us'), 'en');
    assert.equal(normalizeRecoveryLocale('cs'), 'cs');
    assert.equal(normalizeRecoveryLocale('cs-CZ'), 'cs');
    assert.equal(normalizeRecoveryLocale('fr'), 'vi');
    assert.equal(normalizeRecoveryLocale(''), 'vi');
    assert.equal(normalizeRecoveryLocale(null), 'vi');
    assert.equal(normalizeRecoveryLocale(undefined), 'vi');

    const enLabels = buildDosChainVerifyLabels(
      makeTranslator(enMessages.productOrigin as Record<string, string>),
      'dosChain'
    );

    const csReloadHtml = renderToStaticMarkup(
      React.createElement(DosChainOriginBadgeCardShell, {
        attestation: SAMPLE_ATTESTATION,
        labels: enLabels,
        locale: 'cs',
        loadError: true,
        retryCount: 1,
      })
    );
    assert.match(
      csReloadHtml,
      /data-testid="doschain-origin-stale-chunk-hint"/
    );
    assert.match(csReloadHtml, /Aplikace mohla být právě aktualizována/);
    assert.match(csReloadHtml, /Obnovit stránku/);
    assert.doesNotMatch(csReloadHtml, /Tải lại trang/);
    assert.doesNotMatch(csReloadHtml, /Reload page/);

    const csRegionHtml = renderToStaticMarkup(
      React.createElement(DosChainOriginBadgeCardShell, {
        attestation: SAMPLE_ATTESTATION,
        labels: enLabels,
        locale: 'cs-CZ',
        loadError: true,
        retryCount: 1,
      })
    );
    assert.match(csRegionHtml, /Obnovit stránku/);

    const unknownLocaleHtml = renderToStaticMarkup(
      React.createElement(DosChainOriginBadgeCardShell, {
        attestation: SAMPLE_ATTESTATION,
        labels: enLabels,
        locale: 'fr',
        loadError: true,
        retryCount: 1,
      })
    );
    assert.match(unknownLocaleHtml, /Tải lại trang/);
  });
});
