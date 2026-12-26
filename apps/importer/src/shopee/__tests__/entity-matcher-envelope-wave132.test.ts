/**
 * DOS/Rate#5162: `EntityMatcher` must fail closed on PostgREST outages, malformed envelopes and
 * wrong-shape `data`, so none of them reads as "not found" and seeds a duplicate master or Item.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import type { NormalizedProductCandidate } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

/** `<table>.<select|upsert|update>:<columns>` for a query, `rpc.<name>` for an RPC. */
type Responder = () => unknown;

const TIER1 = 'master_products.select:id, name, model_key, brand';
const WINNER = 'master_products.select:id, brand, model_key';
const ITEM_ID = 'master_products.select:item_id';
const VARIANTS = 'master_products.select:id, variant_key, variant_name, sort_order, status';
const ENRICH_ROW =
  'master_products.select:id, category_id, brand, model, storage_gb, ram_gb, screen_size_inch, battery_mah, has_5g, name, description, colors, specifications, key_specs';
const FIND_ITEM = 'items.select:id, item_key, category_id, brand';
const PARENT_ITEM = 'items.select:id, status, description, specifications, key_specs, images';
const CATEGORY = 'categories.select:slug';
const UPSERT = 'master_products.upsert:id';
const ITEM_UPDATE = 'items.update:';
const MASTER_UPDATE = 'master_products.update:';

const ok = (data: unknown) => () => ({ data, error: null, status: 200 });

const DEFAULTS: Record<string, Responder> = {
  [TIER1]: ok(null),
  [WINNER]: ok({ id: 'winner', brand: 'Apple', model_key: 'apple:iphone-16-pro:256gb' }),
  [ITEM_ID]: ok({ item_id: 'item-1' }),
  [VARIANTS]: ok([]),
  [FIND_ITEM]: ok({ id: 'item-1', item_key: 'apple:iphone-16-pro', brand: 'Apple' }),
  [PARENT_ITEM]: ok({ id: 'item-1', status: 'published' }),
  [CATEGORY]: ok({ slug: 'smartphones' }),
  [UPSERT]: () => ({ data: [{ id: 'seeded' }], error: null, status: 201 }),
  [ITEM_UPDATE]: () => ({ data: null, error: null, status: 204 }),
  [MASTER_UPDATE]: () => ({ data: null, error: null, status: 204 }),
  'rpc.match_item': ok([]),
  'rpc.match_master_product': ok([]),
};

function makeClient(overrides: Record<string, Responder> = {}) {
  const calls: string[] = [];
  const run = async (op: string): Promise<unknown> => {
    calls.push(op);
    const respond = overrides[op] ?? DEFAULTS[op];
    assert.ok(respond, `unexpected operation ${op}`);
    return respond();
  };
  const client = {
    from(table: string) {
      const start = (kind: string, initialCols = '') => {
        let cols = initialCols;
        const builder = {
          select(selected: string) {
            cols = selected;
            return builder;
          },
          eq: () => builder,
          limit: () => builder,
          maybeSingle: () => builder,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            run(`${table}.${kind}:${cols}`).then(resolve, reject),
        };
        return builder;
      };
      return {
        select: (cols: string) => start('select', cols),
        upsert: () => start('upsert'),
        update: () => start('update'),
      };
    },
    rpc: (name: string) => run(`rpc.${name}`),
  } as unknown as RateSupabaseClient;
  return { client, calls };
}

function candidate(overrides: Record<string, unknown> = {}): NormalizedProductCandidate {
  return {
    category_slug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    model_key: 'apple:iphone-16-pro:256gb',
    item_key: 'apple:iphone-16-pro',
    item_name: 'Apple iPhone 16 Pro',
    variant_key: '256gb',
    variant_known: true,
    variant_source: 'title',
    storage_gb: 256,
    ram_gb: 8,
    screen_size_inch: 6.3,
    battery_mah: 3582,
    has_5g: true,
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    images: [],
    ...overrides,
  } as unknown as NormalizedProductCandidate;
}

const enricher = {
  enrichCandidate: async <T>(value: T) => value,
  fetchSpecsFromAi: async () => ({
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
  }),
} as unknown as AiSpecEnricher;

