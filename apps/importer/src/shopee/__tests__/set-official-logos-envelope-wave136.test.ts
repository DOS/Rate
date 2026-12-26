/**
 * DOS/Rate#5219 (Wave 136): `createSupabaseLogoStore` in `set-official-logos.ts` must fail closed
 * across all 9 PostgREST reads and writes on non-2xx/0/1xx/204/205/3xx/4xx/5xx statuses, non-plain
 * envelopes, own `__proto__`, throwing getters, revoked proxies, malformed/sparse `data` shapes,
 * multi-row single-ID updates, malformed rows missing `id`, oversized pages, and stalled/runaway
 * pagination.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_OFFICIAL_LOGO_PAGES,
  createSupabaseLogoStore,
  type LogoWrite,
} from '../jobs/set-official-logos.js';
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

function throwingErrorObject(): Record<string, unknown> {
  return Object.defineProperty({}, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ERROR_MSG_GETTER');
    },
  });
}

function ownProtoEnvelope(data: unknown = []): unknown {
  const obj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  obj.data = data;
  obj.error = null;
  obj.status = 200;
  return obj;
}

function nullProtoWithOwnProtoEnvelope(data: unknown = []): unknown {
  const obj = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  obj.data = data;
  obj.error = null;
  obj.status = 200;
  return obj;
}

function ownProtoRow(fields: Record<string, unknown>): Record<string, unknown> {
  const row = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  Object.assign(row, fields);
  return row;
}

class CustomEnvelope {
  data: unknown[] = [];
  error = null;
  status = 200;
}

class CustomRow {
  id = 'r1';
  entity_type = 'organization';
  thumbnail = null;
  images: string[] = [];
}

const LOGO_URL = 'https://acb.com.vn/logo.png';

function makeMasterRow(
  id: string,
  entityType: 'organization' | 'service' | 'place' = 'organization',
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    model_key: entityType === 'place' ? `place:${id}:standard` : `banks:${id}:standard`,
    name: `Name ${id}`,
    brand: 'ACB',
    entity_type: entityType,
    item_id: `item-${id}`,
    images: [],
    thumbnail: null,
    metadata: { source_url: 'https://acb.com.vn' },
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeWrite(overrides: Partial<LogoWrite> = {}): LogoWrite {
  return {
    masterId: 'm-1',
    itemId: 'i-1',
    entityType: 'service',
    modelKey: 'acb:express:unknown',
    name: 'ACB Express',
    ownerKey: 'banks:acb:standard',
    logoUrl: LOGO_URL,
    imageSource: { kind: 'official_logo', url: LOGO_URL },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { note: 'kept' },
        updated_at: '2026-12-01T00:00:00Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

function makeStoredLogoMaster(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'm-1',
    item_id: 'i-1',
    images: [LOGO_URL],
    thumbnail: LOGO_URL,
    updated_at: '2026-12-02T00:00:00Z',
    metadata: {
      note: 'later',
      image_source: { kind: 'official_logo', url: LOGO_URL, owner: 'banks:acb:standard' },
    },
    ...overrides,
  };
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
  { label: 'status 403', status: 403, pattern: /HTTP status 403/ },
  { label: 'status 404', status: 404, pattern: /HTTP status 404/ },
  { label: 'status 429', status: 429, pattern: /HTTP status 429/ },
  { label: 'status 500', status: 500, pattern: /HTTP status 500/ },
  { label: 'status 503', status: 503, pattern: /HTTP status 503/ },
  { label: 'status 999', status: 999, pattern: /HTTP status 999/ },
  { label: 'status string', status: '200', pattern: /invalid HTTP status \(string\)/ },
  { label: 'status float', status: 200.5, pattern: /invalid HTTP status \(200\.5\)/ },
  { label: 'status NaN', status: Number.NaN, pattern: /invalid HTTP status \(NaN\)/ },
  { label: 'status Infinity', status: Number.POSITIVE_INFINITY, pattern: /invalid HTTP status/ },
  { label: 'status -0', status: -0, pattern: /invalid HTTP status \(-0\)/ },
  { label: 'status null', status: null, pattern: /invalid HTTP status \(object\)/ },
  { label: 'status boolean', status: true, pattern: /invalid HTTP status \(boolean\)/ },
  { label: 'status object', status: {}, pattern: /invalid HTTP status \(object\)/ },
];

const BAD_ENVELOPE_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null envelope', make: () => null, pattern: /malformed response envelope/ },
  { label: 'undefined envelope', make: () => undefined, pattern: /malformed response envelope/ },
  {
    label: 'string envelope',
    make: () => '503 Service Unavailable',
    pattern: /malformed response envelope/,
  },
  { label: 'number envelope', make: () => 503, pattern: /malformed response envelope/ },
  { label: 'boolean envelope', make: () => true, pattern: /malformed response envelope/ },
  { label: 'array envelope', make: () => [], pattern: /malformed response envelope/ },
  { label: 'Date envelope', make: () => new Date(0), pattern: /malformed response envelope/ },
  { label: 'Map envelope', make: () => new Map(), pattern: /malformed response envelope/ },
  {
    label: 'class instance envelope',
    make: () => new CustomEnvelope(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'inherited prototype envelope',
    make: () => Object.create({ data: [], error: null, status: 200 }),
    pattern: /malformed response envelope/,
  },
  {
    label: 'own __proto__ envelope',
    make: () => ownProtoEnvelope([]),
    pattern: /malformed response envelope/,
  },
  {
    label: 'null-prototype own __proto__ envelope',
    make: () => nullProtoWithOwnProtoEnvelope([]),
    pattern: /malformed response envelope/,
  },
  {
    label: 'self-revoking proxy envelope',
    make: () => selfRevokingEnvelopeProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'unreadable proxy envelope',
    make: () => unreadableProxy(),
    pattern: /malformed response envelope/,
  },
  {
    label: 'throwing ownPropDesc proxy',
    make: () => throwingOwnDescProxy(),
    pattern: /malformed response envelope/,
  },
  { label: 'empty object envelope', make: () => ({}), pattern: /empty response envelope/ },
  {
    label: 'status-only 200 envelope',
    make: () => ({ status: 200 }),
    pattern: /empty response envelope/,
  },
  {
    label: 'missing data with error null',
    make: () => ({ error: null, status: 200 }),
    pattern: /response without data/,
  },
  {
    label: 'undefined data with error null',
    make: () => ({ data: undefined, error: null, status: 200 }),
    pattern: /response without data/,
  },
  {
    label: 'plain db error object',
    make: () => ({ data: [], error: { message: 'db down', code: '57P01' }, status: 200 }),
    pattern: /db down/,
  },
  {
    label: 'Error instance error',
    make: () => ({ data: [], error: new Error('upstream reset'), status: 200 }),
    pattern: /upstream reset/,
  },
  {
    label: 'string error',
    make: () => ({ data: [], error: '502 Bad Gateway', status: 200 }),
    pattern: /502 Bad Gateway/,
  },
  {
    label: 'non-null boolean false error',
    make: () => ({ data: [], error: false, status: 200 }),
    pattern: /no error detail/,
  },
  {
    label: 'non-null zero error',
    make: () => ({ data: [], error: 0, status: 200 }),
    pattern: /no error detail/,
  },
  {
    label: 'non-null empty string error',
    make: () => ({ data: [], error: '', status: 200 }),
    pattern: /no error detail/,
  },
  {
    label: 'throwing error object',
    make: () => ({ data: [], error: throwingErrorObject(), status: 200 }),
    pattern: /no error detail/,
  },
  {
    label: 'throwing error getter',
    make: () => throwingGetter('error', { data: [], status: 200 }),
    pattern: /error getter threw/,
  },
  {
    label: 'throwing status getter',
    make: () => throwingGetter('status', { data: [], error: null }),
    pattern: /status getter threw/,
  },
  {
    label: 'throwing data getter',
    make: () => throwingGetter('data', { error: null, status: 200 }),
    pattern: /data getter threw/,
  },
];

const BAD_ARRAY_DATA_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null data', make: () => null, pattern: /non-array data/ },
  { label: 'object data', make: () => ({ id: '1' }), pattern: /non-array data/ },
  { label: 'string data', make: () => '[]', pattern: /non-array data/ },
  { label: 'number data', make: () => 42, pattern: /non-array data/ },
  { label: 'boolean data', make: () => false, pattern: /non-array data/ },
  { label: 'Map data', make: () => new Map(), pattern: /non-array data/ },
  { label: 'revoked proxy data', make: () => revokedProxy(), pattern: /non-array data/ },
  {
    label: 'throwing length array',
    make: () => throwingLengthArray(),
    pattern: /unreadable array data/,
  },
  { label: 'sparse array', make: () => sparseArray(), pattern: /malformed row at index 0/ },
  {
    label: 'throwing index array',
    make: () => throwingIndexArray(),
    pattern: /unreadable row at index 0/,
  },
  { label: 'null row', make: () => [null], pattern: /malformed row at index 0/ },
  { label: 'undefined row', make: () => [undefined], pattern: /malformed row at index 0/ },
  { label: 'primitive row', make: () => ['row'], pattern: /malformed row at index 0/ },
  { label: 'array row', make: () => [[]], pattern: /malformed row at index 0/ },
  { label: 'Date row', make: () => [new Date(0)], pattern: /malformed row at index 0/ },
  { label: 'Map row', make: () => [new Map()], pattern: /malformed row at index 0/ },
  {
    label: 'class instance row',
    make: () => [new CustomRow()],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'inherited prototype row',
    make: () => [Object.create({ id: 'r1' })],
    pattern: /malformed row at index 0/,
  },
  { label: 'revoked proxy row', make: () => [revokedProxy()], pattern: /malformed row at index 0/ },
  {
    label: 'own __proto__ row',
    make: () => [ownProtoRow({ id: 'r1', entity_type: 'organization' })],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'throwing row prop',
    make: () => [throwingRowProp('thumbnail')],
    pattern: /unreadable row at index 0/,
  },
];

const BAD_MAYBE_SINGLE_DATA_CASES: ReadonlyArray<{
  label: string;
  make: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'empty array data', make: () => [], pattern: /non-object maybeSingle data/ },
  {
    label: 'non-empty array data',
    make: () => [{ id: '1' }],
    pattern: /non-object maybeSingle data/,
  },
  { label: 'string data', make: () => 'row', pattern: /non-object maybeSingle data/ },
  { label: 'number data', make: () => 42, pattern: /non-object maybeSingle data/ },
  { label: 'boolean data', make: () => true, pattern: /non-object maybeSingle data/ },
  { label: 'Date data', make: () => new Date(0), pattern: /non-object maybeSingle data/ },
  { label: 'Map data', make: () => new Map(), pattern: /non-object maybeSingle data/ },
  {
    label: 'class instance data',
    make: () => new CustomRow(),
    pattern: /non-object maybeSingle data/,
  },
  {
    label: 'inherited prototype data',
    make: () => Object.create({ thumbnail: null, images: [] }),
    pattern: /non-object maybeSingle data/,
  },
  {
    label: 'revoked proxy data',
    make: () => revokedProxy(),
    pattern: /non-object maybeSingle data/,
  },
  {
    label: 'own __proto__ data',
    make: () => ownProtoRow({ thumbnail: null, images: [] }),
    pattern: /non-object maybeSingle data/,
  },
  {
    label: 'throwing row prop',
    make: () => throwingRowProp('thumbnail'),
    pattern: /unreadable maybeSingle row/,
  },
];

async function assertRejectsNoSecret(
  fn: () => Promise<unknown>,
  pattern: RegExp,
  label: string
): Promise<void> {
  await assert.rejects(
    fn,
    err => {
      assert.ok(err instanceof Error, `${label}: expected Error`);
      assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
      assert.ok(!err.message.includes('SECRET_'), `${label}: leaked secret getter message`);
      return true;
    },
    label
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Query 1 & 2: listMasters (master_products + place_details)                                 */
/* ------------------------------------------------------------------------------------------ */

