import test from 'node:test';
import assert from 'node:assert/strict';
import type { RateSupabaseClient } from '../types.js';
import {
  aiCandidates,
  buildRequests,
  collectBatch,
  dosAiReviewAiClient,
  fromDosAiOutputLine,
  monthSpendUsd,
  parseDosAiJsonResponse,
  parseOutput,
  parseReviewAiPointsArgs,
  qualityStop,
  runReviewAiPointsJob,
  storeAiRows,
  type AiBatchRow,
  type AiListingRow,
  type AiMarkerRow,
  type AiReviewRow,
  type AiStoreRow,
  type BatchResult,
} from '../jobs/review-ai-points.js';
import {
  batchValues,
  buildReviewValues,
  canonical,
  changedValues,
  expectedMasterRatings,
  masterRatingMatches,
  parseReviewValuesArgs,
  reviewValueInput,
  storeBatch,
  type MasterRatingRow,
  type ReviewValueWrite,
  type StoredValueRow,
  type ValueListingRow,
  type ValuePointRow,
  type ValueReviewRow,
} from '../jobs/review-values.js';
import type { CategoryRow, PointMasterRow } from '../jobs/product-points.js';

const CAT_ID = '00000000-0000-4000-8000-000000000101';
const MASTER_ID = '00000000-0000-4000-8000-000000000201';
const LISTING_ID = '00000000-0000-4000-8000-000000000301';
const REVIEW_ID = '00000000-0000-4000-8000-000000000401';
const REVIEW_ID_2 = '00000000-0000-4000-8000-000000000402';
const REVIEW_ID_3 = '00000000-0000-4000-8000-000000000403';
const NOW = new Date('2026-12-07T00:00:00.000Z');
const LONG_VI_COMMENT =
  'Pin dung rat lau, sac nhanh va man hinh sang dep, camera chup thieu sang on dinh suot ca ngay dai.';

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function createHoleWatchSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const backing = new Array<T>(length);
  const present = new Set<string>();
  for (const [idx, val] of entries) {
    backing[idx] = val;
    present.add(String(idx));
  }
  const probedHoles: string[] = [];
  const isIndexProp = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  const proxy = new Proxy(backing, {
    get(target, prop, receiver) {
      if (isIndexProp(prop) && !present.has(prop)) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isIndexProp(prop) && !present.has(prop)) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isIndexProp(prop) && !present.has(prop)) {
        probedHoles.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
}

function makeAiReview(id = REVIEW_ID, overrides: Partial<AiReviewRow> = {}): AiReviewRow {
  return {
    id,
    product_id: LISTING_ID,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    comment: LONG_VI_COMMENT,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
    ...overrides,
  };
}

function makeValueReview(id = REVIEW_ID, overrides: Partial<ValueReviewRow> = {}): ValueReviewRow {
  return {
    id,
    product_id: LISTING_ID,
    item_id: null,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    rating_star: 5,
    rating_exact: 5,
    comment: LONG_VI_COMMENT,
    verdict: null,
    criteria_ratings: { battery: 5 },
    criteria_version: 1,
    images: [],
    is_verified_buyer: true,
    upvotes: 2,
    downvotes: 0,
    value_tier: null,
    edited_at: null,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
    ...overrides,
  };
}

function withPollutedPrototypeSetters<T>(fn: () => T): T {
  const objProto = Object.prototype as Record<string, unknown>;
  const arrProto = Array.prototype as unknown as Record<string | number, unknown>;
  const prevBattery = Object.getOwnPropertyDescriptor(objProto, 'battery');
  const prevToJson = Object.getOwnPropertyDescriptor(objProto, 'toJSON');
  const prevArr0 = Object.getOwnPropertyDescriptor(arrProto, 0);
  Object.defineProperty(objProto, 'battery', {
    set() {
      throw new Error('polluted Object.prototype.battery setter invoked');
    },
    get() {
      return 99;
    },
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(objProto, 'toJSON', {
    value: () => {
      throw new Error('polluted Object.prototype.toJSON invoked');
    },
    configurable: true,
    writable: true,
    enumerable: false,
  });
  Object.defineProperty(arrProto, 0, {
    set() {
      throw new Error('polluted Array.prototype[0] setter invoked');
    },
    get() {
      return 'polluted-elem';
    },
    configurable: true,
    enumerable: false,
  });
  try {
    return fn();
  } finally {
    if (prevBattery) Object.defineProperty(objProto, 'battery', prevBattery);
    else delete objProto.battery;
    if (prevToJson) Object.defineProperty(objProto, 'toJSON', prevToJson);
    else delete objProto.toJSON;
    if (prevArr0) Object.defineProperty(arrProto, 0, prevArr0);
    else delete arrProto[0];
  }
}

test('review-ai-points survives revoked Proxies across all exported entrypoints', async () => {
  const revoked = makeRevokedProxy();

  assert.equal(fromDosAiOutputLine(revoked as never), null);
  assert.equal(parseOutput(revoked), null);
  assert.deepEqual(aiCandidates(revoked as never), []);
  assert.deepEqual(
    aiCandidates({
      reviews: revoked as never,
      writerReviewIds: revoked as never,
      markers: revoked as never,
      listings: revoked as never,
      masters: revoked as never,
      categories: revoked as never,
      pending: revoked as never,
    }),
    []
  );
  assert.deepEqual(buildRequests(revoked as never, 'dos'), {
    requests: [],
    manifest: [],
    instructions: [],
  });
  assert.throws(() => collectBatch(revoked as never, [], new Map()), /plain batch object/);
  const collected = collectBatch(
    { id: 'b1', model: 'dos', prompt_version: 'v1', manifest: revoked as never },
    revoked as never,
    revoked as never
  );
  assert.equal(collected.rows.length, 0);
  assert.equal(qualityStop(revoked as never, revoked as never), null);
  assert.equal(monthSpendUsd(revoked as never, 'dos', NOW), Number.POSITIVE_INFINITY);
  assert.equal(monthSpendUsd([], 'dos', revoked as never), Number.POSITIVE_INFINITY);
  assert.throws(() => parseReviewAiPointsArgs(revoked as never), /must be an array/);
  assert.deepEqual(await storeAiRows({} as unknown as RateSupabaseClient, revoked as never), {
    stored: 0,
    empty: 0,
    rejected: 0,
    failed: 0,
    missing: 0,
    not_crawl: 0,
    writer: 0,
    stale: 0,
    unquoted: 0,
    done: 0,
    exhausted: 0,
  });
  await assert.rejects(
    () => runReviewAiPointsJob({} as unknown as RateSupabaseClient, { now: revoked as never }),
    /valid Date/
  );
});

test('review-values survives revoked Proxies across all exported entrypoints', async () => {
  const revoked = makeRevokedProxy();

  const rvInput = reviewValueInput(revoked as never, revoked as never, 'smartphones');
  assert.equal(rvInput.gated, true);
  assert.equal(rvInput.hasRealPhoto, false);
  assert.equal(rvInput.points.length, 0);

  assert.equal(buildReviewValues(revoked as never).size, 0);
  assert.equal(
    buildReviewValues({
      reviews: revoked as never,
      points: revoked as never,
      listings: revoked as never,
      masters: revoked as never,
      categories: revoked as never,
    }).size,
    0
  );

  assert.equal(canonical(revoked), '{}');
  assert.deepEqual(
    changedValues(
      revoked as never,
      revoked as never,
      revoked as never,
      revoked as never,
      revoked as never
    ),
    []
  );
  assert.deepEqual(batchValues(revoked as never), []);
  assert.equal(expectedMasterRatings(revoked as never).size, 0);
  assert.equal(
    expectedMasterRatings({
      reviews: revoked as never,
      listings: revoked as never,
      values: revoked as never,
      masterItems: revoked as never,
    }).size,
    0
  );
  assert.equal(masterRatingMatches(revoked as never, revoked as never), false);
  assert.throws(() => parseReviewValuesArgs(revoked as never), /must be an array/);

  const mockRpcClient = {
    rpc: async () => ({ data: 0, error: null }),
  } as unknown as RateSupabaseClient;
  assert.equal(await storeBatch(mockRpcClient, revoked as never), 0);
});

test('review-ai-points never probes holes on sparse arrays (deterministic Proxy watch)', () => {
  const sparseChoices = createHoleWatchSparseArray(10_000_000, [
    [9_999_999, { finish_reason: 'stop', message: { content: '{"reviews":[]}' } }],
  ]);
  const parsedLine = fromDosAiOutputLine({
    custom_id: 'smartphones-0',
    response: {
      status_code: 200,
      body: {
        choices: sparseChoices.array as never,
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      },
    },
  });
  assert.equal(parsedLine?.result.type, 'succeeded');
  assert.deepEqual(sparseChoices.probedHoles, []);

  const sparseContent = createHoleWatchSparseArray(10_000_000, [
    [9_999_999, { type: 'text', text: '{"reviews":[{"ref":1,"points":[]}]}' }],
  ]);
  assert.deepEqual(parseOutput({ content: sparseContent.array }), {
    reviews: [{ ref: 1, points: [] }],
  });
  assert.deepEqual(sparseContent.probedHoles, []);

  const sparseReviews = createHoleWatchSparseArray<AiReviewRow>(100_000, [
    [99_999, makeAiReview()],
  ]);
  const sparseListings = createHoleWatchSparseArray<AiListingRow>(100_000, [
    [99_998, { id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
  ]);
  const sparseMasters = createHoleWatchSparseArray<PointMasterRow>(100_000, [
    [99_997, { id: MASTER_ID, category_id: CAT_ID }],
  ]);
  const sparseCategories = createHoleWatchSparseArray<CategoryRow>(100_000, [
    [99_996, { id: CAT_ID, slug: 'smartphones' }],
  ]);
  const sparseMarkers = createHoleWatchSparseArray<AiMarkerRow>(100_000, []);
  const candidates = aiCandidates({
    reviews: sparseReviews.array,
    writerReviewIds: new Set(),
    markers: sparseMarkers.array,
    listings: sparseListings.array,
    masters: sparseMasters.array,
    categories: sparseCategories.array,
    pending: new Set(),
  });
  assert.equal(candidates.length, 1);
  assert.deepEqual(sparseReviews.probedHoles, []);
  assert.deepEqual(sparseListings.probedHoles, []);
  assert.deepEqual(sparseMasters.probedHoles, []);
  assert.deepEqual(sparseCategories.probedHoles, []);
  assert.deepEqual(sparseMarkers.probedHoles, []);

  const sparseCandidates = createHoleWatchSparseArray(100_000, [[99_999, candidates[0]!]]);
  const built = buildRequests(sparseCandidates.array, 'dos');
  assert.equal(built.requests.length, 1);
  assert.deepEqual(sparseCandidates.probedHoles, []);

  const sparseManifest = createHoleWatchSparseArray(100_000, [[99_999, built.manifest[0]!]]);
  const sparseResults = createHoleWatchSparseArray<BatchResult>(100_000, [
    [
      99_999,
      {
        custom_id: built.manifest[0]!.custom_id,
        result: {
          type: 'succeeded',
          message: {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"reviews":[{"ref":1,"points":[]}]}' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      },
    ],
  ]);
  const collected = collectBatch(
    { id: 'b1', model: 'dos', prompt_version: 'v1', manifest: sparseManifest.array },
    sparseResults.array,
    new Map([[REVIEW_ID, LONG_VI_COMMENT]])
  );
  assert.equal(collected.rows.length, 1);
  assert.deepEqual(sparseManifest.probedHoles, []);
  assert.deepEqual(sparseResults.probedHoles, []);

  const sparseArgv = createHoleWatchSparseArray<string>(500, [[499, '--apply']]);
  assert.throws(() => parseReviewAiPointsArgs(sparseArgv.array), /sparse holes/);
  assert.deepEqual(sparseArgv.probedHoles, []);
});

test('review-values never probes holes on sparse arrays (deterministic Proxy watch)', async () => {
  const sparseLines = createHoleWatchSparseArray<ValuePointRow>(10_000_000, [
    [
      9_999_999,
      {
        review_id: REVIEW_ID,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dung lau suot ca ngay',
        method: 'writer',
      },
    ],
  ]);
  const sparseImages = createHoleWatchSparseArray<string>(10_000_000, [
    [9_999_999, 'https://cdn.example.com/photo.jpg'],
  ]);
  const sparseFlags = createHoleWatchSparseArray(10_000_000, [
    [9_999_999, { include_in_rating: true, verdict: 'authentic', flag_category: null }],
  ]);

  const input = reviewValueInput(
    makeValueReview(REVIEW_ID, {
      images: sparseImages.array,
      review_flags: sparseFlags.array as never,
    }),
    sparseLines.array,
    'smartphones'
  );
  assert.equal(input.points.length, 1);
  assert.equal(input.hasRealPhoto, true);
  assert.deepEqual(sparseLines.probedHoles, []);
  assert.deepEqual(sparseImages.probedHoles, []);
  assert.deepEqual(sparseFlags.probedHoles, []);

  const sparseCanonical = createHoleWatchSparseArray<unknown>(10_000_000, [[2, 'ok']]);
  const canonStr = canonical(sparseCanonical.array);
  assert.ok(canonStr.startsWith('[null,null,"ok",null'));
  assert.deepEqual(sparseCanonical.probedHoles, []);

  const sparseReviews = createHoleWatchSparseArray<ValueReviewRow>(100_000, [
    [99_999, makeValueReview(REVIEW_ID)],
  ]);
  const sparsePoints = createHoleWatchSparseArray<ValuePointRow>(100_000, [
    [
      99_998,
      {
        review_id: REVIEW_ID,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dung lau',
        method: 'writer',
      },
    ],
  ]);
  const sparseListings = createHoleWatchSparseArray<ValueListingRow>(100_000, [
    [99_997, { id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
  ]);
  const sparseMasters = createHoleWatchSparseArray<PointMasterRow>(100_000, [
    [99_996, { id: MASTER_ID, category_id: CAT_ID }],
  ]);
  const sparseCategories = createHoleWatchSparseArray<CategoryRow>(100_000, [
    [99_995, { id: CAT_ID, slug: 'smartphones' }],
  ]);

  const built = buildReviewValues({
    reviews: sparseReviews.array,
    points: sparsePoints.array,
    listings: sparseListings.array,
    masters: sparseMasters.array,
    categories: sparseCategories.array,
  });
  assert.equal(built.size, 1);
  assert.deepEqual(sparseReviews.probedHoles, []);
  assert.deepEqual(sparsePoints.probedHoles, []);
  assert.deepEqual(sparseListings.probedHoles, []);
  assert.deepEqual(sparseMasters.probedHoles, []);
  assert.deepEqual(sparseCategories.probedHoles, []);

  const sparseStored = createHoleWatchSparseArray<StoredValueRow>(100_000, []);
  const changes = changedValues(built, sparseStored.array, new Map());
  assert.equal(changes.length, 1);
  assert.deepEqual(sparseStored.probedHoles, []);

  const sparseWrites = createHoleWatchSparseArray<ReviewValueWrite>(100_000, [
    [99_999, changes[0]!],
  ]);
  const batches = batchValues(sparseWrites.array);
  assert.equal(batches.length, 1);
  assert.deepEqual(sparseWrites.probedHoles, []);

  const expected = expectedMasterRatings({
    reviews: sparseReviews.array,
    listings: sparseListings.array,
    values: built,
  });
  assert.equal(expected.size, 1);
  assert.deepEqual(sparseReviews.probedHoles, []);
  assert.deepEqual(sparseListings.probedHoles, []);

  const sparseArgv = createHoleWatchSparseArray<string>(500, [[499, '--apply']]);
  assert.throws(() => parseReviewValuesArgs(sparseArgv.array), /sparse holes/);
  assert.deepEqual(sparseArgv.probedHoles, []);

  let capturedRpcArgs: unknown = null;
  const mockSupabase = {
    rpc: async (_fn: string, args: unknown) => {
      capturedRpcArgs = args;
      return { data: 1, error: null };
    },
  } as unknown as RateSupabaseClient;
  const storedCount = await storeBatch(mockSupabase, sparseWrites.array);
  assert.equal(storedCount, 1);
  assert.deepEqual(sparseWrites.probedHoles, []);
  assert.ok(capturedRpcArgs && typeof capturedRpcArgs === 'object');
});

test('Object.prototype.get/set descriptor pollution and unsafe JSON keys are neutralized', async () => {
  const pollutedJson =
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"bad":1}},"safe":{"ok":1,"prototype":{"x":2}}}';
  const parsed = parseDosAiJsonResponse<Record<string, unknown>>(pollutedJson, 'GET', '/batches/1');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false);
  const safeChild = parsed.safe as Record<string, unknown>;
  assert.equal(safeChild.ok, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(safeChild, 'prototype'), false);

  const parsedOut = parseOutput({
    content: [
      {
        type: 'text',
        text: '{"__proto__":{"p":1},"reviews":[{"ref":1,"constructor":{"x":1},"points":[]}]}',
      },
    ],
  }) as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(parsedOut, '__proto__'), false);
  const firstReview = (parsedOut.reviews as Record<string, unknown>[])[0]!;
  assert.equal(Object.prototype.hasOwnProperty.call(firstReview, 'constructor'), false);

  withPollutedPrototypeSetters(() => {
    const rvIn = reviewValueInput(
      makeValueReview(REVIEW_ID, {
        criteria_ratings: { battery: 5, screen: -0 },
      }),
      [
        {
          review_id: REVIEW_ID,
          kind: 'pro',
          criterion_key: 'battery',
          body: 'Pin rat tot',
          method: 'writer',
        },
      ],
      'smartphones'
    );
    const criteriaRatings = rvIn.criteriaRatings as Record<string, number> | null;
    assert.equal(criteriaRatings?.battery, 5);
    assert.equal(Object.is(criteriaRatings?.screen, -0), false);

    const ratings = expectedMasterRatings({
      reviews: [
        makeValueReview(REVIEW_ID, { criteria_ratings: { battery: 5 } }),
        makeValueReview(REVIEW_ID_2, { criteria_ratings: { battery: 4 } }),
        makeValueReview(REVIEW_ID_3, { criteria_ratings: { battery: 5 } }),
      ],
      listings: [{ id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
      values: new Map(),
    });
    assert.ok(ratings.get(MASTER_ID)?.criteria_scores.battery);

    const built = buildReviewValues({
      reviews: [makeValueReview(REVIEW_ID)],
      points: [],
      listings: [{ id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
      masters: [{ id: MASTER_ID, category_id: CAT_ID }],
      categories: [{ id: CAT_ID, slug: 'smartphones' }],
    });
    const changes = changedValues(built, [], new Map());
    const batches = batchValues(changes);
    assert.equal(batches.length, 1);

    const builtReqs = buildRequests(
      [{ id: REVIEW_ID, text: LONG_VI_COMMENT, textHash: 'abc', category: 'smartphones' }],
      'dos'
    );
    assert.equal(builtReqs.requests.length, 1);
  });

  // storeBatch strips unsafe keys and neutralizes hostile toJSON on payload items.
  let sentPayload: unknown = null;
  const rpcClient = {
    rpc: async (_fn: string, payload: unknown) => {
      sentPayload = payload;
      return { data: 1, error: null };
    },
  } as unknown as RateSupabaseClient;
  const hostileRow = JSON.parse(
    '{"id":"00000000-0000-4000-8000-000000000401","score":-0,"__proto__":{"evil":1},"breakdown":{"score":1}}'
  ) as Record<string, unknown>;
  hostileRow.toJSON = () => {
    throw new Error('toJSON must not run');
  };
  await storeBatch(rpcClient, [hostileRow as unknown as ReviewValueWrite]);
  const serialized = JSON.stringify(sentPayload);
  assert.ok(!serialized.includes('evil'));
  const sentObj = sentPayload as { p_values: Record<string, unknown>[] };
  assert.equal(Object.is(sentObj.p_values[0]!.score, -0), false);
});

test('dosAiReviewAiClient blocks SSRF private/loopback/local/metadata base URLs and strips unsafe NDJSON keys', async () => {
  const blockedUrls = [
    'http://api.dos.me/v1',
    'https://localhost/v1',
    'https://sub.localhost/v1',
    'https://gateway.local/v1',
    'https://metadata.google.internal/v1',
    'https://metadata/v1',
    'https://127.0.0.1/v1',
    'https://127.0.1.1/v1',
    'https://10.0.0.1/v1',
    'https://172.16.0.1/v1',
    'https://172.31.255.254/v1',
    'https://192.168.1.1/v1',
    'https://169.254.169.254/v1',
    'https://100.64.0.1/v1',
    'https://0.0.0.0/v1',
    'https://224.0.0.1/v1',
    'https://2130706433/v1',
    'https://0x7f000001/v1',
    'https://[::1]/v1',
    'https://[::]/v1',
    'https://[fe80::1]/v1',
    'https://[fc00::1]/v1',
    'https://[fd12:3456::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://[::ffff:169.254.169.254]/v1',
    'https://user:pass@api.dos.me/v1',
    'https://api.dos.me/v1?x=1',
    'https://api.dos.me/v1#frag',
  ];
  for (const url of blockedUrls) {
    assert.throws(
      () => dosAiReviewAiClient('dos_sk_test', url),
      /DOS_AI_BASE_URL must be an https URL\./,
      `expected SSRF/unsafe base URL to be rejected: ${url}`
    );
  }

  // Valid public HTTPS URL succeeds and NDJSON streaming skips malformed lines and strips unsafe keys.
  const ndjsonBody = [
    '',
    'not-json',
    '{"custom_id":"__proto__","response":{"status_code":200,"body":{}}}',
    '{"custom_id":"smartphones-0","__proto__":{"evil":true},"response":{"status_code":200,"body":{"choices":[{"finish_reason":"stop","message":{"content":"{\\"reviews\\":[]}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}}}',
  ].join('\n');
  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/batches/batch_1')) {
      return new Response(JSON.stringify({ status: 'completed', output_file_id: 'file_1' }), {
        status: 200,
      });
    }
    return new Response(ndjsonBody, { status: 200 });
  }) as typeof fetch;

  const client = dosAiReviewAiClient(
    'dos_sk_test',
    'https://api.dos.me/v1/',
    mockFetch,
    async () => {}
  );
  const results: BatchResult[] = [];
  for await (const item of client.results('batch_1')) {
    results.push(item);
  }
  assert.equal(results.length, 1);
  assert.equal(results[0]!.custom_id, 'smartphones-0');
  assert.equal(results[0]!.result.type, 'succeeded');
});

test('numeric safety: NaN, Infinity, -Infinity, -0, throwing valueOf, Symbol, and BigInt', async () => {
  const line = fromDosAiOutputLine({
    custom_id: 'smartphones-1',
    response: {
      status_code: 200,
      body: {
        choices: [{ finish_reason: 'stop', message: { content: '{"reviews":[]}' } }],
        usage: {
          prompt_tokens: Number.POSITIVE_INFINITY,
          completion_tokens: -0,
          prompt_tokens_details: {
            cached_tokens: Number.NaN,
            cache_write_tokens: -50,
          },
        },
      },
    },
  });
  assert.equal(line?.result.type, 'succeeded');
  if (line?.result.type === 'succeeded') {
    assert.equal(Object.is(line.result.message.usage.input_tokens, 0), true);
    assert.equal(Object.is(line.result.message.usage.output_tokens, 0), true);
    assert.equal(Object.is(line.result.message.usage.cache_read_input_tokens, 0), true);
    assert.equal(Object.is(line.result.message.usage.cache_creation_input_tokens, 0), true);
  }

  // collectBatch survives hostile usage objects (throwing valueOf, Symbol, BigInt, Infinity).
  const throwingValueOf = {
    valueOf() {
      throw new Error('valueOf exploded');
    },
  };
  const collected = collectBatch(
    {
      id: 'b1',
      model: 'dos',
      prompt_version: 'v1',
      manifest: [
        {
          custom_id: 'smartphones-0',
          category: 'smartphones',
          criteria_version: 1,
          reviews: [{ ref: 1, id: REVIEW_ID, text_hash: 'h1' }],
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
            content: [{ type: 'text', text: '{"reviews":[{"ref":1,"points":[]}]}' }],
            usage: {
              input_tokens: throwingValueOf as never,
              output_tokens: Symbol('x') as never,
              cache_read_input_tokens: 10n as never,
              cache_creation_input_tokens: Number.POSITIVE_INFINITY,
            },
          },
        },
      },
    ],
    new Map([[REVIEW_ID, LONG_VI_COMMENT]])
  );
  assert.equal(collected.usage.input_tokens, 0);
  assert.equal(collected.usage.output_tokens, 0);
  assert.equal(collected.usage.cache_read_input_tokens, 0);
  assert.equal(collected.usage.cache_creation_input_tokens, 0);
  assert.equal(Object.is(collected.costUsd, 0), true);

  // aiCandidates survives marker criteria_version that is a Symbol or throwing valueOf.
  const candidates = aiCandidates({
    reviews: [makeAiReview()],
    writerReviewIds: new Set(),
    markers: [
      {
        review_id: REVIEW_ID,
        text_hash: 'any',
        prompt_version: 'v1',
        criteria_version: Symbol('bad') as never,
        category_slug: 'smartphones',
        outcome: 'stored',
        attempts: 1,
        batch_id: 'b0',
      },
    ],
    listings: [{ id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
    masters: [{ id: MASTER_ID, category_id: CAT_ID }],
    categories: [{ id: CAT_ID, slug: 'smartphones' }],
    pending: new Set(),
  });
  assert.equal(candidates.length, 1);

  // qualityStop rejects negative evidence rejects or out-of-range prevShare without firing.
  assert.equal(
    qualityStop(
      {
        ...collected,
        lines: 50,
        rejects: { ...collected.rejects, evidence: -10 },
        reviewsAnswered: 60,
        reviewsWithLines: -5,
      },
      { share: 0.5, reviews: 60 }
    ),
    null
  );
  assert.equal(
    qualityStop(
      {
        ...collected,
        lines: 10,
        reviewsAnswered: 60,
        reviewsWithLines: 30,
      },
      { share: Number.NaN, reviews: 60 }
    ),
    null
  );

  // monthSpendUsd normalizes -0 to +0.
  const spend = monthSpendUsd(
    [
      {
        id: 'b1',
        model: 'dos',
        prompt_version: 'v1',
        status: 'stored',
        manifest: [],
        reserved_usd: 0,
        cost_usd: -0,
        submitted_at: NOW.toISOString(),
        stored_at: NOW.toISOString(),
      } as AiBatchRow,
    ],
    'dos',
    NOW
  );
  assert.equal(Object.is(spend, 0), true);

  // storeAiRows clamps huge counts safely.
  const clampClient = {
    rpc: async () => ({
      data: { stored: Number.MAX_SAFE_INTEGER, empty: Number.POSITIVE_INFINITY, failed: -0 },
      error: null,
    }),
  } as unknown as RateSupabaseClient;
  const counts = await storeAiRows(clampClient, [
    {
      id: REVIEW_ID,
      text_hash: 'h1',
      prompt_version: 'v1',
      criteria_version: 1,
      category: 'smartphones',
      model: 'dos',
      batch_id: 'b1',
      failed: false,
      rejected: 0,
      points: [],
    } as AiStoreRow,
  ]);
  assert.equal(counts.stored, Number.MAX_SAFE_INTEGER);
  assert.equal(counts.empty, 0);
  assert.equal(Object.is(counts.failed, 0), true);

  // review-values: -0, NaN, Infinity, negative upvotes/downvotes, out-of-range 5-star ratings.
  const rvInput = reviewValueInput(
    makeValueReview(REVIEW_ID, {
      upvotes: Number.POSITIVE_INFINITY,
      downvotes: -0,
      criteria_ratings: { battery: Number.NaN, screen: Number.POSITIVE_INFINITY, camera: -0 },
    }),
    [],
    'smartphones'
  );
  assert.equal(Object.is(rvInput.helpfulVotes, 0), true);
  assert.equal(Object.is(rvInput.unhelpfulVotes, 0), true);
  const rvCriteria = rvInput.criteriaRatings as Record<string, number> | null;
  assert.equal(rvCriteria?.battery, undefined);
  assert.equal(rvCriteria?.screen, undefined);
  assert.equal(Object.is(rvCriteria?.camera, 0), true);

  // masterRatingMatches treats -0 and 0 as equal and rejects NaN / Infinity.
  const rowZero: MasterRatingRow = {
    id: MASTER_ID,
    rating_score: null,
    rating_weight_sum: -0,
    criteria_scores: {},
  };
  assert.equal(masterRatingMatches(rowZero, undefined), true);
  assert.equal(
    masterRatingMatches(
      { id: MASTER_ID, rating_score: Number.NaN, rating_weight_sum: 1, criteria_scores: {} },
      { rating_score: 4.5, rating_weight_sum: 1, criteria_scores: {} }
    ),
    false
  );
  assert.equal(
    masterRatingMatches(
      {
        id: MASTER_ID,
        rating_score: 4.5,
        rating_weight_sum: Number.POSITIVE_INFINITY,
        criteria_scores: {},
      },
      { rating_score: 4.5, rating_weight_sum: 1, criteria_scores: {} }
    ),
    false
  );
});

test('UTF-16 surrogate safety and bounded string validation across both modules', () => {
  const loneHigh = '\uD800';
  const loneLow = '\uDC00';
  const emoji = '\uD83D\uDE00';

  // fromDosAiOutputLine rejects lone surrogates, whitespace-only, or > 256 chars in custom_id.
  assert.equal(
    fromDosAiOutputLine({
      custom_id: `smartphones-${loneHigh}`,
      response: { status_code: 200, body: {} },
    }),
    null
  );
  assert.equal(
    fromDosAiOutputLine({
      custom_id: '   ',
      response: { status_code: 200, body: {} },
    }),
    null
  );
  assert.equal(
    fromDosAiOutputLine({
      custom_id: 'a'.repeat(257),
      response: { status_code: 200, body: {} },
    }),
    null
  );

  // fromDosAiOutputLine heals lone surrogates in content & bounds finish_reason without splitting pairs.
  const longFinish = `${'x'.repeat(63)}${emoji}tail`;
  const healedLine = fromDosAiOutputLine({
    custom_id: 'smartphones-2',
    response: {
      status_code: 200,
      body: {
        choices: [
          {
            finish_reason: longFinish,
            message: { content: `ok ${loneHigh} ${emoji} ${loneLow}` },
          },
        ],
      },
    },
  });
  assert.equal(healedLine?.result.type, 'succeeded');
  if (healedLine?.result.type === 'succeeded') {
    const text = healedLine.result.message.content[0]!.text!;
    assert.equal(text, `ok \uFFFD ${emoji} \uFFFD`);
    assert.equal(healedLine.result.message.stop_reason, 'x'.repeat(63));
  }

  // CLI parsers reject lone UTF-16 surrogates.
  assert.throws(() => parseReviewAiPointsArgs([`--purge=${loneHigh}`]), /invalid characters/);
  assert.throws(() => parseReviewValuesArgs([`--master=${loneLow}`]), /invalid characters/);

  // reviewValueInput heals lone surrogates in comment, verdict, and point body.
  const healedRv = reviewValueInput(
    makeValueReview(REVIEW_ID, {
      comment: `Pin tot ${loneHigh} ${emoji}`,
      verdict: `Nen mua ${loneLow}`,
    }),
    [
      {
        review_id: REVIEW_ID,
        kind: 'pro',
        criterion_key: 'battery',
        body: `Sac nhanh ${loneHigh}`,
        method: 'writer',
      },
    ],
    'smartphones'
  );
  assert.equal(healedRv.verdict, 'Nen mua \uFFFD');
  assert.equal(healedRv.points[0]!.body, 'Sac nhanh \uFFFD');

  // canonical heals lone surrogates and preserves valid surrogate pairs.
  assert.equal(canonical(`a${loneHigh}${emoji}${loneLow}b`), `"a\uFFFD${emoji}\uFFFDb"`);

  // changedValues rejects edited_at with control chars, lone surrogates, or length > 64.
  const built = buildReviewValues({
    reviews: [makeValueReview(REVIEW_ID)],
    points: [],
    listings: [{ id: LISTING_ID, cluster_id: MASTER_ID, origin: 'crawl' }],
    masters: [{ id: MASTER_ID, category_id: CAT_ID }],
    categories: [{ id: CAT_ID, slug: 'smartphones' }],
  });
  const badEditedAt = changedValues(
    built,
    [],
    new Map(),
    new Map(),
    new Map([[REVIEW_ID, `2026-12-07T00:00:00Z${loneHigh}`]])
  );
  assert.equal(badEditedAt[0]!.edited_at, null);
  const ctrlEditedAt = changedValues(
    built,
    [],
    new Map(),
    new Map(),
    new Map([[REVIEW_ID, '2026-12-07\n00:00:00Z']])
  );
  assert.equal(ctrlEditedAt[0]!.edited_at, null);
  const longEditedAt = changedValues(
    built,
    [],
    new Map(),
    new Map(),
    new Map([[REVIEW_ID, '2'.repeat(65)]])
  );
  assert.equal(longEditedAt[0]!.edited_at, null);
});
