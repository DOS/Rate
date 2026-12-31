import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { getPublicReviewerProfile } from '@/server/rate/reviewer-profiles';

const testDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(testDir, '..');
const srcDir = join(appDir, '..');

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
  '[locale]/compare/page.tsx',
  '[locale]/deals/page.tsx',
  '[locale]/leaderboard/page.tsx',
  '[locale]/merchants/page.tsx',
  '[locale]/watchlist/page.tsx',
]);

const CACHED_API_ROUTES = [
  'api/compare-selection/route.ts',
  'api/deals-rows/route.ts',
  'api/leaderboard-rows/route.ts',
  'api/v1/rate/leaderboard/route.ts',
  'api/v1/rate/versus/route.ts',
] as const;

/**
 * Next.js clamps a page's effective ISR revalidate interval to the smallest
 * `unstable_cache` TTL executed during its render. Guarding both page exports
 * and every participating data-cache reader across `server/rate/`, `lib/`, and
 * `app/` prevents silent TTL regression back to 180s or 300s (DOS/Rate#4610).
 */
const DATA_CACHE_MIN_TTLS: ReadonlyArray<{
  readonly file: string;
  readonly anchor: string;
  readonly minTtl: number;
}> = [
  // Detail, merchant & compare page readers (>= 1800s; rate-master-products >= 3600s for /contact-us & sitemap)
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-products'",
    minTtl: 3600,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-by-slug'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-expert-citations'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-siblings'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-place-detail'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-place-branch-siblings-v2'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-place-details-batch'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-offers-v3'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-reviews'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-published'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-category'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-reviews-page'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-review-star-counts-eligible-v2'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-review-summary'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-master-product-price-history-v2'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-compare-master-products'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-merchant-profile-base-v4'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/deals.ts',
    anchor: "'rate-cross-platform-deal-radar-v12'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/business-claim.ts',
    anchor: "'rate-merchant-business-claim'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/compare-selection.ts',
    anchor: "'rate-compare-bare-alias'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/item-page.ts',
    anchor: "'rate-item-unknown-v3'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/item-page.ts',
    anchor: "'rate-item-unknown-history-v2'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/item-route.ts',
    anchor: "'rate-catalog-slug'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/item-route.ts',
    anchor: "'rate-item-variants'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/item-route.ts',
    anchor: "'rate-item-by-slug'",
    minTtl: 1800,
  },
  {
    file: 'server/rate/product-points.ts',
    anchor: "'rate-master-product-points'",
    minTtl: 1800,
  },
  {
    file: 'app/[locale]/merchants/[id]/merchant-v5-data.ts',
    anchor: "'rate-merchant-linked-business'",
    minTtl: 1800,
  },
  {
    file: 'app/[locale]/merchants/[id]/merchant-v5-data.ts',
    anchor: "'rate-merchant-review-replies'",
    minTtl: 1800,
  },
  {
    file: 'lib/item-relations.ts',
    anchor: 'function withSafeItemRelationsCache',
    minTtl: 1800,
  },
  {
    file: 'lib/chain-branches.ts',
    anchor: 'function withSafeChainCache',
    minTtl: 1800,
  },
  {
    file: 'lib/bank-directory.ts',
    anchor: 'function withSafeBankCache',
    minTtl: 1800,
  },
  {
    file: 'lib/service-provider-directory.ts',
    anchor: 'function withSafeServiceProviderCache',
    minTtl: 1800,
  },
  // Primary hub readers (>= 600s)
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-home-expert-master-products'",
    minTtl: 600,
  },
  {
    file: 'server/rate/leaderboard-rows.ts',
    anchor: "'rate-leaderboard-category-view-counts'",
    minTtl: 600,
  },
  // Static/editorial & cross-tier readers (>= 3600s)
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-merchants-list-v2'",
    minTtl: 3600,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-platform-stats'",
    minTtl: 3600,
  },
  {
    file: 'server/rate/index.ts',
    anchor: "'rate-populated-category-slugs'",
    minTtl: 3600,
  },
  {
    file: 'server/rate/item-directory.ts',
    anchor: "'rate-item-links'",
    minTtl: 3600,
  },
  {
    file: 'server/rate/item-directory.ts',
    anchor: "'rate-item-count'",
    minTtl: 3600,
  },
];

