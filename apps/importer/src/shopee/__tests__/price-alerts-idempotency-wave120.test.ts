import assert from 'node:assert/strict';
import test from 'node:test';
import type { RateSupabaseClient } from '../types.js';
import {
  ResendApiError,
  isResendApiError,
  parseResendErrorPayload,
  sendPriceAlertEmail,
  type SendPriceAlertEmailInput,
} from '../alert-mailer.js';
import {
  ALERT_COOLDOWN_MS,
  MAX_PRICE_ALERT_IDEMPOTENCY_KEY_LENGTH,
  buildPriceAlertIdempotencyKey,
  runPriceAlertsDigest,
  runPriceAlertsDigestCli,
  type AlertCategoryRow,
  type AlertMasterProductRow,
  type AlertMerchantRow,
  type AlertPriceHistoryRow,
  type AlertProductOfferRow,
  type PriceAlertRow,
  type WorkerRateClient,
} from '../jobs/price-alerts-digest.js';

const TEST_HMAC_VECTOR_HEX = '0123456789abcdef'.repeat(2);
const STUB_MAILER_CRED = ['re', 'wave120', 'unit', '999999'].join('_');
const VALID_UNSUB_TOKEN =
  'v1.eyJ2IjoxLCJhaWQiOiIxMTExMTExMS0yMjIyLTQzMzMtODQ0NC01NTU1NTU1NTU1NTUiLCJlbWFpbCI6ImJ1eWVyQGV4YW1wbGUuY29tIiwibWlkIjoiYWFhYWFhYWEtYmJiYi00Y2NjLThkZGQtZWVlZWVlZWVlZWVlIiwiaWF0IjoxNzk1MzkyMDAwLCJleHAiOjE4MDMxNjgwMDB9.haDExk57Wy2MRQQnS4OKsQE_aZSabI0M0vqP6EcnJT8';

const ALERT_ID_1 = '11111111-2222-4333-8444-555555555555';
const ALERT_ID_2 = '22222222-3333-4444-8555-666666666666';
const MASTER_ID_1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CAT_ID_1 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

const BASE_SEND_INPUT: SendPriceAlertEmailInput = {
  toEmail: 'buyer@example.com',
  fromEmail: 'Rate <alerts@rate.vn>',
  resendApiKey: STUB_MAILER_CRED,
  locale: 'en',
  productName: 'iPhone 17 Pro 256GB',
  targetPrice: 26_000_000,
  bestPrice: 24_990_000,
  merchantName: 'CellphoneS',
  productUrl: 'https://rate.vn/smartphones/iphone-17-pro-256gb',
  unsubscribeToken: VALID_UNSUB_TOKEN,
  isAllTimeLow90d: true,
};

interface FakeDbTables {
  price_alerts?: PriceAlertRow[];
  master_products?: AlertMasterProductRow[];
  categories?: AlertCategoryRow[];
  products?: AlertProductOfferRow[];
  merchants?: AlertMerchantRow[];
  price_history?: AlertPriceHistoryRow[];
}

interface RecordedAlertUpdate {
  readonly id: string;
  readonly payload: Record<string, unknown>;
}

