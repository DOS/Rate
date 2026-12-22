import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(testDir, '..');

const REVALIDATE_RE = /export\s+const\s+revalidate\s*=\s*(\d+)\s*;/;
const DYNAMIC_DETAIL_SEGMENT_RE = /\/\[(?:slug|id|versus)\]\//;

const STATIC_EDITORIAL_PAGES = new Set([
  '[locale]/about-us/page.tsx',
  '[locale]/contact-us/page.tsx',
  '[locale]/methodology/page.tsx',
  '[locale]/developers/page.tsx',
  '[locale]/mcp/page.tsx',
]);

const PRIMARY_HUB_PAGES = new Set([
  '[locale]/page.tsx',
  '[locale]/leaderboard/page.tsx',
  '[locale]/merchants/page.tsx',
  '[locale]/watchlist/page.tsx',
]);

const CACHED_API_ROUTES = [
  'api/leaderboard-rows/route.ts',
  'api/v1/rate/leaderboard/route.ts',
  'api/v1/rate/versus/route.ts',
] as const;

function collectAppFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectAppFiles(fullPath, acc);
    } else if (entry.name === 'page.tsx' || entry.name === 'route.ts') {
      acc.push(fullPath);
    }
  }
  return acc;
}

function toPosixRelative(filePath: string): string {
  return relative(appDir, filePath).split('\\').join('/');
}

describe('Vercel ISR revalidate & CDN budget guard (DOS/Rate#4610)', () => {
  const files = collectAppFiles(appDir);

  it('enforces minimum ISR TTLs across all page routes', () => {
    let pageCount = 0;
    let dynamicDetailCount = 0;
    let staticEditorialCount = 0;
    let primaryHubCount = 0;

    for (const filePath of files) {
      if (!filePath.endsWith('/page.tsx') && !filePath.endsWith('\\page.tsx')) {
        continue;
      }
      const rel = toPosixRelative(filePath);
      const src = readFileSync(filePath, 'utf8');
      const match = REVALIDATE_RE.exec(src);
      if (!match) continue;

      const ttl = Number.parseInt(match[1]!, 10);
      pageCount += 1;

      assert.ok(
        ttl >= 300,
        `${rel}: ISR revalidate=${ttl} is below the 300s minimum floor`
      );

      if (DYNAMIC_DETAIL_SEGMENT_RE.test(rel)) {
        dynamicDetailCount += 1;
        assert.ok(
          ttl >= 1800,
          `${rel}: high-cardinality dynamic detail route revalidate=${ttl} must be >= 1800s`
        );
      }

      if (STATIC_EDITORIAL_PAGES.has(rel)) {
        staticEditorialCount += 1;
        assert.ok(
          ttl >= 3600,
          `${rel}: static/editorial route revalidate=${ttl} must be >= 3600s`
        );
      }

      if (PRIMARY_HUB_PAGES.has(rel)) {
        primaryHubCount += 1;
        assert.ok(
          ttl >= 600,
          `${rel}: primary hub route revalidate=${ttl} must be >= 600s`
        );
      }
    }

    assert.ok(
      pageCount >= 50,
      `Expected >= 50 ISR page routes, found ${pageCount}`
    );
    assert.ok(
      dynamicDetailCount >= 40,
      `Expected >= 40 dynamic detail routes, found ${dynamicDetailCount}`
    );
    assert.equal(
      staticEditorialCount,
      STATIC_EDITORIAL_PAGES.size,
      'Every static/editorial page must declare an ISR revalidate export'
    );
    assert.equal(
      primaryHubCount,
      PRIMARY_HUB_PAGES.size,
      'Every primary hub page must declare an ISR revalidate export'
    );
  });

  it('enforces minimum ISR TTL and CDN s-maxage on cached read-only API routes', () => {
    let cachedApiCount = 0;

    for (const filePath of files) {
      if (!filePath.endsWith('/route.ts') && !filePath.endsWith('\\route.ts')) {
        continue;
      }
      const rel = toPosixRelative(filePath);
      const src = readFileSync(filePath, 'utf8');
      const match = REVALIDATE_RE.exec(src);
      if (!match) continue;

      const ttl = Number.parseInt(match[1]!, 10);
      cachedApiCount += 1;

      assert.ok(
        ttl >= 300,
        `${rel}: cached API route revalidate=${ttl} must be >= 300s`
      );
    }

    assert.ok(
      cachedApiCount >= CACHED_API_ROUTES.length,
      `Expected >= ${CACHED_API_ROUTES.length} cached API routes, found ${cachedApiCount}`
    );

    for (const rel of CACHED_API_ROUTES) {
      const src = readFileSync(join(appDir, rel), 'utf8');
      assert.match(
        src,
        /public,\s*s-maxage=300,\s*stale-while-revalidate=600/,
        `${rel}: must emit Cache-Control: public, s-maxage=300, stale-while-revalidate=600`
      );
    }
  });
});
