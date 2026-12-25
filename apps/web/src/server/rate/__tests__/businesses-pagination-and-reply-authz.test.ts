import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as getOwnerBusinessRoute } from '@/app/api/v1/rate/business/route';
import {
  fetchEnrichedItemMetaMap,
  getOwnerBusinessWorkspace,
  getPublicBusinessDetailResult,
  getPublicBusinessOrganizationRatingResult,
  listAdminBusinessListings,
  listPublicBusinesses,
  moderateAdminBusinessListing,
  replyToBusinessReview,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '../businesses';
import { buildRateOpenApiSpec } from '../openapi';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4854';
const BIZ_A_ID = '11111111-1111-4111-8111-111111114854';
const BIZ_B_ID = '22222222-2222-4222-8222-222222224854';
const REVIEW_ID = '33333333-3333-4333-8333-333333334854';
const PRODUCT_ID = '44444444-4444-4444-8444-444444444854';
const ITEM_TARGET_ID = '55555555-5555-4555-8555-555555554854';
const MERCHANT_TARGET_ID = '66666666-6666-4666-8666-666666664854';
const CLUSTER_TARGET_ID = '77777777-7777-4777-8777-777777774854';
const CAT_ID = '88888888-8888-4888-8888-888888884854';

const POSTGREST_MAX_ROWS = 1_000;

function makeUuid(prefix: string, index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `${prefix}-0000-4000-8000-${hex}`;
}

function makeVerifiedBusinessRow(
  id: string,
  slug: string,
  name: string
): Record<string, unknown> {
  const now = '2026-12-20T00:00:00.000Z';
  return {
    id,
    slug,
    name,
    legal_name: null,
    primary_type: 'seller',
    business_roles: ['seller'],
    country_code: 'VN',
    website_url: `https://${slug}.vn`,
    primary_domain: `${slug}.vn`,
    additional_domains: [],
    contact_email: null,
    contact_phone: null,
    tax_id: null,
    logo_url: null,
    description: null,
    verification_status: 'verified',
    domain_verified_at: now,
    verified_at: now,
    created_at: now,
    updated_at: now,
  };
}

interface QueryTrace {
  table: string;
  selectCols: string;
  selectOpts?: { count?: string; head?: boolean };
  orders: Array<{ col: string; ascending: boolean; nullsFirst?: boolean }>;
  range: { from: number; to: number } | null;
  limit: number | null;
  orExpr: string | null;
  inFilters: Array<{ col: string; vals: readonly unknown[] }>;
  gtFilters: Array<{ col: string; val: unknown }>;
  updatePayload?: Record<string, unknown> | null;
}

interface MockTables {
  businesses?: Array<Record<string, unknown>>;
  business_members?: Array<Record<string, unknown>>;
  business_listings?: Array<Record<string, unknown>>;
  business_claims?: Array<Record<string, unknown>>;
  reviews?: Array<Record<string, unknown>>;
  products?: Array<Record<string, unknown>>;
  master_products?: Array<Record<string, unknown>>;
  items?: Array<Record<string, unknown>>;
  categories?: Array<Record<string, unknown>>;
}

interface MockClientOptions {
  readonly tables: MockTables;
  readonly failListingsOnCall?: number;
  readonly failListingsError?: { code?: string; message: string };
  readonly forceNullCountOnListings?: boolean;
  readonly infiniteFullListingPages?: boolean;
  readonly stalledListingPages?: boolean;
  readonly infiniteFullMemberPages?: boolean;
  readonly stalledMemberPages?: boolean;
  readonly ignoreListingsLimit?: boolean;
  readonly onListingsCall?: (callNumber: number, tables: MockTables) => void;
  readonly onTableCall?: (
    table: string,
    callNumber: number,
    inFilters: ReadonlyArray<{ col: string; vals: readonly unknown[] }>
  ) => {
    readonly error?: { code?: string; message: string };
    readonly throwError?: Error;
    readonly data?: unknown;
  } | void;
  readonly onReviewsCall?: (
    callNumber: number,
    chunkItemIds: readonly unknown[]
  ) => {
    readonly error?: { code?: string; message: string };
    readonly throwError?: Error;
  } | void;
}

function splitTopLevelCommas(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (ch === '(') {
      depth += 1;
      current += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      if (current.length > 0) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function matchesPostgrestClause(
  row: Record<string, unknown>,
  rawClause: string
): boolean {
  const clause = rawClause.trim();
  if (clause.startsWith('and(') && clause.endsWith(')')) {
    const inner = clause.slice(4, -1);
    return splitTopLevelCommas(inner).every((sub) =>
      matchesPostgrestClause(row, sub)
    );
  }
  if (clause.startsWith('or(') && clause.endsWith(')')) {
    const inner = clause.slice(3, -1);
    return splitTopLevelCommas(inner).some((sub) =>
      matchesPostgrestClause(row, sub)
    );
  }
  const parts = clause.split('.');
  const col = parts[0] ?? '';
  const op = parts[1] ?? '';
  const val = parts.slice(2).join('.');
  if (op === 'is') {
    if (val === 'null') return row[col] === null || row[col] === undefined;
    return false;
  }
  if (op === 'eq') {
    return (
      row[col] !== null && row[col] !== undefined && String(row[col]) === val
    );
  }
  if (op === 'ilike') {
    const needle = val.replace(/^%|%$/g, '').toLowerCase();
    return String(row[col] ?? '')
      .toLowerCase()
      .includes(needle);
  }
  return false;
}

/**
 * PostgREST-faithful mock client that enforces the default 1,000-row ceiling
 * per unpaginated/ranged query, PostgreSQL NULLS FIRST/LAST ordering, keyset
 * `.gt()` filtering, nested `and(...)` inside `.or()`, and records every query
 * trace for assertions.
 */
function createPostgrestCappedClient(options: MockClientOptions): {
  readonly client: BusinessesClient;
  readonly traces: QueryTrace[];
} {
  const traces: QueryTrace[] = [];
  const tableCallCounts = new Map<string, number>();
  let listingsCallCount = 0;
  let membersCallCount = 0;
  let reviewsCallCount = 0;

  const client = {
    schema() {
      return {
        from(table: string) {
          const filters: Array<(row: Record<string, unknown>) => boolean> = [];
          const orders: Array<{
            col: string;
            ascending: boolean;
            nullsFirst?: boolean;
          }> = [];
          const inFilters: Array<{ col: string; vals: readonly unknown[] }> =
            [];
          const gtFilters: Array<{ col: string; val: unknown }> = [];
          let rangeBounds: { from: number; to: number } | null = null;
          let limitCount: number | null = null;
          let selectCols = '*';
          let selectOpts: { count?: string; head?: boolean } | undefined;
          let orExpr: string | null = null;
          let isUpdate = false;
          let updatePayload: Record<string, unknown> | null = null;

          const execute = async (expectSingle?: 'single' | 'maybeSingle') => {
            traces.push({
              table,
              selectCols,
              selectOpts,
              orders: [...orders],
              range: rangeBounds,
              limit: limitCount,
              orExpr,
              inFilters: [...inFilters],
              gtFilters: [...gtFilters],
              ...(isUpdate
                ? { updatePayload: updatePayload ? { ...updatePayload } : null }
                : {}),
            });

            const tableCallNumber = (tableCallCounts.get(table) ?? 0) + 1;
            tableCallCounts.set(table, tableCallNumber);
            const tableHook = options.onTableCall?.(
              table,
              tableCallNumber,
              inFilters
            );
            if (tableHook?.throwError) {
              throw tableHook.throwError;
            }
            if (tableHook?.error) {
              return { data: null, count: null, error: tableHook.error };
            }
            if (tableHook && 'data' in tableHook) {
              return { data: tableHook.data, count: null, error: null };
            }

            if (table === 'business_members') {
              membersCallCount += 1;
              if (options.infiniteFullMemberPages) {
                const start = (membersCallCount - 1) * POSTGREST_MAX_ROWS;
                const synthetic = Array.from(
                  { length: POSTGREST_MAX_ROWS },
                  (_, idx) => ({
                    business_id: makeUuid('bbbbbbbb', start + idx + 1),
                    user_id: USER_ID,
                    role: 'owner',
                    status: 'active',
                  })
                );
                return { data: synthetic, count: null, error: null };
              }
              if (options.stalledMemberPages) {
                const synthetic = Array.from(
                  { length: POSTGREST_MAX_ROWS },
                  (_, idx) => ({
                    business_id: makeUuid('bbbbbbbb', idx + 1),
                    user_id: USER_ID,
                    role: 'owner',
                    status: 'active',
                  })
                );
                return { data: synthetic, count: null, error: null };
              }
            }

            if (table === 'business_listings') {
              listingsCallCount += 1;
              options.onListingsCall?.(listingsCallCount, options.tables);
              if (
                options.failListingsOnCall !== undefined &&
                listingsCallCount === options.failListingsOnCall
              ) {
                return {
                  data: null,
                  count: options.forceNullCountOnListings ? null : 999,
                  error: options.failListingsError ?? {
                    code: '57014',
                    message: 'statement timeout on business_listings',
                  },
                };
              }
              if (options.infiniteFullListingPages) {
                const start = (listingsCallCount - 1) * POSTGREST_MAX_ROWS;
                const synthetic = Array.from(
                  { length: POSTGREST_MAX_ROWS },
                  (_, idx) => ({
                    id: makeUuid('aaaaaaaa', start + idx + 1),
                    business_id: BIZ_A_ID,
                    status: 'approved',
                  })
                );
                return { data: synthetic, count: null, error: null };
              }
              if (options.stalledListingPages) {
                // Always returns the exact same IDs so the keyset cursor fails to advance
                const synthetic = Array.from(
                  { length: POSTGREST_MAX_ROWS },
                  (_, idx) => ({
                    id: makeUuid('aaaaaaaa', idx + 1),
                    business_id: BIZ_A_ID,
                    status: 'approved',
                  })
                );
                return { data: synthetic, count: null, error: null };
              }
            }

            if (table === 'reviews' && !isUpdate) {
              reviewsCallCount += 1;
              const chunkIds =
                inFilters.find((f) => f.col === 'item_id')?.vals ?? [];
              const hook = options.onReviewsCall?.(reviewsCallCount, chunkIds);
              if (hook?.throwError) {
                throw hook.throwError;
              }
              if (hook?.error) {
                return { data: null, count: null, error: hook.error };
              }
            }

            const collection =
              (
                options.tables as Record<string, Array<Record<string, unknown>>>
              )[table] ?? [];

            if (isUpdate && updatePayload) {
              const matched = collection.filter((row) =>
                filters.every((fn) => fn(row))
              );
              for (const row of matched) {
                Object.assign(row, updatePayload);
              }
              return {
                data: expectSingle ? (matched[0] ?? null) : matched,
                error: null,
              };
            }

            let rows = collection.filter((row) =>
              filters.every((fn) => fn(row))
            );
            const totalCount = rows.length;

            if (orders.length > 0) {
              rows = [...rows].sort((a, b) => {
                for (const ord of orders) {
                  const aNull = a[ord.col] === null || a[ord.col] === undefined;
                  const bNull = b[ord.col] === null || b[ord.col] === undefined;
                  if (aNull || bNull) {
                    if (aNull && bNull) continue;
                    // PostgreSQL default: DESC -> NULLS FIRST, ASC -> NULLS LAST
                    const nullsFirst =
                      ord.nullsFirst !== undefined
                        ? ord.nullsFirst
                        : !ord.ascending;
                    if (aNull) return nullsFirst ? -1 : 1;
                    return nullsFirst ? 1 : -1;
                  }
                  const av = String(a[ord.col]);
                  const bv = String(b[ord.col]);
                  const cmp = av < bv ? -1 : av > bv ? 1 : 0;
                  if (cmp !== 0) return ord.ascending ? cmp : -cmp;
                }
                return 0;
              });
            }

            if (rangeBounds) {
              const endExclusive = Math.min(
                rangeBounds.to + 1,
                rangeBounds.from + POSTGREST_MAX_ROWS
              );
              rows = rows.slice(rangeBounds.from, endExclusive);
            } else if (
              limitCount !== null &&
              !(table === 'business_listings' && options.ignoreListingsLimit)
            ) {
              rows = rows.slice(0, Math.min(limitCount, POSTGREST_MAX_ROWS));
            } else {
              // Simulate PostgREST default max-rows=1000 cap on unbounded queries
              rows = rows.slice(0, POSTGREST_MAX_ROWS);
            }

            if (expectSingle === 'single') {
              return rows[0]
                ? { data: rows[0], error: null }
                : {
                    data: null,
                    error: { code: 'PGRST116', message: 'Not found' },
                  };
            }
            if (expectSingle === 'maybeSingle') {
              return { data: rows[0] ?? null, error: null };
            }

            const count =
              selectOpts?.count === 'exact' &&
              !(
                table === 'business_listings' &&
                options.forceNullCountOnListings
              )
                ? totalCount
                : null;
            return { data: rows, count, error: null };
          };

          const builder: Record<string, unknown> = {
            select(cols = '*', opts?: { count?: string; head?: boolean }) {
              selectCols = cols;
              selectOpts = opts;
              return builder;
            },
            update(payload: Record<string, unknown>) {
              isUpdate = true;
              updatePayload = payload;
              return builder;
            },
            eq(col: string, val: unknown) {
              filters.push((row) => row[col] === val);
              return builder;
            },
            gt(col: string, val: unknown) {
              gtFilters.push({ col, val });
              filters.push((row) => {
                const raw = row[col];
                if (raw === null || raw === undefined) return false;
                return String(raw) > String(val);
              });
              return builder;
            },
            in(col: string, vals: readonly unknown[]) {
              inFilters.push({ col, vals });
              filters.push((row) => vals.includes(row[col]));
              return builder;
            },
            overlaps(col: string, vals: readonly unknown[]) {
              filters.push((row) => {
                const arr = row[col];
                return Array.isArray(arr) && vals.some((v) => arr.includes(v));
              });
              return builder;
            },
            or(expr: string) {
              orExpr = expr;
              const clauses = splitTopLevelCommas(expr);
              filters.push((row) =>
                clauses.some((clause) => matchesPostgrestClause(row, clause))
              );
              return builder;
            },
            order(
              col: string,
              opts?: { ascending?: boolean; nullsFirst?: boolean }
            ) {
              orders.push({
                col,
                ascending: opts?.ascending !== false,
                ...(opts && 'nullsFirst' in opts
                  ? { nullsFirst: opts.nullsFirst }
                  : {}),
              });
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
              return execute('single');
            },
            maybeSingle() {
              return execute('maybeSingle');
            },
            then(
              onFulfilled: (val: unknown) => unknown,
              onRejected?: (err: unknown) => unknown
            ) {
              return execute().then(onFulfilled, onRejected);
            },
          };

          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;

  return { client, traces };
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('businesses.ts PostgREST pagination & review-reply authz (DOS/Rate#4854)', () => {
  it('replyToBusinessReview pushes approved-listing match to SQL with .or() + .limit(1) so >1,000 listings never return false 403', async () => {
    const listings: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 1_250; i += 1) {
      listings.push({
        id: makeUuid('10000001', i + 1),
        business_id: BIZ_A_ID,
        item_id: makeUuid('20000001', i + 1),
        master_product_id: null,
        merchant_id: null,
        status: 'approved',
      });
    }
    // Target listing sits at index 1,250 (past PostgREST's 1,000-row default cap)
    listings.push({
      id: makeUuid('10000001', 1_251),
      business_id: BIZ_A_ID,
      item_id: null,
      master_product_id: null,
      merchant_id: MERCHANT_TARGET_ID,
      status: 'approved',
    });

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: null,
            product_id: PRODUCT_ID,
            seller_reply: null,
            seller_reply_at: null,
          },
        ],
        products: [
          {
            id: PRODUCT_ID,
            item_id: ITEM_TARGET_ID,
            merchant_id: MERCHANT_TARGET_ID,
            cluster_id: CLUSTER_TARGET_ID,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'mega-retailer', 'Mega'),
        ],
        business_listings: listings,
      },
    });

    setBusinessesTestOverrides({ revalidateTag: () => {} });

    const res = await replyToBusinessReview(client, USER_ID, REVIEW_ID, {
      business_id: BIZ_A_ID,
      seller_reply: 'Thank you for your verified purchase feedback!',
    });

    assert.equal(res.ok, true);

    const listingAuthTrace = traces.find(
      (t) => t.table === 'business_listings'
    );
    assert.ok(listingAuthTrace, 'expected business_listings authz query');
    assert.equal(listingAuthTrace.selectCols, 'id');
    assert.equal(listingAuthTrace.limit, 1);
    assert.equal(
      listingAuthTrace.orExpr,
      `item_id.eq.${ITEM_TARGET_ID},and(item_id.is.null,master_product_id.eq.${CLUSTER_TARGET_ID}),merchant_id.eq.${MERCHANT_TARGET_ID}`
    );
  });

  it('replyToBusinessReview matches business_listings.master_product_id against products.cluster_id and never offer product_id', async () => {
    // 1. Listing linked only via master_product_id = CLUSTER_TARGET_ID authorizes reply
    const clusterMatchMock = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: null,
            product_id: PRODUCT_ID,
            seller_reply: null,
            seller_reply_at: null,
          },
        ],
        products: [
          {
            id: PRODUCT_ID,
            item_id: null,
            merchant_id: null,
            cluster_id: CLUSTER_TARGET_ID,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'cluster-biz', 'Cluster Biz'),
        ],
        business_listings: [
          {
            id: makeUuid('10000003', 1),
            business_id: BIZ_A_ID,
            item_id: null,
            master_product_id: CLUSTER_TARGET_ID,
            merchant_id: null,
            status: 'approved',
          },
        ],
      },
    });
    setBusinessesTestOverrides({ revalidateTag: () => {} });

    const okRes = await replyToBusinessReview(
      clusterMatchMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Official brand reply matched via master cluster ID.',
      }
    );
    assert.equal(okRes.ok, true);
    const okTrace = clusterMatchMock.traces.find(
      (t) => t.table === 'business_listings'
    );
    assert.equal(okTrace?.orExpr, `master_product_id.eq.${CLUSTER_TARGET_ID}`);

    // 2. Listing holding the offer product_id in master_product_id must NOT match
    const offerIdMismatchMock = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: null,
            product_id: PRODUCT_ID,
            seller_reply: null,
            seller_reply_at: null,
          },
        ],
        products: [
          {
            id: PRODUCT_ID,
            item_id: null,
            merchant_id: null,
            cluster_id: CLUSTER_TARGET_ID,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'cluster-biz', 'Cluster Biz'),
        ],
        business_listings: [
          {
            id: makeUuid('10000003', 2),
            business_id: BIZ_A_ID,
            item_id: null,
            master_product_id: PRODUCT_ID,
            merchant_id: null,
            status: 'approved',
          },
        ],
      },
    });

    const forbiddenRes = await replyToBusinessReview(
      offerIdMismatchMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Must not match raw offer product_id.',
      }
    );
    assert.equal(forbiddenRes.ok, false);
    if (!forbiddenRes.ok) {
      assert.equal(forbiddenRes.status, 403);
      assert.equal(forbiddenRes.code, 'REVIEW_REPLY_FORBIDDEN');
    }
  });

  it('replyToBusinessReview skips business_listings .or() query safely when review target IDs are empty or invalid non-UUIDs', async () => {
    const { client, traces } = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: 'not-a-uuid,id.neq.00000000-0000-0000-0000-000000000000',
            product_id: null,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [makeVerifiedBusinessRow(BIZ_A_ID, 'safe-biz', 'Safe Biz')],
        business_listings: [
          {
            id: makeUuid('10000002', 1),
            business_id: BIZ_A_ID,
            item_id: ITEM_TARGET_ID,
            status: 'approved',
          },
        ],
      },
    });

    const res = await replyToBusinessReview(client, USER_ID, REVIEW_ID, {
      business_id: BIZ_A_ID,
      seller_reply: 'Attempt with malformed review item_id.',
    });

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 403);
      assert.equal(res.code, 'REVIEW_REPLY_FORBIDDEN');
    }
    assert.equal(
      traces.filter((t) => t.table === 'business_listings').length,
      0,
      'must not send empty or injected .or() query to business_listings'
    );
  });

  it('replyToBusinessReview propagates DB errors on listing authz as 500/503 instead of false 403', async () => {
    const makeBaseTables = (): MockTables => ({
      reviews: [
        {
          id: REVIEW_ID,
          item_id: ITEM_TARGET_ID,
          product_id: null,
        },
      ],
      business_members: [
        {
          business_id: BIZ_A_ID,
          user_id: USER_ID,
          role: 'owner',
          status: 'active',
        },
      ],
      businesses: [makeVerifiedBusinessRow(BIZ_A_ID, 'err-biz', 'Err Biz')],
      business_listings: [],
    });

    const timeoutMock = createPostgrestCappedClient({
      tables: makeBaseTables(),
      failListingsOnCall: 1,
      failListingsError: { code: '57014', message: 'statement timeout' },
    });
    const timeoutRes = await replyToBusinessReview(
      timeoutMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Valid reply during transient DB timeout.',
      }
    );
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) {
      assert.equal(timeoutRes.status, 500);
      assert.equal(timeoutRes.code, 'REVIEW_REPLY_AUTH_QUERY_FAILED');
    }

    const schemaMock = createPostgrestCappedClient({
      tables: makeBaseTables(),
      failListingsOnCall: 1,
      failListingsError: {
        code: '42P01',
        message: 'relation "rate.business_listings" does not exist',
      },
    });
    const schemaRes = await replyToBusinessReview(
      schemaMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Valid reply when schema is unavailable.',
      }
    );
    assert.equal(schemaRes.ok, false);
    if (!schemaRes.ok) {
      assert.equal(schemaRes.status, 503);
      assert.equal(schemaRes.code, 'schema_unavailable');
    }
  });

  it('listPublicBusinesses paginates approved business_listings past 1,000 rows with deterministic id ordering', async () => {
    const listings: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 1_420; i += 1) {
      listings.push({
        id: makeUuid('30000001', i + 1),
        business_id: BIZ_A_ID,
        status: 'approved',
      });
    }
    for (let i = 0; i < 50; i += 1) {
      listings.push({
        id: makeUuid('30000002', i + 1),
        business_id: BIZ_A_ID,
        status: 'draft',
      });
    }
    for (let i = 0; i < 930; i += 1) {
      listings.push({
        id: makeUuid('30000003', i + 1),
        business_id: BIZ_B_ID,
        status: 'approved',
      });
    }

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'biz-alpha', 'Biz Alpha'),
          makeVerifiedBusinessRow(BIZ_B_ID, 'biz-beta', 'Biz Beta'),
        ],
        business_listings: listings,
      },
    });

    setBusinessesTestOverrides({ readClient: client });
    const result = await listPublicBusinesses({ limit: 24, offset: 0 });

    assert.equal(result.degraded, undefined);
    assert.equal(result.total, 2);
    const byId = new Map(result.businesses.map((b) => [b.id, b]));
    assert.equal(byId.get(BIZ_A_ID)?.approved_listing_count, 1_420);
    assert.equal(byId.get(BIZ_B_ID)?.approved_listing_count, 930);

    const listingTraces = traces.filter((t) => t.table === 'business_listings');
    assert.equal(listingTraces.length, 3);
    assert.deepEqual(
      listingTraces.map((t) => t.range),
      [null, null, null]
    );
    assert.deepEqual(
      listingTraces.map((t) => t.limit),
      [1_000, 1_000, 1_000]
    );
    assert.deepEqual(
      listingTraces.map((t) => t.gtFilters),
      [
        [],
        [{ col: 'id', val: makeUuid('30000001', 1_000) }],
        [{ col: 'id', val: makeUuid('30000003', 580) }],
      ]
    );
    for (const trace of listingTraces) {
      assert.deepEqual(trace.orders, [{ col: 'id', ascending: true }]);
    }
  });

  it('listPublicBusinesses marks degraded on page-2 error and terminates cleanly at page cap', async () => {
    const twoPagesOfListings = Array.from({ length: 1_200 }, (_, i) => ({
      id: makeUuid('30000004', i + 1),
      business_id: BIZ_A_ID,
      status: 'approved',
    }));

    const page2ErrorMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'biz-page2-err', 'Biz Page2 Err'),
        ],
        business_listings: twoPagesOfListings,
      },
      failListingsOnCall: 2,
    });
    setBusinessesTestOverrides({ readClient: page2ErrorMock.client });
    const errRes = await listPublicBusinesses({ limit: 24, offset: 0 });
    assert.equal(errRes.degraded, true);
    assert.equal(errRes.businesses.length, 1);

    const infiniteMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'biz-capped', 'Biz Capped'),
        ],
        business_listings: [],
      },
      infiniteFullListingPages: true,
    });
    setBusinessesTestOverrides({ readClient: infiniteMock.client });
    const cappedRes = await listPublicBusinesses({ limit: 24, offset: 0 });
    assert.equal(cappedRes.degraded, true);
    assert.equal(
      infiniteMock.traces.filter((t) => t.table === 'business_listings').length,
      100,
      'pagination loop must stop at hard page cap'
    );
  });

  it('getOwnerBusinessWorkspace paginates owner business_listings past 1,000 rows without dropping counts or inbox reviews', async () => {
    const listings: Array<Record<string, unknown>> = [];
    // First 1,050 listings are non-approved or unlinked so listing #1,051+ sits past row 1,000
    for (let i = 0; i < 600; i += 1) {
      listings.push({
        id: makeUuid('40000001', i + 1),
        business_id: BIZ_A_ID,
        item_id: null,
        title: `Draft Listing ${i + 1}`,
        status: 'draft',
      });
    }
    for (let i = 0; i < 450; i += 1) {
      listings.push({
        id: makeUuid('40000002', i + 1),
        business_id: BIZ_A_ID,
        item_id: null,
        title: `Pending Listing ${i + 1}`,
        status: 'pending_review',
      });
    }
    // 200 approved linked listings starting at row #1,051 (including ITEM_TARGET_ID at #1,051)
    listings.push({
      id: makeUuid('40000003', 1),
      business_id: BIZ_A_ID,
      item_id: ITEM_TARGET_ID,
      title: 'Flagship Item Past 1000',
      status: 'approved',
    });
    for (let i = 1; i < 200; i += 1) {
      listings.push({
        id: makeUuid('40000003', i + 1),
        business_id: BIZ_A_ID,
        item_id: makeUuid('50000003', i + 1),
        title: `Approved Listing ${i + 1}`,
        status: 'approved',
      });
    }

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'owner-scale-biz', 'Owner Scale'),
        ],
        business_listings: listings,
        business_claims: [],
        items: [
          {
            id: ITEM_TARGET_ID,
            slug: 'flagship-item-past-1000',
            name: 'Flagship Item Past 1000',
            entity_type: 'product',
            category_id: CAT_ID,
            thumbnail: null,
            average_rating: 4.9,
            user_rating_weighted: 4.9,
            authentic_review_count: 10,
            total_reviews: 10,
            min_price: null,
          },
        ],
        categories: [{ id: CAT_ID, slug: 'smartphones' }],
        reviews: [
          {
            id: REVIEW_ID,
            item_id: ITEM_TARGET_ID,
            author_name: 'Verified Buyer',
            rating_star: 5,
            comment: 'Great product discovered past row 1000.',
            seller_reply: null,
            seller_reply_at: null,
            created_at: '2026-12-20T10:00:00.000Z',
          },
        ],
      },
    });

    const result = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.businesses.length, 1);
      assert.deepEqual(result.businesses[0]?.listing_counts, {
        total: 1_250,
        draft: 600,
        pending_review: 450,
        approved: 200,
        rejected: 0,
        archived: 0,
      });
      assert.equal(result.reviews.length, 1);
      assert.equal(result.reviews[0]?.id, REVIEW_ID);
      assert.equal(result.reviews[0]?.item_id, ITEM_TARGET_ID);
      assert.equal(
        result.reviews[0]?.public_href,
        '/smartphones/flagship-item-past-1000'
      );
    }

    const listingTraces = traces.filter((t) => t.table === 'business_listings');
    assert.equal(listingTraces.length, 2);
    assert.deepEqual(
      listingTraces.map((t) => t.range),
      [null, null]
    );
    assert.deepEqual(
      listingTraces.map((t) => t.limit),
      [1_000, 1_000]
    );
    assert.deepEqual(
      listingTraces.map((t) => t.gtFilters),
      [[], [{ col: 'id', val: makeUuid('40000002', 400) }]]
    );
    for (const trace of listingTraces) {
      assert.deepEqual(trace.orders, [{ col: 'id', ascending: true }]);
    }

    // Enrichment lookup must only fetch distinct item_ids present in returned top reviews
    const itemsTrace = traces.find((t) => t.table === 'items');
    assert.ok(itemsTrace);
    const inIdFilter = itemsTrace.inFilters.find((f) => f.col === 'id');
    assert.ok(inIdFilter);
    assert.deepEqual(inIdFilter.vals, [ITEM_TARGET_ID]);
  });

  it('getOwnerBusinessWorkspace queries reviews across all >50 verified items in chunks and enriches only matched top-40 items', async () => {
    const listings: Array<Record<string, unknown>> = [];
    const items: Array<Record<string, unknown>> = [];
    const reviews: Array<Record<string, unknown>> = [];

    // 75 verified linked items ordered by listing id ASC
    for (let i = 1; i <= 75; i += 1) {
      const itemId = makeUuid('51000001', i);
      listings.push({
        id: makeUuid('41000001', i),
        business_id: BIZ_A_ID,
        item_id: itemId,
        title: `Linked Item ${i}`,
        status: 'approved',
      });
      items.push({
        id: itemId,
        slug: `linked-item-${i}`,
        name: `Linked Item ${i}`,
        entity_type: 'product',
        category_id: CAT_ID,
        thumbnail: null,
        average_rating: 4.5,
        user_rating_weighted: 4.5,
        authentic_review_count: 5,
        total_reviews: 5,
        min_price: null,
      });
    }

    // 45 older reviews on items #1..#45 (chunk 1)
    for (let i = 1; i <= 45; i += 1) {
      const day = String(1 + Math.floor((i - 1) / 2)).padStart(2, '0');
      const hour = String((i - 1) % 24).padStart(2, '0');
      reviews.push({
        id: makeUuid('71000001', i),
        item_id: makeUuid('51000001', i),
        author_name: `Buyer ${i}`,
        rating_star: 4,
        comment: `Older review ${i}`,
        seller_reply: null,
        seller_reply_at: null,
        created_at: `2026-11-${day}T${hour}:00:00.000Z`,
      });
    }

    // Newest review sits on item #55 (chunk 2, beyond the first 50 UUIDs)
    const item55Id = makeUuid('51000001', 55);
    const newestReviewId = makeUuid('71000099', 55);
    reviews.push({
      id: newestReviewId,
      item_id: item55Id,
      author_name: 'Newest Buyer On Item 55',
      rating_star: 5,
      comment: 'Brand new review on item #55.',
      seller_reply: null,
      seller_reply_at: null,
      created_at: '2026-12-25T09:00:00.000Z',
    });

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'multi-chunk-biz', 'Multi Chunk'),
        ],
        business_listings: listings,
        business_claims: [],
        items,
        categories: [{ id: CAT_ID, slug: 'smartphones' }],
        reviews,
      },
    });

    const result = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.reviews.length, 40);
      assert.equal(
        result.reviews[0]?.id,
        newestReviewId,
        'newest review on item #55 must appear at the top of the owner inbox'
      );
      assert.equal(result.reviews[0]?.item_id, item55Id);
      assert.equal(result.reviews[0]?.item_name, 'Linked Item 55');
      assert.equal(
        result.reviews[0]?.public_href,
        '/smartphones/linked-item-55'
      );
    }

    // Reviews queried in 2 bounded chunks (50 + 25)
    const reviewTraces = traces.filter((t) => t.table === 'reviews');
    assert.equal(reviewTraces.length, 2);
    assert.deepEqual(
      reviewTraces.map(
        (t) => t.inFilters.find((f) => f.col === 'item_id')?.vals.length
      ),
      [50, 25]
    );

    // Only the distinct item_ids present in the returned top 40 reviews are enriched
    const itemsTrace = traces.find((t) => t.table === 'items');
    assert.ok(itemsTrace);
    const enrichedIds =
      itemsTrace.inFilters.find((f) => f.col === 'id')?.vals ?? [];
    assert.equal(enrichedIds.length, 40);
    assert.ok(enrichedIds.includes(item55Id));
  });

  it('getOwnerBusinessWorkspace fails closed with 503 BUSINESS_LISTINGS_TRUNCATED when hitting the pagination cap', async () => {
    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'owner-cap-biz', 'Owner Cap'),
        ],
        business_listings: [],
      },
      infiniteFullListingPages: true,
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.code, 'BUSINESS_LISTINGS_TRUNCATED');
    }
    assert.equal(
      traces.filter((t) => t.table === 'business_listings').length,
      100,
      'owner listing pagination must stop at the 100-page cap'
    );
  });

  it('getOwnerBusinessWorkspace propagates paginated business_listings errors cleanly', async () => {
    const listings = Array.from({ length: 1_100 }, (_, i) => ({
      id: makeUuid('40000009', i + 1),
      business_id: BIZ_A_ID,
      item_id: null,
      title: `Listing ${i + 1}`,
      status: 'approved',
    }));

    const { client } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'owner-err-biz', 'Owner Err'),
        ],
        business_listings: listings,
      },
      failListingsOnCall: 2,
      failListingsError: { code: '57014', message: 'page 2 timeout' },
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 500);
      assert.equal(res.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
    }
  });

  it('getPublicBusinessDetailResult requests { count: exact } on .limit(100) listings and reports exact approved_listing_count > 100', async () => {
    const now = '2026-12-20T00:00:00.000Z';
    const listings = Array.from({ length: 175 }, (_, i) => ({
      id: makeUuid('60000001', i + 1),
      business_id: BIZ_A_ID,
      item_id: null,
      master_product_id: null,
      merchant_id: null,
      listing_kind: 'product',
      relationship_role: 'seller',
      title: `Catalog Listing ${i + 1}`,
      category_slug: 'smartphones',
      summary: null,
      website_url: null,
      address: null,
      province: null,
      price_vnd: 1_000_000,
      status: 'approved',
      created_at: now,
      updated_at: now,
    }));

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'big-catalog-vn', 'Big Catalog'),
        ],
        business_listings: listings,
      },
    });

    setBusinessesTestOverrides({ readClient: client });
    const res = await getPublicBusinessDetailResult('big-catalog-vn');

    assert.equal(res.status, 'ok');
    if (res.status === 'ok') {
      assert.equal(res.degraded, undefined);
      assert.equal(res.detail.listings.length, 100);
      assert.equal(
        res.detail.business.approved_listing_count,
        175,
        'approved_listing_count must reflect exact count above the 100-row display limit'
      );
    }

    const listingTrace = traces.find((t) => t.table === 'business_listings');
    assert.ok(listingTrace);
    assert.equal(listingTrace.selectOpts?.count, 'exact');
    assert.equal(listingTrace.limit, 100);

    // Fallback: when count is null, falls back cleanly to listings.length
    const nullCountMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'big-catalog-vn', 'Big Catalog'),
        ],
        business_listings: listings,
      },
      forceNullCountOnListings: true,
    });
    setBusinessesTestOverrides({ readClient: nullCountMock.client });
    const fallbackRes = await getPublicBusinessDetailResult('big-catalog-vn');
    assert.equal(fallbackRes.status, 'ok');
    if (fallbackRes.status === 'ok') {
      assert.equal(fallbackRes.detail.listings.length, 100);
      assert.equal(fallbackRes.detail.business.approved_listing_count, 100);
    }

    // Degraded: when listings query errors, never trusts count and marks degraded
    const errorMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'big-catalog-vn', 'Big Catalog'),
        ],
        business_listings: listings,
      },
      failListingsOnCall: 1,
    });
    setBusinessesTestOverrides({ readClient: errorMock.client });
    const degradedRes = await getPublicBusinessDetailResult('big-catalog-vn');
    assert.equal(degradedRes.status, 'ok');
    if (degradedRes.status === 'ok') {
      assert.equal(degradedRes.degraded, true);
      assert.equal(degradedRes.detail.listings.length, 0);
      assert.equal(degradedRes.detail.business.approved_listing_count, 0);
    }
  });
});

