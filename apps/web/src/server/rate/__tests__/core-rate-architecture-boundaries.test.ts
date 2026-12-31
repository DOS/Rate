import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Import-boundary and server-only checks: sections 57 (#189 client components), 58 (#185 server-only) and 91 (#756 client-safe domain) of the former core-rate-architecture.test.ts. New import-boundary or allowlist entries go here.
async function runBoundaries() {
  console.log(
    '🧪 Rate Core Architecture suite: import and server-only boundaries'
  );
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  // 45. Web Security Headers (C4), Per-Page SEO Canonicals & Sitemap Revalidation (C10), PostgREST Filter Sanitization (T10) & CSV Formula Guard (T11) (#163)
  const { escapeCsvCell } =
    require('../../../lib/csv-safe') as typeof import('../../../lib/csv-safe');

  const eslintSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/eslint.config.mjs'),
    'utf8'
  );

  // 57. Issue #189: Audit T12 (Complete Client Component boundary) & Audit Low (purge_completed_crawl_jobs RPC & updated_at triggers)
  const mig189Src = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261018120105_rate_audit_low_queue_purge_and_updated_at_triggers.sql'
    ),
    'utf8'
  );

  assert.ok(
    mig189Src.includes(
      'CREATE OR REPLACE FUNCTION rate.purge_completed_crawl_jobs('
    ) &&
      mig189Src.includes(
        'CREATE OR REPLACE FUNCTION rate.set_updated_at_timestamp()'
      ) &&
      mig189Src.includes("SET search_path = ''"),
    '20261018120105_rate_audit_low_queue_purge_and_updated_at_triggers.sql must define purge_completed_crawl_jobs and set_updated_at_timestamp (#189)'
  );

  const sidebarSrc189 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/components/list-sidebar-one.tsx'
    ),
    'utf8'
  );

  const merchDirSrc189 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantDirectoryExplorer.tsx'
    ),
    'utf8'
  );

  assert.ok(
    sidebarSrc189.includes("from '@/lib/rate-domain'") &&
      !sidebarSrc189.includes("from '@/lib/rate-api'") &&
      merchDirSrc189.includes("from '@/lib/rate-domain'") &&
      !merchDirSrc189.includes("from '@/server/rate'") &&
      // minimatch treats [locale] as a character class; the flat config escapes it.
      eslintSrc.includes('src/app/[[]locale]/components/**') &&
      eslintSrc.includes('@/server/rate'),
    'list-sidebar-one.tsx and MerchantDirectoryExplorer.tsx must import from @/lib/rate-domain and ESLint must ban @/lib/rate-api & @/server/rate in Client Component folders (#189)'
  );

  console.log(
    '  ✅ [57/58] Zero Server-Import Client Component Boundary (Audit T12) & Queue Purge + updated_at Triggers (Audit Low, #189) passed'
  );

  // 58. Server-only boundary enforcement & 16/16 CSV formula-injection guard (#185 - Audit T11, T12)
  const { buildSafeCsvContent } = await import('../../../lib/csv-safe');

  const { assertServerOnlyBoundary } = await import('../server-only');

  assert.equal(escapeCsvCell("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0");

  assert.equal(escapeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");

  assert.equal(
    escapeCsvCell('@HYPERLINK("http://evil")'),
    `"'@HYPERLINK(""http://evil"")"`
  );

  assert.equal(escapeCsvCell('-15.4%'), '-15.4%');

  assert.equal(escapeCsvCell(-250000), '-250000');

  const safeCsvDoc = buildSafeCsvContent(
    ['Model', 'FormulaPayload', 'Savings'],
    [['iPhone 16 Pro Max', '=1+1', '-12.5%']],
    '\n'
  );

  assert.ok(safeCsvDoc.startsWith('\uFEFFModel,FormulaPayload,Savings\n'));

  assert.ok(safeCsvDoc.includes("iPhone 16 Pro Max,'=1+1,-12.5%"));

  assert.doesNotThrow(() => assertServerOnlyBoundary());

  const fs58 = await import('node:fs');

  const path58 = await import('node:path');

  const webSrcRoot58 = path58.resolve(__dirname, '../../..');

  const serverRateModules58 = [
    'index.ts',
    'extension.ts',
    'deals.ts',
    'openapi.ts',
    'api-handler.ts',
    'cache-tags.ts',
    'product-points.ts',
    'combo-cart.ts',
    'mcp.ts',
  ];

  for (const modName of serverRateModules58) {
    const modSource = fs58.readFileSync(
      path58.join(webSrcRoot58, 'server', 'rate', modName),
      'utf8'
    );
    assert.ok(
      modSource.includes("import 'server-only';"),
      `Expected src/server/rate/${modName} to import 'server-only'`
    );
  }

  const csvComponents58: string[] = [];

  const clientServerRateLeaks58: string[] = [];

  function walkSrc58(dir: string) {
    for (const entry of fs58.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path58.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walkSrc58(fullPath);
      } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
        const content = fs58.readFileSync(fullPath, 'utf8');
        const rel = path58.relative(webSrcRoot58, fullPath).replace(/\\/g, '/');
        if (content.includes('text/csv')) {
          csvComponents58.push(rel);
          assert.ok(
            content.includes('@/lib/csv-safe'),
            `Expected CSV export component ${rel} to import @/lib/csv-safe`
          );
        }
        if (
          (content.includes("'use client'") ||
            content.includes('"use client"')) &&
          content.includes('@/server/rate')
        ) {
          clientServerRateLeaks58.push(rel);
        }
      }
    }
  }

  walkSrc58(webSrcRoot58);

  assert.ok(
    csvComponents58.length >= 5,
    `Expected at least 5 CSV export components using @/lib/csv-safe, found ${csvComponents58.length}`
  );

  assert.deepEqual(
    clientServerRateLeaks58,
    [],
    `Client components must not import @/server/rate directly: ${clientServerRateLeaks58.join(', ')}`
  );

  console.log(
    `  ✅ [58/58] Server-only boundary across 5 server/rate modules & ${csvComponents58.length}/5 CSV formula guards (#185, #5981, #5982, #6029) passed`
  );

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // =========================================================================
  // 91. Client-safe domain code stays free of rate-api and Supabase (#756)
  // =========================================================================
  {
    const libDir = path.join(repoRoot, 'apps/web/src/lib');
    const coreSrc = fs.readFileSync(
      path.join(libDir, 'rate-domain-core.ts'),
      'utf8'
    );
    // Values only from `@repo/shared-data/rules`, plain functions that pull
    // in neither zod nor Supabase (its header; DOS/Rate#1581).
    const valueImports = [
      ...coreSrc.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm),
    ]
      .map((m) => m[1])
      .filter(
        (specifier) =>
          specifier !== '@repo/shared-data/rules' &&
          // Pure helper kept apart so the compare tray can import it alone
          // (DOS/Rate#2830).
          specifier !== './listing-price-currency' &&
          // Pure zero-rules shell helpers kept apart so Home client chunks
          // never pull in @repo/shared-data/rules (DOS/Rate#3848).
          specifier !== './rate-domain-shell' &&
          // Pure review-scoring slice kept apart so JReviews client/SSR chunks
          // never pull merchant/URL-parsing helpers from rate-domain-core
          // (DOS/Rate#4027).
          specifier !== './review-scoring' &&
          // Pure dependency-free runtime guard helpers (DOS/Rate#4605).
          specifier !== './client-guards'
      );
    assert.deepEqual(
      valueImports,
      [],
      'rate-domain-core.ts must only use type imports, or values from @repo/shared-data/rules, ./listing-price-currency, ./rate-domain-shell, ./review-scoring, or ./client-guards (#756, #4027, #4605)'
    );
    const reviewScoringSrc = fs.readFileSync(
      path.join(libDir, 'review-scoring.ts'),
      'utf8'
    );
    const reviewScoringValueImports = [
      ...reviewScoringSrc.matchAll(
        /^(?:import|export)\s+(?!type\b)(?:[^;]*?from\s+)?['"]([^'"]+)['"]/gm
      ),
    ]
      .map((m) => m[1])
      .filter(
        (specifier) =>
          specifier !== '@repo/shared-data/rules' &&
          specifier !== './rate-domain-shell' &&
          specifier !== './rating-display' &&
          specifier !== './client-guards'
      );
    assert.deepEqual(
      reviewScoringValueImports,
      [],
      'review-scoring.ts must only import values from @repo/shared-data/rules, ./rate-domain-shell, ./rating-display, or ./client-guards (#4027, #4605)'
    );
    const reviewScoringDynamicAndRequireSpecifiers = [
      ...reviewScoringSrc.matchAll(
        /\b(?:import|require(?:\.resolve)?)\s*\(\s*['"]([^'"]+)['"]/g
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      reviewScoringDynamicAndRequireSpecifiers,
      [],
      'review-scoring.ts must not dynamically import() or require() modules (#4027)'
    );
    assert.ok(
      !/['"]node:/.test(reviewScoringSrc) &&
        !/(?:from\s+|import\s*\(?\s*|require(?:\.resolve)?\s*\(\s*)['"][^'"]*rate-(?:api|domain(?:-core)?)(?:\.[cm]?[jt]sx?)?['"]/.test(
          reviewScoringSrc
        ) &&
        !/(?:from\s+|import\s*\(?\s*|require(?:\.resolve)?\s*\(\s*)['"][^'"]*supabase[^'"]*['"]/i.test(
          reviewScoringSrc
        ),
      'review-scoring.ts must never import node:*, rate-api, rate-domain, rate-domain-core, or Supabase (#4027)'
    );
    for (const file of [
      'rate-domain.ts',
      'leaderboard-engine.ts',
      'discount-verdict-copy.ts',
    ]) {
      const src = fs.readFileSync(path.join(libDir, file), 'utf8');
      assert.ok(
        !/^(?:import|export)\s+\{[^}]*\}\s*from\s+'(?:\.\/|@\/lib\/)rate-api'/m.test(
          src
        ),
        `${file} must not take values from rate-api, which pulls Supabase into client bundles (#756)`
      );
    }
    const tokenSrc = fs.readFileSync(
      path.join(libDir, 'auth/access-token.ts'),
      'utf8'
    );
    assert.ok(
      !/^import[^;]*'@\/lib\/supabase\/browser'/m.test(tokenSrc) &&
        tokenSrc.includes("await import('@/lib/supabase/browser')"),
      'access-token.ts must load the browser Supabase client lazily (#756)'
    );
    const userMenuSrc = fs.readFileSync(
      path.join(
        repoRoot,
        'apps/web/src/app/[locale]/components/navbar/NavbarUserMenu.tsx'
      ),
      'utf8'
    );
    assert.ok(
      !/^import[^;]*'@\/lib\/supabase\/browser'/m.test(userMenuSrc) &&
        userMenuSrc.includes("await import('@/lib/supabase/browser')"),
      'NavbarUserMenu.tsx must load the browser Supabase client lazily (#756, #6987)'
    );
  }

  console.log(
    '  ✅ [91/91] Client-safe domain code stays free of rate-api and Supabase (#756) passed'
  );

  console.log(
    '🎉 Core Architecture suite passed: import and server-only boundaries'
  );
}

runBoundaries();
