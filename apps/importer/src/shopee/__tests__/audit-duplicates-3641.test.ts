/**
 * `audit:duplicates` (DOS/Rate#3641): groups of published masters that share a strong source id,
 * the survivor and verdict of each, and the `copy=survivor` pairs. Fixtures only; the database
 * is a small in-memory double.
 */
import assert from 'node:assert/strict';
import {
  classifyGroup,
  collectStrongIds,
  findSharedIdMemberSets,
  formatMarkdown,
  formatPairs,
  normalizeStrongId,
  pickSurvivor,
  planDuplicateGroups,
  type AuditMaster,
} from '../duplicate-audit.js';
import { pickPlaceSurvivor, type PlaceIdentityRow } from '../place-identity.js';
import { parseArgs, runDuplicateAudit } from '../jobs/audit-duplicates.js';
import type { RateSupabaseClient } from '../types.js';

function master(over: Partial<AuditMaster> & { slug: string }): AuditMaster {
  return {
    id: over.id ?? `id-${over.slug}`,
    name: over.slug,
    entityKind: 'place',
    createdAt: '2026-12-01T00:00:00Z',
    provinceCode: 'hanoi',
    address: '1 P. Hàng Da',
    lat: 21.03138,
    lng: 105.84659,
    ids: collectStrongIds([{ kind: 'overture', value: 'AAA-111' }]),
    reviews: 0,
    citations: 0,
    priceAlerts: 0,
    listings: 0,
    ...over,
  };
}

function testNormalisation() {
  assert.equal(normalizeStrongId('overture', ' ABC-1 '), 'abc-1');
  assert.equal(normalizeStrongId('osm', 'node/42'), 'node/42');
  assert.equal(normalizeStrongId('gtin', '8-934563 138 2'), null, 'bad length');
  assert.equal(normalizeStrongId('gtin', '893456313825'), '00893456313825');
  assert.equal(
    normalizeStrongId('gtin', '0893456313825'),
    '00893456313825',
    'EAN-13 equals UPC-A with a 0'
  );
  assert.equal(normalizeStrongId('gtin', '0000000000000'), null);
  assert.equal(normalizeStrongId('domain', 'https://www.Vingroup.net/about?x=1'), 'vingroup.net');
  assert.equal(normalizeStrongId('domain', 'vingroup.net'), 'vingroup.net');
  assert.equal(
    normalizeStrongId('domain', 'https://www.facebook.com/somepage'),
    null,
    'shared host'
  );
  assert.equal(normalizeStrongId('domain', 'https://shop.wixsite.com/x'), null, 'shared host');
  assert.equal(normalizeStrongId('domain', 'localhost'), null);
  assert.equal(normalizeStrongId('overture', 42), null);
  assert.equal(normalizeStrongId('overture', 'a\u0000b'), null);
  assert.deepEqual(
    collectStrongIds([
      { kind: 'overture', value: 'X' },
      { kind: 'overture', value: 'x' },
      { kind: 'overture', value: '' },
    ]),
    [{ kind: 'overture', value: 'x' }]
  );
}

function testSurvivorRuleMatchesPlaceRule() {
  const rows = [
    master({ slug: 'b-vn', provinceCode: 'vn', createdAt: '2026-11-01T00:00:00Z' }),
    master({ slug: 'c-new', createdAt: '2026-12-05T00:00:00Z' }),
    master({ slug: 'a-old', createdAt: '2026-12-02T00:00:00Z' }),
    master({ slug: 'a-old-2', createdAt: '2026-12-02T00:00:00Z' }),
  ];
  const asIdentity = (m: AuditMaster): PlaceIdentityRow => ({
    id: m.id,
    modelKey: `k:${m.slug}:v`,
    slug: m.slug,
    name: m.name,
    categoryId: 'cat',
    provinceCode: m.provinceCode,
    address: m.address,
    geohash7: null,
    createdAt: m.createdAt,
  });
  assert.equal(pickSurvivor(rows).slug, 'a-old', 'resolved province beats an older vn');
  assert.equal(pickSurvivor(rows).slug, pickPlaceSurvivor(rows.map(asIdentity)).slug);
  const products = [
    master({
      slug: 'p-new',
      entityKind: 'product',
      provinceCode: '',
      createdAt: '2026-12-05T00:00:00Z',
    }),
    master({
      slug: 'p-old',
      entityKind: 'product',
      provinceCode: '',
      createdAt: '2026-12-01T00:00:00Z',
    }),
  ];
  assert.equal(pickSurvivor(products).slug, 'p-old');
}

