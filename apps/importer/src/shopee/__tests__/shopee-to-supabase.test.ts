/**
 * Verification Suite for ShopeeIngestionPipeline (Audit C5, M7, #280):
 * 1. platformReviewIdFor collision resistance on masked authors across variations/ratings/timestamps
 * 2. init() category lookup error propagation (prevents silent null category_id writes)
 * 3. masterIdHint preservation vs DB error abort vs fallback to EntityMatcher
 * 4. Smart Delta Price Compression via record_price_observation RPC + client-side 7-day fallback & 23505 race recovery
 * 5. Review batch deduplication, 23505 unique-index race retry pass, is_verified_buyer refresh & AiReviewAnalyzer integration
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';
import assert from 'node:assert/strict';
import { trimTrailingSlashes } from '../ai-spec-enricher.js';
import { errorDetail } from '../logger.js';
import {
  ShopeeIngestionPipeline,
  hasPopulatedSpecificationGroups,
  isSyntheticMetadataAttributeName,
  isThinSyntheticAttributes,
  mergePreservedProductAttributes,
  titleNamesStorage,
  titleStorageSizesGb,
  normalizeScrapedProductPrices,
  platformReviewIdFor,
} from '../shopee-to-supabase.js';
import { NonNewListingError, UnkeyableProductTitleError } from '../product-normalizer.js';
import { BrandMismatchError } from '../brand-mismatch.js';
import type { RateSupabaseClient, ShopeeProduct, ShopeeReview } from '../types.js';

function createBaseProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'item-280',
    shopId: 'shop-280',
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    description: 'Chip A18 Pro, Màn hình 6.9 inch, Pin 4685 mAh',
    priceMin: 28990000,
    priceMax: 28990000,
    priceBeforeDiscount: 31990000,
    currency: 'VND',
    stock: 15,
    historicalSold: 120,
    ratingStar: 4.9,
    ratingCount: 40,
    images: ['https://rate.vn/img/ip16pm.png'],
    models: [{ modelId: 'm-1', name: 'Titan Tự Nhiên - 256GB', price: 28990000, stock: 15 }],
    attributes: [],
    shop: {
      shopId: 'shop-280',
      name: 'Apple Flagship Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 250000,
      location: 'TP. Hồ Chí Minh',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-280/item-280',
    ...overrides,
  };
}

interface StubPipelineOptions {
  storedAuthorKeys?: Array<{ review_id: string; author_key: string }>;
  categoriesErr?: { message: string } | null;
  hintRow?: {
    id: string;
    storage_gb?: number | null;
    variant_key?: string | null;
    item_id?: string | null;
    status?: string | null;
  } | null;
  hintErr?: { message: string } | null;
  /** What the master's category and brand read returns (`category_id, brand`). */
  masterRow?: { category_id: string; brand: string } | null;
  exactMasterRow?: { id: string; name: string; model_key: string } | null;
  recordPriceRpcResult?: { data: string | null; error: { code?: string; message: string } | null };
  latestPriceObs?: Array<{
    observation_id: string;
    price: number;
    price_original: number | null;
    recorded_at: string;
  }>;
  existingPriceObs?: Array<{ observation_id: string }>;
  latestPriceObsErr?: { code?: string; message: string } | null;
  priceInsertErr?: { code?: string; message: string } | null;
  initialExistingReviewIds?: string[];
  /** Stored seller replies by platform review id (PostgREST shape, `+00:00` timestamps). */
  storedSellerReplies?: Record<
    string,
    { seller_reply: string | null; seller_reply_at: string | null }
  >;
  afterRaceExistingReviewIds?: string[];
  firstReviewInsertRace?: boolean;
  storedProductRow?: {
    cluster_id?: string | null;
    variant_source?: string | null;
    item_id?: string | null;
    attributes?: unknown;
  } | null;
  storedProductErr?: { message: string } | null;
}

