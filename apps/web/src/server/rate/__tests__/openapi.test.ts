import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface OpenApiPropertyDoc {
  type?: unknown;
  format?: unknown;
  maxLength?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  enum?: unknown;
  description?: unknown;
  $ref?: unknown;
  items?: {
    $ref?: unknown;
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  properties?: Record<string, OpenApiPropertyDoc>;
}

function collectApiV1RateRoutes(
  dir: string,
  baseRoute = '/api/v1/rate'
): Array<{ apiPath: string; methods: string[] }> {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: Array<{ apiPath: string; methods: string[] }> = [];
  for (const entry of entries) {
    if (entry.name === '__tests__') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const segment = entry.name.replace(/^\[([^\]]+)\]$/, '{$1}');
      results.push(
        ...collectApiV1RateRoutes(fullPath, `${baseRoute}/${segment}`)
      );
      continue;
    }
    if (entry.isFile() && entry.name === 'route.ts') {
      const source = fs.readFileSync(fullPath, 'utf8');
      const methods: string[] = [];
      for (const match of source.matchAll(
        /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g
      )) {
        const method = match[1]?.toLowerCase();
        if (method && !methods.includes(method)) {
          methods.push(method);
        }
      }
      results.push({ apiPath: baseRoute, methods });
    }
  }
  return results.sort((a, b) =>
    a.apiPath < b.apiPath ? -1 : a.apiPath > b.apiPath ? 1 : 0
  );
}