function testGroupingAndVerdicts() {
  const clearA = master({ slug: 'clear-old', createdAt: '2026-12-01T00:00:00Z', citations: 1 });
  const clearB = master({ slug: 'clear-new', createdAt: '2026-12-09T00:00:00Z' });
  const contentA = master({
    slug: 'content-old',
    ids: collectStrongIds([{ kind: 'overture', value: 'bbb' }]),
    citations: 1,
  });
  const contentB = master({
    slug: 'content-new',
    createdAt: '2026-12-09T00:00:00Z',
    ids: collectStrongIds([{ kind: 'overture', value: 'bbb' }]),
    citations: 1,
  });
  const farA = master({
    slug: 'far-old',
    ids: collectStrongIds([{ kind: 'overture', value: 'ccc' }]),
  });
  const farB = master({
    slug: 'far-new',
    createdAt: '2026-12-09T00:00:00Z',
    ids: collectStrongIds([{ kind: 'overture', value: 'ccc' }]),
    lat: 21.04,
    lng: 105.85,
  });
  const reviewed = master({
    slug: 'rev-new',
    createdAt: '2026-12-09T00:00:00Z',
    ids: collectStrongIds([{ kind: 'osm', value: 'node/9' }]),
    reviews: 2,
  });
  const reviewedOld = master({
    slug: 'rev-old',
    ids: collectStrongIds([{ kind: 'osm', value: 'node/9' }]),
  });
  const conflictA = master({
    slug: 'conf-old',
    ids: collectStrongIds([
      { kind: 'osm', value: 'node/1' },
      { kind: 'overture', value: 'ddd' },
    ]),
  });
  const conflictB = master({
    slug: 'conf-new',
    createdAt: '2026-12-09T00:00:00Z',
    ids: collectStrongIds([
      { kind: 'osm', value: 'node/1' },
      { kind: 'overture', value: 'eee' },
    ]),
  });
  const lone = master({
    slug: 'lone',
    ids: collectStrongIds([{ kind: 'overture', value: 'zzz' }]),
  });
  const noIds = master({ slug: 'no-ids', ids: [] });
  const groups = planDuplicateGroups([
    clearA,
    clearB,
    contentA,
    contentB,
    farA,
    farB,
    reviewed,
    reviewedOld,
    conflictA,
    conflictB,
    lone,
    noIds,
  ]);
  const by = (slug: string) => groups.find(g => g.survivor.slug === slug)!;
  assert.equal(groups.length, 5, groups.map(g => g.survivor.slug).join());
  assert.equal(by('clear-old').verdict, 'clear_cut');
  assert.deepEqual(
    by('clear-old').copies.map(c => c.slug),
    ['clear-new']
  );
  assert.equal(by('clear-old').maxDistanceMeters, 0);
  assert.equal(by('content-old').verdict, 'has_content');
  assert.match(by('content-old').reasons.join(), /expert citation/);
  assert.equal(by('far-old').verdict, 'not_provably_same');
  assert.match(by('far-old').reasons.join(), /m from the survivor/);
  assert.equal(by('rev-old').verdict, 'has_content');
  assert.match(by('rev-old').reasons.join(), /2 review/);
  assert.equal(by('conf-old').verdict, 'not_provably_same');
  assert.match(by('conf-old').reasons.join(), /different overture id/);
  // A listing or price alert on a copy does not block a clear-cut merge.
  const moved = classifyGroup(
    [
      master({ slug: 'm-old' }),
      master({ slug: 'm-new', createdAt: '2026-12-09T00:00:00Z', listings: 3, priceAlerts: 1 }),
    ],
    collectStrongIds([{ kind: 'overture', value: 'aaa-111' }])
  );
  assert.equal(moved.verdict, 'clear_cut');
}

