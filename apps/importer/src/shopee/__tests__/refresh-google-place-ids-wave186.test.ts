/**
 * DOS/Rate#5874 (Wave 186): partial-apply audit and custom-env redaction hardening for
 * `refresh-google-place-ids.ts`:
 * - First-row (`written === 0`) and mid-apply failures append an explicit `UNCONFIRMED` recovery
 *   line with old and target Place IDs (including `(cleared)` when `next === null`) into
 *   `PartialRefreshApplyError.writtenSoFar`, `extractPartialApplyAudit`, and `writeAuditLinesToStderr`.
 * - Metadata-first `summary` (`after N id(s) written; stopped at <modelKey>: <base>`) preserves
 *   the write count and stopping model key even when the upstream error exceeds the 500-char cap.
 * - Custom `env` secrets (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `GOOGLE_PLACES_SERVER_KEY`, and
 *   optional `GOOGLE_PLACES_API_KEY`) absent from `process.env` are redacted across both
 *   `PartialRefreshApplyError` (`.message`, `.summary`, `.writtenSoFar`, and no leaking `.cause`)
 *   and all non-`PartialRefreshApplyError` throws (`planRefresh`, Google API, store failures).
 */
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  PartialRefreshApplyError,
  extractPartialApplyAudit,
  formatErrorMessage,
  refreshGooglePlaceIds,
  runRefresh,
  writeAuditLinesToStderr,
  type CheckFn,
  type PlaceIdRefreshStore,
  type StoredPlace,
} from '../jobs/refresh-google-place-ids.js';
import { GoogleStopError } from '../jobs/resolve-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';
const ID_C = 'ChIJLU7jZClu5kcR4PcOOO6p3I0';

const makeOpaqueToken = (...parts: string[]): string => parts.join('');
// Intentionally opaque tokens that do NOT match built-in regex prefixes (no AIza / sb_secret_ / JWT)
// so redaction only succeeds when custom-env runSecrets are explicitly wired through.
const CUSTOM_URL = makeOpaqueToken('https://', 'opaque-tenant-w186', '.example.internal');
const CUSTOM_SUPA_SECRET = makeOpaqueToken('opaque_', 'supa_', 'cred_', 'w186_', '9911');
const CUSTOM_GOOGLE_SERVER_KEY = makeOpaqueToken('opaque_', 'gplaces_', 'srv_', 'w186_', '9922');
const CUSTOM_GOOGLE_API_KEY = makeOpaqueToken('opaque_', 'gplaces_', 'api_', 'w186_', '9933');

function makePlace(key: string, googlePlaceId: string, name = `Place ${key}`): StoredPlace {
  return {
    masterId: `id-${key}`,
    modelKey: key,
    name,
    address: '1 Nguyen Hue, Quan 1',
    lat: 10.7769,
    lng: 106.7009,
    googlePlaceId,
  };
}

function makeDbRow(place: StoredPlace): Record<string, unknown> {
  return {
    master_id: place.masterId,
    address: place.address,
    geo_lat: place.lat,
    geo_lng: place.lng,
    google_place_id: place.googlePlaceId,
    master_products: {
      model_key: place.modelKey,
      name: place.name,
      status: 'published',
      entity_type: 'place',
    },
  };
}

