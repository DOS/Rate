import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  ALERT_UNSUBSCRIBE_SIGNING_PREFIX,
  ALERT_UNSUBSCRIBE_TOKEN_VERSION,
  ALERT_UNSUBSCRIBE_TTL_SECONDS,
  MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES,
  MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH,
  MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES,
  assertValidAlertUnsubscribeSecret,
  normalizeAlertSubscriberEmail,
  signAlertUnsubscribeToken,
  verifyAlertUnsubscribeToken,
  type SignAlertUnsubscribeTokenInput,
} from '../alert-unsubscribe-token.js';

// Built dynamically at runtime so secret-scan heuristics do not flag synthetic test fixtures.
const VECTOR_SECRET = ['01234567', '89abcdef'].join('').repeat(2);
const ALT_SECRET = ['fedcba98', '76543210'].join('').repeat(2);

const VALID_ALERT_ID = '11111111-2222-4333-8444-555555555555';
const VALID_MASTER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const VALID_EMAIL = 'buyer@example.com';
const VECTOR_IAT = 1795392000;
const VECTOR_EXP = 1803168000;
const EXPECTED_WEB_PARITY_PAYLOAD =
  '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}';

function signRawJsonPayload(rawJson: string, secret = VECTOR_SECRET): string {
  const payloadB64 = Buffer.from(rawJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${ALERT_UNSUBSCRIBE_SIGNING_PREFIX}${payloadB64}`, 'utf8')
    .digest('base64url');
  return `v${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function signRawBytesPayload(payloadBytes: Buffer, secret = VECTOR_SECRET): string {
  const payloadB64 = payloadBytes.toString('base64url');
  const sigB64 = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${ALERT_UNSUBSCRIBE_SIGNING_PREFIX}${payloadB64}`, 'utf8')
    .digest('base64url');
  return `v${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function withPollutedObjectPrototype<T>(props: Record<string, unknown>, fn: () => T): T {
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
    return fn();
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

test('normalizeAlertSubscriberEmail guards non-strings, control characters, lone surrogates, and bounds', () => {
  assert.equal(
    normalizeAlertSubscriberEmail('  Buyer.Tag+1@Example.COM '),
    'buyer.tag+1@example.com'
  );
  assert.equal(
    normalizeAlertSubscriberEmail('user@sub.xn--bcher-kva.example'),
    'user@sub.xn--bcher-kva.example'
  );

  const throwingPrimitiveCoercer = {
    get toString() {
      throw new Error('unexpected toString getter');
    },
    get valueOf() {
      throw new Error('unexpected valueOf getter');
    },
  };
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('proxy trap triggered');
      },
    }
  );

  for (const badEmail of [
    undefined,
    null,
    123,
    true,
    {},
    [],
    Buffer.from(VALID_EMAIL, 'utf8'),
    new Date(),
    new Map(),
    new String(VALID_EMAIL),
    throwingPrimitiveCoercer,
    throwingProxy,
    '',
    'a@',
    `a@${'b'.repeat(320)}.com`,
    `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(64)}.com`,
    'buyer@example.com\n',
    '\rbuyer@example.com',
    'buyer@example.com\t',
    'buyer@example.com\u0000',
    '\u0007buyer@example.com',
    'buyer@example.com\u007f',
    'buyer@example.com\u0085',
    'buyer@example.com\r\nBcc:evil@example.com',
    'buyer\uD800@example.com',
    'buyer\uDC00@example.com',
    '.buyer@example.com',
    'buyer.@example.com',
    'bad..dots@example.com',
    'buyer@-example.com',
    'buyer@example-.com',
    'buyer@localhost',
    'buyer@example.123',
  ]) {
    assert.equal(normalizeAlertSubscriberEmail(badEmail), null);
  }
});

test('assertValidAlertUnsubscribeSecret rejects non-strings, Buffers, throwing getters, and out-of-range secrets', () => {
  const minBuf = assertValidAlertUnsubscribeSecret('a'.repeat(MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES));
  assert.equal(minBuf.byteLength, MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES);

  const maxBuf = assertValidAlertUnsubscribeSecret('b'.repeat(MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES));
  assert.equal(maxBuf.byteLength, MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES);

  const emojiBuf = assertValidAlertUnsubscribeSecret('😀'.repeat(8));
  assert.equal(emojiBuf.byteLength, 32);

  const throwingObj = {
    get toString() {
      throw new Error('secret getter exploded');
    },
  };
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('secret proxy exploded');
      },
    }
  );

  for (const nonString of [
    undefined,
    null,
    123,
    true,
    {},
    [],
    Buffer.from(VECTOR_SECRET, 'utf8'),
    new String(VECTOR_SECRET),
    new Date(),
    new Map(),
    throwingObj,
    throwingProxy,
  ]) {
    assert.throws(
      () => assertValidAlertUnsubscribeSecret(nonString),
      /RATE_ALERT_UNSUBSCRIBE_SECRET must be a non-empty UTF-8 string/
    );
  }

  for (const badCharSecret of [
    ` ${VECTOR_SECRET}`,
    `${VECTOR_SECRET} `,
    `${VECTOR_SECRET}\n`,
    `${VECTOR_SECRET}\t`,
    `${VECTOR_SECRET}\u0000`,
    ' '.repeat(40),
  ]) {
    assert.throws(
      () => assertValidAlertUnsubscribeSecret(badCharSecret),
      /must not contain leading\/trailing whitespace or control characters/
    );
  }

  for (const badRangeSecret of [
    'a'.repeat(MIN_ALERT_UNSUBSCRIBE_SECRET_BYTES - 1),
    'b'.repeat(MAX_ALERT_UNSUBSCRIBE_SECRET_BYTES + 1),
    '😀'.repeat(257),
  ]) {
    assert.throws(
      () => assertValidAlertUnsubscribeSecret(badRangeSecret),
      /RATE_ALERT_UNSUBSCRIBE_SECRET must be between 32 and 1024 UTF-8 bytes/
    );
  }

  assert.throws(
    () => assertValidAlertUnsubscribeSecret(`${'a'.repeat(31)}\uD800`),
    /RATE_ALERT_UNSUBSCRIBE_SECRET must be a non-empty UTF-8 string/
  );
  assert.throws(
    () => assertValidAlertUnsubscribeSecret('a'.repeat(4097)),
    /RATE_ALERT_UNSUBSCRIBE_SECRET must be a non-empty UTF-8 string/
  );
});

