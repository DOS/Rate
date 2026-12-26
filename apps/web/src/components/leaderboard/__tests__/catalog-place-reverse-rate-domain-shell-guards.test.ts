import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as dealRadar from '../../../lib/deal-radar';
import * as dealRadarClient from '../../../lib/deal-radar-client';
import * as itemDirectory from '../../../lib/item-directory';
import * as rateDomain from '../../../lib/rate-domain';
import * as rateDomainCore from '../../../lib/rate-domain-core';
import * as rateDomainShell from '../../../lib/rate-domain-shell';
import {
  buildCatalogJsonProductEntry,
  resolveCatalogExportSlug,
} from '../CategoryCatalogToolbar';
import { buildReverseSourceHref } from '../../item/ReverseRelatedItemsSection';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const TARGET_FILES = [
  {
    rel: 'components/leaderboard/CategoryCatalogToolbar.tsx',
    expectedShellSymbols: [
      'MAX_VALID_VND_PRICE',
      'catalogRowSlug',
      'getMasterProductCategorySlug',
      'isCanonicalCategorySlug',
      'resolveCompareEffectiveUserRating',
      'resolveCompareExpertRating10',
      'resolveListingPriceCurrency',
    ],
    expectedRadarClientSymbols: [
      'RADAR_CSV_HEADERS',
      'getRadarSignal',
      'radarCsvCells',
      'radarExportFields',
      'radarMarkdownCell',
    ],
  },
  {
    rel: 'components/places/PlacePhotoInteractivePanel.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedLeafImports: [
      {
        specifier: '@/lib/review-constants',
        symbols: ['REVIEW_IMAGES_MAX'],
      },
    ],
    expectedRadarClientSymbols: [],
  },
  {
    rel: 'components/item/ReverseRelatedItemsSection.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedLeafImports: [
      {
        specifier: '@/lib/canonical-category-slugs',
        symbols: ['isCanonicalCategorySlug'],
      },
      {
        specifier: '@/lib/rating-score-resolvers',
        symbols: [
          'normalizeCompareFiveStarRating',
          'resolveCompareExpertRating10',
        ],
      },
    ],
    expectedRadarClientSymbols: [],
  },
] as const;

const FORBIDDEN_RUNTIME_SPECIFIER_RE =
  /(?:^|\/)(?:rate-(?:domain(?:-core)?|api)|deal-radar|item-directory)(?:\.[cm]?[jt]sx?)?$|^@repo\/shared-data\/rules(?:\/|$)/;
const SHELL_SPECIFIER = '@/lib/rate-domain-shell';
const RADAR_CLIENT_SPECIFIER = '@/lib/deal-radar-client';
const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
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

function readMemberPropertyName(node: Record<string, unknown>): string | null {
  const prop = node.property;
  if (!isAstNode(prop)) return null;
  if (prop.type === 'Identifier' && typeof prop.value === 'string') {
    return prop.value;
  }
  if (
    prop.type === 'Computed' &&
    isAstNode(prop.expression) &&
    prop.expression.type === 'StringLiteral' &&
    typeof prop.expression.value === 'string'
  ) {
    return prop.expression.value;
  }
  return null;
}

/**
 * Parses TypeScript/TSX source via SWC and collects every runtime module
 * specifier (static imports, re-exports, `import = require(...)`, dynamic
 * `import(...)`, `require(...)`, `require.resolve(...)`, and
 * `import.meta.resolve(...)`), ignoring pure type-only imports/re-exports
 * and comments/regexes/strings.
 */
