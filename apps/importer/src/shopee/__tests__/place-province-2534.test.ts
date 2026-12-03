/**
 * DOS/Rate#2534: a place is published only with a resolved province and a name with a Latin letter.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  effectiveProvinceCode,
  hasLatinLetters,
  resolveProvinceCodeFromAddress,
} from '../place-province.js';
import { listPlaceFixesWith, proposePlaceFixes } from '../jobs/list-place-fixes.js';
import { crawledPublishBlockers } from '../jobs/publish-masters.js';
import { upsertPlaceDetails } from '../shopee-to-supabase.js';
import type { RateSupabaseClient } from '../types.js';

test('an address that names Hồ Chí Minh resolves to hcm, with or without accents', () => {
  assert.equal(
    resolveProvinceCodeFromAddress('253, Nguyễn Văn Trỗi, Phú Nhuận, Hồ Chí Minh, Việt Nam'),
    'hcm'
  );
  assert.equal(
    resolveProvinceCodeFromAddress('208 Nguyen Huu Canh, Binh Thanh, Ho Chi Minh'),
    'hcm'
  );
  assert.equal(
    resolveProvinceCodeFromAddress('Cote 400, Vườn Quốc Gia Ba Vì, Huyện Ba Vì, Hà Nội, Việt Nam'),
    'hanoi'
  );
  assert.equal(resolveProvinceCodeFromAddress('1 Lê Lợi, Quận 1, TP. Hồ Chí Minh'), 'hcm');
  assert.equal(
    resolveProvinceCodeFromAddress(
      'Số 13 ngõ 19 phố Liễu Giai, Quận Ba Đình, Hà Nội, Việt Nam, 100000'
    ),
    'hanoi'
  );
  assert.equal(resolveProvinceCodeFromAddress('12 Trần Phú, Nha Trang'), 'khanhhoa');
});

test('a street named after a city is not the city: only the address tail counts', () => {
  assert.equal(resolveProvinceCodeFromAddress('Xa lộ Hà Nội, Thủ Đức'), null);
  assert.equal(resolveProvinceCodeFromAddress('Đường Đà Nẵng, Quận Ngô Quyền'), null);
  assert.equal(resolveProvinceCodeFromAddress('12 Hai Phong Street, District 3'), null);
  assert.equal(resolveProvinceCodeFromAddress('Xa lộ Hà Nội, Thủ Đức, Hồ Chí Minh'), 'hcm');
  assert.equal(effectiveProvinceCode('vn', 'Xa lộ Hà Nội, Thủ Đức'), 'vn');
});

test('an address with no province, or two different ones, resolves to nothing', () => {
  assert.equal(resolveProvinceCodeFromAddress('522 Vinh Khanh Street'), null);
  assert.equal(resolveProvinceCodeFromAddress('19-23 Lam Son Square, District 1'), null);
  assert.equal(resolveProvinceCodeFromAddress('Hà Nội, Hồ Chí Minh'), null);
  assert.equal(resolveProvinceCodeFromAddress(null), null);
  assert.equal(resolveProvinceCodeFromAddress('  '), null);
});

test('a stated province stays; vn is replaced only when the address names one', () => {
  assert.equal(effectiveProvinceCode('danang', 'Hà Nội'), 'danang');
  assert.equal(effectiveProvinceCode('vn', '1 Lê Lợi, Hồ Chí Minh'), 'hcm');
  assert.equal(effectiveProvinceCode('vn', '522 Vinh Khanh Street'), 'vn');
  assert.equal(effectiveProvinceCode('', null), 'vn');
});

test('a name with no Latin letter fails; Vietnamese, English and mixed names pass', () => {
  assert.equal(hasLatinLetters('イースティン・グランド・ホテル・サイゴン'), false);
  assert.equal(hasLatinLetters('いからし歯科'), false);
  assert.equal(hasLatinLetters('Khách sạn Mường Thanh Grand Hà Nội'), true);
  assert.equal(hasLatinLetters('Adora Ben Thanh Hotel'), true);
  assert.equal(hasLatinLetters('Hotel 小川 Saigon'), true);
  assert.equal(hasLatinLetters('12345'), false);
  assert.equal(hasLatinLetters(''), false);
});

const placeRow = {
  id: 'm-1',
  model_key: 'place:adora:hcm-1',
  slug: 'adora-hcm-1',
  name: 'Adora Ben Thanh Hotel',
  brand: 'Adora',
  status: 'draft',
  category_id: 'cat-hotels',
  entity_type: 'place',
  images: [],
  thumbnail: null,
  specifications: { category_slug: 'hotels' },
};
const detail = (over: Record<string, unknown> = {}) => ({
  place_key: 'place:adora:hcm-1',
  branch_group_key: 'adora',
  province_code: 'hcm',
  address: '42-44 Thủ Khoa Huân, Bến Thành, Hồ Chí Minh, Việt Nam',
  ...over,
});

test('the publish gate blocks a place with province vn and names the province its address gives', () => {
  const blockers = crawledPublishBlockers(placeRow as never, {
    categorySlug: 'hotels',
    placeDetail: detail({ province_code: 'vn' }),
  });
  assert.ok(
    blockers.some(r => r.includes('unresolved') && r.includes('"hcm"')),
    blockers.join('|')
  );
  const noAddress = crawledPublishBlockers(placeRow as never, {
    categorySlug: 'hotels',
    placeDetail: detail({ province_code: 'vn', address: null }),
  });
  assert.ok(noAddress.some(r => r.includes('resolve the province first')));
});

test('the publish gate blocks a place with a Japanese-only name and passes a clean one', () => {
  const japanese = crawledPublishBlockers(
    { ...placeRow, name: 'ウィンザー・プラザ・ホテル' } as never,
    { categorySlug: 'hotels', placeDetail: detail() }
  );
  assert.ok(japanese.some(r => r.includes('no Latin letters')));
  const clean = crawledPublishBlockers(placeRow as never, {
    categorySlug: 'hotels',
    placeDetail: detail(),
  });
  assert.ok(
    !clean.some(r => r.includes('Latin letters') || r.includes('unresolved')),
    clean.join('|')
  );
});

test('proposePlaceFixes lists only the places with a problem, with the address-derived province', () => {
  const proposals = proposePlaceFixes([
    { slug: 'ok', name: 'Fine Hotel', provinceCode: 'hcm', address: 'x' },
    { slug: 'a', name: 'Adora', provinceCode: 'vn', address: '1 Thủ Khoa Huân, Hồ Chí Minh' },
    { slug: 'b', name: 'Caravelle', provinceCode: 'vn', address: 'Lam Son Square, District 1' },
    { slug: 'c', name: 'ホテル', provinceCode: 'hanoi', address: 'Hà Nội' },
  ]);
  assert.deepEqual(
    proposals.map(p => [p.slug, p.proposedProvince, p.provinceProblem, p.nameProblem]),
    [
      ['a', 'hcm', true, false],
      ['b', null, true, false],
      ['c', null, false, true],
    ]
  );
  assert.match(proposals[0]!.action, /set province_code hcm/);
  assert.match(proposals[1]!.action, /check the source/);
  assert.match(proposals[2]!.action, /back to review/);
});

type Row = Record<string, unknown>;
test('the list job reads published places and writes nothing', async () => {
  const masters: Row[] = [
    { id: '1', slug: 'adora-vn', name: 'Adora', status: 'published', entity_type: 'place' },
    { id: '2', slug: 'fine', name: 'Fine', status: 'published', entity_type: 'place' },
    { id: '3', slug: 'draft-vn', name: 'Draft', status: 'draft', entity_type: 'place' },
  ];
  const details: Row[] = [
    { master_id: '1', province_code: 'vn', address: 'Hồ Chí Minh' },
    { master_id: '2', province_code: 'hcm', address: 'Hồ Chí Minh' },
    { master_id: '3', province_code: 'vn', address: 'Hồ Chí Minh' },
  ];
  const writes: string[] = [];
  const client = {
    from(table: string) {
      const eq: Array<[string, unknown]> = [];
      const builder = {
        select: () => builder,
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        order: () => builder,
        range: (from: number, to: number) =>
          Promise.resolve({
            data: (table === 'master_products' ? masters : details)
              .filter(r => eq.every(([c, v]) => r[c] === v))
              .slice(from, to + 1),
            error: null,
          }),
        update() {
          writes.push(table);
          return builder;
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  const { scanned, proposals } = await listPlaceFixesWith(client);
  assert.equal(scanned, 2);
  assert.deepEqual(
    proposals.map(p => [p.slug, p.proposedProvince]),
    [['adora-vn', 'hcm']]
  );
  assert.deepEqual(writes, []);
});

test('upsertPlaceDetails stores the province its address names when the crawl sent vn', async () => {
  const upserts: Row[] = [];
  const client = {
    from() {
      return {
        upsert(row: Row) {
          upserts.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  } as unknown as RateSupabaseClient;
  const base = {
    masterId: '11111111-1111-4111-8111-111111111111',
    placeKey: 'place:adora:vn-1',
    branchGroupKey: 'adora',
    sourceIds: {},
  };
  await upsertPlaceDetails(client, {
    ...base,
    provinceCode: 'vn',
    address: '253, Nguyễn Văn Trỗi, Phú Nhuận, Hồ Chí Minh, Việt Nam',
  } as never);
  await upsertPlaceDetails(client, {
    ...base,
    provinceCode: 'vn',
    address: '522 Vinh Khanh Street',
  } as never);
  await upsertPlaceDetails(client, {
    ...base,
    provinceCode: 'hanoi',
    address: 'Hồ Chí Minh',
  } as never);
  assert.deepEqual(
    upserts.map(u => u.province_code),
    ['hcm', 'vn', 'hanoi']
  );
});
