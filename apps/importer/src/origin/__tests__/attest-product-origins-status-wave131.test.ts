import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Hex32 } from '@repo/shared-data/origin';
import {
  createSupabaseOriginAttestationRepository,
  runProductOriginAttestations,
  type DosChainAttestationTransport,
  type ProductAttestationDbInsertRow,
} from '../attest-product-origins.js';

const MASTER_1 = '11111111-1111-4111-8111-111111111111';
const ATTEST_ROW_1 = '22222222-2222-4222-8222-222222222222';
const ATTEST_ROW_2 = '33333333-3333-4333-8333-333333333333';
const OUTBOX_ROW_1 = '44444444-4444-4444-8444-444444444444';
const SCHEMA_UID: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ATTEST_UID_1: Hex32 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ATTEST_UID_2: Hex32 = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const EVIDENCE_HASH: Hex32 = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
const TX_HASH: Hex32 = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function makeInsertRow(): ProductAttestationDbInsertRow {
  return {
    master_product_id: MASTER_1,
    chain_id: 3939,
    schema_uid: SCHEMA_UID,
    attestation_uid: ATTEST_UID_1,
    evidence_bundle_hash: EVIDENCE_HASH,
    canonical_jcs_bytes: '{"v":1}',
    tx_hash: TX_HASH,
    verifier_tier: 1,
    active_cert_count: 1,
    status: 'active',
    expires_at: '2028-01-01T00:00:00.000Z',
  };
}

function withThrowingGetter(
  target: Record<string, unknown>,
  prop: string,
  secretMessage = 'secret-owner@example.vn 0912345678 getter exploded'
): Record<string, unknown> {
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(secretMessage);
    },
  });
  return target;
}

function makeRevokedProxyEnvelope(thenSkips = 1): unknown {
  // Revoke right after Promise assimilation checks `.then` so the validator receives a revoked proxy.
  let seen = 0;
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then' && seen < thenSkips) {
          seen += 1;
          if (seen === thenSkips) {
            revoke();
          }
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeRevokedValue(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeHostileProxyEnvelope(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error('secret-proxy-get@example.vn 0912345678');
      },
      getOwnPropertyDescriptor() {
        throw new Error('secret-proxy-desc@example.vn 0912345678');
      },
    }
  );
}

interface MockCall {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update';
  readonly terminal: 'range' | 'maybeSingle' | 'single' | 'await';
  readonly range?: readonly [number, number];
  readonly callIndex: number;
}

function makeMockRateClient(handler: (call: MockCall) => unknown): SupabaseClient {
  let callIndex = 0;
  const rateClient = {
    from(table: string) {
      const makeBuilder = (op: 'select' | 'insert' | 'update') => {
        let rangeBounds: [number, number] | undefined;
        const invoke = (terminal: MockCall['terminal']) => {
          callIndex += 1;
          return Promise.resolve(
            handler({
              table,
              op,
              terminal,
              range: rangeBounds,
              callIndex,
            })
          );
        };
        const builder: Record<string, unknown> = {
          select() {
            return builder;
          },
          eq() {
            return builder;
          },
          gt() {
            return builder;
          },
          lte() {
            return builder;
          },
          in() {
            return builder;
          },
          or() {
            return builder;
          },
          order() {
            return builder;
          },
          limit() {
            return builder;
          },
          range(from: number, to: number) {
            rangeBounds = [from, to];
            return builder;
          },
          maybeSingle() {
            return invoke('maybeSingle');
          },
          single() {
            return invoke('single');
          },
          then(
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) {
            return invoke(rangeBounds ? 'range' : 'await').then(onFulfilled, onRejected);
          },
        };
        return builder;
      };

      return {
        select() {
          return makeBuilder('select');
        },
        insert() {
          return makeBuilder('insert');
        },
        update() {
          return makeBuilder('update');
        },
      };
    },
  };

  return {
    schema: () => rateClient,
  } as unknown as SupabaseClient;
}

const READ_FAILING_STATUSES = [
  0, -0, -1, 99, 100, 199, 204, 300, 304, 400, 401, 403, 404, 409, 429, 500, 502, 503, 504, 600,
] as const;