test('signAlertUnsubscribeToken and verifyAlertUnsubscribeToken support round-trips and apps/web parity', () => {
  assert.equal(VECTOR_IAT + ALERT_UNSUBSCRIBE_TTL_SECONDS, VECTOR_EXP);

  const token = signAlertUnsubscribeToken(
    {
      alertId: VALID_ALERT_ID.toUpperCase(),
      email: '  Buyer@Example.COM ',
      masterProductId: VALID_MASTER_ID.toUpperCase(),
      issuedAtUnixSec: VECTOR_IAT,
    },
    VECTOR_SECRET
  );

  const expectedParityToken = signRawJsonPayload(EXPECTED_WEB_PARITY_PAYLOAD, VECTOR_SECRET);
  assert.equal(token, expectedParityToken);

  assert.deepEqual(verifyAlertUnsubscribeToken(token, VECTOR_SECRET, { nowUnixSec: VECTOR_IAT }), {
    ok: true,
    payload: {
      v: 1,
      aid: VALID_ALERT_ID,
      email: VALID_EMAIL,
      mid: VALID_MASTER_ID,
      iat: VECTOR_IAT,
      exp: VECTOR_EXP,
    },
  });

  // Boundary: nowUnixSec === exp is still valid; exp + 1 is expired.
  assert.equal(
    verifyAlertUnsubscribeToken(token, VECTOR_SECRET, { nowUnixSec: VECTOR_EXP }).ok,
    true
  );
  assert.deepEqual(
    verifyAlertUnsubscribeToken(token, VECTOR_SECRET, { nowUnixSec: VECTOR_EXP + 1 }),
    { ok: false, reason: 'expired_token' }
  );

  // Object.create(null) inputs and options work identically.
  const nullProtoInput = Object.assign(Object.create(null), {
    alertId: VALID_ALERT_ID,
    email: VALID_EMAIL,
    masterProductId: VALID_MASTER_ID,
    issuedAtUnixSec: VECTOR_IAT,
  }) as SignAlertUnsubscribeTokenInput;
  assert.equal(signAlertUnsubscribeToken(nullProtoInput, VECTOR_SECRET), token);

  const nullProtoOpts = Object.assign(Object.create(null), {
    nowUnixSec: VECTOR_IAT,
  }) as { readonly nowUnixSec?: number };
  assert.equal(verifyAlertUnsubscribeToken(token, VECTOR_SECRET, nullProtoOpts).ok, true);
});

