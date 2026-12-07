import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildLocalizedDisplayNames,
  formatProductDisplayTitle,
  inferTvInchFromModelCode,
  inferTvPanelTechFromModelCode,
  isConsumableDisplayCategory,
  isDisplayTitleCategory,
  isServiceDisplayCategory,
  localizedDealProductName,
  resolveDisplayTitleCategorySlug,
  resolveTvScreenSizeInch,
  withFormattedDisplayName,
  type FormatProductDisplayTitleOptions,
  type ProductDisplayTitleInput,
} from '../product-display-title';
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

class CustomProductRecord {
  name = 'Samsung QA65QN70H';
  brand = 'Samsung';
  model = 'QA65QN70H';
  category_slug = 'tvs';
  screen_size_inch = 65;
}

class CustomDealRecord {
  productName = 'Custom Deal';
  displayNames = { vi: 'Custom VI', en: 'Custom EN', cs: 'Custom CS' };
}

function withPollutedObjectPrototype(
  pollutions: ReadonlyArray<readonly [string, PropertyDescriptor]>,
  fn: () => void
): void {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key] of pollutions) {
    originals.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    for (const [key, desc] of pollutions) {
      defineRaw(Object.prototype, key, desc);
    }
    fn();
  } finally {
    for (const [key, prev] of originals.entries()) {
      if (prev) {
        defineRaw(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('product-display-title guards', () => {
  describe('non-plain records, primitives, and revoked Proxies', () => {
    it('returns safe fallbacks for null, primitives, arrays, built-ins, class instances, and revoked Proxies', () => {
      const revokedObj = makeRevokedProxy({
        name: 'Samsung QA65QN70H',
        category_slug: 'tvs',
      });
      const revokedArr = makeRevokedProxy<unknown[]>([]);
      const dateWithFields = Object.assign(new Date(), {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        category_slug: 'tvs',
        screen_size_inch: 65,
      });
      const mapWithFields = Object.assign(new Map(), {
        name: 'LG OLED55C4',
        brand: 'LG',
        category_slug: 'tvs',
        screen_size_inch: 55,
      });
      const setWithFields = Object.assign(new Set(), {
        name: 'Sony KD-75X85L',
        brand: 'Sony',
        category_slug: 'tvs',
        screen_size_inch: 75,
      });
      const regexWithFields = Object.assign(/tv/i, {
        name: 'TCL 55C655',
        brand: 'TCL',
        category_slug: 'tvs',
      });
      const classInstance = new CustomProductRecord();

      const hostileInputs: unknown[] = [
        null,
        undefined,
        '',
        'tvs',
        0,
        42,
        Number.NaN,
        true,
        false,
        Symbol('x'),
        () => 'tvs',
        [],
        ['Samsung QA65QN70H'],
        dateWithFields,
        mapWithFields,
        setWithFields,
        regexWithFields,
        new Error('boom'),
        classInstance,
        revokedObj,
        revokedArr,
      ];

      for (const bad of hostileInputs) {
        assert.equal(
          resolveDisplayTitleCategorySlug(
            bad as ProductDisplayTitleInput,
            undefined
          ),
          null
        );
        assert.equal(
          resolveTvScreenSizeInch(bad as ProductDisplayTitleInput),
          null
        );
        assert.equal(
          formatProductDisplayTitle(bad as ProductDisplayTitleInput, 'vi'),
          ''
        );
        assert.equal(
          formatProductDisplayTitle(bad as ProductDisplayTitleInput, 'en'),
          ''
        );
        assert.equal(
          formatProductDisplayTitle(bad as ProductDisplayTitleInput, 'cs'),
          ''
        );
        assert.equal(
          buildLocalizedDisplayNames(bad as ProductDisplayTitleInput),
          undefined
        );
        assert.equal(
          withFormattedDisplayName(bad as ProductDisplayTitleInput, 'vi'),
          bad
        );
        assert.equal(
          localizedDealProductName(
            bad as Parameters<typeof localizedDealProductName>[0],
            'vi'
          ),
          ''
        );
      }

      // Non-string category slug predicates and model code helpers
      for (const bad of hostileInputs) {
        if (typeof bad === 'string') continue;
        assert.equal(isConsumableDisplayCategory(bad), false);
        assert.equal(isServiceDisplayCategory(bad), false);
        assert.equal(isDisplayTitleCategory(bad), false);
        assert.equal(inferTvInchFromModelCode(bad as string), null);
        assert.equal(
          inferTvPanelTechFromModelCode(bad as string, bad as string),
          ''
        );
      }

      // inferTvPanelTechFromModelCode with valid code and non-string brand
      assert.equal(
        inferTvPanelTechFromModelCode('QA65QN70H', null as unknown as string),
        'Neo QLED'
      );
      assert.equal(
        inferTvPanelTechFromModelCode(
          'QA65QN70H',
          undefined as unknown as string
        ),
        'Neo QLED'
      );
      assert.equal(
        inferTvPanelTechFromModelCode(
          'OLED55C4',
          revokedObj as unknown as string
        ),
        'OLED'
      );

      // Non-plain deal class instance
      assert.equal(
        localizedDealProductName(
          new CustomDealRecord() as Parameters<
            typeof localizedDealProductName
          >[0],
          'vi'
        ),
        ''
      );

      // Hostile options and hostile locale
      const validTv: ProductDisplayTitleInput = {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
      };
      for (const badOpts of [
        revokedObj,
        new Date(),
        new Map(),
        ['tvs'],
      ] as unknown[]) {
        assert.equal(
          formatProductDisplayTitle(
            validTv,
            revokedObj as unknown as string,
            badOpts as FormatProductDisplayTitleOptions
          ),
          formatProductDisplayTitle(validTv, 'vi')
        );
        assert.deepEqual(
          buildLocalizedDisplayNames(
            validTv,
            badOpts as FormatProductDisplayTitleOptions
          ),
          buildLocalizedDisplayNames(validTv)
        );
      }
      assert.equal(
        localizedDealProductName(
          {
            productName: 'Fallback Deal',
            displayNames: revokedObj as unknown as Record<'vi', string>,
          },
          Symbol('locale') as unknown as string
        ),
        'Fallback Deal'
      );
    });
  });

  describe('throwing getters on product, nested specs, options, and deal', () => {
    it('never throws when any own getter throws and still formats surviving fields', () => {
      const throwingProduct: Record<string, unknown> = {};
      const fields = [
        'name',
        'brand',
        'model',
        'slug',
        'category_slug',
        'screen_size_inch',
        'ram_gb',
        'storage_gb',
        'has_5g',
        'metadata',
        'specifications',
      ];
      for (const field of fields) {
        defineRaw(throwingProduct, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`getter boom: ${field}`);
          },
        });
      }

      assert.equal(
        resolveDisplayTitleCategorySlug(
          throwingProduct as ProductDisplayTitleInput
        ),
        null
      );
      assert.equal(
        resolveTvScreenSizeInch(throwingProduct as ProductDisplayTitleInput),
        null
      );
      assert.equal(
        formatProductDisplayTitle(
          throwingProduct as ProductDisplayTitleInput,
          'vi'
        ),
        ''
      );
      assert.equal(
        buildLocalizedDisplayNames(throwingProduct as ProductDisplayTitleInput),
        undefined
      );
      assert.equal(
        withFormattedDisplayName(
          throwingProduct as ProductDisplayTitleInput,
          'en'
        ),
        throwingProduct
      );

      // Partial throwing getters: valid TV fields survive and withFormattedDisplayName skips unrelated throwing getter
      const partialThrowing: Record<string, unknown> = {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
        specifications: {
          display: {},
          custom_fields: {},
        },
      };
      defineRaw(partialThrowing, 'brokenExtra', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('unrelated getter boom');
        },
      });
      defineRaw(
        (partialThrowing.specifications as Record<string, unknown>)
          .display as object,
        'size_inch',
        {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('display.size_inch boom');
          },
        }
      );
      defineRaw(
        (partialThrowing.specifications as Record<string, unknown>)
          .custom_fields as object,
        'panel_tech',
        {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('custom_fields.panel_tech boom');
          },
        }
      );

      const expectedEn = formatProductDisplayTitle(
        {
          name: 'Samsung QA65QN70H',
          brand: 'Samsung',
          model: 'QA65QN70H',
          category_slug: 'tvs',
        },
        'en'
      );
      assert.equal(
        formatProductDisplayTitle(
          partialThrowing as ProductDisplayTitleInput,
          'en'
        ),
        expectedEn
      );
      const formattedCopy = withFormattedDisplayName(
        partialThrowing as ProductDisplayTitleInput,
        'en'
      ) as Record<string, unknown>;
      assert.equal(formattedCopy.name, expectedEn);
      assert.equal(Object.hasOwn(formattedCopy, 'brokenExtra'), false);

      // Throwing getter on options.categorySlug and deal.displayNames
      const throwingOpts: Record<string, unknown> = {};
      defineRaw(throwingOpts, 'categorySlug', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('categorySlug boom');
        },
      });
      assert.equal(
        formatProductDisplayTitle(
          { name: 'Plain Item' },
          'en',
          throwingOpts as FormatProductDisplayTitleOptions
        ),
        'Plain Item'
      );

      const throwingDeal: Record<string, unknown> = {
        productName: 'Safe Fallback',
        displayNames: {},
      };
      defineRaw(throwingDeal.displayNames as object, 'vi', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('displayNames.vi boom');
        },
      });
      assert.equal(
        localizedDealProductName(
          throwingDeal as Parameters<typeof localizedDealProductName>[0],
          'vi'
        ),
        'Safe Fallback'
      );
    });
  });

  describe('Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype fields and get/set descriptors across vi, en, and cs', () => {
      const cleanTv: ProductDisplayTitleInput = {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
      };
      const expectedVi = formatProductDisplayTitle(cleanTv, 'vi');
      const expectedEn = formatProductDisplayTitle(cleanTv, 'en');
      const expectedCs = formatProductDisplayTitle(cleanTv, 'cs');

      const pollutions: ReadonlyArray<readonly [string, PropertyDescriptor]> = [
        [
          'get',
          {
            value: () => 'POLLUTED_GET',
            writable: true,
            configurable: true,
          },
        ],
        [
          'set',
          {
            value: () => {
              throw new Error('POLLUTED_SET_INVOKED');
            },
            writable: true,
            configurable: true,
          },
        ],
        [
          'name',
          { value: 'Polluted Name', writable: true, configurable: true },
        ],
        [
          'brand',
          { value: 'PollutedBrand', writable: true, configurable: true },
        ],
        ['model', { value: 'POLLUTED-99', writable: true, configurable: true }],
        ['category_slug', { value: 'tvs', writable: true, configurable: true }],
        ['categorySlug', { value: 'tvs', writable: true, configurable: true }],
        ['screen_size_inch', { value: 98, writable: true, configurable: true }],
        [
          'specifications',
          {
            value: {
              category_slug: 'tvs',
              custom_fields: { panel_tech: 'OLED', resolution: '8K' },
              display: { size_inch: 98, resolution: '8K' },
            },
            writable: true,
            configurable: true,
          },
        ],
        [
          'metadata',
          {
            value: {
              category_slug: 'tvs',
              term_months: 36,
              custom_fields: { panel_tech: 'OLED' },
            },
            writable: true,
            configurable: true,
          },
        ],
        [
          'custom_fields',
          {
            value: { panel_tech: 'OLED', resolution: '8K' },
            writable: true,
            configurable: true,
          },
        ],
        [
          'displayNames',
          {
            value: { vi: 'Polluted VI', en: 'Polluted EN', cs: 'Polluted CS' },
            writable: true,
            configurable: true,
          },
        ],
        [
          'productName',
          { value: 'Polluted Deal', writable: true, configurable: true },
        ],
        ['vi', { value: 'Polluted VI', writable: true, configurable: true }],
        ['en', { value: 'Polluted EN', writable: true, configurable: true }],
        ['cs', { value: 'Polluted CS', writable: true, configurable: true }],
      ];

      withPollutedObjectPrototype(pollutions, () => {
        // Empty object must NOT inherit polluted category_slug, name, brand, or specs
        assert.equal(resolveDisplayTitleCategorySlug({}), null);
        assert.equal(resolveTvScreenSizeInch({}), null);
        assert.equal(formatProductDisplayTitle({}, 'vi'), '');
        assert.equal(formatProductDisplayTitle({}, 'en'), '');
        assert.equal(formatProductDisplayTitle({}, 'cs'), '');
        assert.equal(buildLocalizedDisplayNames({}), undefined);
        assert.equal(
          localizedDealProductName(
            {} as Parameters<typeof localizedDealProductName>[0],
            'vi'
          ),
          ''
        );

        // Clean TV must keep exact outputs across vi, en, and cs
        assert.equal(formatProductDisplayTitle(cleanTv, 'vi'), expectedVi);
        assert.equal(formatProductDisplayTitle(cleanTv, 'en'), expectedEn);
        assert.equal(formatProductDisplayTitle(cleanTv, 'cs'), expectedCs);

        const localized = buildLocalizedDisplayNames(cleanTv);
        assert.deepEqual(localized, {
          vi: expectedVi,
          en: expectedEn,
          cs: expectedCs,
        });

        const updated = withFormattedDisplayName(cleanTv, 'en');
        assert.equal(updated.name, expectedEn);

        // Null-prototype product preserves null prototype in withFormattedDisplayName
        const nullProtoTv = Object.assign(
          Object.create(null) as Record<string, unknown>,
          cleanTv
        ) as ProductDisplayTitleInput;
        const updatedNullProto = withFormattedDisplayName(nullProtoTv, 'cs');
        assert.equal(Object.getPrototypeOf(updatedNullProto), null);
        assert.equal(updatedNullProto.name, expectedCs);
      });
    });
  });

  describe('sparse array guards (zero hole scanning)', () => {
    it('never scans holes when massive sparse arrays appear in product, options, custom_fields, or deal', () => {
      const watch = createHoleWatch();

      const makeSparse = (): unknown[] => {
        const arr = new Array<unknown>(10_000_000);
        arr[0] = 'OLED';
        arr[9_999_999] = '4K';
        return watch.track(arr);
      };

      const sparseProduct = makeSparse();
      assert.equal(
        formatProductDisplayTitle(
          sparseProduct as unknown as ProductDisplayTitleInput,
          'en'
        ),
        ''
      );
      assert.equal(
        buildLocalizedDisplayNames(
          sparseProduct as unknown as ProductDisplayTitleInput
        ),
        undefined
      );
      assert.equal(
        withFormattedDisplayName(
          sparseProduct as unknown as ProductDisplayTitleInput,
          'vi'
        ),
        sparseProduct
      );
      assert.equal(
        localizedDealProductName(
          sparseProduct as unknown as Parameters<
            typeof localizedDealProductName
          >[0],
          'en'
        ),
        ''
      );

      // Sparse arrays inside specifications.custom_fields and metadata.custom_fields and unrelated product properties
      const sparseTags = makeSparse();
      const sparseFeatures = makeSparse();
      const sparseExtra = makeSparse();
      const sparseOpts = makeSparse();
      const sparseDisplayNames = makeSparse();

      const productWithSparseFields = {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
        extraTags: sparseExtra,
        specifications: {
          category_slug: 'tvs',
          custom_fields: {
            tags: sparseTags,
            resolution: '4K',
          },
        },
        metadata: {
          custom_fields: {
            features: sparseFeatures,
          },
        },
      };

      const titleVi = formatProductDisplayTitle(
        productWithSparseFields,
        'vi',
        sparseOpts as unknown as FormatProductDisplayTitleOptions
      );
      assert.ok(titleVi.includes('Samsung'));
      const names = buildLocalizedDisplayNames(productWithSparseFields);
      assert.ok(names && names.vi && names.en && names.cs);
      const copied = withFormattedDisplayName(productWithSparseFields, 'en');
      assert.equal(copied.extraTags, sparseExtra);

      assert.equal(
        localizedDealProductName(
          {
            productName: 'Deal Fallback',
            displayNames: sparseDisplayNames as unknown as Record<'vi', string>,
          },
          'vi'
        ),
        'Deal Fallback'
      );

      watch.assertNoHoleScan();
    });
  });

  describe('bounded input lengths and lone UTF-16 surrogate sanitization', () => {
    it('bounds huge inputs and strips lone UTF-16 surrogates while preserving valid emoji pairs', () => {
      const huge = 'X'.repeat(50_000);
      const unsupportedHuge = formatProductDisplayTitle(
        { name: huge, category_slug: 'smartphones' },
        'en'
      );
      assert.ok(unsupportedHuge.length <= 1_024);

      const tvHuge = formatProductDisplayTitle(
        {
          name: `Samsung ${'QLED '.repeat(10_000)}QA65QN70H`,
          brand: 'B'.repeat(50_000),
          model: 'M'.repeat(50_000),
          category_slug: 'tvs',
          specifications: {
            display: { resolution: 'R'.repeat(50_000) },
          },
        },
        'en'
      );
      assert.ok(tvHuge.length <= 2_048);

      assert.equal(inferTvInchFromModelCode('5'.repeat(50_000)), null);
      assert.equal(
        inferTvPanelTechFromModelCode('A'.repeat(50_000), 'B'.repeat(50_000)),
        ''
      );

      // Lone high, lone low, and reversed surrogates must be stripped everywhere
      const dirtyName = 'Sony \uD800Bravia\uDC00 \uDC00\uD800XR-55X90L';
      const dirtyBrand = 'So\uD800ny\uDC00';
      const dirtyProduct: ProductDisplayTitleInput = {
        name: dirtyName,
        brand: dirtyBrand,
        model: 'XR-55X90L\uD800',
        category_slug: 'tvs\uDC00',
        specifications: {
          display: { resolution: '4K\uD800' },
          custom_fields: { panel_tech: 'Mini LED\uDC00' },
        },
      };

      for (const loc of ['vi', 'en', 'cs'] as const) {
        const formatted = formatProductDisplayTitle(dirtyProduct, loc);
        assert.equal(LONE_SURROGATE_RE.test(formatted), false);
        assert.ok(formatted.includes('Sony'));
        assert.ok(formatted.includes('55'));
      }

      // Unsupported category name also strips lone surrogates
      const unsupportedDirty = formatProductDisplayTitle(
        { name: 'iPhone \uD80016\uDC00 Pro', category_slug: 'smartphones' },
        'en'
      );
      assert.equal(LONE_SURROGATE_RE.test(unsupportedDirty), false);
      assert.equal(unsupportedDirty, 'iPhone 16 Pro');

      // Deal product name & displayNames strip lone surrogates
      const dirtyDeal = localizedDealProductName(
        {
          productName: 'Fallback\uD800',
          displayNames: { vi: 'Tivi \uD800Sony\uDC00 55 inch' },
        },
        'vi'
      );
      assert.equal(LONE_SURROGATE_RE.test(dirtyDeal), false);
      assert.equal(dirtyDeal, 'Tivi Sony 55 inch');

      // Valid emoji surrogate pair at the 1024-code-unit boundary is never split into a lone surrogate
      const boundaryEmoji = `${'a'.repeat(1_023)}😀tail`;
      const slicedUnsupported = formatProductDisplayTitle(
        { name: boundaryEmoji, category_slug: 'smartphones' },
        'en'
      );
      assert.equal(LONE_SURROGATE_RE.test(slicedUnsupported), false);
      assert.equal(slicedUnsupported.length, 1_023);
    });
  });

  describe('NaN, Infinity, and -0 numeric spec guards across locales', () => {
    it('rejects NaN, Infinity, -Infinity, -0, 0, and negative numeric specs without leaking them into titles', () => {
      const badNumbers = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        -0,
        0,
        -55,
      ];

      for (const badNum of badNumbers) {
        const tv: ProductDisplayTitleInput = {
          name: 'Sony Bravia',
          brand: 'Sony',
          category_slug: 'tvs',
          screen_size_inch: badNum,
          specifications: {
            display: { size_inch: badNum },
            custom_fields: { screen_size_inch: badNum },
          },
        };
        assert.equal(resolveTvScreenSizeInch(tv), null);

        const ac: ProductDisplayTitleInput = {
          name: 'Daikin FTKB',
          brand: 'Daikin',
          category_slug: 'air-conditioners',
          specifications: {
            custom_fields: {
              hp_rating: badNum,
              btu: badNum,
              two_way: badNum,
            },
          },
        };
        const laptop: ProductDisplayTitleInput = {
          name: 'Dell XPS',
          brand: 'Dell',
          category_slug: 'laptops',
          ram_gb: badNum,
          storage_gb: badNum,
          specifications: {
            hardware: { ram_gb: badNum, storage_gb: badNum },
          },
        };
        const monitor: ProductDisplayTitleInput = {
          name: 'LG UltraGear',
          brand: 'LG',
          category_slug: 'monitors',
          screen_size_inch: badNum,
          specifications: {
            display: { size_inch: badNum, refresh_rate_hz: badNum },
          },
        };
        const vps: ProductDisplayTitleInput = {
          name: 'Vultr Cloud',
          brand: 'Vultr',
          category_slug: 'vps-hosting',
          specifications: {
            custom_fields: {
              vcpu: badNum,
              ram_gb: badNum,
              storage_gb: badNum,
            },
          },
        };

        for (const product of [tv, ac, laptop, monitor, vps]) {
          for (const loc of ['vi', 'en', 'cs'] as const) {
            const title = formatProductDisplayTitle(product, loc);
            assert.equal(/NaN|Infinity|-0/i.test(title), false);
            assert.ok(title.length > 0);
          }
        }
      }
    });
  });

  describe('vi, en, and cs formatting parity after hardening', () => {
    it('preserves exact localized output across vi, en, and cs for representative categories', () => {
      const tv: ProductDisplayTitleInput = {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
        specifications: {
          custom_fields: { resolution: '4K' },
        },
      };
      const tvNames = buildLocalizedDisplayNames(tv);
      assert.deepEqual(tvNames, {
        vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
        en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
        cs: 'Televize Samsung Neo QLED 4K 65" QA65QN70H',
      });

      const ac: ProductDisplayTitleInput = {
        name: 'Daikin FTKB25XVMV',
        brand: 'Daikin',
        model: 'FTKB25XVMV',
        category_slug: 'air-conditioners',
        specifications: {
          custom_fields: {
            inverter: true,
            hp_rating: 1,
            two_way: false,
          },
        },
      };
      const acNames = buildLocalizedDisplayNames(ac);
      assert.deepEqual(acNames, {
        vi: 'Điều hòa Daikin Inverter 1 HP FTKB25XVMV',
        en: 'Daikin Inverter 1 HP Air Conditioner FTKB25XVMV',
        cs: 'Klimatizace Daikin Inverter 1 HP FTKB25XVMV',
      });
    });
  });
});
