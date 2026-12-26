/**
 * DOS/Rate#5247 (Wave 138): `createSupabaseStripStore` in `strip-locale-url-prefix.ts` must fail
 * closed across all 4 PostgREST reads and writes on non-2xx/0/1xx/204/205/3xx/4xx/5xx statuses,
 * non-plain envelopes, own `__proto__`, throwing getters, revoked proxies, malformed/sparse `data`
 * shapes, malformed rows, multi-row or mismatched-ID updates, oversized pages, duplicate IDs, and
 * non-advancing/stalled/runaway pagination.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_STRIP_PAGES,
  URL_TARGETS,
  createSupabaseStripStore,
  planRevert,
  runRevert,
  type StripSnapshot,
  type UrlTarget,
} from '../jobs/strip-locale-url-prefix.js';
import type { RateSupabaseClient } from '../types.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const own = (p: string) => `https://rate.vn${p}`;

const CITATION_TARGET: UrlTarget = URL_TARGETS[0];
const RELATION_TARGET: UrlTarget = URL_TARGETS[1];

interface RecordedCall {
  readonly table: string;
  readonly ops: Array<[string, unknown[]]>;
  readonly callIndex: number;
}

type Responder = (call: RecordedCall) => unknown;

function makeClient(respond: Responder) {
  const calls: RecordedCall[] = [];
  const client = {
    from(table: string) {
      const ops: Array<[string, unknown[]]> = [];
      const builder: Record<string, unknown> = {};
      for (const name of ['select', 'update', 'eq', 'ilike', 'gt', 'order', 'limit']) {
        builder[name] = (...args: unknown[]) => {
          ops.push([name, args]);
          return builder;
        };
      }
      builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const call: RecordedCall = { table, ops, callIndex: calls.length };
        calls.push(call);
        try {
          resolve(respond(call));
        } catch (err) {
          reject?.(err);
        }
      };
      return builder;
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
  return Object.defineProperty({ id: ID(1), source_url: own('/vi/a') }, key, {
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

function throwingErrorInstance(): Error {
  const err = new Error('ignored');
  Object.defineProperty(err, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ERROR_INSTANCE_MSG_GETTER');
    },
  });
  return err;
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
  id = ID(1);
  source_url = own('/vi/a');
}

function makeCandidateRow(n: number): Record<string, unknown> {
  return { id: ID(n), source_url: own(`/vi/p${n}`) };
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
    label: 'throwing Error instance',
    make: () => ({ data: [], error: throwingErrorInstance(), status: 200 }),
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
  { label: 'object data', make: () => ({ id: ID(1) }), pattern: /non-array data/ },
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
    make: () => [Object.create({ id: ID(1), source_url: own('/vi/a') })],
    pattern: /malformed row at index 0/,
  },
  { label: 'revoked proxy row', make: () => [revokedProxy()], pattern: /malformed row at index 0/ },
  {
    label: 'own __proto__ row',
    make: () => [ownProtoRow({ id: ID(1), source_url: own('/vi/a') })],
    pattern: /malformed row at index 0/,
  },
  {
    label: 'throwing id getter on row',
    make: () => [throwingRowProp('id')],
    pattern: /unreadable row at index 0/,
  },
  {
    label: 'throwing source_url getter on row',
    make: () => [throwingRowProp('source_url')],
    pattern: /unreadable row at index 0/,
  },
  {
    label: 'throwing extra getter on row',
    make: () => [throwingRowProp('extra')],
    pattern: /unreadable row at index 0/,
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
/* Query 1: listCandidateRows                                                                 */
/* ------------------------------------------------------------------------------------------ */

