import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProductPointsAiResponse } from '../product-points-ai-prompt.js';
import {
  collectBatch,
  dosAiReviewAiClient,
  parseDosAiJsonResponse,
  parseOutput,
  type BatchResult,
} from '../jobs/review-ai-points.js';

function withPrototypeKeys<T>(props: Record<string, unknown>, fn: () => T): T {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

test('parseProductPointsAiResponse parses valid object JSON and tolerates partial fields', () => {
  const full = parseProductPointsAiResponse(
    JSON.stringify({
      groups: [
        { cluster_keys: ['cluster-a', 123, 'cluster-b'], sentence: 'Pin dung ben' },
        null,
        { cluster_keys: 'invalid', sentence: 42 },
      ],
      verdict: 'Pin dung ben.',
    })
  );
  assert.deepEqual(full, {
    rewrites: [
      { clusterKeys: ['cluster-a', 'cluster-b'], sentence: 'Pin dung ben' },
      { clusterKeys: [], sentence: null },
    ],
    verdict: 'Pin dung ben.',
  });

  assert.deepEqual(parseProductPointsAiResponse('{}'), {
    rewrites: [],
    verdict: null,
  });

  assert.deepEqual(parseProductPointsAiResponse(JSON.stringify({ groups: 'bad', verdict: 99 })), {
    rewrites: [],
    verdict: null,
  });
});

test('parseProductPointsAiResponse rejects malformed, empty, non-object, and non-string inputs', () => {
  for (const invalid of [
    '',
    '   \n\t  ',
    '{not-json',
    '{"groups": [',
    'null',
    '[]',
    '42',
    'true',
    '"text"',
  ]) {
    assert.throws(
      () => parseProductPointsAiResponse(invalid),
      Error,
      `Expected throw for input: ${JSON.stringify(invalid)}`
    );
  }

  for (const nonString of [null, undefined, 42, true, {}, []]) {
    assert.throws(
      () => parseProductPointsAiResponse(nonString as unknown as string),
      Error,
      `Expected throw for runtime type: ${typeof nonString}`
    );
  }
});

test('parseDosAiJsonResponse throws contextual error with method, path, and single-line preview <= 200 chars', () => {
  const secretPayload =
    '<html>\n\t\u0007Error with Bearer super_secret_token_abc and dos_sk_live_secret_999 ' +
    'x'.repeat(400);

  let caught: unknown = null;
  try {
    parseDosAiJsonResponse(secretPayload, 'POST', '/batches');
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof Error);
  assert.equal(caught.name, 'Error');
  assert.match(caught.message, /^dos\.ai POST \/batches: invalid JSON response: /);
  assert.equal(caught.message.includes('\n'), false);
  assert.equal(caught.message.includes('\r'), false);
  assert.equal(caught.message.includes('\t'), false);
  assert.equal(caught.message.includes('\u0007'), false);
  assert.equal(caught.message.includes('super_secret_token_abc'), false);
  assert.equal(caught.message.includes('dos_sk_live_secret_999'), false);

  const preview = caught.message.split('invalid JSON response: ')[1] ?? '';
  assert.ok(preview.length > 0 && preview.length <= 200, `preview length=${preview.length}`);

  assert.throws(
    () => parseDosAiJsonResponse('   \n  ', 'GET', '/files/f1/content'),
    /dos\.ai GET \/files\/f1\/content: invalid JSON response \(empty body\)/
  );
});

test('dosAiReviewAiClient surfaces contextual JSON parse errors for malformed gateway responses', async () => {
  const noWait = async () => {};

  const badGetFetch = (async () =>
    new Response('<html>\n\tgateway error\n</html>' + 'y'.repeat(300), {
      status: 200,
    })) as typeof fetch;

  const getClient = dosAiReviewAiClient(
    'dos_sk_test',
    'https://api.dos.me/v1',
    badGetFetch,
    noWait
  );

  await assert.rejects(getClient.batchStatus('batch_123'), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'Error');
    assert.match(err.message, /^dos\.ai GET \/batches\/batch_123: invalid JSON response: /);
    assert.equal(err.message.includes('\n'), false);
    assert.equal(err.message.includes('\t'), false);
    const preview = err.message.split('invalid JSON response: ')[1] ?? '';
    assert.ok(preview.length <= 200, `preview length=${preview.length}`);
    return true;
  });

  const badPostFetch = (async () =>
    new Response('not-json-from-files\r\nBearer leaked_tok', {
      status: 200,
    })) as typeof fetch;

  const postClient = dosAiReviewAiClient(
    'dos_sk_test',
    'https://api.dos.me/v1',
    badPostFetch,
    noWait
  );

  await assert.rejects(postClient.createBatch([]), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'Error');
    assert.match(err.message, /^dos\.ai POST \/files: invalid JSON response: /);
    assert.equal(err.message.includes('leaked_tok'), false);
    assert.equal(err.message.includes('\r'), false);
    assert.equal(err.message.includes('\n'), false);
    const preview = err.message.split('invalid JSON response: ')[1] ?? '';
    assert.ok(preview.length <= 200, `preview length=${preview.length}`);
    return true;
  });
});

