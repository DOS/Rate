import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SpecText from '../../components/elementary/SpecText';
import { isVietnamese } from '../content-lang';
import { localizeKeySpecText, stripSourceMarkup } from '../key-spec-text';
import { localizeSpecValue, localizedSpecValue } from '../spec-localizer';
import { assertLinearTime } from './timing';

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
  // The Czech page does not get the English phrases (it has its own, #2799).
  assert.equal(
    localizeSpecValue('5000 mAh, 45W có dây', 'cs'),
    '5000 mAh, 45W kabelem'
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

  // SpecText shows the English reading; other locales as stored.
  const html = (el: React.ReactElement) => renderToStaticMarkup(el);
  assert.equal(
    html(
      React.createElement(SpecText, {
        text: '45W có dây',
        locale: 'en',
      })
    ),
    '45W wired'
  );
  assert.equal(
    html(
      React.createElement(SpecText, {
        text: '45W có dây',
        locale: 'vi',
      })
    ),
    '45W có dây'
  );
  assert.equal(
    html(
      React.createElement(SpecText, {
        text: 'Chính hãng',
        locale: 'en',
      })
    ),
    '<span lang="vi">Chính hãng</span>'
  );

  // A value the maps do not fully cover stays whole as stored (PO review).
  for (const mixed of [
    'Sạc nhanh 45W, pin trâu',
    '5000 mAh, sạc nhanh 45W, pin trâu',
    'Loa kép, màn hình gập kiểu vỏ sò',
  ]) {
    assert.equal(localizeSpecValue(mixed, 'en'), mixed, mixed);
    assert.deepEqual(localizeKeySpecText(mixed, 'en'), {
      text: mixed,
      lang: 'vi',
    });
  }
  // A decimal comma next to a translated unit reads as a point in en.
  assert.equal(
    localizeSpecValue('xem video đến 1,5 giờ', 'en'),
    'video playback up to 1.5 hours'
  );
  assert.equal(localizeKeySpecText('1,5 giờ', 'en').text, '1.5 hours');
  assert.equal(localizeSpecValue('1,5 giờ', 'vi'), '1,5 giờ');

  // The client-safe key-spec path agrees with the full localizer on the
  // phrases it covers.
  assert.deepEqual(localizeKeySpecText('45W có dây', 'en'), {
    text: '45W wired',
  });
  assert.deepEqual(localizeKeySpecText('45W có dây', 'vi'), {
    text: '45W có dây',
  });
  assert.deepEqual(localizeKeySpecText('Chính hãng', 'en'), {
    text: 'Chính hãng',
    lang: 'vi',
  });
  for (const [vi, en] of CASES) {
    if (/\[link-removed\]/.test(vi) || !/(nhân|dây|giờ|phút|sạc)/i.test(vi))
      continue;
    assert.equal(localizeKeySpecText(vi, 'en').text, en, vi);
  }

  // Many client components import ContentText, so it must not carry the
  // phrase table into their bundles: the product page has a phone budget
  // (e2e/perf-budget.spec.ts). Only SpecText does, and only the leaderboard,
  // hero and inspect components import it.
  const read = (rel: string) => readFileSync(join(here, rel), 'utf8');
  const contentText = read('../../components/elementary/ContentText.tsx');
  assert.doesNotMatch(contentText, /spec-localizer|key-spec-text|SpecText/);
  assert.match(
    read('../../components/elementary/SpecText.tsx'),
    /key-spec-text/
  );
  assert.doesNotMatch(
    read('../../components/elementary/SpecText.tsx'),
    /spec-localizer/
  );

  // DOS/Rate#4163 replaced the 3-line hardware spec block on listing cards
  // with short descriptions; compare, leaderboard rows and inspectors continue
  // reading key specs through the localizer.
  const cards = read('../../app/[locale]/smartphones/page.tsx');
  assert.match(cards, /description:\s*item\.description/);
  const home = read('../../app/[locale]/page.tsx');
  assert.match(home, /description=\{item\.description\}/);
  const compare = read('../../components/compare/CompareWorkspace.tsx');
  assert.match(compare, /localizeSpecValue\(/);
  const board = read('../../components/leaderboard/LeaderboardExplorer.tsx');
  assert.equal(
    (board.match(/<SpecText\s+text=\{keySpecs\.chip\}/g) ?? []).length,
    2
  );
  assert.match(
    board,
    /<SpecText\s+text=\{keySpecs\.battery\}/,
    'leaderboard battery'
  );
  for (const rel of [
    '../../components/inspect/DeepInspectWorkspace.tsx',
    '../../components/home/HeroSearchInspector.tsx',
  ]) {
    assert.match(read(rel), /<SpecText\b/, rel);
  }

  // Adversarial input stays linear in en too (ReDoS guard; growth ratio, DOS/Rate#3117).
  const enAdversarial: Array<[string, (count: number) => string, number]> = [
    ['spaces', (count) => ' '.repeat(count), 50_000],
    ['nhân', (count) => 'nhân '.repeat(count), 10_000],
    ['link-removed', (count) => `[link-removed]${' '.repeat(count)}`, 50_000],
    ['open paren', (count) => `(${' '.repeat(count)}`, 50_000],
    ['có', (count) => 'có '.repeat(count), 15_000],
  ];
  for (const [name, makeInput, n] of enAdversarial) {
    assertLinearTime(
      `en adversarial ${name}`,
      (count) => {
        const input = makeInput(count);
        return () => localizeSpecValue(input, 'en');
      },
      n
    );
  }

  console.log('✅ English spec values suite passed (DOS/Rate#2633)');
}

main();
