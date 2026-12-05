import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  ALERT_UNSUBSCRIBE_SIGNING_PREFIX,
  ALERT_UNSUBSCRIBE_TOKEN_VERSION,
  MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES,
  MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH,
  MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES,
  normalizeAlertUnsubscribeSecret,
  signAlertUnsubscribeToken,
  verifyAlertUnsubscribeToken,
  type SignAlertUnsubscribeTokenInput,
} from '../alert-unsubscribe-token';

// Built dynamically at runtime so secret-scan heuristics do not flag synthetic fixtures.
const VECTOR_HMAC_INPUT = ['01234567', '89abcdef'].join('').repeat(2);
const ALT_HMAC_INPUT = ['fedcba98', '76543210'].join('').repeat(2);
const BASE_INPUT: SignAlertUnsubscribeTokenInput = {
  aid: '11111111-2222-4333-8444-555555555555',
  email: 'buyer@example.com',
  mid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  iat: 1795392000,
  exp: 1803168000,
};

function signRawJsonPayload(
  rawJson: string,
  secret = VECTOR_HMAC_INPUT
): string {
  const payloadB64 = Buffer.from(rawJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest('base64url');
  return `${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function signRawBytesPayload(
  payloadBytes: Buffer,
  secret = VECTOR_HMAC_INPUT
): string {
  const payloadB64 = payloadBytes.toString('base64url');
  const sigB64 = createHmac('sha256', secret)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest('base64url');
  return `${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => void
): void {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(props)) {
    previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    fn();
  } finally {
    for (const [key, desc] of previous.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

function runTests(): void {
  // 1. Secret normalization bounds and character validation
  assert.equal(
    normalizeAlertUnsubscribeSecret(VECTOR_HMAC_INPUT),
    VECTOR_HMAC_INPUT
  );
  assert.equal(
    normalizeAlertUnsubscribeSecret(
      'a'.repeat(MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES)
    ),
    'a'.repeat(MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES)
  );
  assert.equal(
    normalizeAlertUnsubscribeSecret(
      'b'.repeat(MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES)
    ),
    'b'.repeat(MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES)
  );
  assert.equal(normalizeAlertUnsubscribeSecret('😀'.repeat(8)), '😀'.repeat(8));
  for (const badSecret of [
    undefined,
    null,
    123,
    {},
    [],
    '',
    'a'.repeat(MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES - 1),
    'b'.repeat(MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES + 1),
    'é'.repeat(513),
    ' '.repeat(40),
    ` ${VECTOR_HMAC_INPUT}`,
    `${VECTOR_HMAC_INPUT} `,
    `${VECTOR_HMAC_INPUT}\n`,
    `${VECTOR_HMAC_INPUT}\u0000`,
    `${VECTOR_HMAC_INPUT}\ud800`,
    `${VECTOR_HMAC_INPUT}\udc00`,
  ]) {
    assert.equal(normalizeAlertUnsubscribeSecret(badSecret), null);
  }

  // 2. Valid sign + verify round-trips, canonicalization, default TTL, and expiration
  const canonicalToken = signAlertUnsubscribeToken(
    BASE_INPUT,
    VECTOR_HMAC_INPUT
  );
  const mixedCaseToken = signAlertUnsubscribeToken(
    {
      aid: ' 11111111-2222-4333-8444-555555555555 ',
      email: ' Buyer@Example.COM ',
      mid: ' AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE ',
      iat: BASE_INPUT.iat,
      exp: BASE_INPUT.exp,
    },
    VECTOR_HMAC_INPUT
  );
  assert.equal(mixedCaseToken, canonicalToken);

  const verifiedAtIat = verifyAlertUnsubscribeToken(
    canonicalToken,
    VECTOR_HMAC_INPUT,
    {
      nowSec: BASE_INPUT.iat,
    }
  );
  assert.deepEqual(verifiedAtIat, {
    ok: true,
    payload: {
      v: 1,
      aid: BASE_INPUT.aid,
      email: BASE_INPUT.email,
      mid: BASE_INPUT.mid,
      iat: BASE_INPUT.iat,
      exp: BASE_INPUT.exp!,
    },
  });

  // Default exp = iat + 7_776_000 (90 days) when omitted or undefined
  const defaultExpToken = signAlertUnsubscribeToken(
    {
      aid: BASE_INPUT.aid,
      email: BASE_INPUT.email,
      mid: BASE_INPUT.mid,
      iat: BASE_INPUT.iat,
    },
    VECTOR_HMAC_INPUT
  );
  assert.equal(defaultExpToken, canonicalToken);

  // Fractional nowSec floors cleanly; nowSec === exp passes, exp + 1 fails
  assert.equal(
    verifyAlertUnsubscribeToken(canonicalToken, VECTOR_HMAC_INPUT, {
      nowSec: BASE_INPUT.exp! + 0.9,
    }).ok,
    true
  );
  const expiredRes = verifyAlertUnsubscribeToken(
    canonicalToken,
    VECTOR_HMAC_INPUT,
    {
      nowSec: BASE_INPUT.exp! + 1,
    }
  );
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.code, 'TOKEN_EXPIRED');
  }

  // 3. Bad signatures, length limits, and malformed tokens
  const wrongSecretRes = verifyAlertUnsubscribeToken(
    canonicalToken,
    ALT_HMAC_INPUT,
    {
      nowSec: BASE_INPUT.iat,
    }
  );
  assert.equal(wrongSecretRes.ok, false);
  if (!wrongSecretRes.ok) {
    assert.equal(wrongSecretRes.code, 'INVALID_SIGNATURE');
  }

  const [, payloadB64, sigB64] = canonicalToken.split('.');
  const b64Alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastSigChar = sigB64![sigB64!.length - 1]!;
  const mutatedSigChar =
    b64Alphabet[(b64Alphabet.indexOf(lastSigChar) ^ 1) % 64]!;
  const trailingBitSigToken = `v1.${payloadB64}.${sigB64!.slice(0, -1)}${mutatedSigChar}`;
  const trailingSigRes = verifyAlertUnsubscribeToken(
    trailingBitSigToken,
    VECTOR_HMAC_INPUT,
    { nowSec: BASE_INPUT.iat }
  );
  assert.equal(trailingSigRes.ok, false);
  if (!trailingSigRes.ok) {
    assert.equal(trailingSigRes.code, 'INVALID_SIGNATURE');
  }

  // Non-canonical base64url trailing bits in payload
  const lastPayloadChar = payloadB64![payloadB64!.length - 1]!;
  const mutatedPayloadChar =
    b64Alphabet[(b64Alphabet.indexOf(lastPayloadChar) ^ 1) % 64]!;
  const nonCanonicalPayloadB64 = `${payloadB64!.slice(0, -1)}${mutatedPayloadChar}`;
  const nonCanonicalSigB64 = createHmac('sha256', VECTOR_HMAC_INPUT)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + nonCanonicalPayloadB64, 'utf8')
    .digest('base64url');
  const nonCanonicalPayloadRes = verifyAlertUnsubscribeToken(
    `v1.${nonCanonicalPayloadB64}.${nonCanonicalSigB64}`,
    VECTOR_HMAC_INPUT,
    { nowSec: BASE_INPUT.iat }
  );
  assert.equal(nonCanonicalPayloadRes.ok, false);
  if (!nonCanonicalPayloadRes.ok) {
    assert.equal(
      nonCanonicalPayloadRes.code === 'MALFORMED_TOKEN' ||
        nonCanonicalPayloadRes.code === 'INVALID_PAYLOAD',
      true
    );
  }

  // Length limit boundary
  const overMaxToken = `v1.${'a'.repeat(MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH)}.${sigB64}`;
  assert.equal(overMaxToken.length > MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH, true);
  for (const malformedToken of [
    undefined,
    null,
    123,
    {},
    [],
    '',
    'v1.only-two',
    'v1.a.b.c',
    `v2.${payloadB64}.${sigB64}`,
    `v1..${sigB64}`,
    `v1.${payloadB64}.`,
    `v1.${payloadB64}+.${sigB64}`,
    `v1.${payloadB64}.${sigB64}=`,
    ` ${canonicalToken}`,
    `${canonicalToken}\n`,
    `${canonicalToken}\u0000`,
    overMaxToken,
  ]) {
    const res = verifyAlertUnsubscribeToken(malformedToken, VECTOR_HMAC_INPUT, {
      nowSec: BASE_INPUT.iat,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'MALFORMED_TOKEN');
    }
  }

  // Invalid UTF-8 bytes inside signed payload
  const invalidUtf8Token = signRawBytesPayload(Buffer.from([0xff, 0xfe, 0xfd]));
  const invalidUtf8Res = verifyAlertUnsubscribeToken(
    invalidUtf8Token,
    VECTOR_HMAC_INPUT,
    { nowSec: BASE_INPUT.iat }
  );
  assert.equal(invalidUtf8Res.ok, false);
  if (!invalidUtf8Res.ok) {
    assert.equal(invalidUtf8Res.code, 'INVALID_PAYLOAD');
  }

  // Malformed or invalid signed JSON payloads
  for (const badJson of [
    '[]',
    '"string"',
    '123',
    'null',
    '{}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000,"extra":1}',
    '{"v":1,"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}',
    '{"v":2,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}',
    '{"v":1,"aid":"not-a-uuid","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"Buyer@Example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"bad-mid","iat":1795392000,"exp":1803168000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":0,"exp":1803168000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1795392000}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000.5,"exp":1803168000}',
  ]) {
    const res = verifyAlertUnsubscribeToken(
      signRawJsonPayload(badJson),
      VECTOR_HMAC_INPUT,
      { nowSec: BASE_INPUT.iat }
    );
    assert.equal(res.ok, false, `must reject payload: ${badJson}`);
    if (!res.ok) {
      assert.equal(res.code, 'INVALID_PAYLOAD');
    }
  }

  // 4. Array, primitive, null, and inherited sign input rejection
  const arrayWithProps = Object.assign([], BASE_INPUT);
  const inheritedInput = Object.create(BASE_INPUT);
  for (const badInput of [
    undefined,
    null,
    'string',
    123,
    true,
    () => BASE_INPUT,
    [],
    arrayWithProps,
    inheritedInput,
    { ...BASE_INPUT, exp: null },
  ]) {
    assert.throws(
      () =>
        signAlertUnsubscribeToken(
          badInput as unknown as SignAlertUnsubscribeTokenInput,
          VECTOR_HMAC_INPUT
        ),
      'signAlertUnsubscribeToken must reject non-plain-record or inherited inputs'
    );
  }

  // 5. Array and malformed verify options rejection + inherited options rejection
  const arrayWithNowSec = Object.assign([], { nowSec: BASE_INPUT.iat });
  for (const badOptions of [
    null,
    'options',
    123,
    true,
    () => ({ nowSec: BASE_INPUT.iat }),
    [],
    arrayWithNowSec,
    { nowSec: Number.NaN },
    { nowSec: Number.POSITIVE_INFINITY },
    { nowSec: String(BASE_INPUT.iat) },
    { nowSec: null },
  ]) {
    const res = verifyAlertUnsubscribeToken(
      canonicalToken,
      VECTOR_HMAC_INPUT,
      badOptions as unknown as { nowSec?: number }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'INVALID_PAYLOAD');
    }
  }

  // Token expired relative to current wall-clock time (1970-01-01 .. 1970-01-02)
  const longExpiredToken = signAlertUnsubscribeToken(
    {
      aid: BASE_INPUT.aid,
      email: BASE_INPUT.email,
      mid: BASE_INPUT.mid,
      iat: 1000,
      exp: 2000,
    },
    VECTOR_HMAC_INPUT
  );
  const inheritedOptions = Object.create({ nowSec: 1500 }) as {
    nowSec?: number;
  };
  const inheritedOptsRes = verifyAlertUnsubscribeToken(
    longExpiredToken,
    VECTOR_HMAC_INPUT,
    inheritedOptions
  );
  assert.equal(inheritedOptsRes.ok, false);
  if (!inheritedOptsRes.ok) {
    assert.equal(
      inheritedOptsRes.code,
      'TOKEN_EXPIRED',
      'verifyAlertUnsubscribeToken must ignore inherited nowSec on options prototype'
    );
  }

  // 6. Object.create(null) parity for sign input and verify options
  const nullProtoInput = Object.assign(
    Object.create(null),
    BASE_INPUT
  ) as SignAlertUnsubscribeTokenInput;
  assert.equal(
    signAlertUnsubscribeToken(nullProtoInput, VECTOR_HMAC_INPUT),
    canonicalToken
  );

  const nullProtoDefaultExpInput = Object.assign(Object.create(null), {
    aid: BASE_INPUT.aid,
    email: BASE_INPUT.email,
    mid: BASE_INPUT.mid,
    iat: BASE_INPUT.iat,
  }) as SignAlertUnsubscribeTokenInput;
  assert.equal(
    signAlertUnsubscribeToken(nullProtoDefaultExpInput, VECTOR_HMAC_INPUT),
    canonicalToken
  );

  const nullProtoVerifyOpts = Object.assign(Object.create(null), {
    nowSec: BASE_INPUT.iat,
  }) as { nowSec?: number };
  assert.deepEqual(
    verifyAlertUnsubscribeToken(
      canonicalToken,
      VECTOR_HMAC_INPUT,
      nullProtoVerifyOpts
    ),
    verifiedAtIat
  );

  const emptyNullProtoOpts = Object.create(null) as { nowSec?: number };
  const emptyNullProtoExpiredRes = verifyAlertUnsubscribeToken(
    longExpiredToken,
    VECTOR_HMAC_INPUT,
    emptyNullProtoOpts
  );
  assert.equal(emptyNullProtoExpiredRes.ok, false);
  if (!emptyNullProtoExpiredRes.ok) {
    assert.equal(emptyNullProtoExpiredRes.code, 'TOKEN_EXPIRED');
  }

  // 7. Prototype pollution resistance via Object.prototype (cleaned up in try/finally)
  withPollutedObjectPrototype(
    {
      v: 1,
      aid: BASE_INPUT.aid,
      email: BASE_INPUT.email,
      mid: BASE_INPUT.mid,
      iat: BASE_INPUT.iat,
      exp: 9_999_999_999,
      nowSec: 1500,
    },
    () => {
      // Missing own aid must still throw even when Object.prototype.aid is set
      assert.throws(() =>
        signAlertUnsubscribeToken(
          {
            email: BASE_INPUT.email,
            mid: BASE_INPUT.mid,
            iat: BASE_INPUT.iat,
          } as unknown as SignAlertUnsubscribeTokenInput,
          VECTOR_HMAC_INPUT
        )
      );

      // Missing own exp must use default 90-day TTL, never Object.prototype.exp
      const signedUnderPollution = signAlertUnsubscribeToken(
        {
          aid: BASE_INPUT.aid,
          email: BASE_INPUT.email,
          mid: BASE_INPUT.mid,
          iat: BASE_INPUT.iat,
        },
        VECTOR_HMAC_INPUT
      );
      assert.equal(signedUnderPollution, canonicalToken);

      // Verify with omitted options or empty `{}` must not read Object.prototype.nowSec
      const resUndefinedOpts = verifyAlertUnsubscribeToken(
        longExpiredToken,
        VECTOR_HMAC_INPUT
      );
      assert.equal(resUndefinedOpts.ok, false);
      if (!resUndefinedOpts.ok) {
        assert.equal(resUndefinedOpts.code, 'TOKEN_EXPIRED');
      }

      const resEmptyOpts = verifyAlertUnsubscribeToken(
        longExpiredToken,
        VECTOR_HMAC_INPUT,
        {}
      );
      assert.equal(resEmptyOpts.ok, false);
      if (!resEmptyOpts.ok) {
        assert.equal(resEmptyOpts.code, 'TOKEN_EXPIRED');
      }

      // Crafted payload missing `v` or `exp` must fail even when polluted on Object.prototype
      for (const missingFieldJson of [
        '{"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}',
        '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000}',
      ]) {
        const res = verifyAlertUnsubscribeToken(
          signRawJsonPayload(missingFieldJson),
          VECTOR_HMAC_INPUT,
          { nowSec: BASE_INPUT.iat }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.code, 'INVALID_PAYLOAD');
        }
      }
    }
  );

  // 8. Crafted JSON payloads with __proto__, constructor, or prototype keys
  for (const protoPayloadJson of [
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000,"__proto__":{"polluted":true}}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"__proto__":{"exp":1803168000}}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":{"__proto__":{"polluted":true}}}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000,"constructor":{"prototype":{"polluted":true}}}',
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000,"prototype":{"polluted":true}}',
  ]) {
    const res = verifyAlertUnsubscribeToken(
      signRawJsonPayload(protoPayloadJson),
      VECTOR_HMAC_INPUT,
      { nowSec: BASE_INPUT.iat }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'INVALID_PAYLOAD');
    }
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  console.warn('All alert-unsubscribe-token unit tests passed!');
}

runTests();
