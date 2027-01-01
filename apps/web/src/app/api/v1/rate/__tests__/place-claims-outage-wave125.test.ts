import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  validatePlaceClaimPostgrestEnvelope,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import { isSchemaUnavailableError } from '@/server/rate/place-photos';
import {
  GET as getAdminClaims,
  PATCH as patchAdminClaim,
} from '../admin/place-claims/route';
import {
  GET as getPlaceClaim,
  PATCH as patchPlaceClaim,
  POST as postPlaceClaim,
} from '../places/[id]/claim/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115065';
const ITEM_ID = '99999999-9999-4999-8999-999999995065';
const CLAIM_ID = '66666666-6666-4666-8666-666666665065';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5065';
const ADMIN_SECRET = 'test-place-claims-wave125-secret-5065';
const FIXED_ISO = '2026-12-26T08:00:00.000Z';
const DNS_TOKEN = 'wave125dnstoken0123456789abcdef';
const DNS_TOKEN_HASH = createHash('sha256').update(DNS_TOKEN).digest('hex');

interface QueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update';
  readonly callIndex: number;
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
}

function makeMockClient(
  handler: (ctx: QueryContext) => unknown
): PlaceClaimsAdminClient {
  const counts = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' = 'select';
          const eqFilters = new Map<string, unknown>();

          const runHandler = (terminal: 'single' | 'maybeSingle' | 'then') => {
            const key = `${table}:${op}`;
            const callIndex = (counts.get(key) ?? 0) + 1;
            counts.set(key, callIndex);
            return handler({
              table,
              op,
              callIndex,
              eqFilters,
              terminal,
            });
          };

          const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
            try {
              return Promise.resolve(runHandler(terminal));
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            insert: () => {
              op = 'insert';
              return builder;
            },
            update: () => {
              op = 'update';
              return builder;
            },
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            neq: () => builder,
            in: () => builder,
            is: () => builder,
            order: () => builder,
            limit: () => builder,
            single: () => exec('single'),
            maybeSingle: () => exec('maybeSingle'),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => {
              try {
                const value = runHandler('then');
                return Promise.resolve().then(() =>
                  onFulfilled ? onFulfilled(value) : value
                );
              } catch (err) {
                return Promise.reject(err).then(onFulfilled, onRejected);
              }
            },
          };
          return builder;
        },
      };
    },
  } as unknown as PlaceClaimsAdminClient;
}

function makeUserRateClient(handler: (ctx: QueryContext) => unknown) {
  return makeMockClient(handler).schema('rate');
}

function makeAuthStub(userRateClient: unknown = {}) {
  return async () => ({
    ok: true as const,
    userId: USER_ID,
    email: 'owner@phohanoi.vn',
    user: { id: USER_ID, email: 'owner@phohanoi.vn' } as never,
    rateClient: userRateClient as never,
  });
}

function makeThrowingProp(key: string): Record<string, unknown> {
  const obj: Record<string, unknown> = { data: [], error: null, status: 200 };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return obj;
}

function makeRevokedEnvelopeProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeRevokedDataProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ id: CLAIM_ID }, {});
  revoke();
  return proxy;
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cc = res.headers.get('cache-control') ?? '';
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${cc}"`
  );
}

const TRANSIENT_OUTAGE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly makeEnvelope: (expectArray: boolean) => unknown;
}> = [
  {
    label: 'error-less 502',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 502,
    }),
  },
  {
    label: 'error-less 503',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 503,
    }),
  },
  {
    label: 'error-less 504',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 504,
    }),
  },
  {
    label: 'error-less 429',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 429,
    }),
  },
  {
    label: 'error-less 204',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 204,
    }),
  },
  {
    label: 'error-less status 0',
    makeEnvelope: (arr) => ({ data: arr ? [] : null, error: null, status: 0 }),
  },
  {
    label: 'string status "503"',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: '503',
    }),
  },
  {
    label: 'trimmed string status " 204 "',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: ' 204 ',
    }),
  },
  {
    label: 'trimmed string status " 0 "',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: ' 0 ',
    }),
  },
  {
    label: 'status 503 paired with PGRST205',
    makeEnvelope: () => ({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 503,
    }),
  },
  {
    label: 'status 0 paired with 42P01',
    makeEnvelope: () => ({
      data: null,
      error: { code: '42P01', message: 'relation does not exist' },
      status: 0,
    }),
  },
  {
    label: 'status 204 paired with PGRST205',
    makeEnvelope: () => ({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 204,
    }),
  },
  {
    label: 'status 429 paired with 42P01',
    makeEnvelope: () => ({
      data: null,
      error: { code: '42P01', message: 'relation does not exist' },
      status: 429,
    }),
  },
];

