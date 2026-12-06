import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  ALERT_UNSUBSCRIBE_SIGNING_PREFIX,
  ALERT_UNSUBSCRIBE_TOKEN_VERSION,
  normalizeAlertUnsubscribeSecret,
  signAlertUnsubscribeToken,
  verifyAlertUnsubscribeToken,
  type SignAlertUnsubscribeTokenInput,
} from '../alert-unsubscribe-token';
import {
  isPrivateOrLocalIpLiteral,
  isSafeUnsubscribeWebhookUrl,
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
} from '../alert-unsubscribe-webhook';

const TEST_SECRET = ['01234567', '89abcdef'].join('').repeat(2);
const TEST_WEBHOOK_URL = 'https://hooks.example.com/rate/unsubscribe';
const BASE_INPUT: SignAlertUnsubscribeTokenInput = {
  aid: '11111111-2222-4333-8444-555555555555',
  email: 'buyer@example.com',
  mid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  iat: 1795392000,
  exp: 1803168000,
};

function signRawJson(rawJson: string, secret = TEST_SECRET): string {
  const payloadB64 = Buffer.from(rawJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + payloadB64, 'utf8')
    .digest('base64url');
  return `${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${payloadB64}.${sigB64}`;
}

function nullProtoDesc(props: PropertyDescriptor): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  if (Object.hasOwn(props, 'value')) desc.value = props.value;
  if (Object.hasOwn(props, 'writable')) desc.writable = props.writable;
  if (Object.hasOwn(props, 'get')) desc.get = props.get;
  if (Object.hasOwn(props, 'set')) desc.set = props.set;
  if (Object.hasOwn(props, 'enumerable')) desc.enumerable = props.enumerable;
  if (Object.hasOwn(props, 'configurable')) {
    desc.configurable = props.configurable;
  }
  return desc;
}

const throwObjGet = () => {
  throw new Error('Object.prototype.get invoked');
};
const throwObjSet = () => {
  throw new Error('Object.prototype.set invoked');
};
const arr0Getter = () => ({ address: '8.8.8.8', family: 4 });
const arr0Setter = () => {
  throw new Error('Array.prototype[0] setter invoked');
};
const arr1Getter = () => ({ address: '1.1.1.1', family: 4 });
const arr1Setter = () => {
  throw new Error('Array.prototype[1] setter invoked');
};

