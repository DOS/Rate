import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  BUSINESS_TYPES,
  buildBusinessSlug,
  defaultRelationshipRoleForBusinessType,
  normalizeBusinessDomain,
  normalizeBusinessWebsiteUrl,
  parseBusinessRoleFilters,
  type BusinessType,
} from '@/lib/business-directory';
import {
  getPublicBusinessDetail,
  getPublicBusinessDetailResult,
  listPublicBusinesses,
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type {
  AuthenticatedRateRequest,
  RejectedRateRequest,
} from '@/server/rate/request-auth';
import {
  GET as getPublicBusinesses,
  OPTIONS as optionsPublicBusinesses,
} from '../businesses/route';
import {
  GET as getPublicBusinessBySlug,
  OPTIONS as optionsPublicBusinessBySlug,
} from '../businesses/[slug]/route';
import {
  GET as getOwnerWorkspace,
  PATCH as patchOwnerBusiness,
  POST as postOwnerBusiness,
} from '../business/route';
import {
  GET as getOwnerListings,
  PATCH as patchOwnerListing,
  POST as postOwnerListing,
} from '../business/listings/route';
import { POST as postReviewReply } from '../business/reviews/[reviewId]/reply/route';
import {
  GET as getAdminBusinesses,
  PATCH as patchAdminBusinesses,
} from '../admin/businesses/route';

const USER_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_RESPONDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CAT_ID_PHONE = '11111111-1111-4111-8111-111111111111';
const ITEM_ID_IPHONE = '22222222-2222-4222-8222-222222222222';
const ITEM_ID_CAFE = '33333333-3333-4333-8333-333333333333';
const REVIEW_ID_1 = '44444444-4444-4444-8444-444444444444';
const REVIEW_ID_UNRELATED = '55555555-5555-4555-8555-555555555555';
const ADMIN_SECRET = 'test-businesses-moderation-secret-3683';

const EXCLUSIVE_ROLES = new Set([
  'owner',
  'manufacturer',
  'brand_owner',
  'operator',
]);

interface FakeDbState {
  businesses: Array<Record<string, unknown>>;
  business_members: Array<Record<string, unknown>>;
  business_listings: Array<Record<string, unknown>>;
  business_claims: Array<Record<string, unknown>>;
  items: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
  master_products: Array<Record<string, unknown>>;
  reviews: Array<Record<string, unknown>>;
  failNextMemberInsert?: boolean;
  schemaUnavailable?: boolean;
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

function createFakeBusinessesClient(state: FakeDbState): BusinessesClient {
  function getCollection(table: string): Array<Record<string, unknown>> {
    switch (table) {
      case 'businesses':
        return state.businesses;
      case 'business_members':
        return state.business_members;
      case 'business_listings':
        return state.business_listings;
      case 'business_claims':
        return state.business_claims;
      case 'items':
        return state.items;
      case 'categories':
        return state.categories;
      case 'master_products':
        return state.master_products;
      case 'reviews':
        return state.reviews;
      default:
        return [];
    }
  }

  function makeTableQuery(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let rangeBounds: { from: number; to: number } | null = null;
    let limitCount: number | null = null;
    let selectCols = '*';
    let wantExactCount = false;
    let headOnly = false;
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Record<string, unknown> | null = null;

    const run = async (expectSingle?: 'single' | 'maybeSingle') => {
      if (state.schemaUnavailable) {
        return {
          data: null,
          count: null,
          error: {
            code: '42P01',
            message: `relation "rate.${table}" does not exist`,
          },
        };
      }

      const collection = getCollection(table);
      const now = new Date().toISOString();

      if (mode === 'insert' && payload) {
        if (table === 'business_members' && state.failNextMemberInsert) {
          state.failNextMemberInsert = false;
          return {
            data: null,
            error: {
              code: '23503',
              message: 'simulated member insert failure',
            },
          };
        }

        if (table === 'businesses') {
          if (state.businesses.some((b) => b.slug === payload!.slug)) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_businesses_slug"',
              },
            };
          }
          if (
            payload.verification_status === 'verified' &&
            payload.primary_domain &&
            state.businesses.some(
              (b) =>
                b.verification_status === 'verified' &&
                b.primary_domain === payload!.primary_domain
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_businesses_verified_domain"',
              },
            };
          }
        }

        if (table === 'business_listings') {
          if (
            payload.item_id &&
            state.business_listings.some(
              (l) =>
                l.business_id === payload!.business_id &&
                l.item_id === payload!.item_id &&
                l.relationship_role === payload!.relationship_role
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_business_listings_biz_item_role"',
              },
            };
          }
          if (
            payload.status === 'approved' &&
            payload.item_id &&
            EXCLUSIVE_ROLES.has(String(payload.relationship_role)) &&
            state.business_listings.some(
              (l) =>
                l.status === 'approved' &&
                l.item_id === payload!.item_id &&
                l.relationship_role === payload!.relationship_role
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_business_listings_exclusive_role"',
              },
            };
          }
        }

        const newRow: Record<string, unknown> = {
          id: randomUUID(),
          additional_domains: [],
          domain_verified_at: null,
          verified_at: null,
          verified_by: null,
          moderation_note: null,
          reviewed_by: null,
          reviewed_at: null,
          claim_id: null,
          item_id: null,
          master_product_id: null,
          merchant_id: null,
          created_at: now,
          updated_at: now,
          ...payload,
        };
        collection.push(newRow);
        const projected = projectRow(newRow, selectCols);
        return {
          data: expectSingle ? projected : [projected],
          error: null,
        };
      }

      if (mode === 'update' && payload) {
        const matched = collection.filter((row) =>
          filters.every((fn) => fn(row))
        );
        if (matched.length === 0) {
          return {
            data: expectSingle ? null : [],
            error: null,
          };
        }

        for (const row of matched) {
          const candidate: Record<string, unknown> = {
            ...row,
            ...payload,
            updated_at: now,
          };

          if (
            table === 'businesses' &&
            candidate.verification_status === 'verified' &&
            candidate.primary_domain &&
            state.businesses.some(
              (other) =>
                other.id !== row.id &&
                other.verification_status === 'verified' &&
                other.primary_domain === candidate.primary_domain
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_businesses_verified_domain"',
              },
            };
          }

          if (
            table === 'business_listings' &&
            candidate.status === 'approved' &&
            candidate.item_id &&
            EXCLUSIVE_ROLES.has(String(candidate.relationship_role)) &&
            state.business_listings.some(
              (other) =>
                other.id !== row.id &&
                other.status === 'approved' &&
                other.item_id === candidate.item_id &&
                other.relationship_role === candidate.relationship_role
            )
          ) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "uq_rate_business_listings_exclusive_role"',
              },
            };
          }

          Object.assign(row, payload, { updated_at: now });
        }

        const projected = matched.map((r) => projectRow(r, selectCols));
        return {
          data: expectSingle ? (projected[0] ?? null) : projected,
          error: null,
        };
      }

      if (mode === 'delete') {
        for (let i = collection.length - 1; i >= 0; i -= 1) {
          if (filters.every((fn) => fn(collection[i]!))) {
            collection.splice(i, 1);
          }
        }
        return { data: null, error: null };
      }

      // SELECT
      let rows = collection.filter((row) => filters.every((fn) => fn(row)));
      const totalCount = rows.length;

      for (const ord of orders) {
        rows = [...rows].sort((a, b) => {
          const av = String(a[ord.col] ?? '');
          const bv = String(b[ord.col] ?? '');
          return ord.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }

      if (rangeBounds) {
        rows = rows.slice(rangeBounds.from, rangeBounds.to + 1);
      } else if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }

      if (headOnly) {
        return {
          data: null,
          count: wantExactCount ? totalCount : null,
          error: null,
        };
      }

      const projected = rows.map((r) => projectRow(r, selectCols));
      if (expectSingle === 'single') {
        if (projected.length === 0) {
          return {
            data: null,
            error: { code: 'PGRST116', message: 'Not found' },
          };
        }
        return { data: projected[0], error: null };
      }
      if (expectSingle === 'maybeSingle') {
        return { data: projected[0] ?? null, error: null };
      }
      return {
        data: projected,
        count: wantExactCount ? totalCount : null,
        error: null,
      };
    };

    const builder: Record<string, unknown> = {
      select(cols?: string, opts?: { count?: string; head?: boolean }) {
        if (cols) selectCols = cols;
        if (opts?.count === 'exact') wantExactCount = true;
        if (opts?.head) headOnly = true;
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
      delete() {
        mode = 'delete';
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return builder;
      },
      gt(col: string, val: unknown) {
        filters.push((row) => {
          const raw = row[col];
          if (raw === null || raw === undefined) return false;
          return String(raw) > String(val);
        });
        return builder;
      },
      in(col: string, vals: readonly unknown[]) {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      contains(col: string, vals: readonly unknown[]) {
        filters.push((row) => {
          const arr = row[col];
          if (!Array.isArray(arr)) return false;
          return vals.every((v) => arr.includes(v));
        });
        return builder;
      },
      overlaps(col: string, vals: readonly unknown[]) {
        filters.push((row) => {
          const arr = row[col];
          if (!Array.isArray(arr)) return false;
          return vals.some((v) => arr.includes(v));
        });
        return builder;
      },
      or(expr: string) {
        const clauses = expr.split(',');
        filters.push((row) =>
          clauses.some((clause) => {
            const parts = clause.split('.');
            const col = parts[0] ?? '';
            const op = parts[1] ?? '';
            const rawVal = parts.slice(2).join('.');
            const rowVal = String(row[col] ?? '').toLowerCase();
            if (op === 'eq') {
              return rowVal === rawVal.toLowerCase();
            }
            if (op === 'ilike') {
              const needle = rawVal.replace(/^%|%$/g, '').toLowerCase();
              return rowVal.includes(needle);
            }
            return false;
          })
        );
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending !== false });
        return builder;
      },
      range(from: number, to: number) {
        rangeBounds = { from, to };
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
        onFulfilled: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) {
        return run().then(onFulfilled, onRejected);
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
  } as unknown as BusinessesClient;
}

