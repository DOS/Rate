import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SpecText from '../../components/elementary/SpecText';
import {
  CS_KEY_SPEC_RULES,
  RECURRING_VI_TO_EN,
  localizeKeySpecText,
} from '../key-spec-text';
import { localizeSpecValue } from '../spec-localizer';
import {
  CS_GLOSSARY,
  csSpecLeftovers,
  localizeCsSpecText,
} from '../spec-localizer-cs';
import { CS_SPEC_FIXTURE } from './fixtures-cs-2799';
import { assertLinearTime } from './timing';

const here = dirname(fileURLToPath(import.meta.url));
const cs = (raw: string) => localizeSpecValue(raw, 'cs');

function main() {
  console.log('🧪 Czech spec values suite (DOS/Rate#2799)');

  // Every fixture value is Czech (or product names and units): no Vietnamese
  // letters and no English stop words are left.
  assert.ok(CS_SPEC_FIXTURE.length >= 100);
  for (const raw of CS_SPEC_FIXTURE) {
    const out = cs(raw);
    assert.deepEqual(csSpecLeftovers(out), [], `${raw} => ${out}`);
  }

  // The values the issue lists, with their Czech reading.
  const CASES: Array<[string, string]> = [
    [
      'Apple A19 Pro, CPU 6 nhân, GPU 6 nhân',
      'Apple A19 Pro, CPU 6 jader, GPU 6 jader',
    ],
    [
      'Snapdragon 6 Gen 5 (4 nm), CPU 8 nhân tối đa 2.6GHz',
      'Snapdragon 6 Gen 5 (4 nm), CPU 8 jader až 2,6GHz',
    ],
    [
      '6,3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
      '6,3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (venku)',
    ],
    [
      'Chính 6,9" Dynamic AMOLED 2X 2520 x 1080 (FHD+), 120Hz; phụ 4,1" Super AMOLED 1048 x 948',
      'Hlavní 6,9" Dynamic AMOLED 2X 2520 x 1080 (FHD+), 120Hz; vedlejší 4,1" Super AMOLED 1048 x 948',
    ],
    [
      '4883 mAh, xem video đến 44 giờ (màn hình ngoài) / 31 giờ (màn hình trong), sạc 50% trong 20 phút (bộ sạc 60W trở lên), MagSafe/Qi2 25W',
      '4883 mAh, přehrávání videa až 44 h (vnější displej) / 31 h (vnitřní displej), nabití na 50 % za 20 min (adaptér 60W a výše), MagSafe/Qi2 25W',
    ],
    [
      'iOS 18 (hỗ trợ Apple Intelligence)',
      'iOS 18 (podpora Apple Intelligence)',
    ],
    [
      'Android 14, One UI 6.1.1 (cam kết 7 năm cập nhật OS)',
      'Android 14, One UI 6.1.1 (záruka 7 let aktualizací OS)',
    ],
    [
      '1 Nano-SIM + eSIM (hỗ trợ Dual eSIM)',
      '1 Nano-SIM + eSIM (podpora Dual eSIM)',
    ],
    [
      'Loa kép Stereo + Hệ thống 4 micro chuẩn phòng thu (Audio Mix)',
      'Dva stereo reproduktory + systém 4 mikrofonů studiové kvality (Audio Mix)',
    ],
    ['Loa kép Stereo tinh chỉnh bởi AKG', 'Dva stereo reproduktory laděné AKG'],
    [
      'Corning Gorilla Armor (giảm 75% phản xạ ánh sáng)',
      'Corning Gorilla Armor (snižuje odrazy světla o 75 %)',
    ],
    [
      'TÜV Rheinland (display): ánh sáng xanh thấp (giải pháp phần cứng), thân thiện với đặc điểm sinh học, không nhấp nháy',
      'TÜV Rheinland (displej): nízké modré světlo (hardwarové řešení), šetrné k biologickým rytmům, bez blikání',
    ],
    [
      'Always-On display, Dynamic Island, ProMotion 1-120Hz, True Tone, Wide color (P3)',
      'Always-On displej, Dynamic Island, ProMotion 1-120Hz, True Tone, široká barevná škála (P3)',
    ],
    [
      'Always-on display, Vision Booster, DX anti-reflective coating',
      'Always-On displej, Vision Booster, DX antireflexní vrstva',
    ],
    ['iOS 27 in the box', 'iOS 27 předinstalováno'],
    [
      'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
      'IP68 (maximální hloubka 6 m po dobu 30 minut, IEC 60529)',
    ],
    [
      'Dual eSIM (two eSIMs active at once, eight or more stored); no physical SIM (A3720)',
      'Dual eSIM (dvě eSIM aktivní současně, osm a více uložených); bez fyzické SIM (A3720)',
    ],
    [
      '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
      '5G (sub-6 GHz) s 4x4 MIMO, Gigabit LTE s 4x4 MIMO',
    ],
    [
      'microSD supported; RAM expandable from 3GB to 6GB using storage (LPDDR4X RAM, eMMC 5.1 storage)',
      'podpora microSD; RAM rozšiřitelná z 3GB na 6GB pomocí úložiště (RAM LPDDR4X, úložiště eMMC 5.1)',
    ],
    [
      'Released 2026, October 23 (pre-orders from 2026, October 16; Vietnam in the first wave of countries)',
      'Vydáno 23. října 2026 (předobjednávky od 16. října 2026; Vietnam v první vlně zemí)',
    ],
    ['Available. Released 2026, April 24', 'V prodeji. Vydáno 24. dubna 2026'],
    ['2026, April 21', '21. dubna 2026'],
  ];
  for (const [raw, out] of CASES) {
    // The Always-on casing of the second case follows the source.
    const got = cs(raw);
    assert.equal(
      got.toLowerCase(),
      out.toLowerCase(),
      `${raw}\n got ${got}\n exp ${out}`
    );
  }

  // A value the glossary does not cover whole stays as stored (never a
  // half-Czech result, DOS/Rate#2800), and null from the module says so. A
  // value with only names and units has nothing to translate and is whole.
  assert.equal(
    localizeCsSpecText('Apple A18 Pro (3 nm)'),
    'Apple A18 Pro (3 nm)'
  );
  assert.equal(localizeCsSpecText('Sạc nhanh 45W, pin trâu'), null);
  assert.equal(cs('Sạc nhanh 45W, pin trâu'), 'Sạc nhanh 45W, pin trâu');
  assert.ok(csSpecLeftovers('inner display, Dung lượng').includes('inner'));
  assert.deepEqual(csSpecLeftovers('Vnitřní displej, 120Hz'), []);
  assert.ok(csSpecLeftovers('Chính 6,9"').length > 0);

  // vi and en are not touched by the Czech glossary.
  assert.equal(
    localizeSpecValue('Apple A19, CPU 6 nhân, GPU 5 nhân', 'vi'),
    'Apple A19, CPU 6 nhân, GPU 5 nhân'
  );
  assert.equal(
    localizeSpecValue('Apple A19, CPU 6 nhân, GPU 5 nhân', 'en'),
    'Apple A19, CPU 6-core, GPU 5-core'
  );

  // The client-safe chip path (leaderboard, hero, inspect) reads in Czech and
  // never half translates.
  assert.deepEqual(
    localizeKeySpecText('Apple A19, CPU 6 nhân, GPU 5 nhân', 'cs'),
    {
      text: 'Apple A19, CPU 6 jader, GPU 5 jader',
    }
  );
  assert.deepEqual(
    localizeKeySpecText('5000 mAh (typical), 45W có dây, 20W không dây', 'cs'),
    { text: '5000 mAh (typicky), 45W kabelem, 20W bezdrátově' }
  );
  assert.deepEqual(
    localizeKeySpecText('5000 mAh (typical), 45W wired, 20W wireless', 'cs'),
    { text: '5000 mAh (typicky), 45W kabelem, 20W bezdrátově' }
  );
  assert.deepEqual(localizeKeySpecText('Chính hãng pin trâu', 'cs'), {
    text: 'Chính hãng pin trâu',
    lang: 'vi',
  });
  assert.deepEqual(localizeKeySpecText('45W có dây', 'vi'), {
    text: '45W có dây',
  });
  assert.equal(
    renderToStaticMarkup(
      React.createElement(SpecText, { text: '45W có dây', locale: 'cs' })
    ),
    '45W kabelem'
  );

  // Client components must not carry the server glossary: the product page has
  // a phone budget (e2e/perf-budget.spec.ts).
  const read = (rel: string) => readFileSync(join(here, rel), 'utf8');
  for (const rel of [
    '../key-spec-text.ts',
    '../../components/elementary/SpecText.tsx',
    '../../components/elementary/ContentText.tsx',
  ]) {
    assert.doesNotMatch(read(rel), /from '[^']*spec-localizer/, rel);
  }
  assert.match(read('../spec-localizer.ts'), /from '\.\/spec-localizer-cs'/);

  // Adversarial input stays linear in cs too (ReDoS guard; growth ratio, DOS/Rate#3117).
  const csAdversarial: Array<[(count: number) => string, number]> = [
    [(count) => ' '.repeat(count), 50_000],
    [(count) => 'nhân '.repeat(count), 10_000],
    [(count) => `(${' '.repeat(count)}`, 50_000],
    [(count) => 'có '.repeat(count), 15_000],
    [(count) => 'up to '.repeat(count), 8_000],
    [(count) => '1,'.repeat(count), 25_000],
    [(count) => `Released 2026, ${'October '.repeat(count)}`, 5_000],
  ];
  for (const [i, [makeInput, n]] of csAdversarial.entries()) {
    assertLinearTime(
      `cs adversarial input ${i}`,
      (count) => {
        const input = makeInput(count);
        return () => {
          localizeSpecValue(input, 'cs');
          localizeKeySpecText(input, 'cs');
        };
      },
      n
    );
  }

  // Every rule, run alone, stays linear on long digit runs: a `(\d+)` group
  // must not restart at each digit of the run (growth ratio on up to 40k characters,
  // DOS/Rate#3117).
  const runs: Array<[(count: number) => string, number]> = [
    [(count) => '1'.repeat(count), 40_000],
    [(count) => `${'1'.repeat(count)}x`, 40_000],
    [(count) => '1 '.repeat(count), 20_000],
    [(count) => '1.'.repeat(count), 20_000],
    [(count) => '1,'.repeat(count), 20_000],
    [(count) => '1 %'.repeat(count), 13_000],
    [(count) => `${'1'.repeat(count)}${' '.repeat(count)}`, 20_000],
  ];
  const rules = [
    ...RECURRING_VI_TO_EN,
    ...CS_KEY_SPEC_RULES,
    ...CS_GLOSSARY,
  ].map(([re]) => re);
  assert.ok(rules.length > 200);
  for (const re of rules) {
    for (const [i, [makeRun, n]] of runs.entries()) {
      assertLinearTime(
        `${re.source.slice(0, 80)} on digit run ${i}`,
        (count) => {
          const run = makeRun(count);
          return () => run.replace(re, '');
        },
        n
      );
    }
  }

  console.log('✅ Czech spec values suite passed (DOS/Rate#2799)');
}

main();