const DATA_CACHE_CONST_MIN_TTLS: ReadonlyArray<{
  readonly file: string;
  readonly constName: string;
  readonly minTtl: number;
}> = [
  {
    file: 'server/rate/businesses.ts',
    constName: 'PUBLIC_BUSINESS_CACHE_REVALIDATE_SEC',
    minTtl: 1800,
  },
  {
    file: 'server/rate/mcp-insights.ts',
    constName: 'REVIEW_HIGHLIGHTS_REVALIDATE_SEC',
    minTtl: 1800,
  },
  {
    file: 'lib/product-origin-profile.ts',
    constName: 'PRODUCT_ORIGIN_CACHE_REVALIDATE_SEC',
    minTtl: 1800,
  },
];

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

function readRevalidateAfterAnchor(
  fileSrc: string,
  anchor: string,
  label: string
): number {
  const idx = fileSrc.indexOf(anchor);
  assert.notEqual(idx, -1, `${label}: anchor ${anchor} not found`);
  const windowSrc = fileSrc.slice(idx, idx + 700);
  const match = /\brevalidate\s*:\s*(\d+)\b/.exec(windowSrc);
  assert.ok(
    match,
    `${label}: numeric revalidate TTL not found after ${anchor}`
  );
  return Number.parseInt(match[1]!, 10);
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

  it('aligns data-cache TTLs across server/rate, lib, and app so unstable_cache does not clamp page ISR budgets', () => {
    const fileCache = new Map<string, string>();
    const readSrcFile = (file: string): string => {
      let src = fileCache.get(file);
      if (src === undefined) {
        src = readFileSync(join(srcDir, file), 'utf8');
        fileCache.set(file, src);
      }
      return src;
    };

    for (const rule of DATA_CACHE_MIN_TTLS) {
      const src = readSrcFile(rule.file);
      const ttl = readRevalidateAfterAnchor(
        src,
        rule.anchor,
        `${rule.file}:${rule.anchor}`
      );
      assert.ok(
        ttl >= rule.minTtl,
        `${rule.file} (${rule.anchor}): data-cache revalidate=${ttl}s would clamp page ISR below ${rule.minTtl}s`
      );
    }

    for (const rule of DATA_CACHE_CONST_MIN_TTLS) {
      const src = readSrcFile(rule.file);
      const constRe = new RegExp(
        `(?:export\\s+)?const\\s+${rule.constName}\\s*=\\s*(\\d+)\\s*;`
      );
      const match = constRe.exec(src);
      assert.ok(match, `${rule.file} must declare ${rule.constName}`);
      assert.ok(
        Number.parseInt(match[1]!, 10) >= rule.minTtl,
        `${rule.file}: ${rule.constName}=${match[1]} must be >= ${rule.minTtl}`
      );
    }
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

  it('rejects transient DB errors on reviewer and business detail pages instead of caching 404s for 30m', async () => {
    const transientErrorClient = {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: async () => ({
                data: null,
                error: {
                  code: '57014',
                  message: `statement timeout on ${table}`,
                },
              }),
            }),
          }),
        }),
      }),
    };

    await assert.rejects(
      () =>
        getPublicReviewerProfile('rtings', {
          client: transientErrorClient as never,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError,
      'getPublicReviewerProfile must throw RateDataUnavailableError on transient DB errors'
    );

    const missingSchemaThenTransientExpertClient = {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: async () =>
                table === 'reviewer_profiles'
                  ? {
                      data: null,
                      error: {
                        code: 'PGRST205',
                        message:
                          'Could not find the table rate.reviewer_profiles in the schema cache',
                      },
                    }
                  : {
                      data: null,
                      error: {
                        code: '57014',
                        message: 'statement timeout on expert_sources',
                      },
                    },
            }),
          }),
        }),
      }),
    };

    await assert.rejects(
      () =>
        getPublicReviewerProfile('rtings', {
          client: missingSchemaThenTransientExpertClient as never,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError,
      'getPublicReviewerProfile must throw RateDataUnavailableError when expert_sources fails transiently after PGRST205 fallback'
    );

    const pgrst002Client = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: async () => ({
                data: null,
                error: {
                  code: 'PGRST002',
                  status: 503,
                  message:
                    'Could not query the database for the schema cache. Retrying.',
                },
              }),
            }),
          }),
        }),
      }),
    };

    await assert.rejects(
      () =>
        getPublicReviewerProfile('rtings', {
          client: pgrst002Client as never,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError,
      'getPublicReviewerProfile must treat PGRST002 schema-cache outage as RateDataUnavailableError, not missing schema'
    );

    const citationsTimeoutClient = {
      from: (table: string) => {
        if (table === 'reviewer_profiles') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  limit: async () => ({
                    data: null,
                    error: { code: 'PGRST205', message: 'table missing' },
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'expert_sources') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  limit: async () => ({
                    data: [
                      {
                        id: 'src-rtings-1',
                        slug: 'rtings',
                        name: 'RTINGS.com',
                        domain: 'rtings.com',
                        source_kind: 'lab',
                        is_active: true,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: null,
                    error: {
                      code: '57014',
                      message: 'statement timeout on expert_citations',
                    },
                  }),
                }),
              }),
            }),
          }),
        };
      },
    };

    await assert.rejects(
      () =>
        getPublicReviewerProfile('rtings', {
          client: citationsTimeoutClient as never,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError,
      'getPublicReviewerProfile must throw RateDataUnavailableError when expert_citations times out after source lookup succeeds'
    );

    const missingBothEmptyClient = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: async () => ({
                data: [],
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const genuineMiss = await getPublicReviewerProfile('does-not-exist', {
      client: missingBothEmptyClient as never,
    });
    assert.equal(
      genuineMiss,
      null,
      'getPublicReviewerProfile must still return null for genuine non-existent slugs'
    );

    const businessPageSrc = readFileSync(
      join(appDir, '[locale]/businesses/[slug]/page.tsx'),
      'utf8'
    );
    assert.match(
      businessPageSrc,
      /\bgetPublicBusinessDetailResult\s*\(/,
      'businesses/[slug]/page.tsx must use getPublicBusinessDetailResult'
    );
    assert.doesNotMatch(
      businessPageSrc,
      /\bgetPublicBusinessDetail\s*\(/,
      'businesses/[slug]/page.tsx must not use lossy getPublicBusinessDetail wrapper'
    );
    assert.equal(
      (businessPageSrc.match(/detailResult\.status\s*===\s*'degraded'/g) ?? [])
        .length,
      2,
      'businesses/[slug]/page.tsx must throw RateDataUnavailableError on degraded status in both generateMetadata and BusinessProfilePage'
    );
    assert.match(
      businessPageSrc,
      /\bgetPublicBusinessOrganizationRatingResult\s*\(/,
      'businesses/[slug]/page.tsx must use getPublicBusinessOrganizationRatingResult'
    );
    assert.match(
      businessPageSrc,
      /orgRatingResult\.degraded/,
      'businesses/[slug]/page.tsx must check orgRatingResult.degraded'
    );
    assert.equal(
      (businessPageSrc.match(/throw new RateDataUnavailableError\(/g) ?? [])
        .length,
      3,
      'businesses/[slug]/page.tsx must throw RateDataUnavailableError in metadata, page detail, and org rating degraded paths'
    );

    const merchantV5Src = readFileSync(
      join(appDir, '[locale]/merchants/[id]/merchant-v5-data.ts'),
      'utf8'
    );
    const linkedBizIdx = merchantV5Src.indexOf(
      "'rate-merchant-linked-business'"
    );
    assert.notEqual(linkedBizIdx, -1);
    assert.match(
      merchantV5Src.slice(linkedBizIdx, linkedBizIdx + 300),
      /RATE_CACHE_TAGS\.BUSINESSES/,
      'rate-merchant-linked-business must include RATE_CACHE_TAGS.BUSINESSES so business moderation invalidates merchant badges immediately'
    );
  });
});