async function withPollutedAccessors(fn: () => Promise<void>): Promise<void> {
  const prevObjGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
  const prevObjSet = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
  const prevArr0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);
  const prevArr1 = Object.getOwnPropertyDescriptor(Array.prototype, 1);

  Object.defineProperty(
    Object.prototype,
    'get',
    nullProtoDesc({
      value: throwObjGet,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  );
  Object.defineProperty(
    Object.prototype,
    'set',
    nullProtoDesc({
      value: throwObjSet,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  );
  Object.defineProperty(
    Array.prototype,
    0,
    nullProtoDesc({
      get: arr0Getter,
      set: arr0Setter,
      configurable: true,
      enumerable: false,
    })
  );
  Object.defineProperty(
    Array.prototype,
    1,
    nullProtoDesc({
      get: arr1Getter,
      set: arr1Setter,
      configurable: true,
      enumerable: false,
    })
  );

  try {
    await fn();
  } finally {
    if (prevObjGet) {
      Object.defineProperty(Object.prototype, 'get', nullProtoDesc(prevObjGet));
    } else {
      delete (Object.prototype as Record<string, unknown>).get;
    }
    if (prevObjSet) {
      Object.defineProperty(Object.prototype, 'set', nullProtoDesc(prevObjSet));
    } else {
      delete (Object.prototype as Record<string, unknown>).set;
    }
    if (prevArr0) {
      Object.defineProperty(Array.prototype, 0, nullProtoDesc(prevArr0));
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
    if (prevArr1) {
      Object.defineProperty(Array.prototype, 1, nullProtoDesc(prevArr1));
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[1];
    }
  }
}

async function runTests(): Promise<void> {
  const validToken = signAlertUnsubscribeToken(BASE_INPUT, TEST_SECRET);

  // 1. Non-plain records and revoked Proxies in alert-unsubscribe-token
  class CustomInput {
    aid = BASE_INPUT.aid;
    email = BASE_INPUT.email;
    mid = BASE_INPUT.mid;
    iat = BASE_INPUT.iat;
    exp = BASE_INPUT.exp;
  }
  class CustomVerifyOptions {
    nowSec = BASE_INPUT.iat;
  }

  const revokedObj = Proxy.revocable<Record<string, unknown>>(
    { ...BASE_INPUT },
    {}
  );
  revokedObj.revoke();
  const revokedArr = Proxy.revocable<unknown[]>([], {});
  revokedArr.revoke();

  for (const badInput of [
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomInput(),
    revokedObj.proxy,
    revokedArr.proxy,
  ]) {
    assert.throws(
      () =>
        signAlertUnsubscribeToken(
          badInput as unknown as SignAlertUnsubscribeTokenInput,
          TEST_SECRET
        ),
      /Invalid alert unsubscribe token input/
    );
  }

  for (const badOpts of [
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomVerifyOptions(),
    revokedObj.proxy,
    revokedArr.proxy,
  ]) {
    const res = verifyAlertUnsubscribeToken(
      validToken,
      TEST_SECRET,
      badOpts as unknown as { nowSec?: number }
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'INVALID_PAYLOAD');
  }

  // 2. Throwing getters fail closed in token signing and verification
  for (const key of ['aid', 'mid', 'email', 'iat', 'exp'] as const) {
    const hostileInput: Record<string, unknown> = { ...BASE_INPUT };
    Object.defineProperty(hostileInput, key, {
      get() {
        throw new Error(`getter boom on ${key}`);
      },
      enumerable: true,
      configurable: true,
    });
    assert.throws(
      () =>
        signAlertUnsubscribeToken(
          hostileInput as unknown as SignAlertUnsubscribeTokenInput,
          TEST_SECRET
        ),
      /Invalid alert unsubscribe token input/
    );
  }

  const hostileVerifyOpts = {};
  Object.defineProperty(hostileVerifyOpts, 'nowSec', {
    get() {
      throw new Error('nowSec getter boom');
    },
    enumerable: true,
    configurable: true,
  });
  const hostileVerifyRes = verifyAlertUnsubscribeToken(
    validToken,
    TEST_SECRET,
    hostileVerifyOpts as { nowSec?: number }
  );
  assert.equal(hostileVerifyRes.ok, false);
  if (!hostileVerifyRes.ok) {
    assert.equal(hostileVerifyRes.code, 'INVALID_PAYLOAD');
  }

  // 3. Non-finite timestamps, overflow TTL, and -0 normalization
  for (const badNum of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    0,
  ]) {
    assert.throws(() =>
      signAlertUnsubscribeToken({ ...BASE_INPUT, iat: badNum }, TEST_SECRET)
    );
    assert.throws(() =>
      signAlertUnsubscribeToken({ ...BASE_INPUT, exp: badNum }, TEST_SECRET)
    );
  }
  assert.throws(() =>
    signAlertUnsubscribeToken(
      {
        aid: BASE_INPUT.aid,
        email: BASE_INPUT.email,
        mid: BASE_INPUT.mid,
        iat: Number.MAX_SAFE_INTEGER,
      },
      TEST_SECRET
    )
  );

  for (const badNow of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const res = verifyAlertUnsubscribeToken(validToken, TEST_SECRET, {
      nowSec: badNow,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'INVALID_PAYLOAD');
  }

  const negZeroVerifyRes = verifyAlertUnsubscribeToken(
    validToken,
    TEST_SECRET,
    { nowSec: -0 }
  );
  assert.equal(negZeroVerifyRes.ok, true);

  // 4. Lone UTF-16 surrogates (stateless regex repeated calls)
  const loneHigh = `${TEST_SECRET}\ud800`;
  const loneLow = `${TEST_SECRET}\udc00`;
  const reversedPair = `${TEST_SECRET}\udc00\ud800`;
  for (let round = 0; round < 3; round += 1) {
    assert.equal(normalizeAlertUnsubscribeSecret(loneHigh), null);
    assert.equal(normalizeAlertUnsubscribeSecret(loneLow), null);
    assert.equal(normalizeAlertUnsubscribeSecret(reversedPair), null);
    assert.equal(
      normalizeAlertUnsubscribeSecret('😀'.repeat(8)),
      '😀'.repeat(8)
    );

    const badTokenRes = verifyAlertUnsubscribeToken(
      `${validToken}\ud800`,
      TEST_SECRET,
      { nowSec: BASE_INPUT.iat }
    );
    assert.equal(badTokenRes.ok, false);
    if (!badTokenRes.ok) assert.equal(badTokenRes.code, 'MALFORMED_TOKEN');

    assert.equal(
      isSafeUnsubscribeWebhookUrl(`${TEST_WEBHOOK_URL}?q=\ud800`),
      false
    );
    assert.equal(
      isSafeUnsubscribeWebhookUrl(`${TEST_WEBHOOK_URL}?q=\udc00`),
      false
    );
    assert.equal(isSafeUnsubscribeWebhookUrl(TEST_WEBHOOK_URL), true);
    assert.equal(isPrivateOrLocalIpLiteral('8.8.8.8\ud800'), true);
    assert.equal(isPrivateOrLocalIpLiteral('8.8.8.8'), false);
  }

  const loneSurrogateJsonToken = signRawJson(
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer\\ud800@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000}'
  );
  const loneSurrogatePayloadRes = verifyAlertUnsubscribeToken(
    loneSurrogateJsonToken,
    TEST_SECRET,
    { nowSec: BASE_INPUT.iat }
  );
  assert.equal(loneSurrogatePayloadRes.ok, false);
  if (!loneSurrogatePayloadRes.ok) {
    assert.equal(loneSurrogatePayloadRes.code, 'INVALID_PAYLOAD');
  }

  // 5. Revoked Proxies, throwing getters, sparse/huge arrays in webhook guard
  const revokedOpts = Proxy.revocable<Record<string, unknown>>({}, {});
  revokedOpts.revoke();
  const revokedOptsRes = await validatePublicWebhookUrl(
    TEST_WEBHOOK_URL,
    revokedOpts.proxy as never
  );
  assert.equal(revokedOptsRes.ok, false);
  if (!revokedOptsRes.ok) assert.equal(revokedOptsRes.reason, 'dns_error');

  const revokedRecords = Proxy.revocable<Array<{ address: string }>>(
    [{ address: '93.184.216.34' }],
    {}
  );
  revokedRecords.revoke();
  const revokedRecordsRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    lookup: async () => revokedRecords.proxy,
  });
  assert.equal(revokedRecordsRes.ok, false);
  if (!revokedRecordsRes.ok) {
    assert.equal(revokedRecordsRes.reason, 'dns_error');
  }

  const revokedRecordItem = Proxy.revocable<{ address: string }>(
    { address: '93.184.216.34' },
    {}
  );
  revokedRecordItem.revoke();
  const revokedItemRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    lookup: async () => [revokedRecordItem.proxy],
  });
  assert.equal(revokedItemRes.ok, false);
  if (!revokedItemRes.ok) assert.equal(revokedItemRes.reason, 'dns_error');

  // Throwing getters on options.lookup and options.timeoutMs
  for (const optKey of ['lookup', 'timeoutMs'] as const) {
    const hostileOpts: Record<string, unknown> = {};
    Object.defineProperty(hostileOpts, optKey, {
      get() {
        throw new Error(`options.${optKey} boom`);
      },
      enumerable: true,
      configurable: true,
    });
    const res = await validatePublicWebhookUrl(
      TEST_WEBHOOK_URL,
      hostileOpts as never
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'dns_error');
  }

  // Throwing getter on DNS record address / family and array element
  for (const field of ['address', 'family'] as const) {
    const hostileRecord: Record<string, unknown> = {
      address: '93.184.216.34',
      family: 4,
    };
    Object.defineProperty(hostileRecord, field, {
      get() {
        throw new Error(`record.${field} boom`);
      },
      enumerable: true,
      configurable: true,
    });
    const res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: async () => [hostileRecord as { address: string }],
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'dns_error');
  }

  const throwingElementArr: Array<{ address: string }> = [
    { address: '93.184.216.34' },
  ];
  Object.defineProperty(throwingElementArr, 0, {
    get() {
      throw new Error('records[0] boom');
    },
    enumerable: true,
    configurable: true,
  });
  const throwingElemRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    lookup: async () => throwingElementArr,
  });
  assert.equal(throwingElemRes.ok, false);
  if (!throwingElemRes.ok) assert.equal(throwingElemRes.reason, 'dns_error');

  // Sparse huge arrays and oversized dense arrays rejected in O(1)
  const hugeSparse = new Array<{ address: string }>(1_000_000);
  const hugeSparseAtEnd: Array<{ address: string }> = [];
  hugeSparseAtEnd[1_000_000] = { address: '93.184.216.34' };
  const oversizedDense = Array.from({ length: 200 }, () => ({
    address: '93.184.216.34',
    family: 4,
  }));
  const throwingKeysProxy = new Proxy([{ address: '93.184.216.34' }], {
    ownKeys() {
      throw new Error('ownKeys boom');
    },
  });

  for (const badArr of [
    hugeSparse,
    hugeSparseAtEnd,
    oversizedDense,
    throwingKeysProxy,
  ]) {
    const res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: async () => badArr,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'dns_error');
  }

  // Non-finite and -0 timeoutMs safely fall back to default timeout
  const publicLookup: WebhookDnsLookupAllFn = async () => [
    { address: '93.184.216.34', family: 4 },
  ];
  for (const badTimeout of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
  ]) {
    const res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: publicLookup,
      timeoutMs: badTimeout,
    });
    assert.equal(res.ok, true);
  }

  // 6. Object.prototype.get/set and Array.prototype[0]/[1] setter immunity
  const dualStackLookup: WebhookDnsLookupAllFn = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2001:4860:4860::8888', family: 6 },
  ];
  const sparseLookup: WebhookDnsLookupAllFn = async () =>
    new Array<{ address: string }>(1);

  await withPollutedAccessors(async () => {
    const signed = signAlertUnsubscribeToken(BASE_INPUT, TEST_SECRET);
    assert.equal(signed, validToken);

    const verified = verifyAlertUnsubscribeToken(signed, TEST_SECRET, {
      nowSec: BASE_INPUT.iat,
    });
    assert.equal(verified.ok, true);

    assert.equal(isPrivateOrLocalIpLiteral('93.184.216.34'), false);
    assert.equal(isPrivateOrLocalIpLiteral('2001:4860:4860::8888'), false);
    assert.equal(isPrivateOrLocalIpLiteral('::ffff:8.8.8.8'), false);
    assert.equal(isPrivateOrLocalIpLiteral('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrLocalIpLiteral('127.0.0.1'), true);
    assert.equal(isSafeUnsubscribeWebhookUrl(TEST_WEBHOOK_URL), true);

    const validated = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: dualStackLookup,
    });
    assert.equal(validated.ok, true);

    // Sparse array must still fail closed even with Array.prototype[0] getter
    const sparseRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: sparseLookup,
    });
    assert.equal(sparseRes.ok, false);
    if (!sparseRes.ok) assert.equal(sparseRes.reason, 'dns_error');
  });

  console.warn('All alert-unsubscribe guards tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
