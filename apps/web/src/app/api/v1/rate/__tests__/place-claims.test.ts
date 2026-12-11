import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  doesEmailMatchWebsiteHost,
  normalizeBusinessEmail,
  normalizeWebsiteHost,
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import {
  GET as getPlaceClaim,
  OPTIONS as optionsPlaceClaim,
  POST as postPlaceClaim,
} from '../places/[id]/claim/route';
import {
  GET as getAdminClaims,
  OPTIONS as optionsAdminClaims,
  PATCH as patchAdminClaim,
} from '../admin/place-claims/route';

const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const PLACE_ITEM_ID = '99999999-9999-4999-8999-999999999999';
const NO_WEBSITE_PLACE_ID = '22222222-2222-4222-8222-222222222222';
const NO_WEBSITE_ITEM_ID = '88888888-8888-4888-8888-888888888888';
const UNKNOWN_PLACE_ID = '33333333-3333-4333-8333-333333333333';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN_SECRET = 'test-place-claims-admin-secret-3619';

interface ClaimRow {
  id: string;
  item_id: string;
  merchant_id: string | null;
  claimant_user_id: string;
  business_email: string;
  verification_method:
    'domain_email' | 'dns_txt' | 'platform_oauth' | 'manual_docs';
  verification_token_hash: string;
  status: 'pending' | 'verified' | 'rejected' | 'revoked';
  verified_at: string | null;
  revoked_at: string | null;
  reviewed_by: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

interface FakeState {
  places: Array<{ master_id: string; website: string | null }>;
  masterProducts: Array<{ id: string; item_id: string | null }>;
  claims: ClaimRow[];
}

function projectRow(
  row: Record<string, unknown>,
  selectCols: string
): Record<string, unknown> {
  if (!selectCols || selectCols === '*') return { ...row };
  const cols = selectCols
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const out: Record<string, unknown> = {};
  for (const col of cols) {
    if (col in row) {
      out[col] = row[col];
    }
  }
  return out;
}

function createFakeAdminClient(state: FakeState): PlaceClaimsAdminClient {
  function makeTableQuery(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let limitCount: number | null = null;
    let selectCols = '*';
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Record<string, unknown> | null = null;

    const getCollection = (): Record<string, unknown>[] => {
      if (table === 'place_details') {
        return state.places as unknown as Record<string, unknown>[];
      }
      if (table === 'master_products') {
        return state.masterProducts as unknown as Record<string, unknown>[];
      }
      if (table === 'business_claims') {
        return state.claims as unknown as Record<string, unknown>[];
      }
      return [];
    };

    const run = async (expectSingle?: 'single' | 'maybeSingle') => {
      if (mode === 'insert' && table === 'business_claims' && payload) {
        const now = new Date().toISOString();
        const row: ClaimRow = {
          id: randomUUID(),
          item_id: String(payload.item_id),
          merchant_id: (payload.merchant_id as string | null) ?? null,
          claimant_user_id: String(payload.claimant_user_id),
          business_email: String(payload.business_email),
          verification_method:
            payload.verification_method as ClaimRow['verification_method'],
          verification_token_hash: String(payload.verification_token_hash),
          status: (payload.status as ClaimRow['status']) ?? 'pending',
          verified_at: null,
          revoked_at: null,
          reviewed_by: null,
          metadata:
            (payload.metadata as Record<string, unknown> | null) ?? null,
          created_at: now,
          updated_at: now,
        };
        if (
          row.status === 'verified' &&
          state.claims.some(
            (c) => c.item_id === row.item_id && c.status === 'verified'
          )
        ) {
          return {
            data: null,
            error: {
              code: '23505',
              message:
                'duplicate key value violates unique constraint "uq_rate_business_claims_verified_item"',
            },
          };
        }
        state.claims.push(row);
        const projected = projectRow(
          row as unknown as Record<string, unknown>,
          selectCols
        );
        return {
          data: expectSingle ? projected : [projected],
          error: null,
        };
      }

      if (mode === 'update' && table === 'business_claims' && payload) {
        const matched = state.claims.filter((row) =>
          filters.every((fn) => fn(row as unknown as Record<string, unknown>))
        );
        for (const row of matched) {
          if (
            payload.status === 'verified' &&
            state.claims.some(
              (c) =>
                c.id !== row.id &&
                c.item_id === row.item_id &&
                c.status === 'verified'
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_business_claims_verified_item"',
              },
            };
          }
          Object.assign(row, payload);
        }
        const projected = matched.map((r) =>
          projectRow(r as unknown as Record<string, unknown>, selectCols)
        );
        return {
          data: expectSingle ? (projected[0] ?? null) : projected,
          error: null,
        };
      }

      let rows = getCollection().filter((row) =>
        filters.every((fn) => fn(row))
      );
      if (orders.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const ord of orders) {
            const cmp = String(a[ord.col] ?? '').localeCompare(
              String(b[ord.col] ?? '')
            );
            if (cmp !== 0) return ord.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }
      const projected = rows.map((r) => projectRow(r, selectCols));

      if (expectSingle === 'maybeSingle') {
        return { data: projected[0] ?? null, error: null };
      }
      if (expectSingle === 'single') {
        return {
          data: projected[0] ?? null,
          error: projected[0]
            ? null
            : { code: 'PGRST116', message: 'not found' },
        };
      }
      return { data: projected, error: null };
    };

    const builder: Record<string, unknown> = {
      select(cols: string) {
        selectCols = cols;
        return builder;
      },
      insert(val: Record<string, unknown>) {
        mode = 'insert';
        payload = val;
        return builder;
      },
      update(val: Record<string, unknown>) {
        mode = 'update';
        payload = val;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending !== false });
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      single() {
        return run('single');
      },
      maybeSingle() {
        return run('maybeSingle');
      },
      then(
        resolve: (val: unknown) => unknown,
        reject?: (err: unknown) => unknown
      ) {
        return run().then(resolve, reject);
      },
    };
    return builder;
  }

  return {
    schema() {
      return {
        from(table: string) {
          return makeTableQuery(table);
        },
      };
    },
  } as unknown as PlaceClaimsAdminClient;
}

