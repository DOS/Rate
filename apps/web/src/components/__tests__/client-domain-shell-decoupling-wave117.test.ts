import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as canonicalCategorySlugs from '../../lib/canonical-category-slugs';
import * as categoryEntitySlugs from '../../lib/category-entity-slugs';
import * as masterCategorySlug from '../../lib/master-category-slug';
import * as merchantRiskScore from '../../lib/merchant-risk-score';
import * as merchantRiskTone from '../../lib/merchant-risk-tone';
import * as placeCategorySlugs from '../../lib/place-category-slugs';
import * as rateDomain from '../../lib/rate-domain';
import * as rateDomainCore from '../../lib/rate-domain-core';
import * as rateDomainShell from '../../lib/rate-domain-shell';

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

const REPOINTED_MODULES = [
  {
    rel: 'lib/merchant-risk-tone.ts',
    expectedLeaves: [
      {
        target: 'lib/merchant-risk-score.ts',
        symbols: [
          'hasReviewRiskEvidence',
          'knownDosafeRiskScore',
          'reviewRiskScoreOrNull',
        ],
      },
    ],
  },
  {
    rel: 'lib/merchant-trust-badge.ts',
    expectedLeaves: [
      {
        target: 'lib/merchant-risk-score.ts',
        symbols: [
          'hasReviewRiskEvidence',
          'knownDosafeRiskScore',
          'reviewRiskScoreOrNull',
        ],
      },
    ],
  },
  {
    rel: 'lib/business-directory.ts',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
    ],
  },
  {
    rel: 'components/leaderboard/ProductShareAuditButton.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['ALL_CANONICAL_CATEGORY_SLUGS'],
      },
      {
        target: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
  },
  {
    rel: 'app/[locale]/components/list-sidebar-one.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        target: 'lib/place-category-slugs.ts',
        symbols: ['isPlaceCategorySlug'],
      },
    ],
  },
  {
    rel: 'components/requests/ReviewRequestsClient.tsx',
    expectedLeaves: [
      {
        target: 'lib/canonical-category-slugs.ts',
        symbols: ['isCanonicalCategorySlug'],
      },
    ],
  },
] as const;

const TRANSITIVELY_CLEAN_MODULES = [
  'components/leaderboard/ProductOffersExplorer.tsx',
  'components/merchants/MerchantDirectoryExplorer.tsx',
  'components/product/item/ItemLazySizePanel.tsx',
  'components/leaderboard/ProductShareAuditButton.tsx',
  'app/[locale]/components/list-sidebar-one.tsx',
  'components/requests/ReviewRequestsClient.tsx',
  'lib/merchant-risk-tone.ts',
  'lib/merchant-trust-badge.ts',
  'lib/business-directory.ts',
  'lib/og-truth-card-path.ts',
] as const;

