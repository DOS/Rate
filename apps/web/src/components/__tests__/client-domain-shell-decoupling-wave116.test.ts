import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as categoryEntitySlugs from '../../lib/category-entity-slugs';
import * as listingPriceCurrency from '../../lib/listing-price-currency';
import * as masterCategorySlug from '../../lib/master-category-slug';
import * as merchantPricingRisk from '../../lib/merchant-pricing-risk';
import * as placeCategorySlugs from '../../lib/place-category-slugs';
import * as rateDomain from '../../lib/rate-domain';
import * as rateDomainCore from '../../lib/rate-domain-core';
import * as rateDomainShell from '../../lib/rate-domain-shell';
import * as reviewConstants from '../../lib/review-constants';
import { sanitizeShoppingIntentCriteriaClient } from '../watchlist/shopping-intent-store';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

const LOCAL_EXTS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const;

const FORBIDDEN_DOMAIN_TARGETS = [
  'lib/rate-domain-shell.ts',
  'lib/master-category-slug.ts',
  'lib/rate-domain-core.ts',
  'lib/rate-domain.ts',
] as const;

const FORBIDDEN_DOMAIN_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_DOMAIN_TARGETS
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

function findStaticPathsToForbidden(startRel: string): string[] {
  const paths: string[] = [];
  const stack: Array<readonly [string, readonly string[]]> = [
    [startRel, [startRel]],
  ];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const [current, chain] = stack.pop()!;
    if (FORBIDDEN_DOMAIN_SET.has(current)) {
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

const DIRECTLY_DECOUPLED_CLIENT_MODULES = [
  {
    rel: 'components/leaderboard/ProductOffersExplorer.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        target: 'lib/merchant-pricing-risk.ts',
        symbols: [
          'formatMerchantPricingRiskSummaryText',
          'resolveMerchantPricingRisk',
        ],
      },
    ],
  },
  {
    rel: 'components/leaderboard/ProductValueCalculator.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/price-history/PriceHistorySection.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/product/item/ItemLazySizePanel.tsx',
    expectedLeaves: [
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/compare/VersusInteractiveScoreboard.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/merchants/MerchantDirectoryExplorer.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/contact/CommunityQuarantineSubmitForm.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/inspect/OriginCatalogMatchCard.tsx',
    expectedLeaves: [
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
  },
  {
    rel: 'components/watchlist/ShoppingIntentPanel.tsx',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/watchlist/shopping-intent-deltas.ts',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/places/PlacePhotoInteractivePanel.tsx',
    expectedLeaves: [
      { target: 'lib/review-constants.ts', symbols: ['REVIEW_IMAGES_MAX'] },
    ],
  },
] as const;

const DIRECTLY_DECOUPLED_TRANSITIVE_HELPERS = [
  {
    rel: 'lib/product-market-stats.ts',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'lib/discount-verdict-copy.ts',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'components/watchlist/shopping-intent-store.ts',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE', 'isOrganizationCategorySlug'],
      },
      {
        target: 'lib/listing-price-currency.ts',
        symbols: ['CANONICAL_CURRENCY_CATEGORY_SLUGS'],
      },
      {
        target: 'lib/place-category-slugs.ts',
        symbols: ['isPlaceCategorySlug'],
      },
    ],
  },
  {
    rel: 'components/assistant/assistant-intent-handoff.ts',
    expectedLeaves: [
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
] as const;

const TRANSITIVELY_CLEAN_MODULES = [
  'components/contact/CommunityQuarantineSubmitForm.tsx',
  'components/inspect/OriginCatalogMatchCard.tsx',
  'components/places/PlacePhotoInteractivePanel.tsx',
  'components/leaderboard/ProductValueCalculator.tsx',
  'components/price-history/PriceHistorySection.tsx',
  'components/watchlist/shopping-intent-deltas.ts',
  'lib/product-market-stats.ts',
  'lib/discount-verdict-copy.ts',
  'components/watchlist/shopping-intent-store.ts',
  'components/assistant/assistant-intent-handoff.ts',
] as const;

describe('DOS/Rate#4938 (Wave 116): decouple 11 client modules and 4 helpers from rate-domain-shell', () => {
  it('keeps review-constants.ts zero-dependency and equal to rate-domain-shell.REVIEW_IMAGES_MAX', () => {
    const info = parseModuleEdges('lib/review-constants.ts');
    assert.deepEqual(info.staticImports, []);
    assert.deepEqual(info.dynamicImports, []);

    assert.strictEqual(reviewConstants.REVIEW_IMAGES_MAX, 6);
    assert.strictEqual(
      reviewConstants.REVIEW_IMAGES_MAX,
      rateDomainShell.REVIEW_IMAGES_MAX
    );
    assert.strictEqual(
      reviewConstants.REVIEW_IMAGES_MAX,
      rateDomainCore.REVIEW_IMAGES_MAX
    );
    assert.strictEqual(
      reviewConstants.REVIEW_IMAGES_MAX,
      rateDomain.REVIEW_IMAGES_MAX
    );
  });

  it('enforces zero direct runtime imports of domain shells across all 11 client modules and 4 helpers', () => {
    const allTargets = [
      ...DIRECTLY_DECOUPLED_CLIENT_MODULES,
      ...DIRECTLY_DECOUPLED_TRANSITIVE_HELPERS,
    ];

    for (const target of allTargets) {
      const info = parseModuleEdges(target.rel);
      const allRuntimeTargets = [
        ...info.staticLocalTargets,
        ...info.dynamicLocalTargets,
      ];
      const forbiddenDirect = allRuntimeTargets.filter((resolved) =>
        FORBIDDEN_DOMAIN_SET.has(resolved)
      );
      assert.deepEqual(
        forbiddenDirect,
        [],
        `${target.rel} must have zero direct runtime imports of rate-domain-shell / master-category-slug / rate-domain-core / rate-domain`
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

  it('enforces zero transitive static imports of domain shells across the 6 transitively clean client modules and 4 helpers', () => {
    for (const rel of TRANSITIVELY_CLEAN_MODULES) {
      const violations = findStaticPathsToForbidden(rel);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero transitive static paths to rate-domain-shell / master-category-slug / rate-domain-core / rate-domain:\n${violations.join('\n')}`
      );
    }
  });

  it('verifies runtime reference identity and shopping-intent category validation parity', () => {
    assert.strictEqual(
      categoryEntitySlugs.MAX_VALID_VND_PRICE,
      rateDomainShell.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      listingPriceCurrency.resolveListingPriceCurrency,
      rateDomainShell.resolveListingPriceCurrency
    );
    assert.strictEqual(
      merchantPricingRisk.resolveMerchantPricingRisk,
      rateDomainShell.resolveMerchantPricingRisk
    );
    assert.strictEqual(
      merchantPricingRisk.formatMerchantPricingRiskSummaryText,
      rateDomainShell.formatMerchantPricingRiskSummaryText
    );
    assert.deepEqual(
      Array.from(listingPriceCurrency.CANONICAL_CURRENCY_CATEGORY_SLUGS).sort(),
      Array.from(masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS).sort()
    );

    // Every canonical category slug behaves identically under shopping-intent sanitization
    for (const slug of masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS) {
      const sanitized = sanitizeShoppingIntentCriteriaClient({
        categorySlug: slug,
      });
      assert.ok(sanitized !== null);
      const expectedAllowed =
        !placeCategorySlugs.isPlaceCategorySlug(slug) &&
        !categoryEntitySlugs.isOrganizationCategorySlug(slug);
      assert.equal(
        sanitized.categorySlug,
        expectedAllowed ? slug : null,
        `sanitizeShoppingIntentCriteriaClient parity failed for ${slug}`
      );
    }

    for (const invalid of [
      '',
      'unknown-category',
      '__proto__',
      'constructor',
      'prototype',
      null,
      undefined,
      42,
    ]) {
      const sanitized = sanitizeShoppingIntentCriteriaClient({
        categorySlug: invalid as never,
      });
      assert.ok(sanitized !== null);
      assert.equal(sanitized.categorySlug, null);
    }
  });

  it('self-tests the AST import collector against runtime bypass patterns and type-only imports', () => {
    const forbiddenFixtures = [
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';`,
      `import * as shell from '@/lib/rate-domain-shell';`,
      `import '@/lib/master-category-slug';`,
      `export { REVIEW_IMAGES_MAX } from '@/lib/rate-domain-shell';`,
      `export {} from '@/lib/rate-domain-shell';`,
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
      `import { type MerchantSummary } from '@/lib/rate-domain';`,
      `export type { MasterProduct } from '@/lib/rate-domain';`,
      `// import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';\nexport const x = 1;`,
      `export const s = "from '@/lib/rate-domain-shell'";`,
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

  it('enforces hygiene rules across all Wave 116 #4938 modified and created files', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    const files = [
      'lib/review-constants.ts',
      'lib/product-market-stats.ts',
      'lib/discount-verdict-copy.ts',
      'components/watchlist/shopping-intent-store.ts',
      'components/assistant/assistant-intent-handoff.ts',
      ...DIRECTLY_DECOUPLED_CLIENT_MODULES.map((m) => m.rel),
      'components/__tests__/client-domain-shell-decoupling-wave116.test.ts',
      'components/leaderboard/__tests__/catalog-place-reverse-rate-domain-shell-guards.test.ts',
      'components/contact/__tests__/contact-pdv-rate-domain-shell-guards.test.ts',
      'lib/__tests__/versus-leaderboard-rate-domain-shell-guards.test.ts',
      'lib/__tests__/client-rate-domain-shell-guards.test.ts',
      'lib/__tests__/compare-spec-watchlist-inspect-shell-guards.test.ts',
      'lib/__tests__/seo-og-path-shell-guards.test.ts',
      'app/[locale]/compare/[versus]/__tests__/versus-page-bootstrap-prune.test.ts',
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
