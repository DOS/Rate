import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  ingestExtensionCrowdSignal,
  type CrowdIngestRpcClient,
  type ExtensionCrowdIngestInput,
} from '../extension';
import type * as extensionIngestRoute from '@/app/api/v1/rate/extension/ingest/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/extension/ingest';
const EXPECTED_SANITIZED_FRAGMENT =
  'Extension crowd ingest queue temporarily unavailable.';
const SECRET_LEAK_TOKEN = 'db-internal-secret-host-5919.supabase.local';

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${189 + (octet3 % 50)}.${octet4}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingProp(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

function makeOwnProtoObject(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return obj;
}

function makeValidCrowdInput(
  overrides: Partial<ExtensionCrowdIngestInput> = {}
): ExtensionCrowdIngestInput {
  return {
    platform: 'shopee',
    externalItemId: '987654321',
    externalShopId: '111222',
    url: 'https://shopee.vn/iphone-16-pro-i.111222.987654321',
    title: 'Apple iPhone 16 Pro 128GB',
    price: 25_000_000,
    ratingStar: 4.8,
    ratingCount: 50,
    userConsentOptIn: true,
    ...overrides,
  };
}

function makeValidRoutePayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    platform: 'shopee',
    externalItemId: '987654321',
    externalShopId: '111222',
    url: 'https://shopee.vn/iphone-16-pro-i.111222.987654321',
    title: 'Apple iPhone 16 Pro 128GB',
    selectedVariant: 'Black 128GB',
    price: 25_000_000,
    originalPrice: 27_990_000,
    ratingStar: 4.8,
    ratingCount: 50,
    userConsentOptIn: true,
    ...overrides,
  };
}