const MUTATION_FAILING_STATUSES = [
  0, -0, -1, 99, 100, 199, 300, 304, 400, 401, 403, 404, 409, 429, 500, 502, 503, 504, 600,
] as const;

const INVALID_STATUS_VALUES: readonly unknown[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  200.5,
  -0,
  -1,
  99,
  600,
  null,
  '200',
  '503',
  true,
  {},
  Symbol('status'),
];

function makeMalformedEnvelopes(thenSkips = 1): readonly unknown[] {
  return [
    null,
    undefined,
    'ok',
    200,
    true,
    [],
    [{ id: MASTER_1 }],
    new Date(),
    new Map(),
    {},
    { status: 200 },
    { data: undefined, error: undefined, status: 200 },
    Object.create({ data: [], error: null }),
    makeRevokedProxyEnvelope(thenSkips),
    makeHostileProxyEnvelope(),
  ];
}

function assertNoSecretLeak(err: unknown): boolean {
  assert.ok(err instanceof Error);
  assert.ok(!err.message.includes('secret-owner@example.vn'));
  assert.ok(!err.message.includes('secret-proxy-'));
  assert.ok(!err.message.includes('0912345678'));
  assert.ok(!err.message.includes('getter exploded'));
  return true;
}

test('fetchCandidates categories .maybeSingle() fails closed on bad statuses, malformed envelopes, throwing getters, and invalid rows', async () => {
  for (const status of READ_FAILING_STATUSES) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(call => {
        assert.equal(call.table, 'categories');
        return { data: { id: 'cat-1', slug: 'smartphones' }, error: null, status };
      })
    );
    await assert.rejects(
      () => repo.fetchCandidates({ chainId: 3939, limit: 10, categorySlug: 'smartphones' }),
      /Failed to resolve category "smartphones": PostgREST/
    );
  }

  for (const badStatus of INVALID_STATUS_VALUES) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(() => ({
        data: { id: 'cat-1', slug: 'smartphones' },
        error: null,
        status: badStatus,
      }))
    );
    await assert.rejects(
      () => repo.fetchCandidates({ chainId: 3939, limit: 10, categorySlug: 'smartphones' }),
      /Failed to resolve category "smartphones": PostgREST returned invalid HTTP status/
    );
  }

  for (const badEnvelope of makeMalformedEnvelopes()) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => badEnvelope));
    await assert.rejects(
      () => repo.fetchCandidates({ chainId: 3939, limit: 10, categorySlug: 'smartphones' }),
      err => {
        assertNoSecretLeak(err);
        assert.match((err as Error).message, /Failed to resolve category "smartphones": PostgREST/);
        return true;
      }
    );
  }

  // Non-plain data, missing own data, throwing getters, and row without valid id.
  const badDataEnvelopes: readonly unknown[] = [
    { error: null, status: 200 },
    { data: undefined, error: null, status: 200 },
    { data: [], error: null, status: 200 },
    { data: 'cat-1', error: null, status: 200 },
    { data: new Date(), error: null, status: 200 },
    { data: makeRevokedValue(), error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: { id: '   ' }, error: null, status: 200 },
    { data: withThrowingGetter({}, 'id'), error: null, status: 200 },
    withThrowingGetter({ data: null, error: null, status: 200 }, 'error'),
    withThrowingGetter({ data: null, error: null, status: 200 }, 'status'),
    withThrowingGetter({ data: null, error: null, status: 200 }, 'data'),
  ];

  for (const env of badDataEnvelopes) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => env));
    await assert.rejects(
      () => repo.fetchCandidates({ chainId: 3939, limit: 10, categorySlug: 'smartphones' }),
      err => {
        assertNoSecretLeak(err);
        assert.match((err as Error).message, /Failed to resolve category "smartphones": PostgREST/);
        return true;
      }
    );
  }

  // Legitimate null (not found) returns [] cleanly.
  const missingCatRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => ({ data: null, error: null, status: 200 }))
  );
  assert.deepEqual(
    await missingCatRepo.fetchCandidates({ chainId: 3939, limit: 10, categorySlug: 'unknown' }),
    []
  );
});

