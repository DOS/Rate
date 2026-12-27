import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RateDataUnavailableError } from '../../../lib/rate-api';
import {
  EXPERT_CITATION_COUNTS_LIMITS,
  buildCanonicalExpertCitationCountsCachePayload,
  getCachedExpertCitationCountsBatch,
  getPublishedExpertCitationCountsBatch,
  parseCachedExpertCitationCountsPayload,
  type ExpertCitationCountsBatchParams,
  type ExpertScoreOriginsBatchLike,
} from '../expert-citation-counts';

const ITEM_A = '1111aaaa-1111-4111-8111-1111aaaa5506';
const ITEM_B = '1111bbbb-1111-4111-8111-1111bbbb5507';
const MASTER_1 = '2222cccc-2222-4222-8222-2222cccc5501';
const MASTER_2 = '2222dddd-2222-4222-8222-2222dddd5502';
const MASTER_3 = '2222eeee-2222-4222-8222-2222eeee5503';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function makeUuid(prefixHex: string, index: number): string {
  const tail = index.toString(16).padStart(12, '0');
  return `${prefixHex}-1111-4111-8111-${tail}`;
}

function makeEmptyBatch(): ExpertScoreOriginsBatchLike {
  return {
    rowsByItemId: new Map(),
    rowsByMasterProductId: new Map(),
    countByMasterProductId: new Map(),
  };
}

