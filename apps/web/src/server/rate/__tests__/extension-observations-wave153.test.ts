/**
 * Wave 153 hardening regression tests (DOS/Rate#5438):
 * 1. `readOwnPropState` inspects `Object.getOwnPropertyDescriptor` and fails
 *    closed on write-only accessors (even under polluted `Object.prototype.value`
 *    or `Object.prototype.get`), and envelopes/error objects require accessible
 *    plain-record / `Error` shapes without own `__proto__`.
 * 2. `rawStatus` is validated strictly on both error and error-less paths
 *    (supporting omitted/`undefined` stubs; rejecting `-0`, floats, out-of-range
 *    numbers, malformed strings, `1xx`, `204`, `205`, `3xx`, and contradictory
 *    `2xx + error`).
 * 3. Every error-less envelope requires an own defined `data` property so `{}`,
 *    `{ error: null }`, `{ status: 200, error: null }`, and
 *    `{ data: undefined, error: null }` fail closed with `INVALID_RPC_RESPONSE`.
 * 4. `extractSafeRpcError` fails closed on throwing or write-only getters,
 *    invalid/unparseable `error.status` (accepting integer `0` or `100..599`
 *    and strict numeric strings matching `/^(?:0|[1-5]\d{2})$/`), own
 *    `__proto__`, and non-plain/non-`Error` objects.
 * 5. `callObservationRpc` and `rpcFailureResponse` treat outer and nested
 *    `error.status` outages (`0`, `401`, `403`, `408`, `429`, `500-599`, or
 *    contradictory `< 400`) as non-mappable failures (`502 PERSIST_FAILED`),
 *    preventing SQLSTATE misclassification (`PGRST202`, `54000`, `P0002`,
 *    `42501`, `22023`) while preserving Wave 128 outer-HTTP-500 + `54000` -> `429`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  callObservationRpc,
  rpcFailureResponse,
  type LooseRpcClient,
  type ObservationRpcError,
  type ObservationRpcName,
} from '../extension-observations';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

const EXT_REQ = new Request(
  'https://rate.vn/api/v1/rate/extension/observation',
  {
    headers: { origin: 'chrome-extension://abcdefghijklmnop' },
  }
);

const ALL_RPCS: readonly ObservationRpcName[] = [
  'register_extension_submitter',
  'submit_extension_observation',
  'delete_extension_submitter',
];

const MAPPED_SQLSTATE_ERRORS: readonly {
  readonly label: string;
  readonly error: ObservationRpcError;
  readonly expectedStatus: number;
  readonly expectedCode: string;
}[] = [
  {
    label: 'PGRST202',
    error: { code: 'PGRST202', message: 'missing fn' },
    expectedStatus: 503,
    expectedCode: 'OBSERVATIONS_UNAVAILABLE',
  },
  {
    label: 'pgrst202 (lowercase)',
    error: { code: 'pgrst202', message: 'missing fn' },
    expectedStatus: 503,
    expectedCode: 'OBSERVATIONS_UNAVAILABLE',
  },
  {
    label: '54000',
    error: { code: '54000', details: 'network' },
    expectedStatus: 429,
    expectedCode: 'RATE_LIMIT_EXCEEDED',
  },
  {
    label: 'P0002',
    error: { code: 'P0002', details: 'submitter_id' },
    expectedStatus: 404,
    expectedCode: 'UNKNOWN_SUBMITTER',
  },
  {
    label: '42501',
    error: { code: '42501', details: 'ingest_key' },
    expectedStatus: 503,
    expectedCode: 'OBSERVATIONS_UNAVAILABLE',
  },
  {
    label: '22023',
    error: { code: '22023', details: 'price_vnd' },
    expectedStatus: 400,
    expectedCode: 'INVALID_OBSERVATION',
  },
];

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

function makeClientReturning(value: unknown): LooseRpcClient {
  return {
    async rpc() {
      return value as {
        data: unknown;
        error: ObservationRpcError | null;
        status?: number;
      };
    },
  };
}

function defineWriteOnlyProp(target: object, key: string): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.set = () => {
    // write-only accessor with no getter
  };
  Object.defineProperty(target, key, desc);
}

function defineThrowingProp(target: object, key: string): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`hostile getter for ${key}`);
  };
  Object.defineProperty(target, key, desc);
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = value;
    desc.enumerable = true;
    desc.writable = true;
    desc.configurable = true;
    Object.defineProperty(Object.prototype, key, desc);
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

async function assertPersistFailed(
  res: Response,
  context: string
): Promise<void> {
  assert.equal(res.status, 502, `${context}: expected HTTP 502`);
  assert.deepEqual(
    await res.json(),
    {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not store the observation.',
    },
    `${context}: expected PERSIST_FAILED body`
  );
}

class CustomEnvelopeClass {
  data: unknown = 0;
  error: ObservationRpcError | null = null;
  status = 200;
}

class CustomNonErrorClass {
  code: string;
  details: string;
  status?: number;
  constructor(code: string, details = 'network', status?: number) {
    this.code = code;
    this.details = details;
    if (status !== undefined) this.status = status;
  }
}

class CustomPostgrestError extends Error {
  code?: string;
  details?: string;
  hint?: string;
  status?: unknown;
  constructor(
    message: string,
    fields: {
      code?: string;
      details?: string;
      hint?: string;
      status?: unknown;
    }
  ) {
    super(message);
    if (fields.code !== undefined) this.code = fields.code;
    if (fields.details !== undefined) this.details = fields.details;
    if (fields.hint !== undefined) this.hint = fields.hint;
    if (fields.status !== undefined) this.status = fields.status;
  }
}

describe('extension-observations Wave 153 envelope & outage hardening (#5438)', () => {
  describe('envelope structure, missing data, own __proto__, and write-only accessors', () => {
    it('fails closed with INVALID_RPC_RESPONSE when own data is absent or undefined on error-less envelopes', async () => {
      const missingDataEnvelopes: readonly {
        readonly label: string;
        readonly envelope: unknown;
      }[] = [
        { label: '{}', envelope: {} },
        { label: 'null-proto {}', envelope: makeNullProto({}) },
        { label: '{ error: null }', envelope: { error: null } },
        { label: '{ status: 200 }', envelope: { status: 200 } },
        {
          label: '{ status: 200, error: null }',
          envelope: { status: 200, error: null },
        },
        {
          label: 'null-proto { status: 200, error: null }',
          envelope: makeNullProto({ status: 200, error: null }),
        },
        {
          label: '{ data: undefined, error: null }',
          envelope: { data: undefined, error: null },
        },
        {
          label: '{ data: undefined, error: null, status: 200 }',
          envelope: { data: undefined, error: null, status: 200 },
        },
      ];

      await withPollutedObjectPrototype(
        {
          data: { status: 'quarantined' },
          error: null,
          status: 200,
        },
        async () => {
          for (const fn of ALL_RPCS) {
            for (const item of missingDataEnvelopes) {
              const res = await callObservationRpc(
                fn,
                undefined,
                makeClientReturning(item.envelope)
              );
              assert.equal(res.data, null, `${fn} ${item.label} drops data`);
              assert.equal(
                res.error?.code,
                'INVALID_RPC_RESPONSE',
                `${fn} ${item.label} must fail closed`
              );
            }
          }
        }
      );
    });

    it('accepts valid error-only envelopes without own data and preserves falsy own data (0, false, "")', async () => {
      const errOnly = await callObservationRpc(
        'submit_extension_observation',
        undefined,
        makeClientReturning({
          error: { code: '22023', details: 'price_vnd' },
        })
      );
      assert.equal(errOnly.data, null);
      assert.deepEqual(errOnly.error, {
        code: '22023',
        details: 'price_vnd',
      });

      for (const falsyValue of [0, false, '', null]) {
        const res = await callObservationRpc(
          'delete_extension_submitter',
          undefined,
          makeClientReturning({ data: falsyValue, error: null, status: 200 })
        );
        assert.equal(res.error, null);
        assert.equal(res.data, falsyValue);
      }
    });

    it('rejects own __proto__, class instances, delegated objects, and hostile Proxies as envelopes', async () => {
      const plainWithEnumProto: Record<string, unknown> = {
        data: 0,
        error: null,
        status: 200,
      };
      Object.defineProperty(plainWithEnumProto, '__proto__', {
        value: { evil: true },
        enumerable: true,
        configurable: true,
      });

      const plainWithNonEnumProto: Record<string, unknown> = {
        data: 0,
        error: null,
        status: 200,
      };
      Object.defineProperty(plainWithNonEnumProto, '__proto__', {
        value: { evil: true },
        enumerable: false,
        configurable: true,
      });

      const nullProtoWithProto = makeNullProto({
        data: 0,
        error: null,
        status: 200,
      });
      Object.defineProperty(nullProtoWithProto, '__proto__', {
        value: { evil: true },
        enumerable: true,
        configurable: true,
      });

      const { proxy: revokedEnvelope, revoke } = Proxy.revocable(
        { data: 0, error: null, status: 200 },
        {}
      );
      revoke();

      // A Proxy that revokes itself immediately after Promise `then` lookup,
      // reaching envelope inspection as a revoked Proxy.
      let revokeAfterAwait: (() => void) | null = null;
      const postAwaitRevoked = Proxy.revocable(
        { data: 0, error: null, status: 200 },
        {
          get(target, prop, receiver) {
            if (prop === 'then') {
              revokeAfterAwait?.();
              return undefined;
            }
            return Reflect.get(target, prop, receiver);
          },
        }
      );
      revokeAfterAwait = postAwaitRevoked.revoke;

      const throwingOwnKeysProxy = new Proxy(
        { data: 0, error: null, status: 200 },
        {
          ownKeys() {
            throw new Error('hostile ownKeys');
          },
        }
      );

      const throwingDescProxy = new Proxy(
        { data: 0, error: null, status: 200 },
        {
          getOwnPropertyDescriptor() {
            throw new Error('hostile descriptor trap');
          },
        }
      );

      const revokedDuringAwaitRes = await callObservationRpc(
        'delete_extension_submitter',
        undefined,
        makeClientReturning(revokedEnvelope)
      );
      assert.equal(revokedDuringAwaitRes.data, null);
      assert.equal(revokedDuringAwaitRes.error?.code, 'RPC_CALL_FAILED');

      const hostileEnvelopes: readonly { label: string; value: unknown }[] = [
        { label: 'enumerable own __proto__', value: plainWithEnumProto },
        { label: 'non-enumerable own __proto__', value: plainWithNonEnumProto },
        { label: 'null-proto own __proto__', value: nullProtoWithProto },
        { label: 'class instance', value: new CustomEnvelopeClass() },
        {
          label: 'delegated prototype',
          value: Object.create({ data: 0, error: null, status: 200 }),
        },
        { label: 'revoked Proxy post-await', value: postAwaitRevoked.proxy },
        { label: 'Proxy throwing ownKeys', value: throwingOwnKeysProxy },
        {
          label: 'Proxy throwing getOwnPropertyDescriptor',
          value: throwingDescProxy,
        },
      ];

      for (const item of hostileEnvelopes) {
        const res = await callObservationRpc(
          'delete_extension_submitter',
          undefined,
          makeClientReturning(item.value)
        );
        assert.equal(res.data, null, `${item.label} must drop data`);
        assert.equal(
          res.error?.code,
          'INVALID_RPC_RESPONSE',
          `${item.label} must fail closed`
        );
      }
    });

    it('fails closed on write-only accessors and throwing getters on envelope properties even under descriptor prototype pollution', async () => {
      await withPollutedObjectPrototype(
        {
          value: 'polluted-descriptor-value',
          get: () => 'polluted-descriptor-getter',
        },
        async () => {
          for (const key of ['data', 'error', 'status'] as const) {
            const writeOnlyEnv: Record<string, unknown> = {
              data: 0,
              error: null,
              status: 200,
            };
            defineWriteOnlyProp(writeOnlyEnv, key);
            const woRes = await callObservationRpc(
              'delete_extension_submitter',
              undefined,
              makeClientReturning(writeOnlyEnv)
            );
            assert.equal(woRes.data, null);
            assert.equal(
              woRes.error?.code,
              'INVALID_RPC_RESPONSE',
              `write-only envelope.${key} must fail closed`
            );

            const throwingEnv: Record<string, unknown> = {
              data: 0,
              error: null,
              status: 200,
            };
            defineThrowingProp(throwingEnv, key);
            const thRes = await callObservationRpc(
              'delete_extension_submitter',
              undefined,
              makeClientReturning(throwingEnv)
            );
            assert.equal(thRes.data, null);
            assert.equal(
              thRes.error?.code,
              'INVALID_RPC_RESPONSE',
              `throwing envelope.${key} must fail closed`
            );
          }
        }
      );
    });
  });

  describe('strict rawStatus validation on error and error-less paths', () => {
    it('rejects malformed rawStatus values on both error-less and error paths', async () => {
      const malformedStatuses: readonly unknown[] = [
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        200.5,
        400.1,
        -1,
        1,
        99,
        600,
        999,
        '200',
        '400',
        '500',
        '0',
        'bad',
        null,
        true,
        false,
        {},
        [],
      ];

      await withQuietConsole(async () => {
        for (const badStatus of malformedStatuses) {
          // Error-less path
          const okPath = await callObservationRpc(
            'delete_extension_submitter',
            undefined,
            makeClientReturning({ data: 0, error: null, status: badStatus })
          );
          assert.equal(okPath.data, null);
          assert.equal(
            okPath.error?.code,
            'RPC_BAD_STATUS',
            `error-less bad status ${String(badStatus)}`
          );
          assert.equal(okPath.error?.status, undefined);

          // Error path with mappable SQLSTATE must NOT leak SQLSTATE
          const errPath = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: { code: '22023', details: 'price_vnd' },
              status: badStatus,
            })
          );
          assert.equal(errPath.data, null);
          assert.equal(
            errPath.error?.code,
            'RPC_BAD_STATUS',
            `error-path bad status ${String(badStatus)} must strip SQLSTATE`
          );
          assert.equal(errPath.error?.status, undefined);

          const httpRes = rpcFailureResponse(EXT_REQ, errPath.error);
          await assertPersistFailed(
            httpRes,
            `error-path bad status ${String(badStatus)}`
          );
        }
      });
    });

    it('rejects 1xx, 204, 205, 3xx, and contradictory 2xx + error on error paths', async () => {
      const contradictoryErrorStatuses = [
        0, 100, 101, 199, 200, 201, 202, 204, 205, 206, 299, 300, 301, 302, 304,
        307, 399,
      ];

      await withQuietConsole(async () => {
        for (const status of contradictoryErrorStatuses) {
          for (const item of MAPPED_SQLSTATE_ERRORS) {
            const rpcRes = await callObservationRpc(
              'submit_extension_observation',
              undefined,
              makeClientReturning({
                data: { status: 'quarantined' },
                error: item.error,
                status,
              })
            );
            assert.equal(rpcRes.data, null);
            assert.equal(
              rpcRes.error?.code,
              'RPC_BAD_STATUS',
              `outer status ${status} + ${item.label} must fail closed`
            );
            assert.equal(rpcRes.error?.status, status);

            const httpRes = rpcFailureResponse(EXT_REQ, rpcRes.error);
            await assertPersistFailed(
              httpRes,
              `outer status ${status} + ${item.label}`
            );
          }
        }
      });
    });

    it('rejects 1xx, 204, 205, and 3xx on error-less paths while allowing 200/201/206', async () => {
      for (const badStatus of [100, 101, 199, 204, 205, 300, 302, 304, 399]) {
        const res = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          makeClientReturning({
            data: { status: 'quarantined' },
            error: null,
            status: badStatus,
          })
        );
        assert.equal(res.data, null);
        assert.equal(res.error?.code, 'RPC_BAD_STATUS');
        assert.equal(res.error?.status, badStatus);
      }

      for (const okStatus of [200, 201, 206]) {
        const res = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          makeClientReturning({
            data: { status: 'quarantined' },
            error: null,
            status: okStatus,
          })
        );
        assert.equal(res.error, null);
        assert.deepEqual(res.data, { status: 'quarantined' });
      }
    });
  });

  describe('extractSafeRpcError hardening', () => {
    it('fails closed on write-only accessors and throwing getters on any error field', async () => {
      await withQuietConsole(async () => {
        for (const field of [
          'code',
          'message',
          'details',
          'hint',
          'status',
        ] as const) {
          const writeOnlyErr: Record<string, unknown> = {
            code: '22023',
            details: 'price_vnd',
            status: 400,
          };
          defineWriteOnlyProp(writeOnlyErr, field);

          const throwingErr: Record<string, unknown> = {
            code: '22023',
            details: 'price_vnd',
            status: 400,
          };
          defineThrowingProp(throwingErr, field);

          await withPollutedObjectPrototype(
            {
              value: 'polluted-value',
              get: () => 'polluted-get',
            },
            async () => {
              const woRpc = await callObservationRpc(
                'submit_extension_observation',
                undefined,
                makeClientReturning({ data: null, error: writeOnlyErr })
              );
              assert.equal(woRpc.data, null);
              assert.equal(
                woRpc.error?.code,
                'INVALID_RPC_ERROR',
                `write-only error.${field} in callObservationRpc`
              );

              const thRpc = await callObservationRpc(
                'submit_extension_observation',
                undefined,
                makeClientReturning({ data: null, error: throwingErr })
              );
              assert.equal(thRpc.data, null);
              assert.equal(
                thRpc.error?.code,
                'INVALID_RPC_ERROR',
                `throwing error.${field} in callObservationRpc`
              );
            }
          );

          await assertPersistFailed(
            rpcFailureResponse(
              EXT_REQ,
              writeOnlyErr as unknown as ObservationRpcError
            ),
            `write-only error.${field} in rpcFailureResponse`
          );

          await assertPersistFailed(
            rpcFailureResponse(
              EXT_REQ,
              throwingErr as unknown as ObservationRpcError
            ),
            `throwing error.${field} in rpcFailureResponse`
          );
        }
      });
    });

    it('fails closed on non-plain/non-Error objects and own __proto__ on plain or Error objects', async () => {
      const plainWithProto: Record<string, unknown> = {
        code: '54000',
        details: 'network',
      };
      Object.defineProperty(plainWithProto, '__proto__', {
        value: { evil: true },
        enumerable: true,
        configurable: true,
      });

      const nullProtoWithProto = makeNullProto({
        code: '54000',
        details: 'network',
      });
      Object.defineProperty(nullProtoWithProto, '__proto__', {
        value: { evil: true },
        enumerable: false,
        configurable: true,
      });

      const errorWithProto = new CustomPostgrestError('boom', {
        code: '54000',
        details: 'network',
        status: 400,
      });
      Object.defineProperty(errorWithProto, '__proto__', {
        value: { evil: true },
        enumerable: true,
        configurable: true,
      });

      const { proxy: revokedErr, revoke } = Proxy.revocable(
        { code: '54000', details: 'network' },
        {}
      );
      revoke();

      const throwingOwnKeysErr = new Proxy(
        { code: '54000', details: 'network' },
        {
          ownKeys() {
            throw new Error('hostile ownKeys on error');
          },
        }
      );

      const rejectedErrors: readonly { label: string; value: unknown }[] = [
        {
          label: 'CustomNonErrorClass',
          value: new CustomNonErrorClass('54000', 'network', 400),
        },
        {
          label: 'delegated prototype error',
          value: Object.create({ code: '54000', details: 'network' }),
        },
        { label: 'Date', value: Object.assign(new Date(), { code: '54000' }) },
        { label: 'Map', value: Object.assign(new Map(), { code: '54000' }) },
        { label: 'Array', value: Object.assign([], { code: '54000' }) },
        { label: 'plain with own __proto__', value: plainWithProto },
        { label: 'null-proto with own __proto__', value: nullProtoWithProto },
        { label: 'Error with own __proto__', value: errorWithProto },
        { label: 'revoked Proxy', value: revokedErr },
        { label: 'Proxy throwing ownKeys', value: throwingOwnKeysErr },
      ];

      await withQuietConsole(async () => {
        for (const item of rejectedErrors) {
          const rpcRes = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({ data: null, error: item.value })
          );
          assert.equal(rpcRes.data, null);
          assert.equal(
            rpcRes.error?.code,
            'INVALID_RPC_ERROR',
            `${item.label} in callObservationRpc`
          );

          await assertPersistFailed(
            rpcFailureResponse(
              EXT_REQ,
              item.value as unknown as ObservationRpcError
            ),
            `${item.label} in rpcFailureResponse`
          );
        }
      });
    });

    it('accepts integer 0/100..599 and strict numeric strings for error.status, and fails closed on invalid error.status', async () => {
      const invalidErrorStatuses: readonly unknown[] = [
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        400.5,
        500.1,
        -1,
        1,
        99,
        600,
        999,
        '',
        ' ',
        ' 400',
        '400 ',
        '400\n',
        '0400',
        '+400',
        '-0',
        '-400',
        '400.0',
        '00',
        '99',
        '600',
        '999',
        '400abc',
        'abc',
        null,
        true,
        false,
        {},
        [],
      ];

      await withQuietConsole(async () => {
        for (const badStatus of invalidErrorStatuses) {
          const rpcRes = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: {
                code: '22023',
                details: 'price_vnd',
                status: badStatus,
              },
            })
          );
          assert.equal(rpcRes.data, null);
          assert.equal(
            rpcRes.error?.code,
            'INVALID_RPC_ERROR',
            `callObservationRpc invalid error.status=${JSON.stringify(badStatus)}`
          );

          await assertPersistFailed(
            rpcFailureResponse(EXT_REQ, {
              code: '22023',
              details: 'price_vnd',
              status: badStatus as number,
            }),
            `rpcFailureResponse invalid error.status=${JSON.stringify(badStatus)}`
          );
        }

        // Strict numeric strings for valid non-outage 4xx statuses parse cleanly
        for (const validStrStatus of ['400', '404', '422'] as const) {
          const expectedNum = Number(validStrStatus);
          const rpcRes = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: {
                code: '22023',
                details: 'price_vnd',
                status: validStrStatus,
              },
            })
          );
          assert.equal(rpcRes.data, null);
          assert.deepEqual(rpcRes.error, {
            code: '22023',
            details: 'price_vnd',
            status: expectedNum,
          });

          const directRes = rpcFailureResponse(EXT_REQ, {
            code: '22023',
            details: 'price_vnd',
            status: validStrStatus as unknown as number,
          });
          assert.equal(directRes.status, 400);
          assert.deepEqual(await directRes.json(), {
            ok: false,
            code: 'INVALID_OBSERVATION',
            error: 'The observation was refused.',
            field: 'price_vnd',
          });
        }
      });
    });
  });

  describe('outer and nested error.status outage precedence', () => {
    it('prevents SQLSTATE misclassification on outer outage statuses (0, 401, 403, 408, 429, 500-599) except real PostgREST SQLSTATE pairs', async () => {
      const outerOutageStatuses = [
        0, 401, 403, 408, 429, 500, 501, 502, 503, 504, 599,
      ];

      await withQuietConsole(async () => {
        for (const status of outerOutageStatuses) {
          for (const item of MAPPED_SQLSTATE_ERRORS) {
            const isRealPostgrestPair =
              (status === 500 &&
                (item.error.code === '54000' ||
                  (item.error.code === 'P0002' &&
                    item.error.details === 'submitter_id'))) ||
              ((status === 401 || status === 403) &&
                item.error.code === '42501' &&
                item.error.details === 'ingest_key');
            if (isRealPostgrestPair) continue;

            const rpcRes = await callObservationRpc(
              'submit_extension_observation',
              undefined,
              makeClientReturning({
                data: null,
                error: item.error,
                status,
              })
            );
            assert.equal(rpcRes.data, null);
            assert.equal(
              rpcRes.error?.code,
              'RPC_BAD_STATUS',
              `outer ${status} + ${item.label} must not preserve SQLSTATE`
            );
            assert.equal(rpcRes.error?.status, status);

            await assertPersistFailed(
              rpcFailureResponse(EXT_REQ, rpcRes.error),
              `outer ${status} + ${item.label}`
            );
          }
        }

        // Generic P0002 without details='submitter_id' on outer 500 fails closed
        const genericP0002 = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          makeClientReturning({
            data: null,
            error: { code: 'P0002', details: 'other_table' },
            status: 500,
          })
        );
        assert.equal(genericP0002.error?.code, 'RPC_BAD_STATUS');
        assert.equal(genericP0002.error?.status, 500);
        await assertPersistFailed(
          rpcFailureResponse(EXT_REQ, genericP0002.error),
          'outer 500 + generic P0002'
        );

        // Generic 42501 without details='ingest_key' on outer 401/403 fails closed
        for (const authStatus of [401, 403] as const) {
          const generic42501 = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: { code: '42501', message: 'permission denied for schema' },
              status: authStatus,
            })
          );
          assert.equal(generic42501.error?.code, 'RPC_BAD_STATUS');
          assert.equal(generic42501.error?.status, authStatus);
          await assertPersistFailed(
            rpcFailureResponse(EXT_REQ, generic42501.error),
            `outer ${authStatus} + generic 42501`
          );
        }
      });
    });

    it('prevents SQLSTATE misclassification on nested error.status outages (numeric and string) even with outer 400/404 or omitted status', async () => {
      const nestedOutageStatuses: readonly (number | string)[] = [
        0,
        '0',
        100,
        '100',
        200,
        '200',
        204,
        205,
        302,
        '302',
        401,
        '401',
        403,
        '403',
        408,
        '408',
        429,
        '429',
        500,
        '500',
        501,
        502,
        503,
        '503',
        504,
        599,
        '599',
      ];

      await withQuietConsole(async () => {
        for (const nestedStatus of nestedOutageStatuses) {
          const expectedNumeric = Number(nestedStatus);
          for (const item of MAPPED_SQLSTATE_ERRORS) {
            const plainErr = { ...item.error, status: nestedStatus };
            const nullProtoErr = makeNullProto(
              plainErr as Record<string, unknown>
            );
            const errorInstance = new CustomPostgrestError('nested outage', {
              code: item.error.code,
              details: item.error.details,
              status: nestedStatus,
            });

            for (const outerStatus of [undefined, 400, 404] as const) {
              const rpcRes = await callObservationRpc(
                'submit_extension_observation',
                undefined,
                makeClientReturning({
                  data: null,
                  error: plainErr,
                  status: outerStatus,
                })
              );
              assert.equal(rpcRes.data, null);
              assert.equal(
                rpcRes.error?.code,
                'RPC_BAD_STATUS',
                `nested ${String(nestedStatus)} (outer ${String(outerStatus)}) + ${item.label}`
              );
              assert.equal(rpcRes.error?.status, expectedNumeric);

              await assertPersistFailed(
                rpcFailureResponse(EXT_REQ, rpcRes.error),
                `via callObservationRpc nested ${String(nestedStatus)} + ${item.label}`
              );
            }

            // Direct rpcFailureResponse across plain, null-proto, and Error instances
            for (const [shape, candidate] of [
              ['plain', plainErr],
              ['null-proto', nullProtoErr],
              ['Error', errorInstance],
            ] as const) {
              await assertPersistFailed(
                rpcFailureResponse(
                  EXT_REQ,
                  candidate as unknown as ObservationRpcError
                ),
                `direct rpcFailureResponse (${shape}) status=${String(nestedStatus)} + ${item.label}`
              );
            }
          }
        }
      });
    });

    it('preserves real PostgREST outer HTTP 500 (54000, P0002/submitter_id) and HTTP 401/403 (42501/ingest_key) across routes while failing closed on nested/direct outage statuses', async () => {
      await withQuietConsole(async () => {
        // Wave 128 contract: outer envelope status 500 + SQLSTATE 54000 (no nested status) -> 429
        const outer500Res = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          makeClientReturning({
            data: null,
            error: { code: '54000', details: 'network' },
            status: 500,
          })
        );
        assert.equal(outer500Res.data, null);
        assert.deepEqual(outer500Res.error, {
          code: '54000',
          details: 'network',
          status: 500,
        });
        const outer500Http = rpcFailureResponse(EXT_REQ, outer500Res.error);
        assert.equal(outer500Http.status, 429);
        assert.equal(outer500Http.headers.get('retry-after'), '3600');
        assert.equal(outer500Http.headers.get('cache-control'), 'no-store');
        assert.equal(outer500Http.headers.get('ratelimit-limit'), null);
        assert.equal(outer500Http.headers.get('ratelimit-remaining'), null);
        assert.equal(outer500Http.headers.get('ratelimit-reset'), null);
        assert.equal(outer500Http.headers.get('ratelimit-policy'), null);
        assert.equal(
          outer500Http.headers.get('access-control-expose-headers'),
          'Retry-After'
        );

        // PostgREST maps P0002 -> HTTP 500: outer 500 + P0002 (details='submitter_id') -> 404 UNKNOWN_SUBMITTER
        const outer500P0002 = await callObservationRpc(
          'submit_extension_observation',
          undefined,
          makeClientReturning({
            data: null,
            error: { code: 'P0002', details: 'submitter_id' },
            status: 500,
          })
        );
        assert.equal(outer500P0002.data, null);
        assert.deepEqual(outer500P0002.error, {
          code: 'P0002',
          details: 'submitter_id',
          status: 500,
        });
        const outer500P0002Http = rpcFailureResponse(
          EXT_REQ,
          outer500P0002.error
        );
        assert.equal(outer500P0002Http.status, 404);
        assert.deepEqual(await outer500P0002Http.json(), {
          ok: false,
          code: 'UNKNOWN_SUBMITTER',
          error: 'Unknown submitter.',
        });

        // PostgREST maps 42501 -> HTTP 401 (anon) / 403 (authenticated):
        // outer 401/403 + 42501 (details='ingest_key') -> 503 OBSERVATIONS_UNAVAILABLE
        for (const authStatus of [401, 403] as const) {
          const outerAuth42501 = await callObservationRpc(
            'register_extension_submitter',
            undefined,
            makeClientReturning({
              data: null,
              error: { code: '42501', details: 'ingest_key' },
              status: authStatus,
            })
          );
          assert.equal(outerAuth42501.data, null);
          assert.deepEqual(outerAuth42501.error, {
            code: '42501',
            details: 'ingest_key',
            status: authStatus,
          });
          const outerAuthHttp = rpcFailureResponse(
            EXT_REQ,
            outerAuth42501.error
          );
          assert.equal(outerAuthHttp.status, 503);
          assert.deepEqual(await outerAuthHttp.json(), {
            ok: false,
            code: 'OBSERVATIONS_UNAVAILABLE',
            error: 'Extension observations are not available yet.',
          });
        }

        // Direct rpcFailureResponse with outage statuses fails closed to 502 (not from outer envelope)
        for (const directErr of [
          { code: '54000', details: 'network', status: 500 },
          { code: 'P0002', details: 'submitter_id', status: 500 },
          { code: '42501', details: 'ingest_key', status: 401 },
          { code: '42501', details: 'ingest_key', status: 403 },
        ]) {
          await assertPersistFailed(
            rpcFailureResponse(EXT_REQ, directErr),
            `direct rpcFailureResponse ${directErr.code} + status ${directErr.status}`
          );
        }

        // Nested error.status outage on 54000, P0002, and 42501 fails closed to 502
        for (const [err, outerStatus] of [
          [{ code: '54000', details: 'network', status: 500 }, undefined],
          [{ code: '54000', details: 'network', status: 500 }, 400],
          [{ code: '54000', details: 'network', status: 500 }, 500],
          [{ code: 'P0002', details: 'submitter_id', status: 500 }, 500],
          [{ code: '42501', details: 'ingest_key', status: 401 }, 401],
          [{ code: '42501', details: 'ingest_key', status: 403 }, 403],
        ] as const) {
          const nestedRes = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: err,
              status: outerStatus,
            })
          );
          assert.equal(nestedRes.data, null);
          assert.equal(nestedRes.error?.code, 'RPC_BAD_STATUS');
          assert.equal(nestedRes.error?.status, err.status);
          await assertPersistFailed(
            rpcFailureResponse(EXT_REQ, nestedRes.error),
            `nested ${err.status} (outer ${String(outerStatus)}) + ${err.code}`
          );
        }

        // Contradictory outer 500/401/403 + nested 400 fails closed
        for (const [err, outerStatus] of [
          [{ code: '54000', details: 'network', status: 400 }, 500],
          [{ code: 'P0002', details: 'submitter_id', status: 400 }, 500],
          [{ code: '42501', details: 'ingest_key', status: 400 }, 401],
          [{ code: '42501', details: 'ingest_key', status: 400 }, 403],
        ] as const) {
          const conflictingRes = await callObservationRpc(
            'submit_extension_observation',
            undefined,
            makeClientReturning({
              data: null,
              error: err,
              status: outerStatus,
            })
          );
          assert.equal(conflictingRes.data, null);
          assert.equal(conflictingRes.error?.code, 'RPC_BAD_STATUS');
          assert.equal(conflictingRes.error?.status, outerStatus);
          await assertPersistFailed(
            rpcFailureResponse(EXT_REQ, conflictingRes.error),
            `outer ${outerStatus} + nested 400 + ${err.code}`
          );
        }

        // Route-level verification with real PostgREST HTTP statuses via stubbed fetch
        const savedEnv = {
          NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
          NEXT_PUBLIC_SUPABASE_ANON_KEY:
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
          RATE_EXTENSION_OBSERVATIONS: process.env.RATE_EXTENSION_OBSERVATIONS,
          RATE_EXTENSION_INGEST_KEY: process.env.RATE_EXTENSION_INGEST_KEY,
          RATE_NETWORK_HASH_SALT: process.env.RATE_NETWORK_HASH_SALT,
        };
        const savedFetch = globalThis.fetch;
        const submitterId = '11111111-2222-4333-8444-555555555438';
        let fetchReply: { status: number; body: Record<string, unknown> } = {
          status: 500,
          body: { code: 'P0002', details: 'submitter_id' },
        };
        process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
        process.env.RATE_EXTENSION_OBSERVATIONS = '1';
        process.env.RATE_EXTENSION_INGEST_KEY = 'ingest-wave153-key'.padEnd(
          40,
          'x'
        );
        process.env.RATE_NETWORK_HASH_SALT = 'salt-wave153-net'.padEnd(24, 'y');
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(fetchReply.body), {
            status: fetchReply.status,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch;
        try {
          const observationRoute =
            await import('@/app/api/v1/rate/extension/observation/route');
          const submitterRoute =
            await import('@/app/api/v1/rate/extension/submitter/route');

          const makeObsReq = (ip: string) =>
            new Request('https://rate.vn/api/v1/rate/extension/observation', {
              method: 'POST',
              headers: {
                origin: 'chrome-extension://abcdefghijklmnop',
                'content-type': 'application/json',
                'x-forwarded-for': ip,
              },
              body: JSON.stringify({
                submitterId,
                observation: {
                  schema_version: 1,
                  marketplace: 'shopee',
                  listing_url: 'https://shopee.vn/iphone-16-i.123.456',
                  external_item_id: '456',
                  external_shop_id: '123',
                  sku_id: '789',
                  variant_label: 'Black',
                  price_vnd: 19_990_000,
                  list_price_vnd: 22_990_000,
                  stock_state: 'in_stock',
                  stock_qty: 5,
                  observed_at: new Date(Date.now() - 60_000).toISOString(),
                  extractor: { source: 'json_ld', extension_version: '2.1.0' },
                },
              }),
            });

          // Route: HTTP 500 + P0002 (details='submitter_id') -> 404 UNKNOWN_SUBMITTER
          fetchReply = {
            status: 500,
            body: { code: 'P0002', details: 'submitter_id' },
          };
          const obsUnknownRes = await observationRoute.POST(
            makeObsReq('198.51.153.10')
          );
          assert.equal(obsUnknownRes.status, 404);
          assert.deepEqual(await obsUnknownRes.json(), {
            ok: false,
            code: 'UNKNOWN_SUBMITTER',
            error: 'Unknown submitter.',
          });

          // Route: HTTP 401 and HTTP 403 + 42501 (details='ingest_key') -> 503 OBSERVATIONS_UNAVAILABLE
          for (const [idx, authStatus] of ([401, 403] as const).entries()) {
            fetchReply = {
              status: authStatus,
              body: { code: '42501', details: 'ingest_key' },
            };
            const subRes = await submitterRoute.POST(
              new Request('https://rate.vn/api/v1/rate/extension/submitter', {
                method: 'POST',
                headers: {
                  origin: 'chrome-extension://abcdefghijklmnop',
                  'x-forwarded-for': `198.51.153.${20 + idx}`,
                },
              })
            );
            assert.equal(subRes.status, 503);
            assert.deepEqual(await subRes.json(), {
              ok: false,
              code: 'OBSERVATIONS_UNAVAILABLE',
              error: 'Extension observations are not available yet.',
            });
          }

          // Route: HTTP 401/403 with non-ingest-key error -> 502 PERSIST_FAILED
          fetchReply = {
            status: 401,
            body: { code: '42501', message: 'JWT expired' },
          };
          const authOutageRes = await observationRoute.POST(
            makeObsReq('198.51.153.30')
          );
          await assertPersistFailed(
            authOutageRes,
            'route HTTP 401 non-ingest-key 42501'
          );
        } finally {
          globalThis.fetch = savedFetch;
          for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
              delete process.env[key];
            } else {
              process.env[key] = value;
            }
          }
        }
      });
    });

    it('preserves valid non-outage 4xx SQLSTATE mappings and ignores polluted Object.prototype.status', async () => {
      await withQuietConsole(async () => {
        await withPollutedObjectPrototype({ status: 503 }, async () => {
          for (const item of MAPPED_SQLSTATE_ERRORS) {
            const rpcRes = await callObservationRpc(
              'submit_extension_observation',
              undefined,
              makeClientReturning({
                data: null,
                error: { ...item.error },
                status:
                  item.error.code?.toUpperCase() === 'PGRST202' ? 404 : 400,
              })
            );
            assert.equal(rpcRes.data, null);
            assert.equal(rpcRes.error?.code, item.error.code);

            const httpRes = rpcFailureResponse(EXT_REQ, rpcRes.error);
            assert.equal(
              httpRes.status,
              item.expectedStatus,
              `${item.label} valid 4xx HTTP status`
            );
            const body = (await httpRes.json()) as {
              ok: boolean;
              code: string;
            };
            assert.equal(body.ok, false);
            assert.equal(body.code, item.expectedCode);

            // Omitted status under polluted Object.prototype.status = 503 still maps cleanly
            const omittedHttp = rpcFailureResponse(EXT_REQ, { ...item.error });
            assert.equal(
              omittedHttp.status,
              item.expectedStatus,
              `${item.label} omitted status must ignore polluted Object.prototype.status`
            );
          }
        });
      });
    });
  });
});
