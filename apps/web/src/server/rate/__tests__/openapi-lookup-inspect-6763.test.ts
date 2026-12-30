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

  console.warn(
    '✅ OpenAPI lookup/inspect 429 headers and format=opensearch suite passed (#6763)'
  );
}

main();
