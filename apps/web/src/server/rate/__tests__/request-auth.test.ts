import assert from 'node:assert/strict';

import {
  authenticateRateRequest,
  isMissingRpcError,
  isSameOriginRequest,
  mapRpcRejection,
  readBearerToken,
  readCookieAccessToken,
} from '../request-auth';
import type { CookieRecord } from '@/lib/supabase/cookies';

function withPrototypeProps(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      configurable: true,
      writable: true,
    });
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of keys) {
        Reflect.deleteProperty(Object.prototype, key);
      }
    });
}

async function testReadCookieAccessToken(): Promise<void> {
  // Valid plain JSON cookie
  assert.equal(
    await readCookieAccessToken([
      {
        name: 'sb-proj-auth-token',
        value: JSON.stringify({ access_token: '  valid.jwt.token  ' }),
      },
    ]),
    'valid.jwt.token'
  );

  // Valid base64- chunked cookies (.0, .1)
  const chunkedPayload = `base64-${Buffer.from(
    JSON.stringify({ access_token: 'chunked.jwt.token' }),
    'utf8'
  ).toString('base64url')}`;
  const mid = Math.floor(chunkedPayload.length / 2);
  assert.equal(
    await readCookieAccessToken([
      { name: 'sb-proj-auth-token.0', value: chunkedPayload.slice(0, mid) },
      { name: 'sb-proj-auth-token.1', value: chunkedPayload.slice(mid) },
    ]),
    'chunked.jwt.token'
  );

  // Oversized cookie (> 16384 chars)
  assert.equal(
    await readCookieAccessToken([
      {
        name: 'sb-proj-auth-token',
        value: JSON.stringify({ access_token: 'a'.repeat(16_400) }),
      },
    ]),
    null
  );

  // Oversized decoded JSON (> 16384 chars) via base64-
  const oversizedDecoded = `base64-${Buffer.from(
    JSON.stringify({ access_token: 'valid', pad: 'x'.repeat(16_400) }),
    'utf8'
  ).toString('base64url')}`;
  assert.equal(
    await readCookieAccessToken([
      { name: 'sb-proj-auth-token', value: oversizedDecoded },
    ]),
    null
  );

  // Malformed JSON and non-object JSON (arrays, primitives)
  for (const badValue of [
    '{not-json',
    'base64-not!valid!base64',
    JSON.stringify([{ access_token: 'array.item.token' }]),
    JSON.stringify(['array.str.token']),
    JSON.stringify('string-session'),
    JSON.stringify(12345),
    JSON.stringify(null),
    JSON.stringify(true),
  ]) {
    assert.equal(
      await readCookieAccessToken([
        { name: 'sb-proj-auth-token', value: badValue },
      ]),
      null,
      `expected null for payload: ${badValue}`
    );
  }

  // Invalid, whitespace, control char, oversized, and sentinel tokens
  for (const badToken of [
    '',
    '   ',
    'token with spaces',
    'token\twith\ttabs',
    'token\u0007bell',
    't'.repeat(4097),
    'null',
    'NULL',
    'undefined',
    'NaN',
    'true',
    'false',
    '000',
    '0',
  ]) {
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb-proj-auth-token',
          value: JSON.stringify({ access_token: badToken }),
        },
      ]),
      null,
      `expected null for bad token: ${JSON.stringify(badToken)}`
    );
  }

  // Non-array cookie input and non-plain-record cookie items
  assert.equal(
    await readCookieAccessToken(null as unknown as CookieRecord[]),
    null
  );
  assert.equal(
    await readCookieAccessToken({} as unknown as CookieRecord[]),
    null
  );
  assert.equal(
    await readCookieAccessToken([
      null as unknown as CookieRecord,
      ['sb-proj-auth-token', '{}'] as unknown as CookieRecord,
      123 as unknown as CookieRecord,
    ]),
    null
  );

  // Reject inherited Object.prototype.access_token
  await withPrototypeProps({ access_token: 'forged.proto.token' }, async () => {
    assert.equal(
      await readCookieAccessToken([
        { name: 'sb-proj-auth-token', value: JSON.stringify({}) },
      ]),
      null,
      'must reject inherited Object.prototype.access_token'
    );
  });

  // Reject inherited Object.prototype.name and Object.prototype.value
  await withPrototypeProps(
    {
      name: 'sb-proj-auth-token',
      value: JSON.stringify({ access_token: 'forged.cookie.token' }),
    },
    async () => {
      assert.equal(
        await readCookieAccessToken([{} as unknown as CookieRecord]),
        null,
        'must reject cookie missing own name and value'
      );
      assert.equal(
        await readCookieAccessToken([
          { name: 'sb-proj-auth-token' } as unknown as CookieRecord,
        ]),
        null,
        'must reject cookie with inherited value'
      );
      assert.equal(
        await readCookieAccessToken([
          {
            value: JSON.stringify({ access_token: 'forged.cookie.token' }),
          } as unknown as CookieRecord,
        ]),
        null,
        'must reject cookie with inherited name'
      );
    }
  );
}

