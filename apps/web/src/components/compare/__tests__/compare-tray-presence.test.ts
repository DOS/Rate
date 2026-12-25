import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import {
  COMPARE_TRAY_EVENT_NAME,
  COMPARE_TRAY_STORAGE_KEY,
  MAX_COMPARE_TRAY_JSON_DEPTH,
  MAX_COMPARE_TRAY_STORAGE_BYTES,
  hasCompareTrayItems,
  parseCompareTrayHasItems,
  subscribeCompareTrayPresence,
} from '../compare-tray-presence';

const here = dirname(fileURLToPath(import.meta.url));
const compareDir = join(here, '..');
const skipLinkPath = join(compareDir, 'CompareTraySkipLink.tsx');
const presencePath = join(compareDir, 'compare-tray-presence.ts');
const compareTrayPath = join(compareDir, 'compare-tray.ts');
const selfPath = fileURLToPath(import.meta.url);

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

function withMockWindow(
  seed: Record<string, string>,
  fn: (ctx: {
    store: Map<string, string>;
    activeListeners: Map<string, Set<EventListener>>;
    dispatch: (event: Event) => void;
    getItemCalls: () => number;
  }) => void
): void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const store = new Map<string, string>(Object.entries(seed));
  const activeListeners = new Map<string, Set<EventListener>>();
  let getItemCount = 0;

  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        getItemCount += 1;
        return store.has(key) ? (store.get(key) ?? null) : null;
      },
      setItem(key: string, value: string) {
        store.set(key, String(value));
      },
      removeItem(key: string) {
        store.delete(key);
      },
    },
    addEventListener(type: string, listener: EventListener) {
      let set = activeListeners.get(type);
      if (!set) {
        set = new Set();
        activeListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      activeListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      const listeners = Array.from(activeListeners.get(event.type) ?? []);
      for (const listener of listeners) {
        listener(event);
      }
      return true;
    },
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  try {
    fn({
      store,
      activeListeners,
      dispatch: (event) => mockWindow.dispatchEvent(event),
      getItemCalls: () => getItemCount,
    });
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
}

describe('compare-tray-presence & CompareTraySkipLink decoupling (DOS/Rate#4869)', () => {
  const skipLinkSrc = readFileSync(skipLinkPath, 'utf8');
  const presenceSrc = readFileSync(presencePath, 'utf8');
  const compareTraySrc = readFileSync(compareTrayPath, 'utf8');
  const selfSrc = readFileSync(selfPath, 'utf8');

  it('enforces zero domain imports on CompareTraySkipLink.tsx and compare-tray-presence.ts and keeps constants synchronized', () => {
    const presenceImports = collectRuntimeImports(presenceSrc);
    assert.deepEqual(
      presenceImports.map((entry) => entry.specifier),
      ['@/lib/client-guards'],
      'compare-tray-presence.ts must import only dependency-free @/lib/client-guards'
    );

    const skipLinkImports = collectRuntimeImports(skipLinkSrc);
    const skipLinkSpecifiers = skipLinkImports.map((entry) => entry.specifier);
    assert.deepEqual(
      skipLinkSpecifiers.sort(),
      ['./compare-tray-presence', 'react'],
      'CompareTraySkipLink.tsx must import only react and ./compare-tray-presence'
    );

    const forbiddenModules = [
      'rate-domain-shell',
      'locale-format',
      'merchant-pricing-risk',
      './compare-tray',
    ];
    for (const [label, imports] of [
      ['CompareTraySkipLink.tsx', skipLinkImports],
      ['compare-tray-presence.ts', presenceImports],
    ] as const) {
      for (const imp of imports) {
        for (const forbidden of forbiddenModules) {
          assert.equal(
            imp.specifier === forbidden ||
              imp.specifier.endsWith(`/${forbidden}`),
            false,
            `${label} must never import ${forbidden} (got ${imp.specifier})`
          );
        }
      }
    }

    // compare-tray.ts must share the exact storage key and event name constants.
    assert.equal(COMPARE_TRAY_STORAGE_KEY, 'rate_compare_tray_v1');
    assert.equal(COMPARE_TRAY_EVENT_NAME, 'rate:compare-tray-change');
    const compareTrayImports = collectRuntimeImports(compareTraySrc).map(
      (i) => i.specifier
    );
    assert.ok(
      compareTrayImports.includes('./compare-tray-presence'),
      'compare-tray.ts must import shared constants from ./compare-tray-presence'
    );
    assert.match(compareTraySrc, /COMPARE_TRAY_STORAGE_KEY/);
    assert.match(compareTraySrc, /COMPARE_TRAY_EVENT_NAME/);

    // Hygiene checks: zero em/en-dashes, zero 10-point ratings, zero legacy brand.
    const forbiddenBrandRe = new RegExp(`\\bDOS ${'Labs'}\\b`, 'i');
    const forbiddenTenScaleRe = new RegExp(
      `\\d/10(?:\\.0)?\\b|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, src] of [
      ['CompareTraySkipLink.tsx', skipLinkSrc],
      ['compare-tray-presence.ts', presenceSrc],
      ['compare-tray-presence.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must not contain em-dashes, en-dashes, or HTML dash entities`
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
  });

  it('handles parseCompareTrayHasItems edge cases fail-closed', () => {
    assert.equal(parseCompareTrayHasItems(null), false);
    assert.equal(parseCompareTrayHasItems(undefined), false);
    assert.equal(parseCompareTrayHasItems(''), false);
    assert.equal(parseCompareTrayHasItems('[]'), false);
    assert.equal(parseCompareTrayHasItems('{}'), false);
    assert.equal(parseCompareTrayHasItems('"iphone"'), false);
    assert.equal(parseCompareTrayHasItems('123'), false);
    assert.equal(parseCompareTrayHasItems('{broken'), false);

    // Missing required slug or name fields
    assert.equal(parseCompareTrayHasItems(JSON.stringify([{}])), false);
    assert.equal(
      parseCompareTrayHasItems(JSON.stringify([{ slug: 'iphone-16' }])),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(JSON.stringify([{ name: 'iPhone 16' }])),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: '   ', name: 'iPhone 16' }])
      ),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: 'iphone-16', name: '   \u0000\t ' }])
      ),
      false
    );

    // Reserved prototype-pollution keys and lone surrogates
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: '__proto__', name: 'Evil' }])
      ),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: 'constructor', name: 'Evil' }])
      ),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: '\uD800', name: 'Lonely' }])
      ),
      false
    );
    assert.equal(
      parseCompareTrayHasItems(
        '[{"__proto__":{"polluted":true},"slug":"prototype","name":"Bad"}]'
      ),
      false
    );

    // Deeply nested JSON (> MAX_COMPARE_TRAY_JSON_DEPTH) and oversized payload
    const tooDeep =
      '['.repeat(MAX_COMPARE_TRAY_JSON_DEPTH + 2) +
      ']'.repeat(MAX_COMPARE_TRAY_JSON_DEPTH + 2);
    assert.equal(parseCompareTrayHasItems(tooDeep), false);
    const oversized = JSON.stringify([
      { slug: 'a', name: 'x'.repeat(MAX_COMPARE_TRAY_STORAGE_BYTES) },
    ]);
    assert.equal(parseCompareTrayHasItems(oversized), false);

    // Valid item after malformed entries
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([
          null,
          42,
          { slug: '__proto__', name: 'skip' },
          { slug: 'iphone-16-pro', name: 'iPhone 16 Pro' },
        ])
      ),
      true
    );

    // Valid UTF-16 surrogate pair emoji inside name
    assert.equal(
      parseCompareTrayHasItems(
        JSON.stringify([{ slug: 'pixel-9', name: 'Pixel 9 \uD83D\uDCF1' }])
      ),
      true
    );
  });

  it('reads storage safely, caches snapshots, and subscribes/unsubscribes cleanly on custom and storage events', () => {
    // SSR / no window returns false and no-op unsubscribe
    assert.equal(hasCompareTrayItems(), false);
    const ssrUnsub = subscribeCompareTrayPresence(() => {});
    ssrUnsub();

    // Custom storage injection including throwing storage
    assert.equal(
      hasCompareTrayItems({
        getItem: () => JSON.stringify([{ slug: 's25', name: 'Galaxy S25' }]),
      }),
      true
    );
    assert.equal(
      hasCompareTrayItems({
        getItem: () => {
          throw new Error('SecurityError');
        },
      }),
      false
    );
    assert.equal(hasCompareTrayItems(null), false);

    withMockWindow({}, ({ store, activeListeners, dispatch }) => {
      assert.equal(hasCompareTrayItems(), false);

      let notifications = 0;
      const unsubThrowing = subscribeCompareTrayPresence(() => {
        throw new Error('subscriber failure must be isolated');
      });
      const unsub = subscribeCompareTrayPresence(() => {
        notifications += 1;
      });

      assert.equal(
        activeListeners.get(COMPARE_TRAY_EVENT_NAME)?.size ?? 0,
        1,
        'must attach a single shared custom event listener'
      );
      assert.equal(
        activeListeners.get('storage')?.size ?? 0,
        1,
        'must attach a single shared storage event listener'
      );

      // Update localStorage and emit tray custom event
      store.set(
        COMPARE_TRAY_STORAGE_KEY,
        JSON.stringify([{ slug: 'macbook-air', name: 'MacBook Air' }])
      );
      dispatch(new CustomEvent(COMPARE_TRAY_EVENT_NAME));
      assert.equal(notifications, 1);
      assert.equal(hasCompareTrayItems(), true);

      // Unrelated storage key must not notify
      const unrelatedEvent = new Event('storage') as Event & { key?: string };
      unrelatedEvent.key = 'unrelated_key';
      dispatch(unrelatedEvent);
      assert.equal(notifications, 1);

      // Matching storage key must invalidate cache and notify
      store.set(COMPARE_TRAY_STORAGE_KEY, '[]');
      const matchingEvent = new Event('storage') as Event & { key?: string };
      matchingEvent.key = COMPARE_TRAY_STORAGE_KEY;
      dispatch(matchingEvent);
      assert.equal(notifications, 2);
      assert.equal(hasCompareTrayItems(), false);

      // localStorage.clear() emits storage event with key === null -> must notify
      store.set(
        COMPARE_TRAY_STORAGE_KEY,
        JSON.stringify([{ slug: 'ipad-pro', name: 'iPad Pro' }])
      );
      const clearEvent = new Event('storage') as Event & {
        key?: string | null;
      };
      clearEvent.key = null;
      dispatch(clearEvent);
      assert.equal(notifications, 3);
      assert.equal(hasCompareTrayItems(), true);

      // Idempotent unsubscribe + listener cleanup when last subscriber detaches
      unsubThrowing();
      unsub();
      unsub();
      assert.equal(activeListeners.get(COMPARE_TRAY_EVENT_NAME)?.size ?? 0, 0);
      assert.equal(activeListeners.get('storage')?.size ?? 0, 0);
    });
  });
});
