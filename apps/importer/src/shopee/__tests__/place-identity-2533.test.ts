/**
 * DOS/Rate#2533: one place is one master whatever province the crawl resolved.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findPlaceIdentityMatches,
  pickPlaceSurvivor,
  placeIdentityKey,
  planPlaceDuplicateMerges,
  type PlaceIdentityRow,
} from '../place-identity.js';
import { resolveProvinceCodeFromAddress } from '../place-province.js';
import { warnPlaceIdentityDuplicates } from '../place-identity-db.js';
import { assertNoArgs, planPlaceMergesWith } from '../jobs/plan-place-merges.js';
import type { RateSupabaseClient } from '../types.js';

const ADDR = '15 Đồng Khởi, Bến Nghé, Quận 1, Thành phố Hồ Chí Minh';

function place(over: Partial<PlaceIdentityRow> & { id: string }): PlaceIdentityRow {
  return {
    modelKey: `place:adora-hotel:${over.provinceCode ?? 'hcm'}-${over.id}`,
    slug: `adora-hotel-${over.provinceCode ?? 'hcm'}-${over.id}`,
    name: 'Adora Ben Thanh Hotel',
    categoryId: 'cat-hotels',
    provinceCode: 'hcm',
    address: ADDR,
    geohash7: null,
    createdAt: '2026-11-01T00:00:00Z',
    ...over,
  };
}

test('identity ignores case and punctuation and needs both a name and an address', () => {
  assert.equal(
    placeIdentityKey('Adora  Ben-Thanh Hotel', ADDR),
    placeIdentityKey('adora ben thanh hotel', ADDR.toUpperCase().replace(/,/g, ' ,'))
  );
  assert.equal(placeIdentityKey('Adora', null), null);
  assert.equal(placeIdentityKey('Adora', '  ,. '), null);
  assert.equal(placeIdentityKey('', ADDR), null);
});

test('same name and address with province vn and a real province is one place, the located one stays', () => {
  const located = place({ id: 'a1', provinceCode: 'hcm', createdAt: '2026-11-02T00:00:00Z' });
  const copy = place({ id: 'b2', provinceCode: 'vn', createdAt: '2026-11-01T00:00:00Z' });
  assert.deepEqual(
    findPlaceIdentityMatches(copy, [located, copy]).map(r => r.id),
    ['a1']
  );
  assert.equal(pickPlaceSurvivor([copy, located]).id, 'a1');
  const plan = planPlaceDuplicateMerges([copy, located]);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(
    plan.pairs.map(p => [p.oldKey, p.newKey]),
    [[copy.modelKey, located.modelKey]]
  );
  assert.deepEqual(plan.skipped, []);
});

test('different addresses stay apart: branches of one chain are never merged', () => {
  const dongDa = place({ id: 'c1', name: 'AE Fitness', address: '12 Tây Sơn, Đống Đa, Hà Nội' });
  const hoanKiem = place({
    id: 'c2',
    name: 'AE Fitness',
    address: '3 Hàng Bài, Hoàn Kiếm, Hà Nội',
  });
  assert.deepEqual(findPlaceIdentityMatches(dongDa, [dongDa, hoanKiem]), []);
  const plan = planPlaceDuplicateMerges([dongDa, hoanKiem]);
  assert.deepEqual(plan.pairs, []);
  assert.deepEqual(plan.groups, []);
});

test('the same text in another category, without an address, or with two geohashes is not merged', () => {
  const a = place({ id: 'd1' });
  assert.deepEqual(
    planPlaceDuplicateMerges([a, place({ id: 'd2', categoryId: 'cat-homestays' })]).pairs,
    []
  );
  assert.deepEqual(
    planPlaceDuplicateMerges([
      place({ id: 'd3', address: null }),
      place({ id: 'd4', address: null }),
    ]).pairs,
    []
  );
  const geo = planPlaceDuplicateMerges([
    place({ id: 'd5', geohash7: 'w3gvk1e' }),
    place({ id: 'd6', provinceCode: 'vn', geohash7: 'w3gvk9z' }),
  ]);
  assert.deepEqual(geo.pairs, []);
  assert.match(geo.skipped[0]!.reason, /different geohash7/);
});

test('two resolved provinces at one address are skipped, not merged', () => {
  const plan = planPlaceDuplicateMerges([
    place({ id: 'e1', provinceCode: 'hcm' }),
    place({ id: 'e2', provinceCode: 'hanoi' }),
  ]);
  assert.deepEqual(plan.pairs, []);
  assert.match(plan.skipped[0]!.reason, /two resolved provinces: hanoi, hcm/);
});

test('three masters at one address merge into one survivor, oldest resolved first', () => {
  const rows = [
    place({ id: 'f1', provinceCode: 'vn', createdAt: '2026-10-01T00:00:00Z' }),
    place({ id: 'f2', provinceCode: 'hanoi', createdAt: '2026-11-05T00:00:00Z' }),
    place({ id: 'f3', provinceCode: 'hanoi', createdAt: '2026-11-03T00:00:00Z' }),
  ];
  const plan = planPlaceDuplicateMerges(rows);
  assert.equal(plan.groups[0]!.survivor.id, 'f3');
  assert.deepEqual(
    plan.pairs.map(p => p.oldKey).sort(),
    [rows[0]!.modelKey, rows[1]!.modelKey].sort()
  );
  assert.ok(plan.pairs.every(p => p.newKey === rows[2]!.modelKey));
});

type Row = Record<string, unknown>;
function fakeClient(masters: Row[], details: Row[]) {
  const client = {
    from(table: string) {
      const eq: Array<[string, unknown]> = [];
      let ids: unknown[] | undefined;
      const rows = () =>
        (table === 'master_products' ? masters : details)
          .filter(r => eq.every(([c, v]) => r[c] === v))
          .filter(r => !ids || ids.includes(r.id));
      const builder = {
        select: () => builder,
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        in(_c: string, v: unknown[]) {
          ids = v;
          return builder;
        },
        order: () => builder,
        range: (from: number, to: number) =>
          Promise.resolve({ data: rows().slice(from, to + 1), error: null }),
        then(resolve: (v: unknown) => unknown) {
          return Promise.resolve({ data: rows(), error: null }).then(resolve);
        },
      };
      return builder;
    },
  };
  return client as unknown as RateSupabaseClient;
}

const master = (p: PlaceIdentityRow, status = 'published'): Row => ({
  id: p.id,
  model_key: p.modelKey,
  slug: p.slug,
  name: p.name,
  category_id: p.categoryId,
  created_at: p.createdAt,
  status,
  entity_type: 'place',
});
const detail = (p: PlaceIdentityRow): Row => ({
  master_id: p.id,
  province_code: p.provinceCode,
  address: p.address,
  geohash7: p.geohash7,
});

test('the plan job reads the database, prints rekey pairs and writes nothing', async () => {
  const located = place({ id: 'g1' });
  const copy = place({ id: 'g2', provinceCode: 'vn' });
  const other = place({ id: 'g3', name: 'Caravelle', address: '19 Lam Sơn, Quận 1' });
  const draft = place({ id: 'g4', provinceCode: 'vn' });
  const client = fakeClient(
    [master(located), master(copy), master(other), master(draft, 'draft')],
    [located, copy, other, draft].map(detail)
  );
  const report = await planPlaceMergesWith(client);
  assert.equal(report.scanned, 3);
  assert.equal(report.groups.length, 1);
  assert.deepEqual(report.rekeyArgs, [`${copy.modelKey}=${located.modelKey}`]);
  assert.deepEqual(report.unkeyable, []);
  assert.throws(() => assertNoArgs(['--apply']), /Unknown argument/);
});

test('ingest warns about a same name and address twin and never throws', async () => {
  const located = place({ id: 'h1' });
  const copy = place({ id: 'h2', provinceCode: 'vn' });
  const client = fakeClient([master(located), master(copy)], [located, copy].map(detail));
  assert.deepEqual(await warnPlaceIdentityDuplicates(client, 'h2', ADDR), [located.slug]);
  assert.deepEqual(await warnPlaceIdentityDuplicates(client, 'h2', null), []);
  const broken = {
    from() {
      throw new Error('db down');
    },
  } as unknown as RateSupabaseClient;
  assert.deepEqual(await warnPlaceIdentityDuplicates(broken, 'h2', ADDR), []);
});

test('a group where no member has a resolved province merges only with proof of one place', () => {
  const unresolved = (id: string, over: Partial<PlaceIdentityRow> = {}) =>
    place({ id, provinceCode: 'vn', address: '12 Nguyen Trai', ...over });
  // Same text, province vn on both, nothing to tell the cities apart: skipped.
  const skipped = planPlaceDuplicateMerges([unresolved('i1'), unresolved('i2')]);
  assert.deepEqual(skipped.pairs, []);
  assert.match(skipped.skipped[0]!.reason, /no resolved province/);
  // The address names a province: one place.
  const named = planPlaceDuplicateMerges([
    unresolved('i3', { address: '12 Nguyễn Trãi, Hà Nội' }),
    unresolved('i4', { address: '12 nguyễn trãi, hà nội' }),
  ]);
  assert.equal(named.pairs.length, 1);
  // Every member has the same geohash: one place.
  const geo = planPlaceDuplicateMerges([
    unresolved('i5', { geohash7: 'w3gvk1e' }),
    unresolved('i6', { geohash7: 'w3gvk1e' }),
  ]);
  assert.equal(geo.pairs.length, 1);
  // One geohash only on a member of two: not proof.
  const half = planPlaceDuplicateMerges([
    unresolved('i7', { geohash7: 'w3gvk1e' }),
    unresolved('i8'),
  ]);
  assert.deepEqual(half.pairs, []);
});

test('the plan job skips the same name and address in two different provinces', async () => {
  const hcm = place({ id: 'j1', provinceCode: 'hcm' });
  const hanoi = place({ id: 'j2', provinceCode: 'hanoi' });
  const report = await planPlaceMergesWith(
    fakeClient([master(hcm), master(hanoi)], [hcm, hanoi].map(detail))
  );
  assert.deepEqual(report.pairs, []);
  assert.deepEqual(report.rekeyArgs, []);
  assert.match(report.skipped[0]!.reason, /two resolved provinces: hanoi, hcm/);
});

test('province from an address reads the tail only: a street named after a city is not the city', () => {
  assert.equal(
    resolveProvinceCodeFromAddress('253, Nguyễn Văn Trỗi, Phú Nhuận, Hồ Chí Minh, Việt Nam'),
    'hcm'
  );
  assert.equal(
    resolveProvinceCodeFromAddress(
      'Số 13 ngõ 19 phố Liễu Giai, Quận Ba Đình, Hà Nội, Việt Nam, 100000'
    ),
    'hanoi'
  );
  assert.equal(
    resolveProvinceCodeFromAddress('208 Nguyễn Hữu Cảnh, Quận Bình Thạnh, TP. Hồ Chí Minh'),
    'hcm'
  );
  assert.equal(resolveProvinceCodeFromAddress('12 Trần Phú, Nha Trang'), 'khanhhoa');
  assert.equal(resolveProvinceCodeFromAddress('1 Lê Lợi, Quận 1, Ho Chi Minh City'), 'hcm');
  assert.equal(resolveProvinceCodeFromAddress('Xa lộ Hà Nội, Thủ Đức'), null);
  assert.equal(resolveProvinceCodeFromAddress('Xa lộ Hà Nội, Thủ Đức, Hồ Chí Minh'), 'hcm');
  assert.equal(resolveProvinceCodeFromAddress('Đường Đà Nẵng, Quận Ngô Quyền'), null);
  assert.equal(resolveProvinceCodeFromAddress('12 Hai Phong Street, District 3'), null);
  assert.equal(resolveProvinceCodeFromAddress('Hà Nội, Hồ Chí Minh'), null);
  assert.equal(resolveProvinceCodeFromAddress('522 Vinh Khanh Street'), null);
  assert.equal(resolveProvinceCodeFromAddress(null), null);
});
