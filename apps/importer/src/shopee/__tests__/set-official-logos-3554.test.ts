/**
 * DOS/Rate#3554: the logo job plans a logo for each organization, its services and the places of
 * its chain, leaves any master that has a picture, and guards apply and revert.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { LogoPickResult, PickedLogo } from '../logo-picker.js';
import {
  EXCLUDED_ORGS,
  PINNED_LOGOS,
  buildOrgIndex,
  chainMatchOfPlace,
  chainOrgOfPlace,
  chainSiteFromBranches,
  compactName,
  formatLogoPlan,
  isPlaceOrgCompatible,
  isServiceOrgCompatible,
  parseLogoArgs,
  parseLogoSnapshot,
  planLogos,
  providerMatchOfService,
  providerOrgOfService,
  runLogos,
  runRevert,
  type LogoEntity,
  type LogoItemRow,
  type LogoMasterRow,
  type LogoStore,
  type LogoWrite,
} from '../jobs/set-official-logos.js';

let seq = 0;
function master(
  entity: LogoEntity,
  model_key: string,
  name: string,
  brand: string,
  extra: Partial<LogoMasterRow> = {}
): LogoMasterRow {
  seq += 1;
  return {
    id: `m${seq}`,
    model_key,
    name,
    brand,
    entity_type: entity,
    item_id: `i${seq}`,
    images: [],
    thumbnail: null,
    metadata: {},
    updated_at: '2026-12-01T00:00:00Z',
    branch_group_key: null,
    website: null,
    ...extra,
  };
}
const org = (key: string, name: string, site: string | null, extra: Partial<LogoMasterRow> = {}) =>
  master('organization', key, name, name, {
    metadata: site ? { source_url: site } : {},
    ...extra,
  });

const picked = (url: string, source: PickedLogo['source'] = 'jsonld'): PickedLogo => ({
  url,
  source,
  format: 'png',
  width: 300,
  height: 300,
  sameSite: true,
});

function fakeStore(
  rows: LogoMasterRow[],
  itemOverrides: Record<string, Partial<LogoItemRow>> = {}
) {
  const live = new Map(rows.map(r => [r.id, { ...r }]));
  const items = new Map<string, LogoItemRow>(
    rows
      .filter(r => r.item_id)
      .map(r => [
        r.item_id!,
        { id: r.item_id!, images: [], thumbnail: null, ...itemOverrides[r.item_id!] },
      ])
  );
  const calls: string[] = [];
  const store: LogoStore = {
    async listMasters() {
      return [...live.values()];
    },
    async listItems(ids) {
      return new Map(ids.filter(i => items.has(i)).map(i => [i, items.get(i)!]));
    },
    async writeLogo(w) {
      calls.push(`write ${w.modelKey}`);
      const row = live.get(w.masterId)!;
      if (row.updated_at !== w.previous.master.updated_at || row.thumbnail)
        return { master: 0, item: 0 };
      live.set(w.masterId, {
        ...row,
        images: [w.logoUrl],
        thumbnail: w.logoUrl,
        metadata: { ...row.metadata, image_source: w.imageSource },
      });
      const item = w.itemId ? items.get(w.itemId) : undefined;
      if (item && !item.thumbnail)
        items.set(item.id, { ...item, images: [w.logoUrl], thumbnail: w.logoUrl });
      return { master: 1, item: item ? 1 : 0 };
    },
    async restoreLogo(w) {
      calls.push(`restore ${w.modelKey}`);
      const row = live.get(w.masterId)!;
      if (row.thumbnail !== w.logoUrl) return { master: 0, item: 0 };
      live.set(w.masterId, {
        ...row,
        images: [...w.previous.master.images],
        thumbnail: w.previous.master.thumbnail,
        metadata: w.previous.master.metadata,
      });
      return { master: 1, item: 0 };
    },
  };
  return { store, live, items, calls };
}

const picker = (logos: Record<string, PickedLogo | null>, unreachable: string[] = []) => ({
  pickForSite: async (site: string): Promise<{ result: LogoPickResult; reachable: boolean }> => {
    const logo = logos[site] ?? null;
    return {
      reachable: !unreachable.includes(site),
      result: {
        logo,
        candidates: 1,
        rejected: logo ? [] : [{ url: `${site}/x.png`, source: 'icon', reason: 'too-small' }],
      },
    };
  },
  now: () => new Date('2026-12-10T00:00:00Z'),
});

function world() {
  const acb = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const vcb = org('banks:vietcombank:standard', 'Vietcombank', 'https://www.vietcombank.com.vn');
  const hsbc = org('banks:hsbc-viet-nam:standard', 'HSBC Việt Nam', 'https://www.hsbc.com.vn');
  const chain = org('chains:starbucks:standard', 'Starbucks', null, {
    metadata: { chain_cluster_key: 'starbucks' },
  });
  const svcAcb = master('service', 'acb:the-tin-dung-express:unknown', 'ACB Express', 'ACB');
  const svcVcb = master(
    'service',
    'vietcombank:vnd-savings:1-thang',
    'VCB Tiết kiệm',
    'Vietcombank'
  );
  const svcHsbc = master(
    'service',
    'hsbc:the-tin-dung-cash-back:unknown',
    'HSBC Cash Back',
    'HSBC'
  );
  const placeAcb = master('place', 'acb:bank-branch-q1:standard', 'ACB Quận 1', 'ACB', {
    branch_group_key: 'acb',
  });
  const placeHsbc = master(
    'place',
    'hsbc-viet-nam:bank-branch-q3:standard',
    'HSBC Q3',
    'HSBC Việt Nam'
  );
  const placeStar = master('place', 'place:star-1:standard', 'Starbucks Reserve', 'Independent', {
    branch_group_key: 'starbucks',
  });
  const placeOwnPhoto = master('place', 'acb:bank-branch-q2:standard', 'ACB Q2', 'ACB', {
    images: ['https://img/own.jpg'],
    thumbnail: 'https://img/own.jpg',
  });
  const indie = master('place', 'place:cafe-x:standard', 'Cafe X', 'Independent');
  return {
    acb,
    vcb,
    hsbc,
    chain,
    svcAcb,
    svcVcb,
    svcHsbc,
    placeAcb,
    placeHsbc,
    placeStar,
    placeOwnPhoto,
    indie,
  };
}

test('#3554 matching: a service takes its provider, a place its chain, ambiguity takes none', () => {
  const w = world();
  const rows = Object.values(w);
  const index = buildOrgIndex(rows.filter(r => r.entity_type === 'organization'));
  assert.equal(providerOrgOfService(w.svcAcb, index)?.model_key, 'banks:acb:standard');
  assert.equal(providerOrgOfService(w.svcHsbc, index)?.model_key, 'banks:hsbc-viet-nam:standard');
  assert.equal(chainOrgOfPlace(w.placeAcb, index)?.model_key, 'banks:acb:standard');
  assert.equal(chainOrgOfPlace(w.placeHsbc, index)?.model_key, 'banks:hsbc-viet-nam:standard');
  assert.equal(chainOrgOfPlace(w.placeStar, index)?.model_key, 'chains:starbucks:standard');
  assert.equal(chainOrgOfPlace(w.indie, index), null);
  assert.equal(compactName("Wayne's Coffee"), compactName('Waynes Coffee'));
  assert.equal(compactName('Cộng Cà Phê'), 'congcaphe');
});

test('#3554 plan: org, service and chain place take the org logo; a master with a picture is left alone', async () => {
  const w = world();
  const { store } = fakeStore(Object.values(w));
  const plan = await planLogos(
    store,
    picker({
      'https://acb.com.vn/': picked('https://acb.com.vn/logo.png'),
      'https://www.vietcombank.com.vn/': picked('https://www.vietcombank.com.vn/l.svg', 'itemprop'),
      'https://www.hsbc.com.vn/': picked('https://www.hsbc.com.vn/h.png'),
    })
  );
  const by = new Map(plan.writes.map(x => [x.modelKey, x]));
  assert.equal(by.get('banks:acb:standard')!.logoUrl, 'https://acb.com.vn/logo.png');
  assert.equal(by.get('acb:the-tin-dung-express:unknown')!.logoUrl, 'https://acb.com.vn/logo.png');
  assert.equal(by.get('acb:the-tin-dung-express:unknown')!.imageSource.inherited, true);
  assert.equal(
    by.get('hsbc:the-tin-dung-cash-back:unknown')!.ownerKey,
    'banks:hsbc-viet-nam:standard'
  );
  assert.equal(by.get('acb:bank-branch-q1:standard')!.imageSource.kind, 'official_logo');
  assert.equal(by.has('acb:bank-branch-q2:standard'), false, 'a place with its own photo keeps it');
  assert.equal(plan.byType.place.hasImage, 1);
  assert.equal(by.has('place:cafe-x:standard'), false, 'an independent place is never touched');
  // Starbucks has no official site stored: listed, not guessed, and its place gets nothing.
  assert.equal(by.has('chains:starbucks:standard'), false);
  assert.equal(by.has('place:star-1:standard'), false);
  const starbucks = plan.orgs.find(o => o.modelKey === 'chains:starbucks:standard')!;
  assert.equal(starbucks.outcome, 'no-site');
  assert.equal(plan.byType.place.noLogo, 1);
  const report = formatLogoPlan(plan);
  assert.match(report, /organization: 3 get a logo/);
  assert.match(report, /no-site: chains:starbucks:standard/);
});

test('#3554 plan: an unreachable site and a site with no usable logo are told apart and not guessed', async () => {
  const a = org('banks:a:standard', 'A Bank', 'https://a.vn');
  const b = org('banks:b:standard', 'B Bank', 'https://b.vn');
  const { store } = fakeStore([a, b]);
  const plan = await planLogos(store, picker({}, ['https://a.vn/']));
  assert.equal(plan.writes.length, 0);
  assert.deepEqual(
    plan.orgs.map(o => [o.modelKey, o.outcome]),
    [
      ['banks:a:standard', 'site-unreachable'],
      ['banks:b:standard', 'no-usable-logo'],
    ]
  );
});

test('#3554 plan: an organization that already has a picture lends it to its services', async () => {
  const a = org('banks:acb:standard', 'ACB', 'https://acb.com.vn', {
    images: ['https://acb.com.vn/own.png'],
    thumbnail: 'https://acb.com.vn/own.png',
  });
  const s = master('service', 'acb:savings:1', 'ACB savings', 'ACB');
  const { store } = fakeStore([a, s]);
  const plan = await planLogos(store, picker({}));
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0]!.logoUrl, 'https://acb.com.vn/own.png');
  assert.equal(plan.byType.organization.hasImage, 1);
});

test('#3554 plan: a master whose Item already has a picture is left alone', async () => {
  const a = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const { store } = fakeStore([a], {
    [a.item_id!]: { thumbnail: 'https://x/y.png', images: ['https://x/y.png'] },
  });
  const plan = await planLogos(
    store,
    picker({ 'https://acb.com.vn/': picked('https://acb.com.vn/l.png') })
  );
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.byType.organization.hasImage, 1);
});

const args = (apply: boolean, expect?: number) => ({
  apply,
  ...(expect !== undefined ? { expect } : {}),
});

test('#3554 run: dry run writes nothing; apply needs --expect to match and writes a snapshot first', async () => {
  const w = world();
  const { store, live, calls } = fakeStore(Object.values(w));
  const logos = { 'https://acb.com.vn/': picked('https://acb.com.vn/logo.png') };
  const dry = await runLogos(store, args(false), picker(logos));
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 0);
  const n = dry.plan.writes.length;
  assert.ok(n >= 3);

  await assert.rejects(
    runLogos(store, args(true, n + 1), { ...picker(logos), writeSnapshot: async () => 'x' }),
    /does not match the plan/
  );
  assert.equal(calls.length, 0);

  const order: string[] = [];
  const result = await runLogos(store, args(true, n), {
    ...picker(logos),
    writeSnapshot: async snap => {
      order.push(`snapshot ${snap.writes.length}`);
      return '/tmp/snap.json';
    },
  });
  assert.equal(result.written, n);
  assert.equal(order[0], `snapshot ${n}`);
  assert.equal(live.get(w.acb.id)!.thumbnail, 'https://acb.com.vn/logo.png');
  assert.equal(
    (live.get(w.acb.id)!.metadata.image_source as { owner: string }).owner,
    'banks:acb:standard'
  );
});

test('#3554 run: a snapshot that cannot be written stops before the first write', async () => {
  const w = world();
  const { store, calls } = fakeStore(Object.values(w));
  const logos = { 'https://acb.com.vn/': picked('https://acb.com.vn/logo.png') };
  const n = (await runLogos(store, args(false), picker(logos))).plan.writes.length;
  await assert.rejects(
    runLogos(store, args(true, n), {
      ...picker(logos),
      writeSnapshot: async () => {
        throw new Error('disk full');
      },
    }),
    /snapshot could not be written, nothing changed/
  );
  assert.equal(calls.length, 0);
});

test('#3554 run: a row that changed after the plan is skipped and reported, not overwritten', async () => {
  const a = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const { store, live } = fakeStore([a]);
  const logos = { 'https://acb.com.vn/': picked('https://acb.com.vn/logo.png') };
  const racing: LogoStore = {
    ...store,
    async writeLogo(w) {
      live.set(w.masterId, { ...live.get(w.masterId)!, thumbnail: 'https://someone/else.png' });
      return store.writeLogo(w);
    },
  };
  const result = await runLogos(racing, args(true, 1), {
    ...picker(logos),
    writeSnapshot: async () => 's',
  });
  assert.equal(result.written, 0);
  assert.match(result.skipped[0]!, /changed since the plan/);
  assert.equal(live.get(a.id)!.thumbnail, 'https://someone/else.png');
});

test('#3554 revert: puts back only the rows that still hold the logo the job wrote', async () => {
  const a = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const s = master('service', 'acb:savings:1', 'ACB savings', 'ACB');
  const { store, live } = fakeStore([a, s]);
  const logos = { 'https://acb.com.vn/': picked('https://acb.com.vn/logo.png') };
  let snapshot: LogoWrite[] = [];
  await runLogos(store, args(true, 2), {
    ...picker(logos),
    writeSnapshot: async snap => {
      snapshot = [...snap.writes];
      return 's';
    },
  });
  // A photo replaced the service's logo in the meantime.
  live.set(s.id, { ...live.get(s.id)!, thumbnail: 'https://photo/own.jpg' });
  const snap = parseLogoSnapshot(
    JSON.parse(JSON.stringify({ version: 1, createdAt: 'now', writes: snapshot }))
  );
  const dry = await runRevert(store, snap, args(false));
  assert.equal(dry.dryRun, true);
  assert.equal(live.get(a.id)!.thumbnail, 'https://acb.com.vn/logo.png', 'dry run changes nothing');
  await assert.rejects(runRevert(store, snap, args(true, 1)), /does not match the snapshot/);
  const result = await runRevert(store, snap, args(true, 2));
  assert.equal(result.restored, 1);
  assert.match(result.skipped[0]!, /no longer holds the logo/);
  assert.equal(live.get(a.id)!.thumbnail, null);
  assert.deepEqual(live.get(a.id)!.images, []);
  assert.equal(live.get(s.id)!.thumbnail, 'https://photo/own.jpg');
});

test('#3554 args: apply needs expect, expect needs apply, unknown and repeated flags fail', () => {
  assert.deepEqual(parseLogoArgs([]), { apply: false });
  assert.deepEqual(parseLogoArgs(['--apply', '--expect', '387']), { apply: true, expect: 387 });
  assert.deepEqual(parseLogoArgs(['--revert', 'snap.json']), { apply: false, revert: 'snap.json' });
  assert.throws(() => parseLogoArgs(['--apply']), /needs --expect/);
  assert.throws(() => parseLogoArgs(['--expect', '3']), /only goes with --apply/);
  assert.throws(() => parseLogoArgs(['--apply', '--apply', '--expect', '1']), /repeated/);
  assert.throws(() => parseLogoArgs(['--expect=3']), /unknown or malformed/);
  assert.throws(() => parseLogoArgs(['--snapshot-dir', 'x']), /only goes with --apply/);
});

test('#3554 snapshot: a malformed snapshot is refused', () => {
  assert.throws(() => parseLogoSnapshot({ version: 2 }), /version is not 1/);
  assert.throws(() => parseLogoSnapshot({ version: 1, createdAt: 'x', writes: [{}] }), /masterId/);
});

test('#3554 chain site: the host most branches name, not a social page, needs two branches and 60%', () => {
  assert.equal(
    chainSiteFromBranches(
      [
        'https://www.starbucks.vn/stores/1',
        'http://starbucks.vn/',
        'https://facebook.com/starbucksvn',
        'https://www.starbucks.vn',
        null,
      ],
      ['starbucks']
    ),
    'https://starbucks.vn/'
  );
  assert.equal(
    chainSiteFromBranches(['https://a.vn/', 'https://b.vn/', 'https://c.vn/'], ['a']),
    null
  );
  assert.equal(chainSiteFromBranches(['https://a.vn/'], ['a']), null);
  assert.equal(
    chainSiteFromBranches(['https://instagram.com/x', 'https://instagram.com/y'], ['instagram']),
    null
  );
});

test('#3554 plan: a chain with no stored site takes the site its branches name, and its places the logo', async () => {
  const chain = org('chains:starbucks:standard', 'Starbucks', null, {
    metadata: { chain_cluster_key: 'starbucks' },
  });
  const p1 = master('place', 'place:sb-1:standard', 'Starbucks 1', 'Starbucks', {
    website: 'https://www.starbucks.vn/a',
  });
  const p2 = master('place', 'place:sb-2:standard', 'Starbucks 2', 'Starbucks', {
    website: 'https://starbucks.vn/b',
  });
  const { store } = fakeStore([chain, p1, p2]);
  const seen: string[] = [];
  const plan = await planLogos(store, {
    now: () => new Date('2026-12-10T00:00:00Z'),
    pickForSite: async site => {
      seen.push(site);
      return {
        reachable: true,
        result: { logo: picked('https://starbucks.vn/logo.svg'), candidates: 1, rejected: [] },
      };
    },
  });
  assert.deepEqual(seen, ['https://starbucks.vn/']);
  assert.equal(plan.writes.length, 3);
  assert.equal(plan.orgs[0]!.siteSource, 'branch-websites');
  assert.equal(plan.writes[0]!.imageSource.site_source, 'branch-websites');
  assert.match(
    formatLogoPlan(plan),
    /taken from their own branches' websites \(no source_url\): 1/
  );
});

test('#3554 plan: an organization found wrong by the visual QA gets no logo, and nor do its services', async () => {
  const key = 're-pm:masterise-property-management:standard';
  assert.ok(EXCLUDED_ORGS[key]);
  const o = org(key, 'Masterise Property Management', 'https://masterisehomes.com/x');
  const place = master('place', 'place:mpm-1:standard', 'MPM 1', 'Masterise Property Management');
  const { store } = fakeStore([o, place]);
  const plan = await planLogos(
    store,
    picker({ 'https://masterisehomes.com/x': picked('https://masterisehomes.com/logo.webp') })
  );
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.orgs[0]!.outcome, 'excluded');
  assert.match(
    formatLogoPlan(plan),
    /excluded after review: its page offers the logo of its sibling/
  );
});

test('#3554 chain site: the host has to carry the name; a mall, a shortener or a delivery app is no site', () => {
  assert.equal(
    chainSiteFromBranches(['https://vincom.com.vn/', 'vincom.com.vn'], ['highlands']),
    null
  );
  assert.equal(
    chainSiteFromBranches(['https://tinyurl.com/a', 'https://tinyurl.com/b'], ['tinyurl']),
    null
  );
  assert.equal(
    chainSiteFromBranches(['https://shopeefood.vn/a', 'https://shopeefood.vn/b'], ['shopeefood']),
    null
  );
});

test('#3554 matching: only whole leading words match, and a match by leading words is flagged for review', () => {
  const hsbc = org('banks:hsbc-viet-nam:standard', 'HSBC Việt Nam', null);
  const sen = org('chains:hoa-sen:standard', 'Hoa Sen Group', null);
  const index = buildOrgIndex([hsbc, sen]);
  const bankBranch = (brand: string): LogoMasterRow =>
    master('place', `hsbc-viet-nam:bank-branch-${compactName(brand)}:standard`, brand, brand);
  const chainPlace = (brand: string): LogoMasterRow =>
    master('place', `place:${compactName(brand)}:standard`, brand, brand);
  assert.equal(chainMatchOfPlace(bankBranch('HSBC Việt Nam Quận 1'), index)?.how, 'leading-words');
  assert.equal(chainMatchOfPlace(bankBranch('HSBC Việt Nam'), index)?.how, 'exact');
  // "hsbcviet" is not whole words of any name: no match by letters run together.
  assert.equal(chainMatchOfPlace(bankBranch('HSBCViệtnamese Branch'), index), null);
  assert.equal(chainMatchOfPlace(chainPlace('Hoa Senior Care'), index), null);
  const svc = (brand: string): LogoMasterRow => ({
    ...master('service', 'x:y:standard', brand, brand),
    brand,
  });
  assert.equal(
    providerMatchOfService(svc('Hoa'), index),
    null,
    'three letters are too few to match on'
  );
  assert.equal(providerMatchOfService(svc('HSBC'), index)?.how, 'leading-words');
});

test('#3665 pinned logo: an organization with a pin takes the pinned logo, its services and places follow', async () => {
  const hd = org('banks:hdbank:standard', 'HDBank', 'https://hdbank.com.vn');
  const svc = master('service', 'hdbank:vnd-savings:12-thang', 'HDBank 12 tháng', 'HDBank');
  const branch = master('place', 'hdbank:bank-branch-aa11bb22cc33:standard', 'HDBank Q1', 'HDBank');
  const { store } = fakeStore([hd, svc, branch]);
  const pin = PINNED_LOGOS['banks:hdbank:standard']!;
  assert.ok(pin.url.startsWith('https://hdbank.com.vn/'), 'the pin is on the bank own site');
  const asked: string[] = [];
  const base = picker({
    'https://hdbank.com.vn/': picked('https://hdbank.com.vn/asset/images/seoLogo.png', 'og-image'),
  });
  const plan = await planLogos(store, {
    ...base,
    pickPinned: async url => {
      asked.push(url);
      return {
        logo: picked(url, 'pinned'),
        candidates: 1,
        rejected: [],
      };
    },
  });
  assert.deepEqual(
    asked,
    [pin.url],
    'the picker of the site is not asked for a pinned organization'
  );
  assert.equal(plan.writes.length, 3);
  for (const w of plan.writes) {
    assert.equal(w.logoUrl, pin.url);
    assert.equal(w.imageSource.via, 'pinned');
  }
  assert.equal(plan.orgs[0]!.siteSource, 'pinned');
});

test('#3665 pinned logo: a pin that fails judging lists the organization, it does not fall back to the site', async () => {
  const hd = org('banks:hdbank:standard', 'HDBank', 'https://hdbank.com.vn');
  const { store } = fakeStore([hd]);
  const plan = await planLogos(store, {
    ...picker({
      'https://hdbank.com.vn/': picked(
        'https://hdbank.com.vn/asset/images/seoLogo.png',
        'og-image'
      ),
    }),
    pickPinned: async url => ({
      logo: null,
      candidates: 1,
      rejected: [{ url, source: 'pinned', reason: 'fetch-failed' }],
    }),
  });
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.orgs[0]!.outcome, 'no-usable-logo');
});

test('#3665 pinned logo: an organization that already has a picture keeps it, and no pin is used without the dep', async () => {
  const hdWith = org('banks:hdbank:standard', 'HDBank', 'https://hdbank.com.vn', {
    images: ['https://img/own.png'],
    thumbnail: 'https://img/own.png',
  });
  let asked = 0;
  const withPic = await planLogos(fakeStore([hdWith]).store, {
    ...picker({}),
    pickPinned: async url => {
      asked += 1;
      return { logo: picked(url, 'pinned'), candidates: 1, rejected: [] };
    },
  });
  assert.equal(asked, 0);
  assert.equal(withPic.writes.length, 0);
  const hd = org('banks:hdbank:standard', 'HDBank', 'https://hdbank.com.vn');
  const noDep = await planLogos(
    fakeStore([hd]).store,
    picker({ 'https://hdbank.com.vn/': picked('https://hdbank.com.vn/logo.png', 'page-logo') })
  );
  assert.equal(noDep.writes[0]?.logoUrl, 'https://hdbank.com.vn/logo.png');
});

test('#3665 pinned logo: no key is both pinned and excluded, and --only plans a pinned organization', async () => {
  for (const key of Object.keys(PINNED_LOGOS)) {
    assert.equal(EXCLUDED_ORGS[key], undefined, `${key} is pinned and excluded`);
  }
  const hd = org('banks:hdbank:standard', 'HDBank', 'https://hdbank.com.vn');
  const other = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const { store } = fakeStore([hd, other]);
  const asked: string[] = [];
  const plan = await planLogos(
    store,
    {
      ...picker({}),
      pickPinned: async url => {
        asked.push(url);
        return { logo: picked(url, 'pinned'), candidates: 1, rejected: [] };
      },
    },
    ['banks:hdbank:standard']
  );
  assert.equal(asked.length, 1);
  assert.deepEqual(
    plan.writes.map(w => w.modelKey),
    ['banks:hdbank:standard']
  );
});

test('#3669 pinned logos: every pin is an https url on its own, for an organization key, with a note', () => {
  const urls = new Set<string>();
  for (const [key, pin] of Object.entries(PINNED_LOGOS)) {
    assert.match(key, /^[a-z0-9-]+:[a-z0-9-]+:standard$/, `${key} is not an organization key`);
    const u = new URL(pin.url);
    assert.equal(u.protocol, 'https:', `${key} pin is not https`);
    assert.ok(!u.username && !u.password, `${key} pin carries credentials`);
    assert.ok(pin.note.trim().length > 10, `${key} pin has no note`);
    assert.equal(urls.has(pin.url), false, `${key} shares its pin url with another organization`);
    urls.add(pin.url);
    assert.equal(EXCLUDED_ORGS[key], undefined, `${key} is pinned and excluded`);
  }
  assert.ok(Object.keys(PINNED_LOGOS).length >= 18);
});

test('#3554 domain guard: Hoa Binh primary school never inherits construction contractor logo', async () => {
  const hoaBinhCon = org(
    're-con:xay-dung-hoa-binh:standard',
    'Xây dựng Hòa Bình',
    'https://hbcg.vn',
    {
      brand: 'Hòa Bình',
    }
  );
  const school = master(
    'place',
    'place:truong-tieu-hoc-hoa-binh-hcm-q1-12c4646664f0:standard',
    'Trường Tiểu Học Hòa Bình',
    'Independent',
    {
      branch_group_key: 'hoa-binh',
      website: 'https://tieuhochoabinh.edu.vn/',
    }
  );
  const clinic = master(
    'place',
    'place:phong-kham-da-khoa-hoa-binh-hcm-binh-thanh-5c0d94f3c00d:standard',
    'Phòng Khám Đa Khoa Hoà Bình',
    'Hòa Bình',
    {
      branch_group_key: 'hoa-binh',
    }
  );
  const index = buildOrgIndex([hoaBinhCon]);
  assert.equal(isPlaceOrgCompatible(school, hoaBinhCon), false);
  assert.equal(chainMatchOfPlace(school, index), null);
  assert.equal(chainMatchOfPlace(clinic, index), null);

  const { store } = fakeStore([hoaBinhCon, school, clinic]);
  const plan = await planLogos(
    store,
    picker({ 'https://hbcg.vn/': picked('https://hbcg.vn/logo.png') })
  );
  assert.deepEqual(
    plan.writes.map(w => w.modelKey),
    ['re-con:xay-dung-hoa-binh:standard'],
    'only the contractor itself gets its logo; unrelated places are never touched'
  );
  assert.equal(plan.placesByOrg.size, 0);
});

test('#3554 domain guard: general place:* never matches re-dev:*, re-pm:*, re-con:*, banks:*, hosting or telecom', () => {
  const reDev = org('re-dev:masterise-homes:standard', 'Masterise Homes', null);
  const rePm = org('re-pm:visaho:standard', 'VISAHO', null);
  const reCon = org('re-con:coteccons:standard', 'Coteccons', null);
  const bank = org('banks:vietcombank:standard', 'Vietcombank', null);
  const hosting = org('hosting-providers:vinahost:standard', 'VinaHost', null);
  const telecom = org('telecom-providers:vnpt:standard', 'VNPT', null);
  const unknown = org('manufacturers:acme:standard', 'Acme Corp', null);
  const index = buildOrgIndex([reDev, rePm, reCon, bank, hosting, telecom, unknown]);

  const samples: LogoMasterRow[] = [
    master('place', 'place:masterise-cafe:standard', 'Masterise Cafe', 'Masterise Homes', {
      branch_group_key: 'masterise-homes',
    }),
    master('place', 'place:visaho-bistro:standard', 'VISAHO Bistro', 'VISAHO', {
      branch_group_key: 'visaho',
    }),
    master('place', 'place:coteccons-canteen:standard', 'Coteccons Canteen', 'Coteccons', {
      branch_group_key: 'coteccons',
    }),
    master('place', 'place:vietcombank-cafe:standard', 'Vietcombank Cafe', 'Vietcombank', {
      branch_group_key: 'vietcombank',
    }),
    master('place', 'place:bank-branch-cafe:standard', 'Bank Branch Cafe', 'Vietcombank', {
      branch_group_key: 'vietcombank',
    }),
    master('place', 'place:vinahost-lounge:standard', 'VinaHost Lounge', 'VinaHost', {
      branch_group_key: 'vinahost',
    }),
    master('place', 'place:vnpt-hotel:standard', 'VNPT Hotel', 'VNPT', {
      branch_group_key: 'vnpt',
    }),
    master('place', 'place:acme-shop:standard', 'Acme Shop', 'Acme Corp', {
      branch_group_key: 'acme',
    }),
  ];

  for (const p of samples) {
    assert.equal(chainMatchOfPlace(p, index), null, `${p.model_key} must not match any org`);
  }
});

test('#3554 domain guard: re-prj:* matches re-dev:* only, ignores re-pm:* collision, rejects re-con:* and chains:*', () => {
  const masteriseDev = org('re-dev:masterise-homes:standard', 'Masterise Homes', null);
  const vinhomesDev = org('re-dev:vinhomes:standard', 'Vinhomes', null);
  const vinhomesPm = org(
    're-pm:vinhomes-property-management:standard',
    'Vinhomes Property Management',
    null,
    {
      brand: 'Vinhomes',
    }
  );
  const cotecconsCon = org('re-con:coteccons:standard', 'Coteccons', null);
  const starbucksChain = org('chains:starbucks:standard', 'Starbucks', null, {
    metadata: { chain_cluster_key: 'starbucks' },
  });
  const bank = org('banks:acb:standard', 'ACB', null);
  const index = buildOrgIndex([
    masteriseDev,
    vinhomesDev,
    vinhomesPm,
    cotecconsCon,
    starbucksChain,
    bank,
  ]);

  const masteriPrj = master(
    'place',
    're-prj:masteri-an-phu:3pn',
    'Masteri An Phú 3PN',
    'Masterise Homes'
  );
  assert.equal(
    chainMatchOfPlace(masteriPrj, index)?.org.model_key,
    're-dev:masterise-homes:standard'
  );

  // Vinhomes developer and Vinhomes PM share brand "Vinhomes": domain guard resolves re-prj:* to re-dev:* cleanly.
  const vinhomesPrj = master(
    'place',
    're-prj:vinhomes-grand-park:2pn',
    'Vinhomes Grand Park 2PN',
    'Vinhomes'
  );
  assert.equal(chainMatchOfPlace(vinhomesPrj, index)?.org.model_key, 're-dev:vinhomes:standard');

  // re-prj:* never matches re-con:*, chains:*, or banks:*.
  const conPrj = master('place', 're-prj:tower-a:2pn', 'Tower A', 'Coteccons', {
    branch_group_key: 'coteccons',
  });
  const chainPrj = master('place', 're-prj:starbucks-tower:2pn', 'Starbucks Tower', 'Starbucks', {
    branch_group_key: 'starbucks',
  });
  const bankPrj = master('place', 're-prj:bank-branch-tower:2pn', 'ACB Tower', 'ACB', {
    branch_group_key: 'acb',
  });
  assert.equal(chainMatchOfPlace(conPrj, index), null);
  assert.equal(chainMatchOfPlace(chainPrj, index), null);
  assert.equal(chainMatchOfPlace(bankPrj, index), null);
});

test('#3554 domain guard: <bank>:bank-branch-* matches banks:* only; chain places match chains:* only', () => {
  const vcb = org('banks:vietcombank:standard', 'Vietcombank', null);
  const peace = org('chains:peace-dentistry:standard', 'Nha khoa Peace Dentistry', null, {
    metadata: { chain_cluster_key: 'peace-dentistry' },
  });
  const cong = org('chains:cong-ca-phe:standard', 'Cộng Cà Phê', null, {
    metadata: { chain_cluster_key: 'cong-ca-phe' },
  });
  const reDev = org('re-dev:novaland:standard', 'Novaland', null);
  const index = buildOrgIndex([vcb, peace, cong, reDev]);

  const vcbBranch = master(
    'place',
    'vietcombank:bank-branch-0755817d8f67:standard',
    'Vietcombank Q1',
    'Vietcombank',
    { branch_group_key: 'vietcombank' }
  );
  assert.equal(chainMatchOfPlace(vcbBranch, index)?.org.model_key, 'banks:vietcombank:standard');

  // A bank branch key never matches a chain org even if brand/group collides.
  const fakeChainBranch = master(
    'place',
    'peace-dentistry:bank-branch-123456:standard',
    'Peace Branch',
    'Nha khoa Peace Dentistry',
    { branch_group_key: 'peace-dentistry' }
  );
  assert.equal(chainMatchOfPlace(fakeChainBranch, index), null);

  // Chain places under both place:* and <chain>:* prefixes match chains:*.
  const peacePlace = master(
    'place',
    'place:nha-khoa-peace-dentistry:hcm-q3-9d81167737a9',
    'Nha khoa Peace Dentistry Q3',
    'Independent',
    { branch_group_key: 'peace-dentistry' }
  );
  const congPlace = master(
    'place',
    'cong-caphe:cong-caphe-tran-huy-lieu:standard',
    'Cộng Cà Phê Trần Huy Liệu',
    'Cộng Cà Phê'
  );
  assert.equal(
    chainMatchOfPlace(peacePlace, index)?.org.model_key,
    'chains:peace-dentistry:standard'
  );
  assert.equal(chainMatchOfPlace(congPlace, index)?.org.model_key, 'chains:cong-ca-phe:standard');

  // A <slug>:* place does not match re-dev:*.
  const novalandCafe = master(
    'place',
    'novaland:novaland-cafe:standard',
    'Novaland Cafe',
    'Novaland',
    {
      branch_group_key: 'novaland',
    }
  );
  assert.equal(chainMatchOfPlace(novalandCafe, index), null);
});

test('#3554 domain guard: ambiguity within a compatible domain and malformed keys fail closed', () => {
  const c1 = org('chains:alpha-coffee:standard', 'Alpha Coffee', null, { brand: 'Alpha' });
  const c2 = org('chains:alpha-tea:standard', 'Alpha Tea', null, { brand: 'Alpha' });
  const c3 = org('chains:alpha-roast-one:standard', 'Alpha Roast One', null, {
    brand: 'Alpha Roast',
  });
  const c4 = org('chains:alpha-roast-two:standard', 'Alpha Roast Two', null, {
    brand: 'Alpha Roast',
  });
  const c5 = org('chains:beta-bakery:standard', 'Beta Bakery', null);
  const index = buildOrgIndex([c1, c2, c3, c4, c5]);

  // Ambiguous exact brand fails closed.
  const exactTie = master('place', 'place:alpha-1:standard', 'Alpha Q1', 'Alpha');
  assert.equal(chainMatchOfPlace(exactTie, index), null);

  // Ambiguous leading-words prefix ("Alpha Roast") fails closed instead of falling back to shorter prefix.
  const leadTie = master(
    'place',
    'place:alpha-roast-q1:standard',
    'Alpha Roast Q1',
    'Alpha Roast Q1'
  );
  assert.equal(chainMatchOfPlace(leadTie, index), null);

  // Malformed place key without a colon prefix fails closed.
  const malformedPlace = master('place', 'beta-bakery-no-colon', 'Beta Bakery', 'Beta Bakery');
  assert.equal(isPlaceOrgCompatible(malformedPlace, c5), false);
  assert.equal(chainMatchOfPlace(malformedPlace, index), null);
});

test('#3554 domain guard: providerMatchOfService rejects real estate and unknown org domains, keeps valid providers', () => {
  const bank = org('banks:acb:standard', 'ACB', null);
  const telecomVnpt = org('telecom-providers:vnpt:standard', 'VNPT (VinaPhone)', null);
  const hostingVina = org('hosting-providers:vinahost:standard', 'VinaHost', null);
  const chain = org('chains:starbucks:standard', 'Starbucks', null);
  const telecomViettel = org('telecom-providers:viettel-telecom:standard', 'Viettel Telecom', null);
  const hostingViettel = org('hosting-providers:viettel-idc:standard', 'Viettel IDC', null);
  const reCon = org('re-con:xay-dung-hoa-binh:standard', 'Xây dựng Hòa Bình', null, {
    brand: 'Hòa Bình',
  });
  const reDev = org('re-dev:vinhomes:standard', 'Vinhomes', null);
  const rePm = org('re-pm:visaho:standard', 'VISAHO', null);
  const unknown = org('manufacturers:acme:standard', 'Acme', null);
  const index = buildOrgIndex([
    bank,
    telecomVnpt,
    hostingVina,
    chain,
    telecomViettel,
    hostingViettel,
    reCon,
    reDev,
    rePm,
    unknown,
  ]);

  // Valid service providers match cleanly.
  assert.equal(
    providerMatchOfService(master('service', 'acb:vnd-savings:1-thang', 'ACB 1m', 'ACB'), index)
      ?.org.model_key,
    'banks:acb:standard'
  );
  assert.equal(
    providerMatchOfService(master('service', 'vnpt:internet:home-1', 'VNPT Home 1', 'VNPT'), index)
      ?.org.model_key,
    'telecom-providers:vnpt:standard'
  );
  assert.equal(
    providerMatchOfService(
      master('service', 'vinahost:vps-hosting:cheap-ssd1', 'VinaHost SSD1', 'VinaHost'),
      index
    )?.org.model_key,
    'hosting-providers:vinahost:standard'
  );
  assert.equal(
    providerMatchOfService(
      master('service', 'starbucks:membership:gold', 'Starbucks Gold', 'Starbucks'),
      index
    )?.org.model_key,
    'chains:starbucks:standard'
  );

  // Real estate and unknown organization domains never match a service.
  for (const svc of [
    master('service', 'hoa-binh:vnd-savings:1-thang', 'Hoa Binh Savings', 'Hòa Bình'),
    master('service', 'vinhomes:internet:home-1', 'Vinhomes Net', 'Vinhomes'),
    master('service', 'visaho:vps-hosting:basic', 'VISAHO VPS', 'VISAHO'),
    master('service', 'acme:vps-hosting:basic', 'Acme VPS', 'Acme'),
  ]) {
    assert.equal(
      providerMatchOfService(svc, index),
      null,
      `${svc.model_key} must not match real estate or unknown org`
    );
  }

  // Ambiguous compatible service providers (Viettel Telecom vs Viettel IDC) fail closed.
  const viettelAmbiguous = master('service', 'viettel:plan:basic', 'Viettel Basic', 'Viettel');
  assert.equal(providerMatchOfService(viettelAmbiguous, index), null);

  // Malformed service key without colon prefix fails closed.
  const malformedSvc = master('service', 'vinahost-no-colon', 'VinaHost VPS', 'VinaHost');
  assert.equal(isServiceOrgCompatible(malformedSvc, hostingVina), false);
  assert.equal(providerMatchOfService(malformedSvc, index), null);
});

test('#4481 fail-closed: chainMatchOfPlace returns null on ambiguous branch_group_key instead of falling through to brand', () => {
  const alphaCoffee = org('chains:alpha-coffee:standard', 'Alpha Coffee', null, {
    metadata: { chain_cluster_key: 'alpha-group' },
  });
  const alphaTea = org('chains:alpha-tea:standard', 'Alpha Tea', null, {
    metadata: { chain_cluster_key: 'alpha-group' },
  });
  const betaBakery = org('chains:beta-bakery:standard', 'Beta Bakery', null);
  const index = buildOrgIndex([alphaCoffee, alphaTea, betaBakery]);

  // Sanity check: the brand uniquely matches Beta Bakery when no ambiguous stored key is present.
  const brandOnlyPlace = master('place', 'place:beta-q1:standard', 'Beta Bakery Q1', 'Beta Bakery');
  assert.equal(
    chainMatchOfPlace(brandOnlyPlace, index)?.org.model_key,
    'chains:beta-bakery:standard'
  );

  // With an ambiguous branch_group_key within the same allowed domain, fail closed instead of falling through.
  const ambiguousKeyPlace = master(
    'place',
    'place:alpha-q1:standard',
    'Alpha Group Q1',
    'Beta Bakery',
    { branch_group_key: 'alpha-group' }
  );
  assert.equal(chainMatchOfPlace(ambiguousKeyPlace, index), null);
});

test('#4481 fail-closed: providerMatchOfService returns null on ambiguous provider key instead of falling through to brand', () => {
  const alphaCloud = org('hosting-providers:alpha-cloud:standard', 'Alpha Cloud', null, {
    brand: 'Alpha',
  });
  const alphaServer = org('hosting-providers:alpha-server:standard', 'Alpha Server', null, {
    brand: 'Alpha',
  });
  const betaHost = org('hosting-providers:beta-host:standard', 'BetaHost', null);
  const index = buildOrgIndex([alphaCloud, alphaServer, betaHost]);

  // Sanity check: the brand uniquely matches BetaHost when the provider prefix does not collide.
  const brandFallbackSvc = master(
    'service',
    'unknown-provider:vps-hosting:basic',
    'BetaHost Basic VPS',
    'BetaHost'
  );
  assert.equal(
    providerMatchOfService(brandFallbackSvc, index)?.org.model_key,
    'hosting-providers:beta-host:standard'
  );

  // With an ambiguous provider key within the same allowed domain, fail closed instead of falling through.
  const ambiguousProviderSvc = master(
    'service',
    'alpha:vps-hosting:basic',
    'Alpha Basic VPS',
    'BetaHost'
  );
  assert.equal(providerMatchOfService(ambiguousProviderSvc, index), null);
});
