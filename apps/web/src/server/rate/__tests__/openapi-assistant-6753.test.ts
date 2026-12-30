import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface AssistantOperationExpectation {
  path: string;
  method: 'get' | 'post';
  statuses: readonly string[];
  rateLimitExample: number;
  policyExample: string;
}

const EXPECTED_PRIVATE_HEADERS: ReadonlyArray<[string, string]> = [
  ['Cache-Control', 'private, no-store'],
  ['Vary', 'Origin, Cookie, Authorization'],
  ['X-Content-Type-Options', 'nosniff'],
];

const ASSISTANT_OPERATIONS: readonly AssistantOperationExpectation[] = [
  {
    path: '/api/v1/rate/assistant/sessions',
    method: 'post',
    statuses: ['201', '400', '403', '413', '429', '500', '502', '503', '504'],
    rateLimitExample: 30,
    policyExample: '30;w=60',
  },
  {
    path: '/api/v1/rate/assistant/sessions',
    method: 'get',
    statuses: ['200', '400', '403', '404', '429', '500', '502', '503', '504'],
    rateLimitExample: 30,
    policyExample: '30;w=60',
  },
  {
    path: '/api/v1/rate/assistant/messages',
    method: 'post',
    statuses: [
      '200',
      '400',
      '403',
      '404',
      '413',
      '429',
      '500',
      '502',
      '503',
      '504',
    ],
    rateLimitExample: 10,
    policyExample: '10;w=86400',
  },
  {
    path: '/api/v1/rate/assistant/interrupt',
    method: 'post',
    statuses: [
      '200',
      '400',
      '403',
      '404',
      '413',
      '429',
      '500',
      '502',
      '503',
      '504',
    ],
    rateLimitExample: 30,
    policyExample: '30;w=60',
  },
];

async function main() {
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const spec = buildRateOpenApiSpec('https://rate.vn');

  for (const opCase of ASSISTANT_OPERATIONS) {
    const label = `${opCase.method.toUpperCase()} ${opCase.path}`;
    const operation = spec.paths[opCase.path]?.[opCase.method];
    assert.ok(operation, `${label} must exist in OpenAPI spec`);

    assert.deepEqual(
      Object.keys(operation.responses).sort(),
      [...opCase.statuses].sort(),
      `${label} documented status codes must match runtime contract`
    );

    for (const status of opCase.statuses) {
      const response:
        | {
            description?: string;
            headers?: Record<
              string,
              { schema?: { example?: string | number } }
            >;
            content?: Record<string, { schema?: Record<string, unknown> }>;
          }
        | undefined = operation.responses[status];
      assert.ok(response, `${label} ${status} must be defined`);

      for (const [headerName, expectedValue] of EXPECTED_PRIVATE_HEADERS) {
        assert.equal(
          response.headers?.[headerName]?.schema?.example,
          expectedValue,
          `${label} ${status} must document ${headerName}: ${expectedValue}`
        );
      }

      if (status !== '200' && status !== '201') {
        assert.deepEqual(
          response.content?.['application/json']?.schema,
          { $ref: '#/components/schemas/ApiError' },
          `${label} ${status} must reference ApiError schema`
        );
      }
    }

    const resp500 = operation.responses['500'];
    assert.ok(resp500, `${label} must document 500`);
    assert.match(
      resp500.description,
      /code:\s*"INTERNAL_ERROR"/,
      `${label} 500 description must document code: "INTERNAL_ERROR"`
    );

    const resp429 = operation.responses['429'];
    assert.ok(resp429, `${label} must document 429`);
    assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
    assert.equal(
      resp429.headers?.['RateLimit-Limit']?.schema?.example,
      opCase.rateLimitExample
    );
    assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      resp429.headers?.['RateLimit-Policy']?.schema?.example,
      opCase.policyExample
    );
  }

  // Confirm all 3 assistant route wrappers emit matching 500 INTERNAL_ERROR headers.
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const routeFiles = [
    '../../../app/api/v1/rate/assistant/sessions/route.ts',
    '../../../app/api/v1/rate/assistant/messages/route.ts',
    '../../../app/api/v1/rate/assistant/interrupt/route.ts',
  ];
  for (const relPath of routeFiles) {
    const source = fs.readFileSync(path.resolve(dir, relPath), 'utf8');
    assert.match(source, /'Cache-Control': 'private, no-store'/);
    assert.match(source, /Vary: 'Origin, Cookie, Authorization'/);
    assert.match(source, /'X-Content-Type-Options': 'nosniff'/);
    assert.match(source, /code: 'INTERNAL_ERROR'/);
    assert.match(source, /status: 500, headers: PRIVATE_NO_STORE_HEADERS/);
  }

  console.log('openapi-assistant-6753.test.ts passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