function testReadBearerToken(): void {
  const reqWithAuth = (auth: string) =>
    new Request('https://rate.vn/api/test', {
      headers: { Authorization: auth },
    });

  assert.equal(
    readBearerToken(reqWithAuth('Bearer valid.jwt.token')),
    'valid.jwt.token'
  );
  assert.equal(
    readBearerToken(reqWithAuth('bearer   valid.jwt.token  ')),
    'valid.jwt.token'
  );

  // Invalid inputs and sentinel tokens
  assert.equal(readBearerToken(null as unknown as Request), '');
  assert.equal(readBearerToken([] as unknown as Request), '');
  assert.equal(readBearerToken(new Request('https://rate.vn/api/test')), '');
  for (const header of [
    'Basic abcdef',
    'Bearer ',
    'Bearer null',
    'Bearer undefined',
    'Bearer 000',
    'Bearer nan',
    'Bearer true',
    'Bearer false',
    'Bearer bad token',
    'Bearer bad\u0007token',
    `Bearer ${'a'.repeat(4097)}`,
  ]) {
    assert.equal(
      readBearerToken(reqWithAuth(header)),
      '',
      `expected empty token for header: ${JSON.stringify(header)}`
    );
  }
}

function testIsSameOriginRequest(): void {
  const makeReq = (url: string, headers: Record<string, string>) =>
    new Request(url, { headers });

  assert.equal(
    isSameOriginRequest(
      makeReq('https://rate.vn/api/reviews', {
        Origin: 'https://rate.vn',
        Host: 'rate.vn',
      })
    ),
    true
  );

  assert.equal(
    isSameOriginRequest(
      makeReq('http://localhost:3000/api/reviews', {
        Origin: 'http://localhost:3000',
        'x-forwarded-host': 'localhost:3000, internal.proxy',
      })
    ),
    true
  );

  // Falls back to request.url host when Host and x-forwarded-host are absent
  assert.equal(
    isSameOriginRequest(
      makeReq('https://rate.vn/api/reviews', {
        Origin: 'https://rate.vn',
      })
    ),
    true
  );

  // Rejects cross-origin, port mismatch, bad protocols, credentials, and bad hosts
  const rejectedCases: Array<[string, Record<string, string>]> = [
    ['cross-site origin', { Origin: 'https://evil.example', Host: 'rate.vn' }],
    ['port mismatch', { Origin: 'https://rate.vn:8443', Host: 'rate.vn' }],
    ['null origin', { Origin: 'null', Host: 'rate.vn' }],
    ['ftp scheme', { Origin: 'ftp://rate.vn', Host: 'rate.vn' }],
    [
      'credentials in origin',
      { Origin: 'https://u:p@rate.vn', Host: 'rate.vn' },
    ],
    [
      'double-dot host',
      { Origin: 'https://rate.vn', 'x-forwarded-host': 'rate..vn' },
    ],
    [
      'leading-dot host',
      { Origin: 'https://rate.vn', 'x-forwarded-host': '.rate.vn' },
    ],
    [
      'host with slash',
      { Origin: 'https://rate.vn', 'x-forwarded-host': 'rate.vn/x' },
    ],
    ['missing origin', { Host: 'rate.vn' }],
  ];
  for (const [label, headers] of rejectedCases) {
    assert.equal(
      isSameOriginRequest(makeReq('https://rate.vn/api/reviews', headers)),
      false,
      `expected false for ${label}`
    );
  }

  assert.equal(isSameOriginRequest(null as unknown as Request), false);
  assert.equal(isSameOriginRequest([] as unknown as Request), false);
}

async function testPrototypeSafeAuthAndRpcHelpers(): Promise<void> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    const missingConfig = await authenticateRateRequest(
      new Request('https://rate.vn/api/reviews'),
      'post review',
      ['bad-cors'] as unknown as Record<string, string>
    );
    assert.equal(missingConfig.ok, false);
    if (!missingConfig.ok) {
      assert.equal(missingConfig.response.status, 500);
      const body = (await missingConfig.response.json()) as { code: string };
      assert.equal(body.code, 'CONFIG_MISSING');
    }

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

    await withPrototypeProps(
      { access_token: 'forged.proto.token' },
      async () => {
        const cookieVal = encodeURIComponent(JSON.stringify({}));
        const res = await authenticateRateRequest(
          new Request('https://rate.vn/api/reviews', {
            headers: {
              Origin: 'https://rate.vn',
              Host: 'rate.vn',
              Cookie: `sb-proj-auth-token=${cookieVal}`,
            },
          }),
          'post review'
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.response.status, 401);
          const body = (await res.response.json()) as { code: string };
          assert.equal(body.code, 'AUTH_INVALID');
        }
      }
    );

    await withPrototypeProps({ code: 'P0001' }, () => {
      const table = {
        P0001: { status: 400, code: 'BAD_INPUT', error: 'Invalid input' },
      };
      assert.equal(mapRpcRejection({}, table), null);
      assert.equal(
        mapRpcRejection([] as unknown as { code?: string }, table),
        null
      );
    });

    await withPrototypeProps({ code: 'PGRST202' }, () => {
      assert.equal(isMissingRpcError({}), false);
      assert.equal(
        isMissingRpcError([] as unknown as { code?: string }),
        false
      );
    });
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
  }
}

async function main(): Promise<void> {
  await testReadCookieAccessToken();
  testReadBearerToken();
  testIsSameOriginRequest();
  await testPrototypeSafeAuthAndRpcHelpers();
  console.warn('✅ request-auth tests passed (#2732)');
}

main();
