/**
 * DOS/Rate#3151: branches of one chain are separate places. The merge planner never pairs two
 * masters that are provably different places (two source records, or coordinates a street
 * apart), and still merges true duplicates.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  distanceMeters,
  distinctPlaceReason,
  findPlaceIdentityMatches,
  MAX_DUPLICATE_DISTANCE_METERS,
  planPlaceDuplicateMerges,
  type PlaceIdentityRow,
} from '../place-identity.js';
import { planPlaceMergesWith } from '../jobs/plan-place-merges.js';
import type { RateSupabaseClient } from '../types.js';

let seq = 0;
function branch(
  over: Partial<PlaceIdentityRow> & { name: string; address: string }
): PlaceIdentityRow {
  seq += 1;
  const id = over.id ?? `m${seq}`;
  return {
    id,
    modelKey: `place:${id}:hcm-${id}`,
    slug: `slug-${id}`,
    categoryId: 'cat-cafes',
    provinceCode: 'hcm',
    geohash7: null,
    createdAt: `2026-11-${String(10 + (seq % 15)).padStart(2, '0')}T00:00:00Z`,
    ...over,
  };
}

// The Trung Nguyen Legend branches from the #2974 dry run, real addresses and coordinates.
const TN_NAME = 'Trung Nguyên Legend Café';
const tn12 = { lat: 10.77934, lng: 106.69638, address: '12 Đường Alexandre De Rhodes, Quận 1' };
const tn219 = { lat: 10.77268, lng: 106.69542, address: '219 Lý Tự Trọng, Quận 1' };
const tn272 = {
  lat: 10.80201,
  lng: 106.71162,
  address: '272 Đường Xô Viết Nghệ Tĩnh, Quận Bình Thạnh',
};

test('Trung Nguyen branches at different addresses stay apart', () => {
  const rows = [
    branch({ name: `${TN_NAME} - 12 Alexandre De Rhodes`, ...tn12, sourceId: 'ov-12' }),
    branch({ name: `${TN_NAME} - 219 Lý Tự Trọng`, ...tn219, sourceId: 'ov-219' }),
    branch({ name: `${TN_NAME} - 272 Xô Viết Nghệ Tĩnh`, ...tn272, sourceId: 'ov-272' }),
    branch({ name: TN_NAME, ...tn12, sourceId: 'ov-12' }),
  ];
  const plan = planPlaceDuplicateMerges(rows);
  // The generic row and the 12 Alexandre de Rhodes row differ in name, so no group at all.
  assert.deepEqual(plan.groups, []);
  assert.deepEqual(plan.pairs, []);
});

test('California Fitness at two addresses stays apart even with one shared name', () => {
  const name = 'California Fitness & Yoga';
  const lim = { lat: 10.77455, lng: 106.68795, address: '62A Cach Mang Thang 8 St., Quận 3' };
  const mipec = { lat: 21.04568, lng: 105.86612, address: 'Tòa nhà Mipec Riverside, Long Biên' };
  const rows = [
    branch({ name, ...lim, categoryId: 'cat-gyms', sourceId: 'ov-lim' }),
    branch({ name, ...mipec, categoryId: 'cat-gyms', provinceCode: 'hanoi', sourceId: 'ov-mipec' }),
  ];
  assert.deepEqual(planPlaceDuplicateMerges(rows).pairs, []);
});

test('chain branches whose stored text collapsed to one name and address stay apart', () => {
  // Without the guard these group (same name and address text) and would be proposed as a merge.
  const tnA = branch({
    name: TN_NAME,
    address: 'Quận 1',
    lat: tn12.lat,
    lng: tn12.lng,
    sourceId: 'ov-12',
  });
  const tnB = branch({
    name: TN_NAME,
    address: 'Quận 1',
    lat: tn219.lat,
    lng: tn219.lng,
    sourceId: 'ov-219',
  });
  const tnPlan = planPlaceDuplicateMerges([tnA, tnB]);
  assert.deepEqual(tnPlan.pairs, []);
  assert.equal(tnPlan.skipped.length, 1);

  const cf = { name: 'California Fitness & Yoga', categoryId: 'cat-gyms', address: 'Việt Nam' };
  const cfA = branch({ ...cf, lat: 10.77455, lng: 106.68795, sourceId: 'ov-lim' });
  const cfB = branch({ ...cf, lat: 10.77455, lng: 106.68795 + 0.01, sourceId: null });
  const cfPlan = planPlaceDuplicateMerges([cfA, cfB]);
  assert.deepEqual(cfPlan.pairs, []);
  assert.match(cfPlan.skipped[0]!.reason, /^different branches: coordinates \d+ m apart$/);
});

test('the same text on two source records is a branch group, listed as skipped', () => {
  // Two real branches whose stored address text was cut down to the same street line.
  const a = branch({
    name: 'Fit24 Fitness',
    address: '3 Đường 3 Tháng 2, Quận 10',
    lat: 10.77718,
    lng: 106.68072,
    sourceId: 'ov-a',
  });
  const b = branch({
    name: 'Fit24 Fitness',
    address: '3 Đường 3 Tháng 2, Quận 10',
    lat: 10.77718,
    lng: 106.68072,
    sourceId: 'ov-b',
  });
  const plan = planPlaceDuplicateMerges([a, b]);
  assert.deepEqual(plan.pairs, []);
  assert.equal(plan.skipped.length, 1);
  assert.match(
    plan.skipped[0]!.reason,
    /^different branches: different source records: ov-a, ov-b$/
  );
});

test('the same text more than 50 m apart is skipped, within 50 m it merges', () => {
  const base = {
    name: 'VUS Morning Star',
    address: '57 QL13, Quận Bình Thạnh',
    lat: 10.81186,
    lng: 106.71202,
  };
  const near = branch({ ...base, lat: 10.81186 + 0.0002, sourceId: null }); // about 22 m
  const far = branch({ ...base, lat: 10.81186 + 0.005, sourceId: null }); // about 556 m
  const anchor = branch({ ...base, sourceId: null });
  assert.equal(planPlaceDuplicateMerges([anchor, near]).pairs.length, 1);
  const plan = planPlaceDuplicateMerges([anchor, far]);
  assert.deepEqual(plan.pairs, []);
  assert.match(plan.skipped[0]!.reason, /^different branches: coordinates \d+ m apart$/);
  assert.ok(distanceMeters(anchor as never, far as never) > MAX_DUPLICATE_DISTANCE_METERS);
});

test('true duplicates still merge: same text, same source record, same point', () => {
  const dup = {
    name: 'Trung Nguyên Legend Café - 12 Alexandre De Rhodes',
    ...tn12,
    sourceId: 'ov-12',
  };
  const survivor = branch({ ...dup, createdAt: '2026-11-01T00:00:00Z' });
  const copy = branch({ ...dup, createdAt: '2026-11-02T00:00:00Z' });
  const plan = planPlaceDuplicateMerges([copy, survivor]);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(
    plan.pairs.map(p => [p.oldKey, p.newKey]),
    [[copy.modelKey, survivor.modelKey]]
  );
});

test('rows without coordinates or source ids keep the old behaviour', () => {
  const a = branch({ name: 'Adora Hotel', address: '15 Đồng Khởi, Quận 1', provinceCode: 'vn' });
  const b = branch({ name: 'Adora Hotel', address: '15 Đồng Khởi, Quận 1' });
  assert.equal(distinctPlaceReason(a, b), null);
  assert.equal(planPlaceDuplicateMerges([a, b]).pairs.length, 1);
  // A source id on one side only is not a conflict.
  assert.equal(distinctPlaceReason({ ...a, sourceId: 'ov-x' }, b), null);
  // Half a coordinate pair is dropped, never compared.
  assert.equal(distinctPlaceReason({ ...a, lat: 10.1 }, { ...b, lat: 50.1 }), null);
});

test('the ingest duplicate lookup applies the same rule', () => {
  const subject = branch({
    name: 'Highlands Coffee',
    address: '1 Lê Lợi, Quận 1',
    lat: 10.7769,
    lng: 106.7009,
  });
  const sameSpot = branch({
    name: 'Highlands Coffee',
    address: '1 Lê Lợi, Quận 1',
    lat: 10.7769,
    lng: 106.7009,
  });
  const elsewhere = branch({
    name: 'Highlands Coffee',
    address: '1 Lê Lợi, Quận 1',
    lat: 10.8,
    lng: 106.7,
  });
  assert.deepEqual(
    findPlaceIdentityMatches(subject, [sameSpot, elsewhere]).map(r => r.id),
    [sameSpot.id]
  );
});

test('the plan job reads coordinates and the Overture id from place_details', async () => {
  const a = branch({ name: 'Cong Caphe', address: '4 Lý Thường Kiệt, Hai Bà Trưng' });
  const b = branch({ name: 'Cong Caphe', address: '4 Lý Thường Kiệt, Hai Bà Trưng' });
  const c = branch({ name: 'Cong Caphe', address: '4 Lý Thường Kiệt, Hai Bà Trưng' });
  const master = (r: PlaceIdentityRow) => ({
    id: r.id,
    model_key: r.modelKey,
    slug: r.slug,
    name: r.name,
    category_id: r.categoryId,
    created_at: r.createdAt,
    status: 'published',
    entity_type: 'place',
  });
  // numeric columns arrive as strings, float8 as numbers; b is a different Overture record.
  const detail = (r: PlaceIdentityRow, lat: unknown, lng: unknown, overture: string) => ({
    master_id: r.id,
    province_code: 'hanoi',
    address: r.address,
    geohash7: 'w7er8ff',
    geo_lat: lat,
    geo_lng: lng,
    source_ids: { overture },
  });
  const masters = [master(a), master(b), master(c)];
  const details = [
    detail(a, '21.02156', '105.85699', 'ov-1'),
    detail(b, 21.02156, 105.85699, 'ov-2'),
    detail(c, 21.02156, 105.85699, 'ov-1'),
  ];
  const client = {
    from(table: string) {
      const rows = () => (table === 'master_products' ? masters : details);
      const builder = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        order: () => builder,
        range: (from: number, to: number) =>
          Promise.resolve({ data: rows().slice(from, to + 1), error: null }),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: rows(), error: null }).then(resolve),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  const report = await planPlaceMergesWith(client);
  assert.equal(report.groups.length, 0);
  assert.equal(report.skipped.length, 1);
  assert.match(report.skipped[0]!.reason, /different source records: ov-1, ov-2/);
});
