import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as categoryRouteHref from '../../lib/category-route-href';
import * as leaderboardEngine from '../../lib/leaderboard-engine';
import * as leaderboardScoreUtils from '../../lib/leaderboard-score-utils';
import * as productImageUrlMod from '../../lib/product-image-url';
import * as rateDomain from '../../lib/rate-domain';
import * as rateDomainCore from '../../lib/rate-domain-core';
import * as rateDomainShell from '../../lib/rate-domain-shell';
import * as useCaseWeights from '../../lib/use-case-weights';
import * as useCaseWeightsCore from '../../lib/use-case-weights-core';
import { normalizeTrayItem } from '../compare/compare-tray';
import { normalizeWatchlistItem } from '../watchlist/watchlist-store';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

const LOCAL_EXTS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const;

const VERSUS_FORBIDDEN_TARGETS = [
  'lib/rate-domain-shell.ts',
  'lib/master-category-slug.ts',
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
  'lib/merchant-pricing-risk.ts',
] as const;

const SHOPPING_INTENT_FORBIDDEN_TARGETS = [
  'lib/rate-domain-shell.ts',
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
  'lib/merchant-pricing-risk.ts',
] as const;

const VERSUS_FORBIDDEN_SET: ReadonlySet<string> = new Set(
  VERSUS_FORBIDDEN_TARGETS
);
const SHOPPING_INTENT_FORBIDDEN_SET: ReadonlySet<string> = new Set(
  SHOPPING_INTENT_FORBIDDEN_TARGETS
);

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly isDynamic: boolean;
  readonly importedNames: readonly string[];
}

