import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as compareSpecExtractors from '../compare-spec-extractors';
import * as dealRadar from '../deal-radar';
import * as dealRadarClient from '../deal-radar-client';
import * as rateDomain from '../rate-domain';
import * as rateDomainCore from '../rate-domain-core';
import * as rateDomainShell from '../rate-domain-shell';

function toCanonicalPath(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return realpathSync(filePath);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = toCanonicalPath(resolve(here, '..', '..'));
const testFilePath = fileURLToPath(import.meta.url);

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

const BANNED_DIRECT_FILES = new Set<string>([
  'lib/rate-domain.ts',
  'lib/rate-domain-core.ts',
  'lib/deal-radar.ts',
]);

const FORBIDDEN_SPECIFIER_RE =
  /(?:^|\/)(?:rate-domain(?:-core)?|deal-radar)(?:\.[cm]?[jt]sx?)?$/;
const FORBIDDEN_RULES_OR_SERVER_EXTERNAL_RE =
  /^@repo\/shared-data\/rules(?:\/|$)|^server-only$|^node:/;

const TARGET_MODULES = [
  {
    rel: 'components/watchlist/WatchlistWorkspace.tsx',
    expectedShellSymbols: [
      'MAX_VALID_VND_PRICE',
      'getMasterProductCategorySlug',
      'getMasterProductHref',
      'isCanonicalCategorySlug',
      'isOrganizationCategorySlug',
      'isPlaceCategorySlug',
      'productImageUrl',
      'resolveCompareEffectiveUserRating',
      'resolveCompareExpertRating10',
      'resolveListingPriceCurrency',
    ],
    expectedRadarClientSymbols: [
      'RADAR_CSV_HEADERS',
      'getRadarSignal',
      'isMultiPlatformFloor',
      'radarCsvCells',
      'radarExportFields',
      'radarMarkdownCell',
    ],
    expectedCompareSpecSymbols: [] as readonly string[],
  },
  {
    rel: 'components/compare/VersusInteractiveScoreboard.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedLeafImports: [
      {
        targetRel: 'lib/category-entity-slugs.ts',
        symbols: ['MAX_VALID_VND_PRICE'],
      },
      {
        targetRel: 'lib/listing-price-currency.ts',
        symbols: ['resolveListingPriceCurrency'],
      },
    ],
    expectedRadarClientSymbols: [
      'RADAR_CSV_HEADERS',
      'getRadarSignal',
      'radarCsvCells',
      'radarExportFields',
      'radarLabel',
      'radarMarkdownCell',
    ],
    expectedCompareSpecSymbols: [] as readonly string[],
  },
  {
    rel: 'components/inspect/DeepInspectWorkspace.tsx',
    expectedShellSymbols: [
      'MAX_VALID_VND_PRICE',
      'getMasterProductCategorySlug',
      'getMasterProductHref',
      'isOrganizationCategorySlug',
      'isPlaceCategorySlug',
      'productImageUrl',
      'resolveCompareEffectiveUserRating',
      'resolveCompareExpertRating10',
      'resolveListingPriceCurrency',
      'resolveProductImageUrl',
    ],
    expectedRadarClientSymbols: [
      'EMPTY_RADAR_SIGNAL',
      'RADAR_CSV_HEADERS',
      'getRadarSignal',
      'isMultiPlatformFloor',
      'radarCsvCells',
      'radarExportFields',
      'radarMarkdownCell',
    ],
    expectedCompareSpecSymbols: [
      'resolveCompareBatteryMah',
      'resolveCompareRamGb',
      'resolveCompareStorageGb',
    ],
  },
  {
    rel: 'lib/chain-branches.ts',
    expectedShellSymbols: ['isImageUrl'],
    expectedRadarClientSymbols: [] as readonly string[],
    expectedCompareSpecSymbols: [] as readonly string[],
  },
  {
    rel: 'lib/product-competitors.ts',
    expectedShellSymbols: [] as readonly string[],
    expectedRadarClientSymbols: [] as readonly string[],
    expectedCompareSpecSymbols: [
      'resolveCompareBatteryMah',
      'resolveCompareRamGb',
      'resolveCompareStorageGb',
    ],
  },
] as const;