// DOS/Rate#2041: OpenAPI ReviewItem schema documents edited_at, seller_reply,
// and seller_reply_at, and review endpoints reference ReviewItem cleanly.
async function main() {
  const { parseAiDigestMinTrustStrict } = await import('@/lib/ai-digest');
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const { toReviewItem } = await import('@/server/rate/review-v2');
  const { getCategoryFilterSchema } = await import('@/lib/category-filters');
  const {
    ALL_CANONICAL_CATEGORY_SLUGS,
    isOrganizationCategorySlug,
    isPlaceCategorySlug,
  } = await import('@/lib/rate-domain');
  const {
    BANK_TYPE_CODES,
    EXTENSION_EXTRACTOR_SOURCES,
    EXTENSION_MARKETPLACES,
    EXTENSION_OBSERVATION_LIMITS,
    EXTENSION_STOCK_STATES,
  } = await import('@repo/shared-data/rules');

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

  // DOS/Rate#2126 & #2182: OpenAPI documents province, district, sector, and bankType filters on /api/v1/rate/products.
  for (const paramName of [
    'province',
    'district',
    'sector',
    'bankType',
  ] as const) {
    const param = productsGet?.parameters?.find((p) => p.name === paramName);
    assert.ok(
      param,
      `/products endpoint must declare ${paramName} query parameter`
    );
    assert.equal(param.in, 'query');
    assert.equal(param.schema.type, 'string');
    if (paramName === 'bankType') {
      assert.deepEqual(param.schema.enum, [...BANK_TYPE_CODES]);
    }
    assert.doesNotMatch(
      param.description,
      /[\u2013\u2014]/,
      `/products ${paramName} parameter description must not contain em/en-dashes`
    );
  }
  const products400Desc = productsGet?.responses['400']?.description ?? '';
  assert.doesNotMatch(products400Desc, /[\u2013\u2014]/);

  // DOS/Rate#2182: /api/v1/rate/chains/{slug}/branches documents both chains and banks slugs.
  const chainBranchesGet =
    spec.paths['/api/v1/rate/chains/{slug}/branches']?.get;
  assert.ok(
    chainBranchesGet,
    'GET /api/v1/rate/chains/{slug}/branches must exist'
  );
  assert.match(chainBranchesGet.description, /`chains`/);
  assert.match(chainBranchesGet.description, /`banks`/);
  assert.match(chainBranchesGet.description, /display_name/);
  const chainSlugParam = chainBranchesGet.parameters?.find(
    (p) => p.name === 'slug'
  );
  assert.match(chainSlugParam?.description ?? '', /`chains` or `banks`/);
  assert.match(
    chainBranchesGet.responses['200']?.description ?? '',
    /chain\.category_slug/
  );
  const chainBranches200 = chainBranchesGet.responses['200'];
  assert.ok(chainBranches200?.headers?.['Cache-Control']);
  const chainBranches200Schema = chainBranches200?.content?.['application/json']
    ?.schema as {
    required?: string[];
    properties?: {
      ok?: OpenApiPropertyDoc;
      chain?: {
        required?: string[];
        properties?: Record<string, OpenApiPropertyDoc>;
      };
      data?: OpenApiPropertyDoc;
    };
  };
  assert.deepEqual(chainBranches200Schema?.required, ['ok', 'chain', 'data']);
  assert.equal(chainBranches200Schema?.properties?.ok?.type, 'boolean');
  assert.deepEqual(chainBranches200Schema?.properties?.chain?.required, [
    'id',
    'slug',
    'name',
    'category_slug',
  ]);
  assert.equal(
    chainBranches200Schema?.properties?.chain?.properties?.id?.format,
    'uuid'
  );
  assert.equal(
    chainBranches200Schema?.properties?.chain?.properties?.slug?.type,
    'string'
  );
  assert.equal(
    chainBranches200Schema?.properties?.chain?.properties?.name?.type,
    'string'
  );
  assert.equal(
    chainBranches200Schema?.properties?.chain?.properties?.display_name?.type,
    'string'
  );
  assert.deepEqual(
    chainBranches200Schema?.properties?.chain?.properties?.category_slug?.enum,
    ['chains', 'banks']
  );
  assert.equal(
    chainBranches200Schema?.properties?.data?.$ref,
    '#/components/schemas/ChainBranchesPayload'
  );
  const chainBranchesPayloadSchema = spec.components.schemas
    .ChainBranchesPayload as {
    required?: string[];
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  assert.deepEqual(chainBranchesPayloadSchema?.required, [
    'total',
    'filtered_total',
    'limit',
    'offset',
    'provinces',
    'districts',
    'branches',
  ]);
  assert.equal(
    chainBranchesPayloadSchema?.properties?.branches?.items?.$ref,
    '#/components/schemas/ChainBranchSummary'
  );
  const chainBranchSummarySchema = spec.components.schemas
    .ChainBranchSummary as {
    required?: string[];
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  assert.ok(chainBranchSummarySchema?.required?.includes('item_id'));
  assert.equal(
    chainBranchSummarySchema?.properties?.display_name?.type,
    'string'
  );
  assert.ok(chainBranchSummarySchema?.properties?.rating_score);
  assert.ok(chainBranchSummarySchema?.properties?.expert_rating);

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
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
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

  // DOS/Rate#2173: Full OpenAPI parity across all /api/v1/rate/* routes,
  // zero em/en-dashes, 19 /deals categories, PCT support, and 5-star rating docs.
  assert.doesNotMatch(
    JSON.stringify(spec),
    /[\u2013\u2014]/,
    'OpenAPI spec must not contain literal em-dashes or en-dashes anywhere'
  );

  const apiV1RateDir = fileURLToPath(
    new URL('../../../app/api/v1/rate', import.meta.url)
  );
  const discoveredRoutes = collectApiV1RateRoutes(apiV1RateDir);
  assert.ok(
    discoveredRoutes.length >= 29,
    `Expected at least 29 /api/v1/rate routes, found ${discoveredRoutes.length}`
  );
  const documentedV1RatePaths = Object.keys(spec.paths)
    .filter((p) => p.startsWith('/api/v1/rate/'))
    .sort();
  assert.deepEqual(
    documentedV1RatePaths,
    discoveredRoutes.map((r) => r.apiPath),
    'Documented /api/v1/rate/* paths must match actual route.ts files 1:1'
  );
  for (const { apiPath, methods } of discoveredRoutes) {
    const pathEntry = spec.paths[apiPath];
    assert.ok(pathEntry, `Missing spec.paths entry for ${apiPath}`);
    for (const method of methods) {
      assert.ok(
        pathEntry[method],
        `Missing HTTP method ${method.toUpperCase()} for ${apiPath}`
      );
    }
  }

  // 1. /api/v1/rate/og
  const ogGet = spec.paths['/api/v1/rate/og']?.get;
  assert.ok(ogGet, 'GET /api/v1/rate/og must exist');
  assert.equal(ogGet.operationId, 'getOgTruthCard');
  const ogParamNames = new Set((ogGet.parameters ?? []).map((p) => p.name));
  for (const paramName of [
    'type',
    'slug',
    'variant',
    'versus',
    'items',
    'officialOnly',
    'minTrust',
    'maxStores',
    'shippingVnd',
    'locale',
    'format',
    'download',
  ]) {
    assert.ok(ogParamNames.has(paramName), `/og must declare ${paramName}`);
  }
  const ogTypeParam = ogGet.parameters?.find((p) => p.name === 'type');
  assert.equal(ogTypeParam?.required, true);
  assert.deepEqual(ogTypeParam?.schema.enum, [
    'product',
    'versus',
    'deals',
    'combo',
    'business',
  ]);
  const ogItemsParam = ogGet.parameters?.find((p) => p.name === 'items');
  assert.doesNotMatch(
    ogItemsParam?.description ?? '',
    /@variant_key|@/,
    '/og items description must not claim @variant_key pin support'
  );
  const og200 = ogGet.responses['200'];
  assert.equal(
    og200?.content?.['image/png']?.schema?.format,
    'binary',
    '/og 200 response must declare image/png binary content'
  );
  assert.ok(og200?.headers?.['Cache-Control']);
  assert.ok(og200?.headers?.['Content-Disposition']);
  assert.ok(og200?.headers?.['X-Content-Type-Options']);
  assert.ok(
    og200?.headers?.['X-Rate-Data-Freshness'],
    '/og 200 must document X-Rate-Data-Freshness'
  );
  assert.ok(ogGet.responses['400']);
  assert.equal(
    ogGet.responses['400']?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    '/og 400 must document X-Rate-Data-Freshness: unknown'
  );
  assert.ok(ogGet.responses['404']);
  assert.equal(
    ogGet.responses['404']?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    '/og 404 must document X-Rate-Data-Freshness: unknown'
  );
  assert.ok(ogGet.responses['429']?.headers?.['Retry-After']);
  assert.equal(
    ogGet.responses['429']?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    '/og 429 must document X-Rate-Data-Freshness: unknown'
  );
  assert.equal(
    ogGet.responses['429']?.headers?.['Access-Control-Expose-Headers']?.schema
      ?.example,
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
    '/og 429 must expose X-Rate-Data-Freshness in Access-Control-Expose-Headers'
  );
  assert.match(
    ogGet.responses['429']?.description ?? '',
    /X-Rate-Data-Freshness: unknown/,
    '/og 429 description must document X-Rate-Data-Freshness: unknown'
  );
  assert.match(
    ogGet.description ?? '',
    /X-Rate-Data-Freshness/,
    '/og description must document X-Rate-Data-Freshness on 429'
  );
  assert.ok(ogGet.responses['500']);
  assert.equal(
    ogGet.responses['500']?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    '/og 500 must document X-Rate-Data-Freshness: unknown'
  );
  assert.equal(
    ogGet.responses['503']?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    '/og 503 must document X-Rate-Data-Freshness: unknown'
  );

  // 2. /api/v1/rate/item-size/{slug}
  const itemSizeGet = spec.paths['/api/v1/rate/item-size/{slug}']?.get;
  assert.ok(itemSizeGet, 'GET /api/v1/rate/item-size/{slug} must exist');
  assert.equal(itemSizeGet.operationId, 'getItemSizePanel');
  const itemSizeSlugParam = itemSizeGet.parameters?.find(
    (p) => p.name === 'slug'
  );
  assert.equal(itemSizeSlugParam?.in, 'path');
  assert.equal(itemSizeSlugParam?.required, true);
  assert.equal(itemSizeSlugParam?.schema.maxLength, 120);
  const itemSize200 = itemSizeGet.responses['200'];
  assert.ok(itemSize200?.headers?.['Cache-Control']);
  const itemSize200DataRef = (
    itemSize200?.content?.['application/json']?.schema as {
      properties?: { data?: OpenApiPropertyDoc };
    }
  )?.properties?.data?.$ref;
  assert.equal(itemSize200DataRef, '#/components/schemas/ItemSizePanelData');
  assert.ok(itemSizeGet.responses['400']);
  assert.ok(itemSizeGet.responses['404']);
  assert.ok(itemSizeGet.responses['500']);
  const itemSizePanelSchema = spec.components.schemas.ItemSizePanelData as {
    required?: string[];
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  assert.deepEqual(itemSizePanelSchema.required, [
    'product',
    'offers',
    'priceHistory',
    'radarSignal',
    'stats',
    'saleState',
    'saleStateKey',
  ]);

  // 3. /api/v1/rate/extension/observation
  const observationPost =
    spec.paths['/api/v1/rate/extension/observation']?.post;
  assert.ok(
    observationPost,
    'POST /api/v1/rate/extension/observation must exist'
  );
  assert.equal(observationPost.operationId, 'submitExtensionObservation');
  const obsBodySchema = observationPost.requestBody?.content['application/json']
    ?.schema as {
    required?: string[];
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  assert.deepEqual(obsBodySchema.required, ['submitterId', 'observation']);
  assert.equal(
    obsBodySchema.properties?.observation?.$ref,
    '#/components/schemas/ExtensionObservationV1'
  );
  for (const statusCode of [
    '200',
    '400',
    '403',
    '404',
    '413',
    '415',
    '429',
    '502',
    '503',
  ]) {
    assert.ok(
      observationPost.responses[statusCode],
      `/extension/observation must document ${statusCode}`
    );
  }
  const obsV1Schema = spec.components.schemas.ExtensionObservationV1 as {
    additionalProperties?: unknown;
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  assert.equal(obsV1Schema.additionalProperties, false);
  assert.equal(
    obsV1Schema.properties?.listing_url?.maxLength,
    EXTENSION_OBSERVATION_LIMITS.urlMax
  );
  assert.equal(
    obsV1Schema.properties?.price_vnd?.minimum,
    EXTENSION_OBSERVATION_LIMITS.priceMin
  );
  assert.equal(
    obsV1Schema.properties?.price_vnd?.maximum,
    EXTENSION_OBSERVATION_LIMITS.priceMax
  );
  assert.deepEqual(obsV1Schema.properties?.stock_state?.enum, [
    ...EXTENSION_STOCK_STATES,
  ]);
  assert.deepEqual(
    obsV1Schema.properties?.extractor?.properties?.source?.enum,
    [...EXTENSION_EXTRACTOR_SOURCES]
  );

  // 4. /api/v1/rate/extension/submitter (POST + DELETE)
  const submitterPath = spec.paths['/api/v1/rate/extension/submitter'];
  assert.ok(
    submitterPath?.post,
    'POST /api/v1/rate/extension/submitter exists'
  );
  assert.ok(
    submitterPath?.delete,
    'DELETE /api/v1/rate/extension/submitter exists'
  );
  assert.equal(submitterPath.post.operationId, 'registerExtensionSubmitter');
  assert.equal(submitterPath.delete.operationId, 'deleteExtensionSubmitter');
  for (const statusCode of ['200', '403', '404', '429', '502', '503']) {
    assert.ok(
      submitterPath.post.responses[statusCode],
      `POST /extension/submitter must document ${statusCode}`
    );
  }
  for (const statusCode of [
    '200',
    '400',
    '403',
    '404',
    '413',
    '415',
    '429',
    '502',
    '503',
  ]) {
    assert.ok(
      submitterPath.delete.responses[statusCode],
      `DELETE /extension/submitter must document ${statusCode}`
    );
  }

  // 5. /api/v1/rate/deals: all 19 deal-eligible categories
  const dealsGet = spec.paths['/api/v1/rate/deals']?.get;
  assert.ok(dealsGet, 'GET /api/v1/rate/deals must exist');
  const expectedDealCategories = ALL_CANONICAL_CATEGORY_SLUGS.filter(
    (slug) => !isPlaceCategorySlug(slug) && !isOrganizationCategorySlug(slug)
  );
  assert.equal(expectedDealCategories.length, 19);
  const dealsCatParam = dealsGet.parameters?.find((p) => p.name === 'category');
  assert.deepEqual(dealsCatParam?.schema.enum, [
    ...expectedDealCategories,
    'all',
  ]);
  assert.doesNotMatch(
    dealsCatParam?.description ?? '',
    /`smartphones`, `tablets`, `laptops`, `smartwatches`, `earbuds`, or `all`/
  );
  assert.match(dealsCatParam?.description ?? '', /\b19\b/);
  const deals200DataProps = (
    dealsGet.responses['200']?.content?.['application/json']?.schema as {
      properties?: { data?: OpenApiPropertyDoc };
    }
  )?.properties?.data?.properties;
  assert.ok(deals200DataProps, '/deals 200 data properties must exist');
  assert.deepEqual(deals200DataProps.categoryFilter?.enum, [
    ...ALL_CANONICAL_CATEGORY_SLUGS,
    'all',
  ]);
  assert.ok(dealsGet.responses['400']);
  assert.ok(dealsGet.responses['500']);
  assert.ok(dealsGet.responses['503']);

  // 6. /api/v1/rate/extension/lookup & /api/v1/rate/inspect currency/category
  const extLookupGet = spec.paths['/api/v1/rate/extension/lookup']?.get;
  assert.ok(extLookupGet, 'GET /api/v1/rate/extension/lookup must exist');
  const extCatParam = extLookupGet.parameters?.find(
    (p) => p.name === 'category'
  );
  const extCatAliasParam = extLookupGet.parameters?.find(
    (p) => p.name === 'categorySlug'
  );
  const extCurrencyParam = extLookupGet.parameters?.find(
    (p) => p.name === 'currency'
  );
  assert.deepEqual(extCatParam?.schema.enum, [...ALL_CANONICAL_CATEGORY_SLUGS]);
  assert.deepEqual(extCatAliasParam?.schema.enum, [
    ...ALL_CANONICAL_CATEGORY_SLUGS,
  ]);
  assert.deepEqual(extCurrencyParam?.schema.enum, ['VND', 'PCT']);
  const extLookupDataProps = (
    extLookupGet.responses['200']?.content?.['application/json']?.schema as {
      properties?: { data?: OpenApiPropertyDoc };
    }
  )?.properties?.data?.properties;
  assert.deepEqual(extLookupDataProps?.currency?.enum, ['VND', 'PCT']);
  assert.deepEqual(extLookupDataProps?.categorySlug?.enum, [
    ...ALL_CANONICAL_CATEGORY_SLUGS,
    null,
  ]);
  assert.deepEqual(extLookupDataProps?.priceAssessment?.type, [
    'object',
    'null',
  ]);
  assert.deepEqual(
    extLookupDataProps?.priceAssessment?.properties?.currency?.enum,
    ['VND', 'PCT']
  );
  assert.ok(extLookupDataProps?.masterProduct?.properties?.rating_score_5);
  assert.ok(extLookupGet.responses['500']);

  const inspectGet = spec.paths['/api/v1/rate/inspect']?.get;
  assert.deepEqual(
    inspectGet?.parameters?.find((p) => p.name === 'currency')?.schema.enum,
    ['VND', 'PCT']
  );

  // 7. /api/v1/rate/products, /products/{slug}, /compare PCT & 5-star rating docs
  assert.match(productsGet?.description ?? '', /\bPCT\b/);
  const productsItemProps = (
    productsGet?.responses['200']?.content?.['application/json']?.schema as {
      properties?: {
        data?: { items?: { properties?: Record<string, OpenApiPropertyDoc> } };
      };
    }
  )?.properties?.data?.items?.properties;
  assert.ok(productsItemProps?.rating_score_5);
  assert.ok(productsItemProps?.min_price);
  assert.ok(productsItemProps?.max_price);
  assert.deepEqual(
    productsItemProps?.metadata?.properties?.price_currency?.enum,
    ['VND', 'PCT']
  );

  const productDetailProps = productDetail200?.properties?.data?.properties;
  assert.ok(productDetailProps?.product?.properties?.rating_score_5);

  const compareItemProps = (
    spec.paths['/api/v1/rate/compare']?.get?.responses['200']?.content?.[
      'application/json'
    ]?.schema as {
      properties?: {
        data?: { items?: { properties?: Record<string, OpenApiPropertyDoc> } };
      };
    }
  )?.properties?.data?.items?.properties;
  assert.ok(compareItemProps?.rating_score_5);

  const merchantOfferProps = (
    spec.components.schemas.MerchantOffer as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.deepEqual(merchantOfferProps?.currency?.enum, ['VND', 'PCT']);

  // 8. DOS/Rate#2444 & #2456: Optional locale query param & additive display_name schema fields across v1 endpoints
  for (const apiPath of [
    '/api/v1/rate/products',
    '/api/v1/rate/products/{slug}',
    '/api/v1/rate/item-size/{slug}',
    '/api/v1/rate/compare',
    '/api/v1/rate/deals',
    '/api/v1/rate/leaderboard',
    '/api/v1/rate/stats',
    '/api/v1/rate/versus',
    '/api/v1/rate/watchlist',
    '/api/v1/rate/combo-cart',
    '/api/v1/rate/merchants/{id}',
    '/api/v1/rate/lookup',
    '/api/v1/rate/inspect',
    '/api/v1/rate/extension/lookup',
    '/api/v1/rate/chains/{slug}/branches',
  ] as const) {
    const op = spec.paths[apiPath]?.get;
    assert.ok(op, `GET ${apiPath} must exist`);
    const localeParam = op.parameters?.find((p) => p.name === 'locale');
    assert.ok(localeParam, `${apiPath} must declare optional locale parameter`);
    assert.equal(localeParam.in, 'query');
    assert.notEqual(localeParam.required, true);
    assert.deepEqual(localeParam.schema.enum, ['vi', 'en']);
    assert.equal(localeParam.schema.default, 'vi');
  }

  const statsGet = spec.paths['/api/v1/rate/stats']?.get;
  assert.ok(statsGet, 'GET /api/v1/rate/stats must exist');
  assert.match(statsGet.description, /product_display_name/);
  assert.match(statsGet.description, /recentReviewsSample/);
  assert.doesNotMatch(statsGet.description, /[\u2013\u2014]/);
  const statsLocaleParam = statsGet.parameters?.find(
    (p) => p.name === 'locale'
  );
  assert.ok(statsLocaleParam, '/api/v1/rate/stats must declare locale param');
  assert.match(statsLocaleParam.description, /product_display_name/);
  assert.doesNotMatch(statsLocaleParam.description, /[\u2013\u2014]/);

  assert.equal(productsItemProps?.display_name?.type, 'string');
  assert.equal(
    productDetailProps?.product?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    itemSizePanelSchema.properties?.product?.properties?.display_name?.type,
    'string'
  );
  assert.equal(compareItemProps?.display_name?.type, 'string');
  assert.equal(leaderboardItemProps?.display_name?.type, 'string');
  assert.equal(
    versus200Props.overall_winner?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    versus200Props.product_a?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    versus200Props.product_b?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    extLookupDataProps?.masterProduct?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    deals200DataProps.genuineDeals?.items?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    deals200DataProps.fakeSaleTraps?.items?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    deals200DataProps.priceSpreadLeaders?.items?.properties?.display_name?.type,
    'string'
  );
  const watchlistItemProps = (
    spec.components.schemas.WatchlistItem as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.equal(watchlistItemProps?.display_name?.type, 'string');
  const inspectionResultProps = (
    spec.components.schemas.InspectionResult as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.equal(
    inspectionResultProps?.masterProduct?.properties?.display_name?.type,
    'string'
  );
  assert.equal(
    inspectionResultProps?.suggestions?.items?.properties?.display_name?.type,
    'string'
  );

  const merchantById200Data = spec.paths['/api/v1/rate/merchants/{id}']?.get
    ?.responses['200']?.content?.['application/json']?.schema as
    | {
        properties?: {
          data?: {
            allOf?: Array<{
              $ref?: string;
              properties?: {
                listings?: OpenApiPropertyDoc;
              };
            }>;
          };
        };
      }
    | undefined;
  const merchantListingsBranch =
    merchantById200Data?.properties?.data?.allOf?.find((branch) =>
      Boolean(branch.properties?.listings)
    );
  const merchantMasterProps =
    merchantListingsBranch?.properties?.listings?.items?.properties
      ?.master_product?.properties;
  assert.ok(
    merchantMasterProps,
    '/api/v1/rate/merchants/{id} listings[].master_product properties must exist'
  );
  assert.deepEqual(
    merchantListingsBranch?.properties?.listings?.items?.properties
      ?.master_product?.type,
    ['object', 'null']
  );
  assert.equal(merchantMasterProps.name?.type, 'string');
  assert.equal(merchantMasterProps.display_name?.type, 'string');
  assert.equal(merchantMasterProps.display_names?.type, 'object');
  assert.equal(merchantMasterProps.slug?.type, 'string');
  assert.equal(merchantMasterProps.brand?.type, 'string');
  assert.equal(merchantMasterProps.category_slug?.type, 'string');
  assert.equal(merchantMasterProps.market_min_price?.type, 'number');
  assert.equal(merchantMasterProps.market_max_price?.type, 'number');
  assert.equal(merchantMasterProps.merchant_count?.type, 'integer');

  const merchantByIdGet = spec.paths['/api/v1/rate/merchants/{id}']?.get;
  assert.ok(merchantByIdGet, 'GET /api/v1/rate/merchants/{id} must exist');
  assert.match(merchantByIdGet.description, /\?locale=vi\|en/);
  assert.match(merchantByIdGet.description, /listings\[\]\.master_product/);
  assert.match(merchantByIdGet.description, /display_name/);
  assert.match(merchantByIdGet.description, /recent_reviews\[\]/);
  assert.match(merchantByIdGet.description, /product_display_name/);
  assert.match(merchantByIdGet.description, /product_title/);
  assert.doesNotMatch(merchantByIdGet.description, /[\u2013\u2014]/);
  const merchantLocaleParam = merchantByIdGet.parameters?.find(
    (p) => p.name === 'locale'
  );
  assert.ok(
    merchantLocaleParam,
    '/api/v1/rate/merchants/{id} must declare locale param'
  );
  assert.match(merchantLocaleParam.description, /listings\[\]\.master_product/);
  assert.match(merchantLocaleParam.description, /display_name/);
  assert.match(merchantLocaleParam.description, /recent_reviews\[\]/);
  assert.match(merchantLocaleParam.description, /product_display_name/);
  assert.match(merchantLocaleParam.description, /product_title/);
  assert.doesNotMatch(merchantLocaleParam.description, /[\u2013\u2014]/);
  const merchant200Desc = merchantByIdGet.responses['200']?.description ?? '';
  assert.match(merchant200Desc, /display_name/);
  assert.match(merchant200Desc, /product_display_name/);
  assert.match(merchant200Desc, /recent_reviews/);
  assert.doesNotMatch(merchant200Desc, /[\u2013\u2014]/);

  // 9. DOS/Rate#2456: /api/v1/rate/combo-cart OpenAPI schema and runtime #2451 parity
  const comboCartGet = spec.paths['/api/v1/rate/combo-cart']?.get;
  assert.ok(comboCartGet, 'GET /api/v1/rate/combo-cart must exist');
  const comboCart200DataProps = (
    comboCartGet.responses['200']?.content?.['application/json']?.schema as {
      properties?: { data?: OpenApiPropertyDoc };
    }
  )?.properties?.data?.properties;
  assert.ok(
    comboCart200DataProps,
    '/combo-cart 200 data properties must exist'
  );
  assert.equal(comboCart200DataProps.query?.properties?.locale?.type, 'string');
  assert.deepEqual(comboCart200DataProps.query?.properties?.locale?.enum, [
    'vi',
    'en',
  ]);
  assert.equal(
    comboCart200DataProps.items?.items?.properties?.display_name?.type,
    'string'
  );
  const comboAllocProps = (
    spec.components.schemas.ComboCartSelectedAllocation as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.equal(comboAllocProps?.display_name?.type, 'string');
  const comboPlanProps = (
    spec.components.schemas.ComboCartPlan as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.equal(
    comboPlanProps?.allocations?.items?.$ref,
    '#/components/schemas/ComboCartSelectedAllocation'
  );
  assert.equal(
    comboPlanProps?.storeGroups?.items?.$ref,
    '#/components/schemas/ComboCartStoreGroup'
  );
  const comboStoreGroupProps = (
    spec.components.schemas.ComboCartStoreGroup as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.equal(
    comboStoreGroupProps?.items?.items?.$ref,
    '#/components/schemas/ComboCartSelectedAllocation'
  );

  const { executeComboCartOptimization } =
    await import('@/server/rate/combo-cart');
  const { formatProductDisplayTitle } =
    await import('@/lib/product-display-title');
  const comboTvA = {
    id: '11111111-1111-4111-8111-111111112456',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    status: 'published',
    min_price: 25_000_000,
    max_price: 26_000_000,
    merchant_count: 1,
    screen_size_inch: 65,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    key_specs: {},
  };
  const comboTvB = {
    id: '22222222-2222-4222-8222-222222222456',
    slug: 'lg-oled55c4psa',
    name: 'LG OLED55C4PSA',
    brand: 'LG',
    model: 'OLED55C4PSA',
    status: 'published',
    min_price: 29_000_000,
    max_price: 30_000_000,
    merchant_count: 1,
    screen_size_inch: 55,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'OLED',
        resolution: '4K',
        screen_size_inch: 55,
      },
    },
    key_specs: {},
  };
  const comboResult = await executeComboCartOptimization(
    {
      items: [comboTvA.slug, comboTvB.slug],
      locale: 'en',
    },
    {
      resolveWatchlistSlug: async () => null,
      getCachedMasterProductBySlug: async (slug) =>
        slug === comboTvA.slug
          ? (comboTvA as never)
          : slug === comboTvB.slug
            ? (comboTvB as never)
            : null,
      getMasterProductOffersBatch: async () =>
        new Map([
          [
            comboTvA.id,
            [
              {
                id: 'offer-2456-a',
                platform: 'dienmayxanh',
                title: comboTvA.name,
                price_current: 25_000_000,
                price_original: null,
                url: 'https://www.dienmayxanh.com/tivi/a',
                availability: 'in_stock',
                merchant: {
                  id: 'm-2456',
                  name: 'Dien May Xanh',
                  platform: 'dienmayxanh',
                  is_official: true,
                  risk_score: 5,
                  dosafe_risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                },
              } as never,
            ],
          ],
          [
            comboTvB.id,
            [
              {
                id: 'offer-2456-b',
                platform: 'dienmayxanh',
                title: comboTvB.name,
                price_current: 29_000_000,
                price_original: null,
                url: 'https://www.dienmayxanh.com/tivi/b',
                availability: 'in_stock',
                merchant: {
                  id: 'm-2456',
                  name: 'Dien May Xanh',
                  platform: 'dienmayxanh',
                  is_official: true,
                  risk_score: 5,
                  dosafe_risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                },
              } as never,
            ],
          ],
        ]),
      getCachedMerchantProfileById: async () => ({ listings: [] }),
      getCachedCategorySlugById: async () => new Map(),
    }
  );
  assert.equal(comboResult.ok, true);
  if (comboResult.ok) {
    assert.equal(comboResult.data.query.locale, 'en');
    const expectedA = formatProductDisplayTitle(comboTvA, 'en');
    const expectedB = formatProductDisplayTitle(comboTvB, 'en');
    assert.equal(comboResult.data.items[0]?.name, comboTvA.name);
    assert.equal(comboResult.data.items[0]?.display_name, expectedA);
    assert.equal(comboResult.data.items[1]?.name, comboTvB.name);
    assert.equal(comboResult.data.items[1]?.display_name, expectedB);
    assert.ok(comboResult.data.singleStoreBest);
    assert.equal(
      comboResult.data.singleStoreBest.allocations[0]?.display_name,
      expectedA
    );
    assert.equal(
      comboResult.data.singleStoreBest.storeGroups[0]?.items[0]?.display_name,
      expectedA
    );
    assert.equal(
      comboResult.data.singleStoreBest.storeGroups[0]?.items[1]?.display_name,
      expectedB
    );
  }

  // 10. DOS/Rate#2547: MerchantRecentReviewItem, RecentReviewSampleItem, and PlatformStatsPayload schemas
  const resolveComponentRef = (ref: unknown) => {
    assert.equal(typeof ref, 'string');
    const prefix = '#/components/schemas/';
    assert.ok(
      (ref as string).startsWith(prefix),
      `Expected component $ref starting with ${prefix}, got ${String(ref)}`
    );
    const schemaName = (ref as string).slice(prefix.length);
    const resolved = spec.components.schemas[schemaName];
    assert.ok(resolved, `Missing referenced component schema ${schemaName}`);
    return resolved as {
      type?: unknown;
      additionalProperties?: unknown;
      required?: string[];
      properties?: Record<string, OpenApiPropertyDoc>;
    };
  };

  const merchantById200ReviewsRef = (
    merchantListingsBranch?.properties as
      { recent_reviews?: OpenApiPropertyDoc } | undefined
  )?.recent_reviews?.items?.$ref;
  assert.equal(
    merchantById200ReviewsRef,
    '#/components/schemas/MerchantRecentReviewItem'
  );
  const merchantRecentReviewSchema = resolveComponentRef(
    merchantById200ReviewsRef
  );
  assert.equal(merchantRecentReviewSchema.type, 'object');
  assert.equal(merchantRecentReviewSchema.additionalProperties, true);
  assert.ok(
    merchantRecentReviewSchema.required?.includes('product_title'),
    'MerchantRecentReviewItem must require product_title'
  );
  assert.ok(
    merchantRecentReviewSchema.required?.includes('product_display_name'),
    'MerchantRecentReviewItem must require product_display_name'
  );
  const merchantRevProps = merchantRecentReviewSchema.properties ?? {};
  assert.equal(merchantRevProps.product_id?.type, 'string');
  assert.equal(merchantRevProps.product_id?.format, 'uuid');
  assert.equal(merchantRevProps.product_title?.type, 'string');
  assert.equal(merchantRevProps.product_display_name?.type, 'string');
  assert.equal(merchantRevProps.product_display_names?.type, 'object');
  assert.deepEqual(merchantRevProps.master_slug?.type, ['string', 'null']);
  assert.deepEqual(merchantRevProps.master_category_slug?.type, [
    'string',
    'null',
  ]);
  assert.equal(merchantRevProps.helpfulness_weight?.type, 'number');
  assert.equal(merchantRevProps.include_in_rating?.type, 'boolean');
  assert.deepEqual(merchantRevProps.verdict?.enum, [
    'authentic',
    'suspicious',
    'fake',
    'unanalyzed',
    null,
  ]);
  assert.equal(merchantRevProps.flag_category?.type, 'string');
  assert.deepEqual(merchantRevProps.signals?.type, ['object', 'null']);
  assert.deepEqual(merchantRevProps.value_tier?.enum, [
    'basic',
    'complete',
    'excellent',
    null,
  ]);
  assert.equal(merchantRevProps.trust_assessment?.type, 'object');

  const stats200Schema = statsGet.responses['200']?.content?.[
    'application/json'
  ]?.schema as
    | {
        type?: unknown;
        required?: string[];
        properties?: {
          ok?: OpenApiPropertyDoc & { const?: unknown };
          data?: OpenApiPropertyDoc;
        };
      }
    | undefined;
  assert.equal(stats200Schema?.type, 'object');
  assert.deepEqual(stats200Schema?.required, ['ok', 'data']);
  assert.equal(stats200Schema?.properties?.ok?.type, 'boolean');
  assert.equal(stats200Schema?.properties?.ok?.const, true);
  assert.equal(
    stats200Schema?.properties?.data?.$ref,
    '#/components/schemas/PlatformStatsPayload'
  );

  const platformStatsSchema = resolveComponentRef(
    stats200Schema?.properties?.data?.$ref
  );
  assert.equal(platformStatsSchema.type, 'object');
  assert.equal(platformStatsSchema.additionalProperties, true);
  assert.deepEqual(platformStatsSchema.required, [
    'masterProductsCount',
    'listingsCount',
    'merchantsCount',
    'priceObservationsCount',
    'totalReviewsCount',
    'authenticReviewsCount',
    'filteredSeedingCount',
    'authenticRatioPct',
    'categoriesWithCounts',
    'recentReviewsSample',
  ]);
  const statsProps = platformStatsSchema.properties ?? {};
  assert.equal(statsProps.masterProductsCount?.type, 'integer');
  assert.equal(statsProps.authenticRatioPct?.type, 'number');
  assert.equal(statsProps.categoriesWithCounts?.type, 'array');
  const categoryCountItemProps =
    statsProps.categoriesWithCounts?.items?.properties;
  assert.ok(categoryCountItemProps, 'categoriesWithCounts item props required');
  assert.equal(categoryCountItemProps.id?.format, 'uuid');
  assert.equal(categoryCountItemProps.productCount?.type, 'integer');
  assert.equal(categoryCountItemProps.routeHref?.type, 'string');
  assert.equal(statsProps.recentReviewsSample?.type, 'array');
  assert.equal(
    statsProps.recentReviewsSample?.items?.$ref,
    '#/components/schemas/RecentReviewSampleItem'
  );

  const recentSampleSchema = resolveComponentRef(
    statsProps.recentReviewsSample?.items?.$ref
  );
  assert.equal(recentSampleSchema.type, 'object');
  assert.equal(recentSampleSchema.additionalProperties, true);
  assert.ok(
    recentSampleSchema.required?.includes('productTitle'),
    'RecentReviewSampleItem must require productTitle'
  );
  assert.ok(
    recentSampleSchema.required?.includes('product_display_name'),
    'RecentReviewSampleItem must require product_display_name'
  );
  const sampleProps = recentSampleSchema.properties ?? {};
  assert.equal(sampleProps.productTitle?.type, 'string');
  assert.equal(sampleProps.product_display_name?.type, 'string');
  assert.equal(sampleProps.productDisplayNames?.type, 'object');
  assert.deepEqual(sampleProps.masterSlug?.type, ['string', 'null']);
  assert.deepEqual(sampleProps.masterId?.type, ['string', 'null']);
  assert.equal(sampleProps.masterId?.format, 'uuid');
  assert.deepEqual(sampleProps.masterRouteHref?.type, ['string', 'null']);
  assert.equal(sampleProps.helpfulness_weight?.type, 'number');
  assert.equal(sampleProps.include_in_rating?.type, 'boolean');
  assert.deepEqual(sampleProps.verdict?.enum, [
    'authentic',
    'suspicious',
    'fake',
    'unanalyzed',
    null,
  ]);
  assert.deepEqual(sampleProps.signals?.type, ['object', 'null']);
  assert.equal(sampleProps.trust_assessment?.type, 'object');

  for (const schemaName of [
    'MerchantRecentReviewItem',
    'RecentReviewSampleItem',
    'PlatformStatsPayload',
  ] as const) {
    assert.doesNotMatch(
      JSON.stringify(spec.components.schemas[schemaName]),
      /[\u2013\u2014]/,
      `${schemaName} schema must not contain em/en-dashes`
    );
  }

  // 11. DOS/Rate#2552: Strict OpenAPI 3.1.0 (JSON Schema 2020-12) compliance guards
  assert.equal(spec.openapi, '3.1.0');

  const nullablePaths: string[] = [];
  const bareObjectPaths: string[] = [];
  const emptyPropsObjectPaths: string[] = [];
  const arrayWithoutItemsPaths: string[] = [];
  const unresolvedRefPaths: string[] = [];
  const booleanExclusiveBoundPaths: string[] = [];

  const schemaHasType = (typeVal: unknown, target: string): boolean =>
    typeVal === target || (Array.isArray(typeVal) && typeVal.includes(target));

  const walkOpenApiNode = (node: unknown, nodePath: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, index) =>
        walkOpenApiNode(item, `${nodePath}[${index}]`)
      );
      return;
    }
    const obj = node as Record<string, unknown>;
    if ('nullable' in obj) {
      nullablePaths.push(nodePath);
    }
    if (schemaHasType(obj.type, 'object')) {
      const hasStructure =
        'properties' in obj ||
        'additionalProperties' in obj ||
        '$ref' in obj ||
        'anyOf' in obj ||
        'oneOf' in obj ||
        'allOf' in obj;
      if (!hasStructure) {
        bareObjectPaths.push(nodePath);
      }
      if (
        'properties' in obj &&
        obj.properties &&
        typeof obj.properties === 'object' &&
        !Array.isArray(obj.properties) &&
        Object.keys(obj.properties as Record<string, unknown>).length === 0 &&
        !('additionalProperties' in obj)
      ) {
        emptyPropsObjectPaths.push(nodePath);
      }
    }
    if (schemaHasType(obj.type, 'array') && !('items' in obj)) {
      arrayWithoutItemsPaths.push(nodePath);
    }
    if (typeof obj.$ref === 'string') {
      const prefix = '#/components/schemas/';
      if (obj.$ref.startsWith(prefix)) {
        const schemaName = obj.$ref.slice(prefix.length);
        if (!(schemaName in spec.components.schemas)) {
          unresolvedRefPaths.push(`${nodePath} (${obj.$ref})`);
        }
      }
    }
    if (
      typeof obj.exclusiveMinimum === 'boolean' ||
      typeof obj.exclusiveMaximum === 'boolean'
    ) {
      booleanExclusiveBoundPaths.push(nodePath);
    }
    for (const [key, value] of Object.entries(obj)) {
      walkOpenApiNode(value, `${nodePath}.${key}`);
    }
  };

  walkOpenApiNode(spec, 'spec');

  assert.deepEqual(
    nullablePaths,
    [],
    `OpenAPI 3.1.0 forbids nullable keyword; found at: ${nullablePaths.join(', ')}`
  );
  assert.deepEqual(
    bareObjectPaths,
    [],
    `Bare untyped object schemas are forbidden; found at: ${bareObjectPaths.join(', ')}`
  );
  assert.deepEqual(
    emptyPropsObjectPaths,
    [],
    `Empty properties object schemas without additionalProperties are forbidden; found at: ${emptyPropsObjectPaths.join(', ')}`
  );
  assert.deepEqual(
    arrayWithoutItemsPaths,
    [],
    `Array schemas must declare items; found at: ${arrayWithoutItemsPaths.join(', ')}`
  );
  assert.deepEqual(
    unresolvedRefPaths,
    [],
    `All $ref targets must exist in components.schemas; unresolved: ${unresolvedRefPaths.join(', ')}`
  );
  assert.deepEqual(
    booleanExclusiveBoundPaths,
    [],
    `OpenAPI 3.1.0 requires numeric exclusiveMinimum/exclusiveMaximum; found boolean at: ${booleanExclusiveBoundPaths.join(', ')}`
  );

  // Verify newly added OpenAPI 3.1.0 component schemas and endpoint references.
  const expectedNewSchemas = [
    'RateCategoryItem',
    'CategoryDirectoryFacets',
    'VersusPriceComparison',
    'VersusCriteriaWeights',
    'VersusPersonaResult',
    'ExtensionVariantCandidate',
    'ProductLeaderboardStanding',
    'ParsedProductUrl',
    'PriceHistoryPoint',
    'OfferDiscountAnalysis',
    'MasterProductPriceHistorySummary',
    'WatchlistBestOffer',
    'PlatformCapability',
    'MerchantRiskBreakdown',
    'CrossPlatformDealRadarItem',
    'CrossPlatformPriceSpreadItem',
  ] as const;

  for (const schemaName of expectedNewSchemas) {
    const component = spec.components.schemas[schemaName] as
      | {
          type?: unknown;
          properties?: Record<string, OpenApiPropertyDoc>;
        }
      | undefined;
    assert.ok(component, `components.schemas.${schemaName} must exist`);
    assert.equal(component.type, 'object');
    assert.ok(
      component.properties && Object.keys(component.properties).length > 0,
      `components.schemas.${schemaName} must declare non-empty properties`
    );
    assert.doesNotMatch(
      JSON.stringify(component),
      /[\u2013\u2014]/,
      `${schemaName} schema must not contain em/en-dashes`
    );
  }

  const products200Props = (
    productsGet?.responses['200']?.content?.['application/json']?.schema as
      { properties?: Record<string, OpenApiPropertyDoc> } | undefined
  )?.properties;
  assert.equal(
    products200Props?.facets?.$ref,
    '#/components/schemas/CategoryDirectoryFacets'
  );
  assert.equal(
    versus200Props.price_comparison?.$ref,
    '#/components/schemas/VersusPriceComparison'
  );
  assert.equal(
    versus200Props.weights?.$ref,
    '#/components/schemas/VersusCriteriaWeights'
  );
  assert.equal(
    versus200Props.applied_weights?.$ref,
    '#/components/schemas/VersusCriteriaWeights'
  );
  assert.deepEqual(
    (versus200Props.persona_result as { anyOf?: unknown[] } | undefined)?.anyOf,
    [{ $ref: '#/components/schemas/VersusPersonaResult' }, { type: 'null' }]
  );
  assert.deepEqual(
    (extLookupDataProps?.capability as { anyOf?: unknown[] } | undefined)
      ?.anyOf,
    [{ $ref: '#/components/schemas/PlatformCapability' }, { type: 'null' }]
  );
  assert.equal(
    extLookupDataProps?.variantCandidates?.items?.$ref,
    '#/components/schemas/ExtensionVariantCandidate'
  );
  assert.equal(
    extLookupDataProps?.leaderboardStandings?.items?.$ref,
    '#/components/schemas/ProductLeaderboardStanding'
  );
  assert.equal(
    inspectionResultProps?.parsedUrl?.$ref,
    '#/components/schemas/ParsedProductUrl'
  );
  assert.deepEqual(
    (inspectionResultProps?.matchedOffer as { anyOf?: unknown[] } | undefined)
      ?.anyOf,
    [{ $ref: '#/components/schemas/MerchantOffer' }, { type: 'null' }]
  );
  assert.equal(
    inspectionResultProps?.allOffers?.items?.$ref,
    '#/components/schemas/MerchantOffer'
  );
  assert.deepEqual(
    (
      inspectionResultProps?.discountAnalysis as
        { anyOf?: unknown[] } | undefined
    )?.anyOf,
    [{ $ref: '#/components/schemas/OfferDiscountAnalysis' }, { type: 'null' }]
  );
  assert.deepEqual(
    (inspectionResultProps?.priceHistory as { anyOf?: unknown[] } | undefined)
      ?.anyOf,
    [
      { $ref: '#/components/schemas/MasterProductPriceHistorySummary' },
      { type: 'null' },
    ]
  );

  // Verify ExtensionQuarantineIngestPayload and PATCH /reviews/{id} use OpenAPI 3.1.0 type arrays instead of nullable.
  const quarantineProps = (
    spec.components.schemas.ExtensionQuarantineIngestPayload as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  ).properties;
  assert.deepEqual(quarantineProps?.externalShopId?.type, ['string', 'null']);
  assert.deepEqual(quarantineProps?.selectedVariant?.type, ['string', 'null']);
  assert.deepEqual(quarantineProps?.originalPrice?.type, ['integer', 'null']);
  assert.deepEqual(quarantineProps?.ratingStar?.type, ['number', 'null']);
  assert.deepEqual(quarantineProps?.ratingCount?.type, ['integer', 'null']);

  const reviewsPatchProps = spec.paths['/api/v1/rate/reviews/{id}']?.patch
    ?.requestBody?.content['application/json']?.schema?.properties as
    | Record<
        string,
        OpenApiPropertyDoc & { additionalProperties?: OpenApiPropertyDoc }
      >
    | undefined;
  assert.deepEqual(
    reviewsPatchProps?.criteriaRatings?.additionalProperties?.type,
    ['number', 'null']
  );
  assert.deepEqual(reviewsPatchProps?.criterionPoints?.type, [
    'object',
    'null',
  ]);
  assert.deepEqual(reviewsPatchProps?.comment?.type, ['string', 'null']);
  assert.deepEqual(reviewsPatchProps?.variation?.type, ['string', 'null']);

  const markdownGet = spec.paths['/api/v1/rate/markdown']?.get;
  assert.ok(markdownGet, '/api/v1/rate/markdown GET must be documented');
  const markdownDesc = String(markdownGet.description ?? '');
  const markdownPathParamDesc = String(
    (markdownGet.parameters ?? []).find((p) => p.name === 'path')
      ?.description ?? ''
  );
  for (const routeToken of [
    '/businesses',
    '/compare',
    '/inspect',
    '/developers',
    '/faq',
    '/about-us',
    '/privacy-policy',
    '/contact-us',
  ]) {
    assert.ok(
      markdownDesc.includes(routeToken),
      `/api/v1/rate/markdown description must list ${routeToken}`
    );
    assert.ok(
      markdownPathParamDesc.includes(routeToken),
      `/api/v1/rate/markdown path parameter description must list ${routeToken}`
    );
  }
  assert.ok(
    markdownGet.responses['404']?.content?.['text/markdown']?.schema,
    '/api/v1/rate/markdown 404 response must document text/markdown schema'
  );

  // DOS/Rate#3729 & #4812: OpenAPI 3.1.0 response schema coverage >= 95% (100% of JSON ops),
  // zero bare untyped `data` stubs, and explicit versioning policy.
  assert.equal(spec.openapi, '3.1.0', 'OpenAPI version must be 3.1.0');
  const ALLOWED_FREEFORM_DATA_OPS = new Set<string>([
    'POST /api/v1/rate/assistant/messages',
  ]);
  const hasTypedObjectOrUnionSchema = (
    schema: Record<string, unknown> | undefined
  ): boolean => {
    if (!schema || typeof schema !== 'object') return false;
    const hasProps =
      typeof schema.properties === 'object' &&
      schema.properties !== null &&
      Object.keys(schema.properties as Record<string, unknown>).length > 0;
    return Boolean(
      schema.$ref || hasProps || schema.oneOf || schema.anyOf || schema.allOf
    );
  };
  const hasTypedItemsSchema = (items: unknown): boolean => {
    if (!items || typeof items !== 'object') return false;
    const rec = items as Record<string, unknown>;
    return Boolean(rec.$ref || rec.type || hasTypedObjectOrUnionSchema(rec));
  };
  const schemaIncludesType = (schemaType: unknown, target: string): boolean =>
    schemaType === target ||
    (Array.isArray(schemaType) && schemaType.includes(target));

  let totalResponses = 0;
  let responsesWithSchema = 0;
  let total2xx = 0;
  let twoXxWithSchema = 0;
  let totalOps = 0;
  let opsWithTyped2xxSchema = 0;
  let jsonOps = 0;
  let jsonOpsWithTyped2xxSchema = 0;
  const untypedDataOps: string[] = [];

  for (const [apiPath, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      totalOps += 1;
      const opKey = `${method.toUpperCase()} ${apiPath}`;
      const twoXxEntries = Object.entries(op.responses).filter(([status]) =>
        status.startsWith('2')
      );
      if (
        twoXxEntries.length > 0 &&
        twoXxEntries.every(([, response]) =>
          Boolean(
            response.content &&
            Object.values(response.content).some((media) => {
              const s = media?.schema as Record<string, unknown> | undefined;
              return Boolean(
                s && (s.type || s.items || hasTypedObjectOrUnionSchema(s))
              );
            })
          )
        )
      ) {
        opsWithTyped2xxSchema += 1;
      }

      const isNonJsonOp =
        twoXxEntries.length === 0 ||
        twoXxEntries.every(([, response]) => {
          const mediaTypes = Object.keys(response.content ?? {});
          return (
            mediaTypes.length > 0 && !mediaTypes.includes('application/json')
          );
        });
      if (!isNonJsonOp) {
        jsonOps += 1;
        const all2xxJsonResponsesTyped = twoXxEntries.every(([, response]) => {
          const schema = response.content?.['application/json']?.schema as
            Record<string, unknown> | undefined;
          if (!schema) return false;
          return Boolean(
            hasTypedObjectOrUnionSchema(schema) ||
            hasTypedItemsSchema(schema.items)
          );
        });
        if (all2xxJsonResponsesTyped) {
          jsonOpsWithTyped2xxSchema += 1;
        }
      }

      for (const [status, response] of Object.entries(op.responses)) {
        totalResponses += 1;
        const hasSchema = Boolean(
          response.content &&
          Object.values(response.content).some(
            (media) =>
              media && typeof media.schema === 'object' && media.schema !== null
          )
        );
        if (hasSchema) responsesWithSchema += 1;
        if (status.startsWith('2')) {
          total2xx += 1;
          if (hasSchema) twoXxWithSchema += 1;

          const jsonSchema = response.content?.['application/json']?.schema as
            | { properties?: Record<string, Record<string, unknown>> }
            | undefined;
          const dataSchema = jsonSchema?.properties?.data;
          if (
            dataSchema &&
            typeof dataSchema === 'object' &&
            !ALLOWED_FREEFORM_DATA_OPS.has(opKey)
          ) {
            const hasRefOrCombinator = Boolean(
              dataSchema.$ref ||
              dataSchema.oneOf ||
              dataSchema.anyOf ||
              dataSchema.allOf
            );
            const hasExplicitType = dataSchema.type !== undefined;
            const isBareObject =
              schemaIncludesType(dataSchema.type, 'object') &&
              !hasTypedObjectOrUnionSchema(dataSchema);
            const isBareArray =
              schemaIncludesType(dataSchema.type, 'array') &&
              !hasTypedItemsSchema(dataSchema.items);
            const isCompletelyUntyped = !hasExplicitType && !hasRefOrCombinator;
            if (isCompletelyUntyped || isBareObject || isBareArray) {
              untypedDataOps.push(`${opKey} (${op.operationId}) [${status}]`);
            }
          }
        }
      }
    }
  }
  const totalCoverage =
    totalResponses > 0 ? responsesWithSchema / totalResponses : 0;
  const twoXxCoverage = total2xx > 0 ? twoXxWithSchema / total2xx : 0;
  const jsonOpCoverage = jsonOps > 0 ? jsonOpsWithTyped2xxSchema / jsonOps : 0;
  const allOp2xxCoverage = totalOps > 0 ? opsWithTyped2xxSchema / totalOps : 0;
  assert.ok(
    totalCoverage >= 0.95,
    `OpenAPI total response schema coverage must be >= 95%, got ${(totalCoverage * 100).toFixed(1)}% (${responsesWithSchema}/${totalResponses})`
  );
  assert.ok(
    twoXxCoverage >= 0.95,
    `OpenAPI 2xx response schema coverage must be >= 95%, got ${(twoXxCoverage * 100).toFixed(1)}% (${twoXxWithSchema}/${total2xx})`
  );
  assert.equal(
    jsonOpCoverage,
    1,
    `100% of JSON operations must declare typed application/json schemas on all 2xx responses, got ${(jsonOpCoverage * 100).toFixed(1)}% (${jsonOpsWithTyped2xxSchema}/${jsonOps})`
  );
  assert.ok(
    allOp2xxCoverage >= 0.95,
    `Overall operations with typed 2xx response schemas must be >= 95%, got ${(allOp2xxCoverage * 100).toFixed(1)}% (${opsWithTyped2xxSchema}/${totalOps})`
  );
  assert.deepEqual(
    untypedDataOps,
    [],
    `2xx application/json data schemas must not be bare untyped stubs: ${untypedDataOps.join(', ')}`
  );

  // Binary PNG endpoint stays explicitly typed as image/png.
  const ogGet200 = spec.paths['/api/v1/rate/og']?.get?.responses['200'];
  assert.deepEqual(ogGet200?.content?.['image/png']?.schema, {
    type: 'string',
    format: 'binary',
  });
  assert.equal(
    ogGet200?.content?.['application/json'],
    undefined,
    'getOgTruthCard 200 response must remain binary image/png, not application/json'
  );
  assert.match(spec.info.description, /Versioning & Deprecation Policy/i);
  assert.match(spec.info.description, /Deprecation/);
  assert.match(spec.info.description, /Sunset/);
  assert.equal(
    spec.info['x-versioning-policy'].strategy,
    'url_path_major_version'
  );
  assert.equal(spec.info['x-versioning-policy'].currentMajor, 'v1');
  assert.ok(
    spec.info['x-versioning-policy'].rateLimitHeaders.includes(
      'RateLimit-Limit'
    )
  );
  assert.ok(
    spec.info['x-versioning-policy'].rateLimitHeaders.includes(
      'RateLimit-Remaining'
    )
  );
  assert.ok(
    spec.info['x-versioning-policy'].rateLimitHeaders.includes(
      'RateLimit-Reset'
    )
  );

  // DOS/Rate#4113: GET /api/v1/rate/assistant/sessions documents caller tier for restored-session hydration.
  const assistantSessionsGet200Data = (
    spec.paths['/api/v1/rate/assistant/sessions']?.get?.responses['200']
      ?.content?.['application/json']?.schema as
      | {
          properties?: {
            data?: OpenApiPropertyDoc & { required?: string[] };
          };
        }
      | undefined
  )?.properties?.data;
  assert.deepEqual(assistantSessionsGet200Data?.required, [
    'sessionId',
    'tier',
    'events',
  ]);
  assert.equal(assistantSessionsGet200Data?.properties?.tier?.type, 'string');
  assert.deepEqual(assistantSessionsGet200Data?.properties?.tier?.enum, [
    'guest',
    'user',
  ]);

  // DOS/Rate#4152: POST /api/v1/rate/assistant/messages documents durable PostgreSQL daily + site-wide global daily quotas vs per-instance burst limits and fail-closed 503.
  const assistantMessagesPost =
    spec.paths['/api/v1/rate/assistant/messages']?.post;
  assert.ok(assistantMessagesPost);
  assert.match(
    assistantMessagesPost.description ?? '',
    /best-effort per-instance per-minute burst limits/i
  );
  assert.match(
    assistantMessagesPost.description ?? '',
    /durable cross-instance daily quotas via PostgreSQL `consume_api_rate_limit`/i
  );
  assert.match(
    assistantMessagesPost.description ?? '',
    /10\/day per session and 50\/day per network/i
  );
  assert.match(
    assistantMessagesPost.description ?? '',
    /RATE_ASSISTANT_GLOBAL_DAILY_LIMIT/
  );
  assert.match(
    assistantMessagesPost.description ?? '',
    /RATE_ASSISTANT_GUEST_GLOBAL_DAILY_LIMIT/
  );
  assert.match(
    assistantMessagesPost.description ?? '',
    /QUOTA_STORE_UNAVAILABLE/
  );
  assert.match(
    assistantMessagesPost.responses['429']?.description ?? '',
    /site-wide global cap/i
  );
  assert.match(
    assistantMessagesPost.responses['429']?.description ?? '',
    /GLOBAL_QUOTA_EXCEEDED/
  );
  assert.match(
    assistantMessagesPost.responses['429']?.description ?? '',
    /GUEST_GLOBAL_QUOTA_EXCEEDED/
  );
  assert.match(
    assistantMessagesPost.responses['429']?.description ?? '',
    /guest_global_daily/
  );
  assert.match(
    assistantMessagesPost.responses['503']?.description ?? '',
    /QUOTA_STORE_UNAVAILABLE/
  );

  // DOS/Rate#6501: Align 429 headers and Cache-Control specs for watchlist/unsubscribe and assistant/* routes.
  const unsubscribePost429 =
    spec.paths['/api/v1/rate/watchlist/unsubscribe']?.post?.responses['429'];
  assert.ok(unsubscribePost429);
  assert.equal(
    unsubscribePost429.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.equal(
    unsubscribePost429.headers?.['Retry-After']?.schema?.example,
    60
  );
  assert.equal(
    unsubscribePost429.headers?.['RateLimit-Limit']?.schema?.example,
    20
  );
  assert.equal(
    unsubscribePost429.headers?.['RateLimit-Remaining']?.schema?.example,
    0
  );
  assert.equal(
    unsubscribePost429.headers?.['RateLimit-Reset']?.schema?.example,
    60
  );
  assert.equal(
    unsubscribePost429.headers?.['RateLimit-Policy']?.schema?.example,
    '20;w=60'
  );

  const assistant429Cases: Array<{
    path: string;
    method: 'get' | 'post';
    limitExample: number;
    policyExample: string;
  }> = [
    {
      path: '/api/v1/rate/assistant/sessions',
      method: 'post',
      limitExample: 30,
      policyExample: '30;w=60',
    },
    {
      path: '/api/v1/rate/assistant/sessions',
      method: 'get',
      limitExample: 30,
      policyExample: '30;w=60',
    },
    {
      path: '/api/v1/rate/assistant/messages',
      method: 'post',
      limitExample: 10,
      policyExample: '10;w=86400',
    },
    {
      path: '/api/v1/rate/assistant/interrupt',
      method: 'post',
      limitExample: 30,
      policyExample: '30;w=60',
    },
  ];
  for (const {
    path: apiPath,
    method,
    limitExample,
    policyExample,
  } of assistant429Cases) {
    const resp429 = spec.paths[apiPath]?.[method]?.responses['429'];
    assert.ok(resp429, `${method.toUpperCase()} ${apiPath} must document 429`);
    assert.equal(
      resp429.headers?.['Cache-Control']?.schema?.example,
      'private, no-store',
      `${method.toUpperCase()} ${apiPath} 429 must document private, no-store`
    );
    assert.equal(
      resp429.headers?.['Vary']?.schema?.example,
      'Origin, Cookie, Authorization',
      `${method.toUpperCase()} ${apiPath} 429 must document Vary`
    );
    assert.equal(
      resp429.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff',
      `${method.toUpperCase()} ${apiPath} 429 must document X-Content-Type-Options: nosniff`
    );
    assert.equal(
      resp429.headers?.['Retry-After']?.schema?.example,
      60,
      `${method.toUpperCase()} ${apiPath} 429 must document Retry-After`
    );
    assert.equal(
      resp429.headers?.['RateLimit-Limit']?.schema?.example,
      limitExample,
      `${method.toUpperCase()} ${apiPath} 429 must document RateLimit-Limit example`
    );
    assert.equal(
      resp429.headers?.['RateLimit-Remaining']?.schema?.example,
      0,
      `${method.toUpperCase()} ${apiPath} 429 must document RateLimit-Remaining: 0`
    );
    assert.equal(
      resp429.headers?.['RateLimit-Reset']?.schema?.example,
      60,
      `${method.toUpperCase()} ${apiPath} 429 must document RateLimit-Reset`
    );
    assert.equal(
      resp429.headers?.['RateLimit-Policy']?.schema?.example,
      policyExample,
      `${method.toUpperCase()} ${apiPath} 429 must document RateLimit-Policy ${policyExample}`
    );
    assert.match(
      resp429.headers?.['RateLimit-Policy']?.description ?? '',
      /UPSTREAM_RATE_LIMITED/,
      `${method.toUpperCase()} ${apiPath} 429 RateLimit-Policy must note UPSTREAM_RATE_LIMITED omission`
    );
    assert.match(
      resp429.description ?? '',
      /UPSTREAM_RATE_LIMITED/,
      `${method.toUpperCase()} ${apiPath} 429 must note UPSTREAM_RATE_LIMITED`
    );
  }

  // DOS/Rate#4281: Document in-band priceSpreadLeaders[].platformCount vs cluster-wide offerCount/medianPrice.
  assert.match(
    dealsGet.description ?? '',
    /priceSpreadLeaders.*platformCount.*in-band.*median-band.*outlier/i
  );
  assert.match(
    dealsGet.description ?? '',
    /offerCount.*medianPrice.*cluster-wide/i
  );
  const spreadListDoc = deals200DataProps.priceSpreadLeaders;
  assert.match(
    String(spreadListDoc?.description ?? ''),
    /platformCount.*in-band.*median-band.*outlier/i
  );
  assert.match(
    String(spreadListDoc?.items?.properties?.platformCount?.description ?? ''),
    /distinct in-band platforms.*comparable price spread.*median-band outlier/i
  );
  assert.match(
    String(spreadListDoc?.items?.properties?.offerCount?.description ?? ''),
    /cluster-wide.*all valid offers/i
  );
  assert.match(
    String(spreadListDoc?.items?.properties?.medianPrice?.description ?? ''),
    /cluster-wide.*median price.*all valid offers/i
  );
  const spreadComponentProps = (
    spec.components.schemas.CrossPlatformPriceSpreadItem as {
      properties?: Record<string, OpenApiPropertyDoc>;
    }
  )?.properties;
  assert.match(
    String(spreadComponentProps?.platformCount?.description ?? ''),
    /distinct in-band platforms.*comparable price spread.*median-band outlier/i
  );
  assert.match(
    String(spreadComponentProps?.offerCount?.description ?? ''),
    /cluster-wide.*all valid offers/i
  );
  assert.match(
    String(spreadComponentProps?.medianPrice?.description ?? ''),
    /cluster-wide.*median price.*all valid offers/i
  );

  // DOS/Rate#4366: GET /api/v1/rate/origin-evidence/{uid} documents optional chain selector defaulting to Mainnet 7979.
  const originEvidenceGet =
    spec.paths['/api/v1/rate/origin-evidence/{uid}']?.get;
  assert.ok(
    originEvidenceGet,
    'GET /api/v1/rate/origin-evidence/{uid} must exist'
  );
  const originEvidenceChainParam = originEvidenceGet.parameters?.find(
    (param) => param.name === 'chain'
  );
  assert.ok(
    originEvidenceChainParam,
    'origin-evidence endpoint must document optional chain query parameter'
  );
  assert.equal(originEvidenceChainParam.in, 'query');
  assert.equal(originEvidenceChainParam.required, false);
  assert.deepEqual(
    (originEvidenceChainParam.schema as { enum?: unknown })?.enum,
    ['mainnet', 'testnet', '7979', '3939']
  );

  // DOS/Rate#4726: GET /api/v1/rate/origin-lookup documents optional nullable originProfile and displayOrigin.
  const originLookupGet = spec.paths['/api/v1/rate/origin-lookup']?.get;
  assert.ok(originLookupGet, 'GET /api/v1/rate/origin-lookup must exist');
  const originLookupMatchSchema = (
    originLookupGet.responses['200']?.content?.['application/json']?.schema as
      | {
          properties?: {
            data?: {
              properties?: {
                match?: {
                  required?: string[];
                  properties?: Record<
                    string,
                    OpenApiPropertyDoc & {
                      required?: string[];
                      oneOf?: Array<
                        OpenApiPropertyDoc & {
                          title?: string;
                          required?: string[];
                          properties?: Record<
                            string,
                            OpenApiPropertyDoc & { maxItems?: unknown }
                          >;
                        }
                      >;
                    }
                  >;
                };
              };
            };
          };
        }
      | undefined
  )?.properties?.data?.properties?.match;
  assert.ok(
    originLookupMatchSchema,
    'origin-lookup 200 response must document data.match schema'
  );
  assert.equal(
    originLookupMatchSchema.required?.includes('originProfile'),
    false,
    'originProfile must remain optional on origin-lookup match'
  );
  assert.equal(
    originLookupMatchSchema.required?.includes('displayOrigin'),
    false,
    'displayOrigin must remain optional on origin-lookup match'
  );

  const originProfileDoc = originLookupMatchSchema.properties?.originProfile;
  assert.ok(
    originProfileDoc,
    'origin-lookup match must document originProfile'
  );
  assert.deepEqual(originProfileDoc.type, ['object', 'null']);
  assert.deepEqual(originProfileDoc.required, [
    'masterProductId',
    'countryOfOrigin',
    'originStatus',
    'conflictingCountries',
    'provenance',
    'sourceUrl',
    'sourceListingCount',
    'verifiedAt',
  ]);
  assert.deepEqual(originProfileDoc.properties?.originStatus?.enum, [
    'resolved',
    'conflicted',
    'unknown',
  ]);
  assert.deepEqual(originProfileDoc.properties?.provenance?.enum, [
    'brand_official',
    'authorized_distributor',
    'regulatory_registry',
    'open_catalog',
    'community_verified',
  ]);
  assert.deepEqual(originProfileDoc.properties?.countryOfOrigin?.type, [
    'string',
    'null',
  ]);
  assert.equal(
    originProfileDoc.properties?.conflictingCountries?.type,
    'array'
  );
  assert.equal(
    originProfileDoc.properties?.sourceListingCount?.type,
    'integer'
  );
  assert.equal(originProfileDoc.properties?.sourceListingCount?.minimum, 0);

  const displayOriginDoc = originLookupMatchSchema.properties?.displayOrigin;
  assert.ok(
    displayOriginDoc,
    'origin-lookup match must document displayOrigin'
  );
  assert.ok(
    Array.isArray(displayOriginDoc.oneOf) &&
      displayOriginDoc.oneOf.length === 3,
    'displayOrigin must declare oneOf resolved, conflicted, and null'
  );
  const resolvedVariant = displayOriginDoc.oneOf.find(
    (v) =>
      v.properties?.status?.enum &&
      (v.properties.status.enum as string[])[0] === 'resolved'
  );
  const conflictedVariant = displayOriginDoc.oneOf.find(
    (v) =>
      v.properties?.status?.enum &&
      (v.properties.status.enum as string[])[0] === 'conflicted'
  );
  const nullVariant = displayOriginDoc.oneOf.find((v) => v.type === 'null');
  assert.ok(resolvedVariant, 'displayOrigin must include resolved variant');
  assert.ok(conflictedVariant, 'displayOrigin must include conflicted variant');
  assert.ok(nullVariant, 'displayOrigin must include null variant');
  assert.deepEqual(resolvedVariant.required, [
    'status',
    'countryOfOrigin',
    'provenance',
    'source',
    'sourceUrl',
    'sourceListingCount',
    'verifiedAt',
    'conflictingCountries',
  ]);
  assert.equal(resolvedVariant.properties?.countryOfOrigin?.type, 'string');
  assert.deepEqual(resolvedVariant.properties?.source?.enum, [
    'identifier',
    'origin_profile',
  ]);
  assert.deepEqual(resolvedVariant.properties?.sourceListingCount?.type, [
    'integer',
    'null',
  ]);
  assert.equal(resolvedVariant.properties?.conflictingCountries?.maxItems, 0);
  assert.deepEqual(conflictedVariant.required, [
    'status',
    'countryOfOrigin',
    'provenance',
    'source',
    'sourceUrl',
    'sourceListingCount',
    'verifiedAt',
    'conflictingCountries',
  ]);
  assert.equal(conflictedVariant.properties?.countryOfOrigin?.type, 'null');
  assert.deepEqual(conflictedVariant.properties?.source?.enum, [
    'origin_profile',
  ]);
  assert.equal(
    conflictedVariant.properties?.sourceListingCount?.type,
    'integer'
  );

  // DOS/Rate#4812: GET and PATCH /api/v1/rate/admin/businesses declare strictly typed
  // oneOf data schemas referencing AdminBusinessRow and AdminBusinessListingRow.
  const {
    BUSINESS_LISTING_STATUSES,
    BUSINESS_TYPES,
    BUSINESS_VERIFICATION_STATUSES,
    LISTING_KINDS,
    LISTING_RELATIONSHIP_ROLES,
  } = await import('@/lib/business-directory');

  const adminBusinessRowSchema = spec.components.schemas.AdminBusinessRow as
    | {
        type?: unknown;
        required?: string[];
        properties?: Record<string, OpenApiPropertyDoc>;
      }
    | undefined;
  assert.ok(
    adminBusinessRowSchema,
    'components.schemas.AdminBusinessRow must exist'
  );
  assert.equal(adminBusinessRowSchema.type, 'object');
  assert.deepEqual(adminBusinessRowSchema.required, [
    'id',
    'slug',
    'name',
    'legal_name',
    'primary_type',
    'business_roles',
    'country_code',
    'website_url',
    'primary_domain',
    'contact_email',
    'contact_phone',
    'tax_id',
    'description',
    'verification_status',
    'domain_verified_at',
    'verified_at',
    'verified_by',
    'created_by',
    'created_at',
    'updated_at',
  ]);
  assert.deepEqual(adminBusinessRowSchema.properties?.primary_type?.enum, [
    ...BUSINESS_TYPES,
  ]);
  assert.deepEqual(
    (
      adminBusinessRowSchema.properties?.business_roles?.items as
        { enum?: unknown } | undefined
    )?.enum,
    [...BUSINESS_TYPES]
  );
  assert.deepEqual(
    adminBusinessRowSchema.properties?.verification_status?.enum,
    [...BUSINESS_VERIFICATION_STATUSES]
  );

  const adminBusinessListingRowSchema = spec.components.schemas
    .AdminBusinessListingRow as
    | {
        type?: unknown;
        required?: string[];
        properties?: Record<string, OpenApiPropertyDoc>;
      }
    | undefined;
  assert.ok(
    adminBusinessListingRowSchema,
    'components.schemas.AdminBusinessListingRow must exist'
  );
  assert.equal(adminBusinessListingRowSchema.type, 'object');
  assert.deepEqual(adminBusinessListingRowSchema.required, [
    'id',
    'business_id',
    'business_name',
    'business_domain',
    'item_id',
    'master_product_id',
    'merchant_id',
    'claim_id',
    'listing_kind',
    'relationship_role',
    'title',
    'category_slug',
    'summary',
    'website_url',
    'address',
    'province',
    'price_vnd',
    'status',
    'moderation_note',
    'reviewed_by',
    'reviewed_at',
    'created_by',
    'created_at',
    'updated_at',
  ]);
  assert.deepEqual(
    adminBusinessListingRowSchema.properties?.listing_kind?.enum,
    [...LISTING_KINDS]
  );
  assert.deepEqual(
    adminBusinessListingRowSchema.properties?.relationship_role?.enum,
    [...LISTING_RELATIONSHIP_ROLES]
  );
  assert.deepEqual(adminBusinessListingRowSchema.properties?.status?.enum, [
    ...BUSINESS_LISTING_STATUSES,
  ]);

  const adminBusinessesGetData = (
    spec.paths['/api/v1/rate/admin/businesses']?.get?.responses['200']
      ?.content?.['application/json']?.schema as
      | {
          properties?: {
            data?: {
              oneOf?: Array<{
                required?: string[];
                additionalProperties?: boolean;
                properties?: Record<string, OpenApiPropertyDoc>;
              }>;
            };
          };
        }
      | undefined
  )?.properties?.data;
  assert.equal(
    adminBusinessesGetData?.oneOf?.length,
    2,
    'GET /api/v1/rate/admin/businesses data must declare 2 oneOf variants'
  );
  assert.deepEqual(adminBusinessesGetData?.oneOf?.[0]?.required, [
    'businesses',
  ]);
  assert.equal(adminBusinessesGetData?.oneOf?.[0]?.additionalProperties, false);
  assert.equal(
    adminBusinessesGetData?.oneOf?.[0]?.properties?.businesses?.items?.$ref,
    '#/components/schemas/AdminBusinessRow'
  );
  assert.deepEqual(adminBusinessesGetData?.oneOf?.[1]?.required, ['listings']);
  assert.equal(adminBusinessesGetData?.oneOf?.[1]?.additionalProperties, false);
  assert.equal(
    adminBusinessesGetData?.oneOf?.[1]?.properties?.listings?.items?.$ref,
    '#/components/schemas/AdminBusinessListingRow'
  );

  const adminBusinessesPatchData = (
    spec.paths['/api/v1/rate/admin/businesses']?.patch?.responses['200']
      ?.content?.['application/json']?.schema as
      | {
          properties?: {
            data?: {
              oneOf?: Array<{
                required?: string[];
                additionalProperties?: boolean;
                properties?: Record<string, OpenApiPropertyDoc>;
              }>;
            };
          };
        }
      | undefined
  )?.properties?.data;
  assert.equal(
    adminBusinessesPatchData?.oneOf?.length,
    2,
    'PATCH /api/v1/rate/admin/businesses data must declare 2 oneOf variants'
  );
  assert.deepEqual(adminBusinessesPatchData?.oneOf?.[0]?.required, [
    'business',
  ]);
  assert.equal(
    adminBusinessesPatchData?.oneOf?.[0]?.additionalProperties,
    false
  );
  assert.equal(
    adminBusinessesPatchData?.oneOf?.[0]?.properties?.business?.$ref,
    '#/components/schemas/AdminBusinessRow'
  );
  assert.deepEqual(adminBusinessesPatchData?.oneOf?.[1]?.required, ['listing']);
  assert.equal(
    adminBusinessesPatchData?.oneOf?.[1]?.additionalProperties,
    false
  );
  assert.equal(
    adminBusinessesPatchData?.oneOf?.[1]?.properties?.listing?.$ref,
    '#/components/schemas/AdminBusinessListingRow'
  );

  // DOS/Rate#4855: Type all remaining OpenAPI 3.1.0 entity endpoints and enforce
  // a zero-untyped-entity anti-regression guard across /api/v1/rate/* operations.
  const { BUSINESS_MEMBER_ROLES } = await import('@/lib/business-directory');
  const { PLACE_PHOTO_SOURCES, PLACE_PHOTO_STATUSES } =
    await import('@/server/rate/place-photos');
  const { PLACE_CLAIM_STATUSES, PLACE_CLAIM_VERIFICATION_METHODS } =
    await import('@/server/rate/place-claims');

  const getComponentSchema = (name: string) =>
    spec.components.schemas[name] as
      | {
          type?: unknown;
          required?: string[];
          properties?: Record<
            string,
            OpenApiPropertyDoc & {
              anyOf?: Array<Record<string, unknown>>;
              oneOf?: Array<Record<string, unknown>>;
            }
          >;
        }
      | undefined;

  const expectedRequiredSchemas: Record<string, string[]> = {
    ComboCartItemDiagnostic: [
      'slug',
      'name',
      'totalOffers',
      'inStockValidOffers',
      'baitExcludedCount',
      'qualifyingOfferCount',
      'candidateStoreCount',
      'covered',
    ],
    PublicBusinessProfile: [
      'id',
      'slug',
      'name',
      'legal_name',
      'primary_type',
      'business_roles',
      'country_code',
      'website_url',
      'primary_domain',
      'additional_domains',
      'logo_url',
      'description',
      'verification_status',
      'domain_verified_at',
      'verified_at',
      'approved_listing_count',
      'created_at',
      'updated_at',
    ],
    PublicBusinessListing: [
      'id',
      'business_id',
      'item_id',
      'master_product_id',
      'merchant_id',
      'listing_kind',
      'relationship_role',
      'title',
      'category_slug',
      'summary',
      'website_url',
      'address',
      'province',
      'price_vnd',
      'status',
      'item_slug',
      'item_name',
      'item_entity_type',
      'item_category_slug',
      'item_thumbnail',
      'average_rating',
      'user_rating_weighted',
      'authentic_review_count',
      'total_reviews',
      'min_price',
      'public_href',
      'created_at',
      'updated_at',
    ],
    OwnerBusinessListingCounts: [
      'total',
      'draft',
      'pending_review',
      'approved',
      'rejected',
      'archived',
    ],
    OwnerBusinessSummary: [
      'id',
      'slug',
      'name',
      'legal_name',
      'primary_type',
      'business_roles',
      'country_code',
      'website_url',
      'primary_domain',
      'additional_domains',
      'contact_email',
      'contact_phone',
      'tax_id',
      'logo_url',
      'description',
      'verification_status',
      'domain_verified_at',
      'verified_at',
      'member_role',
      'listing_counts',
      'created_at',
      'updated_at',
    ],
    OwnerBusinessListing: [
      'id',
      'business_id',
      'item_id',
      'master_product_id',
      'merchant_id',
      'claim_id',
      'listing_kind',
      'relationship_role',
      'title',
      'category_slug',
      'summary',
      'website_url',
      'address',
      'province',
      'price_vnd',
      'status',
      'moderation_note',
      'reviewed_at',
      'item_slug',
      'item_name',
      'item_entity_type',
      'item_category_slug',
      'item_thumbnail',
      'average_rating',
      'user_rating_weighted',
      'authentic_review_count',
      'total_reviews',
      'min_price',
      'public_href',
      'created_at',
      'updated_at',
    ],
    OwnerLegacyClaim: [
      'id',
      'item_id',
      'merchant_id',
      'business_id',
      'business_email',
      'verification_method',
      'status',
      'verified_at',
      'created_at',
      'item_slug',
      'item_name',
      'item_category_slug',
      'public_href',
    ],
    OwnerBusinessReviewItem: [
      'id',
      'business_id',
      'listing_id',
      'item_id',
      'item_name',
      'public_href',
      'author_name',
      'rating_star',
      'comment',
      'seller_reply',
      'seller_reply_at',
      'created_at',
    ],
    PlacePhotoItem: [
      'id',
      'place_id',
      'uploader_display_name',
      'source',
      'review_id',
      'url',
      'thumb_url',
      'width',
      'height',
      'status',
      'is_primary',
      'created_at',
    ],
    PlaceClaimItem: [
      'id',
      'item_id',
      'merchant_id',
      'business_email',
      'verification_method',
      'status',
      'verified_at',
      'revoked_at',
      'reviewed_by',
      'metadata',
      'created_at',
      'updated_at',
    ],
    AdminCommunityReviewItem: [
      'id',
      'product_id',
      'master_product_id',
      'item_id',
      'target_title',
      'target_slug',
      'author_name',
      'rating_star',
      'rating_exact',
      'comment',
      'writer_verdict',
      'variation',
      'writer_pros',
      'writer_cons',
      'writer_criterion_points',
      'created_at',
      'edited_at',
      'helpfulness_weight',
      'generation',
      'input_hash',
      'verdict',
      'flag_category',
      'include_in_rating',
      'reason',
      'signals',
      'detector',
      'detector_version',
      'analyzed_at',
    ],
    AdminCommunityReviewModerationResult: [
      'applied',
      'review_id',
      'master_product_id',
      'item_id',
      'verdict',
      'flag_category',
      'include_in_rating',
      'reason',
      'helpfulness_weight',
    ],
  };

  for (const [schemaName, expectedRequired] of Object.entries(
    expectedRequiredSchemas
  )) {
    const schema = getComponentSchema(schemaName);
    assert.ok(schema, `components.schemas.${schemaName} must exist`);
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, expectedRequired);
    for (const reqField of expectedRequired) {
      assert.ok(
        schema.properties && reqField in schema.properties,
        `components.schemas.${schemaName} must define property ${reqField}`
      );
    }
  }

  const assistantEventSchema = getComponentSchema('AssistantSessionEvent');
  assert.ok(
    assistantEventSchema,
    'components.schemas.AssistantSessionEvent must exist'
  );
  assert.equal(assistantEventSchema.type, 'object');
  assert.equal(assistantEventSchema.required, undefined);
  for (const field of [
    'id',
    'type',
    'run_id',
    'runId',
    'text',
    'delta',
    'content',
    'citations',
    'stop_reason',
    'created_at',
  ] as const) {
    assert.ok(
      assistantEventSchema.properties &&
        field in assistantEventSchema.properties,
      `components.schemas.AssistantSessionEvent must define property ${field}`
    );
  }

  // Enum and 5-star rating parity checks on newly typed schemas.
  assert.deepEqual(
    getComponentSchema('OwnerBusinessSummary')?.properties?.member_role?.enum,
    [...BUSINESS_MEMBER_ROLES]
  );
  assert.equal(
    getComponentSchema('OwnerBusinessSummary')?.properties?.listing_counts
      ?.$ref,
    '#/components/schemas/OwnerBusinessListingCounts'
  );
  assert.deepEqual(
    getComponentSchema('PlacePhotoItem')?.properties?.source?.enum,
    [...PLACE_PHOTO_SOURCES]
  );
  assert.deepEqual(
    getComponentSchema('PlacePhotoItem')?.properties?.status?.enum,
    [...PLACE_PHOTO_STATUSES]
  );
  assert.deepEqual(
    getComponentSchema('PlaceClaimItem')?.properties?.verification_method?.enum,
    [...PLACE_CLAIM_VERIFICATION_METHODS]
  );
  assert.deepEqual(
    getComponentSchema('PlaceClaimItem')?.properties?.status?.enum,
    [...PLACE_CLAIM_STATUSES]
  );
  assert.equal(
    getComponentSchema('OwnerBusinessReviewItem')?.properties?.rating_star
      ?.maximum,
    5
  );
  assert.equal(
    getComponentSchema('AdminCommunityReviewItem')?.properties?.rating_star
      ?.maximum,
    5
  );
  assert.equal(
    getComponentSchema('AdminCommunityReviewItem')?.properties?.rating_exact
      ?.maximum,
    5
  );

  // Verify $ref wiring across all newly typed public, owner, admin, and assistant endpoints.
  const get2xxData = (
    apiPath: string,
    method: 'get' | 'post' | 'patch',
    status = '200'
  ) =>
    (
      spec.paths[apiPath]?.[method]?.responses[status]?.content?.[
        'application/json'
      ]?.schema as
        | {
            properties?: {
              data?: OpenApiPropertyDoc & {
                oneOf?: Array<{
                  required?: string[];
                  additionalProperties?: boolean;
                  properties?: Record<
                    string,
                    OpenApiPropertyDoc & {
                      anyOf?: Array<Record<string, unknown>>;
                    }
                  >;
                }>;
                properties?: Record<
                  string,
                  OpenApiPropertyDoc & {
                    anyOf?: Array<Record<string, unknown>>;
                  }
                >;
              };
            };
          }
        | undefined
    )?.properties?.data;

  assert.equal(
    get2xxData('/api/v1/rate/combo-cart', 'get')?.properties?.diagnostics
      ?.properties?.itemDiagnostics?.items?.$ref,
    '#/components/schemas/ComboCartItemDiagnostic'
  );
  assert.equal(
    get2xxData('/api/v1/rate/businesses', 'get')?.properties?.businesses?.items
      ?.$ref,
    '#/components/schemas/PublicBusinessProfile'
  );
  assert.equal(
    get2xxData('/api/v1/rate/businesses/{slug}', 'get')?.properties?.business
      ?.$ref,
    '#/components/schemas/PublicBusinessProfile'
  );
  assert.equal(
    get2xxData('/api/v1/rate/businesses/{slug}', 'get')?.properties?.listings
      ?.items?.$ref,
    '#/components/schemas/PublicBusinessListing'
  );
  assert.equal(
    get2xxData('/api/v1/rate/places/{id}/photos', 'get')?.properties?.photos
      ?.items?.$ref,
    '#/components/schemas/PlacePhotoItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/places/{id}/photos', 'get')?.properties?.my_photos
      ?.items?.$ref,
    '#/components/schemas/PlacePhotoItem'
  );
  assert.deepEqual(
    get2xxData('/api/v1/rate/places/{id}/photos', 'post', '201')?.properties
      ?.photo?.anyOf,
    [{ $ref: '#/components/schemas/PlacePhotoItem' }, { type: 'null' }]
  );
  assert.equal(
    get2xxData('/api/v1/rate/places/{id}/photos/{photoId}', 'patch')?.properties
      ?.photo?.$ref,
    '#/components/schemas/PlacePhotoItem'
  );
  assert.deepEqual(
    get2xxData('/api/v1/rate/places/{id}/claim', 'get')?.properties?.my_claim
      ?.anyOf,
    [{ $ref: '#/components/schemas/PlaceClaimItem' }, { type: 'null' }]
  );
  assert.equal(
    get2xxData('/api/v1/rate/places/{id}/claim', 'post', '201')?.properties
      ?.claim?.$ref,
    '#/components/schemas/PlaceClaimItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/places/{id}/claim', 'patch')?.properties?.claim
      ?.$ref,
    '#/components/schemas/PlaceClaimItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business', 'get')?.properties?.businesses?.items
      ?.$ref,
    '#/components/schemas/OwnerBusinessSummary'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business', 'get')?.properties?.legacy_claims?.items
      ?.$ref,
    '#/components/schemas/OwnerLegacyClaim'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business', 'get')?.properties?.reviews?.items
      ?.$ref,
    '#/components/schemas/OwnerBusinessReviewItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business', 'post', '201')?.properties?.business
      ?.$ref,
    '#/components/schemas/OwnerBusinessSummary'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business', 'patch')?.properties?.business?.$ref,
    '#/components/schemas/OwnerBusinessSummary'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business/listings', 'get')?.properties?.listings
      ?.items?.$ref,
    '#/components/schemas/OwnerBusinessListing'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business/listings', 'post', '201')?.properties
      ?.listing?.$ref,
    '#/components/schemas/OwnerBusinessListing'
  );
  assert.equal(
    get2xxData('/api/v1/rate/business/listings', 'patch')?.properties?.listing
      ?.$ref,
    '#/components/schemas/OwnerBusinessListing'
  );
  assert.equal(
    get2xxData('/api/v1/rate/admin/place-claims', 'get')?.properties?.claims
      ?.items?.$ref,
    '#/components/schemas/PlaceClaimItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/admin/place-claims', 'patch')?.properties?.claim
      ?.$ref,
    '#/components/schemas/PlaceClaimItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/admin/place-photos', 'get')?.properties?.photos
      ?.items?.$ref,
    '#/components/schemas/PlacePhotoItem'
  );
  const adminPlacePhotosPatchData = get2xxData(
    '/api/v1/rate/admin/place-photos',
    'patch'
  );
  assert.equal(adminPlacePhotosPatchData?.oneOf?.length, 2);
  assert.deepEqual(
    adminPlacePhotosPatchData?.oneOf?.[0]?.properties?.photo?.anyOf,
    [{ $ref: '#/components/schemas/PlacePhotoItem' }, { type: 'null' }]
  );
  assert.deepEqual(adminPlacePhotosPatchData?.oneOf?.[1]?.required, [
    'deleted',
    'id',
  ]);
  assert.equal(
    get2xxData('/api/v1/rate/admin/reviews', 'get')?.properties?.reviews?.items
      ?.$ref,
    '#/components/schemas/AdminCommunityReviewItem'
  );
  assert.equal(
    get2xxData('/api/v1/rate/admin/reviews', 'patch')?.properties?.review?.$ref,
    '#/components/schemas/AdminCommunityReviewModerationResult'
  );
  assert.equal(
    get2xxData('/api/v1/rate/assistant/sessions', 'get')?.properties?.events
      ?.items?.$ref,
    '#/components/schemas/AssistantSessionEvent'
  );

  // Anti-regression guard: zero bare untyped entity schemas across /api/v1/rate/*
  // responses (excluding meta-spec /openapi* routes), explicit allowlist only for
  // intentional dynamic key-value maps in components.schemas, and 100% valid $refs.
  const META_OPENAPI_PATHS = new Set<string>([
    '/api/v1/rate/openapi',
    '/api/v1/rate/openapi.json',
  ]);
  const ALLOWED_DYNAMIC_MAP_COMPONENT_PATHS = new Set<string>([
    'components.schemas.MerchantRecentReviewItem.properties.signals',
    'components.schemas.MerchantRecentReviewItem.properties.trust_assessment.properties.breakdown',
    'components.schemas.RecentReviewSampleItem.properties.signals',
    'components.schemas.RecentReviewSampleItem.properties.trust_assessment.properties.breakdown',
    'components.schemas.AdminCommunityReviewItem.properties.signals',
  ]);
  const hasTypedAdditionalProperties = (ap: unknown): boolean =>
    typeof ap === 'object' &&
    ap !== null &&
    !Array.isArray(ap) &&
    Object.keys(ap as Record<string, unknown>).length > 0;
  const collectBareObjectsAndRefs = (
    node: unknown,
    loc: string,
    bareHits: string[],
    unresolvedRefs: string[]
  ): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((el, idx) =>
        collectBareObjectsAndRefs(
          el,
          `${loc}[${idx}]`,
          bareHits,
          unresolvedRefs
        )
      );
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.$ref === 'string') {
      const prefix = '#/components/schemas/';
      if (rec.$ref.startsWith(prefix)) {
        const refName = rec.$ref.slice(prefix.length);
        if (
          !Object.prototype.hasOwnProperty.call(
            spec.components.schemas,
            refName
          )
        ) {
          unresolvedRefs.push(`${loc} -> ${rec.$ref}`);
        }
      }
    }
    const isObj = schemaIncludesType(rec.type, 'object');
    const hasProps =
      typeof rec.properties === 'object' &&
      rec.properties !== null &&
      Object.keys(rec.properties as Record<string, unknown>).length > 0;
    const hasComb = Boolean(rec.$ref || rec.oneOf || rec.anyOf || rec.allOf);
    if (
      isObj &&
      !hasProps &&
      !hasComb &&
      !hasTypedAdditionalProperties(rec.additionalProperties)
    ) {
      bareHits.push(loc);
    }
    for (const [k, v] of Object.entries(rec)) {
      collectBareObjectsAndRefs(v, `${loc}.${k}`, bareHits, unresolvedRefs);
    }
  };

  const barePathResponseHits: string[] = [];
  const unresolvedRefs: string[] = [];
  for (const [apiPath, methods] of Object.entries(spec.paths)) {
    if (!apiPath.startsWith('/api/v1/rate/')) continue;
    if (META_OPENAPI_PATHS.has(apiPath)) continue;
    for (const [method, op] of Object.entries(methods)) {
      collectBareObjectsAndRefs(
        op.responses,
        `${method.toUpperCase()} ${apiPath} responses`,
        barePathResponseHits,
        unresolvedRefs
      );
    }
  }
  assert.deepEqual(
    barePathResponseHits,
    [],
    `Bare untyped entity objects are forbidden on /api/v1/rate/* responses: ${barePathResponseHits.join(', ')}`
  );

  const bareComponentHits: string[] = [];
  for (const [schemaName, schema] of Object.entries(spec.components.schemas)) {
    collectBareObjectsAndRefs(
      schema,
      `components.schemas.${schemaName}`,
      bareComponentHits,
      unresolvedRefs
    );
  }
  const unexpectedComponentBareHits = bareComponentHits.filter(
    (loc) => !ALLOWED_DYNAMIC_MAP_COMPONENT_PATHS.has(loc)
  );
  assert.deepEqual(
    unexpectedComponentBareHits,
    [],
    `Unexpected bare untyped objects in components.schemas: ${unexpectedComponentBareHits.join(', ')}`
  );
  const staleAllowlistEntries = [...ALLOWED_DYNAMIC_MAP_COMPONENT_PATHS].filter(
    (loc) => !bareComponentHits.includes(loc)
  );
  assert.deepEqual(
    staleAllowlistEntries,
    [],
    `Stale entries in ALLOWED_DYNAMIC_MAP_COMPONENT_PATHS: ${staleAllowlistEntries.join(', ')}`
  );
  assert.deepEqual(
    unresolvedRefs,
    [],
    `Unresolved OpenAPI $ref pointers found: ${unresolvedRefs.join(', ')}`
  );

  // DOS/Rate#4910: OpenAPI parity guard for all 27 public cached GET endpoints
  // (Cache-Control healthy + degraded no-store semantics and exact 4xx/500/503 contracts).
  const cacheControlComponent = spec.components.headers['Cache-Control'];
  assert.ok(
    cacheControlComponent,
    'components.headers["Cache-Control"] must be declared'
  );
  assert.match(cacheControlComponent.description, /s-maxage/);
  assert.match(cacheControlComponent.description, /no-store/);

  interface PublicCachedRouteContract {
    healthyCacheControl: string;
    degraded200NoStore: boolean;
    expectedStatuses: readonly string[];
    notFoundCacheControl?: string;
    cacheSourceFile?: string;
  }

  const PUBLIC_CACHED_GET_CONTRACTS: Record<string, PublicCachedRouteContract> =
    {
      '/api/v1/rate/products': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/products/{slug}': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '500', '503'],
      },
      '/api/v1/rate/item-size/{slug}': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '500', '503'],
      },
      '/api/v1/rate/og': {
        healthyCacheControl:
          'public, s-maxage=3600, stale-while-revalidate=86400',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '404', '429', '500', '503'],
        notFoundCacheControl: 'public, max-age=0, s-maxage=60',
        cacheSourceFile: 'lib/og-truth-card.tsx',
      },
      '/api/v1/rate/markdown': {
        healthyCacheControl:
          'public, s-maxage=300, stale-while-revalidate=3600',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '404', '429', '500', '503'],
      },
      '/api/v1/rate/chains/{slug}/branches': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '500', '503'],
        cacheSourceFile: 'server/rate/chain-branches-api.ts',
      },
      '/api/v1/rate/compare': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/versus': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '404', '500', '503'],
      },
      '/api/v1/rate/watchlist': {
        healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=120',
        degraded200NoStore: true,
        expectedStatuses: ['200', '500'],
      },
      '/api/v1/rate/combo-cart': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/ai-digest': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/buy-or-wait': {
        healthyCacheControl: 'public, s-maxage=120, stale-while-revalidate=300',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '404', '429', '500', '503'],
      },
      '/api/v1/rate/lookup': {
        healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=120',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/origin-evidence/{uid}': {
        healthyCacheControl: 'public, max-age=31536000, immutable',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '429', '500', '503'],
        notFoundCacheControl: 'public, s-maxage=60, stale-while-revalidate=120',
      },
      '/api/v1/rate/origin-lookup': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=900',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/inspect': {
        healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=120',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/extension/lookup': {
        healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=120',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '429', '500', '503'],
      },
      '/api/v1/rate/merchants': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/merchants/directory': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/merchants/{id}': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '500', '503'],
      },
      '/api/v1/rate/reviews': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '404', '429', '500', '503'],
      },
      '/api/v1/rate/stats': {
        healthyCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
        degraded200NoStore: false,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/leaderboard': {
        healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/deals': {
        healthyCacheControl: 'public, s-maxage=120, stale-while-revalidate=300',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '500', '503'],
      },
      '/api/v1/rate/requests': {
        healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=60',
        degraded200NoStore: true,
        expectedStatuses: ['200', '500'],
      },
      '/api/v1/rate/businesses': {
        healthyCacheControl: 'public, s-maxage=120, stale-while-revalidate=300',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '500'],
        cacheSourceFile: 'server/rate/businesses.ts',
      },
      '/api/v1/rate/businesses/{slug}': {
        healthyCacheControl: 'public, s-maxage=120, stale-while-revalidate=300',
        degraded200NoStore: true,
        expectedStatuses: ['200', '400', '404', '500', '503'],
        cacheSourceFile: 'server/rate/businesses.ts',
      },
      '/api/v1/rate/openapi': {
        healthyCacheControl:
          'public, s-maxage=3600, stale-while-revalidate=86400',
        degraded200NoStore: false,
        expectedStatuses: ['200', '500'],
        cacheSourceFile: 'server/rate/openapi-route.ts',
      },
      '/api/v1/rate/openapi.json': {
        healthyCacheControl:
          'public, s-maxage=3600, stale-while-revalidate=86400',
        degraded200NoStore: false,
        expectedStatuses: ['200', '500'],
        cacheSourceFile: 'server/rate/openapi-route.ts',
      },
    };

  // Exhaustively partition every /api/v1/rate/**/route.ts exporting GET into
  // either PUBLIC_CACHED_GET_CONTRACTS or NON_PUBLIC_CACHED_GET_ROUTES, and
  // cross-check live route/delegated source files against each contract so a
  // newly added public cached route or changed Cache-Control header fails CI.
  const webSrcDir = fileURLToPath(new URL('../../..', import.meta.url));
  const PUBLIC_CDN_CACHE_RE = /public,\s*(?:s-maxage=|max-age=)/;
  const DEGRADED_NO_STORE_RE =
    /'[^'\n]*\bno-store\b[^'\n]*'|"[^"\n]*\bno-store\b[^"\n]*"|`[^`\n]*\bno-store\b[^`\n]*`|\b[A-Z0-9_]*NO_STORE[A-Z0-9_]*\b/;
  assert.match("'no-store'", DEGRADED_NO_STORE_RE);
  assert.match('"no-store"', DEGRADED_NO_STORE_RE);
  assert.match('headers: NO_STORE_HEADERS', DEGRADED_NO_STORE_RE);
  assert.doesNotMatch('// no-store comment only', DEGRADED_NO_STORE_RE);
  const resolveSingleHopImportFiles = (source: string): string[] => {
    const resolved: string[] = [];
    for (const match of source.matchAll(
      /from\s+['"]@\/((?:server\/rate|lib)\/[^'"]+)['"]/g
    )) {
      const rel = match[1];
      if (!rel) continue;
      for (const ext of ['.ts', '.tsx']) {
        const candidate = path.join(webSrcDir, `${rel}${ext}`);
        if (fs.existsSync(candidate)) {
          resolved.push(candidate);
          break;
        }
      }
    }
    return resolved;
  };
  const routeFilePathForApiPath = (apiPath: string): string => {
    const relSegments = apiPath
      .replace(/^\/api\/v1\/rate\//, '')
      .split('/')
      .map((seg) => seg.replace(/^\{([^}]+)\}$/, '[$1]'));
    return path.join(apiV1RateDir, ...relSegments, 'route.ts');
  };

  const NON_PUBLIC_CACHED_GET_ROUTES = new Set<string>([
    '/api/v1/rate/admin/businesses',
    '/api/v1/rate/admin/place-claims',
    '/api/v1/rate/admin/place-photos',
    '/api/v1/rate/admin/reviews',
    '/api/v1/rate/assistant/sessions',
    '/api/v1/rate/business',
    '/api/v1/rate/business/listings',
    '/api/v1/rate/email/preferences',
    '/api/v1/rate/email/unsubscribe',
    '/api/v1/rate/merchants/{id}/bait-report',
    '/api/v1/rate/places/{id}/claim',
    '/api/v1/rate/places/{id}/google-photos',
    '/api/v1/rate/places/{id}/photos',
    '/api/v1/rate/products/{slug}/social-link',
    '/api/v1/rate/rewards/summary',
    '/api/v1/rate/watchlist/unsubscribe',
  ]);

  const discoveredGetRoutes = discoveredRoutes
    .filter((r) => r.methods.includes('get'))
    .map((r) => r.apiPath);
  for (const apiPath of discoveredGetRoutes) {
    const isPublicCached = Object.prototype.hasOwnProperty.call(
      PUBLIC_CACHED_GET_CONTRACTS,
      apiPath
    );
    const isNonPublicCached = NON_PUBLIC_CACHED_GET_ROUTES.has(apiPath);
    assert.ok(
      isPublicCached !== isNonPublicCached,
      `GET ${apiPath} must belong to exactly one of PUBLIC_CACHED_GET_CONTRACTS or NON_PUBLIC_CACHED_GET_ROUTES`
    );

    const routeFile = routeFilePathForApiPath(apiPath);
    const routeSource = fs.readFileSync(routeFile, 'utf8');
    if (isNonPublicCached) {
      assert.equal(
        PUBLIC_CDN_CACHE_RE.test(routeSource),
        false,
        `Non-public-cached route ${apiPath} must not emit public s-maxage/max-age directly`
      );
      continue;
    }

    const contract = PUBLIC_CACHED_GET_CONTRACTS[apiPath]!;
    const sourceTexts = [routeSource];
    if (contract.cacheSourceFile) {
      sourceTexts.push(
        fs.readFileSync(path.join(webSrcDir, contract.cacheSourceFile), 'utf8')
      );
    } else {
      for (const hop of resolveSingleHopImportFiles(routeSource)) {
        sourceTexts.push(fs.readFileSync(hop, 'utf8'));
      }
    }
    const combinedSource = sourceTexts.join('\n');
    assert.ok(
      combinedSource.includes(contract.healthyCacheControl),
      `Live route source for GET ${apiPath} must still emit "${contract.healthyCacheControl}"`
    );
    if (contract.degraded200NoStore) {
      assert.match(
        combinedSource,
        DEGRADED_NO_STORE_RE,
        `Live route source for GET ${apiPath} must implement degraded Cache-Control: no-store`
      );
    }
    if (contract.notFoundCacheControl) {
      assert.ok(
        routeSource.includes(contract.notFoundCacheControl),
        `Live route source for GET ${apiPath} must still emit 404 Cache-Control "${contract.notFoundCacheControl}"`
      );
    }
  }

  for (const [apiPath, contract] of Object.entries(
    PUBLIC_CACHED_GET_CONTRACTS
  )) {
    const getOp = spec.paths[apiPath]?.get;
    assert.ok(getOp, `GET ${apiPath} must exist in OpenAPI spec`);

    const documentedStatuses = Object.keys(getOp.responses).sort();
    assert.deepEqual(
      documentedStatuses,
      [...contract.expectedStatuses].sort(),
      `GET ${apiPath} documented HTTP statuses must match live route handler exactly`
    );

    const resp200 = getOp.responses['200'];
    const cc200 = resp200?.headers?.['Cache-Control'];
    assert.ok(
      cc200,
      `GET ${apiPath} 200 response must document Cache-Control header`
    );
    assert.equal(
      cc200.schema.example,
      contract.healthyCacheControl,
      `GET ${apiPath} 200 Cache-Control example must match healthy route header`
    );
    assert.match(
      cc200.description,
      /no-store/,
      `GET ${apiPath} 200 Cache-Control description must document no-store policy`
    );
    if (contract.degraded200NoStore) {
      assert.match(
        cc200.description,
        /Returns `no-store` when/i,
        `GET ${apiPath} 200 Cache-Control description must explicitly document degraded no-store trigger`
      );
    }

    for (const status of contract.expectedStatuses) {
      if (status === '200') continue;
      const errResp: (typeof getOp.responses)[string] | undefined =
        getOp.responses[status];
      assert.ok(errResp, `GET ${apiPath} must document HTTP ${status}`);
      const errCc:
        | {
            description: string;
            schema: { type: string; example?: string | number };
          }
        | undefined = errResp.headers?.['Cache-Control'];
      assert.ok(
        errCc,
        `GET ${apiPath} HTTP ${status} must document Cache-Control header`
      );
      const expectedErrCc =
        status === '404' && contract.notFoundCacheControl
          ? contract.notFoundCacheControl
          : 'no-store';
      assert.equal(
        errCc.schema.example,
        expectedErrCc,
        `GET ${apiPath} HTTP ${status} Cache-Control example must match route behavior`
      );
      if (status === '404' && apiPath === '/api/v1/rate/og') {
        assert.match(
          errCc.description,
          /no-store/,
          'GET /api/v1/rate/og 404 Cache-Control must document degraded no-store fallback'
        );
      }
      const jsonSchema = errResp.content?.['application/json']?.schema as
        { $ref?: string } | undefined;
      assert.equal(
        jsonSchema?.$ref,
        '#/components/schemas/ApiError',
        `GET ${apiPath} HTTP ${status} must reference ApiError schema`
      );
    }
  }

  // DOS/Rate#4924: /api/v1/rate/og and /api/v1/rate/deals 200 Cache-Control
  // degradedReason docs stay aligned with #4908 degraded no-store triggers.
  const og200CacheDesc =
    spec.paths['/api/v1/rate/og']?.get?.responses['200']?.headers?.[
      'Cache-Control'
    ]?.description ?? '';
  assert.match(
    og200CacheDesc,
    /`type=deals`/,
    'GET /api/v1/rate/og 200 Cache-Control degradedReason must cover type=deals'
  );
  assert.match(
    og200CacheDesc,
    /item-link/i,
    'GET /api/v1/rate/og 200 Cache-Control degradedReason must cover type=deals item-link degradation'
  );
  const deals200CacheDesc =
    spec.paths['/api/v1/rate/deals']?.get?.responses['200']?.headers?.[
      'Cache-Control'
    ]?.description ?? '';
  assert.match(
    deals200CacheDesc,
    /category map/i,
    'GET /api/v1/rate/deals 200 Cache-Control degradedReason must cover category map degradation'
  );
  assert.match(
    deals200CacheDesc,
    /item-link/i,
    'GET /api/v1/rate/deals 200 Cache-Control degradedReason must cover item-link degradation'
  );

  // Verify /api/v1/rate/markdown 429 documents code: RATE_LIMIT_EXCEEDED
  // (aligned with Wave 184 hardened markdownJsonErrorResponse(429, ..., { code: 'RATE_LIMIT_EXCEEDED' })).
  assert.match(
    spec.paths['/api/v1/rate/markdown']?.get?.responses['429']?.description ??
      '',
    /RATE_LIMIT_EXCEEDED/,
    'GET /api/v1/rate/markdown 429 must document code: RATE_LIMIT_EXCEEDED'
  );

  // DOS/Rate#6545: deployment-scope 429 header omission on watchlist intent-match and intent-check.
  for (const intentCase of [
    {
      apiPath: '/api/v1/rate/watchlist/intent-match',
      expectedScopeText: /client-scope 429/,
      expectedDeploymentMessage:
        'Shopping intent matching is temporarily at deployment capacity. Please retry shortly.',
    },
    {
      apiPath: '/api/v1/rate/watchlist/intent-check',
      expectedScopeText: /client-scope and ingress-scope 429/,
      expectedDeploymentMessage:
        'Shopping intent checking is temporarily at deployment capacity. Please retry shortly.',
    },
  ] as const) {
    const resp429 = spec.paths[intentCase.apiPath]?.post?.responses['429'];
    assert.ok(resp429, `POST ${intentCase.apiPath} 429 must exist`);
    assert.match(resp429.description, /RATE_LIMIT_EXCEEDED/);
    assert.doesNotMatch(
      resp429.description,
      /scope === "deployment"/,
      `POST ${intentCase.apiPath} 429 description must not reference internal scope === "deployment"`
    );
    assert.match(
      resp429.description,
      /no `scope` field is returned/i,
      `POST ${intentCase.apiPath} 429 description must clarify that no scope field is returned`
    );
    assert.match(resp429.description, /Retry-After, X-Rate-Data-Freshness/);
    assert.ok(
      resp429.description.includes(intentCase.expectedDeploymentMessage),
      `POST ${intentCase.apiPath} 429 description must include deployment capacity message`
    );
    const headers429 = resp429.headers ?? {};
    assert.equal(headers429['Cache-Control']?.schema?.example, 'no-store');
    assert.equal(headers429.Vary?.schema?.example, 'Origin');
    assert.equal(headers429['Retry-After']?.schema?.example, 60);
    assert.equal(
      headers429['X-Rate-Data-Freshness']?.schema?.example,
      'unknown'
    );
    assert.equal(
      headers429['Access-Control-Expose-Headers']?.schema?.example,
      'Retry-After, X-Rate-Data-Freshness'
    );
    assert.match(
      headers429['Access-Control-Expose-Headers']?.description ?? '',
      /Retry-After, X-Rate-Data-Freshness.*deployment-scope/
    );
    assert.match(
      headers429['Access-Control-Expose-Headers']?.description ?? '',
      intentCase.expectedScopeText
    );
    for (const rlHeader of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
    ] as const) {
      assert.match(
        headers429[rlHeader]?.description ?? '',
        /omitted on deployment-scope 429 denials/,
        `POST ${intentCase.apiPath} 429 ${rlHeader} must document deployment-scope omission`
      );
    }
    assert.match(
      headers429['RateLimit-Remaining']?.description ?? '',
      intentCase.expectedScopeText
    );
    assert.equal(headers429['RateLimit-Limit']?.schema?.example, 20);
    assert.equal(headers429['RateLimit-Policy']?.schema?.example, '20;w=60');
  }

  // DOS/Rate#6560: /api/v1/rate/ai-digest optional filter query parameters.
  const aiDigestGet = spec.paths['/api/v1/rate/ai-digest']?.get;
  assert.ok(aiDigestGet, 'GET /api/v1/rate/ai-digest must exist');
  const aiDigestOfficialOnly = aiDigestGet.parameters?.find(
    (p) => p.name === 'officialOnly'
  );
  const aiDigestPlatform = aiDigestGet.parameters?.find(
    (p) => p.name === 'platform'
  );
  const aiDigestMinTrust = aiDigestGet.parameters?.find(
    (p) => p.name === 'minTrust'
  );
  assert.equal(aiDigestOfficialOnly?.in, 'query');
  assert.equal(aiDigestOfficialOnly?.required, false);
  assert.equal(aiDigestOfficialOnly?.schema?.type, 'boolean');
  assert.equal(aiDigestOfficialOnly?.schema?.default, false);
  assert.equal(aiDigestPlatform?.in, 'query');
  assert.equal(aiDigestPlatform?.required, false);
  assert.equal(aiDigestPlatform?.schema?.type, 'string');
  assert.equal(aiDigestPlatform?.schema?.default, 'all');
  assert.deepEqual(aiDigestPlatform?.schema?.enum, [
    ...EXTENSION_MARKETPLACES,
    'all',
  ]);
  assert.equal(aiDigestMinTrust?.in, 'query');
  assert.equal(aiDigestMinTrust?.required, false);
  assert.equal(aiDigestMinTrust?.schema?.type, 'number');
  assert.equal(aiDigestMinTrust?.schema?.minimum, 0);
  assert.equal(aiDigestMinTrust?.schema?.maximum, 100);
  assert.equal(aiDigestMinTrust?.schema?.default, 0);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      aiDigestMinTrust?.schema ?? {},
      'multipleOf'
    ),
    false,
    'ai-digest minTrust query schema must omit multipleOf to avoid IEEE-754 strict-Ajv failures'
  );
  assert.match(
    aiDigestMinTrust?.description ?? '',
    /1 decimal place/i,
    'ai-digest minTrust query description must document 1-decimal-place precision'
  );
  assert.doesNotMatch(
    aiDigestMinTrust?.description ?? '',
    /[\u2013\u2014]/,
    'ai-digest minTrust query description must use ASCII hyphens only'
  );
  for (const code of [
    'INVALID_OFFICIAL_ONLY',
    'INVALID_PLATFORM',
    'INVALID_MIN_TRUST',
  ]) {
    assert.ok(
      aiDigestGet.responses['400']?.description.includes(code),
      `ai-digest 400 description must mention ${code}`
    );
  }
  const aiDigestPayloadSchema = spec.components.schemas.AiDigestPayload as {
    required?: string[];
    properties?: Record<string, OpenApiPropertyDoc>;
  };
  for (const field of ['officialOnly', 'platform', 'minTrust'] as const) {
    assert.ok(
      aiDigestPayloadSchema.required?.includes(field),
      `AiDigestPayload required must include ${field}`
    );
    assert.ok(
      aiDigestPayloadSchema.properties?.[field],
      `AiDigestPayload properties must include ${field}`
    );
  }
  assert.equal(aiDigestPayloadSchema.properties?.officialOnly?.type, 'boolean');
  assert.equal(aiDigestPayloadSchema.properties?.platform?.type, 'string');
  assert.deepEqual(aiDigestPayloadSchema.properties?.platform?.enum, [
    ...EXTENSION_MARKETPLACES,
    'all',
  ]);
  assert.equal(aiDigestPayloadSchema.properties?.minTrust?.type, 'number');
  assert.equal(aiDigestPayloadSchema.properties?.minTrust?.minimum, 0);
  assert.equal(aiDigestPayloadSchema.properties?.minTrust?.maximum, 100);
  assert.equal(
    (aiDigestPayloadSchema.properties?.minTrust as { default?: unknown })
      ?.default,
    0
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      aiDigestPayloadSchema.properties?.minTrust ?? {},
      'multipleOf'
    ),
    false,
    'AiDigestPayload.minTrust schema must omit multipleOf to avoid IEEE-754 strict-Ajv failures'
  );
  assert.match(
    String(aiDigestPayloadSchema.properties?.minTrust?.description ?? ''),
    /1 decimal place/i,
    'AiDigestPayload.minTrust description must document 1-decimal-place precision'
  );
  assert.doesNotMatch(
    String(aiDigestPayloadSchema.properties?.minTrust?.description ?? ''),
    /[\u2013\u2014]/,
    'AiDigestPayload.minTrust description must use ASCII hyphens only'
  );

  // DOS/Rate#6571: non-dyadic 1-decimal values pass both OpenAPI bounds and server parser without IEEE-754 multipleOf hazards.
  const minTrustSamples = [0, 0.1, 0.3, 1.4, 85.7, 100];
  const minTrustSchemas = [
    aiDigestMinTrust?.schema,
    aiDigestPayloadSchema.properties?.minTrust,
  ];
  for (const sample of minTrustSamples) {
    assert.equal(
      parseAiDigestMinTrustStrict(String(sample)),
      sample,
      `parseAiDigestMinTrustStrict must accept ${sample}`
    );
    for (const schema of minTrustSchemas) {
      assert.equal(typeof sample, schema?.type);
      assert.ok(sample >= Number(schema?.minimum));
      assert.ok(sample <= Number(schema?.maximum));
      assert.equal(
        (schema as { multipleOf?: unknown } | undefined)?.multipleOf,
        undefined
      );
    }
  }

  // DOS/Rate#6558: /api/v1/rate/ai-digest 200 headers include RateLimit-*, Content-Signal, and X-Markdown-Tokens.
  const aiDigest200Headers = aiDigestGet.responses['200']?.headers ?? {};
  assert.equal(aiDigest200Headers['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(aiDigest200Headers['RateLimit-Remaining']?.schema?.example, 60);
  assert.equal(aiDigest200Headers['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(
    aiDigest200Headers['RateLimit-Policy']?.schema?.example,
    '60;w=60'
  );
  assert.equal(
    aiDigest200Headers['Content-Signal']?.schema?.example,
    'ai-train=yes, search=yes, ai-input=yes'
  );
  assert.equal(
    aiDigest200Headers['X-Markdown-Tokens']?.schema?.type,
    'integer'
  );
  for (const hName of [
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
    'Content-Signal',
    'X-Markdown-Tokens',
    'X-Robots-Tag',
  ]) {
    assert.doesNotMatch(
      String(aiDigest200Headers[hName]?.description ?? ''),
      /[\u2013\u2014]/,
      `ai-digest 200 header ${hName} description must use ASCII hyphens only`
    );
  }

  // DOS/Rate#6585: both Markdown-emitting operations document the runtime Access-Control-Expose-Headers.
  const baseExposeHeaders =
    'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness';
  const markdownExposeHeaders = `${baseExposeHeaders}, Content-Signal, X-Markdown-Tokens`;
  for (const apiPath of ['/api/v1/rate/markdown', '/api/v1/rate/ai-digest']) {
    const exposeHeader =
      spec.paths[apiPath]?.get?.responses['200']?.headers?.[
        'Access-Control-Expose-Headers'
      ];
    assert.ok(
      exposeHeader,
      `${apiPath} 200 must document Access-Control-Expose-Headers`
    );
    assert.equal(exposeHeader.schema?.type, 'string');
    assert.equal(exposeHeader.schema?.example, markdownExposeHeaders);
    assert.doesNotMatch(String(exposeHeader.description), /[\u2013\u2014]/);
  }
  // DOS/Rate#6975: ai-digest 200 OpenAPI headers match live JSON and Markdown runtime headers.
  assert.match(
    String(aiDigest200Headers['Content-Signal']?.description ?? ''),
    /format=json.*format=markdown/i,
    'ai-digest Content-Signal must document emission on both JSON and Markdown 200 responses'
  );
  assert.equal(
    aiDigest200Headers['X-Robots-Tag']?.schema?.type,
    'string',
    'ai-digest 200 must document X-Robots-Tag schema type'
  );
  assert.equal(
    aiDigest200Headers['X-Robots-Tag']?.schema?.example,
    'noindex',
    'ai-digest 200 must document X-Robots-Tag: noindex'
  );
  assert.match(
    String(aiDigest200Headers['X-Robots-Tag']?.description ?? ''),
    /format=json.*format=markdown/i,
    'ai-digest X-Robots-Tag must document emission on both JSON and Markdown 200 responses'
  );
  const aiDigestExposeDesc = String(
    aiDigest200Headers['Access-Control-Expose-Headers']?.description ?? ''
  );
  assert.ok(
    aiDigestExposeDesc.includes(`\`${markdownExposeHeaders}\``),
    'ai-digest must document the full markdown expose header list for both JSON and Markdown 200 responses'
  );
  assert.match(
    aiDigestExposeDesc,
    /format=json.*format=markdown/i,
    'ai-digest Access-Control-Expose-Headers must document emission on both JSON and Markdown 200 responses'
  );

  // DOS/Rate#6596, #7039: GET /buy-or-wait 200 documents runtime Markdown Access-Control-Expose-Headers parity.
  const {
    PUBLIC_API_BASE_EXPOSE_HEADERS,
    PUBLIC_API_MARKDOWN_EXPOSE_HEADERS: buyOrWaitMarkdownExposeHeaders,
  } = await import('@/server/rate/api-handler');
  const buyOrWaitExposeHeader =
    spec.paths['/api/v1/rate/buy-or-wait']?.get?.responses['200']?.headers?.[
      'Access-Control-Expose-Headers'
    ];
  assert.ok(
    buyOrWaitExposeHeader,
    '/api/v1/rate/buy-or-wait 200 must document Access-Control-Expose-Headers'
  );
  assert.equal(buyOrWaitExposeHeader.schema?.type, 'string');
  assert.equal(
    buyOrWaitExposeHeader.schema?.example,
    buyOrWaitMarkdownExposeHeaders
  );
  assert.doesNotMatch(
    String(buyOrWaitExposeHeader.description ?? ''),
    /[\u2013\u2014]/
  );

  // DOS/Rate#6611: GET /combo-cart 200 documents runtime rate-limit, freshness, nosniff, and CORS headers.
  const comboCart200Headers = comboCartGet.responses['200']?.headers ?? {};
  assert.equal(
    comboCart200Headers['X-Content-Type-Options']?.schema?.example,
    'nosniff'
  );
  assert.equal(
    comboCart200Headers['X-Rate-Data-Freshness']?.schema?.type,
    'string'
  );
  assert.equal(comboCart200Headers['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(comboCart200Headers['RateLimit-Remaining']?.schema?.example, 60);
  assert.equal(comboCart200Headers['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(
    comboCart200Headers['RateLimit-Policy']?.schema?.example,
    '60;w=60'
  );
  assert.equal(
    comboCart200Headers['Access-Control-Expose-Headers']?.schema?.type,
    'string'
  );
  assert.equal(
    comboCart200Headers['Access-Control-Expose-Headers']?.schema?.example,
    PUBLIC_API_BASE_EXPOSE_HEADERS
  );
  for (const hName of [
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
  ]) {
    assert.match(
      String(comboCart200Headers[hName]?.description ?? ''),
      /static policy.*degraded/i,
      `/combo-cart 200 header ${hName} must document static-policy behavior on both healthy and degraded 200s`
    );
  }
  for (const hName of [
    'X-Content-Type-Options',
    'X-Rate-Data-Freshness',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
    'Access-Control-Expose-Headers',
  ]) {
    assert.ok(
      comboCart200Headers[hName],
      `/api/v1/rate/combo-cart 200 must document ${hName}`
    );
    assert.doesNotMatch(
      String(comboCart200Headers[hName]?.description ?? ''),
      /[\u2013\u2014]/,
      `/combo-cart 200 header ${hName} description must use ASCII hyphens only`
    );
  }
  // Verify parity with runtime static policy helper used on /combo-cart 200s.
  const { buildPublicPolicyRateLimitHeaders } =
    await import('@/server/rate/api-handler');
  const comboCartPolicyHeaders = buildPublicPolicyRateLimitHeaders(60, 60);
  assert.equal(
    String(comboCart200Headers['RateLimit-Limit']?.schema?.example),
    comboCartPolicyHeaders['RateLimit-Limit']
  );
  assert.equal(
    String(comboCart200Headers['RateLimit-Remaining']?.schema?.example),
    comboCartPolicyHeaders['RateLimit-Remaining']
  );
  assert.equal(
    String(comboCart200Headers['RateLimit-Reset']?.schema?.example),
    comboCartPolicyHeaders['RateLimit-Reset']
  );
  assert.equal(
    comboCart200Headers['RateLimit-Policy']?.schema?.example,
    comboCartPolicyHeaders['RateLimit-Policy']
  );

  // DOS/Rate#6623: GET /openapi and /openapi.json 200 document static runtime headers.
  const { RATE_DATA_FRESHNESS_HEADER_SPEC } = await import('../openapi');
  const openApiPolicyHeaders = buildPublicPolicyRateLimitHeaders(120, 60);
  for (const apiPath of [
    '/api/v1/rate/openapi',
    '/api/v1/rate/openapi.json',
  ] as const) {
    const openApi200Headers =
      spec.paths[apiPath]?.get?.responses['200']?.headers ?? {};
    assert.equal(
      openApi200Headers['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      openApi200Headers['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(openApi200Headers['RateLimit-Limit']?.schema?.example),
      openApiPolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(openApi200Headers['RateLimit-Remaining']?.schema?.example),
      openApiPolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(openApi200Headers['RateLimit-Reset']?.schema?.example),
      openApiPolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      openApi200Headers['RateLimit-Policy']?.schema?.example,
      openApiPolicyHeaders['RateLimit-Policy']
    );
    assert.equal(
      openApi200Headers['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(
        openApi200Headers[hName],
        `${apiPath} 200 must document ${hName}`
      );
      assert.doesNotMatch(
        String(openApi200Headers[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
  }

  // DOS/Rate#6623: POST intent-parse, intent-match, and intent-check 200 headers.
  for (const intentSpec of [
    {
      apiPath: '/api/v1/rate/watchlist/intent-parse',
      limit: 60,
      remaining: 59,
      policy: '60;w=60',
      hasFreshness: false,
      exposeHeaders:
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After',
    },
    {
      apiPath: '/api/v1/rate/watchlist/intent-match',
      limit: 20,
      remaining: 19,
      policy: '20;w=60',
      hasFreshness: true,
      exposeHeaders:
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
    },
    {
      apiPath: '/api/v1/rate/watchlist/intent-check',
      limit: 20,
      remaining: 19,
      policy: '20;w=60',
      hasFreshness: true,
      exposeHeaders:
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
    },
  ] as const) {
    const resp200 = spec.paths[intentSpec.apiPath]?.post?.responses['200'];
    assert.ok(resp200, `POST ${intentSpec.apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(headers200['Cache-Control']?.schema?.example, 'no-store');
    assert.equal(headers200.Vary?.schema?.example, 'Origin');
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      headers200['RateLimit-Limit']?.schema?.example,
      intentSpec.limit
    );
    assert.equal(
      headers200['RateLimit-Remaining']?.schema?.example,
      intentSpec.remaining
    );
    assert.equal(headers200['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      intentSpec.policy
    );
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      intentSpec.exposeHeaders
    );
    if (intentSpec.hasFreshness) {
      assert.ok(
        headers200['X-Rate-Data-Freshness'],
        `POST ${intentSpec.apiPath} 200 must document X-Rate-Data-Freshness`
      );
    } else {
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          headers200,
          'X-Rate-Data-Freshness'
        ),
        false,
        `POST ${intentSpec.apiPath} 200 must omit X-Rate-Data-Freshness`
      );
      assert.match(
        resp200.description,
        /omits `X-Rate-Data-Freshness`/i,
        `POST ${intentSpec.apiPath} 200 description must note omitted X-Rate-Data-Freshness`
      );
    }
    if (intentSpec.apiPath === '/api/v1/rate/watchlist/intent-check') {
      assert.match(
        resp200.description,
        /60\/min.*ingress/i,
        'POST intent-check 200 description must note 60/min ingress burst quota'
      );
      assert.match(
        resp200.description,
        /20\/min.*client/i,
        'POST intent-check 200 description must note 20/min client match-unit quota'
      );
      assert.match(
        String(headers200['RateLimit-Limit']?.description ?? ''),
        /60\/min.*ingress/i,
        'POST intent-check 200 RateLimit-Limit must note separate 60/min ingress limit'
      );
    }
    assert.doesNotMatch(resp200.description, /[\u2013\u2014]/);
    for (const [hName, hSpec] of Object.entries(headers200)) {
      assert.doesNotMatch(
        String(hSpec?.description ?? ''),
        /[\u2013\u2014]/,
        `POST ${intentSpec.apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
  }

  // DOS/Rate#6648: GET /lookup, /inspect, and /origin-lookup 200 document all 7 runtime headers.
  const inspectPolicyHeaders = buildPublicPolicyRateLimitHeaders(30, 60);
  for (const apiPath of [
    '/api/v1/rate/lookup',
    '/api/v1/rate/inspect',
    '/api/v1/rate/origin-lookup',
  ] as const) {
    const resp200 = spec.paths[apiPath]?.get?.responses['200'];
    assert.ok(resp200, `GET ${apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      headers200['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      inspectPolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      inspectPolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      inspectPolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      inspectPolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '30;w=60');
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(headers200[hName], `${apiPath} 200 must document ${hName}`);
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
    if (apiPath === '/api/v1/rate/origin-lookup') {
      assert.match(
        String(headers200['RateLimit-Remaining']?.description ?? ''),
        /fresh=1.*10\/min/i,
        '/origin-lookup 200 RateLimit-Remaining must document live ?fresh=1 10/min bucket behavior'
      );
      assert.match(
        String(headers200['RateLimit-Limit']?.description ?? ''),
        /static policy.*degraded/i,
        '/origin-lookup 200 RateLimit-Limit must document static policy on normal/degraded 200s'
      );
      assert.match(
        String(headers200['RateLimit-Policy']?.description ?? ''),
        /10;w=60/,
        '/origin-lookup 200 RateLimit-Policy must note 10;w=60 on ?fresh=1'
      );
    } else {
      assert.match(
        String(headers200['RateLimit-Remaining']?.description ?? ''),
        /static policy/i,
        `${apiPath} 200 RateLimit-Remaining must document static policy behavior`
      );
    }
  }

  // DOS/Rate#6649: GET /deals, /compare, and /versus 200 document all 7 runtime headers (120;w=60).
  const public120PolicyHeaders = buildPublicPolicyRateLimitHeaders(120, 60);
  for (const apiPath of [
    '/api/v1/rate/deals',
    '/api/v1/rate/compare',
    '/api/v1/rate/versus',
  ] as const) {
    const resp200 = spec.paths[apiPath]?.get?.responses['200'];
    assert.ok(resp200, `GET ${apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      headers200['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      public120PolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      public120PolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      public120PolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      public120PolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '120;w=60');
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(headers200[hName], `${apiPath} 200 must document ${hName}`);
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /static policy/i,
      `${apiPath} 200 RateLimit-Remaining must document static policy behavior`
    );
  }

  // DOS/Rate#6661: GET /extension/lookup 200 documents 60;w=60 and omits X-Rate-Data-Freshness.
  {
    const extLookup200 =
      spec.paths['/api/v1/rate/extension/lookup']?.get?.responses['200'];
    assert.ok(extLookup200, 'GET /api/v1/rate/extension/lookup 200 must exist');
    const headers200 = extLookup200.headers ?? {};
    const extPolicyHeaders = buildPublicPolicyRateLimitHeaders(60, 60);
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      headers200['X-Rate-Data-Freshness'],
      undefined,
      '/api/v1/rate/extension/lookup 200 must not document X-Rate-Data-Freshness'
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      extPolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      extPolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      extPolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      extPolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '60;w=60');
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy'
    );
    assert.doesNotMatch(
      String(
        headers200['Access-Control-Expose-Headers']?.schema?.example ?? ''
      ),
      /X-Rate-Data-Freshness/
    );
    for (const hName of [
      'X-Content-Type-Options',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(
        headers200[hName],
        `/api/v1/rate/extension/lookup 200 must document ${hName}`
      );
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `/api/v1/rate/extension/lookup 200 header ${hName} description must use ASCII hyphens only`
      );
    }
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /static policy/i,
      '/api/v1/rate/extension/lookup 200 RateLimit-Remaining must document static policy behavior'
    );
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /still consumes/i,
      '/api/v1/rate/extension/lookup 200 RateLimit-Remaining must note quota consumption'
    );
  }

  // DOS/Rate#6661: GET /products, /products/{slug}, and /item-size/{slug} 200 document all 7 runtime headers (120;w=60).
  for (const apiPath of [
    '/api/v1/rate/products',
    '/api/v1/rate/products/{slug}',
    '/api/v1/rate/item-size/{slug}',
  ] as const) {
    const resp200 = spec.paths[apiPath]?.get?.responses['200'];
    assert.ok(resp200, `GET ${apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      headers200['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      public120PolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      public120PolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      public120PolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      public120PolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '120;w=60');
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(headers200[hName], `${apiPath} 200 must document ${hName}`);
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /static policy/i,
      `${apiPath} 200 RateLimit-Remaining must document static policy behavior`
    );
  }
  assert.match(
    String(
      spec.paths['/api/v1/rate/products']?.get?.responses['200']?.headers?.[
        'RateLimit-Remaining'
      ]?.description ?? ''
    ),
    /still consumes/i,
    '/api/v1/rate/products 200 RateLimit-Remaining must note quota consumption'
  );
  for (const apiPath of [
    '/api/v1/rate/products/{slug}',
    '/api/v1/rate/item-size/{slug}',
  ] as const) {
    const headers200 =
      spec.paths[apiPath]?.get?.responses['200']?.headers ?? {};
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /no per-caller counter is decremented/i,
      `${apiPath} 200 RateLimit-Remaining must note static CORS headers without a route limiter`
    );
    // DOS/Rate#6676: static policy descriptions from STATIC_PUBLIC_200_RUNTIME_HEADERS.
    assert.match(
      String(headers200['RateLimit-Limit']?.description ?? ''),
      /static policy limit \(120\)/i,
      `${apiPath} 200 RateLimit-Limit must describe static policy limit (120)`
    );
    assert.match(
      String(headers200['RateLimit-Reset']?.description ?? ''),
      /static policy window duration in seconds \(60\)/i,
      `${apiPath} 200 RateLimit-Reset must describe static policy window duration (60s)`
    );
    assert.match(
      String(headers200['RateLimit-Policy']?.description ?? ''),
      /static 120 req\/min policy/i,
      `${apiPath} 200 RateLimit-Policy must describe static 120 req/min policy`
    );
  }
  {
    // DOS/Rate#6676: GET /products 200 documents optional Server-Timing for variant-list responses only.
    const serverTimingHeader =
      spec.paths['/api/v1/rate/products']?.get?.responses['200']?.headers?.[
        'Server-Timing'
      ];
    assert.ok(
      serverTimingHeader,
      '/api/v1/rate/products 200 must document Server-Timing'
    );
    assert.equal(serverTimingHeader.schema?.type, 'string');
    assert.match(
      String(serverTimingHeader.schema?.example ?? ''),
      /;dur=\d/,
      '/api/v1/rate/products 200 Server-Timing example must use dur= format'
    );
    const serverTimingDesc = String(serverTimingHeader.description ?? '');
    assert.match(
      serverTimingDesc,
      /variant-list/i,
      '/api/v1/rate/products 200 Server-Timing description must specify variant-list responses'
    );
    assert.match(
      serverTimingDesc,
      /omitted on `group=item`/i,
      '/api/v1/rate/products 200 Server-Timing description must note omission on group=item'
    );
    assert.doesNotMatch(
      serverTimingDesc,
      /[\u2013\u2014]/,
      '/api/v1/rate/products 200 Server-Timing description must use ASCII hyphens only'
    );
  }

  // DOS/Rate#6662: GET /chains/{slug}/branches, /merchants*, /reviews, /stats, and /leaderboard 200 document all 8 runtime headers (120;w=60).
  for (const apiPath of [
    '/api/v1/rate/chains/{slug}/branches',
    '/api/v1/rate/merchants',
    '/api/v1/rate/merchants/directory',
    '/api/v1/rate/merchants/{id}',
    '/api/v1/rate/reviews',
    '/api/v1/rate/stats',
    '/api/v1/rate/leaderboard',
  ] as const) {
    const resp200 = spec.paths[apiPath]?.get?.responses['200'];
    assert.ok(resp200, `GET ${apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      headers200['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      public120PolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      public120PolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      public120PolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      public120PolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '120;w=60');
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'Cache-Control',
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(headers200[hName], `${apiPath} 200 must document ${hName}`);
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /static policy/i,
      `${apiPath} 200 RateLimit-Remaining must document static policy behavior`
    );
    assert.match(
      String(headers200['RateLimit-Reset']?.description ?? ''),
      /static policy window duration/i,
      `${apiPath} 200 RateLimit-Reset must document static policy window duration`
    );
  }
  for (const apiPath of [
    '/api/v1/rate/chains/{slug}/branches',
    '/api/v1/rate/merchants',
    '/api/v1/rate/merchants/directory',
    '/api/v1/rate/merchants/{id}',
    '/api/v1/rate/stats',
    '/api/v1/rate/leaderboard',
  ] as const) {
    assert.match(
      String(
        spec.paths[apiPath]?.get?.responses['200']?.headers?.[
          'RateLimit-Remaining'
        ]?.description ?? ''
      ),
      /no per-caller counter is decremented/i,
      `${apiPath} 200 RateLimit-Remaining must note static CORS headers without a route limiter`
    );
  }
  assert.match(
    String(
      spec.paths['/api/v1/rate/leaderboard']?.get?.responses['200']?.headers?.[
        'RateLimit-Remaining'
      ]?.description ?? ''
    ),
    /degraded `no-store` responses/i,
    '/api/v1/rate/leaderboard 200 RateLimit-Remaining must mention degraded no-store responses'
  );
  assert.match(
    String(
      spec.paths['/api/v1/rate/leaderboard']?.get?.responses['200']?.headers?.[
        'RateLimit-Reset'
      ]?.description ?? ''
    ),
    /degraded `no-store` responses/i,
    '/api/v1/rate/leaderboard 200 RateLimit-Reset must mention degraded no-store responses'
  );
  {
    const reviews200Headers =
      spec.paths['/api/v1/rate/reviews']?.get?.responses['200']?.headers ?? {};
    assert.match(
      String(reviews200Headers['RateLimit-Limit']?.description ?? ''),
      /60 req\/min per client/,
      '/api/v1/rate/reviews GET 200 RateLimit-Limit must note enforced 60 req/min limit'
    );
    assert.match(
      String(reviews200Headers['RateLimit-Limit']?.description ?? ''),
      /20 req\/min per client and 300 req\/min globally/,
      '/api/v1/rate/reviews GET 200 RateLimit-Limit must note cursor quotas'
    );
    assert.match(
      String(reviews200Headers['RateLimit-Remaining']?.description ?? ''),
      /still consumes the enforced 60 req\/min quota/i,
      '/api/v1/rate/reviews GET 200 RateLimit-Remaining must note quota consumption'
    );
    assert.match(
      String(reviews200Headers['RateLimit-Limit']?.description ?? ''),
      /429 responses emit the tripped quota \(`RateLimit-Limit: 60`.*`20`.*`300`/,
      '/api/v1/rate/reviews GET 200 RateLimit-Limit must document tripped 60/20/300 quotas on 429'
    );
    assert.match(
      String(reviews200Headers['RateLimit-Policy']?.description ?? ''),
      /429 responses emit `RateLimit-Policy: 60;w=60`.*`20;w=60`.*`300;w=60`/i,
      '/api/v1/rate/reviews GET 200 RateLimit-Policy must document 60/20/300 policies on 429'
    );
    const reviews429Desc = String(
      spec.paths['/api/v1/rate/reviews']?.get?.responses['429']?.description ??
        ''
    );
    assert.match(
      reviews429Desc,
      /60;w=60/,
      '/api/v1/rate/reviews GET 429 description must document 60;w=60'
    );
    assert.match(
      reviews429Desc,
      /20;w=60/,
      '/api/v1/rate/reviews GET 429 description must document 20;w=60'
    );
    assert.match(
      reviews429Desc,
      /300;w=60/,
      '/api/v1/rate/reviews GET 429 description must document 300;w=60'
    );
  }
  {
    // DOS/Rate#6677: POST /api/v1/rate/reviews 429 declares 5/24h quota and RateLimit-Policy: 5;w=86400.
    const reviewsPost429Headers =
      spec.paths['/api/v1/rate/reviews']?.post?.responses['429']?.headers ?? {};
    assert.equal(
      reviewsPost429Headers['Retry-After']?.schema?.example,
      86_400,
      'POST /api/v1/rate/reviews 429 Retry-After must be 86400'
    );
    assert.equal(
      reviewsPost429Headers['RateLimit-Limit']?.schema?.example,
      5,
      'POST /api/v1/rate/reviews 429 RateLimit-Limit must be 5'
    );
    assert.equal(
      reviewsPost429Headers['RateLimit-Remaining']?.schema?.example,
      0,
      'POST /api/v1/rate/reviews 429 RateLimit-Remaining must be 0'
    );
    assert.equal(
      reviewsPost429Headers['RateLimit-Reset']?.schema?.example,
      86_400,
      'POST /api/v1/rate/reviews 429 RateLimit-Reset must be 86400'
    );
    assert.equal(
      reviewsPost429Headers['RateLimit-Policy']?.schema?.example,
      '5;w=86400',
      'POST /api/v1/rate/reviews 429 RateLimit-Policy must be 5;w=86400'
    );
  }

  // DOS/Rate#6673: GET /businesses, /businesses/{slug}, and /requests 200 document all 9 runtime headers (120;w=60).
  for (const apiPath of [
    '/api/v1/rate/businesses',
    '/api/v1/rate/businesses/{slug}',
    '/api/v1/rate/requests',
  ] as const) {
    const resp200 = spec.paths[apiPath]?.get?.responses['200'];
    assert.ok(resp200, `GET ${apiPath} 200 must exist`);
    const headers200 = resp200.headers ?? {};
    assert.equal(headers200.Vary?.schema?.example, 'Origin');
    assert.equal(
      headers200['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.deepEqual(
      headers200['X-Rate-Data-Freshness'],
      RATE_DATA_FRESHNESS_HEADER_SPEC
    );
    assert.equal(
      String(headers200['RateLimit-Limit']?.schema?.example),
      public120PolicyHeaders['RateLimit-Limit']
    );
    assert.equal(
      String(headers200['RateLimit-Remaining']?.schema?.example),
      public120PolicyHeaders['RateLimit-Remaining']
    );
    assert.equal(
      String(headers200['RateLimit-Reset']?.schema?.example),
      public120PolicyHeaders['RateLimit-Reset']
    );
    assert.equal(
      headers200['RateLimit-Policy']?.schema?.example,
      public120PolicyHeaders['RateLimit-Policy']
    );
    assert.equal(headers200['RateLimit-Policy']?.schema?.example, '120;w=60');
    assert.match(
      String(headers200['RateLimit-Remaining']?.description ?? ''),
      /no per-caller counter is decremented/i,
      `${apiPath} 200 RateLimit-Remaining must note no per-caller counter is decremented`
    );
    for (const hName of [
      'Cache-Control',
      'Vary',
      'X-Content-Type-Options',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(headers200[hName], `${apiPath} 200 must document ${hName}`);
      assert.doesNotMatch(
        String(headers200[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `${apiPath} 200 header ${hName} description must use ASCII hyphens only`
      );
    }
  }
  for (const apiPath of [
    '/api/v1/rate/businesses',
    '/api/v1/rate/businesses/{slug}',
  ] as const) {
    const headers200 =
      spec.paths[apiPath]?.get?.responses['200']?.headers ?? {};
    assert.equal(
      headers200['Access-Control-Expose-Headers']?.schema?.example,
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    for (const hName of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
    ]) {
      assert.match(
        String(headers200[hName]?.description ?? ''),
        /Omitted on degraded `no-store` responses/i,
        `${apiPath} 200 ${hName} must note degraded no-store omission`
      );
    }
    assert.match(
      String(headers200['Access-Control-Expose-Headers']?.description ?? ''),
      /exposes `X-Rate-Data-Freshness` only/i,
      `${apiPath} 200 Access-Control-Expose-Headers must note X-Rate-Data-Freshness-only on degraded no-store responses`
    );
  }
  {
    const requests200Headers =
      spec.paths['/api/v1/rate/requests']?.get?.responses['200']?.headers ?? {};
    assert.equal(
      requests200Headers['Access-Control-Expose-Headers']?.schema?.example,
      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness'
    );
    assert.match(
      String(
        requests200Headers['Access-Control-Expose-Headers']?.description ?? ''
      ),
      /Includes `Retry-After`/i,
      '/api/v1/rate/requests GET 200 Access-Control-Expose-Headers must note Retry-After inclusion'
    );
    for (const hName of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
    ]) {
      assert.match(
        String(requests200Headers[hName]?.description ?? ''),
        /including degraded `no-store` responses/i,
        `/api/v1/rate/requests GET 200 ${hName} must note degraded no-store emission`
      );
    }
  }
  {
    const unsub429 =
      spec.paths['/api/v1/rate/email/unsubscribe']?.post?.responses['429'];
    assert.ok(
      unsub429,
      'POST /api/v1/rate/email/unsubscribe must define a 429 response'
    );
    const unsub429Headers = unsub429.headers ?? {};
    assert.equal(unsub429Headers['Retry-After']?.schema?.example, 60);
    assert.equal(unsub429Headers['RateLimit-Limit']?.schema?.example, 20);
    assert.equal(unsub429Headers['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(unsub429Headers['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      unsub429Headers['RateLimit-Policy']?.schema?.example,
      '20;w=60'
    );
    const unsub429Desc = String(unsub429.description ?? '');
    assert.match(
      unsub429Desc,
      /`RateLimit-Policy: 120;w=60`/,
      'POST /api/v1/rate/email/unsubscribe 429 description must document `RateLimit-Policy: 120;w=60`'
    );
    assert.match(
      unsub429Desc,
      /`RateLimit-Policy: 20;w=60`/,
      'POST /api/v1/rate/email/unsubscribe 429 description must document `RateLimit-Policy: 20;w=60`'
    );
    assert.doesNotMatch(
      unsub429Desc,
      /[\u2013\u2014]/,
      'POST /api/v1/rate/email/unsubscribe 429 description must use ASCII hyphens only'
    );
  }

  {
    // DOS/Rate#6690: POST /api/v1/rate/onboarding/welcome 429 declares 20/min quota and RateLimit-Policy: 20;w=60.
    const welcomePost = spec.paths['/api/v1/rate/onboarding/welcome']?.post;
    assert.match(
      String(welcomePost?.description ?? ''),
      /20 req\/min per-IP/i,
      'POST /api/v1/rate/onboarding/welcome description must document 20 req/min per-IP rate limit'
    );
    const welcome429 = welcomePost?.responses['429'];
    assert.match(
      String(welcome429?.description ?? ''),
      /20 requests per minute/i,
      'POST /api/v1/rate/onboarding/welcome 429 description must document 20 requests per minute'
    );
    const welcome429Headers = welcome429?.headers ?? {};
    assert.equal(
      welcome429Headers['Retry-After']?.schema?.example,
      60,
      'POST /api/v1/rate/onboarding/welcome 429 Retry-After must be 60'
    );
    assert.equal(
      welcome429Headers['RateLimit-Limit']?.schema?.example,
      20,
      'POST /api/v1/rate/onboarding/welcome 429 RateLimit-Limit must be 20'
    );
    assert.equal(
      welcome429Headers['RateLimit-Remaining']?.schema?.example,
      0,
      'POST /api/v1/rate/onboarding/welcome 429 RateLimit-Remaining must be 0'
    );
    assert.equal(
      welcome429Headers['RateLimit-Reset']?.schema?.example,
      60,
      'POST /api/v1/rate/onboarding/welcome 429 RateLimit-Reset must be 60'
    );
    assert.equal(
      welcome429Headers['RateLimit-Policy']?.schema?.example,
      '20;w=60',
      'POST /api/v1/rate/onboarding/welcome 429 RateLimit-Policy must be 20;w=60'
    );
  }

  // DOS/Rate#6692: 429 Retry-After, RateLimit-Limit, RateLimit-Reset, and
  // RateLimit-Policy examples match enforced runtime constants across 9 calls.
  {
    const { EXPERT_CLAIM_RATE_LIMIT, EXPERT_CLAIM_WINDOW_SECONDS } =
      await import('@/server/rate/reviewer-profiles');
    const {
      ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      ITEM_VIEW_RATE_LIMIT_WINDOW_MS,
    } = await import('@/server/rate/item-view-telemetry');
    const {
      REVIEW_REQUEST_CREATE_RATE_LIMIT,
      REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
      REVIEW_REQUEST_WATCH_RATE_LIMIT,
      REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
    } = await import('@/server/rate/review-requests');
    const { BUSINESS_MUTATION_RATE_LIMIT, BUSINESS_MUTATION_WINDOW_SECONDS } =
      await import('@/server/rate/businesses');

    const expected429Headers: ReadonlyArray<{
      apiPath: string;
      method: 'post' | 'patch' | 'delete';
      windowSeconds: number;
      maxRequests: number;
    }> = [
      {
        apiPath: '/api/v1/rate/products/{slug}/social-link',
        method: 'post',
        windowSeconds: 86_400,
        maxRequests: 10,
      },
      {
        apiPath: '/api/v1/rate/reviewers/{slug}/claim',
        method: 'post',
        windowSeconds: EXPERT_CLAIM_WINDOW_SECONDS,
        maxRequests: EXPERT_CLAIM_RATE_LIMIT,
      },
      {
        apiPath: '/api/v1/rate/reviews/{id}',
        method: 'patch',
        windowSeconds: 60,
        maxRequests: 15,
      },
      {
        apiPath: '/api/v1/rate/reviews/{id}',
        method: 'delete',
        windowSeconds: 60,
        maxRequests: 15,
      },
      {
        apiPath: '/api/v1/rate/telemetry/item-view',
        method: 'post',
        windowSeconds: ITEM_VIEW_RATE_LIMIT_WINDOW_MS / 1_000,
        maxRequests: ITEM_VIEW_RATE_LIMIT_MAX_REQUESTS,
      },
      {
        apiPath: '/api/v1/rate/requests',
        method: 'post',
        windowSeconds: REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
        maxRequests: REVIEW_REQUEST_CREATE_RATE_LIMIT,
      },
      {
        apiPath: '/api/v1/rate/requests/{id}/watch',
        method: 'post',
        windowSeconds: REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
        maxRequests: REVIEW_REQUEST_WATCH_RATE_LIMIT,
      },
      {
        apiPath: '/api/v1/rate/business',
        method: 'post',
        windowSeconds: BUSINESS_MUTATION_WINDOW_SECONDS,
        maxRequests: BUSINESS_MUTATION_RATE_LIMIT,
      },
      {
        apiPath: '/api/v1/rate/business',
        method: 'patch',
        windowSeconds: BUSINESS_MUTATION_WINDOW_SECONDS,
        maxRequests: BUSINESS_MUTATION_RATE_LIMIT,
      },
    ];

    for (const {
      apiPath,
      method,
      windowSeconds,
      maxRequests,
    } of expected429Headers) {
      const headers429 =
        spec.paths[apiPath]?.[method]?.responses['429']?.headers;
      const label = `${method.toUpperCase()} ${apiPath} 429`;
      assert.ok(headers429, `${label} must document headers`);
      assert.equal(
        headers429['Retry-After']?.schema?.example,
        windowSeconds,
        `${label} Retry-After example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Limit']?.schema?.example,
        maxRequests,
        `${label} RateLimit-Limit example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Reset']?.schema?.example,
        windowSeconds,
        `${label} RateLimit-Reset example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Policy']?.schema?.example,
        `${maxRequests};w=${windowSeconds}`,
        `${label} RateLimit-Policy example mismatch`
      );
    }
  }

  // DOS/Rate#6706: Structured 429 headers on places photo/claim and business
  // listings/review-reply routes match exported limiter constants and 600s
  // windows (runtime RateLimit-Policy emission verified in #6701/#6704).
  {
    const { PLACE_PHOTO_REPORT_RATE_LIMIT, PLACE_PHOTO_UPLOAD_RATE_LIMIT } =
      await import('@/server/rate/place-photos');
    const {
      PLACE_CLAIM_CREATE_RATE_LIMIT,
      PLACE_CLAIM_CREATE_WINDOW_SECONDS,
      PLACE_CLAIM_VERIFY_RATE_LIMIT,
      PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
    } = await import('@/server/rate/place-claims');
    const {
      BUSINESS_LISTING_MUTATION_RATE_LIMIT,
      BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
      BUSINESS_REVIEW_REPLY_RATE_LIMIT,
      BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
    } = await import('@/server/rate/businesses');

    const expected6706Headers: ReadonlyArray<{
      apiPath: string;
      method: 'post' | 'patch';
      windowSeconds: number;
      maxRequests: number;
      expectedPolicy: string;
    }> = [
      {
        apiPath: '/api/v1/rate/places/{id}/photos',
        method: 'post',
        windowSeconds: 600,
        maxRequests: PLACE_PHOTO_UPLOAD_RATE_LIMIT,
        expectedPolicy: '20;w=600',
      },
      {
        apiPath: '/api/v1/rate/places/{id}/photos/{photoId}/report',
        method: 'post',
        windowSeconds: 600,
        maxRequests: PLACE_PHOTO_REPORT_RATE_LIMIT,
        expectedPolicy: '15;w=600',
      },
      {
        apiPath: '/api/v1/rate/places/{id}/claim',
        method: 'post',
        windowSeconds: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
        maxRequests: PLACE_CLAIM_CREATE_RATE_LIMIT,
        expectedPolicy: '10;w=600',
      },
      {
        apiPath: '/api/v1/rate/places/{id}/claim',
        method: 'patch',
        windowSeconds: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
        maxRequests: PLACE_CLAIM_VERIFY_RATE_LIMIT,
        expectedPolicy: '15;w=600',
      },
      {
        apiPath: '/api/v1/rate/business/listings',
        method: 'post',
        windowSeconds: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        maxRequests: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        expectedPolicy: '30;w=600',
      },
      {
        apiPath: '/api/v1/rate/business/listings',
        method: 'patch',
        windowSeconds: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        maxRequests: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        expectedPolicy: '30;w=600',
      },
      {
        apiPath: '/api/v1/rate/business/reviews/{reviewId}/reply',
        method: 'post',
        windowSeconds: BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
        maxRequests: BUSINESS_REVIEW_REPLY_RATE_LIMIT,
        expectedPolicy: '30;w=600',
      },
    ];

    for (const {
      apiPath,
      method,
      windowSeconds,
      maxRequests,
      expectedPolicy,
    } of expected6706Headers) {
      const response429 = spec.paths[apiPath]?.[method]?.responses['429'];
      const label = `${method.toUpperCase()} ${apiPath} 429`;
      assert.ok(response429, `${label} must be documented`);
      const desc = String(response429.description ?? '');
      assert.match(
        desc,
        /RATE_LIMIT_EXCEEDED/,
        `${label} description must mention RATE_LIMIT_EXCEEDED`
      );
      assert.doesNotMatch(
        desc,
        /[\u2013\u2014]/,
        `${label} description must use ASCII hyphens only`
      );
      const headers429 = response429.headers;
      assert.ok(headers429, `${label} must document headers`);
      assert.equal(
        headers429['Retry-After']?.schema?.example,
        windowSeconds,
        `${label} Retry-After example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Limit']?.schema?.example,
        maxRequests,
        `${label} RateLimit-Limit example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Remaining']?.schema?.example,
        0,
        `${label} RateLimit-Remaining example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Reset']?.schema?.example,
        windowSeconds,
        `${label} RateLimit-Reset example mismatch`
      );
      assert.equal(
        headers429['RateLimit-Policy']?.schema?.example,
        expectedPolicy,
        `${label} RateLimit-Policy example mismatch`
      );
    }
  }

  // DOS/Rate#6715: POST /api/v1/rate/merchants/{id}/bait-report 429 headers
  // match the exact runtime response emitted by rateLimitExceededResponse
  // (plus the global X-Content-Type-Options: nosniff rule in next.config.mjs).
  {
    const { rateLimitExceededResponse } =
      await import('@/server/rate/api-handler');
    const runtime429 = rateLimitExceededResponse(
      'Rate limit exceeded (maximum 10 merchant bait reports per 24 hours)',
      {
        'Cache-Control': 'private, no-store',
        Vary: 'Origin',
      },
      86_400,
      {
        limit: 10,
        resetSeconds: 86_400,
        windowSeconds: 86_400,
      }
    );
    const baitReport429 =
      spec.paths['/api/v1/rate/merchants/{id}/bait-report']?.post?.responses[
        '429'
      ];
    assert.ok(
      baitReport429,
      'POST /api/v1/rate/merchants/{id}/bait-report 429 must be documented'
    );
    const baitDesc = String(baitReport429.description ?? '');
    assert.match(
      baitDesc,
      /RATE_LIMIT_EXCEEDED/,
      'bait-report POST 429 description must mention RATE_LIMIT_EXCEEDED'
    );
    assert.doesNotMatch(
      baitDesc,
      /[\u2013\u2014]/,
      'bait-report POST 429 description must use ASCII hyphens only'
    );
    const baitHeaders = baitReport429.headers;
    assert.ok(baitHeaders, 'bait-report POST 429 must document headers');
    assert.equal(
      baitHeaders['Cache-Control']?.schema?.example,
      runtime429.headers.get('cache-control')
    );
    assert.equal(
      baitHeaders.Vary?.schema?.example,
      runtime429.headers.get('vary')
    );
    assert.equal(
      baitHeaders['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      String(baitHeaders['Retry-After']?.schema?.example),
      runtime429.headers.get('retry-after')
    );
    assert.equal(
      String(baitHeaders['RateLimit-Limit']?.schema?.example),
      runtime429.headers.get('ratelimit-limit')
    );
    assert.equal(
      String(baitHeaders['RateLimit-Remaining']?.schema?.example),
      runtime429.headers.get('ratelimit-remaining')
    );
    assert.equal(
      String(baitHeaders['RateLimit-Reset']?.schema?.example),
      runtime429.headers.get('ratelimit-reset')
    );
    assert.equal(
      baitHeaders['RateLimit-Policy']?.schema?.example,
      runtime429.headers.get('ratelimit-policy')
    );
    assert.equal(
      baitHeaders['Access-Control-Expose-Headers']?.schema?.example,
      runtime429.headers.get('access-control-expose-headers')
    );
  }

  // DOS/Rate#6714: POST /api/v1/rate/watchlist 429 is a DB active-alert quota cap
  // and must omit RateLimit-* headers while documenting Retry-After and expose header.
  {
    const watchlistPost429 =
      spec.paths['/api/v1/rate/watchlist']?.post?.responses['429'];
    assert.ok(
      watchlistPost429,
      'POST /api/v1/rate/watchlist 429 must be documented'
    );
    const desc = String(watchlistPost429.description ?? '');
    assert.match(desc, /RATE_LIMITED/);
    assert.match(desc, /100 active alerts/);
    assert.match(desc, /54000/);
    assert.match(desc, /RateLimit-\*/);
    assert.doesNotMatch(
      desc,
      /[\u2013\u2014]/,
      'POST /api/v1/rate/watchlist 429 description must use ASCII hyphens only'
    );
    const headers429 = watchlistPost429.headers ?? {};
    assert.equal(headers429['Retry-After']?.schema?.example, 60);
    assert.equal(
      headers429['Access-Control-Expose-Headers']?.schema?.example,
      'Retry-After'
    );
    assert.equal(
      headers429['Cache-Control']?.schema?.example,
      'private, no-store'
    );
    assert.equal(
      headers429['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    for (const rlHeader of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
    ]) {
      assert.equal(
        headers429[rlHeader],
        undefined,
        `POST /api/v1/rate/watchlist 429 must omit ${rlHeader}`
      );
    }
  }

  // DOS/Rate#6729: GET /api/v1/rate/origin-lookup 429 documents exact runtime
  // headers and both 30;w=60 (standard) and 10;w=60 (?fresh=1 burst) policies.
  {
    const originLookup429 =
      spec.paths['/api/v1/rate/origin-lookup']?.get?.responses['429'];
    assert.ok(
      originLookup429,
      'GET /api/v1/rate/origin-lookup 429 must be documented'
    );
    const desc429 = String(originLookup429.description ?? '');
    assert.match(desc429, /code:\s*"RATE_LIMIT_EXCEEDED"/);
    assert.match(desc429, /30;w=60/);
    assert.match(desc429, /10;w=60/);
    assert.match(desc429, /\?fresh=1/);
    assert.match(desc429, /X-Rate-Data-Freshness:\s*unknown/);
    assert.match(desc429, /Cache-Control:\s*no-store/);
    assert.match(desc429, /X-Content-Type-Options:\s*nosniff/);
    assert.match(desc429, /Access-Control-Expose-Headers/);
    assert.doesNotMatch(
      desc429,
      /[\u2013\u2014]/,
      'GET /api/v1/rate/origin-lookup 429 description must use ASCII hyphens only'
    );

    const headers429 = originLookup429.headers ?? {};
    assert.equal(headers429['Cache-Control']?.schema?.example, 'no-store');
    assert.equal(
      headers429['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(headers429['Retry-After']?.schema?.example, 60);
    assert.equal(headers429['RateLimit-Limit']?.schema?.example, 30);
    assert.equal(headers429['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(headers429['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(headers429['RateLimit-Policy']?.schema?.example, '30;w=60');
    assert.equal(
      headers429['X-Rate-Data-Freshness']?.schema?.example,
      'unknown'
    );
    assert.equal(
      headers429['Access-Control-Expose-Headers']?.schema?.example,
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
    );

    const limitDesc = String(headers429['RateLimit-Limit']?.description ?? '');
    assert.match(limitDesc, /30;w=60/);
    assert.match(limitDesc, /10;w=60/);
    assert.match(limitDesc, /\?fresh=1/);

    const policyDesc = String(
      headers429['RateLimit-Policy']?.description ?? ''
    );
    assert.match(policyDesc, /30;w=60/);
    assert.match(policyDesc, /10;w=60/);
    assert.match(policyDesc, /\?fresh=1/);

    for (const hName of [
      'Cache-Control',
      'X-Content-Type-Options',
      'Retry-After',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'X-Rate-Data-Freshness',
      'Access-Control-Expose-Headers',
    ]) {
      assert.ok(
        headers429[hName],
        `GET /api/v1/rate/origin-lookup 429 must document ${hName}`
      );
      assert.doesNotMatch(
        String(headers429[hName]?.description ?? ''),
        /[\u2013\u2014]/,
        `GET /api/v1/rate/origin-lookup 429 header ${hName} description must use ASCII hyphens only`
      );
    }
  }

  // DOS/Rate#6728: POST/PATCH /api/v1/rate/business/listings and
  // POST /api/v1/rate/business/reviews/{reviewId}/reply 429 headers match
  // exact runtime headers (EXPOSED_MUTATION_HEADERS excludes X-Rate-Data-Freshness).
  {
    const { rateLimitExceededResponse } =
      await import('@/server/rate/api-handler');
    const {
      BUSINESS_LISTING_MUTATION_RATE_LIMIT,
      BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
      BUSINESS_REVIEW_REPLY_RATE_LIMIT,
      BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
    } = await import('@/server/rate/businesses');
    const expectedExpose =
      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';
    const webSrcDir = fileURLToPath(new URL('../../..', import.meta.url));
    const cases: Array<{
      label: string;
      apiPath: string;
      method: 'post' | 'patch';
      routeFile: string;
      limit: number;
      windowSeconds: number;
    }> = [
      {
        label: 'POST /api/v1/rate/business/listings',
        apiPath: '/api/v1/rate/business/listings',
        method: 'post',
        routeFile: path.join(
          webSrcDir,
          'app/api/v1/rate/business/listings/route.ts'
        ),
        limit: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        windowSeconds: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
      },
      {
        label: 'PATCH /api/v1/rate/business/listings',
        apiPath: '/api/v1/rate/business/listings',
        method: 'patch',
        routeFile: path.join(
          webSrcDir,
          'app/api/v1/rate/business/listings/route.ts'
        ),
        limit: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        windowSeconds: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
      },
      {
        label: 'POST /api/v1/rate/business/reviews/{reviewId}/reply',
        apiPath: '/api/v1/rate/business/reviews/{reviewId}/reply',
        method: 'post',
        routeFile: path.join(
          webSrcDir,
          'app/api/v1/rate/business/reviews/[reviewId]/reply/route.ts'
        ),
        limit: BUSINESS_REVIEW_REPLY_RATE_LIMIT,
        windowSeconds: BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
      },
    ];
    for (const c of cases) {
      const routeSource = fs.readFileSync(c.routeFile, 'utf8');
      assert.ok(
        routeSource.includes(
          `const EXPOSED_MUTATION_HEADERS =\n  '${expectedExpose}';`
        ),
        `${c.label} route EXPOSED_MUTATION_HEADERS must match expected list`
      );
      const runtime429 = rateLimitExceededResponse(
        'Too many requests. Please wait before trying again.',
        {
          'Cache-Control': 'private, no-store',
          Vary: 'Origin',
        },
        c.windowSeconds,
        {
          limit: c.limit,
          resetSeconds: c.windowSeconds,
          windowSeconds: c.windowSeconds,
        }
      );
      runtime429.headers.set('X-Content-Type-Options', 'nosniff');
      runtime429.headers.set('Access-Control-Expose-Headers', expectedExpose);

      const response429 = spec.paths[c.apiPath]?.[c.method]?.responses['429'];
      assert.ok(response429, `${c.label} 429 must be documented`);
      const desc = String(response429.description ?? '');
      assert.match(desc, /RATE_LIMIT_EXCEEDED/);
      assert.doesNotMatch(
        desc,
        /[\u2013\u2014]/,
        `${c.label} 429 description must use ASCII hyphens only`
      );
      const headers429 = response429.headers;
      assert.ok(headers429, `${c.label} 429 must document headers`);
      assert.equal(
        headers429['Cache-Control']?.schema?.example,
        runtime429.headers.get('cache-control'),
        `${c.label} Cache-Control mismatch`
      );
      assert.equal(
        headers429.Vary?.schema?.example,
        runtime429.headers.get('vary'),
        `${c.label} Vary mismatch`
      );
      assert.equal(
        headers429['X-Content-Type-Options']?.schema?.example,
        runtime429.headers.get('x-content-type-options'),
        `${c.label} X-Content-Type-Options mismatch`
      );
      assert.equal(
        String(headers429['Retry-After']?.schema?.example),
        runtime429.headers.get('retry-after'),
        `${c.label} Retry-After mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Limit']?.schema?.example),
        runtime429.headers.get('ratelimit-limit'),
        `${c.label} RateLimit-Limit mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Remaining']?.schema?.example),
        runtime429.headers.get('ratelimit-remaining'),
        `${c.label} RateLimit-Remaining mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Reset']?.schema?.example),
        runtime429.headers.get('ratelimit-reset'),
        `${c.label} RateLimit-Reset mismatch`
      );
      assert.equal(
        headers429['RateLimit-Policy']?.schema?.example,
        runtime429.headers.get('ratelimit-policy'),
        `${c.label} RateLimit-Policy mismatch`
      );
      const exposeHeader = headers429['Access-Control-Expose-Headers'];
      assert.equal(
        exposeHeader?.schema?.example,
        expectedExpose,
        `${c.label} Access-Control-Expose-Headers mismatch`
      );
      assert.ok(
        !String(exposeHeader?.schema?.example ?? '').includes(
          'X-Rate-Data-Freshness'
        ),
        `${c.label} Access-Control-Expose-Headers must exclude X-Rate-Data-Freshness`
      );
      const exposeDesc = String(exposeHeader?.description ?? '');
      assert.match(exposeDesc, /X-Rate-Data-Freshness/);
      assert.match(exposeDesc, /NOT included/i);
      assert.doesNotMatch(
        exposeDesc,
        /[\u2013\u2014]/,
        `${c.label} Access-Control-Expose-Headers description must use ASCII hyphens only`
      );
    }
  }

  // DOS/Rate#6730: extension observation and submitter 429 headers match runtime
  // output for both per-IP sliding-window and DB SQLSTATE 54000 paths.
  {
    const { rateLimitExceededResponse } =
      await import('@/server/rate/api-handler');
    const { observationHeaders } =
      await import('@/server/rate/extension-observations');
    const sampleRequest = new Request(
      'https://rate.vn/api/v1/rate/extension/observation',
      {
        headers: { origin: 'chrome-extension://abcdefghijklmnop' },
      }
    );
    const db429Hourly = rateLimitExceededResponse(
      'Too many requests; try again later.',
      observationHeaders(sampleRequest),
      3600,
      { omitRateLimitHeaders: true }
    );
    const db429Brake = rateLimitExceededResponse(
      'Too many requests; try again later.',
      observationHeaders(sampleRequest),
      60,
      { omitRateLimitHeaders: true }
    );
    assert.equal(db429Hourly.headers.get('cache-control'), 'no-store');
    assert.equal(db429Hourly.headers.get('vary'), 'Origin');
    assert.equal(db429Hourly.headers.get('retry-after'), '3600');
    assert.equal(db429Brake.headers.get('retry-after'), '60');
    assert.equal(
      db429Hourly.headers.get('access-control-expose-headers'),
      'Retry-After'
    );
    assert.equal(
      db429Brake.headers.get('access-control-expose-headers'),
      'Retry-After'
    );
    for (const rlHeader of [
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ]) {
      assert.equal(db429Hourly.headers.get(rlHeader), null);
      assert.equal(db429Brake.headers.get(rlHeader), null);
    }

    const extension429Cases = [
      {
        apiPath: '/api/v1/rate/extension/observation',
        method: 'post',
        limit: 60,
      },
      {
        apiPath: '/api/v1/rate/extension/submitter',
        method: 'post',
        limit: 10,
      },
      {
        apiPath: '/api/v1/rate/extension/submitter',
        method: 'delete',
        limit: 10,
      },
    ] as const;

    for (const { apiPath, method, limit } of extension429Cases) {
      const label = `${method.toUpperCase()} ${apiPath} 429`;
      const resp429 = spec.paths[apiPath]?.[method]?.responses['429'];
      assert.ok(resp429, `${label} must be documented`);
      const desc = String(resp429.description ?? '');
      assert.match(desc, /RATE_LIMIT_EXCEEDED/, `${label} mentions code`);
      assert.match(desc, /54000/, `${label} mentions SQLSTATE 54000`);
      assert.match(
        desc,
        /Cache-Control: no-store/,
        `${label} mentions no-store`
      );
      assert.match(desc, /Vary: Origin/, `${label} mentions Vary: Origin`);
      assert.match(
        desc,
        /X-Content-Type-Options: nosniff/,
        `${label} mentions nosniff`
      );
      assert.match(
        desc,
        /Access-Control-Expose-Headers: Retry-After\b/,
        `${label} mentions DB Retry-After expose header`
      );
      assert.doesNotMatch(
        desc,
        /[\u2013\u2014]/,
        `${label} description must use ASCII hyphens only`
      );
      if (apiPath === '/api/v1/rate/extension/submitter' && method === 'post') {
        assert.match(
          desc,
          /DETAIL "submitter"/,
          `${label} mentions global register brake DETAIL "submitter"`
        );
      }

      const runtimeIp429 = rateLimitExceededResponse(
        'Too many requests; try again in a minute.',
        observationHeaders(sampleRequest),
        60,
        { limit, resetSeconds: 60, windowSeconds: 60 }
      );
      const headers429 = resp429.headers ?? {};
      assert.equal(
        headers429['Cache-Control']?.schema?.example,
        runtimeIp429.headers.get('cache-control'),
        `${label} Cache-Control mismatch`
      );
      assert.equal(
        headers429.Vary?.schema?.example,
        runtimeIp429.headers.get('vary'),
        `${label} Vary mismatch`
      );
      assert.equal(
        headers429['X-Content-Type-Options']?.schema?.example,
        'nosniff',
        `${label} X-Content-Type-Options mismatch`
      );
      assert.equal(
        String(headers429['Retry-After']?.schema?.example),
        runtimeIp429.headers.get('retry-after'),
        `${label} Retry-After mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Limit']?.schema?.example),
        runtimeIp429.headers.get('ratelimit-limit'),
        `${label} RateLimit-Limit mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Remaining']?.schema?.example),
        runtimeIp429.headers.get('ratelimit-remaining'),
        `${label} RateLimit-Remaining mismatch`
      );
      assert.equal(
        String(headers429['RateLimit-Reset']?.schema?.example),
        runtimeIp429.headers.get('ratelimit-reset'),
        `${label} RateLimit-Reset mismatch`
      );
      assert.equal(
        headers429['RateLimit-Policy']?.schema?.example,
        runtimeIp429.headers.get('ratelimit-policy'),
        `${label} RateLimit-Policy mismatch`
      );
      assert.equal(
        headers429['Access-Control-Expose-Headers']?.schema?.example,
        runtimeIp429.headers.get('access-control-expose-headers'),
        `${label} Access-Control-Expose-Headers mismatch`
      );
      assert.match(
        headers429['Access-Control-Expose-Headers']?.description ?? '',
        /DB SQLSTATE `54000` 429s omit `RateLimit-\*` and emit `Retry-After` only/,
        `${label} Access-Control-Expose-Headers must document DB 54000 omission`
      );
      for (const rlHeader of [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
      ] as const) {
        assert.match(
          headers429[rlHeader]?.description ?? '',
          /Omitted on DB SQLSTATE `54000` 429s/,
          `${label} ${rlHeader} must document DB 54000 omission`
        );
      }
    }
  }

  // DOS/Rate#6726: PATCH and DELETE /api/v1/rate/reviews/{id} 429 must
  // document both the 15 req/min per-user burst limiter and the defensive
  // SQLSTATE 54000 database 24h-quota mapping (omitting RateLimit-* headers
  // and exposing Retry-After only, with Retry-After: 86400). Live route
  // handler parity with mocked RPC 54000 is tested in
  // app/api/v1/rate/__tests__/reviews-item-route-wave190.test.ts.
  {
    const { rateLimitExceededResponse } =
      await import('@/server/rate/api-handler');
    const runtimeDbQuota429 = rateLimitExceededResponse(
      'Review daily quota exceeded',
      {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'RateLimit-Policy': '15;w=60',
        'Access-Control-Expose-Headers':
          'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
      },
      86_400,
      {
        omitRateLimitHeaders: true,
        resetSeconds: 86_400,
      }
    );
    assert.equal(runtimeDbQuota429.headers.get('retry-after'), '86400');
    assert.equal(
      runtimeDbQuota429.headers.get('access-control-expose-headers'),
      'Retry-After'
    );
    assert.equal(
      runtimeDbQuota429.headers.get('cache-control'),
      'private, no-store'
    );
    assert.equal(
      runtimeDbQuota429.headers.get('x-content-type-options'),
      'nosniff'
    );
    for (const rlHeader of [
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ]) {
      assert.equal(runtimeDbQuota429.headers.get(rlHeader), null);
    }

    for (const method of ['patch', 'delete'] as const) {
      const response429 =
        spec.paths['/api/v1/rate/reviews/{id}']?.[method]?.responses['429'];
      const label = `${method.toUpperCase()} /api/v1/rate/reviews/{id} 429`;
      assert.ok(response429, `${label} must be documented`);
      const desc = String(response429.description ?? '');
      assert.match(desc, /RATE_LIMIT_EXCEEDED/);
      assert.match(desc, /15 req\/min/);
      assert.match(desc, /RateLimit-Policy: 15;w=60/);
      assert.match(desc, /54000/);
      assert.match(desc, /defensively/);
      assert.match(desc, />5 reviews\/24h/);
      assert.match(
        desc,
        /not currently raised by the edit\/delete RPC migrations/
      );
      assert.match(desc, /Retry-After: 86400/);
      assert.match(desc, /Access-Control-Expose-Headers: Retry-After/);
      assert.match(desc, /Cache-Control: private, no-store/);
      assert.match(desc, /X-Content-Type-Options: nosniff/);
      assert.match(desc, /omitting all `RateLimit-\*` headers/);
      assert.doesNotMatch(
        desc,
        /[\u2013\u2014]/,
        `${label} description must use ASCII hyphens only`
      );

      const headers429 = response429.headers ?? {};
      assert.equal(
        headers429['Cache-Control']?.schema?.example,
        'private, no-store'
      );
      assert.equal(
        headers429['X-Content-Type-Options']?.schema?.example,
        'nosniff'
      );
      assert.equal(
        headers429['Access-Control-Expose-Headers']?.schema?.example,
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy'
      );
      assert.match(
        String(headers429['Access-Control-Expose-Headers']?.description ?? ''),
        /Retry-After.*54000/
      );
      assert.equal(headers429['Retry-After']?.schema?.example, 60);
      assert.match(
        String(headers429['Retry-After']?.description ?? ''),
        /86400.*54000/
      );
      assert.equal(headers429['RateLimit-Limit']?.schema?.example, 15);
      assert.equal(headers429['RateLimit-Remaining']?.schema?.example, 0);
      assert.equal(headers429['RateLimit-Reset']?.schema?.example, 60);
      assert.equal(headers429['RateLimit-Policy']?.schema?.example, '15;w=60');
      for (const rlHeader of [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
      ]) {
        const headerDesc = String(headers429[rlHeader]?.description ?? '');
        assert.match(
          headerDesc,
          /Omitted on SQLSTATE `54000`/,
          `${label} ${rlHeader} must document SQLSTATE 54000 omission`
        );
        assert.doesNotMatch(
          headerDesc,
          /[\u2013\u2014]/,
          `${label} ${rlHeader} description must use ASCII hyphens only`
        );
      }
      assert.doesNotMatch(
        String(headers429['Retry-After']?.description ?? ''),
        /[\u2013\u2014]/,
        `${label} Retry-After description must use ASCII hyphens only`
      );
      assert.doesNotMatch(
        String(headers429['Access-Control-Expose-Headers']?.description ?? ''),
        /[\u2013\u2014]/,
        `${label} Access-Control-Expose-Headers description must use ASCII hyphens only`
      );
    }
  }

  // DOS/Rate#6731: POST /api/v1/rate/reviews and
  // POST /api/v1/rate/products/{slug}/social-link 429 specs document exact
  // runtime headers, shared-helper X-Rate-Data-Freshness note, and SQLSTATE
  // 54000 provenance; ApiError.properties.code.description reflects current
  // 429 RATE_LIMIT_EXCEEDED routes.
  {
    const { rateLimitExceededResponse } =
      await import('@/server/rate/api-handler');

    const reviewsRuntime429 = rateLimitExceededResponse(
      'Too many reviews',
      {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
      86_400,
      {
        limit: 5,
        resetSeconds: 86_400,
        windowSeconds: 86_400,
      }
    );
    const reviewsPost429 =
      spec.paths['/api/v1/rate/reviews']?.post?.responses['429'];
    assert.ok(
      reviewsPost429,
      'POST /api/v1/rate/reviews 429 must be documented'
    );
    const reviewsPost429Desc = String(reviewsPost429.description ?? '');
    assert.match(reviewsPost429Desc, /RATE_LIMIT_EXCEEDED/);
    assert.match(reviewsPost429Desc, /54000/);
    assert.match(reviewsPost429Desc, /REVIEW_RPC_REJECTIONS/);
    assert.match(reviewsPost429Desc, /5;w=86400/);
    assert.doesNotMatch(
      reviewsPost429Desc,
      /[\u2013\u2014]/,
      'POST /api/v1/rate/reviews 429 description must use ASCII hyphens only'
    );
    const reviewsPost429Headers = reviewsPost429.headers ?? {};
    assert.equal(
      reviewsPost429Headers['Cache-Control']?.schema?.example,
      reviewsRuntime429.headers.get('cache-control')
    );
    assert.equal(
      reviewsPost429Headers['X-Content-Type-Options']?.schema?.example,
      reviewsRuntime429.headers.get('x-content-type-options')
    );
    assert.equal(
      reviewsPost429Headers.Vary,
      undefined,
      'POST /api/v1/rate/reviews 429 does not emit Vary: Origin'
    );
    assert.equal(
      String(reviewsPost429Headers['Retry-After']?.schema?.example),
      reviewsRuntime429.headers.get('retry-after')
    );
    assert.equal(
      String(reviewsPost429Headers['RateLimit-Limit']?.schema?.example),
      reviewsRuntime429.headers.get('ratelimit-limit')
    );
    assert.equal(
      String(reviewsPost429Headers['RateLimit-Remaining']?.schema?.example),
      reviewsRuntime429.headers.get('ratelimit-remaining')
    );
    assert.equal(
      String(reviewsPost429Headers['RateLimit-Reset']?.schema?.example),
      reviewsRuntime429.headers.get('ratelimit-reset')
    );
    assert.equal(
      reviewsPost429Headers['RateLimit-Policy']?.schema?.example,
      reviewsRuntime429.headers.get('ratelimit-policy')
    );
    assert.equal(
      reviewsPost429Headers['Access-Control-Expose-Headers']?.schema?.example,
      reviewsRuntime429.headers.get('access-control-expose-headers')
    );
    assert.match(
      String(
        reviewsPost429Headers['Access-Control-Expose-Headers']?.description ??
          ''
      ),
      /X-Rate-Data-Freshness/
    );

    const socialRuntime429 = rateLimitExceededResponse(
      'Daily submission limit reached (10 per 24h)',
      {
        'Cache-Control': 'private, no-store',
        Vary: 'Origin',
      },
      86_400,
      {
        limit: 10,
        resetSeconds: 86_400,
        windowSeconds: 86_400,
      }
    );
    const socialPost429 =
      spec.paths['/api/v1/rate/products/{slug}/social-link']?.post?.responses[
        '429'
      ];
    assert.ok(
      socialPost429,
      'POST /api/v1/rate/products/{slug}/social-link 429 must be documented'
    );
    const socialPost429Desc = String(socialPost429.description ?? '');
    assert.match(socialPost429Desc, /RATE_LIMIT_EXCEEDED/);
    assert.match(socialPost429Desc, /54000/);
    assert.match(socialPost429Desc, /program_limit_exceeded/);
    assert.match(socialPost429Desc, /10;w=86400/);
    assert.doesNotMatch(
      socialPost429Desc,
      /[\u2013\u2014]/,
      'POST /api/v1/rate/products/{slug}/social-link 429 description must use ASCII hyphens only'
    );
    const socialPost429Headers = socialPost429.headers ?? {};
    assert.equal(
      socialPost429Headers['Cache-Control']?.schema?.example,
      socialRuntime429.headers.get('cache-control')
    );
    assert.equal(
      socialPost429Headers.Vary?.schema?.example,
      socialRuntime429.headers.get('vary')
    );
    assert.equal(
      socialPost429Headers['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      String(socialPost429Headers['Retry-After']?.schema?.example),
      socialRuntime429.headers.get('retry-after')
    );
    assert.equal(
      String(socialPost429Headers['RateLimit-Limit']?.schema?.example),
      socialRuntime429.headers.get('ratelimit-limit')
    );
    assert.equal(
      String(socialPost429Headers['RateLimit-Remaining']?.schema?.example),
      socialRuntime429.headers.get('ratelimit-remaining')
    );
    assert.equal(
      String(socialPost429Headers['RateLimit-Reset']?.schema?.example),
      socialRuntime429.headers.get('ratelimit-reset')
    );
    assert.equal(
      socialPost429Headers['RateLimit-Policy']?.schema?.example,
      socialRuntime429.headers.get('ratelimit-policy')
    );
    assert.equal(
      socialPost429Headers['Access-Control-Expose-Headers']?.schema?.example,
      socialRuntime429.headers.get('access-control-expose-headers')
    );
    assert.match(
      String(
        socialPost429Headers['Access-Control-Expose-Headers']?.description ?? ''
      ),
      /X-Rate-Data-Freshness/
    );

    const apiErrorSchema = spec.components.schemas.ApiError as {
      properties?: { code?: { description?: unknown } };
    };
    const apiErrorCodeDesc = String(
      apiErrorSchema.properties?.code?.description ?? ''
    );
    assert.match(apiErrorCodeDesc, /RATE_LIMIT_EXCEEDED/);
    assert.match(apiErrorCodeDesc, /\/reviews/);
    assert.match(apiErrorCodeDesc, /\/api\/reviews\/\{id\}\/vote/);
    assert.match(apiErrorCodeDesc, /\/products\/\{slug\}\/social-link/);
    assert.match(apiErrorCodeDesc, /\/merchants\/\{id\}\/bait-report/);
    assert.match(apiErrorCodeDesc, /\/business/);
    assert.match(apiErrorCodeDesc, /\/watchlist\/unsubscribe/);
    assert.match(apiErrorCodeDesc, /RATE_LIMITED/);
    assert.match(apiErrorCodeDesc, /UPSTREAM_RATE_LIMITED/);
    assert.match(apiErrorCodeDesc, /GUEST_GLOBAL_QUOTA_EXCEEDED/);
    assert.match(apiErrorCodeDesc, /GLOBAL_QUOTA_EXCEEDED/);
    assert.doesNotMatch(
      apiErrorCodeDesc,
      /[\u2013\u2014]/,
      'ApiError.properties.code.description must use ASCII hyphens only'
    );
  }

  // DOS/Rate#6741: align 200/4xx/5xx headers and INTERNAL_ERROR on shopping-intent endpoints.
  {
    const intentCases = [
      {
        apiPath: '/api/v1/rate/watchlist/intent-parse',
        hasFreshness: false,
        rateLimit: 60,
        errorRemaining: 59,
        exposeHeaders:
          'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After',
        errorStatuses: ['400', '403', '413', '500'] as const,
      },
      {
        apiPath: '/api/v1/rate/watchlist/intent-match',
        hasFreshness: true,
        rateLimit: 20,
        errorRemaining: 19,
        exposeHeaders:
          'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
        errorStatuses: ['400', '403', '413', '500', '503'] as const,
      },
      {
        apiPath: '/api/v1/rate/watchlist/intent-check',
        hasFreshness: true,
        rateLimit: 20,
        errorRemaining: 20,
        exposeHeaders:
          'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
        errorStatuses: ['400', '403', '413', '500', '503'] as const,
      },
    ] as const;

    for (const intentCase of intentCases) {
      const responses = spec.paths[intentCase.apiPath]?.post?.responses ?? {};
      for (const status of intentCase.errorStatuses) {
        const resp = responses[status];
        assert.ok(resp, `POST ${intentCase.apiPath} ${status} must exist`);
        const headers = resp.headers ?? {};
        assert.equal(
          headers['Cache-Control']?.schema?.example,
          'no-store',
          `POST ${intentCase.apiPath} ${status} must emit Cache-Control: no-store`
        );
        assert.equal(
          headers.Vary?.schema?.example,
          'Origin',
          `POST ${intentCase.apiPath} ${status} must emit Vary: Origin`
        );
        assert.equal(
          headers['X-Content-Type-Options']?.schema?.example,
          'nosniff',
          `POST ${intentCase.apiPath} ${status} must emit X-Content-Type-Options: nosniff`
        );
        assert.equal(
          headers['Access-Control-Expose-Headers']?.schema?.example,
          intentCase.exposeHeaders,
          `POST ${intentCase.apiPath} ${status} must expose exact headers`
        );
        if (status === '403') {
          for (const rlHeader of [
            'RateLimit-Limit',
            'RateLimit-Remaining',
            'RateLimit-Reset',
            'RateLimit-Policy',
          ] as const) {
            assert.equal(
              Object.prototype.hasOwnProperty.call(headers, rlHeader),
              false,
              `POST ${intentCase.apiPath} 403 must omit ${rlHeader}`
            );
          }
        } else {
          assert.equal(
            headers['RateLimit-Limit']?.schema?.example,
            intentCase.rateLimit,
            `POST ${intentCase.apiPath} ${status} must declare RateLimit-Limit`
          );
          assert.equal(
            headers['RateLimit-Remaining']?.schema?.example,
            intentCase.errorRemaining,
            `POST ${intentCase.apiPath} ${status} must declare RateLimit-Remaining`
          );
          assert.equal(
            headers['RateLimit-Reset']?.schema?.example,
            60,
            `POST ${intentCase.apiPath} ${status} must declare RateLimit-Reset`
          );
          assert.equal(
            headers['RateLimit-Policy']?.schema?.example,
            `${intentCase.rateLimit};w=60`,
            `POST ${intentCase.apiPath} ${status} must declare RateLimit-Policy`
          );
          if (status === '500') {
            assert.match(
              String(headers['RateLimit-Limit']?.description ?? ''),
              /Omitted on `OPTIONS` 500/,
              `POST ${intentCase.apiPath} 500 RateLimit-Limit must note OPTIONS 500 omission`
            );
            if (!intentCase.hasFreshness) {
              assert.match(
                String(headers['RateLimit-Limit']?.description ?? ''),
                /outer-catch fallback `POST` 500/,
                `POST ${intentCase.apiPath} 500 RateLimit-Limit must note outer-catch fallback omission`
              );
            } else {
              assert.doesNotMatch(
                String(headers['RateLimit-Limit']?.description ?? ''),
                /outer-catch fallback/i,
                `POST ${intentCase.apiPath} 500 must not claim outer-catch fallback omits RateLimit-*`
              );
            }
          }
          if (status === '503') {
            assert.doesNotMatch(
              String(headers['RateLimit-Limit']?.description ?? ''),
              /Omitted on .*fallback/i,
              `POST ${intentCase.apiPath} 503 must not claim outer-catch fallback omits RateLimit-*`
            );
          }
        }
        if (intentCase.hasFreshness) {
          assert.equal(
            headers['X-Rate-Data-Freshness']?.schema?.example,
            'unknown',
            `POST ${intentCase.apiPath} ${status} must emit X-Rate-Data-Freshness: unknown`
          );
        } else {
          assert.equal(
            Object.prototype.hasOwnProperty.call(
              headers,
              'X-Rate-Data-Freshness'
            ),
            false,
            `POST ${intentCase.apiPath} ${status} must omit X-Rate-Data-Freshness`
          );
        }
        if (status === '503') {
          assert.equal(
            headers['Retry-After']?.schema?.example,
            5,
            `POST ${intentCase.apiPath} 503 must emit Retry-After: 5`
          );
        }
        if (status === '500') {
          assert.match(
            resp.description,
            /code: "INTERNAL_ERROR"/,
            `POST ${intentCase.apiPath} 500 must document code: "INTERNAL_ERROR"`
          );
          assert.match(
            resp.description,
            /OPTIONS.*preflight 500/,
            `POST ${intentCase.apiPath} 500 must clarify INTERNAL_ERROR is on OPTIONS preflight 500`
          );
          assert.match(
            resp.description,
            /POST.*500/,
            `POST ${intentCase.apiPath} 500 must document INTERNAL_ERROR on POST 500 responses`
          );
          assert.doesNotMatch(
            resp.description,
            /omits `code`/i,
            `POST ${intentCase.apiPath} 500 must not keep stale omits-code claim`
          );
        }
        assert.doesNotMatch(
          resp.description,
          /[\u2013\u2014]/,
          `POST ${intentCase.apiPath} ${status} description must use ASCII hyphens only`
        );
        for (const [hName, hSpec] of Object.entries(headers)) {
          assert.doesNotMatch(
            String(hSpec?.description ?? ''),
            /[\u2013\u2014]/,
            `POST ${intentCase.apiPath} ${status} header ${hName} description must use ASCII hyphens only`
          );
        }
      }

      const resp429 = responses['429'];
      assert.ok(resp429, `POST ${intentCase.apiPath} 429 must exist`);
      const headers429 = resp429.headers ?? {};
      assert.equal(headers429['Cache-Control']?.schema?.example, 'no-store');
      assert.equal(headers429.Vary?.schema?.example, 'Origin');
      assert.equal(
        headers429['X-Content-Type-Options']?.schema?.example,
        'nosniff'
      );
      if (!intentCase.hasFreshness) {
        assert.equal(
          headers429['Access-Control-Expose-Headers']?.schema?.example,
          intentCase.exposeHeaders,
          `POST ${intentCase.apiPath} 429 must expose exact headers`
        );
        assert.equal(
          Object.prototype.hasOwnProperty.call(
            headers429,
            'X-Rate-Data-Freshness'
          ),
          false,
          `POST ${intentCase.apiPath} 429 must omit X-Rate-Data-Freshness`
        );
      }
      assert.doesNotMatch(resp429.description, /[\u2013\u2014]/);
    }
  }

  // DOS/Rate#6742: /buy-or-wait and /ai-digest error responses document
  // Cache-Control, nosniff, freshness, Expose-Headers, and RateLimit-* parity.
  {
    const {
      PUBLIC_API_CORS_HEADERS: runtimeCorsHeaders,
      rateLimitExceededResponse: buildRateLimitExceededResponse,
    } = await import('@/server/rate/api-handler');
    const runtime429 = buildRateLimitExceededResponse(
      'Rate limit exceeded.',
      {
        ...runtimeCorsHeaders,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Rate-Data-Freshness': 'unknown',
      },
      60,
      { limit: 60, resetSeconds: 60, windowSeconds: 60 }
    );
    const expected429ExposeHeaders =
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness';
    assert.equal(
      runtime429.headers.get('Access-Control-Expose-Headers'),
      expected429ExposeHeaders
    );

    const routeCases: readonly {
      readonly apiPath: string;
      readonly errorStatuses: readonly string[];
    }[] = [
      {
        apiPath: '/api/v1/rate/buy-or-wait',
        errorStatuses: ['400', '404', '500', '503'],
      },
      {
        apiPath: '/api/v1/rate/ai-digest',
        errorStatuses: ['400', '500', '503'],
      },
    ];

    for (const routeCase of routeCases) {
      const responses = spec.paths[routeCase.apiPath]?.get?.responses ?? {};
      for (const status of routeCase.errorStatuses) {
        const resp = responses[status];
        assert.ok(resp, `GET ${routeCase.apiPath} ${status} must exist`);
        const headers = resp.headers ?? {};
        assert.equal(
          headers['Cache-Control']?.schema?.example,
          'no-store',
          `GET ${routeCase.apiPath} ${status} must emit Cache-Control: no-store`
        );
        assert.equal(
          headers['X-Content-Type-Options']?.schema?.example,
          'nosniff',
          `GET ${routeCase.apiPath} ${status} must emit X-Content-Type-Options: nosniff`
        );
        assert.equal(
          headers['X-Rate-Data-Freshness']?.schema?.example,
          'unknown',
          `GET ${routeCase.apiPath} ${status} must emit X-Rate-Data-Freshness: unknown`
        );
        assert.equal(
          headers['Access-Control-Expose-Headers']?.schema?.example,
          PUBLIC_API_BASE_EXPOSE_HEADERS,
          `GET ${routeCase.apiPath} ${status} must expose base public API headers`
        );
        assert.equal(headers['RateLimit-Limit']?.schema?.example, 60);
        assert.equal(headers['RateLimit-Remaining']?.schema?.example, 59);
        assert.equal(headers['RateLimit-Reset']?.schema?.example, 60);
        assert.equal(headers['RateLimit-Policy']?.schema?.example, '60;w=60');
        assert.equal(
          Object.prototype.hasOwnProperty.call(headers, 'Retry-After'),
          false,
          `GET ${routeCase.apiPath} ${status} must omit Retry-After`
        );
        assert.equal(
          Object.prototype.hasOwnProperty.call(headers, 'Vary'),
          false,
          `GET ${routeCase.apiPath} ${status} must omit Vary`
        );
        if (status === '500') {
          assert.match(resp.description, /code: "INTERNAL_ERROR"/);
          assert.doesNotMatch(resp.description, /omits `code`/i);
          assert.match(
            String(headers['RateLimit-Limit']?.description ?? ''),
            /60\/60\/60\/60;w=60/
          );
          assert.doesNotMatch(
            String(headers['RateLimit-Limit']?.description ?? ''),
            /120\/120\/60\/120;w=60/
          );
          assert.doesNotMatch(
            String(headers['RateLimit-Remaining']?.description ?? ''),
            /`120`/
          );
        }
        if (status === '503') {
          assert.match(resp.description, /code: "SERVICE_UNAVAILABLE"/);
          assert.match(
            String(headers['RateLimit-Limit']?.description ?? ''),
            /60\/60\/60\/60;w=60/
          );
        }
        assert.doesNotMatch(resp.description, /[\u2013\u2014]/);
        for (const [hName, hSpec] of Object.entries(headers)) {
          assert.doesNotMatch(
            String(hSpec?.description ?? ''),
            /[\u2013\u2014]/,
            `GET ${routeCase.apiPath} ${status} header ${hName} description must use ASCII hyphens only`
          );
        }
      }

      const resp429 = responses['429'];
      assert.ok(resp429, `GET ${routeCase.apiPath} 429 must exist`);
      const headers429 = resp429.headers ?? {};
      assert.equal(
        headers429['Cache-Control']?.schema?.example,
        runtime429.headers.get('Cache-Control')
      );
      assert.equal(
        headers429['X-Content-Type-Options']?.schema?.example,
        runtime429.headers.get('X-Content-Type-Options')
      );
      assert.equal(
        headers429['X-Rate-Data-Freshness']?.schema?.example,
        runtime429.headers.get('X-Rate-Data-Freshness')
      );
      assert.equal(
        String(headers429['Retry-After']?.schema?.example),
        runtime429.headers.get('Retry-After')
      );
      assert.equal(
        String(headers429['RateLimit-Limit']?.schema?.example),
        runtime429.headers.get('RateLimit-Limit')
      );
      assert.equal(
        String(headers429['RateLimit-Remaining']?.schema?.example),
        runtime429.headers.get('RateLimit-Remaining')
      );
      assert.equal(
        String(headers429['RateLimit-Reset']?.schema?.example),
        runtime429.headers.get('RateLimit-Reset')
      );
      assert.equal(
        headers429['RateLimit-Policy']?.schema?.example,
        runtime429.headers.get('RateLimit-Policy')
      );
      assert.equal(
        headers429['Access-Control-Expose-Headers']?.schema?.example,
        runtime429.headers.get('Access-Control-Expose-Headers')
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(headers429, 'Vary'),
        false,
        `GET ${routeCase.apiPath} 429 must omit Vary`
      );
      assert.doesNotMatch(resp429.description, /[\u2013\u2014]/);
      for (const [hName, hSpec] of Object.entries(headers429)) {
        assert.doesNotMatch(
          String(hSpec?.description ?? ''),
          /[\u2013\u2014]/,
          `GET ${routeCase.apiPath} 429 header ${hName} description must use ASCII hyphens only`
        );
      }
    }

    // Opt-in flag leaves other publicRateLimitedResponse callers unchanged.
    const products429Headers =
      spec.paths['/api/v1/rate/products']?.get?.responses['429']?.headers ?? {};
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        products429Headers,
        'X-Rate-Data-Freshness'
      ),
      false,
      'Unopted publicRateLimitedResponse callers must remain unchanged'
    );
  }

  console.warn(
    `✅ OpenAPI ReviewItem schema, >=95% response coverage (${(totalCoverage * 100).toFixed(1)}% total, ${(twoXxCoverage * 100).toFixed(1)}% 2xx, ${(jsonOpCoverage * 100).toFixed(1)}% JSON ops), zero-untyped-entity guard, public Cache-Control/error parity (27 endpoints) & endpoint parity suite passed (#2041, #2080, #2095, #2122, #2173, #2444, #2456, #2467, #2547, #2552, #3729, #4281, #4366, #4726, #4812, #4855, #4910, #4924, #6545, #6558, #6560, #6571, #6585, #6596, #6611, #6623, #6648, #6649, #6661, #6662, #6673, #6676, #6677, #6690, #6692, #6706, #6714, #6715, #6726, #6728, #6729, #6730, #6731, #6741, #6742)`
  );
}

main();