test('#5247 listCandidateRows: fails closed on bad statuses, envelopes, and array data', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [makeCandidateRow(1)]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
        new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
        `listCandidateRows ${tc.label} (${Array.isArray(payload) ? `arr:${payload.length}` : 'null'})`
      );
    }
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
      `listCandidateRows ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
      `listCandidateRows ${tc.label}`
    );
  }
});

test('#5247 listCandidateRows: fails closed on malformed rows instead of skipping', async () => {
  const malformedRows: ReadonlyArray<{
    label: string;
    row: Record<string, unknown>;
    pattern: RegExp;
  }> = [
    { label: 'missing id', row: { source_url: own('/vi/a') }, pattern: /missing id/ },
    {
      label: 'undefined id',
      row: { id: undefined, source_url: own('/vi/a') },
      pattern: /missing id/,
    },
    { label: 'null id', row: { id: null, source_url: own('/vi/a') }, pattern: /missing id/ },
    { label: 'empty string id', row: { id: '', source_url: own('/vi/a') }, pattern: /missing id/ },
    {
      label: 'whitespace-only id',
      row: { id: '   ', source_url: own('/vi/a') },
      pattern: /missing id/,
    },
    { label: 'numeric id', row: { id: 123, source_url: own('/vi/a') }, pattern: /missing id/ },
    { label: 'missing source_url', row: { id: ID(1) }, pattern: /invalid source_url/ },
    {
      label: 'undefined source_url',
      row: { id: ID(1), source_url: undefined },
      pattern: /invalid source_url/,
    },
    {
      label: 'null source_url',
      row: { id: ID(1), source_url: null },
      pattern: /invalid source_url/,
    },
    {
      label: 'numeric source_url',
      row: { id: ID(1), source_url: 42 },
      pattern: /invalid source_url/,
    },
    {
      label: 'object source_url',
      row: { id: ID(1), source_url: { href: own('/vi/a') } },
      pattern: /invalid source_url/,
    },
  ];

  for (const tc of malformedRows) {
    const { client } = makeClient(() => ({ data: [tc.row], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(RELATION_TARGET),
      new RegExp(`^read item_relations: .*${tc.pattern.source}`),
      `listCandidateRows malformed row: ${tc.label}`
    );
  }
});

test('#5247 listCandidateRows: guards oversized pages, duplicate ids, stalled cursors, page-2 outages, and page cap', async () => {
  assert.equal(MAX_STRIP_PAGES, 41);

  // 1. Oversized page (501 rows > PAGE_SIZE 500)
  {
    const oversized = Array.from({ length: 501 }, (_, i) => makeCandidateRow(i + 1));
    const { client } = makeClient(() => ({ data: oversized, error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      /^read expert_citations: .*oversized page \(501 rows, max 500\)/,
      'oversized page'
    );
  }

  // 2. Duplicate id within page 0
  {
    const { client } = makeClient(() => ({
      data: [makeCandidateRow(1), makeCandidateRow(1)],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*duplicate row id ${ID(1)} on page 0`),
      'intra-page duplicate id on page 0'
    );
  }

  // 3. Duplicate id within page 1
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(i + 1)),
          error: null,
          status: 206,
        };
      }
      return {
        data: [makeCandidateRow(501), makeCandidateRow(501)],
        error: null,
        status: 200,
      };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*duplicate row id ${ID(501)} on page 1`),
      'intra-page duplicate id on page 1'
    );
    assert.equal(calls.length, 2);
  }

  // 4. Cross-page duplicate id even when id > after (out-of-order page 0)
  {
    const page0 = Array.from({ length: 500 }, (_, i) =>
      i === 0 ? makeCandidateRow(900) : makeCandidateRow(i + 1)
    );
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return { data: page0, error: null, status: 206 };
      }
      return { data: [makeCandidateRow(900)], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*duplicate row id ${ID(900)} on page 1`),
      'cross-page duplicate id'
    );
    assert.equal(calls.length, 2);
  }

  // 5. Repeated page (proxy ignores gt cursor and returns page 0 again)
  {
    const page0 = Array.from({ length: 500 }, (_, i) => makeCandidateRow(i + 1));
    const { client, calls } = makeClient(() => ({ data: page0, error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      /^read expert_citations: .*non-advancing cursor/,
      'repeated page stalled cursor'
    );
    assert.equal(calls.length, 2);
  }

  // 6. Repeated exact cursor id (row.id === after)
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(i + 1)),
          error: null,
          status: 206,
        };
      }
      return { data: [makeCandidateRow(500), makeCandidateRow(501)], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*non-advancing cursor id ${ID(500)}`),
      'repeated cursor id'
    );
    assert.equal(calls.length, 2);
  }

  // 7. Regressing unseen cursor id (row.id < after, never seen before)
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(i + 10)),
          error: null,
          status: 206,
        };
      }
      return { data: [makeCandidateRow(1)], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
      new RegExp(`^read expert_citations: .*non-advancing cursor id ${ID(1)}`),
      'regressing cursor id'
    );
    assert.equal(calls.length, 2);
  }

  // 8. Page-2 outage never silently truncates page-1 rows
  for (const status of [0, 204, 205, 302, 403, 429, 500, 503]) {
    const { client, calls } = makeClient(call => {
      if (call.callIndex === 0) {
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(i + 1)),
          error: null,
          status: 206,
        };
      }
      return { data: null, error: null, status };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(RELATION_TARGET),
      new RegExp(`^read item_relations: .*HTTP status ${status}`),
      `page-2 outage status ${status}`
    );
    assert.equal(calls.length, 2);
  }

  // 9. Exact 20,000 rows (40 full pages + 1 empty terminating page = MAX_STRIP_PAGES calls) succeeds
  {
    const { client, calls } = makeClient(call => {
      if (call.callIndex < 40) {
        const start = call.callIndex * 500 + 1;
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(start + i)),
          error: null,
          status: 206,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    const rows = await createSupabaseStripStore(client).listCandidateRows(RELATION_TARGET);
    assert.equal(rows.length, 20_000);
    assert.equal(calls.length, MAX_STRIP_PAGES);
  }

  // 10. 20,001 rows fails closed on the 41st call
  {
    const { client, calls } = makeClient(call => {
      const start = call.callIndex * 500 + 1;
      if (call.callIndex < 40) {
        return {
          data: Array.from({ length: 500 }, (_, i) => makeCandidateRow(start + i)),
          error: null,
          status: 206,
        };
      }
      return { data: [makeCandidateRow(start)], error: null, status: 200 };
    });
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).listCandidateRows(RELATION_TARGET),
      /refusing to plan on a partial read/,
      '20,001 rows partial-read guard'
    );
    assert.equal(calls.length, MAX_STRIP_PAGES);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Query 2: findIdByUrl                                                                       */
/* ------------------------------------------------------------------------------------------ */

test('#5247 findIdByUrl: fails closed on bad statuses, envelopes, array data, multi-row, and malformed id', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [{ id: ID(1) }]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
        new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
        `findIdByUrl ${tc.label}`
      );
    }
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
      new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
      `findIdByUrl ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
      new RegExp(`^read expert_citations: .*${tc.pattern.source}`),
      `findIdByUrl ${tc.label}`
    );
  }

  // Multi-row result (> 1) fails closed
  {
    const { client } = makeClient(() => ({
      data: [{ id: ID(1) }, { id: ID(2) }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
      /expert_citations has more than one row with the URL/,
      'findIdByUrl > 1 rows'
    );
  }

  // Missing / blank / non-string id in single row fails closed
  for (const badRow of [{}, { id: undefined }, { id: null }, { id: '' }, { id: '  ' }, { id: 9 }]) {
    const { client } = makeClient(() => ({ data: [badRow], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
      /^read expert_citations: .*missing id/,
      `findIdByUrl bad id ${JSON.stringify(badRow)}`
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Query 3: readUrl                                                                           */
/* ------------------------------------------------------------------------------------------ */

test('#5247 readUrl: fails closed on bad statuses, envelopes, array data, multi-row, and non-string url', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [{ source_url: own('/a') }]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
        new RegExp(`^read item_relations: .*${tc.pattern.source}`),
        `readUrl ${tc.label}`
      );
    }
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
      new RegExp(`^read item_relations: .*${tc.pattern.source}`),
      `readUrl ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
      new RegExp(`^read item_relations: .*${tc.pattern.source}`),
      `readUrl ${tc.label}`
    );
  }

  // Multi-row result (> 1) fails closed
  {
    const { client } = makeClient(() => ({
      data: [{ source_url: own('/a') }, { source_url: own('/b') }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
      new RegExp(`^read item_relations: .*returned 2 rows for single id ${ID(1)}`),
      'readUrl > 1 rows'
    );
  }

  // Missing or non-string/non-null target.column in single row fails closed
  {
    const { client } = makeClient(() => ({ data: [{}], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
      /^read item_relations: .*missing source_url/,
      'readUrl missing source_url'
    );
  }
  for (const badRow of [
    { source_url: undefined },
    { source_url: 123 },
    { source_url: {} },
    { source_url: [] },
  ]) {
    const { client } = makeClient(() => ({ data: [badRow], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () => createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)),
      /^read item_relations: .*invalid source_url/,
      `readUrl bad source_url ${JSON.stringify(badRow)}`
    );
  }

  // Nullable SQL NULL source_url (item_relations.source_url is nullable) resolves cleanly to null
  {
    const { client } = makeClient(() => ({
      data: [{ source_url: null }],
      error: null,
      status: 200,
    }));
    assert.equal(await createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(1)), null);
  }
});

test('#5247 planRevert/runRevert via createSupabaseStripStore skips a cleared NULL source_url row and restores the remaining row', async () => {
  const snapshot: StripSnapshot = {
    kind: 'strip-locale-url-prefix',
    createdAt: '2026-12-26T16:00:00.000Z',
    rows: [
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(1),
        old_url: own('/vi/cleared'),
        new_url: own('/cleared'),
      },
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(2),
        old_url: own('/vi/kept'),
        new_url: own('/kept'),
      },
    ],
  };
  const updatedIds: string[] = [];
  const { client } = makeClient(call => {
    const isUpdate = call.ops.some(([name]) => name === 'update');
    const idEq = call.ops.find(([name, args]) => name === 'eq' && args[0] === 'id');
    const rowId = idEq?.[1]?.[1] as string | undefined;
    if (isUpdate) {
      if (rowId) updatedIds.push(rowId);
      return { data: rowId ? [{ id: rowId }] : [], error: null, status: 200 };
    }
    if (rowId === ID(1)) {
      return { data: [{ source_url: null }], error: null, status: 200 };
    }
    if (rowId === ID(2)) {
      return { data: [{ source_url: own('/kept') }], error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });

  const store = createSupabaseStripStore(client);
  const plan = await planRevert(store, snapshot);
  assert.equal(plan.rows.length, 2);
  assert.equal(plan.rows[0]!.verdict, 'skipped');
  assert.equal(plan.rows[1]!.verdict, 'revert');
  assert.equal(plan.reverts.length, 1);

  const result = await runRevert(store, snapshot, { apply: true, expect: 1 });
  assert.equal(result.written, 1);
  assert.deepEqual(updatedIds, [ID(2)]);
});

/* ------------------------------------------------------------------------------------------ */
/* Query 4: updateUrl                                                                         */
/* ------------------------------------------------------------------------------------------ */

test('#5247 updateUrl: fails closed on bad statuses, envelopes, array data, multi-row, missing id, and mismatched id', async () => {
  for (const tc of BAD_STATUS_CASES) {
    for (const payload of [null, [], [{ id: ID(1) }]]) {
      const { client } = makeClient(() => ({ data: payload, error: null, status: tc.status }));
      await assertRejectsNoSecret(
        () =>
          createSupabaseStripStore(client).updateUrl(
            CITATION_TARGET,
            ID(1),
            own('/vi/a'),
            own('/a')
          ),
        new RegExp(`^update expert_citations ${ID(1)}: .*${tc.pattern.source}`),
        `updateUrl ${tc.label}`
      );
    }
  }
  for (const tc of BAD_ENVELOPE_CASES) {
    const { client } = makeClient(() => tc.make());
    await assertRejectsNoSecret(
      () =>
        createSupabaseStripStore(client).updateUrl(CITATION_TARGET, ID(1), own('/vi/a'), own('/a')),
      new RegExp(`^update expert_citations ${ID(1)}: .*${tc.pattern.source}`),
      `updateUrl ${tc.label}`
    );
  }
  for (const tc of BAD_ARRAY_DATA_CASES) {
    const { client } = makeClient(() => ({ data: tc.make(), error: null, status: 200 }));
    await assertRejectsNoSecret(
      () =>
        createSupabaseStripStore(client).updateUrl(CITATION_TARGET, ID(1), own('/vi/a'), own('/a')),
      new RegExp(`^update expert_citations ${ID(1)}: .*${tc.pattern.source}`),
      `updateUrl ${tc.label}`
    );
  }

  // Multi-row update (> 1) fails closed
  {
    const { client } = makeClient(() => ({
      data: [{ id: ID(1) }, { id: ID(2) }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () =>
        createSupabaseStripStore(client).updateUrl(CITATION_TARGET, ID(1), own('/vi/a'), own('/a')),
      new RegExp(`^update expert_citations ${ID(1)}: .*updated 2 rows for single id ${ID(1)}`),
      'updateUrl > 1 rows'
    );
  }

  // Missing / blank / non-string id in returned row fails closed
  for (const badRow of [
    {},
    { id: undefined },
    { id: null },
    { id: '' },
    { id: '   ' },
    { id: 7 },
  ]) {
    const { client } = makeClient(() => ({ data: [badRow], error: null, status: 200 }));
    await assertRejectsNoSecret(
      () =>
        createSupabaseStripStore(client).updateUrl(CITATION_TARGET, ID(1), own('/vi/a'), own('/a')),
      new RegExp(`^update expert_citations ${ID(1)}: .*missing id`),
      `updateUrl bad id ${JSON.stringify(badRow)}`
    );
  }

  // Mismatched updated row ID fails closed
  {
    const { client } = makeClient(() => ({
      data: [{ id: ID(999) }],
      error: null,
      status: 200,
    }));
    await assertRejectsNoSecret(
      () =>
        createSupabaseStripStore(client).updateUrl(CITATION_TARGET, ID(1), own('/vi/a'), own('/a')),
      new RegExp(
        `^update expert_citations ${ID(1)}: .*unexpected row id ${ID(999)} \\(expected ${ID(1)}\\)`
      ),
      'updateUrl mismatched id'
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Happy paths across all 4 queries                                                           */
/* ------------------------------------------------------------------------------------------ */

test('#5247 all 4 queries: happy paths with 200, 201, 206, omitted status, undefined status, and null-prototype envelopes/rows', async () => {
  const validStatuses: ReadonlyArray<number | undefined> = [200, 201, 206, undefined];

  for (const status of validStatuses) {
    const envelope = (data: unknown) =>
      status === undefined ? { data, error: null } : { data, error: null, status };

    // listCandidateRows: empty and non-empty
    {
      const { client } = makeClient(() => envelope([]));
      assert.deepEqual(
        await createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET),
        []
      );
    }
    {
      const { client } = makeClient(() => envelope([makeCandidateRow(1), makeCandidateRow(2)]));
      assert.deepEqual(await createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET), [
        { table: 'expert_citations', id: ID(1), url: own('/vi/p1') },
        { table: 'expert_citations', id: ID(2), url: own('/vi/p2') },
      ]);
    }

    // findIdByUrl: 0 rows -> null, 1 row -> id
    {
      const { client } = makeClient(() => envelope([]));
      assert.equal(
        await createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
        null
      );
    }
    {
      const { client } = makeClient(() => envelope([{ id: ID(7) }]));
      assert.equal(
        await createSupabaseStripStore(client).findIdByUrl(CITATION_TARGET, own('/a')),
        ID(7)
      );
    }

    // readUrl: 0 rows -> null, 1 row -> url string
    {
      const { client } = makeClient(() => envelope([]));
      assert.equal(await createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(7)), null);
    }
    {
      const { client } = makeClient(() => envelope([{ source_url: own('/a') }]));
      assert.equal(
        await createSupabaseStripStore(client).readUrl(RELATION_TARGET, ID(7)),
        own('/a')
      );
    }

    // updateUrl: 0 rows -> false (CAS miss), 1 matching row -> true
    {
      const { client } = makeClient(() => envelope([]));
      assert.equal(
        await createSupabaseStripStore(client).updateUrl(
          RELATION_TARGET,
          ID(7),
          own('/vi/a'),
          own('/a')
        ),
        false
      );
    }
    {
      const { client } = makeClient(() => envelope([{ id: ID(7) }]));
      assert.equal(
        await createSupabaseStripStore(client).updateUrl(
          RELATION_TARGET,
          ID(7),
          own('/vi/a'),
          own('/a')
        ),
        true
      );
    }
  }

  // Explicit `status: undefined` property and null-prototype envelopes/rows work cleanly
  {
    const nullProtoEnv = Object.assign(Object.create(null) as Record<string, unknown>, {
      data: [
        Object.assign(Object.create(null) as Record<string, unknown>, {
          id: ID(3),
          source_url: own('/vi/null-proto'),
        }),
      ],
      error: null,
      status: undefined,
    });
    const { client } = makeClient(() => nullProtoEnv);
    assert.deepEqual(await createSupabaseStripStore(client).listCandidateRows(CITATION_TARGET), [
      { table: 'expert_citations', id: ID(3), url: own('/vi/null-proto') },
    ]);
  }
});
