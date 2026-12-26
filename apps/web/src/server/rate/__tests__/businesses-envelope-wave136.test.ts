import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  isMissingSchemaTableError,
  isRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  createOwnerBusiness,
  getOwnerBusinessWorkspace,
  getPublicBusinessDetailResult,
  isSchemaUnavailableBusinessEnvelopeFailure,
  listPublicBusinesses,
  listPublicBusinessSitemapRows,
  postgrestFailureStatus,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  updateOwnerBusiness,
  validateBusinessPostgrestEnvelope,
  type BusinessesClient,
} from '../businesses';
import {
  isSchemaUnavailableError,
  resetPlacePhotosTestOverrides,
} from '../place-photos';

Object.assign(globalThis, { AsyncLocalStorage });

const FIXED_ISO = '2026-12-26T15:30:00.000Z';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5215';
const BIZ_ID = '11111111-1111-4111-8111-111111115215';

const SAMPLE_BUSINESS_ROW: Record<string, unknown> = {
  id: BIZ_ID,
  slug: 'wave136-biz-vn',
  name: 'Wave 136 Store',
  legal_name: 'Wave 136 Store JSC',
  primary_type: 'seller',
  business_roles: ['seller'],
  country_code: 'VN',
  website_url: 'https://wave136-biz.vn',
  primary_domain: 'wave136-biz.vn',
  additional_domains: [],
  contact_email: 'ops@wave136-biz.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: null,
  description: 'Wave 136 verified business.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const VALID_CREATE_INPUT = {
  name: 'Wave 136 New Shop',
  primary_type: 'seller',
  website_url: 'https://wave136-new-shop.vn',
};

class CustomEnvelope {
  data: unknown;
  error: unknown;
  status: number;
  constructor(data: unknown, status = 200) {
    this.data = data;
    this.error = null;
    this.status = status;
  }
}

class CustomRow {
  id = BIZ_ID;
  slug = 'wave136-biz-vn';
  name = 'Wave 136 Store';
}

interface QueryInvocation {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly callIndex: number;
  readonly isSingle: boolean;
  readonly isMaybeSingle: boolean;
}

function makeMockClient(
  handler: (ctx: QueryInvocation) => unknown
): BusinessesClient {
  const callCounts = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' | 'delete' = 'select';

          const exec = (isSingle: boolean, isMaybeSingle: boolean) => {
            const key = `${table}:${op}`;
            const callIndex = (callCounts.get(key) ?? 0) + 1;
            callCounts.set(key, callIndex);
            try {
              return Promise.resolve(
                handler({
                  table,
                  op,
                  callIndex,
                  isSingle,
                  isMaybeSingle,
                })
              );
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
            delete: () => {
              op = 'delete';
              return builder;
            },
            eq: () => builder,
            neq: () => builder,
            in: () => builder,
            is: () => builder,
            gt: () => builder,
            or: () => builder,
            overlaps: () => builder,
            order: () => builder,
            range: () => exec(false, false),
            limit: () => builder,
            single: () => exec(true, false),
            maybeSingle: () => exec(false, true),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => exec(false, false).then(onFulfilled, onRejected),
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { data: [], error: null, status: 200 },
    {}
  );
  revoke();
  return proxy;
}

function makeSparseArray(): unknown[] {
  const arr: unknown[] = [];
  arr.length = 2;
  arr[1] = { id: BIZ_ID };
  return arr;
}

function makeThrowingElementArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('row element getter exploded');
    },
  });
  return arr;
}

const OUTAGE_503_STATUSES: ReadonlyArray<number | string> = [
  100,
  102,
  205,
  301,
  302,
  304,
  307,
  429,
  502,
  503,
  504,
  520,
  522,
  599,
  '100',
  '102',
  '205',
  '301',
  '302',
  '304',
  '307',
  '429',
  '522',
];

