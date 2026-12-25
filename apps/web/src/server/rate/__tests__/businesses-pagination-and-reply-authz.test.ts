import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  getOwnerBusinessWorkspace,
  getPublicBusinessDetailResult,
  listPublicBusinesses,
  replyToBusinessReview,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '../businesses';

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
  orders: Array<{ col: string; ascending: boolean }>;
  range: { from: number; to: number } | null;
  limit: number | null;
  orExpr: string | null;
  inFilters: Array<{ col: string; vals: readonly unknown[] }>;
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
}

/**
 * PostgREST-faithful mock client that enforces the default 1,000-row ceiling
 * per unpaginated/ranged query and records every query trace for assertions.
 */
function createPostgrestCappedClient(options: MockClientOptions): {
  readonly client: BusinessesClient;
  readonly traces: QueryTrace[];
} {
  const traces: QueryTrace[] = [];
  let listingsCallCount = 0;

  const client = {
    schema() {
      return {
        from(table: string) {
          const filters: Array<(row: Record<string, unknown>) => boolean> = [];
          const orders: Array<{ col: string; ascending: boolean }> = [];
          const inFilters: Array<{ col: string; vals: readonly unknown[] }> =
            [];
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
            });

            if (table === 'business_listings') {
              listingsCallCount += 1;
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
                const start = rangeBounds?.from ?? 0;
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
                  const av = String(a[ord.col] ?? '');
                  const bv = String(b[ord.col] ?? '');
                  const cmp = ord.ascending
                    ? av.localeCompare(bv)
                    : bv.localeCompare(av);
                  if (cmp !== 0) return cmp;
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
            } else if (limitCount !== null) {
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
              const clauses = expr.split(',').filter(Boolean);
              filters.push((row) =>
                clauses.some((clause) => {
                  const parts = clause.split('.');
                  const col = parts[0] ?? '';
                  const op = parts[1] ?? '';
                  const val = parts.slice(2).join('.');
                  if (op === 'eq') {
                    return String(row[col] ?? '') === val;
                  }
                  if (op === 'ilike') {
                    const needle = val.replace(/^%|%$/g, '').toLowerCase();
                    return String(row[col] ?? '')
                      .toLowerCase()
                      .includes(needle);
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
      `item_id.eq.${ITEM_TARGET_ID},master_product_id.eq.${CLUSTER_TARGET_ID},merchant_id.eq.${MERCHANT_TARGET_ID}`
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
      [
        { from: 0, to: 999 },
        { from: 1_000, to: 1_999 },
        { from: 2_000, to: 2_999 },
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
      [
        { from: 0, to: 999 },
        { from: 1_000, to: 1_999 },
      ]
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
