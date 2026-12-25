import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { Writable } from 'node:stream';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { pickClientMessages } from '../client-messages';
import * as listingPriceCurrency from '../listing-price-currency';
import * as logoImageUrl from '../logo-image-url';
import * as productGallery from '../product-gallery';
import * as rateDomainShell from '../rate-domain-shell';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
} from '../rate-domain-shell';
import {
  MAX_COMPARE_ITEMS,
  sanitizeTrayPriceVnd,
  sanitizeTraySlug,
  type CompareTrayItem,
} from '../../components/compare/compare-tray';
import {
  CANONICAL_TRAY_CATEGORIES,
  MAX_COMPARE_TRAY_ITEMS,
  hasCompareTraySlug,
  parseCompareTrayPresenceEntries,
  readCompareTrayPresenceEntries,
  sanitizeTrayPresenceName,
  sanitizeTrayPresenceSlug,
} from '../../components/compare/compare-tray-presence';
import CompareTrayBar, {
  CompareTrayBarErrorBoundary,
  buildCompareTrayHref,
  createRetryableModuleLoader,
  describeTrayChange,
  resolveCompareTrayPrimaryCategory,
  sanitizeTrayFinitePrice,
} from '../../components/compare/CompareTrayBar';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

const PUBLIC_ROUTES_4881 = [
  'app/[locale]/page.tsx',
  'app/[locale]/leaderboard/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'app/[locale]/deals/page.tsx',
  'app/[locale]/merchants/page.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
  'app/[locale]/inspect/page.tsx',
  'app/[locale]/watchlist/page.tsx',
  'app/[locale]/businesses/[slug]/page.tsx',
] as const;

const FULLY_DECOUPLED_PUBLIC_ROUTES = [
  'app/[locale]/page.tsx',
  'app/[locale]/leaderboard/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'app/[locale]/deals/page.tsx',
  'app/[locale]/merchants/page.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
  'app/[locale]/inspect/page.tsx',
  'app/[locale]/watchlist/page.tsx',
  'app/[locale]/businesses/[slug]/page.tsx',
] as const;

const LOCAL_EXTS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const;

interface ParsedModuleEdges {
  readonly isClient: boolean;
  readonly staticSpecifiers: readonly string[];
  readonly dynamicSpecifiers: readonly string[];
  readonly staticLocalTargets: readonly string[];
  readonly dynamicLocalTargets: readonly string[];
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveLocalScript(specifier: string, fromRel: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) {
    base = join(webSrcDir, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = resolve(webSrcDir, dirname(fromRel), specifier);
  } else {
    return null;
  }
  for (const ext of LOCAL_EXTS) {
    const candidate = base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const rel = relative(webSrcDir, candidate).replace(/\\/g, '/');
      if (!/\.[cm]?[jt]sx?$/i.test(rel)) return null;
      return rel;
    }
  }
  return null;
}

const parseCache = new Map<string, ParsedModuleEdges>();

