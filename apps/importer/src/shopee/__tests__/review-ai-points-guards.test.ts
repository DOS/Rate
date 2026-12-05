import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { reviewTextHash, REVIEW_AI_PROMPT_VERSION } from '../review-ai-prompt.js';
import {
  aiCandidates,
  BatchGoneError,
  buildRequests,
  collectBatch,
  DOS_AI_DEFAULT_BASE_URL,
  dosAiReviewAiClient,
  EVIDENCE_STOP_MIN_LINES,
  EVIDENCE_STOP_SHARE,
  fromDosAiOutputLine,
  MAX_ATTEMPTS,
  MAX_REVIEWS_PER_RUN,
  monthSpendUsd,
  parseDosAiJsonResponse,
  parseOutput,
  parseReviewAiPointsArgs,
  qualityStop,
  runReviewAiPointsJob,
  SHARE_JUMP_MIN_REVIEWS,
  SHARE_JUMP_STOP,
  STORE_ROWS,
  storeAiRows,
  type AiBatchRow,
  type AiListingRow,
  type AiMarkerRow,
  type AiReviewRow,
  type AiStoreRow,
  type BatchRequest,
  type BatchResult,
  type CollectedBatch,
  type ReviewAiClient,
} from '../jobs/review-ai-points.js';
import type { CategoryRow, PointMasterRow } from '../jobs/product-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-11-20T00:00:00Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_PHONE = 'a0000000-0000-4000-8000-000000000001';
const reviewId = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LONG_TEXT =
  'Pin xai ca ngay van con 30%, ra nang hoi kho nhin. Camera chup dem on, shop giao nhanh.';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    if (key === 'then') {
      throw new Error('Never define Object.prototype.then across async/node:test execution');
    }
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const key of Reflect.ownKeys(arrayEntries)) {
      Object.defineProperty(
        Array.prototype,
        key,
        toSafeDescriptor((arrayEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    for (const key of Reflect.ownKeys(objectEntries)) {
      Object.defineProperty(
        Object.prototype,
        key,
        toSafeDescriptor((objectEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function makeReview(n: number, extra: Partial<AiReviewRow> = {}): AiReviewRow {
  return {
    id: reviewId(n),
    product_id: 'l1',
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    comment: LONG_TEXT,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
    ...extra,
  };
}

interface QueryOperation {
  op: 'select' | 'insert' | 'update' | 'rpc';
  table: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  payload?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'insert' | 'update' | 'rpc',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      [...this.filters, [opName, col, val]],
      this.payload
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  in(col: string, vals: unknown[]): MockClassFilterBuilder {
    return this.next('in', col, vals);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  order(col: string): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
      this.payload
    );
    next.orderCol = col;
    return next;
  }

  limit(n: number): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
        payload: this.payload,
      })
    );
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onFulfilled?:
      ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler);
  }

  insert(rows: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('insert', this.table, this.handler, [], rows);
  }

  update(patch: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('update', this.table, this.handler, [], patch);
  }
}

class MockClassSupabaseClient {
  public readonly ops: QueryOperation[] = [];

  constructor(
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, op => {
      this.ops.push(op);
      return this.handler(op);
    });
  }

  rpc(name: string, args: unknown): Promise<{ data?: unknown; error?: unknown }> {
    const op: QueryOperation = { op: 'rpc', table: name, filters: [], payload: args };
    this.ops.push(op);
    return Promise.resolve(this.handler(op));
  }
}

class MockClassReviewAiClient implements ReviewAiClient {
  public readonly calls: string[] = [];

  constructor(private readonly batchId: string) {}

  async createBatch(_requests: BatchRequest[]): Promise<{ id: string }> {
    this.calls.push('createBatch');
    return { id: this.batchId };
  }

  async batchStatus(_id: string): Promise<'in_progress' | 'canceling' | 'ended'> {
    this.calls.push('batchStatus');
    return 'ended';
  }

  async *results(_id: string): AsyncIterable<BatchResult> {
    this.calls.push('results');
    yield {
      custom_id: 'smartphones-0',
      result: {
        type: 'succeeded',
        message: {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                reviews: [
                  {
                    ref: 1,
                    points: [
                      {
                        kind: 'pro',
                        criterion_key: 'battery',
                        body: 'Pin dung het ngay',
                        evidence: 'Pin xai ca ngay van con',
                      },
                    ],
                  },
                ],
              }),
            },
          ],
          usage: { input_tokens: 1000, output_tokens: 200 },
        },
      },
    };
  }

  async cancelBatch(_id: string): Promise<void> {
    this.calls.push('cancelBatch');
  }
}

class MockClassResponse {
  private readonly _status: number;
  private readonly _ok: boolean | undefined;
  private readonly _rawText: string;
  private readonly _cancelSpy: () => void;

  constructor(status: number, rawText: string, ok?: boolean, cancelSpy: () => void = () => {}) {
    this._status = status;
    this._rawText = rawText;
    this._ok = ok;
    this._cancelSpy = cancelSpy;
  }

  get status(): number {
    return this._status;
  }

