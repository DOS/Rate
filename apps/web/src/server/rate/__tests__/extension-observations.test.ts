import assert from 'node:assert/strict';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '../api-handler';
import {
  callObservationRpc,
  hasNetworkHashSalt,
  ingestKey,
  isExtensionObservationsEnabled,
  isJsonRequest,
  isWebPageOrigin,
  networkHashFor,
  networkPrefixOf,
  notEnabledResponse,
  notJsonResponse,
  observationHeaders,
  observationOptions,
  observationResponse,
  parseSubmitterId,
  rpcFailureResponse,
  unavailableResponse,
  webPageRefusedResponse,
  type LooseRpcClient,
  type ObservationRpcError,
} from '../extension-observations';
import { withQuietConsole } from '../../../lib/__tests__/quiet-console';

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function makeDescriptor(value: unknown): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.configurable = true;
  desc.writable = true;
  return desc;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, makeDescriptor(value));
    }
    for (const [indexKey, value] of Object.entries(arrayProps)) {
      savedArrayDescs.set(
        indexKey,
        Object.getOwnPropertyDescriptor(Array.prototype, indexKey)
      );
      Object.defineProperty(Array.prototype, indexKey, makeDescriptor(value));
    }
    await withQuietConsole(fn);
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    for (const [indexKey, desc] of savedArrayDescs.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, indexKey, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[
          indexKey
        ];
      }
    }
  }
}

