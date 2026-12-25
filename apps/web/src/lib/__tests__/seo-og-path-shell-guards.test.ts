import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import {
  buildPublicItemHref,
  isValidPublicBusinessSlug,
} from '../business-directory';
import * as ogPath from '../og-truth-card-path';
import { productMarketStats } from '../product-market-stats';
import * as rateDomainCore from '../rate-domain-core';
import * as rateDomainShell from '../rate-domain-shell';
import * as seo from '../seo';
import { resolveShareAuditOgDownloadUrl } from '../../components/leaderboard/ProductShareAuditButton';
import { createHoleWatch } from './sparse-guard';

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

const FORBIDDEN_CORE_OR_SERVER_SPECIFIER_RE =
  /(?:^|\/)rate-(?:domain(?:-core)?|api)(?:\.[cm]?[jt]sx?)?$|(?:^|\/)server\/rate(?:\/|$)|^server-only$|^node:/;
const FORBIDDEN_SEO_SPECIFIER_RE = /(?:^|\/)seo(?:\.[cm]?[jt]sx?)?$/;
const FORBIDDEN_RULES_SPECIFIER_RE = /^@repo\/shared-data\/rules(?:\/|$)/;

const SCOPED_FILES = [
  'lib/og-truth-card-path.ts',
  'lib/seo.ts',
  'lib/business-directory.ts',
  'lib/product-market-stats.ts',
  'components/leaderboard/ProductShareAuditButton.tsx',
  'lib/__tests__/seo-og-path-shell-guards.test.ts',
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
 * Parses TypeScript/TSX via SWC and collects every runtime module specifier
 * (static imports, re-exports, `import = require(...)`, dynamic `import(...)`,
 * `require(...)`, `require.resolve(...)`, and `import.meta.resolve(...)`) plus
 * any non-static dynamic import/require calls, ignoring pure type-only
 * imports/re-exports, comments, and string literals.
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

function collectRuntimeImports(
  source: string,
  isTsx = true
): readonly RuntimeImportRecord[] {
  return scanRuntimeImports(source, isTsx).imports;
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

  // Handle TypeScript ESM specifier remapping (.js -> .ts/.tsx, .mjs -> .mts, etc.).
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
      const entry = `${currentRel}: ${call}`;
      nonStaticDynamicCalls.add(entry);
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

function assertGraphClean(
  entryRel: string,
  graph: TransitiveRuntimeGraph,
  bannedLocalFiles: readonly string[],
  options?: {
    readonly banRules?: boolean;
    readonly banSeoExternal?: boolean;
  }
): void {
  assert.deepEqual(
    Array.from(graph.unresolvedLocalSpecifiers),
    [],
    `${entryRel} must not have unresolved local runtime imports`
  );
  assert.deepEqual(
    Array.from(graph.nonStaticDynamicCalls),
    [],
    `${entryRel} must not use non-static dynamic import/require calls`
  );
  for (const banned of bannedLocalFiles) {
    assert.equal(
      graph.files.has(banned),
      false,
      `${entryRel} must not transitively import ${banned} (chain: ${formatChain(banned, graph.parentOf)})`
    );
  }
  for (const reachedFile of graph.files) {
    assert.equal(
      reachedFile.startsWith('server/rate/'),
      false,
      `${entryRel} must stay client-safe and never reach ${reachedFile} (chain: ${formatChain(reachedFile, graph.parentOf)})`
    );
  }
  for (const ext of graph.externalSpecifiers) {
    assert.equal(
      FORBIDDEN_CORE_OR_SERVER_SPECIFIER_RE.test(ext),
      false,
      `${entryRel} must stay client-safe and never reach external ${ext} (chain: ${formatChain(ext, graph.parentOf)})`
    );
    if (options?.banRules) {
      assert.equal(
        FORBIDDEN_RULES_SPECIFIER_RE.test(ext),
        false,
        `${entryRel} must not transitively import ${ext} (chain: ${formatChain(ext, graph.parentOf)})`
      );
    }
    if (options?.banSeoExternal) {
      assert.equal(
        FORBIDDEN_SEO_SPECIFIER_RE.test(ext),
        false,
        `${entryRel} must not transitively import ${ext} (chain: ${formatChain(ext, graph.parentOf)})`
      );
    }
  }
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

class CustomOgTargetClass {
  type = 'product' as const;
  slug = 'iphone-16-pro';
  locale = 'vi';
}

class CustomBusinessOptionsClass {
  locale = 'en';
  format = 'social' as const;
}

describe('seo.ts shell migration & og-truth-card-path extraction (DOS/Rate#4009)', () => {
  it('bans direct and transitive runtime rate-domain-core reachability from seo.ts, business-directory.ts, product-market-stats.ts, and og-truth-card-path.ts', () => {
    const modules = [
      'lib/seo.ts',
      'lib/business-directory.ts',
      'lib/product-market-stats.ts',
      'lib/og-truth-card-path.ts',
    ] as const;

    const bannedLocalFiles = [
      'lib/rate-domain-core.ts',
      'lib/rate-domain.ts',
      'lib/rate-api.ts',
    ] as const;

    for (const rel of modules) {
      const graph = collectTransitiveRuntimeGraph(rel);
      assertGraphClean(rel, graph, bannedLocalFiles);
    }
  });

  it('keeps og-truth-card-path.ts tiny and free of seo.ts, product-market-stats.ts, rate-domain-core.ts, and @repo/shared-data/rules', () => {
    const ogPathFile = join(webSrcDir, 'lib/og-truth-card-path.ts');
    const byteSize = statSync(ogPathFile).size;
    assert.ok(
      byteSize > 0 && byteSize < 16 * 1024,
      `og-truth-card-path.ts must stay compact (< 16 KB), got ${byteSize} bytes`
    );

    const graph = collectTransitiveRuntimeGraph('lib/og-truth-card-path.ts');
    assertGraphClean(
      'lib/og-truth-card-path.ts',
      graph,
      [
        'lib/seo.ts',
        'lib/product-market-stats.ts',
        'lib/rate-domain-core.ts',
        'lib/rate-domain.ts',
        'lib/rate-api.ts',
      ],
      { banRules: true, banSeoExternal: true }
    );
  });

  it('verifies exact shell/og-path runtime imports on seo.ts, business-directory.ts, product-market-stats.ts, and ProductShareAuditButton.tsx', () => {
    // 1. seo.ts: 6 shell helpers from ./rate-domain-shell + re-exports from ./og-truth-card-path
    const seoImports = collectRuntimeImports(
      readFileSync(join(webSrcDir, 'lib/seo.ts'), 'utf8'),
      false
    );
    const seoShellSymbols = new Set(
      seoImports
        .filter(
          (imp) =>
            imp.kind === 'import' && imp.specifier === './rate-domain-shell'
        )
        .flatMap((imp) => imp.importedNames)
    );
    for (const sym of [
      'MAX_VALID_VND_PRICE',
      'isCanonicalCategorySlug',
      'isOrganizationCategorySlug',
      'isPlaceCategorySlug',
      'isRealEstateCategorySlug',
      'isServiceCategorySlug',
    ]) {
      assert.ok(
        seoShellSymbols.has(sym),
        `seo.ts must import ${sym} from ./rate-domain-shell`
      );
    }
    const seoOgReexports = new Set(
      seoImports
        .filter(
          (imp) =>
            imp.kind === 'reexport' && imp.specifier === './og-truth-card-path'
        )
        .flatMap((imp) => imp.importedNames)
    );
    for (const sym of [
      'SHARE_IMAGE',
      'OG_TRUTH_CARD_WIDTH',
      'OG_TRUTH_CARD_HEIGHT',
      'SOCIAL_TRUTH_CARD_WIDTH',
      'SOCIAL_TRUTH_CARD_HEIGHT',
      'OG_COMBO_SHIPPING_PRESETS',
      'isOgComboShippingPreset',
      'isOgComboMinTrust',
      'isOgComboMaxStores',
      'normalizeOgLocale',
      'isValidOgSlug',
      'isValidOgVariantKey',
      'parseOgVersusPair',
      'buildOgTruthCardPath',
      'buildBusinessOgTruthCardPath',
    ]) {
      assert.ok(
        seoOgReexports.has(sym),
        `seo.ts must re-export ${sym} from ./og-truth-card-path`
      );
    }

    // 2. business-directory.ts
    const bizImports = collectRuntimeImports(
      readFileSync(join(webSrcDir, 'lib/business-directory.ts'), 'utf8'),
      false
    );
    const bizShellImports = bizImports.filter(
      (imp) => imp.kind === 'import' && imp.specifier === './rate-domain-shell'
    );
    assert.deepEqual(
      bizShellImports,
      [],
      'business-directory.ts must not import ./rate-domain-shell'
    );
    const bizLeafSymbols = new Set(
      bizImports
        .filter(
          (imp) =>
            imp.kind === 'import' &&
            imp.specifier === './canonical-category-slugs'
        )
        .flatMap((imp) => imp.importedNames)
    );
    assert.ok(
      bizLeafSymbols.has('isCanonicalCategorySlug'),
      'business-directory.ts must import isCanonicalCategorySlug from ./canonical-category-slugs'
    );

    // 3. product-market-stats.ts
    const statsImports = collectRuntimeImports(
      readFileSync(join(webSrcDir, 'lib/product-market-stats.ts'), 'utf8'),
      false
    );
    const statsShellImports = statsImports.filter(
      (imp) => imp.kind === 'import' && imp.specifier === './rate-domain-shell'
    );
    assert.deepEqual(
      statsShellImports,
      [],
      'product-market-stats.ts must not import ./rate-domain-shell'
    );
    const statsLeafSymbols = new Set(
      statsImports
        .filter(
          (imp) =>
            imp.kind === 'import' && imp.specifier === './category-entity-slugs'
        )
        .flatMap((imp) => imp.importedNames)
    );
    assert.ok(
      statsLeafSymbols.has('MAX_VALID_VND_PRICE'),
      'product-market-stats.ts must import MAX_VALID_VND_PRICE from ./category-entity-slugs'
    );

    // 4. ProductShareAuditButton.tsx: bans @/lib/seo directly and transitively
    const shareBtnRel = 'components/leaderboard/ProductShareAuditButton.tsx';
    const shareBtnImports = collectRuntimeImports(
      readFileSync(join(webSrcDir, shareBtnRel), 'utf8'),
      true
    );
    const forbiddenSeoDirect = shareBtnImports.filter((imp) =>
      FORBIDDEN_SEO_SPECIFIER_RE.test(imp.specifier)
    );
    assert.deepEqual(
      forbiddenSeoDirect,
      [],
      'ProductShareAuditButton.tsx must not have runtime imports from @/lib/seo'
    );
    const shareOgSymbols = new Set(
      shareBtnImports
        .filter(
          (imp) =>
            imp.kind === 'import' &&
            imp.specifier === '@/lib/og-truth-card-path'
        )
        .flatMap((imp) => imp.importedNames)
    );
    for (const sym of [
      'buildOgTruthCardPath',
      'isValidOgSlug',
      'isValidOgVariantKey',
    ]) {
      assert.ok(
        shareOgSymbols.has(sym),
        `ProductShareAuditButton.tsx must import ${sym} from @/lib/og-truth-card-path`
      );
    }

    const shareGraph = collectTransitiveRuntimeGraph(shareBtnRel);
    assertGraphClean(
      shareBtnRel,
      shareGraph,
      [
        'lib/seo.ts',
        'lib/rate-domain-core.ts',
        'lib/rate-domain.ts',
        'lib/rate-api.ts',
        'lib/product-market-stats.ts',
      ],
      { banRules: true, banSeoExternal: true }
    );
  });

  it('verifies ProductOffersExplorer, PriceHistorySection, and HeroInspectPanel reach zero transitive rate-domain-core.ts', () => {
    for (const rel of [
      'components/leaderboard/ProductOffersExplorer.tsx',
      'components/price-history/PriceHistorySection.tsx',
      'components/home/HeroInspectPanel.tsx',
    ]) {
      const graph = collectTransitiveRuntimeGraph(rel);
      assertGraphClean(rel, graph, [
        'lib/rate-domain-core.ts',
        'lib/rate-domain.ts',
        'lib/rate-api.ts',
      ]);
    }
  });

  it('preserves zero em-dashes, en-dashes, and HTML dash entities across all 6 scoped files', () => {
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
      'seo-og-path-shell-guards.test.ts must contain zero em-dashes or en-dashes'
    );
  });

  it('guarantees strict reference identity between seo.ts re-exports, og-truth-card-path.ts, and rate-domain-shell.ts', () => {
    assert.strictEqual(seo.SHARE_IMAGE, ogPath.SHARE_IMAGE);
    assert.strictEqual(seo.OG_TRUTH_CARD_WIDTH, ogPath.OG_TRUTH_CARD_WIDTH);
    assert.strictEqual(seo.OG_TRUTH_CARD_HEIGHT, ogPath.OG_TRUTH_CARD_HEIGHT);
    assert.strictEqual(
      seo.SOCIAL_TRUTH_CARD_WIDTH,
      ogPath.SOCIAL_TRUTH_CARD_WIDTH
    );
    assert.strictEqual(
      seo.SOCIAL_TRUTH_CARD_HEIGHT,
      ogPath.SOCIAL_TRUTH_CARD_HEIGHT
    );
    assert.strictEqual(
      seo.OG_COMBO_SHIPPING_PRESETS,
      ogPath.OG_COMBO_SHIPPING_PRESETS
    );
    assert.strictEqual(
      seo.isOgComboShippingPreset,
      ogPath.isOgComboShippingPreset
    );
    assert.strictEqual(seo.isOgComboMinTrust, ogPath.isOgComboMinTrust);
    assert.strictEqual(seo.isOgComboMaxStores, ogPath.isOgComboMaxStores);
    assert.strictEqual(seo.normalizeOgLocale, ogPath.normalizeOgLocale);
    assert.strictEqual(seo.isValidOgSlug, ogPath.isValidOgSlug);
    assert.strictEqual(seo.isValidOgVariantKey, ogPath.isValidOgVariantKey);
    assert.strictEqual(seo.parseOgVersusPair, ogPath.parseOgVersusPair);
    assert.strictEqual(seo.buildOgTruthCardPath, ogPath.buildOgTruthCardPath);
    assert.strictEqual(
      seo.buildBusinessOgTruthCardPath,
      ogPath.buildBusinessOgTruthCardPath
    );

    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomainCore.MAX_VALID_VND_PRICE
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
    assert.strictEqual(
      rateDomainShell.isRealEstateCategorySlug,
      rateDomainCore.isRealEstateCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.isServiceCategorySlug,
      rateDomainCore.isServiceCategorySlug
    );
  });

  it('maintains functional parity across OG truth card paths, business directory hrefs, market stats, and share audit downloads', () => {
    assert.equal(
      ogPath.buildOgTruthCardPath({
        type: 'product',
        slug: 'apple-iphone-16-pro-256gb',
        variant: '256GB',
        locale: 'en',
        format: 'social',
        download: true,
      }),
      '/api/v1/rate/og?type=product&slug=apple-iphone-16-pro-256gb&variant=256gb&locale=en&format=social&download=1'
    );
    assert.equal(
      ogPath.buildOgTruthCardPath({
        type: 'versus',
        versus: 'iphone-16-pro-vs-galaxy-s24-ultra',
        locale: 'vi',
      }),
      '/api/v1/rate/og?type=versus&versus=iphone-16-pro-vs-galaxy-s24-ultra&locale=vi'
    );
    assert.equal(
      ogPath.buildOgTruthCardPath({ type: 'deals', locale: 'unknown' }),
      '/api/v1/rate/og?type=deals&locale=vi'
    );
    assert.equal(
      ogPath.buildOgTruthCardPath({
        type: 'combo',
        items: ['iphone-16-pro', 'airpods-pro-2'],
        officialOnly: true,
        minTrust: 85,
        maxStores: 2,
        shippingVnd: 30_000,
        locale: 'vi',
      }),
      '/api/v1/rate/og?type=combo&items=iphone-16-pro%2Cairpods-pro-2&officialOnly=1&minTrust=85&maxStores=2&shippingVnd=30000&locale=vi'
    );
    assert.equal(
      ogPath.buildBusinessOgTruthCardPath('cellphones-com-vn', {
        locale: 'en',
        format: 'social',
        download: true,
      }),
      '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en&format=social&download=1'
    );
    assert.equal(
      ogPath.buildBusinessOgTruthCardPath('cellphones-com-vn', 'vi'),
      '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=vi'
    );
    assert.deepEqual(ogPath.parseOgVersusPair('Apple-iPhone-vs-Galaxy-S26'), [
      'apple-iphone',
      'galaxy-s26',
    ]);
    assert.deepEqual(
      ogPath.parseOgVersusPair('Apple-iPhone-vs-Galaxy-S26', 120, true),
      ['Apple-iPhone', 'Galaxy-S26']
    );
    assert.equal(ogPath.normalizeOgLocale('  EN\u0000 '), 'en');
    assert.equal(ogPath.isOgComboShippingPreset(-0), true);
    assert.equal(ogPath.isOgComboMinTrust(-0), true);
    assert.equal(ogPath.isOgComboMaxStores(-0), false);
    assert.equal(ogPath.isValidOgSlug('0000'), false);
    assert.equal(ogPath.isValidOgSlug('bad\uD800slug'), false);
    assert.equal(ogPath.isValidOgVariantKey('__proto__'), false);
    assert.equal(isValidPublicBusinessSlug('cellphones-com-vn'), true);
    assert.equal(
      buildPublicItemHref('smartphones', 'iphone-16-pro'),
      '/smartphones/iphone-16-pro'
    );
    assert.equal(buildPublicItemHref('not-a-category', 'iphone-16-pro'), null);

    const validStats = productMarketStats({
      min_price: rateDomainShell.MAX_VALID_VND_PRICE,
      max_price: rateDomainShell.MAX_VALID_VND_PRICE,
      merchant_count: 3,
    });
    assert.deepEqual(validStats, {
      minPrice: rateDomainShell.MAX_VALID_VND_PRICE,
      maxPrice: rateDomainShell.MAX_VALID_VND_PRICE,
      sellerCount: 3,
    });
    const overMaxStats = productMarketStats({
      min_price: rateDomainShell.MAX_VALID_VND_PRICE + 1,
      max_price: rateDomainShell.MAX_VALID_VND_PRICE + 1,
      merchant_count: 3,
    });
    assert.deepEqual(overMaxStats, {
      minPrice: 0,
      maxPrice: 0,
      sellerCount: 0,
    });

    assert.equal(
      resolveShareAuditOgDownloadUrl({
        pathname: '/vi/smartphones/iphone-16-pro',
        search: '?v=256gb',
        locale: 'vi',
      }),
      '/api/v1/rate/og?type=product&slug=iphone-16-pro&variant=256gb&locale=vi&format=social&download=1'
    );
  });

  it('resists Object.prototype pollution, revoked Proxies, non-plain instances, and huge sparse arrays', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      'type',
      'slug',
      'variant',
      'versus',
      'items',
      'officialOnly',
      'minTrust',
      'maxStores',
      'shippingVnd',
      'locale',
      'format',
      'download',
    ];
    const throwGet = () => {
      throw new Error('polluted getter');
    };
    const throwSet = () => {
      throw new Error('polluted setter');
    };

    const productTarget: ogPath.OgTruthCardTarget = {
      type: 'product',
      slug: 'macbook-air-m4',
      locale: 'en',
    };
    const comboTarget: ogPath.OgTruthCardTarget = {
      type: 'combo',
      items: ['iphone-16-pro', 'airpods-pro-2'],
      locale: 'vi',
    };
    const bizOptions: ogPath.BusinessOgTruthCardPathOptions = {
      locale: 'en',
      format: 'social',
      download: true,
    };
    const shareInput = {
      slug: 'macbook-air-m4',
      locale: 'en',
    };

    for (const key of pollutedKeys) {
      defineRaw(Object.prototype, key, {
        configurable: true,
        get: key === 'get' ? () => 'polluted' : throwGet,
        set: throwSet,
      });
    }

    try {
      assert.equal(
        ogPath.buildOgTruthCardPath(productTarget),
        '/api/v1/rate/og?type=product&slug=macbook-air-m4&locale=en'
      );
      assert.equal(
        ogPath.buildOgTruthCardPath(comboTarget),
        '/api/v1/rate/og?type=combo&items=iphone-16-pro%2Cairpods-pro-2&officialOnly=0&minTrust=80&maxStores=3&shippingVnd=0&locale=vi'
      );
      assert.equal(
        ogPath.buildBusinessOgTruthCardPath('cellphones-com-vn', bizOptions),
        '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en&format=social&download=1'
      );
      assert.equal(
        resolveShareAuditOgDownloadUrl(shareInput),
        '/api/v1/rate/og?type=product&slug=macbook-air-m4&locale=en&format=social&download=1'
      );
    } finally {
      for (const key of pollutedKeys) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }

    // Rejects revoked Proxies and non-plain class instances without throwing.
    const revObj = Proxy.revocable<Record<string, unknown>>(
      { type: 'deals' },
      {}
    );
    revObj.revoke();
    assert.equal(
      ogPath.buildOgTruthCardPath(
        revObj.proxy as unknown as ogPath.OgTruthCardTarget
      ),
      ogPath.SHARE_IMAGE.url
    );
    assert.equal(
      ogPath.buildOgTruthCardPath(
        new CustomOgTargetClass() as unknown as ogPath.OgTruthCardTarget
      ),
      ogPath.SHARE_IMAGE.url
    );
    assert.equal(
      ogPath.buildBusinessOgTruthCardPath(
        'cellphones-com-vn',
        new CustomBusinessOptionsClass() as unknown as ogPath.BusinessOgTruthCardPathOptions
      ),
      ogPath.SHARE_IMAGE.url
    );

    // Rejects dangerous prototype keys in JSON payloads.
    const protoPayload = JSON.parse(
      '{"__proto__":{"type":"deals"},"constructor":{"slug":"bad"}}'
    ) as unknown as ogPath.OgTruthCardTarget;
    assert.equal(
      ogPath.buildOgTruthCardPath(protoPayload),
      ogPath.SHARE_IMAGE.url
    );

    // Iterates sparse combo arrays without scanning holes.
    const watch = createHoleWatch();
    const sparseCombo = new Array<string>(10_000_000);
    sparseCombo[0] = 'iphone-16-pro';
    sparseCombo[9_999_999] = 'airpods-pro-2';
    const trackedCombo = watch.track(sparseCombo);
    assert.match(
      ogPath.buildOgTruthCardPath({ type: 'combo', items: trackedCombo }),
      /items=iphone-16-pro%2Cairpods-pro-2/
    );
    watch.assertNoHoleScan();
  });

  it('verifies SWC AST detector catches all runtime import forms, bracket calls, non-static dynamic imports, and ESM TS remaps while allowing type-only fixtures', () => {
    const forbiddenCoreFixtures = [
      `import { MAX_VALID_VND_PRICE } from './rate-domain-core';`,
      `import { MAX_VALID_VND_PRICE } from './rate-domain-core.js';`,
      `import './rate-domain-core';`,
      `import * as core from '@/lib/rate-domain-core';`,
      `import { type MasterProduct, MAX_VALID_VND_PRICE } from './rate-domain-core';`,
      `export { MAX_VALID_VND_PRICE } from './rate-domain-core';`,
      `export * from './rate-domain-core';`,
      `const m = await import('./rate-domain-core');`,
      'const m = await import(`@/lib/rate-domain-core`);',
      `const m = require('./rate-domain-core');`,
      `const p = require.resolve('./rate-domain-core');`,
      `const p = require['resolve']('./rate-domain-core');`,
      `const r = import.meta.resolve('./rate-domain-core');`,
      `const r = import.meta['resolve']('./rate-domain-core');`,
      `import core = require('./rate-domain-core');`,
      `import 'server-only';`,
    ];

    for (const fixture of forbiddenCoreFixtures) {
      const hits = collectRuntimeImports(fixture, false).filter((imp) =>
        FORBIDDEN_CORE_OR_SERVER_SPECIFIER_RE.test(imp.specifier)
      );
      assert.equal(hits.length, 1, `SWC guard must catch fixture: ${fixture}`);
    }

    const forbiddenSeoFixtures = [
      `import { buildOgTruthCardPath } from '@/lib/seo';`,
      `import '@/lib/seo';`,
      `export { buildOgTruthCardPath } from '@/lib/seo';`,
      `const s = await import('@/lib/seo');`,
      `const s = require('@/lib/seo');`,
    ];

    for (const fixture of forbiddenSeoFixtures) {
      const hits = collectRuntimeImports(fixture, true).filter((imp) =>
        FORBIDDEN_SEO_SPECIFIER_RE.test(imp.specifier)
      );
      assert.equal(
        hits.length,
        1,
        `SWC guard must catch seo fixture: ${fixture}`
      );
    }

    // Non-static dynamic imports / requires must be flagged.
    for (const nonStaticFixture of [
      `const m = await import('./rate-' + 'domain-core');`,
      'const m = await import(`./${mod}`);',
      `const m = require(modPath);`,
      `const p = require['resolve'](modPath);`,
      `const r = import.meta['resolve'](modPath);`,
    ]) {
      const scan = scanRuntimeImports(nonStaticFixture, false);
      assert.equal(
        scan.nonStaticDynamicCalls.length,
        1,
        `SWC guard must flag non-static dynamic call: ${nonStaticFixture}`
      );
    }

    // Aliased re-exports report the exported symbol name, not only orig.
    const aliasedReexport = collectRuntimeImports(
      `export { buildOgTruthCardPath as renamedOgPath } from './og-truth-card-path';`,
      false
    );
    assert.deepEqual(aliasedReexport[0]?.importedNames, ['renamedOgPath']);

    // ESM .js -> .ts specifier remapping & query stripping resolve to canonical file.
    const seoFile = toCanonicalPath(join(webSrcDir, 'lib/seo.ts'));
    assert.equal(
      toWebSrcRel(resolveLocalWebFile('./rate-domain-core.js?raw', seoFile)!),
      'lib/rate-domain-core.ts'
    );
    assert.equal(
      toWebSrcRel(resolveLocalWebFile('server-only', seoFile)!),
      'server/rate/server-only.ts'
    );

    // Pure .ts generic arrow syntax parses cleanly with isTsx = false.
    assert.deepEqual(
      collectRuntimeImports(
        `export const id = <T>(x: T): T => x;\nimport type { MasterProduct } from './rate-domain-core';`,
        false
      ),
      []
    );

    const allowedFixtures = [
      `import type { MasterProduct } from './rate-domain-core';`,
      `import { type MasterProduct } from './rate-domain-core';`,
      `export type { MasterProduct } from './rate-domain-core';`,
      `export { type MasterProduct } from './rate-domain-core';`,
      `import type { OgTruthCardTarget } from '@/lib/seo';`,
      `// import { MAX_VALID_VND_PRICE } from './rate-domain-core';\nexport const label = "from '@/lib/seo'";`,
    ];

    for (const fixture of allowedFixtures) {
      const hits = collectRuntimeImports(fixture, true).filter(
        (imp) =>
          FORBIDDEN_CORE_OR_SERVER_SPECIFIER_RE.test(imp.specifier) ||
          FORBIDDEN_SEO_SPECIFIER_RE.test(imp.specifier)
      );
      assert.deepEqual(hits, [], `SWC guard must allow fixture: ${fixture}`);
    }
  });
});
