import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GoogleStopError,
  MAX_DISTANCE_M,
  createGoogleSearch,
  createSupabasePlaceIdStore,
  assertSomeSearchSucceeded,
  createResolveClient,
  distanceMeters,
  namesAgree,
  parseResolveArgs,
  pickCandidate,
  runResolve,
  type PlaceIdStore,
  type ResolvePlan,
  type PlaceRow,
  type SearchCandidate,
  type SearchFn,
} from '../jobs/resolve-google-place-ids.js';

const place = (key: string, name: string, lat = 10.7769, lng = 106.7009): PlaceRow => ({
  masterId: `id-${key}`,
  modelKey: key,
  name,
  address: '1 Nguyễn Huệ, Quận 1',
  lat,
  lng,
});
const cand = (id: string, name: string, lat = 10.7769, lng = 106.7009): SearchCandidate => ({
  id,
  name,
  lat,
  lng,
});
const ID1 = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID2 = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';

function fakeStore(places: PlaceRow[]) {
  const written: Array<[string, string]> = [];
  const store: PlaceIdStore = {
    listUnresolved: async only => (only ? places.filter(p => only.includes(p.modelKey)) : places),
    setPlaceId: async (id, gid) => {
      written.push([id, gid]);
      return true;
    },
  };
  return { store, written };
}