async function withEnv(
  updates: Record<string, string | undefined>,
  fn: () => Promise<void> | void
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    saved.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function testObservationHeaders(): Promise<void> {
  const baseExpected = {
    'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Rate-Extension-Version',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  };

  // No request / null / undefined / malformed non-plain requests never throw.
  for (const badReq of [
    undefined,
    null,
    'not-a-request',
    123,
    [],
    new Date(),
    Object.create({
      headers: new Headers({ origin: 'chrome-extension://abc' }),
    }),
  ]) {
    assert.deepEqual(
      observationHeaders(badReq as unknown as Request | null),
      baseExpected
    );
  }

  // Allowed extension schemes reflect Access-Control-Allow-Origin.
  for (const extOrigin of [
    'chrome-extension://abcdefghijklmnop',
    'moz-extension://1234abcd-ef56',
    'extension://safari-ext-id-1',
  ]) {
    const req = new Request(
      'http://localhost/api/v1/rate/extension/submitter',
      {
        headers: { origin: extOrigin },
      }
    );
    assert.deepEqual(observationHeaders(req), {
      ...baseExpected,
      'Access-Control-Allow-Origin': extOrigin,
    });
  }

  // Web page origin and malformed extension origins get no CORS allow-origin.
  for (const rejectedOrigin of [
    'https://rate.vn',
    'http://localhost:3000',
    'chrome-extension://bad_underscore',
    'chrome-extension://abc/extra',
    'chrome-extension://' + 'a'.repeat(65),
  ]) {
    const req = new Request(
      'http://localhost/api/v1/rate/extension/submitter',
      {
        headers: { origin: rejectedOrigin },
      }
    );
    const headers = observationHeaders(req);
    assert.equal(headers['Access-Control-Allow-Origin'], undefined);
    assert.deepEqual(headers, baseExpected);
  }

  // Plain stub and null-prototype stub parity for request.headers.
  const stubWithHeadersInstance = {
    headers: new Headers({ origin: 'chrome-extension://stubheaders1' }),
  } as unknown as Request;
  const stubWithGetter = makeNullProto({
    headers: makeNullProto({
      get: (name: string) =>
        name.toLowerCase() === 'origin'
          ? 'chrome-extension://stubheaders1'
          : null,
    }),
  }) as unknown as Request;
  const stubWithMap = makeNullProto({
    headers: makeNullProto({
      Origin: 'chrome-extension://stubheaders1',
    }),
  }) as unknown as Request;

  assert.deepEqual(
    observationHeaders(stubWithHeadersInstance),
    observationHeaders(stubWithGetter)
  );
  assert.deepEqual(
    observationHeaders(stubWithMap),
    observationHeaders(stubWithGetter)
  );

  // Extra headers: plain object vs Object.create(null) parity.
  const extReq = new Request('http://localhost/api', {
    headers: { origin: 'chrome-extension://abcdef12' },
  });
  const plainExtra = {
    'X-Rate-Trace': 'trace-1',
    'Retry-After': '60',
  };
  const nullProtoExtra = makeNullProto({
    'X-Rate-Trace': 'trace-1',
    'Retry-After': '60',
  });
  assert.deepEqual(
    observationHeaders(extReq, plainExtra),
    observationHeaders(extReq, nullProtoExtra)
  );
  assert.equal(observationHeaders(extReq, nullProtoExtra)['Retry-After'], '60');

  // Extra headers reject prototype keys, non-strings, CRLF, invalid header names, and non-plain bags.
  const maliciousExtra = Object.create(null) as Record<string, unknown>;
  maliciousExtra['__proto__'] = 'polluted';
  maliciousExtra['constructor'] = 'polluted';
  maliciousExtra['prototype'] = 'polluted';
  maliciousExtra['Constructor'] = 'polluted';
  maliciousExtra['X-Valid'] = 'ok';
  maliciousExtra['X-Num'] = 42;
  maliciousExtra['X-Null'] = null;
  maliciousExtra['X-Crlf'] = 'abc\r\nX-Injected: evil';
  maliciousExtra['X-Nul'] = 'abc\u0000def';
  maliciousExtra['Bad Header Name'] = 'nope';
  maliciousExtra['Bad:Colon'] = 'nope';

  const sanitizedHeaders = observationHeaders(null, maliciousExtra);
  assert.deepEqual(sanitizedHeaders, {
    ...baseExpected,
    'X-Valid': 'ok',
  });
  assert.equal(
    Object.prototype.hasOwnProperty.call(sanitizedHeaders, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(sanitizedHeaders, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(sanitizedHeaders, 'prototype'),
    false
  );

  for (const badExtra of [
    [],
    'not-a-record',
    123,
    new Headers({ 'X-From-Headers': 'ignored' }),
    Object.create({ 'X-Inherited': 'ignored' }),
  ]) {
    assert.deepEqual(
      observationHeaders(null, badExtra as unknown as Record<string, unknown>),
      baseExpected
    );
  }

  // Polluted Object.prototype does not leak into headers or request/extra reads.
  await withPollutedPrototypes(
    {
      origin: 'chrome-extension://pollutedorigin',
      headers: new Headers({ origin: 'chrome-extension://pollutedorigin' }),
      get: () => 'chrome-extension://pollutedorigin',
      'X-Polluted': 'evil',
      extra: { 'X-Extra-Polluted': 'evil' },
    },
    {},
    () => {
      assert.deepEqual(
        observationHeaders({} as unknown as Request, {}),
        baseExpected
      );
      assert.deepEqual(
        observationHeaders(
          { headers: {} } as unknown as Request,
          makeNullProto({})
        ),
        baseExpected
      );
    }
  );
}

async function testOriginAndJsonChecks(): Promise<void> {
  assert.equal(
    isWebPageOrigin(
      new Request('http://localhost/api', {
        headers: { origin: 'https://evil.example' },
      })
    ),
    true
  );
  assert.equal(
    isWebPageOrigin(
      new Request('http://localhost/api', {
        headers: { origin: 'http://localhost:3000' },
      })
    ),
    true
  );
  assert.equal(
    isWebPageOrigin(
      new Request('http://localhost/api', {
        headers: { origin: 'chrome-extension://abcdef' },
      })
    ),
    false
  );
  assert.equal(
    isWebPageOrigin(
      makeNullProto({
        headers: makeNullProto({ Origin: 'https://site.example' }),
      }) as unknown as Request
    ),
    true
  );
  for (const badReq of [null, undefined, [], 'str', new Date()]) {
    assert.equal(isWebPageOrigin(badReq as unknown as Request), false);
    assert.equal(isJsonRequest(badReq as unknown as Request), false);
  }

  assert.equal(
    isJsonRequest(
      new Request('http://localhost/api', {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    ),
    true
  );
  assert.equal(
    isJsonRequest(
      new Request('http://localhost/api', {
        headers: { 'Content-Type': 'text/plain' },
      })
    ),
    false
  );
  assert.equal(
    isJsonRequest(
      makeNullProto({
        headers: makeNullProto({ 'content-type': 'Application/JSON' }),
      }) as unknown as Request
    ),
    true
  );

  await withPollutedPrototypes(
    {
      origin: 'https://polluted.example',
      'content-type': 'application/json',
      headers: {
        origin: 'https://polluted.example',
        'content-type': 'application/json',
      },
    },
    {},
    () => {
      assert.equal(isWebPageOrigin({} as unknown as Request), false);
      assert.equal(
        isWebPageOrigin({ headers: {} } as unknown as Request),
        false
      );
      assert.equal(isJsonRequest({} as unknown as Request), false);
      assert.equal(isJsonRequest({ headers: {} } as unknown as Request), false);
    }
  );
}

async function testEnvAndNetworkHelpers(): Promise<void> {
  const pollutedSalt = ['polluted', 'salt'].join('-').padEnd(24, 'x');
  const pollutedIngestKey = ['polluted', 'ingest'].join('-').padEnd(40, 'x');
  const validSalt = ['valid', 'salt'].join('-').padEnd(24, 'y');
  const validIngestKey = ['valid', 'ingest'].join('-').padEnd(40, 'y');

  await withEnv(
    {
      RATE_EXTENSION_OBSERVATIONS: undefined,
      RATE_NETWORK_HASH_SALT: undefined,
      RATE_EXTENSION_INGEST_KEY: undefined,
    },
    async () => {
      assert.equal(isExtensionObservationsEnabled(), false);
      assert.equal(hasNetworkHashSalt(), false);
      assert.equal(ingestKey(), null);
      assert.equal(networkHashFor('203.0.113.5'), null);

      await withPollutedPrototypes(
        {
          RATE_EXTENSION_OBSERVATIONS: '1',
          RATE_NETWORK_HASH_SALT: pollutedSalt,
          RATE_EXTENSION_INGEST_KEY: pollutedIngestKey,
        },
        {},
        () => {
          assert.equal(isExtensionObservationsEnabled(), false);
          assert.equal(hasNetworkHashSalt(), false);
          assert.equal(ingestKey(), null);
          assert.equal(networkHashFor('203.0.113.5'), null);
        }
      );
    }
  );

  await withEnv(
    {
      RATE_EXTENSION_OBSERVATIONS: '1',
      RATE_NETWORK_HASH_SALT: validSalt,
      RATE_EXTENSION_INGEST_KEY: validIngestKey,
    },
    () => {
      assert.equal(isExtensionObservationsEnabled(), true);
      assert.equal(hasNetworkHashSalt(), true);
      assert.equal(ingestKey(), validIngestKey);
      assert.match(String(networkHashFor('203.0.113.5')), /^[0-9a-f]{64}$/);
    }
  );

  // Explicit non-string salt/key inputs fail safely.
  for (const bad of [
    null,
    'short',
    123,
    ['a'.repeat(40)],
    { length: 40 },
    makeNullProto({ length: 40 }),
  ]) {
    assert.equal(hasNetworkHashSalt(bad), false);
    assert.equal(ingestKey(bad), null);
    assert.equal(networkHashFor('203.0.113.5', bad), null);
  }

  // parseSubmitterId
  const uuid = 'CCCCCCCC-1111-4222-8333-444444444444';
  assert.equal(parseSubmitterId(uuid), uuid.toLowerCase());
  for (const badId of [
    null,
    undefined,
    123,
    `${uuid}\n`,
    ` ${uuid}`,
    'not-a-uuid',
    [uuid],
    { toString: () => uuid },
    makeNullProto({}),
  ]) {
    assert.equal(parseSubmitterId(badId), null);
  }

  // networkPrefixOf
  assert.equal(networkPrefixOf('203.0.113.77'), '203.0.113.0/24');
  assert.equal(networkPrefixOf('::ffff:203.0.113.9'), '203.0.113.0/24');
  assert.equal(networkPrefixOf('2001:0db8:0000::1'), '2001:db8:0::/48');
  assert.equal(networkPrefixOf('::1'), '0:0:0::/48');
  assert.equal(networkPrefixOf('::'), '0:0:0::/48');
  for (const badIp of [
    null,
    undefined,
    123,
    ['203.0.113.1'],
    { toString: () => '203.0.113.1' },
    makeNullProto({}),
    Symbol('ip'),
    '256.0.0.1',
    '1.2.3',
    'a::b::c',
    '1'.repeat(46),
  ]) {
    assert.equal(networkPrefixOf(badIp), null);
  }

  // networkHashFor falls back to shared unknown bucket for unparseable/non-string IPs.
  const salt = 'valid-salt-0123456789';
  assert.equal(networkHashFor(null, salt), networkHashFor('invalid-ip', salt));
  assert.equal(
    networkHashFor('203.0.113.1', salt),
    networkHashFor('203.0.113.250', salt)
  );
  assert.notEqual(
    networkHashFor('203.0.113.1', salt),
    networkHashFor('203.0.114.1', salt)
  );
}

async function testCallObservationRpc(): Promise<void> {
  // Plain object vs Object.create(null) parity for client, params, and response.
  const capturedArgs: Array<unknown> = [];
  const plainClient: LooseRpcClient = {
    async rpc(_fn, args) {
      capturedArgs.push(args);
      return {
        data: {
          status: 'quarantined',
          nested: { items: ['a', 'b'] },
        },
        error: null,
      };
    },
  };
  const nullProtoClient = makeNullProto({
    async rpc(_fn: string, args?: Record<string, unknown>) {
      capturedArgs.push(args);
      return makeNullProto({
        data: makeNullProto({
          status: 'quarantined',
          nested: makeNullProto({ items: ['a', 'b'] }),
        }),
        error: null,
      });
    },
  }) as unknown as LooseRpcClient;

  const plainParams = {
    p_submitter_id: 'cccccccc-1111-4222-8333-444444444444',
  };
  const nullProtoParams = makeNullProto({
    p_submitter_id: 'cccccccc-1111-4222-8333-444444444444',
  });

  const plainResult = await callObservationRpc(
    'submit_extension_observation',
    plainParams,
    plainClient
  );
  const nullProtoResult = await callObservationRpc(
    'submit_extension_observation',
    nullProtoParams,
    nullProtoClient
  );
  assert.deepEqual(plainResult, nullProtoResult);
  assert.deepEqual(capturedArgs[0], capturedArgs[1]);
  assert.deepEqual(plainResult, {
    data: { status: 'quarantined', nested: { items: ['a', 'b'] } },
    error: null,
  });

  // Class-based client whose rpc lives on its class prototype (like PostgrestClient).
  class ClassRpcClient implements LooseRpcClient {
    async rpc() {
      return { data: 0, error: null };
    }
  }
  const falsyZeroResult = await callObservationRpc(
    'delete_extension_submitter',
    { p_submitter_id: 'cccccccc-1111-4222-8333-444444444444' },
    new ClassRpcClient()
  );
  assert.deepEqual(falsyZeroResult, { data: 0, error: null });

  // Prototype keys are stripped from params and response data, and sparse arrays use dense checks.
  const sparseParamsArr = new Array<string>(2);
  sparseParamsArr[1] = 'kept-param';
  const sparseResponseArr = new Array<string>(2);
  sparseResponseArr[1] = 'kept-resp';

  const dirtyParams = Object.create(null) as Record<string, unknown>;
  dirtyParams['__proto__'] = { admin: true };
  dirtyParams['constructor'] = 'evil';
  dirtyParams['prototype'] = 'evil';
  dirtyParams['items'] = sparseParamsArr;
  dirtyParams['ok'] = true;

  let receivedCleanParams: unknown;
  await withPollutedPrototypes(
    {
      data: 'polluted-data',
      error: { code: '54000' },
      rpc: async () => ({ data: 'polluted-rpc', error: null }),
    },
    {
      0: 'polluted-array-hole',
    },
    async () => {
      const res = await callObservationRpc(
        'submit_extension_observation',
        dirtyParams,
        {
          async rpc(_fn, args) {
            receivedCleanParams = args;
            const dirtyData = Object.create(null) as Record<string, unknown>;
            dirtyData['__proto__'] = { evil: true };
            dirtyData['constructor'] = 'evil';
            dirtyData['prototype'] = 'evil';
            dirtyData['rows'] = sparseResponseArr;
            return { data: dirtyData, error: null };
          },
        }
      );

      assert.deepEqual(receivedCleanParams, {
        items: ['kept-param'],
        ok: true,
      });
      assert.deepEqual(res, {
        data: { rows: ['kept-resp'] },
        error: null,
      });

      // Empty RPC response fails closed and never inherits Object.prototype.data or error.
      const emptyRpcRes = await callObservationRpc(
        'register_extension_submitter',
        undefined,
        {
          async rpc() {
            return {} as { data: unknown; error: ObservationRpcError | null };
          },
        }
      );
      assert.equal(emptyRpcRes.data, null);
      assert.equal(emptyRpcRes.error?.code, 'INVALID_RPC_RESPONSE');

      // Client inheriting rpc only from Object.prototype is rejected cleanly.
      const pollutedClientRes = await callObservationRpc(
        'register_extension_submitter',
        undefined,
        {} as unknown as LooseRpcClient
      );
      assert.equal(pollutedClientRes.data, null);
      assert.equal(pollutedClientRes.error?.code, 'INVALID_RPC_CLIENT');
    }
  );

  // Error normalization supports Error/PostgrestError instances and rejects malformed error shapes safely.
  class CustomPostgrestError extends Error {
    code: string;
    details: string;
    hint: string;
    status: number;
    constructor() {
      super('raw secret message');
      this.code = 'PGRST202';
      this.details = 'price_vnd';
      this.hint = 'hint text';
      this.status = 404;
    }
  }
  const errInstanceRes = await callObservationRpc(
    'register_extension_submitter',
    undefined,
    {
      async rpc() {
        return {
          data: null,
          error: new CustomPostgrestError() as unknown as ObservationRpcError,
        };
      },
    }
  );
  assert.equal(errInstanceRes.data, null);
  assert.deepEqual(errInstanceRes.error, {
    code: 'PGRST202',
    message: 'raw secret message',
    details: 'price_vnd',
    hint: 'hint text',
    status: 404,
  });

  // Malformed fn, params, client, throwing client, and non-plain RPC responses.
  assert.equal(
    (await callObservationRpc('bad_rpc' as 'register_extension_submitter', {}))
      .error?.code,
    'INVALID_RPC'
  );
  assert.equal(
    (
      await callObservationRpc(
        'register_extension_submitter',
        ['not-plain'] as unknown as Record<string, unknown>,
        plainClient
      )
    ).error?.code,
    'INVALID_RPC_PARAMS'
  );
  for (const badClient of [
    null,
    [],
    'bad',
    123,
    { rpc: 'not-a-fn' },
    Object.create({ rpc: () => ({ data: 'x', error: null }) }),
  ]) {
    const res = await callObservationRpc(
      'register_extension_submitter',
      undefined,
      badClient as unknown as LooseRpcClient
    );
    assert.equal(res.data, null);
    assert.equal(res.error?.code, 'INVALID_RPC_CLIENT');
  }

  const throwingRes = await callObservationRpc(
    'register_extension_submitter',
    undefined,
    {
      async rpc() {
        throw new Error('network boom');
      },
    }
  );
  assert.equal(throwingRes.data, null);
  assert.equal(throwingRes.error?.code, 'RPC_CALL_FAILED');

  for (const badRpcResponse of [
    null,
    undefined,
    [],
    'string',
    42,
    new Date(),
  ]) {
    const res = await callObservationRpc(
      'register_extension_submitter',
      undefined,
      {
        async rpc() {
          return badRpcResponse as unknown as {
            data: unknown;
            error: ObservationRpcError | null;
          };
        },
      }
    );
    assert.equal(res.data, null);
    assert.equal(res.error?.code, 'INVALID_RPC_RESPONSE');
  }

  const malformedErrorRes = await callObservationRpc(
    'register_extension_submitter',
    undefined,
    {
      async rpc() {
        return {
          data: 'should-be-dropped',
          error: ['bad-error'] as unknown as ObservationRpcError,
        };
      },
    }
  );
  assert.equal(malformedErrorRes.data, null);
  assert.equal(malformedErrorRes.error?.code, 'INVALID_RPC_ERROR');
}

async function testRpcFailureResponse(): Promise<void> {
  const extReq = new Request(
    'http://localhost/api/v1/rate/extension/observation',
    {
      headers: { origin: 'chrome-extension://abcdef12' },
    }
  );

  const cases: Array<{
    error: ObservationRpcError;
    status: number;
    code: string;
    field?: string | null;
    retryAfter?: string;
  }> = [
    {
      error: { code: 'PGRST202', message: 'missing fn', hint: 'reload' },
      status: 503,
      code: 'OBSERVATIONS_UNAVAILABLE',
    },
    {
      error: { code: '54000', details: 'submitter' },
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfter: '60',
    },
    {
      error: { code: '54000', details: 'network' },
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfter: '3600',
    },
    {
      error: { code: 'P0002', message: 'not found' },
      status: 404,
      code: 'UNKNOWN_SUBMITTER',
    },
    {
      error: { code: '42501', message: 'bad key' },
      status: 503,
      code: 'OBSERVATIONS_UNAVAILABLE',
    },
    {
      error: { code: '22023', details: 'price_vnd', message: 'secret input' },
      status: 400,
      code: 'INVALID_OBSERVATION',
      field: 'price_vnd',
    },
    {
      error: { code: '22023', details: 'bad field!\n' },
      status: 400,
      code: 'INVALID_OBSERVATION',
      field: null,
    },
    {
      error: { code: 'XX000', message: 'internal sql detail', hint: 'db hint' },
      status: 502,
      code: 'PERSIST_FAILED',
    },
  ];

  for (const c of cases) {
    const plainRes = rpcFailureResponse(extReq, c.error);
    const nullProtoRes = rpcFailureResponse(
      extReq,
      makeNullProto(c.error as Record<string, unknown>) as ObservationRpcError
    );
    assert.equal(plainRes.status, c.status);
    assert.equal(nullProtoRes.status, c.status);
    assert.equal(plainRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(nullProtoRes.headers.get('x-content-type-options'), 'nosniff');
    const plainBody = (await plainRes.json()) as Record<string, unknown>;
    const nullProtoBody = (await nullProtoRes.json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(plainBody, nullProtoBody);
    assert.equal(plainBody.ok, false);
    assert.equal(plainBody.code, c.code);
    if (c.field !== undefined) {
      assert.equal(plainBody.field, c.field);
    }
    if (c.retryAfter !== undefined) {
      assert.equal(plainRes.headers.get('retry-after'), c.retryAfter);
      assert.equal(nullProtoRes.headers.get('retry-after'), c.retryAfter);
      for (const res of [plainRes, nullProtoRes]) {
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('ratelimit-limit'), null);
        assert.equal(res.headers.get('ratelimit-remaining'), null);
        assert.equal(res.headers.get('ratelimit-reset'), null);
        assert.equal(res.headers.get('ratelimit-policy'), null);
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          'Retry-After'
        );
      }
    }
    assert.equal(
      plainRes.headers.get('access-control-allow-origin'),
      'chrome-extension://abcdef12'
    );
    if (c.error.message) {
      assert.equal(JSON.stringify(plainBody).includes(c.error.message), false);
    }
    if (c.error.hint) {
      assert.equal(JSON.stringify(plainBody).includes(c.error.hint), false);
    }
  }

  // Error instance (like PostgrestError) is supported safely.
  const errObj = Object.assign(new Error('secret raw message'), {
    code: '22023',
    details: 'extractor.source',
  });
  const errObjRes = rpcFailureResponse(extReq, errObj);
  assert.equal(errObjRes.status, 400);
  assert.deepEqual(await errObjRes.json(), {
    ok: false,
    code: 'INVALID_OBSERVATION',
    error: 'The observation was refused.',
    field: 'extractor.source',
  });

  // Malformed/array/non-plain error and polluted Object.prototype never throw or leak.
  const arrayWithCode = Object.assign([], {
    code: '54000',
    details: 'submitter',
  }) as unknown as ObservationRpcError;

  await withPollutedPrototypes(
    {
      code: '54000',
      details: 'submitter',
      message: 'polluted-message',
      hint: 'polluted-hint',
      status: 429,
      error: 'polluted-error',
    },
    {},
    async () => {
      for (const badErr of [
        null,
        undefined,
        '54000',
        123,
        [],
        arrayWithCode,
        {},
        new Error(),
        Object.create({ code: '54000', details: 'submitter' }),
      ]) {
        const res = rpcFailureResponse(
          ['bad-request'] as unknown as Request,
          badErr as unknown as ObservationRpcError
        );
        assert.equal(res.status, 502);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'PERSIST_FAILED',
          error: 'Could not store the observation.',
        });
      }
    }
  );
}

async function testObservationResponseAndOptions(): Promise<void> {
  const extReq = new Request(
    'http://localhost/api/v1/rate/extension/submitter',
    {
      headers: { origin: 'chrome-extension://abcdef12' },
    }
  );

  // Plain vs Object.create(null) body & extra headers parity.
  const plainBody = { ok: true, items: ['x'] };
  const nullProtoBody = makeNullProto({ ok: true, items: ['x'] });
  const r1 = observationResponse(extReq, 200, plainBody, { 'X-Resp': '1' });
  const r2 = observationResponse(
    extReq,
    200,
    nullProtoBody,
    makeNullProto({ 'X-Resp': '1' })
  );
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r2.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await r1.json(), await r2.json());
  assert.equal(r1.headers.get('x-resp'), '1');
  assert.equal(r2.headers.get('x-resp'), '1');

  // Invalid statuses, circular bodies, BigInt, non-plain bodies, and sparse arrays never throw.
  for (const badStatus of [NaN, 199, 204, 205, 304, 600, 200.5]) {
    const res = observationResponse(null, badStatus, { ok: true });
    assert.equal(res.status, 500);
  }

  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;
  circular.big = BigInt(10);
  const sparse = new Array<string>(2);
  sparse[1] = 'valid';
  circular.arr = sparse;
  Object.defineProperty(circular, '__proto__', makeDescriptor({ evil: true }));
  circular['constructor'] = 'evil';
  circular['prototype'] = 'evil';

  const protoMutated: Record<string, unknown> = { ok: true };
  protoMutated['__proto__'] = { evil: true };

  await withPollutedPrototypes(
    { ok: false, leaked: 'evil' },
    { 0: 'polluted-slot' },
    async () => {
      const safeCircularRes = observationResponse(null, 200, circular);
      assert.equal(safeCircularRes.status, 200);
      assert.deepEqual(await safeCircularRes.json(), {
        ok: true,
        arr: ['valid'],
      });

      const protoMutatedRes = observationResponse(null, 400, protoMutated);
      assert.equal(protoMutatedRes.status, 400);
      assert.deepEqual(await protoMutatedRes.json(), { ok: false });

      const malformedBodyRes = observationResponse(null, 400, [
        'not-an-object',
      ] as unknown as Record<string, unknown>);
      assert.equal(malformedBodyRes.status, 400);
      assert.deepEqual(await malformedBodyRes.json(), { ok: false });
    }
  );

  // Convenience response wrappers work with null/malformed requests.
  for (const [res, expectedStatus] of [
    [notEnabledResponse(null), 404],
    [unavailableResponse(null), 503],
    [webPageRefusedResponse(null), 403],
    [notJsonResponse(null), 415],
    [payloadTooLargeResponse(observationHeaders(extReq)), 413],
    [
      rateLimitExceededResponse(
        'Too many requests; try again in a minute.',
        observationHeaders(extReq),
        60,
        { limit: 60, resetSeconds: 60, windowSeconds: 60 }
      ),
      429,
    ],
  ] as const) {
    assert.equal(res.status, expectedStatus);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }

  // observationOptions checks env safely (ignoring polluted Object.prototype).
  await withEnv({ RATE_EXTENSION_OBSERVATIONS: undefined }, async () => {
    await withPollutedPrototypes(
      { RATE_EXTENSION_OBSERVATIONS: '1' },
      {},
      async () => {
        const res = observationOptions(extReq);
        assert.equal(res.status, 404);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          ((await res.json()) as Record<string, unknown>).code,
          'NOT_ENABLED'
        );
      }
    );
  });

  await withEnv({ RATE_EXTENSION_OBSERVATIONS: '1' }, () => {
    const res = observationOptions(extReq);
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      'chrome-extension://abcdef12'
    );
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const badReqRes = observationOptions([] as unknown as Request);
    assert.equal(badReqRes.status, 204);
    assert.equal(badReqRes.headers.get('access-control-allow-origin'), null);
    assert.equal(badReqRes.headers.get('x-content-type-options'), 'nosniff');
  });
}

async function main(): Promise<void> {
  await testObservationHeaders();
  await testOriginAndJsonChecks();
  await testEnvAndNetworkHelpers();
  await testCallObservationRpc();
  await testRpcFailureResponse();
  await testObservationResponseAndOptions();
  console.warn('All server extension-observations guard tests passed (#2826)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
