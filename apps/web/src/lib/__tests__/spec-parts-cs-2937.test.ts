import assert from 'node:assert/strict';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import type { ProductSpecifications } from '@repo/shared-data';
import { localizeColorNames } from '../color-names';
import { isVietnamese } from '../content-lang';
import { localizeKeySpecText } from '../key-spec-text';
import {
  buildProductSpecGroups,
  localizeSpecParts,
} from '../product-spec-rows';
import { getSpecUiDictionary } from '../spec-localizer';
import { localizeVariantLabel } from '../variant-label-locale';

// iPhone 16 Pro Max (Production, 2026-12-05): the frame is named twice.
const IPHONE_MATERIALS =
  'Ceramic Shield (2024) front, textured matte glass back, Grade 5 Titanium frame';
const IPHONE_BUILD =
  'Khung Titan cấp 5 siêu bền nhẹ, cấu trúc tản nhiệt nhôm tái chế 100%';
const S24_MATERIALS =
  'Corning Gorilla Armor glass front/back, Grade 2 Titanium frame';
const S24_BUILD =
  'Khung viền Titanium cấp độ 2, tích hợp khe cắm bút S Pen (độ trễ 2.8ms)';

function testDoubledFrame() {
  const cs = localizeSpecParts([IPHONE_MATERIALS, IPHONE_BUILD], 'cs');
  // One reading of the frame, continued by the build text, no " | " join.
  assert.equal(
    cs.value,
    'Ceramic Shield (2024) vpředu, texturované matné sklo vzadu, titanový rám stupně 5, super pevný a lehký, chladicí struktura ze 100% recyklovaného hliníku'
  );
  assert.equal(cs.lang, undefined);
  assert.doesNotMatch(cs.value, / \| /);
  assert.equal(cs.value.match(/rám stupně 5/gi)?.length, 1);
  assert.doesNotMatch(cs.value, /třídy 5/);

  // The same text twice shows once.
  assert.equal(
    localizeSpecParts(['IP68', 'IP68'], 'cs').value,
    localizeSpecParts(['IP68'], 'cs').value
  );

  // A frame in the glossary on both sides of the join.
  const s24 = localizeSpecParts([S24_MATERIALS, S24_BUILD], 'cs');
  assert.equal(
    s24.value,
    'Sklo Corning Gorilla Armor vpředu i vzadu, titanový rám stupně 2, integrovaný slot pro pero S Pen (latence 2,8ms)'
  );
  assert.equal(isVietnamese(s24.value), false);

  // A value that stays Vietnamese next to a Czech one is left out, never
  // joined to it.
  const left = localizeSpecParts(
    [IPHONE_MATERIALS, 'Hoàn thiện sang trọng bền bỉ'],
    'cs'
  );
  assert.equal(
    left.value,
    'Ceramic Shield (2024) vpředu, texturované matné sklo vzadu, titanový rám stupně 5'
  );
  assert.doesNotMatch(left.value, / \| /);

  // Unrelated values keep the join, each read on its own; empty parts are
  // skipped.
  assert.equal(
    localizeSpecParts(['4K@60fps', 'Adaptive True Tone LED flash'], 'cs').value,
    '4K@60fps | Adaptivní True Tone LED blesk'
  );
  assert.deepEqual(localizeSpecParts([null, '', undefined], 'cs'), {
    value: '',
  });

  // vi and en keep the joined text as before.
  for (const locale of ['vi', 'en']) {
    const out = localizeSpecParts([IPHONE_MATERIALS, IPHONE_BUILD], locale);
    assert.match(out.value, / \| /);
  }
}

function testRowOnPage() {
  const groups = buildProductSpecGroups({
    specs: {
      design: { materials: IPHONE_MATERIALS, build: IPHONE_BUILD },
      camera: {
        video_recording: '4K@60fps',
        flash: 'Adaptive True Tone LED flash',
      },
    } as unknown as ProductSpecifications,
    keySpecs: {},
    product: {},
    template: getCategorySpecTemplate('smartphones'),
    ui: getSpecUiDictionary('cs'),
    locale: 'cs',
  });
  const design = groups.find((g) => g.group === 'design');
  const row = design?.rows.find((r) => r.value.includes('Ceramic Shield'));
  assert.ok(row, 'materials and build row is shown');
  assert.doesNotMatch(row.value, / \| /);
  assert.equal(row.value.match(/rám stupně 5/gi)?.length, 1);
}

function testKeySpecAndNames() {
  // The category key-spec chip reads the Czech decimal comma.
  assert.equal(
    localizeKeySpecText(
      'Snapdragon 6 Gen 5 (4 nm), CPU 8 nhân tối đa 2.6GHz',
      'cs'
    ).text,
    'Snapdragon 6 Gen 5 (4 nm), CPU 8 jader až 2,6GHz'
  );
  // A value left Vietnamese is marked and still gets the comma; vi and en
  // keep the dot.
  assert.deepEqual(localizeKeySpecText('Màn hình 6.7 inch', 'cs'), {
    text: 'Màn hình 6,7 inch',
    lang: 'vi',
  });
  assert.equal(
    localizeKeySpecText('CPU 8 nhân tối đa 2.6GHz', 'vi').text,
    'CPU 8 nhân tối đa 2.6GHz'
  );
  assert.match(
    localizeKeySpecText('CPU 8 nhân tối đa 2.6GHz', 'en').text,
    /2\.6GHz/
  );

  // Colour and variant names reach the page through these two helpers.
  assert.deepEqual(
    localizeColorNames(['Cam Vũ Trụ', 'Xanh Đậm', 'Titan Sa Mạc'], 'cs'),
    ['Kosmická oranžová', 'Tmavě modrá', 'Pouštní titan']
  );
  assert.equal(localizeVariantLabel('VPS B (1.5GB)', 'cs'), 'VPS B (1,5GB)');
}

function main() {
  console.log('🧪 Czech doubled spec value suite (DOS/Rate#2937)');
  testDoubledFrame();
  testRowOnPage();
  testKeySpecAndNames();
  console.log('✅ Czech doubled spec value suite passed (DOS/Rate#2937)');
}

main();