function matcherFor(overrides: Record<string, Responder>, itemModel: 'off' | 'item' = 'off') {
  const { client, calls } = makeClient(overrides);
  const matcher = new EntityMatcher(client, enricher, itemModel === 'item' ? { itemModel } : {});
  return { matcher, calls };
}

function throwingGetter(key: string): unknown {
  return Object.defineProperty({ data: null, error: null, status: 200 }, key, {
    enumerable: true,
    get() {
      throw new Error(`${key} getter`);
    },
  });
}

/** Unreadable once awaited. A revoked Proxy never gets this far: `await` itself throws on it. */
function unreadableProxy(): unknown {
  const refuse = () => {
    throw new TypeError('trap');
  };
  return new Proxy(
    {},
    { get: () => undefined, getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse }
  );
}

const status = (value: unknown) => () => ({ data: null, error: null, status: value });
const error = (value: unknown) => () => ({ data: null, error: value, status: 200 });

/** Responses no call may accept, not even a bare update. */
const BAD_ENVELOPES: ReadonlyArray<readonly [string, Responder]> = [
  ['null envelope', () => null],
  ['undefined envelope', () => undefined],
  ['string envelope', () => '502 Bad Gateway'],
  ['array envelope', () => []],
  ['unreadable Proxy envelope', unreadableProxy],
  ['empty envelope', () => ({})],
  ...[0, -0, 100, 199, 300, 302, 401, 404, 500, 503, 200.5, Number.NaN, '200', null].map(
    value =>
      [`status ${Object.is(value, -0) ? '-0' : JSON.stringify(value)}`, status(value)] as const
  ),
  ['string error', error('502 Bad Gateway')],
  ['number error', error(502)],
  ['boolean error', error(true)],
  ['array error', error([])],
  ['Error error', error(new Error('fetch failed'))],
  ['plain error without a message', error({})],
  ['class-instance error', error(new Map())],
  ['throwing error getter', () => throwingGetter('error')],
  ['throwing status getter', () => throwingGetter('status')],
];

/** Also refused by every call that must return data. */
const BAD_READ_ENVELOPES: typeof BAD_ENVELOPES = [
  ...BAD_ENVELOPES,
  ['status 204', status(204)],
  ['missing data', () => ({ error: null, status: 200 })],
  ['throwing data getter', () => throwingGetter('data')],
];

const NON_ROWS: ReadonlyArray<readonly [string, unknown]> = [
  ['array', []],
  ['string', 'row'],
  ['number', 0],
  ['boolean', false],
  ['Date', new Date(0)],
];
const NON_LISTS: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['record', {}],
  ['string', 'rows'],
  ['number', 0],
  ['boolean', false],
];
const shaped = (shapes: typeof NON_ROWS) =>
  shapes.map(([name, data]) => [`${name} data`, ok(data)] as const);

const BAD_ROW_READS = [...BAD_READ_ENVELOPES, ...shaped(NON_ROWS)];
const BAD_LIST_READS = [
  ...BAD_READ_ENVELOPES,
  ...shaped(NON_LISTS),
  // Valid list data, so only the status check can refuse these.
  ...[0, 204, 302, 503].map(
    value =>
      [`status ${value} with a list`, () => ({ data: [], error: null, status: value })] as const
  ),
];
/** A row that exists but has no usable id is not "not found". */
const ROWS_WITHOUT_ID = [
  ['row without id', ok({})],
  ['row with a non-string id', ok({ id: {} })],
] as const;

const resolveMaster = (m: EntityMatcher) => m.resolveOrCreateMasterProduct(candidate());
const resolveItem = (m: EntityMatcher) => m.resolveItemAndVariant(candidate());

test('a failed Tier 1 or Tier 2 lookup never falls through to a new master', async () => {
  for (const [name, respond] of [...BAD_ROW_READS, ...ROWS_WITHOUT_ID]) {
    const { matcher, calls } = matcherFor({ [TIER1]: respond });
    await assert.rejects(resolveMaster(matcher), /Tier 1 exact lookup failed: ./, name);
    assert.deepEqual(calls, [TIER1], name);
  }
  for (const [name, respond] of BAD_LIST_READS) {
    const { matcher, calls } = matcherFor({ 'rpc.match_master_product': respond });
    await assert.rejects(resolveMaster(matcher), /Tier 2 fuzzy match failed: ./, name);
    assert.ok(!calls.includes(UPSERT), name);
  }
});