test('parseOutput rejects non-record messages, non-array content, malformed blocks, inherited fields, and invalid JSON', () => {
  for (const nonRecord of [null, undefined, 'text', 42, true, []]) {
    assert.equal(parseOutput(nonRecord), null);
  }

  const inheritedMessage = Object.create({
    content: [{ type: 'text', text: JSON.stringify({ reviews: [] }) }],
  });
  assert.equal(parseOutput(inheritedMessage), null);

  for (const badContent of ['not-an-array', null, 123, { type: 'text', text: '{"reviews":[]}' }]) {
    assert.equal(parseOutput({ content: badContent }), null);
  }

  const inheritedTypeBlock = Object.assign(Object.create({ type: 'text' }), {
    text: '{"reviews":[{"ref":1,"points":[]}]}',
  });
  const inheritedTextBlock = Object.assign(Object.create({ text: '{"reviews":[]}' }), {
    type: 'text',
  });

  assert.equal(
    parseOutput({
      content: [
        null,
        undefined,
        'raw-string',
        ['text', '{}'],
        { type: 'tool_use', text: '{"reviews":[]}' },
        { type: 'text', text: 123 },
        inheritedTypeBlock,
        inheritedTextBlock,
      ],
    }),
    null
  );

  assert.equal(parseOutput({ content: [{ type: 'text', text: '   \n\t  ' }] }), null);
  assert.equal(parseOutput({ content: [{ type: 'text', text: '{broken-json' }] }), null);

  assert.deepEqual(
    parseOutput({
      content: [
        null,
        ['ignored'],
        inheritedTypeBlock,
        { type: 'text', text: '{"reviews":' },
        { type: 'thinking', text: 'ignored' },
        { type: 'text', text: '[{"ref":1,"points":[]}]}' },
      ],
    }),
    { reviews: [{ ref: 1, points: [] }] }
  );
});

test('collectBatch fails safely on malformed message.content, array/primitive JSON, and inherited prototype keys', () => {
  const reviewId = 'd0000000-0000-4000-8000-000000000101';
  const manifest = [
    {
      custom_id: 'smartphones-0',
      category: 'smartphones',
      criteria_version: 7,
      reviews: [{ ref: 1, id: reviewId, text_hash: 'h101' }],
    },
  ];
  const batch = {
    id: 'batch_guard_test_1',
    model: 'dos',
    prompt_version: 'v1',
    manifest,
  };
  const textById = new Map([
    [reviewId, 'Battery lasts all day and stays cool, screen is dim outdoors.'],
  ]);

  const malformedContents: unknown[] = [
    'not-an-array',
    null,
    [null, ['array-block'], 42],
    [
      Object.assign(Object.create({ type: 'text' }), {
        text: '{"reviews":[{"ref":1,"points":[]}]}',
      }),
    ],
    [
      Object.assign(Object.create({ text: '{"reviews":[{"ref":1,"points":[]}]}' }), {
        type: 'text',
      }),
    ],
  ];

  for (const content of malformedContents) {
    const res = collectBatch(
      batch,
      [
        {
          custom_id: 'smartphones-0',
          result: {
            type: 'succeeded',
            message: {
              stop_reason: 'end_turn',
              content: content as { type: string; text?: string }[],
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          },
        },
      ],
      textById
    );
    assert.equal(res.failedReviews, 1);
    assert.equal(res.reviewsAnswered, 0);
    assert.deepEqual(
      res.rows.map(r => ({ id: r.id, failed: r.failed, rejected: r.rejected, points: r.points })),
      [{ id: reviewId, failed: true, rejected: 0, points: [] }]
    );
  }

  for (const nonObjectJson of ['[{"ref":1,"points":[]}]', 'null', '42', 'true', '"text"']) {
    const res = collectBatch(
      batch,
      [
        {
          custom_id: 'smartphones-0',
          result: {
            type: 'succeeded',
            message: {
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: nonObjectJson }],
              usage: {},
            },
          },
        },
      ],
      textById
    );
    assert.equal(res.failedReviews, 1);
    assert.equal(res.reviewsAnswered, 0);
    assert.equal(res.rows[0]?.failed, true);
  }

  withPrototypeKeys(
    {
      reviews: [{ ref: 1, points: [] }],
      ref: 1,
      points: [],
      input_tokens: 9999,
    },
    () => {
      const emptyResponse = collectBatch(
        batch,
        [
          {
            custom_id: 'smartphones-0',
            result: {
              type: 'succeeded',
              message: {
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: '{}' }],
                usage: {},
              },
            },
          },
        ],
        textById
      );
      assert.equal(emptyResponse.failedReviews, 1);
      assert.equal(emptyResponse.reviewsAnswered, 0);
      assert.equal(emptyResponse.rows[0]?.failed, true);
      assert.equal(emptyResponse.usage.input_tokens, 0);

      const emptyEntryResponse = collectBatch(
        batch,
        [
          {
            custom_id: 'smartphones-0',
            result: {
              type: 'succeeded',
              message: {
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: '{"reviews":[{}]}' }],
                usage: null as unknown as Record<string, number>,
              },
            },
          },
        ],
        textById
      );
      assert.equal(emptyEntryResponse.failedReviews, 1);
      assert.equal(emptyEntryResponse.reviewsAnswered, 0);
      assert.equal(emptyEntryResponse.rows[0]?.failed, true);
      assert.equal(emptyEntryResponse.usage.input_tokens, 0);
    }
  );
});

