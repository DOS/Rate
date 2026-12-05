/**
 * DOS/Rate#2972: Next.js hands a route handler a Proxy-wrapped request. Reading `body` through
 * `descriptor.get.call(proxy)` tripped the native brand check ("Cannot read private member #state"),
 * so every JSON write route (revalidate included) answered 500 in Production. The body, headers and
 * methods must be read through the receiver the runtime gives.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { MAX_JSON_BODY_BYTES, readBoundedJsonBody } from '../api-handler';
import { POST as revalidatePost } from '@/app/api/v1/rate/revalidate/route';
import { POST as myIdsPost } from '@/app/api/v1/rate/reviews/my-ids/route';

/**
 * Like the runtime's wrapper (Next's `ReflectAdapter.get(target, prop, target)`): forwards every
 * read to the real request, binding functions to it. Next wraps only the request, not `headers`
 * (a native `Headers`), so only the request is wrapped here.
 */
function wrap(req: NextRequest): NextRequest {
  return new Proxy(req, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function post(body: string, headers: Record<string, string> = {}) {
  return new NextRequest('https://rate.vn/api/v1/rate/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

test('readBoundedJsonBody reads a body through a Proxy-wrapped request', async () => {
  const r = await readBoundedJsonBody(
    wrap(post(JSON.stringify({ tags: ['rate:stats'] })))
  );
  assert.deepEqual(r, { tooLarge: false, value: { tags: ['rate:stats'] } });
});

test('readBoundedJsonBody keeps its limits through a Proxy-wrapped request', async () => {
  const big = JSON.stringify({ x: 'a'.repeat(MAX_JSON_BODY_BYTES + 10) });
  const r = await readBoundedJsonBody(wrap(post(big)));
  assert.equal(r.tooLarge, true);
  const bad = await readBoundedJsonBody(wrap(post('{nope')));
  assert.deepEqual(bad, { tooLarge: false, value: null });
});

test('the revalidate route answers 200 to the crawler payload on a Proxy-wrapped request', async () => {
  const prev = process.env.RATE_REVALIDATE_SECRET;
  process.env.RATE_REVALIDATE_SECRET = 'test-secret-2972';
  try {
    const payload = {
      tags: [
        'rate:products',
        'rate:categories',
        'rate:offers',
        'rate:reviews',
        'rate:price-history',
        'rate:merchants',
        'rate:stats',
        'rate:deals',
        'rate:merchant:00000000-0000-4000-8000-000000000001',
      ],
    };
    const res = await revalidatePost(
      wrap(
        post(JSON.stringify(payload), {
          authorization: 'Bearer test-secret-2972',
        })
      )
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean };
    assert.equal(json.ok, true);
    const wrong = await revalidatePost(
      wrap(post(JSON.stringify(payload), { authorization: 'Bearer nope' }))
    );
    assert.equal(wrong.status, 401);
  } finally {
    if (prev === undefined) delete process.env.RATE_REVALIDATE_SECRET;
    else process.env.RATE_REVALIDATE_SECRET = prev;
  }
});

test('a user route (reviews/my-ids) reads its body on a Proxy-wrapped request instead of answering 500', async () => {
  const bad = await myIdsPost(wrap(post(JSON.stringify({ ids: ['nope'] }))));
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { code: string }).code, 'INVALID_IDS');
});