const NON_PLAIN_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: (asArray: boolean) => unknown;
}> = [
  {
    label: 'Date envelope',
    make: (asArray) =>
      Object.assign(new Date(), {
        data: asArray ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'Map envelope',
    make: (asArray) =>
      Object.assign(new Map(), {
        data: asArray ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'RegExp envelope',
    make: (asArray) =>
      Object.assign(/biz/, {
        data: asArray ? [] : null,
        error: null,
        status: 200,
      }),
  },
  {
    label: 'custom class instance envelope',
    make: (asArray) => new CustomEnvelope(asArray ? [] : null, 200),
  },
  {
    label: 'custom-prototype envelope',
    make: (asArray) =>
      Object.setPrototypeOf(
        { data: asArray ? [] : null, error: null, status: 200 },
        { extra: true }
      ),
  },
  {
    label: 'own __proto__ JSON envelope',
    make: (asArray) =>
      JSON.parse(
        `{"__proto__":{"polluted":true},"data":${asArray ? '[]' : 'null'},"error":null,"status":200}`
      ),
  },
  {
    label: 'revoked proxy envelope',
    make: () => makeRevokedProxy(),
  },
];

const NON_PLAIN_ROW_FACTORIES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  { label: 'Date row', make: () => new Date() },
  { label: 'Map row', make: () => new Map() },
  { label: 'RegExp row', make: () => /row/ },
  { label: 'custom class instance row', make: () => new CustomRow() },
  {
    label: 'custom-prototype row',
    make: () => Object.setPrototypeOf({ id: BIZ_ID }, { extra: true }),
  },
  {
    label: 'own __proto__ JSON row',
    make: () => JSON.parse(`{"__proto__":{"polluted":true},"id":"${BIZ_ID}"}`),
  },
  { label: 'revoked proxy row', make: () => makeRevokedProxy() },
];

afterEach(() => {
  resetBusinessesTestOverrides();
  resetPlacePhotosTestOverrides();
});

describe('Wave 136: businesses PostgREST envelope and status hardening (DOS/Rate#5215)', () => {
  describe('validateBusinessPostgrestEnvelope, isSchemaUnavailableBusinessEnvelopeFailure, and postgrestFailureStatus', () => {
    it('rejects 1xx, 205, 3xx, 429, 502-504, and 520-599 across all modes and masks spoofed schema errors', () => {
      const modes = [true, false, null] as const;
      const spoofedSchemaErrors = [
        {
          code: 'PGRST205',
          message: "Could not find the table 'rate.businesses'",
        },
        { code: '42P01', message: 'relation "rate.businesses" does not exist' },
      ];

      for (const rawStatus of OUTAGE_503_STATUSES) {
        const expectedStatus = Number(rawStatus);
        for (const expectArray of modes) {
          const errorLess = validateBusinessPostgrestEnvelope(
            {
              data: expectArray === true ? [] : null,
              error: null,
              status: rawStatus,
            },
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            errorLess.ok,
            false,
            `error-less ${String(rawStatus)} (expectArray=${String(expectArray)}) must fail`
          );
          if (!errorLess.ok) {
            assert.equal(errorLess.status, expectedStatus);
            assert.equal(errorLess.malformed, false);
            assert.equal(errorLess.errorLessNon2xx, true);
            assert.equal(isSchemaUnavailableError(errorLess.error), false);
            assert.equal(isMissingSchemaTableError(errorLess.error), false);
            assert.equal(
              isSchemaUnavailableBusinessEnvelopeFailure(errorLess),
              false
            );
            assert.equal(postgrestFailureStatus(errorLess), 503);
          }

          for (const spoofed of spoofedSchemaErrors) {
            const withSchemaErr = validateBusinessPostgrestEnvelope(
              { data: null, error: spoofed, status: rawStatus },
              { expectArray } as { expectArray: true }
            );
            assert.equal(withSchemaErr.ok, false);
            if (!withSchemaErr.ok) {
              assert.equal(withSchemaErr.status, expectedStatus);
              assert.equal(withSchemaErr.malformed, false);
              assert.equal(withSchemaErr.errorLessNon2xx, false);
              assert.equal(
                isSchemaUnavailableError(withSchemaErr.error),
                false
              );
              assert.equal(
                isMissingSchemaTableError(withSchemaErr.error),
                false
              );
              assert.equal(
                isSchemaUnavailableBusinessEnvelopeFailure(withSchemaErr),
                false
              );
              assert.equal(postgrestFailureStatus(withSchemaErr), 503);
            }
          }

          const genericErr = { code: '57014', message: 'upstream failed' };
          const withGeneric = validateBusinessPostgrestEnvelope(
            { data: null, error: genericErr, status: rawStatus },
            { expectArray } as { expectArray: true }
          );
          assert.equal(withGeneric.ok, false);
          if (!withGeneric.ok) {
            assert.equal(withGeneric.status, expectedStatus);
            assert.equal(withGeneric.malformed, false);
            assert.equal(withGeneric.errorLessNon2xx, false);
            assert.strictEqual(withGeneric.error, genericErr);
            assert.equal(
              isSchemaUnavailableBusinessEnvelopeFailure(withGeneric),
              false
            );
            assert.equal(postgrestFailureStatus(withGeneric), 503);
          }
        }
      }
    });

    it('rejects non-plain envelopes, non-plain rows, sparse arrays, and throwing element getters as malformed -> 503', () => {
      for (const tc of NON_PLAIN_ENVELOPES) {
        for (const expectArray of [true, false, null] as const) {
          const res = validateBusinessPostgrestEnvelope(
            tc.make(expectArray === true),
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            res.ok,
            false,
            `${tc.label} must fail for expectArray=${String(expectArray)}`
          );
          if (!res.ok) {
            assert.equal(res.status, null);
            assert.equal(res.malformed, true);
            assert.equal(res.errorLessNon2xx, false);
            assert.equal(
              isSchemaUnavailableBusinessEnvelopeFailure(res),
              false
            );
            assert.equal(postgrestFailureStatus(res), 503);
          }
        }
      }

      for (const tc of NON_PLAIN_ROW_FACTORIES) {
        const arrRes = validateBusinessPostgrestEnvelope(
          { data: [tc.make()], error: null, status: 200 },
          { expectArray: true }
        );
        assert.equal(arrRes.ok, false, `array ${tc.label} must fail`);
        if (!arrRes.ok) {
          assert.equal(arrRes.malformed, true);
          assert.equal(postgrestFailureStatus(arrRes), 503);
        }

        const singleRes = validateBusinessPostgrestEnvelope(
          { data: tc.make(), error: null, status: 200 },
          { expectArray: false }
        );
        assert.equal(singleRes.ok, false, `single ${tc.label} must fail`);
        if (!singleRes.ok) {
          assert.equal(singleRes.malformed, true);
          assert.equal(postgrestFailureStatus(singleRes), 503);
        }

        const voidRowRes = validateBusinessPostgrestEnvelope(
          { data: tc.make(), error: null, status: 200 },
          { expectArray: null }
        );
        assert.equal(voidRowRes.ok, false, `void object ${tc.label} must fail`);
        if (!voidRowRes.ok) {
          assert.equal(voidRowRes.malformed, true);
          assert.equal(postgrestFailureStatus(voidRowRes), 503);
        }

        const voidArrRes = validateBusinessPostgrestEnvelope(
          { data: [tc.make()], error: null, status: 200 },
          { expectArray: null }
        );
        assert.equal(voidArrRes.ok, false, `void array ${tc.label} must fail`);
        if (!voidArrRes.ok) {
          assert.equal(voidArrRes.malformed, true);
          assert.equal(postgrestFailureStatus(voidArrRes), 503);
        }
      }

      for (const badArr of [
        { label: 'sparse array', value: makeSparseArray() },
        { label: 'throwing element getter', value: makeThrowingElementArray() },
      ]) {
        for (const expectArray of [true, null] as const) {
          const res = validateBusinessPostgrestEnvelope(
            { data: badArr.value, error: null, status: 200 },
            { expectArray } as { expectArray: true }
          );
          assert.equal(
            res.ok,
            false,
            `${badArr.label} must fail for expectArray=${String(expectArray)}`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true);
            assert.equal(postgrestFailureStatus(res), 503);
          }
        }
      }
    });

    it('preserves explicit 500 DB error -> 500, genuine 404 PGRST205 -> schema_unavailable, and null-proto plain envelopes', () => {
      const explicit500 = validateBusinessPostgrestEnvelope(
        {
          data: null,
          error: { message: 'unexpected db error' },
          status: 500,
        },
        { expectArray: false }
      );
      assert.equal(explicit500.ok, false);
      if (!explicit500.ok) {
        assert.equal(explicit500.status, 500);
        assert.equal(explicit500.malformed, false);
        assert.equal(explicit500.errorLessNon2xx, false);
        assert.equal(
          isSchemaUnavailableBusinessEnvelopeFailure(explicit500),
          false
        );
        assert.equal(postgrestFailureStatus(explicit500), 500);
      }

      // Error-less 500 and error-less 403 map to 503 via errorLessNon2xx.
      for (const status of [403, 404, 500] as const) {
        const errorLess = validateBusinessPostgrestEnvelope(
          { data: [], error: null, status },
          { expectArray: true }
        );
        assert.equal(errorLess.ok, false);
        if (!errorLess.ok) {
          assert.equal(errorLess.status, status);
          assert.equal(errorLess.malformed, false);
          assert.equal(errorLess.errorLessNon2xx, true);
          assert.equal(postgrestFailureStatus(errorLess), 503);
        }
      }

      // Genuine 404 PGRST205 remains schema_unavailable.
      const genuineMissing = validateBusinessPostgrestEnvelope(
        {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 404,
        },
        { expectArray: true }
      );
      assert.equal(genuineMissing.ok, false);
      if (!genuineMissing.ok) {
        assert.equal(
          isSchemaUnavailableBusinessEnvelopeFailure(genuineMissing),
          true
        );
      }

      // Null-prototype plain envelopes and rows remain valid.
      const nullProtoRow = Object.assign(Object.create(null), { id: BIZ_ID });
      const nullProtoEnv = Object.assign(Object.create(null), {
        data: [nullProtoRow],
        error: null,
        status: 200,
      });
      const validNullProto = validateBusinessPostgrestEnvelope(nullProtoEnv, {
        expectArray: true,
      });
      assert.equal(validNullProto.ok, true);

      // Void mode accepts null, plain object, and dense array of plain records.
      assert.equal(
        validateBusinessPostgrestEnvelope(
          { data: null, error: null, status: 204 },
          { expectArray: null }
        ).ok,
        true
      );
      assert.equal(
        validateBusinessPostgrestEnvelope(
          { data: { id: BIZ_ID }, error: null, status: 200 },
          { expectArray: null }
        ).ok,
        true
      );
      assert.equal(
        validateBusinessPostgrestEnvelope(
          { data: [{ id: BIZ_ID }], error: null, status: 200 },
          { expectArray: null }
        ).ok,
        true
      );
    });
  });

  describe('getOwnerBusinessWorkspace fails closed with HTTP 503 (never 200, 404, 500, or schema_unavailable)', () => {
    const hostileWorkspaceEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly make: () => unknown;
    }> = [
      {
        label: 'HTTP 100',
        make: () => ({ data: [], error: null, status: 100 }),
      },
      {
        label: 'HTTP 102',
        make: () => ({ data: [], error: null, status: 102 }),
      },
      {
        label: 'HTTP 205',
        make: () => ({ data: [], error: null, status: 205 }),
      },
      {
        label: 'HTTP 301',
        make: () => ({ data: [], error: null, status: 301 }),
      },
      {
        label: 'HTTP 302',
        make: () => ({ data: [], error: null, status: 302 }),
      },
      {
        label: 'HTTP 304',
        make: () => ({ data: [], error: null, status: 304 }),
      },
      {
        label: 'HTTP 307',
        make: () => ({ data: [], error: null, status: 307 }),
      },
      {
        label: 'HTTP 429 with spoofed PGRST205',
        make: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 429,
        }),
      },
      {
        label: 'HTTP 302 with spoofed 42P01',
        make: () => ({
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 302,
        }),
      },
      {
        label: 'HTTP 522 Cloudflare timeout',
        make: () => ({
          data: null,
          error: { message: 'origin timed out' },
          status: 522,
        }),
      },
      {
        label: 'error-less 403 gateway block',
        make: () => ({ data: [], error: null, status: 403 }),
      },
      {
        label: 'error-less 500 gateway error',
        make: () => ({ data: [], error: null, status: 500 }),
      },
      {
        label: 'non-plain Date envelope',
        make: () =>
          Object.assign(new Date(), { data: [], error: null, status: 200 }),
      },
      {
        label: 'own __proto__ envelope',
        make: () =>
          JSON.parse(
            '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
          ),
      },
      {
        label: 'sparse data array',
        make: () => ({ data: makeSparseArray(), error: null, status: 200 }),
      },
      {
        label: 'falsy empty-string error on HTTP 503',
        make: () => ({ data: null, error: '', status: 503 }),
      },
      {
        label: 'falsy boolean error on HTTP 429',
        make: () => ({ data: null, error: false, status: 429 }),
      },
      {
        label: 'falsy numeric 0 error on HTTP 302',
        make: () => ({ data: null, error: 0, status: 302 }),
      },
      {
        label: 'throwing row element getter',
        make: () => ({
          data: makeThrowingElementArray(),
          error: null,
          status: 200,
        }),
      },
    ];

    it('returns 503 WORKSPACE_QUERY_FAILED and LEGACY_CLAIMS_QUERY_FAILED on hostile envelopes', async () => {
      for (const tc of hostileWorkspaceEnvelopes) {
        const membersRes = await getOwnerBusinessWorkspace(
          makeMockClient(({ table }) => {
            if (table === 'business_members') return tc.make();
            return { data: [], error: null, status: 200 };
          }),
          USER_ID
        );
        assert.equal(membersRes.ok, false, `members ${tc.label}`);
        if (!membersRes.ok) {
          assert.equal(membersRes.status, 503, `members ${tc.label}`);
          assert.equal(
            membersRes.code,
            'WORKSPACE_QUERY_FAILED',
            `members ${tc.label}`
          );
        }

        const claimsRes = await getOwnerBusinessWorkspace(
          makeMockClient(({ table }) => {
            if (table === 'business_members') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'business_claims') return tc.make();
            return { data: [], error: null, status: 200 };
          }),
          USER_ID
        );
        assert.equal(claimsRes.ok, false, `claims ${tc.label}`);
        if (!claimsRes.ok) {
          assert.equal(claimsRes.status, 503, `claims ${tc.label}`);
          assert.equal(
            claimsRes.code,
            'LEGACY_CLAIMS_QUERY_FAILED',
            `claims ${tc.label}`
          );
        }
      }
    });
  });

  describe('createOwnerBusiness and updateOwnerBusiness fail closed with HTTP 503', () => {
    it('returns 503 across domain check, insert, void member insert (205), and rollback delete (205)', async () => {
      const hostileEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly make: () => unknown;
      }> = [
        {
          label: 'HTTP 100',
          make: () => ({ data: [], error: null, status: 100 }),
        },
        {
          label: 'HTTP 205',
          make: () => ({ data: null, error: null, status: 205 }),
        },
        {
          label: 'HTTP 307',
          make: () => ({ data: [], error: null, status: 307 }),
        },
        {
          label: 'HTTP 429 with spoofed PGRST205',
          make: () => ({
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 429,
          }),
        },
        {
          label: 'HTTP 429 with spoofed 23505',
          make: () => ({
            data: null,
            error: { code: '23505', message: 'verified_domain duplicate' },
            status: 429,
          }),
        },
        {
          label: 'error-less 403',
          make: () => ({ data: [], error: null, status: 403 }),
        },
        {
          label: 'non-plain Map envelope',
          make: () =>
            Object.assign(new Map(), { data: [], error: null, status: 200 }),
        },
        {
          label: 'sparse array data',
          make: () => ({ data: makeSparseArray(), error: null, status: 200 }),
        },
      ];

      for (const tc of hostileEnvelopes) {
        const domainRes = await createOwnerBusiness(
          makeMockClient(() => tc.make()),
          USER_ID,
          VALID_CREATE_INPUT
        );
        assert.equal(domainRes.ok, false, `domain check ${tc.label}`);
        if (!domainRes.ok) {
          assert.equal(domainRes.status, 503, `domain check ${tc.label}`);
          assert.equal(
            domainRes.code,
            'DOMAIN_CHECK_FAILED',
            `domain check ${tc.label}`
          );
        }

        const insertRes = await createOwnerBusiness(
          makeMockClient(({ table, op }) => {
            if (table === 'businesses' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            return tc.make();
          }),
          USER_ID,
          VALID_CREATE_INPUT
        );
        assert.equal(insertRes.ok, false, `insert ${tc.label}`);
        if (!insertRes.ok) {
          assert.equal(insertRes.status, 503, `insert ${tc.label}`);
          assert.equal(
            insertRes.code,
            'BUSINESS_CREATE_FAILED',
            `insert ${tc.label}`
          );
        }
      }

      // HTTP 205 on void business_members insert must fail closed (503) and roll back.
      const member205 = await createOwnerBusiness(
        makeMockClient(({ table, op }) => {
          if (table === 'businesses' && op === 'select') {
            return { data: [], error: null, status: 200 };
          }
          if (table === 'businesses' && op === 'insert') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
          }
          if (table === 'business_members' && op === 'insert') {
            return { data: null, error: null, status: 205 };
          }
          if (table === 'businesses' && op === 'delete') {
            return { data: null, error: null, status: 204 };
          }
          return { data: null, error: null, status: 200 };
        }),
        USER_ID,
        VALID_CREATE_INPUT
      );
      assert.equal(member205.ok, false);
      if (!member205.ok) {
        assert.equal(member205.status, 503);
        assert.equal(member205.code, 'BUSINESS_MEMBER_CREATE_FAILED');
      }

      // HTTP 205 on rollback delete elevates non-retryable 400 member insert to 503.
      const originalConsoleError = console.error;
      console.error = () => {};
      try {
        const rollback205 = await createOwnerBusiness(
          makeMockClient(({ table, op }) => {
            if (table === 'businesses' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'businesses' && op === 'insert') {
              return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
            }
            if (table === 'business_members' && op === 'insert') {
              return {
                data: null,
                error: { code: '23503', message: 'fk violation' },
                status: 400,
              };
            }
            if (table === 'businesses' && op === 'delete') {
              return { data: null, error: null, status: 205 };
            }
            return { data: null, error: null, status: 200 };
          }),
          USER_ID,
          VALID_CREATE_INPUT
        );
        assert.equal(rollback205.ok, false);
        if (!rollback205.ok) {
          assert.equal(rollback205.status, 503);
          assert.equal(rollback205.code, 'BUSINESS_MEMBER_CREATE_FAILED');
          assert.doesNotMatch(rollback205.error, /reverted/i);
        }
      } finally {
        console.error = originalConsoleError;
      }
    });

    it('updateOwnerBusiness fails closed with 503 on non-plain or error-less-403 membership envelope', async () => {
      for (const hostile of [
        Object.assign(new Date(), { data: null, error: null, status: 200 }),
        { data: null, error: null, status: 403 },
        { data: null, error: null, status: 205 },
        {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 429,
        },
      ]) {
        const res = await updateOwnerBusiness(
          makeMockClient(({ table }) => {
            if (table === 'business_members') return hostile;
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
          }),
          USER_ID,
          { business_id: BIZ_ID, name: 'Updated Wave 136 Store' }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.status, 503);
          assert.equal(res.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
        }
      }
    });
  });

  describe('Public business directory, detail, and sitemap fail closed on hostile envelopes', () => {
    it('listPublicBusinesses and getPublicBusinessDetailResult return degraded on 1xx/205/3xx/429/non-plain/sparse envelopes', async () => {
      const hostileReadEnvelopes: unknown[] = [
        { data: [], error: null, status: 100 },
        { data: [], error: null, status: 205 },
        { data: [], error: null, status: 304 },
        {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 429,
        },
        Object.assign(new Date(), { data: [], error: null, status: 200 }),
        { data: makeSparseArray(), error: null, status: 200 },
        { data: makeThrowingElementArray(), error: null, status: 200 },
      ];

      for (const envelope of hostileReadEnvelopes) {
        setBusinessesTestOverrides({
          readClient: makeMockClient(() => envelope),
        });

        const dirRes = await listPublicBusinesses({ limit: 12, offset: 0 });
        assert.equal(dirRes.degraded, true);
        assert.deepEqual(dirRes.businesses, []);

        const detailRes = await getPublicBusinessDetailResult('wave136-biz-vn');
        assert.equal(detailRes.status, 'degraded');

        await assert.rejects(
          () =>
            listPublicBusinessSitemapRows(50, { throwOnRuntimeError: true }),
          (err: unknown) => isRateDataUnavailableError(err)
        );
      }
    });
  });
});
