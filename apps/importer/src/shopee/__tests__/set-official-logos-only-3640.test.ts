/**
 * DOS/Rate#3640: the logo job takes `--only <model_key,...>` (a pinned plan), and its revert is
 * hardened: https-only previous pictures, an Item only while it belongs to the master, and only a
 * master whose `metadata.image_source` records the logo write.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { LogoPickResult, PickedLogo } from '../logo-picker.js';
import {
  createSupabaseLogoStore,
  logoPinHint,
  parseLogoArgs,
  parseLogoSnapshot,
  planLogos,
  runLogos,
  type LogoEntity,
  type LogoItemRow,
  type LogoMasterRow,
  type LogoStore,
  type LogoWrite,
} from '../jobs/set-official-logos.js';
import type { RateSupabaseClient } from '../types.js';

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
const org = (key: string, name: string, site: string) =>
  master('organization', key, name, name, { metadata: { source_url: site } });

const picked = (url: string): PickedLogo => ({
  url,
  source: 'jsonld',
  format: 'png',
  width: 300,
  height: 300,
  sameSite: true,
});

function picker(logos: Record<string, PickedLogo>) {
  const fetched: string[] = [];
  return {
    fetched,
    deps: {
      pickForSite: async (
        site: string
      ): Promise<{ result: LogoPickResult; reachable: boolean }> => {
        fetched.push(site);
        return {
          reachable: true,
          result: { logo: logos[site] ?? null, candidates: 1, rejected: [] },
        };
      },
      now: () => new Date('2026-12-10T00:00:00Z'),
    },
  };
}

function fakeStore(rows: LogoMasterRow[]) {
  const live = new Map(rows.map(r => [r.id, { ...r }]));
  const writes: string[] = [];
  const store: LogoStore = {
    async listMasters() {
      return [...live.values()];
    },
    async listItems(ids) {
      return new Map<string, LogoItemRow>(
        ids.map(id => [id, { id, images: [], thumbnail: null }] as const)
      );
    },
    async writeLogo(w) {
      writes.push(w.modelKey);
      return { master: 1, item: 1 };
    },
    async restoreLogo() {
      return { master: 0, item: 0 };
    },
  };
  return { store, writes };
}

function world() {
  const acb = org('banks:acb:standard', 'ACB', 'https://acb.com.vn');
  const vcb = org('banks:vietcombank:standard', 'Vietcombank', 'https://www.vietcombank.com.vn');
  const svcAcb = master('service', 'acb:the-tin-dung-express:unknown', 'ACB Express', 'ACB');
  const svcVcb = master('service', 'vietcombank:vnd-savings:1-thang', 'VCB Savings', 'Vietcombank');
  const placeAcb = master('place', 'acb:bank-branch-q1:standard', 'ACB Quận 1', 'ACB', {
    branch_group_key: 'acb',
  });
  return { acb, vcb, svcAcb, svcVcb, placeAcb };
}

const logos = {
  'https://acb.com.vn/': picked('https://acb.com.vn/logo.png'),
  'https://www.vietcombank.com.vn/': picked('https://www.vietcombank.com.vn/logo.png'),
};

test('#3640 args: --only is parsed like repair-dead-images, and a revert takes none', () => {
  assert.deepEqual(parseLogoArgs(['--only', 'a:one, b:two,a:one']), {
    apply: false,
    only: ['a:one', 'b:two'],
  });
  assert.deepEqual(parseLogoArgs(['--apply', '--expect', '2', '--only', 'a:one,b:two']), {
    apply: true,
    expect: 2,
    only: ['a:one', 'b:two'],
  });
  for (const bad of [
    ['--only'],
    ['--only', 'a,,b'],
    ['--only', 'a b'],
    ['--only', 'a', '--only', 'b'],
    ['--only', '--apply'],
  ]) {
    assert.throws(() => parseLogoArgs(bad), /--only|repeated|needs a value/, bad.join(' '));
  }
  assert.throws(() => parseLogoArgs(['--only', 'a,,b']), /comma-separated list of model_keys/);
  assert.throws(() => parseLogoArgs(['--revert', 's.json', '--only', 'a']), /takes no --only/);
  // A pinned plan of hundreds of keys is longer than an ordinary argument.
  const many = Array.from({ length: 400 }, (_, i) => `place:some-chain-branch-${i}:standard`);
  assert.equal(parseLogoArgs(['--only', many.join(',')]).only?.length, 400);
});

test('#3640 plan: --only plans just the named masters and fetches only the sites it needs', async () => {
  const w = world();
  const { store } = fakeStore(Object.values(w));
  const all = picker(logos);
  const full = await planLogos(store, all.deps);
  assert.equal(full.writes.length, 5);
  assert.equal(all.fetched.length, 2);

  const pinned = picker(logos);
  const plan = await planLogos(store, pinned.deps, [w.svcAcb.model_key, w.placeAcb.model_key]);
  assert.deepEqual(
    plan.writes.map(x => x.modelKey).sort(),
    [w.placeAcb.model_key, w.svcAcb.model_key].sort()
  );
  assert.deepEqual(pinned.fetched, ['https://acb.com.vn/'], 'the unrelated site is not fetched');
  assert.deepEqual(
    plan.orgs.map(o => o.modelKey),
    [w.acb.model_key]
  );
  assert.equal(plan.byType.organization.planned, 0, 'a master outside the list is not counted');
  assert.equal(plan.byType.service.planned, 1);
  assert.equal(plan.byType.place.planned, 1);
  assert.equal(logoPinHint(plan), `--only ${plan.writes.map(x => x.modelKey).join(',')}`);
  assert.equal(logoPinHint({ ...plan, writes: [] }), null, 'an empty plan has nothing to pin');
});

test('#3640 plan: an unknown --only key fails and nothing is planned', async () => {
  const w = world();
  const { store } = fakeStore(Object.values(w));
  await assert.rejects(
    planLogos(store, picker(logos).deps, [w.acb.model_key, 'acb:no-such-thing:unknown']),
    /--only names no published organization, service or place: acb:no-such-thing:unknown/
  );
});

test('#3640 run: an apply with a pinned list writes only those masters and --expect counts them', async () => {
  const w = world();
  const { store, writes } = fakeStore(Object.values(w));
  const only = [w.svcVcb.model_key, w.vcb.model_key];
  await assert.rejects(
    runLogos(store, { apply: true, expect: 5, only }, { ...picker(logos).deps }),
    /--expect 5 does not match the plan \(2 master/
  );
  assert.deepEqual(writes, []);
  const result = await runLogos(
    store,
    { apply: true, expect: 2, only },
    { ...picker(logos).deps, writeSnapshot: async () => 'snap.json' }
  );
  assert.equal(result.written, 2);
  assert.deepEqual(writes.sort(), [w.svcVcb.model_key, w.vcb.model_key].sort());
});

/* ------------------------------------------------------------------------------------------ */
/* Revert hardening                                                                           */
/* ------------------------------------------------------------------------------------------ */

