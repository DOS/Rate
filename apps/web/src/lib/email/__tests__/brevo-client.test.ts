import assert from 'node:assert/strict';
import {
  BREVO_SMTP_EMAIL_URL,
  DEFAULT_ONBOARDING_EMAIL_FROM,
  DEFAULT_ONBOARDING_EMAIL_REPLY_TO,
  parseEmailAddress,
  sendBrevoOnboardingEmail,
  type BrevoSendInput,
} from '../brevo-client';

const SAMPLE_INPUT: BrevoSendInput = {
  apiKey: ['xkeysib', 'synthetic', 'test', 'key'].join('-'),
  from: 'Rate.vn <hi@rate.vn>',
  replyTo: 'hi@rate.vn',
  toEmail: 'buyer@example.com',
  toName: 'Minh Nguyen',
  subject: 'Chào mừng bạn đến với Rate.vn',
  htmlContent: '<p>Hello</p>',
  textContent: 'Hello',
  unsubscribeUrl:
    'https://rate.vn/api/v1/rate/email/unsubscribe?token=v1.abc.def&locale=vi',
  locale: 'vi',
};

async function runTests() {
  // 1. Default sender/reply-to constants & address parsing
  assert.equal(DEFAULT_ONBOARDING_EMAIL_FROM, 'Rate.vn <hi@rate.vn>');
  assert.equal(DEFAULT_ONBOARDING_EMAIL_REPLY_TO, 'hi@rate.vn');
  assert.deepEqual(parseEmailAddress('Rate.vn <hi@rate.vn>'), {
    name: 'Rate.vn',
    email: 'hi@rate.vn',
  });
  assert.deepEqual(parseEmailAddress('hi@rate.vn'), {
    name: 'Rate.vn',
    email: 'hi@rate.vn',
  });
  assert.equal(parseEmailAddress('not-an-email'), null);
  assert.equal(parseEmailAddress('bad\r\n@example.com'), null);

  // 2. Happy path 201 -> sent with providerMessageId and RFC 8058 headers
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const sentOutcome = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(
        JSON.stringify({ messageId: '<20261219.abc@smtp-relay.mailin.fr>' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  assert.equal(capturedUrl, BREVO_SMTP_EMAIL_URL);
  assert.equal(capturedInit?.method, 'POST');
  const reqHeaders = capturedInit?.headers as Record<string, string>;
  assert.equal(reqHeaders['api-key'], SAMPLE_INPUT.apiKey);
  assert.equal(reqHeaders['content-type'], 'application/json');

  const reqBody = JSON.parse(String(capturedInit?.body)) as Record<
    string,
    unknown
  >;
  assert.deepEqual(reqBody.sender, { name: 'Rate.vn', email: 'hi@rate.vn' });
  assert.deepEqual(reqBody.replyTo, {
    email: 'hi@rate.vn',
  });
  assert.deepEqual(reqBody.to, [
    { email: 'buyer@example.com', name: 'Minh Nguyen' },
  ]);
  const emailHeaders = reqBody.headers as Record<string, string>;
  assert.equal(
    emailHeaders['List-Unsubscribe'],
    `<${SAMPLE_INPUT.unsubscribeUrl}>`
  );
  assert.equal(
    emailHeaders['List-Unsubscribe-Post'],
    'List-Unsubscribe=One-Click'
  );
  assert.deepEqual(reqBody.tags, ['rate-onboarding', 'locale-vi']);

  assert.equal(sentOutcome.status, 'sent');
  if (sentOutcome.status === 'sent') {
    assert.equal(sentOutcome.httpStatus, 201);
    assert.equal(
      sentOutcome.providerMessageId,
      '<20261219.abc@smtp-relay.mailin.fr>'
    );
  }

  // 2b. Omitting from/replyTo falls back to DEFAULT_ONBOARDING_EMAIL_FROM and DEFAULT_ONBOARDING_EMAIL_REPLY_TO
  let defaultCapturedBody: Record<string, unknown> | null = null;
  const {
    from: _omitFrom,
    replyTo: _omitReplyTo,
    ...inputWithoutFrom
  } = SAMPLE_INPUT;
  const defaultSentOutcome = await sendBrevoOnboardingEmail(inputWithoutFrom, {
    fetchImpl: async (_url, init) => {
      defaultCapturedBody = JSON.parse(String(init?.body)) as Record<
        string,
        unknown
      >;
      return new Response(
        JSON.stringify({
          messageId: '<20261220.default@smtp-relay.mailin.fr>',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  assert.equal(defaultSentOutcome.status, 'sent');
  assert.ok(defaultCapturedBody);
  assert.deepEqual(defaultCapturedBody['sender'], {
    name: 'Rate.vn',
    email: 'hi@rate.vn',
  });
  assert.deepEqual(defaultCapturedBody['replyTo'], {
    email: 'hi@rate.vn',
  });

  // 3. 4xx responses -> failed with normalized code (never echoes raw body/PII)
  for (const status of [400, 401, 403, 429]) {
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 'invalid_parameter',
            message: 'buyer@example.com rejected',
          }),
          { status }
        ),
    });
    assert.equal(out.status, 'failed');
    if (out.status === 'failed') {
      assert.equal(out.errorCode, `HTTP_${status}`);
      assert.equal(out.httpStatus, status);
      assert.equal(out.errorCode.includes('buyer@example.com'), false);
    }
  }

  // 4. 5xx responses -> unknown (never auto-retried)
  for (const status of [500, 502, 503, 504]) {
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => new Response('upstream error', { status }),
    });
    assert.equal(out.status, 'unknown');
    if (out.status === 'unknown') {
      assert.equal(out.errorCode, `HTTP_${status}`);
      assert.equal(out.httpStatus, status);
    }
  }

  // 5. Timeout / AbortError -> unknown
  for (const name of ['TimeoutError', 'AbortError']) {
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => {
        const err = new Error('timed out');
        err.name = name;
        throw err;
      },
    });
    assert.equal(out.status, 'unknown');
    if (out.status === 'unknown') {
      assert.equal(out.errorCode, 'TIMEOUT');
    }
  }

  // 6. Pre-send deterministic network/DNS/TLS errors -> failed
  for (const [code, expectedErrorCode] of [
    ['ENOTFOUND', 'DNS_ERROR'],
    ['ECONNREFUSED', 'CONNECT_REFUSED'],
    ['CERT_HAS_EXPIRED', 'TLS_ERROR'],
  ] as const) {
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => {
        const err = new TypeError('fetch failed') as TypeError & {
          cause?: { code: string };
        };
        err.cause = { code };
        throw err;
      },
    });
    assert.equal(out.status, 'failed');
    if (out.status === 'failed') {
      assert.equal(out.errorCode, expectedErrorCode);
    }
  }

  // 7. Ambiguous post-send socket reset -> unknown (might already have been delivered)
  const ambiguousOut = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
    fetchImpl: async () => {
      const err = new TypeError('fetch failed') as TypeError & {
        cause?: { code: string };
      };
      err.cause = { code: 'ECONNRESET' };
      throw err;
    },
  });
  assert.equal(ambiguousOut.status, 'unknown');
  if (ambiguousOut.status === 'unknown') {
    assert.equal(ambiguousOut.errorCode, 'NETWORK_AMBIGUOUS');
  }

  // 8. Pre-request validation rejects without calling fetch
  let fetchCalled = false;
  const invalidEmailOut = await sendBrevoOnboardingEmail(
    { ...SAMPLE_INPUT, toEmail: 'bad-email' },
    {
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 201 });
      },
    }
  );
  assert.equal(fetchCalled, false);
  assert.equal(invalidEmailOut.status, 'failed');
  if (invalidEmailOut.status === 'failed') {
    assert.equal(invalidEmailOut.errorCode, 'INVALID_RECIPIENT');
  }

  const invalidUnsubOut = await sendBrevoOnboardingEmail(
    { ...SAMPLE_INPUT, unsubscribeUrl: 'javascript:alert(1)' },
    {
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 201 });
      },
    }
  );
  assert.equal(fetchCalled, false);
  assert.equal(invalidUnsubOut.status, 'failed');
  if (invalidUnsubOut.status === 'failed') {
    assert.equal(invalidUnsubOut.errorCode, 'INVALID_UNSUBSCRIBE_URL');
  }

  console.warn('✅ brevo-client.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