const MALFORMED_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly makeEnvelope: (expectArray: boolean) => unknown;
}> = [
  { label: 'null envelope', makeEnvelope: () => null },
  { label: 'primitive envelope', makeEnvelope: () => '<html>502</html>' },
  { label: 'array envelope', makeEnvelope: () => [] },
  { label: 'empty object envelope', makeEnvelope: () => ({}) },
  {
    label: 'prototype-inherited data/error',
    makeEnvelope: () => Object.create({ data: [], error: null, status: 200 }),
  },
  {
    label: 'throwing status getter',
    makeEnvelope: () => makeThrowingProp('status'),
  },
  {
    label: 'throwing error getter',
    makeEnvelope: () => makeThrowingProp('error'),
  },
  {
    label: 'throwing data getter',
    makeEnvelope: () => makeThrowingProp('data'),
  },
  {
    label: 'throwing count getter',
    makeEnvelope: () => makeThrowingProp('count'),
  },
  {
    label: 'revoked Proxy envelope',
    makeEnvelope: () => makeRevokedEnvelopeProxy(),
  },
  {
    label: 'invalid numeric status 999',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: 999,
    }),
  },
  {
    label: 'invalid string status',
    makeEnvelope: (arr) => ({
      data: arr ? [] : null,
      error: null,
      status: '503 Bad Gateway',
    }),
  },
  {
    label: 'missing data field on 200',
    makeEnvelope: () => ({ error: null, status: 200 }),
  },
  {
    label: 'wrong data shape',
    makeEnvelope: (arr) => ({
      data: arr ? { id: CLAIM_ID } : [{ id: CLAIM_ID }],
      error: null,
      status: 200,
    }),
  },
  {
    label: 'HTML string data on 200',
    makeEnvelope: () => ({
      data: '<html>502 Bad Gateway</html>',
      error: null,
      status: 200,
    }),
  },
  {
    label: 'revoked Proxy data on 200',
    makeEnvelope: () => ({
      data: makeRevokedDataProxy(),
      error: null,
      status: 200,
    }),
  },
];

const GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: Record<string, unknown>;
}> = [
  {
    label: 'PGRST205 with status 404',
    envelope: {
      data: null,
      error: {
        code: 'PGRST205',
        message: "Could not find the table 'rate.business_claims'",
      },
      status: 404,
    },
  },
  {
    label: '42P01 with status 400',
    envelope: {
      data: null,
      error: {
        code: '42P01',
        message: 'relation "rate.business_claims" does not exist',
      },
      status: 400,
    },
  },
  {
    label: 'PGRST205 without status',
    envelope: {
      data: null,
      error: {
        code: 'PGRST205',
        message: "Could not find the table 'rate.business_claims'",
      },
    },
  },
];

function makeHealthyClaimRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: CLAIM_ID,
    item_id: ITEM_ID,
    merchant_id: null,
    claimant_user_id: USER_ID,
    business_email: 'owner@phohanoi.vn',
    verification_method: 'dns_txt',
    verification_token_hash: DNS_TOKEN_HASH,
    status: 'pending',
    verified_at: null,
    revoked_at: null,
    reviewed_by: null,
    metadata: {
      place_id: PLACE_ID,
      website_host: 'phohanoi.vn',
      dns_txt_host: 'phohanoi.vn',
    },
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