function createPipelineStubSupabase(opts: StubPipelineOptions = {}) {
  const events: {
    merchantUpserts: number;
    merchantPayloads: Array<Record<string, unknown>>;
    merchantUpdates: Array<Record<string, unknown>>;
    productSelectColumns: string[];
    productUpserts: Array<Record<string, unknown>>;
    priceRpcCalls: Array<Record<string, unknown>>;
    priceInserts: Array<Record<string, unknown>>;
    reviewInserts: Array<Array<Record<string, unknown>>>;
    verifiedUpdates: Array<{ verified: boolean; ids: string[] }>;
    sellerReplyUpdates: Array<{
      platformReviewId: string;
      seller_reply: unknown;
      seller_reply_at?: unknown;
    }>;
    marketStatsRefreshed: string[];
    authorKeyUpserts: Array<Array<Record<string, unknown>>>;
  } = {
    merchantUpserts: 0,
    merchantPayloads: [],
    merchantUpdates: [],
    productSelectColumns: [],
    productUpserts: [],
    priceRpcCalls: [],
    priceInserts: [],
    reviewInserts: [],
    verifiedUpdates: [],
    sellerReplyUpdates: [],
    marketStatsRefreshed: [],
    authorKeyUpserts: [],
  };

  let reviewSelectPass = 0;
  let reviewInsertPass = 0;

  const stub = {
    from(table: string) {
      if (table === 'categories') {
        return {
          select(_cols: string) {
            return Promise.resolve({
              data: opts.categoriesErr
                ? null
                : [
                    { id: 'cat-smartphones', slug: 'smartphones' },
                    { id: 'cat-laptops', slug: 'laptops' },
                  ],
              error: opts.categoriesErr ?? null,
            });
          },
        };
      }

      if (table === 'merchants') {
        return {
          upsert(payload: Record<string, unknown>, _options?: unknown) {
            events.merchantUpserts += 1;
            events.merchantPayloads.push(payload);
            return {
              select(_cols: string) {
                return {
                  single() {
                    return Promise.resolve({
                      data: { id: 'merchant-uuid-1' },
                      error: null,
                    });
                  },
                };
              },
            };
          },
          update(payload: Record<string, unknown>) {
            events.merchantUpdates.push(payload);
            return {
              eq(_col: string, _val: string) {
                return Promise.resolve({ data: null, error: null });
              },
            };
          },
        };
      }

      if (table === 'items') {
        return {
          select(_cols: string) {
            return {
              eq(col: string, val: string) {
                return {
                  maybeSingle() {
                    return Promise.resolve({
                      data:
                        opts.exactMasterRow === null
                          ? null
                          : {
                              id: col === 'id' ? val : 'item-exact-1',
                              item_key: col === 'id' ? 'apple:by-id' : val,
                            },
                      error: null,
                    });
                  },
                };
              },
            };
          },
        };
      }

      if (table === 'master_products') {
        return {
          select(cols: string) {
            return {
              eq(col: string, val: string) {
                if (col === 'item_id') {
                  return {
                    limit(_n: number) {
                      return Promise.resolve({
                        data: [
                          {
                            id: opts.exactMasterRow?.id ?? 'master-exact-1',
                            variant_key: '256gb',
                            status: 'published',
                          },
                          {
                            id: opts.exactMasterRow?.id ?? 'master-exact-1',
                            variant_key: '1024gb',
                            status: 'published',
                          },
                          {
                            id: opts.exactMasterRow?.id ?? 'master-exact-1',
                            variant_key: 'unknown',
                            status: 'published',
                          },
                        ],
                        error: null,
                      });
                    },
                  };
                }
                return {
                  maybeSingle() {
                    if (col === 'id' && cols === 'item_id') {
                      return Promise.resolve({
                        data: { item_id: 'item-exact-1' },
                        error: null,
                      });
                    }
                    if (col === 'id' && (cols === 'id' || cols.startsWith('id, specifications'))) {
                      return Promise.resolve({
                        data: opts.hintRow ?? null,
                        error: opts.hintErr ?? null,
                      });
                    }
                    if (col === 'id' && cols === 'category_id, brand') {
                      return Promise.resolve({ data: opts.masterRow ?? null, error: null });
                    }
                    if (col === 'id' && cols === 'min_price') {
                      return Promise.resolve({
                        data: { min_price: 28990000 },
                        error: null,
                      });
                    }
                    if (col === 'model_key') {
                      return Promise.resolve({
                        data: opts.exactMasterRow ?? {
                          id: 'master-exact-1',
                          name: 'Apple iPhone 16 Pro Max 256GB',
                          model_key: val,
                        },
                        error: null,
                      });
                    }
                    return Promise.resolve({ data: null, error: null });
                  },
                };
              },
            };
          },
          update(_payload: Record<string, unknown>) {
            return {
              eq(_col: string, _val: string) {
                return Promise.resolve({ data: null, error: null });
              },
            };
          },
        };
      }

      if (table === 'products') {
        return {
          select(cols: string) {
            events.productSelectColumns.push(cols);
            return {
              eq(_col: string, _val: string) {
                return {
                  eq(_col2: string, _val2: string) {
                    return {
                      maybeSingle() {
                        return Promise.resolve({
                          data: opts.storedProductErr ? null : (opts.storedProductRow ?? null),
                          error: opts.storedProductErr ?? null,
                        });
                      },
                    };
                  },
                };
              },
            };
          },
          upsert(payload: Record<string, unknown>, _options?: unknown) {
            events.productUpserts.push(payload);
            return {
              select(_cols: string) {
                return {
                  single() {
                    return Promise.resolve({
                      data: { id: 'product-uuid-1' },
                      error: null,
                    });
                  },
                };
              },
            };
          },
        };
      }

      if (table === 'price_history') {
        return {
          select(cols: string) {
            return {
              eq(col: string, _val: string) {
                if (col === 'product_id' && cols.includes('recorded_at')) {
                  return {
                    order(_orderCol: string, _orderOpts: unknown) {
                      return {
                        limit(_n: number) {
                          return Promise.resolve({
                            data: opts.latestPriceObsErr ? null : (opts.latestPriceObs ?? []),
                            error: opts.latestPriceObsErr ?? null,
                          });
                        },
                      };
                    },
                  };
                }
                return {
                  limit(_n: number) {
                    return Promise.resolve({
                      data: opts.existingPriceObs ?? [],
                      error: null,
                    });
                  },
                };
              },
            };
          },
          insert(payload: Record<string, unknown>) {
            events.priceInserts.push(payload);
            return Promise.resolve({
              data: null,
              error: opts.priceInsertErr ?? null,
            });
          },
        };
      }

      if (table === 'reviews') {
        return {
          select(cols: string) {
            if (cols === 'id, platform_review_id') {
              return {
                eq(_col: string, _val: string) {
                  return {
                    in(_inCol: string, requested: string[]) {
                      return Promise.resolve({
                        data: requested.map(id => ({ id: `db-${id}`, platform_review_id: id })),
                        error: null,
                      });
                    },
                  };
                },
              };
            }
            if (cols === 'platform_review_id, seller_reply, seller_reply_at') {
              return {
                eq(_col: string, _val: string) {
                  // Like PostgREST: filter by the requested ids, and never
                  // return more than max-rows (1000) in one response.
                  const respond = (ids: string[], requested?: string[]) => {
                    const stored = requested ? ids.filter(id => requested.includes(id)) : ids;
                    return Promise.resolve({
                      data: stored.slice(0, 1000).map(id => ({
                        platform_review_id: id,
                        seller_reply: opts.storedSellerReplies?.[id]?.seller_reply ?? null,
                        seller_reply_at: opts.storedSellerReplies?.[id]?.seller_reply_at ?? null,
                      })),
                      error: null,
                    });
                  };
                  const storedNow = () =>
                    reviewSelectPass === 1
                      ? (opts.initialExistingReviewIds ?? [])
                      : (opts.afterRaceExistingReviewIds ?? []);
                  return {
                    not(_notCol: string, _op: string, _notVal: unknown) {
                      reviewSelectPass += 1;
                      return respond(storedNow());
                    },
                    in(_inCol: string, requested: string[]) {
                      // The race refetch is the first lookup after an insert.
                      if (reviewInsertPass > 0 && reviewSelectPass === 1) {
                        reviewSelectPass = 2;
                      } else if (reviewSelectPass === 0) {
                        reviewSelectPass = 1;
                      }
                      return respond(storedNow(), requested);
                    },
                  };
                },
              };
            }
            return {
              eq(_col: string, _val: string) {
                return {
                  order(_orderCol: string, _orderOpts: unknown) {
                    return {
                      limit(_n: number) {
                        return Promise.resolve({
                          data: [
                            {
                              id: 'db-rev-1',
                              platform_review_id: 'rev-explicit-1',
                              author_name: 'Minh Anh',
                              rating_star: 5,
                              comment:
                                'Máy chính hãng VN/A nguyên seal, màn hình 120Hz mượt, pin dùng hơn 1 ngày rất trâu.',
                              variation: 'Titan Tự Nhiên - 256GB',
                              images: [],
                              is_verified_buyer: true,
                              reviewer_type: 'user',
                              upvotes: 3,
                              downvotes: 0,
                              report_count: 0,
                              platform_created_at: '2026-10-01T10:00:00.000Z',
                            },
                          ],
                          error: null,
                        });
                      },
                    };
                  },
                };
              },
            };
          },
          insert(rows: Array<Record<string, unknown>>) {
            reviewInsertPass += 1;
            events.reviewInserts.push(rows);
            if (opts.firstReviewInsertRace && reviewInsertPass === 1) {
              return Promise.resolve({
                data: null,
                error: {
                  code: '23505',
                  message:
                    'duplicate key value violates unique constraint "reviews_product_platform_review_idx"',
                },
              });
            }
            return Promise.resolve({ data: null, error: null });
          },
          update(payload: Record<string, unknown>) {
            return {
              eq(_col: string, _val: string) {
                if ('is_verified_buyer' in payload) {
                  return {
                    in(_inCol: string, ids: string[]) {
                      events.verifiedUpdates.push({
                        verified: Boolean(payload.is_verified_buyer),
                        ids,
                      });
                      return Promise.resolve({ data: null, error: null });
                    },
                  };
                }
                if ('seller_reply' in payload) {
                  return {
                    eq(_col2: string, platformReviewId: string) {
                      events.sellerReplyUpdates.push({
                        platformReviewId,
                        seller_reply: payload.seller_reply,
                        seller_reply_at: payload.seller_reply_at,
                      });
                      return Promise.resolve({ data: null, error: null });
                    },
                  };
                }
                return Promise.resolve({ data: null, error: null });
              },
            };
          },
        };
      }

      if (table === 'review_author_keys') {
        return {
          select(_columns: string) {
            return {
              in(_column: string, _ids: unknown[]) {
                return Promise.resolve({ data: opts.storedAuthorKeys ?? [], error: null });
              },
            };
          },
          upsert(payload: Array<Record<string, unknown>>, _options?: unknown) {
            events.authorKeyUpserts.push(payload);
            return Promise.resolve({ data: null, error: null });
          },
        };
      }

      if (table === 'review_flags' || table === 'review_analysis') {
        return {
          // persistAnalysisToSupabase reads flags written by other detectors first.
          select(_columns: string) {
            return {
              in(_column: string, _ids: unknown[]) {
                return {
                  in(_detectorColumn: string, _detectors: unknown[]) {
                    return Promise.resolve({ data: [], error: null });
                  },
                };
              },
            };
          },
          upsert(_payload: unknown, _options?: unknown) {
            return Promise.resolve({ data: null, error: null });
          },
        };
      }

      throw new Error(`Unexpected table in stub: ${table}`);
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'refresh_master_market_stats') {
        events.marketStatsRefreshed.push(String(args.p_master_id));
        return { data: null, error: null };
      }
      if (fn === 'record_price_observation') {
        events.priceRpcCalls.push(args);
        if (opts.recordPriceRpcResult) {
          return opts.recordPriceRpcResult;
        }
        return { data: 'inserted', error: null };
      }
      if (
        fn === 'refresh_master_review_stats' ||
        fn === 'refresh_merchant_risk_score' ||
        fn === 'refresh_item_stats'
      ) {
        return { data: null, error: null };
      }
      if (fn === 'match_item') {
        return { data: [], error: null };
      }
      throw new Error(`Unexpected RPC in stub: ${fn}`);
    },
  } as unknown as RateSupabaseClient;

  return { stub, events };
}