function createFakeDigestSupabase(
  tables: FakeDbTables,
  opts: { failUpdateIds?: ReadonlySet<string> } = {}
): {
  supabase: RateSupabaseClient;
  updates: RecordedAlertUpdate[];
  alertRows: Record<string, unknown>[];
} {
  const updates: RecordedAlertUpdate[] = [];
  const dataByTable: Record<string, Record<string, unknown>[]> = {
    price_alerts: (tables.price_alerts ?? []).map(r => ({ ...r })),
    master_products: (tables.master_products ?? []).map(r => ({ ...r })),
    categories: (tables.categories ?? []).map(r => ({ ...r })),
    products: (tables.products ?? []).map(r => ({ origin: 'crawl', ...r })),
    merchants: (tables.merchants ?? []).map(r => ({ ...r })),
    price_history: (tables.price_history ?? []).map(r => ({ origin: 'crawl', ...r })),
  };

  const makeSelectBuilder = (tableName: string) => {
    let rows = [...(dataByTable[tableName] ?? [])];
    const builder = {
      eq(col: string, val: unknown) {
        rows = rows.filter(r => r[col] === val);
        return builder;
      },
      in(col: string, vals: readonly unknown[]) {
        const set = new Set(vals);
        rows = rows.filter(r => set.has(r[col]));
        return builder;
      },
      not(col: string, op: string, val: unknown) {
        if (op === 'is' && val === null) {
          rows = rows.filter(r => r[col] !== null && r[col] !== undefined);
        }
        return builder;
      },
      or(_expr: string) {
        return builder;
      },
      gt(col: string, val: unknown) {
        rows = rows.filter(r => Number(r[col] ?? 0) > Number(val));
        return builder;
      },
      gte(col: string, val: unknown) {
        rows = rows.filter(r => String(r[col] ?? '') >= String(val ?? ''));
        return builder;
      },
      lte(col: string, val: unknown) {
        rows = rows.filter(r => Number(r[col] ?? 0) <= Number(val));
        return builder;
      },
      order(col: string) {
        rows = [...rows].sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          if (typeof av === 'number' && typeof bv === 'number') return av - bv;
          return String(av ?? '') < String(bv ?? '')
            ? -1
            : String(av ?? '') > String(bv ?? '')
              ? 1
              : 0;
        });
        return builder;
      },
      limit(n: number) {
        return Promise.resolve({ data: rows.slice(0, n), error: null });
      },
    };
    return builder;
  };

  const client = {
    from(tableName: string) {
      return {
        select(_columns: string) {
          return makeSelectBuilder(tableName);
        },
        update(payload: Record<string, unknown>) {
          return {
            eq(col: string, val: string) {
              assert.equal(tableName, 'price_alerts');
              assert.equal(col, 'id');
              assert.deepEqual(Object.keys(payload).sort(), ['last_triggered_at', 'updated_at']);
              if (opts.failUpdateIds?.has(val)) {
                return Promise.resolve({
                  data: null,
                  error: { message: 'simulated transient DB error' },
                });
              }
              updates.push({ id: val, payload: { ...payload } });
              for (const row of dataByTable.price_alerts ?? []) {
                if (row.id === val) {
                  row.last_triggered_at = payload.last_triggered_at;
                  row.updated_at = payload.updated_at;
                }
              }
              return Promise.resolve({ data: null, error: null });
            },
          };
        },
      };
    },
  };

  return {
    supabase: client as unknown as RateSupabaseClient,
    updates,
    alertRows: dataByTable.price_alerts!,
  };
}

function makeBaseTables(alertOverrides: Partial<PriceAlertRow> = {}): FakeDbTables {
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
    merchants: [{ id: 'm_1', name: 'CellphoneS', platform: 'cellphones', is_official: true }],
    products: [
      {
        id: 'offer_1',
        cluster_id: MASTER_ID_1,
        merchant_id: 'm_1',
        price_current: 24_990_000,
        availability: 'in_stock',
      },
    ],
    price_history: [],
    price_alerts: [
      {
        id: ALERT_ID_1,
        master_product_id: MASTER_ID_1,
        subscriber_email: 'buyer@example.com',
        target_price: 26_000_000,
        locale: 'en',
        is_active: true,
        last_triggered_at: null,
        created_at: '2026-11-01T00:00:00.000Z',
        ...alertOverrides,
      },
    ],
  };
}

async function captureStderrLogs<T>(
  fn: () => Promise<T>
): Promise<{ result: T; records: Record<string, unknown>[] }> {
  const originalWrite = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;

  try {
    const result = await fn();
    const lines = chunks
      .join('')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    const records: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON stderr output if any.
      }
    }
    return { result, records };
  } finally {
    process.stderr.write = originalWrite;
  }
}