test('#5219 listMasters (query 1: master_products): fails closed on bad statuses, envelopes, and array data', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [makeMasterRow('m1')]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).listMasters(),
        new RegExp(`^read master_products: .*${tc.pattern.source}`),
        `master_products ${tc.label} (${Array.isArray(payload) ? `arr:${payload.length}` : 'null'})`
      );
    }
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read master_products: .*${tc.pattern.source}`),
      `master_products ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read master_products: .*${tc.pattern.source}`),
      `master_products ${tc.label}`
    );
  }
});

test('#5219 listMasters (query 1: master_products): rejects malformed rows (missing id, invalid entity_type, throwing nested fields)', async () => {
  const malformedRows: ReadonlyArray<{
    label: string;
    row: Record<string, unknown>;
    pattern: RegExp;
  }> = [
    {
      label: 'missing id',
      row: { entity_type: 'organization', model_key: 'banks:a:standard' },
      pattern: /missing id/,
    },
    {
      label: 'undefined id',
      row: makeMasterRow('m1', 'organization', { id: undefined }),
      pattern: /missing id/,
    },
    {
      label: 'null id',
      row: makeMasterRow('m1', 'organization', { id: null }),
      pattern: /missing id/,
    },
    {
      label: 'empty string id',
      row: makeMasterRow('m1', 'organization', { id: '' }),
      pattern: /missing id/,
    },
    {
      label: 'whitespace-only id',
      row: makeMasterRow('m1', 'organization', { id: '   ' }),
      pattern: /missing id/,
    },
    {
      label: 'numeric id',
      row: makeMasterRow('m1', 'organization', { id: 123 }),
      pattern: /missing id/,
    },
    {
      label: 'invalid entity_type',
      row: makeMasterRow('m1', 'organization', { entity_type: 'product' }),
      pattern: /invalid entity_type/,
    },
    {
      label: 'missing entity_type',
      row: makeMasterRow('m1', 'organization', { entity_type: undefined }),
      pattern: /invalid entity_type/,
    },
    {
      label: 'throwing images array length',
      row: makeMasterRow('m1', 'organization', { images: throwingLengthArray() }),
      pattern: /unreadable images field/,
    },
    {
      label: 'throwing images array index',
      row: makeMasterRow('m1', 'organization', { images: throwingIndexArray() }),
      pattern: /unreadable images field/,
    },
    {
      label: 'throwing metadata getter',
      row: makeMasterRow('m1', 'organization', {
        metadata: throwingGetter('source_url'),
      }),
      pattern: /unreadable row metadata/,
    },
    {
      label: 'own __proto__ metadata',
      row: makeMasterRow('m1', 'organization', {
        metadata: ownProtoRow({ source_url: 'https://acb.com.vn' }),
      }),
      pattern: /malformed row metadata/,
    },
    {
      label: 'revoked proxy metadata',
      row: makeMasterRow('m1', 'organization', {
        metadata: revokedProxy(),
      }),
      pattern: /malformed row metadata/,
    },
  ];

  for (const tc of malformedRows) {
    const { client } = makeClient(() => ({ data: [tc.row], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read master_products: .*${tc.pattern.source}`),
      `master_products row ${tc.label}`
    );
  }
});

