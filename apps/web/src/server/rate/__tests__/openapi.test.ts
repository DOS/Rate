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
  const { getCategoryFilterSchema } = await import('@/lib/category-filters');
  const { ALL_CANONICAL_CATEGORY_SLUGS } = await import('@/lib/rate-domain');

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

  // DOS/Rate#2080: /api/v1/rate/leaderboard docs stay category-agnostic across all canonical slugs.
  const leaderboardGet = spec.paths['/api/v1/rate/leaderboard']?.get;
  assert.ok(leaderboardGet, 'GET /api/v1/rate/leaderboard must exist');
  assert.doesNotMatch(
    leaderboardGet.description,
    /5 categories|5 tech categories|[\u2013\u2014]/i,
    'leaderboard description must not claim only 5 categories or use em/en-dashes'
  );
  assert.match(leaderboardGet.description, /across all categories/i);

  const canonicalCategoryEnum = (
    spec.components.schemas.CanonicalRateCategorySlug as { enum?: unknown }
  )?.enum;
  assert.ok(
    Array.isArray(canonicalCategoryEnum) && canonicalCategoryEnum.length > 5,
    'CanonicalRateCategorySlug enum must contain all canonical categories'
  );
  const leaderboardCategoryParam = leaderboardGet.parameters?.find(
    (param) => param.name === 'category'
  );
  assert.ok(
    leaderboardCategoryParam,
    'leaderboard endpoint must declare category query parameter'
  );
  assert.deepEqual(leaderboardCategoryParam.schema.enum, [
    ...(canonicalCategoryEnum as string[]),
    'all',
  ]);
  assert.doesNotMatch(
    leaderboardCategoryParam.description,
    /`smartphones`, `tablets`, `laptops`, `smartwatches`, `earbuds`, or `all`|[\u2013\u2014]/,
    'leaderboard category parameter description must not claim only the 5 tech slugs'
  );

  // DOS/Rate#2095: CanonicalRateCategorySlug, info.summary, and /products category param stay generalized.
  assert.deepEqual(canonicalCategoryEnum, [...ALL_CANONICAL_CATEGORY_SLUGS]);
  assert.doesNotMatch(
    spec.info.summary,
    /Tech Specs|Product Deal Radar|[\u2013\u2014]/i,
    'info.summary must not stay hardware-only or product-only'
  );
  const productsGet = spec.paths['/api/v1/rate/products']?.get;
  const productsCategoryParam = productsGet?.parameters?.find(
    (param) => param.name === 'category'
  );
  assert.ok(
    productsCategoryParam,
    '/products endpoint must declare category query parameter'
  );
  assert.deepEqual(productsCategoryParam.schema.enum, [
    ...ALL_CANONICAL_CATEGORY_SLUGS,
    'all',
  ]);
  assert.doesNotMatch(
    productsCategoryParam.description,
    /hardware category|`smartphones`, `tablets`, `laptops`, `smartwatches`, `earbuds`, or `all`|[\u2013\u2014]/i,
    '/products category parameter description must not claim only hardware or the 5 tech slugs'
  );

  // DOS/Rate#2126: OpenAPI documents province, district, and sector filters on /api/v1/rate/products.
  for (const paramName of ['province', 'district', 'sector'] as const) {
    const param = productsGet?.parameters?.find((p) => p.name === paramName);
    assert.ok(
      param,
      `/products endpoint must declare ${paramName} query parameter`
    );
    assert.equal(param.in, 'query');
    assert.equal(param.schema.type, 'string');
    assert.doesNotMatch(
      param.description,
      /[\u2013\u2014]/,
      `/products ${paramName} parameter description must not contain em/en-dashes`
    );
  }
  const products400Desc = productsGet?.responses['400']?.description ?? '';
  assert.doesNotMatch(products400Desc, /[\u2013\u2014]/);

  // Declare v2 review submission fields (required) and optional comment on POST /api/v1/rate/reviews.
  const reviewsPostOp = spec.paths['/api/v1/rate/reviews']?.post;
  assert.ok(reviewsPostOp, 'POST /api/v1/rate/reviews must exist');
  assert.doesNotMatch(
    reviewsPostOp.summary,
    /5-criteria|5 criteria|[\u2013\u2014]/i,
    'POST /api/v1/rate/reviews summary must not hardcode 5-criteria or use em/en-dashes'
  );
  const reviewsPostVariants = (
    reviewsPostOp.requestBody?.content['application/json']?.schema as
      | {
          oneOf?: Array<{
            title?: string;
            required?: string[];
            properties?: Record<
              string,
              OpenApiPropertyDoc & {
                minLength?: unknown;
                minItems?: unknown;
                maxItems?: unknown;
              }
            >;
          }>;
        }
      | undefined
  )?.oneOf;
  assert.ok(
    Array.isArray(reviewsPostVariants) && reviewsPostVariants.length === 2,
    'POST /api/v1/rate/reviews requestBody must declare v2 and legacy v1 schemas via oneOf'
  );
  const v2PostSchema = reviewsPostVariants.find(
    (s) => s.title === 'ReviewFormV2Request'
  );
  assert.ok(v2PostSchema, 'ReviewFormV2Request variant must exist');
  assert.deepEqual(v2PostSchema.required, [
    'masterProductId',
    'formVersion',
    'criteriaRatings',
    'verdict',
    'pros',
    'cons',
  ]);
  assert.equal(v2PostSchema.required?.includes('comment'), false);
  assert.equal(v2PostSchema.properties?.comment?.minLength, undefined);
  assert.equal(v2PostSchema.properties?.comment?.maxLength, 3000);
  assert.equal(v2PostSchema.properties?.verdict?.minLength, 20);
  assert.equal(v2PostSchema.properties?.verdict?.maxLength, 300);
  assert.equal(v2PostSchema.properties?.pros?.minItems, 1);
  assert.equal(v2PostSchema.properties?.pros?.maxItems, 5);
  assert.equal(v2PostSchema.properties?.cons?.minItems, 1);
  assert.equal(v2PostSchema.properties?.cons?.maxItems, 5);
  for (const field of [
    'formVersion',
    'criteriaRatings',
    'verdict',
    'pros',
    'cons',
    'criterionPoints',
    'comment',
  ] as const) {
    assert.ok(
      v2PostSchema.properties && field in v2PostSchema.properties,
      `ReviewFormV2Request schema must declare ${field}`
    );
  }
  const v1PostSchema = reviewsPostVariants.find(
    (s) => s.title === 'LegacyReviewV1Request'
  );
  assert.ok(v1PostSchema, 'LegacyReviewV1Request variant must exist');
  assert.deepEqual(v1PostSchema.required, ['masterProductId', 'comment']);
  assert.equal(v1PostSchema.properties?.comment?.minLength, 15);

  // DOS/Rate#2122: OpenAPI documents v7/v8 category criteria fields and 32-category directory slugs
  // on /api/v1/rate/leaderboard and /api/v1/rate/versus.
  const expectedDirectories = Array.from(
    new Set(
      ALL_CANONICAL_CATEGORY_SLUGS.map(
        (slug) => getCategoryFilterSchema(slug).directorySlug
      )
    )
  );
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 33);
  assert.deepEqual(expectedDirectories, [
    'tech_electronics',
    'services',
    'retail',
    'places',
    'organizations',
  ]);
  const canonicalDirSchema = spec.components.schemas.CanonicalDirectorySlug as {
    type?: unknown;
    enum?: unknown;
  };
  assert.equal(canonicalDirSchema?.type, 'string');
  assert.deepEqual(canonicalDirSchema?.enum, expectedDirectories);

  const leaderboard200 = leaderboardGet.responses['200']?.content?.[
    'application/json'
  ]?.schema as {
    properties?: Record<string, unknown> & {
      data?: {
        properties?: Record<
          string,
          OpenApiPropertyDoc & {
            enum?: unknown;
            items?: { properties?: Record<string, OpenApiPropertyDoc> };
          }
        >;
      };
    };
  };
  const leaderboardDataProps = leaderboard200?.properties?.data?.properties;
  assert.ok(leaderboardDataProps, 'leaderboard data properties must exist');
  assert.deepEqual(leaderboardDataProps.directory?.enum, [
    ...expectedDirectories,
    'all',
  ]);
  assert.deepEqual(leaderboardDataProps.category_criteria_keys?.type, [
    'array',
    'null',
  ]);
  const leaderboardItemProps = leaderboardDataProps.items?.items?.properties;
  assert.ok(leaderboardItemProps, 'leaderboard item properties must exist');
  assert.equal(leaderboardItemProps.category_criteria_keys?.type, 'array');
  assert.equal(leaderboardItemProps.category_criteria_scores?.type, 'object');
  assert.ok(
    'category_criteria_keys' in (leaderboard200?.properties ?? {}),
    'leaderboard top-level mirror must include category_criteria_keys'
  );

  const versusGet = spec.paths['/api/v1/rate/versus']?.get;
  assert.ok(versusGet, 'GET /api/v1/rate/versus must exist');
  assert.doesNotMatch(versusGet.summary, /[\u2013\u2014]/);
  assert.doesNotMatch(versusGet.description, /[\u2013\u2014]/);
  const versus200Props = (
    versusGet.responses['200']?.content?.['application/json']?.schema as {
      properties?: Record<
        string,
        OpenApiPropertyDoc & {
          enum?: unknown;
          items?: { properties?: Record<string, OpenApiPropertyDoc> };
        }
      >;
    }
  )?.properties;
  assert.ok(versus200Props, 'versus 200 response properties must exist');
  assert.deepEqual(versus200Props.directory?.enum, expectedDirectories);
  assert.equal(versus200Props.category_criteria_keys?.type, 'array');
  assert.equal(versus200Props.category_criteria_head_to_head?.type, 'array');
  const catH2HProps =
    versus200Props.category_criteria_head_to_head?.items?.properties;
  assert.ok(
    catH2HProps,
    'category_criteria_head_to_head item properties must exist'
  );
  assert.equal(catH2HProps.weight_pct?.type, 'number');
  assert.equal(catH2HProps.label?.type, 'object');
  assert.equal(
    versus200Props.product_a?.properties?.category_criteria_scores?.type,
    'object'
  );
  assert.equal(
    versus200Props.product_b?.properties?.category_criteria_scores?.type,
    'object'
  );

  console.warn(
    '✅ OpenAPI ReviewItem schema & endpoint references suite passed (#2041, #2080, #2095, #2122)'
  );
}

main();