const LOGO = 'https://acb.com.vn/logo.png';

function snapshotWith(patch: (w: Record<string, unknown>) => void) {
  const write: Record<string, unknown> = {
    masterId: 'm-1',
    itemId: 'i-1',
    entityType: 'service',
    modelKey: 'acb:express:unknown',
    name: 'ACB Express',
    ownerKey: 'banks:acb:standard',
    logoUrl: LOGO,
    imageSource: { kind: 'official_logo', url: LOGO },
    previous: {
      master: { images: [], thumbnail: null, metadata: {}, updated_at: '2026-12-01T00:00:00Z' },
      item: { images: [], thumbnail: null },
    },
  };
  patch(write);
  return { version: 1, createdAt: 'now', writes: [write] };
}
const previousOf = (w: Record<string, unknown>) =>
  w.previous as { master: Record<string, unknown>; item: Record<string, unknown> };

test('#3640 snapshot: previous pictures must be https URLs (or blank)', () => {
  // A snapshot of a row with no picture, or with a blank entry, still reads.
  assert.equal(parseLogoSnapshot(snapshotWith(() => {})).writes.length, 1);
  assert.equal(
    parseLogoSnapshot(
      snapshotWith(w => {
        previousOf(w).master.images = ['', '  ', 'https://img.example/a.jpg'];
        previousOf(w).master.thumbnail = 'https://img.example/a.jpg';
        previousOf(w).item.images = ['https://img.example/b.jpg'];
      })
    ).writes.length,
    1
  );
  for (const bad of [
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'http://img.example/a.jpg',
    'file:///etc/passwd',
    '//img.example/a.jpg',
    'https://img.example/a b.jpg',
  ]) {
    assert.throws(
      () =>
        parseLogoSnapshot(
          snapshotWith(w => {
            previousOf(w).master.images = [bad];
          })
        ),
      /previous images must be https URLs/,
      `master image ${bad}`
    );
    assert.throws(
      () =>
        parseLogoSnapshot(
          snapshotWith(w => {
            previousOf(w).item.images = [bad];
          })
        ),
      /previous item pictures must be https URLs/,
      `item image ${bad}`
    );
  }
  // The metadata a revert writes back: its image_source url, if any, must be https too.
  for (const bad of [
    { kind: 'official_logo', url: 'javascript:alert(1)' },
    { kind: 'official_logo', url: 'http://x.example/a.png' },
    { kind: 'official_logo', url: 42 },
    'javascript:alert(1)',
    ['https://x.example/a.png'],
  ]) {
    assert.throws(
      () =>
        parseLogoSnapshot(
          snapshotWith(w => {
            previousOf(w).master.metadata = { image_source: bad };
          })
        ),
      /previous metadata\.image_source url must be https/,
      JSON.stringify(bad)
    );
  }
  for (const ok of [{ kind: 'photo', url: 'https://x.example/a.jpg' }, { kind: 'manual' }, null]) {
    assert.equal(
      parseLogoSnapshot(
        snapshotWith(w => {
          previousOf(w).master.metadata = { note: 'x', image_source: ok };
        })
      ).writes.length,
      1
    );
  }
  assert.throws(
    () =>
      parseLogoSnapshot(
        snapshotWith(w => {
          previousOf(w).master.thumbnail = 'javascript:alert(1)';
        })
      ),
    /previous thumbnail must be an https URL/
  );
  assert.throws(
    () =>
      parseLogoSnapshot(
        snapshotWith(w => {
          previousOf(w).item.thumbnail = 'data:text/html,x';
        })
      ),
    /previous item pictures must be https URLs/
  );
});