async function runTests() {
  console.log('================================================================');
  console.log('🧪 Running ShopeeIngestionPipeline Deterministic Verification Suite');
  console.log('================================================================');

  // 1. platformReviewIdFor collision resistance for masked authors
  const maskedReviewA: ShopeeReview = {
    reviewId: '',
    author: 'n*****3',
    ratingStar: 5,
    comment: '',
    variation: 'Titan Tự Nhiên - 256GB',
    images: [],
    createdAt: '2026-10-01T08:00:00Z',
  };
  const maskedReviewB: ShopeeReview = {
    reviewId: '',
    author: 'n*****3',
    ratingStar: 4,
    comment: '',
    variation: 'Titan Đen - 512GB',
    images: [],
    createdAt: '2026-10-02T09:30:00Z',
  };
  const idA = platformReviewIdFor(maskedReviewA);
  const idB = platformReviewIdFor(maskedReviewB);
  assert.notEqual(
    idA,
    idB,
    'Masked authors with empty/identical comments but different ratings/variations/timestamps must not collide'
  );
  assert.equal(
    platformReviewIdFor({ ...maskedReviewA }),
    idA,
    'Identical fallback review must produce a deterministic hash'
  );
  assert.equal(
    platformReviewIdFor({ ...maskedReviewA, reviewId: 'sp-rev-999' }),
    'sp-rev-999',
    'Explicit platform reviewId must take precedence over fallback hash'
  );
  assert.equal(trimTrailingSlashes('https://api.dos.ai/v1///'), 'https://api.dos.ai/v1');
  assert.equal(
    trimTrailingSlashes(`https://api.dos.ai/${'/'.repeat(5000)}v1///`),
    `https://api.dos.ai/${'/'.repeat(5000)}v1`,
    'trimTrailingSlashes must run in linear time without polynomial regex backtracking'
  );
  console.log(
    '  ✅ [1/6] platformReviewIdFor masked-author collision resistance & linear-time URL normalization passed'
  );

  // 2. init() category lookup error propagation
  const { stub: errCatStub } = createPipelineStubSupabase({
    categoriesErr: { message: 'connection reset by peer' },
  });
  const errCatPipeline = new ShopeeIngestionPipeline({
    supabaseClient: errCatStub,
    apiKey: '',
  });
  await assert.rejects(
    () => errCatPipeline.ingestProduct(createBaseProduct()),
    /Failed to initialize categories: connection reset by peer/,
    'init() must propagate categories query failure instead of writing null category_id'
  );
  console.log('  ✅ [2/6] init() category error propagation passed');

  // 3. masterIdHint preservation vs DB error abort
  const { stub: hintErrStub } = createPipelineStubSupabase({
    hintErr: { message: 'statement timeout on master_products' },
  });
  const hintErrPipeline = new ShopeeIngestionPipeline({
    supabaseClient: hintErrStub,
    apiKey: '',
  });
  await assert.rejects(
    () =>
      hintErrPipeline.ingestProduct(createBaseProduct(), undefined, {
        masterIdHint: 'master-hint-123',
      }),
    /Failed to verify masterIdHint \(master-hint-123\): statement timeout on master_products/,
    'masterIdHint DB error must abort instead of falling through and splitting cluster'
  );

  // A hint to a master that no longer exists is logged, then matched from the title
  // (DOS/Rate#1432).
  const { stub: hintMissingStub } = createPipelineStubSupabase({ hintRow: null });
  const warned: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line: unknown) => {
    warned.push(String(line));
  };
  try {
    await new ShopeeIngestionPipeline({
      supabaseClient: hintMissingStub,
      apiKey: '',
    }).ingestProduct(createBaseProduct(), undefined, { masterIdHint: 'master-gone-1' });
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(
    warned.some(
      line => line.includes('ingest.master_hint_missing') && line.includes('master-gone-1')
    ),
    'a hint that matches no master is logged'
  );

  const { stub: hintOkStub, events: hintOkEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  const hintOkPipeline = new ShopeeIngestionPipeline({
    supabaseClient: hintOkStub,
    apiKey: '',
  });
  const hintedRes = await hintOkPipeline.ingestProduct(createBaseProduct(), undefined, {
    masterIdHint: 'master-hint-verified',
  });
  assert.equal(hintedRes.masterId, 'master-hint-verified');
  // An accessory found by a crawl for the device is rejected even with the device's hint,
  // before anything is written (DOS/Rate#1505).
  const { stub: accessoryStub, events: accessoryEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  await assert.rejects(
    new ShopeeIngestionPipeline({ supabaseClient: accessoryStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ title: 'Ốp lưng iPad Pro M4 256GB' }),
      undefined,
      { masterIdHint: 'master-hint-verified' }
    ),
    UnkeyableProductTitleError
  );
  assert.equal(accessoryEvents.productUpserts.length, 0);
  // A used, like-new or refurbished listing is rejected before anything is written, with
  // or without a hint: its price would become the new device's min_price (DOS/Rate#1430).
  for (const [title, hint, condition] of [
    ['Like new 99% iPhone 15 128GB', undefined, 'like_new_99'],
    ['Điện thoại iPhone 14 Pro Max 128GB Máy cũ đã qua sử dụng', 'master-hint-verified', 'used'],
    ['Apple iPhone 15 Pro 256GB Hàng Tân Trang Apple CPO', 'master-hint-verified', 'refurbished'],
    // An already activated unit (DOS/Rate#4818).
    [
      '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      'master-hint-verified',
      'like_new_99',
    ],
    // A control character inside the phrase is stripped before the check.
    ['Apple iPhone 14 Pro Max 128GB Máy\u0000 cũ', 'master-hint-verified', 'used'],
  ] as const) {
    const { stub: nonNewStub, events: nonNewEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-verified' },
    });
    await assert.rejects(
      new ShopeeIngestionPipeline({ supabaseClient: nonNewStub, apiKey: '' }).ingestProduct(
        createBaseProduct({ title }),
        undefined,
        hint ? { masterIdHint: hint } : {}
      ),
      (err: unknown) =>
        err instanceof NonNewListingError &&
        err.code === 'NON_NEW_LISTING' &&
        err.condition === condition
    );
    assert.equal(nonNewEvents.productUpserts.length, 0, `${title} writes no listing`);
  }
  // A listing whose every variant is a returned or defective unit is rejected too, though its
  // title names no condition (DOS/Rate#3676: a Lazada "Galaxy Buds3 Pro" listing with variants
  // "mở ra có lỗi - chưa qua sử dụng" took the new device's offer slot).
  const defectiveModels = [
    {
      modelId: 'd-1',
      name: 'Galaxy Buds3 Pro-Interstellar Silver có lỗi khi mở - chưa sử dụng',
      price: 5497000,
      stock: 1,
    },
    {
      modelId: 'd-2',
      name: 'Galaxy Buds3 Pro - Quicksand White, mở ra có lỗi - chưa qua sử dụng',
      price: 5497000,
      stock: 1,
    },
  ];
  const { stub: defectiveStub, events: defectiveEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  await assert.rejects(
    new ShopeeIngestionPipeline({ supabaseClient: defectiveStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ models: defectiveModels }),
      undefined,
      { masterIdHint: 'master-hint-verified' }
    ),
    (err: unknown) => err instanceof NonNewListingError && err.condition === 'like_new_99'
  );
  assert.equal(defectiveEvents.productUpserts.length, 0, 'a defective-only listing writes nothing');
  // One good variant keeps the listing, and "không có lỗi" is a promise, not a defect.
  for (const models of [
    [
      defectiveModels[0]!,
      { modelId: 'g-1', name: 'Galaxy Buds3 Pro - Silver', price: 3190000, stock: 5 },
    ],
    [{ modelId: 'g-2', name: 'Galaxy Buds3 Pro - Silver, không có lỗi', price: 3190000, stock: 5 }],
    [{ modelId: 'g-3', name: 'Titan Tự Nhiên - 256GB', price: 28990000, stock: 15 }],
  ]) {
    const { stub: goodStub, events: goodEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-verified' },
    });
    await new ShopeeIngestionPipeline({ supabaseClient: goodStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ models }),
      undefined,
      { masterIdHint: 'master-hint-verified' }
    );
    assert.equal(goodEvents.productUpserts.length, 1, JSON.stringify(models));
  }
  // A listing the title gave the fallback brand "Khác" takes its master's brand; a compatible
  // concrete brand the title did name stays, and a master brand "Khác" is no brand (DOS/Rate#3676).
  for (const [title, masterRow, expected] of [
    [
      'Sản phẩm thử nghiệm ZZQ-9 chính hãng',
      { category_id: 'cat-smartphones', brand: 'Selsun' },
      'Selsun',
    ],
    [
      'Sản phẩm thử nghiệm ZZQ-9 chính hãng',
      { category_id: 'cat-smartphones', brand: 'Khác' },
      'Khác',
    ],
    ['Sản phẩm thử nghiệm ZZQ-9 chính hãng', null, 'Khác'],
    [
      'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      { category_id: 'cat-smartphones', brand: 'Apple Inc.' },
      'Apple',
    ],
    [
      'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      { category_id: 'cat-smartphones', brand: 'Khác' },
      'Apple',
    ],
  ] as const) {
    const { stub: brandStub, events: brandEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-verified' },
      masterRow,
    });
    await new ShopeeIngestionPipeline({ supabaseClient: brandStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ title }),
      undefined,
      { masterIdHint: 'master-hint-verified' }
    );
    assert.equal(brandEvents.productUpserts[0]?.brand, expected, `${title} / ${masterRow?.brand}`);
  }
  // A listing carrying a concrete brand that disagrees with the master's concrete brand is
  // rejected and writes no product row (DOS/Rate#3676).
  {
    const { stub: mismatchStub, events: mismatchEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-verified' },
      masterRow: { category_id: 'cat-smartphones', brand: 'Selsun' },
    });
    await assert.rejects(
      new ShopeeIngestionPipeline({ supabaseClient: mismatchStub, apiKey: '' }).ingestProduct(
        createBaseProduct({ title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A' }),
        undefined,
        { masterIdHint: 'master-hint-verified' }
      ),
      (err: unknown) => err instanceof BrandMismatchError && err.code === 'BRAND_MISMATCH'
    );
    assert.equal(mismatchEvents.productUpserts.length, 0, 'brand mismatch writes no listing');
  }
  // Only the title rejects: description boilerplate that reads as non-new (a negation,
  // "99% khách hàng") keeps a new listing (DOS/Rate#1430).
  for (const description of [
    'Nhận thu máy cũ, hỗ trợ trả góp 0%',
    'Cam kết hàng chính hãng, không bán hàng cũ, hàng tân trang',
    '99% khách hàng hài lòng',
  ]) {
    const { stub: descStub, events: descEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-verified' },
    });
    await new ShopeeIngestionPipeline({ supabaseClient: descStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ description }),
      undefined,
      { masterIdHint: 'master-hint-verified' }
    );
    assert.equal(descEvents.productUpserts.length, 1, `${description} keeps the listing`);
  }
  // A look-alike title is folded once at the entry, so every check and the stored title agree
  // (DOS/Rate#3062).
  const { stub: lookalikeStub, events: lookalikeEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  await new ShopeeIngestionPipeline({ supabaseClient: lookalikeStub, apiKey: '' }).ingestProduct(
    createBaseProduct({ title: 'Điện thoại Apple iPhone 16 Pro Maх 256\u0262\u0299 Chính hãng' }),
    undefined,
    { masterIdHint: 'master-hint-verified' }
  );
  assert.equal(
    lookalikeEvents.productUpserts[0]?.title,
    'Điện thoại Apple iPhone 16 Pro Max 256gb Chính hãng',
    'the stored title is the folded one'
  );
  assert.equal(hintOkEvents.productUpserts[0]?.cluster_id, 'master-hint-verified');
  assert.equal(hintOkEvents.productUpserts[0]?.category_id, 'cat-smartphones');
  assert.equal(
    hintOkEvents.productUpserts[0]?.historical_sold_display,
    null,
    'An exact sold count stores no label'
  );
  const { stub: labelStub, events: labelEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  await new ShopeeIngestionPipeline({ supabaseClient: labelStub, apiKey: '' }).ingestProduct(
    { ...createBaseProduct(), historicalSold: 20000, historicalSoldDisplay: '20k+' },
    undefined,
    { masterIdHint: 'master-hint-verified' }
  );
  assert.equal(labelEvents.productUpserts[0]?.historical_sold, 20000);
  assert.equal(
    labelEvents.productUpserts[0]?.historical_sold_display,
    '20k+',
    'A sold label (floor) is stored next to the count (DOS/Rate-Services#201)'
  );
  const { stub: badLabelStub, events: badLabelEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-verified' },
  });
  await new ShopeeIngestionPipeline({ supabaseClient: badLabelStub, apiKey: '' }).ingestProduct(
    { ...createBaseProduct(), historicalSoldDisplay: 'x'.repeat(40) },
    undefined,
    { masterIdHint: 'master-hint-verified' }
  );
  assert.equal(
    badLabelEvents.productUpserts[0]?.historical_sold_display,
    null,
    'A malformed label is dropped instead of failing the ingest'
  );

  // A hint whose master has another storage than the page states is not
  // applied: the listing is matched normally (DOS/Rate#1197).
  const { stub: conflictStub, events: conflictEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-512', storage_gb: 512 },
  });
  const conflictRes = await new ShopeeIngestionPipeline({
    supabaseClient: conflictStub,
    apiKey: '',
  }).ingestProduct(
    createBaseProduct({
      title: 'Điện thoại Apple iPhone 16 Pro Max 1TB Chính hãng VN/A',
      models: [{ modelId: 'm-1', name: 'Titan Tự Nhiên - 1TB', price: 28990000, stock: 15 }],
    }),
    undefined,
    { masterIdHint: 'master-hint-512' }
  );
  assert.notEqual(
    conflictRes.masterId,
    'master-hint-512',
    'a 1TB page must not join the 512GB master'
  );
  assert.equal(conflictRes.masterId, 'master-exact-1', 'it falls back to normal matching');
  assert.equal(conflictEvents.productUpserts[0]?.cluster_id, 'master-exact-1');
  // The master it left gets its stats refreshed too.
  assert.ok(conflictEvents.marketStatsRefreshed.includes('master-hint-512'));
  assert.ok(conflictEvents.marketStatsRefreshed.includes('master-exact-1'));

  // A hint to an Item's `unknown` variant names no size, so it cannot hold a page that states one
  // (DOS/Rate#3682): the listing is matched by its title and lands on the exact sized master.
  // Before, the placeholder's missing storage let the hint through for good.
  const { stub: unknownHintStub, events: unknownHintEvents } = createPipelineStubSupabase({
    hintRow: { id: 'master-unknown-hint', storage_gb: null, variant_key: 'unknown' },
  });
  const unknownHintRes = await new ShopeeIngestionPipeline({
    supabaseClient: unknownHintStub,
    apiKey: '',
  }).ingestProduct(
    createBaseProduct({
      title: 'Điện thoại Apple iPhone 16 Pro Max 1TB Chính hãng VN/A',
      models: [{ modelId: 'm-1', name: 'Titan Tự Nhiên - 1TB', price: 28990000, stock: 15 }],
    }),
    undefined,
    { masterIdHint: 'master-unknown-hint' }
  );
  assert.equal(unknownHintRes.masterId, 'master-exact-1', 'a 1TB page leaves the unknown hint');
  assert.equal(unknownHintEvents.productUpserts[0]?.cluster_id, 'master-exact-1');
  assert.equal(
    unknownHintEvents.productUpserts[0]?.variant_source,
    'title',
    'the listing now records that its title stated the size'
  );
  // The placeholder it left gets its stats refreshed too.
  assert.ok(unknownHintEvents.marketStatsRefreshed.includes('master-unknown-hint'));
  assert.ok(unknownHintEvents.marketStatsRefreshed.includes('master-exact-1'));
  // The caller's Item hint is dropped as well: the Item comes from the title.
  const { stub: unknownItemStub, events: unknownItemEvents } = createPipelineStubSupabase({
    hintRow: {
      id: 'master-unknown-hint',
      storage_gb: null,
      variant_key: 'unknown',
      item_id: 'item-placeholder',
    },
  });
  await new ShopeeIngestionPipeline({ supabaseClient: unknownItemStub, apiKey: '' }).ingestProduct(
    createBaseProduct({ title: 'Điện thoại Apple iPhone 16 Pro Max 1TB Chính hãng VN/A' }),
    undefined,
    { masterIdHint: 'master-unknown-hint', itemIdHint: 'item-placeholder' }
  );
  assert.equal(
    unknownItemEvents.productUpserts[0]?.item_id,
    'item-exact-1',
    "the Item comes from the title, not the placeholder's"
  );
  // The same page with a hint to an archived unknown master keeps its Item (its own path).
  const { stub: archivedStub, events: archivedEvents } = createPipelineStubSupabase({
    hintRow: {
      id: 'master-unknown-archived',
      storage_gb: null,
      variant_key: 'unknown',
      item_id: 'item-placeholder',
      status: 'archived',
    },
  });
  await new ShopeeIngestionPipeline({ supabaseClient: archivedStub, apiKey: '' }).ingestProduct(
    createBaseProduct({ title: 'Điện thoại Apple iPhone 16 Pro Max 1TB Chính hãng VN/A' }),
    undefined,
    { masterIdHint: 'master-unknown-archived' }
  );
  assert.equal(archivedEvents.productUpserts[0]?.item_id, 'item-placeholder');
  // A page that states no size, or a hint to a sized master, keeps the hint as before.
  for (const [title, hintRow] of [
    ['Điện thoại Apple iPhone 16 Pro Max Chính hãng VN/A', { variant_key: 'unknown' }],
    // A size the catalog implies (a watch sold in one storage) is not a size the title states.
    ['Apple Watch SE 3 GPS 40mm viền nhôm dây thể thao 2026', { variant_key: 'unknown' }],
    [
      'Điện thoại Apple iPhone 16 Pro Max 1TB Chính hãng VN/A',
      { variant_key: '1024gb', storage_gb: 1024 },
    ],
  ] as const) {
    const { stub: keepStub } = createPipelineStubSupabase({
      hintRow: { id: 'master-keep-hint', ...hintRow },
    });
    const keepRes = await new ShopeeIngestionPipeline({
      supabaseClient: keepStub,
      apiKey: '',
    }).ingestProduct(createBaseProduct({ title }), undefined, { masterIdHint: 'master-keep-hint' });
    assert.equal(keepRes.masterId, 'master-keep-hint', title);
  }

  // A size the model is not sold in keys as ':unknown' but still conflicts with a hint to
  // a master of another size (DOS/Rate#1739): a "17e 128GB" page never joins the 256GB master.
  for (const [title, hint, hintStorage] of [
    ['Điện thoại Apple iPhone 17e 128GB Chính hãng VN/A', 'master-hint-17e-256', 256],
    ['Apple iPhone 16e 1TB', 'master-hint-16e-128', 128],
  ] as const) {
    const { stub: unsoldStub, events: unsoldEvents } = createPipelineStubSupabase({
      hintRow: { id: hint, storage_gb: hintStorage },
    });
    const unsoldRes = await new ShopeeIngestionPipeline({
      supabaseClient: unsoldStub,
      apiKey: '',
    }).ingestProduct(
      createBaseProduct({
        title,
        models: [{ modelId: 'm-1', name: 'Đen', price: 15990000, stock: 3 }],
      }),
      undefined,
      { masterIdHint: hint }
    );
    assert.notEqual(unsoldRes.masterId, hint, `${title}: an unsold size drops the hint`);
    assert.notEqual(unsoldEvents.productUpserts[0]?.cluster_id, hint, title);
  }
  // The hinted size itself, or no stated size, still keeps a 17e hint.
  for (const title of ['Apple iPhone 17e 256GB', 'Apple iPhone 17e Chính hãng']) {
    const { stub: keptStub } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-17e-256', storage_gb: 256 },
    });
    const keptRes = await new ShopeeIngestionPipeline({
      supabaseClient: keptStub,
      apiKey: '',
    }).ingestProduct(
      createBaseProduct({
        title,
        models: [{ modelId: 'm-1', name: 'Đen', price: 15990000, stock: 3 }],
      }),
      undefined,
      { masterIdHint: 'master-hint-17e-256' }
    );
    assert.equal(keptRes.masterId, 'master-hint-17e-256', title);
  }

  // A title that also names the hinted size is no conflict.
  assert.equal(titleNamesStorage('iPhone 16 Pro Max 256/512GB', 256), true);
  assert.equal(titleNamesStorage('iPhone 16 Pro Max 256/512GB', 512), true);
  assert.equal(titleNamesStorage('ThinkPad X1 Carbon Gen 12 1TB SSD', 1024), true);
  assert.equal(titleNamesStorage('ThinkPad X1 Carbon Gen 12 1TB SSD', 512), false);
  assert.equal(titleNamesStorage('Model 2512GB', 512), false);
  assert.equal(titleNamesStorage('Model 1.5TB', 512), false);
  assert.equal(titleNamesStorage('Galaxy S25 128/256/512GB', 128), true);
  assert.equal(titleNamesStorage('Ổ cứng 1/2TB', 1024), true);
  assert.equal(titleNamesStorage('SSD 1.5/2TB', 1536), true);
  assert.equal(titleNamesStorage('iPhone 512GB/1TB', 1024), true);
  // RAM and digits glued to a model name are not storage.
  assert.equal(titleNamesStorage('Laptop Lenovo ThinkPad P16 64GB RAM 1TB SSD', 64), false);
  assert.equal(titleNamesStorage('Laptop RAM 16GB SSD 512GB', 16), false);
  assert.equal(titleNamesStorage('Tecno Spark64/128GB', 64), false);
  assert.deepEqual(titleStorageSizesGb('Laptop Lenovo ThinkPad P16 64GB RAM 1TB SSD'), [1024]);
  for (const [title, sizes] of [
    ['Laptop SSD512/1024GB', [512, 1024]],
    ['Samsung Galaxy A55 ROM128/256GB', [128, 256]],
    ['Laptop ASUS Zenbook S 14 UX5406AA SSD 512GB RAM 16GB', [512]],
    ['Laptop RAM: 64GB SSD 1TB', [1024]],
    ['Laptop RAM 16GB SSD 512GB', [512]],
    ['Redmi 12+256GB', [12, 256]],
    ['iPhone 256GB | 512GB', [256, 512]],
    ['Ổ cứng 1 TB', [1024]],
    ['Galaxy S25 128 / 256 / 512GB', [128, 256, 512]],
    ['Laptop Lenovo ThinkPad P16 SSD 1TB 64GB RAM', [1024]],
    ['Apple iPhone 16 Pro Max 256/512GB-VN/A', [256, 512]],
    ['Laptop 64GB RAM 1TB SSD', [1024]],
    ['iPhone 16 Pro 1TB.', [1024]],
  ] as const) {
    assert.deepEqual(titleStorageSizesGb(title), sizes, title);
  }
  // Linear in the title: no backtracking blow-up on a long slash list.
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'size scan on a long slash list',
    count => {
      const longTitle = `Laptop ASUS Zenbook S 14 UX5406AA SSD 1TB ${'128 / '.repeat(count)}X`;
      return () => titleStorageSizesGb(longTitle);
    },
    4_000,
    REDOS_LINEAR_OPTIONS
  );
  // The scan cuts a title at 500 characters (MAX_TITLE_SCAN): a second check at the cut.
  assertLinearTime(
    'size scan on a slash list at the title cut',
    count => {
      const longTitle = `Laptop ASUS Zenbook S 14 UX5406AA SSD 1TB ${'128 / '.repeat(count)}X`;
      return () => titleStorageSizesGb(longTitle);
    },
    80,
    REDOS_LINEAR_OPTIONS
  );
  const { stub: listStub } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-256', storage_gb: 256 },
  });
  const listRes = await new ShopeeIngestionPipeline({
    supabaseClient: listStub,
    apiKey: '',
  }).ingestProduct(
    createBaseProduct({ title: 'Điện thoại Apple iPhone 16 Pro Max 256/512GB Chính hãng VN/A' }),
    undefined,
    { masterIdHint: 'master-hint-256' }
  );
  assert.equal(listRes.masterId, 'master-hint-256');

  // A page that states no storage keeps the hint.
  const { stub: noStorageStub } = createPipelineStubSupabase({
    hintRow: { id: 'master-hint-512', storage_gb: 512 },
  });
  const noStorageRes = await new ShopeeIngestionPipeline({
    supabaseClient: noStorageStub,
    apiKey: '',
  }).ingestProduct(
    createBaseProduct({
      title: 'Điện thoại Apple iPhone 16 Pro Max Chính hãng VN/A',
      models: [{ modelId: 'm-1', name: 'Titan Tự Nhiên', price: 28990000, stock: 15 }],
    }),
    undefined,
    { masterIdHint: 'master-hint-512' }
  );
  assert.equal(noStorageRes.masterId, 'master-hint-512');

  // The same storage, or a master with no storage, keeps the hint too.
  for (const storage_gb of [256, null]) {
    const { stub: sameStub } = createPipelineStubSupabase({
      hintRow: { id: 'master-hint-256', storage_gb },
    });
    const sameRes = await new ShopeeIngestionPipeline({
      supabaseClient: sameStub,
      apiKey: '',
    }).ingestProduct(createBaseProduct(), undefined, { masterIdHint: 'master-hint-256' });
    assert.equal(sameRes.masterId, 'master-hint-256', `hint kept for storage_gb=${storage_gb}`);
  }
  console.log('  ✅ [3/6] masterIdHint preservation & DB error abort passed');

  // 4. Smart Delta Price Compression: client-side 7-day fallback & 23505 race recovery
  const recentAnchor = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const { stub: deltaSkipStub, events: deltaSkipEvents } = createPipelineStubSupabase({
    recordPriceRpcResult: {
      data: null,
      error: { code: 'PGRST202', message: 'function record_price_observation does not exist' },
    },
    latestPriceObs: [
      {
        observation_id: 'px-prev',
        price: 28990000,
        price_original: 31990000,
        recorded_at: recentAnchor,
      },
    ],
  });
  const deltaSkipPipeline = new ShopeeIngestionPipeline({
    supabaseClient: deltaSkipStub,
    apiKey: '',
  });
  await deltaSkipPipeline.ingestProduct(createBaseProduct());
  assert.equal(
    deltaSkipEvents.priceInserts.length,
    0,
    'Client-side 7-day delta compression must skip redundant price_history insert when price is unchanged'
  );

  const { stub: priceRaceStub, events: priceRaceEvents } = createPipelineStubSupabase({
    recordPriceRpcResult: {
      data: null,
      error: { code: 'PGRST202', message: 'function record_price_observation does not exist' },
    },
    latestPriceObs: [],
    existingPriceObs: [],
    priceInsertErr: { code: '23505', message: 'duplicate key value violates unique constraint' },
  });
  const priceRacePipeline = new ShopeeIngestionPipeline({
    supabaseClient: priceRaceStub,
    apiKey: '',
  });
  await priceRacePipeline.ingestProduct(createBaseProduct());
  assert.equal(
    priceRaceEvents.priceInserts.length,
    1,
    'Concurrent 23505 price observation insert race must be treated as dedupe without throwing'
  );
  // A failed read of the last observation stops the listing instead of writing a
  // blind, possibly redundant history row, and names the product (DOS/Rate#1431).
  const { stub: obsErrStub, events: obsErrEvents } = createPipelineStubSupabase({
    recordPriceRpcResult: {
      data: null,
      error: { code: 'PGRST202', message: 'function record_price_observation does not exist' },
    },
    latestPriceObsErr: { code: '57014', message: 'canceling statement due to statement timeout' },
  });
  await assert.rejects(
    () =>
      new ShopeeIngestionPipeline({ supabaseClient: obsErrStub, apiKey: '' }).ingestProduct(
        createBaseProduct()
      ),
    /Failed to read the latest price observation \(product product-uuid-1\): canceling statement due to statement timeout \(code 57014\)/
  );
  assert.equal(obsErrEvents.priceInserts.length, 0, 'no blind price_history insert');
  // Error text carries the code when there is one, and names a missing row.
  assert.equal(errorDetail({ message: 'boom', code: '23505' }), ': boom (code 23505)');
  assert.equal(errorDetail({ message: 'boom' }), ': boom');
  assert.equal(errorDetail(null), ': no row returned');
  console.log('  ✅ [4/6] Smart Delta Price Compression & 23505 race recovery passed');

  // 5. Review deduplication, 23505 race retry pass, is_verified_buyer refresh & section reporting
  const reportedSections: string[] = [];
  const { stub: revRaceStub, events: revRaceEvents } = createPipelineStubSupabase({
    initialExistingReviewIds: ['rev-already-stored'],
    afterRaceExistingReviewIds: ['rev-already-stored', 'rev-raced-by-other-worker'],
    firstReviewInsertRace: true,
  });
  const revRacePipeline = new ShopeeIngestionPipeline({
    supabaseClient: revRaceStub,
    apiKey: '',
  });
  await revRacePipeline.ingestProduct(
    createBaseProduct({
      reviews: [
        {
          reviewId: 'rev-already-stored',
          author: 'User 1',
          ratingStar: 5,
          comment: 'Đã có trong DB',
          images: [],
          reviewer: { verifiedPurchase: true },
        },
        {
          reviewId: 'rev-raced-by-other-worker',
          author: 'User 2',
          ratingStar: 5,
          comment: 'Worker khác vừa chèn xong',
          images: [],
          reviewer: { verifiedPurchase: true },
        },
        {
          reviewId: 'rev-explicit-1',
          author: 'M***h',
          authorKey: 'c'.repeat(64),
          ratingStar: 5,
          comment: 'Review mới còn lại sau khi lọc race',
          images: [],
          reviewer: { verifiedPurchase: false },
        },
      ],
    }),
    async section => {
      reportedSections.push(section);
    }
  );
  assert.equal(
    revRaceEvents.reviewInserts.length,
    2,
    'Must retry review insert once after 23505 race'
  );
  assert.equal(
    revRaceEvents.reviewInserts[0]?.length,
    2,
    'Pass 1 should attempt the 2 reviews not in initialExistingReviewIds'
  );
  assert.equal(
    revRaceEvents.reviewInserts[1]?.length,
    1,
    'Pass 2 should insert only the remaining non-raced review'
  );
  assert.equal(revRaceEvents.reviewInserts[1]?.[0]?.platform_review_id, 'rev-explicit-1');
  assert.deepEqual(
    revRaceEvents.authorKeyUpserts,
    [[{ review_id: 'db-rev-explicit-1', author_key: 'c'.repeat(64) }]],
    'author_key from RS is stored in review_author_keys for the review (DOS/Rate#1614)'
  );
  assert.equal(
    revRaceEvents.verifiedUpdates.length,
    2,
    'Must refresh both verified=true and verified=false cohorts'
  );
  assert.deepEqual(reportedSections, ['merchant', 'master', 'listing', 'price', 'reviews']);
  // The shop upsert carries only the shop's own fields, never metadata or
  // review_risk_*: Rate Services' auditor owns the merchant review risk
  // (DOS/Rate#1341). This stub does not reach the review analysis; that path
  // (persistAnalysisToSupabase, scoreSellerReviewRisk) is checked in
  // test-review-analyzer.ts and backfill-review-risk.test.ts.
  assert.deepEqual(revRaceEvents.merchantUpdates, [], 'no merchants update');
  const MERCHANT_UPSERT_KEYS = [
    'entity_hash',
    'follower_count',
    'is_official',
    'location',
    'name',
    'platform',
    'platform_shop_id',
    'rating_star',
    'updated_at',
    'url',
  ];
  assert.ok(revRaceEvents.merchantPayloads.length > 0);
  for (const payload of revRaceEvents.merchantPayloads) {
    assert.deepEqual(Object.keys(payload).sort(), MERCHANT_UPSERT_KEYS);
  }
  console.log(
    '  ✅ [5/6] Review deduplication, 23505 retry pass & verifiedPurchase refresh passed'
  );

  // A popular product already stores 1200 reviews: more than PostgREST returns
  // in one response. A re-crawled review stored past that cap must still be
  // recognized as a duplicate instead of failing the insert with 23505.
  const { stub: manyStub, events: manyEvents } = createPipelineStubSupabase({
    initialExistingReviewIds: Array.from({ length: 1200 }, (_, i) => `old-${i + 1}`),
  });
  const manyPipeline = new ShopeeIngestionPipeline({ supabaseClient: manyStub, apiKey: '' });
  await manyPipeline.ingestProduct(
    createBaseProduct({
      reviews: [
        {
          reviewId: 'old-1150',
          author: 'User cũ',
          ratingStar: 4,
          comment: 'Review đã lưu từ trước, nằm sau giới hạn 1000 dòng',
          images: [],
          reviewer: { verifiedPurchase: true },
        },
        {
          reviewId: 'brand-new',
          author: 'User mới',
          ratingStar: 5,
          comment: 'Review mới của lần crawl này',
          images: [],
          reviewer: { verifiedPurchase: true },
        },
      ],
    })
  );
  assert.equal(manyEvents.reviewInserts.length, 1, 'One insert, no duplicate-key retry');
  assert.deepEqual(
    manyEvents.reviewInserts[0]?.map(r => r.platform_review_id),
    ['brand-new'],
    'A stored review past the 1000-row cap is still skipped'
  );
  console.log('  ✅ [6/6] Duplicate detection past the 1000-row cap passed');

  // 7. DOS/Rate#821: normalizeScrapedProductPrices HTTP URL sanitization and ingestProduct unpriced rejection
  const sanitizedProduct = normalizeScrapedProductPrices({
    ...createBaseProduct(),
    images: ['[object Object]', 'https://rate.vn/img/clean.png', 'javascript:alert(1)'],
    shop: {
      ...createBaseProduct().shop,
      url: 'javascript:alert(1)',
    },
    reviews: [
      {
        reviewId: 'rev-821',
        author: 'Tester',
        authorAvatar: 'data:image/png;base64,AAAA',
        ratingStar: 5,
        comment: 'Good',
        images: ['[object Object]', 'https://rate.vn/img/rev.png'],
      },
    ],
  });
  assert.deepEqual(sanitizedProduct.images, ['https://rate.vn/img/clean.png']);
  assert.equal(sanitizedProduct.shop.url, undefined);
  assert.equal(sanitizedProduct.reviews[0]?.authorAvatar, undefined);
  assert.deepEqual(sanitizedProduct.reviews[0]?.images, ['https://rate.vn/img/rev.png']);

  const { stub: unpricedStub } = createPipelineStubSupabase();
  const unpricedPipeline = new ShopeeIngestionPipeline({
    supabaseClient: unpricedStub,
    apiKey: '',
  });
  await assert.rejects(
    () => unpricedPipeline.ingestProduct(createBaseProduct({ priceMin: 0, priceMax: 0 })),
    /Cannot ingest unpriced or out-of-bounds product listing/
  );
  console.log('  ✅ [7/7] DOS/Rate#821 HTTP URL sanitization & unpriced rejection passed');

  // 8. DOS/Rate#879: platformReviewIdFor whitespace/control-char/overlong bounds, review videos/profileUrl sanitization & hasPopulatedSpecificationGroups
  assert.equal(
    platformReviewIdFor({ ...maskedReviewA, reviewId: '   \u0000\n  ' }),
    idA,
    'platformReviewIdFor must fall back to SHA-256 hash when reviewId is whitespace or control characters'
  );
  assert.equal(
    platformReviewIdFor({ ...maskedReviewA, reviewId: '  sp-rev\u0000-879  ' }),
    'sp-rev-879',
    'platformReviewIdFor must strip control characters and trim explicit reviewId'
  );
  assert.equal(
    platformReviewIdFor({ ...maskedReviewA, reviewId: 'r'.repeat(161) }),
    idA,
    'platformReviewIdFor must fall back to SHA-256 hash when reviewId exceeds 160 chars'
  );
  assert.equal(
    hasPopulatedSpecificationGroups({ design: { colors: ['   ', ''] } }),
    false,
    'hasPopulatedSpecificationGroups must reject arrays of blank/whitespace strings'
  );
  assert.equal(hasPopulatedSpecificationGroups({ design: { colors: ['Black'] } }), true);

  const sanitized879 = normalizeScrapedProductPrices({
    ...createBaseProduct(),
    reviews: [
      {
        reviewId: 'rev-879',
        author: 'Buyer',
        ratingStar: 5,
        comment: 'Great',
        images: [],
        videos: [
          'javascript:alert(1)',
          'https://rate.vn/vid/1.mp4',
          'https://rate.vn:8443/bad.mp4',
        ],
        reviewer: {
          verifiedPurchase: true,
          profileUrl: 'javascript:alert(1)',
        },
      },
      {
        reviewId: 'rev-879-ok',
        author: 'Buyer 2',
        ratingStar: 5,
        comment: 'Nice',
        images: [],
        reviewer: {
          verifiedPurchase: true,
          profileUrl: 'https://shopee.vn/shop/12345',
        },
      },
    ],
  });
  assert.deepEqual(sanitized879.reviews[0]?.videos, ['https://rate.vn/vid/1.mp4']);
  assert.equal(sanitized879.reviews[0]?.reviewer?.profileUrl, undefined);
  assert.equal(sanitized879.reviews[1]?.reviewer?.profileUrl, 'https://shopee.vn/shop/12345');
  console.log(
    '  ✅ [8/8] DOS/Rate#879 platformReviewIdFor, review videos/profileUrl & spec group bounds passed'
  );

  // 9. DOS/Rate#1850: All 12 Wave 1-3 retail platforms ingest cleanly with canonical shopId and itemId prefixes
  const wave1To3Fixtures = [
    {
      platform: 'dienmayxanh' as const,
      shopId: 'dmx-mwg-vn',
      shopName: 'Điện Máy Xanh',
      itemId: 'dmx-iphone-16-pro-max-256gb',
      url: 'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max-256gb',
      title: 'Điện thoại iPhone 16 Pro Max 256GB Chính hãng VN/A',
    },
    {
      platform: 'topzone' as const,
      shopId: 'tz-mwg-vn',
      shopName: 'TopZone',
      itemId: 'tz-iphone-16-pro-max-256gb',
      url: 'https://www.topzone.vn/iphone/iphone-16-pro-max-256gb',
      title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
    },
    {
      platform: 'gearvn' as const,
      shopId: 'gearvn-retail-vn',
      shopName: 'GearVN',
      itemId: 'gearvn-laptop-apple-macbook-air-m3-13-inch-256gb',
      url: 'https://gearvn.com/products/laptop-apple-macbook-air-m3-13-inch-256gb',
      title: 'Laptop Apple MacBook Air M3 13 inch 16GB 256GB Chính hãng',
    },
    {
      platform: 'nguyenkim' as const,
      shopId: 'nguyenkim-vn',
      shopName: 'Nguyễn Kim',
      itemId: 'nk-dien-thoai-iphone-16-pro-max-256gb',
      url: 'https://www.nguyenkim.com/dien-thoai-iphone-16-pro-max-256gb.html',
      title: 'Điện thoại iPhone 16 Pro Max 256GB Chính hãng',
    },
    {
      platform: 'shopdunk' as const,
      shopId: 'shopdunk-vn',
      shopName: 'ShopDunk',
      itemId: 'shopdunk-iphone-16-pro-max-256gb',
      url: 'https://shopdunk.com/iphone-16-pro-max-256gb',
      title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
    },
    {
      platform: 'hacom' as const,
      shopId: 'hacom-vn',
      shopName: 'HACOM',
      itemId: 'hacom-laptop-apple-macbook-air-m3-256gb',
      url: 'https://hacom.vn/laptop-apple-macbook-air-m3-256gb',
      title: 'Laptop Apple MacBook Air M3 13 inch 16GB 256GB',
    },
    {
      platform: 'clickbuy' as const,
      shopId: 'cb-retail-vn',
      shopName: 'Clickbuy',
      itemId: 'cb-iphone-16-pro-max-256gb',
      url: 'https://clickbuy.com.vn/iphone-16-pro-max-256gb',
      title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
    },
    {
      platform: 'viettelstore' as const,
      shopId: 'vts-retail-vn',
      shopName: 'Viettel Store',
      itemId: 'vts-iphone-16-pro-max-256gb-pid341920',
      url: 'https://viettelstore.vn/dien-thoai/iphone-16-pro-max-256gb-pid341920.html',
      title: 'iPhone 16 Pro Max 256GB Chính hãng',
    },
    {
      platform: 'pico' as const,
      shopId: 'pico-vn',
      shopName: 'Pico',
      itemId: 'pico-iphone-16-pro-max-256gb',
      url: 'https://pico.vn/iphone-16-pro-max-256gb.html',
      title: 'Điện thoại Apple iPhone 16 Pro Max 256GB',
    },
    {
      platform: 'mediamart' as const,
      shopId: 'mediamart-vn',
      shopName: 'MediaMart',
      itemId: 'mm-dien-thoai-apple-iphone-16-pro-max-256gb',
      url: 'https://mediamart.vn/smartphones/dien-thoai-apple-iphone-16-pro-max-256gb',
      title: 'Điện thoại Apple iPhone 16 Pro Max 256GB',
    },
    {
      platform: 'memoryzone' as const,
      shopId: 'memoryzone-vn',
      shopName: 'MemoryZone',
      itemId: 'mz-laptop-apple-macbook-air-m3-256gb',
      url: 'https://memoryzone.com.vn/products/laptop-apple-macbook-air-m3-256gb',
      title: 'Laptop Apple MacBook Air M3 13 inch 16GB 256GB',
    },
    {
      platform: 'anphatpc' as const,
      shopId: 'anphatpc-vn',
      shopName: 'An Phát Computer',
      itemId: 'ap-laptop-apple-macbook-air-m3-256gb_5fid49201',
      url: 'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m3-256gb_id49201.html',
      title: 'Laptop Apple MacBook Air M3 13 inch 16GB 256GB',
    },
  ];
  for (const fx of wave1To3Fixtures) {
    const { stub: waveStub, events: waveEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-wave-1850' },
    });
    const wavePipeline = new ShopeeIngestionPipeline({
      supabaseClient: waveStub,
      apiKey: '',
    });
    const waveRes = await wavePipeline.ingestProduct(
      createBaseProduct({
        platform: fx.platform,
        itemId: fx.itemId,
        shopId: fx.shopId,
        url: fx.url,
        title: fx.title,
        shop: {
          shopId: fx.shopId,
          name: fx.shopName,
          isMall: true,
        },
      }),
      undefined,
      { masterIdHint: 'master-wave-1850' }
    );
    assert.equal(waveRes.platform, fx.platform);
    assert.equal(waveEvents.productUpserts[0]?.platform, fx.platform);
    assert.equal(waveEvents.productUpserts[0]?.platform_item_id, fx.itemId);
  }
  console.log('  ✅ [9/9] DOS/Rate#1850 Wave 1-3 12 retail platforms ingestion passed');

  // 10. DOS/Rate#1941: sellerReply + sellerReplyAt persistence on insert and existing review refresh
  {
    const { stub: replyStub, events: replyEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-1941' },
      initialExistingReviewIds: ['rev-existing-with-reply'],
    });
    const replyPipeline = new ShopeeIngestionPipeline({
      supabaseClient: replyStub,
      apiKey: '',
    });
    await replyPipeline.ingestProduct(
      createBaseProduct({
        reviews: [
          {
            reviewId: 'rev-new-with-reply',
            author: 'Lan',
            ratingStar: 5,
            comment: 'Sản phẩm chính hãng, pin dùng ổn định.',
            images: [],
            sellerReply: '  Cảm ơn bạn\u0000 đã tin tưởng shop!\nHẹn gặp lại bạn.  ',
            sellerReplyAt: '2026-11-28T08:30:00Z',
          },
          {
            reviewId: 'rev-new-blank-reply',
            author: 'Nam',
            ratingStar: 4,
            comment: 'Giao nhanh, đóng gói chắc chắn.',
            images: [],
            sellerReply: '   \u0007  ',
            sellerReplyAt: '2026-11-28T09:00:00Z',
          },
          {
            reviewId: 'rev-existing-with-reply',
            author: 'Hoa',
            ratingStar: 5,
            comment: 'Dùng mượt, màn hình đẹp.',
            images: [],
            sellerReply: 'Shop đã ghi nhận phản hồi của bạn!',
            sellerReplyAt: 'not-a-valid-date',
          },
        ],
      }),
      undefined,
      { masterIdHint: 'master-1941', skipReviewAnalysis: true }
    );
    assert.equal(replyEvents.reviewInserts.length, 1);
    const inserted = replyEvents.reviewInserts[0]!;
    assert.equal(inserted.length, 2);
    assert.equal(inserted[0]?.seller_reply, 'Cảm ơn bạn đã tin tưởng shop!\nHẹn gặp lại bạn.');
    assert.equal(inserted[0]?.seller_reply_at, '2026-11-28T08:30:00.000Z');
    assert.equal(inserted[1]?.seller_reply, null);
    assert.equal(inserted[1]?.seller_reply_at, null);
    assert.deepEqual(replyEvents.sellerReplyUpdates, [
      {
        platformReviewId: 'rev-existing-with-reply',
        seller_reply: 'Shop đã ghi nhận phản hồi của bạn!',
        seller_reply_at: undefined,
      },
    ]);
  }
  console.log('  ✅ [10/11] DOS/Rate#1941 sellerReply persistence and refresh passed');

  // 11. DOS/Rate#2034: recrawls skip seller-reply UPDATEs when the stored reply is unchanged
  {
    const makeReviews = (overrides: Record<string, { reply: string; at: string }> = {}) =>
      ['rev-a', 'rev-b', 'rev-c'].map(id => ({
        reviewId: id,
        author: `Author ${id}`,
        ratingStar: 5,
        comment: `Sản phẩm tốt, giao nhanh (${id}).`,
        images: [],
        sellerReply: overrides[id]?.reply ?? `Cảm ơn bạn ${id}!`,
        sellerReplyAt: overrides[id]?.at ?? '2026-11-28T08:30:00Z',
      }));
    const stored: Record<string, { seller_reply: string | null; seller_reply_at: string | null }> =
      {
        'rev-a': {
          seller_reply: 'Cảm ơn bạn rev-a!',
          seller_reply_at: '2026-11-28T08:30:00+00:00',
        },
        'rev-b': {
          seller_reply: 'Cảm ơn bạn rev-b!',
          seller_reply_at: '2026-11-28T08:30:00+00:00',
        },
        'rev-c': {
          seller_reply: 'Cảm ơn bạn rev-c!',
          seller_reply_at: '2026-11-28T08:30:00+00:00',
        },
      };
    const run = async (reviews: ReturnType<typeof makeReviews>, storedReplies = stored) => {
      const { stub, events } = createPipelineStubSupabase({
        hintRow: { id: 'master-2034' },
        initialExistingReviewIds: ['rev-a', 'rev-b', 'rev-c'],
        storedSellerReplies: storedReplies,
      });
      await new ShopeeIngestionPipeline({ supabaseClient: stub, apiKey: '' }).ingestProduct(
        createBaseProduct({ reviews }),
        undefined,
        { masterIdHint: 'master-2034', skipReviewAnalysis: true }
      );
      return events.sellerReplyUpdates;
    };

    // Unchanged replies (stored timestamps come back as +00:00, crawl sends Z): 0 UPDATEs.
    assert.deepEqual(await run(makeReviews()), []);

    // One changed reply text: exactly 1 UPDATE, for that review only.
    assert.deepEqual(
      await run(
        makeReviews({ 'rev-b': { reply: 'Shop xin lỗi bạn!', at: '2026-11-28T08:30:00Z' } })
      ),
      [
        {
          platformReviewId: 'rev-b',
          seller_reply: 'Shop xin lỗi bạn!',
          seller_reply_at: '2026-11-28T08:30:00.000Z',
        },
      ]
    );

    // Same text, new reply timestamp: exactly 1 UPDATE.
    assert.deepEqual(
      await run(
        makeReviews({ 'rev-c': { reply: 'Cảm ơn bạn rev-c!', at: '2026-11-29T01:00:00Z' } })
      ),
      [
        {
          platformReviewId: 'rev-c',
          seller_reply: 'Cảm ơn bạn rev-c!',
          seller_reply_at: '2026-11-29T01:00:00.000Z',
        },
      ]
    );

    // A new reply on a stored review that had none: exactly 1 UPDATE.
    assert.deepEqual(
      await run(makeReviews(), {
        ...stored,
        'rev-a': { seller_reply: null, seller_reply_at: null },
      }),
      [
        {
          platformReviewId: 'rev-a',
          seller_reply: 'Cảm ơn bạn rev-a!',
          seller_reply_at: '2026-11-28T08:30:00.000Z',
        },
      ]
    );
  }
  console.log('  ✅ [11/12] DOS/Rate#2034 unchanged seller replies send no UPDATE passed');

  // 12. DOS/Rate#4286: preserve existing rich PDP attributes on thin/pricesOnly upserts
  {
    const richPdpAttributes = [
      { name: 'Đèn nền (Backlit)', value: 'LED nền (Direct LED)' },
      { name: 'Độ phân giải', value: '4K' },
      { name: 'Kích thước màn hình', value: '65 inch' },
      { name: 'Category', value: 'tvs' },
      { name: 'Source Chain', value: 'dienmayxanh' },
    ];
    const thinWaveEAttributes = [
      { name: 'Category', value: 'tvs' },
      { name: 'Source Chain', value: 'cellphones' },
      { name: 'Model Key', value: 'samsung:ua65du7700' },
      { name: 'wave', value: 'e1' },
      { name: 'source_type', value: 'wave_e1' },
      { name: 'custom:resolution', value: '4K' },
    ];

    assert.equal(isSyntheticMetadataAttributeName('Category'), true);
    assert.equal(isSyntheticMetadataAttributeName('Source Chain'), true);
    assert.equal(isSyntheticMetadataAttributeName('Model Key'), true);
    assert.equal(isSyntheticMetadataAttributeName('wave'), true);
    assert.equal(isSyntheticMetadataAttributeName('source_type'), true);
    assert.equal(isSyntheticMetadataAttributeName('Thương hiệu'), true);
    assert.equal(isSyntheticMetadataAttributeName('custom:panel_tech'), true);
    assert.equal(isSyntheticMetadataAttributeName('Đèn nền (Backlit)'), false);
    assert.equal(isSyntheticMetadataAttributeName('Công suất lọc'), false);

    assert.equal(isThinSyntheticAttributes([]), true);
    assert.equal(isThinSyntheticAttributes(thinWaveEAttributes), true);
    assert.equal(isThinSyntheticAttributes(richPdpAttributes), false);

    // pricesOnly with empty incoming attributes preserves all existing rich PDP specs.
    assert.deepEqual(
      mergePreservedProductAttributes(richPdpAttributes, [], { pricesOnly: true }),
      richPdpAttributes
    );

    // Thin synthetic metadata preserves real PDP specs and refreshes/appends thin keys.
    assert.deepEqual(
      mergePreservedProductAttributes(richPdpAttributes, thinWaveEAttributes, {
        pricesOnly: false,
      }),
      [
        { name: 'Đèn nền (Backlit)', value: 'LED nền (Direct LED)' },
        { name: 'Độ phân giải', value: '4K' },
        { name: 'Kích thước màn hình', value: '65 inch' },
        { name: 'Category', value: 'tvs' },
        { name: 'Source Chain', value: 'cellphones' },
        { name: 'Model Key', value: 'samsung:ua65du7700' },
        { name: 'wave', value: 'e1' },
        { name: 'source_type', value: 'wave_e1' },
        { name: 'custom:resolution', value: '4K' },
      ]
    );

    // Full PDP crawl with fresh real specs replaces stale PDP attributes cleanly.
    const freshFullPdp = [
      { name: 'Loại màn hình', value: 'QLED' },
      { name: 'Độ phân giải', value: '4K' },
    ];
    assert.deepEqual(
      mergePreservedProductAttributes(richPdpAttributes, freshFullPdp, { pricesOnly: false }),
      freshFullPdp
    );

    // End-to-end: pricesOnly: true preserves existing rich PDP specs.
    const { stub: pricesOnlyStub, events: pricesOnlyEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-4286' },
      storedProductRow: {
        cluster_id: 'master-4286',
        variant_source: 'title',
        item_id: 'item-exact-1',
        attributes: richPdpAttributes,
      },
    });
    await new ShopeeIngestionPipeline({ supabaseClient: pricesOnlyStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ pricesOnly: true, attributes: [] }),
      undefined,
      { masterIdHint: 'master-4286', skipReviewAnalysis: true }
    );
    assert.equal(
      pricesOnlyEvents.productSelectColumns[0],
      'cluster_id, variant_source, item_id, attributes'
    );
    assert.deepEqual(pricesOnlyEvents.productUpserts[0]?.attributes, richPdpAttributes);

    // End-to-end: thin synthetic metadata (pricesOnly: false) preserves existing rich PDP specs.
    const { stub: thinStub, events: thinEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-4286' },
      storedProductRow: {
        cluster_id: 'master-4286',
        variant_source: 'title',
        item_id: 'item-exact-1',
        attributes: richPdpAttributes,
      },
    });
    await new ShopeeIngestionPipeline({ supabaseClient: thinStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ attributes: thinWaveEAttributes }),
      undefined,
      { masterIdHint: 'master-4286', skipReviewAnalysis: true }
    );
    assert.equal(
      thinEvents.productSelectColumns[0],
      'cluster_id, variant_source, item_id, attributes'
    );
    assert.deepEqual(thinEvents.productUpserts[0]?.attributes, [
      { name: 'Đèn nền (Backlit)', value: 'LED nền (Direct LED)' },
      { name: 'Độ phân giải', value: '4K' },
      { name: 'Kích thước màn hình', value: '65 inch' },
      { name: 'Category', value: 'tvs' },
      { name: 'Source Chain', value: 'cellphones' },
      { name: 'Model Key', value: 'samsung:ua65du7700' },
      { name: 'wave', value: 'e1' },
      { name: 'source_type', value: 'wave_e1' },
      { name: 'custom:resolution', value: '4K' },
    ]);

    // End-to-end: full PDP crawl replaces stale specs and avoids reading stored attributes column.
    const { stub: fullPdpStub, events: fullPdpEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-4286' },
      storedProductRow: {
        cluster_id: 'master-4286',
        variant_source: 'title',
        item_id: 'item-exact-1',
        attributes: richPdpAttributes,
      },
    });
    await new ShopeeIngestionPipeline({ supabaseClient: fullPdpStub, apiKey: '' }).ingestProduct(
      createBaseProduct({ attributes: freshFullPdp }),
      undefined,
      { masterIdHint: 'master-4286', skipReviewAnalysis: true }
    );
    assert.equal(fullPdpEvents.productSelectColumns[0], 'cluster_id, variant_source, item_id');
    assert.deepEqual(fullPdpEvents.productUpserts[0]?.attributes, freshFullPdp);

    // End-to-end: transient read error on stored product lookup fails closed without upserting.
    const { stub: readErrStub, events: readErrEvents } = createPipelineStubSupabase({
      hintRow: { id: 'master-4286' },
      storedProductErr: { message: 'connection reset on products read' },
    });
    await assert.rejects(
      () =>
        new ShopeeIngestionPipeline({ supabaseClient: readErrStub, apiKey: '' }).ingestProduct(
          createBaseProduct({ pricesOnly: true, attributes: [] }),
          undefined,
          { masterIdHint: 'master-4286', skipReviewAnalysis: true }
        ),
      /Failed to read the stored listing variant: connection reset on products read/
    );
    assert.equal(readErrEvents.productUpserts.length, 0);
  }
  console.log('  ✅ [12/12] DOS/Rate#4286 preserve existing rich PDP attributes passed');
  console.log('\n🎉 ALL SHOPEE INGESTION PIPELINE TESTS PASSED!');
}

runTests().catch(err => {
  console.error('❌ ShopeeIngestionPipeline test suite failed:', err);
  process.exit(1);
});
