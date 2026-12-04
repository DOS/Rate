import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProductPointsAiResponse } from '../product-points-ai-prompt.js';
import { dosAiReviewAiClient, parseDosAiJsonResponse } from '../jobs/review-ai-points.js';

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
