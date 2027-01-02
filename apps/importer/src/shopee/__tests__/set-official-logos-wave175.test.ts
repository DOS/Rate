/**
 * DOS/Rate#5730: the logo job never finds an `Object.prototype` member in its tables, its files stay
 * where the path says, and a doctored snapshot is refused before anything is written.
 */
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  createLogoSnapshotWriter,
  formatLogoPlan,
  mapLimit,
  parseLogoArgs,
  parseLogoSnapshot,
  planLogos,
  readLogoSnapshot,
  runRevert,
  setOfficialLogos,
  writeLogoReport,
  type LogoEntity,
  type LogoMasterRow,
  type LogoSnapshot,
  type LogoStore,
} from '../jobs/set-official-logos.js';

const PROTOTYPE_KEYS = ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__'];
const LOGO = 'https://acb.com.vn/logo.png';

function master(
  entity: LogoEntity,
  model_key: string,
  extra: Partial<LogoMasterRow> = {}
): LogoMasterRow {
  return {
    id: `id-${model_key}`,
    model_key,
    name: 'ACB',
    brand: 'ACB',
    entity_type: entity,
    item_id: null,
    images: [],
    thumbnail: null,
    metadata: { source_url: 'https://acb.com.vn' },
    updated_at: '2026-12-01T00:00:00Z',
    branch_group_key: null,
    website: null,
    ...extra,
  };
}

function storeOf(rows: LogoMasterRow[], extra: Partial<LogoStore> = {}): LogoStore {
  return {
    listMasters: async () => rows,
    listItems: async () => new Map(),
    writeLogo: async () => ({ master: 1, item: 0 }),
    restoreLogo: async () => ({ master: 1, item: 0 }),
    ...extra,
  };
}

function planDeps() {
  const pinned: string[] = [];
  return {
    pinned,
    deps: {
      pickForSite: async () => ({
        reachable: true,
        result: {
          logo: {
            url: LOGO,
            source: 'jsonld' as const,
            format: 'png' as const,
            width: 300,
            height: 300,
            sameSite: true,
          },
          candidates: 1,
          rejected: [],
        },
      }),
      pickPinned: async (url: string) => {
        pinned.push(url);
        return { logo: null, candidates: 0, rejected: [] };
      },
    },
  };
}

function snapshot(count = 1): LogoSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T00:00:00.000Z',
    writes: Array.from({ length: count }, (_, i) => ({
      masterId: `m-${i}`,
      itemId: `i-${i}`,
      entityType: 'service' as const,
      modelKey: `acb:express-${i}:unknown`,
      name: 'ACB Express',
      ownerKey: 'banks:acb:standard',
      logoUrl: LOGO,
      imageSource: { kind: 'official_logo', url: LOGO },
      previous: {
        master: { images: [], thumbnail: null, metadata: {}, updated_at: '2026-12-01T00:00:00Z' },
        item: { images: [], thumbnail: null },
      },
    })),
  };
}