describe('DOS/Rate#4951 (Wave 117): extract canonical-category-slugs and merchant-risk-score leaves', () => {
  it('keeps canonical-category-slugs.ts zero-dependency, compact, and identical across re-exports', () => {
    const filePath = join(webSrcDir, 'lib/canonical-category-slugs.ts');
    const byteSize = statSync(filePath).size;
    assert.ok(
      byteSize > 0 && byteSize < 4 * 1024,
      `canonical-category-slugs.ts must stay compact (< 4 KB), got ${byteSize} bytes`
    );

    const info = parseModuleEdges('lib/canonical-category-slugs.ts');
    assert.deepEqual(info.staticImports, []);
    assert.deepEqual(info.dynamicImports, []);

    const expectedOrderedSlugs = [
      ...masterCategorySlug.CORE_TECH_CATEGORY_SLUGS,
      ...masterCategorySlug.WAVE_E1_CATEGORY_SLUGS,
      ...categoryEntitySlugs.WAVE_E2_SERVICE_CATEGORY_SLUGS,
      ...masterCategorySlug.WAVE_E3_CATEGORY_SLUGS,
      ...placeCategorySlugs.WAVE_E4_PLACE_CATEGORY_SLUGS,
      ...placeCategorySlugs.WAVE_E5_PLACE_CATEGORY_SLUGS,
      ...categoryEntitySlugs.WAVE_E5_SERVICE_CATEGORY_SLUGS,
      ...masterCategorySlug.WAVE_E6_PRODUCT_CATEGORY_SLUGS,
      ...categoryEntitySlugs.WAVE_E6_SERVICE_CATEGORY_SLUGS,
      ...placeCategorySlugs.REAL_ESTATE_PLACE_CATEGORY_SLUGS,
      ...categoryEntitySlugs.REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
      ...categoryEntitySlugs.CHAIN_ORGANIZATION_CATEGORY_SLUGS,
      ...categoryEntitySlugs.BANK_ORGANIZATION_CATEGORY_SLUGS,
      ...placeCategorySlugs.BANK_BRANCH_PLACE_CATEGORY_SLUGS,
      ...categoryEntitySlugs.HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
      ...categoryEntitySlugs.TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
      ...placeCategorySlugs.HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
      ...placeCategorySlugs.SCHOOL_PLACE_CATEGORY_SLUGS,
    ];
    assert.equal(
      canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS.length,
      38
    );
    assert.deepEqual(
      [...canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS],
      expectedOrderedSlugs
    );

    // Backwards-compatible strict reference identity across all barrels
    assert.strictEqual(
      canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS,
      masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.strictEqual(
      canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS,
      rateDomainShell.ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.strictEqual(
      canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS,
      rateDomainCore.ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.strictEqual(
      canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS,
      rateDomain.ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.strictEqual(
      canonicalCategorySlugs.isCanonicalCategorySlug,
      masterCategorySlug.isCanonicalCategorySlug
    );
    assert.strictEqual(
      canonicalCategorySlugs.isCanonicalCategorySlug,
      rateDomainShell.isCanonicalCategorySlug
    );
    assert.strictEqual(
      canonicalCategorySlugs.isCanonicalCategorySlug,
      rateDomainCore.isCanonicalCategorySlug
    );
    assert.strictEqual(
      canonicalCategorySlugs.isCanonicalCategorySlug,
      rateDomain.isCanonicalCategorySlug
    );

    for (const slug of canonicalCategorySlugs.ALL_CANONICAL_CATEGORY_SLUGS) {
      assert.equal(canonicalCategorySlugs.isCanonicalCategorySlug(slug), true);
    }
    for (const bad of [
      '',
      'unknown',
      '__proto__',
      'constructor',
      'prototype',
      null,
      undefined,
      123,
    ]) {
      assert.equal(canonicalCategorySlugs.isCanonicalCategorySlug(bad), false);
    }
  });

  it('keeps merchant-risk-score.ts free of domain imports and identical across re-exports', () => {
    const info = parseModuleEdges('lib/merchant-risk-score.ts');
    assert.deepEqual(info.staticLocalTargets, ['lib/client-guards.ts']);
    assert.deepEqual(info.dynamicLocalTargets, []);
    assert.deepEqual(
      findStaticPathsToForbidden('lib/merchant-risk-score.ts'),
      []
    );

    // Strict reference identity across merchant-risk-score, merchant-risk-tone, and domain barrels
    assert.strictEqual(
      merchantRiskScore.parseFiniteNumericSpec,
      rateDomainShell.parseFiniteNumericSpec
    );
    assert.strictEqual(
      merchantRiskScore.parseFiniteNumericSpec,
      rateDomainCore.parseFiniteNumericSpec
    );

    for (const sym of [
      'hasReviewRiskEvidence',
      'knownDosafeRiskScore',
      'reviewRiskScoreOrNull',
    ] as const) {
      assert.strictEqual(merchantRiskScore[sym], merchantRiskTone[sym]);
      assert.strictEqual(merchantRiskScore[sym], rateDomainShell[sym]);
      assert.strictEqual(merchantRiskScore[sym], rateDomainCore[sym]);
    }

    // Functional sanity & edge-case checks
    assert.equal(merchantRiskScore.parseFiniteNumericSpec('4,5'), 4.5);
    assert.equal(merchantRiskScore.parseFiniteNumericSpec(-0), 0);
    assert.ok(Object.is(merchantRiskScore.parseFiniteNumericSpec(-0), 0));
    assert.ok(Number.isNaN(merchantRiskScore.parseFiniteNumericSpec('0x10')));
    assert.ok(Number.isNaN(merchantRiskScore.parseFiniteNumericSpec('\uD800')));

    assert.equal(merchantRiskScore.hasReviewRiskEvidence(null), true);
    assert.equal(
      merchantRiskScore.hasReviewRiskEvidence({ total_reviews: 0 }),
      false
    );
    assert.equal(
      merchantRiskScore.hasReviewRiskEvidence({ total_reviews: 5 }),
      true
    );

    assert.equal(
      merchantRiskScore.knownDosafeRiskScore({
        dosafe_risk_score: 0,
        dosafe_risk_known: false,
      }),
      null
    );
    assert.equal(
      merchantRiskScore.knownDosafeRiskScore({
        dosafe_risk_score: 14,
        dosafe_risk_known: true,
      }),
      14
    );
    assert.equal(
      merchantRiskScore.knownDosafeRiskScore({ dosafe_risk_score: 140 }),
      100
    );

    assert.equal(
      merchantRiskScore.reviewRiskScoreOrNull({
        review_risk_score: 12,
        review_risk_breakdown: { total_reviews: 0 },
      }),
      null
    );
    assert.equal(
      merchantRiskScore.reviewRiskScoreOrNull({
        review_risk_score: '18.6',
        review_risk_breakdown: { total_reviews: 4 },
      }),
      19
    );
  });

  it('enforces exact leaf imports and zero direct domain-shell imports across all 6 repointed modules', () => {
    for (const target of REPOINTED_MODULES) {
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

  it('enforces zero static transitive imports of rate-domain-shell, master-category-slug, rate-domain-core, or rate-domain across all 10 target modules', () => {
    for (const rel of TRANSITIVELY_CLEAN_MODULES) {
      const violations = findStaticPathsToForbidden(rel);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero transitive static paths to rate-domain-shell / master-category-slug / rate-domain-core / rate-domain:\n${violations.join('\n')}`
      );
    }
  });

  it('self-tests the AST import collector against runtime bypass patterns and type-only imports', () => {
    const forbiddenFixtures = [
      `import { isCanonicalCategorySlug } from '@/lib/rate-domain-shell';`,
      `import * as slugs from '@/lib/master-category-slug';`,
      `import '@/lib/rate-domain-shell';`,
      `export { knownDosafeRiskScore } from '@/lib/rate-domain-shell';`,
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
      `import { type RateCategoryItem } from '@/lib/rate-domain';`,
      `export type { MasterProduct } from '@/lib/rate-domain';`,
      `// import { isCanonicalCategorySlug } from '@/lib/rate-domain-shell';\nexport const x = 1;`,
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

  it('enforces hygiene rules across all Wave 117 #4951 modified and created files', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    const files = [
      'lib/canonical-category-slugs.ts',
      'lib/merchant-risk-score.ts',
      'lib/master-category-slug.ts',
      'lib/rate-domain-shell.ts',
      'lib/merchant-risk-tone.ts',
      'lib/merchant-trust-badge.ts',
      'lib/business-directory.ts',
      'components/leaderboard/ProductShareAuditButton.tsx',
      'components/requests/ReviewRequestsClient.tsx',
      'app/[locale]/components/list-sidebar-one.tsx',
      'components/__tests__/client-domain-shell-decoupling-wave117.test.ts',
      'components/compare/__tests__/compare-tray-presence.test.ts',
      'components/contact/__tests__/contact-pdv-rate-domain-shell-guards.test.ts',
      'components/requests/__tests__/lazy-review-requests-client.test.ts',
      'app/[locale]/components/__tests__/lazy-list-sidebar-one.test.ts',
      'lib/__tests__/place-display-shell-guards.test.ts',
      'lib/__tests__/category-listing-domain-shell-decoupling.test.ts',
      'lib/__tests__/seo-og-path-shell-guards.test.ts',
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
      if (
        rel !==
        'components/requests/__tests__/lazy-review-requests-client.test.ts'
      ) {
        assert.equal(
          forbiddenTenScaleRe.test(src),
          false,
          `${rel} must not contain 10-point ratings`
        );
      }
    }
  });
});