describe('businesses.ts Wave 110 hardening (DOS/Rate#4867)', () => {
  const ITEM_OTHER_ID = '55555555-5555-4555-8555-555555559999';
  const LISTING_ID = '99999999-9999-4999-8999-999999994867';

  it('[P1] moderateAdminBusinessListing clears stale master_product_id when item_id is reassigned and preserves it when unchanged', async () => {
    const now = '2026-12-25T00:00:00.000Z';
    const baseListing = {
      id: LISTING_ID,
      business_id: BIZ_A_ID,
      item_id: ITEM_TARGET_ID,
      master_product_id: CLUSTER_TARGET_ID,
      merchant_id: null,
      claim_id: null,
      listing_kind: 'product',
      relationship_role: 'seller',
      title: 'Original Item Listing',
      category_slug: 'smartphones',
      summary: null,
      website_url: null,
      address: null,
      province: null,
      price_vnd: 10_000_000,
      status: 'pending_review',
      moderation_note: null,
      reviewed_by: null,
      reviewed_at: null,
      created_by: USER_ID,
      created_at: now,
      updated_at: now,
    };

    // 1. Reassigning item_id from ITEM_TARGET_ID -> ITEM_OTHER_ID must clear master_product_id to null
    const reassignMock = createPostgrestCappedClient({
      tables: {
        business_listings: [{ ...baseListing }],
      },
    });
    setBusinessesTestOverrides({ revalidateTag: () => {} });
    const reassigned = await moderateAdminBusinessListing(reassignMock.client, {
      listingId: LISTING_ID,
      status: 'approved',
      itemId: ITEM_OTHER_ID,
      reviewedBy: 'mod-1',
    });
    assert.equal(reassigned.ok, true);
    if (reassigned.ok) {
      assert.equal(reassigned.listing.item_id, ITEM_OTHER_ID);
      assert.equal(reassigned.listing.master_product_id, null);
    }
    const reassignUpdateTrace = reassignMock.traces.find(
      (t) => t.table === 'business_listings' && t.updatePayload
    );
    assert.ok(reassignUpdateTrace?.updatePayload);
    assert.equal(reassignUpdateTrace.updatePayload.item_id, ITEM_OTHER_ID);
    assert.equal(reassignUpdateTrace.updatePayload.master_product_id, null);

    // 2. Re-approving with the SAME item_id preserves master_product_id
    const sameItemMock = createPostgrestCappedClient({
      tables: {
        business_listings: [{ ...baseListing }],
      },
    });
    const unchanged = await moderateAdminBusinessListing(sameItemMock.client, {
      listingId: LISTING_ID,
      status: 'approved',
      itemId: ITEM_TARGET_ID,
      reviewedBy: 'mod-1',
    });
    assert.equal(unchanged.ok, true);
    if (unchanged.ok) {
      assert.equal(unchanged.listing.item_id, ITEM_TARGET_ID);
      assert.equal(unchanged.listing.master_product_id, CLUSTER_TARGET_ID);
    }
    const unchangedUpdateTrace = sameItemMock.traces.find(
      (t) => t.table === 'business_listings' && t.updatePayload
    );
    assert.ok(unchangedUpdateTrace?.updatePayload);
    assert.equal(
      'master_product_id' in unchangedUpdateTrace.updatePayload,
      false
    );

    // 3. Assigning item_id on a master-only listing (existing.item_id = null) also clears stale master_product_id
    const masterOnlyMock = createPostgrestCappedClient({
      tables: {
        business_listings: [{ ...baseListing, item_id: null }],
      },
    });
    const assigned = await moderateAdminBusinessListing(masterOnlyMock.client, {
      listingId: LISTING_ID,
      status: 'approved',
      itemId: ITEM_OTHER_ID,
      reviewedBy: 'mod-1',
    });
    assert.equal(assigned.ok, true);
    if (assigned.ok) {
      assert.equal(assigned.listing.item_id, ITEM_OTHER_ID);
      assert.equal(assigned.listing.master_product_id, null);
    }
  });

  it('[P1] replyToBusinessReview blocks a listing pinned to item B from replying to item A via stale master_product_id while keeping master-only listings working', async () => {
    // Case A: Listing pinned to ITEM_OTHER_ID (B) with stale master_product_id = CLUSTER_TARGET_ID
    // Review belongs to ITEM_TARGET_ID (A) + CLUSTER_TARGET_ID -> MUST BE FORBIDDEN (403)
    const staleMasterMock = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: ITEM_TARGET_ID,
            product_id: PRODUCT_ID,
            seller_reply: null,
            seller_reply_at: null,
          },
        ],
        products: [
          {
            id: PRODUCT_ID,
            item_id: ITEM_TARGET_ID,
            merchant_id: null,
            cluster_id: CLUSTER_TARGET_ID,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'reassigned-biz', 'Reassigned Biz'),
        ],
        business_listings: [
          {
            id: LISTING_ID,
            business_id: BIZ_A_ID,
            item_id: ITEM_OTHER_ID,
            master_product_id: CLUSTER_TARGET_ID,
            merchant_id: null,
            status: 'approved',
          },
        ],
      },
    });
    setBusinessesTestOverrides({ revalidateTag: () => {} });

    const forbidden = await replyToBusinessReview(
      staleMasterMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Unauthorized reply via stale master_product_id link.',
      }
    );
    assert.equal(forbidden.ok, false);
    if (!forbidden.ok) {
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.code, 'REVIEW_REPLY_FORBIDDEN');
    }
    const staleTrace = staleMasterMock.traces.find(
      (t) => t.table === 'business_listings'
    );
    assert.equal(
      staleTrace?.orExpr,
      `item_id.eq.${ITEM_TARGET_ID},and(item_id.is.null,master_product_id.eq.${CLUSTER_TARGET_ID})`
    );

    // Case B: Master-only listing (item_id = null, master_product_id = CLUSTER_TARGET_ID)
    // Review belongs to ITEM_TARGET_ID + CLUSTER_TARGET_ID -> STILL AUTHORIZED
    const masterOnlyMock = createPostgrestCappedClient({
      tables: {
        reviews: [
          {
            id: REVIEW_ID,
            item_id: ITEM_TARGET_ID,
            product_id: PRODUCT_ID,
            seller_reply: null,
            seller_reply_at: null,
          },
        ],
        products: [
          {
            id: PRODUCT_ID,
            item_id: ITEM_TARGET_ID,
            merchant_id: null,
            cluster_id: CLUSTER_TARGET_ID,
          },
        ],
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'master-only-biz', 'Master Only'),
        ],
        business_listings: [
          {
            id: LISTING_ID,
            business_id: BIZ_A_ID,
            item_id: null,
            master_product_id: CLUSTER_TARGET_ID,
            merchant_id: null,
            status: 'approved',
          },
        ],
      },
    });

    const allowed = await replyToBusinessReview(
      masterOnlyMock.client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_A_ID,
        seller_reply: 'Authorized reply from master-only listing.',
      }
    );
    assert.equal(allowed.ok, true);
  });

  it('[P2] keyset pagination prevents offset drift on concurrent deletions and insertions in listPublicBusinesses and getOwnerBusinessWorkspace', async () => {
    // 1. listPublicBusinesses: delete 5 already-read rows before page 2 -> zero skipped rows
    const publicListings = Array.from({ length: 1_200 }, (_, i) => ({
      id: makeUuid('31000001', i + 1),
      business_id: BIZ_A_ID,
      status: 'approved',
    }));

    const publicDriftMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'drift-biz', 'Drift Biz'),
        ],
        business_listings: publicListings,
      },
      onListingsCall(callNumber, tables) {
        if (callNumber === 2 && tables.business_listings) {
          // Concurrent archive of 5 rows from page 1 would skip 5 rows under OFFSET pagination
          tables.business_listings.splice(0, 5);
        }
      },
    });
    setBusinessesTestOverrides({ readClient: publicDriftMock.client });
    const pubRes = await listPublicBusinesses({ limit: 24, offset: 0 });
    assert.equal(pubRes.degraded, undefined);
    assert.equal(
      pubRes.businesses[0]?.approved_listing_count,
      1_200,
      'keyset pagination must count all 200 remaining page-2 rows without skipping 5'
    );

    // 2. getOwnerBusinessWorkspace: insert 3 earlier-UUID rows before page 2 -> zero duplicated rows
    const ownerListings = Array.from({ length: 1_150 }, (_, i) => ({
      id: makeUuid('41000002', i + 10),
      business_id: BIZ_A_ID,
      item_id: null,
      title: `Owner Listing ${i + 10}`,
      status: 'approved',
    }));
    const ownerDriftMock = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'owner-drift', 'Owner Drift'),
        ],
        business_listings: ownerListings,
        business_claims: [],
      },
      onListingsCall(callNumber, tables) {
        if (callNumber === 2 && tables.business_listings) {
          // Concurrent inserts with lower UUIDs would duplicate 3 page-1 rows under OFFSET pagination
          tables.business_listings.unshift(
            {
              id: makeUuid('41000002', 1),
              business_id: BIZ_A_ID,
              item_id: null,
              title: 'Early Insert 1',
              status: 'approved',
            },
            {
              id: makeUuid('41000002', 2),
              business_id: BIZ_A_ID,
              item_id: null,
              title: 'Early Insert 2',
              status: 'approved',
            },
            {
              id: makeUuid('41000002', 3),
              business_id: BIZ_A_ID,
              item_id: null,
              title: 'Early Insert 3',
              status: 'approved',
            }
          );
        }
      },
    });
    const ownerRes = await getOwnerBusinessWorkspace(
      ownerDriftMock.client,
      USER_ID
    );
    assert.equal(ownerRes.ok, true);
    if (ownerRes.ok) {
      assert.equal(
        ownerRes.businesses[0]?.listing_counts.approved,
        1_150,
        'keyset pagination must never double-count rows when lower UUIDs are inserted mid-scan'
      );
    }

    // 3. Stalled keyset cursor guard: fails fast without looping to 100 pages
    const stalledPublicMock = createPostgrestCappedClient({
      tables: {
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'stalled-pub', 'Stalled Pub'),
        ],
        business_listings: [],
      },
      stalledListingPages: true,
    });
    setBusinessesTestOverrides({ readClient: stalledPublicMock.client });
    const stalledPubRes = await listPublicBusinesses({ limit: 24, offset: 0 });
    assert.equal(stalledPubRes.degraded, true);
    assert.equal(
      stalledPublicMock.traces.filter((t) => t.table === 'business_listings')
        .length,
      2,
      'listPublicBusinesses must abort immediately when keyset cursor does not advance'
    );

    const stalledOwnerMock = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'stalled-owner', 'Stalled Owner'),
        ],
        business_listings: [],
      },
      stalledListingPages: true,
    });
    const stalledOwnerRes = await getOwnerBusinessWorkspace(
      stalledOwnerMock.client,
      USER_ID
    );
    assert.equal(stalledOwnerRes.ok, false);
    if (!stalledOwnerRes.ok) {
      assert.equal(stalledOwnerRes.status, 500);
      assert.equal(stalledOwnerRes.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
    }
    assert.equal(
      stalledOwnerMock.traces.filter((t) => t.table === 'business_listings')
        .length,
      2,
      'fetchAllOwnerWorkspaceListings must abort immediately when keyset cursor does not advance'
    );
  });

  it('[P2] getOwnerBusinessWorkspace prioritizes verified business listings over higher-UUID unverified listings for the same item', async () => {
    const pendingBizRow = {
      ...makeVerifiedBusinessRow(BIZ_B_ID, 'pending-biz', 'Pending Biz'),
      verification_status: 'pending',
      verified_at: null,
    };

    const { client } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
          {
            business_id: BIZ_B_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'verified-biz', 'Verified Biz'),
          pendingBizRow,
        ],
        business_listings: [
          // Lower UUID belongs to the verified business
          {
            id: makeUuid('42000001', 1),
            business_id: BIZ_A_ID,
            item_id: ITEM_TARGET_ID,
            title: 'Verified Listing',
            status: 'approved',
          },
          // Higher UUID belongs to the unverified business on the SAME item_id
          {
            id: makeUuid('ffffffff', 999),
            business_id: BIZ_B_ID,
            item_id: ITEM_TARGET_ID,
            title: 'Unverified Listing Higher UUID',
            status: 'approved',
          },
        ],
        business_claims: [],
        items: [
          {
            id: ITEM_TARGET_ID,
            slug: 'shared-flagship',
            name: 'Shared Flagship',
            entity_type: 'product',
            category_id: CAT_ID,
            thumbnail: null,
            average_rating: 4.8,
            user_rating_weighted: 4.8,
            authentic_review_count: 1,
            total_reviews: 1,
            min_price: null,
          },
        ],
        categories: [{ id: CAT_ID, slug: 'smartphones' }],
        reviews: [
          {
            id: REVIEW_ID,
            item_id: ITEM_TARGET_ID,
            author_name: 'Buyer One',
            rating_star: 5,
            comment: 'Must appear in verified business inbox.',
            seller_reply: null,
            seller_reply_at: null,
            created_at: '2026-12-25T08:00:00.000Z',
          },
        ],
      },
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.reviews.length, 1);
      assert.equal(res.reviews[0]?.business_id, BIZ_A_ID);
      assert.equal(res.reviews[0]?.listing_id, makeUuid('42000001', 1));
      const bizById = new Map(res.businesses.map((b) => [b.id, b]));
      assert.equal(bizById.get(BIZ_A_ID)?.listing_counts.approved, 1);
      assert.equal(bizById.get(BIZ_B_ID)?.listing_counts.approved, 1);
    }
  });

  it('[P2] getOwnerBusinessWorkspace orders inbox chunks with nullsFirst: false and id DESC tie-breaker so null timestamps never displace newest reviews', async () => {
    const reviews: Array<Record<string, unknown>> = [];
    // 50 reviews with created_at = null (under default Postgres NULLS FIRST, these would fill the limit(40) window)
    for (let i = 1; i <= 50; i += 1) {
      reviews.push({
        id: makeUuid('72000001', i),
        item_id: ITEM_TARGET_ID,
        author_name: `Null Timestamp Reviewer ${i}`,
        rating_star: 4,
        comment: `Null created_at #${i}`,
        seller_reply: null,
        seller_reply_at: null,
        created_at: null,
      });
    }
    // 2 tied-timestamp reviews at 2026-12-25T10:00:00.000Z
    const tiedLowId = makeUuid('72000002', 1);
    const tiedHighId = makeUuid('72000002', 99);
    reviews.push(
      {
        id: tiedLowId,
        item_id: ITEM_TARGET_ID,
        author_name: 'Tied Low',
        rating_star: 5,
        comment: 'Tied timestamp low UUID',
        seller_reply: null,
        seller_reply_at: null,
        created_at: '2026-12-25T10:00:00.000Z',
      },
      {
        id: tiedHighId,
        item_id: ITEM_TARGET_ID,
        author_name: 'Tied High',
        rating_star: 5,
        comment: 'Tied timestamp high UUID',
        seller_reply: null,
        seller_reply_at: null,
        created_at: '2026-12-25T10:00:00.000Z',
      }
    );

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'ordered-biz', 'Ordered Biz'),
        ],
        business_listings: [
          {
            id: makeUuid('43000001', 1),
            business_id: BIZ_A_ID,
            item_id: ITEM_TARGET_ID,
            title: 'Ordered Item',
            status: 'approved',
          },
        ],
        business_claims: [],
        items: [],
        reviews,
      },
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.reviews_degraded, undefined);
      assert.equal(res.reviews.length, 40);
      assert.equal(res.reviews[0]?.id, tiedHighId);
      assert.equal(res.reviews[1]?.id, tiedLowId);
      // Remaining 38 null-timestamp reviews must also sort strictly by id DESC
      // (avoiding (-Infinity) - (-Infinity) = NaN comparator bugs).
      assert.equal(res.reviews[2]?.id, makeUuid('72000001', 50));
      assert.equal(res.reviews[3]?.id, makeUuid('72000001', 49));
      assert.equal(res.reviews[39]?.id, makeUuid('72000001', 13));
    }

    const reviewTrace = traces.find((t) => t.table === 'reviews');
    assert.ok(reviewTrace);
    assert.deepEqual(reviewTrace.orders, [
      { col: 'created_at', ascending: false, nullsFirst: false },
      { col: 'id', ascending: false },
    ]);
  });

  it('[P2] getOwnerBusinessWorkspace retries failed inbox chunks once, surfaces reviews_degraded on persistent failure or item-cap truncation, and matches OpenAPI schema', async () => {
    const buildChunkTables = (itemCount: number): MockTables => {
      const listings: Array<Record<string, unknown>> = [];
      const reviews: Array<Record<string, unknown>> = [];
      for (let i = 1; i <= itemCount; i += 1) {
        const itemId = makeUuid('54000001', i);
        listings.push({
          id: makeUuid('44000001', i),
          business_id: BIZ_A_ID,
          item_id: itemId,
          title: `Item ${i}`,
          status: 'approved',
        });
      }
      reviews.push(
        {
          id: makeUuid('74000001', 1),
          item_id: makeUuid('54000001', 1),
          author_name: 'Chunk 1 Buyer',
          rating_star: 5,
          comment: 'Chunk 1 review',
          seller_reply: null,
          seller_reply_at: null,
          created_at: '2026-12-24T10:00:00.000Z',
        },
        {
          id: makeUuid('74000001', 2),
          item_id: makeUuid('54000001', 55),
          author_name: 'Chunk 2 Buyer',
          rating_star: 5,
          comment: 'Chunk 2 review',
          seller_reply: null,
          seller_reply_at: null,
          created_at: '2026-12-25T10:00:00.000Z',
        }
      );
      return {
        business_members: [
          {
            business_id: BIZ_A_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
        ],
        businesses: [
          makeVerifiedBusinessRow(BIZ_A_ID, 'inbox-retry-biz', 'Inbox Retry'),
        ],
        business_listings: listings,
        business_claims: [],
        items: [],
        reviews,
      };
    };

    // 1. Transient chunk-2 failure succeeds on retry -> complete inbox (no reviews_degraded)
    let chunk2Attempts = 0;
    const retrySucceedsMock = createPostgrestCappedClient({
      tables: buildChunkTables(60),
      onReviewsCall(_callNum, chunkIds) {
        if (chunkIds.includes(makeUuid('54000001', 55))) {
          chunk2Attempts += 1;
          if (chunk2Attempts === 1) {
            return {
              error: { code: '57014', message: 'transient timeout on chunk 2' },
            };
          }
        }
      },
    });
    const recoveredRes = await getOwnerBusinessWorkspace(
      retrySucceedsMock.client,
      USER_ID
    );
    assert.equal(recoveredRes.ok, true);
    if (recoveredRes.ok) {
      assert.equal(recoveredRes.reviews_degraded, undefined);
      assert.equal(recoveredRes.reviews.length, 2);
      assert.equal(recoveredRes.reviews[0]?.id, makeUuid('74000001', 2));
    }
    assert.equal(chunk2Attempts, 2, 'failed chunk must be retried once');

    // 2. Persistent chunk-2 failure -> partial reviews returned + reviews_degraded: true (and passed through route.ts)
    let persistentChunk2Attempts = 0;
    const persistentFailMock = createPostgrestCappedClient({
      tables: buildChunkTables(60),
      onReviewsCall(_callNum, chunkIds) {
        if (chunkIds.includes(makeUuid('54000001', 55))) {
          persistentChunk2Attempts += 1;
          return {
            error: { code: '57014', message: 'persistent chunk 2 failure' },
          };
        }
      },
    });
    setBusinessesTestOverrides({
      adminClient: persistentFailMock.client,
      authenticate: async () =>
        ({
          ok: true,
          userId: USER_ID,
          email: 'owner@rate.vn',
          user: { id: USER_ID } as unknown,
          rateClient: persistentFailMock.client.schema('rate') as unknown,
        }) as unknown as import('../request-auth').AuthenticatedRateRequest,
    });
    const routeRes = await getOwnerBusinessRoute(
      new NextRequest('https://rate.vn/api/v1/rate/business', { method: 'GET' })
    );
    assert.equal(routeRes.status, 200);
    const routeJson = (await routeRes.json()) as {
      ok: boolean;
      data: { reviews: Array<{ id: string }>; reviews_degraded?: boolean };
    };
    assert.equal(routeJson.ok, true);
    assert.equal(routeJson.data.reviews_degraded, true);
    assert.equal(routeJson.data.reviews.length, 1);
    assert.equal(routeJson.data.reviews[0]?.id, makeUuid('74000001', 1));
    assert.equal(persistentChunk2Attempts, 2);

    // 3. Item-cap truncation (> 10,000 verified items) -> reviews_degraded: true
    const cappedMock = createPostgrestCappedClient({
      tables: buildChunkTables(10_001),
    });
    const cappedRes = await getOwnerBusinessWorkspace(
      cappedMock.client,
      USER_ID
    );
    assert.equal(cappedRes.ok, true);
    if (cappedRes.ok) {
      assert.equal(cappedRes.reviews_degraded, true);
    }
    assert.equal(
      cappedMock.traces.filter((t) => t.table === 'reviews').length,
      200,
      'inbox must cap review chunk queries at 200 chunks (10,000 items)'
    );

    // 4. OpenAPI schema documents optional reviews_degraded boolean on GET /api/v1/rate/business
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const workspace200 = spec.paths['/api/v1/rate/business']?.get?.responses[
      '200'
    ]?.content?.['application/json']?.schema as
      | {
          properties?: {
            data?: {
              required?: string[];
              properties?: Record<string, { type?: string }>;
            };
          };
        }
      | undefined;
    assert.equal(
      workspace200?.properties?.data?.properties?.reviews_degraded?.type,
      'boolean'
    );
    assert.equal(
      workspace200?.properties?.data?.required?.includes('reviews_degraded'),
      false,
      'reviews_degraded must remain optional in OpenAPI schema'
    );
  });
});