test('#5219 listMasters (query 1: master_products): guards oversized pages, repeated/stalled pages, duplicate intra-page ids, page-2 outages, and runaway pagination', async () => {
  // 1. Oversized page (1001 rows > PAGE_SIZE 1000)
  {
    const oversized = Array.from({ length: 1001 }, (_, i) => makeMasterRow(`m-${i}`));
    const { client } = makeClient(() => ({ data: oversized, error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      /^read master_products: .*oversized page \(1001 rows, max 1000\)/,
      'oversized page'
    );
  }

  // 2. Repeated / stalled page (proxy ignores Range and returns page 0 again)
  {
    const page0 = Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${i}`));
    const { client, calls } = makeClient(() => ({ data: page0, error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      /^read master_products: .*pagination stalled on a repeated page \(page 1\)/,
      'repeated page'
    );
    assert.equal(calls.length, 2);
  }

  // 3. Duplicate ID within the same page
  {
    const dupPage = [makeMasterRow('m-1'), makeMasterRow('m-1')];
    const { client } = makeClient(() => ({ data: dupPage, error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      /^read master_products: .*duplicate master id m-1 within page 0/,
      'intra-page duplicate id'
    );
  }

  // 4. Page 2 outage never silently truncates page 1 results
  for (const status of [0, 204, 205, 302, 403, 429, 500, 503]) {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${i}`)),
          error: null,
          status: 206,
        };
      }
      return { data: null, error: null, status };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read master_products: .*HTTP status ${status}`),
      `page-2 outage status ${status}`
    );
    assert.equal(calls.length, 2);
  }

  // 5. Runaway infinite pagination with unique IDs stops at MAX_OFFICIAL_LOGO_PAGES
  {
    let pageCounter = 0;
    const { client, calls } = makeClient(() => {
      const base = pageCounter * 1000;
      pageCounter += 1;
      return {
        data: Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${base + i}`)),
        error: null,
        status: 206,
      };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(
        `^read master_products: .*exceeded maximum pagination limit \\(${MAX_OFFICIAL_LOGO_PAGES} pages\\)`
      ),
      'runaway pagination cap'
    );
    assert.equal(calls.length, MAX_OFFICIAL_LOGO_PAGES);
  }

  // 6. Multi-page happy path: exact 1000 + 0 rows, and 1000 + overlap + 2 new rows
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${i}`)),
          error: null,
          status: 206,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    const rows = await createSupabaseLogoStore(client).listMasters();
    assert.equal(rows.length, 1000);
    assert.equal(calls.length, 2);
  }

  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${i}`)),
          error: null,
          status: 206,
        };
      }
      // Concurrent insert shifted offset by 1: m-999 overlaps, m-1000 and m-1001 are new.
      return {
        data: [makeMasterRow('m-999'), makeMasterRow('m-1000'), makeMasterRow('m-1001')],
        error: null,
        status: 200,
      };
    });
    const rows = await createSupabaseLogoStore(client).listMasters();
    assert.equal(rows.length, 1002);
    assert.equal(new Set(rows.map(r => r.id)).size, 1002);
  }

  // Concurrent insert shifted offset by 1 on an exact 1000-row table: final short page has only m-999.
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 1000 }, (_, i) => makeMasterRow(`m-${i}`)),
          error: null,
          status: 206,
        };
      }
      return { data: [makeMasterRow('m-999')], error: null, status: 200 };
    });
    const rows = await createSupabaseLogoStore(client).listMasters();
    assert.equal(rows.length, 1000);
    assert.equal(calls.length, 2);
  }
});