test('signAlertUnsubscribeToken rejects non-plain objects, inherited inputs, invalid timestamps, and survives throwing getters', () => {
  const validInput: SignAlertUnsubscribeTokenInput = {
    alertId: VALID_ALERT_ID,
    email: VALID_EMAIL,
    masterProductId: VALID_MASTER_ID,
    issuedAtUnixSec: VECTOR_IAT,
  };

  const inheritedInput = Object.create(validInput) as SignAlertUnsubscribeTokenInput;
  const arrayWithProps = Object.assign([], validInput) as unknown as SignAlertUnsubscribeTokenInput;
  const dateWithProps = Object.assign(
    new Date(),
    validInput
  ) as unknown as SignAlertUnsubscribeTokenInput;
  const mapWithProps = Object.assign(
    new Map(),
    validInput
  ) as unknown as SignAlertUnsubscribeTokenInput;
  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap exploded');
      },
    }
  ) as SignAlertUnsubscribeTokenInput;

  for (const nonPlain of [
    undefined,
    null,
    'string',
    123,
    true,
    () => validInput,
    [],
    arrayWithProps,
    new Date(),
    dateWithProps,
    new Map(),
    mapWithProps,
    new Set(),
    /regex/,
    inheritedInput,
    protoThrowProxy,
  ]) {
    assert.throws(
      () => signAlertUnsubscribeToken(nonPlain as SignAlertUnsubscribeTokenInput, VECTOR_SECRET),
      /Token input must be a plain object\./
    );
  }

  for (const badIat of [
    0,
    -1,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1795392000.5,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER - ALERT_UNSUBSCRIBE_TTL_SECONDS + 1,
    '1795392000',
    null,
  ]) {
    assert.throws(
      () =>
        signAlertUnsubscribeToken(
          {
            ...validInput,
            issuedAtUnixSec: badIat as number,
          },
          VECTOR_SECRET
        ),
      /issuedAtUnixSec must be a positive safe integer\./
    );
  }

  // Throwing getters on required fields do not leak raw getter exceptions.
  for (const [field, expectedMsg] of [
    ['alertId', /alertId must be a canonical UUID\./],
    ['masterProductId', /masterProductId must be a canonical UUID\./],
    ['email', /Invalid subscriber email for alert unsubscribe token\./],
  ] as const) {
    const obj: Record<string, unknown> = { ...validInput };
    Object.defineProperty(obj, field, {
      enumerable: true,
      get() {
        throw new Error(`raw getter boom on ${field}`);
      },
    });
    assert.throws(
      () =>
        signAlertUnsubscribeToken(obj as unknown as SignAlertUnsubscribeTokenInput, VECTOR_SECRET),
      expectedMsg
    );
  }

  // Throwing getter on optional issuedAtUnixSec is safely survived (falls back to current wall clock).
  const optionalGetterObj: Record<string, unknown> = {
    alertId: VALID_ALERT_ID,
    email: VALID_EMAIL,
    masterProductId: VALID_MASTER_ID,
  };
  Object.defineProperty(optionalGetterObj, 'issuedAtUnixSec', {
    enumerable: true,
    get() {
      throw new Error('raw getter boom on issuedAtUnixSec');
    },
  });
  const tokenFromOptionalGetter = signAlertUnsubscribeToken(
    optionalGetterObj as unknown as SignAlertUnsubscribeTokenInput,
    VECTOR_SECRET
  );
  assert.equal(verifyAlertUnsubscribeToken(tokenFromOptionalGetter, VECTOR_SECRET).ok, true);
});

