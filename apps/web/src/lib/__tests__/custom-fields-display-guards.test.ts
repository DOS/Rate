import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CustomFieldValue } from '@repo/shared-data/rules';
import {
  buildCustomFieldDisplayRows,
  buildCustomFieldExportRows,
  customFieldHigherIsBetter,
  customFieldLabel,
  customFieldsGroupHeading,
  customFieldsSectionEyebrow,
  formatCustomFieldEntry,
  humanizeCustomFieldKey,
  orderCustomFieldKeys,
} from '../custom-fields-display';
import { NBSP } from '../locale-format';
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

class CustomFieldsBox {
  size_inch = 27;
  curved = false;
}

describe('custom-fields-display guards (DOS/Rate#3169)', () => {
  it('stays client-safe, preserves vietnam-city-names import, and stays free of non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../custom-fields-display.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      src,
      /['"]node:/,
      'custom-fields-display.ts must not import node:*'
    );
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"][^'"]*server\/rate/,
      'custom-fields-display.ts must not import server/rate'
    );
    assert.match(
      src,
      /import\s*\{\s*localizeVietnamCityNames\s*\}\s*from\s*['"]\.\/vietnam-city-names['"]/,
      'custom-fields-display.ts must preserve localizeVietnamCityNames import'
    );
    assert.equal(
      src.includes('\u2014'),
      false,
      'custom-fields-display.ts must not contain em-dash'
    );
    assert.equal(
      src.includes('\u2013'),
      false,
      'custom-fields-display.ts must not contain en-dash'
    );
    assert.equal(
      src.includes('&mdash;'),
      false,
      'custom-fields-display.ts must not contain &mdash;'
    );
  });

  it('resists prototype pollution and throwing accessor traps on Object.prototype', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'key',
      'label',
      'value',
      'lang',
      'numericValue',
      'higherIsBetter',
      'text',
      'localized',
      'kind',
      'unit',
      'boolLabels',
      'enumMap',
      'vi',
      'en',
      'cs',
      'polluted',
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
      assert.equal(humanizeCustomFieldKey('usb_c_ports'), 'USB c ports');
      assert.equal(
        customFieldsSectionEyebrow('en'),
        'Category-specific specifications'
      );
      assert.equal(
        customFieldsGroupHeading('en', 'credit-cards'),
        'Card fees & rewards'
      );
      assert.equal(
        customFieldsGroupHeading('en', '__proto__'),
        'Category specifications'
      );
      assert.equal(
        customFieldsGroupHeading('en', 'constructor'),
        'Category specifications'
      );
      assert.equal(
        customFieldsGroupHeading('en', 'prototype'),
        'Category specifications'
      );

      assert.equal(customFieldLabel('size_inch', 'en'), 'Screen size');
      assert.equal(customFieldLabel('__proto__', 'en'), 'Proto');
      assert.equal(customFieldLabel('constructor', 'en'), 'Constructor');
      assert.equal(customFieldLabel('prototype', 'en'), 'Prototype');
      assert.equal(customFieldHigherIsBetter('size_inch'), true);
      assert.equal(customFieldHigherIsBetter('__proto__'), undefined);
      assert.equal(customFieldHigherIsBetter('constructor'), undefined);
      assert.equal(customFieldHigherIsBetter('prototype'), undefined);

      const orderedKeys = orderCustomFieldKeys(
        ['z_extra', 'curved', 'size_inch'],
        'monitors'
      );
      assert.equal(orderedKeys.length, 3);
      assert.equal(orderedKeys[0], 'size_inch');
      assert.equal(orderedKeys[1], 'curved');
      assert.equal(orderedKeys[2], 'z_extra');

      assert.equal(formatCustomFieldEntry('__proto__', 'bad', 'en'), null);
      assert.equal(formatCustomFieldEntry('constructor', 'bad', 'en'), null);
      assert.equal(formatCustomFieldEntry('prototype', 'bad', 'en'), null);

      const entryBool = formatCustomFieldEntry('two_way', true, 'en');
      assert.equal(entryBool?.value, '2-way (cooling & heating)');

      const entryVnd = formatCustomFieldEntry(
        'annual_fee_vnd',
        1_500_000,
        'en'
      );
      assert.equal(entryVnd?.value, '1,500,000 ₫');
      assert.equal(entryVnd?.numericValue, 1_500_000);
      assert.equal(entryVnd?.higherIsBetter, false);

      const entryPct = formatCustomFieldEntry('interest_rate_pct', 5.5, 'en');
      assert.equal(entryPct?.value, '5.5%/yr');

      const entryStar = formatCustomFieldEntry('energy_rating', '5 sao', 'en');
      assert.equal(entryStar?.value, '5 stars');
      assert.equal(entryStar?.numericValue, 5);

      const entryEnum = formatCustomFieldEntry(
        'amenities',
        ['wifi', 'parking'],
        'en'
      );
      assert.equal(entryEnum?.value, 'Wi-Fi, Parking');

      const entryEnumCsv = formatCustomFieldEntry(
        'amenities',
        'wifi, parking',
        'en'
      );
      assert.equal(entryEnumCsv?.value, 'Wi-Fi, Parking');

      const entryList = formatCustomFieldEntry(
        'filter_grades',
        ['HEPA H13', 'Carbon'],
        'vi'
      );
      assert.equal(entryList?.value, 'HEPA H13, Carbon');

      const entryCity = formatCustomFieldEntry(
        'datacenter_location',
        'Hà Nội',
        'en'
      );
      assert.equal(entryCity?.value, 'Hanoi');

      const entryStage = formatCustomFieldEntry('formula_stage', 'Số 2', 'en');
      assert.equal(entryStage?.value, 'Stage 2');

      const entryTenor = formatCustomFieldEntry(
        'tenor_label',
        '12 tháng',
        'en'
      );
      assert.equal(entryTenor?.value, '12 months');

      const hostile = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","size_inch":27,"curved":false}'
      ) as Record<string, unknown>;
      const rows = buildCustomFieldDisplayRows(hostile, 'monitors', 'en');
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.key, 'size_inch');
      assert.equal(rows[1]?.key, 'curved');
      const exportRows = buildCustomFieldExportRows(hostile, 'monitors', 'en');
      assert.equal(exportRows.length, 2);
      assert.equal(exportRows[0]?.[0], 'Category specifications');
      assert.equal(exportRows[0]?.[1], 'Screen size');
      assert.equal(exportRows[0]?.[2], '27 inch');
      assert.equal(exportRows[1]?.[0], 'Category specifications');
      assert.equal(exportRows[1]?.[1], 'Screen curvature');
      assert.equal(exportRows[1]?.[2], 'Flat');
    } finally {
      for (const key of pollutedKeys) {
        const prev = saved.get(key);
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  });

  it('rejects revoked Proxies and non-plain instances without throwing', () => {
    const revObj = Proxy.revocable<Record<string, unknown>>(
      { size_inch: 27 },
      {}
    );
    revObj.revoke();
    const revArr = Proxy.revocable<string[]>(['size_inch', 'curved'], {});
    revArr.revoke();

    assert.deepEqual(
      buildCustomFieldDisplayRows(
        revObj.proxy as unknown as Record<string, unknown>,
        'monitors',
        'en'
      ),
      []
    );
    assert.deepEqual(
      buildCustomFieldExportRows(
        revObj.proxy as unknown as Record<string, unknown>,
        'monitors',
        'en'
      ),
      []
    );
    assert.deepEqual(
      buildCustomFieldDisplayRows(
        new CustomFieldsBox() as unknown as Record<string, unknown>,
        'monitors',
        'en'
      ),
      []
    );
    assert.deepEqual(
      buildCustomFieldDisplayRows(
        new Date() as unknown as Record<string, unknown>,
        'monitors',
        'en'
      ),
      []
    );
    assert.deepEqual(
      buildCustomFieldDisplayRows(
        new Map([['size_inch', 27]]) as unknown as Record<string, unknown>,
        'monitors',
        'en'
      ),
      []
    );

    assert.deepEqual(
      orderCustomFieldKeys(
        revArr.proxy as unknown as Iterable<string>,
        'monitors'
      ),
      []
    );
    assert.deepEqual(
      orderCustomFieldKeys(
        revObj.proxy as unknown as Iterable<string>,
        'monitors'
      ),
      []
    );

    assert.equal(
      formatCustomFieldEntry(revObj.proxy as unknown as string, 27, 'en'),
      null
    );
    assert.equal(
      formatCustomFieldEntry(
        'amenities',
        revArr.proxy as unknown as CustomFieldValue,
        'en'
      ),
      null
    );
    assert.equal(
      formatCustomFieldEntry(
        'filter_grades',
        revArr.proxy as unknown as CustomFieldValue,
        'en'
      ),
      null
    );
    assert.equal(
      formatCustomFieldEntry(
        'size_inch',
        new CustomFieldsBox() as unknown as CustomFieldValue,
        'en'
      ),
      null
    );
    assert.equal(
      formatCustomFieldEntry('size_inch', 27, revObj.proxy as unknown as string)
        ?.value,
      '27 inch'
    );

    assert.equal(humanizeCustomFieldKey(revObj.proxy as unknown as string), '');
    assert.equal(customFieldLabel(revObj.proxy as unknown as string, 'en'), '');
    assert.equal(
      customFieldHigherIsBetter(revObj.proxy as unknown as string),
      undefined
    );
    assert.equal(
      customFieldsGroupHeading(
        revObj.proxy as unknown as string,
        revObj.proxy as unknown as string
      ),
      'Thông số đặc trưng'
    );
    assert.equal(
      customFieldsSectionEyebrow(revObj.proxy as unknown as string),
      'Thông số theo từng danh mục'
    );
  });

  it('survives throwing own getters on objects, arrays, and iterables', () => {
    const objWithThrowingGetter: Record<string, unknown> = { size_inch: 27 };
    defineRaw(objWithThrowingGetter, 'curved', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('curved getter boom');
      },
    });
    const rows = buildCustomFieldDisplayRows(
      objWithThrowingGetter,
      'monitors',
      'en'
    );
    assert.deepEqual(
      rows.map((r) => r.key),
      ['size_inch']
    );

    const arrWithThrowingGetter: string[] = ['placeholder', 'wifi'];
    defineRaw(arrWithThrowingGetter, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('index 0 boom');
      },
    });
    assert.equal(
      formatCustomFieldEntry('amenities', arrWithThrowingGetter, 'en')?.value,
      'Wi-Fi'
    );
    assert.equal(
      formatCustomFieldEntry('filter_grades', arrWithThrowingGetter, 'en')
        ?.value,
      'wifi'
    );
    assert.deepEqual(orderCustomFieldKeys(arrWithThrowingGetter, 'monitors'), [
      'wifi',
    ]);

    const throwingIterable: Iterable<string> = {
      [Symbol.iterator]() {
        return {
          next() {
            throw new Error('iterator next boom');
          },
        };
      },
    };
    assert.deepEqual(orderCustomFieldKeys(throwingIterable, 'monitors'), []);
  });

  it('iterates huge sparse arrays via dense own-index keys without scanning holes', () => {
    const watch = createHoleWatch();

    const sparseKeys = new Array<string>(10_000_000);
    sparseKeys[0] = 'curved';
    sparseKeys[9_999_999] = 'size_inch';
    const ordered = orderCustomFieldKeys(watch.track(sparseKeys), 'monitors');
    assert.deepEqual(ordered, ['size_inch', 'curved']);

    const sparseEnum = new Array<string>(10_000_000);
    sparseEnum[0] = 'wifi';
    sparseEnum[9_999_999] = 'parking';
    const enumRow = formatCustomFieldEntry(
      'amenities',
      watch.track(sparseEnum),
      'en'
    );
    assert.equal(enumRow?.value, 'Wi-Fi, Parking');

    const sparseList = new Array<string>(10_000_000);
    sparseList[0] = 'HEPA H13';
    sparseList[9_999_999] = 'Carbon';
    const listRow = formatCustomFieldEntry(
      'filter_grades',
      watch.track(sparseList),
      'vi'
    );
    assert.equal(listRow?.value, 'HEPA H13, Carbon');

    watch.assertNoHoleScan();
  });

  it('guards -0, NaN, Infinity, -Infinity, and non-decimal radix strings', () => {
    const negZeroVnd = formatCustomFieldEntry('annual_fee_vnd', -0, 'en');
    assert.equal(negZeroVnd?.value, '0 ₫');
    assert.equal(Object.is(negZeroVnd?.numericValue, 0), true);

    const tinyNegVnd = formatCustomFieldEntry('annual_fee_vnd', -0.1, 'en');
    assert.equal(tinyNegVnd?.value, '0 ₫');

    const negZeroPct = formatCustomFieldEntry('cashback_rate_pct', -0, 'en');
    assert.equal(negZeroPct?.value, '0%');
    assert.equal(Object.is(negZeroPct?.numericValue, 0), true);

    const negZeroStrPct = formatCustomFieldEntry(
      'cashback_rate_pct',
      '-0',
      'en'
    );
    assert.equal(negZeroStrPct?.value, '0%');
    assert.equal(Object.is(negZeroStrPct?.numericValue, 0), true);

    const negZeroNum = formatCustomFieldEntry('size_inch', -0, 'en');
    assert.equal(negZeroNum?.value, '0 inch');
    assert.equal(Object.is(negZeroNum?.numericValue, 0), true);

    const negZeroGeneric = formatCustomFieldEntry('custom_metric', -0, 'vi');
    assert.equal(negZeroGeneric?.value, '0');

    const negZeroAge = formatCustomFieldEntry('age_range_months', -0, 'en');
    assert.equal(negZeroAge?.value, '0 months');

    for (const badNum of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      assert.equal(
        formatCustomFieldEntry('annual_fee_vnd', badNum, 'en'),
        null
      );
      assert.equal(formatCustomFieldEntry('size_inch', badNum, 'en'), null);
      assert.equal(formatCustomFieldEntry('energy_rating', badNum, 'en'), null);
      assert.equal(formatCustomFieldEntry('custom_metric', badNum, 'en'), null);
    }

    assert.equal(formatCustomFieldEntry('energy_rating', 0, 'en')?.value, '0');
    assert.equal(formatCustomFieldEntry('energy_rating', -0, 'en')?.value, '0');

    // Non-decimal radix / scientific strings must not be coerced as numeric VND or percent.
    for (const radixStr of ['0x10', '0o10', '0b10', '1e5']) {
      const vndRow = formatCustomFieldEntry('annual_fee_vnd', radixStr, 'en');
      assert.equal(vndRow?.numericValue, undefined);
      assert.equal(vndRow?.value, radixStr);

      const pctRow = formatCustomFieldEntry(
        'cashback_rate_pct',
        radixStr,
        'en'
      );
      assert.equal(pctRow?.numericValue, undefined);
      assert.equal(pctRow?.value, radixStr);
    }
  });

  it('sanitizes lone UTF-16 surrogates while preserving valid surrogate pairs', () => {
    const emoji = '\uD83D\uDCF1';

    const humanized = humanizeCustomFieldKey(
      `\uD800custom_field\uDC00_${emoji}`
    );
    assert.equal(LONE_SURROGATE_RE.test(humanized), false);
    assert.equal(humanized, `Custom field ${emoji}`);

    const label = customFieldLabel('\uD800size_inch\uDC00', '\uD800en\uDC00');
    assert.equal(LONE_SURROGATE_RE.test(label), false);
    assert.equal(label, 'Screen size');

    const heading = customFieldsGroupHeading(
      '\uD800en\uDC00',
      '\uD800credit-cards\uDC00'
    );
    assert.equal(LONE_SURROGATE_RE.test(heading), false);
    assert.equal(heading, 'Card fees & rewards');

    const eyebrow = customFieldsSectionEyebrow('\uD800cs\uDC00');
    assert.equal(LONE_SURROGATE_RE.test(eyebrow), false);
    assert.equal(eyebrow, 'Parametry podle kategorie');

    const ordered = orderCustomFieldKeys(
      ['\uD800curved\uDC00', '\uD800size_inch\uDC00'],
      '\uD800monitors\uDC00'
    );
    assert.deepEqual(ordered, ['size_inch', 'curved']);

    const entry = formatCustomFieldEntry(
      '\uD800serving_size\uDC00',
      `\uD8002 capsules\uDC00 ${emoji}`,
      '\uD800vi\uDC00'
    );
    assert.ok(entry);
    assert.equal(LONE_SURROGATE_RE.test(entry.value), false);
    assert.equal(entry.value, `2 capsules ${emoji}`);
    assert.equal(entry.lang, 'en');

    const enumEntry = formatCustomFieldEntry(
      'amenities',
      ['\uD800wifi\uDC00', `\uD800Custom ${emoji}\uDC00`],
      'en'
    );
    assert.ok(enumEntry);
    assert.equal(LONE_SURROGATE_RE.test(enumEntry.value), false);
    assert.equal(enumEntry.value, `Wi-Fi, Custom ${emoji}`);

    assert.equal(customFieldHigherIsBetter('\uD800size_inch\uDC00'), true);
  });

  it('keeps regex matching stateless across consecutive calls', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(
        formatCustomFieldEntry('energy_rating', '5 sao', 'cs')?.value,
        `5${NBSP}hvězdiček`
      );
      assert.equal(
        formatCustomFieldEntry('formula_stage', 'Số 3', 'en')?.value,
        'Stage 3'
      );
      assert.equal(
        formatCustomFieldEntry('age_range_months', '0-6 tháng', 'en')?.value,
        '0-6 months'
      );
      assert.equal(
        formatCustomFieldEntry('age_range_months', '12 tháng', 'cs')?.value,
        `12${NBSP}měsíců`
      );
      assert.equal(
        formatCustomFieldEntry('bandwidth', 'Unlimited (1Gbps)', 'vi')?.value,
        'Không giới hạn (1Gbps)'
      );
      assert.equal(
        formatCustomFieldEntry('tenor_label', '12 tháng', 'en')?.value,
        '12 months'
      );
      assert.equal(
        formatCustomFieldEntry('duration', '2 tuần', 'en')?.value,
        '2 weeks'
      );
      assert.equal(
        formatCustomFieldEntry('duration', '7 ngày', 'en')?.value,
        '7 days'
      );
      assert.equal(
        formatCustomFieldEntry('serving_size', '2 capsules daily', 'vi')?.lang,
        'en'
      );
    }
  });
});
