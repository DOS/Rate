/**
 * DOS/Rate#5807 (Wave 181): snapshot round-trip and pre-flight validation tests for
 * `set-names-from-seeds.ts`. Covers long original DB names (> 200 chars, <= 1000 chars) cleaned
 * via `--clean-names --apply` and reverted via `--revert --apply`, pre-flight `parseNameSnapshot`
 * abort before snapshot write and DB mutation, `MAX_SNAPSHOT_NAME_LENGTH` boundary checks,
 * preservation of `MAX_NAME_LENGTH = 200` for generated target names, and static hygiene guards.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_SNAPSHOT_NAME_LENGTH,
  cleanedNamesByKey,
  parseNameSnapshot,
  seedNamesByKey,
  setNamesFromSeedsWith,
  type NameSnapshot,
  type SnapshotWriter,
} from '../jobs/set-names-from-seeds.js';
import type { RateSupabaseClient } from '../types.js';

const W8 = 'samsung:galaxy-watch8-44mm:32gb';
const PLACE_KEY = 'dental:nha-khoa-otis:q1';
const PRODUCT_KEY = 'samsung:galaxy-watch-ultra:32gb';
const SEED_NAMES = new Map([[W8, 'Samsung Galaxy Watch8 44mm']]);

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
}

function fakeClient(tables: Tables) {
  const writes: string[] = [];
  const client = {
    from(table: keyof Tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let updateValues: Row | null = null;
      const matching = () =>
        rows
          .filter(r => eq.every(([c, v]) => r[c] === v))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(_cols: string) {
          if (updateValues === null) return builder;
          const values = updateValues;
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) {
            writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}`);
          }
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null, status: 200 });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({
            data: matching().map(r => ({ ...r })),
            error: null,
            status: 200,
          });
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes };
}

function memoryWriter() {
  const snapshots: NameSnapshot[] = [];
  const writer: SnapshotWriter = async snapshot => {
    snapshots.push(snapshot);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
}

/** Builds an exact 260-char place name whose SEO suffix strips down to "Nha Khoa Otis". */
function makeLongPlaceName260(): string {
  const prefix = 'Nha Khoa Otis - Nha Khoa Uy Tín Quận 1, chuyên nhổ răng khôn, ';
  const tail = 'niềng răng thẩm mỹ cao cấp '.repeat(10);
  const full = `${prefix}${tail}`.slice(0, 260).trimEnd();
  return full.length === 260 ? full : `${full}${'a'.repeat(260 - full.length)}`;
}

/** Builds an exact 350-char product name whose repeated seller claims strip to <= 200 chars. */
function makeLongProductName350(): string {
  const base = 'Samsung Galaxy Watch Ultra 47mm 32GB';
  const claim = ' Hang chinh hang';
  // Repeat seller claim until we approach 350 chars, then pad the base title so length is exact.
  const count = 19;
  const claims = claim.repeat(count);
  const padNeeded = 350 - base.length - claims.length;
  assert.ok(padNeeded >= 0, 'test fixture pad must be non-negative');
  const paddedBase =
    padNeeded === 0 ? base : `${base.slice(0, 31)}${'x'.repeat(padNeeded)}${base.slice(31)}`;
  const full = `${paddedBase}${claims}`;
  assert.equal(full.length, 350);
  return full;
}

/* -------------------------------------------------------------------------- */
/* 1. Long-name --clean-names --apply -> snapshot -> --revert --apply         */
/* -------------------------------------------------------------------------- */