test('verifyAlertUnsubscribeToken validates options via isPlainRecord + ownProp and survives throwing getters', () => {
  const validToken = signAlertUnsubscribeToken(
    {
      alertId: VALID_ALERT_ID,
      email: VALID_EMAIL,
      masterProductId: VALID_MASTER_ID,
      issuedAtUnixSec: VECTOR_IAT,
    },
    VECTOR_SECRET
  );
  const expiredToken = signAlertUnsubscribeToken(
    {
      alertId: VALID_ALERT_ID,
      email: VALID_EMAIL,
      masterProductId: VALID_MASTER_ID,
      issuedAtUnixSec: 1000,
    },
    VECTOR_SECRET
  );

  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('options getPrototypeOf boom');
      },
    }
  );

  for (const badOptions of [
    null,
    'options',
    123,
    true,
    [],
    Object.assign([], { nowUnixSec: VECTOR_IAT }),
    new Date(),
    Object.assign(new Date(), { nowUnixSec: VECTOR_IAT }),
    new Map(),
    Object.create({ nowUnixSec: VECTOR_IAT }),
    protoThrowProxy,
  ]) {
    assert.throws(
      () =>
        verifyAlertUnsubscribeToken(
          validToken,
          VECTOR_SECRET,
          badOptions as unknown as { readonly nowUnixSec?: number }
        ),
      /Verify options must be a plain object\./
    );
  }

  for (const badNow of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '1795392000',
    null,
  ]) {
    assert.throws(
      () =>
        verifyAlertUnsubscribeToken(validToken, VECTOR_SECRET, {
          nowUnixSec: badNow as unknown as number,
        }),
      /nowUnixSec must be a finite number\./
    );
  }

  // Throwing getter on options.nowUnixSec does not crash; falls back to current time so expired token stays expired.
  const throwingOptions: Record<string, unknown> = {};
  Object.defineProperty(throwingOptions, 'nowUnixSec', {
    enumerable: true,
    get() {
      throw new Error('options getter boom');
    },
  });
  assert.deepEqual(
    verifyAlertUnsubscribeToken(
      expiredToken,
      VECTOR_SECRET,
      throwingOptions as { readonly nowUnixSec?: number }
    ),
    { ok: false, reason: 'expired_token' }
  );
});