function makePostRequest(
  body: Record<string, unknown>,
  ip = nextIp()
): NextRequest {
  return new NextRequest(BASE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

function assertSanitizedUnavailableError(err: unknown, label: string): void {
  assert.ok(
    err instanceof RateDataUnavailableError,
    `${label}: expected RateDataUnavailableError`
  );
  assert.equal(err.name, 'RateDataUnavailableError', label);
  assert.ok(
    err.message.includes(EXPECTED_SANITIZED_FRAGMENT),
    `${label}: expected sanitized message fragment, got "${err.message}"`
  );
  assert.equal(
    err.message.includes(SECRET_LEAK_TOKEN),
    false,
    `${label}: must never leak internal host/secret`
  );
  assert.equal(
    /PGRST|57P0|53300|57014|0800|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|UND_ERR|postgres:\/\//i.test(
      err.message
    ),
    false,
    `${label}: must never embed raw outage error details`
  );
}

function assertQueueErrorResult(
  res: Awaited<ReturnType<typeof ingestExtensionCrowdSignal>>,
  label: string
): void {
  assert.equal(res.accepted, false, `${label}: accepted must be false`);
  assert.equal(
    res.quarantinedForWorker,
    false,
    `${label}: quarantinedForWorker must be false`
  );
  assert.equal(
    res.jobState,
    'queue_error',
    `${label}: jobState must be queue_error`
  );
  assert.equal(res.jobId, null, `${label}: jobId must be null`);
  assert.equal(
    res.reason.includes(SECRET_LEAK_TOKEN),
    false,
    `${label}: reason must never leak secret token`
  );
}

function assertRoute503Invariants(res: Response, label: string): void {
  assert.equal(res.status, 503, `${label}: expected HTTP 503`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '15',
    `${label}: expected RateLimit-Limit: 15`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '15;w=60',
    `${label}: expected RateLimit-Policy: 15;w=60`
  );
  const remaining = Number(res.headers.get('ratelimit-remaining'));
  assert.ok(
    Number.isInteger(remaining) && remaining >= 0 && remaining <= 15,
    `${label}: invalid RateLimit-Remaining (${res.headers.get('ratelimit-remaining')})`
  );
  const reset = Number(res.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= 60,
    `${label}: invalid RateLimit-Reset (${res.headers.get('ratelimit-reset')})`
  );
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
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

/**
 * Loads the REAL `POST /api/v1/rate/extension/ingest` route wired to the REAL
 * `ingestExtensionCrowdSignal` implementation, stubbing only `getRateClient()`
 * at the Supabase RPC boundary.
 */
async function withEndToEndIngestRoute(
  fakeRateClient: unknown,
  fn: (route: typeof extensionIngestRoute) => Promise<void>
): Promise<void> {
  const extensionPath = require.resolve('../extension');
  const routePath = require.resolve('@/app/api/v1/rate/extension/ingest/route');
  const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
  const realServerRate = require('@/server/rate') as Record<string, unknown>;

  const prevExtension = require.cache[extensionPath];
  const prevRoute = require.cache[routePath];
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  delete require.cache[extensionPath];
  delete require.cache[routePath];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://rate-test.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;

  let isolatedExtension: typeof import('../extension') | null = null;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '../../lib/rate-api' || req === '@/lib/rate-api') {
      return {
        ...realRateApi,
        getRateClient: () => fakeRateClient,
      };
    }
    if (req === '@/server/rate' && isolatedExtension) {
      return {
        ...realServerRate,
        ingestExtensionCrowdSignal:
          isolatedExtension.ingestExtensionCrowdSignal,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    isolatedExtension = require(extensionPath) as typeof import('../extension');
    const isolatedRoute = require(routePath) as typeof extensionIngestRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    if (prevExtension) {
      require.cache[extensionPath] = prevExtension;
    } else {
      delete require.cache[extensionPath];
    }
    if (prevRoute) {
      require.cache[routePath] = prevRoute;
    } else {
      delete require.cache[routePath];
    }
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevSupabaseAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupabaseAnonKey;
    }
  }
}

describe('Wave 189: ingestExtensionCrowdSignal transient outage propagation for 503 (DOS/Rate#5919)', () => {
  it('contains zero Unicode en-dash or em-dash characters in modified source and test files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const extensionSrc = readFileSync(join(here, '..', 'extension.ts'), 'utf8');
    const wave143Src = readFileSync(
      join(here, 'extension-envelope-wave143.test.ts'),
      'utf8'
    );
    const wave189Src = readFileSync(
      join(here, 'extension-ingest-unavailable-wave189.test.ts'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]/.test(extensionSrc), false);
    assert.equal(/[\u2013\u2014]/.test(wave143Src), false);
    assert.equal(/[\u2013\u2014]/.test(wave189Src), false);
  });

  describe('1. Transient thrown RPC errors propagate sanitized RateDataUnavailableError', () => {
    it('propagates RateDataUnavailableError for all transient outage codes, names, statuses, network messages, and bounded cause chains without leaking hosts/secrets', async () => {
      const cyclicTransient: Record<string, unknown> = {
        code: 'PGRST002',
        message: `schema cache down at ${SECRET_LEAK_TOKEN}`,
      };
      cyclicTransient.cause = cyclicTransient;

      const depth3Cause = new Error(`outer rpc error ${SECRET_LEAK_TOKEN}`, {
        cause: new Error('depth 1', {
          cause: new Error('depth 2', {
            cause: Object.assign(new Error(`depth 3 ${SECRET_LEAK_TOKEN}`), {
              code: 'ECONNRESET',
            }),
          }),
        }),
      });

      const transientThrows: ReadonlyArray<readonly [string, unknown]> = [
        [
          'RateDataUnavailableError instance with secret host',
          new RateDataUnavailableError('db', {
            message: `postgres://user:pass@${SECRET_LEAK_TOKEN}:5432/rate`,
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError',
          {
            name: 'RateDataUnavailableError',
            message: `unavailable ${SECRET_LEAK_TOKEN}`,
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: `unavailable ${SECRET_LEAK_TOKEN}`,
          }),
        ],
        [
          'PostgREST PGRST000 could not connect to database',
          { code: 'PGRST000', message: `connect failed ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'PostgREST PGRST001 internal connection error',
          { code: 'PGRST001', message: `internal conn ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'PostgREST PGRST002',
          { code: 'PGRST002', message: `schema cache ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'PostgREST PGRST003 connection pool timeout',
          {
            code: 'PGRST003',
            message: `pool acquire timeout ${SECRET_LEAK_TOKEN}`,
          },
        ],
        [
          'Postgres 57P01 admin shutdown',
          { code: '57P01', message: `shutdown ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 57P02 crash shutdown',
          { code: '57P02', message: `crash ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 57P03 cannot connect now',
          { code: '57P03', message: `starting up ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 53300 too many connections',
          { code: '53300', message: `pool exhausted ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 57014 statement timeout',
          { code: '57014', message: `timeout ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 08001 sqlclient unable to establish connection',
          { code: '08001', message: `connect failed ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'Postgres 08006 connection failure',
          { code: '08006', message: `conn failure ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'ECONNRESET error code',
          Object.assign(new Error(`socket closed ${SECRET_LEAK_TOKEN}`), {
            code: 'ECONNRESET',
          }),
        ],
        [
          'ETIMEDOUT error code',
          Object.assign(new Error(`timed out ${SECRET_LEAK_TOKEN}`), {
            code: 'ETIMEDOUT',
          }),
        ],
        [
          'ENOTFOUND error code',
          Object.assign(new Error(`dns fail ${SECRET_LEAK_TOKEN}`), {
            code: 'ENOTFOUND',
          }),
        ],
        [
          'ECONNREFUSED error code',
          Object.assign(new Error(`refused ${SECRET_LEAK_TOKEN}`), {
            code: 'ECONNREFUSED',
          }),
        ],
        [
          'ABORT_ERR error code',
          Object.assign(new Error(`aborted ${SECRET_LEAK_TOKEN}`), {
            code: 'ABORT_ERR',
          }),
        ],
        [
          'UND_ERR_CONNECT_TIMEOUT code',
          Object.assign(new Error(`connect timeout ${SECRET_LEAK_TOKEN}`), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        ],
        [
          'UND_ERR_HEADERS_TIMEOUT code',
          Object.assign(new Error(`headers timeout ${SECRET_LEAK_TOKEN}`), {
            code: 'UND_ERR_HEADERS_TIMEOUT',
          }),
        ],
        [
          'UND_ERR_BODY_TIMEOUT code',
          Object.assign(new Error(`body timeout ${SECRET_LEAK_TOKEN}`), {
            code: 'UND_ERR_BODY_TIMEOUT',
          }),
        ],
        [
          'UND_ERR_SOCKET code',
          Object.assign(new Error(`socket closed ${SECRET_LEAK_TOKEN}`), {
            code: 'UND_ERR_SOCKET',
          }),
        ],
        [
          'AbortError name',
          Object.assign(new Error(`aborted ${SECRET_LEAK_TOKEN}`), {
            name: 'AbortError',
          }),
        ],
        [
          'TimeoutError name',
          Object.assign(new Error(`timeout ${SECRET_LEAK_TOKEN}`), {
            name: 'TimeoutError',
          }),
        ],
        [
          'DOMException AbortError',
          new DOMException(`aborted ${SECRET_LEAK_TOKEN}`, 'AbortError'),
        ],
        [
          'TypeError fetch failed',
          new TypeError(`fetch failed ${SECRET_LEAK_TOKEN}`),
        ],
        [
          'message mentioning ETIMEDOUT',
          new Error(`connect ETIMEDOUT ${SECRET_LEAK_TOKEN}`),
        ],
        [
          'details mentioning fetch failed',
          {
            message: 'upstream error',
            details: `fetch failed at ${SECRET_LEAK_TOKEN}`,
          },
        ],
        [
          'unconfigured Supabase message',
          new Error(`Supabase client not configured for ${SECRET_LEAK_TOKEN}`),
        ],
        [
          'HTTP 502 status on thrown error',
          { status: 502, message: `Bad Gateway ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'HTTP 503 string status on thrown error',
          {
            status: '503',
            message: `Service Unavailable ${SECRET_LEAK_TOKEN}`,
          },
        ],
        [
          'HTTP 504 status on thrown error',
          { status: 504, message: `Gateway Timeout ${SECRET_LEAK_TOKEN}` },
        ],
        [
          'network status 0 with readable message',
          { status: 0, message: `connection dropped ${SECRET_LEAK_TOKEN}` },
        ],
        ['nested depth-3 cause chain', depth3Cause],
        ['cyclic transient cause chain', cyclicTransient],
      ];

      await withQuietConsole(async () => {
        for (const [label, err] of transientThrows) {
          await assert.rejects(
            () =>
              ingestExtensionCrowdSignal(makeValidCrowdInput(), {
                rpc: async () => {
                  throw err;
                },
              }),
            (thrown: unknown) => {
              assertSanitizedUnavailableError(thrown, `async throw: ${label}`);
              return true;
            }
          );
        }

        // Synchronous transient throw also propagates sanitized RateDataUnavailableError.
        await assert.rejects(
          () =>
            ingestExtensionCrowdSignal(makeValidCrowdInput(), {
              rpc: () => {
                throw new TypeError(`fetch failed ${SECRET_LEAK_TOKEN}`);
              },
            }),
          (thrown: unknown) => {
            assertSanitizedUnavailableError(thrown, 'sync throw: fetch failed');
            return true;
          }
        );
      });
    });
  });

  describe('2. Transient non-OK PostgREST envelopes propagate sanitized RateDataUnavailableError', () => {
    it('propagates RateDataUnavailableError on 502/503/504 envelopes and outage-code error envelopes', async () => {
      const transientEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
        [
          'HTTP 502 gateway envelope with null error',
          { data: null, error: null, status: 502 },
        ],
        [
          'HTTP 503 gateway envelope with null error',
          { data: null, error: null, status: 503 },
        ],
        [
          'HTTP 504 gateway envelope with null error',
          { data: null, error: null, status: 504 },
        ],
        [
          'HTTP 503 envelope with generic error payload',
          {
            data: null,
            error: { message: `Service Unavailable ${SECRET_LEAK_TOKEN}` },
            status: 503,
          },
        ],
        [
          'PGRST000 envelope with 503 status',
          {
            data: null,
            error: {
              code: 'PGRST000',
              message: `Database connection error ${SECRET_LEAK_TOKEN}`,
            },
            status: 503,
          },
        ],
        [
          'PGRST001 envelope with 503 status',
          {
            data: null,
            error: {
              code: 'PGRST001',
              message: `Database internal connection failure ${SECRET_LEAK_TOKEN}`,
            },
            status: 503,
          },
        ],
        [
          'PGRST002 envelope with 503 status',
          {
            data: null,
            error: {
              code: 'PGRST002',
              message: `Could not query schema cache ${SECRET_LEAK_TOKEN}`,
            },
            status: 503,
          },
        ],
        [
          'PGRST003 connection-pool timeout envelope with 504 status',
          {
            data: null,
            error: {
              code: 'PGRST003',
              message: `Timed out acquiring connection from connection pool ${SECRET_LEAK_TOKEN}`,
            },
            status: 504,
          },
        ],
        [
          'PGRST003 connection-pool timeout envelope with 503 status',
          {
            data: null,
            error: {
              code: 'PGRST003',
              message: `Timed out acquiring connection from connection pool ${SECRET_LEAK_TOKEN}`,
            },
            status: 503,
          },
        ],
        [
          '57014 statement timeout envelope with 500 status',
          {
            data: null,
            error: {
              code: '57014',
              message: `canceling statement due to timeout ${SECRET_LEAK_TOKEN}`,
            },
            status: 500,
          },
        ],
        [
          '53300 too many connections envelope with omitted status',
          {
            data: null,
            error: {
              code: '53300',
              message: `too many clients ${SECRET_LEAK_TOKEN}`,
            },
          },
        ],
        [
          '57P03 recovery mode envelope with omitted status',
          {
            data: null,
            error: {
              code: '57P03',
              message: `database starting up ${SECRET_LEAK_TOKEN}`,
            },
          },
        ],
        [
          '08006 connection failure envelope',
          {
            data: null,
            error: {
              code: '08006',
              message: `connection broken ${SECRET_LEAK_TOKEN}`,
            },
            status: 500,
          },
        ],
        [
          'error payload carrying fetch failed message',
          {
            data: null,
            error: {
              message: `TypeError: fetch failed (${SECRET_LEAK_TOKEN})`,
            },
          },
        ],
        [
          'error payload carrying status string 503 with omitted envelope status',
          {
            data: null,
            error: {
              status: '503',
              message: `upstream unavailable ${SECRET_LEAK_TOKEN}`,
            },
          },
        ],
        [
          'network status 0 envelope with readable error object',
          {
            data: null,
            error: {
              message: `network connection lost ${SECRET_LEAK_TOKEN}`,
            },
            status: 0,
          },
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, envelope] of transientEnvelopes) {
          await assert.rejects(
            () =>
              ingestExtensionCrowdSignal(makeValidCrowdInput(), {
                rpc: async () =>
                  envelope as Awaited<ReturnType<CrowdIngestRpcClient['rpc']>>,
              }),
            (thrown: unknown) => {
              assertSanitizedUnavailableError(thrown, label);
              return true;
            }
          );
        }
      });
    });
  });

  describe('3. Non-transient, hostile, malformed, and polluted failures stay fail-closed queue_error', () => {
    it('preserves queue_error for invalid clients, 4xx, business SQL/cap errors, hostile errors, deep causes, and prototype pollution', async () => {
      // Invalid or missing rpc method on client -> queue_error
      await withQuietConsole(async () => {
        const invalidClients: ReadonlyArray<readonly [string, unknown]> = [
          ['empty object client', {}],
          ['non-function rpc property', { rpc: 'not-a-fn' }],
          ['revoked Proxy client', makeRevokedProxy({})],
        ];
        for (const [label, client] of invalidClients) {
          const res = await ingestExtensionCrowdSignal(
            makeValidCrowdInput(),
            client as CrowdIngestRpcClient
          );
          assertQueueErrorResult(res, label);
        }

        // Non-transient RPC error envelopes
        const nonTransientEnvelopes: ReadonlyArray<readonly [string, unknown]> =
          [
            [
              'global 120/min rate cap SQL business error (P0001 / 429)',
              {
                data: null,
                error: {
                  code: 'P0001',
                  message: `crowd_verify_global_rate_limit_exceeded ${SECRET_LEAK_TOKEN}`,
                },
                status: 429,
              },
            ],
            [
              'global 120/min rate cap SQL business error (P0001 / omitted status)',
              {
                data: null,
                error: {
                  code: 'P0001',
                  message: 'crowd_verify_global_rate_limit_exceeded',
                },
              },
            ],
            [
              'HTTP 400 with PGRST000 (contradictory 4xx status)',
              {
                data: null,
                error: { code: 'PGRST000', message: 'bad request' },
                status: 400,
              },
            ],
            [
              'HTTP 400 with PGRST001 (contradictory 4xx status)',
              {
                data: null,
                error: { code: 'PGRST001', message: 'bad request' },
                status: 400,
              },
            ],
            [
              'HTTP 400 with PGRST002 (contradictory 4xx status)',
              {
                data: null,
                error: { code: 'PGRST002', message: 'bad request' },
                status: 400,
              },
            ],
            [
              'HTTP 400 with PGRST003 (contradictory 4xx status)',
              {
                data: null,
                error: { code: 'PGRST003', message: 'bad request' },
                status: 400,
              },
            ],
            [
              'HTTP 404 with fetch failed message (contradictory 4xx status)',
              {
                data: null,
                error: { message: 'fetch failed' },
                status: 404,
              },
            ],
            [
              'HTTP 503 with business SQL error 23505',
              {
                data: null,
                error: {
                  code: '23505',
                  message: 'duplicate key value fetch failed',
                },
                status: 503,
              },
            ],
            [
              'HTTP 503 with permission denied 42501',
              {
                data: null,
                error: { code: '42501', message: 'permission denied' },
                status: 503,
              },
            ],
            [
              'HTTP 503 with error.status 400 contradiction',
              {
                data: null,
                error: { status: 400, code: 'PGRST002' },
                status: 503,
              },
            ],
            [
              'HTTP 500 generic non-transient error',
              {
                data: null,
                error: { message: 'internal server error' },
                status: 500,
              },
            ],
            [
              'invalid envelope status 999 with PGRST002',
              {
                data: null,
                error: { code: 'PGRST002', message: 'fetch failed' },
                status: 999,
              },
            ],
            [
              'invalid envelope status -0 with PGRST002',
              {
                data: null,
                error: { code: 'PGRST002', message: 'fetch failed' },
                status: -0,
              },
            ],
            [
              'invalid string envelope status "503" with PGRST002',
              {
                data: null,
                error: { code: 'PGRST002', message: 'Service Unavailable' },
                status: '503',
              },
            ],
            [
              'revoked Proxy error payload with 503 envelope status',
              {
                data: null,
                error: makeRevokedProxy({ code: 'PGRST002' }),
                status: 503,
              },
            ],
            [
              'throwing error getter with 503 envelope status',
              {
                data: null,
                error: makeThrowingProp('code', { message: 'fetch failed' }),
                status: 503,
              },
            ],
            [
              'falsy empty-string error with 503 envelope status',
              { data: null, error: '', status: 503 },
            ],
            [
              'status 0 with empty error object (no readable signal)',
              { data: null, error: {}, status: 0 },
            ],
            ['malformed null envelope', null],
            ['empty object envelope', {}],
            ['missing own data envelope', { error: null, status: 200 }],
          ];

        for (const [label, envelope] of nonTransientEnvelopes) {
          const res = await ingestExtensionCrowdSignal(makeValidCrowdInput(), {
            rpc: async () =>
              envelope as Awaited<ReturnType<CrowdIngestRpcClient['rpc']>>,
          });
          assertQueueErrorResult(res, label);
        }

        // Non-transient, deep, hostile, or primitive throws stay queue_error.
        const depth4Cause = new Error('depth 0', {
          cause: new Error('depth 1', {
            cause: new Error('depth 2', {
              cause: new Error('depth 3', {
                cause: Object.assign(new Error('depth 4'), {
                  code: 'ECONNRESET',
                }),
              }),
            }),
          }),
        });
        const cyclicNonTransient: Record<string, unknown> = {
          message: 'ordinary failure',
        };
        cyclicNonTransient.cause = cyclicNonTransient;

        const nonTransientThrows: ReadonlyArray<readonly [string, unknown]> = [
          ['generic Error', new Error('unexpected business error')],
          [
            'non-transient UND_ERR_INVALID_ARG',
            Object.assign(new Error('invalid arg'), {
              code: 'UND_ERR_INVALID_ARG',
            }),
          ],
          [
            'oversized code > 64 chars with fetch failed message',
            { code: 'X'.repeat(65), message: 'fetch failed' },
          ],
          ['invalid status -0', { status: -0, message: 'fetch failed' }],
          ['invalid status 999', { status: 999, message: 'fetch failed' }],
          [
            'own __proto__ error object',
            makeOwnProtoObject({ code: 'PGRST002', message: 'fetch failed' }),
          ],
          [
            'revoked Proxy error object',
            makeRevokedProxy({ name: 'RateDataUnavailableError' }),
          ],
          [
            'throwing getter on error',
            makeThrowingProp('code', { message: 'fetch failed' }),
          ],
          [
            'hostile revoked Proxy cause behind fetch failed',
            new Error('fetch failed', {
              cause: makeRevokedProxy({ code: 'ECONNRESET' }),
            }),
          ],
          [
            'array cause behind fetch failed',
            new Error('fetch failed', { cause: ['ECONNRESET'] }),
          ],
          [
            'function cause behind fetch failed',
            new Error('fetch failed', { cause: () => 'bad' }),
          ],
          ['depth-4 cause chain exceeds MAX_OUTAGE_CAUSE_DEPTH', depth4Cause],
          ['cyclic non-transient cause chain', cyclicNonTransient],
          ['primitive string throw', 'fetch failed'],
          ['primitive number throw', 503],
          ['array throw', ['PGRST002']],
        ];

        for (const [label, err] of nonTransientThrows) {
          const res = await ingestExtensionCrowdSignal(makeValidCrowdInput(), {
            rpc: async () => {
              throw err;
            },
          });
          assertQueueErrorResult(res, `throw: ${label}`);
        }

        // Synchronous non-transient throw stays queue_error.
        const syncNonTransient = await ingestExtensionCrowdSignal(
          makeValidCrowdInput(),
          {
            rpc: () => {
              throw new Error('sync bug');
            },
          }
        );
        assertQueueErrorResult(syncNonTransient, 'sync non-transient throw');

        // Object.prototype pollution must never spoof a transient outage.
        await withPollutedObjectPrototype(
          {
            name: 'RateDataUnavailableError',
            code: 'PGRST002',
            status: 503,
            message: 'fetch failed',
            cause: { code: 'ECONNRESET' },
          },
          async () => {
            const emptyThrowRes = await ingestExtensionCrowdSignal(
              makeValidCrowdInput(),
              {
                rpc: async () => {
                  throw {};
                },
              }
            );
            assertQueueErrorResult(emptyThrowRes, 'polluted empty throw');

            const ordinaryErrRes = await ingestExtensionCrowdSignal(
              makeValidCrowdInput(),
              {
                rpc: async () => {
                  throw new Error('ordinary error');
                },
              }
            );
            assertQueueErrorResult(
              ordinaryErrRes,
              'polluted ordinary Error throw'
            );

            const emptyEnvelopeErrRes = await ingestExtensionCrowdSignal(
              makeValidCrowdInput(),
              {
                rpc: async () => ({
                  data: null,
                  error: {},
                }),
              }
            );
            assertQueueErrorResult(
              emptyEnvelopeErrRes,
              'polluted empty error envelope'
            );
          }
        );
      });
    });
  });

  describe('4. End-to-end POST /api/v1/rate/extension/ingest 503 SERVICE_UNAVAILABLE vs 200 queue_error', () => {
    it('returns HTTP 503 SERVICE_UNAVAILABLE with no-store, nosniff, and RateLimit-* headers on real transient RPC outages', async () => {
      const e2eOutageCases: ReadonlyArray<
        readonly [string, CrowdIngestRpcClient]
      > = [
        [
          'PostgREST PGRST000 503 connection outage envelope',
          {
            rpc: async () => ({
              data: null,
              error: {
                code: 'PGRST000',
                message: `Could not connect to database (${SECRET_LEAK_TOKEN})`,
              },
              status: 503,
            }),
          },
        ],
        [
          'PostgREST PGRST001 503 internal connection error envelope',
          {
            rpc: async () => ({
              data: null,
              error: {
                code: 'PGRST001',
                message: `Internal database connection error (${SECRET_LEAK_TOKEN})`,
              },
              status: 503,
            }),
          },
        ],
        [
          'PostgREST 503 gateway envelope',
          {
            rpc: async () => ({
              data: null,
              error: {
                code: 'PGRST002',
                message: `Could not query schema cache (${SECRET_LEAK_TOKEN})`,
              },
              status: 503,
            }),
          },
        ],
        [
          'PostgREST PGRST003 504 connection-pool timeout envelope',
          {
            rpc: async () => ({
              data: null,
              error: {
                code: 'PGRST003',
                message: `Timed out acquiring connection from connection pool (${SECRET_LEAK_TOKEN})`,
              },
              status: 504,
            }),
          },
        ],
        [
          'PostgREST 502 gateway envelope with null error',
          {
            rpc: async () => ({
              data: null,
              error: null,
              status: 502,
            }),
          },
        ],
        [
          'PostgREST 504 gateway timeout envelope with null error',
          {
            rpc: async () => ({
              data: null,
              error: null,
              status: 504,
            }),
          },
        ],
        [
          'Postgres 57014 statement timeout envelope',
          {
            rpc: async () => ({
              data: null,
              error: {
                code: '57014',
                message: `statement timeout at ${SECRET_LEAK_TOKEN}`,
              },
              status: 500,
            }),
          },
        ],
        [
          'RPC rejected with ECONNRESET',
          {
            rpc: async () => {
              throw new Error(`ECONNRESET ${SECRET_LEAK_TOKEN}`);
            },
          },
        ],
        [
          'RPC rejected with TypeError fetch failed',
          {
            rpc: async () => {
              throw new TypeError(`fetch failed ${SECRET_LEAK_TOKEN}`);
            },
          },
        ],
        [
          'RPC rejected with UND_ERR_CONNECT_TIMEOUT cause',
          {
            rpc: async () => {
              throw new Error('rpc failed', {
                cause: Object.assign(
                  new Error(`connect timeout ${SECRET_LEAK_TOKEN}`),
                  { code: 'UND_ERR_CONNECT_TIMEOUT' }
                ),
              });
            },
          },
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, rpcClient] of e2eOutageCases) {
          await withEndToEndIngestRoute(rpcClient, async (route) => {
            const res = await route.POST(
              makePostRequest(makeValidRoutePayload())
            );
            assertRoute503Invariants(res, label);
            const rawText = await res.text();
            assert.equal(
              rawText.includes(SECRET_LEAK_TOKEN),
              false,
              `${label}: HTTP 503 body must never leak internal host/secret`
            );
            assert.deepEqual(JSON.parse(rawText), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Extension ingest is temporarily unavailable.',
            });
          });
        }
      });
    });

    it('preserves HTTP 200 with jobState: queue_error on non-transient business SQL/cap errors end-to-end', async () => {
      const nonTransientClient: CrowdIngestRpcClient = {
        rpc: async () => ({
          data: null,
          error: {
            code: 'P0001',
            message: `crowd_verify_global_rate_limit_exceeded ${SECRET_LEAK_TOKEN}`,
          },
          status: 429,
        }),
      };

      await withQuietConsole(async () => {
        await withEndToEndIngestRoute(nonTransientClient, async (route) => {
          const res = await route.POST(
            makePostRequest(makeValidRoutePayload())
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('ratelimit-limit'), '15');
          const rawText = await res.text();
          assert.equal(rawText.includes(SECRET_LEAK_TOKEN), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              accepted: boolean;
              quarantinedForWorker: boolean;
              jobState: string;
              jobId: string | null;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.accepted, false);
          assert.equal(body.data.quarantinedForWorker, false);
          assert.equal(body.data.jobState, 'queue_error');
          assert.equal(body.data.jobId, null);
        });
      });
    });
  });
});
