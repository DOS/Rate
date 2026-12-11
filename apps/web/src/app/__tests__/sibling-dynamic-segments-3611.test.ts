/**
 * DOS/Rate#3611: Next.js refuses to start ("You cannot use different slug names for the same
 * dynamic path") when two sibling folders of the app router are `[id]` and `[masterId]`. That
 * took every PR's E2E down once. Route groups `(x)` and slots `@x` add no URL segment, so their
 * children sit beside the parent's own.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);

/** Plain dynamic folder "[name]" (not "[...rest]" or "[[...rest]]"): the name, else null. */
export function dynamicName(folder: string): string | null {
  const m = /^\[(?!\.\.\.)([^\][]+)\]$/.exec(folder);
  return m ? m[1]! : null;
}

/** Every URL position with more than one name for its dynamic child, as readable lines. */
export function conflictingSiblings(root: string): string[] {
  const names = new Map<string, Map<string, string>>();
  const walk = (dir: string, urlKey: string, positionKey: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // A private folder "_x" and everything under it takes no part in routing.
      if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
      const full = path.join(dir, entry.name);
      if (/^\(.*\)$/.test(entry.name) || entry.name.startsWith('@')) {
        // A group or a slot: its children belong to this URL position.
        walk(full, urlKey, positionKey);
        continue;
      }
      const dyn = dynamicName(entry.name);
      if (dyn !== null) {
        const byName = names.get(positionKey) ?? new Map<string, string>();
        byName.set(dyn, path.relative(root, full));
        names.set(positionKey, byName);
        // Below a dynamic folder the name no longer matters for the position.
        walk(full, `${urlKey}/[]`, `${positionKey}/[]`);
      } else {
        walk(full, `${urlKey}/${entry.name}`, `${positionKey}/${entry.name}`);
      }
    }
  };
  walk(root, '', '');
  const out: string[] = [];
  for (const [position, byName] of names) {
    if (byName.size > 1) {
      out.push(
        `${position || '/'}: ${[...byName.values()].sort().join(' vs ')}`
      );
    }
  }
  return out.sort();
}

test('no two sibling dynamic folders of the app router have different names', () => {
  assert.deepEqual(conflictingSiblings(appRoot), []);
});

test('the guard sees sibling names that differ, also across route groups', () => {
  // Built on the fly from a throwaway tree of the same shape as the #3611 clash.
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'segments-3611-'));
  try {
    for (const dir of [
      'api/places/[id]/photos',
      'api/places/[masterId]/google-photos',
      '(shop)/items/[slug]',
      'items/[id]',
      'ok/[x]/a',
      'ok/[x]/[y]',
      'rest/[...all]',
      'rest/[id]',
      'products/[product.id]',
      'products/[id]',
      '_fixtures/[id]',
      '_fixtures/[slug]',
    ]) {
      fs.mkdirSync(path.join(tmp, dir), { recursive: true });
    }
    assert.deepEqual(conflictingSiblings(tmp), [
      '/api/places: api/places/[id] vs api/places/[masterId]',
      '/items: (shop)/items/[slug] vs items/[id]',
      '/products: products/[id] vs products/[product.id]',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
