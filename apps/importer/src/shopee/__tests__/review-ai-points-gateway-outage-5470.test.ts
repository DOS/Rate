/**
 * DOS/Rate#5470: Review AI & Product Points AI gateway outage handling tests.
 *
 * Verifies:
 * - Gateway error metadata preservation and secret/payload redaction in fromDosAiOutputLine.
 * - Transient gateway availability classification (all backends unavailable, model route
 *   unavailable, 429, 408, 5xx, timeout/connection unavailable) keeps reviews due without
 *   spending retry attempts.
 * - Structured failure-reason count logging without leaking review text or secrets.
 * - Non-zero CLI exit code when all or >= 50% of batch requests fail, while an isolated
 *   failure below threshold stores the rest and exits 0.
 * - Alignment in product-points-ai.ts (non-zero exit signal, warn/error logs with reasons).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { reviewTextHash, REVIEW_AI_PROMPT_VERSION } from '../review-ai-prompt.js';
import {
  BATCH_FAILURE_EXIT_SHARE,
  collectBatch,
  dosAiReviewAiClient,
  extractBatchResultFailureReason,
  formatFailureReasonsSummary,
  fromDosAiOutputLine,
  isBatchFailureThresholdExceeded,
  isTransientGatewayError,
  recordFailureReasonCount,
  reviewAiPointsExitCode,
  runReviewAiPointsJob,
  sanitizeGatewayErrorReason,
  type AiReviewRow,
  type AiStoreRow,
  type BatchRequest,
  type BatchResult,
  type ReviewAiClient,
} from '../jobs/review-ai-points.js';
import { productPointsAiExitCode, runProductPointsAiJob } from '../jobs/product-points-ai.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-12-27T04:00:00.000Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_1 = '11111111-1111-4111-8111-111111111111';
const MASTER_2 = '22222222-2222-4222-8222-222222222222';
const MASTER_3 = '33333333-3333-4333-8333-333333333333';
const REVIEW_SECRET_MARKER = 'UNIQUE_REVIEW_SECRET_PHRASE_XYZ987';
const REVIEW_COMMENT = `Pin xai ca ngay van con 30%, ra nang hoi kho nhin. Camera chup dem on, shop giao nhanh. ${REVIEW_SECRET_MARKER}`;

const revId = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface CapturedLog {
  level: 'info' | 'warn' | 'error';
  event: string;
  message: string;
  meta?: Record<string, unknown>;
  raw: string;
}

async function captureLogs<T>(fn: () => Promise<T>): Promise<{ value: T; logs: CapturedLog[] }> {
  const logs: CapturedLog[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const push = (fallbackLevel: 'info' | 'warn' | 'error', args: unknown[]) => {
    const raw = args.map(a => String(a)).join(' ');
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
        logs.push({
          level:
            parsed.level === 'error' || parsed.level === 'warn' || parsed.level === 'info'
              ? parsed.level
              : fallbackLevel,
          event: parsed.event,
          message: typeof parsed.message === 'string' ? parsed.message : '',
          meta:
            parsed.meta && typeof parsed.meta === 'object'
              ? (parsed.meta as Record<string, unknown>)
              : undefined,
          raw,
        });
      }
    } catch {
      // Ignore non-JSON output.
    }
  };
  console.log = (...args: unknown[]) => push('info', args);
  console.warn = (...args: unknown[]) => push('warn', args);
  console.error = (...args: unknown[]) => push('error', args);
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

function makeReview(n: number): AiReviewRow {
  return {
    id: revId(n),
    product_id: 'l-1',
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    comment: REVIEW_COMMENT,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
  };
}

type Row = Record<string, unknown>;

function makeReviewAiFakeSupabase(opts: {
  reviewCount: number;
  extractions?: Row[];
  batches?: Row[];
}) {
  const reviews = Array.from({ length: opts.reviewCount }, (_, i) => ({
    ...makeReview(i + 1),
  })) as unknown as Row[];
  const tables: Record<string, Row[]> = {
    reviews,
    review_points: [],
    review_ai_extractions: (opts.extractions ?? []).map(r => ({ ...r })),
    review_ai_batches: (opts.batches ?? []).map(r => ({ ...r })),
    products: [{ id: 'l-1', cluster_id: MASTER_1, origin: 'crawl' }],
    master_products: [{ id: MASTER_1, category_id: CAT_PHONES }],
    categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
  };
  const rpcCalls: AiStoreRow[][] = [];
  const query = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        rows = rows.filter(r => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        rows = rows.filter(r => vals.includes(r[col]));
        return builder;
      },
      gt: (col: string, val: string) => {
        rows = rows.filter(r => String(r[col]) > val);
        return builder;
      },
      order: (key: string) => {
        rows.sort((a, b) => (String(a[key]) < String(b[key]) ? -1 : 1));
        return builder;
      },
      limit: (n: number) =>
        Promise.resolve({
          data: rows.slice(0, Math.min(n, 1000)).map(r => ({ ...r })),
          error: null,
        }),
      insert: (row: Row) => {
        tables[table]!.push(JSON.parse(JSON.stringify(row)) as Row);
        return Promise.resolve({ error: null });
      },
      update: (patch: Row) => ({
        eq: (col: string, val: unknown) => {
          for (const r of tables[table]!) {
            if (r[col] === val && !(table === 'review_ai_batches' && r.status === 'stored')) {
              Object.assign(r, patch);
            }
          }
          return Promise.resolve({ error: null });
        },
      }),
    };
    return builder;
  };
  const client = {
    from: (table: string) => query(table),
    rpc: (name: string, args: { p_rows?: AiStoreRow[] }) => {
      assert.equal(name, 'store_review_ai_points');
      const rows = args.p_rows ?? [];
      rpcCalls.push(rows);
      const counts: Record<string, number> = { stored: 0, empty: 0, rejected: 0, failed: 0 };
      for (const row of rows) {
        const outcome = row.failed
          ? 'failed'
          : row.points.length > 0
            ? 'stored'
            : row.rejected > 0
              ? 'rejected'
              : 'empty';
        counts[outcome] = (counts[outcome] ?? 0) + 1;
        const markers = tables.review_ai_extractions!;
        const idx = markers.findIndex(m => m.review_id === row.id);
        const prevAttempts = idx >= 0 ? Number(markers[idx]!.attempts ?? 0) : 0;
        const nextAttempts = outcome === 'failed' ? prevAttempts + 1 : 1;
        if (idx >= 0) markers.splice(idx, 1);
        markers.push({
          review_id: row.id,
          text_hash: row.text_hash,
          prompt_version: row.prompt_version,
          criteria_version: row.criteria_version,
          category_slug: row.category,
          outcome,
          attempts: nextAttempts,
          batch_id: row.batch_id,
        });
      }
      return Promise.resolve({ data: counts, error: null });
    },
  };
  return { client: client as unknown as RateSupabaseClient, tables, rpcCalls };
}

function refsOf(request: BatchRequest): number[] {
  const content = request.body.messages[1].content;
  return (JSON.parse(content.slice(content.indexOf('\n') + 1)) as { ref: number }[]).map(
    r => r.ref
  );
}

function makeGatewayFetch(linesFor: (requests: BatchRequest[]) => unknown[]): typeof fetch {
  let lastLines: string[] = [];
  let seq = 0;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace('https://api.dos.me/v1', '');
    const method = init?.method ?? 'GET';
    if (path === '/files' && method === 'POST') {
      const form = init!.body as FormData;
      const text = await (form.get('file') as Blob).text();
      const requests = text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l) as BatchRequest);
      lastLines = linesFor(requests).map(line => JSON.stringify(line));
      return new Response(JSON.stringify({ id: `file_in_${++seq}` }), { status: 200 });
    }
    if (path === '/batches' && method === 'POST') {
      return new Response(JSON.stringify({ id: `batch_outage_${seq}` }), { status: 200 });
    }
    if (path.startsWith('/batches/')) {
      return new Response(
        JSON.stringify({ status: 'completed', output_file_id: `file_out_${seq}` }),
        { status: 200 }
      );
    }
    if (path.startsWith('/files/') && path.endsWith('/content')) {
      return new Response(lastLines.join('\n') + '\n', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('DOS/Rate#5470: gateway outage error classification and sanitization', () => {
  it('classifies transient gateway availability errors and preserves sanitized metadata', () => {
    const allBackendsErr = fromDosAiOutputLine({
      custom_id: 'smartphones-0',
      response: null,
      error: {
        code: 'route_unavailable',
        message: 'model route unavailable: all backends unavailable',
      },
    });
    assert.deepEqual(allBackendsErr, {
      custom_id: 'smartphones-0',
      result: {
        type: 'transient',
        errorCode: 'route_unavailable',
        reason: 'model route unavailable: all backends unavailable',
      },
    });

    const http503Body = fromDosAiOutputLine({
      custom_id: 'smartphones-1',
      response: {
        status_code: 503,
        body: { error: { message: 'model route unavailable: all backends unavailable' } },
      },
      error: null,
    });
    assert.deepEqual(http503Body, {
      custom_id: 'smartphones-1',
      result: {
        type: 'transient',
        statusCode: 503,
        reason: 'http 503: model route unavailable: all backends unavailable',
      },
    });

    const http429 = fromDosAiOutputLine({
      custom_id: 'smartphones-2',
      response: {
        status_code: 429,
        body: { error: { code: 'rate_limit_exceeded', message: 'Too many requests' } },
      },
    });
    assert.deepEqual(http429, {
      custom_id: 'smartphones-2',
      result: {
        type: 'transient',
        statusCode: 429,
        errorCode: 'rate_limit_exceeded',
        reason: 'http 429: Too many requests',
      },
    });

    for (const statusCode of [408, 500, 502, 503, 504]) {
      const parsed = fromDosAiOutputLine({
        custom_id: `s-${statusCode}`,
        response: { status_code: statusCode, body: {} },
      });
      assert.ok(
        parsed && parsed.result.type === 'transient',
        `HTTP ${statusCode} must be transient`
      );
      assert.equal(parsed.result.statusCode, statusCode);
      assert.equal(parsed.result.reason, `http ${statusCode}`);
    }

    const plainText503 = fromDosAiOutputLine({
      custom_id: 'plain-503',
      response: {
        status_code: 503,
        body: 'model route unavailable: all backends unavailable' as never,
      },
    });
    assert.ok(plainText503 && plainText503.result.type === 'transient');
    assert.equal(
      plainText503.result.reason,
      'http 503: model route unavailable: all backends unavailable'
    );

    const timeoutErr = fromDosAiOutputLine({
      custom_id: 'timeout-1',
      error: { code: 'upstream_timeout', message: 'gateway connection unavailable' },
    });
    assert.equal(timeoutErr?.result.type, 'transient');

    // Top-level string error preserves sanitized reason and classifies transient outages.
    const stringOutageErr = fromDosAiOutputLine({
      custom_id: 'str-outage',
      response: null,
      error: 'model route unavailable: all backends unavailable' as never,
    });
    assert.deepEqual(stringOutageErr, {
      custom_id: 'str-outage',
      result: {
        type: 'transient',
        reason: 'model route unavailable: all backends unavailable',
      },
    });

    // Non-transient client errors remain 'errored' with preserved metadata.
    const badReq = fromDosAiOutputLine({
      custom_id: 'bad-400',
      response: {
        status_code: 400,
        body: { error: { code: 'invalid_request_error', message: 'Invalid JSON schema' } },
      },
    });
    assert.deepEqual(badReq, {
      custom_id: 'bad-400',
      result: {
        type: 'errored',
        statusCode: 400,
        errorCode: 'invalid_request_error',
        reason: 'http 400: Invalid JSON schema',
      },
    });

    // Unbilled remains 'unbilled' with metadata.
    const unbilled = fromDosAiOutputLine({
      custom_id: 'broke-402',
      response: {
        status_code: 402,
        body: { error: { code: 'insufficient_credits', message: 'Out of credits' } },
      },
    });
    assert.ok(unbilled && unbilled.result.type === 'unbilled');
    assert.equal(unbilled.result.statusCode, 402);
    assert.equal(unbilled.result.errorCode, 'insufficient_credits');
  });

  it('redacts secrets and echoed review payloads from gateway error reasons and blocks unsafe keys', () => {
    const raw =
      'upstream failure for Bearer secret_tok_123 dos_sk_live_abc sk-1234567890abcdef0123 user@example.com {"messages":[{"role":"user","content":"Pin xai ca ngay"}]}';
    const clean = sanitizeGatewayErrorReason(raw);
    assert.equal(clean.includes('secret_tok_123'), false);
    assert.equal(clean.includes('dos_sk_live_abc'), false);
    assert.equal(clean.includes('sk-1234567890abcdef0123'), false);
    assert.equal(clean.includes('user@example.com'), false);
    assert.equal(clean.includes('Pin xai ca ngay'), false);

    // Also strip direct content/text/comment/body echoes and escaped JSON quotes.
    const contentEcho = sanitizeGatewayErrorReason(
      'bad request: {"role":"user","content":"Secret review body text"}'
    );
    assert.equal(contentEcho.includes('Secret review body text'), false);
    assert.equal(contentEcho, 'bad request: {"role":"user"');

    const escapedMessagesEcho = sanitizeGatewayErrorReason(
      'upstream error: {\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Escaped secret review\\"}]}'
    );
    assert.equal(escapedMessagesEcho.includes('Escaped secret review'), false);
    assert.equal(escapedMessagesEcho, 'upstream error');

    const commentFieldEcho = sanitizeGatewayErrorReason('validation failed: comment="Review body"');
    assert.equal(commentFieldEcho.includes('Review body'), false);
    assert.equal(commentFieldEcho, 'validation failed');

    // Unsafe prototype keys cannot pollute failureReasons counts.
    const counts: Record<string, number> = {};
    recordFailureReasonCount(counts, '__proto__');
    recordFailureReasonCount(counts, 'constructor');
    recordFailureReasonCount(counts, 'model route unavailable: all backends unavailable');
    assert.equal(Object.hasOwn(counts, '__proto__'), false);
    assert.equal(Object.hasOwn(counts, 'constructor'), false);
    assert.equal(counts.unknown_error, 2);
    assert.equal(counts['model route unavailable: all backends unavailable'], 1);
    assert.equal(
      formatFailureReasonsSummary(counts),
      'unknown_error (2); model route unavailable: all backends unavailable (1)'
    );

    // Revoked proxy and non-plain inputs fail safe without throwing.
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(isTransientGatewayError(revoked as never), false);
    assert.equal(extractBatchResultFailureReason(revoked, 'errored'), 'errored');
    assert.equal(formatFailureReasonsSummary(revoked as never), 'none');
    assert.equal(reviewAiPointsExitCode(revoked as never), 1);
    assert.equal(productPointsAiExitCode(revoked as never), 1);
    assert.equal(BATCH_FAILURE_EXIT_SHARE, 0.5);
    assert.equal(isBatchFailureThresholdExceeded(10, 4), false);
    assert.equal(isBatchFailureThresholdExceeded(10, 5), true);
    assert.equal(isBatchFailureThresholdExceeded(1, 1), true);
    assert.equal(isBatchFailureThresholdExceeded(0, 0), false);
  });
});

describe('DOS/Rate#5470: review-ai-points outage vs isolated failure behavior', () => {
  it('leaves attempts unchanged, keeps reviews due, logs reason counts, and exits non-zero on total gateway outage', async () => {
    // 65 reviews -> 4 requests (20 + 20 + 20 + 5). Pre-seed review 1 with attempts=1 to prove
    // existing failed attempts are never incremented during a transient gateway outage.
    const db = makeReviewAiFakeSupabase({
      reviewCount: 65,
      extractions: [
        {
          review_id: revId(1),
          text_hash: reviewTextHash(REVIEW_COMMENT),
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          criteria_version: 7,
          category_slug: 'smartphones',
          outcome: 'failed',
          attempts: 1,
          batch_id: null,
        },
      ],
    });

    const outageFetch = makeGatewayFetch(requests =>
      requests.map(req => ({
        custom_id: req.custom_id,
        response: null,
        error: { message: 'model route unavailable: all backends unavailable' },
      }))
    );
    const aiClient = dosAiReviewAiClient(
      'dos_sk_test_secret_key',
      undefined,
      outageFetch,
      async () => {}
    );

    const { value: result, logs } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, {
        apply: true,
        enabled: true,
        ai: aiClient,
        now: NOW,
        wait: async () => {},
      })
    );

    // Zero RPC calls to store_review_ai_points -> attempts completely untouched.
    assert.equal(db.rpcCalls.length, 0);
    assert.equal(db.tables.review_ai_extractions!.length, 1);
    assert.equal(db.tables.review_ai_extractions![0]!.review_id, revId(1));
    assert.equal(db.tables.review_ai_extractions![0]!.attempts, 1);

    // Batch is closed as 'canceled' with cost_usd 0, NOT masquerading as 'stored'.
    assert.equal(db.tables.review_ai_batches!.length, 1);
    assert.equal(db.tables.review_ai_batches![0]!.status, 'canceled');
    assert.equal(Number(db.tables.review_ai_batches![0]!.cost_usd), 0);
    assert.deepEqual(result.collected, []);

    // Visible non-success signal + exact failure reason summary.
    assert.equal(result.batchFailureExceeded, true);
    assert.equal(reviewAiPointsExitCode(result), 2);
    assert.equal(result.batchFailures.length, 1);
    assert.equal(result.batchFailures[0]!.totalRequests, 4);
    assert.equal(result.batchFailures[0]!.failedRequests, 4);
    assert.equal(result.batchFailures[0]!.transientRequests, 4);
    assert.equal(result.batchFailures[0]!.transientReviews, 65);
    assert.deepEqual(result.batchFailures[0]!.failureReasons, {
      'model route unavailable: all backends unavailable': 4,
    });

    // Structured error log names the failure reason and leaks zero review text or secrets.
    const failedLogs = logs.filter(l => l.event === 'review_ai.batch_failed');
    assert.equal(failedLogs.length, 1);
    assert.equal(failedLogs[0]!.level, 'error');
    assert.match(failedLogs[0]!.message, /model route unavailable: all backends unavailable \(4\)/);
    assert.deepEqual(failedLogs[0]!.meta?.failure_reasons, {
      'model route unavailable: all backends unavailable': 4,
    });
    assert.equal(
      logs.some(l => l.event === 'review_ai.stored'),
      false
    );
    for (const entry of logs) {
      assert.equal(entry.raw.includes(REVIEW_SECRET_MARKER), false, 'never log review text');
      assert.equal(entry.raw.includes('dos_sk_test_secret_key'), false, 'never log API key');
    }

    // All 65 reviews remain due and succeed once the gateway recovers on the next run.
    const recoveryFetch = makeGatewayFetch(requests =>
      requests.map(req => ({
        custom_id: req.custom_id,
        response: {
          status_code: 200,
          body: {
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    reviews: refsOf(req).map(ref => ({
                      ref,
                      points: [
                        {
                          kind: 'pro',
                          criterion_key: 'battery',
                          body: 'Pin dung het ngay',
                          evidence: 'Pin xai ca ngay van con',
                        },
                      ],
                    })),
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 200 },
          },
        },
      }))
    );
    const recoveredClient = dosAiReviewAiClient(
      'dos_sk_test',
      undefined,
      recoveryFetch,
      async () => {}
    );
    const { value: recovered } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, {
        apply: true,
        enabled: true,
        ai: recoveredClient,
        now: NOW,
        wait: async () => {},
      })
    );
    assert.equal(recovered.candidates, 65);
    assert.equal(recovered.stored.stored, 65);
    assert.equal(recovered.batchFailureExceeded, false);
    assert.equal(reviewAiPointsExitCode(recovered), 0);
  });

  it('treats HTTP 503 and 429 full-batch failures as transient without burning attempts', async () => {
    for (const statusCode of [503, 429]) {
      const db = makeReviewAiFakeSupabase({ reviewCount: 25 });
      const fetchImpl = makeGatewayFetch(requests =>
        requests.map(req => ({
          custom_id: req.custom_id,
          response: {
            status_code: statusCode,
            body: {
              error: {
                code: statusCode === 429 ? 'rate_limit_exceeded' : 'service_unavailable',
                message:
                  statusCode === 429
                    ? 'Rate limit exceeded'
                    : 'model route unavailable: all backends unavailable',
              },
            },
          },
        }))
      );
      const ai = dosAiReviewAiClient('dos_sk_test', undefined, fetchImpl, async () => {});
      const { value: res } = await captureLogs(() =>
        runReviewAiPointsJob(db.client, {
          apply: true,
          enabled: true,
          ai,
          now: NOW,
          wait: async () => {},
        })
      );
      assert.equal(db.rpcCalls.length, 0, `HTTP ${statusCode} must not write failed markers`);
      assert.equal(res.batchFailureExceeded, true);
      assert.equal(reviewAiPointsExitCode(res), 2);
      assert.equal(res.batchFailures[0]!.transientRequests, 2);
      assert.equal(res.batchFailures[0]!.transientReviews, 25);
    }
  });

  it('stores the rest and exits 0 when one isolated request fails among many', async () => {
    // 65 reviews -> 4 requests (1 failed out of 4 = 25% < 50% threshold).
    const db = makeReviewAiFakeSupabase({ reviewCount: 65 });
    const partialFetch = makeGatewayFetch(requests =>
      requests.map((req, idx) => {
        if (idx === 1) {
          return {
            custom_id: req.custom_id,
            response: {
              status_code: 503,
              body: { error: { message: 'model route unavailable: all backends unavailable' } },
            },
          };
        }
        return {
          custom_id: req.custom_id,
          response: {
            status_code: 200,
            body: {
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      reviews: refsOf(req).map(ref => ({
                        ref,
                        points: [
                          {
                            kind: 'pro',
                            criterion_key: 'battery',
                            body: 'Pin dung het ngay',
                            evidence: 'Pin xai ca ngay van con',
                          },
                        ],
                      })),
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 1000, completion_tokens: 200 },
            },
          },
        };
      })
    );
    const ai = dosAiReviewAiClient('dos_sk_test', undefined, partialFetch, async () => {});

    const { value: result, logs } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, {
        apply: true,
        enabled: true,
        ai,
        now: NOW,
        wait: async () => {},
      })
    );

    // 3 succeeded requests (20 + 20 + 5 = 45 reviews) stored; 1 transient request (20 reviews) left due.
    assert.equal(result.stored.stored, 45);
    assert.equal(result.stored.failed, 0);
    assert.equal(result.batchFailureExceeded, false);
    assert.equal(reviewAiPointsExitCode(result), 0);
    assert.equal(db.tables.review_ai_batches![0]!.status, 'stored');
    assert.equal(result.batchFailures.length, 1);
    assert.equal(result.batchFailures[0]!.failedRequests, 1);
    assert.equal(result.batchFailures[0]!.transientRequests, 1);
    assert.equal(result.batchFailures[0]!.transientReviews, 20);
    assert.equal(result.batchFailures[0]!.thresholdExceeded, false);

    // Partial failure is logged at warn with the sanitized reason, and stored at info.
    const partialWarn = logs.find(l => l.event === 'review_ai.partial_failure');
    assert.ok(partialWarn);
    assert.equal(partialWarn.level, 'warn');
    assert.match(
      partialWarn.message,
      /http 503: model route unavailable: all backends unavailable \(1\)/
    );
    assert.ok(logs.some(l => l.event === 'review_ai.stored' && l.level === 'info'));

    // Next dry run sees exactly the 20 deferred reviews still due.
    const { value: nextDry } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, { apply: false, enabled: true, now: NOW })
    );
    assert.equal(nextDry.candidates, 20);
  });

  it('exits non-zero when failed request share reaches the 50% threshold while still storing succeeded requests', async () => {
    // 65 reviews -> 4 requests; 2 fail (50% >= 50%), 2 succeed.
    const db = makeReviewAiFakeSupabase({ reviewCount: 65 });
    const halfOutageFetch = makeGatewayFetch(requests =>
      requests.map((req, idx) => {
        if (idx < 2) {
          return {
            custom_id: req.custom_id,
            response: null,
            error: { message: 'model route unavailable: all backends unavailable' },
          };
        }
        return {
          custom_id: req.custom_id,
          response: {
            status_code: 200,
            body: {
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      reviews: refsOf(req).map(ref => ({
                        ref,
                        points: [
                          {
                            kind: 'pro',
                            criterion_key: 'battery',
                            body: 'Pin dung het ngay',
                            evidence: 'Pin xai ca ngay van con',
                          },
                        ],
                      })),
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 1000, completion_tokens: 200 },
            },
          },
        };
      })
    );
    const ai = dosAiReviewAiClient('dos_sk_test', undefined, halfOutageFetch, async () => {});

    const { value: result, logs } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, {
        apply: true,
        enabled: true,
        ai,
        now: NOW,
        wait: async () => {},
      })
    );

    assert.equal(result.stored.stored, 25);
    assert.equal(result.stored.failed, 0);
    assert.equal(result.batchFailureExceeded, true);
    assert.equal(reviewAiPointsExitCode(result), 2);
    assert.ok(logs.some(l => l.event === 'review_ai.batch_failed' && l.level === 'error'));
  });

  it('collectBatch protects attempts when a custom client yields errored with transient metadata', () => {
    const collected = collectBatch(
      {
        id: 'batch_direct',
        model: 'dos',
        prompt_version: REVIEW_AI_PROMPT_VERSION,
        manifest: [
          {
            custom_id: 'smartphones-0',
            category: 'smartphones',
            criteria_version: 7,
            reviews: [{ ref: 1, id: revId(1), text_hash: 'h1' }],
          },
        ],
      },
      [
        {
          custom_id: 'smartphones-0',
          result: {
            type: 'errored',
            statusCode: 503,
            reason: 'model route unavailable: all backends unavailable',
          },
        } as BatchResult,
      ],
      new Map([[revId(1), REVIEW_COMMENT]])
    );
    assert.equal(collected.rows.length, 0);
    assert.equal(collected.failedReviews, 0);
    assert.equal(collected.transientReviews, 1);
    assert.equal(collected.transientRequests, 1);
    assert.equal(collected.failedRequests, 1);
    assert.deepEqual(collected.failureReasons, {
      'http 503: model route unavailable: all backends unavailable': 1,
    });
  });

  it('exits non-zero, logs error, and leaves attempts unchanged when batch ends failed with no output_file_id', async () => {
    const db = makeReviewAiFakeSupabase({
      reviewCount: 25,
      extractions: [
        {
          review_id: revId(1),
          text_hash: reviewTextHash(REVIEW_COMMENT),
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          criteria_version: 7,
          category_slug: 'smartphones',
          outcome: 'failed',
          attempts: 1,
          batch_id: null,
        },
      ],
    });
    const noOutputFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace('https://api.dos.me/v1', '');
      const method = init?.method ?? 'GET';
      if (path === '/files' && method === 'POST') {
        return new Response(JSON.stringify({ id: 'file_in_noout' }), { status: 200 });
      }
      if (path === '/batches' && method === 'POST') {
        return new Response(JSON.stringify({ id: 'batch_noout_01' }), { status: 200 });
      }
      if (path === '/batches/batch_noout_01') {
        return new Response(
          JSON.stringify({
            status: 'failed',
            output_file_id: null,
            errmsg: 'model route unavailable: all backends unavailable',
          }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const ai = dosAiReviewAiClient('dos_sk_noout_secret', undefined, noOutputFetch, async () => {});
    const { value: result, logs } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, {
        apply: true,
        enabled: true,
        ai,
        now: NOW,
        wait: async () => {},
      })
    );

    assert.equal(db.rpcCalls.length, 0);
    assert.equal(db.tables.review_ai_extractions!.length, 1);
    assert.equal(db.tables.review_ai_extractions![0]!.attempts, 1);
    assert.equal(db.tables.review_ai_batches![0]!.status, 'canceled');
    assert.equal(result.batchFailureExceeded, true);
    assert.equal(reviewAiPointsExitCode(result), 2);
    assert.equal(result.batchFailures.length, 1);
    assert.equal(result.batchFailures[0]!.totalRequests, 2);
    assert.equal(result.batchFailures[0]!.failedRequests, 2);
    assert.equal(result.batchFailures[0]!.transientRequests, 2);
    assert.equal(result.batchFailures[0]!.transientReviews, 25);
    assert.deepEqual(result.batchFailures[0]!.failureReasons, {
      'dos.ai batch batch_noout_01 ended failed with no output: model route unavailable: all backends unavailable': 2,
    });

    const failedLog = logs.find(l => l.event === 'review_ai.batch_failed');
    assert.ok(failedLog);
    assert.equal(failedLog.level, 'error');
    assert.match(failedLog.message, /model route unavailable: all backends unavailable/);
    for (const entry of logs) {
      assert.equal(entry.raw.includes('dos_sk_noout_secret'), false);
      assert.equal(entry.raw.includes(REVIEW_SECRET_MARKER), false);
    }

    // All 25 reviews remain due on next dry run.
    const { value: nextDry } = await captureLogs(() =>
      runReviewAiPointsJob(db.client, { apply: false, enabled: true, now: NOW })
    );
    assert.equal(nextDry.candidates, 25);
  });
});

describe('DOS/Rate#5470: product-points-ai gateway outage alignment', () => {
  function makeProductPointsFakeSupabase(masterIds: string[]) {
    const productPoints: Row[] = masterIds.flatMap((mId, idx) => [
      {
        id: `code-${idx}`,
        master_id: mId,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin trau dung lau',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-01T00:00:00Z',
        last_seen: '2026-12-10T00:00:00Z',
        method: 'code',
        updated_at: '2026-12-26T10:00:00Z',
      },
      {
        id: `ai-old-${idx}`,
        master_id: mId,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin cu',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-01T00:00:00Z',
        last_seen: '2026-12-05T00:00:00Z',
        method: 'ai',
        updated_at: '2026-12-20T10:00:00Z',
      },
    ]);
    const masters = masterIds.map(id => ({ id, category_id: CAT_PHONES }));
    const products = masterIds.map((mId, idx) => ({
      id: `listing-${idx}`,
      cluster_id: mId,
      origin: 'crawl',
    }));
    const reviews = masterIds.flatMap((_, idx) => [
      {
        id: `rev-${idx}-a`,
        product_id: `listing-${idx}`,
        origin: 'crawl',
        reviewer_type: 'user',
        helpfulness_weight: 1,
        created_at: '2026-12-10T00:00:00Z',
        platform_created_at: '2026-12-10T00:00:00Z',
        criteria_version: 7,
        review_flags: { include_in_rating: true, verdict: 'authentic' },
      },
      {
        id: `rev-${idx}-b`,
        product_id: `listing-${idx}`,
        origin: 'crawl',
        reviewer_type: 'user',
        helpfulness_weight: 1,
        created_at: '2026-12-11T00:00:00Z',
        platform_created_at: '2026-12-11T00:00:00Z',
        criteria_version: 7,
        review_flags: { include_in_rating: true, verdict: 'authentic' },
      },
    ]);
    const reviewPoints = masterIds.flatMap((_, idx) => [
      {
        id: `rp-${idx}-a`,
        review_id: `rev-${idx}-a`,
        kind: 'pro',
        criterion_key: 'battery',
        body: `Pin trau dung lau ${REVIEW_SECRET_MARKER}`,
        method: 'writer',
      },
      {
        id: `rp-${idx}-b`,
        review_id: `rev-${idx}-b`,
        kind: 'pro',
        criterion_key: 'battery',
        body: `Pin trau dung lau ${REVIEW_SECRET_MARKER}`,
        method: 'writer',
      },
    ]);
    const tables: Record<string, Row[]> = {
      product_points: productPoints,
      master_products: masters,
      categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
      products,
      reviews,
      review_points: reviewPoints,
    };
    const inserts: Row[][] = [];
    const deletes: string[][] = [];
    let insertSeq = 0;

    const client = {
      from: (table: string) => {
        let rows = [...(tables[table] ?? [])];
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            rows = rows.filter(r => r[col] === val);
            return builder;
          },
          in: (col: string, vals: unknown[]) => {
            rows = rows.filter(r => vals.includes(r[col]));
            return builder;
          },
          gt: (col: string, val: string) => {
            rows = rows.filter(r => String(r[col]) > val);
            return builder;
          },
          order: (key: string) => {
            rows.sort((a, b) => (String(a[key]) < String(b[key]) ? -1 : 1));
            return builder;
          },
          limit: (n: number) =>
            Promise.resolve({
              data: rows.slice(0, Math.min(n, 1000)).map(r => ({ ...r })),
              error: null,
            }),
          insert: (payload: Row[]) => {
            inserts.push(payload);
            const insertedIds = payload.map(() => ({
              id: `99999999-9999-4999-8999-${String(++insertSeq).padStart(12, '0')}`,
            }));
            return {
              select: () => Promise.resolve({ data: insertedIds, error: null }),
            };
          },
          delete: () => ({
            in: (_col: string, ids: string[]) => {
              deletes.push(ids);
              return Promise.resolve({ error: null });
            },
          }),
        };
        return builder;
      },
    };
    return { client: client as unknown as RateSupabaseClient, inserts, deletes };
  }

  it('logs failure reason counts at error/warn and signals non-zero exit on total gateway outage', async () => {
    const { client, inserts, deletes } = makeProductPointsFakeSupabase([MASTER_1, MASTER_2]);
    const outageFetch = makeGatewayFetch(requests =>
      requests.map(req => ({
        custom_id: req.custom_id,
        response: {
          status_code: 503,
          body: { error: { message: 'model route unavailable: all backends unavailable' } },
        },
      }))
    );
    const aiClient = dosAiReviewAiClient(
      'dos_sk_prod_secret',
      undefined,
      outageFetch,
      async () => {}
    );

    const { value: result, logs } = await captureLogs(() =>
      runProductPointsAiJob(client, {
        apply: true,
        now: NOW,
        aiClient,
        pollWait: async () => {},
      })
    );

    assert.equal(result.inserted, 0);
    assert.equal(inserts.length, 0);
    assert.equal(deletes.length, 0);
    assert.equal(result.batchRequests, 2);
    assert.equal(result.failedRequests, 2);
    assert.equal(result.transientRequests, 2);
    assert.equal(result.batchFailureExceeded, true);
    assert.equal(productPointsAiExitCode(result), 2);
    assert.deepEqual(result.failureReasons, {
      'http 503: model route unavailable: all backends unavailable': 2,
    });

    const batchFailedLog = logs.find(l => l.event === 'product_points_ai.batch_failed');
    assert.ok(batchFailedLog);
    assert.equal(batchFailedLog.level, 'error');
    assert.match(
      batchFailedLog.message,
      /http 503: model route unavailable: all backends unavailable \(2\)/
    );
    const doneLog = logs.find(l => l.event === 'product_points_ai.done');
    assert.ok(doneLog);
    assert.equal(doneLog.level, 'warn', 'done event must not log at info on batch outage');
    for (const entry of logs) {
      assert.equal(entry.raw.includes(REVIEW_SECRET_MARKER), false, 'never log review text');
      assert.equal(entry.raw.includes('dos_sk_prod_secret'), false, 'never log API key');
    }
  });

  it('stores remaining masters and exits 0 when one of three requests fails', async () => {
    const { client, inserts } = makeProductPointsFakeSupabase([MASTER_1, MASTER_2, MASTER_3]);
    const partialAi: ReviewAiClient = {
      async createBatch() {
        return { id: 'batch_pp_partial' };
      },
      async batchStatus() {
        return 'ended';
      },
      async *results() {
        for (const mId of [MASTER_1, MASTER_2]) {
          yield {
            custom_id: mId,
            result: {
              type: 'succeeded',
              message: {
                stop_reason: 'end_turn',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      groups: [
                        {
                          cluster_keys: ['battery:pro:rp-0-a'],
                          sentence: 'Pin dung ben ca ngay',
                        },
                      ],
                      verdict: 'Pin dung ben ca ngay',
                    }),
                  },
                ],
                usage: {},
              },
            },
          };
        }
        yield {
          custom_id: MASTER_3,
          result: {
            type: 'transient',
            statusCode: 503,
            reason: 'http 503: model route unavailable: all backends unavailable',
          },
        };
      },
      async cancelBatch() {},
    };

    const { value: result, logs } = await captureLogs(() =>
      runProductPointsAiJob(client, {
        apply: true,
        now: NOW,
        aiClient: partialAi,
        pollWait: async () => {},
      })
    );

    assert.equal(inserts.length, 2);
    assert.equal(result.inserted, 2);
    assert.equal(result.batchRequests, 3);
    assert.equal(result.failedRequests, 1);
    assert.equal(result.transientRequests, 1);
    assert.equal(result.batchFailureExceeded, false);
    assert.equal(productPointsAiExitCode(result), 0);
    assert.ok(
      logs.some(l => l.event === 'product_points_ai.partial_failure' && l.level === 'warn')
    );
    assert.ok(logs.some(l => l.event === 'product_points_ai.done' && l.level === 'info'));
  });

  it('signals non-zero exit when 50% of product-points-ai requests fail', async () => {
    const { client, inserts } = makeProductPointsFakeSupabase([MASTER_1, MASTER_2]);
    const halfFailAi: ReviewAiClient = {
      async createBatch() {
        return { id: 'batch_pp_half' };
      },
      async batchStatus() {
        return 'ended';
      },
      async *results() {
        yield {
          custom_id: MASTER_1,
          result: {
            type: 'succeeded',
            message: {
              stop_reason: 'end_turn',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    groups: [
                      {
                        cluster_keys: ['battery:pro:rp-0-a'],
                        sentence: 'Pin dung ben ca ngay',
                      },
                    ],
                    verdict: 'Pin dung ben ca ngay',
                  }),
                },
              ],
              usage: {},
            },
          },
        };
        yield {
          custom_id: MASTER_2,
          result: {
            type: 'transient',
            statusCode: 429,
            errorCode: 'rate_limit_exceeded',
            reason: 'http 429: Rate limit exceeded',
          },
        };
      },
      async cancelBatch() {},
    };

    const { value: result, logs } = await captureLogs(() =>
      runProductPointsAiJob(client, {
        apply: true,
        now: NOW,
        aiClient: halfFailAi,
        pollWait: async () => {},
      })
    );

    assert.equal(inserts.length, 1);
    assert.equal(result.inserted, 1);
    assert.equal(result.batchRequests, 2);
    assert.equal(result.failedRequests, 1);
    assert.equal(result.transientRequests, 1);
    assert.equal(result.batchFailureExceeded, true);
    assert.equal(productPointsAiExitCode(result), 2);
    assert.deepEqual(result.failureReasons, { 'http 429: Rate limit exceeded': 1 });
    assert.ok(logs.some(l => l.event === 'product_points_ai.batch_failed' && l.level === 'error'));
    assert.ok(logs.some(l => l.event === 'product_points_ai.done' && l.level === 'warn'));
  });
});