test('buildPriceAlertIdempotencyKey is deterministic across retries, normalizes timestamps, advances per cycle, and enforces ASCII <= 128', () => {
  const initialNull = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: null,
  });
  const initialUndefined = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1.toUpperCase(),
  });
  assert.equal(initialNull, initialUndefined);
  assert.ok(initialNull.length <= MAX_PRICE_ALERT_IDEMPOTENCY_KEY_LENGTH);
  assert.match(initialNull, /^[\x21-\x7E]{1,128}$/);

  // Equivalent timestamps in different ISO/timezone/Date/epoch forms produce identical keys
  const keyUtcZ = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: '2026-11-16T12:00:00Z',
  });
  const keyUtcMillis = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: '2026-11-16T12:00:00.000Z',
  });
  const keyOffsetPlus7 = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: '2026-11-16T19:00:00+07:00',
  });
  const keyDateObj = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: new Date('2026-11-16T12:00:00.000Z'),
  });
  const keyEpochMs = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: Date.parse('2026-11-16T12:00:00.000Z'),
  });

  assert.equal(keyUtcZ, keyUtcMillis);
  assert.equal(keyUtcZ, keyOffsetPlus7);
  assert.equal(keyUtcZ, keyDateObj);
  assert.equal(keyUtcZ, keyEpochMs);
  assert.notEqual(keyUtcZ, initialNull);
  assert.ok(keyUtcZ.length <= MAX_PRICE_ALERT_IDEMPOTENCY_KEY_LENGTH);
  assert.match(keyUtcZ, /^[\x21-\x7E]{1,128}$/);

  // Advancing last_triggered_at produces a distinct key for the next cooldown cycle
  const keyNextCycle = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: '2026-11-23T12:00:00.000Z',
  });
  assert.notEqual(keyNextCycle, keyUtcZ);

  // Distinct alertId produces a distinct key
  const keyOtherAlert = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_2,
    lastTriggeredAt: null,
  });
  assert.notEqual(keyOtherAlert, initialNull);

  // Fails closed on invalid inputs and ignores prototype pollution
  for (const badInput of [
    null,
    undefined,
    [],
    'not-an-object',
    { alertId: 'not-a-uuid', lastTriggeredAt: null },
    { alertId: `${ALERT_ID_1}\r\nX-Evil: 1`, lastTriggeredAt: null },
    { alertId: ALERT_ID_1, lastTriggeredAt: 'not-a-timestamp' },
    { alertId: ALERT_ID_1, lastTriggeredAt: '' },
    { alertId: ALERT_ID_1, lastTriggeredAt: new Date(NaN) },
    { alertId: ALERT_ID_1, lastTriggeredAt: Number.POSITIVE_INFINITY },
    { alertId: ALERT_ID_1, lastTriggeredAt: 123.45 },
    { alertId: ALERT_ID_1, lastTriggeredAt: {} },
  ]) {
    assert.throws(() => buildPriceAlertIdempotencyKey(badInput as never));
  }

  Object.defineProperty(Object.prototype, 'lastTriggeredAt', {
    value: '2026-11-16T12:00:00.000Z',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    assert.equal(buildPriceAlertIdempotencyKey({ alertId: ALERT_ID_1 }), initialNull);
  } finally {
    delete (Object.prototype as Record<string, unknown>).lastTriggeredAt;
  }
});

