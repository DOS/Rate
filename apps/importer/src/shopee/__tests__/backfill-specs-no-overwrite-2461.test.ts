/**
 * DOS/Rate#2461: a backfill fills, it never erases. The Rate Services dry run 47062614194
 * planned `has_5g: false -> null` on four Wi-Fi iPads and 44 updates that changed no field.
 * A null or empty value never replaces a stored non-empty one (`false` and `0` are values),
 * and a write that changes nothing is a `noop`: not planned, not counted, not written.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY,
  FLAGSHIP_DEVICES_TO_SEED,
} from '../flagship-seed-data.js';
import {
  canonicalMasterUpdate,
  isEmptySpecValue,
  runMasterSpecsBackfillWith,
  specUpdateChanges,
  withoutEmptyOverwrites,
  type BackfillSpecsDeps,
} from '../jobs/backfill-specs.js';
import type { RateSupabaseClient } from '../types.js';

const IPAD = 'apple:ipad-a16:128gb';
const IPAD_2 = 'apple:ipad-mini-8:128gb';
const CANONICAL = 'apple:iphone-15:128gb';

interface Write {
  id: unknown;
  payload: Record<string, unknown>;
}

/** A stand-in rate client: lookups by model_key answer from `existing`, writes are recorded. */
function mockClient(existing: Record<string, Record<string, unknown>>) {
  const writes: Write[] = [];
  const client = {
    from(table: string) {
      let key: unknown;
      let payload: Record<string, unknown> | undefined;
      const builder = {
        select: () => builder,
        eq(column: string, value: unknown) {
          if (column === 'model_key') key = value;
          if (column === 'id' && payload) writes.push({ id: value, payload });
          return builder;
        },
        gt: () => builder,
        order: () => builder,
        limit: () => Promise.resolve({ data: [], error: null }),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'master_products' && typeof key === 'string'
                ? (existing[key] ?? null)
                : null,
            error: null,
          }),
        update(next: Record<string, unknown>) {
          payload = next;
          return builder;
        },
        then<T>(resolve: (value: { data: unknown; error: null }) => T) {
          const data = table === 'categories' ? [{ id: 'cat-1', slug: 'smartphones' }] : [];
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes };
}

const deps: BackfillSpecsDeps = {
  enricher: { isConfigured: () => false },
  matcher: { enrichMasterProductById: async () => true },
};

const quiet = async <T>(run: () => Promise<T>): Promise<{ result: T; text: string }> => {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    return { result: await run(), text: lines.join('\n') };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
  }
};

test('false, 0 and a stated value are values; null, blank, NaN, [] and {} are empty', () => {
  for (const v of [false, 0, true, 'x', 4, ['a'], { a: 1 }])
    assert.equal(isEmptySpecValue(v), false);
  for (const v of [null, undefined, '', '  ', Number.NaN, [], {}]) {
    assert.equal(isEmptySpecValue(v), true);
  }
});

test('false -> null and value -> null are dropped; "" -> value and null -> value are kept', () => {
  const stored = {
    has_5g: false,
    ram_gb: 8,
    colors: ['Silver'],
    description: '',
    storage_gb: null,
  };
  const payload = {
    has_5g: null,
    ram_gb: undefined,
    colors: [],
    description: 'A real description',
    storage_gb: 128,
    updated_at: '2026-12-03T00:00:00.000Z',
  };
  assert.deepEqual(withoutEmptyOverwrites(stored, payload), {
    description: 'A real description',
    storage_gb: 128,
    updated_at: '2026-12-03T00:00:00.000Z',
  });
  // Both empty: nothing to protect, nothing to write.
  assert.deepEqual(withoutEmptyOverwrites({ has_5g: null }, { has_5g: null }), { has_5g: null });
  assert.deepEqual(specUpdateChanges({ has_5g: null }, { has_5g: null }), []);
  // `false` over a stored `true` is a real change and stays.
  assert.deepEqual(withoutEmptyOverwrites({ has_5g: true }, { has_5g: false }), { has_5g: false });
});

test('an empty diff has no lines, even for 10.9 and "10.9" or none and null', () => {
  assert.deepEqual(
    specUpdateChanges(
      { screen_size_inch: '10.9', has_5g: null, specifications: { display: { size: 10.9 } } },
      { screen_size_inch: 10.9, has_5g: undefined, specifications: { display: { size: 10.9 } } }
    ),
    []
  );
  assert.deepEqual(specUpdateChanges({ ram_gb: 4 }, { ram_gb: 8 }), ['ram_gb: 4 -> 8']);
});