describe('expert-citation-counts Wave 158 hardening (DOS/Rate#5506)', () => {
  it('keeps import server-only on line 1 untouched', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(
      join(dir, '..', 'expert-citation-counts.ts'),
      'utf8'
    );
    const firstLine = source.split('\n', 1)[0];
    assert.equal(firstLine, "import 'server-only';");
  });

  it('hardens sanitizeUuid against oversized strings, control chars, lone surrogates, and nil UUID', async () => {
    const captured: {
      itemIds?: readonly (string | null | undefined)[];
      masterProductIds?: readonly (string | null | undefined)[];
    } = {};

    const exactBoundary64 = `${' '.repeat(28)}${ITEM_A}`;
    assert.equal(exactBoundary64.length, 64);
    const overBoundary65 = `${' '.repeat(29)}${ITEM_B}`;
    assert.equal(overBoundary65.length, 65);

    await getPublishedExpertCitationCountsBatch(
      {
        itemIds: [
          exactBoundary64,
          overBoundary65,
          NIL_UUID,
          `  ${NIL_UUID.toUpperCase()}  `,
          `\u0000${ITEM_B}`,
          `${ITEM_B}\u0000`,
          `${ITEM_B.slice(0, 8)}\u0000${ITEM_B.slice(8)}`,
          `\n${ITEM_B}`,
          `${ITEM_B}\r`,
          `\t${ITEM_B}`,
          `${ITEM_B}\u001f`,
          `${ITEM_B}\u007f`,
          `\u0085${ITEM_B}`,
          `${ITEM_B}\u009f`,
          `\uD800${ITEM_B}`,
          `${ITEM_B}\uDC00`,
          `\uDC00\uD800${ITEM_B}`,
          '__proto__',
          'constructor',
          'prototype',
          'not-a-uuid',
          '',
          '   ',
          null,
          undefined,
          123 as unknown as string,
          new String(ITEM_B) as unknown as string,
        ],
        masterProductIds: [`  ${MASTER_1.toUpperCase()}  `],
      },
      {
        resolveBatch: async (args) => {
          captured.itemIds = args.itemIds;
          captured.masterProductIds = args.masterProductIds;
          return makeEmptyBatch();
        },
      }
    );

    assert.deepEqual(captured.itemIds, [ITEM_A]);
    assert.deepEqual(captured.masterProductIds, [MASTER_1]);
  });

  it('rejects non-plain params, prototype-delegated inherited props, write-only accessors, and throwing getters without crashing', async () => {
    let resolverCalls = 0;
    const countingDeps = {
      resolveBatch: async () => {
        resolverCalls += 1;
        return makeEmptyBatch();
      },
    };

    class CustomParams {
      itemIds = [ITEM_A];
    }
    const revoked = Proxy.revocable({ itemIds: [ITEM_A] }, {});
    revoked.revoke();

    const invalidParamsList: unknown[] = [
      null,
      undefined,
      'string',
      42,
      true,
      [ITEM_A],
      new Date(),
      new Map(),
      new CustomParams(),
      revoked.proxy,
      Object.create({
        itemIds: [ITEM_A],
        masterProductIds: [MASTER_1],
        itemMasterGroups: { [ITEM_A]: [MASTER_1] },
      }),
    ];

    for (const invalidParams of invalidParamsList) {
      const res = await getPublishedExpertCitationCountsBatch(
        invalidParams as ExpertCitationCountsBatchParams,
        countingDeps
      );
      assert.deepEqual(res, { byItemId: {}, byMasterProductId: {} });
    }
    assert.equal(resolverCalls, 0);

    // Hostile params with throwing getter + write-only accessor + valid single-read getter
    let getterReadCount = 0;
    const hostileParams = {} as Record<string, unknown>;
    Object.defineProperty(hostileParams, 'itemIds', {
      enumerable: true,
      get() {
        throw new Error('itemIds getter exploded');
      },
    });
    Object.defineProperty(hostileParams, 'itemMasterGroups', {
      enumerable: true,
      set() {
        // write-only accessor
      },
    });
    Object.defineProperty(hostileParams, 'masterProductIds', {
      enumerable: true,
      get() {
        getterReadCount += 1;
        return getterReadCount === 1 ? [MASTER_1] : [MASTER_2];
      },
    });

    let seenMasters: readonly (string | null | undefined)[] | undefined;
    await getPublishedExpertCitationCountsBatch(
      hostileParams as ExpertCitationCountsBatchParams,
      {
        resolveBatch: async (args) => {
          seenMasters = args.masterProductIds;
          return makeEmptyBatch();
        },
      }
    );

    assert.equal(
      getterReadCount,
      1,
      'valid own getter must be read at most once (no TOCTOU)'
    );
    assert.deepEqual(seenMasters, [MASTER_1]);
  });

  it('guards itemMasterGroups against prototype keys, throwing getters, write-only accessors, and merges case-variant keys', async () => {
    let forbiddenGetterCalled = false;
    const hostileGroups = JSON.parse(
      `{"__proto__":["${MASTER_3}"],"constructor":["${MASTER_3}"],"prototype":["${MASTER_3}"]}`
    ) as Record<string, unknown>;

    Object.defineProperty(hostileGroups, '__proto__', {
      enumerable: true,
      configurable: true,
      get() {
        forbiddenGetterCalled = true;
        throw new Error('__proto__ getter must never run');
      },
    });
    Object.defineProperty(hostileGroups, 'CONSTRUCTOR', {
      enumerable: true,
      configurable: true,
      get() {
        forbiddenGetterCalled = true;
        throw new Error('constructor getter must never run');
      },
    });
    Object.defineProperty(hostileGroups, 'Prototype', {
      enumerable: true,
      configurable: true,
      get() {
        forbiddenGetterCalled = true;
        throw new Error('prototype getter must never run');
      },
    });
    Object.defineProperty(hostileGroups, ITEM_B, {
      enumerable: true,
      get() {
        throw new Error('group getter exploded');
      },
    });
    const writeOnlyKey = makeUuid('33333333', 1);
    Object.defineProperty(hostileGroups, writeOnlyKey, {
      enumerable: true,
      set() {
        // write-only
      },
    });

    // Two keys normalizing to ITEM_A must merge rather than overwrite.
    hostileGroups[ITEM_A] = [MASTER_1];
    hostileGroups[`  ${ITEM_A.toUpperCase()}  `] = [MASTER_2];

    const captured: {
      itemIds?: readonly (string | null | undefined)[];
      masterProductIds?: readonly (string | null | undefined)[];
    } = {};

    const result = await getPublishedExpertCitationCountsBatch(
      {
        itemMasterGroups: hostileGroups as Record<string, readonly string[]>,
      },
      {
        resolveBatch: async (args) => {
          captured.itemIds = args.itemIds;
          captured.masterProductIds = args.masterProductIds;
          return {
            rowsByItemId: new Map(),
            rowsByMasterProductId: new Map([
              [MASTER_1, [{ id: 'r1' }]],
              [MASTER_2, [{ id: 'r2' }]],
            ]),
            countByMasterProductId: new Map([
              [MASTER_1, 1],
              [MASTER_2, 1],
            ]),
          };
        },
        countCitations: (rows) => (Array.isArray(rows) ? rows.length : 0),
      }
    );

    assert.equal(forbiddenGetterCalled, false);
    assert.deepEqual(captured.itemIds, [ITEM_A]);
    assert.deepEqual(captured.masterProductIds, [MASTER_1, MASTER_2]);
    assert.equal(result.byItemId[ITEM_A], 2);
    assert.equal(result.byMasterProductId[MASTER_1], 1);
    assert.equal(result.byMasterProductId[MASTER_2], 1);
    assert.equal(Object.hasOwn(result.byItemId, '__proto__'), false);
  });

  it('skips sparse holes, isolates Array.prototype pollution, catches throwing index getters, and enforces scan/group/UUID bounds', async () => {
    const sparse = new Array<string>(1_000_000);
    sparse[999_999] = ITEM_A;
    Object.defineProperty(sparse, 0, {
      enumerable: true,
      get() {
        throw new Error('throwing index 0');
      },
    });
    Object.defineProperty(sparse, 1, {
      enumerable: true,
      set() {
        // write-only index 1
      },
    });

    const prevArrayProto2 = Object.getOwnPropertyDescriptor(
      Array.prototype,
      '2'
    );
    const prevObjectProtoItemIds = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'itemIds'
    );
    try {
      Object.defineProperty(Array.prototype, '2', {
        value: ITEM_B,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'itemIds', {
        value: [ITEM_B],
        configurable: true,
        writable: true,
      });

      let seenItems: readonly (string | null | undefined)[] | undefined;
      await getPublishedExpertCitationCountsBatch(
        { itemIds: sparse },
        {
          resolveBatch: async (args) => {
            seenItems = args.itemIds;
            return makeEmptyBatch();
          },
        }
      );
      assert.deepEqual(seenItems, [ITEM_A]);

      // Empty object must NOT inherit polluted Object.prototype.itemIds
      let emptyCalled = false;
      const emptyRes = await getPublishedExpertCitationCountsBatch(
        {},
        {
          resolveBatch: async () => {
            emptyCalled = true;
            return makeEmptyBatch();
          },
        }
      );
      assert.equal(emptyCalled, false);
      assert.deepEqual(emptyRes, { byItemId: {}, byMasterProductId: {} });
    } finally {
      if (prevArrayProto2) {
        Object.defineProperty(Array.prototype, '2', prevArrayProto2);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)['2'];
      }
      if (prevObjectProtoItemIds) {
        Object.defineProperty(
          Object.prototype,
          'itemIds',
          prevObjectProtoItemIds
        );
      } else {
        delete (Object.prototype as unknown as Record<string, unknown>).itemIds;
      }
    }

    // Oversized array scan + group count + total UUID caps
    const hugeArray: string[] = [];
    for (
      let i = 0;
      i < EXPERT_CITATION_COUNTS_LIMITS.MAX_ARRAY_SCAN + 50;
      i += 1
    ) {
      hugeArray.push('not-a-uuid');
    }
    // Placed past MAX_ARRAY_SCAN so bounded scan stops before reaching it.
    hugeArray.push(ITEM_A);
    const beyondScanCanonical = buildCanonicalExpertCitationCountsCachePayload({
      itemIds: hugeArray,
    });
    assert.equal(beyondScanCanonical, null);

    // Group count bound (MAX_ITEM_MASTER_GROUPS = 500) + total UUID bound (MAX_TOTAL_UUIDS = 1,000)
    const manyGroups: Record<string, string[]> = {};
    for (
      let i = 1;
      i <= EXPERT_CITATION_COUNTS_LIMITS.MAX_ITEM_MASTER_GROUPS + 100;
      i += 1
    ) {
      manyGroups[makeUuid('aaaaaaaa', i)] = [makeUuid('bbbbbbbb', i)];
    }
    const extraMasters: string[] = [];
    for (let i = 1; i <= 800; i += 1) {
      extraMasters.push(makeUuid('cccccccc', i));
    }

    const boundedCanonical = buildCanonicalExpertCitationCountsCachePayload({
      masterProductIds: extraMasters,
      itemMasterGroups: manyGroups,
    });
    assert.ok(boundedCanonical !== null);
    const itemCount = boundedCanonical.canonicalPayload.itemIds?.length ?? 0;
    const masterCount =
      boundedCanonical.canonicalPayload.masterProductIds?.length ?? 0;
    const groupCount = Object.keys(
      boundedCanonical.canonicalPayload.itemMasterGroups ?? {}
    ).length;

    assert.equal(
      groupCount <= EXPERT_CITATION_COUNTS_LIMITS.MAX_ITEM_MASTER_GROUPS,
      true
    );
    assert.equal(itemCount <= EXPERT_CITATION_COUNTS_LIMITS.MAX_ITEM_IDS, true);
    assert.equal(
      masterCount <= EXPERT_CITATION_COUNTS_LIMITS.MAX_MASTER_PRODUCT_IDS,
      true
    );
    assert.equal(
      masterCount > 0,
      true,
      'oversized itemIds must not starve masterProductIds'
    );
    assert.equal(
      itemCount + masterCount <= EXPERT_CITATION_COUNTS_LIMITS.MAX_TOTAL_UUIDS,
      true
    );

    // Dense shared groups (100 items x 100 masters = 10,000 pairs) must stay within
    // MAX_GROUP_MASTER_PAIRS and round-trip safely through parseCachedExpertCitationCountsPayload.
    const sharedMasters = Array.from({ length: 100 }, (_, idx) =>
      makeUuid('dddddddd', idx + 1)
    );
    const denseGroups: Record<string, string[]> = {};
    for (let i = 1; i <= 100; i += 1) {
      denseGroups[makeUuid('eeeeeeee', i)] = sharedMasters;
    }
    const denseCanonical = buildCanonicalExpertCitationCountsCachePayload({
      itemMasterGroups: denseGroups,
    });
    assert.ok(denseCanonical !== null);
    assert.equal(
      denseCanonical.payloadJson.length <=
        EXPERT_CITATION_COUNTS_LIMITS.MAX_CANONICAL_PAYLOAD_JSON_BYTES,
      true
    );
    const denseParsed = parseCachedExpertCitationCountsPayload(
      denseCanonical.payloadJson
    );
    assert.deepEqual(
      buildCanonicalExpertCitationCountsCachePayload(denseParsed),
      denseCanonical
    );
  });

  it('fails closed on corrupt/malformed resolver batches, counts, and dependencies', async () => {
    const validParams: ExpertCitationCountsBatchParams = {
      itemIds: [ITEM_A],
      masterProductIds: [MASTER_1],
      itemMasterGroups: { [ITEM_A]: [MASTER_1] },
    };

    const spoofedMap = Object.create(Map.prototype) as Map<string, unknown[]>;
    const proxiedMap = new Proxy(new Map<string, unknown[]>(), {});
    const hostileProxyBatch = new Proxy(makeEmptyBatch(), {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error('hostile proxy get');
      },
      getPrototypeOf() {
        throw new Error('hostile proxy proto');
      },
    });
    const revokedBatch = Proxy.revocable(makeEmptyBatch(), {});
    revokedBatch.revoke();

    const batchWithOwnProto = JSON.parse(
      '{"__proto__":{"polluted":true}}'
    ) as Record<string, unknown>;
    batchWithOwnProto.rowsByItemId = new Map();
    batchWithOwnProto.rowsByMasterProductId = new Map();
    batchWithOwnProto.countByMasterProductId = new Map();

    const batchWithThrowingGetter: Record<string, unknown> = {
      rowsByMasterProductId: new Map(),
      countByMasterProductId: new Map(),
    };
    Object.defineProperty(batchWithThrowingGetter, 'rowsByItemId', {
      enumerable: true,
      get() {
        throw new Error('rowsByItemId boom');
      },
    });

    const batchWithWriteOnly: Record<string, unknown> = {
      rowsByMasterProductId: new Map(),
      countByMasterProductId: new Map(),
    };
    Object.defineProperty(batchWithWriteOnly, 'rowsByItemId', {
      enumerable: true,
      set() {
        // write-only
      },
    });

    const batchWithInheritedMaps = Object.create(makeEmptyBatch());

    const sparseBucket = new Array<unknown>(2);
    sparseBucket[1] = { id: 'cit-1' };

    const throwingBucket: unknown[] = [];
    Object.defineProperty(throwingBucket, 0, {
      enumerable: true,
      get() {
        throw new Error('bucket index boom');
      },
    });
    throwingBucket.length = 1;

    const writeOnlyBucket: unknown[] = [];
    Object.defineProperty(writeOnlyBucket, 0, {
      enumerable: true,
      set() {
        // write-only
      },
    });
    writeOnlyBucket.length = 1;

    const bucketWithOwnProto = [] as unknown[];
    Object.defineProperty(bucketWithOwnProto, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const corruptBatches: Array<{ label: string; value: unknown }> = [
      { label: 'null batch', value: null },
      { label: 'undefined batch', value: undefined },
      { label: 'primitive batch', value: 'bad' },
      { label: 'array batch', value: [] },
      { label: 'hostile throwing proxy batch', value: hostileProxyBatch },
      { label: 'batch with own __proto__', value: batchWithOwnProto },
      { label: 'batch with throwing getter', value: batchWithThrowingGetter },
      { label: 'batch with write-only accessor', value: batchWithWriteOnly },
      { label: 'batch with inherited Maps', value: batchWithInheritedMaps },
      {
        label: 'missing rowsByItemId',
        value: {
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'plain object instead of Map',
        value: {
          rowsByItemId: {},
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'spoofed Object.create(Map.prototype)',
        value: {
          rowsByItemId: spoofedMap,
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'proxied Map',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: proxiedMap,
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'non-array row bucket',
        value: {
          rowsByItemId: new Map([[ITEM_A, { not: 'array' }]]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'sparse row bucket',
        value: {
          rowsByItemId: new Map([[ITEM_A, sparseBucket]]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'throwing index getter in row bucket',
        value: {
          rowsByItemId: new Map([[ITEM_A, throwingBucket]]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'write-only index in row bucket',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map([[MASTER_1, writeOnlyBucket]]),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'row bucket with own __proto__',
        value: {
          rowsByItemId: new Map([[ITEM_A, bucketWithOwnProto]]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'oversized row bucket',
        value: {
          rowsByItemId: new Map([
            [
              ITEM_A,
              new Array(EXPERT_CITATION_COUNTS_LIMITS.MAX_ROWS_PER_BUCKET + 1),
            ],
          ]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'invalid UUID key in rowsByItemId',
        value: {
          rowsByItemId: new Map([['__proto__', []]]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'nil UUID key in rowsByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map([[NIL_UUID, []]]),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'control-char UUID key in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[`${MASTER_1}\u0000`, 1]]),
        },
      },
      {
        label: 'duplicate normalized UUID keys in rowsByItemId',
        value: {
          rowsByItemId: new Map([
            [ITEM_A, []],
            [ITEM_A.toUpperCase(), []],
          ]),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map(),
        },
      },
      {
        label: 'duplicate normalized UUID keys in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([
            [MASTER_1, 1],
            [MASTER_1.toUpperCase(), 2],
          ]),
        },
      },
      {
        label: 'zero count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[MASTER_1, 0]]),
        },
      },
      {
        label: 'negative zero count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[MASTER_1, -0]]),
        },
      },
      {
        label: 'negative count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[MASTER_1, -2]]),
        },
      },
      {
        label: 'float count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[MASTER_1, 1.5]]),
        },
      },
      {
        label: 'NaN count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([[MASTER_1, Number.NaN]]),
        },
      },
      {
        label: 'Infinity count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([
            [MASTER_1, Number.POSITIVE_INFINITY],
          ]),
        },
      },
      {
        label: 'string count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([
            [MASTER_1, '2' as unknown as number],
          ]),
        },
      },
      {
        label: 'unsafe integer count in countByMasterProductId',
        value: {
          rowsByItemId: new Map(),
          rowsByMasterProductId: new Map(),
          countByMasterProductId: new Map([
            [MASTER_1, Number.MAX_SAFE_INTEGER + 1],
          ]),
        },
      },
    ];

    for (const tc of corruptBatches) {
      await assert.rejects(
        () =>
          getPublishedExpertCitationCountsBatch(validParams, {
            resolveBatch: async () => tc.value as ExpertScoreOriginsBatchLike,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `expected fail-closed RateDataUnavailableError for ${tc.label}`
      );
    }

    // Revoked proxy returned from async resolveBatch still fails closed
    await assert.rejects(
      () =>
        getPublishedExpertCitationCountsBatch(validParams, {
          resolveBatch: async () =>
            revokedBatch.proxy as unknown as ExpertScoreOriginsBatchLike,
        }),
      (err: unknown) => err instanceof TypeError
    );

    // Pooled rows exceeding MAX_POOLED_ROWS_PER_ITEM (2,000) fails closed with
    // the real default counter instead of silently undercounting past 2,000 rows.
    const bigBucket = Array.from({ length: 1_100 }, (_, idx) => ({
      id: `row-${idx}`,
      source_id: `src-${idx}`,
      source_url: `https://example.com/review/${idx}`,
      status: 'published',
      expert_sources: {
        domain: 'example.com',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    }));
    await assert.rejects(
      () =>
        getPublishedExpertCitationCountsBatch(
          {
            itemMasterGroups: {
              [ITEM_A]: [MASTER_1, MASTER_2],
            },
          },
          {
            resolveBatch: async () => ({
              rowsByItemId: new Map(),
              rowsByMasterProductId: new Map([
                [MASTER_1, bigBucket],
                [MASTER_2, bigBucket],
              ]),
              countByMasterProductId: new Map(),
            }),
          }
        ),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // Invalid countCitations return values fail closed
    for (const badCount of [
      -1,
      -0,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '3' as unknown as number,
      null as unknown as number,
    ]) {
      await assert.rejects(
        () =>
          getPublishedExpertCitationCountsBatch(validParams, {
            resolveBatch: async () => makeEmptyBatch(),
            countCitations: () => badCount,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `expected fail-closed RateDataUnavailableError for bad countCitations=${String(badCount)}`
      );
    }

    // Hostile deps fail closed
    const badDepsList: unknown[] = [
      null,
      'bad',
      [],
      JSON.parse('{"__proto__":{"polluted":true}}'),
      { resolveBatch: 'not-a-fn' },
      { countCitations: 123 },
    ];
    for (const badDeps of badDepsList) {
      await assert.rejects(
        () =>
          getPublishedExpertCitationCountsBatch(
            validParams,
            badDeps as Record<string, never>
          ),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    }

    const throwingDeps = {} as Record<string, unknown>;
    Object.defineProperty(throwingDeps, 'resolveBatch', {
      enumerable: true,
      get() {
        throw new Error('deps getter boom');
      },
    });
    await assert.rejects(
      () =>
        getPublishedExpertCitationCountsBatch(
          validParams,
          throwingDeps as Record<string, never>
        ),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  });

  it('canonicalizes cache keys by merging groupItemIds and groupMasterIds and parses payloadJson safely', async () => {
    const fromGroupsOnly = buildCanonicalExpertCitationCountsCachePayload({
      itemMasterGroups: {
        [ITEM_A]: [MASTER_2, MASTER_1],
      },
    });
    const fromMergedRedundant = buildCanonicalExpertCitationCountsCachePayload({
      itemIds: [ITEM_A],
      masterProductIds: [MASTER_1, MASTER_2],
      itemMasterGroups: {
        [ITEM_A]: [MASTER_1, MASTER_2],
      },
    });
    const fromDirtyEquivalent = buildCanonicalExpertCitationCountsCachePayload({
      itemIds: [`  ${ITEM_A.toUpperCase()}  `, NIL_UUID, `${ITEM_B}\u0000`],
      masterProductIds: [MASTER_2.toUpperCase(), 'not-a-uuid'],
      itemMasterGroups: {
        [` ${ITEM_A.toUpperCase()} `]: [MASTER_2, MASTER_1, MASTER_1, NIL_UUID],
      },
    });

    assert.ok(fromGroupsOnly !== null);
    assert.ok(fromMergedRedundant !== null);
    assert.ok(fromDirtyEquivalent !== null);

    assert.equal(fromGroupsOnly.cacheKey, fromMergedRedundant.cacheKey);
    assert.equal(fromGroupsOnly.cacheKey, fromDirtyEquivalent.cacheKey);
    assert.equal(fromGroupsOnly.payloadJson, fromMergedRedundant.payloadJson);
    assert.equal(fromGroupsOnly.payloadJson, fromDirtyEquivalent.payloadJson);
    assert.deepEqual(fromGroupsOnly.canonicalPayload, {
      itemIds: [ITEM_A],
      masterProductIds: [MASTER_1, MASTER_2],
      itemMasterGroups: {
        [ITEM_A]: [MASTER_1, MASTER_2],
      },
    });

    // Idempotent round-trip through parseCachedExpertCitationCountsPayload
    const roundTripped = parseCachedExpertCitationCountsPayload(
      fromGroupsOnly.payloadJson
    );
    const reCanonical =
      buildCanonicalExpertCitationCountsCachePayload(roundTripped);
    assert.deepEqual(reCanonical, fromGroupsOnly);

    // Prototype-safe reviver strips __proto__, constructor, prototype at all depths
    const poisonedJson = JSON.stringify({
      itemIds: [ITEM_A],
      itemMasterGroups: {
        [ITEM_A]: [MASTER_1],
      },
    })
      .replace(
        '{"itemIds":',
        '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"itemIds":'
      )
      .replace(
        `"${ITEM_A}":[`,
        `"__proto__":["${MASTER_2}"],"constructor":["${MASTER_2}"],"prototype":["${MASTER_2}"],"${ITEM_A}":[`
      );

    const parsedSafe = parseCachedExpertCitationCountsPayload(poisonedJson);
    assert.equal(Object.hasOwn(parsedSafe, '__proto__'), false);
    assert.equal(Object.hasOwn(parsedSafe, 'constructor'), false);
    assert.equal(Object.hasOwn(parsedSafe, 'prototype'), false);
    assert.equal(
      Object.hasOwn(parsedSafe.itemMasterGroups ?? {}, '__proto__'),
      false
    );
    assert.equal(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined
    );
    assert.deepEqual(parsedSafe, {
      itemIds: [ITEM_A],
      itemMasterGroups: { [ITEM_A]: [MASTER_1] },
    });

    // Malformed payloadJson strings fail closed
    const badPayloads: unknown[] = [
      null,
      undefined,
      123,
      '',
      '{invalid json',
      'null',
      '[]',
      '"hello"',
      '42',
      '{"itemIds":"not-an-array"}',
      '{"masterProductIds":{}}',
      '{"itemMasterGroups":[]}',
      `{"itemMasterGroups":{"${ITEM_A}":"not-an-array"}}`,
      `{"itemIds":["${ITEM_A}"]}\n`,
      `{"itemIds":["${ITEM_A}\uD800"]}`,
      ' '.repeat(
        EXPERT_CITATION_COUNTS_LIMITS.MAX_CANONICAL_PAYLOAD_JSON_BYTES + 1
      ),
    ];

    for (const bad of badPayloads) {
      assert.throws(
        () => parseCachedExpertCitationCountsPayload(bad),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `expected fail-closed RateDataUnavailableError for bad payloadJson=${String(bad).slice(0, 40)}`
      );
    }
  });

  it('getCachedExpertCitationCountsBatch fails closed on upstream 5xx so withRateDataCache never caches poisoned empty counts', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://unit-test.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'unit-test-anon-key';
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'upstream outage' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          getCachedExpertCitationCountsBatch({
            itemMasterGroups: { [ITEM_A]: [MASTER_1] },
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // Empty/invalid input short-circuits cleanly without hitting upstream
      const empty = await getCachedExpertCitationCountsBatch({
        itemIds: [NIL_UUID, `${ITEM_A}\u0000`],
      });
      assert.deepEqual(empty, { byItemId: {}, byMasterProductId: {} });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevAnon === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  });

  it('normalizes uppercase UUID keys returned in valid resolver batch Maps and supports custom deps deterministically', async () => {
    const result = await getPublishedExpertCitationCountsBatch(
      {
        itemIds: [ITEM_A, ITEM_B],
        itemMasterGroups: {
          [ITEM_A]: [MASTER_1, MASTER_2],
        },
      },
      {
        resolveBatch: async () => ({
          rowsByItemId: new Map([
            [ITEM_A.toUpperCase(), [{ id: 'direct-1' }]],
            [ITEM_B, []],
          ]),
          rowsByMasterProductId: new Map([
            [MASTER_1.toUpperCase(), [{ id: 'm1-1' }, { id: 'm1-2' }]],
            [MASTER_2, [{ id: 'm2-1' }]],
          ]),
          countByMasterProductId: new Map([
            [MASTER_1.toUpperCase(), 2],
            [MASTER_2, 1],
          ]),
        }),
        countCitations: (rows) => (Array.isArray(rows) ? rows.length : 0),
      }
    );

    assert.deepEqual(result, {
      byItemId: { [ITEM_A]: 4 },
      byMasterProductId: { [MASTER_1]: 2, [MASTER_2]: 1 },
    });
  });
});
