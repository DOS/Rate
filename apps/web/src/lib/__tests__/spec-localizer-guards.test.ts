import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SpecGroupKey } from '@repo/shared-data/rules';
import { localizeColorName, localizeColorNames } from '../color-names';
import {
  applyRecurringViToEn,
  localizeKeySpecText,
  stripSourceMarkup,
} from '../key-spec-text';
import {
  detectRearCameraRole,
  formatRearCameraLabel,
  getSpecUiDictionary,
  localizeSpecValue,
  localizeStoredVndAmounts,
  localizedSpecValue,
  normalizeStorageExpansion,
  specGroupHeading,
  specSectionBadge,
  untranslatedViWords,
  type SpecUiDictionary,
} from '../spec-localizer';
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

class CustomOptions {
  nonRetail = true;
}

class CustomUiDict {
  sectionBadge = 'Standardized specs';
  cellularNo5gGroup = 'Cellular network';
  groups = { display: 'Display' };
}

describe('spec-localizer, color-names, and key-spec-text guards (DOS/Rate#3144)', () => {
  it('stays client-safe, decoupled for bundle budget, and free of non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../spec-localizer.ts',
      '../color-names.ts',
      '../key-spec-text.ts',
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

    const keySpecSrc = readFileSync(
      path.resolve(dir, '../key-spec-text.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      keySpecSrc,
      /\bspec-localizer(?:-cs)?['"]/,
      'key-spec-text.ts must stay decoupled from spec-localizer.ts'
    );
  });

  it('resists prototype pollution and throwing accessor traps on Object.prototype', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'nonRetail',
      'sectionBadge',
      'cellularNo5gGroup',
      'groups',
      'display',
      'cellular',
      'text',
      'lang',
      'en',
      'cs',
      'january',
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
      const enUi = getSpecUiDictionary('en', {});
      assert.equal(enUi.groups.availability, 'Availability & MSRP');
      const enNonRetail = getSpecUiDictionary('en', { nonRetail: true });
      assert.equal(enNonRetail.groups.availability, 'Operating status');

      assert.equal(specGroupHeading(enUi, 'display'), 'Display & panel');
      assert.equal(
        specGroupHeading(enUi, 'cellular', false),
        'Cellular network'
      );
      assert.equal(specGroupHeading(enUi, '__proto__' as SpecGroupKey), '');
      assert.equal(specGroupHeading(enUi, 'constructor' as SpecGroupKey), '');
      assert.equal(specGroupHeading(enUi, 'prototype' as SpecGroupKey), '');
      assert.equal(specSectionBadge(enUi, 3), '3 spec groups');

      assert.equal(localizeColorName('Đen', 'en'), 'Black');
      assert.equal(
        localizeColorName('Vàng Hồng Titan', 'en'),
        'Rose Gold Titanium'
      );
      assert.deepEqual(
        localizeColorNames(['Đen Graphite', 'Xanh Da Trời'], 'en'),
        ['Black Graphite', 'Sky Blue']
      );

      assert.equal(
        applyRecurringViToEn('45W có dây, 20W không dây'),
        '45W wired, 20W wireless'
      );
      assert.equal(
        stripSourceMarkup('Available ([link-removed]: "Hiện có sẵn")'),
        'Available'
      );
      assert.deepEqual(localizeKeySpecText('45W có dây', 'en'), {
        text: '45W wired',
      });
      assert.deepEqual(localizeKeySpecText('Chính hãng', 'en'), {
        text: 'Chính hãng',
        lang: 'vi',
      });

      assert.deepEqual(untranslatedViWords('Wireless fast charging'), [
        'fast',
        'charging',
      ]);
      assert.equal(
        localizeStoredVndAmounts('22.990.000₫ (VN/A)', 'en'),
        '22,990,000 ₫ (VN/A)'
      );
      assert.equal(normalizeStorageExpansion('No'), 'No card slot');
      assert.equal(localizeSpecValue('January 2026', 'vi'), 'Tháng 01/2026');
      assert.equal(localizeSpecValue('__proto__', 'en'), '-');
      assert.equal(localizeSpecValue('constructor', 'en'), '-');
      assert.equal(localizeSpecValue('prototype', 'en'), '-');
      assert.deepEqual(localizedSpecValue('45W có dây', 'en'), {
        text: '45W wired',
      });
      assert.equal(
        detectRearCameraRole('10 MP, f/2.4, 67mm (telephoto)'),
        'telephoto'
      );
      assert.equal(
        formatRearCameraLabel(2, '10 MP, f/2.4, 67mm (telephoto)', 'en'),
        'Camera 2 (telephoto)'
      );
      assert.equal(
        formatRearCameraLabel(4, '50 MP, f/1.9 (ultrawide)', 'vi'),
        'Camera phụ 4 (Góc siêu rộng)'
      );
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

  it('rejects revoked Proxies and non-plain instances without throwing', () => {
    const revObj = Proxy.revocable<Record<string, unknown>>(
      { nonRetail: true },
      {}
    );
    revObj.revoke();
    const revArr = Proxy.revocable<string[]>(['Đen'], {});
    revArr.revoke();

    assert.equal(
      getSpecUiDictionary(
        'en',
        revObj.proxy as unknown as { nonRetail?: boolean }
      ).groups.availability,
      'Availability & MSRP'
    );
    assert.equal(
      getSpecUiDictionary(
        'en',
        new CustomOptions() as unknown as { nonRetail?: boolean }
      ).groups.availability,
      'Availability & MSRP'
    );

    assert.equal(
      specGroupHeading(revObj.proxy as unknown as SpecUiDictionary, 'display'),
      ''
    );
    assert.equal(
      specGroupHeading(
        new CustomUiDict() as unknown as SpecUiDictionary,
        'display'
      ),
      ''
    );
    assert.equal(
      specGroupHeading(
        {
          groups: revObj.proxy,
        } as unknown as SpecUiDictionary,
        'display'
      ),
      ''
    );
    assert.equal(
      specSectionBadge(revObj.proxy as unknown as SpecUiDictionary, 4),
      '4 nhóm thông số'
    );
    assert.equal(
      specSectionBadge(new CustomUiDict() as unknown as SpecUiDictionary, 2),
      '2 nhóm thông số'
    );

    assert.deepEqual(
      localizeColorNames(revArr.proxy as unknown as string[], 'en'),
      []
    );
    assert.deepEqual(
      localizeColorNames(new Date() as unknown as string[], 'en'),
      []
    );
    assert.equal(
      localizeColorName(revObj.proxy as unknown as string, 'en'),
      ''
    );
    assert.equal(
      localizeSpecValue(revObj.proxy as unknown as string, 'en'),
      '-'
    );
    assert.deepEqual(
      localizedSpecValue(revObj.proxy as unknown as string, 'en'),
      { text: '-' }
    );
    assert.deepEqual(
      localizeKeySpecText(
        revObj.proxy as unknown as string,
        revObj.proxy as unknown as string
      ),
      { text: '' }
    );
    assert.equal(applyRecurringViToEn(revObj.proxy as unknown as string), '');
    assert.equal(stripSourceMarkup(revObj.proxy as unknown as string), '');
    assert.deepEqual(
      untranslatedViWords(revObj.proxy as unknown as string),
      []
    );
    assert.equal(
      localizeStoredVndAmounts(revObj.proxy as unknown as string, 'en'),
      ''
    );
    assert.equal(
      normalizeStorageExpansion(revObj.proxy as unknown as string),
      ''
    );
    assert.equal(detectRearCameraRole(revObj.proxy), null);
    assert.equal(
      formatRearCameraLabel(
        revObj.proxy as unknown as 2,
        revObj.proxy,
        revObj.proxy as unknown as string
      ),
      'Camera phụ 2'
    );
  });

  it('survives throwing own getters on options, dictionaries, and color arrays', () => {
    const throwingOptions = {};
    defineRaw(throwingOptions, 'nonRetail', {
      enumerable: true,
      get() {
        throw new Error('nonRetail boom');
      },
    });
    assert.equal(
      getSpecUiDictionary('en', throwingOptions as { nonRetail?: boolean })
        .groups.availability,
      'Availability & MSRP'
    );

    const throwingUi = {};
    defineRaw(throwingUi, 'sectionBadge', {
      enumerable: true,
      get() {
        throw new Error('sectionBadge boom');
      },
    });
    defineRaw(throwingUi, 'cellularNo5gGroup', {
      enumerable: true,
      get() {
        throw new Error('cellularNo5gGroup boom');
      },
    });
    defineRaw(throwingUi, 'groups', {
      enumerable: true,
      get() {
        throw new Error('groups boom');
      },
    });
    assert.equal(
      specGroupHeading(throwingUi as SpecUiDictionary, 'display'),
      ''
    );
    assert.equal(
      specGroupHeading(throwingUi as SpecUiDictionary, 'cellular', false),
      ''
    );
    assert.equal(
      specSectionBadge(throwingUi as SpecUiDictionary, 5),
      '5 nhóm thông số'
    );

    const colors: Array<string | null | undefined> = ['placeholder', 'Đen'];
    defineRaw(colors, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('color[0] boom');
      },
    });
    assert.deepEqual(localizeColorNames(colors, 'en'), ['Black']);
  });

  it('iterates huge sparse color arrays via dense own-index keys without scanning holes', () => {
    const watch = createHoleWatch();
    const huge = new Array<string | null | undefined>(10_000_000);
    huge[0] = 'Đen Graphite';
    huge[9_999_999] = 'Xanh Da Trời';

    const result = localizeColorNames(watch.track(huge), 'en');
    assert.deepEqual(result, ['Black Graphite', 'Sky Blue']);
    watch.assertNoHoleScan();
  });

  it('guards -0, NaN, Infinity, -Infinity, and negative counts', () => {
    const enUi = getSpecUiDictionary('en');
    const viUi = getSpecUiDictionary('vi');

    assert.equal(localizeSpecValue(-0, 'vi'), '0');
    assert.equal(localizeSpecValue(Number.NaN, 'en'), '-');
    assert.equal(localizeSpecValue(Number.POSITIVE_INFINITY, 'en'), '-');
    assert.equal(localizeSpecValue(Number.NEGATIVE_INFINITY, 'vi'), '-');

    assert.equal(specSectionBadge(enUi, -0), '0 spec groups');
    assert.equal(specSectionBadge(enUi, Number.NaN), '0 spec groups');
    assert.equal(
      specSectionBadge(enUi, Number.POSITIVE_INFINITY),
      '0 spec groups'
    );
    assert.equal(specSectionBadge(enUi, 1.9), '1 spec group');
    assert.equal(
      specSectionBadge(viUi, Number.NEGATIVE_INFINITY),
      '0 nhóm thông số'
    );
    assert.equal(specSectionBadge(viUi, -5), '0 nhóm thông số');
  });

  it('sanitizes lone UTF-16 surrogates while preserving valid surrogate pairs', () => {
    const emoji = '\uD83D\uDCF1';

    const colorOut = localizeColorName(`\uD800Đen\uDC00 ${emoji}`, 'en');
    assert.equal(LONE_SURROGATE_RE.test(colorOut), false);
    assert.equal(colorOut, `Black ${emoji}`);

    const colorsOut = localizeColorNames(['\uD800Trắng\uDC00'], 'en');
    assert.deepEqual(colorsOut, ['White']);

    const recurringOut = applyRecurringViToEn(
      `\uD80045W có dây\uDC00 ${emoji}`
    );
    assert.equal(LONE_SURROGATE_RE.test(recurringOut), false);
    assert.equal(recurringOut, `45W wired ${emoji}`);

    const strippedOut = stripSourceMarkup(
      `\uD800Available ([link-removed]: "x")\uDC00`
    );
    assert.equal(LONE_SURROGATE_RE.test(strippedOut), false);
    assert.equal(strippedOut, 'Available');

    const keySpecOut = localizeKeySpecText(
      '\uD80045W có dây\uDC00',
      '\uD800en\uDC00'
    );
    assert.equal(LONE_SURROGATE_RE.test(keySpecOut.text), false);
    assert.equal(keySpecOut.text, '45W wired');

    const specOut = localizeSpecValue(
      `\uD80045W có dây\uDC00 ${emoji}`,
      '\uD800en\uDC00'
    );
    assert.equal(LONE_SURROGATE_RE.test(specOut), false);
    assert.equal(specOut, `45W wired ${emoji}`);

    const localizedOut = localizedSpecValue('\uD800Chính hãng\uDC00', 'en');
    assert.equal(LONE_SURROGATE_RE.test(localizedOut.text), false);
    assert.deepEqual(localizedOut, { text: 'Chính hãng', lang: 'vi' });

    const vndOut = localizeStoredVndAmounts('\uD80022.990.000₫\uDC00', 'en');
    assert.equal(LONE_SURROGATE_RE.test(vndOut), false);
    assert.equal(vndOut, '22,990,000 ₫');

    const storageOut = normalizeStorageExpansion('\uD800No\uDC00');
    assert.equal(LONE_SURROGATE_RE.test(storageOut), false);
    assert.equal(storageOut, 'No card slot');

    const wordsOut = untranslatedViWords('\uD800fast charging\uDC00');
    assert.deepEqual(wordsOut, ['fast', 'charging']);

    const cameraLabelOut = formatRearCameraLabel(
      3,
      '\uD80050 MP (periscope telephoto)\uDC00',
      '\uD800en\uDC00'
    );
    assert.equal(LONE_SURROGATE_RE.test(cameraLabelOut), false);
    assert.equal(cameraLabelOut, 'Camera 3 (periscope telephoto)');
  });

  it('keeps regex matching stateless across consecutive calls', () => {
    const enUi = getSpecUiDictionary('en');
    for (let i = 0; i < 5; i += 1) {
      assert.equal(
        stripSourceMarkup('Available ([link-removed]: "Hiện có sẵn")'),
        'Available'
      );
      assert.deepEqual(localizeKeySpecText('Chính hãng', 'en'), {
        text: 'Chính hãng',
        lang: 'vi',
      });
      assert.deepEqual(localizeKeySpecText('45W có dây', 'en'), {
        text: '45W wired',
      });
      assert.equal(
        localizeSpecValue('2.5x optical zoom', 'vi'),
        'zoom quang 2.5x'
      );
      assert.equal(specSectionBadge(enUi, 1), '1 spec group');
      assert.equal(localizeColorName('Vàng Hồng', 'en'), 'Rose Gold');
    }
  });
});
