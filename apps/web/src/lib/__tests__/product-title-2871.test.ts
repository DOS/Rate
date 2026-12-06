import assert from 'node:assert/strict';
import { isVietnamese } from '../content-lang';
import { assertLinearTime } from './timing';
import { formatProductDisplayTitle } from '../product-display-title';
import {
  TITLE_2871_FIXTURE,
  type TitleFixtureRow,
} from './fixtures-title-2871';

const product = (r: TitleFixtureRow) => ({
  name: r.name,
  brand: r.brand,
  category_slug: r.category,
  specifications: { category_slug: r.category, custom_fields: r.custom ?? {} },
});

const find = (name: string) => {
  const row = TITLE_2871_FIXTURE.find((r) => r.name === name);
  assert.ok(row, name);
  return product(row);
};

function main() {
  console.log('🧪 en and cs titles hold no Vietnamese suite (DOS/Rate#2871)');

  // Every stored name of the four categories reads without a Vietnamese letter
  // or word on en and cs, and the vi title is left as it was.
  for (const row of TITLE_2871_FIXTURE) {
    const p = product(row);
    for (const locale of ['en', 'cs'] as const) {
      const out = formatProductDisplayTitle(p, locale);
      assert.ok(out.length > 0, `${row.name} (${locale})`);
      assert.equal(isVietnamese(out), false, `${row.name} => ${out}`);
      assert.doesNotMatch(out, /\s{2,}/, out);
      assert.ok(
        out.startsWith(row.brand) ||
          out.includes(row.brand.normalize('NFC')) ||
          row.brand === 'An Tâm',
        `${row.name} => ${out}`
      );
    }
    assert.ok(
      formatProductDisplayTitle(p, 'vi').includes(row.brand),
      `vi keeps the name: ${row.name}`
    );
  }

  const expect = (name: string, en: string, cs: string) => {
    const p = find(name);
    assert.equal(formatProductDisplayTitle(p, 'en'), en, `${name} en`);
    assert.equal(formatProductDisplayTitle(p, 'cs'), cs, `${name} cs`);
  };

  // A supplement: the Vietnamese description goes, the size reads in the page language.
  expect(
    'Ampharco USA Viên uống tăng cường sức khỏe Amfagold Cordy Plus Hộp 30 viên',
    'Ampharco USA Amfagold Cordy Plus 30 pcs',
    'Ampharco USA Amfagold Cordy Plus 30 ks'
  );
  expect(
    'Blackmores Tinh dầu hoa anh thảo Evening Primrose Oil hỗ trợ 190 viên',
    'Blackmores Evening Primrose Oil 190 pcs',
    'Blackmores Evening Primrose Oil 190 ks'
  );
  // A cosmetic keeps its category noun and the Latin product name.
  expect(
    'Acnes Sữa rửa mặt ngăn ngừa mụn Creamy Wash 100g',
    'Acnes Creamy Wash Cleanser 100g',
    'Čisticí přípravek Acnes Creamy Wash 100g'
  );
  expect(
    'Head & Shoulders Dầu Gội Chai 625ml',
    'Head & Shoulders Wash 625ml',
    'Mycí gel Head & Shoulders 625ml'
  );
  // Baby milk: the type label comes from the product type, the stage stays.
  expect(
    'Similac Combo 2 sữa bột Total Protection 0+',
    'Similac Combo 2 Total Protection 0+ Infant Formula',
    'Kojenecké mléko Similac Combo 2 Total Protection 0+'
  );
  expect(
    'Värna Sữa Bột Diabetes lon 850g',
    'Värna Diabetes Infant Formula 850g',
    'Kojenecké mléko Värna Diabetes 850g'
  );
  // A camera: the colour word reads as a colour.
  expect(
    'DJI Osmo Pocket 4P Vlog Combo Đen',
    'DJI Osmo Pocket 4P Vlog Combo Black',
    'Fotoaparát DJI Osmo Pocket 4P Vlog Combo Černá'
  );
  // A Vietnamese brand loses its diacritics; a Czech or French one keeps them.
  expect(
    'An Tâm Thùng/Combo Khẩu Trang Y Tế Kháng Khuẩn Chống Nắng 6A 10 Túi',
    'An Tam Combo 6A 10 bags',
    'An Tam Combo 6A 10 sáčků'
  );
  assert.equal(
    formatProductDisplayTitle(
      find('Nestlé NAN Sữa bột OPTIPRO PLUS 1 800g/lon với 5HMO Sản Xuất'),
      'en'
    ),
    'Nestlé NAN OPTIPRO PLUS 1 5HMO Infant Formula 800g'
  );
  // A name with nothing Vietnamese in it is not touched.
  expect('Sony ZV-1', 'Sony ZV-1', 'Fotoaparát Sony ZV-1');
  // A name that is only a brand and Vietnamese words falls back to the brand.
  expect('Anlene Bao bì mới', 'Anlene', 'Anlene');

  // The vi title keeps the stored Vietnamese name.
  assert.match(
    formatProductDisplayTitle(
      find(
        'Ampharco USA Viên uống tăng cường sức khỏe Amfagold Cordy Plus Hộp 30 viên'
      ),
      'vi'
    ),
    /Amfagold Cordy Plus/
  );

  // Short Latin words stay next to Vietnamese ones, so sibling variants differ.
  const sib = (name: string, brand: string, category = 'supplements') =>
    formatProductDisplayTitle({ name, brand, category_slug: category }, 'en');
  const men = sib(
    'Centrum Men Viên uống bổ sung vitamin Hộp 30 viên',
    'Centrum'
  );
  const women = sib(
    'Centrum Women Viên uống bổ sung vitamin Hộp 30 viên',
    'Centrum'
  );
  const silver = sib(
    'Centrum Silver Viên uống bổ sung vitamin Hộp 30 viên',
    'Centrum'
  );
  assert.match(men, /\bMen\b/, men);
  assert.match(women, /\bWomen\b/, women);
  assert.equal(
    new Set([men, women, silver]).size,
    3,
    `${men} | ${women} | ${silver}`
  );
  const bio = sib('Nature Made Bio Sữa ong chúa Hộp 100 viên', 'Nature Made');
  const fish = sib(
    'Nature Made Fish Oil Sữa ong chúa Hộp 100 viên',
    'Nature Made'
  );
  assert.match(bio, /\bBio\b/, bio);
  assert.notEqual(bio, fish);

  // Unaccented Vietnamese tokens left behind by a dropped accented phrase go too.
  assert.equal(
    sib('Nature Made Bio Sữa ong chúa Hộp 100 viên', 'Nature Made').includes(
      'ong'
    ),
    false
  );
  assert.equal(
    sib('Nature Made Bio Sữa ong chúa Hộp 100 viên', 'Nature Made'),
    'Nature Made Bio 100 pcs'
  );

  // Linear on long adversarial names (growth ratio, DOS/Rate#3117).
  const longNames: Array<[(count: number) => string, number]> = [
    [(count) => 'viên '.repeat(count), 20_000],
    [(count) => '1 '.repeat(count), 20_000],
    [(count) => '1+'.repeat(count), 20_000],
    [(count) => 'hoa '.repeat(count), 20_000],
    [(count) => 'ă '.repeat(count), 20_000],
    [(count) => `${'1'.repeat(count)} viên`, 40_000],
  ];
  for (const [i, [makeRun, n]] of longNames.entries()) {
    assertLinearTime(
      `cs product title on long adversarial name ${i}`,
      (count) => {
        const run = makeRun(count);
        return () =>
          formatProductDisplayTitle(
            {
              name: `Acme ${run}`,
              brand: 'Acme',
              category_slug: 'supplements',
            },
            'cs'
          );
      },
      n
    );
  }

  console.log(
    '✅ en and cs titles hold no Vietnamese suite passed (DOS/Rate#2871)'
  );
}

main();