test('sendPriceAlertEmail parses HTTP 409 Resend JSON into typed ResendApiError without secret leaks, CRLF injection, or unbounded reads', async () => {
  // 1. Payload mismatch variants on HTTP 409
  for (const errorName of [
    'invalid_idempotency_key',
    'idempotent_request_mismatch',
    'invalid_idempotent_request',
  ] as const) {
    let caught: unknown;
    try {
      await sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        idempotencyKey: buildPriceAlertIdempotencyKey({ alertId: ALERT_ID_1 }),
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              statusCode: 409,
              name: `${errorName}\r\nX-Injected: bad`,
              message: `Payload mismatch for Bearer ${STUB_MAILER_CRED} token=${VALID_UNSUB_TOKEN}\r\nnext-line`,
              debug_header: `Authorization: Bearer ${STUB_MAILER_CRED}`,
            }),
            { status: 409, headers: { 'content-type': 'application/json' } }
          )) as typeof fetch,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(isResendApiError(caught), `expected ResendApiError for ${errorName}`);
    assert.ok(caught instanceof ResendApiError);
    assert.equal(caught.status, 409);
    assert.equal(caught.errorName, `${errorName} x-injected: bad`);
    assert.equal(caught.isIdempotencyConflict, false, 'malformed error name must fail closed');
    assert.equal(caught.message.includes(STUB_MAILER_CRED), false, 'API key must never leak');
    assert.equal(caught.message.includes(VALID_UNSUB_TOKEN), false, 'unsub token must never leak');
    assert.equal(/[\r\n]/.test(caught.message), false, 'CRLF must be stripped');
    assert.equal(caught.message.includes('debug_header'), false, 'extra JSON fields must not leak');
  }

  // Exact classification assertions for clean Resend 409 payloads
  for (const [errorName, expectMismatch, expectConcurrent, expectConflict] of [
    ['invalid_idempotency_key', true, false, true],
    ['idempotent_request_mismatch', true, false, true],
    ['invalid_idempotent_request', true, false, true],
    ['concurrent_idempotent_requests', false, true, true],
    ['unknown_conflict_reason', false, false, false],
  ] as const) {
    let caught: unknown;
    try {
      await sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        idempotencyKey: buildPriceAlertIdempotencyKey({ alertId: ALERT_ID_1 }),
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              statusCode: 409,
              name: errorName,
              message: `Conflict detail with ${STUB_MAILER_CRED}`,
            }),
            { status: 409, headers: { 'content-type': 'application/json' } }
          )) as typeof fetch,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(isResendApiError(caught));
    assert.equal(caught.status, 409);
    assert.equal(caught.errorName, errorName);
    assert.equal(caught.isIdempotentPayloadMismatch, expectMismatch, errorName);
    assert.equal(caught.isConcurrentIdempotentRequest, expectConcurrent, errorName);
    assert.equal(caught.isIdempotencyConflict, expectConflict, errorName);
    assert.equal(caught.message.includes(STUB_MAILER_CRED), false);
    assert.ok(caught.message.includes('[REDACTED]'));
  }

  // 2. Non-409 status (HTTP 500) with idempotency error name must NOT classify as 409 idempotency conflict
  let caught500: unknown;
  try {
    await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            statusCode: 500,
            name: 'invalid_idempotency_key',
            message: 'Internal error',
          }),
          { status: 500 }
        )) as typeof fetch,
    });
  } catch (err) {
    caught500 = err;
  }
  assert.ok(isResendApiError(caught500));
  assert.equal(caught500.status, 500);
  assert.equal(caught500.isIdempotencyConflict, false);
  assert.equal(caught500.isIdempotentPayloadMismatch, false);
  assert.equal(caught500.isConcurrentIdempotentRequest, false);

  // 3. Oversized HTTP 409 stream is bounded and cancelled cleanly without leaking secrets
  let cancelled = false;
  let pulledChunks = 0;
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulledChunks += 1;
      controller.enqueue(
        new TextEncoder().encode(`Bearer ${STUB_MAILER_CRED} ` + 'x'.repeat(2048))
      );
      if (pulledChunks > 100) {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  let caughtHuge: unknown;
  try {
    await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () => new Response(hugeStream, { status: 409 })) as typeof fetch,
    });
  } catch (err) {
    caughtHuge = err;
  }
  assert.ok(isResendApiError(caughtHuge));
  assert.equal(caughtHuge.status, 409);
  assert.equal(caughtHuge.isIdempotencyConflict, false);
  assert.equal(cancelled, true, 'oversized 409 body stream must be cancelled at byte limit');
  assert.ok(pulledChunks <= 4, `expected bounded stream reads, got ${pulledChunks}`);
  assert.equal(caughtHuge.message.includes(STUB_MAILER_CRED), false);

  // 4. Prototype pollution cannot inject errorName on an empty JSON 409 payload
  Object.defineProperty(Object.prototype, 'name', {
    value: 'invalid_idempotency_key',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    assert.deepEqual(parseResendErrorPayload('{}'), { errorName: null, errorMessage: null });
  } finally {
    delete (Object.prototype as Record<string, unknown>).name;
  }
});

