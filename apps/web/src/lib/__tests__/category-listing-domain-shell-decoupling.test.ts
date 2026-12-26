import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as categoryEntitySlugs from '../category-entity-slugs';
import * as dealRadarFormat from '../deal-radar-format';
import * as masterCategorySlug from '../master-category-slug';
import * as rateDomainShell from '../rate-domain-shell';
import * as compactClientProps from '../../components/product/compact-client-props';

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

function collectLocalePages(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectLocalePages(full, out);
    } else if (entry.name === 'page.tsx') {
      out.push(relative(webSrcDir, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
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

describe('DOS/Rate#4922: Full-app 108/108 route decoupling from rate-domain-shell and merchant-pricing-risk', () => {
  it('enforces 0/108 app/[locale]/**/page.tsx routes (including all 38 /[category] listings) reach domain shells via client boundaries', () => {
    const localePages = collectLocalePages(join(webSrcDir, 'app/[locale]'));
    assert.ok(
      localePages.length >= 108,
      `expected at least 108 locale pages, found ${localePages.length}`
    );

    // Confirm all 38 canonical category listing routes are covered.
    assert.equal(masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
    for (const slug of masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS) {
      const routeRel = `app/[locale]/${slug}/page.tsx`;
      assert.ok(
        localePages.includes(routeRel),
        `canonical category listing route missing: ${routeRel}`
      );
    }

    const forbiddenTargets = [
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
    ] as const;

    const violations: string[] = [];
    for (const route of localePages) {
      const clientEntries = collectRouteClientEntries(route);
      for (const entry of clientEntries) {
        for (const target of forbiddenTargets) {
          const paths = findStaticPaths(entry, target);
          for (const chain of paths) {
            violations.push(`${route} :: ${chain}`);
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Expected 0/${localePages.length} routes to reach domain shells via client boundaries, found ${violations.length}:\n${violations.join('\n')}`
    );
  });

  it('keeps category-entity-slugs.ts, master-category-slug.ts, ProductCard.tsx, and catalog-grid-item.ts strictly decoupled with full re-export compatibility', () => {
    // 1. category-entity-slugs.ts depends ONLY on the zero-runtime-import
    // place-category-slugs leaf (for isNonRetailCategoryOrEntity, DOS/Rate#4997).
    const entitySlugsInfo = parseModuleEdges('lib/category-entity-slugs.ts');
    assert.deepEqual(entitySlugsInfo.staticSpecifiers, [
      './place-category-slugs',
    ]);
    assert.deepEqual(entitySlugsInfo.dynamicSpecifiers, []);

    // Strict backwards-compatible re-export identity on rate-domain-shell.ts.
    assert.equal(
      rateDomainShell.isNonRetailCategoryOrEntity,
      categoryEntitySlugs.isNonRetailCategoryOrEntity
    );
    assert.equal(
      rateDomainShell.MAX_VALID_VND_PRICE,
      categoryEntitySlugs.MAX_VALID_VND_PRICE
    );
    assert.equal(
      rateDomainShell.WAVE_E2_SERVICE_CATEGORY_SLUGS,
      categoryEntitySlugs.WAVE_E2_SERVICE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E5_SERVICE_CATEGORY_SLUGS,
      categoryEntitySlugs.WAVE_E5_SERVICE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E6_SERVICE_CATEGORY_SLUGS,
      categoryEntitySlugs.WAVE_E6_SERVICE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.SERVICE_CATEGORY_SLUGS,
      categoryEntitySlugs.SERVICE_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.CHAIN_ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.CHAIN_ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.BANK_ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.BANK_ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.ORGANIZATION_CATEGORY_SLUGS,
      categoryEntitySlugs.ORGANIZATION_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.isWaveE2ServiceCategorySlug,
      categoryEntitySlugs.isWaveE2ServiceCategorySlug
    );
    assert.equal(
      rateDomainShell.isWaveE5ServiceCategorySlug,
      categoryEntitySlugs.isWaveE5ServiceCategorySlug
    );
    assert.equal(
      rateDomainShell.isWaveE6ServiceCategorySlug,
      categoryEntitySlugs.isWaveE6ServiceCategorySlug
    );
    assert.equal(
      rateDomainShell.isServiceCategorySlug,
      categoryEntitySlugs.isServiceCategorySlug
    );
    assert.equal(
      rateDomainShell.isOrganizationCategorySlug,
      categoryEntitySlugs.isOrganizationCategorySlug
    );

    // Functional checks on service and organization category predicates.
    for (const slug of categoryEntitySlugs.SERVICE_CATEGORY_SLUGS) {
      assert.equal(categoryEntitySlugs.isServiceCategorySlug(slug), true);
      assert.equal(categoryEntitySlugs.isOrganizationCategorySlug(slug), false);
    }
    for (const slug of categoryEntitySlugs.ORGANIZATION_CATEGORY_SLUGS) {
      assert.equal(categoryEntitySlugs.isOrganizationCategorySlug(slug), true);
      assert.equal(categoryEntitySlugs.isServiceCategorySlug(slug), false);
    }
    for (const other of [
      'smartphones',
      'laptops',
      'restaurants',
      '__proto__',
      'constructor',
      '',
      null,
      undefined,
      42,
    ]) {
      assert.equal(categoryEntitySlugs.isServiceCategorySlug(other), false);
      assert.equal(
        categoryEntitySlugs.isOrganizationCategorySlug(other),
        false
      );
    }

    // 2. master-category-slug.ts depends only on zero-domain leaf modules.
    const masterSlugInfo = parseModuleEdges('lib/master-category-slug.ts');
    assert.deepEqual([...masterSlugInfo.staticSpecifiers].sort(), [
      './canonical-category-slugs',
      './client-guards',
    ]);
    assert.deepEqual(masterSlugInfo.dynamicSpecifiers, []);
    assert.equal(
      rateDomainShell.ALL_CANONICAL_CATEGORY_SLUGS,
      masterCategorySlug.ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.CORE_TECH_CATEGORY_SLUGS,
      masterCategorySlug.CORE_TECH_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E1_CATEGORY_SLUGS,
      masterCategorySlug.WAVE_E1_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E3_CATEGORY_SLUGS,
      masterCategorySlug.WAVE_E3_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.WAVE_E6_PRODUCT_CATEGORY_SLUGS,
      masterCategorySlug.WAVE_E6_PRODUCT_CATEGORY_SLUGS
    );
    assert.equal(
      rateDomainShell.isCanonicalCategorySlug,
      masterCategorySlug.isCanonicalCategorySlug
    );
    assert.equal(
      rateDomainShell.getMasterProductCategorySlug,
      masterCategorySlug.getMasterProductCategorySlug
    );

    // 3. ProductCard.tsx uses zero-domain leaves directly.
    const productCardInfo = parseModuleEdges(
      'components/product/ProductCard.tsx'
    );
    assert.ok(
      productCardInfo.staticSpecifiers.includes('@/lib/category-entity-slugs')
    );
    assert.ok(
      productCardInfo.staticSpecifiers.includes('@/lib/place-category-slugs')
    );
    assert.ok(
      productCardInfo.staticSpecifiers.includes('@/lib/listing-price-currency')
    );
    for (const forbidden of [
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
      'lib/deal-radar.ts',
    ] as const) {
      assert.deepEqual(
        findStaticPaths('components/product/ProductCard.tsx', forbidden),
        [],
        `ProductCard.tsx must have zero eager paths to ${forbidden}`
      );
    }

    // 4. compactRadarSignalForClient lives in deal-radar-format.ts, re-exported by compact-client-props.ts,
    //    and imported directly from deal-radar-format.ts by catalog-grid-item.ts.
    assert.equal(
      compactClientProps.compactRadarSignalForClient,
      dealRadarFormat.compactRadarSignalForClient
    );
    const catalogGridItemInfo = parseModuleEdges(
      'components/catalog/catalog-grid-item.ts'
    );
    assert.ok(
      catalogGridItemInfo.staticSpecifiers.includes('@/lib/deal-radar-format')
    );
    assert.equal(
      catalogGridItemInfo.staticLocalTargets.includes(
        'components/product/compact-client-props.ts'
      ),
      false,
      'catalog-grid-item.ts must not import compact-client-props.ts'
    );
    for (const forbidden of [
      'lib/rate-domain-shell.ts',
      'lib/merchant-pricing-risk.ts',
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
    ] as const) {
      assert.deepEqual(
        findStaticPaths('components/catalog/CatalogProductGrid.tsx', forbidden),
        [],
        `CatalogProductGrid.tsx must have zero eager paths to ${forbidden}`
      );
    }
  });

  it('enforces hygiene rules across all Wave 115 #4922 files (zero em/en-dashes, zero 10-point scores, zero legacy brand)', () => {
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    const files = [
      'lib/category-entity-slugs.ts',
      'lib/master-category-slug.ts',
      'lib/rate-domain-shell.ts',
      'lib/deal-radar-format.ts',
      'components/product/ProductCard.tsx',
      'components/product/compact-client-props.ts',
      'components/catalog/catalog-grid-item.ts',
      'components/compare/compare-tray-presence.ts',
      'components/compare/__tests__/compare-tray-presence.test.ts',
      'lib/__tests__/public-routes-domain-shell-decoupling-4881.test.ts',
      'lib/__tests__/category-listing-domain-shell-decoupling.test.ts',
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
