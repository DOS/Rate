import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface AssistantOperationExpectation {
  path: string;
  method: 'get' | 'post';
  statuses: readonly string[];
  successStatus: '200' | '201';
  rateLimitExample: number;
  policyExample: string;
  expectSuccessRateLimitHeaders: boolean;
  expect503RetryAfter: boolean;
  expect503QuotaStoreRetryAfter?: boolean;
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
    statuses: [
      '201',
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
    successStatus: '201',
    rateLimitExample: 30,
    policyExample: '30;w=60',
    expectSuccessRateLimitHeaders: false,
    expect503RetryAfter: true,
  },
  {
    path: '/api/v1/rate/assistant/sessions',
    method: 'get',
    statuses: ['200', '400', '403', '404', '429', '500', '502', '503', '504'],
    successStatus: '200',
    rateLimitExample: 30,
    policyExample: '30;w=60',
    expectSuccessRateLimitHeaders: false,
    expect503RetryAfter: true,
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
    successStatus: '200',
    rateLimitExample: 10,
    policyExample: '10;w=86400',
    expectSuccessRateLimitHeaders: true,
    expect503RetryAfter: true,
    expect503QuotaStoreRetryAfter: true,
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
    successStatus: '200',
    rateLimitExample: 30,
    policyExample: '30;w=60',
    expectSuccessRateLimitHeaders: false,
    expect503RetryAfter: false,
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
              {
                description?: string;
                schema?: { type?: string; example?: string | number };
              }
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

    const respSuccess = operation.responses[opCase.successStatus];
    assert.ok(respSuccess, `${label} must document ${opCase.successStatus}`);
    if (opCase.expectSuccessRateLimitHeaders) {
      assert.equal(
        respSuccess.headers?.['RateLimit-Limit']?.schema?.type,
        'integer'
      );
      assert.equal(
        respSuccess.headers?.['RateLimit-Limit']?.schema?.example,
        10
      );
      assert.equal(
        respSuccess.headers?.['RateLimit-Remaining']?.schema?.type,
        'integer'
      );
      assert.equal(
        respSuccess.headers?.['RateLimit-Remaining']?.schema?.example,
        9
      );
      assert.equal(
        respSuccess.headers?.['RateLimit-Reset']?.schema?.type,
        'integer'
      );
      assert.equal(
        respSuccess.headers?.['RateLimit-Reset']?.schema?.example,
        86400
      );
      assert.equal(
        'RateLimit-Policy' in (respSuccess.headers ?? {}),
        false,
        `${label} ${opCase.successStatus} must NOT document RateLimit-Policy`
      );
    } else {
      for (const headerName of [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
      ]) {
        assert.equal(
          headerName in (respSuccess.headers ?? {}),
          false,
          `${label} ${opCase.successStatus} must NOT document ${headerName}`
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

    const resp503 = operation.responses['503'];
    assert.ok(resp503, `${label} must document 503`);
    if (opCase.expect503RetryAfter) {
      const retryAfter = resp503.headers?.['Retry-After'];
      assert.ok(retryAfter, `${label} 503 must document optional Retry-After`);
      assert.equal(retryAfter.schema?.type, 'integer');
      assert.equal(retryAfter.schema?.example, 2);
      assert.match(retryAfter.description ?? '', /AGENT_STARTING/);
      assert.match(resp503.description, /AGENT_STARTING/);
      if (opCase.expect503QuotaStoreRetryAfter) {
        assert.match(retryAfter.description ?? '', /QUOTA_STORE_UNAVAILABLE/);
        assert.match(retryAfter.description ?? '', /\b5s\b/);
      } else {
        assert.doesNotMatch(
          retryAfter.description ?? '',
          /QUOTA_STORE_UNAVAILABLE/
        );
      }
    } else {
      assert.equal(
        'Retry-After' in (resp503.headers ?? {}),
        false,
        `${label} 503 must NOT document Retry-After`
      );
      assert.doesNotMatch(resp503.description, /AGENT_STARTING/);
      assert.doesNotMatch(resp503.description, /QUOTA_STORE_UNAVAILABLE/);
    }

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

  const sessionsPost404 =
    spec.paths['/api/v1/rate/assistant/sessions']?.post?.responses['404'];
  assert.ok(sessionsPost404, 'POST /api/v1/rate/assistant/sessions 404 exists');
  assert.match(sessionsPost404.description, /SESSION_NOT_FOUND/);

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

  // Verify runtime parity in assistant-dosclaw.ts:
  // - 200 message responses attach buildRateLimitHeaders(dailyCheck) (no RateLimit-Policy)
  // - interrupt does not opt into AGENT_STARTING Retry-After mapping
  const handlerSource = fs.readFileSync(
    path.resolve(dir, '../assistant-dosclaw.ts'),
    'utf8'
  );
  const interruptStart = handlerSource.indexOf(
    'export async function handleAssistantInterrupt('
  );
  assert.ok(interruptStart !== -1, 'handleAssistantInterrupt must exist');
  const interruptSource = handlerSource.slice(interruptStart);
  assert.doesNotMatch(interruptSource, /isAgentStarting/);
  assert.equal(
    (handlerSource.match(/buildRateLimitHeaders\(dailyCheck\)/g) ?? []).length,
    2,
    'both SSE and JSON 200 message responses must emit buildRateLimitHeaders(dailyCheck)'
  );
  assert.doesNotMatch(
    handlerSource,
    /buildAssistantRateLimitHeaders\(dailyCheck/
  );

  console.log('openapi-assistant-6753.test.ts passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
