import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface OpenApiPropertyDoc {
  type?: unknown;
  format?: unknown;
  maxLength?: unknown;
  description?: unknown;
  $ref?: unknown;
  items?: { $ref?: unknown };
  properties?: Record<string, OpenApiPropertyDoc>;
}

// DOS/Rate#2041: OpenAPI ReviewItem schema documents edited_at, seller_reply,
// and seller_reply_at, and review endpoints reference ReviewItem cleanly.
async function main() {
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const { toReviewItem } = await import('@/server/rate/review-v2');

  const spec = buildRateOpenApiSpec('https://rate.vn');
  const reviewItemSchema = spec.components.schemas.ReviewItem as {
    type?: unknown;
    additionalProperties?: unknown;
    properties?: Record<string, OpenApiPropertyDoc>;
  };

  assert.equal(reviewItemSchema.type, 'object');
  assert.equal(reviewItemSchema.additionalProperties, true);
  const props = reviewItemSchema.properties ?? {};

  assert.deepEqual(props.edited_at?.type, ['string', 'null']);
  assert.equal(props.edited_at?.format, 'date-time');
  assert.equal(typeof props.edited_at?.description, 'string');
  assert.ok((props.edited_at?.description as string).length > 0);

  assert.deepEqual(props.seller_reply?.type, ['string', 'null']);
  assert.equal(props.seller_reply?.maxLength, 5000);
  assert.equal(typeof props.seller_reply?.description, 'string');
  assert.ok((props.seller_reply?.description as string).length > 0);

  assert.deepEqual(props.seller_reply_at?.type, ['string', 'null']);
  assert.equal(props.seller_reply_at?.format, 'date-time');
  assert.equal(typeof props.seller_reply_at?.description, 'string');
  assert.ok((props.seller_reply_at?.description as string).length > 0);

  // Parity with toReviewItem runtime mapping in review-v2.ts.
  const mappedWithReply = toReviewItem(
    {
      id: '00000000-0000-4000-8000-000000002041',
      author_name: 'Tester',
      rating_star: 5,
      comment: 'Solid battery life and clear display.',
      created_at: '2026-11-28T10:00:00Z',
      edited_at: '2026-11-29T02:00:00Z',
      seller_reply: 'Thank you for your feedback!',
      seller_reply_at: '2026-11-29T05:00:00Z',
    },
    {}
  );
  for (const field of [
    'edited_at',
    'seller_reply',
    'seller_reply_at',
  ] as const) {
    assert.ok(field in props, `ReviewItem schema must declare ${field}`);
    assert.equal(typeof mappedWithReply[field], 'string');
  }

  // Review endpoint 200 response schemas reference ReviewItem cleanly.
  const productDetail200 = spec.paths['/api/v1/rate/products/{slug}']?.get
    ?.responses['200']?.content?.['application/json']?.schema as
    { properties?: { data?: OpenApiPropertyDoc } } | undefined;
  assert.equal(
    productDetail200?.properties?.data?.properties?.reviews?.items?.$ref,
    '#/components/schemas/ReviewItem'
  );

  const reviewsGet200 = spec.paths['/api/v1/rate/reviews']?.get?.responses[
    '200'
  ]?.content?.['application/json']?.schema as
    { properties?: { data?: OpenApiPropertyDoc } } | undefined;
  assert.equal(
    reviewsGet200?.properties?.data?.items?.$ref,
    '#/components/schemas/ReviewItem'
  );

  const reviewsPost200 = spec.paths['/api/v1/rate/reviews']?.post?.responses[
    '200'
  ]?.content?.['application/json']?.schema as
    | {
        properties?: {
          ok?: OpenApiPropertyDoc;
          mode?: OpenApiPropertyDoc;
          review?: OpenApiPropertyDoc;
        };
      }
    | undefined;
  assert.equal(reviewsPost200?.properties?.ok?.type, 'boolean');
  assert.equal(reviewsPost200?.properties?.mode?.type, 'string');
  assert.equal(
    reviewsPost200?.properties?.review?.$ref,
    '#/components/schemas/ReviewItem'
  );

  const reviewsPatch200 = spec.paths['/api/v1/rate/reviews/{id}']?.patch
    ?.responses['200']?.content?.['application/json']?.schema as
    | {
        properties?: {
          ok?: OpenApiPropertyDoc;
          mode?: OpenApiPropertyDoc;
          review?: OpenApiPropertyDoc;
        };
      }
    | undefined;
  assert.equal(reviewsPatch200?.properties?.ok?.type, 'boolean');
  assert.equal(reviewsPatch200?.properties?.mode?.type, 'string');
  assert.equal(
    reviewsPatch200?.properties?.review?.$ref,
    '#/components/schemas/ReviewItem'
  );

  console.warn(
    '✅ OpenAPI ReviewItem schema & endpoint references suite passed (#2041)'
  );
}

main();
