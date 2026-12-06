import assert from 'node:assert/strict';
import {
  createLogger,
  redact,
  serializeError,
  type LogFields,
} from '../logger';
import { assertLinearTime } from './timing';

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = { log: console.log, error: console.error };
  console.log = (line: string) => lines.push(line);
  console.error = (line: string) => lines.push(line);
  try {
    fn();
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
  return lines;
}

function main() {
  console.warn('🧪 Structured logger suite (#240)');

  // One JSON object per line with level, scope and message.
  const [line] = capture(() =>
    createLogger('api.test').error('rpc failed', {
      code: '42501',
      masterId: 'm-1',
    })
  );
  const parsed = JSON.parse(line!);
  assert.equal(parsed.level, 'error');
  assert.equal(parsed.scope, 'api.test');
  assert.equal(parsed.msg, 'rpc failed');
  assert.equal(parsed.code, '42501');
  assert.equal(parsed.masterId, 'm-1');
  assert.ok(!Number.isNaN(Date.parse(parsed.ts)));

  // Secret-looking keys are redacted at any depth.
  const red = redact({
    authorization: 'Bearer abc',
    nested: { accessToken: 't', supabase_service_role_key: 'k', ok: 1 },
    headers: [{ cookie: 'sb=1' }],
  }) as Record<string, unknown>;
  assert.equal(red.authorization, '[redacted]');
  assert.deepEqual(red.nested, {
    accessToken: '[redacted]',
    supabase_service_role_key: '[redacted]',
    ok: 1,
  });
  assert.deepEqual(red.headers, [{ cookie: '[redacted]' }]);

  // Errors keep name/message/code; stacks stay out of production logs.
  const err = Object.assign(new Error('boom'), { code: 'XX000' });
  const env = process.env as Record<string, string | undefined>;
  const prevEnv = env.NODE_ENV;
  env.NODE_ENV = 'production';
  try {
    const s = serializeError(err);
    assert.equal(s.message, 'boom');
    assert.equal(s.code, 'XX000');
    assert.equal(s.stack, undefined);
    // debug is dropped in production
    assert.equal(capture(() => createLogger('x').debug('hidden')).length, 0);
  } finally {
    if (prevEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = prevEnv;
  }

  // Emails are personal data: masked under email keys and inside any string.
  const pii = redact({
    subscriber_email: 'a@rate.test',
    message:
      'duplicate key: Key (email)=(Victim.User@Example.com) already exists',
  }) as Record<string, unknown>;
  assert.equal(pii.subscriber_email, '[redacted]');
  assert.equal(
    pii.message,
    'duplicate key: Key (email)=([email]) already exists'
  );
  // PostgREST errors are plain objects
  assert.deepEqual(
    serializeError({ code: 'PGRST202', message: 'missing', apikey: 'x' }),
    {
      code: 'PGRST202',
      message: 'missing',
      apikey: '[redacted]',
    }
  );

  // Circular references, shared DAG sub-objects, BigInt, NaN, and boundary-straddling emails/tokens (#844).
  const sharedDag = { ok: true };
  const cyclic: Record<string, unknown> = {
    first: sharedDag,
    second: sharedDag,
    big: BigInt('9007199254740993'),
    nanVal: Number.NaN,
    bearerMsg: `Authorization: Bearer ${'s'.repeat(16)}`,
    boundaryEmail: `${'a'.repeat(1995)}victim@example.com`,
  };
  cyclic.self = cyclic;
  const redactedCyclic = redact(cyclic) as Record<string, unknown>;
  assert.equal(redactedCyclic.self, '[Circular]');
  assert.deepEqual(redactedCyclic.first, { ok: true });
  assert.deepEqual(redactedCyclic.second, { ok: true });
  assert.equal(redactedCyclic.big, '9007199254740993');
  assert.equal(redactedCyclic.nanVal, null);
  assert.equal(redactedCyclic.bearerMsg, 'Authorization: Bearer [redacted]');
  assert.equal(String(redactedCyclic.boundaryEmail).includes('victim'), false);

  // Caller fields cannot overwrite ts/level/scope/msg, scope is bounded, and stacks are scrubbed (#936).
  const [protectedLine] = capture(() =>
    createLogger(`  api.scope\u0000${'s'.repeat(200)}  `).warn('true message', {
      level: 'debug',
      scope: 'forged.scope',
      msg: 'forged message',
      ts: '1970-01-01T00:00:00.000Z',
      extra: 'ok',
    })
  );
  const parsedProtected = JSON.parse(protectedLine!);
  assert.equal(parsedProtected.level, 'warn');
  assert.equal(parsedProtected.msg, 'true message');
  assert.equal(parsedProtected.scope.length, 128);
  assert.notEqual(parsedProtected.scope, 'forged.scope');
  assert.notEqual(parsedProtected.ts, '1970-01-01T00:00:00.000Z');
  assert.equal(parsedProtected.extra, 'ok');

  const stackErr = new Error('fail');
  stackErr.stack =
    'Error: fail at Bearer secretToken123456 and user@example.com';
  const serializedNonProd = serializeError(stackErr);
  assert.equal(
    String(serializedNonProd.stack).includes('secretToken123456'),
    false
  );
  assert.equal(
    String(serializedNonProd.stack).includes('user@example.com'),
    false
  );

  // Adversarial 50k inputs must scale linearly (ReDoS hardening #2558, growth ratio #3117).
  const adversarialBuilders: ReadonlyArray<
    [string, (count: number) => string]
  > = [
    ['a repeated', (count) => 'a'.repeat(count)],
    ['a@ repeated', (count) => 'a@'.repeat(Math.floor(count / 2))],
    ['https host', (count) => `https://${'a'.repeat(count)}`],
    ['spaces', (count) => ' '.repeat(count)],
    ['Bearer repeated', (count) => 'Bearer '.repeat(Math.floor(count / 5))],
    ['jwt-like', (count) => `eyJ${'a'.repeat(count)}`],
  ];
  for (const [name, build] of adversarialBuilders) {
    assertLinearTime(
      `redact on adversarial input (${name})`,
      (count) => {
        const input = build(count);
        return () => assert.equal(typeof redact(input), 'string');
      },
      50_000
    );
  }

  // Error code and digest are redacted (PII scrubbed, BigInt safe, ordinary codes preserved).
  const errWithPiiCode = Object.assign(new Error('db failure'), {
    code: 'auth failed for victim@example.com via https://user:secret@host/path',
    digest: 'bearer mySecretToken12345',
  });
  const serializedPiiCode = serializeError(errWithPiiCode);
  assert.equal(
    serializedPiiCode.code,
    'auth failed for [email] via https://user:[redacted]@host/path'
  );
  assert.equal(serializedPiiCode.digest, 'Bearer [redacted]');

  const errWithBigIntCode = Object.assign(new Error('bigint code'), {
    code: BigInt('9007199254740999'),
    digest: 404,
  });
  const serializedBigIntCode = serializeError(errWithBigIntCode);
  assert.equal(serializedBigIntCode.code, '9007199254740999');
  assert.equal(serializedBigIntCode.digest, 404);
  assert.doesNotThrow(() => JSON.stringify(serializedBigIntCode));

  const errOrdinaryCode = Object.assign(new Error('not found'), {
    code: 'PGRST116',
    digest: 404,
  });
  const serializedOrdinary = serializeError(errOrdinaryCode);
  assert.equal(serializedOrdinary.code, 'PGRST116');
  assert.equal(serializedOrdinary.digest, 404);

  // URL instances preserve path/host while redacting embedded credentials instead of becoming {}.
  const urlWithCreds = new URL('https://user:secret@host.example.com/path?q=1');
  const redactedUrl = redact({ target: urlWithCreds }) as Record<
    string,
    unknown
  >;
  assert.equal(
    redactedUrl.target,
    'https://user:[redacted]@host.example.com/path?q=1'
  );
  assert.equal(
    redact(new URL('https://user:secret@host/path')),
    'https://user:[redacted]@host/path'
  );

  // Throwing toJSON() methods or getters cannot crash logger callers.
  const [toJsonMethodLine] = capture(() =>
    createLogger('api.safe').error('method boom', {
      payload: {
        toJSON() {
          throw new Error('toJSON method failed');
        },
      },
    })
  );
  const parsedMethodFallback = JSON.parse(toJsonMethodLine!);
  assert.equal(parsedMethodFallback.level, 'error');
  assert.equal(parsedMethodFallback.scope, 'api.safe');
  assert.equal(parsedMethodFallback.msg, 'method boom');
  assert.equal(parsedMethodFallback.serializationError, true);

  const getterPayload = {};
  Object.defineProperty(getterPayload, 'toJSON', {
    enumerable: true,
    get() {
      throw new Error('toJSON getter failed');
    },
  });
  const [toJsonGetterLine] = capture(() =>
    createLogger('api.safe').warn('getter boom', {
      payload: getterPayload,
    })
  );
  const parsedGetterFallback = JSON.parse(toJsonGetterLine!);
  assert.equal(parsedGetterFallback.level, 'warn');
  assert.equal(parsedGetterFallback.scope, 'api.safe');
  assert.equal(parsedGetterFallback.msg, 'getter boom');
  assert.equal(parsedGetterFallback.serializationError, true);

  // Own-property guard on Error code/digest ignores prototype-inherited properties (#2782).
  class ProtoCodeError extends Error {}
  Object.assign(ProtoCodeError.prototype, {
    code: 'PROTO_CODE',
    digest: 'PROTO_DIGEST',
  });
  const protoInheritedErr = new ProtoCodeError('inherited props ignored');
  const serializedProtoErr = serializeError(protoInheritedErr);
  assert.equal(serializedProtoErr.name, 'Error');
  assert.equal(serializedProtoErr.message, 'inherited props ignored');
  assert.equal('code' in serializedProtoErr, false);
  assert.equal('digest' in serializedProtoErr, false);

  const ownOverrideErr = new ProtoCodeError('own props kept');
  Object.assign(ownOverrideErr, {
    code: 'user@example.com',
    digest: 'Bearer ownSecretToken1234',
  });
  const serializedOwnErr = serializeError(ownOverrideErr);
  assert.equal(serializedOwnErr.code, '[email]');
  assert.equal(serializedOwnErr.digest, 'Bearer [redacted]');

  // Array errors are wrapped as { items: [...] } with redacted and bounded elements (#2782).
  const serializedArrayErr = serializeError([
    { password: 'secret', email: 'victim@example.com', ok: 1 },
    'contact victim@example.com',
  ]);
  assert.equal(Array.isArray(serializedArrayErr), false);
  assert.deepEqual(serializedArrayErr, {
    items: [
      { password: '[redacted]', email: '[redacted]', ok: 1 },
      'contact [email]',
    ],
  });
  const largeArrayErr = Array.from({ length: 60 }, (_, idx) => idx);
  const serializedLargeArray = serializeError(largeArrayErr);
  assert.ok(Array.isArray(serializedLargeArray.items));
  assert.equal((serializedLargeArray.items as unknown[]).length, 50);

  // Null-prototype and prototype-inheriting objects work safely and ignore inherited keys (#2782).
  const nullProtoErr = Object.assign(Object.create(null) as LogFields, {
    code: 'ERR_NULL_PROTO',
    message: 'fail for victim@example.com',
    api_key: 'secret-key',
  });
  assert.deepEqual(serializeError(nullProtoErr), {
    code: 'ERR_NULL_PROTO',
    message: 'fail for [email]',
    api_key: '[redacted]',
  });

  const nullProtoFields = Object.assign(Object.create(null) as LogFields, {
    requestId: 'req-1',
    token: 'secret-token',
  });
  const [nullProtoLine] = capture(() =>
    createLogger('api.proto').info('null proto fields', nullProtoFields)
  );
  const parsedNullProto = JSON.parse(nullProtoLine!);
  assert.equal(parsedNullProto.requestId, 'req-1');
  assert.equal(parsedNullProto.token, '[redacted]');
  assert.equal(parsedNullProto.msg, 'null proto fields');

  const protoFields = Object.assign(
    Object.create({ leaked: 'proto' }) as LogFields,
    {
      safeKey: 'ok',
      password: 'hidden',
    }
  );
  assert.deepEqual(serializeError(protoFields), {
    safeKey: 'ok',
    password: '[redacted]',
  });
  assert.equal('leaked' in serializeError(protoFields), false);

  const [protoFieldLine] = capture(() =>
    createLogger('api.proto').info('proto fields', protoFields)
  );
  const parsedProtoField = JSON.parse(protoFieldLine!);
  assert.equal(parsedProtoField.safeKey, 'ok');
  assert.equal(parsedProtoField.password, '[redacted]');
  assert.equal('leaked' in parsedProtoField, false);

  console.warn('✅ Structured logger suite passed');
}

main();