  get ok(): boolean {
    return this._ok ?? (this._status >= 200 && this._status < 300);
  }

  get body(): { cancel: () => Promise<void> } {
    return {
      cancel: async () => {
        this._cancelSpy();
      },
    };
  }

  async text(): Promise<string> {
    return this._rawText;
  }
}

test('preserves all exported constants and BatchGoneError on review-ai-points', () => {
  assert.equal(MAX_REVIEWS_PER_RUN, 2000);
  assert.equal(MAX_ATTEMPTS, 3);
  assert.equal(STORE_ROWS, 200);
  assert.equal(EVIDENCE_STOP_SHARE, 0.1);
  assert.equal(EVIDENCE_STOP_MIN_LINES, 20);
  assert.equal(SHARE_JUMP_STOP, 0.3);
  assert.equal(SHARE_JUMP_MIN_REVIEWS, 50);
  assert.equal(DOS_AI_DEFAULT_BASE_URL, 'https://api.dos.me/v1');
  const goneErr = new BatchGoneError('batch gone', 'expired');
  assert.equal(goneErr.name, 'BatchGoneError');
  assert.equal(goneErr.status, 'expired');
});

test('fromDosAiOutputLine rejects non-plain objects, blocks prototype pollution, and survives throwing getters', async () => {
  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf boom');
      },
    }
  );

  for (const badLine of [
    null,
    undefined,
    'line',
    42,
    [],
    new Date(),
    new Map(),
    Object.create({ custom_id: 'inherited-id', response: { status_code: 200, body: {} } }),
    protoThrowProxy,
    { custom_id: '__proto__', response: { status_code: 200, body: {} } },
    { custom_id: 'bad\u0000id', response: { status_code: 200, body: {} } },
  ]) {
    assert.equal(fromDosAiOutputLine(badLine as never), null);
  }

  await withPollutedPrototypes(
    {
      custom_id: 'polluted-id',
      error: { code: 'insufficient_credits' },
      response: { status_code: 402, body: {} },
      status_code: 200,
      body: { choices: [{ finish_reason: 'stop', message: { content: '{"reviews":[]}' } }] },
      choices: [{ finish_reason: 'stop', message: { content: 'polluted' } }],
      finish_reason: 'stop',
      message: { content: 'polluted' },
      content: 'polluted-content',
      usage: { prompt_tokens: 9999, completion_tokens: 9999 },
      prompt_tokens: 9999,
      completion_tokens: 9999,
      prompt_tokens_details: { cached_tokens: 9999, cache_write_tokens: 9999 },
      cached_tokens: 9999,
      cache_write_tokens: 9999,
    },
    {
      0: { finish_reason: 'stop', message: { content: 'array-proto-polluted' } },
    },
    () => {
      assert.equal(fromDosAiOutputLine({} as never), null);
      assert.deepEqual(fromDosAiOutputLine({ custom_id: 'c1' }), {
        custom_id: 'c1',
        result: { type: 'errored' },
      });

      const throwingErrLine: Record<string, unknown> = {
        custom_id: 'c2',
        response: { status_code: 200, body: {} },
      };
      withThrowingGetter(throwingErrLine, 'error');
      assert.deepEqual(fromDosAiOutputLine(throwingErrLine as never), {
        custom_id: 'c2',
        result: { type: 'errored' },
      });

      const sparseChoices = new Array<unknown>(2);
      Object.defineProperty(sparseChoices, 0, {
        configurable: true,
        get() {
          throw new Error('choices[0] exploded');
        },
      });
      const nullProtoOk = nullProto({
        custom_id: 'c3',
        response: nullProto({
          status_code: 200,
          body: nullProto({
            choices: sparseChoices,
          }),
        }),
      });
      assert.deepEqual(fromDosAiOutputLine(nullProtoOk as never), {
        custom_id: 'c3',
        result: {
          type: 'succeeded',
          message: {
            stop_reason: null,
            content: [{ type: 'text', text: '' }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        },
      });
    }
  );
});

