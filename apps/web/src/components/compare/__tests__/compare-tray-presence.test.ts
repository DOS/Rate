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
  hasCompareTraySlug,
  parseCompareTrayHasItems,
  parseCompareTrayPresenceEntries,
  subscribeCompareTrayPresence,
} from '../compare-tray-presence';
import {
  normalizeCompareTrayItems,
  type CompareTrayItem,
} from '../compare-tray';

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
      presenceImports.map((entry) => entry.specifier).sort(),
      ['@/lib/client-guards', '@/lib/master-category-slug'],
      'compare-tray-presence.ts must import only zero-domain @/lib/client-guards and @/lib/master-category-slug'
    );

    const masterCategorySlugSrc = readFileSync(
      join(compareDir, '../../lib/master-category-slug.ts'),
      'utf8'
    );
    const masterCategoryImports = collectRuntimeImports(masterCategorySlugSrc);
    assert.deepEqual(
      masterCategoryImports.map((entry) => entry.specifier).sort(),
      ['./category-entity-slugs', './client-guards', './place-category-slugs'],
      'master-category-slug.ts must import only zero-domain leaf modules'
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
      'rate-domain-core',
      'rate-domain',
      'locale-format',
      'merchant-pricing-risk',
      './compare-tray',
    ];
    for (const [label, imports] of [
      ['CompareTraySkipLink.tsx', skipLinkImports],
      ['compare-tray-presence.ts', presenceImports],
      ['master-category-slug.ts', masterCategoryImports],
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

  it('aligns legacy uncategorized compare-tray category inference with normalizeTrayItem() (DOS/Rate#4922)', () => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly items: readonly Record<string, unknown>[];
      readonly expectedSlugs: readonly string[];
    }> = [
      {
        label:
          'legacy uncategorized iPad establishes tablets category and drops uncategorized smartphone',
        items: [
          { slug: 'apple-ipad-pro-m4', name: 'Apple iPad Pro M4 11-inch' },
          { slug: 'apple-iphone-16-pro', name: 'Apple iPhone 16 Pro' },
          {
            slug: 'samsung-galaxy-tab-s10-ultra',
            name: 'Samsung Galaxy Tab S10 Ultra',
            categorySlug: 'tablets',
          },
        ],
        expectedSlugs: ['apple-ipad-pro-m4', 'samsung-galaxy-tab-s10-ultra'],
      },
      {
        label:
          'legacy uncategorized laptop pairs with explicit categoryPath laptop and drops phone',
        items: [
          { slug: 'apple-macbook-air-m4', name: 'Apple MacBook Air M4 13' },
          {
            slug: 'galaxy-s25-ultra',
            name: 'Samsung Galaxy S25 Ultra',
            categorySlug: 'smartphones',
          },
          {
            slug: 'lenovo-thinkpad-x1-carbon',
            name: 'Lenovo ThinkPad X1 Carbon Gen 12',
            categoryPath: '/vi/laptops/lenovo-thinkpad-x1-carbon',
          },
        ],
        expectedSlugs: ['apple-macbook-air-m4', 'lenovo-thinkpad-x1-carbon'],
      },
      {
        label:
          'legacy uncategorized earbuds mix with explicit/inferred earbuds and honor 4-item cap',
        items: [
          { slug: 'apple-airpods-pro-2', name: 'Apple AirPods Pro 2 USB-C' },
          { slug: 'pixel-9-pro', name: 'Google Pixel 9 Pro' },
          { slug: 'samsung-galaxy-buds3-pro', name: 'Galaxy Buds3 Pro' },
          {
            slug: 'sony-wf-1000xm5',
            name: 'Sony WF-1000XM5',
            categorySlug: 'earbuds',
          },
          {
            slug: 'bose-qc-ultra-earbuds',
            name: 'Bose QuietComfort Ultra Earbuds',
            categorySlug: 'invalid-slug',
            categoryPath: '/en/earbuds?sort=score',
          },
          { slug: 'nothing-ear-2024', name: 'Nothing Ear 2024' },
        ],
        expectedSlugs: [
          'apple-airpods-pro-2',
          'samsung-galaxy-buds3-pro',
          'sony-wf-1000xm5',
          'bose-qc-ultra-earbuds',
        ],
      },
      {
        label:
          'explicit categorySlug overrides keyword inference identically to normalizeTrayItem()',
        items: [
          {
            slug: 'apple-ipad-pro-m4',
            name: 'Apple iPad Pro M4',
            categorySlug: 'smartphones',
          },
          { slug: 'apple-iphone-16', name: 'Apple iPhone 16' },
          { slug: 'xiaomi-pad-7', name: 'Xiaomi Pad 7' },
        ],
        expectedSlugs: ['apple-ipad-pro-m4', 'apple-iphone-16'],
      },
      {
        label:
          'non-tech legacy uncategorized entries (monitors, cameras, tvs, bank-savings, cafes)',
        items: [
          {
            slug: 'dell-ultrasharp-u2723qe',
            name: 'Dell UltraSharp U2723QE 4K Monitor',
          },
          { slug: 'sony-a7-iv', name: 'Sony Alpha A7 IV Mirrorless Camera' },
          { slug: 'lg-ultragear-27gr95qe', name: 'LG UltraGear 27GR95QE' },
        ],
        expectedSlugs: ['dell-ultrasharp-u2723qe', 'lg-ultragear-27gr95qe'],
      },
      {
        label:
          'corrupted categoryPath traversal falls back to keyword inference identically to normalizeTrayItem()',
        items: [
          {
            slug: 'vietcombank-savings-12m',
            name: 'Vietcombank Gui Tiet Kiem Online 12 thang',
            categoryPath: '/../../etc/passwd',
          },
          {
            slug: 'acb-savings-12m',
            name: 'ACB Term Deposit 12M',
            categorySlug: 'bank-savings',
          },
          { slug: 'iphone-16', name: 'iPhone 16' },
        ],
        expectedSlugs: ['vietcombank-savings-12m', 'acb-savings-12m'],
      },
    ];

    for (const scenario of scenarios) {
      const raw = JSON.stringify(scenario.items);
      const presenceEntries = parseCompareTrayPresenceEntries(raw);
      const normalizedFull = normalizeCompareTrayItems(
        scenario.items as unknown as CompareTrayItem[]
      );

      assert.deepEqual(
        presenceEntries.map((entry) => entry.slug),
        scenario.expectedSlugs,
        `${scenario.label}: unexpected presence slugs`
      );
      assert.deepEqual(
        presenceEntries.map((entry) => entry.slug),
        normalizedFull.map((entry) => entry.slug),
        `${scenario.label}: presence slugs must match normalizeCompareTrayItems()`
      );

      const mockStorage = {
        getItem: (key: string) =>
          key === COMPARE_TRAY_STORAGE_KEY ? raw : null,
      };
      for (const rawItem of scenario.items) {
        const slug = String(rawItem.slug ?? '');
        const expected = scenario.expectedSlugs.includes(slug);
        assert.equal(
          hasCompareTraySlug(slug, mockStorage),
          expected,
          `${scenario.label}: hasCompareTraySlug(${slug}) parity mismatch`
        );
      }
    }
  });
});