describe('validatePlaceClaimPostgrestEnvelope (DOS/Rate#5065)', () => {
  it('accepts valid array, single, null, and void-write envelopes', () => {
    const arrRes = validatePlaceClaimPostgrestEnvelope(
      { data: [{ id: CLAIM_ID }], error: null, count: 1, status: 200 },
      { expectArray: true }
    );
    assert.equal(arrRes.ok, true);
    if (arrRes.ok) {
      assert.equal(arrRes.data.length, 1);
      assert.equal(arrRes.count, 1);
      assert.equal(arrRes.status, 200);
    }

    const singleNull = validatePlaceClaimPostgrestEnvelope(
      { data: null, error: null, status: '200' },
      { expectArray: false }
    );
    assert.equal(singleNull.ok, true);
    if (singleNull.ok) {
      assert.equal(singleNull.data, null);
      assert.equal(singleNull.status, 200);
    }

    const omittedStatus = validatePlaceClaimPostgrestEnvelope(
      { data: { master_id: PLACE_ID }, error: null },
      { expectArray: false }
    );
    assert.equal(omittedStatus.ok, true);

    const voidWrite204 = validatePlaceClaimPostgrestEnvelope(
      { data: null, error: null, status: 204 },
      { expectArray: null }
    );
    assert.equal(voidWrite204.ok, true);
    if (voidWrite204.ok) {
      assert.equal(voidWrite204.status, 204);
    }
  });

  it('rejects status 0, 204 on reads/returning, 429, >= 500, error-less >= 400, and malformed/throwing envelopes', () => {
    const networkErr = {
      message: 'TypeError: fetch failed',
      details: 'ECONNRESET',
      code: '',
    };
    const status0WithErr = validatePlaceClaimPostgrestEnvelope(
      { data: null, error: networkErr, status: 0 },
      { expectArray: false }
    );
    assert.equal(status0WithErr.ok, false);
    if (!status0WithErr.ok) {
      assert.equal(status0WithErr.status, 0);
      assert.equal(status0WithErr.malformed, false);
      assert.strictEqual(status0WithErr.error, networkErr);
    }

    const errorless404 = validatePlaceClaimPostgrestEnvelope(
      { data: null, error: null, status: 404 },
      { expectArray: false }
    );
    assert.equal(errorless404.ok, false);
    if (!errorless404.ok) {
      assert.equal(errorless404.status, 404);
      assert.equal(isSchemaUnavailableError(errorless404.error), false);
    }

    for (const tc of TRANSIENT_OUTAGE_ENVELOPES) {
      for (const expectArray of [true, false] as const) {
        const res = validatePlaceClaimPostgrestEnvelope(
          tc.makeEnvelope(expectArray),
          { expectArray } as { expectArray: true }
        );
        assert.equal(
          res.ok,
          false,
          `${tc.label} (expectArray=${String(expectArray)}) must fail`
        );
        if (!res.ok) {
          assert.equal(
            isSchemaUnavailableError(res.error),
            false,
            `${tc.label} must not look like schema_unavailable`
          );
        }
      }
    }

    for (const tc of MALFORMED_ENVELOPES) {
      for (const expectArray of [true, false] as const) {
        const res = validatePlaceClaimPostgrestEnvelope(
          tc.makeEnvelope(expectArray),
          { expectArray } as { expectArray: true }
        );
        assert.equal(
          res.ok,
          false,
          `${tc.label} (expectArray=${String(expectArray)}) must fail`
        );
        if (!res.ok) {
          assert.equal(
            res.malformed,
            true,
            `${tc.label} must be flagged malformed`
          );
        }
      }
    }
  });
});

