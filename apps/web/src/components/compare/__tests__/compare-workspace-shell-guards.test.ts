import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import type { MasterProduct } from '@repo/shared-data';
import * as rateDomain from '../../../lib/rate-domain';
import {
  buildCompareJsonProductEntry,
  resolveCompareExpertRating5 as workspaceResolveCompareExpertRating5,
  resolveCompareExpertRating5Shown as workspaceResolveCompareExpertRating5Shown,
} from '../CompareWorkspace';

function toCanonicalPath(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return realpathSync(filePath);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = toCanonicalPath(resolve(here, '..', '..', '..'));
const compareWorkspaceRel = 'components/compare/CompareWorkspace.tsx';
const compareWorkspacePath = toCanonicalPath(
  join(webSrcDir, compareWorkspaceRel)
);
const testFilePath = toCanonicalPath(fileURLToPath(import.meta.url));

const DASH_FORBIDDEN_RE = /[\u2013\u2014]|&[mn]dash;/i;
const PARSABLE_SCRIPT_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TSX_OR_JSX_EXT_RE = /\.[cm]?[jt]sx$/i;
const LOCAL_MODULE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
] as const;

const ESM_TS_REMAP_EXTS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\.js$/i, ['.ts', '.tsx', '.js']],
  [/\.jsx$/i, ['.tsx', '.jsx']],
  [/\.mjs$/i, ['.mts', '.mjs']],
  [/\.cjs$/i, ['.cts', '.cjs']],
];

const BANNED_FILES = new Set<string>([
  'lib/rate-domain.ts',
  'lib/rate-domain-core.ts',
  'lib/deal-radar.ts',
]);

const FORBIDDEN_SPECIFIER_RE =
  /(?:^|\/)(?:rate-domain(?:-core)?|deal-radar)(?:\.[cm]?[jt]sx?)?$/;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
  readonly kind: 'import' | 'reexport' | 'dynamic';
}

