import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import {
  ALL_CANONICAL_CATEGORY_SLUGS as CORE_ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE as CORE_MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency as coreResolveListingPriceCurrency,
} from '../../../lib/rate-domain-core';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '../../../lib/rate-domain-shell';
import { sanitizeQuarantinePriceVnd } from '../CommunityQuarantineSubmitForm';
import {
  normalizeShareAuditFields,
  resolveShareAuditOgDownloadUrl,
} from '../../leaderboard/ProductShareAuditButton';
import { computeProductValueMetrics } from '../../leaderboard/ProductValueCalculator';
import {
  loadSize,
  resolveSizePanelName,
} from '../../product/item/ItemLazySizePanel';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const TARGET_FILES: ReadonlyArray<{
  readonly rel: string;
  readonly expectedImports: ReadonlyArray<{
    readonly specifier: string;
    readonly symbols: readonly string[];
  }>;
  readonly banShellImport: boolean;
}> = [
  {
    rel: 'components/contact/CommunityQuarantineSubmitForm.tsx',
    expectedImports: [
      {
        specifier: '@/lib/category-entity-slugs',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
    banShellImport: true,
  },
  {
    rel: 'components/leaderboard/ProductValueCalculator.tsx',
    expectedImports: [
      {
        specifier: '@/lib/category-entity-slugs',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
    banShellImport: true,
  },
  {
    rel: 'components/leaderboard/ProductShareAuditButton.tsx',
    expectedImports: [
      {
        specifier: '@/lib/canonical-category-slugs',
        symbols: ['ALL_CANONICAL_CATEGORY_SLUGS'],
      },
      {
        specifier: '@/lib/category-entity-slugs',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
    ],
    banShellImport: true,
  },
  {
    rel: 'components/product/item/ItemLazySizePanel.tsx',
    expectedImports: [
      {
        specifier: '@/lib/listing-price-currency',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
    banShellImport: true,
  },
];

const FORBIDDEN_DOMAIN_SPECIFIER_RE =
  /(?:^|\/)rate-(?:domain(?:-core)?|api)(?:\.[cm]?[jt]sx?)?$|^@repo\/shared-data\/rules(?:\/|$)/;
const SHELL_SPECIFIER = '@/lib/rate-domain-shell';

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

/**
 * Parses TypeScript/TSX source via SWC and collects every runtime module
 * specifier (static imports, re-exports, `import = require(...)`, dynamic
 * `import(...)`, `require(...)`, and `require.resolve(...)`), ignoring pure
 * type-only imports/re-exports and comments/regexes/strings.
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
          // Side-effect import (`import '...'`) always executes at runtime.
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
        isAstNode(callee.property) &&
        callee.property.type === 'Identifier' &&
        callee.property.value === 'resolve';
      if (
        (isDynamicImport || isRequire || isRequireResolve) &&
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

describe('Contact form & remaining PDV chunks rate-domain-shell migration (DOS/Rate#3994)', () => {
  it('bans runtime imports from rate-domain, rate-domain-core, rate-api, and shared-data/rules in all 4 components', () => {
    for (const target of TARGET_FILES) {
      const fullPath = join(webSrcDir, target.rel);
      const src = readFileSync(fullPath, 'utf8');
      const runtimeImports = collectRuntimeImports(src);

      const forbidden = runtimeImports.filter((imp) =>
        FORBIDDEN_DOMAIN_SPECIFIER_RE.test(imp.specifier)
      );
      assert.deepEqual(
        forbidden,
        [],
        `${target.rel} must not have runtime imports from rate-domain / rate-domain-core / rate-api / shared-data/rules`
      );

      if (target.banShellImport) {
        const shellImports = runtimeImports.filter(
          (imp) => imp.specifier === SHELL_SPECIFIER
        );
        assert.deepEqual(
          shellImports,
          [],
          `${target.rel} must not import from ${SHELL_SPECIFIER}`
        );
      }

      for (const expected of target.expectedImports) {
        const matchedImports = runtimeImports.filter(
          (imp) => imp.specifier === expected.specifier
        );
        assert.ok(
          matchedImports.length > 0,
          `${target.rel} must import its lightweight domain helpers from ${expected.specifier}`
        );
        const importedNames = new Set(
          matchedImports.flatMap((imp) => imp.importedNames)
        );
        for (const sym of expected.symbols) {
          assert.ok(
            importedNames.has(sym),
            `${target.rel} must import ${sym} from ${expected.specifier}`
          );
        }
      }

      // Preserve zero em-dashes and zero en-dashes across all 4 files.
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${target.rel} must not contain em-dashes or en-dashes`
      );
    }

    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.doesNotMatch(
      selfSrc,
      /[\u2013\u2014]/,
      'contact-pdv-rate-domain-shell-guards.test.ts must not contain em-dashes or en-dashes'
    );
  });

  it('preserves key structural invariants on CommunityQuarantineSubmitForm and ItemLazySizePanel', () => {
    const contactSrc = readFileSync(
      join(webSrcDir, 'components/contact/CommunityQuarantineSubmitForm.tsx'),
      'utf8'
    );
    assert.doesNotMatch(
      contactSrc,
      /react-icons\/bs/,
      'CommunityQuarantineSubmitForm.tsx must not import react-icons/bs'
    );
    assert.doesNotMatch(
      contactSrc,
      /from\s+['"]next\/link['"]/,
      'CommunityQuarantineSubmitForm.tsx must not import eager Link from next/link'
    );
    assert.ok(
      contactSrc.includes('id="community-quarantine-consent"'),
      'CommunityQuarantineSubmitForm.tsx must preserve #community-quarantine-consent'
    );
    assert.ok(
      contactSrc.includes('role="status"'),
      'CommunityQuarantineSubmitForm.tsx must preserve role="status"'
    );

    const sizePanelSrc = readFileSync(
      join(webSrcDir, 'components/product/item/ItemLazySizePanel.tsx'),
      'utf8'
    );
    assert.ok(
      sizePanelSrc.includes('export function resolveSizePanelName('),
      'ItemLazySizePanel.tsx must preserve resolveSizePanelName'
    );
    assert.ok(
      sizePanelSrc.includes(
        'const key = `${slug}\\0${toFormatLocale(locale)}`;'
      ),
      'ItemLazySizePanel.tsx must preserve the inFlight key'
    );
    assert.ok(
      sizePanelSrc.includes("redirect: 'error'"),
      'ItemLazySizePanel.tsx must preserve redirect: error'
    );
    assert.ok(
      sizePanelSrc.includes('[slug, attempt, resolvedLocale]'),
      'ItemLazySizePanel.tsx must preserve resolvedLocale in useEffect deps'
    );
  });

  it('verifies shell exports are identical references to rate-domain-core exports and runtime helpers behave identically', () => {
    assert.strictEqual(MAX_VALID_VND_PRICE, CORE_MAX_VALID_VND_PRICE);
    assert.strictEqual(
      ALL_CANONICAL_CATEGORY_SLUGS,
      CORE_ALL_CANONICAL_CATEGORY_SLUGS
    );
    assert.strictEqual(
      resolveListingPriceCurrency,
      coreResolveListingPriceCurrency
    );

    assert.equal(
      sanitizeQuarantinePriceVnd(MAX_VALID_VND_PRICE, 50_000),
      MAX_VALID_VND_PRICE
    );
    assert.equal(
      sanitizeQuarantinePriceVnd(MAX_VALID_VND_PRICE + 1, 50_000),
      null
    );

    const boundedMetrics = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: MAX_VALID_VND_PRICE,
      maxPriceVnd: MAX_VALID_VND_PRICE + 1,
      userScore5: 4.5,
      expertScore10: 8.6,
      months: 24,
      includeResale: true,
    });
    assert.equal(boundedMetrics.safeMinPrice, MAX_VALID_VND_PRICE);
    assert.equal(boundedMetrics.safeMaxPrice, MAX_VALID_VND_PRICE);

    const auditFields = normalizeShareAuditFields({
      modelKey: 'iphone-16-pro',
      userScore5: 4.6,
      expertScore10: 8.8,
      authenticReviews: 42,
      minPriceVnd: MAX_VALID_VND_PRICE + 1,
      offerCount: 5,
    });
    assert.equal(auditFields.safeMinPriceVnd, 0);

    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      const ogUrl = resolveShareAuditOgDownloadUrl({
        pathname: `/vi/${slug}/sample-item-256gb`,
        locale: 'vi',
      });
      assert.ok(
        ogUrl !== null && ogUrl.includes('slug=sample-item-256gb'),
        `resolveShareAuditOgDownloadUrl must recognize canonical category slug: ${slug}`
      );
    }

    assert.equal(
      resolveListingPriceCurrency({ categorySlug: 'bank-savings' }),
      'PCT'
    );
    assert.equal(
      resolveListingPriceCurrency({ categorySlug: 'smartphones' }),
      'VND'
    );
    assert.equal(typeof resolveSizePanelName, 'function');
    assert.equal(typeof loadSize, 'function');
  });

  it('catches forbidden runtime imports and allows type-only or non-import fixtures without syntax bypasses', () => {
    const forbiddenFixtures = [
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';`,
      `import{ MAX_VALID_VND_PRICE }from'@/lib/rate-domain';`,
      `import '@/lib/rate-domain';`,
      `import'@/lib/rate-domain';`,
      `import* as domain from '@/lib/rate-domain';`,
      `import type from '@/lib/rate-domain';`,
      `import {\n  type MasterProduct,\n  MAX_VALID_VND_PRICE\n} from '@/lib/rate-domain'\nexport const x = 1;`,
      `import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';`,
      `import { foo } from '@/lib/rate-api';`,
      `import { reviewDepth } from '@repo/shared-data/rules';`,
      `import { MAX_VALID_VND_PRICE } from '../../lib/rate-domain';`,
      `export { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';`,
      `export * from '@/lib/rate-domain-core';`,
      `const mod = await import('@/lib/rate-domain');`,
      'const mod = await import(`@/lib/rate-domain`);',
      `const mod = await import('@/lib/rate-domain', { with: { type: 'json' } });`,
      `const mod = require('@/lib/rate-domain-core');`,
      `const resolved = require.resolve('@/lib/rate-domain');`,
      `const clean = (s: string) => s.replace(/\`/g, "'");\n// comment mentioning @/lib/rate-domain\nconst mod = await import('@/lib/rate-domain');`,
    ];

    for (const fixture of forbiddenFixtures) {
      const hits = collectRuntimeImports(fixture).filter((imp) =>
        FORBIDDEN_DOMAIN_SPECIFIER_RE.test(imp.specifier)
      );
      assert.equal(hits.length, 1, `guard must catch fixture: ${fixture}`);
    }

    const allowedFixtures = [
      `import type { MasterProduct } from '@/lib/rate-domain';`,
      `import { type MasterProduct } from '@/lib/rate-domain';`,
      `export type { MasterProduct } from '@/lib/rate-domain';`,
      `export { type MasterProduct } from '@/lib/rate-domain-core';`,
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';`,
      `export const msg = "from '@/lib/rate-domain'";`,
      `const clean = (s: string) => s.replace(/\`/g, "'");\n// import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';\nexport const ok = clean('a');`,
    ];

    for (const fixture of allowedFixtures) {
      const hits = collectRuntimeImports(fixture).filter((imp) =>
        FORBIDDEN_DOMAIN_SPECIFIER_RE.test(imp.specifier)
      );
      assert.deepEqual(hits, [], `guard must allow fixture: ${fixture}`);
    }
  });
});