test('parseDosAiJsonResponse and dosAiReviewAiClient inspect Fetch Response prototypes, sanitize URLs, and protect toJSON payloads', async () => {
  assert.throws(
    () => parseDosAiJsonResponse(null as unknown as string, 'GET\r\n', '/batches\u0000/1'),
    /dos\.ai GET \/batches \/1: invalid JSON response \(empty body\)/
  );

  for (const badKey of ['', '   ', 'dos_sk_123\nX-Inject: 1', 'dos_sk_\uD800']) {
    assert.throws(() => dosAiReviewAiClient(badKey, DOS_AI_DEFAULT_BASE_URL), /DOS_AI_API_KEY/);
  }
  for (const badUrl of [
    '',
    'http://api.dos.me/v1',
    'https://user:pass@api.dos.me/v1',
    'https://api.dos.me/v1?x=1',
    'https://api.dos.me/v1#frag',
    'https://0.0.0.0/v1',
    'https://api.dos.me/v1\uD800',
    'not-a-url',
  ]) {
    assert.throws(
      () => dosAiReviewAiClient('dos_sk_test', badUrl),
      /DOS_AI_BASE_URL must be an https URL\./
    );
  }
  assert.throws(
    () => dosAiReviewAiClient('dos_sk_test', DOS_AI_DEFAULT_BASE_URL, 'nope' as never),
    /fetch implementation must be a function/
  );

  // Class-based Response works via prototype chain inspection.
  let canceledOnError = 0;
  const classClient = dosAiReviewAiClient(
    'dos_sk_test',
    'https://api.dos.me/v1///',
    (async () =>
      new MockClassResponse(
        200,
        JSON.stringify({ status: 'completed' })
      ) as unknown as Response) as typeof fetch,
    async () => {}
  );
  assert.equal(await classClient.batchStatus('batch_proto_ok'), 'ended');

  // Explicit ok=false on 200 triggers body cancel and throws without reading Object.prototype.ok.
  const notOkClient = dosAiReviewAiClient(
    'dos_sk_test',
    DOS_AI_DEFAULT_BASE_URL,
    (async () =>
      new MockClassResponse(200, '{}', false, () => {
        canceledOnError += 1;
      }) as unknown as Response) as typeof fetch,
    async () => {}
  );
  await assert.rejects(notOkClient.batchStatus('batch_not_ok'), /response marked ok=false/);
  assert.equal(canceledOnError, 3);

  // Throwing status getter releases response body and fails closed.
  let canceledOnThrow = 0;
  const throwingStatusRes: Record<string, unknown> = {
    body: {
      cancel() {
        canceledOnThrow += 1;
        return Promise.reject(new Error('swallowed cancel rejection'));
      },
    },
    text: async () => '{}',
  };
  withThrowingGetter(throwingStatusRes, 'status');
  const throwingStatusClient = dosAiReviewAiClient(
    'dos_sk_test',
    DOS_AI_DEFAULT_BASE_URL,
    (async () => throwingStatusRes as unknown as Response) as typeof fetch,
    async () => {}
  );
  await assert.rejects(
    throwingStatusClient.batchStatus('batch_throw_status'),
    /response status could not be read\./
  );
  assert.equal(canceledOnThrow, 3);

  // Hostile non-Error rejection with throwing message getter is normalized safely.
  const hostileErr = withThrowingGetter({} as Record<string, unknown>, 'message');
  const hostileFetchClient = dosAiReviewAiClient(
    'dos_sk_test',
    DOS_AI_DEFAULT_BASE_URL,
    (async () => {
      throw hostileErr;
    }) as typeof fetch,
    async () => {}
  );
  await assert.rejects(
    hostileFetchClient.batchStatus('batch_hostile_err'),
    /dos\.ai GET \/batches\/batch_hostile_err request failed\./
  );

  // Polluted Object.prototype and Array.prototype cannot hijack toJSON payloads or Response fields.
  await withPollutedPrototypes(
    {
      toJSON: () => ({ hijacked: true }),
      status: 200,
      ok: false,
      id: 'proto-id',
      output_file_id: 'proto-file',
      errmsg: 'proto-err',
      method: 'DELETE',
      headers: { 'X-Evil': '1' },
      text: async () => 'polluted-text',
    },
    {
      toJSON: () => ['hijacked-array'],
    },
    async () => {
      let seenJsonl = '';
      let seenBatchBody = '';
      const built = buildRequests(
        [
          {
            id: reviewId(1),
            text: LONG_TEXT,
            textHash: reviewTextHash(LONG_TEXT),
            category: 'smartphones',
          },
        ],
        'dos'
      );

      const safeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/files')) {
          const form = init?.body as FormData;
          seenJsonl = await (form.get('file') as Blob).text();
          return new MockClassResponse(200, '{"id":"file_safe"}') as unknown as Response;
        }
        if (u.pathname.endsWith('/batches')) {
          seenBatchBody = String(init?.body ?? '');
          return new MockClassResponse(200, '{"id":"batch_safe"}') as unknown as Response;
        }
        return new MockClassResponse(404, 'missing') as unknown as Response;
      }) as typeof fetch;

      const safeClient = dosAiReviewAiClient(
        'dos_sk_test',
        DOS_AI_DEFAULT_BASE_URL,
        safeFetch,
        async () => {}
      );
      const created = await safeClient.createBatch(built.requests);
      assert.deepEqual(created, { id: 'batch_safe' });

      const parsedLine = JSON.parse(seenJsonl.trim()) as BatchRequest;
      assert.equal(parsedLine.custom_id, 'smartphones-0');
      assert.equal(parsedLine.body.messages[0].role, 'system');
      assert.deepEqual(JSON.parse(seenBatchBody), {
        input_file_id: 'file_safe',
        endpoint: '/v1/chat/completions',
        completion_window: '24h',
      });

      // Response missing own/proto `status` cannot fall back to Object.prototype.status.
      const missingStatusClient = dosAiReviewAiClient(
        'dos_sk_test',
        DOS_AI_DEFAULT_BASE_URL,
        (async () =>
          ({ text: async () => '{"status":"completed"}' }) as unknown as Response) as typeof fetch,
        async () => {}
      );
      await assert.rejects(
        missingStatusClient.batchStatus('batch_no_status'),
        /response status could not be read\./
      );
    }
  );
});

