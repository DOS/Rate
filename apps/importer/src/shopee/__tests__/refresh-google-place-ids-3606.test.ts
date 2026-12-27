import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GoogleStopError, type SearchCandidate } from '../jobs/resolve-google-place-ids.js';
import {
  createGoogleIdCheck,
  createSupabaseRefreshStore,
  formatChangeAudit,
  formatRefreshPlan,
  parseRefreshArgs,
  planRefresh,
  runRefresh,
  type CheckFn,
  type PlaceIdRefreshStore,
  type StoredPlace,
} from '../jobs/refresh-google-place-ids.js';
import type { PlaceRow } from '../jobs/resolve-google-place-ids.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';
const ID_C = 'ChIJLU7jZClu5kcR4PcOOO6p3I0';

const place = (key: string, googlePlaceId: string, name = `Place ${key}`): StoredPlace => ({
  masterId: `id-${key}`,
  modelKey: key,
  name,
  address: '1 Nguyễn Huệ, Quận 1',
  lat: 10.7769,
  lng: 106.7009,
  googlePlaceId,
});
const cand = (id: string, name: string): SearchCandidate => ({
  id,
  name,
  lat: 10.7769,
  lng: 106.7009,
});

function fakeStore(places: StoredPlace[]) {
  const swaps: Array<[string, string, string | null]> = [];
  const store: PlaceIdRefreshStore = {
    listResolved: async only => (only ? places.filter(p => only.includes(p.modelKey)) : places),
    swapPlaceId: async (id, prev, next) => {
      swaps.push([id, prev, next]);
      return true;
    },
  };
  return { store, swaps };
}

const noSearch = async () => {
  throw new Error('search must not run');
};