function testSameSetIsOneGroupAndKinds() {
  const a = master({
    slug: 'two-ids-old',
    ids: collectStrongIds([
      { kind: 'overture', value: 'k1' },
      { kind: 'osm', value: 'node/5' },
    ]),
  });
  const b = master({
    slug: 'two-ids-new',
    createdAt: '2026-12-09T00:00:00Z',
    ids: collectStrongIds([
      { kind: 'overture', value: 'k1' },
      { kind: 'osm', value: 'node/5' },
    ]),
  });
  const sets = findSharedIdMemberSets([a, b]);
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0]!.sharedIds.map(i => i.kind).sort(), ['osm', 'overture']);

  // Three copies: one survivor, two pairs. A product and a place never mix, even on one value.
  const t = (slug: string, day: string) =>
    master({
      slug,
      createdAt: `2026-12-${day}T00:00:00Z`,
      ids: collectStrongIds([{ kind: 'overture', value: 'tri' }]),
    });
  const three = planDuplicateGroups([t('t3', '09'), t('t1', '01'), t('t2', '05')]);
  assert.equal(three.length, 1);
  assert.equal(three[0]!.survivor.slug, 't1');
  assert.deepEqual(three[0]!.copies.map(c => c.slug).sort(), ['t2', 't3']);

  const gtinOf = (slug: string, day: string, kind: AuditMaster['entityKind']) =>
    master({
      slug,
      entityKind: kind,
      provinceCode: '',
      lat: null,
      lng: null,
      createdAt: `2026-12-${day}T00:00:00Z`,
      ids: collectStrongIds([{ kind: 'gtin', value: '8934563138254' }]),
    });
  const mixed = planDuplicateGroups([
    gtinOf('prod-a', '01', 'product'),
    gtinOf('prod-b', '02', 'product'),
    gtinOf('org-a', '03', 'organization'),
  ]);
  assert.equal(mixed.length, 1, 'a product and an organization are not one group');
  assert.equal(mixed[0]!.entityKind, 'product');
  assert.equal(mixed[0]!.verdict, 'clear_cut');
}

// ---- a small in-memory database ---------------------------------------------------------------

type Row = Record<string, unknown>;

function fakeClient(tables: Record<string, Row[]>, log: string[]): RateSupabaseClient {
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let orderKey: string | null = null;
    let range: [number, number] | null = null;
    const exec = () => {
      let rows = (tables[table] ?? []).filter(r => filters.every(f => f(r)));
      if (orderKey) {
        const k = orderKey;
        rows = [...rows].sort((a, b) => String(a[k]).localeCompare(String(b[k])));
      }
      if (range) rows = rows.slice(range[0], range[1] + 1);
      return { data: rows, error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (c: string, v: unknown) => (filters.push(r => r[c] === v), q),
      in: (c: string, vs: unknown[]) => (filters.push(r => vs.includes(r[c])), q),
      is: (c: string, v: unknown) => (filters.push(r => (r[c] ?? null) === v), q),
      order: (c: string) => ((orderKey = c), q),
      range: (a: number, b: number) => ((range = [a, b]), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        log.push(table);
        return Promise.resolve(exec()).then(resolve, reject);
      },
    };
    for (const banned of ['insert', 'update', 'upsert', 'delete', 'rpc']) {
      q[banned] = () => {
        throw new Error(`write call ${banned} on ${table}`);
      };
    }
    return q;
  };
  return { from } as unknown as RateSupabaseClient;
}