function makeFakeAuth(userMap: Record<string, { id: string; email: string }>) {
  return async (
    request: Request,
    _action: string,
    headers: Record<string, string> = {}
  ) => {
    const authHeader = request.headers.get('authorization') ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const user = userMap[token];
    if (!user) {
      return {
        ok: false as const,
        response: NextResponse.json(
          {
            ok: false,
            error: 'Authentication required',
            code: 'AUTH_REQUIRED',
          },
          { status: 401, headers }
        ),
      };
    }
    return {
      ok: true as const,
      userId: user.id,
      email: user.email,
      user: { id: user.id, email: user.email } as never,
      rateClient: {} as never,
    };
  };
}

function assertPrivateNoStore(res: Response, label: string) {
  const cc = res.headers.get('cache-control') ?? '';
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${cc}"`
  );
}

describe('place-claims API (DOS/Rate#3619)', () => {
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevSecret = process.env.RATE_REVALIDATE_SECRET;
  let state: FakeState;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetPlaceClaimsRateLimitersForTests();
    state = {
      places: [
        { master_id: PLACE_ID, website: 'https://www.PhoHanoi.vn/menu' },
        { master_id: NO_WEBSITE_PLACE_ID, website: null },
      ],
      masterProducts: [
        { id: PLACE_ID, item_id: PLACE_ITEM_ID },
        { id: NO_WEBSITE_PLACE_ID, item_id: NO_WEBSITE_ITEM_ID },
      ],
      claims: [],
    };
    setPlaceClaimsTestOverrides({
      adminClient: createFakeAdminClient(state),
      authenticate: makeFakeAuth({
        'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
        'token-user-b': { id: USER_B, email: 'manager@phohanoi.vn' },
      }),
    });
  });

  afterEach(() => {
    resetPlaceClaimsTestOverrides();
    if (prevModSecret === undefined)
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    else process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
    if (prevRevSecret === undefined) delete process.env.RATE_REVALIDATE_SECRET;
    else process.env.RATE_REVALIDATE_SECRET = prevRevSecret;
  });

  it('normalizes website hosts and matches business emails stripping leading www.', () => {
    assert.equal(
      normalizeWebsiteHost('https://www.PhoHanoi.vn/contact'),
      'phohanoi.vn'
    );
    assert.equal(normalizeWebsiteHost('cafe.example.com'), 'cafe.example.com');
    assert.equal(normalizeWebsiteHost('javascript:alert(1)'), null);
    assert.equal(normalizeWebsiteHost(null), null);

    const validEmail = normalizeBusinessEmail('  Owner@PhoHanoi.vn ');
    assert.equal(validEmail.ok, true);
    if (validEmail.ok) {
      assert.equal(validEmail.email, 'owner@phohanoi.vn');
      assert.equal(
        doesEmailMatchWebsiteHost(validEmail.domain, 'phohanoi.vn'),
        true
      );
      assert.equal(
        doesEmailMatchWebsiteHost(validEmail.domain, 'other.vn'),
        false
      );
    }
    assert.equal(normalizeBusinessEmail('not-an-email').ok, false);
  });

  it('handles GET /places/[id]/claim for unauthenticated, invalid ID, and missing place', async () => {
    const badIdRes = await getPlaceClaim(
      new NextRequest('http://localhost/api/v1/rate/places/not-a-uuid/claim'),
      { params: Promise.resolve({ id: 'not-a-uuid' }) }
    );
    assert.equal(badIdRes.status, 400);
    assertPrivateNoStore(badIdRes, 'GET invalid id');

    const missingRes = await getPlaceClaim(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${UNKNOWN_PLACE_ID}/claim`
      ),
      { params: Promise.resolve({ id: UNKNOWN_PLACE_ID }) }
    );
    assert.equal(missingRes.status, 404);
    assertPrivateNoStore(missingRes, 'GET missing place');

    const unauthRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(unauthRes.status, 200);
    assertPrivateNoStore(unauthRes, 'GET unauth');
    const unauthJson = (await unauthRes.json()) as {
      ok: boolean;
      data: {
        place_id: string;
        has_verified_owner: boolean;
        is_verified_owner: boolean;
        website_host: string | null;
        my_claim: unknown;
      };
    };
    assert.equal(unauthJson.ok, true);
    assert.equal(unauthJson.data.place_id, PLACE_ID);
    assert.equal(unauthJson.data.has_verified_owner, false);
    assert.equal(unauthJson.data.is_verified_owner, false);
    assert.equal(unauthJson.data.website_host, 'phohanoi.vn');
    assert.equal(unauthJson.data.my_claim, null);
  });

  it('enforces auth, origin check, domain_email matching, duplicate 409, and dns_txt one-time token without leaking hash', async () => {
    // Disallowed cross-origin POST -> 403
    const evilOriginRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'domain_email',
          business_email: 'owner@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(evilOriginRes.status, 403);
    assertPrivateNoStore(evilOriginRes, 'POST evil origin');

    // Unauthenticated POST -> 401
    const unauthRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          verification_method: 'domain_email',
          business_email: 'owner@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(unauthRes.status, 401);
    assertPrivateNoStore(unauthRes, 'POST unauth');

    // domain_email mismatch -> 400
    const mismatchRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'domain_email',
          business_email: 'owner@gmail.com',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(mismatchRes.status, 400);
    assertPrivateNoStore(mismatchRes, 'POST domain mismatch');
    const mismatchJson = (await mismatchRes.json()) as { code: string };
    assert.equal(mismatchJson.code, 'EMAIL_DOMAIN_MISMATCH');

    // domain_email match -> 201
    const domainRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'domain_email',
          business_email: 'Owner@phohanoi.vn',
          evidence_note: 'Founder and owner',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(domainRes.status, 201);
    assertPrivateNoStore(domainRes, 'POST domain_email 201');
    const domainJson = (await domainRes.json()) as {
      ok: boolean;
      data: { claim: Record<string, unknown>; dns_txt_record?: string };
    };
    assert.equal(domainJson.ok, true);
    assert.equal(domainJson.data.claim.status, 'pending');
    assert.equal(domainJson.data.claim.business_email, 'owner@phohanoi.vn');
    assert.equal('verification_token_hash' in domainJson.data.claim, false);
    assert.equal(domainJson.data.dns_txt_record, undefined);

    // Duplicate pending claim by same user -> 409
    const dupRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'manual_docs',
          business_email: 'owner@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(dupRes.status, 409);
    assertPrivateNoStore(dupRes, 'POST duplicate 409');
    const dupJson = (await dupRes.json()) as { code: string };
    assert.equal(dupJson.code, 'CLAIM_ALREADY_PENDING');

    // User B submits dns_txt -> 201 with one-time dns_txt_record and SHA-256 hash stored
    const dnsRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-b',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'dns_txt',
          business_email: 'ops@agency.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(dnsRes.status, 201);
    assertPrivateNoStore(dnsRes, 'POST dns_txt 201');
    const dnsJson = (await dnsRes.json()) as {
      data: { claim: Record<string, unknown>; dns_txt_record?: string };
    };
    assert.ok(
      typeof dnsJson.data.dns_txt_record === 'string' &&
        dnsJson.data.dns_txt_record.startsWith('rate-verify=')
    );
    assert.equal('verification_token_hash' in dnsJson.data.claim, false);
    const rawToken = dnsJson.data.dns_txt_record!.slice('rate-verify='.length);
    const expectedHash = createHash('sha256').update(rawToken).digest('hex');
    const storedDnsRow = state.claims.find(
      (c) => c.id === dnsJson.data.claim.id
    );
    assert.equal(storedDnsRow?.verification_token_hash, expectedHash);

    // Authenticated GET returns my_claim without verification_token_hash
    const getUserBRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-b' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(getUserBRes.status, 200);
    assertPrivateNoStore(getUserBRes, 'GET user B');
    const getUserBJson = (await getUserBRes.json()) as {
      data: {
        is_verified_owner: boolean;
        my_claim: Record<string, unknown> | null;
      };
    };
    assert.equal(getUserBJson.data.is_verified_owner, false);
    assert.equal(getUserBJson.data.my_claim?.id, dnsJson.data.claim.id);
    assert.equal(
      'verification_token_hash' in (getUserBJson.data.my_claim ?? {}),
      false
    );
  });

  it('protects admin endpoints with timing-safe secret, reviews claims, handles 23505 conflict as 409, and blocks new claims once verified', async () => {
    // Create two pending claims on the same place
    const claimARes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'domain_email',
          business_email: 'owner@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const claimAId = (
      (await claimARes.json()) as { data: { claim: { id: string } } }
    ).data.claim.id;

    const claimBRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-b',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'manual_docs',
          business_email: 'manager@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const claimBId = (
      (await claimBRes.json()) as { data: { claim: { id: string } } }
    ).data.claim.id;

    // Missing admin token -> 401
    const unauthAdminGet = await getAdminClaims(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims')
    );
    assert.equal(unauthAdminGet.status, 401);
    assertPrivateNoStore(unauthAdminGet, 'admin GET 401');

    // Wrong admin token -> 401
    const badAdminPatch = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': 'wrong-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'verified' }),
      })
    );
    assert.equal(badAdminPatch.status, 401);
    assertPrivateNoStore(badAdminPatch, 'admin PATCH 401');

    // Admin GET list pending claims omits verification_token_hash
    const adminListRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(adminListRes.status, 200);
    assertPrivateNoStore(adminListRes, 'admin GET 200');
    const adminListJson = (await adminListRes.json()) as {
      data: { claims: Array<Record<string, unknown>> };
    };
    assert.equal(adminListJson.data.claims.length, 2);
    for (const row of adminListJson.data.claims) {
      assert.equal('verification_token_hash' in row, false);
    }

    // Admin approves claim A -> 200 verified
    const approveARes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: claimAId,
          status: 'verified',
          reviewed_by: 'ops-alice',
          note: 'Verified domain email',
        }),
      })
    );
    assert.equal(approveARes.status, 200);
    assertPrivateNoStore(approveARes, 'admin PATCH verify 200');
    const approveAJson = (await approveARes.json()) as {
      data: { claim: Record<string, unknown> };
    };
    assert.equal(approveAJson.data.claim.status, 'verified');
    assert.equal(approveAJson.data.claim.reviewed_by, 'ops-alice');
    assert.ok(typeof approveAJson.data.claim.verified_at === 'string');
    assert.equal('verification_token_hash' in approveAJson.data.claim, false);

    // Admin tries to approve claim B for same item_id -> 409 unique conflict
    const conflictBRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: claimBId,
          status: 'verified',
        }),
      })
    );
    assert.equal(conflictBRes.status, 409);
    assertPrivateNoStore(conflictBRes, 'admin PATCH conflict 409');

    // User A GET now reports is_verified_owner: true
    const verifiedGetRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const verifiedGetJson = (await verifiedGetRes.json()) as {
      data: { has_verified_owner: boolean; is_verified_owner: boolean };
    };
    assert.equal(verifiedGetJson.data.has_verified_owner, true);
    assert.equal(verifiedGetJson.data.is_verified_owner, true);

    // New claim on already-verified place -> 409 ALREADY_VERIFIED
    const alreadyVerifiedPost = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-b',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'manual_docs',
          business_email: 'manager@phohanoi.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(alreadyVerifiedPost.status, 409);
    assertPrivateNoStore(alreadyVerifiedPost, 'POST already verified 409');
    const alreadyVerifiedJson = (await alreadyVerifiedPost.json()) as {
      code: string;
    };
    assert.equal(alreadyVerifiedJson.code, 'ALREADY_VERIFIED');

    // Admin rejects claim B -> 200 rejected
    const rejectBRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: claimBId,
          status: 'rejected',
          note: 'Insufficient docs',
        }),
      })
    );
    assert.equal(rejectBRes.status, 200);
    const rejectBJson = (await rejectBRes.json()) as {
      data: { claim: { status: string } };
    };
    assert.equal(rejectBJson.data.claim.status, 'rejected');

    // Admin revokes claim A -> 200 revoked with revoked_at
    const revokeARes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: claimAId,
          status: 'revoked',
          note: 'Ownership transferred',
        }),
      })
    );
    assert.equal(revokeARes.status, 200);
    const revokeAJson = (await revokeARes.json()) as {
      data: { claim: { status: string; revoked_at: string | null } };
    };
    assert.equal(revokeAJson.data.claim.status, 'revoked');
    assert.ok(typeof revokeAJson.data.claim.revoked_at === 'string');

    // OPTIONS preflight checks
    const optOk = await optionsPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://rate.vn' },
      })
    );
    assert.equal(optOk.status, 204);
    assertPrivateNoStore(optOk, 'OPTIONS place claim 204');

    const optAdminBad = await optionsAdminClaims(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      })
    );
    assert.equal(optAdminBad.status, 403);
    assertPrivateNoStore(optAdminBad, 'OPTIONS admin claims 403');
  });

  it('rejects domain_email when place has no website and allows manual_docs instead', async () => {
    const noWebDomainRes = await postPlaceClaim(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${NO_WEBSITE_PLACE_ID}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            verification_method: 'domain_email',
            business_email: 'owner@phohanoi.vn',
          }),
        }
      ),
      { params: Promise.resolve({ id: NO_WEBSITE_PLACE_ID }) }
    );
    assert.equal(noWebDomainRes.status, 400);
    const noWebDomainJson = (await noWebDomainRes.json()) as { code: string };
    assert.equal(noWebDomainJson.code, 'PLACE_WEBSITE_MISSING');

    const manualRes = await postPlaceClaim(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${NO_WEBSITE_PLACE_ID}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            verification_method: 'manual_docs',
            business_email: 'owner@phohanoi.vn',
          }),
        }
      ),
      { params: Promise.resolve({ id: NO_WEBSITE_PLACE_ID }) }
    );
    assert.equal(manualRes.status, 201);
    assertPrivateNoStore(manualRes, 'POST manual_docs 201');
  });
});
