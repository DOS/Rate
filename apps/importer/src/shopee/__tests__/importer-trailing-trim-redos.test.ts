import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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

  it('stays linear on 50k repeated-character adversarial inputs', () => {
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
      run: (n: number) => unknown;
      /** Extra size at the normalizer's 1000-character title cut (default: only 50k). */
      atCut?: boolean;
      assertValue?: (result: unknown) => void;
    }> = [
      {
        label: 'province 50k trailing digits',
        run: (n: number) => resolveProvinceCodeFromAddress(`Ha Noi ${'1'.repeat(n)}`),
        assertValue: res => assert.equal(res, 'hanoi'),
      },
      {
        label: 'province 50k all digits',
        run: (n: number) => resolveProvinceCodeFromAddress('9'.repeat(n)),
        assertValue: res => assert.equal(res, null),
      },
      {
        label: 'province 50k spaces before non-admin suffix',
        run: (n: number) => resolveProvinceCodeFromAddress(`Ho Chi Minh${' '.repeat(n)}x`),
        assertValue: res => assert.equal(res, null),
      },
      {
        label: 'province 50k spaces before city',
        run: (n: number) => resolveProvinceCodeFromAddress(`Ho Chi Minh${' '.repeat(n)}city`),
        assertValue: res => assert.equal(res, 'hcm'),
      },
      {
        label: 'province 50k dots and spaces',
        run: (n: number) =>
          resolveProvinceCodeFromAddress(`TP. HCM${'. '.repeat(Math.floor((n * 25000) / 50_000))}`),
        assertValue: res => assert.equal(res, 'hcm'),
      },
      {
        label: 'trimTrailingCharSet 50k commas and semicolons',
        run: (n: number) =>
          trimTrailingCharSet(`Token${',;'.repeat(Math.floor((n * 25000) / 50_000))}`, ',;'),
        assertValue: res => assert.equal(res, 'Token'),
      },
      {
        label: 'trimTrailingCharSet 50k non-matching prefix before commas/semicolons',
        run: (n: number) =>
          trimTrailingCharSet(`${',;'.repeat(Math.floor((n * 25000) / 50_000))}!`, ',;'),
        assertValue: res => assert.equal(res, `${',;'.repeat(25_000)}!`),
      },
      {
        label: 'trimTrailingCharSet 50k brackets and parens',
        run: (n: number) =>
          trimTrailingCharSet(
            `Monitor${'()[]'.repeat(Math.floor((n * 12500) / 50_000))}`,
            ',;()[]'
          ),
        assertValue: res => assert.equal(res, 'Monitor'),
      },
      {
        label: 'trimTrailingCharSet 50k dots and colons',
        run: (n: number) =>
          trimTrailingCharSet(`Hanoi${',.:;'.repeat(Math.floor((n * 12500) / 50_000))}`, ',.:;'),
        assertValue: res => assert.equal(res, 'Hanoi'),
      },
      {
        label: 'ProductNormalizer monitor with 50k trailing brackets/commas',
        atCut: true,
        run: (n: number) =>
          normalizer.normalize(
            makeBaseProduct({
              categorySlug: 'monitors',
              brand: 'Dell',
              title: `Dell U2724D${',;()[]'.repeat(Math.floor((n * 8500) / 50_000))}`,
            })
          ),
      },
      {
        label: 'ProductNormalizer service with 50k trailing commas/semicolons',
        atCut: true,
        run: (n: number) =>
          normalizer.normalize(
            makeBaseProduct({
              entityType: 'service',
              categorySlug: 'vps-hosting',
              brand: 'HOSTVN',
              title: `HOSTVN Cloud VPS${',;'.repeat(Math.floor((n * 25000) / 50_000))}`,
            })
          ),
      },
    ];

    for (const bench of benchmarks) {
      bench.assertValue?.(bench.run(50_000));
      // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
      assertLinearTime(bench.label, count => () => bench.run(count), 50_000, REDOS_LINEAR_OPTIONS);
      if (bench.atCut) {
        // normalize() cuts a title at 1000 characters: a second check at the cut (about 1000
        // characters at n = 1000) keeps a quadratic pass after it visible.
        assertLinearTime(
          `${bench.label} at the title cut`,
          count => () => bench.run(count),
          1_000,
          REDOS_LINEAR_OPTIONS
        );
      }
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