describe('businesses.ts .in() chunking & membership pagination (DOS/Rate#4884)', () => {
  it('fetchEnrichedItemMetaMap chunks items, master_products, and categories at <= 100 IDs and merges all chunks accurately', async () => {
    const items: Array<Record<string, unknown>> = [];
    const masterProducts: Array<Record<string, unknown>> = [];
    const categories: Array<Record<string, unknown>> = [];
    const itemIds: string[] = [];
    const masterIds: string[] = [];

    for (let i = 1; i <= 250; i += 1) {
      const itemId = makeUuid('81000001', i);
      const masterId = makeUuid('82000001', i);
      const catId = makeUuid('83000001', i);
      itemIds.push(itemId);
      masterIds.push(masterId);
      categories.push({ id: catId, slug: `cat-${i}` });
      items.push({
        id: itemId,
        slug: `item-${i}`,
        name: `Item ${i}`,
        entity_type: 'product',
        category_id: catId,
        thumbnail: null,
        average_rating: 4.5,
        user_rating_weighted: 4.5,
        authentic_review_count: i,
        total_reviews: i,
        min_price: i * 1000,
      });
      masterProducts.push({
        id: masterId,
        item_id: itemId,
        slug: `master-${i}`,
        name: `Master ${i}`,
        entity_type: 'product',
        category_id: catId,
        thumbnail: null,
        average_rating: 4.2,
        user_rating_weighted: 4.2,
        authentic_review_count: i,
        total_reviews: i,
        min_price: i * 2000,
      });
    }

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        items,
        master_products: masterProducts,
        categories,
      },
    });

    const result = await fetchEnrichedItemMetaMap(client, itemIds, masterIds);
    assert.equal(result.degraded, false);
    assert.equal(result.byItemId.size, 250);
    assert.equal(result.byMasterId.size, 250);
    assert.equal(result.byItemId.get(itemIds[0]!)?.category_slug, 'cat-1');
    assert.equal(result.byItemId.get(itemIds[249]!)?.category_slug, 'cat-250');
    assert.equal(result.byMasterId.get(masterIds[0]!)?.category_slug, 'cat-1');
    assert.equal(
      result.byMasterId.get(masterIds[249]!)?.category_slug,
      'cat-250'
    );

    const itemTraces = traces.filter((t) => t.table === 'items');
    const masterTraces = traces.filter((t) => t.table === 'master_products');
    const catTraces = traces.filter((t) => t.table === 'categories');
    assert.equal(itemTraces.length, 3);
    assert.equal(masterTraces.length, 3);
    assert.equal(catTraces.length, 3);

    for (const t of [...itemTraces, ...masterTraces, ...catTraces]) {
      const idFilter = t.inFilters.find((f) => f.col === 'id');
      assert.ok(idFilter, `expected .in('id', ...) on ${t.table}`);
      assert.ok(
        idFilter.vals.length <= 100,
        `${t.table} .in('id') size ${idFilter.vals.length} must be <= 100`
      );
    }

    // Fail-open degradation when a middle chunk fails: remaining chunks still enrich
    const partialFailMock = createPostgrestCappedClient({
      tables: {
        items,
        master_products: masterProducts,
        categories,
      },
      onTableCall(table, callNum) {
        if (table === 'items' && callNum === 2) {
          return { error: { code: '57014', message: 'chunk 2 timeout' } };
        }
      },
    });
    const partialRes = await fetchEnrichedItemMetaMap(
      partialFailMock.client,
      itemIds,
      []
    );
    assert.equal(partialRes.degraded, true);
    assert.equal(partialRes.byItemId.size, 150);
    assert.equal(partialRes.byItemId.has(itemIds[0]!), true);
    assert.equal(partialRes.byItemId.has(itemIds[100]!), false);
    assert.equal(partialRes.byItemId.has(itemIds[249]!), true);
  });

  it('getPublicBusinessOrganizationRatingResult chunks enrichment .in() calls at <= 100 for 200 org listings', async () => {
    const orgListings: Array<Record<string, unknown>> = [];
    const items: Array<Record<string, unknown>> = [];
    const categories: Array<Record<string, unknown>> = [];

    for (let i = 1; i <= 200; i += 1) {
      const itemId = makeUuid('84000001', i);
      const catId = makeUuid('85000001', i);
      categories.push({ id: catId, slug: `org-cat-${i}` });
      items.push({
        id: itemId,
        slug: `org-item-${i}`,
        name: `Org Item ${i}`,
        entity_type: 'organization',
        category_id: catId,
        thumbnail: null,
        average_rating: 4.6,
        user_rating_weighted: 4.6,
        authentic_review_count: 10,
        total_reviews: 10,
        min_price: null,
      });
      orgListings.push({
        id: makeUuid('86000001', i),
        business_id: BIZ_A_ID,
        item_id: itemId,
        master_product_id: null,
        merchant_id: null,
        listing_kind: 'organization',
        relationship_role: 'owner',
        title: `Org Listing ${i}`,
        category_slug: null,
        summary: null,
        website_url: 'https://org-chunked.vn',
        address: null,
        province: null,
        price_vnd: null,
        created_at: `2026-12-20T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        status: 'approved',
      });
    }

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_listings: orgListings,
        items,
        categories,
      },
    });
    setBusinessesTestOverrides({ readClient: client });

    const ratingRes = await getPublicBusinessOrganizationRatingResult({
      id: BIZ_A_ID,
      slug: 'org-chunked',
      name: 'Org Chunked',
      legal_name: 'Org Chunked JSC',
    });
    assert.equal(ratingRes.degraded, false);

    const enrichmentTraces = traces.filter(
      (t) =>
        t.table === 'items' ||
        t.table === 'master_products' ||
        t.table === 'categories'
    );
    assert.ok(enrichmentTraces.length >= 4);
    for (const t of enrichmentTraces) {
      for (const f of t.inFilters) {
        assert.ok(
          f.vals.length <= 100,
          `${t.table}.${f.col} .in() received ${f.vals.length} IDs (must be <= 100)`
        );
      }
    }
  });

  it('getOwnerBusinessWorkspace chunks businesses & business_listings at <= 100 IDs for 250 businesses, preserves global created_at DESC and keyset pagination', async () => {
    const members: Array<Record<string, unknown>> = [];
    const businesses: Array<Record<string, unknown>> = [];
    const listings: Array<Record<string, unknown>> = [];

    for (let i = 1; i <= 250; i += 1) {
      const bizId = makeUuid('91000001', i);
      members.push({
        business_id: bizId,
        user_id: USER_ID,
        role: i === 250 ? 'owner' : 'admin',
        status: 'active',
      });
      // Give higher-index businesses newer created_at so chunk 3 contains the newest business
      const createdAt = new Date(
        Date.UTC(2026, 0, 1, 0, 0, 0) + i * 60_000
      ).toISOString();
      businesses.push({
        ...makeVerifiedBusinessRow(bizId, `biz-${i}`, `Business ${i}`),
        created_at: createdAt,
      });
      listings.push({
        id: makeUuid('92000001', i),
        business_id: bizId,
        item_id: null,
        title: `Listing for Biz ${i}`,
        status: i % 2 === 0 ? 'approved' : 'draft',
      });
    }

    // Add 1,050 extra listings to business #1 (chunk 1) to exercise keyset pagination within a chunk
    for (let j = 1; j <= 1_050; j += 1) {
      listings.push({
        id: makeUuid('92000002', j),
        business_id: makeUuid('91000001', 1),
        item_id: null,
        title: `Biz 1 Extra Listing ${j}`,
        status: 'approved',
      });
    }

    // Shared item linked by higher UUID in chunk 1 (biz #1) and lower UUID in chunk 3 (biz #250)
    const sharedItemId = makeUuid('93000001', 1);
    const lowUuidListing = makeUuid('00000001', 1);
    const highUuidListing = makeUuid('ffffffff', 1);
    listings.push(
      {
        id: highUuidListing,
        business_id: makeUuid('91000001', 1),
        item_id: sharedItemId,
        title: 'Chunk 1 Higher UUID Listing',
        status: 'approved',
      },
      {
        id: lowUuidListing,
        business_id: makeUuid('91000001', 250),
        item_id: sharedItemId,
        title: 'Chunk 3 Lower UUID Listing',
        status: 'approved',
      }
    );

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: members,
        businesses,
        business_listings: listings,
        business_claims: [],
        items: [],
        reviews: [
          {
            id: REVIEW_ID,
            item_id: sharedItemId,
            author_name: 'Buyer',
            rating_star: 5,
            comment: 'Great store',
            seller_reply: null,
            seller_reply_at: null,
            created_at: '2026-12-25T09:00:00.000Z',
          },
        ],
      },
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.businesses.length, 250);
    // Global created_at DESC across chunks: biz #250 must be first, biz #1 must be last
    assert.equal(res.businesses[0]?.id, makeUuid('91000001', 250));
    assert.equal(res.businesses[249]?.id, makeUuid('91000001', 1));

    const bizById = new Map(res.businesses.map((b) => [b.id, b]));
    // Biz #1: 1 draft + 1,050 approved + 1 approved shared = 1,052 total, 1,051 approved
    assert.equal(
      bizById.get(makeUuid('91000001', 1))?.listing_counts.total,
      1_052
    );
    assert.equal(
      bizById.get(makeUuid('91000001', 1))?.listing_counts.approved,
      1_051
    );
    // Biz #250: 1 approved + 1 approved shared = 2 approved
    assert.equal(
      bizById.get(makeUuid('91000001', 250))?.listing_counts.approved,
      2
    );

    // Deterministic lowest-UUID listing wins across chunks for sharedItemId
    assert.equal(res.reviews.length, 1);
    assert.equal(res.reviews[0]?.business_id, makeUuid('91000001', 250));
    assert.equal(res.reviews[0]?.listing_id, lowUuidListing);

    const bizTraces = traces.filter((t) => t.table === 'businesses');
    const listingTraces = traces.filter((t) => t.table === 'business_listings');
    assert.equal(bizTraces.length, 3);
    // Chunk 1 needs 2 pages (1,050+ listings), chunk 2 needs 1 page, chunk 3 needs 1 page = 4 calls
    assert.equal(listingTraces.length, 4);

    for (const t of [...bizTraces, ...listingTraces]) {
      for (const f of t.inFilters) {
        assert.ok(
          f.vals.length <= 100,
          `${t.table}.${f.col} .in() received ${f.vals.length} IDs (must be <= 100)`
        );
      }
    }
  });

  it('getOwnerBusinessWorkspace paginates >1,000 business_members with keyset pagination and enforces fail-closed caps/errors', async () => {
    const members: Array<Record<string, unknown>> = [];
    const businesses: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 1_050; i += 1) {
      const bizId = makeUuid('94000001', i);
      members.push({
        business_id: bizId,
        user_id: USER_ID,
        role: 'owner',
        status: 'active',
      });
      businesses.push(makeVerifiedBusinessRow(bizId, `m-${i}`, `Member ${i}`));
    }

    const { client, traces } = createPostgrestCappedClient({
      tables: {
        business_members: members,
        businesses,
        business_listings: [],
        business_claims: [],
      },
    });

    const res = await getOwnerBusinessWorkspace(client, USER_ID);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.businesses.length, 1_050);
    }

    const memberTraces = traces.filter((t) => t.table === 'business_members');
    assert.equal(
      memberTraces.length,
      2,
      '1,050 members must paginate in 2 pages'
    );
    assert.deepEqual(memberTraces[0]?.orders, [
      { col: 'business_id', ascending: true },
    ]);
    assert.equal(memberTraces[1]?.gtFilters[0]?.col, 'business_id');
    assert.equal(
      memberTraces[1]?.gtFilters[0]?.val,
      makeUuid('94000001', 1_000)
    );

    const bizTraces = traces.filter((t) => t.table === 'businesses');
    const listingTraces = traces.filter((t) => t.table === 'business_listings');
    assert.equal(bizTraces.length, 11);
    assert.equal(listingTraces.length, 11);
    for (const t of [...bizTraces, ...listingTraces]) {
      for (const f of t.inFilters) {
        assert.ok(f.vals.length <= 100);
      }
    }

    // Fail-closed when business_members hits pagination cap
    const truncatedMembersMock = createPostgrestCappedClient({
      tables: { business_members: [] },
      infiniteFullMemberPages: true,
    });
    const truncatedRes = await getOwnerBusinessWorkspace(
      truncatedMembersMock.client,
      USER_ID
    );
    assert.equal(truncatedRes.ok, false);
    if (!truncatedRes.ok) {
      assert.equal(truncatedRes.status, 503);
      assert.equal(truncatedRes.code, 'WORKSPACE_MEMBERSHIPS_TRUNCATED');
    }

    // Fail-closed when business_members keyset cursor stalls
    const stalledMembersMock = createPostgrestCappedClient({
      tables: { business_members: [] },
      stalledMemberPages: true,
    });
    const stalledRes = await getOwnerBusinessWorkspace(
      stalledMembersMock.client,
      USER_ID
    );
    assert.equal(stalledRes.ok, false);
    if (!stalledRes.ok) {
      assert.equal(stalledRes.status, 500);
      assert.equal(stalledRes.code, 'WORKSPACE_QUERY_FAILED');
    }
    assert.equal(
      stalledMembersMock.traces.filter((t) => t.table === 'business_members')
        .length,
      2
    );

    // Fail-closed when a mid-chunk businesses query fails
    const bizChunkErrMock = createPostgrestCappedClient({
      tables: {
        business_members: members.slice(0, 220),
        businesses: businesses.slice(0, 220),
        business_listings: [],
      },
      onTableCall(table, callNum) {
        if (table === 'businesses' && callNum === 2) {
          return {
            error: { code: '57014', message: 'businesses chunk 2 timeout' },
          };
        }
      },
    });
    const bizErrRes = await getOwnerBusinessWorkspace(
      bizChunkErrMock.client,
      USER_ID
    );
    assert.equal(bizErrRes.ok, false);
    if (!bizErrRes.ok) {
      assert.equal(bizErrRes.status, 500);
      assert.equal(bizErrRes.code, 'BUSINESS_QUERY_FAILED');
    }
  });

  it('listAdminBusinessListings chunks businesses .in() at <= 100 IDs and fails closed on businesses query errors', async () => {
    const businesses: Array<Record<string, unknown>> = [];
    const listings: Array<Record<string, unknown>> = [];

    for (let i = 1; i <= 220; i += 1) {
      const bizId = makeUuid('95000001', i);
      businesses.push({
        id: bizId,
        name: `Admin Biz ${i}`,
        primary_domain: `admin-biz-${i}.vn`,
      });
      listings.push({
        id: makeUuid('96000001', i),
        business_id: bizId,
        item_id: null,
        master_product_id: null,
        merchant_id: null,
        claim_id: null,
        listing_kind: 'product',
        relationship_role: 'owner',
        title: `Admin Listing ${i}`,
        category_slug: 'smartphones',
        summary: null,
        website_url: null,
        address: null,
        province: null,
        price_vnd: 1_000_000,
        status: 'pending_review',
        moderation_note: null,
        reviewed_by: null,
        reviewed_at: null,
        created_by: USER_ID,
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-20T00:00:00.000Z',
      });
    }

    // 1. >200 distinct business_ids must chunk businesses .in('id') at <= 100 and merge all metadata
    const chunkedMock = createPostgrestCappedClient({
      tables: {
        businesses,
        business_listings: listings,
      },
      ignoreListingsLimit: true,
    });
    const okRes = await listAdminBusinessListings(chunkedMock.client, {
      limit: 100,
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.listings.length, 220);
      assert.equal(okRes.listings[0]?.business_name, 'Admin Biz 1');
      assert.equal(okRes.listings[0]?.business_domain, 'admin-biz-1.vn');
      assert.equal(okRes.listings[219]?.business_name, 'Admin Biz 220');
      assert.equal(okRes.listings[219]?.business_domain, 'admin-biz-220.vn');
    }

    const bizTraces = chunkedMock.traces.filter(
      (t) => t.table === 'businesses'
    );
    assert.equal(bizTraces.length, 3);
    assert.deepEqual(
      bizTraces.map((t) => t.inFilters[0]?.vals.length),
      [100, 100, 20]
    );

    // 2. Generic DB error on businesses chunk 2 fails closed with 500 instead of null metadata
    const dbErrMock = createPostgrestCappedClient({
      tables: {
        businesses,
        business_listings: listings,
      },
      ignoreListingsLimit: true,
      onTableCall(table, callNum) {
        if (table === 'businesses' && callNum === 2) {
          return {
            error: { code: '57014', message: 'businesses lookup timeout' },
          };
        }
      },
    });
    const errRes = await listAdminBusinessListings(dbErrMock.client, {
      limit: 100,
    });
    assert.equal(errRes.ok, false);
    if (!errRes.ok) {
      assert.equal(errRes.status, 500);
      assert.equal(errRes.code, 'ADMIN_LISTINGS_QUERY_FAILED');
    }

    // 3. Schema unavailable error on businesses lookup fails closed with 503 schema_unavailable
    const schemaErrMock = createPostgrestCappedClient({
      tables: {
        businesses,
        business_listings: listings.slice(0, 5),
      },
      onTableCall(table) {
        if (table === 'businesses') {
          return {
            error: {
              code: '42P01',
              message: 'relation rate.businesses does not exist',
            },
          };
        }
      },
    });
    const schemaRes = await listAdminBusinessListings(schemaErrMock.client, {
      limit: 5,
    });
    assert.equal(schemaRes.ok, false);
    if (!schemaRes.ok) {
      assert.equal(schemaRes.status, 503);
      assert.equal(schemaRes.code, 'schema_unavailable');
    }
  });
});
