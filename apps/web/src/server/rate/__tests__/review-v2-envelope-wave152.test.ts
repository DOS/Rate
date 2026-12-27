/**
 * Wave 152 regression tests (DOS/Rate#5425):
 * Verifies strict fail-closed PostgREST envelope validation in
 * `apps/web/src/server/rate/review-v2.ts` and `POST /api/v1/rate/reviews`:
 * - Rejects HTTP 205 Reset Content in RPC and record envelopes, and restricts
 *   count envelopes to undefined, 200, or 206.
 * - Requires plain record or Error for RPC error objects and fails closed on
 *   invalid/unparseable error.status.
 * - Detects nested error.status outages (0, 401, 403, 408, 429, 500-599, or
 *   contradictory < 400) regardless of whether top-level status is omitted or
 *   set, propagating outage: true (HTTP 503 SERVICE_UNAVAILABLE) without
 *   breaking legitimate SQLSTATE rejection or PGRST202 mapping.
 * - Guards write-only accessors via Object.getOwnPropertyDescriptor in
 *   safeReadOwnProp (even under polluted Object.prototype.get/value) and
 *   rejects own '__proto__' properties in envelopes, data, and error objects.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { SupabaseClient } from '@supabase/supabase-js';
import type { AuthenticatedRateRequest } from '../request-auth';
import {
  executePostgrestRpcEnvelope,
  submitCommunityReviewV2,
  validatePostgrestCountEnvelope,
  validatePostgrestRecordEnvelope,
  validatePostgrestRpcEnvelope,
  type ReviewV2Submission,
} from '../review-v2';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const MASTER_ID = '99999999-8888-4777-8666-542500000001';
const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-542500000001';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-542500000001';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;
const originalV2Flag = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;

const SAMPLE_SUBMISSION: ReviewV2Submission = {
  masterProductId: MASTER_ID,
  authorName: 'Wave152 Tester',
  variation: null,
  comment: null,
  ratingStar: 4.5,
  criteriaVersion: 1,
  criteriaRatings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 4,
  },
  verdict: 'Very solid option for everyday photography and battery life.',
  pros: ['Long battery life across a full day of mixed usage'],
  cons: ['Price is slightly high compared to peers'],
  criterionPoints: {},
};

const VALID_V2_POST_BODY = {
  masterProductId: MASTER_ID,
  formVersion: 2,
  authorName: 'Wave152 Tester',
  criteriaRatings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 4,
  },
  verdict: 'Very solid option for everyday photography and battery life.',
  pros: ['Long battery life across a full day of mixed usage'],
  cons: ['Price is slightly high compared to peers'],
};

const VALID_MUTATION_RECORD = {
  id: REVIEW_ID,
  master_product_id: MASTER_ID,
  author_name: 'Wave152 Tester',
  rating_star: 5,
  comment: 'Solid phone with crisp display and great battery life.',
  reviewer_type: 'user',
  criteria_ratings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 4,
  },
  verdict: VALID_V2_POST_BODY.verdict,
  flag_verdict: 'unanalyzed',
  flag_category: null,
  include_in_rating: false,
  helpfulness_weight: 0,
  created_at: '2026-12-27T00:00:00Z',
};

function writeOnlySetter(): void {
  // Intentionally write-only accessor (no getter).
}

function returnStatus200(): number {
  return 200;
}

function makeWriteOnlyPropObj<T extends Record<string, unknown>>(
  base: T,
  key: string
): T {
  const obj = { ...base };
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.set = writeOnlySetter;
  Object.defineProperty(obj, key, desc);
  return obj;
}

function makeGetterPropObj<T extends Record<string, unknown>>(
  base: T,
  key: string,
  getter: () => unknown
): T {
  const obj = { ...base };
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = getter;
  Object.defineProperty(obj, key, desc);
  return obj;
}

function makeNonEnumerableOwnProtoObj<T extends object>(target: T): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = { polluted: true };
  desc.enumerable = false;
  desc.writable = true;
  desc.configurable = true;
  Object.defineProperty(target, '__proto__', desc);
  return target;
}

function restoreProtoProp(
  key: string,
  prev: PropertyDescriptor | undefined
): void {
  if (prev) {
    const desc = Object.assign(Object.create(null), prev) as PropertyDescriptor;
    Object.defineProperty(Object.prototype, key, desc);
  } else {
    Reflect.deleteProperty(Object.prototype, key);
  }
}

function defineProtoProp(key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.configurable = true;
  desc.enumerable = false;
  Object.defineProperty(Object.prototype, key, desc);
}

function pollutedGetterStub(): string {
  return 'polluted-getter';
}

function withPollutedDescriptorPrototype<T>(fn: () => T): T {
  const savedGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
  const savedValue = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
  const savedStatus = Object.getOwnPropertyDescriptor(
    Object.prototype,
    'status'
  );
  defineProtoProp('get', pollutedGetterStub);
  defineProtoProp('value', 'polluted-value');
  defineProtoProp('status', 503);
  try {
    return fn();
  } finally {
    restoreProtoProp('get', savedGet);
    restoreProtoProp('value', savedValue);
    restoreProtoProp('status', savedStatus);
  }
}

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave152-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

let directRpcOverride:
  ((rpcName: string, args: unknown) => unknown | Promise<unknown>) | null =
  null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(urlStr);
    if (url.origin !== 'https://stub.supabase.test') {
      return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers);
    const isSingleObject =
      headers.get('accept')?.includes('application/vnd.pgrst.object+json') ??
      false;

    if (url.pathname.endsWith('/auth/v1/user')) {
      const auth = headers.get('authorization') ?? '';
      if (auth.startsWith('Bearer wave152-token-')) {
        const token = auth.slice('Bearer '.length);
        return jsonResponse(200, {
          id: userIdForToken(token),
          email: 'wave152@rate.test',
          aud: 'authenticated',
          role: 'authenticated',
          email_confirmed_at: '2025-01-01T00:00:00Z',
          created_at: '2025-01-01T00:00:00Z',
          is_anonymous: false,
        });
      }
      return jsonResponse(401, { message: 'invalid jwt' });
    }

    if (url.pathname.endsWith('/rest/v1/categories')) {
      const rows = [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }];
      return jsonResponse(200, isSingleObject ? rows[0] : rows);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const row = {
        id: MASTER_ID,
        slug: 'test-phone-5425',
        category_id: PHONES_CATEGORY_ID,
        status: 'published',
        entity_type: 'product',
        min_price: 12_000_000,
        merchant_count: 2,
      };
      return jsonResponse(200, isSingleObject ? row : [row]);
    }

    return jsonResponse(200, isSingleObject ? null : []);
  }) as typeof fetch;
}

function installSchemaStub(): void {
  SupabaseClient.prototype.schema = function patchedSchema(
    this: SupabaseClient,
    schemaName: string
  ) {
    const realClient = originalSchema.call(this, schemaName);
    const wrapper = Object.create(realClient) as typeof realClient;
    wrapper.rpc = ((rpcName: string, args: unknown) => {
      if (directRpcOverride) {
        const override = directRpcOverride;
        return Promise.resolve().then(() => override(rpcName, args));
      }
      return realClient.rpc(rpcName as never, args as never);
    }) as typeof realClient.rpc;
    return wrapper;
  } as typeof originalSchema;
}

function makePostRequest(body: unknown): NextRequest {
  return new NextRequest('https://rate.test/api/v1/rate/reviews', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${nextToken()}`,
    },
    body: JSON.stringify(body),
  });
}

describe('Wave 152: review-v2 HTTP 205, count statuses, nested error.status outages, and descriptor/proto guards (DOS/Rate#5425)', async () => {
  const reviewsRoute = await import('@/app/api/v1/rate/reviews/route');

  beforeEach(() => {
    directRpcOverride = null;
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '1';
    installFetchStub();
    installSchemaStub();
  });

  afterEach(() => {
    directRpcOverride = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
    if (originalV2Flag === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    } else {
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = originalV2Flag;
    }
  });

  it('rejects HTTP 205 Reset Content in RPC and record envelopes while allowing 200 and 201', async () => {
    const rpc205RequireId = validatePostgrestRpcEnvelope(
      { data: { id: REVIEW_ID }, error: null, status: 205 },
      { requireId: true }
    );
    assert.equal(rpc205RequireId.ok, false);
    if (!rpc205RequireId.ok) {
      assert.equal(rpc205RequireId.kind, 'malformed');
      assert.equal(rpc205RequireId.status, 205);
      assert.equal(rpc205RequireId.allowRejectionMapping, false);
      assert.equal(rpc205RequireId.allowMissingRpcMapping, false);
    }

    const rpc205NoId = validatePostgrestRpcEnvelope(
      { data: { ok: true }, error: null, status: 205 },
      { requireId: false }
    );
    assert.equal(rpc205NoId.ok, false);
    if (!rpc205NoId.ok) {
      assert.equal(rpc205NoId.kind, 'malformed');
      assert.equal(rpc205NoId.status, 205);
    }

    const exec205 = await executePostgrestRpcEnvelope(
      async () => ({ data: { id: REVIEW_ID }, error: null, status: 205 }),
      { requireId: true }
    );
    assert.equal(exec205.ok, false);
    if (!exec205.ok) {
      assert.equal(exec205.kind, 'malformed');
      assert.equal(exec205.status, 205);
    }

    assert.deepEqual(
      validatePostgrestRecordEnvelope({
        data: { entity_type: 'place' },
        error: null,
        status: 205,
      }),
      { ok: false }
    );

    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { id: REVIEW_ID }, error: null, status: 200 },
        { requireId: true }
      ).ok,
      true
    );
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: { id: REVIEW_ID }, error: null, status: 201 },
        { requireId: true }
      ).ok,
      true
    );
    assert.equal(
      validatePostgrestRecordEnvelope({
        data: { entity_type: 'place' },
        error: null,
        status: 200,
      }).ok,
      true
    );

    // POST /api/v1/rate/reviews fails closed on HTTP 205 (never 200 ok: true)
    directRpcOverride = () => ({
      data: VALID_MUTATION_RECORD,
      error: null,
      status: 205,
    });
    const res = await reviewsRoute.POST(makePostRequest(VALID_V2_POST_BODY));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'PERSIST_FAILED');
  });

  it('restricts validatePostgrestCountEnvelope strictly to undefined, 200, or 206', () => {
    // Allowed statuses: omitted, explicit undefined, 200, 206
    assert.deepEqual(
      validatePostgrestCountEnvelope({ data: null, count: 0, error: null }),
      { ok: true, count: 0 }
    );
    assert.deepEqual(
      validatePostgrestCountEnvelope({
        data: null,
        count: 3,
        error: null,
        status: undefined,
      }),
      { ok: true, count: 3 }
    );
    assert.deepEqual(
      validatePostgrestCountEnvelope({
        data: null,
        count: 7,
        error: null,
        status: 200,
      }),
      { ok: true, count: 7 }
    );
    assert.deepEqual(
      validatePostgrestCountEnvelope({
        data: null,
        count: 12,
        error: null,
        status: 206,
      }),
      { ok: true, count: 12 }
    );

    // Rejected statuses (including 201, 202, 203, 204, 205, 207, 208, 226)
    const rejectedStatuses: readonly unknown[] = [
      0,
      99,
      100,
      201,
      202,
      203,
      204,
      205,
      207,
      208,
      226,
      301,
      302,
      304,
      400,
      401,
      403,
      404,
      429,
      500,
      502,
      503,
      504,
      600,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '200',
      '206',
      null,
    ];
    for (const badStatus of rejectedStatuses) {
      assert.deepEqual(
        validatePostgrestCountEnvelope({
          data: null,
          count: 0,
          error: null,
          status: badStatus,
        }),
        { ok: false },
        `count status=${String(badStatus)} must be rejected`
      );
    }
  });

  it('requires plain record or Error for RPC errors and fails closed on invalid/unparseable error.status', async () => {
    class ArbitraryErrorClass {
      code = '54000';
      message = 'not a plain record or Error';
    }
    class CustomSubError extends Error {
      code = '54000';
      status?: number;
      constructor(msg: string, status?: number) {
        super(msg);
        if (status !== undefined) {
          this.status = status;
        }
      }
    }

    const nonPlainOrNonErrorCases: ReadonlyArray<[string, unknown]> = [
      ['Date with SQLSTATE', Object.assign(new Date(), { code: '54000' })],
      ['Map with SQLSTATE', Object.assign(new Map(), { code: '23505' })],
      ['Set with SQLSTATE', Object.assign(new Set(), { code: '42501' })],
      ['RegExp with SQLSTATE', Object.assign(/boom/, { code: 'P0002' })],
      [
        'URL with SQLSTATE',
        Object.assign(new URL('https://rate.test'), { code: '22023' }),
      ],
      ['arbitrary class instance', new ArbitraryErrorClass()],
      [
        'prototype-delegated non-plain object',
        Object.create({ code: '54000', message: 'inherited' }),
      ],
      ['array error', ['54000']],
      ['string error', '54000'],
      ['number error', 54000],
      ['boolean error', true],
    ];

    for (const [label, badErr] of nonPlainOrNonErrorCases) {
      for (const topStatus of [undefined, 400, 500] as const) {
        const res = validatePostgrestRpcEnvelope(
          {
            data: null,
            error: badErr,
            ...(topStatus !== undefined ? { status: topStatus } : {}),
          },
          { requireId: true }
        );
        assert.equal(res.ok, false, `${label} status=${String(topStatus)}`);
        if (!res.ok) {
          assert.equal(
            res.kind,
            'malformed',
            `${label} status=${String(topStatus)} must be malformed`
          );
          assert.equal(res.allowRejectionMapping, false);
          assert.equal(res.allowMissingRpcMapping, false);
        }
      }
    }

    // Invalid / unparseable nested error.status must fail closed (readable: false -> malformed)
    const invalidErrorStatuses: readonly unknown[] = [
      'bad',
      '503',
      '200',
      '',
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      200.5,
      -1,
      99,
      600,
      true,
      false,
      {},
      [],
    ];

    for (const badErrStatus of invalidErrorStatuses) {
      for (const topStatus of [undefined, 400, 500] as const) {
        const res = validatePostgrestRpcEnvelope(
          {
            data: null,
            error: {
              code: '54000',
              message: 'poisoned with bad status',
              status: badErrStatus,
            },
            ...(topStatus !== undefined ? { status: topStatus } : {}),
          },
          { requireId: true }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(
            res.kind,
            'malformed',
            `error.status=${String(badErrStatus)} topStatus=${String(topStatus)} must fail closed as malformed`
          );
          assert.equal(res.allowRejectionMapping, false);
          assert.equal(res.allowMissingRpcMapping, false);
        }
      }
    }

    // Valid Error and Error subclass instances ARE accepted for legitimate SQLSTATE mapping
    const errWithSqlstate = Object.assign(new Error('limit reached'), {
      code: '54000',
    });
    const resPlainErr = validatePostgrestRpcEnvelope({
      data: null,
      error: errWithSqlstate,
      status: 400,
    });
    assert.equal(resPlainErr.ok, false);
    if (!resPlainErr.ok) {
      assert.equal(resPlainErr.kind, 'rpc_error');
      assert.equal(resPlainErr.allowRejectionMapping, true);
      assert.equal(resPlainErr.error?.code, '54000');
      assert.equal(resPlainErr.error?.message, 'limit reached');
    }

    const subErr = new CustomSubError('sub error limit');
    const resSubErr = validatePostgrestRpcEnvelope({
      data: null,
      error: subErr,
      status: 400,
    });
    assert.equal(resSubErr.ok, false);
    if (!resSubErr.ok) {
      assert.equal(resSubErr.kind, 'rpc_error');
      assert.equal(resSubErr.allowRejectionMapping, true);
      assert.equal(resSubErr.error?.code, '54000');
    }

    // Error subclass carrying nested outage status -> kind: 'outage'
    const subErrOutage = new CustomSubError('upstream 503', 503);
    const resSubErrOutage = validatePostgrestRpcEnvelope({
      data: null,
      error: subErrOutage,
      status: 400,
    });
    assert.equal(resSubErrOutage.ok, false);
    if (!resSubErrOutage.ok) {
      assert.equal(resSubErrOutage.kind, 'outage');
      assert.equal(resSubErrOutage.allowRejectionMapping, false);
    }

    // Null-prototype plain error record is accepted
    const nullProtoErr = Object.assign(
      Object.create(null) as Record<string, unknown>,
      { code: '23505', message: 'duplicate' }
    );
    const resNullProtoErr = validatePostgrestRpcEnvelope({
      data: null,
      error: nullProtoErr,
      status: 409,
    });
    assert.equal(resNullProtoErr.ok, false);
    if (!resNullProtoErr.ok) {
      assert.equal(resNullProtoErr.kind, 'rpc_error');
      assert.equal(resNullProtoErr.allowRejectionMapping, true);
      assert.equal(resNullProtoErr.error?.code, '23505');
    }

    // Invalid error.status on POST /api/v1/rate/reviews never maps SQLSTATE 54000 -> 429
    directRpcOverride = () => ({
      data: null,
      error: { code: '54000', message: 'rate limit', status: 'invalid' },
      status: 400,
    });
    const postRes = await reviewsRoute.POST(
      makePostRequest(VALID_V2_POST_BODY)
    );
    assert.equal(postRes.status, 502);
    assert.equal(
      ((await postRes.json()) as { code: string }).code,
      'PERSIST_FAILED'
    );
  });

  it('detects nested error.status outages (0, 401, 403, 408, 429, 500-599, and < 400) whether top-level status is omitted or set', async () => {
    const nestedOutageStatuses = [
      0, 100, 102, 200, 204, 205, 301, 302, 304, 401, 403, 408, 429, 500, 501,
      502, 503, 504, 599,
    ] as const;

    const topLevelStatuses = [undefined, 200, 302, 400, 500] as const;

    for (const nestedStatus of nestedOutageStatuses) {
      for (const topStatus of topLevelStatuses) {
        const envelope = {
          data: null,
          error: {
            code: '54000',
            message: 'poisoned outage payload',
            status: nestedStatus,
          },
          ...(topStatus !== undefined ? { status: topStatus } : {}),
        };
        const res = validatePostgrestRpcEnvelope(envelope, { requireId: true });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(
            res.kind,
            'outage',
            `nested error.status=${nestedStatus} with topStatus=${String(topStatus)} must classify as outage`
          );
          assert.equal(res.status, topStatus ?? nestedStatus);
          assert.equal(res.allowRejectionMapping, false);
          assert.equal(res.allowMissingRpcMapping, false);
        }
      }
    }

    // Verify submitCommunityReviewV2 propagates outage: true and POST returns 503 SERVICE_UNAVAILABLE
    for (const nestedStatus of [
      0, 200, 401, 403, 408, 429, 500, 503,
    ] as const) {
      for (const topStatus of [undefined, 400, 500] as const) {
        const client = {
          rpc: async () => ({
            data: null,
            error: {
              code: '54000',
              message: 'nested outage',
              status: nestedStatus,
            },
            ...(topStatus !== undefined ? { status: topStatus } : {}),
          }),
        } as unknown as AuthenticatedRateRequest['rateClient'];
        const submitRes = await submitCommunityReviewV2(
          client,
          SAMPLE_SUBMISSION
        );
        assert.equal(submitRes.ok, false);
        if (!submitRes.ok) {
          assert.equal(
            submitRes.outage,
            true,
            `submitCommunityReviewV2 nested=${nestedStatus} top=${String(topStatus)} must set outage: true`
          );
          assert.equal(submitRes.missing, false);
        }

        directRpcOverride = () => ({
          data: null,
          error: {
            code: '54000',
            message: 'nested outage',
            status: nestedStatus,
          },
          ...(topStatus !== undefined ? { status: topStatus } : {}),
        });
        const httpRes = await reviewsRoute.POST(
          makePostRequest(VALID_V2_POST_BODY)
        );
        assert.equal(
          httpRes.status,
          503,
          `POST v2 nested=${nestedStatus} top=${String(topStatus)} must return 503`
        );
        assert.equal(httpRes.headers.get('cache-control'), 'private, no-store');
        const body = (await httpRes.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'SERVICE_UNAVAILABLE');
      }
    }
  });

  it('preserves legitimate SQLSTATE rejection and PGRST202 mapping when error.status is omitted or non-outage 4xx', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly topStatus?: number;
      readonly error: Record<string, unknown>;
      readonly expectedHttp: number;
      readonly expectedCode: string;
    }> = [
      {
        label: 'HTTP 400 SQLSTATE 22023 field rejection (no error.status)',
        topStatus: 400,
        error: { code: '22023', message: 'bad field', details: 'verdict' },
        expectedHttp: 400,
        expectedCode: 'INVALID_REVIEW',
      },
      {
        label:
          'HTTP 403 SQLSTATE 42501 forbidden (PostgREST authz, no error.status)',
        topStatus: 403,
        error: { code: '42501', message: 'not eligible' },
        expectedHttp: 403,
        expectedCode: 'FORBIDDEN',
      },
      {
        label:
          'HTTP 409 SQLSTATE 23505 duplicate with non-outage error.status 409',
        topStatus: 409,
        error: { code: '23505', message: 'duplicate', status: 409 },
        expectedHttp: 409,
        expectedCode: 'DUPLICATE_REVIEW',
      },
      {
        label: 'omitted top status SQLSTATE P0002 with error.status 422',
        error: { code: 'P0002', message: 'no listing', status: 422 },
        expectedHttp: 422,
        expectedCode: 'NO_LINKED_LISTING',
      },
      {
        label: 'HTTP 500 SQLSTATE 54000 rate limit (no error.status)',
        topStatus: 500,
        error: { code: '54000', message: 'daily limit' },
        expectedHttp: 429,
        expectedCode: 'RATE_LIMIT_EXCEEDED',
      },
      {
        label: 'HTTP 404 PGRST202 missing RPC with error.status 404',
        topStatus: 404,
        error: {
          code: 'PGRST202',
          message: 'Could not find the function',
          status: 404,
        },
        expectedHttp: 503,
        expectedCode: 'REVIEWS_UNAVAILABLE',
      },
      {
        label: 'HTTP 400 SQLSTATE 23505 with explicit error.status undefined',
        topStatus: 400,
        error: { code: '23505', message: 'duplicate', status: undefined },
        expectedHttp: 409,
        expectedCode: 'DUPLICATE_REVIEW',
      },
    ];

    for (const testCase of cases) {
      directRpcOverride = () => ({
        data: null,
        error: testCase.error,
        ...(testCase.topStatus !== undefined
          ? { status: testCase.topStatus }
          : {}),
      });
      const res = await reviewsRoute.POST(makePostRequest(VALID_V2_POST_BODY));
      assert.equal(res.status, testCase.expectedHttp, testCase.label);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false, testCase.label);
      assert.equal(body.code, testCase.expectedCode, testCase.label);
    }

    // Object.prototype.status = 503 must NOT falsely turn a legitimate 400 SQLSTATE error into an outage
    withPollutedDescriptorPrototype(() => {
      const res = validatePostgrestRpcEnvelope({
        data: null,
        error: { code: '23505', message: 'duplicate' },
        status: 400,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.kind, 'rpc_error');
        assert.equal(res.allowRejectionMapping, true);
      }
    });
  });

  it('guards write-only accessors in safeReadOwnProp even when Object.prototype.get/value are polluted', () => {
    const runChecks = () => {
      // Write-only accessors on top-level RPC envelope fields
      for (const prop of ['data', 'error', 'status'] as const) {
        const envelope = makeWriteOnlyPropObj(
          { data: { id: REVIEW_ID }, error: null, status: 200 },
          prop
        );
        const res = validatePostgrestRpcEnvelope(envelope, { requireId: true });
        assert.equal(res.ok, false, `write-only envelope.${prop}`);
        if (!res.ok) {
          assert.equal(res.kind, 'malformed', `write-only envelope.${prop}`);
        }
        assert.deepEqual(validatePostgrestRecordEnvelope(envelope), {
          ok: false,
        });
      }

      // Write-only accessor on data.id when requireId: true
      const writeOnlyIdData = makeWriteOnlyPropObj({}, 'id');
      const idRes = validatePostgrestRpcEnvelope(
        { data: writeOnlyIdData, error: null, status: 200 },
        { requireId: true }
      );
      assert.equal(idRes.ok, false);
      if (!idRes.ok) {
        assert.equal(idRes.kind, 'malformed');
      }

      // Write-only accessors on error.code / error.message / error.details / error.status
      for (const prop of ['code', 'message', 'details', 'status'] as const) {
        const writeOnlyErr = makeWriteOnlyPropObj(
          { code: '54000', message: 'limit', details: 'verdict' },
          prop
        );
        const errRes = validatePostgrestRpcEnvelope({
          data: null,
          error: writeOnlyErr,
          status: 400,
        });
        assert.equal(errRes.ok, false, `write-only error.${prop}`);
        if (!errRes.ok) {
          assert.equal(errRes.kind, 'malformed', `write-only error.${prop}`);
          assert.equal(errRes.allowRejectionMapping, false);
          assert.equal(errRes.allowMissingRpcMapping, false);
        }
      }

      // Write-only accessors on count envelope fields
      for (const prop of ['error', 'count', 'status', 'data'] as const) {
        const countEnv = makeWriteOnlyPropObj(
          { data: null, count: 0, error: null, status: 200 },
          prop
        );
        assert.deepEqual(
          validatePostgrestCountEnvelope(countEnv),
          { ok: false },
          `write-only count.${prop}`
        );
      }

      // Legitimate getter properties still work when Object.prototype.get/value are polluted
      const getterEnv = makeGetterPropObj(
        { data: { id: REVIEW_ID }, error: null },
        'status',
        returnStatus200
      );
      assert.equal(
        validatePostgrestRpcEnvelope(getterEnv, { requireId: true }).ok,
        true
      );
    };

    runChecks();
    withPollutedDescriptorPrototype(runChecks);
  });

  it('rejects own __proto__ properties (enumerable and non-enumerable) on envelopes, data, and error objects', () => {
    // 1. Top-level RPC / record / count envelopes with enumerable own __proto__
    const protoRpcEnv = JSON.parse(
      `{"__proto__":{"polluted":true},"data":{"id":"${REVIEW_ID}"},"error":null,"status":200}`
    ) as unknown;
    const rpcEnvRes = validatePostgrestRpcEnvelope(protoRpcEnv, {
      requireId: true,
    });
    assert.equal(rpcEnvRes.ok, false);
    if (!rpcEnvRes.ok) {
      assert.equal(rpcEnvRes.kind, 'malformed');
    }
    assert.deepEqual(validatePostgrestRecordEnvelope(protoRpcEnv), {
      ok: false,
    });

    const protoCountEnv = JSON.parse(
      '{"__proto__":{"polluted":true},"data":null,"count":0,"error":null,"status":200}'
    ) as unknown;
    assert.deepEqual(validatePostgrestCountEnvelope(protoCountEnv), {
      ok: false,
    });

    // 2. Non-enumerable own __proto__ on top-level envelope
    const nonEnumProtoEnv = makeNonEnumerableOwnProtoObj({
      data: { id: REVIEW_ID },
      error: null,
      status: 200,
    });
    assert.equal(
      validatePostgrestRpcEnvelope(nonEnumProtoEnv, { requireId: true }).ok,
      false
    );

    // 3. Own __proto__ on data payload
    const protoData = JSON.parse(
      `{"__proto__":{"admin":true},"id":"${REVIEW_ID}"}`
    ) as unknown;
    const protoDataRes = validatePostgrestRpcEnvelope(
      { data: protoData, error: null, status: 200 },
      { requireId: true }
    );
    assert.equal(protoDataRes.ok, false);
    if (!protoDataRes.ok) {
      assert.equal(protoDataRes.kind, 'malformed');
    }
    assert.deepEqual(
      validatePostgrestRecordEnvelope({
        data: protoData,
        error: null,
        status: 200,
      }),
      { ok: false }
    );

    const nonEnumProtoData = makeNonEnumerableOwnProtoObj({ id: REVIEW_ID });
    assert.equal(
      validatePostgrestRpcEnvelope(
        { data: nonEnumProtoData, error: null, status: 200 },
        { requireId: true }
      ).ok,
      false
    );

    // 4. Own __proto__ on plain error object and Error instance
    const protoPlainErr = JSON.parse(
      '{"__proto__":{"code":"54000"},"code":"23505","message":"dup"}'
    ) as unknown;
    const protoPlainErrRes = validatePostgrestRpcEnvelope({
      data: null,
      error: protoPlainErr,
      status: 400,
    });
    assert.equal(protoPlainErrRes.ok, false);
    if (!protoPlainErrRes.ok) {
      assert.equal(protoPlainErrRes.kind, 'malformed');
      assert.equal(protoPlainErrRes.allowRejectionMapping, false);
    }

    const protoErrInstance = makeNonEnumerableOwnProtoObj(
      Object.assign(new Error('rate limit'), { code: '54000' })
    );
    const protoErrInstanceRes = validatePostgrestRpcEnvelope({
      data: null,
      error: protoErrInstance,
      status: 400,
    });
    assert.equal(protoErrInstanceRes.ok, false);
    if (!protoErrInstanceRes.ok) {
      assert.equal(protoErrInstanceRes.kind, 'malformed');
      assert.equal(protoErrInstanceRes.allowRejectionMapping, false);
    }
  });
});