test('aiCandidates, buildRequests, collectBatch, monthSpendUsd handle > 50_000 catalog items without truncation and fail closed at 2_000_001', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: AiListingRow[] = [{ id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl' }];

  const sparseReviews = new Array<AiReviewRow>(50_005);
  sparseReviews[50_002] = makeReview(2);
  sparseReviews[50_004] = makeReview(4);

  const sparseMarkers = new Array<AiMarkerRow>(50_005);
  sparseMarkers[50_003] = {
    review_id: reviewId(2),
    text_hash: reviewTextHash(LONG_TEXT),
    prompt_version: REVIEW_AI_PROMPT_VERSION,
    criteria_version: 7,
    category_slug: 'smartphones',
    outcome: 'stored',
    attempts: 1,
    batch_id: null,
  };

  const candidates = aiCandidates({
    reviews: sparseReviews,
    writerReviewIds: new Set(),
    markers: sparseMarkers,
    listings,
    masters,
    categories,
    pending: new Set(),
  });
  assert.deepEqual(
    candidates.map(c => c.id),
    [reviewId(4)]
  );

  // buildRequests > 50_000 sparse candidates without truncation.
  const sparseCandidates = new Array<ReturnType<typeof aiCandidates>[number]>(50_005);
  sparseCandidates[50_004] = candidates[0]!;
  const built = buildRequests(sparseCandidates, 'dos');
  assert.equal(built.requests.length, 1);
  assert.equal(built.manifest[0]!.reviews[0]!.id, reviewId(4));

  // collectBatch > 50_000 sparse manifest and results without truncation.
  const sparseManifest = new Array<AiBatchRow['manifest'][number]>(50_005);
  sparseManifest[50_003] = built.manifest[0]!;
  const sparseResults = new Array<BatchResult>(50_005);
  sparseResults[50_004] = {
    custom_id: 'smartphones-0',
    result: {
      type: 'succeeded',
      message: {
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              reviews: [
                {
                  ref: 1,
                  points: [
                    {
                      kind: 'pro',
                      criterion_key: 'battery',
                      body: 'Pin dung het ngay',
                      evidence: 'Pin xai ca ngay van con',
                    },
                  ],
                },
              ],
            }),
          },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
  };
  const collected = collectBatch(
    {
      id: 'batch_large_01',
      model: 'dos',
      prompt_version: REVIEW_AI_PROMPT_VERSION,
      manifest: sparseManifest,
    },
    sparseResults,
    new Map([[reviewId(4), LONG_TEXT]])
  );
  assert.equal(collected.rows.length, 1);
  assert.equal(collected.rows[0]!.failed, false);
  assert.equal(collected.rows[0]!.points.length, 1);

  // monthSpendUsd > 50_000 sparse batches without truncation.
  const sparseBatches = new Array<AiBatchRow>(50_005);
  sparseBatches[50_004] = {
    id: 'b_tail',
    model: 'dos',
    prompt_version: REVIEW_AI_PROMPT_VERSION,
    status: 'stored',
    manifest: [],
    reserved_usd: 1,
    cost_usd: 2.5,
    submitted_at: '2026-11-10T00:00:00Z',
    stored_at: '2026-11-10T01:00:00Z',
  };
  assert.equal(monthSpendUsd(sparseBatches, 'dos', NOW), 2.5);

  // Oversized (> 2_000_000) catalog arrays fail closed everywhere.
  const oversized = new Array<never>(2_000_001);
  for (const field of ['reviews', 'markers', 'listings', 'masters', 'categories'] as const) {
    assert.throws(
      () =>
        aiCandidates({
          reviews: field === 'reviews' ? oversized : [],
          writerReviewIds: new Set(),
          markers: field === 'markers' ? oversized : [],
          listings: field === 'listings' ? oversized : [],
          masters: field === 'masters' ? oversized : [],
          categories: field === 'categories' ? oversized : [],
          pending: new Set(),
        }),
      /Catalog array exceeds maximum length 2000000/
    );
  }
  assert.throws(
    () => buildRequests(oversized, 'dos'),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      collectBatch(
        {
          id: 'b_over',
          model: 'dos',
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          manifest: oversized,
        },
        [],
        new Map()
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      collectBatch(
        {
          id: 'b_over_res',
          model: 'dos',
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          manifest: [],
        },
        oversized,
        new Map()
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => monthSpendUsd(oversized, 'dos', NOW),
    /Catalog array exceeds maximum length 2000000/
  );
  await assert.rejects(
    () => storeAiRows({} as RateSupabaseClient, oversized),
    /Catalog array exceeds maximum length 2000000/
  );
});

test('aiCandidates, parseOutput, collectBatch, qualityStop, monthSpendUsd block prototype pollution and throwing getters', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: AiListingRow[] = [{ id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl' }];

  await withPollutedPrototypes(
    {
      origin: 'crawl',
      reviewer_type: 'user',
      product_id: 'l1',
      comment: LONG_TEXT,
      review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
      include_in_rating: true,
      verdict: 'authentic',
      cluster_id: MASTER_PHONE,
      category_id: CAT_PHONES,
      slug: 'smartphones',
      content: [{ type: 'text', text: '{"reviews":[]}' }],
      type: 'text',
      text: '{"reviews":[]}',
      reviews: [{ ref: 1, points: [] }],
      ref: 1,
      points: [
        {
          kind: 'pro',
          criterion_key: 'battery',
          body: 'Polluted prototype point',
          evidence: 'Pin xai ca ngay',
        },
      ],
      kind: 'pro',
      criterion_key: 'battery',
      body: 'Polluted prototype body',
      evidence: 'Pin xai ca ngay',
      lines: 100,
      rejects: { evidence: 99 },
      reviewsAnswered: 100,
      reviewsWithLines: 99,
      model: 'dos',
      submitted_at: '2026-11-10T00:00:00Z',
      cost_usd: 99,
      reserved_usd: 99,
    },
    {
      0: {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Array proto polluted point',
        evidence: 'Pin xai ca ngay',
      },
    },
    () => {
      const throwingReview = withThrowingGetter({ ...makeReview(1) }, 'comment');
      const nonPlainReview = Object.assign(new Date(), makeReview(2));
      const sparseFlags = new Array<unknown>(3);
      Object.defineProperty(sparseFlags, 0, {
        configurable: true,
        get() {
          throw new Error('flag[0] boom');
        },
      });
      sparseFlags[1] = new Date();
      sparseFlags[2] = { include_in_rating: true, verdict: 'authentic', flag_category: null };
      const validNullProtoReview = nullProto({
        ...makeReview(3, { review_flags: sparseFlags as unknown as AiReviewRow['review_flags'] }),
      });

      const candidates = aiCandidates({
        reviews: [
          {} as AiReviewRow,
          nonPlainReview as unknown as AiReviewRow,
          throwingReview as AiReviewRow,
          validNullProtoReview,
        ],
        writerReviewIds: new Set(),
        markers: [{} as AiMarkerRow],
        listings: [new Date() as unknown as AiListingRow, nullProto(listings[0]!)],
        masters: [new Date() as unknown as PointMasterRow, nullProto(masters[0]!)],
        categories: [new Date() as unknown as CategoryRow, nullProto(categories[0]!)],
        pending: new Set(),
      });
      assert.deepEqual(
        candidates.map(c => c.id),
        [reviewId(3)]
      );

      // parseOutput ignores sparse holes, throwing getters, and Array.prototype[0].
      const sparseContent = new Array<unknown>(3);
      Object.defineProperty(sparseContent, 1, {
        configurable: true,
        get() {
          throw new Error('content[1] boom');
        },
      });
      sparseContent[2] = nullProto({ type: 'text', text: '{"reviews":[{"ref":1,"points":[]}]}' });
      assert.deepEqual(parseOutput(nullProto({ content: sparseContent })), {
        reviews: [{ ref: 1, points: [] }],
      });

      // collectBatch protects checkReviewPoints from null/empty points and prototype pollution.
      const collected = collectBatch(
        {
          id: 'b_guard_1',
          model: 'dos',
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          manifest: [
            {
              custom_id: 'smartphones-0',
              category: 'smartphones',
              criteria_version: 7,
              reviews: [{ ref: 1, id: reviewId(3), text_hash: reviewTextHash(LONG_TEXT) }],
            },
          ],
        },
        [
          {
            custom_id: 'smartphones-0',
            result: {
              type: 'succeeded',
              message: {
                stop_reason: 'end_turn',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ reviews: [{ ref: 1, points: [null, {}] }] }),
                  },
                ],
                usage: {},
              },
            },
          },
        ],
        new Map([[reviewId(3), LONG_TEXT]])
      );
      assert.equal(collected.rows[0]!.failed, false);
      assert.equal(collected.rows[0]!.points.length, 0);
      assert.equal(collected.rejects.shape, 2);

      // Direct sparse/throwing points array in collectBatch via custom message object.
      const customMsgResult: BatchResult = {
        custom_id: 'smartphones-0',
        result: {
          type: 'succeeded',
          message: {
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  reviews: [
                    {
                      ref: 1,
                      points: [
                        {
                          kind: 'pro',
                          criterion_key: 'battery',
                          body: 'Pin dung tot ca ngay',
                          evidence: 'Pin xai ca ngay',
                        },
                      ],
                    },
                  ],
                }),
              },
            ],
            usage: {},
          },
        },
      };
      const goodCollected = collectBatch(
        {
          id: 'b_guard_2',
          model: 'dos',
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          manifest: [
            {
              custom_id: 'smartphones-0',
              category: 'smartphones',
              criteria_version: 7,
              reviews: [{ ref: 1, id: reviewId(3), text_hash: reviewTextHash(LONG_TEXT) }],
            },
          ],
        },
        [customMsgResult],
        new Map([[reviewId(3), LONG_TEXT]])
      );
      assert.equal(goodCollected.rows[0]!.points.length, 1);
      assert.equal(goodCollected.rows[0]!.points[0]!.body, 'Pin dung tot ca ngay');

      // qualityStop rejects non-plain inputs without reading Object.prototype.lines/rejects.
      assert.equal(qualityStop({} as CollectedBatch, null), null);
      assert.equal(
        qualityStop(new Date() as unknown as CollectedBatch, { share: 0, reviews: 100 }),
        null
      );

      // monthSpendUsd fails closed on throwing getters or invalid dates.
      const throwingBatch = withThrowingGetter(
        {
          id: 'b_throw',
          model: 'dos',
          prompt_version: REVIEW_AI_PROMPT_VERSION,
          status: 'stored',
          manifest: [],
          reserved_usd: 1,
          cost_usd: 1,
          submitted_at: '2026-11-10T00:00:00Z',
          stored_at: '2026-11-10T01:00:00Z',
        },
        'cost_usd'
      );
      assert.equal(monthSpendUsd([throwingBatch], 'dos', NOW), Number.POSITIVE_INFINITY);
      assert.equal(monthSpendUsd([], 'dos', new Date('invalid')), Number.POSITIVE_INFINITY);
    }
  );
});

