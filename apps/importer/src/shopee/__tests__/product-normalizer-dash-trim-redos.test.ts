import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ProductNormalizer,
  slugify,
  trimOuterDashes,
  trimTrailingDashes,
} from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

const normalizer = new ProductNormalizer();

function makeBaseProduct(overrides: Partial<ShopeeProduct> & { title: string }): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'test-2652',
    shopId: 'shop-2652',
    url: 'https://shopee.vn/product/1/2',
    brand: 'Apple',
    priceMin: 20_000_000,
    priceMax: 20_000_000,
    currency: 'VND',
    historicalSold: 10,
    ratingStar: 4.9,
    ratingCount: 10,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'shop-2652',
      name: 'Official Store',
      isMall: true,
    },
    reviews: [],
    ...overrides,
  };
}

function collectNonTestTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === '__tests__') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectNonTestTsFiles(fullPath));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.startsWith('test-')
    ) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

describe('DOS/Rate#2652: linear-time dash trimming in product-normalizer', () => {
  it('trimOuterDashes and trimTrailingDashes handle normal and edge-case inputs', () => {
    const outerCases: ReadonlyArray<readonly [string, string]> = [
      ['', ''],
      ['-', ''],
      ['-----', ''],
      ['abc', 'abc'],
      ['-abc', 'abc'],
      ['---abc', 'abc'],
      ['abc-', 'abc'],
      ['abc---', 'abc'],
      ['---abc---', 'abc'],
      ['--a--b--', 'a--b'],
    ];
    for (const [input, expected] of outerCases) {
      assert.equal(trimOuterDashes(input), expected);
    }

    const trailingCases: ReadonlyArray<readonly [string, string]> = [
      ['', ''],
      ['-', ''],
      ['-----', ''],
      ['abc', 'abc'],
      ['-abc', '-abc'],
      ['---abc---', '---abc'],
      ['abc---', 'abc'],
      ['--a--b--', '--a--b'],
    ];
    for (const [input, expected] of trailingCases) {
      assert.equal(trimTrailingDashes(input), expected);
    }
  });

  it('slugify handles leading/trailing dashes, all-dashes, and 200-char dash boundaries', () => {
    assert.equal(slugify('---Hello World---'), 'hello-world');
    assert.equal(slugify('---'), '');
    assert.equal(slugify('---!!!---'), '');
    assert.equal(slugify(''), '');
    assert.equal(slugify('Samsung Galaxy S24+'), 'samsung-galaxy-s24-plus');

    // 199 chars + space + suffix becomes '<199 a>-b', sliced to 200 -> '<199 a>-', then trimmed.
    const boundaryDashInput = `${'a'.repeat(199)} b`;
    const boundarySlug = slugify(boundaryDashInput);
    assert.equal(boundarySlug, 'a'.repeat(199));
    assert.equal(boundarySlug.endsWith('-'), false);

    // Exact 200-char body followed by a space still produces a 200-char slug without trailing dash.
    const exact200Input = `${'a'.repeat(200)} b`;
    assert.equal(slugify(exact200Input), 'a'.repeat(200));
  });

  it('ProductNormalizer produces clean slugs for standard and explicit service items', () => {
    const phone = normalizer.normalize(
      makeBaseProduct({
        title: `--- Apple iPhone 16 Pro Max 256GB ${'x'.repeat(220)} ---`,
        categorySlug: 'smartphones',
      })
    );
    assert.ok(phone.slug.length > 0 && phone.slug.length <= 200);
    assert.equal(phone.slug.startsWith('-'), false);
    assert.equal(phone.slug.endsWith('-'), false);

    const explicitKey = ['hostvn', 'cloud-vps', 'plan-a'].join(':');
    const service = normalizer.normalize(
      makeBaseProduct({
        platform: 'hostvn',
        entityType: 'service',
        categorySlug: 'vps-hosting',
        brand: 'HOSTVN',
        title: 'HOSTVN Cloud VPS Plan A',
        explicitModelKey: explicitKey,
        explicitItemName: 'HOSTVN Cloud VPS',
        explicitVariantName: 'Plan A',
        pricesOnly: true,
      })
    );
    assert.equal(service.item_slug, 'hostvn-cloud-vps');
    assert.equal(service.slug, 'hostvn-cloud-vps-plan-a');
  });

  it('stays linear (< 25ms) on 50k repeated-dash adversarial inputs', () => {
    // Warm up JIT once before measuring tight thresholds.
    trimOuterDashes('---warmup---');
    trimTrailingDashes('warmup---');
    slugify('---warmup---');

    const adversarialInputs = [
      `x${'-'.repeat(50_000)}!`,
      `${'-'.repeat(50_000)}!`,
      '-'.repeat(50_000),
    ];

    for (const input of adversarialInputs) {
      const outerStart = performance.now();
      const outerResult = trimOuterDashes(input);
      const outerElapsedMs = performance.now() - outerStart;
      assert.ok(
        outerElapsedMs < 25,
        `trimOuterDashes took ${outerElapsedMs.toFixed(2)}ms (limit 25ms)`
      );

      const trailingStart = performance.now();
      const trailingResult = trimTrailingDashes(input);
      const trailingElapsedMs = performance.now() - trailingStart;
      assert.ok(
        trailingElapsedMs < 25,
        `trimTrailingDashes took ${trailingElapsedMs.toFixed(2)}ms (limit 25ms)`
      );

      const slugStart = performance.now();
      const slugResult = slugify(input);
      const slugElapsedMs = performance.now() - slugStart;
      assert.ok(slugElapsedMs < 25, `slugify took ${slugElapsedMs.toFixed(2)}ms (limit 25ms)`);

      if (input === '-'.repeat(50_000)) {
        assert.equal(outerResult, '');
        assert.equal(trailingResult, '');
        assert.equal(slugResult, '');
      } else if (input.startsWith('x')) {
        assert.equal(outerResult, input);
        assert.equal(trailingResult, input);
        assert.equal(slugResult, 'x');
      } else {
        assert.equal(outerResult, '!');
        assert.equal(trailingResult, input);
        assert.equal(slugResult, '');
      }
    }
  });

  it('has zero occurrences of polynomial dash-trim regexes in non-test importer sources', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const importerSrcDir = path.resolve(testDir, '../..');
    const files = collectNonTestTsFiles(importerSrcDir);
    assert.ok(files.length > 0, 'Expected non-test .ts files under apps/importer/src');

    const forbidden = '/^-+|-+$/g';
    for (const filePath of files) {
      const source = readFileSync(filePath, 'utf8');
      assert.equal(
        source.includes(forbidden),
        false,
        `Found forbidden regex ${forbidden} in ${path.relative(importerSrcDir, filePath)}`
      );
    }
  });
});