test('fetchCandidates master_products (onlySlugs and general) fails closed on bad statuses, malformed envelopes, and enforces max-page overflow guard', async () => {
  for (const mode of ['onlySlugs', 'general'] as const) {
    const fetchOpts =
      mode === 'onlySlugs'
        ? { chainId: 3939 as const, limit: 10, onlySlugs: ['phone-a'] }
        : { chainId: 3939 as const, limit: 10 };

    for (const status of READ_FAILING_STATUSES) {
      const repo = createSupabaseOriginAttestationRepository(
        makeMockRateClient(() => ({ data: [], error: null, status }))
      );
      await assert.rejects(
        () => repo.fetchCandidates(fetchOpts),
        /Failed to fetch published master_products: PostgREST/
      );
    }

    for (const badEnvelope of makeMalformedEnvelopes(2)) {
      const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => badEnvelope));
      await assert.rejects(
        () => repo.fetchCandidates(fetchOpts),
        err => {
          assertNoSecretLeak(err);
          assert.match(
            (err as Error).message,
            /Failed to fetch published master_products: PostgREST/
          );
          return true;
        }
      );
    }

    // Sparse array, non-array data, and non-plain row elements must fail closed.
    const sparseArr: unknown[] = [];
    sparseArr.length = 2;
    const badArrayEnvelopes: readonly unknown[] = [
      { error: null, status: 200 },
      { data: null, error: null, status: 200 },
      { data: {}, error: null, status: 200 },
      { data: [null], error: null, status: 200 },
      { data: [makeRevokedValue()], error: null, status: 200 },
      { data: sparseArr, error: null, status: 200 },
      withThrowingGetter({ data: [], error: null, status: 200 }, 'data'),
    ];
    for (const env of badArrayEnvelopes) {
      const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => env));
      await assert.rejects(
        () => repo.fetchCandidates(fetchOpts),
        err => {
          assertNoSecretLeak(err);
          assert.match(
            (err as Error).message,
            /Failed to fetch published master_products: PostgREST/
          );
          return true;
        }
      );
    }
  }

  // Max-page overflow guard on onlySlugs loop (misbehaving server always returning 500 rows).
  let onlySlugPages = 0;
  const fullPage500 = Array.from({ length: 500 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    slug: 'phone-a',
    entity_type: 'product',
    status: 'published',
    category_id: null,
    item_id: null,
  }));
  const onlySlugOverflowRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => {
      onlySlugPages += 1;
      return { data: fullPage500, error: null, status: 200 };
    })
  );
  await assert.rejects(
    () =>
      onlySlugOverflowRepo.fetchCandidates({
        chainId: 3939,
        limit: 10,
        onlySlugs: ['phone-a'],
      }),
    /exceeded max pages \(200\)/
  );
  assert.equal(onlySlugPages, 200);

  // Max-page overflow guard on general master_products loop.
  let generalPages = 0;
  const generalOverflowRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => {
      generalPages += 1;
      return { data: fullPage500, error: null, status: 200 };
    })
  );
  await assert.rejects(
    () =>
      generalOverflowRepo.fetchCandidates({
        chainId: 3939,
        limit: 200_000,
      }),
    /exceeded max pages \(200\)/
  );
  assert.equal(generalPages, 200);
});

