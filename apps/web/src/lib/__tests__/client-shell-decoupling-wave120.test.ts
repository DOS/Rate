import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as canonicalCategorySlugs from '../canonical-category-slugs';
import * as categoryEntitySlugs from '../category-entity-slugs';
import * as masterCategorySlug from '../master-category-slug';
import * as rateDomain from '../rate-domain';
import * as rateDomainCore from '../rate-domain-core';
import * as rateDomainShell from '../rate-domain-shell';
import * as ratingScoreResolvers from '../rating-score-resolvers';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

const LOCAL_EXTS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const;

const FORBIDDEN_ALL_TARGETS = [
  'lib/rate-domain-shell.ts',
  'lib/master-category-slug.ts',
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
  'lib/merchant-pricing-risk.ts',
] as const;

const FORBIDDEN_SHELL_TARGETS = [
  'lib/rate-domain-shell.ts',
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
  'lib/merchant-pricing-risk.ts',
] as const;

const FORBIDDEN_DOMAIN_CORE_TARGETS = [
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
] as const;

const FORBIDDEN_ALL_SET: ReadonlySet<string> = new Set(FORBIDDEN_ALL_TARGETS);
const FORBIDDEN_SHELL_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_SHELL_TARGETS
);
const FORBIDDEN_DOMAIN_CORE_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_DOMAIN_CORE_TARGETS
);
const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;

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

function unwrapExpression(node: unknown): Record<string, unknown> | null {
  let current: unknown = node;
  let depth = 0;
  while (isAstNode(current) && depth < 16) {
    depth += 1;
    if (
      current.type === 'ParenthesisExpression' ||
      current.type === 'TsAsExpression' ||
      current.type === 'TsConstAssertion' ||
      current.type === 'TsSatisfiesExpression' ||
      current.type === 'TsNonNullExpression' ||
      current.type === 'TsTypeAssertion'
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
  return null;
}

function readStaticStringArg(arg: unknown): string | null {
  if (!isAstNode(arg)) return null;
  const expr = unwrapExpression(
    isAstNode(arg.expression) ? arg.expression : arg
  );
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
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamicImport = callee !== null && callee.type === 'Import';
      const isRequire =
        callee !== null &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      const calleeObj =
        callee !== null && callee.type === 'MemberExpression'
          ? unwrapExpression(callee.object)
          : null;
      const isRequireResolve =
        callee !== null &&
        calleeObj !== null &&
        calleeObj.type === 'Identifier' &&
        calleeObj.value === 'require' &&
        readMemberPropertyName(callee) === 'resolve';
      const isImportMetaResolve =
        callee !== null &&
        calleeObj !== null &&
        calleeObj.type === 'MetaProperty' &&
        calleeObj.kind === 'import.meta' &&
        readMemberPropertyName(callee) === 'resolve';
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
  forbiddenSet: ReadonlySet<string>,
  stopBoundaries?: ReadonlySet<string>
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
    if (current !== startRel && stopBoundaries?.has(current)) {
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

const REPOINTED_TARGETS = [
  {
    rel: 'lib/deals-url.ts',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['isOrganizationCategorySlug'],
      },
      {
        target: 'lib/place-category-slugs.ts',
        symbols: ['isPlaceCategorySlug'],
      },
    ],
  },
  {
    rel: 'components/assistant/AssistantSidebar.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE', 'isNonRetailCategoryOrEntity'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/business/BusinessListingsExplorer.tsx',
    expectedLeaves: [
      {
        target: 'lib/rating-score-resolvers.ts',
        symbols: [
          'resolveEffectiveReviewCount',
          'resolveMarketplaceAverageRating5',
        ],
      },
    ],
  },
  {
    rel: 'components/business/BusinessOwnerDashboard.tsx',
    expectedLeaves: [
      {
        target: 'lib/rating-score-resolvers.ts',
        symbols: [
          'resolveEffectiveReviewCount',
          'resolveMarketplaceAverageRating5',
        ],
      },
    ],
  },
  {
    rel: 'components/item/ChainBranchesSection.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        target: 'lib/rating-score-resolvers.ts',
        symbols: [
          'normalizeCompareFiveStarRating',
          'resolveCompareExpertRating10',
        ],
      },
    ],
  },
  {
    rel: 'components/item/ReverseRelatedItemsSection.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        target: 'lib/rating-score-resolvers.ts',
        symbols: [
          'normalizeCompareFiveStarRating',
          'resolveCompareExpertRating10',
        ],
      },
    ],
  },
  {
    rel: 'components/deals/DealFinderWorkspace.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCategoryVisibleInDirectory'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/deals/DealFinderSsrFacade.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCategoryVisibleInDirectory'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/deals/deals-export.ts',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE', 'isServiceCategorySlug'],
      },
    ],
  },
] as const;