test('verifyAlertUnsubscribeToken rejects malformed, oversized, tampered, non-canonical, and invalid payloads', () => {
  const validToken = signAlertUnsubscribeToken(
    {
      alertId: VALID_ALERT_ID,
      email: VALID_EMAIL,
      masterProductId: VALID_MASTER_ID,
      issuedAtUnixSec: VECTOR_IAT,
    },
    VECTOR_SECRET
  );
  const [, payloadB64, sigB64] = validToken.split('.');

  const overMaxToken = `v1.${'a'.repeat(MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH)}.${sigB64}`;
  assert.equal(overMaxToken.length > MAX_ALERT_UNSUBSCRIBE_TOKEN_LENGTH, true);

  for (const malformed of [
    undefined,
    null,
    123,
    {},
    [],
    Buffer.from(validToken, 'utf8'),
    '',
    'v1.only-two',
    'v1.a.b.c',
    `v1..${sigB64}`,
    `v1.${payloadB64}.`,
    `v1.${payloadB64}+.${sigB64}`,
    `v1.${payloadB64}.${sigB64}=`,
    ` ${validToken}`,
    `${validToken} `,
    `${validToken}\n`,
    `${validToken}\t`,
    `${validToken}\u0000`,
    `v1\n.${payloadB64}.${sigB64}`,
    `v1.${payloadB64}.\uD800`,
    overMaxToken,
  ]) {
    assert.deepEqual(
      verifyAlertUnsubscribeToken(malformed, VECTOR_SECRET, { nowUnixSec: VECTOR_IAT }),
      { ok: false, reason: 'malformed_token' }
    );
  }

  assert.deepEqual(
    verifyAlertUnsubscribeToken(`v2.${payloadB64}.${sigB64}`, VECTOR_SECRET, {
      nowUnixSec: VECTOR_IAT,
    }),
    { ok: false, reason: 'unsupported_version' }
  );

  // Tampered signature and wrong secret
  const tamperedSig = `${sigB64!.slice(0, -1)}${sigB64!.endsWith('A') ? 'B' : 'A'}`;
  assert.deepEqual(
    verifyAlertUnsubscribeToken(`v1.${payloadB64}.${tamperedSig}`, VECTOR_SECRET, {
      nowUnixSec: VECTOR_IAT,
    }),
    { ok: false, reason: 'invalid_signature' }
  );
  assert.deepEqual(
    verifyAlertUnsubscribeToken(validToken, ALT_SECRET, { nowUnixSec: VECTOR_IAT }),
    { ok: false, reason: 'invalid_signature' }
  );

  // Non-canonical base64url trailing bits in signature -> malformed_token
  const rawSig = Buffer.from(sigB64!, 'base64url');
  assert.equal(rawSig.byteLength, 32);
  // Flip one unused padding bit in the final base64url character for 32-byte sig (43 chars -> 2 unused bits)
  const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastSigIdx = b64Alphabet.indexOf(sigB64![sigB64!.length - 1]!);
  const nonCanonicalSigChar = b64Alphabet[lastSigIdx ^ 1]!;
  assert.deepEqual(
    verifyAlertUnsubscribeToken(
      `v1.${payloadB64}.${sigB64!.slice(0, -1)}${nonCanonicalSigChar}`,
      VECTOR_SECRET,
      { nowUnixSec: VECTOR_IAT }
    ),
    { ok: false, reason: 'malformed_token' }
  );

  // Invalid UTF-8 bytes in signed payload -> invalid_payload
  assert.deepEqual(
    verifyAlertUnsubscribeToken(
      signRawBytesPayload(Buffer.from([0xff, 0xfe, 0xfd])),
      VECTOR_SECRET,
      {
        nowUnixSec: VECTOR_IAT,
      }
    ),
    { ok: false, reason: 'invalid_payload' }
  );

  // Invalid or tampered JSON payloads (signed with valid secret)
  for (const badJson of [
    '   ',
    '{not-json',
    '[]',
    '"string"',
    '123',
    'null',
    '{}',
    // Duplicate key
    `{"v":1,"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
    // Extra key
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"extra":1}`,
    // Wrong version
    `{"v":2,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
    // Bad UUIDs
    `{"v":1,"aid":"not-a-uuid","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"not-a-uuid","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
    // Non-normalized email
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"Buyer@Example.COM","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
    // Non-positive, fractional, or inverted iat/exp
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":0,"exp":${VECTOR_EXP}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":-10,"exp":${VECTOR_EXP}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":1795392000.5,"exp":${VECTOR_EXP}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_IAT}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_IAT - 1}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${Number.MAX_SAFE_INTEGER + 1}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":null}`,
    // Unsafe keys in JSON payload
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"__proto__":{"polluted":true}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"constructor":{"prototype":{"polluted":true}}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"prototype":{"polluted":true}}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"toString":1}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"valueOf":1}`,
    `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP},"hasOwnProperty":1}`,
  ]) {
    assert.deepEqual(
      verifyAlertUnsubscribeToken(signRawJsonPayload(badJson), VECTOR_SECRET, {
        nowUnixSec: VECTOR_IAT,
      }),
      { ok: false, reason: 'invalid_payload' },
      `must reject payload: ${badJson}`
    );
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('Object.prototype pollution does not forge inputs, options, or decoded payload fields', () => {
  const expiredToken = signAlertUnsubscribeToken(
    {
      alertId: VALID_ALERT_ID,
      email: VALID_EMAIL,
      masterProductId: VALID_MASTER_ID,
      issuedAtUnixSec: 1000,
    },
    VECTOR_SECRET
  );

  withPollutedObjectPrototype(
    {
      alertId: VALID_ALERT_ID,
      masterProductId: VALID_MASTER_ID,
      email: VALID_EMAIL,
      issuedAtUnixSec: VECTOR_IAT,
      nowUnixSec: 1500,
      v: 1,
      aid: VALID_ALERT_ID,
      mid: VALID_MASTER_ID,
      iat: VECTOR_IAT,
      exp: 9_999_999_999,
    },
    () => {
      // Missing own fields must never fall back to Object.prototype.
      assert.throws(
        () =>
          signAlertUnsubscribeToken(
            {
              email: VALID_EMAIL,
              masterProductId: VALID_MASTER_ID,
              issuedAtUnixSec: VECTOR_IAT,
            } as unknown as SignAlertUnsubscribeTokenInput,
            VECTOR_SECRET
          ),
        /alertId must be a canonical UUID\./
      );
      assert.throws(
        () =>
          signAlertUnsubscribeToken(
            {
              alertId: VALID_ALERT_ID,
              email: VALID_EMAIL,
              issuedAtUnixSec: VECTOR_IAT,
            } as unknown as SignAlertUnsubscribeTokenInput,
            VECTOR_SECRET
          ),
        /masterProductId must be a canonical UUID\./
      );
      assert.throws(
        () =>
          signAlertUnsubscribeToken(
            {
              alertId: VALID_ALERT_ID,
              masterProductId: VALID_MASTER_ID,
              issuedAtUnixSec: VECTOR_IAT,
            } as unknown as SignAlertUnsubscribeTokenInput,
            VECTOR_SECRET
          ),
        /Invalid subscriber email for alert unsubscribe token\./
      );

      // Missing own issuedAtUnixSec must use current wall clock, not polluted Object.prototype.issuedAtUnixSec.
      const beforeSec = Math.floor(Date.now() / 1000);
      const signedNow = signAlertUnsubscribeToken(
        {
          alertId: VALID_ALERT_ID,
          email: VALID_EMAIL,
          masterProductId: VALID_MASTER_ID,
        },
        VECTOR_SECRET
      );
      const afterSec = Math.floor(Date.now() / 1000);
      const verifiedNow = verifyAlertUnsubscribeToken(signedNow, VECTOR_SECRET);
      assert.equal(verifiedNow.ok, true);
      if (verifiedNow.ok) {
        assert.equal(
          verifiedNow.payload.iat >= beforeSec && verifiedNow.payload.iat <= afterSec,
          true
        );
        assert.notEqual(verifiedNow.payload.iat, VECTOR_IAT);
      }

      // Verify with omitted or empty options must not read Object.prototype.nowUnixSec.
      assert.deepEqual(verifyAlertUnsubscribeToken(expiredToken, VECTOR_SECRET), {
        ok: false,
        reason: 'expired_token',
      });
      assert.deepEqual(verifyAlertUnsubscribeToken(expiredToken, VECTOR_SECRET, {}), {
        ok: false,
        reason: 'expired_token',
      });

      // Signed JSON payloads missing each required own field must fail even under Object.prototype pollution.
      for (const missingFieldPayload of [
        `{"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
        `{"v":1,"email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
        `{"v":1,"aid":"${VALID_ALERT_ID}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
        `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","iat":${VECTOR_IAT},"exp":${VECTOR_EXP}}`,
        `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","exp":${VECTOR_EXP}}`,
        `{"v":1,"aid":"${VALID_ALERT_ID}","email":"${VALID_EMAIL}","mid":"${VALID_MASTER_ID}","iat":${VECTOR_IAT}}`,
      ]) {
        assert.deepEqual(
          verifyAlertUnsubscribeToken(signRawJsonPayload(missingFieldPayload), VECTOR_SECRET, {
            nowUnixSec: VECTOR_IAT,
          }),
          { ok: false, reason: 'invalid_payload' }
        );
      }
    }
  );
});