test('#5219 listMasters (query 2: place_details): fails closed on bad statuses, envelopes, array data, missing master_id, and second-chunk outages', async () => {
  const placeRow = makeMasterRow('p-1', 'place');

  for (const tc of BAD_STATUS_CASES) {
    const { client } = makeClient(call =>
      call.table === 'master_products'
        ? { data: [placeRow], error: null, status: 200 }
        : { data: [], error: null, status: tc.status }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read place_details: .*${tc.pattern.source}`),
      `place_details ${tc.label}`
    );
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(call =>
      call.table === 'master_products' ? { data: [placeRow], error: null, status: 200 } : tc.make()
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read place_details: .*${tc.pattern.source}`),
      `place_details ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call =>
      call.table === 'master_products'
        ? { data: [placeRow], error: null, status: 200 }
        : { data: tc.make(), error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      new RegExp(`^read place_details: .*${tc.pattern.source}`),
      `place_details ${tc.label}`
    );
  }

  // Missing / empty master_id
  for (const badMasterId of [undefined, null, '', '   ', 42]) {
    const { client } = makeClient(call =>
      call.table === 'master_products'
        ? { data: [placeRow], error: null, status: 200 }
        : {
            data: [{ master_id: badMasterId, branch_group_key: 'acb', website: 'https://acb.vn' }],
            error: null,
            status: 200,
          }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      /^read place_details: .*missing master_id/,
      `place_details bad master_id ${String(badMasterId)}`
    );
  }

  // Second-chunk outage (> 100 places)
  {
    const manyPlaces = Array.from({ length: 120 }, (_, i) => makeMasterRow(`p-${i}`, 'place'));
    let detailChunk = 0;
    const { client } = makeClient(call => {
      if (call.table === 'master_products') {
        return { data: manyPlaces, error: null, status: 200 };
      }
      detailChunk += 1;
      if (detailChunk === 1) {
        return {
          data: manyPlaces.slice(0, 100).map(p => ({
            master_id: p.id,
            branch_group_key: 'chain-a',
            website: 'https://chain-a.vn',
          })),
          error: null,
          status: 200,
        };
      }
      return { data: null, error: null, status: 503 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listMasters(),
      /^read place_details: .*HTTP status 503/,
      'place_details chunk 2 outage'
    );
  }

  // Happy path joins branch_group_key and website cleanly (including null-prototype rows & omitted status)
  {
    const nullProtoPlace = Object.assign(Object.create(null), placeRow);
    const nullProtoDetail = Object.assign(Object.create(null), {
      master_id: 'p-1',
      branch_group_key: 'starbucks',
      website: 'https://starbucks.vn',
    });
    const { client } = makeClient(call =>
      call.table === 'master_products'
        ? { data: [nullProtoPlace], error: null }
        : { data: [nullProtoDetail], error: null, status: 200 }
    );
    const rows = await createSupabaseLogoStore(client).listMasters();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, 'p-1');
    assert.equal(rows[0]!.branch_group_key, 'starbucks');
    assert.equal(rows[0]!.website, 'https://starbucks.vn');
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Query 3: listItems (items)                                                                 */
/* ------------------------------------------------------------------------------------------ */

test('#5219 listItems (query 3: items): fails closed on bad statuses, envelopes, array data, missing id, and second-chunk outages', async () => {
  for (const tc of BAD_STATUS_CASES) {
    const { client } = makeClient(() => ({ data: [], error: null, status: tc.status }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(['i-1']),
      new RegExp(`^read items: .*${tc.pattern.source}`),
      `listItems ${tc.label}`
    );
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(['i-1']),
      new RegExp(`^read items: .*${tc.pattern.source}`),
      `listItems ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(['i-1']),
      new RegExp(`^read items: .*${tc.pattern.source}`),
      `listItems ${tc.label}`
    );
  }

  for (const badId of [undefined, null, '', '  ', 99]) {
    const { client } = makeClient(() => ({
      data: [{ id: badId, images: [], thumbnail: null }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(['i-1']),
      /^read items: .*missing id/,
      `listItems bad id ${String(badId)}`
    );
  }

  // Throwing images field
  {
    const { client } = makeClient(() => ({
      data: [{ id: 'i-1', images: throwingLengthArray(), thumbnail: null }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(['i-1']),
      /^read items: .*unreadable images field/,
      'listItems throwing images'
    );
  }

  // Second-chunk outage (> 100 items)
  {
    const ids = Array.from({ length: 120 }, (_, i) => `i-${i}`);
    const { client, calls } = makeClient(call =>
      call.callIndex === 0
        ? {
            data: ids.slice(0, 100).map(id => ({ id, images: [], thumbnail: null })),
            error: null,
            status: 200,
          }
        : { data: [], error: null, status: 0 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).listItems(ids),
      /^read items: .*HTTP status 0/,
      'listItems chunk 2 status 0'
    );
    assert.equal(calls.length, 2);
  }

  // Happy path
  {
    const { client } = makeClient(() => ({
      data: [{ id: 'i-1', images: ['https://a.vn/1.png', 42], thumbnail: 'https://a.vn/1.png' }],
      error: null,
      status: 200,
    }));
    const map = await createSupabaseLogoStore(client).listItems(['i-1']);
    assert.deepEqual(map.get('i-1'), {
      id: 'i-1',
      images: ['https://a.vn/1.png'],
      thumbnail: 'https://a.vn/1.png',
    });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Queries 4, 5, 6: writeLogo                                                                 */
/* ------------------------------------------------------------------------------------------ */

test('#5219 writeLogo (query 4: master_products update): fails closed on bad statuses, envelopes, array data, missing id, and multi-row updates', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [{ id: 'm-1' }]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
        new RegExp(`^write master_products: .*${tc.pattern.source}`),
        `writeLogo master ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^write master_products: .*${tc.pattern.source}`),
      `writeLogo master ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^write master_products: .*${tc.pattern.source}`),
      `writeLogo master ${tc.label}`
    );
  }

  // Missing id in returned row
  {
    const { client } = makeClient(() => ({ data: [{}], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write master_products: .*missing id/,
      'writeLogo master missing id'
    );
  }

  // Mismatched id in returned row
  {
    const { client, calls } = makeClient(() => ({
      data: [{ id: 'm-other' }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write master_products: .*unexpected row id m-other \(expected m-1\)/,
      'writeLogo master mismatched id'
    );
    assert.equal(calls.length, 1);
  }

  // Unexpected multi-row update (> 1 row)
  {
    const { client } = makeClient(() => ({
      data: [{ id: 'm-1' }, { id: 'm-2' }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write master_products: .*updated 2 rows for single master m-1/,
      'writeLogo master multi-row update'
    );
  }

  // CAS miss returns { master: 0, item: 0 } without reading items
  {
    const { client, calls } = makeClient(() => ({ data: [], error: null, status: 200 }));
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 0, item: 0 });
    assert.equal(calls.length, 1);
  }
});

test('#5219 writeLogo (query 5: items maybeSingle): fails closed on bad statuses, envelopes, and non-plain maybeSingle payloads', async () => {
  const masterOk = { data: [{ id: 'm-1' }], error: null, status: 200 };

  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, { images: [], thumbnail: null }]) {
      const { client } = makeClient(call =>
        call.callIndex === 0 ? masterOk : { data: payload, error: null, status: tc.status }
      );
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
        new RegExp(`^read items: .*${tc.pattern.source}`),
        `writeLogo items maybeSingle ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(call => (call.callIndex === 0 ? masterOk : tc.make()));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^read items: .*${tc.pattern.source}`),
      `writeLogo items maybeSingle ${tc.label}`
    );
  }

  for (const tc of BAD_MAYBE_SINGLE_DATA_CASES) {
    const { client } = makeClient(call =>
      call.callIndex === 0 ? masterOk : { data: tc.make(), error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^read items: .*${tc.pattern.source}`),
      `writeLogo items maybeSingle ${tc.label}`
    );
  }

  // Throwing images field on item row
  {
    const { client } = makeClient(call =>
      call.callIndex === 0
        ? masterOk
        : { data: { images: throwingIndexArray(), thumbnail: null }, error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^read items: .*unreadable images field/,
      'writeLogo items maybeSingle throwing images'
    );
  }

  // Valid null maybeSingle (item absent) does not issue item update
  {
    const { client, calls } = makeClient(call =>
      call.callIndex === 0 ? masterOk : { data: null, error: null, status: 200 }
    );
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 0 });
    assert.equal(calls.length, 2);
  }
});

test('#5219 writeLogo (query 6: items update): fails closed on bad statuses, envelopes, array data, missing id, and multi-row updates', async () => {
  const masterOk = { data: [{ id: 'm-1' }], error: null, status: 200 };
  const itemReadOk = { data: { images: [], thumbnail: null }, error: null, status: 200 };

  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [{ id: 'i-1' }]]) {
      const { client } = makeClient(call => {
        if (call.callIndex === 0) return masterOk;
        if (call.callIndex === 1) return itemReadOk;
        return { data: payload, error: null, status: tc.status };
      });
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
        new RegExp(`^write items: .*${tc.pattern.source}`),
        `writeLogo items update ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return masterOk;
      if (call.callIndex === 1) return itemReadOk;
      return tc.make();
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^write items: .*${tc.pattern.source}`),
      `writeLogo items update ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return masterOk;
      if (call.callIndex === 1) return itemReadOk;
      return { data: tc.make(), error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      new RegExp(`^write items: .*${tc.pattern.source}`),
      `writeLogo items update ${tc.label}`
    );
  }

  // Missing id in returned row
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return masterOk;
      if (call.callIndex === 1) return itemReadOk;
      return { data: [{ id: '' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write items: .*missing id/,
      'writeLogo items update empty id'
    );
  }

  // Mismatched id in returned row
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return masterOk;
      if (call.callIndex === 1) return itemReadOk;
      return { data: [{ id: 'i-other' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write items: .*unexpected row id i-other \(expected i-1\)/,
      'writeLogo items update mismatched id'
    );
  }

  // Unexpected multi-row update (> 1 row)
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return masterOk;
      if (call.callIndex === 1) return itemReadOk;
      return { data: [{ id: 'i-1' }, { id: 'i-2' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^write items: .*updated 2 rows for single item i-1/,
      'writeLogo items multi-row update'
    );
  }

  // Happy path (200, 201, and status-omitted mock)
  for (const status of [200, 201, undefined]) {
    const { client, calls } = makeClient(call => {
      const s = status === undefined ? {} : { status };
      if (call.callIndex === 0) return { data: [{ id: 'm-1' }], error: null, ...s };
      if (call.callIndex === 1) return { data: { images: [], thumbnail: null }, error: null, ...s };
      return { data: [{ id: 'i-1' }], error: null, ...s };
    });
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 1 });
    assert.equal(calls.length, 3);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Queries 7, 8, 9: restoreLogo                                                               */
/* ------------------------------------------------------------------------------------------ */

test('#5219 restoreLogo (query 7: master_products maybeSingle): fails closed on bad statuses, envelopes, and non-plain maybeSingle payloads', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, makeStoredLogoMaster()]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
        new RegExp(`^read master_products: .*${tc.pattern.source}`),
        `restoreLogo master maybeSingle ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^read master_products: .*${tc.pattern.source}`),
      `restoreLogo master maybeSingle ${tc.label}`
    );
  }

  for (const tc of BAD_MAYBE_SINGLE_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^read master_products: .*${tc.pattern.source}`),
      `restoreLogo master maybeSingle ${tc.label}`
    );
  }

  // Throwing nested metadata / image_source getters
  {
    const { client } = makeClient(() => ({
      data: makeStoredLogoMaster({ metadata: throwingGetter('image_source') }),
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^read master_products: .*unreadable row metadata/,
      'restoreLogo throwing metadata getter'
    );
  }
  {
    const { client } = makeClient(() => ({
      data: makeStoredLogoMaster({ metadata: { image_source: throwingGetter('kind') } }),
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^read master_products: .*unreadable row metadata/,
      'restoreLogo throwing image_source getter'
    );
  }

  // Valid null maybeSingle returns { master: 0, item: 0 }
  {
    const { client, calls } = makeClient(() => ({ data: null, error: null, status: 200 }));
    const res = await createSupabaseLogoStore(client).restoreLogo(makeWrite());
    assert.deepEqual(res, { master: 0, item: 0 });
    assert.equal(calls.length, 1);
  }
});

test('#5219 restoreLogo (query 8: master_products update): fails closed on bad statuses, envelopes, array data, missing id, and multi-row updates', async () => {
  const readOk = { data: makeStoredLogoMaster(), error: null, status: 200 };

  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [{ id: 'm-1' }]]) {
      const { client } = makeClient(call =>
        call.callIndex === 0 ? readOk : { data: payload, error: null, status: tc.status }
      );
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
        new RegExp(`^restore master_products: .*${tc.pattern.source}`),
        `restoreLogo master update ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(call => (call.callIndex === 0 ? readOk : tc.make()));
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^restore master_products: .*${tc.pattern.source}`),
      `restoreLogo master update ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call =>
      call.callIndex === 0 ? readOk : { data: tc.make(), error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^restore master_products: .*${tc.pattern.source}`),
      `restoreLogo master update ${tc.label}`
    );
  }

  // Missing id in returned row
  {
    const { client } = makeClient(call =>
      call.callIndex === 0 ? readOk : { data: [{}], error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore master_products: .*missing id/,
      'restoreLogo master update missing id'
    );
  }

  // Mismatched id in returned row
  {
    const { client, calls } = makeClient(call =>
      call.callIndex === 0 ? readOk : { data: [{ id: 'm-other' }], error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore master_products: .*unexpected row id m-other \(expected m-1\)/,
      'restoreLogo master update mismatched id'
    );
    assert.equal(calls.length, 2);
  }

  // Unexpected multi-row update (> 1 row)
  {
    const { client } = makeClient(call =>
      call.callIndex === 0
        ? readOk
        : { data: [{ id: 'm-1' }, { id: 'm-2' }], error: null, status: 200 }
    );
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore master_products: .*updated 2 rows for single master m-1/,
      'restoreLogo master multi-row update'
    );
  }

  // CAS miss returns { master: 0, item: 0 } without updating items
  {
    const { client, calls } = makeClient(call =>
      call.callIndex === 0 ? readOk : { data: [], error: null, status: 200 }
    );
    const res = await createSupabaseLogoStore(client).restoreLogo(makeWrite());
    assert.deepEqual(res, { master: 0, item: 0 });
    assert.equal(calls.length, 2);
  }
});

test('#5219 restoreLogo (query 9: items update): fails closed on bad statuses, envelopes, array data, missing id, and multi-row updates', async () => {
  const readOk = { data: makeStoredLogoMaster(), error: null, status: 200 };
  const masterUpdateOk = { data: [{ id: 'm-1' }], error: null, status: 200 };

  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [{ id: 'i-1' }]]) {
      const { client } = makeClient(call => {
        if (call.callIndex === 0) return readOk;
        if (call.callIndex === 1) return masterUpdateOk;
        return { data: payload, error: null, status: tc.status };
      });
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
        new RegExp(`^restore items: .*${tc.pattern.source}`),
        `restoreLogo items update ${tc.label}`
      );
    }
  }

  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return readOk;
      if (call.callIndex === 1) return masterUpdateOk;
      return tc.make();
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^restore items: .*${tc.pattern.source}`),
      `restoreLogo items update ${tc.label}`
    );
  }

  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return readOk;
      if (call.callIndex === 1) return masterUpdateOk;
      return { data: tc.make(), error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      new RegExp(`^restore items: .*${tc.pattern.source}`),
      `restoreLogo items update ${tc.label}`
    );
  }

  // Missing id in returned row
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return readOk;
      if (call.callIndex === 1) return masterUpdateOk;
      return { data: [{ id: '   ' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: .*missing id/,
      'restoreLogo items update blank id'
    );
  }

  // Mismatched id in returned row
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return readOk;
      if (call.callIndex === 1) return masterUpdateOk;
      return { data: [{ id: 'i-other' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: .*unexpected row id i-other \(expected i-1\)/,
      'restoreLogo items update mismatched id'
    );
  }

  // Unexpected multi-row update (> 1 row)
  {
    const { client } = makeClient(call => {
      if (call.callIndex === 0) return readOk;
      if (call.callIndex === 1) return masterUpdateOk;
      return { data: [{ id: 'i-1' }, { id: 'i-2' }], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: .*updated 2 rows for single item i-1/,
      'restoreLogo items multi-row update'
    );
  }

  // Happy path (200, 201, and status-omitted mock)
  for (const status of [200, 201, undefined]) {
    const { client, calls } = makeClient(call => {
      const s = status === undefined ? {} : { status };
      if (call.callIndex === 0) return { data: makeStoredLogoMaster(), error: null, ...s };
      if (call.callIndex === 1) return { data: [{ id: 'm-1' }], error: null, ...s };
      return { data: [{ id: 'i-1' }], error: null, ...s };
    });
    const res = await createSupabaseLogoStore(client).restoreLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 1 });
    assert.equal(calls.length, 3);
  }
});