/** A snapshot's JSON with `patch` applied to its first write. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function doctored(patch: (write: any) => void): unknown {
  const copy = JSON.parse(JSON.stringify(snapshot()));
  patch(copy.writes[0]);
  return copy;
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'logos-5730-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('#5730 plan: a model_key named like an Object.prototype member is neither pinned nor excluded', async () => {
  for (const key of PROTOTYPE_KEYS) {
    const { deps, pinned } = planDeps();
    const plan = await planLogos(storeOf([master('organization', key)]), deps);
    assert.deepEqual(
      plan.orgs.map(o => [o.outcome, o.siteSource]),
      [['logo', 'source_url']],
      key
    );
    assert.deepEqual(pinned, [], key);
    assert.equal(plan.writes.length, 1, key);
  }
});

test('#5730 report: such a key without a logo is not printed as excluded', async () => {
  const { deps } = planDeps();
  const rows = PROTOTYPE_KEYS.map(k => master('organization', k, { metadata: {} }));
  const text = formatLogoPlan(await planLogos(storeOf(rows), deps));
  assert.match(text, /no-site: toString/);
  assert.doesNotMatch(text, /excluded after review/);
});

test('#5730 plan: holes, nulls and rows of an unknown entity type are left out', async () => {
  const rows: LogoMasterRow[] = [];
  rows[1] = null as unknown as LogoMasterRow;
  rows[2] = master('toString' as LogoEntity, 'a:one:x');
  rows[3] = master('organization', 'a:two:x', { images: null as unknown as string[] });
  rows[4] = master('organization', 'a:three:x', { thumbnail: 5 as unknown as string });
  rows[6] = master('organization', 'banks:acb:standard');
  const plan = await planLogos(storeOf(rows), planDeps().deps);
  assert.deepEqual(
    plan.writes.map(w => w.modelKey),
    ['banks:acb:standard']
  );
  assert.deepEqual(Object.keys(plan.byType), ['organization', 'service', 'place']);
});

test('#5730 mapLimit: any limit gives a dense result, in order, within the bound', async () => {
  const items = Array.from({ length: 80 }, (_, i) => i);
  for (const limit of [Number.NaN, 0, -3, 1.5, Infinity, 1, 4, 1_000_000]) {
    let running = 0;
    let most = 0;
    const out = await mapLimit(items, limit, async n => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      return n * 2;
    });
    assert.deepEqual(
      out,
      items.map(n => n * 2),
      String(limit)
    );
    assert.ok(most >= 1 && most <= 32, `${limit}: ${most} at once`);
  }
  const sparse: number[] = [];
  sparse[2] = 5;
  sparse[4] = 7;
  assert.deepEqual(await mapLimit(sparse, 2, async n => n), [5, 7]);
  assert.deepEqual(await mapLimit([], 4, async n => n), []);
});

test('#5730 args: non-string entries, padded counts and blank paths fail', () => {
  const sparse: string[] = ['--apply'];
  sparse[2] = '3';
  assert.throws(() => parseLogoArgs(sparse), /argument 2 is not a string/);
  assert.throws(
    () => parseLogoArgs(['--expect', 3 as unknown as string, '--apply']),
    /argument 2 is not a string/
  );
  for (const bad of [' 3', '3 ', '+3', '3.0', '']) {
    assert.throws(() => parseLogoArgs(['--apply', '--expect', bad]), /whole number/, bad);
  }
  // A blank --revert must not fall through to a forward apply.
  assert.throws(() => parseLogoArgs(['--revert', '', '--apply', '--expect', '1']), /needs a path/);
  assert.throws(() => parseLogoArgs(['--report-json', ' ']), /needs a path/);
  assert.throws(() => parseLogoArgs(['--revert', 'a\ud800.json']), /lone surrogate/);
});

test('#5730 snapshot writer: createdAt must be one plain path segment', async t => {
  const dir = await tempDir(t);
  const target = path.join(dir, 'snapshots');
  const write = createLogoSnapshotWriter(target);
  for (const createdAt of [
    '../../evil',
    'a/b',
    'a\\b',
    '..',
    '2026\u0000',
    '2026\n',
    '2026\ud800',
    '',
    '1'.repeat(65),
  ]) {
    await assert.rejects(
      write({ ...snapshot(), createdAt }),
      /createdAt/,
      JSON.stringify(createdAt)
    );
    assert.throws(() => parseLogoSnapshot({ ...snapshot(), createdAt }), /createdAt/);
  }
  assert.deepEqual(await readdir(dir), [], 'nothing was created');

  const file = await write(snapshot());
  assert.equal(file, path.join(target, 'set-official-logos-2026-12-27T00-00-00-000Z.json'));
  assert.deepEqual(await readLogoSnapshot(file), snapshot());
});

test('#5730 paths: a symbolic link at the file or above it is refused', async t => {
  const dir = await tempDir(t);
  const real = path.join(dir, 'real');
  await mkdir(real);
  const good = path.join(real, 'good.json');
  await writeFile(good, JSON.stringify(snapshot()));
  await symlink(real, path.join(dir, 'linked'));
  await symlink(good, path.join(dir, 'link.json'));
  const name = 'set-official-logos-2026-12-27T00-00-00-000Z.json';
  await symlink(path.join(real, 'missing.json'), path.join(dir, name));

  for (const file of ['link.json', 'linked/good.json']) {
    await assert.rejects(readLogoSnapshot(path.join(dir, file)), /symbolic link/, file);
  }
  for (const file of ['link.json', 'linked/report.json']) {
    await assert.rejects(writeLogoReport(path.join(dir, file), []), /symbolic link/, file);
  }
  // The target itself (a dangling link), the directory, and a directory above one still to be made.
  for (const target of [dir, path.join(dir, 'linked'), path.join(dir, 'linked', 'new')]) {
    await assert.rejects(createLogoSnapshotWriter(target)(snapshot()), /symbolic link/, target);
  }
  assert.deepEqual(await readdir(real), ['good.json'], 'nothing went through a link');

  assert.equal((await readLogoSnapshot(good)).writes.length, 1);
  const report = path.join(real, 'report.json');
  await writeLogoReport(report, []);
  assert.equal(await readFile(report, 'utf8'), '[]\n');
  await assert.rejects(writeLogoReport(report, []), /EEXIST/);
});

test('#5730 paths: `link/..` is refused, since the system follows the link before the `..`', async t => {
  const dir = await tempDir(t);
  await mkdir(path.join(dir, 'elsewhere', 'sub'), { recursive: true });
  await mkdir(path.join(dir, 'safe'));
  await symlink(path.join(dir, 'elsewhere', 'sub'), path.join(dir, 'safe', 'linked'));
  await writeFile(path.join(dir, 'elsewhere', 'snap.json'), JSON.stringify(snapshot()));
  await writeFile(path.join(dir, 'safe', 'snap.json'), JSON.stringify(snapshot()));
  const through = `${dir}/safe/linked/..`;
  await assert.rejects(readLogoSnapshot(`${through}/snap.json`), /symbolic link/);
  await assert.rejects(
    readLogoSnapshot(path.relative('.', dir) + '/safe/linked/../snap.json'),
    /symbolic link/
  );
  await assert.rejects(writeLogoReport(`${through}/report.json`, []), /symbolic link/);
  assert.deepEqual((await readdir(path.join(dir, 'elsewhere'))).sort(), ['snap.json', 'sub']);
  // A `..` that passes no link still works.
  assert.equal((await readLogoSnapshot(`${dir}/elsewhere/../safe/snap.json`)).writes.length, 1);
});

test('#5730 paths: a system link under the root (`/tmp`, `/var`, `/bin`) may be on the way', async t => {
  const link = (await readdir('/', { withFileTypes: true })).find(e => e.isSymbolicLink());
  if (!link) return t.skip('this system has no link under the root');
  await assert.rejects(readLogoSnapshot(`/${link.name}/no-such-5730.json`), /ENOENT|ENOTDIR/);
  await assert.rejects(readLogoSnapshot(`/${link.name}`), /symbolic link/);
});

test('#5730 run: a linked snapshot directory or report fails before the database is opened', async t => {
  const dir = await tempDir(t);
  await mkdir(path.join(dir, 'real'));
  await symlink(path.join(dir, 'real'), path.join(dir, 'linked'));
  const linked = path.join(dir, 'linked');
  await assert.rejects(
    setOfficialLogos({ apply: true, expect: 1, snapshotDir: linked }),
    /symbolic link/
  );
  await assert.rejects(
    setOfficialLogos({ apply: false, reportJson: path.join(linked, 'r.json') }),
    /symbolic link/
  );
});

test('#5730 snapshot: unsafe keys, foreign prototypes, accessors and holes are refused', () => {
  assert.equal(parseLogoSnapshot(doctored(() => {})).writes.length, 1);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const own = (): unknown => JSON.parse(`{${JSON.stringify(key)}: {"polluted": true}}`);
    for (const [where, raw] of [
      ['metadata', doctored(w => (w.previous.master.metadata = own()))],
      ['nested', doctored(w => (w.previous.master.metadata = { specs: [own()] }))],
      ['imageSource', doctored(w => (w.imageSource = own()))],
    ] as const) {
      assert.throws(() => parseLogoSnapshot(raw), /unsafe key/, `${key} in ${where}`);
    }
  }
  const inherited = Object.create({ image_source: { url: LOGO } });
  assert.throws(
    () => parseLogoSnapshot(doctored(w => (w.previous.master.metadata = inherited))),
    /not a plain object/
  );
  assert.throws(
    () =>
      parseLogoSnapshot(
        doctored(w => Object.defineProperty(w, 'logoUrl', { get: () => LOGO, enumerable: true }))
      ),
    /accessor logoUrl/
  );
  const holes = new Array(1);
  assert.throws(() => parseLogoSnapshot({ ...snapshot(), writes: holes }), /writes is a sparse/);
  for (const part of ['master', 'item']) {
    assert.throws(
      () => parseLogoSnapshot(doctored(w => (w.previous[part].images = holes))),
      /images is a sparse array/,
      part
    );
  }
});

test('#5730 snapshot: a URL with a control character or a lone surrogate is refused', () => {
  for (const bad of ['\u0000', '\u001b', '\u007f', '\u0085', '\ud800', '\udc00']) {
    const url = `https://acb.com.vn/${bad}.png`;
    for (const raw of [
      doctored(w => (w.logoUrl = url)),
      doctored(w => (w.previous.master.thumbnail = url)),
      doctored(w => (w.previous.master.images = [url])),
      doctored(w => (w.previous.item.thumbnail = url)),
      doctored(w => (w.previous.item.images = [url])),
      doctored(w => (w.previous.master.metadata = { image_source: { url } })),
    ]) {
      assert.throws(() => parseLogoSnapshot(raw), /https/, JSON.stringify(url));
    }
  }
  const paired = 'https://acb.com.vn/\u{1f600}.png';
  assert.equal(parseLogoSnapshot(doctored(w => (w.logoUrl = paired))).writes[0]!.logoUrl, paired);
});

test('#5730 revert: a failure names the row and how many were put back', async () => {
  let calls = 0;
  const store = storeOf([], {
    restoreLogo: async () => {
      calls += 1;
      if (calls === 3) throw new Error('connection reset');
      return { master: 1, item: 1 };
    },
  });
  await assert.rejects(
    runRevert(store, snapshot(4), { apply: true, expect: 4 }),
    /revert failed at acb:express-2:unknown: connection reset \(restored so far: 2\)/
  );
  assert.equal(calls, 3, 'the run stops at the failure');
});
