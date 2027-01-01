import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatBankTypeLabel, sanitizeBankType } from '../bank-type-format';
import {
  compareCellSegments,
  plainCompareCell,
  specPart,
} from '../compare-cell';
import {
  itemSizePanelPath,
  LAZY_ITEM_SIZES_ABOVE,
  shouldLazyLoadSizes,
} from '../item-size-panel';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from '../service-provider-type-format';
import { isSizeRequiredAnswer, watchlistSizeChoices } from '../watchlist-sizes';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomVariantBox {
  slug = 'custom-variant-128gb';
  name = 'Custom Variant 128GB';
  variant_key = '128gb';
  storage_gb = 128;
  min_price = 10_000_000;
}

class CustomAnswerBox {
  code = 'SIZE_REQUIRED';
}

const formatGb = (gb: number): string =>
  gb >= 1024 ? `${gb / 1024}TB` : `${gb}GB`;

describe('formatters, item-size, and watchlist guards (DOS/Rate#3177)', () => {
  it('keeps all 5 modules client-safe and free of em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../service-provider-type-format.ts',
      '../bank-type-format.ts',
      '../compare-cell.ts',
      '../item-size-panel.ts',
      '../watchlist-sizes.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }
  });

  it('resists Object.prototype throwing getters/setters and unsafe keys', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'text',
      'spec',
      'slug',
      'name',
      'label',
      'minPrice',
      'storage_gb',
      'variant_key',
      'min_price',
      'code',
      'vi',
      'en',
      'cs',
      'vn_hosting_vps',
      'full_service_carrier',
      'state_owned',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype.${key} getter`);
        },
        set() {
          throw new Error(`polluted Object.prototype.${key} setter`);
        },
      });
    }

    try {
      // service-provider-type-format
      assert.equal(
        sanitizeHostingProviderType('  VN_HOSTING_VPS  '),
        'vn_hosting_vps'
      );
      assert.equal(sanitizeHostingProviderType('__proto__'), null);
      assert.equal(sanitizeHostingProviderType('constructor'), null);
      assert.equal(sanitizeHostingProviderType('prototype'), null);
      assert.equal(
        formatHostingProviderTypeLabel('vn_hosting_vps', 'en'),
        'Vietnam Hosting & VPS'
      );
      assert.equal(
        formatHostingProviderTypeLabel('global_cloud', 'en'),
        'Global Cloud (Hyperscaler)'
      );
      assert.equal(formatHostingProviderTypeLabel('__proto__', 'en'), null);

      assert.equal(
        sanitizeTelecomProviderType('FULL_SERVICE_CARRIER'),
        'full_service_carrier'
      );
      assert.equal(sanitizeTelecomProviderType('__proto__'), null);
      assert.equal(sanitizeTelecomProviderType('constructor'), null);
      assert.equal(sanitizeTelecomProviderType('prototype'), null);
      assert.equal(
        formatTelecomProviderTypeLabel('mobile_mvno', 'vi'),
        'Mạng di động ảo (MVNO)'
      );
      assert.equal(formatTelecomProviderTypeLabel('prototype', 'vi'), null);

      // bank-type-format
      assert.equal(sanitizeBankType('  State_Owned '), 'state_owned');
      assert.equal(sanitizeBankType('__proto__'), null);
      assert.equal(sanitizeBankType('constructor'), null);
      assert.equal(sanitizeBankType('prototype'), null);
      assert.equal(formatBankTypeLabel('digital_bank', 'en'), 'Digital bank');
      assert.equal(
        formatBankTypeLabel('foreign', 'en'),
        'Wholly foreign-owned bank'
      );
      assert.equal(formatBankTypeLabel('constructor', 'en'), null);

      // compare-cell
      const cell = `RAM: ${specPart('16GB')} | Storage: ${specPart('512GB')}`;
      assert.equal(plainCompareCell(cell), 'RAM: 16GB | Storage: 512GB');
      const segs = compareCellSegments(cell);
      assert.equal(segs.length, 4);
      assert.equal(segs[0]?.text, 'RAM: ');
      assert.equal(segs[0]?.spec, false);
      assert.equal(segs[1]?.text, '16GB');
      assert.equal(segs[1]?.spec, true);
      assert.equal(segs[2]?.text, ' | Storage: ');
      assert.equal(segs[2]?.spec, false);
      assert.equal(segs[3]?.text, '512GB');
      assert.equal(segs[3]?.spec, true);

      // item-size-panel (LAZY_ITEM_SIZES_ABOVE = 1, DOS/Rate#7074)
      assert.equal(LAZY_ITEM_SIZES_ABOVE, 1);
      assert.equal(shouldLazyLoadSizes(LAZY_ITEM_SIZES_ABOVE, 500_000), false);
      assert.equal(shouldLazyLoadSizes(LAZY_ITEM_SIZES_ABOVE + 1, 0), true);
      assert.equal(shouldLazyLoadSizes(5, 0), true);
      assert.equal(shouldLazyLoadSizes(2, 150_000), true);
      assert.equal(
        itemSizePanelPath('iphone-16-256gb', 'en'),
        '/api/v1/rate/item-size/iphone-16-256gb?locale=en'
      );

      // watchlist-sizes
      const validVariant = Object.create(null) as Record<string, unknown>;
      validVariant.slug = 'iphone-16-128gb';
      validVariant.name = 'iPhone 16 128GB';
      validVariant.storage_gb = 128;
      validVariant.min_price = 19_990_000;

      const unsafeProtoVariant = Object.create(null) as Record<string, unknown>;
      unsafeProtoVariant.slug = '__proto__';
      unsafeProtoVariant.variant_key = 'bad1';

      const unsafeCtorVariant = Object.create(null) as Record<string, unknown>;
      unsafeCtorVariant.slug = 'constructor';
      unsafeCtorVariant.variant_key = 'bad2';

      const unsafePrototypeVariant = Object.create(null) as Record<
        string,
        unknown
      >;
      unsafePrototypeVariant.slug = 'prototype';
      unsafePrototypeVariant.variant_key = 'bad3';

      const choices = watchlistSizeChoices(
        [
          validVariant,
          unsafeProtoVariant,
          unsafeCtorVariant,
          unsafePrototypeVariant,
        ],
        formatGb
      );
      assert.equal(choices.length, 1);
      assert.equal(choices[0]?.slug, 'iphone-16-128gb');
      assert.equal(choices[0]?.name, 'iPhone 16 128GB');
      assert.equal(choices[0]?.label, '128GB');
      assert.equal(choices[0]?.minPrice, 19_990_000);

      const okPayload = Object.create(null) as Record<string, unknown>;
      okPayload.code = 'SIZE_REQUIRED';
      assert.equal(isSizeRequiredAnswer(422, okPayload), true);
      assert.equal(isSizeRequiredAnswer(422, {}), false);
    } finally {
      for (const [key, prev] of saved) {
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });

  it('ignores inherited Object.prototype.code in isSizeRequiredAnswer', () => {
    const prev = Object.getOwnPropertyDescriptor(Object.prototype, 'code');
    defineRaw(Object.prototype, 'code', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: 'SIZE_REQUIRED',
    });
    try {
      assert.equal(isSizeRequiredAnswer(422, {}), false);
      assert.equal(isSizeRequiredAnswer(422, { code: 'SIZE_REQUIRED' }), true);
    } finally {
      if (prev) {
        defineRaw(Object.prototype, 'code', prev);
      } else {
        delete (Object.prototype as Record<string, unknown>).code;
      }
    }
  });

  it('handles revoked Proxies, non-plain instances, and throwing getters safely', () => {
    const revokedObj = Proxy.revocable({}, {});
    revokedObj.revoke();
    const revokedArr = Proxy.revocable([], {});
    revokedArr.revoke();

    // service-provider-type-format & bank-type-format
    assert.equal(sanitizeHostingProviderType(revokedObj.proxy), null);
    assert.equal(
      formatHostingProviderTypeLabel(
        'vn_hosting_vps',
        revokedObj.proxy as unknown as string
      ),
      'Hosting & VPS nội địa'
    );
    assert.equal(sanitizeTelecomProviderType(revokedObj.proxy), null);
    assert.equal(
      formatTelecomProviderTypeLabel(
        'fixed_isp',
        revokedObj.proxy as unknown as string
      ),
      'ISP Internet cố định'
    );
    assert.equal(sanitizeBankType(revokedObj.proxy), null);
    assert.equal(
      formatBankTypeLabel(
        'digital_bank',
        revokedObj.proxy as unknown as string
      ),
      'Ngân hàng số'
    );

    // compare-cell
    assert.equal(specPart(revokedObj.proxy as unknown as string), '');
    assert.equal(plainCompareCell(revokedObj.proxy as unknown as string), '');
    assert.deepEqual(
      compareCellSegments(revokedObj.proxy as unknown as string),
      []
    );

    // item-size-panel
    assert.equal(
      shouldLazyLoadSizes(revokedObj.proxy as unknown as number, 200_000),
      false
    );
    assert.equal(
      shouldLazyLoadSizes(2, revokedObj.proxy as unknown as number),
      true
    );
    assert.equal(
      itemSizePanelPath(
        revokedObj.proxy as unknown as string,
        revokedObj.proxy as unknown as string
      ),
      '/api/v1/rate/item-size/'
    );

    // watchlist-sizes: revoked array, revoked item, non-plain instances, throwing getters
    assert.deepEqual(watchlistSizeChoices(revokedArr.proxy, formatGb), []);
    assert.deepEqual(watchlistSizeChoices(revokedObj.proxy, formatGb), []);

    const throwingSlug = {};
    defineRaw(throwingSlug, 'slug', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom slug');
      },
    });

    const throwingPriceAndStorage = {
      slug: 'safe-slug-1',
      variant_key: 'fallback-key',
      name: 'Safe Name',
    };
    defineRaw(throwingPriceAndStorage, 'storage_gb', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom storage_gb');
      },
    });
    defineRaw(throwingPriceAndStorage, 'min_price', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom min_price');
      },
    });

    const choices = watchlistSizeChoices(
      [
        revokedObj.proxy,
        new CustomVariantBox(),
        new Date(),
        new Map(),
        ['nested-array'],
        throwingSlug,
        throwingPriceAndStorage,
      ],
      formatGb
    );
    assert.deepEqual(choices, [
      {
        slug: 'safe-slug-1',
        name: 'Safe Name',
        label: 'fallback-key',
        minPrice: 0,
      },
    ]);

    // Throwing formatStorage callback falls back to variant_key
    const fallbackChoices = watchlistSizeChoices(
      [
        {
          slug: 'iphone-16-256gb',
          name: 'iPhone 16 256GB',
          variant_key: '256gb',
          storage_gb: 256,
          min_price: 22_000_000,
        },
      ],
      () => {
        throw new Error('formatter crashed');
      }
    );
    assert.deepEqual(fallbackChoices, [
      {
        slug: 'iphone-16-256gb',
        name: 'iPhone 16 256GB',
        label: '256gb',
        minPrice: 22_000_000,
      },
    ]);

    // Non-function formatStorage falls back to variant_key
    assert.deepEqual(
      watchlistSizeChoices(
        [
          {
            slug: 'iphone-16-512gb',
            variant_key: '512gb',
            storage_gb: 512,
            min_price: 25_000_000,
          },
        ],
        null as unknown as (gb: number) => string
      ),
      [
        {
          slug: 'iphone-16-512gb',
          name: 'iphone-16-512gb',
          label: '512gb',
          minPrice: 25_000_000,
        },
      ]
    );

    // isSizeRequiredAnswer
    assert.equal(isSizeRequiredAnswer(422, revokedObj.proxy), false);
    assert.equal(
      isSizeRequiredAnswer(revokedObj.proxy as unknown as number, {
        code: 'SIZE_REQUIRED',
      }),
      false
    );
    assert.equal(isSizeRequiredAnswer(422, new CustomAnswerBox()), false);
    assert.equal(isSizeRequiredAnswer(422, ['SIZE_REQUIRED']), false);

    const throwingCode = {};
    defineRaw(throwingCode, 'code', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('boom code');
      },
    });
    assert.equal(isSizeRequiredAnswer(422, throwingCode), false);
  });

  it('iterates huge sparse arrays by own index keys without scanning holes', () => {
    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[7] = {
      slug: 'pixel-9-128gb',
      name: 'Pixel 9 128GB',
      variant_key: '128gb',
      storage_gb: 128,
      min_price: 15_500_000,
    };
    sparse[9_999_999] = {
      slug: 'pixel-9-256gb',
      name: 'Pixel 9 256GB',
      variant_key: '256gb',
      storage_gb: 256,
      min_price: 18_500_000,
    };

    const tracked = watch.track(sparse);
    const result = watchlistSizeChoices(tracked, formatGb);

    watch.assertNoHoleScan();
    assert.deepEqual(result, [
      {
        slug: 'pixel-9-128gb',
        name: 'Pixel 9 128GB',
        label: '128GB',
        minPrice: 15_500_000,
      },
      {
        slug: 'pixel-9-256gb',
        name: 'Pixel 9 256GB',
        label: '256GB',
        minPrice: 18_500_000,
      },
    ]);
  });

  it('guards against -0, NaN, Infinity, and radix/coercible numeric inputs', () => {
    // item-size-panel
    assert.equal(shouldLazyLoadSizes(-0, 500_000), false);
    assert.equal(shouldLazyLoadSizes(Number.NaN, 500_000), false);
    assert.equal(shouldLazyLoadSizes(Number.POSITIVE_INFINITY, 0), false);
    assert.equal(shouldLazyLoadSizes(Number.NEGATIVE_INFINITY, 0), false);
    assert.equal(shouldLazyLoadSizes(2, Number.POSITIVE_INFINITY), true);
    assert.equal(shouldLazyLoadSizes(2, Number.NaN), true);
    assert.equal(shouldLazyLoadSizes(2, -0), true);
    assert.equal(shouldLazyLoadSizes(5, Number.NaN), true);
    assert.equal(shouldLazyLoadSizes('5' as unknown as number, 0), false);

    // watchlist-sizes: radix strings, scientific notation, booleans, arrays, -0, NaN, Infinity
    const valueOfBomb = {
      valueOf() {
        throw new Error('valueOf should never be invoked');
      },
    };
    const choices = watchlistSizeChoices(
      [
        {
          slug: 'radix-hex',
          variant_key: 'hex-fallback',
          storage_gb: '0x80',
          min_price: '0x1000',
        },
        {
          slug: 'radix-bin',
          variant_key: 'bin-fallback',
          storage_gb: '0b10000000',
          min_price: '0b1010',
        },
        {
          slug: 'radix-oct',
          variant_key: 'oct-fallback',
          storage_gb: '0o200',
          min_price: '0o777',
        },
        {
          slug: 'sci-notation',
          variant_key: 'sci-fallback',
          storage_gb: '1e2',
          min_price: '1e6',
        },
        {
          slug: 'neg-zero-and-nonfinite',
          variant_key: 'nz-fallback',
          storage_gb: -0,
          min_price: -0,
        },
        {
          slug: 'inf-and-nan',
          variant_key: 'inf-fallback',
          storage_gb: Number.POSITIVE_INFINITY,
          min_price: Number.NaN,
        },
        {
          slug: 'coercible-non-primitives',
          variant_key: 'obj-fallback',
          storage_gb: valueOfBomb,
          min_price: [999],
        },
        {
          slug: 'bool-coercion',
          variant_key: 'bool-fallback',
          storage_gb: true,
          min_price: true,
        },
        {
          slug: 'valid-decimal-strings',
          variant_key: 'ignored',
          storage_gb: ' 256 ',
          min_price: ' 19990000 ',
        },
      ],
      formatGb
    );

    assert.equal(choices.length, 9);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(choices[i]?.minPrice, 0);
      assert.equal(Object.is(choices[i]?.minPrice, -0), false);
    }
    assert.equal(choices[0]?.label, 'hex-fallback');
    assert.equal(choices[1]?.label, 'bin-fallback');
    assert.equal(choices[2]?.label, 'oct-fallback');
    assert.equal(choices[3]?.label, 'sci-fallback');
    assert.equal(choices[4]?.label, 'nz-fallback');
    assert.equal(choices[5]?.label, 'inf-fallback');
    assert.equal(choices[6]?.label, 'obj-fallback');
    assert.equal(choices[7]?.label, 'bool-fallback');
    assert.deepEqual(choices[8], {
      slug: 'valid-decimal-strings',
      name: 'valid-decimal-strings',
      label: '256GB',
      minPrice: 19_990_000,
    });

    // isSizeRequiredAnswer status guards
    assert.equal(
      isSizeRequiredAnswer(Number.NaN, { code: 'SIZE_REQUIRED' }),
      false
    );
    assert.equal(
      isSizeRequiredAnswer(Number.POSITIVE_INFINITY, {
        code: 'SIZE_REQUIRED',
      }),
      false
    );
    assert.equal(isSizeRequiredAnswer(-0, { code: 'SIZE_REQUIRED' }), false);
    assert.equal(
      isSizeRequiredAnswer('422' as unknown as number, {
        code: 'SIZE_REQUIRED',
      }),
      false
    );
  });

  it('rejects or sanitizes lone UTF-16 surrogates while preserving valid surrogate pairs', () => {
    // service-provider-type-format & bank-type-format: reject malformed tokens, sanitize locale
    assert.equal(sanitizeHostingProviderType('vn_hosting_vps\uD800'), null);
    assert.equal(
      formatHostingProviderTypeLabel('vn_hosting_vps\uDC00', 'en'),
      null
    );
    assert.equal(
      formatHostingProviderTypeLabel('vn_hosting_vps', 'en\uD800'),
      'Vietnam Hosting & VPS'
    );
    assert.equal(sanitizeTelecomProviderType('\uD800fixed_isp\uDC00'), null);
    assert.equal(formatTelecomProviderTypeLabel('fixed_isp\uD800', 'en'), null);
    assert.equal(
      formatTelecomProviderTypeLabel('fixed_isp', 'en\uDC00'),
      'Fixed Internet ISP'
    );
    assert.equal(sanitizeBankType('\uD800digital_bank\uDC00'), null);
    assert.equal(formatBankTypeLabel('digital_bank\uD800', 'en'), null);
    assert.equal(
      formatBankTypeLabel('digital_bank', 'en\uDC00'),
      'Digital bank'
    );
    // Control chars still rejected
    assert.equal(sanitizeHostingProviderType('vn_hosting_vps\u0000'), null);
    assert.equal(sanitizeBankType('digital_bank\u0007'), null);

    // compare-cell
    const marked = specPart('OLED \uD800120Hz \uD83D\uDE00\uDC00');
    assert.equal(LONE_SURROGATE_RE.test(marked), false);
    assert.equal(plainCompareCell(marked), 'OLED 120Hz \uD83D\uDE00');
    const segs = compareCellSegments(`Screen: \uD800${marked}\uDC00`);
    assert.deepEqual(segs, [
      { text: 'Screen: ', spec: false },
      { text: 'OLED 120Hz \uD83D\uDE00', spec: true },
    ]);

    // item-size-panel: encodeURIComponent must not throw URIError on lone surrogates
    const panelUrl = itemSizePanelPath('iphone-\uD80016-\uDC00pro', 'en\uD800');
    assert.equal(LONE_SURROGATE_RE.test(panelUrl), false);
    assert.equal(panelUrl, '/api/v1/rate/item-size/iphone-16-pro?locale=en');

    // watchlist-sizes: name, variant_key, and formatStorage output
    const choices = watchlistSizeChoices(
      [
        {
          slug: 'phone-1',
          name: 'Phone \uD800Pro \uD83D\uDE00\uDC00',
          variant_key: 'std\uD800-key',
          storage_gb: null,
          min_price: 5_000_000,
        },
        {
          slug: 'phone-2',
          name: 'Phone 2',
          variant_key: 'ignored',
          storage_gb: 256,
          min_price: 6_000_000,
        },
      ],
      (gb) => `${gb}GB\uD800`
    );
    assert.deepEqual(choices, [
      {
        slug: 'phone-1',
        name: 'Phone Pro \uD83D\uDE00',
        label: 'std-key',
        minPrice: 5_000_000,
      },
      {
        slug: 'phone-2',
        name: 'Phone 2',
        label: '256GB',
        minPrice: 6_000_000,
      },
    ]);
    for (const c of choices) {
      assert.equal(LONE_SURROGATE_RE.test(c.name), false);
      assert.equal(LONE_SURROGATE_RE.test(c.label), false);
    }
  });

  it('uses stateless regexes so consecutive calls never drift', () => {
    for (let i = 0; i < 10; i += 1) {
      assert.equal(
        sanitizeHostingProviderType('vn_enterprise_cloud'),
        'vn_enterprise_cloud'
      );
      assert.equal(
        sanitizeHostingProviderType('vn_enterprise_cloud\u0000'),
        null
      );
      assert.equal(sanitizeTelecomProviderType('mobile_mvno'), 'mobile_mvno');
      assert.equal(sanitizeBankType('joint_stock'), 'joint_stock');
      assert.equal(sanitizeBankType('joint_stock\n'), null);

      const marked = specPart('256GB\uD800');
      assert.equal(plainCompareCell(marked), '256GB');
      assert.deepEqual(compareCellSegments(`Size: ${marked}`), [
        { text: 'Size: ', spec: false },
        { text: '256GB', spec: true },
      ]);
      assert.equal(
        itemSizePanelPath('slug-\uD8001', 'en'),
        '/api/v1/rate/item-size/slug-1?locale=en'
      );
      const list = watchlistSizeChoices(
        [
          {
            slug: 'valid-slug-1',
            name: 'Valid 1',
            storage_gb: '128',
            min_price: '1000000',
          },
        ],
        formatGb
      );
      assert.equal(list.length, 1);
      assert.equal(list[0]?.label, '128GB');
      assert.equal(list[0]?.minPrice, 1_000_000);
    }
  });
});