function makeSeedState(): FakeDbState {
  const now = '2026-12-10T10:00:00.000Z';
  return {
    categories: [{ id: CAT_ID_PHONE, slug: 'smartphones' }],
    items: [
      {
        id: ITEM_ID_IPHONE,
        slug: 'iphone-16-pro-max',
        name: 'iPhone 16 Pro Max',
        entity_type: 'product',
        category_id: CAT_ID_PHONE,
        thumbnail: 'https://cdn.rate.vn/iphone16.png',
        average_rating: 4.7,
        user_rating_weighted: 4.8,
        authentic_review_count: 120,
        total_reviews: 140,
        min_price: 29990000,
      },
      {
        id: ITEM_ID_CAFE,
        slug: 'highlands-nguyen-hue',
        name: 'Highlands Coffee Nguyen Hue',
        entity_type: 'place',
        category_id: CAT_ID_PHONE,
        thumbnail: null,
        average_rating: 4.3,
        user_rating_weighted: 4.2,
        authentic_review_count: 35,
        total_reviews: 40,
        min_price: null,
      },
    ],
    master_products: [],
    businesses: [],
    business_members: [],
    business_listings: [],
    business_claims: [],
    reviews: [
      {
        id: REVIEW_ID_1,
        item_id: ITEM_ID_IPHONE,
        master_product_id: null,
        merchant_id: null,
        author_name: 'Minh Anh',
        rating_star: 5,
        comment: 'Genuine product and fast warranty service.',
        seller_reply: null,
        seller_reply_at: null,
        created_at: now,
      },
      {
        id: REVIEW_ID_UNRELATED,
        item_id: ITEM_ID_CAFE,
        master_product_id: null,
        merchant_id: null,
        author_name: 'Hoang Nam',
        rating_star: 4,
        comment: 'Good coffee.',
        seller_reply: null,
        seller_reply_at: null,
        created_at: now,
      },
    ],
  };
}

function mockAuthAs(userId: string | null) {
  return async (
    _request: Request,
    _action: string,
    headers?: Record<string, string>
  ): Promise<AuthenticatedRateRequest | RejectedRateRequest> => {
    if (!userId) {
      return {
        ok: false,
        response: NextResponse.json(
          { ok: false, error: 'Authentication required', code: 'UNAUTHORIZED' },
          { status: 401, headers }
        ),
      };
    }
    return {
      ok: true,
      userId,
      email: null,
      user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
      rateClient: null as unknown as AuthenticatedRateRequest['rateClient'],
    };
  };
}

