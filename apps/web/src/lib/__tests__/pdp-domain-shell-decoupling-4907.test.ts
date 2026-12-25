import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import { createRetryableModuleLoader } from '../client-guards';
import * as placeCategorySlugs from '../place-category-slugs';
import * as productGallery from '../product-gallery';
import * as rateDomainShell from '../rate-domain-shell';
import {
  COMPARE_TRAY_STORAGE_KEY,
  hasCompareTraySlug,
} from '../../components/compare/compare-tray-presence';
import {
  executeMobileDockCompareToggle,
  executeMobileDockWatchToggle,
} from '../../components/product/MobileQuickDock';
import {
  MAX_VALID_VND_PRICE as PRESENCE_MAX_VALID_VND_PRICE,
  MIN_WATCHLIST_TARGET_PRICE as PRESENCE_MIN_TARGET_PRICE,
  MIN_WATCHLIST_TARGET_PRICE_PCT as PRESENCE_MIN_TARGET_PRICE_PCT,
  WATCHLIST_STORAGE_KEY,
  computeWatchlistPresenceTargetPrice,
  hasWatchlistSlug,
  parseWatchlistPresenceTargetEntry,
  readWatchlistPresenceItem,
  sanitizeWatchlistPresencePrice,
} from '../../components/watchlist/watchlist-presence';
import {
  MIN_WATCHLIST_TARGET_PRICE,
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  sanitizeWatchlistPrice,
} from '../../components/watchlist/watchlist-store';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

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

  const info: ParsedModuleEdges = {
    isClient,
    staticSpecifiers,
    dynamicSpecifiers,
    staticLocalTargets: staticSpecifiers
      .map((spec) => resolveLocalScript(spec, relPath))
      .filter((target): target is string => target !== null),
    dynamicLocalTargets: dynamicSpecifiers
      .map((spec) => resolveLocalScript(spec, relPath))
      .filter((target): target is string => target !== null),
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

function withMockWindow(
  seed: Record<string, string>,
  fn: (ctx: {
    store: Map<string, string>;
    dispatch: (event: Event) => void;
  }) => void | Promise<void>
): Promise<void> {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const store = new Map<string, string>(Object.entries(seed));
  const activeListeners = new Map<string, Set<EventListener>>();

  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        return store.has(key) ? (store.get(key) ?? null) : null;
      },
      setItem(key: string, value: string) {
        store.set(key, String(value));
      },
      removeItem(key: string) {
        store.delete(key);
      },
    },
    addEventListener(type: string, listener: EventListener) {
      let set = activeListeners.get(type);
      if (!set) {
        set = new Set();
        activeListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      activeListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      const listeners = Array.from(activeListeners.get(event.type) ?? []);
      for (const listener of listeners) {
        listener(event);
      }
      return true;
    },
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  return Promise.resolve()
    .then(() =>
      fn({
        store,
        dispatch: (event) => mockWindow.dispatchEvent(event),
      })
    )
    .finally(() => {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    });
}

