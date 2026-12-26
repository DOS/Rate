import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import type { MasterProduct } from '@repo/shared-data';
import type { RadarSignal } from '../deal-radar-client';
import * as itemCanonicalHref from '../item-canonical-href';
import * as itemDirectory from '../item-directory';
import * as leaderboardEngine from '../leaderboard-engine';
import * as productDetailCopy from '../product-detail-copy';
import * as productVariantLinks from '../product-variant-links';
import * as rateDomain from '../rate-domain';
import * as rateDomainCore from '../rate-domain-core';
import * as rateDomainShell from '../rate-domain-shell';
import * as useCaseWeights from '../use-case-weights';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const RATE_DOMAIN_CORE_BASE = resolve(webSrcDir, 'lib', 'rate-domain-core');
const RATE_DOMAIN_BASE = resolve(webSrcDir, 'lib', 'rate-domain');
const RATE_DOMAIN_SHELL_BASE = resolve(webSrcDir, 'lib', 'rate-domain-shell');
const CATEGORY_ENTITY_SLUGS_BASE = resolve(
  webSrcDir,
  'lib',
  'category-entity-slugs'
);
const LISTING_PRICE_CURRENCY_BASE = resolve(
  webSrcDir,
  'lib',
  'listing-price-currency'
);
const LEADERBOARD_SCORE_UTILS_BASE = resolve(
  webSrcDir,
  'lib',
  'leaderboard-score-utils'
);
const USE_CASE_WEIGHTS_CORE_BASE = resolve(
  webSrcDir,
  'lib',
  'use-case-weights-core'
);
const ITEM_DIRECTORY_BASE = resolve(webSrcDir, 'lib', 'item-directory');

const BANNED_DOMAIN_BASES: readonly string[] = [
  RATE_DOMAIN_CORE_BASE,
  RATE_DOMAIN_BASE,
];

const SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
] as const;

const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;

const DIRECT_GUARD_TARGETS = [
  {
    rel: 'components/compare/VersusInteractiveScoreboard.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedLeafBases: [
      {
        base: CATEGORY_ENTITY_SLUGS_BASE,
        label: 'category-entity-slugs',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        base: LISTING_PRICE_CURRENCY_BASE,
        label: 'listing-price-currency',
        symbols: ['resolveListingPriceCurrency'],
      },
      {
        base: LEADERBOARD_SCORE_UTILS_BASE,
        label: 'leaderboard-score-utils',
        symbols: [
          'CRITERION_RANK_WRITERS',
          'comparePositiveMinPrices',
          'sharedScoredCriteria',
        ],
      },
      {
        base: USE_CASE_WEIGHTS_CORE_BASE,
        label: 'use-case-weights-core',
        symbols: [
          'availableCategoryUseCasePresets',
          'computeCustomWeightedScore5',
          'extractCategoryCriteriaScoresForCategory',
          'normalizeCategoryWeights',
        ],
      },
    ],
    banItemDirectoryRuntime: true,
    requireTransitiveClean: true,
    expectTransitiveShell: false,
  },
  {
    rel: 'lib/leaderboard-engine.ts',
    expectedShellSymbols: [
      'catalogRowSlug',
      'getCategoryRouteHref',
      'getMasterProductCategorySlug',
      'getMasterProductHref',
      'normalizeCompareFiveStarRating',
      'resolveCompareEffectiveUserRating',
      'resolveListingPriceCurrency',
      'resolveProductImageUrl',
      'resolveStoredRatingScore',
    ],
    banItemDirectoryRuntime: true,
    requireTransitiveClean: true,
    expectTransitiveShell: true,
  },
  {
    rel: 'lib/use-case-weights.ts',
    expectedShellSymbols: [
      'getMasterProductCategorySlug',
      'resolveCompareEffectiveUserRating',
    ],
    banItemDirectoryRuntime: true,
    requireTransitiveClean: true,
    expectTransitiveShell: true,
  },
  {
    rel: 'lib/item-canonical-href.ts',
    expectedShellSymbols: ['isCanonicalCategorySlug'],
    banItemDirectoryRuntime: true,
    requireTransitiveClean: true,
    expectTransitiveShell: true,
  },
  {
    rel: 'lib/product-detail-copy.ts',
    expectedShellSymbols: ['MAX_VALID_VND_PRICE'],
    banItemDirectoryRuntime: true,
    requireTransitiveClean: true,
    expectTransitiveShell: true,
  },
  {
    rel: 'lib/product-variant-links.ts',
    expectedShellSymbols: ['getMasterProductCategorySlug'],
    banItemDirectoryRuntime: false,
    // Transitive deps (product-market-stats.ts, item-page.ts -> seo.ts) are
    // outside DOS/Rate#4011 scope; direct import is banned above.
    requireTransitiveClean: false,
    expectTransitiveShell: true,
  },
  {
    rel: 'lib/item-directory.ts',
    expectedShellSymbols: ['catalogRowSlug', 'isServiceCategorySlug'],
    banItemDirectoryRuntime: false,
    requireTransitiveClean: true,
    expectTransitiveShell: true,
  },
] as const;