describe('Business Directory & Multi-Role Business Owner API (DOS/Rate#3683)', () => {
  const prevSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  let state: FakeDbState;
  let client: BusinessesClient;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    state = makeSeedState();
    client = createFakeBusinessesClient(state);
    resetBusinessesRateLimitersForTests();
    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(USER_OWNER),
    });
  });

  afterEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
    if (prevSecret === undefined) {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    } else {
      process.env.RATE_MODERATION_ADMIN_SECRET = prevSecret;
    }
  });

  it('normalizes public business domains and rejects IPs, localhost, and private suffixes', () => {
    assert.equal(
      normalizeBusinessDomain('https://www.CellphoneS.com.vn/laptop?a=1#top'),
      'cellphones.com.vn'
    );
    assert.equal(
      normalizeBusinessDomain('HTTP://WWW.FPTShop.com.vn:443/dien-thoai'),
      'fptshop.com.vn'
    );
    assert.equal(normalizeBusinessDomain('shopee.vn'), 'shopee.vn');

    assert.equal(normalizeBusinessDomain('http://localhost:3000'), null);
    assert.equal(normalizeBusinessDomain('https://127.0.0.1/admin'), null);
    assert.equal(normalizeBusinessDomain('https://192.168.1.1'), null);
    assert.equal(normalizeBusinessDomain('https://intranet.local'), null);
    assert.equal(normalizeBusinessDomain('https://service.internal'), null);
    assert.equal(normalizeBusinessDomain('javascript:alert(1)'), null);
    assert.equal(normalizeBusinessDomain('ftp://example.com'), null);
    assert.equal(normalizeBusinessDomain('https://user:pass@rate.vn'), null);

    const normalized = normalizeBusinessWebsiteUrl(
      'www.thegioididong.com/dtdd'
    );
    assert.deepEqual(normalized, {
      url: 'https://www.thegioididong.com/dtdd',
      domain: 'thegioididong.com',
    });

    assert.equal(
      buildBusinessSlug('CellphoneS', 'cellphones.com.vn'),
      'cellphones-com-vn'
    );
    assert.equal(
      buildBusinessSlug('Điện Máy Xanh Đà Nẵng', null),
      'dien-may-xanh-da-nang'
    );
    assert.equal(
      defaultRelationshipRoleForBusinessType('manufacturer'),
      'manufacturer'
    );
    assert.equal(
      defaultRelationshipRoleForBusinessType('place_operator'),
      'operator'
    );
  });

  it('creates business with hybrid roles, atomically inserts owner member, and rolls back on member failure', async () => {
    state.failNextMemberInsert = true;
    const failRes = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://rate.vn',
        },
        body: JSON.stringify({
          name: 'Rollback Corp',
          primary_type: 'seller',
          business_roles: ['seller', 'distributor'],
          website_url: 'https://rollback.vn',
        }),
      })
    );
    assert.equal(failRes.status, 500);
    assert.equal(
      state.businesses.length,
      0,
      'Business row must be rolled back when owner member insert fails'
    );

    const okRes = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://rate.vn',
        },
        body: JSON.stringify({
          name: 'CellphoneS Vietnam',
          primary_type: 'seller',
          business_roles: ['distributor', 'service_provider'],
          website_url: 'https://www.CellphoneS.com.vn/cua-hang',
          contact_email: 'support@cellphones.com.vn',
        }),
      })
    );
    assert.equal(okRes.status, 201);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.data.business.primary_domain, 'cellphones.com.vn');
    assert.equal(okJson.data.business.slug, 'cellphones-com-vn');
    assert.equal(okJson.data.business.verification_status, 'pending');
    assert.ok(
      okJson.data.business.business_roles.includes('seller'),
      'primary_type must always be auto-included in business_roles'
    );
    assert.equal(state.business_members.length, 1);
    assert.equal(state.business_members[0]?.role, 'owner');
  });

  it('prevents non-admin members from updating business and ignores self-promotion of verification fields', async () => {
    const createRes = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Brand Alpha',
          primary_type: 'brand',
          business_roles: ['brand', 'manufacturer'],
          website_url: 'https://brandalpha.vn',
        }),
      })
    );
    const created = (await createRes.json()).data.business;

    state.business_members.push({
      id: randomUUID(),
      business_id: created.id,
      user_id: USER_RESPONDER,
      role: 'responder',
      status: 'active',
    });

    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(USER_RESPONDER),
    });

    const forbiddenRes = await patchOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: created.id,
          name: 'Hijacked Name',
        }),
      })
    );
    assert.equal(forbiddenRes.status, 403);

    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(USER_OWNER),
    });

    const patchRes = await patchOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: created.id,
          name: 'Brand Alpha Official',
          verification_status: 'verified',
          domain_verified_at: '2026-01-01T00:00:00.000Z',
        }),
      })
    );
    assert.equal(patchRes.status, 200);
    const updated = (await patchRes.json()).data.business;
    assert.equal(updated.name, 'Brand Alpha Official');
    assert.equal(
      updated.verification_status,
      'pending',
      'Owner PATCH must never self-promote verification_status'
    );
    assert.equal(
      updated.domain_verified_at,
      null,
      'Owner PATCH must never self-set domain_verified_at'
    );
  });

  it('supports Admin verification with domain check, 409 domain conflict, and Trustpilot-style public lookup', async () => {
    const biz1Res = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'FPT Shop',
          primary_type: 'seller',
          business_roles: ['seller', 'service_provider'],
          website_url: 'https://fptshop.com.vn',
        }),
      })
    );
    const biz1 = (await biz1Res.json()).data.business;

    const biz2Res = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'FPT Shop Clone',
          primary_type: 'seller',
          business_roles: ['seller'],
          website_url: 'https://www.fptshop.com.vn/about',
        }),
      })
    );
    const biz2 = (await biz2Res.json()).data.business;

    // Unauthorized admin request rejected
    const unauthAdmin = await getAdminBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
        method: 'GET',
      })
    );
    assert.equal(unauthAdmin.status, 401);

    // Verify biz1 with verify_domain: true
    const verifyRes = await patchAdminBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
        },
        body: JSON.stringify({
          entity: 'business',
          business_id: biz1.id,
          status: 'verified',
          verify_domain: true,
        }),
      })
    );
    assert.equal(verifyRes.status, 200);
    const verifiedBiz1 = (await verifyRes.json()).data.business;
    assert.equal(verifiedBiz1.verification_status, 'verified');
    assert.ok(verifiedBiz1.domain_verified_at);

    // Attempting to verify biz2 with same domain yields 409 DOMAIN_ALREADY_VERIFIED
    const conflictAdmin = await patchAdminBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
        },
        body: JSON.stringify({
          entity: 'business',
          business_id: biz2.id,
          status: 'verified',
          verify_domain: true,
        }),
      })
    );
    assert.equal(conflictAdmin.status, 409);
    assert.equal((await conflictAdmin.json()).code, 'DOMAIN_ALREADY_VERIFIED');

    // New registration with already-verified domain also returns 409
    const dupCreate = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Another FPT',
          primary_type: 'seller',
          website_url: 'https://fptshop.com.vn',
        }),
      })
    );
    assert.equal(dupCreate.status, 409);
    assert.equal((await dupCreate.json()).code, 'DOMAIN_ALREADY_VERIFIED');

    // Public directory search only returns verified businesses
    const listRes = await getPublicBusinesses(
      new NextRequest(
        'https://rate.vn/api/v1/rate/businesses?q=fptshop.com.vn&role=seller',
        { method: 'GET' }
      )
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.data.businesses.length, 1);
    assert.equal(listJson.data.businesses[0].id, biz1.id);

    // Trustpilot-style lookup by raw primary_domain resolves verified business
    const byDomainRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop.com.vn', {
        method: 'GET',
      }),
      { params: Promise.resolve({ slug: 'fptshop.com.vn' }) }
    );
    assert.equal(byDomainRes.status, 200);
    const byDomainJson = await byDomainRes.json();
    assert.equal(byDomainJson.data.business.id, biz1.id);
  });

  it('handles listing creation (Mode A & Mode B), auto-approval with verified legacy claim, exclusive role conflict, and review replies', async () => {
    const bizRes = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Apple Authorized VN',
          primary_type: 'brand',
          business_roles: ['brand', 'seller'],
          website_url: 'https://applevn.com',
        }),
      })
    );
    const biz = (await bizRes.json()).data.business;

    // Mode A: create draft listing, edit it, then submit for review
    const draftRes = await postOwnerListing(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: biz.id,
          listing_kind: 'service',
          relationship_role: 'service_provider',
          title: 'AppleCare Express VN',
          summary: '24h diagnostics and battery replacement.',
          submit_for_review: false,
        }),
      })
    );
    assert.equal(draftRes.status, 201);
    const draftListing = (await draftRes.json()).data.listing;
    assert.equal(draftListing.status, 'draft');

    const submitRes = await patchOwnerListing(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          listing_id: draftListing.id,
          action: 'submit',
        }),
      })
    );
    assert.equal(submitRes.status, 200);
    assert.equal(
      (await submitRes.json()).data.listing.status,
      'pending_review'
    );

    // Verify business via Admin
    await patchAdminBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
        },
        body: JSON.stringify({
          entity: 'business',
          business_id: biz.id,
          status: 'verified',
          verify_domain: true,
        }),
      })
    );

    // Seed an active verified legacy claim owned by USER_OWNER for ITEM_ID_IPHONE
    state.business_claims.push({
      id: randomUUID(),
      item_id: ITEM_ID_IPHONE,
      merchant_id: null,
      business_id: null,
      claimant_user_id: USER_OWNER,
      business_email: 'owner@applevn.com',
      verification_method: 'dns_txt',
      status: 'verified',
      verified_at: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
    });

    // Mode B: Link existing catalog item by slug -> auto-approved because verified business + verified claim
    const linkRes = await postOwnerListing(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: biz.id,
          item_slug: 'iphone-16-pro-max',
          relationship_role: 'brand_owner',
        }),
      })
    );
    assert.equal(linkRes.status, 201);
    const linkedListing = (await linkRes.json()).data.listing;
    assert.equal(linkedListing.status, 'approved');
    assert.equal(linkedListing.item_id, ITEM_ID_IPHONE);
    assert.equal(linkedListing.public_href, '/smartphones/iphone-16-pro-max');

    // Duplicate (business_id, item_id, relationship_role) -> 409 LISTING_ALREADY_EXISTS
    const dupLinkRes = await postOwnerListing(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: biz.id,
          item_id: ITEM_ID_IPHONE,
          relationship_role: 'brand_owner',
        }),
      })
    );
    assert.equal(dupLinkRes.status, 409);
    assert.equal((await dupLinkRes.json()).code, 'LISTING_ALREADY_EXISTS');

    // Another business trying to get approved for same exclusive role 'brand_owner' on ITEM_ID_IPHONE -> 409 EXCLUSIVE_ROLE_CONFLICT
    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(USER_OTHER),
    });
    const biz2Res = await postOwnerBusiness(
      new NextRequest('https://rate.vn/api/v1/rate/business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Second Brand',
          primary_type: 'brand',
          website_url: 'https://secondbrand.vn',
        }),
      })
    );
    const biz2 = (await biz2Res.json()).data.business;
    const biz2ListingRes = await postOwnerListing(
      new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: biz2.id,
          item_id: ITEM_ID_IPHONE,
          relationship_role: 'brand_owner',
        }),
      })
    );
    const biz2Listing = (await biz2ListingRes.json()).data.listing;
    assert.equal(biz2Listing.status, 'pending_review');

    const conflictApprove = await patchAdminBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
        },
        body: JSON.stringify({
          entity: 'listing',
          listing_id: biz2Listing.id,
          status: 'approved',
        }),
      })
    );
    assert.equal(conflictApprove.status, 409);
    assert.equal(
      (await conflictApprove.json()).code,
      'EXCLUSIVE_ROLE_CONFLICT'
    );

    // Switch back to USER_OWNER and reply to review on ITEM_ID_IPHONE -> 200
    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(USER_OWNER),
    });

    const replyOk = await postReviewReply(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID_1}/reply`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_id: biz.id,
            seller_reply: 'Thank you for trusting Apple Authorized VN!',
          }),
        }
      ),
      { params: Promise.resolve({ reviewId: REVIEW_ID_1 }) }
    );
    assert.equal(replyOk.status, 200);
    const replyJson = await replyOk.json();
    assert.equal(
      replyJson.data.review.seller_reply,
      'Thank you for trusting Apple Authorized VN!'
    );
    assert.ok(replyJson.data.review.seller_reply_at);

    // Replying to unrelated review -> 403
    const replyForbidden = await postReviewReply(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID_UNRELATED}/reply`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_id: biz.id,
            seller_reply: 'Unauthorized reply attempt.',
          }),
        }
      ),
      { params: Promise.resolve({ reviewId: REVIEW_ID_UNRELATED }) }
    );
    assert.equal(replyForbidden.status, 403);

    // Owner workspace GET returns businesses, legacy_claims, and reviews
    const wsRes = await getOwnerWorkspace(
      new NextRequest('https://rate.vn/api/v1/rate/business', { method: 'GET' })
    );
    assert.equal(wsRes.status, 200);
    const wsJson = await wsRes.json();
    assert.equal(wsJson.data.businesses.length, 1);
    assert.equal(wsJson.data.legacy_claims.length, 1);
    assert.equal(wsJson.data.reviews.length, 1);

    // Owner listings GET works
    const ownerListingsRes = await getOwnerListings(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/listings?business_id=${biz.id}`,
        { method: 'GET' }
      )
    );
    assert.equal(ownerListingsRes.status, 200);
    assert.equal((await ownerListingsRes.json()).data.listings.length, 2);
  });

  it('fails open on public reads and returns 503 schema_unavailable on owner mutations when schema is missing', async () => {
    state.schemaUnavailable = true;

    const pubList = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses', {
        method: 'GET',
      })
    );
    assert.equal(pubList.status, 200);
    assert.equal(pubList.headers.get('cache-control'), 'no-store');
    const pubJson = await pubList.json();
    assert.deepEqual(pubJson.data.businesses, []);

    const ownerGet = await getOwnerWorkspace(
      new NextRequest('https://rate.vn/api/v1/rate/business', { method: 'GET' })
    );
    assert.equal(ownerGet.status, 503);
    assert.equal((await ownerGet.json()).code, 'schema_unavailable');

    setBusinessesTestOverrides({
      adminClient: client,
      readClient: client,
      authenticate: mockAuthAs(null),
    });
    const unauthGet = await getOwnerWorkspace(
      new NextRequest('https://rate.vn/api/v1/rate/business', { method: 'GET' })
    );
    assert.equal(unauthGet.status, 401);
  });

  it('parses and validates single, repeated, and comma-separated business role filters safely', () => {
    assert.deepEqual(parseBusinessRoleFilters(new URLSearchParams()), {
      ok: true,
      roles: [],
    });
    assert.deepEqual(
      parseBusinessRoleFilters(new URLSearchParams('role=&roles=')),
      { ok: true, roles: [] }
    );
    assert.deepEqual(
      parseBusinessRoleFilters(new URLSearchParams('role=seller')),
      { ok: true, roles: ['seller'] }
    );
    assert.deepEqual(
      parseBusinessRoleFilters(
        new URLSearchParams('role=manufacturer&role=brand')
      ),
      { ok: true, roles: ['manufacturer', 'brand'] }
    );
    assert.deepEqual(
      parseBusinessRoleFilters(new URLSearchParams('roles=seller,distributor')),
      { ok: true, roles: ['seller', 'distributor'] }
    );
    assert.deepEqual(
      parseBusinessRoleFilters(new URLSearchParams('role=manufacturer,brand')),
      { ok: true, roles: ['manufacturer', 'brand'] }
    );
    assert.deepEqual(
      parseBusinessRoleFilters(
        new URLSearchParams('role=brand&roles=manufacturer,%20brand')
      ),
      { ok: true, roles: ['brand', 'manufacturer'] }
    );

    // Reject unknown values, empty comma segments, PostgREST injection, and floods
    const invalidQueries = [
      'role=invalid_role',
      'roles=manufacturer,invalid_role',
      'role=manufacturer&role=bogus',
      'roles=,',
      'roles=manufacturer,',
      'roles=manufacturer,,brand',
      'roles=manufacturer,brand.eq.true',
      'role={brand}',
      'roles=manufacturer;DROP%20TABLE%20rate.businesses',
      'role=brand)',
      // Exceeds MAX_ROLE_FILTER_TOKENS (32) while staying under 256 chars and 1 param
      `roles=${'brand,'.repeat(32)}brand`,
      // Exceeds MAX_ROLE_FILTER_PARAM_LENGTH (256)
      `roles=${'manufacturer,'.repeat(40)}brand`,
    ];
    for (const qs of invalidQueries) {
      const parsed = parseBusinessRoleFilters(new URLSearchParams(qs));
      assert.equal(parsed.ok, false, `expected invalid role query: ${qs}`);
    }

    const floodedParams = new URLSearchParams();
    for (let i = 0; i < 33; i += 1) {
      floodedParams.append('role', 'brand');
    }
    assert.equal(parseBusinessRoleFilters(floodedParams).ok, false);
  });

  it('filters public directory businesses across multi-role groups including brand-only and distributor-only profiles', async () => {
    const now = '2026-12-12T00:00:00.000Z';
    const seedBusinesses = [
      {
        id: '10000000-0000-4000-8000-000000000001',
        slug: 'mfg-only-vn',
        name: 'Manufacturer Only Co',
        legal_name: null,
        primary_type: 'manufacturer',
        business_roles: ['manufacturer'],
        country_code: 'VN',
        website_url: 'https://mfg-only.vn',
        primary_domain: 'mfg-only.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T05:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000002',
        slug: 'brand-only-vn',
        name: 'Brand Only Co',
        legal_name: null,
        primary_type: 'brand',
        business_roles: ['brand'],
        country_code: 'VN',
        website_url: 'https://brand-only.vn',
        primary_domain: 'brand-only.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T04:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000003',
        slug: 'seller-only-vn',
        name: 'Seller Only Co',
        legal_name: null,
        primary_type: 'seller',
        business_roles: ['seller'],
        country_code: 'VN',
        website_url: 'https://seller-only.vn',
        primary_domain: 'seller-only.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T03:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000004',
        slug: 'distributor-only-vn',
        name: 'Distributor Only Co',
        legal_name: null,
        primary_type: 'distributor',
        business_roles: ['distributor'],
        country_code: 'VN',
        website_url: 'https://distributor-only.vn',
        primary_domain: 'distributor-only.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T02:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000005',
        slug: 'service-only-vn',
        name: 'Service Only Co',
        legal_name: null,
        primary_type: 'service_provider',
        business_roles: ['service_provider'],
        country_code: 'VN',
        website_url: 'https://service-only.vn',
        primary_domain: 'service-only.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T01:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000006',
        slug: 'pending-brand-vn',
        name: 'Pending Brand Co',
        legal_name: null,
        primary_type: 'brand',
        business_roles: ['brand'],
        country_code: 'VN',
        website_url: 'https://pending-brand.vn',
        primary_domain: 'pending-brand.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'pending',
        domain_verified_at: null,
        verified_at: null,
        created_at: now,
        updated_at: now,
      },
      {
        id: '10000000-0000-4000-8000-000000000007',
        slug: 'hybrid-mfg-brand-vn',
        name: 'Hybrid Manufacturer & Brand Co',
        legal_name: null,
        primary_type: 'manufacturer',
        business_roles: ['manufacturer', 'brand'],
        country_code: 'VN',
        website_url: 'https://hybrid-mfg-brand.vn',
        primary_domain: 'hybrid-mfg-brand.vn',
        additional_domains: [],
        logo_url: null,
        description: null,
        verification_status: 'verified',
        domain_verified_at: now,
        verified_at: '2026-12-12T06:00:00.000Z',
        created_at: now,
        updated_at: now,
      },
    ];
    state.businesses.push(...seedBusinesses);

    const fetchSlugs = async (queryString: string) => {
      const res = await getPublicBusinesses(
        new NextRequest(
          `https://rate.vn/api/v1/rate/businesses?${queryString}`,
          { method: 'GET' }
        )
      );
      return {
        status: res.status,
        json: (await res.json()) as {
          ok: boolean;
          code?: string;
          data?: {
            businesses: Array<{ slug: string }>;
            total: number;
          };
        },
      };
    };

    // Repeated role= params return manufacturer-only, brand-only, and deduplicated hybrid profile
    const repeatedMfgBrand = await fetchSlugs('role=manufacturer&role=brand');
    assert.equal(repeatedMfgBrand.status, 200);
    assert.equal(repeatedMfgBrand.json.data?.total, 3);
    assert.deepEqual(
      repeatedMfgBrand.json.data?.businesses.map((b) => b.slug).sort(),
      ['brand-only-vn', 'hybrid-mfg-brand-vn', 'mfg-only-vn']
    );

    // Comma-separated roles= param returns the same deduplicated union
    const csvMfgBrand = await fetchSlugs('roles=manufacturer,brand');
    assert.equal(csvMfgBrand.status, 200);
    assert.equal(csvMfgBrand.json.data?.total, 3);
    assert.deepEqual(
      csvMfgBrand.json.data?.businesses.map((b) => b.slug).sort(),
      ['brand-only-vn', 'hybrid-mfg-brand-vn', 'mfg-only-vn']
    );

    // Combined role= and roles= params work together through the HTTP route
    const combinedMfgBrand = await fetchSlugs('role=manufacturer&roles=brand');
    assert.equal(combinedMfgBrand.status, 200);
    assert.equal(combinedMfgBrand.json.data?.total, 3);
    assert.deepEqual(
      combinedMfgBrand.json.data?.businesses.map((b) => b.slug).sort(),
      ['brand-only-vn', 'hybrid-mfg-brand-vn', 'mfg-only-vn']
    );

    // Repeated role= and comma-separated roles= return both seller-only and distributor-only
    for (const qs of [
      'role=seller&role=distributor',
      'roles=seller,distributor',
    ]) {
      const res = await fetchSlugs(qs);
      assert.equal(res.status, 200, qs);
      assert.equal(res.json.data?.total, 2, qs);
      assert.deepEqual(
        res.json.data?.businesses.map((b) => b.slug).sort(),
        ['distributor-only-vn', 'seller-only-vn'],
        qs
      );
    }

    // Backward compatibility with single ?role=<type>
    const singleBrand = await fetchSlugs('role=brand');
    assert.equal(singleBrand.status, 200);
    assert.deepEqual(
      singleBrand.json.data?.businesses.map((b) => b.slug).sort(),
      ['brand-only-vn', 'hybrid-mfg-brand-vn']
    );

    const singleDistributor = await fetchSlugs('role=distributor');
    assert.equal(singleDistributor.status, 200);
    assert.deepEqual(
      singleDistributor.json.data?.businesses.map((b) => b.slug),
      ['distributor-only-vn']
    );

    // Invalid role values return 400 INVALID_ROLE without querying DB
    for (const badQs of [
      'role=invalid',
      'roles=manufacturer,invalid',
      'role=manufacturer&role=bogus',
      'roles=,',
      'roles=manufacturer,brand.eq.1',
    ]) {
      const badRes = await fetchSlugs(badQs);
      assert.equal(badRes.status, 400, badQs);
      assert.equal(badRes.json.code, 'INVALID_ROLE', badQs);
    }

    // Direct server helper checks (including invalid role defense-in-depth)
    const directMulti = await listPublicBusinesses({
      roles: ['manufacturer', 'brand'],
    });
    assert.equal(directMulti.total, 3);
    assert.deepEqual(directMulti.businesses.map((b) => b.slug).sort(), [
      'brand-only-vn',
      'hybrid-mfg-brand-vn',
      'mfg-only-vn',
    ]);

    const directSingleLegacy = await listPublicBusinesses({
      role: 'distributor',
    });
    assert.deepEqual(
      directSingleLegacy.businesses.map((b) => b.slug),
      ['distributor-only-vn']
    );

    const directCombined = await listPublicBusinesses({
      role: 'manufacturer',
      roles: ['brand'],
    });
    assert.deepEqual(directCombined.businesses.map((b) => b.slug).sort(), [
      'brand-only-vn',
      'hybrid-mfg-brand-vn',
      'mfg-only-vn',
    ]);

    const directOnlyInvalidRoles = await listPublicBusinesses({
      roles: ['invalid;DROP' as BusinessType],
    });
    assert.deepEqual(directOnlyInvalidRoles, { businesses: [], total: 0 });

    const directOnlyInvalidRole = await listPublicBusinesses({
      role: 'invalid' as BusinessType,
    });
    assert.deepEqual(directOnlyInvalidRole, { businesses: [], total: 0 });

    const directMixedValidAndInvalid = await listPublicBusinesses({
      roles: ['brand', 'invalid;DROP' as BusinessType],
    });
    assert.deepEqual(
      directMixedValidAndInvalid.businesses.map((b) => b.slug).sort(),
      ['brand-only-vn', 'hybrid-mfg-brand-vn']
    );

    // OpenAPI parity for /api/v1/rate/businesses multi-role query parameters
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const bizParams =
      spec.paths['/api/v1/rate/businesses']?.get?.parameters ?? [];
    const roleParam = bizParams.find((p) => p.name === 'role');
    const rolesParam = bizParams.find((p) => p.name === 'roles');
    assert.ok(roleParam, 'OpenAPI must document role parameter');
    assert.equal(roleParam.style, 'form');
    assert.equal(roleParam.explode, true);
    assert.equal(roleParam.schema.type, 'array');
    assert.deepEqual(roleParam.schema.items?.enum, [...BUSINESS_TYPES]);
    assert.ok(rolesParam, 'OpenAPI must document roles parameter');
    assert.equal(rolesParam.style, 'form');
    assert.equal(rolesParam.explode, false);
    assert.equal(rolesParam.schema.type, 'array');
    assert.deepEqual(rolesParam.schema.items?.enum, [...BUSINESS_TYPES]);
  });

  it('prevents caching 4xx/5xx/degraded responses and handles malformed percent-encoding safely (DOS/Rate#4056)', async () => {
    const now = '2026-12-14T10:00:00.000Z';
    const verifiedBiz = {
      id: '20000000-0000-4000-8000-000000000001',
      slug: 'fptshop-com-vn',
      name: 'FPT Shop',
      legal_name: null,
      primary_type: 'seller',
      business_roles: ['seller'],
      country_code: 'VN',
      website_url: 'https://fptshop.com.vn',
      primary_domain: 'fptshop.com.vn',
      additional_domains: [],
      logo_url: null,
      description: null,
      verification_status: 'verified',
      domain_verified_at: now,
      verified_at: now,
      created_at: now,
      updated_at: now,
    };
    state.businesses.push(verifiedBiz);

    const assertNoStore = (res: Response, label: string) => {
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `${label}: expected Cache-Control: no-store`
      );
    };

    // 1. OPTIONS 204 omits Cache-Control; disallowed origin returns 403 no-store
    for (const [label, handler, url] of [
      [
        'businesses OPTIONS',
        optionsPublicBusinesses,
        'https://rate.vn/api/v1/rate/businesses',
      ],
      [
        'businesses/[slug] OPTIONS',
        optionsPublicBusinessBySlug,
        'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn',
      ],
    ] as const) {
      const optAllowed = await handler(
        new NextRequest(url, {
          method: 'OPTIONS',
          headers: { Origin: 'https://rate.vn' },
        })
      );
      assert.equal(optAllowed.status, 204, `${label} allowed`);
      assert.equal(
        optAllowed.headers.get('cache-control'),
        null,
        `${label} allowed must omit Cache-Control`
      );
      assert.equal(
        optAllowed.headers.get('access-control-allow-origin'),
        'https://rate.vn',
        `${label} allowed CORS`
      );

      const optNoOrigin = await handler(
        new NextRequest(url, { method: 'OPTIONS' })
      );
      assert.equal(optNoOrigin.status, 204, `${label} no origin`);
      assert.equal(
        optNoOrigin.headers.get('cache-control'),
        null,
        `${label} no origin must omit Cache-Control`
      );

      const optForbidden = await handler(
        new NextRequest(url, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        })
      );
      assert.equal(optForbidden.status, 403, `${label} forbidden`);
      assertNoStore(optForbidden, `${label} 403`);
      assert.equal(
        optForbidden.headers.get('access-control-allow-origin'),
        null
      );
      assert.equal((await optForbidden.json()).code, 'ORIGIN_NOT_ALLOWED');

      const throwingOptReq = new NextRequest(url, { method: 'OPTIONS' });
      Object.defineProperty(throwingOptReq, 'headers', {
        get() {
          throw new Error('sensitive OPTIONS headers getter failure');
        },
      });
      const opt500 = await handler(throwingOptReq);
      assert.equal(opt500.status, 500, `${label} 500 on throwing headers`);
      assertNoStore(opt500, `${label} 500`);
      assert.equal(opt500.headers.get('vary'), 'Origin', `${label} 500 Vary`);
      const opt500Body = (await opt500.json()) as {
        ok: boolean;
        code?: string;
        error?: string;
      };
      assert.equal(opt500Body.ok, false);
      assert.equal(opt500Body.code, 'INTERNAL_ERROR');
      assert.ok(
        !JSON.stringify(opt500Body).includes('sensitive OPTIONS'),
        `${label} 500 must not leak internal error message`
      );
    }

    // 2. GET /businesses: healthy 200 (non-empty and empty) keeps public CDN cache + RateLimit headers
    const healthyListRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses', {
        method: 'GET',
        headers: { Origin: 'https://rate.vn' },
      })
    );
    assert.equal(healthyListRes.status, 200);
    assert.equal(
      healthyListRes.headers.get('cache-control'),
      'public, s-maxage=120, stale-while-revalidate=300'
    );
    assert.equal(healthyListRes.headers.get('ratelimit-limit'), '120');
    assert.equal(
      healthyListRes.headers.get('access-control-allow-origin'),
      'https://rate.vn'
    );
    const healthyListBody = (await healthyListRes.json()) as {
      ok: boolean;
      data: {
        businesses: unknown[];
        total: number;
        degraded?: boolean;
      };
    };
    assert.equal(healthyListBody.ok, true);
    assert.equal(Object.hasOwn(healthyListBody.data, 'degraded'), false);
    assert.equal(healthyListBody.data.degraded, undefined);

    const healthyEmptyRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses?q=no-match-xyz', {
        method: 'GET',
      })
    );
    assert.equal(healthyEmptyRes.status, 200);
    assert.equal(
      healthyEmptyRes.headers.get('cache-control'),
      'public, s-maxage=120, stale-while-revalidate=300'
    );
    const healthyEmptyBody = (await healthyEmptyRes.json()) as {
      ok: boolean;
      data: {
        businesses: unknown[];
        total: number;
        degraded?: boolean;
      };
    };
    assert.equal(healthyEmptyBody.ok, true);
    assert.deepEqual(healthyEmptyBody.data.businesses, []);
    assert.equal(healthyEmptyBody.data.total, 0);
    assert.equal(Object.hasOwn(healthyEmptyBody.data, 'degraded'), false);
    assert.equal(healthyEmptyBody.data.degraded, undefined);

    // 3. GET /businesses: 400 validation errors emit Cache-Control: no-store
    const badTypeRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses?type=bogus', {
        method: 'GET',
      })
    );
    assert.equal(badTypeRes.status, 400);
    assertNoStore(badTypeRes, 'businesses 400 INVALID_TYPE');
    assert.equal((await badTypeRes.json()).code, 'INVALID_TYPE');

    const badRoleRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses?role=bogus', {
        method: 'GET',
      })
    );
    assert.equal(badRoleRes.status, 400);
    assertNoStore(badRoleRes, 'businesses 400 INVALID_ROLE');
    assert.equal((await badRoleRes.json()).code, 'INVALID_ROLE');

    // 4. GET /businesses: degraded reads (null client, DB error, partial listing-count error) emit no-store
    setBusinessesTestOverrides({ readClient: null, adminClient: null });
    const nullClientListRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses', {
        method: 'GET',
      })
    );
    assert.equal(nullClientListRes.status, 200);
    assertNoStore(nullClientListRes, 'businesses degraded null readClient');
    const nullClientListBody = (await nullClientListRes.json()) as {
      ok: boolean;
      data: {
        businesses: unknown[];
        total: number;
        degraded?: boolean;
      };
    };
    assert.equal(nullClientListBody.ok, true);
    assert.deepEqual(nullClientListBody.data.businesses, []);
    assert.equal(nullClientListBody.data.total, 0);
    assert.equal(nullClientListBody.data.degraded, true);

    const partialErrorClient = {
      schema(name: string) {
        const inner = client.schema(name);
        return {
          from(table: string) {
            if (table === 'business_listings') {
              return {
                select() {
                  return this;
                },
                in() {
                  return this;
                },
                eq() {
                  return this;
                },
                order() {
                  return this;
                },
                range() {
                  return this;
                },
                limit() {
                  return this;
                },
                then(onFulfilled: (v: unknown) => unknown) {
                  return Promise.resolve({
                    data: null,
                    error: {
                      code: '57014',
                      message: 'statement timeout on business_listings',
                    },
                  }).then(onFulfilled);
                },
              };
            }
            return inner.from(table);
          },
        };
      },
    } as unknown as BusinessesClient;
    setBusinessesTestOverrides({
      readClient: partialErrorClient,
      adminClient: client,
    });
    const partialListRes = await getPublicBusinesses(
      new NextRequest('https://rate.vn/api/v1/rate/businesses', {
        method: 'GET',
      })
    );
    assert.equal(partialListRes.status, 200);
    assertNoStore(partialListRes, 'businesses partial listing error');
    const partialListBody = (await partialListRes.json()) as {
      ok: boolean;
      data: {
        businesses: unknown[];
        total: number;
        degraded?: boolean;
      };
    };
    assert.equal(partialListBody.ok, true);
    assert.ok(partialListBody.data.businesses.length > 0);
    assert.equal(partialListBody.data.degraded, true);

    const partialDetailRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop-com-vn', {
        method: 'GET',
      }),
      { params: Promise.resolve({ slug: 'fptshop-com-vn' }) }
    );
    assert.equal(partialDetailRes.status, 200);
    assertNoStore(partialDetailRes, 'businesses/[slug] partial listing error');

    // Partial enrichment failure (items table error) must also emit no-store on detail 200
    state.business_listings.push({
      id: '30000000-0000-4000-8000-000000000001',
      business_id: verifiedBiz.id,
      item_id: ITEM_ID_IPHONE,
      master_product_id: null,
      merchant_id: null,
      listing_kind: 'product',
      relationship_role: 'seller',
      title: 'iPhone 16 Pro Max at FPT Shop',
      category_slug: 'smartphones',
      summary: null,
      website_url: null,
      address: null,
      province: null,
      price_vnd: 29990000,
      status: 'approved',
      created_at: now,
      updated_at: now,
    });
    const enrichmentErrorClient = {
      schema(name: string) {
        const inner = client.schema(name);
        return {
          from(table: string) {
            if (table === 'items') {
              return {
                select() {
                  return this;
                },
                in() {
                  return this;
                },
                then(onFulfilled: (v: unknown) => unknown) {
                  return Promise.resolve({
                    data: null,
                    error: {
                      code: '57014',
                      message: 'statement timeout on items',
                    },
                  }).then(onFulfilled);
                },
              };
            }
            return inner.from(table);
          },
        };
      },
    } as unknown as BusinessesClient;
    setBusinessesTestOverrides({
      readClient: enrichmentErrorClient,
      adminClient: client,
    });
    const enrichmentErrDetailRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop-com-vn', {
        method: 'GET',
      }),
      { params: Promise.resolve({ slug: 'fptshop-com-vn' }) }
    );
    assert.equal(enrichmentErrDetailRes.status, 200);
    assertNoStore(
      enrichmentErrDetailRes,
      'businesses/[slug] partial items enrichment error'
    );

    // Restore healthy client
    setBusinessesTestOverrides({
      readClient: client,
      adminClient: client,
      authenticate: mockAuthAs(USER_OWNER),
    });

    // 5. GET /businesses: 500 catch path returns clean JSON + no-store with no stack leakage
    const throwingListReq = new NextRequest(
      'https://rate.vn/api/v1/rate/businesses'
    );
    Object.defineProperty(throwingListReq, 'nextUrl', {
      get() {
        throw new Error('sensitive internal stack detail');
      },
    });
    const list500Res = await getPublicBusinesses(throwingListReq);
    assert.equal(list500Res.status, 500);
    assertNoStore(list500Res, 'businesses 500');
    const list500Body = (await list500Res.json()) as {
      ok: boolean;
      code?: string;
      error?: string;
    };
    assert.equal(list500Body.ok, false);
    assert.equal(list500Body.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(list500Body).includes('sensitive internal'));

    // 6. Malformed percent-encoding never throws URIError and returns 400 no-store
    for (const malformed of ['%E0%A4%A', '%', '%ZZ', '%20%20']) {
      assert.equal(await getPublicBusinessDetail(malformed), null);
      assert.deepEqual(await getPublicBusinessDetailResult(malformed), {
        status: 'invalid_slug',
      });
      const badSlugRes = await getPublicBusinessBySlug(
        new NextRequest('https://rate.vn/api/v1/rate/businesses/placeholder', {
          method: 'GET',
        }),
        { params: Promise.resolve({ slug: malformed }) }
      );
      assert.equal(badSlugRes.status, 400, `malformed slug ${malformed}`);
      assertNoStore(badSlugRes, `businesses/[slug] 400 (${malformed})`);
      assert.equal((await badSlugRes.json()).code, 'INVALID_SLUG');
    }

    // 7. GET /businesses/[slug]: 400 empty/overlong, 404 not found, 503 degraded, 500 throw, 200 healthy
    const overlongRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/placeholder'),
      { params: Promise.resolve({ slug: 'a'.repeat(256) }) }
    );
    assert.equal(overlongRes.status, 400);
    assertNoStore(overlongRes, 'businesses/[slug] 400 overlong');

    const notFoundRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/missing-biz'),
      { params: Promise.resolve({ slug: 'missing-biz' }) }
    );
    assert.equal(notFoundRes.status, 404);
    assertNoStore(notFoundRes, 'businesses/[slug] 404');
    assert.equal((await notFoundRes.json()).code, 'BUSINESS_NOT_FOUND');

    setBusinessesTestOverrides({ readClient: null, adminClient: null });
    const detailNullClientRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop-com-vn'),
      { params: Promise.resolve({ slug: 'fptshop-com-vn' }) }
    );
    assert.equal(detailNullClientRes.status, 503);
    assertNoStore(detailNullClientRes, 'businesses/[slug] 503 null readClient');
    assert.equal(
      (await detailNullClientRes.json()).code,
      'SERVICE_UNAVAILABLE'
    );

    setBusinessesTestOverrides({ readClient: client, adminClient: client });
    state.schemaUnavailable = true;
    const detailSchemaErrRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop-com-vn'),
      { params: Promise.resolve({ slug: 'fptshop-com-vn' }) }
    );
    assert.equal(detailSchemaErrRes.status, 503);
    assertNoStore(detailSchemaErrRes, 'businesses/[slug] 503 DB error');
    state.schemaUnavailable = false;

    for (const [badCtxLabel, badCtx] of [
      ['missing context', undefined],
      ['null context', null],
      ['null params', { params: null }],
      [
        'rejected params promise',
        { params: Promise.reject(new Error('sensitive params error')) },
      ],
      [
        'throwing params getter',
        Object.defineProperty({}, 'params', {
          get() {
            throw new Error('sensitive params getter error');
          },
        }),
      ],
    ] as const) {
      const badCtxRes = await getPublicBusinessBySlug(
        new NextRequest(
          'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn'
        ),
        badCtx as unknown as { params: Promise<{ slug: string }> }
      );
      assert.equal(
        badCtxRes.status,
        400,
        `businesses/[slug] 400 on ${badCtxLabel}`
      );
      assertNoStore(badCtxRes, `businesses/[slug] 400 (${badCtxLabel})`);
      const badCtxBody = (await badCtxRes.json()) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(badCtxBody.ok, false);
      assert.equal(badCtxBody.code, 'INVALID_SLUG');
      assert.ok(!JSON.stringify(badCtxBody).includes('sensitive params'));
    }

    const throwingDetailReq = new NextRequest(
      'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn'
    );
    Object.defineProperty(throwingDetailReq, 'headers', {
      get() {
        throw new Error('sensitive detail headers error');
      },
    });
    const detail500Res = await getPublicBusinessBySlug(throwingDetailReq, {
      params: Promise.resolve({ slug: 'fptshop-com-vn' }),
    });
    assert.equal(detail500Res.status, 500);
    assertNoStore(detail500Res, 'businesses/[slug] 500');
    assert.equal(detail500Res.headers.get('vary'), 'Origin');
    const detail500Body = (await detail500Res.json()) as {
      ok: boolean;
      code?: string;
    };
    assert.equal(detail500Body.ok, false);
    assert.equal(detail500Body.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(detail500Body).includes('sensitive detail'));

    const healthyDetailRes = await getPublicBusinessBySlug(
      new NextRequest('https://rate.vn/api/v1/rate/businesses/fptshop-com-vn', {
        method: 'GET',
        headers: { Origin: 'https://rate.vn' },
      }),
      { params: Promise.resolve({ slug: 'fptshop%2Ecom%2Evn' }) }
    );
    assert.equal(healthyDetailRes.status, 200);
    assert.equal(
      healthyDetailRes.headers.get('cache-control'),
      'public, s-maxage=120, stale-while-revalidate=300'
    );
    assert.equal(healthyDetailRes.headers.get('ratelimit-limit'), '120');
    assert.equal(
      healthyDetailRes.headers.get('access-control-allow-origin'),
      'https://rate.vn'
    );
    const healthyDetailJson = (await healthyDetailRes.json()) as {
      ok: boolean;
      data: { business: { id: string } };
    };
    assert.equal(healthyDetailJson.ok, true);
    assert.equal(healthyDetailJson.data.business.id, verifiedBiz.id);
  });
});