test('a failed master upsert or race-winner lookup throws', async () => {
  for (const [name, respond] of BAD_LIST_READS) {
    const { matcher, calls } = matcherFor({ [UPSERT]: respond });
    await assert.rejects(resolveMaster(matcher), /Failed to create master product/, name);
    assert.ok(!calls.includes(WINNER), name);
  }
  for (const [name, respond] of [...BAD_ROW_READS, ['no row', ok(null)] as const]) {
    const { matcher } = matcherFor({ [UPSERT]: ok([]), [WINNER]: respond });
    await assert.rejects(resolveMaster(matcher), /race lost and winner fetch failed/, name);
  }
});

test('failed Item lookups never create an Item or variant', async () => {
  const cases = [
    [FIND_ITEM, [...BAD_ROW_READS, ...ROWS_WITHOUT_ID], /Item lookup by item_key .* failed/, {}],
    [
      VARIANTS,
      [...BAD_LIST_READS, ['null row', ok([null])], ['row without id', ok([{}])]],
      /Variant lookup for Item item-1 failed/,
      {},
    ],
    [PARENT_ITEM, BAD_ROW_READS, /Item profile lookup for item-1 failed/, {}],
    ['rpc.match_item', BAD_LIST_READS, /Item Tier 2 fuzzy match failed/, { [FIND_ITEM]: ok(null) }],
  ] as const;
  for (const [op, bad, message, setup] of cases) {
    for (const [name, respond] of bad) {
      const { matcher, calls } = matcherFor({ ...setup, [op]: respond }, 'item');
      await assert.rejects(resolveItem(matcher), message, `${op}: ${name}`);
      assert.ok(calls.includes(op), `${op}: ${name}`);
      assert.ok(!calls.includes(UPSERT), `${op}: ${name}`);
    }
  }
  for (const [name, respond] of BAD_ROW_READS) {
    const { matcher } = matcherFor({ [FIND_ITEM]: ok(null), [ITEM_ID]: respond }, 'item');
    await assert.rejects(resolveItem(matcher), /item_id lookup for master seeded failed/, name);
  }
});

test('valid responses still match and create, with or without a status', async () => {
  for (const extra of [{}, { status: 200 }, { status: 201 }]) {
    const reply = (data: unknown) => () => ({ data, error: null, ...extra });
    const seeded = matcherFor({
      [TIER1]: reply(null),
      'rpc.match_master_product': reply([]),
      [UPSERT]: reply([{ id: 'seeded' }]),
    });
    assert.deepEqual(await resolveMaster(seeded.matcher), { masterId: 'seeded', isNew: true });
    const exact = matcherFor({ [TIER1]: reply({ id: 'exact', brand: 'Apple' }) });
    assert.deepEqual(await resolveMaster(exact.matcher), { masterId: 'exact', isNew: false });
    const raced = matcherFor({ [UPSERT]: reply([]) });
    assert.deepEqual(await resolveMaster(raced.matcher), { masterId: 'winner', isNew: false });
  }
  const variant = matcherFor({}, 'item');
  const created = await resolveItem(variant.matcher);
  assert.equal(created.itemId, 'item-1');
  assert.equal(created.masterId, 'seeded');
  assert.equal(created.isNew, true);
});

test('a slug collision reported by PostgREST is still retried', async () => {
  let attempts = 0;
  const { matcher } = matcherFor({
    [UPSERT]: () =>
      ++attempts === 1
        ? { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 }
        : { data: [{ id: 'retried' }], error: null, status: 201 },
  });
  assert.deepEqual(await resolveMaster(matcher), { masterId: 'retried', isNew: true });
  assert.equal(attempts, 2);
});

