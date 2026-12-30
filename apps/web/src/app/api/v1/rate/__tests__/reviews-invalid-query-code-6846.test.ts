/**
 * DOS/Rate#6846: every 400 from `GET /api/v1/rate/reviews` for a missing or
 * invalid query parameter carries `code: 'INVALID_QUERY'`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';

import { GET } from '../reviews/route';

const SLUG = 'iphone-16-pro-256gb';

const INVALID_QUERIES: Array<[string, string]> = [
  ['missing slug and masterProductId', ''],
  ['slug', 'slug=%20'],
  ['masterProductId', 'masterProductId=not-a-uuid'],
  ['star', `slug=${SLUG}&star=6`],
  ['limit', `slug=${SLUG}&limit=201`],
  ['cursor', `slug=${SLUG}&cursor=not-a-cursor`],
];

describe('GET /api/v1/rate/reviews invalid query code', () => {
  for (const [name, query] of INVALID_QUERIES) {
    it(`returns INVALID_QUERY for ${name}`, async () => {
      const res = await GET(
        new NextRequest(`https://rate.vn/api/v1/rate/reviews?${query}`)
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_QUERY');
    });
  }
});
