/**
 * Regression suite for DOS/Rate#5282 (Wave 141):
 * Hardens PostgREST RPC response envelope parsing and missing-RPC
 * classification in `apps/web/src/server/rate/leaderboard-rows.ts` so
 * transport/outage statuses (0, -0, 1xx, 204, 205, 3xx, 4xx/429, 5xx, string
 * statuses), throwing getters, non-plain error objects, and malformed
 * envelopes/arrays fail closed with `RateDataUnavailableError` instead of
 * poisoning `withRateDataCache` for 600s with `{}` (`degraded: false`).
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import React from 'react';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  getLeaderboardCategoryViewCounts,
  getLeaderboardCategoryViewCountsWithStatus,
} from '@/server/rate/leaderboard-rows';

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

type RpcClient = NonNullable<
  Parameters<typeof getLeaderboardCategoryViewCountsWithStatus>[0]
>['client'];

const ENV_KEYS = [
  'NEXT_PHASE',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

async function withEnv<T>(
  overrides: Partial<Record<EnvKey, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<EnvKey, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  try {
    for (const [key, value] of Object.entries(overrides) as Array<
      [EnvKey, string | undefined]
    >) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    resetRateClientForTests();
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    resetRateClientForTests();
  }
}

function makeClient(resultOrFactory: unknown | (() => unknown)): RpcClient {
  return {
    rpc: async () =>
      (typeof resultOrFactory === 'function'
        ? (resultOrFactory as () => unknown)()
        : resultOrFactory) as {
        data?: unknown;
        error?: unknown;
        status?: unknown;
      },
  };
}

function withOwnProto<T extends object>(target: T): T {
  Object.defineProperty(target, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return target;
}

class SubArray<T> extends Array<T> {}

class CustomNonError {
  code = '42883';
  message = 'function rate.get_most_viewed_categories does not exist';
  name = 'MissingCategoryViewCountsRpcError';
}

class ThrowingMessageError extends Error {
  code = '42883';
  override get message(): string {
    throw new Error('message prototype getter boom');
  }
}

class ThrowingNameError extends Error {
  code = '42883';
  override get name(): string {
    throw new Error('name prototype getter boom');
  }
}

describe('DOS/Rate#5282: leaderboard-rows PostgREST RPC envelope and outage hardening (Wave 141)', () => {
  it('fails closed when accessing result.error, result.status, result.data, or client.rpc throws', async () => {
    const throwingErrorEnvelope = { data: [] };
    Object.defineProperty(throwingErrorEnvelope, 'error', {
      enumerable: true,
      get() {
        throw new Error('result.error getter boom');
      },
    });

    const throwingStatusEnvelope = {
      data: [{ category_slug: 'smartphones', total_views: 10 }],
      error: null,
    };
    Object.defineProperty(throwingStatusEnvelope, 'status', {
      enumerable: true,
      get() {
        throw new Error('result.status getter boom');
      },
    });

    const throwingStatusWithMissingCodeEnvelope = {
      data: null,
      error: {
        code: '42883',
        message: 'function rate.get_most_viewed_categories does not exist',
      },
    };
    Object.defineProperty(throwingStatusWithMissingCodeEnvelope, 'status', {
      enumerable: true,
      get() {
        throw new Error('result.status getter boom');
      },
    });

    const throwingDataEnvelope = { error: null, status: 200 };
    Object.defineProperty(throwingDataEnvelope, 'data', {
      enumerable: true,
      get() {
        throw new Error('result.data getter boom');
      },
    });

    const throwingDataWithMissingErrorEnvelope = {
      status: 404,
      error: { code: '42883', message: 'function does not exist' },
    };
    Object.defineProperty(throwingDataWithMissingErrorEnvelope, 'data', {
      enumerable: true,
      get() {
        throw new Error('result.data getter boom');
      },
    });

    for (const envelope of [
      throwingErrorEnvelope,
      throwingStatusEnvelope,
      throwingStatusWithMissingCodeEnvelope,
      throwingDataEnvelope,
      throwingDataWithMissingErrorEnvelope,
    ]) {
      const res = await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient(envelope),
      });
      assert.deepEqual(res, { counts: {}, degraded: true });
      assert.deepEqual(
        await getLeaderboardCategoryViewCounts({
          client: makeClient(envelope),
        }),
        {}
      );
    }

    const throwingRpcClient = {};
    Object.defineProperty(throwingRpcClient, 'rpc', {
      enumerable: true,
      get() {
        throw new Error('client.rpc getter boom');
      },
    });
    assert.deepEqual(
      await getLeaderboardCategoryViewCountsWithStatus({
        client: throwingRpcClient as RpcClient,
      }),
      { counts: {}, degraded: true }
    );
  });

  it('fails closed when accessing error.status, error.code, error.message, or error.name throws', async () => {
    const makeThrowingError = (
      prop: 'status' | 'code' | 'message' | 'name',
      base: Record<string, unknown>
    ): Record<string, unknown> => {
      const err = { ...base };
      Object.defineProperty(err, prop, {
        enumerable: true,
        get() {
          throw new Error(`error.${prop} getter boom`);
        },
      });
      return err;
    };

    const throwingErrors: unknown[] = [
      makeThrowingError('status', {
        code: '42883',
        message: 'function rate.get_most_viewed_categories does not exist',
      }),
      makeThrowingError('status', {
        code: '42501',
        message: 'permission denied for function get_most_viewed_categories',
      }),
      makeThrowingError('code', {
        status: 404,
        message: 'Could not find the function rate.get_most_viewed_categories',
      }),
      makeThrowingError('message', {
        code: '42883',
        status: 404,
      }),
      makeThrowingError('name', {
        code: '42883',
        status: 404,
        message: 'function does not exist',
      }),
      makeThrowingError('status', {
        name: 'MissingCategoryViewCountsRpcError',
      }),
      new ThrowingMessageError(),
      new ThrowingNameError(),
    ];

    for (const errObj of throwingErrors) {
      const warnCalls: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        warnCalls.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        const resolved = await getLeaderboardCategoryViewCountsWithStatus({
          client: makeClient({ data: null, error: errObj }),
        });
        assert.deepEqual(resolved, { counts: {}, degraded: true });

        const rejected = await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () => {
              throw errObj;
            },
          },
        });
        assert.deepEqual(rejected, { counts: {}, degraded: true });
      } finally {
        console.error = origError;
      }
      assert.equal(
        warnCalls.filter((line) => line.includes('42501')).length,
        0,
        'throwing error getter must never trigger fail-open 42501 warn'
      );
    }
  });

  it('fails closed on errorless HTTP 0, -0, invalid, 1xx, 204, 205, 3xx, 4xx, 5xx, and string outage statuses', async () => {
    const outageAndInvalidStatuses: unknown[] = [
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      200.5,
      404.1,
      -1,
      99,
      600,
      999,
      null,
      false,
      true,
      {},
      [],
      '',
      '   ',
      '0',
      '-0',
      '99',
      '600',
      '200.5',
      '+200',
      '0x1f7',
      '200\n',
      '200\r',
      '200\t',
      '200\u0000',
      '200\uD800',
      '200\uDFFF',
      '503\u0000',
      '503\uD800',
      '               200',
      100,
      101,
      199,
      '100',
      204,
      '204',
      205,
      '205',
      301,
      302,
      304,
      307,
      '302',
      400,
      401,
      403,
      404,
      429,
      '401',
      '403',
      '404',
      '429',
      ' 429 ',
      500,
      502,
      503,
      504,
      '500',
      '503',
      ' 503 ',
    ];

    for (const status of outageAndInvalidStatuses) {
      const resEmpty = await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient({ data: [], error: null, status }),
      });
      assert.deepEqual(
        resEmpty,
        { counts: {}, degraded: true },
        `expected degraded: true for errorless empty data with status=${String(status)}`
      );

      const resWithRows = await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient({
          data: [{ category_slug: 'smartphones', total_views: 42 }],
          error: null,
          status,
        }),
      });
      assert.deepEqual(
        resWithRows,
        { counts: {}, degraded: true },
        `expected degraded: true for errorless rows with status=${String(status)}`
      );
    }

    // Valid healthy statuses (undefined/omitted, 200, 201, 206, "200", " 200 ") continue to succeed.
    for (const healthyStatus of [undefined, 200, 201, 206, '200', ' 200 ']) {
      const envelope =
        healthyStatus === undefined
          ? {
              data: [{ category_slug: 'smartphones', total_views: 42 }],
              error: null,
            }
          : {
              data: [{ category_slug: 'smartphones', total_views: 42 }],
              error: null,
              status: healthyStatus,
            };
      const res = await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient(envelope),
      });
      assert.deepEqual(
        res,
        { counts: { smartphones: 42 }, degraded: false },
        `expected healthy result for status=${String(healthyStatus)}`
      );
    }
  });

  it('rejects malformed envelopes, own __proto__, throwing ownKeys, empty envelopes, falsy errors, and invalid rpcData arrays', async () => {
    const throwingOwnKeysEnvelope = new Proxy(
      {
        data: [{ category_slug: 'smartphones', total_views: 10 }],
        error: null,
      },
      {
        ownKeys() {
          throw new Error('ownKeys trap boom');
        },
      }
    );

    const ownProtoEnvelope = withOwnProto({
      data: [{ category_slug: 'smartphones', total_views: 10 }],
      error: null,
    });

    const nullProtoWithOwnProtoEnvelope = withOwnProto(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        data: [{ category_slug: 'smartphones', total_views: 10 }],
        error: null,
      })
    );

    const jsonParsedProtoEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"data":[{"category_slug":"smartphones","total_views":10}],"error":null}'
    );

    const subArrayData = new SubArray({
      category_slug: 'smartphones',
      total_views: 10,
    });

    const nullProtoArray = Object.setPrototypeOf(
      [{ category_slug: 'smartphones', total_views: 10 }],
      null
    );

    const delegatedProtoArray = Object.setPrototypeOf(
      [{ category_slug: 'smartphones', total_views: 10 }],
      Object.create(Array.prototype)
    );

    const ownProtoArray = withOwnProto([
      { category_slug: 'smartphones', total_views: 10 },
    ]);

    const throwingLengthArray = new Proxy(
      [{ category_slug: 'smartphones', total_views: 10 }],
      {
        get(target, prop, receiver) {
          if (prop === 'length') {
            throw new Error('length getter boom');
          }
          return Reflect.get(target, prop, receiver);
        },
      }
    );

    const negZeroLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return -0;
        return Reflect.get(target, prop, receiver);
      },
    });

    const throwingKeysArray = new Proxy(
      [{ category_slug: 'smartphones', total_views: 10 }],
      {
        ownKeys() {
          throw new Error('rpcData ownKeys boom');
        },
      }
    );

    const throwingObjectKeysArray = new Proxy(
      [{ category_slug: 'smartphones', total_views: 10 }],
      {
        getOwnPropertyDescriptor(target, prop) {
          if (prop === '0') {
            throw new Error('rpcData descriptor boom');
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      }
    );

    const throwingElementGetterArray: unknown[] = [];
    Object.defineProperty(throwingElementGetterArray, '0', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('rpcData[0] getter boom');
      },
    });

    const revokedProxy = Proxy.revocable(
      [{ category_slug: 'smartphones', total_views: 10 }],
      {}
    );
    revokedProxy.revoke();

    const malformedEnvelopes: unknown[] = [
      {},
      { status: 200 },
      { error: null },
      { error: null, status: 200 },
      { data: [{ category_slug: 'smartphones', total_views: 10 }], error: '' },
      { data: [{ category_slug: 'smartphones', total_views: 10 }], error: 0 },
      { data: [{ category_slug: 'smartphones', total_views: 10 }], error: -0 },
      {
        data: [{ category_slug: 'smartphones', total_views: 10 }],
        error: false,
      },
      {
        data: [{ category_slug: 'smartphones', total_views: 10 }],
        error: Number.NaN,
      },
      ownProtoEnvelope,
      nullProtoWithOwnProtoEnvelope,
      jsonParsedProtoEnvelope,
      throwingOwnKeysEnvelope,
      { data: subArrayData, error: null },
      { data: nullProtoArray, error: null },
      { data: delegatedProtoArray, error: null },
      { data: ownProtoArray, error: null },
      { data: throwingLengthArray, error: null },
      { data: negZeroLengthArray, error: null },
      { data: throwingKeysArray, error: null },
      { data: throwingObjectKeysArray, error: null },
      { data: throwingElementGetterArray, error: null },
      { data: revokedProxy.proxy, error: null },
    ];

    for (const envelope of malformedEnvelopes) {
      const res = await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient(envelope),
      });
      assert.deepEqual(res, { counts: {}, degraded: true });
    }

    // Valid Object.create(null) envelope and valid sparse plain Array.prototype array succeed.
    const sparseRows: Array<Record<string, unknown>> = [];
    sparseRows[0] = { category_slug: 'laptops', total_views: '300' };
    sparseRows[2] = { category_slug: 'smartphones', total_views: 150 };
    sparseRows[3] = { category_slug: 'invalid-tab', total_views: 999 };
    const nullProtoEnvelope = Object.assign(
      Object.create(null) as Record<string, unknown>,
      { data: sparseRows, error: null }
    );
    assert.deepEqual(
      await getLeaderboardCategoryViewCountsWithStatus({
        client: makeClient(nullProtoEnvelope),
      }),
      {
        counts: { laptops: 300, smartphones: 150 },
        degraded: false,
      }
    );
  });

  it('prevents isMissingViewCountsRpcError from misclassifying outage statuses, invalid statuses, or non-plain errors as degraded: false', async () => {
    const outageStatuses: unknown[] = [
      0,
      -0,
      Number.NaN,
      200.5,
      99,
      600,
      null,
      '0',
      '503\u0000',
      '404\uD800',
      100,
      101,
      '100',
      204,
      '204',
      205,
      '205',
      301,
      302,
      304,
      '302',
      429,
      '429',
      500,
      502,
      503,
      504,
      '503',
      ' 503 ',
    ];

    for (const status of outageStatuses) {
      const warnCalls: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        warnCalls.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        // Outage status on error.status paired with misleading missing-RPC codes / names.
        for (const misleadingError of [
          {
            code: '42883',
            status,
            message: 'function rate.get_most_viewed_categories does not exist',
          },
          {
            code: 'PGRST202',
            status,
            message: 'Could not find the function in schema cache',
          },
          {
            code: '42501',
            status,
            message:
              'permission denied for function get_most_viewed_categories',
          },
          {
            status,
            message:
              'Could not find the function rate.get_most_viewed_categories',
          },
          {
            name: 'MissingCategoryViewCountsRpcError',
            status,
          },
        ]) {
          assert.deepEqual(
            await getLeaderboardCategoryViewCountsWithStatus({
              client: makeClient({ data: null, error: misleadingError }),
            }),
            { counts: {}, degraded: true },
            `expected degraded: true for resolved error.status=${String(status)}`
          );

          assert.deepEqual(
            await getLeaderboardCategoryViewCountsWithStatus({
              client: {
                rpc: async () => {
                  throw misleadingError;
                },
              },
            }),
            { counts: {}, degraded: true },
            `expected degraded: true for rejected error.status=${String(status)}`
          );
        }

        // Outage status on response envelope paired with misleading missing-RPC codes.
        for (const misleadingError of [
          {
            code: '42883',
            status: 404,
            message: 'function does not exist',
          },
          {
            code: '42501',
            message:
              'permission denied for function get_most_viewed_categories',
          },
          {
            status: 404,
            message: 'Not Found',
          },
          {
            name: 'MissingCategoryViewCountsRpcError',
          },
        ]) {
          assert.deepEqual(
            await getLeaderboardCategoryViewCountsWithStatus({
              client: makeClient({
                data: null,
                status,
                error: misleadingError,
              }),
            }),
            { counts: {}, degraded: true },
            `expected degraded: true for envelope status=${String(status)}`
          );
        }
      } finally {
        console.error = origError;
      }
      assert.equal(
        warnCalls.filter((line) => line.includes('42501')).length,
        0,
        `outage status=${String(status)} must never trigger fail-open 42501 warn`
      );
    }

    // Non-plain error objects (Date, RegExp, Map, Set, Array, non-Error class),
    // own __proto__, throwing ownKeys Proxy, and malformed error.code values.
    const throwingErrorOwnKeys = new Proxy(
      { code: '42883', message: 'function does not exist' },
      {
        ownKeys() {
          throw new Error('error ownKeys boom');
        },
      }
    );

    const nonPlainOrMalformedErrors: unknown[] = [
      Object.assign(new Date(), {
        code: '42883',
        status: 404,
        message: 'Could not find the function',
      }),
      Object.assign(/42883/, {
        code: '42883',
        status: 404,
        message: 'Could not find the function',
      }),
      Object.assign(new Map(), {
        code: '42883',
        status: 404,
        message: 'Could not find the function',
      }),
      Object.assign(new Set(), {
        code: '42883',
        status: 404,
        message: 'Could not find the function',
      }),
      Object.assign([], {
        code: '42883',
        status: 404,
        message: 'Could not find the function',
      }),
      new CustomNonError(),
      withOwnProto({
        code: '42883',
        message: 'Could not find the function',
      }),
      withOwnProto({
        name: 'MissingCategoryViewCountsRpcError',
      }),
      withOwnProto(
        Object.assign(
          new Error('function rate.get_most_viewed_categories does not exist'),
          { code: '42883' }
        )
      ),
      throwingErrorOwnKeys,
      {
        code: 42883,
        status: 404,
        message: 'Could not find the function',
      },
      {
        code: '42883\n',
        status: 404,
        message: 'Could not find the function',
      },
      {
        code: '42883\uD800',
        status: 404,
        message: 'Could not find the function',
      },
      'Could not find the function rate.get_most_viewed_categories',
      404,
      true,
    ];

    for (const badErr of nonPlainOrMalformedErrors) {
      assert.deepEqual(
        await getLeaderboardCategoryViewCountsWithStatus({
          client: makeClient({ data: null, error: badErr }),
        }),
        { counts: {}, degraded: true }
      );
      assert.deepEqual(
        await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () => {
              throw badErr;
            },
          },
        }),
        { counts: {}, degraded: true }
      );
    }

    // Legitimate missing-RPC errors (plain, Object.create(null), and Error instance) remain degraded: false.
    const nullProtoMissingErr = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        code: 'PGRST202',
        message: 'Could not find the function in schema cache',
      }
    );
    const errorInstanceMissingErr = Object.assign(
      new Error('function rate.get_most_viewed_categories does not exist'),
      { code: '42883', status: 404 }
    );
    const permissionDenied403 = {
      code: '42501',
      status: 403,
      message: 'permission denied for function get_most_viewed_categories',
    };

    for (const validMissingErr of [
      nullProtoMissingErr,
      errorInstanceMissingErr,
      permissionDenied403,
      { status: '404', message: 'Not Found' },
    ]) {
      assert.deepEqual(
        await getLeaderboardCategoryViewCountsWithStatus({
          client: makeClient({
            data: null,
            status: 404,
            error: validMissingErr,
          }),
        }),
        { counts: {}, degraded: false }
      );
    }
  });

  it('prevents 204, 205, 401, 403, 429, 503, and missing-RPC 404 fetch responses from poisoning withRateDataCache', async () => {
    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;
    const origFetch = globalThis.fetch;

    const dataCache = new Map<string, unknown>();
    type Mode =
      | '204'
      | '205'
      | '401_empty'
      | '403_empty'
      | '404_missing'
      | '429_missing_code'
      | '503_missing_code'
      | '200_ok';
    let mode: Mode = '204';
    let fetchCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (!url.includes('/rest/v1/rpc/get_most_viewed_categories')) {
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
      fetchCalls += 1;
      if (mode === '204') {
        return new Response(null, { status: 204 });
      }
      if (mode === '205') {
        return new Response(null, { status: 205 });
      }
      if (mode === '401_empty') {
        return new Response(JSON.stringify([]), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (mode === '403_empty') {
        return new Response(JSON.stringify([]), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (mode === '404_missing') {
        return new Response(
          JSON.stringify({
            code: 'PGRST202',
            message: 'Could not find the function in schema cache',
          }),
          {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (mode === '429_missing_code') {
        return new Response(
          JSON.stringify({
            code: 'PGRST202',
            message: 'Could not find the function in schema cache',
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (mode === '503_missing_code') {
        return new Response(
          JSON.stringify({
            code: '42501',
            message:
              'permission denied for function get_most_viewed_categories',
          }),
          {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      return new Response(
        JSON.stringify([
          { category_slug: 'smartphones', total_views: '777' },
          { category_slug: 'laptops', total_views: 333 },
        ]),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }) as typeof fetch;

    mod._load = function patchedLoad(req, parent, isMain) {
      if (req === 'react') {
        return {
          ...React,
          cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        };
      }
      if (req === '@/server/rate/cache-tags' || req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache:
            (fn: (...args: unknown[]) => Promise<unknown>, keys: string[]) =>
            async (...args: unknown[]) => {
              const cacheKey = `${keys.join(':')}::${JSON.stringify(args)}`;
              if (dataCache.has(cacheKey)) {
                return dataCache.get(cacheKey);
              }
              const val = await fn(...args);
              dataCache.set(cacheKey, val);
              return val;
            },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const freshRowsMod = await import(
        '../leaderboard-rows?test5282cache=1' as '@/server/rate/leaderboard-rows'
      );

      await withEnv(
        {
          NEXT_PHASE: undefined,
          NEXT_PUBLIC_SUPABASE_URL: 'https://wave141-5282.supabase.test',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
          SUPABASE_URL: undefined,
          SUPABASE_ANON_KEY: undefined,
        },
        async () => {
          for (const failMode of [
            '204',
            '205',
            '401_empty',
            '403_empty',
            '429_missing_code',
            '503_missing_code',
          ] as const) {
            mode = failMode;
            const res =
              await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
                days: 30,
                limit: 25,
              });
            assert.deepEqual(
              res,
              { counts: {}, degraded: true },
              `expected degraded: true for HTTP mode ${failMode}`
            );
            assert.equal(
              dataCache.size,
              0,
              `HTTP mode ${failMode} must not poison withRateDataCache`
            );
          }

          // Pre-rollout 404 PGRST202 stays degraded: false and still does not poison Data Cache.
          mode = '404_missing';
          const missingRes =
            await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
              days: 30,
              limit: 25,
            });
          assert.deepEqual(missingRes, { counts: {}, degraded: false });
          assert.equal(
            dataCache.size,
            0,
            '404 missing RPC must not poison withRateDataCache'
          );

          // Recovery populates Data Cache cleanly.
          mode = '200_ok';
          const okRes =
            await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
              days: 30,
              limit: 25,
            });
          assert.deepEqual(okRes, {
            counts: { smartphones: 777, laptops: 333 },
            degraded: false,
          });
          assert.equal(dataCache.size, 1);
          const callsAfterOk = fetchCalls;

          // Cached hit serves without extra RPC fetch.
          const cachedRes =
            await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
              days: 30,
              limit: 25,
            });
          assert.deepEqual(cachedRes, {
            counts: { smartphones: 777, laptops: 333 },
            degraded: false,
          });
          assert.equal(fetchCalls, callsAfterOk);
        }
      );
    } finally {
      mod._load = origLoad;
      globalThis.fetch = origFetch;
    }
  });

  it('prevents errorless non-2xx statuses, throwing getters, and malformed envelopes from poisoning withRateDataCache via getRateClient', async () => {
    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;

    const dataCache = new Map<string, unknown>();
    let nextEnvelope: unknown = { data: [], error: null, status: 404 };
    let rpcCalls = 0;

    mod._load = function patchedLoad(req, parent, isMain) {
      if (req === 'react') {
        return {
          ...React,
          cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        };
      }
      if (req === '@/server/rate') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getRateClient: () => ({
            rpc: async () => {
              rpcCalls += 1;
              return nextEnvelope;
            },
          }),
        };
      }
      if (req === '@/server/rate/cache-tags' || req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache:
            (fn: (...args: unknown[]) => Promise<unknown>, keys: string[]) =>
            async (...args: unknown[]) => {
              const cacheKey = `${keys.join(':')}::${JSON.stringify(args)}`;
              if (dataCache.has(cacheKey)) {
                return dataCache.get(cacheKey);
              }
              const val = await fn(...args);
              dataCache.set(cacheKey, val);
              return val;
            },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const freshRowsMod = await import(
        '../leaderboard-rows?test5282cacheClient=1' as '@/server/rate/leaderboard-rows'
      );

      const throwingStatusEnvelope = { data: [], error: null };
      Object.defineProperty(throwingStatusEnvelope, 'status', {
        enumerable: true,
        get() {
          throw new Error('status getter boom');
        },
      });

      for (const badEnvelope of [
        { data: [], error: null, status: 0 },
        { data: [], error: null, status: -0 },
        { data: [], error: null, status: 100 },
        { data: [], error: null, status: 204 },
        { data: [], error: null, status: 205 },
        { data: [], error: null, status: 302 },
        { data: [], error: null, status: 401 },
        { data: [], error: null, status: 403 },
        { data: [], error: null, status: 404 },
        { data: [], error: null, status: 429 },
        { data: [], error: null, status: 503 },
        { data: [], error: null, status: '503' },
        {},
        withOwnProto({ data: [], error: null }),
        throwingStatusEnvelope,
        {
          data: new SubArray({ category_slug: 'smartphones', total_views: 5 }),
          error: null,
        },
      ]) {
        nextEnvelope = badEnvelope;
        const res =
          await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
            days: 30,
            limit: 15,
          });
        assert.deepEqual(res, { counts: {}, degraded: true });
        assert.equal(dataCache.size, 0);
      }

      nextEnvelope = {
        data: [{ category_slug: 'smartphones', total_views: 512 }],
        error: null,
        status: 200,
      };
      const recovered =
        await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
          days: 30,
          limit: 15,
        });
      assert.deepEqual(recovered, {
        counts: { smartphones: 512 },
        degraded: false,
      });
      assert.equal(dataCache.size, 1);
      const callsAfterRecover = rpcCalls;

      const cached =
        await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
          days: 30,
          limit: 15,
        });
      assert.deepEqual(cached, {
        counts: { smartphones: 512 },
        degraded: false,
      });
      assert.equal(rpcCalls, callsAfterRecover);
    } finally {
      mod._load = origLoad;
    }
  });
});