describe('refresh google place ids (DOS/Rate#3606)', () => {
  it('parses the guarded arguments', () => {
    assert.deepEqual(parseRefreshArgs([]), { apply: false, maxCalls: 4000 });
    assert.deepEqual(parseRefreshArgs(['--apply', '--expect', '3', '--only', 'a:b, c:d']), {
      apply: true,
      expect: 3,
      only: ['a:b', 'c:d'],
      maxCalls: 4000,
    });
    for (const bad of [
      ['--apply'],
      ['--expect', '2'],
      ['--apply', '--apply', '--expect', '1'],
      ['--apply', '--expect=1'],
      ['--max-calls', '0'],
      ['--only', ' , '],
      ['--nope'],
    ]) {
      assert.throws(() => parseRefreshArgs(bad), Error, JSON.stringify(bad));
    }
  });

  it('leaves an id Google confirms, and asks nothing else', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(store, async () => ({ kind: 'same' }), noSearch, {
      apply: false,
      maxCalls: 10,
    });
    assert.equal(plan.unchanged, 1);
    assert.equal(plan.changes.length, 0);
    assert.equal(plan.calls, 1);
  });

  it('replaces an id Google answers with a different one', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(store, async () => ({ kind: 'moved', id: ID_B }), noSearch, {
      apply: false,
      maxCalls: 10,
    });
    assert.deepEqual(
      plan.changes.map(c => [c.place.modelKey, c.next, c.why]),
      [['a', ID_B, 'moved']]
    );
  });

  it('re-searches a gone id: a match replaces it, no match clears it, ambiguous is left alone', async () => {
    const places = [place('a', ID_A, 'Highlands Coffee'), place('b', ID_B, 'Some Gone Cafe')];
    places.push(place('c', ID_C, 'Twin Cafe'));
    const { store } = fakeStore(places);
    const search = async (p: PlaceRow) => {
      if (p.modelKey === 'a') return [cand('ChIJnewIdForHighlands01', 'Highlands Coffee')];
      if (p.modelKey === 'c') {
        return [
          cand('ChIJtwinOne000000001', 'Twin Cafe'),
          cand('ChIJtwinTwo000000002', 'Twin Cafe'),
        ];
      }
      return [];
    };
    const plan = await planRefresh(store, async () => ({ kind: 'gone' }), search, {
      apply: false,
      maxCalls: 100,
    });
    assert.deepEqual(
      plan.changes.map(c => [c.place.modelKey, c.next, c.why]),
      [
        ['a', 'ChIJnewIdForHighlands01', 'gone-rematched'],
        ['b', null, 'gone-cleared'],
      ]
    );
    assert.equal(plan.ambiguous.length, 1);
    assert.equal(plan.ambiguous[0]!.place.modelKey, 'c');
    assert.equal(plan.calls, 6);
  });

  it('a gone id that the search returns again is no change', async () => {
    const { store } = fakeStore([place('a', ID_A, 'Highlands Coffee')]);
    const plan = await planRefresh(
      store,
      async () => ({ kind: 'gone' }),
      async () => [cand(ID_A, 'Highlands Coffee')],
      { apply: false, maxCalls: 10 }
    );
    assert.equal(plan.changes.length, 0);
    assert.equal(plan.unchanged, 1);
  });

  it('a failing call is listed and does not clear or replace anything', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(
      store,
      async () => {
        throw new Error('Google answered 500');
      },
      noSearch,
      { apply: false, maxCalls: 10 }
    );
    assert.equal(plan.changes.length, 0);
    assert.deepEqual(
      plan.failed.map(f => [f.place.modelKey, f.reason]),
      [['a', 'Google answered 500']]
    );
  });

  it('stops at once on a Google quota or key refusal and refuses to apply', async () => {
    const { store, swaps } = fakeStore([place('a', ID_A), place('b', ID_B)]);
    const refuse: CheckFn = async () => {
      throw new GoogleStopError('Google answered 429: quota, key or permission');
    };
    const plan = await planRefresh(store, refuse, noSearch, { apply: false, maxCalls: 10 });
    assert.match(plan.stoppedEarly ?? '', /429/);
    await assert.rejects(
      runRefresh(store, refuse, noSearch, { apply: true, expect: 0, maxCalls: 10 }),
      /stopped early.*nothing written/
    );
    assert.equal(swaps.length, 0);
  });

  it('--max-calls counts Details and Text Search calls and stops the run', async () => {
    const places = [place('a', ID_A), place('b', ID_B), place('c', ID_C)];
    const { store } = fakeStore(places);
    let checks = 0;
    const plan = await planRefresh(
      store,
      async () => {
        checks++;
        return { kind: 'same' };
      },
      noSearch,
      { apply: false, maxCalls: 2 }
    );
    assert.equal(plan.calls, 2);
    assert.equal(checks, 2);
    assert.match(plan.stoppedEarly ?? '', /--max-calls 2/);
  });

  it('a dry run writes nothing; apply writes only the planned changes and checks --expect', async () => {
    const { store, swaps } = fakeStore([
      place('a', ID_A),
      place('b', ID_B, 'Gone Place'),
      place('c', ID_C),
    ]);
    const check: CheckFn = async id =>
      id === ID_A
        ? { kind: 'moved', id: 'ChIJmovedA000000001' }
        : id === ID_B
          ? { kind: 'gone' }
          : { kind: 'same' };
    const dry = await runRefresh(store, check, async () => [], { apply: false, maxCalls: 50 });
    assert.equal(dry.dryRun, true);
    assert.equal(swaps.length, 0);
    assert.match(formatRefreshPlan(dry.plan), /to replace: 1; to clear: 1/);

    await assert.rejects(
      runRefresh(store, check, async () => [], { apply: true, expect: 3, maxCalls: 50 }),
      /--expect 3 does not match the 2/
    );
    assert.equal(swaps.length, 0);

    const applied = await runRefresh(store, check, async () => [], {
      apply: true,
      expect: 2,
      maxCalls: 50,
    });
    assert.equal(applied.written, 2);
    assert.deepEqual(swaps, [
      ['id-a', ID_A, 'ChIJmovedA000000001'],
      ['id-b', ID_B, null],
    ]);
  });

  it('a row that changed since the plan is skipped, not overwritten', async () => {
    const store: PlaceIdRefreshStore = {
      listResolved: async () => [place('a', ID_A)],
      swapPlaceId: async () => false,
    };
    const result = await runRefresh(store, async () => ({ kind: 'moved', id: ID_B }), noSearch, {
      apply: true,
      expect: 1,
      maxCalls: 10,
    });
    assert.equal(result.written, 0);
    assert.deepEqual(result.skipped, ['a (changed since the plan)']);
  });

  it('--only names a place that has no id: fails', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    await assert.rejects(
      planRefresh(store, async () => ({ kind: 'same' }), noSearch, {
        apply: false,
        maxCalls: 10,
        only: ['missing'],
      }),
      /--only names no published place/
    );
  });

  it('the Details call asks for the id field only and maps 200, a new id, 404, refusals', async () => {
    const seen: Array<{ url: string; mask: string | null }> = [];
    const answer = (status: number, body?: unknown) =>
      (async (url: string, init?: RequestInit) => {
        seen.push({
          url: String(url),
          mask: new Headers(init?.headers).get('x-goog-fieldmask'),
        });
        return new Response(body === undefined ? null : JSON.stringify(body), { status });
      }) as unknown as typeof fetch;
    assert.deepEqual(await createGoogleIdCheck('k', answer(200, { id: ID_A }))(ID_A), {
      kind: 'same',
    });
    assert.deepEqual(await createGoogleIdCheck('k', answer(200, { id: ID_B }))(ID_A), {
      kind: 'moved',
      id: ID_B,
    });
    const notFound = { error: { code: 404, status: 'NOT_FOUND' } };
    assert.deepEqual(await createGoogleIdCheck('k', answer(404, notFound))(ID_A), {
      kind: 'gone',
    });
    // A bare or foreign 404 (a proxy, an edge) is not "gone".
    await assert.rejects(createGoogleIdCheck('k', answer(404))(ID_A), /404 without NOT_FOUND/);
    await assert.rejects(
      createGoogleIdCheck('k', answer(404, { error: { status: 'OTHER' } }))(ID_A),
      /404 without NOT_FOUND/
    );
    await assert.rejects(createGoogleIdCheck('k', answer(400, {}))(ID_A), /Google answered 400/);
    for (const status of [401, 403, 429]) {
      await assert.rejects(
        createGoogleIdCheck('k', answer(status), {
          minIntervalMs: 0,
          sleep: async () => undefined,
        })(ID_A),
        GoogleStopError
      );
    }
    await assert.rejects(createGoogleIdCheck('k', answer(500))(ID_A), /Google answered 500/);
    await assert.rejects(
      createGoogleIdCheck('k', answer(200, { id: 'x y' }))(ID_A),
      /without a usable id/
    );
    await assert.rejects(createGoogleIdCheck('k', answer(200, {}))(ID_A), /without a usable id/);
    assert.ok(seen.every(s => s.mask === 'id'));
    assert.ok(seen[0]!.url.endsWith(`/v1/places/${ID_A}`));
  });

  it('rejects an id with path or query characters before calling fetch', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    await assert.rejects(
      createGoogleIdCheck('k', fetchImpl)('../x?key=1'),
      /requires a valid googlePlaceId/
    );
    assert.equal(called, false);
  });

  it('a gone id whose search fails is listed as failed and is not cleared', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(
      store,
      async () => ({ kind: 'gone' }),
      async () => {
        throw new Error('Google answered 500');
      },
      { apply: false, maxCalls: 10 }
    );
    assert.equal(plan.changes.length, 0);
    assert.equal(plan.failed.length, 1);
  });

  it('a quota refusal on the search after a 404 stops the run', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(
      store,
      async () => ({ kind: 'gone' }),
      async () => {
        throw new GoogleStopError('Google answered 429: quota, key or permission');
      },
      { apply: false, maxCalls: 10 }
    );
    assert.match(plan.stoppedEarly ?? '', /429/);
    assert.equal(plan.changes.length, 0);
  });

  it('the cap falling between the Details call and the search stops the run without a clear', async () => {
    const { store } = fakeStore([place('a', ID_A)]);
    const plan = await planRefresh(store, async () => ({ kind: 'gone' }), noSearch, {
      apply: false,
      maxCalls: 1,
    });
    assert.match(plan.stoppedEarly ?? '', /--max-calls 1/);
    assert.equal(plan.changes.length, 0);
  });

  it('a database error part-way through an apply says how many ids were written', async () => {
    let n = 0;
    const store: PlaceIdRefreshStore = {
      listResolved: async () => [place('a', ID_A), place('b', ID_B)],
      swapPlaceId: async () => {
        if (++n === 2) throw new Error('place id write failed: boom');
        return true;
      },
    };
    await assert.rejects(
      runRefresh(store, async () => ({ kind: 'moved', id: ID_C }), noSearch, {
        apply: true,
        expect: 2,
        maxCalls: 10,
      }),
      /after 1 id\(s\) written; stopped at b: place id write failed: boom\nwritten so far:\n {2}a {2}ChIJN1t_tDeuEmsRUsoyG83frY4 -> ChIJLU7jZClu5kcR4PcOOO6p3I0\n {2}UNCONFIRMED \(write threw; verify DB\): b {2}ChIJ2xYk3Z4vdTERAbCdEfGhIjK -> ChIJLU7jZClu5kcR4PcOOO6p3I0/
    );
  });

  it('the audit lists the old and the new id of every change', async () => {
    const { store } = fakeStore([place('a', ID_A), place('b', ID_B, 'Gone Place')]);
    const plan = await planRefresh(
      store,
      async id => (id === ID_A ? { kind: 'moved', id: ID_C } : { kind: 'gone' }),
      async () => [],
      { apply: false, maxCalls: 10 }
    );
    assert.deepEqual(formatChangeAudit(plan), [
      `a  ${ID_A} -> ${ID_C}  moved`,
      `b  ${ID_B} -> (cleared)  gone-cleared`,
    ]);
  });

  it('with 4 workers and slow Google calls the run never makes more than --max-calls calls', async () => {
    const places = Array.from({ length: 12 }, (_, i) =>
      place(`p${i}`, `ChIJplace${String(i).padStart(12, '0')}`)
    );
    const tick = () => new Promise<void>(resolve => setTimeout(resolve, 3));
    for (const maxCalls of [1, 2, 3, 5, 7]) {
      const { store } = fakeStore(places);
      let made = 0;
      // Every place is gone, so each one needs a Details call and a Text Search call.
      const check: CheckFn = async () => {
        made++;
        await tick();
        return { kind: 'gone' };
      };
      const search = async () => {
        made++;
        await tick();
        return [];
      };
      const plan = await planRefresh(store, check, search, { apply: false, maxCalls });
      assert.ok(made <= maxCalls, `maxCalls ${maxCalls}: made ${made}`);
      assert.equal(plan.calls, made, `maxCalls ${maxCalls}: counted ${plan.calls}, made ${made}`);
      assert.match(plan.stoppedEarly ?? '', new RegExp(`--max-calls ${maxCalls}`));
    }
  });

  it('createSupabaseRefreshStore chunks >150 --only model_keys to <= 100 per .in() query and merges deterministically (DOS/Rate#4898)', async () => {
    const total = 175;
    const dbRows = Array.from({ length: total }, (_, idx) => {
      const rev = total - 1 - idx;
      return {
        master_id: `id-${String(rev + 1).padStart(4, '0')}`,
        address: `${idx + 1} Nguyen Hue`,
        geo_lat: 10.7769,
        geo_lng: 106.7009,
        google_place_id: `ChIJplace${String(idx + 1).padStart(12, '0')}`,
        master_products: {
          model_key: `place:key-${String(idx + 1).padStart(3, '0')}`,
          name: `Place ${idx + 1}`,
          status: 'published',
          entity_type: 'place',
        },
      };
    });
    const inCalls: Array<{ col: string; size: number }> = [];

    const makeQuery = () => {
      let rows = [...dbRows];
      let rangeBounds: [number, number] | null = null;
      const q: Record<string, unknown> = {
        select() {
          return q;
        },
        not() {
          return q;
        },
        eq() {
          return q;
        },
        order() {
          rows.sort((a, b) => (a.master_id < b.master_id ? -1 : a.master_id > b.master_id ? 1 : 0));
          return q;
        },
        range(from: number, to: number) {
          rangeBounds = [from, to];
          return q;
        },
        in(col: string, vals: unknown[]) {
          inCalls.push({ col, size: vals.length });
          rows = rows.filter(r => vals.includes(r.master_products.model_key));
          return q;
        },
        then(resolve: (value: { data: typeof dbRows; error: null }) => unknown) {
          const page = rangeBounds ? rows.slice(rangeBounds[0], rangeBounds[1] + 1) : rows;
          return Promise.resolve({ data: page, error: null }).then(resolve);
        },
      };
      return q;
    };

    const fakeClient = {
      from() {
        return makeQuery();
      },
    };

    const store = createSupabaseRefreshStore(
      fakeClient as unknown as Parameters<typeof createSupabaseRefreshStore>[0]
    );
    const keysWithDuplicates = [
      ...dbRows.map(r => r.master_products.model_key),
      dbRows[0]!.master_products.model_key,
      dbRows[150]!.master_products.model_key,
    ];

    const resolved = await store.listResolved(keysWithDuplicates);
    assert.equal(inCalls.length, 2, '175 unique keys should split into 2 .in() chunks');
    for (const call of inCalls) {
      assert.equal(call.col, 'master_products.model_key');
      assert.ok(
        call.size > 0 && call.size <= 100,
        `expected <= 100 keys per .in() query, got ${call.size}`
      );
    }
    assert.equal(resolved.length, total);
    assert.deepEqual(
      resolved.map(r => r.masterId),
      dbRows.map(r => r.master_id).sort()
    );

    inCalls.length = 0;
    assert.deepEqual(await store.listResolved([]), []);
    assert.equal(inCalls.length, 0);
  });
});