describe('Wave 125 place-claims outage propagation (DOS/Rate#5065)', () => {
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
  });

  afterEach(() => {
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
    if (prevModSecret === undefined) {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    } else {
      process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
    }
  });

  it('returns HTTP 503 (never 200 []) on GET /admin/place-claims for transient outages and malformed/throwing envelopes', async () => {
    const cases = [...TRANSIENT_OUTAGE_ENVELOPES, ...MALFORMED_ENVELOPES];
    for (const tc of cases) {
      setPlaceClaimsTestOverrides({
        adminClient: makeMockClient(() => tc.makeEnvelope(true)),
      });

      const res = await getAdminClaims(
        new NextRequest(
          'http://localhost/api/v1/rate/admin/place-claims?status=pending',
          { headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET } }
        )
      );
      assert.equal(
        res.status,
        503,
        `GET /admin/place-claims (${tc.label}): expected 503`
      );
      assertPrivateNoStore(res, `GET /admin/place-claims (${tc.label})`);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUERY_FAILED');
    }
  });

  it('preserves fail-open HTTP 200 empty list on GET /admin/place-claims for genuine schema_unavailable', async () => {
    for (const tc of GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES) {
      setPlaceClaimsTestOverrides({
        adminClient: makeMockClient(() => tc.envelope),
      });

      const res = await getAdminClaims(
        new NextRequest(
          'http://localhost/api/v1/rate/admin/place-claims?status=pending',
          { headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET } }
        )
      );
      assert.equal(
        res.status,
        200,
        `GET /admin/place-claims (${tc.label}): expected 200 fail-open`
      );
      assertPrivateNoStore(res, `GET /admin/place-claims (${tc.label})`);
      const body = (await res.json()) as {
        ok: boolean;
        data: { claims: unknown[] };
      };
      assert.equal(body.ok, true);
      assert.deepEqual(body.data.claims, []);
    }
  });

  it('returns HTTP 503 (never 404 or 200 unclaimed) on GET /places/[id]/claim across all read stages for outages and malformed envelopes', async () => {
    const stages = [
      'place_details',
      'master_products',
      'business_subscriptions',
      'user_business_claims',
      'admin_fallback_my_claim',
      'admin_verified_claims',
    ] as const;

    const failureCases = [
      ...TRANSIENT_OUTAGE_ENVELOPES,
      ...MALFORMED_ENVELOPES,
    ];

    for (const stage of stages) {
      const expectArray =
        stage === 'user_business_claims' ||
        stage === 'admin_fallback_my_claim' ||
        stage === 'admin_verified_claims';

      for (const tc of failureCases) {
        const readClient = makeMockClient(({ table }) => {
          if (table === 'place_details') {
            if (stage === 'place_details') {
              return tc.makeEnvelope(expectArray);
            }
            return {
              data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
              error: null,
              status: 200,
            };
          }
          if (table === 'master_products') {
            if (stage === 'master_products') {
              return tc.makeEnvelope(expectArray);
            }
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          if (table === 'business_subscriptions') {
            if (stage === 'business_subscriptions') {
              return tc.makeEnvelope(expectArray);
            }
            return { data: null, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });

        const adminClient = makeMockClient(({ table, callIndex }) => {
          if (table === 'business_claims') {
            if (stage === 'admin_fallback_my_claim' && callIndex === 1) {
              return tc.makeEnvelope(true);
            }
            if (stage === 'admin_verified_claims') {
              return tc.makeEnvelope(true);
            }
          }
          return { data: [], error: null, status: 200 };
        });

        const userRateClient =
          stage === 'user_business_claims'
            ? makeUserRateClient(() => tc.makeEnvelope(true))
            : stage === 'admin_fallback_my_claim'
              ? {}
              : makeUserRateClient(() => ({
                  data: [],
                  error: null,
                  status: 200,
                }));

        const needsAuth =
          stage === 'user_business_claims' ||
          stage === 'admin_fallback_my_claim';

        setPlaceClaimsTestOverrides({
          readClient,
          adminClient,
          authenticate: makeAuthStub(userRateClient),
        });

        const res = await getPlaceClaim(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
            needsAuth
              ? { headers: { Authorization: 'Bearer valid-user-token' } }
              : undefined
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(
          res.status,
          503,
          `GET /places/[id]/claim stage=${stage} (${tc.label}): expected 503`
        );
        assertPrivateNoStore(
          res,
          `GET /places/[id]/claim ${stage} ${tc.label}`
        );
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    }
  });

  it('preserves genuine 404 and genuine schema_unavailable fail-open 200 on GET /places/[id]/claim', async () => {
    // Genuine 404 when place_details returns healthy 200 with null data
    setPlaceClaimsTestOverrides({
      readClient: makeMockClient(() => ({
        data: null,
        error: null,
        status: 200,
      })),
      adminClient: null,
    });
    const notFoundRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(notFoundRes.status, 404);
    assertPrivateNoStore(notFoundRes, 'GET genuine 404');
    assert.equal(
      ((await notFoundRes.json()) as { code: string }).code,
      'PLACE_NOT_FOUND'
    );

    // Genuine schema_unavailable on place_details -> fail-open 200
    for (const tc of GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES) {
      setPlaceClaimsTestOverrides({
        readClient: makeMockClient(() => tc.envelope),
        adminClient: null,
      });
      const schemaPlaceRes = await getPlaceClaim(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(
        schemaPlaceRes.status,
        200,
        `GET place_details ${tc.label}: expected fail-open 200`
      );
      assertPrivateNoStore(schemaPlaceRes, `GET place_details ${tc.label}`);
      const json = (await schemaPlaceRes.json()) as {
        ok: boolean;
        data: { has_verified_owner: boolean; my_claim: unknown };
      };
      assert.equal(json.ok, true);
      assert.equal(json.data.has_verified_owner, false);
      assert.equal(json.data.my_claim, null);
    }

    // Genuine schema_unavailable on user-scoped business_claims -> fail-open 200 keeping website_host
    for (const tc of GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES) {
      setPlaceClaimsTestOverrides({
        readClient: makeMockClient(({ table }) => {
          if (table === 'place_details') {
            return {
              data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
              error: null,
              status: 200,
            };
          }
          if (table === 'master_products') {
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          return tc.envelope;
        }),
        adminClient: makeMockClient(() => tc.envelope),
        authenticate: makeAuthStub(makeUserRateClient(() => tc.envelope)),
      });
      const schemaClaimsRes = await getPlaceClaim(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
          { headers: { Authorization: 'Bearer valid-user-token' } }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(
        schemaClaimsRes.status,
        200,
        `GET business_claims ${tc.label}: expected fail-open 200`
      );
      assertPrivateNoStore(schemaClaimsRes, `GET business_claims ${tc.label}`);
      const json = (await schemaClaimsRes.json()) as {
        ok: boolean;
        data: {
          has_verified_owner: boolean;
          website_host: string | null;
          my_claim: unknown;
        };
      };
      assert.equal(json.ok, true);
      assert.equal(json.data.has_verified_owner, false);
      assert.equal(json.data.website_host, 'phohanoi.vn');
      assert.equal(json.data.my_claim, null);
    }
  });

  it('propagates 503 QUERY_FAILED on POST /places/[id]/claim outages and preserves 503 schema_unavailable on missing tables', async () => {
    const stages = [
      'place_details',
      'master_products',
      'verified_check',
      'pending_check',
      'insert',
    ] as const;

    const sampleOutages = [
      { label: 'error-less 503', status: 503 },
      { label: 'error-less 204', status: 204 },
      { label: 'error-less 0', status: 0 },
      { label: 'error-less 429', status: 429 },
    ] as const;

    for (const stage of stages) {
      for (const outage of sampleOutages) {
        resetPlaceClaimsRateLimitersForTests();
        setPlaceClaimsTestOverrides({
          adminClient: makeMockClient(({ table, op, callIndex }) => {
            if (table === 'place_details') {
              if (stage === 'place_details') {
                return { data: null, error: null, status: outage.status };
              }
              return {
                data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
                error: null,
                status: 200,
              };
            }
            if (table === 'master_products') {
              if (stage === 'master_products') {
                return { data: null, error: null, status: outage.status };
              }
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (table === 'business_claims' && op === 'select') {
              if (stage === 'verified_check' && callIndex === 1) {
                return { data: [], error: null, status: outage.status };
              }
              if (stage === 'pending_check' && callIndex === 2) {
                return { data: [], error: null, status: outage.status };
              }
              return { data: [], error: null, status: 200 };
            }
            if (table === 'business_claims' && op === 'insert') {
              return { data: null, error: null, status: outage.status };
            }
            return { data: null, error: null, status: 200 };
          }),
          authenticate: makeAuthStub(),
        });

        const res = await postPlaceClaim(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'POST',
              headers: {
                Authorization: 'Bearer valid-user-token',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                verification_method: 'manual_docs',
                business_email: 'owner@phohanoi.vn',
              }),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(
          res.status,
          503,
          `POST /places/[id]/claim stage=${stage} (${outage.label})`
        );
        assertPrivateNoStore(res, `POST ${stage} ${outage.label}`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    }

    // Genuine schema_unavailable on POST mutation still returns 503 schema_unavailable
    resetPlaceClaimsRateLimitersForTests();
    setPlaceClaimsTestOverrides({
      adminClient: makeMockClient(({ table }) => {
        if (table === 'place_details') {
          return {
            data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
            error: null,
            status: 200,
          };
        }
        if (table === 'master_products') {
          return { data: { item_id: ITEM_ID }, error: null, status: 200 };
        }
        return GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES[0]!.envelope;
      }),
      authenticate: makeAuthStub(),
    });
    const schemaPostRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'manual_docs',
          business_email: 'owner@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(schemaPostRes.status, 503);
    assertPrivateNoStore(schemaPostRes, 'POST schema_unavailable');
    assert.equal(
      ((await schemaPostRes.json()) as { code: string }).code,
      'schema_unavailable'
    );
  });

  it('propagates 503 QUERY_FAILED on PATCH /places/[id]/claim (DNS TXT) outages instead of 404/409 and preserves 503 schema_unavailable', async () => {
    const stages = ['pending_fetch', 'verified_check', 'update'] as const;
    const outagePayloads = [
      {
        label: 'error-less 503',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 503,
        }),
      },
      {
        label: 'error-less 204',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 204,
        }),
      },
      {
        label: 'error-less 0',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 0,
        }),
      },
      { label: 'throwing getter', make: () => makeThrowingProp('data') },
    ] as const;

    for (const stage of stages) {
      for (const outage of outagePayloads) {
        let updateCalled = false;
        resetPlaceClaimsRateLimitersForTests();
        setPlaceClaimsTestOverrides({
          adminClient: makeMockClient(({ table, op, callIndex }) => {
            if (table === 'place_details') {
              return {
                data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
                error: null,
                status: 200,
              };
            }
            if (table === 'master_products') {
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (table === 'business_claims' && op === 'select') {
              if (callIndex === 1) {
                if (stage === 'pending_fetch') return outage.make(true);
                return {
                  data: [makeHealthyClaimRow()],
                  error: null,
                  status: 200,
                };
              }
              if (stage === 'verified_check') return outage.make(true);
              return { data: [], error: null, status: 200 };
            }
            if (table === 'merchants' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'business_claims' && op === 'update') {
              updateCalled = true;
              return outage.make(false);
            }
            return { data: null, error: null, status: 200 };
          }),
          authenticate: makeAuthStub(),
          resolveTxt: async () => [[`rate-verify=${DNS_TOKEN}`]],
        });

        const res = await patchPlaceClaim(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'PATCH',
              headers: { Authorization: 'Bearer valid-user-token' },
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(
          res.status,
          503,
          `PATCH /places/[id]/claim stage=${stage} (${outage.label})`
        );
        if (stage === 'update') {
          assert.equal(
            updateCalled,
            true,
            `PATCH /places/[id]/claim stage=update (${outage.label}) must reach update`
          );
        }
        assertPrivateNoStore(res, `PATCH /places/[id]/claim ${stage}`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    }

    // Genuine schema_unavailable on PATCH self-verify -> 503 schema_unavailable
    resetPlaceClaimsRateLimitersForTests();
    setPlaceClaimsTestOverrides({
      adminClient: makeMockClient(({ table }) => {
        if (table === 'place_details') {
          return {
            data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
            error: null,
            status: 200,
          };
        }
        if (table === 'master_products') {
          return { data: { item_id: ITEM_ID }, error: null, status: 200 };
        }
        return GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES[1]!.envelope;
      }),
      authenticate: makeAuthStub(),
    });
    const schemaPatchRes = await patchPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer valid-user-token' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(schemaPatchRes.status, 503);
    assertPrivateNoStore(
      schemaPatchRes,
      'PATCH self-verify schema_unavailable'
    );
    assert.equal(
      ((await schemaPatchRes.json()) as { code: string }).code,
      'schema_unavailable'
    );
  });

  it('propagates 503 QUERY_FAILED on PATCH /admin/place-claims outages (including dns_txt place_details lookup) and preserves 503 schema_unavailable', async () => {
    const stages = [
      'fetch',
      'conflict_check',
      'place_details_dns_fallback',
      'update',
    ] as const;

    const outagePayloads = [
      {
        label: 'error-less 503',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 503,
        }),
      },
      {
        label: 'error-less 204',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 204,
        }),
      },
      {
        label: 'error-less 0',
        make: (arr: boolean) => ({
          data: arr ? [] : null,
          error: null,
          status: 0,
        }),
      },
      { label: 'revoked Proxy', make: () => makeRevokedEnvelopeProxy() },
    ] as const;

    for (const stage of stages) {
      for (const outage of outagePayloads) {
        let updateCalled = false;
        setPlaceClaimsTestOverrides({
          adminClient: makeMockClient(({ table, op, callIndex }) => {
            if (table === 'business_claims' && op === 'select') {
              if (callIndex === 1) {
                if (stage === 'fetch') return outage.make(false);
                // Omit dns_txt_host and website_host so admin verify queries place_details
                return {
                  data: makeHealthyClaimRow({
                    metadata: { place_id: PLACE_ID },
                  }),
                  error: null,
                  status: 200,
                };
              }
              if (stage === 'conflict_check') return outage.make(true);
              return { data: [], error: null, status: 200 };
            }
            if (table === 'place_details') {
              if (stage === 'place_details_dns_fallback') {
                return outage.make(false);
              }
              return {
                data: { website: 'https://phohanoi.vn' },
                error: null,
                status: 200,
              };
            }
            if (table === 'merchants' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'business_claims' && op === 'update') {
              updateCalled = true;
              return outage.make(false);
            }
            return { data: null, error: null, status: 200 };
          }),
          resolveTxt: async () => [[`rate-verify=${DNS_TOKEN}`]],
        });

        const res = await patchAdminClaim(
          new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
            method: 'PATCH',
            headers: {
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              claim_id: CLAIM_ID,
              status: 'verified',
              reviewed_by: 'ops-wave125',
            }),
          })
        );
        assert.equal(
          res.status,
          503,
          `PATCH /admin/place-claims stage=${stage} (${outage.label})`
        );
        if (stage === 'update') {
          assert.equal(
            updateCalled,
            true,
            `PATCH /admin/place-claims stage=update (${outage.label}) must reach update`
          );
        }
        assertPrivateNoStore(res, `PATCH /admin/place-claims ${stage}`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'QUERY_FAILED');
      }
    }

    // Genuine schema_unavailable on PATCH /admin/place-claims -> 503 schema_unavailable
    setPlaceClaimsTestOverrides({
      adminClient: makeMockClient(
        () => GENUINE_SCHEMA_UNAVAILABLE_ENVELOPES[0]!.envelope
      ),
    });
    const schemaAdminPatchRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: CLAIM_ID,
          status: 'verified',
        }),
      })
    );
    assert.equal(schemaAdminPatchRes.status, 503);
    assertPrivateNoStore(
      schemaAdminPatchRes,
      'PATCH /admin/place-claims schema_unavailable'
    );
    assert.equal(
      ((await schemaAdminPatchRes.json()) as { code: string }).code,
      'schema_unavailable'
    );
  });
});