describe('DOS/Rate#4997 (Wave 120): decouple 8 client components and deals-url from rate-domain-shell', () => {
  it('keeps all 3 zero-domain leaves compact, domain-free, and strictly identical across barrel re-exports', () => {
    // 1. rating-score-resolvers.ts
    const resolverSize = statSync(
      join(webSrcDir, 'lib/rating-score-resolvers.ts')
    ).size;
    assert.ok(
      resolverSize > 0 && resolverSize < 8 * 1024,
      `rating-score-resolvers.ts must stay compact (< 8 KB), got ${resolverSize} bytes`
    );
    const resolverEdges = parseModuleEdges('lib/rating-score-resolvers.ts');
    assert.deepEqual(
      [...resolverEdges.staticLocalTargets].sort(),
      [
        'lib/client-guards.ts',
        'lib/merchant-risk-score.ts',
        'lib/rating-display.ts',
      ],
      'rating-score-resolvers.ts must only import client-guards, merchant-risk-score, and rating-display at runtime'
    );
    assert.deepEqual(resolverEdges.dynamicLocalTargets, []);
    assert.deepEqual(
      findStaticPathsTo('lib/rating-score-resolvers.ts', FORBIDDEN_ALL_SET),
      [],
      'rating-score-resolvers.ts must have zero static paths to domain shells or master-category-slug'
    );

    const resolverSymbols = [
      'normalizeCompareFiveStarRating',
      'resolveStoredRatingScore',
      'resolveCompareEffectiveUserRating',
      'resolveMarketplaceAverageRating5',
      'resolveEffectiveReviewCount',
      'resolveCompareExpertRating10',
      'resolveCompareExpertRating5Shown',
    ] as const;

    for (const sym of resolverSymbols) {
      assert.strictEqual(
        ratingScoreResolvers[sym],
        rateDomainShell[sym],
        `rate-domain-shell.${sym} must preserve strict reference identity with rating-score-resolvers.${sym}`
      );
    }
    for (const sym of [
      'normalizeCompareFiveStarRating',
      'resolveStoredRatingScore',
      'resolveCompareEffectiveUserRating',
      'resolveMarketplaceAverageRating5',
      'resolveEffectiveReviewCount',
      'resolveCompareExpertRating10',
    ] as const) {
      assert.strictEqual(
        ratingScoreResolvers[sym],
        rateDomainCore[sym],
        `rate-domain-core.${sym} must preserve strict reference identity with rating-score-resolvers.${sym}`
      );
      assert.strictEqual(
        ratingScoreResolvers[sym],
        rateDomain[sym],
        `rate-domain.${sym} must preserve strict reference identity with rating-score-resolvers.${sym}`
      );
    }

    // 2. canonical-category-slugs.ts
    const canonicalSize = statSync(
      join(webSrcDir, 'lib/canonical-category-slugs.ts')
    ).size;
    assert.ok(
      canonicalSize > 0 && canonicalSize < 4 * 1024,
      `canonical-category-slugs.ts must stay compact (< 4 KB), got ${canonicalSize} bytes`
    );
    const canonicalEdges = parseModuleEdges('lib/canonical-category-slugs.ts');
    assert.deepEqual(canonicalEdges.staticImports, []);
    assert.deepEqual(canonicalEdges.dynamicImports, []);

    assert.strictEqual(
      canonicalCategorySlugs.CORE_TECH_CATEGORY_SLUGS,
      masterCategorySlug.CORE_TECH_CATEGORY_SLUGS
    );
    for (const sym of [
      'CORE_TECH_CATEGORY_SLUGS',
      'isCoreTechCategorySlug',
      'isCategoryVisibleInDirectory',
    ] as const) {
      assert.strictEqual(
        canonicalCategorySlugs[sym],
        rateDomainShell[sym],
        `rate-domain-shell.${sym} must preserve strict reference identity with canonical-category-slugs.${sym}`
      );
      assert.strictEqual(
        canonicalCategorySlugs[sym],
        rateDomainCore[sym],
        `rate-domain-core.${sym} must preserve strict reference identity with canonical-category-slugs.${sym}`
      );
      assert.strictEqual(
        canonicalCategorySlugs[sym],
        rateDomain[sym],
        `rate-domain.${sym} must preserve strict reference identity with canonical-category-slugs.${sym}`
      );
    }

    // 3. category-entity-slugs.ts
    const entityEdges = parseModuleEdges('lib/category-entity-slugs.ts');
    assert.deepEqual(entityEdges.staticLocalTargets, [
      'lib/place-category-slugs.ts',
    ]);
    assert.deepEqual(entityEdges.dynamicLocalTargets, []);
    assert.deepEqual(
      findStaticPathsTo('lib/category-entity-slugs.ts', FORBIDDEN_ALL_SET),
      [],
      'category-entity-slugs.ts must have zero static paths to domain shells or master-category-slug'
    );
    const entitySrc = readFileSync(
      join(webSrcDir, 'lib/category-entity-slugs.ts'),
      'utf8'
    );
    assert.ok(
      entitySrc.includes(
        "import type { CanonicalCategorySlug } from './canonical-category-slugs';"
      ),
      'category-entity-slugs.ts must import CanonicalCategorySlug type from ./canonical-category-slugs'
    );
    assert.strictEqual(
      categoryEntitySlugs.isNonRetailCategoryOrEntity,
      rateDomainShell.isNonRetailCategoryOrEntity
    );
    assert.strictEqual(
      categoryEntitySlugs.isNonRetailCategoryOrEntity,
      rateDomainCore.isNonRetailCategoryOrEntity
    );
    assert.strictEqual(
      categoryEntitySlugs.isNonRetailCategoryOrEntity,
      rateDomain.isNonRetailCategoryOrEntity
    );
  });

  it('enforces exact leaf imports and zero direct domain-shell imports across all 9 target modules', () => {
    for (const target of REPOINTED_TARGETS) {
      const info = parseModuleEdges(target.rel);
      const allDirectTargets = [
        ...info.staticLocalTargets,
        ...info.dynamicLocalTargets,
      ];
      const forbiddenDirect = allDirectTargets.filter((resolved) =>
        FORBIDDEN_ALL_SET.has(resolved)
      );
      assert.deepEqual(
        forbiddenDirect,
        [],
        `${target.rel} must have zero direct runtime imports of rate-domain-shell / master-category-slug / rate-domain-core / rate-domain / merchant-pricing-risk: ${forbiddenDirect.join(', ')}`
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

  it('enforces zero static transitive paths to rate-domain-shell and master-category-slug across decoupled module graphs', () => {
    // Fully decoupled modules: zero transitive paths to any domain shell OR master-category-slug
    for (const rel of [
      'lib/deals-url.ts',
      'components/business/BusinessListingsExplorer.tsx',
      'components/business/BusinessOwnerDashboard.tsx',
      'components/item/ChainBranchesSection.tsx',
      'components/item/ReverseRelatedItemsSection.tsx',
    ] as const) {
      const violations = findStaticPathsTo(rel, FORBIDDEN_ALL_SET);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero static transitive paths to rate-domain-shell / master-category-slug / rate-domain-core / rate-domain / merchant-pricing-risk:\n${violations.join('\n')}`
      );
    }

    // AssistantSidebar: zero transitive paths to rate-domain-shell / rate-domain-core / rate-domain / merchant-pricing-risk
    // (compare-tray.ts & watchlist-store.ts legitimately use master-category-slug.ts per Wave 118 #4966).
    const assistantViolations = findStaticPathsTo(
      'components/assistant/AssistantSidebar.tsx',
      FORBIDDEN_SHELL_SET
    );
    assert.deepEqual(
      assistantViolations,
      [],
      `AssistantSidebar.tsx must have zero static transitive paths to rate-domain-shell / rate-domain-core / rate-domain / merchant-pricing-risk:\n${assistantViolations.join('\n')}`
    );

    // Deals modules: zero transitive paths to rate-domain-core / rate-domain,
    // and zero paths to rate-domain-shell / master-category-slug / merchant-pricing-risk
    // outside pre-existing deals-scoring.ts and compare-tray-presence.ts boundaries.
    const dealsKnownBoundaries = new Set([
      'components/deals/deals-scoring.ts',
      'components/compare/compare-tray-presence.ts',
    ]);
    for (const rel of [
      'components/deals/DealFinderWorkspace.tsx',
      'components/deals/DealFinderSsrFacade.tsx',
      'components/deals/deals-export.ts',
    ] as const) {
      const coreViolations = findStaticPathsTo(rel, FORBIDDEN_DOMAIN_CORE_SET);
      assert.deepEqual(
        coreViolations,
        [],
        `${rel} must have zero static transitive paths to rate-domain-core / rate-domain:\n${coreViolations.join('\n')}`
      );
      const boundedViolations = findStaticPathsTo(
        rel,
        FORBIDDEN_ALL_SET,
        dealsKnownBoundaries
      );
      assert.deepEqual(
        boundedViolations,
        [],
        `${rel} must not reach rate-domain-shell / master-category-slug / merchant-pricing-risk directly or via deals-url:\n${boundedViolations.join('\n')}`
      );
    }
  });

  it('preserves exact behavioral and adversarial-input parity on all extracted leaf functions', () => {
    // rating-score-resolvers
    assert.equal(ratingScoreResolvers.normalizeCompareFiveStarRating(4.5), 4.5);
    assert.equal(ratingScoreResolvers.normalizeCompareFiveStarRating(8.8), 4.4);
    assert.equal(ratingScoreResolvers.normalizeCompareFiveStarRating(90), 4.5);
    assert.equal(ratingScoreResolvers.normalizeCompareFiveStarRating(-0), 0);
    assert.equal(ratingScoreResolvers.normalizeCompareFiveStarRating(101), 0);
    assert.equal(
      ratingScoreResolvers.normalizeCompareFiveStarRating('4,75'),
      4.75
    );

    assert.equal(
      ratingScoreResolvers.resolveStoredRatingScore({ rating_score: 4.625 }),
      4.625
    );
    assert.equal(
      ratingScoreResolvers.resolveStoredRatingScore(
        Object.create({ rating_score: 4.8 })
      ),
      0
    );

    assert.equal(
      ratingScoreResolvers.resolveCompareEffectiveUserRating({
        rating_score: 4.55,
        user_rating_weighted: 4.2,
        average_rating: 4.9,
        total_reviews: 20,
      }),
      4.55
    );
    assert.equal(
      ratingScoreResolvers.resolveCompareEffectiveUserRating({
        user_rating_weighted: 0,
        average_rating: 4.8,
        total_reviews: 12,
        authentic_review_count: 0,
      }),
      0
    );
    assert.equal(
      ratingScoreResolvers.resolveMarketplaceAverageRating5({
        average_rating: 4.7,
        total_reviews: 0,
      }),
      0
    );
    assert.equal(
      ratingScoreResolvers.resolveMarketplaceAverageRating5({
        average_rating: 4.7,
        total_reviews: 15,
        authentic_review_count: 10,
      }),
      4.7
    );
    assert.equal(
      ratingScoreResolvers.resolveEffectiveReviewCount({
        authentic_review_count: 0,
        total_reviews: 42,
      }),
      0
    );
    assert.equal(
      ratingScoreResolvers.resolveEffectiveReviewCount({
        authentic_review_count: null,
        total_reviews: 42,
      }),
      42
    );
    assert.equal(
      ratingScoreResolvers.resolveCompareExpertRating10({ expert_rating: 4.4 }),
      8.8
    );
    assert.equal(
      ratingScoreResolvers.resolveCompareExpertRating5Shown({
        expert_rating: 8.6,
      }),
      4.3
    );

    // Revoked proxy and throwing getter safety
    const { proxy: revokedProxy, revoke } = Proxy.revocable(
      { rating_score: 4.5, expert_rating: 8.5, total_reviews: 10 },
      {}
    );
    revoke();
    assert.equal(
      ratingScoreResolvers.resolveStoredRatingScore(revokedProxy as never),
      0
    );
    assert.equal(
      ratingScoreResolvers.resolveCompareExpertRating10(revokedProxy as never),
      null
    );
    assert.equal(
      ratingScoreResolvers.resolveCompareExpertRating5Shown(
        revokedProxy as never
      ),
      null
    );
    assert.equal(
      ratingScoreResolvers.resolveEffectiveReviewCount(revokedProxy as never),
      0
    );

    // canonical-category-slugs helpers
    assert.deepEqual(
      [...canonicalCategorySlugs.CORE_TECH_CATEGORY_SLUGS],
      ['smartphones', 'tablets', 'laptops', 'smartwatches', 'earbuds']
    );
    assert.equal(
      canonicalCategorySlugs.isCoreTechCategorySlug('smartphones'),
      true
    );
    assert.equal(canonicalCategorySlugs.isCoreTechCategorySlug('cafes'), false);
    assert.equal(canonicalCategorySlugs.isCoreTechCategorySlug(null), false);
    assert.equal(
      canonicalCategorySlugs.isCategoryVisibleInDirectory('smartphones', 0),
      true
    );
    assert.equal(
      canonicalCategorySlugs.isCategoryVisibleInDirectory('tvs', 0),
      false
    );
    assert.equal(
      canonicalCategorySlugs.isCategoryVisibleInDirectory('tvs', 5),
      true
    );
    assert.equal(
      canonicalCategorySlugs.isCategoryVisibleInDirectory('tvs', 0, 'tvs'),
      true
    );

    // category-entity-slugs isNonRetailCategoryOrEntity
    assert.equal(
      categoryEntitySlugs.isNonRetailCategoryOrEntity('cafes'),
      true
    );
    assert.equal(
      categoryEntitySlugs.isNonRetailCategoryOrEntity('banks'),
      true
    );
    assert.equal(
      categoryEntitySlugs.isNonRetailCategoryOrEntity('smartphones', 'place'),
      true
    );
    assert.equal(
      categoryEntitySlugs.isNonRetailCategoryOrEntity(
        'smartphones',
        'organization'
      ),
      true
    );
    assert.equal(
      categoryEntitySlugs.isNonRetailCategoryOrEntity('smartphones', 'product'),
      false
    );
  });

  it('self-tests the AST import collector against runtime bypass forms and type-only imports', () => {
    const forbiddenFixtures = [
      `import { resolveEffectiveReviewCount } from '@/lib/rate-domain-shell';`,
      `import * as shell from '@/lib/rate-domain-shell';`,
      `import '@/lib/master-category-slug';`,
      `export { isCoreTechCategorySlug } from '@/lib/rate-domain-shell';`,
      `export {} from '@/lib/master-category-slug';`,
      `export * from '@/lib/rate-domain-core';`,
      `import shell = require('@/lib/rate-domain');`,
      `const m = await import(('@/lib/rate-domain-shell' as const));`,
      `const m = require('@/lib/master-category-slug');`,
      `const p = require['resolve']('@/lib/rate-domain-core');`,
      `const u = import.meta['resolve']('@/lib/rate-domain-shell');`,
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
      `import { type MasterProduct } from '@/lib/rate-domain';`,
      `export type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';`,
      `// import { resolveEffectiveReviewCount } from '@/lib/rate-domain-shell';\nexport const x = 1;`,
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

  it('enforces source hygiene (zero em/en-dashes and spacing in / 10) across Wave 120 files', () => {
    const filesToCheck = [
      'lib/rating-score-resolvers.ts',
      'lib/canonical-category-slugs.ts',
      'lib/category-entity-slugs.ts',
      'lib/master-category-slug.ts',
      'lib/rate-domain-shell.ts',
      'lib/deals-url.ts',
      'components/assistant/AssistantSidebar.tsx',
      'components/business/BusinessListingsExplorer.tsx',
      'components/business/BusinessOwnerDashboard.tsx',
      'components/deals/DealFinderWorkspace.tsx',
      'components/deals/DealFinderSsrFacade.tsx',
      'components/deals/deals-export.ts',
      'components/item/ChainBranchesSection.tsx',
      'components/item/ReverseRelatedItemsSection.tsx',
      'lib/__tests__/client-shell-decoupling-wave120.test.ts',
    ] as const;

    for (const rel of filesToCheck) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        DASH_RE,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    for (const rel of [
      'lib/rating-score-resolvers.ts',
      'lib/rate-domain-shell.ts',
    ] as const) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /\/10\b/,
        `${rel} must keep spacing in num / 10 so rating-stars-guard stays green`
      );
    }
  });
});
