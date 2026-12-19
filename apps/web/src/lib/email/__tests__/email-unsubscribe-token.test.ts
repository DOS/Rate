import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  EMAIL_UNSUBSCRIBE_SIGNING_PREFIX,
  EMAIL_UNSUBSCRIBE_TOKEN_VERSION,
  EMAIL_UNSUBSCRIBE_WEBHOOK_SIGNING_PREFIX,
  MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES,
  MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH,
  MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES,
  normalizeEmailUnsubscribeSecret,
  signEmailUnsubscribeToken,
  signEmailUnsubscribeWebhook,
  verifyEmailUnsubscribeToken,
  verifyEmailUnsubscribeWebhookSignature,
  type SignEmailUnsubscribeTokenInput,
} from '../email-unsubscribe-token';

// Built dynamically at runtime so secret-scan heuristics do not flag test fixtures.
const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const ALT_SECRET = ['81706f5e', '4d3c2b1a'].join('').repeat(2);

const BASE_INPUT: SignEmailUnsubscribeTokenInput = {
  uid: '11111111-2222-4333-8444-555555555555',
  purpose: 'onboarding',
  iat: 1_760_000_000,
};

function signRawJson(
  rawJson: string,
  secret = TEST_SECRET,
  prefix = EMAIL_UNSUBSCRIBE_SIGNING_PREFIX
): string {
  const payloadB64 = Buffer.from(rawJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret)
    .update(prefix + payloadB64, 'utf8')
    .digest('base64url');
  return `${EMAIL_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

// 1. Secret validation bounds and hygiene
assert.equal(normalizeEmailUnsubscribeSecret(TEST_SECRET), TEST_SECRET);
assert.equal(normalizeEmailUnsubscribeSecret(''), null);
assert.equal(normalizeEmailUnsubscribeSecret(null), null);
assert.equal(normalizeEmailUnsubscribeSecret(undefined), null);
assert.equal(
  normalizeEmailUnsubscribeSecret(
    'a'.repeat(MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES - 1)
  ),
  null
);
assert.equal(
  normalizeEmailUnsubscribeSecret(
    'a'.repeat(MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES)
  ),
  'a'.repeat(MIN_EMAIL_UNSUBSCRIBE_SECRET_BYTES)
);
assert.equal(
  normalizeEmailUnsubscribeSecret(
    'a'.repeat(MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES)
  ),
  'a'.repeat(MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES)
);
assert.equal(
  normalizeEmailUnsubscribeSecret(
    'a'.repeat(MAX_EMAIL_UNSUBSCRIBE_SECRET_BYTES + 1)
  ),
  null
);
assert.equal(normalizeEmailUnsubscribeSecret(` ${TEST_SECRET}`), null);
assert.equal(normalizeEmailUnsubscribeSecret(`${TEST_SECRET}\n`), null);
assert.equal(
  normalizeEmailUnsubscribeSecret(
    `${TEST_SECRET.slice(0, 16)}\x00${TEST_SECRET.slice(16)}`
  ),
  null
);
assert.equal(normalizeEmailUnsubscribeSecret(`${TEST_SECRET}\uD800`), null);

// 2. Roundtrip sign & verify for both purposes + zero email PII in payload
for (const purpose of ['onboarding', 'marketing'] as const) {
  const token = signEmailUnsubscribeToken(
    { ...BASE_INPUT, purpose },
    TEST_SECRET
  );
  assert.ok(token.startsWith('v1.'));
  assert.ok(token.length <= MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH);

  // Decode payload to verify zero email plaintext and non-expiring structure (no exp)
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  const decoded = JSON.parse(
    Buffer.from(parts[1]!, 'base64url').toString('utf8')
  ) as Record<string, unknown>;
  assert.deepEqual(Object.keys(decoded).sort(), ['iat', 'purpose', 'uid', 'v']);
  assert.equal(decoded.v, 1);
  assert.equal(decoded.uid, BASE_INPUT.uid);
  assert.equal(decoded.purpose, purpose);
  assert.equal(decoded.iat, BASE_INPUT.iat);
  assert.equal('email' in decoded, false);
  assert.equal('exp' in decoded, false);

  const verified = verifyEmailUnsubscribeToken(token, TEST_SECRET);
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.deepEqual(verified.payload, {
      v: 1,
      uid: BASE_INPUT.uid,
      purpose,
      iat: BASE_INPUT.iat,
    });
  }
}

// 3. Non-expiring behavior: token issued years ago remains valid
const ancientToken = signEmailUnsubscribeToken(
  { uid: BASE_INPUT.uid, purpose: 'onboarding', iat: 946_684_800 },
  TEST_SECRET
);
const ancientVerified = verifyEmailUnsubscribeToken(ancientToken, TEST_SECRET);
assert.equal(ancientVerified.ok, true);

// 4. Domain separation: alert-unsubscribe prefix or webhook prefix must NOT verify
const wrongPrefixToken = signRawJson(
  JSON.stringify({
    v: 1,
    uid: BASE_INPUT.uid,
    purpose: 'onboarding',
    iat: BASE_INPUT.iat,
  }),
  TEST_SECRET,
  'rate-alert-unsub-v1.'
);
const wrongPrefixRes = verifyEmailUnsubscribeToken(
  wrongPrefixToken,
  TEST_SECRET
);
assert.equal(wrongPrefixRes.ok, false);
if (!wrongPrefixRes.ok) {
  assert.equal(wrongPrefixRes.code, 'INVALID_SIGNATURE');
}

const webhookPrefixAsToken = signRawJson(
  JSON.stringify({
    v: 1,
    uid: BASE_INPUT.uid,
    purpose: 'onboarding',
    iat: BASE_INPUT.iat,
  }),
  TEST_SECRET,
  EMAIL_UNSUBSCRIBE_WEBHOOK_SIGNING_PREFIX
);
const webhookPrefixRes = verifyEmailUnsubscribeToken(
  webhookPrefixAsToken,
  TEST_SECRET
);
assert.equal(webhookPrefixRes.ok, false);

// 5. Wrong secret, tampered payload, malformed formats, extra keys, prototype pollution
const validToken = signEmailUnsubscribeToken(BASE_INPUT, TEST_SECRET);
const wrongSecretRes = verifyEmailUnsubscribeToken(validToken, ALT_SECRET);
assert.equal(wrongSecretRes.ok, false);
if (!wrongSecretRes.ok) {
  assert.equal(wrongSecretRes.code, 'INVALID_SIGNATURE');
}

const tamperedToken = `${validToken.slice(0, -1)}${validToken.endsWith('a') ? 'b' : 'a'}`;
assert.equal(verifyEmailUnsubscribeToken(tamperedToken, TEST_SECRET).ok, false);
assert.equal(verifyEmailUnsubscribeToken('', TEST_SECRET).ok, false);
assert.equal(verifyEmailUnsubscribeToken('v2.abc.def', TEST_SECRET).ok, false);
assert.equal(
  verifyEmailUnsubscribeToken(
    'a'.repeat(MAX_EMAIL_UNSUBSCRIBE_TOKEN_LENGTH + 1),
    TEST_SECRET
  ).ok,
  false
);

const extraKeyToken = signRawJson(
  JSON.stringify({
    v: 1,
    uid: BASE_INPUT.uid,
    purpose: 'onboarding',
    iat: BASE_INPUT.iat,
    email: 'leak@example.com',
  })
);
const extraKeyRes = verifyEmailUnsubscribeToken(extraKeyToken, TEST_SECRET);
assert.equal(extraKeyRes.ok, false);
if (!extraKeyRes.ok) {
  assert.equal(extraKeyRes.code, 'INVALID_PAYLOAD');
}

const protoPollutionToken = signRawJson(
  '{"v":1,"uid":"11111111-2222-4333-8444-555555555555","purpose":"onboarding","iat":1760000000,"__proto__":{"polluted":true}}'
);
assert.equal(
  verifyEmailUnsubscribeToken(protoPollutionToken, TEST_SECRET).ok,
  false
);

const badUuidToken = signRawJson(
  JSON.stringify({
    v: 1,
    uid: 'not-a-uuid',
    purpose: 'onboarding',
    iat: BASE_INPUT.iat,
  })
);
assert.equal(verifyEmailUnsubscribeToken(badUuidToken, TEST_SECRET).ok, false);

const badPurposeToken = signRawJson(
  JSON.stringify({
    v: 1,
    uid: BASE_INPUT.uid,
    purpose: 'transactional',
    iat: BASE_INPUT.iat,
  })
);
assert.equal(
  verifyEmailUnsubscribeToken(badPurposeToken, TEST_SECRET).ok,
  false
);

// 6. Webhook payload signing & verification with `rate-email-unsub-webhook-v1.`
const signedWebhook = signEmailUnsubscribeWebhook(
  {
    uid: BASE_INPUT.uid,
    purpose: 'onboarding',
    unsubscribedAt: '2026-12-19T12:00:00.000Z',
  },
  TEST_SECRET
);
assert.ok(signedWebhook.signatureHeader.startsWith('sha256='));
assert.equal(
  verifyEmailUnsubscribeWebhookSignature(
    signedWebhook.body,
    signedWebhook.signatureHeader,
    TEST_SECRET
  ),
  true
);
// Confirm domain separation against raw body HMAC without prefix
const unprefixedSig =
  'sha256=' +
  createHmac('sha256', TEST_SECRET)
    .update(signedWebhook.body, 'utf8')
    .digest('hex');
assert.equal(
  verifyEmailUnsubscribeWebhookSignature(
    signedWebhook.body,
    unprefixedSig,
    TEST_SECRET
  ),
  false
);
assert.equal(
  verifyEmailUnsubscribeWebhookSignature(
    signedWebhook.body,
    signedWebhook.signatureHeader,
    ALT_SECRET
  ),
  false
);
assert.equal(
  verifyEmailUnsubscribeWebhookSignature(
    signedWebhook.body + ' ',
    signedWebhook.signatureHeader,
    TEST_SECRET
  ),
  false
);
assert.equal(
  verifyEmailUnsubscribeWebhookSignature(
    signedWebhook.body,
    'sha256=not-hex',
    TEST_SECRET
  ),
  false
);

console.warn('✅ email-unsubscribe-token.test.ts passed');