interface ParsedModuleEdges {
  readonly staticImports: readonly RuntimeImportRecord[];
  readonly dynamicImports: readonly RuntimeImportRecord[];
  readonly staticLocalTargets: readonly string[];
  readonly dynamicLocalTargets: readonly string[];
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStaticStringArg(arg: unknown): string | null {
  if (!isAstNode(arg)) return null;
  const expr = isAstNode(arg.expression) ? arg.expression : arg;
  if (expr.type === 'StringLiteral' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (
    expr.type === 'TemplateLiteral' &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length === 0 &&
    Array.isArray(expr.quasis) &&
    expr.quasis.length === 1 &&
    isAstNode(expr.quasis[0])
  ) {
    const cooked = expr.quasis[0].cooked;
    const raw = expr.quasis[0].raw;
    if (typeof cooked === 'string') return cooked;
    if (typeof raw === 'string') return raw;
  }
  return null;
}

function readIdentifierOrLiteralName(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (
    (node.type === 'Identifier' || node.type === 'StringLiteral') &&
    typeof node.value === 'string'
  ) {
    return node.value;
  }
  return null;
}

function collectRuntimeImportsFromSource(
  source: string,
  isTsx: boolean
): RuntimeImportRecord[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: isTsx,
    decorators: false,
    dynamicImport: true,
  });
  const found: RuntimeImportRecord[] = [];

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
        if (specs.length === 0) {
          found.push({ specifier: src, isDynamic: false, importedNames: [] });
          return;
        }
        const names: string[] = [];
        let hasRuntime = false;
        for (const spec of specs) {
          if (!isAstNode(spec)) continue;
          if (spec.type === 'ImportSpecifier') {
            if (spec.isTypeOnly === true) continue;
            hasRuntime = true;
            const imported =
              readIdentifierOrLiteralName(spec.imported) ??
              readIdentifierOrLiteralName(spec.local);
            if (imported) names.push(imported);
          } else if (spec.type === 'ImportDefaultSpecifier') {
            hasRuntime = true;
            names.push('default');
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            hasRuntime = true;
            names.push('*');
          }
        }
        if (hasRuntime) {
          found.push({
            specifier: src,
            isDynamic: false,
            importedNames: names,
          });
        }
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      const src = isAstNode(node.source) ? node.source.value : null;
      if (typeof src === 'string' && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        if (specs.length === 0) {
          found.push({ specifier: src, isDynamic: false, importedNames: [] });
        } else {
          const names: string[] = [];
          let hasRuntime = false;
          for (const spec of specs) {
            if (!isAstNode(spec)) continue;
            if (spec.isTypeOnly === true) continue;
            hasRuntime = true;
            const orig = readIdentifierOrLiteralName(spec.orig);
            if (orig) names.push(orig);
          }
          if (hasRuntime) {
            found.push({
              specifier: src,
              isDynamic: false,
              importedNames: names,
            });
          }
        }
      }
      if (node.declaration) visit(node.declaration);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const src = isAstNode(node.source) ? node.source.value : null;
      if (typeof src === 'string' && node.typeOnly !== true) {
        found.push({ specifier: src, isDynamic: false, importedNames: ['*'] });
      }
      return;
    }

    if (
      node.type === 'TsImportEqualsDeclaration' &&
      node.isTypeOnly !== true &&
      isAstNode(node.moduleRef) &&
      node.moduleRef.type === 'TsExternalModuleReference' &&
      isAstNode(node.moduleRef.expression) &&
      node.moduleRef.expression.type === 'StringLiteral' &&
      typeof node.moduleRef.expression.value === 'string'
    ) {
      found.push({
        specifier: node.moduleRef.expression.value,
        isDynamic: false,
        importedNames: ['*'],
      });
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamicImport = isAstNode(callee) && callee.type === 'Import';
      const isRequire =
        isAstNode(callee) &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      const isRequireResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'Identifier' &&
        callee.object.value === 'require' &&
        isAstNode(callee.property) &&
        callee.property.type === 'Identifier' &&
        callee.property.value === 'resolve';
      const isImportMetaResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'MetaProperty' &&
        isAstNode(callee.property) &&
        callee.property.type === 'Identifier' &&
        callee.property.value === 'resolve';
      if (
        (isDynamicImport ||
          isRequire ||
          isRequireResolve ||
          isImportMetaResolve) &&
        args.length > 0
      ) {
        const spec = readStaticStringArg(args[0]);
        if (spec) {
          found.push({
            specifier: spec,
            isDynamic: isDynamicImport,
            importedNames: [],
          });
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
  const all = collectRuntimeImportsFromSource(source, relPath.endsWith('x'));
  const staticImports = all.filter((imp) => !imp.isDynamic);
  const dynamicImports = all.filter((imp) => imp.isDynamic);

  const info: ParsedModuleEdges = {
    staticImports,
    dynamicImports,
    staticLocalTargets: staticImports
      .map((imp) => resolveLocalScript(imp.specifier, relPath))
      .filter((target): target is string => target !== null),
    dynamicLocalTargets: dynamicImports
      .map((imp) => resolveLocalScript(imp.specifier, relPath))
      .filter((target): target is string => target !== null),
  };
  parseCache.set(relPath, info);
  return info;
}

function findStaticPathsTo(
  startRel: string,
  forbiddenSet: ReadonlySet<string>
): string[] {
  const paths: string[] = [];
  const stack: Array<readonly [string, readonly string[]]> = [
    [startRel, [startRel]],
  ];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const [current, chain] = stack.pop()!;
    if (forbiddenSet.has(current)) {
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

const REPOINTED_MODULES = [
  {
    rel: 'components/compare/VersusInteractiveScoreboard.tsx',
    forbiddenDirect: VERSUS_FORBIDDEN_SET,
    expectedLeaves: [
      {
        target: 'lib/leaderboard-score-utils.ts',
        symbols: [
          'CRITERION_RANK_WRITERS',
          'comparePositiveMinPrices',
          'sharedScoredCriteria',
        ],
      },
      {
        target: 'lib/use-case-weights-core.ts',
        symbols: [
          'availableCategoryUseCasePresets',
          'computeCustomWeightedScore5',
          'defaultCategoryWeights',
          'extractCategoryCriteriaScoresForCategory',
          'isDefaultCategoryWeights',
          'mergeUseCaseQueryIntoSearch',
          'normalizeCategoryWeights',
          'parseUseCaseWeightsFromParams',
          'resolveCategoryPreset',
          'resolveLocalizedPresetName',
          'sanitizeSliderWeight',
          'sharedCategoryCriteriaForPair',
          'toLegacyCriteriaWeights',
          'toLegacyVersusPersona',
        ],
      },
    ],
  },
  {
    rel: 'components/compare/UseCaseWeightBar.tsx',
    forbiddenDirect: VERSUS_FORBIDDEN_SET,
    expectedLeaves: [
      {
        target: 'lib/use-case-weights-core.ts',
        symbols: [
          'availableCategoryUseCasePresets',
          'formatNormalizedWeightSummary',
          'isDefaultCategoryWeights',
          'normalizeCategoryWeights',
        ],
      },
    ],
  },
  {
    rel: 'lib/versus-score.ts',
    forbiddenDirect: VERSUS_FORBIDDEN_SET,
    expectedLeaves: [
      {
        target: 'lib/leaderboard-score-utils.ts',
        symbols: [
          'comparePositiveMinPrices',
          'leaderboardCriteriaForCategory',
          'sharedScoredCriteria',
          'weightedCriteriaScore5',
        ],
      },
    ],
  },
  {
    rel: 'components/compare/compare-tray.ts',
    forbiddenDirect: SHOPPING_INTENT_FORBIDDEN_SET,
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        target: 'lib/category-route-href.ts',
        symbols: ['getCategoryRouteHref'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
      {
        target: 'lib/master-category-slug.ts',
        symbols: ['getMasterProductCategorySlug'],
      },
      {
        target: 'lib/product-image-url.ts',
        symbols: ['resolveProductImageUrl'],
      },
    ],
  },
  {
    rel: 'components/watchlist/watchlist-store.ts',
    forbiddenDirect: SHOPPING_INTENT_FORBIDDEN_SET,
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['ALL_CANONICAL_CATEGORY_SLUGS'],
      },
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        target: 'lib/category-route-href.ts',
        symbols: ['getCategoryRouteHref'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
      {
        target: 'lib/master-category-slug.ts',
        symbols: ['getMasterProductCategorySlug'],
      },
      {
        target: 'lib/product-image-url.ts',
        symbols: ['resolveProductImageUrl'],
      },
    ],
  },
] as const;

describe('DOS/Rate#4966 (Wave 118): decouple VersusScoreboard and ShoppingIntentPanel from domain-shell', () => {
  it('keeps all 4 extracted zero-domain leaves compact, domain-free, and strictly identical across barrel re-exports', () => {
    // 1. leaderboard-score-utils.ts
    const scoreUtilsInfo = parseModuleEdges('lib/leaderboard-score-utils.ts');
    assert.deepEqual(
      [...scoreUtilsInfo.staticLocalTargets].sort(),
      ['lib/client-guards.ts', 'lib/rating-display.ts'],
      'leaderboard-score-utils.ts must only depend on client-guards and rating-display'
    );
    assert.deepEqual(scoreUtilsInfo.dynamicLocalTargets, []);
    assert.deepEqual(
      findStaticPathsTo('lib/leaderboard-score-utils.ts', VERSUS_FORBIDDEN_SET),
      []
    );

    for (const sym of [
      'CRITERION_RANK_WRITERS',
      'CRITERION_SHOW_WRITERS',
      'LEADERBOARD_SCORE_CRITERIA',
      'comparePositiveMinPrices',
      'leaderboardCriteriaForCategory',
      'sharedScoredCriteria',
      'weightedCriteriaScore5',
    ] as const) {
      assert.strictEqual(
        leaderboardScoreUtils[sym],
        leaderboardEngine[sym],
        `leaderboard-engine.${sym} must preserve strict reference identity with leaderboard-score-utils.${sym}`
      );
    }

    // 2. use-case-weights-core.ts
    assert.deepEqual(
      findStaticPathsTo('lib/use-case-weights-core.ts', VERSUS_FORBIDDEN_SET),
      [],
      'use-case-weights-core.ts must have zero static paths to domain shells or master-category-slug'
    );
    for (const sym of [
      'availableCategoryUseCasePresets',
      'defaultCategoryWeights',
      'extractCategoryCriteriaScoresForCategory',
      'formatNormalizedWeightSummary',
      'isDefaultCategoryWeights',
      'mergeUseCaseQueryIntoSearch',
      'normalizeCategoryWeights',
      'parseUseCaseWeightsFromParams',
      'parseWeightsParam',
      'resolveCategoryPreset',
      'resolveLocalizedPresetName',
      'sanitizeSliderWeight',
      'scoredCategoryCriteriaForProducts',
      'serializeWeightsParam',
      'sharedCategoryCriteriaForPair',
      'toLegacyCriteriaWeights',
      'toLegacyVersusPersona',
    ] as const) {
      assert.strictEqual(
        useCaseWeightsCore[sym],
        useCaseWeights[sym],
        `use-case-weights.${sym} must preserve strict reference identity with use-case-weights-core.${sym}`
      );
    }

    // 3. product-image-url.ts
    const imageUrlInfo = parseModuleEdges('lib/product-image-url.ts');
    assert.deepEqual(
      imageUrlInfo.staticLocalTargets,
      ['lib/client-guards.ts'],
      'product-image-url.ts must only depend on client-guards.ts'
    );
    assert.deepEqual(imageUrlInfo.dynamicLocalTargets, []);
    assert.deepEqual(
      findStaticPathsTo('lib/product-image-url.ts', VERSUS_FORBIDDEN_SET),
      []
    );
    for (const sym of [
      'KNOWN_LOCAL_DEVICE_IMAGES',
      'isImageUrl',
      'usableImageUrls',
      'firstImageUrl',
      'productImageUrl',
      'resolveProductImageUrl',
    ] as const) {
      assert.strictEqual(
        productImageUrlMod[sym],
        rateDomainShell[sym],
        `rate-domain-shell.${sym} must preserve strict reference identity with product-image-url.${sym}`
      );
      assert.strictEqual(
        productImageUrlMod[sym],
        rateDomainCore[sym],
        `rate-domain-core.${sym} must preserve strict reference identity with product-image-url.${sym}`
      );
    }
    for (const sym of [
      'KNOWN_LOCAL_DEVICE_IMAGES',
      'resolveProductImageUrl',
    ] as const) {
      assert.strictEqual(
        productImageUrlMod[sym],
        rateDomain[sym],
        `rate-domain.${sym} must preserve strict reference identity with product-image-url.${sym}`
      );
    }

    // 4. category-route-href.ts
    const routeHrefSize = statSync(
      join(webSrcDir, 'lib/category-route-href.ts')
    ).size;
    assert.ok(
      routeHrefSize > 0 && routeHrefSize < 3 * 1024,
      `category-route-href.ts must stay compact (< 3 KB), got ${routeHrefSize} bytes`
    );
    const routeHrefInfo = parseModuleEdges('lib/category-route-href.ts');
    assert.deepEqual(
      [...routeHrefInfo.staticLocalTargets].sort(),
      ['lib/canonical-category-slugs.ts', 'lib/client-guards.ts'],
      'category-route-href.ts must depend ONLY on canonical-category-slugs.ts and client-guards.ts'
    );
    assert.deepEqual(routeHrefInfo.dynamicLocalTargets, []);
    assert.strictEqual(
      categoryRouteHref.getCategoryRouteHref,
      rateDomainShell.getCategoryRouteHref
    );
    assert.strictEqual(
      categoryRouteHref.getCategoryRouteHref,
      rateDomainCore.getCategoryRouteHref
    );
    assert.strictEqual(
      categoryRouteHref.getCategoryRouteHref,
      rateDomain.getCategoryRouteHref
    );
  });

  it('enforces exact leaf imports and zero direct domain-shell imports across all 5 repointed modules', () => {
    for (const target of REPOINTED_MODULES) {
      const info = parseModuleEdges(target.rel);
      const allRuntimeTargets = [
        ...info.staticLocalTargets,
        ...info.dynamicLocalTargets,
      ];
      const forbiddenDirect = allRuntimeTargets.filter((resolved) =>
        target.forbiddenDirect.has(resolved)
      );
      assert.deepEqual(
        forbiddenDirect,
        [],
        `${target.rel} must have zero direct runtime imports of forbidden domain shells: ${forbiddenDirect.join(', ')}`
      );

      for (const leaf of target.expectedLeaves) {
        const importedSymbols = new Set<string>();
        for (const imp of info.staticImports) {
          if (resolveLocalScript(imp.specifier, target.rel) === leaf.target) {
            for (const sym of imp.importedNames) importedSymbols.add(sym);
          }
        }
        for (const sym of leaf.symbols) {
          assert.ok(
            importedSymbols.has(sym),
            `${target.rel} must import ${sym} from ${leaf.target}`
          );
        }
      }
    }
  });

  it('enforces zero static transitive paths from VersusInteractiveScoreboard and UseCaseWeightBar to domain-shell or master-category-slug', () => {
    for (const rel of [
      'components/compare/VersusInteractiveScoreboard.tsx',
      'components/compare/UseCaseWeightBar.tsx',
      'lib/versus-score.ts',
    ] as const) {
      const violations = findStaticPathsTo(rel, VERSUS_FORBIDDEN_SET);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero static transitive paths to rate-domain-shell / master-category-slug / rate-domain-core / rate-domain / merchant-pricing-risk:\n${violations.join('\n')}`
      );
    }
  });

  it('enforces zero static transitive paths from ShoppingIntentPanel, compare-tray, and watchlist-store to rate-domain-shell or merchant-pricing-risk', () => {
    for (const rel of [
      'components/watchlist/ShoppingIntentPanel.tsx',
      'components/compare/compare-tray.ts',
      'components/watchlist/watchlist-store.ts',
    ] as const) {
      const violations = findStaticPathsTo(rel, SHOPPING_INTENT_FORBIDDEN_SET);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero static transitive paths to rate-domain-shell / rate-domain-core / rate-domain / merchant-pricing-risk:\n${violations.join('\n')}`
      );
    }
  });

  it('preserves full functional parity for core leaves, wrapper fallbacks, and legacy localStorage recovery (#4907/#4922)', () => {
    // 1. use-case-weights-core vs use-case-weights wrapper parity
    const sampleProduct = {
      slug: 'apple-iphone-16-pro-256gb',
      name: 'iPhone 16 Pro 256GB',
      rating_score: 4.64,
      user_rating_weighted: 4.6,
      average_rating: 4.7,
      total_reviews: 42,
      authentic_review_count: 40,
      metadata: { category_slug: 'smartphones' },
      criteria_scores: {
        display: { score: 4.7, writers: 12 },
        camera: { score: 4.8, writers: 12 },
        performance: { score: 4.9, writers: 12 },
        battery: { score: 4.4, writers: 12 },
        value: { score: 4.1, writers: 12 },
      },
    };
    const coreScores =
      useCaseWeightsCore.extractCategoryCriteriaScoresForCategory(
        sampleProduct,
        'smartphones'
      );
    const wrappedExplicit = useCaseWeights.extractCategoryCriteriaScores(
      sampleProduct,
      'smartphones'
    );
    const wrappedInferred =
      useCaseWeights.extractCategoryCriteriaScores(sampleProduct);
    assert.deepEqual(coreScores, wrappedExplicit);
    assert.deepEqual(coreScores, wrappedInferred);

    const coreWeightedExplicit = useCaseWeightsCore.computeCustomWeightedScore5(
      'smartphones',
      coreScores,
      { camera: 60, battery: 40 },
      { officialScore5: 4.64 }
    );
    const coreWeightedResolver = useCaseWeightsCore.computeCustomWeightedScore5(
      'smartphones',
      coreScores,
      { camera: 60, battery: 40 },
      {
        product: sampleProduct,
        resolveOfficialScore5:
          rateDomainShell.resolveCompareEffectiveUserRating,
      }
    );
    const wrappedWeightedProduct = useCaseWeights.computeCustomWeightedScore5(
      'smartphones',
      coreScores,
      { camera: 60, battery: 40 },
      { product: sampleProduct }
    );
    assert.deepEqual(coreWeightedExplicit, wrappedWeightedProduct);
    assert.deepEqual(coreWeightedResolver, wrappedWeightedProduct);
    assert.equal(coreWeightedExplicit.officialScore5, 4.64);
    assert.equal(coreWeightedExplicit.customScore5, 4.64);

    // 2. product-image-url & category-route-href functional checks
    assert.equal(
      productImageUrlMod.resolveProductImageUrl('apple-iphone-16-pro-256gb'),
      '/img/devices/apple-iphone-16-pro-256gb.jpg'
    );
    assert.equal(productImageUrlMod.isImageUrl('[object Object]'), false);
    assert.equal(
      productImageUrlMod.isImageUrl('https://cdn.example.com/p.jpg'),
      true
    );
    assert.equal(categoryRouteHref.getCategoryRouteHref('laptops'), '/laptops');
    assert.equal(categoryRouteHref.getCategoryRouteHref(''), '/smartphones');
    assert.equal(
      categoryRouteHref.getCategoryRouteHref('custom-cat'),
      '/smartphones?category=custom-cat'
    );

    // 3. Legacy localStorage category inference fallback in compare-tray & watchlist-store
    const legacyTrayItem = normalizeTrayItem({
      slug: 'apple-macbook-air-m4-13-inch-256gb',
      name: 'MacBook Air M4 13 inch 256GB',
      brand: 'Apple',
      thumbnail: null,
      min_price: 27_990_000,
    });
    assert.equal(legacyTrayItem.categorySlug, 'laptops');
    assert.equal(
      legacyTrayItem.thumbnail,
      '/img/devices/apple-macbook-air-m4-13-inch-256gb.jpg'
    );

    const legacyWatchItem = normalizeWatchlistItem({
      slug: 'apple-macbook-air-m4-13-inch-256gb',
      name: 'MacBook Air M4 13 inch 256GB',
      brand: 'Apple',
      categoryPath: '',
      thumbnail: null,
      priceWhenAdded: 27_990_000,
      targetPrice: 26_500_000,
      addedAt: '2026-12-25T00:00:00.000Z',
    });
    assert.equal(legacyWatchItem.categoryPath, '/laptops');
    assert.equal(
      legacyWatchItem.thumbnail,
      '/img/devices/apple-macbook-air-m4-13-inch-256gb.jpg'
    );
  });

  it('self-tests the AST import collector against runtime bypass patterns and type-only imports', () => {
    const forbiddenFixtures = [
      `import { resolveProductImageUrl } from '@/lib/rate-domain-shell';`,
      `import * as shell from '@/lib/rate-domain-shell';`,
      `import '@/lib/master-category-slug';`,
      `export { getCategoryRouteHref } from '@/lib/rate-domain-shell';`,
      `export {} from '@/lib/master-category-slug';`,
      `export * from '@/lib/rate-domain-core';`,
      `import shell = require('@/lib/rate-domain');`,
      `const m = await import('@/lib/rate-domain-shell');`,
      `const m = require('@/lib/master-category-slug');`,
      `const p = require.resolve('@/lib/rate-domain-core');`,
      `const u = import.meta.resolve('@/lib/rate-domain-shell');`,
    ];
    for (const fixture of forbiddenFixtures) {
      const hits = collectRuntimeImportsFromSource(fixture, true);
      assert.equal(
        hits.length,
        1,
        `AST collector must catch runtime fixture: ${fixture}`
      );
    }

    const allowedFixtures = [
      `import type { CanonicalCategorySlug } from '@/lib/master-category-slug';`,
      `import { type ScoredLeaderboardItem } from '@/lib/rate-domain';`,
      `export type { MasterProduct } from '@/lib/rate-domain';`,
      `// import { resolveProductImageUrl } from '@/lib/rate-domain-shell';\nexport const x = 1;`,
      `export const s = "from '@/lib/master-category-slug'";`,
    ];
    for (const fixture of allowedFixtures) {
      const hits = collectRuntimeImportsFromSource(fixture, true);
      assert.deepEqual(
        hits,
        [],
        `AST collector must ignore type-only/comment/string fixture: ${fixture}`
      );
    }
  });

  it('enforces hygiene rules across all Wave 118 #4966 modified and created files', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    const files = [
      'lib/leaderboard-score-utils.ts',
      'lib/use-case-weights-core.ts',
      'lib/product-image-url.ts',
      'lib/category-route-href.ts',
      'lib/leaderboard-engine.ts',
      'lib/use-case-weights.ts',
      'lib/rate-domain-shell.ts',
      'lib/versus-score.ts',
      'components/compare/VersusInteractiveScoreboard.tsx',
      'components/compare/UseCaseWeightBar.tsx',
      'components/compare/compare-tray.ts',
      'components/watchlist/watchlist-store.ts',
      'lib/__tests__/versus-leaderboard-rate-domain-shell-guards.test.ts',
      'app/[locale]/compare/[versus]/__tests__/versus-page-bootstrap-prune.test.ts',
      'components/__tests__/client-domain-shell-decoupling-wave118.test.ts',
    ];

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