test('runReviewAiPointsJob and storeAiRows support class-based SupabaseClient, class-based ReviewAiClient, and real createClient while blocking prototype pollution', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: AiListingRow[] = [{ id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl' }];
  const reviews: AiReviewRow[] = [makeReview(1)];

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      insert: () => {
        throw new Error('polluted Object.prototype.insert called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      in: () => {
        throw new Error('polluted Object.prototype.in called');
      },
      gt: () => {
        throw new Error('polluted Object.prototype.gt called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      limit: () => {
        throw new Error('polluted Object.prototype.limit called');
      },
      createBatch: () => {
        throw new Error('polluted Object.prototype.createBatch called');
      },
      batchStatus: () => {
        throw new Error('polluted Object.prototype.batchStatus called');
      },
      results: () => {
        throw new Error('polluted Object.prototype.results called');
      },
      cancelBatch: () => {
        throw new Error('polluted Object.prototype.cancelBatch called');
      },
      error: { code: '99999', message: 'polluted Object.prototype.error' },
      code: '99999',
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row' }],
      apply: true,
      enabled: true,
      purge: 'all',
      stored: 99,
    },
    {
      0: { id: 'polluted-array-row' },
    },
    async () => {
      const sparseListings = new Array<Record<string, unknown>>(3);
      sparseListings[0] = new Date() as unknown as Record<string, unknown>;
      sparseListings[2] = listings[0] as unknown as Record<string, unknown>;

      const tables: Record<string, Array<Record<string, unknown>>> = {
        reviews: reviews as unknown as Array<Record<string, unknown>>,
        review_points: [],
        review_ai_extractions: [],
        review_ai_batches: [],
        products: sparseListings,
        master_products: masters as unknown as Array<Record<string, unknown>>,
        categories: categories as unknown as Array<Record<string, unknown>>,
      };

      const handleClassOp = (op: QueryOperation): { data?: unknown; error?: unknown } => {
        if (op.op === 'rpc') {
          if (op.table === 'store_review_ai_points') {
            const rows = ((op.payload as { p_rows?: AiStoreRow[] })?.p_rows ?? []) as AiStoreRow[];
            return { data: { stored: rows.length } };
          }
          return { data: { lines: 0, markers: 0 } };
        }
        if (op.op === 'insert') {
          tables[op.table]!.push(JSON.parse(JSON.stringify(op.payload)) as Record<string, unknown>);
          return { data: null };
        }
        if (op.op === 'update') {
          const idFilter = op.filters.find(([kind, col]) => kind === 'eq' && col === 'id');
          for (const row of tables[op.table] ?? []) {
            if (idFilter && row.id === idFilter[2]) {
              Object.assign(row, op.payload);
            }
          }
          return { data: null };
        }
        const rawTable = tables[op.table] ?? [];
        const rows: Array<Record<string, unknown>> = [];
        for (let i = 0; i < rawTable.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(rawTable, i)) continue;
          const row = rawTable[i]!;
          let keep = true;
          for (const [kind, col, val] of op.filters) {
            if (kind === 'eq') {
              if (row[col] !== val) keep = false;
            } else if (kind === 'in') {
              const allowed = new Set(val as unknown[]);
              if (!allowed.has(row[col])) keep = false;
            } else if (kind === 'gt') {
              if (String(row[col] ?? '') <= String(val)) keep = false;
            }
          }
          if (keep) rows.push(row);
        }
        if (op.orderCol) {
          const orderCol = op.orderCol;
          rows.sort((a, b) => (String(a[orderCol] ?? '') < String(b[orderCol] ?? '') ? -1 : 1));
        }
        return {
          data: op.limitN !== undefined ? rows.slice(0, op.limitN) : rows,
          error: null,
        };
      };

      const classClient = new MockClassSupabaseClient(handleClassOp);
      const classAi = new MockClassReviewAiClient('batch_class_01');
      const res = await runReviewAiPointsJob(classClient as unknown as RateSupabaseClient, {
        apply: true,
        enabled: true,
        ai: classAi,
        now: NOW,
        wait: async () => {},
      });
      assert.equal(res.sent, 1);
      assert.deepEqual(res.collected, ['batch_class_01']);
      assert.equal(res.stored.stored, 1);
      assert.deepEqual(classAi.calls, ['createBatch', 'batchStatus', 'results']);
      assert.ok(classClient.ops.some(o => o.op === 'insert' && o.table === 'review_ai_batches'));
      assert.ok(classClient.ops.some(o => o.op === 'update' && o.table === 'review_ai_batches'));
      assert.ok(classClient.ops.some(o => o.op === 'rpc' && o.table === 'store_review_ai_points'));

      // Empty options `{}` ignores polluted Object.prototype.apply/enabled/purge.
      const dryClient = new MockClassSupabaseClient(op => {
        if (op.op === 'insert' || op.op === 'update' || op.op === 'rpc') {
          throw new Error('mutation called on dry disabled run');
        }
        return { data: [], error: null };
      });
      const dryRes = await runReviewAiPointsJob(dryClient as unknown as RateSupabaseClient, {});
      assert.equal(dryRes.apply, false);
      assert.equal(dryRes.enabled, false);
      assert.equal(dryRes.purged, null);

      // Plain `{}` client without own/class `from` or `rpc` fails closed.
      await assert.rejects(
        () => runReviewAiPointsJob({} as RateSupabaseClient, { enabled: true }),
        /method "from" is not available/
      );
      await assert.rejects(
        () => storeAiRows({} as RateSupabaseClient, [{ id: reviewId(1) } as AiStoreRow]),
        /method "rpc" is not available/
      );

      // storeAiRows retries 40P01 and fails closed on throwing getters / missing message.
      let rpcAttempts = 0;
      const retryClient = new MockClassSupabaseClient(() => {
        rpcAttempts += 1;
        if (rpcAttempts === 1) {
          return { data: null, error: { code: '40P01', message: 'deadlock' } };
        }
        return { data: { stored: 1 } };
      });
      const retriedCounts = await storeAiRows(
        retryClient as unknown as RateSupabaseClient,
        [{ id: reviewId(1) } as AiStoreRow],
        async () => {}
      );
      assert.equal(rpcAttempts, 2);
      assert.equal(retriedCounts.stored, 1);

      const emptyErrClient = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        () =>
          storeAiRows(emptyErrClient as unknown as RateSupabaseClient, [
            { id: reviewId(1) } as AiStoreRow,
          ]),
        /store_review_ai_points \(no code\): unknown error/
      );

      const throwingErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: withThrowingGetter(
          withThrowingGetter({} as Record<string, unknown>, 'code'),
          'message'
        ),
      }));
      await assert.rejects(
        () =>
          storeAiRows(throwingErrClient as unknown as RateSupabaseClient, [
            { id: reviewId(1) } as AiStoreRow,
          ]),
        /store_review_ai_points \(no code\): unknown error/
      );

      // Real @supabase/supabase-js createClient with custom fetch.
      const realTables: Record<string, Array<Record<string, unknown>>> = {
        reviews: reviews as unknown as Array<Record<string, unknown>>,
        review_points: [],
        review_ai_extractions: [],
        review_ai_batches: [],
        products: [listings[0] as unknown as Record<string, unknown>],
        master_products: masters as unknown as Array<Record<string, unknown>>,
        categories: categories as unknown as Array<Record<string, unknown>>,
      };
      const seenRequests: Array<{ method: string; path: string }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            seenRequests.push({ method, path: parsedUrl.pathname });

            if (parsedUrl.pathname.endsWith('/rpc/store_review_ai_points')) {
              return new Response('{"stored":1}', {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (method === 'POST') {
              const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
              realTables.review_ai_batches!.push(rawBody as Record<string, unknown>);
              return new Response(null, { status: 201 });
            }
            if (method === 'PATCH') {
              const patch = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
              for (const b of realTables.review_ai_batches!) {
                Object.assign(b, patch);
              }
              return new Response(null, { status: 204 });
            }
            const idParams = [
              ...parsedUrl.searchParams.getAll('id'),
              ...parsedUrl.searchParams.getAll('review_id'),
            ];
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response('[]', {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify(realTables[pathTail] ?? []), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const realAi = new MockClassReviewAiClient('batch_real_01');
      const realRes = await runReviewAiPointsJob(realClient as unknown as RateSupabaseClient, {
        apply: true,
        enabled: true,
        ai: realAi,
        now: NOW,
        wait: async () => {},
      });
      assert.equal(realRes.sent, 1);
      assert.deepEqual(realRes.collected, ['batch_real_01']);
      assert.equal(realRes.stored.stored, 1);
      assert.ok(
        seenRequests.some(r => r.method === 'POST' && r.path.endsWith('/review_ai_batches'))
      );
      assert.ok(
        seenRequests.some(r => r.method === 'PATCH' && r.path.endsWith('/review_ai_batches'))
      );
      assert.ok(
        seenRequests.some(
          r => r.method === 'POST' && r.path.endsWith('/rpc/store_review_ai_points')
        )
      );
    }
  );

  // Supabase insert/update/rpc payloads remain toJSON-safe under Object.prototype.toJSON and Array.prototype.toJSON pollution.
  await withPollutedPrototypes(
    { toJSON: () => ({ hijacked: true }) },
    { toJSON: () => ['hijacked-array'] },
    async () => {
      const capturedPayloads: string[] = [];
      const toJsonClient = new MockClassSupabaseClient(op => {
        if (op.op === 'insert' || op.op === 'update' || op.op === 'rpc') {
          capturedPayloads.push(JSON.stringify(op.payload));
        }
        if (op.op === 'rpc') return { data: { stored: 1 } };
        if (op.op === 'insert' || op.op === 'update') return { data: null };
        if (op.table === 'reviews' && !op.filters.some(([k]) => k === 'gt')) {
          return { data: reviews, error: null };
        }
        if (op.table === 'products' && !op.filters.some(([k]) => k === 'gt')) {
          return { data: listings, error: null };
        }
        if (op.table === 'master_products' && !op.filters.some(([k]) => k === 'gt')) {
          return { data: masters, error: null };
        }
        if (op.table === 'categories' && !op.filters.some(([k]) => k === 'gt')) {
          return { data: categories, error: null };
        }
        return { data: [], error: null };
      });
      const toJsonAi = new MockClassReviewAiClient('batch_tojson_01');
      const toJsonRes = await runReviewAiPointsJob(toJsonClient as unknown as RateSupabaseClient, {
        apply: true,
        enabled: true,
        ai: toJsonAi,
        now: NOW,
        wait: async () => {},
      });
      assert.equal(toJsonRes.sent, 1);
      assert.ok(capturedPayloads.length >= 4);
      for (const jsonStr of capturedPayloads) {
        assert.equal(jsonStr.includes('hijacked'), false);
      }
    }
  );
});

test('runReviewAiPointsJob processes > 50_000 paged catalog rows without silent truncation', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: AiListingRow[] = [{ id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl' }];
  const pagedReviews: AiReviewRow[] = Array.from({ length: 50_005 }, (_, i) =>
    makeReview(i + 1, {
      product_id: i === 50_004 ? 'l1' : 'l-unmatched',
    })
  );

  const largeClient = new MockClassSupabaseClient(op => {
    if (op.table === 'reviews') {
      const gtFilter = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gtFilter ? String(gtFilter[2]) : '';
      const remaining = pagedReviews.filter(r => r.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.table === 'products') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : listings, error: null };
    }
    if (op.table === 'master_products') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : masters, error: null };
    }
    if (op.table === 'categories') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : categories, error: null };
    }
    return { data: [], error: null };
  });

  const res = await runReviewAiPointsJob(largeClient as unknown as RateSupabaseClient, {
    enabled: true,
    now: NOW,
  });
  assert.equal(res.candidates, 1);
  assert.equal(res.requests, 1);
});

