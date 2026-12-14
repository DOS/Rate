import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';

function toCanonicalPath(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return realpathSync(filePath);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = toCanonicalPath(resolve(here, '..', '..'));

const MIN_EXPECTED_CLIENT_MODULES = 100;
const MAX_WALK_DEPTH = 32;
const MAX_CHAIN_LENGTH = 64;

const SOURCE_FILE_EXT_RE = /\.tsx?$/;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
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

const BANNED_LOCAL_REL_RE =
  /^lib\/(rate-domain(?:-core)?|deal-radar)(?:\/.*|\.[cm]?[jt]sx?)?$/i;

const BANNED_LOCAL_SPECIFIER_RE =
  /^@\/lib\/(?:rate-domain(?:-core)?|deal-radar)(?:\/.*|\.[cm]?[jt]sx?)?$/i;

const BANNED_PACKAGE_ROOTS = ['zod', 'lucide-react'] as const;

const EXPRESSION_WRAPPER_TYPES = new Set<string>([
  'ParenthesisExpression',
  'TsAsExpression',
  'TsConstAssertion',
  'TsNonNullExpression',
  'TsSatisfiesExpression',
  'TsTypeAssertion',
  'TsInstantiation',
]);

type RuntimeEdgeKind =
  | 'import'
  | 'reexport'
  | 'import-equals'
  | 'dynamic'
  | 'require'
  | 'require-resolve'
  | 'import-meta-resolve';

type ViolationKind =
  RuntimeEdgeKind | 'non-static-dynamic' | 'use-client-entry';

interface RuntimeImportEdge {
  readonly specifier: string;
  readonly kind: RuntimeEdgeKind;
}

interface ParsedModuleInfo {
  readonly hasUseClientDirective: boolean;
  readonly imports: readonly RuntimeImportEdge[];
  readonly nonStaticDynamicCalls: readonly string[];
}

interface ClientGraphViolation {
  readonly entryRel: string;
  readonly chain: string;
  readonly bannedTarget: string;
  readonly kind: ViolationKind;
}

interface ClientGraphAuditResult {
  readonly clientEntries: readonly string[];
  readonly visitedCount: number;
  readonly violations: readonly ClientGraphViolation[];
}

interface ModuleGraphSource {
  readonly listSourceFiles: () => readonly string[];
  readonly readFile: (relPath: string) => string;
  readonly resolveLocal: (
    specifier: string,
    importerRelPath: string
  ) => string | null;
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapExpression(
  node: unknown,
  options: { readonly unwrapOptionalChaining?: boolean } = {}
): unknown {
  const unwrapOpt = options.unwrapOptionalChaining === true;
  let cursor = node;
  let guard = 0;
  while (isAstNode(cursor) && guard < 32) {
    const nodeType = typeof cursor.type === 'string' ? cursor.type : '';
    if (EXPRESSION_WRAPPER_TYPES.has(nodeType)) {
      cursor = cursor.expression;
      guard += 1;
      continue;
    }
    if (unwrapOpt && nodeType === 'OptionalChainingExpression') {
      cursor = cursor.base;
      guard += 1;
      continue;
    }
    if (
      unwrapOpt &&
      nodeType === 'SequenceExpression' &&
      Array.isArray(cursor.expressions) &&
      cursor.expressions.length > 0
    ) {
      cursor = cursor.expressions[cursor.expressions.length - 1];
      guard += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function readStaticStringArg(arg: unknown): string | null {
  if (!isAstNode(arg)) return null;
  if (arg.spread !== undefined && arg.spread !== null) return null;
  const expr = unwrapExpression(
    isAstNode(arg.expression) ? arg.expression : arg
  );
  if (!isAstNode(expr)) return null;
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

function detectUseClientDirectivePrologue(body: unknown): boolean {
  if (!Array.isArray(body)) return false;
  for (const stmt of body) {
    if (!isAstNode(stmt) || stmt.type !== 'ExpressionStatement') {
      break;
    }
    const expr = stmt.expression;
    if (!isAstNode(expr) || expr.type !== 'StringLiteral') {
      break;
    }
    const raw = expr.raw;
    if (typeof raw === 'string') {
      if (raw === "'use client'" || raw === '"use client"') {
        return true;
      }
    } else if (expr.value === 'use client') {
      return true;
    }
  }
  return false;
}

function parseModuleRuntimeInfo(
  source: string,
  isTsx: boolean
): ParsedModuleInfo {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: isTsx,
    decorators: false,
    dynamicImport: true,
  });

  const hasUseClientDirective = detectUseClientDirectivePrologue(ast.body);
  const imports: RuntimeImportEdge[] = [];
  const nonStaticDynamicCalls: string[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    const nodeType = node.type;

    if (nodeType === 'TsModuleDeclaration' && node.declare === true) {
      return;
    }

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
          imports.push({ specifier, kind: 'import' });
        } else {
          const hasRuntimeBinding = specifiers.some(
            (spec) =>
              isAstNode(spec) &&
              (spec.type !== 'ImportSpecifier' || spec.isTypeOnly !== true)
          );
          if (hasRuntimeBinding) {
            imports.push({ specifier, kind: 'import' });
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
          imports.push({ specifier, kind: 'reexport' });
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
        imports.push({ specifier, kind: 'reexport' });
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
          kind: 'import-equals',
        });
      }
      return;
    }

    if (nodeType === 'CallExpression') {
      const callee = unwrapExpression(node.callee, {
        unwrapOptionalChaining: true,
      });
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
      const memberObject =
        isAstNode(callee) && callee.type === 'MemberExpression'
          ? unwrapExpression(callee.object, { unwrapOptionalChaining: true })
          : null;
      const isRequireResolve =
        isAstNode(memberObject) &&
        memberObject.type === 'Identifier' &&
        memberObject.value === 'require' &&
        memberProp === 'resolve';
      const isImportMetaResolve =
        isAstNode(memberObject) &&
        memberObject.type === 'MetaProperty' &&
        memberObject.kind === 'import.meta' &&
        memberProp === 'resolve';

      if (
        isDynamicImport ||
        isRequire ||
        isRequireResolve ||
        isImportMetaResolve
      ) {
        const specifier = args.length > 0 ? readStaticStringArg(args[0]) : null;
        if (specifier) {
          const kind: RuntimeEdgeKind = isDynamicImport
            ? 'dynamic'
            : isRequire
              ? 'require'
              : isRequireResolve
                ? 'require-resolve'
                : 'import-meta-resolve';
          imports.push({ specifier, kind });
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
  return { hasUseClientDirective, imports, nonStaticDynamicCalls };
}

function stripSpecifierQueryAndHash(specifier: string): string {
  const idx = specifier.search(/[?#]/);
  return idx === -1 ? specifier : specifier.slice(0, idx);
}

function matchBannedLocalRelPath(relPath: string): string | null {
  const match = BANNED_LOCAL_REL_RE.exec(relPath);
  if (!match || !match[1]) return null;
  return `@/lib/${match[1].toLowerCase()}`;
}

function isBannedPackageSpecifier(specifier: string): boolean {
  const clean = stripSpecifierQueryAndHash(specifier);
  return BANNED_PACKAGE_ROOTS.some(
    (pkg) => clean === pkg || clean.startsWith(`${pkg}/`)
  );
}

function buildChain(
  currentRel: string,
  parentOf: ReadonlyMap<string, string>,
  leafLabel: string
): string {
  const nodes: string[] = [currentRel];
  let cursor = parentOf.get(currentRel);
  let guard = 0;
  while (cursor && guard < MAX_CHAIN_LENGTH) {
    nodes.unshift(cursor);
    cursor = parentOf.get(cursor);
    guard += 1;
  }
  nodes.push(leafLabel);
  return nodes.join(' -> ');
}

function formatBannedLocalLeaf(
  rawSpecifier: string,
  canonicalAlias: string
): string {
  const clean = stripSpecifierQueryAndHash(rawSpecifier);
  if (clean === canonicalAlias) {
    return canonicalAlias;
  }
  return `${rawSpecifier} (${canonicalAlias})`;
}

function createDiskGraphSource(rootDir: string): ModuleGraphSource {
  const canonicalRoot = toCanonicalPath(rootDir);

  const toRel = (fullPath: string): string | null => {
    const rel = relative(canonicalRoot, toCanonicalPath(fullPath)).replace(
      /\\/g,
      '/'
    );
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      return null;
    }
    return rel;
  };

  const listSourceFiles = (): string[] => {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_WALK_DEPTH) {
        throw new RangeError(
          `Directory walk depth exceeded ${MAX_WALK_DEPTH} at ${dir}`
        );
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules') {
            continue;
          }
          walk(full, depth + 1);
        } else if (
          entry.isFile() &&
          SOURCE_FILE_EXT_RE.test(entry.name) &&
          !DECLARATION_FILE_RE.test(entry.name)
        ) {
          const rel = toRel(full);
          if (rel) found.push(rel);
        }
      }
    };
    walk(canonicalRoot, 0);
    return found.sort();
  };

  const readFile = (relPath: string): string =>
    readFileSync(join(canonicalRoot, relPath), 'utf8');

  const resolveLocal = (
    specifier: string,
    importerRelPath: string
  ): string | null => {
    const cleanSpec = stripSpecifierQueryAndHash(specifier);
    let candidateBase: string | null = null;
    if (cleanSpec.startsWith('@/')) {
      candidateBase = resolve(canonicalRoot, cleanSpec.slice(2));
    } else if (cleanSpec.startsWith('.')) {
      const importerFull = join(canonicalRoot, importerRelPath);
      candidateBase = resolve(dirname(importerFull), cleanSpec);
    }
    if (!candidateBase) return null;

    for (const ext of LOCAL_MODULE_EXTENSIONS) {
      const full = `${candidateBase}${ext}`;
      if (
        !DECLARATION_FILE_RE.test(full) &&
        existsSync(full) &&
        statSync(full).isFile()
      ) {
        return toRel(full);
      }
    }

    for (const [pattern, replacements] of ESM_TS_REMAP_EXTS) {
      if (!pattern.test(candidateBase)) continue;
      const stem = candidateBase.replace(pattern, '');
      for (const repl of replacements) {
        const full = `${stem}${repl}`;
        if (
          !DECLARATION_FILE_RE.test(full) &&
          existsSync(full) &&
          statSync(full).isFile()
        ) {
          return toRel(full);
        }
      }
    }

    return null;
  };

  return { listSourceFiles, readFile, resolveLocal };
}

function createMemoryGraphSource(
  files: Readonly<Record<string, string>>
): ModuleGraphSource {
  const fileMap = new Map<string, string>(
    Object.entries(files).map(([k, v]) => [k.replace(/\\/g, '/'), v])
  );

  const listSourceFiles = (): string[] =>
    [...fileMap.keys()]
      .filter(
        (rel) =>
          !rel.split('/').includes('__tests__') &&
          SOURCE_FILE_EXT_RE.test(rel) &&
          !DECLARATION_FILE_RE.test(rel)
      )
      .sort();

  const readFile = (relPath: string): string => {
    const content = fileMap.get(relPath);
    if (content === undefined) {
      throw new Error(`Virtual file not found: ${relPath}`);
    }
    return content;
  };

  const resolveLocal = (
    specifier: string,
    importerRelPath: string
  ): string | null => {
    const cleanSpec = stripSpecifierQueryAndHash(specifier);
    let candidateBase: string | null = null;
    if (cleanSpec.startsWith('@/')) {
      candidateBase = posix.normalize(cleanSpec.slice(2));
    } else if (cleanSpec.startsWith('.')) {
      candidateBase = posix.normalize(
        posix.join(posix.dirname(importerRelPath), cleanSpec)
      );
    }
    if (
      !candidateBase ||
      candidateBase === '..' ||
      candidateBase.startsWith('../')
    ) {
      return null;
    }

    for (const ext of LOCAL_MODULE_EXTENSIONS) {
      const full = posix.normalize(`${candidateBase}${ext}`);
      if (!DECLARATION_FILE_RE.test(full) && fileMap.has(full)) {
        return full;
      }
    }

    for (const [pattern, replacements] of ESM_TS_REMAP_EXTS) {
      if (!pattern.test(candidateBase)) continue;
      const stem = candidateBase.replace(pattern, '');
      for (const repl of replacements) {
        const full = posix.normalize(`${stem}${repl}`);
        if (!DECLARATION_FILE_RE.test(full) && fileMap.has(full)) {
          return full;
        }
      }
    }

    return null;
  };

  return { listSourceFiles, readFile, resolveLocal };
}

function auditClientMonolithIsolation(
  graph: ModuleGraphSource
): ClientGraphAuditResult {
  const parsedCache = new Map<string, ParsedModuleInfo>();

  const getParsed = (relPath: string): ParsedModuleInfo => {
    const cached = parsedCache.get(relPath);
    if (cached) return cached;
    const source = graph.readFile(relPath);
    const info = parseModuleRuntimeInfo(
      source,
      TSX_OR_JSX_EXT_RE.test(relPath)
    );
    parsedCache.set(relPath, info);
    return info;
  };

  const allSourceFiles = graph.listSourceFiles();
  const clientEntries: string[] = [];
  for (const relPath of allSourceFiles) {
    if (getParsed(relPath).hasUseClientDirective) {
      clientEntries.push(relPath);
    }
  }

  const violations: ClientGraphViolation[] = [];
  const allVisited = new Set<string>();

  for (const entryRel of clientEntries) {
    allVisited.add(entryRel);
    const selfBanned = matchBannedLocalRelPath(entryRel);
    if (selfBanned) {
      violations.push({
        entryRel,
        chain: `${entryRel} -> ${selfBanned}`,
        bannedTarget: selfBanned,
        kind: 'use-client-entry',
      });
      continue;
    }

    const visited = new Set<string>([entryRel]);
    const parentOf = new Map<string, string>();
    const queue: string[] = [entryRel];
    const seenViolationKeys = new Set<string>();

    const recordViolation = (violation: ClientGraphViolation): void => {
      const dedupeKey = `${violation.entryRel}|${violation.chain}|${violation.kind}`;
      if (seenViolationKeys.has(dedupeKey)) return;
      seenViolationKeys.add(dedupeKey);
      violations.push(violation);
    };

    while (queue.length > 0) {
      const currentRel = queue.shift()!;
      allVisited.add(currentRel);
      const parsed = getParsed(currentRel);

      for (const nonStatic of parsed.nonStaticDynamicCalls) {
        recordViolation({
          entryRel,
          chain: buildChain(currentRel, parentOf, nonStatic),
          bannedTarget: nonStatic,
          kind: 'non-static-dynamic',
        });
      }

      for (const imp of parsed.imports) {
        const cleanSpec = stripSpecifierQueryAndHash(imp.specifier);

        if (isBannedPackageSpecifier(cleanSpec)) {
          recordViolation({
            entryRel,
            chain: buildChain(currentRel, parentOf, imp.specifier),
            bannedTarget: cleanSpec,
            kind: imp.kind,
          });
          continue;
        }

        const resolvedRel = graph.resolveLocal(imp.specifier, currentRel);
        if (resolvedRel) {
          const bannedAlias = matchBannedLocalRelPath(resolvedRel);
          if (bannedAlias) {
            recordViolation({
              entryRel,
              chain: buildChain(
                currentRel,
                parentOf,
                formatBannedLocalLeaf(imp.specifier, bannedAlias)
              ),
              bannedTarget: bannedAlias,
              kind: imp.kind,
            });
            continue;
          }

          if (!visited.has(resolvedRel)) {
            visited.add(resolvedRel);
            parentOf.set(resolvedRel, currentRel);
            if (PARSABLE_SCRIPT_EXT_RE.test(resolvedRel)) {
              queue.push(resolvedRel);
            }
          }
          continue;
        }

        if (BANNED_LOCAL_SPECIFIER_RE.test(cleanSpec)) {
          recordViolation({
            entryRel,
            chain: buildChain(currentRel, parentOf, imp.specifier),
            bannedTarget: cleanSpec,
            kind: imp.kind,
          });
        }
      }
    }
  }

  return {
    clientEntries,
    visitedCount: allVisited.size,
    violations,
  };
}

describe('Repo-wide client-graph monolith isolation guard (DOS/Rate#4038)', () => {
  it('enforces zero direct or transitive runtime imports of rate-domain, rate-domain-core, deal-radar, zod, and lucide-react across every use-client module in apps/web/src', () => {
    const audit = auditClientMonolithIsolation(
      createDiskGraphSource(webSrcDir)
    );

    assert.ok(
      audit.clientEntries.length >= MIN_EXPECTED_CLIENT_MODULES,
      `Expected at least ${MIN_EXPECTED_CLIENT_MODULES} 'use client' modules under apps/web/src, but found ${audit.clientEntries.length}. Check discovery glob.`
    );
    assert.ok(
      audit.visitedCount >= audit.clientEntries.length,
      `Expected visited client-graph modules (${audit.visitedCount}) >= client entries (${audit.clientEntries.length}).`
    );

    assert.deepEqual(
      audit.violations.map((v) => `[${v.kind}] ${v.chain}`),
      [],
      `Found ${audit.violations.length} forbidden runtime import(s) reachable from 'use client' modules:\n${audit.violations
        .map((v) => `  - [${v.kind}] ${v.chain}`)
        .join('\n')}`
    );
  });

  it('catches direct, transitive, relative, barrel/subpath, re-export, require, optional-chained, TS-wrapped, import-equals, dynamic, and self-marked leaks with full chains', () => {
    const leakGraph = createMemoryGraphSource({
      'components/DirectRateDomain.tsx': `
        'use client';
        import { computeScore } from '@/lib/rate-domain';
        export const A = computeScore;
      `,
      'components/DirectRelativeCore.tsx': `
        "use client";
        import { formatPrice } from '../lib/rate-domain-core';
        export const B = formatPrice;
      `,
      'components/TransitiveDealRadar.tsx': `
        'use strict';
        'use client';
        import { helper } from './helpers';
        export const C = helper;
      `,
      'components/helpers/index.ts': `
        export { bridge as helper } from '../shared/bridge.js';
      `,
      'components/shared/bridge.ts': `
        export * from '@/lib/deal-radar';
      `,
      'components/BarrelSubpathMonolith.tsx': `
        'use client';
        import { internalFn } from '@/lib/rate-domain/internal';
        export const Sub = internalFn;
      `,
      'components/QueryStrippedLeak.tsx': `
        'use client';
        import '@/lib/rate-domain?raw';
      `,
      'components/HashStrippedPkgLeak.tsx': `
        'use client';
        import { z } from 'zod#mini';
        export const Z = z;
      `,
      'components/ReexportNamespace.tsx': `
        'use client';
        export * as radarNs from '../lib/deal-radar.ts';
      `,
      'components/ReexportDefault.tsx': `
        'use client';
        export { default } from 'zod';
      `,
      'components/ReexportMixed.tsx': `
        'use client';
        export { type SomeType, z } from 'zod/v4';
      `,
      'components/MixedImport.tsx': `
        'use client';
        import { type IconProps, Star } from 'lucide-react';
        export const D = Star;
      `,
      'components/MixedDefaultImport.tsx': `
        'use client';
        import DefaultIcon, { type IconProps } from 'lucide-react/dynamic';
        export const E = DefaultIcon;
      `,
      'components/SideEffectImport.tsx': `
        'use client';
        import '@/lib/rate-domain';
      `,
      'components/RequireLeak.tsx': `
        'use client';
        export function run() {
          return require('zod');
        }
      `,
      'components/RequireResolveLeak.tsx': `
        'use client';
        export function locate() {
          return require.resolve('@/lib/rate-domain-core');
        }
      `,
      'components/ComputedRequireResolveLeak.tsx': `
        'use client';
        export function locateComputed() {
          return require['resolve']('lucide-react');
        }
      `,
      'components/OptionalRequireResolveLeak.tsx': `
        'use client';
        export function locateOpt() {
          return require?.resolve?.('zod');
        }
      `,
      'components/OptionalImportMetaResolveLeak.tsx': `
        'use client';
        export function locateMetaOpt() {
          return import.meta?.resolve('lucide-react');
        }
      `,
      'components/WrappedRequireLeak.tsx': `
        'use client';
        export function runWrapped() {
          return (0, require as unknown as (id: string) => unknown)('zod');
        }
      `,
      'components/NonNullRequireLeak.tsx': `
        'use client';
        export function runNonNull() {
          return require!('lucide-react');
        }
      `,
      'components/ImportEqualsLeak.tsx': `
        'use client';
        import domain = require('@/lib/rate-domain');
        export const F = domain;
      `,
      'components/DynamicImportLeak.tsx': `
        'use client';
        export async function load() {
          return import(\`@/lib/deal-radar\`);
        }
      `,
      'components/ImportMetaResolveLeak.tsx': `
        'use client';
        export function metaLocate() {
          return import.meta.resolve('zod/mini');
        }
      `,
      'components/NonStaticDynamicLeak.tsx': `
        'use client';
        export async function loadAny(target: string) {
          return import(target);
        }
      `,
      'lib/rate-domain.ts': `export const computeScore = () => 5;`,
      'lib/rate-domain/internal.ts': `export const internalFn = () => 1;`,
      'lib/rate-domain-core.ts': `export const formatPrice = () => '0';`,
      'lib/deal-radar.ts': `
        'use client';
        export const getDeal = () => null;
      `,
    });

    const expected: ReadonlyArray<{
      readonly entryRel: string;
      readonly chain: string;
      readonly kind: ViolationKind;
    }> = [
      {
        entryRel: 'components/DirectRateDomain.tsx',
        chain: 'components/DirectRateDomain.tsx -> @/lib/rate-domain',
        kind: 'import',
      },
      {
        entryRel: 'components/DirectRelativeCore.tsx',
        chain:
          'components/DirectRelativeCore.tsx -> ../lib/rate-domain-core (@/lib/rate-domain-core)',
        kind: 'import',
      },
      {
        entryRel: 'components/TransitiveDealRadar.tsx',
        chain:
          'components/TransitiveDealRadar.tsx -> components/helpers/index.ts -> components/shared/bridge.ts -> @/lib/deal-radar',
        kind: 'reexport',
      },
      {
        entryRel: 'components/BarrelSubpathMonolith.tsx',
        chain:
          'components/BarrelSubpathMonolith.tsx -> @/lib/rate-domain/internal (@/lib/rate-domain)',
        kind: 'import',
      },
      {
        entryRel: 'components/QueryStrippedLeak.tsx',
        chain: 'components/QueryStrippedLeak.tsx -> @/lib/rate-domain',
        kind: 'import',
      },
      {
        entryRel: 'components/HashStrippedPkgLeak.tsx',
        chain: 'components/HashStrippedPkgLeak.tsx -> zod#mini',
        kind: 'import',
      },
      {
        entryRel: 'components/ReexportNamespace.tsx',
        chain:
          'components/ReexportNamespace.tsx -> ../lib/deal-radar.ts (@/lib/deal-radar)',
        kind: 'reexport',
      },
      {
        entryRel: 'components/ReexportDefault.tsx',
        chain: 'components/ReexportDefault.tsx -> zod',
        kind: 'reexport',
      },
      {
        entryRel: 'components/ReexportMixed.tsx',
        chain: 'components/ReexportMixed.tsx -> zod/v4',
        kind: 'reexport',
      },
      {
        entryRel: 'components/MixedImport.tsx',
        chain: 'components/MixedImport.tsx -> lucide-react',
        kind: 'import',
      },
      {
        entryRel: 'components/MixedDefaultImport.tsx',
        chain: 'components/MixedDefaultImport.tsx -> lucide-react/dynamic',
        kind: 'import',
      },
      {
        entryRel: 'components/SideEffectImport.tsx',
        chain: 'components/SideEffectImport.tsx -> @/lib/rate-domain',
        kind: 'import',
      },
      {
        entryRel: 'components/RequireLeak.tsx',
        chain: 'components/RequireLeak.tsx -> zod',
        kind: 'require',
      },
      {
        entryRel: 'components/RequireResolveLeak.tsx',
        chain: 'components/RequireResolveLeak.tsx -> @/lib/rate-domain-core',
        kind: 'require-resolve',
      },
      {
        entryRel: 'components/ComputedRequireResolveLeak.tsx',
        chain: 'components/ComputedRequireResolveLeak.tsx -> lucide-react',
        kind: 'require-resolve',
      },
      {
        entryRel: 'components/OptionalRequireResolveLeak.tsx',
        chain: 'components/OptionalRequireResolveLeak.tsx -> zod',
        kind: 'require-resolve',
      },
      {
        entryRel: 'components/OptionalImportMetaResolveLeak.tsx',
        chain: 'components/OptionalImportMetaResolveLeak.tsx -> lucide-react',
        kind: 'import-meta-resolve',
      },
      {
        entryRel: 'components/WrappedRequireLeak.tsx',
        chain: 'components/WrappedRequireLeak.tsx -> zod',
        kind: 'require',
      },
      {
        entryRel: 'components/NonNullRequireLeak.tsx',
        chain: 'components/NonNullRequireLeak.tsx -> lucide-react',
        kind: 'require',
      },
      {
        entryRel: 'components/ImportEqualsLeak.tsx',
        chain: 'components/ImportEqualsLeak.tsx -> @/lib/rate-domain',
        kind: 'import-equals',
      },
      {
        entryRel: 'components/DynamicImportLeak.tsx',
        chain: 'components/DynamicImportLeak.tsx -> @/lib/deal-radar',
        kind: 'dynamic',
      },
      {
        entryRel: 'components/ImportMetaResolveLeak.tsx',
        chain: 'components/ImportMetaResolveLeak.tsx -> zod/mini',
        kind: 'import-meta-resolve',
      },
      {
        entryRel: 'components/NonStaticDynamicLeak.tsx',
        chain: 'components/NonStaticDynamicLeak.tsx -> import(<non-static>)',
        kind: 'non-static-dynamic',
      },
      {
        entryRel: 'lib/deal-radar.ts',
        chain: 'lib/deal-radar.ts -> @/lib/deal-radar',
        kind: 'use-client-entry',
      },
    ];

    const audit = auditClientMonolithIsolation(leakGraph);
    assert.equal(audit.clientEntries.length, expected.length);
    assert.equal(audit.violations.length, expected.length);

    const byEntry = new Map(audit.violations.map((v) => [v.entryRel, v]));
    for (const item of expected) {
      const actual = byEntry.get(item.entryRel);
      assert.ok(actual, `Missing expected violation for ${item.entryRel}`);
      assert.equal(actual.chain, item.chain);
      assert.equal(actual.kind, item.kind);
    }
  });

  it('produces zero false positives for type-only imports/re-exports, const-asserted dynamic imports, ambient module blocks, allowed client slices, server modules, comments, strings, and cycles', () => {
    const cleanGraph = createMemoryGraphSource({
      'components/CleanClient.tsx': `
        // Leading comment before directive prologue
        'use client';
        import type { CanonicalCategorySlug } from '@/lib/rate-domain';
        import type { ListingPrice } from '../lib/rate-domain-core';
        import type * as RadarTypes from '@/lib/deal-radar';
        import type { ZodType } from 'zod';
        import type { LucideIcon } from 'lucide-react';
        import { type Foo, type Bar } from '@/lib/rate-domain';
        import { type Baz } from 'zod/v4';
        import type DomainEq = require('@/lib/rate-domain');
        export type { CanonicalCategorySlug } from '@/lib/rate-domain';
        export type { default } from 'zod';
        export { type RadarSignal } from '@/lib/deal-radar';
        export type * from '@/lib/rate-domain-core';
        export type * as IconTypes from 'lucide-react';
        import { shellHelper } from '@/lib/rate-domain-shell';
        import { radarLabel } from '@/lib/deal-radar-client';
        import { cycleB } from './cycle-b';

        declare module 'rate-virtual-augmentation' {
          import { z } from 'zod';
          export const schema: typeof z;
        }

        export type DynamicTypeOnly = import('zod').ZodIssue;
        export const label = '@/lib/rate-domain zod lucide-react';
        // import { banned } from '@/lib/rate-domain';
        export const loadSafeChunk = () =>
          import('@/lib/rate-domain-shell' as const);
        export const useClean = (): [
          CanonicalCategorySlug | null,
          ListingPrice | null,
          RadarTypes.RadarSignal | null,
          ZodType | null,
          LucideIcon | null,
          Foo | null,
          Bar | null,
          Baz | null,
          typeof DomainEq | null,
          string,
          string,
          number,
        ] => [
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          shellHelper(),
          radarLabel(),
          cycleB(),
        ];
      `,
      'components/cycle-b.ts': `
        import { label } from './CleanClient';
        export const cycleB = () => label.length;
      `,
      'lib/rate-domain-shell.ts': `export const shellHelper = () => 'ok';`,
      'lib/deal-radar-client.ts': `export const radarLabel = () => 'ok';`,
      'server/ServerOnlyModule.ts': `
        import { computeScore } from '@/lib/rate-domain';
        import { z } from 'zod';
        import { Star } from 'lucide-react';
        // String literal mentioning 'use client' outside directive prologue
        export const note = 'use client';
        export const serverExport = [computeScore, z, Star];
      `,
      'server/FakeDirectiveAfterImport.ts': `
        import { computeScore } from '@/lib/rate-domain';
        'use client';
        export const afterImport = computeScore;
      `,
      'lib/rate-domain.ts': `export const computeScore = () => 5;`,
      'lib/rate-domain-core.ts': `export const formatPrice = () => '0';`,
      'lib/deal-radar.ts': `export const getDeal = () => null;`,
    });

    const audit = auditClientMonolithIsolation(cleanGraph);
    assert.deepEqual(audit.clientEntries, ['components/CleanClient.tsx']);
    assert.deepEqual(audit.violations, []);
  });
});
