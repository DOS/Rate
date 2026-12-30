import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

async function main() {
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const { buildPublicPolicyRateLimitHeaders } =
    await import('@/server/rate/api-handler');
  const { INTENT_MATCH_CLIENT_LIMIT_PER_MIN } =
    await import('@/server/rate/shopping-intent');

  // Verify runtime helper values emitted by outer POST catch paths (#6764).
  const staticPolicyHeaders = buildPublicPolicyRateLimitHeaders(
    INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
    60
  );
  assert.deepEqual(staticPolicyHeaders, {
    'RateLimit-Limit': '20',
    'RateLimit-Remaining': '20',
    'RateLimit-Reset': '60',
    'RateLimit-Policy': '20;w=60',
  });

  const spec = buildRateOpenApiSpec('https://rate.vn');

  const cases = [
    {
      apiPath: '/api/v1/rate/watchlist/intent-match',
      errorRemaining: 19,
      hasPreChargeNote: true,
    },
    {
      apiPath: '/api/v1/rate/watchlist/intent-check',
      errorRemaining: 20,
      hasPreChargeNote: true,
    },
  ] as const;

  for (const intentCase of cases) {
    const responses = spec.paths[intentCase.apiPath]?.post?.responses;
    assert.ok(responses, `POST ${intentCase.apiPath} responses must exist`);

    const resp500 = responses['500'];
    assert.ok(resp500, `POST ${intentCase.apiPath} 500 must exist`);
    assert.match(
      resp500.description,
      /`code: "INTERNAL_ERROR"` on `OPTIONS` preflight 500 and both inner \(`jsonApiError`\) and outer \(`NextResponse\.json`\) `POST` 500 paths/,
      `POST ${intentCase.apiPath} 500 must state INTERNAL_ERROR is emitted on OPTIONS and both inner and outer POST 500 paths`
    );
    assert.doesNotMatch(
      resp500.description,
      /omits `code`/i,
      `POST ${intentCase.apiPath} 500 must not keep stale omits-code claim`
    );
    assert.match(resp500.description, /code: "INTERNAL_ERROR"/);
    assert.match(resp500.description, /OPTIONS.*preflight 500/);
    assert.doesNotMatch(resp500.description, /[\u2013\u2014]/);

    const resp503 = responses['503'];
    assert.ok(resp503, `POST ${intentCase.apiPath} 503 must exist`);
    assert.doesNotMatch(resp503.description, /[\u2013\u2014]/);

    for (const [status, resp] of [
      ['500', resp500],
      ['503', resp503],
    ] as const) {
      const headers = resp.headers ?? {};
      assert.equal(headers['RateLimit-Limit']?.schema?.example, 20);
      assert.equal(
        headers['RateLimit-Remaining']?.schema?.example,
        intentCase.errorRemaining
      );
      assert.equal(headers['RateLimit-Reset']?.schema?.example, 60);
      assert.equal(headers['RateLimit-Policy']?.schema?.example, '20;w=60');

      for (const rlHeader of [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
      ] as const) {
        const desc = String(headers[rlHeader]?.description ?? '');
        assert.match(
          desc,
          /outer `POST` catch emit(?:s)? static policy headers \(`20\/20\/60\/20;w=60`, never `120;w=60`\)/i,
          `POST ${intentCase.apiPath} ${status} ${rlHeader} must document outer POST catch static policy headers`
        );
        if (intentCase.hasPreChargeNote) {
          assert.match(
            desc,
            /Pre-charge errors and outer `POST` catch/,
            `POST ${intentCase.apiPath} ${status} ${rlHeader} must retain pre-charge note`
          );
        }
        if (status === '500') {
          assert.match(desc, /Omitted on `OPTIONS` 500/);
          assert.doesNotMatch(desc, /outer-catch fallback/i);
        } else {
          assert.doesNotMatch(desc, /Omitted on .*fallback/i);
        }
        assert.doesNotMatch(desc, /[\u2013\u2014]/);
      }

      if (status === '503') {
        const retryAfter = headers['Retry-After'];
        assert.ok(
          retryAfter,
          `POST ${intentCase.apiPath} 503 must declare Retry-After`
        );
        assert.equal(retryAfter.schema?.example, 5);
        assert.match(
          String(retryAfter.description ?? ''),
          /outer `POST` catch 503/,
          `POST ${intentCase.apiPath} 503 Retry-After must mention outer POST catch 503`
        );
        assert.match(
          String(retryAfter.description ?? ''),
          /Retry-After: 5/,
          `POST ${intentCase.apiPath} 503 Retry-After must mention Retry-After: 5`
        );
        assert.doesNotMatch(
          String(retryAfter.description ?? ''),
          /[\u2013\u2014]/
        );
      }
    }
  }

  console.warn(
    '✅ OpenAPI intent-match/intent-check outer POST catch 500/503 suite passed (#6778)'
  );
}

main();
