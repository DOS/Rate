import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ContentText from '../../components/elementary/ContentText';
import { isVietnamese } from '../content-lang';
import {
  localizeSpecValue,
  localizedSpecValue,
  stripSourceMarkup,
} from '../spec-localizer';

const here = dirname(fileURLToPath(import.meta.url));

// The values DOS/Rate#2633 lists, each with its English reading.
const CASES: Array<[string, string]> = [
  ['Apple A19, CPU 6 nhân, GPU 5 nhân', 'Apple A19, CPU 6-core, GPU 5-core'],
  [
    '6.3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
    '6.3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (outdoor)',
  ],
  [
    'Chính 6.9" LTPO OLED 120Hz, phụ 4.1" AMOLED',
    'Main 6.9" LTPO OLED 120Hz, secondary 4.1" AMOLED',
  ],
  [
    '5000 mAh (typical), 45W có dây, 20W không dây',
    '5000 mAh (typical), 45W wired, 20W wireless',
  ],
  ['8000 mAh, sạc 45W SUPERVOOC', '8000 mAh, charging 45W SUPERVOOC'],
  ['4883 mAh, xem video đến 44 giờ', '4883 mAh, video playback up to 44 hours'],
  [
    'iOS 18 (hỗ trợ Apple Intelligence)',
    'iOS 18 (supports Apple Intelligence)',
  ],
  [
    '1 Nano-SIM + eSIM (hỗ trợ Dual eSIM)',
    '1 Nano-SIM + eSIM (supports Dual eSIM)',
  ],
  [
    'Loa kép Stereo hỗ trợ Spatial Audio & Dolby Atmos',
    'Dual stereo speakers with support for Spatial Audio & Dolby Atmos',
  ],
  ['Available ([link-removed]: "Hiện có sẵn")', 'Available'],
  [
    'TÜV Rheinland (display): ánh sáng xanh thấp (giải pháp phần cứng)',
    'TÜV Rheinland (display): low blue light (hardware solution)',
  ],
  ['sạc nhanh 67W, 1 giờ 30 phút', 'fast charging 67W, 1 hour 30 min'],
];

function main() {
  for (const [vi, en] of CASES) {
    const shown = localizeSpecValue(vi, 'en');
    assert.equal(shown, en, `en: ${vi}`);
    assert.equal(isVietnamese(shown), false, `no Vietnamese left in: ${shown}`);
  }
  for (const [vi] of CASES.filter(([v]) => !v.includes('link-removed'))) {
    assert.equal(localizeSpecValue(vi, 'vi'), vi, `vi unchanged: ${vi}`);
  }
  // The Czech page does not get half English phrases.
  assert.equal(
    localizeSpecValue('5000 mAh, 45W có dây', 'cs'),
    '5000 mAh, 45W có dây'
  );

  // The crawler fragment goes for every locale, the real text stays.
  assert.equal(
    stripSourceMarkup('Available ([link-removed]: "x")'),
    'Available'
  );
  assert.equal(stripSourceMarkup('IP68 [link-removed]'), 'IP68');
  assert.equal(stripSourceMarkup('IP68'), 'IP68');
  assert.equal(localizeSpecValue('IP68 [link-removed]: "a"', 'vi'), 'IP68');

  // Unknown values and words that only look like a phrase keep their text.
  assert.equal(localizeSpecValue('Chính hãng', 'en'), 'Chính hãng');
  assert.equal(
    localizeSpecValue('Màn hình gập kiểu vỏ sò', 'en'),
    'Màn hình gập kiểu vỏ sò'
  );
  assert.equal(localizeSpecValue('Apple A19 Pro', 'en'), 'Apple A19 Pro');
  assert.equal(localizeSpecValue('', 'en'), '-');

  // localizedSpecValue marks what is still Vietnamese on the en page.
  assert.deepEqual(localizedSpecValue('Chính hãng', 'en'), {
    text: 'Chính hãng',
    lang: 'vi',
  });
  assert.deepEqual(localizedSpecValue('45W có dây', 'en'), {
    text: '45W wired',
  });

  // ContentText with `spec` shows the English reading; without it, as stored.
  const html = (el: React.ReactElement) => renderToStaticMarkup(el);
  assert.equal(
    html(
      React.createElement(ContentText, {
        text: '45W có dây',
        locale: 'en',
        spec: true,
      })
    ),
    '45W wired'
  );
  assert.equal(
    html(
      React.createElement(ContentText, {
        text: '45W có dây',
        locale: 'vi',
        spec: true,
      })
    ),
    '45W có dây'
  );
  assert.equal(
    html(
      React.createElement(ContentText, {
        text: 'Chính hãng',
        locale: 'en',
        spec: true,
      })
    ),
    '<span lang="vi">Chính hãng</span>'
  );

  // The cards, the leaderboard rows and the inspectors read key specs through
  // the localizer.
  const read = (rel: string) => readFileSync(join(here, rel), 'utf8');
  const cards = read('../../app/[locale]/smartphones/page.tsx');
  assert.match(cards, /label: localizeSpecValue\(String\(chip\), locale\)/);
  assert.match(cards, /localizeSpecValue\(keyScreen, locale\)/);
  const home = read('../../app/[locale]/page.tsx');
  for (const key of ['screen', 'chip', 'battery']) {
    assert.match(
      home,
      new RegExp(`localizeSpecValue\\(\\s*String\\(keySpecs\\.${key}\\)`),
      `home card ${key}`
    );
  }
  const board = read('../../components/leaderboard/LeaderboardExplorer.tsx');
  assert.equal(
    (board.match(/text=\{keySpecs\.chip\}[^>]*spec/g) ?? []).length,
    2
  );
  assert.match(
    board,
    /text=\{keySpecs\.battery\}\s*locale=\{locale\}\s*spec/,
    'leaderboard battery'
  );

  // Adversarial input stays linear in en too (ReDoS guard, < 50 ms each).
  for (const input of [
    ' '.repeat(50_000),
    'nhân '.repeat(10_000),
    `[link-removed]${' '.repeat(50_000)}`,
    `(${' '.repeat(50_000)}`,
    'có '.repeat(15_000),
  ]) {
    const t0 = performance.now();
    localizeSpecValue(input, 'en');
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `en adversarial input took ${ms.toFixed(1)} ms`);
  }

  console.log('✅ English spec values suite passed (DOS/Rate#2633)');
}

main();
