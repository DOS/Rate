import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import MerchantShareAuditButton, {
  createRetryableMerchantAuditExportLoader,
  type MerchantShareAuditLabelsTuple,
} from '../MerchantShareAuditButton';
import * as merchantAuditExportModule from '../merchant-audit-export';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const testFilePath = fileURLToPath(import.meta.url);

const buttonPath = join(
  webSrcDir,
  'components/merchants/MerchantShareAuditButton.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/merchants/[id]/page.tsx');

interface CollectedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectRuntimeImports(source: string): CollectedImport[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: true,
    decorators: false,
    dynamicImport: true,
  });
  const found: CollectedImport[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    if (node.type === 'ImportDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
        const hasRuntime =
          specs.length === 0 ||
          specs.some((s) => isAstNode(s) && s.isTypeOnly !== true);
        if (hasRuntime) {
          found.push({ specifier, isDynamic: false });
        }
      }
      if (node.declaration) visit(node.declaration);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        found.push({ specifier, isDynamic: false });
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
          found.push({ specifier: expr.value, isDynamic });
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

describe('Lazy merchant audit export on /merchants/[id] (DOS/Rate#4856)', () => {
  const buttonSrc = readFileSync(buttonPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('enforces zero static runtime import of merchant-audit-export in MerchantShareAuditButton and merchants/[id]/page.tsx', () => {
    const buttonImports = collectRuntimeImports(buttonSrc);
    const buttonStatic = buttonImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);
    const buttonDynamic = buttonImports
      .filter((i) => i.isDynamic)
      .map((i) => i.specifier)
      .sort();

    assert.equal(
      buttonStatic.some((spec) => spec.includes('merchant-audit-export')),
      false,
      'MerchantShareAuditButton.tsx must not statically import or re-export runtime symbols from merchant-audit-export'
    );
    assert.equal(
      buttonStatic.some((spec) => spec.includes('merchant-audit-locale')),
      false,
      'MerchantShareAuditButton.tsx must not statically import merchant-audit-locale modules'
    );
    assert.deepEqual(
      buttonDynamic,
      [
        './merchant-audit-export',
        './merchant-audit-locale-en',
        './merchant-audit-locale-vi',
      ],
      'MerchantShareAuditButton.tsx must dynamically import merchant-audit-export and both locale modules on demand'
    );

    const pageImports = collectRuntimeImports(pageSrc);
    const pageStatic = pageImports
      .filter((i) => !i.isDynamic)
      .map((i) => i.specifier);
    assert.equal(
      pageStatic.some((spec) => spec.includes('merchant-audit-export')),
      false,
      'merchants/[id]/page.tsx must not statically import runtime symbols from merchant-audit-export'
    );

    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, src] of [
      ['MerchantShareAuditButton.tsx', buttonSrc],
      ['lazy-merchant-audit-export.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        forbiddenTenScaleRe.test(src),
        false,
        `${label} must not contain 10-point ratings`
      );
      assert.equal(
        forbiddenBrandRe.test(src),
        false,
        `${label} must not reference legacy developer brand name`
      );
    }

    assert.doesNotMatch(
      buttonSrc,
      /\bconsole\.(?:log|debug|info|warn|error)\b/,
      'MerchantShareAuditButton.tsx must not log to console'
    );
    assert.doesNotMatch(
      buttonSrc,
      /\blocalStorage\b|\bsessionStorage\b/,
      'MerchantShareAuditButton.tsx must not touch browser storage'
    );
  });

  it('caches resolved export module, deduplicates concurrent loads, clears failed promises on rejection, and guards stale races', async () => {
    let calls = 0;
    let shouldFail = true;
    let resolveSecond!: (mod: typeof merchantAuditExportModule) => void;

    const loader = createRetryableMerchantAuditExportLoader(() => {
      calls += 1;
      if (shouldFail) {
        return Promise.reject(
          new Error('ChunkLoadError: merchant-audit-export failed')
        );
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    assert.equal(loader.getCached(), null);

    // First attempt rejects -> clears in-flight promise so retry runs fresh.
    await assert.rejects(() => loader.load(), /ChunkLoadError/);
    assert.equal(calls, 1);
    assert.equal(loader.getCached(), null);

    // Second attempt deduplicates concurrent clicks and caches on resolve.
    shouldFail = false;
    const p1 = loader.load();
    const p2 = loader.load();
    assert.equal(
      p1,
      p2,
      'Concurrent export clicks must share a single in-flight chunk import'
    );
    assert.equal(calls, 2);

    resolveSecond(merchantAuditExportModule);
    assert.equal(await p1, merchantAuditExportModule);
    assert.equal(loader.getCached(), merchantAuditExportModule);

    // Cached module resolves without invoking importer again.
    assert.equal(await loader.load(), merchantAuditExportModule);
    assert.equal(calls, 2);

    // Explicit reset clears cache and forces a new import.
    loader.reset();
    assert.equal(loader.getCached(), null);
    const p3 = loader.load();
    assert.equal(calls, 3);
    resolveSecond(merchantAuditExportModule);
    assert.equal(await p3, merchantAuditExportModule);

    // Late rejection/resolution from a pre-reset promise must not clobber a fresh load.
    let rejectStale!: (err?: unknown) => void;
    let resolveFresh!: (mod: typeof merchantAuditExportModule) => void;
    let raceCalls = 0;
    const raceLoader = createRetryableMerchantAuditExportLoader(() => {
      raceCalls += 1;
      if (raceCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectStale = reject;
        });
      }
      return new Promise((resolve) => {
        resolveFresh = resolve;
      });
    });

    const stalePromise = raceLoader.load();
    raceLoader.reset();
    const freshPromise = raceLoader.load();

    rejectStale(new Error('StaleChunkFailure'));
    await assert.rejects(() => stalePromise, /StaleChunkFailure/);

    assert.equal(
      raceLoader.load(),
      freshPromise,
      'Stale pre-reset rejection must not clear active post-reset in-flight load'
    );

    resolveFresh(merchantAuditExportModule);
    assert.equal(await freshPromise, merchantAuditExportModule);
    assert.equal(raceLoader.getCached(), merchantAuditExportModule);
  });

  it('renders deterministic SSR markup without invoking merchant-audit-export eagerly', () => {
    const labels: MerchantShareAuditLabelsTuple = [
      'Copy Markdown audit',
      'Copy Markdown',
      'Copied Markdown',
      'Copy URL',
      'Copy link',
      'Copied link',
    ];
    const props = {
      merchantName: 'Alpha Mobile',
      platform: 'shopee',
      platformShopId: 'alpha-1',
      isOfficial: true,
      trustScore: 88,
      trustLevelLabel: 'High trust',
      dosafeRiskScore: 5,
      reviewSeedingRiskScore: 10,
      authenticReviews: 90,
      totalReviews: 100,
      flaggedReviews: 10,
      productCount: 42,
      locale: 'en',
      labels,
    } as const;

    const first = renderToString(
      React.createElement(MerchantShareAuditButton, props)
    );
    const second = renderToString(
      React.createElement(MerchantShareAuditButton, props)
    );
    assert.equal(
      first,
      second,
      'MerchantShareAuditButton SSR output must be deterministic'
    );

    const html = renderToStaticMarkup(
      React.createElement(MerchantShareAuditButton, props)
    );
    assert.match(html, /Copy Markdown/);
    assert.doesNotMatch(html, /data-testid="merchant-export-csv-btn"/);
    assert.doesNotMatch(html, /data-testid="merchant-export-json-btn"/);
    assert.match(html, /Copy link/);
  });
});