function parseModuleEdges(relPath: string): ParsedModuleEdges {
  const cached = parseCache.get(relPath);
  if (cached) return cached;

  const source = readFileSync(join(webSrcDir, relPath), 'utf8');
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: relPath.endsWith('x'),
    decorators: false,
    dynamicImport: true,
  });

  let isClient = false;
  for (const stmt of ast.body) {
    if (
      isAstNode(stmt) &&
      stmt.type === 'ExpressionStatement' &&
      isAstNode(stmt.expression) &&
      stmt.expression.type === 'StringLiteral'
    ) {
      if (stmt.expression.value === 'use client') {
        isClient = true;
      }
    } else {
      break;
    }
  }

  const staticSpecifiers: string[] = [];
  const dynamicSpecifiers: string[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    if (node.type === 'ImportDeclaration') {
      const src = isAstNode(node.source) ? node.source.value : null;
      if (typeof src === 'string' && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some(
            (s) =>
              isAstNode(s) &&
              (s.type !== 'ImportSpecifier' || s.isTypeOnly !== true)
          );
        if (hasRuntime) staticSpecifiers.push(src);
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      const src = isAstNode(node.source) ? node.source.value : null;
      if (typeof src === 'string' && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) staticSpecifiers.push(src);
      }
      if (node.declaration) visit(node.declaration);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const src = isAstNode(node.source) ? node.source.value : null;
      if (typeof src === 'string' && node.typeOnly !== true) {
        staticSpecifiers.push(src);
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
          if (isDynamic) dynamicSpecifiers.push(expr.value);
          else staticSpecifiers.push(expr.value);
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue;
      visit(node[key]);
    }
  };

  visit(ast.body);

  const staticLocalTargets = staticSpecifiers
    .map((spec) => resolveLocalScript(spec, relPath))
    .filter((target): target is string => target !== null);
  const dynamicLocalTargets = dynamicSpecifiers
    .map((spec) => resolveLocalScript(spec, relPath))
    .filter((target): target is string => target !== null);

  const info: ParsedModuleEdges = {
    isClient,
    staticSpecifiers,
    dynamicSpecifiers,
    staticLocalTargets,
    dynamicLocalTargets,
  };
  parseCache.set(relPath, info);
  return info;
}

function collectRouteClientEntries(routeRel: string): readonly string[] {
  const seen = new Set<string>();
  const clientEntries = new Set<string>();
  const stack: string[] = [routeRel];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const info = parseModuleEdges(current);
    if (info.isClient) {
      clientEntries.add(current);
      continue;
    }
    for (const next of info.staticLocalTargets) {
      stack.push(next);
    }
  }
  return Array.from(clientEntries).sort();
}

function findStaticPaths(startRel: string, targetRel: string): string[] {
  const paths: string[] = [];
  const stack: Array<readonly [string, readonly string[]]> = [
    [startRel, [startRel]],
  ];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const [current, chain] = stack.pop()!;
    if (current === targetRel) {
      paths.push(chain.join(' -> '));
      continue;
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const info = parseModuleEdges(current);
    for (const next of info.staticLocalTargets) {
      stack.push([next, [...chain, next]]);
    }
  }
  return paths;
}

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

function renderStreamAsync(node: React.ReactElement): Promise<string> {
  return new Promise<string>((resolveHtml, rejectHtml) => {
    const chunks: Buffer[] = [];
    const writable = new Writable({
      write(chunk, _encoding, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        cb();
      },
      final(cb) {
        resolveHtml(Buffer.concat(chunks).toString('utf8'));
        cb();
      },
    });
    const { pipe } = renderToPipeableStream(node, {
      onAllReady() {
        pipe(writable);
      },
      onError(err) {
        rejectHtml(err);
      },
    });
  });
}