test('parseReviewAiPointsArgs rejects non-array/sparse/oversized/control/polluted argv', async () => {
  assert.throws(
    () => parseReviewAiPointsArgs(null as unknown as string[]),
    /CLI arguments must be an array\./
  );

  const throwingLenArgv = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length boom');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => parseReviewAiPointsArgs(throwingLenArgv), /length could not be read\./);

  assert.throws(
    () => parseReviewAiPointsArgs(new Array<string>(50_001)),
    /exceed allowed length bounds/
  );
  assert.throws(() => parseReviewAiPointsArgs(new Array<string>(2)), /sparse holes/);

  const throwingElemArgv: string[] = [];
  Object.defineProperty(throwingElemArgv, 0, {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('argv[0] boom');
    },
  });
  assert.throws(() => parseReviewAiPointsArgs(throwingElemArgv), /could not be read\./);

  assert.throws(() => parseReviewAiPointsArgs([123 as unknown as string]), /must be a string\./);
  assert.throws(
    () => parseReviewAiPointsArgs(['--apply\u0000']),
    /invalid characters or exceeds length bounds/
  );
  assert.throws(
    () => parseReviewAiPointsArgs(['x'.repeat(1025)]),
    /invalid characters or exceeds length bounds/
  );

  await withPollutedPrototypes({}, { 0: '--apply' }, () => {
    assert.throws(() => parseReviewAiPointsArgs(new Array<string>(1)), /sparse holes/);
    assert.deepEqual(parseReviewAiPointsArgs(['--max=10', '--wait-minutes=5']), {
      apply: false,
      purge: null,
      maxReviews: 10,
      waitMs: 5 * 60 * 1000,
    });
  });
});