test('a seed never plans an empty value over a stored one: has_5g false stays on a Wi-Fi iPad', async () => {
  const seed = FLAGSHIP_DEVICES_TO_SEED.find(s => s.model_key === IPAD)!;
  assert.equal(seed.has_5g, null, 'the iPad seed has no 5G value to write');
  const stored = {
    id: 'ipad-1',
    has_5g: false,
    colors: ['Stored colour'],
    description: 'Stored description',
    specifications: {},
    key_specs: {},
  };
  const dry = mockClient({ [IPAD]: stored });
  const { result, text } = await quiet(() =>
    runMasterSpecsBackfillWith(dry.client, deps, { only: [IPAD], expect: 1 })
  );
  assert.equal(result.planned, 1);
  assert.doesNotMatch(text, /has_5g: false -> null/);
  assert.doesNotMatch(text, /colors: .* -> \(none\)/);

  const live = mockClient({ [IPAD]: stored });
  await quiet(() =>
    runMasterSpecsBackfillWith(live.client, deps, { only: [IPAD], expect: 1, apply: true })
  );
  assert.equal(live.writes.length, 1);
  const payload = live.writes[0]!.payload;
  for (const [column, value] of Object.entries(payload)) {
    const before = (stored as Record<string, unknown>)[column];
    assert.ok(
      !(isEmptySpecValue(value) && !isEmptySpecValue(before)),
      `${column}: an empty value is planned over ${JSON.stringify(before)}`
    );
  }
  assert.equal(Object.hasOwn(payload, 'has_5g'), false, 'has_5g is left out, so false stays');
});

test('an empty stored value is filled', async () => {
  const seed = FLAGSHIP_DEVICES_TO_SEED.find(s => s.model_key === IPAD)!;
  const live = mockClient({
    [IPAD]: { id: 'ipad-1', description: '', storage_gb: null, specifications: {}, key_specs: {} },
  });
  await quiet(() =>
    runMasterSpecsBackfillWith(live.client, deps, { only: [IPAD], expect: 1, apply: true })
  );
  const payload = live.writes[0]!.payload;
  assert.equal(payload.description, seed.description);
  assert.equal(payload.storage_gb, seed.storage_gb);
});

test('a master that already holds every value is a noop: not planned, counted or written', async () => {
  const first = mockClient({
    [IPAD]: { id: 'ipad-1', specifications: {}, key_specs: {} },
    [IPAD_2]: { id: 'ipad-2', specifications: {}, key_specs: {} },
  });
  await quiet(() =>
    runMasterSpecsBackfillWith(first.client, deps, { only: [IPAD, IPAD_2], expect: 2, apply: true })
  );
  assert.equal(first.writes.length, 2);
  const filled = (id: string) => {
    const payload = first.writes.find(w => w.id === id)!.payload;
    const columns = Object.fromEntries(Object.entries(payload).filter(([k]) => k !== 'updated_at'));
    return { id, ...columns };
  };

  // Second run: IPAD already holds everything, IPAD_2 still lacks one value.
  const second = mockClient({
    [IPAD]: filled('ipad-1'),
    [IPAD_2]: { ...filled('ipad-2'), description: '' },
  });
  const dry = await quiet(() =>
    runMasterSpecsBackfillWith(second.client, deps, { only: [IPAD, IPAD_2], expect: 1 })
  );
  assert.equal(dry.result.planned, 1, 'only the real fill is planned');
  assert.equal(dry.result.catalogUpdated, 1);
  assert.equal(dry.result.noop, 1);
  assert.match(dry.text, /1 master\(s\) already hold every value/);

  const live = mockClient({
    [IPAD]: filled('ipad-1'),
    [IPAD_2]: { ...filled('ipad-2'), description: '' },
  });
  const applied = await quiet(() =>
    runMasterSpecsBackfillWith(live.client, deps, { only: [IPAD, IPAD_2], expect: 1, apply: true })
  );
  assert.equal(applied.result.noop, 1);
  assert.deepEqual(
    live.writes.map(w => w.id),
    ['ipad-2'],
    'the noop master gets no write, not even a timestamp'
  );

  // All noop: nothing planned, nothing written.
  const none = mockClient({ [IPAD]: filled('ipad-1'), [IPAD_2]: filled('ipad-2') });
  const quietRun = await quiet(() =>
    runMasterSpecsBackfillWith(none.client, deps, { only: [IPAD, IPAD_2], expect: 0, apply: true })
  );
  assert.equal(quietRun.result.planned, 0);
  assert.equal(quietRun.result.noop, 2);
  assert.equal(none.writes.length, 0);
});

test('a canonical master that already holds the entry is a noop too', async () => {
  const entry = CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY[CANONICAL]!;
  const base = { id: 'canon-1', name: 'Canonical', specifications: {}, key_specs: {} };
  const filled = { ...base, ...canonicalMasterUpdate(base, entry) };
  const noop = mockClient({ [CANONICAL]: filled });
  const { result } = await quiet(() =>
    runMasterSpecsBackfillWith(noop.client, deps, { only: [CANONICAL], expect: 0, apply: true })
  );
  assert.equal(result.planned, 0);
  assert.equal(result.noop, 1);
  assert.equal(noop.writes.length, 0);

  // A stored value the entry would empty is kept, and the rest still fills.
  const kept = mockClient({ [CANONICAL]: { ...base, has_5g: false, ram_gb: 99 } });
  await quiet(() =>
    runMasterSpecsBackfillWith(kept.client, deps, { only: [CANONICAL], expect: 1, apply: true })
  );
  const payload = kept.writes[0]!.payload;
  for (const column of ['has_5g', 'ram_gb', 'storage_gb', 'screen_size_inch', 'battery_mah']) {
    const value = payload[column];
    const before = (column === 'has_5g' ? false : column === 'ram_gb' ? 99 : null) as unknown;
    assert.ok(
      !(isEmptySpecValue(value) && !isEmptySpecValue(before)),
      `${column}: an empty value is planned over ${String(before)}`
    );
  }
});