describe('DOS/Rate#4881: ProductImage & CompareTrayBar decoupling from rate-domain-shell', () => {
  it('keeps logo-image-url.ts dependency-free, re-exported by product-gallery.ts, and imported directly by ProductImage.tsx', () => {
    const logoInfo = parseModuleEdges('lib/logo-image-url.ts');
    assert.deepEqual(
      logoInfo.staticSpecifiers,
      [],
      'lib/logo-image-url.ts must have zero static runtime imports'
    );
    assert.deepEqual(
      logoInfo.dynamicSpecifiers,
      [],
      'lib/logo-image-url.ts must have zero dynamic imports'
    );

    const productImageInfo = parseModuleEdges(
      'components/elementary/ProductImage.tsx'
    );
    assert.ok(
      productImageInfo.staticSpecifiers.includes('@/lib/logo-image-url'),
      'ProductImage.tsx must import isLikelyLogoImageUrl directly from @/lib/logo-image-url'
    );
    assert.equal(
      productImageInfo.staticLocalTargets.includes('lib/product-gallery.ts'),
      false,
      'ProductImage.tsx must not import lib/product-gallery.ts'
    );
    assert.deepEqual(
      findStaticPaths(
        'components/elementary/ProductImage.tsx',
        'lib/rate-domain-shell.ts'
      ),
      [],
      'ProductImage.tsx must have zero eager paths to lib/rate-domain-shell.ts'
    );

    // Backwards-compatible re-export with strict reference identity.
    assert.equal(
      productGallery.isLikelyLogoImageUrl,
      logoImageUrl.isLikelyLogoImageUrl
    );
    assert.equal(logoImageUrl.isLikelyLogoImageUrl('/img/logos/acb.png'), true);
    assert.equal(
      logoImageUrl.isLikelyLogoImageUrl('https://cdn.example.com/mark.svg?v=1'),
      true
    );
    assert.equal(
      logoImageUrl.isLikelyLogoImageUrl(
        'https://cdn.example.com/apple-touch-icon.png'
      ),
      true
    );
    assert.equal(
      logoImageUrl.isLikelyLogoImageUrl(
        'https://cdn.example.com/hotel-lobby.webp'
      ),
      false
    );
    assert.equal(logoImageUrl.isLikelyLogoImageUrl(null), false);
    assert.equal(logoImageUrl.isLikelyLogoImageUrl(''), false);
  });

  it('keeps CompareTrayBar.tsx statically decoupled from compare-tray.ts and rate-domain-shell.ts across all 9 public routes', () => {
    const hasItemsInfo = parseModuleEdges(
      'components/compare/compare-tray-has-items.ts'
    );
    assert.deepEqual(
      [...hasItemsInfo.staticSpecifiers].sort(),
      ['@/lib/client-guards'],
      'compare-tray-has-items.ts must only import zero-domain @/lib/client-guards'
    );
    for (const forbidden of [
      'lib/master-category-slug.ts',
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
    ] as const) {
      assert.deepEqual(
        findStaticPaths(
          'components/compare/CompareTraySkipLink.tsx',
          forbidden
        ),
        [],
        `CompareTraySkipLink.tsx must have zero transitive reachability to ${forbidden}`
      );
    }

    const presenceInfo = parseModuleEdges(
      'components/compare/compare-tray-presence.ts'
    );
    assert.deepEqual(
      [...presenceInfo.staticSpecifiers].sort(),
      [
        './compare-tray-has-items',
        '@/lib/client-guards',
        '@/lib/master-category-slug',
      ],
      'compare-tray-presence.ts must only import zero-domain ./compare-tray-has-items, @/lib/client-guards, and @/lib/master-category-slug'
    );
    for (const forbidden of [
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
    ] as const) {
      assert.deepEqual(
        findStaticPaths(
          'components/compare/compare-tray-presence.ts',
          forbidden
        ),
        [],
        `compare-tray-presence.ts must have zero transitive reachability to ${forbidden}`
      );
    }

    const trayBarInfo = parseModuleEdges(
      'components/compare/CompareTrayBar.tsx'
    );
    assert.ok(
      trayBarInfo.staticSpecifiers.includes('./compare-tray-presence'),
      'CompareTrayBar.tsx must gate on ./compare-tray-presence'
    );
    assert.ok(
      trayBarInfo.dynamicSpecifiers.includes('./CompareTrayBarContent'),
      'CompareTrayBar.tsx must lazily import ./CompareTrayBarContent'
    );
    assert.ok(
      trayBarInfo.dynamicSpecifiers.includes('./compare-tray'),
      'CompareTrayBar.tsx must lazily import ./compare-tray'
    );
    assert.deepEqual(
      findStaticPaths(
        'components/compare/CompareTrayBar.tsx',
        'components/compare/compare-tray.ts'
      ),
      [],
      'CompareTrayBar.tsx must have zero static paths to compare-tray.ts'
    );
    assert.deepEqual(
      findStaticPaths(
        'components/compare/CompareTrayBar.tsx',
        'lib/rate-domain-shell.ts'
      ),
      [],
      'CompareTrayBar.tsx must have zero static paths to rate-domain-shell.ts'
    );

    for (const route of PUBLIC_ROUTES_4881) {
      const clientEntries = collectRouteClientEntries(route);
      for (const targetEntry of [
        'components/elementary/ProductImage.tsx',
        'components/compare/CompareTrayBar.tsx',
      ] as const) {
        if (!clientEntries.includes(targetEntry)) continue;
        assert.deepEqual(
          findStaticPaths(targetEntry, 'lib/rate-domain-shell.ts'),
          [],
          `${route}: ${targetEntry} must not reach lib/rate-domain-shell.ts eagerly`
        );
        assert.deepEqual(
          findStaticPaths(targetEntry, 'components/compare/compare-tray.ts'),
          [],
          `${route}: ${targetEntry} must not reach compare-tray.ts eagerly`
        );
      }
    }

    assert.deepEqual(
      FULLY_DECOUPLED_PUBLIC_ROUTES,
      PUBLIC_ROUTES_4881,
      'all 9/9 public routes (including Home /) must be in FULLY_DECOUPLED_PUBLIC_ROUTES (DOS/Rate#4894)'
    );

    const decoupledTargets = [
      'lib/rate-domain-shell.ts',
      'components/compare/compare-tray.ts',
      'components/watchlist/watchlist-store.ts',
    ] as const;

    for (const route of FULLY_DECOUPLED_PUBLIC_ROUTES) {
      const clientEntries = collectRouteClientEntries(route);
      for (const target of decoupledTargets) {
        const eagerPaths: string[] = [];
        for (const entry of clientEntries) {
          eagerPaths.push(...findStaticPaths(entry, target));
        }
        assert.deepEqual(
          eagerPaths,
          [],
          `${route} must have zero eager client paths to ${target}`
        );
      }
    }

    // Backwards-compatible re-export identity and canonical category parity (DOS/Rate#4894).
    assert.equal(
      rateDomainShell.resolveListingPriceCurrency,
      listingPriceCurrency.resolveListingPriceCurrency
    );
    assert.deepEqual(
      Array.from(CANONICAL_TRAY_CATEGORIES).sort(),
      Array.from(ALL_CANONICAL_CATEGORY_SLUGS).sort(),
      'CANONICAL_TRAY_CATEGORIES must stay in exact lockstep with ALL_CANONICAL_CATEGORY_SLUGS'
    );
    assert.equal(
      hasCompareTraySlug('pixel-9', {
        getItem: () =>
          JSON.stringify([{ slug: 'pixel-9', name: 'Google Pixel 9' }]),
      }),
      true
    );
  });

  it('preserves helper parity with compare-tray.ts and rate-domain-shell.ts without importing them eagerly', () => {
    assert.equal(MAX_COMPARE_TRAY_ITEMS, MAX_COMPARE_ITEMS);

    // Price sanitization parity including MAX_VALID_VND_PRICE boundary.
    const priceSamples: readonly unknown[] = [
      0,
      -0,
      -50_000,
      1,
      25_990_000,
      MAX_VALID_VND_PRICE,
      MAX_VALID_VND_PRICE + 1,
      9_000_000_000,
      ' 25990000 ',
      '6.25',
      '0x1000',
      '25\n990000',
      '25\u0000990000',
      '\uD800',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
    ];
    for (const sample of priceSamples) {
      for (const currency of [undefined, 'VND', 'PCT'] as const) {
        assert.equal(
          sanitizeTrayFinitePrice(sample, currency),
          sanitizeTrayPriceVnd(sample, currency),
          `sanitizeTrayFinitePrice parity failed for ${String(sample)} (${String(currency)})`
        );
      }
    }

    // Slug sanitization parity.
    for (const sample of [
      '  iPhone 16 Pro  ',
      '__proto__',
      'constructor',
      'prototype',
      'Galaxy\u0000S25',
      '\uD800\u0000\uDC00',
      '',
    ]) {
      assert.equal(sanitizeTrayPresenceSlug(sample), sanitizeTraySlug(sample));
    }

    // Every canonical category slug in rate-domain-shell.ts is recognized by
    // CompareTrayBar's lightweight category resolver.
    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      const item: CompareTrayItem = {
        slug: `sample-${slug}`,
        name: `Sample ${slug}`,
        brand: 'Rate',
        thumbnail: null,
        min_price: 0,
        categorySlug: slug,
      };
      assert.equal(
        resolveCompareTrayPrimaryCategory([item]),
        slug,
        `resolveCompareTrayPrimaryCategory must recognize canonical slug ${slug}`
      );
      assert.equal(
        buildCompareTrayHref([item]),
        `/compare?cat=${encodeURIComponent(slug)}&slugs=${encodeURIComponent(`sample-${slug}`)}`
      );

      // Also verify locale-prefixed categoryPath resolution.
      const fromPathItem: CompareTrayItem = {
        slug: `path-${slug}`,
        name: `Path ${slug}`,
        brand: 'Rate',
        thumbnail: null,
        min_price: 0,
        categoryPath: `/vi/${slug}/path-${slug}`,
      };
      assert.equal(
        resolveCompareTrayPrimaryCategory([fromPathItem]),
        slug,
        `resolveCompareTrayPrimaryCategory must parse /vi/${slug}/...`
      );
    }

    // Items missing both categorySlug and categoryPath fall back to 'smartphones'
    // without importing rate-domain-shell keyword heuristics.
    assert.equal(
      resolveCompareTrayPrimaryCategory([
        {
          slug: 'untyped-item',
          name: 'Untyped Item',
          brand: '',
          thumbnail: null,
          min_price: 0,
        },
      ]),
      'smartphones'
    );
    assert.equal(
      buildCompareTrayHref([
        {
          slug: 'untyped-item',
          name: 'Untyped Item',
          brand: '',
          thumbnail: null,
          min_price: 0,
        },
      ]),
      '/compare?cat=smartphones&slugs=untyped-item'
    );

    // Mixed categories filter to primary category and cap at 4 unique slugs.
    assert.equal(
      buildCompareTrayHref([
        {
          slug: 'a',
          name: 'A',
          brand: '',
          thumbnail: null,
          min_price: 0,
          categorySlug: 'earbuds',
        },
        {
          slug: 'b',
          name: 'B',
          brand: '',
          thumbnail: null,
          min_price: 0,
          categorySlug: 'smartphones',
        },
        {
          slug: 'c',
          name: 'C',
          brand: '',
          thumbnail: null,
          min_price: 0,
          categorySlug: 'earbuds',
        },
      ]),
      '/compare?cat=earbuds&slugs=a,c'
    );
  });

  it('parses presence entries safely and supports retryable dynamic loading + error boundary recovery', async () => {
    assert.deepEqual(
      parseCompareTrayPresenceEntries(
        JSON.stringify([
          null,
          { slug: '__proto__', name: 'Bad' },
          { slug: 'iphone-16', name: 'iPhone 16' },
          { slug: 'iphone-16', name: 'Duplicate' },
          { slug: 'galaxy-s25', name: 'Galaxy S25' },
        ])
      ),
      [
        { slug: 'iphone-16', name: 'iPhone 16' },
        { slug: 'galaxy-s25', name: 'Galaxy S25' },
      ]
    );
    assert.equal(sanitizeTrayPresenceName('  Phone\u0000 Pro  '), 'Phone Pro');
    assert.deepEqual(readCompareTrayPresenceEntries(null), []);
    assert.deepEqual(
      readCompareTrayPresenceEntries({
        getItem: () =>
          JSON.stringify([{ slug: 'pixel-9', name: 'Google Pixel 9' }]),
      }),
      [{ slug: 'pixel-9', name: 'Google Pixel 9' }]
    );

    // describeTrayChange accepts CompareTrayPresenceEntry baseline directly.
    assert.deepEqual(
      describeTrayChange(
        [{ slug: 'a', name: 'Alpha' }],
        [
          { slug: 'a', name: 'Alpha' },
          { slug: 'b', name: 'Beta' },
        ]
      ),
      { key: 'trayAnnounceAdded', name: 'Beta' }
    );
    assert.deepEqual(describeTrayChange([{ slug: 'a', name: 'Alpha' }], []), {
      key: 'trayAnnounceCleared',
      name: '',
    });

    // Retryable module loader recovers after transient chunk error and caches success.
    let attempts = 0;
    const loader = createRetryableModuleLoader(() => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('SyncChunkError: immediate throw');
      }
      if (attempts === 2) {
        return Promise.reject(new Error('ChunkLoadError: stale chunk'));
      }
      return Promise.resolve({ ok: true, attempt: attempts });
    });
    await assert.rejects(loader(), /SyncChunkError/);
    await assert.rejects(loader(), /ChunkLoadError/);
    const [first, second] = await Promise.all([loader(), loader()]);
    assert.deepEqual(first, { ok: true, attempt: 3 });
    assert.equal(first, second);
    const third = await loader();
    assert.equal(third, first);
    assert.equal(attempts, 3);

    // ErrorBoundary renders null on error and invokes onChunkError safely.
    assert.deepEqual(CompareTrayBarErrorBoundary.getDerivedStateFromError(), {
      hasError: true,
    });
    let callbackCount = 0;
    const boundary = new CompareTrayBarErrorBoundary({
      onChunkError: () => {
        callbackCount += 1;
        throw new Error('swallowed callback failure');
      },
      children: React.createElement('span', null, 'ok'),
    });
    assert.ok(boundary.render());
    boundary.componentDidCatch();
    assert.equal(callbackCount, 1);
    boundary.state = { hasError: true };
    assert.equal(boundary.render(), null);
  });

  it('keeps empty aria-live region mounted when initialItems is absent or empty and renders lazy content when populated', async () => {
    for (const [locale, fullMessages] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const sharedMessages = pickClientMessages(
        fullMessages as unknown as Record<string, unknown>
      );
      for (const props of [{}, { initialItems: [] }] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: sharedMessages,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(CompareTrayBar, props)
            )
          )
        );
        assert.match(html, /role="status"/);
        assert.match(html, /aria-live="polite"/);
        assert.match(html, /data-testid="compare-tray-status"/);
        assert.equal(html.includes('data-testid="compare-tray-bar"'), false);
      }

      const populatedHtml = await renderStreamAsync(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: sharedMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(CompareTrayBar, {
              initialItems: [
                {
                  slug: 'iphone-16-pro',
                  name: 'iPhone 16 Pro',
                  brand: 'Apple',
                  thumbnail: null,
                  min_price: 28_990_000,
                  categorySlug: 'smartphones',
                },
              ],
            })
          )
        )
      );
      assert.match(populatedHtml, /data-testid="compare-tray-status"/);
      assert.match(populatedHtml, /data-testid="compare-tray-bar"/);
      assert.match(populatedHtml, /iPhone 16 Pro/);
    }
  });

  it('enforces hygiene rules across all modified files (zero em/en-dashes, zero legacy brand)', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const files = [
      'lib/logo-image-url.ts',
      'lib/product-gallery.ts',
      'components/elementary/ProductImage.tsx',
      'components/compare/compare-tray-has-items.ts',
      'components/compare/compare-tray-presence.ts',
      'components/compare/CompareTrayBar.tsx',
      'lib/__tests__/public-routes-domain-shell-decoupling-4881.test.ts',
    ] as const;
    for (const rel of files) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        forbiddenBrandRe.test(src),
        false,
        `${rel} must not contain legacy brand name`
      );
    }
  });
});
