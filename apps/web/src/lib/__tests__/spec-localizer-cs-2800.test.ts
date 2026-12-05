import assert from 'node:assert/strict';
import { formatProductDisplayTitle } from '../product-display-title';
import { localizeMeasuredDecimals } from '../locale-format';
import { localizeSpecValue } from '../spec-localizer';
import { localizeVariantLabel } from '../variant-label-locale';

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

  console.log(
    '✅ Czech spliced values and decimals suite passed (DOS/Rate#2800)'
  );
}

main();