test('insertAttestation fails closed on bad statuses, 204, malformed envelopes, missing/empty id, and succeeds on valid 200/201', async () => {
  for (const status of READ_FAILING_STATUSES) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(() => ({ data: { id: ATTEST_ROW_1 }, error: null, status }))
    );
    await assert.rejects(
      () => repo.insertAttestation(makeInsertRow()),
      /Failed to insert product_attestations row: PostgREST/
    );
  }

  for (const badEnvelope of makeMalformedEnvelopes()) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => badEnvelope));
    await assert.rejects(
      () => repo.insertAttestation(makeInsertRow()),
      err => {
        assertNoSecretLeak(err);
        assert.match(
          (err as Error).message,
          /Failed to insert product_attestations row: PostgREST/
        );
        return true;
      }
    );
  }

  const badSingleRows: readonly unknown[] = [
    { error: null, status: 201 },
    { data: null, error: null, status: 201 },
    { data: [], error: null, status: 201 },
    { data: {}, error: null, status: 201 },
    { data: { id: '' }, error: null, status: 201 },
    { data: { id: '   ' }, error: null, status: 201 },
    { data: { id: 123 }, error: null, status: 201 },
    { data: makeRevokedValue(), error: null, status: 201 },
    { data: withThrowingGetter({}, 'id'), error: null, status: 201 },
    withThrowingGetter({ data: { id: ATTEST_ROW_1 }, error: null, status: 201 }, 'data'),
    withThrowingGetter({ data: { id: ATTEST_ROW_1 }, error: null, status: 201 }, 'status'),
    withThrowingGetter({ data: { id: ATTEST_ROW_1 }, error: null, status: 201 }, 'error'),
  ];

  for (const env of badSingleRows) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => env));
    await assert.rejects(
      () => repo.insertAttestation(makeInsertRow()),
      err => {
        assertNoSecretLeak(err);
        assert.match(
          (err as Error).message,
          /Failed to insert product_attestations row: PostgREST/
        );
        return true;
      }
    );
  }

  for (const okEnv of [
    { data: { id: ATTEST_ROW_1 }, error: null, status: 201 },
    { data: { id: ATTEST_ROW_1 }, error: null, status: 200 },
    { data: { id: ATTEST_ROW_1 }, error: null },
  ]) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => okEnv));
    assert.deepEqual(await repo.insertAttestation(makeInsertRow()), { id: ATTEST_ROW_1 });
  }
});

test('void mutations (markAttestationSuperseded, markAttestationRegulatoryRevoked, markRevocationCompleted, recordRevocationFailure) succeed on 200/201/204/omitted and fail closed on bad statuses or envelopes', async () => {
  const invokeAll = async (makeResponse: () => unknown) => {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(() => makeResponse())
    );
    return [
      () =>
        repo.markAttestationSuperseded({
          attestationId: ATTEST_ROW_1,
          supersededByUid: ATTEST_UID_2,
          revokedAt: '2026-12-26T00:00:00.000Z',
        }),
      () =>
        repo.markAttestationRegulatoryRevoked!({
          attestationId: ATTEST_ROW_1,
          revokedAt: '2026-12-26T00:00:00.000Z',
        }),
      () =>
        repo.markRevocationCompleted({
          id: OUTBOX_ROW_1,
          revocationTxHash: TX_HASH,
          processedAt: '2026-12-26T00:00:00.000Z',
          attemptCount: 1,
        }),
      () =>
        repo.recordRevocationFailure({
          id: OUTBOX_ROW_1,
          status: 'pending',
          attemptCount: 2,
          nextAttemptAt: '2026-12-26T00:05:00.000Z',
          lastError: 'timeout',
        }),
    ];
  };

  for (const okResponse of [
    { data: null, error: null, status: 200 },
    { data: null, error: null, status: 201 },
    { data: null, error: null, status: 204 },
    { error: null, status: 204 },
    { error: null },
  ]) {
    for (const fn of await invokeAll(() => okResponse)) {
      await fn();
    }
  }

  for (const status of MUTATION_FAILING_STATUSES) {
    for (const fn of await invokeAll(() => ({ data: null, error: null, status }))) {
      await assert.rejects(fn, /PostgREST/);
    }
  }

  for (const badStatus of INVALID_STATUS_VALUES) {
    for (const fn of await invokeAll(() => ({ data: null, error: null, status: badStatus }))) {
      await assert.rejects(fn, /PostgREST returned invalid HTTP status/);
    }
  }

  const badEnvelopeFactories: readonly (() => unknown)[] = [
    ...makeMalformedEnvelopes(2).map((env, idx) =>
      idx === 13 ? () => makeRevokedProxyEnvelope(2) : () => env
    ),
    () => withThrowingGetter({ data: null, error: null, status: 204 }, 'error'),
    () => withThrowingGetter({ data: null, error: null, status: 204 }, 'status'),
    () => withThrowingGetter({ data: null, error: null, status: 204 }, 'data'),
  ];

  for (const makeBadEnvelope of badEnvelopeFactories) {
    for (const fn of await invokeAll(makeBadEnvelope)) {
      await assert.rejects(fn, err => {
        assertNoSecretLeak(err);
        assert.match((err as Error).message, /PostgREST/);
        return true;
      });
    }
  }
});