test('enrichMasterProductById rejects a failed read or update and accepts a 204 update', async () => {
  const row = {
    id: 'm1',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    name: 'Apple iPhone 16 Pro 256GB',
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    colors: [],
  };
  for (const [name, respond] of BAD_ROW_READS) {
    const { matcher, calls } = matcherFor({ [ENRICH_ROW]: respond });
    await assert.rejects(matcher.enrichMasterProductById('m1'), /m1 lookup failed: ./, name);
    assert.deepEqual(calls, [ENRICH_ROW], name);
  }
  const missing = matcherFor({ [ENRICH_ROW]: ok(null) });
  await assert.rejects(missing.matcher.enrichMasterProductById('m1'), /m1 not found$/);

  for (const [name, respond] of BAD_ENVELOPES) {
    const { matcher } = matcherFor({ [ENRICH_ROW]: ok(row), [MASTER_UPDATE]: respond });
    await assert.rejects(
      matcher.enrichMasterProductById('m1'),
      /Failed to update enriched specs for m1: ./,
      name
    );
  }
  for (const respond of [
    status(204),
    () => ({ data: null, error: null }),
    () => ({ error: null }),
  ]) {
    const { matcher } = matcherFor({ [ENRICH_ROW]: ok(row), [MASTER_UPDATE]: respond });
    assert.equal(await matcher.enrichMasterProductById('m1'), true);
  }
});

type SyncMethods = {
  syncSeededExplicitItem(id: string, key: string, c: NormalizedProductCandidate): Promise<void>;
  syncExplicitVariantFields(
    existing: { id: string; variant_name: string | null; sort_order: number | null },
    c: NormalizedProductCandidate
  ): Promise<void>;
  resolveCategorySlugById(id: unknown): Promise<string | undefined>;
};
const internals = (m: EntityMatcher) => m as unknown as SyncMethods;

/** Runs `fn` and returns the events the matcher logged. */
async function loggedEvents(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const capture = (line: unknown) => void lines.push(String(line));
  Object.assign(console, { log: capture, warn: capture, error: capture });
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return lines.map(line => (JSON.parse(line) as { event: string }).event);
}

test('best-effort explicit syncs accept 204 silently and report every failed update', async () => {
  const c = candidate({
    explicit_item_name: 'Plan',
    explicit_variant_name: 'Monthly',
    sort_order: 1,
  });
  const item = (m: EntityMatcher) => internals(m).syncSeededExplicitItem('item-1', 'acme:plan', c);
  const variant = (m: EntityMatcher) =>
    internals(m).syncExplicitVariantFields({ id: 'm1', variant_name: null, sort_order: null }, c);
  const cases = [
    [ITEM_UPDATE, item, 'entity_match.explicit_item_sync_warn'],
    [MASTER_UPDATE, variant, 'entity_match.explicit_variant_sync_warn'],
  ] as const;
  for (const [op, sync, event] of cases) {
    const good = matcherFor({});
    assert.deepEqual(await loggedEvents(() => sync(good.matcher)), [], op);
    assert.deepEqual(good.calls, [op]);
    for (const [name, respond] of BAD_ENVELOPES) {
      const { matcher } = matcherFor({ [op]: respond });
      assert.deepEqual(await loggedEvents(() => sync(matcher)), [event], `${op}: ${name}`);
    }
  }

  // The name-only retry after a slug collision takes the same 204.
  let attempts = 0;
  const { matcher } = matcherFor({
    [ITEM_UPDATE]: () =>
      ++attempts === 1
        ? { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 }
        : { data: null, error: null, status: 204 },
  });
  assert.deepEqual(await loggedEvents(() => item(matcher)), [
    'entity_match.explicit_item_slug_collision',
  ]);
  assert.equal(attempts, 2);
});

test('a failed category lookup is not cached as "no category"', async () => {
  for (const [name, respond] of BAD_ROW_READS) {
    let failing = true;
    const { matcher, calls } = matcherFor({
      [CATEGORY]: () => (failing ? respond() : ok({ slug: 'smartphones' })()),
    });
    const events = await loggedEvents(async () => {
      assert.equal(await internals(matcher).resolveCategorySlugById('cat-1'), undefined, name);
    });
    assert.deepEqual(events, ['entity_match.category_lookup_failed'], name);
    failing = false;
    assert.equal(await internals(matcher).resolveCategorySlugById('cat-1'), 'smartphones', name);
    assert.equal(await internals(matcher).resolveCategorySlugById('cat-1'), 'smartphones', name);
    assert.equal(calls.length, 2, name);
  }
});
