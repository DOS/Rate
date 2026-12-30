import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

async function main() {
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const { PUBLIC_API_CORS_HEADERS, inspectRateLimitResponse } =
    await import('@/server/rate/api-handler');
  const { DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN } =
    await import('@/server/rate/agent-telemetry');

  const spec = buildRateOpenApiSpec('https://rate.vn');

  const expectedExposeHeaders =
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness';

  // Verify parity with actual inspectRateLimitResponse() runtime headers.
  const runtime429 = inspectRateLimitResponse(
    {
      ...PUBLIC_API_CORS_HEADERS,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
    { limit: 30, resetSeconds: 60 }
  );
  assert.equal(runtime429.status, 429);
  assert.equal(runtime429.headers.get('cache-control'), 'no-store');
  assert.equal(runtime429.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    runtime429.headers.get(DATA_FRESHNESS_HEADER.toLowerCase()),
    DATA_FRESHNESS_UNKNOWN
  );
  assert.equal(
    runtime429.headers.get('access-control-expose-headers'),
    expectedExposeHeaders
  );
  assert.equal(runtime429.headers.get('retry-after'), '60');
  assert.equal(runtime429.headers.get('ratelimit-limit'), '30');
  assert.equal(runtime429.headers.get('ratelimit-remaining'), '0');
  assert.equal(runtime429.headers.get('ratelimit-reset'), '60');
  assert.equal(runtime429.headers.get('ratelimit-policy'), '30;w=60');

  for (const apiPath of [
    '/api/v1/rate/lookup',
    '/api/v1/rate/inspect',
  ] as const) {
    const resp429 = spec.paths[apiPath]?.get?.responses['429'];
    assert.ok(resp429, `GET ${apiPath} 429 response must exist`);
    const headers429 = resp429.headers ?? {};

    assert.equal(
      headers429['Cache-Control']?.schema?.example,
      runtime429.headers.get('cache-control'),
      `GET ${apiPath} 429 Cache-Control must match runtime`
    );
    assert.equal(
      headers429['X-Content-Type-Options']?.schema?.example,
      runtime429.headers.get('x-content-type-options'),
      `GET ${apiPath} 429 X-Content-Type-Options must match runtime`
    );
    assert.equal(
      headers429[DATA_FRESHNESS_HEADER]?.schema?.example,
      runtime429.headers.get(DATA_FRESHNESS_HEADER.toLowerCase()),
      `GET ${apiPath} 429 ${DATA_FRESHNESS_HEADER} must match runtime`
    );
    assert.equal(
      headers429['Access-Control-Expose-Headers']?.schema?.example,
      runtime429.headers.get('access-control-expose-headers'),
      `GET ${apiPath} 429 Access-Control-Expose-Headers must match runtime`
    );
    assert.equal(
      String(headers429['Retry-After']?.schema?.example),
      runtime429.headers.get('retry-after'),
      `GET ${apiPath} 429 Retry-After must match runtime`
    );
    assert.equal(
      String(headers429['RateLimit-Limit']?.schema?.example),
      runtime429.headers.get('ratelimit-limit'),
      `GET ${apiPath} 429 RateLimit-Limit must match runtime`
    );
    assert.equal(
      String(headers429['RateLimit-Remaining']?.schema?.example),
      runtime429.headers.get('ratelimit-remaining'),
      `GET ${apiPath} 429 RateLimit-Remaining must match runtime`
    );
    assert.equal(
      String(headers429['RateLimit-Reset']?.schema?.example),
      runtime429.headers.get('ratelimit-reset'),
      `GET ${apiPath} 429 RateLimit-Reset must match runtime`
    );
    assert.equal(
      headers429['RateLimit-Policy']?.schema?.example,
      runtime429.headers.get('ratelimit-policy'),
      `GET ${apiPath} 429 RateLimit-Policy must match runtime`
    );

    for (const [hName, hSpec] of Object.entries(headers429)) {
      if (typeof hSpec?.description === 'string') {
        assert.doesNotMatch(
          hSpec.description,
          /[\u2013\u2014]/,
          `GET ${apiPath} 429 header ${hName} description must use ASCII hyphens only`
        );
      }
    }
  }

  // Opt-in flag on inspectRateLimitedResponse leaves unopted callers unchanged.
  const products429Headers =
    spec.paths['/api/v1/rate/products']?.get?.responses['429']?.headers ?? {};
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      products429Headers,
      DATA_FRESHNESS_HEADER
    ),
    false,
    'Unopted publicRateLimitedResponse callers must remain unchanged'
  );

  // Verify GET /api/v1/rate/lookup declares optional ?format=opensearch param.
  const lookupGet = spec.paths['/api/v1/rate/lookup']?.get;
  assert.ok(lookupGet, 'GET /api/v1/rate/lookup must exist');
  const formatParam = lookupGet.parameters?.find((p) => p.name === 'format');
  assert.ok(formatParam, 'GET /api/v1/rate/lookup must declare format param');
  assert.equal(formatParam.in, 'query');
  assert.notEqual(formatParam.required, true);
  assert.equal(formatParam.schema.type, 'string');
  assert.deepEqual(formatParam.schema.enum, ['opensearch']);
  assert.equal(formatParam.schema.default, undefined);
  assert.match(
    formatParam.description,
    /OpenSearch 1\.1 Suggestion JSON array/
  );
  assert.match(
    formatParam.description,
    /\[query, titles, descriptions, urls\]/
  );
  assert.match(formatParam.description, /application\/x-suggestions\+json/);
  assert.doesNotMatch(formatParam.description, /[\u2013\u2014]/);

  // Verify OpenAPI 3.1.0 application/x-suggestions+json tuple schema (#6788).
  assert.equal(spec.openapi, '3.1.0');
  const lookup200 = lookupGet.responses['200'];
  assert.ok(lookup200, 'GET /api/v1/rate/lookup 200 response must exist');
  assert.doesNotMatch(lookup200.description, /[\u2013\u2014]/);

  const jsonSchema = lookup200.content?.['application/json']?.schema as
    | {
        type?: string;
        properties?: {
          ok?: { type?: string; example?: boolean };
          data?: { $ref?: string };
        };
      }
    | undefined;
  assert.ok(
    jsonSchema,
    'GET /api/v1/rate/lookup 200 must keep application/json schema intact'
  );
  assert.equal(jsonSchema.type, 'object');
  assert.equal(jsonSchema.properties?.ok?.type, 'boolean');
  assert.equal(
    jsonSchema.properties?.data?.$ref,
    '#/components/schemas/InspectionResult'
  );

  interface TupleSlotSchema {
    type?: string;
    maxLength?: number;
    maxItems?: number;
    description?: string;
    items?: {
      type?: string;
      maxLength?: number;
      format?: string;
    };
  }
  interface SuggestionsTupleSchema {
    type?: string;
    description?: string;
    minItems?: number;
    maxItems?: number;
    items?: unknown;
    prefixItems?: TupleSlotSchema[];
    example?: unknown;
  }

  const suggestionsSchema = lookup200.content?.[
    'application/x-suggestions+json'
  ]?.schema as SuggestionsTupleSchema | undefined;
  assert.ok(
    suggestionsSchema,
    'GET /api/v1/rate/lookup 200 must document application/x-suggestions+json schema'
  );
  assert.equal(suggestionsSchema.type, 'array');
  assert.equal(suggestionsSchema.minItems, 4);
  assert.equal(suggestionsSchema.maxItems, 4);
  assert.equal(suggestionsSchema.items, false);
  assert.ok(
    typeof suggestionsSchema.description === 'string' &&
      suggestionsSchema.description.length > 0
  );
  assert.doesNotMatch(suggestionsSchema.description, /[\u2013\u2014]/);

  const prefixItems = suggestionsSchema.prefixItems;
  assert.ok(
    Array.isArray(prefixItems) && prefixItems.length === 4,
    'application/x-suggestions+json schema must define 4 prefixItems'
  );
  for (const [idx, slot] of prefixItems.entries()) {
    assert.ok(
      typeof slot.description === 'string' && slot.description.length > 0,
      `prefixItems[${idx}] must have a description`
    );
    assert.doesNotMatch(
      slot.description,
      /[\u2013\u2014]/,
      `prefixItems[${idx}] description must use ASCII hyphens only`
    );
  }

  const [querySlot, titlesSlot, descriptionsSlot, urlsSlot] = prefixItems;
  assert.equal(querySlot?.type, 'string');
  assert.equal(querySlot?.maxLength, 256);

  assert.equal(titlesSlot?.type, 'array');
  assert.equal(titlesSlot?.maxItems, 10);
  assert.equal(titlesSlot?.items?.type, 'string');
  assert.equal(titlesSlot?.items?.maxLength, 160);

  assert.equal(descriptionsSlot?.type, 'array');
  assert.equal(descriptionsSlot?.maxItems, 10);
  assert.equal(descriptionsSlot?.items?.type, 'string');
  assert.equal(descriptionsSlot?.items?.maxLength, 180);

  assert.equal(urlsSlot?.type, 'array');
  assert.equal(urlsSlot?.maxItems, 10);
  assert.equal(urlsSlot?.items?.type, 'string');
  assert.equal(urlsSlot?.items?.format, 'uri');

  const isValidAgainstTupleSchema = (value: unknown): boolean => {
    if (!Array.isArray(value)) return false;
    if (
      typeof suggestionsSchema.minItems === 'number' &&
      value.length < suggestionsSchema.minItems
    ) {
      return false;
    }
    if (
      typeof suggestionsSchema.maxItems === 'number' &&
      value.length > suggestionsSchema.maxItems
    ) {
      return false;
    }
    if (
      suggestionsSchema.items === false &&
      value.length > prefixItems.length
    ) {
      return false;
    }
    for (let i = 0; i < prefixItems.length; i += 1) {
      const slot = prefixItems[i];
      const entry: unknown = value[i];
      if (!slot) return false;
      if (slot.type === 'string') {
        if (typeof entry !== 'string') return false;
        if (
          typeof slot.maxLength === 'number' &&
          Array.from(entry).length > slot.maxLength
        ) {
          return false;
        }
      } else if (slot.type === 'array') {
        if (!Array.isArray(entry)) return false;
        if (typeof slot.maxItems === 'number' && entry.length > slot.maxItems) {
          return false;
        }
        for (const item of entry) {
          if (slot.items?.type === 'string' && typeof item !== 'string') {
            return false;
          }
          if (
            typeof item === 'string' &&
            typeof slot.items?.maxLength === 'number' &&
            Array.from(item).length > slot.items.maxLength
          ) {
            return false;
          }
          if (typeof item === 'string' && slot.items?.format === 'uri') {
            try {
              const parsed = new URL(item);
              if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                return false;
              }
            } catch {
              return false;
            }
          }
        }
      }
    }
    return true;
  };

  assert.equal(
    isValidAgainstTupleSchema(suggestionsSchema.example),
    true,
    'application/x-suggestions+json schema example must match prefixItems'
  );
  const exampleUrls = (suggestionsSchema.example as unknown[])[3] as string[];
  assert.equal(
    exampleUrls[0],
    'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
    'application/x-suggestions+json example URL must use canonical /smartphones/ category slug'
  );
  assert.equal(
    isValidAgainstTupleSchema(['', [], [], []]),
    true,
    'Empty OpenSearch tuple must match prefixItems'
  );
  assert.equal(
    isValidAgainstTupleSchema(['q', [], []]),
    false,
    'Truncated 3-element tuple must fail minItems validation'
  );
  assert.equal(
    isValidAgainstTupleSchema(['q', [], [], [], 'extra']),
    false,
    '5-element tuple must fail maxItems/items:false validation'
  );
  assert.equal(
    isValidAgainstTupleSchema(['q', ['t'], ['d'], ['not-a-uri']]),
    false,
    'Invalid URL entry must fail format:uri validation'
  );
  assert.equal(
    isValidAgainstTupleSchema(['q', Array(11).fill('t'), [], []]),
    false,
    'Titles array over 10 items must fail maxItems validation'
  );

  // Verify runtime empty ?format=opensearch response matches documented content type & schema.
  const lookupRoute = await import('@/app/api/v1/rate/lookup/route');
  const runtimeOpenSearchEmpty = await lookupRoute.GET(
    new Request('https://rate.vn/api/v1/rate/lookup?format=opensearch', {
      headers: { 'x-forwarded-for': '203.0.113.201' },
    })
  );
  assert.equal(runtimeOpenSearchEmpty.status, 200);
  const contentType = runtimeOpenSearchEmpty.headers.get('content-type') ?? '';
  assert.equal(
    contentType.split(';')[0]?.trim().toLowerCase(),
    'application/x-suggestions+json'
  );
  const runtimeTuple: unknown = await runtimeOpenSearchEmpty.json();
  assert.deepEqual(runtimeTuple, ['', [], [], []]);
  assert.equal(isValidAgainstTupleSchema(runtimeTuple), true);

  console.warn(
    '✅ OpenAPI lookup/inspect 429 headers, format=opensearch, and suggestions schema suite passed (#6763, #6788)'
  );
}

main();