test('runPriceAlertsDigest wires deterministic Idempotency-Key across failed-DB retry, 200 replay, and next cooldown cycle', async () => {
  const nowRun1 = new Date('2026-11-23T12:00:00.000Z');
  const prevTriggeredRaw = '2026-11-16T19:00:00+07:00'; // equals 2026-11-16T12:00:00.000Z (exact 7d cooldown)
  const expectedKeyCycle1 = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: '2026-11-16T12:00:00.000Z',
  });

  // Dry-run preserves normalized lastTriggeredAtIso on EligiblePriceAlertCandidate
  const dryDb = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: prevTriggeredRaw }));
  const drySummary = await runPriceAlertsDigest(dryDb.supabase, { now: nowRun1, apply: false });
  assert.equal(drySummary.candidates.length, 1);
  assert.equal(drySummary.candidates[0]!.lastTriggeredAtIso, '2026-11-16T12:00:00.000Z');

  // Run 1: Resend returns 200 OK, but DB update fails -> last_triggered_at stays unchanged
  const observedHeadersRun1: Record<string, string>[] = [];
  const dbFailOnce = createFakeDigestSupabase(
    makeBaseTables({ last_triggered_at: prevTriggeredRaw }),
    { failUpdateIds: new Set([ALERT_ID_1]) }
  );
  const run1 = await runPriceAlertsDigest(dbFailOnce.supabase, {
    apply: true,
    now: nowRun1,
    unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
    resendApiKey: STUB_MAILER_CRED,
    fromEmail: 'Rate <alerts@rate.vn>',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      observedHeadersRun1.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ id: 're_run1_ok' }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(run1.emailsSent, 1);
  assert.equal(run1.emailsFailed, 0);
  assert.equal(run1.dbUpdatesSucceeded, 0);
  assert.equal(run1.dbUpdatesFailed, 1);
  assert.equal(observedHeadersRun1.length, 1);
  assert.equal(observedHeadersRun1[0]!['Idempotency-Key'], expectedKeyCycle1);

  // Run 2 (retry): DB still has old last_triggered_at; worker sends identical Idempotency-Key,
  // Resend returns 200 idempotent replay, and DB update now succeeds
  const observedHeadersRun2: Record<string, string>[] = [];
  const dbRetryOk = createFakeDigestSupabase(
    makeBaseTables({ last_triggered_at: prevTriggeredRaw })
  );
  const run2 = await runPriceAlertsDigest(dbRetryOk.supabase, {
    apply: true,
    now: nowRun1,
    unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
    resendApiKey: STUB_MAILER_CRED,
    fromEmail: 'Rate <alerts@rate.vn>',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      observedHeadersRun2.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ id: 're_run1_ok' }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(run2.emailsSent, 1);
  assert.equal(run2.emailsFailed, 0);
  assert.equal(run2.dbUpdatesSucceeded, 1);
  assert.equal(run2.dbUpdatesFailed, 0);
  assert.equal(observedHeadersRun2[0]!['Idempotency-Key'], expectedKeyCycle1);
  assert.equal(dbRetryOk.updates.length, 1);
  assert.equal(dbRetryOk.updates[0]!.payload.last_triggered_at, nowRun1.toISOString());

  // Run 3 (after next 7-day cooldown): last_triggered_at advanced -> distinct Idempotency-Key
  const nowRun3 = new Date(nowRun1.getTime() + ALERT_COOLDOWN_MS);
  const expectedKeyCycle2 = buildPriceAlertIdempotencyKey({
    alertId: ALERT_ID_1,
    lastTriggeredAt: nowRun1.toISOString(),
  });
  assert.notEqual(expectedKeyCycle2, expectedKeyCycle1);

  const observedHeadersRun3: Record<string, string>[] = [];
  const run3 = await runPriceAlertsDigest(dbRetryOk.supabase, {
    apply: true,
    now: nowRun3,
    unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
    resendApiKey: STUB_MAILER_CRED,
    fromEmail: 'Rate <alerts@rate.vn>',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      observedHeadersRun3.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ id: 're_run3_ok' }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(run3.emailsSent, 1);
  assert.equal(run3.dbUpdatesSucceeded, 1);
  assert.equal(observedHeadersRun3.length, 1);
  assert.equal(observedHeadersRun3[0]!['Idempotency-Key'], expectedKeyCycle2);
});

test('runPriceAlertsDigest reconciles last_triggered_at without resending on HTTP 409 payload mismatch and exits retry loop cleanly', async () => {
  const now = new Date('2026-11-23T12:05:00.000Z');

  for (const mismatchErrorName of [
    'invalid_idempotency_key',
    'idempotent_request_mismatch',
    'invalid_idempotent_request',
  ] as const) {
    let fetchCalls = 0;
    const db = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: null }));

    const { result: summary, records } = await captureStderrLogs(() =>
      runPriceAlertsDigest(db.supabase, {
        apply: true,
        now,
        unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
        resendApiKey: STUB_MAILER_CRED,
        fromEmail: 'Rate <alerts@rate.vn>',
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              statusCode: 409,
              name: mismatchErrorName,
              message: 'Idempotency key already used with a different payload',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch,
      })
    );

    assert.equal(fetchCalls, 1, `must not resend on 409 ${mismatchErrorName}`);
    assert.equal(summary.emailsSent, 0);
    assert.equal(summary.emailsFailed, 0);
    assert.equal(summary.idempotencyReconciled, 1);
    assert.equal(summary.skippedIdempotencyConflict, 0);
    assert.equal(summary.dbUpdatesSucceeded, 1);
    assert.equal(summary.dbUpdatesFailed, 0);
    assert.equal(db.updates.length, 1);
    assert.deepEqual(db.updates[0], {
      id: ALERT_ID_1,
      payload: {
        last_triggered_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    });

    const warnRecord = records.find(
      r => r.level === 'warn' && r.event === 'alerts_digest.idempotency_payload_mismatch'
    );
    assert.ok(warnRecord, `expected structured warn log for ${mismatchErrorName}`);

    // Follow-up run 5 minutes later skips the alert cleanly due to reconciled last_triggered_at
    let followUpFetchCalls = 0;
    const followUp = await runPriceAlertsDigest(db.supabase, {
      apply: true,
      now: new Date(now.getTime() + 5 * 60_000),
      unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
      resendApiKey: STUB_MAILER_CRED,
      fromEmail: 'Rate <alerts@rate.vn>',
      fetchImpl: (async () => {
        followUpFetchCalls += 1;
        return new Response(JSON.stringify({ id: 'should-not-call' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(followUpFetchCalls, 0);
    assert.equal(followUp.skippedCooldown, 1);
    assert.equal(followUp.plannedAlerts, 0);
  }

  // CLI resolves cleanly (exit 0 semantics) when 409 payload mismatch is reconciled in DB
  const cliDb = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: null }));
  const mockWorker = Object.assign(cliDb.supabase, {
    host: 'example.supabase.co',
    signOut: async () => undefined,
  }) as WorkerRateClient;
  const cliSummary = await runPriceAlertsDigestCli(['--apply'], {
    env: {
      RATE_ALERT_UNSUBSCRIBE_SECRET: TEST_HMAC_VECTOR_HEX,
      RESEND_API_KEY: STUB_MAILER_CRED,
      ALERT_EMAIL_FROM: 'Rate <alerts@rate.vn>',
    },
    getClient: async () => mockWorker,
    runDigest: (client, opts) =>
      runPriceAlertsDigest(client, {
        ...opts,
        now,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              statusCode: 409,
              name: 'idempotent_request_mismatch',
              message: 'Already sent with different payload',
            }),
            { status: 409 }
          )) as typeof fetch,
      }),
  });
  assert.equal(cliSummary.idempotencyReconciled, 1);
  assert.equal(cliSummary.dbUpdatesSucceeded, 1);
  assert.equal(cliSummary.emailsFailed, 0);

  // If DB reconciliation itself fails on 409 payload mismatch, dbUpdatesFailed increments cleanly
  const dbReconFail = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: null }), {
    failUpdateIds: new Set([ALERT_ID_1]),
  });
  const reconFailSummary = await runPriceAlertsDigest(dbReconFail.supabase, {
    apply: true,
    now,
    unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
    resendApiKey: STUB_MAILER_CRED,
    fromEmail: 'Rate <alerts@rate.vn>',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          statusCode: 409,
          name: 'invalid_idempotency_key',
          message: 'Idempotency key already used with different payload',
        }),
        { status: 409 }
      )) as typeof fetch,
  });
  assert.equal(reconFailSummary.idempotencyReconciled, 1);
  assert.equal(reconFailSummary.dbUpdatesSucceeded, 0);
  assert.equal(reconFailSummary.dbUpdatesFailed, 1);
});

