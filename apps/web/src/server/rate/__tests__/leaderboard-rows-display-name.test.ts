import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../../..');

const SSR_DISPLAY_NAME_FILES = [
  'server/rate/leaderboard-rows.ts',
  'app/[locale]/leaderboard/page.tsx',
  'app/[locale]/compare/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'app/[locale]/deals/page.tsx',
  'app/[locale]/watchlist/page.tsx',
] as const;

const COMPARE_METADATA_FILES = new Set<string>([
  'app/[locale]/compare/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
]);

const FORMAT_DISPLAY_TITLE_CALL_SITE_FILES = [
  'app/[locale]/compare/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'components/watchlist/WatchlistComboOptimizer.tsx',
  'components/watchlist/WatchlistWorkspace.tsx',
  'app/[locale]/page.tsx',
  'app/[locale]/smartphones/page.tsx',
  'app/[locale]/smartphones/[slug]/page.tsx',
  'app/api/v1/rate/og/route.ts',
  'app/api/v1/rate/versus/route.ts',
  'app/api/v1/rate/leaderboard/route.ts',
  'app/api/v1/rate/watchlist/route.ts',
  'app/api/v1/rate/merchants/[id]/route.ts',
  'server/rate/combo-cart.ts',
] as const;

function skipCommentOrString(source: string, index: number): number | null {
  const ch = source[index];
  if (ch === "'" || ch === '"' || ch === '`') {
    for (let i = index + 1; i < source.length; i += 1) {
      if (source[i] === '\\') {
        i += 1;
        continue;
      }
      if (source[i] === ch) return i;
    }
    return source.length - 1;
  }
  if (ch === '/' && source[index + 1] === '/') {
    const nl = source.indexOf('\n', index + 2);
    return nl === -1 ? source.length - 1 : nl;
  }
  if (ch === '/' && source[index + 1] === '*') {
    const close = source.indexOf('*/', index + 2);
    return close === -1 ? source.length - 1 : close + 1;
  }
  return null;
}