function makeSupabaseClient(handlers: {
  readonly onSelect: () => Promise<unknown> | unknown;
  readonly onUpdate?: (targetMasterId: string) => Promise<unknown> | unknown;
}): RateSupabaseClient {
  return {
    from() {
      let isUpdate = false;
      let targetMasterId = '';
      const builder: Record<string, unknown> = {
        select: () => (isUpdate ? dispatchUpdate() : builder),
        not: () => builder,
        eq: (col: string, val: unknown) => {
          if (col === 'master_id' && typeof val === 'string') targetMasterId = val;
          return builder;
        },
        order: () => builder,
        range: () => builder,
        in: () => builder,
        update: () => {
          isUpdate = true;
          return builder;
        },
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          Promise.resolve()
            .then(() => handlers.onSelect())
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

describe('refresh-google-place-ids Wave 186 hardening (DOS/Rate#5874)', () => {
  it('emits UNCONFIRMED recovery line on first-row failure (written === 0) for both replace and clear, and flushes to stderr', async () => {
    // 1. Replacement write throws on first row (written === 0).
    const storeReplace: PlaceIdRefreshStore = {
      listResolved: async () => [makePlace('place:hcm:first', ID_A)],
      swapPlaceId: async () => {
        throw new Error('ECONNRESET after commit');
      },
    };
    let caughtReplace: unknown;
    try {
      await runRefresh(
        storeReplace,
        async () => ({ kind: 'moved', id: ID_B }),
        async () => [],
        {
          apply: true,
          expect: 1,
          maxCalls: 10,
        }
      );
    } catch (err) {
      caughtReplace = err;
    }

    assert.ok(caughtReplace instanceof PartialRefreshApplyError);
    assert.equal('cause' in caughtReplace, false);
    assert.equal(caughtReplace.cause, undefined);
    assert.match(
      caughtReplace.summary,
      /^after 0 id\(s\) written; stopped at place:hcm:first: ECONNRESET after commit$/
    );
    assert.deepEqual(caughtReplace.writtenSoFar, [
      `UNCONFIRMED (write threw; verify DB): place:hcm:first  ${ID_A} -> ${ID_B}`,
    ]);

    const extracted = extractPartialApplyAudit(caughtReplace, {});
    assert.ok(extracted !== null);
    assert.equal(extracted.summary, caughtReplace.summary);
    assert.deepEqual(extracted.writtenSoFar, caughtReplace.writtenSoFar);

    const stderrChunks: string[] = [];
    const sink = new Writable({
      decodeStrings: false,
      write(chunk: string | Buffer, _enc, cb) {
        stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        cb();
      },
    });
    await writeAuditLinesToStderr(extracted.writtenSoFar, sink);
    assert.equal(
      stderrChunks.join(''),
      `written so far:\n  UNCONFIRMED (write threw; verify DB): place:hcm:first  ${ID_A} -> ${ID_B}\n`
    );

    // 2. Clear write (next === null) throws on first row (written === 0).
    const storeClear: PlaceIdRefreshStore = {
      listResolved: async () => [makePlace('place:hcm:gone', ID_A)],
      swapPlaceId: async () => {
        throw new Error('socket hang up');
      },
    };
    let caughtClear: unknown;
    try {
      await runRefresh(
        storeClear,
        async () => ({ kind: 'gone' }),
        async () => [],
        {
          apply: true,
          expect: 1,
          maxCalls: 10,
        }
      );
    } catch (err) {
      caughtClear = err;
    }

    assert.ok(caughtClear instanceof PartialRefreshApplyError);
    assert.equal('cause' in caughtClear, false);
    assert.deepEqual(caughtClear.writtenSoFar, [
      `UNCONFIRMED (write threw; verify DB): place:hcm:gone  ${ID_A} -> (cleared)`,
    ]);
  });

  it('appends UNCONFIRMED line after confirmed rows on mid-apply failure', async () => {
    const places = [
      makePlace('place:hcm:alpha', ID_A),
      makePlace('place:hcm:beta', ID_B),
      makePlace('place:hcm:gamma', ID_C),
    ];
    let writes = 0;
    const store: PlaceIdRefreshStore = {
      listResolved: async () => places,
      swapPlaceId: async () => {
        writes += 1;
        if (writes === 2) throw new Error('upstream 504 gateway timeout');
        return true;
      },
    };
    const check: CheckFn = async id =>
      id === ID_A
        ? { kind: 'moved', id: 'ChIJmovedAlpha00000000001' }
        : id === ID_B
          ? { kind: 'gone' }
          : { kind: 'moved', id: 'ChIJmovedGamma00000000003' };

    let caught: unknown;
    try {
      await runRefresh(store, check, async () => [], { apply: true, expect: 3, maxCalls: 20 });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof PartialRefreshApplyError);
    assert.equal('cause' in caught, false);
    assert.deepEqual(caught.writtenSoFar, [
      `place:hcm:alpha  ${ID_A} -> ChIJmovedAlpha00000000001`,
      `UNCONFIRMED (write threw; verify DB): place:hcm:beta  ${ID_B} -> (cleared)`,
    ]);
    const audit = extractPartialApplyAudit(caught, {});
    assert.ok(audit !== null);
    assert.deepEqual(audit.writtenSoFar, caught.writtenSoFar);
  });

  it('preserves metadata-first summary under 500-char cap when upstream error is 600+ chars', async () => {
    const longNoise = 'upstream-detail-'.repeat(40); // 640 chars
    assert.ok(longNoise.length >= 600);

    let writes = 0;
    const store: PlaceIdRefreshStore = {
      listResolved: async () => [
        makePlace('place:hcm:row-01', ID_A),
        makePlace('place:hcm:row-02-long-key', ID_B),
      ],
      swapPlaceId: async () => {
        writes += 1;
        if (writes === 2) throw new Error(longNoise);
        return true;
      },
    };

    let caught: unknown;
    try {
      await runRefresh(
        store,
        async () => ({ kind: 'moved', id: ID_C }),
        async () => [],
        {
          apply: true,
          expect: 2,
          maxCalls: 10,
        }
      );
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof PartialRefreshApplyError);
    assert.ok(
      caught.summary.length <= 500,
      `summary must be <= 500 chars, got ${caught.summary.length}`
    );
    assert.ok(
      caught.summary.startsWith('after 1 id(s) written; stopped at place:hcm:row-02-long-key: '),
      `expected metadata-first summary, got: ${caught.summary}`
    );

    const audit = extractPartialApplyAudit(caught, {});
    assert.ok(audit !== null);
    assert.ok(audit.summary.length <= 500);
    assert.ok(
      audit.summary.startsWith('after 1 id(s) written; stopped at place:hcm:row-02-long-key: ')
    );

    const formatted = formatErrorMessage(caught, {});
    assert.ok(
      formatted.startsWith('after 1 id(s) written; stopped at place:hcm:row-02-long-key: ')
    );
    assert.ok(
      formatted.includes(
        `UNCONFIRMED (write threw; verify DB): place:hcm:row-02-long-key  ${ID_B} -> ${ID_C}`
      )
    );
  });

  it('redacts custom env secrets absent from process.env on PartialRefreshApplyError without leaking .cause', async () => {
    assert.equal(process.env.SUPABASE_URL === CUSTOM_URL, false);
    assert.equal(process.env.SUPABASE_SECRET_KEY === CUSTOM_SUPA_SECRET, false);
    assert.equal(process.env.GOOGLE_PLACES_SERVER_KEY === CUSTOM_GOOGLE_SERVER_KEY, false);
    assert.equal(process.env.GOOGLE_PLACES_API_KEY === CUSTOM_GOOGLE_API_KEY, false);

    const customEnv: NodeJS.ProcessEnv = {
      SUPABASE_URL: CUSTOM_URL,
      SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
      GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
      GOOGLE_PLACES_API_KEY: CUSTOM_GOOGLE_API_KEY,
    };

    const places = [makePlace('place:hcm:one', ID_A), makePlace('place:hcm:two', ID_B)];

    // Test both thrown client error and PostgREST error envelope with secrets near char 500.
    for (const mode of ['thrown-error', 'postgrest-envelope-near-500'] as const) {
      let updates = 0;
      const client = makeSupabaseClient({
        onSelect: () => ({ data: places.map(makeDbRow), error: null, status: 200 }),
        onUpdate: targetMasterId => {
          updates += 1;
          if (updates === 2) {
            if (mode === 'thrown-error') {
              throw new Error(
                `write blew up targeting ${CUSTOM_URL} using ${CUSTOM_SUPA_SECRET} and ${CUSTOM_GOOGLE_SERVER_KEY} / ${CUSTOM_GOOGLE_API_KEY}`
              );
            }
            return {
              data: null,
              error: {
                message: `${'x'.repeat(460)} ${CUSTOM_URL} ${CUSTOM_SUPA_SECRET} ${CUSTOM_GOOGLE_SERVER_KEY} ${CUSTOM_GOOGLE_API_KEY}`,
              },
              status: 500,
            };
          }
          return { data: [{ master_id: targetMasterId }], error: null, status: 200 };
        },
      });

      let caught: unknown;
      try {
        await refreshGooglePlaceIds({ apply: true, expect: 2, maxCalls: 10 }, customEnv, {
          createClientFn: async () => client,
          createCheckFn: () => async () => ({ kind: 'moved', id: ID_C }),
          createSearchFn: () => async () => [],
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialRefreshApplyError, `mode=${mode}`);
      assert.equal('cause' in caught, false, `mode=${mode}: must not attach raw .cause`);
      assert.equal(caught.cause, undefined, `mode=${mode}: .cause must be undefined`);
      assert.ok(caught.summary.startsWith('after 1 id(s) written; stopped at place:hcm:two: '));
      assert.equal(caught.writtenSoFar.length, 2);
      assert.equal(
        caught.writtenSoFar[1],
        `UNCONFIRMED (write threw; verify DB): place:hcm:two  ${ID_B} -> ${ID_C}`
      );

      for (const secret of [
        CUSTOM_URL,
        CUSTOM_SUPA_SECRET,
        CUSTOM_GOOGLE_SERVER_KEY,
        CUSTOM_GOOGLE_API_KEY,
      ]) {
        assert.equal(caught.message.includes(secret), false, `mode=${mode}: .message leaked`);
        assert.equal(caught.summary.includes(secret), false, `mode=${mode}: .summary leaked`);
        for (const line of caught.writtenSoFar) {
          assert.equal(line.includes(secret), false, `mode=${mode}: .writtenSoFar leaked`);
        }
      }
      // Also ensure partial secret prefix did not escape near the 500-char boundary.
      assert.equal(caught.summary.includes('opaque_supa_'), false, `mode=${mode}: partial leak`);
      assert.equal(caught.summary.includes('opaque_gplaces_'), false, `mode=${mode}: partial leak`);
    }
  });

  it('redacts custom env secrets on all non-PartialRefreshApplyError throws from store, planRefresh, and Google factories', async () => {
    const customEnv: NodeJS.ProcessEnv = {
      SUPABASE_URL: CUSTOM_URL,
      SUPABASE_SECRET_KEY: CUSTOM_SUPA_SECRET,
      GOOGLE_PLACES_SERVER_KEY: CUSTOM_GOOGLE_SERVER_KEY,
      GOOGLE_PLACES_API_KEY: CUSTOM_GOOGLE_API_KEY,
    };
    const secretBlob = `host=${CUSTOM_URL} db=${CUSTOM_SUPA_SECRET} srv=${CUSTOM_GOOGLE_SERVER_KEY} api=${CUSTOM_GOOGLE_API_KEY}`;

    const assertRedactedNonPartial = (err: unknown, label: string): boolean => {
      assert.ok(err instanceof Error, `${label}: must throw Error`);
      assert.equal(
        err instanceof PartialRefreshApplyError,
        false,
        `${label}: must not be PartialRefreshApplyError`
      );
      assert.equal('cause' in err, false, `${label}: must not leak raw .cause`);
      assert.equal(err.cause, undefined, `${label}: .cause must be undefined`);
      assert.match(err.message, /\[REDACTED\]/, `${label}: expected redaction marker`);
      for (const secret of [
        CUSTOM_URL,
        CUSTOM_SUPA_SECRET,
        CUSTOM_GOOGLE_SERVER_KEY,
        CUSTOM_GOOGLE_API_KEY,
      ]) {
        assert.equal(err.message.includes(secret), false, `${label}: leaked secret`);
      }
      return true;
    };

    // 1. Store listResolved throws an Error containing custom env secrets.
    await assert.rejects(
      refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createClientFn: async () =>
          makeSupabaseClient({
            onSelect: () => {
              throw new Error(`select failed ${secretBlob}`);
            },
          }),
        createCheckFn: () => async () => ({ kind: 'same' }),
        createSearchFn: () => async () => [],
      }),
      err => assertRedactedNonPartial(err, 'store listResolved throw')
    );

    // 2. Store listResolved returns PostgREST error envelope containing custom env secrets.
    await assert.rejects(
      refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createClientFn: async () =>
          makeSupabaseClient({
            onSelect: () => ({
              data: null,
              error: { message: `postgrest down ${secretBlob}` },
              status: 503,
            }),
          }),
        createCheckFn: () => async () => ({ kind: 'same' }),
        createSearchFn: () => async () => [],
      }),
      err => assertRedactedNonPartial(err, 'store PostgREST envelope error')
    );

    // 3. GoogleStopError during planRefresh under --apply (stoppedEarly -> Error throw).
    await assert.rejects(
      refreshGooglePlaceIds({ apply: true, expect: 1, maxCalls: 10 }, customEnv, {
        createClientFn: async () =>
          makeSupabaseClient({
            onSelect: () => ({
              data: [makeDbRow(makePlace('place:hcm:stop', ID_A))],
              error: null,
              status: 200,
            }),
          }),
        createCheckFn: () => async () => {
          throw new GoogleStopError(`Google 403 denied ${secretBlob}`);
        },
        createSearchFn: () => async () => [],
      }),
      err => assertRedactedNonPartial(err, 'planRefresh GoogleStopError apply throw')
    );

    // 4. createCheckFn factory throws an Error containing custom env secrets.
    await assert.rejects(
      refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createClientFn: async () =>
          makeSupabaseClient({
            onSelect: () => ({ data: [], error: null, status: 200 }),
          }),
        createCheckFn: () => {
          throw new Error(`check factory failed ${secretBlob}`);
        },
        createSearchFn: () => async () => [],
      }),
      err => assertRedactedNonPartial(err, 'createCheckFn throw')
    );

    // 5. createSearchFn factory throws an Error containing custom env secrets.
    await assert.rejects(
      refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
        createClientFn: async () =>
          makeSupabaseClient({
            onSelect: () => ({ data: [], error: null, status: 200 }),
          }),
        createCheckFn: () => async () => ({ kind: 'same' }),
        createSearchFn: () => {
          throw new Error(`search factory failed ${secretBlob}`);
        },
      }),
      err => assertRedactedNonPartial(err, 'createSearchFn throw')
    );

    // 6. Dry-run per-place check failure and GoogleStopError redact custom env secrets in plan output.
    const dryFailed = await refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
      createClientFn: async () =>
        makeSupabaseClient({
          onSelect: () => ({
            data: [makeDbRow(makePlace('place:hcm:dryfail', ID_A))],
            error: null,
            status: 200,
          }),
        }),
      createCheckFn: () => async () => {
        throw new Error(`per-place failure ${secretBlob}`);
      },
      createSearchFn: () => async () => [],
    });
    assert.equal(dryFailed.plan.failed.length, 1);
    for (const secret of [
      CUSTOM_URL,
      CUSTOM_SUPA_SECRET,
      CUSTOM_GOOGLE_SERVER_KEY,
      CUSTOM_GOOGLE_API_KEY,
    ]) {
      assert.equal(dryFailed.plan.failed[0]!.reason.includes(secret), false);
    }

    const dryStopped = await refreshGooglePlaceIds({ apply: false, maxCalls: 10 }, customEnv, {
      createClientFn: async () =>
        makeSupabaseClient({
          onSelect: () => ({
            data: [makeDbRow(makePlace('place:hcm:drystop', ID_A))],
            error: null,
            status: 200,
          }),
        }),
      createCheckFn: () => async () => {
        throw new GoogleStopError(`stopped early ${secretBlob}`);
      },
      createSearchFn: () => async () => [],
    });
    assert.ok(dryStopped.plan.stoppedEarly !== null);
    for (const secret of [
      CUSTOM_URL,
      CUSTOM_SUPA_SECRET,
      CUSTOM_GOOGLE_SERVER_KEY,
      CUSTOM_GOOGLE_API_KEY,
    ]) {
      assert.equal(dryStopped.plan.stoppedEarly.includes(secret), false);
    }
  });
});