test('runPriceAlertsDigest logs warning and does NOT mutate last_triggered_at on HTTP 409 concurrent_idempotent_requests', async () => {
  const now = new Date('2026-11-23T12:10:00.000Z');
  let fetchCalls = 0;
  const db = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: null }));

  const { result: summary, records } = await captureStderrLogs(() =>
    runPriceAlertsDigest(db.supabase, {
      apply: true,
      now,
      unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
      resendApiKey: STUB_MAILER_CRED,
      fromEmail: 'Rate <alerts@rate.vn>',
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            statusCode: 409,
            name: 'concurrent_idempotent_requests',
            message: 'Another request with the same idempotency key is currently in progress',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch,
    })
  );

  assert.equal(fetchCalls, 1, 'must not resend on concurrent 409');
  assert.equal(summary.emailsSent, 0);
  assert.equal(summary.emailsFailed, 0);
  assert.equal(summary.idempotencyReconciled, 0);
  assert.equal(summary.skippedIdempotencyConflict, 1);
  assert.equal(summary.dbUpdatesSucceeded, 0);
  assert.equal(summary.dbUpdatesFailed, 0);
  assert.equal(db.updates.length, 0, 'must NOT overwrite last_triggered_at on concurrent 409');
  assert.equal(db.alertRows[0]!.last_triggered_at, null);

  const warnRecord = records.find(
    r => r.level === 'warn' && r.event === 'alerts_digest.idempotency_concurrent_conflict'
  );
  assert.ok(warnRecord, 'expected structured warn log for concurrent 409');

  // Unknown HTTP 409 fails closed as a normal delivery failure without touching DB
  const unknown409Db = createFakeDigestSupabase(makeBaseTables({ last_triggered_at: null }));
  const unknown409Summary = await runPriceAlertsDigest(unknown409Db.supabase, {
    apply: true,
    now,
    unsubscribeSecret: TEST_HMAC_VECTOR_HEX,
    resendApiKey: STUB_MAILER_CRED,
    fromEmail: 'Rate <alerts@rate.vn>',
    fetchImpl: (async () => new Response('Conflict', { status: 409 })) as typeof fetch,
  });
  assert.equal(unknown409Summary.emailsSent, 0);
  assert.equal(unknown409Summary.emailsFailed, 1);
  assert.equal(unknown409Summary.idempotencyReconciled, 0);
  assert.equal(unknown409Summary.skippedIdempotencyConflict, 0);
  assert.equal(unknown409Summary.dbUpdatesSucceeded, 0);
  assert.equal(unknown409Db.updates.length, 0);
});
