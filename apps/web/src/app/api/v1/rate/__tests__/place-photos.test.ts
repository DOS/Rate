import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  REVIEW_IMAGE_HOST_ALLOWLIST,
  isAllowedReviewImageHost,
} from '@/lib/rate-domain-core';
import { buildPlacePhotoPublicUrl } from '@/lib/place-photo-urls';
import {
  batchLookupPlaceSummaries,
  getPlacePhotosAdminClient,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import {
  GET as getPhotos,
  OPTIONS as optionsPhotos,
  POST as postPhoto,
} from '../places/[id]/photos/route';
import {
  DELETE as deletePhoto,
  OPTIONS as optionsPhotoItem,
  PATCH as patchPhoto,
} from '../places/[id]/photos/[photoId]/route';
import {
  OPTIONS as optionsReport,
  POST as postReport,
} from '../places/[id]/photos/[photoId]/report/route';
import {
  GET as getAdminPhotos,
  OPTIONS as optionsAdminPhotos,
  PATCH as patchAdminPhoto,
} from '../admin/place-photos/route';

const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const PLACE_ITEM_ID = '99999999-9999-4999-8999-999999999999';
const OTHER_PLACE_ITEM_ID = '88888888-8888-4888-8888-888888888888';
const REVIEW_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PLACE_REVIEW_ID = '33333333-3333-4333-8333-333333333333';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ADMIN_SECRET = 'test-place-photo-moderation-secret-3576';

interface PhotoRow {
  id: string;
  place_id: string;
  uploader_id: string;
  uploader_display_name: string;
  source: 'review' | 'owner';
  review_id: string | null;
  storage_path: string;
  thumb_storage_path: string;
  width: number;
  height: number;
  size_bytes: number;
  mime_type: string;
  status: 'pending' | 'approved' | 'rejected';
  moderation_reason: string | null;
  moderated_by: string | null;
  moderated_at: string | null;
  is_primary: boolean;
  rights_granted_at: string;
  report_count: number;
  created_at: string;
  updated_at: string;
}

interface ReportRow {
  photo_id: string;
  reporter_id: string;
  reason: string;
  note: string | null;
}

interface FakeState {
  places: Set<string>;
  masterProducts: Array<{
    id: string;
    item_id: string | null;
    name?: string | null;
    slug?: string | null;
  }>;
  verifiedClaims: Array<{
    item_id: string;
    claimant_user_id: string;
    status: string;
  }>;
  reviews: Array<{
    id: string;
    item_id: string | null;
    product_id: string | null;
  }>;
  reviewAuthors: Array<{ review_id: string; author_user_id: string }>;
  products: Array<{
    id: string;
    cluster_id: string | null;
    item_id: string | null;
  }>;
  photos: PhotoRow[];
  reports: ReportRow[];
  storageObjects: Map<string, Buffer>;
  schemaMissing: boolean;
  masterProductsLookupError?:
    { code?: string; message: string } | 'throw' | null;
  masterProductsInLookups?: Array<readonly unknown[]>;
  productsLookupError?: { code?: string; message: string } | 'throw' | null;
  productsSelectedCols?: string[];
  reviewsLookupError?: { code?: string; message: string } | 'throw' | null;
  reviewAuthorsLookupError?:
    { code?: string; message: string } | 'throw' | null;
}

const REAL_RATE_PRODUCTS_COLUMNS: ReadonlySet<string> = new Set([
  'id',
  'merchant_id',
  'platform',
  'platform_item_id',
  'title',
  'description',
  'category_id',
  'brand',
  'price_current',
  'price_original',
  'price_min',
  'price_max',
  'currency',
  'historical_sold',
  'historical_sold_display',
  'stock',
  'rating_star',
  'rating_count',
  'images',
  'models',
  'attributes',
  'url',
  'cluster_id',
  'item_id',
  'variant_source',
  'availability',
  'availability_checked_at',
  'origin',
  'last_crawled_at',
  'last_crawl_job_id',
  'metadata',
  'created_at',
  'updated_at',
]);

function createFakeAdminClient(state: FakeState): PlacePhotosAdminClient {
  const missingErr = {
    code: '42P01',
    message: 'relation "rate.place_photos" does not exist',
  };

  function makeTableQuery(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let limitCount: number | null = null;
    let isHead = false;
    let wantCount = false;
    let selectedCols: string | null = null;
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Record<string, unknown> | null = null;

    const getCollection = (): Record<string, unknown>[] => {
      if (table === 'place_details') {
        return Array.from(state.places).map((id) => ({ master_id: id }));
      }
      if (table === 'master_products') {
        return state.masterProducts as unknown as Record<string, unknown>[];
      }
      if (table === 'business_claims') {
        return state.verifiedClaims.map((c, idx) => ({
          id: `claim-${idx}`,
          ...c,
        }));
      }
      if (table === 'reviews') {
        return state.reviews as unknown as Record<string, unknown>[];
      }
      if (table === 'review_authors') {
        return state.reviewAuthors as unknown as Record<string, unknown>[];
      }
      if (table === 'products') {
        return state.products as unknown as Record<string, unknown>[];
      }
      if (table === 'place_photos') {
        return state.photos as unknown as Record<string, unknown>[];
      }
      if (table === 'place_photo_reports') {
        return state.reports as unknown as Record<string, unknown>[];
      }
      return [];
    };

    const run = async (expectSingle?: 'single' | 'maybeSingle') => {
      if (
        table === 'master_products' &&
        mode === 'select' &&
        state.masterProductsLookupError
      ) {
        if (state.masterProductsLookupError === 'throw') {
          throw new Error('simulated master_products network failure');
        }
        return {
          data: null,
          error: state.masterProductsLookupError,
          count: null,
        };
      }
      if (table === 'products' && mode === 'select') {
        if (selectedCols !== null) {
          const requestedCols = selectedCols
            .split(',')
            .map((col) => col.trim())
            .filter(Boolean);
          for (const col of requestedCols) {
            if (col !== '*' && !REAL_RATE_PRODUCTS_COLUMNS.has(col)) {
              return {
                data: null,
                error: {
                  code: '42703',
                  message: `column products.${col} does not exist`,
                },
                count: null,
              };
            }
          }
        }
        if (state.productsLookupError) {
          if (state.productsLookupError === 'throw') {
            throw new Error('simulated products network failure');
          }
          return {
            data: null,
            error: state.productsLookupError,
            count: null,
          };
        }
      }
      if (
        table === 'reviews' &&
        mode === 'select' &&
        state.reviewsLookupError
      ) {
        if (state.reviewsLookupError === 'throw') {
          throw new Error('simulated reviews network failure');
        }
        return {
          data: null,
          error: state.reviewsLookupError,
          count: null,
        };
      }
      if (
        table === 'review_authors' &&
        mode === 'select' &&
        state.reviewAuthorsLookupError
      ) {
        if (state.reviewAuthorsLookupError === 'throw') {
          throw new Error('simulated review_authors network failure');
        }
        return {
          data: null,
          error: state.reviewAuthorsLookupError,
          count: null,
        };
      }
      if (
        state.schemaMissing &&
        (table === 'place_photos' || table === 'place_photo_reports')
      ) {
        return { data: null, error: missingErr, count: null };
      }

      if (mode === 'insert') {
        if (table === 'place_photos' && payload) {
          const now = new Date().toISOString();
          const row: PhotoRow = {
            id: String(payload.id),
            place_id: String(payload.place_id),
            uploader_id: String(payload.uploader_id),
            uploader_display_name: String(payload.uploader_display_name),
            source: payload.source as 'review' | 'owner',
            review_id: (payload.review_id as string | null) ?? null,
            storage_path: String(payload.storage_path),
            thumb_storage_path: String(payload.thumb_storage_path),
            width: Number(payload.width),
            height: Number(payload.height),
            size_bytes: Number(payload.size_bytes),
            mime_type: String(payload.mime_type),
            status: payload.status as 'pending' | 'approved' | 'rejected',
            moderation_reason: null,
            moderated_by: null,
            moderated_at: null,
            is_primary: Boolean(payload.is_primary),
            rights_granted_at: String(payload.rights_granted_at),
            report_count: Number(payload.report_count ?? 0),
            created_at: now,
            updated_at: now,
          };
          state.photos.push(row);
          return {
            data: expectSingle ? row : [row],
            error: null,
            count: 1,
          };
        }
        if (table === 'place_photo_reports' && payload) {
          const dup = state.reports.some(
            (r) =>
              r.photo_id === payload?.photo_id &&
              r.reporter_id === payload?.reporter_id
          );
          if (dup) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value' },
              count: null,
            };
          }
          const report: ReportRow = {
            photo_id: String(payload.photo_id),
            reporter_id: String(payload.reporter_id),
            reason: String(payload.reason),
            note: (payload.note as string | null) ?? null,
          };
          state.reports.push(report);
          return { data: [report], error: null, count: 1 };
        }
      }

      if (mode === 'update' && table === 'place_photos' && payload) {
        const matched = state.photos.filter((row) =>
          filters.every((fn) => fn(row as unknown as Record<string, unknown>))
        );
        for (const row of matched) {
          Object.assign(row, payload);
        }
        return {
          data: expectSingle ? (matched[0] ?? null) : matched,
          error: null,
          count: matched.length,
        };
      }

      if (mode === 'delete' && table === 'place_photos') {
        const kept: PhotoRow[] = [];
        const removed: PhotoRow[] = [];
        for (const row of state.photos) {
          if (
            filters.every((fn) => fn(row as unknown as Record<string, unknown>))
          ) {
            removed.push(row);
          } else {
            kept.push(row);
          }
        }
        state.photos = kept;
        return { data: removed, error: null, count: removed.length };
      }

      let rows = getCollection().filter((row) =>
        filters.every((fn) => fn(row))
      );
      if (orders.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const ord of orders) {
            const av = a[ord.col];
            const bv = b[ord.col];
            if (av === bv) continue;
            if (typeof av === 'boolean' && typeof bv === 'boolean') {
              return ord.ascending
                ? Number(av) - Number(bv)
                : Number(bv) - Number(av);
            }
            const as = String(av ?? '');
            const bs = String(bv ?? '');
            const cmp = as.localeCompare(bs);
            if (cmp !== 0) return ord.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      const total = rows.length;
      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }

      if (table === 'products' && selectedCols !== null) {
        const requestedCols = selectedCols
          .split(',')
          .map((col) => col.trim())
          .filter(Boolean);
        if (!requestedCols.includes('*')) {
          rows = rows.map((row) => {
            const projected: Record<string, unknown> = {};
            for (const col of requestedCols) {
              if (Object.prototype.hasOwnProperty.call(row, col)) {
                projected[col] = row[col];
              }
            }
            return projected;
          });
        }
      }

      if (expectSingle === 'maybeSingle') {
        return {
          data: rows[0] ?? null,
          error: null,
          count: wantCount ? total : null,
        };
      }
      if (expectSingle === 'single') {
        return {
          data: rows[0] ?? null,
          error: rows[0] ? null : { code: 'PGRST116', message: 'not found' },
          count: wantCount ? total : null,
        };
      }
      return {
        data: isHead ? null : rows,
        error: null,
        count: wantCount ? total : null,
      };
    };

    const builder: Record<string, unknown> = {
      select(cols: string, opts?: { count?: string; head?: boolean }) {
        selectedCols = cols;
        if (table === 'products') {
          state.productsSelectedCols?.push(cols);
        }
        if (opts?.count === 'exact') wantCount = true;
        if (opts?.head) isHead = true;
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
      gt(col: string, val: number) {
        filters.push((row) => Number(row[col] ?? 0) > val);
        return builder;
      },
      in(col: string, vals: readonly unknown[]) {
        if (table === 'master_products' && col === 'id') {
          state.masterProductsInLookups?.push([...vals]);
        }
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      or(expr: string) {
        if (
          expr.includes('status.eq.pending') &&
          expr.includes('report_count.gt.0')
        ) {
          filters.push(
            (row) =>
              row.status === 'pending' || Number(row.report_count ?? 0) > 0
          );
        }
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
    storage: {
      from() {
        return {
          async upload(path: string, data: Buffer) {
            state.storageObjects.set(path, data);
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            for (const p of paths) {
              state.storageObjects.delete(p);
            }
            return { data: paths.map((name) => ({ name })), error: null };
          },
        };
      },
    },
  } as unknown as PlacePhotosAdminClient;
}

function makeFakeAuth(
  userMap: Record<string, { id: string; name: string; email: string }>
) {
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
      user: {
        id: user.id,
        email: user.email,
        user_metadata: { display_name: user.name },
      } as never,
      rateClient: {} as never,
    };
  };
}

async function createSampleJpegBuffer(): Promise<Buffer> {
  return sharp({
    create: {
      width: 240,
      height: 180,
      channels: 3,
      background: { r: 20, g: 140, b: 90 },
    },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
}

function assertPrivateNoStore(res: Response, label: string) {
  const cc = res.headers.get('cache-control') ?? '';
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${cc}"`
  );
}

describe('place-photos API & allowlist (DOS/Rate#3576)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  let state: FakeState;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL =
      'https://gulptwduchsjcsbndmua.supabase.co';
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetPlacePhotoRateLimitersForTests();
    state = {
      places: new Set([PLACE_ID]),
      masterProducts: [{ id: PLACE_ID, item_id: PLACE_ITEM_ID }],
      verifiedClaims: [
        {
          item_id: PLACE_ITEM_ID,
          claimant_user_id: OWNER_USER,
          status: 'verified',
        },
      ],
      reviews: [
        { id: REVIEW_ID, item_id: PLACE_ITEM_ID, product_id: null },
        {
          id: OTHER_PLACE_REVIEW_ID,
          item_id: OTHER_PLACE_ITEM_ID,
          product_id: null,
        },
      ],
      reviewAuthors: [
        { review_id: REVIEW_ID, author_user_id: USER_A },
        { review_id: OTHER_PLACE_REVIEW_ID, author_user_id: USER_A },
      ],
      products: [],
      photos: [],
      reports: [],
      storageObjects: new Map(),
      schemaMissing: false,
    };
    setPlacePhotosTestOverrides({
      adminClient: createFakeAdminClient(state),
      authenticate: makeFakeAuth({
        'token-user-a': {
          id: USER_A,
          name: 'Alice Reviewer',
          email: 'alice@example.com',
        },
        'token-user-b': {
          id: USER_B,
          name: 'Bob Reviewer',
          email: 'bob@example.com',
        },
        'token-owner': {
          id: OWNER_USER,
          name: 'Cafe Owner',
          email: 'owner@example.com',
        },
      }),
    });
  });

  afterEach(() => {
    resetPlacePhotosTestOverrides();
    if (prevSupabaseUrl === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    if (prevModSecret === undefined)
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    else process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
  });

  it('allowlists Rate prod and beta Supabase storage hosts and builds canonical public URLs', () => {
    assert.ok(
      REVIEW_IMAGE_HOST_ALLOWLIST.includes('gulptwduchsjcsbndmua.supabase.co')
    );
    assert.ok(
      REVIEW_IMAGE_HOST_ALLOWLIST.includes('oyajkbadsykigtfrpdpg.supabase.co')
    );
    assert.equal(
      isAllowedReviewImageHost('gulptwduchsjcsbndmua.supabase.co'),
      true
    );
    assert.equal(
      isAllowedReviewImageHost('oyajkbadsykigtfrpdpg.supabase.co'),
      true
    );
    assert.equal(isAllowedReviewImageHost('evil.example.com'), false);

    const url = buildPlacePhotoPublicUrl(`${PLACE_ID}/abc.webp`);
    assert.equal(
      url,
      `https://gulptwduchsjcsbndmua.supabase.co/storage/v1/object/public/place-photos/${PLACE_ID}/abc.webp`
    );
    assert.equal(buildPlacePhotoPublicUrl('../escape.webp'), null);
    assert.equal(
      buildPlacePhotoPublicUrl(
        `${PLACE_ID}/abc.webp`,
        'https://evil.example.com'
      ),
      null
    );
  });

  it('requires auth for uploads, rejects non-owners for owner source with 403, and enforces moderation visibility', async () => {
    const jpeg = await createSampleJpegBuffer();

    // 1. Unauthenticated upload -> 401
    const unauthForm = new FormData();
    unauthForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    unauthForm.set('rights_granted', 'true');
    const unauthRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          body: unauthForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(unauthRes.status, 401);
    assertPrivateNoStore(unauthRes, 'POST unauth');

    // 2. Non-owner trying source=owner -> 403
    const nonOwnerForm = new FormData();
    nonOwnerForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    nonOwnerForm.set('rights_granted', 'true');
    nonOwnerForm.set('source', 'owner');
    const nonOwnerRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-user-a' },
          body: nonOwnerForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(nonOwnerRes.status, 403);
    assertPrivateNoStore(nonOwnerRes, 'POST non-owner 403');

    // 3. Reviewer upload -> 201 pending
    const reviewForm = new FormData();
    reviewForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    reviewForm.set('rights_granted', 'true');
    reviewForm.set('source', 'review');
    reviewForm.set('review_id', REVIEW_ID);
    const reviewRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-user-a' },
          body: reviewForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(reviewRes.status, 201);
    assertPrivateNoStore(reviewRes, 'POST review 201');
    const reviewJson = (await reviewRes.json()) as {
      ok: boolean;
      data: {
        photo: { id: string; status: string; url: string; thumb_url: string };
      };
    };
    assert.equal(reviewJson.data.photo.status, 'pending');
    assert.equal(state.storageObjects.size, 2);

    // 4. Verified owner upload -> 201 approved immediately
    const ownerForm = new FormData();
    ownerForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'owner.jpg', { type: 'image/jpeg' })
    );
    ownerForm.set('rights_granted', 'true');
    ownerForm.set('source', 'owner');
    const ownerRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-owner' },
          body: ownerForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(ownerRes.status, 201);
    const ownerJson = (await ownerRes.json()) as {
      data: { photo: { id: string; status: string } };
    };
    assert.equal(ownerJson.data.photo.status, 'approved');

    // 5. Public GET only exposes approved photos (never pending/rejected)
    const publicGetRes = await getPhotos(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/photos`),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(publicGetRes.status, 200);
    assertPrivateNoStore(publicGetRes, 'GET public');
    const publicJson = (await publicGetRes.json()) as {
      data: {
        photos: Array<{ id: string; status: string }>;
        own_photo_count: number;
        my_photos: Array<{ id: string }>;
      };
    };
    assert.equal(publicJson.data.own_photo_count, 1);
    assert.equal(publicJson.data.photos.length, 1);
    assert.equal(publicJson.data.photos[0]?.id, ownerJson.data.photo.id);
    assert.equal(publicJson.data.my_photos.length, 0);

    // 6. User B does NOT see User A's pending photo
    const userBGetRes = await getPhotos(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-user-b' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const userBJson = (await userBGetRes.json()) as {
      data: { my_photos: Array<{ id: string }> };
    };
    assert.equal(userBJson.data.my_photos.length, 0);

    // 7. User A DOES see their own pending photo in my_photos
    const userAGetRes = await getPhotos(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-user-a' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const userAJson = (await userAGetRes.json()) as {
      data: { my_photos: Array<{ id: string; status: string }> };
    };
    assert.equal(userAJson.data.my_photos.length, 1);
    assert.equal(userAJson.data.my_photos[0]?.id, reviewJson.data.photo.id);
    assert.equal(userAJson.data.my_photos[0]?.status, 'pending');
  });

  it('allows verified owner to set primary, rejects non-owner PATCH with 403, and deletes both row and storage objects', async () => {
    const jpeg = await createSampleJpegBuffer();

    const uploadAs = async (token: string, source: 'owner' | 'review') => {
      const fd = new FormData();
      fd.set(
        'file',
        new File([new Uint8Array(jpeg)], 'p.jpg', { type: 'image/jpeg' })
      );
      fd.set('rights_granted', 'true');
      fd.set('source', source);
      const res = await postPhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: fd,
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      const json = (await res.json()) as { data: { photo: { id: string } } };
      return json.data.photo.id;
    };

    const photo1 = await uploadAs('token-owner', 'owner');
    const photo2 = await uploadAs('token-owner', 'owner');

    // Non-owner PATCH -> 403
    const nonOwnerPatch = await patchPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photo1}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_primary: true }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId: photo1 }) }
    );
    assert.equal(nonOwnerPatch.status, 403);
    assertPrivateNoStore(nonOwnerPatch, 'PATCH non-owner 403');

    // Owner sets photo1 primary, then photo2 primary (clears photo1)
    const ownerPatch1 = await patchPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photo1}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: 'Bearer token-owner',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_primary: true }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId: photo1 }) }
    );
    assert.equal(ownerPatch1.status, 200);
    assert.equal(state.photos.find((p) => p.id === photo1)?.is_primary, true);

    const ownerPatch2 = await patchPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photo2}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: 'Bearer token-owner',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_primary: true }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId: photo2 }) }
    );
    assert.equal(ownerPatch2.status, 200);
    assert.equal(state.photos.find((p) => p.id === photo1)?.is_primary, false);
    assert.equal(state.photos.find((p) => p.id === photo2)?.is_primary, true);

    // Non-uploader DELETE -> 403
    const forbiddenDelete = await deletePhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photo1}`,
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token-user-a' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId: photo1 }) }
    );
    assert.equal(forbiddenDelete.status, 403);

    // Uploader DELETE removes both DB row and 2 storage objects
    const objectsBefore = state.storageObjects.size;
    const okDelete = await deletePhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photo1}`,
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token-owner' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId: photo1 }) }
    );
    assert.equal(okDelete.status, 200);
    assertPrivateNoStore(okDelete, 'DELETE 200');
    assert.equal(
      state.photos.some((p) => p.id === photo1),
      false
    );
    assert.equal(state.storageObjects.size, objectsBefore - 2);
  });

  it('validates reports, increments report_count, and enforces admin moderation queue actions', async () => {
    const jpeg = await createSampleJpegBuffer();
    const fd = new FormData();
    fd.set(
      'file',
      new File([new Uint8Array(jpeg)], 'r.jpg', { type: 'image/jpeg' })
    );
    fd.set('rights_granted', 'true');
    fd.set('source', 'owner');
    const upRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-owner' },
          body: fd,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const {
      data: {
        photo: { id: photoId },
      },
    } = (await upRes.json()) as { data: { photo: { id: string } } };

    // Invalid report reason -> 400
    const badReasonRes = await postReport(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photoId}/report`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reason: 'not_a_real_reason' }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId }) }
    );
    assert.equal(badReasonRes.status, 400);
    assertPrivateNoStore(badReasonRes, 'POST report 400');

    // Note > 280 chars -> 400
    const longNoteRes = await postReport(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photoId}/report`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            reason: 'wrong_place',
            note: 'x'.repeat(281),
          }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId }) }
    );
    assert.equal(longNoteRes.status, 400);

    // Valid report -> 201 and report_count incremented
    const okReportRes = await postReport(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photoId}/report`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            reason: 'wrong_place',
            note: 'This is a different branch.',
          }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId }) }
    );
    assert.equal(okReportRes.status, 201);
    assertPrivateNoStore(okReportRes, 'POST report 201');
    assert.equal(state.photos.find((p) => p.id === photoId)?.report_count, 1);

    // Duplicate report by same user -> 409
    const dupReportRes = await postReport(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${photoId}/report`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reason: 'spam' }),
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID, photoId }) }
    );
    assert.equal(dupReportRes.status, 409);

    // Admin queue unauthorized -> 401
    const unauthAdmin = await getAdminPhotos(
      new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
        headers: { 'X-Rate-Moderation-Secret': 'wrong-secret' },
      })
    );
    assert.equal(unauthAdmin.status, 401);
    assertPrivateNoStore(unauthAdmin, 'GET admin 401');

    // Admin queue lists reported photo
    const okAdminGet = await getAdminPhotos(
      new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
        headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
      })
    );
    assert.equal(okAdminGet.status, 200);
    assertPrivateNoStore(okAdminGet, 'GET admin 200');
    const adminList = (await okAdminGet.json()) as {
      data: { photos: Array<{ id: string; report_count: number }> };
    };
    assert.equal(adminList.data.photos.length, 1);
    assert.equal(adminList.data.photos[0]?.id, photoId);

    // Admin rejects photo with reason -> hidden from public GET
    const rejectRes = await patchAdminPhoto(
      new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          photo_id: photoId,
          action: 'reject',
          moderation_reason: 'Wrong location photo',
        }),
      })
    );
    assert.equal(rejectRes.status, 200);
    assert.equal(
      state.photos.find((p) => p.id === photoId)?.status,
      'rejected'
    );

    const publicAfterReject = await getPhotos(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/photos`),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    const pubJson = (await publicAfterReject.json()) as {
      data: { photos: unknown[]; own_photo_count: number };
    };
    assert.equal(pubJson.data.own_photo_count, 0);

    // Admin filter=rejected lists the rejected photo; filter=approved excludes it
    const rejectedFilterRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=rejected',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(rejectedFilterRes.status, 200);
    const rejectedFilterJson = (await rejectedFilterRes.json()) as {
      data: { photos: Array<{ id: string; status: string }> };
    };
    assert.equal(rejectedFilterJson.data.photos.length, 1);
    assert.equal(rejectedFilterJson.data.photos[0]?.status, 'rejected');

    const approvedFilterRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=approved',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(approvedFilterRes.status, 200);
    const approvedFilterJson = (await approvedFilterRes.json()) as {
      data: { photos: Array<{ id: string }> };
    };
    assert.equal(approvedFilterJson.data.photos.length, 0);

    // Admin delete removes row and storage objects
    const adminDelete = await patchAdminPhoto(
      new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
        method: 'PATCH',
        headers: {
          'X-Rate-Moderation-Secret': ADMIN_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          photo_id: photoId,
          action: 'delete',
        }),
      })
    );
    assert.equal(adminDelete.status, 200);
    assert.equal(state.photos.length, 0);
    assert.equal(state.storageObjects.size, 0);
  });

  it('fails open on GET and returns 503 schema_unavailable on writes when schema is not yet deployed', async () => {
    state.schemaMissing = true;

    const getRes = await getPhotos(
      new NextRequest(`http://localhost/api/v1/rate/places/${PLACE_ID}/photos`),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      data: { photos: unknown[]; own_photo_count: number };
    };
    assert.equal(getJson.data.own_photo_count, 0);
    assert.deepEqual(getJson.data.photos, []);

    const jpeg = await createSampleJpegBuffer();
    const fd = new FormData();
    fd.set(
      'file',
      new File([new Uint8Array(jpeg)], 'p.jpg', { type: 'image/jpeg' })
    );
    fd.set('rights_granted', 'true');
    const postRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-user-a' },
          body: fd,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(postRes.status, 503);
    const postJson = (await postRes.json()) as { code: string };
    assert.equal(postJson.code, 'schema_unavailable');

    // OPTIONS cache headers on all 4 routes
    for (const [label, res] of [
      [
        'photos OPTIONS',
        await optionsPhotos(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
            {
              method: 'OPTIONS',
            }
          )
        ),
      ],
      [
        'photo item OPTIONS',
        await optionsPhotoItem(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${REVIEW_ID}`,
            { method: 'OPTIONS' }
          )
        ),
      ],
      [
        'report OPTIONS',
        await optionsReport(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${REVIEW_ID}/report`,
            { method: 'OPTIONS' }
          )
        ),
      ],
      [
        'admin OPTIONS',
        await optionsAdminPhotos(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            method: 'OPTIONS',
          })
        ),
      ],
    ] as const) {
      assert.equal(res.status, 204);
      assertPrivateNoStore(res, label);
    }
  });

  it('rejects attaching photos to another user review, wrong-place review, or oversized Content-Length', async () => {
    const jpeg = await createSampleJpegBuffer();

    // 1. User B trying to attach a photo to User A's review -> 403
    const otherUserReviewForm = new FormData();
    otherUserReviewForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    otherUserReviewForm.set('rights_granted', 'true');
    otherUserReviewForm.set('source', 'review');
    otherUserReviewForm.set('review_id', REVIEW_ID);
    const forbiddenReviewRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-user-b' },
          body: otherUserReviewForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(forbiddenReviewRes.status, 403);
    const forbiddenJson = (await forbiddenReviewRes.json()) as { code: string };
    assert.equal(forbiddenJson.code, 'REVIEW_AUTHOR_FORBIDDEN');

    // 2. User A trying to attach a photo to their review from a different place -> 404
    const wrongPlaceForm = new FormData();
    wrongPlaceForm.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    wrongPlaceForm.set('rights_granted', 'true');
    wrongPlaceForm.set('source', 'review');
    wrongPlaceForm.set('review_id', OTHER_PLACE_REVIEW_ID);
    const wrongPlaceRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-user-a' },
          body: wrongPlaceForm,
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(wrongPlaceRes.status, 404);
    const wrongPlaceJson = (await wrongPlaceRes.json()) as { code: string };
    assert.equal(wrongPlaceJson.code, 'REVIEW_PLACE_MISMATCH');

    // 3. Oversized Content-Length header -> 413 before parsing formData
    const oversizedHeaderRes = await postPhoto(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token-user-a',
            'Content-Length': String(5_242_880 + 65_537),
          },
          body: 'invalid-not-even-parsed',
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(oversizedHeaderRes.status, 413);
    assertPrivateNoStore(oversizedHeaderRes, 'POST oversized Content-Length');
    const oversizedJson = (await oversizedHeaderRes.json()) as { code: string };
    assert.equal(oversizedJson.code, 'FILE_TOO_LARGE');
  });

  it('serves GET /photos via readClient without uploader_id even when adminClient is null or returns Legacy API keys are disabled', async () => {
    state.photos.push({
      id: '44444444-4444-4444-8444-444444444444',
      place_id: PLACE_ID,
      uploader_id: USER_A,
      uploader_display_name: 'Alice',
      source: 'review',
      review_id: null,
      storage_path: `${PLACE_ID}/approved-1.webp`,
      thumb_storage_path: `${PLACE_ID}/approved-1_thumb.webp`,
      width: 1200,
      height: 800,
      size_bytes: 12345,
      mime_type: 'image/webp',
      status: 'approved',
      moderation_reason: null,
      moderated_by: null,
      moderated_at: null,
      is_primary: true,
      rights_granted_at: '2026-12-01T00:00:00.000Z',
      report_count: 0,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const recordedReadSelects: string[] = [];
    const baseReadClient = createFakeAdminClient(state);
    const trackingReadClient = {
      schema(schemaName: string) {
        const inner = baseReadClient.schema(schemaName);
        return {
          from(table: string) {
            const q = inner.from(table);
            const origSelect = q.select.bind(q);
            q.select = ((cols: string, opts?: unknown) => {
              if (table === 'place_photos') {
                recordedReadSelects.push(cols);
              }
              return origSelect(cols, opts as never);
            }) as typeof q.select;
            return q;
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    // 1. adminClient is null -> GET /photos still returns 200 with approved photos and empty my_photos
    setPlacePhotosTestOverrides({
      readClient: trackingReadClient,
      adminClient: null,
      authenticate: makeFakeAuth({
        'token-user-a': {
          id: USER_A,
          name: 'Alice',
          email: 'alice@example.com',
        },
      }),
    });

    const resNullAdmin = await getPhotos(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-user-a' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resNullAdmin.status, 200);
    const jsonNullAdmin = (await resNullAdmin.json()) as {
      ok: boolean;
      data: {
        photos: Array<{ id: string }>;
        own_photo_count: number;
        my_photos: unknown[];
      };
    };
    assert.equal(jsonNullAdmin.ok, true);
    assert.equal(jsonNullAdmin.data.photos.length, 1);
    assert.equal(
      jsonNullAdmin.data.photos[0]?.id,
      '44444444-4444-4444-8444-444444444444'
    );
    assert.deepEqual(jsonNullAdmin.data.my_photos, []);

    assert.equal(recordedReadSelects.length, 1);
    const selectedCols = recordedReadSelects[0]!
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    assert.equal(
      selectedCols.includes('uploader_id'),
      false,
      'GET /photos public read must not select uploader_id'
    );
    assert.deepEqual(selectedCols, [
      'id',
      'place_id',
      'uploader_display_name',
      'source',
      'review_id',
      'storage_path',
      'thumb_storage_path',
      'width',
      'height',
      'status',
      'is_primary',
      'created_at',
    ]);

    // 2. adminClient returns "Legacy API keys are disabled" -> GET /photos still returns 200 and degrades my_photos to []
    const legacyErrorAdminClient = {
      schema() {
        return {
          from() {
            const builder: Record<string, unknown> = {
              select: () => builder,
              eq: () => builder,
              in: () => builder,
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
    } as unknown as PlacePhotosAdminClient;

    setPlacePhotosTestOverrides({
      readClient: trackingReadClient,
      adminClient: legacyErrorAdminClient,
      authenticate: makeFakeAuth({
        'token-user-a': {
          id: USER_A,
          name: 'Alice',
          email: 'alice@example.com',
        },
      }),
    });

    const resLegacyErr = await getPhotos(
      new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-user-a' },
        }
      ),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(resLegacyErr.status, 200);
    const jsonLegacyErr = (await resLegacyErr.json()) as {
      ok: boolean;
      data: {
        photos: Array<{ id: string }>;
        my_photos: unknown[];
      };
    };
    assert.equal(jsonLegacyErr.ok, true);
    assert.equal(jsonLegacyErr.data.photos.length, 1);
    assert.deepEqual(jsonLegacyErr.data.my_photos, []);
  });

  it('reads SUPABASE_SECRET_KEY in getPlacePhotosAdminClient() and returns null when unset', () => {
    const secretEnvKey = 'SUPABASE_SECRET_KEY';
    const prevNextUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevUrl = process.env.SUPABASE_URL;
    const prevSecret = process.env[secretEnvKey];

    try {
      resetPlacePhotosTestOverrides();
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.SUPABASE_URL = 'https://example.supabase.co';
      delete process.env[secretEnvKey];

      assert.equal(getPlacePhotosAdminClient(), null);

      process.env[secretEnvKey] = 'sb_secret_test_key_3646';
      const client = getPlacePhotosAdminClient();
      assert.ok(
        client !== null && typeof client.schema === 'function',
        'expected getPlacePhotosAdminClient() to return a Supabase client when SUPABASE_SECRET_KEY is set'
      );
    } finally {
      resetPlacePhotosTestOverrides();
      if (prevNextUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevNextUrl;
      }
      if (prevUrl === undefined) {
        delete process.env.SUPABASE_URL;
      } else {
        process.env.SUPABASE_URL = prevUrl;
      }
      if (prevSecret === undefined) {
        delete process.env[secretEnvKey];
      } else {
        process.env[secretEnvKey] = prevSecret;
      }
    }
  });

  it('contains zero occurrences of legacy service-role key env var in place-photos.ts and markdown-view.ts', () => {
    const legacyKeyEnv = ['SUPABASE', 'SERVICE', 'ROLE', 'KEY'].join('_');
    const placePhotosSrc = readFileSync(
      resolve(__dirname, '../../../../../server/rate/place-photos.ts'),
      'utf8'
    );
    const markdownViewSrc = readFileSync(
      resolve(__dirname, '../../../../../lib/markdown-view.ts'),
      'utf8'
    );
    assert.equal(
      placePhotosSrc.includes(legacyKeyEnv),
      false,
      `place-photos.ts must not reference ${legacyKeyEnv}`
    );
    assert.equal(
      markdownViewSrc.includes(legacyKeyEnv),
      false,
      `markdown-view.ts must not reference ${legacyKeyEnv}`
    );
  });

  it('enriches GET /admin/place-photos with place_title and place_slug via a single batched lookup and falls back cleanly on missing rows or soft errors (DOS/Rate#3699)', async () => {
    const SECOND_PLACE_ID = '55555555-5555-4555-8555-555555555555';
    const MISSING_PLACE_ID = '66666666-6666-4666-8666-666666666666';

    state.masterProducts = [
      {
        id: PLACE_ID,
        item_id: PLACE_ITEM_ID,
        name: 'Phở Gia Truyền Bát Đàn',
        slug: 'pho-gia-truyen-bat-dan',
      },
      {
        id: SECOND_PLACE_ID,
        item_id: OTHER_PLACE_ITEM_ID,
        name: 'Cà Phê Giảng Hà Nội',
        slug: 'ca-phe-giang-ha-noi',
      },
    ];
    state.masterProductsInLookups = [];

    // 1. Empty queue performs zero master_products lookups
    const emptyRes = await getAdminPhotos(
      new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
        headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
      })
    );
    assert.equal(emptyRes.status, 200);
    assertPrivateNoStore(emptyRes, 'admin GET empty 200');
    assert.equal(state.masterProductsInLookups.length, 0);

    // 2. Populate 4 pending photos across 2 existing places (with duplicates) and 1 missing place
    const makePhoto = (
      id: string,
      placeId: string,
      createdAt: string
    ): PhotoRow => ({
      id,
      place_id: placeId,
      uploader_id: USER_A,
      uploader_display_name: 'Alice Reviewer',
      source: 'review',
      review_id: null,
      storage_path: `${placeId}/${id}.webp`,
      thumb_storage_path: `${placeId}/${id}_thumb.webp`,
      width: 1200,
      height: 800,
      size_bytes: 40_000,
      mime_type: 'image/webp',
      status: 'pending',
      moderation_reason: null,
      moderated_by: null,
      moderated_at: null,
      is_primary: false,
      rights_granted_at: createdAt,
      report_count: 0,
      created_at: createdAt,
      updated_at: createdAt,
    });

    state.photos.push(
      makePhoto(
        '77777777-7777-4777-8777-777777777701',
        PLACE_ID,
        '2026-12-01T10:00:00.000Z'
      ),
      makePhoto(
        '77777777-7777-4777-8777-777777777702',
        PLACE_ID,
        '2026-12-01T10:01:00.000Z'
      ),
      makePhoto(
        '77777777-7777-4777-8777-777777777703',
        SECOND_PLACE_ID,
        '2026-12-01T10:02:00.000Z'
      ),
      makePhoto(
        '77777777-7777-4777-8777-777777777704',
        MISSING_PLACE_ID,
        '2026-12-01T10:03:00.000Z'
      )
    );

    // 3. Unauthorized request on a populated queue is rejected before any DB enrichment lookup
    const unauthRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': 'invalid-secret' },
        }
      )
    );
    assert.equal(unauthRes.status, 401);
    assertPrivateNoStore(unauthRes, 'admin GET unauthorized 401');
    assert.equal(state.masterProductsInLookups.length, 0);

    const enrichedRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(enrichedRes.status, 200);
    assertPrivateNoStore(enrichedRes, 'admin GET enriched 200');

    // Exactly ONE batched lookup with deduplicated place IDs (no N+1)
    assert.equal(state.masterProductsInLookups.length, 1);
    assert.deepEqual(state.masterProductsInLookups[0], [
      PLACE_ID,
      SECOND_PLACE_ID,
      MISSING_PLACE_ID,
    ]);

    const enrichedJson = (await enrichedRes.json()) as {
      ok: boolean;
      data: {
        photos: Array<{
          id: string;
          place_id: string;
          place_title: string | null;
          place_slug: string | null;
          uploader_display_name: string;
        }>;
      };
    };
    assert.equal(enrichedJson.ok, true);
    assert.equal(enrichedJson.data.photos.length, 4);
    assert.equal(
      enrichedJson.data.photos[0]?.place_title,
      'Phở Gia Truyền Bát Đàn'
    );
    assert.equal(
      enrichedJson.data.photos[0]?.place_slug,
      'pho-gia-truyen-bat-dan'
    );
    assert.equal(
      enrichedJson.data.photos[1]?.place_title,
      'Phở Gia Truyền Bát Đàn'
    );
    assert.equal(
      enrichedJson.data.photos[1]?.place_slug,
      'pho-gia-truyen-bat-dan'
    );
    assert.equal(
      enrichedJson.data.photos[2]?.place_title,
      'Cà Phê Giảng Hà Nội'
    );
    assert.equal(
      enrichedJson.data.photos[2]?.place_slug,
      'ca-phe-giang-ha-noi'
    );
    assert.equal(enrichedJson.data.photos[3]?.place_title, null);
    assert.equal(enrichedJson.data.photos[3]?.place_slug, null);
    assert.equal(enrichedJson.data.photos[3]?.place_id, MISSING_PLACE_ID);

    // 4. Soft lookup DB error falls back gracefully to null place_title/place_slug without failing HTTP 200
    state.masterProductsLookupError = {
      code: '57014',
      message: 'statement timeout on master_products',
    };
    const softErrorRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(softErrorRes.status, 200);
    assertPrivateNoStore(softErrorRes, 'admin GET soft error 200');
    const softErrorJson = (await softErrorRes.json()) as {
      ok: boolean;
      data: {
        photos: Array<{
          id: string;
          place_title: string | null;
          place_slug: string | null;
        }>;
      };
    };
    assert.equal(softErrorJson.ok, true);
    assert.equal(softErrorJson.data.photos.length, 4);
    for (const photo of softErrorJson.data.photos) {
      assert.equal(photo.place_title, null);
      assert.equal(photo.place_slug, null);
    }

    // 5. Unexpected thrown exception during place lookup also degrades softly to null fields
    state.masterProductsLookupError = 'throw';
    const thrownRes = await getAdminPhotos(
      new NextRequest(
        'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
        {
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      )
    );
    assert.equal(thrownRes.status, 200);
    assertPrivateNoStore(thrownRes, 'admin GET thrown lookup error 200');
    const thrownJson = (await thrownRes.json()) as {
      ok: boolean;
      data: {
        photos: Array<{
          place_title: string | null;
          place_slug: string | null;
        }>;
      };
    };
    assert.equal(thrownJson.ok, true);
    assert.equal(thrownJson.data.photos.length, 4);
    for (const photo of thrownJson.data.photos) {
      assert.equal(photo.place_title, null);
      assert.equal(photo.place_slug, null);
    }
  });

  it('handles batchLookupPlaceSummaries edge cases: invalid UUIDs, case/whitespace canonicalization, long slugs + emoji, >100 chunking, and abort timeout (DOS/Rate#3699)', async () => {
    const longSlug = `branch-${'a'.repeat(215)}`;
    const emojiTitle = `${'Coffee '.repeat(28)}☕️🍜`;
    const id1 = '11111111-1111-4111-8111-111111111101';
    const id2 = '22222222-2222-4222-8222-222222222202';

    state.masterProducts = [
      {
        id: id1,
        item_id: null,
        name: emojiTitle,
        slug: longSlug,
      },
      {
        id: id2,
        item_id: null,
        name: '  \u0000\u0007   ',
        slug: '\t\n',
      },
    ];
    state.masterProductsInLookups = [];

    const client = createFakeAdminClient(state);
    const summaries = await batchLookupPlaceSummaries(
      client,
      'master_products',
      [`  ${id1.toUpperCase()}  `, id1, 'not-a-uuid', '', id2.toUpperCase()]
    );

    assert.equal(state.masterProductsInLookups.length, 1);
    assert.deepEqual(state.masterProductsInLookups[0], [id1, id2]);
    assert.deepEqual(summaries.get(id1), {
      place_title: emojiTitle,
      place_slug: longSlug,
    });
    assert.deepEqual(summaries.get(id2), {
      place_title: null,
      place_slug: null,
    });

    // Chunking > 100 unique UUIDs into bounded batches of 100
    const manyIds: string[] = [];
    for (let i = 1; i <= 105; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      manyIds.push(`33333333-3333-4333-8333-${hex}`);
    }
    state.masterProducts = manyIds.map((id, idx) => ({
      id,
      item_id: null,
      name: `Place ${idx + 1}`,
      slug: `place-${idx + 1}`,
    }));
    state.masterProductsInLookups = [];

    const chunked = await batchLookupPlaceSummaries(
      client,
      'master_products',
      manyIds
    );
    assert.equal(state.masterProductsInLookups.length, 2);
    assert.equal(state.masterProductsInLookups[0]?.length, 100);
    assert.equal(state.masterProductsInLookups[1]?.length, 5);
    assert.equal(chunked.size, 105);
    const lastId = manyIds[104];
    assert.ok(lastId);
    assert.equal(chunked.get(lastId)?.place_slug, 'place-105');

    // Hanging lookup respects timeoutMs and aborts via AbortSignal without failing
    let aborted = false;
    const hangingClient = {
      schema() {
        return {
          from() {
            return {
              select() {
                return {
                  in() {
                    const builder = {
                      abortSignal(signal: AbortSignal) {
                        signal.addEventListener('abort', () => {
                          aborted = true;
                        });
                        return builder;
                      },
                      then(
                        _resolve: (v: unknown) => void,
                        reject?: (e: unknown) => void
                      ) {
                        // Never resolves until aborted; rejects on abort to test unhandled rejection safety
                        setTimeout(() => {
                          if (aborted && reject) {
                            reject(new Error('aborted'));
                          }
                        }, 5);
                      },
                    };
                    return builder;
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    const started = Date.now();
    const timedOut = await batchLookupPlaceSummaries(
      hangingClient,
      'master_products',
      [id1],
      { timeoutMs: 25 }
    );
    assert.equal(timedOut.size, 0);
    assert.equal(aborted, true);
    assert.ok(Date.now() - started < 1000);
  });

  it('returns sanitized 500 INTERNAL_ERROR with private no-store when admin GET throws unexpectedly (DOS/Rate#4063)', async () => {
    const origError = console.error;
    console.error = () => undefined;
    try {
      // 1. Thrown transport error from admin DB query
      const throwingDbClient = {
        schema() {
          return {
            from() {
              const q: Record<string, unknown> = {
                select: () => q,
                order: () => q,
                limit: () => q,
                eq: () => q,
                gt: () => q,
                or: () => q,
                then(
                  _resolve: (v: unknown) => unknown,
                  reject?: (e: unknown) => unknown
                ) {
                  return Promise.reject(
                    new Error('ECONNRESET internal pg host 10.0.0.5')
                  ).then(_resolve, reject);
                },
              };
              return q;
            },
          };
        },
      } as unknown as PlacePhotosAdminClient;

      setPlacePhotosTestOverrides({ adminClient: throwingDbClient });

      const transportErrRes = await getAdminPhotos(
        new NextRequest(
          'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
          {
            headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
          }
        )
      );
      assert.equal(transportErrRes.status, 500);
      assertPrivateNoStore(transportErrRes, 'admin GET transport throw 500');
      const transportErrBody = (await transportErrRes.json()) as {
        ok: boolean;
        error: string;
        code: string;
      };
      assert.equal(transportErrBody.ok, false);
      assert.equal(transportErrBody.code, 'INTERNAL_ERROR');
      assert.equal(transportErrBody.error, 'Internal server error');
      assert.equal(
        transportErrBody.error.includes('10.0.0.5'),
        false,
        '500 error message must never leak internal transport details'
      );

      // 2. Thrown error from malformed/broken request.nextUrl getter
      setPlacePhotosTestOverrides({
        adminClient: createFakeAdminClient(state),
      });
      const brokenNextUrlReq = {
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        get nextUrl() {
          throw new Error('synthetic nextUrl failure');
        },
      } as unknown as NextRequest;
      const brokenUrlRes = await getAdminPhotos(brokenNextUrlReq);
      assert.equal(brokenUrlRes.status, 500);
      assertPrivateNoStore(brokenUrlRes, 'admin GET broken nextUrl 500');
      const brokenUrlBody = (await brokenUrlRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(brokenUrlBody.ok, false);
      assert.equal(brokenUrlBody.code, 'INTERNAL_ERROR');

      // 3. Thrown schema-unavailable error still fails open cleanly with 200 empty photos + private no-store
      const schemaThrowClient = {
        schema() {
          return {
            from() {
              const q: Record<string, unknown> = {
                select: () => q,
                order: () => q,
                limit: () => q,
                eq: () => q,
                gt: () => q,
                or: () => q,
                then(
                  _resolve: (v: unknown) => unknown,
                  reject?: (e: unknown) => unknown
                ) {
                  return Promise.reject({
                    code: '42P01',
                    message: 'relation "rate.place_photos" does not exist',
                  }).then(_resolve, reject);
                },
              };
              return q;
            },
          };
        },
      } as unknown as PlacePhotosAdminClient;
      setPlacePhotosTestOverrides({ adminClient: schemaThrowClient });
      const schemaThrowRes = await getAdminPhotos(
        new NextRequest(
          'http://localhost/api/v1/rate/admin/place-photos?filter=pending',
          {
            headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
          }
        )
      );
      assert.equal(schemaThrowRes.status, 200);
      assertPrivateNoStore(schemaThrowRes, 'admin GET schema throw 200');
      assert.deepEqual(await schemaThrowRes.json(), {
        ok: true,
        data: { photos: [] },
      });
    } finally {
      console.error = origError;
    }
  });

  it('verifies listing-linked place reviews via rate.products.cluster_id and item_id and never selects master_product_id (DOS/Rate#4866)', async () => {
    const jpeg = await createSampleJpegBuffer();
    const OTHER_PLACE_ID = '55555555-5555-4555-8555-555555555555';
    const PRODUCT_CLUSTER_MATCH_ID = '66666666-6666-4666-8666-666666666601';
    const PRODUCT_ITEM_MATCH_ID = '66666666-6666-4666-8666-666666666602';
    const PRODUCT_MISMATCH_ID = '66666666-6666-4666-8666-666666666603';
    const PRODUCT_MISSING_ID = '66666666-6666-4666-8666-666666666604';
    const PRODUCT_SAME_ID_MATCH = '66666666-6666-4666-8666-666666666605';
    const REVIEW_CLUSTER_MATCH_ID = '77777777-7777-4777-8777-777777777711';
    const REVIEW_ITEM_MATCH_ID = '77777777-7777-4777-8777-777777777712';
    const REVIEW_MISMATCH_ID = '77777777-7777-4777-8777-777777777713';
    const REVIEW_MISSING_PRODUCT_ID = '77777777-7777-4777-8777-777777777714';
    const REVIEW_SAME_ID_MATCH_ID = '77777777-7777-4777-8777-777777777715';

    state.productsSelectedCols = [];
    state.products = [
      {
        id: PRODUCT_CLUSTER_MATCH_ID,
        cluster_id: PLACE_ID,
        item_id: null,
      },
      {
        id: PRODUCT_ITEM_MATCH_ID,
        cluster_id: null,
        item_id: PLACE_ITEM_ID,
      },
      {
        id: PRODUCT_MISMATCH_ID,
        cluster_id: OTHER_PLACE_ID,
        item_id: OTHER_PLACE_ITEM_ID,
      },
      {
        id: PRODUCT_SAME_ID_MATCH,
        cluster_id: null,
        item_id: PLACE_ID,
      },
    ];
    state.reviews.push(
      {
        id: REVIEW_CLUSTER_MATCH_ID,
        item_id: null,
        product_id: PRODUCT_CLUSTER_MATCH_ID,
      },
      {
        id: REVIEW_ITEM_MATCH_ID,
        item_id: null,
        product_id: PRODUCT_ITEM_MATCH_ID,
      },
      {
        id: REVIEW_MISMATCH_ID,
        item_id: null,
        product_id: PRODUCT_MISMATCH_ID,
      },
      {
        id: REVIEW_MISSING_PRODUCT_ID,
        item_id: null,
        product_id: PRODUCT_MISSING_ID,
      },
      {
        id: REVIEW_SAME_ID_MATCH_ID,
        item_id: null,
        product_id: PRODUCT_SAME_ID_MATCH,
      }
    );
    state.reviewAuthors.push(
      { review_id: REVIEW_CLUSTER_MATCH_ID, author_user_id: USER_A },
      { review_id: REVIEW_ITEM_MATCH_ID, author_user_id: USER_A },
      { review_id: REVIEW_MISMATCH_ID, author_user_id: USER_A },
      { review_id: REVIEW_MISSING_PRODUCT_ID, author_user_id: USER_A },
      { review_id: REVIEW_SAME_ID_MATCH_ID, author_user_id: USER_A }
    );

    const uploadForReview = async (
      reviewId: string,
      token = 'token-user-a'
    ) => {
      const fd = new FormData();
      fd.set(
        'file',
        new File([new Uint8Array(jpeg)], 'listing-review.jpg', {
          type: 'image/jpeg',
        })
      );
      fd.set('rights_granted', 'true');
      fd.set('source', 'review');
      fd.set('review_id', reviewId);
      return postPhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: fd,
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
    };

    // 1. Listing-linked review matching via products.cluster_id -> 201 (with uppercase UUID normalization)
    state.products[0]!.cluster_id = PLACE_ID.toUpperCase();
    const clusterRes = await uploadForReview(REVIEW_CLUSTER_MATCH_ID);
    assert.equal(clusterRes.status, 201);
    const clusterJson = (await clusterRes.json()) as {
      ok: boolean;
      data: { photo: { review_id: string; status: string } };
    };
    assert.equal(clusterJson.ok, true);
    assert.equal(clusterJson.data.photo.review_id, REVIEW_CLUSTER_MATCH_ID);
    assert.equal(clusterJson.data.photo.status, 'pending');
    state.products[0]!.cluster_id = PLACE_ID;

    // 1b. Non-author attempting to attach photo to a valid listing-linked review -> 403 REVIEW_AUTHOR_FORBIDDEN
    const nonAuthorClusterRes = await uploadForReview(
      REVIEW_CLUSTER_MATCH_ID,
      'token-user-b'
    );
    assert.equal(nonAuthorClusterRes.status, 403);
    const nonAuthorClusterJson = (await nonAuthorClusterRes.json()) as {
      code: string;
    };
    assert.equal(nonAuthorClusterJson.code, 'REVIEW_AUTHOR_FORBIDDEN');

    // 2. Listing-linked review matching via products.item_id -> 201
    const itemRes = await uploadForReview(REVIEW_ITEM_MATCH_ID);
    assert.equal(itemRes.status, 201);
    const itemJson = (await itemRes.json()) as {
      ok: boolean;
      data: { photo: { review_id: string } };
    };
    assert.equal(itemJson.ok, true);
    assert.equal(itemJson.data.photo.review_id, REVIEW_ITEM_MATCH_ID);

    // 3. Edge case: master_products.item_id === placeId and products.item_id matches -> 201
    state.masterProducts = [{ id: PLACE_ID, item_id: PLACE_ID }];
    const sameIdRes = await uploadForReview(REVIEW_SAME_ID_MATCH_ID);
    assert.equal(sameIdRes.status, 201);

    // 3b. Edge case: master_products.item_id === null does NOT alias placeId onto products.item_id
    state.masterProducts = [{ id: PLACE_ID, item_id: null }];
    const nullItemIdNoAliasRes = await uploadForReview(REVIEW_SAME_ID_MATCH_ID);
    assert.equal(nullItemIdNoAliasRes.status, 404);
    const nullItemIdNoAliasJson = (await nullItemIdNoAliasRes.json()) as {
      code: string;
    };
    assert.equal(nullItemIdNoAliasJson.code, 'REVIEW_PLACE_MISMATCH');
    // cluster_id match still succeeds when master_products.item_id === null
    const nullItemIdClusterRes = await uploadForReview(REVIEW_CLUSTER_MATCH_ID);
    assert.equal(nullItemIdClusterRes.status, 201);
    state.masterProducts = [{ id: PLACE_ID, item_id: PLACE_ITEM_ID }];

    // 4. Listing-linked review with mismatched cluster_id and item_id -> 404 REVIEW_PLACE_MISMATCH
    const mismatchRes = await uploadForReview(REVIEW_MISMATCH_ID);
    assert.equal(mismatchRes.status, 404);
    const mismatchJson = (await mismatchRes.json()) as { code: string };
    assert.equal(mismatchJson.code, 'REVIEW_PLACE_MISMATCH');

    // 5. Listing-linked review whose product row no longer exists -> 404 REVIEW_PLACE_MISMATCH
    const missingProductRes = await uploadForReview(REVIEW_MISSING_PRODUCT_ID);
    assert.equal(missingProductRes.status, 404);
    const missingProductJson = (await missingProductRes.json()) as {
      code: string;
    };
    assert.equal(missingProductJson.code, 'REVIEW_PLACE_MISMATCH');

    // 6. Assert products queries selected real columns only (cluster_id, item_id) and never master_product_id
    assert.ok(state.productsSelectedCols.length >= 5);
    for (const selectExpr of state.productsSelectedCols) {
      const cols = selectExpr
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      assert.deepEqual(cols, ['cluster_id', 'item_id']);
      assert.equal(cols.includes('master_product_id'), false);
    }

    // 7. Static guard: place-photos.ts must never select master_product_id on rate.products
    const placePhotosSrc = readFileSync(
      resolve(__dirname, '../../../../../server/rate/place-photos.ts'),
      'utf8'
    );
    assert.equal(
      placePhotosSrc.includes('master_product_id'),
      false,
      'place-photos.ts must never reference nonexistent rate.products.master_product_id'
    );
  });

  it('propagates rate.products DB and schema errors cleanly instead of masking them as REVIEW_PLACE_MISMATCH (DOS/Rate#4866)', async () => {
    const origError = console.error;
    console.error = () => undefined;
    try {
      const jpeg = await createSampleJpegBuffer();
      const PRODUCT_ID = '66666666-6666-4666-8666-666666666699';
      const LISTING_REVIEW_ID = '77777777-7777-4777-8777-777777777799';

      state.reviews.push({
        id: LISTING_REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      });
      state.reviewAuthors.push({
        review_id: LISTING_REVIEW_ID,
        author_user_id: USER_A,
      });

      const uploadForReview = async () => {
        const fd = new FormData();
        fd.set(
          'file',
          new File([new Uint8Array(jpeg)], 'err-test.jpg', {
            type: 'image/jpeg',
          })
        );
        fd.set('rights_granted', 'true');
        fd.set('source', 'review');
        fd.set('review_id', LISTING_REVIEW_ID);
        return postPhoto(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
            {
              method: 'POST',
              headers: { Authorization: 'Bearer token-user-a' },
              body: fd,
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
      };

      // 1. Schema error (42703 undefined column) -> 503 schema_unavailable
      state.productsLookupError = {
        code: '42703',
        message: 'column products.cluster_id does not exist',
      };
      const schemaColErrRes = await uploadForReview();
      assert.equal(schemaColErrRes.status, 503);
      assertPrivateNoStore(schemaColErrRes, 'POST products 42703 -> 503');
      const schemaColErrJson = (await schemaColErrRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(schemaColErrJson.ok, false);
      assert.equal(schemaColErrJson.code, 'schema_unavailable');

      // 2. Schema error (42P01 missing relation) -> 503 schema_unavailable
      state.productsLookupError = {
        code: '42P01',
        message: 'relation "rate.products" does not exist',
      };
      const schemaTableErrRes = await uploadForReview();
      assert.equal(schemaTableErrRes.status, 503);
      const schemaTableErrJson = (await schemaTableErrRes.json()) as {
        code: string;
      };
      assert.equal(schemaTableErrJson.code, 'schema_unavailable');

      // 3. Unexpected DB error (statement timeout) -> 500 REVIEW_VERIFICATION_FAILED
      state.productsLookupError = {
        code: '57014',
        message: 'canceling statement due to statement timeout',
      };
      const dbErrRes = await uploadForReview();
      assert.equal(dbErrRes.status, 500);
      assertPrivateNoStore(dbErrRes, 'POST products 57014 -> 500');
      const dbErrJson = (await dbErrRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(dbErrJson.ok, false);
      assert.equal(dbErrJson.code, 'REVIEW_VERIFICATION_FAILED');

      // 4. Thrown transport error -> 500 REVIEW_VERIFICATION_FAILED (never 403/404)
      state.productsLookupError = 'throw';
      const throwErrRes = await uploadForReview();
      assert.equal(throwErrRes.status, 500);
      assertPrivateNoStore(throwErrRes, 'POST products throw -> 500');
      const throwErrJson = (await throwErrRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(throwErrJson.ok, false);
      assert.equal(throwErrJson.code, 'REVIEW_VERIFICATION_FAILED');
      state.productsLookupError = null;

      // 5. master_products DB and schema errors propagate instead of masking as 404 REVIEW_PLACE_MISMATCH
      state.masterProductsLookupError = {
        code: '57014',
        message: 'statement timeout on master_products',
      };
      const mpTimeoutRes = await uploadForReview();
      assert.equal(mpTimeoutRes.status, 500);
      assert.equal(
        ((await mpTimeoutRes.json()) as { code: string }).code,
        'REVIEW_VERIFICATION_FAILED'
      );

      state.masterProductsLookupError = {
        code: '42P01',
        message: 'relation "rate.master_products" does not exist',
      };
      const mpSchemaRes = await uploadForReview();
      assert.equal(mpSchemaRes.status, 503);
      assert.equal(
        ((await mpSchemaRes.json()) as { code: string }).code,
        'schema_unavailable'
      );
      state.masterProductsLookupError = null;

      // 6. reviews DB error propagates as 500 instead of 404 REVIEW_NOT_FOUND
      state.reviewsLookupError = {
        code: '57014',
        message: 'statement timeout on reviews',
      };
      const reviewsErrRes = await uploadForReview();
      assert.equal(reviewsErrRes.status, 500);
      assert.equal(
        ((await reviewsErrRes.json()) as { code: string }).code,
        'REVIEW_VERIFICATION_FAILED'
      );
      state.reviewsLookupError = null;

      // 7. review_authors DB error propagates as 500 instead of 403 REVIEW_AUTHOR_FORBIDDEN
      state.products.push({
        id: PRODUCT_ID,
        cluster_id: PLACE_ID,
        item_id: null,
      });
      state.reviewAuthorsLookupError = {
        code: '57014',
        message: 'statement timeout on review_authors',
      };
      const authorsErrRes = await uploadForReview();
      assert.equal(authorsErrRes.status, 500);
      assert.equal(
        ((await authorsErrRes.json()) as { code: string }).code,
        'REVIEW_VERIFICATION_FAILED'
      );
      state.reviewAuthorsLookupError = null;
    } finally {
      console.error = origError;
    }
  });
});
