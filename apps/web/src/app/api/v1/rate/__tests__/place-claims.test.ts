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
  toPlaceClaimApiItem,
  verifyPlaceClaimDnsTxt,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import {
  GET as getPlaceClaim,
  OPTIONS as optionsPlaceClaim,
  PATCH as patchPlaceClaim,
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
  items?: Array<{ id: string; name: string | null; slug: string | null }>;
  claims: ClaimRow[];
  subscriptions?: Array<{
    item_id: string;
    verified_badge: boolean;
    claim_id: string | null;
  }>;
  onBeforeClaimUpdate?: () => void;
  itemsLookupError?: { code?: string; message: string } | 'throw' | null;
  itemsInLookups?: Array<readonly unknown[]>;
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
      if (table === 'items') {
        return (state.items ?? []) as unknown as Record<string, unknown>[];
      }
      if (table === 'business_claims') {
        return state.claims as unknown as Record<string, unknown>[];
      }
      if (table === 'business_subscriptions') {
        return (state.subscriptions ?? []) as unknown as Record<
          string,
          unknown
        >[];
      }
      return [];
    };

    const run = async (expectSingle?: 'single' | 'maybeSingle') => {
      if (table === 'items' && mode === 'select' && state.itemsLookupError) {
        if (state.itemsLookupError === 'throw') {
          throw new Error('simulated items lookup network error');
        }
        return { data: null, error: state.itemsLookupError };
      }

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
        if (state.onBeforeClaimUpdate) {
          const hook = state.onBeforeClaimUpdate;
          state.onBeforeClaimUpdate = undefined;
          hook();
        }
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
      in(col: string, vals: readonly unknown[]) {
        if (table === 'items' && col === 'id') {
          state.itemsInLookups?.push([...vals]);
        }
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      neq(col: string, val: unknown) {
        filters.push((row) => row[col] !== val);
        return builder;
      },
      is(col: string, val: unknown) {
        filters.push((row) => (row[col] ?? null) === val);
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

function createFakeUserRateClient(
  state: FakeState,
  userId: string,
  onSelect?: (table: string, cols: string) => void
) {
  const baseClient = createFakeAdminClient(state);
  const rateSchema = baseClient.schema('rate');
  return {
    from(table: string) {
      const q = rateSchema.from(table);
      const origSelect = q.select.bind(q);
      q.select = ((cols: string) => {
        onSelect?.(table, cols);
        const res = origSelect(cols);
        if (table === 'business_claims') {
          res.eq('claimant_user_id', userId);
        }
        return res;
      }) as typeof q.select;
      return q;
    },
  };
}

function makeFakeAuth(
  userMap: Record<string, { id: string; email: string }>,
  state?: FakeState,
  onUserSelect?: (table: string, cols: string) => void
) {
  return async (
    request: Request,
    _action: string,
    headers: Record<string, string> = {}
  ) => {
    const authHeader = (request.headers.get('authorization') ?? '').trim();
    if (authHeader) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      const user = userMap[token];
      if (!user) {
        return {
          ok: false as const,
          response: NextResponse.json(
            {
              ok: false,
              error: 'Invalid or expired authentication token',
              code: 'AUTH_INVALID',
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
        rateClient: (state
          ? createFakeUserRateClient(state, user.id, onUserSelect)
          : {}) as never,
      };
    }

    const cookieHeader = (request.headers.get('cookie') ?? '').trim();
    if (
      cookieHeader &&
      /(?:^|;\s*)sb-[a-z0-9_-]+-auth-token/i.test(cookieHeader)
    ) {
      return {
        ok: false as const,
        response: NextResponse.json(
          {
            ok: false,
            error: 'Invalid or expired authentication token',
            code: 'AUTH_INVALID',
          },
          { status: 401, headers }
        ),
      };
    }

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
      authenticate: makeFakeAuth(
        {
          'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
          'token-user-b': { id: USER_B, email: 'manager@phohanoi.vn' },
        },
        state
      ),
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

  it('enforces strict admin state transitions and optimistic concurrency guard (DOS/Rate#3631)', async () => {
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

    // pending -> revoked is disallowed (409 INVALID_STATE_TRANSITION)
    const pendingToRevoked = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'revoked' }),
      })
    );
    assert.equal(pendingToRevoked.status, 409);
    assert.equal(
      ((await pendingToRevoked.json()) as { code: string }).code,
      'INVALID_STATE_TRANSITION'
    );

    // pending -> verified (ok)
    const verifyA = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'verified' }),
      })
    );
    assert.equal(verifyA.status, 200);

    // verified -> rejected is disallowed
    const verifiedToRejected = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'rejected' }),
      })
    );
    assert.equal(verifiedToRejected.status, 409);
    assert.equal(
      ((await verifiedToRejected.json()) as { code: string }).code,
      'INVALID_STATE_TRANSITION'
    );

    // verified -> verified (same-status no-op) is disallowed
    const verifiedToVerified = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'verified' }),
      })
    );
    assert.equal(verifiedToVerified.status, 409);
    assert.equal(
      ((await verifiedToVerified.json()) as { code: string }).code,
      'INVALID_STATE_TRANSITION'
    );

    // verified -> revoked (ok), then revoked -> verified is disallowed
    const revokeA = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'revoked' }),
      })
    );
    assert.equal(revokeA.status, 200);

    const revokedToVerified = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimAId, status: 'verified' }),
      })
    );
    assert.equal(revokedToVerified.status, 409);
    assert.equal(
      ((await revokedToVerified.json()) as { code: string }).code,
      'INVALID_STATE_TRANSITION'
    );

    // pending -> rejected (ok), then rejected -> verified is disallowed
    const rejectB = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimBId, status: 'rejected' }),
      })
    );
    assert.equal(rejectB.status, 200);

    const rejectedToVerified = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimBId, status: 'verified' }),
      })
    );
    assert.equal(rejectedToVerified.status, 409);
    assert.equal(
      ((await rejectedToVerified.json()) as { code: string }).code,
      'INVALID_STATE_TRANSITION'
    );

    // Concurrent admin race: claim status mutates between SELECT and guarded UPDATE -> 409 CLAIM_STATE_CONFLICT
    const claimCRes = await postPlaceClaim(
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
    const claimCId = (
      (await claimCRes.json()) as { data: { claim: { id: string } } }
    ).data.claim.id;

    state.onBeforeClaimUpdate = () => {
      const target = state.claims.find((c) => c.id === claimCId);
      if (target) target.status = 'rejected';
    };

    const raceRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimCId, status: 'verified' }),
      })
    );
    assert.equal(raceRes.status, 409);
    assertPrivateNoStore(raceRes, 'admin PATCH concurrent race');
    assert.equal(
      ((await raceRes.json()) as { code: string }).code,
      'CLAIM_STATE_CONFLICT'
    );
  });

  it('propagates 401 on GET /claim for invalid/expired Bearer or Supabase auth cookie while keeping non-auth cookies anonymous', async () => {
    // Expired or invalid Bearer token -> 401 AUTH_INVALID (not 200 anonymous)
    const expiredBearerRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer expired-token-xyz' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(expiredBearerRes.status, 401);
    assertPrivateNoStore(expiredBearerRes, 'GET expired bearer');
    assert.equal(
      ((await expiredBearerRes.json()) as { code: string }).code,
      'AUTH_INVALID'
    );

    // Malformed Authorization header -> 401 AUTH_INVALID
    const malformedAuthRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(malformedAuthRes.status, 401);
    assertPrivateNoStore(malformedAuthRes, 'GET malformed auth');
    assert.equal(
      ((await malformedAuthRes.json()) as { code: string }).code,
      'AUTH_INVALID'
    );

    // Expired Supabase auth cookie -> 401 AUTH_INVALID
    const expiredCookieRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Cookie: 'sb-gulptwduchsjcsbndmua-auth-token=expired' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(expiredCookieRes.status, 401);
    assertPrivateNoStore(expiredCookieRes, 'GET expired supabase cookie');
    assert.equal(
      ((await expiredCookieRes.json()) as { code: string }).code,
      'AUTH_INVALID'
    );

    // Non-auth browser cookie (NEXT_LOCALE=vi) -> 200 anonymous
    const localeCookieRes = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Cookie: 'NEXT_LOCALE=vi' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(localeCookieRes.status, 200);
    assertPrivateNoStore(localeCookieRes, 'GET non-auth cookie');
    const localeJson = (await localeCookieRes.json()) as {
      ok: boolean;
      data: { my_claim: unknown; is_verified_owner: boolean };
    };
    assert.equal(localeJson.ok, true);
    assert.equal(localeJson.data.my_claim, null);
    assert.equal(localeJson.data.is_verified_owner, false);
  });

  it('enforces real DNS TXT verification for creation, claimant PATCH self-verification, and admin approval', async () => {
    // Rejects dns_txt when place has no website_host -> 400 PLACE_WEBSITE_REQUIRED
    const noWebsiteDnsRes = await postPlaceClaim(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${NO_WEBSITE_PLACE_ID}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            verification_method: 'dns_txt',
            business_email: 'owner@example.vn',
          }),
        }
      ),
      { params: Promise.resolve({ id: NO_WEBSITE_PLACE_ID }) }
    );
    assert.equal(noWebsiteDnsRes.status, 400);
    assert.equal(
      ((await noWebsiteDnsRes.json()) as { code: string }).code,
      'PLACE_WEBSITE_REQUIRED'
    );

    // Rejects invalid/local/IP hosts directly in verifyPlaceClaimDnsTxt
    const dummyHash = createHash('sha256').update('a'.repeat(48)).digest('hex');
    assert.equal(await verifyPlaceClaimDnsTxt('localhost', dummyHash), false);
    assert.equal(await verifyPlaceClaimDnsTxt('127.0.0.1', dummyHash), false);
    assert.equal(await verifyPlaceClaimDnsTxt('foo.local', dummyHash), false);
    assert.equal(await verifyPlaceClaimDnsTxt('db.internal', dummyHash), false);

    // Create dns_txt claim on PLACE_ID (website phohanoi.vn)
    const dnsCreateRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'dns_txt',
          business_email: 'ops@agency.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(dnsCreateRes.status, 201);
    const dnsCreateJson = (await dnsCreateRes.json()) as {
      data: {
        claim: { id: string; metadata: Record<string, unknown> | null };
        dns_txt_record: string;
      };
    };
    const claimId = dnsCreateJson.data.claim.id;
    const dnsRecord = dnsCreateJson.data.dns_txt_record;
    assert.equal(
      dnsCreateJson.data.claim.metadata?.dns_txt_host,
      'phohanoi.vn'
    );

    // Mock DNS with no matching TXT record
    let dnsMap: Record<string, string[][]> = {
      'phohanoi.vn': [['v=spf1 include:_spf.google.com ~all']],
    };
    setPlaceClaimsTestOverrides({
      adminClient: createFakeAdminClient(state),
      authenticate: makeFakeAuth(
        {
          'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
          'token-user-b': { id: USER_B, email: 'manager@phohanoi.vn' },
        },
        state
      ),
      resolveTxt: async (hostname: string) => dnsMap[hostname] ?? [],
    });

    // Admin approval without DNS TXT record -> 409 DNS_TXT_NOT_VERIFIED
    const adminNoDnsRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimId, status: 'verified' }),
      })
    );
    assert.equal(adminNoDnsRes.status, 409);
    assert.equal(
      ((await adminNoDnsRes.json()) as { code: string }).code,
      'DNS_TXT_NOT_VERIFIED'
    );

    // Claimant PATCH without DNS TXT record -> 409 DNS_TXT_NOT_VERIFIED
    const selfNoDnsRes = await patchPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(selfNoDnsRes.status, 409);
    assertPrivateNoStore(selfNoDnsRes, 'PATCH dns not verified');
    assert.equal(
      ((await selfNoDnsRes.json()) as { code: string }).code,
      'DNS_TXT_NOT_VERIFIED'
    );

    // Publish split TXT chunks on _rate-verify.phohanoi.vn -> claimant PATCH succeeds
    dnsMap = {
      '_rate-verify.phohanoi.vn': [
        [dnsRecord.slice(0, 18), dnsRecord.slice(18)],
      ],
    };
    const selfOkRes = await patchPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(selfOkRes.status, 200);
    assertPrivateNoStore(selfOkRes, 'PATCH dns verified');
    const selfOkJson = (await selfOkRes.json()) as {
      ok: boolean;
      data: {
        claim: {
          status: string;
          reviewed_by: string | null;
          metadata: Record<string, unknown> | null;
        };
      };
    };
    assert.equal(selfOkJson.ok, true);
    assert.equal(selfOkJson.data.claim.status, 'verified');
    assert.equal(selfOkJson.data.claim.reviewed_by, 'dns_txt_auto');
    assert.equal(
      typeof selfOkJson.data.claim.metadata?.dns_txt_verified_at,
      'string'
    );

    // Revoke claim A and test admin approval of User B dns_txt with matching DNS record
    await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ claim_id: claimId, status: 'revoked' }),
      })
    );

    const dnsBCreateRes = await postPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-user-b',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_method: 'dns_txt',
          business_email: 'manager@agency.vn',
        }),
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const dnsBJson = (await dnsBCreateRes.json()) as {
      data: { claim: { id: string }; dns_txt_record: string };
    };
    dnsMap = {
      'phohanoi.vn': [[dnsBJson.data.dns_txt_record]],
    };

    const adminDnsOkRes = await patchAdminClaim(
      new NextRequest('http://localhost/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          claim_id: dnsBJson.data.claim.id,
          status: 'verified',
          reviewed_by: 'ops-bob',
        }),
      })
    );
    assert.equal(adminDnsOkRes.status, 200);
    const adminDnsOkJson = (await adminDnsOkRes.json()) as {
      data: {
        claim: {
          status: string;
          metadata: Record<string, unknown> | null;
        };
      };
    };
    assert.equal(adminDnsOkJson.data.claim.status, 'verified');
    assert.equal(
      typeof adminDnsOkJson.data.claim.metadata?.dns_txt_verified_at,
      'string'
    );
  });

  it('allows nullable business_email in serializer and fails closed when master_products.item_id is unlinked', async () => {
    const serialized = toPlaceClaimApiItem({
      id: randomUUID(),
      item_id: PLACE_ITEM_ID,
      merchant_id: null,
      business_email: null,
      verification_method: 'platform_oauth',
      status: 'verified',
      verified_at: new Date().toISOString(),
      revoked_at: null,
      reviewed_by: 'oauth',
      metadata: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    assert.ok(serialized);
    assert.equal(serialized.business_email, null);

    // Unlinked master_products.item_id -> 409 PLACE_ITEM_UNLINKED
    const unlinkedPlaceId = '44444444-4444-4444-8444-444444444444';
    state.places.push({
      master_id: unlinkedPlaceId,
      website: 'https://unlinked.vn',
    });
    state.masterProducts.push({ id: unlinkedPlaceId, item_id: null });

    const unlinkedRes = await getPlaceClaim(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${unlinkedPlaceId}/claim`
      ),
      { params: Promise.resolve({ id: unlinkedPlaceId }) }
    );
    assert.equal(unlinkedRes.status, 409);
    assert.equal(
      ((await unlinkedRes.json()) as { code: string }).code,
      'PLACE_ITEM_UNLINKED'
    );
  });

  it('serves GET /claim via least-privilege readClient and user-scoped rateClient even when adminClient is null or returns Legacy API keys are disabled', async () => {
    const claimId = randomUUID();
    state.claims.push({
      id: claimId,
      item_id: PLACE_ITEM_ID,
      merchant_id: null,
      claimant_user_id: USER_A,
      business_email: 'owner@phohanoi.vn',
      verification_method: 'domain_email',
      verification_token_hash: 'secret-hash-must-not-be-selected',
      status: 'pending',
      verified_at: null,
      revoked_at: null,
      reviewed_by: 'internal-admin',
      metadata: { internal: true },
      created_at: '2026-12-10T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    });
    state.subscriptions = [
      { item_id: PLACE_ITEM_ID, verified_badge: true, claim_id: claimId },
    ];

    const userSelects: Array<{ table: string; cols: string }> = [];

    // 1. adminClient is null -> GET /claim still returns 200 using readClient + auth.rateClient
    setPlaceClaimsTestOverrides({
      readClient: createFakeAdminClient(state),
      adminClient: null,
      authenticate: makeFakeAuth(
        {
          'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
        },
        state,
        (table, cols) => userSelects.push({ table, cols })
      ),
    });

    const resNullAdmin = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resNullAdmin.status, 200);
    const jsonNullAdmin = (await resNullAdmin.json()) as {
      ok: boolean;
      data: {
        has_verified_owner: boolean;
        is_verified_owner: boolean;
        website_host: string | null;
        my_claim: {
          id: string;
          status: string;
          reviewed_by: string | null;
          metadata: Record<string, unknown> | null;
        } | null;
      };
    };
    assert.equal(jsonNullAdmin.ok, true);
    assert.equal(jsonNullAdmin.data.has_verified_owner, true);
    assert.equal(jsonNullAdmin.data.is_verified_owner, false);
    assert.equal(jsonNullAdmin.data.website_host, 'phohanoi.vn');
    assert.equal(jsonNullAdmin.data.my_claim?.id, claimId);
    assert.equal(jsonNullAdmin.data.my_claim?.reviewed_by, null);
    assert.equal(jsonNullAdmin.data.my_claim?.metadata, null);

    // Assert user-scoped SELECT on business_claims only selects the 11 columns granted to authenticated
    const claimSelect = userSelects.find((s) => s.table === 'business_claims');
    assert.ok(
      claimSelect,
      'expected user-scoped SELECT on rate.business_claims'
    );
    const selectedCols = claimSelect.cols
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    assert.deepEqual(selectedCols, [
      'id',
      'item_id',
      'merchant_id',
      'claimant_user_id',
      'business_email',
      'verification_method',
      'status',
      'verified_at',
      'revoked_at',
      'created_at',
      'updated_at',
    ]);
    assert.equal(selectedCols.includes('metadata'), false);
    assert.equal(selectedCols.includes('reviewed_by'), false);
    assert.equal(selectedCols.includes('verification_token_hash'), false);

    // 2. Unclaimed subscription (verified_badge=true, claim_id=null) + adminClient returns "Legacy API keys are disabled" -> has_verified_owner stays false and GET /claim returns 200 cleanly
    state.subscriptions = [
      { item_id: PLACE_ITEM_ID, verified_badge: true, claim_id: null },
    ];
    const legacyErrorAdminClient = {
      schema() {
        return {
          from() {
            const builder: Record<string, unknown> = {
              select: () => builder,
              eq: () => builder,
              is: () => builder,
              order: () => builder,
              limit: () => builder,
              then: (resolveFn: (v: unknown) => unknown) =>
                Promise.resolve({
                  data: null,
                  error: { message: 'Legacy API keys are disabled' },
                }).then(resolveFn),
            };
            return builder;
          },
        };
      },
    } as unknown as PlaceClaimsAdminClient;

    setPlaceClaimsTestOverrides({
      readClient: createFakeAdminClient(state),
      adminClient: legacyErrorAdminClient,
      authenticate: makeFakeAuth(
        {
          'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
        },
        state
      ),
    });

    const resLegacyErr = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resLegacyErr.status, 200);
    const jsonLegacyErr = (await resLegacyErr.json()) as {
      ok: boolean;
      data: {
        has_verified_owner: boolean;
        is_verified_owner: boolean;
        my_claim: { id: string } | null;
      };
    };
    assert.equal(jsonLegacyErr.ok, true);
    assert.equal(jsonLegacyErr.data.has_verified_owner, false);
    assert.equal(jsonLegacyErr.data.is_verified_owner, false);
    assert.equal(jsonLegacyErr.data.my_claim?.id, claimId);

    // 3. Revoked claim (status='verified' with non-null revoked_at) must NOT be treated as active verified owner
    state.subscriptions = [];
    state.claims[0]!.status = 'verified';
    state.claims[0]!.revoked_at = '2026-12-10T01:00:00.000Z';

    setPlaceClaimsTestOverrides({
      readClient: createFakeAdminClient(state),
      adminClient: createFakeAdminClient(state),
      authenticate: makeFakeAuth(
        {
          'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
        },
        state
      ),
    });

    const resRevoked = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resRevoked.status, 200);
    const jsonRevoked = (await resRevoked.json()) as {
      ok: boolean;
      data: {
        has_verified_owner: boolean;
        is_verified_owner: boolean;
        my_claim: { id: string } | null;
      };
    };
    assert.equal(jsonRevoked.ok, true);
    assert.equal(jsonRevoked.data.has_verified_owner, false);
    assert.equal(jsonRevoked.data.is_verified_owner, false);
    assert.equal(jsonRevoked.data.my_claim?.id, claimId);

    // 4. When userRateClient is absent, GET /claim falls back to adminClient to load my_claim
    setPlaceClaimsTestOverrides({
      readClient: createFakeAdminClient(state),
      adminClient: createFakeAdminClient(state),
      authenticate: makeFakeAuth({
        'token-user-a': { id: USER_A, email: 'owner@phohanoi.vn' },
      }),
    });

    const resFallbackMyClaim = await getPlaceClaim(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/claim`, {
        headers: { Authorization: 'Bearer token-user-a' },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resFallbackMyClaim.status, 200);
    const jsonFallbackMyClaim = (await resFallbackMyClaim.json()) as {
      ok: boolean;
      data: {
        has_verified_owner: boolean;
        is_verified_owner: boolean;
        my_claim: { id: string } | null;
      };
    };
    assert.equal(jsonFallbackMyClaim.ok, true);
    assert.equal(jsonFallbackMyClaim.data.my_claim?.id, claimId);
    assert.equal(jsonFallbackMyClaim.data.is_verified_owner, false);
  });

  it('enriches GET /admin/place-claims with place_title and place_slug via a single batched items lookup and falls back cleanly on missing rows or soft errors (DOS/Rate#3699)', async () => {
    const MISSING_ITEM_ID = '77777777-7777-4777-8777-777777777777';

    state.items = [
      {
        id: PLACE_ITEM_ID,
        name: 'Phở Hà Nội Chính Hiệu',
        slug: 'pho-ha-noi-chinh-hieu',
      },
      {
        id: NO_WEBSITE_ITEM_ID,
        name: 'Bún Chả Hàng Quạt',
        slug: 'bun-cha-hang-quat',
      },
    ];
    state.itemsInLookups = [];

    // 1. Empty claims list performs zero items lookups
    const emptyRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(emptyRes.status, 200);
    assertPrivateNoStore(emptyRes, 'admin claims GET empty 200');
    assert.equal(state.itemsInLookups.length, 0);

    // 2. Seed 4 pending claims: 2 sharing PLACE_ITEM_ID, 1 for NO_WEBSITE_ITEM_ID, 1 referencing missing item
    const makeClaim = (
      id: string,
      itemId: string,
      email: string,
      createdAt: string
    ): ClaimRow => ({
      id,
      item_id: itemId,
      merchant_id: null,
      claimant_user_id: USER_A,
      business_email: email,
      verification_method: 'manual_docs',
      verification_token_hash: 'hidden-token-hash',
      status: 'pending',
      verified_at: null,
      revoked_at: null,
      reviewed_by: null,
      metadata: { evidence_note: 'Submitted business license' },
      created_at: createdAt,
      updated_at: createdAt,
    });

    state.claims.push(
      makeClaim(
        '66666666-6666-4666-8666-666666666601',
        PLACE_ITEM_ID,
        'owner1@phohanoi.vn',
        '2026-12-01T10:00:00.000Z'
      ),
      makeClaim(
        '66666666-6666-4666-8666-666666666602',
        PLACE_ITEM_ID,
        'owner2@phohanoi.vn',
        '2026-12-01T10:01:00.000Z'
      ),
      makeClaim(
        '66666666-6666-4666-8666-666666666603',
        NO_WEBSITE_ITEM_ID,
        'owner@buncha.vn',
        '2026-12-01T10:02:00.000Z'
      ),
      makeClaim(
        '66666666-6666-4666-8666-666666666604',
        MISSING_ITEM_ID,
        'deleted@example.vn',
        '2026-12-01T10:03:00.000Z'
      )
    );

    // 3. Unauthorized request on a populated queue returns 401 before touching DB enrichment
    const unauthRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': 'bad-secret' },
        }
      )
    );
    assert.equal(unauthRes.status, 401);
    assertPrivateNoStore(unauthRes, 'admin claims GET 401');
    assert.equal(state.itemsInLookups.length, 0);

    const enrichedRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(enrichedRes.status, 200);
    assertPrivateNoStore(enrichedRes, 'admin claims GET enriched 200');

    // Exactly ONE batched lookup with deduplicated item IDs (no N+1)
    assert.equal(state.itemsInLookups.length, 1);
    assert.deepEqual(state.itemsInLookups[0], [
      PLACE_ITEM_ID,
      NO_WEBSITE_ITEM_ID,
      MISSING_ITEM_ID,
    ]);

    const enrichedJson = (await enrichedRes.json()) as {
      ok: boolean;
      data: {
        claims: Array<
          Record<string, unknown> & {
            id: string;
            item_id: string;
            place_title: string | null;
            place_slug: string | null;
          }
        >;
      };
    };
    assert.equal(enrichedJson.ok, true);
    assert.equal(enrichedJson.data.claims.length, 4);
    for (const row of enrichedJson.data.claims) {
      assert.equal('verification_token_hash' in row, false);
    }
    assert.equal(
      enrichedJson.data.claims[0]?.place_title,
      'Phở Hà Nội Chính Hiệu'
    );
    assert.equal(
      enrichedJson.data.claims[0]?.place_slug,
      'pho-ha-noi-chinh-hieu'
    );
    assert.equal(
      enrichedJson.data.claims[1]?.place_title,
      'Phở Hà Nội Chính Hiệu'
    );
    assert.equal(
      enrichedJson.data.claims[1]?.place_slug,
      'pho-ha-noi-chinh-hieu'
    );
    assert.equal(enrichedJson.data.claims[2]?.place_title, 'Bún Chả Hàng Quạt');
    assert.equal(enrichedJson.data.claims[2]?.place_slug, 'bun-cha-hang-quat');
    assert.equal(enrichedJson.data.claims[3]?.place_title, null);
    assert.equal(enrichedJson.data.claims[3]?.place_slug, null);
    assert.equal(enrichedJson.data.claims[3]?.item_id, MISSING_ITEM_ID);

    // 4. Soft lookup DB error degrades cleanly to null place_title/place_slug with HTTP 200
    state.itemsLookupError = {
      code: '57014',
      message: 'statement timeout on items',
    };
    const softErrorRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(softErrorRes.status, 200);
    assertPrivateNoStore(softErrorRes, 'admin claims GET soft error 200');
    const softErrorJson = (await softErrorRes.json()) as {
      ok: boolean;
      data: {
        claims: Array<{
          place_title: string | null;
          place_slug: string | null;
        }>;
      };
    };
    assert.equal(softErrorJson.ok, true);
    assert.equal(softErrorJson.data.claims.length, 4);
    for (const claim of softErrorJson.data.claims) {
      assert.equal(claim.place_title, null);
      assert.equal(claim.place_slug, null);
    }

    // 5. Thrown error during items lookup also falls back softly to null fields
    state.itemsLookupError = 'throw';
    const thrownRes = await getAdminClaims(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-claims?status=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(thrownRes.status, 200);
    assertPrivateNoStore(thrownRes, 'admin claims GET thrown error 200');
    const thrownJson = (await thrownRes.json()) as {
      ok: boolean;
      data: {
        claims: Array<{
          place_title: string | null;
          place_slug: string | null;
        }>;
      };
    };
    assert.equal(thrownJson.ok, true);
    assert.equal(thrownJson.data.claims.length, 4);
    for (const claim of thrownJson.data.claims) {
      assert.equal(claim.place_title, null);
      assert.equal(claim.place_slug, null);
    }
  });
});