function collectRuntimeImports(source: string): RuntimeImportRecord[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: true,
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
        const hasRuntimeSpec =
          specifiers.length === 0 ||
          specifiers.some(
            (spec) => isAstNode(spec) && spec.isTypeOnly !== true
          );
        if (hasRuntimeSpec) {
          found.push({ specifier, importedNames: [] });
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
        readMemberPropertyName(callee) === 'resolve';
      const isImportMetaResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'MetaProperty' &&
        readMemberPropertyName(callee) === 'resolve';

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

describe('Catalog toolbar, place photos & reverse links rate-domain-shell migration (DOS/Rate#4001)', () => {
  it('bans runtime imports from rate-domain, rate-domain-core, deal-radar, item-directory, rate-api, and shared-data/rules in all 3 components', () => {
    for (const target of TARGET_FILES) {
      const fullPath = join(webSrcDir, target.rel);
      const src = readFileSync(fullPath, 'utf8');
      const runtimeImports = collectRuntimeImports(src);

      const forbidden = runtimeImports.filter((imp) =>
        FORBIDDEN_RUNTIME_SPECIFIER_RE.test(imp.specifier)
      );
      assert.deepEqual(
        forbidden,
        [],
        `${target.rel} must not have runtime imports from rate-domain / rate-domain-core / deal-radar / item-directory / rate-api / shared-data/rules`
      );

      const shellImports = runtimeImports.filter(
        (imp) => imp.specifier === SHELL_SPECIFIER
      );
      if (target.expectedShellSymbols.length > 0) {
        assert.ok(
          shellImports.length > 0,
          `${target.rel} must import its lightweight domain helpers from ${SHELL_SPECIFIER}`
        );
        const shellNames = new Set(
          shellImports.flatMap((imp) => imp.importedNames)
        );
        for (const sym of target.expectedShellSymbols) {
          assert.ok(
            shellNames.has(sym),
            `${target.rel} must import ${sym} from ${SHELL_SPECIFIER}`
          );
        }
      } else {
        assert.deepEqual(
          shellImports,
          [],
          `${target.rel} must not import from ${SHELL_SPECIFIER}`
        );
      }

      if ('expectedLeafImports' in target) {
        for (const leaf of target.expectedLeafImports) {
          const leafImports = runtimeImports.filter(
            (imp) => imp.specifier === leaf.specifier
          );
          assert.ok(
            leafImports.length > 0,
            `${target.rel} must import its zero-domain leaf helpers from ${leaf.specifier}`
          );
          const leafNames = new Set(
            leafImports.flatMap((imp) => imp.importedNames)
          );
          for (const sym of leaf.symbols) {
            assert.ok(
              leafNames.has(sym),
              `${target.rel} must import ${sym} from ${leaf.specifier}`
            );
          }
        }
      }

      if (target.expectedRadarClientSymbols.length > 0) {
        const radarImports = runtimeImports.filter(
          (imp) => imp.specifier === RADAR_CLIENT_SPECIFIER
        );
        assert.ok(
          radarImports.length > 0,
          `${target.rel} must import deal radar helpers from ${RADAR_CLIENT_SPECIFIER}`
        );
        const radarNames = new Set(
          radarImports.flatMap((imp) => imp.importedNames)
        );
        for (const sym of target.expectedRadarClientSymbols) {
          assert.ok(
            radarNames.has(sym),
            `${target.rel} must import ${sym} from ${RADAR_CLIENT_SPECIFIER}`
          );
        }
      }

      assert.doesNotMatch(
        src,
        DASH_RE,
        `${target.rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }

    const shellSrc = readFileSync(
      join(webSrcDir, 'lib/rate-domain-shell.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      shellSrc,
      DASH_RE,
      'rate-domain-shell.ts must not contain em-dashes, en-dashes, or HTML dash entities'
    );
    assert.doesNotMatch(
      shellSrc,
      /\/10\b/,
      'rate-domain-shell.ts must keep spacing in num / 10 so home-cwv-payload guard stays green'
    );

    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.doesNotMatch(
      selfSrc,
      DASH_RE,
      'catalog-place-reverse-rate-domain-shell-guards.test.ts must not contain em-dashes or en-dashes'
    );
  });

  it('verifies runtime symbol identity across rate-domain-shell, rate-domain-core, rate-domain, item-directory, and deal-radar-client', () => {
    assert.strictEqual(rateDomainShell.REVIEW_IMAGES_MAX, 6);
    assert.strictEqual(
      rateDomainShell.REVIEW_IMAGES_MAX,
      rateDomainCore.REVIEW_IMAGES_MAX
    );
    assert.strictEqual(
      rateDomainShell.REVIEW_IMAGES_MAX,
      rateDomain.REVIEW_IMAGES_MAX
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareExpertRating10,
      rateDomainCore.resolveCompareExpertRating10
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareExpertRating10,
      rateDomain.resolveCompareExpertRating10
    );
    assert.strictEqual(
      rateDomainShell.catalogRowSlug,
      itemDirectory.catalogRowSlug
    );
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomain.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductCategorySlug,
      rateDomain.getMasterProductCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isCanonicalCategorySlug,
      rateDomain.isCanonicalCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.normalizeCompareFiveStarRating,
      rateDomain.normalizeCompareFiveStarRating
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareEffectiveUserRating,
      rateDomain.resolveCompareEffectiveUserRating
    );
    assert.strictEqual(
      rateDomainShell.resolveListingPriceCurrency,
      rateDomain.resolveListingPriceCurrency
    );
    assert.strictEqual(
      dealRadarClient.getRadarSignal,
      dealRadar.getRadarSignal
    );
    assert.strictEqual(dealRadarClient.radarCsvCells, dealRadar.radarCsvCells);
    assert.strictEqual(
      dealRadarClient.radarExportFields,
      dealRadar.radarExportFields
    );
    assert.strictEqual(
      dealRadarClient.radarMarkdownCell,
      dealRadar.radarMarkdownCell
    );
    assert.strictEqual(
      dealRadarClient.RADAR_CSV_HEADERS,
      dealRadar.RADAR_CSV_HEADERS
    );
  });

  it('preserves behavioral parity and defensive guards on moved helpers and component callers', () => {
    // resolveCompareExpertRating10
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10({ expert_rating: 4.3 }),
      8.6
    );
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10({ expert_rating: 4.175 }),
      8.4
    );
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10({ expert_rating: 8.6 }),
      8.6
    );
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10({ expert_rating: 8.35 }),
      8.4
    );
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10({ expert_rating: 86 }),
      8.6
    );
    assert.equal(
      rateDomainShell.resolveCompareExpertRating10(
        Object.assign(Object.create(null), { expert_rating: 4.5 })
      ),
      9
    );
    for (const bad of [
      null,
      undefined,
      0,
      '8.5',
      [],
      new Date(),
      { expert_rating: 0 },
      { expert_rating: -2 },
      { expert_rating: 101 },
      { expert_rating: Number.NaN },
      { expert_rating: Number.POSITIVE_INFINITY },
      {
        get expert_rating(): number {
          throw new Error('boom');
        },
      },
      Object.create({ expert_rating: 9.2 }),
    ]) {
      assert.equal(
        rateDomainShell.resolveCompareExpertRating10(bad as never),
        null
      );
    }

    // catalogRowSlug
    assert.equal(
      rateDomainShell.catalogRowSlug({
        slug: 'iphone-16-pro-256gb',
        item_slug: 'iphone-16-pro',
      }),
      'iphone-16-pro'
    );
    assert.equal(
      rateDomainShell.catalogRowSlug({
        slug: 'iphone-16-pro-256gb',
        item_slug: '',
      }),
      'iphone-16-pro-256gb'
    );
    assert.equal(
      rateDomainShell.catalogRowSlug({
        slug: 'bad\uD800slug',
      }),
      'badslug'
    );
    assert.equal(
      rateDomainShell.catalogRowSlug({
        slug: 'fallback-slug',
        item_slug: '\uD800',
      }),
      'fallback-slug'
    );
    assert.equal(
      rateDomainShell.catalogRowSlug({
        slug: 'a'.repeat(2_047) + '\uD83D\uDE00',
      }).length,
      2_047
    );
    assert.equal(
      rateDomainShell.catalogRowSlug(
        Object.create({ slug: 'inherited', item_slug: 'inherited-item' })
      ),
      ''
    );
    assert.equal(rateDomainShell.catalogRowSlug(null as never), '');
    assert.equal(rateDomainShell.catalogRowSlug([] as never), '');

    // Component callers still execute cleanly with shell helpers
    assert.equal(
      resolveCatalogExportSlug({
        slug: 'galaxy-s25-256gb',
        item_slug: 'galaxy-s25',
      }),
      'galaxy-s25'
    );
    const jsonEntry = buildCatalogJsonProductEntry(
      {
        slug: 'galaxy-s25-256gb',
        item_slug: 'galaxy-s25',
        name: 'Galaxy S25',
        brand: 'Samsung',
        model: 'S25',
        category_id: 'smartphones',
        rating_score: 4.6,
        average_rating: 4.6,
        user_rating_weighted: 4.6,
        total_reviews: 10,
        authentic_review_count: 10,
        expert_rating: 4.4,
        min_price: 20_000_000,
        max_price: 22_000_000,
        merchant_count: 3,
        metadata: { category_slug: 'smartphones' },
        specifications: {},
      },
      1,
      null,
      null,
      'smartphones'
    );
    assert.equal(jsonEntry.slug, 'galaxy-s25');
    assert.equal(jsonEntry.expertRating, 8.8);
    assert.equal(jsonEntry.ratingScore5, 4.6);

    assert.equal(
      buildReverseSourceHref(
        {
          id: 'rel-1',
          relation_type: 'developed_by',
          reverse_label_vi: 'Dự án',
          reverse_label_en: 'Projects',
          display_order: 1,
          role_label: null,
          phase_or_scope: null,
          is_primary: true,
          sort_order: 1,
          confidence: 1,
          source_url: null,
          item: {
            id: 'item-1',
            item_key: 'vinhomes-grand-park',
            slug: 'vinhomes-grand-park',
            name: 'Vinhomes Grand Park',
            brand: 'Vinhomes',
            category_slug: 'real-estate-projects',
            category_name: 'Real Estate Projects',
            entity_type: 'place',
            thumbnail: null,
            rating_score: 4.5,
            user_rating_weighted: 4.5,
            authentic_review_count: 12,
            expert_rating: 8.4,
            min_price: null,
            max_price: null,
          },
        },
        'default'
      ),
      '/real-estate-projects/vinhomes-grand-park'
    );
  });

  it('catches forbidden runtime imports and permits type-only or shell/client imports without bypasses', () => {
    const forbiddenFixtures = [
      `import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain';`,
      `import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain-core';`,
      `import { getRadarSignal } from '@/lib/deal-radar';`,
      `import { catalogRowSlug } from '@/lib/item-directory';`,
      `import { fetchMasterProduct } from '@/lib/rate-api';`,
      `import { reviewDepth } from '@repo/shared-data/rules';`,
      `import { type MasterProduct, MAX_VALID_VND_PRICE } from '@/lib/rate-domain';`,
      `import '@/lib/rate-domain';`,
      `import * as dir from '../../lib/item-directory';`,
      `import type from '@/lib/deal-radar';`,
      `export { catalogRowSlug } from '@/lib/item-directory';`,
      `export * from '@/lib/deal-radar';`,
      `const mod = await import('@/lib/rate-domain');`,
      'const mod = await import(`@/lib/item-directory`);',
      `const mod = require('@/lib/deal-radar');`,
      `const resolved = require.resolve('@/lib/rate-domain-core');`,
      `const metaResolved = import.meta.resolve('@/lib/item-directory');`,
    ];

    for (const fixture of forbiddenFixtures) {
      const hits = collectRuntimeImports(fixture).filter((imp) =>
        FORBIDDEN_RUNTIME_SPECIFIER_RE.test(imp.specifier)
      );
      assert.equal(hits.length, 1, `guard must catch fixture: ${fixture}`);
    }

    const allowedFixtures = [
      `import type { MasterProduct } from '@/lib/rate-domain';`,
      `import { type MasterProduct } from '@/lib/rate-domain';`,
      `import type { ReverseItemRelation } from '@repo/shared-data/rules';`,
      `import type { ItemCatalogRow } from '@/lib/item-directory';`,
      `import type { RadarSignal } from '@/lib/deal-radar';`,
      `export type { MasterProduct } from '@/lib/rate-domain';`,
      `import { REVIEW_IMAGES_MAX, catalogRowSlug, resolveCompareExpertRating10 } from '@/lib/rate-domain-shell';`,
      `import { getRadarSignal } from '@/lib/deal-radar-client';`,
      `export const text = "from '@/lib/rate-domain'";`,
      `// import { catalogRowSlug } from '@/lib/item-directory';\nexport const ok = true;`,
    ];

    for (const fixture of allowedFixtures) {
      const hits = collectRuntimeImports(fixture).filter((imp) =>
        FORBIDDEN_RUNTIME_SPECIFIER_RE.test(imp.specifier)
      );
      assert.deepEqual(hits, [], `guard must allow fixture: ${fixture}`);
    }
  });
});
