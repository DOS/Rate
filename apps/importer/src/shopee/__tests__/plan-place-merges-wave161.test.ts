/**
 * Wave 161 hardening tests for `plan-place-merges.ts` (DOS/Rate#5548):
 * - Global re-key pair validation before 100-pair chunking (cross-chunk duplicates,
 *   conflicting targets, cross-chunk chains, 2-cycles, and oldKey === newKey self-rekeys),
 *   plus linear O(N) unkeyable partitioning.
 * - Defensive validation of `supabase`, `rows`, `plan`, and `pair` shapes with strict
 *   string checks (no RegExp.test(undefined) coercion) and sanitized log output.
 * - `assertNoArgs(argv)` guards for non-array, sparse, write-only, throwing, and hostile
 *   inputs while preserving `/Unknown argument/` for `['--apply']`.
 * - `resolvePlanPlaceMergesEnv`, `createRateSupabaseClientFromEnv(env?)` (rejecting
 *   explicitly passed `undefined` without default-param fallback to `process.env`,
 *   rejecting whitespace-shadowing env fallback, control-char/whitespace/oversized/anon
 *   credentials), and `createBoundedFetch` with `.unref()`'d timers.
 * - `isDirectExecution`, `redactSecrets`, and `formatFatalErrorMessage`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  assertNoArgs,
  createBoundedFetch,
  createRateSupabaseClientFromEnv,
  DEFAULT_FETCH_TIMEOUT_MS,
  emitRekeyCommands,
  formatFatalErrorMessage,
  isDirectExecution,
  MAX_FETCH_TIMEOUT_MS,
  MAX_PAIRS_PER_RUN,
  MAX_PLACE_ROWS,
  planPlaceMergesWith,
  redactSecrets,
  resolvePlanPlaceMergesEnv,
  validateGlobalRekeyPairs,
} from '../jobs/plan-place-merges.js';
import { parseRekeyArgs } from '../jobs/rekey-previous-slugs.js';
import type { PlaceIdentityRow, PlaceMergePair, PlaceMergePlan } from '../place-identity.js';
import type { RateSupabaseClient } from '../types.js';

const VALID_URL = 'https://example.supabase.co';
const VALID_KEY = 'sb_secret_wave161_fixture_key_01';

function makeTestJwt(payload: Record<string, unknown> | string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    typeof payload === 'string' ? payload : JSON.stringify(payload)
  ).toString('base64url');
  return `${header}.${body}.wave161_test_sig`;
}

function makePlaceRow(over: Partial<PlaceIdentityRow> & { id: string }): PlaceIdentityRow {
  const provinceCode = over.provinceCode ?? 'hcm';
  return {
    modelKey: `place:hotel-${over.id}:${provinceCode}-${over.id}`,
    slug: `hotel-${provinceCode}-${over.id}`,
    name: `Hotel ${over.id}`,
    categoryId: 'cat-hotels',
    provinceCode,
    address: `10 Le Loi, District 1, Ho Chi Minh City (${over.id})`,
    geohash7: null,
    createdAt: '2026-11-01T00:00:00Z',
    ...over,
  };
}

function makePair(oldKey: string, newKey: string, idx = 0): PlaceMergePair {
  return {
    oldKey,
    newKey,
    oldSlug: `old-slug-${idx}`,
    newSlug: `new-slug-${idx}`,
    categoryId: 'cat-hotels',
  };
}

function makeMinimalClient(): RateSupabaseClient {
  return {
    from() {
      const builder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => Promise.resolve({ data: [], error: null }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

function makeSilentLogger(): {
  logger: {
    info: (event: string, message: string, meta?: Record<string, unknown>) => void;
    warn: (event: string, message: string, meta?: Record<string, unknown>) => void;
  };
  infos: Array<{ event: string; message: string; meta?: Record<string, unknown> }>;
  warns: Array<{ event: string; message: string; meta?: Record<string, unknown> }>;
} {
  const infos: Array<{ event: string; message: string; meta?: Record<string, unknown> }> = [];
  const warns: Array<{ event: string; message: string; meta?: Record<string, unknown> }> = [];
  return {
    infos,
    warns,
    logger: {
      info(event, message, meta) {
        infos.push({ event, message, meta });
      },
      warn(event, message, meta) {
        warns.push({ event, message, meta });
      },
    },
  };
}

function makeFakePlaceDbClient(rows: readonly PlaceIdentityRow[]): RateSupabaseClient {
  const masters = rows.map(p => ({
    id: p.id,
    model_key: p.modelKey,
    slug: p.slug,
    name: p.name,
    category_id: p.categoryId,
    created_at: p.createdAt,
    status: 'published',
    entity_type: 'place',
  }));
  const details = rows.map(p => ({
    master_id: p.id,
    province_code: p.provinceCode,
    address: p.address,
    geohash7: p.geohash7,
    geo_lat: p.lat ?? null,
    geo_lng: p.lng ?? null,
    source_ids: p.sourceId ? { overture: p.sourceId } : null,
  }));
  return {
    from(table: string) {
      const data = table === 'master_products' ? masters : details;
      const builder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: (from: number, to: number) =>
          Promise.resolve({ data: data.slice(from, to + 1), error: null }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

describe('global pair validation before 100-pair chunking and linear unkeyable partition', () => {
  it('chunks >100 valid disjoint pairs into 100-pair rekeyArgs and supports shared survivors across chunks', async () => {
    const pairs: PlaceMergePair[] = [];
    for (let i = 0; i < 205; i += 1) {
      pairs.push(makePair(`place:dup-${i}:vn-${i}`, `place:surv-${i}:hcm-${i}`, i));
    }
    // Also add two duplicates in separate chunks merging into one shared survivor.
    pairs[0] = makePair('place:dup-shared-a:vn-0', 'place:surv-shared:hcm-0', 0);
    pairs[150] = makePair('place:dup-shared-b:vn-150', 'place:surv-shared:hcm-0', 150);

    const { logger } = makeSilentLogger();
    const report = await planPlaceMergesWith(makeMinimalClient(), {
      readRows: async () => [],
      planMerges: () => ({ groups: [], pairs, skipped: [] }),
      logger,
    });

    assert.equal(MAX_PAIRS_PER_RUN, 100);
    assert.equal(report.scanned, 0);
    assert.equal(report.unkeyable.length, 0);
    assert.equal(report.rekeyArgs.length, 3);
    assert.equal(report.rekeyArgs[0]!.split(',').length, 100);
    assert.equal(report.rekeyArgs[1]!.split(',').length, 100);
    assert.equal(report.rekeyArgs[2]!.split(',').length, 5);
    assert.equal(report.pairs.length, 205);
  });

  it('emits 100 realistic keys (>10k chars, including sk-*) to stdout without truncation or redaction and round-trips through parseRekeyArgs', async () => {
    const pairs: PlaceMergePair[] = [];
    for (let i = 0; i < MAX_PAIRS_PER_RUN; i += 1) {
      const idx = String(i).padStart(3, '0');
      const oldKey =
        i === 0
          ? 'place:sk-hotel-nha-trang-premium-resort:vn-9d81167737a9'
          : `place:nha-khoa-peace-dentistry-branch-${idx}:vn-9d8116773${idx}`;
      const newKey =
        i === 0
          ? 'place:sk-hotel-nha-trang-premium-resort:hcm-q3-9d81167737a9'
          : `place:nha-khoa-peace-dentistry-branch-${idx}:hcm-q3-9d8116773${idx}`;
      pairs.push(makePair(oldKey, newKey, i));
    }

    const report = await planPlaceMergesWith(makeMinimalClient(), {
      readRows: async () => [],
      planMerges: () => ({ groups: [], pairs, skipped: [] }),
      logger: makeSilentLogger().logger,
    });

    assert.equal(report.rekeyArgs.length, 1);
    assert.ok(
      report.rekeyArgs[0]!.length > 10_000,
      `expected >10,000 char chunk, got ${report.rekeyArgs[0]!.length}`
    );

    const emitted: string[] = [];
    emitRekeyCommands(report.rekeyArgs, chunk => {
      emitted.push(chunk);
    });
    assert.equal(emitted.length, 1);
    const line = emitted[0]!;
    assert.ok(line.includes('place:sk-hotel-nha-trang-premium-resort:vn-9d81167737a9'));
    assert.ok(!line.includes('[REDACTED'));

    const marker = '--pairs ';
    const pairsStart = line.indexOf(marker);
    assert.ok(pairsStart !== -1);
    const pairsArg = line.slice(pairsStart + marker.length).trimEnd();
    const parsed = parseRekeyArgs(['--place-duplicates', '--pairs', pairsArg]);
    assert.equal(parsed.pairs.length, MAX_PAIRS_PER_RUN);
    assert.deepEqual(parsed.pairs[0], {
      oldKey: 'place:sk-hotel-nha-trang-premium-resort:vn-9d81167737a9',
      newKey: 'place:sk-hotel-nha-trang-premium-resort:hcm-q3-9d81167737a9',
    });
    assert.deepEqual(parsed.pairs[MAX_PAIRS_PER_RUN - 1], {
      oldKey: 'place:nha-khoa-peace-dentistry-branch-099:vn-9d8116773099',
      newKey: 'place:nha-khoa-peace-dentistry-branch-099:hcm-q3-9d8116773099',
    });

    assert.throws(() => emitRekeyCommands(['not-a-valid-pair'], () => {}));
    assert.throws(() => emitRekeyCommands(['place:a:1=place:b:1\nFAKE'], () => {}));
    assert.throws(() =>
      emitRekeyCommands(report.rekeyArgs, null as unknown as (chunk: string) => void)
    );
  });

  it('catches cross-chunk duplicate oldKey, conflicting targets, cross-chunk chains, 2-cycles, and self-rekeys', async () => {
    const basePairs = (count: number): PlaceMergePair[] =>
      Array.from({ length: count }, (_, i) =>
        makePair(`place:old-${i}:vn-${i}`, `place:new-${i}:hcm-${i}`, i)
      );

    // 1. Cross-chunk exact duplicate (index 0 and index 100).
    const crossDup = basePairs(105);
    crossDup[100] = makePair(crossDup[0]!.oldKey, crossDup[0]!.newKey, 100);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: crossDup, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /old key repeated/
    );

    // 2. Cross-chunk conflicting target for same oldKey (index 0 and index 102).
    const crossConflict = basePairs(105);
    crossConflict[102] = makePair(crossConflict[0]!.oldKey, 'place:other-target:hcm-999', 102);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: crossConflict, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /conflicting target/
    );

    // 3. Cross-chunk forward chain (chunk 0: A -> B, chunk 1: B -> C).
    const crossChainForward = basePairs(105);
    crossChainForward[101] = makePair(crossChainForward[0]!.newKey, 'place:final:hcm-999', 101);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: crossChainForward, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /chained re-key/
    );

    // 4. Cross-chunk reverse chain (chunk 0: B -> C, chunk 1: A -> B).
    const crossChainReverse = basePairs(105);
    crossChainReverse[103] = makePair('place:origin:vn-999', crossChainReverse[0]!.oldKey, 103);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: crossChainReverse, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /chained re-key/
    );

    // 5. Cross-chunk 2-cycle (chunk 0: A -> B, chunk 1: B -> A).
    const crossCycle = basePairs(105);
    crossCycle[104] = makePair(crossCycle[0]!.newKey, crossCycle[0]!.oldKey, 104);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: crossCycle, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /chained re-key/
    );

    // 6. Self-rekey (oldKey === newKey) in second chunk.
    const selfRekey = basePairs(105);
    selfRekey[102] = makePair('place:same-hotel:hcm-1', 'place:same-hotel:hcm-1', 102);
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => [],
        planMerges: () => ({ groups: [], pairs: selfRekey, skipped: [] }),
        logger: makeSilentLogger().logger,
      }),
      /old and new key are the same/
    );
  });

  it('catches self-rekey end-to-end when two published masters share the same valid model_key', async () => {
    const sharedKey = 'place:duplicate-key-hotel:hcm-1';
    const survivor = makePlaceRow({
      id: 'm1',
      modelKey: sharedKey,
      slug: 'hotel-a',
      name: 'Shared Key Hotel',
      address: '15 Dong Khoi, Quan 1, Ho Chi Minh',
      provinceCode: 'hcm',
    });
    const dup = makePlaceRow({
      id: 'm2',
      modelKey: sharedKey,
      slug: 'hotel-b',
      name: 'Shared Key Hotel',
      address: '15 Dong Khoi, Quan 1, Ho Chi Minh',
      provinceCode: 'vn',
    });

    await assert.rejects(
      planPlaceMergesWith(makeFakePlaceDbClient([survivor, dup]), {
        logger: makeSilentLogger().logger,
      }),
      /old and new key are the same/
    );
  });

  it('partitions large usable and unkeyable pair sets in O(N) linear time without O(N^2) includes', async () => {
    const totalUsable = 1500;
    const totalUnkeyable = 1500;
    const pairs: PlaceMergePair[] = [];
    for (let i = 0; i < totalUsable; i += 1) {
      pairs.push(makePair(`place:dup-${i}:vn-${i}`, `place:surv-${i}:hcm-${i}`, i));
      pairs.push(makePair(`INVALID_KEY_${i}`, `place:surv-${i}:hcm-${i}`, i + totalUsable));
    }

    const start = performance.now();
    const report = await planPlaceMergesWith(makeMinimalClient(), {
      readRows: async () => [],
      planMerges: () => ({ groups: [], pairs, skipped: [] }),
      logger: makeSilentLogger().logger,
    });
    const elapsedMs = performance.now() - start;

    assert.equal(report.rekeyArgs.length, 15);
    assert.equal(report.unkeyable.length, totalUnkeyable);
    assert.deepEqual(report.unkeyable[0], {
      oldKey: 'INVALID_KEY_0',
      newKey: 'place:surv-0:hcm-0',
    });
    assert.ok(elapsedMs < 5000, `expected linear partition to finish quickly, took ${elapsedMs}ms`);
  });

  it('validates hostile inputs to validateGlobalRekeyPairs strictly without RegExp.test(undefined)', () => {
    assert.deepEqual(validateGlobalRekeyPairs([]), []);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const throwingOld: Record<string, unknown> = { newKey: 'place:b:1' };
    Object.defineProperty(throwingOld, 'oldKey', {
      get() {
        throw new Error('oldKey exploded');
      },
      enumerable: true,
    });
    const writeOnlyNew: Record<string, unknown> = { oldKey: 'place:a:1' };
    Object.defineProperty(writeOnlyNew, 'newKey', {
      set() {},
      enumerable: true,
    });

    const sparse = new Array<{ oldKey: string; newKey: string }>(2);
    sparse[1] = { oldKey: 'place:a:1', newKey: 'place:b:1' };

    for (const bad of [
      null,
      undefined,
      {},
      sparse,
      [null],
      [{ oldKey: undefined, newKey: 'place:b:1' }],
      [{ oldKey: 'place:a:1', newKey: undefined }],
      [{ oldKey: 123n, newKey: 'place:b:1' }],
      [{ oldKey: circular, newKey: 'place:b:1' }],
      [throwingOld],
      [writeOnlyNew],
      [{ oldKey: `place:${'a'.repeat(200)}:1`, newKey: 'place:b:1' }],
      [{ oldKey: 'place:a:1\n', newKey: 'place:b:1' }],
      [{ oldKey: 'place:a:1\uD800', newKey: 'place:b:1' }],
    ]) {
      assert.throws(() =>
        validateGlobalRekeyPairs(bad as unknown as readonly { oldKey: string; newKey: string }[])
      );
    }
  });
});

describe('defensive supabase, rows, plan, pair validation and log sanitization', () => {
  it('rejects invalid supabase clients and malformed options before reading rows', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable(makeMinimalClient(), {});
    revoke();
    const throwingFrom = {};
    Object.defineProperty(throwingFrom, 'from', {
      get() {
        throw new Error('from getter exploded');
      },
      enumerable: true,
    });

    for (const badClient of [null, undefined, 'client', 42, [], {}, throwingFrom, revoked]) {
      await assert.rejects(
        planPlaceMergesWith(badClient as unknown as RateSupabaseClient),
        /\.from\(\) method/
      );
    }

    for (const badOptions of [
      null,
      [],
      'opts',
      { readRows: 'nope' },
      { planMerges: 123 },
      { logger: {} },
      { logger: { info: () => {} } },
    ]) {
      await assert.rejects(
        planPlaceMergesWith(makeMinimalClient(), badOptions as unknown as never)
      );
    }
  });

  it('rejects malformed rows from readRows (non-array, sparse, throwing, missing fields, bad coords)', async () => {
    const sparseRows = new Array<PlaceIdentityRow>(2);
    sparseRows[1] = makePlaceRow({ id: 'r1' });

    const throwingRow = makePlaceRow({ id: 'r2' }) as unknown as Record<string, unknown>;
    Object.defineProperty(throwingRow, 'slug', {
      get() {
        throw new Error('slug boom');
      },
      enumerable: true,
    });

    const writeOnlyRow = makePlaceRow({ id: 'r3' }) as unknown as Record<string, unknown>;
    Object.defineProperty(writeOnlyRow, 'modelKey', {
      set() {},
      enumerable: true,
    });

    const badRowLists: unknown[] = [
      null,
      undefined,
      {},
      sparseRows,
      [null],
      [makePlaceRow({ id: '' })],
      [{ ...makePlaceRow({ id: 'r4' }), modelKey: undefined }],
      [{ ...makePlaceRow({ id: 'r5' }), address: 123 }],
      [{ ...makePlaceRow({ id: 'r6' }), lat: Number.NaN }],
      [{ ...makePlaceRow({ id: 'r7' }), lat: Number.POSITIVE_INFINITY }],
      [{ ...makePlaceRow({ id: 'r8' }), lng: '106.7' }],
      [{ ...makePlaceRow({ id: 'r9' }), sourceId: 42 }],
      [throwingRow],
      [writeOnlyRow],
    ];

    for (const badRows of badRowLists) {
      await assert.rejects(
        planPlaceMergesWith(makeMinimalClient(), {
          readRows: async () => badRows as PlaceIdentityRow[],
          logger: makeSilentLogger().logger,
        })
      );
    }
  });

  it('normalizes out-of-range coordinates to null with a warning and enforces MAX_PLACE_ROWS ceiling', async () => {
    assert.equal(MAX_PLACE_ROWS, 50_000);
    const { logger, warns } = makeSilentLogger();
    const survivor = makePlaceRow({
      id: 'coord-1',
      name: 'Coord Hotel',
      address: '15 Dong Khoi, Quan 1, Ho Chi Minh',
      provinceCode: 'hcm',
      lat: 95,
      lng: 185,
    });
    const dup = makePlaceRow({
      id: 'coord-2',
      name: 'Coord Hotel',
      address: '15 Dong Khoi, Quan 1, Ho Chi Minh',
      provinceCode: 'vn',
      lat: 10.77,
      lng: 106.7,
    });

    const report = await planPlaceMergesWith(makeMinimalClient(), {
      readRows: async () => [survivor, dup],
      logger,
    });

    assert.equal(report.scanned, 2);
    assert.equal(report.groups.length, 1);
    assert.equal(report.groups[0]!.survivor.lat, null);
    assert.equal(report.groups[0]!.survivor.lng, null);
    assert.ok(warns.some(w => w.event === 'place_merge.invalid_coordinate'));

    // Exceeding MAX_PLACE_ROWS fails closed instead of silently truncating in planPlaceDuplicateMerges.
    const oversizedRows = Array.from({ length: MAX_PLACE_ROWS + 1 }, (_, i) =>
      makePlaceRow({ id: `row-${i}` })
    );
    await assert.rejects(
      planPlaceMergesWith(makeMinimalClient(), {
        readRows: async () => oversizedRows,
        logger: makeSilentLogger().logger,
      }),
      /exceeds maximum length \(50000\)/
    );
  });

  it('rejects malformed plan and pair shapes including undefined keys (no RegExp.test(undefined))', async () => {
    const sparsePairs = new Array<PlaceMergePair>(2);
    sparsePairs[1] = makePair('place:a:1', 'place:b:1');

    const throwingPair = makePair('place:a:1', 'place:b:1') as unknown as Record<string, unknown>;
    Object.defineProperty(throwingPair, 'oldKey', {
      get() {
        throw new Error('oldKey boom');
      },
      enumerable: true,
    });

    const badPlans: unknown[] = [
      null,
      undefined,
      [],
      {},
      { groups: null, pairs: [], skipped: [] },
      { groups: [], pairs: null, skipped: [] },
      { groups: [], pairs: [], skipped: null },
      { groups: [], pairs: sparsePairs, skipped: [] },
      { groups: [], pairs: [null], skipped: [] },
      {
        groups: [],
        pairs: [
          { oldKey: undefined, newKey: 'place:b:1', oldSlug: 'a', newSlug: 'b', categoryId: 'c' },
        ],
        skipped: [],
      },
      {
        groups: [],
        pairs: [
          { oldKey: 'place:a:1', newKey: undefined, oldSlug: 'a', newSlug: 'b', categoryId: 'c' },
        ],
        skipped: [],
      },
      {
        groups: [],
        pairs: [
          { oldKey: 'place:a:1', newKey: 'place:b:1', oldSlug: 123, newSlug: 'b', categoryId: 'c' },
        ],
        skipped: [],
      },
      { groups: [], pairs: [throwingPair], skipped: [] },
      {
        groups: [{ identity: 'id', survivor: null, duplicates: [] }],
        pairs: [],
        skipped: [],
      },
      {
        groups: [],
        pairs: [],
        skipped: [{ identity: 'id', slugs: [123], reason: 'bad' }],
      },
      {
        groups: [],
        pairs: [],
        skipped: [{ identity: 'id', slugs: ['a'], reason: undefined }],
      },
    ];

    for (const badPlan of badPlans) {
      await assert.rejects(
        planPlaceMergesWith(makeMinimalClient(), {
          readRows: async () => [],
          planMerges: () => badPlan as PlaceMergePlan,
          logger: makeSilentLogger().logger,
        })
      );
    }
  });

  it('sanitizes control characters, ANSI escapes, lone surrogates, and secrets in logged output', async () => {
    const esc = String.fromCharCode(0x1b);
    const survivor = makePlaceRow({
      id: `surv-1\r\n${esc}[31mFAKE`,
      modelKey: 'place:hotel-ok:hcm-1',
      slug: `hotel-ok\r\n${esc}[31mINJECT${esc}[0m\uD800`,
      provinceCode: 'hcm\n\t',
    });
    const dup = makePlaceRow({
      id: 'dup-1',
      modelKey: 'place:hotel-ok:vn-1',
      slug: `dup-slug\u0000${esc}]0;title\u0007`,
      provinceCode: 'vn\r',
    });
    const { logger, infos, warns } = makeSilentLogger();

    const report = await planPlaceMergesWith(makeMinimalClient(), {
      readRows: async () => [survivor, dup],
      planMerges: () => ({
        groups: [{ identity: 'hotel|addr', survivor, duplicates: [dup] }],
        pairs: [
          {
            oldKey: dup.modelKey,
            newKey: survivor.modelKey,
            oldSlug: dup.slug,
            newSlug: survivor.slug,
            categoryId: dup.categoryId,
          },
        ],
        skipped: [
          {
            identity: 'skip|addr',
            slugs: [`skip-a\r\n${esc}[32m`, 'skip-b'],
            reason: `Bearer super_secret_token_12345\n${esc}[31mFAKE_LOG`,
          },
        ],
      }),
      logger,
    });

    assert.equal(report.scanned, 2);
    assert.equal(report.rekeyArgs.length, 1);
    const groupLog = infos.find(entry => entry.event === 'place_merge.group');
    assert.ok(groupLog);
    assert.ok(!/[\r\n\0]/.test(groupLog.message));
    assert.ok(!groupLog.message.includes(esc));
    assert.ok(!groupLog.message.includes('[31m'));
    assert.equal(groupLog.message.includes('\uD800'), false);
    assert.equal(typeof groupLog.meta?.survivor, 'string');
    assert.ok(!/[\r\n]/.test(String(groupLog.meta?.survivor)));

    const skipLog = warns.find(entry => entry.event === 'place_merge.skipped');
    assert.ok(skipLog);
    assert.ok(!/[\r\n\0]/.test(skipLog.message));
    assert.ok(!skipLog.message.includes(esc));
    assert.ok(!skipLog.message.includes('super_secret_token_12345'));
    assert.match(skipLog.message, /Bearer \[REDACTED\]/);
  });
});

describe('assertNoArgs hardening', () => {
  it('accepts an empty array and preserves /Unknown argument/ for ["--apply"] while sanitizing hostile args', () => {
    assert.doesNotThrow(() => assertNoArgs([]));
    assert.throws(() => assertNoArgs(['--apply']), /Unknown argument "--apply"/);
    assert.throws(
      () => assertNoArgs([`--token=${VALID_KEY}\r\nFAKE`]),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Unknown argument/);
        assert.ok(!err.message.includes(VALID_KEY));
        assert.ok(!/[\r\n]/.test(err.message));
        return true;
      }
    );
  });

  it('rejects non-array, array-like, subclass, own-__proto__, sparse, write-only, throwing, and non-string argv', () => {
    class ArgvSub extends Array<string> {}
    const sub = new ArgvSub();

    const ownProtoArgv: string[] = [];
    Object.defineProperty(ownProtoArgv, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    const sparse = new Array<string>(2);
    sparse[1] = '--apply';

    const hugeSparse = new Array<string>(10_000_000);

    const writeOnly: string[] = ['--apply'];
    Object.defineProperty(writeOnly, 0, { set() {}, enumerable: true, configurable: true });

    const throwing: string[] = ['--apply'];
    Object.defineProperty(throwing, 0, {
      get() {
        throw new Error('arg boom');
      },
      enumerable: true,
      configurable: true,
    });

    const throwingLengthProxy = new Proxy([] as string[], {
      get(_target, prop) {
        if (prop === 'length') throw new Error('length boom');
        return undefined;
      },
    });

    const { proxy: revoked, revoke } = Proxy.revocable([] as string[], {});
    revoke();

    for (const bad of [
      null,
      undefined,
      '--apply',
      42,
      { length: 0 },
      { 0: '--apply', length: 1 },
      sub,
      ownProtoArgv,
      sparse,
      hugeSparse,
      writeOnly,
      throwing,
      throwingLengthProxy,
      revoked,
      [123],
      [undefined],
    ]) {
      assert.throws(() => assertNoArgs(bad as unknown as readonly string[]));
    }
  });
});

describe('resolvePlanPlaceMergesEnv, createBoundedFetch, and createRateSupabaseClientFromEnv', () => {
  it('resolves valid primary, unset/empty fallback, loopback, and null-prototype env configs', () => {
    assert.deepEqual(
      resolvePlanPlaceMergesEnv({
        SUPABASE_URL: VALID_URL,
        SUPABASE_SECRET_KEY: VALID_KEY,
      }),
      { url: VALID_URL, host: 'example.supabase.co', key: VALID_KEY }
    );

    assert.deepEqual(
      resolvePlanPlaceMergesEnv({
        SUPABASE_URL: '',
        NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
        SUPABASE_SECRET_KEY: '',
        SUPABASE_KEY: makeTestJwt({ role: 'service_role' }),
      }),
      {
        url: 'http://127.0.0.1:54321',
        host: '127.0.0.1:54321',
        key: makeTestJwt({ role: 'service_role' }),
      }
    );

    const nullProto = Object.create(null) as Record<string, string | undefined>;
    nullProto.NEXT_PUBLIC_SUPABASE_URL = VALID_URL;
    nullProto.SUPABASE_KEY = VALID_KEY;
    assert.deepEqual(resolvePlanPlaceMergesEnv(nullProto), {
      url: VALID_URL,
      host: 'example.supabase.co',
      key: VALID_KEY,
    });
  });

  it('does not let a default parameter hide an explicitly passed undefined env', async () => {
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    process.env.SUPABASE_URL = VALID_URL;
    process.env.SUPABASE_SECRET_KEY = VALID_KEY;
    try {
      // Omitting env uses process.env.
      assert.equal(resolvePlanPlaceMergesEnv().url, VALID_URL);

      // Explicitly passing undefined MUST reject instead of falling back to process.env.
      assert.throws(
        () => resolvePlanPlaceMergesEnv(undefined),
        /Environment record must be a plain object/
      );
      await assert.rejects(
        createRateSupabaseClientFromEnv(undefined),
        /Environment record must be a plain object/
      );
    } finally {
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
      else process.env.SUPABASE_SECRET_KEY = prevKey;
    }
  });

  it('rejects whitespace-shadowing env fallback, whitespace, control chars, oversized, SSRF, and anon/publishable keys', () => {
    // Whitespace-only primary must be rejected rather than shadowing or falling back.
    assert.throws(
      () =>
        resolvePlanPlaceMergesEnv({
          SUPABASE_URL: '   ',
          NEXT_PUBLIC_SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: VALID_KEY,
        }),
      /whitespace/i
    );
    assert.throws(
      () =>
        resolvePlanPlaceMergesEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: '   ',
          SUPABASE_KEY: VALID_KEY,
        }),
      /whitespace/i
    );

    const { proxy: revoked, revoke } = Proxy.revocable(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      {}
    );
    revoke();
    const ownProtoEnv = JSON.parse(
      `{"__proto__":{},"SUPABASE_URL":"${VALID_URL}","SUPABASE_SECRET_KEY":"${VALID_KEY}"}`
    ) as unknown;
    const inheritedEnv = Object.create({
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_KEY,
    }) as Record<string, string | undefined>;
    const woEnv: Record<string, string | undefined> = { SUPABASE_URL: VALID_URL };
    Object.defineProperty(woEnv, 'SUPABASE_SECRET_KEY', { set() {}, enumerable: true });
    const thEnv: Record<string, string | undefined> = { SUPABASE_URL: VALID_URL };
    Object.defineProperty(thEnv, 'SUPABASE_SECRET_KEY', {
      get() {
        throw new Error('env boom');
      },
      enumerable: true,
    });

    for (const badEnv of [
      null,
      'env',
      42,
      [],
      new Date(),
      revoked,
      ownProtoEnv,
      inheritedEnv,
      woEnv,
      thEnv,
      {},
      { SUPABASE_URL: ` ${VALID_URL}`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: `${VALID_KEY} ` },
      { SUPABASE_URL: `${VALID_URL}\r\nX-Inject: 1`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: `${VALID_KEY}\n` },
      { SUPABASE_URL: '\t', NEXT_PUBLIC_SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: `${VALID_URL}\uD800`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: `${VALID_KEY}\uDC00` },
      { SUPABASE_URL: `${VALID_URL}/${'a'.repeat(2050)}`, SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'a'.repeat(4097) },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'key-with-é-non-ascii' },
      { SUPABASE_URL: 'http://example.supabase.co', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://user:pass@example.supabase.co', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://example.supabase.co?foo=1', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://169.254.169.254', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: 'https://metadata.google.internal', SUPABASE_SECRET_KEY: VALID_KEY },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: 'sb_publishable_fixture' },
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: makeTestJwt({ role: 'anon' }) },
      { SUPABASE_URL: 123, SUPABASE_SECRET_KEY: VALID_KEY },
    ]) {
      assert.throws(() =>
        resolvePlanPlaceMergesEnv(badEnv as unknown as Record<string, string | undefined>)
      );
    }
  });

  it('enforces bounded timeouts, caller abort propagation, and .unref() on timeout timers in createBoundedFetch', async () => {
    assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(MAX_FETCH_TIMEOUT_MS, 120_000);

    assert.throws(() => createBoundedFetch(null as unknown as typeof fetch));
    for (const badTimeout of [0, -0, -5, 1.5, Number.NaN, MAX_FETCH_TIMEOUT_MS + 1]) {
      assert.throws(() => createBoundedFetch(globalThis.fetch, badTimeout));
    }

    // Verify timer.unref() is called on every boundedFetch invocation.
    const originalSetTimeout = globalThis.setTimeout;
    let unrefCalledCount = 0;
    let sawHasRefFalse = false;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = originalSetTimeout(...args);
      const originalUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefCalledCount += 1;
        const result = originalUnref();
        if (typeof handle.hasRef === 'function' && handle.hasRef() === false) {
          sawHasRefFalse = true;
        }
        return result;
      };
      return handle;
    }) as typeof setTimeout;

    try {
      let observedSignal: AbortSignal | undefined;
      const okFetch = createBoundedFetch(async (_input, init) => {
        observedSignal = init?.signal ?? undefined;
        return new Response('ok', { status: 200 });
      }, 1000);
      const res = await okFetch('https://example.supabase.co/rest/v1/master_products');
      assert.equal(res.status, 200);
      assert.ok(observedSignal instanceof AbortSignal);
      assert.equal(observedSignal.aborted, false);
      assert.equal(unrefCalledCount, 1);
      assert.equal(sawHasRefFalse, true);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }

    // Hold a ref'd interval during .unref()'d timeout assertions so Node 22's test runner
    // cannot observe an empty event loop while fake fetches hold no active handles.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      // Timeout aborts a hanging fetch.
      let abortedOnTimeout = false;
      const hangingFetch = createBoundedFetch(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              abortedOnTimeout = true;
              reject(init.signal?.reason ?? new Error('aborted'));
            });
          }),
        25
      );
      await assert.rejects(
        hangingFetch('https://example.supabase.co/rest/v1/master_products'),
        /timed out after 25ms/
      );
      assert.equal(abortedOnTimeout, true);

      // Timeout still triggers even if baseFetch ignores init.signal.
      const ignoringFetch = createBoundedFetch(() => new Promise(() => {}), 25);
      await assert.rejects(
        ignoringFetch('https://example.supabase.co/rest/v1/master_products'),
        /timed out after 25ms/
      );

      // Timeout also covers a stalled response body after headers have already resolved.
      let bodyCancelled = false;
      const stalledBodyFetch = createBoundedFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial'));
              },
              cancel() {
                bodyCancelled = true;
              },
            }),
            { status: 200 }
          ),
        25
      );
      await assert.rejects(
        stalledBodyFetch('https://example.supabase.co/rest/v1/master_products'),
        /timed out after 25ms/
      );
      assert.equal(bodyCancelled, true);

      // Caller abort while response body is streaming cancels the stream and rejects.
      const bodyAbortController = new AbortController();
      let streamAbortedByCaller = false;
      const streamingFetch = createBoundedFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                streamAbortedByCaller = true;
              },
            }),
            { status: 200 }
          ),
        5000
      );
      const streamPromise = streamingFetch('https://example.supabase.co/rest/v1/master_products', {
        signal: bodyAbortController.signal,
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      bodyAbortController.abort(new Error('caller stopped body'));
      await assert.rejects(streamPromise, /caller stopped body/);
      assert.equal(streamAbortedByCaller, true);
    } finally {
      clearInterval(keepAlive);
    }

    // Caller AbortSignal propagates cleanly.
    const callerController = new AbortController();
    let seenCallerAbort = false;
    const abortableFetch = createBoundedFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            seenCallerAbort = true;
            reject(new Error('caller cancelled'));
          });
        }),
      5000
    );
    const reqPromise = abortableFetch('https://example.supabase.co/rest/v1/master_products', {
      signal: callerController.signal,
    });
    callerController.abort(new Error('stop'));
    await assert.rejects(reqPromise, /caller cancelled/);
    assert.equal(seenCallerAbort, true);

    // Invalid init and init.signal are rejected.
    await assert.rejects(
      createBoundedFetch(async () => new Response('ok'), 1000)(
        'https://example.supabase.co',
        'bad-init' as unknown as RequestInit
      ),
      /init must be an object/
    );
    await assert.rejects(
      createBoundedFetch(async () => new Response('ok'), 1000)('https://example.supabase.co', {
        signal: 'not-a-signal' as unknown as AbortSignal,
      }),
      /must be an AbortSignal/
    );
  });

  it('wires bounded fetch and non-persisting auth options in createRateSupabaseClientFromEnv', async () => {
    let capturedUrl = '';
    let capturedKey = '';
    let capturedOptions: unknown;
    let scopedName = '';
    const fakeScoped = { from: () => ({}) };

    const client = await createRateSupabaseClientFromEnv(
      { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
      (url, key, opts) => {
        capturedUrl = url;
        capturedKey = key;
        capturedOptions = opts;
        return {
          schema(name: string) {
            scopedName = name;
            return fakeScoped;
          },
        };
      },
      {
        fetch: async () => new Response('ok', { status: 200 }),
        timeoutMs: 5000,
      }
    );

    assert.equal(client, fakeScoped);
    assert.equal(capturedUrl, VALID_URL);
    assert.equal(capturedKey, VALID_KEY);
    assert.equal(scopedName, 'rate');
    const opts = capturedOptions as {
      auth: Record<string, unknown>;
      global: { fetch: unknown };
    };
    assert.deepEqual(opts.auth, {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    });
    assert.equal(typeof opts.global.fetch, 'function');

    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        'not-a-fn' as unknown as () => unknown
      ),
      /createClientFn must be a function/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({})
      ),
      /\.schema\(\) method/
    );
    await assert.rejects(
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: VALID_URL, SUPABASE_SECRET_KEY: VALID_KEY },
        () => ({ schema: () => ({}) })
      ),
      /\.schema\("rate"\) returned an invalid client/
    );
  });
});

describe('isDirectExecution, redactSecrets, and formatFatalErrorMessage', () => {
  it('redacts secrets, tokens, credentials, ANSI escapes, and control chars in fatal error logs', () => {
    assert.equal(redactSecrets('boom'), 'boom');
    const esc = String.fromCharCode(0x1b);
    const jwt = makeTestJwt({ role: 'service_role' });
    const raw = [
      `Authorization: Bearer ${jwt}`,
      `apikey=${VALID_KEY}`,
      `https://admin:supersecret@example.supabase.co/rest/v1?apikey=abc123456&x=1`,
      `custom=my-opaque-secret-token-999`,
      `${esc}[31mred${esc}[0m`,
      `line1\r\nline2\u0000\uD800`,
    ].join(' ');
    const cleaned = formatFatalErrorMessage(new Error(raw), {
      SUPABASE_SECRET_KEY: 'my-opaque-secret-token-999',
    });
    assert.ok(!cleaned.includes(jwt));
    assert.ok(!cleaned.includes(VALID_KEY));
    assert.ok(!cleaned.includes('supersecret'));
    assert.ok(!cleaned.includes('abc123456'));
    assert.ok(!cleaned.includes('my-opaque-secret-token-999'));
    assert.ok(!cleaned.includes(esc));
    assert.ok(!cleaned.includes('[31m'));
    assert.ok(!/[\r\n\0]/.test(cleaned));
    assert.equal(cleaned.includes('\uD800'), false);
    assert.match(cleaned, /\[REDACTED\]/);

    const hostileErr = new Error('ignored');
    Object.defineProperty(hostileErr, 'message', {
      get() {
        throw new Error('message getter boom');
      },
    });
    assert.equal(redactSecrets(hostileErr), 'unknown error');
  });

  it('guards isDirectExecution across direct paths, symlinks via realpathSync, and hostile inputs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-plan-merges-5548-'));
    try {
      const realFile = path.join(tmpDir, 'plan-place-merges.ts');
      const linkFile = path.join(tmpDir, 'plan-place-merges-symlink.ts');
      fs.writeFileSync(realFile, '// fixture\n', 'utf8');
      fs.symlinkSync(realFile, linkFile);

      const moduleUrl = pathToFileURL(realFile).href;
      assert.equal(isDirectExecution(['node', realFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', linkFile], moduleUrl), true);
      assert.equal(isDirectExecution(['node', path.join(tmpDir, 'other.ts')], moduleUrl), false);
      assert.equal(isDirectExecution(['node'], moduleUrl), false);
      assert.equal(isDirectExecution(undefined, moduleUrl), false);
      assert.equal(isDirectExecution(null, moduleUrl), false);
      assert.equal(isDirectExecution(['node', 'bad\npath'], moduleUrl), false);
      assert.equal(isDirectExecution(['node', 'bad\uD800path'], moduleUrl), false);
      assert.equal(isDirectExecution(['node', realFile], 'https://example.com/a.ts'), false);

      const sparse: string[] = [];
      sparse.length = 2;
      assert.equal(isDirectExecution(sparse, moduleUrl), false);

      const woArgv: string[] = ['node', realFile];
      Object.defineProperty(woArgv, 1, { set() {}, enumerable: true, configurable: true });
      assert.equal(isDirectExecution(woArgv, moduleUrl), false);

      const thArgv: string[] = ['node', realFile];
      Object.defineProperty(thArgv, 1, {
        get() {
          throw new Error('argv boom');
        },
        enumerable: true,
        configurable: true,
      });
      assert.equal(isDirectExecution(thArgv, moduleUrl), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