function extractCallExpressions(source: string, fnName: string): string[] {
  const calls: string[] = [];
  const token = `${fnName}(`;

  for (let i = 0; i < source.length; i += 1) {
    const skippedTo = skipCommentOrString(source, i);
    if (skippedTo !== null) {
      i = skippedTo;
      continue;
    }

    if (
      !source.startsWith(token, i) ||
      (i > 0 && /[A-Za-z0-9_$]/.test(source[i - 1] ?? ''))
    ) {
      continue;
    }

    const lineStart = source.lastIndexOf('\n', i) + 1;
    const prefix = source.slice(lineStart, i);
    if (
      prefix.includes('import ') ||
      prefix.includes('export function ') ||
      prefix.includes('function ')
    ) {
      i += token.length - 1;
      continue;
    }

    let depth = 0;
    let end = i + token.length - 1;
    for (let j = end; j < source.length; j += 1) {
      const innerSkip = skipCommentOrString(source, j);
      if (innerSkip !== null) {
        j = innerSkip;
        continue;
      }
      const ch = source[j];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    calls.push(source.slice(i, end + 1));
    i = end;
  }

  return calls;
}

async function main() {
  const { buildLeaderboardCategoryPayload } =
    await import('../leaderboard-rows');

  const tvRowMissingMetadataSlug = {
    id: '11111111-1111-4111-8111-000000000001',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    model_key: 'samsung:qa65qn70h:standard',
    variant_name: null,
    category_id: null,
    images: ['https://cdn.example.com/tv.jpg'],
    thumbnail: 'https://cdn.example.com/tv.jpg',
    min_price: 25_000_000,
    max_price: 28_000_000,
    merchant_count: 3,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    review_count: 12,
    storage_gb: null,
    screen_size_inch: 65,
    key_specs: {},
    metadata: {},
    specifications: {
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
  } as unknown as MasterProduct;

  const acRowMissingMetadataSlug = {
    id: '11111111-1111-4111-8111-000000000002',
    slug: 'daikin-ftky35wavmv',
    name: 'Daikin FTKY35WAVMV',
    brand: 'Daikin',
    model: 'FTKY35WAVMV',
    model_key: 'daikin:ftky35wavmv:standard',
    variant_name: null,
    category_id: null,
    images: ['https://cdn.example.com/ac.jpg'],
    thumbnail: 'https://cdn.example.com/ac.jpg',
    min_price: 14_500_000,
    max_price: 15_900_000,
    merchant_count: 4,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    review_count: 19,
    storage_gb: null,
    key_specs: {},
    metadata: {},
    specifications: {
      custom_fields: {
        inverter: true,
        cooling_ways: '2-way',
        hp_rating: 1.5,
      },
    },
  } as unknown as MasterProduct;

  const expectedTvTitles = {
    vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
    en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
    cs: 'Televize Samsung Neo QLED 4K 65" QA65QN70H',
  } as const;

  const expectedAcTitles = {
    vi: 'Điều hòa Daikin Inverter 2 chiều 1.5 HP FTKY35WAVMV',
    en: 'Daikin Inverter 2-way 1.5 HP Air Conditioner FTKY35WAVMV',
    cs: 'Klimatizace Daikin Inverter dvoucestná 1,5 HP FTKY35WAVMV',
  } as const;

  const countsByMaster = {
    [tvRowMissingMetadataSlug.id]: 2,
    [acRowMissingMetadataSlug.id]: 1,
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const tvPayload = buildLeaderboardCategoryPayload(
      'tvs',
      [tvRowMissingMetadataSlug],
      locale,
      countsByMaster
    );
    assert.equal(tvPayload.category, 'tvs');
    assert.equal(tvPayload.rows.length, 1);
    assert.notEqual(tvPayload.rows[0]?.name, tvRowMissingMetadataSlug.name);
    assert.equal(tvPayload.rows[0]?.name, expectedTvTitles[locale]);
    assert.equal(
      tvPayload.filteredReviewCounts[tvRowMissingMetadataSlug.id],
      2
    );

    const acPayload = buildLeaderboardCategoryPayload(
      'air-conditioners',
      [acRowMissingMetadataSlug],
      locale,
      countsByMaster
    );
    assert.equal(acPayload.category, 'air-conditioners');
    assert.equal(acPayload.rows.length, 1);
    assert.notEqual(acPayload.rows[0]?.name, acRowMissingMetadataSlug.name);
    assert.equal(acPayload.rows[0]?.name, expectedAcTitles[locale]);
    assert.equal(
      acPayload.filteredReviewCounts[acRowMissingMetadataSlug.id],
      1
    );
  }

  for (const relPath of SSR_DISPLAY_NAME_FILES) {
    const fullPath = path.join(webSrcDir, relPath);
    const source = readFileSync(fullPath, 'utf8');

    assert.equal(
      /[\u2013\u2014]/.test(source),
      false,
      `${relPath} must not contain em-dashes or en-dashes`
    );

    const calls = extractCallExpressions(source, 'withFormattedDisplayName');
    assert.ok(
      calls.length > 0,
      `${relPath} must have at least one withFormattedDisplayName( call`
    );

    for (const call of calls) {
      assert.match(
        call,
        /\{[\s\S]*\bcategorySlug\b\s*:/,
        `${relPath} call must pass { categorySlug: ... }: ${call}`
      );
    }

    if (COMPARE_METADATA_FILES.has(relPath)) {
      const formatCalls = extractCallExpressions(
        source,
        'formatProductDisplayTitle'
      );
      assert.ok(
        formatCalls.length > 0,
        `${relPath} must have at least one formatProductDisplayTitle( call in generateMetadata`
      );
      for (const call of formatCalls) {
        assert.match(
          call,
          /\{[\s\S]*\bcategorySlug\b\s*:/,
          `${relPath} formatProductDisplayTitle call must pass { categorySlug: ... }: ${call}`
        );
      }
    }
  }

  for (const relPath of FORMAT_DISPLAY_TITLE_CALL_SITE_FILES) {
    const fullPath = path.join(webSrcDir, relPath);
    const source = readFileSync(fullPath, 'utf8');
    const formatCalls = extractCallExpressions(
      source,
      'formatProductDisplayTitle'
    );
    assert.ok(
      formatCalls.length > 0,
      `${relPath} must have at least one formatProductDisplayTitle( call`
    );
    for (const call of formatCalls) {
      assert.match(
        call,
        /\{[\s\S]*\bcategorySlug\b(?:\s*:|\s*[,}])/,
        `${relPath} formatProductDisplayTitle call must pass { categorySlug }: ${call}`
      );
    }
  }

  console.warn(
    'Passed leaderboard-rows-display-name and SSR categorySlug source-contract tests (#2491, #2496)'
  );
}

main();