test('#5807 round-trip --clean-names --apply -> snapshot -> --revert --apply for 260-char place and 350-char product names', async () => {
  const longPlaceName = makeLongPlaceName260();
  const longProductName = makeLongProductName350();
  assert.equal(longPlaceName.length, 260);
  assert.equal(longProductName.length, 350);

  const tables: Tables = {
    master_products: [
      {
        id: 'mp-place',
        model_key: PLACE_KEY,
        name: longPlaceName,
        entity_type: 'place',
        status: 'published',
        item_id: 'it-place',
      },
      {
        id: 'mp-prod',
        model_key: PRODUCT_KEY,
        name: longProductName,
        entity_type: 'product',
        status: 'published',
        item_id: 'it-prod',
      },
    ],
    items: [
      {
        id: 'it-place',
        item_key: 'dental:nha-khoa-otis',
        name: longPlaceName,
        status: 'published',
      },
      {
        id: 'it-prod',
        item_key: 'samsung:galaxy-watch-ultra',
        name: longProductName,
        status: 'published',
      },
    ],
  };
  const original = structuredClone(tables);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5807-roundtrip-'));
  try {
    const snapDir = path.join(tmpRoot, 'forward-snaps');
    const revertSnapDir = path.join(tmpRoot, 'revert-snaps');
    const reRevertSnapDir = path.join(tmpRoot, 're-revert-snaps');
    const { client } = fakeClient(tables);

    // 1. Forward --clean-names --apply writes snapshot and updates all 4 rows
    const applied = await setNamesFromSeedsWith(client, {
      keys: [PLACE_KEY, PRODUCT_KEY],
      cleanNames: true,
      apply: true,
      expect: 4,
      snapshotDir: snapDir,
    });
    assert.equal(applied.written, 4);
    assert.ok(applied.snapshotPath !== null);

    const cleanedPlace = String(tables.master_products[0]!.name);
    const cleanedProduct = String(tables.master_products[1]!.name);
    const cleanedProductItem = String(tables.items[1]!.name);
    assert.equal(cleanedPlace, 'Nha Khoa Otis');
    assert.equal(tables.items[0]!.name, 'Nha Khoa Otis');
    assert.ok(cleanedProduct.length <= 200, 'cleaned product name must be <= 200 chars');
    assert.doesNotMatch(cleanedProduct, /chinh hang/i);
    assert.ok(cleanedProductItem.length <= 200, 'cleaned item name must be <= 200 chars');

    // Forward snapshot with 260-char and 350-char `from` parses cleanly
    const forwardSnapText = await readFile(applied.snapshotPath, 'utf8');
    const forwardRows = parseNameSnapshot(forwardSnapText);
    assert.equal(forwardRows.length, 4);
    assert.ok(forwardRows.some(r => r.from === longPlaceName && r.to === 'Nha Khoa Otis'));
    assert.ok(forwardRows.some(r => r.from === longProductName && r.to === cleanedProduct));

    // 2. --revert dry-run reads and parses the forward snapshot cleanly
    const revertDry = await setNamesFromSeedsWith(client, {
      keys: [],
      apply: false,
      revert: applied.snapshotPath,
    });
    assert.equal(revertDry.written, 0);
    assert.equal(revertDry.plan.writes.length, 4);

    // 3. --revert --apply restores both 260-char and 350-char original names and writes a revert snapshot
    const reverted = await setNamesFromSeedsWith(client, {
      keys: [],
      apply: true,
      expect: 4,
      revert: applied.snapshotPath,
      snapshotDir: revertSnapDir,
    });
    assert.equal(reverted.written, 4);
    assert.ok(reverted.snapshotPath !== null);
    assert.deepEqual(tables, original);

    // 4. The revert snapshot (which places the 260-char and 350-char original names in `to`)
    // also parses and round-trips cleanly through a second --revert --apply
    const revertSnapText = await readFile(reverted.snapshotPath, 'utf8');
    const revertRows = parseNameSnapshot(revertSnapText);
    assert.equal(revertRows.length, 4);
    assert.ok(revertRows.some(r => r.from === 'Nha Khoa Otis' && r.to === longPlaceName));
    assert.ok(revertRows.some(r => r.from === cleanedProduct && r.to === longProductName));

    const reApplied = await setNamesFromSeedsWith(client, {
      keys: [],
      apply: true,
      expect: 4,
      revert: reverted.snapshotPath,
      snapshotDir: reRevertSnapDir,
    });
    assert.equal(reApplied.written, 4);
    assert.equal(tables.master_products[0]!.name, 'Nha Khoa Otis');
    assert.equal(tables.master_products[1]!.name, cleanedProduct);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5807 MAX_NAME_LENGTH = 200 remains enforced for target names in seedNamesByKey and cleanedNamesByKey', async () => {
  const exact200 = 'A'.repeat(200);
  const over200 = 'B'.repeat(201);

  const seedMap = seedNamesByKey([
    { model_key: 'brand:ok:1', name: exact200 },
    { model_key: 'brand:too-long:1', name: over200 },
  ]);
  assert.equal(seedMap.get('brand:ok:1'), exact200);
  assert.equal(seedMap.has('brand:too-long:1'), false);

  const tables: Tables = {
    master_products: [
      {
        id: 'm1',
        model_key: 'brand:clean-ok:1',
        name: `${exact200} Hang chinh hang`,
        entity_type: 'product',
        status: 'published',
        item_id: 'i1',
      },
      {
        id: 'm2',
        model_key: 'brand:clean-too-long:1',
        name: `${over200} Hang chinh hang`,
        entity_type: 'product',
        status: 'published',
        item_id: 'i2',
      },
    ],
    items: [],
  };
  const cleaned = await cleanedNamesByKey(fakeClient(tables).client, [
    'brand:clean-ok:1',
    'brand:clean-too-long:1',
  ]);
  assert.equal(cleaned.get('brand:clean-ok:1'), exact200);
  assert.equal(cleaned.has('brand:clean-too-long:1'), false);
});

/* -------------------------------------------------------------------------- */
/* 2. Pre-flight abort before snapshot write and DB update                    */
/* -------------------------------------------------------------------------- */

test('#5807 pre-flight aborts before snapshot write and DB update when original DB name exceeds MAX_SNAPSHOT_NAME_LENGTH', async () => {
  // Case A: --clean-names with a >1000-char original product DB name that cleans down to <= 200 chars
  const hugeCleanableName = `Samsung Watch${' Hang chinh hang'.repeat(65)}`;
  assert.ok(hugeCleanableName.length > MAX_SNAPSHOT_NAME_LENGTH);

  const cleanTables: Tables = {
    master_products: [
      {
        id: 'mp-huge',
        model_key: PRODUCT_KEY,
        name: hugeCleanableName,
        entity_type: 'product',
        status: 'published',
        item_id: 'it-huge',
      },
    ],
    items: [
      {
        id: 'it-huge',
        item_key: 'samsung:galaxy-watch-ultra',
        name: hugeCleanableName,
        status: 'published',
      },
    ],
  };
  const cleanClient = fakeClient(cleanTables);
  const cleanMem = memoryWriter();
  await assert.rejects(
    () =>
      setNamesFromSeedsWith(
        cleanClient.client,
        { keys: [PRODUCT_KEY], cleanNames: true, apply: true, expect: 2 },
        cleanMem.writer
      ),
    new RegExp(`has a name over ${MAX_SNAPSHOT_NAME_LENGTH} characters`)
  );
  assert.equal(cleanMem.snapshots.length, 0, 'no snapshot may be written on pre-flight abort');
  assert.equal(cleanClient.writes.length, 0, 'no DB row may be updated on pre-flight abort');
  assert.equal(cleanTables.master_products[0]!.name, hugeCleanableName);
  assert.equal(cleanTables.items[0]!.name, hugeCleanableName);

  // Case B: seed rename with an exact (MAX_SNAPSHOT_NAME_LENGTH + 1)-char original DB name
  // using the default filesystem writer, ensuring zero directories or files are created on disk
  const overBoundName = 'X'.repeat(MAX_SNAPSHOT_NAME_LENGTH + 1);
  const seedTables: Tables = {
    master_products: [
      {
        id: 'm8',
        model_key: W8,
        name: overBoundName,
        status: 'published',
        item_id: 'i8',
      },
    ],
    items: [
      {
        id: 'i8',
        item_key: 'samsung:galaxy-watch8-44mm',
        name: overBoundName,
        status: 'published',
      },
    ],
  };
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5807-preflight-'));
  try {
    const snapDir = path.join(tmpRoot, 'must-not-be-created');
    const seedClient = fakeClient(seedTables);
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(
          seedClient.client,
          { keys: [W8], apply: true, expect: 2, snapshotDir: snapDir },
          undefined,
          SEED_NAMES
        ),
      new RegExp(`has a name over ${MAX_SNAPSHOT_NAME_LENGTH} characters`)
    );
    assert.equal(seedClient.writes.length, 0);
    assert.equal(
      existsSync(snapDir),
      false,
      'snapshot dir must not be created on pre-flight abort'
    );
    assert.equal(seedTables.master_products[0]!.name, overBoundName);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5807 pre-flight aborts before snapshot write and DB update on lone UTF-16 surrogates and oversized row count', async () => {
  // Case A: lone UTF-16 surrogate in target name reaches pre-flight parseNameSnapshot and aborts
  for (const lone of ['\uD800', '\uDC00']) {
    const tables: Tables = {
      master_products: [
        {
          id: 'm8',
          model_key: W8,
          name: 'Samsung Galaxy Watch8',
          status: 'published',
          item_id: 'i8',
        },
      ],
      items: [
        {
          id: 'i8',
          item_key: 'samsung:galaxy-watch8-44mm',
          name: 'Samsung Galaxy Watch8',
          status: 'published',
        },
      ],
    };
    const { client, writes } = fakeClient(tables);
    const { writer, snapshots } = memoryWriter();
    const badSeedNames = new Map([[W8, `Samsung Galaxy Watch8 ${lone}`]]);
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(client, { keys: [W8], apply: true, expect: 2 }, writer, badSeedNames),
      /lone UTF-16 surrogates/
    );
    assert.equal(snapshots.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8');
  }

  // Case B: original DB name containing a lone UTF-16 surrogate never writes a snapshot or mutates DB
  for (const lone of ['\uD800', '\uDC00']) {
    const badDbName = `Samsung Galaxy Watch8 ${lone}`;
    const tables: Tables = {
      master_products: [
        {
          id: 'm8',
          model_key: W8,
          name: badDbName,
          status: 'published',
          item_id: 'i8',
        },
      ],
      items: [
        {
          id: 'i8',
          item_key: 'samsung:galaxy-watch8-44mm',
          name: badDbName,
          status: 'published',
        },
      ],
    };
    const { client, writes } = fakeClient(tables);
    const { writer, snapshots } = memoryWriter();
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(client, { keys: [W8], apply: true, expect: 2 }, writer, SEED_NAMES),
      /--expect 2 does not match the plan \(0 row\(s\)\): nothing written/
    );
    assert.equal(snapshots.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(tables.master_products[0]!.name, badDbName);
  }

  // Case C: plan exceeding MAX_SNAPSHOT_ROWS (102 writes > 100) aborts in pre-flight before write
  const keys: string[] = [];
  const manySeeds = new Map<string, string>();
  const masterRows: Row[] = [];
  const itemRows: Row[] = [];
  for (let i = 0; i < 51; i += 1) {
    const key = `brand:model-${i}:v1`;
    keys.push(key);
    manySeeds.set(key, `New Model Name ${i}`);
    masterRows.push({
      id: `m-${i}`,
      model_key: key,
      name: `Old Model Name ${i}`,
      status: 'published',
      item_id: `it-${i}`,
    });
    itemRows.push({
      id: `it-${i}`,
      item_key: `brand:model-${i}`,
      name: `Old Model Name ${i}`,
      status: 'published',
    });
  }
  const manyTables: Tables = { master_products: masterRows, items: itemRows };
  const manyClient = fakeClient(manyTables);
  const manyMem = memoryWriter();
  await assert.rejects(
    () =>
      setNamesFromSeedsWith(
        manyClient.client,
        { keys, apply: true, expect: 102 },
        manyMem.writer,
        manySeeds
      ),
    /the snapshot needs 1 to 100 rows/
  );
  assert.equal(manyMem.snapshots.length, 0);
  assert.equal(manyClient.writes.length, 0);
  assert.equal(manyTables.master_products[0]!.name, 'Old Model Name 0');
});

/* -------------------------------------------------------------------------- */
/* 3. MAX_SNAPSHOT_NAME_LENGTH boundary checks in parseNameSnapshot           */
/* -------------------------------------------------------------------------- */

test('#5807 parseNameSnapshot enforces exact MAX_SNAPSHOT_NAME_LENGTH vs MAX_SNAPSHOT_NAME_LENGTH + 1 boundary', () => {
  assert.equal(MAX_SNAPSHOT_NAME_LENGTH, 1000);

  const makeSnap = (from: string, to: string) =>
    JSON.stringify({
      job: 'set-names-from-seeds',
      createdAt: '2026-12-27T12:00:00.000Z',
      rows: [
        {
          table: 'master_products',
          id: 'm1',
          key: W8,
          from,
          to,
          restore: { name: from },
        },
      ],
    });

  const exactFrom = 'F'.repeat(MAX_SNAPSHOT_NAME_LENGTH);
  const exactTo = 'T'.repeat(MAX_SNAPSHOT_NAME_LENGTH);
  const overFrom = 'F'.repeat(MAX_SNAPSHOT_NAME_LENGTH + 1);
  const overTo = 'T'.repeat(MAX_SNAPSHOT_NAME_LENGTH + 1);

  // Forward snapshot: from at exact bound, short to
  const parsedForward = parseNameSnapshot(makeSnap(exactFrom, 'Short Clean Name'));
  assert.equal(parsedForward.length, 1);
  assert.equal(parsedForward[0]!.from.length, MAX_SNAPSHOT_NAME_LENGTH);
  assert.equal(parsedForward[0]!.to, 'Short Clean Name');

  // Revert snapshot: short from, to at exact bound
  const parsedRevert = parseNameSnapshot(makeSnap('Short Clean Name', exactTo));
  assert.equal(parsedRevert.length, 1);
  assert.equal(parsedRevert[0]!.from, 'Short Clean Name');
  assert.equal(parsedRevert[0]!.to.length, MAX_SNAPSHOT_NAME_LENGTH);

  // Both from and to at exact bound
  const parsedBoth = parseNameSnapshot(makeSnap(exactFrom, exactTo));
  assert.equal(parsedBoth.length, 1);
  assert.equal(parsedBoth[0]!.from.length, MAX_SNAPSHOT_NAME_LENGTH);
  assert.equal(parsedBoth[0]!.to.length, MAX_SNAPSHOT_NAME_LENGTH);

  // Exceeding bound by 1 char on either from or to fails closed
  assert.throws(
    () => parseNameSnapshot(makeSnap(overFrom, 'Short Clean Name')),
    new RegExp(`has a name over ${MAX_SNAPSHOT_NAME_LENGTH} characters`)
  );
  assert.throws(
    () => parseNameSnapshot(makeSnap('Short Clean Name', overTo)),
    new RegExp(`has a name over ${MAX_SNAPSHOT_NAME_LENGTH} characters`)
  );
});

/* -------------------------------------------------------------------------- */
/* 4. Static hygiene check                                                    */
/* -------------------------------------------------------------------------- */

test('#5807 static hygiene: zero Unicode em/en-dashes and pre-flight parseNameSnapshot guard present', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jobPath = path.resolve(here, '../jobs/set-names-from-seeds.ts');
  const testPath = fileURLToPath(import.meta.url);
  const [jobSrc, testSrc] = await Promise.all([
    readFile(jobPath, 'utf8'),
    readFile(testPath, 'utf8'),
  ]);

  assert.equal(/[\u2013\u2014]/.test(jobSrc), false, 'job file must contain no em/en-dashes');
  assert.equal(/[\u2013\u2014]/.test(testSrc), false, 'test file must contain no em/en-dashes');

  const preflightIdx = jobSrc.indexOf('parseNameSnapshot(JSON.stringify(snapshot))');
  const writeIdx = jobSrc.indexOf('resolvedWriteSnapshot(snapshot)');
  assert.ok(preflightIdx > 0, 'pre-flight parseNameSnapshot(JSON.stringify(snapshot)) must exist');
  assert.ok(writeIdx > preflightIdx, 'pre-flight validation must run before resolvedWriteSnapshot');
});
