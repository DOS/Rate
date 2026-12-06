import assert from 'node:assert/strict';
import { localizeColorName, localizeColorNames } from '../color-names';
import { localizeKeySpecText } from '../key-spec-text';
import { localizeSpecValue } from '../spec-localizer';
import { csSpecLeftovers } from '../spec-localizer-cs';
import { CS_SWEEP_FIXTURE } from './fixtures-cs-2799-sweep';
import { assertLinearTime } from './timing';

const cs = (raw: string) => localizeSpecValue(raw, 'cs');

function main() {
  console.log('🧪 Czech spec glossary sweep suite (DOS/Rate#2799)');

  // The values a sweep of the top phones and tablets found: each reads in Czech
  // from end to end, with no Vietnamese letter and no English word left.
  assert.ok(CS_SWEEP_FIXTURE.length >= 150);
  for (const raw of CS_SWEEP_FIXTURE) {
    const out = cs(raw);
    assert.deepEqual(csSpecLeftovers(out), [], `${raw} => ${out}`);
    assert.doesNotMatch(out, /\s{2,}/, `${raw} => ${out}`);
  }

  // The values the review of #2799 named, with their Czech reading.
  const CASES: Array<[string, string]> = [
    [
      'Loa kép Stereo hỗ trợ Spatial Audio & Dolby Atmos',
      'Dva stereo reproduktory s podporou Spatial Audio & Dolby Atmos',
    ],
    [
      '12 MP, f/2.2, 13mm, 120˚ (ultrawide), 0.7µm, dual pixel PDAF (hỗ trợ chụp Macro)',
      '12 MP, f/2,2, 13mm, 120˚ (ultraširokoúhlý), 0,7µm, dual pixel PDAF (podpora focení makra)',
    ],
    ['Stereo sound', 'Stereo zvuk'],
    ['FM radio', 'FM rádio'],
    ['Privacy display', 'Displej s ochranou soukromí'],
    // Counts follow Czech: 1 jádro, 2 to 4 jádra, 5 and more jader.
    [
      'Apple A19, CPU 6 nhân, GPU 4 nhân',
      'Apple A19, CPU 6 jader, GPU 4 jádra',
    ],
    // Dates: no leading zero, genitive month.
    ['2026, September 09', '9. září 2026'],
    [
      'Android 17, One UI 9; security updates until 31 July 2033',
      'Android 17, One UI 9; aktualizace zabezpečení do 31. července 2033',
    ],
    [
      'Available. Launched in India in 2025, September',
      'V prodeji. Uvedeno v Indii v září 2025',
    ],
    [
      'Available from 2026, March 11 (pre-orders from 2026, March 4)',
      'Dostupné od 11. března 2026 (předobjednávky od 4. března 2026)',
    ],
    // Capitals only where a sentence starts, whatever the stored case was.
    [
      '25W MagSafe wireless, 15W Qi2 wireless',
      '25W bezdrátově MagSafe, 15W Qi2 bezdrátově',
    ],
    [
      'Up to 6 OS upgrades; Samsung DeX not supported',
      'Až 6 aktualizací OS; bez podpory Samsung DeX',
    ],
    ['8MP sau; 5MP trước', '8MP zadní; 5MP přední'],
    // Names keep their words: no "Fusion Teleobjektiv" and no "Dolby Digitální".
    [
      '48 MP Fusion Telephoto, 100mm (4x), f/2.8, 3D sensor-shift OIS, autofocus, tetraprism; 12 MP 8x Telephoto (200mm, f/2.8) from the same sensor',
      '48 MP Fusion Telephoto, 100mm (4x), f/2,8, 3D OIS s posuvem senzoru, autofokus, tetraprisma; 12 MP 8x Telephoto (200mm, f/2,8) ze stejného senzoru',
    ],
    [
      'Spatial Audio; AAC, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback',
      'Spatial Audio; AAC, FLAC, Dolby Digital, Dolby Digital Plus a Dolby Atmos (přehrávání)',
    ],
    [
      'Super Fast Wireless Charging; video playback up to 31 h',
      'Super Fast Wireless Charging; Přehrávání videa až 31 h',
    ],
    // Decimal comma in the numbers the new rules write.
    [
      'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
      'IP68 (sladká voda do hloubky 1,5 m po dobu 30 minut)',
    ],
    [
      'AMOLED, up to 120Hz, 10-bit (1.07 billion colours), 800 nits typical',
      'AMOLED, až 120Hz, 10-bit (1,07 mld. barev), 800 nitů typicky',
    ],
    // A colour inside a size line reads as a colour name.
    [
      '163.44 x 78.27 x 8.65 mm (Đen, Tím); 8.57 mm (Trắng Vân Mây)',
      '163.44 x 78.27 x 8,65 mm (Černá, Fialová); 8,57 mm (Oblačná bílá)',
    ],
    // A stored link is removed first, so its sentence ends cleanly.
    [
      'Vietnam model A3717 ([link-removed] lists model versions A3714 and A3717)',
      'Model pro Vietnam A3717 (verze modelů: A3714 a A3717)',
    ],
  ];
  for (const [raw, expected] of CASES) {
    assert.equal(cs(raw), expected, raw);
  }

  // The joiners ("and", "with", "or") are Czech words, so a value that still
  // holds Vietnamese without diacritics stays as stored.
  assert.equal(
    cs('Frame Khung nhom and glass back'),
    'Frame Khung nhom and glass back'
  );
  // A value the glossary cannot read whole stays as stored.
  assert.equal(
    cs('Vietnam launch event 2026-05-05 (Hội An); heavily marketed'),
    'Vietnam launch event 2026-05-05 (Hội An); heavily marketed'
  );

  // vi and en are not touched by the Czech glossary.
  for (const raw of [
    'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
    '4K video recording at 24, 25, 30 or 60 fps; slo-mo 1080p at 120 or 240 fps',
    'Wired up to 80W SUPERVOOC (compatible with SUPERVOOC 67W and below)',
  ]) {
    assert.doesNotMatch(localizeSpecValue(raw, 'vi'), /[ěščřžýáíé]/, raw);
    assert.doesNotMatch(localizeSpecValue(raw, 'en'), /[ěščřžýáíé]/, raw);
  }

  // Key-spec chips: the Czech count noun follows the number.
  assert.equal(
    localizeKeySpecText('CPU 2 nhân, GPU 5 nhân, 1 nhân', 'cs').text,
    'CPU 2 jádra, GPU 5 jader, 1 jádro'
  );

  // Colour names the sweep found, in cs and en.
  const COLORS: Array<[string, string, string]> = [
    ['Cam Vũ Trụ', 'Kosmická oranžová', 'Cosmic Orange'],
    ['Xanh Đậm', 'Tmavě modrá', 'Deep Blue'],
    ['Bạc Ánh Kim', 'Metalická stříbrná', 'Metallic Silver'],
    ['Đen Tuyền Titan', 'Čistě černý titan', 'Jet Black Titanium'],
    ['Xanh Lá Xô Thơm', 'Šalvějově zelená', 'Sage Green'],
    ['Tím Oải Hương', 'Levandulová', 'Lavender'],
    ['Trắng Vân Mây', 'Oblačná bílá', 'Cloud White'],
    ['Xanh Lục Bảo', 'Smaragdově zelená', 'Emerald Green'],
    ['Hồng Rosé', 'Růžová Rosé', 'Pink Rosé'],
    ['Đỏ Burgundy', 'Červená Burgundy', 'Red Burgundy'],
  ];
  for (const [vi, czech, english] of COLORS) {
    assert.equal(localizeColorName(vi, 'cs'), czech, `${vi} in cs`);
    assert.equal(localizeColorName(vi, 'en'), english, `${vi} in en`);
    assert.equal(localizeColorName(vi, 'vi'), vi, `${vi} in vi`);
  }
  assert.deepEqual(localizeColorNames(['Cam Vũ Trụ', 'Xanh Đậm'], 'cs'), [
    'Kosmická oranžová',
    'Tmavě modrá',
  ]);

  // Every new rule stays linear on long adversarial runs (growth ratio, DOS/Rate#3117).
  const RUNS: Array<[(count: number) => string, number]> = [
    [(count) => '1.'.repeat(count), 20_000],
    [(count) => '1,'.repeat(count), 20_000],
    [(count) => '1'.repeat(count), 40_000],
    [(count) => `${'1'.repeat(count)}-level`, 20_000],
    [(count) => `${'A1'.repeat(count)}P lens`, 15_000],
    [(count) => `${'1.'.repeat(count)}M colors`, 15_000],
    [(count) => `${'1,'.repeat(count)}-level auto brightness`, 15_000],
    [(count) => `${'(Đen, '.repeat(count)}`, 8_000],
    [(count) => ` mm (${'Đen, '.repeat(count)}`, 8_000],
    [(count) => '2026 '.repeat(count), 8_000],
    [(count) => `up to ${'1.5 '.repeat(count)}`, 8_000],
    [(count) => 'and '.repeat(count), 10_000],
    [(count) => 'with a 60W+ adapter '.repeat(count), 2_000],
    [(count) => '(Nano-SIM model; 1 mAh is the '.repeat(count), 2_000],
    [(count) => 'Launched in India in 2025, '.repeat(count), 2_000],
  ];
  for (const [i, [makeRun, n]] of RUNS.entries()) {
    assertLinearTime(
      `cs sweep on adversarial run ${i}`,
      (count) => {
        const run = makeRun(count);
        return () => cs(run);
      },
      n
    );
  }

  console.log('✅ Czech spec glossary sweep suite passed (DOS/Rate#2799)');
}

main();