describe('resolve google place ids (DOS/Rate#3575)', () => {
  it('parses the guarded arguments', () => {
    assert.deepEqual(parseResolveArgs([]), { apply: false, maxCalls: 2000 });
    assert.deepEqual(
      parseResolveArgs(['--apply', '--expect', '12', '--only', 'a:b, c:d', '--max-calls', '50']),
      {
        apply: true,
        expect: 12,
        only: ['a:b', 'c:d'],
        maxCalls: 50,
      }
    );
    for (const bad of [
      ['--apply'],
      ['--expect', '3'],
      ['--apply', '--expect', 'x'],
      ['--apply', '--apply', '--expect', '1'],
      ['--only='],
      ['--max-calls', '0'],
      ['--unknown'],
    ]) {
      assert.throws(() => parseResolveArgs(bad), Error, bad.join(' '));
    }
  });

  it('accepts a result within 250 m whose name agrees, and nothing else', () => {
    const p = place('cafe:a', 'Highlands Coffee Nguyễn Huệ');
    const near = pickCandidate(p, [cand(ID1, 'Highlands Coffee', 10.7771, 106.7011)]);
    assert.equal(near.kind, 'matched');
    const far = pickCandidate(p, [cand(ID1, 'Highlands Coffee', 10.7869, 106.7009)]);
    assert.equal(far.kind, 'no-match', 'about 1.1 km away');
    const other = pickCandidate(p, [cand(ID1, 'Phở Hòa Pasteur')]);
    assert.equal(other.kind, 'no-match', 'a different business next door');
    const bad = pickCandidate(p, [cand('short', 'Highlands Coffee')]);
    assert.equal(bad.kind, 'no-match', 'a malformed id is never kept');
    assert.ok(distanceMeters(p, cand(ID1, 'x', 10.7771, 106.7011)) < MAX_DISTANCE_M);
  });

  it('lists two distinct matching places as ambiguous instead of guessing', () => {
    const p = place('cafe:a', 'The Coffee House');
    const outcome = pickCandidate(p, [
      cand(ID1, 'The Coffee House'),
      cand(ID2, 'The Coffee House', 10.7771, 106.7011),
    ]);
    assert.equal(outcome.kind, 'ambiguous');
  });

  it('compares names without diacritics, case or punctuation', () => {
    assert.equal(namesAgree('Phở Hòa', 'PHO HOA - Pasteur'), true);
    assert.equal(namesAgree('Phở Hòa', 'Bún Chả Hương Liên'), false);
    assert.equal(namesAgree('', 'x'), false);
  });

  it('a dry run writes nothing; an apply needs --expect to match the plan', async () => {
    const places = [place('cafe:a', 'Highlands Coffee'), place('cafe:b', 'Phúc Long')];
    const search: SearchFn = async p => [
      cand(p.modelKey === 'cafe:a' ? ID1 : ID2, p.name.replace('Phúc', 'Phuc')),
    ];
    const dry = fakeStore(places);
    const dryRun = await runResolve(dry.store, search, parseResolveArgs([]));
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.plan.writes.length, 2);
    assert.equal(dry.written.length, 0);

    const wrong = fakeStore(places);
    await assert.rejects(
      runResolve(wrong.store, search, parseResolveArgs(['--apply', '--expect', '1'])),
      /does not match/
    );
    assert.equal(wrong.written.length, 0);

    const right = fakeStore(places);
    const applied = await runResolve(
      right.store,
      search,
      parseResolveArgs(['--apply', '--expect', '2'])
    );
    assert.equal(applied.written, 2);
    assert.deepEqual(right.written.sort(), [
      ['id-cafe:a', ID1],
      ['id-cafe:b', ID2],
    ]);
  });

  it('an apply whose every update is refused fails instead of reporting applied: 0', async () => {
    const places = [place('cafe:a', 'Highlands Coffee')];
    const search: SearchFn = async () => [cand(ID1, 'Highlands Coffee')];
    const refusing: PlaceIdStore = {
      listUnresolved: async () => places,
      setPlaceId: async () => false,
    };
    await assert.rejects(
      runResolve(refusing, search, parseResolveArgs(['--apply', '--expect', '1'])),
      /0 of 1 place\(s\) were written/
    );
  });

  it('stops at once on a 400 that names an invalid or expired key, not on any other 400', async () => {
    const invalid = (async () =>
      new Response(
        JSON.stringify({
          error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
        }),
        { status: 400 }
      )) as unknown as typeof fetch;
    await assert.rejects(createGoogleSearch('k', invalid)(place('cafe:a', 'x')), GoogleStopError);
    const other = (async () =>
      new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT' } }), {
        status: 400,
      })) as unknown as typeof fetch;
    await assert.rejects(createGoogleSearch('k', other)(place('cafe:a', 'x')), error => {
      assert.ok(!(error instanceof GoogleStopError), 'a plain 400 is a failed place, not a stop');
      return true;
    });
  });

  it('stops on an expired key and on the message-only form, not on a malformed query', async () => {
    const answer = (body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status: 400 })) as unknown as typeof fetch;
    for (const body of [
      { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_EXPIRED' }] } },
      {
        error: {
          status: 'INVALID_ARGUMENT',
          message: 'API key not valid. Please pass a valid API key.',
        },
      },
    ]) {
      await assert.rejects(
        createGoogleSearch('k', answer(body))(place('cafe:a', 'x')),
        GoogleStopError
      );
    }
    await assert.rejects(
      createGoogleSearch(
        'k',
        answer({ error: { status: 'INVALID_ARGUMENT', message: 'Invalid text query.' } })
      )(place('cafe:a', 'x')),
      error => !(error instanceof GoogleStopError)
    );
  });

  it('exits red only when every search of the run failed', () => {
    const p = place('cafe:a', 'x');
    const plan = (over: Partial<ResolvePlan>): ResolvePlan => ({
      considered: 3,
      searched: 3,
      writes: [],
      noMatch: [],
      ambiguous: [],
      failed: [],
      stoppedEarly: null,
      ...over,
    });
    const f = { place: p, reason: 'timeout' };
    assert.throws(() => assertSomeSearchSucceeded(plan({ failed: [f, f, f] })), /all 3 search/);
    assert.doesNotThrow(() => assertSomeSearchSucceeded(plan({ searched: 0 })));
    assert.doesNotThrow(() => assertSomeSearchSucceeded(plan({ failed: [f, f] })));
    assert.doesNotThrow(() =>
      assertSomeSearchSucceeded(plan({ searched: 3, failed: [f, f], stoppedEarly: 'x' }))
    );
  });

  it('--only pins the places and fails on a key that is not there', async () => {
    const places = [place('cafe:a', 'Highlands Coffee'), place('cafe:b', 'Phúc Long')];
    const { store } = fakeStore(places);
    const calls: string[] = [];
    const search: SearchFn = async p => {
      calls.push(p.modelKey);
      return [cand(ID1, p.name)];
    };
    const result = await runResolve(store, search, parseResolveArgs(['--only', 'cafe:a']));
    assert.deepEqual(calls, ['cafe:a']);
    assert.equal(result.plan.writes.length, 1);
    await assert.rejects(
      runResolve(store, search, parseResolveArgs(['--only', 'cafe:zzz'])),
      /names no unresolved/
    );
  });

  it('stops at once on a Google quota or key refusal, and at --max-calls', async () => {
    const places = Array.from({ length: 10 }, (_, i) => place(`cafe:${i}`, `Quán ${i}`));
    let calls = 0;
    const quota: SearchFn = async () => {
      calls++;
      throw new GoogleStopError('Google answered 429');
    };
    const stopped = await runResolve(fakeStore(places).store, quota, parseResolveArgs([]));
    assert.match(stopped.plan.stoppedEarly ?? '', /429/);
    assert.ok(calls <= 4, `no retry storm: ${calls} calls`);
    await assert.rejects(
      runResolve(fakeStore(places).store, quota, parseResolveArgs(['--apply', '--expect', '0'])),
      /stopped early/
    );
    let used = 0;
    const count: SearchFn = async () => {
      used++;
      return [];
    };
    const capped = await runResolve(
      fakeStore(places).store,
      count,
      parseResolveArgs(['--max-calls', '3'])
    );
    assert.equal(used, 3);
    assert.match(capped.plan.stoppedEarly ?? '', /max-calls/);
  });

  it('asks Google for the id, name and location only, with the key in a header and a 250 m bias', async () => {
    let seen: { url: string; headers: Headers; body: Record<string, unknown> } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return Response.json({
        places: [
          {
            id: ID1,
            displayName: { text: 'Highlands Coffee' },
            location: { latitude: 10.7769, longitude: 106.7009 },
          },
        ],
      });
    }) as unknown as typeof fetch;
    const out = await createGoogleSearch('k', fetchImpl)(place('cafe:a', 'Highlands Coffee'));
    assert.deepEqual(out, [{ id: ID1, name: 'Highlands Coffee', lat: 10.7769, lng: 106.7009 }]);
    assert.equal(
      seen!.headers.get('X-Goog-FieldMask'),
      'places.id,places.displayName,places.location'
    );
    assert.equal(seen!.headers.get('X-Goog-Api-Key'), 'k');
    assert.ok(!seen!.url.includes('key='));
    assert.deepEqual(
      (seen!.body.locationBias as { circle: { radius: number } }).circle.radius,
      250
    );
    const refused = (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch;
    await assert.rejects(createGoogleSearch('k', refused)(place('cafe:a', 'x')), GoogleStopError);
  });

  it('reaches the database with the secret key or the rate_worker sign-in, and with nothing else', async () => {
    const missing = /Missing SUPABASE_URL .*RATE_WORKER_PASSWORD, in environment/;
    await assert.rejects(createResolveClient({}), missing);
    await assert.rejects(
      createResolveClient({
        SUPABASE_URL: 'https://x.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: 'pk',
        RATE_WORKER_EMAIL: 'w@example.test',
      }),
      missing,
      'a worker sign-in without its password stops before any network call'
    );
  });

  it('createSupabasePlaceIdStore chunks >150 --only model_keys to <= 100 per .in() query and merges deterministically (DOS/Rate#4898)', async () => {
    const total = 175;
    const dbRows = Array.from({ length: total }, (_, idx) => {
      const rev = total - 1 - idx;
      return {
        master_id: `id-${String(rev + 1).padStart(4, '0')}`,
        address: `${idx + 1} Nguyen Hue`,
        geo_lat: 10.7769,
        geo_lng: 106.7009,
        google_place_id: null,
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
        is() {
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

    const store = createSupabasePlaceIdStore(
      fakeClient as unknown as Parameters<typeof createSupabasePlaceIdStore>[0]
    );
    const keysWithDuplicates = [
      ...dbRows.map(r => r.master_products.model_key),
      dbRows[0]!.master_products.model_key,
      dbRows[150]!.master_products.model_key,
    ];

    const unresolved = await store.listUnresolved(keysWithDuplicates);
    assert.equal(inCalls.length, 2, '175 unique keys should split into 2 .in() chunks');
    for (const call of inCalls) {
      assert.equal(call.col, 'master_products.model_key');
      assert.ok(
        call.size > 0 && call.size <= 100,
        `expected <= 100 keys per .in() query, got ${call.size}`
      );
    }
    assert.equal(unresolved.length, total);
    assert.deepEqual(
      unresolved.map(r => r.masterId),
      dbRows.map(r => r.master_id).sort()
    );

    inCalls.length = 0;
    assert.deepEqual(await store.listUnresolved([]), []);
    assert.equal(inCalls.length, 0);
  });
});
