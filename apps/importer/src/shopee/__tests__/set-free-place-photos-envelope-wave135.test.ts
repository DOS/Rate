/**
 * DOS/Rate#5205 (Wave 135): `createSupabasePlacePhotoStore` in `set-free-place-photos.ts` must
 * fail closed across every PostgREST read, CAS write, post-error re-read, item rollback, and
 * revert on non-2xx/204/205/0 statuses, malformed/non-plain envelopes, throwing getters / revoked
 * proxies, non-array `data`, non-plain `maybeSingle` payloads, and unbounded pagination loops.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_PLACE_PHOTO_PAGES,
  createSupabasePlacePhotoStore,
  type PlacePhotoWrite,
} from '../jobs/set-free-place-photos.js';
import type { RateSupabaseClient } from '../types.js';

interface RecordedCall {
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly single: boolean;
  readonly callIndex: number;
  readonly range?: readonly [number, number];
  readonly patch?: Record<string, unknown>;
}

type Responder = (call: RecordedCall) => unknown;

function makeClient(respond: Responder) {
  const calls: RecordedCall[] = [];
  const client = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      let range: [number, number] | undefined;
      let patch: Record<string, unknown> | undefined;

      const recordCall = (single: boolean): RecordedCall => {
        const call: RecordedCall = {
          table,
          op,
          single,
          callIndex: calls.length,
          ...(range ? { range } : {}),
          ...(patch ? { patch } : {}),
        };
        calls.push(call);
        return call;
      };

      const chain: Record<string, unknown> = {};
      const passthrough = () => chain;
      for (const name of ['eq', 'is', 'in', 'order']) {
        chain[name] = passthrough;
      }
      chain.select = () => chain;
      chain.update = (nextPatch: Record<string, unknown>) => {
        op = 'update';
        patch = nextPatch;
        return chain;
      };
      chain.range = (from: number, to: number) => {
        range = [from, to];
        return chain;
      };
      chain.maybeSingle = () =>
        new Promise((resolve, reject) => {
          try {
            resolve(respond(recordCall(true)));
          } catch (err) {
            reject(err);
          }
        });
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          resolve(respond(recordCall(false)));
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): unknown {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function selfRevokingEnvelopeProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function unreadableProxy(): unknown {
  const refuse = () => {
    throw new TypeError('proxy trap');
  };
  return new Proxy(
    {},
    { get: () => undefined, getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse }
  );
}

function throwingOwnDescProxy(): unknown {
  return new Proxy(
    {},
    {
      getPrototypeOf: () => Object.prototype,
      getOwnPropertyDescriptor: () => {
        throw new TypeError('SECRET_OWN_DESC_TRAP');
      },
    }
  );
}

function throwingLengthArray(): unknown {
  return new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LENGTH_GETTER');
      return undefined;
    },
  });
}

function throwingIndexArray(): unknown {
  const arr: unknown[] = [{}];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

function sparseArray(): unknown[] {
  return new Array<unknown>(1);
}

function throwingRowProp(key: string): Record<string, unknown> {
  return Object.defineProperty({ id: 'row-1' }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_ROW_${key}_GETTER`);
    },
  });
}

function makeWrite(overrides: Partial<PlacePhotoWrite> = {}): PlacePhotoWrite {
  const photoUrl = overrides.photoUrl ?? 'https://rexhotelsaigon.com/media/facade.jpg';
  return {
    masterId: 'm1',
    itemId: 'item-m1',
    slug: 'rex-hotel',
    modelKey: 'place:rex-hotel:standard',
    name: 'Rex Hotel Saigon',
    categorySlug: 'hotels',
    photoUrl,
    source: 'official_og_image',
    imageSource: {
      kind: 'free_place_photo',
      url: photoUrl,
      via: 'official_og_image',
      picked_at: '2026-12-26T00:00:00.000Z',
    },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-25T00:00:00.000Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

class CustomEnvelope {
  data: unknown[] = [];
  error = null;
  status = 200;
}

class CustomRow {
  id = 'r1';
  thumbnail = null;
  images: string[] = [];
}

const BAD_STATUS_CASES: ReadonlyArray<{ label: string; status: unknown; pattern: RegExp }> = [
  { label: 'status 0', status: 0, pattern: /HTTP status 0/ },
  { label: 'status -1', status: -1, pattern: /HTTP status -1/ },
  { label: 'status 100', status: 100, pattern: /HTTP status 100/ },
  { label: 'status 199', status: 199, pattern: /HTTP status 199/ },
  { label: 'status 204', status: 204, pattern: /HTTP status 204/ },
  { label: 'status 205', status: 205, pattern: /HTTP status 205/ },
  { label: 'status 300', status: 300, pattern: /HTTP status 300/ },
  { label: 'status 302', status: 302, pattern: /HTTP status 302/ },
  { label: 'status 400', status: 400, pattern: /HTTP status 400/ },
  { label: 'status 404', status: 404, pattern: /HTTP status 404/ },
  { label: 'status 500', status: 500, pattern: /HTTP status 500/ },
  { label: 'status 503', status: 503, pattern: /HTTP status 503/ },
  { label: 'status string', status: '200', pattern: /invalid HTTP status \(string\)/ },
  { label: 'status float', status: 200.5, pattern: /invalid HTTP status \(200\.5\)/ },
  { label: 'status NaN', status: Number.NaN, pattern: /invalid HTTP status \(NaN\)/ },
  { label: 'status Infinity', status: Number.POSITIVE_INFINITY, pattern: /invalid HTTP status/ },
  { label: 'status -0', status: -0, pattern: /invalid HTTP status \(-0\)/ },
  { label: 'status null', status: null, pattern: /invalid HTTP status \(object\)/ },
  { label: 'status boolean', status: true, pattern: /invalid HTTP status \(boolean\)/ },
];

const BAD_ENVELOPE_CASES: ReadonlyArray<{ label: string; value: unknown; pattern: RegExp }> = [
  { label: 'null envelope', value: null, pattern: /malformed response envelope/ },
  { label: 'undefined envelope', value: undefined, pattern: /malformed response envelope/ },
  { label: 'string envelope', value: 'ok', pattern: /malformed response envelope/ },
  { label: 'array envelope', value: [], pattern: /malformed response envelope/ },
  { label: 'Date envelope', value: new Date(), pattern: /malformed response envelope/ },
  { label: 'Map envelope', value: new Map(), pattern: /malformed response envelope/ },
  {
    label: 'class instance envelope',
    value: new CustomEnvelope(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'inherited prototype envelope',
    value: Object.create({ data: [], error: null, status: 200 }),
    pattern: /malformed response envelope/,
  },
  {
    label: 'revoked proxy envelope',
    value: () => selfRevokingEnvelopeProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'unreadable proxy envelope',
    value: () => unreadableProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'throwing ownPropDesc proxy',
    value: () => throwingOwnDescProxy(),
    pattern: /unreadable response envelope/,
  },
  { label: 'empty object envelope', value: {}, pattern: /empty response envelope/ },
  { label: 'status-only 200 envelope', value: { status: 200 }, pattern: /empty response envelope/ },
  {
    label: 'missing data with error null',
    value: { error: null },
    pattern: /response without data/,
  },
  {
    label: 'undefined data with error null',
    value: { data: undefined, error: null },
    pattern: /response without data/,
  },
  {
    label: 'non-null boolean error',
    value: { data: [], error: false },
    pattern: /no error detail/,
  },
  { label: 'non-null zero error', value: { data: [], error: 0 }, pattern: /no error detail/ },
  {
    label: 'non-null empty string error',
    value: { data: [], error: '' },
    pattern: /no error detail/,
  },
  {
    label: 'non-null string error',
    value: { data: [], error: 'upstream down' },
    pattern: /upstream down/,
  },
  {
    label: 'throwing error getter',
    value: throwingGetter('error', { data: [], status: 200 }),
    pattern: /error getter threw/,
  },
  {
    label: 'throwing status getter',
    value: throwingGetter('status', { data: [], error: null }),
    pattern: /status getter threw/,
  },
  {
    label: 'throwing data getter',
    value: throwingGetter('data', { error: null, status: 200 }),
    pattern: /data getter threw/,
  },
];

const BAD_ARRAY_DATA_CASES: ReadonlyArray<{ label: string; data: unknown; pattern: RegExp }> = [
  { label: 'null data', data: null, pattern: /non-array data/ },
  { label: 'object data', data: { id: '1' }, pattern: /non-array data/ },
  { label: 'string data', data: '[]', pattern: /non-array data/ },
  { label: 'number data', data: 123, pattern: /non-array data/ },
  { label: 'Map data', data: new Map(), pattern: /non-array data/ },
  { label: 'revoked proxy data', data: revokedProxy(), pattern: /non-array data/ },
  { label: 'throwing length array', data: throwingLengthArray(), pattern: /unreadable array data/ },
  { label: 'sparse array', data: sparseArray(), pattern: /malformed row at index 0/ },
  {
    label: 'throwing index array',
    data: throwingIndexArray(),
    pattern: /unreadable row at index 0/,
  },
  { label: 'null row', data: [null], pattern: /malformed row at index 0/ },
  { label: 'primitive row', data: ['row'], pattern: /malformed row at index 0/ },
  { label: 'Date row', data: [new Date()], pattern: /malformed row at index 0/ },
  { label: 'Map row', data: [new Map()], pattern: /malformed row at index 0/ },
  { label: 'class instance row', data: [new CustomRow()], pattern: /malformed row at index 0/ },
  {
    label: 'throwing row prop',
    data: [throwingRowProp('slug')],
    pattern: /unreadable row at index 0/,
  },
];

const BAD_MAYBE_SINGLE_DATA_CASES: ReadonlyArray<{
  label: string;
  data: unknown;
  pattern: RegExp;
}> = [
  { label: 'array data', data: [], pattern: /non-object maybeSingle data/ },
  { label: 'non-empty array data', data: [{ id: '1' }], pattern: /non-object maybeSingle data/ },
  { label: 'string data', data: 'row', pattern: /non-object maybeSingle data/ },
  { label: 'number data', data: 42, pattern: /non-object maybeSingle data/ },
  { label: 'boolean data', data: true, pattern: /non-object maybeSingle data/ },
  { label: 'Date data', data: new Date(), pattern: /non-object maybeSingle data/ },
  { label: 'Map data', data: new Map(), pattern: /non-object maybeSingle data/ },
  { label: 'class instance data', data: new CustomRow(), pattern: /non-object maybeSingle data/ },
  {
    label: 'inherited prototype data',
    data: Object.create({ thumbnail: null, images: [] }),
    pattern: /non-object maybeSingle data/,
  },
  { label: 'revoked proxy data', data: revokedProxy(), pattern: /non-object maybeSingle data/ },
  {
    label: 'throwing row prop',
    data: throwingRowProp('thumbnail'),
    pattern: /unreadable maybeSingle row/,
  },
];

test('#5205 listPlaces fails closed on invalid statuses, envelopes, and non-array data across categories, master_products, and place_details', async () => {
  // 1. categories failures
  for (const tc of BAD_STATUS_CASES) {
    const { client } = makeClient(() => ({ data: [], error: null, status: tc.status }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      { message: new RegExp(`^read categories: .*${tc.pattern.source}`) },
      `categories should reject ${tc.label}`
    );
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => (typeof tc.value === 'function' ? tc.value() : tc.value));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      { message: new RegExp(`^read categories: .*${tc.pattern.source}`) },
      `categories should reject ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.data, error: null, status: 200 }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listPlaces(),
      { message: new RegExp(`^read categories: .*${tc.pattern.source}`) },
      `categories should reject ${tc.label}`
    );
  }

  // 2. master_products failures (never return silent empty place list)
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: [], error: null, status: 205 }),
    () => ({ data: [], error: null, status: 302 }),
    () => ({ data: [], error: null, status: 0 }),
    () => ({ data: { id: 'm1' }, error: null, status: 200 }),
    () => new Date(),
    () => selfRevokingEnvelopeProxy(),
    () => throwingGetter('data', { error: null, status: 200 }),
  ]) {
    const { client } = makeClient(call => {
      if (call.table === 'categories') {
        return { data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).listPlaces(), {
      message: /^read master_products: /,
    });
  }

  // 3. place_details failures
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: [], error: null, status: 205 }),
    () => ({ data: [], error: null, status: 302 }),
    () => ({ data: [], error: null, status: 0 }),
    () => ({ data: 'invalid', error: null, status: 200 }),
    () => selfRevokingEnvelopeProxy(),
  ]) {
    const { client } = makeClient(call => {
      if (call.table === 'categories') {
        return { data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 };
      }
      if (call.table === 'master_products') {
        return {
          data: [
            {
              id: 'm1',
              slug: 'rex-hotel',
              model_key: 'place:rex-hotel:standard',
              name: 'Rex Hotel',
              category_id: 'cat-1',
              item_id: 'i1',
              images: [],
              thumbnail: null,
              metadata: {},
              updated_at: '2026-12-25T00:00:00Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).listPlaces(), {
      message: /^read place_details: /,
    });
  }
});

test('#5205 listPlaces bounds pagination loops on both categories and master_products', async () => {
  // categories pagination overflow
  const fullCategoryPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `cat-${i}`,
    slug: `cat-${i}`,
  }));
  const { client: catOverflowClient, calls: catCalls } = makeClient(() => ({
    data: fullCategoryPage,
    error: null,
    status: 206,
  }));
  await assert.rejects(() => createSupabasePlacePhotoStore(catOverflowClient).listPlaces(), {
    message: new RegExp(
      `^read categories: exceeded maximum pagination limit \\(${MAX_PLACE_PHOTO_PAGES} pages\\)$`
    ),
  });
  assert.equal(catCalls.length, MAX_PLACE_PHOTO_PAGES);

  // master_products pagination overflow
  const fullMasterPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${i}`,
    slug: `place-${i}`,
    model_key: `place:place-${i}:standard`,
    name: `Place ${i}`,
    category_id: 'cat-1',
    item_id: null,
    images: [],
    thumbnail: null,
    metadata: {},
    updated_at: '2026-12-25T00:00:00Z',
  }));
  const { client: masterOverflowClient, calls: masterCalls } = makeClient(call => {
    if (call.table === 'categories') {
      return { data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 };
    }
    return { data: fullMasterPage, error: null, status: 206 };
  });
  await assert.rejects(() => createSupabasePlacePhotoStore(masterOverflowClient).listPlaces(), {
    message: new RegExp(
      `^read master_products: exceeded maximum pagination limit \\(${MAX_PLACE_PHOTO_PAGES} pages\\)$`
    ),
  });
  assert.equal(
    masterCalls.filter(c => c.table === 'master_products').length,
    MAX_PLACE_PHOTO_PAGES
  );
});

test('#5205 listItems fails closed on invalid statuses, envelopes, and non-array data', async () => {
  for (const tc of BAD_STATUS_CASES) {
    const { client } = makeClient(() => ({ data: [], error: null, status: tc.status }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listItems(['i1']),
      { message: new RegExp(`^read items: .*${tc.pattern.source}`) },
      `listItems should reject ${tc.label}`
    );
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => (typeof tc.value === 'function' ? tc.value() : tc.value));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listItems(['i1']),
      { message: new RegExp(`^read items: .*${tc.pattern.source}`) },
      `listItems should reject ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.data, error: null, status: 200 }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).listItems(['i1']),
      { message: new RegExp(`^read items: .*${tc.pattern.source}`) },
      `listItems should reject ${tc.label}`
    );
  }
});

test('#5205 writePhoto validates items maybeSingle read and items update before touching master_products', async () => {
  const write = makeWrite();

  // Bad maybeSingle responses on initial items read
  for (const tc of BAD_MAYBE_SINGLE_DATA_CASES) {
    const { client, calls } = makeClient(() => ({ data: tc.data, error: null, status: 200 }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).writePhoto(write),
      { message: new RegExp(`^read items: .*${tc.pattern.source}`) },
      `writePhoto items read should reject ${tc.label}`
    );
    assert.equal(calls.length, 1);
  }
  for (const badStatus of [0, 199, 204, 205, 302, 503]) {
    const { client, calls } = makeClient(() => ({ data: null, error: null, status: badStatus }));
    await assert.rejects(() => createSupabasePlacePhotoStore(client).writePhoto(write), {
      message: new RegExp(`^read items: PostgREST returned HTTP status ${badStatus}$`),
    });
    assert.equal(calls.length, 1);
  }

  // Bad responses on items update must fail closed without touching master_products
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: [], error: null, status: 205 }),
    () => ({ data: [], error: null, status: 302 }),
    () => ({ data: [], error: null, status: 0 }),
    () => ({ data: 'not-an-array', error: null, status: 200 }),
    () => new Map(),
    () => selfRevokingEnvelopeProxy(),
    () => throwingGetter('status', { data: [{ id: 'item-m1' }], error: null }),
  ]) {
    const { client, calls } = makeClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: { images: [], thumbnail: null }, error: null, status: 200 };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).writePhoto(write), {
      message: /^write items: /,
    });
    assert.deepEqual(
      calls.map(c => `${c.table}.${c.op}`),
      ['items.select', 'items.update']
    );
  }
});

test('#5205 writePhoto routes error-less 503/204/205/302/0 and malformed master write responses into handleMasterWriteError instead of CAS-miss rollback', async () => {
  const write = makeWrite();

  for (const badMasterCase of [
    { label: '503', resp: { data: null, error: null, status: 503 }, msg: /HTTP status 503/ },
    { label: '204', resp: { data: null, error: null, status: 204 }, msg: /HTTP status 204/ },
    { label: '205', resp: { data: null, error: null, status: 205 }, msg: /HTTP status 205/ },
    { label: '302', resp: { data: null, error: null, status: 302 }, msg: /HTTP status 302/ },
    { label: '0', resp: { data: null, error: null, status: 0 }, msg: /HTTP status 0/ },
    {
      label: 'non-array data',
      resp: { data: { id: 'm1' }, error: null, status: 200 },
      msg: /non-array data/,
    },
    { label: 'non-plain envelope', resp: new Date(), msg: /malformed response envelope/ },
    {
      label: 'throwing data getter',
      resp: throwingGetter('data', { error: null, status: 200 }),
      msg: /data getter threw/,
    },
  ]) {
    // Subcase A: Master actually committed despite the broken HTTP response -> post-error re-read
    // runs, detects job photo on master, and leaves the linked item in place (zero rollback!).
    {
      const { client, calls } = makeClient(call => {
        if (call.table === 'items' && call.op === 'select') {
          return { data: { images: [], thumbnail: null }, error: null, status: 200 };
        }
        if (call.table === 'items' && call.op === 'update') {
          return { data: [{ id: 'item-m1' }], error: null, status: 200 };
        }
        if (call.table === 'master_products' && call.op === 'update') {
          return badMasterCase.resp;
        }
        if (call.table === 'master_products' && call.op === 'select') {
          return {
            data: { thumbnail: write.photoUrl, metadata: { image_source: write.imageSource } },
            error: null,
            status: 200,
          };
        }
        throw new Error(`unexpected call ${call.table}.${call.op}`);
      });

      await assert.rejects(
        () => createSupabasePlacePhotoStore(client).writePhoto(write),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /^write master_products: /);
          assert.match(err.message, badMasterCase.msg);
          assert.match(
            err.message,
            /post-error check shows master holds the job photo; item left in place/
          );
          return true;
        },
        `master committed after ${badMasterCase.label}`
      );
      assert.deepEqual(
        calls.map(c => `${c.table}.${c.op}`),
        ['items.select', 'items.update', 'master_products.update', 'master_products.select']
      );
    }

    // Subcase B: Master did NOT commit -> post-error re-read sees pre-job master -> rolls back item
    {
      const { client, calls } = makeClient(call => {
        if (call.table === 'items' && call.op === 'select') {
          return { data: { images: [], thumbnail: null }, error: null, status: 200 };
        }
        if (call.table === 'items' && call.op === 'update') {
          return { data: [{ id: 'item-m1' }], error: null, status: 200 };
        }
        if (call.table === 'master_products' && call.op === 'update') {
          return badMasterCase.resp;
        }
        if (call.table === 'master_products' && call.op === 'select') {
          return {
            data: { thumbnail: null, metadata: { existing: true } },
            error: null,
            status: 200,
          };
        }
        throw new Error(`unexpected call ${call.table}.${call.op}`);
      });

      await assert.rejects(
        () => createSupabasePlacePhotoStore(client).writePhoto(write),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /^write master_products: /);
          assert.match(err.message, badMasterCase.msg);
          assert.doesNotMatch(err.message, /item rollback failed/);
          return true;
        },
        `master not committed after ${badMasterCase.label}`
      );
      assert.deepEqual(
        calls.map(c => `${c.table}.${c.op}`),
        [
          'items.select',
          'items.update',
          'master_products.update',
          'master_products.select',
          'items.update',
        ]
      );
    }
  }
});

test('#5205 writePhoto post-error re-read fails closed on invalid status, envelope, or payload without rolling back item', async () => {
  const write = makeWrite();

  const badRereads: ReadonlyArray<{ label: string; resp: unknown; pattern: RegExp }> = [
    { label: '503', resp: { data: null, error: null, status: 503 }, pattern: /HTTP status 503/ },
    { label: '204', resp: { data: null, error: null, status: 204 }, pattern: /HTTP status 204/ },
    { label: '205', resp: { data: null, error: null, status: 205 }, pattern: /HTTP status 205/ },
    { label: '302', resp: { data: null, error: null, status: 302 }, pattern: /HTTP status 302/ },
    { label: '0', resp: { data: null, error: null, status: 0 }, pattern: /HTTP status 0/ },
    {
      label: 'array maybeSingle data',
      resp: { data: [], error: null, status: 200 },
      pattern: /non-object maybeSingle data/,
    },
    {
      label: 'Date maybeSingle data',
      resp: { data: new Date(), error: null, status: 200 },
      pattern: /non-object maybeSingle data/,
    },
    {
      label: 'Map maybeSingle data',
      resp: { data: new Map(), error: null, status: 200 },
      pattern: /non-object maybeSingle data/,
    },
    {
      label: 'revoked proxy envelope',
      resp: () => selfRevokingEnvelopeProxy(),
      pattern: /malformed response envelope/,
    },
    {
      label: 'throwing nested metadata getter',
      resp: () => ({
        data: { thumbnail: write.photoUrl, metadata: throwingGetter('image_source') },
        error: null,
        status: 200,
      }),
      pattern: /unreadable master metadata/,
    },
    {
      label: 'throwing nested image_source getter',
      resp: () => ({
        data: {
          thumbnail: write.photoUrl,
          metadata: { image_source: throwingGetter('kind') },
        },
        error: null,
        status: 200,
      }),
      pattern: /unreadable image_source metadata/,
    },
  ];

  for (const tc of badRereads) {
    const { client, calls } = makeClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: { images: [], thumbnail: null }, error: null, status: 200 };
      }
      if (call.table === 'items' && call.op === 'update') {
        return { data: [{ id: 'item-m1' }], error: null, status: 200 };
      }
      if (call.table === 'master_products' && call.op === 'update') {
        return { data: null, error: null, status: 503 };
      }
      if (call.table === 'master_products' && call.op === 'select') {
        return typeof tc.resp === 'function' ? tc.resp() : tc.resp;
      }
      throw new Error(`unexpected call ${call.table}.${call.op}`);
    });

    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).writePhoto(write),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /master state unknown because post-error read failed: /);
        assert.match(err.message, tc.pattern);
        assert.match(err.message, /item left in place/);
        return true;
      },
      `post-error reread should fail closed on ${tc.label}`
    );
    // Must NOT attempt item rollback (no second items.update)
    assert.deepEqual(
      calls.map(c => `${c.table}.${c.op}`),
      ['items.select', 'items.update', 'master_products.update', 'master_products.select']
    );
  }
});

test('#5205 writePhoto rollbackItemIfNeeded validates rollback envelope/status on both CAS miss and master write error', async () => {
  const write = makeWrite();

  const badRollbacks: ReadonlyArray<{ label: string; resp: unknown; pattern: RegExp }> = [
    { label: '503', resp: { data: null, error: null, status: 503 }, pattern: /HTTP status 503/ },
    { label: '204', resp: { data: null, error: null, status: 204 }, pattern: /HTTP status 204/ },
    { label: '205', resp: { data: null, error: null, status: 205 }, pattern: /HTTP status 205/ },
    { label: '302', resp: { data: null, error: null, status: 302 }, pattern: /HTTP status 302/ },
    { label: '0', resp: { data: null, error: null, status: 0 }, pattern: /HTTP status 0/ },
    {
      label: 'non-array data',
      resp: { data: { id: 'item-m1' }, error: null, status: 200 },
      pattern: /non-array data/,
    },
    { label: 'non-plain envelope', resp: new Map(), pattern: /malformed response envelope/ },
    {
      label: 'throwing status getter',
      resp: throwingGetter('status', { data: [], error: null }),
      pattern: /status getter threw/,
    },
  ];

  for (const tc of badRollbacks) {
    // Path 1: Genuine 0-row CAS miss followed by broken rollback response
    {
      let itemUpdates = 0;
      const { client } = makeClient(call => {
        if (call.table === 'items' && call.op === 'select') {
          return { data: { images: [], thumbnail: null }, error: null, status: 200 };
        }
        if (call.table === 'items' && call.op === 'update') {
          itemUpdates += 1;
          return itemUpdates === 1
            ? { data: [{ id: 'item-m1' }], error: null, status: 200 }
            : tc.resp;
        }
        if (call.table === 'master_products' && call.op === 'update') {
          return { data: [], error: null, status: 200 }; // valid 0-row CAS miss
        }
        throw new Error(`unexpected call ${call.table}.${call.op}`);
      });

      await assert.rejects(
        () => createSupabasePlacePhotoStore(client).writePhoto(write),
        { message: new RegExp(`^rollback items after master CAS miss: .*${tc.pattern.source}`) },
        `CAS-miss rollback should report ${tc.label}`
      );
    }

    // Path 2: Master write error + clean re-read followed by broken rollback response
    {
      let itemUpdates = 0;
      const { client } = makeClient(call => {
        if (call.table === 'items' && call.op === 'select') {
          return { data: { images: [], thumbnail: null }, error: null, status: 200 };
        }
        if (call.table === 'items' && call.op === 'update') {
          itemUpdates += 1;
          return itemUpdates === 1
            ? { data: [{ id: 'item-m1' }], error: null, status: 200 }
            : tc.resp;
        }
        if (call.table === 'master_products' && call.op === 'update') {
          return { data: null, error: { message: 'deadlock' }, status: 500 };
        }
        if (call.table === 'master_products' && call.op === 'select') {
          return { data: { thumbnail: null, metadata: {} }, error: null, status: 200 };
        }
        throw new Error(`unexpected call ${call.table}.${call.op}`);
      });

      await assert.rejects(
        () => createSupabasePlacePhotoStore(client).writePhoto(write),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /^write master_products: deadlock \(item rollback failed: /);
          assert.match(err.message, tc.pattern);
          return true;
        },
        `post-error rollback should report ${tc.label}`
      );
    }
  }
});

test('#5205 restorePhoto fails closed across initial read, item restore, orphaned item restore, master restore, and retry reread', async () => {
  const write = makeWrite();
  const holdingMasterRow = {
    thumbnail: write.photoUrl,
    updated_at: '2026-12-26T00:00:00.000Z',
    item_id: write.itemId,
    metadata: { existing: true, image_source: write.imageSource },
  };

  // 1. Initial readMaster maybeSingle failures
  for (const tc of BAD_MAYBE_SINGLE_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.data, error: null, status: 200 }));
    await assert.rejects(
      () => createSupabasePlacePhotoStore(client).restorePhoto(write),
      { message: new RegExp(`^read master_products: .*${tc.pattern.source}`) },
      `restorePhoto initial read should reject ${tc.label}`
    );
  }
  for (const badStatus of [0, 199, 204, 205, 302, 503]) {
    const { client } = makeClient(() => ({ data: null, error: null, status: badStatus }));
    await assert.rejects(() => createSupabasePlacePhotoStore(client).restorePhoto(write), {
      message: new RegExp(`^read master_products: PostgREST returned HTTP status ${badStatus}$`),
    });
  }

  // 2. Orphaned item-only restore failure (master in pre-job state)
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: [], error: null, status: 205 }),
    () => ({ data: [], error: null, status: 302 }),
    () => ({ data: [], error: null, status: 0 }),
    () => ({ data: 'bad', error: null, status: 200 }),
  ]) {
    const { client } = makeClient(call => {
      if (call.table === 'master_products') {
        return {
          data: {
            thumbnail: null,
            updated_at: '2026-12-25T00:00:00.000Z',
            item_id: write.itemId,
            metadata: {},
          },
          error: null,
          status: 200,
        };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).restorePhoto(write), {
      message: /^restore items: /,
    });
  }

  // 3. Linked item restore failure before master restore (master must remain untouched)
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: 'bad', error: null, status: 200 }),
    () => selfRevokingEnvelopeProxy(),
  ]) {
    const { client, calls } = makeClient(call => {
      if (call.table === 'master_products') {
        return { data: holdingMasterRow, error: null, status: 200 };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).restorePhoto(write), {
      message: /^restore items: /,
    });
    assert.deepEqual(
      calls.map(c => `${c.table}.${c.op}`),
      ['master_products.select', 'items.update']
    );
  }

  // 4. Master restore failure must fail closed rather than look like a CAS miss
  for (const badResp of [
    () => ({ data: null, error: null, status: 503 }),
    () => ({ data: [], error: null, status: 204 }),
    () => ({ data: [], error: null, status: 205 }),
    () => ({ data: [], error: null, status: 302 }),
    () => ({ data: [], error: null, status: 0 }),
    () => ({ data: { id: 'm1' }, error: null, status: 200 }),
    () => throwingGetter('data', { error: null, status: 200 }),
  ]) {
    const { client, calls } = makeClient(call => {
      if (call.table === 'master_products' && call.op === 'select') {
        return { data: holdingMasterRow, error: null, status: 200 };
      }
      if (call.table === 'items' && call.op === 'update') {
        return { data: [{ id: 'item-m1' }], error: null, status: 200 };
      }
      return badResp();
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).restorePhoto(write), {
      message: /^restore master_products: /,
    });
    assert.deepEqual(
      calls.map(c => `${c.table}.${c.op}`),
      ['master_products.select', 'items.update', 'master_products.update']
    );
  }

  // 5. Post-CAS-miss retry readMaster failure must throw instead of reporting partial revert
  {
    let masterSelects = 0;
    const { client } = makeClient(call => {
      if (call.table === 'master_products' && call.op === 'select') {
        masterSelects += 1;
        return masterSelects === 1
          ? { data: holdingMasterRow, error: null, status: 200 }
          : { data: null, error: null, status: 503 };
      }
      if (call.table === 'items' && call.op === 'update') {
        return { data: [{ id: 'item-m1' }], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 }; // valid 0-row CAS miss triggers reread
    });
    await assert.rejects(() => createSupabasePlacePhotoStore(client).restorePhoto(write), {
      message: /^read master_products: PostgREST returned HTTP status 503$/,
    });
  }
});

test('#5205 accepts valid 200, 201, 206, status-omitted mocks, and null-prototype envelopes/rows across all store methods', async () => {
  const write = makeWrite();
  const nullProto = <T extends Record<string, unknown>>(obj: T): T =>
    Object.assign(Object.create(null) as T, obj);

  const wrappers: Array<(data: unknown) => unknown> = [
    data => ({ data, error: null, status: 200 }),
    data => ({ data, error: null, status: 201 }),
    data => ({ data, error: null, status: 206 }),
    data => ({ data, error: null }),
    data => nullProto({ data, error: null, status: 200 }),
  ];

  for (const wrap of wrappers) {
    const { client } = makeClient(call => {
      if (call.table === 'categories') {
        return wrap([nullProto({ id: 'cat-1', slug: 'hotels' })]);
      }
      if (call.table === 'master_products' && call.op === 'select' && !call.single) {
        return wrap([
          nullProto({
            id: 'm1',
            slug: 'rex-hotel',
            model_key: 'place:rex-hotel:standard',
            name: 'Rex Hotel Saigon',
            category_id: 'cat-1',
            item_id: 'item-m1',
            images: [],
            thumbnail: null,
            metadata: { existing: true },
            updated_at: '2026-12-25T00:00:00.000Z',
          }),
        ]);
      }
      if (call.table === 'place_details') {
        return wrap([
          nullProto({
            master_id: 'm1',
            website: 'https://rexhotelsaigon.com',
            province_code: 'hcm',
            address: '141 Nguyen Hue',
            geo_lat: 10.775,
            geo_lng: 106.701,
          }),
        ]);
      }
      if (call.table === 'items' && call.op === 'select' && !call.single) {
        return wrap([nullProto({ id: 'item-m1', images: [], thumbnail: null })]);
      }
      if (call.table === 'items' && call.op === 'select' && call.single) {
        return wrap(nullProto({ images: [], thumbnail: null }));
      }
      if (call.table === 'items' && call.op === 'update') {
        return wrap([nullProto({ id: 'item-m1' })]);
      }
      if (call.table === 'master_products' && call.op === 'update') {
        return wrap([nullProto({ id: 'm1' })]);
      }
      if (call.table === 'master_products' && call.op === 'select' && call.single) {
        return wrap(
          nullProto({
            thumbnail: write.photoUrl,
            updated_at: '2026-12-26T00:00:00.000Z',
            item_id: 'item-m1',
            metadata: { existing: true, image_source: write.imageSource },
          })
        );
      }
      throw new Error(`unexpected call ${call.table}.${call.op}`);
    });

    const store = createSupabasePlacePhotoStore(client);
    const places = await store.listPlaces('hotels');
    assert.equal(places.length, 1);
    assert.equal(places[0]!.website, 'https://rexhotelsaigon.com');

    const items = await store.listItems(['item-m1']);
    assert.equal(items.get('item-m1')?.id, 'item-m1');

    const writeRes = await store.writePhoto(write);
    assert.deepEqual(writeRes, { master: 1, item: 1 });

    const restoreRes = await store.restorePhoto(write);
    assert.deepEqual(restoreRes, { master: 1, item: 1 });
  }
});