const EDITED_LIB_FILES = [
  'lib/leaderboard-engine.ts',
  'lib/use-case-weights.ts',
  'lib/item-canonical-href.ts',
  'lib/product-detail-copy.ts',
  'lib/product-variant-links.ts',
  'lib/item-directory.ts',
] as const;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapExpression(node: unknown): Record<string, unknown> | null {
  let current: unknown = node;
  while (isAstNode(current)) {
    if (
      current.type === 'ParenthesisExpression' &&
      isAstNode(current.expression)
    ) {
      current = current.expression;
      continue;
    }
    if (
      current.type === 'OptionalChainingExpression' &&
      isAstNode(current.base)
    ) {
      current = current.base;
      continue;
    }
    return current;
  }
  return null;
}

function readStaticStringArg(arg: unknown): string | null {
  if (!isAstNode(arg)) return null;
  const rawExpr = isAstNode(arg.expression) ? arg.expression : arg;
  const expr = unwrapExpression(rawExpr);
  if (!expr) return null;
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

function readMemberPropertyName(node: Record<string, unknown>): string | null {
  const prop = node.property;
  if (!isAstNode(prop)) return null;
  if (prop.type === 'Identifier' && typeof prop.value === 'string') {
    return prop.value;
  }
  if (prop.type === 'Computed') {
    return readStaticStringArg(prop.expression);
  }
  return null;
}

/**
 * Parses TypeScript/TSX source via `@swc/core` (`parseSync`) and collects
 * every runtime module specifier (static imports, re-exports,
 * `import = require(...)`, dynamic `import(...)`, `require(...)`,
 * `require.resolve(...)`, and `import.meta.resolve(...)`), ignoring pure
 * type-only imports/re-exports, string literals, and comments.
 */
function collectRuntimeImports(
  source: string,
  isTsx = true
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

    const nodeType = node.type;

    if (nodeType === 'ImportDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specifiers = Array.isArray(node.specifiers)
          ? node.specifiers
          : [];
        if (specifiers.length === 0) {
          found.push({ specifier, importedNames: [] });
        } else {
          const runtimeNames: string[] = [];
          let hasRuntimeBinding = false;
          for (const spec of specifiers) {
            if (!isAstNode(spec)) continue;
            if (spec.type === 'ImportSpecifier') {
              if (spec.isTypeOnly === true) continue;
              hasRuntimeBinding = true;
              const name =
                readIdentifierOrLiteralName(spec.imported) ??
                readIdentifierOrLiteralName(spec.local);
              if (name) runtimeNames.push(name);
            } else if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              hasRuntimeBinding = true;
              const localName = readIdentifierOrLiteralName(spec.local);
              if (localName) runtimeNames.push(localName);
            }
          }
          if (hasRuntimeBinding) {
            found.push({ specifier, importedNames: runtimeNames });
          }
        }
      }
      return;
    }

    if (nodeType === 'ExportNamedDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specifiers = Array.isArray(node.specifiers)
          ? node.specifiers
          : [];
        const runtimeNames: string[] = [];
        let hasRuntimeSpec = specifiers.length === 0;
        for (const spec of specifiers) {
          if (!isAstNode(spec) || spec.isTypeOnly === true) continue;
          hasRuntimeSpec = true;
          const name =
            readIdentifierOrLiteralName(spec.orig) ??
            readIdentifierOrLiteralName(spec.exported) ??
            readIdentifierOrLiteralName(spec.name);
          if (name) runtimeNames.push(name);
        }
        if (hasRuntimeSpec) {
          found.push({ specifier, importedNames: runtimeNames });
        }
      }
      if (node.declaration) {
        visit(node.declaration);
      }
      return;
    }

    if (nodeType === 'ExportAllDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        found.push({ specifier, importedNames: [] });
      }
      return;
    }

    if (nodeType === 'TsImportEqualsDeclaration') {
      const moduleRef = node.moduleRef;
      if (
        node.isTypeOnly !== true &&
        isAstNode(moduleRef) &&
        moduleRef.type === 'TsExternalModuleReference' &&
        isAstNode(moduleRef.expression) &&
        typeof moduleRef.expression.value === 'string'
      ) {
        found.push({
          specifier: moduleRef.expression.value,
          importedNames: [],
        });
      }
      return;
    }

    if (nodeType === 'CallExpression') {
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamicImport = callee !== null && callee.type === 'Import';
      const isRequire =
        callee !== null &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      const memberObject =
        callee !== null && callee.type === 'MemberExpression'
          ? unwrapExpression(callee.object)
          : null;
      const memberProp =
        callee !== null && callee.type === 'MemberExpression'
          ? readMemberPropertyName(callee)
          : null;
      const isRequireResolve =
        memberObject !== null &&
        memberObject.type === 'Identifier' &&
        memberObject.value === 'require' &&
        memberProp === 'resolve';
      const isImportMetaResolve =
        memberObject !== null &&
        memberObject.type === 'MetaProperty' &&
        memberObject.kind === 'import.meta' &&
        memberProp === 'resolve';

      if (
        (isDynamicImport ||
          isRequire ||
          isRequireResolve ||
          isImportMetaResolve) &&
        args.length > 0
      ) {
        const specifier = readStaticStringArg(args[0]);
        if (specifier) {
          found.push({ specifier, importedNames: [] });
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

function isTsxPath(filePath: string): boolean {
  return filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
}

function stripKnownExtension(filePath: string): string {
  for (const ext of SOURCE_EXTENSIONS) {
    if (filePath.endsWith(ext)) {
      return filePath.slice(0, -ext.length);
    }
  }
  return filePath;
}

function resolveSpecifierBase(
  importerFullPath: string,
  specifier: string
): string | null {
  if (specifier.startsWith('@/')) {
    return stripKnownExtension(resolve(webSrcDir, specifier.slice(2)));
  }
  if (specifier.startsWith('.')) {
    return stripKnownExtension(resolve(dirname(importerFullPath), specifier));
  }
  return null;
}

function resolveLocalSourceFile(
  importerFullPath: string,
  specifier: string
): string | null {
  if (specifier.endsWith('.css') || specifier.endsWith('.json')) {
    return null;
  }
  const base = resolveSpecifierBase(importerFullPath, specifier);
  if (!base) return null;

  const candidates: string[] = [];
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
  }
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.push(join(base, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function toPosixRel(fullPath: string): string {
  return relative(webSrcDir, fullPath).split(sep).join('/');
}

function traceTransitiveRuntimeGraph(
  entryRelPath: string,
  bannedBases: readonly string[] = BANNED_DOMAIN_BASES
): {
  readonly visitedRelPaths: ReadonlySet<string>;
  readonly violations: readonly string[];
} {
  const entryFullPath = resolve(webSrcDir, entryRelPath);
  const visited = new Set<string>([entryFullPath]);
  const visitedRelPaths = new Set<string>([toPosixRel(entryFullPath)]);
  const violations: string[] = [];
  const queue: Array<{ file: string; chain: readonly string[] }> = [
    { file: entryFullPath, chain: [toPosixRel(entryFullPath)] },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const src = readFileSync(current.file, 'utf8');
    const imports = collectRuntimeImports(src, isTsxPath(current.file));

    for (const imp of imports) {
      const resolvedBase = resolveSpecifierBase(current.file, imp.specifier);
      if (resolvedBase && bannedBases.includes(resolvedBase)) {
        violations.push(
          [
            ...current.chain,
            `${toPosixRel(resolvedBase)} (${imp.specifier})`,
          ].join(' -> ')
        );
        continue;
      }

      const nextFile = resolveLocalSourceFile(current.file, imp.specifier);
      if (!nextFile) continue;

      const nextBase = stripKnownExtension(nextFile);
      if (bannedBases.includes(nextBase)) {
        violations.push([...current.chain, toPosixRel(nextFile)].join(' -> '));
        continue;
      }

      if (!visited.has(nextFile)) {
        visited.add(nextFile);
        visitedRelPaths.add(toPosixRel(nextFile));
        queue.push({
          file: nextFile,
          chain: [...current.chain, toPosixRel(nextFile)],
        });
      }
    }
  }

  return { visitedRelPaths, violations };
}

function buildSampleMasterProduct(
  overrides: Partial<MasterProduct> & { item_slug?: string } = {}
): MasterProduct & { item_slug?: string } {
  return {
    id: 'master-iphone-16-pro-256gb',
    slug: 'apple-iphone-16-pro-256gb',
    item_slug: 'apple-iphone-16-pro',
    name: 'iPhone 16 Pro 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    category_id: 'cat-smartphones',
    rating_score: 4.64,
    user_rating_weighted: 4.6,
    average_rating: 4.7,
    total_reviews: 42,
    authentic_review_count: 40,
    expert_rating: 8.8,
    min_price: 27_990_000,
    max_price: 29_990_000,
    merchant_count: 5,
    thumbnail: 'https://cdn2.cellphones.com.vn/media/catalog/product/ip16p.jpg',
    images: ['https://cdn2.cellphones.com.vn/media/catalog/product/ip16p.jpg'],
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    criteria_scores: {
      display: { score: 4.7, writers: 12 },
      camera: { score: 4.8, writers: 12 },
      performance: { score: 4.9, writers: 12 },
      battery: { score: 4.4, writers: 12 },
      value: { score: 4.1, writers: 12 },
    },
    ...overrides,
  } as MasterProduct & { item_slug?: string };
}

function buildSampleGenuineDealItem(): NonNullable<RadarSignal['genuineDeal']> {
  return {
    id: 'deal-iphone-16-pro-cellphones',
    verdict: 'best_market_deal',
    verdictBadgeVi: 'Giá tốt nhất thị trường',
    productSlug: 'apple-iphone-16-pro-256gb',
    itemSlug: 'apple-iphone-16-pro',
    variantKey: '256gb',
    productName: 'iPhone 16 Pro 256GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    productHref: '/smartphones/apple-iphone-16-pro?v=256gb',
    imageUrl: 'https://cdn2.cellphones.com.vn/media/catalog/product/ip16p.jpg',
    platform: 'cellphones',
    merchantId: 'merchant-cellphones',
    merchantName: 'CellphoneS',
    isOfficialMall: true,
    merchantRiskScore: 12,
    offerUrl: 'https://cellphones.com.vn/iphone-16-pro-256gb.html',
    currency: 'VND',
    priceCurrent: 26_000_000,
    priceOriginal: 29_990_000,
    marketMedianPrice: 28_000_000,
    marketMinPrice: 26_000_000,
    marketMaxPrice: 29_990_000,
    savingsVsMedianVnd: 2_000_000,
    savingsVsMedianPct: 7.1,
    marketOfferCount: 4,
    claimedDiscountPct: 13.3,
    fakeMarkupPct: 0,
    jreviewsScore10: 8.8,
    explanationVi: 'Thấp hơn 2.000.000đ so với trung vị thị trường',
  };
}

describe('Versus & leaderboard client helpers rate-domain-shell migration (DOS/Rate#4011)', () => {
  it('bans direct runtime imports of rate-domain-core and rate-domain across all 7 target modules and verifies shell imports', () => {
    for (const target of DIRECT_GUARD_TARGETS) {
      const fullPath = resolve(webSrcDir, target.rel);
      const src = readFileSync(fullPath, 'utf8');
      const runtimeImports = collectRuntimeImports(src, isTsxPath(fullPath));

      const bannedDirect = runtimeImports.filter((imp) => {
        const base = resolveSpecifierBase(fullPath, imp.specifier);
        return base !== null && BANNED_DOMAIN_BASES.includes(base);
      });
      assert.deepEqual(
        bannedDirect,
        [],
        `${target.rel} must have zero direct runtime imports of rate-domain-core or rate-domain`
      );

      if (target.banItemDirectoryRuntime) {
        const itemDirectoryRuntime = runtimeImports.filter(
          (imp) =>
            resolveSpecifierBase(fullPath, imp.specifier) ===
            ITEM_DIRECTORY_BASE
        );
        assert.deepEqual(
          itemDirectoryRuntime,
          [],
          `${target.rel} must not have runtime imports from item-directory`
        );
      }

      const shellRuntimeImports = runtimeImports.filter(
        (imp) =>
          resolveSpecifierBase(fullPath, imp.specifier) ===
          RATE_DOMAIN_SHELL_BASE
      );
      if (target.expectedShellSymbols.length > 0) {
        assert.ok(
          shellRuntimeImports.length > 0,
          `${target.rel} must import its lightweight domain helpers from rate-domain-shell`
        );
        const importedShellSymbols = new Set(
          shellRuntimeImports.flatMap((imp) => imp.importedNames)
        );
        for (const expectedSymbol of target.expectedShellSymbols) {
          assert.ok(
            importedShellSymbols.has(expectedSymbol),
            `${target.rel} must import ${expectedSymbol} from rate-domain-shell`
          );
        }
      } else {
        assert.deepEqual(
          shellRuntimeImports,
          [],
          `${target.rel} must not directly import rate-domain-shell`
        );
      }

      if ('expectedLeafBases' in target) {
        for (const leaf of target.expectedLeafBases) {
          const leafRuntimeImports = runtimeImports.filter(
            (imp) => resolveSpecifierBase(fullPath, imp.specifier) === leaf.base
          );
          assert.ok(
            leafRuntimeImports.length > 0,
            `${target.rel} must import its zero-domain helpers from ${leaf.label}`
          );
          const importedLeafSymbols = new Set(
            leafRuntimeImports.flatMap((imp) => imp.importedNames)
          );
          for (const expectedSymbol of leaf.symbols) {
            assert.ok(
              importedLeafSymbols.has(expectedSymbol),
              `${target.rel} must import ${expectedSymbol} from ${leaf.label}`
            );
          }
        }
      }
    }
  });

  it('guarantees zero transitive runtime reachability to rate-domain-core or rate-domain from VersusInteractiveScoreboard and client lib helpers', () => {
    for (const target of DIRECT_GUARD_TARGETS) {
      if (!target.requireTransitiveClean) continue;
      const { visitedRelPaths, violations } = traceTransitiveRuntimeGraph(
        target.rel
      );
      assert.deepEqual(
        violations,
        [],
        `${target.rel} must have zero transitive runtime paths to rate-domain-core or rate-domain`
      );
      if (target.expectTransitiveShell) {
        assert.ok(
          visitedRelPaths.has('lib/rate-domain-shell.ts'),
          `${target.rel} transitive runtime graph must include lib/rate-domain-shell.ts`
        );
      } else {
        assert.equal(
          visitedRelPaths.has('lib/rate-domain-shell.ts'),
          false,
          `${target.rel} transitive runtime graph must stay decoupled from lib/rate-domain-shell.ts`
        );
      }
    }

    const scoreboardGraph = traceTransitiveRuntimeGraph(
      'components/compare/VersusInteractiveScoreboard.tsx'
    );
    assert.deepEqual(scoreboardGraph.violations, []);
    for (const expectedHop of [
      'lib/leaderboard-score-utils.ts',
      'lib/use-case-weights-core.ts',
      'lib/deal-radar-client.ts',
      'lib/deal-radar-format.ts',
    ]) {
      assert.ok(
        scoreboardGraph.visitedRelPaths.has(expectedHop),
        `VersusInteractiveScoreboard transitive walk must traverse ${expectedHop}`
      );
    }
    for (const decoupledHop of [
      'lib/leaderboard-engine.ts',
      'lib/use-case-weights.ts',
      'lib/rate-domain-shell.ts',
      'lib/master-category-slug.ts',
      'lib/deal-radar.ts',
      'lib/item-directory.ts',
    ]) {
      assert.equal(
        scoreboardGraph.visitedRelPaths.has(decoupledHop),
        false,
        `VersusInteractiveScoreboard must not pull ${decoupledHop} at runtime`
      );
    }
  });

  it('keeps zero em-dashes, en-dashes, or HTML dash entities across all edited files and this guard test', () => {
    for (const rel of EDITED_LIB_FILES) {
      const src = readFileSync(resolve(webSrcDir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        DASH_RE,
        `${rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.doesNotMatch(
      selfSrc,
      DASH_RE,
      'versus-leaderboard-rate-domain-shell-guards.test.ts must not contain em-dashes or en-dashes'
    );
  });

  it('verifies strict runtime symbol identity across rate-domain-shell, rate-domain-core, rate-domain, and item-directory', () => {
    assert.strictEqual(
      rateDomainShell.catalogRowSlug,
      itemDirectory.catalogRowSlug
    );
    assert.strictEqual(
      rateDomainShell.getCategoryRouteHref,
      rateDomainCore.getCategoryRouteHref
    );
    assert.strictEqual(
      rateDomainShell.getCategoryRouteHref,
      rateDomain.getCategoryRouteHref
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductCategorySlug,
      rateDomainCore.getMasterProductCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductCategorySlug,
      rateDomain.getMasterProductCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductHref,
      rateDomainCore.getMasterProductHref
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductHref,
      rateDomain.getMasterProductHref
    );
    assert.strictEqual(
      rateDomainShell.isCanonicalCategorySlug,
      rateDomainCore.isCanonicalCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isCanonicalCategorySlug,
      rateDomain.isCanonicalCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isServiceCategorySlug,
      rateDomainCore.isServiceCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isServiceCategorySlug,
      rateDomain.isServiceCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomainCore.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomain.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.normalizeCompareFiveStarRating,
      rateDomainCore.normalizeCompareFiveStarRating
    );
    assert.strictEqual(
      rateDomainShell.normalizeCompareFiveStarRating,
      rateDomain.normalizeCompareFiveStarRating
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareEffectiveUserRating,
      rateDomainCore.resolveCompareEffectiveUserRating
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareEffectiveUserRating,
      rateDomain.resolveCompareEffectiveUserRating
    );
    assert.strictEqual(
      rateDomainShell.resolveListingPriceCurrency,
      rateDomainCore.resolveListingPriceCurrency
    );
    assert.strictEqual(
      rateDomainShell.resolveListingPriceCurrency,
      rateDomain.resolveListingPriceCurrency
    );
    assert.strictEqual(
      rateDomainShell.resolveProductImageUrl,
      rateDomainCore.resolveProductImageUrl
    );
    assert.strictEqual(
      rateDomainShell.resolveProductImageUrl,
      rateDomain.resolveProductImageUrl
    );
    assert.strictEqual(
      rateDomainShell.resolveStoredRatingScore,
      rateDomainCore.resolveStoredRatingScore
    );
    assert.strictEqual(
      rateDomainShell.resolveStoredRatingScore,
      rateDomain.resolveStoredRatingScore
    );
  });

  it('preserves exports and runtime behavior across all 6 migrated lib modules', () => {
    const product = buildSampleMasterProduct();

    // 1. leaderboard-engine.ts
    const scored = leaderboardEngine.scoreMasterProductForLeaderboard(product);
    assert.equal(scored.categorySlug, 'smartphones');
    assert.equal(scored.categoryPath, '/smartphones');
    assert.equal(scored.productHref, '/smartphones/apple-iphone-16-pro');
    assert.equal(scored.userScore5, 4.64);
    assert.equal(
      scored.thumbnail,
      '/img/devices/apple-iphone-16-pro-256gb.jpg'
    );

    // 2. use-case-weights.ts
    const weighted = useCaseWeights.computeCustomWeightedScore5(
      'smartphones',
      { display: 4.7, camera: 4.8, performance: 4.9, battery: 4.4, value: 4.1 },
      { camera: 60, battery: 40 },
      { product }
    );
    assert.equal(weighted.officialScore5, 4.64);
    assert.equal(weighted.displayedOfficialScore5, 4.6);
    assert.equal(weighted.customScore5, 4.64);
    assert.equal(weighted.displayedCustomScore5, 4.6);

    // 3. item-canonical-href.ts
    const target = itemCanonicalHref.resolveCanonicalItemTarget({
      slug: 'apple-iphone-16-pro-256gb',
      categorySlug: 'smartphones',
      itemSlug: 'apple-iphone-16-pro',
      variantKey: '256gb',
      variantCount: 3,
    });
    assert.equal(target.categorySlug, 'smartphones');
    assert.equal(target.href, '/smartphones/apple-iphone-16-pro?v=256gb');
    assert.equal(
      itemCanonicalHref.resolveCanonicalItemHref({
        slug: 'vietcombank-online',
        categorySlug: 'bank-savings',
      }),
      '/bank-savings/vietcombank-online'
    );

    // 4. product-detail-copy.ts
    const explanation = productDetailCopy.radarExplanation(
      {
        verdict: 'genuine_deal',
        genuineDeal: buildSampleGenuineDealItem(),
        fakeSaleTrap: null,
      },
      'en'
    );
    assert.ok(explanation && explanation.key === 'radarExplanationGenuineDeal');
    assert.equal(explanation.values.savings, '2,000,000');
    assert.equal(explanation.values.count, '4');

    // 5. product-variant-links.ts
    const matchingSiblings = productVariantLinks.siblingsInCategory(
      [
        {
          slug: 'apple-iphone-16-pro-128gb',
          name: 'iPhone 16 Pro 128GB',
          metadata: { category_slug: 'smartphones' },
        },
        {
          slug: 'apple-macbook-air-m4',
          name: 'MacBook Air M4',
          metadata: { category_slug: 'laptops' },
        },
      ],
      'smartphones',
      new Map()
    );
    assert.equal(matchingSiblings.length, 1);
    assert.equal(matchingSiblings[0]!.slug, 'apple-iphone-16-pro-128gb');

    // 6. item-directory.ts
    assert.equal(
      itemDirectory.resolveVariantLabelKind('smartphones'),
      'storage'
    );
    assert.equal(itemDirectory.resolveVariantLabelKind('vps-hosting'), 'plans');
    assert.equal(
      itemDirectory.resolveVariantLabelKind('bank-savings'),
      'plans'
    );
    assert.equal(itemDirectory.resolveVariantLabelKind('earbuds'), 'options');
    assert.equal(
      itemDirectory.catalogRowSlug({
        slug: 'apple-iphone-16-pro-256gb',
        item_slug: 'apple-iphone-16-pro',
      }),
      'apple-iphone-16-pro'
    );
  });

  it('detects all runtime import forms for rate-domain-core/rate-domain and allows type-only or shell imports', () => {
    const sampleFile = resolve(webSrcDir, 'lib', 'leaderboard-engine.ts');

    const forbiddenFixtures = [
      `import { MAX_VALID_VND_PRICE } from './rate-domain-core';`,
      `import { MAX_VALID_VND_PRICE } from './rate-domain';`,
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-core';`,
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain.ts';`,
      `import { type CanonicalCategorySlug, isCanonicalCategorySlug } from './rate-domain-core';`,
      `import './rate-domain-core';`,
      `import * as core from './rate-domain-core';`,
      `import type from './rate-domain-core';`,
      `export { MAX_VALID_VND_PRICE } from './rate-domain-core';`,
      `export * from './rate-domain';`,
      `export * as coreNs from './rate-domain-core';`,
      `import core = require('./rate-domain-core');`,
      `const mod = await import('./rate-domain-core');`,
      'const mod = await import(`./rate-domain`);',
      `const mod = await import(('./rate-domain-core'));`,
      `const mod = require('./rate-domain-core');`,
      `const mod = (require)('./rate-domain-core');`,
      `const resolved = require.resolve('./rate-domain-core');`,
      `const resolved = require['resolve']('./rate-domain-core');`,
      'const resolved = require[`resolve`]("./rate-domain-core");',
      `const resolved = require?.resolve('./rate-domain-core');`,
      `const resolved = require?.resolve?.('./rate-domain-core');`,
      `const metaResolved = import.meta.resolve('./rate-domain');`,
      'const metaResolved = import.meta[`resolve`]("./rate-domain");',
    ];

    for (const fixture of forbiddenFixtures) {
      const hits = collectRuntimeImports(fixture, false).filter((imp) => {
        const base = resolveSpecifierBase(sampleFile, imp.specifier);
        return base !== null && BANNED_DOMAIN_BASES.includes(base);
      });
      assert.equal(hits.length, 1, `AST guard must catch fixture: ${fixture}`);
    }

    const allowedFixtures = [
      `import type { CanonicalCategorySlug } from './rate-domain-core';`,
      `import { type CanonicalCategorySlug } from './rate-domain';`,
      `export type { CanonicalCategorySlug } from './rate-domain-core';`,
      `export type * from './rate-domain-core';`,
      `type CoreSlug = import('./rate-domain-core').CanonicalCategorySlug;`,
      `import { MAX_VALID_VND_PRICE, catalogRowSlug } from './rate-domain-shell';`,
      `import type { ItemCatalogRow } from './item-directory';`,
      `export const msg = "from './rate-domain-core'";`,
      `// import { MAX_VALID_VND_PRICE } from './rate-domain-core';\nexport const ok = true;`,
    ];

    for (const fixture of allowedFixtures) {
      const hits = collectRuntimeImports(fixture, false).filter((imp) => {
        const base = resolveSpecifierBase(sampleFile, imp.specifier);
        return base !== null && BANNED_DOMAIN_BASES.includes(base);
      });
      assert.deepEqual(hits, [], `AST guard must allow fixture: ${fixture}`);
    }
  });
});
