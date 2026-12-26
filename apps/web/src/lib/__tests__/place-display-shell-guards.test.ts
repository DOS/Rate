import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as placeDetails from '../place-details';
import * as placeDisplay from '../place-display';
import {
  VIETNAM_DISTRICT_LABELS,
  VIETNAM_PROVINCE_EN_OVERRIDES,
  VIETNAM_PROVINCE_LABELS,
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  sanitizePlaceAdminCode,
  sanitizePlacePriceUnit,
} from '../place-display';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const FORBIDDEN_SHARED_SHELL_SPECIFIER_RE =
  /(?:^|\/)(?:place-details|seo|rate-domain-core)(?:\.[cm]?[jt]sx?)?$|^@repo\/shared-data$/;
const FORBIDDEN_RATE_DOMAIN_BARREL_RE =
  /(?:^|\/)rate-domain(?:\.[cm]?[jt]sx?)?$/;
const FORBIDDEN_SHARED_DATA_ANY_RE = /^@repo\/shared-data(?:\/|$)/;
const PLACE_DETAILS_SPECIFIER_RE = /(?:^|\/)place-details(?:\.[cm]?[jt]sx?)?$/;
const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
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

function readWebSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

describe('place-display client slice boundary & guard suite (DOS/Rate#4010)', () => {
  it('enforces pure ./locale-format-only runtime import in place-display.ts', () => {
    const src = readWebSrc('lib/place-display.ts');
    const runtimeImports = collectRuntimeImports(src);

    assert.deepEqual(
      runtimeImports.map((imp) => imp.specifier),
      ['./locale-format', './client-guards'],
      'place-display.ts must import ONLY ./locale-format and ./client-guards at runtime'
    );
    assert.deepEqual(runtimeImports[0]?.importedNames, ['formatListingPrice']);
    assert.doesNotMatch(
      src,
      DASH_RE,
      'place-display.ts must not contain em-dashes, en-dashes, or HTML dash entities'
    );
  });

  it('bans runtime imports of place-details, seo, rate-domain-core, and @repo/shared-data across all 5 shell targets', () => {
    const shellTargets = [
      {
        rel: 'lib/place-display.ts',
        expectedDisplaySpecifier: null,
        expectedDisplaySymbols: [] as readonly string[],
        expectedShellSymbols: [] as readonly string[],
        banSharedDataSubpaths: true,
      },
      {
        rel: 'lib/chain-branches-url.ts',
        expectedDisplaySpecifier: './place-display',
        expectedDisplaySymbols: ['sanitizePlaceAdminCode'],
        expectedShellSymbols: [] as readonly string[],
        banSharedDataSubpaths: true,
      },
      {
        rel: 'components/item/ChainBranchesSection.tsx',
        expectedDisplaySpecifier: '@/lib/place-display',
        expectedDisplaySymbols: [
          'formatPlaceLocationDisplay',
          'formatPlaceReferencePriceRange',
          'formatVietnamDistrictLabel',
          'formatVietnamProvinceLabel',
        ],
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
        ] as readonly {
          readonly specifier: string;
          readonly symbols: readonly string[];
        }[],
        banShellImport: true,
        banSharedDataSubpaths: true,
      },
      {
        rel: 'app/[locale]/components/list-sidebar-one.tsx',
        expectedDisplaySpecifier: '@/lib/place-display',
        expectedDisplaySymbols: [
          'formatPlaceBrandLabel',
          'formatVietnamDistrictLabel',
          'formatVietnamProvinceLabel',
        ],
        expectedShellSymbols: [] as readonly string[],
        expectedLeafImports: [
          {
            specifier: '@/lib/canonical-category-slugs',
            symbols: ['isCanonicalCategorySlug'],
          },
          {
            specifier: '@/lib/place-category-slugs',
            symbols: ['isPlaceCategorySlug'],
          },
        ] as readonly {
          readonly specifier: string;
          readonly symbols: readonly string[];
        }[],
        banShellImport: true,
        banSharedDataSubpaths: false,
      },
      {
        rel: 'components/leaderboard/LeaderboardExplorer.tsx',
        expectedDisplaySpecifier: '@/lib/place-display',
        expectedDisplaySymbols: ['formatPlaceBrandLabel'],
        expectedShellSymbols: [] as readonly string[],
        banSharedDataSubpaths: false,
      },
    ] as const;

    for (const target of shellTargets) {
      const src = readWebSrc(target.rel);
      const runtimeImports = collectRuntimeImports(src);

      const forbidden = runtimeImports.filter(
        (imp) =>
          FORBIDDEN_SHARED_SHELL_SPECIFIER_RE.test(imp.specifier) ||
          FORBIDDEN_RATE_DOMAIN_BARREL_RE.test(imp.specifier) ||
          (target.banSharedDataSubpaths &&
            FORBIDDEN_SHARED_DATA_ANY_RE.test(imp.specifier))
      );
      assert.deepEqual(
        forbidden,
        [],
        `${target.rel} must not have runtime imports from place-details, seo, rate-domain-core, rate-domain, or @repo/shared-data`
      );

      if (target.expectedDisplaySpecifier) {
        const displayImports = runtimeImports.filter(
          (imp) => imp.specifier === target.expectedDisplaySpecifier
        );
        assert.ok(
          displayImports.length > 0,
          `${target.rel} must import display helpers from ${target.expectedDisplaySpecifier}`
        );
        const importedNames = new Set(
          displayImports.flatMap((imp) => imp.importedNames)
        );
        for (const sym of target.expectedDisplaySymbols) {
          assert.ok(
            importedNames.has(sym),
            `${target.rel} must import ${sym} from ${target.expectedDisplaySpecifier}`
          );
        }
      }

      if (target.expectedShellSymbols.length > 0) {
        const shellImports = runtimeImports.filter(
          (imp) => imp.specifier === '@/lib/rate-domain-shell'
        );
        assert.ok(
          shellImports.length > 0,
          `${target.rel} must import lightweight helpers from @/lib/rate-domain-shell`
        );
        const shellNames = new Set(
          shellImports.flatMap((imp) => imp.importedNames)
        );
        for (const sym of target.expectedShellSymbols) {
          assert.ok(
            shellNames.has(sym),
            `${target.rel} must import ${sym} from @/lib/rate-domain-shell`
          );
        }
      }

      if ('banShellImport' in target && target.banShellImport) {
        const shellImports = runtimeImports.filter(
          (imp) => imp.specifier === '@/lib/rate-domain-shell'
        );
        assert.deepEqual(
          shellImports,
          [],
          `${target.rel} must not import @/lib/rate-domain-shell at runtime`
        );
      }

      if ('expectedLeafImports' in target) {
        for (const leaf of target.expectedLeafImports) {
          const leafImports = runtimeImports.filter(
            (imp) => imp.specifier === leaf.specifier
          );
          assert.ok(
            leafImports.length > 0,
            `${target.rel} must import lightweight helpers from ${leaf.specifier}`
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

      assert.doesNotMatch(
        src,
        DASH_RE,
        `${target.rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }

    // list-sidebar-one.tsx keeps the type-only RateCategoryItem import for architecture boundaries.
    const sidebarSrc = readWebSrc(
      'app/[locale]/components/list-sidebar-one.tsx'
    );
    assert.ok(
      sidebarSrc.includes(
        "import type { RateCategoryItem } from '@/lib/rate-domain';"
      ),
      'list-sidebar-one.tsx must keep type-only RateCategoryItem import from @/lib/rate-domain'
    );
  });

  it('severs place-details from CompareWorkspace.tsx and rate-domain-core from place-details.ts', () => {
    const compareSrc = readWebSrc('components/compare/CompareWorkspace.tsx');
    const compareImports = collectRuntimeImports(compareSrc);
    assert.deepEqual(
      compareImports.filter((imp) =>
        PLACE_DETAILS_SPECIFIER_RE.test(imp.specifier)
      ),
      [],
      'CompareWorkspace.tsx must not import place-details at runtime'
    );
    const compareDisplayNames = new Set(
      compareImports
        .filter((imp) => imp.specifier === '@/lib/place-display')
        .flatMap((imp) => imp.importedNames)
    );
    assert.ok(
      compareDisplayNames.has('formatPlaceBrandLabel'),
      'CompareWorkspace.tsx must import formatPlaceBrandLabel from @/lib/place-display'
    );
    assert.doesNotMatch(compareSrc, DASH_RE);

    const detailsSrc = readWebSrc('lib/place-details.ts');
    const detailsImports = collectRuntimeImports(detailsSrc);
    assert.deepEqual(
      detailsImports.filter((imp) =>
        /(?:^|\/)rate-domain-core(?:\.[cm]?[jt]sx?)?$/.test(imp.specifier)
      ),
      [],
      'place-details.ts must not import rate-domain-core at runtime'
    );
    const detailsShellNames = new Set(
      detailsImports
        .filter((imp) => imp.specifier === './rate-domain-shell')
        .flatMap((imp) => imp.importedNames)
    );
    assert.ok(
      detailsShellNames.has('isCanonicalCategorySlug'),
      'place-details.ts must import isCanonicalCategorySlug from ./rate-domain-shell'
    );
    assert.doesNotMatch(detailsSrc, DASH_RE);

    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.doesNotMatch(selfSrc, DASH_RE);
  });

  it('catches synthetic bypass forms in AST import collector while ignoring type-only imports and comments', () => {
    const syntheticBypass = `
      // import { formatPlaceBrandLabel } from '@/lib/place-details';
      const note = "from '@/lib/seo'";
      import type { PlaceDetail } from '@/lib/place-details';
      import { type ForwardItemRelation } from '@repo/shared-data';
      export type { PlaceDetail as ReExported } from '@/lib/place-details';
      export { type PlaceDetail as InlineTypeOnly } from '@/lib/seo';
      const a = () => import(('@/lib/place-details' as const));
      const b = () => (require)('@/lib/seo');
      const c = () => require[\`resolve\`](\`@/lib/rate-domain-core\`);
      const d = () => import.meta['resolve']('@repo/shared-data');
      export { type PlaceDetail, formatPlaceBrandLabel } from './place-details';
      export * from './seo';
      import legacyDetails = require('./rate-domain-core');
    `;
    const found = collectRuntimeImports(syntheticBypass).map(
      (imp) => imp.specifier
    );
    assert.deepEqual(found, [
      '@/lib/place-details',
      '@/lib/seo',
      '@/lib/rate-domain-core',
      '@repo/shared-data',
      './place-details',
      './seo',
      './rate-domain-core',
    ]);
  });

  it('maintains 100% strict re-export identity between place-display.ts and place-details.ts and freezes Vietnam maps', () => {
    assert.strictEqual(
      placeDetails.sanitizePlaceAdminCode,
      placeDisplay.sanitizePlaceAdminCode
    );
    assert.strictEqual(
      placeDetails.sanitizePlacePriceUnit,
      placeDisplay.sanitizePlacePriceUnit
    );
    assert.strictEqual(
      placeDetails.formatPlaceBrandLabel,
      placeDisplay.formatPlaceBrandLabel
    );
    assert.strictEqual(
      placeDetails.formatVietnamProvinceLabel,
      placeDisplay.formatVietnamProvinceLabel
    );
    assert.strictEqual(
      placeDetails.formatVietnamDistrictLabel,
      placeDisplay.formatVietnamDistrictLabel
    );
    assert.strictEqual(
      placeDetails.formatPlaceLocationDisplay,
      placeDisplay.formatPlaceLocationDisplay
    );
    assert.strictEqual(
      placeDetails.formatPlaceLocationBadge,
      placeDisplay.formatPlaceLocationBadge
    );
    assert.strictEqual(
      placeDetails.formatPlaceReferencePriceRange,
      placeDisplay.formatPlaceReferencePriceRange
    );

    assert.equal(Object.isFrozen(VIETNAM_PROVINCE_LABELS), true);
    assert.equal(Object.isFrozen(VIETNAM_PROVINCE_EN_OVERRIDES), true);
    assert.equal(Object.isFrozen(VIETNAM_DISTRICT_LABELS), true);
    assert.equal(VIETNAM_PROVINCE_LABELS['ho-chi-minh'], 'TP. Hồ Chí Minh');
    assert.equal(
      VIETNAM_PROVINCE_LABELS['ba-ria-vung-tau'],
      'Bà Rịa - Vũng Tàu'
    );
    assert.equal(VIETNAM_PROVINCE_EN_OVERRIDES['ha-noi'], 'Hanoi');
    assert.equal(VIETNAM_DISTRICT_LABELS['thu-duc'], 'TP. Thủ Đức');
  });

  it('guards admin code, price unit, brand, and location formatters against adversarial inputs', () => {
    for (const bad of [
      null,
      undefined,
      123,
      {},
      '',
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'Ho-Chi-Minh',
      'ha noi',
      'ha-noi\u0000',
      'ha-noi\uD800',
      'a'.repeat(65),
      'q0',
      'q01',
      'q13',
      'q43',
      'quan-0',
      'quan-13',
      'quan_99',
    ]) {
      assert.equal(
        sanitizePlaceAdminCode(bad),
        null,
        `expected sanitizePlaceAdminCode to reject ${String(bad)}`
      );
    }

    assert.equal(sanitizePlaceAdminCode('q1'), 'q1');
    assert.equal(sanitizePlaceAdminCode('quan-12'), 'quan-12');
    assert.equal(sanitizePlaceAdminCode('ho-chi-minh'), 'ho-chi-minh');
    assert.equal(sanitizePlaceAdminCode('phuong-12'), 'phuong-12');

    assert.equal(sanitizePlacePriceUnit('  VND_PER_PERSON '), 'vnd_per_person');
    assert.equal(
      sanitizePlacePriceUnit('vnd_per_night_ref'),
      'vnd_per_night_ref'
    );
    assert.equal(sanitizePlacePriceUnit('__proto__'), null);
    assert.equal(sanitizePlacePriceUnit('usd_per_hour'), null);
    assert.equal(sanitizePlacePriceUnit(42), null);

    assert.equal(formatPlaceBrandLabel(null, 'vi'), '');
    assert.equal(formatPlaceBrandLabel('  independent  ', 'vi'), 'Độc lập');
    assert.equal(formatPlaceBrandLabel('Independent', 'en-US'), 'Independent');
    assert.equal(formatPlaceBrandLabel('INDEPENDENT', 'cs-CZ'), 'Độc lập');
    assert.equal(
      formatPlaceBrandLabel('  Highlands Coffee  ', 'vi'),
      'Highlands Coffee'
    );

    assert.equal(formatVietnamProvinceLabel('vn', 'vi'), null);
    assert.equal(formatVietnamProvinceLabel('hanoi', 'vi'), 'Hà Nội');
    assert.equal(formatVietnamProvinceLabel('hanoi', 'en'), 'Hanoi');
    assert.equal(formatVietnamProvinceLabel('hanoi', 'cs'), 'Hà Nội');
    assert.equal(
      formatVietnamProvinceLabel('bariavungtau', 'vi'),
      'Bà Rịa - Vũng Tàu'
    );
    assert.equal(
      formatVietnamProvinceLabel('ho-chi-minh', 'en\u0007'),
      'Ho Chi Minh City'
    );

    assert.equal(formatVietnamDistrictLabel('q1', 'vi'), 'Quận 1');
    assert.equal(formatVietnamDistrictLabel('q1', 'en'), 'District 1');
    assert.equal(formatVietnamDistrictLabel('q1', 'cs'), 'Quận 1');
    assert.equal(formatVietnamDistrictLabel('phuong-5', 'vi'), 'Phường 5');
    assert.equal(formatVietnamDistrictLabel('phuong-5', 'en'), 'Ward 5');
    assert.equal(formatVietnamDistrictLabel('thuduc', 'vi'), 'TP. Thủ Đức');
    assert.equal(formatVietnamDistrictLabel('thu-duc', 'en'), 'Thu Duc City');
    assert.equal(formatVietnamDistrictLabel('thu-duc', 'cs'), 'TP. Thủ Đức');
    assert.equal(formatVietnamDistrictLabel('binhthanh', 'cs'), 'Bình Thạnh');

    assert.equal(
      formatPlaceLocationDisplay('q1', 'ho-chi-minh', 'vi'),
      'Quận 1, TP. Hồ Chí Minh'
    );
    assert.equal(formatPlaceLocationDisplay('q43', 'vn', 'vi'), null);
    assert.equal(
      formatPlaceLocationBadge('q1', 'ho-chi-minh'),
      'Q1, Ho Chi Minh'
    );
    assert.equal(
      formatPlaceLocationBadge('q1', 'ho-chi-minh', 'en'),
      'District 1, Ho Chi Minh City'
    );
    assert.equal(formatPlaceLocationBadge('q43', 'vn'), null);
  });

  it('guards formatPlaceReferencePriceRange against non-plain records, throwing getters, revoked proxies, and invalid numbers', () => {
    class CustomPriceOptions {
      priceMin = 50_000;
      priceMax = 150_000;
      categorySlug = 'cafes';
    }

    assert.equal(formatPlaceReferencePriceRange(null as never), null);
    assert.equal(formatPlaceReferencePriceRange([] as never), null);
    assert.equal(
      formatPlaceReferencePriceRange(new CustomPriceOptions() as never),
      null
    );

    const { proxy: revokedProxy, revoke } = Proxy.revocable(
      { priceMin: 50_000, priceMax: 100_000, categorySlug: 'cafes' },
      {}
    );
    revoke();
    assert.equal(formatPlaceReferencePriceRange(revokedProxy as never), null);

    const throwing = {};
    Object.defineProperty(throwing, 'priceMin', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(formatPlaceReferencePriceRange(throwing as never), null);

    const inherited = Object.create({
      priceMin: 50_000,
      priceMax: 100_000,
      categorySlug: 'cafes',
    });
    assert.equal(formatPlaceReferencePriceRange(inherited), null);

    assert.equal(
      formatPlaceReferencePriceRange({
        priceMin: Number.NaN,
        priceMax: Number.POSITIVE_INFINITY,
        categorySlug: 'cafes',
        locale: 'vi',
      }),
      null
    );
    assert.equal(
      formatPlaceReferencePriceRange({
        priceMin: 0,
        priceMax: -50_000,
        categorySlug: 'cafes',
        locale: 'vi',
      }),
      null
    );

    const rangeVi = formatPlaceReferencePriceRange({
      priceMin: 50_000,
      priceMax: 150_000,
      categorySlug: 'cafes',
      priceUnit: 'vnd_per_person',
      locale: 'vi',
    });
    assert.ok(rangeVi && rangeVi.includes(' - '));
    assert.doesNotMatch(rangeVi, DASH_RE);

    const singleHotelEn = formatPlaceReferencePriceRange({
      priceMin: 1_200_000,
      priceMax: 1_200_000,
      categorySlug: 'hotels',
      priceUnit: 'vnd_per_night_ref',
      locale: 'en',
    });
    assert.ok(singleHotelEn && !singleHotelEn.includes(' - '));
    assert.doesNotMatch(singleHotelEn, DASH_RE);
  });
});