const SCOPED_FILES = [
  'lib/compare-spec-extractors.ts',
  'lib/rate-domain.ts',
  'components/watchlist/WatchlistWorkspace.tsx',
  'components/compare/VersusInteractiveScoreboard.tsx',
  'components/inspect/DeepInspectWorkspace.tsx',
  'lib/chain-branches.ts',
  'lib/product-competitors.ts',
  'lib/__tests__/compare-spec-watchlist-inspect-shell-guards.test.ts',
] as const;

const EXTRACTOR_EXPORT_NAMES = [
  'resolveCompareDisplaySizeInch',
  'resolveCompareRamGb',
  'resolveCompareStorageGb',
  'resolveCompareMemoryScore',
  'resolveCompareBatteryMah',
] as const;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
  readonly kind: 'import' | 'reexport' | 'dynamic';
}

interface RuntimeImportScanResult {
  readonly imports: readonly RuntimeImportRecord[];
  readonly nonStaticDynamicCalls: readonly string[];
}

interface TransitiveRuntimeGraph {
  readonly files: ReadonlySet<string>;
  readonly externalSpecifiers: ReadonlySet<string>;
  readonly unresolvedLocalSpecifiers: ReadonlySet<string>;
  readonly nonStaticDynamicCalls: ReadonlySet<string>;
  readonly parentOf: ReadonlyMap<string, string>;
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

/**
 * Parses TypeScript/TSX via `@swc/core` (`parseSync`) and collects every
 * runtime module reference (static imports, re-exports, `import = require(...)`,
 * dynamic `import(...)`, `require(...)`, `require.resolve(...)`, and
 * `import.meta.resolve(...)`), ignoring type-only imports/re-exports,
 * comments, and string literals.
 */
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

function isLocalSpecifier(specifier: string): boolean {
  const clean = specifier.replace(/[?#].*$/, '');
  return (
    clean.startsWith('.') || clean.startsWith('@/') || clean === 'server-only'
  );
}

function resolveLocalWebFile(
  specifier: string,
  importerFullPath: string
): string | null {
  const cleanSpec = specifier.replace(/[?#].*$/, '');
  if (cleanSpec === 'server-only') {
    const serverOnlyFile = resolve(webSrcDir, 'server/rate/server-only.ts');
    if (existsSync(serverOnlyFile) && statSync(serverOnlyFile).isFile()) {
      return toCanonicalPath(serverOnlyFile);
    }
    return null;
  }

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
      if (BANNED_DIRECT_FILES.has(targetRel)) {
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
  targetRel: string,
  kind: 'import' | 'reexport' = 'import'
): Set<string> {
  const scan = scanRuntimeImports(source, isTsx);
  const symbols = new Set<string>();
  for (const imp of scan.imports) {
    if (imp.kind !== kind) continue;
    const resolved = resolveLocalWebFile(imp.specifier, importerFullPath);
    if (!resolved) continue;
    if (toWebSrcRel(resolved) !== targetRel) continue;
    for (const name of imp.importedNames) {
      symbols.add(name);
    }
  }
  return symbols;
}

function collectTransitiveRuntimeGraph(
  entryRelPath: string
): TransitiveRuntimeGraph {
  const entryFullPath = toCanonicalPath(join(webSrcDir, entryRelPath));
  const entryCanonicalRel = toWebSrcRel(entryFullPath);
  const visitedFiles = new Set<string>([entryCanonicalRel]);
  const externalSpecifiers = new Set<string>();
  const unresolvedLocalSpecifiers = new Set<string>();
  const nonStaticDynamicCalls = new Set<string>();
  const parentOf = new Map<string, string>();
  const queue: string[] = [entryFullPath];

  while (queue.length > 0) {
    const currentFull = queue.shift()!;
    const currentRel = toWebSrcRel(currentFull);
    const src = readFileSync(currentFull, 'utf8');
    const scan = scanRuntimeImports(src, TSX_OR_JSX_EXT_RE.test(currentFull));

    for (const call of scan.nonStaticDynamicCalls) {
      nonStaticDynamicCalls.add(`${currentRel}: ${call}`);
    }

    for (const imp of scan.imports) {
      const resolvedLocal = resolveLocalWebFile(imp.specifier, currentFull);
      if (resolvedLocal) {
        const targetRel = toWebSrcRel(resolvedLocal);
        if (!visitedFiles.has(targetRel)) {
          visitedFiles.add(targetRel);
          parentOf.set(targetRel, currentRel);
          if (PARSABLE_SCRIPT_EXT_RE.test(resolvedLocal)) {
            queue.push(resolvedLocal);
          }
        }
      } else if (isLocalSpecifier(imp.specifier)) {
        unresolvedLocalSpecifiers.add(`${currentRel} -> ${imp.specifier}`);
      } else {
        externalSpecifiers.add(imp.specifier);
        if (!parentOf.has(imp.specifier)) {
          parentOf.set(imp.specifier, currentRel);
        }
      }
    }
  }

  return {
    files: visitedFiles,
    externalSpecifiers,
    unresolvedLocalSpecifiers,
    nonStaticDynamicCalls,
    parentOf,
  };
}

function formatChain(
  target: string,
  parentOf: ReadonlyMap<string, string>
): string {
  const chain: string[] = [target];
  let cursor = parentOf.get(target);
  let guard = 0;
  while (cursor && guard < 32) {
    chain.unshift(cursor);
    cursor = parentOf.get(cursor);
    guard += 1;
  }
  return chain.join(' -> ');
}

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

describe('compare-spec-extractors & watchlist/versus/inspect shell guards (DOS/Rate#4018)', () => {
  it('bans runtime imports of rate-domain, rate-domain-core, and deal-radar across all 5 target files + compare-spec-extractors.ts', () => {
    const allGuardedRelPaths = [
      'lib/compare-spec-extractors.ts',
      ...TARGET_MODULES.map((m) => m.rel),
    ];

    for (const rel of allGuardedRelPaths) {
      const fullPath = join(webSrcDir, rel);
      const src = readFileSync(fullPath, 'utf8');
      const isTsx = TSX_OR_JSX_EXT_RE.test(fullPath);
      const violations = findBannedDirectRuntimeImports(fullPath, src, isTsx);
      assert.deepEqual(
        violations,
        [],
        `${rel} must have zero runtime imports of rate-domain, rate-domain-core, or deal-radar (DOS/Rate#4018): ${violations.join('; ')}`
      );
    }

    for (const target of TARGET_MODULES) {
      const fullPath = join(webSrcDir, target.rel);
      const src = readFileSync(fullPath, 'utf8');
      const isTsx = TSX_OR_JSX_EXT_RE.test(fullPath);

      const shellSymbols = collectRuntimeSymbolsForTargetRel(
        fullPath,
        src,
        isTsx,
        'lib/rate-domain-shell.ts'
      );
      if (
        target.expectedShellSymbols.length === 0 &&
        'expectedLeafImports' in target
      ) {
        assert.equal(
          shellSymbols.size,
          0,
          `${target.rel} must not directly import rate-domain-shell`
        );
        for (const leaf of target.expectedLeafImports) {
          const leafSymbols = collectRuntimeSymbolsForTargetRel(
            fullPath,
            src,
            isTsx,
            leaf.targetRel
          );
          for (const expected of leaf.symbols) {
            assert.ok(
              leafSymbols.has(expected),
              `${target.rel} must import ${expected} from ${leaf.targetRel}`
            );
          }
        }
      } else {
        for (const expected of target.expectedShellSymbols) {
          assert.ok(
            shellSymbols.has(expected),
            `${target.rel} must import ${expected} from rate-domain-shell`
          );
        }
      }

      const radarClientSymbols = collectRuntimeSymbolsForTargetRel(
        fullPath,
        src,
        isTsx,
        'lib/deal-radar-client.ts'
      );
      for (const expected of target.expectedRadarClientSymbols) {
        assert.ok(
          radarClientSymbols.has(expected),
          `${target.rel} must import ${expected} from deal-radar-client`
        );
      }

      const compareSpecSymbols = collectRuntimeSymbolsForTargetRel(
        fullPath,
        src,
        isTsx,
        'lib/compare-spec-extractors.ts'
      );
      for (const expected of target.expectedCompareSpecSymbols) {
        assert.ok(
          compareSpecSymbols.has(expected),
          `${target.rel} must import ${expected} from compare-spec-extractors`
        );
      }
    }
  });

  it('keeps compare-spec-extractors.ts compact, pure, rules-free, and depending ONLY on parseFiniteNumericSpec from ./rate-domain-shell', () => {
    const extractorRel = 'lib/compare-spec-extractors.ts';
    const extractorFull = join(webSrcDir, extractorRel);
    const byteSize = statSync(extractorFull).size;
    assert.ok(
      byteSize > 0 && byteSize < 16 * 1024,
      `compare-spec-extractors.ts must stay compact (< 16 KB), got ${byteSize} bytes`
    );

    const src = readFileSync(extractorFull, 'utf8');
    const scan = scanRuntimeImports(src, false);
    assert.deepEqual(
      scan.nonStaticDynamicCalls,
      [],
      'compare-spec-extractors.ts must not use non-static dynamic imports'
    );
    assert.deepEqual(
      scan.imports,
      [
        {
          specifier: './rate-domain-shell',
          importedNames: ['parseFiniteNumericSpec'],
          kind: 'import',
        },
        {
          specifier: './client-guards',
          importedNames: ['isPlainOrDelegatedRecord', 'normalizeZero'],
          kind: 'import',
        },
      ],
      'compare-spec-extractors.ts must ONLY import parseFiniteNumericSpec from ./rate-domain-shell and pure guards from ./client-guards at runtime'
    );

    const graph = collectTransitiveRuntimeGraph(extractorRel);
    assert.deepEqual(Array.from(graph.unresolvedLocalSpecifiers), []);
    assert.deepEqual(Array.from(graph.nonStaticDynamicCalls), []);
    for (const banned of [
      'lib/rate-domain.ts',
      'lib/rate-domain-core.ts',
      'lib/deal-radar.ts',
      'lib/rate-api.ts',
    ]) {
      assert.equal(
        graph.files.has(banned),
        false,
        `compare-spec-extractors.ts must not transitively reach ${banned} (chain: ${formatChain(banned, graph.parentOf)})`
      );
    }
    for (const reachedFile of graph.files) {
      assert.equal(
        reachedFile.startsWith('server/rate/'),
        false,
        `compare-spec-extractors.ts must stay client-safe and never reach ${reachedFile}`
      );
    }
    for (const ext of graph.externalSpecifiers) {
      assert.equal(
        FORBIDDEN_RULES_OR_SERVER_EXTERNAL_RE.test(ext),
        false,
        `compare-spec-extractors.ts must not transitively import ${ext} (chain: ${formatChain(ext, graph.parentOf)})`
      );
    }
  });

  it('re-exports all 5 compare spec extractors from rate-domain.ts with strict reference identity', () => {
    const rateDomainFull = join(webSrcDir, 'lib/rate-domain.ts');
    const rateDomainSrc = readFileSync(rateDomainFull, 'utf8');
    const reexported = collectRuntimeSymbolsForTargetRel(
      rateDomainFull,
      rateDomainSrc,
      false,
      'lib/compare-spec-extractors.ts',
      'reexport'
    );
    for (const fnName of EXTRACTOR_EXPORT_NAMES) {
      assert.ok(
        reexported.has(fnName),
        `rate-domain.ts must re-export ${fnName} from ./compare-spec-extractors`
      );
      assert.strictEqual(
        rateDomain[fnName],
        compareSpecExtractors[fnName],
        `rate-domain.ts.${fnName} must be strictly identical to compare-spec-extractors.ts.${fnName}`
      );
    }

    // Verify shell and deal-radar-client symbols keep strict reference identity with barrels.
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomain.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductCategorySlug,
      rateDomain.getMasterProductCategorySlug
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
      rateDomainShell.isOrganizationCategorySlug,
      rateDomainCore.isOrganizationCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isPlaceCategorySlug,
      rateDomainCore.isPlaceCategorySlug
    );
    assert.strictEqual(rateDomainShell.isImageUrl, rateDomainCore.isImageUrl);
    assert.strictEqual(
      rateDomainShell.productImageUrl,
      rateDomainCore.productImageUrl
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareEffectiveUserRating,
      rateDomain.resolveCompareEffectiveUserRating
    );
    assert.strictEqual(
      rateDomainShell.resolveCompareExpertRating10,
      rateDomain.resolveCompareExpertRating10
    );
    assert.strictEqual(
      rateDomainShell.resolveListingPriceCurrency,
      rateDomain.resolveListingPriceCurrency
    );
    assert.strictEqual(
      rateDomainShell.resolveProductImageUrl,
      rateDomain.resolveProductImageUrl
    );
    assert.strictEqual(
      dealRadarClient.EMPTY_RADAR_SIGNAL,
      dealRadar.EMPTY_RADAR_SIGNAL
    );
    assert.strictEqual(
      dealRadarClient.getRadarSignal,
      dealRadar.getRadarSignal
    );
    assert.strictEqual(
      dealRadarClient.isMultiPlatformFloor,
      dealRadar.isMultiPlatformFloor
    );
    assert.strictEqual(
      dealRadarClient.RADAR_CSV_HEADERS,
      dealRadar.RADAR_CSV_HEADERS
    );
    assert.strictEqual(dealRadarClient.radarCsvCells, dealRadar.radarCsvCells);
    assert.strictEqual(
      dealRadarClient.radarExportFields,
      dealRadar.radarExportFields
    );
    assert.strictEqual(dealRadarClient.radarLabel, dealRadar.radarLabel);
    assert.strictEqual(
      dealRadarClient.radarMarkdownCell,
      dealRadar.radarMarkdownCell
    );
  });

  it('verifies WatchlistWorkspace.tsx, DeepInspectWorkspace.tsx, and product-competitors.ts reach zero transitive rate-domain, rate-domain-core, or deal-radar', () => {
    for (const rel of [
      'components/watchlist/WatchlistWorkspace.tsx',
      'components/inspect/DeepInspectWorkspace.tsx',
      'lib/product-competitors.ts',
    ]) {
      const graph = collectTransitiveRuntimeGraph(rel);
      assert.deepEqual(Array.from(graph.unresolvedLocalSpecifiers), []);
      assert.deepEqual(Array.from(graph.nonStaticDynamicCalls), []);
      for (const banned of [
        'lib/rate-domain.ts',
        'lib/rate-domain-core.ts',
        'lib/deal-radar.ts',
      ]) {
        assert.equal(
          graph.files.has(banned),
          false,
          `${rel} must not transitively import ${banned} (chain: ${formatChain(banned, graph.parentOf)})`
        );
      }
    }
  });

  it('preserves zero em-dashes, en-dashes, and HTML dash entities across all 8 scoped files', () => {
    for (const rel of SCOPED_FILES) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        DASH_FORBIDDEN_RE.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.equal(
      DASH_FORBIDDEN_RE.test(selfSrc),
      false,
      'compare-spec-watchlist-inspect-shell-guards.test.ts must contain zero em-dashes or en-dashes'
    );
  });

  it('AST scanner self-test rejects every runtime import form while allowing type-only imports, comments, and string literals', () => {
    const fakeImporter = join(
      webSrcDir,
      'components/inspect/FakeInspectWorkspace.tsx'
    );

    const allowedFixtures = [
      `import type { OfferDiscountAnalysis, UrlInspectionResult } from '@/lib/rate-domain';`,
      `import { type OfferDiscountAnalysis, type UrlInspectionResult } from '@/lib/rate-domain';`,
      `import type { RadarSignal } from '@/lib/deal-radar';`,
      `import type * as CoreTypes from '@/lib/rate-domain-core';`,
      `export type { UrlInspectionResult } from '@/lib/rate-domain';`,
      `export { type RadarSignal } from '@/lib/deal-radar';`,
      `export type * from '@/lib/rate-domain-core';`,
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';`,
      `import { getRadarSignal } from '@/lib/deal-radar-client';`,
      `import { resolveCompareRamGb } from '@/lib/compare-spec-extractors';`,
      `// import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';\nexport const label = "from '@/lib/deal-radar'";`,
      `/* import { isImageUrl } from '../../lib/rate-domain-core'; */ export const ok = true;`,
    ];
    for (const fixture of allowedFixtures) {
      assert.deepEqual(
        findBannedDirectRuntimeImports(fakeImporter, fixture, true),
        [],
        `Expected fixture to be allowed: ${fixture}`
      );
    }

    const forbiddenFixtures = [
      `import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';`,
      `import { type UrlInspectionResult, MAX_VALID_VND_PRICE } from '@/lib/rate-domain';`,
      `import { isImageUrl } from '@/lib/rate-domain-core';`,
      `import { isImageUrl } from '../../lib/rate-domain-core';`,
      `import { getRadarSignal } from '@/lib/deal-radar';`,
      `import * as domain from '@/lib/rate-domain';`,
      `import '@/lib/deal-radar';`,
      `export { resolveCompareRamGb } from '@/lib/rate-domain';`,
      `export * from '@/lib/rate-domain-core';`,
      `const mod = await import('@/lib/deal-radar');`,
      `const core = require('@/lib/rate-domain-core');`,
      `const p = require.resolve('@/lib/rate-domain');`,
      `const u = import.meta.resolve('@/lib/deal-radar');`,
      `const dyn = await import(specVar);`,
    ];
    for (const fixture of forbiddenFixtures) {
      const found = findBannedDirectRuntimeImports(fakeImporter, fixture, true);
      assert.ok(
        found.length > 0,
        `Expected fixture to be rejected: ${fixture}`
      );
    }
  });

  it('exact numeric parity for resolveCompareDisplaySizeInch across specs, top-level, key_specs, bounds, and adversarial inputs', () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: unknown;
      readonly expected: number | null;
    }> = [
      {
        label: 'specifications.display.size_inch takes priority over top-level',
        input: {
          screen_size_inch: 6.1,
          specifications: { display: { size_inch: 6.86 } },
          key_specs: { screen: '6.5 inch OLED' },
        },
        expected: 6.86,
      },
      {
        label: 'falls through invalid/zero specs to screen_size_inch',
        input: {
          screen_size_inch: '6,7',
          specifications: { display: { size_inch: 0 } },
          key_specs: { screen: '6.1 inch' },
        },
        expected: 6.7,
      },
      {
        label:
          'falls through boolean/zero top-level to key_specs.screen (2 decimals #546)',
        input: {
          screen_size_inch: false,
          specifications: { display: { size_inch: true } },
          key_specs: { screen: 'LTPO AMOLED 6.78 inch 120Hz' },
        },
        expected: 6.78,
      },
      {
        label: 'parses comma decimal and double-quote inch notation',
        input: {
          key_specs: { screen: '14,2" Liquid Retina XDR' },
        },
        expected: 14.2,
      },
      {
        label: 'parses short "in" unit with control chars and lone surrogate',
        input: {
          key_specs: { screen: 'Panel\u0007\uD800 6.3 in OLED' },
        },
        expected: 6.3,
      },
      {
        label: 'rejects values <= 0.5 or > 100',
        input: {
          screen_size_inch: 0.5,
          specifications: { display: { size_inch: 100.1 } },
          key_specs: { screen: '0.4 inch' },
        },
        expected: null,
      },
      {
        label: 'accepts upper bound 100 inch exactly',
        input: { screen_size_inch: 100 },
        expected: 100,
      },
      {
        label:
          'rejects mid-number 3-decimal match without matching trailing digits (#546)',
        input: { key_specs: { screen: '6.789 inch' } },
        expected: null,
      },
      { label: 'rejects null', input: null, expected: null },
      { label: 'rejects array', input: [], expected: null },
      { label: 'rejects primitive', input: '6.7 inch', expected: null },
      {
        label: 'rejects Date instance',
        input: new Date(),
        expected: null,
      },
    ];

    for (const tc of cases) {
      const extracted = compareSpecExtractors.resolveCompareDisplaySizeInch(
        tc.input as never
      );
      const viaBarrel = rateDomain.resolveCompareDisplaySizeInch(
        tc.input as never
      );
      assert.strictEqual(extracted, tc.expected, tc.label);
      assert.strictEqual(viaBarrel, extracted, `barrel parity: ${tc.label}`);
    }

    // Prototype pollution and throwing getters must never leak or throw.
    const inherited = Object.create({ screen_size_inch: 6.9 }) as Record<
      string,
      unknown
    >;
    assert.strictEqual(
      compareSpecExtractors.resolveCompareDisplaySizeInch(inherited as never),
      null
    );

    const throwing = {};
    defineRaw(throwing, 'specifications', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    defineRaw(throwing, 'screen_size_inch', {
      enumerable: true,
      value: 6.55,
    });
    assert.strictEqual(
      compareSpecExtractors.resolveCompareDisplaySizeInch(throwing as never),
      6.55
    );
  });

  it('exact numeric parity for resolveCompareRamGb across top-level, specs, key_specs, bounds, and adversarial inputs', () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: unknown;
      readonly expected: number | null;
    }> = [
      {
        label:
          'top-level ram_gb takes priority over specifications.hardware.ram_gb',
        input: {
          ram_gb: 16,
          specifications: { hardware: { ram_gb: 8 } },
          key_specs: { ram: '12 GB' },
        },
        expected: 16,
      },
      {
        label: 'falls through ram_gb=0 to specifications.hardware.ram_gb',
        input: {
          ram_gb: 0,
          specifications: { hardware: { ram_gb: '12' } },
          key_specs: { ram: '8GB' },
        },
        expected: 12,
      },
      {
        label: 'falls through boolean values to key_specs.ram',
        input: {
          ram_gb: true,
          specifications: { hardware: { ram_gb: false } },
          key_specs: { ram: 'LPDDR5X 24 GB' },
        },
        expected: 24,
      },
      {
        label: 'accepts upper bound 2048 GB',
        input: { ram_gb: 2048 },
        expected: 2048,
      },
      {
        label:
          'rejects > 2048 GB and 5-digit key_specs GB without matching trailing digits',
        input: {
          ram_gb: 2049,
          specifications: { hardware: { ram_gb: -8 } },
          key_specs: { ram: '16384GB' },
        },
        expected: null,
      },
      { label: 'rejects null', input: null, expected: null },
      { label: 'rejects array', input: [16], expected: null },
    ];

    for (const tc of cases) {
      const extracted = compareSpecExtractors.resolveCompareRamGb(
        tc.input as never
      );
      const viaBarrel = rateDomain.resolveCompareRamGb(tc.input as never);
      assert.strictEqual(extracted, tc.expected, tc.label);
      assert.strictEqual(viaBarrel, extracted, `barrel parity: ${tc.label}`);
    }

    const revoked = Proxy.revocable({ ram_gb: 32 }, {});
    revoked.revoke();
    assert.strictEqual(
      compareSpecExtractors.resolveCompareRamGb({
        ram_gb: 0,
        specifications: { hardware: revoked.proxy },
        key_specs: { ram: '8GB' },
      } as never),
      8
    );
  });

  it('exact numeric parity for resolveCompareStorageGb across top-level, specs, GB/TB key_specs, bounds, and adversarial inputs', () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: unknown;
      readonly expected: number | null;
    }> = [
      {
        label:
          'top-level storage_gb takes priority over specifications.hardware.storage_gb',
        input: {
          storage_gb: 512,
          specifications: { hardware: { storage_gb: 256 } },
          key_specs: { storage: '1TB' },
        },
        expected: 512,
      },
      {
        label: 'falls through 0 to specifications.hardware.storage_gb',
        input: {
          storage_gb: 0,
          specifications: { hardware: { storage_gb: 256 } },
        },
        expected: 256,
      },
      {
        label: 'parses integer TB in key_specs.storage as val * 1024',
        input: {
          storage_gb: 0,
          specifications: { hardware: { storage_gb: 0 } },
          key_specs: { storage: 'NVMe SSD 1 TB' },
        },
        expected: 1024,
      },
      {
        label: 'parses decimal comma TB in key_specs.storage with Math.round',
        input: {
          key_specs: { storage: '1,5TB SSD' },
        },
        expected: 1536,
      },
      {
        label: 'parses GB in key_specs.storage',
        input: {
          storage_gb: false,
          key_specs: { storage: 'UFS 4.0 256 GB' },
        },
        expected: 256,
      },
      {
        label: 'accepts upper bound 65536 GB (64 TB)',
        input: { key_specs: { storage: '64 TB' } },
        expected: 65536,
      },
      {
        label: 'rejects storage above 65536 GB',
        input: {
          storage_gb: 65537,
          key_specs: { storage: '65 TB' },
        },
        expected: null,
      },
      { label: 'rejects null', input: null, expected: null },
      { label: 'rejects array', input: [], expected: null },
    ];

    for (const tc of cases) {
      const extracted = compareSpecExtractors.resolveCompareStorageGb(
        tc.input as never
      );
      const viaBarrel = rateDomain.resolveCompareStorageGb(tc.input as never);
      assert.strictEqual(extracted, tc.expected, tc.label);
      assert.strictEqual(viaBarrel, extracted, `barrel parity: ${tc.label}`);
    }
  });

  it('exact numeric parity for resolveCompareMemoryScore across combined, partial, empty, and non-record inputs', () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: unknown;
      readonly expected: number;
    }> = [
      {
        label: 'combines RAM * 1000 + storage GB',
        input: { ram_gb: 16, key_specs: { storage: '1TB' } },
        expected: 17024,
      },
      {
        label: 'handles RAM only',
        input: { ram_gb: 8 },
        expected: 8000,
      },
      {
        label: 'handles storage only',
        input: { storage_gb: 256 },
        expected: 256,
      },
      {
        label:
          'returns 0 when neither RAM nor storage exists (unspecd earbuds #542)',
        input: { ram_gb: 0, storage_gb: 0, key_specs: {} },
        expected: 0,
      },
      { label: 'returns 0 for null', input: null, expected: 0 },
      { label: 'returns 0 for array', input: [], expected: 0 },
    ];

    for (const tc of cases) {
      const extracted = compareSpecExtractors.resolveCompareMemoryScore(
        tc.input as never
      );
      const viaBarrel = rateDomain.resolveCompareMemoryScore(tc.input as never);
      assert.ok(
        Object.is(extracted, tc.expected),
        `${tc.label}: expected ${tc.expected}, got ${extracted}`
      );
      assert.ok(Object.is(viaBarrel, extracted), `barrel parity: ${tc.label}`);
    }
  });

  it('exact numeric parity for resolveCompareBatteryMah across specs, top-level, thousand-separated key_specs, bounds, and adversarial inputs', () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: unknown;
      readonly expected: number | null;
    }> = [
      {
        label:
          'specifications.battery.capacity_mah takes priority over top-level battery_mah',
        input: {
          battery_mah: 4500,
          specifications: { battery: { capacity_mah: 5500 } },
          key_specs: { battery: '5.000 mAh' },
        },
        expected: 5500,
      },
      {
        label: 'falls through invalid specs to top-level battery_mah',
        input: {
          battery_mah: 4685,
          specifications: { battery: { capacity_mah: 0 } },
        },
        expected: 4685,
      },
      {
        label: 'parses dot thousand-separated Vietnamese mAh (5.000 mAh)',
        input: {
          battery_mah: 0,
          key_specs: { battery: '5.000 mAh, 45W' },
        },
        expected: 5000,
      },
      {
        label: 'parses comma thousand-separated mAh (5,500 mAh)',
        input: {
          battery_mah: false,
          key_specs: { battery: 'Silicon-carbon 5,500 mAh' },
        },
        expected: 5500,
      },
      {
        label: 'parses plain integer mAh without separator',
        input: {
          key_specs: { battery: '6000mAh' },
        },
        expected: 6000,
      },
      {
        label: 'accepts upper bound 100,000 mAh',
        input: { battery_mah: 100_000 },
        expected: 100_000,
      },
      {
        label:
          'rejects > 100,000 mAh and 6-digit overflow without matching trailing digits',
        input: {
          battery_mah: 100_001,
          key_specs: { battery: '150000 mAh' },
        },
        expected: null,
      },
      { label: 'rejects null', input: null, expected: null },
      { label: 'rejects array', input: [], expected: null },
    ];

    for (const tc of cases) {
      const extracted = compareSpecExtractors.resolveCompareBatteryMah(
        tc.input as never
      );
      const viaBarrel = rateDomain.resolveCompareBatteryMah(tc.input as never);
      assert.strictEqual(extracted, tc.expected, tc.label);
      assert.strictEqual(viaBarrel, extracted, `barrel parity: ${tc.label}`);
    }
  });
});
