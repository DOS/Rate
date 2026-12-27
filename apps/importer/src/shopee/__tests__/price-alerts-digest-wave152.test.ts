/**
 * Wave 152 hardening tests for `price-alerts-digest.ts` (DOS/Rate#5429):
 * - Strict PostgREST `UPDATE` envelope validation for `price_alerts` cooldown writes
 * - Transport throw isolation inside the update loop (`dbUpdatesFailed += 1`)
 * - Hardened `getWorkerRateClient` / `validateWorkerAuthResponse` CLI auth validation
 * - Read-side paging guards against HTTP 205, malformed envelopes, non-plain rows,
 *   and silent `MAX_DENSE_ARRAY_ITEMS` (50k) truncation
 * - Hardened `awaitQueryResult` for getter-defined thenables and isolated proxy resolution
 * - Real `@supabase/supabase-js` `createClient` end-to-end verification
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { RateSupabaseClient } from '../types.js';
import {
  getWorkerRateClient,
  runPriceAlertsDigest,
  runPriceAlertsDigestCli,
  validateFetchedPlainRows,
  validatePriceAlertUpdateResponse,
  validateWorkerAuthResponse,
  type WorkerRateClient,
} from '../jobs/price-alerts-digest.js';

const TEST_SIGNING_SECRET = ['01234567', '89abcdef'].join('').repeat(2);
const TEST_RESEND_KEY = ['re', 'wave152', 'stub', '001'].join('_');
const TEST_PUB_KEY = ['sb', 'pub', 'wave152', 'key', '123456'].join('_');
const TEST_WORKER_PASS = ['worker', 'wave152', 'pass'].join('-');

const ALERT_ID_1 = '11111111-2222-4333-8444-555555555551';
const ALERT_ID_2 = '11111111-2222-4333-8444-555555555552';
const ALERT_ID_3 = '11111111-2222-4333-8444-555555555553';
const MASTER_ID_1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1';
const CAT_ID_1 = 'cccccccc-1111-4222-8333-444444444441';
const OFFER_ID_1 = 'dddddddd-1111-4222-8333-444444444441';
const MERCHANT_ID_1 = 'eeeeeeee-1111-4222-8333-444444444441';
const NOW = new Date('2026-12-26T12:00:00.000Z');

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const obj = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter exploded on ${key}`);
    },
  });
  return obj;
}

function makeWriteOnlyObject(base: Record<string, unknown>, key: string): Record<string, unknown> {
  const obj = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    set() {
      // intentionally write-only
    },
  });
  return obj;
}

class CustomBox {
  readonly data = null;
  readonly error = null;
  readonly status = 200;
}

class GetterThenable {
  constructor(private readonly payload: unknown) {}

  get then(): (
    onFulfilled: (v: unknown) => unknown,
    onRejected?: (e: unknown) => unknown
  ) => Promise<unknown> {
    return (onFulfilled, onRejected) => Promise.resolve(this.payload).then(onFulfilled, onRejected);
  }
}

interface MockTables {
  price_alerts: unknown[];
  master_products: unknown[];
  categories: unknown[];
  products: unknown[];
  merchants: unknown[];
  price_history: unknown[];
}

function makeBaseTables(alertIds: readonly string[] = [ALERT_ID_1]): MockTables {
  return {
    categories: [{ id: CAT_ID_1, slug: 'smartphones' }],
    master_products: [
      {
        id: MASTER_ID_1,
        slug: 'iphone-17-pro-256gb',
        name: 'iPhone 17 Pro 256GB',
        status: 'published',
        category_id: CAT_ID_1,
      },
    ],
    merchants: [
      {
        id: MERCHANT_ID_1,
        name: 'CellphoneS',
        platform: 'cellphones',
        is_official: true,
        archived_at: null,
      },
    ],
    products: [
      {
        id: OFFER_ID_1,
        cluster_id: MASTER_ID_1,
        merchant_id: MERCHANT_ID_1,
        platform: 'cellphones',
        price_current: 24_990_000,
        availability: 'in_stock',
        stock: 10,
        origin: 'crawl',
      },
    ],
    price_history: [
      {
        id: 1,
        product_id: OFFER_ID_1,
        price: 25_500_000,
        recorded_at: '2026-12-10T00:00:00.000Z',
        origin: 'crawl',
      },
    ],
    price_alerts: alertIds.map((id, idx) => ({
      id,
      master_product_id: MASTER_ID_1,
      subscriber_email: `buyer${idx + 1}@example.com`,
      target_price: 26_000_000,
      locale: 'en',
      is_active: true,
      last_triggered_at: null,
      created_at: `2026-12-0${idx + 1}T00:00:00.000Z`,
    })),
  };
}

function createConfigurableMockSupabase(opts: {
  tables?: Partial<MockTables>;
  readEnvelopeForTable?: (tableName: string, pageCallIndex: number, rows: unknown[]) => unknown;
  updateHandler?: (alertId: string, payload: Record<string, unknown>) => unknown;
}): RateSupabaseClient {
  const base = makeBaseTables();
  const tables: MockTables = {
    price_alerts: opts.tables?.price_alerts ?? base.price_alerts,
    master_products: opts.tables?.master_products ?? base.master_products,
    categories: opts.tables?.categories ?? base.categories,
    products: opts.tables?.products ?? base.products,
    merchants: opts.tables?.merchants ?? base.merchants,
    price_history: opts.tables?.price_history ?? base.price_history,
  };
  const pageCallsByTable = new Map<string, number>();

  const makeSelectBuilder = (tableName: string) => {
    const rawTableRows = (tables as unknown as Record<string, unknown[]>)[tableName] ?? [];
    let gtCursor: string | null = null;
    const builder = {
      eq() {
        return builder;
      },
      in() {
        return builder;
      },
      not() {
        return builder;
      },
      or() {
        return builder;
      },
      gt(col: string, val: unknown) {
        if (col === 'id') {
          gtCursor = String(val);
        }
        return builder;
      },
      gte() {
        return builder;
      },
      lte() {
        return builder;
      },
      order() {
        return builder;
      },
      limit(n: number) {
        const callIdx = pageCallsByTable.get(tableName) ?? 0;
        pageCallsByTable.set(tableName, callIdx + 1);
        const pageRows = gtCursor === null ? rawTableRows.slice(0, n) : [];
        if (opts.readEnvelopeForTable) {
          return opts.readEnvelopeForTable(tableName, callIdx, pageRows);
        }
        return Promise.resolve({ data: pageRows, error: null, status: 200 });
      },
    };
    return builder;
  };

  return {
    from(tableName: string) {
      return {
        select() {
          return makeSelectBuilder(tableName);
        },
        update(payload: Record<string, unknown>) {
          return {
            eq(_col: string, val: string) {
              if (opts.updateHandler) {
                return opts.updateHandler(val, payload);
              }
              return Promise.resolve({ data: null, error: null, status: 204 });
            },
          };
        },
      };
    },
  } as unknown as RateSupabaseClient;
}

test('validatePriceAlertUpdateResponse allows only valid 200/204/undefined envelopes with own error: null', () => {
  for (const okEnvelope of [
    { error: null },
    { data: null, error: null },
    { data: null, error: null, status: 204 },
    { error: null, status: 204 },
    { data: null, error: null, status: 200 },
    { data: [], error: null, status: 200 },
    { error: null, status: 200 },
    Object.assign(Object.create(null), { data: null, error: null, status: 204 }),
  ]) {
    const res = validatePriceAlertUpdateResponse(okEnvelope);
    assert.equal(res.ok, true, `expected valid envelope: ${JSON.stringify(okEnvelope)}`);
    assert.equal(res.errorMessage, null);
  }

  // Disallowed HTTP statuses (including error-less 205, 1xx, 201-203, 206-299, 3xx, 4xx, 429, 5xx, 0, -0, malformed)
  for (const badStatus of [
    0,
    -0,
    100,
    101,
    199,
    201,
    202,
    203,
    205,
    206,
    207,
    299,
    300,
    302,
    304,
    400,
    401,
    403,
    404,
    409,
    429,
    500,
    502,
    503,
    504,
    200.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '200',
    null,
    {},
    true,
  ]) {
    const res = validatePriceAlertUpdateResponse({
      data: null,
      error: null,
      status: badStatus,
    });
    assert.equal(res.ok, false, `expected status ${String(badStatus)} to fail closed`);
    assert.ok(res.errorMessage);
  }

  // Non-plain envelopes, empty/incomplete envelopes, own __proto__, falsy non-null errors,
  // throwing getters, write-only accessors, 204-with-payload, non-array payload
  const protoOwnEnvelope = JSON.parse('{"__proto__":{"polluted":1},"data":null,"error":null}');
  for (const [label, badEnvelope] of [
    ['null', null],
    ['undefined', undefined],
    ['string', 'ok'],
    ['number', 200],
    ['boolean', true],
    ['array', []],
    ['Date', new Date()],
    ['Map', new Map()],
    ['Set', new Set()],
    ['class instance', new CustomBox()],
    ['revoked proxy', makeRevokedProxy()],
    ['empty {}', {}],
    ['missing own error with data', { data: null }],
    ['missing own error with status 204', { status: 204 }],
    ['missing own error with status 200', { status: 200 }],
    ['own error undefined', { data: null, error: undefined }],
    ['falsy error empty string', { data: null, error: '' }],
    ['falsy error 0', { data: null, error: 0 }],
    ['falsy error -0', { data: null, error: -0 }],
    ['falsy error false', { data: null, error: false }],
    ['falsy error NaN', { data: null, error: Number.NaN }],
    ['falsy error 0n', { data: null, error: 0n }],
    ['symbol error', { data: null, error: Symbol('err') }],
    ['throwing error getter', makeThrowingGetterObject({ data: null }, 'error')],
    ['throwing status getter', makeThrowingGetterObject({ data: null, error: null }, 'status')],
    ['throwing data getter', makeThrowingGetterObject({ error: null, status: 200 }, 'data')],
    ['write-only error', makeWriteOnlyObject({ data: null }, 'error')],
    ['write-only status', makeWriteOnlyObject({ data: null, error: null }, 'status')],
    ['write-only data', makeWriteOnlyObject({ error: null, status: 200 }, 'data')],
    ['own __proto__', protoOwnEnvelope],
    ['204 with array payload', { data: [], error: null, status: 204 }],
    ['204 with object payload', { data: { id: 'x' }, error: null, status: 204 }],
    ['200 with undefined data', { data: undefined, error: null, status: 200 }],
    ['200 with string HTML data', { data: '<html>502</html>', error: null, status: 200 }],
    ['200 with object data', { data: { ok: true }, error: null, status: 200 }],
    [
      'contradictory 200 with error object',
      { data: null, error: { message: 'boom' }, status: 200 },
    ],
  ] as const) {
    const res = validatePriceAlertUpdateResponse(badEnvelope);
    assert.equal(res.ok, false, `expected ${label} to fail closed`);
    assert.ok(res.errorMessage, `expected errorMessage for ${label}`);
  }
});

test('runPriceAlertsDigest records dbUpdatesFailed on malformed update envelopes and isolates transport throws across batch', async () => {
  const badUpdateEnvelopes: Array<[string, unknown]> = [
    ['error-less 503', { data: null, error: null, status: 503 }],
    ['error-less 429', { data: null, error: null, status: 429 }],
    ['error-less 404', { data: null, error: null, status: 404 }],
    ['error-less 302', { data: null, error: null, status: 302 }],
    ['error-less 205', { data: null, error: null, status: 205 }],
    ['error-less 100', { data: null, error: null, status: 100 }],
    ['error-less 0', { data: null, error: null, status: 0 }],
    ['empty {}', {}],
    ['falsy error ""', { data: null, error: '' }],
    ['falsy error 0', { data: null, error: 0 }],
    ['falsy error false', { data: null, error: false }],
    ['falsy error NaN', { data: null, error: Number.NaN }],
    ['throwing status getter', makeThrowingGetterObject({ data: null, error: null }, 'status')],
    ['write-only error', makeWriteOnlyObject({ data: null }, 'error')],
    ['own __proto__', JSON.parse('{"__proto__":{"x":1},"data":null,"error":null}')],
    ['revoked proxy response', makeRevokedProxy()],
  ];

  for (const [label, envelope] of badUpdateEnvelopes) {
    const supabase = createConfigurableMockSupabase({
      updateHandler: () => Promise.resolve(envelope),
    });
    const summary = await runPriceAlertsDigest(supabase, {
      apply: true,
      now: NOW,
      unsubscribeSecret: TEST_SIGNING_SECRET,
      resendApiKey: TEST_RESEND_KEY,
      fromEmail: 'Rate <alerts@rate.vn>',
      sendEmail: async () => ({ id: 're_ok', status: 200 }),
    });
    assert.equal(summary.emailsSent, 1, label);
    assert.equal(summary.dbUpdatesSucceeded, 0, `${label} must not increment dbUpdatesSucceeded`);
    assert.equal(summary.dbUpdatesFailed, 1, `${label} must increment dbUpdatesFailed`);
  }

  // Multi-alert batch: alert 1 rejects (transport throw), alert 2 throws synchronously (revoked proxy),
  // alert 3 returns valid 204 -> batch completes without aborting alert 3!
  const multiSupabase = createConfigurableMockSupabase({
    tables: makeBaseTables([ALERT_ID_1, ALERT_ID_2, ALERT_ID_3]),
    updateHandler: alertId => {
      if (alertId === ALERT_ID_1) {
        return Promise.reject(new Error('ECONNRESET during PATCH'));
      }
      if (alertId === ALERT_ID_2) {
        throw makeRevokedProxy();
      }
      return Promise.resolve({ data: null, error: null, status: 204 });
    },
  });

  const batchSummary = await runPriceAlertsDigest(multiSupabase, {
    apply: true,
    now: NOW,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'Rate <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_batch', status: 200 }),
  });

  assert.equal(batchSummary.emailsSent, 3);
  assert.equal(batchSummary.dbUpdatesSucceeded, 1);
  assert.equal(batchSummary.dbUpdatesFailed, 2);

  // CLI fails non-zero when an error-less 503 update causes dbUpdatesFailed > 0
  const cliSupabase = createConfigurableMockSupabase({
    updateHandler: () => Promise.resolve({ data: null, error: null, status: 503 }),
  });
  let signOutCalled = 0;
  const mockWorker = Object.assign(cliSupabase, {
    host: 'example.supabase.co',
    signOut: async () => {
      signOutCalled += 1;
    },
  }) as WorkerRateClient;

  await assert.rejects(
    runPriceAlertsDigestCli(['--apply'], {
      env: {
        RATE_ALERT_UNSUBSCRIBE_SECRET: TEST_SIGNING_SECRET,
        RESEND_API_KEY: TEST_RESEND_KEY,
        ALERT_EMAIL_FROM: 'Rate <alerts@rate.vn>',
      },
      getClient: async () => mockWorker,
      runDigest: (client, opts) =>
        runPriceAlertsDigest(client, {
          ...opts,
          now: NOW,
          sendEmail: async () => ({ id: 're_cli', status: 200 }),
        }),
    }),
    /1 failed DB update\(s\)/
  );
  assert.equal(signOutCalled, 1);
});

test('awaitQueryResult handles getter-defined thenables and isolates hostile then accessors and proxies', async () => {
  // 1. Plain object with own getter-defined `then` succeeds on update and read
  const getterUpdateSupabase = createConfigurableMockSupabase({
    readEnvelopeForTable: (_t, _i, rows) =>
      Object.defineProperty({}, 'then', {
        enumerable: true,
        configurable: true,
        get() {
          return (onFulfilled: (v: unknown) => unknown) =>
            Promise.resolve({ data: rows, error: null, status: 200 }).then(onFulfilled);
        },
      }),
    updateHandler: () => new GetterThenable({ data: null, error: null, status: 204 }),
  });

  const okSummary = await runPriceAlertsDigest(getterUpdateSupabase, {
    apply: true,
    now: NOW,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'Rate <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_getter', status: 200 }),
  });
  assert.equal(okSummary.emailsSent, 1);
  assert.equal(okSummary.dbUpdatesSucceeded, 1);
  assert.equal(okSummary.dbUpdatesFailed, 0);

  // 2. Custom thenable resolving to a nested Promise succeeds
  const nestedPromiseSupabase = createConfigurableMockSupabase({
    updateHandler: () => ({
      then(onFulfilled: (v: unknown) => void) {
        onFulfilled(Promise.resolve({ data: null, error: null, status: 204 }));
      },
    }),
  });
  const nestedSummary = await runPriceAlertsDigest(nestedPromiseSupabase, {
    apply: true,
    now: NOW,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'Rate <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_nested', status: 200 }),
  });
  assert.equal(nestedSummary.dbUpdatesSucceeded, 1);
  assert.equal(nestedSummary.dbUpdatesFailed, 0);

  // 3. Throwing `then` getter, write-only `then` setter, non-function `then` getter,
  //    and resolved object with accessor `then` trap all fail closed cleanly into dbUpdatesFailed
  const hostileThenables: Array<[string, () => unknown]> = [
    ['throwing then getter', () => makeThrowingGetterObject({}, 'then')],
    ['write-only then setter', () => makeWriteOnlyObject({}, 'then')],
    [
      'non-function then getter',
      () =>
        Object.defineProperty({}, 'then', {
          enumerable: true,
          configurable: true,
          get() {
            return 'not-a-function';
          },
        }),
    ],
    [
      'thenable resolving to hostile accessor-then envelope',
      () => ({
        then(onFulfilled: (v: unknown) => void) {
          onFulfilled(makeThrowingGetterObject({ data: null, error: null, status: 204 }, 'then'));
        },
      }),
    ],
    [
      'thenable resolving to write-only-then envelope',
      () => ({
        then(onFulfilled: (v: unknown) => void) {
          onFulfilled(makeWriteOnlyObject({ data: null, error: null, status: 204 }, 'then'));
        },
      }),
    ],
    ['revoked proxy thenable', () => makeRevokedProxy()],
  ];

  for (const [label, makeThenable] of hostileThenables) {
    const supabase = createConfigurableMockSupabase({
      updateHandler: makeThenable,
    });
    const summary = await runPriceAlertsDigest(supabase, {
      apply: true,
      now: NOW,
      unsubscribeSecret: TEST_SIGNING_SECRET,
      resendApiKey: TEST_RESEND_KEY,
      fromEmail: 'Rate <alerts@rate.vn>',
      sendEmail: async () => ({ id: 're_hostile', status: 200 }),
    });
    assert.equal(summary.dbUpdatesSucceeded, 0, `${label} must not succeed`);
    assert.equal(summary.dbUpdatesFailed, 1, `${label} must record dbUpdatesFailed`);
  }
});

test('validateWorkerAuthResponse and getWorkerRateClient strictly validate auth envelopes and clean up sessions', async () => {
  const validSession = { access_token: 'jwt_worker_token_123', expires_in: 3600 };
  const validUser = { id: 'u_worker', role: 'rate_worker' };

  // Valid envelopes
  const verifiedNoStatus = validateWorkerAuthResponse({
    data: { session: validSession, user: validUser },
    error: null,
  });
  assert.equal(verifiedNoStatus.role, 'rate_worker');

  const verified200 = validateWorkerAuthResponse({
    data: { session: validSession, user: validUser },
    error: null,
    status: 200,
  });
  assert.equal(verified200.role, 'rate_worker');

  // Invalid HTTP statuses
  for (const badStatus of [
    0,
    -0,
    100,
    201,
    204,
    205,
    206,
    302,
    400,
    401,
    403,
    404,
    429,
    500,
    503,
    200.5,
    Number.NaN,
    '200',
    null,
  ]) {
    assert.throws(
      () =>
        validateWorkerAuthResponse({
          data: { session: validSession, user: validUser },
          error: null,
          status: badStatus,
        }),
      /Sign-in as rate_worker failed/
    );
  }

  // Malformed envelopes, falsy errors, throwing getters, write-only accessors, own __proto__,
  // bad access_token, bad role
  const badAuthCases: Array<[string, unknown]> = [
    ['null', null],
    ['array', []],
    ['class instance', new CustomBox()],
    ['revoked proxy', makeRevokedProxy()],
    ['empty {}', {}],
    ['falsy error ""', { data: { session: validSession, user: validUser }, error: '' }],
    ['falsy error 0', { data: { session: validSession, user: validUser }, error: 0 }],
    ['falsy error -0', { data: { session: validSession, user: validUser }, error: -0 }],
    ['falsy error false', { data: { session: validSession, user: validUser }, error: false }],
    ['falsy error NaN', { data: { session: validSession, user: validUser }, error: Number.NaN }],
    ['falsy error 0n', { data: { session: validSession, user: validUser }, error: 0n }],
    ['own error undefined', { data: { session: validSession, user: validUser }, error: undefined }],
    ['throwing error getter', makeThrowingGetterObject({ data: {} }, 'error')],
    ['write-only error', makeWriteOnlyObject({ data: {} }, 'error')],
    [
      'throwing status getter',
      makeThrowingGetterObject(
        { data: { session: validSession, user: validUser }, error: null },
        'status'
      ),
    ],
    [
      'write-only status',
      makeWriteOnlyObject(
        { data: { session: validSession, user: validUser }, error: null },
        'status'
      ),
    ],
    ['throwing data getter', makeThrowingGetterObject({ error: null }, 'data')],
    ['write-only data', makeWriteOnlyObject({ error: null }, 'data')],
    ['non-plain data', { data: new Map(), error: null }],
    [
      'own __proto__ on envelope',
      JSON.parse(
        '{"__proto__":{"p":1},"data":{"session":{"access_token":"tok"},"user":{"role":"rate_worker"}},"error":null}'
      ),
    ],
    [
      'own __proto__ on data',
      JSON.parse(
        '{"data":{"__proto__":{"p":1},"session":{"access_token":"tok"},"user":{"role":"rate_worker"}},"error":null}'
      ),
    ],
    [
      'own __proto__ on session',
      JSON.parse(
        '{"data":{"session":{"__proto__":{"p":1},"access_token":"tok"},"user":{"role":"rate_worker"}},"error":null}'
      ),
    ],
    [
      'own __proto__ on user',
      JSON.parse(
        '{"data":{"session":{"access_token":"tok"},"user":{"__proto__":{"p":1},"role":"rate_worker"}},"error":null}'
      ),
    ],
    [
      'throwing session getter',
      { data: makeThrowingGetterObject({ user: validUser }, 'session'), error: null },
    ],
    [
      'write-only session',
      { data: makeWriteOnlyObject({ user: validUser }, 'session'), error: null },
    ],
    ['non-plain session', { data: { session: new Date(), user: validUser }, error: null }],
    [
      'missing access_token',
      { data: { session: { expires_in: 3600 }, user: validUser }, error: null },
    ],
    [
      'empty access_token',
      { data: { session: { access_token: '' }, user: validUser }, error: null },
    ],
    [
      'whitespace access_token',
      { data: { session: { access_token: '   ' }, user: validUser }, error: null },
    ],
    [
      'space inside access_token',
      { data: { session: { access_token: 'a b' }, user: validUser }, error: null },
    ],
    [
      'control char access_token',
      { data: { session: { access_token: 'tok\n' }, user: validUser }, error: null },
    ],
    [
      'lone surrogate access_token',
      { data: { session: { access_token: 'tok\uD800' }, user: validUser }, error: null },
    ],
    [
      'non-string access_token',
      { data: { session: { access_token: 12345 }, user: validUser }, error: null },
    ],
    [
      'throwing access_token getter',
      {
        data: { session: makeThrowingGetterObject({}, 'access_token'), user: validUser },
        error: null,
      },
    ],
    [
      'write-only access_token',
      { data: { session: makeWriteOnlyObject({}, 'access_token'), user: validUser }, error: null },
    ],
    [
      'throwing user getter',
      { data: makeThrowingGetterObject({ session: validSession }, 'user'), error: null },
    ],
    [
      'write-only user',
      { data: makeWriteOnlyObject({ session: validSession }, 'user'), error: null },
    ],
    ['non-plain user', { data: { session: validSession, user: [] }, error: null }],
    [
      'throwing role getter',
      { data: { session: validSession, user: makeThrowingGetterObject({}, 'role') }, error: null },
    ],
    [
      'write-only role',
      { data: { session: validSession, user: makeWriteOnlyObject({}, 'role') }, error: null },
    ],
    [
      'wrong role',
      { data: { session: validSession, user: { role: 'authenticated' } }, error: null },
    ],
    [
      'control char role',
      { data: { session: validSession, user: { role: 'rate_worker\n' } }, error: null },
    ],
    [
      'lone surrogate role',
      { data: { session: validSession, user: { role: 'rate_worker\uD800' } }, error: null },
    ],
    ['non-string role', { data: { session: validSession, user: { role: 123 } }, error: null }],
  ];

  for (const [label, badAuth] of badAuthCases) {
    assert.throws(
      () => validateWorkerAuthResponse(badAuth),
      Error,
      `expected auth case "${label}" to fail closed`
    );
  }

  // getWorkerRateClient supports getter-defined auth thenable, cleans up via signOut on failure,
  // and does not let signOut errors mask the primary validation error.
  let signOutAttempts = 0;
  await assert.rejects(
    getWorkerRateClient(
      {
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
        RATE_WORKER_EMAIL: 'worker@rate.vn',
        RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
      },
      {
        createSupabaseClient: () =>
          ({
            auth: {
              signInWithPassword() {
                return new GetterThenable({
                  data: { session: { expires_in: 3600 }, user: validUser },
                  error: null,
                  status: 200,
                });
              },
              signOut() {
                signOutAttempts += 1;
                return Promise.reject(new Error('signOut transport error'));
              },
            },
            schema() {
              return { from: () => ({}) };
            },
          }) as unknown as SupabaseClient,
      }
    ),
    /missing session access_token/
  );
  assert.equal(signOutAttempts, 1);

  // Getter-defined auth thenable succeeds when response is valid
  const okWorker = await getWorkerRateClient(
    {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
      RATE_WORKER_EMAIL: 'worker@rate.vn',
      RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
    },
    {
      createSupabaseClient: () =>
        ({
          auth: {
            signInWithPassword() {
              return new GetterThenable({
                data: { session: validSession, user: validUser },
                error: null,
                status: 200,
              });
            },
            signOut() {
              return new GetterThenable({ error: null });
            },
          },
          schema() {
            return { from: () => ({}) };
          },
        }) as unknown as SupabaseClient,
    }
  );
  assert.equal(okWorker.host, 'example.supabase.co');
  await okWorker.signOut();
});

test('read-side paging fails closed on HTTP 205, malformed read envelopes, and non-plain rows across all tables', async () => {
  const allTables = [
    'price_alerts',
    'master_products',
    'categories',
    'products',
    'merchants',
    'price_history',
  ] as const;

  // 1. HTTP 205 fails closed on every single read table (even when data is [] or valid rows)
  for (const targetTable of allTables) {
    const supabase = createConfigurableMockSupabase({
      readEnvelopeForTable: (tableName, _idx, rows) => {
        if (tableName === targetTable) {
          return Promise.resolve({ data: rows, error: null, status: 205 });
        }
        return Promise.resolve({ data: rows, error: null, status: 200 });
      },
    });
    await assert.rejects(
      runPriceAlertsDigest(supabase, { now: NOW }),
      new RegExp(`${targetTable}: PostgREST returned HTTP status 205`)
    );
  }

  // 2. HTTP 206 Partial Content is allowed on read-side paging
  const ok206Supabase = createConfigurableMockSupabase({
    readEnvelopeForTable: (_tableName, _idx, rows) =>
      Promise.resolve({ data: rows, error: null, status: 206 }),
  });
  const ok206Summary = await runPriceAlertsDigest(ok206Supabase, { now: NOW });
  assert.equal(ok206Summary.eligibleAlerts, 1);

  // 3. Other bad read statuses & malformed envelopes fail closed
  for (const [label, badReadEnvelope] of [
    ['status 204', { data: [], error: null, status: 204 }],
    ['status 201', { data: [], error: null, status: 201 }],
    ['status 302', { data: [], error: null, status: 302 }],
    ['status 429', { data: [], error: null, status: 429 }],
    ['status 503', { data: [], error: null, status: 503 }],
    ['status 0', { data: [], error: null, status: 0 }],
    ['status -0', { data: [], error: null, status: -0 }],
    ['empty {}', {}],
    ['falsy error ""', { data: [], error: '' }],
    ['falsy error 0', { data: [], error: 0 }],
    ['falsy error false', { data: [], error: false }],
    ['falsy error NaN', { data: [], error: Number.NaN }],
    ['own error undefined', { data: [], error: undefined }],
    ['write-only error', makeWriteOnlyObject({ data: [] }, 'error')],
    ['write-only data', makeWriteOnlyObject({ error: null }, 'data')],
    ['write-only status', makeWriteOnlyObject({ data: [], error: null }, 'status')],
    ['own __proto__', JSON.parse('{"__proto__":{"p":1},"data":[],"error":null}')],
    ['revoked proxy', makeRevokedProxy()],
  ] as const) {
    const supabase = createConfigurableMockSupabase({
      readEnvelopeForTable: () => Promise.resolve(badReadEnvelope),
    });
    await assert.rejects(
      runPriceAlertsDigest(supabase, { now: NOW }),
      Error,
      `expected read envelope "${label}" to fail closed`
    );
  }

  // 4. Non-plain rows fail closed on every read table (instead of being silently dropped)
  for (const targetTable of allTables) {
    const base = makeBaseTables();
    const pollutedTables: Partial<MockTables> = {
      ...base,
      [targetTable]: [new Map(), ...base[targetTable]],
    };
    const supabase = createConfigurableMockSupabase({ tables: pollutedTables });
    await assert.rejects(
      runPriceAlertsDigest(supabase, { now: NOW }),
      new RegExp(`${targetTable}: fetchByKey returned corrupted non-plain row at index 0`)
    );
  }

  // 5. Row with own `__proto__` also fails closed
  const protoRow = JSON.parse(`{"__proto__":{"x":1},"id":"${CAT_ID_1}","slug":"smartphones"}`);
  const protoRowSupabase = createConfigurableMockSupabase({
    tables: {
      ...makeBaseTables(),
      categories: [protoRow],
    },
  });
  await assert.rejects(
    runPriceAlertsDigest(protoRowSupabase, { now: NOW }),
    /categories: fetchByKey returned corrupted non-plain row at index 0/
  );
});

test('validateFetchedPlainRows and read-side paging reject >2M arrays and never silently truncate >50k rows', async () => {
  // 1. Direct validateFetchedPlainRows guards
  assert.throws(() => validateFetchedPlainRows(null, 'price_alerts'), /non-array rows/);
  assert.throws(
    () => validateFetchedPlainRows([new Date()], 'price_alerts'),
    /non-plain row at index 0/
  );

  const sparse = new Array<unknown>(2);
  sparse[1] = { id: 'a' };
  assert.throws(() => validateFetchedPlainRows(sparse, 'price_alerts'), /sparse row at index 0/);

  const writeOnlyArr: unknown[] = [];
  Object.defineProperty(writeOnlyArr, 0, {
    enumerable: true,
    configurable: true,
    set() {
      // write-only
    },
  });
  assert.throws(
    () => validateFetchedPlainRows(writeOnlyArr, 'price_alerts'),
    /write-only row at index 0/
  );

  const throwingIndexArr: unknown[] = [];
  Object.defineProperty(throwingIndexArr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('row boom');
    },
  });
  assert.throws(
    () => validateFetchedPlainRows(throwingIndexArr, 'price_alerts'),
    /throwing row at index 0/
  );

  const overCeilingProxy = new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return 2_000_001;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => validateFetchedPlainRows(overCeilingProxy, 'price_alerts'),
    /Catalog array exceeds maximum length 2000000/
  );

  // 2. Single-page array exceeding 100,000 fails closed instead of silently truncating inside paging.ts
  const hugeSinglePageProxy = new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') return 100_001;
      return Reflect.get(target, prop, receiver);
    },
  });
  const hugePageSupabase = createConfigurableMockSupabase({
    readEnvelopeForTable: () =>
      Promise.resolve({ data: hugeSinglePageProxy, error: null, status: 200 }),
  });
  await assert.rejects(
    runPriceAlertsDigest(hugePageSupabase, { now: NOW }),
    /exceeds maximum single-page length 100000/
  );

  // 3. Multi-page dataset with 50,005 rows (> old MAX_DENSE_ARRAY_ITEMS = 50,000) is NOT truncated!
  const TOTAL_ALERTS = 50_005;
  const PAGE_SIZE = 1000;
  let alertPageIndex = 0;

  const largeMultiPageClient = {
    from(tableName: string) {
      return {
        select() {
          const builder = {
            eq() {
              return builder;
            },
            in() {
              return builder;
            },
            not() {
              return builder;
            },
            or() {
              return builder;
            },
            gt() {
              return builder;
            },
            gte() {
              return builder;
            },
            lte() {
              return builder;
            },
            order() {
              return builder;
            },
            limit() {
              if (tableName === 'price_alerts') {
                const start = alertPageIndex * PAGE_SIZE;
                alertPageIndex += 1;
                if (start >= TOTAL_ALERTS) {
                  return Promise.resolve({ data: [], error: null, status: 200 });
                }
                const end = Math.min(start + PAGE_SIZE, TOTAL_ALERTS);
                const page: Record<string, unknown>[] = [];
                for (let i = start; i < end; i += 1) {
                  const hexTail = i.toString(16).padStart(12, '0');
                  page.push({
                    id: `11111111-2222-4333-8444-${hexTail}`,
                    master_product_id: MASTER_ID_1,
                    subscriber_email: `u${i}@example.com`,
                    target_price: 26_000_000,
                    locale: 'en',
                    is_active: false, // keeps evaluation fast while verifying all 50,005 rows are scanned!
                    last_triggered_at: null,
                  });
                }
                return Promise.resolve({ data: page, error: null, status: 200 });
              }
              return Promise.resolve({ data: [], error: null, status: 200 });
            },
          };
          return builder;
        },
      };
    },
  } as unknown as RateSupabaseClient;

  const largeSummary = await runPriceAlertsDigest(largeMultiPageClient, { now: NOW });
  assert.equal(largeSummary.scannedAlerts, TOTAL_ALERTS);
  assert.equal(largeSummary.skippedInactiveOrInvalid, TOTAL_ALERTS);
});

test('real @supabase/supabase-js client end-to-end validates GET 205/206, PATCH 204/200/205/201/206/404/429/503, and auth envelopes', async () => {
  const base = makeBaseTables();

  const makeRealClient = (opts: {
    getAlertsStatus?: number;
    patchStatus?: number;
    patchBody?: string | null;
    tokenPayload?: Record<string, unknown>;
    tokenStatus?: number;
  }) => {
    const servedTables = new Set<string>();
    const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.pathname.endsWith('/token')) {
        return new Response(
          JSON.stringify(
            opts.tokenPayload ?? {
              access_token: 'real_wave152_token',
              token_type: 'bearer',
              expires_in: 3600,
              refresh_token: 'real_refresh',
              user: { id: 'worker-id', role: 'rate_worker' },
            }
          ),
          { status: opts.tokenStatus ?? 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.pathname.endsWith('/logout')) {
        return new Response(null, { status: 204 });
      }

      const tableName = url.pathname.split('/').pop() ?? '';
      if (method === 'PATCH' && tableName === 'price_alerts') {
        const status = opts.patchStatus ?? 204;
        if (opts.patchBody === undefined) {
          return new Response(null, { status });
        }
        return new Response(opts.patchBody, {
          status,
          headers: opts.patchBody !== null ? { 'content-type': 'application/json' } : undefined,
        });
      }

      if (method === 'GET') {
        const rows = servedTables.has(tableName)
          ? []
          : ((base as unknown as Record<string, unknown[]>)[tableName] ?? []);
        servedTables.add(tableName);
        const status = tableName === 'price_alerts' ? (opts.getAlertsStatus ?? 200) : 200;
        if (status === 205) {
          return new Response(null, { status: 205 });
        }
        return new Response(JSON.stringify(rows), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    return createClient('https://wave152-real.supabase.co', TEST_PUB_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: customFetch },
    });
  };

  // 1. PATCH 204 succeeds
  const client204 = makeRealClient({ patchStatus: 204 }).schema(
    'rate'
  ) as unknown as RateSupabaseClient;
  const sum204 = await runPriceAlertsDigest(client204, {
    apply: true,
    now: NOW,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'Rate <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_204', status: 200 }),
  });
  assert.equal(sum204.dbUpdatesSucceeded, 1);
  assert.equal(sum204.dbUpdatesFailed, 0);

  // 2. PATCH 200 with [] succeeds
  const client200 = makeRealClient({ patchStatus: 200, patchBody: '[]' }).schema(
    'rate'
  ) as unknown as RateSupabaseClient;
  const sum200 = await runPriceAlertsDigest(client200, {
    apply: true,
    now: NOW,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'Rate <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_200', status: 200 }),
  });
  assert.equal(sum200.dbUpdatesSucceeded, 1);
  assert.equal(sum200.dbUpdatesFailed, 0);

  // 3. PATCH 205, 201, 206, 404, 429, 503 all fail closed into dbUpdatesFailed
  for (const badPatch of [
    { patchStatus: 205, patchBody: null },
    { patchStatus: 201, patchBody: null },
    { patchStatus: 206, patchBody: '[]' },
    { patchStatus: 404, patchBody: 'Not Found' },
    { patchStatus: 429, patchBody: 'Rate Limited' },
    { patchStatus: 503, patchBody: 'Service Unavailable' },
  ]) {
    const client = makeRealClient(badPatch).schema('rate') as unknown as RateSupabaseClient;
    const sum = await runPriceAlertsDigest(client, {
      apply: true,
      now: NOW,
      unsubscribeSecret: TEST_SIGNING_SECRET,
      resendApiKey: TEST_RESEND_KEY,
      fromEmail: 'Rate <alerts@rate.vn>',
      sendEmail: async () => ({ id: 're_bad', status: 200 }),
    });
    assert.equal(sum.emailsSent, 1, `status ${badPatch.patchStatus}`);
    assert.equal(sum.dbUpdatesSucceeded, 0, `PATCH ${badPatch.patchStatus} must fail closed`);
    assert.equal(
      sum.dbUpdatesFailed,
      1,
      `PATCH ${badPatch.patchStatus} must increment dbUpdatesFailed`
    );
  }

  // 4. GET price_alerts HTTP 205 fails closed
  const clientGet205 = makeRealClient({ getAlertsStatus: 205 }).schema(
    'rate'
  ) as unknown as RateSupabaseClient;
  await assert.rejects(
    runPriceAlertsDigest(clientGet205, { now: NOW }),
    /price_alerts: PostgREST returned HTTP status 205/
  );

  // 5. GET price_alerts HTTP 206 succeeds
  const clientGet206 = makeRealClient({ getAlertsStatus: 206 }).schema(
    'rate'
  ) as unknown as RateSupabaseClient;
  const sumGet206 = await runPriceAlertsDigest(clientGet206, { now: NOW });
  assert.equal(sumGet206.eligibleAlerts, 1);

  // 6. Real client auth via getWorkerRateClient succeeds with valid token and fails closed on 503
  const workerOk = await getWorkerRateClient(
    {
      SUPABASE_URL: 'https://wave152-real.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
      RATE_WORKER_EMAIL: 'worker@rate.vn',
      RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
    },
    {
      createSupabaseClient: () => makeRealClient({}),
    }
  );
  assert.equal(workerOk.host, 'wave152-real.supabase.co');
  await workerOk.signOut();

  await assert.rejects(
    getWorkerRateClient(
      {
        SUPABASE_URL: 'https://wave152-real.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
        RATE_WORKER_EMAIL: 'worker@rate.vn',
        RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
      },
      {
        createSupabaseClient: () => makeRealClient({ tokenStatus: 503 }),
      }
    ),
    /Sign-in as rate_worker failed/
  );
});
