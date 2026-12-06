import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CS_GLOSSARY,
  applyCsGlossary,
  csSpecLeftovers,
  localizeCsSpecText,
} from '../spec-localizer-cs';
import {
  CS_EXTRA_EARLY_PHRASES,
  CS_EXTRA_EARLY_RULES,
  CS_EXTRA_LATE_PHRASES,
  CS_EXTRA_LATE_RULES,
  CS_EXTRA_TECHNICAL_WORDS,
} from '../spec-localizer-cs-extra';
import { localizeVariantLabel } from '../variant-label-locale';
import { localizeVietnamCityNames } from '../vietnam-city-names';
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

class CustomTextBox {
  value = 'Hà Nội';
  toString() {
    return this.value;
  }
}

describe('cs spec-localizer, city-names, and variant-label guards (DOS/Rate#3171)', () => {
  it('keeps zero node:* imports, server-side glossary separation, and zero non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../spec-localizer-cs.ts',
      '../spec-localizer-cs-extra.ts',
      '../vietnam-city-names.ts',
      '../variant-label-locale.ts',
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

    const extraSrc = readFileSync(
      path.resolve(dir, '../spec-localizer-cs-extra.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      extraSrc,
      /\bspec-localizer-cs['"]/,
      'spec-localizer-cs-extra.ts must not circularly import spec-localizer-cs.ts'
    );
    const citySrc = readFileSync(
      path.resolve(dir, '../vietnam-city-names.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      citySrc,
      /\bplace-details['"]/,
      'vietnam-city-names.ts must stay decoupled from place-details.ts'
    );
    const variantSrc = readFileSync(
      path.resolve(dir, '../variant-label-locale.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      variantSrc,
      /\bspec-localizer-cs/,
      'variant-label-locale.ts must not import server-side Czech glossary'
    );
  });

  it('preserves exported glossary tables and resists Object.prototype pollution traps', () => {
    assert.ok(CS_GLOSSARY.length > 100);
    assert.ok(CS_EXTRA_EARLY_PHRASES.length > 50);
    assert.ok(CS_EXTRA_EARLY_RULES.length > 10);
    assert.ok(CS_EXTRA_LATE_PHRASES.length > 10);
    assert.ok(CS_EXTRA_LATE_RULES.length > 10);
    assert.ok(CS_EXTRA_TECHNICAL_WORDS.length > 10);

    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'en',
      'cs',
      'vi',
      're',
      'january',
      'october',
      'september',
      'leden',
      'červenec',
      'vietnam',
      'india',
      'căn hộ studio',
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
      assert.equal(
        applyCsGlossary('Released 2026, October 23'),
        'Vydáno 23. října 2026'
      );
      assert.equal(
        localizeCsSpecText('Released 2026, October 23'),
        'Vydáno 23. října 2026'
      );
      assert.equal(
        localizeCsSpecText('Launched in Vietnam in 2025, September'),
        'Uvedeno ve Vietnamu v září 2025'
      );
      assert.equal(localizeCsSpecText('31 Červenec 2033'), '31. července 2033');
      assert.equal(
        localizeCsSpecText('163.44 x 78.27 x 8.65 mm (Đen, Tím)'),
        '163.44 x 78.27 x 8.65 mm (Černá, Fialová)'
      );
      assert.deepEqual(csSpecLeftovers('inner display, Dung lượng'), [
        'vi',
        'inner',
        'display',
      ]);
      assert.deepEqual(csSpecLeftovers('__proto__'), ['proto']);
      assert.deepEqual(csSpecLeftovers('constructor'), ['constructor']);
      assert.deepEqual(csSpecLeftovers('prototype'), ['prototype']);
      assert.equal(localizeCsSpecText('__proto__'), null);
      assert.equal(localizeCsSpecText('constructor'), null);
      assert.equal(localizeCsSpecText('prototype'), null);

      assert.equal(
        localizeVietnamCityNames('Hà Nội / TP.HCM', 'en'),
        'Hanoi / Ho Chi Minh City'
      );
      assert.equal(
        localizeVietnamCityNames('Hà Nội / TP.HCM', 'cs'),
        'Hanoj / Ho Či Minovo Město'
      );
      assert.equal(localizeVietnamCityNames('__proto__', 'en'), '__proto__');
      assert.equal(
        localizeVietnamCityNames('constructor', 'cs'),
        'constructor'
      );
      assert.equal(localizeVietnamCityNames('Hà Nội', '__proto__'), 'Hà Nội');

      assert.equal(
        localizeVariantLabel('Căn hộ Studio', 'en'),
        'Studio apartment'
      );
      assert.equal(localizeVariantLabel('Căn hộ Studio', 'cs'), 'Garsoniéra');
      assert.equal(
        localizeVariantLabel('Căn hộ 2 phòng ngủ', 'en'),
        '2-bedroom apartment'
      );
      assert.equal(
        localizeVariantLabel('Căn hộ 1 phòng ngủ', 'cs'),
        'Byt s 1 ložnicí'
      );
      assert.equal(
        localizeVariantLabel('Căn hộ 3 phòng ngủ', 'cs'),
        'Byt s 3 ložnicemi'
      );
      assert.equal(localizeVariantLabel('12 tháng', 'en'), '12 months');
      assert.equal(
        localizeVariantLabel('VPS B (1.5GB)', 'cs'),
        'VPS B (1,5GB)'
      );
      assert.equal(localizeVariantLabel('__proto__', 'en'), '__proto__');
      assert.equal(localizeVariantLabel('constructor', 'en'), 'constructor');
      assert.equal(localizeVariantLabel('prototype', 'cs'), 'prototype');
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
  });

  it('rejects revoked Proxies, non-plain instances, and throwing-getter objects without throwing', () => {
    const revObj = Proxy.revocable<Record<string, unknown>>(
      { text: 'Hà Nội' },
      {}
    );
    revObj.revoke();
    const revArr = Proxy.revocable<string[]>(['Hà Nội'], {});
    revArr.revoke();

    const throwingObj = {};
    defineRaw(throwingObj, 'toString', {
      enumerable: true,
      get() {
        throw new Error('toString getter boom');
      },
    });
    defineRaw(throwingObj, 'valueOf', {
      enumerable: true,
      get() {
        throw new Error('valueOf getter boom');
      },
    });

    const invalidInputs: unknown[] = [
      null,
      undefined,
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      true,
      revObj.proxy,
      revArr.proxy,
      new Date(),
      new Map(),
      new CustomTextBox(),
      throwingObj,
    ];

    for (const bad of invalidInputs) {
      assert.equal(applyCsGlossary(bad as string), '');
      assert.equal(localizeCsSpecText(bad as string), null);
      assert.deepEqual(csSpecLeftovers(bad as string), []);
      assert.equal(localizeVietnamCityNames(bad as string, 'en'), '');
      assert.equal(localizeVietnamCityNames('Hà Nội', bad as string), 'Hà Nội');
      assert.equal(localizeVariantLabel(bad as string, 'en'), '');
      assert.equal(
        localizeVariantLabel('Căn hộ Studio', bad as string),
        'Căn hộ Studio'
      );
    }
  });

  it('rejects huge sparse arrays without scanning holes', () => {
    const watch = createHoleWatch();
    const huge = new Array<string>(10_000_000);
    huge[0] = 'Hà Nội';
    huge[9_999_999] = 'Căn hộ Studio';
    const tracked = watch.track(huge);

    assert.equal(applyCsGlossary(tracked as unknown as string), '');
    assert.equal(localizeCsSpecText(tracked as unknown as string), null);
    assert.deepEqual(csSpecLeftovers(tracked as unknown as string), []);
    assert.equal(
      localizeVietnamCityNames(tracked as unknown as string, 'en'),
      ''
    );
    assert.equal(
      localizeVietnamCityNames('Hà Nội', tracked as unknown as string),
      'Hà Nội'
    );
    assert.equal(localizeVariantLabel(tracked as unknown as string, 'cs'), '');
    assert.equal(
      localizeVariantLabel('Căn hộ Studio', tracked as unknown as string),
      'Căn hộ Studio'
    );
    watch.assertNoHoleScan();
  });

  it('sanitizes lone UTF-16 surrogates while preserving valid surrogate pairs', () => {
    const emoji = '\uD83D\uDCF1';

    const csOut = localizeCsSpecText(
      `\uD800Released 2026, October 23\uDC00 ${emoji}`
    );
    assert.equal(csOut, `Vydáno 23. října 2026 ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(csOut ?? ''), false);

    const glossaryOut = applyCsGlossary(`\uD80045W có dây\uDC00 ${emoji}`);
    assert.equal(glossaryOut, `45W kabelem ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(glossaryOut), false);

    assert.deepEqual(csSpecLeftovers(`\uD800inner display\uDC00 ${emoji}`), [
      'inner',
      'display',
    ]);

    const cityEn = localizeVietnamCityNames(
      `\uD800Hà Nội / TP.HCM\uDC00 ${emoji}`,
      '\uD800en\uDC00'
    );
    assert.equal(cityEn, `Hanoi / Ho Chi Minh City ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(cityEn), false);

    const cityVi = localizeVietnamCityNames(
      `\uD800Hà Nội\uDC00 ${emoji}`,
      '\uD800vi\uDC00'
    );
    assert.equal(cityVi, `Hà Nội ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(cityVi), false);

    const variantEn = localizeVariantLabel(
      `\uD800Căn hộ Studio\uDC00`,
      '\uD800en\uDC00'
    );
    assert.equal(variantEn, 'Studio apartment');
    assert.equal(LONE_SURROGATE_RE.test(variantEn), false);

    const variantVi = localizeVariantLabel(
      `\uD800VPS B (1.5GB)\uDC00 ${emoji}`,
      'vi'
    );
    assert.equal(variantVi, `VPS B (1.5GB) ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(variantVi), false);

    const variantCs = localizeVariantLabel(
      `\uD800VPS B (1.5GB)\uDC00 ${emoji}`,
      '\uD800cs\uDC00'
    );
    assert.equal(variantCs, `VPS B (1,5GB) ${emoji}`);
    assert.equal(LONE_SURROGATE_RE.test(variantCs), false);
  });

  it('keeps regex matching stateless across consecutive calls', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(
        localizeCsSpecText('Released 2026, October 23'),
        'Vydáno 23. října 2026'
      );
      assert.equal(
        localizeCsSpecText('Launched in Vietnam in 2025, September'),
        'Uvedeno ve Vietnamu v září 2025'
      );
      assert.equal(localizeCsSpecText('31 Červenec 2033'), '31. července 2033');
      assert.deepEqual(csSpecLeftovers('Chính hãng, khung nhom, unknown'), [
        'vi',
        'vi',
        'vi',
        'khung',
        'nhom',
        'unknown',
      ]);
      assert.equal(
        localizeVietnamCityNames('Hà Nội / TP.HCM / Đà Nẵng', 'cs'),
        'Hanoj / Ho Či Minovo Město / Da Nang'
      );
      assert.equal(
        localizeVariantLabel('Căn hộ 2 phòng ngủ', 'cs'),
        'Byt s 2 ložnicemi'
      );
      assert.equal(
        localizeVariantLabel('Căn hộ 0 phòng ngủ', 'en'),
        '0-bedroom apartment'
      );
    }
  });
});