describe('DOS/Rate#4907: PDP detail route decoupling from rate-domain-shell and stores', () => {
  it('enforces zero eager client paths from [locale]/smartphones/[slug]/page.tsx to domain shells and stores', () => {
    const pdpRoute = 'app/[locale]/smartphones/[slug]/page.tsx';
    const clientEntries = collectRouteClientEntries(pdpRoute);
    assert.ok(
      clientEntries.includes('components/product/ProductHeroGallery.tsx'),
      'PDP route must include ProductHeroGallery client entry'
    );
    assert.ok(
      clientEntries.includes('components/product/MobileQuickDock.tsx'),
      'PDP route must include MobileQuickDock client entry'
    );
    assert.ok(
      clientEntries.includes('components/watchlist/PriceWatchButton.tsx'),
      'PDP route must include PriceWatchButton client entry'
    );

    const forbiddenTargets = [
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'components/compare/compare-tray.ts',
      'components/watchlist/watchlist-store.ts',
    ] as const;

    for (const target of forbiddenTargets) {
      const eagerPaths: string[] = [];
      for (const entry of clientEntries) {
        eagerPaths.push(...findStaticPaths(entry, target));
      }
      assert.deepEqual(
        eagerPaths,
        [],
        `${pdpRoute} must have zero eager client paths to ${target}`
      );
    }
  });

  it('keeps place-category-slugs.ts zero-dependency, re-exported by rate-domain-shell.ts, and used by product-gallery.ts', () => {
    const placeModuleInfo = parseModuleEdges('lib/place-category-slugs.ts');
    assert.deepEqual(placeModuleInfo.staticSpecifiers, []);
    assert.deepEqual(placeModuleInfo.dynamicSpecifiers, []);

    const galleryInfo = parseModuleEdges('lib/product-gallery.ts');
    assert.ok(galleryInfo.staticSpecifiers.includes('./place-category-slugs'));
    assert.deepEqual(
      findStaticPaths('lib/product-gallery.ts', 'lib/rate-domain-shell.ts'),
      []
    );

    // Backwards-compatible re-export identity on rate-domain-shell.ts
    assert.equal(
      rateDomainShell.isPlaceCategorySlug,
      placeCategorySlugs.isPlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isWaveE4PlaceCategorySlug,
      placeCategorySlugs.isWaveE4PlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isWaveE5PlaceCategorySlug,
      placeCategorySlugs.isWaveE5PlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isRealEstatePlaceCategorySlug,
      placeCategorySlugs.isRealEstatePlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isBankBranchPlaceCategorySlug,
      placeCategorySlugs.isBankBranchPlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isHospitalClinicPlaceCategorySlug,
      placeCategorySlugs.isHospitalClinicPlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.isSchoolPlaceCategorySlug,
      placeCategorySlugs.isSchoolPlaceCategorySlug
    );
    assert.equal(
      rateDomainShell.WAVE_E4_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.WAVE_E4_PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E5_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.WAVE_E5_PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.REAL_ESTATE_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.REAL_ESTATE_PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.BANK_BRANCH_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.BANK_BRANCH_PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.PLACE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.SCHOOL_PLACE_CATEGORY_SLUGS,
      placeCategorySlugs.SCHOOL_PLACE_CATEGORY_SLUGS
    );

    // Functional checks
    for (const slug of placeCategorySlugs.PLACE_CATEGORY_SLUGS) {
      assert.equal(placeCategorySlugs.isPlaceCategorySlug(slug), true);
      assert.equal(productGallery.isPlaceHeroCover(slug), true);
    }
    for (const nonPlace of [
      'smartphones',
      'laptops',
      'bank-savings',
      'banks',
      'chains',
      '__proto__',
      null,
      undefined,
    ]) {
      assert.equal(placeCategorySlugs.isPlaceCategorySlug(nonPlace), false);
    }
    assert.equal(productGallery.isPlaceHeroCover('smartphones'), false);
    assert.equal(productGallery.isPlaceHeroCover('smartphones', 'place'), true);
  });

  it('keeps MobileQuickDock.tsx and PriceWatchButton.tsx decoupled and verifies watchlist-presence price/target parity', () => {
    const dockInfo = parseModuleEdges('components/product/MobileQuickDock.tsx');
    assert.ok(
      dockInfo.staticSpecifiers.includes('@/lib/listing-price-currency')
    );
    assert.ok(
      dockInfo.staticSpecifiers.includes(
        '@/components/compare/compare-tray-presence'
      )
    );
    assert.ok(
      dockInfo.staticSpecifiers.includes(
        '@/components/watchlist/watchlist-presence'
      )
    );
    assert.ok(
      dockInfo.dynamicSpecifiers.includes('@/components/compare/compare-tray')
    );
    assert.ok(
      dockInfo.dynamicSpecifiers.includes(
        '@/components/watchlist/watchlist-store'
      )
    );
    assert.deepEqual(
      findStaticPaths(
        'components/product/MobileQuickDock.tsx',
        'lib/rate-domain-shell.ts'
      ),
      []
    );

    const priceWatchInfo = parseModuleEdges(
      'components/watchlist/PriceWatchButton.tsx'
    );
    assert.ok(priceWatchInfo.staticSpecifiers.includes('./watchlist-presence'));
    assert.deepEqual(
      findStaticPaths(
        'components/watchlist/PriceWatchButton.tsx',
        'lib/rate-domain-shell.ts'
      ),
      []
    );
    assert.deepEqual(
      findStaticPaths(
        'components/watchlist/PriceWatchButton.tsx',
        'components/watchlist/watchlist-store.ts'
      ),
      []
    );

    // Exact parity between watchlist-presence helpers and watchlist-store/rate-domain-shell
    assert.equal(
      PRESENCE_MAX_VALID_VND_PRICE,
      rateDomainShell.MAX_VALID_VND_PRICE
    );
    assert.equal(PRESENCE_MIN_TARGET_PRICE, MIN_WATCHLIST_TARGET_PRICE);
    assert.equal(PRESENCE_MIN_TARGET_PRICE_PCT, MIN_WATCHLIST_TARGET_PRICE_PCT);

    const priceSamples: readonly unknown[] = [
      0,
      -0,
      -100,
      5.456,
      850_000,
      22_990_000.6,
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomainShell.MAX_VALID_VND_PRICE + 1,
      '18500000',
      '6.25',
      '0x100',
      '18\u0000500000',
      '\uD800',
      Number.NaN,
      null,
      undefined,
    ];
    for (const sample of priceSamples) {
      for (const currency of [undefined, 'VND', 'PCT'] as const) {
        assert.equal(
          sanitizeWatchlistPresencePrice(sample, currency),
          sanitizeWatchlistPrice(sample, currency),
          `sanitizeWatchlistPresencePrice parity failed for ${String(sample)} (${String(currency)})`
        );
        for (const pct of [5, 10, 0, 99, Number.NaN]) {
          assert.equal(
            computeWatchlistPresenceTargetPrice(sample, pct, currency),
            computeWatchlistTargetPrice(sample, pct, currency),
            `computeWatchlistPresenceTargetPrice parity failed for ${String(sample)} / ${String(pct)} (${String(currency)})`
          );
        }
      }
    }

    // parseWatchlistPresenceTargetEntry & readWatchlistPresenceItem
    const rawList = JSON.stringify([
      {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        targetPrice: 24_500_000,
        currency: 'VND',
      },
      {
        slug: 'vcb-savings-12m',
        name: 'VCB 12M',
        categoryPath: '/bank-savings/vcb-savings-12m',
        targetPrice: '5.35',
      },
    ]);
    assert.deepEqual(
      parseWatchlistPresenceTargetEntry(rawList, 'iphone-16-pro'),
      {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        targetPrice: 24_500_000,
        currency: 'VND',
      }
    );
    assert.deepEqual(
      parseWatchlistPresenceTargetEntry(rawList, 'vcb-savings-12m'),
      {
        slug: 'vcb-savings-12m',
        name: 'VCB 12M',
        targetPrice: 5.35,
        currency: 'PCT',
      }
    );
    assert.equal(parseWatchlistPresenceTargetEntry(rawList, 'missing'), null);
    assert.deepEqual(
      readWatchlistPresenceItem('iphone-16-pro', 'VND', {
        getItem: (key: string) =>
          key === WATCHLIST_STORAGE_KEY ? rawList : null,
      }),
      {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        targetPrice: 24_500_000,
        currency: 'VND',
      }
    );
  });

  it('supports retryable lazy toggles and cross-tab concurrency safety in MobileQuickDock', async () => {
    await withMockWindow({}, async ({ store }) => {
      const dockItem = {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        brand: 'Apple',
        thumbnail: null,
        min_price: 28_990_000,
        currency: 'VND' as const,
        categoryPath: '/smartphones',
      };

      // Retryable compare loader recovers after transient chunk error
      let compareAttempts = 0;
      const retryCompareLoader = createRetryableModuleLoader(async () => {
        compareAttempts += 1;
        if (compareAttempts === 1) {
          throw new Error('ChunkLoadError: compare-tray offline');
        }
        return import('../../components/compare/compare-tray');
      });

      const failedCompare = await executeMobileDockCompareToggle({
        item: dockItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        desiredSelected: true,
        loadCompareTray: retryCompareLoader,
      });
      assert.deepEqual(failedCompare, {
        nextSelected: false,
        limitReached: false,
        rolledBack: true,
      });

      const okCompare = await executeMobileDockCompareToggle({
        item: dockItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        desiredSelected: true,
        loadCompareTray: retryCompareLoader,
      });
      assert.deepEqual(okCompare, {
        nextSelected: true,
        limitReached: false,
        rolledBack: false,
      });
      assert.equal(compareAttempts, 2);
      assert.equal(hasCompareTraySlug('iphone-16-pro'), true);
      assert.ok(store.has(COMPARE_TRAY_STORAGE_KEY));

      // Cross-tab compare add during chunk load stays idempotent (never flips)
      const realTray = await import('../../components/compare/compare-tray');
      let dockToggleCalls = 0;
      const idempotentDockCompare = await executeMobileDockCompareToggle({
        item: dockItem,
        safeSlug: 'iphone-16-pro',
        baseSelected: false,
        desiredSelected: true,
        loadCompareTray: async () => ({
          getCompareTray: realTray.getCompareTray,
          toggleCompareTrayItem: (it) => {
            dockToggleCalls += 1;
            return realTray.toggleCompareTrayItem(it);
          },
        }),
      });
      assert.equal(dockToggleCalls, 0);
      assert.deepEqual(idempotentDockCompare, {
        nextSelected: true,
        limitReached: false,
        rolledBack: false,
      });

      // Watch toggle rolls back cleanly on chunk load failure
      const failedWatch = await executeMobileDockWatchToggle({
        item: dockItem,
        activeItem: dockItem,
        safeWatchSlug: 'iphone-16-pro',
        baseWatched: false,
        desiredWatched: true,
        loadStore: () => Promise.reject(new Error('ChunkLoadError: offline')),
      });
      assert.deepEqual(failedWatch, {
        nextWatched: false,
        rolledBack: true,
      });

      // Watch toggle preserves custom targetPrice saved in another tab during chunk load
      const realWatchlist =
        await import('../../components/watchlist/watchlist-store');
      let upsertCalls = 0;
      const customTarget = 22_200_000;
      const watchOutcome = await executeMobileDockWatchToggle({
        item: dockItem,
        activeItem: dockItem,
        safeWatchSlug: 'iphone-16-pro',
        baseWatched: false,
        desiredWatched: true,
        loadStore: async () => {
          store.set(
            WATCHLIST_STORAGE_KEY,
            JSON.stringify([
              {
                slug: 'iphone-16-pro',
                name: 'iPhone 16 Pro',
                brand: 'Apple',
                categoryPath: '/smartphones',
                thumbnail: null,
                priceWhenAdded: 28_990_000,
                targetPrice: customTarget,
                currency: 'VND',
                addedAt: '2026-12-25T00:00:00.000Z',
              },
            ])
          );
          return {
            computeWatchlistTargetPrice:
              realWatchlist.computeWatchlistTargetPrice,
            getWatchlist: realWatchlist.getWatchlist,
            removeWatchlistItem: realWatchlist.removeWatchlistItem,
            sanitizeWatchlistPrice: realWatchlist.sanitizeWatchlistPrice,
            upsertWatchlistItem: (entry) => {
              upsertCalls += 1;
              return realWatchlist.upsertWatchlistItem(entry);
            },
          };
        },
      });
      assert.equal(upsertCalls, 0);
      assert.deepEqual(watchOutcome, {
        nextWatched: true,
        rolledBack: false,
      });
      assert.equal(hasWatchlistSlug('iphone-16-pro'), true);
      assert.equal(
        readWatchlistPresenceItem('iphone-16-pro', 'VND')?.targetPrice,
        customTarget
      );
    });
  });

  it('enforces hygiene rules across all modified files (zero em/en-dashes, zero ten-point scores, zero legacy brand)', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    const productionFiles = [
      'lib/place-category-slugs.ts',
      'lib/product-gallery.ts',
      'components/product/MobileQuickDock.tsx',
      'components/watchlist/PriceWatchButton.tsx',
      'components/compare/compare-tray-presence.ts',
      'components/watchlist/watchlist-presence.ts',
      'components/compare/CompareQuickToggle.tsx',
      'components/watchlist/WatchlistQuickToggle.tsx',
    ] as const;
    const files = [
      ...productionFiles,
      'lib/__tests__/pdp-domain-shell-decoupling-4907.test.ts',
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
        `${rel} must not reference legacy brand name`
      );
      assert.equal(
        forbiddenTenScaleRe.test(src),
        false,
        `${rel} must not contain 10-point ratings`
      );
    }
  });
});