type Row = Record<string, unknown>;

/** A tiny in-memory Supabase: `select` + `eq` + `maybeSingle`, and `update` + `eq` + `select`. */
function fakeSupabase(
  tables: Record<string, Row[]>,
  beforeUpdate?: (tables: Record<string, Row[]>) => void
) {
  const updates: Array<{ table: string; filters: Array<[string, unknown]>; payload: Row }> = [];
  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      let payload: Row | undefined;
      const matched = () =>
        (tables[table] ?? []).filter(r => filters.every(([c, v]) => r[c] === v));
      const builder = {
        select() {
          if (payload === undefined) return builder;
          beforeUpdate?.(tables);
          beforeUpdate = undefined;
          const rows = matched();
          for (const r of rows) Object.assign(r, payload);
          updates.push({ table, filters: [...filters], payload });
          return Promise.resolve({ data: rows.map(r => ({ id: r.id })), error: null });
        },
        update(p: Row) {
          payload = p;
          return builder;
        },
        eq(c: string, v: unknown) {
          filters.push([c, v]);
          return builder;
        },
        maybeSingle() {
          return Promise.resolve({ data: matched()[0] ?? null, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, updates };
}

const logoWrite = (): LogoWrite => ({
  masterId: 'm-1',
  itemId: 'i-1',
  entityType: 'service',
  modelKey: 'acb:express:unknown',
  name: 'ACB Express',
  ownerKey: 'banks:acb:standard',
  logoUrl: LOGO,
  imageSource: { kind: 'official_logo', url: LOGO },
  previous: {
    master: {
      images: [],
      thumbnail: null,
      metadata: { note: 'kept' },
      updated_at: '2026-12-01T00:00:00Z',
    },
    item: { images: [], thumbnail: null },
  },
});

const logoRow = (extra: Row = {}): Row => ({
  id: 'm-1',
  item_id: 'i-1',
  images: [LOGO],
  thumbnail: LOGO,
  updated_at: '2026-12-02T00:00:00Z',
  metadata: { note: 'later', image_source: { kind: 'official_logo', url: LOGO, owner: 'x' } },
  ...extra,
});

test('#3640 restore: a master that records the logo write is put back, with its own Item', async () => {
  const tables = {
    master_products: [logoRow()],
    items: [{ id: 'i-1', images: [LOGO], thumbnail: LOGO }],
  };
  const { client } = fakeSupabase(tables);
  const result = await createSupabaseLogoStore(client).restoreLogo(logoWrite());
  assert.deepEqual(result, { master: 1, item: 1 });
  assert.equal(tables.master_products[0]!.thumbnail, null);
  assert.equal(
    (tables.master_products[0]!.metadata as Row).image_source,
    undefined,
    'the logo record goes with it'
  );
  assert.equal((tables.master_products[0]!.metadata as Row).note, 'later', 'a later change stays');
  assert.equal(tables.items[0]!.thumbnail, null);
});

test('#3640 restore: a thumbnail that merely equals the URL, with no logo record, is left alone', async () => {
  for (const metadata of [
    {},
    { image_source: { kind: 'manual', url: LOGO } },
    { image_source: { kind: 'official_logo', url: 'https://other.example/logo.png' } },
    { image_source: 'official_logo' },
  ]) {
    const tables = {
      master_products: [logoRow({ metadata })],
      items: [{ id: 'i-1', images: [LOGO], thumbnail: LOGO }],
    };
    const { client, updates } = fakeSupabase(tables);
    const result = await createSupabaseLogoStore(client).restoreLogo(logoWrite());
    assert.deepEqual(result, { master: 0, item: 0 }, JSON.stringify(metadata));
    assert.deepEqual(updates, [], 'nothing is written');
    assert.equal(tables.master_products[0]!.thumbnail, LOGO);
    assert.equal(tables.items[0]!.thumbnail, LOGO);
  }
});

test('#3640 restore: an Item that does not belong to the master is never touched', async () => {
  // The snapshot names i-1, but the master now points at another Item: i-1 is someone else's.
  const tables = {
    master_products: [logoRow({ item_id: 'i-other' })],
    items: [
      { id: 'i-1', images: [LOGO], thumbnail: LOGO },
      { id: 'i-other', images: [LOGO], thumbnail: LOGO },
    ],
  };
  const { client, updates } = fakeSupabase(tables);
  const result = await createSupabaseLogoStore(client).restoreLogo(logoWrite());
  assert.deepEqual(result, { master: 1, item: 0 }, 'the master is put back, the Item is not');
  assert.deepEqual(
    updates.map(u => u.table),
    ['master_products']
  );
  assert.equal(tables.items[0]!.thumbnail, LOGO);
  assert.equal(tables.items[1]!.thumbnail, LOGO);

  // A master with no Item at all never reaches an Item either.
  const noItem = {
    master_products: [logoRow({ item_id: null })],
    items: [{ id: 'i-1', images: [LOGO], thumbnail: LOGO }],
  };
  const second = fakeSupabase(noItem);
  const none = await createSupabaseLogoStore(second.client).restoreLogo(logoWrite());
  assert.deepEqual(none, { master: 1, item: 0 });
  assert.equal(noItem.items[0]!.thumbnail, LOGO);
});

test('#3640 restore: a master re-linked to another Item between the read and the write is not reverted', async () => {
  const tables = {
    master_products: [logoRow()],
    items: [{ id: 'i-1', images: [LOGO], thumbnail: LOGO }],
  };
  const { client, updates } = fakeSupabase(tables, ({ master_products }) => {
    // Runs just before the master update: another process re-links the master.
    master_products[0]!.item_id = 'i-other';
  });
  const result = await createSupabaseLogoStore(client).restoreLogo(logoWrite());
  assert.deepEqual(result, { master: 0, item: 0 });
  assert.ok(
    updates[0]!.filters.some(([c, v]) => c === 'item_id' && v === 'i-1'),
    'the master update is guarded on the Item the read saw'
  );
  assert.equal(tables.master_products[0]!.thumbnail, LOGO, 'the master is left as it was');
  assert.equal(tables.items[0]!.thumbnail, LOGO);
});