test('enqueueRevocationOutbox validates pre-check and insert, accepts 23505 on 409/omitted without crashing on missing/non-string message, and rejects 23505 on 503/429/0', async () => {
  const params = {
    attestationId: ATTEST_ROW_1,
    chainId: 3939 as const,
    schemaUid: SCHEMA_UID,
    attestationUid: ATTEST_UID_1,
    revocationReason: 'superseded' as const,
    evidenceHash: EVIDENCE_HASH,
  };

  // Pre-check failures must abort BEFORE insert.
  for (const badCheck of [
    { data: null, error: null, status: 204 },
    { data: null, error: null, status: 503 },
    { data: null, error: null, status: 429 },
    { data: null, error: null, status: 0 },
    { data: {}, error: null, status: 200 },
    { data: [], error: null, status: 200 },
    {},
    null,
    withThrowingGetter({ data: null, error: null, status: 200 }, 'data'),
  ]) {
    let insertCalled = false;
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(call => {
        if (call.op === 'select') return badCheck;
        insertCalled = true;
        return { data: null, error: null, status: 201 };
      })
    );
    await assert.rejects(
      () => repo.enqueueRevocationOutbox(params),
      /Failed to check existing revocation outbox/
    );
    assert.equal(insertCalled, false);
  }

  // Valid existing job skips insert.
  let skippedInsert = true;
  const existingRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(call => {
      if (call.op === 'select') {
        return { data: { id: OUTBOX_ROW_1 }, error: null, status: 200 };
      }
      skippedInsert = false;
      return { data: null, error: null, status: 201 };
    })
  );
  await existingRepo.enqueueRevocationOutbox(params);
  assert.equal(skippedInsert, true);

  // Valid void insert responses and valid duplicate-key responses succeed.
  for (const okInsert of [
    { data: null, error: null, status: 200 },
    { data: null, error: null, status: 201 },
    { data: null, error: null, status: 204 },
    { error: null },
    {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
      status: 409,
    },
    { data: null, error: { code: '23505' }, status: 409 },
    { data: null, error: { code: '23505', message: 12345 }, status: 409 },
    { data: null, error: { message: 'duplicate key value violates unique constraint' } },
  ]) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(call =>
        call.op === 'select' ? { data: null, error: null, status: 200 } : okInsert
      )
    );
    await repo.enqueueRevocationOutbox(params);
  }

  // 23505 / duplicate key MUST be rejected on HTTP 503, 500, 429, 0, -0, NaN, 204, 200.
  for (const badDup of [
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 503 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 500 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 429 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 0 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: -0 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: Number.NaN },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 204 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 200 },
    { data: null, error: { code: '42501' }, status: 403 },
    { data: null, error: { message: 12345 }, status: 400 },
    { data: null, error: withThrowingGetter({}, 'code'), status: 409 },
    { data: null, error: withThrowingGetter({}, 'message'), status: 409 },
    { data: null, error: null, status: 503 },
    { data: null, error: null, status: 429 },
    { data: null, error: null, status: 0 },
    {},
    null,
  ]) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(call =>
        call.op === 'select' ? { data: null, error: null, status: 200 } : badDup
      )
    );
    await assert.rejects(
      () => repo.enqueueRevocationOutbox(params),
      err => {
        assertNoSecretLeak(err);
        assert.match((err as Error).message, /Failed to enqueue revocation outbox/);
        return true;
      }
    );
  }
});