async function testReaderEndToEnd() {
  const m = (id: string, slug: string, day: string, extra: Row = {}): Row => ({
    id,
    slug,
    name: slug,
    entity_type: 'place',
    status: 'published',
    created_at: `2026-12-${day}T00:00:00Z`,
    item_id: `item-${id}`,
    metadata: {},
    specifications: {},
    ...extra,
  });
  const d = (id: string, overture: string, over: Row = {}): Row => ({
    master_id: id,
    source_ids: { overture },
    province_code: 'hanoi',
    address: '1 P. Hàng Da',
    geo_lat: 21.03138,
    geo_lng: 105.84659,
    website: null,
    ...over,
  });
  const tables: Record<string, Row[]> = {
    master_products: [
      m('p1', 'cafe-a-old', '01'),
      m('p2', 'cafe-a-new', '09'),
      m('p3', 'spa-b-old', '02'),
      m('p4', 'spa-b-new', '08'),
      m('p5', 'solo', '03'),
      m('g1', 'phone-old', '01', {
        entity_type: 'product',
        specifications: { EAN: '8934563138254' },
      }),
      m('g2', 'phone-new', '04', { entity_type: 'product', metadata: { gtin: '8934563138254' } }),
      m('o1', 'org-old', '01', { entity_type: 'organization' }),
      m('o2', 'org-new', '02', {
        entity_type: 'organization',
        metadata: { website: 'https://www.acme.vn/x' },
      }),
      m('x1', 'archived-copy', '01', { status: 'archived' }),
      m('x2', 'draft-copy', '01', { status: 'draft' }),
    ],
    place_details: [
      d('p1', 'ov-a'),
      d('p2', 'ov-a'),
      d('p3', 'ov-b'),
      d('p4', 'ov-b'),
      d('p5', 'ov-solo'),
      d('x2', 'ov-a'),
      d('o1', 'x', { source_ids: {}, website: 'acme.vn' }),
    ],
    reviews: [
      { id: 'r1', product_id: 'p4', item_id: 'item-p4' },
      { id: 'r2', product_id: null, item_id: 'item-p4' },
    ],
    expert_citations: [
      { id: 'c1', master_product_id: 'p1' },
      { id: 'c2', master_product_id: 'x1' },
      { id: 'c3', master_product_id: 'x1' },
    ],
    price_alerts: [{ id: 'a1', master_product_id: 'p2' }],
    products: [
      { id: 'l1', item_id: 'item-p2' },
      { id: 'l2', item_id: 'item-p2' },
    ],
  };
  const log: string[] = [];
  const report = await runDuplicateAudit(fakeClient(tables, log), new Date('2026-12-11T10:00:00Z'));

  assert.deepEqual(report.scanned, { place: 5, product: 2, organization: 2 });
  assert.deepEqual(report.counts, { clear_cut: 3, has_content: 1, not_provably_same: 0 });
  assert.deepEqual(report.pairs, ['cafe-a-new=cafe-a-old']);
  const cafe = report.groups.find(g => g.survivor.slug === 'cafe-a-old')!;
  assert.equal(cafe.verdict, 'clear_cut');
  assert.equal(cafe.survivor.citations, 1);
  assert.equal(cafe.copies[0]!.priceAlerts, 1);
  assert.equal(cafe.copies[0]!.listings, 2);
  const spa = report.groups.find(g => g.survivor.slug === 'spa-b-old')!;
  assert.equal(spa.verdict, 'has_content');
  assert.equal(spa.copies[0]!.reviews, 2, 'a review by product plus a review by item');
  assert.deepEqual(report.pairsNeedingDecision, ['spa-b-new=spa-b-old']);
  const phone = report.groups.find(g => g.entityKind === 'product')!;
  assert.equal(phone.survivor.slug, 'phone-old');
  assert.equal(phone.sharedIds[0]!.value, '08934563138254'.padStart(14, '0'));
  const org = report.groups.find(g => g.entityKind === 'organization')!;
  assert.equal(org.sharedIds[0]!.value, 'acme.vn');
  assert.equal(report.carrying.overture, 5);
  assert.equal(report.carrying.gtin, 2);
  assert.equal(report.carrying.domain, 2);
  assert.deepEqual(report.orphanCitations, { count: 2, masters: 1 });
  assert.ok(
    !report.groups.some(g => g.copies.concat(g.survivor).some(c => c.slug === 'draft-copy')),
    'drafts are not scanned'
  );

  const md = formatMarkdown(report);
  assert.match(md, /Orphan expert citations \(on archived masters\): 2 on 1 master/);
  assert.match(md, /cafe-a-new=cafe-a-old/);
  assert.match(md, /Has content on a copy/);
  assert.equal(formatPairs(report), 'cafe-a-new=cafe-a-old');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(report)));

  // An empty database is a clean report, not an error.
  const empty = await runDuplicateAudit(fakeClient({}, []), new Date('2026-12-11T10:00:00Z'));
  assert.equal(empty.groups.length, 0);
  assert.equal(formatPairs(empty), '');
}

function testArgs() {
  assert.deepEqual(parseArgs([]), { format: 'markdown' });
  assert.deepEqual(parseArgs(['--format', 'json']), { format: 'json' });
  assert.deepEqual(parseArgs(['--format=pairs']), { format: 'pairs' });
  assert.throws(() => parseArgs(['--format', 'xml']), /--format must be/);
  assert.throws(() => parseArgs(['--apply']), /Unknown argument/);
}

testNormalisation();
testSurvivorRuleMatchesPlaceRule();
testGroupingAndVerdicts();
testSameSetIsOneGroupAndKinds();
testArgs();
await testReaderEndToEnd();
console.log('✅ audit-duplicates suite passed (DOS/Rate#3641)');