interface RuntimeImportScanResult {
  readonly imports: readonly RuntimeImportRecord[];
  readonly nonStaticDynamicCalls: readonly string[];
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

function readMemberPropertyName(prop: unknown): string | null {
  if (!isAstNode(prop)) return null;
  if (prop.type === 'Identifier' && typeof prop.value === 'string') {
    return prop.value;
  }
  if (prop.type === 'Computed') {
    return readStaticStringArg(prop.expression);
  }
  return null;
}

function scanRuntimeImports(
  source: string,
  isTsx = true
): RuntimeImportScanResult {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: isTsx,
    decorators: false,
    dynamicImport: true,
  });
  const imports: RuntimeImportRecord[] = [];
  const nonStaticDynamicCalls: string[] = [];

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
          imports.push({ specifier, importedNames: [], kind: 'import' });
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
            imports.push({
              specifier,
              importedNames: runtimeNames,
              kind: 'import',
            });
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
          if (!isAstNode(spec)) continue;
          if (spec.isTypeOnly === true) continue;
          hasRuntimeSpec = true;
          const name =
            readIdentifierOrLiteralName(spec.exported) ??
            readIdentifierOrLiteralName(spec.orig);
          if (name) runtimeNames.push(name);
        }
        if (hasRuntimeSpec) {
          imports.push({
            specifier,
            importedNames: runtimeNames,
            kind: 'reexport',
          });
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
        imports.push({ specifier, importedNames: [], kind: 'reexport' });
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
        imports.push({
          specifier: moduleRef.expression.value,
          importedNames: [],
          kind: 'import',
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
      const memberProp =
        isAstNode(callee) && callee.type === 'MemberExpression'
          ? readMemberPropertyName(callee.property)
          : null;
      const isRequireResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'Identifier' &&
        callee.object.value === 'require' &&
        memberProp === 'resolve';
      const isImportMetaResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'MetaProperty' &&
        callee.object.kind === 'import.meta' &&
        memberProp === 'resolve';
      if (
        isDynamicImport ||
        isRequire ||
        isRequireResolve ||
        isImportMetaResolve
      ) {
        const specifier = args.length > 0 ? readStaticStringArg(args[0]) : null;
        if (specifier) {
          imports.push({ specifier, importedNames: [], kind: 'dynamic' });
        } else {
          const label = isDynamicImport
            ? 'import(<non-static>)'
            : isRequire
              ? 'require(<non-static>)'
              : isRequireResolve
                ? 'require.resolve(<non-static>)'
                : 'import.meta.resolve(<non-static>)';
          nonStaticDynamicCalls.push(label);
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue;
      visit(node[key]);
    }
  };

  visit(ast.body);
  return { imports, nonStaticDynamicCalls };
}

function resolveLocalWebFile(
  specifier: string,
  importerFullPath: string
): string | null {
  const cleanSpec = specifier.replace(/[?#].*$/, '');
  let candidateBase: string | null = null;
  if (cleanSpec.startsWith('@/')) {
    candidateBase = resolve(webSrcDir, cleanSpec.slice(2));
  } else if (cleanSpec.startsWith('.')) {
    candidateBase = resolve(dirname(importerFullPath), cleanSpec);
  }
  if (!candidateBase) return null;

  for (const ext of LOCAL_MODULE_EXTENSIONS) {
    const full = `${candidateBase}${ext}`;
    if (existsSync(full) && statSync(full).isFile()) {
      return toCanonicalPath(full);
    }
  }

  for (const [pattern, replacements] of ESM_TS_REMAP_EXTS) {
    if (!pattern.test(candidateBase)) continue;
    const stem = candidateBase.replace(pattern, '');
    for (const repl of replacements) {
      const full = `${stem}${repl}`;
      if (existsSync(full) && statSync(full).isFile()) {
        return toCanonicalPath(full);
      }
    }
  }

  return null;
}

function toWebSrcRel(fullPath: string): string {
  return relative(webSrcDir, toCanonicalPath(fullPath)).replace(/\\/g, '/');
}

function findBannedDirectRuntimeImports(
  importerFullPath: string,
  source: string,
  isTsx: boolean
): string[] {
  const scan = scanRuntimeImports(source, isTsx);
  const violations: string[] = [];

  for (const call of scan.nonStaticDynamicCalls) {
    violations.push(call);
  }

  for (const imp of scan.imports) {
    const resolved = resolveLocalWebFile(imp.specifier, importerFullPath);
    if (resolved) {
      const targetRel = toWebSrcRel(resolved);
      if (BANNED_FILES.has(targetRel)) {
        violations.push(`${imp.kind}:${imp.specifier} -> ${targetRel}`);
        continue;
      }
    }
    if (FORBIDDEN_SPECIFIER_RE.test(imp.specifier.replace(/[?#].*$/, ''))) {
      violations.push(`${imp.kind}:${imp.specifier}`);
    }
  }

  return violations;
}

function collectRuntimeSymbolsForTargetRel(
  importerFullPath: string,
  source: string,
  isTsx: boolean,
  targetRel: string
): Set<string> {
  const scan = scanRuntimeImports(source, isTsx);
  const symbols = new Set<string>();
  for (const imp of scan.imports) {
    if (imp.kind !== 'import') continue;
    const resolved = resolveLocalWebFile(imp.specifier, importerFullPath);
    if (!resolved || toWebSrcRel(resolved) !== targetRel) continue;
    for (const name of imp.importedNames) {
      symbols.add(name);
    }
  }
  return symbols;
}

function collectTransitiveLocalRuntimeFiles(entryFullPath: string): {
  files: ReadonlySet<string>;
  parentOf: ReadonlyMap<string, string>;
  nonStaticDynamicCalls: ReadonlySet<string>;
} {
  const canonicalEntry = toCanonicalPath(entryFullPath);
  const entryRel = toWebSrcRel(canonicalEntry);
  const visited = new Set<string>([entryRel]);
  const parentOf = new Map<string, string>();
  const nonStaticDynamicCalls = new Set<string>();
  const queue: string[] = [canonicalEntry];

  while (queue.length > 0) {
    const currentFull = queue.shift()!;
    const currentRel = toWebSrcRel(currentFull);
    const src = readFileSync(currentFull, 'utf8');
    const scan = scanRuntimeImports(src, TSX_OR_JSX_EXT_RE.test(currentFull));

    for (const call of scan.nonStaticDynamicCalls) {
      nonStaticDynamicCalls.add(`${currentRel}: ${call}`);
    }

    for (const imp of scan.imports) {
      const resolved = resolveLocalWebFile(imp.specifier, currentFull);
      if (!resolved) continue;
      const targetRel = toWebSrcRel(resolved);
      if (!visited.has(targetRel)) {
        visited.add(targetRel);
        parentOf.set(targetRel, currentRel);
        if (PARSABLE_SCRIPT_EXT_RE.test(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }

  return { files: visited, parentOf, nonStaticDynamicCalls };
}

function formatChain(
  target: string,
  parentOf: ReadonlyMap<string, string>
): string {
  const chain = [target];
  let cursor = parentOf.get(target);
  let guard = 0;
  while (cursor && guard < 32) {
    chain.unshift(cursor);
    cursor = parentOf.get(cursor);
    guard += 1;
  }
  return chain.join(' -> ');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('CompareWorkspace shell isolation & expert 5-star parity guards (DOS/Rate#4028)', () => {
  it('bans direct runtime imports of rate-domain, rate-domain-core, and deal-radar in CompareWorkspace.tsx', () => {
    const source = readFileSync(compareWorkspacePath, 'utf8');
    const violations = findBannedDirectRuntimeImports(
      compareWorkspacePath,
      source,
      true
    );
    assert.deepEqual(
      violations,
      [],
      `CompareWorkspace.tsx must have zero runtime imports of rate-domain, rate-domain-core, or deal-radar: ${violations.join('; ')}`
    );

    const shellSymbols = collectRuntimeSymbolsForTargetRel(
      compareWorkspacePath,
      source,
      true,
      'lib/rate-domain-shell.ts'
    );
    for (const expected of [
      'MAX_VALID_VND_PRICE',
      'getMasterProductCategorySlug',
      'getMasterProductHref',
      'isOrganizationCategorySlug',
      'isPlaceCategorySlug',
      'isServiceCategorySlug',
      'isWaveE3CategorySlug',
      'parseFiniteNumericSpec',
      'productImageUrl',
      'resolveCompareEffectiveUserRating',
      'resolveListingPriceCurrency',
      'resolveProductImageUrl',
    ]) {
      assert.ok(
        shellSymbols.has(expected),
        `CompareWorkspace.tsx should import ${expected} from @/lib/rate-domain-shell`
      );
    }

    const leaderboardSymbols = collectRuntimeSymbolsForTargetRel(
      compareWorkspacePath,
      source,
      true,
      'lib/leaderboard-engine.ts'
    );
    for (const expected of [
      'buildPopular1v1BattlesForCategory',
      'rankMasterProductsForLeaderboard',
    ]) {
      assert.ok(
        leaderboardSymbols.has(expected),
        `CompareWorkspace.tsx should import ${expected} from @/lib/leaderboard-engine`
      );
    }

    const extractorSymbols = collectRuntimeSymbolsForTargetRel(
      compareWorkspacePath,
      source,
      true,
      'lib/compare-spec-extractors.ts'
    );
    for (const expected of [
      'resolveCompareBatteryMah',
      'resolveCompareDisplaySizeInch',
      'resolveCompareMemoryScore',
      'resolveCompareRamGb',
      'resolveCompareStorageGb',
    ]) {
      assert.ok(
        extractorSymbols.has(expected),
        `CompareWorkspace.tsx should import ${expected} from @/lib/compare-spec-extractors`
      );
    }

    const radarSymbols = collectRuntimeSymbolsForTargetRel(
      compareWorkspacePath,
      source,
      true,
      'lib/deal-radar-client.ts'
    );
    for (const expected of [
      'RADAR_CSV_HEADERS',
      'getRadarSignal',
      'isMultiPlatformFloor',
      'radarCsvCells',
      'radarExportFields',
      'radarLabel',
      'radarMarkdownCell',
    ]) {
      assert.ok(
        radarSymbols.has(expected),
        `CompareWorkspace.tsx should import ${expected} from @/lib/deal-radar-client`
      );
    }
  });

  it('keeps CompareWorkspace.tsx transitively isolated from rate-domain, rate-domain-core, and deal-radar', () => {
    const graph = collectTransitiveLocalRuntimeFiles(compareWorkspacePath);
    assert.deepEqual(
      [...graph.nonStaticDynamicCalls],
      [],
      `CompareWorkspace.tsx transitive graph must not contain non-static dynamic module calls: ${[...graph.nonStaticDynamicCalls].join('; ')}`
    );
    for (const banned of BANNED_FILES) {
      assert.equal(
        graph.files.has(banned),
        false,
        `CompareWorkspace.tsx transitively pulls ${banned}: ${formatChain(banned, graph.parentOf)}`
      );
    }
  });

  it('AST scanner catches static, dynamic, require, and re-export regressions while allowing type-only imports', () => {
    const brokenCases = [
      `import { resolveCompareExpertRating5 } from '@/lib/rate-domain';`,
      `import { productImageUrl } from '@/lib/rate-domain-core';`,
      `import { getRadarSignal } from '@/lib/deal-radar';`,
      `export { getRadarSignal } from '@/lib/deal-radar';`,
      `export * from '@/lib/rate-domain';`,
      `import rd = require('@/lib/rate-domain-core');`,
      `const mod = await import('@/lib/rate-domain');`,
      `const mod = require('@/lib/deal-radar');`,
      `const resolved = require.resolve('@/lib/deal-radar');`,
      `const resolvedMeta = import.meta.resolve('@/lib/rate-domain');`,
      `const mod = await import(dynamicPath);`,
    ];
    for (const fixture of brokenCases) {
      const violations = findBannedDirectRuntimeImports(
        compareWorkspacePath,
        fixture,
        true
      );
      assert.ok(
        violations.length > 0,
        `AST guard failed to flag broken fixture: ${fixture}`
      );
    }

    const cleanTypeOnly = `
      import type { CanonicalCategorySlug } from '@/lib/rate-domain';
      import type { RadarSignal } from '@/lib/deal-radar';
      // Comment mentioning '@/lib/rate-domain-core' must be ignored.
      const label = '@/lib/rate-domain';
    `;
    assert.deepEqual(
      findBannedDirectRuntimeImports(compareWorkspacePath, cleanTypeOnly, true),
      []
    );
  });

  it('maintains 100% parity with rate-domain.ts for resolveCompareExpertRating5 and resolveCompareExpertRating5Shown across boundary and adversarial inputs', () => {
    const scalarCases: ReadonlyArray<unknown> = [
      8.7,
      4.37,
      87.3,
      10,
      100,
      5,
      5.01,
      10.01,
      6.2,
      7.5,
      8.69,
      8.71,
      9.95,
      9.99,
      4.345,
      4.35,
      3.96,
      0.01,
      0.004,
      0.05,
      0.1,
      0,
      -0,
      -1,
      -5,
      100.01,
      101,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      '',
      '   ',
      '0',
      '-4',
      '8.7',
      '8,7',
      '4.37',
      ' 9.4 ',
      '85',
      'abc',
      '0x10',
      '0b101',
      '0o10',
      '\uD800',
      Symbol('expert'),
      {},
      [],
      true,
      false,
    ];

    for (const raw of scalarCases) {
      const input = { expert_rating: raw } as unknown as Pick<
        MasterProduct,
        'expert_rating'
      >;
      const actualExact = workspaceResolveCompareExpertRating5(input);
      const expectedExact = rateDomain.resolveCompareExpertRating5(input);
      assert.ok(
        Object.is(actualExact, expectedExact),
        `resolveCompareExpertRating5 mismatch for ${String(raw)}: got ${String(actualExact)}, expected ${String(expectedExact)}`
      );

      const actualShown = workspaceResolveCompareExpertRating5Shown(input);
      const expectedShown = rateDomain.resolveCompareExpertRating5Shown(input);
      assert.ok(
        Object.is(actualShown, expectedShown),
        `resolveCompareExpertRating5Shown mismatch for ${String(raw)}: got ${String(actualShown)}, expected ${String(expectedShown)}`
      );
    }

    // Explicit spot checks for key rounding cases
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: 8.7 }),
      4.35
    );
    assert.equal(
      workspaceResolveCompareExpertRating5Shown({ expert_rating: 8.7 }),
      4.4
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: 4.37 }),
      4.37
    );
    assert.equal(
      workspaceResolveCompareExpertRating5Shown({ expert_rating: 4.37 }),
      4.4
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: 10 }),
      5
    );
    assert.equal(
      workspaceResolveCompareExpertRating5Shown({ expert_rating: 10 }),
      5
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: 0 }),
      null
    );
    assert.equal(
      workspaceResolveCompareExpertRating5Shown({ expert_rating: 0 }),
      null
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: -1 }),
      null
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({ expert_rating: Number.NaN }),
      null
    );
    assert.equal(
      workspaceResolveCompareExpertRating5({
        expert_rating: Number.POSITIVE_INFINITY,
      }),
      null
    );

    // Hostile and exotic object shapes
    const throwingObj = {} as Record<string, unknown>;
    Object.defineProperty(throwingObj, 'expert_rating', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const inheritedOnly = Object.create({ expert_rating: 8.7 }) as Record<
      string,
      unknown
    >;
    const nullProtoRecord = Object.assign(Object.create(null), {
      expert_rating: 8.7,
    }) as Record<string, unknown>;
    const plainProtoOwn = Object.assign(Object.create({ fallback: 1 }), {
      expert_rating: 4.37,
    }) as Record<string, unknown>;

    const objectCases: ReadonlyArray<unknown> = [
      null,
      undefined,
      42,
      '8.7',
      [8.7],
      new Date(),
      new Map([['expert_rating', 8.7]]),
      makeRevokedProxy({ expert_rating: 8.7 }),
      throwingObj,
      inheritedOnly,
      nullProtoRecord,
      plainProtoOwn,
    ];

    for (const candidate of objectCases) {
      const input = candidate as Pick<MasterProduct, 'expert_rating'>;
      const actualExact = workspaceResolveCompareExpertRating5(input);
      const expectedExact = rateDomain.resolveCompareExpertRating5(input);
      assert.ok(
        Object.is(actualExact, expectedExact),
        `resolveCompareExpertRating5 mismatch for object case: got ${String(actualExact)}, expected ${String(expectedExact)}`
      );

      const actualShown = workspaceResolveCompareExpertRating5Shown(input);
      const expectedShown = rateDomain.resolveCompareExpertRating5Shown(input);
      assert.ok(
        Object.is(actualShown, expectedShown),
        `resolveCompareExpertRating5Shown mismatch for object case: got ${String(actualShown)}, expected ${String(expectedShown)}`
      );
    }
  });

  it('preserves buildCompareJsonProductEntry expertRating precision and field ordering', () => {
    const entry = buildCompareJsonProductEntry(
      {
        id: 'p1',
        slug: 'demo-phone',
        name: 'Demo Phone',
        brand: 'Rate',
        category_slug: 'smartphones',
        rating_score: 4.64,
        user_rating_weighted: 4.6,
        average_rating: 4.5,
        total_reviews: 42,
        expert_rating: 8.7,
        min_price: 15_000_000,
      } as unknown as MasterProduct,
      null
    );
    assert.equal(entry.userRating, 4.64);
    assert.equal(entry.ratingScore5, 4.6);
    assert.equal(entry.expertRating, 4.35);
    const keys = Object.keys(entry);
    assert.ok(keys.indexOf('userRating') < keys.indexOf('expertRating'));
    assert.ok(keys.indexOf('ratingScore5') < keys.indexOf('expertRating'));
  });

  it('keeps both scoped files free of em-dashes and en-dashes', () => {
    for (const filePath of [compareWorkspacePath, testFilePath]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        DASH_FORBIDDEN_RE.test(content),
        false,
        `${toWebSrcRel(filePath)} must not contain em-dashes or en-dashes`
      );
    }
  });
});