test('reconcileSupersedeArtifacts validates update and insert mutations and duplicate-key HTTP status guards', async () => {
  const duplicateActiveRows = [
    {
      id: ATTEST_ROW_2,
      master_product_id: MASTER_1,
      chain_id: 3939,
      schema_uid: SCHEMA_UID,
      attestation_uid: ATTEST_UID_2,
      evidence_bundle_hash: EVIDENCE_HASH,
      created_at: '2026-12-26T00:01:00.000Z',
    },
    {
      id: ATTEST_ROW_1,
      master_product_id: MASTER_1,
      chain_id: 3939,
      schema_uid: SCHEMA_UID,
      attestation_uid: ATTEST_UID_1,
      evidence_bundle_hash: EVIDENCE_HASH,
      created_at: '2026-12-26T00:00:00.000Z',
    },
  ];

  const revokedRows = [
    {
      id: ATTEST_ROW_1,
      chain_id: 3939,
      schema_uid: SCHEMA_UID,
      attestation_uid: ATTEST_UID_1,
      evidence_bundle_hash: EVIDENCE_HASH,
      status: 'superseded',
    },
  ];

  const makeReconcileClient = (updateRes: unknown, insertRes: unknown) => {
    let attestSelectCount = 0;
    return makeMockRateClient(call => {
      if (call.table === 'product_attestations' && call.op === 'select') {
        attestSelectCount += 1;
        const pageFrom = call.range?.[0] ?? 0;
        if (pageFrom > 0) return { data: [], error: null, status: 200 };
        return attestSelectCount === 1
          ? { data: duplicateActiveRows, error: null, status: 200 }
          : { data: revokedRows, error: null, status: 200 };
      }
      if (call.table === 'product_attestations' && call.op === 'update') {
        return updateRes;
      }
      if (call.table === 'product_attestation_revocation_outbox' && call.op === 'select') {
        return { data: [], error: null, status: 200 };
      }
      if (call.table === 'product_attestation_revocation_outbox' && call.op === 'insert') {
        return insertRes;
      }
      throw new Error(`Unexpected call: ${call.table} ${call.op}`);
    });
  };

  // Valid 204 update + 201 insert counts both.
  const okRepo = createSupabaseOriginAttestationRepository(
    makeReconcileClient(
      { data: null, error: null, status: 204 },
      { data: null, error: null, status: 201 }
    )
  );
  assert.deepEqual(
    await okRepo.reconcileSupersedeArtifacts!({
      chainId: 3939,
      nowIso: '2026-12-26T00:02:00.000Z',
    }),
    { duplicateActiveSuperseded: 1, missingOutboxEnqueued: 1 }
  );

  // Valid 23505 duplicate on 409 (even with missing message) does not throw and does not double-count.
  const dupOkRepo = createSupabaseOriginAttestationRepository(
    makeReconcileClient(
      { data: null, error: null, status: 200 },
      { data: null, error: { code: '23505' }, status: 409 }
    )
  );
  assert.deepEqual(
    await dupOkRepo.reconcileSupersedeArtifacts!({
      chainId: 3939,
      nowIso: '2026-12-26T00:02:00.000Z',
    }),
    { duplicateActiveSuperseded: 1, missingOutboxEnqueued: 0 }
  );

  // Error-less 503/429/0 or malformed envelope on update fails closed.
  for (const badUpdate of [
    { data: null, error: null, status: 503 },
    { data: null, error: null, status: 429 },
    { data: null, error: null, status: 0 },
    {},
    null,
  ]) {
    const repo = createSupabaseOriginAttestationRepository(
      makeReconcileClient(badUpdate, { data: null, error: null, status: 201 })
    );
    await assert.rejects(
      () =>
        repo.reconcileSupersedeArtifacts!({
          chainId: 3939,
          nowIso: '2026-12-26T00:02:00.000Z',
        }),
      /Reconcile failed marking duplicate active row/
    );
  }

  // Error-less 503/429/0 and 23505-on-503/0 on insert fail closed.
  for (const badInsert of [
    { data: null, error: null, status: 503 },
    { data: null, error: null, status: 429 },
    { data: null, error: null, status: 0 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 503 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 429 },
    { data: null, error: { code: '23505', message: 'duplicate key' }, status: 0 },
    {},
    null,
  ]) {
    const repo = createSupabaseOriginAttestationRepository(
      makeReconcileClient({ data: null, error: null, status: 204 }, badInsert)
    );
    await assert.rejects(
      () =>
        repo.reconcileSupersedeArtifacts!({
          chainId: 3939,
          nowIso: '2026-12-26T00:02:00.000Z',
        }),
      /Reconcile failed enqueuing outbox/
    );
  }
});

