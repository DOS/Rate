/**
 * DOS/Rate#5887 (Wave 187): hardening tests for `resolve-google-place-ids.ts`:
 * - Encoded PostgREST `.in()` URL length + key-count chunking (`chunkModelKeysForPostgrestIn`
 *   and end-to-end 65,536-char `--only` -> `createSupabasePlaceIdStore().listUnresolved(only)`).
 * - Backpressure-aware async `writeAuditLinesToStderr` draining 2,000+ audit lines without
 *   truncation, handling `EPIPE` / stream errors and sparse arrays cleanly.
 * - Trusted internal `> 10,000` partial-apply audit preservation vs external array cap at
 *   `MAX_AUDIT_ENTRIES = 10_000`.
 * - First-row (`written === 0`) and mid-apply `UNCONFIRMED` recovery lines, metadata-first
 *   summary under 600+ char upstream errors, `'cause' in err === false`, and custom-`env`
 *   secret redaction across both `PartialResolveApplyError` and non-partial throws.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  DB_IN_CHUNK_SIZE,
  GoogleStopError,
  MAX_AUDIT_ENTRIES,
  MAX_CLI_ARG_LENGTH,
  MAX_DB_IN_FILTER_ENCODED_CHARS,
  PartialResolveApplyError,
  chunkModelKeysForPostgrestIn,
  createResolveClient,
  createSupabasePlaceIdStore,
  extractPartialApplyAudit,
  formatErrorMessage,
  parseResolveArgs,
  redactSecrets,
  resolveGooglePlaceIds,
  runResolve,
  writeAuditLinesToStderr,
  type AuditWritableStream,
  type PlaceIdStore,
  type PlaceRow,
  type SearchCandidate,
  type SearchFn,
} from '../jobs/resolve-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';
const ID_C = 'ChIJLU7jZClu5kcR4PcOOO6p3I0';

const makeOpaqueToken = (...parts: string[]): string => parts.join('');
// Opaque custom-env tokens that do NOT match built-in regex prefixes (no AIza / sb_secret_ / JWT),
// proving redaction only succeeds when custom-env runSecrets are explicitly wired through.
const CUSTOM_URL = makeOpaqueToken('https://', 'opaque-tenant-w187', '.example.internal');
const CUSTOM_SUPA_SECRET = makeOpaqueToken('opaque_', 'supa_', 'cred_', 'w187_', '7711');
const CUSTOM_GOOGLE_SERVER_KEY = makeOpaqueToken('opaque_', 'gplaces_', 'srv_', 'w187_', '7722');
const CUSTOM_GOOGLE_API_KEY = makeOpaqueToken('opaque_', 'gplaces_', 'api_', 'w187_', '7733');
const CUSTOM_WORKER_PASS = makeOpaqueToken('opaque_', 'worker_', 'pass_', 'w187_', '7744');
const CUSTOM_PUB_KEY = makeOpaqueToken('opaque_', 'pub_', 'anon_', 'w187_', '7755');

function makePlace(modelKey: string, index = 0): PlaceRow {
  return {
    masterId: `id-${String(index).padStart(5, '0')}`,
    modelKey,
    name: `Place ${index}`,
    address: '1 Nguyen Hue, Quan 1',
    lat: 10.7769,
    lng: 106.7009,
  };
}

function makeFixedLengthKey(index: number, targetLength: number): string {
  const prefix = `place:b${String(index).padStart(4, '0')}:`;
  const padLen = targetLength - prefix.length;
  assert.ok(padLen >= 1, `targetLength ${targetLength} too short for prefix ${prefix}`);
  return `${prefix}${'a'.repeat(padLen)}`;
}

function makeDbRow(place: PlaceRow): Record<string, unknown> {
  return {
    master_id: place.masterId,
    address: place.address,
    geo_lat: place.lat,
    geo_lng: place.lng,
    google_place_id: null,
    master_products: {
      model_key: place.modelKey,
      name: place.name,
      status: 'published',
      entity_type: 'place',
    },
  };
}

function makeSupabaseClient(handlers: {
  readonly onSelect: (inKeys?: readonly string[]) => Promise<unknown> | unknown;
  readonly onUpdate?: (targetMasterId: string) => Promise<unknown> | unknown;
}): RateSupabaseClient {
  return {
    from() {
      let isUpdate = false;
      let targetMasterId = '';
      let inKeys: readonly string[] | undefined;
      const builder: Record<string, unknown> = {
        select: () => (isUpdate ? dispatchUpdate() : builder),
        is: () => builder,
        not: () => builder,
        eq: (col: string, val: unknown) => {
          if (col === 'master_id' && typeof val === 'string') targetMasterId = val;
          return builder;
        },
        order: () => builder,
        range: () => builder,
        in: (_col: string, vals: readonly unknown[]) => {
          inKeys = vals.map(v => String(v));
          return builder;
        },
        update: () => {
          isUpdate = true;
          return builder;
        },
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          Promise.resolve()
            .then(() => handlers.onSelect(inKeys))
            .then(resolve, reject);
        },
      };
      const dispatchUpdate = () => ({
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          Promise.resolve()
            .then(() =>
              handlers.onUpdate
                ? handlers.onUpdate(targetMasterId)
                : { data: [{ master_id: targetMasterId }], error: null, status: 200 }
            )
            .then(resolve, reject);
        },
      });
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

describe('resolve-google-place-ids Wave 187 hardening (DOS/Rate#5887)', () => {
  describe('encoded PostgREST .in() URL length and key-count chunking', () => {
    it('chunks an end-to-end 65,536-char --only fixture by encoded filter length and <= 100 keys', async () => {
      assert.equal(DB_IN_CHUNK_SIZE, 100);
      assert.equal(MAX_DB_IN_FILTER_ENCODED_CHARS, 4096);

      // Build an exact 65,536-char --only payload: 256 keys (255 chars each, last key 256 chars).
      const keys = Array.from({ length: 256 }, (_, i) =>
        makeFixedLengthKey(i, i === 255 ? 256 : 255)
      );
      const exactOnlyArg = keys.join(',');
      assert.equal(exactOnlyArg.length, MAX_CLI_ARG_LENGTH);

      const parsed = parseResolveArgs(['--only', exactOnlyArg]);
      assert.ok(parsed.only !== undefined);
      assert.equal(parsed.only.length, 256);

      const rowsByKey = new Map<string, Record<string, unknown>>();
      for (let i = 0; i < keys.length; i += 1) {
        const revIndex = keys.length - 1 - i;
        rowsByKey.set(keys[i]!, makeDbRow(makePlace(keys[i]!, revIndex)));
      }

      const recordedChunks: string[][] = [];
      const client = makeSupabaseClient({
        onSelect: inKeys => {
          assert.ok(inKeys !== undefined && inKeys.length > 0);
          recordedChunks.push([...inKeys]);
          return {
            data: inKeys.map(k => rowsByKey.get(k)!),
            error: null,
            status: 200,
          };
        },
      });

      const store = createSupabasePlaceIdStore(client);
      const unresolved = await store.listUnresolved(parsed.only);

      // 256 keys * ~260 encoded chars is ~67 KB; under a 4096-char budget each chunk holds <= 15
      // keys (>= 17 chunks), never producing ~26 KB 100-key filter URLs.
      assert.ok(
        recordedChunks.length >= 16,
        `expected >= 16 encoded-length chunks, got ${recordedChunks.length}`
      );
      for (const chunk of recordedChunks) {
        assert.ok(chunk.length >= 1 && chunk.length <= DB_IN_CHUNK_SIZE);
        const encodedPayload = chunk.map(k => encodeURIComponent(k)).join('%2C');
        assert.ok(
          encodedPayload.length <= MAX_DB_IN_FILTER_ENCODED_CHARS,
          `chunk encoded payload ${encodedPayload.length} exceeded ${MAX_DB_IN_FILTER_ENCODED_CHARS}`
        );
        const fullQueryParam = new URLSearchParams([
          ['master_products.model_key', `in.(${chunk.join(',')})`],
        ]).toString();
        assert.ok(
          fullQueryParam.length < 4300,
          `PostgREST query parameter grew too large: ${fullQueryParam.length}`
        );
      }

      assert.equal(unresolved.length, 256);
      assert.deepEqual(
        unresolved.map(r => r.masterId),
        [...unresolved.map(r => r.masterId)].sort()
      );
    });

    it('chunkModelKeysForPostgrestIn enforces key count, encoded budget, deduplication, and 1-key minimum', () => {
      // Short keys split at DB_IN_CHUNK_SIZE (100).
      const shortKeys = Array.from({ length: 205 }, (_, i) => `p:${i}`);
      const shortChunks = chunkModelKeysForPostgrestIn(shortKeys);
      assert.deepEqual(
        shortChunks.map(c => c.length),
        [100, 100, 5]
      );

      // Deduplicates while preserving first-seen order.
      const dupChunks = chunkModelKeysForPostgrestIn(['place:a', 'place:b', 'place:a', 'place:c']);
      assert.deepEqual(dupChunks, [['place:a', 'place:b', 'place:c']]);

      // Exact boundary: two keys whose encoded lengths + 3 ('%2C') equal maxEncodedChars fit;
      // one char less splits them into 2 chunks.
      const k1 = 'place:aa'; // encodeURIComponent -> 'place%3Aaa' (10 chars)
      const k2 = 'place:bb'; // encodeURIComponent -> 'place%3Abb' (10 chars)
      assert.equal(encodeURIComponent(k1).length, 10);
      assert.deepEqual(chunkModelKeysForPostgrestIn([k1, k2], 100, 23), [[k1, k2]]);
      assert.deepEqual(chunkModelKeysForPostgrestIn([k1, k2], 100, 22), [[k1], [k2]]);

      // Single oversized key still emits as a 1-key chunk (never drops or loops).
      const oversizedKey = `place:${'z'.repeat(5000)}`;
      assert.deepEqual(chunkModelKeysForPostgrestIn([oversizedKey, 'place:ok'], 100, 4096), [
        [oversizedKey],
        ['place:ok'],
      ]);

      // Lone surrogate does not throw URIError.
      const loneSurrogateChunks = chunkModelKeysForPostgrestIn(['place:\uD800bad', 'place:ok']);
      assert.deepEqual(loneSurrogateChunks, [['place:\uD800bad', 'place:ok']]);
    });
  });

  describe('backpressure-aware async writeAuditLinesToStderr', () => {
    it('drains 2,500 audit lines through a backpressured low-highWaterMark Writable without truncation', async () => {
      const totalLines = 2500;
      const lines = Array.from(
        { length: totalLines },
        (_, i) => `place:hcm:branch-${String(i + 1).padStart(5, '0')}  ${ID_A}`
      );
      const chunks: string[] = [];
      let backpressureEvents = 0;

      const slowSink = new Writable({
        highWaterMark: 1024,
        decodeStrings: false,
        write(chunk: string | Buffer, _enc, cb) {
          chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          setImmediate(cb);
        },
      });
      const origWrite = slowSink.write.bind(slowSink);
      slowSink.write = ((chunk: string, cb?: (error?: Error | null) => void): boolean => {
        const ok = cb ? origWrite(chunk, cb) : origWrite(chunk);
        if (!ok) backpressureEvents += 1;
        return ok;
      }) as typeof slowSink.write;

      await writeAuditLinesToStderr(lines, slowSink as unknown as AuditWritableStream);

      assert.ok(
        backpressureEvents > 0,
        `expected backpressure ('drain') events on 1 KiB HWM sink, got ${backpressureEvents}`
      );
      const expected = `written so far:\n${lines.map(l => `  ${l}\n`).join('')}`;
      assert.equal(chunks.join(''), expected);
    });

    it('handles EPIPE errors, synchronous write throws, stream close, and sparse/invalid inputs cleanly', async () => {
      // 1. EPIPE emitted asynchronously after first few writes.
      const emitter = new EventEmitter();
      let writes = 0;
      const epipeStream: AuditWritableStream = {
        write(_chunk, cb) {
          writes += 1;
          if (writes === 3) {
            const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
            process.nextTick(() => {
              emitter.emit('error', err);
              cb?.(err);
            });
            return false;
          }
          cb?.(null);
          return true;
        },
        on: (ev, fn) => emitter.on(ev, fn),
        once: (ev, fn) => emitter.once(ev, fn),
        off: (ev, fn) => emitter.off(ev, fn),
      };
      await assert.doesNotReject(
        writeAuditLinesToStderr(['line-1', 'line-2', 'line-3', 'line-4', 'line-5'], epipeStream)
      );

      // 2. Synchronous throw on write does not reject.
      const throwingEmitter = new EventEmitter();
      const throwingStream: AuditWritableStream = {
        write() {
          throw Object.assign(new Error('EPIPE sync'), { code: 'EPIPE' });
        },
        on: (ev, fn) => throwingEmitter.on(ev, fn),
        once: (ev, fn) => throwingEmitter.once(ev, fn),
        off: (ev, fn) => throwingEmitter.off(ev, fn),
      };
      await assert.doesNotReject(writeAuditLinesToStderr(['line-1'], throwingStream));

      // 3. Sparse array completes in O(populated) time.
      const sparse = new Array<string>(0xffff_ffff);
      sparse[0] = `place:hcm:first  ${ID_A}`;
      sparse[1_000_000] = `place:hcm:second  ${ID_B}`;
      const sparseChunks: string[] = [];
      const sink = new Writable({
        decodeStrings: false,
        write(chunk: string | Buffer, _enc, cb) {
          sparseChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          cb();
        },
      });
      await writeAuditLinesToStderr(sparse, sink);
      assert.equal(
        sparseChunks.join(''),
        `written so far:\n  place:hcm:first  ${ID_A}\n  place:hcm:second  ${ID_B}\n`
      );

      // 4. Empty / non-array / null stream inputs are no-ops.
      await assert.doesNotReject(writeAuditLinesToStderr([], sink));
      await assert.doesNotReject(
        writeAuditLinesToStderr('not-array' as unknown as readonly string[], sink)
      );
      await assert.doesNotReject(
        writeAuditLinesToStderr(['line-1'], null as unknown as AuditWritableStream)
      );
    });
  });

  describe('internal > 10,000 partial-apply audit preservation vs external array cap', () => {
    it('preserves all > 10,000 recovery lines from internal runResolve apply while keeping external arrays capped at 10,000', async () => {
      const total = MAX_AUDIT_ENTRIES + 25; // 10,025 places
      const places = Array.from({ length: total }, (_, i) =>
        makePlace(`place:hcm:p-${String(i + 1).padStart(5, '0')}`, i)
      );

      let writes = 0;
      const store: PlaceIdStore = {
        listUnresolved: async () => places,
        setPlaceId: async () => {
          writes += 1;
          if (writes === total) {
            throw new Error('connection terminated unexpectedly');
          }
          return true;
        },
      };
      const search: SearchFn = async p =>
        [{ id: ID_A, name: p.name, lat: p.lat, lng: p.lng }] satisfies SearchCandidate[];

      let caught: unknown;
      try {
        await runResolve(store, search, { apply: true, expect: total, maxCalls: total + 10 });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialResolveApplyError);
      assert.equal('cause' in caught, false);
      assert.equal(caught.writtenSoFar.length, total);
      assert.equal(caught.writtenSoFar[0], `place:hcm:p-00001  ${ID_A}`);
      assert.equal(caught.writtenSoFar[MAX_AUDIT_ENTRIES], `place:hcm:p-10001  ${ID_A}`);
      assert.equal(
        caught.writtenSoFar[total - 1],
        `UNCONFIRMED (write threw; verify DB): place:hcm:p-10025  ${ID_A}`
      );

      // extractPartialApplyAudit preserves all 10,025 trusted entries.
      const audit = extractPartialApplyAudit(caught, {});
      assert.ok(audit !== null);
      assert.equal(audit.writtenSoFar.length, total);
      assert.equal(audit.writtenSoFar[MAX_AUDIT_ENTRIES], `place:hcm:p-10001  ${ID_A}`);
      assert.equal(
        audit.writtenSoFar[total - 1],
        `UNCONFIRMED (write threw; verify DB): place:hcm:p-10025  ${ID_A}`
      );

      // formatErrorMessage preserves all 10,025 entries.
      const formatted = formatErrorMessage(caught, {});
      assert.ok(formatted.includes(`place:hcm:p-10001  ${ID_A}`));
      assert.ok(
        formatted.includes(`UNCONFIRMED (write threw; verify DB): place:hcm:p-10025  ${ID_A}`)
      );

      // Untrusted external array passed to constructor remains capped at MAX_AUDIT_ENTRIES (10,000).
      const externalOversized = Array.from(
        { length: total },
        (_, i) => `place:ext:k-${i}  ${ID_B}`
      );
      const externalErr = new PartialResolveApplyError('external oversized', externalOversized);
      assert.equal(externalErr.writtenSoFar.length, MAX_AUDIT_ENTRIES);
      const externalAudit = extractPartialApplyAudit(externalErr, {});
      assert.ok(externalAudit !== null);
      assert.equal(externalAudit.writtenSoFar.length, MAX_AUDIT_ENTRIES);

      // Tampering writtenSoFar on an internal PartialResolveApplyError falls back to the 10,000 cap.
      Object.defineProperty(caught, 'writtenSoFar', {
        enumerable: true,
        configurable: true,
        value: externalOversized,
      });
      const tamperedAudit = extractPartialApplyAudit(caught, {});
      assert.ok(tamperedAudit !== null);
      assert.equal(tamperedAudit.writtenSoFar.length, MAX_AUDIT_ENTRIES);
    });

    it('preserves > 10,000 internal audit lines through resolveGooglePlaceIds custom-env redaction', async () => {
      const total = MAX_AUDIT_ENTRIES + 15; // 10,015 places
      const places = Array.from({ length: total }, (_, i) =>
        makePlace(`place:hcm:q-${String(i + 1).padStart(5, '0')}`, i)
      );
      const customEnv: NodeJS.ProcessEnv = {
        SUPABASE_URL: CUSTOM_URL,
        SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
        GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
      };

      let page = 0;
      let updates = 0;
      const client = makeSupabaseClient({
        onSelect: () => {
          const start = page * 1000;
          page += 1;
          return {
            data: places.slice(start, start + 1000).map(makeDbRow),
            error: null,
            status: 200,
          };
        },
        onUpdate: targetMasterId => {
          updates += 1;
          if (updates === total) {
            throw new Error(`write failed at ${CUSTOM_URL} with ${CUSTOM_SUPA_SECRET}`);
          }
          return { data: [{ master_id: targetMasterId }], error: null, status: 200 };
        },
      });

      let caught: unknown;
      try {
        await resolveGooglePlaceIds(
          { apply: true, expect: total, maxCalls: total + 10 },
          customEnv,
          {
            createResolveClientFn: async () => ({ client, signOut: async () => undefined }),
            createSearchFn: () => async p => [{ id: ID_A, name: p.name, lat: p.lat, lng: p.lng }],
          }
        );
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialResolveApplyError);
      assert.equal('cause' in caught, false);
      assert.equal(caught.writtenSoFar.length, total);
      assert.equal(caught.summary.includes(CUSTOM_URL), false);
      assert.equal(caught.summary.includes(CUSTOM_SUPA_SECRET), false);
      assert.equal(
        caught.writtenSoFar[total - 1],
        `UNCONFIRMED (write threw; verify DB): place:hcm:q-10015  ${ID_A}`
      );
      const audit = extractPartialApplyAudit(caught, customEnv);
      assert.ok(audit !== null);
      assert.equal(audit.writtenSoFar.length, total);
    });
  });

  describe('UNCONFIRMED lines, metadata-first summary, no .cause, and custom-env redaction', () => {
    it('emits UNCONFIRMED line on first-row failure (written === 0) and mid-apply failure with no .cause', async () => {
      // 1. First-row failure (written === 0).
      const firstFailStore: PlaceIdStore = {
        listUnresolved: async () => [
          makePlace('place:hcm:first', 1),
          makePlace('place:hcm:second', 2),
        ],
        setPlaceId: async () => {
          throw new Error('ECONNRESET after commit');
        },
      };
      const search: SearchFn = async p => [
        {
          id: p.modelKey === 'place:hcm:first' ? ID_A : ID_B,
          name: p.name,
          lat: p.lat,
          lng: p.lng,
        },
      ];

      let caughtFirst: unknown;
      try {
        await runResolve(firstFailStore, search, { apply: true, expect: 2, maxCalls: 10 });
      } catch (err) {
        caughtFirst = err;
      }

      assert.ok(caughtFirst instanceof PartialResolveApplyError);
      assert.equal('cause' in caughtFirst, false);
      assert.equal(caughtFirst.cause, undefined);
      assert.equal(
        caughtFirst.summary,
        'after 0 of 2 place(s) written; stopped at place:hcm:first: ECONNRESET after commit'
      );
      assert.deepEqual(caughtFirst.writtenSoFar, [
        `UNCONFIRMED (write threw; verify DB): place:hcm:first  ${ID_A}`,
      ]);

      const stderrChunks: string[] = [];
      const sink = new Writable({
        decodeStrings: false,
        write(chunk: string | Buffer, _enc, cb) {
          stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          cb();
        },
      });
      await writeAuditLinesToStderr(caughtFirst.writtenSoFar, sink);
      assert.equal(
        stderrChunks.join(''),
        `written so far:\n  UNCONFIRMED (write threw; verify DB): place:hcm:first  ${ID_A}\n`
      );

      // 2. Mid-apply failure appends UNCONFIRMED after confirmed rows.
      let writes = 0;
      const midFailStore: PlaceIdStore = {
        listUnresolved: async () => [
          makePlace('place:hcm:alpha', 1),
          makePlace('place:hcm:beta', 2),
          makePlace('place:hcm:gamma', 3),
        ],
        setPlaceId: async () => {
          writes += 1;
          if (writes === 2) throw new Error('upstream 504 gateway timeout');
          return true;
        },
      };
      const midSearch: SearchFn = async p => [
        {
          id:
            p.modelKey === 'place:hcm:alpha' ? ID_A : p.modelKey === 'place:hcm:beta' ? ID_B : ID_C,
          name: p.name,
          lat: p.lat,
          lng: p.lng,
        },
      ];

      let caughtMid: unknown;
      try {
        await runResolve(midFailStore, midSearch, { apply: true, expect: 3, maxCalls: 10 });
      } catch (err) {
        caughtMid = err;
      }

      assert.ok(caughtMid instanceof PartialResolveApplyError);
      assert.equal('cause' in caughtMid, false);
      assert.deepEqual(caughtMid.writtenSoFar, [
        `place:hcm:alpha  ${ID_A}`,
        `UNCONFIRMED (write threw; verify DB): place:hcm:beta  ${ID_B}`,
      ]);
    });

    it('preserves metadata-first summary under 500-char cap when upstream error is 600+ chars', async () => {
      const longNoise = 'upstream-detail-'.repeat(40); // 640 chars
      assert.ok(longNoise.length >= 600);

      let writes = 0;
      const store: PlaceIdStore = {
        listUnresolved: async () => [
          makePlace('place:hcm:row-01', 1),
          makePlace('place:hcm:row-02-long-key', 2),
        ],
        setPlaceId: async () => {
          writes += 1;
          if (writes === 2) throw new Error(longNoise);
          return true;
        },
      };
      const search: SearchFn = async p => [{ id: ID_C, name: p.name, lat: p.lat, lng: p.lng }];

      let caught: unknown;
      try {
        await runResolve(store, search, { apply: true, expect: 2, maxCalls: 10 });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialResolveApplyError);
      assert.equal('cause' in caught, false);
      assert.ok(
        caught.summary.length <= 500,
        `summary must be <= 500 chars, got ${caught.summary.length}`
      );
      assert.ok(
        caught.summary.startsWith(
          'after 1 of 2 place(s) written; stopped at place:hcm:row-02-long-key: '
        ),
        `expected metadata-first summary, got: ${caught.summary}`
      );

      const audit = extractPartialApplyAudit(caught, {});
      assert.ok(audit !== null);
      assert.ok(audit.summary.length <= 500);
      assert.ok(
        audit.summary.startsWith(
          'after 1 of 2 place(s) written; stopped at place:hcm:row-02-long-key: '
        )
      );

      const formatted = formatErrorMessage(caught, {});
      assert.ok(
        formatted.startsWith(
          'after 1 of 2 place(s) written; stopped at place:hcm:row-02-long-key: '
        )
      );
      assert.ok(
        formatted.includes(
          `UNCONFIRMED (write threw; verify DB): place:hcm:row-02-long-key  ${ID_C}`
        )
      );
    });

    it('redacts custom-env secrets absent from process.env on PartialResolveApplyError without leaking .cause', async () => {
      assert.equal(process.env.SUPABASE_URL === CUSTOM_URL, false);
      assert.equal(process.env.SUPABASE_SECRET_KEY === CUSTOM_SUPA_SECRET, false);
      assert.equal(process.env.GOOGLE_PLACES_SERVER_KEY === CUSTOM_GOOGLE_SERVER_KEY, false);
      assert.equal(process.env.GOOGLE_PLACES_API_KEY === CUSTOM_GOOGLE_API_KEY, false);
      assert.equal(process.env.RATE_WORKER_PASSWORD === CUSTOM_WORKER_PASS, false);

      const customEnv: NodeJS.ProcessEnv = {
        SUPABASE_URL: CUSTOM_URL,
        SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
        GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
        GOOGLE_PLACES_API_KEY: CUSTOM_GOOGLE_API_KEY,
        RATE_WORKER_PASSWORD: CUSTOM_WORKER_PASS,
        SUPABASE_PUBLISHABLE_KEY: CUSTOM_PUB_KEY,
      };
      const allSecrets = [
        CUSTOM_URL,
        CUSTOM_SUPA_SECRET,
        CUSTOM_GOOGLE_SERVER_KEY,
        CUSTOM_GOOGLE_API_KEY,
        CUSTOM_WORKER_PASS,
        CUSTOM_PUB_KEY,
      ];
      const places = [makePlace('place:hcm:one', 1), makePlace('place:hcm:two', 2)];

      for (const mode of ['thrown-error', 'postgrest-envelope-near-500'] as const) {
        let updates = 0;
        let signOutCalls = 0;
        const client = makeSupabaseClient({
          onSelect: () => ({ data: places.map(makeDbRow), error: null, status: 200 }),
          onUpdate: targetMasterId => {
            updates += 1;
            if (updates === 2) {
              if (mode === 'thrown-error') {
                throw new Error(
                  `write blew up targeting ${CUSTOM_URL} using ${CUSTOM_SUPA_SECRET}, ${CUSTOM_GOOGLE_SERVER_KEY}, ${CUSTOM_GOOGLE_API_KEY}, ${CUSTOM_WORKER_PASS}, ${CUSTOM_PUB_KEY}`
                );
              }
              return {
                data: null,
                error: {
                  message: `${'x'.repeat(460)} ${CUSTOM_URL} ${CUSTOM_SUPA_SECRET} ${CUSTOM_GOOGLE_SERVER_KEY} ${CUSTOM_GOOGLE_API_KEY} ${CUSTOM_WORKER_PASS} ${CUSTOM_PUB_KEY}`,
                },
                status: 500,
              };
            }
            return { data: [{ master_id: targetMasterId }], error: null, status: 200 };
          },
        });

        let caught: unknown;
        try {
          await resolveGooglePlaceIds({ apply: true, expect: 2, maxCalls: 10 }, customEnv, {
            createResolveClientFn: async () => ({
              client,
              signOut: async () => {
                signOutCalls += 1;
              },
            }),
            createSearchFn: () => async p => [{ id: ID_C, name: p.name, lat: p.lat, lng: p.lng }],
          });
        } catch (err) {
          caught = err;
        }

        assert.equal(signOutCalls, 1, `mode=${mode}: signOut must run in finally`);
        assert.ok(caught instanceof PartialResolveApplyError, `mode=${mode}`);
        const partialErr: PartialResolveApplyError = caught;
        assert.equal('cause' in partialErr, false, `mode=${mode}: must not attach raw .cause`);
        assert.equal(partialErr.cause, undefined, `mode=${mode}: .cause must be undefined`);
        assert.ok(
          partialErr.summary.startsWith('after 1 of 2 place(s) written; stopped at place:hcm:two: ')
        );
        assert.deepEqual(partialErr.writtenSoFar, [
          `place:hcm:one  ${ID_C}`,
          `UNCONFIRMED (write threw; verify DB): place:hcm:two  ${ID_C}`,
        ]);

        for (const secret of allSecrets) {
          assert.equal(partialErr.message.includes(secret), false, `mode=${mode}: .message leaked`);
          assert.equal(partialErr.summary.includes(secret), false, `mode=${mode}: .summary leaked`);
          for (const auditLine of partialErr.writtenSoFar) {
            assert.equal(auditLine.includes(secret), false, `mode=${mode}: .writtenSoFar leaked`);
          }
        }
        assert.equal(
          partialErr.summary.includes('opaque_supa_'),
          false,
          `mode=${mode}: partial leak`
        );
        assert.equal(
          partialErr.summary.includes('opaque_gplaces_'),
          false,
          `mode=${mode}: partial leak`
        );
      }
    });

    it('redacts custom-env secrets on all non-PartialResolveApplyError throws and dry-run plan reasons', async () => {
      const customEnv: NodeJS.ProcessEnv = {
        SUPABASE_URL: CUSTOM_URL,
        SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
        GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
        GOOGLE_PLACES_API_KEY: CUSTOM_GOOGLE_API_KEY,
        RATE_WORKER_PASSWORD: CUSTOM_WORKER_PASS,
        SUPABASE_PUBLISHABLE_KEY: CUSTOM_PUB_KEY,
      };
      const allSecrets = [
        CUSTOM_URL,
        CUSTOM_SUPA_SECRET,
        CUSTOM_GOOGLE_SERVER_KEY,
        CUSTOM_GOOGLE_API_KEY,
        CUSTOM_WORKER_PASS,
        CUSTOM_PUB_KEY,
      ];
      const secretBlob = `host=${CUSTOM_URL} db=${CUSTOM_SUPA_SECRET} srv=${CUSTOM_GOOGLE_SERVER_KEY} api=${CUSTOM_GOOGLE_API_KEY} pw=${CUSTOM_WORKER_PASS} pub=${CUSTOM_PUB_KEY}`;

      const assertRedactedNonPartial = (err: unknown, label: string): boolean => {
        assert.ok(err instanceof Error, `${label}: must throw Error`);
        assert.equal(
          err instanceof PartialResolveApplyError,
          false,
          `${label}: must not be PartialResolveApplyError`
        );
        assert.equal('cause' in err, false, `${label}: must not attach raw .cause`);
        assert.equal(err.cause, undefined, `${label}: .cause must be undefined`);
        assert.match(err.message, /\[REDACTED\]/, `${label}: expected redaction marker`);
        for (const secret of allSecrets) {
          assert.equal(err.message.includes(secret), false, `${label}: leaked secret`);
        }
        return true;
      };

      // 1. createResolveClientFn throws with custom-env secrets.
      await assert.rejects(
        resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
          createResolveClientFn: async () => {
            throw new Error(`client init failed ${secretBlob}`);
          },
          createSearchFn: () => async () => [],
        }),
        err => assertRedactedNonPartial(err, 'createResolveClientFn throw')
      );

      // 2. Store listUnresolved throws Error containing custom-env secrets.
      await assert.rejects(
        resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
          createResolveClientFn: async () => ({
            client: makeSupabaseClient({
              onSelect: () => {
                throw new Error(`select failed ${secretBlob}`);
              },
            }),
            signOut: async () => undefined,
          }),
          createSearchFn: () => async () => [],
        }),
        err => assertRedactedNonPartial(err, 'store listUnresolved throw')
      );

      // 3. Store listUnresolved returns PostgREST error envelope containing custom-env secrets.
      await assert.rejects(
        resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
          createResolveClientFn: async () => ({
            client: makeSupabaseClient({
              onSelect: () => ({
                data: null,
                error: { message: `postgrest down ${secretBlob}` },
                status: 503,
              }),
            }),
            signOut: async () => undefined,
          }),
          createSearchFn: () => async () => [],
        }),
        err => assertRedactedNonPartial(err, 'store PostgREST envelope error')
      );

      // 4. GoogleStopError during planResolve under --apply.
      await assert.rejects(
        resolveGooglePlaceIds({ apply: true, expect: 1, maxCalls: 10 }, customEnv, {
          createResolveClientFn: async () => ({
            client: makeSupabaseClient({
              onSelect: () => ({
                data: [makeDbRow(makePlace('place:hcm:stop', 1))],
                error: null,
                status: 200,
              }),
            }),
            signOut: async () => undefined,
          }),
          createSearchFn: () => async () => {
            throw new GoogleStopError(`Google 403 denied ${secretBlob}`);
          },
        }),
        err => assertRedactedNonPartial(err, 'planResolve GoogleStopError apply throw')
      );

      // 5. createSearchFn factory throws with custom-env secrets.
      await assert.rejects(
        resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
          createResolveClientFn: async () => ({
            client: makeSupabaseClient({
              onSelect: () => ({ data: [], error: null, status: 200 }),
            }),
            signOut: async () => undefined,
          }),
          createSearchFn: () => {
            throw new Error(`search factory failed ${secretBlob}`);
          },
        }),
        err => assertRedactedNonPartial(err, 'createSearchFn throw')
      );

      // 6. Dry-run per-place failure and GoogleStopError redact custom-env secrets in plan output.
      const dryFailed = await resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createResolveClientFn: async () => ({
          client: makeSupabaseClient({
            onSelect: () => ({
              data: [makeDbRow(makePlace('place:hcm:dryfail', 1))],
              error: null,
              status: 200,
            }),
          }),
          signOut: async () => undefined,
        }),
        createSearchFn: () => async () => {
          throw new Error(`per-place failure ${secretBlob}`);
        },
      });
      assert.equal(dryFailed.plan.failed.length, 1);
      for (const secret of allSecrets) {
        assert.equal(dryFailed.plan.failed[0]!.reason.includes(secret), false);
      }

      const dryStopped = await resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createResolveClientFn: async () => ({
          client: makeSupabaseClient({
            onSelect: () => ({
              data: [makeDbRow(makePlace('place:hcm:drystop', 1))],
              error: null,
              status: 200,
            }),
          }),
          signOut: async () => undefined,
        }),
        createSearchFn: () => async () => {
          throw new GoogleStopError(`stopped early ${secretBlob}`);
        },
      });
      assert.ok(dryStopped.plan.stoppedEarly !== null);
      for (const secret of allSecrets) {
        assert.equal(dryStopped.plan.stoppedEarly.includes(secret), false);
      }
    });

    it('snapshots getter-backed env once so toggling credentials cannot bypass runSecrets redaction (DOS/Rate#5911)', async () => {
      const FIRST_SUPA_SECRET = makeOpaqueToken('opaque_', 'toctou_', 'first_', '5911');
      const SECOND_SUPA_SECRET = makeOpaqueToken('opaque_', 'toctou_', 'second_', '5911');
      const FIRST_URL = makeOpaqueToken('https://', 'opaque-first-5911', '.example.internal/');
      const SECOND_URL = makeOpaqueToken('https://', 'opaque-second-5911', '.example.internal/');
      const FIRST_GOOGLE_KEY = makeOpaqueToken('opaque_', 'gkey_', 'first_', '5911');
      const SECOND_GOOGLE_KEY = makeOpaqueToken('opaque_', 'gkey_', 'second_', '5911');
      const FIRST_WORKER_PW = makeOpaqueToken('opaque_', 'wpw_', 'first_', '5911');
      const SECOND_WORKER_PW = makeOpaqueToken('opaque_', 'wpw_', 'second_', '5911');

      const makeTogglingEnv = () => {
        const counts = {
          SUPABASE_SECRET_KEY: 0,
          SUPABASE_URL: 0,
          GOOGLE_PLACES_SERVER_KEY: 0,
          RATE_WORKER_PASSWORD: 0,
        };
        const env: Record<string, unknown> = {};
        const defineToggle = (key: keyof typeof counts, firstVal: string, secondVal: string) => {
          Object.defineProperty(env, key, {
            enumerable: true,
            configurable: true,
            get() {
              counts[key] += 1;
              return counts[key] === 1 ? firstVal : secondVal;
            },
          });
        };
        defineToggle('SUPABASE_SECRET_KEY', FIRST_SUPA_SECRET, SECOND_SUPA_SECRET);
        defineToggle('SUPABASE_URL', FIRST_URL, SECOND_URL);
        defineToggle('GOOGLE_PLACES_SERVER_KEY', FIRST_GOOGLE_KEY, SECOND_GOOGLE_KEY);
        defineToggle('RATE_WORKER_PASSWORD', FIRST_WORKER_PW, SECOND_WORKER_PW);
        return { env: env as NodeJS.ProcessEnv, counts };
      };

      // 1. Injected clientFactory throws its received opaque credentials from the env snapshot.
      const { env: env1, counts: counts1 } = makeTogglingEnv();
      let seenProto: unknown = Symbol('unset');
      let seenFrozen = false;
      let seenCreds: Record<string, string | undefined> = {};

      await assert.rejects(
        resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, env1, {
          createResolveClientFn: async receivedEnv => {
            seenProto = Object.getPrototypeOf(receivedEnv);
            seenFrozen = Object.isFrozen(receivedEnv);
            seenCreds = {
              SUPABASE_SECRET_KEY: receivedEnv.SUPABASE_SECRET_KEY,
              SUPABASE_URL: receivedEnv.SUPABASE_URL,
              GOOGLE_PLACES_SERVER_KEY: receivedEnv.GOOGLE_PLACES_SERVER_KEY,
              RATE_WORKER_PASSWORD: receivedEnv.RATE_WORKER_PASSWORD,
            };
            const normalizedUrl = (receivedEnv.SUPABASE_URL ?? '').replace(/\/+$/, '');
            throw new Error(
              `clientFactory boom cred=${receivedEnv.SUPABASE_SECRET_KEY} url=${normalizedUrl} gkey=${receivedEnv.GOOGLE_PLACES_SERVER_KEY} pw=${receivedEnv.RATE_WORKER_PASSWORD}`
            );
          },
          createSearchFn: () => async () => [],
        }),
        err => {
          assert.ok(err instanceof Error);
          assert.equal('cause' in err, false);
          assert.match(err.message, /\[REDACTED\]/);
          for (const secret of [
            FIRST_SUPA_SECRET,
            SECOND_SUPA_SECRET,
            FIRST_URL,
            FIRST_URL.replace(/\/+$/, ''),
            SECOND_URL,
            FIRST_GOOGLE_KEY,
            SECOND_GOOGLE_KEY,
            FIRST_WORKER_PW,
            SECOND_WORKER_PW,
          ]) {
            assert.equal(err.message.includes(secret), false, `leaked ${secret}`);
          }
          return true;
        }
      );

      assert.equal(seenProto, null, 'forwarded env snapshot must be null-prototype');
      assert.equal(seenFrozen, true, 'forwarded env snapshot must be frozen');
      assert.deepEqual(seenCreds, {
        SUPABASE_SECRET_KEY: FIRST_SUPA_SECRET,
        SUPABASE_URL: FIRST_URL,
        GOOGLE_PLACES_SERVER_KEY: FIRST_GOOGLE_KEY,
        RATE_WORKER_PASSWORD: FIRST_WORKER_PW,
      });
      assert.deepEqual(counts1, {
        SUPABASE_SECRET_KEY: 1,
        SUPABASE_URL: 1,
        GOOGLE_PLACES_SERVER_KEY: 1,
        RATE_WORKER_PASSWORD: 1,
      });

      // 2. Downstream partial-apply DB write throw with toggling env still reads each getter once
      // and redacts 100% of credentials in PartialResolveApplyError.
      const { env: env2, counts: counts2 } = makeTogglingEnv();
      let caughtPartial: unknown;
      try {
        await resolveGooglePlaceIds({ apply: true, expect: 1, maxCalls: 10 }, env2, {
          createResolveClientFn: async receivedEnv => ({
            client: makeSupabaseClient({
              onSelect: () => ({
                data: [makeDbRow(makePlace('place:hcm:toctou', 1))],
                error: null,
                status: 200,
              }),
              onUpdate: () => {
                throw new Error(
                  `write boom cred=${receivedEnv.SUPABASE_SECRET_KEY} url=${receivedEnv.SUPABASE_URL} gkey=${receivedEnv.GOOGLE_PLACES_SERVER_KEY}`
                );
              },
            }),
            signOut: async () => undefined,
          }),
          createSearchFn: () => async p => [{ id: ID_A, name: p.name, lat: p.lat, lng: p.lng }],
        });
      } catch (err) {
        caughtPartial = err;
      }

      assert.ok(caughtPartial instanceof PartialResolveApplyError);
      assert.equal('cause' in caughtPartial, false);
      assert.match(caughtPartial.summary, /\[REDACTED\]/);
      for (const secret of [
        FIRST_SUPA_SECRET,
        SECOND_SUPA_SECRET,
        FIRST_URL,
        SECOND_URL,
        FIRST_GOOGLE_KEY,
        SECOND_GOOGLE_KEY,
      ]) {
        assert.equal(caughtPartial.message.includes(secret), false);
        assert.equal(caughtPartial.summary.includes(secret), false);
      }
      assert.deepEqual(counts2, {
        SUPABASE_SECRET_KEY: 1,
        SUPABASE_URL: 1,
        GOOGLE_PLACES_SERVER_KEY: 1,
        RATE_WORKER_PASSWORD: 1,
      });

      // 3. Direct createResolveClient with toggling getter also reads once and redacts on throw.
      const { env: env3, counts: counts3 } = makeTogglingEnv();
      await assert.rejects(
        createResolveClient(env3, {
          createSecretClientFn: async forwardedEnv => {
            throw new Error(
              `secret factory boom ${forwardedEnv.SUPABASE_SECRET_KEY} ${forwardedEnv.SUPABASE_URL}`
            );
          },
        }),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /\[REDACTED\]/);
          assert.equal(err.message.includes(FIRST_SUPA_SECRET), false);
          assert.equal(err.message.includes(SECOND_SUPA_SECRET), false);
          assert.equal(err.message.includes(FIRST_URL), false);
          assert.equal(err.message.includes(SECOND_URL), false);
          return true;
        }
      );
      assert.deepEqual(counts3, {
        SUPABASE_SECRET_KEY: 1,
        SUPABASE_URL: 1,
        GOOGLE_PLACES_SERVER_KEY: 1,
        RATE_WORKER_PASSWORD: 1,
      });
    });

    it('redacts secrets preceded by 16 KiB+ leading control chars/whitespace without slicing a secret prefix (DOS/Rate#5911)', async () => {
      const secret = makeOpaqueToken('opaque_', 'padded_', 'secret_', '5911_xyz987');
      const paddedNewlines = `${'\n'.repeat(16_360)}${secret}`;
      const redactedNewlines = redactSecrets(paddedNewlines, [secret]);
      assert.equal(redactedNewlines, '[REDACTED]');
      assert.equal(redactedNewlines.includes('opaque_padded_'), false);

      const paddedMixed = `${' \t\r\n'.repeat(6000)}prefix ${secret} https://admin:s3cr3t@db.example.internal/rest`;
      const redactedMixed = redactSecrets(paddedMixed, [secret]);
      assert.equal(redactedMixed.includes(secret), false);
      assert.equal(redactedMixed.includes('opaque_padded_'), false);
      assert.equal(redactedMixed.includes('admin:s3cr3t'), false);
      assert.equal(
        redactedMixed,
        'prefix [REDACTED] https://[REDACTED]:[REDACTED]@db.example.internal/rest'
      );

      // Token-only URL userinfo without password is also redacted in linear time.
      const tokenUrl = `${'\n'.repeat(16_360)}https://onlytoken123@proxy.example.internal/path`;
      assert.equal(redactSecrets(tokenUrl), 'https://[REDACTED]@proxy.example.internal/path');

      // formatErrorMessage with env also redacts leading-padded secret without leaking a prefix.
      const formatted = formatErrorMessage(new Error(`${'\n'.repeat(16_360)}${secret}`), {
        SUPABASE_SECRET_KEY: secret,
      });
      assert.equal(formatted, '[REDACTED]');
      assert.equal(formatted.includes('opaque_padded_'), false);

      // URLs preceded by +, -, ., or digits still have userinfo redacted (no scheme walkback bypass).
      for (const prefix of ['+', '-', '...', '1.']) {
        const out = redactSecrets(`${prefix}https://user:pass@db.example.com/path`);
        assert.equal(out, `${prefix}https://[REDACTED]:[REDACTED]@db.example.com/path`);
        assert.equal(out.includes('user:pass'), false);
      }
      assert.equal(redactSecrets('123://a@b'), '123://a@b');

      // RFC 3986 sub-delim punctuation inside URL credentials (comma, semicolon, apostrophe,
      // parentheses) is redacted without prematurely terminating authority scanning.
      for (const [rawUrl, expected] of [
        [
          "https://user:p,a;s's)@db.example.com/path",
          'https://[REDACTED]:[REDACTED]@db.example.com/path',
        ],
        ["https://tok,en;1'2)@db.example.com/path", 'https://[REDACTED]@db.example.com/path'],
        [
          'https://user:(pa,ss;1)@db.example.com?ok=1',
          'https://[REDACTED]:[REDACTED]@db.example.com?ok=1',
        ],
        [
          '{"url":"https://db.example.com","email":"a@b.com"}',
          '{"url":"https://db.example.com","email":"a@b.com"}',
        ],
      ] as const) {
        assert.equal(redactSecrets(rawUrl), expected);
      }

      // Shrinkage of an earlier long Bearer token does not pull a truncated lookahead tail secret
      // prefix into the redacted output.
      const shrunkTail = `Bearer ${'x'.repeat(20_456)} ${secret}`;
      const redactedShrunk = redactSecrets(shrunkTail, [secret]);
      assert.equal(redactedShrunk, 'Bearer [REDACTED]');
      assert.equal(redactedShrunk.includes('opaque_padded_'), false);

      // Slash-heavy SUPABASE_URL in env is normalized in linear time (no ReDoS).
      const slashHeavyUrl = `${'/'.repeat(100_000)}a`;
      const t0 = Date.now();
      const slashFormatted = formatErrorMessage(new Error('plain failure'), {
        SUPABASE_URL: slashHeavyUrl,
      });
      assert.equal(slashFormatted, 'plain failure');
      assert.ok(Date.now() - t0 < 1000, 'slash-heavy SUPABASE_URL must normalize in linear time');

      // Throwing/write-only accessors on snapshot-only keys fail closed without leaking getter errors.
      for (const snapKey of ['GOOGLE_PLACES_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'] as const) {
        const throwingEnv = Object.defineProperty(
          {
            GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
            SUPABASE_URL: CUSTOM_URL,
            SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
          } as Record<string, unknown>,
          snapKey,
          {
            enumerable: true,
            configurable: true,
            get() {
              throw new Error(`LEAKED_SNAP_${snapKey}`);
            },
          }
        ) as NodeJS.ProcessEnv;
        await assert.rejects(
          resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, throwingEnv, {
            createResolveClientFn: async () => ({
              client: makeSupabaseClient({ onSelect: () => ({ data: [], error: null }) }),
              signOut: async () => undefined,
            }),
            createSearchFn: () => async () => [],
          }),
          err => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /could not be read/);
            assert.doesNotMatch(err.message, /LEAKED_SNAP_/);
            return true;
          }
        );

        const writeOnlyEnv = Object.defineProperty(
          {
            GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
            SUPABASE_URL: CUSTOM_URL,
            SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
          } as Record<string, unknown>,
          snapKey,
          {
            enumerable: true,
            configurable: true,
            set() {
              // write-only
            },
          }
        ) as NodeJS.ProcessEnv;
        await assert.rejects(
          resolveGooglePlaceIds({ apply: false, maxCalls: 10 }, writeOnlyEnv, {
            createResolveClientFn: async () => ({
              client: makeSupabaseClient({ onSelect: () => ({ data: [], error: null }) }),
              signOut: async () => undefined,
            }),
            createSearchFn: () => async () => [],
          }),
          /write-only accessor/
        );
      }
    });
  });
});