test('collectBatch skips nested array entries in reviews and preserves valid batch collection', () => {
  const id1 = 'd0000000-0000-4000-8000-000000000201';
  const id2 = 'd0000000-0000-4000-8000-000000000202';
  const id3 = 'd0000000-0000-4000-8000-000000000203';
  const batch = {
    id: 'batch_guard_test_2',
    model: 'dos',
    prompt_version: 'v1',
    manifest: [
      {
        custom_id: 'smartphones-0',
        category: 'smartphones',
        criteria_version: 7,
        reviews: [
          { ref: 1, id: id1, text_hash: 'h201' },
          { ref: 2, id: id2, text_hash: 'h202' },
          { ref: 3, id: id3, text_hash: 'h203' },
        ],
      },
    ],
  };
  const textById = new Map([
    [id1, 'Battery lasts all day and stays cool, screen is dim outdoors.'],
    [id2, 'Camera takes sharp photos at night and speaker sounds clear.'],
    [id3, 'Charging speed is fast and build quality feels solid overall.'],
  ]);

  const results: BatchResult[] = [
    {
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
                  [2, []],
                  null,
                  { ref: 3.5, points: [] },
                  { ref: Number.MAX_SAFE_INTEGER + 1, points: [] },
                  {
                    ref: 1,
                    points: [
                      {
                        kind: 'pro',
                        criterion_key: 'battery',
                        body: 'Battery lasts all day',
                        evidence: 'Battery lasts all day',
                      },
                    ],
                  },
                ],
              }),
            },
          ],
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_input_tokens: 400,
            cache_creation_input_tokens: 100,
          },
        },
      },
    },
  ];

  const collected = collectBatch(batch, results, textById);
  assert.equal(collected.reviewsAnswered, 1);
  assert.equal(collected.reviewsWithLines, 1);
  assert.equal(collected.failedReviews, 2);
  assert.deepEqual(collected.usage, {
    input_tokens: 1200,
    output_tokens: 300,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 100,
  });
  assert.deepEqual(
    collected.rows.map(r => ({
      id: r.id,
      failed: r.failed,
      rejected: r.rejected,
      pointsCount: r.points.length,
      firstBody: r.points[0]?.body ?? null,
    })),
    [
      {
        id: id1,
        failed: false,
        rejected: 0,
        pointsCount: 1,
        firstBody: 'Battery lasts all day',
      },
      {
        id: id2,
        failed: true,
        rejected: 0,
        pointsCount: 0,
        firstBody: null,
      },
      {
        id: id3,
        failed: true,
        rejected: 0,
        pointsCount: 0,
        firstBody: null,
      },
    ]
  );
});