test('fetchPendingRevocations fails closed on bad statuses/envelopes and enforces max-page overflow guard', async () => {
  const opts = {
    chainId: 3939 as const,
    limit: 10,
    nowIso: '2026-12-26T00:00:00.000Z',
  };

  for (const status of READ_FAILING_STATUSES) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(() => ({ data: [], error: null, status }))
    );
    await assert.rejects(
      () => repo.fetchPendingRevocations(opts),
      /Failed to fetch pending revocation outbox jobs: PostgREST/
    );
  }

  for (const badEnvelope of [
    ...makeMalformedEnvelopes(2),
    { error: null, status: 200 },
    { data: null, error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: [null], error: null, status: 200 },
    withThrowingGetter({ data: [], error: null, status: 200 }, 'data'),
  ]) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => badEnvelope));
    await assert.rejects(
      () => repo.fetchPendingRevocations(opts),
      err => {
        assertNoSecretLeak(err);
        assert.match(
          (err as Error).message,
          /Failed to fetch pending revocation outbox jobs: PostgREST/
        );
        return true;
      }
    );
  }

  // Max-page overflow guard.
  let pages = 0;
  const fullOutboxPage = Array.from({ length: 500 }, (_, i) => ({
    id: `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`,
    attestation_id: ATTEST_ROW_1,
    chain_id: 3939,
    schema_uid: SCHEMA_UID,
    attestation_uid: ATTEST_UID_1,
    revocation_reason: 'superseded',
    evidence_hash: EVIDENCE_HASH,
    status: 'pending',
    attempt_count: 0,
    next_attempt_at: '2026-12-26T00:00:00.000Z',
    last_error: null,
  }));
  const overflowRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => {
      pages += 1;
      return { data: fullOutboxPage, error: null, status: 200 };
    })
  );
  await assert.rejects(
    () =>
      overflowRepo.fetchPendingRevocations({
        chainId: 3939,
        limit: 200_000,
        nowIso: '2026-12-26T00:00:00.000Z',
      }),
    /Failed to fetch pending revocation outbox jobs: exceeded max pages \(200\)/
  );
  assert.equal(pages, 200);

  // Valid 200 response parses jobs properly.
  const okRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => ({ data: [fullOutboxPage[0]], error: null, status: 200 }))
  );
  const jobs = await okRepo.fetchPendingRevocations(opts);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.attestationUid, ATTEST_UID_1);
});

test('claimPendingRevocation succeeds on valid row or null and fails closed on 204, bad statuses, malformed envelopes, and invalid rows', async () => {
  const claimParams = {
    id: OUTBOX_ROW_1,
    expectedStatus: 'pending' as const,
    expectedAttemptCount: 0,
    nowIso: '2026-12-26T00:00:00.000Z',
    staleProcessingBeforeIso: '2026-12-25T23:50:00.000Z',
  };

  const claimedRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => ({ data: { id: OUTBOX_ROW_1 }, error: null, status: 200 }))
  );
  assert.equal(await claimedRepo.claimPendingRevocation!(claimParams), true);

  const missedRepo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(() => ({ data: null, error: null, status: 200 }))
  );
  assert.equal(await missedRepo.claimPendingRevocation!(claimParams), false);

  for (const status of READ_FAILING_STATUSES) {
    const repo = createSupabaseOriginAttestationRepository(
      makeMockRateClient(() => ({ data: { id: OUTBOX_ROW_1 }, error: null, status }))
    );
    await assert.rejects(
      () => repo.claimPendingRevocation!(claimParams),
      /Failed to claim revocation outbox/
    );
  }

  for (const badResponse of [
    ...makeMalformedEnvelopes(),
    { error: null, status: 200 },
    { data: [], error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    { data: { id: '' }, error: null, status: 200 },
    { data: { id: '   ' }, error: null, status: 200 },
    { data: withThrowingGetter({}, 'id'), error: null, status: 200 },
    withThrowingGetter({ data: { id: OUTBOX_ROW_1 }, error: null, status: 200 }, 'data'),
    withThrowingGetter({ data: { id: OUTBOX_ROW_1 }, error: null, status: 200 }, 'status'),
    withThrowingGetter({ data: { id: OUTBOX_ROW_1 }, error: null, status: 200 }, 'error'),
  ]) {
    const repo = createSupabaseOriginAttestationRepository(makeMockRateClient(() => badResponse));
    await assert.rejects(
      () => repo.claimPendingRevocation!(claimParams),
      err => {
        assertNoSecretLeak(err);
        assert.match((err as Error).message, /Failed to claim revocation outbox/);
        return true;
      }
    );
  }
});

