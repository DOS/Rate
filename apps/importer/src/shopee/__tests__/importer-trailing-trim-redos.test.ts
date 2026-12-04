import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveProvinceCodeFromAddress } from '../place-province.js';
import {
  extractRealEstateAndOrgCustomFields,
  ProductNormalizer,
  trimTrailingCharSet,
} from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

const normalizer = new ProductNormalizer();

function makeBaseProduct(overrides: Partial<ShopeeProduct> & { title: string }): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'test-2657',
    shopId: 'shop-2657',
    url: 'https://shopee.vn/product/1/2',
    brand: 'LG',
    priceMin: 10_000_000,
    priceMax: 10_000_000,
    currency: 'VND',
    historicalSold: 10,
    ratingStar: 4.8,
    ratingCount: 10,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'shop-2657',
      name: 'Official Store',
      isMall: true,
    },
    reviews: [],
    ...overrides,
  };
}

describe('DOS/Rate#2657: linear-time trailing trim in place-province and product-normalizer', () => {
  it('resolveProvinceCodeFromAddress preserves exact behavior for postal codes, admin words, dots, and edge inputs', () => {
    const cases: ReadonlyArray<readonly [string | null | undefined, string | null]> = [
      ['Ho Chi Minh City', 'hcm'],
      ['15 Dong Khoi, District 1, Ho Chi Minh City, Viet Nam', 'hcm'],
      ['Ho Chi Minh    City', 'hcm'],
      ['Hanoi', 'hanoi'],
      ['Ha Noi 100000', 'hanoi'],
      ['13 Lieu Giai, Ba Dinh, Ha Noi 100000, Viet Nam', 'hanoi'],
      ['TP. HCM', 'hcm'],
      ['TP. HCM...', 'hcm'],
      ['Tinh Binh Duong', 'binhduong'],
      ['Binh Duong Province', 'binhduong'],
      ['Ba Ria - Vung Tau', null],
      ['Ba Ria Vung Tau', 'bariavungtau'],
      ['Ba Ria', 'bariavungtau'],
      ['Vung Tau', 'bariavungtau'],
      ['Ba Ria Vung Tau Province', 'bariavungtau'],
      ['100000', null],
      ['999999   ', null],
      ['   ...   ', null],
      ['', null],
      [null, null],
      [undefined, null],
      ['City', null],
      ['Province', null],
    ];
    for (const [address, expected] of cases) {
      assert.equal(
        resolveProvinceCodeFromAddress(address),
        expected,
        `Unexpected province resolution for ${JSON.stringify(address)}`
      );
    }
  });

  it('trimTrailingCharSet matches trailing character-class regex behavior across punctuation sets', () => {
    const charSets = [',.:;', ',;', ',;()[]', ',;)'] as const;
    const inputs = [
      '',
      'abc',
      'abc,,,',
      'abc.;:;',
      'abc()[]',
      'abc([)],;',
      ',,,;;;',
      '([)]',
      'hello, world;:',
      '  leading  trailing..  ',
    ];

    for (const charSet of charSets) {
      const escaped = charSet.replace(/[[\]\\-]/g, '\\$&');
      const referenceRe = new RegExp(`[${escaped}]+$`);
      for (const input of inputs) {
        assert.equal(
          trimTrailingCharSet(input, charSet),
          input.replace(referenceRe, ''),
          `Parity mismatch for input=${JSON.stringify(input)}, charSet=${JSON.stringify(charSet)}`
        );
      }
    }

    assert.equal(trimTrailingCharSet('abc,,', ''), 'abc,,');
  });

  it('ProductNormalizer and extractRealEstateAndOrgCustomFields strip trailing punctuation cleanly', () => {
    const orgFields = extractRealEstateAndOrgCustomFields(
      'banks',
      'Ngan hang ABC Tru so: Ha Noi, Viet Nam.,:'
    );
    assert.equal(orgFields.headquarters, 'Ha Noi, Viet Nam');

    const monitor = normalizer.normalize(
      makeBaseProduct({
        categorySlug: 'monitors',
        brand: 'Dell',
        title: 'Man hinh Dell UltraSharp U2724D;, 27 inch QHD',
      })
    );
    assert.equal(monitor.model.includes(';'), false);
    assert.equal(monitor.model.includes(','), false);

    const camera = normalizer.normalize(
      makeBaseProduct({
        categorySlug: 'cameras',
        brand: 'Sony',
        title: 'May anh Sony Alpha A6700,) [chinh hang]',
      })
    );
    assert.equal(camera.model.includes(')'), false);
    assert.equal(camera.model.includes(','), false);

    const appliance = normalizer.normalize(
      makeBaseProduct({
        categorySlug: 'air-purifiers',
        brand: 'Sharp',
        title: 'May loc khong khi Sharp FPJ30EV, Inverter',
      })
    );
    assert.ok(appliance.slug.length > 0);

    const beauty = normalizer.normalize(
      makeBaseProduct({
        categorySlug: 'sunscreen',
        brand: 'Anessa',
        title: 'Sua chong nang Anessa Perfect UV,; 60ml)',
      })
    );
    assert.equal(beauty.model.endsWith(')'), false);
    assert.equal(beauty.model.endsWith(','), false);

    const place = normalizer.normalize(
      makeBaseProduct({
        entityType: 'place',
        categorySlug: 'hotels',
        brand: 'Adora',
        title: 'Khach san Adora Ben Thanh,; Quan 1',
      })
    );
    assert.equal(place.model.includes(';'), false);
  });

  it('stays linear (< 25ms each) on 50k repeated-character adversarial inputs', () => {
    // Warm up JIT once before measuring tight thresholds.
    resolveProvinceCodeFromAddress('Ha Noi 100000');
    trimTrailingCharSet('warmup.,;', '.,;');
    normalizer.normalize(
      makeBaseProduct({
        categorySlug: 'monitors',
        brand: 'Dell',
        title: 'Dell U2724D',
      })
    );
    normalizer.normalize(
      makeBaseProduct({
        entityType: 'service',
        categorySlug: 'vps-hosting',
        brand: 'HOSTVN',
        title: 'HOSTVN Cloud VPS',
      })
    );

    const benchmarks: ReadonlyArray<{
      label: string;
      run: () => unknown;
      assertValue?: (result: unknown) => void;
    }> = [
      {
        label: 'province 50k trailing digits',
        run: () => resolveProvinceCodeFromAddress(`Ha Noi ${'1'.repeat(50_000)}`),
        assertValue: res => assert.equal(res, 'hanoi'),
      },
      {
        label: 'province 50k all digits',
        run: () => resolveProvinceCodeFromAddress('9'.repeat(50_000)),
        assertValue: res => assert.equal(res, null),
      },
      {
        label: 'province 50k spaces before non-admin suffix',
        run: () => resolveProvinceCodeFromAddress(`Ho Chi Minh${' '.repeat(50_000)}x`),
        assertValue: res => assert.equal(res, null),
      },
      {
        label: 'province 50k spaces before city',
        run: () => resolveProvinceCodeFromAddress(`Ho Chi Minh${' '.repeat(50_000)}city`),
        assertValue: res => assert.equal(res, 'hcm'),
      },
      {
        label: 'province 50k dots and spaces',
        run: () => resolveProvinceCodeFromAddress(`TP. HCM${'. '.repeat(25_000)}`),
        assertValue: res => assert.equal(res, 'hcm'),
      },
      {
        label: 'trimTrailingCharSet 50k commas and semicolons',
        run: () => trimTrailingCharSet(`Token${',;'.repeat(25_000)}`, ',;'),
        assertValue: res => assert.equal(res, 'Token'),
      },
      {
        label: 'trimTrailingCharSet 50k non-matching prefix before commas/semicolons',
        run: () => trimTrailingCharSet(`${',;'.repeat(25_000)}!`, ',;'),
        assertValue: res => assert.equal(res, `${',;'.repeat(25_000)}!`),
      },
      {
        label: 'trimTrailingCharSet 50k brackets and parens',
        run: () => trimTrailingCharSet(`Monitor${'()[]'.repeat(12_500)}`, ',;()[]'),
        assertValue: res => assert.equal(res, 'Monitor'),
      },
      {
        label: 'trimTrailingCharSet 50k dots and colons',
        run: () => trimTrailingCharSet(`Hanoi${',.:;'.repeat(12_500)}`, ',.:;'),
        assertValue: res => assert.equal(res, 'Hanoi'),
      },
      {
        label: 'ProductNormalizer monitor with 50k trailing brackets/commas',
        run: () =>
          normalizer.normalize(
            makeBaseProduct({
              categorySlug: 'monitors',
              brand: 'Dell',
              title: `Dell U2724D${',;()[]'.repeat(8_500)}`,
            })
          ),
      },
      {
        label: 'ProductNormalizer service with 50k trailing commas/semicolons',
        run: () =>
          normalizer.normalize(
            makeBaseProduct({
              entityType: 'service',
              categorySlug: 'vps-hosting',
              brand: 'HOSTVN',
              title: `HOSTVN Cloud VPS${',;'.repeat(25_000)}`,
            })
          ),
      },
    ];

    for (const bench of benchmarks) {
      const start = performance.now();
      const result = bench.run();
      const elapsedMs = performance.now() - start;
      assert.ok(elapsedMs < 25, `${bench.label} took ${elapsedMs.toFixed(2)}ms (limit 25ms)`);
      bench.assertValue?.(result);
    }
  });

  it('removes the vulnerable trailing quantifier regexes from place-province.ts and product-normalizer.ts', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const placeProvinceSrc = readFileSync(path.resolve(testDir, '../place-province.ts'), 'utf8');
    const normalizerSrc = readFileSync(path.resolve(testDir, '../product-normalizer.ts'), 'utf8');

    const forbiddenProvincePatterns = ['/\\s*(?:city|province)$/', '/[\\d\\s]+$/', '/[.\\s]+$/'];
    for (const pattern of forbiddenProvincePatterns) {
      assert.equal(
        placeProvinceSrc.includes(pattern),
        false,
        `Found forbidden trailing regex ${pattern} in place-province.ts`
      );
    }

    const forbiddenNormalizerPatterns = [
      '/[,.:;]+$/g',
      '/[,;]+$/g',
      '/[,;()[\\]]+$/g',
      '/[,;)]+$/g',
    ];
    for (const pattern of forbiddenNormalizerPatterns) {
      assert.equal(
        normalizerSrc.includes(pattern),
        false,
        `Found forbidden trailing regex ${pattern} in product-normalizer.ts`
      );
    }
  });
});
