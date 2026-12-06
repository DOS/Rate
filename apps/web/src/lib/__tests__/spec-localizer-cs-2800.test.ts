import assert from 'node:assert/strict';
import { isVietnamese } from '../content-lang';
import { formatProductDisplayTitle } from '../product-display-title';
import { localizeMeasuredDecimals } from '../locale-format';
import { localizeSpecValue } from '../spec-localizer';
import { localizeVariantLabel } from '../variant-label-locale';
import { assertLinearTime } from './timing';

const cs = (raw: string) => localizeSpecValue(raw, 'cs');

function main() {
  console.log('🧪 Czech spliced values and decimals suite (DOS/Rate#2800)');

  // A value the Czech glossary cannot read whole stays in its own language:
  // no Czech phrase is spliced into English or Vietnamese text.
  const MIXED = [
    'Ceramic Shield (2024) front, textured matte glass back, Grade 5 titanium frame | Khung Titan cấp 5 siêu bền nhẹ',
    'Corning Gorilla Armor glass front/back, Grade 2 titanium frame | Khung viền Titanium cấp độ 2 siêu bền',
    'Stereo speakers and microphones; Spatial Audio; Khung Titan siêu bền',
    'Yes, with stereo speakers and Khung Titan',
  ];
  const CZECH_WORDS =
    /reproduktory|titanový|hliníkový|Ano|Ne\b|Čtyř|Trojitý|Duální/;
  for (const raw of MIXED) {
    const out = cs(raw);
    assert.doesNotMatch(out, CZECH_WORDS, `${raw} => ${out}`);
    assert.equal(out, raw, `${raw} is kept as stored`);
  }

  // A value the glossary covers whole is still translated whole.
  assert.equal(cs('Yes, with stereo speakers'), 'Ano, se stereo reproduktory');
  assert.equal(
    cs('Stereo speakers and microphones; Spatial Audio; Dolby Atmos'),
    'Stereo reproduktory a mikrofony; Spatial Audio; Dolby Atmos'
  );
  assert.equal(
    cs('Glass front (Victus 2), aluminum frame (Advanced Armor Aluminum)'),
    'Přední sklo (Victus 2), hliníkový rám (Advanced Armor Aluminum)'
  );
  assert.equal(cs('Stereo speakers'), 'Stereo reproduktory');
  assert.equal(cs('titanium frame'), 'titanový rám');

  // Measured dot decimals take the cs comma, in kept and translated values.
  // The glossary reads this one whole; a kept value only gets the comma.
  assert.equal(cs('CPU 8 nhân tối đa 2.6GHz'), 'CPU 8 jader až 2,6GHz');
  assert.equal(
    cs('Xung nhịp 2.6GHz, Khung Titan'),
    'Xung nhịp 2,6GHz, Khung Titan'
  );
  assert.equal(cs('7.6-inch'), '7,6"');
  assert.equal(
    cs('Foldable display 7.6-inch, Khung Titan'),
    'Foldable display 7,6-inch, Khung Titan'
  );
  assert.equal(cs('6.7" OLED, 120Hz'), '6,7" OLED, 120Hz');
  assert.equal(cs('Aperture f/1.8, 1.5GB'), 'Aperture f/1,8, 1,5GB');
  // vi and en keep the dot.
  assert.equal(
    localizeSpecValue('CPU 8 nhân tối đa 2.6GHz', 'vi'),
    'CPU 8 nhân tối đa 2.6GHz'
  );
  assert.equal(localizeSpecValue('7.6-inch', 'en'), '7.6-inch');
  // Versions keep their dot.
  assert.equal(
    cs('One UI 6.1.1, Bluetooth 5.3, Wi-Fi 802.11ax'),
    'One UI 6.1.1, Bluetooth 5.3, Wi-Fi 802.11ax'
  );

  // Variant labels.
  assert.equal(localizeVariantLabel('VPS B (1.5GB)', 'cs'), 'VPS B (1,5GB)');
  assert.equal(
    localizeVariantLabel('Cheap-SSD1 (1GB)', 'cs'),
    'Cheap-SSD1 (1GB)'
  );
  assert.equal(localizeVariantLabel('VPS B (1.5GB)', 'en'), 'VPS B (1.5GB)');
  assert.equal(localizeVariantLabel('VPS B (1.5GB)', 'vi'), 'VPS B (1.5GB)');
  assert.equal(localizeMeasuredDecimals(null, 'cs'), '');

  // Ranges convert on both ends, or neither; versions keep their dot.
  const dec = (text: string) => localizeMeasuredDecimals(text, 'cs');
  assert.equal(dec('1.5-2.5GHz'), '1,5-2,5GHz');
  assert.equal(dec('6.1-6.7 inch'), '6,1-6,7 inch');
  assert.equal(dec('2.4 - 3.1 GHz'), '2,4 - 3,1 GHz');
  assert.equal(dec('1.5-2GHz'), '1,5-2GHz');
  assert.equal(dec('Bluetooth 5.3 in ear'), 'Bluetooth 5.3 in ear');
  assert.equal(dec('Android 14.1 in'), 'Android 14.1 in');
  assert.equal(dec('iOS 17.2 g'), 'iOS 17.2 g');
  assert.equal(
    dec('USB 3.2, HDMI 2.1 x, v1.2 W'),
    'USB 3.2, HDMI 2.1 x, v1.2 W'
  );
  assert.equal(dec('Wi-Fi 6, 2.4GHz and 5.8GHz'), 'Wi-Fi 6, 2,4GHz and 5,8GHz');
  assert.equal(dec('Wi-Fi 5.8GHz, 4.5W'), 'Wi-Fi 5,8GHz, 4,5W');

  // Deals product names: a Czech category noun is never put in front of a
  // Vietnamese description. The Vietnamese words go (DOS/Rate#2871), so the
  // noun stands before a title that is Czech and Latin all through.
  const consumable = (
    name: string,
    brand: string,
    category: string,
    custom: Record<string, unknown>
  ) => ({
    name,
    brand,
    category_slug: category,
    specifications: { category_slug: category, custom_fields: custom },
  });
  const deals = [
    consumable(
      'Acnes ngăn ngừa mụn dạng gel Gentle Wash 100g',
      'Acnes',
      'cosmetics',
      { product_form: 'cleanser', volume_ml_g: '100g' }
    ),
    consumable(
      'Kudos BALANCE bổ sung vitamin B1 B2 B6 20 viên',
      'Kudos',
      'supplements',
      { dosage_form: 'effervescent', serving_size: '20 viên' }
    ),
    consumable(
      'Similac Combo 6 hộp Total Protection 2+',
      'Similac',
      'mother-baby',
      { product_type: 'formula_milk', formula_stage: '2' }
    ),
    consumable(
      'Huggies bỉm dán sơ sinh Skin Perfect +4 miếng với Size NB 74',
      'Huggies',
      'mother-baby',
      { product_type: 'diaper', weight_or_size: 'Size NB', diaper_count: 74 }
    ),
  ];
  for (const deal of deals) {
    const out = formatProductDisplayTitle(deal, 'cs');
    assert.equal(isVietnamese(out), false, `${deal.name} => ${out}`);
    assert.notEqual(out, formatProductDisplayTitle(deal, 'vi'), deal.name);
  }
  // A diacritic-free Vietnamese word (`2 trong 1`) counts as Vietnamese too.
  const trong = consumable(
    'Abbott Similac 2 trong 1 800g',
    'Abbott',
    'mother-baby',
    {
      product_type: 'formula_milk',
      formula_stage: '1',
      weight_or_size: '800g',
    }
  );
  assert.doesNotMatch(
    formatProductDisplayTitle(trong, 'cs'),
    /\b(trong|voi|hop)\b/i
  );

  // The decimal rule stays linear on long digit runs (growth ratio, DOS/Rate#3117).
  const decimalRuns: Array<[string, (count: number) => string, number]> = [
    ['1', (count) => '1'.repeat(count), 40_000],
    ['1 then x', (count) => `${'1'.repeat(count)}x`, 40_000],
    ['1.', (count) => '1.'.repeat(count), 20_000],
    ['1.1', (count) => '1.1'.repeat(count), 13_000],
    ['1 space', (count) => '1 '.repeat(count), 20_000],
    ['1-', (count) => '1-'.repeat(count), 20_000],
    ['1.1-', (count) => '1.1-'.repeat(count), 10_000],
  ];
  for (const [name, makeRun, n] of decimalRuns) {
    assertLinearTime(
      `decimal rule on ${name}`,
      (count) => {
        const run = makeRun(count);
        return () => localizeMeasuredDecimals(run, 'cs');
      },
      n
    );
  }

  console.log(
    '✅ Czech spliced values and decimals suite passed (DOS/Rate#2800)'
  );
}

main();