test('runProductOriginAttestations does not swallow 23505 duplicate-key on HTTP 503 during regulatory revoke and does not mark attestation revoked', async () => {
  let markRevokedCalled = false;
  const repo = createSupabaseOriginAttestationRepository(
    makeMockRateClient(call => {
      if (call.table === 'master_products' && call.op === 'select') {
        return {
          data: [
            {
              id: MASTER_1,
              slug: 'sample-phone',
              entity_type: 'product',
              status: 'published',
              category_id: null,
              item_id: null,
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'product_origin_profiles' && call.op === 'select') {
        return {
          data:
            call.range?.[0] === 0
              ? [
                  {
                    master_product_id: MASTER_1,
                    country_of_origin: 'VN',
                    origin_status: 'resolved',
                    provenance: 'brand_official',
                    verified_at: '2026-01-01T00:00:00.000Z',
                  },
                ]
              : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'product_identifiers' && call.op === 'select') {
        return {
          data:
            call.range?.[0] === 0
              ? [
                  {
                    id: 'id-1',
                    master_product_id: MASTER_1,
                    identifier_type: 'ean13',
                    identifier_value: '8934588012112',
                    normalized_value: '8934588012112',
                    provenance: 'brand_official',
                    country_of_origin: 'VN',
                    verified_at: '2026-01-01T00:00:00.000Z',
                  },
                ]
              : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'product_certifications' && call.op === 'select') {
        return {
          data:
            call.range?.[0] === 0
              ? [
                  {
                    id: 'cert-1',
                    master_product_id: MASTER_1,
                    item_id: null,
                    cert_type: 'vn_cr_ict',
                    cert_number: 'CR-001',
                    issuing_authority: 'VNTA',
                    verification_status: 'revoked',
                    provenance: 'regulatory_registry',
                    holder_name: null,
                    issued_at: '2025-01-01',
                    expires_at: '2028-01-01',
                    official_lookup_url: null,
                  },
                ]
              : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'product_attestations' && call.op === 'select') {
        return {
          data:
            call.range?.[0] === 0
              ? [
                  {
                    id: ATTEST_ROW_1,
                    master_product_id: MASTER_1,
                    chain_id: 3939,
                    schema_uid: SCHEMA_UID,
                    attestation_uid: ATTEST_UID_1,
                    evidence_bundle_hash: EVIDENCE_HASH,
                    canonical_jcs_bytes: null,
                    status: 'active',
                    expires_at: '2028-01-01T00:00:00.000Z',
                    created_at: '2026-01-01T00:00:00.000Z',
                  },
                ]
              : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'product_attestation_revocation_outbox' && call.op === 'select') {
        return { data: null, error: null, status: 200 };
      }
      if (call.table === 'product_attestation_revocation_outbox' && call.op === 'insert') {
        return {
          data: null,
          error: { code: '23505', message: 'duplicate key value violates unique constraint' },
          status: 503,
        };
      }
      if (call.table === 'product_attestations' && call.op === 'update') {
        markRevokedCalled = true;
        return { data: null, error: null, status: 204 };
      }
      throw new Error(`Unexpected call: ${call.table} ${call.op}`);
    })
  );

  const noopTransport: DosChainAttestationTransport = {
    async attest() {
      throw new Error('should not attest');
    },
    async revoke() {
      throw new Error('should not revoke directly');
    },
  };

  const report = await runProductOriginAttestations(
    {
      chain: 'testnet',
      schemaUid: SCHEMA_UID,
      apply: true,
      expect: 1,
      now: new Date('2026-12-26T00:00:00.000Z'),
    },
    {
      repository: {
        ...repo,
        acquireRunLock: async () => () => {},
        listOpenIntents: async () => [],
        loadOpenIntent: async () => null,
        saveOpenIntent: async () => {},
        clearOpenIntent: async () => {},
      },
      transport: noopTransport,
    }
  );

  assert.equal(report.status, 'partial_failure');
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]?.stage, 'enqueue_revocation');
  assert.match(report.failures[0]?.message ?? '', /HTTP status 503/);
  assert.equal(markRevokedCalled, false);
});
